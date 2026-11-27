// Local helpers for this feature only.
var modules = {};
var __localMaxLogsPerModule = 10;
var __localModuleLogCounts = {};

function sendRoutedLog(level, module, message, audience, devDetail) {
  try {
    if (!__localModuleLogCounts[module]) __localModuleLogCounts[module] = 0;
    if (__localModuleLogCounts[module] >= __localMaxLogsPerModule) return;
    if (module !== '??' && __localModuleLogCounts[module] === __localMaxLogsPerModule - 1) {
      __localModuleLogCounts[module]++;
      send({ type: 'log', level: 'info', module: module, message: message + ' (???????)', audience: audience || 'dev', dev_detail: devDetail || '' });
      return;
    }
    __localModuleLogCounts[module]++;
    send({ type: 'log', level: level, module: module, message: message, audience: audience || 'dev', dev_detail: devDetail || '' });
  } catch (_) {}
}

function sendUserLog(level, module, message) {
  sendRoutedLog(level, module, message, 'user', '');
}

function sendDevLog(level, module, message, devDetail) {
  sendRoutedLog(level, module, message, 'dev', devDetail || '');
}

function sendBothLog(level, module, message, devDetail) {
  sendRoutedLog(level, module, message, 'both', devDetail || '');
}

function sendLog(level, module, message) {
  sendDevLog(level, module, message);
}

function sendLogFile(level, module, message) {
  try { send({ type: 'log_file', level: level, module: module, message: message, audience: 'dev' }); } catch (_) {}
}

function sendStatus(feature, enabled) {
  try { send({ type: 'status', feature: feature, enabled: enabled }); } catch (_) {}
}

var __localGameAssemblyCache = null;
var __localGameAssemblyLogged = false;

function getGameAssembly() {
  try {
    if (__localGameAssemblyCache) return __localGameAssemblyCache;
    var mod = Process.findModuleByName('GameAssembly.dll');
    if (!mod) {
      sendDevLog('error', '??', '??? GameAssembly.dll', 'GameAssembly.dll not found');
      return null;
    }
    __localGameAssemblyCache = mod;
    if (!__localGameAssemblyLogged) {
      __localGameAssemblyLogged = true;
      sendDevLog('info', '??', 'GameAssembly.dll: base=' + mod.base + ' size=' + mod.size, 'GameAssembly module located');
    }
    return mod;
  } catch (e) {
    sendDevLog('error', '??', '??????: ' + e.message, 'getGameAssembly failed: ' + e.message);
    return null;
  }
}

function readPtr(addr) {
  try { if (!addr || addr.isNull()) return null; var v = addr.readPointer(); return (v && !v.isNull()) ? v : null; } catch (_) { return null; }
}

function readI32(addr) { try { return addr ? addr.readS32() : null; } catch (_) { return null; } }
function readF32(addr) { try { return addr ? addr.readFloat() : null; } catch (_) { return null; } }
function readU8(addr) { try { return addr ? addr.readU8() : null; } catch (_) { return null; } }

var __localCleanupCallbacks = [];
function registerCleanup(callback) {
  if (typeof callback !== 'function') return false;
  __localCleanupCallbacks.push(callback);
  return true;
}

// speed_gun.js - 射速变快 + 连狙 — 终极武器修改
// Hook点：射速滑块(间隔闸门+FireSpeed动画参数双控) + 半自动→全自动 + 狙击镜不关闭 + RPG特殊处理
//         + 后坐力清零 + 盲狙扩散归零（只清 GetShootRay 期间的扩散源）+ 盲狙准星点亮

modules.speedgun = (function() {
  // ===== 配置与运行状态 =====
  var enabled = false;
  // 射速倍率 fireRate(1.0 原速 ~ 10.0 极速)：幂曲线双控机制——
  // ①射击间隔闸门 WPN_Gun+0x110 nextAllowedShootTime：每发真实射出后在 GunShoot_NoCheck.onLeave
  //   重写为 lastShootTime(+0xFC) + base * ((11-fireRate)/10)^1.7（幂曲线，加速度越来越快；
  //   M=1→原速，M=9≈×0.065，M=10≈×0.019，狙击 1.5s→0.03s）。绝对值写入，半自动枪 RPM=0
  //   时游戏会写 +Inf 必须覆盖，否则永久锁死。base：全自动枪取 60/shotsPerMinute（只读）；
  //   半自动枪 RPM=0，按武器类型补基准节奏（下方两个常量，可调）。狙击枪例外：闸门写 0 放行，
  //   改由"正式拉栓动画"节流，否则闸门时长会和动画时长叠加成双倍间隔；
  // ②开火动画速度 realData+0xD0 fireAnimMultiplier：全自动枪 = fireRate；狙击枪 = base/间隔
  //   并封顶 ANIM_MAX_SNIPER（拉栓动画是狙击枪唯一的射速节拍器，倍率过高就看不清动画），
  //   每发再调 WPN_Gun.AnimSpeedSetting（游戏原生 → CFAnimator.SetFloat("FireSpeed", 倍率)）。
  // 默认 10.0 对齐原极速行为。
  var fireRate = 10.0;
  // 半自动/狙击枪(RPM=0)的基准射击间隔（秒）：狙击≈拉栓节奏，其余半自动≈手枪节奏。
  // M=1 时按此节奏连发（再经幂曲线缩放）；实测偏快/偏慢直接调这两个常量。
  var SEMI_BASE_SNIPER = 1.5;
  var SEMI_BASE_DEFAULT = 0.25;
  // 狙击枪开火(拉栓)动画的最大加速倍率。真实数据 fireAnimMultiplier(+0xD0) 若直接等于 fireRate，
  // 拉栓动画会被加速 10 倍（巴雷特 1.5s → 0.15s），肉眼看就是"动画没了"，枪口烟雾/粒子阶段也一并消失。
  // 所以狙击枪改为"动画倍率与射击间隔精确匹配"，并在这里封顶：
  //   3.0 → 1.5s 拉栓按 0.5s 播完，拉栓、枪口上跳、冒烟都看得见；
  //   调大 = 更快但更看不清，调小 = 更清楚但更慢。
  var ANIM_MAX_SNIPER = 3.0;
  // 「只改狙击枪」：true 时非狙击枪（WeaponClass != 1）完全按原版运行——
  // 不清 isSemiGun、不写闸门、不改动画倍率、不清后坐力/扩散，等于本功能对它们不存在。
  var sniperOnly = false;
  // 当前正在开火的武器是否狙击枪（Recoil Hook 不携带武器指针，只能靠这个状态判断）。
  var activeWeaponSniper = false;
  // 当前武器是否处于开镜状态（WPN_Gun+0x124 zoomIndex > 0）。
  var activeWeaponZoomed = false;
  // 「盲狙不扩散且显示准星」：只在 GetShootRay 期间把扩散源临时清零（弹道归零），
  // 并保证 HUD 准星可见。绝不改 Recoil.GetCurrentPerturb 的返回值——它只决定准星尺寸。
  var blindNoSpread = false;
  // HUD_Crosshair 状态：当前准星武器是否狙击枪 / HUD_Crosshair 实例。
  var crosshairWeaponIsSniper = false;
  var hudCrosshairInstance = null;
  // 准星点亮诊断：只在首次真正点亮时记一条日志。
  var crosshairDebugLogged = false;
  var hooks = [];
  var isMyWeaponFn = null;
  var getCharAnim = null;
  var setAnimSpeed = null;
  var getShootIntervalFn = null;
  var isSniperFn = null;
  var animSpeedSettingFn = null;
  var rpgAnimSpeedFn = null;
  var grenadeAnimSpeedFn = null;
  var classGetNameFn = null;
  // Component.get_gameObject @0x32CEB0：从 HUD_Crosshair 组件拿根对象，用于整体点亮准星。
  var getGameObjectFn = null;
  // UnityEngine.GameObject.SetActive(bool) @0x331CF0 / get_activeSelf @0x331F50：逐个点亮准星子对象。
  var setGameObjectActiveFn = null;
  var getGameObjectActiveFn = null;
  // RectTransform.get_sizeDelta_Injected(out Vector2) @0x4F4920：
  // 准星的可见性由尺寸决定（size = Recoil.GetCurrentPerturb() * 500），必须读真实尺寸才能判断"看不见"。
  var getSizeDeltaFn = null;
  var sizeDeltaBuf = null;
  // RectTransform.SetSizeWithCurrentAnchors(axis, size) @0x4F4300：给准星条设可见下限。
  var setCrosshairSizeFn = null;
  // 注意：Recoil.GetCurrentPerturb(0xB19420) 仍然不许 Hook / 不许改返回值，
  // 诊断只直读 perturbMin/perturbMax/lastTargetSize 三个字段自己估算。
  // 扩散清零/恢复计数：两者差距大 = onLeave 没执行，扩散源被永久清零（准星尺寸会恒为 0）。
  var perturbZeroApplied = 0;
  var perturbRestored = 0;
  var lastCrosshairDiagAt = 0;
  var crosshairSizeFixCount = 0;
  var sizeReadFailed = 0;
  var isPlayerShooting = false;
  var pendingAcquiredWeapons = [];
  var acquiredWeaponRetryFrames = 3;
  var RVA = {
    ModeBase_Update: 0xAF6A00
  };

  // ===== 指针与类型工具 =====
  function safeReadPointer(basePtr, offset) {
    try {
      if (!basePtr || basePtr.isNull()) return null;
      var value = basePtr.add(offset).readPointer();
      return (value && !value.isNull()) ? value : null;
    } catch(e) {
      return null;
    }
  }

  function getObjectClassName(object) {
    try {
      if (!classGetNameFn || !object || object.isNull()) return null;
      var klass = object.readPointer();
      if (!klass || klass.isNull()) return null;
      var name = classGetNameFn(klass);
      return (name && !name.isNull()) ? name.readUtf8String() : null;
    } catch(e) {
      return null;
    }
  }

  // ===== 枪型判定 =====
  // 直接读 WeaponData.wpnClass(+0x10)：WeaponClass.Sniper = 1。
  // 不调用 native（get_isSemiGun / get_isSniper 的 Hook 内部也可能要判定），避免重入。
  function isSniperWeapon(weapon) {
    var realData = safeReadPointer(weapon, 0xEC);
    if (!realData) return false;
    try { return realData.add(0x10).readU32() === 1; } catch (_) { return false; }
  }

  // 本模块是否应该动这把枪：「只改狙击枪」开启时只放行狙击枪，其余枪型一律按原版运行。
  function isWeaponAffected(weapon) {
    return !sniperOnly || isSniperWeapon(weapon);
  }

  // WPN_Gun+0x124 zoomIndex：>0 表示已开镜（开镜精度本来就高，盲狙功能不干预）。
  function isWeaponZoomed(weapon) {
    try {
      if (!weapon || weapon.isNull()) return false;
      return weapon.add(0x124).readS32() > 0;
    } catch (_) {
      return false;
    }
  }

  // 盲狙不扩散的生效条件：开关打开 + 本地武器是狙击枪。
  // 刻意不判断开镜状态：zoomIndex(+0x124) 的语义无法从 dump 完全确认（0 很可能就是"未开镜"
  // 也可能是"一级镜"），一旦判错整个功能就永远不生效；而"开镜时也归零"没有任何副作用
  // （开镜精度本来就高），所以先保证盲狙一定生效。
  function blindSpreadFixActive() {
    return blindNoSpread && activeWeaponSniper;
  }

  // 盲狙准星显示的生效条件：开关打开 + 当前准星武器（或刚开火过的武器）是狙击枪。
  function blindCrosshairActive() {
    return blindNoSpread && (crosshairWeaponIsSniper || activeWeaponSniper);
  }

  // ===== 不要再 Hook Recoil.GetCurrentPerturb（RVA 0xB19420） =====
  // 反汇编确认：它整个游戏只被 HUD_Crosshair.Update 调用一次，返回值仅用于
  // RectTransform.SetSizeWithCurrentAnchors 设置准星横/竖条尺寸（size = perturb * 500）。
  // 弹道扩散是 Recoil.GetShootRay 内部直接读 perturbMin/perturbMax/detailPerturbShot 算出来的，
  // 与这个函数无关。旧版把它清零 → 准星尺寸恒为 0 → 表现为"盲狙不扩散生效，但不开镜没有准星"。
  // 因此这里彻底不碰返回值，弹道归零只走下面的 GetShootRay 扩散源临时清零。

  // Recoil 里承载"射击扩散"的三个 PostureFloat 块，每块 5 个 float
  // （standIdle / crouchIdle / standRun / crouchRun / floating）。
  // 在 GetShootRay 执行期间把这三块清零，等于把弹道随机偏移量归零——
  // 不依赖修改 float 返回值寄存器，因此任何 Frida 版本都成立；onLeave 立即还原，
  // 不影响准星尺寸、后坐力回复等其它表现。
  var RECOIL_PERTURB_OFFSETS = [0x10, 0x24, 0xB8]; // perturbMin / perturbMax / detailPerturbShot
  var POSTURE_FLOAT_COUNT = 5;
  var perturbZeroLogged = 0;

  function saveRecoilPerturb(recoil) {
    var saved = [];
    for (var i = 0; i < RECOIL_PERTURB_OFFSETS.length; i++) {
      var block = [];
      for (var j = 0; j < POSTURE_FLOAT_COUNT; j++) {
        try { block.push(recoil.add(RECOIL_PERTURB_OFFSETS[i] + j * 4).readFloat()); }
        catch (_) { block.push(0.0); }
      }
      saved.push(block);
    }
    return saved;
  }

  // saved 为 null 表示"清零"，否则按 saved 原值写回。
  function writeRecoilPerturb(recoil, saved) {
    for (var i = 0; i < RECOIL_PERTURB_OFFSETS.length; i++) {
      for (var j = 0; j < POSTURE_FLOAT_COUNT; j++) {
        try {
          recoil.add(RECOIL_PERTURB_OFFSETS[i] + j * 4).writeFloat(saved ? saved[i][j] : 0.0);
        } catch (_) {}
      }
    }
  }

  // 遍历 HUD_Crosshair.allCrosshair(+0x1C)，把当前准星类型对应的 GameObject 强制激活。
  // 游戏隐藏准星是对准星子对象 SetActive(false)，所以必须直接操作 GameObject（SetActive 不读
  // methodInfo，第三个参数传 0 是安全的）。返回 true 表示这次确实点亮了。
  function forceShowLocalCrosshair() {
    try {
      if (!hudCrosshairInstance || hudCrosshairInstance.isNull()) return false;
      if (!setGameObjectActiveFn) return false;
      var arr = safeReadPointer(hudCrosshairInstance, 0x1C); // GameObject[] allCrosshair
      if (!arr) return false;
      var len = arr.add(0x0C).readS32(); // 32 位 il2cpp 数组：+0xC 长度，+0x10 数据
      if (!isFinite(len) || len <= 0 || len > 32) return false;
      var type = 0;
      try { type = hudCrosshairInstance.add(0x28).readS32(); } catch (_) { type = 0; } // curCrosshairType
      if (!(type >= 0 && type < len)) type = 0;
      var go = safeReadPointer(arr, 0x10 + type * Process.pointerSize);
      if (!go) return false;
      // Object.m_CachedPtr(+0x8) 为空说明对象已销毁，直接调用会崩
      try {
        var cached = go.add(0x8).readPointer();
        if (!cached || cached.isNull()) return false;
      } catch (_) { return false; }
      var active = false;
      try { active = getGameObjectActiveFn ? !!getGameObjectActiveFn(go, ptr(0)) : false; } catch (_) {}
      if (!active) {
        setGameObjectActiveFn(go, 1, ptr(0));
        return true;
      }
    } catch (_) {}
    return false;
  }

  // HUD_Crosshair 根对象（Component.get_gameObject）若被整块 SetActive(false)，
  // Update 不会执行、单独点亮子对象也没有意义，所以先补一次根对象。返回 true 表示这次点亮了。
  function forceShowLocalCrosshairRoot() {
    try {
      if (!hudCrosshairInstance || hudCrosshairInstance.isNull()) return false;
      if (!getGameObjectFn || !setGameObjectActiveFn || !getGameObjectActiveFn) return false;
      var go = getGameObjectFn(hudCrosshairInstance, ptr(0));
      if (!go || go.isNull()) return false;
      // Object.m_CachedPtr(+0x8) 为空说明对象已销毁，直接调用会崩
      try {
        var cached = go.add(0x8).readPointer();
        if (!cached || cached.isNull()) return false;
      } catch (_) { return false; }
      if (getGameObjectActiveFn(go, ptr(0))) return false;
      setGameObjectActiveFn(go, 1, ptr(0));
      return true;
    } catch (_) {}
    return false;
  }

  // ===== 盲狙准星尺寸下限 =====
  // HUD_Crosshair.Update 里两条准星条的尺寸 = Recoil.GetCurrentPerturb() * 500；
  // 狙击枪不开镜时游戏把这个值压到 0（或极小），于是"对象是 active 的、但什么也看不见"。
  // 游戏算完之后读一次真实尺寸，小于可见下限才补一次 SetSizeWithCurrentAnchors。
  var CROSSHAIR_MIN_LEN = 16.0;      // RectTransform 逻辑单位
  var CROSSHAIR_THICK_RATIO = 6.0;   // 下限 >= 准星条厚度 * 6，跟随 prefab/DPI 比例

  function readSizeDelta(rect) {
    try {
      if (!getSizeDeltaFn || !sizeDeltaBuf || !rect || rect.isNull()) return null;
      getSizeDeltaFn(rect, sizeDeltaBuf, ptr(0));
      return { w: sizeDeltaBuf.readFloat(), h: sizeDeltaBuf.add(4).readFloat() };
    } catch (_) {
      return null;
    }
  }

  // 返回 true 表示这次确实补过尺寸（说明游戏原本给的是"看不见"的值）
  function forceCrosshairVisibleSize() {
    try {
      if (!hudCrosshairInstance || hudCrosshairInstance.isNull()) return false;
      if (!setCrosshairSizeFn || !getSizeDeltaFn || !sizeDeltaBuf) return false;
      var bars = [
        [safeReadPointer(hudCrosshairInstance, 0x20), 0], // crosshair1_horizontal：宽度
        [safeReadPointer(hudCrosshairInstance, 0x24), 1]  // crosshair1_vertical：高度
      ];
      var changed = false;
      for (var i = 0; i < bars.length; i++) {
        var rect = bars[i][0];
        var axis = bars[i][1];
        if (!rect || rect.isNull()) continue;
        try {
          var cached = rect.add(0x8).readPointer();
          if (!cached || cached.isNull()) continue;
        } catch (_) { continue; }
        var size = readSizeDelta(rect);
        if (!size) {
          // 读不到尺寸（隐藏返回值约定不匹配）：连续失败就直接设一个可见下限，
          // 宁可比原版略大，也不要"对象 active 但完全看不见"。
          sizeReadFailed += 1;
          if (sizeReadFailed > 10) {
            setCrosshairSizeFn(rect, axis, CROSSHAIR_MIN_LEN, ptr(0));
            changed = true;
            crosshairSizeFixCount += 1;
          }
          continue;
        }
        sizeReadFailed = 0;
        var len = axis === 0 ? size.w : size.h;
        var thick = axis === 0 ? size.h : size.w;
        if (!isFinite(len) || !isFinite(thick)) continue;
        // 厚度若也是 0（prefab 被清过），先补一个可见厚度，否则长度再长也只是一条看不见的线
        if (!(thick > 0.5)) {
          setCrosshairSizeFn(rect, axis === 0 ? 1 : 0, 2.0, ptr(0));
          thick = 2.0;
        }
        var minLen = Math.max(CROSSHAIR_MIN_LEN, thick * CROSSHAIR_THICK_RATIO);
        if (len >= minLen) continue;
        setCrosshairSizeFn(rect, axis, minLen, ptr(0));
        changed = true;
        crosshairSizeFixCount += 1;
      }
      return changed;
    } catch (_) {
      return false;
    }
  }

  // 诊断串：一次看清「perturb 是不是 0 / 准星条真实尺寸 / 扩散源有没有被还原」
  function crosshairDiagnostic() {
    var parts = [];
    try {
      var player = safeReadPointer(hudCrosshairInstance, 0x18);
      var recoil = safeReadPointer(player, 0x54);
      if (recoil) {
        var pMin = null, pMax = null, t = null;
        try {
          pMin = recoil.add(0x10).readFloat();
          pMax = recoil.add(0x24).readFloat();
          t = recoil.add(0xF4).readFloat();
        } catch (_) {}
        // GetCurrentPerturb 的实现就是 Lerp(perturbMin[posture], perturbMax[posture], lastTargetSize)，
        // 这里只读字段自己估一个值（绝不调用/改写那个函数）：准星尺寸 = perturb * 500。
        if (pMin !== null && pMax !== null && t !== null) {
          var clampedT = Math.max(0, Math.min(1, t));
          var est = pMin + (pMax - pMin) * clampedT;
          parts.push('perturb~' + est.toFixed(4) + '(size~' + (est * 500).toFixed(1) + ')');
        }
        parts.push('min=' + (pMin === null ? '?' : pMin.toFixed(4)) + ' max=' + (pMax === null ? '?' : pMax.toFixed(4)) + ' t=' + (t === null ? '?' : t.toFixed(3)));
      } else {
        parts.push('recoil=null');
      }
      var hBar = safeReadPointer(hudCrosshairInstance, 0x20);
      var vBar = safeReadPointer(hudCrosshairInstance, 0x24);
      var hs = hBar ? readSizeDelta(hBar) : null;
      var vs = vBar ? readSizeDelta(vBar) : null;
      parts.push('barH=' + (hs ? hs.w.toFixed(1) + 'x' + hs.h.toFixed(1) : 'null'));
      parts.push('barV=' + (vs ? vs.w.toFixed(1) + 'x' + vs.h.toFixed(1) : 'null'));
      parts.push('清零/恢复=' + perturbZeroApplied + '/' + perturbRestored);
      parts.push('尺寸补正=' + crosshairSizeFixCount);
    } catch (_) {}
    return parts.join(' ');
  }

  // ===== 射击闸门坏值自愈 =====
  // WPN_Gun+0x110 nextAllowedShootTime 是"下一次允许射击的绝对时间"。
  // 半自动/狙击枪 shotsPerMinute=0：清掉 isSemiGun 后游戏按全自动分支算 60/0 → +Inf 写进闸门，
  // 此后 GunShoot 的 now >= gate 永远为假 → GunShoot_NoCheck 永不执行 →
  // onLeave 的每发重写也永远跑不到 → 永久锁死（表现为按住左键 fireBtnPressed=1 但打不出子弹）。
  // gate 是"绝对时间"（Time.time 基准，运行时数值本来就可能远超 10），所以只能判非法，不能判大小：
  // 仅当 NaN / ±Inf 时写 0（0 = 立即允许），有限值一律不动，绝不干扰原版射击节奏。
  function sanitizeShootGate(weapon) {
    try {
      if (!weapon || weapon.isNull()) return false;
      var gate = weapon.add(0x110).readFloat();
      if (!isFinite(gate)) {
        weapon.add(0x110).writeFloat(0.0);
        return true;
      }
    } catch (_) {}
    return false;
  }

  // ===== 武器数据写入 =====
  function applyGunDataSpeed(weapon, requireGrenadeGun) {
    try {
      // 「只改狙击枪」时其他枪型直接跳过（返回 true = 已处理，不进入重试队列）。
      if (!isWeaponAffected(weapon)) return true;
      var data = safeReadPointer(weapon, 0x68);
      var gunData = safeReadPointer(weapon, 0xEC);
      if (!data || !gunData || !gunData.equals(data)) return false;
      if (requireGrenadeGun === true && getObjectClassName(data) !== 'WD_GrenadeGun') return false;

      // 狙击枪单独处理：只有"半自动路径"才播正式开火(拉栓)动画；清 isSemiGun 会改走全自动临时动画，
      // 拉栓就永远不播（实测：动画倍率怎么调都没有拉栓）。所以狙击枪强制保持半自动、不预置 10x 倍率，
      // 提速改由动画倍率驱动（ANIM_MAX_SNIPER）。代价：狙击枪必须点射，按住不放只发一发。
      var sniper = isSniperWeapon(weapon);
      if (sniper) {
        gunData.add(0xD0).writeFloat(1.0);
        weapon.add(0xF0).writeU8(1);
      } else {
        gunData.add(0xD0).writeFloat(fireRate);
        weapon.add(0xF0).writeU8(0);
        weapon.add(0x108).writeS32(0);
      }
      // 闸门 +0x110：部署路径可能已写入 +Inf，先自愈放行第一发；
      // 之后的每发节奏仍由 GunShoot_NoCheck.onLeave 统一重写。
      sanitizeShootGate(weapon);
      return true;
    } catch(e) {
      return false;
    }
  }

  // ===== 射速闸门 + FireSpeed 双控（滑块核心，仅在 GunShoot_NoCheck.onLeave 调用） =====
  // 前提：GunShoot_NoCheck 是"真实射出一发"的必经点（GunShoot 闸门检查通过后进入），
  // 且函数开头已写 lastShootTime(+0xFC)=Time.time、全自动分支可能写 +0x110=Time.time+60/RPM
  // （半自动枪 RPM=0 → +Inf）。onLeave 时用绝对值整体覆盖闸门：
  //   闸门 = lastShootTime + base * pow((11 - M)/10, 1.7)
  // （幂曲线：加速度越来越快；M=1→×1.0 原速，M=10→≈×0.019；狙击枪另有动画下限钳制，见下方 minInterval）
  // base：全自动枪取 get_shootIntervalTime()（只读共享数据）；半自动/狙击枪 RPM=0 →
  // 按武器类型补基准节奏（isSniper → 1.5s，其余半自动 → 0.25s，常量在文件头）。
  // 狙击枪特殊：保持 isSemiGun=1，射速由"正式拉栓动画"节流（闸门写 0 放行，避免双重计时），
  // 提速只靠 realData+0xD0 动画倍率（≤ANIM_MAX_SNIPER）——这样拉栓动画一定会播。
  // 枪型判定用 isSniperWeapon()：直接读 realData(+0xEC).wpnClass(+0x10)==1。
  // 同步写 realData+0xD0 = 动画倍率并调 WPN_Gun.AnimSpeedSetting（SetFloat("FireSpeed", 倍率)）：
  // 全自动枪 = fireRate；狙击枪 = base/interval（≤ANIM_MAX_SNIPER），保证拉栓动画完整播放。
  // 任何异常 fail-open：闸门写 0（回到旧版连点即发），绝不留锁死状态。
  function applyFireRateGate(weapon) {
    var gate = 0.0;
    try {
      var realData = safeReadPointer(weapon, 0xEC);
      var sniper = isSniperWeapon(weapon);
      // 「只改狙击枪」：非狙击枪不写闸门、不改动画倍率。
      if (sniperOnly && !sniper) return;
      var base = 0.0;
      if (realData && getShootIntervalFn) {
        var raw = getShootIntervalFn(realData, ptr(0));
        if (isFinite(raw) && raw > 0.0) base = raw;
      }
      if (base <= 0.0) {
        // 半自动/狙击枪（RPM=0）：类型基准节奏兜底，经幂曲线缩放。注释里的 ÷M 描述按此更新。
        base = sniper ? SEMI_BASE_SNIPER : SEMI_BASE_DEFAULT;
      }
      // 幂曲线：间隔 = base * ((11 - M)/10)^1.7。每档缩短比例递增，末段加速最猛。
      var ratio = (11.0 - fireRate) / 10.0;
      if (ratio < 0.0) ratio = 0.0;
      var interval = base * Math.pow(ratio, 1.7);
      // 开火动画倍率：默认沿用滑块（全自动枪开火动画本来就短，高倍率无感）；
      // 狙击枪改为"与射击间隔精确匹配 + 封顶"，否则拉栓动画被加速过头直接看不见。
      var animMult = fireRate;
      if (sniper) {
        var minInterval = base / ANIM_MAX_SNIPER; // 动画在该倍率下播完所需的时间
        if (interval < minInterval) interval = minInterval; // 钳制间隔，保证动画能播完
        animMult = base / interval;               // 倍率与间隔匹配 → 每发拉栓完整播放
        // 半自动路径由拉栓动画节流，闸门必须放行；否则闸门时长会和动画时长叠加成双倍间隔。
        gate = 0.0;
      } else {
        var lastShoot = weapon.add(0xFC).readFloat();
        if (isFinite(lastShoot) && lastShoot > 0.0) {
          gate = lastShoot + interval;
        }
      }
      // gate 为 0 表示立即放行（狙击枪 / 尚未建立基准的第一发）。
      weapon.add(0x110).writeFloat(gate);
      if (realData) {
        realData.add(0xD0).writeFloat(animMult);
      }
      // AnimSpeedSetting 内部会检查 shouldSetFireSpeed(+0xF1)；置 1 确保 SetFloat("FireSpeed", animMult) 生效。
      try { weapon.add(0xF1).writeU8(1); } catch(_) {}
      if (animSpeedSettingFn) {
        animSpeedSettingFn(weapon, ptr(0));
      }
      return;
    } catch(e) {}
    try { weapon.add(0x110).writeFloat(0.0); } catch(_) {}
  }

  function applyRpgDataSpeed(weapon) {
    try {
      // RPG/AT4 不是狙击枪，「只改狙击枪」时整体跳过。
      if (sniperOnly) return true;
      var data = safeReadPointer(weapon, 0x68);
      var rpgData = safeReadPointer(weapon, 0xF0);
      if (!data || !rpgData || !rpgData.equals(data)) return false;

      rpgData.add(0xEC).writeFloat(30.0);
      rpgData.add(0xF0).writeFloat(30.0);
      weapon.add(0xF8).writeS32(1);
      return true;
    } catch(e) {
      return false;
    }
  }

  // 只处理 GiveWeapon 明确返回的新武器；数据对象就绪后写入一次，不扫描武器列表。
  function applyAcquiredWeaponSpeed(weapon, weaponId) {
    if (!enabled || !weapon || weapon.isNull()) { sendDevLog('warn', '射速', 'applyAcquired: 前置检查失败 enabled=' + enabled, 'SpeedGun applyAcquired precheck failed'); return false; }
    if (!isMyWeaponFn || !getCharAnim || !setAnimSpeed) { sendDevLog('warn', '射速', 'applyAcquired: NativeFunction未初始化', 'SpeedGun NativeFunction not initialized'); return false; }

    try {
      weapon.readU8();
      // 「只改狙击枪」：其他枪型整体跳过（true = 已处理，不再重试）。
      if (!isWeaponAffected(weapon)) { sendDevLog('info', '射速', 'applyAcquired: 跳过非狙击枪 weaponId=' + weaponId); return true; }
      if (!isMyWeaponFn(weapon, ptr(0))) { sendDevLog('warn', '射速', 'applyAcquired: isMyWeapon=false weaponId=' + weaponId, 'SpeedGun skipped non-local weapon'); return false; }

      var data = safeReadPointer(weapon, 0x68);
      if (!data) { sendDevLog('warn', '射速', 'applyAcquired: data=null weaponId=' + weaponId, 'SpeedGun weapon data pointer is null'); return false; }

      var gunApplied = applyGunDataSpeed(weapon, false);
      var rpgApplied = applyRpgDataSpeed(weapon);
      var applied = gunApplied || rpgApplied;

      if (!applied) { sendDevLog('warn', '射速', 'applyAcquired: 数据写入失败 gun=' + gunApplied + ' rpg=' + rpgApplied + ' weaponId=' + weaponId, 'SpeedGun weapon data write failed'); return false; }

      var anim = getCharAnim(weapon, ptr(0));
      var animValid = anim && !anim.isNull();
      if (animValid) {
        // TEMP TPS jitter test: disable direct 10x visual animation speed.
        // setAnimSpeed(anim, 10.0, ptr(0));
      }
      sendDevLog('info', '射速', 'applyAcquired: 数据写入成功 gun=' + gunApplied + ' rpg=' + rpgApplied + ' anim=' + animValid + ' weaponId=' + weaponId);

      // RPG/AT4/Nano AT4 只写 WD_RPG 自身倍率字段，避免公共动画倍率影响第三人称模型。
      if (rpgApplied) {
        sendDevLog('info', '射速', 'applyAcquired: RPG/AT4已写入专属动画倍率 weaponId=' + weaponId);
      } else if (gunApplied && grenadeAnimSpeedFn &&
                 getObjectClassName(data) === 'WD_GrenadeGun') {
        grenadeAnimSpeedFn(weapon, ptr(0));
        sendDevLog('info', '射速', 'applyAcquired: 已调用grenadeAnimSpeedFn weaponId=' + weaponId);
      }
      return true;
    } catch(e) {
      sendDevLog('error', '射速', 'applyAcquired: 异常 weaponId=' + weaponId + ' ' + e.message, 'SpeedGun applyAcquired exception');
      return false;
    }
  }

  function clearAcquiredWeaponTasks() {
    pendingAcquiredWeapons = [];
  }

  // ===== 赋予武器后的延迟应用队列 =====
  function notifyWeaponAcquired(weapon, weaponId) {
    if (!enabled || !weapon || weapon.isNull()) return;

    // 只保留最后一次 GiveWeapon 返回值；双次赋予可能使第一次的对象立即失效。
    pendingAcquiredWeapons = [{
      weapon: weapon,
      weaponId: weaponId,
      delayFrames: 1,
      framesLeft: acquiredWeaponRetryFrames
    }];
    sendDevLog('info', '射速', 'notifyWeaponAcquired: weaponId=' + weaponId + ' delayFrames=1 retryFrames=' + acquiredWeaponRetryFrames);
  }

  function processPendingWeaponSpeed() {
    if (!enabled || pendingAcquiredWeapons.length === 0) return;

    var remaining = [];
    for (var i = 0; i < pendingAcquiredWeapons.length; i++) {
      var task = pendingAcquiredWeapons[i];
      if (!task || !task.weapon || task.weapon.isNull()) {
        sendDevLog('warn', '射速', 'processPending: 任务武器指针无效，已跳过');
        continue;
      }

      if (task.delayFrames > 0) {
        task.delayFrames -= 1;
        remaining.push(task);
        continue;
      }

      if (applyAcquiredWeaponSpeed(task.weapon, task.weaponId)) {
        sendDevLog('info', '射速', 'processPending: 成功应用 weaponId=' + task.weaponId);
        continue;
      }

      task.framesLeft -= 1;
      if (task.framesLeft > 0) remaining.push(task);
    }
    pendingAcquiredWeapons = remaining;
  }

  function installPendingWeaponUpdateHook(base) {
    try {
      hooks.push(Interceptor.attach(base.add(RVA.ModeBase_Update), {
        onEnter: function(args) {
          try {
            processPendingWeaponSpeed();
          } catch(e) {
            sendDevLog('warn', '射速', '处理新武器射速队列失败: ' + e.message);
          }
        }
      }));
      sendDevLog('info', '射速', 'ModeBase.Update 新武器射速队列 Hook 已安装');
    } catch(e) {
      sendDevLog('warn', '射速', 'ModeBase.Update 新武器射速队列 Hook失败: ' + e.message);
    }
  }

  // ===== ScopeSettleProbe（只读开镜稳定探测） =====
  // 该探测不写入候选字段；它仅在本地枪械第一次开火时，对可能承载开镜收束状态的
  // 武器、武器数据和 Recoil 对象做短时间序列采样，以便用实测结果确定后续修改目标。
  var scopeSettleProbeEnabled = false; // P1：调试探针默认关闭（历史上会在定时器里持有裸指针、每发写日志）
  var scopeRayLogLastAt = 0;
  var scopeSettleProbeRunId = 0;
  var scopeSettleProbeLastStartAt = 0;
  var scopeSettleProbeLastRecoil = null;
  var pendingScopeSettleWeapon = null;
  var scopeSettleProbeIntervalsMs = [0, 150, 350, 750, 1200, 1800, 2200];

  function scopeSettleProbeFinite(value) {
    return typeof value === 'number' && isFinite(value) && Math.abs(value) < 1000000.0;
  }

  function collectScopeSettleFloatBlock(target, label) {
    var values = {};
    if (!target || target.isNull()) return values;
    for (var offset = 0x10; offset <= 0x240; offset += 4) {
      try {
        var value = target.add(offset).readFloat();
        if (scopeSettleProbeFinite(value)) values[label + '+0x' + offset.toString(16)] = value;
      } catch (_) {}
    }
    return values;
  }

  function discoverScopeSettleObjects(weapon) {
    var objects = [];
    var seen = {};
    for (var offset = 0x10; offset <= 0x240; offset += Process.pointerSize) {
      var candidate = safeReadPointer(weapon, offset);
      if (!candidate) continue;
      var address = candidate.toString();
      if (seen[address]) continue;
      seen[address] = true;
      var className = getObjectClassName(candidate) || 'unknown';
      objects.push({
        pointer: candidate,
        label: 'scopeObject+0x' + offset.toString(16) + ':' + className
      });
    }
    return objects;
  }

  function collectScopeSettleSnapshot(weapon, recoil) {
    var snapshot = {};
    var data = safeReadPointer(weapon, 0x68);
    var gunData = safeReadPointer(weapon, 0xEC);
    var groups = [
      { pointer: weapon, label: 'weapon' },
      { pointer: data, label: 'weaponData' },
      { pointer: gunData && data && gunData.equals(data) ? gunData : null, label: 'gunData' },
      { pointer: recoil, label: 'recoil' }
    ];
    var controllers = discoverScopeSettleObjects(weapon);
    for (var controllerIndex = 0; controllerIndex < controllers.length; controllerIndex++) groups.push(controllers[controllerIndex]);
    for (var i = 0; i < groups.length; i++) {
      var values = collectScopeSettleFloatBlock(groups[i].pointer, groups[i].label);
      for (var key in values) snapshot[key] = values[key];
    }
    return snapshot;
  }

  function reportScopeSettleProbe(run) {
    var paths = {};
    for (var i = 0; i < run.samples.length; i++) {
      var sample = run.samples[i];
      for (var key in sample.values) {
        if (!paths[key]) paths[key] = [];
        paths[key].push({ atMs: sample.atMs, value: sample.values[key] });
      }
    }

    var candidates = [];
    for (var path in paths) {
      var values = paths[path];
      if (values.length < 5) continue;
      var first = values[0].value;
      var last = values[values.length - 1].value;
      var maxAbs = 0.0;
      var descending = 0;
      for (var j = 0; j < values.length; j++) {
        maxAbs = Math.max(maxAbs, Math.abs(values[j].value));
        if (j > 0 && Math.abs(values[j].value) <= Math.abs(values[j - 1].value)) descending++;
      }
      if (maxAbs < 0.001 || descending < 4) continue;
      if (Math.abs(last) > Math.abs(first) * 0.35) continue;
      candidates.push({ path: path, first: first, last: last, descending: descending, values: values });
    }
    candidates.sort(function(a, b) { return Math.abs(b.first - b.last) - Math.abs(a.first - a.last); });
    candidates = candidates.slice(0, 24);

    sendLogFile('info', '射速', 'ScopeSettleProbe run=' + run.id + ' samples=' + run.samples.length + ' candidates=' + candidates.length);
    for (var k = 0; k < candidates.length; k++) {
      var candidate = candidates[k];
      var series = candidate.values.map(function(item) { return item.atMs + 'ms:' + item.value.toFixed(5); }).join(',');
      sendLogFile('info', '射速', 'ScopeSettleProbe candidate ' + candidate.path + ' first=' + candidate.first.toFixed(5) + ' last=' + candidate.last.toFixed(5) + ' series=[' + series + ']');
    }
    if (candidates.length === 0) {
      sendLogFile('warn', '射速', 'ScopeSettleProbe 未在当前对象范围发现归零型字段；请保留本次日志，下一轮将扩大到开镜控制器。');
    }
    sendDevLog('info', '射速', '开镜稳定探测完成：样本 ' + run.samples.length + '，候选字段 ' + candidates.length + ' 个');
  }

  function scheduleScopeSettleProbe(weapon, source, recoil) {
    if (!scopeSettleProbeEnabled) return;
    var now = Date.now();
    if (!weapon || weapon.isNull() || (now - scopeSettleProbeLastStartAt) < 3000) return;
    scopeSettleProbeLastStartAt = now;
    var frozenRecoil = recoil && !recoil.isNull() ? recoil : null;
    var run = { id: ++scopeSettleProbeRunId, startedAt: now, samples: [] };
    sendDevLog('info', '射速', '开镜稳定探测已开始 source=' + (source || 'shoot_fallback') + '：请本次开镜后保持不动约 3 秒');
    scopeSettleProbeIntervalsMs.forEach(function(delayMs) {
      setTimeout(function() {
        try {
          if (!enabled) return;
          run.samples.push({
            atMs: delayMs,
            values: collectScopeSettleSnapshot(weapon, frozenRecoil)
          });
          if (delayMs === scopeSettleProbeIntervalsMs[scopeSettleProbeIntervalsMs.length - 1]) reportScopeSettleProbe(run);
        } catch(e) {
          sendLogFile('warn', '射速', 'ScopeSettleProbe sample failed at ' + delayMs + 'ms: ' + e.message);
        }
      }, delayMs);
    });
  }

  function readScopeRayDirection(retBuffer) {
    try {
      if (!retBuffer || retBuffer.isNull()) return null;
      var direction = {};
      direction.x = retBuffer.add(0x0C).readFloat();
      direction.y = retBuffer.add(0x10).readFloat();
      direction.z = retBuffer.add(0x14).readFloat();
      var length = Math.sqrt(direction.x * direction.x + direction.y * direction.y + direction.z * direction.z);
      if (!scopeSettleProbeFinite(length) || length < 0.00001) return null;
      direction.x /= length;
      direction.y /= length;
      direction.z /= length;
      return direction;
    } catch (_) {
      return null;
    }
  }

  function installScopeSettleZoomMethodHooks(mod) {
    if (!scopeSettleProbeEnabled) return;
    try {
      var domainGetAddr = mod.findExportByName('il2cpp_domain_get');
      var assembliesGetAddr = mod.findExportByName('il2cpp_domain_get_assemblies');
      var assemblyGetImageAddr = mod.findExportByName('il2cpp_assembly_get_image');
      var imageClassCountAddr = mod.findExportByName('il2cpp_image_get_class_count');
      var imageGetClassAddr = mod.findExportByName('il2cpp_image_get_class');
      var classGetMethodsAddr = mod.findExportByName('il2cpp_class_get_methods');
      var methodGetNameAddr = mod.findExportByName('il2cpp_method_get_name');
      var methodGetPointerAddr = mod.findExportByName('il2cpp_method_get_pointer');
      if (!domainGetAddr || !assembliesGetAddr || !assemblyGetImageAddr || !imageClassCountAddr || !imageGetClassAddr || !classGetMethodsAddr || !methodGetNameAddr || !methodGetPointerAddr) {
        sendLogFile('warn', '射速', 'ScopeSettleProbe zoom_method 枚举不可用：缺少 IL2CPP 导出');
        return;
      }

      var il2cpp_domain_get = new NativeFunction(domainGetAddr, 'pointer', []);
      var il2cpp_domain_get_assemblies = new NativeFunction(assembliesGetAddr, 'pointer', ['pointer', 'pointer']);
      var il2cpp_assembly_get_image = new NativeFunction(assemblyGetImageAddr, 'pointer', ['pointer']);
      var il2cpp_image_get_class_count = new NativeFunction(imageClassCountAddr, 'uint32', ['pointer']);
      var il2cpp_image_get_class = new NativeFunction(imageGetClassAddr, 'pointer', ['pointer', 'uint32']);
      var il2cpp_class_get_methods = new NativeFunction(classGetMethodsAddr, 'pointer', ['pointer', 'pointer']);
      var il2cpp_method_get_name = new NativeFunction(methodGetNameAddr, 'pointer', ['pointer']);
      var il2cpp_method_get_pointer = new NativeFunction(methodGetPointerAddr, 'pointer', ['pointer']);
      var assemblyCountPtr = Memory.alloc(4);
      assemblyCountPtr.writeU32(0);
      var assemblies = il2cpp_domain_get_assemblies(il2cpp_domain_get(), assemblyCountPtr);
      var assemblyCount = assemblyCountPtr.readU32();
      var installed = 0;

      for (var assemblyIndex = 0; assemblyIndex < assemblyCount; assemblyIndex++) {
        var image = il2cpp_assembly_get_image(assemblies.add(assemblyIndex * Process.pointerSize).readPointer());
        var classCount = il2cpp_image_get_class_count(image);
        for (var classIndex = 0; classIndex < classCount; classIndex++) {
          var klass = il2cpp_image_get_class(image, classIndex);
          if (!klass || klass.isNull() || !classGetNameFn) continue;
          var classNamePtr = classGetNameFn(klass);
          var className = classNamePtr && !classNamePtr.isNull() ? classNamePtr.readUtf8String() : '';
          if (className !== 'WPN_Gun') continue;

          var iterator = Memory.alloc(Process.pointerSize);
          iterator.writePointer(ptr(0));
          while (true) {
            var method = il2cpp_class_get_methods(klass, iterator);
            if (!method || method.isNull()) break;
            var methodNamePtr = il2cpp_method_get_name(method);
            var methodName = methodNamePtr && !methodNamePtr.isNull() ? methodNamePtr.readUtf8String() : '';
            if (!/zoom/i.test(methodName) || /closezoom/i.test(methodName)) continue;
            var methodPointer = il2cpp_method_get_pointer(method);
            if (!methodPointer || methodPointer.isNull()) continue;
            (function(name, address) {
              hooks.push(Interceptor.attach(address, {
                onEnter: function(args) {
                  try {
                    if (args[0] && !args[0].isNull() && isMyWeaponFn(args[0], ptr(0))) {
                      scheduleScopeSettleProbe(args[0], 'zoom_method:' + name);
                    }
                  } catch (_) {}
                }
              }));
            })(methodName, methodPointer);
            installed++;
            sendLogFile('info', '射速', 'ScopeSettleProbe zoom_method hook installed: WPN_Gun.' + methodName + ' @ ' + methodPointer);
          }
        }
      }
      sendDevLog('info', '射速', 'ScopeSettleProbe 已安装开镜方法 Hook：' + installed + ' 个');
    } catch(e) {
      sendLogFile('warn', '射速', 'ScopeSettleProbe zoom_method 枚举失败: ' + e.message);
    }
  }

  // ===== 已移除：开镜弹道强制对齐（ScopeSettleCorrection） =====
  // 曾用 Brain 输出相机的 Transform.forward 覆盖 Recoil.GetShootRay 的最终方向，实测该 forward
  // 与准星不一致（日志出现 final=(1.000000,0.000000,-0.000000) 世界 X 轴），会把子弹带偏、
  // 表现为"不开镜也没准星"。该写回已彻底删除，弹道完全交回游戏原版逻辑；
  // ScopeSettleProbe 只保留只读采样，不写任何字段。

  // ===== NativeFunction 初始化与状态清理 =====
  function resetNativeFunctions() {
    isMyWeaponFn = null;
    getCharAnim = null;
    setAnimSpeed = null;
    getShootIntervalFn = null;
    isSniperFn = null;
    animSpeedSettingFn = null;
    rpgAnimSpeedFn = null;
    grenadeAnimSpeedFn = null;
    classGetNameFn = null;
    getGameObjectFn = null;
    setGameObjectActiveFn = null;
    getGameObjectActiveFn = null;
    getSizeDeltaFn = null;
    sizeDeltaBuf = null;
    setCrosshairSizeFn = null;
    hudCrosshairInstance = null;
    perturbZeroLogged = 0;
    perturbZeroApplied = 0;
    perturbRestored = 0;
    lastCrosshairDiagAt = 0;
    crosshairSizeFixCount = 0;
    sizeReadFailed = 0;
    crosshairDebugLogged = false;
    crosshairWeaponIsSniper = false;
  }

  function initNativeFunctions(base) {
    isMyWeaponFn = new NativeFunction(base.add(0xB6E1D0), "bool", ["pointer", "pointer"]);
    getCharAnim = new NativeFunction(base.add(0xB35310), "pointer", ["pointer", "pointer"]);
    setAnimSpeed = new NativeFunction(base.add(0xAA8C30), "void", ["pointer", "float", "pointer"]);
    // WeaponData_Gun.get_shootIntervalTime：返回 60/shotsPerMinute，用于读取原射击间隔（只读共享数据，安全）。
    getShootIntervalFn = new NativeFunction(base.add(0xB78EF0), "float", ["pointer", "pointer"]);
    // WPN_Gun.get_isSniper：只读 realData(+0xEC).wpnClass(+0x10)==1（WeaponClass.Sniper）。
    // 现统一改用 isSniperWeapon() 直读内存（可在 Hook 内安全使用），此绑定保留备用。
    isSniperFn = new NativeFunction(base.add(0xB63AE0), "bool", ["pointer", "pointer"]);
    // WPN_Gun.AnimSpeedSetting：游戏原生函数，经 shouldSetFireSpeed 检查后 SetFloat("FireSpeed", fireAnimMultiplier)。
    animSpeedSettingFn = new NativeFunction(base.add(0xB60B00), "void", ["pointer", "pointer"]);
    rpgAnimSpeedFn = new NativeFunction(base.add(0xB66CA0), "void", ["pointer", "pointer"]);
    grenadeAnimSpeedFn = new NativeFunction(base.add(0xB5F7A0), "void", ["pointer", "pointer"]);
    // Component.get_gameObject：从 HUD_Crosshair 组件拿根对象（盲狙点亮准星用）。
    getGameObjectFn = new NativeFunction(base.add(0x32CEB0), "pointer", ["pointer", "pointer"]);
    // UnityEngine.GameObject.SetActive / get_activeSelf：直接点亮准星根对象与子对象。
    setGameObjectActiveFn = new NativeFunction(base.add(0x331CF0), "void", ["pointer", "bool", "pointer"]);
    getGameObjectActiveFn = new NativeFunction(base.add(0x331F50), "bool", ["pointer", "pointer"]);
    // RectTransform 尺寸读写：盲狙准星"对象可见但尺寸为 0"时靠这两个函数判断并补正。
    getSizeDeltaFn = new NativeFunction(base.add(0x4F4920), "void", ["pointer", "pointer", "pointer"]);
    setCrosshairSizeFn = new NativeFunction(base.add(0x4F4300), "void", ["pointer", "int", "float", "pointer"]);
    if (!sizeDeltaBuf) sizeDeltaBuf = Memory.alloc(8); // Vector2 (w, h)
  }

  function initClassNameFunction(mod) {
    try {
      var classGetNameAddr = mod.findExportByName('il2cpp_class_get_name');
      classGetNameFn = classGetNameAddr
        ? new NativeFunction(classGetNameAddr, "pointer", ["pointer"])
        : null;
    } catch(e) {
      classGetNameFn = null;
    }
  }

  function detachHooks() {
    for (var i = 0; i < hooks.length; i++) {
      try { hooks[i].detach(); } catch(e) {}
    }
    hooks = [];
  }

  function resetRuntimeState() {
    isPlayerShooting = false;
    activeWeaponSniper = false;
    activeWeaponZoomed = false;
    pendingScopeSettleWeapon = null;
    scopeSettleProbeLastRecoil = null;
    clearAcquiredWeaponTasks();
  }

  // ===== Hook 安装 =====
  function enableFeature() {
      if (enabled) return;
      var mod = getGameAssembly();
      if (!mod) { sendBothLog('error', '射速', '射速连狙暂未就绪，请重新连接游戏后重试', 'SpeedGun GameAssembly.dll not found'); return; }
      var base = mod.base;

      try {
        initNativeFunctions(base);
      } catch(e) {
        resetNativeFunctions();
        sendBothLog('error', '射速', '射速连狙初始化失败，请稍后重试', 'SpeedGun NativeFunction init failed: ' + e.message);
        return;
      }

      initClassNameFunction(mod);
      installPendingWeaponUpdateHook(base);
      installScopeSettleZoomMethodHooks(mod);

      // 1) WPN_Gun.AnimSpeedSetting — 枪械(背包)动画加速（改进：onEnter立即设置）
      try {
        hooks.push(Interceptor.attach(base.add(0xB60B00), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'WPN_Gun.AnimSpeedSetting Hook失败: ' + e.message); }

      // 1.5) WPN_RPG.AnimSpeedSetting — RPG/AT4 动画加速（改进：onEnter立即设置）
      try {
        hooks.push(Interceptor.attach(base.add(0xB66CA0), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'WPN_RPG.AnimSpeedSetting Hook失败: ' + e.message); }

      // 1.6) WPN_GrenadeGun.AnimSpeedSetting — 榴弹枪动画加速
      try {
        hooks.push(Interceptor.attach(base.add(0xB5F7A0), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var realData = this.self.add(0xEC).readPointer();
                if (!realData.isNull()) {
                  realData.add(0xD0).writeFloat(fireRate);
                }
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'WPN_GrenadeGun.AnimSpeedSetting Hook失败: ' + e.message); }

      // 1.7) 在原游戏 Deploy 调用 AnimSpeedSetting/AnimatorInit 前写入特殊武器倍率。
      // 不保存武器指针，不在 onLeave 访问对象，避免旧版长生命周期任务的失效指针风险。
      try {
        hooks.push(Interceptor.attach(base.add(0xB67030), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (this.self && !this.self.isNull() && isMyWeaponFn(this.self, ptr(0))) {
                applyRpgDataSpeed(this.self);
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                sendDevLog('info', '射速', 'WPN_RPG.Deploy onLeave → notifyWeaponAcquired(3494)');
                notifyWeaponAcquired(this.self, 3494);
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'WPN_RPG.Deploy Hook失败: ' + e.message); }

      // 1.8) 'WPN_RPG.Fire' — RPG/AT4/Nano AT4 开火当帧补写专属动画倍率。
      try {
        hooks.push(Interceptor.attach(base.add(0xB670A0), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (this.self && !this.self.isNull() && isMyWeaponFn(this.self, ptr(0))) {
                applyRpgDataSpeed(this.self);
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'RPG Fire Hook失败: ' + e.message); }

      try {
        hooks.push(Interceptor.attach(base.add(0xB61E60), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (this.self && !this.self.isNull() && isMyWeaponFn(this.self, ptr(0))) {
                applyGunDataSpeed(this.self, true);
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                sendDevLog('info', '射速', 'WPN_GrenadeGun.Deploy onLeave → notifyWeaponAcquired(2978)');
                notifyWeaponAcquired(this.self, 2978);
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'WPN_GrenadeGun.Deploy Hook失败: ' + e.message); }

      // 2) GunShoot — 半自动→全自动（闸门检查入口；实际射出一发走 GunShoot_NoCheck）
      try {
        hooks.push(Interceptor.attach(base.add(0xB624C0), {
          onEnter: function(args) {
            this.self = args[0];
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                isPlayerShooting = true;
                pendingScopeSettleWeapon = this.self;
                scopeSettleProbeLastRecoil = null;
                var sniper = isSniperWeapon(this.self);
                activeWeaponSniper = sniper;
                activeWeaponZoomed = isWeaponZoomed(this.self);
                // 盲狙准星：顺手刷新"当前准星武器"是否狙击枪，切枪后第一次开火即可生效。
                crosshairWeaponIsSniper = sniper;
                // 狙击枪不碰 +0xF0 / +0x108：保持半自动状态机，才会走正式拉栓动画。
                // 「只改狙击枪」时非狙击枪同样不碰，完全按原版运行。
                if (!sniper && !sniperOnly) {
                  this.self.add(0xF0).writeU8(0);
                  this.self.add(0x108).writeS32(0);
                }
                // +0x110 闸门：这里只做坏值自愈（NaN/±Inf → 0），有限值一律不动。
                // 正常每发节奏仍由 GunShoot_NoCheck.onLeave 重写，不会被这里覆盖。
                if (!sniperOnly || sniper) sanitizeShootGate(this.self);
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
                // realData+0x1BC closeZoomWhenShoot 保持武器原值：
                // 巴雷特等栓狙原版为 true（开镜开一枪强制关镜再拉栓），清 0 会变成射手步枪行为。
              }
            } catch(e) {}
          },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0)) && !isSniperWeapon(this.self) && !sniperOnly) {
                this.self.add(0x108).writeS32(0);
              }
            } catch(e) {}
            if (pendingScopeSettleWeapon && pendingScopeSettleWeapon.equals(this.self)) {
              scheduleScopeSettleProbe(this.self, 'shoot_fallback', scopeSettleProbeLastRecoil);
              pendingScopeSettleWeapon = null;
            }
            isPlayerShooting = false;
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'GunShoot Hook失败: ' + e.message); }

      // 2.01) GunShoot_NoCheck — 真实射出一发的必经点，滑块核心在此生效。
      // 函数开头写 lastShootTime(+0xFC)，全自动分支写闸门(+0x110)（半自动枪写 +Inf）；
      // onLeave 用绝对值整体覆盖闸门（lastShoot + base/M），并同步 FireSpeed 动画倍率。
      try {
        hooks.push(Interceptor.attach(base.add(0xB621F0), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                applyFireRateGate(this.self);
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'GunShoot_NoCheck Hook失败: ' + e.message); }

      // 2.1) Recoil.GetShootRay — 盲狙扩散清零 + 只读探针（绝不改写返回的弹道方向）。
      // 盲狙不扩散：在弹道计算期间把 Recoil 的扩散源（perturbMin/perturbMax/detailPerturbShot）
      // 临时清零，onLeave 立即还原原值，因此不影响准星尺寸、后坐力回复等其它表现。
      try {
        hooks.push(Interceptor.attach(base.add(0xB195C0), {
          onEnter: function(args) {
            try {
              this.retBuffer = args[0];
              this.recoilPtr = args[1];
              this.localShot = isPlayerShooting;
              this.savedPerturb = null;
              if (blindSpreadFixActive() && args[1] && !args[1].isNull()) {
                this.savedPerturb = saveRecoilPerturb(args[1]);
                writeRecoilPerturb(args[1], null);
                perturbZeroApplied += 1;
                if (perturbZeroLogged === 0) {
                  perturbZeroLogged = 1;
                  sendLogFile('info', '射速', '盲狙扩散已在弹道计算期间清零（Recoil perturbMin/Max/detailPerturbShot）');
                }
              }
              if (isPlayerShooting && args[1] && !args[1].isNull()) {
                scopeSettleProbeLastRecoil = args[1];
                if (pendingScopeSettleWeapon) {
                  scheduleScopeSettleProbe(pendingScopeSettleWeapon, 'shoot_ray', args[1]);
                  pendingScopeSettleWeapon = null;
                }
              }
            } catch (_) {}
          },
          onLeave: function() {
            if (this.savedPerturb && this.recoilPtr && !this.recoilPtr.isNull()) {
              writeRecoilPerturb(this.recoilPtr, this.savedPerturb);
              this.savedPerturb = null;
              perturbRestored += 1;
            }
            if (!this.localShot) return;
            var direction = readScopeRayDirection(this.retBuffer);
            if (!direction) return;
            var _logNow = Date.now();
            if (_logNow - scopeRayLogLastAt < 2000) return; // P1：每发日志限频
            scopeRayLogLastAt = _logNow;
            sendLogFile('info', '射速', 'ScopeSettleProbe final_ray original=' + direction.x.toFixed(6) + ',' + direction.y.toFixed(6) + ',' + direction.z.toFixed(6) + ' (readonly)');
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'Recoil.GetShootRay 盲狙扩散 Hook失败: ' + e.message); }

      // 2.5) WPN_Gun.get_isSemiGun — 半自动→全自动（狙击枪除外：必须保持半自动才播正式拉栓动画）
      try {
        hooks.push(Interceptor.attach(base.add(0xB63AD0), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            try {
              if (sniperOnly || (this.self && !this.self.isNull() && isSniperWeapon(this.self))) return;
              retVal.replace(0);
            } catch (_) { retVal.replace(0); }
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'get_isSemiGun Hook失败: ' + e.message); }

      // 2.6) 已移除 WPN_Gun.CloseZoom Hook：
      // 它曾把 rapidly 参数改成 false 来"阻止收镜"，会改变栓狙原版"开镜开一枪强制关镜再拉栓"的特性。
      // 关镜与否现在完全由武器自身配置 realData+0x1BC closeZoomWhenShoot 决定，本模块不再干预。

      // 2.7) Player.TryPickUpWeapon — 捡武器时立即设置动画速度（新增：补给箱处理）
      try {
        hooks.push(Interceptor.attach(base.add(0xB53F50), {
          onEnter: function(args) {
            this.wpn = args[1];
          },
          onLeave: function(retVal) {
            if (!this.wpn) return;
            if ((retVal.toUInt32() & 0xFF) === 0) return;
            try {
              if (isMyWeaponFn(this.wpn, ptr(0))) {
                var anim = getCharAnim(this.wpn, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
                var data = this.wpn.add(0x68).readPointer();
                if (!data.isNull()) {
                  var wpnClass = data.add(0x10).readU32();
                  var realData = this.wpn.add(0xEC).readPointer();
                  if (wpnClass === 1) {
                    // 狙击枪：保持半自动（只有半自动路径才播正式拉栓动画），动画倍率先复位成 1x，
                    // 实际倍率由 GunShoot_NoCheck.onLeave 每发写入。
                    // 不写 realData+0x1BC：closeZoomWhenShoot 保持武器原值（栓狙开火强制关镜再拉栓）。
                    this.wpn.add(0xF0).writeU8(1);
                    if (!realData.isNull()) {
                      realData.add(0xD0).writeFloat(1.0);
                    }
                  } else if (!sniperOnly && wpnClass === 5) {
                    // 手枪（半自动）动画倍率；「只改狙击枪」时不碰。
                    if (!realData.isNull()) {
                      realData.add(0xD0).writeFloat(fireRate);
                    }
                  }
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'TryPickUpWeapon Hook失败: ' + e.message); }

      // 3) WPN_Gun.OnGenerateFromOwner — 补给箱枪械创建时加速
      try {
        hooks.push(Interceptor.attach(base.add(0xB62900), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'OnGenerateFromOwner Hook失败: ' + e.message); }

      // 4) WPN_RPG.OnGenerateFromOwner — 补给箱RPG/AT4创建时加速
      try {
        hooks.push(Interceptor.attach(base.add(0xB67740), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                if (sniperOnly) return; // 「只改狙击枪」：RPG/AT4 按原版
                var anim = getCharAnim(this.self, ptr(0));
                if (!anim.isNull()) {
                  // TEMP TPS jitter test: disable direct 10x visual animation speed.
                  // setAnimSpeed(anim, 10.0, ptr(0));
                }
                var realData = this.self.add(0xF0).readPointer();
                if (!realData.isNull()) {
                  realData.add(0xF0).writeFloat(30.0);
                  realData.add(0xEC).writeFloat(30.0);
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'RPG OnGenerateFromOwner Hook失败: ' + e.message); }

      // 5) WPN_RPG.OnFireBtnPressed — RPG/AT4 半自动绕过
      try {
        hooks.push(Interceptor.attach(base.add(0xB67700), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            if (!this.self) return;
            try {
              if (isMyWeaponFn(this.self, ptr(0))) {
                if (sniperOnly) return; // 「只改狙击枪」：RPG/AT4 按原版
                this.self.add(0xF8).writeS32(1);
                var realData = this.self.add(0xF0).readPointer();
                if (!realData.isNull()) {
                  realData.add(0xF0).writeFloat(30.0);
                  realData.add(0xEC).writeFloat(30.0);
                }
              }
            } catch(e) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'RPG OnFireBtnPressed Hook失败: ' + e.message); }

      // 6) Recoil.OnGunShot — 清零后坐力
      try {
        hooks.push(Interceptor.attach(base.add(0xB19980), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function(retVal) {
            if (!isPlayerShooting || !this.self) return;
            if (sniperOnly && !activeWeaponSniper) return; // 「只改狙击枪」：其他枪后坐力按原版
            // 只清连发累积计数：保留每发可见的枪口上跳（addYaw/addPitch 及其目标值交给原版衰减），
            // 四路清零会让枪口完全不动，视觉上就是"没有开火反馈"。
            this.self.add(0xA8).writeS32(0);
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'Recoil.OnGunShot Hook失败: ' + e.message); }

      // 7) Weapon.CrosshairSetting — 记录"当前准星武器"是否本地狙击枪（HUD Hook 拿不到武器指针）。
      try {
        hooks.push(Interceptor.attach(base.add(0xB6C4C0), {
          onEnter: function(args) { this.self = args[0]; },
          onLeave: function() {
            try {
              if (!this.self || this.self.isNull()) return;
              var mine = isMyWeaponFn(this.self, ptr(0));
              crosshairWeaponIsSniper = mine && isSniperWeapon(this.self);
              // 盲狙：这把枪部署时补一次显示。只走 GameObject.SetActive 这条安全路径，
              // 不再调 Singleton.SetVisible（0x4A8030 内部只认 methodInfo，第三个参数传 0 会解引用空指针）。
              if (blindCrosshairActive()) {
                forceShowLocalCrosshairRoot();
                forceShowLocalCrosshair();
              }
            } catch (_) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'Weapon.CrosshairSetting Hook失败: ' + e.message); }

      // 8) HUD_Crosshair.Update — 缓存实例 + 每帧兜底点亮。
      // 注意：Update 只在准星根对象启用时才会执行，所以根对象被禁用时实例只能靠下面的 SetType Hook 拿到。
      try {
        hooks.push(Interceptor.attach(base.add(0xB05390), {
          onEnter: function(args) {
            try { if (args[0] && !args[0].isNull()) hudCrosshairInstance = args[0]; } catch (_) {}
          },
          onLeave: function() {
            if (!blindCrosshairActive()) return;
            try {
              var rootShown = forceShowLocalCrosshairRoot();
              var shown = forceShowLocalCrosshair();
              // 关键：对象 active 不等于看得见。准星条尺寸 = perturb * 500，
              // 狙击枪不开镜时游戏给的是 0 → 这里读真实尺寸，过小才补一次可见下限。
              var resized = forceCrosshairVisibleSize();
              if (!crosshairDebugLogged) {
                crosshairDebugLogged = true;
                sendLogFile('info', '射速', '盲狙准星检查: hud=' + (hudCrosshairInstance ? 'ok' : 'null')
                  + ' 根对象=' + (rootShown ? '已点亮' : '原本可见')
                  + ' 准星子对象=' + (shown ? '已点亮' : '原本可见')
                  + ' 尺寸补正=' + (resized ? '已补' : '无需'));
              }
              var nowMs = Date.now();
              if (nowMs - lastCrosshairDiagAt >= 5000) {
                lastCrosshairDiagAt = nowMs;
                sendLogFile('info', '射速', '盲狙准星诊断: ' + crosshairDiagnostic());
              }
            } catch (_) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'HUD_Crosshair.Update Hook失败: ' + e.message); }

      // 9) HUD_Crosshair.SetType — 实例来源兜底。
      // Update 在根对象被禁用时不会执行，而 SetType 由 Weapon.CrosshairSetting 在每次部署/切枪时
      // 直接调用，args[0] 就是 HUD_Crosshair 实例；onLeave 里原函数刚做完 SetActive(旧类型,false) /
      // SetActive(新类型,true)，这里再补一次，等价于"游戏隐藏后立刻点亮"。
      try {
        hooks.push(Interceptor.attach(base.add(0xB05180), {
          onEnter: function(args) {
            try { if (args[0] && !args[0].isNull()) hudCrosshairInstance = args[0]; } catch (_) {}
          },
          onLeave: function() {
            if (!blindCrosshairActive()) return;
            try {
              forceShowLocalCrosshairRoot();
              forceShowLocalCrosshair();
              forceCrosshairVisibleSize();
            } catch (_) {}
          }
        }));
      } catch(e) { sendDevLog('warn', '射速', 'HUD_Crosshair.SetType Hook失败: ' + e.message); }

      enabled = true;
      sendDevLog('success', '射速', '射速变快已启用');
      sendStatus('speedgun', true);
  }

  // ===== 功能开关与 RPC 边界 =====
  function disableFeature() {
      if (!enabled) return;
      detachHooks();
      resetRuntimeState();
      resetNativeFunctions();
      enabled = false;
      sendDevLog('info', '射速', '射速变快已禁用');
      sendStatus('speedgun', false);
  }

  // 由武器赋予模块的 ModeBase.Update 在主线程下一帧处理。
  function clearRoomState() {
    resetRuntimeState();
  }

  function isEnabled() {
    return enabled;
  }

  // 由配置同步：滑块拖到 1.0(正常)~10.0(极速)。负值/非法值回到默认 10.0。
  function setFireRate(value) {
    var numeric = Number(value);
    if (!isFinite(numeric) || numeric <= 0) numeric = 10.0;
    fireRate = numeric;
  }

  // 「只改狙击枪」开关：true 时非狙击枪完全按原版运行。
  function setSniperOnly(value) {
    sniperOnly = !!value;
    sendDevLog('info', '射速', '只改狙击枪=' + sniperOnly);
  }

  // 「盲狙不扩散且显示准星」：狙击枪弹道扩散归零，并保证 HUD 准星可见。
  function setBlindNoSpread(value) {
    blindNoSpread = !!value;
    perturbZeroLogged = 0;
    crosshairDebugLogged = false;
    sendDevLog('info', '射速', '盲狙不扩散且显示准星=' + blindNoSpread);
  }

  return {
    enable: enableFeature,
    disable: disableFeature,
    clearRoomState: clearRoomState,
    notifyWeaponAcquired: notifyWeaponAcquired,
    processPendingWeaponSpeed: processPendingWeaponSpeed,
    isEnabled: isEnabled,
    setFireRate: setFireRate,
    setSniperOnly: setSniperOnly,
    setBlindNoSpread: setBlindNoSpread
  };
})();


// Plugin RPC wrapper. Hook internals above are copied unchanged from the legacy script.
var __pluginFeatureId = "speedgun";
var __pluginModuleName = "speedgun";
var __pluginEnabled = false;
var __pluginConfig = {};

function __pluginModule() {
  return modules[__pluginModuleName];
}

function __pluginApplyConfig(config) {
  if (config) {
    for (var key in config) {
      if (Object.prototype.hasOwnProperty.call(config, key)) __pluginConfig[key] = config[key];
    }
  }
  var module = __pluginModule();
  if (!module) return { ok: false, reason: 'module_not_loaded', config: __pluginConfig };

  if (typeof module.setFireRate === 'function' && __pluginConfig.fire_rate != null) {
    module.setFireRate(__pluginConfig.fire_rate);
  }
  if (typeof module.setSniperOnly === 'function' && __pluginConfig.sniper_only != null) {
    module.setSniperOnly(__pluginConfig.sniper_only);
  }
  if (typeof module.setBlindNoSpread === 'function' && __pluginConfig.blind_no_spread != null) {
    module.setBlindNoSpread(__pluginConfig.blind_no_spread);
  }

  return { ok: true, config: __pluginConfig };
}

function __pluginEnable(config) {
  if (config) __pluginApplyConfig(config);
  var module = __pluginModule();
  if (!module || typeof module.enable !== 'function') return { ok: false, reason: 'enable_missing' };
  var result = module.enable();
  __pluginEnabled = true;
  return result || { ok: true, enabled: true };
}

function __pluginDisable() {
  var module = __pluginModule();
  if (module && typeof module.disable === 'function') module.disable();
  __pluginEnabled = false;
  return { ok: true, enabled: false };
}

function __pluginStatus() {
  var module = __pluginModule();
  var stats = {};
  try {
    if (module && typeof module.getstatus === 'function') stats = module.getstatus();
    else if (module && typeof module.getStatus === 'function') stats = module.getStatus();
  } catch (_) {}
  return { enabled: __pluginEnabled, config: __pluginConfig, stats: stats };
}

function __pluginNotifyWeaponAcquired(payload) {
  payload = payload || {};
  var module = __pluginModule();
  if (!module || typeof module.notifyWeaponAcquired !== 'function') {
    return { ok: false, reason: 'notify_missing' };
  }
  if (!__pluginEnabled) {
    return { ok: false, reason: 'disabled' };
  }
  if (!payload.weaponPtr) {
    return { ok: false, reason: 'missing_weapon_ptr' };
  }
  var weapon = ptr(payload.weaponPtr);
  module.notifyWeaponAcquired(weapon, payload.weaponId || 0);
  return { ok: true, queued: true };
}

function __pluginCleanup(payload) {
  __pluginDisable();
  return { ok: true, reason: payload && payload.reason ? payload.reason : 'cleanup' };
}

rpc.exports = {
  enable: __pluginEnable,
  disable: __pluginDisable,
  setConfig: __pluginApplyConfig,
  status: __pluginStatus,
  notifyWeaponAcquired: __pluginNotifyWeaponAcquired,
  cleanup: __pluginCleanup
};

rpc.exports.notifyweaponacquired = rpc.exports.notifyWeaponAcquired;

