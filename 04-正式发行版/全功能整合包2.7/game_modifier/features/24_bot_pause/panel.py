"""人机暂停 —— 功能卡片。

总开关决定"所有人机是否停止行动"；卡片下方额外的《菜单暂停》开关决定
"按 ESC 呼出游戏菜单时是否自动暂停人机"（关闭菜单后自动恢复）。
两个开关都写进 config，由脚本侧按菜单状态合成最终结果，本文件不直接操作 Frida。
"""

import customtkinter as ctk


def build_card(parent, manifest, row, col, colspan, callbacks, card_builder):
    feature_id = manifest["feature_id"]
    lines = manifest.get("ui_text", {}).get("lines", [manifest.get("desc", "")])
    handles = manifest.get("ui_handles", {})
    config = manifest.get("config") or {}

    frame = ctk.CTkFrame(parent, corner_radius=6, fg_color="transparent", border_width=1, border_color="#4b5563")
    frame.grid(row=row, column=col, columnspan=colspan, sticky="ew", padx=3, pady=3)

    top = ctk.CTkFrame(frame, fg_color="transparent")
    top.pack(fill="x", padx=8, pady=(6, 0))

    ctk.CTkLabel(
        top,
        text=manifest["display_name"],
        font=("Microsoft YaHei", 15, "bold"),
        text_color=manifest.get("layout", {}).get("title_color", "#e0e0e0"),
    ).pack(side="left", padx=4)

    switch = ctk.CTkSwitch(
        top,
        text="",
        font=("Microsoft YaHei", 12),
        width=50,
        command=lambda: callbacks["toggle"](feature_id),
    )
    switch.pack(side="right", padx=12)

    ctk.CTkLabel(
        frame,
        font=("Microsoft YaHei", 12),
        text="\n".join(lines),
        text_color="#a0a0a0",
        wraplength=280,
        justify="left",
        anchor="w",
    ).pack(fill="x", expand=False, padx=10, pady=(4, 4))

    menu_pause_var = ctk.BooleanVar(value=bool(config.get("menu_pause", False)))
    ctk.CTkSwitch(
        frame,
        text="菜单暂停（按 ESC 呼出游戏菜单时自动暂停人机）",
        variable=menu_pause_var,
        font=("Microsoft YaHei", 12),
        command=lambda: callbacks["set_config"](
            feature_id, "menu_pause", bool(menu_pause_var.get())
        ),
    ).pack(fill="x", padx=12, pady=(0, 8))

    return {
        handles.get("switch", "bot_pause_switch"): switch,
        handles.get("menu_pause_var", f"{feature_id}_menu_pause_var"): menu_pause_var,
    }
