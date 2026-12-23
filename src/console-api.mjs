// src/console-api.mjs —— BCE 控制台 API 外壳（token / user-info / 积分 / 签到共用）
//
// 请求头集合逐字来自官方客户端抓包实测：
//   Cookie / csrftoken / Content-Type / X-Requested-With / Origin / Referer /
//   dumate-version / X-Dumate-Client-Type / X-Dumate-Device-Id / X-Dumate-Channel /
//   User-Agent(桌面) / Accept-Language
//
// 重定向纪律（上游报告 h.2，R227BOUT 实测修正）：**redirect:"manual" + 3xx→expired**。
// 百度把失效会话 302 到登录页；redirect:"error" 会把它变成 TypeError，丢 expired 信号。
//
// 信封：{logId, code, message, success, result}；成功判据 code===0 && success!==false。
// 失效判据：code 10001/10006、code:"Unauthorized"、「登录凭证已过期/请重新登录/not logged in」、
// 3xx、200+HTML 登录页。429 rate_limit 可重试（signIn kept）。

import {
  CONSOLE_BASE,
  CLIENT_VERSION,
  CHANNEL,
  DESKTOP_UA,
  EXPIRED_API_CODES,
} from "./context.mjs"
import { csrfTokenFromCookieHeader } from "./cookie.mjs"

const TIMEOUT_MS = 15_000
const EXPIRED_TEXT = /登录凭证已过期|请重新登录|not\s+logged\s+in/i
const HTML_LOGIN = /登录|login|<!DOCTYPE|<html/i

/** message 可能是对象 {global:"…"}；拍平成一行可读文本。 */
export function messageText(message) {
  if (message == null) return ""
  if (typeof message === "string") return message
  if (typeof message === "object") {
    return Object.values(message)
      .filter((v) => typeof v === "string")
      .join(" ")
  }
  return String(message)
}

/** console 请求头全集（抓包原样）。base 决定 Origin/Referer（备用 host 时随之变化）。 */
export function consoleHeaders({ cookieHeader, csrftoken, deviceId, channel = CHANNEL, base = CONSOLE_BASE }) {
  const headers = {
    "Cookie": cookieHeader ?? "",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": base,
    "Referer": `${base}/`,
    "dumate-version": CLIENT_VERSION,
    "X-Dumate-Client-Type": "desktop",
    "X-Dumate-Device-Id": deviceId ?? "",
    "X-Dumate-Channel": channel,
    "User-Agent": DESKTOP_UA,
    "Accept": "application/json",
    "Accept-Language": "zh-CN",
  }
  if (csrftoken) headers["csrftoken"] = csrftoken
  return headers
}

function apiError(message, { status = 0, code = "upstream_error", signIn = "kept", ...rest } = {}) {
  return Object.assign(new Error(message), { status, code, signIn, ...rest })
}

/** 失效判定：业务码 / 文案 / HTML 登录页。 */
function expiredFromBody(body, text) {
  const code = body?.code
  if (EXPIRED_API_CODES.includes(Number(code)) || code === "Unauthorized") return true
  if (EXPIRED_TEXT.test(messageText(body?.message))) return true
  if (body?._html && HTML_LOGIN.test(text)) return true
  return false
}

/**
 * 统一读 console 响应。成功返回 result；失败 throw {status,code,message,signIn}。
 * @param {Response} res
 * @param {string} url
 */
export async function readConsoleResponse(res, url = "") {
  // 3xx：失效会话被重定向到登录页 —— 绝不跟随
  if (res.status >= 300 && res.status < 400) {
    throw apiError(`console 会话失效：${res.status} 重定向（${url}）`, {
      status: res.status,
      code: "session_expired",
      signIn: "expired",
    })
  }
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = null
  }

  if (body === null) {
    // 200 + HTML 登录页也是失效；其它非 JSON 是可切换 host 的异常
    if (res.ok && HTML_LOGIN.test(text)) {
      throw apiError("console 返回 HTML 登录页（会话失效）", {
        status: res.status,
        code: "session_expired",
        signIn: "expired",
      })
    }
    throw apiError(`console 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`, {
      status: res.status,
      code: res.status >= 500 ? "upstream_unavailable" : "upstream_error",
      signIn: "kept",
      nonJson: true,
    })
  }

  if (res.status === 401 || (res.status === 403 && expiredFromBody(body, text))) {
    throw apiError(messageText(body?.message) || `console 拒绝凭证（HTTP ${res.status}）`, {
      status: res.status,
      code: "session_expired",
      signIn: "expired",
    })
  }
  if (res.status === 429) {
    throw apiError(messageText(body?.message) || "console 限流（429）", {
      status: 429,
      code: "rate_limited",
      signIn: "kept",
    })
  }
  if (!res.ok) {
    throw apiError(messageText(body?.message) || `console HTTP ${res.status}`, {
      status: res.status,
      code: res.status >= 500 ? "upstream_unavailable" : "upstream_error",
      signIn: "kept",
    })
  }
  // 200 信封
  // 官方活动版本校验（2026-12-20 起）：旧客户端写 loginBonus 会拿到 410105 ——
  // 这不是登录失效，别让人去重登；直接告诉他更新客户端/去官方端手动签到。
  if (Number(body?.code) === 410105) {
    throw apiError("官方活动要求更新客户端版本（code 410105）：请更新 DuMate 桌面端/插件，或到官方 App 手动签到", {
      status: 200,
      code: "upstream_error",
      signIn: "kept",
      bizCode: 410105,
    })
  }
  if (expiredFromBody(body, text)) {
    throw apiError(messageText(body?.message) || "console 会话失效（业务码）", {
      status: 200,
      code: "session_expired",
      signIn: "expired",
    })
  }
  if (body?.code !== 0 || body?.success === false) {
    throw apiError(messageText(body?.message) || `console 业务错误 code=${body?.code}`, {
      status: 200,
      code: String(body?.code ?? "upstream_error"),
      signIn: "kept",
    })
  }
  return body?.result
}

/**
 * 创建 console API 客户端。
 * @param {{cookieHeader:string, csrftoken?:string, deviceId?:string, deviceIdFor?:()=>string|Promise<string>, base?:string, fetchImpl?:Function, channel?:string}} o
 *   deviceIdFor：账号级设备解析（虚拟设备默认，index 注入）；每请求现解析，优先于固定 deviceId。
 * @returns {{get:(path:string, query?:Record<string,string>)=>Promise<*>, post:(path:string, body?:*)=>Promise<*>, base:string}}
 */
export function createConsoleApi({ cookieHeader, csrftoken, deviceId, deviceIdFor, base = CONSOLE_BASE, fetchImpl = fetch, channel = CHANNEL }) {
  // manual 源 / 旧记录可能只传了 Cookie 头没传对 csrftoken：头里有 bce-user-info 就以它为准。
  const fixedCsrf = String(csrftoken ?? "") || csrfTokenFromCookieHeader(cookieHeader)
  async function request(method, path, { query, body } = {}) {
    let dev = deviceId
    if (deviceIdFor) {
      try { dev = (await deviceIdFor()) || deviceId } catch { /* 解析失败用固定值 */ }
    }
    const headers = consoleHeaders({ cookieHeader, csrftoken: fixedCsrf, deviceId: dev, channel, base })
    let url = `${base}${path}`
    if (query && Object.keys(query).length) {
      url += `?${new URLSearchParams(query).toString()}`
    }
    let res
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`console 请求超时（${TIMEOUT_MS}ms）：${path}`, {
          status: 504,
          code: "upstream_timeout",
          signIn: "kept",
          network: true,
        })
      }
      throw apiError(`console 网络错误：${e?.message ?? e}`, {
        status: 0,
        code: "upstream_unavailable",
        signIn: "kept",
        network: true,
      })
    }
    return readConsoleResponse(res, url)
  }

  return {
    base,
    get: (path, query) => request("GET", path, { query }),
    // body 缺省（undefined）= **无 body**（membership/activate 实测确证无 body）；
    // 显式传 {} 仍发 "{}"（loginBonus 等幂等端点原口径不变）。
    post: (path, body) => request("POST", path, { body }),
  }
}

/** 把 Set-Cookie 合并进已有 Cookie 头（同名替换，新名追加）。 */
export function mergeSetCookies(cookieHeader, setCookies) {
  const pairs = []
  const index = new Map()
  for (const part of String(cookieHeader ?? "").split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    index.set(name, pairs.length)
    pairs.push([name, value])
  }
  for (const sc of setCookies ?? []) {
    const first = String(sc).split(";")[0]
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name) continue
    if (index.has(name)) pairs[index.get(name)] = [name, value]
    else {
      index.set(name, pairs.length)
      pairs.push([name, value])
    }
  }
  return pairs.map(([k, v]) => `${k}=${v}`).join("; ")
}

/**
 * 登录校验专用：GET /api/dumate/user/info，redirect manual；
 * 刚回跳的会话可能 302 并下发新 Cookie —— 合并 Set-Cookie 后重试一次。
 *
 * @returns {Promise<{result:object, cookieHeader:string, csrftoken:string}>}
 */
export async function fetchUserInfo({ cookieHeader, csrftoken, deviceId, base = CONSOLE_BASE, fetchImpl = fetch, channel = CHANNEL }) {
  let header = cookieHeader
  // manual 粘贴的 Cookie 头没有 domain，extractCsrfToken 会返回空；这里直接从头里取 bce-user-info，
  // 否则登录收尾会把 csrftoken 记成 bceAccountId（#18 的根因）。
  const fixedCsrf = String(csrftoken ?? "") || csrfTokenFromCookieHeader(cookieHeader)
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    try {
      res = await fetchImpl(`${base}/api/dumate/user/info`, {
        method: "GET",
        headers: consoleHeaders({ cookieHeader: header, csrftoken: fixedCsrf || csrfTokenFromCookieHeader(header), deviceId, channel, base }),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (e) {
      throw apiError(`user/info 网络错误：${e?.message ?? e}`, {
        status: 0,
        code: "upstream_unavailable",
        signIn: "kept",
        network: true,
      })
    }
    if (res.status >= 300 && res.status < 400) {
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
      if (attempt === 0 && setCookies.length) {
        header = mergeSetCookies(header, setCookies)
        continue
      }
      throw apiError("user/info 重定向到登录页（会话失效）", {
        status: res.status,
        code: "session_expired",
        signIn: "expired",
      })
    }
    try {
      const result = await readConsoleResponse(res, `${base}/api/dumate/user/info`)
      const uid = String(result?.bceAccountId ?? "")
      return {
        result: result ?? {},
        cookieHeader: header,
        // csrftoken 自救：cookie 里没有 bce-user-info 时用 bceAccountId（web 端口径）
        csrftoken: fixedCsrf || csrfTokenFromCookieHeader(header) || uid,
      }
    } catch (e) {
      lastError = e
      throw e
    }
  }
  throw lastError ?? apiError("user/info 校验失败", { status: 0, code: "upstream_error", signIn: "kept" })
}