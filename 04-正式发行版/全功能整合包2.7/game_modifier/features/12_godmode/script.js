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

// godmode.js - 金刚不坏 — Hook Entity.OnEntityHurt + Player.OnEntityHurt
// 通过ESP读取伤害结构体，将type字段改为4（无敌类型）

modules.godmode = (function() {
  // 板甲减伤：开关（enabled）决定百分比是否生效，armorReduction 只是参数。
  // armorReduction：0 = 原版，100 = 完全免伤（无敌），1~99 = 按比例减伤且必定能被打死。
  var enabled = false;
  var armorReduction = 0;
  // 同一次伤害事件去重（Player.OnEntityHurt 与 Entity.OnEntityHurt 会先后命中同一个 DamageEventData）
  var lastHurtEventPtr = null;
  var lastHurtWrittenValue = 0;
  var hooksInstalled = false;
  var hurtHook = null;
  var playerHurtHook = null;
  var refreshTimer = null;
  var cachedMyPlayer = null;
  var isMyPlayerFn = null;
  var isDeadFn = null;
  var singletonGetter = null;
  var roomShuttingDown = true;
  var lifecycleHooks = [];

  var RVA = {
    SingletonGet:                    0x4A8170,
    GM_Singleton_MethodInfo:         0xE1CE64,
    Player_get_isMyPlayer:           0xB55FD0,
    Entity_get_isDead:               0xB400E0,
    Entity_get_team:                 0x1E0070,
    Entity_OnEntityHurt:             0xB3F470,
    Component_get_transform:         0x32CF40,
    Transform_get_position:          0x3F42B0,
  };

  var OFF = {
    GM_allPlayers:      0x1C,
    GM_playersBL:       0x20,
    GM_playersGR:       0x28,
    E_team:             0x20,
    Arr_len:            0x0C,
    Arr_data:           0x10,
    List_items:         0x08,
    List_size:          0x0C,
    ptrSize:            4,
    Dmg_damage:         0x08, // 注：DamageEventData.type 在 0x34；0x08 是 damage(float)
  };

  function initNativeFunctions() {
    var mod = getGameAssembly();
    if (!mod) return false;
    var base = mod.base;
    try {
      singletonGetter = new NativeFunction(base.add(RVA.SingletonGet), 'pointer', ['pointer']);
    } catch(e) { sendLog('error', 'HP', 'singletonGetter 失败: ' + e.message); return false; }
    try {
      isMyPlayerFn = new NativeFunction(base.add(RVA.Player_get_isMyPlayer), 'bool', ['pointer', 'pointer']);
    } catch(e) { sendLog('error', 'HP', 'isMyPlayerFn 失败: ' + e.message); return false; }
    try {
      isDeadFn = new NativeFunction(base.add(RVA.Entity_get_isDead), 'bool', ['pointer', 'pointer']);
    } catch(e) { sendLog('error', 'HP', 'isDeadFn 失败: ' + e.message); return false; }
    sendLog('success', 'HP', 'NativeFunction 全部就绪');
    return true;
  }

  function getGM() {
    if (roomShuttingDown) return null;
    try {
      var base = getGameAssembly().base;
      var mi = base.add(RVA.GM_Singleton_MethodInfo).readPointer();
      if (mi.isNull()) return singletonGetter(ptr(0));
      var gm = singletonGetter(mi);
      if (gm.isNull()) return null;
      return gm;
    } catch(e) { return null; }
  }

  function readList(listPtr) {
    var result = [];
    if (!listPtr || listPtr.isNull()) return result;
    try {
      var items = listPtr.add(OFF.List_items).readPointer();
      if (!items || items.isNull()) return result;
      var count = listPtr.add(OFF.List_size).readS32();
      for (var i = 0; i < count; i++) {
        var elem = items.add(OFF.Arr_data + i * OFF.ptrSize).readPointer();
        if (elem && !elem.isNull()) result.push(elem);
      }
    } catch(e) {}
    return result;
  }

  function readArray(arrPtr) {
    var result = [];
    if (!arrPtr || arrPtr.isNull()) return result;
    try {
      var len = arrPtr.add(OFF.Arr_len).readU32();
      for (var i = 0; i < len; i++) {
        var elem = arrPtr.add(OFF.Arr_data + i * OFF.ptrSize).readPointer();
        if (elem && !elem.isNull()) result.push(elem);
      }
    } catch(e) {}
    return result;
  }

  function isValidPlayer(pp) {
    if (!pp || pp.isNull()) return false;
    try {
      var team = pp.add(OFF.E_team).readS32();
      return (team === 0 || team === 1 || team === 2);
    } catch(e) { return false; }
  }

  function getAllPlayers(gm) {
    var map = {};
    var arr = readArray(gm.add(OFF.GM_allPlayers).readPointer());
    for (var i = 0; i < arr.length; i++) {
      if (isValidPlayer(arr[i])) map[arr[i].toString()] = arr[i];
    }
    var bl = readList(gm.add(OFF.GM_playersBL).readPointer());
    for (var i = 0; i < bl.length; i++) {
      if (isValidPlayer(bl[i])) map[bl[i].toString()] = bl[i];
    }
    var gr = readList(gm.add(OFF.GM_playersGR).readPointer());
    for (var i = 0; i < gr.length; i++) {
      if (isValidPlayer(gr[i])) map[gr[i].toString()] = gr[i];
    }
    return Object.values(map);
  }

  function findMyPlayer() {
    if (roomShuttingDown) return null;
    try {
      var gm = getGM();
      if (!gm || gm.isNull()) return null;
      var all = getAllPlayers(gm);
      for (var i = 0; i < all.length; i++) {
        try { if (isMyPlayerFn(all[i], ptr(0))) return all[i]; } catch(e) {}
      }
    } catch(e) {}
    return null;
  }

  function installHooks(base) {
    function beginRoomShutdown() {
      roomShuttingDown = true;
      cachedMyPlayer = null;
    }

    var entityHurtAddr = base.add(RVA.Entity_OnEntityHurt);
    var hookHandler = {
      onEnter: function(args) {
        try {
          if (roomShuttingDown) return;
          var entity = args[0];
          if (!entity || entity.isNull()) return;
          if (!cachedMyPlayer || cachedMyPlayer.isNull()) return;
          if (!entity.equals(cachedMyPlayer)) return;
          if (!enabled) return;                   // 开关关闭 = 完全原版（百分比不生效）
          var pct = armorReduction;
          if (!(pct > 0)) return;                 // 0% = 完全原版
          if (pct > 100) pct = 100;
          var eventPtr = ptr(this.context.esp.toString()).add(8);
          var damageAddr = eventPtr.add(OFF.Dmg_damage);
          var oldDamage = damageAddr.readFloat();
          if (!(oldDamage > 0)) return;

          // 同一次伤害会先后经过 Player.OnEntityHurt(override) 和 Entity.OnEntityHurt(base)，
          // 不去重会把 50% 算成 25%（甚至更小），这里按「事件指针 + 上次写入值」识别重复。
          if (lastHurtEventPtr && lastHurtEventPtr.equals(eventPtr)
              && Math.abs(oldDamage - lastHurtWrittenValue) < 0.0001) return;

          var newDamage;
          if (pct >= 100) {
            newDamage = 0;   // 100% = 无敌（与原"金刚不坏"完全一致的免伤路径）
          } else {
            newDamage = oldDamage * (1 - pct / 100);
            // 关键：保底 1 点伤害。
            // 游戏会把"小于 1 / 取整后为 0"的伤害当成没打中而丢弃，如果照着比例缩小，
            // 残血时小伤害全被吃掉 → 表现为"血卡住不死"（锁血）。所以减伤后最低给 1 点
            // （原始伤害本身小于 1 时保持原值，那种伤害原版也无效）。
            var floor = Math.min(oldDamage, 1.0);
            if (newDamage < floor) newDamage = floor;
          }

          damageAddr.writeFloat(newDamage);
          lastHurtEventPtr = eventPtr;
          lastHurtWrittenValue = newDamage;

          if (pct >= 100) {
            sendLog('info', 'HP', '板甲减伤 100%：伤害已免疫 (原伤害=' + oldDamage + ')');
          } else {
            sendLog('info', 'HP', '板甲减伤 ' + pct + '%: ' + oldDamage + ' -> ' + newDamage);
          }
        } catch (e) {
          sendLog('warn', 'HP', 'Entity_OnEntityHurt 处理异常: ' + (e && e.message ? e.message : e));
        }
      }
    };
    hurtHook = Interceptor.attach(entityHurtAddr, hookHandler);
    sendLog('success', 'HP', 'Entity_OnEntityHurt Hook 已安装 (RVA: 0xB3F470)');
    var playerHurtAddr = base.add(0xB516B0);
    try {
      playerHurtHook = Interceptor.attach(playerHurtAddr, hookHandler);
      sendLog('success', 'HP', 'Player_OnEntityHurt 兜底Hook已安装 (RVA: 0xB516B0)');
    } catch(e) { sendLog('warn', 'HP', 'Player_OnEntityHurt Hook失败: ' + e.message + ' (不影响)'); }
    try {
      lifecycleHooks.push(Interceptor.attach(base.add(0xAF6A00), {
        onEnter: function() {
          roomShuttingDown = false;
          refreshLocalPlayerMainThread();
        }
      }));
    } catch(e) {}
    try {
      lifecycleHooks.push(Interceptor.attach(base.add(0xAF9A90), {
        onEnter: function() {
          roomShuttingDown = false;
          cachedMyPlayer = null;
        }
      }));
    } catch(e) {}
    try { lifecycleHooks.push(Interceptor.attach(base.add(0xAEE850), { onEnter: beginRoomShutdown })); } catch(e) {}
    try { lifecycleHooks.push(Interceptor.attach(base.add(0xAFB6F0), { onEnter: beginRoomShutdown })); } catch(e) {}
    hooksInstalled = true;
  }

  // 受伤 Hook 由"金刚不坏"和"板甲减伤"共用：任一需要就装，两个都不要才卸。
  function ensureHooks() {
    var mod = getGameAssembly();
    if (!mod) {
      sendBothLog('error', 'HP', '无敌暂未就绪，请重新连接游戏后重试', 'Invincibility GameAssembly.dll not found');
      return false;
    }
    if (hooksInstalled) return true;
    if (!initNativeFunctions()) {
      sendBothLog('error', 'HP', '无敌初始化失败，请稍后重试', 'Invincibility NativeFunction init failed');
      return false;
    }
    installHooks(mod.base);
    cachedMyPlayer = findMyPlayer();
    if (cachedMyPlayer) {
      sendLog('info', 'HP', '已找到玩家: ' + cachedMyPlayer);
    } else {
      sendLog('info', 'HP', '等待玩家出现（自动刷新中）...');
    }
    startRefresh();
    return true;
  }

  function removeHooks() {
    if (hurtHook) { try { hurtHook.detach(); } catch(e) {} hurtHook = null; }
    if (playerHurtHook) { try { playerHurtHook.detach(); } catch(e) {} playerHurtHook = null; }
    for (var i = 0; i < lifecycleHooks.length; i++) { try { lifecycleHooks[i].detach(); } catch(e) {} }
    lifecycleHooks = [];
    stopRefresh();
    roomShuttingDown = true;
    cachedMyPlayer = null;
    hooksInstalled = false;
  }

  // 板甲减伤：0 = 原版；1~99 = 按比例减伤（保底 1 点，必定能被打死）；100 = 完全免伤。
  var lastArmorLog = -1;
  function setArmorReduction(value) {
    var v = Number(value);
    if (!isFinite(v)) return armorReduction;
    v = Math.max(0, Math.min(100, v));
    armorReduction = v;
    lastHurtEventPtr = null;   // 比例变了，去重缓存立即失效
    // 只有开关打开时才真正装/卸 Hook；开关关闭时只记住数值，不产生任何效果。
    if (enabled) {
      if (v > 0) {
        ensureHooks();
      } else if (hooksInstalled) {
        removeHooks();
      }
    } else if (hooksInstalled) {
      removeHooks();
    }
    // 拖动滑块会连续下发，按 1% 粒度记日志，避免刷屏
    if (lastArmorLog < 0 || Math.abs(v - lastArmorLog) >= 1 || v === 0) {
      lastArmorLog = v;
      sendLog('info', 'HP', '板甲减伤 = ' + v + '%');
    }
    return armorReduction;
  }

  var lastRefreshAtMs = 0;
  // P0：原来用 setInterval 在 Frida JS 线程调 findMyPlayer/isMyPlayerFn 等游戏函数；
  // 现在只做节流，由 ModeBase.Update 主线程钩子调用。
  function refreshLocalPlayerMainThread() {
    if (roomShuttingDown) return;
    var _now = Date.now();
    if (_now - lastRefreshAtMs < 2000) return;
    lastRefreshAtMs = _now;
    if (!cachedMyPlayer || cachedMyPlayer.isNull()) {
      var found = findMyPlayer();
      if (found && !found.isNull()) {
        cachedMyPlayer = found;
        sendLog('info', 'HP', '已找到玩家: ' + found);
      }
    }
    if (cachedMyPlayer && !cachedMyPlayer.isNull()) {
      try {
        var gm = getGM();
        if (gm && !gm.isNull()) {
          var all = getAllPlayers(gm);
          var foundNow = false;
          for (var i = 0; i < all.length; i++) {
            if (all[i].equals(cachedMyPlayer)) { foundNow = true; break; }
          }
          if (!foundNow) {
            sendLog('info', 'HP', '玩家已离开（房间切换），重置');
            cachedMyPlayer = null;
          }
        }
      } catch(e) { cachedMyPlayer = null; }
    }
  }

  function startRefresh() {
    // 不再创建 setInterval；由 installHooks 里的 ModeBase.Update 钩子驱动
    refreshLocalPlayerMainThread();
  }

  function stopRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  return {
    // 开关语义：enable/disable 只切换「百分比是否生效」，不会改动已设定的百分比数值。
    enable: function() {
      enabled = true;
      lastHurtEventPtr = null;
      if (armorReduction > 0) {
        if (!ensureHooks()) {
          sendBothLog('error', 'HP', '板甲减伤已开启但 Hook 安装失败，请重新连接游戏后重试', 'Armor reduction hook install failed');
          return { ok: false, reason: 'hooks_unavailable', enabled: true, active: false, armor_reduction: armorReduction };
        }
        sendLog('success', 'HP', '板甲减伤已生效: ' + armorReduction + '%');
      } else {
        sendLog('info', 'HP', '板甲减伤已开启，当前 0%（原版伤害），拖动滑块设定比例');
      }
      return { ok: true, enabled: true, active: armorReduction > 0, armor_reduction: armorReduction };
    },
    disable: function() {
      enabled = false;
      removeHooks();
      sendLog('info', 'HP', '板甲减伤已关闭（保留 ' + armorReduction + '%，重新打开即恢复）');
      return { ok: true, enabled: false, active: false, armor_reduction: armorReduction };
    },
    applyConfig: function(config) {
      if (config && Object.prototype.hasOwnProperty.call(config, 'armor_reduction')) {
        setArmorReduction(config.armor_reduction);
      }
      return {
        ok: true,
        enabled: enabled,
        active: enabled && armorReduction > 0 && hooksInstalled,
        armor_reduction: armorReduction,
        hookInstalled: hooksInstalled
      };
    },
    shutdown: function() {
      enabled = false;
      armorReduction = 0;
      lastArmorLog = -1;
      lastHurtEventPtr = null;
      removeHooks();
      sendStatus('godmode', false);
      return { ok: true };
    },
    isEnabled: function() { return enabled; },
    getStatus: function() {
      return {
        enabled: enabled,
        active: enabled && armorReduction > 0 && hooksInstalled,
        armor_reduction: armorReduction,
        hookInstalled: hooksInstalled,
        myPlayer: cachedMyPlayer ? cachedMyPlayer.toString() : null,
      };
    }
  };
})();


// Plugin RPC wrapper. Hook internals above are copied unchanged from the legacy script.
var __pluginFeatureId = "godmode";
var __pluginModuleName = "godmode";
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

  // 配置始终下发给模块：数值只做记录，是否真正生效由开关（enable/disable）决定。
  if (typeof module.applyConfig === 'function') {
    var result = module.applyConfig(__pluginConfig);
    if (result && typeof result === 'object') result.config = __pluginConfig;
    return result;
  }
  return { ok: true, config: __pluginConfig };
}

function __pluginEnable(config) {
  if (config) __pluginApplyConfig(config);
  var module = __pluginModule();
  if (!module || typeof module.enable !== 'function') return { ok: false, reason: 'enable_missing' };
  var result = module.enable();
  // 开关状态以模块为准，避免 RPC 失败时 UI 与实际不一致
  __pluginEnabled = !!(result && result.ok !== false && result.enabled !== false);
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
  if (stats && typeof stats.enabled === 'boolean') __pluginEnabled = stats.enabled;
  return { enabled: __pluginEnabled, config: __pluginConfig, stats: stats };
}

function __pluginCleanup(payload) {
  var module = __pluginModule();
  if (module && typeof module.shutdown === 'function') {
    try { module.shutdown(); } catch (_) {}
  } else {
    __pluginDisable();
  }
  __pluginEnabled = false;
  return { ok: true, reason: payload && payload.reason ? payload.reason : 'cleanup' };
}

rpc.exports = {
  enable: __pluginEnable,
  disable: __pluginDisable,
  setConfig: __pluginApplyConfig,
  status: __pluginStatus,
  cleanup: __pluginCleanup
};

