/**
 * Alfred live — ЛОКАЛЬНЫЙ провайдер исполнения через форк quasar-bridge.
 *
 * Путь (подтверждён вживую на .48, docs/glagol-protocol.md):
 *   agent-service пишет JSONL-кейс в /data/opt/quasar-bridge/iot.cases на
 *   колонке-хабе (adb push) → вотчер форка забирает файл → шлёт станции
 *   server Push с TDirective{Type:"client_action", Name:"on_off_directive",
 *   EndpointId:<zigbee id>, PayloadRaw:proto} → maind маршрутизирует по
 *   EndpointId на OnOffCapability → ZCL 0x01 On / 0x00 Off → в логе maind
 *   `completed=SUCCESS`. Подтверждения: `iot_case_result` (outcome=sent) в
 *   service.log моста + `completed=SUCCESS` в maind.log.
 *
 * Формат кейса (одна JSON-строка; iot_inject.go требует НЕПУСТЫЕ type И name —
 * иначе `bad_directive: need directive_b64 or type+name`; старый формат
 * type/device_id/value форком не читается — полей endpoint_id/payload_b64 в
 * нём нет):
 *   {"id":"<caseId>","type":"client_action","name":"on_off_directive",
 *    "endpoint_id":"iot_zigbee_<16 hex>","payload_b64":"<proto>","via":"push"}
 *   payload on  = proto TOnOffDirective{Name:"on_off_directive", On:true}
 *                 (поле Name — proto-поле 1000, ОБЯЗАТЕЛЬНО; On — поле 1)
 *   payload off = proto TOnOffDirective{Name:"on_off_directive"}  (On по умолчанию false)
 *
 * Правила исходов (одна попытка, директива не повторяется НИКОГДА):
 *   - executed    — iot_case_result=sent И свежий completed=SUCCESS в maind.log;
 *   - unconfirmed — sent есть, а SUCCESS за остаток бюджета не появился
 *                   (директива дошла до maind, исполнение не подтверждено —
 *                   облаком не дублируем);
 *   - fallback    — bad_directive / молчание моста / отказ adb после ретранспорта /
 *                   ParseFailed или «нет хендлера» в maind: ровно один облачный
 *                   заход решает executor (live.ts). Второго локального POST при
 *                   этом не бывает.
 *
 * adb ненадёжен (No route to host / error: closed): транспорт ретраим РОВНО
 * ОДИН раз (`adb connect <serial>` + повтор той же команды), саму директиву
 * (содержимое кейса и caseId) не меняем и не пере-собираем.
 *
 * Локального чтения состояния из maind.log/логов нет (state-стрим — только
 * по glagol WS, в логах состояний эндпоинтов не пишется): readback состояния
 * остаётся прежним облачным; после SUCCESS исполнения кэш подтверждается от
 * самого факта completed=SUCCESS (это подтверждение исполнения, а не догадка).
 *
 * Opt-in и дефолт: без ALFRED_LIVE_LOCAL_SERIAL провайдер выключен (handles()
 * false для любого устройства) — облачный путь по умолчанию не меняется.
 * Включается только для устройств из ALFRED_LIVE_DEVICES, у которых есть
 * zigbee id: либо сам deviceId вида iot_zigbee_<16 hex>, либо запись в
 * ALFRED_LIVE_LOCAL_MAP (cloudId=iot_zigbee_…). Прочие id — облако.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import { normalizeSerial, onOffPayload } from "../mcp/quasar-local.js";

const BRIDGE_DIR = "/data/opt/quasar-bridge";
const BRIDGE_LOG = `${BRIDGE_DIR}/service.log`;
const MAIND_LOG = "/data/quasar/daemons_logs/maind.log";
const DIRECTIVE_NAME = "on_off_directive";
const ZIGBEE_ID_RE = /^iot_zigbee_[0-9A-Fa-f]{16}$/;

export interface LiveLocalConfig {
  /** adb serial колонки-хаба с форком (host:port). Пусто — провайдер выключен. */
  serial: string;
  /** Общий бюджет локальной попытки (baseline + push + поллинг до результата). */
  budgetMs: number;
  /** Пауза между поллами логов. */
  pollMs: number;
  /** Потолок одного adb-вызова (обрезается остатком бюджета). */
  adbTimeoutMs: number;
}

export type LiveLocalKind = "executed" | "unconfirmed" | "fallback";

export interface LiveLocalResult {
  kind: LiveLocalKind;
  /** Короткая диагностика для audit (без id устройства и текста). */
  reason: string;
  ms: number;
  caseId?: string;
}

/** Минимальный интерфейс провайдера для executor'а (deps.local). */
export interface LiveLocalProviderLike {
  handles(deviceId: string): boolean;
  execute(deviceId: string, action: "turn_on" | "turn_off"): Promise<LiveLocalResult>;
}

export interface LiveLocalDeps {
  /** Полный набор adb-аргументов (включая -s/serial, если нужен). */
  adb?: (args: string[], timeoutMs: number) => Promise<Buffer>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Запись tmp-файла кейса; возвращает путь. Подменяется в тестах. */
  writeCase?: (content: string) => string;
  removeFile?: (p: string) => void;
  cfg?: Partial<LiveLocalConfig>;
}

function defaultAdb(args: string[], timeoutMs: number): Promise<Buffer> {
  const serial = normalizeSerial(args[1]);
  if ((args[0] !== "-s" && args[0] !== "connect") || !serial) return Promise.reject(new Error("Адрес вне домашней подсети"));
  args = [args[0], serial, ...args.slice(2)];
  return new Promise((resolve, reject) => {
    execFile(config.adbPath, args, { timeout: timeoutMs, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout as unknown as Buffer);
    });
  });
}

/** Транспортные отказы adb (ретранспорт имеет смысл); бизнес-ошибки shell — нет. */
function isTransportError(e: unknown): boolean {
  const msg = String(e);
  return (
    /no route to host|error:\s*closed|device offline|device not found|connection refused|connection reset|cannot connect|eof|ECONNRESET|EHOSTUNREACH/i.test(msg) ||
    (typeof e === "object" && e !== null && "killed" in e && (e as { killed?: boolean }).killed === true)
  );
}

function configFromEnv(): LiveLocalConfig {
  return {
    serial: normalizeSerial(config.alfredLiveLocalSerial) ?? "",
    budgetMs: config.alfredLiveLocalBudgetMs,
    pollMs: 350,
    adbTimeoutMs: 1200,
  };
}

/** Zigbee endpoint id для cloud deviceId: явная запись карты или сам id. */
export function resolveZigbeeEndpoint(map: Record<string, string>, deviceId: string): string | null {
  const z = map[deviceId];
  if (typeof z === "string" && ZIGBEE_ID_RE.test(z)) return z;
  if (ZIGBEE_ID_RE.test(deviceId)) return deviceId;
  return null;
}

/** Собрать JSONL-строку кейса iot.cases (см. шапку модуля — эталонный формат). */
export function buildIotCaseLine(caseId: string, endpointId: string, on: boolean): string {
  return JSON.stringify({
    id: caseId,
    type: "client_action",
    name: DIRECTIVE_NAME,
    endpoint_id: endpointId,
    payload_b64: onOffPayload(on),
    via: "push",
  });
}

/** Исход исполнения из свежего tail maind.log (best-effort, без выдумок). */
export function parseMaindTail(tail: string, endpointId: string, baselineSuccess: number | null): "ok" | "no_handler" | "parse_failed" | null {
  const lines = tail.split("\n");
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(endpointId) && lines[i].includes(DIRECTIVE_NAME)) { idx = i; break; }
  }
  if (idx < 0) return null;
  const block = lines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 8)).join("\n");
  if (block.includes("Failed to find handler")) return "no_handler";
  if (/ParseFailed|parse failed/i.test(block)) return "parse_failed";
  if (block.includes("completed=SUCCESS")) {
    // Без baseline рискуем поймать чужой/старый SUCCESS; с baseline требуем
    // прироста за нашу команду (baseline снимается сразу перед push).
    if (baselineSuccess !== null) {
      const count = (tail.match(/completed=SUCCESS/g) ?? []).length;
      if (count <= baselineSuccess) return null;
    }
    return "ok";
  }
  return null;
}

/** Outcome из строки iot_case_result service.log моста (slog JSON). */
export function parseCaseOutcome(line: string): string | null {
  const m = line.match(/"outcome"\s*:\s*"([^"]+)"/);
  return m ? m[1] : null;
}

export class AlfredLiveLocalProvider implements LiveLocalProviderLike {
  private readonly adbFn: (args: string[], timeoutMs: number) => Promise<Buffer>;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly writeCaseFn: (content: string) => string;
  private readonly removeFileFn: (p: string) => void;

  constructor(private readonly deps: LiveLocalDeps = {}) {
    this.adbFn = deps.adb ?? defaultAdb;
    this.nowFn = deps.now ?? (() => Date.now());
    this.sleepFn = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.writeCaseFn = deps.writeCase ?? defaultWriteCase;
    this.removeFileFn = deps.removeFile ?? ((p) => fs.unlinkSync(p));
  }

  private cfg(): LiveLocalConfig {
    return { ...configFromEnv(), ...this.deps.cfg };
  }

  /**
   * Локальный путь существует только при настроенном serial и разрешимом
   * zigbee id устройства. Всё остальное — прежний облачный путь.
   */
  handles(deviceId: string): boolean {
    const cfg = this.cfg();
    if (!cfg.serial) return false;
    return resolveZigbeeEndpoint(config.alfredLiveLocalMap, deviceId) !== null;
  }

  /**
   * Одна попытка локального исполнения. Жёстко ограничена бюджетом
   * (cfg.budgetMs) по this.now(); внутри бюджета baseline → push → поллинг
   * iot_case_result → ожидание completed=SUCCESS. Директива отправляется
   * ровно один раз: транспорт ретраим один раз, содержимое кейса не меняем.
   */
  async execute(deviceId: string, action: "turn_on" | "turn_off"): Promise<LiveLocalResult> {
    const t0 = this.nowFn();
    const cfg = this.cfg();
    const deadline = t0 + Math.max(100, cfg.budgetMs);
    const endpointId = resolveZigbeeEndpoint(config.alfredLiveLocalMap, deviceId);
    if (!endpointId) {
      return { kind: "fallback", reason: "no_endpoint", ms: this.nowFn() - t0 };
    }
    if (!cfg.serial) {
      return { kind: "fallback", reason: "no_serial", ms: this.nowFn() - t0 };
    }
    const on = action === "turn_on";
    const caseId = `ll${Date.now().toString(36)}${Math.floor(Math.random() * 36).toString(36)}`;
    const line = buildIotCaseLine(caseId, endpointId, on);
    const remaining = () => deadline - this.nowFn();

    const finish = (kind: LiveLocalKind, reason: string): LiveLocalResult => {
      void this.cleanup();
      return { kind, reason, ms: this.nowFn() - t0, caseId };
    };

    // 1) Baseline maind.log: сколько completed=SUCCESS уже в хвосте — свежий
    //    SUCCESS должен прибавиться (иначе в блоке может лежать старый SUCCESS).
    let baseline: number | null = null;
    if (remaining() > 0) {
      try {
        const tail = await this.shell(`tail -c 60000 ${MAIND_LOG}`, remaining());
        baseline = (tail.match(/completed=SUCCESS/g) ?? []).length;
      } catch {
        baseline = null; // не выдумываем: fallback на block-эвристику
      }
    }

    // 2) Push кейса. Один ретрай ТРАНСПОРТА (adb connect + та же команда);
    //    содержимое кейса и caseId не меняются.
    if (remaining() <= 0) return finish("fallback", "local_budget_baseline");
    const tmp = this.writeCaseFn(line + "\n");
    try {
      await this.transport((ms) => this.adbFn(["-s", cfg.serial!, "push", tmp, `${BRIDGE_DIR}/iot.cases`], ms), remaining());
    } catch {
      try { this.removeFileFn(tmp); } catch { /* уже убран */ }
      return finish("fallback", "adb_push_failed");
    }
    try { this.removeFileFn(tmp); } catch { /* уже убран */ }

    // 3) iot_case_result с нашим id в service.log моста.
    let sent = false;
    for (;;) {
      if (remaining() <= 0) return finish("fallback", "no_case_result");
      let tail: string;
      try {
        tail = await this.shell(`tail -c 40000 ${BRIDGE_LOG}`, remaining());
      } catch {
        tail = ""; // раунд не вышел (транспорт уже ретраился внутри shell)
      }
      const hit = tail.split("\n").reverse().find((l) => l.includes("iot_case_result") && l.includes(`"id":"${caseId}"`));
      if (hit) {
        const outcome = parseCaseOutcome(hit) ?? "unknown";
        if (outcome !== "sent") {
          // bad_directive/send_failed/… — директива не доставлена: один облачный заход.
          return finish("fallback", `bridge_${outcome}`);
        }
        sent = true;
        break;
      }
      const pause = Math.min(cfg.pollMs, remaining());
      if (pause <= 0) return finish("fallback", "no_case_result");
      await this.sleepFn(pause);
    }
    if (!sent) return finish("fallback", "no_case_result");

    // 4) completed=SUCCESS в maind.log в остатке бюджета. Только он даёт
    //    executed; молчание после sent — честный unconfirmed (без облачного дубля).
    for (;;) {
      if (remaining() <= 0) return finish("unconfirmed", "no_success_in_budget");
      let tail: string;
      try {
        tail = await this.shell(`tail -c 60000 ${MAIND_LOG}`, remaining());
      } catch {
        tail = ""; // раунд не вышел — ждём следующий, бюджет общий
      }
      const r = parseMaindTail(tail, endpointId, baseline);
      if (r === "ok") return finish("executed", "completed_success");
      if (r === "no_handler") return finish("fallback", "maind_no_handler");
      if (r === "parse_failed") return finish("fallback", "maind_parse_failed");
      const pause = Math.min(cfg.pollMs, remaining());
      if (pause <= 0) return finish("unconfirmed", "no_success_in_budget");
      await this.sleepFn(pause);
    }
  }

  private shell(cmd: string, budgetMs: number): Promise<string> {
    return this.transport((ms) => this.adbFn(["-s", this.cfg().serial!, "shell", cmd], ms), budgetMs).then((b) => b.toString("utf8"));
  }

  /**
   * Один ретрай транспорта: при транспортном отказе — `adb connect <serial>`
   * (best-effort) и повтор той же команды. Ровно один раз, второго нет.
   */
  private async transport<T>(fn: (ms: number) => Promise<T>, budgetMs: number): Promise<T> {
    const perCall = Math.max(1, Math.min(this.cfg().adbTimeoutMs, budgetMs));
    try {
      return await fn(perCall);
    } catch (e) {
      if (!isTransportError(e)) throw e;
      const serial = this.cfg().serial;
      if (!serial || !serial.includes(":")) throw e; // USB-serial: connect не применим
      await this.adbFn(["connect", serial], Math.min(1500, budgetMs)).catch(() => {});
      return await fn(Math.max(1, Math.min(this.cfg().adbTimeoutMs, budgetMs)));
    }
  }

  /** Остатки кейсов после панади/таймаута — убираем, не влияет на исход. */
  private cleanup(): Promise<void> {
    return this.shell(`rm -f ${BRIDGE_DIR}/iot.cases ${BRIDGE_DIR}/iot.cases.taken`, this.cfg().adbTimeoutMs).then(
      () => undefined,
      () => undefined,
    );
  }
}

function defaultWriteCase(content: string): string {
  const p = path.join(os.tmpdir(), `alfred-live-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}.iot`);
  fs.writeFileSync(p, content, { mode: 0o600 });
  return p;
}

let shared: AlfredLiveLocalProvider | null = null;

/** Ленивый синглтон для live.ts (прод-конфиг из env; без env — выключен). */
export function getLiveLocalProvider(): AlfredLiveLocalProvider {
  if (!shared) shared = new AlfredLiveLocalProvider();
  return shared;
}

/** Тестовый хук: подменить провайдер (null — сброс к ленивому прод-конфигу). */
export function _setLiveLocalProviderForTests(p: AlfredLiveLocalProvider | null): void {
  shared = p;
}
