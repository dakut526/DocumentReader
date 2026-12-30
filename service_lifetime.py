"""Lifetime of Leaf app windows and their local HTTP service."""
import multiprocessing
import socket
import threading
import time

from window_presence import has_reader_window


TITLE = 'Leaf · 文献阅读器 2.8'


class WindowLifetime:
    """Track the last window, independently of browser timer throttling."""

    def __init__(self, native=has_reader_window, clock=time.monotonic):
        self.native = native
        self.clock = clock
        self.lock = threading.Lock()
        self.clients = set()
        self.last_activity = clock()
        self.closed = False
        self.absent_since = None
        self.inflight = 0
        self.generation = 0

    def begin(self, window='', closing=False):
        with self.lock:
            self.inflight += 1
            self.generation += 1
            self.absent_since = None
            self.last_activity = self.clock()
            if closing and window:
                self.clients.discard(window)
                self.closed = not self.clients
            else:
                if window:
                    self.clients.add(window)
                self.closed = False

    def end(self):
        with self.lock:
            self.inflight -= 1
            self.last_activity = self.clock()

    def should_stop(self):
        with self.lock:
            # Allow a reload or another launch before acting on a final pagehide.
            # Missing pings merely trigger a native check, never an idle shutdown.
            delay = 2 if self.closed else 90
            if self.inflight or self.clock() - self.last_activity < delay:
                return False
            generation = self.generation
        present = self.native(TITLE)
        with self.lock:
            if generation != self.generation or self.inflight:
                return False
            if present or (present is None and not self.closed):
                self.absent_since = None
                return False
            # Two observations prevent a transient title change or a wake-up
            # from closing the service in the middle of a window transition.
            now = self.clock()
            if self.absent_since is None:
                self.absent_since = now
            return now - self.absent_since >= (3 if self.closed else 15)


def listen(port):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        listener.bind(('127.0.0.1', port))
        listener.listen(64)
        return listener
    except BaseException:
        listener.close()
        raise


def supervise(listener, worker, directory, on_ready, testing=False):
    """Hold the loopback port across worker failures. Never reopen the UI on restart."""
    context = multiprocessing.get_context('spawn')
    stopping = context.Event()
    launched = False
    delay = .25
    while not stopping.is_set():
        ready = context.Event()
        child = context.Process(target=worker, args=(directory, listener, testing, ready, stopping))
        child.start()
        started = time.monotonic()
        try:
            while not ready.wait(.25) and child.is_alive():
                pass
            if ready.is_set():
                if not launched or testing:
                    on_ready(child.pid)
                launched = True
            child.join()
            if stopping.is_set():
                return
            if not launched:
                raise OSError('文库服务初始化失败，请检查本地目录权限。')
        finally:
            if child.is_alive():
                stopping.set()
                child.join()
            child.close()
        if time.monotonic() - started > 30:
            delay = .25
        if stopping.wait(delay):
            return
        delay = min(8, delay * 2)

