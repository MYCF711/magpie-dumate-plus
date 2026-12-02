// src/risk/index.mjs —— 反风控模块固定契约（core 子代理按此 import）。
//
//   export function createRiskProvider({ deviceId, version, ua, fetchImpl = fetch, option, deviceIdFor })
//     → { getForSubmit(creds?): Promise<riskContext>, beacon(kind, creds?): Promise<void>, dispose() }
//
// deviceId 形如 "1|windows.<64hex>"；version="1.0.100"；ua=DuMate UA。
// deviceIdFor(creds)→设备 id（index 注入，账号级虚拟设备）：给了就按账号建实例（缓存按 deviceId）；
//   getForSubmit/beacon 传 creds 时用该账号设备，不传时用工厂期 deviceId（向后兼容）。
// getForSubmit() → { app:"universe", js_env:"h5", jt, z, oz, ver, ua, c }（c=64hex）。
//   jt/z/oz 全部由官方 banti SDK 原样产出（vm + shim，docs/risk-analysis.md）；硬失败抛有信息量错，
//   tasks/growth 侧据此降级。绝不伪造 token。
// beacon(kind)：风控心跳，有界（每账号每小时一轮、单次 8s、失败静默），宿主调用点触发，绝不 setInterval。
//   开关 risk_beacon 经 option 实时读（HOOKS 四之一）；关闭时零出站。
import { createRiskContext, deviceHexOf } from './riskcontext.mjs';
import { createBeacon } from './beacon.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36';

export function createRiskProvider(deps = {}) {
  const {
    deviceId = '',
    version = '1.0.100',
    ua = DEFAULT_UA,
    fetchImpl = globalThis.fetch,
    option,
    accountKey,
    submitTimeoutMs = 8000,
    beaconTimeoutMs = 8000,
    totalGuessPhysicalGb = 16,
  } = deps;

  const deviceIdHex = deviceHexOf(deviceId);
  const key = accountKey || deviceId || deviceIdHex || 'default';

  const risk = createRiskContext({
    deviceId,
    deviceIdHex,
    version,
    ua,
    fetchImpl,
    submitTimeoutMs,
  });

  // 账号级虚拟设备（index 注入 deviceIdFor）：按账号建 riskContext/beacon 实例，
  // 缓存按 deviceId（实例级 Map，非模块级，AGENTS 坑 16）；未注入时用工厂期设备。
  const perDevice = new Map();
  function partsFor(devId) {
    const id = String(devId || deviceId || '');
    let parts = perDevice.get(id);
    if (!parts) {
      const hex = deviceHexOf(id);
      const ctx = id === String(deviceId || '')
        ? risk
        : createRiskContext({ deviceId: id, deviceIdHex: hex, version, ua, fetchImpl, submitTimeoutMs });
      const beacon = createBeacon({
        fetchImpl,
        option,
        accountKey: accountKey || id || hex || 'default',
        deviceId: id,
        deviceIdHex: hex,
        version,
        ua,
        timeoutMs: beaconTimeoutMs,
        totalGuessPhysicalGb,
        sendBanti: () => ctx.heartbeat(beaconTimeoutMs),
      });
      parts = { ctx, beacon, hex };
      perDevice.set(id, parts);
    }
    return parts;
  }

  async function resolveDeviceId(creds) {
    if (typeof deps.deviceIdFor === 'function') {
      try { return String((await deps.deviceIdFor(creds)) || '') || deviceId; } catch { return deviceId; }
    }
    return deviceId;
  }

  const beaconImpl = createBeacon({
    fetchImpl,
    option,
    accountKey: key,
    deviceId,
    deviceIdHex,
    version,
    ua,
    timeoutMs: beaconTimeoutMs,
    totalGuessPhysicalGb,
    sendBanti: () => risk.heartbeat(beaconTimeoutMs),
  });

  async function getForSubmit(creds) {
    if (typeof deps.deviceIdFor === 'function' && creds) {
      const parts = partsFor(await resolveDeviceId(creds));
      return parts.ctx.getForSubmit();
    }
    return risk.getForSubmit();
  }

  async function beacon(kind = 'ztbox', creds) {
    if (typeof deps.deviceIdFor === 'function' && creds) {
      const parts = partsFor(await resolveDeviceId(creds));
      await parts.beacon.beat(kind);
      return;
    }
    await beaconImpl.beat(kind);
  }

  function dispose() {
    beaconImpl.dispose();
    risk.dispose();
    for (const parts of perDevice.values()) {
      parts.beacon.dispose();
      if (parts.ctx !== risk) parts.ctx.dispose();
    }
    perDevice.clear();
  }

  return { getForSubmit, beacon, dispose, deviceHex: deviceIdHex };
}

export { deviceHexOf } from './riskcontext.mjs';
export { buildZtboxData, buildZtboxUrl } from './beacon.mjs';