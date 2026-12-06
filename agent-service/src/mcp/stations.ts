import { stationAddress } from "../station-network.js";
// Провайдер станций и GSDK-токенов для локального glagold-протокола (glagol.ts).
// Данные читаются по adb с колонки-донора (config.glagolProbe = "host:port"):
//   /data/quasar/devices.json    — кэш: deviceId → имя, ip (пополняется mDNS)
//   /data/quasar/gsdkTokens.json — JWT (aud=glagol) для соседних станций
// Токен для цели T ищется по sub == deviceId(T) в entries ОБЕИХ станций (донора и,
// при возможности, самой цели — у неё лежат токены, выданные ей для исходящих связей).
// Кэш в памяти ~30 с, чтобы уложиться в бюджет tool. Секреты наружу не возвращаются:
// токен используется только внутри glagolCommand.
import { execFile } from "node:child_process";
import { config } from "../config.js";

export interface GlagolStation {
  deviceId: string;
  name: string;
  ip: string | null;
}

interface TokenEntry {
  id: string;
  plt?: string;
  tok: string;
  exp: number; // из JWT, 0 если не распарсился
}

let cache: { at: number; stations: GlagolStation[]; tokens: TokenEntry[] } | null = null;
const CACHE_MS = 30_000;

function adbShell(cmd: string, timeoutMs: number): Promise<string> {
  const serial = stationAddress(config.glagolProbe)?.serial;
  if (!serial) return Promise.reject(new Error("Адрес донора вне домашней подсети"));
  return new Promise((resolve, reject) => {
    execFile(config.adbPath, ["-s", serial, "shell", cmd], { timeout: timeoutMs }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function jwtExp(tok: string): number {
  try {
    const payload = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString("utf8"));
    return typeof payload?.exp === "number" ? payload.exp : 0;
  } catch {
    return 0;
  }
}

async function load(timeoutMs: number): Promise<{ stations: GlagolStation[]; tokens: TokenEntry[] }> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const [devRaw, tokRaw] = await Promise.all([
    adbShell("cat /data/quasar/devices.json", timeoutMs),
    adbShell("cat /data/quasar/gsdkTokens.json", timeoutMs),
  ]);
  const devJson = JSON.parse(devRaw);
  const devList = Array.isArray(devJson) ? devJson : Array.isArray(devJson?.devices) ? devJson.devices : [];
  const stations: GlagolStation[] = [];
  for (const e of devList) {
    const deviceId = String(e?.deviceId ?? e?.id ?? "");
    if (!deviceId || deviceId.includes("_app_")) continue; // телефоны не колонки
    const flat = JSON.stringify(e);
    const ip = (flat.match(/"(192\.168\.\d+\.\d+)"/) ?? [])[1] ?? null;
    stations.push({ deviceId, name: String(e?.config?.name ?? e?.name ?? deviceId).trim(), ip });
  }
  const tokJson = JSON.parse(tokRaw);
  const tokList = Array.isArray(tokJson) ? tokJson : [];
  const tokens: TokenEntry[] = tokList
    .filter((e: any) => e?.id && e?.tok)
    .map((e: any) => ({ id: String(e.id), plt: e.plt, tok: String(e.tok), exp: jwtExp(String(e.tok)) }));
  cache = { at: Date.now(), stations, tokens };
  return cache;
}

export interface StationMatch {
  station: GlagolStation;
  /** токен для станции (из кэша донора), если найден и ещё живёт минимум skewSec. Иначе null. */
  token: string | null;
  /** токен найден (может быть протухшим). */
  hasToken: boolean;
}

/** Токен для станции T (sub == deviceId(T)) из кэша донора; живёт минимум skewSec. */
function tokenFor(hit: GlagolStation, tokens: TokenEntry[]): { token: string | null; hasToken: boolean } {
  const entry = tokens.find((t) => t.id === hit.deviceId);
  const skewSec = 120;
  const fresh = !!entry && entry.exp > Math.floor(Date.now() / 1000) + skewSec;
  return { token: fresh ? entry!.tok : null, hasToken: !!entry };
}

/** Найти колонку по имени/подстроке и проверить наличие её токена у донора. */
export async function resolveStation(target: string, timeoutMs: number): Promise<StationMatch | { error: string }> {
  if (!config.glagolProbe) return { error: "glagol не настроен (нет GLAGOL_PROBE)" };
  let data;
  try {
    data = await load(Math.min(timeoutMs, 2500));
  } catch (e) {
    return { error: `adb (${config.glagolProbe}) недоступен: ${String(e).slice(0, 100)}` };
  }
  const q = target.trim().toLowerCase();
  const local = data.stations.filter((s) => stationAddress(s.ip)?.ip === s.ip);
  const hit =
    local.find((s) => s.name.toLowerCase() === q) ??
    local.find((s) => s.name.toLowerCase().includes(q)) ??
    local.find((s) => s.deviceId.toLowerCase() === q) ??
    null;
  if (!hit) {
    const names = local.map((s) => s.name).join(", ");
    return { error: `не нашла колонку «${target}». Вижу: ${names}` };
  }
  return { station: hit, ...tokenFor(hit, data.tokens) };
}

/**
 * Найти колонку по ip (текущая аутентифицированная Станция turn'а) и её
 * токен. Тот же кэш донора/токенов, тот же транспорт — для канала
 * yandex_service (цель по умолчанию = текущая Станция, §2.1).
 */
export async function resolveStationByIp(ip: string, timeoutMs: number): Promise<StationMatch | { error: string }> {
  if (stationAddress(ip)?.ip !== ip) return { error: "Адрес вне домашней подсети" };
  if (!config.glagolProbe) return { error: "glagol не настроен (нет GLAGOL_PROBE)" };
  let data;
  try {
    data = await load(Math.min(timeoutMs, 2500));
  } catch (e) {
    return { error: `adb (${config.glagolProbe}) недоступен: ${String(e).slice(0, 100)}` };
  }
  const hit = data.stations.find((s) => s.ip === ip) ?? null;
  if (!hit) return { error: `колонка с ip ${ip} не найдена в кэше станций (mDNS? перезагрузи колонку)` };
  return { station: hit, ...tokenFor(hit, data.tokens) };
}
