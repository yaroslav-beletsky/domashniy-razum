export interface Camera { camera_id: string; room_id: string | null; channel: number; enabled: boolean; view?: string }
export type CameraSelector = { room_id: string; view?: string } | { camera_id: string };
export const SCENE_TOOL_NAME = "station_describe_scene";
export const SCENE_TOOL = { type: "function", function: { name: SCENE_TOOL_NAME,
  description: "Используй для просьб посмотреть в комнату и вопросов „Что там происходит?“ или „Кто там?“. Возвращает готовое описание кадра. Каждый вызов делает свежий снимок. На любой вопрос о том, что происходит сейчас, вызывай инструмент заново: прежние описания устарели. Озвучь только это описание, без вступления и комментариев. Для просьбы только показать фото используй инструмент снимка.",
  parameters: { type: "object", properties: { room_id: { type: "string" }, view: { type: "string" }, camera_id: { type: "string" } },
    oneOf: [{ required: ["room_id"], not: { required: ["camera_id"] } },
      { required: ["camera_id"], not: { anyOf: [{ required: ["room_id"] }, { required: ["view"] }] } }], additionalProperties: false } } };
const label = (v: unknown): v is string => typeof v === "string" && /^[\p{L}\p{N} _-]{1,48}$/u.test(v) && v.trim() === v && !!v;
export const normalizeRoom = (v: string) => v.toLowerCase().replace(/ё/g, "е");
export function parseSelector(raw: string): CameraSelector | null {
  if (typeof raw !== "string" || raw.length > 512) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "camera_id" && typeof v.camera_id === "string" && /^nvr-[1-8]$/.test(v.camera_id)) return { camera_id: v.camera_id };
    if (keys.every(k => k === "room_id" || k === "view") && label(v.room_id) && (!Object.hasOwn(v, "view") || label(v.view))) {
      return { room_id: normalizeRoom(v.room_id), ...(v.view ? { view: normalizeRoom(v.view) } : {}) };
    }
  } catch { /* malformed selector */ }
  return null;
}
export function parseRegistry(raw: string): Camera[] {
  const list = JSON.parse(raw);
  if (!Array.isArray(list) || list.length !== 8) throw new Error("camera registry invalid");
  const seen = new Set<number>();
  return list.map(v => {
    if (!v || !Number.isInteger(v.channel) || v.channel < 1 || v.channel > 8 || seen.has(v.channel) ||
        v.camera_id !== `nvr-${v.channel}` || v.recorder_id !== "nvr" || typeof v.enabled !== "boolean" ||
        (v.channel === 1 && v.enabled) || !(v.room_id === null || label(v.room_id)) ||
        !(v.view === undefined || label(v.view)) || Object.keys(v).some(k => !["channel", "camera_id", "recorder_id", "enabled", "room_id", "view"].includes(k))) throw new Error("camera registry invalid");
    seen.add(v.channel);
    return { camera_id: v.camera_id, room_id: v.room_id === null ? null : normalizeRoom(v.room_id), channel: v.channel,
      enabled: v.enabled, ...(v.view ? { view: normalizeRoom(v.view) } : {}) };
  });
}

export function selectCamera(cameras: Camera[], query: CameraSelector) {
  return cameras.filter(c => "camera_id" in query ? c.camera_id === query.camera_id :
    c.enabled && c.room_id === query.room_id && (!query.view || c.view === query.view));
}
