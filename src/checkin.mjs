// src/checkin.mjs —— 账单对账原语（脚手架保留）+ DuMate 双端自动签到
//
// 双端签到（upstream-report f.3，实测）：
//   · console（bce-sessionid cookie）领 PC 端；web（BDUSS cookie）领网页端；
//     web 两个 host（dumate.baidu.com / www.dumate.cn）等价，只领一次（去重）。
//   · loginBonus POST {} 幂等恒成功，result 可能是布尔 true（不是积分数！）——
//     积分数一律取前后 loginBonusInfo.totalPoints 服务端增量，绝不读 POST result、绝不硬编码。
//   · 今天已领且能确认入账（hasIssued / signInDays 含北京今日）→ claimed credit 0（HOOKS 二之二）。
//   · 单飞按 uid（replayMs:0 不回放，坑 34）；调度由宿主负责，不写任何定时器。
//   · 验证码形态（HTML/非 JSON/特定文案）→ outcome captcha，永不自动解。
//   · 本模块只保留双端签到原语（createCheckinSides）；整条流水线编排归 src/routine.mjs
//     （用户裁定：新号福利→双端签到→任务→抽奖→补抽，都弄完才算签到完成）。
//     createCheckin 委托 routine，login 与每日签到共享同一实例（单飞+日界去重）。

import * as context from "./context.mjs"
import { randomUUID } from "node:crypto"
import { cardText } from "./usage.mjs"
import { beijingDay, cookieHeaderFor, looksLikeCaptcha } from "./tasks.mjs"
import { createRoutine } from "./routine.mjs"

const WEB_BASES = context.WEB_BASES ?? ["https://dumate.baidu.com", "https://www.dumate.cn"]
const DUMATE_UA = context.DUMATE_UA ??
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) qianfan-desktop-app/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36"

const INFO_PATH = "/api/dumate/points/loginBonusInfo"
const BONUS_PATH = "/api/dumate/points/loginBonus"
const LOGIN_RE = /登录|凭据|unauthor|login\.bce|passport/i

/**
 * 生成账单的去重键，优先使用稳定 ID，缺失时退化为账单内容指纹
 * @param {Record<string, unknown> | null | undefined} item
 * @returns {string}
 */
export function billKey(item) {
  return String(item?.bill_id || item?.biz_id || `${item?.created_at ?? ''}:${item?.points ?? 0}:${item?.event_name ?? ''}`)
}

/**
 * 将厂商账单积分归一化为非负整数
 * @param {unknown} value
 * @returns {number}
 */
function positivePoints(value) {
  return Math.max(0, Math.floor(Number(value) || 0))
}

/**
 * 判断账单是否发放了正积分，不判断日期或厂商业务类型
 * @param {Record<string, unknown> | null | undefined} item
 * @returns {boolean}
 */
export function isPositiveGrant(item) {
  return positivePoints(item?.points) > 0
}

/**
 * 对账签到前后的账单，不发起请求，也不包含任何厂商登录或 API 逻辑
 *
 * 重要：before 与 after 必须已由调用方过滤为本次签到时间范围内、与签到或奖励相关的账单。
 * 本函数不识别日期和业务类型，也不会剔除 after 中凭空出现的历史账单。
 * before 为 null 或 undefined 表示前快照缺失，此时保守返回 done，避免把历史账单算作新奖励。
 * 但本次调用已实际获得的 extraCredit 仍可单独报告为 claimed。
 *
 * @param {object} options
 * @param {Array<Record<string, unknown>> | null | undefined} options.before 已过滤的签到前账单
 * @param {Array<Record<string, unknown>> | null | undefined} options.after 已过滤的签到后账单
 * @param {(item: Record<string, unknown>) => unknown} [options.keyOf=billKey] 账单去重键函数
 * @param {(item: Record<string, unknown>) => unknown} [options.pointsOf] 积分读取函数，默认读取 points
 * @param {number} [options.extraCredit=0] 本次已实际获得、但尚未确定是否入账的一次性奖励
 * @param {string} [options.extraName='额外奖励'] 一次性奖励的显示名
 * @param {(item: Record<string, unknown>) => boolean} [options.hasRewardBill] 判断新账单是否已包含一次性奖励
 * @returns {{outcome: 'claimed' | 'done', credit: number, message: string, names?: string[], hasNewRewardBill?: boolean}}
 */
export function reconcileCheckin({
  before,
  after,
  keyOf = billKey,
  pointsOf = item => item?.points,
  extraCredit = 0,
  extraName = '额外奖励',
  hasRewardBill = item => String(item?.biz_type ?? '') === 'reward_grant'
}) {
  const extra = positivePoints(extraCredit)

  if (before == null) {
    if (extra > 0) {
      return {
        outcome: 'claimed',
        credit: extra,
        message: `${extraName} +${extra}`,
        names: [extraName]
      }
    }
    return { outcome: 'done', credit: 0, message: '今日已签到' }
  }

  const seen = new Set((Array.isArray(before) ? before : []).map(item => String(keyOf(item))))
  const names = []
  let credit = 0
  let hasNewRewardBill = false

  for (const item of Array.isArray(after) ? after : []) {
    const points = positivePoints(pointsOf(item))
    if (points <= 0) continue

    const key = String(keyOf(item))
    if (seen.has(key)) continue
    seen.add(key)

    credit += points
    if (hasRewardBill(item)) hasNewRewardBill = true

    const name = String(item?.event_name || '积分发放')
    if (!names.includes(name)) names.push(name)
  }

  // 新 reward_grant 已包含一次性奖励时，不再叠加 extraCredit
  if (extra > 0 && !hasNewRewardBill) {
    credit += extra
    if (!names.includes(extraName)) names.push(extraName)
  }

  if (credit <= 0) {
    return { outcome: 'done', credit: 0, message: '今日已签到' }
  }

  return {
    outcome: 'claimed',
    credit,
    message: `${names.join(' + ') || '今日积分'} +${credit}`,
    ...(names.length > 0 ? { names } : {}),
    ...(hasNewRewardBill ? { hasNewRewardBill: true } : {})
  }
}

// ── DuMate 双端自动签到 ───────────────────────────────────────────────

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function hasCookie(creds, names) {
  const arr = Array.isArray(creds?.cookies) ? creds.cookies : []
  if (arr.some((c) => names.includes(String(c?.name)))) return true
  const header = String(creds?.cookieHeader ?? "")
  return names.some((n) => new RegExp(`(?:^|;\\s*)${n}=`).test(header))
}

/** 今天的领取是否已成立：hasIssued（今日是否已发）或 signInDays 含北京今日。 */
function issuedToday(info, atMs) {
  if (!info || typeof info !== "object") return false
  if (info.hasIssued === true) return true
  return Array.isArray(info.signInDays) && info.signInDays.includes(beijingDay(atMs))
}

function sideError(e) {
  if (e?.signIn === "expired") {
    return { outcome: "expired", credit: 0, message: "登录已失效，请重新登录", signIn: "expired" }
  }
  // 2026-12-20 起官方活动做了客户端版本校验：旧客户端写签到会拿到 410105。
  // 这是版本门槛，不是登录失效 —— 不能诱导用户反复重登/反复重试。
  if (e?.code === "version_blocked" || Number(e?.bizCode) === 410105) {
    return {
      outcome: "failed",
      credit: 0,
      message: cardText(e?.message || "官方活动要求更新客户端版本（code 410105）：请更新 DuMate 桌面端/插件，或到官方 App 手动签到"),
    }
  }
  if (e?.captcha === true || looksLikeCaptcha(e?.message)) {
    return { outcome: "captcha", credit: 0, message: "厂商要求验证码，请到官方 App 手动签到" }
  }
  return { outcome: "failed", credit: 0, message: cardText(e?.message || "签到失败") }
}

/**
 * 单端三段式：查 → POST（幂等恒成功，已领也重发一次以消除跨端 hasIssued 歧义）→ 重查增量。
 * 首次 getInfo 失败会抛给调用方（web 端据此换等价 host）；POST 之后绝不换 host。
 * POST 的 result 完全不读（可能是布尔 true，陷阱）——积分只认服务端计数器增量。
 * 增量 0 且能确认今日入账（hasIssued / signInDays 含北京今日）→ claimed credit 0（HOOKS 二之二）。
 */
async function runSide(transport, atMs) {
  const before = await transport.getInfo()
  try {
    await transport.postBonus()
  } catch (e) {
    return sideError(e)
  }
  let after = null
  try { after = await transport.getInfo() } catch { /* 重查失败 → 保守 */ }
  const delta = after && before ? Math.max(0, num(after.totalPoints) - num(before.totalPoints)) : 0
  if (delta > 0) {
    return { outcome: "claimed", credit: delta, streak: num(after.totalTimes), message: `签到+${delta}` }
  }
  if (after && issuedToday(after, atMs)) {
    return { outcome: "claimed", credit: 0, streak: num(after.totalTimes), message: "今日已领取" }
  }
  if (!after && issuedToday(before, atMs)) {
    return { outcome: "claimed", credit: 0, streak: num(before?.totalTimes), message: "今日已领取" }
  }
  if (after) {
    return { outcome: "inactive", credit: 0, streak: num(after.totalTimes), message: "签到已提交，未确认入账" }
  }
  return { outcome: "done", credit: 0, streak: num(before?.totalTimes), message: "今日已签到（无法确认增量）" }
}

function consoleTransport(api) {
  return {
    getInfo: () => api.get(INFO_PATH),
    postBonus: () => api.post(BONUS_PATH, {}),
  }
}

/** web 端请求：头按 comate 实测形态；HTML/非 JSON → 验证码形态（登录页 HTML 除外）。 */
async function webRequest(fetchImpl, base, creds, path, { method = "GET", body } = {}) {
  const host = new URL(base).host
  const headers = {
    "Cookie": cookieHeaderFor(creds.cookies, host),
    "User-Agent": DUMATE_UA,
    "Accept": "application/json",
    "dumate-version": "1.0.0",
    "x-dumate-client-type": "web",
    "x-dumate-device-id": `1|web.${randomUUID()}`,
    "Origin": base,
    "Referer": `${base}/app`,
    ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    ...(creds.csrftoken ? { csrftoken: String(creds.csrftoken) } : {}),
  }
  const res = await fetchImpl(base + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
    // 底层请求自行结束（黑盒 m5）：无 signal 时 withTimeout 只摘等待者，undici 请求继续悬挂
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status >= 300 && res.status < 400) {
    const e = new Error(`web 端重定向 ${res.status}（会话可能已失效）`)
    e.status = res.status
    e.signIn = "expired"
    throw e
  }
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch { /* 非 JSON 下面分流 */ }
  if (!j || typeof j !== "object") {
    const e = new Error(`web 端返回非 JSON（HTTP ${res.status}）`)
    e.status = res.status
    if (LOGIN_RE.test(text) || res.status === 401 || res.status === 403) {
      e.signIn = "expired"
    } else {
      e.captcha = true // HTML/非 JSON = 验证码形态，永不自动解
    }
    throw e
  }
  if (Number(j.code) === 410105) {
    const e = new Error("官方活动要求更新客户端版本（code 410105）：请更新 DuMate 桌面端/插件，或到官方 App 手动签到")
    e.status = 200
    e.bizCode = j.code
    e.code = "upstream_error"
    throw e
  }
  if (j.code === 0 && j.success !== false) return j.result
  const e = new Error(String(j.message || `web 端业务错误 code ${j.code}`))
  e.status = res.status >= 400 ? res.status : 502
  e.bizCode = j.code
  if (LOGIN_RE.test(e.message) || res.status === 401 || res.status === 403) e.signIn = "expired"
  else if (looksLikeCaptcha(e.message)) e.captcha = true
  throw e
}

function webTransport(fetchImpl, base, creds) {
  return {
    getInfo: () => webRequest(fetchImpl, base, creds, INFO_PATH),
    postBonus: () => webRequest(fetchImpl, base, creds, BONUS_PATH, { method: "POST", body: {} }),
  }
}

/** web 两 host 等价：首个 GET 成功的 host 上完成领取；网络失败才换下一个（幂等，不会双发）。 */
async function runWebSide(fetchImpl, creds, atMs) {
  let last = null
  for (const base of WEB_BASES) {
    try {
      return await runSide(webTransport(fetchImpl, base, creds), atMs)
    } catch (e) {
      last = e
      if (e?.signIn === "expired" || e?.captcha === true) return sideError(e)
    }
  }
  return sideError(last ?? new Error("web 端不可达"))
}

/**
 * 可复用签到原语（流水线第②步）：只做双端 loginBonus 与聚合，不跑任务/抽奖/福利。
 * 编排归 src/routine.mjs（用户裁定：每日签到 = 整条流水线）。
 * 返回 async (creds, atMs) => { sides, outcome, credit, streak, anyExpired, message }
 *   outcome 聚合：任一 claimed→claimed（credit 相加）；一端失败不拖累另一端。
 */
export function createCheckinSides(deps) {
  if (typeof deps?.consoleApiFor !== "function") {
    throw new TypeError("createCheckinSides: deps 必须提供 consoleApiFor")
  }
  const fetchImpl = deps.fetch ?? ((...a) => globalThis.fetch(...a))

  return async function runSides(creds, atMs) {
    const api = deps.consoleApiFor(creds)
    const sides = []

    if (hasCookie(creds, ["bce-sessionid", "bce-long-term-sessionid"])) {
      try {
        sides.push({ side: "console", ...(await runSide(consoleTransport(api), atMs)) })
      } catch (e) {
        sides.push({ side: "console", ...sideError(e) })
      }
    }
    if (hasCookie(creds, ["BDUSS"])) {
      sides.push({ side: "web", ...(await runWebSide(fetchImpl, creds, atMs)) })
    }
    if (sides.length === 0) {
      return { sides, outcome: "ineligible", credit: 0, streak: 0, anyExpired: false, message: "凭据缺少签到所需 Cookie（bce-sessionid 或 BDUSS）" }
    }

    const any = (o) => sides.some((s) => s.outcome === o)
    let outcome
    if (any("claimed")) outcome = "claimed"
    else if (any("captcha")) outcome = "captcha"
    else if (any("expired")) outcome = "failed"
    else if (any("inactive")) outcome = "inactive"
    else if (sides.every((s) => s.outcome === "failed")) outcome = "failed"
    else outcome = "done"

    const credit = sides.reduce((s, x) => s + (x.outcome === "claimed" ? num(x.credit) : 0), 0)
    const streak = sides.reduce((s, x) => Math.max(s, num(x.streak)), 0)
    const anyExpired = any("expired")

    let message
    if (outcome === "claimed") message = credit > 0 ? `签到+${credit}` : "今日已领取"
    else if (outcome === "captcha") message = "厂商要求验证码，请到官方 App 手动签到"
    else if (outcome === "inactive") message = "签到已提交，等待入账确认"
    else if (outcome === "done") message = "今日已签到"
    else if (anyExpired) message = "登录已失效，请重新登录"
    else message = sides.map((s) => s.message).filter(Boolean).join("；") || "签到失败"

    return { sides, outcome, credit, streak, anyExpired, message }
  }
}

/**
 * 工厂：deps 由 index 注入（契约固定）：
 *   { consoleApiFor(creds), credsOf(auth), deviceId, option(key), riskProvider, tokenManager }
 * 可选注入（测试用，缺省即契约默认）：fetch / now / stateDir / routine（共享流水线实例）。
 * 每日签到 = 整条流水线（用户裁定）：委托 createRoutine(deps).runAccountRoutine，
 * outcome/message 汇总整条结果，「都弄完才算签到完成」（allDone 才给日界 until）。
 * 返回 async (getAuth, provider) => checkin 形状：
 *   { outcome: claimed|done|inactive|ineligible|captcha|failed, credit, streak, message, until? }
 */
export function createCheckin(deps) {
  if (typeof deps?.consoleApiFor !== "function" || typeof deps?.credsOf !== "function") {
    throw new TypeError("createCheckin: deps 必须提供 consoleApiFor 与 credsOf")
  }
  // 宿主（index）注入共享实例：login 触发与每日 checkin 共用同一把单飞锁 + 日界状态。
  const routine = deps.routine ?? createRoutine(deps)

  return async function checkin(getAuth, provider) {
    let creds
    try {
      creds = deps.credsOf(await getAuth())
    } catch (e) {
      return { outcome: "failed", credit: 0, message: cardText(e?.message || "未登录或凭据不可用"), signIn: "expired" }
    }
    const r = await routine.runAccountRoutine(creds, { isLogin: false })
    return r.checkin
  }
}
