// src/desktop-import.mjs —— 本机登录态导入（DuMate 桌面客户端 + 受控浏览器）
//
// 桌面客户端（只读，绝不写客户端目录）：
//   %APPDATA%\qianfan-desktop-app\auth.json + .cookie-key → 多 profile 解密（src/cookie.mjs）
//   %APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\<bceAccountId>\config\opencode\opencode.json
//     → 模型元数据（**只许 id/name/limit/modalities/tool_call/reasoning**，
//       绝不导入 endpoint/apiKey/headers/plugins —— 源配置里的 127.0.0.1 是
//       DuMate 内置 OpenCode 本地代理，不是云端 API）
//   安装元数据 dumate-install.json / install.json → 渠道号（有则优先于常量）
//
// 受控浏览器登录：复用脚手架 src/browser-login.mjs 的候选浏览器发现与 CDP 原语，
// 轮询直到会话 cookie 齐备（bce-sessionid 或 bce-long-term-sessionid），
// 收割**全部** cookie（不止必需名 —— console API 还需要 BAIDUID/STOKEN 等）。

import { existsSync, readFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { USER_DATA_DIR_NAME } from "./context.mjs"
import { buildCookieHeader, decryptDesktopCookies, hasRequiredCookies } from "./cookie.mjs"
import { findBrowser, cdpBanner, _internal as browserInternal } from "./browser-login.mjs"

/** 客户端数据目录（支持 DUMATE_USER_DATA_DIR 覆盖，与上游实现同口径）。 */
export function desktopUserDataDir() {
  if (process.env.DUMATE_USER_DATA_DIR) return process.env.DUMATE_USER_DATA_DIR
  const appData = process.env.APPDATA || join(process.env.USERPROFILE || "", "AppData", "Roaming")
  return join(appData, USER_DATA_DIR_NAME)
}

/** 本机是否装着且登录过 DuMate 桌面客户端。 */
export function hasDesktopLogin(dir = desktopUserDataDir()) {
  return existsSync(join(dir, "auth.json")) && existsSync(join(dir, ".cookie-key"))
}

/** 读全部账号 profile（解密 + 过期过滤）；读不到返回 []，不抛。 */
export function readDesktopProfiles(dir = desktopUserDataDir()) {
  try {
    return decryptDesktopCookies(dir)
  } catch {
    return []
  }
}

/**
 * refresh 专用严格匹配：uid（bceAccountId）与 profileId 都给了就都必须相等；
 * 只给其一时按那一个匹配；都不给返回 null。**绝不把账号 B 的 Cookie 配给账号 A。**
 */
export function matchProfile(profiles, { uid = "", profileId = "" } = {}) {
  if (!uid && !profileId) return null
  return (
    (profiles ?? []).find((p) => {
      if (profileId && p.profileId !== profileId) return false
      if (uid && p.bceAccountId !== uid) return false
      return true
    }) ?? null
  )
}

/**
 * 读安装元数据里的渠道号（1.0.100 的 package.json dumateChannel 为空，
 * 实际值来自安装元数据；抓包仍 1064598n）。读不到返回空串，调用方回退常量。
 */
export function readInstallChannel(dir = desktopUserDataDir()) {
  for (const name of ["dumate-install.json", "install.json"]) {
    try {
      const v = JSON.parse(readFileSync(join(dir, name), "utf8"))
      const channel = v?.dumateChannel ?? v?.channel ?? v?.installChannel
      if (typeof channel === "string" && channel.trim()) return channel.trim()
    } catch {}
  }
  return ""
}

/** opencode 模型配置文件路径（账号目录 = bceAccountId，32hex）。 */
export function opencodeConfigPath(dir, bceAccountId) {
  const id = String(bceAccountId ?? "")
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return ""
  return join(dir, "qianfan_desk_xdg", id, "config", "opencode", "opencode.json")
}

const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/
const NOT_CHAT = /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image)/i
const positive = (n) => Number.isSafeInteger(n) && n > 0
const modalityList = (list) =>
  Array.isArray(list) ? [...new Set(list.filter((x) => ["text", "image", "audio", "video", "pdf"].includes(x)))] : ["text"]

/**
 * 从 opencode.json 导入模型**元数据**（上游报告 d.2 的过滤规则）。
 * 返回以配置 key 为键的 map；别名（key!==id 且 id 已存在）去重。
 * 读不到 / 形状不对返回 {}，不抛。
 */
export function readOpencodeModels(dir = desktopUserDataDir(), bceAccountId = "") {
  const file = opencodeConfigPath(dir, bceAccountId)
  if (!file) return {}
  let config
  try {
    const st = readFileSync(file)
    if (st.length <= 0 || st.length > 2 * 1024 * 1024) return {}
    config = JSON.parse(st.toString("utf8"))
  } catch {
    return {}
  }
  const source = config?.provider?.QianfanPersonalQuota?.models
  if (!source || typeof source !== "object" || Array.isArray(source)) return {}
  const out = {}
  for (const [key, value] of Object.entries(source)) {
    const id = String(value?.id ?? key)
    if (!VALID_ID.test(key) || !VALID_ID.test(id) || !value || typeof value !== "object") continue
    if ((key.startsWith("model-") && key !== "model-text") || NOT_CHAT.test(key)) continue
    if (key !== id && Object.hasOwn(source, id)) continue // 别名去重
    const context = value.limit?.context ?? value.limit?.input
    const output = value.limit?.output
    if (!positive(context) || !positive(output)) continue
    const input = modalityList(value.modalities?.input)
    if (!input.includes("text")) continue
    out[key] = {
      id,
      name: typeof value.name === "string" && value.name.trim()
        ? value.name.trim()
        : key === id ? key : `${key} (API: ${id})`,
      limit: { context, output },
      tool_call: value.tool_call !== false,
      reasoning: id === "deepseek-v41-flash" || value.reasoning === true || value.capabilities?.reasoning === true,
      attachment: input.some((x) => x !== "text"),
      modalities: { input, output: modalityList(value.modalities?.output) },
    }
  }
  return out
}

// ── 受控浏览器 CDP 登录 ──────────────────────────────────────────────

/**
 * 等到「调用方确认导入成功」才放行——**窗口在这之前不许关**（用户 2026-12-01 裁定）。
 * 纯函数式状态机，便于离线测试（不碰浏览器）。
 *
 * 规则：
 *   · 每次轮询拿到 cookie 集合；有必需 cookie 且（集合变了 或 距上次尝试 ≥retryGapMs）才请求判定；
 *   · onCapture 返回 {done:true} → 立即返回；{done:false,error} → 记住错误、**继续轮询**（窗口留着，用户可换号重登）；
 *   · 超过 deadline 才抛，错误里带最后一次失败原因。
 *
 * @param {{poll:()=>Promise<{header:string,cookies:object[]}|null>, onCapture:(c:any)=>Promise<{done:boolean,result?:any,error?:string}>,
 *   timeoutMs:number, intervalMs?:number, retryGapMs?:number, signal?:AbortSignal,
 *   now?:()=>number, sleep?:(ms:number)=>Promise<void>}} o
 */
export async function waitForCapture({
  poll, onCapture, timeoutMs, intervalMs = 1_000, retryGapMs = 5_000,
  signal, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const deadline = now() + timeoutMs
  let lastHeader = ""
  let lastError = ""
  let lastAttemptAt = -Infinity
  while (now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消")
    const captured = await poll().catch(() => null)
    if (captured && typeof captured.header === "string" && captured.header) {
      const changed = captured.header !== lastHeader
      const due = lastAttemptAt === -Infinity || now() - lastAttemptAt >= retryGapMs
      if (changed || due) {
        lastHeader = captured.header
        lastAttemptAt = now()
        const verdict = await onCapture(captured).catch((e) => ({ done: false, error: String(e?.message ?? e) }))
        if (verdict?.done) return { ...captured, result: verdict.result }
        lastError = verdict?.error ?? ""
      }
    }
    await sleep(intervalMs)
  }
  throw new Error(lastError ? `登录未完成：${lastError}` : "登录超时：没有拿到 bce-sessionid / bce-long-term-sessionid")
}

/**
 * 打开一次性 Chromium profile 走登录页，轮询 CDP 直到会话 cookie 齐备，
 * 返回**全部** cookie（Electron 形状：name/value/domain/path/expirationDate）。
 *
 * ⚠ 窗口**不会**在抓到 cookie 后立刻关闭：必须等 onCapture 返回 {done:true}（= 账号导入成功）
 *   才 cleanup。导入失败时窗口保留，用户可以在同一窗口里换号重登，不用从头再来。
 * 不碰用户日常浏览器配置；窗口关闭后临时 profile 删除。
 *
 * @param {{url:string, timeoutMs?:number, signal?:AbortSignal, browser?:{name:string,path:string},
 *   onCapture?:(c:{header:string,cookies:object[]})=>Promise<{done:boolean,result?:any,error?:string}>}} o
 * @returns {Promise<{cookies:object[], result?:any}>}
 */
export async function browserCookieLogin({ url, timeoutMs = 5 * 60_000, signal, browser, onCapture }) {
  const found = browser ?? findBrowser()
  if (!found?.path) throw new Error("没有可用的 Chromium 浏览器（Chrome / Edge / 国产壳都没找到）")
  const profile = mkdtempSync(join(tmpdir(), "dumate-login-"))
  const port = await browserInternal.freePort()
  const child = spawn(found.path, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    // 隔离 profile 里不出现用户书签/同步内容：否则用户会以为插件在用他的日常浏览器。
    "--disable-sync",
    "--no-service-autorun",
    "--disable-features=msEdgeSyncPromoInFirstRun,msMarketingConsent",
    url,
  ], { stdio: "ignore", windowsHide: false })

  const cleanup = () => {
    try { child.kill() } catch {}
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }
  const deadline = Date.now() + timeoutMs
  try {
    let pageWs = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
        if (res.ok) {
          const pages = await res.json()
          pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
          if (pageWs) break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!pageWs) throw new Error("受控浏览器没有打开调试端口（浏览器可能吞掉了 --remote-debugging-port）")

    const mapCookies = (cookies) => cookies
      .filter((c) => c?.name && typeof c.value === "string")
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain ?? "",
        path: c.path ?? "/",
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        ...(typeof c.expires === "number" && c.expires > 0 ? { expirationDate: c.expires } : {}),
      }))

    // 只有「必需 cookie 齐备」时才把快照交给调用方判定；判定期间窗口保持打开。
    const poll = async () => {
      const raw = await browserInternal.cdpCookies(pageWs).catch(() => [])
      const mapped = mapCookies(raw)
      if (!hasRequiredCookies(mapped)) return null
      return { header: buildCookieHeader(mapped, "console.bce.baidu.com"), cookies: mapped }
    }
    // 把「为什么还没导入成功」直接画在窗口顶部：用户在同一个窗口里就知道下一步做什么。
    const banner = async (text, tone) => {
      try { await cdpBanner(pageWs, { text, tone }) } catch { /* 纯展示，失败不影响流程 */ }
    }
    await banner("正在等待你登录百度账号…登录完成会自动导入并关闭本窗口。", "info")
    const report = async (captured) => {
      const r = await onCapture(captured)
      if (r?.done) { await banner("导入成功，窗口即将自动关闭。", "ok"); return r }
      await banner(`导入还没成功：${r?.error || "未知原因"}
可以在本窗口换号或重新登录再试，窗口会保留。`, "error")
      return r
    }
    const verdict = onCapture
      ? await waitForCapture({ poll, onCapture: report, timeoutMs: Math.max(1, deadline - Date.now()), signal })
      : await waitForCapture({ poll, onCapture: async () => ({ done: true }), timeoutMs: Math.max(1, deadline - Date.now()), signal })
    return { cookies: verdict.cookies, result: verdict.result }
  } finally {
    cleanup()
  }
}