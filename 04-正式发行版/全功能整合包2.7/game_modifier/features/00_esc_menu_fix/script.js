// esc_menu_fix.js - ESC 关闭游戏暂停菜单
//
// 问题：鼠标点到修改器窗口后游戏失去焦点，Unity 收不到 ESC，暂停菜单会一直挂在画面上，
//       鼠标也被锁回游戏中心，只能强行退游戏。
// 做法：修改器进程全局监听 ESC（不吞键）→ rpc.closeMenu() 只置一个待办标志 →
//       主线程心跳（PlayerController.Update / ModeBase.Update）里确认「当前焦点 HUD 确实是
//       暂停菜单」后，调用 HUD_EscMenu.OnCloseMenuBtnDown()——它就是菜单里「取消」按钮绑定的
//       方法（内部执行 SetVisible(false) + Cursor.lockState=Locked），所以效果与手动点取消一致。
//
// 已验证（1.7.1 GameAssembly.dll）：
//   HUD_EscMenu.OnCloseMenuBtnDown = 0xB06240
//   HUD_EscMenu.PlayerController_FocusHUD_Listenner(ref string hud) = 0xB062B0
//   按 ESC 打开菜单的分支里同样是 SetVisible(true) + Cursor.lockState=None，方向相反。
//   PlayerController.get_FocusHUD()（static）= 0xB138A0，返回焦点 HUD 名（"EscMenu" / "ExitMsgWnd"）。
(function () {
  'use strict';

  var RVA = {
    EscMenu_Awake: 0xB06160,
    EscMenu_CloseMenuBtnDown: 0xB06240,
    EscMenu_FocusHUDListenner: 0xB062B0,
    PlayerController_Update: 0xB130B0,
    PlayerController_GetFocusHUD: 0xB138A0,
    ModeBase_Update: 0xAF6A00,
    Str_EscMenu: 0xE278E0,
    Str_ExitMsgWnd: 0xE27D5C
  };

  var state = {
    instance: null,
    inMenu: false,
    hudRef: null,
    pendingClose: false,
    installed: false,
    hooks: [],
    retryTimer: null,
    lastError: null,
    closeCount: 0
  };

  var fn = { closeMenu: null, getFocusHud: null };

  function log(level, message) {
    try {
      send({ type: 'log', level: level, module: 'ESC菜单', message: message, audience: 'dev' });
    } catch (_) {}
  }

  function getBase() {
    try {
      var mod = Process.findModuleByName('GameAssembly.dll');
      return mod ? mod.base : null;
    } catch (_) {
      return null;
    }
  }

  function initFunctions() {
    var base = getBase();
    if (!base) return false;
    try {
      if (!fn.closeMenu) {
        fn.closeMenu = new NativeFunction(base.add(RVA.EscMenu_CloseMenuBtnDown), 'void', ['pointer', 'pointer']);
      }
      if (!fn.getFocusHud) {
        fn.getFocusHud = new NativeFunction(base.add(RVA.PlayerController_GetFocusHUD), 'pointer', ['pointer']);
      }
    } catch (e) {
      state.lastError = 'NativeFunction: ' + (e && e.message ? e.message : e);
      return false;
    }
    return true;
  }

  // il2cpp String: +0xC 长度，+0xE UTF-16 字符
  function stringContent(strPtr) {
    try {
      var len = strPtr.add(0xC).readS32();
      if (len <= 0 || len > 64) return null;
      return strPtr.add(0xE).readUtf16String(len);
    } catch (_) {
      return null;
    }
  }

  function isMenuHudString(strPtr) {
    if (!strPtr || strPtr.isNull()) return false;
    try {
      var base = getBase();
      if (base) {
        var esc = base.add(RVA.Str_EscMenu).readPointer();
        var exitMsg = base.add(RVA.Str_ExitMsgWnd).readPointer();
        if (esc && !esc.isNull() && strPtr.equals(esc)) return true;
        if (exitMsg && !exitMsg.isNull() && strPtr.equals(exitMsg)) return true;
      }
      var text = stringContent(strPtr);
      return text === 'EscMenu' || text === 'ExitMsgWnd';
    } catch (_) {
      return false;
    }
  }

  function isMenuOpenNow() {
    if (!fn.getFocusHud) return state.inMenu;
    try {
      return isMenuHudString(fn.getFocusHud(ptr(0)));
    } catch (_) {
      return state.inMenu;
    }
  }

  function tryClose() {
    if (!state.instance || state.instance.isNull()) {
      state.lastError = 'HUD_EscMenu 实例未缓存';
      return { ok: false, reason: 'instance_missing' };
    }
    if (!isMenuOpenNow()) return { ok: true, closed: false, reason: 'menu_not_open' };
    try {
      fn.closeMenu(state.instance, ptr(0));
      state.inMenu = false;
      state.closeCount += 1;
      log('info', '已关闭游戏暂停菜单（等价点击取消）');
      return { ok: true, closed: true, count: state.closeCount };
    } catch (e) {
      state.lastError = 'closeMenu: ' + (e && e.message ? e.message : e);
      log('warn', '关闭暂停菜单失败: ' + state.lastError);
      return { ok: false, reason: 'call_failed' };
    }
  }

  function attach(base, rva, callbacks) {
    try {
      var hook = Interceptor.attach(base.add(rva), callbacks);
      state.hooks.push(hook);
      return true;
    } catch (e) {
      state.lastError = 'attach 0x' + rva.toString(16) + ': ' + (e && e.message ? e.message : e);
      return false;
    }
  }

  function installHooks() {
    if (state.installed) return true;
    var base = getBase();
    if (!base) {
      state.lastError = 'GameAssembly.dll 未就绪';
      return false;
    }
    if (!initFunctions()) return false;

    attach(base, RVA.EscMenu_Awake, {
      onEnter: function (args) {
        try { if (args[0] && !args[0].isNull()) state.instance = args[0]; } catch (_) {}
      }
    });

    attach(base, RVA.EscMenu_FocusHUDListenner, {
      onEnter: function (args) {
        // args[1] 是 ref string（string* 的地址）；onLeave 之前读取有效
        try {
          if (args[0] && !args[0].isNull()) state.instance = args[0];
          state.hudRef = args[1];
        } catch (_) {}
      },
      onLeave: function () {
        try {
          var ref = state.hudRef;
          state.hudRef = null;
          if (ref && !ref.isNull()) state.inMenu = isMenuHudString(ref.readPointer());
        } catch (_) {}
      }
    });

    var pump = function () {
      if (!state.pendingClose) return;
      state.pendingClose = false;
      try { tryClose(); } catch (_) {}
    };
    // 大厅与对局都能覆盖到的两个主线程心跳
    attach(base, RVA.PlayerController_Update, { onEnter: pump });
    attach(base, RVA.ModeBase_Update, { onEnter: pump });

    state.installed = state.hooks.length > 0;
    if (state.installed) {
      log('info', 'ESC 关闭菜单已就绪');
      stopRetry();
    }
    return state.installed;
  }

  function stopRetry() {
    if (state.retryTimer !== null) {
      try { clearInterval(state.retryTimer); } catch (_) {}
      state.retryTimer = null;
    }
  }

  function startRetry() {
    if (state.retryTimer !== null) return;
    var tries = 0;
    state.retryTimer = setInterval(function () {
      if (state.installed || tries >= 30) {
        stopRetry();
        return;
      }
      tries += 1;
      installHooks();
    }, 1000);
  }

  rpc.exports = {
    arm: function () {
      var ok = installHooks();
      if (!ok) startRetry();
      return { ok: ok, installed: state.installed, lastError: state.lastError };
    },

    // 只置标志：真正的游戏函数调用必须回主线程做，RPC 线程直接调 Unity API 不安全
    closeMenu: function () {
      if (!state.installed) installHooks();
      state.pendingClose = true;
      return { queued: true, installed: state.installed, inMenu: state.inMenu };
    },

    status: function () {
      return {
        installed: state.installed,
        inMenu: state.inMenu,
        hasInstance: !!(state.instance && !state.instance.isNull()),
        closeCount: state.closeCount,
        lastError: state.lastError
      };
    },

    cleanup: function () {
      stopRetry();
      state.pendingClose = false;
      for (var i = 0; i < state.hooks.length; i++) {
        try { state.hooks[i].detach(); } catch (_) {}
      }
      state.hooks = [];
      state.installed = false;
      state.instance = null;
      state.inMenu = false;
      return { ok: true };
    }
  };

  // 脚本被加载就立刻尝试就绪（连接时 GameAssembly 可能还没起来，失败就每秒重试，共 30 次）
  if (!installHooks()) startRetry();
  log('info', '脚本已加载');
})();
