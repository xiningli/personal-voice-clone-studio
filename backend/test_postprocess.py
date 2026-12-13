"""Run: python -m pytest backend/test_postprocess.py"""
import numpy as np

from postprocess import SAMPLE_RATE, starts_with_voiceless_fricative, trim_lead_breath

W = SAMPLE_RATE // 100
rng = np.random.default_rng(0)


def line(noise_frames: int = 10) -> np.ndarray:
    t = np.arange(40 * W) / SAMPLE_RATE
    grunt = 0.05 * np.sin(2 * np.pi * 120 * t[: 2 * W])
    noise = 0.05 * rng.standard_normal(noise_frames * W)  # breath, or a fricative
    voice = 0.3 * np.sin(2 * np.pi * 200 * t[: 40 * W - len(grunt) - len(noise)])
    return np.concatenate([grunt, noise, voice]).astype(np.float32)


def test_a_breath_before_a_vowel_is_spliced_out():
    out, ms = trim_lead_breath(line(), "Okay, let's go.")
    assert ms >= 100


def test_a_leading_voiceless_fricative_is_kept():
    for text in ("Sure, I can.", "Hello there.", "Fine.", "Think so.", "Certainly."):
        out, ms = trim_lead_breath(line(), text)
        assert ms <= 25, text  # only the grunt before the noise goes
        assert len(out) >= len(line()) - 3 * W


def test_a_short_clip_does_not_raise():
    short = (0.05 * rng.standard_normal(6 * W)).astype(np.float32)
    trim_lead_breath(short, "Yes.")


def test_which_leads_are_voiceless():
    assert starts_with_voiceless_fricative("“Sure”")
    assert starts_with_voiceless_fricative("city")
    assert not starts_with_voiceless_fricative("The cat")
    assert not starts_with_voiceless_fricative("cat")
    assert not starts_with_voiceless_fricative("Okay")


def test_a_text_the_normalizer_rejects_is_synthesized_raw():
    import sys
    import types

    sys.modules.setdefault("torch", types.ModuleType("torch"))
    from server import normalizes  # noqa: E402

    class Frontend:
        def text_normalize(self, text, split=True, text_frontend=True):
            if "+0" in text:
                raise AssertionError
            return [] if "://" in text else [text]

    assert normalizes(Frontend(), "Hello there.")
    assert not normalizes(Frontend(), "It grew by +0.89 GiB.")
    assert not normalizes(Frontend(), "Open wss://example.com/v2.")
