// tests/stopguard.test.mjs —— 早停守卫（narration stop guard）
// 覆盖：模型识别 / 叙述判定 / SSE 与 JSON 解析 / 重发接线 / 重试上限 / 退出开关。
// 全部离线；不发真实请求。

import test from "node:test"
import assert from "node:assert/strict"

import {
  normModel,
  isTargetModel,
  applyToolDirective,
  analyzeCompletion,
  looksLikeNarration,
  maybeRetryStopNoTool,
} from "../src/stopguard.mjs"
import { stripThinkText } from "../src/think-scrub.mjs"

function sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

function sseResponse(chunks) {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(typeof ch === "string" ? enc.encode(ch) : enc.encode(JSON.stringify(ch)))
        c.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

/** 纯叙述收尾：stop + 无工具调用。 */
function narrationStop(text) {
  return sseResponse([
    sseFrame({ choices: [{ index: 0, delta: { content: text } }] }),
    sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ])
}

/** 正常工具调用收尾。 */
function toolCallStop() {
  return sseResponse([
    sseFrame({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: "{}" } },
            ],
          },
        },
      ],
    }),
    sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ])
}

function bodyOf(model = "auto/gpt-6.1-sol") {
  return JSON.stringify({
    model,
    messages: [
      { role: "system", content: "you are a coding agent" },
      { role: "user", content: "refactor the module" },
    ],
    tools: [{ type: "function", function: { name: "shell", parameters: {} } }],
  })
}

async function readText(res) {
  return await res.text()
}

test("normModel: provider prefix, dots and case are folded", () => {
  assert.equal(normModel("auto/GPT-6.1-Sol"), "gpt-6-1-sol")
  assert.equal(normModel("gpt-6-2-astra"), "gpt-6-2-astra")
  assert.equal(normModel(""), "")
  assert.equal(normModel(undefined), "")
})

test("isTargetModel: only the two gated models", () => {
  assert.equal(isTargetModel("auto/gpt-6.1-sol"), true)
  assert.equal(isTargetModel("auto/gpt-6.2-astra"), true)
  assert.equal(isTargetModel("auto/gpt-6.2-sol"), false)
  assert.equal(isTargetModel("auto/deepseek-v4.1-flash"), false)
})

test("looksLikeNarration: intent-only replies are flagged", () => {
  assert.equal(looksLikeNarration("我先读一下相关文件，然后再改配置。"), true)
  assert.equal(looksLikeNarration("接下来我会运行测试并核对结果。"), true)
  assert.equal(looksLikeNarration("需要我继续吗？"), true)
  assert.equal(looksLikeNarration("按 5 个步骤依次执行："), true)
  assert.equal(looksLikeNarration("Let me inspect the wrapper first."), true)
})

test("looksLikeNarration: finished reports are not flagged", () => {
  assert.equal(looksLikeNarration("已修改 3 个文件，exit code 0，测试全部通过。"), false)
  assert.equal(looksLikeNarration("已按 5 个步骤全部完成，结果如下："), false)
  assert.equal(looksLikeNarration(""), false)
})

test("looksLikeNarration: a finished step plus a next step is flagged", () => {
  assert.equal(looksLikeNarration("已修复 A 文件。接下来修改 B 文件。"), true)
  assert.equal(looksLikeNarration("配置已写入，现在开始跑验证。"), true)
})

test("looksLikeNarration: code blocks count as final answers", () => {
  const text = "已生成配置：\n```toml\nmodel = \"x\"\n```"
  assert.equal(looksLikeNarration(text), false)
})

test("analyzeCompletion: parses SSE tool calls and finish reason", () => {
  const text =
    sseFrame({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "a", type: "function", function: { name: "shell", arguments: "{}" } },
              { index: 1, id: "b", type: "function", function: { name: "read", arguments: "{}" } },
            ],
          },
        },
      ],
    }) + sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  const info = analyzeCompletion(text)
  assert.equal(info.toolCalls, 2)
  assert.equal(info.finish, "tool_calls")
})

test("analyzeCompletion: parses non-stream JSON and strips think text", () => {
  const text = JSON.stringify({
    choices: [
      {
        finish_reason: "stop",
        message: { content: "<think>plan</think>已完成。" },
      },
    ],
  })
  const info = analyzeCompletion(text)
  assert.equal(info.finish, "stop")
  assert.equal(info.toolCalls, 0)
  assert.equal(info.content, "已完成。")
})

test("stripThinkText: removes nested blocks and drops an unclosed tail", () => {
  assert.equal(stripThinkText("a<think>x</think>b"), "ab")
  assert.equal(stripThinkText("<think>a<think>b</think>c</think>d"), "d")
  assert.equal(stripThinkText("keep<think>unclosed"), "keep")
  assert.equal(stripThinkText("plain"), "plain")
})

test("applyToolDirective: injects once, strong upgrade is idempotent", () => {
  const body = JSON.parse(bodyOf("auto/gpt-6.1-sol"))
  assert.equal(applyToolDirective(body, {}), true)
  assert.match(body.messages[0].content, /\[magpie-dumate-tool-guard\]/)
  assert.equal(applyToolDirective(body, {}), false)
  assert.equal(applyToolDirective(body, { strong: true }), true)
  assert.match(body.messages[0].content, /CRITICAL/)
  assert.equal(applyToolDirective(body, { strong: true }), false)
})

test("applyToolDirective: skips non-target models and tool-less requests", () => {
  const other = JSON.parse(bodyOf("auto/deepseek-v4.1-flash"))
  assert.equal(applyToolDirective(other, {}), false)
  const noTools = JSON.parse(bodyOf())
  delete noTools.tools
  assert.equal(applyToolDirective(noTools, {}), false)
})

test("maybeRetryStopNoTool: non-200 passes through untouched", async () => {
  const res = new Response("nope", { status: 502 })
  const out = await maybeRetryStopNoTool({ res, forward: async () => {
    throw new Error("must not forward")
  }, bodyText: bodyOf() })
  assert.equal(out, res)
})

test("maybeRetryStopNoTool: non-target model never forwards", async () => {
  let calls = 0
  const res = narrationStop("我先看看。")
  const out = await maybeRetryStopNoTool({
    res,
    forward: async () => {
      calls++
      return toolCallStop()
    },
    bodyText: bodyOf("auto/deepseek-v4.1-flash"),
  })
  assert.equal(calls, 0)
  assert.match(await readText(out), /我先看看/)
})

test("maybeRetryStopNoTool: narration stop is retried with tool_choice=required", async () => {
  let captured = null
  const out = await maybeRetryStopNoTool({
    res: narrationStop("我先读取文件，然后修改配置。"),
    forward: async (bodyText) => {
      captured = JSON.parse(bodyText)
      return toolCallStop()
    },
    bodyText: bodyOf(),
  })
  assert.ok(captured)
  assert.equal(captured.tool_choice, "required")
  assert.match(captured.messages[0].content, /\[magpie-dumate-tool-guard\]/)
  assert.match(captured.messages.at(-1).content, /\[magpie-dumate-tool-guard\]/)
  assert.equal(captured.messages.at(-1).role, "user")
  const info = analyzeCompletion(await readText(out))
  assert.equal(info.toolCalls, 1)
  assert.equal(info.finish, "tool_calls")
})

test("maybeRetryStopNoTool: a real tool call is returned as-is", async () => {
  let calls = 0
  const out = await maybeRetryStopNoTool({
    res: toolCallStop(),
    forward: async () => {
      calls++
      return toolCallStop()
    },
    bodyText: bodyOf(),
  })
  assert.equal(calls, 0)
  assert.equal(analyzeCompletion(await readText(out)).toolCalls, 1)
})

test("maybeRetryStopNoTool: gives up after MAX_RETRIES narration replies", async () => {
  let calls = 0
  const out = await maybeRetryStopNoTool({
    res: narrationStop("我先检查目录内容。"),
    forward: async () => {
      calls++
      return narrationStop("我先检查目录内容。")
    },
    bodyText: bodyOf(),
  })
  assert.equal(calls, 3)
  assert.match(await readText(out), /我先检查目录内容/)
})

test("maybeRetryStopNoTool: empty content after think scrub is retried", async () => {
  let calls = 0
  const out = await maybeRetryStopNoTool({
    res: narrationStop("<think>only reasoning</think>"),
    forward: async () => {
      calls++
      return toolCallStop()
    },
    bodyText: bodyOf(),
  })
  assert.equal(calls, 1)
  assert.equal(analyzeCompletion(await readText(out)).toolCalls, 1)
})

test("maybeRetryStopNoTool: 5xx on retry falls back to the original response", async () => {
  let calls = 0
  const out = await maybeRetryStopNoTool({
    res: narrationStop("我先读取配置。"),
    forward: async () => {
      calls++
      return new Response("upstream down", { status: 503 })
    },
    bodyText: bodyOf(),
  })
  assert.equal(calls, 2)
  assert.equal(out.status, 200)
  assert.match(await readText(out), /我先读取配置/)
})

test("maybeRetryStopNoTool: MAGPIE_DUMATE_NO_RETRY=1 disables the guard", async () => {
  const prev = process.env.MAGPIE_DUMATE_NO_RETRY
  process.env.MAGPIE_DUMATE_NO_RETRY = "1"
  try {
    let calls = 0
    const out = await maybeRetryStopNoTool({
      res: narrationStop("我先看看。"),
      forward: async () => {
        calls++
        return toolCallStop()
      },
      bodyText: bodyOf(),
    })
    assert.equal(calls, 0)
    assert.match(await readText(out), /我先看看/)
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_DUMATE_NO_RETRY
    else process.env.MAGPIE_DUMATE_NO_RETRY = prev
  }
})
