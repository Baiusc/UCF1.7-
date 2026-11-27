from core.plugin.plugin_base import PluginFeatureBase


class PluginFeature(PluginFeatureBase):
    feature_id = "bot_hitbox"
    js_filename = "script.js"
    name = "范围"
    category = "weapon"
    desc = "把所有人机英雄的受击判定按倍数放大（1.0~5.0），等效受击盒整体放大，只作用于人机。"
