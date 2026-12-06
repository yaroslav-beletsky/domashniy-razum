/**
 * TaskClassifier — детерминированный классификатор классов задач (lane),
 * ЭТАП 1 схемы `.opencode/handoffs/lanes-mcp.md` (§1).
 *
 * Стоит в роутере ПОСЛЕ auth/привязки и ДО Alfred/BrainRouter/runner
 * (opt-in через LANES_CLASSIFIER_STATIONS, по умолчанию выключен —
 * поведение прод не меняется).
 *
 * Классы: `home` (физические устройства, прежний путь Альфреда),
 * `yandex_service` (музыка/плеер/громкость/таймеры Станции), `general`
 * (разговор/знания — прежний путь мозга) и `clarify` (ниже порога или
 * конфликт — короткий вопрос БЕЗ исполнения).
 *
 * Детерминированность: только словари + грамматические правила, никакой
 * модели; решения объясняются `rule_ids`. Нормализация: NFKC, нижний
 * регистр, ё→е, снятие пунктуации и wake-слова «Алиса» (само по себе
 * lane не выбирает), разбор числительных.
 *
 * Пороги (§1.4, калибруются без изменения семантики): минимальная
 * уверенность lane — 0.85; минимальный отрыв от второго lane — 0.15.
 * `general` — положительный результат правил разговора, не мусорная
 * корзина: неуверенная КОМАНДА (повелительная фраза) → `clarify`
 * (уточняющий вопрос, ноль вызовов исполнителей); неуверенная
 * НЕ-команда (вопрос/разговор) → прежний путь (мозг), как до включения
 * классификатора.
 *
 * Приоритет пересечений (§1.3):
 *  1. структурные guards: несколько действий в разных lane → clarify;
 *  2. явный сервисный предмет побеждает бытовой глагол («выключи
 *     музыку» — никогда не свет);
 *  3. команда с неизвестным предметом без сервисного предмета → home
 *     (Alfred разрешит цель сам, включая свой clarify);
 *  4. громкость/плеер без другой цели — текущая Станция;
 *  5. вопрос о знании не становится управлением («расскажи о музыке
 *     барокко» — general, без вызова плеера).
 */
import { getSession, setSession, type StationRow } from '../db.js';
import { config } from '../config.js';

export type Lane = 'home' | 'yandex_service' | 'general' | 'clarify';

export const CLASSIFIER_VERSION = 'lanes-1';

export interface ClassifierDecision {
  lane: Lane;
  /** Канонический интент (null для clarify/general). */
  intent: string | null;
  /** 0..1 уверенность выбранного lane (для clarify — уверенность top-кандидата). */
  confidence: number;
  /** Отрыв от второго lane. */
  margin: number;
  /** Почему решено так (детерминированные id правил). */
  rule_ids: string[];
  /** Кандидаты для уточнения (≤3), только у clarify. */
  candidates: string[];
  /** Короткий вопрос владельцу, только у clarify. */
  question?: string;
  /** Кандидаты pending-уточнения (label → restored команда); ставится только
   *  для guard.bare_verb / guard.multi_action — ответ владельца восстанавливает
   *  полную команду; прочие clarify (low_confidence) pending не создают: ответ
   *  там — просто новая фраза. */
  pending?: { label: string; restored: string }[];
  /** Повелительная (мутационная) фраза: только такие могут быть
   *  перехвачены clarify-вопросом; вопросы/разговор уходят прежним путём. */
  imperative: boolean;
  /** Аргументы интента (уровень громкости, дельта, длительность таймера). */
  args: { level?: number; delta?: number; duration_s?: number; target?: string } | null;
}

export interface PendingLaneClarification {
  /** Исходная фраза владельца (глагол без предмета или мульти-команда). */
  original: string;
  /** Кандидаты ответа: label — что услышим, restored — команда на исполнение. */
  candidates: { label: string; restored: string }[];
  expiresAt: number;
}

const sessionKey = (device: string) => `lanes:station:${device}`;

// ---------- нормализация ----------

/** NFKC + нижний регистр + ё→е + пунктуация в пробелы + сжатие пробелов. */
export function normText(raw: string): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Снятие wake-слова «Алиса» в начале (само по себе lane не выбирает, §1.2). */
export function stripAlice(text: string): string {
  return text.replace(/^алиса(?![а-я])\s*/, '');
}

export function wordsOf(text: string): string[] {
  return text.split(' ').filter(Boolean);
}

// ---------- числительные ----------

const NUM_UNITS: Record<string, number> = {
  ноль: 0, один: 1, одну: 1, одного: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5,
  шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12,
  тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17,
  восемнадцать: 18, девятнадцать: 19,
};
const NUM_TENS: Record<string, number> = {
  двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60,
  семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100,
  двести: 200, триста: 300, четыреста: 400, пятьсот: 500, шестьсот: 600,
  семьсот: 700, восемьсот: 800, девятьсот: 900, тысяча: 1000,
};

/** Разбор простого числа словом/цифрой («двадцать пять» → 25, «двести» → 200). */
export function parseNumeral(words: string[]): number | null {
  if (!words.length) return null;
  if (words.length === 1) {
    const w = words[0];
    if (/^\d{1,3}$/.test(w)) return Number(w);
    if (w in NUM_UNITS) return NUM_UNITS[w];
    if (w in NUM_TENS) return NUM_TENS[w];
    return null;
  }
  if (words.length === 2 && words[0] in NUM_TENS && words[1] in NUM_UNITS) {
    return NUM_TENS[words[0]] + NUM_UNITS[words[1]];
  }
  return null;
}

/** «полминуты»… простые длительности: N {секунд|минут|часов} → секунды. */
export function parseDurationSec(words: string[]): number | null {
  for (let i = 1; i < words.length; i++) {
    const u = words[i];
    // сначала двухсловное окно («двадцать пять минут»), потом одиночное
    const two = parseNumeral(words.slice(Math.max(0, i - 2), i));
    const one = parseNumeral(words.slice(i - 1, i));
    const n = two ?? one;
    if (n === null || n <= 0) continue;
    if (/^(секунд|секунды|секунду|сек)$/.test(u)) return n;
    if (/^(минут|минуты|минуту|мин)$/.test(u)) return n * 60;
    if (/^(час|часа|часов|полчаса)$/.test(u)) return n * 3600;
  }
  return null;
}

/** Последнее одиночное числительное в фразе («громкость на двадцать» → 20). */
export function numeralInWords(w: string[]): number | null {
  for (let i = w.length - 1; i >= 0; i--) {
    const n = parseNumeral([w[i]]);
    if (n !== null) return n;
  }
  return null;
}

// ---------- словари (§1.2) ----------

/** Сервисные предметы: сама цель `yandex_service`. Совпадение по основе. */
const SERVICE_SUBJECT_STEMS = [
  'музык', 'песн', 'трек', 'ради', 'альбом', 'плейлист', 'воспроизведени',
  'таймер', 'будильник', 'громкост', 'колонк', 'динамик', 'плеер',
];

/** Слова-действия, встречающиеся ТОЛЬКО у сервисов (без household-омонимов). */
const SERVICE_ONLY_ACTIONS = [
  'пауза', 'паузу', 'приостанови', 'приостановить', 'громче', 'погромче',
  'тише', 'потише', 'продолжи', 'продолжить', 'следующ', 'предыдущ',
  'запусти', 'запустить', 'играй', 'играть',
];

/** Household-глаголы: встречаются и у дома, и у сервисов; предмет решает. */
const SHARED_ACTION_VERBS = [
  'включи', 'включить', 'выключи', 'выключить', 'поставь', 'поставить',
  'отмени', 'отменить', 'останови', 'остановить', 'сделай',
];

/** Home-предметы (типовой бытовой словарь; конкретные имена устройств
 *  классификатору не нужны — нераспознанный предмет при повелительном
 *  глаголе уходит в home, где цель разрешает Alfred своим каталогом). */
const HOME_SUBJECT_STEMS = [
  'свет', 'ламп', 'торшер', 'подсветк', 'люстр', 'бра', 'ночник', 'прожектор',
  'розетк', 'выключател', 'замок', 'штор', 'карниз', 'котел', 'котёл' /*после ё→е не нужен*/,
  'батаре', 'термостат', 'обогревател', 'кондиционер', 'вентилятор', 'телевизор',
  'тв', 'проектор', 'мультифор', 'камин', 'пылесос', 'чайник', 'кофемашин',
  'улиц', 'двор', 'гараж', 'веранд', 'балкон',
];

/** Маркеры разговора/знаний → general (положительное правило, §1.4). */
const QUESTION_WORDS = [
  'что', 'кто', 'как', 'почему', 'зачем', 'когда', 'сколько', 'где', 'куда',
  'откуда', 'какой', 'какая', 'какие', 'расскажи', 'объясни', 'переведи',
  'погод', 'прогноз', 'новост', 'анекдот', 'спасибо', 'привет', 'пока',
];

/** Части фразы-перечисления для структурного guard «несколько действий». */
const SPLITTERS = /\s+(?:и|а\s+потом|потом|затем|после\s+этого)\s+/;

const hasStem = (words: string[], stems: string[]) =>
  words.some((w) => stems.some((s) => w.startsWith(s)));

// ---------- scorer ----------

interface ScoredLane {
  lane: 'home' | 'yandex_service' | 'general';
  score: number;
  rule_ids: string[];
}

interface TextFeatures {
  words: string[];
  serviceSubject: boolean;
  serviceOnlyAction: boolean;
  homeSubject: boolean;
  sharedAction: boolean;
  questionWord: boolean;
  volumeWord: boolean;
}

function featuresOf(text: string): TextFeatures {
  const words = wordsOf(text);
  return {
    words,
    serviceSubject: hasStem(words, SERVICE_SUBJECT_STEMS),
    serviceOnlyAction: hasStem(words, SERVICE_ONLY_ACTIONS),
    homeSubject: hasStem(words, HOME_SUBJECT_STEMS),
    sharedAction: hasStem(words, SHARED_ACTION_VERBS),
    questionWord: hasStem(words, QUESTION_WORDS),
    volumeWord: hasStem(words, ['громкост', 'звук']),
  };
}

function scoreLanes(f: TextFeatures): ScoredLane[] {
  const yandex: string[] = [];
  let y = 0.1;
  const home: string[] = [];
  let h = 0.1;
  const general: string[] = [];
  let g = 0.1;

  // §1.3.2: явный сервисный предмет побеждает бытовой глагол («выключи
  // музыку» — никогда не свет).
  if (f.serviceSubject) {
    y = Math.min(0.95, y + 0.65);
    yandex.push('service_subject');
  }
  // Слова-действия только сервисов («пауза», «громче») — самодостаточны.
  if (f.serviceOnlyAction) {
    y = Math.min(0.95, y + 0.75);
    yandex.push('service_action');
  }
  // Громкость/звук с числительным или сервисным предметом — уставка громкости.
  if (f.volumeWord) {
    const n = numeralInWords(f.words);
    if (n !== null || f.serviceSubject) {
      y = Math.min(0.95, y + 0.6);
      yandex.push('volume_word');
    }
  }
  // Повелительный глагол: при сервисном сигнале — подтверждает сервисную
  // команду; без сервисного сигнала — §1.3.3 home (цель разрешает Alfred
  // своим каталогом, включая свой clarify), «включи мох» — свет, не музыка.
  if (f.sharedAction) {
    if (f.serviceSubject || f.serviceOnlyAction) {
      y = Math.min(0.95, y + 0.15);
      yandex.push('command_on_service');
      h = Math.min(0.95, h + 0.2);
      home.push('shared_verb_overruled_by_service');
    } else {
      h = Math.min(0.95, h + 0.75);
      home.push('imperative_verb');
    }
  }
  // §1.3.5: вопрос о знании не становится управлением.
  if (f.questionWord && !f.serviceOnlyAction && !f.volumeWord) {
    g = Math.min(0.95, g + 0.7);
    general.push('question_word');
  }
  if (f.homeSubject) {
    h = Math.min(0.95, h + 0.6);
    home.push('home_subject');
  }
  return [
    { lane: 'yandex_service', score: y, rule_ids: yandex },
    { lane: 'home', score: h, rule_ids: home },
    { lane: 'general', score: g, rule_ids: general },
  ];
}

function sortedLanes(s: ScoredLane[]): ScoredLane[] {
  return [...s].sort((a, b) => b.score - a.score);
}

// ---------- интенты ----------

/** Канонический интент yandex_service из фразы (null — не сервисная команда). */
function serviceIntentOf(f: TextFeatures): { intent: string; args: ClassifierDecision['args'] } | null {
  const w = f.words;
  const has = (stem: string) => w.some((x) => x.startsWith(stem));
  const numeral = numeralInWords(w);
  // громкость: уровень числом («громкость двадцать» / «установи громкость на 40»)
  if ((has('громкост') || has('звук')) && numeral !== null) {
    return { intent: 'volume.set', args: { level: Math.max(0, Math.min(100, numeral)) } };
  }
  if (has('громч') || has('погромч')) return { intent: 'volume.adjust', args: { delta: 10 } };
  if (has('тише') || has('потише')) return { intent: 'volume.adjust', args: { delta: -10 } };
  // плеер: только действие-слова (пауза/следующая/…), музыка-предмета может не быть
  if (has('пауз') || has('приостанов')) return { intent: 'media.pause', args: null };
  if (has('продолж')) return { intent: 'media.play', args: null };
  if (has('следующ') || w.includes('далее')) return { intent: 'media.next', args: null };
  if (has('предыдущ') || w.includes('верни')) return { intent: 'media.previous', args: null };
  // «выключи/останови музыку» → стоп; «включи музыку»/«играй» → play
  if (has('музык') || has('песн') || has('трек') || has('ради') || has('воспроизведени')) {
    if (w.includes('выключи') || w.includes('выключить') || has('останов')) return { intent: 'media.stop', args: null };
    if (w.includes('включи') || w.includes('включить') || has('запуст') || has('игра')) {
      return { intent: 'media.play', args: null };
    }
    return { intent: 'media.play', args: null };
  }
  if (has('таймер')) {
    const duration_s = parseDurationSec(w);
    if (w.includes('отмени') || w.includes('отменить') || w.includes('выключи') || w.includes('выключить')) return { intent: 'timer.cancel', args: null };
    if (w.includes('поставь') || w.includes('поставить') || w.includes('заведи') || w.includes('завести') || w.includes('включи') || w.includes('включить')) {
      return { intent: 'timer.create', args: duration_s ? { duration_s } : null };
    }
    return { intent: 'timer.list', args: null };
  }
  if (has('будильник')) {
    if (w.includes('отмени') || w.includes('отменить') || w.includes('выключи') || w.includes('выключить')) return { intent: 'alarm.cancel', args: null };
    return { intent: 'alarm.list', args: null };
  }
  // одиночные слова-действия (§1.3.4: цель — текущая Станция)
  if (has('игра')) return { intent: 'media.play', args: null };
  return null;
}

// ---------- clarify-вопросы ----------

interface ClarifyCandidate {
  /** Слово-подпись для вопроса и матчинга ответа (именительный падеж: «музыку»). */
  label: string;
  /** Восстановленная полная команда. */
  restored: string;
}

const CLARIFY_QUESTION_MAX = 80;

function questionFor(verb: string, candidates: ClarifyCandidate[]): string {
  const what = candidates.slice(0, 3).map((c) => c.label).join(' или ');
  return `Что именно ${verb}: ${what}?`.slice(0, CLARIFY_QUESTION_MAX);
}

/** Кандидаты уточнения для глагола без предмета: сервисы + бытовой предмет. */
function candidatesForBareVerb(verb: string): ClarifyCandidate[] {
  return [
    { label: 'музыку', restored: `${verb} музыку` },
    { label: 'свет', restored: `${verb} свет` },
    { label: 'таймер', restored: `${verb} таймер` },
  ].slice(0, 3);
}

/** Глагол в инфинитиве для вопроса («выключи» → «выключить»). */
const BARE_VERB_INFINITIVE: Record<string, string> = {
  включи: 'включить', включить: 'включить', зажги: 'зажечь', погаси: 'погасить',
  выключи: 'выключить', выключить: 'выключить', поставь: 'поставить',
  отмени: 'отменить', останови: 'остановить', продолжи: 'продолжить',
};

/** Ответ на наш clarify: совпадение с кандидатом по основе слова (label). */
export function matchClarificationReply(pending: PendingLaneClarification, reply: string): string | null {
  const r = normText(reply);
  if (!r || r.split(' ').length > 3) return null; // длинный ответ — новая команда
  for (const c of pending.candidates) {
    const stem = c.label.replace(/[уыае]$/, '');
    if (r === c.label || r.startsWith(stem)) return c.label;
  }
  return null;
}

// ---------- классификатор ----------

export interface ClassifyOptions {
  station: StationRow;
  now?: () => number;
  /** Числа-конфиг; тесты двигают пороги к границам. */
  cfg?: { minConfidence?: number; minMargin?: number; clarifyTtlMs?: number };
}

const bareVerbOf = (w: string[]): string | null => {
  if (w.length !== 1) return null;
  const v = w[0];
  return /^(включи|включить|выключи|выключить|зажги|погаси|поставь|отмени|останови|продолжи)$/.test(v) ? v : null;
};

/**
 * Классифицировать реплику. Чистая функция над текстом; сессия
 * (pending) читается/пишется отдельно — см. resolvePending.
 */
export function classifyTask(text: string, opts: ClassifyOptions): ClassifierDecision {
  const cfg = {
    minConfidence: opts.cfg?.minConfidence ?? config.lanesMinConfidence,
    minMargin: opts.cfg?.minMargin ?? config.lanesMinMargin,
  };
  const normalized = normText(stripAlice(normText(String(text ?? ''))));
  const words = wordsOf(normalized);
  const f = featuresOf(normalized);
  const imperative = f.sharedAction || f.serviceOnlyAction;
  const scored = sortedLanes(scoreLanes(f));
  const top = scored[0];
  const second = scored[1];
  const margin = Math.max(0, top.score - second.score);
  const base = { imperative, args: null as ClassifierDecision['args'] };

  // Пустая фраза — не команда: прежний путь.
  if (!words.length) return { ...base, lane: 'general', intent: null, confidence: 0, margin: 0, rule_ids: [], candidates: [] };

  // §1.3.1 структурный guard: несколько действий в разных lane → clarify.
  const clauses = normalized.split(SPLITTERS).map((c) => c.trim()).filter(Boolean);
  if (clauses.length > 1) {
    const lanePerClause = clauses.map((c) => sortedLanes(scoreLanes(featuresOf(c)))[0].lane);
    const lanesSet = new Set(lanePerClause);
    if (lanesSet.size > 1 || (lanesSet.size === 1 && lanePerClause[0] === 'yandex_service' && lanePerClause.length > 1)) {
      const candidates = clauses.slice(0, 3).map((c) => ({ label: c, restored: c }));
      return {
        ...base,
        lane: 'clarify',
        intent: null,
        confidence: Math.min(0.95, 0.85 + 0.1 * (clauses.length - 1)),
        margin: 0.5,
        rule_ids: ['guard.multi_action'],
        candidates: candidates.map((c) => c.label),
        question: 'Два действия сразу. Что сделать сначала?'.slice(0, CLARIFY_QUESTION_MAX),
        imperative: true,
        pending: candidates,
      };
    }
    // Одинаковый lane во всех частях — обычная классификация объединённой фразы.
  }

  // Голый глагол без предмета (§1.3): не «догадка по лампе», а вопрос.
  const bare = bareVerbOf(words);
  if (bare && !f.serviceSubject && !f.serviceOnlyAction) {
    const candidates = candidatesForBareVerb(bare);
    const infinitive = BARE_VERB_INFINITIVE[bare] ?? bare;
    return {
      ...base,
      lane: 'clarify',
      intent: null,
      confidence: 0.6,
      margin: 0.5,
      rule_ids: ['guard.bare_verb'],
      candidates: candidates.map((c) => c.label),
      question: questionFor(infinitive, candidates),
      imperative: true,
      pending: candidates,
    };
  }

  // Порог/отрыв (§1.4). Сравнение с округлением до 0.001 — веса словарей
  // дробные, граница 0.85 не должна плавать из-за представления double.
  const topScore = Math.round(top.score * 1000) / 1000;
  const marginR = Math.round(margin * 1000) / 1000;
  if (topScore >= cfg.minConfidence && marginR >= cfg.minMargin) {
    if (top.lane === 'yandex_service') {
      const intent = serviceIntentOf(f);
      if (!intent) {
        // Сервисные слова без конкретного интента (напр. «включи колонку»):
        // интент нет — честный clarify, а не угаданный play.
        return {
          ...base, lane: 'clarify', intent: null, confidence: 0.6, margin: 0.3,
          rule_ids: ['guard.service_no_intent'], candidates: ['музыку'],
          question: 'Что сделать с колонкой: музыку или громкость?'.slice(0, CLARIFY_QUESTION_MAX),
          imperative: true,
        };
      }
      return {
        ...base, lane: 'yandex_service', intent: intent.intent, confidence: top.score,
        margin, rule_ids: top.rule_ids, candidates: [], args: intent.args,
      };
    }
    return {
      ...base, lane: top.lane, intent: null, confidence: top.score, margin,
      rule_ids: top.rule_ids, candidates: [],
    };
  }

  // Ниже порога: команда → уточняющий вопрос без исполнения (§1.4);
  // вопрос/разговор → прежний путь (мозг), general как «нераспознанное»
  // не перехватывается (правило владельца: мозг при нераспознанном).
  if (imperative) {
    const candidates: ClarifyCandidate[] = scored
      .filter((s) => s.score > 0.15)
      .slice(0, 3)
      .map((s) => ({ label: s.lane, restored: normalized }));
    return {
      ...base, lane: 'clarify', intent: null, confidence: top.score, margin,
      rule_ids: ['guard.low_confidence', ...top.rule_ids],
      candidates: candidates.map((c) => c.label),
      question: 'Не поняла команду. Скажи точнее.'.slice(0, CLARIFY_QUESTION_MAX),
      imperative: true,
    };
  }
  return {
    ...base, lane: 'general', intent: null, confidence: top.score, margin,
    rule_ids: [...top.rule_ids, 'below_threshold_passthrough'], candidates: [],
  };
}

// ---------- pending (§1.4): одноразовый, TTL 90 с ----------

export function getPendingLaneClarification(device: string, now = Date.now()): PendingLaneClarification | null {
  const session = getSession(sessionKey(device));
  const p = session.pendingLane as PendingLaneClarification | undefined;
  if (!p) return null;
  if (p.expiresAt <= now) {
    delete session.pendingLane;
    setSession(sessionKey(device), session);
    return null;
  }
  return p;
}

export function setPendingLaneClarification(device: string, p: PendingLaneClarification | null, now = Date.now()): void {
  const key = sessionKey(device);
  const session = getSession(key);
  if (p) session.pendingLane = p;
  else delete session.pendingLane;
  setSession(key, session);
}

/**
 * Ответ на уточнение: восстанавливает полную команду (выбор кандидата
 * не создаёт новых прав — только подставляет предмет в исходный глагол).
 * Возвращает восстановленную фразу или null (не ответ на уточнение —
 * новая команда; pending при этом снимается).
 */
export function resolveLaneReply(device: string, reply: string, now = Date.now()): string | null {
  const p = getPendingLaneClarification(device, now);
  if (!p) return null;
  // Одноразовый: любой ответ (даже неудачный) снимает ожидание.
  setPendingLaneClarification(device, null, now);
  const label = matchClarificationReply(p, reply);
  if (!label) return null;
  const cand = p.candidates.find((c) => c.label === label);
  return cand ? cand.restored : `${p.original} ${label}`;
}
