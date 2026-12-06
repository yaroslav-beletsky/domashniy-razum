import { panelRequest } from "../panel-client.js";
import { stationAddress } from "../station-network.js";
// Встроенные инструменты агента для управления колонками.
// Внешние вызовы идут в панель station-llm или к колонке, не в Home Assistant.
// Контекст станции (ctx?.station) приходит из loop/runner.ts — без него инструменты
// управления колонкой честно отвечают, что не знают, с какой колонки говорят.
import { background } from '../background.js';
import { notify, type RunTrace } from '../notify/max.js';
import type { StationRow } from "../db.js";
import type { ToolCallOutcome } from "./pool.js";
import { announcePayload, glagolCommand } from "./glagol.js";
import { resolveStation } from "./stations.js";
export interface ToolContext {
  trace?: RunTrace;
  station: StationRow | null;
  clarification?: import('./cloud-target.js').PendingClarification;
  clarificationReply?: string;
  // Per-call clock/scheduler: tests can advance voice waits without consuming
  // discovery budget through cold-start/CPU scheduling. HTTP signals remain real.
  timing?: {
    now: () => number;
    schedule: (callback: () => void, ms: number) => () => void;
  };
}

type ToolFn = (args: any, timeoutMs: number, ctx?: ToolContext) => Promise<ToolCallOutcome>;

export interface BuiltinSpec {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
  call: ToolFn;
}

// ---------- helpers ----------

const ok = (ms: number, text: string): ToolCallOutcome => ({ ok: true, ms, text });
const fail = (ms: number, text: string): ToolCallOutcome => ({ ok: false, ms, text });

/** id колонки в панели: device host:port → host-port. */
function stationPanelId(station: StationRow | null | undefined): string | null {
  return stationAddress(station?.device)?.panelId ?? null;
}

function noStation(ms: number): ToolCallOutcome {
  return fail(ms, "не знаю, с какой колонки идёт запрос (нет контекста станции)");
}

/** GET/POST к панели; панель отвечает {ok, error?, snapshot?…}. Ошибки сети → ok=false. */
async function panelGet(path: string, timeoutMs: number): Promise<{ status: number; body: any; ms: number }> {
  return panelRequest("GET", path, timeoutMs);
}

async function panelPost(path: string, payload: Record<string, unknown>, timeoutMs: number) {
  return panelRequest("POST", path, timeoutMs, payload);
}

/** Фолбэк для snapshot: панель при ошибке отдаёт {ok:false,error} или 502. */
function panelFail(prefix: string, r: { status: number; body: any; ms: number }): ToolCallOutcome {
  const msg = r.body?.error ? String(r.body.error) : `HTTP ${r.status}`;
  return fail(r.ms, `${prefix}: ${msg}`);
}

interface Snapshot {
  volume: number | null;
  muted: boolean | null;
  mic: { supported: boolean; gain: number | null; muted: boolean | null };
  bt: { powered: boolean | null; devices: { name: string }[] | null; discoverable: boolean | null; pairable: boolean | null; alias: string | null };
  led: { available: boolean; r: number | null; g: number | null; b: number | null };
  ledPanel: { available: boolean; pattern: string | null };
  wifi: { ssid: string | null; ip: string | null; state: string | null };
  temp: number | null;
  alarms: number | null;
}

async function getSnapshot(id: string, timeoutMs: number): Promise<{ snap?: Snapshot; err?: ToolCallOutcome }> {
  const r = await panelGet(`/api/stations/${id}/control`, timeoutMs);
  if (!r.body?.ok || !r.body?.snapshot) return { err: panelFail("станция не отвечает", r) };
  return { snap: r.body.snapshot as Snapshot };
}

/** Действие к панели без ожидания свежего snapshot (nosnap) — укладывается в бюджет tool. */
async function applyNoSnap(id: string, action: Record<string, unknown>, timeoutMs: number): Promise<ToolCallOutcome> {
  const r = await panelPost(`/api/stations/${id}/control`, { ...action, nosnap: true }, timeoutMs);
  if (!r.body?.ok) return panelFail("не получилось", r);
  return ok(r.ms, "готово");
}

/**
 * «Делай, не дожидаясь»: для медленных действий (bluetooth.power ~1.8 с, led.panel — дольше).
 * Шлём POST и ждём не дольше waitMs; если панель не успела — действие всё равно применится
 * на колонке (handler панели отработает до конца), а мы честно отвечаем «делаю».
 */
async function applyAsync(id: string, action: Record<string, unknown>, waitMs: number, doingText: string, ctx?: ToolContext): Promise<ToolCallOutcome> {
  const t0 = Date.now();
  const p = panelPost(`/api/stations/${id}/control`, { ...action, nosnap: true }, 15_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([p, new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),waitMs);})]);
    if(r===null) {
      const lateFail = (details:string) => notify({kind:'tool.async_failed',station:ctx?.station,traceId:ctx?.trace?.traceId,
        userText:ctx?.trace?.userText,agent:ctx?.trace?.agent,details:`Пользователю уже ответили «делаю». Команда: ${JSON.stringify(action)}. ${details}`});
       background(p.then(result=>{if(result.status>=400 || result.body?.ok===false) lateFail(result.body?.error ?? `HTTP ${result.status}`);},()=>lateFail('Ошибка сети или timeout 15000 мс')));
      return { ...ok(Date.now()-t0,`${doingText} — применяется, это занимает несколько секунд`), pending: true };
    }
    if (r.status>=400 || r.body?.ok===false) return panelFail("не получилось", r);
    return ok(Date.now() - t0, "готово");
  } catch {
    return fail(Date.now()-t0,'Не удалось отправить команду панели');
  } finally {
    if(timer) clearTimeout(timer);
  }
}

// ---------- колонки ----------

/** Громкость и приглушение ТЕКУЩЕЙ колонки. */
export const BUILTIN_STATION_VOLUME: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__station_volume",
    description:
      "Громкость этой колонки: задать уровень 0–100, изменить относительно (±), включить/выключить приглушение. Звони, когда просят сделать громче/тише, задать громкость или замолчать.",
    parameters: {
      type: "object",
      properties: {
        level: { type: "number", description: "абсолютная громкость 0–100" },
        delta: { type: "number", description: "относительное изменение, например 10 или -10" },
        mute: { type: "string", enum: ["on", "off"], description: "on — приглушить, off — вернуть звук" },
      },
      additionalProperties: false,
    },
  },
  call: async (args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const id = stationPanelId(ctx?.station);
    if (!id) return noStation(Date.now() - t0);
    const level = typeof args?.level === "number" ? Math.round(Math.max(0, Math.min(100, args.level))) : null;
    const delta = typeof args?.delta === "number" ? Math.round(args.delta) : null;
    const mute = args?.mute === "on" || args?.mute === "off" ? args.mute : null;
    if (level === null && delta === null && mute === null) return fail(Date.now() - t0, "нужен level, delta или mute");

    // delta считаем от текущей громкости — один snapshot на всё действие
    let current: number | null = null;
    if (delta !== null) {
      const { snap, err } = await getSnapshot(id, Math.min(timeoutMs, 2200));
      if (err) return err;
      if (snap!.volume === null) return fail(Date.now() - t0, "не прочиталась текущая громкость");
      current = snap!.volume;
    }

    if (mute !== null) {
      const r = await applyNoSnap(id, { action: "volume.mute", muted: mute === "on" }, Math.min(timeoutMs, 2200));
      if (!r.ok) return r;
    }
    if (level !== null || delta !== null) {
      const target = level !== null ? level : Math.round(Math.max(0, Math.min(100, current! + delta!)));
      const r = await applyNoSnap(id, { action: "volume.set", value: target }, Math.min(timeoutMs, 2200));
      if (!r.ok) return r;
    }
    const parts: string[] = [];
    if (mute === "on") parts.push("приглушила");
    if (mute === "off") parts.push("вернула звук");
    if (level !== null) parts.push(`громкость ${level}%`);
    else if (delta !== null) parts.push(`громкость ${Math.round(Math.max(0, Math.min(100, current! + delta!)))}% (была ${current}%)`);
    return ok(Date.now() - t0, parts.join(", "));
  },
};

/** Подсветка ТЕКУЩЕЙ колонки: ночник/свеча/лава-лампа на midi, цвет на mini, выключить. */
export const BUILTIN_STATION_LED: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__station_led",
    description:
      "Подсветка этой колонки: включить режим (night_light — ночник, candle — свеча, lavalamp — лава-лампа) или выключить. На колонке midi работают паттерны, на mini — однотонный свет.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["night_light", "candle", "lavalamp", "off"], description: "режим подсветки или off" },
      },
      required: ["mode"],
      additionalProperties: false,
    },
  },
  call: async (args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const id = stationPanelId(ctx?.station);
    if (!id) return noStation(Date.now() - t0);
    const mode = String(args?.mode ?? "");
    if (mode === "off") {
      // led.off на midi глушит паттерн серией чёрных кадров — может длиться дольше бюджета
      return applyAsync(id, { action: "led.off" }, Math.min(timeoutMs, 1500), "выключаю подсветку", ctx);
    }
    if (!["night_light", "candle", "lavalamp"].includes(mode)) {
      return fail(Date.now() - t0, "режим: night_light | candle | lavalamp | off");
    }
    const { snap, err } = await getSnapshot(id, Math.min(timeoutMs, 2200));
    if (err) return err;
    if (snap!.ledPanel.available) {
      // midi: паттерн — конвертация и запуск проигрывателя долгие, не блокируемся
      return applyAsync(id, { action: "led.panel", pattern: mode }, Math.min(timeoutMs, 1200), `включаю подсветку ${mode}`, ctx);
    }
    if (snap!.led.available) {
      // mini: кольцевые LED — мягкий тёплый свет по умолчанию
      return applyNoSnap(id, { action: "led.set", r: 255, g: 160, b: 80 }, Math.min(timeoutMs, 2200)).then((r) =>
        r.ok ? ok(r.ms, `включила подсветку (${mode} на этой колонке — однотонный свет)`) : r
      );
    }
    return fail(Date.now() - t0, "подсветка не поддерживается на этой колонке");
  },
};

/** Bluetooth ТЕКУЩЕЙ колонки. */
export const BUILTIN_STATION_BLUETOOTH: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__station_bluetooth",
    description:
      "Bluetooth этой колонки: включить/выключить, сделать видимой для сопряжения (discoverable) или разрешить сопряжение (pairable).",
    parameters: {
      type: "object",
      properties: {
        power: { type: "string", enum: ["on", "off"], description: "включить или выключить Bluetooth" },
        discoverable: { type: "boolean", description: "видимость для других устройств" },
        pairable: { type: "boolean", description: "разрешить сопряжение" },
      },
      additionalProperties: false,
    },
  },
  call: async (args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const id = stationPanelId(ctx?.station);
    if (!id) return noStation(Date.now() - t0);
    const power = args?.power === "on" || args?.power === "off" ? args.power : null;
    const discoverable = typeof args?.discoverable === "boolean" ? args.discoverable : null;
    const pairable = typeof args?.pairable === "boolean" ? args.pairable : null;
    if (power === null && discoverable === null && pairable === null) return fail(Date.now() - t0, "нужен power, discoverable или pairable");

    const parts: string[] = [];
    // power переключается ~1.8 с — шлём и не блокируемся сверх бюджета
    if (power !== null) {
      const r = await applyAsync(id, { action: "bluetooth.power", on: power === "on" }, Math.min(timeoutMs, 1800), `bluetooth ${power === "on" ? "включаю" : "выключаю"}`, ctx);
      if (!r.ok) return r;
      parts.push(power === "on" ? "bluetooth включён" : "bluetooth выключен");
    }
    if (discoverable !== null) {
      const r = await applyNoSnap(id, { action: "bluetooth.discoverable", on: discoverable }, Math.min(timeoutMs, 2000));
      if (!r.ok) return r;
      parts.push(discoverable ? "видимость включена" : "видимость выключена");
    }
    if (pairable !== null) {
      const r = await applyNoSnap(id, { action: "bluetooth.pairable", on: pairable }, Math.min(timeoutMs, 2000));
      if (!r.ok) return r;
      parts.push(pairable ? "сопряжение разрешено" : "сопряжение запрещено");
    }
    return ok(Date.now() - t0, parts.join(", "));
  },
};

/** Микрофон ТЕКУЩЕЙ колонки. */
export const BUILTIN_STATION_MIC: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__station_mic",
    description: "Микрофон этой колонки: заглушить (mute on) или вернуть (mute off).",
    parameters: {
      type: "object",
      properties: { mute: { type: "string", enum: ["on", "off"], description: "on — заглушить микрофон, off — вернуть" } },
      required: ["mute"],
      additionalProperties: false,
    },
  },
  call: async (args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const id = stationPanelId(ctx?.station);
    if (!id) return noStation(Date.now() - t0);
    const mute = args?.mute === "on" || args?.mute === "off" ? args.mute : null;
    if (!mute) return fail(Date.now() - t0, "mute: on | off");
    const r = await applyNoSnap(id, { action: "mic.mute", muted: mute === "on" }, Math.min(timeoutMs, 2200));
    if (!r.ok) return r;
    return ok(Date.now() - t0, mute === "on" ? "микрофон заглушен" : "микрофон включён");
  },
};

/** Состояние ТЕКУЩЕЙ колонки: короткая сводка из snapshot. */
export const BUILTIN_STATION_STATUS: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__station_status",
    description: "Состояние этой колонки: громкость, приглушение, bluetooth, wi-fi, температура, подсветка, микрофон. Звони, когда спрашивают «что там у тебя/у колонки».",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  call: async (_args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const id = stationPanelId(ctx?.station);
    if (!id) return noStation(Date.now() - t0);
    const { snap, err } = await getSnapshot(id, Math.min(timeoutMs, 2400));
    if (err) return err;
    const s = snap!;
    const parts: string[] = [];
    if (s.volume !== null) parts.push(`громкость ${s.volume}%${s.muted ? " (звук приглушён)" : ""}`);
    if (s.mic?.supported) parts.push(s.mic.muted ? "микрофон заглушен" : "микрофон открыт");
    if (s.bt.powered !== null) {
      const n = s.bt.devices?.length ?? 0;
      parts.push(s.bt.powered ? `bluetooth включён, устройств: ${n}` : "bluetooth выключен");
    }
    if (s.ledPanel.available) parts.push(s.ledPanel.pattern ? `подсветка: ${s.ledPanel.pattern}` : "подсветка выключена");
    else if (s.led.available) parts.push(s.led.r || s.led.g || s.led.b ? "кольцо светится" : "кольцо не светится");
    if (s.wifi?.ssid) parts.push(`wi-fi «${s.wifi.ssid}»${s.wifi.ip ? `, ip ${s.wifi.ip}` : ""}`);
    if (s.temp !== null) parts.push(`температура ${s.temp}°C`);
    if (s.alarms !== null && s.alarms > 0) parts.push(`будильников: ${s.alarms}`);
    return ok(Date.now() - t0, parts.join(". ") || "состояние прочитать не удалось");
  },
};

// ---------- передача между колонками (локальный glagold) ----------

/**
 * Сказать фразу на ДРУГОЙ колонке — локальный glagold-протокол станции (порт 1961):
 * serverAction update_form сценария «повтори фразу» → колонка озвучивает текст
 * голосом Алисы и возвращается в IDLE, без диалога и без облачного NLU.
 * Список станций и GSDK-токены читаются по adb с колонки-донора (GLAGOL_PROBE).
 */
export const BUILTIN_ANNOUNCE: BuiltinSpec = {
  type: "function",
  function: {
    name: "builtin__announce",
    description:
      "Передать сообщение: произнести текст на другой колонке голосом Алисы. Параметры — имя колонки или комната (как в кэше станций: «Детская», «Кабинет») и текст сообщения.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "имя или комната колонки, например «Детская»" },
        text: { type: "string", description: "что сказать, до ~300 символов" },
      },
      required: ["target", "text"],
      additionalProperties: false,
    },
  },
  call: async (args, timeoutMs, ctx) => {
    const t0 = Date.now();
    const target = String(args?.target ?? "").trim();
    const text = String(args?.text ?? "").trim().slice(0, 300);
    if (!target || !text) return fail(Date.now() - t0, "нужны target и text");

    const hit = await resolveStation(target, Math.min(timeoutMs, 2500));
    if ("error" in hit) return fail(Date.now() - t0, hit.error);
    // Себе анонс не шлём: это бесконечный эхо-риск при голосовом цикле.
    const selfId = ctx?.station?.device?.match(/^\d+\.\d+\.\d+\.\d+/)?.[0] ?? null;
    if (selfId && hit.station.ip === selfId) {
      return fail(Date.now() - t0, "это я сама — скажи текст, и я повторю его здесь");
    }
    if (!hit.station.ip) return fail(Date.now() - t0, `у колонки «${hit.station.name}» нет ip в кэше (mDNS ещё не видел её)`);
    if (!hit.token) {
      return fail(Date.now() - t0, `нет свежего токена для «${hit.station.name}» — колонки обновят кэш после перезагрузки/связи друг с другом`);
    }

    const r = await glagolCommand(hit.station.ip, hit.token, announcePayload(text), Math.min(timeoutMs, 2500));
    if (!r.ok) return fail(Date.now() - t0, `колонка «${hit.station.name}»: ${r.detail}`);
    return ok(Date.now() - t0, `сказала на колонке «${hit.station.name}»: ${text.slice(0, 80)}`);
  },
};

/** Все новые встроенные инструменты (кроме builtin__datetime — он в registry.ts). */
export const BUILTIN_TOOLS: BuiltinSpec[] = [
  BUILTIN_STATION_VOLUME,
  BUILTIN_STATION_LED,
  BUILTIN_STATION_BLUETOOTH,
  BUILTIN_STATION_MIC,
  BUILTIN_STATION_STATUS,
  BUILTIN_ANNOUNCE,
];
