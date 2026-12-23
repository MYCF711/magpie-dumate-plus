// tests/core-cookie.test.mjs —— Cookie 解密 / 序列化 / csrf / 指纹
//
// 全部离线：假密钥、假密文、假 cookie 值。绝不使用真实凭证。
// 序列化断言按官方 utils/cookie.js:148-167（lead 2026-12-01 裁定）。

import test from "node:test"
import assert from "node:assert/strict"
import { createCipheriv, randomBytes } from "node:crypto"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  decryptCookieBlob,
  decryptDesktopCookies,
  filterExpiredCookies,
  buildCookieHeader,
  extractCsrfToken,
  csrfTokenFromCookieHeader,
  hasRequiredCookies,
  cookieFingerprint,
  parseCookieHeader,
} from "../src/cookie.mjs"

// ── 测试向量构造：与官方布局一致的假密文 ─────────────────────────────

const KEY = randomBytes(32)

function encryptBlob(value, key = KEY) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")
}

const FAKE_COOKIES = [
  { name: "bce-sessionid", value: "FAKE-SESSION-VALUE", domain: ".bce.baidu.com", expirationDate: 4102444800 },
  { name: "BAIDUID", value: "AAAA1111BBBB2222:FG=1", domain: ".baidu.com", expirationDate: 4102444800 },
]

test("decryptCookieBlob：iv12+tag16+ct 布局往返", () => {
  const blob = encryptBlob(FAKE_COOKIES)
  assert.deepEqual(decryptCookieBlob(blob, KEY), FAKE_COOKIES)
})

test("decryptCookieBlob：错误密钥 / 短密文 / 非数组明文都抛", () => {
  const blob = encryptBlob(FAKE_COOKIES)
  assert.throws(() => decryptCookieBlob(blob, randomBytes(32)))
  assert.throws(() => decryptCookieBlob(Buffer.alloc(20).toString("base64"), KEY))
  assert.throws(() => decryptCookieBlob(encryptBlob({ not: "array" }), KEY), /array/)
  assert.throws(() => decryptCookieBlob(blob, randomBytes(16)), /32 字节/)
})

test("filterExpiredCookies：过期持久 cookie 剔除，session cookie 保留", () => {
  const now = 1_800_000_000
  const list = [
    { name: "a", value: "1", expirationDate: now - 10 },
    { name: "b", value: "2", expirationDate: now + 10 },
    { name: "c", value: "3" },
  ]
  assert.deepEqual(filterExpiredCookies(list, now).map((c) => c.name), ["b", "c"])
})

// ── decryptDesktopCookies：多 profile / 激活回退 / 旧版单账号 ─────────

function withUserData(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "dumate-cookie-test-"))
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content)
    }
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("decryptDesktopCookies：多账号逐 profile 解密，enterprise 跳过", () => {
  const auth = {
    cookies: encryptBlob(FAKE_COOKIES),
    activeProfileId: "p-1",
    accountProfiles: [
      { profileId: "p-1", loginType: "bce", bceAccountId: "acct-a", bceUserId: "user-a", displayName: "账号A", encryptedCookies: encryptBlob(FAKE_COOKIES) },
      { profileId: "p-2", loginType: "bce", bceAccountId: "acct-b", bceUserId: "user-b", displayName: "账号B", encryptedCookies: encryptBlob([{ name: "bce-sessionid", value: "FAKE-B", domain: ".bce.baidu.com" }]) },
      { profileId: "p-3", loginType: "enterprise", bceAccountId: "acct-c", encryptedCookies: encryptBlob(FAKE_COOKIES) },
    ],
  }
  withUserData({ "auth.json": JSON.stringify(auth), ".cookie-key": KEY }, (dir) => {
    const profiles = decryptDesktopCookies(dir)
    assert.equal(profiles.length, 2)
    assert.equal(profiles[0].profileId, "p-1")
    assert.equal(profiles[0].active, true)
    assert.equal(profiles[0].bceAccountId, "acct-a")
    assert.equal(profiles[0].displayName, "账号A")
    assert.equal(profiles[0].cookies.length, 2)
    assert.equal(profiles[1].active, false)
    assert.equal(profiles[1].cookies[0].value, "FAKE-B")
  })
})

test("decryptDesktopCookies：激活 profile 缺 encryptedCookies 回退顶层 cookies", () => {
  const auth = {
    cookies: encryptBlob(FAKE_COOKIES),
    activeProfileId: "p-1",
    accountProfiles: [{ profileId: "p-1", loginType: "bce", bceAccountId: "acct-a" }],
  }
  withUserData({ "auth.json": JSON.stringify(auth), ".cookie-key": KEY }, (dir) => {
    const profiles = decryptDesktopCookies(dir)
    assert.equal(profiles.length, 1)
    assert.equal(profiles[0].cookies.length, 2)
  })
})

test("decryptDesktopCookies：旧版单账号（无 accountProfiles）解顶层 cookies", () => {
  const auth = { cookies: encryptBlob(FAKE_COOKIES) }
  withUserData({ "auth.json": JSON.stringify(auth), ".cookie-key": KEY }, (dir) => {
    const profiles = decryptDesktopCookies(dir)
    assert.equal(profiles.length, 1)
    assert.equal(profiles[0].active, true)
    assert.equal(profiles[0].cookies.length, 2)
  })
})

test("decryptDesktopCookies：过期 cookie 被过滤", () => {
  const expired = [{ name: "bce-sessionid", value: "OLD", domain: ".bce.baidu.com", expirationDate: 1000 }]
  const auth = { cookies: encryptBlob(expired) }
  withUserData({ "auth.json": JSON.stringify(auth), ".cookie-key": KEY }, (dir) => {
    assert.equal(decryptDesktopCookies(dir)[0].cookies.length, 0)
  })
})

// ── buildCookieHeader：官方 148-167 逐字规则 ─────────────────────────

test("序列化：去首尾引号；含 [:|;=\\s] 重新加双引号；`; ` 连接", () => {
  const cookies = [
    { name: "BAIDUID", value: '"AAAA1111:FG=1"', domain: ".baidu.com" },
    { name: "plain", value: "abc123", domain: ".baidu.com" },
    { name: "spaced", value: "hello world", domain: ".baidu.com" },
    { name: "quoted-single", value: "'x=y'", domain: ".baidu.com" },
  ]
  assert.equal(
    buildCookieHeader(cookies, "console.bce.baidu.com"),
    'BAIDUID="AAAA1111:FG=1"; plain=abc123; spaced="hello world"; quoted-single="x=y"',
  )
})

test("序列化：只去首尾引号，值中间的引号保留（官方原文，非全部去除）", () => {
  const cookies = [{ name: "mid", value: 'a"b', domain: ".baidu.com" }]
  assert.equal(buildCookieHeader(cookies, "baidu.com"), 'mid=a"b')
})

test("序列化：同名不去重，按数组顺序全部输出（官方无去重）", () => {
  const cookies = [
    { name: "dup", value: "first", domain: ".baidu.com" },
    { name: "dup", value: "second", domain: ".bce.baidu.com" },
  ]
  assert.equal(buildCookieHeader(cookies, "console.bce.baidu.com"), "dup=first; dup=second")
})

test("域过滤：无 domain 视为匹配；去前导点；精确或子域匹配", () => {
  const cookies = [
    { name: "nodomain", value: "1" },
    { name: "exact", value: "2", domain: "console.bce.baidu.com" },
    { name: "parent", value: "3", domain: ".baidu.com" },
    { name: "sibling", value: "4", domain: ".dumate.cn" },
    { name: "other", value: "5", domain: "example.com" },
    { name: "suffix-trap", value: "6", domain: "notbaidu.com" },
  ]
  assert.equal(
    buildCookieHeader(cookies, "console.bce.baidu.com"),
    "nodomain=1; exact=2; parent=3",
  )
  assert.equal(buildCookieHeader([], "baidu.com"), "")
  assert.equal(buildCookieHeader(null, "baidu.com"), "")
})

test("域过滤：host.endsWith('.'+domain) 边界 —— 裸父域不匹配子域 cookie", () => {
  const cookies = [{ name: "sub", value: "1", domain: ".bce.baidu.com" }]
  assert.equal(buildCookieHeader(cookies, "baidu.com"), "")
  assert.equal(buildCookieHeader(cookies, "bce.baidu.com"), "sub=1")
})

// ── extractCsrfToken ─────────────────────────────────────────────────

test("csrf：bce-user-info 值去首尾引号，严格域匹配", () => {
  const cookies = [
    { name: "bce-user-info", value: '"2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789"', domain: ".bce.baidu.com" },
    { name: "bce-sessionid", value: "FAKE", domain: ".bce.baidu.com" },
  ]
  assert.equal(
    extractCsrfToken(cookies, "console.bce.baidu.com"),
    "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789",
  )
})

test("csrf：无 domain / 无 hostname / 域不匹配 / 缺失都返回空串", () => {
  const withDomain = [{ name: "bce-user-info", value: "v", domain: ".bce.baidu.com" }]
  assert.equal(extractCsrfToken([{ name: "bce-user-info", value: "v" }], "console.bce.baidu.com"), "")
  assert.equal(extractCsrfToken(withDomain, ""), "")
  assert.equal(extractCsrfToken(withDomain, "www.dumate.cn"), "")
  assert.equal(extractCsrfToken([], "console.bce.baidu.com"), "")
})

// ── hasRequiredCookies / fingerprint / parseCookieHeader ─────────────

test("hasRequiredCookies：两种会话 cookie 二选一，空值不算", () => {
  assert.equal(hasRequiredCookies([{ name: "bce-sessionid", value: "x" }]), true)
  assert.equal(hasRequiredCookies([{ name: "bce-long-term-sessionid", value: "x" }]), true)
  assert.equal(hasRequiredCookies([{ name: "bce-sessionid", value: "" }]), false)
  assert.equal(hasRequiredCookies([{ name: "BDUSS", value: "x" }]), false)
  assert.equal(hasRequiredCookies([]), false)
  assert.equal(hasRequiredCookies(null), false)
})

test("cookieFingerprint：16 位 hex、稳定、不同头不同指纹", () => {
  const a = cookieFingerprint("bce-sessionid=FAKE-A")
  assert.match(a, /^[0-9a-f]{16}$/)
  assert.equal(a, cookieFingerprint("bce-sessionid=FAKE-A"))
  assert.notEqual(a, cookieFingerprint("bce-sessionid=FAKE-B"))
})

test("parseCookieHeader：拆分、去首尾引号、跳过无名字段", () => {
  const parsed = parseCookieHeader('BAIDUID="AAAA:FG=1"; bce-sessionid=FAKE;  broken ; empty=')
  assert.deepEqual(parsed, [
    { name: "BAIDUID", value: "AAAA:FG=1" },
    { name: "bce-sessionid", value: "FAKE" },
    { name: "empty", value: "" },
  ])
  assert.deepEqual(parseCookieHeader(""), [])
  assert.deepEqual(parseCookieHeader(null), [])
})
// ── #18：手动粘贴 Cookie 头里的 bce-user-info 必须能当 csrftoken 用 ─────
test("csrfTokenFromCookieHeader：头里的 bce-user-info 值（去引号）", () => {
  assert.equal(
    csrfTokenFromCookieHeader('BAIDUID=FAKE; bce-user-info="2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789"; bce-sessionid=FAKE'),
    "2026-01-01T00:00:00Z|abcdef0123456789abcdef0123456789",
  )
  assert.equal(csrfTokenFromCookieHeader("bce-user-info='tok'; a=b"), "tok")
  assert.equal(csrfTokenFromCookieHeader("bce-user-info=; a=b"), "")
  assert.equal(csrfTokenFromCookieHeader("x-bce-user-info=no; a=b"), "", "名字必须整段是 bce-user-info，别被前缀骗")
  assert.equal(csrfTokenFromCookieHeader(""), "")
  assert.equal(csrfTokenFromCookieHeader(null), "")
})
