// tests/request-gate.test.mjs —— 同账号同模型串行；全部离线，假凭证
//
// 两条底线：
//   ① 开关关着（默认）时聊天通道与以前逐字节一致：不排队、不包流、同一个 Response；
//   ② 开关开着时，同一 (账号, 模型) 上游同时最多只看到 1 个请求；相邻两个请求的开始时间
//      间隔不少于 spacing；上一个响应被读完之前不发下一个；任何出口都不会把车道永久占住。

import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"

import { createChatFetch } from "../src/chat.mjs"
import {
  SERIAL_SPACING_MS,
  SLOT_IDLE_RELEASE_MS,
  createRequestGate,
  releaseWhenConsumed,
} from "../src/request-gate.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"
import { CODES } from "../src/http.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`
const ACCT = "acct-serial"
const CREDS = { cookieHeader: "bce-sessionid=FAKE-SERIAL", csrftoken: "csrf", bceAccountId: ACCT }
const SSE = { "content-type": "text/event-stream" }
const enc = (text) => new TextEncoder().encode(text)
const tick = () => new Promise((resolve) => setImmediate(resolve))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等到条件成立（轮询）；超时抛错，免得断言挂死。 */
async function until(condition, what = "condition", loops = 400) {
  for (let i = 0; i < loops && !condition(); i++) await tick()
  assert.ok(condition(), `等不到：${what}`)
}

function sseRes(chunks) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: SSE })
}

/** 由测试控制何时吐数据、何时结束的上游流：不 close 就一直占着车道。 */
function heldStream() {
  const state = { cancelled: false }
  let controller = null
  const stream = new ReadableStream({
    start(c) {
      controller = c
    },
    cancel() {
      state.cancelled = true
    },
  })
  return {
    state,
    res: new Response(stream, { status: 200, headers: SSE }),
    push: (text) => controller.enqueue(enc(text)),
    close: () => controller.close(),
  }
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

// ── 车道表（纯逻辑）──────────────────────────────────────────────────

test("车道空闲立即放行；上一个没放行时第二个一直等", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const release1 = await gate.acquire("a\0m")
  let second = null
  const pending2 = gate.acquire("a\0m").then((release) => {
    second = release
  })
  await tick()
  assert.equal(second, null, "第一个还占着车道")
  release1()
  await pending2
  assert.equal(typeof second, "function")
})

test("间隔：上一个放行后，下一个要等够 spacingMs 才开始", async () => {
  const spacingMs = 150
  const gate = createRequestGate({ spacingMs })
  const startedAt = Date.now()
  const release1 = await gate.acquire("a\0m")
  release1() // 模拟一个刚发出去就结束的响应
  const release2 = await gate.acquire("a\0m")
  const waited = Date.now() - startedAt
  release2()
  assert.ok(waited >= spacingMs - 20, `应等够间隔：实际 ${waited}ms`)
  assert.ok(waited < spacingMs + 500, `不该多等：实际 ${waited}ms`)
})

test("FIFO：排队的请求按先来后到放行，一次只放一个", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const order = []
  const releases = []
  const releaseFirst = await gate.acquire("k")
  const waiters = [1, 2, 3].map((n) =>
    gate.acquire("k").then((release) => {
      order.push(n)
      releases.push(release)
    }),
  )
  await tick()
  assert.deepEqual(order, [])
  releaseFirst()
  await waiters[0]
  assert.deepEqual(order, [1])
  releases[0]()
  await waiters[1]
  assert.deepEqual(order, [1, 2])
  releases[1]()
  await waiters[2]
  assert.deepEqual(order, [1, 2, 3])
})

test("不同 (账号, 模型) 互不阻塞", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const held = await gate.acquire("a\0m1")
  const otherModel = await gate.acquire("a\0m2")
  const otherAccount = await gate.acquire("b\0m1")
  assert.equal(typeof otherModel, "function")
  assert.equal(typeof otherAccount, "function")
  held()
  otherModel()
  otherAccount()
})

test("release 只算一次：重复调用不会一次放两个", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const release1 = await gate.acquire("k")
  let went = 0
  const second = gate.acquire("k").then((release) => {
    went++
    return release
  })
  const third = gate.acquire("k").then((release) => {
    went++
    return release
  })
  release1()
  release1()
  release1()
  await tick()
  assert.equal(went, 1, "一次 release 只放一个")
  ;(await second)()
  await third
  assert.equal(went, 2)
})

test("排队中调用方取消 → AbortError，并离开队列（之后放行不会把车道交给它）", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const release1 = await gate.acquire("k")
  const controller = new AbortController()
  const cancelled = gate.acquire("k", { signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, { name: "AbortError" })
  // 被取消的请求必须已经不在队列里：否则下一个 release 会把车道交给一个没人要的请求
  const third = gate.acquire("k")
  release1()
  const release3 = await third
  release3()
})

test("入队前 signal 已取消 → 直接 AbortError，不占车道", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(gate.acquire("k", { signal: controller.signal }), { name: "AbortError" })
  const release = await gate.acquire("k")
  release()
})

test("排队超过 maxWaitMs → TimeoutError，并离开队列", async () => {
  const gate = createRequestGate({ spacingMs: 0, maxWaitMs: 40 })
  const release1 = await gate.acquire("k")
  await assert.rejects(gate.acquire("k"), { name: "TimeoutError", code: "ERR_SERIAL_QUEUE_TIMEOUT" })
  const third = gate.acquire("k")
  release1()
  const release3 = await third
  release3()
})

// ── 「响应被读完才放行」的包装 ────────────────────────────────────────

test("读到末尾才放行；只读一半不放", async () => {
  let released = 0
  const res = releaseWhenConsumed(sseRes(["data: 1\n\n", "data: 2\n\n"]), () => released++)
  const reader = res.body.getReader()
  await reader.read()
  assert.equal(released, 0)
  await reader.read()
  assert.equal(released, 0)
  assert.equal((await reader.read()).done, true)
  assert.equal(released, 1)
})

test("字节原样透传（流式与非流式），响应头保留", async () => {
  const text = 'data: {"choices":[]}\n\ndata: [DONE]\n\n'
  const out = releaseWhenConsumed(sseRes([text.slice(0, 10), text.slice(10)]), () => {})
  assert.equal(await readAll(out.body), text)
  const json = new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
  const out2 = releaseWhenConsumed(json, () => {})
  assert.equal(await out2.text(), '{"ok":true}')
  assert.equal(out2.headers.get("content-type"), "application/json")
})

test("调用方取消 → 放行，并取消上游", async () => {
  const upstream = heldStream()
  let released = 0
  const out = releaseWhenConsumed(upstream.res, () => released++)
  const reader = out.body.getReader()
  const first = reader.read()
  upstream.push("data: 1\n\n")
  await first
  assert.equal(released, 0)
  await reader.cancel()
  assert.equal(released, 1)
  assert.equal(upstream.state.cancelled, true)
})

test("上游流出错 → 错误原样交给调用方，并放行", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc("a"))
      controller.error(new Error("boom"))
    },
  })
  let released = 0
  const out = releaseWhenConsumed(new Response(stream, { status: 200 }), () => released++)
  await assert.rejects(readAll(out.body), /boom/)
  assert.equal(released, 1)
})

test("调用方 signal 取消 → 放行，并取消上游", async () => {
  const upstream = heldStream()
  let released = 0
  const controller = new AbortController()
  const out = releaseWhenConsumed(upstream.res, () => released++, { signal: controller.signal })
  const reader = out.body.getReader()
  const first = reader.read()
  upstream.push("data: 1\n\n")
  await first
  assert.equal(released, 0)
  controller.abort()
  assert.equal(released, 1)
  assert.equal(upstream.state.cancelled, true)
})

test("调用方拿到响应却长时间不读 → 到点先放车道，之后仍能继续读", async () => {
  const upstream = heldStream()
  let released = 0
  const out = releaseWhenConsumed(upstream.res, () => released++, { idleMs: 40 })
  const reader = out.body.getReader()
  const first = reader.read()
  upstream.push("data: 1\n\n")
  await first
  assert.equal(released, 0)
  await sleep(150)
  assert.equal(released, 1, "一直不读就把车道放掉")
  const rest = reader.read()
  upstream.push("data: 2\n\n")
  upstream.close()
  assert.equal(new TextDecoder().decode((await rest).value), "data: 2\n\n")
  assert.equal((await reader.read()).done, true)
})

test("没有 body 的响应 → 立刻放行、原对象交回", () => {
  const res = new Response(null, { status: 200 })
  let released = 0
  assert.equal(releaseWhenConsumed(res, () => released++), res)
  assert.equal(released, 1)
})

// ── 聊天通道里的串行 ─────────────────────────────────────────────────

const tokenManager = () => ({ async getBearer() { return "TOKEN" }, invalidate() {} })

/** 挂一个聊天通道：calls 记录每次上游调用的时刻与模型。 */
function chat({ queue, serial, spacingMs = 60, maxWaitMs = 60_000 } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ at: Date.now(), model: JSON.parse(init.body).model })
    const next = queue.shift()
    return typeof next === "function" ? next(url, init) : next
  }
  const fetch = createChatFetch({
    tokenManager: tokenManager(),
    deviceId: DEVICE,
    accountId: ACCT,
    creds: CREDS,
    fetchImpl: impl,
    wafRetryDelayMs: 1,
    getRequestSerial: () => serial === true,
    requestGate: createRequestGate({ spacingMs, maxWaitMs }),
  })
  const run = (model = "model-text", init = {}) =>
    fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true }),
      ...init,
    })
  return { calls, run }
}

test("开关关：两个并发请求都立刻到上游，Response 原对象交回", async () => {
  const a = sseRes(["data: a\n\n"])
  const b = sseRes(["data: b\n\n"])
  const { calls, run } = chat({ queue: [a, b], serial: false })
  const [resA, resB] = await Promise.all([run(), run()])
  assert.equal(calls.length, 2)
  assert.equal(resA, a)
  assert.equal(resB, b)
})

test("开关开：第一个响应被读完之前，第二个请求不发给上游；读完且间隔够了才发", async () => {
  const first = heldStream()
  const { calls, run } = chat({ queue: [first.res, sseRes(["data: second\n\n"])], serial: true, spacingMs: 120 })
  const pendingFirst = run()
  await until(() => calls.length === 1, "第一个请求发出")
  const startedAt = calls[0].at

  const pendingSecond = run()
  first.push("data: first\n\n")
  const resFirst = await pendingFirst
  const reader = resFirst.body.getReader()
  const decoder = new TextDecoder()
  let firstText = decoder.decode((await reader.read()).value, { stream: true })
  await sleep(30)
  assert.equal(calls.length, 1, "第一个还在输出，第二个不能发")

  first.close()
  assert.equal((await reader.read()).done, true) // 读完 → 放行
  const resSecond = await pendingSecond
  assert.equal(calls.length, 2)
  assert.ok(calls[1].at - startedAt >= 100, `相邻请求间隔应不小于 spacing：实际 ${calls[1].at - startedAt}ms`)
  assert.equal(await readAll(resSecond.body), "data: second\n\n")
  assert.equal(firstText, "data: first\n\n")
})

test("开关开：模型名带不带 provider 前缀，走的都是同一条车道", async () => {
  const first = heldStream()
  const { calls, run } = chat({ queue: [first.res, sseRes(["data: second\n\n"])], serial: true })
  const pendingFirst = run("dumate/model-a")
  await until(() => calls.length === 1)
  const pendingSecond = run("model-a")
  await tick()
  assert.equal(calls.length, 1, "dumate/model-a 与 model-a 是同一个模型")
  first.close()
  await readAll((await pendingFirst).body)
  await readAll((await pendingSecond).body)
  assert.equal(calls.length, 2)
})

test("开关开：不同模型各走各的车道，互不等待", async () => {
  const held = heldStream()
  const { calls, run } = chat({ queue: [held.res, sseRes(["data: b\n\n"])], serial: true })
  const pendingA = run("model-a")
  await until(() => calls.length === 1)
  const resB = await run("model-b") // 不等 A
  assert.equal(calls.length, 2)
  assert.equal(await readAll(resB.body), "data: b\n\n")
  held.close()
  await readAll((await pendingA).body)
})

test("开关开：不同账号共用一张车道表时，同名的模型也互不等待", async () => {
  const gate = createRequestGate({ spacingMs: 0 })
  const calls = []
  const impl = async (url, init) => {
    calls.push(init.headers.get("x-dumate-account-id"))
    return sseRes(["data: ok\n\n"])
  }
  const make = (accountId) =>
    createChatFetch({
      tokenManager: tokenManager(),
      deviceId: DEVICE,
      accountId,
      creds: { ...CREDS, bceAccountId: accountId },
      fetchImpl: impl,
      getRequestSerial: () => true,
      requestGate: gate,
    })
  const body = JSON.stringify({ model: "model-a", messages: [{ role: "user", content: "hi" }], stream: true })
  const [resA, resB] = await Promise.all([
    make("acct-a")(CHAT_URL, { method: "POST", body }),
    make("acct-b")(CHAT_URL, { method: "POST", body }),
  ])
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.slice().sort(), ["acct-a", "acct-b"])
  await readAll(resA.body)
  await readAll(resB.body)
})

test("开关开：非 200 响应立刻放车道，下一个请求只受间隔约束", async () => {
  const { calls, run } = chat({
    queue: [() => new Response("bad gateway", { status: 502 }), sseRes(["data: ok\n\n"])],
    serial: true,
    spacingMs: 20,
  })
  assert.equal((await run()).status, 502)
  const res = await run()
  assert.equal(calls.length, 2)
  assert.equal(await readAll(res.body), "data: ok\n\n")
})

test("开关开：排队中调用方取消 → 504，不发上游", async () => {
  const held = heldStream()
  const { calls, run } = chat({ queue: [held.res, sseRes(["data: never\n\n"])], serial: true })
  const pendingFirst = run()
  await until(() => calls.length === 1)
  const controller = new AbortController()
  const pendingSecond = run("model-text", { signal: controller.signal })
  await tick()
  controller.abort()
  const resSecond = await pendingSecond
  assert.equal(resSecond.status, 504)
  assert.equal(resSecond.headers.get("x-magpie-sign-in"), "kept", "取消不杀账号")
  assert.equal((await resSecond.json()).error.code, CODES.upstreamTimeout)
  assert.equal(calls.length, 1, "排队中被取消的请求不该发给上游")
  held.close()
  await readAll((await pendingFirst).body)
})

test("开关开：排队超时 → 504，说明是排队超时", async () => {
  const held = heldStream()
  const { calls, run } = chat({ queue: [held.res], serial: true, maxWaitMs: 40 })
  const pendingFirst = run()
  await until(() => calls.length === 1)
  const resSecond = await run()
  assert.equal(resSecond.status, 504)
  assert.match((await resSecond.json()).error.message, /排队超过/)
  assert.equal(calls.length, 1)
  held.close()
  await readAll((await pendingFirst).body)
})

test("开关开：上游抛错（网络错误）后车道不卡死，下一个请求照常", async () => {
  const { calls, run } = chat({
    queue: [() => Promise.reject(new Error("ECONNRESET")), sseRes(["data: ok\n\n"])],
    serial: true,
    spacingMs: 20,
  })
  assert.equal((await run()).status, 503)
  const res = await run()
  assert.equal(await readAll(res.body), "data: ok\n\n")
  assert.equal(calls.length, 2)
})

test("开关开：401 换 token 的重发在同一车道里，不会自己把自己堵住", async () => {
  const r401 = () => new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 })
  const { calls, run } = chat({ queue: [r401, sseRes(["data: fresh\n\n"])], serial: true })
  const res = await run()
  assert.equal(await readAll(res.body), "data: fresh\n\n")
  assert.equal(calls.length, 2)
})

test("开关开：调用方拿到响应却一直不读 → 到点放车道，后面的请求不会被永久卡住", async (t) => {
  const held = heldStream()
  const { calls, run } = chat({ queue: [held.res, sseRes(["data: next\n\n"])], serial: true })
  // 时钟和定时器一起快进：车道的间隔是按墙上时钟算的
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const resFirst = await run()
  const reader = resFirst.body.getReader()
  const first = reader.read()
  held.push("data: 1\n\n")
  await first
  await tick()
  assert.equal(calls.length, 1)

  const pendingSecond = run()
  await tick()
  assert.equal(calls.length, 1, "第一个还没读完，第二个先排队")
  t.mock.timers.tick(SLOT_IDLE_RELEASE_MS + 500) // 60 秒不读 → 放行
  t.mock.timers.tick(SERIAL_SPACING_MS + 500) // 再走完间隔
  await until(() => calls.length === 2, "第二个请求发出")
  assert.equal(await readAll((await pendingSecond).body), "data: next\n\n")
})

// ── 入口接线：卡片开关 → index.mjs → 聊天通道（走完整入口，零出站）────────
//
// 只桩掉「换网关 token」（src/token.mjs）和全局 fetch；设备 ID 走 ctx.dumate.deviceIdFor 注入缝。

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

const AUTH = { access: "cookie:bce-sessionid=FAKE-SERIAL", metadata: { kind: "cookie", bceAccountId: ACCT, source: "manual" } }
const entryBody = () =>
  JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true })

/** 插件入口给出的聊天 fetch；serial 是卡片开关的当前值。 */
async function entryLoader({ serial, fetchImpl }) {
  const original = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const ctx = {
      dumate: { deviceIdFor: async () => DEVICE },
      magpie: { option: (provider, key) => (provider === "dumate" && key === "request_serial" ? serial : undefined) },
    }
    const plugin = await DumateAuthPlugin(ctx)
    return (await plugin.auth.loader(async () => AUTH)).fetch
  } finally {
    globalThis.fetch = original
  }
}

test("入口接线 · 默认关：两个并发请求都立刻到上游", async () => {
  const seen = []
  const fetch = await entryLoader({
    serial: undefined,
    fetchImpl: async (url, init) => {
      seen.push(init)
      return sseRes(["data: x\n\n"])
    },
  })
  await Promise.all([fetch(CHAT_URL, { method: "POST", body: entryBody() }), fetch(CHAT_URL, { method: "POST", body: entryBody() })])
  assert.equal(seen.length, 2)
})

test("入口接线 · 开关开：两个并发请求上游同时只看到 1 个，间隔用默认的 6 秒", async (t) => {
  const held = heldStream()
  const seen = []
  const fetch = await entryLoader({
    serial: true,
    fetchImpl: async (url, init) => {
      seen.push(init)
      return seen.length === 1 ? held.res : sseRes(["data: second\n\n"])
    },
  })
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })

  const first = fetch(CHAT_URL, { method: "POST", body: entryBody() })
  await until(() => seen.length === 1, "第一个请求发出")
  const second = fetch(CHAT_URL, { method: "POST", body: entryBody() })
  await tick()
  assert.equal(seen.length, 1, "第一个还没结束，第二个不能发")

  const resFirst = await first
  const reader = resFirst.body.getReader()
  const chunk = reader.read()
  held.push("data: first\n\n")
  await chunk
  held.close()
  assert.equal((await reader.read()).done, true)
  await tick()
  assert.equal(seen.length, 1, "刚读完，间隔还没到")

  t.mock.timers.tick(SERIAL_SPACING_MS + 500)
  await until(() => seen.length === 2, "间隔到了才发第二个")
  assert.equal(await readAll((await second).body), "data: second\n\n")
})
