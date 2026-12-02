// src/routine.mjs —— 单账号每日流水线（用户裁定 2026-12-01，严格按序）
//
//   ① 新号福利 claimIfEligible（每 uid 一辈子 ≤1 次，模块内部有界）
//   ② 双端签到 loginBonus 增量（复用 checkin.mjs 的 createCheckinSides 原语）
//   ③ 任务资格过一遍（只对该号有资格且未完成的做；资格闸在 tasks.classifyTask）
//   ④ 做完任务统一抽奖（draw/status 剩余抽完 —— 已在 runDailyTasks 内）
//   ⑤ 再查抽奖资格补抽（createDrawSweep：任务首轮已抽完则 no-op）
//   ⑥ 全部完成才算该号签到完成（allDone = 签到+任务过一遍+抽奖过一遍 都执行完）
//
// 触发：
//   · 新号导入（index.finishLogin 成功）→ runAccountRoutine(creds, {isLogin:true})，
//     不受日界去重限制（内部模块仍有各自的每日/终身额度，不会重复领奖）；
//   · 每日签到（checkin 钩子）→ createCheckin 委托本模块，isLogin:false。
//
// 不重复跑（坑 34）：
//   · 按 uid 单飞（cacheKeyOf，replayMs:0 不回放）：同账号并发共享同一次流水线；
//   · 北京日界每日一次：当天已 allDone 的结果落盘回放（dumate-routine-<uid>.json），
//     同日 checkin 零出站；未 allDone 不钉死（宿主失败重试语义，内部额度防重复）。
//   · index 注入 deps.routine 共享实例：login 与 checkin 共用同一把锁/同一份日界状态。
//
// 语义：
//   · 单步失败不阻断后续步骤；allDone=false 并在 message 注明「未完成(…)」。
//   · 新号福利是附加 bonus：失败静默（模块既有裁定），steps 里记 ok=false，
//     但不计入 allDone、不进 message（allDone 只考核 签到/任务/抽奖 三遍）。
//   · 无资格跳过不计失败：无 console 凭据 → 任务/补抽跳过且 ok；console 登录失效
//     → 跳过且 ok=false（会话死了，等宿主重试）。
//   · until 只在 allDone 时给（没弄完不给日界承诺，宿主当天还会再问）。
//   · 风控心跳 / 同号互邀保持成功路径 best-effort（不进 allDone）。
//   · 调度由宿主负责（HOOKS 二之二）：本模块不写任何 setInterval/setTimeout 调度。
//
// 契约：deps 由 index 注入 { consoleApiFor, credsOf, deviceId, option, riskProvider,
//   tokenManager, newuser?, invite?, routine? }。可选注入（测试用）：
//   now / stateDir / fetch / tasks（{runDailyTasks} 或函数）/ sweep（补抽函数）。
//
// 返回 runAccountRoutine(creds, {isLogin}) → { steps:[{name,ok,detail}], allDone,
//   message, checkin:{outcome,credit,streak,message,until?,prizes?,signIn?}, cached? }。

import { homedir } from "node:os"
import { join } from "node:path"

import { cacheKeyOf, cardText } from "./usage.mjs"
import { readJson, writeJson } from "./store.mjs"
import { createRefreshLock } from "./refresh-lock.mjs"
import { createCheckinSides } from "./checkin.mjs"
import { createTasks, createDrawSweep, beijingDay, nextBeijingMidnightISO, sanitizeUid } from "./tasks.mjs"
import { createNewUserBenefit } from "./newuser-benefit.mjs"

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 日界状态文件（按 uid 隔离，与 tasks/newuser 同口径）。 */
export function routineStateFile(stateDir, id) {
  return join(stateDir, `dumate-routine-${sanitizeUid(id)}.json`)
}

const STEP_LABELS = { checkin: "签到", tasks: "任务", sweep: "补抽" }

export function createRoutine(deps) {
  if (typeof deps?.consoleApiFor !== "function" || typeof deps?.credsOf !== "function") {
    throw new TypeError("createRoutine: deps 必须提供 consoleApiFor 与 credsOf")
  }
  const now = deps.now ?? Date.now
  const stateDir = deps.stateDir ?? join(homedir(), ".cache", "magpie")
  const lock = createRefreshLock({ replayMs: 0 }) // 坑 34：同账号单飞，不回放成功
  const newuser = deps.newuser ?? createNewUserBenefit(deps)
  const runSides = createCheckinSides(deps)
  const runTasks =
    typeof deps.tasks === "function" ? deps.tasks
      : typeof deps.tasks?.runDailyTasks === "function" ? (creds) => deps.tasks.runDailyTasks(creds)
        : createTasks(deps)
  const sweepDraws = typeof deps.sweep === "function" ? deps.sweep : createDrawSweep(deps)

  async function runPipeline(creds, at) {
    const steps = []
    const push = (name, ok, detail) => { steps.push({ name, ok: !!ok, detail: String(detail ?? "") }) }

    // ① 新号福利（附加 bonus：失败静默，不计入 allDone）
    let nu = null
    try {
      nu = await newuser.claimIfEligible(creds)
    } catch (e) {
      nu = { granted: false, reason: "error", message: cardText(e?.message) }
    }
    const nuOk = nu?.granted !== false
    push("newuser", nuOk, nu?.granted === true ? `新号福利+${num(nu.points)}` : (nu?.reason || ""))

    // ② 双端签到（loginBonus 增量原语）
    let side
    try {
      side = await runSides(creds, at)
    } catch (e) {
      side = { sides: [], outcome: "failed", credit: 0, streak: 0, anyExpired: e?.signIn === "expired", message: cardText(e?.message || "签到失败") }
    }
    const checkinOk = ["claimed", "done", "inactive"].includes(side.outcome)
    push("checkin", checkinOk, side.message)

    // ③④ 任务资格过一遍 + 统一抽奖（runDailyTasks 内：complete 有界 + draw/status 抽完）
    // console 登录失效 → 跳过（会话死了做不了）；无 console 凭据 → 无资格跳过不计失败。
    const consoleSide = side.sides.find((s) => s.side === "console")
    const canConsole = !!consoleSide && consoleSide.outcome !== "expired"
    let ts = null
    if (canConsole) {
      try { ts = await runTasks(creds) } catch { ts = null }
    }
    const tasksOk = canConsole
      ? (ts != null && ts.listFailed !== true && num(ts.failed) === 0)
      : !consoleSide
    push("tasks", tasksOk, ts
      ? `完成${num(ts.completed)}/抽奖${num(ts.draws)}/失败${num(ts.failed)}${ts.listFailed ? "/列表读取失败" : ""}`
      : (consoleSide ? "跳过（登录失效）" : "跳过（无 console 凭据）"))

    // ⑤ 再查抽奖资格补抽（首轮已抽完/当日额度满 → no-op）
    let sw = null
    if (canConsole) {
      try { sw = await sweepDraws(creds) } catch { sw = null }
    }
    const sweepOk = canConsole ? (sw != null && num(sw.failed) === 0) : !consoleSide
    push("sweep", sweepOk, sw
      ? (sw.skipped ? `跳过(${sw.skipped})` : `补抽${num(sw.draws)}/失败${num(sw.failed)}`)
      : (consoleSide ? "跳过（登录失效）" : "跳过（无 console 凭据）"))

    // 风控心跳（黑盒 M2）：成功路径 best-effort，自身有界，失败静默。
    if (["claimed", "done", "inactive"].includes(side.outcome)) {
      try { await deps.riskProvider?.beacon?.("all", creds) } catch { /* 心跳失败静默 */ }
    }

    // 同号互邀（cross_invite 默认关）：成功路径 best-effort，模块内部有界。
    let cross = null
    if (deps.invite && ["claimed", "done", "inactive"].includes(side.outcome) && !side.anyExpired) {
      try { cross = await deps.invite.crossInvite() } catch { cross = null }
    }

    // ⑥ 汇总：allDone = 签到+任务过一遍+抽奖过一遍 都执行完（newuser 是附加 bonus）
    const allDone = steps.every((s) => s.ok || s.name === "newuser")

    const parts = []
    if (ts) {
      if (num(ts.completed) > 0) parts.push(`任务完成${num(ts.completed)}`)
      if (num(ts.rewardPoints) > 0) parts.push(`任务+${num(ts.rewardPoints)}积分`)
    }
    const totalDraws = num(ts?.draws) + num(sw?.draws)
    if (totalDraws > 0) parts.push(`抽奖${totalDraws}`)
    if (ts?.degraded) parts.push("风控上下文缺失已降级")
    for (const n of [...(ts?.notes ?? []), ...(sw?.notes ?? [])]) parts.push(n)
    let message = side.message
    if (parts.length > 0) message += " · " + parts.join(" · ")

    // 非积分奖品提示放 message 前部 + 单独 prizes 字段（cardText 截 200 码点时
    // 「需到官方端领取」指引不能被截掉）。
    const prizes = [...(ts?.prizes ?? []), ...(sw?.prizes ?? [])].filter((p) => typeof p === "string" && p)
    if (prizes.length > 0) message = prizes.join(" · ") + " · " + message

    if (cross && Array.isArray(cross.notes) && cross.notes.length > 0) {
      message += " · " + cross.notes.join(" · ")
    }
    if (nu?.granted === true && num(nu.points) > 0) {
      message += ` · 新号福利+${num(nu.points)}`
    }
    if (!allDone) {
      const missing = steps.filter((s) => !s.ok && s.name !== "newuser").map((s) => STEP_LABELS[s.name] ?? s.name)
      if (missing.length > 0) message += ` · 未完成(${missing.join("、")})`
    }

    const checkin = { outcome: side.outcome, credit: side.credit, streak: side.streak, message: cardText(message) }
    if (prizes.length > 0) checkin.prizes = prizes
    // 都弄完才算签到完成：allDone 才给日界 until；没弄完宿主当天还会再问。
    if (allDone && ["claimed", "done", "inactive"].includes(side.outcome)) {
      checkin.until = nextBeijingMidnightISO(at)
    }
    if (side.anyExpired) checkin.signIn = "expired"

    return { steps, allDone, message: cardText(message), checkin }
  }

  async function runAccountRoutine(creds, { isLogin = false } = {}) {
    return lock.run(cacheKeyOf(creds), async () => {
      const at = now()
      const day = beijingDay(at)
      const id = sanitizeUid(cacheKeyOf(creds).slice("dumate:".length))
      const file = routineStateFile(stateDir, id)

      // 北京日界每日一次：当天已 allDone → 回放结果零出站。
      // login 触发不受日界限（内部模块额度仍防重复）；未 allDone 不钉死（允许重试）。
      const prev = readJson(file, null)
      if (!isLogin && prev?.day === day && prev?.allDone === true && prev?.result) {
        return { ...prev.result, cached: true }
      }

      const result = await runPipeline(creds, at)
      writeJson(file, { version: 1, uid: id, day, allDone: result.allDone, at: new Date(at).toISOString(), result })
      return result
    })
  }

  return { runAccountRoutine, stateFile: (id) => routineStateFile(stateDir, id) }
}