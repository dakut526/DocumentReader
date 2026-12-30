"""Disk-backed PDF library. The HTTP service serializes calls with one RLock."""
from functools import wraps
import json
import os
from pathlib import Path
import re
import secrets
import stat
import tempfile
import time
import uuid


_MARKER = ".leaf-initialized"
_TITLES = ".leaf-titles.json"
_ANNOTATIONS = ".leaf-annotations"
_RESERVED = {_MARKER, _TITLES, _ANNOTATIONS}
_COLORS = ("yellow", "green", "blue", "pink", "purple")
_DEVICES = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)$", re.I)
_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


def _io_errors(fn):
    @wraps(fn)
    def call(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except FileExistsError:
            raise ValueError("目标位置已有同名文件或文件夹，请换个名称。") from None
        except FileNotFoundError:
            raise ValueError("文件或文件夹已移动或删除，请刷新文库。") from None
        except PermissionError:
            raise ValueError("文件被占用或没有访问权限，请关闭其他程序中的文件后重试。") from None
        except OSError as exc:
            raise ValueError("磁盘操作未完成，请刷新文库并检查文件名长度、可用空间及权限。") from exc
    return call


def _check_name(name):
    if (not isinstance(name, str) or not name.strip() or name.endswith((".", " "))
            or re.search(r'[\x00-\x1f<>:"/\\|?*\ud800-\udfff]', name)
            or _DEVICES.fullmatch(name.split(".", 1)[0].rstrip())
            or name.casefold() in _RESERVED or len(name.encode("utf-16-le")) > 510):
        raise ValueError('名称无效。请避开系统保留名、结尾的点或空格，以及字符 \\ / : * ? " < > |。')
    return name


def _pdf_name(name):
    if not _check_name(name).lower().endswith(".pdf") or not name[:-4].strip():
        raise ValueError("请使用带 .pdf 扩展名的有效文件名。")
    return name


def _kind(info):
    if getattr(info, "st_file_attributes", 0) & _REPARSE:
        return "link"
    if stat.S_ISDIR(info.st_mode):
        return "dir"
    if stat.S_ISREG(info.st_mode) and info.st_nlink <= 1:
        return "file"
    return "link"


def _identity(info):
    # Windows file indices survive moves and renames on the same volume.
    return f"{info.st_dev:x}-{info.st_ino:x}"


def _check_mark_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value):
        raise ValueError("标注编号无效。")
    return value


def _mark_data(mark):
    """Validate both client-supplied edits and saved data before overwriting it."""
    if not isinstance(mark, dict):
        raise ValueError("标注格式不正确。")
    mark_id = _check_mark_id(mark.get("id"))
    text, note = mark.get("text"), mark.get("note", "")
    if not isinstance(text, str) or not text.strip() or len(text) > 20000:
        raise ValueError("请选择 1 到 20000 个字符进行高亮。")
    if not isinstance(note, str) or len(note) > 5000:
        raise ValueError("每条批注最多 5000 个字符。")
    if re.search(r"[\x00\ud800-\udfff]", text + note):
        raise ValueError("选文或批注包含无效字符。")
    color = mark.get("color")
    if color not in _COLORS:
        raise ValueError("请选择有效的高亮颜色。")
    created = mark.get("created")
    if type(created) is not int or not 0 <= created < 2**53:
        raise ValueError("标注时间无效。")
    rects = mark.get("rects")
    if not isinstance(rects, list) or not 1 <= len(rects) <= 2000:
        raise ValueError("高亮区域为空或超过 2000 段，请分段选择。")
    normalized = []
    for rect in rects:
        page = rect.get("page") if isinstance(rect, dict) else None
        if type(page) is not int or not 1 <= page <= 1_000_000:
            raise ValueError("标注页码无效。")
        coords = [rect.get(k) for k in ("x", "y", "w", "h")]
        if not all(type(n) in (int, float) and 0 <= n <= 1 for n in coords):
            raise ValueError("高亮坐标无效。")
        x, y, w, h = coords
        # Rounding a normalized rectangle at a page edge can add a few ulps.
        if x >= 1 or y >= 1 or w <= 0 or h <= 0 or x+w > 1.00001 or y+h > 1.00001:
            raise ValueError("高亮区域超出页面范围。")
        normalized.append(dict(page=page, x=x, y=y,
                               w=w if x+w <= 1 else 1-x, h=h if y+h <= 1 else 1-y))
    return dict(id=mark_id, text=text, color=color, note=note, rects=normalized, created=created)


class LibraryStore:
    @_io_errors
    def __init__(self, root: Path, sample: Path):
        self.root = Path(root).absolute()
        self._pending = {}
        self.root.mkdir(parents=True, exist_ok=True)
        if _kind(self.root.lstat()) != "dir":
            raise ValueError("请使用真实目录存放文库，不支持目录链接。")
        self.root = self.root.resolve(strict=True)
        info = self.root.lstat()
        self._root_id = _identity(info)
        self._device = info.st_dev
        marker = self.root / _MARKER
        if not os.path.lexists(marker):
            name = "开始阅读 · 双语示例.pdf"
            if sample and Path(sample).is_file() and not os.path.lexists(self.root / name):
                with Path(sample).open("rb") as source:
                    self.import_pdf("", name, source, os.fstat(source.fileno()).st_size)
            with marker.open("xb") as out:
                out.write(b"Leaf library v1\n")
            if os.name == "nt":
                import ctypes
                ctypes.windll.kernel32.SetFileAttributesW(str(marker), 2)

    def _existing(self, relative, allow_root=False):
        if not isinstance(relative, str) or (not relative and not allow_root):
            raise ValueError("请选择文库内的文件或文件夹。")
        p = self.root
        root_info = p.lstat()
        if _kind(root_info) != "dir" or _identity(root_info) != self._root_id:
            raise ValueError("文库位置已更改，请检查目录并重启阅读器。")
        if relative:
            for piece in relative.split("/"):
                _check_name(piece)
                # Require exact on-disk names, including case. Reject DOS short aliases.
                if piece not in os.listdir(p):
                    raise ValueError("未找到该文件或文件夹，请刷新文库。")
                p = p / piece
                if _kind(p.lstat()) == "link":
                    raise ValueError("文库不支持链接或特殊文件。")
        if p.resolve(strict=True) != p or not p.is_relative_to(self.root):
            raise ValueError("路径不在当前文库中。")
        if p.is_file():
            _pdf_name(p.name)
        return p

    def _relative(self, path):
        return path.relative_to(self.root).as_posix()

    def _titles(self):
        file = self.folder_path("") / _TITLES
        if not os.path.lexists(file):
            return {}
        if _kind(file.lstat()) != "file":
            raise ValueError("文库显示名索引不是普通文件，请检查文库目录。")
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
            if (isinstance(data, dict) and data.get("format") == "leaf-titles-v1"
                    and isinstance(data.get("titles"), dict)
                    and all(isinstance(v, str) for v in data["titles"].values())):
                return data["titles"]
        except (ValueError, UnicodeError):
            pass
        raise ValueError("无法读取 .leaf-titles.json，已保留原索引。请检查文件内容。")

    def _save_titles(self, titles):
        # Only replace our own metadata. PDF files are never opened for writing.
        directory = self.folder_path("")
        dest = directory / _TITLES
        temp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory,
                                            prefix=".leaf-", suffix=".part", delete=False)
        try:
            with temp as out:
                json.dump({"format":"leaf-titles-v1", "titles":titles}, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp.name, dest)
        finally:
            Path(temp.name).unlink(missing_ok=True)

    @_io_errors
    def folder_path(self, path):
        folder = self._existing(path, allow_root=True)
        if not folder.is_dir():
            raise ValueError("请选择文件夹。")
        return folder

    @_io_errors
    def snapshot(self):
        folders, files = [], []
        titles = self._titles()
        stack = [self.folder_path("")]
        while stack:
            for p in stack.pop().iterdir():
                if p.name.casefold() in _RESERVED:
                    continue
                try:
                    _check_name(p.name)
                    info = p.lstat()
                except (FileNotFoundError, ValueError):
                    continue
                kind = _kind(info)
                if kind == "dir":
                    folders.append(dict(path=self._relative(p), name=p.name))
                    stack.append(p)
                elif kind == "file" and p.name.lower().endswith(".pdf") and p.name[:-4].strip():
                    file_id = _identity(info)
                    files.append(dict(path=self._relative(p), name=p.name, size=info.st_size,
                                      id=file_id, displayName=titles.get(file_id, "")))
        folders.sort(key=lambda d: d["path"].casefold())
        files.sort(key=lambda d: d["path"].casefold())
        return dict(root=str(self.root), folders=folders, files=files)

    @_io_errors
    def mkdir(self, parent, name):
        target = self.folder_path(parent) / _check_name(name)
        target.mkdir()
        return self._relative(target)

    @_io_errors
    def import_pdf(self, parent, name, stream, length):
        folder = self.folder_path(parent)
        _pdf_name(name)
        if not isinstance(length, int) or length < 5:
            raise ValueError("PDF 文件为空或不完整。")
        # Never expose a partially received document as a PDF.
        temporary = tempfile.NamedTemporaryFile(dir=folder, prefix=".leaf-", suffix=".part", delete=False)
        tmp = Path(temporary.name)
        moved = False
        try:
            with temporary as out:
                header = bytearray()
                remaining = length
                while remaining:
                    chunk = stream.read(min(remaining, 1024 * 1024))
                    if not chunk or len(chunk) > remaining:
                        raise ValueError("上传中断，请重新导入。")
                    if len(header) < 1024:
                        header.extend(chunk[:1024-len(header)])
                    out.write(chunk)
                    remaining -= len(chunk)
                if b"%PDF-" not in header:
                    raise ValueError("未找到 PDF 文件头，请检查文件格式。")
            self.folder_path(parent)
            used = {n.casefold() for n in os.listdir(folder)}
            n = 1
            while True:
                candidate = name if n == 1 else f"{name[:-4]} ({n}){name[-4:]}"
                n += 1
                if candidate.casefold() in used:
                    continue
                target = folder / _pdf_name(candidate)
                try:
                    if os.name == "nt":
                        tmp.rename(target)  # On Windows rename never replaces another file.
                        moved = True
                    else:
                        os.link(tmp, target)
                    return self._relative(target)
                except FileExistsError:
                    continue
        finally:
            if not moved:
                tmp.unlink(missing_ok=True)

    def _relocate(self, src, destination):
        if src.parts == destination.parts:
            return self._relative(src)
        if src.is_dir() and destination.parent.is_relative_to(src):
            raise ValueError("不能把文件夹移动到自身或其子文件夹中。")
        if os.path.lexists(destination) and not (src == destination and src.samefile(destination)):
            raise ValueError("目标位置已存在同名文件或文件夹。请更换目录，文献显示名不改变实际文件名。")
        src.rename(destination)
        return self._relative(destination)

    @_io_errors
    def rename(self, path, name, expected_id=None):
        src = self._existing(path)
        if src.is_dir() and expected_id is None:
            return self._relocate(src, src.parent / _check_name(name))
        file_id = _identity(src.lstat())
        if not src.is_file() or (expected_id is not None and expected_id != file_id):
            raise ValueError("文献已发生变化，请刷新文库后重试。")
        title = name.strip()
        if not title or len(title)>255 or re.search(r'[\x00-\x1f\ud800-\udfff]', title):
            raise ValueError("请填写 1 到 255 个字符的文献显示名。")
        titles = self._titles()
        if title == src.stem:
            titles.pop(file_id, None)
        else:
            titles[file_id] = title
        self._save_titles(titles)
        return path

    @_io_errors
    def move(self, path, parent):
        src = self._existing(path)
        return self._relocate(src, self.folder_path(parent) / src.name)

    @_io_errors
    def read_pdf(self, path):
        src = self._existing(path)
        if not src.is_file():
            raise ValueError("请选择 PDF 文件。")
        return src.read_bytes()

    def _mark_file(self, path, expected_id):
        # Always derive the metadata path from the local file, not the request.
        src = self._existing(path)
        info = src.lstat()
        file_id = _identity(info)
        if _kind(info) != "file" or file_id != expected_id:
            raise ValueError("文献已变化，请刷新文库后重新打开。")
        return self._annotation_path(file_id)

    def _annotation_path(self, file_id):
        directory = self.folder_path("") / _ANNOTATIONS
        if os.path.lexists(directory) and _kind(directory.lstat()) != "dir":
            raise ValueError("标注目录无效，已停止操作。")
        file = directory / (file_id + ".json")
        if os.path.lexists(file) and _kind(file.lstat()) != "file":
            raise ValueError("标注数据必须是普通文件。")
        return file

    def _load_marks(self, file):
        if not file.exists():
            return []
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
            if (isinstance(data, dict) and data.get("format") == "leaf-marks-v1"
                    and data.get("document") == file.stem and isinstance(data.get("marks"), list)):
                marks = [_mark_data(m) for m in data["marks"]]
                if len({m["id"] for m in marks}) == len(marks):
                    return marks
        except (ValueError, RecursionError):
            pass
        raise ValueError("标注数据无法读取，已保护原文件。请检查 " + file.name)

    def _save_marks(self, file, marks):
        # Persist a complete, validated document index beside the PDFs.
        if not marks:
            file.unlink(missing_ok=True)
            return
        file.parent.mkdir(exist_ok=True)
        if self._annotation_path(file.stem) != file:
            raise ValueError("标注目录已更改，请重试。")
        tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=file.parent,
                                         prefix=".leaf-", suffix=".part", delete=False)
        try:
            with tmp as out:
                json.dump({"format":"leaf-marks-v1", "document":file.stem, "marks":marks},
                          out, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp.name, file)
        finally:
            Path(tmp.name).unlink(missing_ok=True)

    @_io_errors
    def annotations(self, path, expected_id):
        return self._load_marks(self._mark_file(path, expected_id))

    @_io_errors
    def mark(self, path, expected_id, mark):
        file = self._mark_file(path, expected_id)
        marks = self._load_marks(file)
        if not isinstance(mark, dict):
            raise ValueError("标注格式不正确。")
        mark_id = mark.get("id", "")
        mark_id = str(uuid.uuid4()) if mark_id == "" else _check_mark_id(mark_id)
        # Apply edits to a single item against the latest on-disk revision.
        for index, saved in enumerate(marks):
            if saved["id"] == mark_id:
                marks[index] = _mark_data({**saved, **mark, "created": saved["created"]})
                break
        else:
            marks.append(_mark_data({**mark, "id":mark_id, "created":time.time_ns() // 1_000_000}))
        self._save_marks(file, marks)
        return marks

    @_io_errors
    def unmark(self, path, expected_id, mark_id):
        file = self._mark_file(path, expected_id)
        previous = self._load_marks(file)
        _check_mark_id(mark_id)
        marks = [m for m in previous if m["id"] != mark_id]
        if len(marks) != len(previous):
            self._save_marks(file, marks)
        return marks

    def _inventory(self, path):
        target = self._existing(path)
        entries = {}
        stack = [target]
        while stack:
            p = stack.pop()
            info = p.lstat()
            kind = _kind(info)
            if kind == "link" or info.st_dev != self._device:
                raise ValueError("包含链接或特殊文件，请先将其移出文库。")
            # All removals below the target are confined to the approved subtree.
            if not p.resolve(strict=True).is_relative_to(target):
                raise ValueError("检测到文库目录外的路径，已取消删除。")
            entries[p] = (kind, _identity(info), info.st_mtime_ns, info.st_size)
            if kind == "dir":
                stack.extend(p.iterdir())
        return entries

    def _mark_inventory(self, entries):
        indexes = {}
        if os.path.lexists(self.root / _ANNOTATIONS):
            for p, (kind, file_id, _, _) in entries.items():
                if kind == "file" and p.suffix.lower() == ".pdf":
                    file = self._annotation_path(file_id)
                    if file.exists():
                        info = file.lstat()
                        indexes[file] = (_identity(info), info.st_mtime_ns, info.st_size)
        return indexes

    @_io_errors
    def preview_delete(self, path):
        entries = self._inventory(path)
        indexes = self._mark_inventory(entries)
        result = dict(path=path, files=0, folders=0, others=0, bytes=0,
                      marks=sum(len(self._load_marks(file)) for file in indexes))
        for p, (kind, _, _, size) in entries.items():
            if kind == "dir":
                result["folders"] += 1
            else:
                result["files" if p.name.lower().endswith(".pdf") else "others"] += 1
                result["bytes"] += size
        now = time.monotonic()
        self._pending = {k: v for k, v in self._pending.items() if v[0] > now}
        if len(self._pending) >= 16:
            self._pending.pop(next(iter(self._pending)))
        token = secrets.token_urlsafe(24)
        self._pending[token] = (now + 300, path, entries, indexes)
        return dict(result, token=token)

    @_io_errors
    def delete(self, path, token):
        preview = self._pending.pop(token, None) if isinstance(token, str) else None
        if not preview or preview[1] != path or preview[0] < time.monotonic():
            raise ValueError("请重新确认删除。")
        entries = self._inventory(path)
        indexes = self._mark_inventory(entries)
        if entries != preview[2] or indexes != preview[3]:
            raise ValueError("内容已发生变化，请刷新文库后重新确认。")
        titles = self._titles()
        # Children precede parents. Do not erase new files created after confirmation.
        for p in reversed(entries):
            kind, identity, modified, size = entries[p]
            info = p.lstat()
            if (_kind(info) != kind or _identity(info) != identity
                    or p.resolve(strict=True) != p):
                raise ValueError("目录已更改，已停止删除，请刷新文库。")
            if kind == "dir":
                p.rmdir()
            elif (info.st_mtime_ns, info.st_size) == (modified, size):
                p.unlink()
                if indexes and p.suffix.lower() == ".pdf":
                    metadata = self._annotation_path(identity)
                    if metadata in indexes:
                        metadata.unlink()
            else:
                raise ValueError("文件已更改，已停止删除，请刷新文库。")
        removed = {record[1] for record in entries.values()}
        if removed.intersection(titles):
            self._save_titles({k:v for k,v in titles.items() if k not in removed})
