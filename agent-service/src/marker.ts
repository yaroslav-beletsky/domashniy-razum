/**
 * Marker-only режим (владелец, smoke доставки фразы до .207).
 *
 * Отдельный от dry_run маршрута режим: НЕ перехватывает станцию. После штатной
 * auth станции и проверки привязки к агенту сравнивается ТОЛЬКО точная
 * нормализованная маркерная фраза (MARKER_PHRASE, уникальная, безобидная, без
 * команды/устройства/сцены). Совпадение реально передаётся на фиксированный
 * upstream .207 (https или loopback http — TLS/защищённый туннель), который
 * пишет trace у себя и возвращает ответ — ответ НЕ генерируется на входе.
 *
 * ВСЕ несовпадения — любая другая фраза той же станции, любая другая станция,
 * любая другая модель — остаются на прежнем пути без изменений (Alfred →
 * раннер → прокси, как до включения режима).
 *
 * Гарантии:
 *  - off по умолчанию (MARKER_ENABLED=1 — явный opt-in);
 *  - upstream фиксирован конфигом; только https или loopback http, иначе
 *    сервис не стартует (fail-closed boot-assert);
 *  - тестовый ключ upstream — env или файл секретов (MARKER_KEY), вне git,
 *    не пишется в audit/логи (redactSecrets);
 *  - таймаут MARKER_TIMEOUT_MS (по умолчанию 2500 мс);
 *  - при сбое upstream (HTTP-ошибка/таймаут/пустой ответ) только маркер
 *    получает фиксированную нейтральную ошибку; раннер/LLM/инструменты не
 *    вызываются — мутаций нет;
 *  - ответ старому voice-клиенту: stream (SSE) и nonstream.
 *
 * Доказывает ТОЛЬКО доставку фразы по цепочке до .207 и обратно (trace в audit
 * upstream'а), НЕ распознавание команды: server-side guard не защищает от
 * произвольной команды, которую мост отправил мимо сервера.
 */
import type { Request, Response } from "express";
import { failedStage } from './voice/realtime.js';
import { config } from "./config.js";
import { getSecret } from "./secrets.js";
import { audit } from "./db.js";
import type { AuthedStation } from "./auth.js";
import { redactSecrets } from "./notify/max.js";
import {
  callUpstream,
  lastUserText,
  normalizeSmokeText,
  safeOriginOf,
  sendJson,
  sendSse,
  upstreamSchemeProblem,
} from "./dryrun-route.js";

/** Фиксированная нейтральная ошибка маркера при сбое upstream. */
export const MARKER_NEUTRAL = "Проверочный маршрут временно недоступен.";

function markerKey(): string {
  return config.markerKey || getSecret("MARKER_KEY") || "";
}

/** Список проблем конфигурации маркера; пусто — можно включать. */
export function markerProblems(): string[] {
  const problems: string[] = [];
  if (!config.markerStation) problems.push("MARKER_STATION is empty");
  if (!config.markerAgent) problems.push("MARKER_AGENT is empty");
  if (!normalizeSmokeText(config.markerPhrase)) problems.push("MARKER_PHRASE is empty");
  const raw = config.markerUpstream;
  if (!raw) {
    problems.push("MARKER_UPSTREAM is empty");
  } else {
    const scheme = upstreamSchemeProblem(raw);
    if (scheme) problems.push(`MARKER_UPSTREAM: ${scheme}`);
  }
  if (!markerKey()) problems.push("MARKER_KEY is not set (env or secrets file)");
  return problems;
}

/** Boot-проверка после loadSecrets(): включённый, но битый маркер не стартует. */
export function assertMarkerConfig(): void {
  if (!config.markerEnabled) return;
  const problems = markerProblems();
  if (problems.length) {
    throw new Error(`marker mode enabled but misconfigured: ${problems.join("; ")}`);
  }
  console.log(
    `[marker] enabled: station "${config.markerStation}" agent "${config.markerAgent}" -> ${safeOriginOf(config.markerUpstream)} (timeout ${config.markerTimeoutMs}ms)`,
  );
}

/** Точное совпадение: привязка станция+агент И нормализованная маркерная фраза. */
export function isMarkerHit(body: unknown, stationDevice: string, agentSlug: string): boolean {
  if (!config.markerEnabled) return false;
  if (stationDevice !== config.markerStation || agentSlug !== config.markerAgent) return false;
  const phrase = normalizeSmokeText(config.markerPhrase);
  return !!phrase && normalizeSmokeText(lastUserText(body)) === phrase;
}

/**
 * Обработчик маркера. Вызывается из data-роутера ПОСЛЕ requireStation и
 * проверки привязки, ДО dry_run маршрута, Alfred и runAgent — только при
 * точном совпадении фразы. Сам отправляет ответ; никогда не вызывает
 * раннер, LLM или инструменты.
 */
export async function handleMarker(
  req: Request,
  res: Response,
  opts: { model: string; wantStream: boolean; authed: AuthedStation },
): Promise<void> {
  const { model, wantStream, authed } = opts;
  const t0 = Date.now();
  const respond = (content: string, outcome: string) => {
    if (outcome !== 'ok') failedStage('backend_unavailable');
    const meta = { marker: { outcome, ms: Date.now() - t0 } };
    if (wantStream) sendSse(res, model, content, meta);
    else sendJson(res, model, content, meta);
  };

  // Ленивая ревалидация (ключ мог появиться в файле секретов после boot).
  if (markerProblems().length) {
    audit("marker.error", { reason: "config", ms: Date.now() - t0 }, authed.station.id, authed.agent?.id);
    respond(MARKER_NEUTRAL, "config");
    return;
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.markerTimeoutMs);
  try {
    // Реальная передача запроса на .207: upstream пишет trace у себя и
    // возвращает ответ. Модель и режим фиксируем; стриминг разворачиваем здесь.
    const content = await callUpstream({
      baseUrl: config.markerUpstream,
      key: markerKey(),
      timeoutMs: config.markerTimeoutMs,
      body: { ...req.body, model, stream: false },
      signal: ac.signal,
    });
    audit("marker.ok", { ms: Date.now() - t0, upstream: safeOriginOf(config.markerUpstream) }, authed.station.id, authed.agent?.id);
    respond(content, "ok");
  } catch (e) {
    const reason = ac.signal.aborted
      ? `timeout ${config.markerTimeoutMs}ms`
      : redactSecrets(String(e)).slice(0, 200);
    audit("marker.error", { ms: Date.now() - t0, upstream: safeOriginOf(config.markerUpstream), reason }, authed.station.id, authed.agent?.id);
    respond(MARKER_NEUTRAL, "error");
  } finally {
    clearTimeout(timer);
  }
}
