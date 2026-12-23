// 把上游错误状态翻译成宿主能够正确处理的状态，同时保留请求本身的错误语义

// 注意：这里**不能** `import { retryAfter } from "./http.mjs"` —— http.mjs 反过来
// 依赖本文件的 isModelUnserved，形成循环依赖。等待时长的计算逻辑很短，
// 就近实现一份（http.mjs 的同名导出继续给外部/测试用，两者行为一致）。
const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 30 * 60_000

/**
 * 从上游响应里算出该等多久（毫秒）。
 * 优先级：`guard-retry-after-ms`（百度搭子实际用的自定义头，毫秒）
 *        > 标准 `retry-after`（秒数或 HTTP-date）> 默认退避。
 */
function waitMsOf(res, attempt = 0, now = Date.now) {
  const guard = res?.headers?.get?.("guard-retry-after-ms")
  if (guard != null && /^\d+$/.test(String(guard).trim())) {
    const ms = Number(String(guard).trim())
    // 头存在就用它（含 0：那表示「立刻可重试」，但限制器仍要求 ≥1 秒，避免打转）
    if (Number.isFinite(ms)) return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms))
  }
  const header = res?.headers?.get?.("retry-after")
  const seconds = header == null
    ? NaN
    : /^\d+$/.test(header.trim())
      ? Number(header)
      : (Date.parse(header) - now()) / 1000
  const fallback = [5000, 20_000][attempt] ?? 20_000
  const ms = Number.isFinite(seconds) ? seconds * 1000 : fallback
  return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms))
}

/** 账户余额或配额已经不足 */
const MONEY =
  /(?:积分|点数|余额|额度|配额|钱包)[^。．!！\n]{0,10}(?:不足|用尽|耗尽|不够|已用完|为零|为 ?0)|(?:不足|用尽|耗尽|不够)[^。．!！\n]{0,6}(?:积分|点数|余额|额度)|欠费|请充值|需要充值|充值通道|充值后|insufficient\s+(?:credit|credits|balance|funds?|points?|quota)|(?:credit|credits|balance|funds?|points?|quota)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted|empty|zero|too\s+low)|out\s+of\s+(?:credits?|funds?|points?|balance|quota)|no\s+(?:credits?|balance|quota)(?:\s+(?:left|remaining))?|insufficient_quota|exceeded\s+your\s+current\s+quota/i

/** 上游超时：宿主应按可重试的 504 处理 */
const UPSTREAM_TIMEOUT = /\btimeout\b|\btimed?\s*out\b|超时/i

/** 上游暂时不可用：宿主应退避后重试，而不是当成渠道永久异常 */
const UPSTREAM_UNAVAILABLE =
  /temporarily\s+unavailable|暂时(?:不可用|无法使用)|临时(?:不可用|无法使用)|上游(?:服务)?不可用|服务(?:暂时|临时)?不可用|(?:upstream|service|gateway)(?:\s+is)?\s+(?:temporarily\s+)?unavailable/i

/** 上游渠道自身异常，换用其他渠道可能恢复 */
const CHANNEL_DOWN =
  /bad[_ ]response[_ ]status[_ ]code|bad\s+response\s+status\s+code|no\s+available\s+channels?|无可用渠道|所有渠道|上游(?:服务)?(?:错误|异常|失败)|网关(?:错误|异常)|upstream\s+(?:error|failure)/i

/** 模型未提供服务，不应误判为整个账户登录失效 */
const MODEL_UNSERVED =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|未授权|已下线|已停用)|无权(?:访问|使用)(?:该|此)?模型|(?:no such|unknown|invalid|unsupported)\s+model|model[^。\n]{0,80}(?:not\s+(?:supported|accessible|available|found|enabled|allowed|permitted|exist)|does\s?n[o']?t\s+exist)|model_not_found|not\s+(?:authorized|permitted)\s+to\s+(?:use|access)\s+(?:this\s+)?model/i

/** 只有明确指出频率或请求数限制时才判定为限流 */
const RATE_LIMIT = /每分钟|每秒|一分钟内|频率限制|请求(?:数|频率)限制|rate.?limit|too many requests|per\s+(?:second|sec|minute|min)\b|\b[rt]p[ms]\b|throttl/i

/** 请求过长需要压缩输入，换渠道无法解决 */
const TOO_LONG =
  /max_tokens|max_output_tokens|max_completion_tokens|context[_ ](?:length|window|limit)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|too\s+many\s+(?:input\s+|prompt\s+)?tokens|token\s+limit\s+exceeded|reduce\s+the\s+length\s+of\s+the\s+messages|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文/i

/** 这条错误文案是不是账户余额或配额不足 */
export function isMoneyRefusal(text) {
  return MONEY.test(String(text ?? ""))
}

/** 这条错误文案是不是上游超时 */
export function isUpstreamTimeout(text) {
  return UPSTREAM_TIMEOUT.test(String(text ?? ""))
}

/** 这条错误文案是不是上游暂时不可用 */
export function isUpstreamUnavailable(text) {
  return UPSTREAM_UNAVAILABLE.test(String(text ?? ""))
}

/** 这条错误文案是不是上游渠道自身异常 */
export function isChannelDown(text) {
  return CHANNEL_DOWN.test(String(text ?? ""))
}

/** 这条错误文案是不是模型未提供服务 */
export function isModelUnserved(text) {
  return MODEL_UNSERVED.test(String(text ?? ""))
}

/**
 * 把上游状态与错误文案映射为目标状态；返回 0 表示保持原响应。
 *
 * **400/422**：请求侧错误，需要分类（超时/余额/渠道/模型/限流各有去向）。
 *
 * **5xx 且错误体明确说「模型不存在 / 该模型不可用」**：上游的中转层常把
 * `model_not_found` 包在 502/503 里返回（2026-12-03 实测：gpt-6 系列全部
 * 返回 502，体内是 `"code":"model_not_found"`）。这种情况必须落 **404**，
 * 否则宿主把它当「渠道坏了」，会把**整个账号**罚下去，而不是只搁置这一个模型 ——
 * 代价是上游抖动一次，用户所有模型一起不可用。见 ERROR-CODES 表 `model_not_found → 404`。
 *
 * 其余 5xx 一律不动（那是真的上游故障，落 503/502 让宿主退避换号）。
 */
export function classifyRefusal(status, text) {
  const t = String(text ?? "")

  // 5xx 里只挑「模型级」错误改判 404；其它 5xx 保持原样（真上游故障）
  if (status >= 500 && status <= 599) {
    if (!t) return 0
    // 先排除余额/渠道这类更该按原样处理的语义，避免把「没渠道」误判成「没这个模型」
    if (MONEY.test(t)) return 402
    if (MODEL_UNSERVED.test(t)) return 404
    return 0
  }

  if (status !== 400 && status !== 422) return 0
  if (!t) return 0

  // 顺序即优先级：
  //   ① 请求过长 → 放行（换渠道解决不了）
  //   ② **余额/配额 → 402**（没钱是账户级事实，优先级高于「哪个模型坏了」；
  //      402 会引导用户去充值，判成 404 只会让他换模型然后继续撞墙）
  //   ③ **模型级 → 404**：上游中转错误体常把渠道措辞和 model_not_found 写在一起，
  //      例如 "Backend response status code[503]: …{"code":"model_not_found",…"No available
  //      channel for model gpt-6.2-astra"}" —— CHANNEL_DOWN 与 MODEL_UNSERVED 会同时命中。
  //      此处 model_not_found 是根因，"bad response status code" 只是转发措辞，
  //      按 R4 判 404 才能只搁置该模型；判 502 会让宿主把账号下所有模型一起罚下。
  //   ④ 再区分超时 / 暂不可用 / 渠道 / 限流
  if (TOO_LONG.test(t)) return 0
  if (MONEY.test(t)) return 402
  if (MODEL_UNSERVED.test(t)) return 404
  if (UPSTREAM_TIMEOUT.test(t)) return 504
  if (UPSTREAM_UNAVAILABLE.test(t)) return 503
  if (CHANNEL_DOWN.test(t)) return 502
  if (RATE_LIMIT.test(t)) return 429
  return 0
}

/**
 * 把非 JSON 响应体压缩成一句可展示的摘要。
 * HTML 只保留标题与状态，普通文本最多保留前 200 个字符。
 */
export function upstreamText(text, status) {
  const t = String(text ?? "").trim()
  if (!t) return ""
  if (t.startsWith("<")) {
    const title = (t.match(/<title[^>]*>([^<]{0,80})<\/title>/i)?.[1] || "").trim()
    const shown = title && title !== String(status) ? `（${title}）` : ""
    return `上游返回 HTML 错误页${shown}，不是接口响应（HTTP ${status}）`
  }
  return t.slice(0, 200)
}

const REASON = {
  402: "Payment Required",
  404: "Not Found",
  429: "Too Many Requests",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

/**
 * 只改写能够明确分类的错误。
 *
 * 拦截面：400 / 422（请求侧分类）+ 5xx（只为把「模型不存在」改判 404，见 classifyRefusal）。
 * **5xx 不主动改写时保持原响应**，所以读 clone 是安全的 —— 原响应体始终可读，
 * 流式与非流式都没受影响。
 */
export async function rewriteRefusal(res) {
  const status = res?.status
  const isRequestSide = status === 400 || status === 422
  const isServerSide = typeof status === "number" && status >= 500 && status <= 599
  // 429 也要进来：不是为了改状态（本来就是 429），而是为了把上游要求的冷却时长
  // 写进 `retry-after` 头。2026-12-06 之前 429 被直接返回，宿主拿不到时长，
  // 只能按默认短冷却安排，于是「被限流 · 排在最后」反复循环。
  const isRateLimited = status === 429
  if (!isRequestSide && !isServerSide && !isRateLimited) return res

  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }

  // 429 不需要分类（状态已经对），但仍要走下面的头部补齐
  const mapped = isRateLimited ? 429 : classifyRefusal(status, text)
  if (!mapped) return res

  const headers = new Headers(res.headers)
  // 新响应体已经不同于原响应，旧的长度与编码声明不再成立
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("x-magpie-vendor-status", String(status))

  // 429 必须把上游要求的等待时长透传给宿主，否则宿主只能用默认短冷却 →
  // 到点立刻再撞，用户看到「被限流 · 排在最后」反复循环。
  // 2026-12-06 实测：上游给的是自定义头 `guard-retry-after-ms: 1215768`（约 20.3 分钟），
  // 标准 `retry-after` 根本没有。这里换算成秒写回标准头（宿主认这个）。
  if (mapped === 429) {
    try {
      const waitMs = waitMsOf(res, 0)
      if (Number.isFinite(waitMs) && waitMs > 0) headers.set("retry-after", String(Math.ceil(waitMs / 1000)))
    } catch {
      /* 等待时长算不出来就不带，宿主走它自己的默认退避 */
    }
  }

  return new Response(text, {
    status: mapped,
    statusText: REASON[mapped] ?? "",
    headers,
  })
}

/**
 * 把 429 的错误体改写成「点名本次模型」的版本，让宿主只搁置这一个模型。
 *
 * 依据：宿主的 `internal/gateway/routing.go` 里，429 先落 `failRate`，随后
 * `modelLimitedBy()` → `modelNamed()` 决定 rest 键用 `c.restKey()`（整个账号）
 * 还是 `c.restID()`（账号 + 模型）。而 `modelNamed()` 只看一件事 —— **错误体里
 * 有没有出现当前请求的模型名**（`namesModel()` 按独立 token 匹配，带 `dumate/`
 * 前缀时会剥到裸名）。百度搭子的 429 原文是
 * `{"error":{"code":"user_rate_limit_exceeded","message":"user_rate_limit_exceeded. 用户级限流"}}`，
 * 不含模型名，于是单个模型被限流会把同账号**所有**模型一起锁进 `guard-retry-after-ms`
 * 的 30 分钟（2026-12-07 本机实测：`glm-54` 撞一次 429，`dm-auto-model/text.L0`
 * 与 `qwen38-flash` 随后都在 4~42ms 内被本地秒拒，而上游其实仍有额度）。
 *
 * 为什么不改成 404（PR #11 第一版的做法）：宿主判「模型不可用」用的是
 * `unservedWords && !quotaWords && !refusedWords`，限流文案必然命中 `quotaWords`
 * （含 `限流|rate.?limit|频率`），404 只会落进 `failOther` —— 既不再走 `rateRest()`，
 * 又丢掉 `retry-after`（退化成默认短退避、到点继续撞上游），还违反 ERROR-CODES R4。
 *
 * 所以这里**只加前缀**：状态码、`retry-after`、其余头一律不动；非 429 / 非 JSON /
 * 读不到体 / 没有模型名 / 原文已经点过名 —— 全部原样返回（R7 保留上游原文）。
 * 流式响应不受影响：429 的错误体本来就是一次性 JSON，且只读 `clone()`。
 *
 * @param {Response} res 已过 `rewriteRefusal` 的响应（`retry-after` 已算好）
 * @param {string} model 本次请求的模型名；带 `/` 时取最后一段，与宿主剥前缀的行为一致
 */
export async function nameModelOn429(res, model) {
  if (!res || res.status !== 429) return res
  // 宿主拿裸名比对（`vendor/model` 会被它剥成 `model`），这里同样只写裸名，
  // 两种形态都能命中；写成带 `/` 的全名反而匹配不上（token 里没有斜杠）。
  const bare = String(model ?? "").slice(String(model ?? "").lastIndexOf("/") + 1).trim()
  if (!bare) return res

  let body
  try {
    body = JSON.parse(await res.clone().text())
  } catch {
    return res // 不是 JSON 或流已被消费：不改，交给宿主按账号级处理
  }
  const err = body?.error
  if (!err || typeof err !== "object" || Array.isArray(err)) return res

  const original = String(err.message ?? err.msg ?? err.detail ?? "").trim()
  // 幂等：已经以**完整 id token** 点过名才原样交回。子串不算 —— 原文写「glm-540 通道拥堵」时，
  // `includes("glm-54")` 会让本函数跳过，而宿主 `namesModel()` 同样按 token 边界匹配、不会命中；
  // 结果是不点名、宿主继续锁整个账号。所以这里与宿主同一条判据（`:3254` 逐字移植）。
  if (mentionsModelToken(original, bare)) return res

  const secs = Number(res.headers.get("retry-after"))
  const wait = Number.isFinite(secs) && secs > 0 ? `约 ${Math.round(secs)} 秒后恢复` : "稍后恢复"
  err.message = `模型 ${bare} 触发限流：${original || "上游限流"}（${wait}，同账号其它模型不受影响）`

  const headers = new Headers(res.headers)
  headers.delete("content-length") // 体变了，旧的长度声明不再成立
  headers.delete("content-encoding")
  return new Response(JSON.stringify(body), {
    status: res.status, // ← 保持 429，宿主才继续走 rateRest 并认 retry-after
    statusText: res.statusText,
    headers, // ← retry-after 原样带出去
  })
}

/**
 * 错误体里是否已经以**完整 id token** 出现了模型名。
 * 与宿主 `internal/gateway/routing.go` 的 `namesModel()` 同一判据：id 字符 = [a-z0-9._-]，
 * 前一个字符不能是 id 字符（或 `:` 后的 id 字符），后一个字符不能接成更长的 id。
 * 例：name=glm-54 时「glm-540」不算、「glm-54 通道」算、「模型 glm-54」算。
 * @param {string} text 错误体里的原文（或任意字符串）
 * @param {string} name 裸模型名
 * @returns {boolean}
 */
export function mentionsModelToken(text, name) {
  const words = String(text ?? "").toLowerCase()
  const n = String(name ?? "").toLowerCase()
  if (!n) return false
  const idByte = (ch) => (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "-" || ch === "_" || ch === "."
  for (let from = 0; ;) {
    const i = words.indexOf(n, from)
    if (i < 0) return false
    const end = i + n.length
    from = i + 1
    if (i > 0 && (idByte(words[i - 1]) || (words[i - 1] === ":" && i > 1 && idByte(words[i - 2])))) continue
    if (end < words.length) {
      const b = words[end]
      // 句末的 "." 允许（`glm-54.` 算点名过）；后面还接 id 字符的 "." 不算
      if (idByte(b) && !(b === "." && (end + 1 === words.length || !idByte(words[end + 1])))) continue
    }
    return true
  }
}
