// tests/upstream-guard.test.mjs —— 上游挂起保护 / WAF 403 重发；全部离线，假凭证
//
// 两条底线：
//   ① 开关关着（默认）时，聊天通道与以前逐字节一致：同一个 signal、同一个 Response、零读流；
//   ② 开关开着时，只对「上游没有真实数据」介入：正常流原样透传，心跳注释不算数据。

import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"

import { createChatFetch } from "../src/chat.mjs"
import {
  UPSTREAM_IDLE_MS,
  createSseDataScanner,
  guardResponseBody,
  isStreamingBody,
  raceForHeaders,
} from "../src/upstream-guard.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"
import { CODES } from "../src/http.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`
const ACCT = "acct-guard"
const CREDS = { cookieHeader: "bce-sessionid=FAKE-GUARD", csrftoken: "csrf", bceAccountId: ACCT }
const SSE_HEADERS = { "content-type": "text/event-stream" }
const enc = (text) => new TextEncoder().encode(text)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tm({ tokens = ["TOKEN"] } = {}) {
  const state = { calls: 0, invalidations: 0 }
  return {
    state,
    async getBearer() {
      return tokens[Math.min(state.calls++, tokens.length - 1)]
    },
    invalidate() {
      state.invalidations++
    },
  }
}

function sseRes(chunks) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: SSE_HEADERS })
}

/** 挂一个聊天通道：calls 记录每次上游调用的快照（授权头取调用当时的值）。 */
function chat({ queue, guard, idleMs = 60, wafRetryDelayMs = 1, tokens } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, authorization: new Headers(init.headers).get("authorization") })
    const next = queue.shift()
    return typeof next === "function" ? next(url, init) : next
  }
  const fetch = createChatFetch({
    tokenManager: tm({ tokens }),
    deviceId: DEVICE,
    accountId: ACCT,
    creds: CREDS,
    fetchImpl: impl,
    getUpstreamGuard: () => guard === true,
    idleMs,
    wafRetryDelayMs,
  })
  const run = (body, init = {}) =>
    fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true, ...body }),
      ...init,
    })
  return { calls, run }
}

/** 一直只发心跳注释、永不结束的 SSE 流。 */
function keepAliveOnly({ first = ": keepalive\n\n", every = 5 } = {}) {
  const state = { cancelled: false }
  let timer = null
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc(first))
      timer = setInterval(() => controller.enqueue(enc(": keepalive\n\n")), every)
    },
    cancel() {
      state.cancelled = true
      clearInterval(timer)
    },
  })
  state.stop = () => clearInterval(timer)
  return { res: new Response(stream, { status: 200, headers: SSE_HEADERS }), state }
}

/** 只在被读时才产出下一块（HWM=0），每块延迟 delayMs —— 用来区分「上游慢」和「调用方没读」。 */
function onDemandStream(chunks, delayMs) {
  let index = 0
  const stream = new ReadableStream(
    {
      async pull(controller) {
        if (index >= chunks.length) {
          controller.close()
          return
        }
        const chunk = chunks[index++]
        await sleep(delayMs)
        controller.enqueue(enc(chunk))
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(stream, { status: 200, headers: SSE_HEADERS })
}

function waf403() {
  return new Response("<html><h1>Error 1020<br>Sorry, you have been blocked<br>site owner has blocked access</h1></html>", {
    status: 403,
    headers: { "content-type": "text/html" },
  })
}

const readAll = async (body) => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text
    text += decoder.decode(value, { stream: true })
  }
}

// ── 真实数据判据（纯函数）────────────────────────────────────────────

test("SSE 真实数据：只有 data: 行首算数；注释 / 控制行、跨块、BOM 都处理", () => {
  const feed = (...chunks) => {
    const scanner = createSseDataScanner()
    return chunks.map((chunk) => scanner.push(enc(chunk)))
  }
  assert.deepEqual(feed('data: {"a":1}\n\n'), [true], "data: 行")
  assert.deepEqual(feed(': keepalive\n\n', ': keepalive\n\n', 'event: message\n'), [false, false, false], "注释与控制行")
  assert.deepEqual(feed('id: 7\nretry: 3000\n'), [false], "id / retry")
  assert.deepEqual(feed('da', 'ta: {}\n\n'), [false, true], "data: 被切块也要认")
  assert.deepEqual(feed('\uFEFFdata: {}\n'), [true], "跳过 UTF-8 BOM")
  assert.deepEqual(feed('datax: 1\ndata: 2\n'), [true], "同块里第二行才是 data")
  assert.deepEqual(feed('data: 1\r\n\r\n: ping\r\n'), [true], "CRLF")
  assert.deepEqual(feed('xdata: 1\n'), [false], "行中间的 data: 不算")
})

test("isStreamingBody：只认 stream === true", () => {
  assert.equal(isStreamingBody('{"stream":true}'), true)
  assert.equal(isStreamingBody('{"stream":false}'), false)
  assert.equal(isStreamingBody('{"stream":"true"}'), false)
  assert.equal(isStreamingBody("not json"), false)
  assert.equal(isStreamingBody(undefined), false)
})

test("默认阈值 3 分钟：整轮正常的慢请求（实测最长 144 秒）不会被误伤", () => {
  assert.equal(UPSTREAM_IDLE_MS, 180_000)
})

// ── 看门狗的零件（纯函数）────────────────────────────────────────────

test("raceForHeaders：到点一定返回 TimeoutError 并 abort；按时到达则原样返回", async () => {
  const controller = new AbortController()
  await assert.rejects(
    raceForHeaders(new Promise(() => {}), { timeoutMs: 20, controller }),
    (error) => error.name === "TimeoutError" && /没有返回响应头/.test(error.message),
  )
  assert.equal(controller.signal.aborted, true)

  const ok = new Response("fine")
  const fast = raceForHeaders(Promise.resolve(ok), { timeoutMs: 1_000 })
  assert.equal(await fast, ok)
  // timeoutMs 非正数 = 不设看门狗
  assert.equal(await raceForHeaders(Promise.resolve(ok), { timeoutMs: 0 }), ok)
})

test("raceForHeaders：超时后才到的响应会被取消 body（释放连接）", async () => {
  let cancelled = false
  const late = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(enc("late"))
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  await assert.rejects(raceForHeaders(sleep(30).then(() => late), { timeoutMs: 10 }), /没有返回响应头/)
  assert.equal(cancelled, false, "响应还没到，谈不上取消")
  await sleep(60)
  assert.equal(cancelled, true, "迟到的响应要取消 body")
})

test("guardResponseBody：idleMs 非正数 / 没有 body → 原对象返回", async () => {
  const res = new Response("x")
  assert.equal(await guardResponseBody(res, { idleMs: 0 }), res)
  const empty = new Response(null, { status: 200 })
  assert.equal(await guardResponseBody(empty, { idleMs: 10 }), empty)
})

test("guardResponseBody：200 + 只有心跳 → 抛 TimeoutError，并取消上游流", async () => {
  const { res, state } = keepAliveOnly()
  try {
    await assert.rejects(guardResponseBody(res, { idleMs: 40, sse: true }), (error) => {
      assert.equal(error.name, "TimeoutError")
      assert.match(error.message, /没有正文数据/)
      return true
    })
    assert.equal(state.cancelled, true)
  } finally {
    state.stop()
  }
})

test("guardResponseBody：非 SSE 的任何字节都算数据；一块不来才到点", async () => {
  const quiet = new Response(new ReadableStream({ start() {} }), { status: 200 })
  await assert.rejects(guardResponseBody(quiet, { idleMs: 20 }), /没有正文数据/)
  const json = new Response('{"choices":[]}', { status: 200 })
  const out = await guardResponseBody(json, { idleMs: 20 })
  assert.equal(await out.text(), '{"choices":[]}')
})

// ── 开关关着（默认）：与以前逐字节一致 ───────────────────────────────

test("开关关着：200 响应原对象返回、零读流、同一个 signal", async () => {
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(enc('data: {"choices":[]}\n\n'))
      controller.close()
    },
  }, { highWaterMark: 0 })
  const upstream = new Response(stream, { status: 200, headers: SSE_HEADERS })
  const signal = new AbortController().signal
  const { calls, run } = chat({ queue: [upstream], idleMs: 5 })
  const res = await run({}, { signal })
  assert.equal(res, upstream, "必须原样返回上游 Response")
  assert.equal(pulls, 0, "fetch 里绝不读流")
  assert.equal(calls[0].init.signal, signal, "signal 原样透传")
  assert.match(await res.text(), /data: /)
})

test("开关关着：上游迟迟不回头也不打断（不设 getUpstreamGuard 也是关）", async () => {
  const bare = createChatFetch({
    tokenManager: tm(),
    deviceId: DEVICE,
    accountId: ACCT,
    creds: CREDS,
    fetchImpl: async () => sseRes(["data: [DONE]\n\n"]),
  })
  const started = Date.now()
  const res = await bare(CHAT_URL, { method: "POST", body: '{"model":"model-text","stream":true}' })
  assert.equal(res.status, 200)
  assert.ok(Date.now() - started < 150, "不该有任何等待")

  const { run } = chat({ queue: [async () => { await sleep(30); return sseRes(["data: [DONE]\n\n"]) }], guard: false, idleMs: 5 })
  assert.equal((await run()).status, 200, "慢上游照常放行，没有看门狗")
})

// ── 开关开着：只对「没有真实数据」介入 ───────────────────────────────

test("开着 · 流式请求等不到响应头 → 504 upstream_timeout，并 abort 上游", async () => {
  let seenSignal = null
  const { run } = chat({
    guard: true,
    idleMs: 30,
    queue: [(_url, init) => {
      seenSignal = init.signal
      return new Promise(() => {})
    }],
  })
  const res = await run()
  assert.equal(res.status, 504)
  const body = await res.json()
  assert.equal(body.error.code, "upstream_timeout")
  assert.match(body.error.message, /没有返回响应头/)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "超时不杀账号")
  assert.equal(seenSignal.aborted, true, "看门狗到点要真的断上游")
})

test("开着 · 响应头按时到 → 正常透传，字节不变", async () => {
  const chunks = ['data: {"choices":[{"delta":{"content":"你"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"好"}}]}\n\n', "data: [DONE]\n\n"]
  const { run } = chat({ guard: true, idleMs: 400, queue: [async () => { await sleep(10); return sseRes(chunks) }] })
  const res = await run()
  assert.equal(res.status, 200)
  assert.equal(await readAll(res.body), chunks.join(""))
})

test("开着 · 非流式请求不等响应头（慢也放行），但「200 了正文不来」会到点", async () => {
  const slowJson = async () => { await sleep(25); return new Response('{"choices":[{"message":{"content":"ok"}}]}', { status: 200 }) }
  const ok = chat({ guard: true, idleMs: 5, queue: [slowJson] })
  const res = await ok.run({ stream: false })
  assert.equal(res.status, 200)
  assert.match(await res.text(), /ok/)

  const stuck = new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } })
  const bad = chat({ guard: true, idleMs: 20, queue: [stuck] })
  const out = await bad.run({ stream: false })
  assert.equal(out.status, 504)
  assert.equal((await out.json()).error.code, "upstream_timeout")
})

test("开着 · 200 但只有心跳 → 504，并取消上游流", async () => {
  const { res: upstream, state } = keepAliveOnly()
  try {
    const { run } = chat({ guard: true, idleMs: 40, queue: [upstream] })
    const res = await run()
    assert.equal(res.status, 504, "状态码还是 200 的时候拦下，所以要能回 504")
    const body = await res.json()
    assert.equal(body.error.code, "upstream_timeout")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(state.cancelled, true)
  } finally {
    state.stop()
  }
})

test("开着 · 先心跳后正文 → 字节原样（心跳也保留）", async () => {
  const chunks = [": keepalive\n\n", 'data: {"choices":[]}\n\n', "data: [DONE]\n\n"]
  const { run } = chat({ guard: true, idleMs: 200, queue: [sseRes(chunks)] })
  const res = await run()
  assert.equal(res.status, 200)
  assert.equal(await readAll(res.body), chunks.join(""))
})

test("开着 · 空流 → 200 空体，不报错", async () => {
  const { run } = chat({ guard: true, idleMs: 40, queue: [sseRes([])] })
  const res = await run()
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "")
})

test("开着 · 输出中途挂住 → 已出的正文保留，随后是一帧带 code/status 的错误帧再关闭", async () => {
  const first = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
  const { res: upstream, state } = keepAliveOnly({ first })
  try {
    const { run } = chat({ guard: true, idleMs: 40, queue: [upstream] })
    const res = await run()
    assert.equal(res.status, 200, "正文已经开始，状态码改不了")
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    assert.equal(decoder.decode((await reader.read()).value), first, "已出的正文原样")
    // 超时前上游继续发的心跳照常透传；到点才出现错误帧
    let tail = ""
    let reads = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      tail += decoder.decode(value)
      assert.ok(++reads < 50, "到点后必须收尾，不能无限等")
    }
    const frames = tail.split("\n\n").filter(Boolean)
    const frame = frames.pop()
    assert.match(frame, /^data: /)
    const payload = JSON.parse(frame.slice("data: ".length))
    assert.equal(payload.error.code, "upstream_timeout")
    assert.equal(payload.error.status, 504)
    assert.match(payload.error.message, /没有新数据/)
    assert.ok(frames.every((item) => item === ": keepalive"), "错误帧之前只有心跳透传")
    assert.equal(state.cancelled, true)
  } finally {
    state.stop()
  }
})

test("开着 · 调用方暂停读取不计入空闲（那是背压，不是上游静默）", async () => {
  const chunks = ['data: {"n":1}\n\n', 'data: {"n":2}\n\n', 'data: {"n":3}\n\n']
  const { run } = chat({ guard: true, idleMs: 40, queue: [onDemandStream(chunks, 12)] })
  const res = await run()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const seen = [decoder.decode((await reader.read()).value)]
  await sleep(90) // 比空闲阈值长得多
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    seen.push(decoder.decode(value))
  }
  assert.deepEqual(seen.join("").split("\n\n").filter(Boolean), chunks.map((chunk) => chunk.trimEnd()))
})

test("开着 · 调用方中途取消 → 流以取消错误结束，不报成超时", async () => {
  // 上游给了一块正文就不再有下文（既不结束、也不发心跳）
  const first = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
  const upstream = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(enc(first))
      },
    }),
    { status: 200, headers: SSE_HEADERS },
  )
  const { run } = chat({ guard: true, idleMs: 500, queue: [upstream] })
  const ctl = new AbortController()
  const res = await run({}, { signal: ctl.signal })
  const reader = res.body.getReader()
  await reader.read()
  ctl.abort()
  await assert.rejects(reader.read(), (error) => error?.name === "AbortError")
})

test("开着 · 与 think 剥离叠加：先过看门狗，再剥离", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"<think>想一想</think>"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    "data: [DONE]\n\n",
  ]
  const { run } = chat({ guard: true, idleMs: 400, queue: [sseRes(chunks)] })
  const res = await run({ model: "gpt-6-1-sol" })
  const text = await readAll(res.body)
  assert.ok(!text.includes("<think>"), "思考内容被剥离")
  assert.ok(text.includes("ok"), "正文保留")
})

// ── WAF 拦截页 403 ───────────────────────────────────────────────────

test("WAF 拦截页 403 → 等待后重发一次，成功", async () => {
  const { calls, run } = chat({ queue: [waf403(), sseRes(["data: [DONE]\n\n"])], wafRetryDelayMs: 15 })
  const started = Date.now()
  const res = await run()
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.ok(Date.now() - started >= 10, "重发前有等待")
  assert.equal(calls[1].authorization, "Bearer TOKEN")
})

test("登录失效 403 / 确定性 403 不重发", async () => {
  const broken = new Response(JSON.stringify({ error: { message: "登录凭证已过期" } }), { status: 403 })
  const a = chat({ queue: [broken], wafRetryDelayMs: 5 })
  const resA = await a.run()
  assert.equal(resA.status, 403)
  assert.equal(resA.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(a.calls.length, 1)

  for (const message of ["model permission denied", "网络繁忙，请稍后重试"]) {
    const r = new Response(JSON.stringify({ error: { message } }), { status: 403 })
    const b = chat({ queue: [r], wafRetryDelayMs: 5 })
    assert.equal(await b.run(), r, `${message}：原对象透传`)
    assert.equal(b.calls.length, 1, `${message}：不重发`)
  }
})

test("WAF 重发仍被拦 → 如实返回这次的 403，不发第三次", async () => {
  const { calls, run } = chat({ queue: [waf403(), waf403()], wafRetryDelayMs: 5 })
  const res = await run()
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), null, "WAF 403 不杀账号")
  assert.equal(calls.length, 2)
})

test("等待重发期间调用方取消 → 不再发第二次", async () => {
  const { calls, run } = chat({ queue: [waf403(), sseRes(["data: [DONE]\n\n"])], wafRetryDelayMs: 60 })
  const ctl = new AbortController()
  const pending = run({}, { signal: ctl.signal })
  setTimeout(() => ctl.abort(), 5)
  const res = await pending
  assert.equal(res.status, 504)
  assert.equal(calls.length, 1)
})

test("401 刷新 token 后遇到 WAF 403 → 用新 token 重发", async () => {
  const r401 = new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 })
  const { calls, run } = chat({ queue: [r401, waf403(), sseRes(["data: [DONE]\n\n"])], tokens: ["old", "fresh"], wafRetryDelayMs: 5 })
  const res = await run()
  assert.equal(res.status, 200)
  assert.deepEqual(calls.map((call) => call.authorization), ["Bearer old", "Bearer fresh", "Bearer fresh"])
})

// ── 入口接线：卡片开关 → index.mjs → 聊天通道（走完整入口，零出站）────────────
//
// 上面都是直接给 createChatFetch 注入 getUpstreamGuard —— 入口那根线接错了照样全绿。
// 这里从 DumateAuthPlugin 起步：只桩掉「换网关 token」（src/token.mjs）和全局 fetch；
// 设备 ID 走 ctx.dumate.deviceIdFor 注入缝。开关按生产口径从 ctx.magpie.option 现读。

register(
  `data:text/javascript,${encodeURIComponent(`
const STUB = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(
  `export function createTokenManager(){ return { getBearer: async () => "FAKE-ENTRY-TOKEN", invalidate() {} }; }`,
)}`)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "./src/token.mjs") return { url: STUB, shortCircuit: true };
  return nextResolve(specifier, context);
}
`)}`,
)
const { DumateAuthPlugin } = await import("../index.mjs")

const AUTH = { access: "cookie:bce-sessionid=FAKE-ENTRY", metadata: { kind: "cookie", bceAccountId: ACCT, source: "manual" } }
const jsonOK = () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
/** 让微任务队列排空（setImmediate 不受 setTimeout mock 影响）。 */
const settle = () => new Promise((resolve) => setImmediate(resolve))
const entryBody = (stream) => JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream })

/** 插件入口给出的聊天 fetch；guard 是卡片开关的当前值。 */
async function entryLoader({ guard, fetchImpl }) {
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const ctx = {
      dumate: { deviceIdFor: async () => DEVICE },
      magpie: { option: (provider, key) => (provider === "dumate" && key === "upstream_guard" ? guard : undefined) },
    }
    const plugin = await DumateAuthPlugin(ctx)
    return (await plugin.auth.loader(async () => AUTH)).fetch
  } finally {
    globalThis.fetch = original
  }
}

test("入口接线 · 默认关：上游拿到调用方的同一个 signal，Response 原对象交回", async () => {
  const upstream = jsonOK()
  const seen = []
  const fetch = await entryLoader({
    guard: undefined,
    fetchImpl: async (url, init) => {
      seen.push(init.signal)
      return upstream
    },
  })
  const controller = new AbortController()
  const res = await fetch(CHAT_URL, { method: "POST", body: entryBody(true), signal: controller.signal })
  assert.equal(seen.length, 1)
  assert.equal(seen[0], controller.signal, "关着 = 不另起 controller")
  assert.equal(res, upstream, "原对象，不包流")
})

test("入口接线 · 开关开（流式）：换插件自己的 signal 并跟随调用方；200 响应包一层，字节不变", async () => {
  const upstream = jsonOK()
  const seen = []
  const fetch = await entryLoader({
    guard: true,
    fetchImpl: async (url, init) => {
      seen.push(init.signal)
      return upstream
    },
  })
  const controller = new AbortController()
  const res = await fetch(CHAT_URL, { method: "POST", body: entryBody(true), signal: controller.signal })
  assert.notEqual(seen[0], controller.signal, "开着 = 插件自己的 controller")
  assert.notEqual(res, upstream, "装了空闲看门狗")
  assert.equal(await res.text(), '{"ok":true}', "字节不变")
  assert.equal(seen[0].aborted, false)
  controller.abort()
  assert.equal(seen[0].aborted, true, "调用方取消要能传到上游")
})

test("入口接线 · 开关开（流式）：上游迟迟不回响应头，到默认 3 分钟主动断开 → 504", async (t) => {
  const seen = []
  const fetch = await entryLoader({
    guard: true,
    fetchImpl: (url, init) =>
      new Promise((_, reject) => {
        seen.push(init.signal)
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), {
          once: true,
        })
      }),
  })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const pending = fetch(CHAT_URL, { method: "POST", body: entryBody(true), signal: controller.signal })
  await settle()
  assert.equal(seen.length, 1, "请求已发到上游")

  t.mock.timers.tick(UPSTREAM_IDLE_MS - 1)
  assert.equal(seen[0].aborted, false, "没到点不打断")
  t.mock.timers.tick(1)
  const res = await pending
  assert.equal(seen[0].aborted, true, "到点真的断开上游连接")
  assert.equal(controller.signal.aborted, false, "不动调用方自己的 signal")
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "超时不杀账号")
  const body = await res.json()
  assert.equal(body.error.code, CODES.upstreamTimeout)
  assert.match(body.error.message, /180 秒没有返回响应头/)
})

test("入口接线 · 开关开（非流式）：不设响应头看门狗，慢请求不受影响", async (t) => {
  const seen = []
  let release = null
  const fetch = await entryLoader({
    guard: true,
    fetchImpl: (url, init) =>
      new Promise((resolve) => {
        seen.push(init.signal)
        release = () => resolve(jsonOK())
      }),
  })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const pending = fetch(CHAT_URL, { method: "POST", body: entryBody(false), signal: controller.signal })
  await settle()
  assert.equal(typeof release, "function")

  t.mock.timers.tick(UPSTREAM_IDLE_MS * 2)
  assert.equal(seen[0].aborted, false, "非流式的响应头要等整轮生成完，和「慢」分不开，不打断")
  release()
  const res = await pending
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '{"ok":true}')
})
