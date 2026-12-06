/**
 * Alfred service: оркестрация быстрого пути NLU → policy → ответ.
 *
 * Режимы (opt-in на станцию, stations.alfred_mode, по умолчанию off):
 *  - off      — быстрый путь полностью выключен;
 *  - shadow   — решение считается фоном и пишется в audit (alfred.shadow),
 *               ответ и поведение НЕ меняются, раннер работает как обычно;
 *  - dry_run  — fast path отвечает сам (до раннера), но НИКОГДА не отправляет
 *               команды дому: planned-ответы честно помечены «не отправлено»;
 *  - live     — ограниченное реальное выполнение (alfred/live.ts): только
 *               станции и устройства из allowlist (одна лампа «Кухня»), только
 *               turn_on/turn_off одиночного света; POST + обязательный readback,
 *               повторная мутация не шлётся, неизвестность — честный текст.
 *               Ответы — фиксированные короткие строки без LLM. Всё, что не
 *               прошло guards/allowlist, — прежний раннер без изменений.
 *               Станция с mode=live вне allowlist работает как dry_run
 *               (fail-closed). Три live-уточнения контекста:
 *               «выключи»/«включи» без объекта (плюс «погаси», «сделай
 *               светлее/темнее») применяются к последней цели станции
 *               (TTL ~8 мин, окно владельца 5–10 минут; при свежем
 *               подтверждённом кэше probe не нужен, при нечитаемом
 *               состоянии POST известной лампе всё равно идёт, ответ
 *               честный по исходу readback, с короткой озвучкой цели —
 *               «Выключила мох» (комната — только при неоднозначности
 *               предмета); сброс — только явная смена
 *               комнаты, неоднозначность и протухание TTL); медиа-слова
 *               (музыка/громче/пауза…) получают честное «Музыкой пока не
 *               управляю» без мутации; обращение «Алиса» («Алиса, ты кто»)
 *               — дежурное «Я Алиса. Слушаю» без NLU/каталога/мозга; а
 *               отрицание без мутации («не включай свет», включая модельные
 *               negate_on/negate_off) — фиксированное «Не включаю»/
 *               «Не выключаю» вместо раннера.
 *
 * Поверх режимов: подтверждённые владельцем привязки (ALFRED_CONFIRMED_BINDINGS_FILE,
 * вне git) — точечная переадресация цели внутри policy; без файла выключены.
 */
import { audit, getSession, setSession, type StationRow } from '../db.js';
import { failedStage, selectedRoute } from '../voice/realtime.js';
import { config } from '../config.js';
import { background } from '../background.js';
import { getEngine } from './engine.js';
import { catalogFromYandex, loadAlfredFixture, loadConfirmedBindings, unknownState } from './catalog.js';
import { getStateProbe } from './observe.js';
import { getLiveExecutor, liveNoopText, liveNegatedText, LIVE_TEXT } from './live.js';
import {
  decide,
  bareActionOf,
  deviceMatches,
  phraseActionOf,
  phraseKey,
  resolveClarificationReply,
  pendingExpired,
  textHasExplicitRoom,
  type AlfredPolicyConfig,
} from './policy.js';
import { isClarificationReply } from '../mcp/cloud-target.js';
import type {
  AlfredDecision,
  AlfredMode,
  AlfredPrediction,
  Catalog,
  ConfirmedBinding,
  DeviceState,
  PendingRoomClarification,
  StateProvider,
} from './types.js';

export interface AlfredHandleResult {
  handled: boolean;
  mode: AlfredMode;
  text?: string;
  decision?: AlfredDecision;
  ms: number;
  reason?: string;
}

export interface AlfredDeps {
  predict?: (text: string) => Promise<AlfredPrediction[]>;
  catalog?: Catalog | null;
  state?: StateProvider;
  now?: () => number;
  cfg?: Partial<AlfredPolicyConfig>;
  /** Подтверждённые привязки; undefined — прочитать из ALFRED_CONFIRMED_BINDINGS_FILE. */
  bindings?: ConfirmedBinding[];
  /** Live-кэш подтверждённых состояний (ставит live-ветка; приоритет над state). */
  liveState?: StateProvider;
}

const sessionKey = (device: string) => `alfred:station:${device}`;

function policyConfig(deps: AlfredDeps): AlfredPolicyConfig {
  return {
    minConfidence: deps.cfg?.minConfidence ?? config.alfredMinConfidence,
    stateTtlMs: deps.cfg?.stateTtlMs ?? config.alfredStateTtlMs,
    clarifyTtlMs: deps.cfg?.clarifyTtlMs ?? config.alfredClarifyTtlMs,
  };
}

interface ComputeResult {
  decision: AlfredDecision | null;
  reason?: string;
  ms: number;
  /** Каталог, по которому решено: голосовой метке прямой команды он нужен для проверки неоднозначности. */
  catalog?: Catalog | null;
}

async function computeDecision(station: StationRow, text: string, deps: AlfredDeps): Promise<ComputeResult> {
  const t0 = Date.now();
  const now = deps.now ?? (() => Date.now());
  const predict = deps.predict ?? (async (t: string) => (await getEngine())?.predict(t) ?? []);
  // Фикстура — только явный ALFRED_FIXTURE_FILE (локальный тест). Иначе кэш Яндекса.
  const fixture = deps.catalog === undefined && deps.state === undefined ? loadAlfredFixture() : null;
  const catalog = deps.catalog !== undefined ? deps.catalog : fixture ? fixture.catalog : await catalogFromYandex(1000);
  const baseState = deps.state ?? fixture?.state ?? unknownState;
  // Live-кэш (readback-подтверждённые состояния) приоритетнее базового state:
  // свежее достоверное наблюдение после собственного POST.
  const state: StateProvider = deps.liveState ? (id) => deps.liveState!(id) ?? baseState(id) : baseState;
  // Привязки владельца: битый/нечитаемый файл не ломает голосовой путь —
  // честно работаем без правил (ошибка уже видна в логе сервиса).
  let bindings: ConfirmedBinding[] = [];
  try {
    bindings = deps.bindings ?? loadConfirmedBindings(config.alfredConfirmedBindingsFile);
  } catch (e) {
    console.error('[alfred] confirmed bindings: файл не читается:', String(e).slice(0, 200));
    bindings = [];
  }
  // Нет каталога (например, не настроен IoT-токен) — не ошибка, а честный
  // passthrough: основной путь разберётся сам.
  if (!catalog) {
    return { decision: { kind: 'passthrough', reason: 'catalog_unavailable' }, ms: Date.now() - t0, catalog: null };
  }

  let predictions: AlfredPrediction[];
  try {
    predictions = await predict(text);
  } catch (e) {
    return { decision: null, reason: `engine:${String(e).slice(0, 120)}`, ms: Date.now() - t0, catalog };
  }
  const decision = decide({
    text,
    predictions,
    stationRoom: station.room,
    catalog,
    state,
    now: now(),
    cfg: policyConfig(deps),
    bindings,
  });
  return { decision, ms: Date.now() - t0, catalog };
}

/** Финальный ответ для выбранного при уточнении кандидата. */
function finalizeCandidate(
  pending: PendingRoomClarification,
  candidate: { id: string; name: string; room: string | null },
  deps: AlfredDeps,
): AlfredDecision {
  const cfg = policyConfig(deps);
  const now = (deps.now ?? (() => Date.now()))();
  const desired = pending.action === 'turn_on';
  const base = deps.state ?? unknownState;
  const provider: StateProvider = deps.liveState ? (id) => deps.liveState!(id) ?? base(id) : base;
  const st = provider(candidate.id) as DeviceState | null;
  if (st && now - st.at <= cfg.stateTtlMs && st.on === desired) {
    return {
      kind: 'answer',
      outcome: 'no_op',
      deviceId: candidate.id,
      room: candidate.room,
      text: `${candidate.name}${candidate.room ? ` в комнате «${candidate.room}»` : ''} уже ${desired ? 'включён' : 'выключен'}.`,
    };
  }
  const verb = desired ? 'Включить' : 'Выключить';
  return {
    kind: 'answer',
    outcome: 'planned',
    deviceId: candidate.id,
    room: candidate.room,
    text: `${verb} ${candidate.name}${candidate.room ? ` в комнате «${candidate.room}»` : ''} — проверка, команда не отправлена.`,
  };
}

/**
 * Read-only наблюдение за состоянием единственного resolved устройства.
 * Opt-in и allowlist — внутри probe (alfred/observe.ts); здесь только
 * fire-and-forget триггер: ответ станции сеть не ждёт, решение не меняется.
 * Группы (group:*) не наблюдаем вовсе — у группы нет одного достоверного
 * состояния; неоднозначность сюда не доходит (clarify без deviceId).
 */
function observeDecision(decision: AlfredDecision | null): void {
  if (decision?.kind !== 'answer' || !decision.deviceId) return;
  if (decision.deviceId.startsWith('group:')) return;
  try {
    getStateProbe().observe(decision.deviceId);
  } catch {
    /* наблюдение не должно ломать голосовой путь */
  }
}

function auditDecision(event: string, station: StationRow, text: string, d: AlfredDecision | null, reason: string | undefined, ms: number) {
  audit(
    event,
    {
      text: text.slice(0, 300),
      mode: station.alfred_mode,
      decision: d?.kind ?? 'none',
      reason: d?.kind === 'passthrough' ? d.reason : reason,
      outcome: d?.kind === 'answer' ? d.outcome : undefined,
      via: d?.kind === 'answer' ? d.via : undefined,
      question: d?.kind === 'clarify' ? d.question : undefined,
      deviceId: d?.kind === 'answer' ? d.deviceId : undefined,
      ms,
    },
    station.id,
    null,
  );
}

/** Тестовый хук: подменить зависимости для вызовов без deps (роутер). */
let testDeps: AlfredDeps | null = null;
export function _setAlfredDepsForTests(deps: AlfredDeps | null): void {
  testDeps = deps;
}

/**
 * Сколько комнат каталога содержат тот же предмет (имя/алиас совпадает с
 * формулировкой владельца; падеж не мешает — phraseKey сравнивает основы,
 * deviceMatches — канонические слова). Одна комната — предмет уникален,
 * комнате в голосовой метке не место; две и больше — без комнаты непонятно,
 * о чём речь.
 */
function roomsWithSubject(catalog: Catalog, subject: string): number {
  const key = phraseKey(subject);
  const rooms = new Set<string>();
  for (const device of catalog.devices) {
    if (!device.canPower) continue;
    const said = [device.name, ...device.aliases].some((n) => phraseKey(n) === key);
    if (said || deviceMatches(device, subject)) rooms.add((device.room ?? '').trim().toLowerCase());
  }
  return rooms.size;
}

/**
 * Голосовая метка цели из фразы команды: остаток после глагола («мох»,
 * «подсветку мха», «свет в коридоре» — падеж пользователя уже правильный
 * для «включил X»/«выключил X»). Комната НЕ пришивается: путь памяти
 * отвечает коротко («Выключил мох»), комната добавляется только при
 * неоднозначности — тот же предмет есть в других комнатах каталога и без
 * комнаты непонятно, о чём речь. Комната, уже названная во фразе, не
 * дублируется. Без остатка (выбор из уточнения) — «свет в комнате …»:
 * комната здесь и есть выбор владельца.
 */
function spokenTargetLabel(
  text: string,
  d: Extract<AlfredDecision, { kind: 'answer' }>,
  catalog?: Catalog | null,
): string | undefined {
  const rest = phraseActionOf(text)?.rest;
  const room = d.room ? String(d.room) : null;
  if (!rest) return room ? `свет в комнате «${room}»` : undefined;
  const roomWord = room ? room.toLowerCase().split(' ')[0] : '';
  if ((roomWord && rest.toLowerCase().includes(roomWord)) || textHasExplicitRoom(rest)) return rest;
  // Комната — только когда без неё непонятно: тот же предмет есть в
  // нескольких комнатах. Один предмет — одна комната: короткая метка.
  const ambiguous = !!room && !!catalog && roomsWithSubject(catalog, rest) > 1;
  return ambiguous ? `${rest} в комнате «${room}»` : rest;
}

/**
 * Озвучка исхода пути памяти (голый глагол по последней цели): короткая —
 * «Включила мох» / «Выключила мох» (женский род) / «Уже горит» /
 * «Уже выключена», без комнаты и пояснений; предмет — как назвал его
 * владелец (метка цели). Честные исходы (unconfirmed/unavailable)
 * остаются фиксированными текстами live.
 */
function voicedLiveText(outcome: 'executed' | 'no_op', action: 'turn_on' | 'turn_off', label: string): string {
  if (outcome === 'no_op') return liveNoopText(action);
  return action === 'turn_on' ? `Включила ${label}` : `Выключила ${label}`;
}

/**
 * Live-ответ на решение policy: фиксированные короткие строки, реальное
 * выполнение только для allowlisted устройства. Возвращает null, когда
 * решение live не обслуживает (не тот device/action) — прежний раннер.
 */
async function liveAnswer(
  station: StationRow,
  text: string,
  decision: Extract<AlfredDecision, { kind: 'answer' }>,
  ms: number,
  /** Голосовая метка цели пути памяти: озвучивается в ответе и хранится в lastTarget. */
  voice?: string,
  /** Каталог решения: метке прямой команды комната достаётся только при неоднозначности предмета. */
  catalog?: Catalog | null,
): Promise<AlfredHandleResult | null> {
  const live = getLiveExecutor();
  const finish = (d: AlfredDecision, outText: string): AlfredHandleResult => {
    // Контекст последней цели станции: разрешённая allowlisted цель
    // запоминается (перезаписывая прежнюю) с голосовой меткой — короткой
    // (путь памяти) или построенной из фразы команды (комната в метке —
    // только при неоднозначности предмета); прежняя метка
    // сохраняется только для той же цели. Честное «цели нет» — сброс.
    if (d.kind === 'answer' && d.deviceId && d.action) {
      const prev = live.getLastTarget(station.device);
      const label = voice ?? spokenTargetLabel(text, d, catalog) ?? (prev && prev.deviceId === d.deviceId ? prev.label : undefined);
      live.setLastTarget(station.device, d.deviceId, d.action, label);
    } else if (d.kind === 'answer' && d.outcome === 'no_op' && !d.deviceId) {
      live.clearLastTarget(station.device);
    }
    auditDecision('alfred.decision', station, text, d, undefined, ms);
    return { handled: true, mode: 'live', text: outText, decision: d, ms };
  };

  if (decision.outcome === 'no_op') {
    // deviceId есть — состояние уже совпадает; нет — цели не существует.
    const d: AlfredDecision = decision.deviceId
      ? { ...decision, text: liveNoopText(decision.action ?? 'turn_on') }
      : { ...decision, text: LIVE_TEXT.noTarget };
    return finish(d, d.kind === 'answer' ? d.text : '');
  }

  if (decision.outcome !== 'planned') return finish(decision, decision.text);

  // planned → реальное выполнение, но только строго в рамках allowlist.
  if (!decision.deviceId || !decision.action || !live.deviceAllowed(decision.deviceId, station.device)) {
    return null; // прежний раннер
  }
  selectedRoute('alfred');
  const res = await live.execute({ deviceId: decision.deviceId, action: decision.action, stationId: station.id });
  if (['unconfirmed', 'unavailable', 'failed'].includes(res.outcome)) failedStage('backend_unavailable');
  // Путь памяти озвучивает цель коротко («Выключил мох» — комната попала в
  // метку только при неоднозначности предмета); прямой команде достаточно
  // фиксированного «Выключил».
  const voiced = voice && (res.outcome === 'executed' || res.outcome === 'no_op')
    ? voicedLiveText(res.outcome, decision.action, voice)
    : null;
  const outText = voiced ?? res.text;
  const d: AlfredDecision = { ...decision, outcome: res.outcome, text: outText };
  return finish(d, outText);
}

/**
 * «Выключи»/«включи»/«погаси»/«сделай светлее» без объекта (policy: passthrough
 * no_device) — применить последнюю цель станции с озвучкой. Цель живёт, пока
 * жив TTL (~8 мин): при свежем подтверждённом кэше probe НЕ нужен — он только
 * переписал бы кэш опаздывающим облаком (2–10 с) и сжёг до 1.8 с из бюджета
 * ≤3 с; без кэша — одна короткая попытка чтения, читается — execute сам решит
 * no-op/POST; не читается — POST известной allowlisted лампе всё равно, ответ
 * честный по исходу readback, без выдуманного успеха. Голосовая метка цели —
 * короткая («мох»), комната в ней только при неоднозначности предмета;
 * метка сохраняется между повторными голыми глаголами.
 * Сброс контекста здесь не делаем никогда: только протухание TTL
 * (getLastTarget), явная смена комнаты и неоднозначность — в alfredHandle.
 */
async function applyLastTarget(
  station: StationRow,
  text: string,
  action: 'turn_on' | 'turn_off',
  ms: number,
): Promise<AlfredHandleResult | null> {
  const live = getLiveExecutor();
  const last = live.getLastTarget(station.device);
  if (!last) return null;
  if (!live.get(last.deviceId)) await live.probe(last.deviceId);
  const decision: AlfredDecision = {
    kind: 'answer',
    outcome: 'planned',
    deviceId: last.deviceId,
    action,
    text: '',
    via: 'last_target',
  };
  return liveAnswer(station, text, decision, ms, last.label);
}

// ---------- Обращение «Алиса» (владелец зовёт по привычке) ----------

/**
 * Голый глагол («выключи») по последней цели станции — точка входа для
 * lanes-гейта: guard.bare_verb перехватывает голый глагол ДО Альфреда,
 * поэтому путь памяти подставляем здесь, пока свежая lastTarget есть;
 * null — памяти нет, гейт задаёт свой уточняющий вопрос (поведение guard
 * прежнее). Только live; dry_run/shadow/off — null (мутаций там нет).
 */
export async function alfredBareVerbMemoryText(station: StationRow, text: string): Promise<string | null> {
  const mode = (station.alfred_mode ?? 'off') as AlfredMode;
  if (mode !== 'live') return null;
  const live = getLiveExecutor();
  if (!live.stationAllowed(station.device)) return null;
  const action = bareActionOf(String(text ?? '').trim());
  if (!action) return null;
  const applied = await applyLastTarget(station, String(text ?? '').trim(), action, 0);
  return applied?.text || null;
}

const ALICE_PREFIX = /^алиса(?![а-яё])[\s,!?–—-]*/i;
const ALICE_GREETING = /^(?:ты кто|кто ты|ты кто такая|а ты кто|а кто ты)$/;
const ALICE_GREETING_TEXT = 'Я Алиса. Слушаю';

/** Остаток фразы после обращения «Алиса» (null — фраза не обращение). */
function aliceAddressRest(text: string): string | null {
  const m = text.match(ALICE_PREFIX);
  if (!m) return null;
  return text.slice(m[0].length).trim();
}

/** «Алиса» без команды или «Алиса, ты кто» — дежурное приветствие. */
function isAliceGreeting(rest: string): boolean {
  const n = rest.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return !n || ALICE_GREETING.test(n);
}

/**
 * Точка входа из роутера (после auth станции, до раннера).
 * handled=true → ответить text без вызова runAgent.
 */
export async function alfredHandle(
  opts: { station: StationRow; text: string },
  deps: AlfredDeps = {},
): Promise<AlfredHandleResult> {
  if (testDeps) deps = { ...testDeps, ...deps };
  const { station } = opts;
  const mode = (station.alfred_mode ?? 'off') as AlfredMode;
  const raw = String(opts.text ?? '').trim();
  if (mode === 'off' || !raw) return { handled: false, mode, ms: 0 };

  // Обращение «Алиса …»: префикс снимается во всех режимах (NLU получает
  // саму команду: «Алиса, включи мох» → «включи мох»). Дежурное приветствие
  // («Алиса», «Алиса, ты кто») в live/dry_run отвечается сразу — только
  // строковые проверки, без NLU/каталога/мозга (требование ≤1 с); мутации
  // нет, lastTarget не трогается.
  let text = raw;
  const aliceRest = aliceAddressRest(raw);
  if (aliceRest !== null) {
    const liveFast = mode === 'dry_run' || (mode === 'live' && getLiveExecutor().stationAllowed(station.device));
    if (isAliceGreeting(aliceRest) && liveFast) {
      const d: AlfredDecision = { kind: 'answer', outcome: 'no_op', text: ALICE_GREETING_TEXT };
      auditDecision('alfred.decision', station, raw, d, 'alice_greeting', 0);
      return { handled: true, mode, text: ALICE_GREETING_TEXT, decision: d, ms: 0 };
    }
    if (aliceRest) text = aliceRest;
  }

  // --- shadow: фоном, не влияет ни на что ---
  if (mode === 'shadow') {
    background(
      computeDecision(station, text, deps).then(({ decision, reason, ms }) => {
        observeDecision(decision);
        auditDecision('alfred.shadow', station, text, decision, reason, ms);
      }),
    );
    return { handled: false, mode, ms: 0 };
  }

  // live активен только для станции из allowlist; иначе — dry_run (fail-closed).
  const live = getLiveExecutor();
  const liveOn = mode === 'live' && live.stationAllowed(station.device);
  // Live-кэш подтверждённых состояний подмешивается в policy (свежий readback
  // после собственного POST — основание для no-op при повторе).
  const effDeps: AlfredDeps = liveOn ? { ...deps, liveState: (id) => live.get(id) } : deps;

  // --- dry_run / live ---
  const key = sessionKey(station.device);
  const session = getSession(key);
  const saved = session.pending as PendingRoomClarification | undefined;
  if (saved) {
    // Потребляем один раз: любой ответ (даже неудачный) снимает ожидание.
    delete session.pending;
    setSession(key, session);
    if (!pendingExpired(saved, (deps.now ?? (() => Date.now()))())) {
      const pick = resolveClarificationReply(saved, text);
      if (pick) {
        const decision = finalizeCandidate(saved, pick, effDeps);
        observeDecision(decision);
        if (liveOn && decision.kind === 'answer') {
          // Выбор из уточнения — та же цель, что и прямая команда: исполняем
          // теми же правилами (allowlist, свежий state, без повторной мутации).
          const r = await liveAnswer(station, text, { ...decision, action: decision.action ?? saved.action }, 0);
          if (r) return r;
          return { handled: false, mode, ms: 0, reason: 'live_device_not_allowed' };
        }
        auditDecision('alfred.decision', station, text, decision, undefined, 0);
        return {
          handled: true,
          mode,
          text: decision.kind === 'answer' ? decision.text : '',
          decision,
          ms: 0,
        };
      }
      // Короткий ответ не про уточнение — не угадываем, спрашиваем заново ниже.
      if (isClarificationReply(text)) {
        auditDecision('alfred.clarify_miss', station, text, null, 'no_match', 0);
        if (liveOn) {
          // live: ожидание возвращаем (TTL прежний) и спрашиваем коротко.
          setSession(key, { ...getSession(key), pending: saved });
          return {
            handled: true,
            mode,
            text: LIVE_TEXT.clarify,
            decision: { kind: 'clarify', question: 'retry', pending: saved },
            ms: 0,
          };
        }
        return {
          handled: true,
          mode,
          text: `Не поняла выбор. ${saved.candidates.map((c, i) => `${i + 1} — ${c.room ?? c.name}`).join(', ')}.`,
          decision: { kind: 'clarify', question: 'retry', pending: saved },
          ms: 0,
        };
      }
      // Иначе — новая команда: ожидание отменено, идём обычным путём.
    } else {
      audit('alfred.clarify_expired', { device: station.device }, station.id, null);
    }
  }

  const computed = await computeDecision(station, text, effDeps);
  const { decision, reason, ms } = computed;
  if (!decision) {
    auditDecision('alfred.error', station, text, null, reason, ms);
    return { handled: false, mode, ms, reason };
  }

  if (decision.kind === 'passthrough') {
    if (liveOn) {
      // Отрицание без мутации («не включай свет»): фиксированный честный
      // ответ вместо раннера (там NO_CONTROL звучал бы как сбой). Guards
      // policy не ослабляются: мутации здесь нет и не будет.
      if (decision.reason === 'negation' && decision.action) {
        if (textHasExplicitRoom(text)) live.clearLastTarget(station.device);
        const outText = liveNegatedText(decision.action);
        const d: AlfredDecision = { kind: 'answer', outcome: 'no_op', text: outText };
        auditDecision('alfred.decision', station, text, d, 'negation', ms);
        return { handled: true, mode, text: outText, decision: d, ms };
      }
      // «Выключи»/«включи» без объекта: последняя цель станции, если она
      // свежая и подтверждённая. С явной комнатой контекст не применяем —
      // это смена комнаты: сброс и прежний раннер.
      if (decision.reason === 'no_device' && decision.action && !textHasExplicitRoom(text)) {
        const applied = await applyLastTarget(station, text, decision.action, ms);
        if (applied) return applied;
      }
      // Фраза с явной комнатой, не разрешившаяся в новую цель, — смена
      // комнаты: сброс контекста. Прочие промахи каталога («Такой лампы
      // нет» без комнаты в фразе) сохранённую цель не трогают.
      if (textHasExplicitRoom(text)) {
        live.clearLastTarget(station.device);
      }
    }
    // Понятная команда про свет, но цели нет даже в каталоге — в live это
    // честный короткий ответ, а не уход в раннер угадывать.
    if (liveOn && decision.reason === 'device_not_in_catalog') {
      const d: AlfredDecision = { kind: 'answer', outcome: 'no_op', text: LIVE_TEXT.noTarget };
      auditDecision('alfred.decision', station, text, d, undefined, ms);
      return { handled: true, mode, text: LIVE_TEXT.noTarget, decision: d, ms };
    }
    auditDecision('alfred.decision', station, text, decision, undefined, ms);
    return { handled: false, mode, ms, reason: decision.reason };
  }
  observeDecision(decision);
  if (decision.kind === 'clarify') {
    // Неоднозначность — контекст последней цели больше не действует.
    if (liveOn) live.clearLastTarget(station.device);
    // Комната в фразе уже есть, но цель не одна (или привязка конфликтует).
    // В live короткое «В какой комнате?» тут врёт: комната известна, просто
    // устройство не из allowlist. Отдаём прежнему раннеру, он умеет выбрать.
    if (liveOn && textHasExplicitRoom(text)) {
      auditDecision('alfred.decision', station, text, decision, 'live_clarify_explicit_room', ms);
      return { handled: false, mode, ms, reason: 'live_clarify_explicit_room' };
    }
    setSession(key, { ...session, pending: decision.pending });
    auditDecision('alfred.decision', station, text, decision, undefined, ms);
    return { handled: true, mode, text: liveOn ? LIVE_TEXT.clarify : decision.question, decision, ms };
  }
  if (liveOn) {
    const r = await liveAnswer(station, text, decision, ms, undefined, computed.catalog);
    if (r) return r;
    // Устройство вне allowlist — прежний раннер, мутацию не отправляем.
    // Явная комната, не разрешившаяся в allowlisted цель — смена комнаты: сброс.
    if (textHasExplicitRoom(text)) live.clearLastTarget(station.device);
    auditDecision('alfred.decision', station, text, decision, 'live_device_not_allowed', ms);
    return { handled: false, mode, ms, reason: 'live_device_not_allowed' };
  }
  auditDecision('alfred.decision', station, text, decision, undefined, ms);
  return { handled: true, mode, text: decision.text, decision, ms };
}
