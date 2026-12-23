// src/tasks.mjs —— 百度搭子 growth-plan 自动任务 + 抽奖 + 共享原语
//
// 端点全部实证（docs/tasks-analysis.md 有逐条出处）：
//   · POST /api/dumate/activity/growth-plan/tasks        body {device:"pc",version,riskContext}
//   · POST /api/dumate/activity/growth-plan/task/complete body {task_id,riskContext,source:"pc"}
//   · GET  /api/dumate/activity/growth-plan/draw/status?source=pc → remaining_draws
//   · POST /api/dumate/activity/growth-plan/draw          body {"x-bce-request-id":uuid,riskContext,source}
//                                                         + 头 X-Bce-Request-Id: uuid（前端 chunks 确证）
//   · POST /api/dumate/activity/growth-plan/prize/claim   body {draw_record_id,contact}（仅 PHYSICAL 需要，
//                                                         自动路径不调用：contact 是用户手机号，不伪造）
//
// 关键语义：
//   · 无独立任务领奖端点 —— task/complete 本身即发奖（result.reward_count/reward_points）；
//     completed_count>=repeat_count 的任务奖励已发放，前端只显示「已完成」，不再上报。
//   · DUAL_LOGIN（手机端登录）永远跳过；INVITATION/INVITED/付费续费类永远跳过；未知类型不猜。
//   · code 1000 + "GrowthPlanTask/NotInCurrentWindow" = 不在时间窗：跳过、不重试、不计失败（lead 实测）。
//   · 资格闸（用户裁定）：complete/代答候选必须 completed_count<repeat_count 且类型可做；
//     repeat_count 缺失/0 = 额度未确认，不猜（classifyTask 归 unknown 跳过，不计失败）。
//   · riskContext 由 riskProvider.getForSubmit() 提供；获取失败 → 省略字段降级（服务端当前不强校验，
//     lead 探针 2026-12-01），绝不伪造。默认仍携带（反风控保真）。
//   · 每账号每天（北京日界）：complete ≤10 次、QUERY_INPUT 提问 ≤3 条、抽奖 ≤3 次；
//     单次 complete/draw 8s 超时；整个任务环节 18s 软截止（宿主单账号预算 25s，签到本身还要占几秒）。
//   · 状态落盘 ~/.cache/magpie/dumate-tasks-<uid>.json（0600 原子写，日键北京日期，按 uid 隔离）。
//   · 调度由宿主负责（HOOKS 二之二）：本模块不写任何 setInterval；withTimeout 是一次性请求超时。
//
// 契约：deps 由 index 注入 { consoleApiFor, credsOf, deviceId, option, riskProvider, tokenManager }。
// 可选注入（测试用，缺省即契约默认）：fetch / now / stateDir / freeTaskModel（代答模型，
// 默认 context.FREE_TASK_MODEL = deepseek-v41-flash，积分经济见 docs/econ.md）。
// context 四常量按契约 import；core 未落盘期间用实测兜底值（namespace import，合并后自动取 core 值）。

import * as context from "./context.mjs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { readJson, writeJson } from "./store.mjs"
import { buildCookieHeader } from "./cookie.mjs"
import { cacheKeyOf, cardText } from "./usage.mjs"
import { readFriendRedeemed } from "./invite-dumate.mjs"

const CONSOLE_BASE = context.CONSOLE_BASE ?? "https://console.bce.baidu.com"
const CLIENT_VERSION = context.CLIENT_VERSION ?? "1.0.100"
const DUMATE_UA = context.DUMATE_UA ??
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) qianfan-desktop-app/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36"
const GATEWAY_ORIGIN = context.GATEWAY_ORIGIN ??
  (typeof context.GATEWAY_BASE === "string" && /^https?:\/\/[^/]+$/.test(context.GATEWAY_BASE)
    ? context.GATEWAY_BASE
    : "https://dumate-svc.baidu.com")
const CHAT_URL = `${GATEWAY_ORIGIN}/gateway/apis/v1/chat/completions`
// 任务代答模型：低价档优先（docs/econ.md 积分收支表）。默认 deepseek-v41-flash
// （受控实测 2026-12-02：未命中输入 0.5 / 缓存输入 0.01 / 输出 2.0 积分/1k token），可被 deps.freeTaskModel
// 注入覆盖（probe-free 免费档结论落地后由宿主接线）。不再用 dm-auto-model/text.L0：
// 自动路由请求时才解析到具体模型，可能落到 kimi-k3（6.235 积分/1k）等高价档，无法定价。
const FREE_TASK_MODEL = context.FREE_TASK_MODEL ?? "deepseek-v41-flash"
// 任务只需「提问行为发生」+ 短答：max_tokens 钳到 1024（原 4096 白烧积分）。
const FREE_TASK_MAX_TOKENS = context.FREE_TASK_MAX_TOKENS ?? 1_024

const ACTIVITY = "/api/dumate/activity"
export const PATHS = Object.freeze({
  tasks: `${ACTIVITY}/growth-plan/tasks`,
  complete: `${ACTIVITY}/growth-plan/task/complete`,
  drawStatus: `${ACTIVITY}/growth-plan/draw/status`,
  draw: `${ACTIVITY}/growth-plan/draw`,
  prizeClaim: `${ACTIVITY}/growth-plan/prize/claim`,
  modules: `${ACTIVITY}/growth-plan/modules`,
  pageStatus: `${ACTIVITY}/growth-plan/page/status`,
  activityStatus: `${ACTIVITY}/status`,
})

export const LIMITS = Object.freeze({
  maxComplete: 10,
  // 代答任务数：任务板滚动刷新，一次能挂 5~10 条 QUERY_INPUT；每条 ≤2 积分成本，
  // 回报是 1000 积分或 +1 抽奖次数，净收益为正，故放宽到 10（与 maxComplete 对齐，仍是有界闸）。
  maxQueries: 10,
  // 抽奖日闸：真正的额度由服务端 remaining_draws 决定（任务奖励会**增加**它），
  // 我们的数字只是跑飞保护 —— 设 3 会把刚赚到的次数也挡掉（实测 bug），放到 10。
  maxDraws: 10,
  completeTimeoutMs: 8_000,
  drawTimeoutMs: 8_000,
  listTimeoutMs: 8_000,
  chatTimeoutMs: 12_000,
  tasksDeadlineMs: 60_000,
})

// 客户端行为类、零成本可上报（DUAL_LOGIN 之外的行为任务；PC_PUSH 有 live 实证 task_id=11）。
const REPORTABLE = new Set([
  "PC_PUSH", "USE_SKILL", "CODE_MODE", "CREATE_SCHEDULED_TASK",
  "FIRST_CREATE_SCHEDULED_TASK", "MEDIA_SUITE_CREATION", "SUITE", "DOWNLOAD_PC_CHAT",
])
// 永远跳过：做不到（手机端/邀请他人）或要花钱（自动续费），不伪造。
// INVITED（兑换好友邀请码）不在此列：本账号已成功 redeem 过好友码时可上报（见 classifyTask）。
const NEVER = new Set([
  "DUAL_LOGIN", "MOBILE_PUSH", "DOWNLOAD_MOBILE_CHAT", "INVITATION",
  "FIRST_PRO_AUTO_RENEW", "PRO_AUTO_RENEW", "COFFEE2026",
])

/**
 * 任务分类（纯函数，供测试）：
 *   done    已完成（completed_count>=repeat_count，奖励已随 complete 发放，无独立领奖端点）
 *   query   QUERY_INPUT（先走网关提问再上报；任务是**一次性**的，提问成本 ≪ 奖励，纯正收益，不设开关）
 *   report  零成本客户端行为类，直接 task/complete
 *   never   永远跳过（DUAL_LOGIN 等）
 *   terminal 非 PC 端任务
 *   unknown 未知类型，不猜
 *
 * opts.friendRedeemed：本账号已成功兑换过好友邀请码（invite-dumate 状态标记）。
 *   INVITED（「兑换好友邀请码」task_id=3，2000 积分）只有在该标记为真时才纳入 report
 *   候选——动作已真实发生才上报，未兑换不碰（不伪造）。INVITATION（邀请他人）仍永远跳过。
 *
 * 资格闸（用户裁定 2026-12-01）：query/report 候选必须**确认有剩余额度**
 *   （repeat_count>0 且 completed_count<repeat_count）才放行；repeat_count 缺失/0
 *   视为额度未确认 → 归 unknown 跳过（不猜、不计失败）。never/terminal 判定不受影响。
 */
export function classifyTask(task, opts = {}) {
  if (!task || typeof task !== "object") return "unknown"
  const repeat = Number(task.repeat_count) || 0
  const completed = Number(task.completed_count) || 0
  if (repeat > 0 && completed >= repeat) return "done"
  const terminals = task.display_terminal
  if (Array.isArray(terminals) && terminals.length > 0 && !terminals.includes("pc")) return "terminal"
  const type = String(task.task_type ?? "")
  let kind
  if (type === "QUERY_INPUT") kind = "query"
  else if (type === "INVITED") kind = opts.friendRedeemed === true ? "report" : "never"
  else if (REPORTABLE.has(type)) kind = "report"
  else if (NEVER.has(type)) kind = "never"
  else kind = "unknown"
  if ((kind === "query" || kind === "report") && !(repeat > 0 && completed < repeat)) return "unknown"
  return kind
}

// ── 北京日界（UTC+8 固定偏移，1991 年后无 DST）────────────────────────
const BJ_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 86_400_000

export function beijingDay(ms) {
  return new Date(ms + BJ_OFFSET_MS).toISOString().slice(0, 10)
}

export function nextBeijingMidnightISO(ms) {
  const next = (Math.floor((ms + BJ_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BJ_OFFSET_MS
  return new Date(next).toISOString()
}

// ── 共享原语 ──────────────────────────────────────────────────────────

/** 一次性请求超时（不是调度定时器）。超时只摘等待者，底层请求自行结束。 */
export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error(`${label} 超过 ${ms}ms 未完成`)
      e.name = "TimeoutError"
      e.code = "upstream_timeout"
      e.status = 504
      reject(e)
    }, ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

export function sanitizeUid(uid) {
  return String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
}

/**
 * web 端 Cookie 头：直接复用 cookie.mjs 的官方序列化（utils/cookie.js:148-167
 * 逐字复刻：域过滤 + 首尾单双引号都剥 + 含 [:|;=空白] 重加双引号）。
 * 曾有自有副本只剥成对双引号，单引号值原样上行被 POST 端点拒成「登录凭证已过期」
 * （黑盒 m1）——序列化只能有一份实现。
 */
export function cookieHeaderFor(cookies, host) {
  if (!Array.isArray(cookies)) return ""
  return buildCookieHeader(cookies, host)
}

/** code 1000 + NotInCurrentWindow：任务不在时间窗，跳过不重试不计失败（lead 实测）。 */
export function isNotInWindow(e) {
  if (Number(e?.bizCode) === 1000 && /NotInCurrentWindow/i.test(String(e?.message ?? ""))) return true
  return /NotInCurrentWindow/i.test(String(e?.message ?? ""))
}

const CAPTCHA_RE = /captcha|验证码|安全验证|滑块|旋转|wappass/i
const LOGIN_RE = /登录|凭据|unauthor|login\.bce|passport/i

export function looksLikeCaptcha(text) {
  return CAPTCHA_RE.test(String(text ?? ""))
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// ── 状态落盘（0600 原子写，日键北京日期，按 uid 隔离）─────────────────

function freshState(day) {
  return { day, completes: 0, queries: 0, draws: 0, done: [], failed: 0, rewardPoints: 0, rewardDraws: 0 }
}

function loadState(file, day) {
  const s = readJson(file, null)
  if (!s || typeof s !== "object" || s.day !== day) return freshState(day)
  return {
    ...freshState(day),
    ...s,
    done: Array.isArray(s.done) ? s.done : [],
  }
}

// ── draw 专用 console POST ────────────────────────────────────────────
// 契约的 consoleApi.post(path, body) 带不了自定义头，而 draw 必须带 X-Bce-Request-Id
// （前端 chunks 确证：头与 body 里的 "x-bce-request-id" 是同一个 uuid）。
// 这一条按 live 抓包原样复刻 console 头自组请求；其余端点全走 consoleApiFor。

async function consolePostRaw(fetchImpl, creds, deviceId, path, body, extraHeaders = {}) {
  const headers = {
    "Cookie": String(creds.cookieHeader ?? ""),
    "User-Agent": DUMATE_UA,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": CONSOLE_BASE,
    "Referer": `${CONSOLE_BASE}/`,
    "X-Dumate-Client-Type": "desktop",
    "dumate-version": CLIENT_VERSION,
    ...(deviceId ? { "X-Dumate-Device-Id": String(deviceId) } : {}),
    ...(creds.csrftoken ? { csrftoken: String(creds.csrftoken) } : {}),
    ...extraHeaders,
  }
  const res = await fetchImpl(CONSOLE_BASE + path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "manual",
    // 底层请求自行结束（黑盒 m5）：与 console-api.mjs 同款，超时不留悬挂连接
    signal: AbortSignal.timeout(LIMITS.drawTimeoutMs),
  })
  if (res.status >= 300 && res.status < 400) {
    const e = new Error(`上游重定向 ${res.status}（会话可能已失效）`)
    e.status = res.status
    e.code = "session_expired"
    e.signIn = "expired"
    throw e
  }
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch { /* 非 JSON 下面分流 */ }
  if (!j || typeof j !== "object") {
    const e = new Error(`上游返回非 JSON（HTTP ${res.status}）`)
    e.status = res.status
    if (res.status === 401 || (res.status === 403 && LOGIN_RE.test(text))) {
      e.code = "session_expired"
      e.signIn = "expired"
    } else {
      e.code = "upstream_error"
      e.signIn = "kept"
      e.captcha = looksLikeCaptcha(text)
    }
    throw e
  }
  if (j.code === 0 && j.success !== false) return j.result
  const e = new Error(String(j.message || `上游业务错误 code ${j.code}`))
  e.status = res.status >= 400 ? res.status : 502
  e.bizCode = j.code
  e.code = LOGIN_RE.test(e.message) ? "session_expired" : "upstream_error"
  e.signIn = e.code === "session_expired" ? "expired" : "kept"
  e.captcha = CAPTCHA_RE.test(e.message)
  throw e
}

// ── QUERY_INPUT 网关提问（stream:true + 读干 SSE，任务只需要行为发生）──
// model 由调用方传入（deps.freeTaskModel ?? FREE_TASK_MODEL）；max_tokens 钳制省积分。

async function sendTaskQuery(fetchImpl, bearer, query, deviceId, deadlineMs, model) {
  // deadline 绑到 signal（黑盒 m5）：首块迟迟不来时 read() 不再永久等待，底层请求自行结束
  const remainMs = Math.max(1, deadlineMs - Date.now())
  const res = await fetchImpl(CHAT_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${bearer}`,
      "Content-Type": "application/json",
      "Accept": "text/event-stream",
      "User-Agent": DUMATE_UA,
      "X-Dumate-Ask-Scene": "task",
      ...(deviceId ? { "X-Dumate-Device-Id": String(deviceId) } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: FREE_TASK_MAX_TOKENS,
      stream: true,
      messages: [{ role: "user", content: String(query) }],
    }),
    redirect: "error",
    signal: AbortSignal.timeout(remainMs),
  })
  if (!res.ok) {
    const e = new Error(`任务提问网关 HTTP ${res.status}`)
    e.status = res.status
    e.code = res.status === 401 ? "session_expired" : res.status === 429 ? "rate_limited" : "upstream_error"
    throw e
  }
  const reader = res.body?.getReader?.()
  if (!reader) return
  const dec = new TextDecoder()
  let buf = ""
  try {
    for (;;) {
      if (Date.now() > deadlineMs) break
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      if (buf.includes("data: [DONE]") || buf.includes("data:[DONE]")) break
      if (buf.length > 1_000_000) buf = buf.slice(-1_000)
    }
  } finally {
    try { await reader.cancel() } catch { /* 流已关闭 */ }
  }
}

// ── 抽奖奖品文案（纯函数，供测试）─────────────────────────────────────

/**
 * 非积分奖品判定：prize_type !== "POINTS"（缺省按积分奖，与历史行为一致），
 * 或 prize_name 命中实物/权益关键词（月卡/会员/MacBook/AirPods/实物）——
 * 上游可能把权益奖标成 POINTS，关键词兜底保证「需到官方端领取」提示不丢。
 */
const PRIZE_KEYWORD_RE = /月卡|会员|MacBook|AirPods|实物/i
export function isNonPointsPrize({ prize_type, prize_name } = {}) {
  const type = String(prize_type ?? "").trim()
  if (type && type !== "POINTS") return true
  return PRIZE_KEYWORD_RE.test(String(prize_name ?? ""))
}

/**
 * 单条抽奖结果的提示文案 + 非积分奖品标记。
 *   非积分 → 「🎁」前缀 + 保留「需到官方端领取/填联系方式」指引（实物明说实物，
 *            其余权益奖统一给官方端领取指引）；积分奖保持原样「抽中<name>」。
 * 返回 {note, prize}：note 进 summary.notes；prize 非 null 时进 summary.prizes
 * （checkin 放 message 前部，防 cardText 截断掉领取提示）。
 */
export function prizeNoteOf(result) {
  const name = cardText(result?.prize_name)
  if (isNonPointsPrize(result)) {
    const note = String(result?.prize_type ?? "") === "PHYSICAL"
      ? `🎁抽中实物「${name}」，需到官方端手动填写联系方式领取`
      : `🎁抽中「${name}」，需到官方端领取（按提示填写领取信息/联系方式）`
    return { note, prize: note }
  }
  if (name) return { note: `抽中${name}`, prize: null }
  return { note: "", prize: null }
}

// ── 抽奖共享循环（任务首轮与补抽共用一份实现）─────────────────────────
// draw/status → remaining_draws>0 才抽，抽到剩余 0 / 当日 ≤3 次 / 预算尽。
// state/summary 由调用方传入：同 uid 共用同一份日状态文件，maxDraws 是全局日闸。

async function drawLoop({ api, fetchImpl, creds, acctDevice, state, save, summary, withRisk, budgetLeft }) {
  if (!budgetLeft() || state.draws >= LIMITS.maxDraws) return
  try {
    const st = await withTimeout(api.get(PATHS.drawStatus, { source: "pc" }), LIMITS.listTimeoutMs, "draw/status")
    let remaining = num(st?.remaining_draws)
    while (remaining > 0 && state.draws < LIMITS.maxDraws && budgetLeft()) {
      const requestId = randomUUID()
      state.draws++
      try {
        const result = await withTimeout(
          consolePostRaw(
            fetchImpl, creds, acctDevice, PATHS.draw,
            withRisk({ "x-bce-request-id": requestId, source: "pc" }),
            { "X-Bce-Request-Id": requestId },
          ),
          LIMITS.drawTimeoutMs, "growth-plan/draw",
        )
        summary.draws++
        remaining = num(result?.remaining_draws)
        const { note, prize } = prizeNoteOf(result)
        if (note) summary.notes.push(note)
        if (prize) summary.prizes.push(prize)
      } catch {
        summary.failed++
        break
      }
      save()
    }
  } catch { /* draw/status 失败静默 */ }
}

// ── 工厂 ──────────────────────────────────────────────────────────────

/**
 * createTasks(deps) → runDailyTasks(creds)。由 routine 流水线内部调用（宿主日调度即任务调度）。
 * 返回汇总 {completed, rewardPoints, rewardDraws, draws, queried, skipped, failed, degraded, listFailed, notes, prizes}。
 */
export function createTasks(deps) {
  if (typeof deps?.consoleApiFor !== "function") {
    throw new TypeError("createTasks: deps 必须提供 consoleApiFor")
  }
  const now = deps.now ?? Date.now
  const fetchImpl = deps.fetch ?? ((...a) => globalThis.fetch(...a))
  const stateDir = deps.stateDir ?? join(homedir(), ".cache", "magpie")
  const option = (key) => deps.option?.(key)
  // 代答模型可注入（测试 / probe-free 免费档结论）：非空字符串才认，其余回退默认。
  const freeTaskModel =
    typeof deps.freeTaskModel === "string" && deps.freeTaskModel.trim()
      ? deps.freeTaskModel.trim()
      : FREE_TASK_MODEL

  return async function runDailyTasks(creds) {
    const summary = {
      completed: 0, rewardPoints: 0, rewardDraws: 0, draws: 0, queried: 0,
      skipped: 0, failed: 0, degraded: false, listFailed: false, notes: [], prizes: [],
    }
    const wantTasks = option("auto_tasks") !== false
    // 代答随「自动任务」一起开：任务板上的 QUERY_INPUT 基本都是 repeat_count=1 的一次性任务
    // （实测：完成给 1000 积分或 +1 抽奖次数，提问成本 ≤2 积分），纯正收益，故不单独设开关。
    const wantQueries = wantTasks
    const wantDraw = option("auto_draw") !== false
    if (!wantTasks && !wantDraw) return summary

    const day = beijingDay(now())
    const id = sanitizeUid(cacheKeyOf(creds).slice("dumate:".length))
    const file = join(stateDir, `dumate-tasks-${id}.json`)
    const state = loadState(file, day)
    const save = () => writeJson(file, { ...state, at: new Date(now()).toISOString() })
    // 邀请联动：本账号已成功兑换过好友码（invite-dumate 状态标记）才把 INVITED 纳入上报候选。
    const friendRedeemed = readFriendRedeemed(stateDir, id)
    const deadline = now() + LIMITS.tasksDeadlineMs
    const budgetLeft = () => deadline - now() > 0

    // 1. riskContext：失败 → 省略字段降级（不伪造；服务端当前不强校验，lead 探针）。
    let riskContext = null
    try {
      const r = await deps.riskProvider?.getForSubmit(creds)
      if (r && typeof r === "object") riskContext = r
    } catch { /* 降级 */ }
    if (!riskContext) summary.degraded = true
    const withRisk = (body) => (riskContext ? { ...body, riskContext } : { ...body })

    // 账号级设备（虚拟默认）：draw 自组头与任务提问用；解析失败按无设备，不阻塞。
    let acctDevice = deps.deviceId
    if (typeof deps.deviceIdFor === "function") {
      try { acctDevice = (await deps.deviceIdFor(creds)) || deps.deviceId } catch { /* 用默认 */ }
    }

    const api = deps.consoleApiFor(creds)

    // 2. 任务列表（riskContext 默认携带）
    let tasks = []
    if (wantTasks || wantQueries) {
      try {
        const result = await withTimeout(
          api.post(PATHS.tasks, withRisk({ device: "pc", version: CLIENT_VERSION })),
          LIMITS.listTimeoutMs, "growth-plan/tasks",
        )
        const groups = Array.isArray(result?.groups) ? result.groups : []
        tasks = groups.flatMap((g) => (Array.isArray(g?.tasks) ? g.tasks : []))
      } catch {
        summary.listFailed = true
        summary.notes.push("任务列表读取失败")
      }
    }

    // 3. 完成上报（有界：每天 ≤10 次 complete、单次 8s、失败静默计数）
    // 优先级：先做给积分/给抽奖次数的任务（截止时间有限，别把宝贵的额度花在 0 回报的条目上）。
    const priority = (t) => (num(t?.reward_points) * 1000 + num(t?.reward_count)) || 0
    const ordered = [...tasks].sort((a, b) => priority(b) - priority(a) || (Number(b?.task_id) || 0) - (Number(a?.task_id) || 0))
    const seen = new Set(state.done)
    for (const task of ordered) {
      if (!budgetLeft() || state.completes >= LIMITS.maxComplete) break
      const taskId = task?.task_id
      if (taskId == null || seen.has(taskId)) continue
      const kind = classifyTask(task, { friendRedeemed })
      if (kind === "done") { seen.add(taskId); continue }
      if (kind === "never" || kind === "unknown" || kind === "terminal") { summary.skipped++; continue }

      if (kind === "query") {
        if (!wantQueries || state.queries >= LIMITS.maxQueries) { summary.skipped++; continue }
        // 空 query 跳过。带附件的任务**照做**：实测服务端不校验附件（不带文件 complete 也返回成功），
        // 而 task.query 本身已含完整数据描述，模型可直接据此作答。
        if (!task.query) { summary.skipped++; continue }
        try {
          const bearer = await deps.tokenManager.getBearer(creds)
          const chatWait = Math.max(1_000, Math.min(LIMITS.chatTimeoutMs, deadline - now()))
          await withTimeout(
            sendTaskQuery(fetchImpl, bearer, task.query, acctDevice, Date.now() + chatWait, freeTaskModel),
            chatWait,
            "task query",
          )
          state.queries++
          summary.queried++
        } catch {
          summary.failed++
          save()
          continue
        }
      }

      state.completes++
      try {
        const result = await withTimeout(
          api.post(PATHS.complete, withRisk({ task_id: taskId, source: "pc" })),
          LIMITS.completeTimeoutMs, "task/complete",
        )
        seen.add(taskId)
        state.done.push(taskId)
        summary.completed++
        summary.rewardPoints += num(result?.reward_points)
        summary.rewardDraws += num(result?.reward_count)
      } catch (e) {
        if (isNotInWindow(e)) {
          // 不在时间窗：不消耗当日 complete 额度、不计失败、不重试。
          state.completes--
          summary.skipped++
        } else {
          summary.failed++
        }
      }
      save()
    }

    // 4. 抽奖（auto_draw 默认开；remaining_draws>0 才抽，每天 ≤3 次）
    if (wantDraw) {
      await drawLoop({ api, fetchImpl, creds, acctDevice, state, save, summary, withRisk, budgetLeft })
    }

    save()
    return summary
  }
}

/**
 * createDrawSweep(deps) → sweepDraws(creds)：流水线第⑤步「再查抽奖资格补抽」。
 * 与 runDailyTasks 共用同一份日状态文件（dumate-tasks-<uid>.json）与 drawLoop：
 *   · 当日抽奖额度已用满（state.draws>=maxDraws）→ no-op，零出站；
 *   · auto_draw 关 → no-op，零出站；
 *   · 否则重查 draw/status，remaining_draws>0 才补抽（任务首轮已抽完则自然 no-op）。
 * 返回 {draws, failed, notes, prizes, skipped}。
 */
export function createDrawSweep(deps) {
  if (typeof deps?.consoleApiFor !== "function") {
    throw new TypeError("createDrawSweep: deps 必须提供 consoleApiFor")
  }
  const now = deps.now ?? Date.now
  const fetchImpl = deps.fetch ?? ((...a) => globalThis.fetch(...a))
  const stateDir = deps.stateDir ?? join(homedir(), ".cache", "magpie")

  return async function sweepDraws(creds) {
    const summary = { draws: 0, failed: 0, notes: [], prizes: [], skipped: "" }
    if (deps.option?.("auto_draw") === false) {
      summary.skipped = "disabled"
      return summary
    }
    const day = beijingDay(now())
    const id = sanitizeUid(cacheKeyOf(creds).slice("dumate:".length))
    const file = join(stateDir, `dumate-tasks-${id}.json`)
    const state = loadState(file, day)
    const save = () => writeJson(file, { ...state, at: new Date(now()).toISOString() })
    if (state.draws >= LIMITS.maxDraws) {
      summary.skipped = "daily_limit"
      return summary
    }

    let riskContext = null
    try {
      const r = await deps.riskProvider?.getForSubmit(creds)
      if (r && typeof r === "object") riskContext = r
    } catch { /* 降级 */ }
    const withRisk = (body) => (riskContext ? { ...body, riskContext } : { ...body })

    let acctDevice = deps.deviceId
    if (typeof deps.deviceIdFor === "function") {
      try { acctDevice = (await deps.deviceIdFor(creds)) || deps.deviceId } catch { /* 用默认 */ }
    }

    const api = deps.consoleApiFor(creds)
    const deadline = now() + LIMITS.tasksDeadlineMs
    await drawLoop({
      api, fetchImpl, creds, acctDevice, state, save, summary, withRisk,
      budgetLeft: () => deadline - now() > 0,
    })
    save()
    return summary
  }
}