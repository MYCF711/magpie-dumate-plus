// src/reasoning.mjs —— deepseek-v41-flash 推理档位映射（上游报告 d.4 magpie 版）
//
// 仅当 body.model === "deepseek-v41-flash" 且 reasoning_effort ∈ {none,low,high,max} 才改写：
//   none → 删除 reasoning_effort + thinking:{type:"disabled"} + enable_thinking:false
//   low  → reasoning_effort:"high"（百度渠道 low/high 同强度）+ 显式开
//   high/max → 保留原值 + 显式开
// 其他模型 / 未知档位 / 非 JSON 一律不动（返回原引用）。
//
// ⚠ 省略 reasoning_effort 仍会思考 —— 关闭必须显式 thinking.disabled + enable_thinking:false。
// ⚠ DuanZ 删掉推理映射是回归，不要参考（报告 d.4）。
// 实测（lead 2026-12-01）：v41-flash none→无 reasoning_content，high→有。
//
// 支持 string / ArrayBuffer / TypedArray 请求体；输出统一为 string（或未改动的原值）。

const V41 = "deepseek-v41-flash"
const EFFORTS = new Set(["none", "low", "high", "max"])

function toText(bodyText) {
  if (typeof bodyText === "string") return bodyText
  if (bodyText instanceof ArrayBuffer) return Buffer.from(bodyText).toString("utf8")
  if (ArrayBuffer.isView(bodyText)) {
    return Buffer.from(bodyText.buffer, bodyText.byteOffset, bodyText.byteLength).toString("utf8")
  }
  return null
}

/**
 * @param {string|ArrayBuffer|ArrayBufferView} bodyText
 * @returns {string|*} 改写后的 JSON 字符串；不需要改写时返回原值（同引用）
 */
export function normalizeReasoningBody(bodyText) {
  const text = toText(bodyText)
  if (text === null) return bodyText
  // 快路径：不含模型名或档位字段时不 parse
  if (!text.includes(V41) || !text.includes("reasoning_effort")) return bodyText

  let body
  try {
    body = JSON.parse(text)
  } catch {
    return bodyText
  }
  if (!body || typeof body !== "object" || body.model !== V41) return bodyText
  const effort = body.reasoning_effort
  if (!EFFORTS.has(effort)) return bodyText

  if (effort === "none") {
    delete body.reasoning_effort
    body.thinking = { type: "disabled" }
    body.enable_thinking = false
  } else {
    // 显式 effort 覆盖 SDK/variant 遗留的冲突开关
    body.reasoning_effort = effort === "low" ? "high" : effort
    body.thinking = { type: "enabled" }
    body.enable_thinking = true
  }
  return JSON.stringify(body)
}