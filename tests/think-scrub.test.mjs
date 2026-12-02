// tests/think-scrub.test.mjs —— issue #1：<think> 推理文本剥离
// 状态机跨分片 / SSE 帧重写 / chat.mjs 门控与零消费契约。
// 全部离线；假凭证。

import test from "node:test"
import assert from "node:assert/strict"

import { createThinkScrubber, scrubThinkSSE } from "../src/think-scrub.mjs"
import { createChatFetch } from "../src/chat.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const CREDS = { cookieHeader: "bce-sessionid=FAKE", bceAccountId: "acct" }

function tm() {
  return {
    async getBearer() {
      return "TOKEN"
    },
    invalidate() {},
  }
}

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

function delta(content) {
  return { choices: [{ index: 0, delta: { content } }] }
}

function streamOf(parts) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(typeof p === "string" ? enc.encode(p) : p)
      c.close()
    },
  })
}

async function readAll(stream) {
  return new Response(stream).text()
}

// ── 状态机 ───────────────────────────────────────────────────────────

test("状态机：整段 <think> 剥离，前后正文保留", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("a<think>secret</think>b", true), "ab")
})

test("状态机：开始标签跨 chunk（<thi + nk>）", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("<thi"), "")
  assert.equal(s.push("nk>secret</think>hello"), "hello")
})

test("状态机：结束标签跨 chunk（</thi + nk>）", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("<think>secret</thi"), "")
  assert.equal(s.push("nk>ok", true), "ok")
})

test("状态机：未闭合 <think> 丢弃到流尾", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("before<think>sec"), "before")
  assert.equal(s.push("ret"), "")
  assert.equal(s.push("", true), "")
})

test("状态机：落单 </think> 也剥离", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("a</think>b", true), "ab")
})

test("状态机：普通文本原样、不误伤尖括号", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("1 < 2 and x > y", true), "1 < 2 and x > y")
})

test("状态机：think 结束后后续正文恢复", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("<think>hidden</think>hi"), "hi")
  assert.equal(s.push(" there", true), " there")
})

// ── SSE 层 ───────────────────────────────────────────────────────────

test("SSE：剥离 delta.content 并保留其它字段与 [DONE]", async () => {
  const raw = [
    sseFrame({ choices: [{ index: 0, delta: { role: "assistant" } }] }),
    sseFrame({ choices: [{ index: 0, delta: { content: "<think>plan</think>answer" } }] }),
    "data: [DONE]\n\n",
  ]
  const text = await readAll(scrubThinkSSE(streamOf(raw)))
  assert.ok(!text.includes("<think>"), "标签必须消失")
  assert.ok(!text.includes("plan"), "标签内文本必须消失")
  assert.ok(text.includes('"content":"answer"'), "正文保留")
  assert.ok(text.includes('"role":"assistant"'), "其它字段不动")
  assert.ok(text.includes("data: [DONE]"), "[DONE] 原样")
})

test("SSE：跨帧状态机（<thi + nk> 分在两个 data 帧）", async () => {
  const raw = sseFrame(delta("<thi")) + sseFrame(delta("nk>secret</think>ok"))
  const text = await readAll(scrubThinkSSE(streamOf(raw)))
  assert.ok(!text.includes("<think>"))
  assert.ok(!text.includes("secret"))
  assert.ok(text.includes('"content":"ok"'))
})

test("SSE：非 data 行 / 非 JSON / usage 帧原样", async () => {
  const raw = [
    ": keep-alive\n\n",
    "event: ping\ndata: {not json}\n\n",
    sseFrame({ choices: [], usage: { total_tokens: 3 } }),
  ].join("")
  assert.equal(await readAll(scrubThinkSSE(streamOf(raw))), raw)
})

test("SSE：UTF-8 多字节被网络 chunk 切开也不乱码", async () => {
  const bytes = new TextEncoder().encode(sseFrame(delta("<think>推理</think>正文")))
  const cut = bytes.indexOf(0xe6) + 1 // 切在第一个中文字符的中间
  const text = await readAll(scrubThinkSSE(streamOf([bytes.slice(0, cut), bytes.slice(cut)])))
  assert.ok(text.includes("正文"))
  assert.ok(!text.includes("推理"))
})

test("SSE：末帧没有空行结尾也能处理（flush）", async () => {
  const raw = `data: ${JSON.stringify(delta("<think>x</think>tail"))}` // 无 \n\n
  const text = await readAll(scrubThinkSSE(streamOf([raw])))
  assert.ok(text.includes('"content":"tail"'))
  assert.ok(!text.includes("<think>"))
})

// ── chat.mjs 集成：门控与契约 ────────────────────────────────────────

function sseRes(chunks) {
  return new Response(streamOf(chunks), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

function chatFetchReturning(res) {
  return createChatFetch({
    tokenManager: tm(),
    deviceId: "dev",
    accountId: "acct",
    creds: CREDS,
    fetchImpl: async () => res,
  })
}

async function post(fetchChat, model) {
  const body = JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true })
  return fetchChat(CHAT_URL, { method: "POST", body })
}

test("chat：门控模型 gpt-6-1-sol 的 SSE 被剥离", async () => {
  const upstream = sseRes([sseFrame(delta("<think>plan</think>ok"))])
  const res = await post(chatFetchReturning(upstream), "gpt-6-1-sol")
  assert.notEqual(res, upstream, "门控模型必须包新 Response")
  const text = await res.text()
  assert.ok(!text.includes("<think>"))
  assert.ok(text.includes('"content":"ok"'))
})

test("chat：门控模型 gpt-6-2-astra 同样生效", async () => {
  const upstream = sseRes([sseFrame(delta("<think>x</think>y"))])
  const text = await (await post(chatFetchReturning(upstream), "gpt-6-2-astra")).text()
  assert.ok(!text.includes("<think>"))
  assert.ok(text.includes('"content":"y"'))
})

test("chat：非门控模型原样返回、流零消费（直通契约保持）", async () => {
  let pulls = 0
  const stream = new ReadableStream(
    {
      pull(c) {
        pulls++
        c.enqueue(new TextEncoder().encode(sseFrame(delta("hi"))))
        c.close()
      },
    },
    { highWaterMark: 0 },
  )
  const upstream = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await post(chatFetchReturning(upstream), "model-text")
  assert.equal(res, upstream, "非门控模型必须原对象透传")
  assert.equal(pulls, 0, "fetch 里绝不读流")
})

test("chat：门控模型的非 SSE JSON 响应也清洗（空 choices 原样返回）", async () => {
  const upstream = new Response(JSON.stringify({ choices: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
  const res = await post(chatFetchReturning(upstream), "gpt-6-1-sol")
  // 无可剥离内容时按原文本重建（不改变语义），但不再是同一引用
  assert.deepEqual(await res.json(), { choices: [] })
})

// ── 加固回归（2026-12-02 独立对抗测试）──────────────────────────────

test("加固：大写 <THINK> / </THINK> 也剥离", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("a<THINK>s</THINK>b", true), "ab")
})

test("加固：标签带空格/属性（<think >、</think class=…>）也剥离", () => {
  const s1 = createThinkScrubber()
  assert.equal(s1.push("a<think >s</think >b", true), "ab")
  const s2 = createThinkScrubber()
  assert.equal(s2.push('a<think class="x">s</think class="x">b', true), "ab")
})

test("加固：推理段内再出现 <think> 不提前收尾", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("a<think>x<think>y</think>b", true), "ab")
})

test("加固：大写标签跨 chunk（<THI + NK>…</THI + NK>）", () => {
  const s = createThinkScrubber()
  assert.equal(s.push("<THI"), "")
  assert.equal(s.push("NK>sec</THI"), "")
  assert.equal(s.push("NK>ok", true), "ok")
})

test("门控：model 带 provider 前缀（dumate/gpt-6-1-sol）同样剥离", async () => {
  const upstream = sseRes([sseFrame(delta("<think>plan</think>ok"))])
  const text = await (await post(chatFetchReturning(upstream), "dumate/gpt-6-1-sol")).text()
  assert.ok(!text.includes("<think>"), "带前缀也必须剥离")
  assert.ok(text.includes('"content":"ok"'))
})

test("加固：非流式 JSON 响应的 message.content 也剥离", async () => {
  const upstream = new Response(
    JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "<think>x</think>真话" } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const res = await post(chatFetchReturning(upstream), "gpt-6-1-sol")
  const body = await res.json()
  assert.equal(body.choices[0].message.content, "真话")
})

test("加固：非门控模型的 JSON 响应仍原对象透传（零消费）", async () => {
  const upstream = new Response(
    JSON.stringify({ choices: [{ index: 0, message: { content: "<think>x</think>真" } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
  const res = await post(chatFetchReturning(upstream), "model-text")
  assert.equal(res, upstream, "非门控必须原对象")
})
