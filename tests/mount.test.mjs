// tests/mount.test.mjs —— 入口 / 九钩装配契约（DuMate）
//
// usage/checkin/risk 由并行子代理创建，文件可能暂缺（或是脚手架旧版没有对应导出）。
// mock.module 无法 mock「解析不到的文件」，所以用 node:module 的 register() 注入
// resolve 钩子，把三个 specifier 重定向到 data: URL 桩（无需实验旗标）。
// 跑法：node --test --test-isolation=none tests/mount.test.mjs
//
// 全部离线：不调 callback（会打网络）、不启动浏览器；只锁装配形状与 deps 契约。

import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { readFileSync } from "node:fs"

// ── 桩：并行子代理模块（契约形状）────────────────────────────────────
// data: 模块在主线程求值，globalThis 与测试共享。
const usageStub = `export function createUsage(deps){ (globalThis.__dumateMountStubs ??= {deps:[]}).deps.push({from:"usage",deps}); return async ()=>({plan:"stub",windows:[],signIn:"kept"}); }`
const checkinStub = `export function createCheckin(deps){ (globalThis.__dumateMountStubs ??= {deps:[]}).deps.push({from:"checkin",deps}); return async ()=>({outcome:"inactive"}); }`
const riskStub = `export function createRiskProvider(opts){ (globalThis.__dumateMountStubs ??= {deps:[]}).riskOpts = opts; return { getForSubmit: async()=>({}), beacon: async()=>{}, _opts: opts }; }`
const hookSource = `
const STUBS = {
  "./src/usage.mjs": ${JSON.stringify(`data:text/javascript,${encodeURIComponent(usageStub)}`)},
  "./src/checkin.mjs": ${JSON.stringify(`data:text/javascript,${encodeURIComponent(checkinStub)}`)},
  "./src/risk/index.mjs": ${JSON.stringify(`data:text/javascript,${encodeURIComponent(riskStub)}`)},
};
export async function resolve(specifier, context, nextResolve) {
  if (STUBS[specifier]) return { url: STUBS[specifier], shortCircuit: true };
  return nextResolve(specifier, context);
}
`
register(`data:text/javascript,${encodeURIComponent(hookSource)}`)

const entry = await import("../index.mjs")
const { DumateAuthPlugin, _internal } = entry
const stubDeps = () => globalThis.__dumateMountStubs?.deps ?? []

test("入口只导出一个函数（插件工厂）+ _internal 对象", () => {
  const functions = Object.entries(entry).filter(([, v]) => typeof v === "function").map(([k]) => k)
  assert.deepEqual(functions, ["DumateAuthPlugin"])
  assert.equal(typeof _internal, "object")
  assert.equal(_internal.PROVIDER, "dumate")
  assert.equal(typeof _internal.staticModels, "function")
})

test("九钩齐全 + 数据字段（icon/maxConcurrency/options）", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  assert.equal(typeof plugin.config, "function")
  assert.ok(plugin.auth && typeof plugin.auth === "object")
  assert.equal(plugin.auth.provider, "dumate")
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.ok(Array.isArray(plugin.auth.methods) && plugin.auth.methods.length === 3)
  for (const m of plugin.auth.methods) assert.equal(typeof m.authorize, "function")
  assert.equal(typeof plugin.provider.models, "function")
  assert.equal(plugin.provider.id, "dumate")
  assert.equal(typeof plugin["chat.headers"], "function")
  assert.ok(plugin.auth.icon?.startsWith("data:image/"))
  assert.ok(Number.isInteger(plugin.auth.maxConcurrency) && plugin.auth.maxConcurrency >= 1)
  // 10 个：auto_tasks / risk_beacon / evidence_log / auto_draw / invite_mode /
  //        cross_invite / show_all_models / device_mode / upstream_guard / request_serial
  assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 10)
  // 诊断开关必须在：默认关（零代价），且 key 稳定（用户可 `magpie settings` 直接改）
  const ev = plugin.auth.options.find((o) => o.key === "evidence_log")
  assert.ok(ev, "evidence_log 选项必须在")
  assert.equal(ev.default, false, "诊断日志默认必须关闭")
})

test("config.models 非空（铁律 1）：modalities + 五个 input 布尔显式", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)
  const p = cfg.provider?.dumate
  assert.equal(p.name, "百度搭子 DuMate")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.equal(p.api, "https://dumate-svc.baidu.com/gateway/apis/v1")
  const models = p.models
  assert.ok(models && Object.keys(models).length > 0)
  assert.equal(models["model-text"], undefined, "model-text 默认隐藏（用户裁定）")
  assert.ok(models["deepseek-v41-flash"])
  assert.equal(models["dm-auto-model/text.L0"], undefined, "自动路由默认不可见（用户裁定）")
  for (const [id, m] of Object.entries(models)) {
    assert.deepEqual(m.modalities.input, ["text"], id)
    assert.deepEqual(m.modalities.output, ["text"], id)
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.input[key], "boolean", `${id}.${key}`)
    }
    assert.ok(m.limit.context >= 200_000, `${id} 静态兜底只列默认可见主力（>200K）`)
    assert.ok(m.limit.output > 0)
  }
})

test("options：七开关默认值 / 不设 top（规避宿主 top 区叠格）/ 文案长度", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const byKey = Object.fromEntries(plugin.auth.options.map((o) => [o.key, o]))
  assert.equal(byKey.auto_tasks.default, true)
  assert.equal(byKey.risk_beacon.default, true)
  assert.equal(byKey.auto_draw.default, true)
  assert.equal(byKey.invite_mode.default, false)
  assert.equal(byKey.cross_invite.default, false, "同号互邀默认关（条款风险）")
  assert.equal(byKey.show_all_models.default, false)
  assert.equal(byKey.device_mode.default, false, "默认 virtual（关=每账号独立虚拟设备）")
  assert.equal(byKey.upstream_guard.default, false, "挂起保护 opt-in：默认关 = 不加超时、不包流")
  assert.equal(byKey.request_serial.default, false, "同账号同模型串行 opt-in：默认关 = 不排队、不包流")
  assert.match(byKey.cross_invite.description, /封号/, "互邀描述必须写明条款风险")
  assert.match(byKey.cross_invite.label, /互邀/)
  for (const o of plugin.auth.options) {
    assert.equal(o.placement, undefined, "不设 placement，落常规选项区（宿主 top 区有叠格 bug）")
    assert.ok(o.label.length > 0 && o.label.length <= 60)
    assert.ok(o.description.length > 0 && o.description.length <= 300)
  }
})

test("loader：未登录 {}；已登录四字段 baseURL/apiKey/headers/fetch", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {})
  const auth = {
    access: "cookie:bce-sessionid=FAKE",
    metadata: { kind: "cookie", bceAccountId: "acct-1", source: "manual" },
  }
  const loader = await plugin.auth.loader(async () => auth)
  assert.equal(loader.baseURL, "https://dumate-svc.baidu.com/gateway/apis/v1")
  assert.equal(loader.apiKey, "dumate")
  assert.deepEqual(loader.headers, {})
  assert.equal(typeof loader.fetch, "function")
})

test("usage/checkin 委托 createUsage/createCheckin，deps 契约齐全", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const usage = await plugin.auth.usage(async () => undefined, { id: "dumate" })
  assert.equal(usage.plan, "stub")
  const checkin = await plugin.auth.checkin(async () => undefined, { id: "dumate" })
  assert.equal(checkin.outcome, "inactive")
  const recent = stubDeps().slice(-2)
  assert.deepEqual(recent.map((d) => d.from).sort(), ["checkin", "usage"])
  for (const { deps } of recent) {
    assert.equal(typeof deps.consoleApiFor, "function")
    assert.equal(typeof deps.credsOf, "function")
    assert.equal(typeof deps.option, "function")
    assert.ok(deps.riskProvider && typeof deps.riskProvider.getForSubmit === "function")
    assert.ok(deps.tokenManager && typeof deps.tokenManager.getBearer === "function")
    assert.equal(typeof deps.deviceId, "string")
    const api = deps.consoleApiFor({ cookieHeader: "bce-sessionid=FAKE", csrftoken: "c" })
    assert.equal(typeof api.get, "function")
    assert.equal(typeof api.post, "function")
  }
})

test("option(key) 使用点实时读 ctx.magpie.option（不缓存构造值）", async () => {
  let flag = false
  const ctx = { magpie: { option: (provider, key) => (provider === "dumate" && key === "auto_tasks" ? flag : undefined) } }
  const plugin = await DumateAuthPlugin(ctx)
  await plugin.auth.usage(async () => undefined, {})
  const deps = stubDeps()[stubDeps().length - 1].deps
  assert.equal(deps.option("auto_tasks"), false)
  flag = true
  assert.equal(deps.option("auto_tasks"), true, "拨动后必须立即生效，不重跑工厂")
})

test("riskProvider 注入 option 与 deviceIdFor（黑盒 M2：开关实时读，账号级设备）", async () => {
  let beaconFlag = false
  const ctx = { magpie: { option: (p, k) => (p === "dumate" && k === "risk_beacon" ? beaconFlag : undefined) } }
  const plugin = await DumateAuthPlugin(ctx)
  assert.ok(plugin)
  const opts = globalThis.__dumateMountStubs?.riskOpts
  assert.ok(opts, "createRiskProvider 应被调用")
  assert.equal(typeof opts.option, "function", "option 必须注入（否则关闭开关拦不住心跳）")
  assert.equal(opts.option("risk_beacon"), false)
  beaconFlag = true
  assert.equal(opts.option("risk_beacon"), true, "拨动后立即生效")
  assert.equal(typeof opts.deviceIdFor, "function", "账号级设备解析必须注入")
})

test("authorize 立即返回（铁律 2）：桌面 B 形态 / 浏览器 opened / 手动 code", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const [desktop, browser, manual] = plugin.auth.methods
  const d = await desktop.authorize({})
  assert.equal(d.opened, true)
  assert.equal(d.method, "auto")
  assert.equal(typeof d.callback, "function")
  const b = await browser.authorize()
  assert.equal(b.opened, true)
  assert.match(b.label ?? browser.label, /登录\/注册/)
  assert.match(b.instructions, /注册/)
  assert.ok(b.url.startsWith("https://login.bce.baidu.com/"))
  const m = await manual.authorize({})
  assert.equal(m.method, "code")
  assert.ok(Array.isArray(manual.prompts) && manual.prompts.length > 0)
})

test("refresh：非 desktop 源不动；desktop 源无匹配不串号（离线）", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  assert.equal(await plugin.auth.refresh({ access: "cookie:x", metadata: { source: "manual" } }), undefined)
  assert.equal(
    await plugin.auth.refresh({ access: "cookie:x", uid: "no-such-uid-000", metadata: { source: "desktop", bceAccountId: "no-such-uid-000", profileId: "no-such-profile" } }),
    undefined,
  )
})

test("provider.models：未登录回静态兜底（不打网络）", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const models = await plugin.provider.models({}, {})
  assert.ok(Object.keys(models).length > 0)
  assert.ok(models["deepseek-v41-flash"])
})

test("chat.headers：本 provider 会话头；其他 provider 不动", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const out = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "dumate" }, sessionID: "ses_abc" }, out)
  assert.equal(out.headers["x-dumate-session-id"], "ses_abc")
  const other = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "other" }, sessionID: "ses_abc" }, other)
  assert.deepEqual(other.headers, {})
})

test("图标两处一致：auth.icon === package.json magpie.icon", async () => {
  const plugin = await DumateAuthPlugin({ client: {} })
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(plugin.auth.icon, pkg.magpie.icon)
  assert.ok(plugin.auth.icon.length <= 1024 * 1024)
  assert.equal(pkg.magpie.name, "百度搭子 DuMate")
  assert.ok(Buffer.byteLength(pkg.magpie.name, "utf8") <= 80)
  assert.equal(pkg.name, "magpie-dumate-plus")
  assert.ok(pkg.files.includes("vendor"))
})