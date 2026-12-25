package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.ChatClientInfo;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.LLMCallback;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.MaidAIChatManager;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMMessage;
import com.github.tartaricacid.touhoulittlemaid.config.subconfig.AIConfig;
import com.google.common.collect.Lists;
import net.minecraft.ChatFormatting;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;

import java.util.List;

/**
 * 选中 DeepSeek Harness 站点时的聊天入口（取代 {@code MaidAIChatManager#chat} 的原始流程）。
 * <p>
 * 旁路掉的内容：
 * <ul>
 *     <li>玩家级 token 上限检查（{@code MAX_TOKENS_PER_PLAYER}）与 token 计数；</li>
 *     <li>基于 token 的历史摘要压缩（{@code HistorySummaryManager#tryCompressBeforeChat}）；</li>
 *     <li>角色设定 / 历史消息 / 工具定义 / 游戏上下文等一切车万女仆侧上下文构建；</li>
 *     <li>未设置角色时的自动生成设定流程。</li>
 * </ul>
 * 保留下来的内容：全局 AI 开关（{@code LLM_ENABLED}）、玩家消息写入女仆聊天历史、
 * 「思考中」气泡、回复气泡 / TTS / 助手回复写入历史。真正的思考与上下文由 DeepSeek Harness 会话自己负责。
 */
public final class DshChatHandler {
    private DshChatHandler() {
    }

    public static void handleChat(MaidAIChatManager manager, String message, ChatClientInfo clientInfo, ServerPlayer sender) {
        if (!(manager.getLLMSite() instanceof DshSite dshSite)) {
            return;
        }
        if (!AIConfig.LLM_ENABLED.get()) {
            sender.sendSystemMessage(Component.translatable("ai.touhou_little_maid.chat.disable").withStyle(ChatFormatting.RED));
            return;
        }
        manager.chatLanguage = clientInfo.language();
        manager.addUserHistory(message);

        // 只把玩家这句话交给站点客户端；不带任何车万女仆的系统设定、历史与工具
        List<LLMMessage> messages = Lists.newArrayList(LLMMessage.userChat(manager.getMaid(), message));
        LLMCallback callback = new LLMCallback(manager, messages);
        dshSite.client().chat(callback);
    }
}