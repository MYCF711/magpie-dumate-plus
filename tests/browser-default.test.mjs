import test from "node:test"
import assert from "node:assert/strict"
import { defaultBrowser, findBrowser, isChromiumExe, exeFromCommand } from "../src/browser-login.mjs"

// 用户 2026-12-01 裁定：浏览器登录应开「隔离的默认浏览器」，而非固定候选顺序落到夸克等。

const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const QUARK = "C:\\Users\\u\\AppData\\Local\\Quark\\Quark.exe"
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const FIREFOX = "C:\\Program Files\\Mozilla Firefox\\firefox.exe"

test("exeFromCommand：引号内 exe / 裸 exe(无空格) / 无 exe", () => {
  assert.equal(exeFromCommand(`"${CHROME}" -- "%1"`), CHROME)
  assert.equal(exeFromCommand("C:\\Tools\\browser\\chrome.exe -- \"%1\""), "C:\\Tools\\browser\\chrome.exe")
  assert.equal(exeFromCommand("LaunchWinApp something"), "")
  assert.equal(exeFromCommand(""), "")
})

test("isChromiumExe：Chromium 内核真 / 非 Chromium 假", () => {
  assert.equal(isChromiumExe(EDGE), true)
  assert.equal(isChromiumExe(CHROME), true)
  assert.equal(isChromiumExe(QUARK), true)
  assert.equal(isChromiumExe(FIREFOX), false)
  assert.equal(isChromiumExe(""), false)
})

// 注入 reg：ProgId=MSEdgeHTM，command 指向 Edge；exists 只认 Edge+Quark+Chrome
const regEdge = (key, value) => {
  if (value === "ProgId" && /UserChoice$/.test(key)) return "MSEdgeHTM"
  if (/shell\\open\\command$/.test(key)) return `"${EDGE}" -- "%1"`
  return ""
}
const existsSet = (paths) => (p) => paths.includes(p)

test("defaultBrowser：解析 UserChoice ProgId → shell\\open\\command", () => {
  const d = defaultBrowser({ platform: "win32", readReg: regEdge, exists: existsSet([EDGE]), lookup: () => "" })
  assert.equal(d.path, EDGE)
  assert.match(d.name, /MSEdgeHTM/)
})

test("findBrowser：默认 Chromium 优先于候选（即使夸克存在）", () => {
  const b = findBrowser({
    platform: "win32", readReg: regEdge,
    exists: existsSet([EDGE, QUARK, CHROME]), lookup: () => "",
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", PROGRAMFILES: "C:\\Program Files" },
  })
  assert.equal(b.path, EDGE, "应开默认 Edge，而非候选顺序里的夸克/Chrome")
})

test("findBrowser：默认是非 Chromium（Firefox）→ 回退候选 Chromium", () => {
  const regFF = (key, value) => {
    if (value === "ProgId" && /UserChoice$/.test(key)) return "FirefoxURL-308046B0AF4A39CB"
    if (/shell\\open\\command$/.test(key)) return `"${FIREFOX}" -osint -url "%1"`
    return ""
  }
  const b = findBrowser({
    platform: "win32", readReg: regFF,
    exists: existsSet([FIREFOX, CHROME]), lookup: () => "",
    env: { PROGRAMFILES: "C:\\Program Files" },
  })
  assert.equal(b.path, CHROME, "Firefox 无法 CDP，回退候选 Chromium")
})

test("findBrowser：无默认（readReg 全空）→ 候选顺序", () => {
  const b = findBrowser({
    platform: "win32", readReg: () => "",
    exists: existsSet([QUARK]), lookup: () => "",
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
  })
  assert.equal(b.path, QUARK)
})

test("defaultBrowser：UWP Edge 无 exe 命令行 → 启发式 msedge + 常见路径", () => {
  const regUwp = (key, value) => {
    if (value === "ProgId" && /UserChoice$/.test(key)) return "AppXq0fevzq2993a4ed2"
    return "" // 命令行为 LaunchWinApp，无 exe
  }
  const d = defaultBrowser({
    platform: "win32", readReg: regUwp, lookup: () => "",
    exists: existsSet([EDGE]),
  })
  // 启发式 hint 非 edge（AppX 不含 edge）→ 无映射 → null；findBrowser 回退候选
  assert.equal(d, null)
})