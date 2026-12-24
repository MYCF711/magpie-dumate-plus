// src/models.mjs —— DuMate 模型目录（live /models 为主，三态降级）
//
// 来源优先级（lead 2026-12-01 裁定）：
//   ① GET <gateway>/models（Authorization Bearer + X-Dumate-Api-Protocol: openai + 账户/设备头）
//      → {object:"list", data:[{id, limit:{input,output}, modalities:{input,output}, thinking:{mode}}]}
//   ② opencode.json 的 provider.QianfanPersonalQuota.models 补**同 id** 元数据
//      （name/reasoning/tool_call；绝不导入 endpoint/apiKey/headers/plugins）
//   ③ 内置快照 src/models.default.json（22 模型）兜底
//
// 保留集 = live ∩ 已知聊天集（快照 22 ∪ opencode 元数据 ∪ 白名单 ["model-text"]）。
// 内部/非聊天 id 显式排除（实测 live 返回 54 个 id，含路由/校验/嵌入等内部模型）。
//
// 三态降级（坑 17）：
//   · 整接口失败（网络/5xx/非 JSON）→ 内置快照（不返回空表）
//   · 单条缺字段（id/limit/模态）→ 不列（不猜）
//   · 登录失效（401/失效文案）→ 抛 signIn:"expired"
//
// 坑 25：capabilities.input.image 必须显式布尔。
// 坑 35：只按相同 id 合并元数据；未知模型不猜、live 缺项不补回。

import { readFileSync } from "node:fs"
import { GATEWAY_BASE, SDK, GATEWAY_UA } from "./context.mjs"
import { readOpencodeModels, desktopUserDataDir } from "./desktop-import.mjs"
import { messageText } from "./console-api.mjs"

/** 内置快照（上游报告 d.1 的 22 模型，两处独立来源一致） */
const SNAPSHOT = JSON.parse(readFileSync(new URL("./models.default.json", import.meta.url), "utf8")).models

/** 显式排除的内部/非聊天 id（lead 实测裁定，2026-12-01） */
export const EXCLUDED_INTERNAL_IDS = new Set([
  "llm-mock",
  "model-aiassist",
  "model-artifact-validate",
  "model-coding-routing",
  "model-followup",
  "model-gui-use",
  "model-meeting-notes",
  "model-mm",
  "model-mm-fallback",
  "model-ppt-validate",
  "model-reason-summary",
  "model-routing",
  "model-routing2",
  "model-tm-deepseek",
  "model-tm-qwen-small",
  "model-wiki",
  "tmp1-model-text",
  "qianfan-ocr",
  "qwen3-embedding-4b",
  "qwen3-reranker-4b",
  "dumate-image0.1", // 画图模型，按坑 20 默认不列 chat
])

const INTERNAL_PATTERN = /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image|^tmp\d+-)/i
// 登录失效文案（403 分支用）：只认明确登录失效词，不含裸 unauthorized ——
// 「Unauthorized to access this model」是模型级权限错误，不得误杀账号（黑盒 m3，坑 6）。
const EXPIRED_TEXT = /登录凭证已过期|请重新登录|not\s+logged\s+in|未登录|会话已?失效/i
const positive = (n) => Number.isSafeInteger(n) && n > 0
const V41 = "deepseek-v41-flash"
const V41_VARIANTS = { none: {}, low: {}, high: {}, max: {} }
/** gpt-6 实测接受 reasoning_effort（2026-12-02：max 明显生效）；声明档位给客户端。
 *  2026-12-09 上游把 gpt-6 系列改名为 BG-*，新 id 沿用同一档位。 */
const GPT6_VARIANTS = { low: {}, high: {}, max: {} }
const VARIANTS_BY_ID = {
  "gpt-6-1-sol": GPT6_VARIANTS,
  "gpt-6-2-astra": GPT6_VARIANTS,
  "BG-6.1-S": GPT6_VARIANTS,
  "BG-6.2-A": GPT6_VARIANTS,
  "BG-6.2-S": GPT6_VARIANTS,
}

function isInternal(id) {
  if (EXCLUDED_INTERNAL_IDS.has(id)) return true
  if (id.startsWith("model-") && id !== "model-text") return true
  return INTERNAL_PATTERN.test(id)
}

const modalityList = (list) =>
  Array.isArray(list) ? [...new Set(list.filter((x) => ["text", "image", "audio", "video", "pdf"].includes(x)))] : []

/** magpie 模型条目（provider.models 路径 capabilities.toolcall + config 路径 tool_call 双写）。 */
function entryOf(id, { name, context, output, input, outputMods, reasoning, toolcall, variants }) {
  const attachment = input.some((m) => m !== "text")
  const bools = (mods) => ({
    text: mods.includes("text"),
    image: mods.includes("image"),
    audio: mods.includes("audio"),
    video: mods.includes("video"),
    pdf: mods.includes("pdf"),
  })
  return {
    id,
    name: name || id,
    api: { id, url: GATEWAY_BASE, npm: SDK },
    status: "active",
    limit: { context, output },
    tool_call: toolcall !== false,
    reasoning: !!reasoning,
    attachment,
    modalities: { input, output: outputMods.length ? outputMods : ["text"] },
    capabilities: {
      temperature: true,
      reasoning: !!reasoning,
      toolcall: toolcall !== false,
      attachment,
      // 坑 25：五个模态键必须显式布尔（省略 image ≠ text，会被 models.dev 投票补错）
      input: { text: true, ...bools(input) },
      output: bools(outputMods.length ? outputMods : ["text"]),
    },
    ...(variants ? { variants } : {}),
  }
}

/** 内置快照 → magpie 条目（整接口失败时的兜底）。 */
export function snapshotModels() {
  const out = {}
  for (const [id, m] of Object.entries(SNAPSHOT)) {
    out[id] = entryOf(id, {
      name: m.name,
      context: m.limit.context,
      output: m.limit.output,
      input: modalityList(m.modalities?.input),
      outputMods: modalityList(m.modalities?.output),
      reasoning: m.reasoning,
      toolcall: m.tool_call,
      variants: m.variants,
    })
  }
  return out
}

/** live 条目 → magpie 条目；元数据只按相同 id 继承（坑 35）。缺字段返回 null（不列）。 */
export function liveEntryOf(row, metaById, snapshotById) {
  const id = String(row?.id ?? "")
  if (!id || isInternal(id)) return null
  const context = row?.limit?.input
  const output = row?.limit?.output
  if (!positive(context) || !positive(output)) return null
  const input = modalityList(row?.modalities?.input)
  if (!input.includes("text")) return null
  const outputMods = modalityList(row?.modalities?.output)

  const meta = metaById?.[id]
  const snap = snapshotById?.[id]
  const thinkingMode = row?.thinking?.mode
  const reasoning =
    id === V41 ||
    Object.hasOwn(VARIANTS_BY_ID, id) ||
    meta?.reasoning === true ||
    snap?.reasoning === true ||
    (typeof thinkingMode === "string" && thinkingMode !== "" && thinkingMode !== "never")
  const toolcall = meta?.tool_call ?? snap?.tool_call ?? true
  // 显示名只用厂商目录/快照/ID 本身；是否真实后端不是插件的职责（用户 2026-12-01 裁定），不加任何后缀。
  const name = meta?.name ?? snap?.name ?? id

  return entryOf(id, {
    name,
    context,
    output,
    input,
    outputMods,
    reasoning,
    toolcall,
    variants: id === V41 ? V41_VARIANTS : (VARIANTS_BY_ID[id] ?? snap?.variants ?? undefined),
  })
}

/**
 * 快照未覆盖、但已确认是聊天模型的 id（显式白名单）。
 * 2026-12-09 上游把 gpt-6/5-6 系列改名为 BG-*（旧 id 已返回 404，不再列出）：
 *   BG-6.1-S=gpt-6-1-sol、BG-6.2-A=gpt-6-2-astra、BG-6-S=gpt-6-sol、
 *   BG-6-A=gpt-6-astra、BG-6.2-S=gpt-6-2-sol、BG-5.6-S/T=gpt-5-6-sol/terra。
 * minimax-m4 / glm-54 / qwen4-max 等：2026-12-07 live /models 实测存在。
 */
const EXTRA_CHAT_IDS = [
  "BG-6.1-S",
  "BG-6.2-A",
  "BG-6-S",
  "BG-6-A",
  "BG-6.2-S",
  "BG-5.6-S",
  "BG-5.6-T",
  "minimax-m4",
  "glm-54",
  "qwen4-max",
  "ernie-v55-flash-preview",
  "doubao-seed-2-1-lite",
]

/** 已知聊天集：快照 22 ∪ opencode 元数据真实 id ∪ 显式白名单。 */
export function knownChatIds(metaById) {
  const ids = new Set(Object.keys(SNAPSHOT))
  ids.add("model-text")
  for (const id of EXTRA_CHAT_IDS) ids.add(id)
  for (const m of Object.values(metaById ?? {})) {
    if (m?.id && !isInternal(m.id)) ids.add(m.id)
  }
  return ids
}

/**
 * 默认可见性（用户 2026-12-01 裁定）：以下默认不列，show_all_models 开启才列——
 *   ① 搭子自动路由 dm-auto-model/*；② 文心 ernie-*；③ 200K 上下文档；
 *   ④ 旧代 BG-5.6-S / BG-5.6-T（原 gpt-5-6-sol/terra，基本不会选）。
 */
const DEFAULT_HIDDEN_IDS = new Set(["BG-5.6-S", "BG-5.6-T", "model-text"])
export function isDefaultVisible(id, context) {
  if (DEFAULT_HIDDEN_IDS.has(id)) return false
  if (/^dm-auto-model\//.test(id)) return false
  if (/^ernie-/.test(id)) return false
  if (positive(context) && context <= 200_000) return false
  return true
}

/** 按默认可见性过滤目录（showAll=true 原样返回）。 */
export function filterVisible(models, showAll = false) {
  if (showAll) return models
  const out = {}
  for (const [id, m] of Object.entries(models ?? {})) {
    if (isDefaultVisible(id, m?.limit?.context)) out[id] = m
  }
  return out
}

/**
 * 加载模型目录。
 * @param {{bearer:string, deviceId?:string, accountId?:string, fetchImpl?:Function, userDataDir?:string}} o
 * @returns {Promise<Record<string, object>>} 键 = 模型 id
 */
export async function loadModels({ bearer, deviceId, accountId, fetchImpl = fetch, userDataDir, showAll = false } = {}) {
  const dir = userDataDir ?? desktopUserDataDir()
  const metaById = readOpencodeModels(dir, accountId)
  // opencode 配置以 key 为键；按真实 id 建索引（别名 key 的元数据归到真实 id）
  const metaByRealId = {}
  for (const m of Object.values(metaById)) {
    if (m?.id && !metaByRealId[m.id]) metaByRealId[m.id] = m
  }

  let live = null
  try {
    const res = await fetchImpl(`${GATEWAY_BASE}/models`, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${bearer}`,
        "User-Agent": GATEWAY_UA,
        "X-Dumate-Api-Protocol": "openai",
        "X-Dumate-Account-Id": accountId ?? "",
        "X-Appbuilder-Dumate-Account-Id": accountId ?? "",
        "X-Dumate-Device-Id": deviceId ?? "",
        "X-Dumate-Prd-Source": "personal",
        "Accept": "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      throw Object.assign(new Error("模型目录：登录已失效"), { signIn: "expired", status: res.status })
    }
    const text = await res.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {}
    if (res.status === 403 && body && EXPIRED_TEXT.test(messageText(body?.message ?? body?.error?.message))) {
      throw Object.assign(new Error("模型目录：登录已失效"), { signIn: "expired", status: 403 })
    }
    if (!res.ok || !body || !Array.isArray(body.data)) {
      throw Object.assign(new Error(`模型目录接口异常（HTTP ${res.status}）`), { signIn: "kept", status: res.status })
    }
    live = body.data
  } catch (e) {
    if (e?.signIn === "expired") throw e
    live = null // 整接口失败 → 快照兜底
  }

  if (!live) return filterVisible(snapshotModels(), showAll)

  const known = knownChatIds(metaByRealId)
  const out = {}
  for (const row of live) {
    const id = String(row?.id ?? "")
    if (!known.has(id)) continue // 未知模型不猜（live 有、已知集没有 → 不列）
    const entry = liveEntryOf(row, metaByRealId, SNAPSHOT)
    if (entry && (showAll || isDefaultVisible(entry.id, entry.limit?.context))) out[entry.id] = entry
  }
  // live 成功但一条都没留下：回快照，避免宿主当成「这家没有模型」
  return Object.keys(out).length ? out : filterVisible(snapshotModels(), showAll)
}

/** 模型输出上限索引（chat 钳 max_tokens 用）。 */
export function outputLimitsOf(models) {
  const map = new Map()
  for (const [id, m] of Object.entries(models ?? {})) {
    if (positive(m?.limit?.output)) map.set(id, m.limit.output)
  }
  return map
}
// ── 脚手架通用目录库（回收自基线，供复用与模板自测；DuMate 主链走上方 loadModels）──
export {
  defaultEntry, MULT_BASE, isUsable, priceOf, contextOf, buildModels,
  assignSlugs, makeModelIndex, upstreamModelId, mergeModelMetadata,
} from "./models-generic.mjs"
