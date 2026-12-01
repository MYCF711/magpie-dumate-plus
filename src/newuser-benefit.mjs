// src/newuser-benefit.mjs —— 新号 5000 体验会员（plan_experience）自动补领
//
// 背景（lead 实测确证 2026-12-01）：新号的官方领取链 = ① 同意协议 +
// ② 新手引导跳过上报 + ③ membership/activate。用户在官方客户端手动走完
// 才能拿到 5000；纯 Cookie 导入的新号没走这链就没有。本模块自动补领。
//
// 协议（console.bce.baidu.com，走 createConsoleApi / 账号级虚拟设备）：
//   · GET  /api/dumate/points/quota_overview
//       资格预判：isSubscribed===false 且 subscription 无 plan_experience 才尝试。
//   · POST /api/dumate/new_user_guide/action
//       body {action:"valid_click", deviceType:"desktop"}
//       （前端 2319 chunk：跳过按钮 reportAction({action:"valid_click"})，deviceType 默认 desktop）
//   · POST /api/dumate/membership/activate  **无 body**，头带 X-Dumate-Device-Id
//       result {status:"activated"|"none"|"deviceRejected", grantType, points, failReason}
//       status activated 且 points>0 即领到。
//
// 有界（红线）：
//   · 每 uid **一辈子至多尝试 1 次**（失败也标记，不反复撞）；先落盘再出站，
//     进程崩了也不会重发；同 uid 并发单飞（refresh-lock，replayMs:0）。
//   · 资格预判读失败 = 条件未成立：**不标记不计数**，下次再来（store.mjs 失败方向规矩）。
//   · 已订阅 / 已有 plan_experience = 终态跳过并标记（老号不再每次签到都查资格）。
//   · guide / activate / 复查各 8s（withTimeout 兜底摘等待者）。
//   · none / deviceRejected 等终态不重试；全程 best-effort，失败静默不阻塞登录/签到。
//   · 默认开启（纯正向：帮用户领官方免费福利），不新增开关。
//
// 存储：~/.cache/magpie/dumate-newuser-<uid>.json（0600 原子写，按 uid 隔离，
// 只存 attempted/granted/points/reason 派生事实，绝不存凭据）。
//
// 契约：deps 由 index 注入 { consoleApiFor }（账号级设备经 consoleApiFor 的
// deviceIdFor 注入，本模块不自建设备链）。可选注入（测试用）：now / stateDir / timeoutMs。

import { homedir } from "node:os"
import { join } from "node:path"

import { cacheKeyOf, cardText } from "./usage.mjs"
import { readJson, writeJson } from "./store.mjs"
import { createRefreshLock } from "./refresh-lock.mjs"
import { withTimeout } from "./tasks.mjs"

// ── 协议常量 ──────────────────────────────────────────────────────────

export const NEWUSER_PATHS = Object.freeze({
  quota: "/api/dumate/points/quota_overview",
  // 官方「体验版会员」活动接口：activityId 就是 plan_experience（前端常量 E="plan_experience"）。
  activityInfo: "/api/dumate/activity/info",
  activityJoin: "/api/dumate/activity/join",
  // 回退链（活动接口不可用时）：
  guide: "/api/dumate/new_user_guide/action",
  activate: "/api/dumate/membership/activate",
})

/** 与 usage.mjs 同口径的官方查询参数。 */
const QUOTA_QUERY = Object.freeze({
  timezone: "Asia/Shanghai",
  clientType: "desktop",
  ignoreLoginBonus: "true",
})

export const NEWUSER_LIMITS = Object.freeze({
  timeoutMs: 8_000, // guide / activate / 复查各 8s
  // `none`（服务端说「这次没有可发的」）**不是**终身结论：实测同一台机器上先走官方客户端
  // 引导的号拿到了 5000（plan_experience / event_bonus），没走过的号 activate 返回 none。
  // 资格可能随账号状态变化（客户端引导、活动重开），所以软结果按天重试，最多 7 次，
  // 之后才判定终身不eligible —— 每次成本 = 1 次 quota GET + 2 次小 POST，不花积分。
  maxSoftAttempts: 7,
  retryGapMs: 24 * 3600_000,
})

/** 体验会员包类型（usage.mjs PLAN_NAMES 同口径）。 */
export const EXPERIENCE_PACKAGE = "plan_experience"

/** 引导跳过上报 body（前端 2319 chunk 逐字）。 */
export const GUIDE_BODY = Object.freeze({ action: "valid_click", deviceType: "desktop" })

// ── 纯函数 / 存储 ─────────────────────────────────────────────────────

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function text(value) {
  return typeof value === "string" ? value.trim() : ""
}

function sanitizeUid(uid) {
  return String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
}

/** 与 invite-dumate 同口径：cacheKeyOf(creds) 去掉 "dumate:" 前缀再 sanitize。 */
export function newuserKeyOf(creds) {
  return sanitizeUid(cacheKeyOf(creds).slice("dumate:".length))
}

export function newuserStateFile(stateDir, id) {
  return join(stateDir, `dumate-newuser-${id}.json`)
}

/** subscription 里的体验会员包（没有则 null）。 */
function experiencePkg(result) {
  const subs = Array.isArray(result?.subscription) ? result.subscription : []
  return subs.find((p) => p && typeof p === "object" && text(p.packageType) === EXPERIENCE_PACKAGE) ?? null
}

// ── 工厂 ──────────────────────────────────────────────────────────────

/**
 * createNewUserBenefit(deps) → { claimIfEligible(creds) }。
 * deps: { consoleApiFor, now?, stateDir?, timeoutMs? }
 *
 * claimIfEligible 返回三态：
 *   { skipped:true, reason }            未尝试（无身份/已尝试过/已订阅/已有体验包/资格读失败）
 *   { granted:true, points }            本次领到（activated+points>0，或复查出现 plan_experience）
 *   { granted:false, reason, message? } 尝试了但没领到（none/deviceRejected/网络/超时等，终态不重试）
 */
export function createNewUserBenefit(deps = {}) {
  if (typeof deps.consoleApiFor !== "function") {
    throw new TypeError("createNewUserBenefit: deps 必须提供 consoleApiFor")
  }
  const now = deps.now ?? Date.now
  const stateDir = deps.stateDir ?? join(homedir(), ".cache", "magpie")
  const timeoutMs = num(deps.timeoutMs) > 0 ? num(deps.timeoutMs) : NEWUSER_LIMITS.timeoutMs
  const lock = createRefreshLock({ replayMs: 0 }) // 同 uid 并发单飞，不回放（坑 34）

  const fileOf = (id) => newuserStateFile(stateDir, id)
  const save = (id, rec) => writeJson(fileOf(id), { version: 1, uid: id, ...rec, at: new Date(now()).toISOString() })

  async function claimOnce(creds, id) {
    const prev = readJson(fileOf(id), null)
    if (prev?.granted === true) return { skipped: true, reason: "already_granted" }
    if (prev?.attempted === true && prev?.terminal === true) return { skipped: true, reason: "already_attempted" }
    if (prev?.attempted === true && num(prev?.nextTryAt) > now()) return { skipped: true, reason: "retry_later" }
    const attempts = num(prev?.attempts) + 1

    const api = deps.consoleApiFor(creds)

    /** 软失败：按天/按小时重试，次数用满才判终身。 */
    const softFail = (reason, message = "", gapMs = NEWUSER_LIMITS.retryGapMs) => {
      const exhausted = attempts >= NEWUSER_LIMITS.maxSoftAttempts
      save(id, {
        attempted: true, terminal: exhausted, granted: false, points: 0, reason, attempts,
        ...(exhausted ? {} : { nextTryAt: now() + gapMs }),
      })
      return { granted: false, reason, message: cardText(message) || "", attempts, exhausted }
    }
    const grant = (points) => {
      save(id, { attempted: true, terminal: true, granted: true, points, reason: "", attempts })
      return { granted: true, points }
    }
    const recheckQuota = async () => {
      try {
        const re = await withTimeout(api.get(NEWUSER_PATHS.quota, QUOTA_QUERY), timeoutMs, "newuser quota recheck")
        return experiencePkg(re)
      } catch {
        return null
      }
    }

    // ① 官方活动接口 = 权威资格（活动 id 就是 "plan_experience"）。
    //    实测：走官方客户端引导的号 userJoined=true；没走过的号 enabled=true/isNewUser=true/userJoined=false
    //    且 rewardPoints=5000 —— 这就是「新号 5000」的真正入口，membership/activate 只会回 none。
    let info = null
    try {
      info = await withTimeout(
        api.post(NEWUSER_PATHS.activityInfo, { activityId: EXPERIENCE_PACKAGE }),
        timeoutMs, "newuser activity/info",
      )
    } catch { info = null }

    if (info && typeof info === "object") {
      if (info.userJoined === true) {
        // 已领过：复查额度确认 plan_experience 在账，找不到就当「额度未确认」下次再看。
        const pkg = await recheckQuota()
        if (pkg) return grant(num(pkg.totalPoints) || num(info.rewardPoints))
        return { skipped: true, reason: "joined_but_unverified" }
      }
      const nowSec = Math.floor(now() / 1000)
      const rp = num(info.rewardPoints)
      const inWindow =
        (num(info.startAt) <= 0 || nowSec >= num(info.startAt)) &&
        (num(info.endAt) <= 0 || nowSec <= num(info.endAt))
      if (info.enabled !== true || rp <= 0 || !inWindow) {
        return softFail("activity_closed", cardText(`enabled=${info.enabled} rp=${rp} inWindow=${inWindow}`))
      }

      // ② 先落盘再出站（进程崩了也不会重复领）。
      save(id, { attempted: true, granted: false, points: 0, reason: "pending", attempts })
      let joined = null
      try {
        joined = await withTimeout(
          api.post(NEWUSER_PATHS.activityJoin, { activityId: EXPERIENCE_PACKAGE }),
          timeoutMs, "newuser activity/join",
        )
      } catch (e) {
        return softFail("join_failed", e?.message, 3600_000)
      }
      if (joined === false || (joined && typeof joined === "object" && joined.success === false)) {
        return softFail("join_rejected", "")
      }
      const pkg = await recheckQuota()
      return grant(num(pkg?.totalPoints) || rp)
    }

    // ③ 回退老链（活动接口不可用时）：quota 资格 → 新手引导跳过 → membership/activate。
    let quota
    try {
      quota = await withTimeout(api.get(NEWUSER_PATHS.quota, QUOTA_QUERY), timeoutMs, "newuser quota_overview")
    } catch (e) {
      return { skipped: true, reason: "quota_unavailable", message: cardText(e?.message) || "" }
    }
    if (quota?.isSubscribed === true) {
      save(id, { attempted: true, terminal: true, granted: false, points: 0, reason: "already_subscribed", attempts })
      return { skipped: true, reason: "already_subscribed" }
    }
    if (experiencePkg(quota)) {
      save(id, { attempted: true, terminal: true, granted: false, points: 0, reason: "has_experience", attempts })
      return { skipped: true, reason: "has_experience" }
    }

    save(id, { attempted: true, granted: false, points: 0, reason: "pending", attempts })

    try {
      await withTimeout(api.post(NEWUSER_PATHS.guide, GUIDE_BODY), timeoutMs, "newuser guide")
    } catch { /* best-effort */ }

    let result = null
    let activateError = null
    try {
      result = await withTimeout(api.post(NEWUSER_PATHS.activate), timeoutMs, "newuser activate")
    } catch (e) {
      activateError = e
    }

    if (activateError) {
      const reason = activateError?.signIn === "expired"
        ? "session_expired"
        : (activateError?.code === "upstream_timeout" || activateError?.name === "TimeoutError")
          ? "upstream_timeout"
          : "upstream_error"
      return softFail(reason, activateError?.message, 3600_000)
    }

    const status = text(result?.status)
    const points = num(result?.points)
    if (status === "activated" && points > 0) return grant(points)

    if (status !== "none" && status !== "deviceRejected") {
      const pkg = await recheckQuota()
      if (pkg) return grant(num(pkg.totalPoints) || points)
    }
    return softFail(status || "unknown", result?.failReason)
  }

  async function claimIfEligible(creds) {
    const uid = text(creds?.uid) || text(creds?.bceAccountId)
    if (!uid) return { skipped: true, reason: "no_uid" } // 身份不明不领（防串号），零出站
    if (!text(creds?.cookieHeader)) return { skipped: true, reason: "no_creds" }
    const id = sanitizeUid(uid)
    return lock.run(`newuser:${id}`, () => claimOnce(creds, id))
  }

  return {
    claimIfEligible,
    paths: NEWUSER_PATHS,
    stateFile: (id) => fileOf(sanitizeUid(id)),
  }
}