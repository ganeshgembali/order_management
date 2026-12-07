import contextlib
import io
import os
import unittest
from unittest.mock import patch

from sie_sdk.client.errors import ProvisioningError, RequestError, ServerError

import verify_sie_models as verify

ENV = {"SIE_BASE_URL": "https://api.example.test", "SIE_API_KEY": "sk-sie-very-secret-key-value"}


class FakeClient:
    """Stands in for SIEClient. Records every inference call."""

    def __init__(self, listed=None, missing=(), failures=None):
        self.listed = listed if listed is not None else [
            {"name": "Qwen/Qwen3.8-27B-FP8", "inputs": ["text"], "outputs": ["text"]},
            {"name": "BAAI/bge-m3", "inputs": ["text"], "outputs": ["dense", "sparse", "multivector"]},
            {"name": "zai-org/GLM-OCR", "inputs": ["image"], "outputs": ["json"]},
            {"name": "openai/whisper-large-v3-turbo", "inputs": ["audio"], "outputs": ["json"]},
        ]
        self.missing = set(missing)
        self.failures = failures or {}
        self.inference_calls = []

    def list_models(self):
        return self.listed

    def get_model(self, name):
        if name in self.missing:
            raise RequestError("not found", code="MODEL_NOT_FOUND", status_code=404)
        return {"name": name, "inputs": [], "outputs": []}

    def _maybe_fail(self, model):
        if model in self.failures:
            raise self.failures[model]

    def chat_completions(self, model, messages, **kwargs):
        self.inference_calls.append(("chat", model, kwargs))
        self._maybe_fail(model)
        return {"id": "chatcmpl-1", "choices": [{"message": {"content": "OK"}}], "usage": {"total_tokens": 20}}

    def encode(self, model, item, **kwargs):
        self.inference_calls.append(("encode", model, kwargs))
        self._maybe_fail(model)
        return {"dense": [0.1] * 1024, "request": {"id": "req-emb", "credits_debited_decimal": "0.000010"}}

    def extract(self, model, item, **kwargs):
        self.inference_calls.append(("extract", model, item, kwargs))
        self._maybe_fail(model)
        if "images" in item:
            return {"entities": [{"text": "RICE 20 BAGS", "label": "markdown"}], "request": {"id": "req-ocr"}}
        return {"data": {"text": "", "language": None, "duration_ms": 1000}, "request": {"id": "req-stt"}}

    def estimate(self, endpoint, body):
        return {"estimated_credits": 1}


def run(argv, client):
    output = io.StringIO()
    with patch.dict(os.environ, ENV), patch("verify_sie_models.get_sie_client", return_value=client), \
            contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        code = verify.main(argv)
    return code, output.getvalue()


class SmokeTestTests(unittest.TestCase):
    def test_all_four_models_pass_with_the_documented_request_shapes(self):
        client = FakeClient()
        code, output = run(["--smoke-test"], client)
        self.assertEqual(code, 0)
        self.assertEqual(output.count(f"[{verify.AVAILABLE}]"), 4)
        self.assertIn("Summary: 4/4", output)
        self.assertIn("dense vector, 1024 dimensions", output)
        self.assertIn("text: 'RICE 20 BAGS'", output)
        self.assertIn("empty transcript (expected for the built-in tone sample)", output)
        self.assertIn("request req-ocr", output)
        kinds = [call[0] for call in client.inference_calls]
        self.assertEqual(kinds, ["chat", "encode", "extract", "extract"])
        ocr_item, stt_item = client.inference_calls[2][2], client.inference_calls[3][2]
        self.assertTrue(ocr_item["images"][0].startswith(b"\x89PNG"))
        self.assertEqual(stt_item["audio"]["format"], "wav")
        self.assertLess(len(stt_item["audio"]["data"]), 40_000)
        for call in client.inference_calls:
            self.assertTrue(call[-1]["wait_for_capacity"])
            self.assertEqual(call[-1]["provision_timeout_s"], 300.0)

    def test_each_failure_category_is_reported(self):
        client = FakeClient(
            listed=[
                {"name": "Qwen/Qwen3.8-27B-FP8", "inputs": ["text"], "outputs": ["text"]},
                {"name": "BAAI/bge-m3", "inputs": ["text"], "outputs": ["dense"]},
                {"name": "zai-org/GLM-OCR", "inputs": ["text"], "outputs": ["json"]},
            ],
            missing={"openai/whisper-large-v3-turbo"},
            failures={
                "Qwen/Qwen3.8-27B-FP8": ProvisioningError("scaling from zero", retry_after=30),
                "BAAI/bge-m3": ServerError("boom", code="INTERNAL", status_code=500),
            },
        )
        code, output = run(["--smoke-test", "--provision-timeout", "60"], client)
        self.assertEqual(code, 1)
        self.assertIn("cold start did not finish within 60s", output)
        self.assertIn(f"[{verify.FAILED}]\n  text embedding: BAAI/bge-m3\n  ServerError, HTTP 500, INTERNAL", output)
        self.assertIn(f"[{verify.UNSUPPORTED}]\n  OCR: zai-org/GLM-OCR", output)
        self.assertIn(f"[{verify.NOT_AVAILABLE}]\n  speech-to-text: openai/whisper-large-v3-turbo", output)
        self.assertIn("Summary: 0/4", output)
        self.assertNotIn("extract", [call[0] for call in client.inference_calls], "no paid call for unsupported or missing models")

    def test_rejected_key_stops_before_any_inference(self):
        class Rejected(FakeClient):
            def list_models(self):
                raise RequestError("unauthorized", code="UNAUTHORIZED", status_code=401)

        client = Rejected()
        code, output = run(["--smoke-test"], client)
        self.assertEqual(code, 2)
        self.assertIn("Check SIE_API_KEY", output)
        self.assertEqual(client.inference_calls, [])

    def test_only_runs_a_subset_and_custom_samples_are_size_limited(self):
        client = FakeClient()
        code, output = run(["--smoke-test", "--only", "embedding"], client)
        self.assertEqual(code, 0)
        self.assertEqual([call[0] for call in client.inference_calls], ["encode"])
        with self.assertRaises(ValueError):
            with patch("os.path.getsize", return_value=10 * 1024 * 1024):
                verify.read_sample("big.jpg")


class FreeModeTests(unittest.TestCase):
    def test_catalogue_and_estimate_make_no_inference_requests(self):
        for argv in (["--catalogue"], ["--estimate"]):
            client = FakeClient(missing={"lightonai/LightOnOCR-3-4B"})
            code, output = run(argv, client)
            self.assertEqual(code, 0)
            self.assertEqual(client.inference_calls, [], argv)
            self.assertIn("No inference requests were made.", output)

    def test_a_mode_is_required_and_secrets_are_never_printed(self):
        output = io.StringIO()
        with patch.dict(os.environ, ENV), contextlib.redirect_stderr(output), self.assertRaises(SystemExit):
            verify.main([])
        code, printed = run(["--catalogue"], FakeClient())
        self.assertNotIn("sk-sie-very-secret-key-value", printed)
        self.assertIn("SIE_API_KEY: configured (28 characters, value hidden)", printed)
        self.assertIn("SIE_BASE_URL: https://api.example.test", printed)

    def test_missing_configuration_is_reported(self):
        output = io.StringIO()
        with patch.dict(os.environ, {"SIE_BASE_URL": "", "SIE_API_KEY": ""}), contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            self.assertEqual(verify.main(["--smoke-test"]), 2)
        self.assertIn("SIE_API_KEY: missing", output.getvalue())


if __name__ == "__main__":
    unittest.main()
