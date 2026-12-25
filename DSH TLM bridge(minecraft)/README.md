# DSH TLM bridge（tlm_dsh）

《车万女仆》1.5.3（Forge 1.20.1）附加模组：新增 **DSH TLM bridge** 聊天站点，将玩家消息转发到 dsh 中选定的本机会话，并把回复显示为女仆气泡。可选启用女仆工具，让模型查询游戏状态或切换女仆行为。

选中这个站点后，**模组只负责发送和接收信息**：

- 玩家说的话 → 原样发给 DeepSeek Harness 里绑定的那个会话；
- 会话这一轮结束后最后一段文字回复 → 带回来显示成女仆的聊天气泡（如果开了 TTS 也可以照常朗读）。

车万女仆自身的以下设置在这条链路里**全部不生效**：

- 每玩家 token 上限（`MAX_TOKENS_PER_PLAYER`）与 token 计数；
- 历史摘要 / 上下文压缩（`HistorySummaryManager`、`max_history_tokens` 等）；
- 角色设定（人设、默认设定、自定义设定）、历史对话上下文、技能 / 工具定义、游戏上下文注入；
- 未设置角色时的「自动生成设定」流程。

仍保留的：全局 AI 开关（`llm_enabled`）、玩家消息与助手回复记入女仆 AI 聊天历史（可在历史界面查看/清空）、
「思考中」气泡、回复气泡、TTS。

## 环境要求

| 组件 | 版本 |
|---|---|
| Minecraft | 1.20.1 |
| Forge | 47.3.0（`versionRange=[47.3.0,)`） |
| 车万女仆（touhou_little_maid） | 1.5.3 Forge 1.20.1（`[1.5.3,)`） |
| DeepSeek Harness（dsh） | 0.2.2-rc.5 |
| dsh 插件 | `dsh-tlm-bridge`（见本仓库 `dsh-tlm-bridge/`） |

## 安装

1. 把 `dsh-tlm-bridge/` 目录安装进 DeepSeek Harness（见该目录的 README），并在
   **设置 → 插件 → dsh-tlm-bridge** 里选择一个要接通的会话。
2. 把构建出的 `tlm_dsh-0.2.1.jar`（`build/libs/` 或 `dist/`）放进 Minecraft 的 `mods/` 目录。

## 使用

1. 进入游戏后打开女仆的 AI 聊天设置（女仆 AI 聊天界面右上角的站点下拉，或
   `设置 → AI 聊天 → LLM 站点` 列表），能看到新增的站点 **DeepSeek Harness**（默认启用）。
2. 在女仆 AI 聊天界面的站点下拉里选择 `deepseek_harness`（界面里显示为站点 ID），模型选 `*`（无模型概念）。
3. 之后直接和女仆说话即可：消息走 DeepSeek Harness 会话，回复显示为女仆气泡。

### 修改桥接地址（可选）

站点配置写在 `config/touhou_little_maid/sites/llm.json` 的 `deepseek_harness` 项里，首次启动时由模组自动生成默认项：

```json
"deepseek_harness": {
  "id": "deepseek_harness",
  "api_type": "deepseek_harness",
  "enabled": true,
  "icon": "tlm_dsh:textures/gui/ai_chat/deepseek_harness.png",
  "url": "http://127.0.0.1:17870",
  "headers": {}
}
```

`url` 填 `dsh-tlm-bridge` 独立端口的根地址（默认 `http://127.0.0.1:17870`，模组会自动追加 `/send`）。
如果改了插件的端口，把这里改成相同端口并重启游戏即可（服务端启动时会读取此文件）。

> 说明：该站点不是 OpenAI 兼容站点，所以车万女仆的站点编辑界面不会为它打开编辑框（点编辑无反应），
> 启停开关、在女仆聊天界面里选择站点都正常；要改地址直接改 `sites/llm.json`（`api_type` 字段不要删）。
> 若从列表里删除了它，下次服务端启动会自动恢复默认项。

## 工作原理

- `DshExtension`（`@LittleMaidExtension` + `ILittleMaid#registerAIChatSerializer`）向车万女仆注册
  新的 LLM 站点类型 `deepseek_harness`，车万女仆初始化站点时自动加入默认站点并写入 `llm.json`。
- `DshSite` 实现 `LLMSite`，`DshClient` 实现 `LLMClient`：`POST {url}/send`，JSON
  `{ "text", "maid", "player", "timeoutMs": 180000 }`，返回 `{ "ok": true, "text": "..." }` 或
  `{ "ok": false, "code", "error" }`。
- `MaidAIChatManagerMixin` 在 `MaidAIChatManager#chat` 开头注入：当 `getLLMSite()` 是 `DshSite` 时，
  取消原方法并改走 `DshChatHandler#handleChat`，从而跳过 token 上限检查、摘要压缩与上下文构建。
- 回复到达后交给车万女仆原有的 `LLMCallback#onSuccess(new ResponseChat(text, text))`，
  所以气泡、TTS、历史记录等表现与内置站点一致。

## 从源码构建

需要 JDK 17 与 Gradle 8.1+（或使用 Forge MDK 的 wrapper）：

```bash
JAVA_HOME=/path/to/jdk17 gradle jar
```

产物：`build/libs/tlm_dsh-0.2.1.jar`（已 reobf 为 SRG 名称，可直接放进生产环境 mods 目录）。
`libs/touhoulittlemaid-1.5.3-forge+mc1.20.1.jar` 仅作编译期依赖，不会打进成品。

## 车万女仆函数（工具）

- 每次 `/send` 额外带上 `tools`（工具 schema 数组）、`prompt`（函数提示词）、`context`（`<context>…</context>` + 原话）。
  是否真正启用由 dsh 插件的 `toolsEnabled` 开关决定；开关关闭时插件忽略它们，消息保持玩家原话。
- 暴露给 dsh 的工具（取自 `ToolRegister`，定义即 TLM 自己的 `ITool#summary` / `parameters`）：
  `use_skill`、`query_game_context`、`switch_follow_state`、`switch_work_task`、`switch_schedule`、`switch_sit`。
  `query_minecraft_wiki` 需要再嵌套一次 LLM 总结，会话正忙时无法做，暂未暴露；
  `use_skill` 对知识型技能直接返回技能正文 + 对应语言参考资料（不做 grounded 总结）。
- 执行回路：模组在 `/send` 进行期间用 `POST {url}/tool-poll` 长轮询桥接插件，取到 dsh 发起的工具调用后在服务端线程
  用工具自带的 codec 解析参数、调用 `ITool#onCallAsync`，从回调新增的 tool 消息里取结果，`POST {url}/tool-result` 回传。
  桥接插件对不支持的旧版会返回 404，模组自动停止轮询。
- 函数提示词原文取自 TLM 1.5.3 `StringConstant.FULL_SETTING` 中与工具/技能相关的段落（见 `DshTools.PROMPT_TEMPLATE`），
  `${owner_name}` / `${available_skills}` 由模组按当前女仆与已加载技能替换。