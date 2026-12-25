package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.service.SerializableSite;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMClient;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMSite;
import com.mojang.serialization.Codec;
import com.mojang.serialization.codecs.RecordCodecBuilder;
import net.minecraft.resources.ResourceLocation;

import java.util.Map;

/**
 * DeepSeek Harness 站点（车万女仆扩展站点）。
 * <p>
 * 与内置站点在界面上完全一致：显示在站点列表里，可以启用/停用，并且在女仆 AI 聊天界面的站点下拉里选择。
 * 不同点：
 * <ul>
 *     <li>{@code url} 是 dsh-tlm-bridge 插件监听的本地回环地址（默认 {@code http://127.0.0.1:17870}），不需要 API Key；</li>
 *     <li>{@link DshClient} 只把玩家消息发给桥接服务并等待文字回复，不走 OpenAI 协议，也不返回 token 用量。</li>
 * </ul>
 */
public final class DshSite implements LLMSite {
    public static final String API_TYPE = "deepseek_harness";
    public static final String DEFAULT_URL = "http://127.0.0.1:17870";
    public static final ResourceLocation DEFAULT_ICON = new ResourceLocation(TlmDshMod.MOD_ID, "textures/gui/ai_chat/deepseek_harness.png");

    private final String id;
    private final ResourceLocation icon;
    private final String url;
    private final Map<String, String> headers;
    private boolean enabled;

    public DshSite(String id, ResourceLocation icon, String url, boolean enabled, Map<String, String> headers) {
        this.id = id;
        this.icon = icon;
        this.url = url;
        this.enabled = enabled;
        this.headers = headers;
    }

    @Override
    public String id() {
        return this.id;
    }

    @Override
    public boolean enabled() {
        return this.enabled;
    }

    @Override
    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    @Override
    public ResourceLocation icon() {
        return this.icon;
    }

    @Override
    public String url() {
        return this.url;
    }

    @Override
    public Map<String, String> headers() {
        return this.headers;
    }

    @Override
    public String getApiType() {
        return API_TYPE;
    }

    @Override
    public LLMClient client() {
        return new DshClient(this);
    }

    /**
     * 负责把本站点写进 config/touhou_little_maid/llm.json、同步到客户端、并让服务端读回来。
     */
    public static final class Serializer implements SerializableSite<DshSite> {
        public static final Codec<DshSite> CODEC = RecordCodecBuilder.create(instance -> instance.group(
                Codec.STRING.fieldOf("id").forGetter(DshSite::id),
                ResourceLocation.CODEC.optionalFieldOf("icon", DEFAULT_ICON).forGetter(DshSite::icon),
                Codec.STRING.fieldOf("url").forGetter(DshSite::url),
                Codec.BOOL.optionalFieldOf("enabled", true).forGetter(DshSite::enabled),
                Codec.unboundedMap(Codec.STRING, Codec.STRING).optionalFieldOf("headers", Map.<String, String>of()).forGetter(DshSite::headers)
        ).apply(instance, DshSite::new));

        @Override
        public Codec<DshSite> codec() {
            return CODEC;
        }

        @Override
        public DshSite defaultSite() {
            return new DshSite(API_TYPE, DEFAULT_ICON, DEFAULT_URL, true, Map.of());
        }
    }
}