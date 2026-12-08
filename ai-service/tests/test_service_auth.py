"""Service-to-service authentication: only the backend may call the AI service."""

import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import app as app_module

KEY = "a-strong-service-key-for-tests-0123456789"


class ServiceKeyTests(unittest.TestCase):
    def client(self, headers=None):
        return TestClient(app_module.app, raise_server_exceptions=False, headers=headers or {})

    @patch.dict(os.environ, {"AI_SERVICE_API_KEY": KEY})
    def test_health_stays_public(self):
        response = self.client().get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    @patch.dict(os.environ, {"AI_SERVICE_API_KEY": KEY})
    def test_every_other_route_needs_the_key(self):
        anonymous = self.client()
        for method, path in [
            ("get", "/config"),
            ("post", "/embed"),
            ("post", "/generate"),
            ("post", "/extract-order"),
            ("post", "/media/extract"),
            ("post", "/edit-order"),
            ("post", "/rerank-products"),
            ("post", "/grounded-response"),
            ("get", "/docs"),
            ("get", "/openapi.json"),
        ]:
            response = getattr(anonymous, method)(path, **({"json": {}} if method == "post" else {}))
            self.assertEqual(response.status_code, 401, path)
            self.assertEqual(response.json()["detail"]["code"], "UNAUTHORIZED")
            self.assertNotIn(KEY, response.text)

    @patch.dict(os.environ, {"AI_SERVICE_API_KEY": KEY})
    def test_wrong_key_is_refused(self):
        for value in ["wrong", KEY[:-1], KEY + "x", ""]:
            response = self.client({"X-Service-Key": value}).get("/config")
            self.assertEqual(response.status_code, 401, value)

    @patch.dict(os.environ, {"AI_SERVICE_API_KEY": KEY})
    def test_correct_key_is_accepted(self):
        response = self.client({"X-Service-Key": KEY}).get("/config")
        self.assertEqual(response.status_code, 200)
        self.assertIn("models", response.json())
        # Request validation runs only after the key check passes.
        self.assertEqual(self.client({"X-Service-Key": KEY}).post("/embed", json={}).status_code, 422)

    def test_missing_or_short_key_closes_the_service(self):
        for value in ["", "short-key"]:
            with patch.dict(os.environ, {"AI_SERVICE_API_KEY": value}):
                response = self.client({"X-Service-Key": value}).get("/config")
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.json()["detail"]["code"], "SERVICE_KEY_NOT_CONFIGURED")
        with patch.dict(os.environ, {"AI_SERVICE_API_KEY": ""}):
            self.assertEqual(self.client().get("/health").status_code, 200)


if __name__ == "__main__":
    unittest.main()
