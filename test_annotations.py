"""Isolated tests for durable, PDF-independent highlights and comments."""
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from library_api import LibraryAPI


class AnnotationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "文库"
        self.sample = Path(__file__).with_name("sample.pdf")
        self.pdf = self.sample.read_bytes()
        self.reopen()
        self.folder = self.lib.mkdir("", "学术论文")
        self.path = self.lib.import_pdf(self.folder, "研究.pdf", io.BytesIO(self.pdf), len(self.pdf))
        self.file_id = self.id_for(self.path)
        self.index = self.root / ".leaf-annotations" / (self.file_id + ".json")
        self.item = {
            "id": "", "color": "yellow", "text": "多页标注 text", "note": "第一行\n第二行",
            "rects": [
                dict(page=1, x=0.4, y=0.9, w=0.6, h=0.1),
                dict(page=2, x=0.1, y=0.1, w=0.4, h=0.05),
            ]
        }

    def reopen(self):
        self.api = LibraryAPI(self.root, self.sample, testing=True)
        self.lib = self.api.store

    def id_for(self, path):
        return next(f["id"] for f in self.lib.snapshot()["files"] if f["path"] == path)

    def call(self, route, **args):
        payload = json.dumps({"id":self.file_id, "path":self.path, **args}).encode()
        handler = Mock(path="/library/" + route, rfile=io.BytesIO(payload))
        self.api.handle(handler, len(payload))
        return handler.reply.call_args.args[0]

    def test_api_restart_move_alias_and_unchanged_pdf(self):
        stamp = (self.root / self.path).stat().st_mtime_ns
        self.assertEqual(self.call("annotations"), {"marks":[]})
        self.assertFalse(self.index.exists())
        saved = self.call("mark", mark=self.item)["marks"]
        self.assertEqual(saved[0]["note"], self.item["note"])
        self.assertEqual(saved[0]["rects"], self.item["rects"])
        self.assertTrue(saved[0]["id"])
        self.assertEqual(self.lib.snapshot()["folders"], [{"name":self.folder,"path":self.folder}])
        self.lib.rename(self.path, "显示 / 别名", self.file_id)
        self.path = self.lib.move(self.path, "")
        self.reopen()
        self.assertEqual(self.call("annotations")["marks"], saved)
        self.assertEqual(self.lib.read_pdf(self.path), self.pdf)
        self.assertEqual((self.root / self.path).stat().st_mtime_ns, stamp)

    def test_partial_updates_and_individual_removal(self):
        first, = self.call("mark", mark=self.item)["marks"]
        second = {**self.item, "id":"6b8987b0-01c8-4f05-bb8a-fc6ef7a10ea1", "color":"pink", "note":""}
        second = self.call("mark", mark=second)["marks"][1]
        for color in ("green", "blue", "purple"):
            updated = self.call("mark", mark=dict(id=first["id"], color=color, note="new"))["marks"]
            self.assertEqual(updated, [{**first, "color":color, "note":"new"}, second])
        self.assertEqual(self.call("unmark", markId=first["id"])["marks"], [second])
        self.assertEqual(self.call("unmark", markId=second["id"])["marks"], [])
        self.assertFalse(self.index.exists())

    def test_validation_and_isolation(self):
        self.call("mark", mark=self.item)
        before = self.index.read_bytes()
        rect = self.item["rects"][0]
        for change in ({"page":0}, {"page":True}, {"w":-0.01}, {"x":0.9}, {"y":float("nan")},
                       {"x":"a"}, {"x":False}, {"h":0}):
            value = {**self.item, "rects":[{**rect, **change}]}
            self.assertIn("error", self.call("mark", mark=value))
        for change in ({"color":"red"}, {"text":""}, {"rects":[]}, {"note":"a"*5001},
                       {"text":"a"*20001}, {"id":"../../outside"}):
            self.assertIn("error", self.call("mark",mark={**self.item,**change}))
        self.assertIn("error", self.call("mark",id="../source",mark=self.item))
        self.assertIn("error", self.call("annotations",path=self.folder))
        self.assertIn("error", self.call("mark",mark=[]))
        self.assertIn("error", self.call("unmark",markId=[]))
        self.assertIn("error", self.call("mkdir",parent="",name=".LEAF-ANNOTATIONS"))
        self.assertEqual(before, self.index.read_bytes())

    def test_stale_delete_and_successful_folder_delete(self):
        old = self.lib.preview_delete(self.folder)
        self.call("mark", mark=self.item)
        with self.assertRaises(ValueError):
            self.lib.delete(self.folder, old["token"])
        self.assertTrue(self.index.exists())
        other = self.lib.import_pdf("", "研究.pdf", io.BytesIO(self.pdf), len(self.pdf))
        other_id = self.id_for(other)
        self.assertEqual(self.lib.annotations(other, other_id), [])
        saved = self.lib.mark(other, other_id, self.item)
        summary = self.lib.preview_delete(self.folder)
        self.assertEqual((summary["marks"], summary["files"], summary["others"]), (1,1,0))
        self.lib.delete(self.folder, summary["token"])
        self.assertFalse(self.index.exists())
        self.assertEqual(self.lib.annotations(other, other_id), saved)
        self.lib.delete(other, self.lib.preview_delete(other)["token"])
        self.assertFalse(list(self.index.parent.iterdir()))

    def test_atomic_write_failure_and_corrupt_index(self):
        self.call("mark", mark=self.item)
        before = self.index.read_bytes()
        with patch("library_store.os.replace", side_effect=OSError("write error")):
            self.assertIn("error", self.call("mark", mark=self.item))
        self.assertEqual(self.index.read_bytes(), before)
        self.assertEqual(list(self.index.parent.iterdir()), [self.index])
        self.index.write_bytes(b"not valid")
        self.assertIn("error", self.call("mark", mark=self.item))
        self.assertEqual(self.index.read_bytes(), b"not valid")
        self.assertEqual(self.lib.read_pdf(self.path), self.pdf)


if __name__ == "__main__":
    unittest.main()
