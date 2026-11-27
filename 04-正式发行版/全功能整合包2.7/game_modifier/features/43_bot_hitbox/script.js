// ============================================================
// script.js — 范围 / botHitBox (feature_id: "bot_hitbox")  v3
//
// 功能目标：把所有人机英雄的受击盒整体等比放大，倍数 1.0 ~ 5.0，
//           每个受击盒中心点不变；只放大命中判定，不改人物模型外观。
//
// ------------------------------------------------------------------
// 前三版为什么失败 / 这一版为什么能成
// ------------------------------------------------------------------
// v1：持久写 CharacterModel.hitboxes 里每根骨骼的 localScale。
//     效果确实有（物理受击盒跟着 scale 变大了），但骨骼 scale 会沿骨骼链
//     逐级累乘、且骨骼 scale 参与 SkinnedMeshRenderer 蒙皮 → 模型被拉伸。
//
// v2：以为命中判定走 CharacterModel.CheckHitBox(Ray, Transform)，改成在它
//     的 onEnter 里临时放大。实测 checkHits 恒为 0 —— 这个函数是给 AI
//     视线/可见性判断用的，玩家开枪根本不经过它，所以完全没有效果。
//
// 真实命中链路（dump.cs + 模块 29/11 交叉验证）：
//     WPN_Gun.Damage(Ray ray)                     RVA 0xB613D0
//       └─ Physics.RaycastAll(ray, ..., LM_GunShoot)
//            └─ 命中 LayerConstant.HitBox（layer 3）上的 Collider
//                 └─ Collider → GetComponentInParent<Entity> → 结算伤害
//   即：命中判定用的是“物理 Collider”，而 Collider 的世界尺寸 =
//   本地 shape 尺寸 × Transform.lossyScale。
//
// v3：hook WPN_Gun.Damage（这次 hook 对了，开火判定=300+ 稳定增长），
//     在 Damage 期间临时放大受击盒骨骼 localScale。实测：调用链、采样、日志
//     全部正常，但判定没有任何变化。
//     原因：这个 Unity 版本 Physics.autoSyncTransforms 为关闭状态，而
//     Physics.SyncTransforms 在 metadata 里已被 strip —— 改 Transform 的
//     scale 只更新了托管/渲染侧，PhysX 的 PxShape 仍是旧尺寸，RaycastAll
//     依旧按原尺寸命中。所以“改骨骼 scale”这条路在物理层根本走不通。
//
// v4 做法（直接改受击盒 Collider 的尺寸）：
//   1. Player.Update 采样人机（不变），另外对每个 bot 做一次“受击盒探测”：
//      在每根 hitbox 骨骼位置做 Physics.OverlapSphere，沿父链把 Collider
//      归属到该角色，读出类型与原始尺寸并缓存。
//   2. SphereCollider / CapsuleCollider 走原生 set_radius / set_height ——
//      这是直接改 PxShape 几何，不需要任何 transform 同步，立即对
//      RaycastAll 生效，也完全不碰渲染骨骼。
//   3. collider 不可写（BoxCollider 在本二进制里没有 set_size）时，才退化
//      到 v3 的骨骼缩放（大概率无效，仅作为兜底并打出告警）。
//   4. 仍然只在 WPN_Gun.Damage 的 onEnter/onLeave 之间放大与还原。
//
// v4 实测结果：探测到 270 个受击盒 Collider（球 60 / 胶囊 120 / 方盒 90），
//     球和胶囊的 set_radius / set_height 都成功写入，但命中依旧没有变化 ——
//     说明真正参与子弹命中判定的是那 90 个 BoxCollider（头/胸/腹这类），
//     球/胶囊是 AI 感知或其它触发体。而 BoxCollider 没有 set_size，改不了。
//
// v5 做法（等效放大，落到射线上）：
//   把“受击盒半径放大 k 倍”换算成“射线的横向容差”：容差 = (k-1) * 1.1 米。
//   在 WPN_Gun.Damage 的 onEnter 里读栈上的 Ray（this@+0x04, Ray@+0x08）：
//   若准心方向附近容差内有人机受击盒骨骼，就把 direction 改成指向最近的
//   那根骨骼（写回栈参数，被调用函数随后读到的就是新方向）。
//   距离限制、墙体阻挡、穿墙判定、伤害衰减、命中部位仍全部由原版
//   WPN_Gun.Damage 内部逻辑处理，这里只改“往哪打”。
//   写回前会校验 direction 是否为单位向量，布局不符时宁可不动。
//
// 不改的东西：
//   - 不持久写任何 scale（只在单次开火判定期间临时改，函数返回即还原）。
//   - 不写 Collider.size / Collider.bounds / layerMask。
//
// ------------------------------------------------------------------
// RVA / 字段来源：dump.cs（UnityCrossFire 1.7.1）
//   Player.Update:                          0x00B551D0
//   Player.get_isMyPlayer:                  0x00B55FD0
//   WPN_Gun.Damage(Ray):                    0x00B613D0   protected, 实例
//   Weapon.get_isMyWeapon:                  0x00B6E1D0   protected, 实例
//   Transform.get_parent:                   0x003F31D0   Transform* ()
//   Transform.get_localScale_Injected:      0x003F4130   void (Transform*, Vector3* out, MethodInfo*)
//   Transform.set_localScale_Injected:      0x003F4700   void (Transform*, Vector3* value, MethodInfo*)
//   Transform.get_position_Injected:        0x003F4280   void (Transform*, Vector3* out, MethodInfo*)
//   Component.get_transform:                0x0032CF40   Transform* ()
//   Physics.OverlapSphere:                  0x00AB9F00   Collider[] (Vector3, float, int, QueryTriggerInteraction)
//   SphereCollider.get_radius:              0x00ABC100
//   SphereCollider.set_radius:              0x00ABC130   void (SphereCollider*, float, MethodInfo*)
//   CapsuleCollider.get_height:             0x00AB8140
//   CapsuleCollider.set_height:             0x00AB81A0   void (CapsuleCollider*, float, MethodInfo*)
//   （BoxCollider 在本二进制里只有 get_size，没有 set_size，无法直接改尺寸）
//   Object.get_name:                        0x004EA1B0
//   Player.currentCharacter:                0x5C
//   Player.clientData:                      0x94
//   ClientData.isBot:                       0x1C (u8)
//   CharacterModel.hitboxes:                0x74 (Transform[])
//   Il2CppArray.length:                     0x0C
//   Il2CppArray.items:                      0x10
// ============================================================

(function () {
    'use strict';

    var MODULE_NAME = 'GameAssembly.dll';
    var CALL_CONV = 'mscdecl';
    var REFRESH_INTERVAL_MS = 500;
    var MAX_HITBOXES = 64;
    var MAX_PARENT_DEPTH = 12;
    var MIN_SCALE = 1.0;
    var MAX_SCALE = 5.0;
    // LayerConstant.HitBox = 3（与 11_aim 的 visibilityHitBoxLayer 一致）
    var HITBOX_LAYER_MASK = (1 << 3) >>> 0;
    // 射线容差：横向偏移 <= (倍数-1) * 该值 时算作命中（等效受击盒放大）
    var AIM_OFFSET_PER_SCALE = 1.1;
    var AIM_MIN_DISTANCE = 1.5;
    var AIM_MAX_DISTANCE = 150.0;

    var RVA = {
        Player_Update: 0x00B551D0,
        Player_get_isMyPlayer: 0x00B55FD0,
        WPN_Gun_Damage: 0x00B613D0,
        Weapon_get_isMyWeapon: 0x00B6E1D0,
        Transform_get_parent: 0x003F31D0,
        Transform_get_localScale_Injected: 0x003F4130,
        Transform_set_localScale_Injected: 0x003F4700,
        Transform_get_position_Injected: 0x003F4280,
        Component_get_transform: 0x0032CF40,
        Physics_OverlapSphere: 0x00AB9F00,
        SphereCollider_get_radius: 0x00ABC100,
        SphereCollider_set_radius: 0x00ABC130,
        CapsuleCollider_get_height: 0x00AB8140,
        CapsuleCollider_set_height: 0x00AB81A0,
        Object_get_name: 0x004EA1B0
    };

    var OFF = {
        Player_currentCharacter: 0x5C,
        Player_clientData: 0x94,
        ClientData_isBot: 0x1C,
        CharacterModel_hitboxes: 0x74,
        Il2CppArray_length: 0x0C,
        Il2CppArray_items: 0x10
    };

    var Runtime = {
        feature_id: 'bot_hitbox',
        enabled: false,
        initialized: false,
        generation: 0,
        module: null,
        base: ptr(0),
        hooks: [],
        // 正在放大的嵌套层数（Damage 递归调用时只处理最外层）
        scaleDepth: 0,
        // 当前尚未还原的放大记录（disable / cleanup 兜底还原）
        pendingRestore: null,
        config: {
            scale: 1.0
        },
        // playerKey -> { sig, roots: Pointer[], colliders: [{p, kind, base}], lastSweep }
        bots: {},
        stats: {
            hookHits: 0,
            damageCalls: 0,
            localDamage: 0,
            scaledRuns: 0,
            scaledBones: 0,
            scaledColliders: 0,
            aimAssists: 0,
            refreshes: 0,
            sphereColliders: 0,
            capsuleColliders: 0,
            boxColliders: 0,
            otherColliders: 0,
            errorCount: 0,
            firstLogged: false,
            progressLogged: false,
            lastError: "",
            lastResult: ""
        }
    };

    var native = {
        ready: false,
        isMyPlayer: null,
        isMyWeapon: null,
        getParent: null,
        getLocalScale: null,
        setLocalScale: null,
        getPosition: null,
        getTransform: null,
        overlapSphere: null,
        sphereGetRadius: null,
        sphereSetRadius: null,
        capsuleGetHeight: null,
        capsuleSetHeight: null,
        getName: null
    };

    // 热点路径复用缓冲：Memory.alloc 只在脚本卸载时回收。
    var readBuf = Memory.alloc(12);
    var writeBuf = Memory.alloc(12);

    var LogLimiter = {};

    function log(level, message) {
        var text = "[" + Runtime.feature_id + "] " + message;
        if (level === 'error') console.error(text);
        else if (level === 'warn') console.warn(text);
        else console.log(text);
        try {
            send({ type: 'log', level: level, module: Runtime.feature_id, message: message });
        } catch (e) {}
    }

    function logOnce(key, level, message, intervalMs) {
        var now = Date.now();
        var wait = intervalMs || 1000;
        if (!LogLimiter[key] || now - LogLimiter[key] >= wait) {
            LogLimiter[key] = now;
            log(level, message);
        }
    }

    function sendStatus(feature, enabled) {
        try { send({ type: 'status', feature: feature, enabled: enabled }); } catch (_) {}
    }

    function setError(message, error) {
        Runtime.stats.errorCount += 1;
        Runtime.stats.lastError = message + (error && error.message ? ": " + error.message : "");
        logOnce("error:" + message, "error", Runtime.stats.lastError, 1500);
    }

    function isNull(p) {
        if (p === null || p === undefined) return true;
        try { return p.isNull(); } catch (e) { return true; }
    }

    function readable(p) {
        try {
            if (isNull(p)) return false;
            p.readPointer();
            return true;
        } catch (e) {
            return false;
        }
    }

    // Il2CppString：length@+0x8，UTF-16 chars@+0xC（32 位）。
    function readIl2CppString(stringPtr) {
        if (!readable(stringPtr)) return '';
        try {
            var length = stringPtr.add(8).readS32();
            if (length <= 0 || length > 128) return '';
            var text = '';
            for (var i = 0; i < length; i += 1) {
                text += String.fromCharCode(stringPtr.add(12 + i * 2).readU16());
            }
            return text;
        } catch (e) {
            return '';
        }
    }

    function readTransformName(transform) {
        if (!native.getName || !readable(transform)) return '';
        try {
            return readIl2CppString(native.getName(transform, ptr(0)));
        } catch (e) {
            return '';
        }
    }

    function initNativeFunctions() {
        if (native.ready) return true;

        Runtime.module = Process.findModuleByName(MODULE_NAME);
        if (!Runtime.module) {
            Runtime.stats.lastError = MODULE_NAME + ' not found';
            return false;
        }
        if (Process.arch !== 'ia32' || Process.pointerSize !== 4) {
            Runtime.stats.lastError = 'unsupported process: arch=' + Process.arch +
                ', pointerSize=' + Process.pointerSize;
            log('error', Runtime.stats.lastError);
            return false;
        }

        Runtime.base = Runtime.module.base;
        try {
            native.isMyPlayer = new NativeFunction(
                Runtime.base.add(RVA.Player_get_isMyPlayer),
                'bool',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            native.isMyWeapon = new NativeFunction(
                Runtime.base.add(RVA.Weapon_get_isMyWeapon),
                'bool',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            native.getParent = new NativeFunction(
                Runtime.base.add(RVA.Transform_get_parent),
                'pointer',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            // Vector3 是 12 字节按值 struct：Injected 版本用 out 指针，避免按值返回。
            native.getLocalScale = new NativeFunction(
                Runtime.base.add(RVA.Transform_get_localScale_Injected),
                'void',
                ['pointer', 'pointer', 'pointer'],
                CALL_CONV
            );
            native.setLocalScale = new NativeFunction(
                Runtime.base.add(RVA.Transform_set_localScale_Injected),
                'void',
                ['pointer', 'pointer', 'pointer'],
                CALL_CONV
            );
            native.getPosition = new NativeFunction(
                Runtime.base.add(RVA.Transform_get_position_Injected),
                'void',
                ['pointer', 'pointer', 'pointer'],
                CALL_CONV
            );
            native.getTransform = new NativeFunction(
                Runtime.base.add(RVA.Component_get_transform),
                'pointer',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            // Physics.OverlapSphere(Vector3 pos, float radius, int layerMask, QueryTriggerInteraction)
            // Vector3 按值 12 字节 -> 3 个 u32 位模式，对齐 29 模块的实测用法。
            native.overlapSphere = new NativeFunction(
                Runtime.base.add(RVA.Physics_OverlapSphere),
                'pointer',
                ['uint', 'uint', 'uint', 'uint', 'uint', 'uint', 'pointer'],
                CALL_CONV
            );
            native.sphereGetRadius = new NativeFunction(
                Runtime.base.add(RVA.SphereCollider_get_radius),
                'float',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            native.sphereSetRadius = new NativeFunction(
                Runtime.base.add(RVA.SphereCollider_set_radius),
                'void',
                ['pointer', 'float', 'pointer'],
                CALL_CONV
            );
            native.capsuleGetHeight = new NativeFunction(
                Runtime.base.add(RVA.CapsuleCollider_get_height),
                'float',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            native.capsuleSetHeight = new NativeFunction(
                Runtime.base.add(RVA.CapsuleCollider_set_height),
                'void',
                ['pointer', 'float', 'pointer'],
                CALL_CONV
            );
            native.getName = new NativeFunction(
                Runtime.base.add(RVA.Object_get_name),
                'pointer',
                ['pointer', 'pointer'],
                CALL_CONV
            );
            native.ready = true;
            return true;
        } catch (error) {
            setError('initNativeFunctions failed', error);
            native.ready = false;
            return false;
        }
    }

    function writeScale(transform, x, y, z) {
        writeBuf.writeFloat(x);
        writeBuf.add(4).writeFloat(y);
        writeBuf.add(8).writeFloat(z);
        native.setLocalScale(transform, writeBuf, ptr(0));
    }

    function readScale(transform) {
        native.getLocalScale(transform, readBuf, ptr(0));
        var x = readBuf.readFloat();
        var y = readBuf.add(4).readFloat();
        var z = readBuf.add(8).readFloat();
        if (!isFinite(x) || !isFinite(y) || !isFinite(z)) return null;
        return { x: x, y: y, z: z };
    }

    // ------------------------------------------------------------------
    // 受击盒 Collider 探测
    // ------------------------------------------------------------------
    // 骨骼 localScale 变更不会立刻反映到 PhysX（autoSyncTransforms 关闭，且
    // Physics.SyncTransforms 在这个二进制里已被 strip），所以是否放大必须以
    // “直接改 Collider 尺寸”为准：SphereCollider.set_radius / CapsuleCollider.set_height
    // 是原生调用，直接作用于 PxShape，不需要任何同步。
    var probeVecBuf = Memory.alloc(12);
    var probeFloatBuf = Memory.alloc(4);

    function floatBits(value) {
        probeFloatBuf.writeFloat(value);
        return probeFloatBuf.readU32();
    }

    function readCString(p) {
        if (!p || isNull(p)) return '';
        try {
            var text = p.readCString();
            if (!text) return '';
            return text.length > 48 ? text.substring(0, 48) : text;
        } catch (e) {
            return '';
        }
    }

    // IL2CPP 对象头 +0x00 是 Il2CppClass*，Il2CppClass.name 在 +0x08。
    function readClassName(obj) {
        try {
            var klass = obj.readPointer();
            if (klass.isNull()) return '';
            return readCString(klass.add(8).readPointer());
        } catch (e) {
            return '';
        }
    }

    function getPosition(transform) {
        try {
            native.getPosition(transform, probeVecBuf, ptr(0));
            var x = probeVecBuf.readFloat();
            var y = probeVecBuf.add(4).readFloat();
            var z = probeVecBuf.add(8).readFloat();
            if (!isFinite(x) || !isFinite(y) || !isFinite(z)) return null;
            return { x: x, y: y, z: z };
        } catch (e) {
            return null;
        }
    }

    function overlapColliders(pos, radius, mask) {
        var array;
        try {
            array = native.overlapSphere(
                floatBits(pos.x), floatBits(pos.y), floatBits(pos.z),
                floatBits(radius), mask >>> 0, 2 /* Collide */, ptr(0)
            );
        } catch (e) {
            return [];
        }
        if (!array || isNull(array)) return [];

        var out = [];
        var length = 0;
        try { length = array.add(OFF.Il2CppArray_length).readU32(); } catch (e) { return out; }
        if (length === 0 || length > 256) return out;
        for (var i = 0; i < length; i += 1) {
            try {
                var collider = array.add(OFF.Il2CppArray_items + i * 4).readPointer();
                if (!isNull(collider)) out.push(collider);
            } catch (e) {}
        }
        return out;
    }

    // collider 的 transform 沿父链能走到该角色的模型根 -> 属于这个 bot。
    function belongsToBot(collider, modelTransform) {
        var current;
        try { current = native.getTransform(collider, ptr(0)); } catch (e) { return false; }
        if (!readable(current)) return false;
        for (var depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
            if (current.equals(modelTransform)) return true;
            var parent;
            try { parent = native.getParent(current, ptr(0)); } catch (e) { return false; }
            if (!parent || isNull(parent)) return false;
            current = parent;
        }
        return false;
    }

    function classifyCollider(collider) {
        var name = readClassName(collider);
        if (name === 'SphereCollider') {
            var radius = 0;
            try { radius = native.sphereGetRadius(collider, ptr(0)); } catch (e) { return null; }
            if (!isFinite(radius) || radius <= 0.0) return null;
            Runtime.stats.sphereColliders += 1;
            return { p: collider, kind: 'sphere', base: radius };
        }
        if (name === 'CapsuleCollider') {
            var height = 0;
            try { height = native.capsuleGetHeight(collider, ptr(0)); } catch (e) { return null; }
            if (!isFinite(height) || height <= 0.0) return null;
            Runtime.stats.capsuleColliders += 1;
            return { p: collider, kind: 'capsule', base: height };
        }
        if (name === 'BoxCollider') {
            Runtime.stats.boxColliders += 1;
            return { p: collider, kind: 'box', base: 0 };
        }
        Runtime.stats.otherColliders += 1;
        return { p: collider, kind: 'other', base: 0 };
    }

    function probeBotColliders(model, hitboxTransforms) {
        var modelTransform;
        try { modelTransform = native.getTransform(model, ptr(0)); } catch (e) { return []; }
        if (!readable(modelTransform)) return [];

        var seen = {};
        var list = [];

        function collect(pos, radius, mask) {
            var found = overlapColliders(pos, radius, mask);
            for (var i = 0; i < found.length; i += 1) {
                var collider = found[i];
                var key;
                try { key = collider.toString(); } catch (e) { continue; }
                if (seen[key]) continue;
                if (!belongsToBot(collider, modelTransform)) continue;
                seen[key] = true;
                var item = classifyCollider(collider);
                if (item) list.push(item);
            }
        }

        // 先用命中盒层小半径打点；探不到再退化为模型根大半径全层。
        for (var i = 0; i < hitboxTransforms.length; i += 1) {
            var pos = getPosition(hitboxTransforms[i]);
            if (!pos) continue;
            collect(pos, 0.45, HITBOX_LAYER_MASK);
        }
        if (list.length === 0) {
            var rootPos = getPosition(modelTransform);
            if (rootPos) collect(rootPos, 2.2, 0xFFFFFFFF);
        }
        return list;
    }

    // ------------------------------------------------------------------
    // 人机受击盒采样（只读）
    // ------------------------------------------------------------------
    // 判断某个 hitbox 骨骼的祖先链上是否还有别的 hitbox 骨骼：
    // 有的话它已经被祖先的 scale 放大覆盖，不能再乘一次（否则 k^n）。
    function hasHitboxAncestor(transform, ptrSet) {
        var current = transform;
        for (var depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
            var parent;
            try { parent = native.getParent(current, ptr(0)); } catch (e) { return false; }
            if (!parent || isNull(parent)) return false;
            var key;
            try { key = parent.toString(); } catch (e) { return false; }
            if (ptrSet[key]) return true;
            current = parent;
        }
        return false;
    }

    function clearBot(playerKey) {
        if (Runtime.bots[playerKey]) delete Runtime.bots[playerKey];
    }

    function refreshBot(player, playerKey) {
        var model;
        try { model = player.add(OFF.Player_currentCharacter).readPointer(); } catch (e) { return; }
        if (!readable(model)) { clearBot(playerKey); return; }

        var array;
        try { array = model.add(OFF.CharacterModel_hitboxes).readPointer(); } catch (e) { return; }
        if (!readable(array)) { clearBot(playerKey); return; }

        var length = 0;
        try { length = array.add(OFF.Il2CppArray_length).readU32(); } catch (e) { return; }
        if (length <= 0 || length > MAX_HITBOXES) { clearBot(playerKey); return; }

        var transforms = [];
        var ptrSet = {};
        var sigParts = [];
        for (var i = 0; i < length; i += 1) {
            var transform;
            try {
                transform = array.add(OFF.Il2CppArray_items + i * 4).readPointer();
            } catch (e) { continue; }
            if (!readable(transform)) continue;
            var key;
            try { key = transform.toString(); } catch (e) { continue; }
            if (ptrSet[key]) continue;
            ptrSet[key] = true;
            transforms.push(transform);
            sigParts.push(key);
        }
        if (transforms.length === 0) { clearBot(playerKey); return; }

        var sig = sigParts.join('|');
        var existing = Runtime.bots[playerKey];
        if (existing && existing.sig === sig) {
            existing.lastSweep = Date.now();
            return;
        }

        var roots = [];
        for (var j = 0; j < transforms.length; j += 1) {
            if (hasHitboxAncestor(transforms[j], ptrSet)) continue;
            roots.push(transforms[j]);
        }
        if (roots.length === 0) roots = transforms;

        // 探测这个 bot 的受击盒 Collider（只在模型/骨骼集合变化时做一次）
        var colliders = [];
        try {
            colliders = probeBotColliders(model, transforms);
        } catch (error) {
            setError('probeBotColliders failed', error);
        }

        Runtime.bots[playerKey] = {
            sig: sig,
            roots: roots,
            hitboxes: transforms,
            colliders: colliders,
            lastSweep: Date.now()
        };
        Runtime.stats.refreshes += 1;
    }

    function countBots() {
        var n = 0;
        for (var key in Runtime.bots) {
            if (Object.prototype.hasOwnProperty.call(Runtime.bots, key)) n += 1;
        }
        return n;
    }

    function countRoots() {
        var n = 0;
        for (var key in Runtime.bots) {
            if (!Object.prototype.hasOwnProperty.call(Runtime.bots, key)) continue;
            n += Runtime.bots[key].roots.length;
        }
        return n;
    }

    function countColliders() {
        var n = 0;
        for (var key in Runtime.bots) {
            if (!Object.prototype.hasOwnProperty.call(Runtime.bots, key)) continue;
            var list = Runtime.bots[key].colliders;
            if (list) n += list.length;
        }
        return n;
    }

    function isLocalPlayer(player) {
        if (isNull(player) || !native.ready) return false;
        try { return !!native.isMyPlayer(player, ptr(0)); } catch (e) { return false; }
    }

    function isBotPlayer(player) {
        if (isNull(player) || !readable(player)) return false;
        try {
            var clientData = player.add(OFF.Player_clientData).readPointer();
            if (!readable(clientData)) return false;
            return clientData.add(OFF.ClientData_isBot).readU8() !== 0;
        } catch (e) {
            return false;
        }
    }

    function onPlayerUpdate(player) {
        Runtime.stats.hookHits += 1;
        if (!Runtime.enabled || !Runtime.initialized) return;

        var playerKey;
        try { playerKey = player.toString(); } catch (e) { return; }

        var now = Date.now();
        var existing = Runtime.bots[playerKey];
        if (existing && now - existing.lastSweep < REFRESH_INTERVAL_MS) return;

        if (isLocalPlayer(player) || !isBotPlayer(player)) {
            clearBot(playerKey);
            return;
        }

        try { refreshBot(player, playerKey); } catch (error) { setError('refreshBot failed', error); }

        logOnce('heartbeat', 'info',
            '人机受击盒就绪：bots=' + countBots() +
            ' collider=' + countColliders() +
            '（球=' + Runtime.stats.sphereColliders +
            ' 胶囊=' + Runtime.stats.capsuleColliders +
            ' 方盒=' + Runtime.stats.boxColliders +
            ' 其它=' + Runtime.stats.otherColliders + '）' +
            ' 骨骼节点=' + countRoots() +
            ' 开火判定=' + Runtime.stats.localDamage +
            ' 射线补正=' + Runtime.stats.aimAssists +
            ' scale=' + Runtime.config.scale.toFixed(1) + 'x',
            5000);
    }

    // ------------------------------------------------------------------
    // 开火判定期间：临时放大 / 立刻还原
    // ------------------------------------------------------------------
    // ------------------------------------------------------------------
    // 等效放大：把“受击盒半径放大 k 倍”折算成“射线的横向容差”
    // ------------------------------------------------------------------
    // 受击判定用的是 hitbox 上的 BoxCollider，而本二进制里 BoxCollider 没有
    // set_size（无法改尺寸），骨骼 scale 又不会同步给 PhysX。唯一稳定可用的
    // 途径是直接修正这一次开火的射线：如果准心方向附近（横向距离 <= 容差）
    // 有人机受击盒骨骼，就把射线方向拉到最近的受击盒上。
    // 距离、墙体、穿墙、伤害衰减全部仍由原版 WPN_Gun.Damage 内部逻辑处理。
    function aimAssist(context, scale) {
        var sp;
        try { sp = ptr(context.esp); } catch (e) { return; }

        // Damage(Ray ray) 是实例方法：this@+0x04，Ray(24B)@+0x08，MethodInfo@+0x20
        var ox, oy, oz, dx, dy, dz;
        try {
            ox = sp.add(0x08).readFloat();
            oy = sp.add(0x0C).readFloat();
            oz = sp.add(0x10).readFloat();
            dx = sp.add(0x14).readFloat();
            dy = sp.add(0x18).readFloat();
            dz = sp.add(0x1C).readFloat();
        } catch (e) {
            return;
        }
        if (!isFinite(ox) || !isFinite(oy) || !isFinite(oz)) return;
        if (!isFinite(dx) || !isFinite(dy) || !isFinite(dz)) return;

        var dirLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
        // 方向必须是单位向量；否则说明栈偏移不是我们以为的布局，宁可不写。
        if (!(dirLen > 0.9 && dirLen < 1.1)) return;
        dx /= dirLen; dy /= dirLen; dz /= dirLen;

        var maxOffset = (scale - 1.0) * AIM_OFFSET_PER_SCALE;
        if (maxOffset <= 0.02) return;

        var best = null;
        for (var playerKey in Runtime.bots) {
            if (!Object.prototype.hasOwnProperty.call(Runtime.bots, playerKey)) continue;
            var entry = Runtime.bots[playerKey];
            var boxes = entry.hitboxes || entry.roots;
            for (var i = 0; i < boxes.length; i += 1) {
                var pos = getPosition(boxes[i]);
                if (!pos) continue;

                var vx = pos.x - ox, vy = pos.y - oy, vz = pos.z - oz;
                var along = vx * dx + vy * dy + vz * dz;
                if (along <= AIM_MIN_DISTANCE || along > AIM_MAX_DISTANCE) continue;

                var ex = vx - dx * along, ey = vy - dy * along, ez = vz - dz * along;
                var offset = Math.sqrt(ex * ex + ey * ey + ez * ez);
                if (offset > maxOffset) continue;
                if (!best || offset < best.offset) {
                    best = { x: pos.x, y: pos.y, z: pos.z, offset: offset };
                }
            }
        }
        if (!best) return;

        var nx = best.x - ox, ny = best.y - oy, nz = best.z - oz;
        var nlen = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (!(nlen > 0.001)) return;
        nx /= nlen; ny /= nlen; nz /= nlen;

        try {
            sp.add(0x14).writeFloat(nx);
            sp.add(0x18).writeFloat(ny);
            sp.add(0x1C).writeFloat(nz);
        } catch (e) {
            return;
        }
        Runtime.stats.aimAssists += 1;
    }

    function countWritableColliders() {
        var n = 0;
        for (var playerKey in Runtime.bots) {
            if (!Object.prototype.hasOwnProperty.call(Runtime.bots, playerKey)) continue;
            var list = Runtime.bots[playerKey].colliders || [];
            for (var i = 0; i < list.length; i += 1) {
                if (list[i].kind === 'sphere' || list[i].kind === 'capsule') n += 1;
            }
        }
        return n;
    }

    function applyAllScale(scale) {
        var applied = [];

        // 首选：直接改 Collider 尺寸。set_radius / set_height 是原生调用，
        // 直接作用于 PxShape，不依赖 transform -> PhysX 的同步。
        if (countWritableColliders() > 0) {
            for (var playerKey in Runtime.bots) {
                if (!Object.prototype.hasOwnProperty.call(Runtime.bots, playerKey)) continue;
                var list = Runtime.bots[playerKey].colliders || [];
                for (var i = 0; i < list.length; i += 1) {
                    var item = list[i];
                    if (item.base <= 0.0) continue;
                    if (item.kind !== 'sphere' && item.kind !== 'capsule') continue;
                    if (!readable(item.p)) continue;      // 人机可能已销毁
                    try {
                        if (item.kind === 'sphere') {
                            native.sphereSetRadius(item.p, item.base * scale, ptr(0));
                        } else {
                            native.capsuleSetHeight(item.p, item.base * scale, ptr(0));
                        }
                        applied.push({ p: item.p, kind: item.kind, base: item.base });
                    } catch (e) {}
                }
            }
            if (applied.length > 0) {
                Runtime.stats.scaledColliders += applied.length;
                return applied;
            }
        }

        // 回退：没有可写 Collider（例如受击盒是 BoxCollider）时退化为骨骼缩放。
        for (var botKey in Runtime.bots) {
            if (!Object.prototype.hasOwnProperty.call(Runtime.bots, botKey)) continue;
            var roots = Runtime.bots[botKey].roots;
            for (var j = 0; j < roots.length; j += 1) {
                var transform = roots[j];
                try {
                    if (!readable(transform)) continue;
                    var base = readScale(transform);
                    if (!base) continue;
                    writeScale(transform, base.x * scale, base.y * scale, base.z * scale);
                    applied.push({ p: transform, kind: 'bone', x: base.x, y: base.y, z: base.z });
                } catch (e) {}
            }
        }
        Runtime.stats.scaledBones += applied.length;
        return applied;
    }

    function restoreAllScale(applied) {
        if (!applied) return;
        for (var i = 0; i < applied.length; i += 1) {
            var item = applied[i];
            try {
                if (item.kind === 'sphere') {
                    native.sphereSetRadius(item.p, item.base, ptr(0));
                } else if (item.kind === 'capsule') {
                    native.capsuleSetHeight(item.p, item.base, ptr(0));
                } else {
                    writeScale(item.p, item.x, item.y, item.z);
                }
            } catch (e) {}
        }
        applied.length = 0;
    }

    function onDamageEnter(args) {
        this._ucfApplied = null;
        this._ucfOwnsDepth = false;
        Runtime.stats.damageCalls += 1;

        try {
            if (!Runtime.enabled) return;
            var scale = Runtime.config.scale;
            if (scale <= MIN_SCALE + 0.0005) return;
            if (Runtime.scaleDepth > 0) return;          // 嵌套调用只处理最外层
            if (countBots() === 0) return;               // 还没有人机数据

            var weapon = args[0];
            if (!readable(weapon)) return;
            if (!native.isMyWeapon(weapon, ptr(0))) return;   // 只放大“我开枪”的那一次判定

            Runtime.scaleDepth = 1;
            this._ucfOwnsDepth = true;
            Runtime.stats.localDamage += 1;

            // 等效放大：先把射线方向按容差拉向最近的受击盒（受击盒是 BoxCollider
            // 时这是唯一能真正影响判定的手段）。
            try {
                aimAssist(this.context, scale);
            } catch (error) {
                setError('aimAssist failed', error);
            }

            // 球/胶囊虽然能写尺寸，但实测不参与子弹命中判定（命中的是 BoxCollider），
            // 放大它们只会影响 AI 感知/触发器等其它系统，所以默认不做尺寸改动，
            // 只保留射线补正这一条真正生效的路径。
            this._ucfApplied = null;
            Runtime.stats.scaledRuns += 1;

            if (!Runtime.stats.firstLogged && Runtime.stats.aimAssists > 0) {
                Runtime.stats.firstLogged = true;
                log('info', '范围生效：射线容差=' +
                    ((scale - 1.0) * AIM_OFFSET_PER_SCALE).toFixed(2) + 'm' +
                    ' bots=' + countBots() +
                    ' 已补正=' + Runtime.stats.aimAssists + ' 发' +
                    ' scale=' + scale.toFixed(1) + 'x');
            } else if (!Runtime.stats.progressLogged &&
                Runtime.stats.localDamage >= 10 && Runtime.stats.aimAssists === 0) {
                Runtime.stats.progressLogged = true;
                log('warn', '开火 ' + Runtime.stats.localDamage +
                    ' 次仍未触发射线补正：准心附近可能没有人机，或 Ray 栈偏移与预期不符' +
                    '（bots=' + countBots() + ' 受击盒=' + countColliders() + '）');
            }
        } catch (error) {
            setError('WPN_Gun.Damage.onEnter failed', error);
        }
    }

    function onDamageLeave() {
        var applied = this._ucfApplied;
        this._ucfApplied = null;

        // 只有真正拿过放大权的那一层才归还深度，避免提前 return 的调用把计数打乱。
        if (this._ucfOwnsDepth) {
            this._ucfOwnsDepth = false;
            Runtime.scaleDepth = 0;
        }
        if (Runtime.pendingRestore === applied) Runtime.pendingRestore = null;

        if (!applied || applied.length === 0) return;
        try {
            restoreAllScale(applied);
        } catch (error) {
            setError('WPN_Gun.Damage.onLeave failed', error);
        }
    }

    function cleanupHooks() {
        for (var i = 0; i < Runtime.hooks.length; i += 1) {
            try {
                if (Runtime.hooks[i] && Runtime.hooks[i].detach) Runtime.hooks[i].detach();
            } catch (e) {}
        }
        Runtime.hooks = [];
        Runtime.initialized = false;
    }

    function installHooks() {
        if (Runtime.initialized) return true;
        if (!initNativeFunctions()) return false;
        try {
            Runtime.hooks.push(Interceptor.attach(Runtime.base.add(RVA.Player_Update), {
                onEnter: function (args) {
                    try { onPlayerUpdate(args[0]); } catch (e) { setError('Player.Update hook failed', e); }
                }
            }));
            Runtime.hooks.push(Interceptor.attach(Runtime.base.add(RVA.WPN_Gun_Damage), {
                onEnter: onDamageEnter,
                onLeave: onDamageLeave
            }));
            Runtime.initialized = true;
            log('info', 'hooks installed: Player.Update @ 0x' + RVA.Player_Update.toString(16) +
                ', WPN_Gun.Damage @ 0x' + RVA.WPN_Gun_Damage.toString(16));
            return true;
        } catch (error) {
            setError('installHooks failed', error);
            cleanupHooks();
            return false;
        }
    }

    function clearAllBots() {
        Runtime.bots = {};
    }

    function restorePending() {
        if (Runtime.pendingRestore) {
            restoreAllScale(Runtime.pendingRestore);
            Runtime.pendingRestore = null;
        }
        Runtime.scaleDepth = 0;
    }

    function resetRuntime(reason) {
        Runtime.generation += 1;
        Runtime.stats.firstLogged = false;
        Runtime.stats.lastResult = reason || 'reset';
    }

    function updateConfig(config) {
        config = config || {};
        if (typeof config.scale !== 'undefined') {
            var value = Number(config.scale);
            if (!isFinite(value)) value = MIN_SCALE;
            if (value < MIN_SCALE) value = MIN_SCALE;
            if (value > MAX_SCALE) value = MAX_SCALE;
            Runtime.config.scale = Math.round(value * 10) / 10;
        }
        // 拖滑块会连续触发 setConfig，这里节流，避免刷屏。
        logOnce('config', 'info', 'config changed: scale=' + Runtime.config.scale.toFixed(1) + 'x', 1000);
        return true;
    }

    function enableFeature() {
        if (!installHooks()) return false;
        Runtime.enabled = true;
        Runtime.scaleDepth = 0;
        Runtime.stats.errorCount = 0;
        Runtime.stats.lastError = "";
        Runtime.stats.localDamage = 0;
        Runtime.stats.progressLogged = false;
        sendStatus(Runtime.feature_id, true);
        log('info', 'enabled, scale=' + Runtime.config.scale.toFixed(1) +
            'x（只在开火判定瞬间放大受击盒，返回即还原）');
        return true;
    }

    function disableFeature() {
        Runtime.enabled = false;
        restorePending();
        clearAllBots();
        sendStatus(Runtime.feature_id, false);
        resetRuntime('disable');
        log('info', 'disabled');
        return true;
    }

    function cleanupFeature() {
        Runtime.enabled = false;
        restorePending();
        clearAllBots();
        cleanupHooks();
        native.ready = false;
        resetRuntime('cleanup');
        log('info', 'cleanup done');
        return true;
    }

    function buildStatus() {
        return {
            feature_id: Runtime.feature_id,
            enabled: Runtime.enabled,
            initialized: Runtime.initialized,
            generation: Runtime.generation,
            hook_hits: Runtime.stats.hookHits,
            damage_calls: Runtime.stats.damageCalls,
            local_damage: Runtime.stats.localDamage,
            scaled_runs: Runtime.stats.scaledRuns,
            scaled_bones: Runtime.stats.scaledBones,
            scaled_colliders: Runtime.stats.scaledColliders,
            aim_assists: Runtime.stats.aimAssists,
            refreshes: Runtime.stats.refreshes,
            bots_cached: countBots(),
            roots_cached: countRoots(),
            colliders_cached: countColliders(),
            sphere_colliders: Runtime.stats.sphereColliders,
            capsule_colliders: Runtime.stats.capsuleColliders,
            box_colliders: Runtime.stats.boxColliders,
            other_colliders: Runtime.stats.otherColliders,
            scale_depth: Runtime.scaleDepth,
            error_count: Runtime.stats.errorCount,
            last_error: Runtime.stats.lastError,
            last_result: Runtime.stats.lastResult,
            scale: Runtime.config.scale
        };
    }

    rpc.exports = {
        enable: function (config) {
            updateConfig(config);
            var ok = enableFeature();
            var status = buildStatus();
            status.ok = !!ok;
            return status;
        },

        disable: function () {
            disableFeature();
            return buildStatus();
        },

        status: function () {
            return buildStatus();
        },

        cleanup: function () {
            cleanupFeature();
            return buildStatus();
        },

        setConfig: function (config) {
            updateConfig(config);
            return buildStatus();
        },

        set_config: function (config) {
            updateConfig(config);
            return buildStatus();
        },

        setconfig: function (config) {
            updateConfig(config);
            return buildStatus();
        }
    };

    log('info', 'script loaded (v3: WPN_Gun.Damage temp-scale)');
})();
