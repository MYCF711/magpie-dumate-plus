// tests/core-reasoning.test.mjs —— v41-flash 四档映射 + 其它模型不动
// 协议：上游报告 d.4 magpie 版；lead 实测 none→无推理、high→有推理。

import test from "node:test"
import assert from "node:assert/strict"
import { normalizeReasoningBody } from "../src/reasoning.mjs"

const V41 = "deepseek-v41-flash"

function body(effort, model = V41) {
  return JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], reasoning_effort: effort })
}

test("none → 删 reasoning_effort + thinking.disabled + enable_thinking:false", () => {
  const out = JSON.parse(normalizeReasoningBody(body("none")))
  assert.equal("reasoning_effort" in out, false)
  assert.deepEqual(out.thinking, { type: "disabled" })
  assert.equal(out.enable_thinking, false)
})

test("low → reasoning_effort:high + 显式开", () => {
  const out = JSON.parse(normalizeReasoningBody(body("low")))
  assert.equal(out.reasoning_effort, "high")
  assert.deepEqual(out.thinking, { type: "enabled" })
  assert.equal(out.enable_thinking, true)
})

test("high / max → 保留原值 + 显式开", () => {
  for (const effort of ["high", "max"]) {
    const out = JSON.parse(normalizeReasoningBody(body(effort)))
    assert.equal(out.reasoning_effort, effort)
    assert.deepEqual(out.thinking, { type: "enabled" })
    assert.equal(out.enable_thinking, true)
  }
})

test("显式 effort 覆盖遗留冲突开关", () => {
  const raw = JSON.stringify({
    model: V41,
    reasoning_effort: "none",
    thinking: { type: "enabled" },
    enable_thinking: true,
  })
  const out = JSON.parse(normalizeReasoningBody(raw))
  assert.deepEqual(out.thinking, { type: "disabled" })
  assert.equal(out.enable_thinking, false)
})

test("其它模型 / 未知档位 / 无档位 → 原样返回（同引用）", () => {
  for (const raw of [
    body("none", "model-text"),
    body("none", "deepseek-v4-pro"),
    body("medium", V41),
    JSON.stringify({ model: V41, messages: [] }),
    "not json at all",
  ]) {
    assert.equal(normalizeReasoningBody(raw), raw)
  }
})

test("ArrayBuffer / TypedArray 请求体支持", () => {
  const raw = body("low")
  const ab = new TextEncoder().encode(raw).buffer
  const out = JSON.parse(normalizeReasoningBody(ab))
  assert.equal(out.reasoning_effort, "high")
  const u8 = new TextEncoder().encode(raw)
  const out2 = JSON.parse(normalizeReasoningBody(u8))
  assert.equal(out2.enable_thinking, true)
  // 非文本体原样返回
  const obj = { a: 1 }
  assert.equal(normalizeReasoningBody(obj), obj)
})

test("不含关键字的快路径不 parse（坏 JSON 也原样）", () => {
  const raw = '{"model":"model-text",,,broken'
  assert.equal(normalizeReasoningBody(raw), raw)
})