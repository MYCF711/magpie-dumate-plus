// src/cookie.mjs —— DuMate 桌面 Cookie 解密与请求头序列化
//
// 协议出处（逐字复刻，lead 2026-12-01 裁定按官方原文）：
//   · 解密：%APPDATA%\qianfan-desktop-app\auth.json + 同目录 .cookie-key（32 字节裸钥）
//     AES-256-GCM，密文布局 base64( iv(12) || authTag(16) || ciphertext )，
//     明文 = Electron 标准 cookie 数组 JSON。
//     官方实现：app.asar/build-ts-electron/lib/crypto/cookie.js:19-21,28-30。
//   · 序列化：官方 utils/cookie.js:148-167 —— 域过滤（无 domain 视为匹配；去前导 `.`
//     后 host===domain || host.endsWith("."+domain)）；值去**首尾**引号
//     /^["']+|["']+$/g；含 [:|;=\s] 任一字符重新加双引号；`name=value` 用 `; ` 连接。
//     ⚠ 任何别的拼法都会被 POST 端点拒成「登录凭证已过期」（伪装成会话失效）。
//   · csrftoken：官方 utils/cookie.js:127-144 —— 目标域 bce-user-info cookie 的值去首尾引号。
//
// ⚠ 只读客户端目录，绝不写。本文件不发起任何网络请求。

import { createDecipheriv, createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SESSION_COOKIE_NAMES } from "./context.mjs"

const IV_LENGTH = 12
const TAG_LENGTH = 16

/**
 * 解一段 auth.json 密文（AES-256-GCM，iv12+tag16+ct，base64）。
 * @param {string} encrypted base64 密文
 * @param {Buffer} key 32 字节裸钥（.cookie-key 原文）
 * @returns {object[]} Electron cookie 数组
 */
export function decryptCookieBlob(encrypted, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error(`.cookie-key 必须是 32 字节裸钥，收到 ${key?.length ?? 0}`)
  }
  const blob = Buffer.from(String(encrypted ?? ""), "base64")
  if (blob.length < IV_LENGTH + TAG_LENGTH + 1) {
    throw new Error("cookie 密文太短（布局 iv12+tag16+ct）")
  }
  const iv = blob.subarray(0, IV_LENGTH)
  const tag = blob.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
  const ct = blob.subarray(IV_LENGTH + TAG_LENGTH)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8")
  const parsed = JSON.parse(plain)
  if (!Array.isArray(parsed)) throw new Error("cookie payload must be an array")
  return parsed
}

/** 过滤明确已过期的持久 cookie；session cookie（无 expirationDate）保留。 */
export function filterExpiredCookies(cookies, nowSeconds = Date.now() / 1000) {
  return (cookies ?? []).filter(
    (c) => typeof c?.expirationDate !== "number" || c.expirationDate > nowSeconds,
  )
}

/**
 * 读桌面客户端全部账号 profile（只读）。
 *
 * auth.json 结构（客户端报告 §3.1）：
 *   { cookies, activeProfileId, accountProfiles: [{profileId, loginType:"bce",
 *     bceAccountId, bceUserId, displayName, encryptedCookies}] }
 * 逐 profile 解密；激活 profile 的 encryptedCookies 缺失时回退顶层 cookies；
 * loginType !== "bce" 跳过；无 accountProfiles 的旧版按单账号解顶层 cookies。
 *
 * @param {string} userDataDir 客户端数据目录（%APPDATA%\qianfan-desktop-app）
 * @returns {{profileId:string,bceAccountId:string,bceUserId:string,displayName:string,cookies:object[],active:boolean}[]}
 */
export function decryptDesktopCookies(userDataDir) {
  const auth = JSON.parse(readFileSync(join(userDataDir, "auth.json"), "utf8"))
  const key = readFileSync(join(userDataDir, ".cookie-key"))
  const activeId = String(auth?.activeProfileId ?? "")
  const profiles = []
  const list = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : []

  for (const p of list) {
    if (!p || typeof p !== "object") continue
    if (p.loginType && p.loginType !== "bce") continue
    const isActive = String(p.profileId ?? "") === activeId && activeId !== ""
    const encrypted = p.encryptedCookies || (isActive ? auth.cookies : "")
    if (!encrypted) continue
    let cookies
    try {
      cookies = decryptCookieBlob(encrypted, key)
    } catch {
      continue // 单个 profile 解密失败不拖垮其它账号
    }
    profiles.push({
      profileId: String(p.profileId ?? ""),
      bceAccountId: String(p.bceAccountId ?? ""),
      bceUserId: String(p.bceUserId ?? ""),
      displayName: String(p.displayName ?? ""),
      cookies: filterExpiredCookies(cookies),
      active: isActive,
    })
  }

  // 旧版单账号 / 全部 profile 解密失败：回退顶层 cookies
  if (!profiles.length && auth?.cookies) {
    profiles.push({
      profileId: activeId,
      bceAccountId: "",
      bceUserId: "",
      displayName: "",
      cookies: filterExpiredCookies(decryptCookieBlob(auth.cookies, key)),
      active: true,
    })
  }
  return profiles
}

/**
 * Cookie 请求头序列化 —— 官方 utils/cookie.js:148-167 逐字复刻。
 * @param {object[]} cookies cookie 数组
 * @param {string} hostname 目标主机名
 * @returns {string}
 */
export function buildCookieHeader(cookies, hostname) {
  if (!cookies || cookies.length === 0) return ""
  const matched = cookies.filter((c) => {
    if (!c?.domain) return true
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain
    return hostname === domain || hostname.endsWith("." + domain)
  })
  return matched
    .map((c) => {
      let val = String(c.value ?? "").replace(/^["']+|["']+$/g, "")
      if (/[:|;=\s]/.test(val)) val = `"${val}"`
      return `${c.name}=${val}`
    })
    .join("; ")
}

/**
 * csrftoken = 目标域 bce-user-info cookie 的值（去首尾引号）。
 * 官方 utils/cookie.js:127-144：hostname 与 domain 都必须存在且严格域匹配。
 * @param {object[]} cookies
 * @param {string} hostname
 * @returns {string} 没有则空串
 */
export function extractCsrfToken(cookies, hostname) {
  const found = (cookies ?? []).find((c) => {
    if (c?.name !== "bce-user-info") return false
    if (!hostname || !c.domain) return false
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain
    return hostname === domain || hostname.endsWith("." + domain)
  })
  if (found && found.value) {
    return String(found.value).replace(/^["']+|["']+$/g, "")
  }
  return ""
}

/**
 * 从 **Cookie 头**里取 csrftoken：即 `bce-user-info` 的值（去首尾引号）。
 *
 * 为什么不能直接用 `extractCsrfToken()`：手动粘贴的 Cookie 头（`parseCookieHeader`）没有
 * `domain`，而那支函数按官方语义要求 host 与 domain **都**存在且严格匹配，于是永远返回空，
 * 调用方回退成 `bceAccountId`。这件事只在写端点暴露：GET loginBonusInfo 不看 csrftoken、
 * 读正常；POST loginBonus 带着「账号 id 冒充的 csrftoken」被服务端判成「登录凭证已过期」。
 * （issue #18：本地 source=desktop 成功、NAS source=manual 失败，Cookie 指纹一致 —— 差的正是这个头。）
 *
 * 头本身是给 console host 的，所以头里的 `bce-user-info` 直接就是 console 的 csrf 值，
 * 不需要再问 domain。
 * @param {string} header Cookie 请求头
 * @returns {string} 没有该 cookie 时返回空串
 */
export function csrfTokenFromCookieHeader(header) {
  const m = String(header ?? "").match(/(?:^|;\s*)bce-user-info=([^;]*)/)
  if (!m) return ""
  return String(m[1] ?? "").trim().replace(/^["']+|["']+$/g, "")
}

/**
 * PC/console 会话必需 cookie 是否齐备（bce-sessionid 或 bce-long-term-sessionid）。 */
export function hasRequiredCookies(cookies) {  return (cookies ?? []).some(
    (c) => SESSION_COOKIE_NAMES.includes(c?.name) && typeof c.value === "string" && c.value !== "",
  )
}

/** Cookie 头指纹（sha256 前 16 hex）—— token 单飞缓存键，不含原始值。 */
export function cookieFingerprint(cookieHeader) {
  return createHash("sha256").update(String(cookieHeader ?? "")).digest("hex").slice(0, 16)
}

/**
 * 把用户粘贴的 Cookie 头解析成 cookie 数组（手动登录路）。
 * 值去首尾引号；不发明 domain（视为匹配所有目标域，buildCookieHeader 会原样带上）。
 * @param {string} header
 * @returns {{name:string,value:string}[]}
 */
export function parseCookieHeader(header) {
  const out = []
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim().replace(/^["']+|["']+$/g, "")
    if (!name) continue
    out.push({ name, value })
  }
  return out
}