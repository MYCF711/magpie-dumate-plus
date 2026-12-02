// src/token.mjs —— 网关 Bearer token 管理（Cookie → token → Bearer）
//
// 协议（上游报告 b.1 + 抓包实证）：
//   GET <console>/api/dumate/app/token/get → {code:0, result:{token:"<uuid>", expired_at:"<ISO>"}}
//   · TTL 以 expired_at 为准（服务端 ~24h，实测 13-14h 也出现过），提前 5 分钟刷新；
//     无 expired_at 回退 1h。
//   · 单飞缓存按 cookieFingerprint（每账号一把，不用可重名的显示名）。
//   · 网关 401 → invalidate 清缓存。
//   · 备用发行 host https://www.dumate.cn：**仅网络错误 / 5xx / 2xx 非 JSON 切换**；
//     401/403/429 不切（token 本身 host 无关，两 host 发行同一 token）。

import { CONSOLE_BASE, WEB_BASES, TOKEN_LEAD_MS, TOKEN_FALLBACK_TTL_MS, CHANNEL } from "./context.mjs"
import { createConsoleApi } from "./console-api.mjs"
import { cookieFingerprint } from "./cookie.mjs"

const TOKEN_PATH = "/api/dumate/app/token/get"

/**
 * @param {{fetchImpl?:Function, deviceId?:string, deviceIdFor?:(creds:object)=>string|Promise<string>, channel?:string}} [o]
 *   deviceIdFor：账号级设备解析（虚拟设备默认，index 注入）；优先于固定 deviceId。
 * @returns {{getBearer:(creds:{cookieHeader:string,csrftoken?:string,bceAccountId?:string})=>Promise<string>, invalidate:(creds:object)=>void}}
 */
export function createTokenManager({ fetchImpl = fetch, deviceId, deviceIdFor, channel = CHANNEL } = {}) {
  /** fingerprint → {token, expiresAt} | {inflight:Promise} */
  const cache = new Map()

  async function fetchToken(creds, base) {
    const api = createConsoleApi({
      cookieHeader: creds.cookieHeader,
      csrftoken: creds.csrftoken,
      deviceId: deviceIdFor ? await deviceIdFor(creds) : deviceId,
      base,
      fetchImpl,
      channel,
    })
    const result = await api.get(TOKEN_PATH)
    const token = String(result?.token ?? "")
    if (!token) {
      throw Object.assign(new Error("token/get 未返回 token"), {
        status: 200,
        code: "internal_error",
        signIn: "kept",
      })
    }
    const parsed = Date.parse(String(result?.expired_at ?? ""))
    const expiresAt = Number.isFinite(parsed)
      ? parsed - TOKEN_LEAD_MS
      : Date.now() + TOKEN_FALLBACK_TTL_MS
    return { token, expiresAt }
  }

  async function getBearer(creds) {
    const header = String(creds?.cookieHeader ?? "")
    if (!header) {
      throw Object.assign(new Error("DuMate 未登录（无 Cookie 凭据）"), {
        status: 401,
        code: "sign_in_required",
        signIn: "expired",
      })
    }
    const key = cookieFingerprint(header)
    const hit = cache.get(key)
    if (hit?.token && Date.now() < hit.expiresAt) return hit.token
    if (hit?.inflight) return hit.inflight

    const entry = {}
    const promise = (async () => {
      try {
        let acquired
        try {
          acquired = await fetchToken(creds, CONSOLE_BASE)
        } catch (e) {
          // 登录失效 / 401 / 403 / 429 不切 host；网络错误 / 5xx / 2xx 非 JSON 才切
          const switchable = e?.network === true || e?.nonJson === true || Number(e?.status) >= 500
          if (e?.signIn === "expired" || !switchable) throw e
          acquired = await fetchToken(creds, WEB_BASES[0])
        }
        cache.set(key, { token: acquired.token, expiresAt: acquired.expiresAt })
        return acquired.token
      } finally {
        // 失败时清掉 in-flight 占位，让下次调用重试；成功已被新条目替换
        if (cache.get(key) === entry) cache.delete(key)
      }
    })()
    entry.inflight = promise
    cache.set(key, entry)
    return promise
  }

  function invalidate(creds) {
    cache.delete(cookieFingerprint(String(creds?.cookieHeader ?? "")))
  }

  return { getBearer, invalidate }
}