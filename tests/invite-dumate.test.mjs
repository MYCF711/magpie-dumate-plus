// tests/invite-dumate.test.mjs —— DuMate 邀请模块（离线 mock，零真实出站）
//
// 用户裁定：登录流程**无手填邀请码 prompt**，邀请全自动（账号码 → 作者缺省码）。
// 测试用假码（TESTCODE / FRIEND1 等），authorCode 注入假码，不依赖真实 AURSXJT。
// hermetic：把 USERPROFILE/HOME 指向临时目录，脚手架 store 与状态文件都落临时盘。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ── hermetic 环境（必须在任何 factory 调用前设好；homedir() 运行时读 env）──
// 每个测试用独立 HOME（脚手架 store 与状态文件都按 homedir() 落盘），避免跨测试串号。
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), "dumate-invite-home-"))
  process.env.USERPROFILE = home
  process.env.HOME = home
  return { home, stateDir: join(home, ".cache", "magpie") }
}
const INITIAL = freshHome()

const {
  createInviteDumate, resolveInviteChain, inviteMessage, inviteWindow, appendInviteStatus,
  cleanFriendCode, manualCodeOf, shareUrlOf, readFriendRedeemed, inviteKeyOf,
  INVITE_PATHS, SHARE_BASE, AUTHOR_INVITE_CODE, FRIEND_REWARD_POINTS,
} = await import("../src/invite-dumate.mjs")

const CREDS = {
  cookieHeader: "bce-sessionid=fake-session",
  csrftoken: "fake-csrf",
  bceAccountId: "acct-test",
  displayName: "测试账号",
  uid: "uid-test-1",
  cookies: [{ name: "bce-sessionid", value: "fake-session", domain: ".bce.baidu.com" }],
  source: "desktop",
}
const RISK = { app: "universe", js_env: "h5", jt: "fake-jt", z: "fake-z", oz: "fake-oz", ver: "1.0.100", ua: "fake-ua", c: "fake-c" }
const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z")
const AUTHOR = "TESTCODE" // 注入假作者码

function jsonRes(result, status = 200) {
  return new Response(JSON.stringify({ code: 0, success: true, message: "", result }), {
    status, headers: { "content-type": "application/json" },
  })
}

/** mock deps：api 路由 + 调用记录 + 可注入 authorCode/option/preferredUid/risk。 */
function makeDeps({
  apiRoutes = {}, options = {}, riskError = null, authorCode = AUTHOR,
  preferredUid = "", reservedCode = "", now = () => FIXED_NOW, calls = [],
  creds = CREDS, stateDir,
} = {}) {
  const dir = stateDir ?? freshHome().stateDir
  const api = {
    get: async (path, query) => {
      calls.push({ kind: "api", method: "GET", path, query })
      const r = apiRoutes[`GET ${path}`]
      if (r === undefined) throw Object.assign(new Error(`未 mock 的 GET ${path}`), { status: 404, code: "upstream_error" })
      if (r instanceof Error) throw r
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
    credsOf: () => creds,
    deviceId: "1|windows.testdevice",
    option: (k) => options[k],
    riskProvider: { getForSubmit: async () => { if (riskError) throw riskError; return RISK } },
    tokenManager: { getBearer: async () => "fake-bearer" },
    authorCode,
    reservedCode,
    readPreferredUid: () => preferredUid,
    stateDir: dir,
    now,
  }
}

const MY_CODE_RES = { invitationCode: "MYCODE1", createdAt: 1700000000, type: "NORMAL", activityId: "invite_bonus" }
const COUNT_RES = { invitationCode: "MYCODE1", invitedCount: 3, totalPoints: 6000, activityId: "invite_bonus" }
const REDEEM_OK = { notice: null }

function inviteRoutes(over = {}) {
  return {
    [`GET ${INVITE_PATHS.get}`]: MY_CODE_RES,
    [`GET ${INVITE_PATHS.invitedCount}`]: COUNT_RES,
    [`POST ${INVITE_PATHS.redeem}`]: REDEEM_OK,
    ...over,
  }
}

// ── 码形 / 手填语义 ───────────────────────────────────────────────────

test("cleanFriendCode / manualCodeOf：码形校验 + 0/1/空=自动", () => {
  assert.equal(cleanFriendCode("TESTCODE"), "TESTCODE")
  assert.equal(cleanFriendCode("AB12"), "AB12")
  assert.equal(cleanFriendCode("testcode"), "") // 小写拒（FE 区分大小写）
  assert.equal(cleanFriendCode("ABC"), "") // 太短
  assert.equal(cleanFriendCode("ABCDEFGHIJKLM"), "") // 太长（>12）
  assert.equal(cleanFriendCode("TEST-CODE"), "") // 连字符拒
  assert.equal(cleanFriendCode("  TESTCODE  "), "TESTCODE")
  assert.equal(manualCodeOf(""), "")
  assert.equal(manualCodeOf("0"), "")
  assert.equal(manualCodeOf("1"), "")
  assert.equal(manualCodeOf("TESTCODE"), "TESTCODE")
  assert.equal(manualCodeOf("lower"), "")
})

test("分享链接恒为常量 M，码不拼进 URL；inviteMessage 三形态", () => {
  assert.equal(shareUrlOf(), "https://www.dumate.cn/?track=yqyl")
  assert.equal(SHARE_BASE, "https://www.dumate.cn/?track=yqyl")
  const normal = inviteMessage({ invitationCode: "TESTCODE", userType: "NORMAL" })
  assert.ok(normal.includes("咱俩各领 2000 积分"))
  assert.ok(normal.includes(SHARE_BASE))
  assert.ok(normal.includes("我的邀请码是：TESTCODE"))
  assert.ok(!normal.includes("track=yqyl&")) // 码不拼进 URL
  const kol = inviteMessage({ invitationCode: "TESTCODE", userType: "KOL" })
  assert.ok(kol.includes("立领 5000 积分"))
  assert.equal(inviteMessage({ invitationCode: "X", inviteMessage: "自定义文案" }), "自定义文案")
})

// ── redeemFriendCode ──────────────────────────────────────────────────

test("redeemFriendCode：非法码形 → ok:false 零出站", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes() })
  const inv = createInviteDumate(deps)
  const r = await inv.redeemFriendCode(CREDS, "bad-code!")
  assert.equal(r.ok, false)
  assert.equal(r.reason, "invalid_code")
  assert.equal(deps.calls.length, 0)
})

test("redeemFriendCode：成功 body 形状 + credit 2000 + friendRedeemed 标记", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes() })
  const inv = createInviteDumate(deps)
  const r = await inv.redeemFriendCode(CREDS, "FRIEND1")
  assert.equal(r.ok, true)
  assert.equal(r.credit, FRIEND_REWARD_POINTS)
  const call = deps.calls.find((c) => c.path === INVITE_PATHS.redeem)
  assert.equal(call.body.invitationCode, "FRIEND1")
  assert.equal(call.body.source, "pc")
  assert.equal(call.body.redeemActivity, "invite_bonus")
  assert.equal(typeof call.body.timezone, "string")
  assert.ok(call.body.timezone.length > 0)
  assert.deepEqual(call.body.riskContext, RISK)
  assert.equal(readFriendRedeemed(deps.stateDir, inviteKeyOf(CREDS)), true)
})

test("riskContext 降级：getForSubmit 失败 → 省略字段仍成功（不伪造）", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes(), riskError: new Error("风控 SDK 不可用") })
  const inv = createInviteDumate(deps)
  const r = await inv.redeemFriendCode(CREDS, "FRIEND1")
  assert.equal(r.ok, true)
  const call = deps.calls.find((c) => c.path === INVITE_PATHS.redeem)
  assert.equal(call.body.riskContext, undefined)
})

test("幂等：同码二次 no-op 零出站；friendRedeemed 后任何码不再试", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes() })
  const inv = createInviteDumate(deps)
  await inv.redeemFriendCode(CREDS, "FRIEND1")
  const before = deps.calls.length
  const r2 = await inv.redeemFriendCode(CREDS, "FRIEND1")
  assert.equal(r2.noop, true)
  assert.equal(deps.calls.length, before) // 零新增出站
  const r3 = await inv.redeemFriendCode(CREDS, "FRIEND2")
  assert.equal(r3.reason, "already_redeemed")
  assert.equal(deps.calls.length, before)
})

test("uid 隔离：A 兑换不阻塞 B；状态文件按 uid 分文件", async () => {
  const { stateDir: dir } = freshHome()
  const depsA = makeDeps({ apiRoutes: inviteRoutes(), stateDir: dir })
  const invA = createInviteDumate(depsA)
  await invA.redeemFriendCode(CREDS, "FRIEND1")
  const credsB = { ...CREDS, uid: "uid-test-2", bceAccountId: "acct-2" }
  const depsB = makeDeps({ apiRoutes: inviteRoutes(), stateDir: dir, creds: credsB })
  const invB = createInviteDumate(depsB)
  const rB = await invB.redeemFriendCode(credsB, "FRIEND1")
  assert.equal(rB.ok, true) // B 不受 A 影响
  const files = readdirSync(dir).filter((f) => f.startsWith("dumate-invite-uid")).sort()
  assert.deepEqual(files, ["dumate-invite-uid-test-1.json", "dumate-invite-uid-test-2.json"])
})

test("错误细分：已兑换/无效码/自己码 → 明确 message + terminal 不重试", async () => {
  const mk = (msg) => makeDeps({
    apiRoutes: inviteRoutes({ [`POST ${INVITE_PATHS.redeem}`]: Object.assign(new Error(msg), { status: 200, code: "1000", signIn: "kept" }) }),
  })
  const cases = [
    ["该邀请码已兑换", "already_redeemed"],
    ["邀请码无效", "invalid_code"],
    ["不能兑换自己的邀请码", "self_code"],
  ]
  for (const [msg, reason] of cases) {
    const deps = mk(msg)
    const inv = createInviteDumate(deps)
    const creds = { ...CREDS, uid: `uid-err-${reason}` }
    const r = await inv.redeemFriendCode(creds, "FRIEND1")
    assert.equal(r.ok, false)
    assert.equal(r.reason, reason)
    assert.ok(r.message.length > 0)
    const before = deps.calls.length
    const r2 = await inv.redeemFriendCode(creds, "FRIEND1")
    assert.equal(r2.noop, true) // terminal 不重试
    assert.equal(deps.calls.length, before)
  }
})

test("已兑换错误置 friendRedeemed 标记（供 tasks INVITED 联动）", async () => {
  const deps = makeDeps({
    apiRoutes: inviteRoutes({ [`POST ${INVITE_PATHS.redeem}`]: Object.assign(new Error("该邀请码已兑换"), { status: 200, code: "1000" }) }),
  })
  const inv = createInviteDumate(deps)
  await inv.redeemFriendCode(CREDS, "FRIEND1")
  assert.equal(readFriendRedeemed(deps.stateDir, inviteKeyOf(CREDS)), true)
})

test("自己的码本地拦（已知自身码）→ 零出站", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes() })
  const inv = createInviteDumate(deps)
  await inv.getMyInvite(CREDS) // 缓存自身码 MYCODE1
  const before = deps.calls.length
  const r = await inv.redeemFriendCode(CREDS, "MYCODE1")
  assert.equal(r.reason, "self_code")
  assert.equal(deps.calls.length, before) // 零新增出站
})

// ── getMyInvite ───────────────────────────────────────────────────────

test("getMyInvite：成功形状 + get/count 并行 + SWR 缓存二次零出站", async () => {
  const deps = makeDeps({ apiRoutes: inviteRoutes() })
  const inv = createInviteDumate(deps)
  const info = await inv.getMyInvite(CREDS)
  assert.equal(info.code, "MYCODE1")
  assert.equal(info.shareUrl, SHARE_BASE)
  assert.equal(info.invitedCount, 3)
  assert.equal(info.totalPoints, 6000)
  assert.equal(deps.calls.filter((c) => c.path === INVITE_PATHS.get).length, 1)
  assert.equal(deps.calls.filter((c) => c.path === INVITE_PATHS.invitedCount).length, 1)
  const before = deps.calls.length
  const info2 = await inv.getMyInvite(CREDS)
  assert.deepEqual(info2, info)
  assert.equal(deps.calls.length, before) // SWR 命中，零新增
})

test("getMyInvite：失败返回 null 不抛", async () => {
  const deps = makeDeps({ apiRoutes: { [`GET ${INVITE_PATHS.get}`]: new Error("上游 500") } })
  const inv = createInviteDumate(deps)
  const info = await inv.getMyInvite(CREDS)
  assert.equal(info, null)
  const noCreds = await inv.getMyInvite({})
  assert.equal(noCreds, null)
})

// ── aside 窗口 / checkin 文案 ─────────────────────────────────────────

test("inviteWindow：aside:true 文本窗口，无 used/amount/limit（坑 22/24）", () => {
  const w = inviteWindow({ code: "MYCODE1", invitedCount: 3 })
  assert.equal(w.aside, true)
  assert.equal(w.used, undefined)
  assert.equal(w.amount, undefined)
  assert.equal(w.limit, undefined)
  assert.ok(w.display.includes("MYCODE1"))
  assert.ok(w.display.includes("已邀请 3 人"))
  assert.ok(w.display.includes(SHARE_BASE))
  assert.ok(w.name)
})

test("appendInviteStatus：追加已邀请人数；info=null 原样", () => {
  assert.equal(appendInviteStatus("签到+100", { invitedCount: 0 }), "签到+100 · 已邀请 0 人")
  assert.equal(appendInviteStatus("签到+100", null), "签到+100")
})

// ── 解析链（全自动：账号码 → 作者缺省）────────────────────────────────

test("resolveInviteChain：off 最新有码 / on 首选 / 作者兜底 / 自邀排除", () => {
  const accounts = [
    { uid: "old", firstSeenAt: 100 },
    { uid: "new", firstSeenAt: 200 },
  ]
  const codeOf = (uid) => (uid === "old" ? "OLDCODE" : uid === "new" ? "NEWCODE" : null)
  // off：最新有码
  assert.deepEqual(
    resolveInviteChain({ mode: false, accounts, codeOf, authorCode: AUTHOR }),
    { code: "NEWCODE", source: "account", uid: "new" },
  )
  // on：首选
  assert.deepEqual(
    resolveInviteChain({ mode: true, preferredUid: "old", accounts, codeOf, authorCode: AUTHOR }),
    { code: "OLDCODE", source: "preferred", uid: "old" },
  )
  // 自邀排除：selfUid=new → off 退到 old
  assert.deepEqual(
    resolveInviteChain({ mode: false, accounts, codeOf, authorCode: AUTHOR, selfUid: "new" }),
    { code: "OLDCODE", source: "account", uid: "old" },
  )
  // 无账号码 → 作者兜底
  assert.deepEqual(
    resolveInviteChain({ mode: false, accounts: [], codeOf: () => null, authorCode: AUTHOR }),
    { code: AUTHOR, source: "author", uid: "" },
  )
  // on 首选没码 → 作者兜底（绝不换号）
  assert.deepEqual(
    resolveInviteChain({ mode: true, preferredUid: "ghost", accounts, codeOf, authorCode: AUTHOR }),
    { code: AUTHOR, source: "author", uid: "" },
  )
  // 作者码也空 → none
  assert.equal(resolveInviteChain({ accounts: [], codeOf: () => null, authorCode: "" }).source, "none")
})

test("resolveInviteChain：预留码可注入（默认链不用），手填优先级最高", () => {
  const accounts = [{ uid: "a", firstSeenAt: 1 }]
  const codeOf = () => "ACODE1"
  // 注入预留码：无账号码时落到预留而非作者
  assert.equal(
    resolveInviteChain({ accounts: [], codeOf: () => null, reservedCode: "RESERVED", authorCode: AUTHOR }).source,
    "reserved",
  )
  // 手填覆盖一切
  assert.deepEqual(
    resolveInviteChain({ manualInput: "MANUAL1", accounts, codeOf, reservedCode: "RESERVED", authorCode: AUTHOR }),
    { code: "MANUAL1", source: "manual", uid: "" },
  )
})

// ── 通用兑换码 ────────────────────────────────────────────────────────

test("redeemPromoCode：result 串语义（空/unredeemed 成功；redeemed/expired/notExist 映射）", async () => {
  const mk = (result, info) => makeDeps({
    apiRoutes: {
      [`POST ${INVITE_PATHS.promoInfo}`]: info ?? { codePoints: 500, packageType: "plan_point" },
      [`POST ${INVITE_PATHS.promoRedeem}`]: result,
    },
  })
  for (const okResult of ["", "unredeemed"]) {
    const deps = mk(okResult)
    const inv = createInviteDumate(deps)
    const creds = { ...CREDS, uid: `uid-promo-ok-${okResult || "empty"}` }
    const r = await inv.redeemPromoCode(creds, "PROMO1")
    assert.equal(r.ok, true)
    assert.equal(r.credit, 500) // 来自 info.codePoints
    const call = deps.calls.find((c) => c.path === INVITE_PATHS.promoRedeem)
    assert.equal(call.body.code, "PROMO1")
    assert.equal(call.body.devicePlatform, "PC")
  }
  for (const [result, reason] of [["redeemed", "already_redeemed"], ["expired", "expired"], ["notExist", "invalid_code"]]) {
    const deps = mk(result)
    const inv = createInviteDumate(deps)
    const creds = { ...CREDS, uid: `uid-promo-${result}` }
    const r = await inv.redeemPromoCode(creds, "PROMO1")
    assert.equal(r.ok, false)
    assert.equal(r.reason, reason)
  }
})

test("redeemPromoCode：非法码形零出站 + 幂等二次 no-op", async () => {
  const deps = makeDeps({ apiRoutes: { [`POST ${INVITE_PATHS.promoInfo}`]: { codePoints: 100 }, [`POST ${INVITE_PATHS.promoRedeem}`]: "" } })
  const inv = createInviteDumate(deps)
  const bad = await inv.redeemPromoCode(CREDS, "x")
  assert.equal(bad.ok, false)
  assert.equal(deps.calls.length, 0)
  await inv.redeemPromoCode(CREDS, "PROMO1")
  const before = deps.calls.length
  const again = await inv.redeemPromoCode(CREDS, "PROMO1")
  assert.equal(again.noop, true)
  assert.equal(deps.calls.length, before)
})

// ── onLoginSuccess：新号闸 + 全自动作者兜底 ───────────────────────────

test("onLoginSuccess：新 uid 全自动兑换作者码（无手填）；老号重登不兑换", async () => {
  const { stateDir: dir } = freshHome()
  // 第一个号：无任何账号码 → 作者兜底
  const deps1 = makeDeps({ apiRoutes: inviteRoutes(), stateDir: dir, authorCode: AUTHOR })
  const inv1 = createInviteDumate(deps1)
  const out1 = await inv1.onLoginSuccess(CREDS, {})
  assert.equal(out1.source, "author")
  assert.equal(out1.code, AUTHOR)
  assert.equal(out1.redeemed, true)
  assert.ok(deps1.calls.some((c) => c.path === INVITE_PATHS.redeem && c.body.invitationCode === AUTHOR))

  // 老号重登（uid 已在索引）→ 跳过兑换，零 redeem 出站
  const deps2 = makeDeps({ apiRoutes: inviteRoutes(), stateDir: dir, authorCode: AUTHOR })
  const inv2 = createInviteDumate(deps2)
  const out2 = await inv2.onLoginSuccess(CREDS, {})
  assert.equal(out2.skipped, "known_account")
  assert.equal(out2.redeemed, false)
  assert.ok(!deps2.calls.some((c) => c.path === INVITE_PATHS.redeem))
})

test("onLoginSuccess：off 滚动用最新有码账号（非作者）；新号自身码不入自己的解析", async () => {
  const { stateDir: dir } = freshHome()
  // 预置一个老账号及其码（invite-source store）
  const { createInviteSourceStore } = await import("../src/invite-source.mjs")
  const seed = createInviteSourceStore("dumate")
  seed.noteAccount({ uid: "uid-old", accountId: "", at: FIXED_NOW - 1000 })
  seed.saveCode({ uid: "uid-old", code: "OLDCODE", at: FIXED_NOW - 1000 })
  // 新号登录 → off 链用老账号码 OLDCODE（不是作者）
  const deps = makeDeps({ apiRoutes: inviteRoutes(), stateDir: dir, authorCode: AUTHOR })
  const inv = createInviteDumate(deps)
  const out = await inv.onLoginSuccess(CREDS, {})
  assert.equal(out.source, "account")
  assert.equal(out.code, "OLDCODE")
  assert.equal(out.redeemed, true)
})

test("readFriendRedeemed：标记文件纯读，坏文件/缺失=false", () => {
  const dir = mkdtempSync(join(tmpdir(), "dumate-invite-marker-"))
  assert.equal(readFriendRedeemed(dir, "nobody"), false)
  writeFileSync(join(dir, "dumate-invite-x.json"), JSON.stringify({ friendRedeemed: true }))
  assert.equal(readFriendRedeemed(dir, "x"), true)
  writeFileSync(join(dir, "dumate-invite-bad.json"), "{bad json")
  assert.equal(readFriendRedeemed(dir, "bad"), false)
})

test("AUTHOR_INVITE_CODE 常量存在且过码形；默认作者码可被注入覆盖", () => {
  assert.equal(typeof AUTHOR_INVITE_CODE, "string")
  assert.ok(cleanFriendCode(AUTHOR_INVITE_CODE))
  const deps = makeDeps({ authorCode: "INJECTED" })
  assert.equal(createInviteDumate(deps).authorCode, "INJECTED")
})

// ── 装配集成：tasks 联动 / usage aside 窗口 / index 无手填入口 ─────────

test("tasks 联动：friendRedeemed 标记 → INVITED 纳入 complete；无标记跳过；INVITATION 恒跳过", async () => {
  const { createTasks, PATHS, classifyTask } = await import("../src/tasks.mjs")
  const invited = { task_id: 3, task_type: "INVITED", title: "兑换好友邀请码", display_terminal: ["pc"], repeat_count: 1, completed_count: 0 }
  assert.equal(classifyTask(invited), "never")
  assert.equal(classifyTask(invited, { friendRedeemed: true }), "report")
  assert.equal(classifyTask({ task_type: "INVITATION" }, { friendRedeemed: true }), "never")

  const { stateDir } = freshHome()
  const id = inviteKeyOf(CREDS)
  const calls = []
  const api = {
    get: async (path, query) => {
      calls.push({ method: "GET", path, query })
      if (path === PATHS.drawStatus) return { remaining_draws: 0 }
      throw new Error(`unexpected GET ${path}`)
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body })
      if (path === PATHS.tasks) return { groups: [{ group_code: "invite", tasks: [invited] }] }
      if (path === PATHS.complete) return { reward_count: 0, reward_points: 2000 }
      throw new Error(`unexpected POST ${path}`)
    },
  }
  const deps = {
    consoleApiFor: () => api, credsOf: () => CREDS, deviceId: "1|windows.x",
    option: (k) => (k === "auto_tasks" ? true : k === "auto_draw" ? false : undefined),
    riskProvider: { getForSubmit: async () => RISK }, tokenManager: { getBearer: async () => "b" },
    stateDir, now: () => FIXED_NOW,
  }
  // 无标记 → INVITED 跳过，零 complete
  const s0 = await createTasks(deps)(CREDS)
  assert.equal(s0.completed, 0)
  assert.ok(!calls.some((c) => c.path === PATHS.complete))
  // 置标记 → INVITED 上报（仍走 riskContext + 有界）
  writeFileSync(join(stateDir, `dumate-invite-${id}.json`), JSON.stringify({ friendRedeemed: true }))
  const s1 = await createTasks(deps)(CREDS)
  assert.equal(s1.completed, 1)
  assert.equal(s1.rewardPoints, 2000)
  const comp = calls.find((c) => c.path === PATHS.complete)
  assert.equal(comp.body.task_id, 3)
  assert.equal(comp.body.source, "pc")
  assert.deepEqual(comp.body.riskContext, RISK)
})

test("usage 装配：deps.invite 注入 → 追加 aside 邀请窗口（无 used）；取不到不加", async () => {
  const { createUsage } = await import("../src/usage.mjs")
  const { stateDir } = freshHome()
  const quotaRes = { subscription: [{ product: "dumate", status: "active", packageType: "plan_experience", totalPoints: "1000", usedPoints: "200" }], incremental: [] }
  const api = {
    get: async (path) => {
      if (path === "/api/dumate/points/quota_overview") return quotaRes
      if (path === INVITE_PATHS.get) return MY_CODE_RES
      if (path === INVITE_PATHS.invitedCount) return COUNT_RES
      throw new Error(`unexpected ${path}`)
    },
    post: async () => { throw new Error("no post") },
  }
  const baseDeps = {
    consoleApiFor: () => api, credsOf: () => CREDS, deviceId: "x", option: () => undefined,
    riskProvider: { getForSubmit: async () => RISK }, tokenManager: { getBearer: async () => "b" },
    stateDir, now: () => FIXED_NOW,
  }
  const invite = createInviteDumate(baseDeps)
  const usage = await createUsage({ ...baseDeps, invite })(async () => CREDS, {})
  const w = usage.windows.find((x) => x.name === "邀请")
  assert.ok(w, "应有邀请 aside 窗口")
  assert.equal(w.aside, true)
  assert.equal(w.used, undefined)
  assert.equal(w.amount, undefined)
  assert.ok(w.display.includes("MYCODE1"))
  assert.ok(usage.windows.some((x) => x.aside !== true && typeof x.used === "number"), "主池窗口仍可路由")

  // 邀请信息取不到 → 不加该窗口，额度照常
  const failApi = {
    get: async (path) => { if (path === "/api/dumate/points/quota_overview") return quotaRes; throw new Error("invite fail") },
    post: async () => { throw new Error("x") },
  }
  const inviteNull = createInviteDumate({ ...baseDeps, consoleApiFor: () => failApi })
  const usage2 = await createUsage({ ...baseDeps, invite: inviteNull })(async () => CREDS, {})
  assert.ok(!usage2.windows.some((x) => x.name === "邀请"))
  assert.ok(usage2.windows.some((x) => typeof x.used === "number"))
})

test("index 装配：invite_mode 开关（default false/top）；登录方式无 invite 手填 prompt；authorize 零出站", async () => {
  freshHome()
  const { DumateAuthPlugin } = await import("../index.mjs")
  const plugin = await DumateAuthPlugin({ client: {} })
  assert.equal(plugin.auth.options.length, 10)
  const opt = plugin.auth.options.find((o) => o.key === "invite_mode")
  assert.ok(opt)
  assert.equal(opt.default, false)
  assert.equal(opt.placement, undefined)
  assert.ok(opt.label.length > 0 && opt.label.length <= 60)
  const cross = plugin.auth.options.find((o) => o.key === "cross_invite")
  assert.ok(cross, "cross_invite 选项必须存在")
  assert.equal(cross.default, false, "同号互邀默认关")
  assert.equal(cross.placement, undefined)
  assert.match(cross.description, /封号/, "必须写明条款风险")
  // 用户裁定：全自动，任何登录方式都不暴露 invite 文本框
  for (const m of plugin.auth.methods) {
    const list = m.prompts ?? []
    assert.ok(!list.some((p) => p.key === "invite"), "不得暴露手填邀请码 prompt")
  }
  // desktop authorize 立即返回（铁律 2），零出站
  const d = await plugin.auth.methods[0].authorize({})
  assert.equal(d.opened, true)
  assert.equal(d.method, "auto")
  assert.equal(typeof d.callback, "function")
})