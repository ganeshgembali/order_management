"""Voice-note validation, FFmpeg normalisation and SIE error handling.

No live SIE requests: every model call is mocked. Tests marked "real FFmpeg"
run only when an FFmpeg binary is available (FFMPEG_PATH or PATH).
"""

import base64
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from sie_sdk.client.errors import (
    InsufficientCreditsError,
    ProvisioningError,
    RateLimitError,
    RequestError,
    ServerError,
)

import app as app_module
import media_service
import sie_service
from test_media_service import MODELS, ogg_opus, wav_bytes

MAX = media_service.limits()["audioMaxSeconds"]


def decode_error():
    return RequestError("audio decode failed: unexpected end of file", code="INVALID_REQUEST", status_code=400)


class OggValidationTests(unittest.TestCase):
    def test_valid_file_reports_codec_duration_and_end_of_stream(self):
        info = media_service.validate_ogg(ogg_opus(7.5))
        self.assertEqual(info["codec"], "opus")
        self.assertEqual(info["pages"], 3)
        self.assertTrue(info["eos"])
        self.assertAlmostEqual(info["duration"], 7.5, places=2)

    def test_truncated_files_are_incomplete(self):
        data = ogg_opus(3)
        for cut in (len(data) - 1, len(data) - 30, 60, 30, 2):
            with self.subTest(cut=cut), self.assertRaises(media_service.MediaError) as raised:
                media_service.validate_ogg(data[:cut])
            self.assertEqual(raised.exception.code, "INCOMPLETE_AUDIO")

    def test_header_page_only_is_incomplete(self):
        first_page_end = ogg_opus(3).index(b"OggS", 4)
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.validate_ogg(ogg_opus(3)[:first_page_end])
        self.assertEqual(raised.exception.code, "INCOMPLETE_AUDIO")

    def test_flipped_byte_and_garbage_are_corrupt(self):
        data = bytearray(ogg_opus(3))
        data[-5] ^= 0xFF
        cases = {"crc mismatch": bytes(data), "trailing garbage": ogg_opus(3) + b"garbage!"}
        no_bos = bytearray(ogg_opus(3))
        no_bos[5] = 0
        cases["first page without BOS flag"] = bytes(no_bos)
        for name, sample in cases.items():
            with self.subTest(name), self.assertRaises(media_service.MediaError) as raised:
                media_service.validate_ogg(sample)
            self.assertEqual(raised.exception.code, "CORRUPT_AUDIO")

    def test_crc_matches_the_ogg_reference_value(self):
        # CRC-32/MPEG-2 style, non-reflected, init 0: check value for "123456789".
        self.assertEqual(media_service.ogg_crc(b"123456789"), 0x89A1897F)


@patch.dict(os.environ, MODELS)
class ProcessAudioTests(unittest.TestCase):
    def stt_ok(self):
        return ({"data": {"text": "twenty bags of rice", "language": "en", "duration_ms": 3000}}, {"request_id": "r1"})

    @patch("sie_service.extract_item")
    def test_truncated_voice_note_is_rejected_before_conversion_or_model_call(self, extract):
        with patch("media_service.normalize_audio") as normalize:
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("audio", ogg_opus(4)[:-20])
        self.assertEqual(raised.exception.code, "INCOMPLETE_AUDIO")
        normalize.assert_not_called()
        extract.assert_not_called()

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item")
    def test_ogg_without_ffmpeg_is_a_non_retryable_service_error(self, extract, _ffmpeg):
        with self.assertRaises(media_service.ServiceError) as raised:
            media_service.process("audio", ogg_opus(4))
        self.assertEqual(raised.exception.code, "FFMPEG_UNAVAILABLE")
        self.assertFalse(raised.exception.retryable)
        extract.assert_not_called()

    @patch("media_service.ffmpeg_binary", return_value="/opt/ffmpeg")
    @patch("sie_service.extract_item")
    def test_ogg_is_normalised_to_16k_mono_wav_before_whisper(self, extract, _ffmpeg):
        extract.return_value = self.stt_ok()
        with patch("media_service.normalize_audio", return_value=wav_bytes(3)) as normalize:
            result = media_service.process("audio", ogg_opus(3))
        self.assertEqual(normalize.call_args.args[1], "ogg")
        self.assertEqual(normalize.call_args.args[3], MAX)
        audio = extract.call_args.args[1]["audio"]
        self.assertEqual(audio["format"], "wav")
        info = media_service.wav_info(audio["data"])
        self.assertEqual((info["channels"], info["rate"], info["sampleWidth"]), (1, 16000, 2))
        self.assertEqual(result.text, "twenty bags of rice")

    @patch("media_service.ffmpeg_binary", return_value="/opt/ffmpeg")
    @patch("sie_service.extract_item")
    def test_duration_limit_is_checked_again_after_conversion(self, extract, _ffmpeg):
        with patch("media_service.normalize_audio", return_value=wav_bytes(MAX + 1)):
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("audio", wav_bytes(2))
        self.assertEqual(raised.exception.code, "AUDIO_TOO_LONG")
        extract.assert_not_called()

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item")
    def test_wav_with_a_header_longer_than_the_data_is_rejected(self, extract, _ffmpeg):
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.process("audio", wav_bytes(3)[:20000])
        self.assertEqual(raised.exception.code, "CORRUPT_AUDIO")
        extract.assert_not_called()

    def test_size_limit_is_preserved(self):
        with patch.dict(os.environ, {"MEDIA_AUDIO_MAX_BYTES": "1000"}):
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("audio", wav_bytes(2))
        self.assertEqual(raised.exception.code, "FILE_TOO_LARGE")

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item", side_effect=decode_error())
    def test_sie_decoder_error_becomes_a_permanent_corrupt_audio_error(self, _extract, _ffmpeg):
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.process("audio", wav_bytes(2))
        self.assertEqual(raised.exception.code, "CORRUPT_AUDIO")

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item", side_effect=ServerError("busy", code="INTERNAL", status_code=500))
    def test_transient_sie_errors_are_raised_for_retry(self, _extract, _ffmpeg):
        with self.assertRaises(ServerError):
            media_service.process("audio", wav_bytes(2))


class FfmpegTests(unittest.TestCase):
    def run_normalize(self, completed=None, side_effect=None, output=None):
        def fake_run(command, **kwargs):
            if side_effect:
                raise side_effect
            if output is not None:
                with open(command[-1], "wb") as handle:
                    handle.write(output)
            return completed or subprocess.CompletedProcess(command, 0, b"", b"")

        with patch("media_service.ffmpeg_binary", return_value="/opt/ffmpeg"), \
                patch("subprocess.run", side_effect=fake_run) as run:
            result = media_service.normalize_audio(ogg_opus(3), "ogg", 30, MAX)
        return result, run.call_args.args[0]

    def test_command_produces_16k_mono_pcm_wav_with_a_duration_cap(self):
        result, command = self.run_normalize(output=wav_bytes(3))
        self.assertEqual(command[0], "/opt/ffmpeg")
        for flag, value in (("-ac", "1"), ("-ar", "16000"), ("-c:a", "pcm_s16le"), ("-f", "wav"), ("-t", str(MAX + 1))):
            self.assertEqual(command[command.index(flag) + 1], value)
        self.assertIn("-xerror", command)
        self.assertEqual(media_service.wav_info(result)["rate"], 16000)

    def test_ffmpeg_decode_failures_are_structured_media_errors(self):
        for stderr, code in ((b"Error opening input: End of file", "INCOMPLETE_AUDIO"),
                             (b"Invalid data found when processing input", "CORRUPT_AUDIO")):
            with self.subTest(code), self.assertRaises(media_service.MediaError) as raised:
                self.run_normalize(completed=subprocess.CompletedProcess([], 1, b"", stderr))
            self.assertEqual(raised.exception.code, code)

    def test_empty_or_wrong_format_output_is_rejected(self):
        with self.assertRaises(media_service.MediaError) as raised:
            self.run_normalize(output=b"")
        self.assertEqual(raised.exception.code, "CORRUPT_AUDIO")
        with self.assertRaises(media_service.ServiceError) as raised:
            self.run_normalize(output=wav_bytes(1, rate=8000))
        self.assertEqual(raised.exception.code, "AUDIO_CONVERSION_FAILED")

    def test_timeout_is_retryable_and_a_broken_binary_is_not(self):
        with self.assertRaises(media_service.ServiceError) as raised:
            self.run_normalize(side_effect=subprocess.TimeoutExpired("ffmpeg", 30))
        self.assertEqual((raised.exception.code, raised.exception.retryable), ("AUDIO_CONVERSION_TIMEOUT", True))
        with self.assertRaises(media_service.ServiceError) as raised:
            self.run_normalize(side_effect=PermissionError("denied"))
        self.assertEqual((raised.exception.code, raised.exception.retryable), ("FFMPEG_UNAVAILABLE", False))

    def test_ffmpeg_path_setting_and_path_lookup(self):
        with tempfile.NamedTemporaryFile() as binary:
            with patch.dict(os.environ, {"FFMPEG_PATH": binary.name}):
                self.assertEqual(media_service.ffmpeg_binary(), binary.name)
        with patch.dict(os.environ, {"FFMPEG_PATH": "/does/not/exist/ffmpeg"}):
            self.assertIsNone(media_service.ffmpeg_binary())
        with patch.dict(os.environ, {"FFMPEG_PATH": ""}), patch("shutil.which", return_value="/usr/bin/ffmpeg"):
            self.assertEqual(media_service.ffmpeg_binary(), "/usr/bin/ffmpeg")


REAL_FFMPEG = media_service.ffmpeg_binary()


@unittest.skipUnless(REAL_FFMPEG, "real FFmpeg not available (set FFMPEG_PATH to run these)")
class RealFfmpegTests(unittest.TestCase):
    """Uses a real OGG/Opus file encoded by FFmpeg, like a WhatsApp voice note."""

    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as folder:
            target = os.path.join(folder, "voice.ogg")
            subprocess.run(
                [REAL_FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                 "-i", "sine=frequency=300:duration=2", "-ac", "1", "-ar", "48000",
                 "-c:a", "libopus", "-b:a", "16k", target],
                check=True, timeout=60,
            )
            with open(target, "rb") as handle:
                cls.voice = handle.read()

    def test_real_opus_note_validates_and_converts(self):
        info = media_service.validate_ogg(self.voice)
        self.assertEqual(info["codec"], "opus")
        self.assertTrue(info["eos"])
        self.assertAlmostEqual(info["duration"], 2.0, delta=0.1)
        wav = media_service.normalize_audio(self.voice, "ogg", 60, MAX)
        details = media_service.wav_info(wav)
        self.assertEqual((details["channels"], details["rate"], details["sampleWidth"]), (1, 16000, 2))
        self.assertAlmostEqual(details["duration"], 2.0, delta=0.1)

    def test_real_truncated_note_is_caught_before_ffmpeg(self):
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.validate_ogg(self.voice[: len(self.voice) // 2])
        self.assertEqual(raised.exception.code, "INCOMPLETE_AUDIO")

    @patch.dict(os.environ, MODELS)
    @patch("sie_service.extract_item")
    def test_full_pipeline_sends_wav_to_whisper(self, extract):
        extract.return_value = ({"data": {"text": "", "language": None}}, {})
        media_service.process("audio", self.voice)
        audio = extract.call_args.args[1]["audio"]
        self.assertEqual(audio["format"], "wav")
        self.assertTrue(audio["data"].startswith(b"RIFF"))


class ClassificationTests(unittest.TestCase):
    def test_sie_errors_are_classified(self):
        cases = [
            (decode_error(), "SIE_INVALID_INPUT", False, True),
            (RequestError("bad", status_code=415), "SIE_INVALID_INPUT", False, True),
            (RequestError("no key", status_code=401), "SIE_AUTH_FAILED", False, False),
            (InsufficientCreditsError("top up"), "SIE_INSUFFICIENT_CREDITS", False, False),
            (RateLimitError("slow down"), "SIE_RATE_LIMITED", True, False),
            (ServerError("busy", status_code=503), "SIE_UNAVAILABLE", True, False),
            (ProvisioningError("scaling"), "SIE_UNAVAILABLE", True, False),
            (sie_service.SIEItemError("MODEL_LOADING"), "SIE_ITEM_MODEL_LOADING", True, False),
            (sie_service.SIEItemError("DECODE_FAILED"), "SIE_ITEM_DECODE_FAILED", False, True),
        ]
        for error, code, retryable, invalid in cases:
            with self.subTest(code=code, error=type(error).__name__):
                result = sie_service.classify_sie_error(error)
                self.assertEqual((result["code"], result["retryable"], result["invalidInput"]), (code, retryable, invalid))
        self.assertIsNone(sie_service.classify_sie_error(ValueError("not SIE")))

    @patch("sie_service.get_sie_client")
    def test_item_level_errors_raise_sie_item_error(self, get_client):
        get_client.return_value.extract.return_value = {"error": {"code": "DECODE_FAILED"}}
        with self.assertRaises(sie_service.SIEItemError) as raised:
            sie_service.extract_item("openai/whisper-large-v3-turbo", {"audio": {"data": b"x", "format": "wav"}})
        self.assertEqual(raised.exception.code, "DECODE_FAILED")


TEST_SERVICE_KEY = "test-service-key-0123456789abcdefghijkl"


@patch.dict(os.environ, {**MODELS, "AI_SERVICE_API_KEY": TEST_SERVICE_KEY})
class EndpointTests(unittest.TestCase):
    """HTTP-level behaviour of /media/extract through FastAPI."""

    def setUp(self):
        self.client = TestClient(
            app_module.app,
            raise_server_exceptions=False,
            headers={"X-Service-Key": TEST_SERVICE_KEY},
        )

    def post_audio(self, data: bytes):
        return self.client.post("/media/extract", json={"kind": "audio", "data": base64.b64encode(data).decode()})

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item", side_effect=decode_error())
    def test_sie_decode_error_is_a_200_structured_failure_not_a_500(self, _extract, _ffmpeg):
        response = self.post_audio(wav_bytes(2))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["ok"], False)
        self.assertEqual(response.json()["errorCode"], "CORRUPT_AUDIO")

    def test_truncated_ogg_is_a_structured_failure(self):
        response = self.post_audio(ogg_opus(4)[:-10])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["errorCode"], "INCOMPLETE_AUDIO")

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item", side_effect=ServerError("busy", code="INTERNAL", status_code=503))
    def test_transient_sie_failure_is_json_503_and_retryable(self, _extract, _ffmpeg):
        response = self.post_audio(wav_bytes(2))
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"]["retryable"], True)
        self.assertEqual(response.json()["detail"]["code"], "SIE_UNAVAILABLE")

    @patch("media_service.ffmpeg_binary", return_value=None)
    def test_missing_ffmpeg_is_json_502_and_not_retryable(self, _ffmpeg):
        response = self.post_audio(ogg_opus(3))
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["detail"], {
            "code": "FFMPEG_UNAVAILABLE",
            "retryable": False,
            "message": "FFmpeg is required to convert WhatsApp voice notes. Install it or set FFMPEG_PATH.",
        })

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item", side_effect=InsufficientCreditsError("top up"))
    def test_billing_failure_is_not_retryable(self, _extract, _ffmpeg):
        response = self.post_audio(wav_bytes(2))
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["detail"]["code"], "SIE_INSUFFICIENT_CREDITS")
        self.assertFalse(response.json()["detail"]["retryable"])

    @patch("app.generate_text", side_effect=KeyError("unexpected"))
    def test_unexpected_errors_anywhere_return_json(self, _generate):
        response = self.client.post("/extract-order", json={"text": "20 bags rice"})
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.headers["content-type"], "application/json")
        self.assertEqual(response.json()["detail"]["code"], "INTERNAL_ERROR")

    def test_config_reports_ffmpeg_availability(self):
        self.assertIn("ffmpegAvailable", self.client.get("/config").json())


if __name__ == "__main__":
    unittest.main()
