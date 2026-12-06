import { createHash, createHmac } from "node:crypto";
import { GATEWAY_OUTBOX } from "./capture.js";

export const VOICE_ADMISSION_HEADER = "x-station-scene-admission";
export const VOICE_RECEIPT_HEADER = "x-station-scene-receipt";
const SESSION = "agent:brain:stations";

function sign(domain: string, fields: string[]) {
  const key = process.env.STATION_SCENE_RECEIPT_KEY;
  if (!key || !/^[a-f0-9]{64}$/.test(key)) return;
  const payload = fields.join(".");
  return `${payload}.${createHmac("sha256", Buffer.from(key, "hex"))
    .update(`${domain}\n${SESSION}\n${payload}`).digest("hex")}`;
}

export function voiceAdmission(id: string, deadline: number) {
  return sign("station-scene-admission-v1", [id, String(deadline)]);
}

export function voiceReceipt(id: string, deadline: number, frame: { path: string; jpeg: Buffer }, description: string) {
  const prefix = `${GATEWAY_OUTBOX}/`;
  if (!frame.path.startsWith(prefix)) return;
  const file = frame.path.slice(prefix.length);
  if (!/^nvr-ch[2-8]-\d{8}-\d{6}-[a-f0-9]{8}\.jpg$/.test(file)) return;
  return sign("station-scene-result-v1", [id, String(deadline), file,
    createHash("sha256").update(frame.jpeg).digest("hex"),
    createHash("sha256").update(description.trim()).digest("hex")]);
}
