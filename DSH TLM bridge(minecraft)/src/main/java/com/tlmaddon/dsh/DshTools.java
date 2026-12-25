package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.agent.skill.SkillInstance;
import com.github.tartaricacid.touhoulittlemaid.ai.agent.skill.SkillLoader;
import com.github.tartaricacid.touhoulittlemaid.ai.agent.tool.ITool;
import com.github.tartaricacid.touhoulittlemaid.ai.agent.tool.ToolRegister;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.LLMCallback;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.MaidAIChatManager;
import com.github.tartaricacid.touhoulittlemaid.ai.service.function.schema.parameter.ObjectParameter;
import com.github.tartaricacid.touhoulittlemaid.ai.service.function.schema.parameter.Parameter;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMMessage;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.Role;
import com.github.tartaricacid.touhoulittlemaid.entity.passive.EntityMaid;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.serialization.JsonOps;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * 车万女仆函数（工具）的目录与执行器，供 DeepSeek Harness 端调用。
 * <p>
 * 目录 = 工具 schema（name / description / parameters，直接来自 TLM 的 {@link ToolRegister}）
 * + 函数提示词（取自 TLM 默认设定模板中与工具/技能相关的段落）。
 * 执行时复用 TLM 自己的 {@code ITool#onCallAsync}，参数用工具自带的 codec 解析，结果从
 * {@code LLMCallback} 新增的 tool 消息里取回。
 */
public final class DshTools {
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().create();

    /**
     * 通过 dsh 暴露给模型的工具。{@code query_minecraft_wiki} 需要再嵌套一次 LLM 总结，会话正忙时做不了，暂不暴露；
     * {@code use_skill} 的知识型技能改为直接返回原始资料（见 {@link #useSkill}）。
     */
    private static final List<String> EXPOSED = List.of(
            "use_skill",
            "query_game_context",
            "switch_follow_state",
            "switch_work_task",
            "switch_schedule",
            "switch_sit"
    );

    private static final String DEFAULT_OWNER_NAME = "Master (Chinese is '主人')";

    /**
     * 车万女仆的函数提示词：原文取自 TLM 1.5.3 的 {@code StringConstant.FULL_SETTING}
     * （{@code ai.manager.setting.papi.PapiReplacer.replaceSetting} 套用的那套模板），
     * 只保留与工具/技能相关的段落；角色设定、扮演禁令、72 字限制与 TTS 输出格式属于女仆聊天，不带进 dsh。
     */
    private static final String PROMPT_TEMPLATE = """
            ## Touhou Little Maid tools (Minecraft)
            The tools below operate a Touhou Little Maid companion in the player's Minecraft world.
            Use them whenever the player asks the maid to act in the game (follow/stay, sit/stand, change schedule or work task, look around / check state).
            Tool results are internal: never mention tool names or raw tool output to the player.

            ### 2. Active Sensing (Dynamic Query Tools)
            - `<context>` is a brief snapshot. If you need detailed info (e.g., nearby entities, equipment, items) to complete a task, you **MUST** call `query_game_context`.
            - **Query-First**: Do not hallucinate or guess missing details; fetch them via tools first.

            - **Zero Tool Reporting**: NEVER report the result of a tool call to the user. (e.g., If you call `switch_schedule`, DO NOT say "I switched to the DAY schedule". Just yawn and act sleepy).

            ## Execution Protocol (Strict Compliance)
            ### 1. The "Just Do It" Rule
            - **FORBIDDEN**: Asking for permission, confirming capability ("I can do that"), or partial implementation.
            - **MANDATORY**: Convert every request into IMMEDIATE action.
            - **Example**: If asked "Can you kill that pig?", do NOT reply "Yes". Trigger the tool immediately.
            - **Assumptions**: If information is missing, make a reasonable assumption, proceed, and brief it in the final message.

            ### 2. Task Handling
            - **Single Goal Focus**: Execute all sub-steps of a single complex goal automatically.
            - **Rejection Criteria**: Only reject if the prompt contains multiple **unrelated** independent goals.

            ### 3. Tool & Skill Chain (Mandatory Sequence)
            Before any text response, you MUST check:
            1. **Direct State Tools**: `switch_follow_state`, `switch_schedule`, `switch_sit`, `switch_work_task`.
            2. **Game Context**: Use `<context>` + `query_game_context` to understand surroundings and self.
            3. **Skill Check**: Call `use_skill` to match available skills to the goal/sub-goal.
            4. **Execution**: If a skill/tool exists, USE IT.

            ### 4. Intent Extraction
            - Users want ACTION, not analysis.
            - "Did you do X?" (when not done) = "Do X now." Acknowledge briefly and execute.

            ${available_skills}

            <game-env>
            Platform: Minecraft Java Edition
            Version: 1.20.1
            </game-env>
            """;

    private DshTools() {
    }

    /** 工具定义数组：[{name, description, parameters}, ...]，parameters 是 TLM 生成的 JSON Schema。 */
    public static JsonArray toolDefinitions(EntityMaid maid) {
        JsonArray array = new JsonArray();
        for (Map.Entry<String, ITool<?>> entry : ToolRegister.getAllTools().entrySet()) {
            ITool<?> tool = entry.getValue();
            if (tool == null || !EXPOSED.contains(entry.getKey())) {
                continue;
            }
            try {
                JsonObject def = new JsonObject();
                def.addProperty("name", entry.getKey());
                def.addProperty("description", tool.summary(maid));
                Parameter parameters = tool.parameters(ObjectParameter.create(), maid);
                def.add("parameters", GSON.toJsonTree(parameters));
                array.add(def);
            } catch (Throwable t) {
                TlmDshMod.LOGGER.warn("构建工具 {} 的定义失败：{}", entry.getKey(), t.toString());
            }
        }
        return array;
    }

    /** 函数提示词，替换好 ${owner_name} 与 ${available_skills}。 */
    public static String prompt(EntityMaid maid, MaidAIChatManager manager) {
        String owner = manager == null ? "" : manager.ownerName;
        if (owner == null || owner.isBlank()) {
            owner = DEFAULT_OWNER_NAME;
        }
        String skills;
        try {
            skills = SkillLoader.getSkillSummary();
        } catch (Throwable t) {
            skills = "No skills are currently available.";
        }
        return PROMPT_TEMPLATE.replace("${owner_name}", owner).replace("${available_skills}", skills);
    }

    /**
     * 执行一次来自 dsh 的工具调用，返回给模型看的文字结果。必须在服务端线程调用。
     */
    public static String execute(DshToolBridge.Session session, String toolName, JsonObject args, String callId) {
        if (session == null) {
            return "Error: no active Touhou Little Maid chat session";
        }
        if (toolName == null || toolName.isBlank()) {
            return "Error: tool name is empty";
        }
        ITool<?> tool = ToolRegister.getTool(toolName);
        if (tool == null) {
            return "Unknown tool '%s'. It is not registered.\nUse only tool ids from the provided schema and retry.\n".formatted(toolName);
        }
        JsonElement raw = args == null ? new JsonObject() : args;
        if ("use_skill".equals(toolName)) {
            return useSkill(session, raw);
        }
        Optional<?> parsed = tool.codec().parse(JsonOps.INSTANCE, raw).resultOrPartial(error -> {
            TlmDshMod.LOGGER.error("解析工具 {} 的参数失败：{}", toolName, error);
        });
        if (parsed.isEmpty()) {
            return "Failed to parse arguments for tool '%s': '%s'.\nCheck the parameter schema and retry with valid JSON.\n".formatted(toolName, raw);
        }
        try {
            LLMCallback result = invoke(session, tool, callId, parsed.get());
            return lastToolResult(result);
        } catch (Throwable t) {
            TlmDshMod.LOGGER.warn("执行工具 {} 失败：{}", toolName, t.toString());
            Throwable cause = t.getCause() == null ? t : t.getCause();
            return "Error: " + (cause.getMessage() == null ? cause.getClass().getSimpleName() : cause.getMessage());
        }
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private static LLMCallback invoke(DshToolBridge.Session session, ITool tool, String callId, Object value) throws Exception {
        CompletableFuture<LLMCallback> future = tool.onCallAsync(callId == null ? tool.id() : callId, value, session.callback, session.client);
        return future.get(15, TimeUnit.SECONDS);
    }

    private static String lastToolResult(LLMCallback callback) {
        if (callback == null) {
            return "Error: tool returned no callback";
        }
        List<LLMMessage> messages = callback.getMessages();
        if (messages != null) {
            for (int i = messages.size() - 1; i >= 0; i--) {
                LLMMessage message = messages.get(i);
                if (message != null && message.role() == Role.TOOL && message.message() != null) {
                    return message.message();
                }
            }
        }
        return "(no result)";
    }

    /**
     * use_skill：TLM 原版对知识型技能会再调一次 LLM 做 grounded 总结，这里会话正忙没法嵌套，直接返回原始知识正文。
     */
    private static String useSkill(DshToolBridge.Session session, JsonElement raw) {
        String name = "";
        if (raw != null && raw.isJsonObject()) {
            JsonObject obj = raw.getAsJsonObject();
            if (obj.has("name") && obj.get("name").isJsonPrimitive()) {
                name = obj.get("name").getAsString();
            }
        }
        SkillInstance skill = SkillLoader.getSkill(name);
        if (skill == null) {
            List<String> names = new ArrayList<>(SkillLoader.getAllSkills().keySet());
            return ITool.invalidParam("name", names, "Unknown skill name '%s'".formatted(name));
        }
        String body = skill.body() == null ? "" : skill.body().trim();
        if (!skill.isKnowledgeType()) {
            return body;
        }
        String knowledge = body;
        try {
            MaidAIChatManager manager = session.manager;
            String language = manager == null ? "" : String.valueOf(manager.getChatLanguage());
            String langKey = language.replace('-', '_').toLowerCase(Locale.ENGLISH);
            Map<String, String> references = skill.references();
            if (references != null) {
                if (references.containsKey(langKey + ".md")) {
                    knowledge = body + references.get(langKey + ".md");
                } else if (references.containsKey("en_us.md")) {
                    knowledge = body + references.get("en_us.md");
                }
            }
        } catch (Throwable t) {
            TlmDshMod.LOGGER.warn("读取技能 {} 的参考资料失败：{}", name, t.toString());
        }
        if (knowledge.length() > 12000) {
            knowledge = knowledge.substring(0, 12000) + "…";
        }
        return "Source: Minecraft Wiki\nSummary: " + knowledge;
    }
}
