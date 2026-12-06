/**
 * Lane-гейт роутера (ЭТАП 1 lanes-mcp): точка входа классификатора классов
 * задач в `routes/data.ts` — ПОСЛЕ marker/dry_run маршрутов и auth/привязки,
 * ДО Альфреда и мозга. Off по умолчанию (LANES_CLASSIFIER_STATIONS пуст):
 * станции идут прежним путём, код не выполняется вовсе.
 *
 * Разветвление (§1):
 *  - clarify → короткий уточняющий вопрос БЕЗ исполнения (pending на 90 с;
 *    ответ восстанавливает полную команду, одноразово);
 *  - yandex_service + канал включён (YANDEX_SERVICE_STATIONS) → фасад
 *    исполняет через glagol-мост и отвечает исходом;
 *  - yandex_service при ВЫКЛЮЧЕННОМ канале → прежний путь (Альфред
 *    media-guard честно откажет «Музыкой пока не управляю»);
 *  - home / general → прежний путь без изменений (Альфред первый,
 *    мозг при нераспознанном).
 */
import type { Request, Response } from "express";
import { failedStage, selectedRoute } from '../voice/realtime.js';
import { audit, type StationRow } from "../db.js";
import type { AuthedStation } from "../auth.js";
import { config } from "../config.js";
import { getStationConfig, type StationConfigSnapshot } from "../station-config.js";
import { lastUserText, sendJson, sendSse } from "../dryrun-route.js";
import {
  CLASSIFIER_VERSION,
  classifyTask,
  getPendingLaneClarification,
  resolveLaneReply,
  setPendingLaneClarification,
  type Lane,
} from "./classifier.js";
import { executeYandexService } from "./yandex-service.js";
import { alfredBareVerbMemoryText } from "../alfred/service.js";
import { auditVoiceTurn } from "../voice/turn-audit.js";

/**
 * Результат гейта: handled=true — ход закрыт ответом здесь
 * (clarify/yandex_service), false — продолжать прежний путь; lane —
 * классифицированный класс хода (ЭТАП 2: роут передаёт его в мозг, MCP
 * проецируется только для general; undefined — классификатор не работал).
 */
export interface LanesGateResult {
  handled: boolean;
  lane?: Lane;
}

function snapOf(station: StationRow, snap?: StationConfigSnapshot): StationConfigSnapshot | null {
  if (snap) return snap;
  // Объект без id — не строка БД (юнит-тесты гейта): прежняя проверка по env.
  if (typeof station?.id !== "number") return null;
  return getStationConfig(station);
}

export function isLanesStation(station: StationRow, snap?: StationConfigSnapshot): boolean {
  const s = snapOf(station, snap);
  return s ? s.classifier : config.lanesClassifierStations.includes(station.device);
}

export function isYandexServiceStation(station: StationRow, snap?: StationConfigSnapshot): boolean {
  const s = snapOf(station, snap);
  if (!s) return config.yandexServiceStations.includes(station.device);
  // Канал без классификатора не действует: классификатор выбирает lane.
  return s.classifier && s.yandexService;
}

export async function handleLanes(
  req: Request,
  res: Response,
  opts: { model: string; wantStream: boolean; authed: AuthedStation; config?: StationConfigSnapshot }
): Promise<LanesGateResult> {
  const station = opts.authed.station;
  const device = station.device;
  const snap = opts.config ?? getStationConfig(station);
  const t0 = Date.now();

  // Pending-уточнение (§1.4): короткий ответ восстанавливает полную команду
  // (прав не создаёт — только подставляет предмет в исходный глагол).
  // Одноразовый: любой ответ снимает ожидание.
  let restored: string | null = null;
  let text = String(lastUserText(req.body) ?? "");
  if (getPendingLaneClarification(device)) {
    restored = resolveLaneReply(device, text);
    if (restored) text = restored;
  }

  const decision = classifyTask(text, { station });
  audit(
    "lanes.turn",
    {
      v: CLASSIFIER_VERSION,
      lane: decision.lane,
      intent: decision.intent,
      confidence: decision.confidence,
      margin: decision.margin,
      rule_ids: decision.rule_ids,
      restored_from: restored,
      imperative: decision.imperative,
      text: text.slice(0, 200),
    },
    station.id,
    opts.authed.agent?.id ?? undefined
  );

  const respond = (content: string, meta: Record<string, unknown>) => {
    if (opts.wantStream) sendSse(res, opts.model, content, meta);
    else sendJson(res, opts.model, content, meta);
  };

  if (decision.lane === "clarify") {
    // Голый глагол с свежей последней целью станции — путь памяти Альфреда
    // вместо уточняющего вопроса (владелец, 27.11: «выключи» по памяти
    // гасит последний прибор). Без свежей цели guard.bare_verb работает
    // как раньше: короткий вопрос «музыку/свет/таймер».
    if (decision.rule_ids?.includes("guard.bare_verb")) {
      try {
        const memory = await alfredBareVerbMemoryText(station, text);
        if (memory) {
          selectedRoute('alfred');
          auditVoiceTurn({
            station,
            agentId: opts.authed.agent?.id,
            heard: text,
            answer: memory,
            outcome: "executed",
            route: "alfred",
            lane: "home",
            ms: Date.now() - t0,
          });
          respond(memory, {
            lanes: {
              v: CLASSIFIER_VERSION,
              lane: "home",
              via: "alfred_last_target",
              rule_ids: decision.rule_ids,
              ms: Date.now() - t0,
            },
          });
          audit("lanes.alfred_last_target", { text: text.slice(0, 200) }, station.id, opts.authed.agent?.id ?? undefined);
          return { handled: true, lane: "home" };
        }
      } catch {
        // Память недоступна (probe/исполнение упало) — прежний clarify.
      }
    }
    if (decision.pending?.length) {
      setPendingLaneClarification(device, {
        original: text,
        candidates: decision.pending,
        expiresAt: Date.now() + config.lanesClarifyTtlMs,
      });
    }
    const clarifyText = decision.question ?? "Не поняла, скажи точнее.";
    selectedRoute('lanes');
    auditVoiceTurn({
      station,
      agentId: opts.authed.agent?.id,
      heard: text,
      answer: clarifyText,
      outcome: "clarify",
      route: "lanes",
      lane: "clarify",
      ms: Date.now() - t0,
    });
    respond(clarifyText, {
      lanes: {
        v: CLASSIFIER_VERSION,
        lane: "clarify",
        rule_ids: decision.rule_ids,
        ms: Date.now() - t0,
      },
    });
    return { handled: true, lane: "clarify" };
  }

  if (decision.lane === "yandex_service" && decision.intent) {
    if (!isYandexServiceStation(station, snap)) {
      // Рубильник канала снят: прежний путь — Альфред media-guard честно
      // откажет; классификатор решение не исполняет и не подменяет ответ.
      return { handled: false, lane: decision.lane };
    }
    selectedRoute('yandex_service');
    const r = await executeYandexService(station, decision.intent, decision.args);
    if (r.outcome === 'unavailable' || r.outcome === 'unconfirmed') failedStage('backend_unavailable');
    audit(
      "lanes.yandex_service",
      { intent: r.intent, outcome: r.outcome, ms: r.ms, detail: r.detail.slice(0, 300) },
      station.id,
      opts.authed.agent?.id ?? undefined
    );
    auditVoiceTurn({
      station,
      agentId: opts.authed.agent?.id,
      heard: text,
      answer: r.text,
      outcome: r.outcome,
      route: "lane yandex",
      lane: "yandex_service",
      ms: Date.now() - t0,
    });
    respond(r.text, {
      lanes: {
        v: CLASSIFIER_VERSION,
        intent: r.intent,
        outcome: r.outcome,
        ms: r.ms,
      },
    });
    return { handled: true, lane: "yandex_service" };
  }

  // home / general (и yandex_service без интента — не бывает, guard в
  // классификаторе): прежний путь без изменений.
  return { handled: false, lane: decision.lane };
}
