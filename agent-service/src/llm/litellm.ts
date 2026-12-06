import { config } from "../config.js";
import { startModelCall } from '../voice/realtime.js';
import { redactSecrets } from '../notify/max.js';

export interface ChatMessage {
  role: string;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

export interface LlmCallOpts {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  tools?: unknown[];
  tool_choice?: string;
  stream?: boolean;
  signal?: AbortSignal;
  /** Усилие размышлений для thinking-моделей (low/medium/…); не все модели поддерживают. */
  reasoning_effort?: string;
  noRoutingFallback?: boolean;
}

export class LlmError extends Error {
  constructor(
    public status: number,
    model: string,
    reason?: "empty stream",
  ) {
    // Providers can echo arbitrary credentials. Never retain their error body.
    super(`LLM ${status} for ${redactSecrets(model)}${reason ? `: ${reason}` : ""}`);
    this.name = "LlmError";
  }
}

async function rawCall(opts: LlmCallOpts, onRequest: () => void): Promise<Response> {
  const ctrl = opts.signal ? undefined : new AbortController();
  const timer =
    ctrl && setTimeout(() => ctrl.abort(), 55_000);
  try {
    const body = JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      temperature: opts.temperature ?? 0,
      max_tokens: opts.max_tokens,
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: opts.tool_choice ?? "auto" } : {}),
      ...(opts.reasoning_effort ? { reasoning_effort: opts.reasoning_effort } : {}),
      ...(opts.noRoutingFallback ? { disable_fallbacks: true, num_retries: 0 } : {}),
      stream: !!opts.stream,
    });
    onRequest();
    return await fetch(`${config.litellmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.litellmApiKey}`,
      },
      body,
      signal: opts.signal ?? ctrl?.signal,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractContent(data: any): string {
  const msg = data?.choices?.[0]?.message;
  let text = msg?.content ?? "";
  if (Array.isArray(text)) {
    text = text.map((p: any) => (typeof p === "string" ? p : (p?.text ?? ""))).join("");
  }
  return typeof text === "string" ? text : "";
}

export interface ChatResult {
  content: string;
  toolCalls: { id: string; name: string; arguments: string }[];
  usage: any;
  model: string;
  /** Scene calls require the raw tool envelope, not synthesized legacy IDs/args. */
  invalidToolEnvelope?: boolean;
}

export async function chat(opts: LlmCallOpts): Promise<ChatResult> {
  return observedChat({ ...opts, stream: false }, (r) => readChat(r, opts.model));
}

async function observedChat(opts: LlmCallOpts, consume: (response: Response) => Promise<ChatResult>): Promise<ChatResult> {
  let done: ((ok: boolean) => void) | undefined;
  try {
    const result = await consume(await rawCall(opts, () => { done = startModelCall('litellm'); }));
    done?.(true);
    return result;
  } catch (error) {
    done?.(false);
    throw error;
  }
}

async function readChat(r: Response, model: string): Promise<ChatResult> {
  if (!r.ok) await rejectUpstream(r, model);
  const text = await r.text();
  const data = JSON.parse(text);
  const msg = data?.choices?.[0]?.message ?? {};
  const rawTools: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const toolCalls = rawTools.map((t: any) => ({
    id: t?.id ?? `call_${Math.random().toString(36).slice(2, 10)}`,
    name: t?.function?.name ?? "",
    arguments: typeof t?.function?.arguments === "string" ? t.function.arguments : JSON.stringify(t?.function?.arguments ?? {}),
  }));
  const invalidToolEnvelope = rawTools.some(t => t?.type !== "function" || typeof t?.id !== "string" || !t.id ||
    typeof t.function?.name !== "string" || typeof t.function?.arguments !== "string") || data?.choices?.length !== 1 ||
    (rawTools.length > 0 && data?.choices?.[0]?.finish_reason !== "tool_calls");
  return { content: extractContent(data), toolCalls, usage: data?.usage ?? null, model: data?.model ?? model, invalidToolEnvelope };
}

async function rejectUpstream(r: Response, model: string): Promise<never> {
  await r.body?.cancel().catch(() => {});
  throw new LlmError(r.status, model);
}

/**
 * Streaming chat. Accumulates the full text, reports deltas via onDelta.
 */
export async function chatStream(
  opts: LlmCallOpts,
  onDelta: (delta: string) => void
): Promise<ChatResult> {
  return observedChat({ ...opts, stream: true }, (r) => readStream(r, opts, onDelta));
}

async function readStream(r: Response, opts: LlmCallOpts, onDelta: (delta: string) => void): Promise<ChatResult> {
  if (!r.ok) await rejectUpstream(r, opts.model);
  if (!r.body) throw new LlmError(500, opts.model, "empty stream");

  let content = "";
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let usage: any = null;
  let model = opts.model;
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";

  const feed = (line: string) => {
    const s = line.trim();
    if (!s.startsWith("data:")) return;
    const payload = s.slice(5).trim();
    if (payload === "[DONE]") return;
    let d: any;
    try {
      d = JSON.parse(payload);
    } catch {
      return;
    }
    if (d.model) model = d.model;
    const delta = d?.choices?.[0]?.delta;
    if (delta?.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const cur = toolCalls.get(tc.index) ?? { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        toolCalls.set(tc.index, cur);
      }
    }
    if (d.usage) usage = d.usage;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) feed(line);
  }
  if (buf) feed(buf);

  return {
    content,
    toolCalls: [...toolCalls.values()].filter((t) => t.name),
    usage,
    model,
  };
}
