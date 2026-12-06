import { config } from "../config.js";
import { openClawChat } from "./client.js";
import { grantScene } from "../vision/voice-lease.js";
import { voiceAdmission } from "../vision/voice-receipt.js";
import { sceneBindingForTurn } from "../vision/intent.js";
import { readCameraRegistry, REGISTRY_PATH } from "../vision/camera-registry.js";
import { normalizeRoom } from "../vision/cameras.js";
import { loadPersona } from "../persona/loader.js";

// Канонические комнаты персоны (room_aliases): известные, даже если камеры
// на них в реестре нет. Реестр важнее списка — это решает scene, здесь
// только объединение для распознавателя.
function canonicalRooms() {
  const synonyms: Record<string, string> = {};
  const persona = loadPersona();
  if (persona) for (const [k, v] of Object.entries(persona.roomAliases)) synonyms[normalizeRoom(k)] = normalizeRoom(v);
  return { rooms: [...new Set(Object.values(synonyms))], synonyms };
}

export function sharedChatTarget(id: string) {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(id)) throw new Error("invalid shared OpenClaw agent id");
  return { agentTarget: `openclaw/${id}`, sessionKey: `agent:${id}:stations`, webPath: `/chat/${id}/stations` };
}

// Одна HTTP-операция на пользовательский ход, включая gateway-native tools.
// Очередь общая для станций в этом процессе, лимит времени считается от
// входа в голосовой роут. OpenClaw сам сериализует работу по ключу, включая
// WebChat; этот барьер лишь не отправляет просроченные голосовые запросы.
let pending = Promise.resolve();
export async function sharedVoiceChat(device: string, text: string, remainingMs: () => number, signal?: AbortSignal) {
  const reject = (error: string) => ({ ok: false as const, error, ms: 0 });
  if (signal?.aborted) return reject('voice request canceled');
  if (!config.openClawSharedStations.includes(device)) return reject("shared chat station not admitted");
  if (!text.trim() || /^\s*\//u.test(text)) return reject("shared chat expects plain user text");
  if (remainingMs() <= 0) return reject("shared chat deadline expired before enqueue");
  let target: ReturnType<typeof sharedChatTarget>;
  try { target = sharedChatTarget(config.openClawSharedAgent); }
  catch { return reject("invalid shared OpenClaw agent id"); }
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const run = pending.then(async () => {
    if (requestSignal.aborted) return reject(signal?.aborted ? 'voice request canceled' : 'shared chat deadline expired in queue');
    const timeoutMs = remainingMs();
    if (timeoutMs <= 0) return reject("shared chat deadline expired before admission");
    // Не посылаем историю, произвольные ключи или client tools. Единственный
    // system-блок опционален и несёт только одноразовое разрешение Facade.
    const deadline = Date.now() + timeoutMs;
    // Намерение — по текущей реплике, не по транскрипту. Привязка сцены
    // (scene) есть не у всякого допуска: обычные голосовые ходы идут без неё.
    const scene = config.stationSceneEnabled && config.openClawSharedAgent === "brain"
      ? await sceneBindingForTurn(device, text, {
          registry: (s) => readCameraRegistry(REGISTRY_PATH, s),
          canonicalRooms,
          signal: requestSignal,
        }).catch(() => undefined)
      : undefined;
    const grant = config.stationSceneEnabled && config.openClawSharedAgent === "brain" ? grantScene(deadline, requestSignal, scene) : undefined;
    try {
      return await openClawChat({ agentTarget: target.agentTarget, sessionKey: target.sessionKey,
        messages: [...(grant ? [{ role: "system" as const, content: grant.system }] : []), { role: "user", content: text }],
        sceneAdmission: grant && voiceAdmission(grant.id, deadline), timeoutMs, signal: requestSignal });
    } finally { grant?.close(); }
  });
  pending = run.then(() => {}, () => {});
  // Отвечаем в бюджет, даже если предыдущая станция имеет более длинное
  // окно; оставшийся элемент очереди проверит дедлайн и ничего не отправит.
  const timer = setTimeout(() => controller.abort(), Math.max(0, remainingMs()));
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([run, new Promise<ReturnType<typeof reject>>((resolve) => {
      onAbort = () => resolve(reject(signal?.aborted ? 'voice request canceled' : 'shared chat deadline expired'));
      if (requestSignal.aborted) onAbort();
      else requestSignal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    clearTimeout(timer);
    if (onAbort) requestSignal.removeEventListener('abort', onAbort);
  }
}
