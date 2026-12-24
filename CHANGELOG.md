# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与规矩见 [UPDATING.md](./UPDATING.md)。

## 0.1.40

### 403 不再一律判登录失效：401 或正文带登录文案才算（PR #21，@huangx3137-png）

现场：webRequest / tasks 的非 JSON 与业务错误分支把任意 401/403 都标成 `signIn: expired`。DuMate 上游的 WAF/风控也会回 403（非登录文案）；一旦误标，宿主会把整个账号按 lapsed 停用，用户被迫逐个重登（作者现场：21 个账号里 19 个被 lapsed 挡住，cookie 实际全活）。

- 401 仍判失效（语义确定）；
- 403 仅在正文/消息带登录文案（`LOGIN_RE`）时判失效；
- 其余 403 按原样透传（HTML 仍归 captcha 形态，不自动解）；
- 回归 3 条（作者测试原样保留）：403 无文案不 expired、403 带文案 expired、401 expired。

验证：全量单测 **969 pass / 0 fail / 0 skipped**；新增 `tests/checkin.test.mjs` 3 条；`node scripts/check.mjs` 45 项通过；`privacy-scan` 另行跑；`npm pack --dry-run` 通过。
未验：没有真实上游 403 WAF 响应做端到端复测；依据为代码路径、作者现场与离线测试。`tasks.mjs` 的 `consolePostRaw` 403 分支未加直接单测（我审阅确认 `text` 在作用域内，403 无登录文案时落 `upstream_error`/`captcha`）。


## 0.1.39

### issue #18：NAS（manual 源）写签到被判「登录凭证已过期」—— manual 源丢了 csrftoken；410105 不再混成登录失效

现场（@Secular2020，0.1.37）：同一账号本地 `source=desktop` 的 `POST loginBonus` 返回
`{"code":0,"success":true,"result":true}`；NAS 用同一份 Cookie 头（`source=manual`）POST 返回
`{"success":false,"message":{"global":"登录凭证已过期，请重新登录"}}`；而 NAS 的
`GET loginBonusInfo` 与 `GET app/token/get` 都正常。

代码层根因（离线复现）：`parseCookieHeader()` 产出的 cookie **没有 `domain`**（手动粘贴的头本来就没有）；
而 `extractCsrfToken()` 按官方语义要求 host 与 domain 都严格匹配，于是 manual 源永远取不到
`bce-user-info` 的值 → 回退 `bceAccountId`（账号 id）当 csrftoken。desktop 源的 cookies 带 domain，
metadata 里存的是 `bce-user-info` 的真实值。两边 Cookie 头一致、只有 `csrftoken` 不同，而读写端点正好分开：
GET 不校验 csrftoken、POST 校验 —— 于是出现「读正常、写被拒成登录凭证已过期」。

修复（`src/`，零新依赖）：

- `src/cookie.mjs`：新增 `csrfTokenFromCookieHeader()` —— 从 Cookie 头取 `bce-user-info` 值（去首尾引号）；
  手动头里的名字整段必须是 `bce-user-info`（不被前缀骗）。
- `src/credential.mjs`：`csrftoken` 解析顺序改为「带 domain 的 cookie → Cookie 头里的 bce-user-info →
  metadata.csrftoken（但若是旧版回退的账号 id 就让位）→ bceAccountId」：旧 manual 记录升级后自愈，不用重登。
- `src/console-api.mjs`：`createConsoleApi` / `fetchUserInfo` 在 csrftoken 为空时从 Cookie 头补；
  200 业务码 `410105` 单列为版本门槛（`code: upstream_error` + `bizCode: 410105`、`signIn: kept`，不污染错误码词表），文案写明「更新客户端 / 到官方 App 手动签到」。
- `src/checkin.mjs`：web 与 console 两侧的 `410105` 都落成「版本门槛」文案，不再出现「登录已失效」。

验证：全量单测 **966 pass / 0 fail**；新增 9 条（Cookie 头取 csrf / manual 源与旧记录自愈 / 无 bce-user-info 仍回退 /
console API 自动补 / fetchUserInfo 不再把 csrf 记成账号 id / 410105 `bizCode` / checkin 双侧 410105 文案）。
门禁：`check.mjs` 45/45、`check-docs` 4/4、`score` 63/65、`privacy-scan` PASS、`check-error-codes` 0 失败、`npm pack --dry-run` 183 files。

未验：没有报者那台 NAS 的真实账号凭证做端到端复测 —— 本修复依据是代码路径与离线复现；
未改 12-20 双端活动（PC/console + web）的领取拆分逻辑；若服务端继续抬高客户端版本门槛，本版只把 410105
归因成版本问题，不绕过校验。


## 0.1.38

### 429 只搁置被限流的那个模型：错误体点名模型（PR #11，@Lyotoc）

现场：一个账号里只有 `glm-54` 撞上游 429，但 `limit-notices.json` 里三个账号全被锁到 30 分钟，
同账号还有额度的 `dm-auto-model/text.L0`、`qwen38-flash` 随后都被本地秒拒（4~42ms），一次都没发给百度。

真因：宿主按「账号」记 rest，只有 `modelNamed()` 命中时才把 rest 键换成「账号+模型」；
而百度 429 原文 `user_rate_limit_exceeded. 用户级限流` 不含模型名，所以走了账号级。
第一版 PR 把 429 改成 404 是错的方向：404 落进 `failOther`，既丢了 `guard-retry-after-ms` 换算出的
`retry-after`，也违反 ERROR-CODES R4（404 只用于模型不存在）。作者按评审意见（2026-12-07）改写为
「保持 429，只在 message 里点名本次模型」。

改动（作者 @Lyotoc，PR #11）：

- `src/status.mjs`：新增 `nameModelOn429()` —— 只加前缀点名裸模型名，状态码 / `retry-after` / 其余头一律不动；
  非 JSON / 无 `error` 对象 / 没有模型名 / 已点名 原样返回（R7 保留上游原文）。
- `src/chat.mjs`：429 分支改成 `nameModelOn429(await rewriteRefusal(r), modelOf(finalBody))`，
  **顺序在 rewriteRefusal 之后**（那时 retry-after 才算好）。
- `tests/rate-limit-cooldown.test.mjs`：作者新增 12 条（点名 / 保 429 / 保 retry-after / 原文 / 前缀 / 幂等 /
  非 429 / 非 JSON / TPM 形状 / R4 静态检查）。

维护者补充（2026-12-23，合入后同批发布）：

- 作者原实现的幂等判据是 `original.includes(bare)`：原文写「`glm-540` 通道拥堵」时会被当成已点名而跳过改写，
  但宿主 `namesModel()` 按完整 token 边界匹配、根本不会命中 `glm-54` —— 结果仍是账号级锁。
  新增 `mentionsModelToken()`（逐字移植宿主 `routing.go:3254` 判据）替换 `includes`，并补 3 条测试
  （`glm-540` 子串陷阱 / 完整 token 仍幂等 / 边界与宿主一致）。
- 本地验证只到「按宿主源码移植的 `namesModel` 探针 + 单测」：改写前 `modelNamed=false`、改写后 `true`、
  `status=429`、`retry-after=1216`。**没有**在本机 magpie 网关上真实复跑上游 429；作者 2026-12-17 的现网
  验证（`limit-notices.json` 出现 `dumate@<id>/glm-53-flash`、同账号其它模型 200）是他们的实测，未独立复现。

验证：`node scripts/check.mjs` 45/45；`node --test tests/*.test.mjs` **957 pass / 0 fail**；`node scripts/score.mjs` 自动分 63/65；
`node scripts/privacy-scan.mjs` PASS；`node scripts/check-error-codes.mjs .` 0 失败；`npm pack --dry-run` 183 files。


## 0.1.37

### 诊断日志不再静默丢样本；更正 0.1.36 里三处把示例数值写成样本的表述

出处：issue #5（@Zey0829，2026-12-07T08:04）。**两条都是报者指出、我先复现再动的。**

**① 一次读失败就清空全部历史样本（`appendEvidence` 的读失败路径）**

`readEvidenceLog` 把「文件不存在」「读不动」「被占用」都收敛成 `[]`，`appendEvidence` 拿到 `[]`
就当成没有历史，接着 `rmSync` + 重写 ⇒ **一次读失败 = 历史全没**，而且静默：从结果看，
和「这段时间没有请求」完全一样。对「攒够 N 条再算分布」这种用法，丢的时候没人知道，
样本数还会被当成真实的发生数。

先复现（同一份代码，只让读返回失败）：

```text
攒到 15 条 / 305 字节
读失败期间 appendEvidence 返回 true
恢复可读后：1 条 → ["NEW-DURING-READ-FAIL"]   ← 15 条历史全没
```

修法两条，都是**纯正向、无代价**（不牺牲任何现有行为）：

1. **把「读失败」和「本来就没有」分开**：新增 `readEvidenceLogSafe()` 返回 `{ok, rows}`，
   `ENOENT` 算「本来就空」（`ok:true`），其它错误一律 `ok:false`；`appendEvidence` 见
   `ok:false` 就**不写、也不动已有内容**，返回 `false`。宁可不记这一条，也不清空历史 ——
   少一条能补，静默全没补不回来。
2. **正常路径改成纯追加**（`O_APPEND`）。只有真到条数/字节上限才读-改-写，且裁剪时
   **先写临时文件再 `rename` 覆盖**，不再 `rm` 原文件 —— 消掉「删掉了但还没写回」的空窗。

**② 跑一次测试就删掉用户攒的真实样本（测试删的是生产路径）**

`tests/stop-evidence-log.test.mjs` 的 `finally` 删的是默认路径那个**真实文件**：

```js
rm(join(process.env.HOME ?? process.env.USERPROFILE, ".cache", "magpie",
        "plugin-store-stopevidence-dumate.jsonl"), { force: true })
```

复现：先往该路径放 3 条样本，再只跑那一条 e2e 测试 → 文件消失。

```text
写前：3 行
跑完：ls: cannot access '…/plugin-store-stopevidence-dumate.jsonl': No such file or directory
```

修法：`createChatFetch` 新增可选注入点 `getEvidenceLogFile`，生产不传 = 默认路径，
测试显式指到临时目录。另加一条**源码级**检查：测试文件里不许自己拼生产日志路径去读写
（白名单只留「断言路径拼得对」那两处），防止以后再有人写一条 `finally` 去删它。

**③ 更正 0.1.36 与 README 里三处表述（把示例数值写成了样本）**

报者指出：「你示例写『可见正文 16 字、completion 287、比值 17.9』。16 字不是我们贴的那条
（我们贴的是 30–50 字区间）。如果是示例取值那可以，只是别把它当成我们样本的一条。」

核查结论：**那个 16 字是测试夹具里的字符串长度**，不是任何真实样本 ——
`tests/stop-evidence-log.test.mjs` 里 `sse(CONTENT("I'll read a.txt."))`，`"I'll read a.txt."` 正好 16 字符，
配上 `completion_tokens: 287` 得 `287/16 = 17.9375 → 17.9`。这串数字是**构造的**，三处表述要改：

| 位置 | 原来写的 | 实际 |
|---|---|---|
| 0.1.36 CHANGELOG 的 `content_chars:16` 示例 | 读起来像一条真实样本 | 是单测夹具的取值，不是样本 |
| 0.1.36 CHANGELOG「completion/正文 = 17.9」 | 同上 | 同上，`287/16` |
| README「这个比值在 10 以上」 | **算错了** | 按报者给的区间，比值上限是 `287/30 = 9.57`，**不到 10** |

第三条是我们自己引入的错误，不是表述问题：拿区间端点相除，叙述式 stop 是 **4.4~9.6**、
正常短答是 **0.9~2.9**，中间约 1.5 倍空档 —— 没有「10 以上」这回事。README 已改成列表区间，
并注明「这是区间端点相除的结果，不是分布，缺样本数与留出集，还不能当阈值用」。

**④ 顺带核实：那两个模型并没有被上游下架**

0.1.36 与 issue #5 里「上游已撤掉」的说法，按今天的实测不成立。本机 4 个 dumate 账号
`gpt-6-1-sol` / `gpt-6-2-astra` 全部 **200**（带 tools 时 `finish=tool_calls`）；2026-12-07
复跑 `--shape d` 两模型各 8 次，8/8 都是 `tool_calls`、**0 次早停**。报者那边 12-07T07:33
也自己更正了：「那个 404 是我们自己补丁拦的，不是上游」。

⇒ 「这个 bug 已被上游下架消解」**这个收口理由不成立**，issue #5 因此不按它关闭。

**未验**

- 「早停率 40%+」是 2026-12-03 的观测。2026-12-07 同脚本同形态复跑为 0/16 ——
  **命中率随上游部署波动，不能当常量**。README 已注明。
- 非门控模型（deepseek-v41-flash / glm-53 / kimi-k3 / qwen4-max）的对照没做成：
  本轮 40 次全部撞上 `user_rate_limit_exceeded`（配额级限流，不是代码问题）。
  所以「是否只在门控模型上出现」**仍未验**，不能据此收口。

## 0.1.36

### 帧骨架日志的解析缓冲不再无限增长；证据通道补记 token 计数；锁住「撤模型不用下架名单」

出处：issue #7、#5、#9（@Zey0829）。三条都来自报者，**没有一条是照原建议改的** —— 每一处都先复现、确认前提成立才动代码。

**① 帧骨架日志的解析缓冲没有上限（issue #7 finding 2 的验收条件）**

报者在 #7 给「未来任何响应侧观察器」提的验收条件是 *any future observer must have bounded state*。
复核发现这条对 main 自己的 `tapSkeleton()` 也成立 —— `drain()` 只按 `\n\n` 切帧，
一段不含分隔符的流会让缓冲随输入线性增长：

```text
修复前：  4 MB 输入 → heap 峰值  38.8 MB
         16 MB 输入 → heap 峰值 194.6 MB   ← 线性增长
修复后：  4 MB 输入 → heap 峰值  38.8 MB
         16 MB 输入 → heap 峰值  38.0 MB   ← 不再随输入增长
```

加 4 MiB 硬上限，超了就丢缓冲并停止累积，往骨架写 `buffer_overflow: true`（让读证据的人
知道这份骨架不完整，而不是把残缺当完整）。**不做「保留尾部 N 字节」** —— 那会把后续帧
切在中间、解析出半条脏帧。**透传语义零改动**：字节在解析之前就已 `enqueue`，上限只作用于
旁路缓冲；12.5 MB 无分隔符流实测输出字节与输入逐一相等。

**未验**：cancellation / backpressure 那一半没做 —— 下游中途取消读取时是否正确释放上游
reader，未测。缺「取消时该不该落一条部分骨架」的语义决定，留作未验项。

**② 诊断日志只记 usage 键名、不记值，导致 completion/正文 比值永远算不出来（issue #5 / #27）**

报者给的对比：叙述式 stop 的可见正文 30~50 字但 `completion_tokens` 218~287，正常短答
十来个字配 13~29。**差别不在正文长短，而在「模型想了很久却没输出动作」** —— 这解释了为什么
所有基于「正文 ≤ N 字」的判据都必然误伤（两类样本在长度维度上是重叠的）。

原来只记 `usage_keys`（键名），值全丢，攒满 40 条也算不出比值。现在多记三个非负整数：

```json
{"finish":"stop","tool_call_frames":0,"content_chars":16,
 "usage_prompt_tokens":304,"usage_completion_tokens":287,"usage_total_tokens":591}
```

> ⚠ **上一行的 `content_chars:16` 与「17.9」是单测夹具的取值，不是任何真实样本。**
> `16` 来自 `tests/stop-evidence-log.test.mjs` 里 `sse(CONTENT("I'll read a.txt."))` —— 那串正文正好 16 字符；
> `usage_*` 三个数是同一个夹具里手写的。`287/16 = 17.9` 只是这两个构造值的商。
> 0.1.36 当时写成「端到端：completion/正文 = 17.9」，读起来像一条实测样本。报者 @Zey0829
> 于 2026-12-07 指出这点，0.1.37 已更正（见该节 ③）。
>
> 按报者给的**真实区间**，比值应为：叙述式 stop **4.4~9.6**（`218/50` ~ `287/30`）、
> 正常短答 **0.9~2.9**。0.1.36 原文说「比值在 10 以上」是算错的（上限只有 9.57）。

缺字段/非整数/负数一律留 `null`，**绝不补 0**（补 0 会让「上游没给」和「上游给了 0」混成一个值，
算出来的分布是假的）。纯数字，不含正文/提示词/工具名。

**没有据此加任何判定。** #5 那 28 条评论里排掉的九项结论一条都没推翻，PR #6 的重试路不重走。

**未验**：真实上游在这两个模型上到底给不给 `completion_tokens` 未验（本机 49 次真实请求
0 次复现叙述式 stop，拿不到对应样本）。不给的话日志里会是 `null`，而不是假的 0。

**③ 锁住「撤掉模型不需要下架名单」（issue #9，前提已证伪，不改产品代码）**

issue #9 建议「从 `VARIANTS_BY_ID` 移除 `gpt-6-1-sol` / `gpt-6-2-astra`」。实测这个归因不成立：

- `VARIANTS_BY_ID` 只被 `reasoning`（`src/models.mjs:144`）和 `variants`（`:160`）读，
  **没有任何可见性判断读它**。清成 `{}` 后两个模型**仍在目录里**，只是思考档从 3 档变成 0 档 —— 比现状更糟。
- 可见性来源是 `live /models ∩ knownChatIds(...)`。上游撤掉时目录**自动不列**，
  回快照兜底也不会凭空列出 —— 无需维护下架名单。
- 「选中必 404」是报者本地补丁（`WITHDRAWN_IDS`）拦出来的，报者已确认那句文案出自他们的补丁，
  不在本仓库任何 commit、不在 0.1.34 产物、也不在 `magpie.exe` 里。

加了 4 条回归锁住「档位表不是可见性闸门」和「撤掉即消失」，防止以后有人按错误前提动手。

**待定（未修）**：上游撤模型时若只给 `No available channel for model X` 而**不带** `model_not_found`
这个 code，`classifyRefusal()` 在 400/422 会落 502（宿主换号/换模型继续）而不是 404（只搁置该模型）。
需要真实响应体才能定，报者那边只有一次未复测观测，不够。

### 验证

```text
node --test "tests/**/*.test.mjs"  → 935 pass / 0 fail
node scripts/check.mjs             → 通过 45 · 警告 0 · 失败 0
node scripts/check-docs.mjs        → 通过 4 · 警告 0 · 失败 0
node scripts/privacy-scan.mjs      → PASS（0 处）
```

## 0.1.35

### Linux / macOS 上「从桌面客户端导入」一直失败，模型列表也少了十来个

出处：@Lyotoc 的 PR #10（`e2518d2`）。两个独立的问题，都是**不报错、只静默失效**那种。

**① 桌面数据目录在 Linux / macOS 上退化成相对路径**

`desktopUserDataDir()` 只认 `APPDATA` / `USERPROFILE\AppData\Roaming`：

```js
// 修复前（main，src/desktop-import.mjs:25）
const appData = process.env.APPDATA || join(process.env.USERPROFILE || "", "AppData", "Roaming")
return join(appData, USER_DATA_DIR_NAME)
```

两个环境变量都拿不到时它拼出的是 **相对路径** `AppData\Roaming\qianfan-desktop-app`。
不抛错、不告警，只是永远读不到客户端的 `auth.json` —— 用户侧只看到「导入桌面登录」反复失败。

改后按目标平台解析，`DUMATE_USER_DATA_DIR` 仍最高优先：

| 平台 | 目录 |
|---|---|
| Windows | `%APPDATA%\qianfan-desktop-app`（无 `APPDATA` 时回落 `%USERPROFILE%\AppData\Roaming\…`） |
| macOS | `~/Library/Application Support/qianfan-desktop-app` |
| Linux / 其它 | `$XDG_CONFIG_HOME/qianfan-desktop-app`，缺省 `~/.config/qianfan-desktop-app` |

**② live 目录里新上线的模型被「已知聊天集」挡掉**

`loadModels()` 保留的是 `live ∩ knownChatIds`，而 `knownChatIds` = 22 模型快照 ∪ 本地
`opencode.json` ∪ 显式白名单。`glm-54` / `gpt-6-sol` / `gpt-6-astra` / `qwen4-max` /
`minimax-m4` 这些**上游已经返回、但 2026-11-13 快照没有**的 id，只要用户是浏览器登录态
（没有本地 `opencode.json`）就会被整条过滤掉。

用真实 live `/models`（56 行）跑 `loadModels`，同一份输入：

```text
修复前（main）：最终列出 24 个    glm-54 / gpt-6-sol / gpt-6-astra / qwen4-max / minimax-m4 全部消失
修复后（0.1.35）：最终列出 33 个  上述全部列出，limit 与 reasoning 均以 live 为准
```

白名单补了 9 个已实测存在的 id。**默认可见性策略不变**（用户 2026-12-01 裁定）：
`dm-auto-model/*`、`ernie-*`、≤200K 上下文档、`gpt-5-6-sol|terra` 仍默认不列，
只有开「显示全部模型」才出现 —— 这次只是让它们「存在」，没有让它们「默认可见」。

### 验证

- `node --test tests/*.test.mjs`：**931 通过 / 0 失败**（作者的 4 条用例原样保留）
- 维护者另补 `tests/core-desktop-import-platform.test.mjs` 4 条，其中 2 条在修复前实现上**确实变红**
  （已实测：换回 main 的 `desktop-import.mjs` 后 2 失败，换回修复版 4 全过）——
  锁的是「不带参数、进程 env 无 APPDATA/USERPROFILE 时必须仍是绝对路径」这个原 bug 形态，
  而不是作者用例里那几条逐平台字面量
- `node scripts/check.mjs` 45 · 0 · 0；`check-docs`、`privacy-scan`、`npm pack --dry-run` 全绿

## 0.1.34

### 限流冷却不是设短了 —— 是我们压根没把上游要求的时长传出去

现场：路由页显示「被限流 · 排在最后」，但冷却只有 14 秒 / 30 几秒，到点立刻再撞，
反复循环。

### 真因（两处叠加，各自都实测过）

**① 上游用的是自定义头，不是标准 `retry-after`**

真实抓到的 429 响应头：

```text
status: 429
guard-retry-after-ms: 1215768        ← 约 20.3 分钟，百度搭子自己要求的
（没有 retry-after）
```

而我们原来的 `retryAfter()` 只读标准 `retry-after`，读不到就回退 5 秒兜底。

**② 那个函数从来没被调用过**

`retryAfter()` 写好了，全仓只有它在 `tests/http.test.mjs` 里出现过，
**生产路径零调用**。`rewriteRefusal()` 改写 429 时不带任何 `retry-after` 头，
宿主拿不到时长 → 用它自己的默认短冷却排期。

**③ 连 `rewriteRefusal` 都进不去**

入口只放行 400/422/5xx，**429 直接 `return res`**。所以即使写了逻辑也不会执行。
这一点是端到端实测才发现的：单测全绿、真实链路 `retry-after` 仍是 `(无)`。

### 改动

| 文件 | 改动 |
|---|---|
| `src/http.mjs` | `retryAfter()` 优先读 `guard-retry-after-ms`（毫秒）→ 再读标准 `retry-after` → 最后兜底；上限从 **60 秒放宽到 30 分钟**（上游要 20 分钟时钳到 60 秒反而是 bug），下限仍 1 秒 |
| `src/status.mjs` | `rewriteRefusal` 入口放行 429；`mapped === 429` 时把等待时长换算成秒写进 `retry-after` 头。为避开与 `http.mjs` 的循环依赖，就近实现同语义的 `waitMsOf()` |
| `src/chat.mjs` | `finalizeUpstream` 增加 `r.status === 429 → rewriteRefusal(r)` |

### 验证（真实上游端到端）

改前：

```text
#1 status=429  retry-after=(无)  x-magpie-vendor-status=-
   → 宿主按默认短冷却（实测 14s / 30s），到点再撞
```

改后：

```text
#1 status=429  retry-after=967  x-magpie-vendor-status=429
   → 宿主按 967 秒（16.1 分钟）冷却 —— 与上游 guard 头一致
```

单测覆盖（`tests/rate-limit-cooldown.test.mjs`，12 条 + `tests/http.test.mjs` 更新）：
自定义头优先、上限 30 分钟、下限 1 秒、429 必须带 `retry-after`、
400+限流文案改判 429 时也要带、非限流不带、错误原文保留（R7）、
以及**源码级锁住 `chat.mjs` 的 429 入口**（防再次「单测绿但链路没走」）。

- 测试：918 条全绿；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS

## 0.1.33

### 修 GUI「the plugin's load didn't finish in 20s」的真正根因：风控心跳阻塞在关键路径上

现场：GUI 插件卡片报「没有加载成功：the plugin's load didn't finish in 20s」，
但同一时刻 `magpie plugin list` 正常、`/v1/models` 返回 200 —— 后端其实加载成功了。

### 定位过程（每一步都实测过）

| 怀疑对象 | 实测 | 结论 |
|---|---|---|
| 上游 `/models` 慢 | 连测 12 次：min 30ms / p50 37ms / max 125ms | **不是**（偶发一次 7.5s 是冷启动抖动） |
| `deviceIdFor` / native addon | 1~48ms / 36ms（worker 加载稳定） | **不是** |
| `index.mjs` import 冷启动 | 三次 58~62ms | **不是** |
| `provider.models` 单独耗时 | 466ms（14 模型） | **不是** |
| **`auth.usage`** | **1365ms → 改后 477ms** | **是这里** |

### 根因链

```text
GUI 加载 → auth.usage → await deps.riskProvider.beacon("all", creds)
                              ↓
                        beacon 内部 ztbox 与 banti 是**串行 await**
                        各自超时 8s → 最坏 16s
                              ↓
                        顶穿 GUI 的 20s 插件加载预算 → 报超时
```

心跳是**旁路遥测**，本来就跟用户「看额度」无关，但它被 `await` 在关键路径上。
网络一抖动，用户就得等 16 秒甚至直接超时。

### 改动（两处，都是纯正向）

1. **`src/usage.mjs` / `src/routine.mjs`**：`await beacon` → **fire-and-forget**
   （`void ... .catch(() => {})`）。心跳照发，但不再挡住额度加载与签到结果。
   注释里写清事故来源，防止有人改回 `await`。
2. **`src/risk/beacon.mjs`**：ztbox 与 banti 从**串行**改成 **`Promise.all` 并行**。
   两者本来就不互相依赖，最坏耗时 16s → 8s。开关与每小时限流不受影响。

### 验证

| 指标 | 改前 | 改后 |
|---|---|---|
| `auth.usage` | 1365ms | **477ms** |
| `beacon("all")`（本机） | 364ms | **274ms** |
| 最坏阻塞（两出口都卡满） | **16s** | 0（调用方不等）+ 8s（并行上限） |
| `test/beacon-nonblocking.test.mjs` | — | **5 条全过** |

新增测试锁三件事：① `usage`/`routine` 不许再出现 `await ...beacon`；
② beacon 两出口必须 `jobs.push` + `Promise.all`；③ 8s 预算与开关/限流仍生效。

## 0.1.32

### 采纳 PR #8 的发现（但 PR 未被合并，bug 还在）：已用完的积分池被算成「未来分期」

PR #8 报告：积分卡片里「未来分期 X 积分未生效」把 `status="used"`（已用完）的历史池
也加了进去。那个 PR 被关闭且未合并，**main 上这个 bug 一直在**：

```js
// 修复前
const inactiveDumate = pools.filter((p) => isDumate(p) && p.status !== "active")
```

复现（三个 used 池 50 + 5000 + 20）：

```text
积分余额: "已用 2000 / 10000 积分"
未来分期: "5070 积分未生效"     ← 这 5070 是已经花掉的积分
```

**这是纯误导**：用户会以为还有额度在路上。

### 改动

- `src/usage.mjs`：`inactiveDumate` 显式排除 `status === "used"`，
  只统计真正未生效的池。注释写清事故来源。
- `tests/growth-usage.test.mjs` +4 条：used 池不产生未来分期窗口、真正的 `inactive` 仍显示、
  active+used+inactive 混合时只算 inactive（断言不含 6620/9620）、全部池都是 used 时不产生窗口。

### 验证

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 3 个 used 池（5070） | 显示「未来分期 5070 积分未生效」 | **不显示** |
| 1 个 inactive 池（3000） | 显示 3000 | 显示 3000（不变） |
| 混合 used 6620 + inactive 3000 | 显示 9620 | **只显示 3000** |

- 测试：901 条全绿（+4）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS
- 当前 4 个真实账号均未触发（它们的 used 池不在 subscription/incremental 里），
  所以用构造数据复现并锁定

## 0.1.31

### 修一个会「连坐整个账号」的错误分类（2026-12-03 真实故障）

现场：上游 gpt-6 系列全部失败，但同一时刻 `deepseek-v41-flash`、`model-text` 正常 200。
上游错误体长这样（外层 502，内层 503）：

```text
Post "http://tp.sdns.baidu.com/v1/chat/completions": 后端服务返回非2xx状态码.
Backend response status code[503]: backend error.
{"error":{"code":"model_not_found","message":"No available channel for model gpt-6.2-astra under group OpenAI"}}
```

**两个缺陷叠加，导致宿主把整个 dumate 账号罚下，而不是只搁置这几个模型：**

| # | 问题 | 后果 |
|---|---|---|
| 1 | `rewriteRefusal` 只拦 400/422，**5xx 直接放行** | `model_not_found` 包在 5xx 里时永远不被识别 |
| 2 | 即使进到分类，`CHANNEL_DOWN` 排在 `MODEL_UNSERVED` 之前 | 错误体同时含两者时误判成「渠道坏了」= 502 |

按 ERROR-CODES 的 **R4**（404 只能用于「模型不存在」），这一场景正确结果是 **404**：宿主只搁置该模型。

### 改动

- `src/status.mjs`：`classifyRefusal` 增加 5xx 分支（只挑模型级改判 404，其余 5xx 保持原样）；
  优先级调整为 **请求过长 → 余额(402) → 模型(404) → 超时 → 暂不可用 → 渠道 → 限流**。
  `rewriteRefusal` 拦截面从 400/422 扩到 400/422 + 5xx（只读 clone，原响应始终可读）。
- `src/chat.mjs`：`finalizeUpstream` 把 5xx 也送进 `rewriteRefusal`。
- `tests/status.test.mjs`：改一条既有断言（`bad response status code + model_not_found` 从 502 → 404，
  注释写明为什么），新增 5 条锁 5xx 改判 404 / 原响应不被消费 / 纯上游故障不动 / 余额优先。

### 为什么余额要排在模型之前

同一个错误体里如果「余额不足」和「模型不存在」都出现，判 **402** 而不是 404：
没钱是账户级事实，402 会引导用户去充值；判 404 只会让他换个模型然后继续撞墙。

### 验证

- 改前：`gpt-6-2-astra` / `gpt-6-1-sol` → **HTTP 502**
- 改后：两者 → **HTTP 404**，且 `x-magpie-vendor-status: 502` 保留原始状态码；`deepseek-v41-flash` 仍 200
- 测试：897 条全绿（+5）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS

## 0.1.30

### README 补一条真实可靠性边界：缓存写入并发下约 1% 丢写

上一轮压测发现 `writeJson` 在 4 进程并发下约 1% 失败，但 README 的「凭据存在哪」一节
只说「0600 原子写」，**没提并发下的失败率**。这是用户真实会遇到的边界，应当写清：

- 退避表 `[0,1,2,4,8,16]` ms、重试 6 次，实测 600 次写仍失败 6 次（约 1%）；
- 重试耗尽后**返回 false 而不抛异常**（所以调用方必须看返回值）；
- **失败时旧文件完好**，不会出现半截 JSON —— 代价只是这一次更新丢了；
- 复跑命令 `node scripts/stress-store-write.mjs`。

顺带做了一轮「文档承诺 vs 实际」核对：

| 核对项 | 结果 |
|---|---|
| README 引用的 4 个脚本是否都存在 | ✓ 全部存在 |
| `node scripts/check-ua.mjs .` | exit 0 |
| `node scripts/check.mjs` | exit 0 |
| `node scripts/probe-narration-stop.mjs --shape zzz`（非法参数） | 正确报「只能是 a/b/c/d/e」 |
| README 是否硬编码模型数量（会过期） | ✓ 没有硬编码 |

- 测试：892 条全绿；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.29

### PR #4 的并发丢写修复，第一次在真实多进程下压测

PR #4 给 `store.writeJson` 加了 rename 退避重试来修 Windows 并发丢写，
注释里记着「2 进程 8% 丢、4 进程 31%」—— 但那是**修复前**的数字。
修复后到底还剩多少，从没压过。这轮补上。

方法：真起多个 **node 进程**（不是同进程并发，因为 `writeJson` 在单进程里是同步的，
撞的正是「网关宿主 + 一次 `magpie plugin` 命令」这种双进程场景）。

### 实测结果

| 指标 | 结果 |
|---|---|
| 4 进程 × 25 轮，跑 6 个样本（600 次写） | **失败 6 次（约 1%）** |
| 中途每 2ms 读一次（共约 130 次） | **0 次半截 JSON、0 次空文件** |
| 最终文件 | 每次都完整 |
| 残留 `.tmp` | 0 |

**从 31% 降到约 1%，但没到 0。** 剩下那 1% 是上游占用一直不释放（退避总时长
约 30ms 上限），这类场景下失败是必然的 —— 关键是不能损坏数据。

### 关键结论：失败时旧文件完好（原子性成立）

这是比「丢不丢」更重要的一条。注入一个永远 EPERM 的 rename 模拟重试耗尽：

| 断言 | 结果 |
|---|---|
| `writeJson` 返回 `false`（不抛异常） | ✓ |
| rename 被尝试 6 次（退避表长度） | ✓ |
| **旧文件仍是原来的合法 JSON** | ✓ **未被破坏** |
| 无残留 `.tmp` | ✓ |

也就是说：那 1% 的代价是「这次更新没写进去」，不是「缓存变成半截 JSON、下次启动炸掉」。
这个性质可以接受，但注释里没写清，现在补了。

### 一个差点又一次误判的地方

我第一版压测脚本统计「进程退出码」，于是 100 次写全部失败也显示「4/4 正常退出」。
原因：**`writeJson` 失败只返回 `false`，不抛** —— 不看返回值就永远看不出丢写。
这已经是同类错误的第三次（坑 45 的判据形态），所以这次把判定逻辑单独抽成
`judgeStress()` 并写了 8 条测试，让它自己的判据也被测死。

### 变更

- `scripts/stress-store-write.mjs`（新增）：真实多进程并发压测。四类判据（丢写 / 半截 /
  最终文件 / 残留 tmp），导出 `runWriter` 与 `judgeStress`；`--allow-failures` 可作探针模式。
- `tests/store-atomic-write.test.mjs`（新增，10 条）：`writeJson` 的原子性契约 ——
  **重试耗尽必须返回 false 且旧文件完好**、退避表恰好 6 档、ENOENT 不重试、
  前两次失败第三次成功、循环引用不炸调用方、覆盖不追加。
- `tests/stress-store-write.test.mjs`（新增，8 条）：压测判定逻辑本身。
- 测试：892 条全绿（+18）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.28

### 把 issue #7 的三条 finding 变成回归测试（main 本来清白，但要锁住）

issue #7 记录了 PR #6（未合并）的三个实现问题。我此前只是**读过代码**说「main 没有这些」，
从没写测试锁住。这轮补上 —— 「现在没有」不等于「以后不会有人加回来」。

| finding | PR #6 的问题 | main 的现状 | 新增测试 |
|---|---|---|---|
| 1 | 诊断日志写 `snippet: content.slice(0, 160)` | 只记 `content_chars`（字数） | 2 条 |
| 2 | `if (sawFinish) continue` 跳过了缓冲上限检查 | 不在 fetch 里读流，无缓冲状态 | 2 条 |
| 3 | 无条件把 `tool_choice` 改成 `"required"` | 原样透传（含 `none` / 指名 / 缺省） | 4 条 |

具体断言（`tests/pr6-regressions.test.mjs`，8 条）：

- **finding 1**：用合成哨兵（`SENTINEL_DO_NOT_LOG_9f3a`）塞进请求与响应，断言它不出现在
  `buildEvidenceEntry()` 产出的事件里；事件里不许有 `content`/`text`/`prompt`/`snippet`/
  `authorization`/`cookie` 六个字段名。
- **finding 2**：断言 `rewriteChatBody()` 的返回值里没有 `buffer`/`reader`/`truncated`/
  `sawFinish`/`capBytes` 任何字段（那是响应侧缓冲的标志）；另外**直接扫源码**，
  断言不存在 `if (sawFinish) continue` 这个模式。
- **finding 3**：`tool_choice: "none"` / 指名某工具 / `"auto"` / 完全不传 —— 四种都必须原样透传，
  一条都不许变成 `"required"`。

### 顺便确认一处「看起来像但不是」的地方

`src/origin.mjs:49` 有个 `slice(0, 160)`，乍看像 finding 1。读了上下文：那是对**错误文本里的 URL**
做脱敏（先抹 userinfo 再截断），不是记录 assistant 正文。已确认与 #7 无关，没有动它。

### 变更

- `tests/pr6-regressions.test.mjs`（新增，8 条）：三条 finding 的回归锁。
- 测试：874 条全绿（+8）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.27

### 复核了整个结论的承重点：`n=22` 下成立，且触发面精确到一句话

我的全部结论都压在一个判断上：**「不要求先叙述 → 早停率 0%」**。
这个数字此前只在小样本里看过，按坑 45 的规矩不能算数。这轮用 n=22 复核，四组对照：

| system 形态 | `gpt-6-1-sol` | `gpt-6-2-astra` |
|---|---|---|
| **要求先叙述再动手** | **50%**（11/22） | **50%**（11/22） |
| 中性（只说「有工具可用」） | 0%（0/22） | 0%（0/22） |
| 要求直接调用 | 0%（0/22） | 0%（0/22） |
| 完全没有 system | 0%（0/22） | 0%（0/22） |

**结论不但成立，而且更锐利了**：触发面精确到那一句话。
不是「有 tools 就会」（中性 system 是 0%），也不是「没有 system 就好」
（没有 system 也是 0%，但要求直接调用同样 0%）。

一个附带推论：**这解释了为什么大多数正常用法遇不到** —— 只要提示词里没写
「先说明你要做什么，然后调用」，就不会触发。之前我给的比例区间（40~80%）反而含糊了。

### 变更

- `scripts/probe-stop-levers.mjs`：新增 **`narrateOff`**（中性 system）与 **`noSystem`**（完全没有 system）
  两档证伪对照。它们的意义是：如果早停不是那句话造成的，这两档也该有早停 —— 实测都是 0%。
- `tests/probe-stop-levers.test.mjs` +3 条（17 条）：`narrateOff` 的 system 不许含任何「先叙述」措辞、
  `noSystem` 必须只剩 user 消息、两档都不得改动 `tools`（否则不可归因）。
- `README.md`：把含糊的「40~80% 掉到 0%」换成上面这张四组对照表，并补一句推论。
- 测试：866 条全绿（+3）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.26

### 修正一个被我测反了的结论：真实多轮场景下早停更严重，不是更少

上一轮冒烟时我顺手加了个多轮测量，测出「多轮工具循环下早停 **0 次**、6/6 全部走完」，
还写进 issue 里了。**那个结果是假的** —— 判据写错了：

旧判据拿正则猜「正文像不像计划」，不像计划的输出直接算「完成」。
于是「确认已列出文件」这种**同样是早停**的收尾被当成成功了。
换成硬判据（`toolFrames==0 且 finish=stop`，不管正文写什么）重测同一批任务：

| 模型 | 总轮数 | 首轮早停 | 循环中早停 | 早停率 | 走完任务 |
|---|---|---|---|---|---|
| `gpt-6-1-sol` | 8~12 | 2~5 | 3 | **63~67%** | **0/5 ~ 0/8** |
| `gpt-6-2-astra` | 9~11 | 2~6 | 2~4 | **56~83%** | **0/5 ~ 0/8** |

**结论从「几乎遇不到」翻成「几乎从不自己走完」。** 这是坑 45 的第三种形态：
前两种是「参数没发出去」和「样本量不足」，这一种是**判据本身写错** —— 比前两种更危险，
因为它不报错、测试也能过，只是结论反方向。

### 顺带排除一组「措辞药方」

既然多轮下早停少（当时的错结论），我怀疑是那段 system 里某句起效了，于是逐句 A/B（n=14）：

| 变体 | `gpt-6-1-sol` | `gpt-6-2-astra` |
|---|---|---|
| 基线（先叙述） | 14% | 43% |
| + 任务完成前不要停 | 64% | 50% |
| + 拿到结果后继续 | 57% | 21% |
| + 两句都加 | 43% | 64% |

**没有一句能压住**，全在噪声里随机。所以「加一句话就好了」这条路也堵死 ——
和之前证否的「重试」「`tool_choice=required`」一样，都属于「看着能修」。

### 变更

- `scripts/probe-multiturn-stop.mjs`（新增）：多轮工具循环下的早停测量。
  导出 `isEarlyStop` / `makeTurnTally` / `shouldBreakTask`，用**硬判据**；
  支持 `--tasks N` / `--models a,b`。头部注释写清「判据不许用正则猜」及其事故。
- `tests/probe-multiturn-stop.test.mjs`（新增，12 条）：锁死判据 —— 正文是「完成报告」也照样算早停、
  `finish=length` 不算早停、多工具按 index 分开、跨块拼帧、`shouldBreakTask` 三种分支。
- `README.md`：补多轮实测表和「判据不许用正则猜」的警告。
- 测试：863 条全绿（+12）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.25

### 装机后整体冒烟测试：14/14 全过，顺带发现一个可用性缺口

连续发了 10 个版本却一直没做「装上去之后整体还能不能用」的验证，这轮补上了。

| 项 | 结果 |
|---|---|
| 非流式对话 | `收到`，`finish=stop` |
| 流式对话 | TTFB 800ms（deepseek-v4.1-flash），帧完整、`[DONE]` 有 |
| 工具调用 | 3 帧、`finish=tool_calls`、参数 `{"path":"a.txt"}`、778ms |
| 模型列表 | 14 models、`image-bool=true`、103ms |
| 配额 | 余额 18781.58 积分、used 21.09%、体验版 |
| 真实签到 | `claimed credit=500 streak=3` |
| 真实任务 | 6 个任务 accepted（带 riskContext） |
| `live-acceptance.mjs` | **14/14 PASS** |

### 发现的缺口：推理模型 `max_tokens` 给小了 → 空正文

实测（真实网关）：

| 模型 | max_tokens | 结果 |
|---|---|---|
| `deepseek-v41-flash` | 60 | 推理 176 字、**正文 `""`**、`finish=length` |
| `deepseek-v41-flash` | 400 | 正文 `1
2
3
4
5`、`finish=stop` |
| `model-text` | 100 | 推理 312 字、**正文 `""`**、`finish=length` |

根因是上游把 `reasoning_content` **计入 `max_tokens`**。这**不是插件的 bug**，
但插件有个选择要做：要不要帮她抬到 512？

**答案是不要**，因为那有代价：① 调用方可能就要极短回复（分类/打标签），抬高会让输出超出预期；
② 按输出计费的上游，抬高 = 用户账单变大。这是「换来换去」的改动，不能静默做。

所以处理方式是**文档化 + 锁死现状**：

- `README.md` 的已知限制里写清现象、实测数字、为什么插件不抬高、建议 ≥ 512；
- `tests/core-chat.test.mjs` 新增一条：「绝不静默抬高调用方的小值」，覆盖 1 / 10 / 50 / 60 / 100 / 511 六档，
  并在注释里写明抬高会有代价 —— 防的是以后有人顺手「优化」掉这个行为。

### 顺带确认了两件不是 bug 的事

- `/v1/models` 里看不到 `dumate/*`：因为 magpie 的 `pickedModels.dsh` 只选了 11 个模型，
  dumate 不在白名单里。**这是用户自己的模型选择，不是插件问题** —— 插件正常交付 14 个模型
  （`magpie plugin list` 可见），直接调用 `dumate/gpt-6-1-sol` 也成功。不去动这个配置。
- 两个账号的配额都正常（`mycf0632` / `nice可可的`，积分窗口 + 邀请码窗口）。

- 测试：851 条全绿（+1）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.24

### 补上 0.1.17 的验收缺口：`evidence_log` 真实端到端从未验证过

0.1.17 交付「诊断日志（帧骨架）」时，我只用 **mock upstream** 测了 `tapSkeleton`。
那测的是「函数对不对」，测不出「真实 token + 真实网关 + 真实 SSE 下能不能记到」。
这一轮补上了真实验收 —— 并顺手排除了一个必须排除的可能。

### 真实上游实测（真实凭据，非 mock）

| 开关 | 成功请求 | 早停 | 日志条数 |
|---|---|---|---|
| OFF | 8 | 4（50%） | **0** |
| ON | 8 | 5（63%） | **8** |

- **关掉时零写入** —— 「零代价」的前提，之前没验过。
- **打开后如期记录**，`suspicious=5/8` 精确对上那 5 次早停。
- **不影响模型行为**：早停率 50% → 63%，在噪声范围内（阈值 25 个百分点）。
  这是必须排除的荒谬可能 —— 如果记日志会改变行为，那日志本身就是干扰源。
- 隐私自查：日志里不含正文、工具参数、凭据（`content`/`text`/`prompt`/`authorization`/`cookie` 全部为假）。

### 新增 `scripts/verify-evidence-log.mjs`

```bash
node scripts/verify-evidence-log.mjs              # 每档 6 次
node scripts/verify-evidence-log.mjs --rounds 16
node scripts/verify-evidence-log.mjs --airplane   # 干跑：不读凭据、不发请求
```

两条硬验收写在 `judge()` 里：**关掉必须零写入**、**打开必须能记到且不得让早停率漂移超阈值**。

### 测试 `tests/verify-evidence-log.test.mjs`（18 条）

验收工具自己的判据必须被测死 —— 否则它可能对着一个坏掉的开关报「通过」
（这正是 0.1.20 那次的教训：判据本身没被验证）。

- 测试：850 条全绿（+18）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.23

### 最后一个技术假设也排除了：工具集规模

上一轮还悬着一条「工具数量过多」（当时 n=5，看到只留 1 个反而 100% 早停，样本不足）。
这一轮每格 n=14：

| 工具集 | `gpt-6-1-sol` | `gpt-6-2-astra` |
|---|---|---|
| 21 个（完整 Codex） | 64% | 57% |
| 5 个（常用子集） | 50% | 36% |
| 2 个（读写） | 43% | 71% |
| 1 个（只读） | 50% | 43% |

**36~71% 随机波动，与工具数无单调关系。** 上一轮那个「1 个工具 100%」是 n=5 的噪声 ——
又一次印证坑 45（n<20 只写观察不写结论）。

至此技术侧变量基本清空：能想到的请求侧变量都不改变这个行为，唯一有效的是
**system 措辞**（要求先叙述 → 40~80%；要求直接调工具 → 0%）。

### README 新增「上游模型行为：只说不做」章节

这是本轮真正的交付：既然插件层修不了，正确做法是**把限制写清楚、把决定权交给用户**，
而不是塞一个会误伤正常答案的重试逻辑。章节内容包括：

- 现象与触发条件（system 要求「先说再做」）；
- **完整排除表**（max_tokens / reasoning_effort / 流式 / 上下文压力 / 多模态 / 工具数 / 重试自愈，
  7 项逐一附实测数字）；
- **为什么不加重试**（3 次重试 = 最多 4 倍延迟 + 正常答案会被 `tool_choice: required` 换掉）；
- 两个 opt-in 诊断手段（`evidence_log` 开关 + `probe-narration-stop.mjs --shape d`）；
- 用户能做什么（改提示词；或用其它模型）。

### 变更

- `scripts/probe-stop-levers.mjs`：新增 `two`（读写 2 个）与 `five`（常用 5 个）档，
  结尾提示补上「工具集规模不是因素」。
- `tests/probe-stop-levers.test.mjs` +3 条（14 条）：`one`/`two`/`five` 的工具数断言、
  `two` 只含读写、`five` 必须是 21 个的子集且无重名。
- `README.md`：新增「上游模型行为：只说不做」章节（约 50 行，含排除表）。
- 测试：832 条全绿（+3）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.22

### 排除了两条大方向（都是决定「修不修、怎么修」的前置判断）

**① 早停不是流式路径特有的** —— 之前一直假设它是流式处理的问题。实测（每格 n=12）：

| 模式 | `gpt-6-1-sol` | `gpt-6-2-astra` |
|---|---|---|
| 非流式 `stream:false` | **67%** 早停 | **58%** 早停 |
| 流式 `stream:true` | 42% | 83% |

非流式也有 58~67%。**传输层可以彻底排除** —— 不是 SSE 拼接、不是丢帧、不是 fold 逻辑。
根因在模型对「先叙述」这条指令的语义响应上。

**② 同一条请求重复发送不会自愈** —— 这直接否掉了「重试几次就好了」的直觉：

```text
gpt-6-1-sol    早 工 工 工 早 早   早停 3/6  → 无自愈迹象
gpt-6-2-astra  工 工 工 早 早 工   早停 2/6  → 末次成功但前 3 次都成，属随机
```

早停是**独立随机事件**，不是「前一次失败会让后一次更容易成功」。所以任何重试策略
（PR #6 那类）本质是在赌概率：**3 次重试能把 50% 的单次失败率降到 12.5%，但代价是
每条请求最多 4 倍延迟**，且正常答案也会被卷进去。

**③ `reasoning_effort` 不解释根因** —— 对方真实样本是 `effort=high`，我测了：

| effort | `gpt-6-1-sol` | `gpt-6-2-astra` |
|---|---|---|
| 不发送 | 70% | 70% |
| low | 60% | 50% |
| high | 60% | **30%** |

即便 `high` 仍有 30~60% 早停。且全程 `reasoning_content` 恒为 0 字 —— 与「推理预算」无关。

### 变更

- `scripts/probe-stop-levers.mjs`：新增 **`effortHigh`** 与 **`nonStream`** 两档；
  `callOnce` 支持 `effort` 与 `spec.nonStream`（非流式直接解析 JSON，用同一套判据）。
  结尾提示改成 2026-12-03 的校正版（`tool_choice` 上游是认的、required 不可靠、
  非流式同样早停、重复发送不自愈、n<20 只写观察）。
- `tests/probe-stop-levers.test.mjs` +3 条（11 条）：新增两档的单一变量断言，
  以及一条**结构化防护**——遍历全部档位，断言每档「只动一个变量（请求字段或 messages 二选一）」，
  防的是坑 45 里「参数没发出去/改了多个变量」那类不可归因的对比。
- 测试：829 条全绿（+3）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.21

### 更正 0.1.20 里一条错误的结论（重要）

我在 0.1.20 的 issue 评论里写过「`tool_choice: "required"` 也挡不住早停，所以 PR #6 的核心机制
从根上无效」。**那个结论是错的**，原因是我自己的 bug：

`scripts/probe-stop-levers.mjs` 的杠杆表里写的是 `tool_choice: "required"`，
而请求构造处读的是 `spec.toolChoice` —— **字段名不匹配，那一档实际发出去的是 `auto`**。
所以「required 也无效」测的其实是 `auto`。这个 bug 被新写的单测
（`tests/probe-stop-levers.test.mjs` 的「tc 档唯一差异是 tool_choice」）当场抓出来。

修好字段名后重测，结论反过来了：

| 请求形态 | `auto` 有工具 / 早停 | `required` 有工具 / 早停 |
|---|---|---|
| 非流式（可直接看返回体） | 0 工具 / stop | **1 工具 / `tool_calls`** |
| 流式 · `gpt-6-1-sol`（n=20） | 6 / 14 | **10 / 10** |
| 流式 · `gpt-6-2-astra`（n=20） | **14 / 6** | 11 / 9 |

即：**`tool_choice` 上游是认的**（非流式铁证；`none` 也能正确阻止调用）。
但它在流式下**不是可靠修复**：对小样本（n=6/8）呈现噪声级差异，
n=20 才看出方向 —— sol 有帮助（6→10），astra 反而变差（14→11）。

**教训（已写进 AGENTS.md 坑 45）**：样本量不足时不要下方向性结论。
n=6 时我测到 required 33%/50%、base 38%/75%，据此写「无差异」；
n=20 时同样的对比给出了相反的排序。

### 变更

- `scripts/probe-stop-levers.mjs`（新增）：把「什么杠杆能修」做成可重跑脚本。
  六档单变量（基线 / `temperature=0` / 尾部催办 / 把「必须叙述」降为「可以」/
  `tool_choice=required`（诊断）/ tools 只留 1 个），全部请求侧、不读 SSE。
  每档的注释里写明「它只改一个变量」，并有测试锁住这条。
- `tests/probe-stop-levers.test.mjs`（新增，8 条）：锁住每个杠杆**只改一个变量**
  （`tc` 档的 messages/tools/temperature 必须与 `base` 逐字相同），
  `isEarlyStop` 判定，以及 `NARRATE_SYSTEM` 必须是触发面措辞。
- 测试：826 条全绿（+8）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.20

### 复现了（对方给的触发条件是对的）

issue #5 的报者在 2026-12-02T18:35 指出：我 B/C 形态的 system prompt 写的是
`Emit tool calls when action is needed, otherwise emit a final answer.` —— 那恰好是
**抑制旁白**的措辞，而他们本地唯一稳定的触发信号是**相反的**：「先写一句进度再动手」。

照此加了两种形态，**当场复现**：

| 形态 | 请求数 | 早停 | 早停率 |
|---|---|---|---|
| B·Codex（抑制旁白） | 8 | 0 | 0% |
| C·压力（抑制旁白） | 8 | 0 | 0% |
| **D·先叙述再动手**（无图） | 16 | **7** | 43% |
| **E·D + 小图** | 20 | **9** | 45% |

早停样本的形态与 issue 描述一致：

```text
finish=stop 工具调用=0 正文=30~86字 推理=0字
"I will read a.txt and b.txt together."
"I'll check Git status for uncommitted changes."
"I'll find all `.mjs` files under `src/` and count them."
```

**注意：图片不是必要条件**（D 无图也 43%），所以问题不在多模态通道。

### 根因：不是预算，是模型行为

用同一形态扫 `max_tokens`（每档 6 次）：

| max_tokens | 早停 | 平均输出 tokens |
|---|---|---|
| 600 | 1/6 | 74 |
| 1500 | 5/6 | 66 |
| 8000 | 3/6 | 69 |
| 32000 | 5/6 | 66 |

**提高预算完全不减少早停**，平均输出恒为约 70 tokens、`reasoning_content` 恒为 0 字。
所以「reasoning 吃满缓冲」这个假说**被实测否掉** —— 模型是主动把旁白当成了最终答复。

### 对方提的修复方向实测无效（这条最重要）

他们打算做「在 system 末尾追加『有工具就直接调用、不要以叙述收尾』」的 stream-safe 补丁。
我用同样的请求实测（每格 8 次）：

| 模型 | 原样（先叙述） | +抑制收尾句 |
|---|---|---|
| `gpt-6-1-sol` | 50% 早停 | **50% 早停** |
| `gpt-6-2-astra` | 38% 早停 | **50% 早停** |

**加了那句话，早停率没降，astra 反而上升。** 这个方向不值得再花一轮写代码 ——
已经在 issue 里告诉他们，避免白做。

### 变更

- `scripts/probe-narration-stop.mjs`：新增 **D（先叙述再动手）** 与 **E（D + 1×1 PNG）** 形态；
  默认 `--shape` 变成 `a,b,c,d,e`。D/E 的 system 措辞与对方实测一致，并在注释里写明
  「B/C 为什么绕开了触发面」。
- `tests/probe-narration-stop.test.mjs` +3 条：D 必须含「先叙述」措辞且**不许**含抑制旁白的措辞、
  D 的历史 assistant 消息必须带正文旁白、E 的 user 必须是多模态 part 数组且
  **与 D 的唯一差异是那张图**。
- 测试：818 条全绿（+3）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.19

- **新增 `scripts/probe-narration-stop.mjs`（把「复现不出来」变成可重跑的证据）**。
  issue #5 里我一直在口头上说「复现不出来」—— 那不算证据。这个脚本把探测过程固化下来，
  任何人（包括报者）都能重跑：

  ```bash
  node scripts/probe-narration-stop.mjs                # 三种形态各跑一遍
  node scripts/probe-narration-stop.mjs --shape c --rounds 5
  node scripts/probe-narration-stop.mjs --models dumate/gpt-6-1-sol
  ```

  三种形态按「离真实 agent 客户端有多远」排列：
  - **A·轻量**：3 个自制工具 + 一句话提示（最省时间，也最不像真实场景）；
  - **B·Codex**：21 个工具（含嵌套 `array`/`object`/`enum`、`mcp__` 命名前缀）、
    长 system prompt、带 tool 结果的多轮历史；
  - **C·压力**：B + 10~30 轮 tool 循环 + 每轮 8KB tool 结果（上下文压力最大）。

  判据明确：`finish` 是 `stop`/缺失 **且没有任何 tool_call** → 命中。`length` / `content_filter`
  / 请求失败都不算（那是别的失败形态）。退出码只表示「有没有成功发出请求」，
  不代表复现成功 —— 复现数在输出里。

- **实测（本轮新增 49 次真实请求，累计 81 次）**：

  | 形态 | gpt-6-1-sol | gpt-6-2-astra | 早停 |
  |---|---|---|---|
  | B·Codex（21 工具 + 多轮） | 8/8 有 tool_calls | 8/8 有 tool_calls | **0** |
  | C·压力（10–30 轮 / 8KB 结果） | 8/8 有 tool_calls | 8/8 有 tool_calls | **0** |

  两个模型的 `reasoning_content` 全程 **0 字**、正文 0 字、首帧即 tool_call ——
  「reasoning 吃满预算导致只说不做」这个假设在这里完全不成立。

- 测试 `tests/probe-narration-stop.test.mjs`（10 条）：判定语义（有工具不算早停、
  `length` 不算、请求失败不算）+ 三种形态的请求体形状（工具数、required 必须在 properties 里、
  tool_call_id 必须配对、schema 合法性）。**不联网**，纯形状与语义。
- 测试：815 条全绿（+10）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.18

- **`scripts/collect-stop-evidence.mjs` 现在也会读插件自己的骨架日志**（闭环上一版的缺口）。
  0.1.17 让插件能记帧骨架了，但采集脚本仍只认 magpie 的 `request-archive` ——
  而对方机器**根本没开归档**，所以脚本依然空手而归。现在它**优先**读
  `~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl`，读不到才退回归档。

  - 新增 `pluginLogPath()`（导出，便于测试与派生仓库覆盖）。
  - 「两条来源都没有」时的提示改成**分两条路说清**各自怎么开：
    ① 打开插件选项「诊断日志（帧骨架）」；② 让宿主开请求归档。
    这比原来只说「没有找到归档目录」有用 —— 原来那句话让人以为只有一条路。
  - 退出码语义明确：有来源且跑完 → 0（含「0 条可疑」，那本身是有用信息）；两条都没有 → 1。
- 测试：`tests/collect-stop-evidence.test.mjs` +3 条（13 条）——
  日志路径必须落在 `~/.cache/magpie`（规矩 ①）、坏行跳过只挑 `suspicious:true`、
  日志记录本身不含正文/工具名。
- 测试：805 条全绿（+3）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.17

- **新增 opt-in「帧骨架」诊断日志**（issue #5 的取证开关，默认关）。
  对方机器没开 magpie 的请求归档，`collect-stop-evidence.mjs` 拿不到任何输入 ——
  所以把采集点挪到**失败发生的那一刻**：插件自己在响应侧记一份帧骨架。

  - 开关：`magpie` 选项「诊断日志（帧骨架）」，`key: evidence_log`，**default: false**。
  - 关着的时候**完全不包流、不写文件** —— 一个函数调用都不发生，零代价。
  - 开着也只做**逐块透传**：先 `enqueue` 原始字节再旁路解析，**不缓冲整个响应、不 `getReader()` 读完回放**
    （坑 8 / 坑 43 的红线）。有测试断言「第一块在上游关闭前就吐给下游」。
  - 记录口径与 `scripts/collect-stop-evidence.mjs` 完全一致：帧数、`delta` 键名顺序、
    `finish_reason`、`tool_calls` 帧数、`usage` 键、`[DONE]` 位置、正文/推理的**字数**。
    **没有正文、没有提示词、没有工具名、没有工具参数值、没有凭证。**
  - 产物 `~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl`，最多 40 条 / 512 KB，
    超了按字节 + 条数双重裁剪（永不无限增长）；写不进去静默失败，不影响主流程。
- **新增 `src/stop-evidence-log.mjs`**（`tapSkeleton` / `appendEvidence` / `readEvidenceLog` / `buildEvidenceEntry`）
  与 **`tests/stop-evidence-log.test.mjs`（12 条）**：透传逐字节一致、跨块切分、
  TTFB 不退化、上游错误照常透传、正文/工具名/参数值不进日志、文件有界、写失败不抛。
- `tests/mount.test.mjs` 与 `tests/invite-dumate.test.mjs`：options 计数 7 → 8，
  并断言 `evidence_log` 默认必须是 `false`。
- 测试：802 条全绿（+13）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。
- **修一个端到端才暴露的叠加 bug**：`finalizeUpstream` 里「think 剥离」与「帧骨架日志」原本是
  两条互斥分支 —— 门控模型（`gpt-6-1-sol` / `gpt-6-2-astra`）走剥离分支就直接 `return`，
  日志永远不会生效。而这两个模型正好是 issue #5 的涉事模型。
  改成「先剥离、再在最外层套日志」，顺序也更有意义：**记的是客户端实际收到的那份骨架**，
  所以如果剥离把正文吃空了，日志里会直接体现（`content_chars` 很小 + `finish=stop`）。
  加了一条回归测试（`tests/stop-evidence-log.test.mjs` 第 13 条）锁住这个叠加。

## 0.1.16

- **新增 `scripts/collect-stop-evidence.mjs`（issue #5 的复现输入工具）**。
  issue #5 卡在「需要一个能复现的真实请求」上，而手抄请求体既费事又容易带出隐私。
  这个脚本把这件事变成一条命令：

  ```bash
  node scripts/collect-stop-evidence.mjs                # 自动找 ~/.config/magpie/request-archive
  node scripts/collect-stop-evidence.mjs <dir-or-file>  # 或指定归档
  ```

  它扫归档，找出「门控模型 + 带 `tools` + `finish=stop`/无收尾帧 + 0 工具调用」的请求，
  只导出**结构**：工具个数与 schema 顶层键名、各角色消息计数、`model`/`stream`/`max_tokens`/
  `reasoning_effort`/`tool_choice`、以及 SSE 帧骨架（`delta` 键名、顺序、`finish_reason`、
  `[DONE]` 位置、正文字数）。**正文、提示词、工具参数值、凭证、绝对路径一律不出。**

  隐私上多做了一步：**工具名默认只给形状**（长度 / 段数 / 字符类）不给字面值 ——
  MCP 工具名长成 `mcp__<server>__<tool>`，`<server>` 常是内网服务名，字面值等于拓扑泄露。
  真要带名字得显式 `--tool-names`。

- **测试 `tests/collect-stop-evidence.test.mjs`（10 条）**：除了判定语义，
  硬性锁住隐私边界 —— 断言产出里**不出现** system prompt、用户正文、工具结果、
  工具参数名、MCP 服务名；`--tool-names` 才带字面值。
- **本机实测（1826 个归档）**：命中 **0 条** —— 与我之前在 issue #5 里的结论一致
  （34 次非流式 + 15 次流式真实请求都没复现早停）。
- 该脚本进公开包白名单，派生仓库的用户也能用它报同类问题。
- 测试：789 条全绿（+10）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.15

- **AGENTS.md 坑表 +3 行（42–44）**，把 2026-12-02 这轮评审的结论写成可当场验证的判据
  （按本文件「七、维护规矩」第 1 条：新增一条「会静默出错」的结论就必须加一行）：
  - **42 · 本机全绿、CI 红一片**：区分两类错 —— 按目标平台传参的函数不许用宿主 `path.join`；
    只在 Windows 存在的读取端要把 `platform` 做成可注入；`vendor/*.node` 是 PE 二进制，
    对应测试加平台守卫并写明原因。判据：`node --test tests/cross-platform.test.mjs`。
  - **43 · 给流式响应加「保险」后 TTFB 崩掉 / 正常答案被换掉**：`fetch` 里读流再回放是红线，
    判响应内容只能用已有帧；不许改写调用方的 `tool_choice`。判据：必须有
    「正常短文字答案 → 上游只被调用 1 次」的测试。
  - **44 · PR 说「不记录 X」就直接信了**：凡自称「只记元数据 / 不记正文」，
    必须 grep 关键字段再下结论（实例：描述写「只记元数据」，代码里却有
    `snippet: content.slice(0, 160)`）。

## 0.1.14

- **补掉 CI 剩下的最后 1 项红**：`tests/browser-login.test.mjs` 的
  「findBrowser 只返回真实存在的候选」也在用宿主的 `join` 拼期望值 ——
  Linux 上得到 `C:\PF/Google/...`，与 `browserCandidates` 实际输出的
  `C:\PF\Google\...` 永不相等，于是 `findBrowser` 返回 `null`。
  改成 `win32.join`（与源码同一拼法）。
  - 这是 0.1.13 修完 5 项后 GitHub 上仍剩的 1 项（fail 1），一并清掉。


- **修复公开仓 CI 在 `ubuntu-latest` 上的 5 项红**（`check` / `release` 两个 workflow）。
  issue #5 的报者指出的失败项属实，我复核了根因：**不是「Windows 专属测试该跳过」，而是三处真 bug**。

  1. **`src/browser-login.mjs`：按目标平台传参时用了宿主的 `path.join`。**
     `browserCandidates({platform:"win32"})` 在 Linux 上会拼出
     `C:\Program Files/Google/Chrome/Application/chrome.exe`（正反斜杠混用），
     于是 `exists()` 全假、`findBrowser` 返回 `null`，`browser-default.test.mjs` 两条挂
     （`Cannot read properties of null (reading 'path')`）。
     改成 `win32.join` / `posix.join` —— **按目标平台拼，不看宿主**。这是真 bug：
     任何跨平台调用方（包括测试、以及将来在 mac/linux 上做 CI 的派生仓库）都会踩。
  2. **`src/register.mjs`：`readSerialNumber` 的 `process.platform` 不可注入。**
     该函数读的两个端点（`Win32_BIOS` / `Win32_LogicalDisk`）只存在于 Windows，
     测试在 Linux 上跑就永远拿到空串。加 `platform` 参数（默认仍是 `process.platform`），
     测试显式传 `"win32"` —— 这样这条回退链在任何 runner 上都能被验证。
  3. **`tests/core-device.test.mjs` 两条 addon 测试漏了平台守卫。**
     `vendor/device_info.node` 是 PE32+ 的 Windows `.node`，Linux 上 dlopen 报
     `invalid ELF header`。这条路径**本来就只有 Windows 宿主才有**，
     加 `{ skip: !IS_WINDOWS && "仅 Windows：…" }` 并写明原因（不是「把红项藏起来」）。
- **新增 `tests/cross-platform.test.mjs`（6 条）**：把上面第 1 条钉死 ——
  `browserCandidates` / `findBrowser` 在 `platform:"win32"|"darwin"|"linux"` 下
  必须给出对应平台的路径形态（不混斜杠、带盘符、`/Applications/`、`$HOME/` 开头）。
  这 6 条在**任意宿主**上都能跑，正是为了拦住「在本机绿、在 CI 红」这类问题。
- 测试：779 条全绿（+6）；`check` 45·0·0；`check-docs` 4·0·0；`privacy-scan` PASS。

## 0.1.12

- **补契约锁（issue #5 排查产物）**：`tests/think-scrub.test.mjs` 新增 2 条，
  锁住「think 剥离不得触碰非正文帧」——`tool_calls` 分片、`finish_reason`、`usage`、
  `[DONE]` 必须**逐字节原样**，以及「整段被 `<think>` 包住时正文变空但 `finish_reason` 保留」。
  - 起因：有人怀疑「早停（`finish=stop` + 0 tool_calls）」是本插件 0.1.7 的 think 剥离误伤造成的。
    实测不是（见下），但这条契约此前没有测试锁 —— 补上，防止以后有人改 scrubber 时踩坏。
- **排查结论（issue #5，如实记录）**：
  - 用 `stream:true`（issue 明确说的形态，我此前探测误用了 `stream:false`）复测：
    `gpt-6-1-sol` 9 次 / `gpt-6-2-astra` 6 次多步任务提示，**0 次** narration-only stop。
  - 插件吐出的 SSE 实测：`tool_calls` / `finish_reason:"tool_calls"` / `usage` / `[DONE]` 全部完整，
    剥离只改 `delta.content`。
  - 所以该早停**不是本插件引入的**；PR #6 的修复方向（读流 + 长度启发式 + `tool_choice:"required"`）
    会误伤正常答案，已关闭（详见 PR #6 与 issue #5 评论）。

## 0.1.11

- **修 `npm test` 的计数失真**：`node --test`（无参数）会把工作树里所有 `*.test.mjs` 都收进来，
  包括 `_public/` 下两份生成副本 —— 于是「2255 条全绿」里其实有 1487 条是同一批测试跑了两遍。
  改成 `node --test "tests/**/*.test.mjs"`，只跑仓库自己的测试：**真实是 771 条**。
  - 这个数字曾经写进 CHANGELOG 与 MAINTENANCE，已一并改正。
  - CI（`npm test`）此前也是被虚增的，现在报的是真实计数。

- **评审并关闭 PR #6（narration-only stop 重试）**，未采纳。实测理由（详见 PR 与 issue #5 的评论）：
  - `looksLikeNarration()` 的 `t.length <= 600 → true` 兜底把 **7 条正常答案里的 6 条**判成早停，
    包括真实上游的原样输出；
  - 误判后 `tool_choice` 被改成 `required`，真实上游实测**正常文字答案被换成多余的工具调用**
    （TTFB 2723ms → 11253ms，正文 26415B → 2718B，`stop` → `tool_calls`）；
  - `peekResponse` 在 `fetch` 里读流，违反本仓坑 8；连**正常 `tool_calls` 响应**的 TTFB 都从 14ms 涨到 564ms；
  - 我用真实上游跑了 34 次多步 / 工具循环请求，**0 次**复现该早停。
  - issue #5 保留，并在评论里给了可接受的重做方向（不读流 / 不发明言启发式 / 不改 `tool_choice` /
    必须有「正常答案上游只被调用 1 次」的测试 / 默认关闭走 `magpie.option`）。

## 0.1.10

- **采纳 PR #4：`store.writeJson` 的 rename 瞬时失败退避重试**（Windows 并发丢写）。
  `renameSync(tmp, file)` 在两个宿主进程同时替换同一目标时会报 `EPERM`（`MoveFileEx` 语义），
  原实现不重试，这次写入被静默丢弃（返回 `false`，调用方按契约不处理）。
  - `src/store.mjs`：rename 遇 `EPERM` / `EACCES` / `EBUSY` 按 `[0,1,2,4,8,16]ms` 退避重试
    （带 ±50% 抖动，避免两个撞上的进程步调一致）；重试耗尽才返回 `false`；
    `ENOENT` 等非瞬时错误不重试。`writeJson` 增加可选第三参 `{ rename, sleep }`，仅供测试注入。
  - `src/device.mjs`：`persistDeviceId` 删掉手抄的「临时文件 + rename」，改走 `writeJson`
    —— 那份没有重试，两个进程同时写会静默丢掉设备 ID。
  - `tests/store.test.mjs`：并发用例在 Windows 下的下限从 `> 0` 提到 `≥ 24/30`；
    新增 3 条确定性用例（瞬时错误重试后成功 / 重试耗尽保留旧文件 / 非瞬时错误不重试）。
- **维护者复测（与 PR 描述同口径）**：

  | 场景 | 修复前 | 修复后 |
  |---|---|---|
  | 8 线程 × 30 次，合计成功（/240） | 206–211 | **240 / 240**（3 轮全满） |
  | 4 进程 × 200 次，单进程成功（/200） | 175–188 | **200 / 200**（4 进程全满） |
  | 残留 `.tmp` | 0 | 0 |

- 对抗补测（维护者加做，未进测试套）：rename 抛**无 `code`** 的错误、`sleep` 本身抛错、
  6 次全失败、第一次就成功（不得引入等待）、`EISDIR` 非瞬时错误 —— 全部符合契约：
  只在真撞上时等待、失败保留旧值、临时文件必清理。

## 0.1.9

- **修复 issue #3：历史里一条超长 `tool_use` 名把整轮 `/compact` 打死**
  （上游 400 `Invalid 'input[118].name': string too long ... length 128 vs 200`，`code=string_above_max_length`）。
  0.1.8 只钳了 `messages[].name`，漏了工具调用名所在的位置。
  - 新增 `src/name-clamp.mjs`（`clampName` / `clampBodyNames`），覆盖**所有** name 位置：
    `messages[].name`、历史 `tool_calls[].function.name`、`content[]` 里的 `tool_use` / `tool_result` 名、
    以及 Responses 形态 `input[]` 的 `name`。
  - 截断到 128 并**附加 8 位内容哈希后缀**（`前 119 字符 + _ + 8 hex`）—— 两个不同的长名不会截成同一个，
    避免工具名撞车；已 ≤128 的值原样返回（保持零拷贝）。
  - **映射不受影响**：tool_result 与 tool_use 靠 `tool_call_id` / `tool_use_id` 关联，不靠 name，id 一律原样。
  - **故意不改** `tools[].function.name` 与 `tool_choice`：那是声明给上游的工具目录，
    改名会让模型按新名调用、客户端按原名匹配 → 工具全废。有代价 ⇒ 不做，并写进代码注释。
  - 顺带去掉 name 里的零宽/控制字符（否则「看起来 128 实际更长」）。
- 测试：+10 条（`tests/name-clamp.test.mjs`），并把 0.1.8 那条「工具名绝不截」的断言改成符合新口径。

## 0.1.8

- **修复上游 400 `Invalid 'input[N].name': string too long. Expected a string with maximum length 128, but got a string with length 200`**
  （`code=string_above_max_length`）。客户端（DSH / opencode 系）把会话标题之类的东西塞进
  `messages[].name`，长度可达 200；上游硬限 128，超了整条请求 400，用户侧表现为「对话直接报错」。
  - `rewriteChatBody` 新增第 ②b 步：`messages[].name` 超过 128 字符按 128 截断（`name` 只是说话人标签，
    截断不改变语义），命中才改写、否则保持零拷贝。
  - **只动消息级 `name`**，绝不碰 `tool_calls[].function.name` 与 `tools[].function.name` —— 那是路由键，
    截断会导致工具调用对不上。
- 测试：+3 条（钳制生效 / 工具名不动 / 不超长时零改写）。

## 0.1.7

- **修复 issue #1 / 合并 PR #2**：`gpt-6-1-sol` / `gpt-6-2-astra` 把 `<think>…</think>` 推理写进
  `choices[].delta.content`，客户端当成正文落盘并逐轮累积。
  - 新增 `src/think-scrub.mjs`，在 `createChatFetch` 的 `finalizeUpstream` 包流，**只对这两个模型**；
    其它模型保持 Response 原对象、流零消费（坑 8 的直通契约不变）。
  - 出处：@pawamamama 的 PR #2（提交 64958fa + 7db6442），已 rebase 进本地并补强。
- **在 PR 基础上补了 5 处它没覆盖的路径**（独立对抗测试发现）：
  1. 标签大小写（`<THINK>`）、带空格/属性（`<think >`、`</think class=…>`）原来漏剥；
  2. 推理段内再出现 `<think>` 会提前收尾，现改为吞掉；
  3. `model` 带供应商前缀（`dumate/gpt-6-1-sol`）时门控不生效，现剥前缀再比；
  4. **非流式 JSON 响应**（magpie 有时用 `stream:false` 取上游，正文在 `message.content`）原来完全没处理，
     现同样清洗；非门控模型仍原对象直通。
- 测试：`think-scrub` 21 条（PR 的 16 条 + 加固 5 条）、`core-models` +2 条；`node --test` 771 全绿。

## 0.1.6

- **重标定 1017 模型（deepseek-v41-flash）费率**（2026-12-02 受控实测，纠正 2026-11-13 的旧估值）：

  | 项 | 旧 | 新 |
  |---|---|---|
  | 未命中输入 | 0.611 | **0.5** 积分/1k |
  | 缓存命中输入 | 未单独计（按未命中算） | **0.01** 积分/1k（省 98%） |
  | 输出 | 2.0 | **2.0**（不变） |

  测定法：单次受控调用 + 前后 `quota_overview.usedPoints` 增量；8 组样本误差 ≤0.02 积分。
  四账号 12-01 全量回算 11399.5 vs 服务端实扣 11103.6，偏差 2.6%。
  同日 1025 请求缓存命中率 92.2%，**缓存贡献了 88% 的省钱效果**（无缓存要 95004 积分）。
- 同步修正 `docs/econ.md`、`src/context.mjs`、`src/tasks.mjs` 里写死的旧输入价。

## 0.1.5

- 浏览器登录**回跳改成 DuMate 网页产品 `www.dumate.cn`**：之前落 `console.bce.baidu.com/` 会进通用百度智能云控制台，
  新号还会弹「服务器内部错误」并卡在实名认证新手引导里，跟 DuMate 无关（用户 2026-12-01：「居然进了控制台？」）。
  cookie 在 login 那一跳已写入 `.bce.baidu.com`，回跳地址不影响抓取。
- 受控窗口**顶部显示状态横幅**：等待中→蓝、导入失败→红并写明原因、导入成功→绿并提示即将关闭。
  之前失败只留在日志里，用户在窗口里完全看不出为什么没导入。

## 0.1.4

- **真正修好「新号 5000 积分」**：之前只调 `membership/activate`，它对没走过官方客户端引导的号一律回
  `{"status":"none"}`，所以永远领不到。实测挖到官方入口是**活动接口**：
  `POST /api/dumate/activity/info {activityId:"plan_experience"}`（前端常量 `E="plan_experience"`）
  → 满足 `enabled && !userJoined && rewardPoints>0 && 在 startAt..endAt 窗口内` 时
  `POST /api/dumate/activity/join {activityId:"plan_experience"}` → 发 `plan_experience` 5000 积分（7 天）。
  实测：`nice可可的` 从 3680 → **8680**（`plan_experience:5000`），三号全部确认 granted。
- 原 guide + activate 链保留为**回退**（活动接口不可用时才跑）。
- `none` / 网络失败 / join 失败都改成**有界软重试**（每天或每小时一次，最多 7 次），不再一次失败就终身放弃。

## 0.1.3

- 浏览器登录的**回跳地址**从 `console.bce.baidu.com/dumate` 改成 `console.bce.baidu.com/`：
  前者在普通浏览器里会被控制台 SPA 判成 404（`Unexpected Application Error`），用户以为登录坏了。
  实测 console 根路径稳定可渲染，cookie 域相同，回跳后照样抓得到 bce-sessionid。
- 受控窗口加 `--disable-sync` 等开关：隔离 profile 里不再出现用户的书签/同步内容，
  避免「你用的是我日常浏览器？」的误解。

## 0.1.2

- **受控浏览器窗口只在「账号导入成功」后才关闭**（用户裁定）。之前抓到 Cookie 就立刻 kill 窗口，
  一旦导入失败（user/info 校验、邀请收尾、流水线出错）用户只能从头再登录一次。
  现在窗口保持打开直到导入成功；失败时窗口留着，可换号或重登再试，错误原因随超时提示带出。
- 新增 `waitForCapture` 状态机（可离线测试）：必需 Cookie 齐备才请求判定；失败重试（≥5s 间隔或 Cookie 变化即重试）。

## 0.1.1

- 去掉「任务代答（消耗积分）」开关：任务板上的 QUERY_INPUT 基本都是 `repeat_count=1` 的一次性任务，
  完成给 1000 积分或 +1 抽奖次数，而提问成本 ≤2 积分/条 —— 纯正收益，随「自动任务」常开即可。
- 抽奖日闸 3 → 10：真正额度由服务端 `remaining_draws` 决定，任务奖励会**增加**它，旧闸会把刚赚到的次数挡掉。
- 代答闸 3 → 10、任务截止 18s → 60s；任务按回报优先级排序（先做给积分/给抽奖次数的）。
- 带附件任务不再跳过：实测服务端不校验附件（不带文件 `task/complete` 同样成功）。
- 每账号独立虚拟设备指纹（`device_mode`），反风控隔离，不等于使用者本机。

## 0.1.0 — 2026-12-01

**首版：百度搭子 DuMate 核心协议层（从 magpie-plugin-scaffold 0.3.15 派生）**

- 认证：桌面客户端多 profile 只读导入（auth.json + .cookie-key，AES-256-GCM iv12+tag16+ct）、浏览器登录/注册合一（一次性 Chromium + CDP 抓全量 Cookie）、手动粘贴 Cookie；登录先打 user/info 校验（302 合并 Set-Cookie 重试）；refresh 仅 desktop 源重读且 uid/profileId 严格隔离
- Cookie 序列化逐字复刻官方 utils/cookie.js:148-167（域过滤 / 去首尾引号 / 特殊字符重加引号）；csrftoken = bce-user-info 值，缺失用 bceAccountId 自救
- 设备 ID：官方 vendor/device_info.node（5s 超时）→ 纯 JS HMAC-SHA256(key=MachineGuid, msg="qianfan") → 客户端 sts/device_id.json → 自持久化（0600 原子写）
- console API 外壳：抓包原样头集合、redirect:"manual" + 3xx→expired、信封 code 0/success 判定、10001/10006/Unauthorized/失效文案/HTML 登录页路由、429 可重试
- token：GET app/token/get，expired_at-5min，按 Cookie 指纹单飞缓存，网关 401 清缓存；备用 host www.dumate.cn 仅网络错误/5xx/2xx 非 JSON 切换
- 模型目录：live GET /gateway/apis/v1/models 为主（54 id 按已知聊天集过滤，内部模型显式排除），opencode.json 同 id 元数据补充（绝不导入 endpoint/apiKey/headers/plugins），内置 22 模型快照兜底；capabilities.input 五布尔显式；v41-flash reasoning+四档 variants
- 聊天 fetch：官方端点白名单、UA 分栈（chat=Go-http-client 复合串 / models=DumateApp / console=qianfan-desktop-app）、max_tokens 钳 32768、include_usage、纯工具轮 content:null、远程图片内联（≤10MiB/15s）、改体删 hop 头、网关 401 换新 token 重试一次、**流式直通不读流**
- 推理映射：仅 deepseek-v41-flash，none 显式关 / low→high / high/max 保留（支持 string/ArrayBuffer/TypedArray 体）
- 九钩装配：config 静态兜底（model-text + dm-auto-model/text.L0）、loader 四字段、usage/checkin 委托并行模块（deps 契约）、chat.headers 会话头、四选项 placement:"top" 使用点实时读
- 单账号每日流水线（src/routine.mjs，用户裁定）：新号福利→双端签到→任务资格过一遍→统一抽奖→再查资格补抽，都弄完才算签到完成（allDone 才给日界 until）；新号导入（finishLogin）自动跑一遍（isLogin 不受日界限），每日 checkin 委托同一条流水线；按 uid 单飞 + 北京日界去重（login/checkin 共享实例，未 allDone 不钉死可重试）；任务资格闸：completed_count<repeat_count 且类型可做才上报，额度未确认不猜、NotInWindow 跳过不计失败
- 设备注册降级为可选 best-effort（connector/CLI 渠道端点需已注册渠道码；核心 2api 无需注册，默认跳过）
- 官方依赖随包：vendor/device_info.node + vendor/banti/*.js + SHA256SUMS.txt（进 files 白名单）；图标取官方安装包 256px 原图，auth.icon 与 magpie.icon 两处一致
- 测试：tests/core-*.test.mjs + tests/mount.test.mjs 共 128 项全绿（离线 mock fetch；mount 用 module.register 钩子注入并行模块桩）；check-ua 退出 0

## 0.3.15 — 2026-11-20

**新增通用邀请来源选择运行时：`src/invite-policy.mjs`**

- 从 `magpie-croli` 与 `magpie-monkeycode` 的已验证交互回收 `createInvitePolicy()`：`inviteSource` 下拉支持最新账号、指定稳定 uid 与手动邀请码；账号目录、首选 uid、取码函数与存储均注入，不带入厂商常量
- `latest` / 指定 uid / `manual` 分别持久化：latest 不会退化成当前 uid，manual 不会丢失；关闭首选开关后强制 latest，无效 uid 才修回 latest
- `ask()` 按所选账号取码，`prepare()` 给 `authorize()` 同一快照、零出站；取码失败只回退同一 uid 的旧缓存或用户预留；`targetIdentity` 相同显式 skip 自邀
- 手动预留码与账号选择分文件保存；非法 token / Key 不落盘并阻止本次继续使用旧预留码；无账号时降级文本输入，不生成空 select
- 新增 `tests/invite-policy.test.mjs` 12 项；HOOKS 四之一新增 5b 接线示例，README/GUIDE/RECYCLING 补模块入口，AGENTS 坑表新增第 41 条
- `package.json`：`version` 0.3.14 → **0.3.15**

## 0.3.14 — 2026-11-17

**模板默认带上插件选项栏，并默认置顶（`auth.options` + `placement: "top"`）**

- `index.mjs`：`auth.options` 从注释示例改为**真正启用**的 `session-header` 开关，每条默认 `placement: "top"`；`chat.headers` 在使用点实时读这个开关（旧版 magpie 没有 `magpie.option` 时按 `default: true` 走，不会静默失效）
- `tests/mount.test.mjs`：锁「每条 `placement === "top"`」「key 合法且不重复 / label ≤60」「开关真的接到 `chat.headers`」「读不到 `magpie.option` 时按默认值走」
- `README.md`：数据字段表补 `auth.options` 一行
- 起因：0.3.13 只把契约写进 `HOOKS.md`，模板里仍是注释状态 —— 派生插件照抄出来不会有选项栏；而 `placement` 不写就落在模型列表下面，卡片一长用户滚不到

## 0.3.13 — 2026-11-09

**文档：把「provider 级开关 / 邀请源 / 签到按钮」三块通用能力写进模板**

- `HOOKS.md` 新增「四之一、provider 级开关（`auth.options`）与邀请源」：字段级契约（`key` 正则、`label` ≤60、`description` ≤300、最多 16 个、重复 key 只留第一个）、`placement` **只认字符串 `"top"`**（≥0.1.2985；旧版忽略并回退，插件不做版本判断）、`input.magpie.option()` 必须在使用点实时读（切换只重拉模型列表、不重跑工厂）、与陷阱 2 的联动（`prompts` 为空 ⇒ 宿主调 `authorize(undefined)`，手填入口不可达，必须有入口级用例）、邀请源优先级与「预留值永不自动覆盖 / 键必须是 uid / 老号 409 不重试 / `authorize()` 零出站 / 采集有界」、以及「按你的厂商替换」占位符清单
- `HOOKS.md` 新增「二之二、签到按钮与自动签到」：按钮由宿主画（实现 `auth.checkin` 即出现「立即签到」）、自动签到由宿主内置「预热与签到」调度（**不要**自己写定时器）、`outcome` 六个取值的界面语义、以及「今天已领也要报 `claimed`」的原因（时间戳只在 `claimed` 上盖）
- `AGENTS.md` 坑表新增第 39 条（开关没置顶 / 拨了不生效：`placement:"top"` + ≥0.1.2985 + 使用点实时读）与第 40 条（邀请挂错人：uid 键 / 首选没码不许换号 / `prompts` 必须非空 / `authorize()` 零出站 / 采集有界），每条都给了当场可跑的判据
- `GUIDE.md`：§1 补「必须替换的常量」清单指引（`check:template` 允许占位符、严格 `check.mjs` 会失败提醒）、§4 补「想让用户能开关某个能力 → `auth.options` + `placement: "top"`」、§「卡住了去哪查」加两条
- `package.json`：`version` 0.3.12 → **0.3.13**

## 0.3.12 — 2026-11-04

**修：`pre-push` 误拦 tag 推送（0.3.11 实装当天真卡过一次）**

- `scripts/hooks/pre-push`：这一批 ref 全是 `refs/tags/*` 时直接放行。tag 推送是发布动作，`release.mjs` 已经跑过 check / test / pack，钩子再跑一遍既重复、又会在 `npm test` 偶发波动时把 tag 钉死
- 现象：`node scripts/release.mjs --yes` 里 `tag v0.3.11 … 失败`，本地 tag 有、远端没有，而脚本只打印一句"Release 交给 release.yml"，看起来像已经发了
- 判据：`git ls-remote --tags <remote> | grep v<版本>` —— 远端没有这个 tag 就是没发；混合推送（分支 + tag）仍按分支规则跑门禁

## 0.3.11 — 2026-11-04

**本地钩子一条命令装好：提交前脱敏 + 推送前分级门禁**

- 新增 `scripts/install-hooks.mjs` 与 `scripts/hooks/`：`node scripts/install-hooks.mjs` 一次装两个钩子 —— `pre-commit` 跑 `privacy-scan --staged`（毫秒级），`pre-push` 跑快档 `check` + `privacy-scan`（实测 0~1 秒）
- `pre-push` **按合入点分级**：只有在推 `main`、`git push -u` 首次推一个新分支、或显式 `PLUGIN_FULL=1` 时，才加跑 `npm test` / `check-docs` / `pack --dry-run`（实测约 3~5 秒）。WIP 分支的后续推送只过快档 —— 派生项目长大后测试会变慢，分级是让钩子不被绕过的前提
- 逃生门 `PLUGIN_SKIP_HOOK=1 git push` 只跳过**这一次**，不是永久关闭
- `scripts/create.mjs`：输出的「接下来」从五件事变六件，第 5 条是 `git init` 之后跑 `install-hooks.mjs`
- `AGENTS.md`：新增 §8.3b（钩子表 / 为什么分级 / CI 触发面的收窄办法）；§8.3 的 pre-commit 一行命令保留为「只想挂脱敏」的简化路径
- 起因：`ci.yml` 的五步（check / test / docs / privacy / pack）在本地没有任何东西兜底，漏跑任意一步就是「推上去才发现红」+ 一封 Actions 失败邮件。实测模板全套本地不到 5 秒，没有理由留到 CI 才发现

## 0.3.10 — 2026-11-04

**新增 `scripts/check-ua.mjs`：出站 User-Agent 必须是官方客户端 UA**

- `scripts/check-ua.mjs`：扫 `index.mjs` + `src/`，查四类 —— 自产品名形态（`magpie/…`、`magpie-xxx/<ver>`、`alysis-magpie/…`）、运行时默认（`node` / `Bun/…` / `undici`）、**截断的 Mozilla 残句**（缺 `(KHTML, like Gecko) Chrome/… Safari/537.36`）、以及「打非本机上游却没设 UA」（这一类是警告）。注释里的示例不算违规；`tests/` 与 `scripts/` 不扫（夹具与打 GitHub API 的请求是故意的）。`npm run check` 一起卡这条
- 起因是一条会静默出错的链路：上游网关按 `<product>/<version>` 形态认出「第三方客户端」，回 `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}` —— **文案说网络繁忙**，用户重试 / 换号全没用。而 magpie 给插件的请求带 `User-Agent: magpie/<version>`，插件不显式设 UA 就把它透传上去，一样命中。实测（同一签名、同一请求体，只换 UA，交替 3 轮）：`<产品名>/0.2.1-rc.2` 带不带 `(+url)` 都 403，`<产品名>`（无版本号）/ `curl/8.7.1` / 不发 UA 都 200
- `src/http.mjs`：`baseHeaders()` 的默认 UA 从 `magpie-plugin/0.0.0` 换成新增的 `OFFICIAL_UA`（完整合法 Chrome UA）；`src/api.mjs` 的 `headersFor()` 同改。**模板本身就在教坏值** —— 派生仓库照抄 `magpie-plugin/0.0.0` 的已有先例（alysis / monkeycode 都中过）
- `src/tempmail-client.mjs`：两处 `fetch` 补 `user-agent`
- `AGENTS.md`：坑表新增第 38 条（403 `TM.00000001` 查 UA）；`README` 的「3. User-Agent 常常是硬校验」扩成四个小节（为什么会静默出事 / 宿主透传那一半 / 官方 UA 三条取法 / 判据）；`CHECKLIST.md` A 表加第 19 条
- `tests/check-ua.test.mjs`（11 项）；`npm run check:ua` 一条命令自查

## 0.3.9 — 2026-11-04

**新增 `src/catalog-union.mjs` 与 `scripts/app-icon.mjs`：多目录模型合并 + 从客户端安装包取官方应用图标**

- `src/catalog-union.mjs`：`catalogRows`（认三种目录形状、嵌套 `model` 内层优先）/ `isChatLike`（别名、补全、输出 ≤256、`text-to-image` 挡在聊天列表外）/ `mergeCatalogs`（主目录优先、补集补 id 与促销表、两份都读不到要抛）。起因是厂商的「客户端配置」更新慢、「控制台」那份带完整分角色元数据 —— 只读一份的后果不是报错，是插件里的模型比网页上少几个、倍率还是旧的
- `scripts/app-icon.mjs`：从 Windows 客户端 exe 的 PE 资源 `RT_ICON` 里取官方应用图标（16~256 多档），`--data-uri` 直接出 magpie 的 `icon` 字段值。**按资源树取而不是按 PNG 签名扫** —— 安装包里的界面插图也是 PNG，扫签名取到的会是插图；实测 WorkBuddy 5.9.3 取出的 256 档 sha256 与手工提取逐字节一致
- `AGENTS.md`：坑表新增第 36 条（卡片图标是圆的 —— magpie 画在圆角方框里，官网 favicon 常是正圆）与第 37 条（两份模型目录）；第三节命令加 `app-icon.mjs`；第五节模块表加一行，规模更新为 index 569 行 / `src/` 28 文件 5,331 行 / 28 个测试
- `tests/catalog-union.test.mjs`（9 项）、`tests/app-icon.test.mjs`（4 项）；两套逻辑已在 `MYCF711/magpie-workbuddy` 0.1.5 与 `Ghandi/workbuddy-pro` 的 PR !1 里跑过

## 0.3.8 — 2026-11-03

**从当前真实启用的 magpie 插件回收通用协议：HTTP / OAuth Device / 流读取 / 签到 / live models / 缓存**

- 新增 `RECYCLING.md`：以 `plugins.json` 为真源盘点 17 个实际启用项，记录版本、来源、已覆盖模块、择优理由与明确不回收的厂商业务
- 新增 `src/http.mjs`：统一错误响应、异构错误摘要、保守 401/403 判定与 Retry-After；新增 `src/status.mjs`：只读 400/422 clone 的分类与安全 Response 改写
- 新增 `src/credential.mjs`：凭据读取、指纹、cached → metadata → shape 的种类识别与 uid；新增 `src/oauth-device.mjs`：RFC 8628 设备码申请、轮询与刷新
- 新增 `src/checkin.mjs`：前后账单差集对账；新增 `src/stream-reader.mjs`：空闲超时不丢在飞数据块，支持 abort / done / error 重放
- `src/models.mjs`：新增稳定 slug/code 映射与同 id 元数据合并；`src/openai-sse.mjs`：不再折出无名 tool_call，整轮只有无名调用时给可重试 502
- `src/store.mjs` / `src/invite.mjs`：独立临时名、0600/0700、原子替换与厂商时区日键；邀请存储复用同一写原语
- `src/quota.mjs`：无 zone 时间支持显式 offset；`src/usage-cache.mjs`：新增 stale-while-revalidate；`index.mjs`：签到按账号 single-flight
- `src/api.mjs`：不再把任意 400/422 当模型 404，也不再把所有 403 当登录失效；全部新增与修改路径都有离线语义测试
- 审查加固：流终态向所有等待者广播；设备轮询 deadline 覆盖在飞请求；usage/checkin 不再用可重名 accountId 作 key；补齐中文模型 401、400/422 的 503/504、reasoning-only 无名调用、partial capabilities、SWR failTTL 与 refresh-only OAuth 回归

## 0.3.7 — 2026-11-02

**新增 ERROR-CODES.md：错误码规范 + 可执行检查，约束「每条错误都带 status + code」**

- `ERROR-CODES.md`：状态码 → 宿主行为对照表、12 个冻结的 `code` 词表（标了可重试/换号有救）、R1–R9 硬性规则、SSE 错误帧形状、最小实现模板、交付验收清单
- `scripts/check-error-codes.mjs`：静态近似检查 R1/R2/R4/R6/R8（脚手架自身全绿；对已知有缺陷的插件能抓到「端点不存在用 404」这类会被宿主当成模型坏了的错法）
- 并入 `npm run check`（`check.mjs` 新增一条断言），也可 `npm run check:errors` 单独跑
- `CHECKLIST.md` A 表新增第 17/18 条；`AGENTS.md` 坑表新增第 14 条；`HOOKS.md` 第七节指过去

## 0.3.6 — 2026-10-31

**修复 Windows 上 publish-npm 的 spawn 失败：`spawnSync("npm")` 找不到 npm.cmd**

- `publish-npm.mjs` 改用 shell 执行 `npm publish`，Windows / Linux 都能跑；失败时打印 `r.error` 的错误码
- 0.3.5 的 CI 幂等、GitHub Template 文档、派生 CI 严格化全部包含

## 0.3.5 — 2026-10-31

**CI 发布同版本时按成功处理：npm 的 staged 窗口不再让 release workflow 假红**

- `publish-npm.mjs`：捕获 npm 输出；`CI=true` 且报 E409 / previously staged 时 warning + exit 0；本地仍报错提示 bump
- `create.mjs`：派生项目复用脚手架这份 `publish-npm.mjs`（只替换 `PUBLISH_AS`），不再各自维护一份
- 保留 release.mjs / release.yml 的发布前守卫与 `NPM_TOKEN` 缺失显式失败
- 支持 GitHub Template：README/GUIDE 写明「Use this template」与本地 create.mjs 的区别；create.mjs 把派生项目 ci.yml 的 action 自测从 `template: "true"` 改为 `"false"`，不再替占位符放行

## 0.3.4 — 2026-10-31

**发布刚完成时 npm view 还没刷新，workflow 仍会 E409；现在发布失败后再查一次，同版本已存在就按成功处理**

- `release.yml`：publish 非 0 后 sleep 5 再 `npm view`；同版本已在 npm 则 `::warning` + exit 0，避免 staged 窗口误红
- 保留「发布前先查、已存在直接跳过」与「NPM_TOKEN 缺失显式失败」

## 0.3.3 — 2026-10-31

**npm 发布全链路幂等：本地发过、tag 触发的 workflow 重跑不再 409 变红**

- `release.mjs --npm`：发布前 `npm view <pkg>@<version>`；已存在则跳过 npm 并继续 tag/Release，不中断流程
- `release.yml`：npm 步骤先 `npm view`，已存在则 `already published, skipping` + `exit 0`（保持绿）
- `scripts/npm-name.mjs`：从 `publish:npm` 的 `PUBLISH_AS` 解析真正的 npm 名，派生项目也能用
- `check.mjs`：检查 `release.yml` 有版本守卫；`NPM_TOKEN` 缺失仍然显式失败（不假绿）
- README / UPDATING：写清「手工发过后重跑 workflow 是安全的」

## 0.3.2 — 2026-10-31

**包名回到 slug，显示名写 `magpie.name`；`plugin update` 不再被空格依赖键打挂，npm 发布能力标准化**

- `package.json.name` 必须是 slug（小写 ASCII，无空格/中文/大写）；显示名写 `package.json.magpie.name`（`shownName()` 优先取它），provider 与 registry 的 `name` 同步
- 修复：旧版把 `华为云 HUAWEI` 写进 `name`，bun 依赖键带空格，`magpie plugin update` 报 `unrecognised dependency format`；迁移步骤见 UPDATING「旧版带空格依赖键」
- `scripts/check.mjs`：新增 slug / `magpie.name` / registry 显示名检查；要求 `publish:npm` 脚本、`publish-npm.mjs` 文件、`release.yml` 引用 `NPM_TOKEN`
- `scripts/publish-npm.mjs`：发布失败也在 `finally` 还原 `package.json.name`；同版本已存在时打印可读错误并提示 bump
- `release.yml`：没配 `NPM_TOKEN` 时**显式失败**（不再 `exit 0` 假绿），并给 `::error` 提示
- `scripts/create.mjs`：`--name` 写 `magpie.name`，`--package` 写 slug；自动生成 `publish-npm.mjs` / `publish:npm`，派生项目默认严格检查
- 新增 `src/browser-login.mjs`：受控 Chromium 登录（Windows 注册表优先、覆盖 360/QQ/搜狗等国产浏览器，CDP 取 Cookie），从 WPS 灵犀 0.4.11（MIT）的实测实现抽取；带纯函数单测
- README / UPDATING / CHECKLIST / GUIDE / README-TEMPLATE / AGENTS / SCORING 同步新口径；删除「显示名写 `package.json.name`」的旧说法
- 修复：tag 触发的 release.yml 发现同版本已在 npm 时跳过并给 warning，不再因本地已发布而 409 变红；npm 包名由 `scripts/npm-name.mjs` 解析

## 0.2.0 — 2026-10-31

**显示名约定：插件标题与 provider 名都改成「中文 + English」，模板默认放显眼占位符，没改就过不了 check**

- 约定：`package.json.name`（卡片标题）与 provider `name` 都写成 `<中文> <English>`，英文部分按厂商官方品牌字样的大小写照抄；npm 包名另由 `publish:npm` 注入，不能拿包名当显示名
- 模板默认值改成 `⚠ 未命名插件 Unnamed Plugin` / `⚠ 未命名供应商 Unnamed Provider`；看到占位符就说明身份还没改
- `scripts/check.mjs` 新增：显示名 / provider name 含 `未命名`、`Unnamed`、`TODO` 时失败；必须同时含中文、English、空格；显示名不得等于 npm 包名；registry 一致性改为核对 npm 包名
- `scripts/create.mjs` 强制 `--name`（格式校验），`package.json.name` 写显示名，并生成 `scripts/publish-npm.mjs`（`PUBLISH_AS` = npm 包名）；派生项目不再继承 `check:template`
- 脚手架自身用 `--template` 才允许占位符；CI 与自测 Action 走这个开关，派生项目默认严格
- 新增 `scripts/publish-npm.mjs`（脚手架自己的 npm 名仍是 `magpie-plugin-scaffold`）；README / UPDATING / GUIDE / CHECKLIST / README-TEMPLATE / AGENTS 同步约定与占位符机制

## 0.1.34 — 2026-10-30

**新增可选的工具 schema 适配器：超长工具名截断 + 上游工具 schema 兼容改写（默认关闭）**

- 新增 `src/tool-schema.mjs`：`truncateToolName` / `truncateToolNames`（超长工具名截断、同前缀撞车自动加序号保唯一）、`loosenToolSchema` / `adaptToolList` / `rewriteToolSchema`（`additionalProperties` 非布尔换 `true`、删 `items:{}`、`items` 子树摊平 `anyOf` 且不留空 `{}`）、`createToolSchemaAdapter({ enabled: true })` 显式启用；不传 `enabled: true` 时原样返回入参
- 新增 `tests/tool-schema.test.mjs`（17 条）：默认关闭 identity、工具名唯一性、`additionalProperties` 布尔边界、`items:{}` 删除、`items` 子树 union/空 schema、深冻结不可变
- AGENTS / README 的模块表与计数同步（`src/` 20 文件 / 3,716 行，tests 16 个），README 的 `npx` / Action 示例 tag 指向 `v0.1.34`

## 0.1.33 — 2026-10-30

**补上额度读取缓存与请求体改写管道，并把 usage 缓存真正接进入口**

- 新增 `src/usage-cache.mjs`：按凭据 key 缓存 `usage()`（成功 60 秒 / 失败 5 秒）、同 key 并发合并、`publicUsage` 去内部字段、`exhausted` 无读数时放行；`index.mjs` 的 `auth.usage` 已接入（key = uid/accountId/refresh/access）
- 新增 `src/request-rewrite.mjs`：`rewriteJsonBody` identity 快路径 + `ensureStreamUsage` / `clampMaxTokens` / `stripModelPrefix` / `stripHopHeaders`；工具 schema 与 `additionalProperties:false` 绝不改
- 新增 `tests/usage-cache.test.mjs`（9 条）与 `tests/request-rewrite.test.mjs`（9 条）
- README / AGENTS 的模块表与计数同步

## 0.1.32 — 2026-10-30

**修 0.1.31 的 npx 入口：一个包两个 bin 时 npx 不知道跑哪个，`npx github:...` 直接报错**

- `package.json.bin` 改为单一 `magpie-plugin`，子命令 `check` / `create`；这样 `npx --yes github:MYCF711/magpie-plugin-scaffold#v0.1.32 check .` 与 `... create ...` 都能直接跑
- 新增 `scripts/cli.mjs` 只做分发，实际实现仍在 `scripts/check.mjs` / `scripts/create.mjs`
- README、Action 注释、create 示例统一指向 `v0.1.32`
- `tests/adoption.test.mjs` 增加 CLI 分发与「只能有一个 bin」的断言

## 0.1.31 — 2026-10-30

**把「怎么用」从克隆仓库降到一条命令，并让已有插件只跑 check**

- 新增 `magpie-plugin-create`：`npx github:MYCF711/magpie-plugin-scaffold#v0.1.31 create --dir ... --provider ...` 复制模板、自动改 `PROVIDER` / `PROVIDER_NAME` / `BASE` / 请求头 / registry 条目；拒绝覆盖非空目录，不联网、不装依赖
- 新增 `magpie-plugin-create` 的 `package.json.bin` 与 `npm run create`
- 新增可复用 GitHub Action `.github/actions/check`：`uses: MYCF711/magpie-plugin-scaffold/.github/actions/check@v0.1.31`，直接跑模板里的 `scripts/check.mjs`，不下载 npm 包、不写被检查目录
- `package.json` 暴露 `magpie-plugin-check` bin，配合 `npx github:` 无需先克隆
- `tests/mount.test.mjs` 不再硬编码 `xxx`：派生插件的 provider id 换掉后，挂载契约仍能跑
- 新增 `tests/adoption.test.mjs`：check CLI、create CLI、非空目录保护、bin 与 Action 接线
- CI 新增 `action-self-test` job，用本仓库的 Action 检查本仓库

## 0.1.30 — 2026-10-30

**补上四个厂商无关原语，把「文档宣称有、代码没有」的洞填上**

- 新增 `src/refresh-lock.mjs`：`createRefreshLock({replayMs})` 同 key 合并 in-flight、成功回放 60 秒、失败不缓存、`clear()` / `sweep()`；`index.mjs` 的 `auth.refresh` 已真实接入（键 = `PROVIDER + "\n" + refresh_token`），README 宣称的「并发去重闸」不再是空话
- 新增 `src/oauth-pkce.mjs`：`generatePkce()`（S256）/ `randomState()` / `startLoopback()`（127.0.0.1 随机端口、state/Host 校验、错误 path 404 不结束、错误 state 400 可重试、超时/abort/close reject）——只提供原语，不接默认登录流程
- 新增 `src/model-context.mjs`：`createModelContext()` 查 `~/.cache/magpie/models.json`（精确 id / 尾段 / 多厂商前缀取最大、大小写不敏感、TTL 缓存、坏 JSON 与文件缺失不抛）；`src/models.mjs` 的 `contextOf()` 改为调用它，查不到返回 `undefined`（不猜）
- 新增 `src/openai-sse.mjs`：`parseSse` / `readSseEvents` / `openAIEvents` / `foldOpenAI`（CRLF、多行 data、注释、BOM、`[DONE]`、UTF-8 跨块、32 MiB 上限、usage 帧、tool_calls 分片）——只解析/折叠，不默认改写请求
- 修复 `src/quota.mjs`：`usage()` 的 routable 判据改为 `w.aside !== true && (w.used !== undefined || w.balance !== undefined)` —— 只有 `balance` 的钱包窗口不再被误杀
- 修复 `src/models.mjs` / `src/context.mjs` / `index.mjs`：`provider.models` 路径的 `capabilities.input` 补全 `audio` / `video` / `pdf` 布尔（`output` 保持 `{ text: true }`，不发明契约外字段）；`config` 静态模型补 `modalities: { input: ["text"], output: ["text"] }`（宿主 config 路径读 modalities，不读 capabilities）
- 修复 `src/account-name.mjs`：`maskPhone` 只在「0086 + 11 位」或「86 + 11 位」时剥国家码；7–10 位短号返回空串，不再把原号码全部数字打在卡片上；11 位、本身以 86 开头的号码不再被误剥；已打码值保持原样
- 新增 `tests/mount.test.mjs`（入口唯一函数导出 / 九钩子 / config 模型 / modalities / loader 形状 / usage 构造器 / refresh-lock 接线）与四个模块的独立离线测试；`node --test` 全绿
- 新增 `NOTICE.md` 并在 `package.json.files` 收录；版本 0.1.30

## 0.1.29 — 2026-10-30

**「自己给自己提 PR 有必要吗」—— 实测答案：是必须的。我上一版的推断错了，实测把它推翻了**

主人问：在分支实验，没问题了就推主仓库，不行吗？我先查了分支保护 API，看到
`required_pull_request_reviews.required_approving_review_count = 0`，判断「PR 没有评审 ⇒ 只是仪式」，
于是把 5 个文件的表述改成了「PR 可选」。**然后实测直推 `main`：**

```
$ git push origin docs/pr-optional:main
remote: error: GH006: Protected branch update failed for refs/heads/main.
remote: - Changes must be made through a pull request.
 ! [remote rejected] docs/pr-optional -> main (protected branch hook declined)
```

**为什么推断错了**：GitHub 的 `required_pull_request_reviews` 这个字段，
**为 `null` = 不要求 PR；为一个对象（哪怕 `required_approving_review_count = 0`）= 要求 PR，只是不需要批准**。
我只读了对象里的数字，没读「对象存在」这件事本身。

所以真正的结论是：

| 项 | 值 | 含义 |
|---|---|---|
| `required_pull_request_reviews` | 对象存在，`count = 0` | **必须走 PR 通道，但零批准** —— 自己就能合并 |
| `required_status_checks` | `["rules"]`, `strict: true` | PR 上必须 `rules` 绿 |
| `enforce_admins` | enabled | 管理员也绕不过 |

**所以 PR 不是仪式，是 GitHub 对受保护分支硬性要求的唯一入口。**
可省的不是 PR，而是 **`required approvals`**（保持 0，否则自己合不了）。

- 本版把上一版改错的 5 处表述全部回滚成「必须 PR」，并在 [UPDATING](./UPDATING.md) 的配置表里写明这次实测的报错原文与 `null` vs 对象的区别
- **[UPDATING](./UPDATING.md) 新增一节**「为什么 PR 不能省」，附实测命令与输出

> 起因：自己给自己提 PR 看着确实像仪式。但**「像仪式」和「是仪式」是两件事** ——
> 这次靠一次真推就分清了。教训：**读 GitHub API 的布尔语义，要看字段是否存在，不只看里面的数字。**

**主人随后补了一句，把这条规矩的真实来由说清楚了：**

> 建分支曾经是因为怕把别人在用的插件炸了。所以要分支推测试版本，`main` 推稳定版本。

这比「PR 门禁」更根本 —— 分支不是「暂时放代码的地方」，是**测试版本的分发通道**：

| 通道 | 写在哪 | 用户怎么装 | 谁拿得到 |
|---|---|---|---|
| **稳定版** | `main` | `magpie plugin add github:owner/repo` | 所有人（git 源会提示更新） |
| **测试版** | 任意分支 | `magpie plugin add github:owner/repo#feat-x` | **只有显式写 `#ref` 的人** |

官方契约（`#run`）：git 仓库按 `github:owner/repo[#ref]` 拉取；更新检测比「它的分支或标签
（不写 `#ref` 时是默认分支）指向的提交」。⇒ **分支上怎么折腾都不会影响用 `main` 的人。**

所以两件事分清了：

- **「怕炸了别人」的解法是推分支**，不是「晚点推」—— 想试的人显式带 `#feat-x` 就能拿到
- **PR 是 GitHub 对受保护分支的技术要求**（`GH006`），批准数 0、自己就能合，不是评审流程

[UPDATING](./UPDATING.md) 新增「一之前 · 分支和 `main` 各管什么」一节，用户侧补了装测试分支的命令；
[AGENTS](./AGENTS.md) 与 [README](./README.md) 同步了这个说法。
## 0.1.28 — 2026-10-30

**issue #468 全部被接受：四条进了官方文档 v0.1.1934，其中两条是真 bug —— 但我们有两条把因果说错了**

[#468](https://github.com/magpie-community/plugins/issues/468) 发出后 **1 小时 22 分**就收到 yetone 回复，
当天关闭。官方逐条核对了源码，结论是：**两条是真 bug 已修，另两条原因与我们说的不同，四条全部写进指导文件**
（en / zh / ja，v0.1.1934，commit `3ec25523c` / `1390aa458` / `5957d45ac` / `1319a44bb`）。

| # | 我们说的 | 官方结论 |
|---|---|---|
| 1 | `aside` + `amount`/`limit` ⇒ 整条窗口被丢 | **因果错**：判断只看 `used`，与 `aside` 无关。没有 `used` 的窗口才是 text-only；`aside` 是路由**显式**跳过的另一个独立条件。`1390aa458` 起，有 amount+limit 无 used 会取 `amount/limit` 作占比 |
| 2 | 模型级 401 打死**一个账号** | **对，而且更宽**：401 可重试 ⇒ failover 到**每一个账号**，每个都标登出。`3ec25523c` 起按 401 的 body 区分；插件仍应回 **403/404** |
| 3 | `free` 不能从 `rate === 0` 反推 | **半对**：magpie 确实不从 `rate` 推 `free`，`rate: 0` 只是「没给倍率」；我们测到的 38/51 是我们**自己的插件**从计费端点推出来的 |
| 4 | LICENSE 必须逐字 MIT | **对，且已加回退**：`NOASSERTION` 的 listing 改用 `package.json` 的 `license` |

**代码同步（[`src/quota.mjs`](./src/quota.mjs) 按新机制重写）：**

- `amount` + `limit` 没给 `used` ⇒ **自动算 `used = amount/limit×100`**（跨 magpie 版本一致，不依赖 ≥0.1.1934 的推算）
- `aside: true` 仍不许给 `amount`/`limit`，但理由改成「**假占比**：分母就是余额本身，永远剩余 100%」
- 没有 `used` 的窗口要 text-only 必须**显式** `textOnly: true` + `display`
- `usage()` 新增：**所有窗口都是 `aside`/`textOnly` ⇒ 抛** —— 那个号在路由页就是「剩余额度未知」，且排在已知账号之后
- 测试 22 → **27 条**（11 条额度窗口），全 repo 52 条

**文档同步：** AGENTS 坑 2 / 6 / 9 / 22 / 24、HOOKS 三·规矩① 整节（加 #468 更正块）、GUIDE 第 6 步、
OFFICIAL-SOURCES 增量清单（4 条标为「已进官方文档」）。

> 起因：issue 发出后主人问「结果如何了」。结果是好的，但暴露了一个方法论问题 ——
> **我们把「观察到的现象」和「推断的原因」写在一起了**。四条里两条原因错，官方仍全部收下并改了代码，
> 说明**可验证的观测值是最硬的部分**；也说明下次报 bug 要两段分开写：
> 「我看到什么」与「我猜为什么」。这条已写进记忆库。

## 0.1.27 — 2026-10-29

**维护方式从「可以直接推 main」改成「功能分支 → PR 门禁 → 合并后受控发布」。**

- **默认分支禁直推**：UPDATING / GUIDE / CHECKLIST 与派生仓库维护入口统一为功能分支流程；GitHub 保护要求 PR、`rules` 检查、分支最新、讨论解决，管理员也不绕过。
- **CI 不再吞测试失败**：删除 `|| true`，`rules` 现在依次跑 `check.mjs`、语义测试和 `npm pack --dry-run`。
- **`release.mjs` 不再推默认分支**：本地 HEAD 领先 `origin/main` 就拒绝；只有与已合并远端完全一致的提交才能发。发布前会真实重跑合规、测试和打包预演。
- **`release.yml` 增加发布门**：tag 必须匹配 `package.json`，tag 提交必须已经进默认分支，检查 / 测试 / pack 全过才建 Release 或发 npm；手动刷新 Release 正文也正确使用输入的 tag。
- **成熟实践来源**：采用 GitHub protected branches 的必需 PR / 状态检查模型；参考 release-please 的 Release PR 思路，但保留本仓库现有发布脚本，不新增第二套版本机器人。

> 起因：主人指出，直接推包可能把坏包分发给正在使用的人；以后只能起分支，确认没问题后经 PR 合并成新版本。

## 0.1.26 — 2026-10-29

**账号名那条规矩补齐：`accountId` 是名字，`uid` 是身份 —— 内部 ID 不许当名字。**

- **新增 [`maskPhone`](./src/account-name.mjs)**：`0086-<PHONE>` / `+86 138 0013 8000` / 裸号 / 厂商已打码的值，一律给出 `138****8000`。国家码只在后面还剩够长的号码时才砍（`86123456789` 这种 86 开头的真号不会被砍成 9 位）。
- **新增 [`looksLikeIdentifier`](./src/account-name.mjs)**：`iam::<domain>:user:<name>`、`urn:…`、uuid、裸 hash、华为 IAM 的 `hw061571365626786` —— 一眼看出是 ID 的形状，不当名字。
- **新增 [`resolveAccount`](./src/account-name.mjs)**：登录成功时直接拿到 `{ accountId: "138****8000", uid: "iam::…" }` —— 名字给人看，身份给宿主去重（HOOKS 八的 `settle`）。名字全取不到就**不给 `accountId`**，让宿主回退供应商名，**绝不拿 URN 顶上**。
- **`accountLabelOf` 行为变了（默认打码 + 跳过像 ID 的值）**：`mask` 默认 `true`、`allowId` 默认 `false`；要旧行为显式传 `{ mask: false }` / `{ allowId: true }`。
- **HOOKS 八** 新增「`accountId` 是名字，`uid` 是身份」：写错的代价是**永久性**的 —— `auth.refresh` 的返回值是合并，插件落盘又多保留旧值，URN 进去一次卡片就再也变不回来。所以**续期路径也要把 `accountId` 重算一遍**。
- **CHECKLIST A-15**：卡片上不许出现 `iam::…` / `urn:…` / uuid / `hw…`；手机号是打码的；名字取不到 = 空串；多账号重复登录仍是替换。
- **AGENTS 坑 27**：症状写的就是用户的原话 ——「一串看不懂的 ID，以为是乱码」。
- **新增 [`tests/account-name.test.mjs`](./tests/account-name.test.mjs)**（4 组 20 条断言：打码边界、ID 形状、名字与身份分离、优先级）；`node --test` **48 通过**。

> 起因：CodeArts 0.2.4 从 refresh token 的 `user_profile` 取 `principal_urn` 当账号名，三个账号在三张卡片上是三串 ID。0.2.5 改成登录后读一次华为云 IAM 的手机号（`GET /v3.0/OS-USER/users/{principal_id}` → `user.phone`），打码成 `138****8000`，URN 改走 `uid`，老记录在下次续期时改名 —— [magpie-community/plugins#483](https://github.com/magpie-community/plugins/pull/483)。

## 0.1.25 — 2026-10-29

**把 magicrew 真机链路里四块通用的「登录协议」抽成模块 + 44 条测试。**

- **新增 [`src/rotation-captcha.mjs`](./src/rotation-captcha.mjs)**：旋转图片验证码 —— 角度编码（`52249517*(deg+n)+5976906165 & 0xFFFFFFFF`，从前端反出来、抓 4 组提交穷举唯一命中）、按 origin 的 WAF cookie 罐（`acw_tc` 不带回去就回 `2000 客户端信息不匹配`）、`solveRotationCaptcha` 的「取图 → 判角 → 提交 → 不可信换图」循环。
- **新增 [`src/vision-clock.mjs`](./src/vision-clock.mjs)**：用 magpie 设置里那个识图模型判「主体上方向指向几点」—— 两个判官并行、分歧 >1.5 钟点判不可信、`max_tokens=6000` 是给推理留的（400 会把答案饿死）、`reasoning_effort:"low"` 被 400 时去掉重发。
- **新增 [`src/local-browser.mjs`](./src/local-browser.mjs)**：从本机 Chromium 系浏览器的 LevelDB 读 localStorage 登录态 —— 不开窗、不弹浏览器；按 origin 截断，避免 A 站 jwt 配到 B 站 org。
- **新增 [`src/tempmail-client.mjs`](./src/tempmail-client.mjs)**：temp-mail.io 一次性邮箱建址 + 轮询抽验证码；记录域名黑名单这一实测坑（`maxxspace.com` / `guerrillamailblock.com` / `mailinator.com` 会被部分上游拒）。
- **新增四个测试文件**（`vision-clock` / `local-browser` / `tempmail` / `rotation-captcha`），`node --test` 44 通过。其中锁死了：角度编码与前端公式逐字一致、cookie 必须从 generate 带到 verify、判角不可信必须换图、跨 origin 不串号。

## 0.1.24 — 2026-10-29

**把「登录」这一轮的真机经验抽成三个可复用模块 + 两处契约补漏。**

- **新增 [`src/invite.mjs`](./src/invite.mjs)**：邀请码 / 推荐码的通用做法 —— 策略文件（`~/.cache/magpie/<前缀>-invite.json`）、数字框语义（0/空=沿用、1=保持、其它=新码）、`makeInviteMethod()` 生成「邀请码 → 主登录」的登录方式。含一条实测坑：**换码必须一起换与码成对的额外字段**（Accio 的 `sId`，拿旧 `sId` 配新 `ic` 就是「填了码但邀请不生效」）。
- **新增 [`src/desktop-import.mjs`](./src/desktop-import.mjs)**：从本机 Electron 客户端导入登录态（Windows）—— Chromium OSCrypt `v10` + DPAPI，明确拒绝 `v11`/`v20`（App-Bound，解不开就报错而不是给乱码）。这条路**不弹浏览器**，前提是用户已登录过官方客户端。
- **新增 [`src/account-name.mjs`](./src/account-name.mjs)**：卡片上的账号名从哪来 —— 换码响应没有账号名时，登录后调一次「当前账号」接口；优先级「手机号（去 +86）→ 邮箱 → id → 空串」，失败不阻塞登录、不编造。
- **HOOKS 四·陷阱 5**：**多步问答必须用 `ask()`**，不是 `prompts` 数组。补上契约来源（`NextPrompt()` → 插件 `prompt` 钩子 → `method.ask`）、CLI/GUI 两处调用点、以及「只给 `ask` 不给 `prompts`，列表里那条看起来像什么都不问」。
- **HOOKS 四之二**：登录的三种形态（浏览器 OAuth / 本机客户端导入 / 内置 headless），各自弹不弹窗口、前提、实测结论，以及选择顺序。**内置 headless 不建议默认提供** —— 同一出口 IP 连续发码会被静默拦下。
- **新增 [`tests/invite-and-name.test.mjs`](./tests/invite-and-name.test.mjs)**：6 条语义锁（数字框三态、策略读写与额外字段继承、`ask` 三步序列、`authorize` 复用主登录、账号名优先级）。

## 0.1.23 — 2026-10-29

**模型能力那一栏，「不写」不等于「不支持」—— 补上这个静默误判**

- **HOOKS 十一之三**：`modalities.input` 的「不写则按 text 处理」是错的 —— magpie 只认 `input.image` 的布尔值（宿主按它算 `imageSaid`）；省略 = 厂商未表态 = 退到 models.dev 按裸模型 id 投票，同名模型在别家标过 `image` 就会被当成能收图。补了 text-only 模板与实测代价（CodeArts 0.2.3 的 161 次 `InferHub.001001020.406`）。
- **HOOKS 十一之三**：`imageSaid` 行改正为「宿主自动算的，插件不用写」。
- **CHECKLIST A 表**：加第 14 条 —— 每个模型都要显式声明 `capabilities.input.image`。
- **AGENTS 第二节**：加坑 25；坑 19 的 `modalities` 说明补上「`image` 省略 ≠ 关掉」。
- **新增 `scripts/probe-vision.mjs`** —— 把「这个模型到底能不能看见图」变成一条命令：内嵌一张写着 `MAGPIE-VISION-TEST 42` 的 PNG，对模型的回答分四类（能读到图 / 假声明 / 已标文本 / 看不出），有假声明时退出码 2。只读本机网关与 `settings.json`，不改任何配置。AGENTS 命令区已接上。

> 起因：本机 magpie 0.1.1932 上，ima / magicrew 的三个模型被手动勾成「接受图片」但厂商明确说 `image: false`，实测一个回「图片无法查看」、一个 400「不支持多模态输入」；CodeArts 则是插件漏写 `image` 被 models.dev 投票带偏，四天 161 次直发被拒。magpie 侧的三个修复点已提 issue yetone/magpie#4110。

## 0.1.22 — 2026-10-28

**把维护检查接进三个入口 —— 否则它只是一个「你知道才会跑」的脚本**

0.1.21 加了 `check-maintenance.mjs`，但它没出现在任何必经路径上，等于没有：

- **[CHECKLIST](./CHECKLIST.md) B 表第 7 步** —— 加第 ⓪ 条，放在四条验证之前
- **[UPDATING](./UPDATING.md) 第 7 步** —— 从「四条验证」改成「五条」，⓪ 排第一，并写明它抓的四种静默失配
- **[AGENTS](./AGENTS.md) 命令区** —— `node scripts/check-maintenance.mjs`，一句话说清后果
- **README / AGENTS / UPDATING 里所有「四条验证」** —— 统一改成「五条」

> 起因：一个没人跑的检查等于没写。接进交付门才算数。

## 0.1.21 — 2026-10-28

**维护标准从「七步写在文档里」变成「一条命令查出来」—— 而它第一次跑就抓到了我们自己**

主人指出：插件不是做完就完，**默认情况下大家会直接覆盖仓库、不发新版本、没有更新日志，完全不方便维护**。
核对后发现：七步写在 UPDATING 里，但**没有任何机制**，所以 —— **我们自己在 0.1.17~0.1.20 四个版本上只 commit 没打 tag**，
正是他说的那种情况。（已补 tag：v0.1.17 / v0.1.18 / v0.1.19 / v0.1.20。）

- **新增 [`scripts/check-maintenance.mjs`](./scripts/check-maintenance.mjs)** —— 六项维护检查：
  ① 是 git 仓库 ② 至少打过一次 tag ③ **当前 `version` 有对应 tag**（否则 Release 是空的）
  ④ **自上次 tag 以来改了代码，但 `version` 没变** ← 就是「直接覆盖仓库不发新版本」的检测器
  ⑤ CHANGELOG 有当前版本一节 ⑥ 没有跳过版本（中间每个版本都打了 tag）。
  退出码非 0 = 用户拿不到新版。
- **`package.json` 的 `scripts` 加 `maintenance`** —— `npm run maintenance`。
- 为什么它比文档有用：这六条**都不报错**，本地一切看起来都对，只有用户那边永远停在旧版本。
  这个脚本第一次对着自己跑就 FAIL 了一条（改了代码没 bump）—— 那就是它的用例本身。

> 起因：主人补了第三个维度 —— 「还有插件的维护标准呢……默认没有维护的适合直接覆盖仓库，不发新版本，
> 没有更新日志。完全不方便维护」。这句话把一个隐含假设点破了：**脚手架不只是「怎么开始」，还得管「怎么活下去」。**
> 所以我们自己先做了反面教材，再把检测器写出来。

## 0.1.20 — 2026-10-28

**「写错不报错，但 GUI 和智能路由会坏」的坑 —— 从「文档里写了」变成「代码里拦住了」**

主人指出：脚手架的价值不只是省重复步骤，更是那些**不做就会出 GUI bug、甚至让智能路由不工作**的地方。
核对后的结论是：**知识层有（AGENTS 第二十四到二十四条、HOOKS 三条窗口规矩），代码层没有** ——
`index.mjs` 的 `usage` 骨架原来只是一段注释 + 一个 `TODO`，写错了照样静默。

- **新增 [`src/quota.mjs`](./src/quota.mjs)** —— 额度窗口的构造器。五类写法直接 `throw QuotaShapeError`：
  ① 缺 `used`（会被当成 0% = 满额，空号排到路由队首）② `aside: true` 又给 `amount`/`limit`
  （`allowanceOf()` 整条跳过 ⇒ `routedAllowance` 不 ok ⇒ **这个号在路由里等于不存在**）
  ③ 钱包型（`balance`）又给 `used`（被当占比读）④ `resetsAt` 塞厂商原样时间（整条窗口被丢）
  ⑤ `span` 不是正整数。另附 `toIso()`：ISO / 秒 / 毫秒 / `"2026-10-28 23:59:59"` 统一转 ISO。
- **[index.mjs](./index.mjs) 的 `usage` 改用构造器** —— 上游失败才 `return {error}`；
  **写法错会抛出**（不被 catch 吞掉），因为那是编码错误，吞掉就又变成「GUI 坏了但日志里什么都没有」。
- **[tests](./tests/semantics.test.mjs) 16 → 22 条** —— 新增 6 条锁住上面那五类写法。
- **[AGENTS 第五节](./AGENTS.md)** —— 加了 `src/quota.mjs` 那一行和「五类写法 → 不拦的后果」的表。
- **[GUIDE 第 6 步](./GUIDE.md)** —— 改成「别自己拼窗口对象，用构造器」，并说明它是卡片与路由的**同一个输入**。

> 起因：主人补了一句「脚手架给出了很多不做就会出 GUI bug，甚至涉及智能路由无法工作的坑」。
> 这句话逼出一个更准的判据：**脚手架的价值 = 省掉的重复 + 拦掉的静默错误**。
> 第一项已经在 README/CHECKLIST 里兑现；第二项原来只有文档，这一版才补上代码。

## 0.1.19 — 2026-10-28

**盲测做了，抓出 6 个真缺陷 —— 其中 2 个会让合法插件永远过不了身份门**

方法：把脚手架交给一个**只读 `GUIDE.md` / `SCORING.md` / `AGENTS.md` 三份**的执行者，
让它做虚构供应商 Nimbus 的插件（API key 登录 / 两个模型 / 5 小时额度 / 每日签到）。
它做到了：`check.mjs` **29 通过 · 0 警告 · 0 失败**、`score.mjs` **身份门通过 · 65/65**、
`node --test` **18 通过 · 0 失败**。**但它第一轮被卡住过一次，卡住的点全是我们的错。**

### 它指出的问题 → 这一版修了什么

- **身份门 `BASE` 判据会误杀 `.example` 域名** —— 原判据是 `!/(^|\.)example\./i`，而虚构/示例厂商
  本来就该用 `api.<vendor>.example`，于是**合法插件永远过不了门**（它只能把字面量拆成两段绕过去）。
  改成「和模板默认值 `https://api.xxx.example/v1` 不同」+ 不含 `xxx`。
- **身份门只认入口文件里的 `const PROVIDER`** —— 而 [AGENTS](./AGENTS.md) 第五节又建议 `index.mjs` 只做装配、
  常量进 `src/`。它照 AGENTS 做了，身份门直接判失败。改成**入口 + `src/**` 一起找**。
- **[GUIDE](./GUIDE.md) 第 1 步没说要带走 `scripts/`** —— `score.mjs` 的 A 层读的是**你自己仓库里**的
  `scripts/check.mjs`，删了它 A 层直接 0 分。已在第 1 步写明「`scripts/` 和 `src/` 一起带走」。
- **[GUIDE](./GUIDE.md) 没讲 `type: "api"` 挡不住 key 格式** —— 官方没有 method 级 `validate`，
  `placeholder` 只是提示。已补：要拦就在 `loader` 里自己判断。
- **[GUIDE](./GUIDE.md) 没讲 usage/checkin 的上游端点由谁定** —— 官方只规定返回形状，端点/方法/请求体是厂商自己的。
  已补：模板里 `fetchUsage` / `doCheckin` 空着是**故意**留给你的。
- **[GUIDE](./GUIDE.md) 说「照抄 tests 再改」是误导** —— `tests/semantics.test.mjs` import 的是
  `../src/*.mjs`，只抄测试会 import 失败。已补：`src/` 必须跟 `tests/` 一起带走。
- **[HOOKS](./HOOKS.md) 把 `capabilities` 下的字段写成 `tool_call`** —— 官方 `#provider` 是 `toolcall`（无下划线），
  而 `#quick` 的静态模型才用 `tool_call`。**两个位置两种拼写**，已在那张表上方写明，别混。

> 另外两条它提的、核对后**不是缺陷**：① 模板 `checkin` 返回 `streak: r.streakDays` —— `streakDays` 是厂商字段，
> 返回给 magpie 的 key 仍是 `streak`，正确；② 「SCORING 的 D2 与 score.mjs 不一致」—— 它读到的是我改之前那一版，
> 现在两边都是「≥240 字符」。

### 保留意见（必须写明）

那个执行者与我是**同一个模型**（deepseek-v4.1），**不能代表「任何模型」**。
换弱模型要重测；重测方法见本节开头（只给它三份文档，不给提示）。

## 0.1.18 — 2026-10-28

**从「模板」变成「说明书」：官方 22 个锚点逐条可追，80 分能打分、能验**

这个仓库过去的问题不是内容少（3,700 行），是**没有一条结论标了官方出处**，
也没有一个「按什么顺序读」的主线，以及「80 分」只是一句话。三份新文件补上：

- **新增 [GUIDE.md](./GUIDE.md) —— 说明书主线。** 30 分钟、9 步：拿模板 → 改身份 → 写 `config` →
  写 `auth` → 写 `models` → 写 `usage`/`checkin` → 自检 → 打分 → 发布。**每一步都带官方锚点**
  （`#provider` / `#signin` / `#usage` / `#checkin` / `#test` / `#publish`），并指向本仓库里讲细节的那一节。
  第一次做插件从这份开始，不用再猜「先读哪个」。
- **新增 [OFFICIAL-SOURCES.md](./OFFICIAL-SOURCES.md) —— 官方引用索引。**
  官方中文文档 22 个锚点逐条映射到本仓库对应章节，标出「官方讲了的」与「官方没写、我们补的」。
  另列**增量清单 8 条**，每条都附「官方没写」的检查证据（`grep -c "rate === 0" provider-plugins.md` = 0 这种）。
  顶部写明引用基线（2026-10-28 / magpie 稳定版 0.1.1327 / `provider-plugins.md` 最后修改 `d4f1d648`）
  和 MIT 归属（Copyright (c) 2026 yetone）。
- **新增 [SCORING.md](./SCORING.md) + [scripts/score.mjs](./scripts/score.mjs) —— 80 分评分卡。**
  100 分 = A 合规 40 + B 测试 10 + C 语义 25 + D 说明书 15 + E 发布 10。
  另设**身份门**：`name` / `repository` / `registry-entry` / `const PROVIDER` / `const BASE` /
  「五个 TODO 还 throw 着」任一条不改，总分封顶 60 —— **克隆完一字不改本来就是 57 分，那是模板的分，不是你的插件的分**。
  `node scripts/score.mjs` 一条命令算自动分（A/B/D），C/E 标「待人工」并列出判据，**不许自报分数**。
- **[README](./README.md)** —— 「必读四份」改成「必读五份」，0 号是 GUIDE；目录加三份新文件
- **新增 [CONTRIBUTING.md](./CONTRIBUTING.md) —— 共创说明。** 定位（官方讲规则 / 我们讲后果）、三条纪律
  （每条结论带官方锚点、每处补充带判据、官方更新先改索引）、可贡献的五类、四道门，
  以及「和官方的关系」——**不请求收编，正确形态是 issue + 证据**（附 #392 先例）
- **[AGENTS](./AGENTS.md)** —— 「还没开工」那行改成先读 GUIDE；文档地图加三行
- **[package.json](./package.json)** —— `files` 加三份新文档，`scripts` 加 `score`

> 起因：主人定下方向 —— **不归并，改「邀请共创」**：官方只有指导性文件，我们做「基于官方指导文件的
> 脚手架说明书」。价值主张是「任何模型拿到脚手架就能做一个 80 分以上的 magpie 插件」。
> 这句话要成立，必须补三样东西：可追的官方出处、可走的主线、可验的分数。这一版就是这三样。
>
> **盲测已经做了**：把脚手架交给一个只读 `GUIDE.md` / `SCORING.md` / `AGENTS.md` 三份的执行者，
> 让它做虚构供应商 Nimbus 的插件。产出复跑结果（我自己跑的，不是它自报）：
> `check.mjs` **29 通过 · 0 警告 · 0 失败**、`score.mjs` **身份门通过 · 自动分 65/65**、
> `node --test` **18 通过 · 0 失败**。
> ⚠ 保留意见：那个执行者与我是同一个模型，**不能代表「任何模型」**；换模型（尤其弱模型）要重测。

## 0.1.17 — 2026-10-28

**「官方文档漏了 auth.checkin」已经过时了 —— 那条缺口在 2026-10-26 就被补上了，留着会打脸**

`auth.checkin` 确实曾不在官方文档里，2026-10-25 以 [magpie-community/plugins#392](https://github.com/magpie-community/plugins/issues/392) 报给社区，
yetone 当天回复（[magpie v0.1.1582 / commit `c28d3e8b0`](https://github.com/yetone/magpie/commit/c28d3e8b0)），en / zh / ja 三语补齐，issue 已关闭。
四处「官方漏了 `auth.checkin`」的说法因此全部失效：

- **[README](./README.md) 必读四份** —— 改成「官方讲行为、这份讲字段，两者并用」，并挂上那个缺口的故事
- **[README](./README.md)「一个曾经的缺口，已经补上」** —— 保留证据链（issue 号、commit、三语），并写明它为什么值得留：**拿证据指官方漏了什么，比说「我做了个东西」有用**
- **[HOOKS](./HOOKS.md) 开头** —— 不再声称「比官方全」，只声称「比官方细」（字段级 vs 行为级）
- **[AGENTS](./AGENTS.md) 文档地图** —— 同一句改正

顺带三处硬缺陷（都是对外的，不改会被人当场指出来）：

- **`package.json` 的 `repository` / `bugs` / `homepage` 还指着旧仓库名 `magpie-plugin-template`** —— 已改成 `magpie-plugin-scaffold`（旧名靠 GitHub 的 301 重定向活着，但链接显示的是错的名字）
- **[AGENTS](./AGENTS.md) 命令区的 `npm run publish:npm`** —— 这是**派生仓库自己加的**脚本，本模板 `package.json` 里没有，裸跑报 `Missing script`。已加限定语，并写明 `release.mjs` 会自动检测（有就用、没有退回 `npm publish`）

> 起因：讨论「要不要找 magpie 官方/社区合作或归并」。先去核了官方现状 —— yetone/magpie 24,439 star、
> `docs/subsystems/provider-plugins.md` 64,931 字节且**当天还在改**；`usemagpie.ai/docs/zh/plugins`
> 已有「五分钟写一个插件」的完整 quick start。结论是**归并没有路**（官方 PR 只对 collaborator 开放；
> registry 只收插件；社区 `skills/` 是维护者自留地），而**合作有路且已走通过 —— 形态是 issue**。
> 但这条路的第一步是：自己文档里不能有错的陈述。

## 0.1.16 — 2026-10-28

**判断「要不要跟着 magpie 升级」只看稳定渠道 —— 每版本渠道一晚四个，追它全是白跑**

magpie 设置里有「更新渠道：每个版本 / 稳定版」。把两个渠道的契约都提取出来对比：

| 渠道 | feed | 2026-10-28 的版本 | 契约段数 | 字符数 |
|---|---|---|---|---|
| 每版本 | `usemagpie.ai/api/latest` | **0.1.1763** | 23 | 264,822 |
| **稳定版** | `usemagpie.ai/api/latest?channel=stable` | **0.1.1327** | 21 | 201,045 |

差 400 多个版本，但**插件相关的字段一条不差**（`searches` / `decides` / `rateWas` /
`serviceTiers` / `modalities` / `capabilities` 两边都有）。多出的 2 段是 `summaries` /
`last seen`，属 GUI 历史，不是插件契约。

- **新增 [`scripts/check-magpie-stable.mjs`](./scripts/check-magpie-stable.mjs)** —— 一条命令判断该不该动：
  从 HOOKS.md 抓基线版本 → 查稳定渠道 → 比对。`0` = 不用动；`2` = 稳定版变了，并打印三步
  （下稳定版 → `extract-contract.py` → `contract-diff.mjs`）
- **[HOOKS](./HOOKS.md) 顶部基线改成 `0.1.1327`（stable）** —— 并附两渠道对比表，写明「看稳定渠道，不看每版本渠道」
- **[UPDATING](./UPDATING.md) 新增第七节** —— magpie 自己升级了什么时候该动文档、三步、以及「内嵌契约抓不到的部分」（供图判据、ID 白名单）
- **[AGENTS](./AGENTS.md) 坑表补第 21 条 + 命令** —— 「花一晚上追每版本，用户那边一点变化都没有」
- **四个插件仓库的 AGENTS 同步了这一节**（`magicrew-auth` / `officeace` / `loomy-auth` / `today`）

> 起因：主人指出 magpie 出了「稳定版」渠道。查证后确认：之前追 1763→1767 是追的每版本，
> 而稳定版是 0.1.1327 —— 追了 400 多个版本号，插件契约却没变过。

## 0.1.15 — 2026-10-28

**把「契约会不会落后」做成一条命令 —— 因为 0.1.14 那次是手工比对出来的**

0.1.14 补的 6 个字段是靠人眼对出来的，这不可靠：magpie 一晚上就发了 1764→1767 四个版本。
而且脚本第一次跑就抓到一条**我漏得更彻底的**：`capabilities` 这个词在 HOOKS.md 里
出现 **0 次** —— 模型条目的能力（reasoning / attachment / tool_call / modalities）全挂
在它下面，而原文没写这层结构。

- **新增 [`scripts/contract-diff.mjs`](./scripts/contract-diff.mjs)** —— 契约定时比对的自动化：
  `python extract-contract.py && node scripts/contract-diff.mjs`，自动列出「契约里有、
  HOOKS.md 一个字都没提」的字段，退出码 2 表示有差集。它只扫插件相关的段落
  （`one provider's hooks` 到 `the loop`），不切掉的话假阳性从 20 涨到 99
- **[HOOKS](./HOOKS.md)「十一之三」按 `capabilities` 重排** —— 拆成「顶层」与
  「`capabilities` 下面」两张表，并补 `apiId` / `released` / `family` / `temperature` /
  `interleaved` / `maxTokens` / `imageSaid` 七个字段
- **[AGENTS](./AGENTS.md) 命令区** —— 加「magpie 升级后必做：重新提取 + 跑 contract-diff」
- 顺带：`extract-contract.py` 的产物已进 `.gitignore`（264 KB，不进仓库）

> 起因：0.1.14 补完字段后意识到「下次 magpie 升级还是会漏」。脚本第一次跑出的差集是
> 30 个（限段落前）/ 99 个（全文件），补完这一轮降到 20 个，且剩下 20 个全是 GUI / tools /
> 内部变量，不是插件该写的 —— 这就是「差集收敛到噪声」的判据。

## 0.1.14 — 2026-10-28

**按 magpie 0.1.1763 重新提取契约：补 6 个漏掉的字段 + 插件供图；另补 store 骨架、拆分示例、双站点改造流程**

- **[HOOKS](./HOOKS.md) 新增「十一之三：模型条目上的全部字段」** —— 用 `extract-contract.py` 从 magpie **0.1.1763** 重新提取（23 段 / 258,708 字符），比对后发现原来漏了 6 个字段。它们全是「**不写就等于关掉某个能力**」，不会报错：`searches`（模型级=这条自己会搜，provider 级=上游整体会搜）、`decides`（decision 模型）、`rateWas`（折扣前倍率）、`fast`、`serviceTiers`、`modalities`（图片/音频能力全靠它）
- **[HOOKS](./HOOKS.md) 补「插件供图（`draw`）」** —— magpie **0.1.1707 起**支持插件提供图像模型（0.1.1747 接入 SenseNova `sensenova-u1.5-lite`）：id 命中 `catalog.DrawsID` 且 `catalog.ImagesAPI`、npm 是 `@ai-sdk/openai-compatible` → 进 Settings 的「图像生成」选择器，请求走 `/v1/images/generations`。⚠ 但它**同时留在 chat 模型列表里**，列不列是取舍
- **[`src/models.mjs`](./src/models.mjs) 新增 `LIST_IMAGE_MODELS` 开关（默认 `false`）** —— 原来 `NOT_CHAT` 一刀切把 `image` / `flux` / `sd` 全砍掉，等于默默放弃这个能力；现在把选择摆到明面上：想供图就打开，并且把 `capabilities.output` 写成 `{ text: false, image: true }`
- **新增 [`src/store.mjs`](./src/store.mjs)** —— 缓存三规矩（只写 `~/.cache/magpie`、文件名带账号、可整目录删）+ 原子写 + 快照/登录态/一次性标记三件套。这是四个插件里每个都重写过一遍的那部分
- **新增 [`examples/split/`](./examples/split/)** —— 「`index.mjs` 只装配」的实样：三个钩子各占一个文件（纯声明 / 异步取数 / 纯计算三种形态），index 缩到 40 行。钩子只有这三种形态，其余五个照同一规则搬
- **[MULTI-PROVIDER](./MULTI-PROVIDER.md) 新增「三之二、已经写成单例了，怎么改成两个」** —— 五步改造流程，每步带验证判据（`grep` 什么、`node -e` 验什么、装两站怎么测），外加三条「不要做的事」
- **[AGENTS](./AGENTS.md) 坑表补两条**（19 契约字段漏写 = 关能力、20 生图模型的列与不列），「长大之后」四块骨架齐了
- `extract-contract.py` 的产物 `magpie-plugin-contract-full.txt`（264 KB）加进 `.gitignore`

> 起因：主人问「magpie 更新了哪些、脚手架要不要同步」。查证：本机与上游都是 0.1.1763/1764；
> 最近 60 个版本里插件相关的实质变更只有供图（0.1.1707/1747）与 Serves chip（0.1.1744，已在 0.1.8 同步）。
> 真正的问题不在「新版加了什么」，而在**旧版就有、HOOKS 漏抄的 6 个字段** —— 重新提取才看见。

## 0.1.13 — 2026-10-28

**`release.mjs` 不再和 `release.yml` 抢着建 Release**

发现过程：0.1.11 那版脚本建 Release 报 `fetch failed`（0.1.12 修成 curl），
但 GitHub 上 `v0.1.11` 的 Release 还是出现了 —— 是仓库自带的 `release.yml` 被推 tag 触发、
自己建的。也就是说**有 workflow 的仓库里，脚本那一步是重复劳动**，谁先谁后还成了竞态
（后到的一方会 422）。

- [`scripts/release.mjs`](./scripts/release.mjs) — 有 `.github/workflows/release.yml` → 只推 tag，
  然后查一次确认（查到就报 `release.yml 已建`，没查到就提示「约 1 分钟后按第 ④ 条确认」）；
  没有 workflow → 先 `GET /releases/tags/<tag>` 查一次，已存在就跳过，避免重复建
- 顺带把「有 workflow 的仓库脚本别抢活」写进 [UPDATING](./UPDATING.md) 第 6 步那张三条路的表

## 0.1.12 — 2026-10-28

**修 0.1.11 的 `release.mjs`：建 Release 那一步改走系统 `curl`，不用 node 的 fetch**

0.1.11 自己发布时暴露的：`push` 和 `tag` 都成功，到建 Release 报 `fetch failed` ——
node 的 https 栈在本机打 `api.github.com` 走不通（证书链），而系统 `curl` 走 schannel 正常。
后果是「tag 有了、Release 没有」的半截状态，正是这个脚本想防的东西。

- [`scripts/release.mjs`](./scripts/release.mjs) —— 建 Release 改成 `execFileSync("curl", …)`，
  token 从环境变量进、正文走 stdin（`--data-binary @-`）；失败时把 curl 的 stderr 打出来，
  不再吞成一句 `fetch failed`
- 顺带留了注释说明为什么这一步**故意不用 fetch** —— 上次就是「文档里记着、代码里忘了」

## 0.1.11 — 2026-10-28

**读完四个真实插件之后补的四块东西 —— 都是「它们每个都重写了一遍」的部分**

比对了 `magicrew-auth` / `officeace` / `loomy-auth` / `today` 与模板的代码分布：
模板的 `src/` 只有 78 行，真实插件是 1,397~3,683 行；模板 `index.mjs` 535 行，
最成熟的那个（magicrew）只有 80 行。差的不是钩子，是**钩子下面那一层**。

- **新增 [`scripts/release.mjs`](./scripts/release.mjs)** —— 一键发布：体检六项（版本 / CHANGELOG 有该版本 / 工作区干净 / 在默认分支 / 不落后远端 / tag 未被占）→ push → tag → 建 Release，最后把第 7 步的四条验证命令打印出来。默认只预演，`--yes` 才动手；`--npm` 连 npm 一起发。**它故意不替你做第 0~3 步**（写 CHANGELOG / bump / pack 预演 / 提交）—— 那四步要人判断，而且体检会把它们当输入检查
- **新增 [`src/api.mjs`](./src/api.mjs)** —— `headersFor` / `read` / `get` / `asModelError` / `asSignInExpired`。四个插件 4/4 都有这个文件，因为**错误语义只该在一处定义**：401 是登录失效（整个账号停）、404 是模型不可用（只影响这次），混用一次就打死一个账号
- **新增 [`src/models.mjs`](./src/models.mjs)** —— `isUsable` / `priceOf` / `buildModels` / `defaultEntry`。把「部分成功三态」写成代码：整个接口失败 → 退回快照；接口成功但单条缺价格 → 不列；登录失效 → 抛 `signIn: "expired"`。`free` 按厂商声明三分支，不从 `rate` 反推
- **新增 [`src/chat.mjs`](./src/chat.mjs)** —— `passThrough` / `withUsage` / `singleShotToSSE` / `normalizeUsage`。流式三坑：不要读干流、流式必须带 `stream_options.include_usage`、magpie 不接受 `stream:false`
- **新增 [`tests/semantics.test.mjs`](./tests/semantics.test.mjs)** —— 16 条语义锁（`node --test tests/`）。`check.mjs` 查形状，这一份查语义：上面三块的错法全都「不报错」，只能靠它拦
- [AGENTS](./AGENTS.md) —— 坑表补 3 条（按账号落盘、三态降级、index 只装配），新增「五、长大之后：从单文件到 `src/`」：给出四个真实插件的 index/src/tests 实测行数，和「什么时候该搬」的判据
- [UPDATING](./UPDATING.md) —— 第 6 步改成三条路（`release.mjs` / workflow / 手工）并给「什么时候该有 `release.yml`」的判据；「四、更新内容怎么写」补一条：每个版本末尾用 `> 起因：` 记为什么（它不进 Release 正文）

> 起因：读完四个真实插件后的对比。通用件不是钩子，是 `api` / `models` / `chat` 这三个文件
> 加一份语义测试 —— 四个仓库里每一个都独立重写了一遍，而且每一份都踩过同样的坑。

## 0.1.10 — 2026-10-28

- **新增 [AGENTS.md](./AGENTS.md)** —— 给 AI 执行者的入口：按「你在哪一步」给阅读顺序（开工 / 写钩子 / 交付 / 发版 / 用户说没更新），外加 15 条会静默出错的坑（症状 → 判据 → 出处）。派生仓库直接带走
- **新增 [CHECKLIST.md](./CHECKLIST.md)** —— 两张勾选表：A 表代码交付前 13 项（`check.mjs` 查不到的：钩子语义、`usage.used`、`free` 不从 rate 反推、上下文窗口实测、404 vs 401…），B 表发版前七步带命令与判据
- [README](./README.md) —— 「动手前先读这三份」改成**「必读四份」**，第四份是 `UPDATING.md`：它原来只出现在下面「目录」里，读完前三份就去写代码的人会漏掉发布
- [README](./README.md) —— 开头补一句：`git push` 只是发布七步里的第 4 步；「之后每一次更新」里的「六步」改正成**七步**（原来漏了 `npm pack --dry-run` 与 tag/Release 的完整对应）
- [UPDATING](./UPDATING.md) —— 开头加「不读这份的后果（真发生过）」：push 完所有命令都不报错，但 npm 上是旧版本、GitHub 写着「暂无发布版本」
- [README-TEMPLATE](./README-TEMPLATE.md) —— 「仓库里还该有什么」补 `AGENTS.md` / `CHECKLIST.md` 两行，并写明为什么这两份对 AI 执行者尤其重要
- [scripts/check.mjs](./scripts/check.mjs) —— 末尾输出加两行：把「脚本查不到的」指到 `CHECKLIST.md` 的 A / B 表。脚本绿了 ≠ 能发布

> 起因：`magpie-magicrew-auth` 0.3.14 发布时**只 push 没发 npm、没打 tag、没建 Release**，
> 而当时确实读过 README。根因不是「不知道有 `UPDATING.md`」，是它没进阅读路径 ——
> README 顶部的必读清单只有三份。整理目标是：**任何 AI 从这个仓库的任何入口进来，
> 都能在几分钟内知道「发布是七步，push 只是第 4 步」。**

## 0.1.9 — 2026-10-27

- **删掉 `src/self-register.mjs`** —— 插件不再往 `~/.cache/magpie/plugin-market.json` 写条目：那是 magpie 的文件，按包名 merge 会把 registry 条目盖掉（上游 review `magpie-community/plugins#399` 明确要求删）
- **新增 `registry-entry.json`** —— 要提交给 `registry.json` 的条目形状摆在这里，改四个字段即可
- [README](./README.md) —— 「卡片上的许可证和『源码』按钮」整节重写：载体是 registry 条目，不是本地缓存；「方式三」那段的「用自注册绕开审核」删掉
- [scripts/check.mjs](./scripts/check.mjs) —— ⑩ 从「读 index.mjs 里的 `REGISTRY_ENTRY`」改成「读 `registry-entry.json`」，另加一条静态检查：入口与 `src/` 里不准出现 `plugin-market.json` / `startSelfRegister`
- [README](./README.md)、[README-TEMPLATE](./README-TEMPLATE.md)、[UPDATING](./UPDATING.md)、[HOOKS](./HOOKS.md) —— 四处提到 `REGISTRY_ENTRY` 的地方跟着改

> 起因：OfficeAce 那份 PR 的 review。结论是插件对 magpie 的目录**只有读的份** —— 想改卡片上看到的东西，只能改 registry 条目。

## 0.1.8 — 2026-10-27

- [MULTI-PROVIDER](./MULTI-PROVIDER.md) —— 铁律 6 重写：卡片上那个「承载 X、Y」**不是 package.json 字段**，magpie ≥ 0.1.1744（`766356c`，issue #3902）从插件**注册的 provider 名**派生；草案里的 `magpie.carries` 从未随任何 magpie 发布。附「什么时候出现」与「名字带不带站点」的判据
- [HOOKS](./HOOKS.md) —— 九之三原来断言「第三方插件挣不到这个徽章」，改成派生规则：`servesBeside` 的四条行为、`moved` 与 `serves` 怎么拼成一个 chip、tooltip 只留给 `moved`
- [README](./README.md) —— 「数据字段」表那一行改成「没有字段」；会过期的「24 项规定」换成脚本自己报的总数
- [scripts/check.mjs](./scripts/check.mjs) —— 撤掉 `magpie.carries` 的 4 条形状检查，换成 1 条：写了这个已作废的字段就警告，提示删掉

> 起因：issue #3902。上游没走「包里自己声明」（option 1），选了「从注册的 provider 派生」（option 2）。
> 本仓库按 option 1 写的草稿（PR #1）随之作废；这一版记录的是上游**实际发布**的行为。
> 实测环境：magpie v0.1.1744 + windows/amd64 + magpie-magicrew-auth 0.3.8 的文件夹安装。

## 0.1.7 — 2026-10-27

- [README-TEMPLATE](./README-TEMPLATE.md) —— **模型段改版**：开头写发行商（`DeepSeek / GLM / GPT`），不写「支持 N 个模型」；表格只留各家最新 / 热门一两行，全量交给 `magpie plugin list`
- [README-TEMPLATE](./README-TEMPLATE.md) —— 硬规则加第 8 条（发行商而非数量）；反例对照补「模型数量」与「整表贴满」两行；「完整实例」注明 loomy 的模型段是旧写法，以本模板为准
- [README](./README.md) —— 「写 README」摘要同步这条规则；「README.md 写清四件事」把「有哪些模型」改成「支持哪几家发行商」
- [HOOKS](./HOOKS.md) 第十节 —— 「README 写清四件事」第 4 条改成「支持哪几家发行商，各家只列最新 / 热门」，并写明别写「支持 N 个模型」的理由

## 0.1.6 — 2026-10-27

- **分清三个名字**（这是个真混淆过的地方）：`package.json` 的 `name` → 插件卡片标题；
  `config.provider[id].name` → 供应商列表那一行；`REGISTRY_ENTRY.name` → 市场条目显示名，**不是**卡片标题；
  仓库名只进链接
- [HOOKS](./HOOKS.md) 九之二 —— 加「先把三个名字分清」对照表 + `magpie-magicrew-auth` 的实例
- [MULTI-PROVIDER](./MULTI-PROVIDER.md) / [README](./README.md) —— 改正两处把供应商名写成「卡片标题」的注释

## 0.1.5 — 2026-10-27

- **图标规则落实成代码**，不再只躺在文档里：模板 `package.json` 的 `magpie.icon` 直接带一份可用的 data URI，`index.mjs` 的 `auth.icon` 用同一份，并在注释里写明「两处各管一个位置，缺一份就有灰方块」
- [HOOKS](./HOOKS.md) —— 新增「插件自己的图标：`magpie.icon`」：`iconOf` 管供应商卡片，`InstalledIcon` 只管**插件卡片**，`auth.icon` 到不了后者；附源码与「只写一处会灰在哪」的对照表
- [HOOKS](./HOOKS.md) —— 新增「九之三、卡片上的徽章从哪来」：`供应商 / Request hook / 中间件 / 页面` 是插件挣得到的，**`承载 {names}` 挣不到** —— `provider.MovedOnto` 只遍历 magpie 自己的内置订阅（当前 19 个），不在清单里的产品永远返回空。附源码，避免下一个人再去试
- 遵守[最小交付面](./README.md#最小交付面)：只对齐声明，不加脚本、不加钩子、不碰运行时

## 0.1.4 — 2026-10-27

- **新增 [MULTI-PROVIDER.md](./MULTI-PROVIDER.md)** —— 单插件多供应商：magpie 认「具名导出」的机制、`makePlugin(SITE)` 骨架、五条铁律（provider id 不改 / `auth` 里不存站点 / 图标名字要分开 / 站点差异集中声明 / 未登录别给假模型）、模型目录改用快照 + 实时拉、反例对照、验证清单、registry 登记
- [README](./README.md) —— 「动手前先读这两份」改成三份，目录加「单插件多供应商」一行
- [HOOKS](./HOOKS.md) —— 开头补一条指向 MULTI-PROVIDER.md：多供应商时 `auth` 里不能再存站点字段
- 参考实现：[MYCF711/magpie-magicrew-auth](https://github.com/MYCF711/magpie-magicrew-auth)（两站）、`opencode-workbuddy-auth`（两站）、`opencode-qoder-auth`（四站）

## 0.1.3 — 2026-10-26

- **新增 [UPDATING.md](./UPDATING.md)** —— 更新途径：magpie 的两条检测路径（npm 源比 `version`、git 源比默认分支 HEAD 的 commit）、发版六步、CHANGELOG 规矩、发版前清单
- **新增本文件** —— 更新记录从这一版起逐条记
- [README](./README.md) —— 目录与「怎么发布」指向 UPDATING.md
- [README-TEMPLATE](./README-TEMPLATE.md) —— 文件清单加 `CHANGELOG.md`，骨架末尾加一行更新记录路标
- [HOOKS](./HOOKS.md) —— 新增「九之二、插件名」：卡片标题来自 `plugins/package.json` 的依赖键名（附 `plugin.Name()` 源码、改名三步、以及 `add` / `update` 会覆盖手改键名这条陷阱）
- [HOOKS](./HOOKS.md) —— 「卡片上的其他文字来自哪」补上「版本后面那串 = 已装 commit 短 sha（只有 git 源有）」，并说明它同时解释了 git 源为什么按 commit 判断更新
- **新增 [.github/workflows/release.yml](./.github/workflows/release.yml)** —— 推 `v*` tag 就用仓库自己的 token 把本文件里该版本的条目建成 GitHub Release（正文与 CHANGELOG 同源）
- **UPDATING.md 补「卡片标题」一节** —— **在仓库里改 `name` 才是正路**，`add` / `update` 都不会重置；手改依赖键只是已发布插件的兜底（三处同步：`package.json` / `bun.lock` / `node_modules`）
- [UPDATING.md](./UPDATING.md) —— 再补一节「git 源想要大写标题、npm 又要能发」：发布时用脚本临时换 `name`（实测：打包出来是小写包名，跑完自动还原），两个来源各得其所、npm 那边包名不变
- [UPDATING.md](./UPDATING.md) —— 补上这条路的**端到端实测**：改 `name` 后 `plugin rm` + `add`，全程不碰文件，装出来的依赖键就是 `OfficeAce`，`bun.lock` 的值首段也变成包名（officeace / loomy 各验一次）
- [README](./README.md) —— 「怎么发布 → npm」原来只写裸跑 `npm publish`，补上「显示名与包名不同的插件走 `npm run publish:npm`」；[README-TEMPLATE](./README-TEMPLATE.md) 的安装骨架与 [HOOKS](./HOOKS.md) 的改名说明同步改掉过时说法
- `package.json` —— `files` 带上 `UPDATING.md` 与 `CHANGELOG.md`

## 0.1.2 及更早

早于本文件的引入，记录见 `git log --oneline`。
