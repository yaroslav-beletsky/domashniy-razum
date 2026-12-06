import { readFile } from "node:fs/promises";
import { parseRegistry } from "./cameras.js";

// Directory is mounted RO. A fresh open sees atomic replacement; no stale
// fallback on malformed or unreadable files.
export const REGISTRY_PATH = "/mnt/station-vision-config/cameras.json";
export async function readCameraRegistry(path: string, signal: AbortSignal) {
  const text = await readFile(path, { encoding: "utf8", signal });
  if (text.length > 16384) throw new Error("camera registry too large");
  return parseRegistry(text);
}
