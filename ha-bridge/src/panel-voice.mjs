import http from "node:http";
import { normalizeStationAddress } from "./net.mjs";
import { knownVoice } from "./catalog.mjs";

// Approved pairs from the local inventory/runbook; runtime inventory must agree.
export const VOICE_STATIONS = Object.freeze({
  1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: "192.168.88.27-5555",
});

export function voicePanelId(stationId, rows, subnet) {
  const expected = VOICE_STATIONS[stationId];
  if (!expected || !Array.isArray(rows)) return null;
  const matches = rows.filter((s) => s?.id === stationId || normalizeStationAddress(s?.device, subnet).device === expected);
  if (matches.length !== 1 || matches[0].id !== stationId) return null;
  return normalizeStationAddress(matches[0].device, subnet).device === expected ? expected : null;
}

export function voiceOption(value) {
  return value === "inherit" || value === "default" ? value : knownVoice(value);
}

export function voiceState(station, data) {
  if (data?.ok !== true || data.installed !== true || data.pending ||
      !(data.voice === null || knownVoice(data.voice)) ||
      !(data.override === null || data.override === "" || knownVoice(data.override))) return null;
  const option = data.override === null ? "inherit" :
    (data.override || null) === data.voice ? (data.override || "default") : null;
  return { station, option, voice: data.voice ?? "default" };
}

// Документ возможности: реестр панели заявил, что колонка голос не меняет. Только явное
// значение и только из ответа 200 на чтение (ветка в voice() до voiceState()): варианта
// и фактического голоса в документе нет, записи быть не может. reason вне формата — null,
// это не ошибка. Поля панели сверх нужных в документ не попадают.
export function voiceCapability(station, data) {
  if (data?.ok !== true || data.voice_control !== "unsupported") return null;
  const reason = typeof data.reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(data.reason) ? data.reason : null;
  return { station, voice_control: "unsupported", reason };
}

export function createPanelVoiceClient({ socketPath, token }, { readTimeout = 12_000, writeTimeout = 45_000 } = {}) {
  return function panelVoice(panelId, option) {
    if (!Object.values(VOICE_STATIONS).includes(panelId) || (option !== undefined && !voiceOption(option))) {
      return Promise.resolve({ status: 400 });
    }
    const body = option === undefined ? undefined : JSON.stringify(option === "inherit" ? { scope: "inherit" } : { voice: option });
    return new Promise((resolve) => {
      const req = http.request({ socketPath, path: `/api/stations/${panelId}/voice`,
        agent: false, method: body === undefined ? "GET" : "POST",
        signal: AbortSignal.timeout(body === undefined ? readTimeout : writeTimeout),
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : {
          "content-type": "application/json", "content-length": Buffer.byteLength(body),
        }) },
      }, (res) => {
        const parts = [];
        let size = 0;
        res.on("data", (part) => {
          size += part.length;
          if (size > 8192) {
            resolve({ status: 502 });
            res.destroy();
          } else parts.push(part);
        });
        res.on("error", () => resolve({ status: 502 }));
        res.on("end", () => {
          let data;
          try { data = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { /* never expose raw bodies */ }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on("error", (error) => resolve({ status: error.code === "ABORT_ERR" ? 504 : 502 }));
      req.end(body);
    });
  };
}
