"""Exercise the real reader HTTP handler with synthetic credentials and no API traffic."""
import http.client
import json
import os
from pathlib import Path
import runpy
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

import requests


KEYS = {"deepseek": "fake-local-deepseek-384", "gpt": "fake-local-openai-927",
        "google": "fake-local-google-108"}
FILES = {"deepseek": "deepseek.key", "gpt": "openai.key", "google": "google.key"}
MODELS = {"deepseek": "deepseek-flash", "gpt": "gpt-4.1-mini"}
ENV_KEYS = {"OPENAI_API_KEY": "fake-env-gpt", "DEEPSEEK_API_KEY": "fake-env-ds",
            "GOOGLE_TRANSLATE_API_KEY": "fake-env-google"}
CLIENT_KEY = "fake-client-override"
ENDPOINTS = {
    "gpt": "https://api.openai.com/v1/responses",
    "deepseek": "https://api.deepseek.com/chat/completions",
}


class ReaderAPITests(unittest.TestCase):
    def setUp(self):
        # These must never be used, even after deleting a key file.
        env = patch.dict(os.environ, ENV_KEYS)
        env.start()
        self.addCleanup(env.stop)
        # The local client uses http.client. All requests library traffic is blocked.
        guard = patch("requests.sessions.Session.send", side_effect=AssertionError("external request"))
        self.guard = guard.start()
        self.addCleanup(guard.stop)
        self.addCleanup(self.guard.assert_not_called)
        api = patch("requests.post")
        self.api = api.start()
        self.addCleanup(api.stop)

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        module = runpy.run_path(str(Path(__file__).with_name("reader.pyw")))
        handler = module["Handler"]
        globals_ = handler.do_POST.__globals__
        self.server = module["ThreadingHTTPServer"](("127.0.0.1", 0), handler)
        self.addCleanup(self.server.server_close)
        self.server.keys = module["KeyStore"](Path(temp.name) / "private")
        self.directory = self.server.keys.directory
        host = f"127.0.0.1:{self.server.server_port}"
        globals_.update(host=host, origin="http://" + host)
        self.headers = {"Origin": globals_["origin"], "X-Reader": globals_["token"],
                        "Content-Type": "application/json"}
        thread = Thread(target=self.server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)

    def assert_public(self, data):
        for key in (*KEYS.values(), *ENV_KEYS.values(), CLIENT_KEY):
            self.assertNotIn(key, str(data))

    def post(self, path, payload, *, headers=None, expected=200):
        client = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        try:
            client.request("POST", path, body=None if payload is None else json.dumps(payload).encode(),
                           headers=self.headers if headers is None else headers)
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, expected)
            self.assert_public(response.getheaders())
            self.assert_public(body)
            if expected == 200:
                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                result = json.loads(body)
                self.assert_public(result)
                return result
        finally:
            client.close()

    def save_keys(self):
        response = self.post("/keys/update", {"changes": KEYS})
        self.assertEqual(response, {"status": dict.fromkeys(KEYS, "saved")})

    def assert_files(self, keys):
        expected = {FILES[id_]: value.encode("ascii") for id_, value in keys.items()}
        actual = {p.name: p.read_bytes() for p in self.directory.iterdir()} if self.directory.exists() else {}
        self.assertEqual(actual, expected)

    def test_status_partial_update_and_removal(self):
        result = self.post("/keys/status", {})
        self.assertEqual(result, {"status": dict.fromkeys(KEYS, "missing"), "directory": str(self.directory),
                                  "defaultDirectory": str(self.directory), "locationError": ""})
        self.save_keys()
        self.assert_files(KEYS)
        self.assertIn("error", self.post("/keys/update", {"changes": {"unknown": CLIENT_KEY}}))
        self.assertIn("error", self.post("/keys/delete", {"provider": "google.key"}))
        result = self.post("/keys/update", {"changes": {"deepseek": "", "gpt": CLIENT_KEY}})
        self.assertEqual(result, {"status": dict.fromkeys(KEYS, "saved")})
        remaining = {**KEYS, "gpt": CLIENT_KEY}
        self.assert_files(remaining)
        for provider in KEYS:
            del remaining[provider]
            result = self.post("/keys/delete", {"provider": provider})
            self.assert_files(remaining)
            states = {p: "saved" if p in remaining else "missing" for p in KEYS}
            self.assertEqual(result, {"status": states})
            self.assertEqual(self.post("/keys/status", {})["status"], states)
            self.assertEqual(self.post("/keys/delete", {"provider": provider}), result)
        self.api.assert_not_called()

    def test_authorization_precedes_all_api_operations(self):
        self.save_keys()
        for path in ("/keys/status", "/keys/update", "/keys/delete", "/keys/directory", "/keys/browse",
                     "/translate", "/translate/deepseek"):
            payload = {"provider": "gpt", "changes": {"gpt": CLIENT_KEY}}
            for header in ("Origin", "Host", "X-Reader"):
                with self.subTest(path=path, header=header):
                    self.post(path, payload, expected=403,
                              headers={**self.headers, header: "invalid"})
            self.post(path, payload, expected=403, headers={})
        self.assert_files(KEYS)
        self.api.assert_not_called()

    def test_recovery_does_not_allow_operations_with_stale_session(self):
        old={**self.headers, "X-Reader":"f"*48, "X-Reader-Window":"00000000-0000-4000-8000-000000000001"}
        for path in ("/ping","/window/close","/keys/status","/library/list"):
            self.post(path,None,headers=old,expected=403)
        for override in ({"Origin":"https://example.invalid"}, {"Host":"example.invalid"},
                         {"Sec-Fetch-Site":"cross-site"}, {"X-Reader":""}):
            self.post("/session",None,headers={**old,**override},expected=403)
        session=self.post("/session",None,headers=old)
        self.assertEqual(session["token"],self.headers["X-Reader"])
        renewed={**old,"X-Reader":session["token"]}
        self.assertEqual(self.post("/ping",None,headers=renewed),{})
        self.assertEqual(self.post("/window/close",None,headers=renewed),{})
        self.api.assert_not_called()

    def test_legacy_analysis_unavailable_and_keys_not_static(self):
        self.save_keys()
        self.post("/analyze", {"provider": "gpt", "mode": "summary", "model": MODELS["gpt"],
                               "text": "A paper"}, expected=404)
        for path in ("analysis.mjs", "analysis.css", *FILES.values()):
            client = http.client.HTTPConnection(*self.server.server_address, timeout=5)
            try:
                client.request("GET", "/" + path)
                response = client.getresponse()
                self.assertEqual(response.status, 404, path)
                self.assert_public(response.read())
            finally:
                client.close()
        self.api.assert_not_called()

    def operations(self):
        for provider, model in MODELS.items():
            payload = {"text": "Example passage", "key": CLIENT_KEY, "model": model}
            translation = dict(payload, engine=provider, lang="zh-CN")
            yield provider, "/translate", translation
            if provider == "deepseek":
                yield provider, "/translate/deepseek", translation

    def test_provider_key_routing_and_public_response(self):
        self.save_keys()
        for provider, path, payload in self.operations():
            with self.subTest(provider=provider, path=path):
                self.api.reset_mock()
                response = self.api.return_value
                response.status_code = 200
                response.json.return_value = (
                    {"status": "completed", "output": [{"type": "message", "role": "assistant",
                     "content": [{"type": "output_text", "text": "测试文本"}]}]}
                    if provider == "gpt" else
                    {"choices": [{"finish_reason": "stop", "message": {"content": "测试文本"}}]}
                )
                self.assertEqual(self.post(path, payload), {"text": "测试文本"})
                self.api.assert_called_once()
                args, options = self.api.call_args
                self.assertEqual(args, (ENDPOINTS[provider],))
                self.assertEqual(options["headers"]["Authorization"], "Bearer " + KEYS[provider])
                self.assertFalse(options["allow_redirects"])
                self.assertEqual(options["json"]["model"], payload["model"])
                self.assertIn(payload["text"], str(options["json"]))
                self.assert_public(options["json"])

    def test_missing_key_cannot_use_other_service_or_request_key(self):
        for provider, path, payload in self.operations():
            with self.subTest(provider=provider, path=path):
                self.save_keys()
                self.post("/keys/delete", {"provider": provider})
                self.assertIn("error", self.post(path, payload))
        self.api.assert_not_called()

    def test_google_uses_only_its_file_then_returns_to_public_translation(self):
        self.save_keys()
        payload = {"engine": "google", "text": "Google file test", "lang": "en", "key": CLIENT_KEY}
        with patch.dict("google_translate._cache", clear=True), patch("requests.Session.post") as google:
            google.return_value.status_code = 200
            google.return_value.json.return_value = {"data": {"translations": [{"translatedText": "Cloud"}]}}
            self.assertEqual(self.post("/translate", payload), {"text": "Cloud"})
            google.assert_called_once()
            self.assertEqual(google.call_args.kwargs["headers"]["X-Goog-Api-Key"], KEYS["google"])
            self.assert_public(google.call_args.kwargs["json"])
            self.post("/keys/delete", {"provider": "google"})
            google.reset_mock()
            google.return_value.json.return_value = [[["Public", "source"]]]
            self.assertEqual(self.post("/translate", payload), {"text": "Public"})
            google.assert_called_once()
            self.assertNotIn("X-Goog-Api-Key", google.call_args.kwargs.get("headers", {}))
            self.assert_public(google.call_args)
        self.api.assert_not_called()

    def test_incomplete_translation_does_not_replace_finished_result(self):
        self.save_keys()
        response = self.api.return_value
        response.status_code = 200
        payload = {"engine": "gpt", "lang": "zh-CN", "text": "Example", "model": MODELS["gpt"]}
        for status, item_status in [("incomplete", "completed"), ("completed", "incomplete")]:
            response.json.return_value = {"status": status, "output": [
                {"type": "message", "role": "assistant", "status": item_status,
                 "content": [{"type": "output_text", "text": "部分译文"}]}]}
            result = self.post("/translate", payload)
            self.assertIn("error", result)
            self.assertNotIn("text", result)

    def test_wrong_model_and_wrong_engine_are_not_forwarded(self):
        self.save_keys()
        for provider in ("gpt", "deepseek"):
            result = self.post("/translate/deepseek", {"engine": provider, "model": MODELS["gpt"],
                                                       "lang": "zh-CN", "text": "A paper"})
            self.assertIn("error", result)
        self.api.assert_not_called()

    def test_upstream_auth_errors_do_not_echo_credentials(self):
        self.save_keys()
        for provider, path, payload in self.operations():
            with self.subTest(provider=provider, path=path):
                self.api.reset_mock()
                response = self.api.return_value
                response.status_code = 401
                response.text = "Rejected " + KEYS[provider]
                response.raise_for_status.side_effect = requests.HTTPError(response.text, response=response)
                result = self.post(path, payload)
                self.api.assert_called_once()
                self.assertIn("401", result["error"])


if __name__ == "__main__":
    unittest.main()
