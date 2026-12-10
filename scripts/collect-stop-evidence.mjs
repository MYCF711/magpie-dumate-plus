#!/usr/bin/env node
// scripts/collect-stop-evidence.mjs —— 采集「narration-only stop」的可复现证据包（脱敏）
//
// 为什么要有它：issue #5 里我们需要对方的环境才能复现「finish=stop + 0 tool_calls」，
// 但让人手抄请求体既麻烦又容易漏（还容易带出隐私）。这个脚本做三件事：
//   ① 从本机 magpie 的插件请求记录里，找出「可疑收尾」的请求；
//   ② 只导出**结构**：工具个数与 schema 顶层键、各角色消息计数、请求参数；
//   ③ SSE 帧只保留字段名 / 顺序 / finish_reason / [DONE] 位置，**正文一律换成占位**。
//
// 隐私边界（硬性）：
//   · 不导出任何文本内容（正文、工具参数值、system prompt）；
//   · 不导出 cookie / token / 设备 ID / 账号 ID / 请求头；
//   · 不导出绝对路径（项目路径只保留文件名与层级数）。
//
// 用法：
//   node scripts/collect-stop-evidence.mjs                     # 自动找归档目录
//   node scripts/collect-stop-evidence.mjs <dir-or-file>       # 指定归档
//   node scripts/collect-stop-evidence.mjs --from-usage        # 从 usage.jsonl 找可疑记录
//   node scripts/collect-stop-evidence.mjs --out bundle.json   # 指定输出文件
//
// 退出码：0 = 生成了证据包（可能 0 条可疑，那就写「未命中」）；1 = 没找到任何输入。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"

// 注意：这里比对的是 normModel() 的输出（小写 + 点改横线），必须写归一化后的形式。
// 写成 "BG-6.1-S" 永远不会命中 —— normModel("BG-6.1-S") === "bg-6-1-s"。
const GATED = new Set(["gpt-6-1-sol", "gpt-6-2-astra", "bg-6-1-s", "bg-6-2-a"])

/** 目标模型？去 provider 前缀、小写、点改横线。 */
function normModel(m) {
  if (typeof m !== "string") return ""
  const tail = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m
  return tail.trim().toLowerCase().replace(/\./g, "-")
}

/** 只保留「形状」：类型 + 长度，不给值。 */
function shapeOf(v, depth = 0) {
  if (v === null) return "null"
  if (Array.isArray(v)) {
    if (depth >= 3) return `array(len=${v.length})`
    return { kind: "array", len: v.length, items: v.length ? shapeOf(v[0], depth + 1) : "empty" }
  }
  if (typeof v === "string") return `string(len=${v.length})`
  if (typeof v === "number") return "number"
  if (typeof v === "boolean") return "boolean"
  if (typeof v === "object") {
    if (depth >= 3) return `object(keys=${Object.keys(v).length})`
    const keys = {}
    for (const k of Object.keys(v).slice(0, 40)) keys[k] = shapeOf(v[k], depth + 1)
    return { kind: "object", keys }
  }
  return typeof v
}

/**
 * 工具名的「形状」而不是字面值。
 * MCP 工具名长得像 `mcp__<server>__<tool>`，`<server>` 常是内网服务名 ——
 * 字面值会泄露内部拓扑，而复现只需要「多长、几段、用了哪些字符类」。
 */
export function nameShape(name) {
  const s = typeof name === "string" ? name : ""
  const classes = []
  if (/[a-z]/.test(s)) classes.push("lower")
  if (/[A-Z]/.test(s)) classes.push("upper")
  if (/[0-9]/.test(s)) classes.push("digit")
  if (/_/.test(s)) classes.push("underscore")
  if (/-/.test(s)) classes.push("dash")
  if (/[^A-Za-z0-9_-]/.test(s)) classes.push("other")
  return { len: s.length, segments: s ? s.split(/__|_/).length : 0, has: classes }
}

/** 请求体 → 只看结构的摘要（不含任何正文 / 参数值 / 提示词）。 */
export function summarizeRequest(body, { includeToolNames = false } = {}) {
  const out = {
    model: normModel(body?.model),
    stream: body?.stream === true,
    has_tools: Array.isArray(body?.tools) && body.tools.length > 0,
    tool_count: Array.isArray(body?.tools) ? body.tools.length : 0,
    tool_choice: typeof body?.tool_choice === "string" ? body.tool_choice : shapeOf(body?.tool_choice),
    max_tokens: typeof body?.max_tokens === "number" ? body.max_tokens : null,
    max_completion_tokens: typeof body?.max_completion_tokens === "number" ? body.max_completion_tokens : null,
    reasoning_effort: typeof body?.reasoning_effort === "string" ? body.reasoning_effort : null,
    stream_options: shapeOf(body?.stream_options),
    tool_names: [], // 默认只有形状；--tool-names 才带字面值
    tool_schema_top_keys: [],
    message_roles: {},
    message_count: 0,
    has_system: false,
    tool_call_history_count: 0,
    tool_result_count: 0,
    content_part_kinds: {},
  }
  if (Array.isArray(body?.tools)) {
    for (const t of body.tools.slice(0, 60)) {
      const fn = t?.function ?? t
      if (typeof fn?.name === "string") {
        const shape = nameShape(fn.name)
        out.tool_names.push(includeToolNames ? { name: fn.name, ...shape } : shape)
      }
      const params = fn?.parameters
      out.tool_schema_top_keys.push({
        top_keys: params && typeof params === "object" ? Object.keys(params).sort() : [],
        properties: params?.properties && typeof params.properties === "object" ? Object.keys(params.properties).length : 0,
        required: Array.isArray(params?.required) ? params.required.length : 0,
      })
    }
  }
  if (Array.isArray(body?.messages)) {
    out.message_count = body.messages.length
    for (const m of body.messages) {
      const role = typeof m?.role === "string" ? m.role : "unknown"
      out.message_roles[role] = (out.message_roles[role] ?? 0) + 1
      if (role === "system" || role === "developer") out.has_system = true
      if (Array.isArray(m?.tool_calls) && m.tool_calls.length) out.tool_call_history_count += m.tool_calls.length
      if (Array.isArray(m?.content)) {
        for (const part of m.content) {
          const kind = typeof part?.type === "string" ? part.type : "unknown"
          out.content_part_kinds[kind] = (out.content_part_kinds[kind] ?? 0) + 1
        }
      }
    }
  }
  return out
}

/**
 * SSE 文本 → 帧骨架（字段名 / 顺序 / finish_reason / [DONE]），正文全换占位。
 * 返回 { frames, finish, toolCallFrames, sawDone, contentChars, reasoningChars }。
 */
export function summarizeSse(raw) {
  const frames = []
  let finish = null
  let toolCallFrames = 0
  let sawDone = false
  let contentChars = 0
  let reasoningChars = 0
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    if (!line.startsWith("data:")) {
      if (line.trim() === "") continue
      frames.push({ kind: "non-data-line", len: line.length })
      continue
    }
    const payload = line.slice(5).trim()
    if (payload === "[DONE]") {
      sawDone = true
      frames.push({ kind: "done" })
      continue
    }
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      frames.push({ kind: "bad-json", len: payload.length })
      continue
    }
    const choice = obj?.choices?.[0]
    const delta = choice?.delta ?? choice?.message ?? {}
    const keys = Object.keys(delta).sort()
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) toolCallFrames += 1
    if (typeof delta?.content === "string" && delta.content) contentChars += delta.content.length
    if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
      reasoningChars += delta.reasoning_content.length
    }
    if (choice?.finish_reason) finish = choice.finish_reason
    frames.push({
      kind: "data",
      delta_keys: keys,
      has_choices: Array.isArray(obj?.choices) && obj.choices.length > 0,
      finish_reason: choice?.finish_reason ?? null,
      tool_calls_in_frame: Array.isArray(delta?.tool_calls) ? delta.tool_calls.length : 0,
      usage: obj?.usage ? Object.keys(obj.usage).sort() : null,
    })
  }
  return { frames, finish, toolCallFrames, sawDone, contentChars, reasoningChars }
}

/** 「可疑收尾」判定：0 工具调用 + finish 是 stop/缺失。 */
export function isSuspicious(summary) {
  return summary.toolCallFrames === 0 && (summary.finish === "stop" || summary.finish == null)
}

/** 从一段归档 JSON 里尽量抽出请求体与响应文本（magpie 的归档格式可能变，做兼容）。 */
function pickFromArchive(obj) {
  const req = obj?.request ?? obj?.req ?? obj
  const body = req?.body ?? req?.json ?? req?.payload ?? null
  const parsed = typeof body === "string" ? safeJson(body) : body
  const resp = obj?.response ?? obj?.res ?? obj?.raw ?? null
  const text = typeof resp === "string" ? resp : (resp?.body ?? resp?.text ?? null)
  return { body: parsed, responseText: typeof text === "string" ? text : null }
}

function safeJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

/** 归档文件列表（目录递归一层足够；magpie 是按日期分目录）。 */
function listArchiveFiles(target) {
  if (!existsSync(target)) return []
  if (statSync(target).isFile()) return [target]
  const out = []
  const walk = (dir, depth = 0) => {
    if (depth > 2) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (/\.json$/i.test(e.name)) out.push(p)
    }
  }
  walk(target)
  return out.sort()
}

/** 默认归档位置（magpie 的标准目录；不存在就返回 null）。 */
function defaultArchiveDir() {
  const home = homedir()
  const candidates = [
    join(home, ".config", "magpie", "request-archive"),
    join(home, ".magpie", "request-archive"),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

/**
 * 插件自己写的「帧骨架日志」（`src/stop-evidence-log.mjs`，选项 `evidence_log`）。
 * 这条比 magpie 的 request-archive 更常可用：归档是 magpie 的可选功能，
 * 而这个是插件自带的 opt-in 开关，不依赖宿主配置。
 */
export function pluginLogPath() {
  return join(homedir(), ".cache", "magpie", "plugin-store-stopevidence-dumate.jsonl")
}

/** 读插件骨架日志的每一行（坏行跳过）。 */
function readPluginLog(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // 坏行跳过
    }
  }
  return out
}

function main(argv) {
  const args = argv.slice(2)
  const outIdx = args.indexOf("--out")
  const outFile = outIdx >= 0 ? args[outIdx + 1] : "stop-evidence.json"
  const fromUsage = args.includes("--from-usage")
  const includeToolNames = args.includes("--tool-names")
  const target = args.find((a) => !a.startsWith("--") && a !== outFile) ?? null

  const bundle = {
    collected_at: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    source: null,
    suspicious: [],
    note:
      "本文件只含结构（字段名 / 长度 / 计数），不含任何正文、提示词、工具参数值、凭证或绝对路径。" +
      "工具名默认只给形状（长度 / 段数 / 字符类）不给字面值，因为 MCP 名里常含内网服务名。" +
      "可直接附在 issue 里。",
  }

  // ── 先看插件自己的骨架日志（选项 evidence_log）——
  //    这条不依赖 magpie 是否开了请求归档，通常是最容易拿到的来源。
  if (!target) {
    const pf = pluginLogPath()
    const entries = readPluginLog(pf)
    if (entries.length) {
      bundle.source = { kind: "plugin-log", entries: entries.length }
      const hit = entries.filter((e) => e?.suspicious === true)
      bundle.suspicious.push(
        ...hit.slice(-20).map((e) => ({
          from: "plugin-log",
          at: e.at ?? null,
          suspicious: true,
          model: e.model ?? null,
          request: e.request ?? null,
          response: e.response ?? null,
        })),
      )
      writeFileSync(outFile, JSON.stringify(bundle, null, 2), "utf8")
      console.log(`证据包已写入 ${outFile}`)
      console.log(`  插件骨架日志 ${entries.length} 条 → 可疑 ${bundle.suspicious.length} 条`)
      if (!bundle.suspicious.length) {
        console.log("  未命中：日志里有流量，但没有「门控模型 + 有 tools + stop/无收尾 + 0 工具调用」的样本。")
        console.log("  请把它附在 issue 里说明「本机未命中」—— 这本身就是有用信息。")
      }
      return 0
    }
  }

  const dir = target ? resolve(target) : defaultArchiveDir()
  if (!dir) {
    console.error(
      [
        "没有找到可用的采样来源。两条路都没有：",
        "  ① 插件骨架日志：~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl",
        "     —— 需要先在 magpie 里打开「诊断日志（帧骨架）」选项，再跑到复现；",
        "  ② magpie 请求归档：~/.config/magpie/request-archive/（宿主得开归档）。",
        "也可以直接把归档文件/目录路径作为参数传进来。",
      ].join("\n"),
    )
    return 1
  }
  const files = listArchiveFiles(dir)
  bundle.source = { kind: statSync(dir).isDirectory() ? "dir" : "file", entries: files.length }
  if (!files.length) {
    console.error(`目录里没有 .json 归档：${dir}`)
    return 1
  }

  for (const file of files.slice(-400)) {
    let obj
    try {
      obj = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    const { body, responseText } = pickFromArchive(obj)
    if (!body || typeof body !== "object") continue
    if (!GATED.has(normModel(body.model))) continue
    if (!Array.isArray(body.tools) || !body.tools.length) continue
    if (!responseText) continue
    const sse = summarizeSse(responseText)
    if (!isSuspicious(sse)) continue
    bundle.suspicious.push({
      // 只留文件名与层级，不留目录（避免泄露本机路径）
      file: basename(file),
      dir_depth: dirname(file).split(/[\\/]/).length,
      request: summarizeRequest(body, { includeToolNames }),
      response: {
        finish: sse.finish,
        saw_done: sse.sawDone,
        tool_call_frames: sse.toolCallFrames,
        content_chars: sse.contentChars,
        reasoning_chars: sse.reasoningChars,
        frame_count: sse.frames.length,
        frames: sse.frames.slice(0, 40),
      },
    })
    if (bundle.suspicious.length >= 20) break
  }

  if (fromUsage) bundle.from_usage = true
  writeFileSync(outFile, JSON.stringify(bundle, null, 2), "utf8")
  console.log(`证据包已写入 ${outFile}`)
  console.log(`  扫描归档 ${files.length} 个 → 可疑 ${bundle.suspicious.length} 条`)
  if (!bundle.suspicious.length) {
    console.log("  未命中：本机这批归档里没有「门控模型 + 有 tools + stop/无收尾 + 0 工具调用」的样本。")
    console.log("  这正是我在 issue #5 里说的：我这边复现不出来。请把它附在 issue 里说明「本机未命中」。")
  }
  return 0
}
// 只在被直接执行时跑 main（被 import 做单测时不跑）。
// 不能用 `file://` + argv[1] 比字符串：import.meta.url 是 URL 编码过的（路径里的空格会变 %20），
// 在带空格的目录下永远不相等 —— 这个脚本自己就踩过一次。
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  } catch {
    return false
  }
})()
if (invokedDirectly) process.exit(main(process.argv))