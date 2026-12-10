// src/tool-shape.mjs —— 工具定义修形（只在被上游 400/422 拒绝后、重发前用）
//
// 为什么不默认改：本仓库的铁律是「工具 schema 绝不改」（src/chat.mjs）。但 DuMate 网关的
// 一部分后端比 OpenAI 官方严，合法请求也会被拒（2026-12-08 社区实测记录：
// kimi-k31 / deepseek-v41-flash / qwen4-max）：
//   {"code":"malformed_json","message":"Invalid request: tools.function.parameters.type must be \"object\", got ..."}
//   {"code":"invalid_argument","message":"Invalid Argument"}
// 所以这里做成「兜底重发」：第一次照原样发；只有上游明确拒绝、且请求带工具定义时，
// 才把形状修成上游认的样子重发一次。成功的请求一个字节都不经过这里。
//
// 只做等价收敛，不删带约束的键（$defs / definitions / exclusiveMin* / additionalProperties）：
//   · 顶层 parameters 必须是 {type:"object", properties:{…}}
//   · type 是数组 → 取第一个非 null 的类型；缺 type → 按结构推断
//   · 布尔 / 非对象 schema → 空对象 schema（上游不认布尔 schema；这里是「能发出去」优先）
//   · required 只保留字符串项
//   · 历史 tool_calls[].function.arguments 必须是字符串
//   · 空 tools 连同 tool_choice 一起删；parallel_tool_calls 删

const MAX_DEPTH = 24

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 缺 type 时按结构推断；推断不出按 string（比猜 object 伤害小）。 */
function inferType(schema) {
  if (isPlainObject(schema.properties) || Array.isArray(schema.required)) return "object"
  if (schema.items !== undefined || Array.isArray(schema.prefixItems)) return "array"
  if (schema.const !== undefined && schema.const !== null) return typeof schema.const
  if (Array.isArray(schema.enum)) {
    const first = schema.enum.find((value) => value !== null && value !== undefined)
    if (first !== undefined) return typeof first
  }
  return "string"
}

/** 把单个 JSON Schema 修成上游认的形状。返回新对象，不改入参。 */
export function fixSchema(schema, depth = 0) {
  // 布尔 / 缺失 / 非对象 schema：这些后端不认
  if (!isPlainObject(schema)) return { type: "object", properties: {} }
  const out = { ...schema }

  // 纯 $ref 引用：类型由被引用方决定，不猜（猜错比不猜更糟）
  const refOnly = out.type === undefined && typeof out.$ref === "string"
  if (Array.isArray(out.type)) {
    const first = out.type.find((type) => typeof type === "string" && type !== "null")
    out.type = typeof first === "string" ? first : "string"
  }
  if (!refOnly && (typeof out.type !== "string" || !out.type)) out.type = inferType(out)

  if (!refOnly) {
    if (out.type === "object") {
      if (isPlainObject(out.properties)) {
        const properties = {}
        for (const [name, sub] of Object.entries(out.properties)) {
          properties[name] = depth < MAX_DEPTH ? fixSchema(sub, depth + 1) : sub
        }
        out.properties = properties
      }
    } else if ("properties" in out) {
      // 不是 object 却带 properties：上游会困惑
      delete out.properties
    }
  }

  if (out.items !== undefined) {
    const fix = (sub) => (depth < MAX_DEPTH ? fixSchema(sub, depth + 1) : sub)
    out.items = Array.isArray(out.items) ? out.items.map(fix) : fix(out.items)
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((sub) => (depth < MAX_DEPTH ? fixSchema(sub, depth + 1) : sub))
  }

  if (out.required !== undefined) {
    const required = Array.isArray(out.required) ? out.required.filter((item) => typeof item === "string") : []
    if (required.length) out.required = required
    else delete out.required
  }
  return out
}

/** 修单个工具定义。内建工具类型（没有 function 的）不动。 */
export function fixTool(tool) {
  if (!isPlainObject(tool) || !isPlainObject(tool.function)) return tool
  const fn = { ...tool.function }
  const parameters = fixSchema(fn.parameters)
  if (parameters.type !== "object") parameters.type = "object"
  if (!isPlainObject(parameters.properties)) parameters.properties = {}
  fn.parameters = parameters
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") delete fn.strict
  return { ...tool, function: fn }
}

/** 历史 tool_calls[].function.arguments 必须是字符串。 */
export function fixToolCall(toolCall) {
  if (!isPlainObject(toolCall) || !isPlainObject(toolCall.function)) return toolCall
  const args = toolCall.function.arguments
  if (typeof args === "string") return toolCall
  let text = "{}"
  if (args !== undefined && args !== null) {
    try {
      text = JSON.stringify(args)
    } catch {
      text = "{}"
    }
  }
  return { ...toolCall, function: { ...toolCall.function, arguments: text } }
}

/**
 * 修整个 chat/completions 请求体。
 * @param {string} bodyText
 * @returns {{text:string, changed:boolean}} 没得修时原样返回入参文本
 */
export function fixToolShape(bodyText) {
  if (typeof bodyText !== "string" || !bodyText) return { text: bodyText, changed: false }
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return { text: bodyText, changed: false }
  }
  if (!isPlainObject(body)) return { text: bodyText, changed: false }
  let changed = false

  // ① tools：空数组 / 非数组连 tool_choice 一起删（空数组也会被这些后端拒）
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      delete body.tools
      if (body.tool_choice !== undefined) delete body.tool_choice
      changed = true
    } else {
      const fixed = body.tools.map(fixTool)
      if (JSON.stringify(fixed) !== JSON.stringify(body.tools)) {
        body.tools = fixed
        changed = true
      }
    }
  }

  // ② 历史 tool_calls 的 arguments
  if (Array.isArray(body.messages)) {
    const messages = body.messages.map((message) => {
      if (!isPlainObject(message) || !Array.isArray(message.tool_calls)) return message
      const calls = message.tool_calls.map(fixToolCall)
      return JSON.stringify(calls) === JSON.stringify(message.tool_calls) ? message : { ...message, tool_calls: calls }
    })
    if (JSON.stringify(messages) !== JSON.stringify(body.messages)) {
      body.messages = messages
      changed = true
    }
  }

  // ③ 这些后端不认 parallel_tool_calls —— 但它是 OpenAI 合法字段，
  //    只有前面真的改了工具形状（=上游确实卡在工具定义上）才顺手去掉，
  //    否则单独删它会把一个本来合规的请求改成违背后的重发。
  if (body.parallel_tool_calls !== undefined && changed) {
    delete body.parallel_tool_calls
  }

  return changed ? { text: JSON.stringify(body), changed: true } : { text: bodyText, changed: false }
}

// 只有「点名工具 / 参数形状」的措辞才算。刻意不收裸 `invalid request` ——
// 上下文超长、max_tokens 过大、请求超时都是 invalid_request，重发只会白扣一次积分。
const TOOL_SHAPE_HINT = /tool_call|tool_choice|parallel_tool_calls|tools\.|tools\[|function\.|parameters|properties|jsonschema|json schema|schema|malformed|invalid[ _-]?argument|工具参数|工具定义/i

// 明确是业务 / 预算 / 风控的问题：命中就不重发，哪怕同一句话里也提到了 parameters。
const NOT_TOOL_SHAPE = /context[ _-]?length|context[ _-]?window|maximum context|too many tokens|max_tokens|token limit|余额不足|积分不足|quota|rate[ _-]?limit|too many requests|audit|content[ _-]?filter|风控|敏感|超时|timeout|timed out|model.{0,12}not.{0,12}(found|exist)/i

/**
 * 上游的 400/422 文案看起来和工具定义 / 请求形状有关。
 * 内容风控（AuditFailed、「暂时无法回答」）与预算 / 超时这类业务错误不重发 —— 重发也是白搭。
 */
export function looksLikeToolShapeIssue(text) {
  const value = String(text ?? "")
  if (!value) return false
  if (NOT_TOOL_SHAPE.test(value)) return false
  return TOOL_SHAPE_HINT.test(value)
}
