// Настройки станции, которые владелец меняет из панели: классификатор,
// канал сервисов Яндекса, режим Альфреда, live-гейт, live-устройства,
// разрешённые MCP-серверы, мозг. Хранятся в SQLite, не в env.
//
// Контракт:
//  - каждый голосовой ход берёт неизменяемый снимок (config_version);
//    начатый ход доезжает на своей ревизии, сохранение его не трогает;
//  - сохранение — весь набор целиком + base_version; запись одной
//    транзакцией с условием совпадения версии, иначе 409 и ничего не меняется;
//  - env-списки импортируются в SQLite ровно один раз (отметка в
//    station_config_meta); повторный старт импорт не повторяет;
//  - STATION_CONFIG_SOURCE=env — аварийный режим: читаем прежние env-списки,
//    панель в нём только читает (запись отвечает 409 source=env).
import { db, audit, type StationRow } from "./db.js";
import { config } from "./config.js";
import { ALFRED_MODES, type AlfredMode } from "./alfred/types.js";
import { BRAIN_MODES } from "./brain/modes.js";

export interface StationConfigSnapshot {
  stationId: number;
  device: string;
  configVersion: number;
  classifier: boolean;
  /** Канал сервисов Яндекса. Имеет силу только при включённом классификаторе. */
  yandexService: boolean;
  alfredMode: AlfredMode;
  /** Отдельный гейт live-исполнения: alfred_mode=live сам по себе команд не шлёт. */
  liveEnabled: boolean;
  /** Стабильные ID устройств, которым разрешено live-исполнение. */
  liveDevices: string[];
  /** Разрешённые slug MCP-серверов OpenClaw. */
  mcpServers: string[];
  brain: string;
}

interface StationConfigRow {
  station_id: number;
  config_version: number;
  classifier: number;
  yandex_service: number;
  live_enabled: number;
  live_devices: string;
  mcp_servers: string;
}

const DDL = `
CREATE TABLE IF NOT EXISTS station_config (
  station_id INTEGER PRIMARY KEY REFERENCES stations(id) ON DELETE CASCADE,
  config_version INTEGER NOT NULL DEFAULT 1,
  classifier INTEGER NOT NULL DEFAULT 0,
  yandex_service INTEGER NOT NULL DEFAULT 0,
  live_enabled INTEGER NOT NULL DEFAULT 0,
  live_devices TEXT NOT NULL DEFAULT '[]',
  mcp_servers TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS station_config_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id INTEGER NOT NULL,
  config_version INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  author TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_station_config_history ON station_config_history(station_id, config_version);
CREATE TABLE IF NOT EXISTS station_config_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(DDL);
  ready = true;
}

function jsonList(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

/** Аварийный режим: прежние env-списки, SQLite не читается. */
export function stationConfigFromEnv(): boolean {
  return process.env.STATION_CONFIG_SOURCE === "env";
}

function envSnapshot(station: StationRow): StationConfigSnapshot {
  const live = config.alfredLiveStations.includes(station.device);
  return {
    stationId: station.id,
    device: station.device,
    configVersion: 0,
    classifier: config.lanesClassifierStations.includes(station.device),
    yandexService: config.yandexServiceStations.includes(station.device),
    alfredMode: (ALFRED_MODES as readonly string[]).includes(station.alfred_mode)
      ? (station.alfred_mode as AlfredMode)
      : "off",
    liveEnabled: live,
    liveDevices: live ? [...config.alfredLiveDevices] : [],
    mcpServers: [...config.openClawMcpServers],
    brain: station.brain,
  };
}

function rowToSnapshot(station: StationRow, row: StationConfigRow): StationConfigSnapshot {
  const alfredMode = (ALFRED_MODES as readonly string[]).includes(station.alfred_mode)
    ? (station.alfred_mode as AlfredMode)
    : "off";
  return {
    stationId: station.id,
    device: station.device,
    configVersion: row.config_version,
    classifier: row.classifier === 1,
    yandexService: row.yandex_service === 1,
    alfredMode,
    liveEnabled: row.live_enabled === 1,
    liveDevices: jsonList(row.live_devices),
    mcpServers: jsonList(row.mcp_servers),
    brain: (BRAIN_MODES as readonly string[]).includes(station.brain) ? station.brain : "legacy",
  };
}

export function getStationConfig(station: StationRow): StationConfigSnapshot {
  if (stationConfigFromEnv()) return envSnapshot(station);
  ensure();
  const row = db.prepare("SELECT * FROM station_config WHERE station_id = ?").get(station.id) as StationConfigRow | undefined;
  if (!row) {
    // Станции, которой не было на момент импорта, один раз дочитываем env:
    // пустой снимок молча выключил бы классификатор, включённый списком.
    const fromEnv = envSnapshot(station);
    const t = Date.now();
    db.prepare(
      "INSERT INTO station_config (station_id, config_version, classifier, yandex_service, live_enabled, live_devices, mcp_servers, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      station.id, 1, fromEnv.classifier ? 1 : 0, fromEnv.yandexService ? 1 : 0, fromEnv.liveEnabled ? 1 : 0,
      JSON.stringify(fromEnv.liveDevices), JSON.stringify(fromEnv.mcpServers), t,
    );
    return { ...fromEnv, configVersion: 1 };
  }
  return rowToSnapshot(station, row);
}

export interface ConfigPatch {
  classifier: boolean;
  yandexService: boolean;
  alfredMode: AlfredMode;
  liveEnabled: boolean;
  liveDevices: string[];
  mcpServers: string[];
  brain: string;
}

export class ConfigConflict extends Error {
  constructor(readonly current: StationConfigSnapshot) {
    super("config version conflict");
  }
}

export class ConfigInvalid extends Error {}

/** Канал сервисов без классификатора не имеет смысла: классификатор решает lane. */
export function validateConfig(p: ConfigPatch): void {
  if (!(ALFRED_MODES as readonly string[]).includes(p.alfredMode)) throw new ConfigInvalid(`alfred_mode: ${ALFRED_MODES.join("|")}`);
  if (!(BRAIN_MODES as readonly string[]).includes(p.brain)) throw new ConfigInvalid(`brain: ${BRAIN_MODES.join("|")}`);
  if (p.yandexService && !p.classifier) throw new ConfigInvalid("канал сервисов Яндекса доступен только при включённом классификаторе");
  if (p.liveDevices.some((d) => !/^[A-Za-z0-9_.:-]{1,120}$/.test(d))) throw new ConfigInvalid("live-устройства: только стабильные ID");
  if (p.mcpServers.some((s) => !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(s))) throw new ConfigInvalid("mcp: slug сервера");
  if (p.liveEnabled && p.alfredMode !== "live") throw new ConfigInvalid("live-гейт включается только в режиме Альфреда live");
}

/**
 * Сохранение всего набора одной транзакцией. baseVersion должен совпасть
 * с текущей config_version, иначе ConfigConflict и ноль изменений.
 * Команд устройствам не шлёт.
 */
export interface SaveOptions {
  /** Подтверждённые привязки станции: произвольный ID устройства отклоняется. */
  knownDevices?: string[];
  /** Есть ли glagol-мост. Без моста канал сервисов Яндекса включить нельзя. */
  bridge?: boolean;
}

export function saveStationConfig(
  station: StationRow,
  patch: ConfigPatch,
  baseVersion: number,
  author: string,
  opts: SaveOptions = {},
): StationConfigSnapshot {
  if (stationConfigFromEnv()) throw new ConfigInvalid("STATION_CONFIG_SOURCE=env: панель только читает");
  validateConfig(patch);
  if (opts.knownDevices) {
    const known = new Set(opts.knownDevices);
    const alien = patch.liveDevices.find((d) => !known.has(d));
    if (alien) throw new ConfigInvalid("live-устройства: только из подтверждённых привязок");
  }
  if (opts.bridge === false && patch.yandexService) {
    throw new ConfigInvalid("нет моста до колонки: канал сервисов Яндекса недоступен");
  }
  ensure();
  const write = db.transaction(() => {
    const cur = db.prepare("SELECT config_version FROM station_config WHERE station_id = ?").get(station.id) as
      | { config_version: number }
      | undefined;
    if (!cur || cur.config_version !== baseVersion) {
      throw new ConfigConflict(getStationConfig(station));
    }
    const next = baseVersion + 1;
    const t = Date.now();
    db.prepare(
      `UPDATE station_config SET config_version=?, classifier=?, yandex_service=?, live_enabled=?, live_devices=?, mcp_servers=?, updated_at=? WHERE station_id=? AND config_version=?`,
    ).run(
      next, patch.classifier ? 1 : 0, patch.yandexService ? 1 : 0, patch.liveEnabled ? 1 : 0,
      JSON.stringify(patch.liveDevices), JSON.stringify(patch.mcpServers), t, station.id, baseVersion,
    );
    db.prepare("UPDATE stations SET alfred_mode=?, brain=?, updated_at=? WHERE id=?").run(patch.alfredMode, patch.brain, t, station.id);
    const fresh = getStationConfig({ ...station, alfred_mode: patch.alfredMode, brain: patch.brain });
    db.prepare("INSERT INTO station_config_history (station_id, config_version, snapshot, author, ts) VALUES (?,?,?,?,?)").run(
      station.id, next, JSON.stringify(fresh), author.slice(0, 120), t,
    );
    return fresh;
  });
  const saved = write();
  audit("admin.station.config", { id: station.id, version: saved.configVersion, author: author.slice(0, 120) }, station.id, null);
  return saved;
}

export interface ConfigRevision {
  version: number;
  snapshot: StationConfigSnapshot;
  author: string;
  ts: number;
}

export function configHistory(stationId: number, limit = 20): ConfigRevision[] {
  ensure();
  const rows = db
    .prepare("SELECT config_version, snapshot, author, ts FROM station_config_history WHERE station_id=? ORDER BY config_version DESC LIMIT ?")
    .all(stationId, Math.min(50, Math.max(1, limit))) as { config_version: number; snapshot: string; author: string; ts: number }[];
  return rows.map((r) => ({ version: r.config_version, snapshot: JSON.parse(r.snapshot), author: r.author, ts: r.ts }));
}

/**
 * Одноразовый импорт env-списков. Повторный вызов (и повторный старт
 * процесса) ничего не меняет: отметка env_import_done в meta.
 */
export function importEnvConfigOnce(stations: StationRow[]): { imported: boolean; count: number } {
  if (stationConfigFromEnv()) return { imported: false, count: 0 };
  ensure();
  const done = db.prepare("SELECT value FROM station_config_meta WHERE key='env_import_done'").get() as { value: string } | undefined;
  if (done) return { imported: false, count: 0 };
  const t = Date.now();
  const tx = db.transaction(() => {
    for (const s of stations) {
      const snap = envSnapshot(s);
      db.prepare(
        `INSERT INTO station_config (station_id, config_version, classifier, yandex_service, live_enabled, live_devices, mcp_servers, updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(station_id) DO NOTHING`,
      ).run(
        s.id, 1, snap.classifier ? 1 : 0, snap.yandexService ? 1 : 0, snap.liveEnabled ? 1 : 0,
        JSON.stringify(snap.liveDevices), JSON.stringify(snap.mcpServers), t,
      );
      db.prepare("INSERT INTO station_config_history (station_id, config_version, snapshot, author, ts) VALUES (?,?,?,?,?)").run(
        s.id, 1, JSON.stringify({ ...snap, configVersion: 1 }), "env-import", t,
      );
    }
    db.prepare("INSERT INTO station_config_meta (key, value) VALUES ('env_import_done', ?)").run(String(t));
  });
  tx();
  return { imported: true, count: stations.length };
}
