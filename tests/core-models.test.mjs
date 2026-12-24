// tests/core-models.test.mjs —— live /models 映射 / 过滤 / 三态降级 / 元数据同 id 合并
// 全部离线 mock fetch + 临时 opencode.json；假凭证。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadModels, snapshotModels, liveEntryOf, knownChatIds, outputLimitsOf, EXCLUDED_INTERNAL_IDS } from "../src/models.mjs"
import { GATEWAY_BASE, GATEWAY_UA } from "../src/context.mjs"

const DEVICE = `1|windows.${"34".repeat(32)}`
const ACCT = "acct-test-1"

function row(id, { input = 1_000_000, output = 384_000, modalities = ["text"], thinking = "never" } = {}) {
  return { id, object: "model", limit: { input, output }, modalities: { input: modalities, output: ["text"] }, thinking: { mode: thinking } }
}

function liveRes(rows) {
  return new Response(JSON.stringify({ object: "list", data: rows }), { status: 200 })
}

function mockFetch(queue) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift()
    if (next instanceof Error) throw next
    return next
  }
  impl.calls = calls
  return impl
}

function withOpencode(models, fn) {
  const dir = mkdtempSync(join(tmpdir(), "dumate-models-test-"))
  try {
    const cfgDir = join(dir, "qianfan_desk_xdg", ACCT, "config", "opencode")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, "opencode.json"), JSON.stringify({ provider: { QianfanPersonalQuota: { models } } }))
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const BASE_ARGS = { bearer: "FAKE-BEARER", deviceId: DEVICE, accountId: ACCT, userDataDir: join(tmpdir(), "dumate-nonexistent-dir"), showAll: true }

test("live 映射：limit.input→context；头集合；image 显式布尔", async () => {
  const f = mockFetch([liveRes([
    row("deepseek-v41-flash", { modalities: ["text", "image"] }),
    row("model-text", { input: 192_000, output: 128_000, modalities: ["text", "image"] }),
  ])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.equal(f.calls[0].url, `${GATEWAY_BASE}/models`)
  const h = f.calls[0].init.headers
  assert.equal(h["Authorization"], "Bearer FAKE-BEARER")
  assert.equal(h["User-Agent"], GATEWAY_UA)
  assert.equal(h["X-Dumate-Api-Protocol"], "openai")
  assert.equal(h["X-Dumate-Account-Id"], ACCT)
  assert.equal(h["X-Appbuilder-Dumate-Account-Id"], ACCT)
  assert.equal(h["X-Dumate-Device-Id"], DEVICE)
  assert.equal(h["X-Dumate-Prd-Source"], "personal")

  const v41 = models["deepseek-v41-flash"]
  assert.equal(v41.limit.context, 1_000_000)
  assert.equal(v41.limit.output, 384_000)
  assert.equal(v41.capabilities.input.image, true)
  assert.equal(v41.capabilities.input.audio, false)
  assert.equal(v41.capabilities.input.video, false)
  assert.equal(v41.capabilities.input.pdf, false)
  assert.equal(v41.capabilities.input.text, true)
  assert.equal(v41.reasoning, true)
  assert.deepEqual(Object.keys(v41.variants), ["none", "low", "high", "max"])
  assert.equal(v41.capabilities.toolcall, true)
  assert.equal(v41.tool_call, true)

  const mt = models["model-text"]
  assert.equal(mt.limit.context, 192_000)
  assert.equal(mt.capabilities.input.image, true)
})

test("v41-flash：live thinking.mode=never 也强制 reasoning:true + variants", async () => {
  const f = mockFetch([liveRes([row("deepseek-v41-flash", { thinking: "never" })])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.equal(models["deepseek-v41-flash"].reasoning, true)
  assert.ok(models["deepseek-v41-flash"].variants)
})

test("过滤：内部 id 全排除；未知新 id 不列；model-text 白名单保留", async () => {
  const internal = [...EXCLUDED_INTERNAL_IDS]
  const f = mockFetch([liveRes([
    ...internal.map((id) => row(id)),
    row("brand-new-unknown-model"),
    row("model-text"),
  ])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.deepEqual(Object.keys(models), ["model-text"])
})

test("三态①：整接口失败（网络/5xx/非JSON）→ 内置快照 22 模型", async () => {
  for (const bad of [new TypeError("net down"), new Response("boom", { status: 503 }), new Response("<html>", { status: 200 })]) {
    const f = mockFetch([bad])
    const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
    assert.equal(Object.keys(models).length, 22)
    assert.ok(models["deepseek-v41-flash"])
    assert.equal(models["deepseek-v41-flash"].capabilities.input.image, true)
  }
})

test("三态②：单条缺字段 → 不列（不猜）", async () => {
  const f = mockFetch([liveRes([
    { id: "model-text" }, // 缺 limit
    row("deepseek-v4-pro", { input: 0 }), // 非正整数
    row("deepseek-v4-flash-0731", { modalities: ["image"] }), // 输入无 text
    row("kimi-k3"),
  ])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.deepEqual(Object.keys(models), ["kimi-k3"])
})

test("三态③：401 → 抛 signIn expired（不回快照）", async () => {
  const f = mockFetch([new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 })])
  await assert.rejects(loadModels({ ...BASE_ARGS, fetchImpl: f }), (e) => e.signIn === "expired")
})

test("live 成功但全被过滤 → 回快照（不返回空表）", async () => {
  const f = mockFetch([liveRes([row("model-routing"), row("llm-mock")])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.equal(Object.keys(models).length, 22)
})

test("元数据只按同 id 合并：opencode 补 name/reasoning；未知 id 不继承", async () => {
  await withOpencode(
    {
      "kimi-k3": { id: "kimi-k3", name: "Kimi K3 定制名", limit: { context: 256_000, output: 64_000 }, tool_call: true, reasoning: true, modalities: { input: ["text", "image"], output: ["text"] } },
      "glm-5": { id: "model-text", limit: { context: 192_000, output: 128_000 }, modalities: { input: ["text"] } },
      "endpoint-evil": { id: "endpoint-evil", endpoint: "http://127.0.0.1:1/w", apiKey: "SECRET", limit: { context: 1, output: 1 }, modalities: { input: ["text"] } },
    },
    async (dir) => {
      const f = mockFetch([liveRes([row("kimi-k3"), row("model-text")])])
      const models = await loadModels({ ...BASE_ARGS, userDataDir: dir, fetchImpl: f })
      // 同 id 元数据生效（name/reasoning），但 limit 以 live 为准
      assert.equal(models["kimi-k3"].name, "Kimi K3 定制名")
      assert.equal(models["kimi-k3"].reasoning, true)
      assert.equal(models["kimi-k3"].limit.context, 1_000_000)
      // 别名 glm-5 → model-text：live 的 model-text 保留，glm-5 不出现
      assert.ok(models["model-text"])
      assert.equal(models["glm-5"], undefined)
      // opencode 里有、live 没有的 id → 不补回（live 是存在性权威）
      assert.equal(models["endpoint-evil"], undefined)
      // endpoint/apiKey 绝不进条目
      assert.equal(JSON.stringify(models).includes("SECRET"), false)
      assert.equal(JSON.stringify(models).includes("127.0.0.1"), false)
    },
  )
})

test("opencode 新 id 在 live 出现 → 列入（已知集扩展）", async () => {
  await withOpencode(
    { "glm-54": { id: "glm-54", limit: { context: 200_000, output: 64_000 }, modalities: { input: ["text"] } } },
    async (dir) => {
      const f = mockFetch([liveRes([row("glm-54")])])
      const models = await loadModels({ ...BASE_ARGS, userDataDir: dir, fetchImpl: f })
      assert.ok(models["glm-54"])
      assert.equal(models["glm-54"].limit.context, 1_000_000) // live 为准
    },
  )
})

test("快照条目形状：五个 input 布尔显式 + v41 variants", () => {
  const snap = snapshotModels()
  for (const [id, m] of Object.entries(snap)) {
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.input[key], "boolean", `${id}.${key}`)
    }
    assert.equal(typeof m.capabilities.toolcall, "boolean")
  }
  assert.deepEqual(Object.keys(snap["deepseek-v41-flash"].variants), ["none", "low", "high", "max"])
})

test("liveEntryOf：内部 id / 缺字段返回 null", () => {
  assert.equal(liveEntryOf(row("model-routing"), {}, {}), null)
  assert.equal(liveEntryOf({ id: "model-text" }, {}, {}), null)
  assert.equal(liveEntryOf(null, {}, {}), null)
})

test("knownChatIds：快照 ∪ 元数据 ∪ model-text；内部 id 不进", () => {
  const ids = knownChatIds({ x: { id: "model-routing" }, y: { id: "glm-54" } })
  assert.equal(ids.has("model-text"), true)
  assert.equal(ids.has("glm-54"), true)
  assert.equal(ids.has("model-routing"), false)
  assert.equal(ids.has("deepseek-v41-flash"), true)
  // 快照未收录的新聊天模型：显式白名单（2026-12-09 上游把 gpt-6 改名为 BG-*）
  assert.equal(ids.has("BG-6.1-S"), true)
  assert.equal(ids.has("BG-6.2-A"), true)
  assert.equal(ids.has("minimax-m4"), true)
  assert.equal(ids.has("glm-54"), true)
  assert.equal(ids.has("qwen4-max"), true)
})

test("白名单：minimax-m4 / glm-54 / qwen4-max 在 live 出现即列入（无本地 opencode.json 也保留）", async () => {
  const f = mockFetch([liveRes([
    row("minimax-m4", { input: 1_000_000, output: 256_000, modalities: ["text", "image", "video"], thinking: "never" }),
    row("glm-54", { input: 1_000_000, output: 128_000, modalities: ["text", "image", "video"], thinking: "always" }),
    row("qwen4-max", { input: 983_000, output: 128_000, modalities: ["text", "image", "video"], thinking: "switchable" }),
  ])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.ok(models["minimax-m4"])
  assert.equal(models["minimax-m4"].limit.output, 256_000)
  assert.equal(models["minimax-m4"].reasoning, false)
  assert.ok(models["glm-54"])
  assert.equal(models["glm-54"].reasoning, true)
  assert.ok(models["qwen4-max"])
  assert.equal(models["qwen4-max"].reasoning, true)
})

test("白名单：BG-6.1-S / BG-6.2-A 在 live 出现即列入（limit 以 live 为准）", async () => {
  const f = mockFetch([liveRes([
    row("BG-6.1-S", { input: 1_050_000, output: 128_000, modalities: ["text", "image"] }),
    row("BG-6.2-A", { input: 1_050_000, output: 128_000, modalities: ["text", "image"] }),
  ])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.ok(models["BG-6.1-S"])
  assert.ok(models["BG-6.2-A"])
  assert.equal(models["BG-6.1-S"].limit.context, 1_050_000)
  assert.equal(models["BG-6.1-S"].capabilities.input.image, true)
  // 思考档位：BG-6 系列沿用 low/high/max，reasoning 显式 true
  assert.equal(models["BG-6.1-S"].reasoning, true)
  assert.deepEqual(Object.keys(models["BG-6.1-S"].variants), ["low", "high", "max"])
  assert.deepEqual(Object.keys(models["BG-6.2-A"].variants), ["low", "high", "max"])
})

test("outputLimitsOf：正整数 output 索引", () => {
  const map = outputLimitsOf({ a: { limit: { output: 32_000 } }, b: { limit: { output: 0 } }, c: {} })
  assert.equal(map.get("a"), 32_000)
  assert.equal(map.has("b"), false)
  assert.equal(map.has("c"), false)
})

// ── issue #9：目录可见性 ≠ VARIANTS_BY_ID（不要把「模型能选到」归因到档位表）──
//
// 报者建议「从 VARIANTS_BY_ID 移除这两个 id」来让它们从选择器消失。实测不成立：
// VARIANTS_BY_ID 只影响 variants / reasoning 两个字段，**不参与可见性判断**。
// 真正的可见性来源是 live /models ∩ knownChatIds（后者含 EXTRA_CHAT_IDS 白名单）。
// 这组测试把「改错地方不会有效果」和「上游撤掉时会自动消失」都锁住，
// 免得下次有人照着 issue 改一处不影响行为的常量，然后以为修好了。

test("issue #9：VARIANTS_BY_ID 不是可见性闸门 —— 只决定 variants / reasoning", () => {
  const entry = liveEntryOf(row("BG-6.1-S"), {}, {})
  assert.ok(entry, "live 行合法就必须成条目，与档位表无关")
  // 档位表提供的只有这两个字段
  assert.deepEqual(Object.keys(entry.variants ?? {}), ["low", "high", "max"])
  assert.equal(entry.reasoning, true)
  // 其余全部来自 live 行
  assert.equal(entry.id, "BG-6.1-S")
  assert.equal(entry.limit.context, 1_000_000)
})

test("issue #9：从 VARIANTS_BY_ID 摘掉 id 之后，模型依然出现在目录里（这就是改错地方）", async () => {
  // BG-6.2-S / BG-6-S 不在档位表，也不在快照里，只有 EXTRA_CHAT_IDS / live 能带进来。
  const f = mockFetch([liveRes([row("BG-6.2-S"), row("BG-6-S")])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.ok(models["BG-6.2-S"], "档位表不是可见性来源；移除它不会让模型从选择器消失")
  assert.ok(models["BG-6-S"])
})

test("issue #9：上游撤掉模型时目录自动不再列出（live 是存在性权威）", async () => {
  // 这是「上游确实撤了」时应有的行为，不需要插件维护一份下架名单。
  const f = mockFetch([liveRes([row("deepseek-v41-flash")])])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.equal(models["BG-6.1-S"], undefined, "live 里没有就不许出现 —— 撤掉是自动生效的")
  assert.equal(models["BG-6.2-A"], undefined)
  assert.ok(models["deepseek-v41-flash"])
})

test("issue #9：目录接口整体失败回快照时，也不会凭空列出这两个 id", async () => {
  // 快照 asOf 2026-11-13 未收录它们（models.default.json 里没有），所以兜底路径也不列。
  const f = mockFetch([new TypeError("net down")])
  const models = await loadModels({ ...BASE_ARGS, fetchImpl: f })
  assert.equal(models["BG-6.1-S"], undefined, "快照兜底不许出现未被快照收录的 id")
  assert.equal(models["BG-6.2-A"], undefined)
  assert.ok(models["deepseek-v41-flash"], "快照里的模型该照常保留")
})
