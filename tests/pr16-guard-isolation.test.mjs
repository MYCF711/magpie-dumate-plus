import test from "node:test"
import assert from "node:assert/strict"
import { createChatFetch } from "../src/chat.mjs"
import { createRequestGate, SERIAL_SPACING_MS, SLOT_IDLE_RELEASE_MS } from "../src/request-gate.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"

// 维护者补的哨兵（PR #16 第四项「同账号同模型串行」的车道隔离）。
// 作者原有测试集中在「车道本身」与「入口接线」；这里补三件事：
//   ① 车道键是 (账号, 模型)，不同账号 / 不同模型必须并行 —— 否则等于给全站上了串行；
//   ② 同账号同模型必须真的排队（默认间隔用常量断言，行为用注入的小间隔验，避免测试跑 6 秒）；
//   ③ 不传 requestGate 时整项静默退化 —— 钉住「入口必须注入」，防止 index 那根线被删掉还全绿。

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`

function tm() {
  return { async getBearer() { return "TOKEN" }, invalidate() {} }
}

function sseRes() {
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'))
        c.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

/** 挂一个聊天通道：串行开关开，车道表由调用方给（默认小间隔，测试才跑得快）。 */
function chat({ accountId, gate = createRequestGate({ spacingMs: 120, maxWaitMs: 5_000 }) } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, model: JSON.parse(init.body).model })
    return sseRes()
  }
  const fetch = createChatFetch({
    tokenManager: tm(),
    deviceId: DEVICE,
    accountId,
    creds: { cookieHeader: `fake-${accountId}`, csrftoken: "csrf", bceAccountId: accountId },
    fetchImpl: impl,
    getRequestSerial: () => true,
    requestGate: gate,
  })
  const body = (model) => JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true })
  const run = (model, init = {}) => fetch(CHAT_URL, { method: "POST", body: body(model), ...init })
  return { calls, run }
}

const drain = (res) => res.text()

test("PR#16 哨兵：默认间隔常量是 6 秒、车道空闲释放是 60 秒", () => {
  assert.equal(SERIAL_SPACING_MS, 6_000)
  assert.equal(SLOT_IDLE_RELEASE_MS, 60_000)
})

test("PR#16 哨兵：不同账号的请求走不同车道，必须并行", async () => {
  // 两个账号共用同一张车道表（index 里就是一张表），键不同就不该互相阻塞。
  const gate = createRequestGate({ spacingMs: 5_000, maxWaitMs: 5_000 })
  const a = chat({ accountId: "acct-A", gate })
  const b = chat({ accountId: "acct-B", gate })
  const started = Date.now()
  const [ra, rb] = await Promise.all([a.run("model-text"), b.run("model-text")])
  const elapsed = Date.now() - started
  assert.equal(ra.status, 200)
  assert.equal(rb.status, 200)
  assert.equal(a.calls.length, 1)
  assert.equal(b.calls.length, 1)
  assert.ok(elapsed < 1_000, `不同账号应并行，实际 ${elapsed}ms`)
})

test("PR#16 哨兵：同账号不同模型的请求走不同车道，必须并行", async () => {
  const gate = createRequestGate({ spacingMs: 5_000, maxWaitMs: 5_000 })
  const a = chat({ accountId: "acct-A", gate })
  const started = Date.now()
  const [r1, r2] = await Promise.all([a.run("model-text"), a.run("glm-54")])
  const elapsed = Date.now() - started
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(a.calls.length, 2)
  assert.ok(elapsed < 1_000, `同账号不同模型应并行，实际 ${elapsed}ms`)
})

test("PR#16 哨兵：同账号同模型必须排队（第二个要等第一个读完）", async () => {
  const gate = createRequestGate({ spacingMs: 80, maxWaitMs: 5_000 })
  const a = chat({ accountId: "acct-A", gate })

  // 第一个请求拿到响应但**先不读**：车道仍被占着，第二个必须等到第一个读完（或 60s 空闲释放）。
  const r1 = await a.run("model-text")
  const pending = a.run("model-text")
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(a.calls.length, 1, "第一个还没读完，第二个不能发")

  await drain(r1) // 读完 → 放行
  const r2 = await pending
  assert.equal(r2.status, 200)
  assert.equal(a.calls.length, 2)
  await drain(r2)
})

test("PR#16 哨兵：排队中被调用方取消 → 不发上游、落 504", async () => {
  const gate = createRequestGate({ spacingMs: 80, maxWaitMs: 5_000 })
  const a = chat({ accountId: "acct-A", gate })
  const r1 = await a.run("model-text")
  const ctl = new AbortController()
  const pending = a.run("model-text", { signal: ctl.signal })
  await new Promise((r) => setTimeout(r, 100))
  ctl.abort()
  const r2 = await pending
  assert.equal(r2.status, 504, "取消沿用聊天通道现有的超时出口")
  assert.equal(a.calls.length, 1, "排队中被取消的请求不该发给上游")
  await drain(r1)
})

test("PR#16 哨兵：不传 requestGate 时整项静默退化（入口必须注入）", async () => {
  // index.mjs 是唯一注入点。这条把「删掉那行注入还全绿」钉住：
  // 不传 requestGate → 开关开着也不排队（行为等同关闭），所以入口漏注入不会被功能测试发现。
  const calls = []
  const fetch = createChatFetch({
    tokenManager: tm(),
    deviceId: DEVICE,
    accountId: "acct-A",
    creds: { cookieHeader: "fake-A", csrftoken: "csrf", bceAccountId: "acct-A" },
    fetchImpl: async (url, init) => {
      calls.push(init)
      return sseRes()
    },
    getRequestSerial: () => true,
    // 故意不传 requestGate
  })
  const body = JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true })
  const started = Date.now()
  await Promise.all([
    fetch(CHAT_URL, { method: "POST", body }),
    fetch(CHAT_URL, { method: "POST", body }),
  ])
  assert.equal(calls.length, 2)
  assert.ok(Date.now() - started < 1_000, "没有车道表 → 两个请求都直接发上游（这是入口漏注入的症状）")
})
