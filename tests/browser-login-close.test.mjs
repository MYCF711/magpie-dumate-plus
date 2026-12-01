import test from "node:test"
import assert from "node:assert/strict"
import { waitForCapture } from "../src/desktop-import.mjs"

// 用户 2026-12-01 裁定：受控浏览器窗口「只能在账号正常导入之后」才关闭。
// 这里锁住那条状态机：抓到最后一次 cookie 不等于可以关，必须 onCapture 确认 done。

function fakeClock() {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms) => { t += ms },
    advance: (ms) => { t += ms },
  }
}

const snap = (header) => ({ header, cookies: [{ name: "bce-sessionid", value: header }] })

test("导入成功（onCapture done）→ 立刻放行，后面不再轮询", async () => {
  const clock = fakeClock()
  let polls = 0
  const out = await waitForCapture({
    poll: async () => { polls++; return snap("ok") },
    onCapture: async () => ({ done: true, result: { type: "success" } }),
    timeoutMs: 60_000, intervalMs: 1_000, now: clock.now, sleep: clock.sleep,
  })
  assert.equal(out.result.type, "success")
  assert.equal(out.cookies[0].value, "ok")
  assert.ok(polls <= 2, "done 后不应继续轮询")
})

test("导入失败（done:false）→ 窗口保持打开，持续轮询直到成功", async () => {
  const clock = fakeClock()
  let attempts = 0
  let header = "cookie-A"
  const out = await waitForCapture({
    poll: async () => snap(header),
    onCapture: async () => {
      attempts++
      if (attempts === 1) return { done: false, error: "账号导入失败：登录已失效" }
      return { done: true, result: { type: "success" } }
    },
    timeoutMs: 120_000, intervalMs: 1_000, retryGapMs: 5_000, now: clock.now, sleep: clock.sleep,
  })
  assert.equal(out.result.type, "success")
  assert.equal(attempts, 2, "失败后应重试，而不是直接把窗口关掉")
})

test("失败后换号（cookie 变化）→ 立即重新判定，不等 retryGap", async () => {
  const clock = fakeClock()
  const seen = []
  let step = 0
  const headers = ["cookie-A", "cookie-A", "cookie-B"]
  const out = await waitForCapture({
    poll: async () => snap(headers[Math.min(step++, headers.length - 1)]),
    onCapture: async ({ header }) => {
      seen.push(header)
      if (header === "cookie-B") return { done: true, result: { type: "success" } }
      return { done: false, error: "未登录到正确账号" }
    },
    timeoutMs: 120_000, intervalMs: 1_000, retryGapMs: 60_000, now: clock.now, sleep: clock.sleep,
  })
  assert.deepEqual(seen, ["cookie-A", "cookie-B"], "换号后立刻重试")
  assert.equal(out.result.type, "success")
})

test("始终失败 → 超时抛出，并带上最后一次失败原因", async () => {
  const clock = fakeClock()
  await assert.rejects(
    waitForCapture({
      poll: async () => snap("cookie-A"),
      onCapture: async () => ({ done: false, error: "账号导入失败：缺少会话 Cookie" }),
      timeoutMs: 10_000, intervalMs: 1_000, retryGapMs: 60_000, now: clock.now, sleep: clock.sleep,
    }),
    (e) => /登录未完成：账号导入失败：缺少会话 Cookie/.test(e.message),
  )
})

test("没拿到必需 cookie（poll 返回 null）→ 不判定、继续等", async () => {
  const clock = fakeClock()
  let attempts = 0
  let ready = false
  const out = await waitForCapture({
    poll: async () => (ready ? snap("cookie-OK") : null),
    onCapture: async () => { attempts++; return { done: true, result: { type: "success" } } },
    timeoutMs: 60_000, intervalMs: 1_000, now: clock.now,
    sleep: async (ms) => { clock.sleep; ready = true; clock.advance(ms) },
  })
  assert.equal(out.result.type, "success")
  assert.equal(attempts, 1)
})

test("用户取消（abort）→ 立刻停，不等到超时", async () => {
  const clock = fakeClock()
  const ac = new AbortController()
  let n = 0
  await assert.rejects(
    waitForCapture({
      poll: async () => { if (++n === 2) ac.abort(); return null },
      onCapture: async () => ({ done: true }),
      timeoutMs: 600_000, intervalMs: 1_000, signal: ac.signal, now: clock.now, sleep: clock.sleep,
    }),
    /登录已取消/,
  )
})

test("onCapture 抛错 → 当成一次失败（保持窗口），不直接炸穿", async () => {
  const clock = fakeClock()
  let attempts = 0
  const out = await waitForCapture({
    poll: async () => snap("cookie-A"),
    onCapture: async () => {
      attempts++
      if (attempts === 1) throw new Error("user/info 网络错误")
      return { done: true, result: { type: "success" } }
    },
    timeoutMs: 120_000, intervalMs: 1_000, retryGapMs: 5_000, now: clock.now, sleep: clock.sleep,
  })
  assert.equal(out.result.type, "success")
  assert.equal(attempts, 2)
})
test("登录回跳指向 DuMate 网页（不是百度智能云控制台）", async () => {
  const { LOGIN_URL } = await import("../src/context.mjs")
  const u = new URL(LOGIN_URL)
  assert.equal(u.hostname, "login.bce.baidu.com")
  const redirect = decodeURIComponent(u.searchParams.get("redirect") || "")
  assert.equal(redirect, "https://www.dumate.cn/", "落到 DuMate 网页产品")
  assert.ok(!redirect.includes("console.bce.baidu.com"), "不许再落到通用控制台")
})

test("导入失败原因会回传给窗口侧（onCapture 收到的 error 非空）", async () => {
  const seen = []
  const clock = fakeClock()
  await assert.rejects(
    waitForCapture({
      poll: async () => snap("cookie-X"),
      onCapture: async (c) => { seen.push(c.header); return { done: false, error: "user/info 500" } },
      timeoutMs: 5_000, intervalMs: 1_000, retryGapMs: 60_000, now: clock.now, sleep: clock.sleep,
    }),
    (e) => /user\/info 500/.test(e.message),
  )
  assert.deepEqual(seen, ["cookie-X"])
})
