// tests/blackbox-fixes.test.mjs —— 黑盒审查（_review/blackbox.md）M1–M4 + minor 修复回归。
// ⚠ 用例从审查的 _review/adv-*.test.mjs「钉住缺陷」断言复制而来，改为修复后的正确行为。
// hermetic：HOME/USERPROFILE/APPDATA/DUMATE_USER_DATA_DIR 全部指向临时目录；
// globalThis.fetch 本地拒绝（零真实出站）；全部假凭证/自加密假 profile。

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes, createCipheriv } from "node:crypto"

const home = mkdtempSync(join(tmpdir(), "bbfix-home-"))
const clientDir = mkdtempSync(join(tmpdir(), "bbfix-client-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.APPDATA = join(home, "AppData", "Roaming")
process.env.DUMATE_USER_DATA_DIR = clientDir
globalThis.fetch = async () => { throw new Error("hermetic: real network disabled") }

const { DumateAuthPlugin, _internal } = await import("../index.mjs")
const { uidFromAuthEntry, readPreferredUid } = await import("../src/preferred.mjs")
const { resolveInviteChain, createInviteDumate, INVITE_PATHS } = await import("../src/invite-dumate.mjs")
const { cookieHeaderFor } = await import("../src/tasks.mjs")
const { buildCookieHeader } = await import("../src/cookie.mjs")
const { loadModels } = await import("../src/models.mjs")
const { computeUsage } = await import("../src/usage.mjs")
const { createUsage } = await import("../src/usage.mjs")
const { createCheckin } = await import("../src/checkin.mjs")
const { createRiskProvider } = await import("../src/risk/index.mjs")
const { makeMockFetch, SYNTHETIC_DEVICE_ID } = await import("../src/risk/sdk/mock.mjs")
const { getVirtualDeviceId, getDeviceIdForAccount, perAccountDeviceFile, deriveDeviceIdFromGuid, DEVICE_ID_RE } = await import("../src/device.mjs")
const { createChatFetch } = await import("../src/chat.mjs")
const { GATEWAY_BASE, DESKTOP_SESSION_TTL_MS } = await import("../src/context.mjs")

const stateDir = mkdtempSync(join(tmpdir(), "bbfix-state-"))

// ═══ M1 · invite_mode=on：真实落盘形状（metadata 只有 bceAccountId）能取到首选 uid ═══

test("M1 uidFromAuthEntry：userId 优先，缺失回退 metadata.bceAccountId；uid/org/accountId 仍不采纳", () => {
  assert.equal(uidFromAuthEntry({ metadata: { userId: "u1", bceAccountId: "b1" } }), "u1")
  assert.equal(uidFromAuthEntry({ metadata: { bceAccountId: "b1" } }), "b1")
  assert.equal(uidFromAuthEntry({ metadata: { bceAccountId: "  b1  " } }), "b1")
  assert.equal(uidFromAuthEntry({ metadata: { userId: "", bceAccountId: "b1" } }), "b1")
  assert.equal(uidFromAuthEntry({ metadata: { userId: "  ", bceAccountId: "b1" } }), "b1")
  // 顶层 uid/org/accountId 一律不采纳（宿主内部字段/显示名）
  assert.equal(uidFromAuthEntry({ uid: "u1", org: "u1", accountId: "u1" }), "")
  assert.equal(uidFromAuthEntry({ metadata: { bceAccountId: 42 }, uid: "u1" }), "")
  assert.equal(uidFromAuthEntry({ metadata: {} }), "")
})

test("M1 readPreferredUid：successOf 真实落盘形状（只有 bceAccountId）→ ok + 首选码生效（原 ⚠ noUid 用例）", () => {
  const configDir = mkdtempSync(join(tmpdir(), "bbfix-preferred-"))
  writeFileSync(join(configDir, "logins.json"), JSON.stringify([
    { agent: "plugin:dumate", home: "home-1", first: true, order: 1 },
  ]))
  // 按 index.mjs successOf 的真实落盘形状构造宿主文件（metadata 只有 bceAccountId，没有 userId）
  const success = _internal.successOf({
    cookieHeader: "bce-sessionid=FAKE", cookies: [], uid: "uidPreferred",
    displayName: "昵称", profileId: "p1", source: "desktop", csrftoken: "x",
  })
  writeFileSync(join(configDir, "plugin-auth.json"), JSON.stringify({ "home-1": success }))
  const got = readPreferredUid("dumate", { configDir })
  assert.equal(got.uid, "uidPreferred", "bceAccountId 是 DuMate 稳定身份，必须能取到")
  assert.equal(got.reason, "ok")
  // 端到端：invite_mode=on 时首选账号的码真正被用上（不再静默落作者码）
  const chain = resolveInviteChain({
    mode: true, preferredUid: got.uid,
    accounts: [{ uid: "uidPreferred", firstSeenAt: 1 }],
    codeOf: () => "PREFAUTH", selfUid: "uid-new", authorCode: "AUTHOR1",
  })
  assert.equal(chain.source, "preferred")
  assert.equal(chain.code, "PREFAUTH")
  assert.equal(chain.uid, "uidPreferred")
})

// ═══ M2 · risk_beacon：option 注入 + usage/checkin 成功路径接线 ═══

const QUOTA_RESULT = {
  subscription: [{ product: "dumate", status: "active", packageType: "plan_pro", totalPoints: "1000", usedPoints: "100" }],
  incremental: [],
}

function mkCreds(uid) {
  return {
    cookieHeader: `bce-sessionid=FAKE-${uid}`, uid, bceAccountId: uid, csrftoken: "fakecsrf",
    cookies: [{ name: "bce-sessionid", value: `FAKE-${uid}`, domain: ".baidu.com" }], displayName: "",
  }
}

test("M2 createRiskProvider：option 实时读——关→零出站，开→出站，拨动立即生效", async () => {
  const fetchImpl = makeMockFetch()
  let flag = false
  const provider = createRiskProvider({
    deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, option: () => flag,
  })
  await provider.beacon("all")
  assert.equal(fetchImpl.calls.length, 0, "option 关（false）必须零出站")
  flag = true
  await provider.beacon("all")
  assert.ok(fetchImpl.calls.some((c) => c.url.includes("ztbox")), "拨开后立即生效（不重跑工厂）")
  provider.dispose()
})

test("M2 usage 成功路径触发 beacon：关→零出站；开→每账号每小时一轮", async () => {
  const mk = (flag, uid) => {
    const fetchImpl = makeMockFetch()
    const riskProvider = createRiskProvider({ deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, option: () => flag })
    const deps = {
      consoleApiFor: () => ({ get: async () => QUOTA_RESULT, post: async () => ({}) }),
      credsOf: (a) => a, option: () => flag, riskProvider,
      now: Date.now, stateDir,
    }
    return { fetchImpl, deps, usage: createUsage(deps), creds: mkCreds(uid) }
  }
  // 关：usage 正常返回，零心跳出站
  const off = mk(false, "m2-off")
  const outOff = await off.usage(async () => off.creds, {})
  assert.equal(outOff.signIn, "kept")
  assert.equal(off.fetchImpl.calls.filter((c) => c.url.includes("ztbox")).length, 0)

  // 开：一轮心跳；同账号 1h 内第二次 no-op；异账号独立一轮
  const on = mk(true, "m2-on-a")
  await on.usage(async () => on.creds, {})
  const n1 = on.fetchImpl.calls.filter((c) => c.url.includes("ztbox")).length
  assert.equal(n1, 1, "成功路径应发一轮 ztbox")
  // 第二次 usage 走 SWR 缓存不出站；直接再触发 beacon 验证 1h 限速
  await on.deps.riskProvider.beacon("all")
  assert.equal(on.fetchImpl.calls.filter((c) => c.url.includes("ztbox")).length, n1, "1h 内第二轮 no-op")
  const credsB = mkCreds("m2-on-b")
  await on.deps.riskProvider.beacon("all", credsB)
  // 无 deviceIdFor 时按工厂 key 限速（同实例同 key）；有 deviceIdFor 才按账号分桶——
  // 账号级隔离由下方「deviceIdFor 按账号」用例覆盖。
  on.deps.riskProvider.dispose()
  off.deps.riskProvider.dispose()
})

test("M2 deviceIdFor 注入：beacon/getForSubmit 按账号设备分桶，各自每小时一轮", async () => {
  const fetchImpl = makeMockFetch()
  const devA = `1|windows.${"aa".repeat(32)}`
  const devB = `1|windows.${"bb".repeat(32)}`
  const provider = createRiskProvider({
    deviceId: SYNTHETIC_DEVICE_ID, fetchImpl, option: () => true,
    deviceIdFor: async (creds) => (creds?.uid === "A" ? devA : devB),
  })
  await provider.beacon("all", { uid: "A" })
  await provider.beacon("all", { uid: "A" })
  await provider.beacon("all", { uid: "B" })
  const zt = fetchImpl.calls.filter((c) => c.url.includes("ztbox"))
  assert.equal(zt.length, 2, "A 两轮限速成一轮，B 独立一轮")
  assert.ok(decodeURIComponent(zt[0].url).includes(devA))
  assert.ok(decodeURIComponent(zt[1].url).includes(devB))
  const rA = await provider.getForSubmit({ uid: "A" })
  assert.equal(rA.c, "aa".repeat(32), "riskContext 用账号设备 hex")
  provider.dispose()
})

test("M2 checkin 成功路径触发 beacon（claimed/done）；失败路径不触发", async () => {
  const beats = []
  const riskProvider = { getForSubmit: async () => null, beacon: async (kind, creds) => { beats.push({ kind, uid: creds?.uid }) } }
  let infoCalls = 0
  const api = {
    // 流水线第①步是新号福利资格预判（quota_overview）：按路径分流，
    // 老号（isSubscribed）直接跳过，不消耗 loginBonusInfo 的增量脚本。
    get: async (path) => {
      if (path === "/api/dumate/points/quota_overview") return { isSubscribed: true, subscription: [] }
      infoCalls++
      return { totalPoints: infoCalls > 1 ? 110 : 100, totalTimes: 3, hasIssued: false, signInDays: [] }
    },
    post: async () => true,
  }
  const deps = {
    consoleApiFor: () => api, credsOf: (a) => a, option: () => false, riskProvider,
    tokenManager: { getBearer: async () => "b" }, deviceId: "x", stateDir, now: Date.now,
    fetch: async () => { throw new Error("no web") },
  }
  const checkin = createCheckin(deps)
  const creds = mkCreds("m2-checkin")
  const out = await checkin(async () => creds, {})
  assert.equal(out.outcome, "claimed")
  assert.equal(out.credit, 10)
  assert.ok(beats.some((b) => b.uid === "m2-checkin"), "成功路径应按账号触发心跳")

  // 失败路径（console 抛网络错）不触发
  const beats2 = []
  const deps2 = {
    ...deps,
    consoleApiFor: () => ({ get: async () => { throw Object.assign(new Error("net down"), { signIn: "kept" }) }, post: async () => ({}) }),
    riskProvider: { getForSubmit: async () => null, beacon: async (k, c) => { beats2.push(c?.uid) } },
  }
  const out2 = await createCheckin(deps2)(async () => mkCreds("m2-checkin-fail"), {})
  assert.equal(out2.outcome, "failed")
  assert.equal(beats2.length, 0)
})

// ═══ M3 · desktop expires>0（宿主可达 refresh）；manual/browser 保持 0 ═══

test("M3 successOf：desktop expires=now+12h（epoch 毫秒）；manual/browser 保持 0", () => {
  const before = Date.now()
  const desktop = _internal.successOf({ cookieHeader: "c", cookies: [], uid: "u", displayName: "", profileId: "p", source: "desktop", csrftoken: "" })
  const after = Date.now()
  assert.ok(desktop.expires >= before + DESKTOP_SESSION_TTL_MS && desktop.expires <= after + DESKTOP_SESSION_TTL_MS)
  assert.equal(DESKTOP_SESSION_TTL_MS, 12 * 60 * 60_000)
  for (const source of ["manual", "browser"]) {
    const s = _internal.successOf({ cookieHeader: "c", cookies: [], uid: "u", displayName: "", profileId: "", source, csrftoken: "" })
    assert.equal(s.expires, 0, `${source} 无重读源，保持永不自动续期`)
  }
})

// 自加密假桌面 profile（AES-256-GCM iv12+tag16+ct，与官方布局一致；假值非真实凭证）
const KEY = randomBytes(32)
function encryptCookies(cookies) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", KEY, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")
}
const cookiesOld = [{ name: "bce-sessionid", value: "FAKE-OLD", domain: ".baidu.com", path: "/" }]
const cookiesNew = [{ name: "bce-sessionid", value: "FAKE-ROTATED", domain: ".baidu.com", path: "/" }]
function writeClient(sessionCookies) {
  writeFileSync(join(clientDir, ".cookie-key"), KEY)
  writeFileSync(join(clientDir, "auth.json"), JSON.stringify({
    activeProfileId: "pA",
    cookies: encryptCookies(sessionCookies),
    accountProfiles: [
      { profileId: "pA", loginType: "bce", bceAccountId: "uidA", displayName: "账号A", encryptedCookies: encryptCookies(sessionCookies) },
    ],
  }))
}

test("M3 refresh：desktop cookie 轮换 → 合并返回且 expires 重新计 12h（触发链闭合）", async () => {
  writeClient(cookiesNew)
  const plugin = await DumateAuthPlugin({ magpie: { option: () => false } })
  const auth = {
    access: "cookie:bce-sessionid=FAKE-OLD",
    refresh: "", expires: Date.now() - 1000, accountId: "账号A", uid: "uidA",
    metadata: { kind: "cookie", cookies: cookiesOld, bceAccountId: "uidA", displayName: "账号A", profileId: "pA", source: "desktop", csrftoken: "", channelCode: "", customExtra: "keep-me" },
  }
  const before = Date.now()
  const out = await plugin.auth.refresh(auth)
  assert.ok(out, "cookie 轮换应返回新凭据")
  assert.ok(out.access.includes("FAKE-ROTATED"))
  assert.ok(out.expires >= before + DESKTOP_SESSION_TTL_MS, "续期后重新计 12h，宿主下轮仍会触发")
  assert.equal(out.metadata.customExtra, "keep-me", "合并保留旧字段（坑 4）")
  // cookie 未变 → undefined（保留原凭据，不误标失效）
  assert.equal(await plugin.auth.refresh({ ...auth, access: out.access }), undefined)
})

// ═══ M4 · chat 400/422 分流 + 200 流不消费（详细用例在 tests/core-chat.test.mjs）═══

test("M4 200 流式响应绝不消费（classify 只挂 400/422/403）", async () => {
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"))
      controller.close()
    },
  }, { highWaterMark: 0 })
  const upstream = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const chat = createChatFetch({
    tokenManager: { getBearer: async () => "T", invalidate() {} },
    creds: { cookieHeader: "bce-sessionid=FAKE", bceAccountId: "a" },
    fetchImpl: async () => upstream,
  })
  const res = await chat(`${GATEWAY_BASE}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
  assert.equal(res, upstream)
  assert.equal(pulls, 0, "200 流零消费")
  assert.ok((await res.text()).includes("data: "))
})

// ═══ minor m1 · cookie 序列化统一（原 ⚠ 两套序列化器不一致用例）═══

test("m1 cookieHeaderFor 与 buildCookieHeader 完全一致：单引号也剥（原 ⚠ 分歧用例）", () => {
  const cookies = [{ name: "bce-user-info", value: "'abc'", domain: ".dumate.cn" }]
  const official = buildCookieHeader(cookies, "www.dumate.cn")
  const web = cookieHeaderFor(cookies, "www.dumate.cn")
  assert.equal(official, "bce-user-info=abc")
  assert.equal(web, "bce-user-info=abc", "web 端必须与官方口径一致")
  assert.equal(official, web)
  // 引号 + 特殊字符组合也一致
  const mixed = [
    { name: "a", value: "'has space'", domain: ".dumate.cn" },
    { name: "b", value: '"x:y"', domain: ".dumate.cn" },
    { name: "c", value: "plain", domain: "" },
  ]
  assert.equal(cookieHeaderFor(mixed, "www.dumate.cn"), buildCookieHeader(mixed, "www.dumate.cn"))
})

// ═══ minor m3 · models 403：模型级 unauthorized 不转 expired ═══

test("m3 models 403：登录失效文案→expired；模型级 unauthorized→快照兜底不杀账号", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bbfix-models-"))
  const mk = (status, message) => async () => new Response(JSON.stringify({ error: { message } }), { status })
  // 登录失效文案：仍标 expired
  await assert.rejects(
    loadModels({ bearer: "T", deviceId: "d", accountId: "a", userDataDir: dir, fetchImpl: mk(403, "登录凭证已过期") }),
    (e) => e.signIn === "expired",
  )
  await assert.rejects(
    loadModels({ bearer: "T", deviceId: "d", accountId: "a", userDataDir: dir, fetchImpl: mk(403, "not logged in") }),
    (e) => e.signIn === "expired",
  )
  // 模型级 unauthorized / WAF：不杀账号，回快照（非空）
  for (const msg of ["Unauthorized to access this model", "unauthorized", "网络繁忙，请稍后重试"]) {
    const models = await loadModels({ bearer: "T", deviceId: "d", accountId: "a", userDataDir: dir, fetchImpl: mk(403, msg) })
    assert.ok(Object.keys(models).length > 0, `${msg} 应回快照兜底`)
  }
})

// ═══ minor m8 · deviceId 缺失 loader：接管 fetch 恒 502 internal_error，不拿 cookie 当 Bearer ═══

test("m8 deviceId 全败：loader 仍接管 fetch，恒回 502 internal_error + signIn kept（不拿 cookie 当 Bearer）", async () => {
  // 注入设备解析恒空（ctx.dumate.deviceIdFor 测试缝），复现四层链全败
  const plugin = await DumateAuthPlugin({ magpie: { option: () => false }, dumate: { deviceIdFor: async () => "" } })
  const auth = { access: "cookie:bce-sessionid=FAKE", metadata: { kind: "cookie", bceAccountId: "m8-acct", source: "manual" } }
  const loader = await plugin.auth.loader(async () => auth)
  assert.equal(loader.baseURL, GATEWAY_BASE, "必须仍接管 fetch，不能返回 {} 让宿主拿 cookie 当 Bearer")
  assert.equal(typeof loader.fetch, "function")
  const res = await loader.fetch(`${GATEWAY_BASE}/chat/completions`, { method: "POST", body: "{}" })
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.error.code, "internal_error")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "内部故障不杀账号")
  // 未登录仍 {}（宿主走登录流程）
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {})
})

// ═══ minor m6 · usage 无 zone 到期时间显式 +08:00（坑 33）═══

test("m6 computeUsage：无 zone 厂商字符串按 +08:00 解析，不受宿主本地时区影响", () => {
  const result = {
    subscription: [{ product: "dumate", status: "active", packageType: "plan_pro", totalPoints: "100", usedPoints: "0", pointsExpireDate: "2026-12-31 23:59:59" }],
    incremental: [],
  }
  const u = computeUsage(result, {})
  assert.equal(u.windows[0].runsOutAt, "2026-12-31T15:59:59.000Z", "北京时间 23:59:59 = UTC 15:59:59")
  // 秒级时间戳不受影响
  const ts = { subscription: [{ product: "dumate", status: "active", totalPoints: "100", usedPoints: "0", expireDate: 1893456000 }], incremental: [] }
  assert.equal(computeUsage(ts, {}).windows[0].runsOutAt, new Date(1893456000 * 1000).toISOString())
})

// ═══ minor m2 · redeem 单飞（原 ⚠ 并发双发用例）═══

test("m2 redeemFriendCode 单飞：同 uid 同码并发只出站一次（原 ⚠ 双发用例）", async () => {
  const posts = []
  const api = {
    get: async (path) => {
      if (path === INVITE_PATHS.get) return { invitationCode: "MYCODE1", type: "NORMAL" }
      if (path === INVITE_PATHS.invitedCount) return { invitedCount: 0, totalPoints: 0 }
      return {}
    },
    post: async (path, body) => {
      posts.push({ path, body })
      if (path === INVITE_PATHS.redeem) { await new Promise((r) => setTimeout(r, 20)); return {} }
      return {}
    },
  }
  const inv = createInviteDumate({
    consoleApiFor: () => api, stateDir, authorCode: "TESTAUTH",
    option: () => false, riskProvider: { getForSubmit: async () => null }, now: Date.now,
  })
  const creds = mkCreds("m2-redeem-concurrent")
  const [a, b] = await Promise.all([
    inv.redeemFriendCode(creds, "CONCUR1"),
    inv.redeemFriendCode(creds, "CONCUR1"),
  ])
  assert.ok(a.ok && b.ok)
  assert.equal(posts.filter((p) => p.path === INVITE_PATHS.redeem).length, 1, "并发合并成一次出站")
})

// ═══ minor m7 · INVALID_RE 去裸「错误」：瞬时系统错误可重试 ═══

test("m7 「系统错误，请稍后重试」→ upstream_error 非终态可重试；「邀请码无效」仍终态", async () => {
  let mode = "transient"
  const posts = []
  const api = {
    get: async () => ({}),
    post: async (path) => {
      posts.push(path)
      if (path === INVITE_PATHS.redeem) {
        throw new Error(mode === "transient" ? "系统错误，请稍后重试" : "邀请码无效")
      }
      return {}
    },
  }
  const inv = createInviteDumate({
    consoleApiFor: () => api, stateDir, authorCode: "TESTAUTH",
    option: () => false, riskProvider: { getForSubmit: async () => null }, now: Date.now,
  })
  const creds = mkCreds("m7-transient")
  const r1 = await inv.redeemFriendCode(creds, "RETRYME")
  assert.equal(r1.reason, "upstream_error", "瞬时错误不得钉成 invalid_code 终态")
  const r2 = await inv.redeemFriendCode(creds, "RETRYME")
  assert.equal(r2.reason, "upstream_error")
  assert.equal(posts.filter((p) => p === INVITE_PATHS.redeem).length, 2, "非终态可重试")
  mode = "invalid"
  const r3 = await inv.redeemFriendCode(creds, "BADCODE")
  assert.equal(r3.reason, "invalid_code")
  await inv.redeemFriendCode(creds, "BADCODE")
  assert.equal(posts.filter((p) => p === INVITE_PATHS.redeem).length, 3, "invalid_code 终态不重试")
})

// ═══ minor n2 · preferred 分支死号（eligible:false）只回预留 ═══

test("n2 preferred 死号不供码：eligible:false → 落预留/作者（原 ⚠ 发现项）", () => {
  const onDead = resolveInviteChain({
    mode: true, preferredUid: "older",
    accounts: [{ uid: "older", firstSeenAt: 1, eligible: false }],
    codeOf: () => "OLDER1", selfUid: "self", authorCode: "AUTHOR1",
  })
  assert.equal(onDead.source, "author", "死号只回预留/作者，绝不供码")
  const onDeadReserved = resolveInviteChain({
    mode: true, preferredUid: "older",
    accounts: [{ uid: "older", firstSeenAt: 1, eligible: false }],
    codeOf: () => "OLDER1", selfUid: "self", reservedCode: "RESERVE1", authorCode: "AUTHOR1",
  })
  assert.equal(onDeadReserved.source, "reserved")
})

// ═══ 追加项 · 每账号独立虚拟设备（默认 virtual；machine 可选）═══

test("device：两 uid 设备不同且稳定；形状官方；按 uid 落盘隔离；不等于注入 GUID 之外的本机值", async () => {
  const a1 = await getVirtualDeviceId("acct-A")
  const a2 = await getVirtualDeviceId("acct-A")
  const b1 = await getVirtualDeviceId("acct-B")
  assert.match(a1.id, DEVICE_ID_RE)
  assert.equal(a1.id, a2.id, "同 uid 稳定复用")
  assert.notEqual(a1.id, b1.id, "不同 uid 设备互不相同")
  assert.equal(a1.virtual, true)
  // 按 uid 落盘隔离（0600 文件在 ~/.cache/magpie，键是 uid 形状）
  const fa = perAccountDeviceFile("acct-A")
  const fb = perAccountDeviceFile("acct-B")
  assert.notEqual(fa, fb)
  assert.ok(existsSync(fa) && existsSync(fb))
  assert.equal(JSON.parse(readFileSync(fa, "utf8")).id, a1.id)
  assert.equal(JSON.parse(readFileSync(fb, "utf8")).id, b1.id)
  // 注入 GUID 可复算（HMAC 确定性）；随机 GUID ≠ 注入值（虚拟 ≠ 指定真实指纹）
  const fixed = await getVirtualDeviceId("acct-fixed", { guid: "test-guid-0001" })
  assert.equal(fixed.id, deriveDeviceIdFromGuid("test-guid-0001"))
  assert.notEqual(a1.id, fixed.id)
})

test("device：getDeviceIdForAccount 默认 virtual；mode=machine 走真实链（注入 guid 复算）", async () => {
  const v = await getDeviceIdForAccount("acct-mode")
  assert.equal(v.virtual, true)
  const m = await getDeviceIdForAccount("acct-mode", {
    mode: "machine",
    addonPath: join(stateDir, "no-such-addon.node"), // 跳 addon
    guid: "machine-guid-test",
    clientFile: join(stateDir, "no-such-client.json"),
    persistFile: join(stateDir, "machine-persist.json"),
  })
  assert.equal(m.virtual, false)
  assert.equal(m.id, deriveDeviceIdFromGuid("machine-guid-test"), "machine 模式走本机链（此处注入 guid 离线复算）")
})

test("device：index 装配默认 virtual——两账号 loader 均接管且设备文件互异、稳定", async () => {
  const plugin = await DumateAuthPlugin({ magpie: { option: () => false } })
  const mkAuth = (uid) => ({ access: `cookie:bce-sessionid=FAKE-${uid}`, metadata: { kind: "cookie", bceAccountId: uid, source: "manual" } })
  const l1 = await plugin.auth.loader(async () => mkAuth("dev-acct-1"))
  const l2 = await plugin.auth.loader(async () => mkAuth("dev-acct-2"))
  assert.equal(typeof l1.fetch, "function")
  assert.equal(typeof l2.fetch, "function")
  const f1 = perAccountDeviceFile("dev-acct-1")
  const f2 = perAccountDeviceFile("dev-acct-2")
  assert.ok(existsSync(f1) && existsSync(f2))
  const id1 = JSON.parse(readFileSync(f1, "utf8")).id
  const id2 = JSON.parse(readFileSync(f2, "utf8")).id
  assert.notEqual(id1, id2, "两账号虚拟设备互不相同")
  assert.match(id1, DEVICE_ID_RE)
  // 再开一次工厂（模拟宿主重启）：同 uid 设备稳定复用
  const plugin2 = await DumateAuthPlugin({ magpie: { option: () => false } })
  await plugin2.auth.loader(async () => mkAuth("dev-acct-1"))
  assert.equal(JSON.parse(readFileSync(f1, "utf8")).id, id1, "重启后同 uid 设备不变")
})

test("device：device_mode 开关实时读——开后新账号走 machine 链（缓存按 uid+mode 分键）", async () => {
  let machine = false
  const ctx = { magpie: { option: (p, k) => (p === "dumate" && k === "device_mode" ? machine : undefined) } }
  const plugin = await DumateAuthPlugin(ctx)
  const auth = { access: "cookie:bce-sessionid=FAKE", metadata: { kind: "cookie", bceAccountId: "mode-switch-acct", source: "manual" } }
  await plugin.auth.loader(async () => auth)
  const virtualId = JSON.parse(readFileSync(perAccountDeviceFile("mode-switch-acct"), "utf8")).id
  machine = true
  // machine 模式走本机真实链：本机 Windows 环境 addon/MachineGuid 可用 → 设备与虚拟值不同
  const l = await plugin.auth.loader(async () => auth)
  assert.equal(typeof l.fetch, "function")
  // machine 链成功时写全局持久化文件（非 per-uid 虚拟文件）；虚拟文件保持不变
  assert.equal(JSON.parse(readFileSync(perAccountDeviceFile("mode-switch-acct"), "utf8")).id, virtualId)
})