// src/upstream-guard.mjs —— 上游挂起保护（opt-in：开关 upstream_guard，默认关）
//
// 为什么需要：聊天通道自己不带任何超时，只靠调用方的 signal。上游一旦挂住，
// 这条请求会一直占着并发槽位，直到宿主或客户端自己放弃。社区记录的两种挂法
// （nircikt/magpie-dumate 0.3.4 / 0.3.5 的实测记录，2026-12-08）：
//   ① 连接建好后迟迟不回响应头（60~90 秒才回，也可能一直不回）；
//   ② 先回 `200` + SSE 头，随后只发 `: keepalive` 心跳注释，正文永远不吐。
// ②最坑：状态码已经是 200，宿主只能干等。
//
// 判据只认「真实数据」，正常请求的字节一个不改：
//   · 流式请求等响应头：到点 → 调用方拿到 504 upstream_timeout。
//     非流式请求不设 —— 它的响应头要等整轮生成完才到，和「慢」分不开。
//   · `200` 响应：第一个真实数据块到手之前先不交给调用方（这时还改得了状态码）。
//     到点 → 504；流先结束 → 收到的字节原样回放。
//   · 第一个真实数据块之后：逐块透传，不缓冲、不改写。再静默到点 → 按
//     ERROR-CODES §5 发一帧带 code/status 的错误帧后 close（不许裸断流）。
//   · SSE 的真实数据 = 以 `data:` 开头的行；`: keepalive` 这类注释行不算。
//
// 空闲只累计「正在等上游」的时间：调用方不读的时候不计（那是背压，不是上游静默）。
// 已经输出过正文之后绝不自动重试 —— 会重复内容（ERROR-CODES §5.4）。

import { createStreamReader } from "./stream-reader.mjs"
import { CODES } from "./http.mjs"

/** 默认空闲阈值：3 分钟。整轮 3 分钟没有任何新数据的请求，按挂起处理。 */
export const UPSTREAM_IDLE_MS = 180_000

const PREFIX = "data:"
const BOM = [0xef, 0xbb, 0xbf]
/** src/stream-reader.mjs 的空闲超时错误码；用来区分「超时」和「读失败 / 被取消」。 */
const STREAM_READ_TIMEOUT = "ERR_STREAM_READ_TIMEOUT"
const ANY_CHUNK = { push: () => true }

function seconds(ms) {
  return Math.round(ms / 1000)
}

function timeoutError(message) {
  const error = new Error(message)
  // name 沿用 TimeoutError：聊天通道现有的出口映射会把它落成 504（R8：超时不落 502/404）
  error.name = "TimeoutError"
  error.code = "ERR_UPSTREAM_IDLE"
  return error
}

function cancelQuietly(reader) {
  try {
    Promise.resolve(reader?.cancel?.()).catch(() => {})
  } catch {
    // 取消失败不影响已经判定的超时
  }
}

/**
 * SSE 真实数据判据：跨块状态机，O(1) 内存，不缓存正文。
 * 只有「以 `data:` 开头的行」算数据；注释行（`: keepalive`）和 `event:` / `id:` /
 * `retry:` 这些控制行都不算。流开头的 UTF-8 BOM 会跳过。
 */
export function createSseDataScanner() {
  let matched = 0 // 当前行已匹配上的前缀字节数
  let maybe = true // 当前行仍可能是 data: 行
  let bom = 0 // 已匹配的 BOM 字节数
  return {
    /** 喂一块字节；这块里出现完整的 `data:` 行首时返回 true。 */
    push(chunk) {
      let real = false
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]
        if (bom < 3) {
          if (byte === BOM[bom]) {
            bom++
            continue
          }
          bom = 3
        }
        if (byte === 0x0a) {
          matched = 0
          maybe = true
          continue
        }
        if (!maybe) continue
        if (byte === PREFIX.charCodeAt(matched)) {
          matched++
          if (matched === PREFIX.length) {
            real = true
            maybe = false
          }
        } else {
          maybe = false
        }
      }
      return real
    },
  }
}

/** 请求体是不是流式请求（stream === true）。 */
export function isStreamingBody(bodyText) {
  if (typeof bodyText !== "string" || !bodyText) return false
  try {
    return JSON.parse(bodyText)?.stream === true
  } catch {
    return false
  }
}

/**
 * 等响应头的看门狗。
 *
 * 不能只靠 abort：宿主的 fetch 实现可能不理会 AbortSignal，所以到点必须用
 * Promise.race 保证返回；abort 只是尽力把上游连接真的断开。
 * 超时后才到的响应会被取消 body（释放连接），它之后的异常也有人接，不会变成
 * unhandledRejection。
 *
 * @param {Promise<Response>} pending fetchImpl 的返回值
 * @param {{timeoutMs:number, controller?:AbortController}} [options]
 * @returns {Promise<Response>}
 */
export async function raceForHeaders(pending, { timeoutMs, controller } = {}) {
  if (!(timeoutMs > 0)) return pending
  const promise = Promise.resolve(pending)
  let timedOut = false
  let timer = null
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const error = timeoutError(`DuMate 上游 ${seconds(timeoutMs)} 秒没有返回响应头（上游挂起），已断开`)
      // 先让看门狗落定、再 abort：遵守 signal 的 fetch 会在 abort 的当下就拒绝，
      // 顺序反了 race 会拿到它的 AbortError，超时原因就丢了。
      reject(error)
      try {
        controller?.abort(error)
      } catch {}
    }, timeoutMs)
  })
  promise.then(
    (late) => {
      if (timedOut) cancelQuietly(late?.body)
    },
    () => {},
  )
  try {
    return await Promise.race([promise, watchdog])
  } finally {
    clearTimeout(timer)
  }
}

/** 空闲预算：只累计「发起读 → 读返回」之间的时长；遇到真实数据清零。 */
function createIdleBudget(idleMs, now = Date.now) {
  let used = 0
  let waitStartedAt = null
  return {
    /** 本次读最多还能等多久；同时记下等待起点。 */
    remaining() {
      if (waitStartedAt === null) waitStartedAt = now()
      return Math.max(1, idleMs - used)
    },
    settle() {
      if (waitStartedAt !== null) {
        used += now() - waitStartedAt
        waitStartedAt = null
      }
    },
    reset() {
      used = 0
      waitStartedAt = null
    },
  }
}

/** 流内错误帧（ERROR-CODES §5：必须带 code 和 status，发完 close）。 */
function errorFrame(message) {
  const payload = JSON.stringify({
    error: { message, type: "upstream_error", code: CODES.upstreamTimeout, status: 504 },
  })
  return new TextEncoder().encode(`data: ${payload}\n\n`)
}

function sameResponse(res, stream) {
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers })
}

/** 第一个真实数据块之前流就结束（或出错）：把已收到的字节原样回放。 */
function replay(res, held, error) {
  const stream = new ReadableStream({
    start(controller) {
      if (error) {
        controller.error(error)
        return
      }
      for (const chunk of held) controller.enqueue(chunk)
      controller.close()
    },
  })
  return sameResponse(res, stream)
}

/** 第一个真实数据块之后：逐块透传；再静默到点就发错误帧并关闭。 */
function passThrough(res, { reader, guarded, detector, budget, idleMs, held, signal }) {
  let finished = false
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of held) controller.enqueue(chunk)
    },
    async pull(controller) {
      if (finished) return
      let result
      try {
        result = await guarded.read({ timeoutMs: budget.remaining(), signal })
      } catch (error) {
        finished = true
        cancelQuietly(reader)
        if (error?.code === STREAM_READ_TIMEOUT) {
          controller.enqueue(errorFrame(`DuMate 上游在输出过程中 ${seconds(idleMs)} 秒没有新数据，流已中断`))
          controller.close()
        } else {
          controller.error(error)
        }
        return
      }
      budget.settle()
      if (result.done) {
        finished = true
        controller.close()
        return
      }
      const real = detector.push(result.value)
      controller.enqueue(result.value)
      if (real) budget.reset()
    },
    cancel(reason) {
      finished = true
      return guarded.cancel(reason)
    },
  })
  return sameResponse(res, stream)
}

/**
 * 给 `200` 响应装空闲看门狗。
 *
 * 第一个真实数据块到手之前不返回：静默到点抛 TimeoutError（调用方据此回 504）。
 * 到手之后返回一个逐块透传的 Response；之后再静默到点，在流里发一帧错误帧后关闭。
 *
 * @param {Response} res 上游的 200 响应
 * @param {{idleMs:number, sse?:boolean, signal?:AbortSignal}} [options]
 * @returns {Promise<Response>}
 */
export async function guardResponseBody(res, { idleMs, sse = false, signal } = {}) {
  if (!(idleMs > 0) || !res?.body || typeof res.body.getReader !== "function") return res
  const reader = res.body.getReader()
  const guarded = createStreamReader(reader)
  const detector = sse ? createSseDataScanner() : ANY_CHUNK
  const budget = createIdleBudget(idleMs)
  const held = []

  for (;;) {
    let result
    try {
      result = await guarded.read({ timeoutMs: budget.remaining(), signal })
    } catch (error) {
      cancelQuietly(reader)
      if (error?.code === STREAM_READ_TIMEOUT) {
        throw timeoutError(
          `DuMate 上游返回了 ${res.status}，但 ${seconds(idleMs)} 秒没有正文数据（只有心跳或完全静默），已断开`,
        )
      }
      // 调用方取消或上游读失败：原样交回，让调用方读到同一个错误
      return replay(res, held, error)
    }
    budget.settle()
    if (result.done) return replay(res, held, null)
    held.push(result.value)
    if (detector.push(result.value)) {
      // 首个真实数据到了：TTFB 那段等待不该吃掉后续块的空闲预算。
      budget.reset()
      break
    }
  }

  return passThrough(res, { reader, guarded, detector, budget, idleMs, held, signal })
}
