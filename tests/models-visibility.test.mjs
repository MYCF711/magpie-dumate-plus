import test from "node:test"
import assert from "node:assert/strict"
import { isDefaultVisible, filterVisible, loadModels } from "../src/models.mjs"

// 用户 2026-12-01 裁定：dm-auto-model/* / ernie-* / 200K 上下文档 / gpt-5-6-sol|terra 默认不可见。

test("isDefaultVisible：四类默认隐藏", () => {
  assert.equal(isDefaultVisible("dm-auto-model/text.L0", 1000000), false)
  assert.equal(isDefaultVisible("dm-auto-model/mm.L2", 1000000), false)
  assert.equal(isDefaultVisible("ernie-v55-flash-preview", 1024000), false)
  assert.equal(isDefaultVisible("ernie-4.5-turbo-vl-32k", 200000), false)
  assert.equal(isDefaultVisible("deepseek-v4-flash-0731", 200000), false)
  assert.equal(isDefaultVisible("qwen3.5-397b-a17b", 200000), false)
  assert.equal(isDefaultVisible("doubao-seed-2-0-pro", 200000), false)
  assert.equal(isDefaultVisible("gpt-5-6-sol", 1050000), false)
  assert.equal(isDefaultVisible("gpt-5-6-terra", 1050000), false)
})

test("isDefaultVisible：主力模型保留", () => {
  for (const id of ["deepseek-v41-flash", "deepseek-v4-pro", "glm-54", "glm-53-flash", "gpt-6-sol", "gpt-6-astra", "gpt-6-1-sol", "gpt-6-2-astra", "kimi-k3", "kimi-k31", "qwen4-max", "qwen3.8-max", "qwen38-flash"]) {
    assert.equal(isDefaultVisible(id, 1000000), true, id)
  }
  assert.equal(isDefaultVisible("deepseek-v4-pro", 1000000), true)
})

test("filterVisible：showAll 原样；默认过滤", () => {
  const models = {
    "model-text": { limit: { context: 1000000 } },
    "dm-auto-model/text.L0": { limit: { context: 1000000 } },
    "ernie-v55-flash-preview": { limit: { context: 1024000 } },
    "qwen3.5-27b": { limit: { context: 200000 } },
    "gpt-5-6-sol": { limit: { context: 1050000 } },
    "kimi-k3": { limit: { context: 1048576 } },
  }
  assert.deepEqual(Object.keys(filterVisible(models)).sort(), ["kimi-k3"])
  assert.equal(Object.keys(filterVisible(models, true)).length, 6)
})

test("loadModels：live 目录默认过滤，showAll 全列（mock fetch）", async () => {
  const live = { object: "list", data: [
    { id: "model-text", limit: { input: 1000000, output: 384000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "dm-auto-model/text.L0", limit: { input: 1000000, output: 384000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "ernie-v55-flash-preview", limit: { input: 1024000, output: 1024000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "qwen3.5-27b", limit: { input: 200000, output: 32000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "gpt-5-6-terra", limit: { input: 1050000, output: 128000 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "kimi-k3", limit: { input: 1048576, output: 1048576 }, modalities: { input: ["text"], output: ["text"] } },
  ] }
  const fetchImpl = async () => new Response(JSON.stringify(live), { status: 200, headers: { "Content-Type": "application/json" } })
  const def = await loadModels({ bearer: "t", accountId: "a", fetchImpl, userDataDir: "/nonexistent" })
  assert.equal(def["model-text"], undefined, "model-text 默认隐藏")
  assert.ok(def["kimi-k3"], "1M 主力保留")
  assert.equal(def["dm-auto-model/text.L0"], undefined, "自动路由默认隐藏")
  assert.equal(def["ernie-v55-flash-preview"], undefined, "文心默认隐藏")
  assert.equal(def["qwen3.5-27b"], undefined, "200K 默认隐藏")
  assert.equal(def["gpt-5-6-terra"], undefined, "gpt-5-6 默认隐藏")
  const all = await loadModels({ bearer: "t", accountId: "a", fetchImpl, userDataDir: "/nonexistent", showAll: true })
  assert.ok(all["dm-auto-model/text.L0"], "showAll 列出自动路由")
  assert.ok(all["model-text"], "showAll 列出 model-text")
  assert.ok(Object.keys(all).length > Object.keys(def).length, "showAll 严格更多")
})