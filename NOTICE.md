# NOTICE

本项目的部分**协议原语与工程模式**提炼自以下以 MIT 许可发布的项目。实现已改写为厂商无关的通用版本：
没有复制厂商域名、签名算法、登录页选择器、模型目录或额度表。

## 派生基线（MIT，逐字携带通用模块）

本插件由 **magpie-plugin-scaffold**（https://github.com/MYCF711/magpie-plugin-scaffold ，MIT，
Copyright (c) 2026 MYCF711 and contributors）派生。`src/` 下的通用工程模块
（`http.mjs`/`status.mjs`/`credential.mjs`/`store.mjs`/`quota.mjs`/`openai-sse.mjs`/`stream-reader.mjs`/
`usage-cache.mjs`/`refresh-lock.mjs`/`oauth-pkce.mjs`/`oauth-device.mjs`/`request-rewrite.mjs`/
`tool-schema.mjs`/`invite.mjs`/`invite-policy.mjs`/`invite-source.mjs`/`account-name.mjs`/
`browser-login.mjs`/`desktop-import.mjs`/`catalog-union.mjs`/`models-generic.mjs` 等）
以及 `AGENTS.md`/`HOOKS.md`/`CHECKLIST.md`/`ERROR-CODES.md`/`scripts/check*.mjs`/`scripts/privacy-scan.mjs`
直接携带自该脚手架，按 MIT 保留版权与许可。脚手架自身回收的社区来源见下文各节。

## DuMate 上游协议参考（MIT）

百度搭子（DuMate）协议事实（网关端点、Cookie 加密布局、序列化规则、token 链、
模型目录、推理映射、错误路由）参考并交叉验证了以下 MIT 仓库的公开实现：

- `makise2060/magpie-dumate-auth` — https://github.com/makise2060/magpie-dumate-auth
  （桌面多 profile 导入、Cookie 序列化、token 单飞、模型目录过滤与快照回退）
- `RanceLee233/dumate-rance` — https://github.com/RanceLee233/dumate-rance
  （跨平台路径、opencode.json 发现链、V4.1 推理映射）
- `R227BOUT/magpie-dumate` — https://github.com/R227BOUT/magpie-dumate
  （console redirect:"manual" + 3xx→expired 修正、错误路由测试矩阵）
- `DuanZGit/dumate-duanz` — https://github.com/DuanZGit/dumate-duanz
  （远程图片内联、积分分池语义；其推理回归未采用）
- `JieZhiF/dsh-dumate-provider` — https://github.com/JieZhiF/dsh-dumate-provider
  （web 端 token host、SSE/usage 形态）
- `httpdone/magpie-comate` — https://github.com/httpdone/magpie-comate
  （双端签到旁证）
- `Minatoxiaohu/agent-auto-signin`、`yamingmou/dumate-fork`（签到/本地后端接口旁证）

**上游 MIT 版权行（逐字保留，满足 MIT「保留版权与许可」义务）：**

```
magpie-dumate-auth / dumate-rance / magpie-dumate / dumate-duanz:
  MIT License  Copyright (c) 2026 magpie-plugin-dumate contributors
dsh-dumate-provider:  MIT License  Copyright (c) 2026 viola
magpie-comate:        MIT License  Copyright (c) 2026 Yuri Liu
agent-auto-signin:    MIT License  Copyright (c) 2026 Minatoxiaohu
dumate-fork:          MIT License  Copyright (c) 2026 yamingmou
magpie-officeace（邀请模式/解析链参考）: MIT License  Copyright (c) 2026 magpie-officeace contributors
```

上述各仓库的 **MIT 许可证全文**逐字携带于 `licenses/<repo>.LICENSE.txt`（含脚手架与 officeace），
满足 MIT「在全部副本或重要部分中保留版权声明与许可声明」的义务。

设备 ID 算法（`HMAC-SHA256(key=MachineGuid, msg="qianfan")`）与 Cookie 序列化规则
以官方客户端 `app.asar/build-ts-electron/utils/cookie.js`、`lib/crypto/cookie.js`、
`native/device_info.node` 的静态逆向与本机实测为准。

## 官方依赖文件（随包携带，未修改）

`vendor/` 内是百度官方客户端/CDN 的原样副本，**版权归百度所有**，不属于本项目的 MIT 许可范围；
仅为与官方客户端设备指纹/风控心跳保持兼容而原样携带，SHA256 见 `vendor/SHA256SUMS.txt`：

| 文件 | 来源 | 用途 |
|---|---|---|
| `vendor/device_info.node` | DuMate 1.0.100.585 `app.asar.unpacked/build-ts-electron/native/device_info.node`（137,688 字节） | N-API `deriveDeviceID()` 设备指纹派生（纯 Node 可加载） |
| `vendor/banti/banti_500d9b9f70.js` | 百度风控 CDN（原样） | banti 风控心跳载荷生成 |
| `vendor/banti/banti_5509821d85.js` | 百度风控 CDN（原样） | banti 风控心跳载荷生成 |

## magpie-community/plugins

- 仓库：https://github.com/magpie-community/plugins
- 许可：MIT
- 版权：Copyright (c) 2026 magpie-community contributors；`packages/codearts` 包内 LICENSE 另列
  Copyright (c) 2026 yuweihao17 / Sakura-Natsu，`packages/zen-free` 包内 LICENSE 另列
  Copyright (c) 2026 xiaozhou26。
- 吸收内容：
  - `packages/codearts`（https://github.com/magpie-community/plugins/tree/main/packages/codearts）：
    `parseSseEvents` / `completionFromChunks` / `foldAnswer` 的 SSE 折叠与 tool_calls 合并思路；
    `peekAnswer` 的 200 内嵌错误窥探与 replay 思路（`src/openai-sse.mjs`）；
    `createConcurrencyGate` 的并发闸参考（未直接采用）
  - `packages/zen-free`（https://github.com/magpie-community/plugins/tree/main/packages/zen-free）：
    `stream.mjs` 的 Chat accumulator、`tool-response.mjs` 的 `framesFrom` 帧解析、
    `TextDecoder(fatal, ignoreBOM)` 与 32 MiB 上限（`src/openai-sse.mjs`）
  - `packages/raccoon`（https://github.com/magpie-community/plugins/tree/main/packages/raccoon）：
    loopback OAuth 的 state 单值校验、Host 校验、单次回调与 CSP 处理（`src/oauth-pkce.mjs`）；
    refresh 单飞 + 60 秒回放（`src/refresh-lock.mjs`）
  - `packages/workbuddy`（https://github.com/magpie-community/plugins/tree/main/packages/workbuddy）：
    refresh 单飞 / 短回放结构（`src/refresh-lock.mjs`）
  - `packages/qoder`：参数先于名字到达的 tool_call 缓冲，以及流末无名调用不向外发送的边界（`src/openai-sse.mjs`）
  - `packages/raccoon`：签到前后账单按稳定 ID 求差、一次性奖励防双计（`src/checkin.mjs`）

## sabercomo/magpie-workbuddy-plus

- 仓库：https://github.com/sabercomo/magpie-workbuddy-plus
- 许可：MIT
- 吸收内容：Retry-After 秒数 / HTTP-date / 有界退避（`src/http.mjs`）；独立临时名、权限位与 `Intl` 时区日键（`src/store.mjs`）

## MYCF711 自有 MIT 插件

- `magpie-magicrew-auth` — https://github.com/MYCF711/magpie-magicrew-auth
  - `src/model-context.mjs`：查 `~/.cache/magpie/models.json` 的递归索引与 TTL 缓存模式（`src/model-context.mjs`）
  - `src/hooks/loader.mjs`：工具 schema 兼容改写（`walkSchema` 只走 schema 位置、非布尔 `additionalProperties` → `true`、删 `items:{}`、`items` 子树 union 摊平且不留空 schema）的思路与边界（`src/tool-schema.mjs`）
  - `src/key-store.mjs`：`renewOnce` 按 siteId + account 的并发去重（`src/refresh-lock.mjs`）
- `magpie-officeace` — https://github.com/MYCF711/magpie-officeace
  - `src/login.mjs`：`refreshOnce` 按 refreshToken 键控（`src/refresh-lock.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - `src/oauth.mjs`：`beginOAuth` / PKCE S256 / 127.0.0.1 随机端口回调（`src/oauth-pkce.mjs`）
- `magpie-loomy-auth` — https://github.com/MYCF711/magpie-loomy-auth
  - `tests/mount.test.mjs`：入口唯一函数导出 / 九钩子 / config / loader / usage 的挂载测试结构（`tests/mount.test.mjs`）
  - live models 按相同 id 继承静态能力、未知模型不套用第一条的边界（`src/models.mjs`）
- `magpie-cnb-auth` / `magpie-opc-auth`
  - 公共 HTTP 外壳、异构错误文本与保守 401/403 判定（`src/http.mjs`）；凭据读取、指纹与种类优先级（`src/credential.mjs`）
  - CNB 的 RFC 8628 设备码申请、轮询、slow_down 与刷新语义（`src/oauth-device.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - 只读 400/422 clone 的错误分类与 Response 改写、响应头失效处理（`src/status.mjs`）
- `magpie-intern-ai` — https://github.com/MYCF711/magpie-intern-ai
  - 无 zone 的厂商时间按显式 offset 解析（`src/quota.mjs`）
- `magpie-alysis-auth` — https://github.com/MYCF711/magpie-alysis-auth
  - live models 的已知 / 未知条目分支与能力继承边界（`src/models.mjs`）
- `magpie-wps-lingxi` — https://github.com/providers-aaaa/magpie-wps-lingxi（MIT，KevinFX-code and contributors）
  - 空闲超时只摘除等待者、在飞数据块进入队列且 done/error 可重放（`src/stream-reader.mjs`）；usage 旧值立即返回并后台单飞刷新（`src/usage-cache.mjs`）

以上项目的版权归各自作者所有，按 MIT 许可使用。本项目自身同样以 MIT 许可发布，完整许可正文见 `LICENSE`。
