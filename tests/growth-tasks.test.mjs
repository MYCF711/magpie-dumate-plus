// tests/growth-tasks.test.mjs —— growth-plan 自动任务（离线 mock，零真实出站）
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createTasks, classifyTask, beijingDay, nextBeijingMidnightISO,
  cookieHeaderFor, isNotInWindow, PATHS, LIMITS,
} from "../src/tasks.mjs"
import * as context from "../src/context.mjs"

const CREDS = {
  cookieHeader: "bce-sessionid=fake-session; BDUSS=fake-bduss",
  csrftoken: "fake-csrf",
  bceAccountId: "acct-test",
  displayName: "测试账号",
  uid: "uid-test-1",
  cookies: [
    { name: "bce-sessionid", value: "fake-session", domain: ".bce.baidu.com" },
    { name: "BDUSS", value: "fake-bduss", domain: ".baidu.com" },
  ],
  source: "desktop",
}
const RISK = { app: "universe", js_env: "h5", jt: "fake-jt", z: "fake-z", oz: "fake-oz", ver: "1.0.100", ua: "fake-ua", c: "fake-c" }
const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z") // 北京 2026-12-01 10:00

function task(over = {}) {
  return {
    task_id: 11, task_type: "PC_PUSH", title: "打开桌面端Push提醒",
    display_terminal: ["pc"], query: "", files: null,
    reward_count: 1, reward_points: 0, repeat_count: 1, completed_count: 0,
    ...over,
  }
}

function jsonRes(result, status = 200) {
  return new Response(JSON.stringify({ code: 0, success: true, message: "", result }), {
    status, headers: { "content-type": "application/json" },
  })
}

/** 通用 mock deps：api 路由 + fetch 路由 + 调用记录。 */
function makeDeps({ apiRoutes = {}, fetchRoutes = {}, options = {}, riskError = null, stateDir, now = () => FIXED_NOW, calls = [], freeTaskModel } = {}) {
  const api = {
    get: async (path, query) => {
      calls.push({ kind: "api", method: "GET", path, query })
      const r = apiRoutes[`GET ${path}`]
      if (r === undefined) throw Object.assign(new Error(`未 mock 的 GET ${path}`), { status: 404, code: "upstream_error" })
      return typeof r === "function" ? r(query) : r
    },
    post: async (path, body) => {
      calls.push({ kind: "api", method: "POST", path, body })
      const r = apiRoutes[`POST ${path}`]
      if (r === undefined) throw Object.assign(new Error(`未 mock 的 POST ${path}`), { status: 404, code: "upstream_error" })
      if (r instanceof Error) throw r
      return typeof r === "function" ? r(body) : r
    },
  }
  return {
    calls,
    consoleApiFor: () => api,
    credsOf: () => CREDS,
    deviceId: "1|windows.testdevice",
    option: (k) => options[k],
    riskProvider: { getForSubmit: async () => { if (riskError) throw riskError; return RISK } },
    tokenManager: { getBearer: async () => "fake-bearer" },
    fetch: async (url, init = {}) => {
      calls.push({ kind: "fetch", method: init.method ?? "GET", url, headers: init.headers ?? {}, body: init.body })
      const u = new URL(url)
      const r = fetchRoutes[`${init.method ?? "GET"} ${u.host}${u.pathname}`]
      if (r === undefined) throw new Error(`未 mock 的 fetch ${url}`)
      return typeof r === "function" ? r(init) : r
    },
    stateDir: stateDir ?? mkdtempSync(join(tmpdir(), "dumate-tasks-test-")),
    now,
    freeTaskModel,
  }
}

const ON = { auto_tasks: true, auto_draw: true }

// ── 纯函数 ────────────────────────────────────────────────────────────

test("classifyTask：done/query/report/never/terminal/unknown", () => {
  assert.equal(classifyTask(task({ completed_count: 1, repeat_count: 1 })), "done")
  assert.equal(classifyTask(task({ task_type: "QUERY_INPUT", query: "q" })), "query")
  assert.equal(classifyTask(task({ task_type: "USE_SKILL" })), "report")
  assert.equal(classifyTask(task({ task_type: "DUAL_LOGIN" })), "never")
  assert.equal(classifyTask(task({ task_type: "INVITATION" })), "never")
  assert.equal(classifyTask(task({ task_type: "PRO_AUTO_RENEW" })), "never")
  assert.equal(classifyTask(task({ display_terminal: ["android", "ios"] })), "terminal")
  assert.equal(classifyTask(task({ task_type: "SOMETHING_NEW" })), "unknown")
  assert.equal(classifyTask(null), "unknown")
})

test("北京日界：UTC+8 固定偏移，16:00Z 换日", () => {
  assert.equal(beijingDay(Date.parse("2026-12-01T15:59:59Z")), "2026-12-01")
  assert.equal(beijingDay(Date.parse("2026-12-01T16:00:00Z")), "2026-12-02")
  assert.equal(nextBeijingMidnightISO(Date.parse("2026-12-01T16:00:00Z")), "2026-12-02T16:00:00.000Z")
  assert.equal(nextBeijingMidnightISO(Date.parse("2026-12-01T02:00:00Z")), "2026-12-01T16:00:00.000Z")
})

test("cookieHeaderFor：域过滤 + 引号规则（DuMate utils/cookie.js 复刻）", () => {
  const cookies = [
    { name: "BDUSS", value: "abc", domain: ".baidu.com" },
    { name: "bce-sessionid", value: "s", domain: ".bce.baidu.com" },
    { name: "quoted", value: '"has space"', domain: "dumate.baidu.com" },
    { name: "plain", value: "v", domain: "" },
  ]
  const h = cookieHeaderFor(cookies, "dumate.baidu.com")
  assert.ok(h.includes("BDUSS=abc"))
  assert.ok(!h.includes("bce-sessionid"))
  assert.ok(h.includes('quoted="has space"'))
  assert.ok(h.includes("plain=v"))
  assert.equal(cookieHeaderFor(null, "x"), "")
})

test("isNotInWindow：code 1000 + NotInCurrentWindow", () => {
  assert.equal(isNotInWindow({ bizCode: 1000, message: "GrowthPlanTask/NotInCurrentWindow" }), true)
  assert.equal(isNotInWindow({ message: "GrowthPlanTask/NotInCurrentWindow" }), true)
  assert.equal(isNotInWindow({ bizCode: 10001, message: "登录凭证已过期" }), false)
})

// ── 完成上报 ──────────────────────────────────────────────────────────

test("任务列表解析 + 行为类上报：DUAL_LOGIN/邀请/已完成/未知全跳过", async () => {
  const deps = makeDeps({
    options: ON,
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [
        { group_code: "daily", tasks: [
          task({ task_id: 9, task_type: "DUAL_LOGIN" }),
          task({ task_id: 1, task_type: "INVITATION", repeat_count: 20 }),
          task({ task_id: 11, task_type: "PC_PUSH" }),
          task({ task_id: 6, task_type: "USE_SKILL", completed_count: 1 }),
          task({ task_id: 7, task_type: "QUERY_INPUT", query: "q" }),
          task({ task_id: 99, task_type: "SOMETHING_NEW" }),
        ] },
      ] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
      [`GET ${PATHS.drawStatus}`]: { remaining_draws: 0 },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.completed, 1)
  assert.equal(s.rewardDraws, 1)
  const completes = deps.calls.filter((c) => c.kind === "api" && c.path === PATHS.complete)
  assert.equal(completes.length, 1)
  assert.equal(completes[0].body.task_id, 11)
  assert.equal(completes[0].body.source, "pc")
  assert.deepEqual(completes[0].body.riskContext, RISK)
  const listCall = deps.calls.find((c) => c.kind === "api" && c.path === PATHS.tasks)
  assert.equal(listCall.body.device, "pc")
  assert.deepEqual(listCall.body.riskContext, RISK)
})

test("complete 有界：当日上限 10 次，超限 no-op；状态预置同样生效", async () => {
  const many = Array.from({ length: 12 }, (_, i) => task({ task_id: 100 + i, task_type: "USE_SKILL" }))
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: many }] },
      [`POST ${PATHS.complete}`]: { reward_count: 0, reward_points: 10 },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.completed, LIMITS.maxComplete)
  assert.equal(deps.calls.filter((c) => c.kind === "api" && c.path === PATHS.complete).length, 10)
  assert.equal(s.rewardPoints, 100)

  // 预置状态：今天已用满 10 次 → 一次都不发
  const dir = mkdtempSync(join(tmpdir(), "dumate-tasks-cap-"))
  const { writeFileSync } = await import("node:fs")
  writeFileSync(join(dir, "dumate-tasks-uid-test-1.json"), JSON.stringify({
    day: "2026-12-01", completes: 10, queries: 0, draws: 0, done: [], failed: 0,
  }))
  const deps2 = makeDeps({
    options: { auto_tasks: true, auto_draw: false }, stateDir: dir,
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task()] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 0, reward_points: 0 },
    },
  })
  const s2 = await createTasks(deps2)(CREDS)
  assert.equal(s2.completed, 0)
  assert.equal(deps2.calls.filter((c) => c.kind === "api" && c.path === PATHS.complete).length, 0)
})

test("NotInCurrentWindow：跳过不重试、不计失败、不消耗当日额度", async () => {
  const err = Object.assign(new Error("GrowthPlanTask/NotInCurrentWindow"), { bizCode: 1000, status: 502, code: "upstream_error" })
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task({ task_id: 11 }), task({ task_id: 12, task_type: "USE_SKILL" })] }] },
      [`POST ${PATHS.complete}`]: (body) => {
        if (body.task_id === 11) throw err
        return { reward_count: 1, reward_points: 0 }
      },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.completed, 1)
  assert.equal(s.failed, 0)
  assert.equal(s.skipped >= 1, true)
  const state = JSON.parse(readFileSync(join(deps.stateDir, "dumate-tasks-uid-test-1.json"), "utf8"))
  assert.equal(state.completes, 1) // 11 号不消耗额度，只有 12 号计 1
  assert.deepEqual(state.done, [12])
})

// ── 任务代答（随 auto_tasks 常开，无独立开关）──────────────────────────

test("自动任务关闭时：QUERY_INPUT 零网关出站、零 complete", async () => {
  const deps = makeDeps({
    options: { auto_tasks: false, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [
        task({ task_id: 7, task_type: "QUERY_INPUT", query: "帮我做一份演示文稿" }),
      ] }] },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.completed, 0)
  assert.equal(s.queried, 0)
  assert.equal(deps.calls.filter((c) => c.kind === "fetch").length, 0, "不得有任何网关出站")
  assert.equal(deps.calls.filter((c) => c.kind === "api" && c.path === PATHS.complete).length, 0)
})

test("自动任务开启即代答：网关提问（Bearer/Scene/model/max_tokens）后 complete；带附件也照做（服务端不校验）", async () => {
  const qs = Array.from({ length: 5 }, (_, i) => task({ task_id: 200 + i, task_type: "QUERY_INPUT", query: `问题${i}` }))
  qs.push(task({ task_id: 300, task_type: "QUERY_INPUT", query: "带附件", files: [{ name: "a.xlsx", url: "https://example.com/a.xlsx" }] }))
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: qs }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 1000 },
    },
    fetchRoutes: {
      "POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions": () =>
        new Response("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n", {
          status: 200, headers: { "content-type": "text/event-stream" },
        }),
    },
  })
  const s = await createTasks(deps)(CREDS)
  // 用例提供 6 条可代答 QUERY_INPUT（含 1 条带附件），maxQueries=10 → 全部代答
  assert.equal(s.queried, 6)
  assert.equal(s.completed, 6)
  assert.equal(s.rewardPoints, 6000)
  const chats = deps.calls.filter((c) => c.kind === "fetch")
  assert.equal(chats.length, 6)
  const h = chats[0].headers
  assert.equal(h.Authorization, "Bearer fake-bearer")
  assert.equal(h["X-Dumate-Ask-Scene"], "task")
  const body = JSON.parse(chats[0].body)
  assert.equal(body.model, "deepseek-v41-flash")
  assert.equal(body.max_tokens, 1024)
  // 顺序按回报优先级排序（同回报时 task_id 降序），故按集合断言提问内容
  assert.deepEqual(
    chats.map((c) => JSON.parse(c.body).messages[0].content).sort(),
    ["带附件", "问题0", "问题1", "问题2", "问题3", "问题4"],
  )
  // 带附件的 300 号照做：既提问也上报（实测服务端不校验附件）
  assert.ok(deps.calls.some((c) => c.kind === "api" && c.path === PATHS.complete && c.body.task_id === 300), "带附件任务也要 complete")
  assert.equal(LIMITS.maxQueries, 10)
})

// ── 代答积分经济（docs/econ.md）─────────────────────────────────────────

/** 单条 QUERY_INPUT 的 mock deps：网关回 [DONE]，complete 发 1000 积分。 */
function queryDeps(extra = {}) {
  return makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task({ task_id: 7, task_type: "QUERY_INPUT", query: "q" })] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 1000 },
    },
    fetchRoutes: {
      "POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions": () =>
        new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
    ...extra,
  })
}

test("代答默认常量：FREE_TASK_MODEL=deepseek-v41-flash、FREE_TASK_MAX_TOKENS=1024（低价档，非 text.L0）", () => {
  assert.equal(context.FREE_TASK_MODEL, "deepseek-v41-flash")
  assert.equal(context.FREE_TASK_MAX_TOKENS, 1024)
  assert.equal(context.ctx.FREE_TASK_MODEL, context.FREE_TASK_MODEL)
  assert.equal(context.ctx.FREE_TASK_MAX_TOKENS, context.FREE_TASK_MAX_TOKENS)
})

test("代答模型可注入：deps.freeTaskModel 覆盖默认（probe-free 免费档接线口）", async () => {
  const deps = queryDeps({ freeTaskModel: "glm-53-flash" })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.queried, 1)
  assert.equal(s.completed, 1)
  const chats = deps.calls.filter((c) => c.kind === "fetch")
  assert.equal(chats.length, 1)
  assert.equal(JSON.parse(chats[0].body).model, "glm-53-flash")
})

test("非法注入回退默认：空串/空白/非字符串一律用 deepseek-v41-flash，不炸不猜", async () => {
  for (const bad of ["", "   ", 42, null, {}, []]) {
    const deps = queryDeps({ freeTaskModel: bad })
    const s = await createTasks(deps)(CREDS)
    assert.equal(s.queried, 1, `注入 ${JSON.stringify(bad)} 仍应完成代答`)
    const chats = deps.calls.filter((c) => c.kind === "fetch")
    assert.equal(JSON.parse(chats[0].body).model, "deepseek-v41-flash", `注入 ${JSON.stringify(bad)} 应回退默认`)
  }
})

test("max_tokens 钳制：每条代答请求都是 1024（≤1024，绝不是 4096）", async () => {
  const qs = Array.from({ length: 3 }, (_, i) => task({ task_id: 400 + i, task_type: "QUERY_INPUT", query: `短答${i}` }))
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: qs }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 1000 },
    },
    fetchRoutes: {
      "POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions": () =>
        new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.queried, 3)
  const chats = deps.calls.filter((c) => c.kind === "fetch")
  assert.equal(chats.length, 3)
  for (const c of chats) {
    const body = JSON.parse(c.body)
    assert.equal(body.max_tokens, 1024)
    assert.ok(body.max_tokens <= 1024)
    assert.notEqual(body.max_tokens, 4096)
  }
})

test("代答无独立开关：auto_tasks 开就代答（一次性任务，纯正收益）", async () => {
  // 选项里只有 auto_tasks —— 没有 task_queries 键也要代答
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task({ task_id: 7, task_type: "QUERY_INPUT", query: "q" })] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 1000 },
    },
    fetchRoutes: {
      "POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions": () =>
        new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.queried, 1)
  assert.equal(s.completed, 1)
  assert.equal(s.rewardPoints, 1000)
})

// ── riskContext 降级 ──────────────────────────────────────────────────

test("riskProvider 失败：省略 riskContext 降级上报（不伪造），签到侧不受影响", async () => {
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    riskError: new Error("风控 SDK 不可用"),
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task()] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.degraded, true)
  assert.equal(s.completed, 1)
  const list = deps.calls.find((c) => c.kind === "api" && c.path === PATHS.tasks)
  const complete = deps.calls.find((c) => c.kind === "api" && c.path === PATHS.complete)
  assert.equal(list.body.riskContext, undefined)
  assert.equal(complete.body.riskContext, undefined)
})

// ── 抽奖 ──────────────────────────────────────────────────────────────

test("auto_draw：remaining_draws>0 才抽；X-Bce-Request-Id 头与 body 同 uuid；抽到服务端额度用尽为止（闸 10）", async () => {
  let remaining = 5
  const deps = makeDeps({
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: remaining }) },
    fetchRoutes: {
      "POST console.bce.baidu.com/api/dumate/activity/growth-plan/draw": (init) => {
        remaining--
        const body = JSON.parse(init.body)
        assert.equal(init.headers["X-Bce-Request-Id"], body["x-bce-request-id"])
        assert.equal(body.source, "pc")
        assert.deepEqual(body.riskContext, RISK)
        assert.equal(init.headers["X-Dumate-Client-Type"], "desktop")
        assert.ok(init.headers.Cookie.includes("bce-sessionid=fake-session"))
        return jsonRes({ draw_record_id: "dr_x", remaining_draws: remaining, prize_name: "300积分", prize_type: "POINTS" })
      },
    },
  })
  const s = await createTasks(deps)(CREDS)
  // 服务端初始给 5 次 → 抽完 5 次自然停（不是被我们自己的日闸挡住）
  assert.equal(s.draws, 5)
  const statusCall = deps.calls.find((c) => c.kind === "api" && c.path === PATHS.drawStatus)
  assert.deepEqual(statusCall.query, { source: "pc" })
  assert.ok(s.notes.some((n) => n.includes("300积分")))
})

test("auto_draw 关闭 / remaining=0：零抽奖出站；实物奖品提示手动领取", async () => {
  const deps = makeDeps({
    options: { auto_tasks: false, auto_draw: false },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: { remaining_draws: 3 } },
  })
  await createTasks(deps)(CREDS)
  assert.equal(deps.calls.filter((c) => c.kind === "fetch").length, 0)
  assert.equal(deps.calls.filter((c) => c.kind === "api" && c.path === PATHS.drawStatus).length, 0)

  const deps2 = makeDeps({
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: { remaining_draws: 1 } },
    fetchRoutes: {
      "POST console.bce.baidu.com/api/dumate/activity/growth-plan/draw": () =>
        jsonRes({ draw_record_id: "dr_p", remaining_draws: 0, prize_name: "MacBook Air", prize_type: "PHYSICAL" }),
    },
  })
  const s2 = await createTasks(deps2)(CREDS)
  assert.equal(s2.draws, 1)
  assert.ok(s2.notes.some((n) => n.includes("实物") && n.includes("手动")))
  assert.ok(s2.notes.some((n) => n.startsWith("🎁")), "非积分奖品 notes 必须带 🎁 前缀")
  assert.equal(s2.prizes.length, 1, "非积分奖品进 prizes 字段（checkin 前部透传）")
  assert.ok(s2.prizes[0].includes("MacBook Air"))
  assert.ok(s2.prizes[0].includes("联系方式"))
})

// ── 非积分奖品提示增强（任务 B）─────────────────────────────────────────

/** 单抽 mock：固定 remaining 1→0，返回给定奖品。 */
function drawDeps(prize, stateDir) {
  return makeDeps({
    options: { auto_tasks: false, auto_draw: true },
    stateDir,
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: { remaining_draws: 1 } },
    fetchRoutes: {
      "POST console.bce.baidu.com/api/dumate/activity/growth-plan/draw": () =>
        jsonRes({ draw_record_id: "dr_x", remaining_draws: 0, ...prize }),
    },
  })
}

test("prizeNoteOf：PHYSICAL/月卡(POINTS)/积分 三类 notes 形状", async () => {
  const { prizeNoteOf, isNonPointsPrize } = await import("../src/tasks.mjs")
  // ① PHYSICAL：🎁 + 实物 + 手动填联系方式指引
  const phys = prizeNoteOf({ prize_type: "PHYSICAL", prize_name: "MacBook Air" })
  assert.ok(phys.note.startsWith("🎁"))
  assert.ok(phys.note.includes("实物") && phys.note.includes("MacBook Air"))
  assert.ok(phys.note.includes("官方端") && phys.note.includes("联系方式"))
  assert.equal(phys.prize, phys.note)
  // ② 月卡标成 POINTS：关键词兜底仍算非积分，🎁 + 官方端领取指引
  const card = prizeNoteOf({ prize_type: "POINTS", prize_name: "Pro会员月卡" })
  assert.ok(card.note.startsWith("🎁"))
  assert.ok(card.note.includes("月卡") && card.note.includes("官方端"))
  assert.equal(card.prize, card.note)
  // ③ 纯积分：原样「抽中300积分」，无 🎁、不进 prizes
  const pts = prizeNoteOf({ prize_type: "POINTS", prize_name: "300积分" })
  assert.equal(pts.note, "抽中300积分")
  assert.equal(pts.prize, null)
  // 判定函数本身
  assert.equal(isNonPointsPrize({ prize_type: "PHYSICAL", prize_name: "x" }), true)
  assert.equal(isNonPointsPrize({ prize_type: "COUPON", prize_name: "x" }), true)
  assert.equal(isNonPointsPrize({ prize_type: "POINTS", prize_name: "AirPods 4" }), true)
  assert.equal(isNonPointsPrize({ prize_type: "POINTS", prize_name: "500积分" }), false)
  assert.equal(isNonPointsPrize({ prize_name: "500积分" }), false, "缺省类型按积分（历史行为）")
  assert.equal(isNonPointsPrize({ prize_type: "POINTS" }), false)
})

test("抽奖三类奖品端到端：PHYSICAL/月卡 notes 带 🎁 进 prizes；积分不带", async () => {
  const sPhys = await createTasks(drawDeps({ prize_type: "PHYSICAL", prize_name: "AirPods 4" }))(CREDS)
  assert.ok(sPhys.notes[0].startsWith("🎁"))
  assert.equal(sPhys.prizes.length, 1)

  const sCard = await createTasks(drawDeps({ prize_type: "POINTS", prize_name: "Pro月卡" }))(CREDS)
  assert.ok(sCard.notes[0].startsWith("🎁"))
  assert.ok(sCard.notes[0].includes("官方端"))
  assert.equal(sCard.prizes.length, 1)

  const sPts = await createTasks(drawDeps({ prize_type: "POINTS", prize_name: "300积分" }))(CREDS)
  assert.equal(sPts.notes[0], "抽中300积分")
  assert.deepEqual(sPts.prizes, [])
})

test("全部开关关闭：零出站（api 与 fetch 都不发）", async () => {
  const deps = makeDeps({ options: { auto_tasks: false, auto_draw: false, task_queries: false } })
  const s = await createTasks(deps)(CREDS)
  assert.equal(deps.calls.length, 0)
  assert.equal(s.completed, 0)
})

// ── 状态落盘 ──────────────────────────────────────────────────────────

test("状态文件按 uid 隔离 + 北京日键换日重置 + 原子写可读回", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dumate-tasks-iso-"))
  const routes = {
    [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [task()] }] },
    [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
  }
  const depsA = makeDeps({ options: { auto_tasks: true, auto_draw: false }, apiRoutes: routes, stateDir: dir })
  await createTasks(depsA)(CREDS)
  const depsB = makeDeps({ options: { auto_tasks: true, auto_draw: false }, apiRoutes: routes, stateDir: dir })
  await createTasks(depsB)({ ...CREDS, uid: "uid-test-2" })

  const files = readdirSync(dir).sort()
  assert.deepEqual(files, ["dumate-tasks-uid-test-1.json", "dumate-tasks-uid-test-2.json"])
  const a = JSON.parse(readFileSync(join(dir, files[0]), "utf8"))
  assert.equal(a.day, "2026-12-01")
  assert.equal(a.completes, 1)
  assert.deepEqual(a.done, [11])
  assert.ok(a.at)

  // 换日（北京 2026-12-02）：旧计数清零，done 不再拦截
  const depsC = makeDeps({
    options: { auto_tasks: true, auto_draw: false }, apiRoutes: routes, stateDir: dir,
    now: () => Date.parse("2026-12-01T16:30:00Z"),
  })
  const sC = await createTasks(depsC)(CREDS)
  assert.equal(sC.completed, 1)
  const a2 = JSON.parse(readFileSync(join(dir, files[0]), "utf8"))
  assert.equal(a2.day, "2026-12-02")
  assert.equal(a2.completes, 1)
})
test("优先级排序：先做给积分/给抽奖次数的任务，0 回报的最后做", async () => {
  const deps = makeDeps({
    options: { auto_tasks: true, auto_draw: false },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [
        task({ task_id: 901, task_type: "PC_PUSH", reward_points: 0, reward_count: 0 }),
        task({ task_id: 902, task_type: "PC_PUSH", reward_points: 0, reward_count: 1 }),
        task({ task_id: 903, task_type: "PC_PUSH", reward_points: 1000, reward_count: 1 }),
      ] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 0, reward_points: 0 },
    },
  })
  await createTasks(deps)(CREDS)
  const order = deps.calls.filter((c) => c.kind === "api" && c.path === PATHS.complete).map((c) => c.body.task_id)
  assert.deepEqual(order, [903, 902, 901], "高回报优先，0 回报垫底")
})

test("抽奖日闸放宽到 10：任务赚来的抽奖次数不会被旧闸（3）挡掉", async () => {
  assert.equal(LIMITS.maxDraws, 10)
  let remaining = 4
  const deps = makeDeps({
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: remaining }) },
    fetchRoutes: {
      "POST console.bce.baidu.com/api/dumate/activity/growth-plan/draw": () => {
        remaining--
        return jsonRes({ draw_record_id: "dr", remaining_draws: remaining, prize_name: "10积分", prize_type: "POINTS" })
      },
    },
  })
  const s = await createTasks(deps)(CREDS)
  assert.equal(s.draws, 4, "服务端给多少抽多少（4 次 > 旧闸 3）")
})
