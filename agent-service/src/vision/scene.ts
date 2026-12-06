import { parseSelector, selectCamera, type Camera, type CameraSelector } from "./cameras.js";
import { isVisionAlias } from "../openclaw/vision-model.js";

// Голосовые фразы — только они доезжают до синтеза речи (Дизайнер).
// Точная причина отказа остаётся в журнале хода кодом (deps.log), без текстов.
export const SCENE_UNAVAILABLE = "Не могу описать. Спроси ещё раз.";
export const CAMERA_UNAVAILABLE = "Камера не ответила. Спроси ещё раз.";
export const ASK_ROOM = "В какой комнате посмотреть?";
export const ASK_VIEW = "В этой комнате несколько камер. С какой показать вид?";
export const NO_CAMERA = "Там нет камеры. Назови другую комнату.";
export const UNCLEAR = "Не разобрать. Спроси ещё раз.";

export type SceneResult = string | { description: string; frame: { path: string; jpeg: Buffer } };
/** Прямой вызов сцены по распознанному намерению (без выбора инструмента). */
export type SceneBinding = { question: string; selector?: CameraSelector };
export type SceneRunner = (args: string, deadline: number, signal: AbortSignal) => Promise<SceneResult>;
export type SceneDirectRunner = (binding: SceneBinding, deadline: number, signal: AbortSignal) => Promise<SceneResult>;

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

// Описание пустое или бесполезное (темнота, «ничего не видно»): снимок
// честный — вложение остаётся, голосом только UNCLEAR (фраза 7 Дизайнера).
const USELESS = /ничего не видно|(^|\s)не видно(\s|[,.!…]|$)|(^|\s)темно(\s*[,.!…]|$)|не разобрать|не разглядеть|не могу различить|ничего не различить|кадр пуст|пустой кадр/iu;

const DEFAULT_QUESTION = "Что видно в кадре?";

export function sceneRunners(deps: {
  model: (s: AbortSignal) => Promise<string | null>;
  supports: (model: string, s: AbortSignal) => Promise<boolean>;
  registry: (s: AbortSignal) => Promise<Camera[]>;
  capture: (channel: number, s: AbortSignal) => Promise<{ path: string; jpeg: Buffer }>;
  describe: (alias: string, jpeg: Buffer, question: string, s: AbortSignal) => Promise<string>;
  log: (data: { alias: string | null; code: string; ms: number }) => void;
}) {
  let busy = false;
  const run = async (input: { selector: CameraSelector | null; question: string }, deadline: number, signal: AbortSignal): Promise<SceneResult> => {
    const now = Date.now();
    let alias: string | null = null;
    let code = "selector";
    let locked = false;
    try {
      // Нет селектора — вопрос о комнате, без захвата.
      if (!input.selector) return ASK_ROOM;
      const q = input.selector;
      code = "model";
      const selected = await within(deadline, 300, signal, deps.model);
      alias = isVisionAlias(selected) ? selected : null;
      if (!alias || !(await within(deadline, 1000, signal, s => deps.supports(alias!, s)))) return SCENE_UNAVAILABLE;
      code = "registry";
      const matches = selectCamera(await within(deadline, 300, signal, deps.registry), q);
      // Комната названа, а камеры на неё нет (или выключена) — фраза 6,
      // мозгу не отдавать. По camera_id промах — камера недоступна.
      if (!matches.length) { code = "no_camera"; return "room_id" in q ? NO_CAMERA : CAMERA_UNAVAILABLE; }
      if (matches.length > 1) return ASK_VIEW;
      if (!matches[0].enabled) return CAMERA_UNAVAILABLE;
      code = "snapshot";
      if (busy) return CAMERA_UNAVAILABLE;
      busy = locked = true;
      const frame = await within(deadline, 2000, signal, s => deps.capture(matches[0].channel, s));
      code = "vision";
      // min(6 с, остаток общего дедлайна хода) — within режет по deadline,
      // новый таймер не заводится.
      const text = await within(deadline, 6000, signal, s => deps.describe(alias!, frame.jpeg, input.question, s));
      if (!text.trim() || USELESS.test(text)) { code = "unclear"; return { description: UNCLEAR, frame }; }
      code = "ok";
      return { description: text, frame };
    } catch { return code === "registry" || code === "snapshot" ? CAMERA_UNAVAILABLE : SCENE_UNAVAILABLE; }
    finally {
      if (locked) busy = false;
      deps.log({ alias: code === "ok" || code === "unclear" ? alias : null, code, ms: Date.now() - now });
    }
  };
  /** Запасной путь: инструмент station_describe_scene (аргументы JSON). */
  const tool: SceneRunner = async (args, deadline, signal) => {
    const q = parseSelector(args);
    return run({ selector: q, question: DEFAULT_QUESTION }, deadline, signal);
  };
  /** Прямой путь: селектор и вопрос уже распознаны из реплики. */
  const direct: SceneDirectRunner = async (binding, deadline, signal) =>
    run({ selector: binding.selector ?? null, question: binding.question || DEFAULT_QUESTION }, deadline, signal);
  return { tool, direct };
}

export function scene(deps: Parameters<typeof sceneRunners>[0]): SceneRunner {
  return sceneRunners(deps).tool;
}
export function sceneDirect(deps: Parameters<typeof sceneRunners>[0]): SceneDirectRunner {
  return sceneRunners(deps).direct;
}
