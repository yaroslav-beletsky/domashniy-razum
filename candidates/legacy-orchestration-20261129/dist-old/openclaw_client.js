// HTTP-клиент OpenClaw Gateway (conversational runtime). agent-service
// остаётся control plane: персона, история, дедлайн и финальный текст —
// здесь; OpenClaw только собирает диалог и ходит в модель через наш же
// model-facade (см. openclaw/model-facade.ts).
//
// Контракт вызова (docs.openclaw.ai/gateway/openai-http-api):
//  - model — agent-target 'openclaw/default', не модель провайдера;
//  - поле user НЕ передаём: сессия stateless, краткая память — история в
//    messages, которой владеет agent-service (двух хранилищ памяти нет);
//  - stream: false — финальный текст один, нормализация (voiceClean) на
//    нашей стороне; ответ колонке отдаётся как раньше (SSE/JSON);
//  - tools (Половина 2): клиентский tool-контракт endpoint — шлём проекцию
//    реестра (src/tools/registry.ts), ответ с finish_reason:"tool_calls"
//    возвращаем вызывающему; исполнение НИКОГДА не покидает agent-service.
//    Follow-up — тот же messages с assistant(tool_calls) + role:tool;
//  - разрыв соединения по дедлайну отменяет agent run на стороне Gateway.
import { config } from "../config.js";
export async function openClawChat(opts) {
    const t0 = Date.now();
    if (!config.openClawToken) {
        return { ok: false, error: "openclaw gateway token not configured", ms: 0 };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, opts.timeoutMs));
    try {
        const body = {
            model: opts.agentTarget || config.openClawAgentTarget,
            messages: opts.messages,
            stream: false,
            temperature: 0,
        };
        if (opts.tools && opts.tools.length > 0) {
            body.tools = opts.tools;
            body.tool_choice = "auto";
        }
        const r = await fetch(`${config.openClawBaseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${config.openClawToken}`,
            },
            body: JSON.stringify(body),
            signal: ctrl.signal,
            ...(opts.rejectClientTools ? { redirect: "error" } : {}),
        });
        const text = await r.text();
        const ms = Date.now() - t0;
        if (!r.ok) {
            return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 200)}`, ms, status: r.status };
        }
        let data;
        try {
            data = JSON.parse(text);
        }
        catch {
            return { ok: false, error: `non-JSON reply (${text.length}b)`, ms };
        }
        const choice = data?.choices?.[0];
        const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
        const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
        if (opts.rejectClientTools && (finishReason === "tool_calls" || (choice?.message?.tool_calls != null &&
            (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.length > 0)))) {
            return { ok: false, error: "unexpected client tools from native gateway", ms };
        }
        if (finishReason === "tool_calls") {
            // Клиентские инструменты: исполняет вызывающий (brain router) —
            // gateway сам ничего не исполняет, это его контракт endpoint.
            const raw = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
            const toolCalls = raw
                .map((t) => ({
                id: String(t?.id ?? ""),
                name: String(t?.function?.name ?? ""),
                arguments: typeof t?.function?.arguments === "string" ? t.function.arguments : JSON.stringify(t?.function?.arguments ?? {}),
            }))
                .filter((t) => t.id && t.name);
            if (toolCalls.length === 0) {
                return { ok: false, error: "tool_calls without parseable calls", ms };
            }
            return { ok: true, content, ms, model: typeof data?.model === "string" ? data.model : "", finishReason, toolCalls };
        }
        if (!content.trim())
            return { ok: false, error: "empty content", ms };
        return { ok: true, content, ms, model: typeof data?.model === "string" ? data.model : "", finishReason: finishReason || "stop", toolCalls: [] };
    }
    catch (e) {
        return { ok: false, error: String(e).slice(0, 300), ms: Date.now() - t0 };
    }
    finally {
        clearTimeout(timer);
    }
}
