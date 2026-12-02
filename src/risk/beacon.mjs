// beacon.mjs —— 风控心跳（有界、宿主调用点触发、绝不 setInterval）。
// 依据 docs/risk-analysis.md §5 与 HOOKS.md 二之二（不自写定时器）/ 四之一（option 实时读）。
// 出站：
//   ztbox  —— GET h2tcbox.baidu.com/ztbox?action=zpblog&v=2.0&appname=dumate&data=<urlencoded JSON>
//             data 结构从抓包样本复刻（cateid 99 / id 20201 / content.ext，docs §5）。
//   banti  —— banti/dr 由官方 SDK 自身发（经 shim XHR→fetchImpl）；本模块通过 sendBanti 回调触发一轮。
//   sofire —— 可选；SDK 初始化时自身发，本模块不手工构造加密载荷（默认跳过）。
// 有界：每账号每小时最多一轮；单次超时 8s；失败静默；option('risk_beacon') 关闭时零出站。
const ZTBOX_BASE = 'https://h2tcbox.baidu.com/ztbox';
const HOUR_MS = 3600000;
const DEFAULT_TIMEOUT_MS = 8000;

// option 实时读：默认开（lead §9.1「beacon 默认开但有界」）；显式 false 才关。
// 兼容两种注入形态：createBeacon 直传 option(key)→boolean|undefined（undefined=默认开），
// 以及 index.mjs 的布尔式 option(key)→true|false（false 即关闭）。
function beaconEnabled(option) {
  if (typeof option !== 'function') return true;
  let v;
  try { v = option('risk_beacon'); } catch { return true; }
  return v !== false;
}

// 复刻抓包 ztbox data 结构（open_app 形态，ext 最小集；device_id 用 deps 传入的完整 deviceId）。
export function buildZtboxData({ deviceId = '', deviceIdHex = '', version = '1.0.100', totalGuessPhysicalGb = 16, ifColdStart = 1, timestamp = Date.now(), value = 'open_app', page = 'main_page', type = 'click' } = {}) {
  return {
    cateid: '99',
    actiondata: {
      id: 20201,
      type: '0',
      timestamp,
      content: {
        page,
        type,
        value,
        source: 'pc',
        from: 'dumate',
        ext: {
          apptype: '12670',
          device_id: deviceId || (deviceIdHex ? `1|windows.${deviceIdHex}` : ''),
          total_guess_physical_gb: totalGuessPhysicalGb,
          if_memory_less_60: totalGuessPhysicalGb < 60 ? 1 : 0,
          if_cold_start: ifColdStart,
        },
      },
    },
  };
}

export function buildZtboxUrl(data) {
  return `${ZTBOX_BASE}?action=zpblog&v=2.0&appname=dumate&data=${encodeURIComponent(JSON.stringify(data))}`;
}

function fetchWithTimeout(fetchImpl, url, init, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ ok: false, reason: 'timeout' }); } }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve()
      .then(() => fetchImpl(url, init))
      .then((res) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: !!(res && (res.status == null || (res.status >= 200 && res.status < 300))), status: res && res.status }); } })
      .catch(() => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, reason: 'error' }); } });
  });
}

export function createBeacon(opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    option,
    accountKey = 'default',
    deviceId = '',
    deviceIdHex = '',
    version = '1.0.100',
    ua,
    sendBanti = null,        // () => Promise，触发官方 SDK 一轮 banti/dr（由 index 提供）
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = HOUR_MS,
    totalGuessPhysicalGb = 16,
    enableSofire = false,
  } = opts;

  // 每账号限速状态（实例级；core 按账号建实例，避免模块级 per-account 状态，AGENTS 坑 16）。
  const lastBeat = new Map();
  let disposed = false;

  function rateLimited(key) {
    const last = lastBeat.get(key) || 0;
    return Date.now() - last < intervalMs;
  }

  // beat(kind)：kind ∈ 'ztbox' | 'banti' | 'all'（默认 'ztbox'）。返回 {sent, reason?}。
  async function beat(kind = 'ztbox') {
    if (disposed) return { sent: false, reason: 'disposed' };
    if (!beaconEnabled(option)) return { sent: false, reason: 'disabled' };   // 关闭 → 零出站
    const key = String(accountKey);
    if (rateLimited(key)) return { sent: false, reason: 'rate-limited' };      // 1h 内第二次 → no-op
    lastBeat.set(key, Date.now());

    const results = {};
    if (kind === 'ztbox' || kind === 'all') {
      const data = buildZtboxData({ deviceId, deviceIdHex, version, totalGuessPhysicalGb });
      const url = buildZtboxUrl(data);
      const headers = { Accept: '*/*' };
      if (ua) headers['User-Agent'] = ua;
      results.ztbox = await fetchWithTimeout(fetchImpl, url, { method: 'GET', headers }, timeoutMs);
    }
    if ((kind === 'banti' || kind === 'all') && typeof sendBanti === 'function') {
      try {
        await Promise.race([
          Promise.resolve(sendBanti()),
          new Promise((r) => { const t = setTimeout(() => r(null), timeoutMs); if (typeof t.unref === 'function') t.unref(); }),
        ]);
        results.banti = { ok: true };
      } catch { results.banti = { ok: false, reason: 'error' }; }   // 失败静默
    }
    // sofire 由 SDK 自身发；此处不手工构造（enableSofire 仅占位，默认跳过）。
    return { sent: true, results };
  }

  function dispose() { disposed = true; lastBeat.clear(); }

  return { beat, dispose, buildZtboxData: (o) => buildZtboxData({ deviceId, deviceIdHex, version, totalGuessPhysicalGb, ...o }) };
}