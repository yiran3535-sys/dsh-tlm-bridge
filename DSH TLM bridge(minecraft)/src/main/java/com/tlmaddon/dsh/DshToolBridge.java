package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.LLMCallback;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.MaidAIChatManager;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMClient;
import com.github.tartaricacid.touhoulittlemaid.entity.passive.EntityMaid;
import net.minecraft.server.level.ServerPlayer;

import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 一次 DeepSeek Harness 对话的上下文（女仆、聊天管理器、回调、玩家），供 dsh 端调回来的工具调用使用。
 * <p>
 * 同一时刻只保留最近一次进行中的对话：桥接插件对同一会话有 busy 保护，单机单人也够用。
 */
public final class DshToolBridge {
    private DshToolBridge() {
    }

    public static final class Session {
        public final EntityMaid maid;
        public final MaidAIChatManager manager;
        public final LLMCallback callback;
        public final LLMClient client;
        public final ServerPlayer player;
        public final AtomicBoolean stopped = new AtomicBoolean(false);

        Session(EntityMaid maid, MaidAIChatManager manager, LLMCallback callback, LLMClient client, ServerPlayer player) {
            this.maid = maid;
            this.manager = manager;
            this.callback = callback;
            this.client = client;
            this.player = player;
        }
    }

    private static final AtomicReference<Session> CURRENT = new AtomicReference<>();

    public static Session begin(EntityMaid maid, MaidAIChatManager manager, LLMCallback callback, LLMClient client, ServerPlayer player) {
        Session session = new Session(maid, manager, callback, client, player);
        CURRENT.set(session);
        return session;
    }

    public static void end(Session session) {
        if (session == null) {
            return;
        }
        session.stopped.set(true);
        CURRENT.compareAndSet(session, null);
    }

    public static Session current() {
        return CURRENT.get();
    }
}
