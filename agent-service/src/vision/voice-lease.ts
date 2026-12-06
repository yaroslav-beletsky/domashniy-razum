import { randomBytes } from "node:crypto";
import type { ChatMessage } from "../llm/litellm.js";

type Lease = { id: string; deadline: number; signal: AbortSignal; used: boolean };
const leases = new Map<string, Lease>();
const marker = (id: string) => `[station-scene-grant:${id}]`;
export function grantScene(deadline: number, signal: AbortSignal) {
  const id = randomBytes(32).toString("hex");
  leases.set(id, { id, deadline, signal, used: false });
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
