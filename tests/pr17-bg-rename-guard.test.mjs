import test from "node:test"
import assert from "node:assert/strict"
import { loadModels, isDefaultVisible, filterVisible, knownChatIds } from "../src/models.mjs"
import { MODELS } from "../src/context.mjs"

// 维护者补的哨兵：上游 gpt-6/5-6 → BG-* 改名后，旧 id 不得再出现在任何「白名单/可见/档位」路径里。
// 防止有人误把旧 id 加回 EXTRA_CHAT_IDS 或 DEFAULT_HIDDEN_IDS，让上游 404 的模型重新列出来。

const OLD_IDS = ["gpt-6-1-sol", "gpt-6-2-astra", "gpt-6-sol", "gpt-6-astra", "gpt-5-6-sol", "gpt-5-6-terra"]
const NEW_IDS = ["BG-6.1-S", "BG-6.2-A", "BG-6-S", "BG-6-A", "BG-6.2-S", "BG-5.6-S", "BG-5.6-T"]

test("PR#17 哨兵：旧 gpt-6/5-6 id 不在 knownChatIds 白名单里", () => {
  const ids = knownChatIds({})
  for (const old of OLD_IDS) {
    assert.equal(ids.has(old), false, `旧 id ${old} 不应再出现在已知聊天集`)
  }
})

test("PR#17 哨兵：新 BG-* id 全部在 knownChatIds 白名单里", () => {
  const ids = knownChatIds({})
  for (const nid of NEW_IDS) {
    assert.equal(ids.has(nid), true, `新 id ${nid} 应在已知聊天集`)
  }
})

test("PR#17 哨兵：DEFAULT_HIDDEN_IDS 用新 id（BG-5.6-S/T），旧 id 已不在过滤表", () => {
  // 旧 id 已 404，即使 live 返回也不该被"默认隐藏"逻辑特殊处理；
  // 新 id 的旧代（BG-5.6-S/T）应当仍默认隐藏。
  assert.equal(isDefaultVisible("BG-5.6-S", 1_050_000), false)
  assert.equal(isDefaultVisible("BG-5.6-T", 1_050_000), false)
  for (const old of ["gpt-5-6-sol", "gpt-5-6-terra"]) {
    // 旧 id 不在 DEFAULT_HIDDEN_IDS 里 —— 但它们也不在 EXTRA_CHAT_IDS 里，
    // 所以根本不会被列出来；这条断言防止有人把旧 id 加回隐藏表（等于承认旧 id 仍有效）。
    assert.equal(isDefaultVisible(old, 1_050_000), true,
      `旧 id ${old} 不应再出现在 DEFAULT_HIDDEN_IDS（它已 404，不该被当作"默认隐藏的有效模型"）`)
  }
})

test("PR#17 哨兵：静态兜底 MODELS 用新 id BG-6-S，不再列 gpt-6-sol", () => {
  const ids = MODELS.map((m) => m[0])
  assert.equal(ids.includes("BG-6-S"), true, "静态兜底应有 BG-6-S")
  assert.equal(ids.includes("gpt-6-sol"), false, "静态兜底不应再列 gpt-6-sol")
})

test("PR#17 哨兵：live 若仍返回旧 id，一律不列（旧 id 已 404，列出来必然失败）", async () => {
  // 上游 2026-12-09 起旧 id 直接 404（`api not registered`），所以旧 id 从
  // EXTRA_CHAT_IDS 移除是**有意的**：灰度期 live 万一还带旧 id，也不能让用户选到它。
  // 这条断言把这个取舍钉住 —— 谁想「兼容旧 id」得先解释用户选到必 404 的模型怎么办。
  const live = [
    { id: "BG-6.1-S", limit: { input: 1_050_000, output: 128_000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "gpt-6-1-sol", limit: { input: 1_050_000, output: 128_000 }, modalities: { input: ["text"], output: ["text"] } },
  ]
  const fetchImpl = async () => new Response(JSON.stringify({ data: live }), { status: 200, headers: { "Content-Type": "application/json" } })
  const models = await loadModels({ bearer: "t", accountId: "a", fetchImpl, userDataDir: "/nonexistent" })
  assert.ok(models["BG-6.1-S"], "新 id 必须列入")
  assert.equal(models["gpt-6-1-sol"], undefined, "旧 id 已 404，live 带回来也不列")
})

test("PR#17 哨兵：filterVisible 默认过滤 BG-5.6-S/T，但 showAll 全列", async () => {
  const models = {
    "BG-6.1-S": { limit: { context: 1_050_000 } },
    "BG-5.6-S": { limit: { context: 1_050_000 } },
    "BG-5.6-T": { limit: { context: 1_050_000 } },
    "kimi-k3": { limit: { context: 1_048_576 } },
  }
  const def = filterVisible(models)
  assert.equal(def["BG-5.6-S"], undefined, "BG-5.6-S 默认隐藏")
  assert.equal(def["BG-5.6-T"], undefined, "BG-5.6-T 默认隐藏")
  assert.ok(def["BG-6.1-S"], "BG-6.1-S 默认可见")
  assert.ok(def["kimi-k3"])
  const all = filterVisible(models, true)
  assert.ok(all["BG-5.6-S"], "showAll 列出 BG-5.6-S")
  assert.ok(all["BG-5.6-T"], "showAll 列出 BG-5.6-T")
})

// ── 证据采集脚本的 GATED 白名单 ────────────────────────────────────────
// collect-stop-evidence.mjs 里 GATED.has(normModel(...))，而 normModel 会
// **小写 + 点改横线**。所以白名单里必须写归一化后的形式，写 "BG-6.1-S" 永远命中不了。

test("PR#17 哨兵：GATED 必须能被 normModel 的输出命中（大写带点写进去 = 死条目）", async () => {
  // 从脚本源码里读 GATED，避免复制一份不一致的实现
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../scripts/collect-stop-evidence.mjs", import.meta.url), "utf8")
  const match = src.match(/const GATED = new Set\(\[([^\]]*)\]\)/)
  assert.ok(match, "脚本里应有 GATED 定义")
  const entries = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])

  // 与脚本同口径的归一化
  const normModel = (m) => {
    if (typeof m !== "string") return ""
    const tail = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m
    return tail.trim().toLowerCase().replace(/\./g, "-")
  }

  // 每一个条目都必须已经是归一化形式 —— 否则它是永远匹配不到的死条目
  for (const entry of entries) {
    assert.equal(entry, normModel(entry), `GATED 里的 ${JSON.stringify(entry)} 不是归一化形式，永远不会命中`)
  }

  // 并且改名后的真实请求 id（带 provider 前缀也认）必须命中
  for (const id of ["BG-6.1-S", "dumate/BG-6.1-S", "BG-6.2-A", "gpt-6-1-sol", "dumate/gpt-6-2-astra"]) {
    assert.equal(entries.includes(normModel(id)), true, `${id} 应命中 GATED`)
  }
})
