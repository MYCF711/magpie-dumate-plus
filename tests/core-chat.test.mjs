// tests/core-chat.test.mjs —— 白名单 / 头 / 体改写 / 图片内联 / 401 重试 / 流式直通
// 全部离线 mock fetch；假凭证。铁律断言：fetch 绝不读流（ReadableStream 未消费）。

import test from "node:test"
import assert from "node:assert/strict"

import { createChatFetch, rewriteChatBody, inlineRemoteImage } from "../src/chat.mjs"
import { GATEWAY_BASE, CHAT_UA, DEFAULT_MAX_TOKENS } from "../src/context.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`
const ACCT = "acct-chat"
const CREDS = { cookieHeader: "bce-sessionid=FAKE-CHAT", csrftoken: "csrf", bceAccountId: ACCT }

function tm({ tokens = ["TOKEN"], expired = false } = {}) {
  const state = { invalidations: 0, calls: 0 }
  return {
    state,
    async getBearer() {
      if (expired) throw Object.assign(new Error("登录凭证已过期"), { signIn: "expired" })
      return tokens[Math.min(state.calls++, tokens.length - 1)]
    },
    invalidate() {
      state.invalidations++
    },
  }
}

function sseRes(chunks = ["data: [DONE]\n\n"]) {
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function mockUpstream(queue) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (typeof next === "function") return next(url, init)
    return next ?? sseRes()
  }
  impl.calls = calls
  return impl
}

function chatBody(extra = {}) {
  return JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true, ...extra })
}

// ── 白名单 ───────────────────────────────────────────────────────────

test("白名单：非官方端点本地 400，不打网络", async () => {
  const f = mockUpstream([])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  for (const url of [
    "https://evil.example.com/gateway/apis/v1/chat/completions",
    "https://dumate-svc.baidu.com/gateway/apis/v1/models",
    "https://dumate-svc.baidu.com/other",
    "https://x:y@dumate-svc.baidu.com/gateway/apis/v1/chat/completions",
  ]) {
    const res = await fetch(url, { method: "POST", body: chatBody() })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.code, "invalid_request")
  }
  assert.equal(f.calls.length, 0)
})

test("未登录 → 401 sign_in_required + expired", async () => {
  const f = mockUpstream([])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: {}, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await res.json()).error.code, "sign_in_required")
  assert.equal(f.calls.length, 0)
})

// ── 头 ───────────────────────────────────────────────────────────────

test("头：Bearer / CHAT_UA / 账户设备头 / Request-Id / Baggage / Traceparent；剥离宿主头", async () => {
  const f = mockUpstream([sseRes()])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  await fetch(CHAT_URL, {
    method: "POST",
    body: chatBody(),
    headers: {
      "authorization": "Bearer HOST-TOKEN",
      "x-api-key": "HOST-KEY",
      "user-agent": "magpie/0.1.0",
      "host": "evil",
      "content-length": "999",
      "cookie": "should-not-leak=1",
      "x-dumate-session-id": "ses_test123",
    },
  })
  const h = f.calls[0].init.headers
  assert.equal(h.get("Authorization"), "Bearer TOKEN")
  assert.equal(h.get("User-Agent"), CHAT_UA)
  assert.equal(h.get("X-Dumate-Account-Id"), ACCT)
  assert.equal(h.get("X-Appbuilder-Dumate-Account-Id"), ACCT)
  assert.equal(h.get("X-Dumate-Device-Id"), DEVICE)
  assert.equal(h.get("X-Dumate-Prd-Source"), "personal")
  assert.match(h.get("X-Dumate-Request-Id"), /^[0-9a-f-]{36}$/)
  assert.match(h.get("Baggage"), /dumate\.request_id=/)
  assert.match(h.get("Baggage"), /dumate\.session_id=ses_test123/)
  assert.match(h.get("Traceparent"), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.equal(h.get("x-api-key"), null)
  assert.equal(h.get("host"), null)
  assert.equal(h.get("cookie"), null)
  assert.equal(h.get("content-length"), null)
  assert.equal(f.calls[0].init.redirect, "error")
})

// ── 体改写 ───────────────────────────────────────────────────────────

test("max_tokens：缺省补 32768；更小保留；更大钳制；模型上限优先", async () => {
  const cases = [
    [{}, DEFAULT_MAX_TOKENS],
    [{ max_tokens: 100 }, 100],
    [{ max_tokens: 128_000 }, DEFAULT_MAX_TOKENS],
  ]
  for (const [extra, expected] of cases) {
    const { text } = await rewriteChatBody(chatBody(extra))
    assert.equal(JSON.parse(text).max_tokens, expected)
  }
  const { text } = await rewriteChatBody(chatBody({ max_tokens: 128_000 }), { getOutputLimit: () => 32_000 })
  assert.equal(JSON.parse(text).max_tokens, 32_000)
  const small = await rewriteChatBody(chatBody({ max_tokens: 50 }), { getOutputLimit: () => 32_000 })
  assert.equal(JSON.parse(small.text).max_tokens, 50)
})

test("stream:true 补 include_usage；stream:false 不动", async () => {
  const { text } = await rewriteChatBody(chatBody())
  assert.equal(JSON.parse(text).stream_options.include_usage, true)
  const nonStream = await rewriteChatBody(chatBody({ stream: false }))
  assert.equal(JSON.parse(nonStream.text).stream_options, undefined)
})

test("纯工具 assistant 轮 content:null；工具 schema 不动；extra_parameters 透传", async () => {
  const tools = [{ type: "function", function: { name: "t", parameters: { type: "object", additionalProperties: false } } }]
  const raw = JSON.stringify({
    model: "model-text",
    stream: true,
    tools,
    tool_choice: "auto",
    extra_parameters: { request_source: "dumate" },
    messages: [
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] },
      { role: "assistant", content: "有文本", tool_calls: [{ id: "c2", type: "function", function: { name: "t", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
  })
  const { text } = await rewriteChatBody(raw)
  const out = JSON.parse(text)
  assert.equal(out.messages[0].content, null)
  assert.equal(out.messages[1].content, "有文本")
  assert.deepEqual(out.tools, tools)
  assert.deepEqual(out.extra_parameters, { request_source: "dumate" })
})

test("v41-flash 推理映射在 chat 管道里生效", async () => {
  const raw = JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "none", messages: [], stream: true })
  const { text } = await rewriteChatBody(raw)
  const out = JSON.parse(text)
  assert.equal("reasoning_effort" in out, false)
  assert.deepEqual(out.thinking, { type: "disabled" })
})

test("坏 JSON / 空体原样透传", async () => {
  assert.equal((await rewriteChatBody("{broken")).text, "{broken")
  assert.equal((await rewriteChatBody("")).changed, false)
})

// ── 图片内联 ─────────────────────────────────────────────────────────

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

test("远程 image_url 下载转 data URI；失败保留原样", async () => {
  const f = mockUpstream([
    new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }),
  ])
  const raw = JSON.stringify({
    model: "model-text",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://img.example.com/a.png" } }] }],
  })
  const { text, changed } = await rewriteChatBody(raw, { fetchImpl: f })
  assert.equal(changed, true)
  assert.match(JSON.parse(text).messages[0].content[0].image_url.url, /^data:image\/png;base64,/)
  assert.equal(f.calls[0].url, "https://img.example.com/a.png")

  // 下载失败 → 保留原 URL
  const f2 = mockUpstream([new Response("nope", { status: 403 })])
  const kept = await rewriteChatBody(raw, { fetchImpl: f2 })
  assert.equal(JSON.parse(kept.text).messages[0].content[0].image_url.url, "https://img.example.com/a.png")
})

test("图片超限（content-length > 10MiB）保留原样；非图片 MIME 保留", async () => {
  const big = mockUpstream([new Response(PNG, { status: 200, headers: { "content-type": "image/png", "content-length": String(11 * 1024 * 1024) } })])
  assert.equal(await inlineRemoteImage("https://img.example.com/big.png", big), null)
  const html = mockUpstream([new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })])
  assert.equal(await inlineRemoteImage("https://img.example.com/x", html), null)
})

test("data URI 图片不下载", async () => {
  const f = mockUpstream([])
  const raw = JSON.stringify({
    model: "model-text",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
  })
  await rewriteChatBody(raw, { fetchImpl: f })
  assert.equal(f.calls.length, 0)
})

// ── 改体后删 hop 头 ──────────────────────────────────────────────────

test("改 body 后 content-length / content-encoding 被删", async () => {
  const f = mockUpstream([sseRes()])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  await fetch(CHAT_URL, {
    method: "POST",
    body: chatBody(),
    headers: { "content-length": "123", "content-encoding": "gzip" },
  })
  assert.equal(f.calls[0].init.headers.get("content-length"), null)
  assert.equal(f.calls[0].init.headers.get("content-encoding"), null)
})

// ── 401 / 错误路由 ───────────────────────────────────────────────────

test("网关 401 → invalidate + 换新 token 重试一次成功", async () => {
  const manager = tm({ tokens: ["T1", "T2"] })
  const f = mockUpstream([
    new Response(JSON.stringify({ error: { message: "token expired" } }), { status: 401 }),
    sseRes(),
  ])
  const fetch = createChatFetch({ tokenManager: manager, deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 200)
  assert.equal(manager.state.invalidations, 1)
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].init.headers.get("Authorization"), "Bearer T2")
})

test("重试仍 401 → x-magpie-sign-in expired", async () => {
  const manager = tm({ tokens: ["T1", "T2"] })
  const f = mockUpstream([
    new Response("{}", { status: 401 }),
    new Response("{}", { status: 401 }),
  ])
  const fetch = createChatFetch({ tokenManager: manager, deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("token 换取 expired → 401 session_expired；kept → 502 kept", async () => {
  const f = mockUpstream([])
  const expired = createChatFetch({ tokenManager: tm({ expired: true }), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await expired(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await res.json()).error.code, "session_expired")

  const keptTm = { async getBearer() { throw Object.assign(new Error("console 503"), { signIn: "kept" }) }, invalidate() {} }
  const kept = createChatFetch({ tokenManager: keptTm, deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res2 = await kept(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res2.status, 502)
  assert.equal(res2.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(f.calls.length, 0)
})

test("网关网络错误 → 503；超时 → 504（不落 502/404）", async () => {
  const net = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: mockUpstream([new TypeError("fetch failed")]) })
  const res = await net(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 503)
  assert.equal((await res.json()).error.code, "upstream_unavailable")

  const to = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: mockUpstream([Object.assign(new Error("timeout"), { name: "TimeoutError" })]) })
  const res2 = await to(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res2.status, 504)
  assert.equal((await res2.json()).error.code, "upstream_timeout")
})

test("上游 429 / 404 / 无业务文案的 400 原样透传（不改状态码）", async () => {
  for (const status of [429, 404, 400]) {
    const f = mockUpstream([new Response(JSON.stringify({ error: { message: "x" } }), { status })])
    const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
    const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
    assert.equal(res.status, status)
  }
})

test("400/422 业务错误分流（黑盒 M4）：积分不足→402、模型不存在→404、限流→429；未命中保持原对象", async () => {
  const cases = [
    [400, "积分不足，请充值", 402],
    [422, "模型不存在", 404],
    [400, "请求频率限制，请降低调用频率", 429],
    [400, "insufficient credits", 402],
    [422, "rate limit exceeded", 429],
  ]
  for (const [status, msg, mapped] of cases) {
    const upstream = new Response(JSON.stringify({ error: { message: msg } }), { status })
    const f = mockUpstream([upstream])
    const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
    const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
    assert.equal(res.status, mapped, msg)
    assert.equal(res.headers.get("x-magpie-vendor-status"), String(status))
    assert.equal(res.headers.get("x-magpie-sign-in"), null, "业务错误不标账号")
    assert.ok((await res.text()).includes(msg), "错误文案保留")
  }
  // 未命中分类：原对象原状态（不读坏流式语义）
  const plain = new Response(JSON.stringify({ error: { message: "bad field" } }), { status: 400 })
  const f2 = mockUpstream([plain])
  const fetch2 = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f2 })
  assert.equal(await fetch2(CHAT_URL, { method: "POST", body: chatBody() }), plain)
})

test("401 重试后的 400 业务错误同样分流（黑盒 M4）", async () => {
  const r401 = new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 })
  const r400 = new Response(JSON.stringify({ error: { message: "余额不足" } }), { status: 400 })
  const f = mockUpstream([r401, r400])
  const fetch = createChatFetch({ tokenManager: tm({ tokens: ["old", "fresh"] }), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 402)
})

test("403 登录失效文案 → signIn expired；模型级/WAF 403 原样不标账号（黑盒 m4）", async () => {
  const broken = new Response(JSON.stringify({ error: { message: "登录凭证已过期" } }), { status: 403 })
  const f = mockUpstream([broken])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.ok((await res.text()).includes("登录凭证已过期"), "body 按引用转移仍可读")

  for (const msg of ["model permission denied", "网络繁忙，请稍后重试"]) {
    const r = new Response(JSON.stringify({ error: { message: msg } }), { status: 403 })
    const f2 = mockUpstream([r])
    const fetch2 = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f2 })
    const out = await fetch2(CHAT_URL, { method: "POST", body: chatBody() })
    assert.equal(out, r, "非登录失效 403 必须原对象透传")
    assert.equal(out.headers.get("x-magpie-sign-in"), null)
  }
})

// ── 流式直通（铁律：绝不读流）────────────────────────────────────────

test("流式直通：Response 原样返回，ReadableStream 零消费", async () => {
  let pulls = 0
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"))
      controller.close()
    },
    cancel() {
      cancelled = true
    },
  }, { highWaterMark: 0 }) // HWM=0：无读取请求时不会预拉，pulls 才能证明「谁读了流」
  const upstream = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const f = mockUpstream([upstream])
  const fetch = createChatFetch({ tokenManager: tm(), deviceId: DEVICE, accountId: ACCT, creds: CREDS, fetchImpl: f })
  const res = await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.equal(res, upstream, "必须原样返回上游 Response")
  assert.equal(pulls, 0, "fetch 里绝不读流")
  assert.equal(cancelled, false)
  // 调用方 afterwards 仍能完整读流
  const text = await res.text()
  assert.match(text, /data: /)
  assert.equal(pulls, 1)
})

test("getCreds 每次现读（refresh 合并后的新凭据立即生效）", async () => {
  let current = { ...CREDS, cookieHeader: "bce-sessionid=OLD" }
  const f = mockUpstream([sseRes(), sseRes()])
  const seen = []
  const manager = {
    async getBearer(c) {
      seen.push(c.cookieHeader)
      return "T"
    },
    invalidate() {},
  }
  const fetch = createChatFetch({ tokenManager: manager, deviceId: DEVICE, accountId: ACCT, getCreds: async () => current, fetchImpl: f })
  await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  current = { ...CREDS, cookieHeader: "bce-sessionid=NEW" }
  await fetch(CHAT_URL, { method: "POST", body: chatBody() })
  assert.deepEqual(seen, ["bce-sessionid=OLD", "bce-sessionid=NEW"])
})