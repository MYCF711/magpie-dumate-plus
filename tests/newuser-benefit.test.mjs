// tests/newuser-benefit.test.mjs —— 新号 5000 体验会员补领（离线 mock，零真实出站）
//
// 任务书验收（全 mock）：
//   · 已订阅跳过 / 已有 plan_experience 跳过（终态标记，老号不再查资格）；
//   · isSubscribed===false 且 subscription 无 plan_experience 才尝试；
//   · 每 uid 一辈子至多尝试 1 次（失败也标记；资格读失败不标记可再来）；
//   · activated+points>0 计 granted；none/deviceRejected 终态不重试不复查；
//   · guide+activate 顺序与 body（guide={action:"valid_click",deviceType:"desktop"}，activate 无 body）；
//   · 失败静默（不抛、不阻塞）；按 uid 隔离；并发单飞；8s 有界（注入短超时验证）；
//   · 账号级虚拟设备头（真实 createConsoleApi + mock fetch）；
//   · checkin 接线：成功路径「新号福利+5000」汇总，失效路径零出站。
// 全部假凭证（fake-* / uid-a…），hermetic HOME，不写真实凭证。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), "dumate-newuser-home-"))
  process.env.USERPROFILE = home
  process.env.HOME = home
  return { home, stateDir: join(home, ".cache", "magpie") }
}
const INITIAL = freshHome()

const {
  createNewUserBenefit, newuserKeyOf, newuserStateFile,
  NEWUSER_PATHS, NEWUSER_LIMITS, GUIDE_BODY, EXPERIENCE_PACKAGE,
} = await import("../src/newuser-benefit.mjs")
const { createConsoleApi } = await import("../src/console-api.mjs")
const { deriveDeviceIdFromGuid, DEVICE_ID_RE } = await import("../src/device.mjs")
const { credsOf } = await import("../src/credential.mjs")

const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z") // 北京 2026-12-01 10:00

function credsOfUid(uid) {
  return {
    cookieHeader: `bce-sessionid=fake-${uid}`,
    csrftoken: "fake-csrf",
    bceAccountId: uid,
    displayName: `测试号-${uid}`,
    uid,
    cookies: [{ name: "bce-sessionid", value: `fake-${uid}`, domain: ".bce.baidu.com" }],
    source: "manual",
  }
}

const ELIGIBLE_QUOTA = { isSubscribed: false, subscription: [], incremental: [] }
const EXPERIENCE_PKG = { product: "dumate", status: "active", packageType: EXPERIENCE_PACKAGE, totalPoints: "5000", usedPoints: "0" }

/**
 * mock deps：quota / guide / activate 路由可注入（值或 Error 或函数）。
 * calls 记录 {method,path,body}；未 mock 的路径抛错（防漏出站）。
 */
function makeDeps({
  stateDir, now = () => FIXED_NOW, calls = [],
  quota = ELIGIBLE_QUOTA, guide = {}, activate = { status: "activated", points: 5000 },
  activityInfo = null, activityJoin = true, timeoutMs,
} = {}) {
  const route = (v, body) => {
    if (v instanceof Error) throw v
    return typeof v === "function" ? v(body) : v
  }
  const api = {
    get: async (path, query) => {
      calls.push({ method: "GET", path, query })
      if (path === NEWUSER_PATHS.quota) return route(quota)
      throw new Error(`未 mock 的 GET ${path}`)
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body })
      if (path === NEWUSER_PATHS.activityInfo) {
        if (activityInfo === null) throw new Error("activity/info 不可用（走回退链）")
        return route(activityInfo, body)
      }
      if (path === NEWUSER_PATHS.activityJoin) return route(activityJoin, body)
      if (path === NEWUSER_PATHS.guide) return route(guide, body)
      if (path === NEWUSER_PATHS.activate) return route(activate, body)
      throw new Error(`未 mock 的 POST ${path}`)
    },
  }
  return {
    calls,
    consoleApiFor: () => api,
    stateDir: stateDir ?? INITIAL.stateDir,
    now,
    ...(timeoutMs ? { timeoutMs } : {}),
  }
}

const posts = (calls, path) => calls.filter((c) => c.method === "POST" && c.path === path)
const gets = (calls, path) => calls.filter((c) => c.method === "GET" && c.path === path)
const readState = (stateDir, uid) => JSON.parse(readFileSync(newuserStateFile(stateDir, uid), "utf8"))

// ── 资格预判：已订阅 / 已有体验包跳过 ─────────────────────────────────

test("已订阅（isSubscribed:true）：跳过零 POST，终态标记，二次调用零出站", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, quota: { isSubscribed: true, subscription: [{ packageType: "plan_pro", status: "active" }] } })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.skipped, true)
  assert.equal(r.reason, "already_subscribed")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.guide).length, 0)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 0)
  assert.equal(readState(stateDir, "uid-a").attempted, true)
  // 二次调用：attempted 标记优先于一切出站（连资格 GET 都不发）
  const before = deps.calls.length
  const r2 = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r2.skipped, true)
  assert.equal(r2.reason, "already_attempted")
  assert.equal(deps.calls.length, before)
})

test("已有 plan_experience（官方端手动领过）：跳过零 POST，终态标记", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, quota: { isSubscribed: false, subscription: [EXPERIENCE_PKG] } })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.skipped, true)
  assert.equal(r.reason, "has_experience")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 0)
  assert.equal(readState(stateDir, "uid-a").attempted, true)
  const before = deps.calls.length
  await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(deps.calls.length, before, "老号不再每次签到都查资格")
})

test("资格预判口径：isSubscribed=false 且 subscription 无 plan_experience 才尝试", async () => {
  // 无包 → 尝试
  const h1 = freshHome()
  const d1 = makeDeps({ stateDir: h1.stateDir })
  const r1 = await createNewUserBenefit(d1).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r1.granted, true)
  assert.equal(posts(d1.calls, NEWUSER_PATHS.activate).length, 1)
  // 只有 plan_pro（isSubscribed=false）→ 仍按口径尝试（activate 自行判资格）
  const h2 = freshHome()
  const d2 = makeDeps({ stateDir: h2.stateDir, quota: { isSubscribed: false, subscription: [{ packageType: "plan_pro", status: "active" }] } })
  await createNewUserBenefit(d2).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(posts(d2.calls, NEWUSER_PATHS.activate).length, 1)
  // isSubscribed 缺省（undefined）≠ true → 尝试
  const h3 = freshHome()
  const d3 = makeDeps({ stateDir: h3.stateDir, quota: { subscription: [] } })
  await createNewUserBenefit(d3).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(posts(d3.calls, NEWUSER_PATHS.activate).length, 1)
})

// ── 每 uid 一辈子至多 1 次 ────────────────────────────────────────────

test("none 是软结果：当天不再撞，第二天才重试（有界 7 次）", async () => {
  const { stateDir } = freshHome()
  const clock = { t: 1_800_000_000_000 }
  const deps = makeDeps({ stateDir, now: () => clock.t, activate: { status: "none", failReason: "不符合条件" } })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(readState(stateDir, "uid-a").attempted, true)
  assert.equal(readState(stateDir, "uid-a").terminal, false, "none 不是终身结论")
  const before = deps.calls.length
  const same = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(same.reason, "retry_later")
  assert.equal(deps.calls.length, before, "当天不反复撞")
  // 第二天：允许再来一次
  clock.t += 24 * 3600_000 + 1
  const next = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(next.granted, false)
  assert.ok(deps.calls.length > before, "第二天重试会重新出站")
  assert.equal(readState(stateDir, "uid-a").attempts, 2)
})

test("none 连续 7 次后判终身不 eligible（终态，之后零出站）", async () => {
  const { stateDir } = freshHome()
  const clock = { t: 1_800_000_000_000 }
  const deps = makeDeps({ stateDir, now: () => clock.t, activate: { status: "none" } })
  const nb = createNewUserBenefit(deps)
  for (let i = 0; i < 7; i++) {
    await nb.claimIfEligible(credsOfUid("uid-b"))
    clock.t += 24 * 3600_000 + 1
  }
  const st = readState(stateDir, "uid-b")
  assert.equal(st.attempts, 7)
  assert.equal(st.terminal, true)
  const before = deps.calls.length
  const after = await nb.claimIfEligible(credsOfUid("uid-b"))
  assert.equal(after.reason, "already_attempted")
  assert.equal(deps.calls.length, before, "终态后不再出站")
})

test("none 重试窗口内一旦服务端变 activated → 领到并转终态", async () => {
  const { stateDir } = freshHome()
  const clock = { t: 1_800_000_000_000 }
  let status = "none"
  const deps = makeDeps({ stateDir, now: () => clock.t, activate: () => ({ status, points: status === "activated" ? 5000 : 0 }) })
  const nb = createNewUserBenefit(deps)
  assert.equal((await nb.claimIfEligible(credsOfUid("uid-c"))).granted, false)
  clock.t += 24 * 3600_000 + 1
  status = "activated"
  const r = await nb.claimIfEligible(credsOfUid("uid-c"))
  assert.equal(r.granted, true)
  assert.equal(r.points, 5000)
  assert.equal(readState(stateDir, "uid-c").terminal, true)
})

test("每 uid 一次：网络失败同样标记（先落盘再出站）", async () => {
  const { stateDir } = freshHome()
  const netErr = Object.assign(new Error("console 网络错误"), { status: 0, code: "upstream_unavailable", network: true })
  const deps = makeDeps({ stateDir, activate: netErr })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(r.reason, "upstream_error")
  assert.equal(readState(stateDir, "uid-a").attempted, true)
  const before = deps.calls.length
  const again = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(again.reason, "retry_later", "1 小时内不再撞")
  assert.equal(deps.calls.length, before)
})

test("资格读失败 = 条件未成立：不标记不计数，下次可再来", async () => {
  const { stateDir } = freshHome()
  let quotaCalls = 0
  const deps = makeDeps({
    stateDir,
    quota: () => {
      quotaCalls++
      if (quotaCalls === 1) throw Object.assign(new Error("console 返回非 JSON"), { status: 502, code: "upstream_unavailable" })
      return ELIGIBLE_QUOTA
    },
  })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.skipped, true)
  assert.equal(r.reason, "quota_unavailable")
  assert.equal(existsSync(newuserStateFile(stateDir, "uid-a")), false, "条件未成立不落标记")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 0)
  // 下次资格读成功 → 正常尝试
  const r2 = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r2.granted, true)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 1)
})

// ── 成功 / 终态 ───────────────────────────────────────────────────────

test("activated+points>0 → granted:true，状态落 granted/points", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, activate: { status: "activated", grantType: "experience", points: 5000 } })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.deepEqual(r, { granted: true, points: 5000 })
  const st = readState(stateDir, "uid-a")
  assert.equal(st.granted, true)
  assert.equal(st.points, 5000)
  assert.equal(st.attempted, true)
  // points 是十进制字符串也认
  const h2 = freshHome()
  const d2 = makeDeps({ stateDir: h2.stateDir, activate: { status: "activated", points: "5000.00" } })
  const r2 = await createNewUserBenefit(d2).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r2.granted, true)
  assert.equal(r2.points, 5000)
})

test("none / deviceRejected 终态：granted:false，不复查不重试", async () => {
  for (const status of ["none", "deviceRejected"]) {
    const { stateDir } = freshHome()
    const deps = makeDeps({ stateDir, activate: { status, failReason: "设备被拒" } })
    const nb = createNewUserBenefit(deps)
    const r = await nb.claimIfEligible(credsOfUid("uid-a"))
    assert.equal(r.granted, false)
    assert.equal(r.reason, status)
    assert.equal(gets(deps.calls, NEWUSER_PATHS.quota).length, 1, "明确终态不复查 quota")
    assert.equal(readState(stateDir, "uid-a").reason, status)
    const before = deps.calls.length
    const r2 = await nb.claimIfEligible(credsOfUid("uid-a"))
    assert.equal(r2.skipped, true)
    assert.equal(deps.calls.length, before, "终态不重试")
  }
})

test("activated 但 points 缺失 → 复查 quota 出现 plan_experience 计 granted", async () => {
  const { stateDir } = freshHome()
  let quotaCalls = 0
  const deps = makeDeps({
    stateDir,
    quota: () => {
      quotaCalls++
      return quotaCalls === 1 ? ELIGIBLE_QUOTA : { isSubscribed: false, subscription: [EXPERIENCE_PKG] }
    },
    activate: { status: "activated" }, // 无 points
  })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, true)
  assert.equal(r.points, 5000, "points 取体验包 totalPoints")
  assert.equal(gets(deps.calls, NEWUSER_PATHS.quota).length, 2)
  assert.equal(readState(stateDir, "uid-a").granted, true)
})

test("activated 无 points 且复查仍无体验包 → granted:false 终态", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, activate: { status: "activated", points: 0 } })
  const nb = createNewUserBenefit(deps)
  const r = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(r.reason, "activated")
  const before = deps.calls.length
  await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(deps.calls.length, before)
})

// ── 顺序与 body ───────────────────────────────────────────────────────

test("回退链（活动接口不可用）：先探活动 → GET quota → POST guide(valid_click/desktop) → POST activate 无 body", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir })
  await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.deepEqual(deps.calls.map((c) => `${c.method} ${c.path}`), [
    `POST ${NEWUSER_PATHS.activityInfo}`, // 先探官方活动接口（不可用 → 回退）
    `GET ${NEWUSER_PATHS.quota}`,
    `POST ${NEWUSER_PATHS.guide}`,
    `POST ${NEWUSER_PATHS.activate}`,
  ])
  const guide = posts(deps.calls, NEWUSER_PATHS.guide)[0]
  assert.deepEqual(guide.body, { action: "valid_click", deviceType: "desktop" })
  assert.deepEqual(guide.body, GUIDE_BODY)
  const activate = posts(deps.calls, NEWUSER_PATHS.activate)[0]
  assert.equal(activate.body, undefined, "activate 确证无 body")
})

test("guide 失败不阻塞 activate（best-effort 链）", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, guide: new Error("guide 上报失败") })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, true, "guide 失败仍尝试 activate")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 1)
})

// ── 失败静默 / 有界 ───────────────────────────────────────────────────

test("失败静默：activate 抛会话失效 → granted:false session_expired，不抛异常", async () => {
  const { stateDir } = freshHome()
  const expired = Object.assign(new Error("登录凭证已过期"), { status: 401, code: "session_expired", signIn: "expired" })
  const deps = makeDeps({ stateDir, activate: expired })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(r.reason, "session_expired")
  assert.equal(readState(stateDir, "uid-a").attempted, true)
})

test("8s 有界：activate 悬挂 → 注入短超时后 upstream_timeout 终态标记", async () => {
  assert.equal(NEWUSER_LIMITS.timeoutMs, 8_000, "契约默认 8s")
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, timeoutMs: 30, activate: () => new Promise(() => {}) })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(r.reason, "upstream_timeout")
  assert.equal(readState(stateDir, "uid-a").attempted, true)
})

test("无 uid / 无 cookieHeader：跳过零出站（身份不明不领）", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir })
  const nb = createNewUserBenefit(deps)
  const r1 = await nb.claimIfEligible({ cookieHeader: "bce-sessionid=fake-x" })
  assert.equal(r1.skipped, true)
  assert.equal(r1.reason, "no_uid")
  const r2 = await nb.claimIfEligible({ uid: "uid-a" })
  assert.equal(r2.skipped, true)
  assert.equal(r2.reason, "no_creds")
  assert.equal(deps.calls.length, 0)
})

// ── 按 uid 隔离 / 并发单飞 ────────────────────────────────────────────

test("按 uid 隔离：a 已尝试不影响 b；状态文件各自独立", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir })
  const nb = createNewUserBenefit(deps)
  const ra = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(ra.granted, true)
  const rb = await nb.claimIfEligible(credsOfUid("uid-b"))
  assert.equal(rb.granted, true, "b 是新 uid，仍可尝试")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 2)
  assert.equal(readState(stateDir, "uid-a").uid, "uid-a")
  assert.equal(readState(stateDir, "uid-b").uid, "uid-b")
  assert.equal(newuserKeyOf(credsOfUid("uid-a")), "uid-a")
  // a 再来 → 跳过；b 不受影响地已标记
  const ra2 = await nb.claimIfEligible(credsOfUid("uid-a"))
  assert.equal(ra2.skipped, true)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 2)
})

test("同 uid 并发单飞：两个并发调用只发一次 guide+activate", async () => {
  const { stateDir } = freshHome()
  const slow = (v) => async () => { await new Promise((r) => setTimeout(r, 10)); return v }
  const deps = makeDeps({ stateDir, quota: slow(ELIGIBLE_QUOTA), activate: slow({ status: "activated", points: 5000 }) })
  const nb = createNewUserBenefit(deps)
  const [r1, r2] = await Promise.all([nb.claimIfEligible(credsOfUid("uid-a")), nb.claimIfEligible(credsOfUid("uid-a"))])
  assert.equal(r1.granted, true)
  assert.equal(r2.granted, true)
  assert.equal(gets(deps.calls, NEWUSER_PATHS.quota).length, 1)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.guide).length, 1)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activate).length, 1)
})

// ── 账号级虚拟设备（真实 createConsoleApi + mock fetch）───────────────

test("账号级设备头：每 uid 独立虚拟设备；activate 无 body；guide body 逐字", async () => {
  const { stateDir } = freshHome()
  const devA = deriveDeviceIdFromGuid("00000000-0000-0000-0000-00000000000a")
  const devB = deriveDeviceIdFromGuid("00000000-0000-0000-0000-00000000000b")
  assert.ok(DEVICE_ID_RE.test(devA) && DEVICE_ID_RE.test(devB) && devA !== devB)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const path = new URL(url).pathname
    const result = path === NEWUSER_PATHS.quota ? ELIGIBLE_QUOTA
      : path === NEWUSER_PATHS.activityInfo ? null // 活动接口不可用 → 回退老链
      : path === NEWUSER_PATHS.activate ? { status: "activated", points: 5000 }
      : {}
    return new Response(JSON.stringify({ logId: "fake", code: 0, success: true, result }), { status: 200 })
  }
  const deps = {
    stateDir,
    now: () => FIXED_NOW,
    consoleApiFor: (creds) => createConsoleApi({
      cookieHeader: creds.cookieHeader,
      csrftoken: creds.csrftoken,
      deviceIdFor: async () => (creds.uid === "uid-a" ? devA : devB),
      fetchImpl,
    }),
  }
  const nb = createNewUserBenefit(deps)
  assert.equal((await nb.claimIfEligible(credsOfUid("uid-a"))).granted, true)
  assert.equal((await nb.claimIfEligible(credsOfUid("uid-b"))).granted, true)
  const activates = calls.filter((c) => c.url.endsWith(NEWUSER_PATHS.activate))
  assert.equal(activates.length, 2)
  assert.equal(activates[0].init.body, undefined, "activate 无 body（真实 fetch 层）")
  assert.equal(activates[0].init.headers["X-Dumate-Device-Id"], devA)
  assert.equal(activates[1].init.headers["X-Dumate-Device-Id"], devB, "不同 uid 设备互不相同")
  const guides = calls.filter((c) => c.url.endsWith(NEWUSER_PATHS.guide))
  assert.deepEqual(JSON.parse(guides[0].init.body), { action: "valid_click", deviceType: "desktop" })
  assert.equal(guides[0].init.headers["X-Dumate-Device-Id"], devA)
})

// ── checkin 接线：成功路径 notes 汇总 / 失效路径零出站 ────────────────

test("checkin 集成：成功路径 message 含「新号福利+5000」；none/已订阅不提示", async () => {
  const { createCheckin } = await import("../src/checkin.mjs")
  const INFO = "/api/dumate/points/loginBonusInfo"
  const BONUS = "/api/dumate/points/loginBonus"
  const variants = [
    { name: "activated", activate: { status: "activated", points: 5000 }, quota: ELIGIBLE_QUOTA, note: true },
    { name: "none", activate: { status: "none" }, quota: ELIGIBLE_QUOTA, note: false },
    { name: "subscribed", activate: { status: "activated", points: 5000 }, quota: { isSubscribed: true, subscription: [] }, note: false },
  ]
  for (const v of variants) {
    const { stateDir } = freshHome()
    const calls = []
    const issued = { totalTimes: 1, totalPoints: "300", hasIssued: true, signInDays: ["2026-12-01"] }
    const api = {
      get: async (path) => {
        calls.push({ method: "GET", path })
        if (path === INFO) return issued
        if (path === NEWUSER_PATHS.quota) return v.quota
        throw new Error(`unexpected GET ${path}`) // tasks 等静默失败
      },
      post: async (path, body) => {
        calls.push({ method: "POST", path, body })
        if (path === BONUS) return true
        if (path === NEWUSER_PATHS.guide) return {}
        if (path === NEWUSER_PATHS.activate) return v.activate
        throw new Error(`unexpected POST ${path}`)
      },
    }
    const deps = {
      consoleApiFor: () => api, credsOf,
      deviceId: "1|windows.x",
      option: () => false,
      riskProvider: { beacon: async () => {} },
      tokenManager: { getBearer: async () => "b" },
      stateDir, now: () => FIXED_NOW,
    }
    deps.newuser = createNewUserBenefit(deps)
    const authA = {
      access: "cookie:bce-sessionid=fake-uid-a", uid: "uid-a",
      metadata: { kind: "cookie", bceAccountId: "uid-a", source: "manual", csrftoken: "fake-csrf" },
    }
    const r = await createCheckin(deps)(async () => authA, "dumate")
    assert.equal(r.outcome, "claimed", v.name)
    if (v.note) {
      assert.match(r.message, /新号福利\+5000/, v.name)
    } else {
      assert.ok(!r.message.includes("新号福利"), `${v.name} 不提示失败/跳过`)
      assert.equal(r.outcome, "claimed", `${v.name} 福利结果不影响签到 outcome`)
    }
    if (v.name === "subscribed") {
      assert.equal(calls.filter((c) => c.path === NEWUSER_PATHS.activate).length, 0)
    }
  }
})

test("checkin 集成：登录失效路径新号福利仅资格预判一次即止，零引导/激活出站", async () => {
  // 流水线顺序（用户裁定）：新号福利是第①步，先于签到 —— 失效时资格预判 GET
  // 会发出一次并立即失败（不标记不计数），但绝不继续 guide/activate。
  const { createCheckin } = await import("../src/checkin.mjs")
  const INFO = "/api/dumate/points/loginBonusInfo"
  const { stateDir } = freshHome()
  const calls = []
  const api = {
    get: async (path) => {
      calls.push({ method: "GET", path })
      throw Object.assign(new Error("登录凭证已过期"), { status: 401, signIn: "expired" })
    },
    post: async (path) => { calls.push({ method: "POST", path }); throw new Error("unexpected") },
  }
  const deps = {
    consoleApiFor: () => api, credsOf,
    deviceId: "x", option: () => false,
    riskProvider: { beacon: async () => {} },
    tokenManager: { getBearer: async () => "b" },
    stateDir, now: () => FIXED_NOW,
  }
  deps.newuser = createNewUserBenefit(deps)
  const authA = { access: "cookie:bce-sessionid=fake-uid-a", uid: "uid-a", metadata: { kind: "cookie", bceAccountId: "uid-a", source: "manual" } }
  const r = await createCheckin(deps)(async () => authA, "dumate")
  assert.equal(r.outcome, "failed")
  assert.equal(calls.filter((c) => c.path === NEWUSER_PATHS.quota).length, 1, "第①步资格预判一次（失效即止，不复查）")
  assert.equal(calls.filter((c) => c.path === NEWUSER_PATHS.guide).length, 0, "失效路径零引导出站")
  assert.equal(calls.filter((c) => c.path === NEWUSER_PATHS.activate).length, 0, "失效路径零激活出站")
})
// ── 官方活动接口（真正的「新号 5000」入口）────────────────────────────

const ACTIVITY_ELIGIBLE = {
  enabled: true, startAt: 1_700_000_000, endAt: 2_000_000_000,
  isNewUser: true, isProOrMax: false, userJoined: false, rewardPoints: 5000,
}

test("活动接口：eligible（未领）→ POST activity/join 领 5000，复查 quota 后转 granted 终态", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({
    stateDir,
    activityInfo: ACTIVITY_ELIGIBLE,
    quota: { isSubscribed: true, subscription: [EXPERIENCE_PKG] }, // join 之后额度里出现体验包
  })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, true)
  assert.equal(r.points, 5000)
  const join = posts(deps.calls, NEWUSER_PATHS.activityJoin)
  assert.equal(join.length, 1)
  assert.deepEqual(join[0].body, { activityId: EXPERIENCE_PACKAGE }, "activityId 就是 plan_experience")
  assert.equal(posts(deps.calls, NEWUSER_PATHS.guide).length, 0, "活动链成功时不跑回退链")
  assert.equal(readState(stateDir, "uid-a").terminal, true)
})

test("活动接口：userJoined=true（别处已领）→ 复查有包即认为已领，零 join", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, activityInfo: { ...ACTIVITY_ELIGIBLE, userJoined: true }, quota: { isSubscribed: true, subscription: [EXPERIENCE_PKG] } })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, true)
  assert.equal(r.points, 5000)
  assert.equal(posts(deps.calls, NEWUSER_PATHS.activityJoin).length, 0)
})

test("活动接口：enabled=false / rewardPoints=0 / 不在窗口 → 软失败（不 join，可按天重试）", async () => {
  for (const info of [
    { ...ACTIVITY_ELIGIBLE, enabled: false },
    { ...ACTIVITY_ELIGIBLE, rewardPoints: 0 },
    { ...ACTIVITY_ELIGIBLE, endAt: 1 }, // 已过期
  ]) {
    const { stateDir } = freshHome()
    const deps = makeDeps({ stateDir, activityInfo: info })
    const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
    assert.equal(r.granted, false)
    assert.equal(r.reason, "activity_closed")
    assert.equal(posts(deps.calls, NEWUSER_PATHS.activityJoin).length, 0)
    assert.equal(readState(stateDir, "uid-a").terminal, false, "活动重开还能再领")
  }
})

test("活动接口：join 抛错 → join_failed 软失败（1h 后可重试），不标记终身", async () => {
  const { stateDir } = freshHome()
  const deps = makeDeps({ stateDir, activityInfo: ACTIVITY_ELIGIBLE, activityJoin: new Error("join 网络错误") })
  const r = await createNewUserBenefit(deps).claimIfEligible(credsOfUid("uid-a"))
  assert.equal(r.granted, false)
  assert.equal(r.reason, "join_failed")
  assert.equal(readState(stateDir, "uid-a").terminal, false)
})
