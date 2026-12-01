// tests/core-device.test.mjs —— 设备 ID 派生链
//
// 形状断言只用正则 ^1\|windows\.[0-9a-f]{64}$，绝不把本机真实 hex 写进断言。
// 纯 JS HMAC 路径用假 GUID；回退链用临时文件注入，不碰真实客户端目录。
// addon 真实加载是本机计算（允许），不发任何网络请求。

import test from "node:test"
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  ADDON_PATH,
  DEVICE_ID_RE,
  deriveDeviceIdFromGuid,
  deriveWithAddon,
  readClientDeviceId,
  readPersistedDeviceId,
  persistDeviceId,
  getDeviceId,
} from "../src/device.mjs"

const FAKE_GUID = "00000000-1111-2222-3333-444444444444"
const FAKE_ID = `1|windows.${"ab".repeat(32)}`

function tmp() {
  return mkdtempSync(join(tmpdir(), "dumate-device-test-"))
}

test("纯 JS 复算：HMAC-SHA256(key=GUID, msg=qianfan)，形状正确", () => {
  const id = deriveDeviceIdFromGuid(FAKE_GUID)
  assert.match(id, DEVICE_ID_RE)
  const expected = `1|windows.${createHmac("sha256", FAKE_GUID).update("qianfan").digest("hex")}`
  assert.equal(id, expected)
  // 不是 sha256(salt+guid)：换 msg 必须得到不同值
  const wrong = createHmac("sha256", "qianfan").update(FAKE_GUID).digest("hex")
  assert.notEqual(id.slice("1|windows.".length), wrong)
})

test("纯 JS 复算：空 GUID 抛错；首尾空白被修剪", () => {
  assert.throws(() => deriveDeviceIdFromGuid(""), /MachineGuid/)
  assert.equal(deriveDeviceIdFromGuid(`  ${FAKE_GUID}  `), deriveDeviceIdFromGuid(FAKE_GUID))
})

test("官方 addon 真实加载：deriveWithAddon 返回合法形状（本机计算）", async () => {
  const id = await deriveWithAddon(ADDON_PATH)
  assert.match(id, DEVICE_ID_RE)
})

test("getDeviceId：addon 主链成功并持久化（0600 原子写）", async () => {
  const dir = tmp()
  const persistFile = join(dir, "dumate-device.json")
  try {
    const { id, hex } = await getDeviceId({ persistFile })
    assert.match(id, DEVICE_ID_RE)
    assert.equal(hex, id.slice("1|windows.".length))
    assert.match(hex, /^[0-9a-f]{64}$/)
    const saved = JSON.parse(readFileSync(persistFile, "utf8"))
    assert.equal(saved.id, id)
    assert.ok(typeof saved.at === "string")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("回退链②：addon 失败 → 纯 JS HMAC（假 GUID 注入）", async () => {
  const dir = tmp()
  const persistFile = join(dir, "d.json")
  try {
    const { id } = await getDeviceId({
      addonPath: join(dir, "missing.node"),
      guid: FAKE_GUID,
      persistFile,
      clientFile: join(dir, "missing-client.json"),
    })
    assert.equal(id, deriveDeviceIdFromGuid(FAKE_GUID))
    assert.equal(readPersistedDeviceId(persistFile), id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("回退链③：addon 失败 + 无 GUID → 客户端 sts/device_id.json", async () => {
  const dir = tmp()
  const clientFile = join(dir, "device_id.json")
  writeFileSync(clientFile, JSON.stringify({ device_id: FAKE_ID }))
  try {
    const { id } = await getDeviceId({
      addonPath: join(dir, "missing.node"),
      guid: "",
      clientFile,
      persistFile: join(dir, "p.json"),
    })
    assert.equal(id, FAKE_ID)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("回退链④：前三链都失败 → 自持久化旧值", async () => {
  const dir = tmp()
  const persistFile = join(dir, "p.json")
  persistDeviceId(FAKE_ID, persistFile)
  try {
    const { id } = await getDeviceId({
      addonPath: join(dir, "missing.node"),
      guid: "",
      clientFile: join(dir, "missing.json"),
      persistFile,
    })
    assert.equal(id, FAKE_ID)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("全链失败：抛错，不编造设备 ID", async () => {
  const dir = tmp()
  try {
    await assert.rejects(
      getDeviceId({
        addonPath: join(dir, "missing.node"),
        guid: "",
        clientFile: join(dir, "missing.json"),
        persistFile: join(dir, "missing-p.json"),
      }),
      /无法获取/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readClientDeviceId：形状非法 / 文件缺失 / 坏 JSON 都返回空串", () => {
  const dir = tmp()
  try {
    const bad = join(dir, "bad.json")
    writeFileSync(bad, JSON.stringify({ device_id: "1|windows.tooshort" }))
    assert.equal(readClientDeviceId(bad), "")
    writeFileSync(bad, "{broken")
    assert.equal(readClientDeviceId(bad), "")
    assert.equal(readClientDeviceId(join(dir, "nope.json")), "")
    const good = join(dir, "good.json")
    writeFileSync(good, JSON.stringify({ device_id: FAKE_ID }))
    assert.equal(readClientDeviceId(good), FAKE_ID)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("persistDeviceId：原子写后无残留 tmp；readPersistedDeviceId 校验形状", () => {
  const dir = tmp()
  const file = join(dir, "sub", "d.json")
  try {
    assert.equal(persistDeviceId(FAKE_ID, file), true)
    assert.equal(readPersistedDeviceId(file), FAKE_ID)
    assert.equal(existsSync(`${file}.tmp`), false)
    writeFileSync(file, JSON.stringify({ id: "garbage" }))
    assert.equal(readPersistedDeviceId(file), "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("deriveWithAddon：addon 缺失 / 非 addon 文件都拒绝", async () => {
  const dir = tmp()
  try {
    await assert.rejects(deriveWithAddon(join(dir, "nope.node")), /不存在/)
    const notAddon = join(dir, "fake.node")
    writeFileSync(notAddon, randomBytes(64))
    await assert.rejects(deriveWithAddon(notAddon))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})