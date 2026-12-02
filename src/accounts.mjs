// src/accounts.mjs —— 「本插件所有已登录账号」的只读枚举（跨账号互邀用）
//
// 数据来源（与 preferred.mjs 同一套，**只读**，非官方插件 API，结构变了必须容错）：
//   ~/.config/magpie/logins.json        agent / home / first / order（判定账号行与顺序）
//   ~/.config/magpie/plugin-auth.json   <home> → auth 条目（access/metadata）
//
// 三条硬规矩：
//   ① 宿主目录只读；本模块不写任何文件、不联网。
//   ② 只认 `agent === "plugin:<provider>"` 且 home 非空的行；别的供应商的行不碰。
//   ③ 读失败 / 坏 JSON / 结构变了 → 返回 []，**绝不抛**（宿主里抛 = 插件消失）。
//
// 凭据解析交给调用方注入的 credsOf（与登录链同一实现，避免两套解析分叉）。
// 返回顺序 = magpie 账号页顺序（first === true → 最小正 order → 原数组顺序），
// 调用方的「首选优先」直接取第一个即可。
//
// ⚠ 返回值含运行时凭据（cookieHeader 等）：只在内存里传给兑换调用，
//   **绝不落盘、绝不进日志/文案**。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function readJsonFile(file) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, "utf8")) }
  } catch {
    return { ok: false }
  }
}

/** 账号页顺序：first → 最小正 order → 原数组顺序（与 preferred.pickPreferredRow 同语义）。 */
function orderRows(rows, provider) {
  const agent = `plugin:${textOf(provider)}`
  const live = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row)) continue
    if (textOf(row.agent) !== agent) continue
    if (!textOf(row.home)) continue
    live.push(row)
  }
  const orderOf = (row) => {
    const n = Number(row.order)
    return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY
  }
  // 稳定排序：first 优先，其次正 order，最后保持原数组顺序（sort 稳定性保证）
  return live
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const fa = a.row.first === true ? 0 : 1
      const fb = b.row.first === true ? 0 : 1
      if (fa !== fb) return fa - fb
      const oa = orderOf(a.row)
      const ob = orderOf(b.row)
      if (oa !== ob) return oa < ob ? -1 : 1
      return a.i - b.i
    })
    .map((x) => x.row)
}

/**
 * 枚举本插件全部已登录账号的运行时凭据。
 *
 * @param {string} provider 供应商标识（如 "dumate"）
 * @param {{configDir?: string, credsOf?: (auth: object) => object}} [options]
 *   configDir 默认 ~/.config/magpie（测试注入临时目录）；
 *   credsOf 默认原样返回 auth 条目（集成层必须注入 src/credential.mjs 的 credsOf）。
 * @returns {Array<object>} 按账号页顺序；读不到 / 无行 / 无凭据 → []。不抛。
 */
export function readLoggedInCreds(provider, options = {}) {
  try {
    const wanted = textOf(provider)
    if (!wanted || !isRecord(options)) return []
    const configDir = options.configDir === undefined
      ? join(homedir(), ".config", "magpie")
      : textOf(options.configDir)
    if (!configDir) return []
    const credsOf = typeof options.credsOf === "function" ? options.credsOf : (auth) => auth

    const loginsRead = readJsonFile(join(configDir, "logins.json"))
    if (!loginsRead.ok || !Array.isArray(loginsRead.value)) return []
    const authRead = readJsonFile(join(configDir, "plugin-auth.json"))
    if (!authRead.ok || !isRecord(authRead.value)) return []
    const authMap = authRead.value

    const out = []
    const seen = new Set()
    for (const row of orderRows(loginsRead.value, wanted)) {
      const home = textOf(row.home)
      if (!home || seen.has(home)) continue
      seen.add(home)
      if (!Object.prototype.hasOwnProperty.call(authMap, home)) continue
      const entry = authMap[home]
      if (!isRecord(entry)) continue
      const creds = credsOf(entry)
      if (!isRecord(creds) || !textOf(creds.cookieHeader)) continue
      out.push(creds)
    }
    return out
  } catch {
    return []
  }
}