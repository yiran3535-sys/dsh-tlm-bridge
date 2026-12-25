package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.service.SerializerRegister;
import com.github.tartaricacid.touhoulittlemaid.ai.service.ServiceType;
import com.github.tartaricacid.touhoulittlemaid.api.ILittleMaid;
import com.github.tartaricacid.touhoulittlemaid.api.LittleMaidExtension;

/**
 * 车万女仆扩展点：注册 DeepSeek Harness 的 LLM 站点序列化器。
 * <p>
 * {@code @LittleMaidExtension} 会被车万女仆的 {@code AnnotatedInstanceUtil} 自动发现并实例化。
 */
@LittleMaidExtension
public class DshExtension implements ILittleMaid {
    @Override
    public void registerAIChatSerializer(SerializerRegister register) {
        register.register(ServiceType.LLM, DshSite.API_TYPE, new DshSite.Serializer());
    }
}