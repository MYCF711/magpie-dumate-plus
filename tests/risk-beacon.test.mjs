// tests/risk-beacon.test.mjs —— beacon 有界 / option 关闭零出站 / ztbox 结构 / index 契约。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBeacon, buildZtboxData, buildZtboxUrl } from '../src/risk/beacon.mjs';
import { createRiskProvider } from '../src/risk/index.mjs';
import { makeMockFetch, SYNTHETIC_DEVICE_ID, SYNTHETIC_DEVICE_HEX, DUMATE_UA } from '../src/risk/sdk/mock.mjs';

test('beacon: ztbox data 结构复刻抓包样本', () => {
  const data = buildZtboxData({ deviceId: SYNTHETIC_DEVICE_ID, version: '1.0.100', totalGuessPhysicalGb: 48, timestamp: 1796123648142 });
  assert.equal(data.cateid, '99');
  assert.equal(data.actiondata.id, 20201);
  assert.equal(data.actiondata.type, '0');
  assert.equal(data.actiondata.timestamp, 1796123648142);
  const content = data.actiondata.content;
  assert.equal(content.page, 'main_page');
  assert.equal(content.type, 'click');
  assert.equal(content.value, 'open_app');
  assert.equal(content.source, 'pc');
  assert.equal(content.from, 'dumate');
  assert.equal(content.ext.apptype, '12670');
  assert.equal(content.ext.device_id, SYNTHETIC_DEVICE_ID);
  assert.equal(content.ext.total_guess_physical_gb, 48);
  assert.equal(content.ext.if_memory_less_60, 1);
  assert.equal(content.ext.if_cold_start, 1);
  const url = buildZtboxUrl(data);
  assert.ok(url.startsWith('https://h2tcbox.baidu.com/ztbox?action=zpblog&v=2.0&appname=dumate&data='));
  const decoded = JSON.parse(decodeURIComponent(new URL(url).searchParams.get('data')));
  assert.deepEqual(decoded, data);
});

test('beacon: option 关闭时零出站', async () => {
  const fetchImpl = makeMockFetch();
  const b = createBeacon({ fetchImpl, option: () => false, accountKey: 'acct-off', deviceId: SYNTHETIC_DEVICE_ID });
  const r = await b.beat('ztbox');
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(fetchImpl.calls.length, 0, '关闭时不得有任何出站');
  b.dispose();
});

test('beacon: option 开启时发 ztbox（GET，data 含 device_id）', async () => {
  const fetchImpl = makeMockFetch();
  const b = createBeacon({ fetchImpl, option: () => true, accountKey: 'acct-on', deviceId: SYNTHETIC_DEVICE_ID, ua: DUMATE_UA });
  const r = await b.beat('ztbox');
  assert.equal(r.sent, true);
  const zt = fetchImpl.calls.find((c) => c.url.includes('h2tcbox.baidu.com/ztbox'));
  assert.ok(zt, '应有 ztbox 出站');
  assert.equal(zt.method, 'GET');
  assert.ok(zt.url.includes('appname=dumate'));
  assert.ok(decodeURIComponent(zt.url).includes(SYNTHETIC_DEVICE_ID));
  b.dispose();
});

test('beacon: 有界——同账号 1h 内第二次 no-op', async () => {
  const fetchImpl = makeMockFetch();
  const b = createBeacon({ fetchImpl, option: () => true, accountKey: 'acct-bound', deviceId: SYNTHETIC_DEVICE_ID });
  const r1 = await b.beat('ztbox');
  assert.equal(r1.sent, true);
  const n1 = fetchImpl.calls.length;
  const r2 = await b.beat('ztbox');
  assert.equal(r2.sent, false);
  assert.equal(r2.reason, 'rate-limited');
  assert.equal(fetchImpl.calls.length, n1, '第二次不得新增出站');
  const r3 = await b.beat('all');
  assert.equal(r3.sent, false, '1h 内任何 kind 都 no-op');
  b.dispose();
});

test('beacon: 不同账号互不限速', async () => {
  const fetchImpl = makeMockFetch();
  const b1 = createBeacon({ fetchImpl, option: () => true, accountKey: 'A', deviceId: SYNTHETIC_DEVICE_ID });
  const b2 = createBeacon({ fetchImpl, option: () => true, accountKey: 'B', deviceId: SYNTHETIC_DEVICE_ID });
  assert.equal((await b1.beat()).sent, true);
  assert.equal((await b2.beat()).sent, true);
  b1.dispose(); b2.dispose();
});

test('beacon: 超过 1h 后可再发（intervalMs 缩短模拟）', async () => {
  const fetchImpl = makeMockFetch();
  const b = createBeacon({ fetchImpl, option: () => true, accountKey: 'acct-window', deviceId: SYNTHETIC_DEVICE_ID, intervalMs: 30 });
  assert.equal((await b.beat()).sent, true);
  assert.equal((await b.beat()).sent, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await b.beat()).sent, true, '窗口过后应可再发');
  b.dispose();
});

test('beacon: 失败静默（fetch 抛错不冒泡）', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  fetchImpl.calls = [];
  const b = createBeacon({ fetchImpl, option: () => true, accountKey: 'acct-fail', deviceId: SYNTHETIC_DEVICE_ID });
  const r = await b.beat('ztbox');
  assert.equal(r.sent, true);
  assert.equal(r.results.ztbox.ok, false);
  b.dispose();
});

test('beacon: 默认开（option 未提供时仍发，lead §9.1）', async () => {
  const fetchImpl = makeMockFetch();
  const b = createBeacon({ fetchImpl, accountKey: 'acct-default', deviceId: SYNTHETIC_DEVICE_ID });
  assert.equal((await b.beat()).sent, true);
  b.dispose();
});

test('index: createRiskProvider 契约（getForSubmit + beacon + dispose）', async () => {
  const fetchImpl = makeMockFetch();
  const provider = createRiskProvider({ deviceId: SYNTHETIC_DEVICE_ID, version: '1.0.100', ua: DUMATE_UA, fetchImpl, option: () => true });
  assert.equal(typeof provider.getForSubmit, 'function');
  assert.equal(typeof provider.beacon, 'function');
  assert.equal(typeof provider.dispose, 'function');
  assert.equal(provider.deviceHex, SYNTHETIC_DEVICE_HEX);
  const r = await provider.getForSubmit();
  assert.equal(r.app, 'universe');
  assert.equal(r.c, SYNTHETIC_DEVICE_HEX);
  assert.ok(r.jt.startsWith('31$'));
  await provider.beacon('ztbox');
  assert.ok(fetchImpl.calls.some((c) => c.url.includes('ztbox')));
  provider.dispose();
});

test('index: option 关闭 → beacon 零出站，但 getForSubmit 仍可用', async () => {
  const fetchImpl = makeMockFetch();
  const provider = createRiskProvider({ deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, option: () => false });
  await provider.beacon('all');
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('ztbox')).length, 0, '关闭时 ztbox 零出站');
  const r = await provider.getForSubmit();   // getForSubmit 不受 risk_beacon 开关影响
  assert.ok(r.jt.startsWith('31$'));
  provider.dispose();
});

test('index: beacon banti 路触发 SDK /dr（经 fetchImpl）', async () => {
  const fetchImpl = makeMockFetch();
  const provider = createRiskProvider({ deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, option: () => true, accountKey: 'acct-banti' });
  await provider.beacon('banti');
  assert.ok(fetchImpl.calls.some((c) => c.url.includes('/dr?')), 'banti 路应触发 /dr');
  provider.dispose();
});