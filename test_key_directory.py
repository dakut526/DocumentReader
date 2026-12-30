"""Directory changes use only an isolated temporary store and fake keys."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from key_store import KeyStore


KEYS = {"deepseek": "fake-directory-ds", "gpt": "fake-directory-openai"}
STATUS = {"deepseek": "saved", "gpt": "saved", "google": "missing"}


class KeyDirectoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.default = self.root / "默认目录"
        self.target = self.root / "迁移测试" / "用户 目录"
        self.library = self.root / "文库"
        self.library.mkdir()
        self.store = self.reopen()

    def reopen(self):
        return KeyStore(self.default, excluded=(self.library,), sandbox=self.root)

    def move(self, destination):
        return self.store.relocate(str(destination), str(self.store.directory))

    def check_keys(self, directory):
        self.assertEqual((directory / "deepseek.key").read_text("ascii"), KEYS["deepseek"])
        self.assertEqual((directory / "openai.key").read_text("ascii"), KEYS["gpt"])
        self.assertFalse((directory / "google.key").exists())

    def test_move_reopen_and_restore_default(self):
        self.store.update(KEYS)
        unrelated = self.default / "notes.txt"
        unrelated.write_bytes(b"untouched")
        result = self.move(self.target)
        self.assertEqual(result["directory"], str(self.target))
        self.assertEqual(result["defaultDirectory"], str(self.default))
        self.assertEqual(result["status"], STATUS)
        self.assertFalse(result["locationError"])
        self.assertFalse(list(self.default.glob("*.key")))
        self.assertEqual(unrelated.read_bytes(), b"untouched")
        self.check_keys(self.target)
        config = json.loads(self.store.config.read_text(encoding="utf-8"))
        self.assertEqual(config, {"directory": str(self.target)})
        self.store = self.reopen()
        self.assertEqual(self.store.describe(), result)
        self.assertEqual(self.store.get("deepseek"), KEYS["deepseek"])
        self.assertEqual(self.store.get("google"), "")
        self.move(self.default)
        self.assertEqual(self.reopen().directory, self.default)
        self.assertFalse(self.store.config.exists())
        self.assertFalse(list(self.target.glob("*.key")))
        self.check_keys(self.default)

    def test_change_before_any_keys_then_save_and_delete(self):
        self.move(self.target)
        self.assertFalse(list(self.target.iterdir()))
        self.store = self.reopen()
        self.store.update({"google": "fake-directory-google"}, expected=str(self.target))
        self.assertFalse((self.default / "google.key").exists())
        self.assertEqual((self.target / "google.key").read_bytes(), b"fake-directory-google")
        self.store.delete("google", expected=str(self.target))
        self.assertFalse(list(self.target.iterdir()))
        self.assertEqual(self.reopen().directory, self.target)

    def test_conflict_never_overwrites_or_partially_moves(self):
        self.store.update(KEYS)
        self.target.mkdir(parents=True)
        foreign = self.target / "openai.key"
        foreign.write_bytes(b"unrelated-key")
        with self.assertRaises(ValueError) as exc:
            self.move(self.target)
        self.assertNotIn("unrelated-key", str(exc.exception))
        self.assertNotIn(KEYS["gpt"], str(exc.exception))
        self.assertEqual(foreign.read_bytes(), b"unrelated-key")
        self.assertFalse((self.target / "deepseek.key").exists())
        self.assertEqual(self.store.directory, self.default)
        self.assertEqual(self.reopen().directory, self.default)
        self.check_keys(self.default)

    def test_identical_destination_file_is_reused(self):
        self.store.update(KEYS)
        self.target.mkdir(parents=True)
        existing = self.target / "deepseek.key"
        content = (KEYS["deepseek"] + "\r\n").encode("ascii")
        existing.write_bytes(content)
        self.move(self.target)
        self.assertEqual(existing.read_bytes(), content)
        self.assertFalse(list(self.default.glob("*.key")))
        self.assertEqual(self.reopen().status(), STATUS)
        self.assertEqual(self.store.get("deepseek"), KEYS["deepseek"])

    def test_config_write_failure_preserves_previous_path_and_existing_files(self):
        self.store.update(KEYS)
        self.move(self.target)
        before = self.store.config.read_bytes()
        next_dir = self.root / "另一个目录"
        next_dir.mkdir()
        existing = next_dir / "openai.key"
        existing.write_bytes(KEYS["gpt"].encode("ascii"))
        with patch("key_store.os.replace", side_effect=PermissionError("fake-secret")):
            with self.assertRaises(ValueError) as exc:
                self.move(next_dir)
        self.assertNotIn("fake-secret", str(exc.exception))
        self.assertEqual(list(next_dir.iterdir()), [existing])
        self.assertEqual(existing.read_bytes(), KEYS["gpt"].encode("ascii"))
        self.assertEqual(self.store.config.read_bytes(), before)
        self.assertEqual(self.store.directory, self.target)
        self.assertEqual(self.reopen().directory, self.target)
        self.check_keys(self.target)

    def test_invalid_and_library_paths(self):
        self.store.update(KEYS)
        file = self.root / "不是文件夹.txt"
        file.write_bytes(b"unchanged")
        for path in (None, 42, "", " ", "relative", "bad\0name", str(file),
                     str(file / "folder"), str(self.root / ".." / "another"),
                     str(self.library), str(self.library / "分类"), self.root.anchor):
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.store.relocate(path, str(self.default))
        self.assertEqual(file.read_bytes(), b"unchanged")
        self.assertEqual(list(self.library.iterdir()), [])
        self.assertEqual(self.store.directory, self.default)
        self.check_keys(self.default)

    def test_stale_window_cannot_change_or_remove_current_keys(self):
        self.store.update(KEYS)
        stale = self.store.describe()["directory"]
        self.move(self.target)
        with self.assertRaises(ValueError):
            self.store.update({"gpt": "overwritten"}, expected=stale)
        with self.assertRaises(ValueError):
            self.store.delete("deepseek", expected=stale)
        with self.assertRaises(ValueError):
            self.store.relocate(str(self.default), stale)
        self.assertEqual(self.reopen().directory, self.target)
        self.check_keys(self.target)

    def test_failed_source_cleanup_warns_and_keeps_committed_copy(self):
        self.store.update(KEYS)
        blocked = self.default / "deepseek.key"
        unlink = Path.unlink

        def deny_one(path, *args, **kwargs):
            if path == blocked:
                raise PermissionError("busy")
            return unlink(path, *args, **kwargs)

        with patch.object(Path, "unlink", deny_one):
            result = self.move(self.target)
        self.assertIn(blocked.name, result["warning"])
        self.assertNotIn(KEYS["deepseek"], result["warning"])
        self.assertTrue(blocked.exists())
        self.assertFalse((self.default / "openai.key").exists())
        self.assertEqual(self.reopen().directory, self.target)
        self.check_keys(self.target)


if __name__ == "__main__":
    unittest.main()
