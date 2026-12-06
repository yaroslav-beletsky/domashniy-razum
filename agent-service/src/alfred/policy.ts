/**
 * Alfred policy: чистая функция решения быстрого пути.
 *
 * Контракт (совпадает с синтетическим каталогом тестов):
 *  - явная комната в команде приоритетнее доверенной привязки станции (station.room);
 *  - иначе комната станции; цель однозначна — не спрашиваем;
 *  - неоднозначно или нет привязки — уточнение, pending с TTL на станцию;
 *  - подтверждённое СВЕЖЕЕ состояние совпадает → no-op «уже включено/выключено»;
 *    устаревшее/неизвестное состояние подтверждением не считается (no-op от
 *    просроченного state не возникает — свежесть проверяется по одному TTL);
 *  - подтверждённые владельцем привязки (opt-in): строгое совпадение
 *    канонического типа («свет») и явной комнаты фразы, либо точная
 *    формулировка (`phrase`) целиком; невалидная цель (не в каталоге /
 *    группа / без питания) или конфликт с реальными кандидатами логической
 *    комнаты → уточнение без действия; глобальной догадки по имени нет;
 *  - отрицания, вопросы, условия, multi-action и низкая уверенность
 *    перед мутациями → passthrough в обычный tool-loop (не в fast path);
 *  - никаких реальных команд дому: planned — только озвучка намерения (dry-run).
 */
import type {
  AlfredDecision,
  AlfredPrediction,
  Catalog,
  CatalogDevice,
  ConfirmedBinding,
  PendingRoomClarification,
  StateProvider,
} from './types.js';

export interface AlfredPolicyConfig {
  minConfidence: number;
  stateTtlMs: number;
  clarifyTtlMs: number;
}

export const DEFAULT_POLICY_CONFIG: AlfredPolicyConfig = {
  minConfidence: 0.85,
  stateTtlMs: 5 * 60_000,
  clarifyTtlMs: 90_000,
};

// ---------- лексиконы (порт из home-nlu-spec/inference/src/command.ts) ----------

const DEVICE_CANONICAL: Record<string, string> = {
  свет: 'свет', света: 'свет', свету: 'свет', светом: 'свет',
  лампа: 'свет', лампу: 'свет', лампой: 'свет', лампочка: 'свет', лампочку: 'свет',
  освещение: 'свет', освещения: 'свет', светильник: 'свет', светильника: 'свет',
  люстра: 'свет', люстру: 'свет', ночник: 'свет', ночника: 'свет',
  подсветка: 'свет', подсветку: 'свет', лампада: 'свет',
  телевизор: 'телевизор', телевизора: 'телевизор', телевизору: 'телевизор',
  телик: 'телевизор', телек: 'телевизор', тв: 'телевизор', ящик: 'телевизор', телека: 'телевизор',
  плазма: 'телевизор', плазму: 'телевизор', экран: 'телевизор',
  кондиционер: 'кондиционер', кондиционера: 'кондиционер',
  кондей: 'кондиционер', конд: 'кондиционер', кондёр: 'кондиционер',
  кондюк: 'кондиционер', кондишн: 'кондиционер', сплит: 'кондиционер',
  'сплит-система': 'кондиционер', 'сплит-систему': 'кондиционер',
  обогреватель: 'обогреватель', обогревателя: 'обогреватель', обогрев: 'обогреватель',
  калорифер: 'обогреватель', радиатор: 'обогреватель', батарея: 'обогреватель', конвектор: 'обогреватель',
  вентилятор: 'вентилятор', вентилятора: 'вентилятор', вентиляция: 'вентилятор',
  вертушка: 'вентилятор', карлсон: 'вентилятор',
  увлажнитель: 'увлажнитель', увлажнителя: 'увлажнитель', увлажнение: 'увлажнитель', увлажнялка: 'увлажнитель',
  колонка: 'колонка', колонку: 'колонка', колонки: 'колонка', динамик: 'колонка', спикер: 'колонка',
  камера: 'камера', камеру: 'камера', камеры: 'камера', видеокамера: 'камера', видеонаблюдение: 'камера',
  розетка: 'розетка', розетку: 'розетка', розетки: 'розетка',
  шторы: 'шторы', штор: 'шторы', шторами: 'шторы', занавески: 'шторы', жалюзи: 'шторы',
  рольставни: 'шторы', гардины: 'шторы', тюль: 'шторы',
  замок: 'замок', замка: 'замок', электрозамок: 'замок',
  дверь: 'дверь', двери: 'дверь', дверку: 'дверь',
  окно: 'окно', окна: 'окно', форточка: 'окно', форточку: 'окно',
  ворота: 'ворота', воротами: 'ворота',
  термостат: 'термостат', термостата: 'термостат', терморегулятор: 'термостат',
  пылесос: 'пылесос', пылесоса: 'пылесос', 'робот-пылесос': 'пылесос', пылик: 'пылесос',
  чайник: 'чайник', чайника: 'чайник', электрочайник: 'чайник',
  микроволновка: 'микроволновка', микроволновку: 'микроволновка', свч: 'микроволновка', микра: 'микроволновка',
  посудомойка: 'посудомойка', посудомойку: 'посудомойка', 'посудомоечная машина': 'посудомойка',
  стиралка: 'стиралка', стиралку: 'стиралка', 'стиральная машина': 'стиралка',
  бойлер: 'бойлер', бойлера: 'бойлер', водонагреватель: 'бойлер',
  сигнализация: 'сигнализация', сигнализацию: 'сигнализация', сигналка: 'сигнализация', охрана: 'сигнализация',
};

const ROOM_CANONICAL: Record<string, string> = {
  детская: 'детская', детской: 'детская', детскую: 'детская', детском: 'детская',
  ребенка: 'детская', ребёнка: 'детская', детей: 'детская',
  'комнате ребенка': 'детская', 'комнате ребёнка': 'детская',
  'комнату ребенка': 'детская', 'комната ребенка': 'детская',
  'комнате детей': 'детская',
  кухня: 'кухня', кухне: 'кухня', кухню: 'кухня',
  спальня: 'спальня', спальне: 'спальня', спальню: 'спальня', спальной: 'спальня',
  гостиная: 'гостиная', гостиной: 'гостиная', гостиную: 'гостиная',
  зал: 'гостиная', зале: 'гостиная', залу: 'гостиная',
  ванная: 'ванная', ванной: 'ванная', ванную: 'ванная', ванна: 'ванная', ванне: 'ванная',
  туалет: 'ванная', туалете: 'ванная',
  коридор: 'коридор', коридоре: 'коридор', коридору: 'коридор',
  прихожая: 'коридор', прихожей: 'коридор', прихожую: 'коридор',
  кабинет: 'кабинет', кабинете: 'кабинет', кабинету: 'кабинет',
  офис: 'кабинет', офисе: 'кабинет',
  балкон: 'балкон', балконе: 'балкон', балкону: 'балкон', лоджия: 'балкон', лоджии: 'балкон',
  гараж: 'гараж', гараже: 'гараж',
  терраса: 'терраса', террасе: 'терраса', веранда: 'терраса', веранде: 'терраса',
  подвал: 'подвал', подвале: 'подвал',
  санузел: 'ванная', душевая: 'ванная', душевой: 'ванная',
  'у себя': 'кабинет',
  'большая комната': 'гостиная', 'общая комната': 'гостиная',
};

const stripPunctuation = (s: string) => s.replace(/[?!.,;:]+$/g, '');

/** В фразе есть явное название комнаты (не привязка станции). */
export function textHasExplicitRoom(text: string): boolean {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (ROOM_CANONICAL[words[i]]) return true;
    if (i + 1 < words.length && ROOM_CANONICAL[`${words[i]} ${words[i + 1]}`]) return true;
  }
  return false;
}

export function normalizeRoom(raw: string): string {
  const lower = stripPunctuation(raw.toLowerCase().trim());
  return ROOM_CANONICAL[lower] ?? ROOM_CANONICAL[lower.split(' ').pop() ?? ''] ?? lower;
}

export function normalizeDevice(raw: string): string {
  const lower = stripPunctuation(raw.toLowerCase().trim());
  return DEVICE_CANONICAL[lower] ?? DEVICE_CANONICAL[lower.split(' ').pop() ?? ''] ?? lower;
}

const norm = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * Грубая основа слова для сравнения формулировок: падеж не должен
 * разводить «подсветку мха» и «подсветка мха». Отрезаем только
 * частые окончания, основу короче четырёх букв не трогаем.
 */
function stemWord(w: string): string {
  return w.replace(/(?:ами|ями|ого|ему|ому|ыми|ими|ая|яя|ое|ее|ые|ие|ой|ей|ый|ий|ам|ям|ах|ях|ом|ем|ую|юю|а|я|ы|и|е|у|ю|о)$/u, '');
}

/** Формулировка цели: слова в основе, порядок сохраняется. */
export function phraseKey(s: string): string {
  return norm(s).split(' ').filter(Boolean).map((w) => (w.length >= 5 ? stemWord(w) : w)).join(' ');
}

/** Устройство подходит под запрос: по каноническому слову, алиасу или имени. */
export function deviceMatches(device: CatalogDevice, query: string): boolean {
  const q = normalizeDevice(query);
  if (!q) return false;
  const names = [device.name.toLowerCase(), ...device.aliases.map((a) => a.toLowerCase())].map(norm);
  const canon = norm(normalizeDevice(device.name));
  const qNorm = norm(q);
  return names.includes(qNorm) || canon === qNorm ||
    names.some((n) => n === norm(q)) ||
    DEVICE_CANONICAL[q] !== undefined && norm(DEVICE_CANONICAL[q]) === canon;
}

// ---------- защиты перед мутациями ----------

const MUTATION_VERB = /(?:включ|выключ|зажги|погаси|переключ)/i;

export function guardReason(text: string, pred: AlfredPrediction): string | null {
  const t = text.toLowerCase();
  if (/\?/.test(t)) return 'question';
  if (/(?:^|\s)не\s/.test(t) && MUTATION_VERB.test(t)) return 'negation';
  if (/(?:^|\s)(?:если|когда|пока|в случае)\s/.test(t)) return 'condition';
  if (/(?:^|\s)(?:расскажи|скажи|покажи|объясни|почему|зачем|сколько|как\s|что\s|чем\s|ли\s)/.test(t)) return 'question';
  if (pred.slots.some((s) => s.entity === 'condition')) return 'condition';
  return null;
}

// ---------- решение ----------

const FAST_ACTIONS = new Set(['turn_on', 'turn_off']);

/**
 * Отрицания модели (negate_on/negate_off) — тот же случай, что и текстовый
 * guard «не …»: мутации нет. Маппим на turn_on/turn_off, чтобы passthrough
 * нёс действие: live отвечает фиксированным «Не включаю»/«Не выключаю» до
 * раннера. Порядок проверок важен: раньше negate_* попадал под общий
 * passthrough «action:negate_*» (он выше guard'а), действие терялось и
 * раннер отвечал «Выполнение не подтверждено».
 */
const NEGATED_ACTIONS: Record<string, 'turn_on' | 'turn_off' | undefined> = {
  negate_on: 'turn_on',
  negate_off: 'turn_off',
};

/** Канонический тип устройства, который покрывают confirmed bindings (type: light). */
const LIGHT_WORD = 'свет';

/**
 * «включи пано» → turn_on и остаток «пано». Ведущий глагол ИЛИ глагол в
 * конце (обратный порядок слов: «подсветку мха включи») — живой тест 26.11:
 * реверсная фраза не попадала в фразовую привязку, а модель на ней ставит
 * ДВА device-слота → multi_device → мозг. Остаток сравнивается с `phrase`
 * целиком, поэтому «подсветка» не равна «подсветка мха»; падеж остатка не
 * мешает — phraseKey сравнивает основы слов.
 */
export function phraseActionOf(text: string): { action: 'turn_on' | 'turn_off'; rest: string } | null {
  const t = norm(text);
  const m = t.match(/^(включи|включить|зажги|зажечь|выключи|выключить|погаси|погасить)\s+(.*)$/);
  if (m && m[2]) {
    const action = /^(включи|включить|зажги|зажечь)$/.test(m[1]) ? 'turn_on' : 'turn_off';
    return { action, rest: m[2] };
  }
  const r = t.match(/^(.+)\s+(включи|включить|зажги|зажечь|выключи|выключить|погаси|погасить)$/);
  if (r) {
    const action = /^(включи|включить|зажги|зажечь)$/.test(r[2]) ? 'turn_on' : 'turn_off';
    return { action, rest: r[1] };
  }
  return null;
}

/**
 * Медиа-интент: слова управления плеером (музыка, песня, трек, играй, пауза,
 * продолжи, следующая, предыдущая, громче/тише…). Медиа-управления у альфреда
 * нет — честный короткий ответ без мутации; свет не трогаем. Отдельный вредный
 * случай: «выключи музыку» без медиа-интента уходила в passthrough no_device
 * и подставляла последнюю ЛАМПУ станции — гасила свет вместо паузы.
 * Совпадение по началу основы (музык/песн/трек/пауз/продолж/следующ/
 * предыдущ) закрывает падежи ASR; громкость — точные слова.
 */
const MEDIA_STEMS = ['музык', 'песн', 'трек', 'пауз', 'продолж', 'следующ', 'предыдущ'];
const MEDIA_EXACT = new Set(['играй', 'громче', 'погромче', 'тише', 'потише']);
const MEDIA_UNSUPPORTED_TEXT = 'Музыкой пока не управляю';

export function isMediaIntent(text: string): boolean {
  const words = norm(text).split(' ').filter(Boolean);
  return words.some((w) => MEDIA_EXACT.has(w) || MEDIA_STEMS.some((s) => w.startsWith(s)));
}

/**
 * Голый глагол без предмета: «включи», «выключи», «погаси», «сделай светлее»
 * (свет — реле: светлее=вкл, темнее=выкл). Действие берётся из текста целиком,
 * ДО NLU: предсказание для глагола без объекта нестабильно (инцидент 26.11.2026
 * — уходило в out_of_scope → мозг вместо применения памяти цели). Цель
 * подставит live из последней цели станции (service.applyLastTarget).
 */
const BARE_ACTION_ON = new Set(['включи', 'включить', 'зажги', 'зажечь', 'сделай светлее']);
const BARE_ACTION_OFF = new Set(['выключи', 'выключить', 'погаси', 'погасить', 'сделай темнее']);

export function bareActionOf(text: string): 'turn_on' | 'turn_off' | null {
  const t = norm(text);
  if (BARE_ACTION_ON.has(t)) return 'turn_on';
  if (BARE_ACTION_OFF.has(t)) return 'turn_off';
  return null;
}

/**
 * Подтверждённая привязка к запросу. Два независимых случая:
 *  - точная формулировка (`phrase`): текст команды целиком, без комнаты.
 *    «подсветка мха» не срабатывает на голое «подсветка» и наоборот;
 *  - тип «свет» и явная комната, совпадающая с логической комнатой правила.
 * Комната станции привязку не активирует: правило — про формулировку
 * владельца, а не про молчаливый дефолт. Никакой глобальной догадки по имени.
 */
function findConfirmedBinding(
  bindings: ConfirmedBinding[],
  text: string,
  deviceQuery: string,
  explicitRoom: string | null,
): ConfirmedBinding | undefined {
  const said = phraseActionOf(text)?.rest ?? '';
  const byPhrase = said
    ? bindings.find((b) => b.type === 'light' && b.phrase && phraseKey(b.phrase) === phraseKey(said))
    : undefined;
  if (byPhrase) return byPhrase;
  if (!explicitRoom) return undefined;
  if (normalizeDevice(deviceQuery) !== LIGHT_WORD) return undefined;
  return bindings.find(
    (b) => b.type === 'light' && !b.phrase && normalizeRoom(b.room) === explicitRoom,
  );
}

/** Вопрос при сломанной привязке: причина +, если есть, обычное уточнение цели. */
function invalidBindingQuestion(
  action: 'turn_on' | 'turn_off',
  deviceQuery: string,
  room: string,
  reason: 'deleted' | 'group' | 'type',
  candidates: CatalogDevice[],
): string {
  const what = `${normalizeDevice(deviceQuery)} на ${room}`;
  const why =
    reason === 'deleted'
      ? 'устройство не найдено в каталоге'
      : reason === 'group'
        ? 'цель — группа устройств, а не одно устройство'
        : 'цель не поддерживает включение и выключение';
  const base = `Подтверждённая привязка для «${what}» не сработала: ${why}.`;
  return candidates.length > 0
    ? `${base} ${clarifyQuestion(action, deviceQuery, candidates)}`
    : `${base} Скажите точнее, что нужно.`;
}

function clarifyQuestion(
  action: 'turn_on' | 'turn_off',
  deviceQuery: string,
  candidates: CatalogDevice[],
): string {
  const seen = new Set<string>();
  const labels = candidates
    .map((c) => c.room ?? c.name)
    .filter((l) => {
      const k = norm(l);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const shown = labels.slice(0, 4);
  const tail = labels.length > 4 ? ` и ещё ${labels.length - 4}` : '';
  const list = shown.length > 1
    ? `${shown.slice(0, -1).join(', ')} и ${shown.at(-1)}`
    : shown[0];
  const verb = action === 'turn_on' ? 'включить' : 'выключить';
  return `Где ${verb} ${normalizeDevice(deviceQuery)}: ${list}${tail}?`;
}

export interface DecideInput {
  text: string;
  predictions: AlfredPrediction[];
  /** Доверенная привязка станции (stations.room). */
  stationRoom: string | null;
  catalog: Catalog;
  state: StateProvider;
  now?: number;
  cfg?: Partial<AlfredPolicyConfig>;
  /** Подтверждённые владельцем привязки; пусто/undefined — правила выключены. */
  bindings?: ConfirmedBinding[];
}

export function decide(input: DecideInput): AlfredDecision {
  const cfg = { ...DEFAULT_POLICY_CONFIG, ...input.cfg };
  const now = input.now ?? Date.now();
  const { catalog, stationRoom } = input;
  const predictions = input.predictions;

  // Медиа-интент — до всего (даже до пустого предсказания): слова плеера не
  // ведут к свету и не попадают под подстановку последней цели. Живой тест
  // 26.11.2026: «выключи музыку» гасила свет из памяти цели.
  if (isMediaIntent(input.text)) {
    return { kind: 'answer', outcome: 'rejected', text: MEDIA_UNSUPPORTED_TEXT };
  }
  // Голый глагол — до NLU и до фразовых привязок: действие детерминировано
  // текстом, устройства в фразе нет; цель подставит live (applyLastTarget).
  const bare = bareActionOf(input.text);
  if (bare) return { kind: 'passthrough', reason: 'no_device', action: bare };

  if (predictions.length === 0) return { kind: 'passthrough', reason: 'empty' };
  if (predictions.length > 1) return { kind: 'passthrough', reason: 'multi_action' };
  // Точная формулировка владельца («пано», «подсветка мха») — до слотов:
  // модель часто не ставит device или ставит action вне turn_on/off.
  // Только полное совпадение текста, короткое слово чужую фразу не ловит.
  const phrase = phraseActionOf(input.text);
  const phraseBinding = phrase
    ? (input.bindings ?? []).find(
        (b) => b.type === 'light' && b.phrase && phraseKey(b.phrase) === phraseKey(phrase.rest),
      )
    : undefined;
  if (phraseBinding && phrase) {
    return decideBound(input, phraseBinding, phrase.action, now, cfg, null);
  }
  const pred = predictions[0];
  if (pred.action === 'out_of_scope') return { kind: 'passthrough', reason: 'out_of_scope' };
  const negated = NEGATED_ACTIONS[pred.action];
  if (!FAST_ACTIONS.has(pred.action) && !negated) {
    return { kind: 'passthrough', reason: `action:${pred.action}` };
  }
  if (pred.confidence < cfg.minConfidence) {
    return { kind: 'passthrough', reason: 'low_confidence' };
  }
  // Отрицание модели — до разбора слотов: мутации нет, live ответит
  // фиксированным текстом, раннер не понадобится.
  if (negated) return { kind: 'passthrough', reason: 'negation', action: negated };
  // Действие здесь уже строго turn_on/turn_off (FAST_ACTIONS выше). Императив
  // в начале фразы («выключи …») авторитетнее NLU: инцидент 26.11.2026 —
  // заглавная буква ASR уходила в [UNK], action-голова модели деградировала
  // до turn_on, и «выключи» исполнял включение. Глагол уже разобран выше
  // (phraseActionOf); глагола в начале нет — остаёмся при предсказании.
  // Прикрепляем к passthrough, как раньше: live подставляет последнюю цель.
  const action = (phrase?.action ?? pred.action) as 'turn_on' | 'turn_off';
  const guard = guardReason(input.text, pred);
  if (guard) return { kind: 'passthrough', reason: guard, action };

  const deviceSlots = pred.slots.filter((s) => s.entity === 'device');
  if (deviceSlots.length === 0) return { kind: 'passthrough', reason: 'no_device', action };
  // «включи свет и телевизор» — один action с несколькими устройствами:
  // молча исполнить первое = частичная мутация, поэтому в основной путь.
  if (deviceSlots.length > 1) return { kind: 'passthrough', reason: 'multi_device' };
  const deviceSlot = deviceSlots[0];
  const roomSlot = pred.slots.find((s) => s.entity === 'room');
  // Мусорные слоты (низкая уверенность) перед мутацией — в основной путь.
  if (deviceSlot.confidence < 0.5 || (roomSlot && roomSlot.confidence < 0.5)) {
    return { kind: 'passthrough', reason: 'low_slot_confidence' };
  }

  // Комната: явная из команды приоритетнее привязки станции.
  const explicitRoom = roomSlot ? normalizeRoom(roomSlot.value) : null;
  const room = explicitRoom ?? (stationRoom ? normalizeRoom(stationRoom) : null);

  // Устройство без комнаты под фильтр комнаты не попадает (иначе «кухня»
  // захватила бы устройства с неизвестной комнатой).
  const inRoom = (d: CatalogDevice) => {
    if (!room) return true;
    if (!d.room) return false;
    return norm(d.room) === norm(room);
  };

  if (explicitRoom && !catalog.rooms.some((r) => norm(r) === norm(explicitRoom))) {
    return { kind: 'answer', outcome: 'no_op', text: `Комнату «${stripPunctuation(roomSlot!.value)}» не нашла.` };
  }

  const pool = room ? catalog.devices.filter(inRoom) : catalog.devices;
  const matches = pool.filter((d) => deviceMatches(d, deviceSlot.value) && d.canPower);

  const candidatesOf = (list: CatalogDevice[]) =>
    list.map((m) => ({ id: m.id, name: m.name, room: m.room }));

  // Подтверждённые владельцем привязки (opt-in, без конфига — выключены).
  // Строгое совпадение типа и явной комнаты фразы; невалидная цель или
  // конфликт с реальными кандидатами логической комнаты → уточнение без действия.
  const binding = findConfirmedBinding(input.bindings ?? [], input.text, deviceSlot.value, explicitRoom);

  if (binding) return decideBound(input, binding, action, now, cfg, explicitRoom);
  return decideCatalog(input, action, now, cfg, room, matches, candidatesOf, deviceSlot);
}

/** Общий финал цели: no-op по свежему состоянию, иначе planned без отправки. */
function finishTarget(
  input: DecideInput,
  target: CatalogDevice,
  action: 'turn_on' | 'turn_off',
  now: number,
  cfg: AlfredPolicyConfig,
  roomLabel: string | null,
  what: string,
  via?: 'confirmed_binding',
): AlfredDecision {
  const displayName = target.name;
  const st = input.state(target.id);
  const desired = action === 'turn_on';
  if (st && now - st.at <= cfg.stateTtlMs && st.on === desired) {
    return {
      kind: 'answer',
      outcome: 'no_op',
      deviceId: target.id,
      room: roomLabel,
      action,
      text: `${displayName}${roomLabel ? ` в комнате «${roomLabel}»` : ''} уже ${desired ? 'включён' : 'выключен'}.`,
      ...(via ? { via } : {}),
    };
  }
  const verb = desired ? 'Включить' : 'Выключить';
  const phrase =
    `${verb} ${displayName === what ? what : displayName}` +
    `${roomLabel ? ` в комнате «${roomLabel}»` : ''}`;
  return {
    kind: 'answer',
    outcome: 'planned',
    deviceId: target.id,
    room: roomLabel,
    action,
    text: `${phrase} — проверка, команда не отправлена.`,
    ...(via ? { via } : {}),
  };
}

function decideBound(
  input: DecideInput,
  binding: ConfirmedBinding,
  action: 'turn_on' | 'turn_off',
  now: number,
  cfg: AlfredPolicyConfig,
  explicitRoom: string | null,
): AlfredDecision {
  const { catalog } = input;
  const matches = explicitRoom
    ? catalog.devices.filter(
        (d) => d.room && norm(d.room) === norm(explicitRoom) && deviceMatches(d, LIGHT_WORD) && d.canPower,
      )
    : [];
  const candidatesOf = (list: CatalogDevice[]) => list.map((m) => ({ id: m.id, name: m.name, room: m.room }));
  const query = binding.phrase ?? LIGHT_WORD;
  const roomLabel = explicitRoom ?? binding.room;
  const bound = catalog.devices.find((d) => d.id === binding.deviceId);
  if (!bound || bound.id.startsWith('group:') || !bound.canPower) {
    const invalidReason: 'deleted' | 'group' | 'type' = !bound
      ? 'deleted'
      : bound.id.startsWith('group:')
        ? 'group'
        : 'type';
    return {
      kind: 'clarify',
      question: invalidBindingQuestion(action, query, roomLabel || 'доме', invalidReason, matches),
      pending: {
        action,
        deviceQuery: query,
        candidates: candidatesOf(matches),
        expiresAt: now + cfg.clarifyTtlMs,
      },
    };
  }
  // Конфликт — только реальные кандидаты, ОТЛИЧНЫЕ от цели привязки.
  // Сама цель в списке кандидатов — не конфликт, а подтверждение: привязка
  // «кабинет → лампа Кабинета» и каталог согласны, уточнять не о чем
  // (иначе «выключи свет в кабинете» спрашивает «где?» при одном ответе).
  const others = matches.filter((d) => d.id !== bound.id);
  if (others.length > 0) {
    // Конфликт: в логической комнате есть реальные кандидаты — привязка их
    // молча не перехватывает, уточняем среди всех (без действия).
    const seen = new Set<string>();
    const all: CatalogDevice[] = [];
    for (const d of [...matches, bound]) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        all.push(d);
      }
    }
    return {
      kind: 'clarify',
      question: clarifyQuestion(action, query, all),
      pending: {
        action,
        deviceQuery: query,
        candidates: candidatesOf(all),
        expiresAt: now + cfg.clarifyTtlMs,
      },
    };
  }
  return finishTarget(input, bound, action, now, cfg, bound.room ?? (explicitRoom || null), query, 'confirmed_binding');
}

function decideCatalog(
  input: DecideInput,
  action: 'turn_on' | 'turn_off',
  now: number,
  cfg: AlfredPolicyConfig,
  room: string | null,
  matches: CatalogDevice[],
  candidatesOf: (list: CatalogDevice[]) => { id: string; name: string; room: string | null }[],
  deviceSlot: { value: string },
): AlfredDecision {
  if (matches.length === 0) {
    // Не нашли в каталоге — пусть основной путь (облачное нечёткое сопоставление) попробует.
    return { kind: 'passthrough', reason: 'device_not_in_catalog' };
  }
  if (matches.length > 1) {
    return {
      kind: 'clarify',
      question: clarifyQuestion(action, deviceSlot.value, matches),
      pending: {
        action,
        deviceQuery: deviceSlot.value,
        candidates: candidatesOf(matches),
        expiresAt: now + cfg.clarifyTtlMs,
      },
    };
  }
  const target = matches[0];
  return finishTarget(
    input,
    target,
    action,
    now,
    cfg,
    target.room ?? room,
    normalizeDevice(deviceSlot.value),
  );
}

// ---------- разбор ответа на уточнение ----------

const ORDINALS = ['первый', 'второй', 'третий', 'четвертый', 'пятый'];

/** Ответ на уточнение → выбранный кандидат или null (ответ не про уточнение). */
export function resolveClarificationReply(
  pending: PendingRoomClarification,
  text: string,
): { id: string; name: string; room: string | null } | null {
  const q = norm(text)
    .split(' ')
    .filter((w) => !['в', 'во', 'на', 'вариант', 'пожалуйста', 'комната', 'комнате', 'выбор', 'тот', 'та', 'это'].includes(w))
    .join(' ');
  if (!q) return null;
  const idx = ORDINALS.indexOf(q.split(' ')[0] ?? '');
  if (idx >= 0) return pending.candidates[idx] ?? null;
  if (/^[1-9]$/.test(q)) return pending.candidates[Number(q) - 1] ?? null;
  const qRoom = normalizeRoom(q);
  const hit = pending.candidates.find(
    (c) => normalizeRoom(c.room ?? '') === qRoom || norm(c.name) === q || norm(`${c.name} ${c.room ?? ''}`) === q,
  );
  return hit ?? null;
}

export function pendingExpired(pending: PendingRoomClarification, now = Date.now()): boolean {
  return now >= pending.expiresAt;
}
