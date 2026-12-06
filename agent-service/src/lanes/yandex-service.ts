import { stationAddress } from "../station-network.js";
/**
 * YandexServiceFacade — исполнение сервис-интентов Станции (ЭТАП 1
 * lanes-mcp, §2) поверх СУЩЕСТВУЮЩЕГО транспорта: glagol-мост
 * `mcp/glagol.ts` (TLS+WS 1961, conversationToken цели) + резолвер станций
 * `mcp/stations.ts` (adb-донор, токены GSDK). Новый транспорт НЕ изобретается.
 *
 * Протокол сверен живьём на midi gen2 «Кабинет» (.48, 2026-11-27):
 *  - initial = ping → кадр {status:"SUCCESS", state:{playing:bool,
 *    volume:доля 0..1 (станция хранит десятые), playerState (есть ⟶ трек
 *    загружен), aliceState}}; getVolume на этой прошивке UNSUPPORTED —
 *    читатель состояния ТОЛЬКО ping;
 *  - команды: play (resume загруженной очереди), stop (пауза: трек остаётся
 *    в playerState), next/prev, setVolume {volume: доля}; из холодного idle
 *    «play» — no-op: очередь поднимает serverAction-сценарий
 *    personal_assistant.scenarios.player_continue (~5 с до playing=true);
 *  - доказательство — state-кадр ПОСЛЕ команды с ожидаемым значением:
 *    ак-кадр приходит ~10 мс со СТАРЫМ состоянием (не доказательство).
 *
 * НЕ поддержано (§2.1 «честный отказ, не тихий успех»):
 *  - таймеры/будильники: никакого вызова станции, короткий отказ.
 *
 * Контракт хода (§2.4/§2.5):
 *  - максимум ОДНА мутация за ход (команда уходит один раз, повторов/откатов
 *    нет; ping и чтение состояния мутацией не считаются);
 *  - исход честный: executed (state-доказательство), no_op (уже так),
 *    unavailable (не добрались: adb/токен/соединение, state-стрима нет),
 *    rejected (станция ответила ошибкой/UNSUPPORTED) или unconfirmed
 *    (отправили, доказательства нет);
 *  - изоляция: фасад не умеет трогать ничего, кроме плеера/громкости текущей
 *    Станции; IoT-директивы (свет) живут в другом канале (quasar-local) и
 *    сюда физически не попадают.
 */
import { config } from "../config.js";
import type { StationRow } from "../db.js";
import { announcePayload, glagolExchange } from "../mcp/glagol.js";
import { resolveStationByIp } from "../mcp/stations.js";

export type ServiceOutcome = "executed" | "no_op" | "unavailable" | "rejected" | "unconfirmed";

export interface YandexServiceResult {
  outcome: ServiceOutcome;
  intent: string;
  /** Короткий честный ответ владельцу (≤1024 симв. лимита Диалогов). */
  text: string;
  /** Диагностика для аудита (не владельцу). */
  detail: string;
  ms: number;
  /** Итоговая громкость в процентах (у volume-интентов; null — не узнали). */
  volume?: number | null;
}

interface YandexServiceDeps {
  resolveStationByIp: typeof resolveStationByIp;
  exchange: typeof glagolExchange;
}

let deps: YandexServiceDeps = { resolveStationByIp, exchange: glagolExchange };

/** Тесты подменяют транспорт; null — вернуть настоящий. */
export function _setYandexServiceDepsForTests(d: Partial<YandexServiceDeps> | null): void {
  deps = d ? { ...deps, ...d } : { resolveStationByIp, exchange: glagolExchange };
}

// ---------- чистые экстракторы (для тестов) ----------

/** Ограниченный глубокий обход кадра: visit возвращает true — стоп. */
function deepScan(msg: unknown, visit: (value: unknown, key: string) => boolean): boolean {
  const queue: { v: unknown; d: number }[] = [{ v: msg, d: 0 }];
  let steps = 0;
  while (queue.length && steps++ < 200) {
    const { v, d } = queue.shift()!;
    if (d > 6) continue;
    if (Array.isArray(v)) {
      for (const x of v) queue.push({ v: x, d: d + 1 });
      continue;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (visit(x, k)) return true;
        queue.push({ v: x, d: d + 1 });
      }
    }
  }
  return false;
}

/**
 * Громкость в ПРОЦЕНТАХ из state-кадра, иначе null. Сверено живьём:
 * state.volume — доля 0..1 (0.3 = 30%), станция хранит десятые доли.
 * Лежачий fallback: целое 2..100 в любом ключе volume (старые прошивки).
 */
export function volumeOf(msg: unknown): number | null {
  const st = (msg as { state?: { volume?: unknown } })?.state;
  if (st && typeof st.volume === "number" && Number.isFinite(st.volume) && st.volume >= 0 && st.volume <= 1) {
    return Math.round(st.volume * 100);
  }
  let found: number | null = null;
  deepScan(msg, (value, key) => {
    if (found === null && key === "volume" && typeof value === "number" && Number.isFinite(value)) {
      found = value;
      return true;
    }
    return false;
  });
  if (found === null) return null;
  if (found > 1 && found <= 100 && Number.isInteger(found)) return found;
  return null;
}

/**
 * Состояние плеера из state-кадра: playing | paused | idle | null (не знаем).
 * Сверено живьём: playing:true → играет; playing:false + playerState → пауза
 * (трек загружен); playing:false без playerState — холодный idle.
 * Лежачий fallback: строковые формы (старые прошивки).
 */
export function playbackStateOf(msg: unknown): "playing" | "paused" | "idle" | null {
  const st = (msg as { state?: { playing?: unknown; playerState?: unknown } })?.state;
  if (st && typeof st.playing === "boolean") {
    if (st.playing) return "playing";
    return st.playerState ? "paused" : "idle";
  }
  let found: string | null = null;
  deepScan(msg, (value, key) => {
    if (found === null && typeof value === "string" &&
        (key === "state" || key === "playerState" || key === "status")) {
      const s = value.toLowerCase();
      if (s.includes("playing")) { found = "playing"; return true; }
      if (s.includes("paused") || s.includes("stopped")) { found = "paused"; return true; }
      if (s === "idle") { found = "idle"; return true; }
    }
    return false;
  });
  return found as "playing" | "paused" | "idle" | null;
}

/** Идентификатор текущего трека из playerState (id, иначе title); null — не знаем. */
export function playerKeyOf(msg: unknown): string | null {
  const ps = (msg as { state?: { playerState?: { id?: unknown; title?: unknown } } })?.state?.playerState;
  if (!ps || typeof ps !== "object") return null;
  const k = ps.id ?? ps.title;
  return k !== undefined && k !== null ? String(k) : null;
}

/** ip Станции из device («192.168.88.48-5555» → «192.168.88.48»; иначе null). */
export function stationDeviceIp(device: string): string | null {
  return stationAddress(device)?.ip ?? null;
}

/** Read-only check over the same token-authorized channel as voice volume. */
function localStateReply(msg: unknown): boolean {
  const frame = msg as { status?: unknown; state?: unknown } | null;
  return !!frame?.state && typeof frame.state === "object" && !Array.isArray(frame.state) &&
    (frame.status === undefined || frame.status === "SUCCESS") &&
    (volumeOf(msg) !== null || playbackStateOf(msg) !== null);
}

export async function probeYandexStation(station: StationRow): Promise<{ reachable: boolean; volume: number | null }> {
  const unavailable = { reachable: false, volume: null };
  const ip = stationDeviceIp(station.device);
  if (!ip) return unavailable;
  const match = await deps.resolveStationByIp(ip, 2000);
  if ("error" in match || !match.token || match.station.ip !== ip) return unavailable;
  const result = await deps.exchange(ip, match.token, { initial: { command: "ping" }, timeoutMs: 2000, stopOn: localStateReply });
  const frame = result.frames.find(localStateReply);
  return frame && !result.error ? { reachable: true, volume: volumeOf(frame) } : unavailable;
}

/** Fixed test phrase, undefined until the existing local channel authenticates. */
export async function testYandexSpeech(station: StationRow): Promise<"not_sent" | "unconfirmed"> {
  const ip = stationDeviceIp(station.device);
  if (!ip) return "not_sent";
  const match = await deps.resolveStationByIp(ip, 2000);
  if ("error" in match || !match.token || match.station.ip !== ip) return "not_sent";
  const result = await deps.exchange(ip, match.token, {
    initial: { command: "ping" },
    timeoutMs: 2200,
    onFrame: (() => {
      let sent = false;
      return (msg: unknown) => {
        if (sent || !localStateReply(msg)) return;
        sent = true;
        return announcePayload("Проверка звука. Это тестовое сообщение.");
      };
    })(),
  });
  // There is no playback proof for every model, never report that the speaker spoke.
  return result.sent.length > 1 ? "unconfirmed" : "not_sent";
}

const clampVolume = (v: number): number => Math.max(0, Math.min(100, Math.round(v)));
/** Станция хранит громкость десятыми долями → уставка кратна 10 %. */
const quantizeVolume = (v: number): number => Math.round(clampVolume(v) / 10) * 10;
/** Доля 0..1 с округлением до десятых (как станция). */
const fractionOf = (level: number): number => Math.round(level) / 100;

// ---------- карты интентов ----------

const MEDIA_COMMAND: Record<string, "play" | "stop" | "next" | "prev"> = {
  // пауза и стоп — одна команда «stop» (трек остаётся в очереди): сверь AlexxIT
  // + живая проверка .48; отдельного «clear queue» в glagol нет.
  "media.play": "play",
  "media.pause": "stop",
  "media.stop": "stop",
  "media.next": "next",
  "media.previous": "prev",
};

/** Подъём очереди из холодного idle (serverAction, сверен живьём на .48). */
function playerContinuePayload(): unknown {
  return {
    command: "serverAction",
    serverActionEventPayload: {
      type: "server_action",
      name: "update_form",
      payload: {
        form_update: { name: "personal_assistant.scenarios.player_continue", resubmit: true },
      },
    },
  };
}

const MEDIA_TEXT: Record<string, { executed: string; noProof: string }> = {
  "media.play": { executed: "Играю.", noProof: "Отправила, но колонка не подтвердила." },
  "media.pause": { executed: "Пауза.", noProof: "Отправила, но колонка не подтвердила." },
  "media.stop": { executed: "Остановила музыку.", noProof: "Отправила, но колонка не подтвердила." },
  "media.next": { executed: "Следующий трек.", noProof: "Отправила, но колонка не подтвердила." },
  "media.previous": { executed: "Предыдущий трек.", noProof: "Отправила, но колонка не подтвердила." },
};

const NOT_PLAYING = "Ничего не играет.";

// ---------- фасад ----------

export async function executeYandexService(
  station: StationRow,
  intent: string,
  args: { level?: number; delta?: number; duration_s?: number } | null
): Promise<YandexServiceResult> {
  const t0 = Date.now();
  const budget = config.yandexServiceTimeoutMs;
  const finish = (r: Omit<YandexServiceResult, "ms">): YandexServiceResult => ({ ...r, ms: Date.now() - t0 });

  // Таймеры/будильники: транспорта нет — честный отказ БЕЗ вызова станции.
  if (intent.startsWith("timer.") || intent.startsWith("alarm.")) {
    return finish({
      outcome: "rejected",
      intent,
      text: "Таймерами на колонке я пока не управляю.",
      detail: "транспорта для таймеров нет (этап 1 lanes-mcp, §2.2)",
    });
  }

  const cmd = MEDIA_COMMAND[intent];
  const isVolume = intent === "volume.set" || intent === "volume.adjust";
  if (!cmd && !isVolume) {
    return finish({
      outcome: "rejected",
      intent,
      text: "Такой команды для колонки у меня нет.",
      detail: "интент вне карты канала yandex_service",
    });
  }

  const ip = stationDeviceIp(station.device);
  if (!ip) {
    return finish({
      outcome: "unavailable",
      intent,
      text: "Не смогла понять, какая это колонка.",
      detail: `device «${station.device}» не содержит ip`,
    });
  }

  const match = await deps.resolveStationByIp(ip, Math.min(2500, budget));
  if ("error" in match) {
    return finish({
      outcome: "unavailable",
      intent,
      text: "Не смогла дотянуться до колонки.",
      detail: match.error.slice(0, 200),
    });
  }
  if (match.station.ip && match.station.ip !== ip) {
    return finish({ outcome: "unavailable", intent, text: "Не смогла подтвердить адрес колонки.", detail: "локальная запись не совпадает с зарегистрированным адресом" });
  }
  if (!match.token) {
    return finish({
      outcome: "unavailable",
      intent,
      text: "Не смогла дотянуться до колонки.",
      detail: match.hasToken
        ? `токен станции «${match.station.name}» протух`
        : `токен для станции «${match.station.name}» не найден у донора`,
    });
  }

  const timeoutMs = Math.max(500, budget - (Date.now() - t0));

  if (cmd) {
    // Один обмен: ping (чтение состояния, не мутация) → решение → ОДНА команда
    // → state-кадр-доказательство.
    let stateSeen = false;
    let keyBefore: string | null = null;
    let noOpReason: string | null = null;
    let command: unknown = undefined;
    let proofSeen = false;
    let rejectedStatus: string | null = null;
    let commandSent = false;

    const res = await deps.exchange(ip, match.token, {
      initial: { command: "ping" },
      onFrame: (msg) => {
        // Ак-кадр ПОСЛЕ команды: статус не SUCCESS = станция отказала.
        if (commandSent) {
          const status = (msg as { status?: unknown })?.status;
          if (typeof status === "string" && status.toUpperCase() !== "SUCCESS" && rejectedStatus === null) {
            rejectedStatus = status;
          }
          return undefined;
        }
        if (stateSeen) return undefined;
        const st = playbackStateOf(msg);
        if (st === null) return undefined; // ещё не state-кадр
        stateSeen = true;
        keyBefore = playerKeyOf(msg);
        if (cmd === "play") {
          if (st === "playing") { noOpReason = "уже играет"; return undefined; }
          // пауза/загруженная очередь → play; холодный idle → player_continue
          command = st === "paused" ? { command: "play" } : playerContinuePayload();
        } else if (cmd === "stop") {
          if (st !== "playing") { noOpReason = NOT_PLAYING; return undefined; }
          command = { command: "stop" };
        } else {
          // next/prev: без загруженного трека делать нечего
          if (st === "idle" || keyBefore === null) { noOpReason = NOT_PLAYING; return undefined; }
          command = { command: cmd };
        }
        commandSent = true;
        return command;
      },
      stopOn: (msg) => {
        if (proofSeen) return true;
        if (noOpReason !== null && stateSeen) return true;
        if (!commandSent) return false;
        if (cmd === "play") {
          if (playbackStateOf(msg) === "playing") { proofSeen = true; return true; }
        } else if (cmd === "stop") {
          const st = playbackStateOf(msg);
          if (st === "paused" || st === "idle") { proofSeen = true; return true; }
        } else {
          const k = playerKeyOf(msg);
          if (k !== null && keyBefore !== null && k !== keyBefore) { proofSeen = true; return true; }
        }
        return false;
      },
      timeoutMs,
    });

    if (!res.frames.length) {
      return finish({ outcome: "unavailable", intent, text: "Не смогла дотянуться до колонки.", detail: res.error ?? "станция не прислала ни одного кадра" });
    }
    if (rejectedStatus !== null) {
      return finish({ outcome: "rejected", intent, text: "Колонка не приняла команду.", detail: `status=${rejectedStatus}, отправлено: ${JSON.stringify(res.sent)}` });
    }
    if (res.errorKind === "station") {
      return finish({ outcome: "rejected", intent, text: "Колонка не приняла команду.", detail: res.error ?? "" });
    }
    const texts = MEDIA_TEXT[intent];
    if (noOpReason !== null) {
      const text = cmd === "play" ? "Уже играет." : NOT_PLAYING;
      return finish({ outcome: "no_op", intent, text, detail: noOpReason });
    }
    if (proofSeen) {
      return finish({ outcome: "executed", intent, text: texts.executed, detail: `proof=state-кадр, кадров: ${res.frames.length}, мутаций: ${res.sent.length - 1}` });
    }
    if (commandSent) {
      return finish({ outcome: "unconfirmed", intent, text: texts.noProof, detail: `команда ушла, доказательства нет (кадров: ${res.frames.length})` });
    }
    return finish({ outcome: "unavailable", intent, text: "Не смогла дотянуться до колонки.", detail: "state-кадр не получен" });
  }

  // Громкость: ping (чтение) → решение → ОДИН setVolume → state-доказательство.
  let current: number | null = null;
  let target: number | null = null;
  let commandSent = false;
  let noOp = false;
  let proved = false;
  let rejectedStatus: string | null = null;
  const res = await deps.exchange(ip, match.token, {
    initial: { command: "ping" },
    onFrame: (msg) => {
      if (rejectedStatus !== null) return undefined;
      if (commandSent) {
        const status = (msg as { status?: unknown })?.status;
        if (typeof status === "string" && status.toUpperCase() !== "SUCCESS" && rejectedStatus === null) {
          rejectedStatus = status;
        }
        return undefined;
      }
      const status = (msg as { status?: unknown })?.status;
      if (typeof status === "string" && status.toUpperCase() !== "SUCCESS") {
        rejectedStatus = status;
        return undefined;
      }
      const v = volumeOf(msg);
      if (v === null) return undefined;
      current = v;
      const want = intent === "volume.set"
        ? quantizeVolume(args?.level ?? v)
        : quantizeVolume(v + (args?.delta ?? 0));
      if (want === v) { noOp = true; return undefined; } // уже так — мутации не будет
      target = want;
      commandSent = true;
      return { command: "setVolume", volume: fractionOf(want) };
    },
    stopOn: (msg) => {
      if (proved) return true;
      if (noOp) return true;
      if (target !== null && volumeOf(msg) === target) { proved = true; return true; }
      return false;
    },
    timeoutMs,
  });

  if (!res.frames.length) {
    return finish({ outcome: "unavailable", intent, text: "Не смогла дотянуться до колонки.", detail: res.error ?? "станция не прислала ни одного кадра", volume: null });
  }
  if (rejectedStatus !== null) {
    return finish({ outcome: "rejected", intent, text: "Колонка не приняла команду громкости.", detail: `status=${rejectedStatus}, отправлено: ${JSON.stringify(res.sent)}`, volume: current });
  }
  if (res.errorKind === "station") {
    return finish({ outcome: "rejected", intent, text: "Колонка не приняла команду громкости.", detail: res.error ?? "", volume: current });
  }
  if (target !== null && proved) {
    return finish({ outcome: "executed", intent, text: `Громкость ${target}.`, detail: `${current} → ${target} (уровень станции кратен 10 %)`, volume: target });
  }
  if (noOp && current !== null) {
    return finish({ outcome: "no_op", intent, text: `Громкость уже ${current}.`, detail: "уставка равна текущей", volume: current });
  }
  if (commandSent) {
    return finish({ outcome: "unconfirmed", intent, text: "Отправила громкость, но колонка не подтвердила.", detail: `цель ${target}, подтверждения нет`, volume: null });
  }
  return finish({ outcome: "unavailable", intent, text: "Не смогла узнать громкость колонки.", detail: "state-кадр с громкостью не получен", volume: null });
}
