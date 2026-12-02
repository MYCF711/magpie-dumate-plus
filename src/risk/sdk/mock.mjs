// mock.mjs —— 测试用 mock 网络与结构校验工具（src/risk/** 作用域内）。
// 全 mock，不向百度发真实请求。合成 /dr 回执形状与抓包一致（值非真实凭证）。

// 合成 banti/dr 回执：htj.data.t = "<b64>|<b64>|10|<32hex>"（docs §3.2）。所有值均为合成，非抓包真实值。
export function makeDrResponse(overrides = {}) {
  const b64a = 'Q'.repeat(344) + '==';
  const b64b = 'R'.repeat(43) + '=';
  const hex32 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  return JSON.stringify({
    htj: {
      data: { c: 200, et: 0, s: 'c3ludGhldGlj', t: `${b64a}|${b64b}|10|${hex32}`, u: '', ...(overrides.data || {}) },
      id: '00000000-0000-4000-8000-000000000000',
    },
    ymg: { data: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', key_id: '198', sign: '0a1b2c3d' },
    ...overrides,
  });
}

// mock fetchImpl：记录出站；banti/dr 回合成回执；ztbox/sofire 回 200 空。
export function makeMockFetch(opts = {}) {
  const { drResponse = makeDrResponse(), failDr = false, hangDr = false, onCall } = opts;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const rec = { url: u, method: (init && init.method) || 'GET', body: init && init.body != null ? String(init.body) : null, headers: (init && init.headers) || {} };
    calls.push(rec);
    if (onCall) onCall(rec);
    if (u.includes('banti.baidu.com/dr') || u.includes('/dr?')) {
      if (hangDr) return new Promise(() => {});                 // 永不回 → 触发 SDK 超时兜底
      if (failDr) return { status: 500, statusText: 'err', text: async () => 'error' };
      return { status: 200, statusText: 'OK', text: async () => drResponse, headers: {} };
    }
    if (u.includes('sofire.baidu.com')) {
      return { status: 200, text: async () => JSON.stringify({ data: { ts: Date.now(), r: '', d: '' }, id: 'x' }) };
    }
    // ztbox 及其它
    return { status: 200, statusText: 'OK', text: async () => '', headers: {} };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// ci 逆移位（docs §3.1）：用于校验 jt/z/oz 的 base64 解开后结构。
export function decodeCi(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const shift = i % 32;
    if (c >= 41 && c <= 122) {
      let o = c - shift;
      if (o < 41) o += 82;
      out += String.fromCharCode(o);
    } else out += s[i];
  }
  return out;
}

// 正移位（与 SDK ci 同），用于round-trip自检。
export function encodeCi(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const shift = i % 32;
    if (c >= 41 && c <= 122) {
      out += String.fromCharCode(c + shift > 122 ? 40 + c - 122 + shift : c + shift);
    } else out += s[i];
  }
  return out;
}

// 合成设备标识（非抓包真实值；仅用于形状断言）。
export const SYNTHETIC_DEVICE_HEX = '0123456789abcdef'.repeat(4);
export const SYNTHETIC_DEVICE_ID = `1|windows.${SYNTHETIC_DEVICE_HEX}`;
export const DUMATE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36';