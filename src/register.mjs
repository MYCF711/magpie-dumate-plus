// src/register.mjs —— 设备注册（可选 best-effort，默认跳过）
//
// 端点（Go 后端字符串确证）：
//   POST https://console.bce.baidu.com/api/dumate/channel/deviceRegister
//   请求体 json tag：device_id / serial_number
//   响应 result：{deviceRegistered: bool}
//
// ⚠ lead 实测裁定（2026-12-01，8 组 channel 值探针）：这是 **connector/CLI 渠道**
//   设备注册，channel 必须是已注册渠道码，通用字符串一律「参数错误:channel unsupported」。
//   **核心 2api 不需要它**（无注册直接聊天实测 200）。因此：
//   仅当用户提供渠道码（auth.metadata.channelCode）时才调用；默认跳过、不阻塞任何流程。
//
// serial_number 来自 Win32_BIOS SerialNumber（normalizeSerialNumber 归一化）；
// 读不到回退系统盘 VolumeSerialNumber，再回退空串。

import { execFileSync } from "node:child_process"
import { CHANNEL } from "./context.mjs"
import { createConsoleApi } from "./console-api.mjs"
import { cookieFingerprint } from "./cookie.mjs"

const REGISTER_PATH = "/api/dumate/channel/deviceRegister"

/** 主板厂商占位串不算序列号。 */
const PLACEHOLDER_SERIAL =
  /^(none|to be filled by o\.e\.m\.|default string|system serial number|not available|unknown|o\.e\.m\.)$/i

/** 归一化：修剪 + 折叠空白 + 占位串归零 + 大写。 */
export function normalizeSerialNumber(raw) {
  const s = String(raw ?? "").trim().replace(/\s+/g, " ")
  if (!s || PLACEHOLDER_SERIAL.test(s)) return ""
  return s.toUpperCase()
}

function powerShell(script) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: 5_000, windowsHide: true },
  ).trim()
}

let cachedSerial = null

/**
 * 读本机序列号（进程内缓存；机器级事实，不按账号区分）。
 * @param {{execImpl?:(script:string)=>string, force?:boolean}} [o] 测试注入用
 * @returns {Promise<string>}
 */
export async function readSerialNumber({ execImpl = powerShell, force = false } = {}) {
  if (cachedSerial !== null && !force) return cachedSerial
  let serial = ""
  if (process.platform === "win32") {
    try {
      serial = normalizeSerialNumber(execImpl("(Get-CimInstance Win32_BIOS).SerialNumber"))
    } catch {}
    if (!serial) {
      try {
        serial = normalizeSerialNumber(
          execImpl("(Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='C:'\").VolumeSerialNumber"),
        )
      } catch {}
    }
  }
  cachedSerial = serial
  return serial
}

/** 进程内幂等缓存：deviceId + 凭据指纹（每账号一把，不用显示名）。 */
const registered = new Set()

/**
 * 幂等设备注册（可选）。**无渠道码（creds.channelCode）直接跳过返回 false**；
 * 有渠道码才 POST，已注册（deviceRegistered:true）即成功。
 * @param {{cookieHeader:string, csrftoken?:string, channelCode?:string}} creds
 * @param {string} deviceId `1|windows.<64hex>`
 * @param {{fetchImpl?:Function, serial?:string, channel?:string}} [o] serial 注入用（测试）
 * @returns {Promise<boolean>}
 */
export async function ensureDeviceRegistered(creds, deviceId, { fetchImpl = fetch, serial, channel = CHANNEL } = {}) {
  const channelCode = String(creds?.channelCode ?? "")
  if (!channelCode || !creds?.cookieHeader || !deviceId) return false
  const key = `${deviceId}\n${cookieFingerprint(creds.cookieHeader)}\n${channelCode}`
  if (registered.has(key)) return true

  const serialNumber = serial !== undefined ? normalizeSerialNumber(serial) : await readSerialNumber()
  const api = createConsoleApi({
    cookieHeader: creds.cookieHeader,
    csrftoken: creds.csrftoken,
    deviceId,
    channel,
    fetchImpl,
  })
  const result = await api.post(REGISTER_PATH, {
    device_id: deviceId,
    serial_number: serialNumber,
    channel: channelCode,
  })
  if (result?.deviceRegistered === true) {
    registered.add(key)
    return true
  }
  throw Object.assign(
    new Error(`deviceRegister 未确认注册（deviceRegistered=${JSON.stringify(result?.deviceRegistered)}）`),
    { status: 200, code: "internal_error", signIn: "kept" },
  )
}

/** 测试用：清幂等缓存与序列号缓存。 */
export function _resetRegisterCaches() {
  registered.clear()
  cachedSerial = null
}