// src/usage.mjs —— 百度搭子（DuMate）积分用量
//
// 数据源：GET /api/dumate/points/quota_overview（console 信封/头/错误语义由 core 的
// consoleApiFor 提供，本模块只管业务）。协议事实来自官方客户端抓包实测。
//
// 分池铁律（e.2，实测）：
//   · DuMate 可用余额只算 product==="dumate"（缺省按 dumate）且 status==="active" 的包；
//   · inactive 是未来月度分期，计入会虚报数倍余额；
//   · 顶层 totalPoints 是全产品加总（混 comate 包），不可当余额；
//   · 到期预警取 pointsExpireDate 优先、expireDate 兜底的最早值，runsOut=该包剩余；
//   · expireDate 可为 null（永不过期）——Number(null)*1000=0 会造出 1970 年假到期。
//
// 窗口三条静默规矩（HOOKS 三 / AGENTS 坑 1/22/23/24）：
//   · used 必填且是有限数字（它也是路由排序输入）；
//   · 时间一律 ISO（经 quota.toIso，Unix 秒自动 *1000，null 守卫）；
//   · 至少一条非 aside 窗口参与路由；其他产品池用 aside:true+display 文本窗口，
//     不给 amount/limit（假占比）。
//
// SWR 缓存复用脚手架 src/usage-cache.mjs：成功 60s / 失败 5s，旧值立即返回+后台单飞。

import { createUsageCache } from "./usage-cache.mjs"
import { usage as buildUsage, usageWindow, toIso, QuotaShapeError } from "./quota.mjs"

const QUOTA_PATH = "/api/dumate/points/quota_overview"
const QUOTA_QUERY = Object.freeze({
  timezone: "Asia/Shanghai",
  clientType: "desktop",
  ignoreLoginBonus: "true",
})

/** packageType → 卡片套餐名（任务书固定口径） */
const PLAN_NAMES = Object.freeze({
  plan_experience: "体验版",
  plan_pro: "Dumate Pro",
  plan_max: "Dumate Max",
  plan_ultra: "Dumate Ultra",
})
const PLAN_RANK = Object.freeze({ plan_experience: 0, plan_pro: 1, plan_max: 2, plan_ultra: 3 })

/** 十进制字符串（"0.24"）→ 有限数字；坏值按 0，不抛。 */
function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 积分显示：最多两位小数，去掉多余的 0（5610.00 → "5610"，0.24 → "0.24"）。 */
function fmtPoints(value) {
  return String(Math.round(num(value) * 100) / 100)
}

/** 上屏文案消毒：去控制字符/bidi/零宽，≤200 码点（upstream-report h.1 cardText 口径）。 */
export function cardText(value) {
  let s = ""
  for (const ch of String(value ?? "")) {
    const c = ch.codePointAt(0)
    const bad =
      c < 32 || (c >= 127 && c <= 159) ||
      (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) || c === 0xfeff
    if (!bad) s += ch
  }
  return [...s].slice(0, 200).join("")
}

/** 缓存/单飞键：稳定 uid 优先；缺失时用 cookie 头指纹（不把凭据明文当键）。 */
export function cacheKeyOf(creds) {
  const uid = String(creds?.uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)
  if (uid) return `dumate:${uid}`
  const raw = String(creds?.cookieHeader ?? "")
  let h = 5381
  for (let i = 0; i < raw.length; i++) h = ((h * 33) ^ raw.charCodeAt(i)) >>> 0
  return `dumate:ck-${h.toString(16)}`
}

function isDumate(pkg) {
  return String(pkg?.product ?? "dumate") === "dumate"
}

/** 包剩余积分（十进制字符串相减，钳到 ≥0）。 */
function remainingOf(pkg) {
  return Math.max(0, num(pkg?.totalPoints) - num(pkg?.usedPoints))
}

/**
 * 纯函数：quota_overview.result → magpie usage 形状。
 * 分池 / 到期预警 / 套餐名 / 限流文案全在这里，便于离线测试。
 */
export function computeUsage(result, creds = {}) {
  const r = result ?? {}
  const pools = [
    ...(Array.isArray(r.subscription) ? r.subscription : []),
    ...(Array.isArray(r.incremental) ? r.incremental : []),
  ].filter((p) => p && typeof p === "object")

  const activeDumate = pools.filter((p) => isDumate(p) && p.status === "active")
  // status="used" 是已用完的历史包，不是未生效的未来分期；只提示真正未生效的包。
  const inactiveDumate = pools.filter((p) => isDumate(p) && p.status !== "active" && p.status !== "used")

  const total = activeDumate.reduce((s, p) => s + num(p.totalPoints), 0)
  const used = activeDumate.reduce((s, p) => s + num(p.usedPoints), 0)
  const remaining = Math.max(0, total - used)

  // 套餐名：取活跃 dumate 包里档位最高的 packageType；没有则体验版。
  let plan = "体验版"
  let best = -1
  for (const p of activeDumate) {
    const rank = PLAN_RANK[p.packageType]
    if (rank !== undefined && rank > best) {
      best = rank
      plan = PLAN_NAMES[p.packageType]
    }
  }

  // 到期预警：pointsExpireDate 优先、expireDate 兜底；null=永不过期（跳过，绝不 1970）。
  let earliest = null
  for (const p of activeDumate) {
    const left = remainingOf(p)
    if (left <= 0) continue
    const raw = p.pointsExpireDate ?? p.expireDate
    if (raw == null || raw === "") continue
    // 厂商北京时区：无 zone 字符串必须显式 +08:00，否则被宿主本地时区吃掉（坑 33，黑盒 m6）
    const iso = toIso(raw, "runsOutAt", { offset: "+08:00" })
    if (!iso) continue
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) continue
    if (!earliest || ms < earliest.ms) earliest = { ms, iso, runsOut: left }
  }

  // 主池窗口：used 必填（路由排序输入）；total=0 时不给 amount/limit（limit 必须 >0），
  // used 记 100（耗尽），账号仍参与路由（坑 24：一条非 aside 窗口都不剩 = 路由里不存在）。
  const usedPct = total > 0 ? Math.round((used / total) * 10000) / 100 : 100
  const main = usageWindow({
    name: "积分余额",
    used: usedPct,
    display: `已用 ${fmtPoints(used)} / ${fmtPoints(total)} 积分`,
    unit: "积分",
    ...(total > 0 ? { amount: remaining, limit: total } : {}),
    ...(earliest ? { runsOutAt: earliest.iso, runsOut: earliest.runsOut } : {}),
  })

  const windows = [main]

  // 其他产品池（comate 等）：aside 文本窗口，只上卡片不进路由，不给 amount/limit。
  const other = new Map()
  for (const p of pools) {
    if (isDumate(p) || p.status !== "active") continue
    const name = String(p.product)
    other.set(name, (other.get(name) ?? 0) + remainingOf(p))
  }
  for (const [name, left] of other) {
    if (left <= 0) continue
    windows.push(usageWindow({
      name: `${name} 积分`,
      aside: true,
      used: 0,
      display: `剩余 ${fmtPoints(left)} 积分（非搭子池）`,
      unit: "积分",
    }))
  }

  // 未来分期（inactive dumate）：未生效，不计余额，只作提示。
  const future = inactiveDumate.reduce((s, p) => s + num(p.totalPoints), 0)
  if (future > 0) {
    windows.push(usageWindow({
      name: "未来分期",
      aside: true,
      used: 0,
      display: `${fmtPoints(future)} 积分未生效`,
      unit: "积分",
    }))
  }

  const out = {
    plan,
    balance: `${fmtPoints(remaining)} 积分`,
    windows,
    signIn: "kept",
  }
  if (creds.displayName) out.user = String(creds.displayName)

  // 限流：throttled 时加 error 提示文案（HOOKS 三：error 替代 windows 显示，windows 仍保留供路由）。
  const throttle = r.modelThrottleInfo
  if (throttle && throttle.throttled === true) {
    const reason = throttle.reason ? `：${throttle.reason}` : ""
    const kind = throttle.throttleType ? `（${throttle.throttleType}）` : ""
    out.error = cardText(`积分限流中${reason}${kind}`)
  }

  return buildUsage(out)
}

/**
 * 工厂：deps 由 index 注入（契约固定）：
 *   { consoleApiFor(creds), credsOf(auth), option(key), ... }
 * 可选注入（测试/宿主增强，缺省走契约默认）：now（时钟）。
 * 返回 async (getAuth, provider) => usage 形状。
 */
export function createUsage(deps) {
  if (typeof deps?.consoleApiFor !== "function" || typeof deps?.credsOf !== "function") {
    throw new TypeError("createUsage: deps 必须提供 consoleApiFor 与 credsOf")
  }
  const cache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000, now: deps.now ?? Date.now })

  return async function usage(getAuth, provider) {
    let creds
    try {
      creds = deps.credsOf(await getAuth())
    } catch (e) {
      return { signIn: "expired", error: cardText(e?.message || "未登录或凭据不可用") }
    }
    const key = cacheKeyOf(creds)
    try {
      return await cache.readSWR(key, async () => {
        const api = deps.consoleApiFor(creds)
        // 邀请信息与额度并行取（deps.invite 由 index 注入；getMyInvite 自带 SWR + 8s 界，
        // 失败回 null）。取不到邀请信息就不加 aside 窗口（坑 22/24：文本窗口不影响路由）。
        const [result, inviteInfo] = await Promise.all([
          api.get(QUOTA_PATH, QUOTA_QUERY),
          deps.invite ? deps.invite.getMyInvite(creds).catch(() => null) : Promise.resolve(null),
        ])
        const out = computeUsage(result, creds)
        if (inviteInfo && deps.invite) {
          try { out.windows.push(deps.invite.inviteWindow(inviteInfo)) } catch { /* 窗口形状异常不拖累额度 */ }
        }
        // 风控心跳（黑盒 M2）：成功路径 best-effort，beacon 自身有界（每账号每小时一轮、
        // 单次 8s、失败静默、option 关零出站）；这里再兜一层异常，绝不拖累额度。
        try { await deps.riskProvider?.beacon?.("all", creds) } catch { /* 心跳失败静默 */ }
        return out
      }, { timeoutMs: 10_000 })
    } catch (e) {
      // 形状错误是编码 bug，按 quota.mjs 的约定重新抛出，不吞成 usage.error。
      if (e instanceof QuotaShapeError) throw e
      const signIn = e?.signIn === "expired" ? "expired" : "kept"
      return { signIn, error: cardText(e?.message || "额度读取失败") }
    }
  }
}