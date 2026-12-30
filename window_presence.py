"""Window liveness for Leaf's Edge/Chrome app on Windows."""
import ctypes
from ctypes import wintypes
from functools import cache
import os


@cache
def _win_api():
    api = ctypes.WinDLL("user32", use_last_error=True)
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    api.EnumWindows.argtypes = (callback, wintypes.LPARAM)
    api.EnumWindows.restype = wintypes.BOOL
    for fn in (api.IsWindowVisible, api.IsIconic):
        fn.argtypes = (wintypes.HWND,)
        fn.restype = wintypes.BOOL
    for fn in (api.GetClassNameW, api.GetWindowTextW):
        fn.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
        fn.restype = ctypes.c_int
    return api, callback


def has_reader_window(marker: str) -> bool | None:
    """True for any matching window, False for none, None for an inconclusive scan."""
    if os.name != "nt" or not isinstance(marker, str) or not marker.strip():
        return None
    try:
        api, callback = _win_api()
        found = uncertain = False
        cls = ctypes.create_unicode_buffer(256)
        title = ctypes.create_unicode_buffer(1024)

        @callback
        def visit(hwnd, _):
            nonlocal found, uncertain
            try:
                if not (api.IsWindowVisible(hwnd) or api.IsIconic(hwnd)):
                    return True
                if not api.GetClassNameW(hwnd, cls, len(cls)):
                    uncertain = True  # A window may have closed mid-scan.
                    return True
                if cls.value not in ("Chrome_WidgetWin_1", "Chrome_WidgetWin_0"):
                    return True
                # An untitled window and an API error can both yield zero.
                ctypes.set_last_error(0)
                if not api.GetWindowTextW(hwnd, title, len(title)):
                    if ctypes.get_last_error():
                        uncertain = True
                    return True
                found = marker in title.value
                return not found
            except Exception:
                # Exceptions must not escape a ctypes callback.
                uncertain = True
                return True

        complete = api.EnumWindows(visit, 0)
        if found:  # EnumWindows also returns zero when visit stops the scan.
            return True
        return False if complete and not uncertain else None
    except (AttributeError, OSError, ctypes.ArgumentError):
        return None
