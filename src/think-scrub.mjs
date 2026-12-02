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

const OPEN = "<think>"
const CLOSE = "</think>"

/** text 末尾有多长是 tag 的前缀（跨 chunk 时保留半个标签）。 */
function pendingPrefix(text, tag) {
  const max = Math.min(text.length, tag.length - 1)
  for (let k = max; k > 0; k -= 1) {
    if (text.endsWith(tag.slice(0, k))) return k
  }
  return 0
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
          const end = buf.indexOf(CLOSE)
          if (end !== -1) {
            buf = buf.slice(end + CLOSE.length)
            inThink = false
            continue
          }
          // 未闭合：丢弃到流尾；非 final 时保留可能是 CLOSE 前缀的尾部
          const keep = final ? 0 : pendingPrefix(buf, CLOSE)
          buf = keep ? buf.slice(buf.length - keep) : ""
          return out
        }

        const start = buf.indexOf(OPEN)
        const loneEnd = buf.indexOf(CLOSE)
        let cut = -1
        let opens = false
        if (start !== -1 && (loneEnd === -1 || start < loneEnd)) {
          cut = start
          opens = true
        } else if (loneEnd !== -1) {
          cut = loneEnd
        }
        if (cut !== -1) {
          out += buf.slice(0, cut)
          if (opens) {
            buf = buf.slice(cut + OPEN.length)
            inThink = true
          } else {
            buf = buf.slice(cut + CLOSE.length)
          }
          continue
        }

        if (final) {
          out += buf
          buf = ""
          return out
        }
        const keep = Math.max(pendingPrefix(buf, OPEN), pendingPrefix(buf, CLOSE))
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
