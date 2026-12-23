// src/credential.mjs —— 与厂商无关的凭据读取、分类与身份标识 + DuMate credsOf
//
// 形状识别由各插件注入；这里不保存凭据、不访问网络，也不读写缓存文件。

import { createHash } from "node:crypto"
import { CONSOLE_BASE } from "./context.mjs"
import { extractCsrfToken, csrfTokenFromCookieHeader, cookieFingerprint, parseCookieHeader } from "./cookie.mjs"

/**
 * 读取原始凭据，优先级为 access → key → token，并去掉首尾空白。
 * refresh 只用于 uidOf 的身份指纹，不在这里冒充可调用上游的访问凭据。
 *
 * @param {{access?: *, key?: *, token?: *}} [auth] magpie 的 auth 对象
 * @returns {string} 没有凭据时返回空串
 */
export function rawCredentialOf(auth) {
  if (!auth) return ""
  for (const candidate of [auth.access, auth.key, auth.token]) {
    const value = String(candidate || "").trim()
    if (value) return value
  }
  return ""
}

/**
 * 计算凭据的 12 位 SHA-256 指纹，仅用于区分账号，不参与鉴权。
 *
 * @param {*} raw 原始凭据
 * @returns {string} 小写十六进制指纹，不包含原始 token
 */
export function fingerprint(raw) {
  return createHash("sha256").update(String(raw || "")).digest("hex").slice(0, 12)
}

/**
 * 读取 auth.metadata；缺失、null 或非对象时返回新的空对象。
 *
 * @param {{metadata?: *}} [auth] magpie 的 auth 对象
 * @returns {Record<string, *>} 原 metadata 对象或空对象
 */
export function metadataOf(auth) {
  return auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
}

/**
 * 解析凭据种类，严格按 cached.kind → metadata.kind → shape detector 的顺序。
 *
 * shapeDetector 接收原始凭据，可返回种类字符串，或返回带 kind 字段的对象；
 * 未提供探测器、探测器无结果时回退为 "unknown"。前两级已有 kind 时不调用探测器。
 *
 * @param {*} auth magpie 的 auth 对象
 * @param {{kind?: *}} [cached] 调用方已识别并缓存的记录
 * @param {(raw: string) => (string | {kind?: *} | null | undefined)} [shapeDetector] 厂商形状探测器
 * @returns {string}
 */
export function credentialKindOf(auth, cached, shapeDetector) {
  if (cached?.kind) return String(cached.kind)
  const metadataKind = metadataOf(auth).kind
  if (metadataKind) return String(metadataKind)
  if (typeof shapeDetector !== "function") return "unknown"
  const detected = shapeDetector(rawCredentialOf(auth))
  const kind = detected && typeof detected === "object" ? detected.kind : detected
  return kind ? String(kind) : "unknown"
}

/**
 * 解析账号身份，优先级为 record.userId → metadata.userId → auth.uid → 凭据指纹。
 * 指纹是最后回退，绝不直接返回原始 token。
 *
 * @param {*} auth magpie 的 auth 对象
 * @param {{userId?: *}} [record] 厂商用户记录
 * @returns {string} 没有任何身份或凭据时返回空串
 */
export function uidOf(auth, record) {
  // refresh_token 通常比 access_token 稳定；有它时优先作为账号身份，仍只存指纹。
  const refresh = String(auth?.refresh || "").trim()
  const raw = refresh || rawCredentialOf(auth)
  return String(record?.userId || metadataOf(auth).userId || auth?.uid || (raw ? fingerprint(raw) : ""))
}

// ── DuMate 专用：auth → 运行时 creds ─────────────────────────────────
//
// 登录成功对象：access = "cookie:<完整Cookie头>"，metadata 存
// cookies / bceAccountId / displayName / profileId / source / csrftoken / kind。
// 凭据种类只按 cached → metadata.kind → 形状探测（坑 30），不按 auth.type 猜。

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname

/**
 * 把 magpie auth 记录解析成运行时凭据。
 * @param {*} auth magpie 的 auth 对象
 * @returns {{cookieHeader:string, csrftoken:string, bceAccountId:string, displayName:string, uid:string, cookies:object[], source:string, profileId:string}}
 */
export function credsOf(auth) {
  const meta = metadataOf(auth)
  const raw = rawCredentialOf(auth)
  const cookieHeader = raw.startsWith("cookie:")
    ? raw.slice("cookie:".length)
    : String(meta.cookieHeader ?? "")
  const cookies = Array.isArray(meta.cookies)
    ? meta.cookies
    : cookieHeader
      ? parseCookieHeader(cookieHeader)
      : []
  const bceAccountId = String(meta.bceAccountId ?? auth?.uid ?? "")
  // csrftoken = bce-user-info 值。
  // 手动 Cookie 迁移（source=manual）的 cookies 没有 domain、旧记录里 metadata.csrftoken
  // 还可能存的是回退值 bceAccountId —— 所以：
  //   ① 先看 cookies 上带 domain 的 bce-user-info（desktop 源）；
  //   ② 再看 Cookie 头里的 bce-user-info（manual 源 / 旧记录自愈）；
  //   ③ metadata.csrftoken 只有在不是「账号 id 冒充」时才优先（保留旧测试的显式覆盖语义）；
  //   ④ 都没有才回退 bceAccountId。
  // 少了 ②，manual 源就会把账号 id 当 csrftoken 发出去 → 写端点被判「登录凭证已过期」（#18）。
  const cookieCsrf = extractCsrfToken(cookies, CONSOLE_HOST) || csrfTokenFromCookieHeader(cookieHeader)
  const metaCsrf = String(meta.csrftoken ?? "")
  const csrftoken =
    (metaCsrf && metaCsrf !== bceAccountId ? metaCsrf : cookieCsrf) || metaCsrf || bceAccountId
  const displayName = String(meta.displayName ?? auth?.accountId ?? "")
  const uid = bceAccountId || String(auth?.uid ?? "") || (cookieHeader ? cookieFingerprint(cookieHeader) : "")
  return {
    cookieHeader,
    csrftoken,
    bceAccountId,
    displayName,
    uid,
    cookies,
    source: String(meta.source ?? ""),
    profileId: String(meta.profileId ?? ""),
    // 可选 connector/CLI 渠道码：有才触发 deviceRegister（默认跳过）
    channelCode: String(meta.channelCode ?? ""),
  }
}
