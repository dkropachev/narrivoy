import importlib.util
from pathlib import Path
import unittest

import numpy as np


source = Path(__file__).resolve().parents[1] / "generation/book-onboarding/verify.py"
spec = importlib.util.spec_from_file_location("book_narration_verify", source)
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)


class SunoEchoTests(unittest.TestCase):
    def setUp(self):
        # Distinct broadband bursts model words separated by brief pauses.
        rate = verify.ASR_RATE
        rng = np.random.default_rng(819)
        self.voice = rng.normal(0, 0.08, rate * 6).astype(np.float32)
        for start in range(0, len(self.voice), rate // 2):
            self.voice[start:start + rate // 8] = 0

    def test_flags_a_delayed_copy_at_the_same_lag_across_the_passage(self):
        for milliseconds in (70, 280, 520):
            with self.subTest(milliseconds=milliseconds):
                lag = verify.ASR_RATE * milliseconds // 1000
                echo = np.pad(self.voice, (0, lag))
                echo[lag:] += 0.48 * self.voice
                self.assertEqual(verify.repeated_echo_delay(echo), milliseconds)

    def test_checks_two_separate_frames_in_a_short_take(self):
        rate = verify.ASR_RATE
        dry = self.voice[:int(rate * 2.4)]
        lag = int(rate * 0.28)
        echo = dry.copy()
        echo[lag:] += 0.48 * dry[:-lag]
        self.assertEqual(verify.repeated_echo_delay(echo), 280)
        self.assertIsNone(verify.repeated_echo_delay(dry))

    def test_does_not_flag_dry_audio_or_a_single_coincidental_repeat(self):
        self.assertIsNone(verify.repeated_echo_delay(self.voice))
        lag = verify.ASR_RATE * 280 // 1000
        once = self.voice.copy()
        once[lag:lag + verify.ASR_RATE] += 0.48 * self.voice[:verify.ASR_RATE]
        self.assertIsNone(verify.repeated_echo_delay(once))
