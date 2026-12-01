// src/invite-dumate.mjs —— 百度搭子（DuMate）邀请模块
//
// 四件事，全部脱离官方客户端：
//   ① 我的邀请码 / 分享链接 / 被邀请人数（getMyInvite）
//   ② 兑换好友邀请码（redeemFriendCode，领 2000 积分）
//   ③ 通用兑换码（redeemPromoCode / queryPromoCode，促销码，与邀请码不同）
//   ④ 登录成功后的邀请源解析 + 新号自动兑换（onLoginSuccess，照码道 CodeArts 形态）
//   ⑤ 同号互邀（crossInvite，cross_invite 开关默认关；未兑换号兑换另一个已登录号的码。
//      ⚠ 百度邀请条款禁止同人小号互邀，可能封号追回——默认关，用户自行评估后开启）
//
// 协议出处（FE = 官方客户端前端 bundle index.05aace8b.js，
// LIVE = lead 实测 2026-12-01）。逐条证据见 docs/invite-analysis.md。
//
//   · GET  /api/dumate/invitation_code/get[?activityId=invite_bonus]
//       → {invitationCode:"<7位大写>", createdAt, type:"NORMAL"|"KOL", inviteMessage?, activityId}
//   · GET  /api/dumate/invitation_code/invited/count[?activityId=…]
//       → {invitationCode, invitedCount, totalPoints, activityId}
//   · POST /api/dumate/invitation_code/redeem
//       body {invitationCode, timezone, source:"pc", redeemActivity:"invite_bonus", riskContext}
//       （FE redeemInvitationCode：desktop→source:"pc"；timezone=Intl 本地；riskContext 必带，
//        获取失败省略字段降级——服务端当前不强校验，lead 探针实证）
//   · POST /api/dumate/redemptionCode/info   body {code, devicePlatform:"PC"}（FE QUERY_REDEMPTION_CODE，
//       是 POST 不是 GET——裸 GET 回 InternalServerError 正因方法/参数不对）
//   · POST /api/dumate/redemptionCode/redeem body {code, devicePlatform:"PC"}（FE REDEEM_CODE）
//       result 是字符串：""/"unredeemed"=成功；"redeemed"/"expired"/"notExist" 映射明确错误。
//
// 分享链接（FE 模块 46960 常量 M + 函数 N(e)）：
//   M = "https://www.dumate.cn/?track=yqyl" —— **常量，邀请码不拼进 URL**。
//   码走分享文案 N(e) 的 {{code}} 占位（{{link}} 恒等于 M）。好友打开链接注册后，
//   在「邀请码兑换」框手填码 → redeem。这与「邀请只能在注册 URL 上带」的通用脚手架不同：
//   DuMate 的 invite_bonus 是**注册后兑换**活动（growth-plan「兑换好友邀请码」任务即此动作）。
//
// 边界：项目/小组邀请（coffee/team/invite、join_by_code）是另一套活动，本模块不做。
//
// 存储地图（全部 ~/.cache/magpie，0600 原子写，按 uid 隔离，绝不存显示名/凭据）：
//   · dumate-invite.json            预留好友码（createInviteStore(PROVIDER)，provider 级，用户手填才写）
//   · dumate-invite-accounts.json   账号索引 {uid,firstSeenAt,lastSeenAt}（invite-source store）
//   · dumate-invite-code-<uid>.json 每账号**自己的**邀请码（invite-source store，getMyInvite 缓存）
//   · dumate-invite-<uid>.json      每账号邀请状态：自身码快照 / 兑换幂等标记 / friendRedeemed（本模块）
//
// 契约：deps 由 index 注入 { consoleApiFor, credsOf, deviceId, option, riskProvider, tokenManager }。
// 可选注入（测试/宿主增强）：now / stateDir / authorCode / readPreferredUid / fetch。
// 解析链在本地实现（不依赖脚手架 authorCode 改动），authorCode 可注入，缺省 AUTHOR_INVITE_CODE。

import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER } from "./context.mjs"
import { cacheKeyOf, cardText } from "./usage.mjs"
import { usageWindow } from "./quota.mjs"
import { createUsageCache } from "./usage-cache.mjs"
import { readJson, writeJson } from "./store.mjs"
import { createRefreshLock } from "./refresh-lock.mjs"
import { createInviteStore, inviteHint } from "./invite.mjs"
import { createInviteSourceStore } from "./invite-source.mjs"
import { readPreferredUid } from "./preferred.mjs"
import { readLoggedInCreds } from "./accounts.mjs"
import { beijingDay, withTimeout } from "./tasks.mjs"

// ── 协议常量 ──────────────────────────────────────────────────────────

const ACTIVITY = "/api/dumate/invitation_code"
const PROMO = "/api/dumate/redemptionCode"

export const INVITE_PATHS = Object.freeze({
  get: `${ACTIVITY}/get`,
  invitedCount: `${ACTIVITY}/invited/count`,
  redeem: `${ACTIVITY}/redeem`,
  promoInfo: `${PROMO}/info`,
  promoRedeem: `${PROMO}/redeem`,
})

/** 分享链接基址（FE 常量 M）。邀请码不拼进 URL，走 inviteMessage 文案。 */
export const SHARE_BASE = "https://www.dumate.cn/?track=yqyl"

/** 邀请活动 id（FE redeemInvitationCode 缺省参数 / get?activityId=）。 */
export const INVITE_ACTIVITY = "invite_bonus"

/**
 * 作者预留邀请码（解析链最终缺省）。lead 实测从用户账号 GET invitation_code/get 取得，
 * 是分享码非凭证，可入仓库（用户裁定）。任何新用户的第一个号也会兑换它：
 * 新用户领 2000 积分、作者得邀请奖励。契约可注入 deps.authorCode 覆盖（测试用假码）。
 */
export const AUTHOR_INVITE_CODE = "AURSXJT"

/** 好友邀请码形：4–12 位大写字母/数字（实测 7 位大写；FE 输入框「区分大小写」）。 */
export const FRIEND_CODE_RE = /^[A-Z0-9]{4,12}$/

/** 通用兑换码形（促销码字符集未活体确证，取保守白名单；FE「区分大小写」）。 */
export const PROMO_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/

/** invite_bonus 活动固定奖励（FE 任务 sub_title「填写邀请码，兑换2000积分」）。 */
export const FRIEND_REWARD_POINTS = 2000

/** 桌面端 devicePlatform（FE config.devicePlatform="PC"）。 */
export const PROMO_DEVICE_PLATFORM = "PC"

/** 风控拦截 notice code（FE antibot_risk_blocked / haotianjing_risk_blocked）。 */
const RISK_BLOCK_CODES = new Set(["antibot_risk_blocked", "haotianjing_risk_blocked"])

const FRIEND_REDEEM_TIMEOUT_MS = 8_000
const MY_INVITE_TIMEOUT_MS = 8_000

// ── 同号互邀（cross_invite，默认关；用户 2026-12-01 要求）───────────────
// ⚠ 百度邀请条款禁止同人小号互邀，可能封号并追回积分——所以默认 false、
//   每号一辈子至多一次、每天每号 ≤1 次尝试、整轮 ≤3 次，绝不批量刷量、
//   绝不自动创建账号。条款风险详见 docs/invite-analysis.md「同号互邀」。
export const CROSS_INVITE_LIMITS = Object.freeze({
  maxPerRun: 3,          // 单轮整体出站兑换上限
  maxPerAccountPerDay: 1, // 每账号每天（北京日界）≤1 次尝试
  timeoutMs: 8_000,      // 单次兑换 8s
})

// ── 纯函数 ────────────────────────────────────────────────────────────

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function text(value) {
  return typeof value === "string" ? value.trim() : ""
}

/** 分享链接恒为常量 M（码不拼进 URL）。保留函数形态便于测试/未来厂商变化。 */
export function shareUrlOf() {
  return SHARE_BASE
}

/**
 * 分享文案（FE 函数 N(e) 逐字复刻）。inviteMessage 非空 → 原样；
 * KOL → 「立领 5000 积分」；其余 → 「咱俩各领 2000 积分」。{{link}}=M，{{code}}=邀请码。
 */
export function inviteMessage({ invitationCode, userType, inviteMessage } = {}) {
  const custom = text(inviteMessage)
  if (custom) return custom
  const code = text(invitationCode)
  const link = SHARE_BASE
  return userType === "KOL"
    ? `最近挖到一个绝佳的 AI 办公搭子 Dumate，处理文档和杂事绝对是提效神器！走我的专属链接，立领 5000 积分，一起体验准点下班的快乐：${link}，我的邀请码是：${code}。`
    : `最近挖到一个绝佳的 AI 办公搭子 Dumate，处理文档和杂事绝对是提效神器！走我的专属链接，咱俩各领 2000 积分，一起体验准点下班的快乐：${link}，我的邀请码是：${code}。`
}

/** 洗好友邀请码：trim 后过 FRIEND_CODE_RE；不合法 → ""。 */
export function cleanFriendCode(raw) {
  const s = text(raw)
  return FRIEND_CODE_RE.test(s) ? s : ""
}

/**
 * 手填值语义（照码道 manualCodeOf）：空 / "0" / "1" → ""（自动，沿用当前）；
 * 其余非空 → 当作新码（过码形校验）。
 */
export function manualCodeOf(raw) {
  const s = text(raw)
  if (!s || s === "0" || s === "1") return ""
  return cleanFriendCode(s)
}

/**
 * 邀请信息 aside 文本窗口（坑 22/24：aside:true + textOnly，不给 used/amount/limit，
 * 只上卡片不进路由）。取不到信息时调用方不加该窗口。
 */
export function inviteWindow(info) {
  const code = text(info?.code)
  const count = num(info?.invitedCount)
  const display = cardText(`我的邀请码 ${code} · 已邀请 ${count} 人 · 分享链接 ${SHARE_BASE}`)
  return usageWindow({ name: "邀请", aside: true, textOnly: true, display })
}

/** checkin 汇总追加邀请状态（纯函数）。 */
export function appendInviteStatus(message, info) {
  const base = text(message)
  if (!info) return base
  return cardText(`${base} · 已邀请 ${num(info.invitedCount)} 人`)
}

/**
 * 纯本地解析链（绝不联网算码）：
 *   手填 → off:最新有码账号 / on:首选 uid → 预留码 → 作者缺省码。
 * selfUid 排除自邀；首选没码/死号/就是自己 → 只回预留，绝不静默换号。
 *
 * @param {{manualInput?:string, mode?:boolean, preferredUid?:string,
 *          accounts?:Array<{uid:string,firstSeenAt?:number,lastSeenAt?:number,eligible?:boolean}>,
 *          codeOf?:(uid:string)=>string|null, reservedCode?:string, authorCode?:string,
 *          selfUid?:string}} o
 * @returns {{code:string, source:"manual"|"account"|"preferred"|"reserved"|"author"|"none", uid:string}}
 */
export function resolveInviteChain({
  manualInput = "", mode = false, preferredUid = "", accounts = [],
  codeOf = () => null, reservedCode = "", authorCode = "", selfUid = "",
} = {}) {
  const manual = manualCodeOf(manualInput)
  if (manual) return { code: manual, source: "manual", uid: "" }

  const self = text(selfUid)
  const codeOfSafe = (uid) => {
    try { return cleanFriendCode(codeOf(uid)) } catch { return "" }
  }

  if (mode === true) {
    const pref = text(preferredUid)
    // 死号（eligible===false）只回预留，与 off 分支同口径（黑盒 n2）
    const prefAccount = (Array.isArray(accounts) ? accounts : []).find((a) => a && text(a.uid) === pref)
    const prefDead = prefAccount?.eligible === false
    if (pref && pref !== self && !prefDead) {
      const hit = codeOfSafe(pref)
      if (hit) return { code: hit, source: "preferred", uid: pref }
    }
    // 首选没码 / 死号 / 就是自己 → 落到预留，绝不换别的账号
  } else {
    const ordered = (Array.isArray(accounts) ? accounts : [])
      .filter((a) => a && text(a.uid) && text(a.uid) !== self && a.eligible !== false)
      .sort((a, b) => (num(b.firstSeenAt) - num(a.firstSeenAt)) || (num(b.lastSeenAt) - num(a.lastSeenAt)))
    for (const a of ordered) {
      const hit = codeOfSafe(a.uid)
      if (hit) return { code: hit, source: "account", uid: text(a.uid) }
    }
  }

  const reserved = cleanFriendCode(reservedCode)
  if (reserved) return { code: reserved, source: "reserved", uid: "" }
  const author = cleanFriendCode(authorCode)
  if (author) return { code: author, source: "author", uid: "" }
  return { code: "", source: "none", uid: "" }
}

// ── 状态文件（按 uid 隔离，0600 原子写）─────────────────────────────────

function sanitizeUid(uid) {
  return String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
}

/** 与 tasks.mjs 同口径：cacheKeyOf(creds) 去掉 "dumate:" 前缀再 sanitize。 */
export function inviteKeyOf(creds) {
  return sanitizeUid(cacheKeyOf(creds).slice("dumate:".length))
}

export function inviteStateFile(stateDir, id) {
  return join(stateDir, `dumate-invite-${id}.json`)
}

/** tasks.mjs 用：本账号是否已成功兑换过好友码（INVITED 任务联动标记）。纯文件读，零网络。 */
export function readFriendRedeemed(stateDir, id) {
  const s = readJson(inviteStateFile(stateDir, id), null)
  return s?.friendRedeemed === true
}

function freshState(uid) {
  return { version: 1, uid, my: null, friendRedeemed: false, friendCode: "", friend: {}, promo: {}, cross: {} }
}

function loadState(file, uid) {
  const s = readJson(file, null)
  if (!s || typeof s !== "object") return freshState(uid)
  return {
    ...freshState(uid),
    ...s,
    my: s.my && typeof s.my === "object" ? s.my : null,
    friend: s.friend && typeof s.friend === "object" ? s.friend : {},
    promo: s.promo && typeof s.promo === "object" ? s.promo : {},
    cross: s.cross && typeof s.cross === "object" ? s.cross : {},
  }
}

/** 幂等记录上限：防止把家目录当数据库（每账号好友码通常 1 条、促销码若干）。 */
function capRecord(map, keep = 20) {
  const keys = Object.keys(map)
  if (keys.length <= keep) return map
  const sorted = keys.sort((a, b) => num(map[a]?.at) - num(map[b]?.at))
  const out = {}
  for (const k of sorted.slice(keys.length - keep)) out[k] = map[k]
  return out
}

// ── 错误细分 ──────────────────────────────────────────────────────────

const ALREADY_RE = /已兑换|已经兑换|重复兑换|已使用|已被兑换|already/i
// 不含裸「错误」：「系统错误，请稍后重试」是瞬时错误，钉成 invalid_code 终态会让该码永不重试
// （黑盒 m7，store.mjs 失败方向规矩）。瞬时词先归 upstream_error。
const INVALID_RE = /无效|不存在|非法|invalid|not\s*exist/i
const TRANSIENT_RE = /系统错误|系统异常|稍后重试|稍后再试|try\s+again\s+later|temporar/i
const SELF_RE = /自己|本人|自邀|self/i
const EXPIRED_RE = /过期|expired/i
const INELIGIBLE_RE = /不符合|资格|ineligible|not\s+eligible/i

/** 好友码业务错误分类（文案匹配；具体业务码未活体确证，docs 标注）。terminal=不重试。 */
function classifyFriendError(e) {
  const msg = String(e?.message ?? "")
  if (e?.signIn === "expired") return { reason: "session_expired", terminal: false, message: "登录已失效，请重新登录" }
  if (TRANSIENT_RE.test(msg)) return { reason: "upstream_error", terminal: false, message: cardText(msg) || "兑换失败，请稍后重试" }
  if (ALREADY_RE.test(msg)) return { reason: "already_redeemed", terminal: true, message: "本账号已兑换过好友邀请码" }
  if (SELF_RE.test(msg)) return { reason: "self_code", terminal: true, message: "不能兑换自己的邀请码" }
  if (INELIGIBLE_RE.test(msg)) return { reason: "ineligible", terminal: true, message: "账号不符合兑换资格" }
  if (INVALID_RE.test(msg)) return { reason: "invalid_code", terminal: true, message: "邀请码无效" }
  return { reason: "upstream_error", terminal: false, message: cardText(msg) || "兑换失败，请稍后重试" }
}

/** 促销码 result 串 / 错误分类（FE redeemCode 映射逐字）。 */
function classifyPromoResult(result) {
  const r = text(result)
  if (!r || r === "unredeemed") return { ok: true }
  const map = { redeemed: "该兑换码已被兑换", expired: "该兑换码已过期", notExist: "无效兑换码" }
  return { ok: false, reason: r === "redeemed" ? "already_redeemed" : r === "expired" ? "expired" : "invalid_code", message: map[r] || "兑换失败" }
}

function classifyPromoError(e) {
  const msg = String(e?.message ?? "")
  if (e?.signIn === "expired") return { reason: "session_expired", terminal: false, message: "登录已失效，请重新登录" }
  if (TRANSIENT_RE.test(msg)) return { reason: "upstream_error", terminal: false, message: cardText(msg) || "兑换失败，请稍后重试" }
  if (ALREADY_RE.test(msg)) return { reason: "already_redeemed", terminal: true, message: "该兑换码已被兑换" }
  if (EXPIRED_RE.test(msg)) return { reason: "expired", terminal: true, message: "该兑换码已过期" }
  if (INVALID_RE.test(msg)) return { reason: "invalid_code", terminal: true, message: "无效兑换码" }
  return { reason: "upstream_error", terminal: false, message: cardText(msg) || "兑换失败，请稍后重试" }
}

// ── 工厂 ──────────────────────────────────────────────────────────────

/**
 * createInviteDumate(deps) → 邀请模块。
 * deps: { consoleApiFor, credsOf?, deviceId?, option?, riskProvider?, now?, stateDir?,
 *         authorCode?, readPreferredUid?, fetch? }
 */
export function createInviteDumate(deps = {}) {
  if (typeof deps.consoleApiFor !== "function") {
    throw new TypeError("createInviteDumate: deps 必须提供 consoleApiFor")
  }
  const now = deps.now ?? Date.now
  const stateDir = deps.stateDir ?? join(homedir(), ".cache", "magpie")
  const authorCode = cleanFriendCode(deps.authorCode ?? AUTHOR_INVITE_CODE) || AUTHOR_INVITE_CODE
  const option = (key) => {
    try { return deps.option?.(key) } catch { return undefined }
  }
  const readPreferred = () => {
    try {
      if (typeof deps.readPreferredUid === "function") return text(deps.readPreferredUid())
      return text(readPreferredUid(PROVIDER).uid)
    } catch { return "" }
  }

  // 脚手架复用：预留码（provider 级）+ 账号索引/自身码（invite-source，按 uid）
  const reservedStore = createInviteStore(PROVIDER)
  const sourceStore = createInviteSourceStore(PROVIDER)
  const cache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000, now })

  const fileOf = (creds) => inviteStateFile(stateDir, inviteKeyOf(creds))
  const loadOf = (creds) => loadState(fileOf(creds), inviteKeyOf(creds))
  const saveOf = (creds, state) => writeJson(fileOf(creds), { ...state, at: new Date(now()).toISOString() })
  const redeemLock = createRefreshLock({ replayMs: 0 })

  async function riskContext(creds) {
    try {
      const r = await deps.riskProvider?.getForSubmit(creds)
      return r && typeof r === "object" ? r : null
    } catch { return null }
  }

  // ── ① 我的邀请码 / 被邀请人数（SWR 按 uid，失败 null 不抛）──────────

  async function fetchMyInvite(creds) {
    const api = deps.consoleApiFor(creds)
    const query = { activityId: INVITE_ACTIVITY }
    const [codeRes, countRes] = await Promise.all([
      api.get(INVITE_PATHS.get, query),
      api.get(INVITE_PATHS.invitedCount, query),
    ])
    const code = text(codeRes?.invitationCode)
    if (!code) throw Object.assign(new Error("invitation_code/get 未返回邀请码"), { code: "upstream_error" })
    const info = {
      code,
      shareUrl: SHARE_BASE,
      invitedCount: num(countRes?.invitedCount),
      totalPoints: num(countRes?.totalPoints),
      userType: text(codeRes?.type),
      inviteMessage: text(codeRes?.inviteMessage),
      createdAt: codeRes?.createdAt ?? null,
      activityId: text(codeRes?.activityId) || INVITE_ACTIVITY,
    }
    // 落自身码快照 + invite-source 每账号自身码缓存（解析链的「最新有码账号」源）
    const state = loadOf(creds)
    state.my = { code, invitedCount: info.invitedCount, totalPoints: info.totalPoints, at: now() }
    saveOf(creds, state)
    try { sourceStore.saveCode({ uid: text(creds?.uid), code, at: now() }) } catch { /* 缓存写失败不阻塞 */ }
    return info
  }

  async function getMyInvite(creds) {
    if (!creds?.cookieHeader) return null
    const key = cacheKeyOf(creds)
    try {
      return await cache.readSWR(key, () => fetchMyInvite(creds), { timeoutMs: MY_INVITE_TIMEOUT_MS })
    } catch {
      return null
    }
  }

  // ── ② 兑换好友邀请码（幂等 + riskContext 尽力 + 错误细分）──────────

  async function redeemFriendCode(creds, code) {
    const c = cleanFriendCode(code)
    if (!c) {
      return { ok: false, credit: 0, message: "邀请码格式无效（4–12 位大写字母/数字）", reason: "invalid_code" }
    }
    // 单飞（坑 34 / 黑盒 m2）：同 uid 同码并发合并成一次出站；replayMs:0 不回放，
    // 顺序幂等仍由下方终态标记 + friendRedeemed 闸保证。key 用稳定 uid 指纹，不用显示名。
    return redeemLock.run(`${cacheKeyOf(creds)}:${c}`, () => redeemFriendCodeOnce(creds, c))
  }

  async function redeemFriendCodeOnce(creds, c) {
    const state = loadOf(creds)
    // 本账号已成功兑换过 → 任何码都不再试（老号不重复兑换）
    if (state.friendRedeemed) {
      return { ok: false, credit: 0, message: "本账号已兑换过好友邀请码", reason: "already_redeemed", noop: true }
    }
    // 同 uid 同码终态只试一次
    const prev = state.friend[c]
    if (prev?.terminal) {
      return { ok: !!prev.ok, credit: num(prev.credit), message: prev.message, reason: prev.reason || "", noop: true }
    }
    // 自己的码（已知自身码时本地拦，零出站）
    if (state.my?.code && c === state.my.code) {
      const rec = { ok: false, credit: 0, message: "不能兑换自己的邀请码", reason: "self_code", terminal: true, at: now() }
      state.friend[c] = rec
      saveOf(creds, state)
      return { ok: false, credit: 0, message: rec.message, reason: rec.reason }
    }

    const risk = await riskContext(creds)
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"
    const body = {
      invitationCode: c,
      timezone,
      source: "pc",
      redeemActivity: INVITE_ACTIVITY,
      ...(risk ? { riskContext: risk } : {}),
    }
    const api = deps.consoleApiFor(creds)
    try {
      const result = await api.post(INVITE_PATHS.redeem, body)
      const notice = result?.notice
      if (notice && typeof notice === "object" && RISK_BLOCK_CODES.has(text(notice.code))) {
        const rec = { ok: false, credit: 0, message: cardText(notice.message) || "风控拦截，请到官方端兑换", reason: "risk_blocked", terminal: false, at: now() }
        state.friend[c] = rec
        saveOf(creds, state)
        return { ok: false, credit: 0, message: rec.message, reason: rec.reason }
      }
      const credit = FRIEND_REWARD_POINTS
      const message = `兑换成功 +${credit} 积分`
      state.friend[c] = { ok: true, credit, message, reason: "", terminal: true, at: now() }
      state.friendRedeemed = true
      state.friendCode = c
      state.friend = capRecord(state.friend)
      saveOf(creds, state)
      return { ok: true, credit, message, reason: "" }
    } catch (e) {
      const cls = classifyFriendError(e)
      state.friend[c] = { ok: false, credit: 0, message: cls.message, reason: cls.reason, terminal: cls.terminal, at: now() }
      // 服务端明确「已兑换」⇒ 本账号确实兑换过（无论经官方端还是此前插件），置标记供 tasks 联动
      if (cls.reason === "already_redeemed") {
        state.friendRedeemed = true
        if (!state.friendCode) state.friendCode = c
      }
      state.friend = capRecord(state.friend)
      saveOf(creds, state)
      return { ok: false, credit: 0, message: cls.message, reason: cls.reason }
    }
  }

  // ── ③ 通用兑换码（促销码）──────────────────────────────────────────

  async function queryPromoCode(creds, code) {
    const c = text(code)
    if (!PROMO_CODE_RE.test(c)) return null
    try {
      const api = deps.consoleApiFor(creds)
      const result = await api.post(INVITE_PATHS.promoInfo, { code: c, devicePlatform: PROMO_DEVICE_PLATFORM })
      return result && typeof result === "object" ? result : null
    } catch { return null }
  }

  async function redeemPromoCode(creds, code) {
    const c = text(code)
    if (!PROMO_CODE_RE.test(c)) {
      return { ok: false, credit: 0, message: "兑换码格式无效", reason: "invalid_code" }
    }
    const state = loadOf(creds)
    const prev = state.promo[c]
    if (prev?.terminal) {
      return { ok: !!prev.ok, credit: num(prev.credit), message: prev.message, reason: prev.reason || "", noop: true }
    }
    // 先 best-effort 查权益（拿 codePoints 作 credit；失败不阻塞兑换）
    const info = await queryPromoCode(creds, c)
    const api = deps.consoleApiFor(creds)
    try {
      const result = await api.post(INVITE_PATHS.promoRedeem, { code: c, devicePlatform: PROMO_DEVICE_PLATFORM })
      const cls = classifyPromoResult(result)
      if (cls.ok) {
        const credit = num(info?.codePoints)
        const message = credit > 0 ? `兑换成功 +${credit} 积分` : "兑换成功（积分已到账）"
        state.promo[c] = { ok: true, credit, message, reason: "", terminal: true, at: now() }
        state.promo = capRecord(state.promo)
        saveOf(creds, state)
        return { ok: true, credit, message, reason: "" }
      }
      state.promo[c] = { ok: false, credit: 0, message: cls.message, reason: cls.reason, terminal: true, at: now() }
      state.promo = capRecord(state.promo)
      saveOf(creds, state)
      return { ok: false, credit: 0, message: cls.message, reason: cls.reason }
    } catch (e) {
      const cls = classifyPromoError(e)
      state.promo[c] = { ok: false, credit: 0, message: cls.message, reason: cls.reason, terminal: cls.terminal, at: now() }
      state.promo = capRecord(state.promo)
      saveOf(creds, state)
      return { ok: false, credit: 0, message: cls.message, reason: cls.reason }
    }
  }

  // ── ④ 登录集成：预留捕获 / 解析 / 新号自动兑换 ─────────────────────

  /** 手填非空非 0/1 → 覆盖并永久预留（provider 级，用户输入才写）。返回归一码或 ""。 */
  function captureManual(raw) {
    const manual = manualCodeOf(raw)
    if (manual) {
      try { reservedStore.write(manual, { source: "chosen" }) } catch { /* 写失败不阻塞登录 */ }
    }
    return manual
  }

  /**
   * 纯本地解析本次登录该兑换的码。**默认全自动链：账号码 → 作者缺省码**（用户裁定：
   * 登录流程不暴露任何手填邀请码 prompt）。手填/预留是可注入能力（deps.reservedCode /
   * manualInput），默认空，不进默认链。selfUid 排除自邀。
   */
  function resolveForLogin({ manualInput = "", selfUid = "" } = {}) {
    const accounts = Object.entries(sourceStore.readAccounts()).map(([uid, e]) => ({ uid, ...e }))
    return resolveInviteChain({
      manualInput,
      mode: option("invite_mode") === true,
      preferredUid: readPreferred(),
      accounts,
      codeOf: (uid) => sourceStore.readCode(uid)?.code ?? null,
      reservedCode: text(deps.reservedCode),
      authorCode,
      selfUid,
    })
  }

  /**
   * 登录成功后 best-effort 邀请收尾（失败不阻塞登录）：
   *   记 {uid,firstSeenAt} → 纯本地解析 → **仅新 uid**（登录前 knownUids 之外）才自动兑换
   *   → 异步取一次自身码缓存。老号重登不兑换（幂等标记按 uid 再加一层）。
   */
  async function onLoginSuccess(creds, { manualInput = "" } = {}) {
    const uid = text(creds?.uid) || text(creds?.bceAccountId)
    const out = { uid, redeemed: false, code: "", source: "none", skipped: "" }
    if (!uid) { out.skipped = "no_uid"; return out }

    // knownUids 必须在 noteAccount **之前**取（新号闸，照码道）
    let known = new Set()
    try { known = new Set(Object.keys(sourceStore.readAccounts())) } catch { /* 读不到按空集 */ }

    const manual = captureManual(manualInput)
    try { sourceStore.noteAccount({ uid, accountId: "", at: now() }) } catch { /* 不存显示名 */ }

    const resolved = resolveForLogin({ manualInput: manual, selfUid: uid })
    out.code = resolved.code
    out.source = resolved.source

    if (known.has(uid)) {
      out.skipped = "known_account" // 老号重登不建立邀请关系
    } else if (!resolved.code) {
      out.skipped = "no_code"
    } else {
      try {
        const r = await redeemFriendCode(creds, resolved.code)
        out.redeemed = !!r.ok
        out.message = r.message
        out.reason = r.reason || ""
      } catch (e) {
        out.skipped = "redeem_failed"
        out.message = cardText(e?.message) || "兑换失败"
      }
    }

    // 异步取一次自身码缓存（best-effort，供后续新号的「最新有码账号」源）
    try { await getMyInvite(creds) } catch { /* 静默 */ }
    return out
  }

  // ── ⑤ 同号互邀（cross_invite 开关，默认关）─────────────────────────
  //
  // 用户 2026-12-01 要求：未兑换过邀请码的已登录账号，自动兑换本插件
  // **另一个不同 uid** 的已登录账号的自身码（my.code），双向各 +2000。
  // ⚠ 百度邀请条款禁止同人小号互邀，可能封号并追回积分 —— 默认 false，
  //   开关描述与 docs/invite-analysis.md 都写明风险，由用户自行评估后开启。
  //
  // 复用 redeemFriendCode 的幂等锁 / 终态标记 / friendRedeemed 置位。
  // 有界（红线）：
  //   · option("cross_invite") !== true → 零出站直接返回；
  //   · 每账号每天（北京日界）≤1 次尝试（state.cross.day/attempts）；
  //   · 单轮整体 ≤3 次兑换（CROSS_INVITE_LIMITS.maxPerRun）；
  //   · 单次 8s（withTimeout 兜底摘等待者）；
  //   · 终态错误（已兑换/无效/自邀/不符合资格）由 friend[code].terminal 钉死，
  //     选源时跳过该码换下一个源，全终态则本账号不再尝试；
  //   · 同 uid 去重；自邀（候选源就是自己 / 码撞自己 my.code）本地跳过零出站；
  //   · 不创建账号、不伪造行为：只对宿主里真实存在的登录态操作。
  //
  // credsList 缺省从宿主只读枚举（readLoggedInCreds + deps.credsOf）；
  // 测试 / 宿主可显式注入。凭据只在内存流转，不落盘、不进文案。

  async function crossInvite(credsList) {
    const out = { attempted: 0, redeemed: 0, credit: 0, notes: [], skipped: "" }
    if (option("cross_invite") !== true) { out.skipped = "disabled"; return out }

    let list = Array.isArray(credsList) ? credsList : null
    if (!list) {
      if (typeof deps.credsOf !== "function") { out.skipped = "no_creds_source"; return out }
      list = readLoggedInCreds(PROVIDER, { configDir: deps.configDir, credsOf: deps.credsOf })
    }
    // 形状过滤 + 同 uid 去重（uid 缺失的凭据不参与：身份不明不兑换，防串号）
    const byUid = new Map()
    for (const c of list) {
      if (!c || typeof c !== "object" || !text(c.cookieHeader)) continue
      const uid = text(c.uid) || text(c.bceAccountId)
      if (!uid || byUid.has(uid)) continue
      byUid.set(uid, c)
    }
    const accounts = [...byUid.values()]
    if (accounts.length < 2) { out.skipped = "not_enough_accounts"; return out }

    const day = beijingDay(now())
    const uidOf = (c) => text(c.uid) || text(c.bceAccountId)

    // 邀请源顺序：首选 uid 优先，其余按 lastSeenAt 降序轮转（重登会刷新
    // lastSeenAt，源随活跃轮转；firstSeenAt 不可变，不能用它轮）
    const pref = readPreferred()
    let seenIndex = {}
    try { seenIndex = sourceStore.readAccounts() } catch { seenIndex = {} }
    const sources = [...accounts].sort((a, b) => {
      const p = (uidOf(a) === pref ? 0 : 1) - (uidOf(b) === pref ? 0 : 1)
      if (p !== 0) return p
      return num(seenIndex[uidOf(b)]?.lastSeenAt) - num(seenIndex[uidOf(a)]?.lastSeenAt)
    })

    // 给一个账号选码：另一个不同 uid、有自身码、非自邀、非终态的源
    const pickFor = (creds, self) => {
      const uid = uidOf(creds)
      for (const src of sources) {
        if (uidOf(src) === uid) continue // 自邀跳过（零出站）
        const code = cleanFriendCode(loadOf(src).my?.code)
        if (!code) continue
        if (self.my?.code && code === self.my.code) continue // 撞码视为自邀
        if (self.friend[code]?.terminal) continue // 终态钉死的码不重试，换下一个源
        return code
      }
      return ""
    }

    // 候选：未兑换过（friendRedeemed!==true）且当天尝试额度未用完。
    // 「没码可选」不算失败不计数（store.mjs 失败方向规矩），下次源有码了再来。
    let ran = 0
    for (const creds of accounts) {
      if (ran >= CROSS_INVITE_LIMITS.maxPerRun) break
      const self = loadOf(creds)
      if (self.friendRedeemed === true) continue
      const cross = self.cross && typeof self.cross === "object" ? self.cross : {}
      const attemptsToday = cross.day === day ? num(cross.attempts) : 0
      if (attemptsToday >= CROSS_INVITE_LIMITS.maxPerAccountPerDay) continue
      const code = pickFor(creds, self)
      if (!code) continue

      // 真发出去才计数（先落盘再出站：进程崩了也不会当天重复发）
      self.cross = { day, attempts: attemptsToday + 1 }
      saveOf(creds, self)
      ran++
      out.attempted++
      try {
        const r = await withTimeout(
          redeemFriendCode(creds, code),
          CROSS_INVITE_LIMITS.timeoutMs, "cross invite redeem",
        )
        if (r.ok) {
          out.redeemed++
          out.credit += num(r.credit)
          out.notes.push(`互邀+${num(r.credit)}`)
        } else if (!r.noop) {
          out.notes.push(`互邀被拒:${cardText(r.message) || r.reason || "未知原因"}`)
        }
        // noop（已兑换/终态回放）不加 note：不是本轮新发生的事
      } catch (e) {
        out.notes.push(`互邀被拒:${cardText(e?.message) || "兑换失败"}`)
      }
    }
    if (ran === 0) out.skipped = "no_candidate"
    return out
  }

  return {
    getMyInvite,
    redeemFriendCode,
    redeemPromoCode,
    queryPromoCode,
    captureManual,
    resolveForLogin,
    onLoginSuccess,
    crossInvite,
    inviteWindow,
    appendInviteStatus,
    reserved: { read: () => reservedStore.read(), file: reservedStore.file },
    sourceStore,
    paths: INVITE_PATHS,
    shareBase: SHARE_BASE,
    authorCode,
    inviteHint,
  }
}