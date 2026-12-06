/**
 * Адресный тестовый dry_run маршрут (владелец, стенд .207).
 *
 * Одна привязка «станция + агент» (DRYRUN_ROUTE_STATION + DRYRUN_ROUTE_AGENT,
 * по умолчанию agent:home) после штатной auth станции уходит НЕ в раннер и не
 * в Alfred fast path этого процесса, а в изолированный HTTP dry_run обработчик
 * на .207 (отдельный контейнер, напр. deploy/alfred-local-test). Прочие станции
 * и прочие модели маршрут не затрагивает.
 *
 * Гарантии:
 *  - off по умолчанию (DRYRUN_ROUTE_ENABLED=1 — явный opt-in);
 *  - upstream фиксирован конфигом; допустим только https или loopback http
 *    (TLS/защищённый туннель), иначе сервис не стартует (fail-closed);
 *  - тестовый ключ upstream — из env или файла секретов (DRYRUN_ROUTE_KEY),
 *    в git не попадает, в audit/логи не пишется (redactSecrets);
 *  - таймаут вызова DRYRUN_ROUTE_TIMEOUT_MS (по умолчанию 2500 мс);
 *  - ошибка/таймаут/пустой ответ upstream → фиксированная нейтральная фраза,
 *    рабочего fallback в раннер/LLM/инструменты НЕТ (dry_run не может стать
 *    боевым через ошибку);
 *  - ответ старому voice-клиенту в обоих форматах: stream (SSE) и nonstream.
 *
 * Общие helpers (normalizeSmokeText/lastUserText/sendSse/sendJson/upstream
 * scheme-check) используются и marker-режимом (src/marker.ts).
 */
import type { Request, Response } from "express";
import { failedStage } from './voice/realtime.js';
import { config } from "./config.js";
import { getSecret } from "./secrets.js";
import { audit } from "./db.js";
import type { AuthedStation } from "./auth.js";
import { redactSecrets } from "./notify/max.js";
import { canSendVoiceResponse } from './voice/http-turn.js';
import { stripVoiceMedia } from './loop/voice.js';

/** Фиксированная нейтральная фраза при любой ошибке маршрута. */
export const DRYRUN_ROUTE_NEUTRAL = "Тестовый маршрут временно недоступен.";

/** Нормализация текста для точного сравнения фраз: регистр, ё→е, пунктуация → пробелы. */
export function normalizeSmokeText(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[.,!?…:;«»"“”()\-—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Последняя user-реплика тела запроса (строка) или "". */
export function lastUserText(body: unknown): string {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return "";
  const last = messages.filter((m: any) => m?.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
}

/** Origin upstream для audit (без пути и без ключа). */
export function safeOriginOf(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "invalid";
  }
}

/** Проверка схемы upstream: https где угодно или loopback http. null — ок. */
export function upstreamSchemeProblem(raw: string): string | null {
  try {
    const url = new URL(raw);
    const loopback =
      url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
    if (url.protocol === "https:") return null;
    if (url.protocol === "http:" && loopback) return null;
    return "upstream must be https or loopback http (TLS/secure tunnel required)";
  } catch {
    return "upstream is not a valid URL";
  }
}

/** Ответ старому voice-клиенту: SSE-чанки + [DONE]. Формат совместим с data.ts. */
export function sendSse(res: Response, model: string, content: string, meta: Record<string, unknown>) {
  if (!canSendVoiceResponse(res)) return;
  content = stripVoiceMedia(content);
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  send({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  });
  send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  res.write("data: [DONE]\n\n");
  res.end();
}

/** Ответ старому voice-клиенту: обычный JSON completion. */
export function sendJson(res: Response, model: string, content: string, meta: Record<string, unknown>) {
  if (!canSendVoiceResponse(res)) return;
  content = stripVoiceMedia(content);
  res.json({
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    agent_meta: meta,
  });
}

/** Общий вызов фиксированного OpenAI-совместимого upstream с таймаутом. */
export async function callUpstream(opts: {
  baseUrl: string; key: string; timeoutMs: number; body: unknown; signal: AbortSignal;
}): Promise<string> {
  const r = await fetch(`${opts.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.key}` },
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  const data: any = await r.json().catch(() => null);
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("upstream returned empty content");
  return content;
}

function routeKey(): string {
  return config.dryRunRouteKey || getSecret("DRYRUN_ROUTE_KEY") || "";
}

/** Список проблем конфигурации маршрута; пусто — можно включать. */
export function dryRunRouteProblems(): string[] {
  const problems: string[] = [];
  if (!config.dryRunRouteStation) problems.push("DRYRUN_ROUTE_STATION is empty");
  if (!config.dryRunRouteAgent) problems.push("DRYRUN_ROUTE_AGENT is empty");
  const raw = config.dryRunRouteUpstream;
  if (!raw) {
    problems.push("DRYRUN_ROUTE_UPSTREAM is empty");
  } else {
    const scheme = upstreamSchemeProblem(raw);
    if (scheme) problems.push(`DRYRUN_ROUTE_UPSTREAM: ${scheme}`);
  }
  if (!routeKey()) problems.push("DRYRUN_ROUTE_KEY is not set (env or secrets file)");
  return problems;
}

/** Boot-проверка после loadSecrets(): включённый, но битый маршрут не стартует. */
export function assertDryRunRouteConfig(): void {
  if (!config.dryRunRoute) return;
  const problems = dryRunRouteProblems();
  if (problems.length) {
    throw new Error(`dry_run route enabled but misconfigured: ${problems.join("; ")}`);
  }
  console.log(
    `[dryrun-route] enabled: station "${config.dryRunRouteStation}" agent "${config.dryRunRouteAgent}" -> ${safeOriginOf(config.dryRunRouteUpstream)} (timeout ${config.dryRunRouteTimeoutMs}ms)`,
  );
}

/** Совпадение запроса с адресной привязкой маршрута. */
export function matchesDryRunRoute(stationDevice: string, agentSlug: string): boolean {
  return config.dryRunRoute && stationDevice === config.dryRunRouteStation && agentSlug === config.dryRunRouteAgent;
}

/**
 * Обработчик маршрута. Вызывается из data-роутера ПОСЛЕ requireStation и
 * проверки привязки станции к агенту, ДО marker-режима, Alfred и runAgent.
 * Сам отправляет ответ; никогда не вызывает раннер, LLM или инструменты.
 */
export async function handleDryRunRoute(
  req: Request,
  res: Response,
  opts: { model: string; wantStream: boolean; authed: AuthedStation },
): Promise<void> {
  const { model, wantStream, authed } = opts;
  const t0 = Date.now();
  const respond = (content: string, outcome: string) => {
    if (outcome !== 'ok') failedStage('backend_unavailable');
    const meta = { dryrun_route: { outcome, ms: Date.now() - t0 } };
    if (wantStream) sendSse(res, model, content, meta);
    else sendJson(res, model, content, meta);
  };

  // Ленивая ревалидация (ключ мог появиться в файле секретов после boot).
  if (dryRunRouteProblems().length) {
    audit("dryrun_route.error", { reason: "config", ms: Date.now() - t0 }, authed.station.id, authed.agent?.id);
    respond(DRYRUN_ROUTE_NEUTRAL, "config");
    return;
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.dryRunRouteTimeoutMs);
  try {
    // Тело клиента проксируем как есть, но модель и режим фиксируем:
    // upstream — dry_run обработчик, стриминг разворачиваем здесь сами.
    const content = await callUpstream({
      baseUrl: config.dryRunRouteUpstream,
      key: routeKey(),
      timeoutMs: config.dryRunRouteTimeoutMs,
      body: { ...req.body, model, stream: false },
      signal: ac.signal,
    });
    audit("dryrun_route.ok", { ms: Date.now() - t0, upstream: safeOriginOf(config.dryRunRouteUpstream) }, authed.station.id, authed.agent?.id);
    respond(content, "ok");
  } catch (e) {
    const reason = ac.signal.aborted
      ? `timeout ${config.dryRunRouteTimeoutMs}ms`
      : redactSecrets(String(e)).slice(0, 200);
    audit("dryrun_route.error", { ms: Date.now() - t0, upstream: safeOriginOf(config.dryRunRouteUpstream), reason }, authed.station.id, authed.agent?.id);
    respond(DRYRUN_ROUTE_NEUTRAL, "error");
  } finally {
    clearTimeout(timer);
  }
}
