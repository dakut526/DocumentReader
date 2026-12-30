"""Offline tests for the translation client. All HTTP requests are intercepted."""
from concurrent.futures import ThreadPoolExecutor
import os
import threading
import unittest
from unittest.mock import Mock, patch

import requests

import google_translate as gt


def response(text="译文", code=200, headers=None):
    r = Mock(status_code=code, headers=headers or {})
    r.json.return_value = [[[text, "source"]]]
    return r


class GoogleTests(unittest.TestCase):
    def stub(self, p):
        self.addCleanup(p.stop)
        return p.start()

    def setUp(self):
        self.stub(patch.dict(os.environ, {"GOOGLE_TRANSLATE_API_KEY": ""}))
        self.stub(patch.object(gt, "sleep"))
        self.http = self.stub(patch.object(requests.Session, "request"))
        self.http.return_value = response()
        gt._cache.clear()
        self.addCleanup(gt._cache.clear)

    def test_success_and_cache_ttl(self):
        clock = self.stub(patch.object(gt, "monotonic", return_value=100))
        for _ in range(2):
            self.assertEqual(gt.translate_google(" source ", "zh-CN"), "译文")
        self.assertEqual(self.http.call_count, 1)
        self.assertFalse(self.http.call_args.kwargs["allow_redirects"])
        clock.return_value += gt._CACHE_SECONDS+1
        gt.translate_google("source", "zh-CN")
        gt.translate_google("source", "en")
        self.assertEqual(self.http.call_count, 3)

    def test_temporary_failure_retries(self):
        self.http.side_effect = [requests.Timeout(), response(code=503), response("有效")]
        self.assertEqual(gt.translate_google("sample", "zh-CN"), "有效")
        self.assertEqual(self.http.call_count, 3)

    def test_errors_not_cached(self):
        self.http.side_effect = requests.exceptions.ProxyError("secret")
        with self.assertRaisesRegex(ValueError, "代理") as error:
            gt.translate_google("sample", "zh-CN")
        self.assertNotIn("secret", str(error.exception))
        self.assertEqual(self.http.call_count, 3)
        self.http.side_effect = None
        self.assertEqual(gt.translate_google("sample", "zh-CN"), "译文")

    def test_no_retry_on_quota_certificate_and_redirect(self):
        for n, error in enumerate([response(code=429), response(code=403),
                                   response(code=302), response(code=503, headers={"Retry-After":"15"}),
                                   requests.exceptions.SSLError("bad certificate")], 1):
            self.http.side_effect = [error]
            with self.assertRaises(ValueError):
                gt.translate_google("sample", "zh-CN")
            self.assertEqual(self.http.call_count, n)

    def test_invalid_response_and_limits(self):
        for text in ["", "x" * 5001]:
            with self.assertRaises(ValueError):
                gt.translate_google(text, "en")
        self.http.assert_not_called()
        self.http.return_value.json.return_value = [["html"]]
        with self.assertRaisesRegex(ValueError, "识别"):
            gt.translate_google("sample", "zh-CN")

    def test_fallback_on_unsupported_method(self):
        self.http.side_effect = [response(code=405),response()]
        gt.translate_google("sample", "zh-CN")
        self.assertEqual([c.args[0] for c in self.http.call_args_list], ["POST","GET"])

    def test_long_text_reconstructed_with_cached_prefix(self):
        text = ("This is an example. " * 57 + "\n\n" + "示例中文。" * 623).strip()
        parts = list(gt._parts(text))
        self.assertEqual("".join(t+s for t,s in parts), text)
        self.assertTrue(all(0 < len(t) <= gt._PART_LEN for t,s in parts))
        self.http.side_effect = [response(parts[0][0]),response(code=429)]
        with self.assertRaisesRegex(ValueError,"429"):
            gt.translate_google(text, "zh-CN")
        self.http.side_effect = lambda *a,**k: response(k["data"]["q"])
        self.assertEqual(gt.translate_google(text, "zh-CN"), text)
        self.assertEqual(sum(c.kwargs["data"]["q"] == parts[0][0] for c in self.http.call_args_list), 1)

    def test_shared_deadline(self):
        clock = self.stub(patch.object(gt, "monotonic", return_value=10))
        def slow(*args,**kwargs):
            clock.return_value += gt._TIME_BUDGET+1
            return response()
        self.http.side_effect = slow
        with self.assertRaisesRegex(ValueError, "超时"):
            gt.translate_google("a"*1200+"b"*900, "zh-CN")
        self.assertEqual(self.http.call_count, 1)

    def test_concurrent_identical_selection(self):
        entered, release = threading.Event(), threading.Event()
        def block(*args,**kwargs):
            entered.set()
            release.wait(2)
            return response()
        self.http.side_effect = block
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(gt.translate_google, "sample", "en")
            self.assertTrue(entered.wait(2))
            second = pool.submit(gt.translate_google, "sample", "en")
            release.set()
            self.assertEqual(first.result(), second.result())
        self.assertEqual(self.http.call_count, 1)

    def test_cloud_is_opt_in_and_never_replays_or_falls_back(self):
        os.environ["GOOGLE_TRANSLATE_API_KEY"] = "must-not-be-used"
        self.http.side_effect = requests.Timeout()
        with self.assertRaisesRegex(ValueError, "超时"):
            gt.translate_google("sample", "zh-CN", "fake-key")
        self.assertEqual(self.http.call_count, 1)
        self.http.side_effect = None
        self.http.return_value.json.return_value = {"data":{"translations":[{"translatedText":"结果"}]}}
        self.assertEqual(gt.translate_google("sample", "zh-CN", "fake-key"), "结果")
        sent = self.http.call_args
        self.assertEqual(sent.kwargs["headers"]["X-Goog-Api-Key"], "fake-key")
        self.assertEqual(sent.args[1], gt._CLOUD)
        self.assertNotIn("fake-key", sent.args[1])


if __name__ == "__main__":
    unittest.main()
