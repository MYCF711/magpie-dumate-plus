// riskcontext.mjs —— 用官方 banti SDK（原样，vm + shim）产 riskContext。
// 契约：createRiskContext({deviceIdHex, version, ua, fetchImpl}) → { getForSubmit(), dispose() }
// getForSubmit() → { app:"universe", js_env:"h5", jt, z, oz, ver, ua, c }
// 生成链与回调约定见 docs/risk-analysis.md §3：
//   jt = instance.send({}, (err, resp) => resp.htj.jt)   —— 需 banti/dr 活体往返（回执 t 本地封装）
//   z  = instance.hgzAs((value, err) => value)            —— 本地 CODED 兜底（桌面无原生桥）
//   oz = instance.getot((value, err) => value)            —— 本地 CODED 兜底
// 保真优先、可降级：token 全部由官方 SDK 产出，绝不伪造；硬失败抛有信息量错（growth/tasks 侧降级）。
import { loadBantiSdk, createBantiInstance, SAK_MAIN } from './sdk-loader.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36';
const HEX64 = /^[a-f0-9]{64}$/i;

// deviceId 形如 "1|windows.<64hex>"；也接受裸 64hex。
export function deviceHexOf(deviceId) {
  if (typeof deviceId !== 'string') return '';
  const m = deviceId.match(/^\d+\|(?:darwin|windows|linux)\.([a-f0-9]{64})$/i);
  if (m) return m[1].toLowerCase();
  if (HEX64.test(deviceId)) return deviceId.toLowerCase();
  return '';
}

function withTimeout(fn, ms, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      reject(new Error(`riskContext: ${label} timed out after ${ms}ms`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      fn((...args) => {
        if (settled) return; settled = true; clearTimeout(timer);
        resolve(args);
      });
    } catch (e) {
      if (settled) return; settled = true; clearTimeout(timer);
      reject(e);
    }
  });
}

export function createRiskContext(opts = {}) {
  const {
    deviceIdHex = '',
    deviceId = '',
    version = '1.0.100',
    ua = DEFAULT_UA,
    fetchImpl = globalThis.fetch,
    sak = SAK_MAIN,
    submitTimeoutMs = 8000,
    reportTimeoutMs = 6000,
    href = 'file:///app/index.html',
    cookie = '',
    storageSeed = null,
    subid,
  } = opts;

  const c = deviceHexOf(deviceIdHex || deviceId);
  let loaded = null;
  let instance = null;
  let initError = null;
  let disposed = false;

  function ensure() {
    if (disposed) throw new Error('riskContext: provider disposed');
    if (instance) return instance;
    if (initError) throw initError;
    try {
      loaded = loadBantiSdk({
        sak,
        shimOpts: { ua, href, cookie, fetchImpl, storageSeed },
      });
      const created = createBantiInstance(loaded, {
        sak,
        ...(subid != null ? { subid } : {}),
        reportTimeout: reportTimeoutMs,
        hgzAsTimeout: Math.min(2000, submitTimeoutMs),
        getotTimeout: Math.min(2000, submitTimeoutMs),
        sofireMode: 'legacy',
      });
      instance = created.instance;
      return instance;
    } catch (e) {
      initError = new Error(`riskContext: failed to load official banti SDK (sak=${sak}): ${e && e.message ? e.message : e}`);
      initError.cause = e;
      throw initError;
    }
  }

  async function getForSubmit() {
    const inst = ensure();
    // 三路并发，各自有界；整体 submitTimeoutMs 兜底。
    const jtP = withTimeout((cb) => inst.send({}, (err, resp) => cb(err, resp)), submitTimeoutMs, 'jt(banti/dr)')
      .then(([err, resp]) => {
        const jt = resp && resp.htj && resp.htj.jt;
        if (typeof jt === 'string' && jt) return jt;
        // send 成功但无 jt（回执缺 t）→ 视为不可用
        throw new Error(`riskContext: banti/dr returned no jt token${err ? ' (' + (err.message || err) + ')' : ''}`);
      });
    const zP = withTimeout((cb) => inst.hgzAs((value, err) => cb(err, value)), submitTimeoutMs, 'z(hgzAs)')
      .then(([err, value]) => (typeof value === 'string' ? value : ''));
    const ozP = withTimeout((cb) => inst.getot((value, err) => cb(err, value)), submitTimeoutMs, 'oz(getot)')
      .then(([err, value]) => (typeof value === 'string' ? value : ''));

    const [jt, z, oz] = await Promise.all([jtP, zP, ozP]);
    if (typeof jt !== 'string' || !jt) {
      throw new Error('riskContext: jt unavailable (official SDK produced no token)');
    }
    return {
      app: 'universe',
      js_env: 'h5',
      jt,
      z: z || '',
      oz: oz || '',
      ver: String(version).slice(0, 64),
      ua: String(ua).slice(0, 1024),
      ...(c ? { c } : {}),
    };
  }

  function dispose() {
    disposed = true;
    if (loaded && loaded.shim) loaded.shim.dispose();
    instance = null; loaded = null;
  }

  // heartbeat：触发官方 SDK 一轮 banti/dr（beacon 的 banti 路用），有界、失败静默。
  async function heartbeat(timeoutMs = 8000) {
    const inst = ensure();
    try {
      await withTimeout((cb) => inst.send({}, (err, resp) => cb(err, resp)), timeoutMs, 'heartbeat(banti/dr)');
      return true;
    } catch {
      return false;
    }
  }

  return { getForSubmit, heartbeat, dispose, ensure, get deviceHex() { return c; } };
}