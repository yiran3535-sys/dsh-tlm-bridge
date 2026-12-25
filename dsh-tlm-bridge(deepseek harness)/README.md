# dsh-tlm-bridge

DeepSeek Harness（dsh 0.2.2-rc.5）插件 **dsh-tlm-bridge**：在 dsh 中选择会话，即可让 Minecraft《车万女仆》通过本机连接与其对话；也可按需启用女仆工具。

- 在 **设置 → 插件 → dsh-tlm-bridge** 的详情页里选择要接通的会话；
- 插件在本机回环地址监听一个独立端口（默认 `127.0.0.1:17870`），只负责：
  收到模组发来的一句话 → 投给绑定会话（`agent.followup`）→ 等这一轮结束 → 把最后一段文字回复带回去；
- 也可以直接在浏览器打开 `http://127.0.0.1:17870/` 用备用页面选择会话。

## 安装

dsh 桌面版的 profile 目录在 `%USERPROFILE%\.dsh\profiles\desktop`。以 0.2.2-rc.5 为例：

1. 把本目录复制到 `%USERPROFILE%\.dsh\plugins\dsh-tlm-bridge`（或者留在任意位置，下面链接指向那里即可）。
2. 在 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\` 下建立指向该目录的 Junction：
   ```powershell
   New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-tlm-bridge" -Target "$env:USERPROFILE\.dsh\plugins\dsh-tlm-bridge"
   ```
3. 编辑 `%USERPROFILE%\.dsh\profiles\desktop\package.json`（改前先备份）：
   - 在 `dsh.profile.bundles` 数组末尾加入 `"dsh-tlm-bridge"`；
   - 在 `dependencies` 里加入 `"dsh-tlm-bridge": "link:C:/Users/admin/.dsh/plugins/dsh-tlm-bridge"`（路径换成实际目录，正斜杠）。
4. 不需要改 profile 的 `cordis.patch.yml`：本目录自带的 `cordis.patch.yml` 就是 bundle patch，DSH 会按 `package.json` 里的 `dsh.bundle.patch` 自动插入插件行（默认 `port: 17870` 等）。
5. DSH 桌面版运行中会通过 HMR 监听 `package.json` 的 bundles 变化并热加载本插件（无需重启；若没生效再重启一次 DSH）。
   打开 **设置 → 插件 → dsh-tlm-bridge**，面板里会显示模组端口 `http://127.0.0.1:17870 ✓` 和会话列表；
   点选一个会话后点 **保存** 即可（也可以直接打开 `http://127.0.0.1:17870/` 用备用页面选择）。

> 设置保存在 `%USERPROFILE%\.dsh\dsh-tlm-bridge\settings.json`（`DSH_HOME` 存在时为 `$DSH_HOME\dsh-tlm-bridge`），
> 优先级高于 `cordis.patch.yml` 里的 `config`。日志在同目录 `bridge.log`。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `17870` | 给模组连接的端口，只监听 `127.0.0.1`；`0` = 关闭独立端口 |
| `sessionId` | `''` | 绑定的会话 ID；留空等待在设置页选择 |
| `prefix` | `''` | 发给会话的文本前缀模板，支持 `{maid}` `{player}` `{text}`；留空 = 原样发送。模板不含 `{text}` 时会自动把原文附在后面 |
| `replyTimeoutMs` | `180000` | 等待一轮回复的超时（5000 ~ 3600000 毫秒），超时返回 504 |
| `toolsEnabled` | `false` | **车万女仆函数（工具）开关**。开启后把模组送来的工具注册进 dsh（`ctx.tools.register`），并把车万女仆的函数提示词注入系统提示词（`ctx.systemPrompt.section`）；关闭立即撤销 |

## 给模组用的 HTTP 接口（`127.0.0.1:port`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ ok, app, version, bound, sessionId, title, port, toolsEnabled, toolsRegistered }` |
| GET | `/sessions` | 可选会话列表（已过滤空会话与子代理会话，按最近活动排序） |
| POST | `/bind` | body `{ "sessionId": "..." }`，空串 = 解绑；`Content-Type: application/json` |
| POST | `/send` | body `{ "text", "maid"?, "player"?, "timeoutMs"?, "context"?, "tools"?, "prompt"? }`，等本轮结束返回 `{ ok:true, text, turnReason, elapsedMs }` 或 `{ ok:false, code, error }` |
| POST | `/tool-poll` | 模组长轮询取走待执行的工具调用：body `{ "timeoutMs"? }` → `{ ok:true, call: { id, name, arguments } \| null }` |
| POST | `/tool-result` | 模组回传工具执行结果：body `{ "id", "ok": true, "result" }` 或 `{ "id", "ok": false, "error" }` |
| POST | `/tools` | 备用页面的函数开关：body `{ "enabled": true \| false }` |
| GET | `/` | 浏览器用的会话选择页 |

`/send` 错误码：`no_session`(409) 未绑定、`empty_text`(400)、`session_unavailable`(404)、
`turn_error`(502) 会话回合出错、`empty_reply`(502) 本轮没有文字回复、`timeout`(504)、`no_service`(503)。

## 车万女仆函数（工具）

- 模组每次 `/send` 都会带上 `tools`（6 个工具的 name/description/parameters JSON Schema）、`prompt`（车万女仆的函数提示词）
  和 `context`（`<context>…</context>` 游戏状态快照）。插件会把目录缓存到 `%USERPROFILE%\.dsh\dsh-tlm-bridge\tools-cache.json`，
  开关打开时即使还没收到新消息也能用上次的目录注册。
- 开关（`toolsEnabled`）在设置页是一个复选框，默认关。打开时：
  - 对目录里的每个工具调用 `ctx.get('tools').register({ name, description, parameters, output, execute })`；
  - 用 `ctx.get('systemPrompt').section({ name: 'tlm:maid-tools', order: 500, text: prompt, interpolate: false })` 注入函数提示词；
  - 之后 `/send` 的文本改用模组送来的 `context`（`<context>…</context>` + 玩家原话），和函数提示词里的约定一致。
- 工具执行：模型调用工具 → `execute(args)` 把调用放进队列等模组来取 → 模组 `POST /tool-poll` 取走、在 Minecraft 主线程执行、
  `POST /tool-result` 回传 → `execute` 返回结果文字给模型。整条链路只由模组发起连接，模组不需要额外开端口。
  一轮 `/send` 结束时（或超过 30 秒没回传）工具调用会报错给模型，不会卡死。

安全：只监听 `127.0.0.1`；带 `Origin` 且 Host 不一致的请求返回 403；POST 必须 `Content-Type: application/json`
（浏览器跨站无法不经预检直接发送）。

## 实现要点（dsh 0.2.2-rc.5）

- 会话列表：`ctx.get('sessionController').list({}, signal)`，标题取 `session.projections.values.title`；
- 投递：`sessionController.resolveAgent(sessionId)` → `agent.followup(userMessage)` → `sessions.flush(agent.session)`
  （冷会话会被自动恢复；消息 `source.kind = 'tlm-dsh-bridge'`，`id` 为 UUID）；
- 收回复：`ctx.on('session/event', …)`——
  `user/message` 且 `data.id` 等于我们投出的消息 id 时标记本轮开始；
  之后收集 `assistant/message` 里的 `text` 块（取最后一段非空文字）；
  `turn/end` 时结束并把结果交给等待中的 `/send`；
- 设置页 API 通过 `ctx.get('webServer').register({ kind:'prefix', path:'/dsh-tlm-bridge', handler })` 注册，
  浏览器半侧 `client.js` 注册到 `plugins.bundle.config` slot；
- 不 import 任何 `@deepseek-ai/*` 包，只用 `ctx.get(...)` 拿公开服务。

## 离线自测

```bash
node test/mock-test.mjs
```

用假的 `sessionController` / `session/event` 事件流验证 `/health`、`/sessions`、`/bind`、`/send`
（正常往返、前缀模板、错误回合、空回复、超时）以及设置页 API 与浏览器选择页；
另有一组用例用假的 `tools` / `systemPrompt` 服务验证车万女仆函数：目录接收与缓存、开关注册/撤销、
`/tool-poll` → `/tool-result` 回传、失败回传、`<context>` 前缀只在开启函数时生效。