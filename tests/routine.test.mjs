// tests/routine.test.mjs —— 单账号每日流水线（用户裁定 2026-12-01；离线 mock，零真实出站）
//
// 验收面：
//   · 顺序：newuser → 双端签到 → 任务（含首轮抽奖）→ 补抽（再查 draw/status）；
//   · 资格闸：已完成 / 无资格 / 额度未确认 / NotInWindow 跳过不计失败；
//   · login 触发跑一遍（isLogin 不受日界限）；checkin = 整条流水线；
//   · allDone 语义（单步失败不阻断后续；没弄完不给 until）；
//   · 单飞 / 北京日界去重（login 与 checkin 共享实例）；
//   · 补抽：首轮抽完 no-op / 当日额度满 no-op / 首轮失败后补抽成功。
// 全部假凭证（fake-*），stateDir 临时目录，不写真实凭据。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createRoutine, routineStateFile } from "../src/routine.mjs"
import { createCheckin } from "../src/checkin.mjs"
import { createTasks, classifyTask, PATHS, LIMITS } from "../src/tasks.mjs"
import { NEWUSER_PATHS } from "../src/newuser-benefit.mjs"

const INFO = "/api/dumate/points/loginBonusInfo"
const BONUS = "/api/dumate/points/loginBonus"
const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z") // 北京 2026-12-01 10:00
const TODAY = "2026-12-01"
const NEXT_DAY_NOW = Date.parse("2026-12-01T16:30:00Z") // 北京 2026-12-02 00:30

const CREDS = {
  cookieHeader: "bce-sessionid=fake-session; BDUSS=fake-bduss",
  csrftoken: "fake-csrf",
  bceAccountId: "acct-test",
  displayName: "测试账号",
  uid: "uid-routine-1",
  cookies: [
    { name: "bce-sessionid", value: "fake-session", domain: ".bce.baidu.com" },
    { name: "BDUSS", value: "fake-bduss", domain: ".baidu.com" },
  ],
  source: "desktop",
}
const CONSOLE_ONLY = { ...CREDS, cookies: CREDS.cookies.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" }
const ON = { auto_tasks: true, auto_draw: true }
const OFF = { auto_tasks: false, auto_draw: false }
const ELIGIBLE_QUOTA = { isSubscribed: false, subscription: [] }

function info(over = {}) {
  return { totalTimes: 1, totalPoints: "0", hasIssued: false, signInDays: [], ...over }
}
function jsonRes(result, status = 200) {
  return new Response(JSON.stringify({ code: 0, success: true, message: "", result }), {
    status, headers: { "content-type": "application/json" },
  })
}
function task(over = {}) {
  return {
    task_id: 11, task_type: "PC_PUSH", display_terminal: ["pc"], query: "", files: null,
    repeat_count: 1, completed_count: 0, ...over,
  }
}

/** mock deps：console info/bonus 脚本 + api 路由 + fetch 路由（web/draw/网关）。 */
function makeDeps({
  infoScript = [], bonusScript = [], apiRoutes = {}, fetchRoutes = {},
  options = ON, calls = [], creds = CONSOLE_ONLY, stateDir, now = () => FIXED_NOW,
} = {}) {
  const api = {
    get: async (path, query) => {
      calls.push({ kind: "api", method: "GET", path, query })
      if (path === INFO && infoScript.length > 0) {
        const v = infoScript.shift()
        if (v instanceof Error) throw v
        return typeof v === "function" ? v() : v
      }
      const r = apiRoutes[`GET ${path}`]
      if (r === undefined) throw Object.assign(new Error(`未 mock 的 GET ${path}`), { status: 404 })
      if (r instanceof Error) throw r
      return typeof r === "function" ? r(query) : r
    },
    post: async (path, body) => {
      calls.push({ kind: "api", method: "POST", path, body })
      if (path === BONUS && bonusScript.length > 0) {
        const v = bonusScript.shift()
        if (v instanceof Error) throw v
        return typeof v === "function" ? v() : v
      }
      const r = apiRoutes[`POST ${path}`]
      if (r === undefined) throw Object.assign(new Error(`未 mock 的 POST ${path}`), { status: 404 })
      if (r instanceof Error) throw r
      return typeof r === "function" ? r(body) : r
    },
  }
  return {
    calls,
    consoleApiFor: () => api,
    credsOf: () => creds,
    deviceId: "1|windows.testdevice",
    option: (k) => options[k],
    riskProvider: {
      getForSubmit: async () => ({ app: "universe", jt: "fake", z: "fake", oz: "fake", ver: "1.0.100", ua: "fake", c: "fake" }),
      beacon: async () => {},
    },
    tokenManager: { getBearer: async () => "fake-bearer" },
    fetch: async (url, init = {}) => {
      const u = new URL(url)
      calls.push({ kind: "fetch", method: init.method ?? "GET", host: u.host, path: u.pathname, headers: init.headers ?? {} })
      const r = fetchRoutes[`${init.method ?? "GET"} ${u.host}${u.pathname}`]
      if (r === undefined) throw new Error(`网络不可达 ${u.host}${u.pathname}`)
      if (r instanceof Error) throw r
      return typeof r === "function" ? r(init) : r
    },
    stateDir: stateDir ?? mkdtempSync(join(tmpdir(), "dumate-routine-test-")),
    now,
  }
}

const DRAW_FETCH = "POST console.bce.baidu.com/api/dumate/activity/growth-plan/draw"
const getAuth = async () => ({ type: "cookie" })
const sig = (c) => `${c.method} ${c.kind === "api" ? c.path : `${c.host}${c.path}`}`
const countPath = (calls, path) => calls.filter((c) => c.path === path).length

/** 全链路 mock：新号可领 + console 签到 +300 + 1 个行为任务 + 1 次抽奖（抽完 remaining=0）。 */
function fullDeps(extra = {}) {
  let drawn = 0
  const deps = makeDeps({
    infoScript: [info({ totalPoints: "0", totalTimes: 0 }), info({ totalPoints: "300", totalTimes: 1, hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    apiRoutes: {
      [`GET ${NEWUSER_PATHS.quota}`]: ELIGIBLE_QUOTA,
      [`POST ${NEWUSER_PATHS.guide}`]: {},
      [`POST ${NEWUSER_PATHS.activate}`]: { status: "activated", points: 5000 },
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task()] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
      [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: drawn > 0 ? 0 : 1 }),
    },
    fetchRoutes: {
      [DRAW_FETCH]: () => {
        drawn++
        return jsonRes({ draw_record_id: "dr_x", remaining_draws: 0, prize_name: "300积分", prize_type: "POINTS" })
      },
    },
    ...extra,
  })
  return deps
}

// ── 顺序断言：newuser → 签到 → 任务 → 抽奖 → 补抽 ─────────────────────

test("流水线顺序：福利→签到→任务列表→complete→draw/status→draw→补抽再查 status", async () => {
  const deps = fullDeps()
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  const seq = deps.calls.map(sig)
  const idx = (s) => seq.indexOf(s)
  const ordered = [
    `GET ${NEWUSER_PATHS.quota}`,
    `POST ${NEWUSER_PATHS.guide}`,
    `POST ${NEWUSER_PATHS.activate}`,
    `GET ${INFO}`,
    `POST ${BONUS}`,
    `POST ${PATHS.tasks}`,
    `POST ${PATHS.complete}`,
    `GET ${PATHS.drawStatus}`,
    DRAW_FETCH,
  ]
  for (let i = 1; i < ordered.length; i++) {
    assert.ok(idx(ordered[i - 1]) >= 0 && idx(ordered[i]) > idx(ordered[i - 1]), `${ordered[i - 1]} 必须先于 ${ordered[i]}`)
  }
  // 补抽：任务首轮抽完后**再查一次** draw/status（remaining=0 → 不重复抽）
  assert.equal(countPath(deps.calls, PATHS.drawStatus), 2, "首轮 + 补抽各查一次 draw/status")
  assert.equal(deps.calls.filter((c) => sig(c) === DRAW_FETCH).length, 1, "抽完不得重复抽")
  assert.deepEqual(r.steps.map((s) => s.name), ["newuser", "checkin", "tasks", "sweep"])
  assert.equal(r.allDone, true)
  assert.equal(r.checkin.outcome, "claimed")
  assert.equal(r.checkin.credit, 300)
  assert.equal(r.checkin.until, "2026-12-01T16:00:00.000Z")
  assert.match(r.message, /签到\+300/)
  assert.match(r.message, /任务完成1/)
  assert.match(r.message, /抽奖1/)
  assert.match(r.message, /新号福利\+5000/)
})

test("deps 契约：newuser.claimIfEligible / tasks.runDailyTasks / sweep 按序调用", async () => {
  const order = []
  const deps = makeDeps({
    options: OFF,
    apiRoutes: {
      [`GET ${INFO}`]: () => { order.push("checkin"); return info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }) },
      [`POST ${BONUS}`]: true,
    },
  })
  deps.newuser = { claimIfEligible: async () => { order.push("newuser"); return { skipped: true, reason: "already_attempted" } } }
  deps.tasks = { runDailyTasks: async () => { order.push("tasks"); return { completed: 0, draws: 0, failed: 0, notes: [], prizes: [] } } }
  deps.sweep = async () => { order.push("sweep"); return { draws: 0, failed: 0, notes: [], prizes: [], skipped: "" } }
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  const first = (n) => order.indexOf(n)
  assert.ok(first("newuser") < first("checkin") && first("checkin") < first("tasks") && first("tasks") < first("sweep"), `实际顺序 ${order}`)
  assert.equal(r.allDone, true)
})

// ── 资格闸 ────────────────────────────────────────────────────────────

test("classifyTask 资格闸：额度未确认（repeat 缺失/0）不猜；never 判定不受影响", () => {
  assert.equal(classifyTask(task({ repeat_count: 0 })), "unknown")
  const { repeat_count, ...noRepeat } = task()
  assert.equal(classifyTask(noRepeat), "unknown")
  assert.equal(classifyTask(task({ completed_count: 1, repeat_count: 1 })), "done")
  assert.equal(classifyTask(task({ completed_count: 0, repeat_count: 2 })), "report")
  assert.equal(classifyTask({ task_type: "INVITATION" }), "never", "无 repeat 的 NEVER 类型仍 never")
  assert.equal(classifyTask(task({ task_type: "QUERY_INPUT", query: "q", repeat_count: 0 })), "unknown")
})

test("资格闸端到端：已完成/无资格/额度未确认 全跳过，零 complete、不计失败", async () => {
  const deps = makeDeps({
    infoScript: [info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [
        task({ task_id: 1, completed_count: 1, repeat_count: 1 }),          // 已完成
        task({ task_id: 2, task_type: "DUAL_LOGIN" }),                       // 永远跳过
        task({ task_id: 3, task_type: "SOMETHING_NEW" }),                    // 未知不猜
        task({ task_id: 4, display_terminal: ["android"] }),                 // 非 PC
        task({ task_id: 5, repeat_count: 0 }),                               // 额度未确认
      ] }] },
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 0 },
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(countPath(deps.calls, PATHS.complete), 0, "无资格任务绝不上报")
  const tasksStep = r.steps.find((s) => s.name === "tasks")
  assert.equal(tasksStep.ok, true, "跳过不计失败")
  assert.match(tasksStep.detail, /失败0/)
  assert.equal(r.allDone, true)
})

test("NotInWindow：跳过不重试不计失败不耗额度，流水线仍 allDone", async () => {
  const err = Object.assign(new Error("GrowthPlanTask/NotInCurrentWindow"), { bizCode: 1000, status: 502 })
  const deps = makeDeps({
    infoScript: [info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task({ task_id: 11 }), task({ task_id: 12, task_type: "USE_SKILL" })] }] },
      [`POST ${PATHS.complete}`]: (body) => {
        if (body.task_id === 11) throw err
        return { reward_count: 0, reward_points: 10 }
      },
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 0 },
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r.steps.find((s) => s.name === "tasks").ok, true)
  assert.equal(r.allDone, true)
  assert.match(r.message, /任务完成1/)
})

// ── 补抽（第⑤步）─────────────────────────────────────────────────────

test("补抽：首轮抽奖瞬时失败后，再查 status 补抽成功；allDone=false 注明任务失败", async () => {
  let attempts = 0
  const deps = makeDeps({
    infoScript: [info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [] },
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 2 },
    },
    fetchRoutes: {
      [DRAW_FETCH]: () => {
        attempts++
        if (attempts === 1) throw new Error("瞬时网络抖动")
        return jsonRes({ draw_record_id: "dr_ok", remaining_draws: 0, prize_name: "300积分", prize_type: "POINTS" })
      },
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(attempts, 2, "首轮失败 1 次 + 补抽成功 1 次")
  assert.equal(countPath(deps.calls, PATHS.drawStatus), 2, "补抽必须再查资格")
  assert.equal(r.steps.find((s) => s.name === "tasks").ok, false)
  assert.equal(r.steps.find((s) => s.name === "sweep").ok, true)
  assert.equal(r.allDone, false, "单步失败 → allDone=false")
  assert.match(r.message, /未完成\(任务\)/)
  assert.match(r.message, /抽奖1/, "补抽计入总抽奖数")
  assert.equal(r.checkin.outcome, "claimed", "签到本身成立不受任务失败影响")
  assert.equal(r.checkin.until, undefined, "没弄完不给日界 until")
})

test("补抽 no-op：当日抽奖额度已满（state.draws>=3）零出站", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dumate-routine-cap-"))
  writeFileSync(join(stateDir, "dumate-tasks-uid-routine-1.json"), JSON.stringify({
    day: TODAY, completes: 0, queries: 0, draws: LIMITS.maxDraws, done: [], failed: 0,
  }))
  const deps = makeDeps({
    stateDir,
    options: { auto_tasks: false, auto_draw: true },
    infoScript: [info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(countPath(deps.calls, PATHS.drawStatus), 0, "额度满不再查 status")
  assert.equal(deps.calls.filter((c) => sig(c) === DRAW_FETCH).length, 0)
  assert.match(r.steps.find((s) => s.name === "sweep").detail, /daily_limit/)
  assert.equal(r.allDone, true)
})

// ── login 触发 / checkin = 全流水线 / 日界去重 ─────────────────────────

test("login 触发跑一遍：isLogin 不受日界去重限制；同日 checkin 回放零出站", async () => {
  const deps = fullDeps()
  const routine = createRoutine(deps)
  deps.routine = routine
  const checkin = createCheckin(deps)

  const loginRun = await routine.runAccountRoutine(CONSOLE_ONLY, { isLogin: true })
  assert.equal(loginRun.allDone, true)
  assert.equal(loginRun.cached, undefined)
  const callsAfterLogin = deps.calls.length
  assert.ok(countPath(deps.calls, BONUS) >= 1, "login 触发必须真跑签到")

  // 同日 checkin：日界去重 → 回放结果，零新增出站
  const out = await checkin(getAuth, "dumate")
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 300)
  assert.equal(deps.calls.length, callsAfterLogin, "同日同账号 checkin 不得重复跑")

  // 再登录（isLogin）：不受日界限，仍跑一遍（内部额度防重复：签到幂等增量 0）
  const again = await routine.runAccountRoutine(CONSOLE_ONLY, { isLogin: true })
  assert.equal(again.cached, undefined)
  assert.ok(deps.calls.length > callsAfterLogin)
})

test("checkin = 整条流水线：outcome/message 汇总福利+签到+任务+抽奖", async () => {
  const deps = fullDeps()
  const out = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 300)
  assert.match(out.message, /新号福利\+5000/)
  assert.match(out.message, /任务完成1/)
  assert.match(out.message, /抽奖1/)
  assert.ok(countPath(deps.calls, NEWUSER_PATHS.quota) >= 1)
  assert.ok(countPath(deps.calls, PATHS.tasks) >= 1)
  assert.ok(countPath(deps.calls, PATHS.drawStatus) >= 2)
})

test("北京日界去重：同日 allDone 回放；换日重跑；未 allDone 不钉死可重试", async () => {
  let nowMs = FIXED_NOW
  const deps = fullDeps({ now: () => nowMs })
  const routine = createRoutine(deps)

  const r1 = await routine.runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r1.allDone, true)
  const n1 = deps.calls.length
  const r2 = await routine.runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r2.cached, true)
  assert.equal(deps.calls.length, n1, "同日回放零出站")
  assert.equal(r2.checkin.outcome, "claimed")

  nowMs = NEXT_DAY_NOW
  const r3 = await routine.runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r3.cached, undefined)
  assert.ok(deps.calls.length > n1, "换日必须重跑")

  // 未 allDone 不钉死：任务列表失败 → 同日再调仍真跑（宿主失败重试语义）
  const dir2 = mkdtempSync(join(tmpdir(), "dumate-routine-retry-"))
  const deps2 = makeDeps({
    stateDir: dir2,
    infoScript: [info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true, true],
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: Object.assign(new Error("上游 503"), { status: 503 }),
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 0 },
    },
  })
  const routine2 = createRoutine(deps2)
  const f1 = await routine2.runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(f1.allDone, false)
  assert.equal(f1.steps.find((s) => s.name === "tasks").ok, false)
  const f2 = await routine2.runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(f2.cached, undefined, "未完成不得回放")
  assert.equal(countPath(deps2.calls, PATHS.tasks), 2, "同日重试真跑")
})

test("日界状态文件按 uid 隔离（dumate-routine-<uid>.json，只存派生事实）", async () => {
  const deps = fullDeps()
  const routine = createRoutine(deps)
  await routine.runAccountRoutine(CONSOLE_ONLY, {})
  const file = routineStateFile(deps.stateDir, "uid-routine-1")
  const { readFileSync } = await import("node:fs")
  const st = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(st.day, TODAY)
  assert.equal(st.allDone, true)
  assert.ok(st.result.checkin.outcome === "claimed")
  assert.ok(!JSON.stringify(st).includes("fake-session"), "状态文件绝不存凭据")
})

// ── 单飞（坑 34）──────────────────────────────────────────────────────

test("同 uid 并发单飞：两次流水线共享一次签到 POST；不同 uid 不串", async () => {
  let posts = 0
  const deps = makeDeps({
    options: OFF,
    apiRoutes: {
      [`GET ${INFO}`]: () => info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] }),
      [`POST ${BONUS}`]: async () => { posts++; await new Promise((r) => setTimeout(r, 20)); return true },
    },
  })
  const routine = createRoutine(deps)
  const [a, b] = await Promise.all([
    routine.runAccountRoutine(CONSOLE_ONLY, {}),
    routine.runAccountRoutine(CONSOLE_ONLY, {}),
  ])
  assert.equal(posts, 1)
  assert.equal(a.allDone, b.allDone)
  assert.equal(a.checkin.outcome, "claimed")

  const other = { ...CONSOLE_ONLY, uid: "uid-routine-2", cookieHeader: "bce-sessionid=fake-session-2" }
  await routine.runAccountRoutine(other, {})
  assert.equal(posts, 2, "不同 uid 各自跑")
})

// ── allDone 语义 / 单步失败不阻断 ─────────────────────────────────────

test("单步失败不阻断：任务列表失败后补抽仍执行；签到 outcome 不受影响", async () => {
  let drawn = 0
  const deps = makeDeps({
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: Object.assign(new Error("上游 503"), { status: 503 }),
      [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: drawn > 0 ? 0 : 1 }),
    },
    fetchRoutes: {
      [DRAW_FETCH]: () => {
        drawn++
        return jsonRes({ draw_record_id: "dr_x", remaining_draws: 0, prize_name: "300积分", prize_type: "POINTS" })
      },
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r.steps.find((s) => s.name === "tasks").ok, false)
  assert.equal(r.steps.find((s) => s.name === "sweep").ok, true, "任务失败不阻断补抽")
  assert.equal(drawn, 1)
  assert.equal(r.allDone, false)
  assert.match(r.message, /未完成\(任务\)/)
  assert.equal(r.checkin.outcome, "claimed")
  assert.equal(r.checkin.credit, 300)
})

test("新号福利失败静默：steps 记 ok=false，但不计入 allDone、不进 message", async () => {
  const deps = fullDeps({
    apiRoutes: {
      [`GET ${NEWUSER_PATHS.quota}`]: ELIGIBLE_QUOTA,
      [`POST ${NEWUSER_PATHS.guide}`]: {},
      [`POST ${NEWUSER_PATHS.activate}`]: { status: "none" },
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task()] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 0 },
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r.steps[0].name, "newuser")
  assert.equal(r.steps[0].ok, false)
  assert.equal(r.allDone, true, "福利是附加 bonus，不考核进 allDone")
  assert.ok(!r.message.includes("新号福利"), "失败/跳过不提示")
  assert.equal(r.checkin.outcome, "claimed")
  assert.ok(r.checkin.until, "其余三遍完成 → 给日界 until")
})

test("console 登录失效：任务/补抽跳过且 ok=false，签到 failed + signIn expired", async () => {
  const deps = makeDeps({
    infoScript: [Object.assign(new Error("登录凭证已过期"), { status: 401, signIn: "expired" })],
    apiRoutes: { [`POST ${PATHS.tasks}`]: { groups: [] } },
  })
  const r = await createRoutine(deps).runAccountRoutine(CONSOLE_ONLY, {})
  assert.equal(r.checkin.outcome, "failed")
  assert.equal(r.checkin.signIn, "expired")
  assert.equal(r.allDone, false)
  assert.equal(countPath(deps.calls, PATHS.tasks), 0, "失效跳过任务环节")
  assert.equal(countPath(deps.calls, PATHS.drawStatus), 0)
  assert.equal(r.steps.find((s) => s.name === "tasks").ok, false)
})

test("无 console 凭据（web-only）：任务/补抽无资格跳过不计失败，签到照常", async () => {
  const webOnly = { ...CREDS, cookies: CREDS.cookies.filter((c) => c.name === "BDUSS"), cookieHeader: "BDUSS=fake-bduss" }
  const deps = makeDeps({
    creds: webOnly,
    options: OFF,
    fetchRoutes: {
      "GET dumate.baidu.com/api/dumate/points/loginBonusInfo": () => jsonRes(info({ totalPoints: "200", hasIssued: true, signInDays: [TODAY] })),
      "POST dumate.baidu.com/api/dumate/points/loginBonus": () => jsonRes(true),
    },
  })
  const r = await createRoutine(deps).runAccountRoutine(webOnly, {})
  assert.equal(r.checkin.outcome, "claimed")
  assert.equal(r.checkin.credit, 0) // before/after 同值，增量 0 但今日已确认
  assert.equal(r.steps.find((s) => s.name === "tasks").ok, true, "无资格跳过不计失败")
  assert.equal(r.steps.find((s) => s.name === "sweep").ok, true)
  assert.equal(r.allDone, true)
})

// ── 与 createTasks 直调的回归（抽取 drawLoop 后行为不变）──────────────

test("createTasks 直调回归：首轮抽奖仍抽完 remaining（drawLoop 抽取不改语义）", async () => {
  let remaining = 2
  const deps = makeDeps({
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: remaining }) },
    fetchRoutes: {
      [DRAW_FETCH]: (init) => {
        remaining--
        const body = JSON.parse(init.body)
        assert.equal(init.headers["X-Bce-Request-Id"], body["x-bce-request-id"])
        return jsonRes({ draw_record_id: "dr_x", remaining_draws: remaining, prize_name: "300积分", prize_type: "POINTS" })
      },
    },
  })
  const s = await createTasks(deps)(CONSOLE_ONLY)
  assert.equal(s.draws, 2)
  assert.equal(s.failed, 0)
})