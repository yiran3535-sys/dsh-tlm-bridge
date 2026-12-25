package com.tlmaddon.dsh.mixin;

import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.ChatClientInfo;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.MaidAIChatManager;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMSite;
import com.tlmaddon.dsh.DshChatHandler;
import com.tlmaddon.dsh.DshSite;
import net.minecraft.server.level.ServerPlayer;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * 在 {@code MaidAIChatManager#chat} 的最开头插一脚：
 * 当女仆选中的 LLM 站点是 DeepSeek Harness（{@link DshSite}）时，直接走 {@link DshChatHandler}，
 * 取消原方法——原方法里的 token 上限检查、摘要压缩、设定构建等全部不再执行。
 * <p>
 * 目标类来自《车万女仆》模组本体，运行期不会被 SRG 重映射，所以整个 Mixin 都用 {@code remap = false}。
 */
@Mixin(value = MaidAIChatManager.class, remap = false)
public class MaidAIChatManagerMixin {
    @Inject(method = "chat", at = @At("HEAD"), cancellable = true, remap = false)
    private void tlmDsh$routeToDeepSeekHarness(String message, ChatClientInfo clientInfo, ServerPlayer sender, CallbackInfo ci) {
        MaidAIChatManager self = (MaidAIChatManager) (Object) this;
        LLMSite site = self.getLLMSite();
        if (site instanceof DshSite) {
            DshChatHandler.handleChat(self, message, clientInfo, sender);
            ci.cancel();
        }
    }
}