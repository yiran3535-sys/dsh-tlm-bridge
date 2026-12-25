package com.tlmaddon.dsh;

import com.mojang.logging.LogUtils;
import net.minecraftforge.fml.common.Mod;
import org.slf4j.Logger;

/**
 * 《车万女仆》× DeepSeek Harness 附加模组入口。
 * <p>
 * 本模组给车万女仆的 AI 聊天增加一个 {@code deepseek_harness} 站点：
 * 选中该站点后，模组只负责把玩家的话发给本机 DeepSeek Harness（dsh-tlm-bridge 插件），
 * 再把会话的回复带回来——车万女仆自身的 token 上限、上下文压缩、角色设定等都不再生效。
 */
@Mod(TlmDshMod.MOD_ID)
public class TlmDshMod {
    public static final String MOD_ID = "tlm_dsh";
    public static final Logger LOGGER = LogUtils.getLogger();

    public TlmDshMod() {
        LOGGER.info("DSH TLM bridge add-on loaded (site id: {})", DshSite.API_TYPE);
    }
}