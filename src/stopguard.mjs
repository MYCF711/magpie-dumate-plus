// src/stopguard.mjs -- retry once when the upstream ends a turn with
// narration instead of a tool call (DuMate gpt-6-1-sol / gpt-6-2-astra).
//
// Some DuMate models answer a multi-step request with a plan and
// finish_reason=stop, no tool_calls. Clients store that as the assistant
// message and the turn ends before any work happens.
//
// This module buffers a short 200 reply, inspects it, and if it ended with
// narration and no tool call, re-sends once with a strong directive and
// tool_choice=required. Anything unexpected (non-200, big reply, no tools)
// passes straight through. Opt out with MAGPIE_DUMATE_NO_RETRY=1.

import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { stripThinkText } from "./think-scrub.mjs";

const TARGET_MODELS = new Set(["gpt-6-1-sol", "gpt-6-2-astra"]);
// 4 KiB 太小：高推理档位下上游会先吐大段 reasoning，把预算吃掉，收尾帧落在
// 上限之外，于是 peek 直接放弃（ok:false），护栏永远不触发。
// 现在只按「正文 + 工具分片」计数（reasoning 不计），另设总缓冲硬上限兜底。
const MAX_PEEK_BYTES = 256 * 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_RETRIES = 3; // 初次 + 最多 3 次重发（仅在 stop/无收尾帧 + 0工具 + 叙述 时触发）
const EVENT_LOG = process.env.MAGPIE_DUMATE_GUARD_LOG || "";

/** 该块字节里是否已经出现真实的 finish_reason（不是 null）。 */
function includesFinishReason(buf) {
  return /"finish_reason"\s*:\s*"(stop|tool_calls|length|content_filter|function_call)"/.test(
    Buffer.from(buf).toString("utf8"),
  );
}

/** 本地诊断日志：只记事件/模型/长度/是否命中措辞，不记正文、不含凭据。 */
function logEvent(obj) {
  const dest = EVENT_LOG;
  if (!dest) return;
  try {
    appendFileSync(dest, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf8");
  } catch {
    /* 日志失败不影响主流程 */
  }
}

const DIRECTIVE_MARK = "[magpie-dumate-tool-guard]";
const DIRECTIVE_MILD =
  DIRECTIVE_MARK +
  " Tool-use rule: when any available tool can make progress on the user's request, call it in this same response. Never end your turn with narration, a plan, or a promise to act. Do not emit <think> or </think> tags; keep reasoning out of the reply text.";
const DIRECTIVE_STRONG =
  DIRECTIVE_MARK +
  " CRITICAL: you must call at least one available tool in this response. Do not write narration or a promise to act. Emit a tool call now; do not end with text only. Do not emit <think> or </think> tags.";

/** 归一化模型名：去 provider 前缀、小写、点改横线。 */
export function normModel(model) {
  if (typeof model !== "string") return "";
  const tail = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return tail.trim().toLowerCase().replace(/\./g, "-");
}

export function isTargetModel(model) {
  return TARGET_MODELS.has(normModel(model));
}


function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .join("");
  }
  return "";
}

function hasTools(body) {
  return Array.isArray(body?.tools) && body.tools.length > 0;
}

/** 从系统/开发者消息里去掉之前注入的护栏指令（重试时换更强指令用）。 */
function stripInjectedDirective(body) {
  if (!Array.isArray(body?.messages)) return false;
  let changed = false;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    const m = body.messages[i];
    if (m?.role !== "system" && m?.role !== "developer") continue;
    if (typeof m.content === "string") {
      if (!m.content.includes(DIRECTIVE_MARK)) continue;
      let t = m.content;
      let idx;
      while ((idx = t.indexOf(DIRECTIVE_MARK)) !== -1) {
        const end = t.indexOf("\n\n", idx);
        if (end === -1) {
          t = t.slice(0, idx);
          break;
        }
        t = t.slice(0, idx) + t.slice(end + 2);
      }
      t = t.replace(/^\s+/, "");
      if (t === "") body.messages.splice(i, 1);
      else m.content = t;
      changed = true;
    } else if (Array.isArray(m.content)) {
      const before = m.content.length;
      m.content = m.content.filter((p) => {
        if (p && typeof p === "object" && typeof p.text === "string" && p.text.includes(DIRECTIVE_MARK)) {
          return false;
        }
        return true;
      });
      if (m.content.length !== before) changed = true;
      if (m.content.length === 0) body.messages.splice(i, 1);
    }
  }
  return changed;
}

/**
 * 注入「有工具就直接调」的硬指令。只对 gpt-6.1-sol + 带 tools 的请求生效，幂等。
 * @param {object} body 已解析的请求体（原地改）
 * @param {{strong?:boolean}} [opts]
 * @returns {boolean} 是否改了 body
 */
export function applyToolDirective(body, { strong = false, nonce = "" } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (!isTargetModel(body.model)) return false;
  if (!hasTools(body)) return false;
  if (!Array.isArray(body.messages)) return false;

  // 幂等：已有同强度或更强的护栏就跳过
  for (const m of body.messages) {
    const t = contentToText(m?.content);
    if (!t.includes(DIRECTIVE_MARK)) continue;
    if (!strong) return false;
    if (t.includes(DIRECTIVE_STRONG)) return false;
  }

  const directive = (strong ? DIRECTIVE_STRONG : DIRECTIVE_MILD) + (nonce ? ` [attempt ${nonce}]` : "");
  const isSys = (m) => m && (m.role === "system" || m.role === "developer");
  const first = body.messages[0];
  if (isSys(first)) {
    if (typeof first.content === "string") {
      first.content = directive + "\n\n" + first.content;
    } else if (Array.isArray(first.content)) {
      first.content = [{ type: "text", text: directive + "\n\n" }, ...first.content];
    } else {
      first.content = directive;
    }
  } else {
    body.messages.unshift({ role: "system", content: directive });
  }
  return true;
}

/** 解析 200 响应体文本（SSE 或 JSON），提取 finish_reason / 工具调用数 / 助手正文。 */
export function analyzeCompletion(text) {
  const out = { finish: null, toolCalls: 0, content: "" };
  if (typeof text !== "string" || !text) return out;
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && !trimmed.startsWith("data:")) {
    try {
      const o = JSON.parse(trimmed);
      const ch = o?.choices?.[0];
      if (ch) {
        out.finish = ch.finish_reason ?? null;
        const msg = ch.message;
        if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) out.toolCalls = msg.tool_calls.length;
        if (typeof msg?.content === "string") out.content = stripThinkText(msg.content);
      }
    } catch {
      /* 坏 JSON 当无解析结果 */
    }
    return out;
  }
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^data:\s?(.*)$/.exec(line);
    if (!m) continue;
    const data = m[1].trim();
    if (!data || data === "[DONE]") continue;
    let o;
    try {
      o = JSON.parse(data);
    } catch {
      continue;
    }
    const ch = o?.choices?.[0];
    if (!ch) continue;
    const d = ch.delta || {};
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        if (tc?.index !== undefined) seen.add(tc.index);
        else if (tc?.id || tc?.function?.name) seen.add(tc.id || tc.function.name);
      }
    }
    if (typeof d.content === "string") out.content += d.content;
    if (ch.finish_reason) out.finish = ch.finish_reason;
  }
  out.toolCalls = seen.size;
  out.content = stripThinkText(out.content);
  return out;
}

// 「像要动手/正在进行」的措辞（含中英）：只认第一人称或明确的进行/稍候意图，
// 去掉裸「接下来/现在/看一下」等容易出现在最终答复里的词，避免把正常收尾误判成要动手。
// 注意：模型常输出弯引号 ’，正则要同时兼容 ' 与 ’。
const ACTION_CUE =
  /(让我|我来|我先|我这就|先让我|接下来我|现在我|下面我|我将|我会|我准备|我要去|去看|去查|去读|去跑|去运行|去检查|去修|去改|去确认|正在|请稍候|稍等|马上|即将|稍后|处理中|读取中|加载中|let me|i['’]?ll\b|i will\b|i['’]?m going to\b|i['’]?m\s+(reading|checking|looking|working|processing|starting|beginning|loading)|next,? i\b|i need to\b|time to\b|working on|one moment|please wait|in progress)/i;
// 更宽的进行时词：仅在短消息（≤160 字符）时作为补充判据
const PROGRESS_CUE = /\b(reading|checking|looking|working on|processing|starting|beginning|loading)\b/i;
// 「计划/前向动作」措辞：模型把"打算怎么做"当成正文结案时命中（如"按 7 个步骤依次执行…"）。
// 只认明确的前向计划结构，避免把已完成的报告（"然后我运行了测试，全部通过"）误判。
const PLAN_CUE =
  /(按[^，。;；\n]{0,16}步骤|按[^，。;；\n]{0,10}\d+\s*步|依次(执行|进行|处理|完成|尝试)?|逐一(检查|处理|执行|确认)|逐项(执行|处理|检查|完成|核对)|步骤(如下|一|二|三|1|2|3)|计划(如下|是)|流程如下|继续(写入|读取|执行|处理|检查|创建|运行|汇总|完成|进行|操作)|接着(写入|读取|执行|处理|检查|创建|运行|汇总|做|完成|进行)|接下来(我|会|将|要|就)|下一步(我|会|将|要|就)|随后(我|会|将|要)?|下面(我|会|将|要|就)|首先(我|会|要|需要)|先[^，。;；\n]{0,12}(检查|读取|运行|执行|确认|列出|创建|写入|修改|分析|查看|核对|落盘|校验|验证|统计|合并)[^。\n]{0,12}(再|然后|接着|随后)|我(会|将|要|先|这就|马上|准备|来|去)|let me\b|i['’]?ll\b|i will\b|i['’]?m going to\b|next,?\s*i\b|first,?\s*i\b|step\s*\d|steps?\b|plan\b)/i;
// 强完成信号：明确「整个任务做完了」。只有这类才无条件按正常收尾放行。
const STRONG_DONE =
  /\b(completed|summary|all set|here is|here'?s)\b|结果如下|报告如下|如下所示|已完成|已全部完成|全部完成|全部通过|执行完成|操作完成|任务完成|已验证通过|测试通过|均已(完成|通过)/i;
// 弱完成信号：只说明「完成了一步 / 某文件已落盘」，常与「现在…/再把…/接着…」连用表示还要继续。
const PARTIAL_DONE =
  /已修复|已更新|已保存|已写入|已生成|已创建|已核对|已读取|已确认|搞定|成功完成|(改|写|存|弄|搞|做|生成|保存|完成)好了|请(查看|核对|确认)/i;
// 前向续做措辞：出现即表示「还有下一步要动手」，即使同时有弱完成信号也不算收尾。
const FORWARD_CUE =
  /(现在[^，。;；\n]{0,6}(按|开始|去|要|将|把|写入|读取|创建|执行|运行|检查|处理|完成|进行)|再把|然后再|接着[^，。;；\n]{0,6}(写入|读取|执行|处理|检查|创建|运行|汇总|完成|进行|做|再)|接下来(我|会|将|要|就)|下一步(我|会|将|要|就)|继续[^，。;；\n]{0,6}(写入|读取|执行|处理|检查|创建|运行|汇总|完成|进行|操作)|随后(我|会|将|要|就|再)|首先(我|会|要|需要))/i;
// 通用「续做连接词」：出现 现在/接下来/下一步/随后/下面/首先，且其后不是
// 「你/您/已/都/均/全/可以/可」这类客套或过去词，即视为「还有下一步」。
// 不再枚举动作词（落盘/核验/补记…永远补不完），从方向词本身判断更稳。
const FORWARD_LOOSE =
  /(?:现在|接下来|下一步|随后|下面|首先)(?![^。\n]{0,2}(?:你|您|已|都|均|全|可以|可))/i;
// 兼容旧日志字段名（doneCue 只反映强完成信号）
const DONE_CUE = STRONG_DONE;
// 反问/请示：agent 模式不该把球踢回给用户（"需要我继续吗？"），命中即视为没干完。
const ASK_CUE =
  /(需要我|要不要|是否需要|是否继续|要我继续|你希望|请指示|下一步(做什么|怎么办|怎么做)|接下来(做什么|怎么办))/;
// 过去完成证据：明确描述"已经做完/已落盘/已计算/exit code/均…通过"。
// 用于区分「真·完成报告」与「完成的只是某一步、还要继续」。
const PAST_DONE =
  /已[^，。;；\n]{0,12}(完成|做完|写入|创建|保存|生成|读取|核对|确认|落盘|计算|记录|更新|修复|执行|处理|通过|删除|合并|统计|校验|验证)|均已|全部(成功|通过|完成)|exit\s*code[^。\n]{0,6}\d|均[^，。\n]{0,4}(为|是)\s*`?0|返回码/i;

/** 判断一段助手正文是否「只在说要动手/列计划、还没真的动手」的叙述。 */
export function looksLikeNarration(text) {
  const t = (text || "").trim();
  if (!t) return false;
  if (t.includes("```")) return false; // 含代码块按最终答复处理
  // 方向性判断：先看是否已有「过去完成证据」。
  const pastDone = PAST_DONE.test(t) || STRONG_DONE.test(t);
  // 强未来/续做/反问信号（刻意不含「步骤/逐步/阶段」等中性结构词，避免把完成报告误伤）。
  const futureStrong =
    ASK_CUE.test(t) ||
    FORWARD_CUE.test(t) ||
    FORWARD_LOOSE.test(t) ||
    ACTION_CUE.test(t);
  if (pastDone && futureStrong) return true; // 完成一步但还要继续 → 早停
  if (pastDone) return false;                // 已完成、无未来强信号 → 正常收尾
  // 无过去完成证据：强未来/计划/短文都按早停处理（宁可多催一次，别丢半截活）。
  if (futureStrong) return true;
  if (PLAN_CUE.test(t)) return true;
  if (t.length <= 1500 && /[:：]\s*$/.test(t)) return true;
  if (t.length <= 600) return true;
  if (t.length > 4000) return false; // 超长正文更像成品/报告
  return false;
}

/** 读 200 响应体：未超限返回完整字节；超限则返回「重放已读 + 续读」的响应，且不重试。 */
async function peekResponse(res, capBytes) {
  if (!res.body) return { ok: false, response: res };
  const headers = new Headers(res.headers);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let buffered = 0;
  let truncated = false;
  let sawFinish = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    buffered += value.byteLength;
    // reasoning 增量不参与「正文预算」，否则高推理档位会把预算提前耗光。
    const piece = Buffer.from(value).toString("utf8");
    if (!/"reasoning_content"\s*:|"reasoning"\s*:/.test(piece)) size += value.byteLength;
    if (!sawFinish && includesFinishReason(value)) sawFinish = true;
    // 看到收尾帧后只等流自然结束（剩下的通常只有 [DONE]）；
    // 正文超预算或总缓冲超硬上限才放弃。
    if (sawFinish) continue;
    if (size > capBytes || buffered > MAX_BUFFER_BYTES) {
      truncated = true;
      break;
    }
  }
  if (!truncated) {
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    return { ok: true, bytes: buf, text: buf.toString("utf8") };
  }
  const replay = new ReadableStream({
    async start(controller) {
      for (const c of chunks) controller.enqueue(c);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (value) controller.enqueue(value);
        }
      } catch (e) {
        controller.error(e);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return { ok: false, response: new Response(replay, { status: res.status, statusText: res.statusText, headers }) };
}

function replayBuffered(bytes, res) {
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return new Response(bytes, { status: res.status, statusText: res.statusText, headers });
}

/**
 * 工具轮重试：仅 gpt-6.1-sol + 带 tools + 200 + 流式/JSON。
 * 初次响应若是 stop+0工具+叙述，则最多重发 MAX_RETRIES 次
 * （每次换强指令 + 唯一 nonce + tool_choice=required）。
 * 任一次返回工具调用即返回该响应；全部失败则返回最后一次响应（不抛、不无限重试）。
 * @param {{res:Response, forward:(bodyText:string)=>Promise<Response>, bodyText:string}} o
 * @returns {Promise<Response>}
 */
export async function maybeRetryStopNoTool({ res, forward, bodyText } = {}) {
  if (!res || res.status !== 200) return res;
  if (typeof process !== "undefined" && process.env && process.env.MAGPIE_DUMATE_NO_RETRY === "1") return res;
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return res;
  }
  logEvent({
    event: "guard_enter",
    model: normModel(body?.model),
    hasTools: hasTools(body),
    status: res?.status,
  });
  if (!isTargetModel(body?.model) || !hasTools(body)) return res;

  // 是否已在多步工具循环中（出现过 tool 结果）。用于兜底短文本判定：只在真正的
  // agent 回合里才把「短、无完成信号」的 stop 当早停重发，避免误伤普通对话。
  const hasToolHistory =
    Array.isArray(body?.messages) && body.messages.some((m) => m && m.role === "tool");

  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  const texty = ct.includes("text/event-stream") || ct.includes("application/json") || ct === "";
  if (!texty) return res;

  let current = res;
  let retries = 0;
  while (true) {
    let peek;
    try {
      peek = await peekResponse(current, MAX_PEEK_BYTES);
    } catch {
      return current;
    }
    if (!peek.ok) {
      logEvent({ event: "peek_overflow", model: normModel(body.model), capBytes: MAX_PEEK_BYTES });
      return peek.response;
    }

    const info = analyzeCompletion(peek.text);
    const narration = looksLikeNarration(info.content);
    const trimmedContent = (info.content || "").trim();
    const shortSuspicious =
      hasToolHistory &&
      trimmedContent.length > 0 &&
      trimmedContent.length <= 300 &&
      !trimmedContent.includes("```") &&
      !STRONG_DONE.test(trimmedContent) &&
      !PARTIAL_DONE.test(trimmedContent);
    if (info.toolCalls === 0 && (info.finish === "stop" || info.finish === null || info.finish === undefined)) {
      logEvent({
        event: "stop_no_tool",
        model: normModel(body.model),
        retries,
        contentLen: info.content.length,
        narration,
        actionCue: ACTION_CUE.test(info.content),
        planCue: PLAN_CUE.test(info.content),
        doneCue: STRONG_DONE.test(info.content),
        partialDone: PARTIAL_DONE.test(info.content),
        forwardCue: FORWARD_CUE.test(info.content),
        hasToolHistory,
        shortSuspicious,
        snippet: info.content.slice(0, 160),
      });
    }
    // 剥离 <think> 后正文为空也是异常收尾：上游把 reasoning 当正文吐出来后直接 stop，
    // Codex 会看到一个空回合。
    const emptyAfterScrub = info.content.length === 0;
    // stop 或「没有收尾帧」都算一次回合结束：上游偶尔不给 finish_reason 直接断流，
    // 若此时是旁白/空正文，同样按早停重发。
    const stopLike =
      info.toolCalls === 0 &&
      (info.finish === "stop" || info.finish === null || info.finish === undefined);
    const shouldRetry = stopLike && (narration || emptyAfterScrub || shortSuspicious);
    if (!shouldRetry) return replayBuffered(peek.bytes, current);
    if (retries >= MAX_RETRIES) {
      logEvent({ event: "retry_exhausted", model: normModel(body.model), retries });
      return replayBuffered(peek.bytes, current);
    }

    let retryBody;
    try {
      retryBody = JSON.parse(bodyText);
      stripInjectedDirective(retryBody);
      applyToolDirective(retryBody, { strong: true, nonce: `r${retries + 1}-${randomUUID().slice(0, 8)}` });
      if (hasTools(retryBody)) retryBody.tool_choice = "required";
      // 续跑提示：即使上游忽略 tool_choice，也明确要求「现在就动手，不要写计划」。
      if (Array.isArray(retryBody.messages)) {
        retryBody.messages.push({
          role: "user",
          content:
            "[magpie-dumate-tool-guard] 你上一条只描述了打算做什么，并没有调用任何工具。现在请立刻调用下一个合适的工具继续执行任务；不要写计划、承诺或旁白。",
        });
      }
    } catch {
      return replayBuffered(peek.bytes, current);
    }

    retries++;
    logEvent({ event: "retry_sent", model: normModel(body.model), attempt: retries });
    let next;
    // 重发时的瞬时错误（5xx / 网络异常）本地再试最多 2 次，避免把一次上游抖动
    // 变成「早停」最终答复；4xx 视为不可重试直接放弃。
    for (let t = 0; t < 2; t++) {
      try {
        next = await forward(JSON.stringify(retryBody));
      } catch {
        logEvent({ event: "retry_throw", model: normModel(body.model), attempt: retries, try: t + 1 });
        next = null;
      }
      if (next && next.status === 200) break;
      if (next && next.status < 500) break; // 4xx 不重试
      await new Promise((r) => setTimeout(r, 350));
    }
    if (!next || next.status !== 200) {
      logEvent({
        event: "retry_non200",
        model: normModel(body.model),
        attempt: retries,
        status: next ? next.status : null,
      });
      return replayBuffered(peek.bytes, current);
    }
    logEvent({ event: "retry_response", model: normModel(body.model), attempt: retries, status: next.status });
    current = next;
  }
}
