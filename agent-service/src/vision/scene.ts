import { parseSelector, selectCamera, type Camera } from "./cameras.js";
import { isVisionAlias } from "../openclaw/vision-model.js";

export const SCENE_UNAVAILABLE = "Сейчас не могу описать кадр";
export const CAMERA_UNAVAILABLE = "Камера сейчас недоступна";
export const ASK_ROOM = "В какой комнате посмотреть?";
export const ASK_VIEW = "В этой комнате несколько камер. С какой показать вид?";

export type SceneResult = string | { description: string; frame: { path: string; jpeg: Buffer } };

export async function within<T>(deadline: number, limit: number, parent: AbortSignal, fn: (s: AbortSignal) => Promise<T>): Promise<T> {
  const ms = Math.min(limit, deadline - Date.now());
  parent.throwIfAborted();
  if (ms <= 0) throw new Error("deadline");
  const signal = AbortSignal.any([parent, AbortSignal.timeout(ms)]);
  let fail: () => void = () => {};
  try {
    const result = await Promise.race([new Promise<never>((_, reject) => {
      fail = () => reject(signal.reason);
      signal.addEventListener("abort", fail, { once: true });
    }), fn(signal)]);
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("deadline");
    return result;
  } finally { signal.removeEventListener("abort", fail); }
}

export function scene(deps: {
  model: (s: AbortSignal) => Promise<string | null>;
  supports: (model: string, s: AbortSignal) => Promise<boolean>;
  registry: (s: AbortSignal) => Promise<Camera[]>;
  capture: (channel: number, s: AbortSignal) => Promise<{ path: string; jpeg: Buffer }>;
  describe: (alias: string, jpeg: Buffer, s: AbortSignal) => Promise<string>;
  log: (data: { alias: string | null; code: string; ms: number }) => void;
}) {
  let busy = false;
  return async (args: string, deadline: number, signal: AbortSignal): Promise<SceneResult> => {
    const now = Date.now();
    let alias: string | null = null;
    let code = "selector";
    let locked = false;
    try {
      const q = parseSelector(args);
      if (!q) return ASK_ROOM;
      code = "model";
      const selected = await within(deadline, 300, signal, deps.model);
      alias = isVisionAlias(selected) ? selected : null;
      if (!alias || !(await within(deadline, 1000, signal, s => deps.supports(alias!, s)))) return SCENE_UNAVAILABLE;
      code = "registry";
      const matches = selectCamera(await within(deadline, 300, signal, deps.registry), q);
      if (!matches.length) return "room_id" in q ? ASK_ROOM : CAMERA_UNAVAILABLE;
      if (matches.length > 1) return ASK_VIEW;
      if (!matches[0].enabled) return CAMERA_UNAVAILABLE;
      code = "snapshot";
      if (busy) return CAMERA_UNAVAILABLE;
      busy = locked = true;
      const frame = await within(deadline, 2000, signal, s => deps.capture(matches[0].channel, s));
      code = "vision";
      const text = await within(deadline, 4000, signal, s => deps.describe(alias!, frame.jpeg, s));
      code = "ok";
      return { description: text, frame };
    } catch { return code === "registry" || code === "snapshot" ? CAMERA_UNAVAILABLE : SCENE_UNAVAILABLE; }
    finally {
      if (locked) busy = false;
      deps.log({ alias: code === "ok" ? alias : null, code, ms: Date.now() - now });
    }
  };
}
