"""板甲减伤 —— 功能卡片。

开关决定百分比参数是否生效，滑块只提供数值，二者互不干扰：
    开关关       = 完全原版（滑块数值保留，随时可以再打开）
    开关开 + 0%  = 完全原版
    开关开 + 1%~99% = 按比例减伤（脚本侧对减伤后的伤害做 1 点保底，保证残血时能被小伤害打死，不锁血）
    开关开 + 100%   = 无敌（伤害直接归零，不会死亡）

这样关闭功能不需要把滑块拖回 0，重新打开后原先调好的比例仍然在。
"""

import customtkinter as ctk


def build_card(parent, manifest, row, col, colspan, callbacks, card_builder):
    feature_id = manifest["feature_id"]
    handles = manifest.get("ui_handles", {})

    slider_control = next(
        (item for item in manifest.get("controls", []) if item.get("type") == "slider"),
        {},
    )
    key = slider_control.get("key", "armor_reduction")
    slider_var = ctk.DoubleVar(value=float(slider_control.get("default", 0.0)))
    slider_range = (
        float(slider_control.get("min", 0.0)),
        float(slider_control.get("max", 100.0)),
    )

    _frame, switch, label = card_builder.make_feature_card(
        parent,
        row,
        col,
        colspan,
        manifest,
        slider_callback=lambda value: callbacks["set_config"](feature_id, key, value),
        slider_var=slider_var,
        slider_range=slider_range,
        title_color=manifest.get("layout", {}).get("title_color"),
        show_switch=True,
    )

    result = {}
    if switch is not None:
        result[handles.get("switch", f"{feature_id}_switch")] = switch
    if slider_var is not None:
        result[handles.get("slider_var", f"{feature_id}_var")] = slider_var
    if label is not None:
        result[handles.get("slider_label", f"{feature_id}_label")] = label
    return result
