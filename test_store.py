"""Run with python -B -m unittest -v test_store, using disposable libraries only."""
import io
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest

from library_store import LibraryStore


class LibraryStoreTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)
        self.root = self.base / "测试文库"
        self.template = self.base / "source.pdf"
        shutil.copyfile(Path(__file__).with_name("sample.pdf"), self.template)
        self.pdf = self.template.read_bytes()
        self.store = LibraryStore(self.root, self.template)

    def upload(self, parent="", name="论文.pdf", data=None):
        data = self.pdf if data is None else data
        return self.store.import_pdf(parent, name, io.BytesIO(data), len(data))

    def documents(self):
        return {entry["path"]: entry for entry in self.store.snapshot()["files"]}

    def test_sample_stays_deleted_and_template_survives(self):
        (example,) = self.documents()
        self.assertEqual(self.store.read_pdf(example), self.pdf)
        summary = self.store.preview_delete(example)
        self.assertEqual(summary["files"], 1)
        self.assertTrue((self.root / example).exists())
        self.store.delete(example, summary["token"])
        self.assertFalse((self.root / example).exists())
        self.assertEqual(self.template.read_bytes(), self.pdf)
        self.store = LibraryStore(self.root, self.template)
        self.assertFalse(self.documents())

    def test_nested_move_rename_and_progress_identity(self):
        top = self.store.mkdir("", "综述")
        folder = self.store.mkdir(top, "机器视觉")
        self.assertEqual(folder, "综述/机器视觉")
        self.assertTrue((self.root / folder).is_dir())
        doc = self.upload(folder)
        item = self.documents()[doc]
        self.assertEqual(item["size"], len(self.pdf))
        original = (self.root / doc).stat()
        title = "红外图像 / Thermal: 2026?"
        renamed = self.store.rename(doc, title, item["id"])
        self.assertEqual(renamed, doc)
        self.assertEqual((self.root / doc).stat().st_mtime_ns, original.st_mtime_ns)
        self.store = LibraryStore(self.root, self.template)
        self.assertEqual(self.documents()[doc]["displayName"], title)
        other = self.store.rename(top, "待读")
        renamed = other + "/机器视觉/论文.pdf"
        self.assertEqual(self.documents()[renamed]["id"], item["id"])
        target = self.store.mkdir("", "已读")
        moved = self.store.move(renamed, target)
        self.assertEqual(moved, "已读/论文.pdf")
        self.assertFalse((self.root / renamed).exists())
        self.assertEqual((self.root / moved).read_bytes(), self.pdf)
        self.assertEqual(self.documents()[moved]["id"], item["id"])
        final = self.store.move(moved, "")
        self.assertEqual(final, "论文.pdf")
        self.assertEqual(self.store.read_pdf(final), self.pdf)
        self.assertEqual(self.documents()[final]["displayName"], title)
        self.store.rename(final, "论文")
        self.assertEqual(self.documents()[final]["displayName"], "")

    def test_display_name_identity_and_deletion(self):
        doc = self.upload()
        with self.assertRaises(ValueError):
            self.store.rename(doc, "误修改", "wrong-id")
        with self.assertRaises(ValueError):
            self.store.rename(doc, "  ")
        self.store.rename(doc, "测试别名")
        self.store.delete(doc, self.store.preview_delete(doc)["token"])
        self.assertNotIn("测试别名", (self.root / ".leaf-titles.json").read_text(encoding="utf-8"))
        reimported = self.upload()
        self.assertEqual(self.documents()[reimported]["displayName"], "")

    def test_no_overwrites(self):
        first = self.upload()
        second = self.upload(data=self.pdf + b"\n")
        self.assertNotEqual(first, second)
        self.assertEqual(self.store.read_pdf(first), self.pdf)
        self.assertEqual(self.store.read_pdf(second), self.pdf + b"\n")
        folder = self.store.mkdir("", "待整理")
        third = self.upload(folder)
        self.store.rename(second, first)
        self.assertEqual(self.documents()[second]["displayName"], first)
        with self.assertRaises(ValueError):
            self.store.move(third, "")
        self.assertEqual(self.store.read_pdf(first), self.pdf)
        self.assertEqual(self.store.read_pdf(third), self.pdf)
        self.assertEqual(self.store.read_pdf(second), self.pdf + b"\n")

    def test_explicit_recursive_delete_counts_everything(self):
        folder = self.store.mkdir("", "临时")
        child = self.store.mkdir(folder, "二级")
        self.upload(folder)
        self.upload(child)
        extra = self.root / child / "notes.txt"
        extra.write_bytes(b"test")
        other = self.upload()
        summary = self.store.preview_delete(folder)
        self.assertEqual(summary["path"], folder)
        self.assertEqual(summary["files"], 2)
        self.assertEqual(summary["folders"], 2)
        self.assertEqual(summary["others"], 1)
        self.assertEqual(summary["bytes"], 2 * len(self.pdf) + 4)
        self.assertTrue(extra.exists())
        self.store.delete(folder, summary["token"])
        self.assertFalse((self.root / folder).exists())
        self.assertEqual(self.store.read_pdf(other), self.pdf)
        self.assertEqual(self.template.read_bytes(), self.pdf)

    def test_stale_delete_and_invalid_confirmation(self):
        folder = self.store.mkdir("", "待删除")
        doc = self.upload(folder)
        with self.assertRaises(ValueError):
            self.store.delete(folder, "invalid")
        confirmation = self.store.preview_delete(folder)
        with self.assertRaises(ValueError):
            self.store.delete(doc, confirmation["token"])
        confirmation = self.store.preview_delete(folder)
        added = self.root / folder / "new.txt"
        added.write_bytes(b"new")
        with self.assertRaises(ValueError):
            self.store.delete(folder, confirmation["token"])
        self.assertTrue(added.exists())
        self.assertEqual(self.store.read_pdf(doc), self.pdf)
        confirmation = self.store.preview_delete(folder)
        self.store.delete(folder, confirmation["token"])
        self.store.mkdir("", folder)
        with self.assertRaises(ValueError):
            self.store.delete(folder, confirmation["token"])
        self.assertTrue((self.root / folder).is_dir())

    def test_boundary_and_reserved_names(self):
        for path in ("", ".", "..", "../source.pdf", r"..\source.pdf",
                     str(self.template), "sub/../source.pdf"):
            with self.subTest(path=path):
                with self.assertRaises(ValueError):
                    self.store.preview_delete(path)
                with self.assertRaises(ValueError):
                    self.store.read_pdf(path)
        for name in ("", ".", "..", "NUL", "CON.txt", "LPT1", "bad:name",
                     "dir/sub", r"dir\sub", "bad?", "../outside"):
            with self.subTest(name=name):
                with self.assertRaises(ValueError):
                    self.store.mkdir("", name)
        doc = self.upload()
        with self.assertRaises(ValueError):
            self.store.move(doc, "..")
        self.assertEqual(self.store.rename(doc, "../escape.pdf"), doc)
        self.assertFalse((self.base / "escape.pdf").exists())
        self.assertEqual(self.template.read_bytes(), self.pdf)

    def test_invalid_or_truncated_upload_is_not_retained(self):
        before = self.documents()
        with self.assertRaises(ValueError):
            self.upload(data=b"not a PDF")
        with self.assertRaises(ValueError):
            self.store.import_pdf("", "截断.pdf", io.BytesIO(self.pdf), len(self.pdf) + 4)
        self.assertEqual(self.documents(), before)
        self.assertFalse((self.root / "截断.pdf").exists())


if __name__ == "__main__":
    unittest.main()
