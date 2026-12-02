// src/name-clamp.mjs —— 把请求体里所有「name」位置归一化到上游硬上限以内
//
// 背景（issue #3）：客户端（Claude Code 桌面端）在历史里留下了一条工具调用名被解析残缺后
// 的超长字符串（200 字符）。上游把 Anthropic messages 转成 Responses 风格 input 数组后报：
//   Invalid 'input[118].name': string too long. Expected a string with maximum length 128,
//   but got a string with length 200 instead.   （code=string_above_max_length）
// 一条畸形历史就把整轮 /compact 打死，且**每次都会 400**（历史留在会话里）。
//
// 设计（纯正向，不改变任何语义）：
//   · 只处理 `name` 字段本身，不增删消息、不改 id、不改 content；
//   · 工具结果与工具调用的映射走 `tool_call_id` / `tool_use_id`，**不靠 name**，
//     所以 name 归一化不破坏映射；
//   · 截断带 8 位内容哈希后缀（`前 119 字符 + _ + 8 hex` = 128），
//     保证「两个不同的长名」不会截成同一个，避免工具名撞车；
//   · 只处理形如标识符的 name（消息级 name 可能是人名/昵称，同样按同一规则处理）；
//   · 幂等：已 ≤128 的值原样返回（调用方据此保持零拷贝）。

import { createHash } from "node:crypto"

/** 上游硬上限（issue #3 实测）。 */
export const NAME_MAX = 128

/** 截断后缀长度：`_` + 8 hex。 */
const HASH_LEN = 8
const SEP = "_"

/** 零宽/控制字符：会让「看起来 128 实际更长」或让上游判非法。 */
const INVISIBLE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g

/**
 * 归一化单个 name：去不可见字符 → 超长则截断 + 哈希后缀。
 * @param {unknown} value
 * @returns {string|undefined} 归一化结果；非字符串或空串返回 undefined（调用方不动原值）
 */
export function clampName(value) {
  if (typeof value !== "string") return undefined
  const cleaned = value.replace(INVISIBLE, "")
  if (!cleaned) return undefined
  if (cleaned.length <= NAME_MAX) return cleaned === value ? undefined : cleaned
  const digest = createHash("sha256").update(cleaned).digest("hex").slice(0, HASH_LEN)
  const keep = NAME_MAX - HASH_LEN - SEP.length
  return `${cleaned.slice(0, keep)}${SEP}${digest}`
}

/**
 * 就地归一化请求体里所有 name 位置。返回是否改动过（调用方决定是否重新序列化）。
 *
 * 覆盖：
 *   · `messages[].name`
 *   · `messages[].tool_calls[].function.name`（chat 形态历史）
 *   · `messages[].content[]` 的 `name`（Anthropic 形态 tool_use / tool_result / function_call）
 *   · `input[]` 与 `input[].content[]` 的 `name`（Responses 形态，magpie 已转换后的样子）
 *
 * **故意不动** `tools[].function.name` 与 `tool_choice.function.name`：
 * 那是我们声明给上游的工具目录，改名会让模型按新名调用、客户端却按原名匹配 → 工具直接失灵。
 * 若真的超长，改名的代价（工具全废）大于不改（明确 400），按「有代价 ⇒ 不做」处理。
 *
 * @param {object} body 已解析的请求体
 * @returns {{changed:boolean, clamped:number}}
 */
export function clampBodyNames(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { changed: false, clamped: 0 }
  let clamped = 0

  const apply = (holder, key = "name") => {
    if (!holder || typeof holder !== "object") return
    const next = clampName(holder[key])
    if (next === undefined) return
    holder[key] = next
    clamped += 1
  }

  const walkContent = (content) => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      apply(part)
    }
  }

  const walkMessage = (m) => {
    if (!m || typeof m !== "object") return
    apply(m)
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function && typeof tc.function === "object") apply(tc.function)
      }
    }
    walkContent(m.content)
  }

  if (Array.isArray(body.messages)) for (const m of body.messages) walkMessage(m)
  // Responses 形态（magpie 转完之后的 input 数组）：item 自带 name，或 content 数组里的 name。
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue
      apply(item)
      walkContent(item.content)
    }
  }

  return { changed: clamped > 0, clamped }
}
