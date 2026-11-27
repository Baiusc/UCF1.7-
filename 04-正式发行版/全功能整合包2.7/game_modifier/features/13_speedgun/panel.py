"""射速变快 / 连狙 —— 功能卡片。

默认卡片（总开关 + 射速滑块）由 card_builder 生成，本文件在卡片底部补两行配置开关：

    只改狙击枪            -> 射速数值只作用于狙击枪，其他枪型完全按原版运行。
    盲狙不扩散且显示准星   -> 狙击枪不开镜时弹道不随机扩散，并在屏幕中心显示准星。

开关状态写进 config，由脚本侧按枪型 / 开镜状态分流；本文件只负责 UI 与 callbacks，
不直接操作 Frida。
"""

import customtkinter as ctk

# (config key, 开关文案, 默认值)
TOGGLE_CONTROLS = (
    ("sniper_only", "只改狙击枪（其他枪型保持原版）", False),
    ("blind_no_spread", "盲狙不扩散且显示准星", False),
)


def build_card(parent, manifest, row, col, colspan, callbacks, card_builder):
    feature_id = manifest["feature_id"]
    handles = manifest.get("ui_handles", {})
    config = manifest.get("config") or {}

    slider_control = next(
        (item for item in manifest.get("controls", []) if item.get("type") == "slider"),
        {},
    )
    slider_key = slider_control.get("key", "fire_rate")
    slider_var = ctk.DoubleVar(value=float(slider_control.get("default", 10.0)))
    slider_range = (
        float(slider_control.get("min", 1.0)),
        float(slider_control.get("max", 10.0)),
    )

    frame, switch, label = card_builder.make_feature_card(
        parent,
        row,
        col,
        colspan,
        manifest,
        slider_callback=lambda value: callbacks["set_config"](
            feature_id, slider_key, value
        ),
        slider_var=slider_var,
        slider_range=slider_range,
        title_color=manifest.get("layout", {}).get("title_color"),
    )

    result = {
        handles.get("switch", f"{feature_id}_switch"): switch,
        handles.get("slider_var", f"{feature_id}_rate_var"): slider_var,
        handles.get("slider_label", f"{feature_id}_rate_label"): label,
    }

    for key, text, default in TOGGLE_CONTROLS:
        var = ctk.BooleanVar(value=bool(config.get(key, default)))
        ctk.CTkSwitch(
            frame,
            text=text,
            variable=var,
            font=("Microsoft YaHei", 12),
            command=lambda k=key, v=var: callbacks["set_config"](
                feature_id, k, bool(v.get())
            ),
        ).pack(fill="x", padx=12, pady=(0, 8))
        result[handles.get(f"{key}_var", f"{feature_id}_{key}_var")] = var

    return result
