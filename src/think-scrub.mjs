// src/think-scrub.mjs —— 剥离上游写进 delta.content 的 <think> 推理文本
//
// 背景（issue #1）：gpt-6-1-sol / gpt-6-2-astra 的 chat SSE 会把推理摘要以
// `<think>…</think>` 文本混在 choices[].delta.content 里。原样转发会让客户端
// 把它当正文落盘，历史里逐轮累积。本模块在流式层剥离：
//   · 跨分片状态机：标签可能被拆在两个 delta 里（`<thi` + `nk>`）；
//   · 落单的 </think> 也剥离；
//   · 未闭合的 <think> 丢弃到流尾（与流式行为一致）；
//   · 只改 choices[].delta.content，其它字段与帧原样；
//   · 默认丢弃，不转 reasoning_content（issue 建议的取舍 2）。

// 标签形态兼容（纯正向加固，2026-12-02 独立对抗测试发现）：
//   · 大小写：上游可能写 <THINK> / <Think>；
//   · 属性与空格：`<think >`、`<think class="x">`、`</think >` 都是合法 HTML 形态；
//   · OPEN/CLOSE 用正则识别，pendingPrefix 用「最长可匹配前缀长度」通用实现。
const OPEN_HEAD = "<think"
const CLOSE_HEAD = "</think"
const TAG_RE = /<\/think\s*[^<>]*>|<think\s*[^<>]*>/gi

/** text 末尾有多长是 tag 的前缀（跨 chunk 时保留半个标签）。大小写不敏感。 */
function pendingPrefix(text, tag) {
  const max = Math.min(text.length, tag.length - 1)
  const lower = text.toLowerCase()
  const t = tag.toLowerCase()
  for (let k = max; k > 0; k -= 1) {
    if (lower.endsWith(t.slice(0, k))) return k
  }
  return 0
}

/** 找下一个 <think ...> / </think ...>（大小写不敏感），返回 {index, length, opens}。 */
function nextTag(buf) {
  TAG_RE.lastIndex = 0
  const m = TAG_RE.exec(buf)
  if (!m) return null
  return {
    index: m.index,
    length: m[0].length,
    opens: !m[0].toLowerCase().startsWith(CLOSE_HEAD),
  }
}

/**
 * 创建跨分片状态机。
 * @returns {{push:(text:string, final?:boolean)=>string}} push 返回可安全输出的正文
 */
export function createThinkScrubber() {
  let buf = ""
  let inThink = false
  return {
    push(text, final = false) {
      buf += text
      let out = ""
      for (;;) {
        if (inThink) {
          const tag = nextTag(buf)
          // 只有闭合标签才结束推理段；推理段里出现的 <think> 直接吞掉。
          if (tag && !tag.opens) {
            buf = buf.slice(tag.index + tag.length)
            inThink = false
            continue
          }
          if (tag && tag.opens) {
            buf = buf.slice(tag.index + tag.length)
            continue
          }
          // 未闭合：丢弃到流尾；非 final 时保留可能是 CLOSE 前缀的尾部
          const keep = final ? 0 : pendingPrefix(buf, CLOSE_HEAD)
          buf = keep ? buf.slice(buf.length - keep) : ""
          return out
        }

        const tag = nextTag(buf)
        if (tag) {
          out += buf.slice(0, tag.index)
          buf = buf.slice(tag.index + tag.length)
          if (tag.opens) inThink = true
          continue
        }

        if (final) {
          out += buf
          buf = ""
          return out
        }
        const keep = Math.max(pendingPrefix(buf, OPEN_HEAD), pendingPrefix(buf, CLOSE_HEAD))
        out += keep ? buf.slice(0, buf.length - keep) : buf
        buf = keep ? buf.slice(buf.length - keep) : ""
        return out
      }
    },
  }
}

/** 重写一个 SSE 帧（多行）；只有 delta.content 真正变化时才重写该 data 行。 */
function rewriteFrame(frame, scrubbers) {
  const lines = frame.split("\n")
  let changed = false
  const out = lines.map((line) => {
    const cr = line.endsWith("\r") ? "\r" : ""
    const bare = cr ? line.slice(0, -1) : line
    if (!bare.startsWith("data:")) return line
    const payload = bare.slice(5).trimStart()
    if (!payload || payload === "[DONE]") return line
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      return line
    }
    const choices = Array.isArray(obj?.choices) ? obj.choices : null
    if (!choices?.length) return line
    let localChanged = false
    for (const choice of choices) {
      const delta = choice?.delta
      if (!delta || typeof delta.content !== "string") continue
      const key = Number.isInteger(choice.index) ? choice.index : 0
      let scrubber = scrubbers.get(key)
      if (!scrubber) {
        scrubber = createThinkScrubber()
        scrubbers.set(key, scrubber)
      }
      const cleaned = scrubber.push(delta.content)
      if (cleaned !== delta.content) {
        delta.content = cleaned
        localChanged = true
      }
    }
    if (!localChanged) return line
    changed = true
    return `data: ${JSON.stringify(obj)}${cr}`
  })
  return { text: out.join("\n"), changed }
}

/**
 * 包一层 SSE 流：剥离 choices[].delta.content 里的 <think> 文本。
 * 只应在门控模型 + text/event-stream 的 200 响应上调用。
 * @param {ReadableStream<Uint8Array>} stream 上游 body
 * @returns {ReadableStream<Uint8Array>} 剥离后的新流
 */
export function scrubThinkSSE(stream) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const scrubbers = new Map()
  let buffer = ""

  // 处理完整帧；final=true 时把尾巴当作最后一帧（无空行结尾）
  const drain = (final) => {
    let out = ""
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buffer)
      if (!m) break
      const frame = buffer.slice(0, m.index)
      buffer = buffer.slice(m.index + m[0].length)
      out += rewriteFrame(frame, scrubbers).text + m[0]
    }
    if (final && buffer) {
      out += rewriteFrame(buffer, scrubbers).text
      buffer = ""
    }
    return out
  }

  return new ReadableStream({
    async start(controller) {
      const reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const out = drain(false)
          if (out) controller.enqueue(encoder.encode(out))
        }
        buffer += decoder.decode()
        const tail = drain(true)
        if (tail) controller.enqueue(encoder.encode(tail))
        controller.close()
      } catch (e) {
        controller.error(e)
      } finally {
        reader.releaseLock?.()
      }
    },
  })
}

/**
 * 非流式 JSON 响应同样要剥离（issue #1 补充：客户端走 Responses API 时，
 * magpie 有时用 `stream:false` 取上游，此时正文在 `choices[].message.content`）。
 * 只改 message.content / delta.content，其它字段原样；不改则返回 null（调用方复用原对象）。
 * @param {object} body 已解析的响应体
 * @returns {object|null} 改过的副本，或 null 表示无需改动
 */
export function scrubThinkJSON(body) {
  const choices = Array.isArray(body?.choices) ? body.choices : null
  if (!choices?.length) return null
  let changed = false
  const out = choices.map((choice) => {
    if (!choice || typeof choice !== "object") return choice
    let next = null
    for (const key of ["message", "delta"]) {
      const node = choice[key]
      if (!node || typeof node.content !== "string" || !node.content) continue
      const scrubber = createThinkScrubber()
      const cleaned = scrubber.push(node.content, true)
      if (cleaned !== node.content) {
        next ??= { ...choice }
        next[key] = { ...node, content: cleaned }
      }
    }
    if (next) changed = true
    return next ?? choice
  })
  return changed ? { ...body, choices: out } : null
}

/** Remove inline  thinking blocks (depth-aware; an unclosed block drops the rest). */
export function stripThinkText(input) {
  const s = String(input ?? "")
  const lower = s.toLowerCase()
  let out = ""
  let depth = 0
  let i = 0
  while (i < s.length) {
    const open = lower.indexOf("<think", i)
    const close = lower.indexOf("</think>", i)
    if (depth === 0) {
      if (close >= 0 && (open < 0 || close < open)) {
        i = close + 8
        continue
      }
      if (open < 0) {
        out += s.slice(i)
        break
      }
      out += s.slice(i, open)
      const gt = s.indexOf(">", open)
      if (gt < 0) break
      depth = 1
      i = gt + 1
      continue
    }
    if (open >= 0 && (close < 0 || open < close)) {
      const gt = s.indexOf(">", open)
      if (gt < 0) break
      depth += 1
      i = gt + 1
      continue
    }
    if (close >= 0) {
      depth -= 1
      i = close + 8
      continue
    }
    break
  }
  return out
}
