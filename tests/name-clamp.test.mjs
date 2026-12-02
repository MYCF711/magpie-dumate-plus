// tests/name-clamp.test.mjs —— issue #3：历史里超长 tool_use 名打死整轮 /compact
// 上游硬限 128（code=string_above_max_length）；映射走 id 不靠 name，所以截断安全。

import test from "node:test"
import assert from "node:assert/strict"

import { clampName, clampBodyNames, NAME_MAX } from "../src/name-clamp.mjs"

const LONG = "a".repeat(200)

test("clampName：≤128 原样返回 undefined（调用方据此保持零拷贝）", () => {
  assert.equal(clampName("short"), undefined)
  assert.equal(clampName("x".repeat(128)), undefined)
})

test("clampName：超长截到 128 且带哈希后缀", () => {
  const out = clampName(LONG)
  assert.equal(out.length, NAME_MAX)
  assert.match(out, /_[0-9a-f]{8}$/)
})

test("clampName：两个不同的长名不会截成同一个（防工具名撞车）", () => {
  const a = clampName("a".repeat(200))
  const b = clampName("a".repeat(199) + "b")
  assert.notEqual(a, b)
})

test("clampName：同输入幂等；去零宽/控制字符", () => {
  const once = clampName(LONG)
  assert.equal(clampName(once), undefined, "已归一化的值不该再被改")
  assert.equal(clampName("ab\u200bcd"), "abcd")
})

test("clampBodyNames：Anthropic 形态 tool_use.name 被归一化（issue #3 最小复现）", () => {
  const body = {
    model: "gpt-6-2-astra",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_x", name: LONG, input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_x", content: "ok" }] },
    ],
  }
  const r = clampBodyNames(body)
  assert.equal(r.changed, true)
  const name = body.messages[1].content[0].name
  assert.equal(name.length, NAME_MAX)
  assert.equal(body.messages[1].content[0].id, "call_x", "id 必须原样，映射靠它")
  assert.equal(body.messages[2].content[0].tool_use_id, "call_x", "tool_result 的映射键不动")
})

test("clampBodyNames：chat 形态 tool_calls[].function.name 也归一化", () => {
  const body = {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: LONG, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
  }
  clampBodyNames(body)
  assert.equal(body.messages[1].tool_calls[0].function.name.length, NAME_MAX)
  assert.equal(body.messages[2].tool_call_id, "c1")
})

test("clampBodyNames：Responses 形态 input[] 的 name 也归一化", () => {
  const body = { input: [{ type: "message", role: "user", name: LONG, content: [{ type: "input_text", text: "hi" }] }] }
  clampBodyNames(body)
  assert.equal(body.input[0].name.length, NAME_MAX)
})

test("clampBodyNames：绝不改 tools[].function.name / tool_choice（工具目录改名=工具全废）", () => {
  const body = {
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: LONG, description: "d", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: LONG } },
  }
  const r = clampBodyNames(body)
  assert.equal(r.changed, false)
  assert.equal(body.tools[0].function.name, LONG)
  assert.equal(body.tool_choice.function.name, LONG)
})

test("clampBodyNames：无 name 或都是短名时不动（零拷贝）", () => {
  const body = { messages: [{ role: "user", content: "hi" }, { role: "assistant", name: "ok", content: "y" }] }
  assert.deepEqual(clampBodyNames(body), { changed: false, clamped: 0 })
})

test("clampBodyNames：畸形入参不抛", () => {
  for (const bad of [null, undefined, 42, "str", []]) {
    assert.deepEqual(clampBodyNames(bad), { changed: false, clamped: 0 })
  }
})
