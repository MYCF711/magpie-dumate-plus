// tests/core-token.test.mjs —— token 单飞缓存 / TTL / 401 清 / host 切换纪律
// 全部离线 mock fetch；假凭证。

import test from "node:test"
import assert from "node:assert/strict"

import { createTokenManager } from "../src/token.mjs"
import { CONSOLE_BASE, WEB_BASES, TOKEN_LEAD_MS } from "../src/context.mjs"

const CREDS_A = { cookieHeader: "bce-sessionid=FAKE-A", csrftoken: "csrf-a", bceAccountId: "acct-a" }
const CREDS_B = { cookieHeader: "bce-sessionid=FAKE-B", csrftoken: "csrf-b", bceAccountId: "acct-b" }
const DEVICE = `1|windows.${"ef".repeat(32)}`

function tokenRes(token, expiredAt) {
  return new Response(
    JSON.stringify({ logId: "x", code: 0, message: "", success: true, result: { token, expired_at: expiredAt } }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function mockFetch(queue) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (typeof next === "function") return next(url, init)
    return next
  }
  impl.calls = calls
  return impl
}

const future = () => new Date(Date.now() + 24 * 3600_000).toISOString()

test("getBearer：换取 token 并缓存（第二次不打网络）", async () => {
  const f = mockFetch([tokenRes("TOKEN-1", future()), tokenRes("TOKEN-2", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  assert.equal(await tm.getBearer(CREDS_A), "TOKEN-1")
  assert.equal(await tm.getBearer(CREDS_A), "TOKEN-1")
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, `${CONSOLE_BASE}/api/dumate/app/token/get`)
  assert.equal(f.calls[0].init.headers["X-Dumate-Device-Id"], DEVICE)
})

test("TTL：expired_at - 5min；已进入提前量的 token 立即重取", async () => {
  const almostExpired = new Date(Date.now() + TOKEN_LEAD_MS - 60_000).toISOString()
  const f = mockFetch([tokenRes("OLD", almostExpired), tokenRes("NEW", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  assert.equal(await tm.getBearer(CREDS_A), "OLD")
  assert.equal(await tm.getBearer(CREDS_A), "NEW")
  assert.equal(f.calls.length, 2)
})

test("TTL：无 expired_at 回退 1h（缓存生效）", async () => {
  const f = mockFetch([tokenRes("NOEXP", undefined), tokenRes("AGAIN", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  assert.equal(await tm.getBearer(CREDS_A), "NOEXP")
  assert.equal(await tm.getBearer(CREDS_A), "NOEXP")
  assert.equal(f.calls.length, 1)
})

test("单飞：并发 getBearer 只打一次网络", async () => {
  let release
  const gate = new Promise((r) => (release = r))
  const f = mockFetch([
    async () => {
      await gate
      return tokenRes("SHARED", future())
    },
    tokenRes("SECOND", future()),
  ])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  const p1 = tm.getBearer(CREDS_A)
  const p2 = tm.getBearer(CREDS_A)
  release()
  assert.equal(await p1, "SHARED")
  assert.equal(await p2, "SHARED")
  assert.equal(f.calls.length, 1)
})

test("invalidate：清缓存后重取", async () => {
  const f = mockFetch([tokenRes("T1", future()), tokenRes("T2", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  await tm.getBearer(CREDS_A)
  tm.invalidate(CREDS_A)
  assert.equal(await tm.getBearer(CREDS_A), "T2")
  assert.equal(f.calls.length, 2)
})

test("按 cookieFingerprint 隔离：两个账号两把缓存", async () => {
  const f = mockFetch([tokenRes("TA", future()), tokenRes("TB", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  assert.equal(await tm.getBearer(CREDS_A), "TA")
  assert.equal(await tm.getBearer(CREDS_B), "TB")
  assert.equal(await tm.getBearer(CREDS_A), "TA")
  assert.equal(f.calls.length, 2)
})

test("console 401 → signIn expired，不切 host", async () => {
  const f = mockFetch([
    new Response(JSON.stringify({ code: 10001, message: "登录凭证已过期", success: false }), { status: 200 }),
    tokenRes("SHOULD-NOT", future()),
  ])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  await assert.rejects(tm.getBearer(CREDS_A), (e) => e.signIn === "expired")
  assert.equal(f.calls.length, 1)
})

test("网络错误 → 切 www.dumate.cn；5xx 也切", async () => {
  const f = mockFetch([new TypeError("fetch failed"), tokenRes("WEB", future())])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  assert.equal(await tm.getBearer(CREDS_A), "WEB")
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls[1].url.startsWith(WEB_BASES[0]))

  const f2 = mockFetch([
    new Response("boom", { status: 503 }),
    tokenRes("WEB2", future()),
  ])
  const tm2 = createTokenManager({ fetchImpl: f2, deviceId: DEVICE })
  assert.equal(await tm2.getBearer(CREDS_A), "WEB2")
  assert.ok(f2.calls[1].url.startsWith(WEB_BASES[0]))
})

test("429 / 403 不切 host", async () => {
  for (const status of [429, 403]) {
    const f = mockFetch([
      new Response(JSON.stringify({ code: status, message: "no" }), { status }),
      tokenRes("SHOULD-NOT", future()),
    ])
    const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
    await assert.rejects(tm.getBearer(CREDS_A))
    assert.equal(f.calls.length, 1, `status ${status}`)
  }
})

test("无 Cookie → sign_in_required + expired", async () => {
  const tm = createTokenManager({ fetchImpl: mockFetch([]), deviceId: DEVICE })
  await assert.rejects(tm.getBearer({}), (e) => e.signIn === "expired" && e.code === "sign_in_required")
})

test("失败后不残留 in-flight：下次调用重试", async () => {
  const f = mockFetch([
    new TypeError("net down"), new TypeError("net down"),
    new TypeError("net down"), new TypeError("net down"),
    tokenRes("OK", future()),
  ])
  const tm = createTokenManager({ fetchImpl: f, deviceId: DEVICE })
  await assert.rejects(tm.getBearer(CREDS_A))
  await assert.rejects(tm.getBearer(CREDS_A))
  assert.equal(await tm.getBearer(CREDS_A), "OK")
  assert.equal(f.calls.length, 5)
})