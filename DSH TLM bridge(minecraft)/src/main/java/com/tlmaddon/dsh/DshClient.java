package com.tlmaddon.dsh;

import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.LLMCallback;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.entity.UserPromptContexts;
import com.github.tartaricacid.touhoulittlemaid.ai.manager.response.ResponseChat;
import com.github.tartaricacid.touhoulittlemaid.ai.service.ErrorCode;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMClient;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.LLMMessage;
import com.github.tartaricacid.touhoulittlemaid.ai.service.llm.Role;
import com.github.tartaricacid.touhoulittlemaid.entity.passive.EntityMaid;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;

/**
 * DeepSeek Harness 站点的客户端。
 * <p>
 * 它不实现 OpenAI 协议，只做一件事：把玩家这一句发到本机 dsh-tlm-bridge 的 {@code POST /send}，
 * 等绑定的会话把这一轮跑完，再把回复文字交给车万女仆回调（聊天气泡 / TTS / 历史记录）。
 * <p>
 * 因为整个 {@code MaidAIChatManager#chat} 的原始流程已被 Mixin 旁路，
 * 这里不会发送车万女仆的系统设定、工具定义与历史上下文，也不会回报 token 用量。
 */
public final class DshClient implements LLMClient {
    /**
     * 本机回环专用客户端：不走 AIConfig.LLM_PROXY_ADDRESS 配置的代理。
     */
    private static final HttpClient HTTP_CLIENT = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .version(HttpClient.Version.HTTP_1_1)
            .build();

    /**
     * 比桥接侧默认超时（180 秒）稍长，让桥接服务能先返回自己的超时说明。
     */
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(200);
    private static final int BRIDGE_TIMEOUT_MS = 180_000;

    private final DshSite site;

    /** 当前这次对话的工具会话；每次 chat 只会有一个（DshClient 按次创建）。 */
    private volatile DshToolBridge.Session toolSession;

    public DshClient(DshSite site) {
        this.site = site;
    }

    public static String endpoint(String baseUrl) {
        String u = baseUrl == null ? "" : baseUrl.trim();
        if (u.isEmpty()) {
            u = DshSite.DEFAULT_URL;
        }
        while (u.endsWith("/")) {
            u = u.substring(0, u.length() - 1);
        }
        if (u.endsWith("/send")) {
            return u;
        }
        return u + "/send";
    }

    /** 去掉末尾的 /send，得到桥接服务根地址（工具轮询/回传用）。 */
    public static String baseUrl(String baseUrl) {
        String u = baseUrl == null ? "" : baseUrl.trim();
        if (u.isEmpty()) {
            u = DshSite.DEFAULT_URL;
        }
        while (u.endsWith("/")) {
            u = u.substring(0, u.length() - 1);
        }
        if (u.endsWith("/send")) {
            u = u.substring(0, u.length() - 5);
        }
        return u;
    }

    private static String lastUserMessage(LLMCallback callback) {
        List<LLMMessage> messages = callback.getMessages();
        for (int i = messages.size() - 1; i >= 0; i--) {
            LLMMessage message = messages.get(i);
            if (message.role() == Role.USER && message.message() != null) {
                return message.message();
            }
        }
        return "";
    }

    @Override
    public void chat(LLMCallback callback) {
        EntityMaid maid = callback.getMaid();
        String text = lastUserMessage(callback);

        URI uri;
        try {
            uri = URI.create(endpoint(this.site.url()));
        } catch (Exception e) {
            callback.onFailure(null, new Throwable("DeepSeek Harness 站点 URL 无效：" + this.site.url()), ErrorCode.REQUEST_SENDING_ERROR);
            return;
        }

        JsonObject payload = new JsonObject();
        payload.addProperty("text", text);
        payload.addProperty("maid", maid == null ? "" : maid.getName().getString());
        payload.addProperty("player", maid != null && maid.getOwner() != null ? maid.getOwner().getName().getString() : "");
        payload.addProperty("timeoutMs", BRIDGE_TIMEOUT_MS);
        // 车万女仆函数：工具 schema + 函数提示词 + <context> 快照。桥接插件按自己的「启用函数」开关决定用不用。
        try {
            payload.add("tools", DshTools.toolDefinitions(maid));
            payload.addProperty("prompt", DshTools.prompt(maid, callback.getChatManager()));
            payload.addProperty("context", UserPromptContexts.addContext(maid, text));
        } catch (Throwable t) {
            TlmDshMod.LOGGER.warn("构建车万女仆函数目录失败：{}", t.toString());
        }

        HttpRequest request;
        try {
            HttpRequest.Builder builder = HttpRequest.newBuilder(uri)
                    .timeout(REQUEST_TIMEOUT)
                    .header("Content-Type", "application/json; charset=utf-8")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(payload.toString(), StandardCharsets.UTF_8));
            this.site.headers().forEach(builder::header);
            request = builder.build();
        } catch (Exception e) {
            callback.onFailure(null, e, ErrorCode.REQUEST_SENDING_ERROR);
            return;
        }

        ServerPlayer player = maid != null && maid.getOwner() instanceof ServerPlayer sp ? sp : null;
        DshToolBridge.Session session = DshToolBridge.begin(maid, callback.getChatManager(), callback, this, player);
        this.toolSession = session;
        this.pollToolCalls(session, baseUrl(this.site.url()));

        HTTP_CLIENT.sendAsync(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
                .whenComplete((response, throwable) -> handle(callback, request, response, throwable));
    }

    /**
     * 长轮询桥接插件，取走 dsh 端发起（且插件判断「启用函数」）的女仆工具调用，在服务端线程执行后回传结果。
     * 本轮对话结束时由 {@link #handle} 置 stopped，轮询自然停止。
     */
    private void pollToolCalls(DshToolBridge.Session session, String base) {
        if (session == null || session.stopped.get()) {
            return;
        }
        URI pollUri;
        HttpRequest request;
        try {
            pollUri = URI.create(base + "/tool-poll");
            JsonObject body = new JsonObject();
            body.addProperty("timeoutMs", 15000);
            request = HttpRequest.newBuilder(pollUri)
                    .timeout(Duration.ofSeconds(25))
                    .header("Content-Type", "application/json; charset=utf-8")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body.toString(), StandardCharsets.UTF_8))
                    .build();
        } catch (Exception e) {
            return;
        }
        HTTP_CLIENT.sendAsync(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
                .whenComplete((resp, err) -> {
                    if (session.stopped.get()) {
                        return;
                    }
                    if (err != null || resp == null) {
                        this.retryPoll(session, base);
                        return;
                    }
                    int status = resp.statusCode();
                    if (status == 404 || status == 405) {
                        // 旧版桥接插件没有工具轮询接口，直接停掉
                        return;
                    }
                    JsonObject call = null;
                    try {
                        JsonElement el = JsonParser.parseString(resp.body());
                        if (el != null && el.isJsonObject()) {
                            JsonObject obj = el.getAsJsonObject();
                            if (obj.has("call") && obj.get("call").isJsonObject()) {
                                call = obj.getAsJsonObject("call");
                            }
                        }
                    } catch (Exception ignored) {
                        // 非 JSON 响应按空轮询处理
                    }
                    if (call == null) {
                        this.pollToolCalls(session, base);
                        return;
                    }
                    this.runToolCall(session, base, call);
                });
    }

    private void retryPoll(DshToolBridge.Session session, String base) {
        if (session.stopped.get()) {
            return;
        }
        CompletableFuture.delayedExecutor(500, TimeUnit.MILLISECONDS).execute(() -> this.pollToolCalls(session, base));
    }

    private void runToolCall(DshToolBridge.Session session, String base, JsonObject call) {
        String callId = getString(call, "id");
        String name = getString(call, "name");
        JsonObject args = call.has("arguments") && call.get("arguments").isJsonObject()
                ? call.getAsJsonObject("arguments") : new JsonObject();

        CompletableFuture<String> resultFuture = new CompletableFuture<>();
        MinecraftServer server = session.maid == null ? null : session.maid.getServer();
        if (server == null) {
            resultFuture.complete("Error: Minecraft server is not available");
        } else {
            server.execute(() -> {
                String out;
                try {
                    out = DshTools.execute(session, name, args, callId);
                } catch (Throwable t) {
                    out = "Error: " + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
                }
                resultFuture.complete(out);
            });
        }
        resultFuture.orTimeout(30, TimeUnit.SECONDS).whenComplete((out, err) -> {
            JsonObject result = new JsonObject();
            result.addProperty("id", callId == null ? "" : callId);
            if (err != null) {
                result.addProperty("ok", false);
                result.addProperty("error", "车万女仆工具执行超时或失败");
            } else {
                result.addProperty("ok", true);
                result.addProperty("result", out == null ? "" : out);
            }
            this.postToolResult(base, result, session);
        });
    }

    private void postToolResult(String base, JsonObject result, DshToolBridge.Session session) {
        Runnable next = () -> this.pollToolCalls(session, base);
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(base + "/tool-result"))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json; charset=utf-8")
                    .POST(HttpRequest.BodyPublishers.ofString(result.toString(), StandardCharsets.UTF_8))
                    .build();
            HTTP_CLIENT.sendAsync(request, HttpResponse.BodyHandlers.discarding()).whenComplete((r, e) -> next.run());
        } catch (Exception e) {
            next.run();
        }
    }

    private void handle(LLMCallback callback, HttpRequest request, HttpResponse<String> response, Throwable throwable) {
        DshToolBridge.Session session = this.toolSession;
        this.toolSession = null;
        DshToolBridge.end(session);
        if (this.shouldStopChat(callback.getMaid())) {
            return;
        }
        if (throwable != null) {
            Throwable cause = throwable instanceof CompletionException && throwable.getCause() != null ? throwable.getCause() : throwable;
            String message;
            if (cause instanceof ConnectException || cause instanceof HttpConnectTimeoutException) {
                message = "无法连接到本机 dsh-tlm-bridge 桥接服务（" + this.site.url() + "）。请确认 DeepSeek Harness 已启动，并已安装、启用 dsh-tlm-bridge 插件";
            } else if (cause instanceof HttpTimeoutException) {
                message = "等待 DeepSeek Harness 回复超时";
            } else {
                message = cause.getMessage() == null ? cause.getClass().getSimpleName() : cause.getMessage();
            }
            callback.onFailure(request, new Throwable(message), ErrorCode.REQUEST_SENDING_ERROR);
            return;
        }

        int status = response.statusCode();
        JsonObject json = null;
        try {
            JsonElement element = JsonParser.parseString(response.body());
            if (element != null && element.isJsonObject()) {
                json = element.getAsJsonObject();
            }
        } catch (Exception ignored) {
            // 响应不是 JSON，走下面的通用错误提示
        }

        if (status >= 200 && status < 300 && json != null && getBoolean(json, "ok")) {
            String reply = getString(json, "text");
            if (reply == null || reply.isBlank()) {
                callback.onFailure(request, new Throwable("DeepSeek Harness 会话没有返回文字回复"), ErrorCode.CHAT_TEXT_IS_EMPTY);
                return;
            }
            callback.onSuccess(new ResponseChat(reply, reply));
            return;
        }

        String error = json == null ? null : getString(json, "error");
        if (error == null || error.isBlank()) {
            String body = response.body() == null ? "" : response.body().trim();
            if (body.length() > 200) {
                body = body.substring(0, 200) + "…";
            }
            error = "HTTP " + status + (body.isEmpty() ? "" : ": " + body);
        }
        callback.onFailure(request, new Throwable(error), ErrorCode.REQUEST_RECEIVED_ERROR);
    }

    private static boolean getBoolean(JsonObject json, String key) {
        try {
            return json.has(key) && json.get(key).isJsonPrimitive() && json.get(key).getAsBoolean();
        } catch (Exception e) {
            return false;
        }
    }

    private static String getString(JsonObject json, String key) {
        try {
            return json.has(key) && json.get(key).isJsonPrimitive() ? json.get(key).getAsString() : null;
        } catch (Exception e) {
            return null;
        }
    }
}