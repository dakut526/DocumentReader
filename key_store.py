"""One local plaintext file per translation provider. No other credential source."""

import json
import os
from pathlib import Path
import stat
import tempfile
from threading import RLock


_FILES = {"deepseek": "deepseek.key", "gpt": "openai.key", "google": "google.key"}
_LOCK = RLock()
_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
_MAX_LENGTH = 4096


def _validate_key(key):
    if not isinstance(key, str):
        raise ValueError("API Key 格式无效。")
    key = key.strip()
    if not key or len(key) > _MAX_LENGTH or not key.isascii() or not key.isprintable() or " " in key:
        raise ValueError("API Key 格式无效，请检查是否含空格或换行。")
    return key


def _check_path(path, *, directory=False):
    """Reject redirects at any level and hard-linked credential files."""
    for part in (*reversed(path.parents), path):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & _REPARSE:
            raise ValueError("无法使用链接或重解析点存放密钥。")
        if part == path and not directory:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("密钥文件必须是独立的普通文件。")
        elif not stat.S_ISDIR(info.st_mode):
            raise ValueError("本地密钥目录无效。")


class KeyStore:
    """Read keys on demand. Only return status information to the browser."""

    def __init__(self, directory: Path, *, excluded=(), sandbox=None):
        directory = Path(directory)
        if ".." in directory.parts:
            raise ValueError("本地密钥目录无效。")
        self.directory = self.default = directory.absolute()
        self.config = self.default / "key-location.json"
        self.excluded = tuple(Path(p).resolve() for p in excluded)
        self.sandbox = Path(sandbox).resolve() if sandbox else None
        self.location_error = ""
        try:
            _check_path(self.config)
            if self.config.exists():
                if self.config.stat().st_size > 262144:
                    raise ValueError()
                data = json.loads(self.config.read_text(encoding="utf-8"))
                self.directory = self._destination(data["directory"])
        except (OSError, ValueError, KeyError, TypeError, RecursionError):
            self.location_error = "无法读取自定义目录。请检查磁盘或重新指定路径，原目录中的文件将保留。"

    def _destination(self, value):
        if not isinstance(value, str) or not value.strip() or "\0" in value:
            raise ValueError("请输入完整的本机文件夹路径。")
        path = Path(value.strip())
        if not path.is_absolute() or ".." in path.parts or len(path.parts) < 2:
            raise ValueError("请指定本机文件夹的完整路径，不能使用相对路径或磁盘根目录。")
        if os.name == "nt":
            import ctypes
            if (len(path.drive) != 2 or not path.drive[0].isalpha() or
                any(part.endswith((".", " ")) or any(c in '<>:"|?*' for c in part)
                    for part in path.parts[1:]) or path.is_reserved() or
                ctypes.windll.kernel32.GetDriveTypeW(str(path.anchor)) not in (2, 3, 6)):
                raise ValueError("请选择可用的本机磁盘文件夹。")
        _check_path(path, directory=True)
        path = path.resolve()
        if self.sandbox and not path.is_relative_to(self.sandbox):
            raise ValueError("测试期间只能使用临时目录。")
        if any(path.is_relative_to(parent) for parent in self.excluded):
            raise ValueError("请选用文库和网页资源目录以外的文件夹，避免密钥被误删或公开。")
        return path

    def _ensure_current(self, expected):
        if expected is not None and expected != str(self.directory):
            raise ValueError("其他窗口已更改保存目录，请核对当前目录后重试。")

    def describe(self):
        with _LOCK:
            return {"directory": str(self.directory), "defaultDirectory": str(self.default),
                    "status": self.status(), "locationError": self.location_error}

    def relocate(self, directory, expected):
        """Install every destination file before committing the new directory.

        A failure before commit rolls back only files created here. After commit
        a cleanup problem is reported without risking the new working copy.
        """
        with _LOCK:
            if not expected:
                raise ValueError("请先读取当前目录。")
            self._ensure_current(expected)
            created, originals = [], []
            try:
                target = self._destination(directory)
                if (not self.location_error and (target == self.directory or
                        (target.exists() and self.directory.exists() and target.samefile(self.directory)))):
                    return self.describe()
                _check_path(self.config)
                pending = []
                for name in _FILES.values():
                    src, dst = self.directory / name, target / name
                    _check_path(dst)
                    # Read and validate only Leaf's three known credentials.
                    existing = self._read_file(dst)
                    if self.location_error:
                        continue
                    _check_path(src)
                    value = self._read_file(src)
                    if not value:
                        continue
                    if existing and existing != value:
                        raise ValueError("目标目录已有不同的 " + name + "，未覆盖任何文件。请改用其他目录。")
                    if not existing:
                        pending.append((dst, value))
                    originals.append((src, value))
                target.mkdir(mode=0o700, parents=True, exist_ok=True)
                with tempfile.TemporaryFile(dir=target):
                    pass
                for dst, value in pending:
                    _check_path(dst)
                    with dst.open("xb") as stream:
                        created.append((dst, os.fstat(stream.fileno())))
                        stream.write(value.encode("ascii"))
                        stream.flush()
                        os.fsync(stream.fileno())
                    if self._read_file(dst) != value:
                        raise ValueError("密钥文件校验失败，已保留原目录。")
                if target == self.default:
                    self.config.unlink(missing_ok=True)
                else:
                    self.default.mkdir(mode=0o700, parents=True, exist_ok=True)
                    self._write(self.config, json.dumps({"directory": str(target)}))
            except (OSError, ValueError, RuntimeError) as exc:
                for path, identity in created:
                    try:
                        if path.exists() and os.path.samestat(identity, path.lstat()):
                            path.unlink()
                    except OSError:
                        raise ValueError("切换失败，仍使用原目录。请检查新目录中的密钥副本。") from None
                if isinstance(exc, ValueError):
                    raise
                raise ValueError("无法更改保存目录，请检查路径、磁盘空间及读写权限。") from None
            self.directory = target
            self.location_error = ""
            warnings = []
            for src, value in originals:
                try:
                    _check_path(src)
                    if self._read_file(src) != value:
                        warnings.append(src.name)
                    else:
                        src.unlink()
                except (OSError, ValueError):
                    warnings.append(src.name)
            result = self.describe()
            if warnings:
                result["warning"] = "目录已切换。原目录仍有文件需核对并手动清理：" + "、".join(warnings)
            return result

    def _path(self, provider):
        if self.location_error:
            raise ValueError(self.location_error)
        if not isinstance(provider, str) or provider not in _FILES:
            raise ValueError("不支持该服务。")
        return self.directory / _FILES[provider]

    def get(self, provider):
        with _LOCK:
            return self._read_file(self._path(provider))

    @staticmethod
    def _read_file(path):
        try:
            _check_path(path)
            with path.open("rb") as source:
                raw = source.read(_MAX_LENGTH + 3)
            if len(raw) > _MAX_LENGTH + 2:
                raise ValueError()
            return _validate_key(raw.decode("ascii"))
        except FileNotFoundError:
            return ""
        except (OSError, ValueError):
            raise ValueError("无法读取 " + path.name + "，请检查文件或选择其他目录。") from None

    def status(self):
        with _LOCK:
            result = {}
            for provider in _FILES:
                try:
                    result[provider] = "saved" if self.get(provider) else "missing"
                except ValueError:
                    result[provider] = "unavailable"
            return result

    @staticmethod
    def _write(path, key):
        # Replace each file atomically. Do not retain staging files or backups.
        tmp = tempfile.NamedTemporaryFile(mode="wb", delete=False, dir=path.parent,
                                         prefix=".leaf-key-", suffix=".tmp")
        try:
            with tmp as out:
                out.write(key.encode("ascii"))
                out.flush()
                os.fsync(out.fileno())
            _check_path(path)
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)

    def update(self, changes, expected=None):
        """Validate the entire request before writing. Empty inputs preserve files."""
        if not isinstance(changes, dict) or changes.keys() - _FILES.keys():
            raise ValueError("不支持的密钥设置。")
        with _LOCK:
            self._ensure_current(expected)
            writes = {self._path(provider): _validate_key(value)
                      for provider, value in changes.items() if value != ""}
            try:
                for path in writes:
                    _check_path(path)
                if writes:
                    self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
                for path, key in writes.items():
                    self._write(path, key)
            except OSError:
                raise ValueError("无法保存本地密钥，请检查目录权限和磁盘空间。") from None
            return self.status()

    def delete(self, provider, expected=None):
        """Unlink only the chosen provider's file, even if its content is invalid."""
        with _LOCK:
            self._ensure_current(expected)
            path = self._path(provider)
            try:
                _check_path(path)
                path.unlink(missing_ok=True)
            except OSError:
                raise ValueError("无法删除本地密钥文件，请检查目录权限或文件占用。") from None
            return self.status()
