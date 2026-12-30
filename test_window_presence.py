"""Synthetic top-level windows only, without querying the user's desktop."""
from unittest import TestCase
from unittest.mock import patch

import window_presence as wp


MARKER = "Leaf · 文献阅读器 [a1b2]"
CHROME = "Chrome_WidgetWin_1"


class FakeDesktop:
    def __init__(self):
        self.windows = {}
        self.read = []
        self.error = 0

    def add(self, title, cls=CHROME, visible=True, minimized=False):
        handle = 0x100000000 + len(self.windows)
        self.windows[handle] = (title, cls, visible, minimized)
        return handle

    def EnumWindows(self, visit, param):
        return all(visit(handle, param) for handle in self.windows)

    def IsWindowVisible(self, handle):
        return self.windows[handle][2]

    def IsIconic(self, handle):
        return self.windows[handle][3]

    def GetClassNameW(self, handle, buf, size):
        buf.value = self.windows[handle][1][:size-1]
        return len(buf.value)

    def GetWindowTextW(self, handle, buf, size):
        self.read.append(handle)
        text = self.windows[handle][0]
        if text is None:
            self.error = 5
            return 0
        buf.value = text[:size-1]
        return len(buf.value)


class WindowTests(TestCase):
    def setUp(self):
        self.desktop = FakeDesktop()
        for p in (patch.object(wp, "os", name="win"),
                  patch.object(wp, "_win_api", return_value=(self.desktop, lambda f: f)),
                  patch.object(wp.ctypes, "set_last_error", create=True,
                               side_effect=lambda n: setattr(self.desktop, "error", n)),
                  patch.object(wp.ctypes, "get_last_error", create=True,
                               side_effect=lambda: self.desktop.error)):
            p.start()
            self.addCleanup(p.stop)
        wp.os.name = "nt"

    def test_last_window_closed(self):
        a = self.desktop.add(MARKER + " - Microsoft Edge")
        b = self.desktop.add("Profile - " + MARKER, cls="Chrome_WidgetWin_0",
                             minimized=True, visible=False)
        self.assertIs(wp.has_reader_window(MARKER), True)
        self.assertEqual(self.desktop.read, [a])
        del self.desktop.windows[a]
        self.assertIs(wp.has_reader_window(MARKER), True)
        del self.desktop.windows[b]
        self.assertIs(wp.has_reader_window(MARKER), False)

    def test_filter_before_title_read(self):
        self.desktop.add(MARKER, cls="Notepad")
        self.desktop.add(MARKER, visible=False)
        other = self.desktop.add("Leaf · 文献阅读器 [1234]")
        blank = self.desktop.add("")
        self.assertIs(wp.has_reader_window(MARKER), False)
        self.assertEqual(self.desktop.read, [other, blank])

    def test_inconclusive_scan_and_known_match(self):
        self.desktop.add(None)
        self.assertIsNone(wp.has_reader_window(MARKER))
        self.desktop.add(MARKER)
        self.assertIs(wp.has_reader_window(MARKER), True)

    def test_native_errors(self):
        with patch.object(self.desktop, "EnumWindows", return_value=False):
            self.assertIsNone(wp.has_reader_window(MARKER))
        with patch.object(self.desktop, "EnumWindows", side_effect=OSError()):
            self.assertIsNone(wp.has_reader_window(MARKER))
        self.desktop.add(MARKER)
        with patch.object(self.desktop, "GetClassNameW", side_effect=OSError()):
            self.assertIsNone(wp.has_reader_window(MARKER))

    def test_unsupported_or_invalid(self):
        self.assertIsNone(wp.has_reader_window(""))
        wp.os.name = "posix"
        self.assertIsNone(wp.has_reader_window(MARKER))
        wp._win_api.assert_not_called()
