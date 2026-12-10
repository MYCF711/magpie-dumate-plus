// src/request-gate.mjs —— 同账号同模型串行（opt-in：开关 request_serial，默认关）
//
// 为什么需要（2026-12-09 本机 usage.jsonl / routing 日志的结论，1692 条 dumate 请求）：
//   DuMate 对「同一账号 + 同一模型」有间隔限制：上一个请求开始后 0.2~3.6 秒内再来一个，
//   就回 429 user_rate_limit_exceeded，并在响应头里要求 20~30 分钟后再试。历史上 8 次触发
//   全是这个形态；同模型请求重叠时失败率 45%（63 个 502、45 个 429），不重叠时 5%（偶发 502）。
//   宿主遇到失败会轮转到下一个账号 —— agent 的一次并行请求能把几个账号挨个罚一遍。
//
// 做法：开关开着时，每个 (账号, 模型) 一条车道 ——
//   · 一次只放一个请求去上游，其余排队（FIFO）；
//   · 相邻两个请求的开始时间间隔不少于 spacingMs（默认 6 秒：实测 ≤3.6 秒会被拒，
//     ≥4 秒的顺序请求未见被拒，留一点余量）；
//   · 车道要等响应被调用方读完 / 取消 / 出错才放下一个 —— 流式响应在输出期间一直占着。
//   开关关着时聊天通道与以前逐字节一致（不排队、不包流）。

/** 相邻两个请求的最小开始间隔。 */
export const SERIAL_SPACING_MS = 6_000
/** 排队上限：超过就算等待超时（调用方的 signal 通常会更早取消）。 */
export const SERIAL_MAX_WAIT_MS = 180_000
/** 调用方拿到响应却一直不读：到点先放车道，避免把后面排队的全部卡死。 */
export const SLOT_IDLE_RELEASE_MS = 60_000

function abortError(reason) {
  const error = Object.assign(new Error("DuMate 请求已取消"), { name: "AbortError" })
  if (reason !== undefined) error.cause = reason
  return error
}

function queueTimeoutError(maxWaitMs) {
  // name 沿用 TimeoutError：聊天通道现有的出口映射会把它落成 504（超时不落 502/404）
  const error = new Error(`同账号同模型串行排队超过 ${Math.round(maxWaitMs / 1000)} 秒仍未轮到（前面的请求还没结束）`)
  error.name = "TimeoutError"
  error.code = "ERR_SERIAL_QUEUE_TIMEOUT"
  return error
}

// 注意：**不要**对车道里的定时器调 unref()。
// 排队的等待只由这些定时器撑着；unref 掉之后事件循环认为没活可干，
// 会提前收尾 —— 在 Linux CI 上表现为「Promise resolution is still pending but
// the event loop has already resolved」，整批排队/间隔用例 cancelledByParent。
// 这些定时器都是短命且一定会被清掉的（放行 / 取消 / 超时都会 clearTimer），
// 留着 ref 不会把进程吊住。
function unref(timer) {
  void timer
}

/**
 * 车道表：key = `${账号}\0${模型}`。各 chatFetch 实例共用同一个（index 在工厂里建一次）。
 *
 * @param {{spacingMs?:number, maxWaitMs?:number, now?:()=>number,
 *          setTimer?:(fn:Function, ms:number)=>any, clearTimer?:Function}} [options]
 */
export function createRequestGate({
  spacingMs = SERIAL_SPACING_MS,
  maxWaitMs = SERIAL_MAX_WAIT_MS,
  // 运行时才解析全局函数：测试用 t.mock.timers 快进时也能接管到
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  /** @type {Map<string, {busy:boolean, lastStartedAt:number, spacing:any, queue:Array}>} */
  const lanes = new Map()
  const laneOf = (key) => {
    let lane = lanes.get(key)
    if (!lane) {
      lane = { busy: false, lastStartedAt: -Infinity, spacing: null, queue: [] }
      lanes.set(key, lane)
    }
    return lane
  }
  const leaveQueue = (lane, waiter) => {
    const index = lane.queue.indexOf(waiter)
    if (index >= 0) lane.queue.splice(index, 1)
    detach(waiter)
  }
  const detach = (waiter) => {
    waiter.signal?.removeEventListener?.("abort", waiter.onAbort)
    if (waiter.timer !== null) clearTimer(waiter.timer)
    waiter.timer = null
  }

  /** 车道空着就放下一个；离上一个开始不足 spacingMs 就先定时等。 */
  function pump(lane) {
    if (lane.busy || lane.queue.length === 0 || lane.spacing !== null) return
    const wait = lane.lastStartedAt + spacingMs - now()
    if (wait > 0) {
      lane.spacing = setTimer(() => {
        lane.spacing = null
        pump(lane)
      }, wait)
      unref(lane.spacing)
      return
    }
    const waiter = lane.queue.shift()
    detach(waiter)
    lane.busy = true
    lane.lastStartedAt = now()
    let released = false
    waiter.resolve(() => {
      if (released) return
      released = true
      lane.busy = false
      pump(lane)
    })
  }

  /**
   * 排队取号；轮到了 resolve 出一个 release（可重复调用，只有第一次算数）。
   * 排队期间调用方取消 → AbortError；等超过 maxWaitMs → TimeoutError。两者都会离开队列。
   *
   * @param {string} key
   * @param {{signal?:AbortSignal}} [options]
   * @returns {Promise<() => void>}
   */
  function acquire(key, { signal } = {}) {
    const lane = laneOf(key)
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null, timer: null }
      if (signal?.aborted) {
        reject(abortError(signal.reason))
        return
      }
      waiter.onAbort = () => {
        leaveQueue(lane, waiter)
        reject(abortError(signal.reason))
      }
      signal?.addEventListener?.("abort", waiter.onAbort, { once: true })
      waiter.timer = setTimer(() => {
        leaveQueue(lane, waiter)
        reject(queueTimeoutError(maxWaitMs))
      }, maxWaitMs)
      unref(waiter.timer)
      lane.queue.push(waiter)
      pump(lane)
    })
  }

  return { acquire }
}

function cancelQuietly(reader) {
  try {
    Promise.resolve(reader?.cancel?.()).catch(() => {})
  } catch {
    // 取消失败不影响已经判定的释放
  }
}

/**
 * 把「响应被读完 / 取消 / 出错」接到 release 上：字节原样透传，不缓冲整个响应。
 * 调用方拿到响应却 idleMs 不来读 → 先放车道（之后照常透传，只是不再跟踪）。
 *
 * @param {Response} res 200 响应
 * @param {() => void} release
 * @param {{signal?:AbortSignal, idleMs?:number, setTimer?:Function, clearTimer?:Function}} [options]
 * @returns {Response}
 */
export function releaseWhenConsumed(
  res,
  release,
  { signal, idleMs = SLOT_IDLE_RELEASE_MS, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (timer) => clearTimeout(timer) } = {},
) {
  if (!res?.body || typeof res.body.getReader !== "function") {
    release()
    return res
  }
  const reader = res.body.getReader()
  let released = false
  let idle = null
  const armIdle = () => {
    if (idle !== null) clearTimer(idle)
    idle = setTimer(finish, idleMs)
    unref(idle)
  }
  function finish() {
    if (released) return
    released = true
    if (idle !== null) clearTimer(idle)
    idle = null
    signal?.removeEventListener?.("abort", onAbort)
    release()
  }
  const onAbort = () => {
    finish()
    cancelQuietly(reader)
  }
  // highWaterMark 0：只有调用方来要数据时才向上游读（不预读）。
  // 这样「pull 迟迟不来」才真的等于「调用方不读」；预读会把这个判断搅乱。
  const stream = new ReadableStream(
    {
      async pull(controller) {
        if (idle !== null) {
          clearTimer(idle)
          idle = null
        }
        let result
        try {
          result = await reader.read()
        } catch (error) {
          finish()
          controller.error(error)
          return
        }
        if (result.done) {
          finish()
          controller.close()
          return
        }
        controller.enqueue(result.value)
        armIdle() // 这一块交出去了，等调用方来要下一块
      },
      cancel(reason) {
        finish()
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  signal?.addEventListener?.("abort", onAbort, { once: true })
  const wrapped = new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers })
  armIdle() // 响应交回去了，调用方可能一个字节都不读
  return wrapped
}
