import { randomBytes } from "node:crypto";
import type { ChatMessage } from "../llm/litellm.js";
import type { CameraSelector } from "./cameras.js";

/** Привязка сценического намерения к одноразовому допуску голосового хода.
 * Сам допуск выдаётся и обычным ходам — признак сцены именно это поле. */
export type SceneGrant = { device: string; question: string; selector?: CameraSelector };

type Lease = { id: string; deadline: number; signal: AbortSignal; used: boolean; scene?: SceneGrant };
const leases = new Map<string, Lease>();
const marker = (id: string) => `[station-scene-grant:${id}]`;
export function grantScene(deadline: number, signal: AbortSignal, scene?: SceneGrant) {
  const id = randomBytes(32).toString("hex");
  leases.set(id, { id, deadline, signal, used: false, ...(scene ? { scene } : {}) });
  return { id, system: marker(id), close: () => { leases.delete(id); } };
}
/** Capability minted only for an admitted live voice turn; prompt text alone
 * and station/home (shared with WebChat) are not authorization. */
export function sceneLease(messages: ChatMessage[]) {
  const found = messages.flatMap(m => m.role === "system" && typeof m.content === "string" ?
    [...m.content.matchAll(/\[station-scene-grant:([a-f0-9]{64})\]/g)].map(x => x[1]) : []);
  if (found.length !== 1) return null;
  const lease = leases.get(found[0]);
  if (!lease || lease.used || lease.signal.aborted || Date.now() >= lease.deadline) return null;
  // Spend at admission; a repeated Facade request cannot capture twice.
  lease.used = true;
  return lease;
}
export function stripSceneGrants(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(m => m.role === "system" && typeof m.content === "string" ?
    { ...m, content: m.content.replace(/\[station-scene-grant:[a-f0-9]{64}\]/g, "") } : m);
}

// Короткая привязка к последней сцене ЭТОЙ станции и запомненный вопрос
// после «В какой комнате посмотреть?». In-process, без персистентности:
// рестарт agent-service просто забывает привязку — безопасно.
export const LAST_SCENE_TTL_MS = 5 * 60_000;
type LastScene = { selector: CameraSelector; question: string; ts: number };
const lastScenes = new Map<string, LastScene>();
const pendingQuestions = new Map<string, { question: string; ts: number }>();

export function recordLastScene(device: string, selector: CameraSelector | undefined, question: string) {
  if (!selector) return;
  lastScenes.set(device, { selector, question, ts: Date.now() });
}
export function lastSceneFor(device: string): LastScene | null {
  const entry = lastScenes.get(device);
  if (!entry) return null;
  if (Date.now() - entry.ts > LAST_SCENE_TTL_MS) { lastScenes.delete(device); return null; }
  return entry;
}
export function noteSceneClarify(device: string, question: string) {
  pendingQuestions.set(device, { question, ts: Date.now() });
}
export function pendingSceneQuestion(device: string): string | null {
  const entry = pendingQuestions.get(device);
  if (!entry) return null;
  if (Date.now() - entry.ts > LAST_SCENE_TTL_MS) { pendingQuestions.delete(device); return null; }
  return entry.question;
}
export function clearSceneClarify(device: string) {
  pendingQuestions.delete(device);
}
