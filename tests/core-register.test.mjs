// tests/core-register.test.mjs —— 可选设备注册（默认跳过 / 有渠道码才调 / 幂等）
// lead 实测裁定：channel 端点需已注册渠道码；核心 2api 不需要注册。

import test from "node:test"
import assert from "node:assert/strict"

import {
  normalizeSerialNumber,
  readSerialNumber,
  ensureDeviceRegistered,
  _resetRegisterCaches,
} from "../src/register.mjs"
import { CONSOLE_BASE } from "../src/context.mjs"

const DEVICE = `1|windows.${"12".repeat(32)}`
const CREDS = { cookieHeader: "bce-sessionid=FAKE-REG", csrftoken: "csrf" }

function okRegistered(flag = true) {
  return new Response(
    JSON.stringify({ code: 0, message: "", success: true, result: { deviceRegistered: flag } }),
    { status: 200 },
  )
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

test("normalizeSerialNumber：修剪 / 折叠空白 / 占位串归零 / 大写", () => {
  assert.equal(normalizeSerialNumber("  abc123  "), "ABC123")
  assert.equal(normalizeSerialNumber("a  b\tc"), "A B C")
  assert.equal(normalizeSerialNumber("To be filled by O.E.M."), "")
  assert.equal(normalizeSerialNumber("None"), "")
  assert.equal(normalizeSerialNumber("Default String"), "")
  assert.equal(normalizeSerialNumber(""), "")
  assert.equal(normalizeSerialNumber(null), "")
})

test("readSerialNumber：BIOS 失败回退 VolumeSerial（mock exec）", async () => {
  _resetRegisterCaches()
  const scripts = []
  const execImpl = (script) => {
    scripts.push(script)
    if (script.includes("Win32_BIOS")) throw new Error("no bios")
    return " vol-serial-9 "
  }
  const serial = await readSerialNumber({ execImpl, force: true })
  assert.equal(serial, "VOL-SERIAL-9")
  assert.equal(scripts.length, 2)
  _resetRegisterCaches()
})

test("readSerialNumber：两路都失败回退空串", async () => {
  _resetRegisterCaches()
  const execImpl = () => {
    throw new Error("denied")
  }
  assert.equal(await readSerialNumber({ execImpl, force: true }), "")
  _resetRegisterCaches()
})

test("无渠道码 → 默认跳过（零网络、零 serial 读取）", async () => {
  _resetRegisterCaches()
  const f = mockFetch([okRegistered()])
  assert.equal(await ensureDeviceRegistered(CREDS, DEVICE, { fetchImpl: f, serial: "X" }), false)
  assert.equal(f.calls.length, 0)
})

test("有渠道码 → POST deviceRegister，body 含 device_id/serial_number/channel", async () => {
  _resetRegisterCaches()
  const f = mockFetch([okRegistered(true)])
  const ok = await ensureDeviceRegistered(
    { ...CREDS, channelCode: "registered-channel" },
    DEVICE,
    { fetchImpl: f, serial: "abc-123" },
  )
  assert.equal(ok, true)
  assert.equal(f.calls[0].url, `${CONSOLE_BASE}/api/dumate/channel/deviceRegister`)
  const body = JSON.parse(f.calls[0].init.body)
  assert.equal(body.device_id, DEVICE)
  assert.equal(body.serial_number, "ABC-123")
  assert.equal(body.channel, "registered-channel")
})

test("幂等：同账号同设备第二次零网络", async () => {
  _resetRegisterCaches()
  const f = mockFetch([okRegistered(true), okRegistered(true)])
  const creds = { ...CREDS, channelCode: "ch-1" }
  await ensureDeviceRegistered(creds, DEVICE, { fetchImpl: f, serial: "S" })
  await ensureDeviceRegistered(creds, DEVICE, { fetchImpl: f, serial: "S" })
  assert.equal(f.calls.length, 1)
  _resetRegisterCaches()
})

test("deviceRegistered:false → 抛错（调用方负责不阻塞）", async () => {
  _resetRegisterCaches()
  const f = mockFetch([okRegistered(false)])
  await assert.rejects(
    ensureDeviceRegistered({ ...CREDS, channelCode: "ch-2" }, DEVICE, { fetchImpl: f, serial: "S" }),
    /未确认注册/,
  )
  _resetRegisterCaches()
})

test("缺凭据 / 缺设备 ID → 跳过", async () => {
  const f = mockFetch([])
  assert.equal(await ensureDeviceRegistered({}, DEVICE, { fetchImpl: f }), false)
  assert.equal(await ensureDeviceRegistered({ ...CREDS, channelCode: "c" }, "", { fetchImpl: f }), false)
  assert.equal(f.calls.length, 0)
})