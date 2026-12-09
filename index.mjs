// index.mjs —— 百度搭子 DuMate magpie 供应商插件（只做九钩装配，实现在 src/）
//
// 九项：
//   ① config(cfg)                      provider.dumate + 静态兜底模型表（铁律 1）
//   ② auth.methods[].authorize()       桌面导入 / 浏览器 CDP / 手动粘贴 Cookie（铁律 2：立即返回）
//   ③ auth.refresh(auth)               仅 desktop 源重读，uid/profileId 严格隔离（铁律 3：合并）
//   ④ auth.loader(getAuth)             baseURL/apiKey/fetch（头在 fetch 里加）
//   ⑤ auth.usage(getAuth, provider)    委托 src/usage.mjs（createUsage）
//   ⑥ auth.checkin(getAuth, provider)  委托 src/checkin.mjs → src/routine.mjs 整条流水线
//   ⑦ provider.models(provider,{auth}) live /models + 元数据 + 快照三态
//   ⑧ "chat.headers"(input, output)    会话头（其余头在 loader.fetch 里加）
//   ⑨ 数据字段                          accountId/uid、icon 两处、maxConcurrency、options
//
// 协议字面量全在 src/context.mjs；错误语义见 ERROR-CODES.md。

import {
  PROVIDER,
  PROVIDER_NAME,
  GATEWAY_BASE,
  CONSOLE_BASE,
  CLIENT_VERSION,
  CHANNEL,
  DUMATE_UA,
  LOGIN_URL,
  ICON,
  REFRESH_LEAD_MS,
  DESKTOP_SESSION_TTL_MS,
  MODELS,
  staticModels,
  FREE_TASK_MODEL,
} from "./src/context.mjs"
import { buildCookieHeader, extractCsrfToken, hasRequiredCookies, parseCookieHeader } from "./src/cookie.mjs"
import {
  desktopUserDataDir,
  hasDesktopLogin,
  readDesktopProfiles,
  matchProfile,
  readInstallChannel,
  browserCookieLogin,
} from "./src/desktop-import.mjs"
import { getDeviceIdForAccount } from "./src/device.mjs"
import { ensureDeviceRegistered } from "./src/register.mjs"
import { createConsoleApi, fetchUserInfo } from "./src/console-api.mjs"
import { createTokenManager } from "./src/token.mjs"
import { loadModels, outputLimitsOf, filterVisible } from "./src/models.mjs"
import { createChatFetch } from "./src/chat.mjs"
import { createRequestGate } from "./src/request-gate.mjs"
import { credsOf, metadataOf, rawCredentialOf } from "./src/credential.mjs"
import { CODES, errorResponse } from "./src/http.mjs"

// ── 并行子代理模块（契约固定；文件由 usage/checkin/risk 子代理创建）──
import { createUsage } from "./src/usage.mjs"
import { createCheckin } from "./src/checkin.mjs"
import { createRiskProvider } from "./src/risk/index.mjs"
import { createInviteDumate } from "./src/invite-dumate.mjs"
import { createNewUserBenefit } from "./src/newuser-benefit.mjs"
import { createRoutine } from "./src/routine.mjs"

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname

/** 登录成功对象：access="cookie:<头>"，metadata 存全部派生事实。 */
function successOf({ cookieHeader, cookies, uid, displayName, profileId, source, csrftoken }) {
  return {
    type: "success",
    access: `cookie:${cookieHeader}`,
    refresh: "",
    // desktop 源给有限 expires（now+12h 会话经验值）：HOOKS「expires 0 永不续期」，
    // 给 0 会让 refresh 钩子永不可达、桌面 cookie 轮换不被跟踪（黑盒 M3）。
    // 到期宿主调 refresh 重读桌面；cookie 未变时 refresh 返回 undefined 保留原凭据。
    // manual/browser 源无重读源，保持 0（永不自动续期）。
    expires: source === "desktop" ? Date.now() + DESKTOP_SESSION_TTL_MS : 0,
    accountId: displayName || "", // 名字给人看（昵称）；取不到留空让宿主回退供应商名
    uid, // 身份给宿主去重（bceAccountId）
    metadata: {
      kind: "cookie",
      cookies,
      bceAccountId: uid,
      displayName: displayName || "",
      profileId: profileId || "",
      source,
      csrftoken: csrftoken || "",
    },
  }
}

export const DumateAuthPlugin = async (ctx = {}, _options) => {
  // 选项必须在使用点实时读（HOOKS 四之一）：切换只重拉模型列表，不重跑工厂。
  const option = (key) => ctx?.magpie?.option?.(PROVIDER, key) === true
  // device_mode 是字符串选项（"virtual"/"machine"，HOOKS options 只有 Off/On 开关，
  // 用布尔开关表达：开=machine，关=默认 virtual），单独实时读原值。
  const deviceMode = () => {
    let v
    try { v = ctx?.magpie?.option?.(PROVIDER, "device_mode") } catch { v = undefined }
    if (v === "machine" || v === true) return "machine"
    return "virtual"
  }

  // 设备 ID（用户 2026-12-01 裁定）：默认每账号独立虚拟设备（反风控隔离，
  // 不等于使用者本机/作者真实指纹）；device_mode 开=machine 才走本机真实链。
  // 工厂期解析一次默认虚拟设备作预热（登录前无 creds 的路径用）；失败不炸工厂。
  let device = null
  try {
    device = await getDeviceIdForAccount("", { mode: deviceMode() })
  } catch {}
  const deviceId = device?.id ?? ""
  const channel = readInstallChannel() || CHANNEL

  // 账号级设备解析：按 uid+mode 缓存 Promise（避免每请求重算/重读盘）；
  // 失败回退预热设备；mode 拨动后下一次调用即生效（不重跑工厂）。
  const deviceCache = new Map()
  const deviceIdFor = async (creds) => {
    const uid = String(creds?.uid || creds?.bceAccountId || "")
    // 注入缝（测试/宿主增强）：ctx.dumate.deviceIdFor 优先，契约同 (creds)=>id
    if (typeof ctx?.dumate?.deviceIdFor === "function") {
      try { return String((await ctx.dumate.deviceIdFor(creds)) || "") } catch { return "" }
    }
    const mode = deviceMode()
    const key = `${mode}\n${uid}`
    let p = deviceCache.get(key)
    if (!p) {
      p = getDeviceIdForAccount(uid, { mode }).then((r) => r?.id || "")
      deviceCache.set(key, p)
    }
    try {
      return (await p) || deviceId
    } catch {
      deviceCache.delete(key) // 失败不缓存，下次重试
      return deviceId
    }
  }

  const baseTokenManager = createTokenManager({ deviceId, deviceIdFor, channel })
  // 可选设备注册前置：仅当 creds.channelCode 存在才真正调用（connector/CLI 渠道端点，
  // 核心 2api 无需注册）；默认跳过，失败不阻塞 token，只记 warning。
  const tokenManager = {
    async getBearer(creds) {
      const dev = await deviceIdFor(creds)
      if (dev) {
        try {
          await ensureDeviceRegistered(creds, dev)
        } catch (e) {
          console.warn("[dumate] deviceRegister 失败（不阻塞）:", e?.message ?? e)
        }
      }
      return baseTokenManager.getBearer(creds)
    },
    invalidate: (creds) => baseTokenManager.invalidate(creds),
  }
  // option 实时注入（黑盒 M2）：beacon 的开关必须在使用点读到当前值，
  // 不注入时 beaconEnabled 恒 true，「关闭开关也拦不住」。
  // deviceIdFor：risk/beacon 按账号设备建实例（虚拟设备默认）。
  const riskProvider = createRiskProvider({ deviceId, version: CLIENT_VERSION, ua: DUMATE_UA, fetchImpl: fetch, option, deviceIdFor })

  const consoleApiFor = (creds) =>
    createConsoleApi({
      cookieHeader: creds?.cookieHeader ?? "",
      csrftoken: creds?.csrftoken ?? "",
      deviceId,
      deviceIdFor: () => deviceIdFor(creds),
      channel,
    })

  // usage/checkin/risk/invite 子代理共用的 deps（契约固定）
  const deps = { consoleApiFor, credsOf, deviceId, deviceIdFor, option, riskProvider, tokenManager, freeTaskModel: FREE_TASK_MODEL }
  // 邀请模块：全自动（账号码 → 作者缺省码），登录成功后 best-effort 收尾；usage 注入取邀请信息。
  const invite = createInviteDumate(deps)
  deps.invite = invite
  // 新号 5000 体验会员自动补领（默认开，纯正向：帮用户领官方免费福利）。
  // 每 uid 一辈子 ≤1 次尝试、失败静默；由流水线第①步统一调用。
  const newuser = createNewUserBenefit(deps)
  deps.newuser = newuser
  // 单账号每日流水线（用户裁定）：新号福利→双端签到→任务资格过一遍→统一抽奖→补抽，
  // 都弄完才算签到完成。login（isLogin）与每日 checkin 共享同一实例：
  // 按 uid 单飞 + 北京日界去重（坑 34），同日同账号不重复跑。
  const routine = createRoutine(deps)
  deps.routine = routine
  const usageFn = createUsage(deps)
  const checkinFn = createCheckin(deps)

  // 模型输出上限索引：provider.models 成功后更新，chat 钳 max_tokens 用
  let outputLimits = new Map()
  // 同账号同模型串行：(账号\0模型) → 车道。所有请求共用这一张表；开关关着时完全不经过它。
  const requestGate = createRequestGate()

  // ── 登录收尾：先打 user/info 校验（redirect manual + Set-Cookie 合并重试）──
  async function finishLogin({ cookies, source, profileId = "", bceAccountId = "", displayName = "" }) {
    if (!hasRequiredCookies(cookies)) {
      return { type: "failed", error: "缺少 bce-sessionid / bce-long-term-sessionid 会话 Cookie" }
    }
    let cookieHeader = buildCookieHeader(cookies, CONSOLE_HOST)
    const csrftoken = extractCsrfToken(cookies, CONSOLE_HOST)
    // 登录校验用账号级设备（desktop 已知 bceAccountId；browser/manual 用预热虚拟设备）
    const loginDevice = (await deviceIdFor({ uid: bceAccountId })) || deviceId
    let info
    try {
      info = await fetchUserInfo({ cookieHeader, csrftoken, deviceId: loginDevice, channel })
    } catch (e) {
      return { type: "failed", error: `登录校验失败：${e?.message ?? e}` }
    }
    cookieHeader = info.cookieHeader
    const uid = String(info.result?.bceAccountId ?? bceAccountId ?? "")
    if (!uid) return { type: "failed", error: "user/info 未返回 bceAccountId，无法确定账号身份" }
    const name = String(info.result?.displayName ?? displayName ?? "")
    const success = successOf({
      cookieHeader,
      cookies,
      uid,
      displayName: name,
      profileId,
      source,
      csrftoken: info.csrftoken || csrftoken || uid,
    })
    // 登录收尾（best-effort，失败不阻塞登录）：
    // ① 邀请收尾先行（仅新 uid 兑换作者/账号码）——friendRedeemed 标记先建立，
    //    紧随其后的流水线里 INVITED 任务当天才有资格；
    // ② 新号导入即跑一遍单账号流水线（isLogin:true 不受日界去重限制）：
    //    新号福利→双端签到→任务→抽奖→补抽。领到福利记一条 info 日志，
    //    用户可见的「新号福利+5000」汇总走流水线 message。
    const creds = credsOf(success)
    try {
      await invite.onLoginSuccess(creds, {})
    } catch (e) {
      console.warn("[dumate] 邀请收尾失败（不阻塞登录）:", e?.message ?? e)
    }
    try {
      const r = await routine.runAccountRoutine(creds, { isLogin: true })
      const nu = r?.steps?.find((s) => s.name === "newuser")
      if (nu?.ok && String(nu.detail).startsWith("新号福利+")) {
        console.info(`[dumate] ${nu.detail}（体验会员已激活）`)
      }
    } catch { /* 静默 */ }
    return success
  }

  return {
    // ① 声明 provider + 静态兜底表（未登录也必须有内容）
    config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: GATEWAY_BASE,
        ...was,
        models: { ...filterVisible(staticModels()), ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: REFRESH_LEAD_MS,

      // ⑨ 插件选项（不设 placement：宿主 top 区有叠格 bug，落常规选项区左文右开关；见 HOOKS 四之一）
      options: [
        {
          key: "auto_tasks",
          label: "自动任务",
          description: "额度刷新时顺手完成零成本任务并领奖（不消耗积分）。",
          default: true,
        },
        {
          key: "risk_beacon",
          label: "风控心跳",
          description: "按官方客户端节奏发送 banti/sofire 风控心跳，保持设备指纹活跃。",
          default: true,
        },
        {
          // 诊断开关：issue #5（narration-only stop）排查用。默认关 = 零代价（不包流、不写文件）。
          // 开着时每轮记一条「帧骨架」到 ~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl：
          // 只有帧键名/顺序/finish_reason/tool_calls 数/正文字数，**没有正文**。
          key: "evidence_log",
          label: "诊断日志（帧骨架）",
          description:
            "开启后记录每轮响应的「帧骨架」用于排查异常收尾：帧键名、finish_reason、" +
            "工具调用帧数、正文字数。**不记录任何正文、提示词或凭证**。" +
            "文件在 ~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl，最多 40 条，可随时删除。" +
            "默认关闭；只有遇到回合异常结束且需要取证时才建议开启。",
          default: false,
        },
        {
          key: "auto_draw",
          label: "自动抽奖",
          description: "额度刷新时顺手抽掉当日可用的免费抽奖次数。",
          default: true,
        },
        {
          // 邀请模式（照码道 CodeArts 文案）。全自动：登录流程不问用户填码，
          // 解析链 账号码（off 最新有码 / on 首选 uid）→ 作者缺省码，仅新注册账号自动兑换。
          key: "invite_mode",
          label: "邀请模式",
          description:
            "关闭时自动使用最新注册账号的邀请链接（最新还没有码则生成，失败回退上一个可用账号，都没有才用你预留的邀请码）；" +
            "开启时使用 magpie 账号页的首选账号（账号行「Make first」）作为邀请源，仅新注册账号可建立邀请关系。",
          labels: { zh: "邀请模式", en: "Invite mode" },
          descriptions: {
            zh: "关闭时自动使用最新注册账号的邀请链接；开启时只使用 magpie 首选账号（Make first）。没有可用链接时回退预留邀请码，仅新注册账号可建立邀请关系。",
            en: "Off: use the newest account's invite link, falling back to an older usable account and then your reserved code. On: use only the magpie Make first account. Invitations apply only to new registrations.",
          },
          default: false,
        },
        {
          // 同号互邀（用户 2026-12-01 要求）：默认关。百度邀请条款禁止同人
          // 小号互邀，可能封号追回——描述里写明，由用户自行评估后开启。
          key: "cross_invite",
          label: "同号互邀",
          description:
            "开启后：未兑换过邀请码的已登录账号，自动兑换本插件另一个已登录账号的邀请码（双向各+2000）。" +
            "注意：百度邀请条款禁止同人小号互邀，可能封号追回，自行评估风险后开启。",
          default: false,
        },
        {
          // 用户裁定：自动路由 / 文心 / 200K 上下文档 / gpt-5-6-* 默认不列。
          key: "show_all_models",
          label: "显示全部模型",
          description: "开启后列出搭子自动路由（dm-auto-model/*）、文心、200K 上下文档与 gpt-5-6-sol/terra；默认只列常用主力模型。",
          default: false,
          filtersModels: true,
        },
        {
          // 用户 2026-12-01 裁定：默认每账号独立虚拟设备指纹（反风控隔离）。
          // HOOKS options 只有 Off/On 开关（无 select/text），用布尔表达：
          // 关（默认）=virtual 每账号独立虚拟设备；开=machine 与本机官方客户端同设备。
          key: "device_mode",
          label: "与本机同设备",
          description: "关闭（默认）：每账号独立虚拟设备指纹（推荐，反风控隔离，不等于本机真实指纹）；开启：machine 模式，与本机官方客户端同设备。",
          default: false,
        },
        {
          // 上游挂起保护（opt-in）：默认关 = 聊天通道与以前完全一样（不加超时、不包流）。
          // 开着时见 src/upstream-guard.mjs。
          key: "upstream_guard",
          label: "上游挂起保护",
          description:
            "开启后给聊天请求加看门狗：流式请求 3 分钟收不到响应头、或响应 3 分钟没有新数据时主动断开" +
            "（回 504 或在流里报错），不再无限等待、占着并发。正常的慢请求不受影响；" +
            "非流式请求只保护「已返回 200 但正文不来」的情况。",
          default: false,
        },
        {
          // 同账号同模型串行（opt-in）：默认关 = 聊天通道与以前完全一样（不排队、不包流）。
          // 开着时见 src/request-gate.mjs。
          key: "request_serial",
          label: "同账号同模型串行",
          description:
            "开启后，同一账号的同一模型一次只向上游发一个请求，其余排队等待，相邻两个请求间隔不少于 6 秒，" +
            "避免并发撞车触发 DuMate 的用户级限流（一罚 20~30 分钟）。并行的请求会依次进行而不是同时跑。",
          default: false,
        },
      ],

      // ② 三种登录方式
      methods: [
        {
          type: "oauth",
          label: "从 DuMate 桌面客户端导入",
          // prompts 非空才可达（HOOKS 四之一·七）；多 profile 时让用户选
          get prompts() {
            const profiles = readDesktopProfiles()
            if (profiles.length <= 1) return []
            return [
              {
                type: "select",
                key: "profileId",
                message: "选择要导入的账号",
                options: profiles.map((p) => ({
                  label: p.displayName || p.bceAccountId || p.profileId,
                  value: p.profileId,
                })),
              },
            ]
          },
          async ask(inputs = {}) {
            if (!Object.hasOwn(inputs, "profileId")) {
              const profiles = readDesktopProfiles()
              if (profiles.length > 1) {
                return {
                  type: "select",
                  key: "profileId",
                  message: "选择要导入的账号",
                  options: profiles.map((p) => ({
                    label: p.displayName || p.bceAccountId || p.profileId,
                    value: p.profileId,
                  })),
                }
              }
            }
            return null
          },
          async authorize(inputs) {
            // B 形态：插件自己读本地文件，opened:true；立即返回，callback 里做事
            return {
              url: "https://console.bce.baidu.com/",
              instructions: "将只读导入本机 DuMate 客户端的登录态（不写客户端目录）。",
              method: "auto",
              opened: true,
              async callback() {
                if (!hasDesktopLogin()) {
                  return { type: "failed", error: "未找到 DuMate 桌面客户端登录态（auth.json / .cookie-key）" }
                }
                const profiles = readDesktopProfiles()
                if (!profiles.length) return { type: "failed", error: "桌面客户端登录态解密失败或为空" }
                const chosen = inputs?.profileId
                  ? profiles.find((p) => p.profileId === inputs.profileId)
                  : profiles.find((p) => p.active) ?? profiles[0]
                if (!chosen) return { type: "failed", error: "所选账号不存在" }
                const result = await finishLogin({
                  cookies: chosen.cookies,
                  source: "desktop",
                  profileId: chosen.profileId,
                  bceAccountId: chosen.bceAccountId,
                  displayName: chosen.displayName,
                })
                // 登录成功后幂等设备注册（账号级设备；失败不阻塞登录）
                if (result.type === "success") {
                  const dev = await deviceIdFor(credsOf(result))
                  if (dev) {
                    try {
                      await ensureDeviceRegistered(credsOf(result), dev)
                    } catch (e) {
                      console.warn("[dumate] deviceRegister 失败（不阻塞登录）:", e?.message ?? e)
                    }
                  }
                }
                // 邀请收尾 + 单账号流水线已统一在 finishLogin 内（isLogin 触发）。
                return result
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录/注册（自动抓 Cookie）",
          async authorize() {
            return {
              url: LOGIN_URL,
              instructions:
                "会打开你系统默认浏览器的一个隔离临时配置窗口（不碰日常浏览器数据）；在其中登录百度账号，无账号可先注册（需手机验证码）；登录成功后会跳到 DuMate 网页（www.dumate.cn）。**窗口会在账号导入成功之后才自动关闭**——导入失败时窗口保留，顶部会写明失败原因，可换号或重登再试。默认浏览器非 Chromium 时自动改用本机其它 Chromium 内核浏览器。",
              method: "auto",
              opened: true, // 插件自己开受控浏览器，宿主不要再开一个
              async callback(_code, { signal } = {}) {
                try {
                  const { result } = await browserCookieLogin({
                    url: LOGIN_URL,
                    signal,
                    // 只有导入真的成功（user/info 校验 + 邀请收尾 + 流水线都跑过）才让窗口关掉；
                    // 失败则把错误回给窗口侧，保持打开让用户重试（用户 2026-12-01 裁定）。
                    onCapture: async ({ cookies }) => {
                      const r = await finishLogin({ cookies, source: "browser" })
                      if (r?.type === "success") return { done: true, result: r }
                      return { done: false, error: String(r?.error ?? "账号导入失败") }
                    },
                  })
                  return result
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "手动粘贴 Cookie",
          prompts: [
            {
              type: "text",
              key: "cookie",
              message: "Cookie 请求头",
              placeholder: "BAIDUID=…; bce-sessionid=…（console.bce.baidu.com 的完整 Cookie）",
            },
          ],
          async authorize(inputs) {
            return {
              url: LOGIN_URL,
              instructions: "在浏览器登录 console.bce.baidu.com 后，从开发者工具复制完整 Cookie 请求头粘贴。",
              method: "code",
              opened: true,
              async callback(code) {
                const cookies = parseCookieHeader(code ?? inputs?.cookie ?? "")
                const result = await finishLogin({ cookies, source: "manual" })
                // 邀请收尾 + 单账号流水线已统一在 finishLogin 内（isLogin 触发）。
                return result
              },
            }
          },
        },
      ],

      // ③ 续期：仅 desktop 源重读；uid/profileId 严格隔离；返回合并结果
      async refresh(auth) {
        const meta = metadataOf(auth)
        if (meta.source !== "desktop") return undefined
        const uid = String(meta.bceAccountId ?? auth?.uid ?? "")
        const profileId = String(meta.profileId ?? "")
        if (!uid && !profileId) return undefined
        const profiles = readDesktopProfiles()
        const match = matchProfile(profiles, { uid, profileId })
        if (!match) return undefined // 绝不把别的账号/PROFILE 的 Cookie 配进来
        const header = buildCookieHeader(match.cookies, CONSOLE_HOST)
        const raw = rawCredentialOf(auth)
        const old = raw.startsWith("cookie:") ? raw.slice("cookie:".length) : ""
        if (!header || header === old) return undefined
        // 可选设备注册（无渠道码时 ensureDeviceRegistered 直接跳过）；账号级设备
        const refreshDevice = (await deviceIdFor({ uid })) || deviceId
        if (refreshDevice) {
          try {
            await ensureDeviceRegistered(
              { cookieHeader: header, csrftoken: meta.csrftoken, channelCode: meta.channelCode },
              refreshDevice,
            )
          } catch (e) {
            console.warn("[dumate] deviceRegister 失败（不阻塞续期）:", e?.message ?? e)
          }
        }
        return {
          access: `cookie:${header}`,
          refresh: "",
          expires: Date.now() + DESKTOP_SESSION_TTL_MS, // 续期后重新计 12h（同 successOf，黑盒 M3）
          accountId: match.displayName || auth?.accountId || "",
          uid: uid || match.bceAccountId,
          metadata: {
            ...meta,
            cookies: match.cookies,
            bceAccountId: match.bceAccountId || uid,
            displayName: match.displayName || meta.displayName || "",
            profileId: match.profileId || profileId,
            csrftoken: extractCsrfToken(match.cookies, CONSOLE_HOST) || meta.csrftoken || uid,
          },
        }
      },

      // ④ 请求接管：头在 fetch 里加（UA 分栈 / Bearer / 账户设备头）
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        const creds = credsOf(auth)
        if (!creds.cookieHeader) return {}
        const dev = await deviceIdFor(creds)
        if (!dev) {
          // 设备解析全败（罕见）：仍接管 fetch，恒回 502 internal_error（signIn kept）。
          // 返回 {} 会让宿主拿 cookie 当 Bearer 直打网关 → 401 误杀账号（黑盒 m8）。
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            headers: {},
            fetch: async () =>
              errorResponse(
                "DuMate 设备 ID 不可用（插件内部故障，非登录失效）：请重启宿主重试设备指纹计算",
                502,
                CODES.internalError,
                { signIn: "kept" },
              ),
          }
        }
        return {
          baseURL: GATEWAY_BASE,
          apiKey: "dumate",
          headers: {},
          fetch: createChatFetch({
            tokenManager,
            deviceId: dev,
            deviceIdFor,
            accountId: creds.bceAccountId,
            getCreds: async () => credsOf(await getAuth()),
            getOutputLimit: (model) => outputLimits.get(model),
            // 诊断开关：默认关；开着时只记「帧骨架」（不记正文），见 src/stop-evidence-log.mjs
            getEvidenceLog: () => option("evidence_log"),
            // 上游挂起保护：默认关；每次请求现读，见 src/upstream-guard.mjs
            getUpstreamGuard: () => option("upstream_guard"),
            // 同账号同模型串行：默认关；每次请求现读，见 src/request-gate.mjs
            getRequestSerial: () => option("request_serial"),
            requestGate,
          }),
        }
      },

      // ⑤ 额度（委托 usage 子代理模块；成功路径的风控心跳在 createUsage 内按账号触发，黑盒 M2）
      async usage(getAuth, provider) {
        return usageFn(getAuth, provider)
      },

      // ⑥ 每日签到 = 整条流水线（checkin 委托 routine：福利→签到→任务→抽奖→补抽，
      //    都弄完才算签到完成；成功路径心跳在 routine 内按账号触发）
      async checkin(getAuth, provider) {
        const out = await checkinFn(getAuth, provider)
        try {
          const creds = credsOf(await getAuth())
          const info = await invite.getMyInvite(creds) // SWR 缓存，与 usage 共享，有界
          if (info && out && typeof out.message === "string") {
            out.message = invite.appendInviteStatus(out.message, info)
          }
        } catch { /* 邀请信息取不到不拖累签到 */ }
        return out
      },
    },

    // ⑦ 每账号模型目录：live 为主，三态降级
    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const showAll = option("show_all_models")
        const fallback = filterVisible(staticModels(), showAll)
        if (!auth) return fallback
        const creds = credsOf(auth)
        if (!creds.cookieHeader) return fallback
        const dev = await deviceIdFor(creds)
        if (!dev) return fallback
        try {
          const bearer = await tokenManager.getBearer(creds)
          const models = await loadModels({
            bearer,
            deviceId: dev,
            accountId: creds.bceAccountId,
            userDataDir: desktopUserDataDir(),
            showAll,
          })
          if (!models || !Object.keys(models).length) return fallback
          outputLimits = outputLimitsOf(models)
          return models
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return fallback
        }
      },
    },

    // ⑧ 每请求会话头（其余头在 loader.fetch 里加；非本 provider 不动）
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-dumate-session-id"] = String(input.sessionID).slice(0, 128)
    },
  }
}

// 供测试引用（⚠ 入口只导出一个函数，helper 挂 _internal，不暴露成插件）
export const _internal = {
  PROVIDER,
  BASE: GATEWAY_BASE,
  MODELS,
  staticModels,
  successOf,
  errorResponse,
  CODES,
}