import test from "node:test"
import assert from "node:assert/strict"
import { guardResponseBody } from "../src/upstream-guard.mjs"
import { looksLikeToolShapeIssue, fixToolShape } from "../src/tool-shape.mjs"

// 维护者评审发现（PR #16）—— 两条都是「不报错、跑完测试全绿但线上会踩」那种。
//
// ① 挂起保护的空闲预算在「首个真实数据」到达时没有清零
//    模块自述：「空闲只累计「正在等上游」的时间」+「遇到真实数据清零」。
//    实现里首数据之前那段等待被 settle 进 used，而 break 出循环时没有 reset，
//    于是**首个真实数据之后的第一段读取**只拿到 `idleMs - TTFB`。
//    慢 TTFB 恰好是该开关要保护的头号场景：TTFB 合法地慢 179s（阈值 180s）之后，
//    上游按正常节奏 2s 一块吐数据，第二块就会被误判超时、在流里插错误帧。
//
// ② 400/422 重发判据把「任何 invalid request」都当成工具形状问题
//    PR 自述：「错误文案指向工具 / 参数形状」「业务 / 风控错误不重发」。
//    判据正则里有裸 `invalid request`，于是上下文超长、max_tokens 过大、超时这些
//    **业务错误**也会进入重发分支；只要请求带的工具定义恰好需要收敛，就会真的
//    多发一次上游请求（DuMate 按次扣积分），且发出去的是改过的 schema。

const enc = (t) => new TextEncoder().encode(t)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("评审①：慢 TTFB 之后的第一块后续数据必须拥有完整空闲预算（首数据要清零）", async () => {
  const idleMs = 300
  // TTFB 200ms（合法，在 300ms 预算内）→ 首块真实数据清零 → 后续每 120ms 一块
  const upstream = new ReadableStream({
    async start(c) {
      await sleep(200)
      c.enqueue(enc('data: {"n":1}\n\n'))
      await sleep(120)
      c.enqueue(enc('data: {"n":2}\n\n'))
      await sleep(120)
      c.enqueue(enc('data: {"n":3}\n\n'))
      c.close()
    },
  })
  const res = new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const guarded = await guardResponseBody(res, { idleMs, sse: true })
  const text = await guarded.text()
  assert.equal(
    /"type":"upstream_error"/.test(text),
    false,
    `首个真实数据之后的上游仍按 120ms 正常节奏吐数据，不该被判空闲超时。实收：${JSON.stringify(text)}`,
  )
  assert.equal((text.match(/data: /g) ?? []).length, 3, "三块数据都要原样到达")
})

test("评审②：非工具形状的业务 400（上下文超长 / max_tokens）不算工具形状问题", () => {
  for (const text of [
    "invalid request: context length exceeded",
    "invalid request: max_tokens too large",
    "Invalid Request: 请求超时",
  ]) {
    assert.equal(looksLikeToolShapeIssue(text), false, `${text} 是业务错误，重发只会白扣一次积分`)
  }
  // 真正的工具形状报错仍要命中
  for (const text of [
    'Invalid request: tools.function.parameters.type must be "object"',
    "false schema is not valid for parameters",
    "工具参数不合法",
  ]) {
    assert.equal(looksLikeToolShapeIssue(text), true, text)
  }
})

test("评审②：合规请求体不应因为 parallel_tool_calls 被静默改掉并重发", () => {
  // parallel_tool_calls 是 OpenAI 合法字段；把它删掉再重发不是「等价收敛」。
  const body = { model: "m", messages: [], parallel_tool_calls: true }
  const fixed = fixToolShape(JSON.stringify(body))
  assert.equal(fixed.changed, false, "没有工具定义问题时不该改请求体")
})
