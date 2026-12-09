// tests/tool-shape.test.mjs —— 工具定义修形 + 400/422 自愈重发；全部离线，假凭证
//
// 底线：这是「被拒后的兜底重发」，不是默认改写。
//   · 上游没拒（200）→ 请求一个字节都不经过这里；
//   · 上游拒了但请求没带工具 / 文案不沾边 → 原对象透传，不重发；
//   · 重发仍被拒 → 如实返回，不无限重试。

import test from "node:test"
import assert from "node:assert/strict"

import { createChatFetch } from "../src/chat.mjs"
import { fixSchema, fixTool, fixToolCall, fixToolShape, looksLikeToolShapeIssue } from "../src/tool-shape.mjs"
import { GATEWAY_BASE } from "../src/context.mjs"

const CHAT_URL = `${GATEWAY_BASE}/chat/completions`
const DEVICE = `1|windows.${"56".repeat(32)}`
const ACCT = "acct-shape"
const CREDS = { cookieHeader: "bce-sessionid=FAKE-SHAPE", csrftoken: "csrf", bceAccountId: ACCT }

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

function sseRes() {
  return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

function refusal(status, payload) {
  return new Response(JSON.stringify(payload), { status })
}

const SHAPE_400 = () =>
  refusal(400, {
    code: "malformed_json",
    message: 'Invalid request: tools.function.parameters.type must be "object", got None',
  })

const TOOLS = [
  {
    type: "function",
    function: { name: "lookup", description: "查一下", parameters: { properties: { q: { type: "string" } } } },
  },
]

/** 挂一个聊天通道：calls 记录每次上游调用的快照（请求体与授权头取调用当时的值）。 */
function chat({ queue, tokens, wafRetryDelayMs = 1 } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, body: init.body, authorization: new Headers(init.headers).get("authorization") })
    return queue.shift()
  }
  const fetch = createChatFetch({
    tokenManager: tm({ tokens }),
    deviceId: DEVICE,
    accountId: ACCT,
    creds: CREDS,
    fetchImpl: impl,
    wafRetryDelayMs,
  })
  const run = (body) =>
    fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "model-text", messages: [{ role: "user", content: "hi" }], stream: true, ...body }),
    })
  return { calls, run }
}

/** 只看修完后的 tools。 */
const shapeOf = (tools) => JSON.parse(fixToolShape(JSON.stringify({ model: "m", messages: [], tools })).text).tools

// ── 纯函数 ───────────────────────────────────────────────────────────

test("顶层 parameters 必须是 object + properties", () => {
  const fn = (parameters) => shapeOf([{ type: "function", function: { name: "f", parameters } }])[0].function
  assert.deepEqual(fn({ properties: { a: { type: "string" } } }).parameters, { type: "object", properties: { a: { type: "string" } } })
  assert.deepEqual(fn(true).parameters, { type: "object", properties: {} }, "布尔 schema")
  assert.deepEqual(fn(undefined).parameters, { type: "object", properties: {} }, "没给 parameters")
  assert.deepEqual(fn({ type: "string" }).parameters, { type: "object", properties: {} }, "顶层写成了 string")
  assert.deepEqual(fn({ type: ["object", "null"] }).parameters, { type: "object", properties: {} }, "type 是数组")
})

test("嵌套 schema：type 数组收敛、缺 type 按结构推断、布尔兜底、required 只留字符串", () => {
  const parameters = {
    type: ["object", "null"],
    properties: {
      a: { type: ["string", "null"] },
      b: { properties: { x: { type: "number" } } },
      c: { items: { type: "boolean" } },
      d: { enum: ["x", "y"] },
      e: true,
      f: { required: [1, "ok"] },
      g: { type: ["null"] },
    },
    required: ["a", 2],
  }
  assert.deepEqual(
    shapeOf([{ type: "function", function: { name: "f", parameters } }])[0].function.parameters,
    {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "object", properties: { x: { type: "number" } } },
        c: { type: "array", items: { type: "boolean" } },
        d: { type: "string", enum: ["x", "y"] },
        e: { type: "object", properties: {} },
        f: { type: "object", required: ["ok"] },
        g: { type: "string" },
      },
      required: ["a"],
    },
  )
  assert.deepEqual(fixSchema({ type: "string", properties: { a: {} } }), { type: "string" }, "不是 object 却带 properties")
  assert.deepEqual(fixSchema({ required: "oops" }), { type: "string" }, "required 全是非字符串 → 删")
})

test("不猜 $ref 的类型，也不删带约束的键", () => {
  const parameters = {
    type: "object",
    properties: { a: { type: "integer", exclusiveMinimum: 0 }, b: { $ref: "#/$defs/T" } },
    $defs: { T: { type: "string" } },
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
    examples: [1],
  }
  assert.deepEqual(fixSchema(parameters), parameters)
})

test("历史 tool_calls 的 arguments 必须是字符串", () => {
  const call = (arguments_) => ({ id: "c1", type: "function", function: { name: "f", arguments: arguments_ } })
  assert.deepEqual(fixToolCall(call({ q: "x" })), call('{"q":"x"}'))
  assert.deepEqual(fixToolCall(call(null)), call("{}"))
  assert.deepEqual(fixToolCall(call(undefined)), call("{}"))
  const already = call('{"q":"x"}')
  assert.equal(fixToolCall(already), already, "已经是字符串 → 同一个对象")
})

test("空 tools 连同 tool_choice 一起删；parallel_tool_calls 删", () => {
  const fixed = JSON.parse(fixToolShape(JSON.stringify({ tools: [], tool_choice: "auto", parallel_tool_calls: false, messages: [] })).text)
  assert.equal("tools" in fixed, false)
  assert.equal("tool_choice" in fixed, false)
  assert.equal("parallel_tool_calls" in fixed, false)
})

test("已经合规的请求原文本返回；内建工具、坏 JSON、非对象都不动", () => {
  const ok = JSON.stringify({
    tools: [{ type: "function", function: { name: "f", strict: true, parameters: { type: "object", properties: { q: { type: "string" } } } } }],
    messages: [{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }],
  })
  assert.deepEqual(fixToolShape(ok), { text: ok, changed: false })
  // 这条会被改（空 tools），只用来证明内建工具本身没被动
  const builtin = JSON.stringify({ tools: [{ type: "web_search" }], parallel_tool_calls: true })
  assert.deepEqual(JSON.parse(fixToolShape(builtin).text).tools, [{ type: "web_search" }])
  for (const bad of ["not json", "[1,2]", "", undefined]) {
    assert.deepEqual(fixToolShape(bad), { text: bad, changed: false })
  }
})

test("fixTool：strict 非布尔删；没有 function 的工具不动", () => {
  const builtin = { type: "web_search" }
  assert.equal(fixTool(builtin), builtin)
  const fixed = fixTool({ type: "function", function: { name: "f", strict: "yes", parameters: { type: "object" } } })
  assert.equal("strict" in fixed.function, false)
  assert.deepEqual(fixed.function.parameters, { type: "object", properties: {} })
})

test("looksLikeToolShapeIssue：工具/形状类文案才算，内容风控与业务错误不算", () => {
  for (const text of [
    'tools.function.parameters.type must be "object"',
    "Invalid request: tools.function.parameters.type must be \"object\"",
    "Invalid Argument",
    "invalid-argument",
    "工具参数不合法",
  ]) {
    assert.equal(looksLikeToolShapeIssue(text), true, text)
  }
  // 光有泛泛的错误码不算：带工具的「max_tokens 过大」也是 invalid_request，重发白搭
  for (const text of ["invalid_request", "AuditFailed", "暂时无法回答此问题", "余额不足，请充值", "", null]) {
    assert.equal(looksLikeToolShapeIssue(text), false, String(text))
  }
})

// ── 聊天通道里的兜底重发 ─────────────────────────────────────────────

test("上游没拒（200）→ 请求一个字节都不经过修形", async () => {
  const { calls, run } = chat({ queue: [sseRes()] })
  const res = await run({ tools: TOOLS })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].body).tools[0].function.parameters.type, undefined, "默认绝不改工具 schema")
})

test("带工具的请求被 400 拒 → 修形后重发一次成功", async () => {
  const { calls, run } = chat({ queue: [SHAPE_400(), sseRes()] })
  const res = await run({ tools: TOOLS })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  const first = JSON.parse(calls[0].body)
  const second = JSON.parse(calls[1].body)
  assert.equal(first.tools[0].function.parameters.type, undefined, "第一次照原样发")
  assert.equal(second.tools[0].function.parameters.type, "object", "第二次才是修过的")
  assert.deepEqual(second.messages, first.messages, "其余内容不动")
})

test("请求没带工具 → 不重发，原对象透传", async () => {
  const r = SHAPE_400()
  const { calls, run } = chat({ queue: [r] })
  assert.equal(await run({}), r)
  assert.equal(calls.length, 1)
})

test("带工具但上游说的是业务错误 → 走原有分流，不重发", async () => {
  for (const [status, message, mapped] of [
    [400, "余额不足", 402],
    [422, "模型不存在", 404],
    [400, "AuditFailed：暂时无法回答此问题", 400],
  ]) {
    const { calls, run } = chat({ queue: [refusal(status, { error: { message } })] })
    const res = await run({ tools: TOOLS })
    assert.equal(res.status, mapped, message)
    assert.equal(calls.length, 1, message)
  }
})

test("重发仍被拒 → 如实返回这次的错误，不发第三次", async () => {
  const { calls, run } = chat({ queue: [SHAPE_400(), refusal(400, { code: "malformed_json", message: "Invalid request: still bad" })] })
  const res = await run({ tools: TOOLS })
  assert.equal(res.status, 400)
  assert.equal(calls.length, 2)
})

test("422 Invalid Argument 同样自愈", async () => {
  const { calls, run } = chat({ queue: [refusal(422, { code: "invalid_argument", message: "Invalid Argument" }), sseRes()] })
  const res = await run({ tools: TOOLS, parallel_tool_calls: false })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal("parallel_tool_calls" in JSON.parse(calls[1].body), false)
})

test("401 刷新 token 后的 400 也走一次修形，且用新 token", async () => {
  const r401 = refusal(401, { error: { message: "unauthorized" } })
  const { calls, run } = chat({ queue: [r401, SHAPE_400(), sseRes()], tokens: ["old", "fresh"] })
  const res = await run({ tools: TOOLS })
  assert.equal(res.status, 200)
  assert.deepEqual(calls.map((call) => call.authorization), ["Bearer old", "Bearer fresh", "Bearer fresh"])
  assert.equal(JSON.parse(calls[2].body).tools[0].function.parameters.type, "object")
})

test("WAF 403 重发后又被 400 拒 → 接着修形重发（两种兜底可以接续）", async () => {
  const waf = new Response("<html>site owner has blocked access</html>", { status: 403 })
  const { calls, run } = chat({ queue: [waf, SHAPE_400(), sseRes()] })
  const res = await run({ tools: TOOLS })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 3)
})
