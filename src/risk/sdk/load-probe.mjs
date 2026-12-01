// load-probe.mjs —— 开发期探针：加载 SDK + 创建实例 + 调 send/hgzAs/getot，打印结果与出站。
// 全 mock 网络，不向百度发真实请求。用法：node src/risk/sdk/load-probe.mjs
import { loadBantiSdk, createBantiInstance } from '../sdk-loader.mjs';

// 合成 /dr 回执（形状与抓包一致：<b64>|<b64>|10|<32hex>；所有值均为合成，非真实凭证）。
const b64a = 'A'.repeat(344) + '==';
const b64b = 'B'.repeat(43) + '=';
const drResponse = JSON.stringify({
  htj: { data: { c: 200, et: 0, s: 'c3ludGhldGlj', t: `${b64a}|${b64b}|10|a1b2c3d4e5f60718293a4b5c6d7e8f90`, u: '' }, id: '00000000-0000-4000-8000-000000000000' },
  ymg: { data: '00112233445566778899aabbccddeeff', key_id: '198', sign: '0a1b2c3d' },
});

const outbound = [];
const fetchImpl = async (url, init) => {
  outbound.push({ url: String(url), method: init && init.method, bodyLen: init && init.body ? String(init.body).length : 0 });
  return { status: 200, statusText: 'OK', text: async () => drResponse, headers: {} };
};

function p(label, fn, ms = 9000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { console.log(label, '=> TIMEOUT'); resolve(null); }, ms);
    try {
      fn((err, val) => { clearTimeout(t); console.log(label, '=> err:', err && (err.message || err), 'val:', typeof val === 'string' ? val.slice(0, 80) : JSON.stringify(val).slice(0, 200)); resolve(val); });
    } catch (e) { clearTimeout(t); console.log(label, '=> THROW:', e && e.stack ? e.stack.split('\n').slice(0, 10).join('\n') : e); resolve(null); }
  });
}

const loaded = loadBantiSdk({ shimOpts: { fetchImpl, onOutbound: (r) => {} } });
console.log('LOADED OK. Banti keys:', Object.keys(loaded.Banti).join(','), 'VERSION:', loaded.Banti.VERSION);
const { instance, shim } = createBantiInstance(loaded, { reportTimeout: 4000, hgzAsTimeout: 1500, getotTimeout: 1500 });
console.log('INSTANCE created. methods:', ['send','hgzAs','getot','initSend','sendRequest'].map((m) => m + ':' + typeof instance[m]).join(' '));

// 回调约定（实测）：send=(err,response)；hgzAs/getot=(value,error)。
await new Promise((res) => { const t = setTimeout(() => { console.log('hgzAs TIMEOUT'); res(); }, 9000); instance.hgzAs((v, e) => { clearTimeout(t); console.log('hgzAs z =', typeof v === 'string' ? v.slice(0, 70) : v, '| err:', e); res(); }); });
await new Promise((res) => { const t = setTimeout(() => { console.log('getot TIMEOUT'); res(); }, 9000); instance.getot((v, e) => { clearTimeout(t); console.log('getot oz =', typeof v === 'string' ? v.slice(0, 70) : v, '| err:', e); res(); }); });
await new Promise((res) => { const t = setTimeout(() => { console.log('send TIMEOUT'); res(); }, 9000); instance.send({}, (e, r) => { clearTimeout(t); const jt = r && r.htj && r.htj.jt; console.log('send jt =', typeof jt === 'string' ? jt.slice(0, 70) : jt, '| err:', e && (e.message || e)); res(); }); });

console.log('OUTBOUND:', JSON.stringify(outbound, null, 0));
shim.dispose();
console.log('DONE');