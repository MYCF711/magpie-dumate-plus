// 存储语义锁：原子写（含 rename 瞬时失败的退避重试）、失败保留旧值、权限与厂商时区日历。

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Worker } from "node:worker_threads"
import { calendar, readJson, writeJson } from "../src/store.mjs"

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "scaffold-store-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("writeJson：并发写不共享临时名，最终 JSON 完整", async (t) => {
  const dir = temporaryDirectory(t)
  const file = join(dir, "nested", "shared.json")
  const storeUrl = new URL("../src/store.mjs", import.meta.url).href
  const source = `
    const { parentPort, workerData } = require("node:worker_threads")
    import(workerData.storeUrl).then(({ writeJson }) => {
      let succeeded = 0
      let iteration = 0
      while (iteration < 30) {
        const written = writeJson(workerData.file, {
          writer: workerData.writer,
          iteration,
          padding: "完整数据".repeat(1000)
        })
        if (written) succeeded += 1
        iteration += 1
      }
      parentPort.postMessage({ succeeded, pid: process.pid })
    }).catch((error) => parentPort.postMessage({ error: String(error) }))
  `

  const results = await Promise.all(Array.from({ length: 8 }, (_, writer) => new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: { file, storeUrl, writer } })
    let message
    worker.on("message", (value) => { message = value })
    worker.on("error", reject)
    worker.on("exit", (code) => {
      if (code !== 0) reject(new Error(`写入线程退出码：${code}`))
      else resolve(message)
    })
  })))

  for (const result of results) {
    assert.equal(result.error, undefined)
    if (process.platform !== "win32") assert.equal(result.succeeded, 30)
    // Windows 并发替换同一目标会瞬时 EPERM：退避重试后契约仍允许返回 false，
    // 但不能像没有重试时那样整线程几乎全丢（实测无重试每线程 5–12/30，有重试 ≥ 28/30）
    else assert.ok(result.succeeded >= 24, `Windows 下重试后每线程至少 24/30，实际 ${result.succeeded}`)
    assert.equal(result.pid, process.pid, "线程共享进程号，因此临时名还必须有随机部分")
  }
  const saved = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(Number.isInteger(saved.writer), true)
  assert.equal(Number.isInteger(saved.iteration), true)
  assert.equal(saved.padding, "完整数据".repeat(1000))
  assert.deepEqual(readdirSync(dirname(file)).filter((name) => name.endsWith(".tmp")), [])
})

// ── rename 瞬时失败的退避重试 ──────────────────────────────────────────
// Windows 上两个进程同时替换同一个目标，MoveFileEx 报 EPERM；不重试这次写就静默丢了。

/** 前 failures 次 rename 抛指定错误码，之后交给真正的 renameSync；记录调用与等待。 */
function flakyRename(failures, code) {
  const calls = { rename: 0, sleeps: [] }
  const rename = (from, to) => {
    calls.rename += 1
    if (calls.rename <= failures) throw Object.assign(new Error(`rename ${code}（模拟瞬时失败）`), { code })
    return renameSync(from, to)
  }
  const sleep = (ms) => calls.sleeps.push(ms)
  return { rename, sleep, calls }
}

test("writeJson：rename 瞬时 EPERM / EACCES / EBUSY，退避重试后写成功", (t) => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const dir = temporaryDirectory(t)
    const file = join(dir, "retry.json")
    // 只注入 rename：等待用真实的 sleepSync，顺带盖住主线程上的 Atomics.wait
    const { rename, calls } = flakyRename(2, code)

    assert.equal(writeJson(file, { ok: code }, { rename }), true)
    assert.equal(calls.rename, 3, "失败 2 次后第 3 次成功")
    assert.deepEqual(readJson(file), { ok: code })
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
  }
})

test("writeJson：重试耗尽返回 false，旧文件保持不变，临时文件已清理", (t) => {
  const dir = temporaryDirectory(t)
  const file = join(dir, "keep.json")
  assert.equal(writeJson(file, { keep: true }), true)
  const { rename, sleep, calls } = flakyRename(Infinity, "EPERM")

  assert.equal(writeJson(file, { keep: false }, { rename, sleep }), false)
  assert.equal(calls.rename, calls.sleeps.length + 1, "先立即重试一次，之后每等一次再试")
  assert.ok(calls.sleeps.length >= 4, `应有多次退避，实际等了 ${calls.sleeps.length} 次`)
  for (const ms of calls.sleeps) assert.ok(ms >= 1 && ms <= 24, `单次等待应在 1–24ms，实际 ${ms}`)
  assert.deepEqual(readJson(file), { keep: true })
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
})

test("writeJson：非瞬时错误（ENOENT）不重试，直接返回 false 并清理临时文件", (t) => {
  const dir = temporaryDirectory(t)
  const file = join(dir, "keep.json")
  assert.equal(writeJson(file, { keep: true }), true)
  const { rename, sleep, calls } = flakyRename(Infinity, "ENOENT")

  assert.equal(writeJson(file, { keep: false }, { rename, sleep }), false)
  assert.equal(calls.rename, 1, "只试一次")
  assert.equal(calls.sleeps.length, 0, "不等待")
  assert.deepEqual(readJson(file), { keep: true })
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
})

test("writeJson：序列化失败返回 false，旧文件保持不变", (t) => {
  const dir = temporaryDirectory(t)
  const file = join(dir, "old.json")
  const original = { version: 1, items: ["旧数据"] }
  assert.equal(writeJson(file, original), true)

  const circular = {}
  circular.self = circular
  assert.equal(writeJson(file, circular), false)
  assert.deepEqual(readJson(file), original)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
})

test("writeJson：递归创建目标目录，POSIX 权限为目录 0700、文件 0600", (t) => {
  const dir = temporaryDirectory(t)
  const targetDir = join(dir, "one", "two")
  const file = join(targetDir, "value.json")
  assert.equal(writeJson(file, { ok: true }), true)
  assert.deepEqual(readJson(file), { ok: true })

  if (process.platform !== "win32") {
    assert.equal(statSync(targetDir).mode & 0o777, 0o700)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
})

test("calendar：同一时刻按 Asia/Shanghai 与 America/New_York 跨日", () => {
  const now = new Date("2026-01-01T16:30:00.000Z")
  assert.deepEqual(calendar(now, "Asia/Shanghai"), {
    day: "2026-01-02",
    time: "00:30",
    hour: 0,
  })
  assert.deepEqual(calendar(now, "America/New_York"), {
    day: "2026-01-01",
    time: "11:30",
    hour: 11,
  })
})

test("calendar：午夜使用 00 而不是 24", () => {
  assert.deepEqual(calendar(new Date("2026-06-01T16:00:00.000Z"), "Asia/Shanghai"), {
    day: "2026-06-02",
    time: "00:00",
    hour: 0,
  })
})

test("calendar：非法时区明确抛出 RangeError", () => {
  assert.throws(() => calendar(new Date(), "Not/A_TimeZone"), RangeError)
})
