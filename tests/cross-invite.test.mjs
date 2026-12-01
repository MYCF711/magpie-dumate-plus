// tests/cross-invite.test.mjs —— 同号互邀 crossInvite（离线 mock，零真实出站）
//
// 红线验收（任务 A）：
//   · cross_invite 默认关 → 零出站；
//   · 开时：未兑换号兑换另一个已登录号的自身码（双向各+2000）；
//   · 自邀跳过（单账号 / 撞码）零出站；
//   · 已兑换（friendRedeemed）不重试；
//   · 每账号每天 ≤1 次、单轮整体 ≤3 次（北京日界换日重置）；
//   · 终态错误（已兑换/无效/不符合资格）钉死不重试；
//   · 缺省从宿主 logins.json/plugin-auth.json 只读枚举（测试注入临时 configDir）。
// 全部假码（CODEAAAA / CODEBBBB…），hermetic HOME，不写真实凭证。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), "dumate-cross-home-"))
  process.env.USERPROFILE = home
  process.env.HOME = home
  return { home, stateDir: join(home, ".cache", "magpie"), configDir: join(home, ".config", "magpie") }
}
const INITIAL = freshHome()

const { createInviteDumate, inviteKeyOf, readFriendRedeemed, inviteStateFile, INVITE_PATHS, CROSS_INVITE_LIMITS } =
  await import("../src/invite-dumate.mjs")
const { readLoggedInCreds } = await import("../src/accounts.mjs")
const { credsOf } = await import("../src/credential.mjs")

const FIXED_NOW = Date.parse("2026-12-01T02:00:00Z") // 北京 2026-12-01 10:00
const NEXT_DAY = Date.parse("2026-12-02T02:00:00Z")

function credsOfUid(uid) {
  return {
    cookieHeader: `bce-sessionid=fake-${uid}`,
    csrftoken: "fake-csrf",
    bceAccountId: uid,
    displayName: `测试号-${uid}`,
    uid,
    cookies: [{ name: "bce-sessionid", value: `fake-${uid}`, domain: ".bce.baidu.com" }],
    source: "desktop",
  }
}

/** mock deps：redeem 路由可注入；option 实时读 options 表。 */
function makeDeps({ options = {}, redeemResult = { notice: null }, stateDir, configDir, now = () => FIXED_NOW, calls = [], preferredUid = "" } = {}) {
  const api = {
    get: async (path, query) => {
      calls.push({ method: "GET", path, query })
      throw Object.assign(new Error(`未 mock 的 GET ${path}`), { status: 404 })
    },
    post: async (path, body) => {
      calls.push({ method: "POST", path, body })
      if (path === INVITE_PATHS.redeem) {
        if (redeemResult instanceof Error) throw redeemResult
        return typeof redeemResult === "function" ? redeemResult(body) : redeemResult
      }
      throw Object.assign(new Error(`未 mock 的 POST ${path}`), { status: 404 })
    },
  }
  return {
    calls,
    consoleApiFor: () => api,
    credsOf,
    deviceId: "1|windows.testdevice",
    option: (k) => options[k],
    riskProvider: { getForSubmit: async () => ({ app: "universe", jt: "fake" }) },
    tokenManager: { getBearer: async () => "fake-bearer" },
    authorCode: "TESTCODE",
    readPreferredUid: () => preferredUid,
    stateDir: stateDir ?? INITIAL.stateDir,
    configDir,
    now,
  }
}

/** 预置账号状态：自身码 my.code / friendRedeemed 标记。 */
function seedState(stateDir, uid, { code = "", friendRedeemed = false, friend = {}, cross = null } = {}) {
  mkdirSync(stateDir, { recursive: true })
  const s = { version: 1, uid, my: code ? { code, invitedCount: 0, totalPoints: 0, at: FIXED_NOW } : null, friendRedeemed, friendCode: "", friend, promo: {} }
  if (cross) s.cross = cross
  writeFileSync(inviteStateFile(stateDir, uid), JSON.stringify(s))
}

const redeemCalls = (calls) => calls.filter((c) => c.path === INVITE_PATHS.redeem)

// ── 默认关：零出站 ────────────────────────────────────────────────────

test("cross_invite 默认关（缺省/false）：零出站，skipped=disabled", async () => {
  for (const options of [{}, { cross_invite: false }]) {
    const { stateDir } = freshHome()
    seedState(stateDir, "uid-a", { code: "CODEAAAA" })
    seedState(stateDir, "uid-b", { code: "CODEBBBB" })
    const deps = makeDeps({ options, stateDir })
    const inv = createInviteDumate(deps)
    const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
    assert.equal(out.skipped, "disabled")
    assert.equal(out.attempted, 0)
    assert.equal(deps.calls.length, 0, "默认关必须零出站")
  }
})

// ── 开时：未兑换号兑另一号码（双向）────────────────────────────────────

test("开启：两个未兑换号互兑对方自身码，各+2000，friendRedeemed 置位", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out.attempted, 2)
  assert.equal(out.redeemed, 2)
  assert.equal(out.credit, 4000)
  assert.deepEqual(out.notes, ["互邀+2000", "互邀+2000"])
  const rs = redeemCalls(deps.calls)
  assert.equal(rs.length, 2)
  // uid-a 兑 B 的码、uid-b 兑 A 的码（绝不兑自己的）
  const codes = rs.map((c) => c.body.invitationCode).sort()
  assert.deepEqual(codes, ["CODEAAAA", "CODEBBBB"])
  assert.equal(readFriendRedeemed(stateDir, "uid-a"), true)
  assert.equal(readFriendRedeemed(stateDir, "uid-b"), true)
  // 第二轮：全部已兑换 → 零出站
  const before = deps.calls.length
  const out2 = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out2.attempted, 0)
  assert.equal(out2.skipped, "no_candidate")
  assert.equal(deps.calls.length, before)
})

test("开启：已兑换号（friendRedeemed=true）不作候选；只处理未兑换号", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA", friendRedeemed: true })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out.attempted, 1)
  assert.equal(out.redeemed, 1)
  const rs = redeemCalls(deps.calls)
  assert.equal(rs.length, 1)
  assert.equal(rs[0].body.invitationCode, "CODEAAAA", "只有 b 兑 a 的码；a 已兑换不再发")
})

test("首选账号优先作邀请源（preferredUid 命中时先选它）", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  seedState(stateDir, "uid-c", { code: "CODECCCC" })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir, preferredUid: "uid-c" })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b"), credsOfUid("uid-c")])
  assert.equal(out.redeemed, 3)
  const rs = redeemCalls(deps.calls)
  // a、b 都应兑首选 c 的码；c 兑非首选（a 或 b）
  const byCode = Object.fromEntries(rs.map((c) => [c.body.invitationCode, true]))
  assert.ok(byCode.CODECCCC)
  const first = rs[0].body.invitationCode
  assert.equal(first, "CODECCCC", "第一个候选必须用首选源的码")
})

// ── 自邀跳过 ──────────────────────────────────────────────────────────

test("自邀跳过：单账号 / 同 uid 重复 / 撞码（两号同码）都零出站", async () => {
  // 单账号
  const h1 = freshHome()
  seedState(h1.stateDir, "uid-a", { code: "CODEAAAA" })
  const d1 = makeDeps({ options: { cross_invite: true }, stateDir: h1.stateDir })
  const o1 = await createInviteDumate(d1).crossInvite([credsOfUid("uid-a")])
  assert.equal(o1.skipped, "not_enough_accounts")
  assert.equal(d1.calls.length, 0)
  // 同 uid 两条登录态 → 去重后仍单账号
  const o1b = await createInviteDumate(d1).crossInvite([credsOfUid("uid-a"), credsOfUid("uid-a")])
  assert.equal(o1b.skipped, "not_enough_accounts")
  assert.equal(d1.calls.length, 0)
  // 两号撞码：b 的源码 = 自己 my.code → 跳过（a 可以兑 b 的码？a.my=CODEAAAA，
  // b.my=CODEAAAA 同码 → a 选 b 的码也撞自己 → 双向都跳过）
  const h2 = freshHome()
  seedState(h2.stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(h2.stateDir, "uid-b", { code: "CODEAAAA" })
  const d2 = makeDeps({ options: { cross_invite: true }, stateDir: h2.stateDir })
  const o2 = await createInviteDumate(d2).crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(o2.attempted, 0)
  assert.equal(d2.calls.length, 0, "撞码视为自邀，零出站")
})

test("无 uid / 无 cookieHeader 的凭据不参与（身份不明不兑换）", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite([credsOfUid("uid-a"), { cookieHeader: "bce-sessionid=x" }, { uid: "uid-b" }, null])
  assert.equal(out.skipped, "not_enough_accounts")
  assert.equal(deps.calls.length, 0)
})

// ── 每日有界 / 单轮有界 ───────────────────────────────────────────────

test("每账号每天 ≤1 次：瞬时失败当天不重试，北京换日后可再试", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  const transient = Object.assign(new Error("系统错误，请稍后重试"), { status: 502, code: "upstream_error" })
  let nowMs = FIXED_NOW
  const deps = makeDeps({ options: { cross_invite: true }, stateDir, redeemResult: transient, now: () => nowMs })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out.attempted, 2)
  assert.equal(out.redeemed, 0)
  assert.ok(out.notes.every((n) => n.startsWith("互邀被拒:")))
  // 当天再跑：attempts 已满 → 零新增出站
  const before = deps.calls.length
  const out2 = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out2.attempted, 0)
  assert.equal(deps.calls.length, before, "当天 ≤1 次，不重试")
  // 状态文件 cross 日键正确
  const st = JSON.parse(readFileSync(inviteStateFile(stateDir, "uid-a"), "utf8"))
  assert.equal(st.cross.day, "2026-12-01")
  assert.equal(st.cross.attempts, 1)
  // 北京换日 → 计数重置，可再试
  nowMs = NEXT_DAY
  const out3 = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out3.attempted, 2)
  const st2 = JSON.parse(readFileSync(inviteStateFile(stateDir, "uid-a"), "utf8"))
  assert.equal(st2.cross.day, "2026-12-02")
  assert.equal(st2.cross.attempts, 1)
})

test("单轮整体 ≤3 次：4 个未兑换号只发 3 次", async () => {
  const { stateDir } = freshHome()
  const uids = ["uid-a", "uid-b", "uid-c", "uid-d"]
  const codes = ["CODEAAAA", "CODEBBBB", "CODECCCC", "CODEDDDD"]
  uids.forEach((u, i) => seedState(stateDir, u, { code: codes[i] }))
  const deps = makeDeps({ options: { cross_invite: true }, stateDir })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite(uids.map(credsOfUid))
  assert.equal(out.attempted, CROSS_INVITE_LIMITS.maxPerRun)
  assert.equal(out.attempted, 3)
  assert.equal(redeemCalls(deps.calls).length, 3)
  // 第 4 个号本轮没轮到：下一轮（同日）它自己的 attempts=0 仍可试
  const out2 = await inv.crossInvite(uids.map(credsOfUid))
  assert.equal(out2.attempted, 1, "只剩未兑换且当天没试过的第 4 个号")
  assert.equal(out2.redeemed, 1)
})

// ── 终态标记 ──────────────────────────────────────────────────────────

test("终态错误（不符合资格/无效码）：钉死不重试，换日也不再发", async () => {
  for (const [msg, reason] of [["账号不符合活动资格", "ineligible"], ["邀请码无效", "invalid_code"]]) {
    const { stateDir } = freshHome()
    seedState(stateDir, "uid-a", { code: "CODEAAAA" })
    seedState(stateDir, "uid-b", { code: "CODEBBBB" })
    let nowMs = FIXED_NOW
    const err = Object.assign(new Error(msg), { status: 200, bizCode: 1000 })
    const deps = makeDeps({ options: { cross_invite: true }, stateDir, redeemResult: err, now: () => nowMs })
    const inv = createInviteDumate(deps)
    const out = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
    assert.equal(out.attempted, 2)
    assert.equal(out.redeemed, 0)
    const st = JSON.parse(readFileSync(inviteStateFile(stateDir, "uid-a"), "utf8"))
    assert.equal(st.friend.CODEBBBB.terminal, true)
    assert.equal(st.friend.CODEBBBB.reason, reason)
    // 换日再跑：唯一源码已终态 → pickFor 跳过 → 零出站
    nowMs = NEXT_DAY
    const before = deps.calls.length
    const out2 = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
    assert.equal(out2.attempted, 0)
    assert.equal(deps.calls.length, before, "终态钉死，换日也不重试")
  }
})

test("服务端「已兑换」→ friendRedeemed 置位，后续任何码不再试", async () => {
  const { stateDir } = freshHome()
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  const err = Object.assign(new Error("该邀请码已兑换"), { status: 200, bizCode: 1000 })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir, redeemResult: err })
  const inv = createInviteDumate(deps)
  await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(readFriendRedeemed(stateDir, "uid-a"), true)
  assert.equal(readFriendRedeemed(stateDir, "uid-b"), true)
  const before = deps.calls.length
  const out2 = await inv.crossInvite([credsOfUid("uid-a"), credsOfUid("uid-b")])
  assert.equal(out2.skipped, "no_candidate")
  assert.equal(deps.calls.length, before)
})

// ── 缺省枚举：宿主 logins.json / plugin-auth.json 只读 ─────────────────

/** 写临时宿主配置：两个账号行 + auth 条目。 */
function seedHost(configDir, rows) {
  mkdirSync(configDir, { recursive: true })
  const logins = []
  const auth = {}
  for (const { uid, home, first, order } of rows) {
    logins.push({ agent: "plugin:dumate", home, ...(first ? { first: true } : {}), ...(order ? { order } : {}) })
    auth[home] = {
      type: "success",
      access: `cookie:bce-sessionid=fake-${uid}`,
      accountId: `测试号-${uid}`,
      uid,
      metadata: { kind: "cookie", bceAccountId: uid, source: "desktop", csrftoken: "fake-csrf" },
    }
  }
  writeFileSync(join(configDir, "logins.json"), JSON.stringify(logins))
  writeFileSync(join(configDir, "plugin-auth.json"), JSON.stringify(auth))
}

test("readLoggedInCreds：只认本 provider 行；first 优先排序；坏文件返回 []", () => {
  const { configDir } = freshHome()
  seedHost(configDir, [{ uid: "uid-a", home: "home-a" }, { uid: "uid-b", home: "home-b", first: true }])
  // 别的 provider 行 + 空 home 行不采纳
  const logins = JSON.parse(readFileSync(join(configDir, "logins.json"), "utf8"))
  logins.push({ agent: "plugin:other", home: "home-x" }, { agent: "plugin:dumate", home: "" })
  writeFileSync(join(configDir, "logins.json"), JSON.stringify(logins))
  const list = readLoggedInCreds("dumate", { configDir, credsOf })
  assert.equal(list.length, 2)
  assert.equal(list[0].uid, "uid-b", "first 行排最前")
  assert.equal(list[1].uid, "uid-a")
  assert.ok(list[0].cookieHeader.includes("bce-sessionid"))
  // 坏 JSON / 缺失 → []
  writeFileSync(join(configDir, "logins.json"), "{bad")
  assert.deepEqual(readLoggedInCreds("dumate", { configDir, credsOf }), [])
  assert.deepEqual(readLoggedInCreds("dumate", { configDir: join(configDir, "nope"), credsOf }), [])
  assert.deepEqual(readLoggedInCreds("", { configDir, credsOf }), [])
})

test("crossInvite 缺省 credsList：从宿主枚举（configDir 注入），双向互兑", async () => {
  const { stateDir, configDir } = freshHome()
  seedHost(configDir, [{ uid: "uid-a", home: "home-a" }, { uid: "uid-b", home: "home-b" }])
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
  const deps = makeDeps({ options: { cross_invite: true }, stateDir, configDir })
  const inv = createInviteDumate(deps)
  const out = await inv.crossInvite() // 不传列表 → 只读枚举
  assert.equal(out.redeemed, 2)
  assert.equal(readFriendRedeemed(stateDir, "uid-a"), true)
  assert.equal(readFriendRedeemed(stateDir, "uid-b"), true)
})

// ── checkin 接线：成功路径 best-effort，notes 汇总 ─────────────────────

test("checkin 集成：cross_invite 开 → message 含「互邀+2000」；关 → 零 redeem 出站", async () => {
  const { createCheckin } = await import("../src/checkin.mjs")
  const INFO = "/api/dumate/points/loginBonusInfo"
  const BONUS = "/api/dumate/points/loginBonus"
  for (const on of [true, false]) {
    const { stateDir, configDir } = freshHome()
    seedHost(configDir, [{ uid: "uid-a", home: "home-a" }, { uid: "uid-b", home: "home-b" }])
    seedState(stateDir, "uid-a", { code: "CODEAAAA" })
    seedState(stateDir, "uid-b", { code: "CODEBBBB" })
    const calls = []
    const issued = { totalTimes: 1, totalPoints: "300", hasIssued: true, signInDays: ["2026-12-01"] }
    const api = {
      get: async (path) => {
        calls.push({ method: "GET", path })
        if (path === INFO) return issued
        throw new Error(`unexpected GET ${path}`)
      },
      post: async (path, body) => {
        calls.push({ method: "POST", path, body })
        if (path === BONUS) return true
        if (path === INVITE_PATHS.redeem) return { notice: null }
        throw new Error(`unexpected POST ${path}`)
      },
    }
    const deps = {
      consoleApiFor: () => api,
      credsOf: () => credsOfUid("uid-a"),
      deviceId: "1|windows.x",
      option: (k) => (k === "cross_invite" ? on : false),
      riskProvider: { getForSubmit: async () => ({}) },
      tokenManager: { getBearer: async () => "b" },
      stateDir, configDir,
      now: () => FIXED_NOW,
    }
    deps.credsOf = credsOf
    // credsOf 需要真实 auth：getAuth 给 uid-a 的 auth 条目
    const authA = {
      access: "cookie:bce-sessionid=fake-uid-a",
      uid: "uid-a",
      metadata: { kind: "cookie", bceAccountId: "uid-a", source: "desktop", csrftoken: "fake-csrf" },
    }
    deps.invite = createInviteDumate(deps)
    const r = await createCheckin(deps)(async () => authA, "dumate")
    assert.equal(r.outcome, "claimed")
    const redeems = calls.filter((c) => c.path === INVITE_PATHS.redeem)
    if (on) {
      assert.ok(redeems.length >= 1, "开时至少当前号发起互邀")
      assert.match(r.message, /互邀\+2000/)
    } else {
      assert.equal(redeems.length, 0, "关时零 redeem 出站")
      assert.ok(!r.message.includes("互邀"))
    }
  }
})

test("checkin 集成：登录失效路径不触发互邀", async () => {
  const { createCheckin } = await import("../src/checkin.mjs")
  const INFO = "/api/dumate/points/loginBonusInfo"
  const { stateDir, configDir } = freshHome()
  seedHost(configDir, [{ uid: "uid-a", home: "home-a" }, { uid: "uid-b", home: "home-b" }])
  seedState(stateDir, "uid-a", { code: "CODEAAAA" })
  seedState(stateDir, "uid-b", { code: "CODEBBBB" })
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
    deviceId: "x", option: (k) => k === "cross_invite",
    riskProvider: { getForSubmit: async () => ({}) },
    tokenManager: { getBearer: async () => "b" },
    stateDir, configDir, now: () => FIXED_NOW,
  }
  deps.invite = createInviteDumate(deps)
  const authA = { access: "cookie:bce-sessionid=fake-uid-a", uid: "uid-a", metadata: { kind: "cookie", bceAccountId: "uid-a", source: "desktop" } }
  const r = await createCheckin(deps)(async () => authA, "dumate")
  assert.equal(r.outcome, "failed")
  assert.equal(calls.filter((c) => c.path === INVITE_PATHS.redeem).length, 0, "失效路径零互邀出站")
})