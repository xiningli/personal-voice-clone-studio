"""CosyVoice2 voice-cloning server for Voice Teaching Studio.

Serves the Next.js app on http://127.0.0.1:8010 (8000 is taken on this machine):

    POST /v1/tts      text + reference prompt (+ instruct, speed, seed, mode) -> wav
    POST /v1/tts/stream  same body -> raw 16-bit PCM, streamed chunk by chunk as it is synthesized
    POST /v1/prepare  any recording -> clean 24 kHz prompt wav + whisper transcript
    GET  /health      model / GPU status
    POST /v1/unload   free the GPU (the digital-human backend shares the card)

Modes (chosen by `mode`, default "auto"):
    zero_shot      clone timbre AND delivery from the prompt; needs prompt_text
    instruct       clone timbre, take prosody from a natural-language instruction
                   (CosyVoice2's instruct2 path, "用开心的语气说" / "speak slowly and warmly")
    instruct_ref   instruct, but the reference clip's speech tokens stay in the LM prompt, so the
                   timbre and habits of the clip carry over while the instruction bends the prosody
                   (needs prompt_text, like zero_shot)
    cross_lingual  clone timbre only, no transcript needed (use when text language != prompt)
    auto           instruct if `instruct` is non-empty, else zero_shot if prompt_text, else cross_lingual

The CosyVoice checkout and the venv default to this repo's .venv and models/CosyVoice;
override with STUDIO_PYTHON / STUDIO_COSYVOICE_REPO / STUDIO_TTS_MODEL.

Inference acceleration (CUDA only, each off by default; see accel_kwargs):
    STUDIO_TTS_TRT=1    flow decoder estimator as a TensorRT engine
    STUDIO_TTS_VLLM=1   speech-token LM served by vLLM
    STUDIO_TTS_JIT=1    TorchScript flow encoder (CosyVoice2 only)
    STUDIO_TTS_STREAM_POLL_S=0.02   poll CosyVoice's stream loop faster than its 0.1 s
Reference audio and everything synthesized from it stay on this machine; nothing is logged
beyond timings and text lengths.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import os
import queue
import random
import re
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path
from typing import Literal, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

sys.path.insert(0, str(Path(__file__).resolve().parent))
# When launched as `python backend/server.py` this module is `__main__`; alias it so the
# feature modules' lazy `import server` reach the same Engine instead of re-executing the file.
sys.modules.setdefault("server", sys.modules[__name__])
from postprocess import trim_lead_breath  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
LOG = logging.getLogger("studio.tts")

REPO_ROOT = Path(__file__).resolve().parent.parent
COSYVOICE_REPO = Path(os.environ.get("STUDIO_COSYVOICE_REPO", REPO_ROOT / "models" / "CosyVoice"))
MODEL_ID = os.environ.get("STUDIO_TTS_MODEL", "FunAudioLLM/Fun-CosyVoice3-0.5B-2512")
IS_CV3 = "CosyVoice3" in MODEL_ID  # updated by Engine.switch()
# Fine-tuned checkpoints live here as complete model directories (see backend/train.py).
MODELS_DIR = Path(os.environ.get("STUDIO_MODELS_DIR", Path(__file__).resolve().parent.parent / "models"))
# CosyVoice3 was trained with a chat-style system prefix in front of every prompt text.
CV3_SYSTEM = "You are a helpful assistant."
# `medium` int8 on CPU: ~3 s per take here, noticeably fewer misreads than `small` on
# accented English and proper nouns; the model is loaded once and reused.
WHISPER_MODEL = os.environ.get("STUDIO_WHISPER_MODEL", "medium")
_WHISPER = None
PORT = int(os.environ.get("STUDIO_TTS_PORT", "8010"))
# 127.0.0.1 in the studio; an exported bundle sets 0.0.0.0 so other machines can reach it.
HOST = os.environ.get("STUDIO_TTS_HOST", "127.0.0.1")
# Reference profiles with paths on this machine: the studio's data file, or an exported
# bundle's profiles.json (paths relative to that file) when STUDIO_PROFILES_FILE is set.
PROFILES_FILE = os.environ.get("STUDIO_PROFILES_FILE", "")
# "auto" (CUDA if present, else CPU) or "mps": Apple silicon through Metal, experimental and
# unfinished — on an M4 (macOS 26, torch 2.14) the fp32 run produced silence and the fp16 run
# aborted the process. CosyVoice only knows cuda/cpu, so modules are moved after loading.
# Known: the fine-tuned checkpoint speaks correctly only in fp16 (CUDA); in fp32 on the CPU it
# babbles or reads the instruction aloud while the base model is fine (2026-09-17).
DEVICE = os.environ.get("STUDIO_DEVICE", "auto").lower()
SAMPLE_RATE = 24_000
DENOISE = "highpass=f=70,afftdn=nf=-20:tn=1,loudnorm=I=-18:TP=-1.5:LRA=11"

Mode = Literal["auto", "zero_shot", "instruct", "instruct_ref", "cross_lingual"]

# Acceleration is opt-in because each option changes what the first load costs and writes
# build artefacts into the model directory:
#   TRT   builds flow.decoder.estimator.fp16.mygpu.plan from flow.decoder.estimator.fp32.onnx
#         on first load (minutes). The plan is specific to the GPU it was built on, so a marker
#         next to it records the device and a plan from another card is rebuilt.
#   VLLM  exports the LM into <model_dir>/vllm on first load and serves it from vLLM, which
#         reserves 20% of the card (CosyVoice's own gpu_memory_utilization).
#   JIT   only CosyVoice2 has the TorchScript flow encoder.
# A fine-tuned checkpoint here only changes llm.pt (train.py trains the LLM stage), so the
# base model's flow ONNX is the right source for the TensorRT engine.
ACCEL_TRT = os.environ.get("STUDIO_TTS_TRT", "0") == "1"
ACCEL_VLLM = os.environ.get("STUDIO_TTS_VLLM", "0") == "1"
ACCEL_JIT = os.environ.get("STUDIO_TTS_JIT", "0") == "1"
TRT_CONCURRENT = int(os.environ.get("STUDIO_TTS_TRT_CONCURRENT", "1"))
TRT_PLAN = "flow.decoder.estimator.fp16.mygpu.plan"
# Streaming knobs. CosyVoice2/3Model.tts doubles self.token_hop_len after every streamed chunk
# (up to token_max_hop_len) and never resets it, so after the first streamed call every later
# one waits for 4x as many tokens before its first chunk; the studio resets it per call. The
# generator also polls with time.sleep(0.1) between chunks; STUDIO_TTS_STREAM_POLL_S shortens it.
STREAM_POLL_S = float(os.environ.get("STUDIO_TTS_STREAM_POLL_S", "0.1"))
# A streamed synthesis whose client has not taken a chunk for this long is abandoned: the worker
# stops and releases the engine lock (see tts_stream). A local client takes each chunk at once.
STREAM_ABANDON_S = float(os.environ.get("STUDIO_TTS_STREAM_ABANDON_S", "5"))


_EMPTY = object()


def _take(pieces: "queue.Queue"):
    """One item, or _EMPTY after a short wait, so a cancelled reader leaves no thread blocked."""
    try:
        return pieces.get(timeout=0.25)
    except queue.Empty:
        return _EMPTY


def _offer(pieces: "queue.Queue", item) -> None:
    """Put without blocking forever: a queue nobody reads is dropped from the front."""
    while True:
        try:
            pieces.put_nowait(item)
            return
        except queue.Full:
            try:
                pieces.get_nowait()
            except queue.Empty:
                pass


def accel_kwargs(cv3: bool, cuda: bool, model_dir: str) -> dict:
    """Keyword arguments for CosyVoice2/3 that switch on the requested accelerations."""
    if not cuda:
        return {}
    kwargs: dict = {}
    if ACCEL_TRT:
        kwargs["load_trt"] = True
        kwargs["trt_concurrent"] = TRT_CONCURRENT
        drop_foreign_trt_plan(model_dir)
    if ACCEL_VLLM:
        kwargs["load_vllm"] = True
    if ACCEL_JIT and not cv3:
        kwargs["load_jit"] = True
    return kwargs


def patch_stream_poll(seconds: float) -> None:
    """Make CosyVoice's streaming loop poll every `seconds` instead of 0.1 s."""
    import time as real_time
    import types

    from cosyvoice.cli import model as cv_model

    cv_model.time = types.SimpleNamespace(**{k: getattr(real_time, k) for k in dir(real_time) if not k.startswith("_")})
    cv_model.time.sleep = lambda s: real_time.sleep(min(s, seconds))
    LOG.info("CosyVoice streaming poll set to %.3fs", seconds)


def drop_foreign_trt_plan(model_dir: str) -> None:
    """Delete a TensorRT plan built on a different GPU so CosyVoice rebuilds it here."""
    import torch

    plan = Path(model_dir) / TRT_PLAN
    marker = plan.with_name(plan.name + ".gpu")
    device = torch.cuda.get_device_name(0)
    if plan.exists() and (not marker.exists() or marker.read_text().strip() != device):
        LOG.warning("TensorRT plan %s was not built on %s; rebuilding", plan.name, device)
        plan.unlink()
    marker.write_text(device + "\n")


def full_length_decode_mask(module) -> None:
    """Let CosyVoice2 decode under transformers >= 4.50 (compatibility patch)."""
    import torch

    original = module.Qwen2Encoder.forward_one_step
    if getattr(original, "covers_cache", False):
        return

    def forward_one_step(self, xs, masks, cache=None):
        if cache is not None:
            masks = torch.ones(1, 1, cache.get_seq_length() + xs.size(1), device=xs.device, dtype=torch.bool)
        return original(self, xs, masks, cache)

    forward_one_step.covers_cache = True
    module.Qwen2Encoder.forward_one_step = forward_one_step


def is_cv3(model_id: str, model_dir: Optional[str]) -> bool:
    if "CosyVoice3" in model_id:
        return True
    return bool(model_dir) and os.path.exists(os.path.join(model_dir, "cosyvoice3.yaml"))


def set_seed(seed: int) -> None:
    import torch

    random.seed(seed)
    np.random.seed(seed % (2**32))
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def soundfile_load_wav() -> None:
    """Read reference clips with soundfile instead of torchaudio.load.

    torchaudio 2.9+ routes every load through torchcodec, which needs FFmpeg's shared
    libraries on the machine; an exported bundle on a bare server has none, and a 16-bit wav
    needs none. CosyVoice's own loader is replaced in place, so both the studio and the
    exported service read clips the same way.
    """
    import numpy as np
    import soundfile as sf
    import torch
    import torchaudio
    from cosyvoice.utils import file_utils

    def load_wav(wav, target_sr, min_sr=16000):
        data, sr = sf.read(str(wav), dtype="float32", always_2d=True)
        speech = torch.from_numpy(np.ascontiguousarray(data.T)).mean(dim=0, keepdim=True)
        if sr != target_sr:
            assert sr >= min_sr, f"wav sample rate {sr} must be at least {min_sr}"
            speech = torchaudio.transforms.Resample(orig_freq=sr, new_freq=target_sr)(speech)
        return speech

    file_utils.load_wav = load_wav
    # Modules that did `from cosyvoice.utils.file_utils import load_wav` hold their own name.
    for mod in list(sys.modules.values()):
        if getattr(mod, "__name__", "").startswith("cosyvoice.") and getattr(mod, "load_wav", None) is not None:
            mod.load_wav = load_wav


def normalizes(frontend, text: str) -> bool:
    """Whether CosyVoice's text normalizer can take `text`. wetext raises on a sign or symbol
    glued to a number ("+0.89", "−0.73", "10⁻⁷", "¥500") and turns some whole sentences (one
    holding a URL) into nothing; both used to end the request with HTTP 500. When it cannot, the
    text is synthesized without normalization rather than not at all."""
    try:
        return bool("".join(frontend.text_normalize(text, split=True)).strip())
    except Exception as exc:  # noqa: BLE001
        LOG.warning("text normalizer failed (%s); synthesizing the raw text", type(exc).__name__)
        return False


def stoppable_generation(cosy_model, stopped: set, failures: list | None = None) -> None:
    """Let a CosyVoice generation be cut short by its uuid.

    CosyVoice's tts() runs the LM on a thread of its own (llm_job) and, streaming, yields audio
    while it runs. A stream closed mid-sentence (a listener talking over the voice) leaves that
    generator suspended: its llm_job thread is never joined and keeps decoding, now outside the
    engine lock. The next request then ran the same LM at the same time; live on 2026-12-13
    one of the two threads crashed (hidden_states is None) and the other waited forever for an
    end that never came, until its client timed out 120 s later.

    A generation that raises (CUDA out of memory on a full card) ended its llm_job thread without
    setting llm_end_dict, so tts() polled for the end forever while holding the engine lock, and
    every later request queued behind it (live, 2026-12-15). The error now ends the generation
    normally, so tts() returns, and is kept in `failures` for the request to raise.
    """
    llm = cosy_model.llm
    original = llm.inference
    if getattr(original, "stoppable", False):
        return

    def inference(*args, uuid=None, **kwargs):
        try:
            for token in original(*args, uuid=uuid, **kwargs):
                if uuid in stopped:
                    return
                yield token
        except Exception as exc:  # noqa: BLE001 - handed to the request, which raises it
            LOG.exception("LM generation failed")
            if failures is not None:
                failures.append(exc)
            try:
                import torch
                torch.cuda.empty_cache()  # give back what the failed step allocated
            except Exception:  # noqa: BLE001
                pass

    inference.stoppable = True
    llm.inference = inference


def halt_orphans(cosy_model, stopped: set, timeout_s: float = 20.0) -> None:
    """Stop every LM generation still running and wait for its thread, then drop what it left.

    A stream that ran to the end has none: tts() joined its thread and cleared its state.
    """
    pending = [uuid for uuid, ended in list(cosy_model.llm_end_dict.items()) if not ended]
    stopped.update(pending)
    for thread in threading.enumerate():
        if thread is not threading.current_thread() and thread.name.endswith("(llm_job)"):
            thread.join(timeout_s)
    # Every per-generation dict tts() keeps (which ones differs between CosyVoice2 and 3).
    states = [value for value in vars(cosy_model).values() if isinstance(value, dict)]
    for uuid in list(cosy_model.llm_end_dict):
        for state in states:
            state.pop(uuid, None)
    stopped.clear()
    if pending:
        LOG.info("stopped %d LM generation(s) left by a closed stream", len(pending))


class Engine:
    def __init__(self) -> None:
        self.model = None
        self.lock = threading.Lock()
        self.loading = False
        self.error: Optional[str] = None
        self.load_seconds = 0.0
        self.speakers: dict[str, dict] = {}  # spk_id -> {"prompt_text": str, "wav": str}
        self.instruct_inputs: dict[tuple[str, str], dict] = {}
        self.model_id = MODEL_ID
        self.model_dir: Optional[str] = None
        self.accel: dict = {}
        self.base_hop = 25
        # uuids of CosyVoice generations to cut short (stoppable_generation, halt_orphans).
        self.stopped: set[str] = set()
        # Errors raised inside CosyVoice's LM thread, for the request that started it to raise.
        self.failures: list[BaseException] = []

    # ---- lifecycle ----
    @property
    def ready(self) -> bool:
        return self.model is not None

    def load(self) -> None:
        with self.lock:
            if self.model is not None or self.loading:
                return
            self.loading = True
        started = time.monotonic()
        try:
            import torch
            from huggingface_hub import snapshot_download

            for p in (COSYVOICE_REPO, COSYVOICE_REPO / "third_party" / "Matcha-TTS"):
                if str(p) not in sys.path:
                    sys.path.insert(0, str(p))
            from cosyvoice.cli.cosyvoice import CosyVoice2, CosyVoice3
            from cosyvoice.llm import llm as llm_module

            if os.environ.get("STUDIO_DECODE_MASK_PATCH", "1") == "1":
                full_length_decode_mask(llm_module)
            soundfile_load_wav()
            if os.path.isdir(self.model_id):
                model_dir = self.model_id  # a fine-tuned checkpoint directory
            else:
                try:
                    model_dir = snapshot_download(self.model_id, local_files_only=True)
                except Exception:
                    LOG.info("weights for %s not cached; downloading", self.model_id)
                    model_dir = snapshot_download(self.model_id)
            # Decide CosyVoice3 from the resolved directory, not from the id string, and publish
            # it: a fine-tuned checkpoint lives at a path like models/owner-sft-v2, which does not
            # contain "CosyVoice3", so the module-level guess made at import time is wrong whenever
            # STUDIO_TTS_MODEL points straight at a checkpoint. Without this, synthesis drops the
            # "You are a helpful assistant." prefix below, and CosyVoice3 then speaks the
            # instruction aloud instead of obeying it (and zero-shot emits almost no tokens).
            global IS_CV3
            IS_CV3 = is_cv3(self.model_id, model_dir)
            cls = CosyVoice3 if IS_CV3 else CosyVoice2
            cuda = torch.cuda.is_available()
            if cuda:
                torch.cuda.reset_peak_memory_stats()
            else:
                # An exported bundle on a machine without a usable GPU: every core helps.
                torch.set_num_threads(max(1, os.cpu_count() or 1))
                LOG.warning("no CUDA device: running on the CPU with %d threads (slow)", torch.get_num_threads())
            accel = accel_kwargs(IS_CV3, cuda, model_dir)
            model = cls(model_dir, fp16=cuda, **accel)
            self.accel = {k: v for k, v in accel.items() if k.startswith("load_")}
            self.base_hop = model.model.token_hop_len   # 25 for CosyVoice2/3; restored before each streamed call
            if STREAM_POLL_S != 0.1:
                patch_stream_poll(STREAM_POLL_S)
            if DEVICE == "mps" and not cuda and torch.backends.mps.is_available():
                # Mirror the CUDA path: the LM and the flow model in fp16 on Metal (a fine-tuned
                # checkpoint that speaks in fp16 was found to babble in fp32), the vocoder on the
                # CPU because its f0 predictor needs float64, which Metal lacks.
                mps = torch.device("mps")
                model.model.llm.to(mps).half()
                model.model.flow.to(mps).half()
                model.model.fp16 = True
                model.model.device = mps
                model.frontend.device = mps
                hift = model.model.hift.to("cpu").float()
                original_inference = type(hift).inference

                def inference(self, speech_feat, finalize=True):
                    out, source = original_inference(self, speech_feat.detach().to("cpu", torch.float32), finalize)
                    return out.to(mps), source.to(mps)

                hift.inference = inference.__get__(hift, type(hift))
                LOG.warning("MPS (experimental): llm/flow fp16 on Metal, hift on the CPU")
            stoppable_generation(model.model, self.stopped, self.failures)
            self.model = model
            self.model_dir = model_dir
            self.error = None
            self.load_seconds = round(time.monotonic() - started, 2)
            LOG.info("%s ready in %.2fs; peak %.2f GiB", self.model_id, self.load_seconds,
                     torch.cuda.max_memory_allocated() / 1024**3 if cuda else 0.0)
        except Exception as exc:  # noqa: BLE001
            LOG.exception("failed to load %s", self.model_id)
            self.error = f"{type(exc).__name__}: {exc}"
        finally:
            self.loading = False

    def switch(self, model_id: str) -> None:
        """Unload the current model and load another (HF id or a local checkpoint directory)."""
        global MODEL_ID, IS_CV3
        self.unload()
        self.model_id = model_id
        MODEL_ID = model_id
        IS_CV3 = is_cv3(model_id, model_id if os.path.isdir(model_id) else None)
        self.load()

    def unload(self) -> None:
        with self.lock:
            if self.model is None:
                return
            import gc
            import torch

            self.model = None
            self.speakers.clear()
            self.instruct_inputs.clear()
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            LOG.info("model released")

    # ---- speakers ----
    def speaker_id(self, wav: Path, prompt_text: str) -> str:
        stat = wav.stat()
        key = f"{wav.resolve()}|{stat.st_mtime_ns}|{stat.st_size}|{prompt_text}"
        spk = "spk_" + hashlib.sha1(key.encode()).hexdigest()[:16]
        if spk not in self.speakers:
            # Encodes the prompt once (speech tokens, mel, x-vector); every later call
            # for this reference skips the prompt-encoding path.
            self.model.add_zero_shot_spk(prompt_text, str(wav), spk)
            self.speakers[spk] = {"prompt_text": prompt_text, "wav": str(wav)}
            LOG.info("cached speaker %s from %s (%d transcript chars)", spk, wav.name, len(prompt_text))
        return spk

    def _instruct_base(self, spk: str, instruct: str, prompt_text: str = "", keep_ref: bool = False) -> dict:
        """Cached speaker + instruction as the LM text prefix.

        CosyVoice2.inference_instruct2 ignores `instruct_text` whenever a cached speaker is
        passed (frontend_zero_shot returns the stored dict untouched), so the input is
        assembled here: the instruction replaces the reference transcript as prompt_text
        and the LM's prompt speech tokens are dropped, exactly as frontend_instruct2 does
        for the uncached path. Flow conditioning (mel + x-vector) stays the owner's.

        `keep_ref` (instruct_ref mode) keeps the clip's speech tokens and puts its transcript
        after the instruction, "<system> <instruct><|endofprompt|><transcript>", so the LM
        continues the owner's own speech under the instruction instead of starting cold.
        """
        key = (spk, instruct, prompt_text if keep_ref else "")
        base = self.instruct_inputs.get(key)
        if base is None:
            frontend = self.model.frontend
            prefix = f"{CV3_SYSTEM} " if IS_CV3 else ""
            tail = prompt_text.strip() if keep_ref else ""
            normalized = frontend.text_normalize(prefix + instruct + "<|endofprompt|>" + tail, split=False)
            tokens, length = frontend._extract_text_token(normalized)
            base = {**frontend.spk2info[spk], "prompt_text": tokens, "prompt_text_len": length}
            if not keep_ref:
                base.pop("llm_prompt_speech_token", None)
                base.pop("llm_prompt_speech_token_len", None)
            self.instruct_inputs[key] = base
        return base

    # ---- synthesis ----
    def _check_mode(self, mode: Mode, prompt_text: str, instruct: str) -> Mode:
        if mode == "auto":
            mode = "instruct" if instruct.strip() else ("zero_shot" if prompt_text.strip() else "cross_lingual")
        if mode == "zero_shot" and not prompt_text.strip():
            raise HTTPException(400, "zero_shot mode needs prompt_text (the transcript of the reference clip)")
        if mode in ("instruct", "instruct_ref") and not instruct.strip():
            raise HTTPException(400, f"{mode} mode needs a non-empty instruct string")
        if mode == "instruct_ref" and not prompt_text.strip():
            raise HTTPException(400, "instruct_ref mode needs prompt_text (the transcript of the reference clip)")
        return mode

    def _chunks(self, text: str, wav: Path, prompt_text: str, instruct: str, mode: Mode,
                speed: float, stream: bool):
        """Yield speech tensors as CosyVoice produces them. Call with self.lock held.

        With stream=False each yield is one whole text segment; with stream=True the LM's
        speech tokens are turned into audio every token_hop_len tokens, so the first yield
        arrives long before the segment is finished.
        """
        model = self.model
        frontend = model.frontend
        if stream:
            model.model.token_hop_len = self.base_hop   # undo CosyVoice's growth from the previous call
        # cross_lingual and instruct never feed the transcript to the LM, so key the
        # speaker on an empty transcript there: one cached prompt serves both.
        # CosyVoice3 expects "You are a helpful assistant.<|endofprompt|>" before the
        # reference transcript (zero-shot) or before the text itself (cross-lingual).
        spk_prompt = prompt_text.strip() if mode == "zero_shot" else ""
        if IS_CV3 and mode == "zero_shot":
            spk_prompt = f"{CV3_SYSTEM}<|endofprompt|>{spk_prompt}"
        spk = self.speaker_id(wav, spk_prompt)
        text_frontend = normalizes(frontend, text)
        if mode == "zero_shot":
            outputs = model.inference_zero_shot(text, "", str(wav), zero_shot_spk_id=spk, stream=stream, speed=speed,
                                                text_frontend=text_frontend)
        elif mode == "cross_lingual":
            cl_text = f"{CV3_SYSTEM}<|endofprompt|>{text}" if IS_CV3 else text
            outputs = model.inference_cross_lingual(cl_text, str(wav), zero_shot_spk_id=spk, stream=stream, speed=speed,
                                                    text_frontend=text_frontend)
        else:
            base = self._instruct_base(spk, instruct.strip(), prompt_text, keep_ref=mode == "instruct_ref")

            def instruct_outputs():
                for segment in frontend.text_normalize(text, split=True, text_frontend=text_frontend):
                    model_input = {**base}
                    model_input["text"], model_input["text_len"] = frontend._extract_text_token(segment)
                    yield from model.model.tts(**model_input, stream=stream, speed=speed)

            outputs = instruct_outputs()
        self.failures.clear()
        for out in outputs:
            if self.failures:
                break
            yield out["tts_speech"]
        if self.failures:
            failure = self.failures[0]
            self.failures.clear()
            raise RuntimeError(f"synthesis failed: {type(failure).__name__}") from failure

    def synthesize(self, text: str, wav: Path, prompt_text: str, instruct: str, mode: Mode,
                   speed: float, seed: int) -> tuple[np.ndarray, str]:
        import torch

        mode = self._check_mode(mode, prompt_text, instruct)
        with self.lock:
            if self.model is None:
                raise HTTPException(503, "model not loaded")
            set_seed(seed)
            pieces = list(self._chunks(text, wav, prompt_text, instruct, mode, speed, stream=False))
        if not pieces:
            raise HTTPException(500, "the model produced no audio")
        speech = torch.cat(pieces, dim=1).squeeze(0).clamp(-1.0, 1.0)
        return speech.float().cpu().numpy(), mode

    def synthesize_stream(self, text: str, wav: Path, prompt_text: str, instruct: str, mode: Mode,
                          seed: int):
        """Yield float32 numpy chunks as soon as each is synthesized (speed is fixed at 1.0:
        CosyVoice changes speed by resampling the whole mel, which streaming cannot do)."""
        mode = self._check_mode(mode, prompt_text, instruct)
        with self.lock:
            if self.model is None:
                raise HTTPException(503, "model not loaded")
            set_seed(seed)
            try:
                for piece in self._chunks(text, wav, prompt_text, instruct, mode, 1.0, stream=True):
                    yield piece.squeeze(0).clamp(-1.0, 1.0).float().cpu().numpy()
            finally:
                # Still under the lock: a stream closed early must not leave its LM running.
                halt_orphans(self.model.model, self.stopped)

    def convert(self, source: Path, wav: Path, speed: float = 1.0) -> np.ndarray:
        """Voice conversion: `source` turned into speech tokens (what is said and how it is
        pronounced) and rendered by the flow model in the voice of the reference clip `wav`.
        No text and no LM: the words and their pronunciation are the source's, the timbre is the
        reference's."""
        import torch

        with self.lock:
            if self.model is None:
                raise HTTPException(503, "model not loaded")
            pieces = [out["tts_speech"] for out in self.model.inference_vc(str(source), str(wav), stream=False, speed=speed)]
        if not pieces:
            raise HTTPException(500, "the model produced no audio")
        return torch.cat(pieces, dim=1).squeeze(0).clamp(-1.0, 1.0).float().cpu().numpy()

    @property
    def sample_rate(self) -> int:
        return int(getattr(self.model, "sample_rate", SAMPLE_RATE)) if self.model is not None else SAMPLE_RATE


engine = Engine()
app = FastAPI(title="Voice Teaching Studio TTS")


class TTSRequest(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    reference_audio: str
    prompt_text: str = ""
    instruct: str = Field(default="", max_length=300)
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    seed: Optional[int] = None
    mode: Mode = "auto"
    trim_breath: bool = True


class VCRequest(BaseModel):
    source_audio: str
    reference_audio: str
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    # Also return the source's speech tokens (x-source-tokens, comma-separated): the LM-level
    # target a preference pair can use.
    tokens: bool = False


class PrepareRequest(BaseModel):
    source_audio: str
    out_wav: str
    transcript: Optional[str] = None
    language: str = "auto"
    max_seconds: float = Field(default=12.0, ge=3.0, le=30.0)
    # False = the source is already a clean prompt (e.g. an imported prepared clip):
    # only convert to mono 24 kHz PCM, no denoise / loudnorm / run selection.
    process: bool = True


def wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    pcm = np.clip(samples * 32767, -32768, 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


@app.get("/health")
def health():
    info = {
        "status": "ok",
        "model": engine.model_id,
        "model_dir": engine.model_dir,
        "ready": engine.ready,
        "loading": engine.loading,
        "error": engine.error,
        "load_seconds": engine.load_seconds,
        "cosyvoice_repo": str(COSYVOICE_REPO),
        "cached_speakers": len(engine.speakers),
        "accel": engine.accel,
        "port": PORT,
    }
    try:
        import torch

        info["device"] = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
        if torch.cuda.is_available():
            free, total = torch.cuda.mem_get_info()
            info["gpu_free_gib"] = round(free / 1024**3, 2)
            info["gpu_total_gib"] = round(total / 1024**3, 2)
    except Exception:  # noqa: BLE001
        pass
    return info


@app.post("/v1/load")
def load():
    if not engine.ready:
        engine.load()
    if engine.error:
        raise HTTPException(500, engine.error)
    return {"ready": engine.ready, "load_seconds": engine.load_seconds}


@app.post("/v1/unload")
def unload():
    engine.unload()
    return {"ready": engine.ready}


@app.post("/v1/tts")
def tts(req: TTSRequest):
    wav = Path(req.reference_audio)
    if not wav.is_file():
        raise HTTPException(400, f"reference audio not found: {wav}")
    if not engine.ready:
        engine.load()
        if not engine.ready:
            raise HTTPException(503, engine.error or "model failed to load")
    seed = req.seed if req.seed is not None else random.randint(0, 2**31 - 1)
    started = time.monotonic()
    samples, mode = engine.synthesize(req.text, wav, req.prompt_text, req.instruct, req.mode, req.speed, seed)
    sr = engine.sample_rate
    trimmed_ms = 0
    if req.trim_breath:
        samples, trimmed_ms = trim_lead_breath(samples, req.text, sr)
    elapsed = time.monotonic() - started
    duration = len(samples) / sr
    LOG.info("tts mode=%s chars=%d instruct=%d seed=%d speed=%.2f -> %.2fs audio in %.2fs (rtf %.2f, breath -%dms)",
             mode, len(req.text), len(req.instruct), seed, req.speed, duration, elapsed,
             elapsed / max(duration, 1e-3), trimmed_ms)
    return Response(
        content=wav_bytes(samples, sr),
        media_type="audio/wav",
        headers={
            "x-model": engine.model_id,
            "x-sample-rate": str(sr),
            "x-audio-duration": f"{duration:.3f}",
            "x-elapsed-seconds": f"{elapsed:.3f}",
            "x-seed": str(seed),
            "x-mode": mode,
            "x-trimmed-ms": str(trimmed_ms),
        },
    )


@app.post("/v1/vc")
def vc(req: VCRequest):
    """Say what `source_audio` says, pronounced the way it is pronounced there, in the voice of
    `reference_audio`. At most 30 s of source (the speech tokenizer's limit)."""
    source, wav = Path(req.source_audio), Path(req.reference_audio)
    for path in (source, wav):
        if not path.is_file():
            raise HTTPException(400, f"audio not found: {path}")
    if not engine.ready:
        engine.load()
        if not engine.ready:
            raise HTTPException(503, engine.error or "model failed to load")
    started = time.monotonic()
    try:
        samples = engine.convert(source, wav, req.speed)
    except AssertionError:
        raise HTTPException(422, "the source is longer than 30 s")
    sr = engine.sample_rate
    elapsed = time.monotonic() - started
    duration = len(samples) / sr
    LOG.info("vc -> %.2fs audio in %.2fs", duration, elapsed)
    headers = {"x-model": engine.model_id, "x-sample-rate": str(sr),
               "x-audio-duration": f"{duration:.3f}", "x-elapsed-seconds": f"{elapsed:.3f}"}
    if req.tokens:
        with engine.lock:
            token, _ = engine.model.frontend._extract_speech_token(str(source))
        headers["x-source-tokens"] = ",".join(str(int(t)) for t in token.flatten().tolist())
    return Response(content=wav_bytes(samples, sr), media_type="audio/wav", headers=headers)


@app.post("/v1/tts/stream")
def tts_stream(req: TTSRequest):
    """Raw mono 16-bit PCM at x-sample-rate, sent chunk by chunk while CosyVoice is still
    synthesizing the rest. No breath trim (it needs the whole take) and speed must be 1.0."""
    wav = Path(req.reference_audio)
    if not wav.is_file():
        raise HTTPException(400, f"reference audio not found: {wav}")
    if req.speed != 1.0:
        raise HTTPException(400, "streaming synthesis only supports speed 1.0")
    mode = engine._check_mode(req.mode, req.prompt_text, req.instruct)  # fail before the first byte
    if not engine.ready:
        engine.load()
        if not engine.ready:
            raise HTTPException(503, engine.error or "model failed to load")
    seed = req.seed if req.seed is not None else random.randint(0, 2**31 - 1)
    sr = engine.sample_rate

    # Synthesis runs on its own thread, which holds the engine lock and hands chunks over a
    # small queue. A client that hangs up mid-sentence (a listener talking over the voice) used
    # to leave this body generator suspended with the lock held: Starlette stops iterating a
    # sync body on disconnect but does not close it, so every later request waited forever.
    # Now the worker stops as soon as the body is closed, and on its own once nobody has taken
    # a chunk for STREAM_ABANDON_S, so the lock is released either way.
    stop = threading.Event()
    pieces: queue.Queue = queue.Queue(maxsize=4)
    stats = {"first": None, "samples": 0, "started": time.monotonic()}

    def hand(item) -> bool:
        """Queue one item for the body; False once the client is gone (closed or silent)."""
        waited = 0.0
        while not stop.is_set():
            try:
                pieces.put(item, timeout=0.1)
                return True
            except queue.Full:
                waited += 0.1
                if waited >= STREAM_ABANDON_S:
                    stop.set()
        return False

    def work():
        chunks = engine.synthesize_stream(req.text, wav, req.prompt_text, req.instruct, mode, seed)
        last = None
        try:
            for chunk in chunks:
                if stats["first"] is None:
                    stats["first"] = time.monotonic() - stats["started"]
                stats["samples"] += len(chunk)
                if not hand(chunk):
                    break
        except BaseException as error:  # handed to the body, which raises it in the response
            last = error
        finally:
            chunks.close()  # same thread as the iteration: exits `with engine.lock`
            if last is not None:
                hand(last)
            # The end marker must not push out audio still waiting to be sent; once the client
            # is gone nothing is waiting for it, so it may displace whatever is left.
            if not hand(None):
                _offer(pieces, None)
            LOG.info("tts/stream mode=%s chars=%d seed=%d -> %.2fs audio, first chunk %.3fs, total %.2fs%s",
                     mode, len(req.text), seed, stats["samples"] / sr, stats["first"] or 0.0,
                     time.monotonic() - stats["started"],
                     ", stopped early (client gone)" if stop.is_set() else "")

    async def body():
        # Async on purpose: when the client hangs up, Starlette cancels the response task, and
        # the cancellation lands here, in the wait for the next chunk, so `finally` stops the
        # worker at once instead of letting it finish a sentence nobody will hear.
        threading.Thread(target=work, daemon=True, name="tts-stream").start()
        try:
            while True:
                item = await asyncio.to_thread(_take, pieces)
                if item is _EMPTY:
                    continue
                if item is None:
                    return
                if isinstance(item, BaseException):
                    raise item
                yield np.clip(item * 32767, -32768, 32767).astype("<i2").tobytes()
        finally:
            stop.set()

    return StreamingResponse(body(), media_type="application/octet-stream", headers={
        "x-model": engine.model_id,
        "x-sample-rate": str(sr),
        "x-sample-format": "s16le",
        "x-seed": str(seed),
        "x-mode": mode,
    })


# ---- reference preparation ----

def _run(args: list[str]) -> str:
    done = subprocess.run(args, capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise HTTPException(500, f"{args[0]} failed: {done.stderr[-800:]}")
    return done.stderr


def _duration(path: Path) -> float:
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                            "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True)
    try:
        return float(probe.stdout.strip())
    except ValueError:
        raise HTTPException(400, "ffprobe could not read the recording") from None


def _speech_runs(path: Path, total: float) -> list[tuple[float, float]]:
    log = _run(["ffmpeg", "-hide_banner", "-i", str(path), "-af",
                "silencedetect=noise=-35dB:d=0.6", "-f", "null", "-"])
    edges = [float(v) for v in re.findall(r"silence_(?:start|end): ([\d.]+)", log)]
    bounds = [0.0, *edges, total]
    runs = [(bounds[i], bounds[i + 1]) for i in range(0, len(bounds) - 1, 2)]
    return [(a, b) for a, b in runs if b - a > 0.3]


def _pauses(path: Path) -> list[float]:
    """Start times of short pauses (>= 0.2 s under -30 dB): phrase and sentence boundaries."""
    log = _run(["ffmpeg", "-hide_banner", "-i", str(path), "-af",
                "silencedetect=noise=-30dB:d=0.2", "-f", "null", "-"])
    return [float(v) for v in re.findall(r"silence_start: ([\d.]+)", log)]


def _transcribe(path: Path, language: str) -> tuple[str, str]:
    global _WHISPER
    if _WHISPER is None:
        from faster_whisper import WhisperModel

        _WHISPER = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
    model = _WHISPER
    lang = None if language == "auto" else language
    segments, info = model.transcribe(str(path), beam_size=5, language=lang)
    text = "".join(s.text for s in segments).strip()
    detected = info.language if info is not None else (language if language != "auto" else "en")
    return text, detected


@app.post("/v1/prepare")
def prepare(req: PrepareRequest):
    """Decode any recording, denoise, pick the best speech run, cap it, write 24 kHz mono wav."""
    src = Path(req.source_audio)
    if not src.is_file():
        raise HTTPException(400, f"source audio not found: {src}")
    out = Path(req.out_wav)
    out.parent.mkdir(parents=True, exist_ok=True)
    if not req.process:
        _run(["ffmpeg", "-hide_banner", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
              "-t", f"{req.max_seconds:.3f}", "-c:a", "pcm_s16le", str(out)])
        duration = _duration(out)
        if req.transcript and req.transcript.strip():
            transcript, language = req.transcript.strip(), req.language
            if language == "auto":
                language = "zh" if re.search(r"[\u4e00-\u9fff]", transcript) else "en"
        else:
            transcript, language = _transcribe(out, req.language)
        LOG.info("copied prepared prompt %s: %.2fs, lang=%s", out.name, duration, language)
        return {"prompt_wav": str(out), "transcript": transcript, "duration": round(duration, 3),
                "language": language, "source_duration": round(duration, 3), "segment": [0.0, round(duration, 3)]}
    tmp = out.with_suffix(".denoised.wav")
    _run(["ffmpeg", "-hide_banner", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
          "-af", DENOISE, "-c:a", "pcm_s16le", str(tmp)])
    total = _duration(tmp)
    runs = _speech_runs(tmp, total) or [(0.0, total)]
    # Merge adjacent runs while the merged span stays under the cap: a natural pause inside
    # the prompt is fine, the goal is the longest continuous stretch of actual speech.
    # Every window that starts at a speech run and extends across following runs while
    # it fits the cap; keep the one holding the most speech.
    def speech_in(a: float, b: float) -> float:
        return sum(max(0.0, min(b, r1) - max(a, r0)) for r0, r1 in runs)

    windows = [(a, min(total, a + req.max_seconds)) for a, _ in runs]
    start, end = max(windows, key=lambda w: speech_in(*w))
    # Pull the end back to the last speech run inside the window so the prompt does not
    # finish on silence or a chopped word.
    inside = [r for r in runs if r[0] < end]
    end = min(end, inside[-1][1]) if inside else end
    capped = speech_in(end, total) > 0.3
    if capped:
        # The cap lands inside continuous speech. Never cut a word in half: move the end
        # back to the last phrase pause, as long as at least half the cap (and 3 s) stays.
        floor = start + max(3.0, req.max_seconds * 0.5)
        candidates = [t for t in _pauses(tmp) if floor <= t <= end]
        if candidates:
            end = candidates[-1]
    # Keep the pad the silence detector already sits inside; then cap.
    start = max(0.0, start - 0.05)
    end = min(total, end + 0.1, start + req.max_seconds)
    if end - start < 1.0:
        raise HTTPException(400, f"only {end - start:.1f}s of speech found; record at least 3 s")
    # Input-side seeking (-ss/-to before -i) restarts timestamps at zero, which the fade
    # filters need; with output-side seeking the fade-out lands before the cut and the
    # whole prompt comes out silent.
    _run(["ffmpeg", "-hide_banner", "-y", "-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-i", str(tmp),
          "-af", "afade=t=in:d=0.02,afade=t=out:st={:.3f}:d=0.03".format(end - start - 0.03),
          "-c:a", "pcm_s16le", str(out)])
    tmp.unlink(missing_ok=True)
    duration = _duration(out)
    speech_total = sum(b - a for a, b in runs)
    covers_all = speech_in(start, end) >= 0.95 * speech_total
    if req.transcript and req.transcript.strip() and covers_all:
        # The given transcript matches the prompt only when the cut kept (almost) all the
        # speech; a transcript of words that are not in the clip misleads zero-shot mode.
        transcript, language, source = req.transcript.strip(), req.language, "given"
        if language == "auto":
            language = "zh" if re.search(r"[一-鿿]", transcript) else "en"
    else:
        transcript, language = _transcribe(out, req.language)
        source = "whisper"
    LOG.info("prepared %s: %.2fs from %.2fs source (run %.2f-%.2f%s), %d transcript chars (%s), lang=%s",
             out.name, duration, total, start, end, ", capped at a pause" if capped else "",
             len(transcript), source, language)
    return {"prompt_wav": str(out), "transcript": transcript, "transcript_source": source,
            "duration": round(duration, 3), "language": language, "source_duration": round(total, 3),
            "segment": [round(start, 3), round(end, 3)], "capped": capped}


@app.get("/v1/profiles")
def list_profiles() -> list[dict]:
    """Reference clips this machine can synthesize from, with absolute wav paths, so a client on
    another host (the digital human, the motion arena) never needs the studio's files."""
    root = Path(__file__).resolve().parent.parent
    out: list[dict] = []
    if PROFILES_FILE:
        src = Path(PROFILES_FILE)
        try:
            items = json.loads(src.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return out
        for p in items:
            wav = (src.parent.parent / p["wav"]).resolve() if not os.path.isabs(p.get("wav", "")) else Path(p["wav"])
            out.append({**p, "wav": str(wav)})
        return out
    try:
        items = json.loads((root / "data" / "voice-profiles.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return out
    for p in items:
        if not p.get("promptAudioPath"):
            continue
        out.append({"id": p.get("id"), "name": p.get("name"), "emotion": p.get("emotion", "neutral"), "language": p.get("language", "en"),
                    "wav": str(root / "public" / str(p["promptAudioPath"]).lstrip("/")), "promptText": p.get("promptText", ""),
                    "durationSeconds": p.get("durationSeconds")})
    return out


# Optional feature modules, each exposing a FastAPI `router`; they import this module
# lazily inside their handlers to reach `engine`, `MODEL_ID`, `MODELS_DIR`, `_run`, `_transcribe`.
import importlib  # noqa: E402

for _name in ("qc", "metrics", "train", "export"):
    try:
        _mod = importlib.import_module(_name)
    except ModuleNotFoundError as exc:
        if exc.name != _name:
            LOG.warning("feature module %s failed to import: %s", _name, exc)
        continue
    app.include_router(_mod.router)
    LOG.info("feature module %s mounted", _name)


if __name__ == "__main__":
    import uvicorn

    if os.environ.get("STUDIO_TTS_PRELOAD", "1") == "1":
        engine.load()
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
