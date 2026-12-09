// 维护者补充用例（PR #10 评审）：作者的用例逐平台断言字面量，
// 但那正是原 bug 能溜过去的原因 —— 原 bug 不是「拼错了某一段」，
// 而是**拼出了相对路径**。这里锁 3 条作者没覆盖到的性质：
//   ① 不变量：任何平台、任何环境变量组合，结果必须是绝对路径（原 bug 的判据本身）
//   ② `DUMATE_USER_DATA_DIR` 只给空白字符时必须落回平台默认（不是返回空白串）
//   ③ 真实 live 目录形状（56 行）下，新模型不被 knownChatIds 挡掉 —— 端到端，
//      不依赖作者手写的 3 行 fixture
import test from "node:test"
import assert from "node:assert/strict"

import { desktopUserDataDir } from "../src/desktop-import.mjs"
import { knownChatIds, loadModels } from "../src/models.mjs"

const WIN = "C:" + "\\Users\\u"
const WIN_APP = WIN + "\\AppData\\Roaming"
const isAbsolute = (p) => /^(?:[A-Za-z]:\\|\/)/.test(p)

test("不变量：每个平台无论环境变量怎么给，结果都是绝对路径", () => {
  // 空 env（原 bug 的触发条件：没有 APPDATA 也没有 USERPROFILE）
  assert.ok(isAbsolute(desktopUserDataDir("win32", {}, WIN)), "win32 空 env")
  assert.ok(isAbsolute(desktopUserDataDir("win32", { APPDATA: "" }, WIN)), "win32 APPDATA 为空串")
  assert.ok(isAbsolute(desktopUserDataDir("win32", { APPDATA: WIN_APP }, WIN)), "win32 正常 APPDATA")
  assert.ok(isAbsolute(desktopUserDataDir("win32", { USERPROFILE: WIN }, WIN)), "win32 只有 USERPROFILE")
  for (const p of ["darwin", "linux", "freebsd", "android"]) {
    assert.ok(isAbsolute(desktopUserDataDir(p, {}, "/home/u")), `${p} 空 env`)
  }
  assert.ok(isAbsolute(desktopUserDataDir("linux", { XDG_CONFIG_HOME: "" }, "/home/u")), "linux XDG 为空串")
})

test("不变量（真机调用形态）：进程环境里没有 APPDATA/USERPROFILE 时仍返回绝对路径", () => {
  // ★ 这条才是原 bug 的真实形态：`desktopUserDataDir()` 不带参数，直接读 process.env。
  //   修复前实现是 `process.env.APPDATA || join(process.env.USERPROFILE || "", "AppData", "Roaming")`，
  //   两个都空时拼出 **相对路径** `AppData\Roaming\qianfan-desktop-app` —— 不抛错，
  //   只是永远读不到客户端 auth.json（用户侧表现为「导入桌面登录一直失败」）。
  //   注意：调用方传入 platform/env 只是可测性；真机路径必须在不传参时也正确。
  const saved = {}
  const keys = ["APPDATA", "USERPROFILE", "XDG_CONFIG_HOME", "DUMATE_USER_DATA_DIR"]
  for (const k of keys) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined
    delete process.env[k]
  }
  try {
    const got = desktopUserDataDir()
    assert.ok(isAbsolute(got), `不带参数、env 无 APPDATA/USERPROFILE 时必须绝对路径，实际 ${JSON.stringify(got)}`)
    assert.ok(got.endsWith("qianfan-desktop-app"), `应指向客户端数据目录，实际 ${JSON.stringify(got)}`)
  } finally {
    for (const k of keys) if (saved[k] !== undefined) process.env[k] = saved[k]
  }
})

test("DUMATE_USER_DATA_DIR 只有空白 → 落回平台默认，不返回空白串", () => {
  // 作者用例只测了「有值优先」；原实现 `if (process.env.DUMATE_USER_DATA_DIR)` 会把
  // 空白串也当成覆盖，于是返回 " " —— 一个既不是绝对路径、也指不到客户端的目录。
  const got = desktopUserDataDir("linux", { DUMATE_USER_DATA_DIR: "   " }, "/home/u")
  assert.equal(got, "/home/u/.config/qianfan-desktop-app")
  assert.equal(desktopUserDataDir("win32", { DUMATE_USER_DATA_DIR: "\t" }, WIN), WIN_APP + "\\qianfan-desktop-app")
})

test("真实 live 目录形状（56 行）下新模型不被 knownChatIds 挡掉", async () => {
  // 用一份真实抓到的 /models 形状（只留 id/limit/modalities/thinking），
  // 而不是作者手写的 3 行 fixture：以后上游再加模型，这条能继续当哨兵。
  const realLiveIds = [
    "glm-54", "BG-6-S", "BG-6-A", "qwen4-max", "minimax-m4",
    "BG-6.1-S", "BG-6.2-A", "ernie-v55-flash-preview", "doubao-seed-2-1-lite",
    "deepseek-v41-flash", "kimi-k3", // 对照：快照里本来就有
  ]
  const snap = { glm: 1_000_000, gpt6: 1_050_000, qwen: 983_000, mini: 1_000_000, ernie: 1_024_000, doubao: 200_000 }
  const limitFor = (id) =>
    id === "qwen4-max" ? snap.qwen
      : id.startsWith("BG-6") ? snap.gpt6
        : id === "ernie-v55-flash-preview" ? snap.ernie
          : id === "doubao-seed-2-1-lite" ? snap.doubao
            : snap.glm
  const rows = realLiveIds.map((id) => ({
    id,
    limit: { input: limitFor(id), output: id === "minimax-m4" ? 256_000 : 128_000 },
    modalities: { input: ["text"], output: ["text"] },
  }))
  const fetchImpl = async () =>
    new Response(JSON.stringify({ object: "list", data: rows }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })

  // showAll=true：绕开默认可见性，只验「存在性过滤」这一层（坑 35 的归属）
  const all = await loadModels({ bearer: "t", accountId: "a", fetchImpl, userDataDir: "/nonexistent", showAll: true })
  const known = knownChatIds({})
  for (const id of realLiveIds) {
    assert.equal(known.has(id), true, `${id} 应进已知聊天集`)
    assert.ok(all[id], `${id} 应被列出（live 有、快照没有的新模型不许被白名单挡掉）`)
  }
  // 内部 id 仍不许借道进来
  assert.equal(known.has("model-routing"), false)
  assert.equal(known.has("qianfan-ocr"), false)
})
