import { stationAddress } from "../station-network.js";
// Локальный glagold-протокол Яндекс.Станций (порт 1961).
// Реверс из прошивок yandexmidi/yandexmini + проверено вживую 2026-11-13:
//  - TLS, сабпротокол WebSocket "json", сервер WebSocket++/0.8.2 шлёт pre-101 кадр
//    server_ping — поэтому фрейминг ручной, стандартные WS-клиенты не подходят.
//  - Каждое сообщение: {conversationToken, id, payload, sentTime}.
//  - conversationToken — JWT (aud=glagol) ВЫПУЩЕННЫЙ ДЛЯ ЦЕЛЕВОЙ станции (sub=deviceId цели).
//    Лежит в /data/quasar/gsdkTokens.json соседних колонок. Кэш станций (имя→id+ip) —
//    в /data/quasar/devices.json. Читаются через adb.
//  - Односторонний TTS без диалога: serverAction update_form сценария
//    personal_assistant.scenarios.quasar.iot.repeat_phrase, слот phrase_to_repeat,
//    resubmit: true → колонка проговаривает текст и возвращается в IDLE.
//  - Один входящий слот на станцию: при занятости сервер закрывает соединение.
import tls from "node:tls";
import crypto from "node:crypto";
import { config } from "../config.js";

const GLAGOL_PORT = 1961;
const MASK = Buffer.from([0x12, 0x34, 0x56, 0x78]);

/**
 * Фактический TLS-адрес. Переопределение не расширяет разрешённую /24;
 * если оно вне LAN, отказываем, а не переходим на другой адрес молча.
 */
export function dialTargetFor(ip: string): { host: string; port: number } | null {
  if (stationAddress(ip)?.ip !== ip) return null;
  const t = config.glagolEndpoints[ip] ?? { host: ip, port: GLAGOL_PORT };
  return stationAddress(t.host)?.ip === t.host && Number.isInteger(t.port) && t.port > 0 && t.port <= 65535 ? t : null;
}

export interface GlagolSendResult {
  ok: boolean;
  detail: string;
  ms: number;
}

/** Собрать WS-кадр (клиент → сервер, обязателен mask). */
function frame(op: number, payload: Buffer): Buffer {
  const L = payload.length;
  let head: Buffer;
  if (L < 126) head = Buffer.from([0x80 | op, 0x80 | L]);
  else if (L < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | op;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(L, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | op;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(L), 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= MASK[i & 3];
  return Buffer.concat([head, MASK, masked]);
}

/** Вырезать готовые кадры из буфера; continuation (op 0) склеиваем с предыдущим текстом. */
function takeFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) break;
    const op = buf[off] & 0x0f;
    let len = buf[off + 1] & 0x7f;
    let hlen = 2;
    if (len === 126) {
      if (buf.length - off < 4) break;
      len = buf.readUInt16BE(off + 2);
      hlen = 4;
    } else if (len === 127) {
      if (buf.length - off < 10) break;
      len = Number(buf.readBigUInt64BE(off + 2));
      hlen = 10;
    }
    if (buf.length - off < hlen + len) break;
    frames.push({ op, payload: buf.subarray(off + hlen, off + hlen + len) });
    off += hlen + len;
  }
  return { frames, rest: buf.subarray(off) };
}

/**
 * Отправить одну glagol-команду на станцию.
 * Сценарий: connect → WS upgrade → первое сообщение с payload {command:"ping"} →
 * ждём первый текстовый кадр (авторизация пройдена) → шлём команду →
 * ждём подтверждения до timeoutMs: текст "speak" в aliceState/outputSpeech → ok,
 * непустой errorCode → fail. Если подтверждения нет — команда всё равно отправлена (ok с пометкой).
 */
export function glagolCommand(
  ip: string,
  token: string,
  payload: unknown,
  timeoutMs: number,
  confirmMs = 2000
): Promise<GlagolSendResult> {
  const t0 = Date.now();
  const target = dialTargetFor(ip);
  if (!target) return Promise.resolve({ ok: false, detail: "Адрес вне домашней подсети", ms: 0 });
  return new Promise<GlagolSendResult>((resolve) => {
    let done = false;
    let upgraded = false;
    let authorized = false;
    let commandSent = false;
    let buf: Buffer = Buffer.alloc(0);
    let textAcc = "";

    const finish = (ok: boolean, detail: string) => {
      if (done) return;
      done = true;
      clearTimeout(globalTimer);
      clearTimeout(sendTimer);
      if (confirmTimer) clearTimeout(confirmTimer);
      try { sock.destroy(); } catch { /* already closed */ }
      resolve({ ok, detail, ms: Date.now() - t0 });
    };

    const sendJson = (obj: unknown) => {
      const body = Buffer.from(
        JSON.stringify({ ...(obj as Record<string, unknown>), sentTime: Math.round(Date.now()) })
      );
      sock.write(frame(0x1, body));
    };

    const sendCommand = () => {
      if (commandSent) return;
      commandSent = true;
      authorized = true; // дошли до отправки = токен либо подтверждён кадром, либо принят молчанием
      sendJson({ conversationToken: token, id: crypto.randomUUID(), payload });
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => {
        finish(true, "отправлено (станция не подтвердила — тихая прошивка)");
      }, Math.max(300, confirmMs));
    };

    // Общий бюджет — внешний timeout; отправка/подтверждение — короткие внутренние.
    const globalTimer = setTimeout(() => {
      finish(commandSent, commandSent ? "отправлено (без подтверждения)" : "таймаут соединения");
    }, Math.max(500, timeoutMs));
    let confirmTimer: NodeJS.Timeout | null = null;
    // Невалидный токен станция отсекает мгновенным закрытием после первого сообщения;
    // если соединение молчит дольше ~0.8 с — токен принят, но прошивка не шлёт state
    // (напр. Station Max) — шлём команду вслепую и честно помечаем «без подтверждения».
    let sendTimer: NodeJS.Timeout = setTimeout(function tick() {
      if (commandSent) return;
      if (!upgraded) {
        sendTimer = setTimeout(tick, 200);
        return;
      }
      sendCommand();
    }, 800);

    const sock = tls.connect({ ...target, rejectUnauthorized: false, timeout: 4000 });
    sock.on("timeout", () => finish(false, "таймаут TLS"));
    sock.on("error", (e) => finish(commandSent, commandSent ? "отправлено (соединение оборвалось)" : `ошибка соединения: ${e.message}`));
    sock.on("close", () => {
      if (!done) finish(commandSent && authorized, commandSent ? "соединение закрыто станцией" : "станция разорвала соединение (токен?)");
    });
    sock.on("connect", () => {
      const key = crypto.randomBytes(16).toString("base64");
      sock.write(
        [
          "GET / HTTP/1.1",
          `Host: ${ip}:${GLAGOL_PORT}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Protocol: json',
          `Origin: https://${ip}:${GLAGOL_PORT}`,
          "",
          "",
        ].join("\r\n")
      );
    });

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        const head = buf.slice(0, idx).toString("utf8");
        buf = buf.slice(idx + 4);
        if (!head.includes(" 101")) return finish(false, "станция не приняла WS-апгрейд");
        upgraded = true;
        // Первое сообщение — сразу с токеном; сервер закроет соединение, если токен не нравится.
        sendJson({ conversationToken: token, id: crypto.randomUUID(), payload: { command: "ping" } });
      }
      const { frames, rest } = takeFrames(buf);
      buf = rest;
      for (const f of frames) {
        if (f.op === 0x9) { sock.write(frame(0xA, f.payload)); continue; } // ping → pong
        if (f.op === 0x8) { finish(commandSent && authorized, "закрыто станцией"); return; }
        if (f.op === 0x1 || f.op === 0x0) {
          textAcc = f.op === 0x1 ? f.payload.toString("utf8") : textAcc + f.payload.toString("utf8");
          if (f.op !== 0x1) continue; // ждём конца continuation
          const text = textAcc;
          textAcc = "";
          if (!authorized) {
            // Первый полный текстовый кадр = авторизация пройдена, соединение живо.
            authorized = true;
            sendCommand();
            continue;
          }
          // Анализ подтверждения/ошибки.
          try {
            const msg = JSON.parse(text);
            const err = msg?.errorCode || msg?.errorText;
            if (err) return finish(false, `станция вернула ошибку: ${String(err).slice(0, 120)}`);
            const state = typeof msg?.aliceState === "string" ? msg.aliceState : typeof msg?.state?.aliceState === "string" ? msg.state.aliceState : "";
            const speech = msg?.outputSpeech || msg?.state?.outputSpeech || "";
            if (/speaking/i.test(state) || (speech && commandSent)) {
              return finish(true, "колонка начала говорить");
            }
          } catch {
            /* не JSON — игнор */
          }
        }
      }
    });
  });
}

/** Payload для одностороннего озвучивания текста (сценарий «повтори фразу»). */
export function announcePayload(text: string): unknown {
  return {
    command: "serverAction",
    serverActionEventPayload: {
      type: "server_action",
      name: "update_form",
      payload: {
        form_update: {
          name: "personal_assistant.scenarios.quasar.iot.repeat_phrase",
          slots: [{ name: "phrase_to_repeat", optional: false, type: "string", value: text }],
        },
        resubmit: true,
      },
    },
  };
}

/** Payload для отправки текстового запроса Алисе (полноценный диалог). */
export function sendTextPayload(text: string): unknown {
  return { command: "sendText", text };
}

/**
 * Реактивный обмен с glagold НА ТОМ ЖЕ транспорте (TLS+WS-фрейминг,
 * envelope {conversationToken, id, payload, sentTime} — см. glagolCommand):
 * opts.initial уходит СРАЗУ после WS-апгрейда (обычно {command:"ping"}:
 * ответ-кадр подтверждает токен), дальше onFrame решает по пришедшим
 * кадрам, какой payload отправить следующим — обмен сам оборачивает его
 * в envelope. До кадра-доказательства (stopOn), ошибки или таймаута.
 *
 * Сверено живьём на midi gen2 (2026-11-27, docs/glagol-protocol.md):
 *  - ответ на ping приходит ~10 мс; каждые ~3.5 с станция шлёт протокольный
 *    WS-ping «server_ping» — отвечаем pong, иначе соединение рвётся;
 *  - ак-кадр команды приходит ~10 мс СО СТАРЫМ state (не доказательство),
 *    новый state — следующим кадром (~0.4–5 с, зависит от команды).
 *
 * Гарантии для канала yandex_service (одна мутация за ход):
 *  - каждый payload (initial и из onFrame) оборачивается в envelope ровно
 *    один раз и попадает в sent;
 *  - onFrame вызывается не чаще одного раза на кадр; повтор отправки — на
 *    совести вызывающего (фасад держит флаг commandSent);
 *  - обрыв НЕ глотается: WS CLOSE с кодом != 1000 и кадр errorCode/errorText
 *    → errorKind "station"; сетевые ошибки/обрыв TCP → "transport";
 *    таймаут — без error: решение по собранным кадрам принимает фасад.
 */
export interface GlagolExchangeResult {
  /** Все payload'ы, ушедшие на станцию: initial + команды из onFrame. */
  sent: unknown[];
  /** Все распарсенные JSON-кадры станции в порядке поступления. */
  frames: unknown[];
  ms: number;
  error?: string;
  /** station — станция сама отказала; transport — не добрались до неё. */
  errorKind?: "station" | "transport";
}

export function glagolExchange(
  ip: string,
  token: string,
  opts: {
    initial: unknown;
    /** Реакция на распарсенный JSON-кадр: следующий payload или undefined (просто слушать). */
    onFrame?: (msg: unknown) => unknown | undefined;
    /** Раннее завершение: кадр-доказательство получен. */
    stopOn?: (msg: unknown) => boolean;
    timeoutMs: number;
  }
): Promise<GlagolExchangeResult> {
  const target = dialTargetFor(ip);
  if (!target) return Promise.resolve({ sent: [], frames: [], error: "Адрес вне домашней подсети", errorKind: "transport", ms: 0 });
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);
    let textAcc = "";
    const sent: unknown[] = [];
    const frames: unknown[] = [];

    const finish = (error?: string, errorKind?: "station" | "transport") => {
      if (done) return;
      done = true;
      clearTimeout(globalTimer);
      // Чистый WS-close по возможности: без него станция логирует stream truncated.
      try { sock.write(frame(0x8, Buffer.from([0x03, 0xe8]))); } catch { /* соединение мертво */ }
      setTimeout(() => { try { sock.destroy(); } catch { /* уже закрыто */ } }, 120).unref?.();
      resolve({ sent, frames, ms: Date.now() - t0, error, errorKind });
    };

    const sendPayload = (payload: unknown) => {
      sock.write(
        frame(
          0x1,
          Buffer.from(
            JSON.stringify({
              conversationToken: token,
              id: crypto.randomUUID(),
              payload,
              sentTime: Math.round(Date.now()),
            })
          )
        )
      );
      sent.push(payload);
    };

    const dispatchFrame = (text: string) => {
      let msg: unknown;
      try { msg = JSON.parse(text); } catch { return; /* не JSON — игнор */ }
      frames.push(msg);
      const m = msg as Record<string, unknown> | null;
      const err = m?.errorCode ?? m?.errorText;
      if (err) {
        finish(`станция вернула ошибку: ${String(err).slice(0, 120)}`, "station");
        return;
      }
      if (opts.stopOn?.(msg)) {
        finish();
        return;
      }
      const next = opts.onFrame?.(msg);
      if (next !== undefined && !done) sendPayload(next);
    };

    const globalTimer = setTimeout(() => finish(), Math.max(500, opts.timeoutMs));

    const sock = tls.connect({
      ...target,
      rejectUnauthorized: false,
      // Бездействие сокета больше бюджета обмена не лимитирует: срок жизни
      // обмена определяет globalTimer.
      timeout: Math.max(4000, opts.timeoutMs + 2000),
    });
    sock.on("timeout", () => finish("таймаут TLS", "transport"));
    sock.on("error", (e) => finish(`ошибка соединения: ${e.message}`, "transport"));
    sock.on("close", () => { if (!done) finish("соединение оборвано", "transport"); });
    sock.on("connect", () => {
      const key = crypto.randomBytes(16).toString("base64");
      sock.write(
        [
          "GET / HTTP/1.1",
          `Host: ${ip}:${GLAGOL_PORT}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Protocol: json',
          `Origin: https://${ip}:${GLAGOL_PORT}`,
          "",
          "",
        ].join("\r\n")
      );
    });

    sock.on("data", (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        const head = buf.slice(0, idx).toString("utf8");
        buf = buf.slice(idx + 4);
        if (!head.includes(" 101")) return finish("станция не приняла WS-апгрейд", "transport");
        upgraded = true;
        // initial (ping) сразу: ответ-кадр подтверждает токен, дальше решает onFrame.
        sendPayload(opts.initial);
      }
      const { frames: wsFrames, rest } = takeFrames(buf);
      buf = rest;
      for (const f of wsFrames) {
        if (done) return;
        if (f.op === 0x9) { sock.write(frame(0xA, f.payload)); continue; } // server_ping → pong
        if (f.op === 0x8) {
          const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1006;
          const reason = f.payload.length > 2 ? f.payload.slice(2).toString("utf8").slice(0, 60) : "";
          if (code === 1000) finish(); // чистое закрытие (в т.ч. эхо нашего close)
          else finish(`станция закрыла соединение: ${code}${reason ? ` ${reason}` : ""}`, "station");
          return;
        }
        if (f.op === 0x1 || f.op === 0x0) {
          textAcc = f.op === 0x1 ? f.payload.toString("utf8") : textAcc + f.payload.toString("utf8");
          if (f.op !== 0x1) continue; // ждём конца continuation
          const text = textAcc;
          textAcc = "";
          dispatchFrame(text);
        }
      }
    });
  });
}
