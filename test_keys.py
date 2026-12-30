"""Local file tests run only in temporary stores with synthetic credentials."""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from key_store import KeyStore


KEYS = {"deepseek": "test-only-ds-123", "gpt": "test-only-oa-234", "google": "test-only-gg-345"}
FILES = {"deepseek": "deepseek.key", "gpt": "openai.key", "google": "google.key"}
EMPTY = dict.fromkeys(KEYS, "missing")
SAVED = dict.fromkeys(KEYS, "saved")


class KeyStoreTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, OPENAI_API_KEY="env-only-gpt",
                         DEEPSEEK_API_KEY="env-only-deepseek", GOOGLE_TRANSLATE_API_KEY="env-only-google")
        env.start()
        self.addCleanup(env.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name) / "测试目录"
        self.store = KeyStore(self.directory)
        self.paths = {provider: self.directory / name for provider, name in FILES.items()}

    def test_local_files_only(self):
        self.assertEqual(self.store.status(), EMPTY)
        self.assertEqual(self.store.update({"google": ""}), EMPTY)
        for provider in KEYS:
            self.assertEqual(self.store.get(provider), "")
            self.assertEqual(self.store.delete(provider), EMPTY)
        self.assertFalse(self.directory.exists())

    def test_plain_files_and_restart(self):
        self.assertEqual(self.store.update(KEYS), SAVED)
        self.assertCountEqual(self.directory.iterdir(), self.paths.values())
        fresh = KeyStore(self.directory)
        for provider, path in self.paths.items():
            self.assertEqual(path.read_bytes(), KEYS[provider].encode("ascii"))
            self.assertEqual(fresh.get(provider), KEYS[provider])
        self.assertEqual(fresh.status(), SAVED)
        fresh.update({"gpt": "  replacement  ", "deepseek": ""})
        self.assertEqual(self.store.get("gpt"), "replacement")
        self.assertEqual(self.store.get("deepseek"), KEYS["deepseek"])
        self.assertEqual(self.store.get("google"), KEYS["google"])

    def test_delete_directly_and_independently(self):
        self.store.update(KEYS)
        expected = SAVED.copy()
        for provider, path in self.paths.items():
            expected[provider] = "missing"
            self.assertEqual(self.store.delete(provider), expected)
            self.assertFalse(path.exists())
            self.assertEqual(self.store.get(provider), "")
            self.assertEqual(self.store.delete(provider), expected)
            self.assertEqual(KeyStore(self.directory).status(), expected)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_external_changes_not_cached(self):
        self.store.update(KEYS)
        self.paths["deepseek"].write_bytes(b"new-file-content\r\n")
        self.assertEqual(self.store.get("deepseek"), "new-file-content")
        self.paths["google"].unlink()
        self.assertEqual(self.store.get("google"), "")
        self.assertEqual(self.store.status(), {**SAVED, "google": "missing"})

    def test_validation(self):
        for value in (None, [], {"unknown": "test"}, {"gpt": None}, {"google": 0},
                      {"gpt": "test\nsecret"}, {"deepseek": " "}, {"gpt": "x" * 4097},
                      {"deepseek": "valid", "gpt": "invalid secret"}):
            with self.assertRaises(ValueError) as exc:
                self.store.update(value)
            self.assertNotIn("secret", str(exc.exception))
        for provider in ("../gpt", "unknown", None, []):
            with self.assertRaises(ValueError):
                self.store.get(provider)
            with self.assertRaises(ValueError):
                self.store.delete(provider)
        with self.assertRaises(ValueError):
            KeyStore(self.directory / ".." / "elsewhere")
        self.assertFalse(self.directory.exists())

    def test_invalid_content_is_isolated_and_deletable(self):
        self.store.update(KEYS)
        for raw in (b"", b"two words", b"test-secret\nsecond", b"\xff", b"A" * 4097):
            self.paths["gpt"].write_bytes(raw)
            self.assertEqual(self.store.status(), {**SAVED, "gpt": "unavailable"})
            with self.assertRaises(ValueError) as exc:
                self.store.get("gpt")
            self.assertNotIn("test-secret", str(exc.exception))
        self.store.delete("deepseek")
        self.assertFalse(self.paths["deepseek"].exists())
        self.assertEqual(self.store.delete("gpt"), {**EMPTY, "google": "saved"})
        self.assertFalse(self.paths["gpt"].exists())
        self.assertEqual(self.store.get("google"), KEYS["google"])

    def test_reject_hardlink(self):
        self.directory.mkdir()
        original = self.directory / "original"
        original.write_bytes(b"unchanged")
        os.link(original, self.paths["gpt"])
        with self.assertRaises(ValueError):
            self.store.update(KEYS)
        with self.assertRaises(ValueError):
            self.store.get("gpt")
        with self.assertRaises(ValueError):
            self.store.delete("gpt")
        self.assertFalse(self.paths["deepseek"].exists())
        self.assertTrue(self.paths["gpt"].exists())
        self.assertEqual(original.read_bytes(), b"unchanged")

    def test_failed_update_keeps_previous_file(self):
        self.store.update(KEYS)
        with patch("key_store.os.replace", side_effect=OSError("test-secret")):
            with self.assertRaises(ValueError) as exc:
                self.store.update({"gpt": "replacement"})
            self.assertNotIn("test-secret", str(exc.exception))
        self.assertEqual(self.paths["gpt"].read_bytes(), KEYS["gpt"].encode("ascii"))
        self.assertCountEqual(self.directory.iterdir(), self.paths.values())

    def test_failed_delete_does_not_claim_success(self):
        self.store.update(KEYS)
        with patch.object(Path, "unlink", side_effect=PermissionError("test-secret")):
            with self.assertRaises(ValueError) as exc:
                self.store.delete("google")
            self.assertNotIn("test-secret", str(exc.exception))
        self.assertEqual(self.store.status(), SAVED)


if __name__ == "__main__":
    unittest.main()
