import { stationAddress } from "../station-network.js";
// Локальный IoT-хаб колонки (quasar): список zigbee-устройств + инжект директив.
// Подтверждённый формат (docs/glagol-protocol.md, проверено вживую 2026-11-15):
//   server Push → TDirective{Type:"client_action", Name:"on_off_directive",
//     EndpointId:"iot_zigbee_<hex>", PayloadRaw: proto TOnOffDirective{On, Name}}
//   → OnOffCapability → ZCL 0x00 Off / 0x01 On; toggle — "toggle_on_off_directive" (ZCL 0x02).
// Поле Name в payload (proto-поле 1000) ОБЯЗАТЕЛЬНО — без него maind отвечает ParseFailed.
//
// Транспорт инжекта: форк quasar-bridge (iot_inject.go) на колонке-хабе забирает
// файл /data/opt/quasar-bridge/iot.cases раз в 2 с и шлёт директиву вниз по aliced WS.
// Мы пишем кейс через adb push и дожидаемся iot_case_result в service.log моста.
// Оригинальный бинарь моста iot.cases не забирает — по md5/log даём точный диагноз.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";

const BRIDGE_DIR = "/data/opt/quasar-bridge";
const LMDB_PATH = "/data/quasar/data/zigbee/device.lmdb";
const ORIG_MD5 = "2b61e4248eb52948701e2cd3e8c37be8"; // quasar-bridge.orig на .48

const deviceCache = new Map<string, { at: number; devices: ZigbeeDevice[] }>();
const CACHE_MS = 30_000;

export interface ZigbeeDevice {
  id: string; // EndpointId, напр. iot_zigbee_47906071A538C1A4
  model: string | null; // напр. TS0011 (vendor _TZ3000_…)
  vendor: string | null;
}

/** StationRow.device хранится как host-port (для панели); adb-сериалу нужен host:port. */
export function normalizeSerial(device: string | null | undefined): string | null {
  return stationAddress(device)?.serial ?? null;
}

export interface IotSendResult {
  ok: boolean;
  detail: string;
  ms: number;
}

function adb(serial: string, args: string[], timeoutMs: number): Promise<Buffer> {
  const target = normalizeSerial(serial);
  if (!target) return Promise.reject(new Error("Адрес вне домашней подсети"));
  return new Promise((resolve, reject) => {
    execFile(config.adbPath, ["-s", target, ...args], { timeout: timeoutMs, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout as unknown as Buffer);
    });
  });
}

function adbShellText(serial: string, cmd: string, timeoutMs: number): Promise<string> {
  return adb(serial, ["shell", cmd], timeoutMs).then((b) => b.toString("utf8"));
}

/** Распарсить device.lmdb эвристически: id устройств + рядом лежащие модель/vendor. */
function parseLmdb(buf: Buffer): ZigbeeDevice[] {
  const out = new Map<string, ZigbeeDevice>();
  const idRe = /iot_zigbee_[0-9A-Fa-f]{16}/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(buf.toString("latin1"))) !== null) {
    const id = m[0];
    if (out.has(id)) continue;
    const win = buf.subarray(Math.max(0, m.index - 256), Math.min(buf.length, m.index + 512)).toString("latin1");
    // Модель — [A-Z]{2}[0-9]{4}, НЕ являющаяся частью vendor-id вида _TZ3000_xxx
    const model =
      [...win.matchAll(/[A-Z]{2}[0-9]{4}/g)].find((x) => {
        const i = x.index!;
        const before = i > 0 ? win[i - 1] : "";
        const after = win[i + x[0].length] ?? "";
        return !/[_A-Za-z0-9]/.test(before) && !/[_0-9A-Za-z]/.test(after);
      })?.[0] ?? null;
    const vendor = (win.match(/_[A-Z]{2}[0-9]{4}_[a-z0-9]+/) ?? [])[0] ?? null;
    out.set(id, { id, model, vendor });
  }
  return [...out.values()];
}

/** Список zigbee-устройств хаба (кэш 30 с). Бинарь читаем через base64-обёртку:
 *  exec-out на этих станциях отдаёт «error: closed», а shell cat манглит CRLF. */
export async function zigbeeDevices(serial: string, timeoutMs: number): Promise<ZigbeeDevice[]> {
  const hit = deviceCache.get(serial);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.devices;
  const b64 = await adbShellText(serial, `base64 ${LMDB_PATH}`, timeoutMs);
  const buf = Buffer.from(b64.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (buf.length < 512) throw new Error("device.lmdb пуст или недочитался");
  const devices = parseLmdb(buf);
  deviceCache.set(serial, { at: Date.now(), devices });
  return devices;
}

/** Матчинг цели: точный id → подстрока id → точная модель → подстрока модели. */
export function matchZigbeeDevice(devices: ZigbeeDevice[], target: string): ZigbeeDevice | null {
  const q = target.trim().toLowerCase();
  if (!q) return null;
  return (
    devices.find((d) => d.id.toLowerCase() === q) ??
    devices.find((d) => d.id.toLowerCase().includes(q)) ??
    devices.find((d) => d.model?.toLowerCase() === q) ??
    devices.find((d) => d.model?.toLowerCase().includes(q)) ??
    null
  );
}

// ---------- proto-пейлоады (ручная сборка, wire format) ----------

/** proto-поле 1000 (wire type 2) со строкой — обязательное поле Name. */
function fieldName(name: string): Buffer {
  const n = Buffer.from(name, "utf8");
  if (n.length >= 128) throw new Error("name too long");
  return Buffer.concat([Buffer.from([0xc2, 0x3e, n.length]), n]);
}

function varint(v: number): Buffer {
  const out: number[] = [];
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}

/** TOnOffDirective{On, Name} — on=true → +field1 varint 1; on=false — только Name.
 *  Экспортирован для alfred/live-local.ts (локальный провайдер Alfred live). */
export function onOffPayload(on: boolean): string {
  const body = on ? Buffer.concat([fieldName("on_off_directive"), Buffer.from([0x08, 0x01])]) : fieldName("on_off_directive");
  return body.toString("base64");
}

/** TToggleOnOffDirective{Name} — payload из одного Name. */
function togglePayload(): string {
  return fieldName("toggle_on_off_directive").toString("base64");
}

/** TTransitionLevelDirective{Level, Name} — best-effort (хендлер есть в maind,
 *  формат пейлоада не сверен на диммере — на устройствах без level maind честно откажет). */
function levelPayload(pct: number): string {
  const level = Math.max(0, Math.min(254, Math.round((pct * 254) / 100)));
  return Buffer.concat([Buffer.from([0x08]), varint(level), fieldName("set_relative_level_directive")]).toString("base64");
}

export type IotAction = "on" | "off" | "toggle" | "brightness";

function directiveFor(action: IotAction, value: number | null): { name: string; payloadB64: string } {
  switch (action) {
    case "on":
      return { name: "on_off_directive", payloadB64: onOffPayload(true) };
    case "off":
      return { name: "on_off_directive", payloadB64: onOffPayload(false) };
    case "toggle":
      return { name: "toggle_on_off_directive", payloadB64: togglePayload() };
    case "brightness": {
      if (value === null) throw new Error("для brightness нужен value 0–100");
      return { name: "set_relative_level_directive", payloadB64: levelPayload(value) };
    }
  }
}

// ---------- инжект через iot.cases ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Итог исполнения последней директивы с этим именем из maind.log (tail, best-effort). */
async function maindExecution(serial: string, name: string, endpointId: string, timeoutMs: number): Promise<"ok" | "no_handler" | "parse_failed" | null> {
  const tail = await adbShellText(serial, `tail -c 60000 /data/quasar/daemons_logs/maind.log`, timeoutMs);
  const lines = tail.split("\n");
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(name) && lines[i].includes(endpointId)) { idx = i; break; }
    if (lines[i].includes(name)) { idx = i; break; }
  }
  if (idx < 0) return null;
  const block = lines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 8)).join("\n");
  if (block.includes("Failed to find handler")) return "no_handler";
  if (/ParseFailed|parse failed/i.test(block)) return "parse_failed";
  if (block.includes("completed=SUCCESS")) return "ok";
  return null;
}

/**
 * Отправить client_action-директиву устройству через форк моста.
 * Пишет iot.cases, поллит service.log до waitMs: iot_case_result с нашим id.
 * Таймаут — диагноз по md5 бинаря: оригинал (не забирает iot.cases) vs форк.
 */
export async function sendZigbeeDirective(
  serial: string,
  endpointId: string,
  action: IotAction,
  value: number | null,
  waitMs: number
): Promise<IotSendResult> {
  const t0 = Date.now();
  let d: { name: string; payloadB64: string };
  try {
    d = directiveFor(action, value);
  } catch (e) {
    return { ok: false, detail: String(e), ms: Date.now() - t0 };
  }
  const caseId = `sh${Date.now().toString(36)}${Math.floor(Math.random() * 36).toString(36)}`;
  const line = JSON.stringify({ id: caseId, type: "client_action", name: d.name, endpoint_id: endpointId, payload_b64: d.payloadB64, via: "push" });

  const tmp = path.join(os.tmpdir(), `${caseId}.iot`);
  fs.writeFileSync(tmp, line + "\n", { mode: 0o600 });
  try {
    // Чистим остатки прошлых прогонов (после панади/таймаута .taken может остаться).
    await adbShellText(serial, `rm -f ${BRIDGE_DIR}/iot.cases ${BRIDGE_DIR}/iot.cases.taken`, 2000).catch(() => {});
    await adb(serial, ["push", tmp, `${BRIDGE_DIR}/iot.cases`], Math.min(3000, waitMs));
  } catch (e) {
    fs.unlinkSync(tmp);
    return { ok: false, detail: `adb push не прошёл: ${String(e).slice(0, 120)}`, ms: Date.now() - t0 };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* уже убрали */ }
  }

  // Мост забирает файл тикером раз в 2 с (неравномерно — до ~4 с при неудачном фазинге);
  // ждём iot_case_result с нашим id, поллим лог чуть дольше дедлайна снаружи.
  const deadline = Date.now() + Math.max(2500, waitMs - (Date.now() - t0) - 300);
  let lastTail = "";
  for (;;) {
    await sleep(700);
    try {
      const tail = await adbShellText(serial, `tail -c 40000 ${BRIDGE_DIR}/service.log`, 2500);
      lastTail = tail;
      const hit = tail.split("\n").reverse().find((l) => l.includes(`iot_case_result`) && l.includes(`"id":"${caseId}"`));
      if (hit) {
        await adbShellText(serial, `rm -f ${BRIDGE_DIR}/iot.cases ${BRIDGE_DIR}/iot.cases.taken`, 2000).catch(() => {});
        if (!hit.includes('"outcome":"sent"')) {
          const err = (hit.match(/"error":"([^"]*)"/) ?? [])[1] ?? hit.slice(0, 160);
          return { ok: false, detail: `мост вернул: ${err}`, ms: Date.now() - t0 };
        }
        // Мост доставил maind. Гround truth исполнения — maind.log: SUCCESS / нет хендлера / ParseFailed.
        const exec = await maindExecution(serial, d.name, endpointId, 2500).catch(() => null);
        if (exec === "ok") {
          return { ok: true, detail: `директива ${d.name} исполнена (${endpointId})`, ms: Date.now() - t0 };
        }
        if (exec === "no_handler") {
          return { ok: false, detail: `maind: у устройства ${endpointId} нет хендлера для ${d.name} (не поддерживает?)`, ms: Date.now() - t0 };
        }
        if (exec === "parse_failed") {
          return { ok: false, detail: `maind: ParseFailed на ${d.name} — формат пейлоада не подошёл`, ms: Date.now() - t0 };
        }
        return { ok: true, detail: `мост подтвердил отправку директивы ${d.name} → ${endpointId} (исполнение не прочитано из maind.log)`, ms: Date.now() - t0 };
      }
    } catch {
      /* раунд не вышел — пробуем ещё */
    }
    if (Date.now() >= deadline) break;
  }
  await adbShellText(serial, `rm -f ${BRIDGE_DIR}/iot.cases ${BRIDGE_DIR}/iot.cases.taken`, 2000).catch(() => {});

  // Не дождались — диагноз по бинарю моста.
  try {
    const md5 = (await adbShellText(serial, `md5sum ${BRIDGE_DIR}/app/bin/quasar-bridge`, 2500)).trim().split(/\s+/)[0];
    if (md5 === ORIG_MD5) {
      return {
        ok: false,
        detail: `мост не забрал кейс: на колонке оригинальный бинарь (md5=orig) — нужен форк quasar-bridge с iot_inject.go`,
        ms: Date.now() - t0,
      };
    }
    return { ok: false, detail: `мост не ответил iot_case_result за отведённое время (md5=${md5.slice(0, 8)}…, не orig)`, ms: Date.now() - t0 };
  } catch {
    return { ok: false, detail: "мост не ответил, md5 проверить не удалось (adb?)", ms: Date.now() - t0 };
  }
}
