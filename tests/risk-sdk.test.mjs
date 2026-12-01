// tests/risk-sdk.test.mjs —— SDK 可加载 + 三 token 形状 + riskContext 结构（全 mock 网络）。
// 形状/前缀/长度分布断言对拍抓包样本（docs §3）；token 含时间/随机量，不要求逐字节相等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBantiSdk, createBantiInstance, SAK_MAIN, SAK_SECOND } from '../src/risk/sdk-loader.mjs';
import { createRiskContext, deviceHexOf } from '../src/risk/riskcontext.mjs';
import { makeMockFetch, makeDrResponse, decodeCi, encodeCi, SYNTHETIC_DEVICE_ID, SYNTHETIC_DEVICE_HEX, DUMATE_UA } from '../src/risk/sdk/mock.mjs';

test('sdk: 两个官方原件均可加载，window.Banti.create 就绪', () => {
  const expectedVersion = { [SAK_MAIN]: '2.16.0.1', [SAK_SECOND]: '2.13.1.1' };
  for (const sak of [SAK_MAIN, SAK_SECOND]) {
    const loaded = loadBantiSdk({ sak, shimOpts: { fetchImpl: makeMockFetch() } });
    assert.equal(typeof loaded.Banti.create, 'function');
    assert.equal(loaded.Banti.VERSION, expectedVersion[sak], `${sak} VERSION`);
    const { instance } = createBantiInstance(loaded, { sak });
    for (const m of ['send', 'hgzAs', 'getot', 'initSend']) assert.equal(typeof instance[m], 'function', `${sak}.${m}`);
    loaded.shim.dispose();
  }
});

test('sdk: ci 移位编码 round-trip 与抓包 jt 前缀对拍', () => {
  // 抓包 jt base64 解开的前缀（结构常量，非凭证）：{"i":"0","tn":… → ci → {"k">"6"4",y"G"@G…
  const plain = '{"i":"0","tn":"1796123890576","tj":"1796123890576","tp":"200","to":"5000","v":"2.16.0.1","j":"x"}';
  const encoded = encodeCi(plain);
  assert.equal(decodeCi(encoded), plain);
  // 抓包 jt 的 base64 头部解出的 ci 串前缀（docs §3.1 实证）
  assert.ok(encoded.startsWith('{"k">"6"4",y"G"@G'), 'ci 前缀应与抓包一致: ' + encoded.slice(0, 20));
});

test('sdk: send 产 jt（31$ 前缀，base64 解开为 {i,tn,tj,tp,to,v,j}）', async () => {
  const fetchImpl = makeMockFetch();
  const loaded = loadBantiSdk({ shimOpts: { fetchImpl } });
  const { instance } = createBantiInstance(loaded, { reportTimeout: 3000 });
  const resp = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('send timeout')), 8000);
    instance.send({}, (err, r) => { clearTimeout(t); err ? reject(err) : resolve(r); });
  });
  const jt = resp && resp.htj && resp.htj.jt;
  assert.equal(typeof jt, 'string');
  assert.ok(jt.startsWith('31$'), 'jt 应以 31$ 开头: ' + jt.slice(0, 12));
  const b64 = jt.slice(3);
  const json = decodeCi(Buffer.from(b64, 'base64').toString('latin1'));
  const obj = JSON.parse(json);
  for (const k of ['i', 'tn', 'tj', 'tp', 'to', 'v', 'j']) assert.ok(k in obj, 'jt JSON 应含字段 ' + k);
  assert.equal(obj.v, '2.16.0.1');
  assert.equal(obj.i, '0');
  assert.ok(obj.j.includes('|10|'), 'jt.j 应含服务端回执 t 的 |10| 段');
  assert.ok(fetchImpl.calls.some((r) => r.url.includes('/dr?')), '应触发 banti/dr 出站');
  loaded.shim.dispose();
});

test('sdk: hgzAs 产 z（31$CODED--v30），getot 产 oz（31$CODED--v31）', async () => {
  const loaded = loadBantiSdk({ shimOpts: { fetchImpl: makeMockFetch() } });
  const { instance } = createBantiInstance(loaded, { hgzAsTimeout: 1500, getotTimeout: 1500 });
  const z = await new Promise((res) => { const t = setTimeout(() => res(''), 6000); instance.hgzAs((v) => { clearTimeout(t); res(v); }); });
  const oz = await new Promise((res) => { const t = setTimeout(() => res(''), 6000); instance.getot((v) => { clearTimeout(t); res(v); }); });
  assert.ok(z.startsWith('31$CODED--v30'), 'z 前缀: ' + z.slice(0, 16));
  assert.ok(oz.startsWith('31$CODED--v31'), 'oz 前缀: ' + oz.slice(0, 16));
  // base64 解开 = <会话hex>|<13位ms>|2.16.0.1|<href50>|<code>（docs §3.3）
  const zBody = decodeCi(Buffer.from(z.slice('31$CODED--v30'.length), 'base64').toString('latin1'));
  const fields = zBody.split('|');
  assert.equal(fields.length, 5, 'z 应为 5 段: ' + zBody);
  assert.equal(fields[2], '2.16.0.1');
  assert.ok(/^\d{13}$/.test(fields[1]), 'z 第2段应为13位ms时间戳: ' + fields[1]);
  loaded.shim.dispose();
});

test('riskcontext: getForSubmit 形状与抓包样本同形（字段齐全/前缀/c 一致）', async () => {
  const fetchImpl = makeMockFetch();
  const rc = createRiskContext({ deviceId: SYNTHETIC_DEVICE_ID, version: '1.0.100', ua: DUMATE_UA, fetchImpl, submitTimeoutMs: 8000, reportTimeoutMs: 3000 });
  const r = await rc.getForSubmit();
  assert.equal(r.app, 'universe');
  assert.equal(r.js_env, 'h5');
  assert.equal(r.ver, '1.0.100');
  assert.equal(r.ua, DUMATE_UA);
  assert.equal(r.c, SYNTHETIC_DEVICE_HEX);
  assert.ok(/^[a-f0-9]{64}$/.test(r.c), 'c 应为 64hex');
  assert.ok(r.jt.startsWith('31$'), 'jt 前缀');
  assert.ok(r.z.startsWith('31$CODED--v30'), 'z 前缀');
  assert.ok(r.oz.startsWith('31$CODED--v31'), 'oz 前缀');
  // 长度分布对拍抓包（jt ~1100、z/oz ~120；含时间/随机量，给宽松区间）
  assert.ok(r.jt.length > 200 && r.jt.length <= 2048, 'jt 长度分布: ' + r.jt.length);
  assert.ok(r.z.length > 60 && r.z.length <= 1024, 'z 长度分布: ' + r.z.length);
  assert.ok(r.oz.length > 60 && r.oz.length <= 1024, 'oz 长度分布: ' + r.oz.length);
  // 字段集与抓包 body.riskContext 一致（app/js_env/jt/z/oz/ver/ua/c）
  assert.deepEqual(Object.keys(r).sort(), ['app', 'c', 'js_env', 'jt', 'oz', 'ua', 'ver', 'z']);
  rc.dispose();
});

test('riskcontext: deviceHexOf 解析 1|windows.<64hex> 与裸 hex', () => {
  assert.equal(deviceHexOf(SYNTHETIC_DEVICE_ID), SYNTHETIC_DEVICE_HEX);
  assert.equal(deviceHexOf(SYNTHETIC_DEVICE_HEX), SYNTHETIC_DEVICE_HEX);
  assert.equal(deviceHexOf('1|darwin.' + 'ab'.repeat(32)), 'ab'.repeat(32));
  assert.equal(deviceHexOf('garbage'), '');
  assert.equal(deviceHexOf(''), '');
  assert.equal(deviceHexOf(null), '');
});

test('riskcontext: c 缺省时省略（deviceId 非法），但 jt/z/oz 仍产出', async () => {
  const rc = createRiskContext({ deviceId: '', fetchImpl: makeMockFetch(), reportTimeoutMs: 3000 });
  const r = await rc.getForSubmit();
  assert.equal(r.c, undefined);
  assert.ok(r.jt.startsWith('31$'));
  rc.dispose();
});

test('riskcontext: SDK 硬失败抛有信息量错（不伪造 token）', async () => {
  // 指向不存在的 sak → 加载失败 → getForSubmit 抛错
  const rc = createRiskContext({ deviceId: SYNTHETIC_DEVICE_ID, fetchImpl: makeMockFetch(), sak: 'deadbeef00' });
  await assert.rejects(() => rc.getForSubmit(), /failed to load official banti SDK|ENOENT|no such file/i);
  rc.dispose();
});

test('riskcontext: banti/dr 失败时 jt 走 SDK 兜底（仍非伪造），getForSubmit 不静默吞错', async () => {
  // failDr → send 的 So 超时/错误兜底 Ze 产 jt（33$CODED 或 31$ 缓存兜底）；仍是官方 SDK 产物。
  const fetchImpl = makeMockFetch({ failDr: true });
  const rc = createRiskContext({ deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, reportTimeoutMs: 800, submitTimeoutMs: 6000 });
  const r = await rc.getForSubmit();
  assert.ok(typeof r.jt === 'string' && r.jt.length > 0, '兜底 jt 应非空');
  assert.ok(r.jt.startsWith('31$') || r.jt.startsWith('33$'), '兜底 jt 前缀: ' + r.jt.slice(0, 8));
  rc.dispose();
});