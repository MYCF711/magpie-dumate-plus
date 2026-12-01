// tests/core-credential.test.mjs —— DuMate credsOf + 通用凭据层回归
// 假凭证；不发网络。

import test from "node:test"
import assert from "node:assert/strict"

import { credsOf, rawCredentialOf, fingerprint, credentialKindOf, uidOf, metadataOf } from "../src/credential.mjs"

const COOKIES = [
  { name: "bce-sessionid", value: "FAKE-SESSION", domain: ".bce.baidu.com" },
  { name: "bce-user-info", value: '"2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789"', domain: ".bce.baidu.com" },
]

function authOf(extra = {}) {
  return {
    type: "oauth",
    access: "cookie:bce-sessionid=FAKE-SESSION; BAIDUID=FAKE",
    refresh: "",
    expires: 0,
    accountId: "昵称",
    uid: "acct-1",
    metadata: {
      kind: "cookie",
      cookies: COOKIES,
      bceAccountId: "acct-1",
      displayName: "昵称",
      profileId: "p-1",
      source: "desktop",
      ...extra,
    },
  }
}

test("credsOf：access=cookie:<头> + metadata 全字段", () => {
  const c = credsOf(authOf())
  assert.equal(c.cookieHeader, "bce-sessionid=FAKE-SESSION; BAIDUID=FAKE")
  assert.equal(c.bceAccountId, "acct-1")
  assert.equal(c.displayName, "昵称")
  assert.equal(c.uid, "acct-1")
  assert.equal(c.source, "desktop")
  assert.equal(c.profileId, "p-1")
  assert.equal(c.cookies, COOKIES)
  assert.equal(c.channelCode, "")
  // csrftoken = bce-user-info 值去引号
  assert.equal(c.csrftoken, "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789")
})

test("credsOf：csrftoken 缺失 → bceAccountId 自救", () => {
  const auth = authOf()
  auth.metadata.cookies = [{ name: "bce-sessionid", value: "FAKE", domain: ".bce.baidu.com" }]
  assert.equal(credsOf(auth).csrftoken, "acct-1")
})

test("credsOf：metadata.csrftoken 优先", () => {
  assert.equal(credsOf(authOf({ csrftoken: "explicit-csrf" })).csrftoken, "explicit-csrf")
})

test("credsOf：无 metadata.cookies 时从 Cookie 头解析", () => {
  const auth = authOf()
  delete auth.metadata.cookies
  const c = credsOf(auth)
  assert.deepEqual(c.cookies.map((x) => x.name), ["bce-sessionid", "BAIDUID"])
})

test("credsOf：uid 回退链 bceAccountId → auth.uid → 指纹", () => {
  const auth = authOf()
  delete auth.metadata.bceAccountId
  assert.equal(credsOf(auth).uid, "acct-1") // auth.uid
  delete auth.uid
  const c = credsOf(auth)
  assert.match(c.uid, /^[0-9a-f]{16}$/) // cookieFingerprint
  assert.equal(credsOf(null).uid, "")
  assert.equal(credsOf({}).cookieHeader, "")
})

test("credsOf：channelCode 透传（可选设备注册用）", () => {
  assert.equal(credsOf(authOf({ channelCode: "ch-x" })).channelCode, "ch-x")
})

test("通用层回归：rawCredentialOf / fingerprint / kind / uidOf", () => {
  assert.equal(rawCredentialOf({ access: " a " }), "a")
  assert.equal(rawCredentialOf({ key: "k" }), "k")
  assert.equal(rawCredentialOf(null), "")
  assert.match(fingerprint("x"), /^[0-9a-f]{12}$/)
  assert.equal(credentialKindOf({ metadata: { kind: "cookie" } }), "cookie")
  assert.equal(credentialKindOf({}, { kind: "cached" }), "cached")
  assert.equal(credentialKindOf({}, null, () => "detected"), "detected")
  assert.equal(credentialKindOf({}, null), "unknown")
  assert.equal(uidOf({ uid: "u1" }), "u1")
  assert.deepEqual(metadataOf(null), {})
})