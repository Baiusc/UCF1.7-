import pathlib
import unittest


BASE_DIR = pathlib.Path(__file__).resolve().parent
JS_FILE = BASE_DIR / "script.js"


class ScopeSettleProbeStaticTests(unittest.TestCase):
    def test_speedgun_contains_read_only_scope_settle_probe(self):
        text = JS_FILE.read_text(encoding="utf-8")

        for marker in (
            "ScopeSettleProbe",
            "scopeSettleProbeIntervalsMs",
            "scheduleScopeSettleProbe",
            "collectScopeSettleSnapshot",
            "ScopeSettleProbe candidate",
            "0, 150, 350, 750, 1200, 1800, 2200",
        ):
            self.assertIn(marker, text)

    def test_probe_only_reads_candidate_memory(self):
        text = JS_FILE.read_text(encoding="utf-8")
        probe_block = text.split("// ===== ScopeSettleProbe", 1)[1].split("// ===== 已移除：开镜弹道强制对齐", 1)[0]

        self.assertIn("readFloat", probe_block)
        self.assertNotIn("writeFloat", probe_block)
        self.assertNotIn("writeS32", probe_block)
        self.assertNotIn("writeU8", probe_block)

    def test_probe_starts_from_runtime_discovered_zoom_methods(self):
        text = JS_FILE.read_text(encoding="utf-8")
        for marker in (
            "installScopeSettleZoomMethodHooks",
            "il2cpp_domain_get",
            "il2cpp_class_get_methods",
            "WPN_Gun",
            "zoom_method",
            "discoverScopeSettleObjects",
            "scopeObject",
        ):
            self.assertIn(marker, text)

    def test_shot_fallback_freezes_this_shots_recoil_pointer(self):
        text = JS_FILE.read_text(encoding="utf-8")
        for marker in (
            "pendingScopeSettleWeapon",
            "scheduleScopeSettleProbe(pendingScopeSettleWeapon, 'shoot_ray', args[1])",
            "frozenRecoil",
            "collectScopeSettleSnapshot(weapon, frozenRecoil)",
            "scopeObject+0x",
        ):
            self.assertIn(marker, text)

    def test_probe_records_final_local_shot_ray_without_writing_it(self):
        text = JS_FILE.read_text(encoding="utf-8")
        for marker in (
            "readScopeRayDirection",
            "ScopeSettleProbe final_ray",
            "this.retBuffer = args[0]",
            "direction.x = retBuffer.add(0x0C).readFloat()",
        ):
            self.assertIn(marker, text)

    def test_scope_ray_is_never_overwritten(self):
        """历史上"把最终弹道强行对齐到输出相机 forward"会把子弹带偏（日志出现过 final=(1,0,0)），
        已彻底删除；弹道必须完全交回游戏原版，禁止回归。"""
        text = JS_FILE.read_text(encoding="utf-8")

        for marker in (
            "applyInstantScopeStability",
            "writeScopeRayDirection",
            "cacheScopeCamera",
            "Brain.PushStateToUnityCamera",
            "ScopeSettleCorrection applied",
            "retBuffer.add(0x0C).writeFloat",
            "retBuffer.add(0x10).writeFloat",
            "retBuffer.add(0x14).writeFloat",
        ):
            self.assertNotIn(marker, text)

    def test_sniper_keeps_vanilla_close_zoom_behaviour(self):
        """栓狙"开镜开一枪强制关镜再拉栓"由武器自身 closeZoomWhenShoot 决定，本模块不得写该字段，
        也不得拦 CloseZoom，否则巴雷特会退化成"开镜可一直连发不关镜"的射手步枪行为。"""
        text = JS_FILE.read_text(encoding="utf-8")

        self.assertNotIn("0x1BC).writeU8", text)
        self.assertNotIn("0xB60F00", text)  # CloseZoom 的 RVA，出现过就说明又被 Hook 了
        self.assertIn("isSniperWeapon", text)

    def test_sniper_only_switch_is_wired(self):
        text = JS_FILE.read_text(encoding="utf-8")
        manifest = (BASE_DIR / "manifest.json").read_text(encoding="utf-8")

        self.assertIn("setSniperOnly", text)
        self.assertIn("isWeaponAffected", text)
        self.assertIn("sniper_only", manifest)
        self.assertIn("sniper_only_var", manifest)

    def test_blind_sniper_no_spread_and_crosshair_wired(self):
        """盲狙不扩散只在 GetShootRay 期间清扩散源；准星点亮只走 GameObject.SetActive。

        Recoil.GetCurrentPerturb（RVA 0xB19420）全游戏只被 HUD_Crosshair.Update 调用来设置
        准星尺寸（size = perturb * 500），与弹道无关——Hook 它会直接把准星压成 0 尺寸，
        历史现象就是"盲狙不扩散生效，但不开镜没有准星"，禁止回归。
        """
        text = JS_FILE.read_text(encoding="utf-8")
        manifest = (BASE_DIR / "manifest.json").read_text(encoding="utf-8")

        for marker in (
            "blindNoSpread",
            "blindSpreadFixActive",
            "blindCrosshairActive",
            "saveRecoilPerturb",
            "writeRecoilPerturb",
            "RECOIL_PERTURB_OFFSETS",
            "forceShowLocalCrosshair",
            "forceShowLocalCrosshairRoot",
            "getGameObjectFn",
            "setGameObjectActiveFn",
            "0x32CEB0",
            "0x331CF0",
            "0xB05180",
            "HUD_Crosshair",
        ):
            self.assertIn(marker, text)

        # 禁止再 Hook GetCurrentPerturb / 调 Singleton.SetVisible / 写 xmm0
        for forbidden in (
            "base.add(0xB19420",
            "base.add(0x4A8030",
            "setCrosshairVisibleFn",
            "zeroFloatReturnXmm0",
        ):
            self.assertNotIn(forbidden, text)

        self.assertIn("blind_no_spread", manifest)
        self.assertIn("blind_no_spread_var", manifest)


if __name__ == "__main__":
    unittest.main()
