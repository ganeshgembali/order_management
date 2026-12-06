import os
import unittest
from unittest.mock import patch

from sie_service import embed_text, generate_text, get_sie_client


class SIEServiceTests(unittest.TestCase):
    @patch.dict(os.environ, {"SIE_LLM_MODEL": "Qwen/Qwen3.8-27B-FP8"})
    @patch("sie_service.get_sie_client")
    def test_generate_text_uses_configured_chat_model(self, get_client):
        client = get_client.return_value
        client.chat_completions.return_value = {
            "choices": [{"message": {"content": "  ready  "}}]
        }

        result = generate_text("Say ready")

        self.assertEqual(result, "ready")
        client.chat_completions.assert_called_once_with(
            model="Qwen/Qwen3.8-27B-FP8",
            messages=[{"role": "user", "content": "Say ready"}],
            max_completion_tokens=256,
            read_timeout_s=25,
        )

    @patch.dict(os.environ, {"SIE_EMBEDDING_MODEL": "BAAI/bge-m3"})
    @patch("sie_service.get_sie_client")
    def test_embed_text_returns_expected_dense_vector(self, get_client):
        client = get_client.return_value
        client.encode.return_value = {"dense": [0.25] * 1024}

        result = embed_text("catalog item")

        self.assertEqual(len(result), 1024)
        client.encode.assert_called_once_with(
            model="BAAI/bge-m3",
            items={"text": "catalog item"},
            output_types=["dense"],
        )

    @patch.dict(os.environ, {"SIE_EMBEDDING_MODEL": "BAAI/bge-m3"})
    @patch("sie_service.get_sie_client")
    def test_embed_text_rejects_unexpected_dimension(self, get_client):
        get_client.return_value.encode.return_value = {"dense": [0.25] * 768}

        with self.assertRaisesRegex(RuntimeError, "received 768"):
            embed_text("catalog item")

    def test_client_requires_private_configuration(self):
        get_sie_client.cache_clear()
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "SIE_BASE_URL"):
                get_sie_client()
        get_sie_client.cache_clear()

    @patch.dict(
        os.environ,
        {
            "SIE_BASE_URL": "https://sie.example.test",
            "SIE_API_KEY": "test-key",
            "SIE_TIMEOUT_SECONDS": "12",
        },
        clear=True,
    )
    @patch("sie_service.SIEClient")
    def test_client_uses_bounded_configured_timeouts(self, client):
        get_sie_client.cache_clear()
        try:
            get_sie_client()
            client.assert_called_once_with(
                base_url="https://sie.example.test",
                api_key="test-key",
                timeout_s=12,
                connect_timeout_s=5,
                read_timeout_s=12,
            )
        finally:
            get_sie_client.cache_clear()


if __name__ == "__main__":
    unittest.main()
