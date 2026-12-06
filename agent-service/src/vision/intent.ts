// Распознаватель сценического намерения по ТЕКУЩЕЙ реплике (не по транскрипту).
// Чистый модуль: ни БД, ни конфига, ни сети — всё приходит аргументами.
//
// Правила (схема Архитектора + решения по фразам Дизайнера):
//  - явный вопрос о сцене с комнатой → захват по комнате;
//  - явный вопрос без комнаты: есть привязка к последней сцене станции →
//    захват по привязке; нет привязки → «В какой комнате посмотреть?»
//    (ask_room), вопрос запоминается;
//  - местоимённое уточнение («а что он держит?», «кто это?»): с привязкой →
//    новый кадр с этим вопросом; без привязки → мозг (null), это может быть
//    обычный разговор;
//  - комната из реестра ИЛИ из канонического списка персоны — известная;
//    реестр важнее списка (есть enabled-камера — захват решит scene);
//  - слово после «в/во/на», которое не комната ни в одном списке
//    («что происходит в Украине?») → мозг;
//  - голое название комнаты («в кабинете») — ответ на ask_room: захват с
//    сохранённым вопросом; без сохранённого вопроса → мозг.
import { normalizeRoom, type Camera, type CameraSelector } from "./cameras.js";
import { clearSceneClarify, lastSceneFor, pendingSceneQuestion, type SceneGrant } from "./voice-lease.js";

export type SceneIntent =
  | { kind: "capture"; question: string; selector: CameraSelector; fromPending?: boolean }
  | { kind: "ask_room"; question: string };

export interface IntentContext {
  /** Известные комнаты (нормализованные): реестр ∪ канонические из персоны. */
  rooms: string[];
  /** Синоним → каноническая комната (нормализованные), из room_aliases. */
  synonyms?: Record<string, string>;
  /** Привязка к последней сцене этой станции (TTL на стороне voice-lease). */
  lastSelector?: CameraSelector | null;
  /** Вопрос последней сцены — для переключения комнаты («а в кухне?»). */
  lastQuestion?: string | null;
  /** Запомненный вопрос после ask_room. */
  pendingQuestion?: string | null;
}

// \b в JS не работает с кириллицей — границы задаём явно через пробел/конец.
const QUESTION_START = /^(?:а\s+)?(что|кто|кого|чего|где|куда|откуда|как|какой|какая|какое|какие|сколько|зачем|почему|когда|чей|чья|чье|чьи)(?=\s|$)/u;
const SCENE_HINT = /(происходит|происходило|происходят|видно|видишь|обстановк|камера|кадр|снимок|кто там|что там)/u;
const IMPERATIVE = /^(?:а\s+)?(посмотри|покажи|смотри|сними|глянь)(?=\s|$)/u;
const PRONOUN = /(?:^|\s)(он|она|оно|они|его|ее|их|этот|эта|это|эти|там)(?=\s|$)/u;
// «что на столе?», «что у него?» — сценика только при живой привязке.
const WEAK_HINT = /^что (на|у) /u;
const LOCATIVE = /(?:^|\s)(в|во|на)\s+([а-яё-]+(?:\s+[а-яё-]+)?)/u;

/** Дешёвый префильтр: стоит ли вообще читать реестр и персону ради реплики. */
export function mayBeScene(text: string, hasPending: boolean): boolean {
  const t = normalizeRoom(text.trim());
  return hasPending || SCENE_HINT.test(t) || IMPERATIVE.test(t) || LOCATIVE.test(t) ||
    WEAK_HINT.test(t) || (QUESTION_START.test(t) && PRONOUN.test(t));
}

// Склонение: сравнение по основе — срезаем конечные гласные/мягкий знак.
const stem = (v: string) => v.replace(/[аеёиоуыэюяьъ]+$/u, "");
const stemMatch = (a: string, b: string) =>
  a.length >= 3 && b.length >= 3 && (a === b || a.startsWith(b) || b.startsWith(a));
function matchRoom(candidate: string, rooms: string[], synonyms: Record<string, string>): string | null {
  const c = normalizeRoom(candidate.trim());
  if (!c) return null;
  if (synonyms[c]) return synonyms[c];
  if (rooms.includes(c)) return c;
  const cs = stem(c);
  // Синонимы тоже склоняются: «в прихожей» → «прихожая» → «коридор».
  for (const [k, v] of Object.entries(synonyms)) if (stemMatch(cs, stem(k))) return v;
  for (const room of rooms) if (stemMatch(cs, stem(room))) return room;
  return null;
}

/** Комната, названная в реплике: локатив («в кабинете») или вся реплика — комната. */
function extractRoom(t: string, rooms: string[], synonyms: Record<string, string>):
  { room: string | null; unknown: boolean; bare?: boolean } | null {
  const loc = LOCATIVE.exec(t);
  if (loc) {
    const words = loc[2].split(/\s+/u);
    for (const take of [2, 1]) {
      const candidate = words.slice(0, take).join(" ");
      const room = matchRoom(candidate, rooms, synonyms);
      if (room) return { room, unknown: false };
    }
    return { room: null, unknown: true }; // «в Украине» — не комната: мозг
  }
  // Голая комната целиком («кабинет», «в кабинете» без остатка уже выше).
  const bare = matchRoom(t, rooms, synonyms);
  return bare ? { room: bare, unknown: false, bare: true } : null;
}

export function recognizeSceneIntent(text: string, ctx: IntentContext): SceneIntent | null {
  const question = text.trim();
  if (!question || question.length > 300) return null;
  const t = normalizeRoom(question).replace(/[?!.…]+$/u, "").trim();
  const synonyms = ctx.synonyms ?? {};
  const rooms = ctx.rooms;
  const found = extractRoom(t, rooms, synonyms);
  // «что на столе?» — локатив не комната, но при живой привязке это уточнение
  // сцены; без привязки (как и «что происходит в Украине?») — мозг.
  if (found?.unknown) {
    return WEAK_HINT.test(t) && ctx.lastSelector ? { kind: "capture", question, selector: ctx.lastSelector } : null;
  }
  // Императив с комнатой в винительном падеже: «покажи кабинет».
  if (!found) {
    const imp = /^(?:а\s+)?(?:посмотри|покажи|смотри|сними|глянь)\s+([а-яё-]+(?:\s+[а-яё-]+)?)$/u.exec(t);
    const room = imp ? matchRoom(imp[1], rooms, synonyms) : null;
    if (room) return { kind: "capture", question, selector: { room_id: room } };
  }
  const explicit = SCENE_HINT.test(t) || IMPERATIVE.test(t) || QUESTION_START.test(t);
  if (found?.room) {
    const selector: CameraSelector = { room_id: found.room };
    // Голая комната («в кабинете», «кабинет», «а в кухне?») — ответ на
    // ask_room или переключение комнаты внутри живой привязки. Строго:
    // вся реплика — только название комнаты, иначе это обычный разговор.
    const bareAnswer = found.bare || /^а?\s*(?:в|во|на)\s+[а-яё-]+$/u.test(t);
    if (bareAnswer) {
      if (ctx.pendingQuestion) return { kind: "capture", question: ctx.pendingQuestion, selector, fromPending: true };
      if (ctx.lastSelector && ctx.lastQuestion) return { kind: "capture", question: ctx.lastQuestion, selector };
      return null;
    }
    return explicit ? { kind: "capture", question, selector } : null;
  }
  if (SCENE_HINT.test(t) || IMPERATIVE.test(t)) {
    return ctx.lastSelector
      ? { kind: "capture", question, selector: ctx.lastSelector }
      : { kind: "ask_room", question };
  }
  if (WEAK_HINT.test(t)) {
    return ctx.lastSelector ? { kind: "capture", question, selector: ctx.lastSelector } : null;
  }
  if (QUESTION_START.test(t) && PRONOUN.test(t)) {
    return ctx.lastSelector ? { kind: "capture", question, selector: ctx.lastSelector } : null;
  }
  return null;
}

/**
 * Связка допуска голосового хода с намерением: читает реестр (только для
 * кандидатов после префильтра) и канонические комнаты персоны, спрашивает
 * распознаватель. Возвращает SceneGrant для grantScene или undefined —
 * тогда ход обычный. Ошибка чтения реестра = нет привязки: сцена всё равно
 * не снимет, а ход ломаться не должен.
 */
export async function sceneBindingForTurn(
  device: string,
  text: string,
  deps: {
    registry: (signal: AbortSignal) => Promise<Camera[]>;
    canonicalRooms: () => { rooms: string[]; synonyms: Record<string, string> };
    signal: AbortSignal;
  },
): Promise<SceneGrant | undefined> {
  const pending = pendingSceneQuestion(device);
  if (!mayBeScene(text, pending !== null)) return undefined;
  let registryRooms: string[];
  try {
    registryRooms = (await deps.registry(deps.signal)).map(c => c.room_id).filter((r): r is string => !!r);
  } catch { return undefined; }
  const canonical = deps.canonicalRooms();
  const last = lastSceneFor(device);
  const intent = recognizeSceneIntent(text, {
    rooms: [...new Set([...registryRooms, ...canonical.rooms])],
    synonyms: canonical.synonyms,
    lastSelector: last?.selector ?? null,
    lastQuestion: last?.question ?? null,
    pendingQuestion: pending,
  });
  if (!intent) return undefined;
  if (intent.kind === "ask_room") return { device, question: intent.question };
  if (intent.fromPending) clearSceneClarify(device);
  return { device, question: intent.question, selector: intent.selector };
}
