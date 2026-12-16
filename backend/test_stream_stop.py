"""Run: python -m pytest backend/test_stream_stop.py

A stream closed mid-sentence must not leave CosyVoice's LM decoding on its own thread.
"""
import threading
import time

from server import halt_orphans, stoppable_generation


class FakeLLM:
    def __init__(self):
        self.calls = 0

    def inference(self, text=None, uuid=None):
        while True:  # decodes until told otherwise, as a long sentence does
            self.calls += 1
            time.sleep(0.005)
            yield 1


class FakeModel:
    """The parts of CosyVoice's model that tts() and llm_job use."""

    def __init__(self):
        self.llm = FakeLLM()
        self.tts_speech_token_dict, self.llm_end_dict = {}, {}
        self.hift_cache_dict, self.flow_cache_dict = {}, {}  # CosyVoice3 has no mel_overlap_dict

    def llm_job(self, uuid):
        for token in self.llm.inference(text="x", uuid=uuid):
            self.tts_speech_token_dict[uuid].append(token)
        self.llm_end_dict[uuid] = True

    def start(self, uuid):
        for state in (self.tts_speech_token_dict, self.hift_cache_dict, self.flow_cache_dict):
            state[uuid] = []
        self.llm_end_dict[uuid] = False
        thread = threading.Thread(target=self.llm_job, args=(uuid,))  # named "Thread-N (llm_job)"
        thread.start()
        return thread


def test_a_closed_stream_stops_its_generation_and_clears_its_state():
    model, stopped = FakeModel(), set()
    stoppable_generation(model, stopped)
    thread = model.start("a")
    time.sleep(0.05)
    halt_orphans(model, stopped, timeout_s=2)
    assert not thread.is_alive()
    assert model.llm_end_dict == {} and model.tts_speech_token_dict == {} and model.flow_cache_dict == {}
    assert stopped == set()


def test_the_patch_is_applied_once_and_leaves_finished_streams_alone():
    model, stopped = FakeModel(), set()
    stoppable_generation(model, stopped)
    patched = model.llm.inference
    stoppable_generation(model, stopped)
    assert model.llm.inference is patched
    halt_orphans(model, stopped)  # nothing running: a no-op
    assert stopped == set()


class FailingLLM:
    def inference(self, text=None, uuid=None):
        yield 1
        raise RuntimeError("CUDA out of memory")


def test_a_failed_generation_ends_and_is_kept_for_the_request():
    model, stopped, failures = FakeModel(), set(), []
    model.llm = FailingLLM()
    stoppable_generation(model, stopped, failures)
    model.start("b").join(2)
    # tts() polls llm_end_dict: it must be set, or the request waits forever under the lock.
    assert model.llm_end_dict["b"] is True
    assert model.tts_speech_token_dict["b"] == [1]
    assert [str(exc) for exc in failures] == ["CUDA out of memory"]
