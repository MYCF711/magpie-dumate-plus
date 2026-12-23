// tests/rate-limit-cooldown.test.mjs —— 429 冷却时长必须透传给宿主
//
// 事故（2026-12-06 现场）：GUI 路由页显示「被限流 · 排在最后」，但冷却只有 14 秒 /
// 30 几秒，到点立刻再撞，反复循环。
//
// 根因有两条，都实测过：
//   ① 上游 429 用的是**自定义头** `guard-retry-after-ms: 1215768`（约 20.3 分钟），
//      **没有标准 `retry-after`** —— 只读标准头的实现永远拿不到真实冷却时长；
//   ② `retryAfter()` 写好了却**从未被调用**，`rewriteRefusal` 改写 429 时不带任何
//      `retry-after` 头，宿主只能用默认短冷却。
//
// 判据（对照 magpie-tianxi-free 的成熟写法）：`mapped === 429` 时必须
// `headers.set("retry-after", ...)`，值是上游要求的秒数。

import test from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

import { retryAfter } from "../src/http.mjs"
import { rewriteRefusal, classifyRefusal, nameModelOn429, mentionsModelToken } from "../src/status.mjs"

/** 真实抓到的上游 429 响应形状（2026-12-06）。 */
const REAL_429_BODY = JSON.stringify({
  error: {
    code: "user_rate_limit_exceeded",
    message: "user_rate_limit_exceeded. 用户级限流",
    type: "rate_limit_exceeded",
  },
  gd_id: "gd-p06rt7b9o9",
})

const real429 = (extraHeaders = {}) =>
  new Response(REAL_429_BODY, {
    status: 429,
    headers: { "content-type": "application/json", ...extraHeaders },
  })

// ── ① 自定义头是主路径 ──────────────────────────────────────────────

test("retryAfter 认上游自定义头 guard-retry-after-ms（百度搭子实际用的）", () => {
  const ms = retryAfter(real429({ "guard-retry-after-ms": "1215768" }))
  assert.equal(ms, 1_215_768, `应原样得到 1215768ms，实际 ${ms}`)
})

test("只认标准头会拿到兜底的 5 秒 —— 这正是修复前的问题", () => {
  assert.equal(retryAfter(real429()), 5000, "没有 guard 头时退回默认退避（说明必须读自定义头）")
})

test("自定义头优先于标准 retry-after", () => {
  const res = real429({ "guard-retry-after-ms": "600000", "retry-after": "5" })
  assert.equal(retryAfter(res), 600_000, "毫秒头应当赢")
})

// ── ② 钳制 ──────────────────────────────────────────────────────────

test("cla 上限 30 分钟：不会因为上游给荒谬值把账号钉死", () => {
  assert.equal(retryAfter(real429({ "guard-retry-after-ms": "999999999" })), 30 * 60_000)
})

test("下限 1 秒：不会立即重试", () => {
  assert.equal(retryAfter(real429({ "guard-retry-after-ms": "0" })), 1000)
})

// ── ③ rewriteRefusal 必须把等待时长带出去（核心回归） ─────────────────

test("429 响应必须带 retry-after 头（宿主靠它排冷却）", async () => {
  const out = await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" }))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "1216", "20.3 分钟应换算成 1216 秒")
})

test("上游 400 + 限流文案 → 改判 429 时同样要带 retry-after", async () => {
  const out = await rewriteRefusal(
    new Response(REAL_429_BODY, {
      status: 400,
      headers: { "guard-retry-after-ms": "1215768" },
    }),
  )
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "1216")
})

test("非限流错误不许带 retry-after（避免误伤其它错误的退避语义）", async () => {
  const other = JSON.stringify({ error: { message: "some unrelated business error" } })
  const out = await rewriteRefusal(
    new Response(other, { status: 400, headers: { "guard-retry-after-ms": "1215768" } }),
  )
  assert.equal(classifyRefusal(400, other), 0, "这条文案不该被分类")
  assert.equal(out.headers.get("retry-after"), null, "非限流不该带冷却头")
})

test("没有 guard 头时仍按标准头写回（兼容其它上游）", async () => {
  const out = await rewriteRefusal(real429({ "retry-after": "45" }))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "45")
})

test("429 改写后错误原文必须保留（R7）", async () => {
  const out = await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" }))
  const text = await out.text()
  assert.match(text, /user_rate_limit_exceeded/, "上游原文不许丢")
})

test("429 改写后带 x-magpie-vendor-status 保留原始状态码", async () => {
  const out = await rewriteRefusal(
    new Response(REAL_429_BODY, { status: 400, headers: { "guard-retry-after-ms": "60000" } }),
  )
  assert.equal(out.headers.get("x-magpie-vendor-status"), "400")
})

// ── ④ 调用链：429 必须真的走到 rewriteRefusal（否则前三节全白搭） ──────
//
// 2026-12-06 踩过：status.mjs 里逻辑写对了、单测也过了，但 chat.mjs 的
// finalizeUpstream 只放行 400/422/5xx，**429 直接跳过** —— 端到端实测
// retry-after 依然是 (无)。所以必须从源码层面锁住这个入口。

test("chat.mjs 的 finalizeUpstream 必须把 429 也送进 rewriteRefusal", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const src = readFileSync(root + "src/chat.mjs", "utf8")
  assert.match(
    src,
    /r\.status === 429\)\s*return\s+nameModelOn429\(await rewriteRefusal\(r\)/,
    "finalizeUpstream 里缺 429 分支 —— 上游冷却时长传不出去",
  )
})

// ── ⑤ 模型级隔离：429 的错误体必须点名本次模型（宿主靠这个换 rest 键） ────
//
// 事故（2026-12-07 本机实测）：`glm-54` 撞一次上游 429，`limit-notices.json` 里
// 三个账号**全部**被锁到 30 分钟后（键只有 `dumate@<accountId>`，不带模型名），
// 于是同账号本来还有额度的 `dm-auto-model/text.L0` / `qwen38-flash` 在 4~42ms 内
// 被**本地**秒拒，一次都没发给百度。而官方桌面客户端同账号同时段一直是 200
// —— 百度是**分模型/分通道**限流的，连坐是宿主 rest 键的粒度造成的。
//
// 修法依据宿主源码 `internal/gateway/routing.go`（不是猜测）：
//   func modelNamed(c, why, body) → 只看错误体里有没有出现本次请求的模型名
//   if modelLimitedBy(c, why, header, body) { id = c.restID() }  // 账号+模型
// 上游原文 `user_rate_limit_exceeded. 用户级限流` 不含模型名，所以点进去即可。

test("429 改写后必须点名本次模型（宿主 modelNamed 的判据）", async () => {
  const out = await nameModelOn429(
    await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" })),
    "glm-54",
  )
  const text = await out.text()
  assert.match(text, /模型 glm-54 触发限流/, "错误体里必须出现本次模型名")
})

test("点名之后状态码仍是 429，retry-after 一个不许丢", async () => {
  const out = await nameModelOn429(
    await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" })),
    "glm-54",
  )
  assert.equal(out.status, 429, "改成 404 会让宿主落进 failOther：不再走 rateRest，也不认 retry-after")
  assert.equal(out.headers.get("retry-after"), "1216", "冷却时长必须透传")
  assert.equal(out.headers.get("x-magpie-vendor-status"), "429", "原始状态码仍要留痕")
})

test("上游原文必须完整保留（ERROR-CODES R7）", async () => {
  const out = await nameModelOn429(await rewriteRefusal(real429()), "minimax-m4")
  const text = await out.text()
  assert.match(text, /user_rate_limit_exceeded/, "上游 code 不许丢")
  assert.match(text, /用户级限流/, "上游 message 不许丢")
})

test("模型名带 provider 前缀时写成裸名（宿主会剥前缀）", async () => {
  const out = await nameModelOn429(await rewriteRefusal(real429()), "dumate/qwen38-flash")
  const text = await out.text()
  assert.match(text, /模型 qwen38-flash 触发限流/)
  assert.doesNotMatch(text, /模型 dumate\/qwen38-flash/, "带斜杠的全名宿主匹配不到")
})

test("幂等：同一条 429 再改一次不许叠第二遍前缀", async () => {
  const once = await nameModelOn429(await rewriteRefusal(real429()), "glm-54")
  const twice = await nameModelOn429(once, "glm-54")
  const text = await twice.text()
  assert.equal((text.match(/模型 glm-54 触发限流/g) || []).length, 1, "应当只出现一次")
  assert.equal(twice.status, 429)
})

test("非 429 不许动（404 的「模型不存在」语义不能被污染）", async () => {
  const notFound = new Response(JSON.stringify({ error: { message: "no such model" } }), { status: 404 })
  const out = await nameModelOn429(notFound, "glm-54")
  assert.equal(out.status, 404)
  assert.equal(await out.text(), JSON.stringify({ error: { message: "no such model" } }))
})

test("没有模型名时原样返回（不许写成「模型  触发限流」）", async () => {
  const res = await rewriteRefusal(real429())
  const expected = await res.clone().text()
  for (const model of ["", null, undefined, "/"]) {
    const out = await nameModelOn429(res, model)
    assert.equal(out.status, 429)
    assert.equal(await out.clone().text(), expected, `model=${JSON.stringify(model)} 时不该改写`)
  }
})

test("非 JSON 的 429 体不许弄坏（读不出来就原样交回）", async () => {
  const html = new Response("<html>rate limited</html>", {
    status: 429,
    headers: { "retry-after": "60", "content-type": "text/html" },
  })
  const out = await nameModelOn429(html, "glm-54")
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "60")
  assert.equal(await out.text(), "<html>rate limited</html>")
})

test("错误体里没有 error 对象时原样交回", async () => {
  const bare = new Response(JSON.stringify({ message: "too many requests" }), { status: 429 })
  const out = await nameModelOn429(bare, "glm-54")
  assert.equal(await out.text(), JSON.stringify({ message: "too many requests" }))
})

test("TPM 型 429（另一种上游形状）同样点名", async () => {
  const tpm = new Response(
    JSON.stringify({
      error: { code: "tpm_rate_limit_exceeded", message: "Rate limit reached for TPM", type: "rate_limit_exceeded" },
      id: "as-0nz53uu80a",
    }),
    { status: 429, headers: { "guard-retry-after-ms": "30000" } },
  )
  const out = await nameModelOn429(await rewriteRefusal(tpm), "deepseek-v4-pro")
  const text = await out.text()
  assert.match(text, /模型 deepseek-v4-pro 触发限流/)
  assert.match(text, /Rate limit reached for TPM/, "原文保留")
  assert.equal(out.headers.get("retry-after"), "30")
})

test("改完仍然是合法 JSON，宿主读得出来", async () => {
  const out = await nameModelOn429(await rewriteRefusal(real429()), "glm-54")
  const body = JSON.parse(await out.text())
  assert.equal(body.error.code, "user_rate_limit_exceeded", "code 不许被挪走")
  assert.equal(body.error.type, "rate_limit_exceeded")
  assert.equal(body.gd_id, "gd-p06rt7b9o9", "上游的追踪 id 也要留着")
})

test("不许新增 404 出口：模型级隔离靠点名，不靠改状态码（ERROR-CODES R4）", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const src = readFileSync(root + "src/status.mjs", "utf8")
  const fn = src.slice(src.indexOf("export async function nameModelOn429"))
  assert.doesNotMatch(fn, /status:\s*404/, "nameModelOn429 里出现 404 就违反 R4")
  assert.doesNotMatch(fn, /modelNotFound|model_not_found/, "限流不许冒充「模型不存在」")
})

test("chat.mjs 必须把 429 接进 nameModelOn429（否则 ⑤ 全白搭）", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const src = readFileSync(root + "src/chat.mjs", "utf8")
  assert.match(
    src,
    /import \{[^}]*nameModelOn429[^}]*\} from "\.\/status\.mjs"/,
    "chat.mjs 没有引入 nameModelOn429",
  )
  assert.match(
    src,
    /nameModelOn429\(await rewriteRefusal\(r\),\s*modelOf\(finalBody\)/,
    "必须先 rewriteRefusal（算好 retry-after）再点名，顺序反了冷却时长就丢",
  )
})


// ── ⑥ 维护者补充（PR #11 合入后）：幂等判据必须与宿主 namesModel 同为「完整 token」 ──
// 原实现用 includes(bare)：原文写「glm-540 通道拥堵」时会被当成已点名而不改写；
// 但宿主 namesModel 按 token 边界比对，glm-54 在 glm-540 里**不命中** → 仍然锁整个账号。
test("维护者补充：原文里的 glm-540 不能算已点名 glm-54（子串陷阱）", async () => {
  const res = new Response(
    JSON.stringify({ error: { code: "user_rate_limit_exceeded", message: "通道 glm-540 拥堵" } }),
    { status: 429, headers: { "guard-retry-after-ms": "60000", "content-type": "application/json" } },
  )
  const out = await nameModelOn429(await rewriteRefusal(res), "glm-54")
  const text = await out.text()
  assert.match(text, /模型 glm-54 触发限流/, "子串 glm-540 不该让点名被跳过 —— 宿主 namesModel 同样不命中")
  assert.match(text, /通道 glm-540 拥堵/, "上游原文仍要保留")
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "60")
})

test("维护者补充：已经以完整 token 点名（glm-54 通道）时仍然幂等", async () => {
  const res = new Response(
    JSON.stringify({ error: { code: "user_rate_limit_exceeded", message: "通道 glm-54 拥堵" } }),
    { status: 429, headers: { "guard-retry-after-ms": "60000", "content-type": "application/json" } },
  )
  const out = await nameModelOn429(await rewriteRefusal(res), "glm-54")
  const text = await out.text()
  assert.doesNotMatch(text, /触发限流/, "已点名就不叠第二遍")
  assert.equal(text, JSON.stringify({ error: { code: "user_rate_limit_exceeded", message: "通道 glm-54 拥堵" } }))
})

test("维护者补充：mentionsModelToken 的边界与宿主 namesModel 一致", () => {
  assert.equal(mentionsModelToken("模型 glm-54 触发限流", "glm-54"), true)
  assert.equal(mentionsModelToken("通道 glm-54. 拥堵", "glm-54"), true) // 句末点号算边界
  assert.equal(mentionsModelToken("通道 glm-540 拥堵", "glm-54"), false) // 后面接 id 字符
  assert.equal(mentionsModelToken("xmodel-glm-54 拥堵", "glm-54"), false) // 前面接 id 字符
  assert.equal(mentionsModelToken("provider:glm-54 拥堵", "glm-54"), false) // 宿主：`:` 后接 id 字符时不算
  assert.equal(mentionsModelToken("模型 QWEN38-FLASH 触发限流", "qwen38-flash"), true)
  assert.equal(mentionsModelToken("", "glm-54"), false)
})
