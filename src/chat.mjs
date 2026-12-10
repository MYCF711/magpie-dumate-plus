// src/chat.mjs —— 网关聊天 fetch：白名单 / 头 / 体改写 / 流式直通
//
// 铁律（坑 8）：**fetch 里绝不读流，Response 原样交回**（magpie 自己做背压分帧）。
//
// 协议（抓包 + lead 实测裁定）：
//   · 只放行 POST https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
//   · Authorization: Bearer <tokenManager 换取的网关 token>
//   · UA = CHAT_UA（Go 后端复合串，lead 实测可用）
//   · X-Dumate-Account-Id / X-Appbuilder-Dumate-Account-Id = bceAccountId
//   · X-Dumate-Device-Id / X-Dumate-Prd-Source: personal / X-Dumate-Request-Id: uuid
//   · Baggage / Traceparent（W3C，随机 hex）
//   · 网关 401 → 清 token 缓存 + 换新 token 重试一次；仍 401 → signIn expired
//
// 体改写（工具 schema 默认绝不改）：
//   · v41-flash 推理映射（src/reasoning.mjs）
//   · max_tokens 默认钳 32768（调用方更小值保留；不超过模型 output 上限）
//   · stream:true 确保 stream_options.include_usage
//   · 所有 name 位置归一化到上游硬限 128（超长会被上游 400 string_above_max_length，issue #3）
//   · 纯工具 assistant 轮 content:null（不是空串）
//   · 远程 http(s) image_url 本机下载转 data URI（≤10MiB、15s、失败保留原样）
//   · 改 body 后删 content-length / content-encoding
//   · extra_parameters 默认不加、保持透传（lead 裁定）
//
// 上游异常兜底（都不碰正常请求）：
//   · WAF 拦截页 403：等 3 秒重发一次（登录失效 / 确定性 403 不重试）
//   · 带工具定义的请求被 400/422 拒绝：工具定义修形后重发一次（src/tool-shape.mjs）
//   · 上游挂起保护：opt-in 开关 upstream_guard（src/upstream-guard.mjs）
//   · 同账号同模型串行：opt-in 开关 request_serial（src/request-gate.mjs）
// 两处重发都只发生在上游明确拒绝、还没产生任何内容的时候（ERROR-CODES §5.4）。

import { randomUUID, randomBytes } from "node:crypto"
import {
  GATEWAY_BASE,
  CHAT_UA,
  DUMATE_UA,
  DEFAULT_MAX_TOKENS,
  IMAGE_INLINE_LIMIT,
  IMAGE_FETCH_TIMEOUT_MS,
} from "./context.mjs"
import { CODES, errorResponse } from "./http.mjs"
import { rewriteRefusal } from "./status.mjs"
import { normalizeReasoningBody } from "./reasoning.mjs"
import { scrubThinkJSON, scrubThinkSSE } from "./think-scrub.mjs"
import { tapSkeleton, appendEvidence, buildEvidenceEntry } from "./stop-evidence-log.mjs"
import { clampBodyNames } from "./name-clamp.mjs"
import { UPSTREAM_IDLE_MS, guardResponseBody, isStreamingBody, raceForHeaders } from "./upstream-guard.mjs"
import { fixToolShape, looksLikeToolShapeIssue } from "./tool-shape.mjs"
import { releaseWhenConsumed } from "./request-gate.mjs"

const CHAT_URL = new URL(`${GATEWAY_BASE}/chat/completions`)

/** issue #1：会把 <think> 推理写进 delta.content 的模型（只对它们包流）。 */
const THINK_IN_CONTENT_MODELS = ["gpt-6-1-sol", "gpt-6-2-astra"]

/**
 * 从请求体判断是否门控模型。
 * model 可能是裸 id，也可能带 `dumate/` 这类供应商前缀（magpie 有时按 req 形态发送），
 * 所以剥掉最后一段 `/` 之前的前缀再比；先 includes 快路径避免每帧 JSON.parse。
 */
/** 从请求体取裸模型名（去 provider 前缀）；解析不出来返回 null。 */
function modelOf(bodyText) {
  if (typeof bodyText !== "string") return null
  try {
    const raw = JSON.parse(bodyText)?.model
    if (typeof raw !== "string") return null
    return raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw
  } catch {
    return null
  }
}

function usesThinkInContent(bodyText) {
  if (typeof bodyText !== "string") return false
  if (!THINK_IN_CONTENT_MODELS.some((m) => bodyText.includes(m))) return false
  try {
    const raw = JSON.parse(bodyText)?.model
    if (typeof raw !== "string") return false
    const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw
    return THINK_IN_CONTENT_MODELS.includes(raw) || THINK_IN_CONTENT_MODELS.includes(bare)
  } catch {
    return false
  }
}

/** 必须由插件决定的头（进来的同名值一律丢弃）。 */
const OWNED_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "host",
  "content-length",
  "content-encoding",
  "user-agent",
  "cookie",
]

/**
 * 远程图片内联：本机下载转 data URI，绕开 qianfan 服务端抓取防盗链失败。
 * 失败（超时/超限/非图片）返回 null —— 保留原 URL 让上游报它自己的错。
 */
export async function inlineRemoteImage(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": DUMATE_UA },
      redirect: "follow",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const mime = String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (!mime.startsWith("image/")) return null
    const declared = Number(res.headers.get("content-length") ?? 0)
    if (declared > IMAGE_INLINE_LIMIT) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > IMAGE_INLINE_LIMIT) return null
    return `data:${mime};base64,${buf.toString("base64")}`
  } catch {
    return null
  }
}

/**
 * 聊天体改写管道（纯函数 + 可选图片下载）。
 * @param {string} bodyText
 * @param {{getOutputLimit?:(model:string)=>number|undefined, fetchImpl?:Function}} [o]
 * @returns {Promise<{text:string, changed:boolean}>}
 */
export async function rewriteChatBody(bodyText, { getOutputLimit, fetchImpl = fetch } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return { text: bodyText, changed: false }
  let text = normalizeReasoningBody(bodyText)
  let changed = text !== bodyText

  let body
  try {
    body = JSON.parse(text)
  } catch {
    return { text, changed }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { text, changed }

  // ① max_tokens：默认钳 32768，且不超模型 output 上限；调用方更小值保留
  const modelCap = Number(getOutputLimit?.(body.model))
  const cap = Number.isSafeInteger(modelCap) && modelCap > 0
    ? Math.min(DEFAULT_MAX_TOKENS, modelCap)
    : DEFAULT_MAX_TOKENS
  const hasMax = Number.isFinite(body.max_tokens)
  const hasMaxCompletion = Number.isFinite(body.max_completion_tokens)
  if (hasMax && body.max_tokens > cap) {
    body.max_tokens = cap
    changed = true
  }
  if (hasMaxCompletion && body.max_completion_tokens > cap) {
    body.max_completion_tokens = cap
    changed = true
  }
  if (!hasMax && !hasMaxCompletion) {
    body.max_tokens = cap
    changed = true
  }

  // ② 流式必须带 include_usage（否则上游不回 usage，额度条不动）
  if (body.stream === true && body.stream_options?.include_usage !== true) {
    body.stream_options = { ...(body.stream_options ?? {}), include_usage: true }
    changed = true
  }

  // ②b 所有 name 位置归一化到上游硬限 128（issue #3）。
  //     上游会把 Anthropic messages 转成 Responses 形态 input 数组，报：
  //       Invalid 'input[118].name': string too long. Expected a string with maximum
  //       length 128, but got a string with length 200 instead. （code=string_above_max_length）
  //     覆盖 messages[].name、历史 tool_calls[].function.name、content[] 里的 tool_use / tool_result
  //     名、以及 Responses 形态 input[] 的 name。**工具结果与调用的映射走 id，不靠 name**，
  //     所以截断安全；截断带内容哈希后缀，两个不同的长名不会撞成同一个。
  //     故意不动 tools[].function.name / tool_choice —— 那是声明给上游的工具目录，改名会让模型
  //     按新名调用、客户端按原名匹配 → 工具全废（有代价 ⇒ 不做）。
  if (clampBodyNames(body).changed) changed = true

  // ③ 纯工具 assistant 轮 content:null；④ 收集远程图片
  const imageParts = []
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && m.content === "") {
        m.content = null
        changed = true
      }
      if (!Array.isArray(m?.content)) continue
      for (const part of m.content) {
        const u = part?.type === "image_url" ? part?.image_url?.url : null
        if (typeof u === "string" && /^https?:\/\//i.test(u)) imageParts.push(part)
      }
    }
  }
  if (imageParts.length) {
    const results = await Promise.all(
      imageParts.map(async (part) => {
        const dataUri = await inlineRemoteImage(part.image_url.url, fetchImpl)
        if (dataUri) {
          part.image_url.url = dataUri
          return true
        }
        return false
      }),
    )
    if (results.some(Boolean)) changed = true
  }

  // 工具 schema 绝不改；extra_parameters 保持透传
  if (changed) text = JSON.stringify(body)
  return { text, changed }
}

/** 给上游响应补 X-Magpie-Sign-In 头（body 流按引用转移，不消费）。 */
function withSignIn(res, signIn) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", signIn)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * 聊天通道 403：只有明确登录失效文案才补 signIn expired（与 console 路径同口径，
 * 黑盒 m4 —— cookie.mjs 注明 POST 端点会把序列化错误伪装成「登录凭证已过期」）。
 * 模型级 403 / WAF 403 不杀账号（坑 6）；只读 clone，命中才按引用转移 body。
 */
const CHAT_LOGIN_BROKEN_403 = /登录凭证已过期|请重新登录|not\s+logged\s+in|not_logged_in|未登录|会话已?失效|session\s+(?:expired|invalid)/i
async function mark403LoginBroken(res) {
  if (res.status !== 403) return res
  let text = ""
  try { text = await res.clone().text() } catch { return res }
  if (!CHAT_LOGIN_BROKEN_403.test(text)) return res
  return withSignIn(res, "expired")
}

/**
 * WAF / CDN 拦截页的 403：瞬态，等一下重发一次即可。
 * 只认拦截页的特征词 —— 模型无权限、UA 被拒（「网络繁忙，请稍后重试」）这类确定性 403
 * 不重试，否则每条都要白等一轮。
 */
const WAF_BLOCK_403 = /site owner has blocked|you have been blocked|attention required|cloudflare|cf-ray|error code:\s*10\d\d|request blocked/i
const WAF_RETRY_DELAY_MS = 3_000

/** 可被调用方 signal 打断的等待；取消时以 AbortError 拒绝（沿用聊天通道现有的 504 出口）。 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => Object.assign(new Error("DuMate 请求已取消"), { name: "AbortError" })
    if (signal?.aborted) {
      reject(aborted())
      return
    }
    let timer = null
    const onAbort = () => {
      clearTimeout(timer)
      reject(aborted())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

/**
 * 创建聊天 fetch。
 * @param {{tokenManager:{getBearer:Function,invalidate:Function}, deviceId?:string, accountId?:string,
 *          creds?:object, getCreds?:()=>Promise<object>, fetchImpl?:Function,
 *          deviceIdFor?:(creds:object)=>string|Promise<string>,
 *          getOutputLimit?:(model:string)=>number|undefined,
 *          getEvidenceLog?:()=>boolean, getEvidenceLogFile?:()=>string|undefined,
 *          getUpstreamGuard?:()=>boolean, idleMs?:number, wafRetryDelayMs?:number,
 *          getRequestSerial?:()=>boolean, requestGate?:{acquire:Function}}} o
 *   deviceIdFor：账号级设备解析（虚拟设备默认，index 注入）；优先于固定 deviceId。
 *   getEvidenceLogFile：日志落盘路径（可选）。生产不传 = 默认 `~/.cache/magpie/…`；
 *   测试必须显式指到临时目录 —— 否则跑一次测试就会删掉用户攒的真实样本
 *   （这个坑由报者 @Zey0829 在 issue #5 指出，2026-12-07T08:04）。
 *   getUpstreamGuard：上游挂起保护的开关，每次请求现读（默认关 = 不加任何超时、不包流）。
 *   idleMs / wafRetryDelayMs：看门狗与重发等待的时长，测试注入用。
 *   getRequestSerial / requestGate：同账号同模型串行的开关与车道表（index 注入；默认关 = 不排队、不包流）。
 * @returns {(input:string|URL|Request, init?:object)=>Promise<Response>}
 */
export function createChatFetch({
  tokenManager,
  deviceId,
  accountId,
  creds,
  getCreds,
  fetchImpl = fetch,
  getOutputLimit,
  deviceIdFor,
  getEvidenceLog,
  getEvidenceLogFile,
  getUpstreamGuard,
  idleMs = UPSTREAM_IDLE_MS,
  wafRetryDelayMs = WAF_RETRY_DELAY_MS,
  getRequestSerial,
  requestGate,
} = {}) {
  return async function chatFetch(input, init = {}) {
    const req = input instanceof Request ? input : null
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : req?.url ?? ""

    // ── 端点白名单：只有官方聊天端点能收到凭证 ──
    let url
    try {
      url = new URL(urlStr)
    } catch {
      return errorResponse("DuMate：非法请求 URL", 400, CODES.invalidRequest)
    }
    if (url.origin !== CHAT_URL.origin || url.pathname !== CHAT_URL.pathname || url.username || url.password) {
      return errorResponse("DuMate only accepts its official chat endpoint", 400, CODES.invalidRequest)
    }

    // ── 凭据（每次请求现读，refresh 合并后的新值立刻生效）──
    let c
    try {
      c = getCreds ? await getCreds() : creds
    } catch (e) {
      return errorResponse(`DuMate 读取登录态失败：${e?.message ?? e}`, 502, CODES.internalError, { signIn: "kept" })
    }
    if (!c?.cookieHeader) {
      return errorResponse("DuMate 未登录", 401, CODES.signInRequired, { signIn: "expired" })
    }
    const account = String(accountId || c.bceAccountId || "")
    // 账号级设备（虚拟默认）：解析失败按无设备处理，不阻塞请求、不编造
    let device = deviceId
    if (deviceIdFor) {
      try { device = (await deviceIdFor(c)) || "" } catch { device = "" }
    }

    // ── 体改写 ──
    let body = init?.body
    if (body === undefined && req) body = await req.text()
    let finalBody = body
    let bodyChanged = false
    if (typeof body === "string") {
      const rewritten = await rewriteChatBody(body, { getOutputLimit, fetchImpl })
      finalBody = rewritten.text
      bodyChanged = rewritten.changed
    }

    // ── 换网关 token ──
    let bearer
    try {
      bearer = await tokenManager.getBearer(c)
    } catch (e) {
      const msg = String(e?.message ?? e)
      if (e?.signIn === "expired") {
        return errorResponse(`DuMate 登录已失效：${msg}`, 401, CODES.sessionExpired, { signIn: "expired" })
      }
      return errorResponse(`DuMate 换取网关 token 失败：${msg}`, 502, CODES.upstreamError, { signIn: "kept" })
    }

    // ── 头（抓包原样；UA 分栈：聊天用 CHAT_UA）──
    const headers = new Headers(init?.headers ?? req?.headers ?? {})
    for (const k of OWNED_HEADERS) headers.delete(k)
    if (bodyChanged) {
      headers.delete("content-length")
      headers.delete("content-encoding")
    }
    headers.set("Authorization", `Bearer ${bearer}`)
    headers.set("User-Agent", CHAT_UA)
    if (!headers.has("content-type")) headers.set("Content-Type", "application/json")
    if (account) {
      headers.set("X-Dumate-Account-Id", account)
      headers.set("X-Appbuilder-Dumate-Account-Id", account)
    }
    if (device) headers.set("X-Dumate-Device-Id", device)
    headers.set("X-Dumate-Prd-Source", "personal")
    const requestId = randomUUID()
    headers.set("X-Dumate-Request-Id", requestId)
    const sessionId = headers.get("x-dumate-session-id") ?? ""
    const baggage = [`dumate.request_id=${requestId}`]
    if (sessionId) baggage.push(`dumate.session_id=${sessionId}`)
    if (account) baggage.push(`dumate.uid=${account}`)
    headers.set("Baggage", baggage.join(","))
    headers.set("Traceparent", `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`)

    // 实际发往上游的请求体：400 自愈重发后会被换成修过的那份（证据日志要记真正发出去的）
    let sentBody = finalBody
    const requestSignal = init?.signal ?? req?.signal
    // 同账号同模型串行（opt-in）：车道键与模型级冷却同口径 (账号\0模型)。开关关着 = 不排队。
    const laneKey = (() => {
      try {
        if (!requestGate || getRequestSerial?.() !== true) return ""
      } catch {
        return ""
      }
      return `${account || "default"}\0${modelOf(finalBody) || ""}`
    })()
    // 每次请求现读开关（HOOKS 四之一：切换不重跑工厂）
    const guardOn = () => {
      try {
        return getUpstreamGuard?.() === true
      } catch {
        return false
      }
    }
    const send = (authBearer, bodyText) => {
      headers.set("Authorization", `Bearer ${authBearer}`)
      const request = {
        method: init?.method ?? req?.method ?? "POST",
        headers,
        body: bodyText,
        redirect: "error",
      }
      // 开关关着：与以前逐字节一致（同一个 signal、同一个 Promise，不读流）
      if (!guardOn()) return fetchImpl(url.toString(), { ...request, signal: requestSignal })
      // 开着：用自己的 controller 串起调用方的 signal（看门狗到点要能真的断开上游）。
      // 只有流式请求等「响应头」—— 非流式的响应头要等整轮生成完才到，和慢分不开。
      const controller = new AbortController()
      if (requestSignal?.aborted) controller.abort(requestSignal.reason)
      else requestSignal?.addEventListener?.("abort", () => controller.abort(requestSignal.reason), { once: true })
      const pending = fetchImpl(url.toString(), { ...request, signal: controller.signal })
      return isStreamingBody(bodyText) ? raceForHeaders(pending, { timeoutMs: idleMs, controller }) : pending
    }
    /** 发一次上游请求；200 响应按需装空闲看门狗（第一个真实数据块到手前不交给调用方）。 */
    const forward = async (authBearer, bodyText = sentBody) => {
      const first = await send(authBearer, bodyText)
      if (!guardOn() || first.status !== 200 || !first.body) return first
      const sse = /text\/event-stream/i.test(first.headers.get("content-type") ?? "")
      return guardResponseBody(first, { idleMs, sse, signal: requestSignal })
    }
    /** 释放被放弃的响应体（clone 已读过文案，原 body 没人再读）。 */
    const dropBody = (res) => {
      try {
        Promise.resolve(res?.body?.cancel?.()).catch(() => {})
      } catch {}
    }
    /** WAF 拦截页 403：等一下重发一次。登录失效与确定性 403 不重试、原对象透传。 */
    const retryWaf403 = async (first, authBearer = bearer) => {
      if (first.status !== 403) return first
      let text = ""
      try {
        text = await first.clone().text()
      } catch {
        return first
      }
      if (CHAT_LOGIN_BROKEN_403.test(text) || !WAF_BLOCK_403.test(text)) return first
      dropBody(first)
      await sleep(wafRetryDelayMs, requestSignal)
      return forward(authBearer)
    }
    /**
     * 带工具定义的请求被 400/422 拒绝：把工具定义修成上游认的形状后重发一次。
     * 重发仍被拒 → 如实返回上游这次的错误（不无限重试，也不假装成功）。
     */
    const retryToolShape = async (first, authBearer = bearer) => {
      if (first.status !== 400 && first.status !== 422) return first
      let text = ""
      try {
        text = await first.clone().text()
      } catch {
        return first
      }
      if (!looksLikeToolShapeIssue(text)) return first
      // PR 自述「且请求带工具定义时」才重发 —— 没有 tools 就不该走这条路，
      // 否则光是删 parallel_tool_calls 也能凑出 changed，让无工具请求白撞一次上游。
      let hasTools = false
      try {
        const parsed = JSON.parse(sentBody)
        hasTools = Array.isArray(parsed?.tools) && parsed.tools.length > 0
      } catch {
        hasTools = false
      }
      if (!hasTools) return first
      const fixed = fixToolShape(sentBody)
      if (!fixed.changed) return first
      dropBody(first)
      const retried = await forward(authBearer, fixed.text)
      if (retried.status === 400 || retried.status === 422) return retried
      sentBody = fixed.text
      return retried
    }

    let res
    // 串行车道：排到了才发。车道交出去之后由「响应被读完」负责放行；
    // 没交出去的（非 200 响应、中途抛错）在下面的 catch / finally 里放。
    let releaseLane = null
    let laneHandedOff = false
    /** 200 响应：等调用方读完才放下一个；其它响应立刻放、原对象交回。 */
    const withLane = (response) => {
      if (!releaseLane) return response
      if (response?.status !== 200 || !response.body) {
        releaseLane()
        return response
      }
      laneHandedOff = true
      return releaseWhenConsumed(response, releaseLane, { signal: requestSignal })
    }
    try {
      // 排队期间调用方取消 / 等太久，都沿用这里的出口落成 504
      if (laneKey) releaseLane = await requestGate.acquire(laneKey, { signal: requestSignal })
      res = await forward(bearer)
      res = await retryWaf403(res)
      res = await retryToolShape(res)
    } catch (e) {
      releaseLane?.()
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        return errorResponse(`DuMate 网关等待超时：${e?.message ?? e}`, 504, CODES.upstreamTimeout, { signIn: "kept" })
      }
      return errorResponse(`DuMate 网关网络错误：${e?.message ?? e}`, 503, CODES.upstreamUnavailable, { signIn: "kept" })
    }

    // ── 400/422 业务错误分类（黑盒 M4）：余额→402 / 模型→404 / 限流→429 / 超时→504…
    //    rewriteRefusal 只读 clone，未命中保持原对象；403 失效文案补 signIn（m4）。
    //    其余状态（含 200 流）绝不读流，Response 原样返回（坑 8）。
    //    例外（issue #1）：门控模型把 <think> 推理写进 delta.content，只包它们的 SSE 流。──
    const scrubThink = usesThinkInContent(finalBody)
    // 每次请求现读开关（HOOKS 四之一：切换不重跑工厂）
    function shouldLogEvidence() {
      try {
        return getEvidenceLog?.() === true
      } catch {
        return false
      }
    }
    async function finalizeUpstream(r) {
      if (r.status === 400 || r.status === 422) return rewriteRefusal(r)
      if (r.status === 403) return mark403LoginBroken(r)
      // 5xx 里如果错误体明确说「模型不存在」，改判 404（只搁置该模型，不停整个账号）。
      // 2026-12-03 实测：上游把 model_not_found 包在 502/503 里返回，不拦就是全账号被罚下。
      // rewriteRefusal 只读 clone、未命中保持原对象，所以对流式响应零影响。
      if (r.status >= 500 && r.status <= 599) return rewriteRefusal(r)
      // 429 也要过一遍：不是为了改状态，而是把上游要求的冷却时长写进 `retry-after`。
      // 2026-12-06 实测：上游给的是自定义头 `guard-retry-after-ms: 1215768`（≈20.3 分钟），
      // 标准头没有。不转出去，宿主只能用默认短冷却 → 「被限流 · 排在最后」反复循环。
      if (r.status === 429) return rewriteRefusal(r)

      const ct = r.headers.get("content-type") ?? ""
      const isSse = r.body && /text\/event-stream/i.test(ct)

      // ── ① think 剥离（只对门控模型；issue #1）──
      let out = r
      if (scrubThink && r.status === 200) {
        if (isSse) {
          const headers = new Headers(r.headers)
          headers.delete("content-length")
          out = new Response(scrubThinkSSE(r.body), { status: r.status, statusText: r.statusText, headers })
        } else if (/application\/json/i.test(ct) && r.body) {
          // 非流式（magpie 有时用 stream:false 取上游）：正文在 choices[].message.content。
          // 只在这条门控路径上读体；其它模型仍然零消费直通（坑 8 契约不变）。
          out = await scrubThinkJsonResponse(r)
        }
      }

      // ── ② opt-in 帧骨架日志（issue #5 排查用；默认关）──
      // 顺序很关键：**套在剥离之后**，记的是客户端**实际收到**的那份骨架。
      // 如果剥离把正文吃空了，日志里会直接体现（content_chars 很小 + finish=stop）——
      // 那正好是 issue #5 要排除的那类情形。
      // 关着的时候连 tapSkeleton 都不调用 —— 零代价，也不碰流。
      // 开着也只做**逐块透传**：先 enqueue 原字节再旁路解析，不缓冲整个响应（坑 8 / 坑 43）。
      if (out.status === 200 && out.body && isSse && shouldLogEvidence()) {
        const headers = new Headers(out.headers)
        headers.delete("content-length")
        out = new Response(
          tapSkeleton(out.body, {
            onDone: (skeleton) => {
              try {
                // 落盘路径可注入：生产不传 = 默认路径；测试传临时目录，
                // 免得跑测试就把用户攒的真实样本删掉（issue #5，@Zey0829 2026-12-07）。
                const file = (() => {
                  try {
                    return getEvidenceLogFile?.() || undefined
                  } catch {
                    return undefined
                  }
                })()
                appendEvidence(
                  buildEvidenceEntry({ requestBody: sentBody, skeleton, model: modelOf(sentBody) }),
                  file ? { file } : undefined,
                )
              } catch {
                // 记录失败不许影响响应
              }
            },
          }),
          { status: out.status, statusText: out.statusText, headers },
        )
      }
      return out
    }

    /** 非流式响应清洗：解析 → 剥离 → 重新序列化；解析失败按原样返回（不吞错误）。 */
    async function scrubThinkJsonResponse(r) {
      let text
      try {
        text = await r.text()
      } catch {
        return r
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        return new Response(text, { status: r.status, statusText: r.statusText, headers: new Headers(r.headers) })
      }
      const scrubbed = scrubThinkJSON(body)
      if (!scrubbed) return new Response(text, { status: r.status, statusText: r.statusText, headers: new Headers(r.headers) })
      const headers = new Headers(r.headers)
      headers.delete("content-length")
      return new Response(JSON.stringify(scrubbed), { status: r.status, statusText: r.statusText, headers })
    }

    try {
      // ── 网关 401：清缓存 + 换新 token 重试一次；仍 401 → signIn expired ──
      if (res.status === 401) {
        tokenManager.invalidate(c)
        try {
          const fresh = await tokenManager.getBearer(c)
          let retried = await forward(fresh)
          if (retried.status === 401) return withLane(withSignIn(retried, "expired"))
          retried = await retryWaf403(retried, fresh)
          retried = await retryToolShape(retried, fresh)
          return withLane(await finalizeUpstream(retried))
        } catch {
          return withLane(withSignIn(res, "expired"))
        }
      }

      return withLane(await finalizeUpstream(res))
    } finally {
      // 车道没交出去（非 200 响应，或中途抛错）就在这里放掉；交出去的由流结束时放
      if (releaseLane && !laneHandedOff) releaseLane()
    }
  }
}

// ── 以下为脚手架通用流式工具（保留导出，供其它模块复用）─────────────

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
}

/** 把上游 Response 包成 SSE 头（body 流按引用转移，不消费）。 */
export function passThrough(res, extraHeaders = {}) {
  return new Response(res.body, {
    status: res.status,
    headers: { ...SSE_HEADERS, ...extraHeaders },
  })
}

/** stream:true 时补 include_usage；stream:false 不动。 */
export function withUsage(body) {
  if (!body || typeof body !== "object") return body
  if (body.stream === false) return body
  return { ...body, stream: true, stream_options: { ...(body.stream_options || {}), include_usage: true } }
}

/** 把一段完整回复包成最小 SSE 流（上游不增量时用）。 */
export function singleShotToSSE({ id = "chatcmpl-1", model = "", text = "", usage = null }) {
  const enc = new TextEncoder()
  const chunk = (delta, finish = null, extra = {}) =>
    enc.encode(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      })}\n\n`,
    )
  const parts = [chunk({ role: "assistant" }), chunk({ content: text }), chunk({}, "stop")]
  if (usage) parts.push(enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [], usage })}\n\n`))
  parts.push(enc.encode("data: [DONE]\n\n"))
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const p of parts) controller.enqueue(p)
        controller.close()
      },
    }),
    { headers: SSE_HEADERS },
  )
}

/** 空闲超时（流式不能用一刀切 wall-clock）。 */
export function idleTimeout(ms, onTimeout) {
  let timer = null
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        onTimeout?.()
      } catch {}
    }, ms)
  }
  arm()
  return { touch: arm, clear: () => timer && clearTimeout(timer) }
}

/** usage 归一化（magpie 只认 prompt/completion/total）。 */
export function normalizeUsage(u) {
  if (!u) return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0)
  const total = Number(u.total_tokens ?? prompt + completion)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null
  return { prompt, completion, total: Number.isFinite(total) ? total : prompt + completion }
}