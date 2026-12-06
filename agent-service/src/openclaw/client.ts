// HTTP-клиент OpenClaw Gateway (conversational runtime). agent-service
// В прежнем режиме историю и client tools держит agent-service. В общем
// чате передаётся только новый user turn с явным ключом, историю и tool loop
// держит OpenClaw. Инференс — через model-facade.
//
// Контракт вызова (docs.openclaw.ai/gateway/openai-http-api):
//  - model — agent-target 'openclaw/default', не модель провайдера;
//  - поле user НЕ передаём. Без sessionKey вызов stateless; общий чат
//    маршрутизируется явным x-openclaw-session-key;
//  - stream: false — финальный текст один, нормализация (voiceClean) на
//    нашей стороне; ответ колонке отдаётся как раньше (SSE/JSON);
//  - tools (Половина 2): клиентский tool-контракт endpoint — шлём проекцию
//    реестра (src/tools/registry.ts), ответ с finish_reason:"tool_calls"
//    возвращаем вызывающему; исполнение НИКОГДА не покидает agent-service.
//    Follow-up — тот же messages с assistant(tool_calls) + role:tool;
//  - разрыв соединения по дедлайну отменяет agent run на стороне Gateway.
import { config } from "../config.js";
import type { ChatMessage } from "../llm/litellm.js";
import { VOICE_ADMISSION_HEADER } from "../vision/voice-receipt.js";

export interface OpenClawToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type OpenClawReply =
  | { ok: true; content: string; ms: number; model: string; finishReason: string; toolCalls: OpenClawToolCall[] }
  | { ok: false; error: string; ms: number; status?: number };

export async function openClawChat(opts: {
  messages: ChatMessage[];
  /** Остаток до дедлайна Gateway (резерв финализации уже исключён). */
  timeoutMs: number;
  signal?: AbortSignal;
  /** Проекция реестра (projectClientTools); пусто/отсутствует — без tools. */
  tools?: unknown[];
  /** Agent-target (поле model) для ЭТОГО хода: lane general ходит на агента
   *  general с MCP, прочие — на main без него. Пусто — openClawAgentTarget. */
  agentTarget?: string;
  sessionKey?: string;
  sceneAdmission?: string;
}): Promise<OpenClawReply> {
  const t0 = Date.now();
  const deadlineAt = t0 + opts.timeoutMs;
  const deadline = () => ({ ok: false as const, error: 'openclaw deadline expired', ms: Date.now() - t0 });
  const closed = () => ({ ok: false as const, error: 'voice request canceled', ms: Date.now() - t0 });
  if (opts.signal?.aborted) return closed();
  if (opts.timeoutMs <= 0) return deadline();
  if (!config.openClawToken) {
    return { ok: false, error: "openclaw gateway token not configured", ms: 0 };
  }
  const ctrl = new AbortController();
  const signal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  let onAbort: (() => void) | undefined;
  try {
    const body: Record<string, unknown> = {
      model: opts.agentTarget || config.openClawAgentTarget,
      messages: opts.messages,
      stream: false,
      temperature: 0,
    };
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = "auto";
    }
    const request = fetch(`${config.openClawBaseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.openClawToken}`,
        ...(opts.sessionKey ? { "x-openclaw-session-key": opts.sessionKey } : {}),
        ...(opts.sceneAdmission ? { [VOICE_ADMISSION_HEADER]: opts.sceneAdmission } : {}),
      },
      body: JSON.stringify(body),
      signal,
    }).then(async (r) => ({ r, text: await r.text() }));
    const { r, text } = await Promise.race([request, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    })]);
    if (opts.signal?.aborted) return closed();
    if (Date.now() >= deadlineAt) return deadline();
    const ms = Date.now() - t0;
    if (!r.ok) {
      return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 200)}`, ms, status: r.status };
    }
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: `non-JSON reply (${text.length}b)`, ms };
    }
    const choice = data?.choices?.[0];
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    if (finishReason === "tool_calls") {
      // Клиентские инструменты: исполняет вызывающий (brain router) —
      // gateway сам ничего не исполняет, это его контракт endpoint.
      const raw = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
      const toolCalls: OpenClawToolCall[] = raw
        .map((t: any) => ({
          id: String(t?.id ?? ""),
          name: String(t?.function?.name ?? ""),
          arguments: typeof t?.function?.arguments === "string" ? t.function.arguments : JSON.stringify(t?.function?.arguments ?? {}),
        }))
        .filter((t: OpenClawToolCall) => t.id && t.name);
      if (toolCalls.length === 0) {
        return { ok: false, error: "tool_calls without parseable calls", ms };
      }
      return { ok: true, content, ms, model: typeof data?.model === "string" ? data.model : "", finishReason, toolCalls };
    }
    if (!content.trim()) return { ok: false, error: "empty content", ms };
    return { ok: true, content, ms, model: typeof data?.model === "string" ? data.model : "", finishReason: finishReason || "stop", toolCalls: [] };
  } catch (e) {
    if (opts.signal?.aborted) return closed();
    if (ctrl.signal.aborted || Date.now() >= deadlineAt) return deadline();
    return { ok: false, error: String(e).slice(0, 300), ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
