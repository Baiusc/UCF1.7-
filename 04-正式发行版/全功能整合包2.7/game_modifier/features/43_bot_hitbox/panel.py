"""范围 / botHitBox —— 2.7 功能卡片。

卡片结构（从上到下）：
    标题「范围」 + 总开关
    说明文字
    一行滑块：受击范围倍数（1.0 - 5.0，步进 0.1）

为什么不用默认卡片（PluginFeaturePage._build_default_card）：
    默认卡片把滑块塞在标题行、宽度只有 90px，1.0~5.0 这种 0.1 步进的
    数值不好拖。这里单独画一行滑块，和「调整伤害倍率」等宽卡片风格一致。
"""

import customtkinter as ctk

MIN_SCALE = 1.0
MAX_SCALE = 5.0
STEP = 0.1


def _control(manifest, control_type=None, key=None):
    for item in manifest.get("controls", []):
        if control_type and item.get("type") != control_type:
            continue
        if key and item.get("key") != key:
            continue
        return item
    return {}


def build_card(parent, manifest, row, col, colspan, callbacks, card_builder):
    feature_id = manifest["feature_id"]
    handles = manifest.get("ui_handles", {})
    lines = manifest.get("ui_text", {}).get("lines", [manifest.get("desc", "")])

    switch_control = _control(manifest, "switch")
    slider_control = _control(manifest, "slider", "scale")

    frame = ctk.CTkFrame(
        parent,
        corner_radius=6,
        fg_color="transparent",
        border_width=1,
        border_color="#4b5563",
    )
    frame.grid(row=row, column=col, columnspan=colspan, sticky="nsew", padx=3, pady=3)

    top = ctk.CTkFrame(frame, fg_color="transparent")
    top.pack(fill="x", padx=8, pady=(6, 0))

    ctk.CTkLabel(
        top,
        text=manifest.get("display_name", ""),
        font=("Microsoft YaHei", 15, "bold"),
        text_color=manifest.get("layout", {}).get("title_color", "#38bdf8"),
    ).pack(side="left", padx=4)

    switch = ctk.CTkSwitch(
        top,
        text=switch_control.get("label", ""),
        font=("Microsoft YaHei", 12),
        width=50,
        command=lambda: callbacks["toggle"](feature_id),
    )
    switch.pack(side="right", padx=6)

    ctk.CTkLabel(
        frame,
        text="\n".join(lines),
        text_color="#a0a0a0",
        font=("Microsoft YaHei", 12),
        wraplength=280 * colspan,
        justify="left",
        anchor="w",
    ).pack(fill="x", padx=10, pady=(4, 8))

    slider_row = ctk.CTkFrame(frame, fg_color="transparent")
    slider_row.pack(fill="x", padx=12, pady=(2, 8))
    slider_row.grid_columnconfigure(1, weight=1)

    default_value = float(slider_control.get("default", 1.0))

    ctk.CTkLabel(
        slider_row,
        text=slider_control.get("label", "受击范围倍数"),
        font=("Microsoft YaHei", 12),
        text_color="#e0e0e0",
    ).grid(row=0, column=0, sticky="w", padx=(0, 8))

    value_label = ctk.CTkLabel(
        slider_row,
        text=f"{default_value:.1f}x",
        font=("Microsoft YaHei", 11),
        text_color="#e0e0e0",
        width=44,
    )
    value_label.grid(row=0, column=2, sticky="e", padx=(8, 0))

    var = ctk.DoubleVar(value=default_value)

    def on_change(value):
        numeric = round(float(value), 1)
        if numeric < MIN_SCALE:
            numeric = MIN_SCALE
        if numeric > MAX_SCALE:
            numeric = MAX_SCALE
        var.set(numeric)
        value_label.configure(text=f"{numeric:.1f}x")
        callbacks["set_config"](feature_id, "scale", numeric)

    slider = ctk.CTkSlider(
        slider_row,
        from_=MIN_SCALE,
        to=MAX_SCALE,
        number_of_steps=int(round((MAX_SCALE - MIN_SCALE) / STEP)),
        variable=var,
        command=on_change,
    )
    slider.grid(row=0, column=1, sticky="ew", padx=4)

    return {
        handles.get("switch", f"{feature_id}_switch"): switch,
        handles.get("scale_var", f"{feature_id}_scale_var"): var,
        handles.get("scale_label", f"{feature_id}_scale_label"): value_label,
        f"{feature_id}_frame": frame,
    }
