// tests/growth-checkin.test.mjs —— DuMate 双端自动签到（离线 mock，零真实出站）
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCheckin, createCheckinSides } from "../src/checkin.mjs"
import { PATHS } from "../src/tasks.mjs"

const INFO = "/api/dumate/points/loginBonusInfo"
const BONUS = "/api/dumate/points/loginBonus"
const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z") // 北京 2026-12-01 10:00
const TODAY = "2026-12-01"

const COOKIES = [
  { name: "bce-sessionid", value: "fake-session", domain: ".bce.baidu.com" },
  { name: "BDUSS", value: "fake-bduss", domain: ".baidu.com" },
]
const CREDS = {
  cookieHeader: "bce-sessionid=fake-session; BDUSS=fake-bduss",
  csrftoken: "fake-csrf",
  bceAccountId: "acct-test",
  displayName: "测试账号",
  uid: "uid-test-1",
  cookies: COOKIES,
  source: "desktop",
}
const OFF = { auto_tasks: false, auto_draw: false }

function info(over = {}) {
  return { totalTimes: 1, totalPoints: "0", hasIssued: false, signInDays: [], ...over }
}
function jsonRes(result, status = 200) {
  return new Response(JSON.stringify({ code: 0, success: true, message: "", result }), {
    status, headers: { "content-type": "application/json" },
  })
}

/**
 * mock deps：console 走 infoScript/bonusScript（依次弹出，Error 实例则抛），
 * web 走 fetchRoutes（key = "METHOD host/path"），其余 api 路径走 apiRoutes。
 */
function makeDeps({
  infoScript = [], bonusScript = [], webRoutes = {}, apiRoutes = {},
  options = OFF, calls = [], creds = CREDS, stateDir, now = () => FIXED_NOW,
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
    riskProvider: { getForSubmit: async () => ({ app: "universe", js_env: "h5", jt: "fake", z: "fake", oz: "fake", ver: "1.0.100", ua: "fake", c: "fake" }) },
    tokenManager: { getBearer: async () => "fake-bearer" },
    fetch: async (url, init = {}) => {
      const u = new URL(url)
      calls.push({ kind: "fetch", method: init.method ?? "GET", host: u.host, path: u.pathname, headers: init.headers ?? {} })
      const r = webRoutes[`${init.method ?? "GET"} ${u.host}${u.pathname}`]
      if (r === undefined) throw new Error(`网络不可达 ${u.host}`)
      if (r instanceof Error) throw r
      return typeof r === "function" ? r(init) : r
    },
    stateDir: stateDir ?? mkdtempSync(join(tmpdir(), "dumate-checkin-test-")),
    now,
  }
}

/** web 端 INFO 依次返回 before/after；BONUS 恒成功（result:true 陷阱）。 */
function webSeq(host, before, after) {
  const seq = [before, after]
  return {
    [`GET ${host}${INFO}`]: () => jsonRes(seq.shift() ?? after),
    [`POST ${host}${BONUS}`]: () => jsonRes(true),
  }
}

const getAuth = async () => ({ type: "cookie" })

// ── 三段式与 result:true 陷阱 ─────────────────────────────────────────

test("console 三段式：增量判定，POST result:true 不当积分数", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [
      info({ totalPoints: "0", totalTimes: 0 }),
      info({ totalPoints: "300", totalTimes: 1, hasIssued: true, signInDays: [TODAY] }),
    ],
    bonusScript: [true], // 布尔 true 陷阱：绝不是 1 积分
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 300)
  assert.equal(r.streak, 1)
  assert.equal(r.until, "2026-12-01T16:00:00.000Z")
  const post = deps.calls.find((c) => c.kind === "api" && c.path === BONUS)
  assert.deepEqual(post.body, {})
})

test("POST result 是 int 也不读：credit 只认服务端计数器增量", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "100" }), info({ totalPoints: "400", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [99999],
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.credit, 300)
})

test("今天已领且能确认入账 → 幂等 POST 后增量 0 → claimed credit 0", async () => {
  const issued = info({ totalPoints: "500", totalTimes: 2, hasIssued: true, signInDays: [TODAY] })
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [issued, issued],
    bonusScript: [true], // 幂等恒成功：已领也重发一次，消除跨端 hasIssued 歧义
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 0)
  assert.equal(r.streak, 2)
  assert.equal(deps.calls.filter((c) => c.kind === "api" && c.path === BONUS).length, 1)
})

test("signInDays 含北京今日也算确认（hasIssued 缺失时）", async () => {
  const issued = info({ totalPoints: "500", signInDays: ["2026-11-30", TODAY] })
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [issued, issued],
    bonusScript: [true],
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 0)
})

// ── 双端聚合与去重 ────────────────────────────────────────────────────

test("双端：console+300、web+200 → claimed credit 500；web 两 host 只领一次", async () => {
  const deps = makeDeps({
    infoScript: [
      info({ totalPoints: "0", totalTimes: 0 }),
      info({ totalPoints: "300", totalTimes: 1, hasIssued: true, signInDays: [TODAY] }),
    ],
    bonusScript: [true],
    webRoutes: webSeq("dumate.baidu.com",
      info({ totalPoints: "300", totalTimes: 1, hasIssued: true, signInDays: [TODAY] }),
      info({ totalPoints: "500", totalTimes: 1, hasIssued: true, signInDays: [TODAY] })),
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 500)
  const webPosts = deps.calls.filter((c) => c.kind === "fetch" && c.method === "POST" && c.path === BONUS)
  assert.equal(webPosts.length, 1)
  assert.equal(webPosts[0].host, "dumate.baidu.com")
  assert.ok(!deps.calls.some((c) => c.kind === "fetch" && c.host === "www.dumate.cn"), "等价 host 不得重复领取")
  const h = webPosts[0].headers
  assert.equal(h["x-dumate-client-type"], "web")
  assert.equal(h["dumate-version"], "1.0.0")
  assert.match(h["x-dumate-device-id"], /^1\|web\./)
  assert.ok(h.Cookie.includes("BDUSS=fake-bduss"))
  assert.ok(!h.Cookie.includes("bce-sessionid"), "web 端 Cookie 必须按域过滤")
})

test("web 首个 host 网络失败 → 换等价 host，仍只领一次", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "BDUSS"), cookieHeader: "BDUSS=fake-bduss" },
    webRoutes: {
      "GET dumate.baidu.com/api/dumate/points/loginBonusInfo": new Error("ECONNRESET"),
      ...webSeq("www.dumate.cn", info({ totalPoints: "0" }), info({ totalPoints: "200", hasIssued: true, signInDays: [TODAY] })),
    },
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 200)
  assert.equal(deps.calls.filter((c) => c.kind === "fetch" && c.method === "POST").length, 1)
})

test("一端失败不拖累另一端：console 503 + web claimed → claimed", async () => {
  const deps = makeDeps({
    infoScript: [Object.assign(new Error("上游 503"), { status: 503, signIn: "kept" })],
    webRoutes: webSeq("dumate.baidu.com", info({ totalPoints: "0" }), info({ totalPoints: "200", hasIssued: true, signInDays: [TODAY] })),
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 200)
})

// ── 诚实态 / 验证码 / 失效 / 不合格 ───────────────────────────────────

test("POST 成功但未确认入账 → inactive（不谎报 claimed）", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "0", hasIssued: false, signInDays: [] })],
    bonusScript: [true],
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "inactive")
  assert.equal(r.credit, 0)
  assert.ok(r.until, "inactive 也给日界 until")
})

test("重查失败且 before 未确认 → 保守 done", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), new Error("网络抖动")],
    bonusScript: [true],
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "done")
})

test("web 返回验证码 HTML → captcha，永不自动解；另一端 claimed 时聚合仍 claimed", async () => {
  const captchaHtml = new Response("<html>请完成安全验证后继续</html>", { status: 200, headers: { "content-type": "text/html" } })
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "BDUSS"), cookieHeader: "BDUSS=fake-bduss" },
    webRoutes: {
      "GET dumate.baidu.com/api/dumate/points/loginBonusInfo": () => captchaHtml,
      "GET www.dumate.cn/api/dumate/points/loginBonusInfo": () => captchaHtml,
    },
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "captcha")
  assert.match(r.message, /验证码/)
  assert.equal(deps.calls.filter((c) => c.kind === "fetch" && c.method === "POST").length, 0, " captcha 形态不得自动提交")

  const deps2 = makeDeps({
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    webRoutes: {
      "GET dumate.baidu.com/api/dumate/points/loginBonusInfo": () => captchaHtml,
      "GET www.dumate.cn/api/dumate/points/loginBonusInfo": () => captchaHtml,
    },
  })
  const r2 = await createCheckin(deps2)(getAuth, "dumate")
  assert.equal(r2.outcome, "claimed")
  assert.equal(r2.credit, 300)
})

test("console 登录失效 → failed + signIn expired，且跳过任务环节", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [Object.assign(new Error("登录凭证已过期"), { status: 401, signIn: "expired" })],
    options: { auto_tasks: true, auto_draw: true },
    apiRoutes: { [`POST ${PATHS.tasks}`]: { groups: [] } },
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "failed")
  assert.equal(r.signIn, "expired")
  assert.equal(deps.calls.filter((c) => c.path === PATHS.tasks).length, 0)
})

test("缺签到 Cookie → ineligible；getAuth 抛错 → failed", async () => {
  const deps = makeDeps({ creds: { ...CREDS, cookies: [], cookieHeader: "" } })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "ineligible")

  const r2 = await createCheckin(deps)(async () => { throw new Error("no auth") }, "dumate")
  assert.equal(r2.outcome, "failed")
  assert.equal(r2.signIn, "expired")
})

// ── 单飞（坑 34）──────────────────────────────────────────────────────

test("同 uid 并发单飞：两次 checkin 共享一次 POST；不同 uid 不串", async () => {
  let posts = 0
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    apiRoutes: {
      [`GET ${INFO}`]: () => info({ totalPoints: "0" }),
      [`POST ${BONUS}`]: async () => { posts++; await new Promise((r) => setTimeout(r, 20)); return true },
    },
  })
  const checkin = createCheckin(deps)
  const [a, b] = await Promise.all([checkin(getAuth, "dumate"), checkin(getAuth, "dumate")])
  assert.equal(posts, 1)
  assert.equal(a.outcome, b.outcome)
})

// ── 任务汇总进 message ────────────────────────────────────────────────

test("签到后内部跑任务：message 汇总「签到+300 · 任务完成1 · 抽奖1」", async () => {
  // draw/status 与 draw 结果一致（抽完 remaining=0）：流水线第⑤步补抽重查后自然 no-op。
  let drawn = 0
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    options: { auto_tasks: true, auto_draw: true },
    apiRoutes: {
      [`POST ${PATHS.tasks}`]: { groups: [{ tasks: [{ task_id: 11, task_type: "PC_PUSH", display_terminal: ["pc"], repeat_count: 1, completed_count: 0 }] }] },
      [`POST ${PATHS.complete}`]: { reward_count: 1, reward_points: 0 },
      [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: drawn > 0 ? 0 : 1 }),
    },
    webRoutes: {},
  })
  // draw 走裸 fetch（console host）
  deps.fetch = async (url, init = {}) => {
    deps.calls.push({ kind: "fetch", method: init.method ?? "GET", url })
    drawn++
    return jsonRes({ draw_record_id: "dr_x", remaining_draws: 0, prize_name: "300积分", prize_type: "POINTS" })
  }
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 300)
  assert.match(r.message, /签到\+300/)
  assert.match(r.message, /任务完成1/)
  assert.match(r.message, /抽奖1/)
  assert.equal(r.until, "2026-12-01T16:00:00.000Z")
})

test("auto_tasks/auto_draw 全关：签到照常、零任务出站", async () => {
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
  })
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.equal(deps.calls.filter((c) => c.path === PATHS.tasks || c.path === PATHS.drawStatus).length, 0)
})

// ── 非积分奖品：message 前部 + prizes 透传（任务 B）────────────────────

/** console-only 签到 + 单抽的 deps；draw 由 fetchRoutes 给奖品。 */
function drawCheckinDeps(prize) {
  // draw/status 与 draw 结果一致：抽完 remaining=0，补抽重查后 no-op。
  let drawn = 0
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: drawn > 0 ? 0 : 1 }) },
  })
  deps.fetch = async (url, init = {}) => {
    deps.calls.push({ kind: "fetch", method: init.method ?? "GET", url })
    drawn++
    return jsonRes({ draw_record_id: "dr_x", remaining_draws: 0, ...prize })
  }
  return deps
}

test("非积分奖品：prizes 字段透传 + 提示在 message 前部；积分奖无 prizes", async () => {
  const r = await createCheckin(drawCheckinDeps({ prize_type: "PHYSICAL", prize_name: "MacBook Air" }))(getAuth, "dumate")
  assert.equal(r.outcome, "claimed")
  assert.ok(Array.isArray(r.prizes) && r.prizes.length === 1)
  assert.ok(r.prizes[0].startsWith("🎁") && r.prizes[0].includes("联系方式"))
  assert.ok(r.message.startsWith("🎁"), "奖品提示必须在 message 前部（防截断）")
  assert.match(r.message, /签到\+300/)

  const r2 = await createCheckin(drawCheckinDeps({ prize_type: "POINTS", prize_name: "300积分" }))(getAuth, "dumate")
  assert.equal(r2.prizes, undefined, "积分奖不加 prizes 字段")
  assert.ok(!r2.message.startsWith("🎁"))
  assert.ok(r2.message.includes("抽中300积分"))
})

test("cardText 截断：长文案挤爆 200 码点时奖品指引仍完整保留", async () => {
  // 3 次抽奖各中实物、奖品名较长：prizes 前部 + notes 尾部把 message 撑过 200 码点
  let remaining = 3
  const deps = makeDeps({
    creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" },
    infoScript: [info({ totalPoints: "0" }), info({ totalPoints: "300", hasIssued: true, signInDays: [TODAY] })],
    bonusScript: [true],
    options: { auto_tasks: false, auto_draw: true },
    apiRoutes: { [`GET ${PATHS.drawStatus}`]: () => ({ remaining_draws: remaining }) },
  })
  deps.fetch = async (url, init = {}) => {
    deps.calls.push({ kind: "fetch", method: init.method ?? "GET", url })
    remaining--
    return jsonRes({ draw_record_id: `dr_${remaining}`, remaining_draws: remaining, prize_name: `限定周边礼盒第${remaining}号珍藏版`, prize_type: "PHYSICAL" })
  }
  const r = await createCheckin(deps)(getAuth, "dumate")
  assert.ok(Array.isArray(r.prizes) && r.prizes.length === 3, "三个实物奖都进 prizes")
  assert.ok([...r.message].length <= 200, "message 被 cardText 截到 200")
  assert.ok(r.message.startsWith("🎁"))
  assert.ok(r.message.includes("联系方式"), "至少第一条领取指引完整保留")
  assert.ok(r.prizes.every((p) => p.includes("官方端")), "prizes 字段里每条指引完整（不受截断影响）")
})
// ── #18：410105 是版本门槛，不是「登录失效」 ──────────────────────────────
test("web 端 410105：说清要更新客户端，不当成登录失效", async () => {
  const body410 = JSON.stringify({
    code: 410105, message: "您当前版本无法参加此活动，请更新成最新版本", success: false, result: false,
  })
  const webRoutes = {}
  for (const host of ["dumate.baidu.com", "www.dumate.cn"]) {
    webRoutes[`GET ${host}${INFO}`] = () => new Response(body410, { status: 200, headers: { "content-type": "application/json" } })
  }
  const creds = {
    cookieHeader: "BDUSS=fake-bduss", csrftoken: "", bceAccountId: "acct-test",
    cookies: [{ name: "BDUSS", value: "fake-bduss", domain: ".baidu.com" }], source: "manual",
  }
  const deps = makeDeps({ creds, webRoutes })
  const runSides = createCheckinSides(deps)
  const r = await runSides(creds, FIXED_NOW)
  assert.equal(r.outcome, "failed")
  assert.equal(r.anyExpired, false, "410105 不是登录失效")
  assert.match(r.message, /410105|更新/, "要告诉用户这是版本门槛")
  assert.doesNotMatch(r.message, /登录已失效/)
})

test("console 端 410105：同样落版本门槛文案", async () => {
  const api = {
    get: async () => { throw Object.assign(new Error("官方活动要求更新客户端版本（code 410105）：请更新 DuMate 桌面端/插件，或到官方 App 手动签到"), { status: 200, code: "upstream_error", bizCode: 410105, signIn: "kept" }) },
    post: async () => { throw new Error("unreachable") },
  }
  const deps = makeDeps({ creds: { ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" } })
  deps.consoleApiFor = () => api
  const runSides = createCheckinSides(deps)
  const r = await runSides({ ...CREDS, cookies: COOKIES.filter((c) => c.name === "bce-sessionid"), cookieHeader: "bce-sessionid=fake-session" }, FIXED_NOW)
  assert.equal(r.outcome, "failed")
  assert.equal(r.anyExpired, false)
  assert.match(r.message, /410105/)
})
