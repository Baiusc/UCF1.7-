"""ESC 关闭暂停菜单 —— 生命周期接线。

连接游戏后：
  1. 让脚本 arm（安装 Hook、缓存 HUD_EscMenu 实例）；
  2. 启动修改器进程内的全局 ESC 监听（GetAsyncKeyState 轮询，不吞键）。
按 ESC 时：只有游戏窗口不在前台才转发（游戏在前台时它自己会处理 ESC，贸然介入会把
刚打开的菜单又关掉），脚本侧还会再确认「当前焦点 HUD 确实是暂停菜单」才执行取消。
"""

from core.esc_menu_watcher import EscMenuWatcher, is_process_foreground

FEATURE_ID = "esc_menu_fix"

_state = {"watcher": None, "pid": 0}


def _on_escape(context):
    try:
        if not context.is_connected():
            return
        if is_process_foreground(_state.get("pid")):
            # 游戏窗口有焦点：ESC 由游戏自己处理（呼出/关闭菜单），我们不重复动作
            return
        context.feature_service.call_action(FEATURE_ID, "closeMenu", {})
    except Exception:
        pass


def _start(context, pid):
    _state["pid"] = int(pid or 0)
    try:
        context.feature_service.call_action(FEATURE_ID, "arm", {})
    except Exception as exc:
        context.log(f"⚠ [ESC 关闭菜单] 脚本装载失败: {exc}")

    watcher = _state.get("watcher")
    if watcher is None:
        watcher = EscMenuWatcher(lambda: _on_escape(context))
        _state["watcher"] = watcher
    watcher.start()


def _stop():
    watcher = _state.get("watcher")
    if watcher is not None:
        watcher.stop()


def handle_lifecycle(context, event, payload):
    payload = payload or {}
    if event == "game_connected":
        _start(context, payload.get("pid"))
    elif event in ("game_disconnected", "game_not_found", "app_closing"):
        _stop()
    return False
