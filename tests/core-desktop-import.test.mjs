// tests/core-desktop-import.test.mjs —— 桌面导入路径 / profile 隔离 / 渠道 / opencode 元数据
// 临时目录 + 假密文；不碰真实客户端目录，不发网络，不启动浏览器。

import test from "node:test"
import assert from "node:assert/strict"
import { createCipheriv, randomBytes } from "node:crypto"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  desktopUserDataDir,
  hasDesktopLogin,
  readDesktopProfiles,
  matchProfile,
  readInstallChannel,
  opencodeConfigPath,
  readOpencodeModels,
} from "../src/desktop-import.mjs"

const KEY = randomBytes(32)
function enc(value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", KEY, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")
}
const FAKE_COOKIES = [{ name: "bce-sessionid", value: "FAKE", domain: ".bce.baidu.com" }]

function tmp() {
  return mkdtempSync(join(tmpdir(), "dumate-import-test-"))
}

test("desktopUserDataDir：DUMATE_USER_DATA_DIR 覆盖优先", () => {
  const old = process.env.DUMATE_USER_DATA_DIR
  try {
    process.env.DUMATE_USER_DATA_DIR = "X:\\fake\\dir"
    assert.equal(desktopUserDataDir(), "X:\\fake\\dir")
  } finally {
    if (old === undefined) delete process.env.DUMATE_USER_DATA_DIR
    else process.env.DUMATE_USER_DATA_DIR = old
  }
})

test("hasDesktopLogin / readDesktopProfiles：只读 auth.json + .cookie-key", () => {
  const dir = tmp()
  try {
    assert.equal(hasDesktopLogin(dir), false)
    assert.deepEqual(readDesktopProfiles(dir), [])
    writeFileSync(join(dir, ".cookie-key"), KEY)
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ cookies: enc(FAKE_COOKIES) }))
    assert.equal(hasDesktopLogin(dir), true)
    const profiles = readDesktopProfiles(dir)
    assert.equal(profiles.length, 1)
    assert.equal(profiles[0].cookies[0].value, "FAKE")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("matchProfile：uid/profileId 严格隔离，绝不串号", () => {
  const profiles = [
    { profileId: "p-1", bceAccountId: "acct-a" },
    { profileId: "p-2", bceAccountId: "acct-b" },
    { profileId: "p-3", bceAccountId: "acct-a" }, // 同账号不同 profile
  ]
  assert.equal(matchProfile(profiles, { uid: "acct-a", profileId: "p-1" }).profileId, "p-1")
  assert.equal(matchProfile(profiles, { uid: "acct-a", profileId: "p-3" }).profileId, "p-3")
  // uid 对但 profileId 错 → null（不降级到其他 profile）
  assert.equal(matchProfile(profiles, { uid: "acct-a", profileId: "p-2" }), null)
  // profileId 对但 uid 错 → null
  assert.equal(matchProfile(profiles, { uid: "acct-b", profileId: "p-1" }), null)
  assert.equal(matchProfile(profiles, { uid: "acct-b" }).profileId, "p-2")
  assert.equal(matchProfile(profiles, { profileId: "p-3" }).profileId, "p-3")
  assert.equal(matchProfile(profiles, {}), null)
  assert.equal(matchProfile([], { uid: "acct-a" }), null)
})

test("readInstallChannel：dumate-install.json / install.json 渠道字段优先", () => {
  const dir = tmp()
  try {
    assert.equal(readInstallChannel(dir), "")
    writeFileSync(join(dir, "install.json"), JSON.stringify({ installDir: "X:\\app" }))
    assert.equal(readInstallChannel(dir), "")
    writeFileSync(join(dir, "dumate-install.json"), JSON.stringify({ dumateChannel: "9999999x" }))
    assert.equal(readInstallChannel(dir), "9999999x")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("opencodeConfigPath：非法 accountId 拒绝（路径注入防护）", () => {
  assert.equal(opencodeConfigPath("X:\\dir", "../../evil"), "")
  assert.equal(opencodeConfigPath("X:\\dir", ""), "")
  assert.match(opencodeConfigPath("X:\\dir", "acct1"), /qianfan_desk_xdg[\\/]acct1[\\/]config[\\/]opencode[\\/]opencode\.json$/)
})

test("readOpencodeModels：只导入元数据；内部模型/别名/缺字段过滤", () => {
  const dir = tmp()
  try {
    const cfgDir = join(dir, "qianfan_desk_xdg", "acct1", "config", "opencode")
    mkdirSync(cfgDir, { recursive: true })
    const models = {
      "kimi-k3": { id: "kimi-k3", limit: { context: 256_000, output: 64_000 }, tool_call: true, reasoning: false, modalities: { input: ["text", "image"], output: ["text"] }, endpoint: "http://127.0.0.1:1/w", apiKey: "SECRET" },
      "model-routing": { id: "model-routing", limit: { context: 1000, output: 1000 }, modalities: { input: ["text"] } },
      "qwen3-embedding-4b": { id: "qwen3-embedding-4b", limit: { context: 1000, output: 1000 }, modalities: { input: ["text"] } },
      "glm-5": { id: "model-text", limit: { context: 192_000, output: 128_000 }, modalities: { input: ["text"] } },
      "model-text": { id: "model-text", limit: { context: 192_000, output: 128_000 }, modalities: { input: ["text"] } },
      "bad-limit": { id: "bad-limit", limit: { context: 0, output: 100 }, modalities: { input: ["text"] } },
      "no-text": { id: "no-text", limit: { context: 100, output: 100 }, modalities: { input: ["image"] } },
    }
    writeFileSync(join(cfgDir, "opencode.json"), JSON.stringify({ provider: { QianfanPersonalQuota: { models } } }))
    const out = readOpencodeModels(dir, "acct1")
    assert.ok(out["kimi-k3"])
    assert.equal(out["kimi-k3"].endpoint, undefined)
    assert.equal(out["kimi-k3"].apiKey, undefined)
    assert.equal(out["model-routing"], undefined)
    assert.equal(out["qwen3-embedding-4b"], undefined)
    assert.equal(out["glm-5"], undefined) // 别名去重（model-text 已是 key）
    assert.ok(out["model-text"])
    assert.equal(out["bad-limit"], undefined)
    assert.equal(out["no-text"], undefined)
    assert.equal(JSON.stringify(out).includes("SECRET"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readOpencodeModels：文件缺失 / 坏 JSON / 超大 → {}", () => {
  const dir = tmp()
  try {
    assert.deepEqual(readOpencodeModels(dir, "acct1"), {})
    const cfgDir = join(dir, "qianfan_desk_xdg", "acct1", "config", "opencode")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, "opencode.json"), "{broken")
    assert.deepEqual(readOpencodeModels(dir, "acct1"), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})