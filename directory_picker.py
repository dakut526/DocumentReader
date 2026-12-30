"""Native folder picker for a Windows reader request thread."""
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
from threading import Lock


_active = Lock()
_unavailable = "无法打开文件夹选择框，请手动输入本机目录的完整路径。"


def _browse(current: Path) -> str:
    ole = c.WinDLL("ole32")
    shell = c.WinDLL("shell32")
    user = c.WinDLL("user32")
    callback = c.WINFUNCTYPE(c.c_int, w.HWND, w.UINT, w.LPARAM, w.LPARAM)

    class BrowseInfo(c.Structure):
        _fields_ = [
            ("owner", w.HWND), ("root", c.c_void_p), ("display", w.LPWSTR),
            ("title", w.LPCWSTR), ("flags", w.UINT), ("notify", callback),
            ("data", w.LPARAM), ("image", c.c_int),
        ]

    ole.CoInitializeEx.argtypes = [c.c_void_p, w.DWORD]
    ole.CoInitializeEx.restype = c.c_long
    ole.CoUninitialize.argtypes = []
    ole.CoUninitialize.restype = None
    ole.CoTaskMemFree.argtypes = [c.c_void_p]
    ole.CoTaskMemFree.restype = None
    shell.SHBrowseForFolderW.argtypes = [c.POINTER(BrowseInfo)]
    shell.SHBrowseForFolderW.restype = c.c_void_p
    shell.SHGetPathFromIDListEx.argtypes = [c.c_void_p, w.LPWSTR, w.DWORD, w.DWORD]
    shell.SHGetPathFromIDListEx.restype = w.BOOL
    user.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user.SendMessageW.restype = w.LPARAM
    user.GetForegroundWindow.argtypes = []
    user.GetForegroundWindow.restype = w.HWND
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, c.c_int]
    user.GetWindowTextW.restype = c.c_int

    @callback
    def initialize(hwnd, message, _param, data):
        if message == 1:  # BFFM_INITIALIZED, then BFFM_SETSELECTIONW
            user.SendMessageW(hwnd, 0x400 + 103, 1, data)
        return 0

    owner = user.GetForegroundWindow()
    caption = c.create_unicode_buffer(256)
    if owner:
        user.GetWindowTextW(owner, caption, len(caption))
    if "Leaf · 文献阅读器" not in caption.value:
        owner = None
    initial = c.create_unicode_buffer(str(current))
    display = c.create_unicode_buffer(260)
    info = BrowseInfo(owner, None, c.cast(display, w.LPWSTR), "选择 API Key 保存文件夹",
                      0x01 | 0x50, initialize, c.addressof(initial), 0)  # filesystem, new UI
    if ole.CoInitializeEx(None, 2) < 0:  # COINIT_APARTMENTTHREADED
        raise ValueError(_unavailable)
    try:
        item = shell.SHBrowseForFolderW(c.byref(info))
        if not item:
            return ""
        try:
            path = c.create_unicode_buffer(32768)
            if not shell.SHGetPathFromIDListEx(item, path, len(path), 0) or not Path(path.value).is_absolute():
                raise ValueError(_unavailable)
            return path.value
        finally:
            ole.CoTaskMemFree(item)
    finally:
        ole.CoUninitialize()


def select_directory(current: Path) -> str:
    """Return the selected absolute directory, or an empty string on cancel."""
    if os.name != "nt":
        raise ValueError(_unavailable)
    if not _active.acquire(blocking=False):
        raise ValueError("已打开文件夹选择框，请先完成或取消选择。")
    try:
        return _browse(current)
    except (OSError, AttributeError, c.ArgumentError, TypeError, OverflowError):
        raise ValueError(_unavailable) from None
    finally:
        _active.release()
