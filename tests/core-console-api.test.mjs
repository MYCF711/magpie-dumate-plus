// tests/core-console-api.test.mjs —— console 头集合 / 信封 / 失效路由 / Set-Cookie 合并
//
// 全部离线 mock fetch；假凭证（FAKE-*）。断言按抓包原样头集合与上游报告 c/h 节。

import test from "node:test"
import assert from "node:assert/strict"

import {
  createConsoleApi,
  consoleHeaders,
  readConsoleResponse,
  mergeSetCookies,
  fetchUserInfo,
  messageText,
} from "../src/console-api.mjs"
import { CONSOLE_BASE, DESKTOP_UA, CLIENT_VERSION, CHANNEL } from "../src/context.mjs"

const CREDS = {
  cookieHeader: "BAIDUID=FAKE; bce-sessionid=FAKE-SESSION",
  csrftoken: "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789",
  deviceId: `1|windows.${"cd".repeat(32)}`,
}

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

function okEnvelope(result) {
  return jsonRes({ logId: "fake-log", code: 0, message: "", success: true, result })
}

/** 记录调用并依次返回预设响应（Error 实例则 reject）。 */
function mockFetch(queue) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (typeof next === "function") return next(url, init)
    return next ?? okEnvelope({})
  }
  impl.calls = calls
  return impl
}

test("consoleHeaders：抓包原样头集合", () => {
  const h = consoleHeaders(CREDS)
  assert.equal(h["Cookie"], CREDS.cookieHeader)
  assert.equal(h["csrftoken"], CREDS.csrftoken)
  assert.equal(h["Content-Type"], "application/json")
  assert.equal(h["X-Requested-With"], "XMLHttpRequest")
  assert.equal(h["Origin"], CONSOLE_BASE)
  assert.equal(h["Referer"], `${CONSOLE_BASE}/`)
  assert.equal(h["dumate-version"], CLIENT_VERSION)
  assert.equal(h["X-Dumate-Client-Type"], "desktop")
  assert.equal(h["X-Dumate-Device-Id"], CREDS.deviceId)
  assert.equal(h["X-Dumate-Channel"], CHANNEL)
  assert.equal(h["User-Agent"], DESKTOP_UA)
  assert.equal(h["Accept-Language"], "zh-CN")
  // 无 csrftoken 时不带头（而不是带空值）
  assert.equal("csrftoken" in consoleHeaders({ ...CREDS, csrftoken: "" }), false)
})

test("get：成功返回 result；query 拼接；redirect manual", async () => {
  const f = mockFetch([okEnvelope({ token: "FAKE-TOKEN" })])
  const api = createConsoleApi({ ...CREDS, fetchImpl: f })
  const result = await api.get("/api/dumate/app/token/get", { a: "1" })
  assert.deepEqual(result, { token: "FAKE-TOKEN" })
  assert.equal(f.calls[0].url, `${CONSOLE_BASE}/api/dumate/app/token/get?a=1`)
  assert.equal(f.calls[0].init.redirect, "manual")
  assert.equal(f.calls[0].init.method, "GET")
})

test("post：JSON 体", async () => {
  const f = mockFetch([okEnvelope({ claimed: true })])
  const api = createConsoleApi({ ...CREDS, fetchImpl: f })
  await api.post("/api/dumate/points/loginBonus", {})
  assert.equal(f.calls[0].init.method, "POST")
  assert.equal(f.calls[0].init.body, "{}")
})

test("post：缺省 body = 无 body（membership/activate 确证口径）；显式 {} 仍发 \"{}\"", async () => {
  const f = mockFetch([okEnvelope({ status: "activated", points: 5000 }), okEnvelope({})])
  const api = createConsoleApi({ ...CREDS, fetchImpl: f })
  await api.post("/api/dumate/membership/activate")
  assert.equal(f.calls[0].init.method, "POST")
  assert.equal(f.calls[0].init.body, undefined, "缺省 body 绝不发 \"{}\"")
  await api.post("/api/dumate/points/loginBonus", {})
  assert.equal(f.calls[1].init.body, "{}", "显式 {} 的旧口径不变")
})

test("3xx → signIn expired（绝不跟随登录页跳转）", async () => {
  const f = mockFetch([new Response(null, { status: 302, headers: { location: "https://login.bce.baidu.com/" } })])
  const api = createConsoleApi({ ...CREDS, fetchImpl: f })
  await assert.rejects(api.get("/api/dumate/user/info"), (e) => e.signIn === "expired" && e.status === 302)
})

test("业务码 10001/10006 / Unauthorized / 失效文案 → expired", async () => {
  for (const body of [
    { code: 10001, message: "登录凭证已过期", success: false },
    { code: 10006, message: { global: "请重新登录" }, success: false },
    { code: "Unauthorized", message: "not logged in", success: false },
    { code: 0, message: "登录凭证已过期", success: false },
  ]) {
    const f = mockFetch([jsonRes(body)])
    const api = createConsoleApi({ ...CREDS, fetchImpl: f })
    await assert.rejects(api.get("/x"), (e) => e.signIn === "expired", JSON.stringify(body))
  }
})

test("200 + HTML 登录页 → expired；200 非 JSON 非 HTML → kept + nonJson", async () => {
  const html = mockFetch([new Response("<!DOCTYPE html><html>请登录</html>", { status: 200 })])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: html }).get("/x"), (e) => e.signIn === "expired")
  const junk = mockFetch([new Response("gateway noise", { status: 200 })])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: junk }).get("/x"), (e) => e.signIn === "kept" && e.nonJson === true)
})

test("429 → rate_limited kept；5xx → upstream_unavailable kept", async () => {
  const f429 = mockFetch([jsonRes({ code: 429, message: "rate_limit" }, 429)])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f429 }).get("/x"), (e) => e.status === 429 && e.code === "rate_limited" && e.signIn === "kept")
  const f500 = mockFetch([jsonRes({ code: 500, message: "internal" }, 500)])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f500 }).get("/x"), (e) => e.status === 500 && e.signIn === "kept")
})

test("401 → expired；403 登录文案 → expired；403 WAF → kept（不误杀账号）", async () => {
  const f401 = mockFetch([jsonRes({ code: 401, message: "unauthorized" }, 401)])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f401 }).get("/x"), (e) => e.signIn === "expired")
  const f403login = mockFetch([jsonRes({ code: 403, message: "请重新登录" }, 403)])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f403login }).get("/x"), (e) => e.signIn === "expired")
  const f403waf = mockFetch([jsonRes({ error_code: "TM.00000001", error_msg: "网络繁忙，请稍后重试" }, 403)])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f403waf }).get("/x"), (e) => e.signIn === "kept")
})

test("网络错误 / 超时 → kept + network（可切 host）", async () => {
  const net = mockFetch([Object.assign(new TypeError("fetch failed"), {})])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: net }).get("/x"), (e) => e.network === true && e.signIn === "kept")
  const timeout = mockFetch([Object.assign(new Error("timeout"), { name: "TimeoutError" })])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: timeout }).get("/x"), (e) => e.status === 504 && e.network === true)
})

test("200 业务错误（非失效）→ kept，code 透传", async () => {
  const f = mockFetch([jsonRes({ code: 40001, message: "参数错误", success: false })])
  await assert.rejects(createConsoleApi({ ...CREDS, fetchImpl: f }).get("/x"), (e) => e.signIn === "kept" && e.code === "40001")
})

test("messageText：对象拍平", () => {
  assert.equal(messageText({ global: "请重新登录", other: 1 }), "请重新登录")
  assert.equal(messageText("plain"), "plain")
  assert.equal(messageText(null), "")
})

test("mergeSetCookies：同名替换、新名追加", () => {
  const merged = mergeSetCookies("a=1; b=2", ["b=9; Path=/", "c=3; HttpOnly"])
  assert.equal(merged, "a=1; b=9; c=3")
  assert.equal(mergeSetCookies("", ["x=1"]), "x=1")
})

test("fetchUserInfo：302 + Set-Cookie 合并后重试成功", async () => {
  const redirect = new Response(null, {
    status: 302,
    headers: [
      ["location", "https://login.bce.baidu.com/"],
      ["set-cookie", "bce-sessionid=NEW-SESSION; Path=/"],
    ],
  })
  const f = mockFetch([redirect, okEnvelope({ bceAccountId: "acct-1", displayName: "昵称" })])
  const out = await fetchUserInfo({ ...CREDS, fetchImpl: f })
  assert.equal(out.result.bceAccountId, "acct-1")
  assert.match(out.cookieHeader, /bce-sessionid=NEW-SESSION/)
  assert.equal(f.calls.length, 2)
})

test("fetchUserInfo：csrftoken 缺失用 bceAccountId 自救", async () => {
  const f = mockFetch([okEnvelope({ bceAccountId: "acct-9" })])
  const out = await fetchUserInfo({ ...CREDS, csrftoken: "", fetchImpl: f })
  assert.equal(out.csrftoken, "acct-9")
})

test("fetchUserInfo：二次 302 → expired", async () => {
  const redirect = () => new Response(null, { status: 302, headers: [["set-cookie", "a=1"]] })
  const f = mockFetch([redirect(), redirect()])
  await assert.rejects(fetchUserInfo({ ...CREDS, fetchImpl: f }), (e) => e.signIn === "expired")
})

test("readConsoleResponse：success:false 即使 code 0 也算失败", async () => {
  await assert.rejects(
    readConsoleResponse(jsonRes({ code: 0, success: false, message: "denied" }), "/x"),
    (e) => e.signIn === "kept",
  )
})
// ── #18：manual 源的 csrftoken 必须取 Cookie 头里的 bce-user-info ─────────
test("createConsoleApi：csrftoken 传空时自动从 Cookie 头取 bce-user-info", async () => {
  const f = mockFetch([okEnvelope({ ok: true })])
  const cookieHeader = 'bce-sessionid=FAKE; bce-user-info="2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789"'
  const api = createConsoleApi({ ...CREDS, cookieHeader, csrftoken: "", fetchImpl: f })
  await api.post("/api/dumate/points/loginBonus", {})
  assert.equal(f.calls[0].init.headers.csrftoken, "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789")
})

test("fetchUserInfo：csrftoken 传空时从 Cookie 头取，不再记成 bceAccountId", async () => {
  const f = mockFetch([okEnvelope({ bceAccountId: "acct-9", displayName: "昵称" })])
  const cookieHeader = 'bce-sessionid=FAKE; bce-user-info="2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789"'
  const out = await fetchUserInfo({ ...CREDS, cookieHeader, csrftoken: "", fetchImpl: f })
  assert.equal(f.calls[0].init.headers.csrftoken, "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789")
  assert.equal(out.csrftoken, "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789")
})

test("readConsoleResponse：410105 是版本门槛（version_blocked），不是登录失效", async () => {
  const res = jsonRes({ code: 410105, message: "您当前版本无法参加此活动，请更新成最新版本", success: false, result: false })
  await assert.rejects(
    readConsoleResponse(res),
    (e) => e.code === "upstream_error" && e.bizCode === 410105 && e.signIn === "kept" && /410105/.test(e.message) && /更新/.test(e.message),
  )
})
