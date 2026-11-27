"""全局 ESC 观测 + 游戏窗口前台判断。

背景：点修改器窗口后游戏失去焦点，Unity 收不到 ESC，游戏暂停菜单会一直挂在画面上，
按 ESC 也关不掉。这里在修改器进程用 GetAsyncKeyState 轮询"ESC 按下沿"（只观测、不吞键），
再交给 Frida 调游戏自己的「取消」逻辑，从而做到「再按一次 ESC = 取消」。
"""

from __future__ import annotations

import ctypes
import threading
import time

VK_ESCAPE = 0x1B
KEY_PRESSED_MASK = 0x8000

_user32 = None


def _get_user32():
    global _user32
    if _user32 is None:
        try:
            _user32 = ctypes.windll.user32
        except Exception:
            _user32 = False
    return _user32 or None


def is_process_foreground(pid):
    """游戏窗口是否在前台。取不到信息时返回 False（宁可让我们兜底，也不要卡死）。"""
    pid = int(pid or 0)
    if pid <= 0:
        return False
    user32 = _get_user32()
    if not user32:
        return False
    try:
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return False
        owner = ctypes.c_ulong(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        return int(owner.value) == pid
    except Exception:
        return False


class EscMenuWatcher:
    """后台线程轮询 ESC 按下沿，回调不会吞掉按键。"""

    def __init__(self, on_escape, poll_interval=0.03):
        self._on_escape = on_escape
        self._poll_interval = max(0.01, float(poll_interval))
        self._thread = None
        self._stop_event = threading.Event()

    @property
    def running(self):
        return self._thread is not None and self._thread.is_alive()

    def start(self):
        if self.running:
            return
        if not _get_user32():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._loop, name="EscMenuWatcher", daemon=True
        )
        self._thread.start()

    def stop(self):
        self._stop_event.set()
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=0.5)

    def _is_pressed(self):
        user32 = _get_user32()
        if not user32:
            return False
        try:
            return bool(user32.GetAsyncKeyState(VK_ESCAPE) & KEY_PRESSED_MASK)
        except Exception:
            return False

    def _loop(self):
        previous = self._is_pressed()
        while not self._stop_event.is_set():
            pressed = self._is_pressed()
            if pressed and not previous:
                try:
                    self._on_escape()
                except Exception:
                    pass
            previous = pressed
            self._stop_event.wait(self._poll_interval)
