// src/device.mjs —— DuMate 设备 ID（X-Dumate-Device-Id）
//
// 形状：`1|windows.<64hex>`。官方算法（三重实证）：
//   device_id = "1|windows." + hex(HMAC-SHA256(key=MachineGuid, msg="qianfan"))
//
// **默认：每账号独立虚拟设备**（用户 2026-12-01 裁定，反风控隔离）：
//   首次为某 uid 生成随机 GUID → HMAC 派生 → 按 uid 持久化（0600），之后稳定复用。
//   不同账号设备互不相同，且**不等于**使用者本机/作者的真实设备指纹。
//   形状与官方完全一致（1|windows.64hex），服务端无法区分虚拟与真实。
// **可选：device_mode="machine"** 才用本机真实链（addon → JS HMAC → 客户端落盘 → 自持久化），
//   供「桌面导入且想与官方客户端同设备」的场景。
//
// ⚠ 只写 ~/.cache/magpie（0600 原子写），绝不写客户端目录；不发起网络请求。

import { createHmac, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { USER_DATA_DIR_NAME } from "./context.mjs"

/** 官方 addon（随包携带，SHA256 见 vendor/SHA256SUMS.txt） */
export const ADDON_PATH = fileURLToPath(new URL("../vendor/device_info.node", import.meta.url))

/** 设备 ID 形状（测试断言用；绝不把真实 hex 写进任何文件） */
export const DEVICE_ID_RE = /^1\|windows\.[0-9a-f]{64}$/

const ADDON_TIMEOUT_MS = 5_000

/** 自己的持久化文件（只写 ~/.cache/magpie，不碰 ~/.config/magpie） */
export function persistedDeviceFile() {
  return join(homedir(), ".cache", "magpie", "dumate-device.json")
}

/** 客户端数据目录（与 desktop-import 同口径；支持 DUMATE_USER_DATA_DIR 覆盖） */
export function deviceUserDataDir() {
  if (process.env.DUMATE_USER_DATA_DIR) return process.env.DUMATE_USER_DATA_DIR
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming")
  return join(appData, USER_DATA_DIR_NAME)
}

/** 客户端落盘的设备指纹文件（客户端报告 §4.2 的真实路径） */
export function clientDeviceIdFile(userDataDir = deviceUserDataDir()) {
  return join(userDataDir, "qianfan_desk_xdg", "data", "sts", "device_id.json")
}

/**
 * 纯 JS 复算：HMAC-SHA256(key=machineGuid, msg="qianfan")。
 * @param {string} machineGuid 注册表 MachineGuid 原值（含连字符的字符串）
 * @returns {string} `1|windows.<64hex>`
 */
export function deriveDeviceIdFromGuid(machineGuid) {
  const guid = String(machineGuid ?? "").trim()
  if (!guid) throw new Error("MachineGuid 为空")
  return `1|windows.${createHmac("sha256", guid).update("qianfan").digest("hex")}`
}

/** 读注册表 MachineGuid（显式 64 位视图，避免 WOW64 重定向）。失败返回空串。 */
export function readMachineGuid() {
  if (process.platform !== "win32") return ""
  try {
    const out = execFileSync(
      "reg",
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"],
      { encoding: "utf8", timeout: 5_000, windowsHide: true },
    )
    const line = out.split("\n").find((l) => /MachineGuid/i.test(l) && /REG_SZ/i.test(l))
    return line?.split("REG_SZ")[1]?.trim() ?? ""
  } catch {
    return ""
  }
}

/**
 * 在 worker 里加载官方 addon 并调 deriveDeviceID()，5s 超时保护。
 * addon 是纯 N-API（无 Electron 依赖，Node ≥22 可 require）；
 * 放 worker 是为了挂死时能 terminate，不拖死宿主进程。
 * @param {string} [addonPath]
 * @returns {Promise<string>} 设备 ID
 */
export function deriveWithAddon(addonPath = ADDON_PATH) {
  return new Promise((resolve, reject) => {
    if (!existsSync(addonPath)) {
      reject(new Error(`device_info.node 不存在：${addonPath}`))
      return
    }
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      (async () => {
        try {
          const addon = require(workerData.addonPath);
          if (typeof addon.deriveDeviceID !== "function") throw new Error("addon 缺少 deriveDeviceID 导出");
          const id = await addon.deriveDeviceID();
          parentPort.postMessage({ ok: true, id: String(id ?? "") });
        } catch (e) {
          parentPort.postMessage({ ok: false, error: String(e && e.message ? e.message : e) });
        }
      })();
    `
    let worker
    try {
      worker = new Worker(code, { eval: true, workerData: { addonPath } })
    } catch (e) {
      reject(e)
      return
    }
    const timer = setTimeout(() => {
      worker.terminate().catch(() => {})
      reject(new Error(`device_info.node 派生超时（>${ADDON_TIMEOUT_MS}ms）`))
    }, ADDON_TIMEOUT_MS)
    worker.once("message", (msg) => {
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      if (msg?.ok && DEVICE_ID_RE.test(msg.id)) resolve(msg.id)
      else reject(new Error(msg?.error || `addon 返回形状非法：${String(msg?.id ?? "").slice(0, 24)}…`))
    })
    worker.once("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    worker.once("exit", (code) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`device worker 退出码 ${code}`))
    })
  })
}

/** 读客户端落盘 device_id.json（存在才读；形状非法视为没有）。 */
export function readClientDeviceId(file = clientDeviceIdFile()) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    const id = String(v?.device_id ?? "")
    return DEVICE_ID_RE.test(id) ? id : ""
  } catch {
    return ""
  }
}

/** 读自己持久化的值。 */
export function readPersistedDeviceId(file = persistedDeviceFile()) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    const id = String(v?.id ?? "")
    return DEVICE_ID_RE.test(id) ? id : ""
  } catch {
    return ""
  }
}

/** 0600 原子写（临时文件 + rename；失败不影响主流程）。 */
export function persistDeviceId(id, file = persistedDeviceFile()) {
  let tmp = null
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify({ id, at: new Date().toISOString() }), { mode: 0o600, flag: "wx" })
    renameSync(tmp, file)
    return true
  } catch {
    if (tmp) {
      try {
        rmSync(tmp, { force: true })
      } catch {}
    }
    return false
  }
}

/**
 * 获取设备 ID。链：addon → 纯 JS HMAC → 客户端 sts 落盘 → 自持久化。
 * 成功值持久化（0600 原子写）；全部失败抛错。
 *
 * @param {{addonPath?:string, clientFile?:string, persistFile?:string, guid?:string}} [opts] 测试注入用
 * @returns {Promise<{id:string, hex:string}>} hex = 去掉 `1|windows.` 前缀
 */
export async function getDeviceId(opts = {}) {
  const persistFile = opts.persistFile ?? persistedDeviceFile()
  const attempt = async (fn) => {
    try {
      const id = await fn()
      if (id && DEVICE_ID_RE.test(id)) {
        persistDeviceId(id, persistFile)
        return { id, hex: id.slice("1|windows.".length) }
      }
    } catch {}
    return null
  }

  // ① 官方 addon
  const viaAddon = await attempt(() => deriveWithAddon(opts.addonPath ?? ADDON_PATH))
  if (viaAddon) return viaAddon

  // ② 纯 JS HMAC 复算（MachineGuid 可注入假值做单测）
  const viaHmac = await attempt(() => {
    const guid = opts.guid !== undefined ? opts.guid : readMachineGuid()
    return guid ? deriveDeviceIdFromGuid(guid) : ""
  })
  if (viaHmac) return viaHmac

  // ③ 客户端落盘（存在才读）
  const viaClient = await attempt(() => readClientDeviceId(opts.clientFile ?? clientDeviceIdFile()))
  if (viaClient) return viaClient

  // ④ 自己持久化的旧值
  const viaPersisted = await attempt(() => readPersistedDeviceId(persistFile))
  if (viaPersisted) return viaPersisted

  throw new Error("无法获取 DuMate 设备 ID：addon / MachineGuid / 客户端落盘 / 本地缓存全部不可用")
}

/** 每账号虚拟设备持久化文件（按 uid 隔离；只写 ~/.cache/magpie）。 */
export function perAccountDeviceFile(uid) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default"
  return join(homedir(), ".cache", "magpie", `dumate-device-${safe}.json`)
}

/**
 * 每账号独立虚拟设备（默认）。首次为该 uid 生成随机 GUID → HMAC 派生 → 持久化；之后稳定复用。
 * 形状与官方一致；不同 uid 设备互不相同；不等于本机/作者真实指纹。
 * @param {string} uid 稳定账号身份（bceAccountId）
 * @param {{persistFile?:string, guid?:string}} [opts] 测试注入
 * @returns {Promise<{id:string, hex:string, virtual:true}>}
 */
export async function getVirtualDeviceId(uid, opts = {}) {
  const file = opts.persistFile ?? perAccountDeviceFile(uid)
  const existing = readPersistedDeviceId(file)
  const id = existing || deriveDeviceIdFromGuid(opts.guid !== undefined ? opts.guid : randomUUID())
  if (!existing) persistDeviceId(id, file)
  return { id, hex: id.slice("1|windows.".length), virtual: true }
}

/**
 * 账号级设备入口（index 用）。mode="machine" 走本机真实链；否则（默认 "virtual"）每账号虚拟设备。
 * @param {string} uid
 * @param {{mode?:string, addonPath?:string, clientFile?:string, persistFile?:string, guid?:string}} [opts]
 */
export async function getDeviceIdForAccount(uid, opts = {}) {
  if (opts.mode === "machine") {
    const r = await getDeviceId(opts)
    return { ...r, virtual: false }
  }
  return getVirtualDeviceId(uid, opts)
}