/**
 * Alfred live — ограниченное РЕАЛЬНОЕ выполнение fast path (opt-in).
 *
 * Рамки (жёстко, без исключений):
 *  - allowlist станций (ALFRED_LIVE_STATIONS) и устройств (ALFRED_LIVE_DEVICES,
 *    одна лампа «Кухня»): вне списков live не существует — станция работает
 *    как dry_run, чужое устройство уходит прежнему раннеру;
 *  - только turn_on/turn_off одиночного light с подтверждённым deviceId:
 *    группы (group:*), сцены, set_value и прочие действия сюда не доходят
 *    (policy) и дополнительно отсекаются здесь;
 *  - условия действия проверяет policy (комната/привязка, свежий достоверный
 *    state, уверенность, не отрицание/вопрос/условие/мульти); unknown/stale
 *    состояние подтверждением не считается — no-op от него не возникает;
 *  - повторную мутацию не шлём: single-flight на устройство, после POST —
 *    readback состояния; неизвестность/таймаут — честный фиксированный текст,
 *    подтверждение не выдумывается; неподтверждённая мутация блокирует
 *    повторную на pendingTtlMs;
 *  - readback устойчив к опозданию хаба Яндекса (POST 200 + DEVICE_UNREACHABLE,
 *    а GET 2–10 с показывает старое состояние): серия коротких попыток с
 *    backoff в общем потолке ~2.5 с (readbackBudgetMs). POST не повторяется
 *    НИКОГДА — перечитывается только состояние. lastChangeAt отличает
 *    «хаб показывает старое» (ждём дальше) от «устройство уже изменилось,
 *    но не в целевое» (ждать бессмысленно). «Команда принята, подтверждения
 *    нет» (unconfirmed) и «устройство не отвечает» (unavailable) — разные
 *    исходы с разными голосовыми строками;
 *  - последняя цель станции (устройство+действие, голосовая метка, TTL ~8 мин —
 *    окно владельца 5–10 минут) — «выключи»/«включи» без объекта применяются
 *    к ней. Свежий подтверждённый state НЕ
 *    требуется: перед командой одна короткая попытка чтения (probe, потолок —
 *    readback-бюджет; при свежем подтверждённом кэше service его пропускает);
 *    читается — execute сам решит no-op/POST, не читается —
 *    POST известной лампе всё равно, ответ честный по исходу readback.
 *    Неподтверждённый readback (unavailable/unconfirmed) цель не сбрасывает;
 *    сброс — только явная смена комнаты, неоднозначность и протухание TTL
 *    (хранилище здесь, правила применения — в service.ts);
 *  - ответы — фиксированные короткие строки (озвучка, замеры p50 5.1 с),
 *    без LLM, markdown и эмодзи, без повтора команды пользователя;
 *  - локальный провайдер (alfred/live-local.ts, opt-in через
 *    ALFRED_LIVE_LOCAL_SERIAL + ALFRED_LIVE_LOCAL_MAP): zigbee-устройства из
 *    allowlist исполняются через форк quasar-bridge (iot.cases → maind
 *    completed=SUCCESS) в бюджете ~2.5 с; fallback — ровно один облачный
 *    заход, второго локального POST не бывает. Без env — прежний облачный
 *    путь без изменений.
 */
import { createHash } from 'node:crypto';
import { getHaHomeProvider } from '../home/ha.js';
import { haEnabled, homeMapping } from '../home/mapping.js';
import { operationId } from '../home/ops.js';
import { audit } from '../db.js';
import { config } from '../config.js';
import { getStationConfig } from '../station-config.js';
import { stationByDevice } from '../station-lookup.js';
import { yandexDeviceAction, yandexDeviceState } from '../mcp/yandex-iot.js';
import { getLiveLocalProvider } from './live-local.js';
import { interpretDeviceState } from './observe.js';
/**
 * Фиксированные голосовые строки live-режима (короткие, без markdown/эмодзи).
 * Исход → строка:
 *  - executed     → turnedOn «Включаю» / turnedOff «Выключила» (состояние
 *                   подтверждено readback'ом, обычно с 1–2 попытки);
 *  - no_op        → alreadyOn «Уже горит» / alreadyOff «Уже выключена»
 *                   (POST не отправлялся, свежее состояние уже совпадало);
 *  - unconfirmed  → unconfirmedOn «Не уверена, что включилась» / unconfirmedOff —
 *                   команда принята (или исход POST неизвестен), но за бюджет
 *                   readback подтверждения нет; повторный POST не шлём;
 *  - unavailable  → unavailable «Лампа не отвечает» — устройство явно
 *                   offline/unreachable (readback или провайдер);
 *  - clarify      → «В какой комнате?»; noTarget → «Такой лампы нет»;
 *  - negation     → negatedOn «Не включаю» / negatedOff «Не выключаю» —
 *                   отрицание без мутации: фиксированный ответ вместо ухода
 *                   в раннер (там NO_CONTROL звучал бы как сбой).
 */
export const LIVE_TEXT = {
    turnedOn: 'Включаю',
    turnedOff: 'Выключила',
    alreadyOn: 'Уже горит',
    alreadyOff: 'Уже выключена',
    unconfirmedOn: 'Не уверена, что включилась',
    unconfirmedOff: 'Не уверена, что выключилась',
    unavailable: 'Лампа не отвечает',
    clarify: 'В какой комнате?',
    noTarget: 'Такой лампы нет',
    negatedOn: 'Не включаю',
    negatedOff: 'Не выключаю',
};
function defaultStationLookup(device) {
    return stationByDevice(device);
}
function configFromEnv() {
    return {
        stations: config.alfredLiveStations,
        devices: config.alfredLiveDevices,
        actionTimeoutMs: config.alfredLiveActionTimeoutMs,
        readbackTimeoutMs: config.alfredLiveReadbackTimeoutMs,
        readbackBudgetMs: config.alfredLiveReadbackBudgetMs,
        readbackAttempts: config.alfredLiveReadbackAttempts,
        readbackBackoffMs: config.alfredLiveReadbackBackoffMs,
        pendingTtlMs: config.alfredLivePendingTtlMs,
        stateTtlMs: config.alfredStateTtlMs,
        lastTargetTtlMs: config.alfredLiveLastTargetTtlMs,
        localBudgetMs: config.alfredLiveLocalBudgetMs,
    };
}
/** Прод-POST: существующий примитив устройства; текст не парсим в голос. */
const defaultAction = async (deviceId, onOff, timeoutMs) => {
    const outcome = await yandexDeviceAction({ id: deviceId, name: '', type: '' }, onOff, null, timeoutMs);
    return {
        accepted: outcome === 'выполнено',
        unreachable: /DEVICE_UNREACHABLE|DEVICE_OFFLINE|недоступно|не в сети/i.test(outcome),
    };
};
/** Прод-readback: точечный GET + те же строгие правила, что у state probe. */
const defaultReadback = async (deviceId, timeoutMs) => {
    const t0 = Date.now();
    const fresh = await yandexDeviceState({ id: deviceId, name: '', type: '' }, timeoutMs);
    const rec = interpretDeviceState(fresh, t0, Date.now());
    return {
        on: rec.outcome === 'ok' ? rec.on : null,
        offline: rec.outcome === 'offline',
        at: rec.at,
        lastChangeAt: rec.lastChangeAt,
    };
};
/** Жёсткий дедлайн поверх deps: даже проигнорированный AbortSignal не повесит голос. */
async function bounded(p, ms) {
    let timer;
    try {
        return await Promise.race([
            p,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('live deadline')), Math.max(1, ms));
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
const executedText = (action) => (action === 'turn_on' ? LIVE_TEXT.turnedOn : LIVE_TEXT.turnedOff);
const noopText = (action) => (action === 'turn_on' ? LIVE_TEXT.alreadyOn : LIVE_TEXT.alreadyOff);
const unconfirmedText = (action) => action === 'turn_on' ? LIVE_TEXT.unconfirmedOn : LIVE_TEXT.unconfirmedOff;
/** Фиксированный no-op текст (уже в нужном состоянии) — для service live-ветки. */
export function liveNoopText(action) {
    return noopText(action);
}
/** Фиксированный ответ на отрицание без мутации — для service live-ветки. */
export function liveNegatedText(action) {
    return action === 'turn_on' ? LIVE_TEXT.negatedOn : LIVE_TEXT.negatedOff;
}
export class AlfredLiveExecutor {
    deps;
    /** Только подтверждённые readback'ом состояния (at — момент чтения). */
    confirmed = new Map();
    inflight = new Map();
    /**
     * deviceId → {until, action}: неподтверждённая мутация. Повтор ТОГО ЖЕ
     * действия в пределах until запрещён (не двоим POST при неизвестном
     * исходе); противоположное действие — новое намерение, не дубль, оно
     * проходит (иначе лампа застревала бы после «Лампа не отвечает»).
     */
    unconfirmedUntil = new Map();
    /** stationDevice → последняя разрешённая цель (контекст для «выключи» без объекта). */
    lastTargets = new Map();
    constructor(deps = {}) {
        this.deps = deps;
    }
    cfg() {
        return { ...configFromEnv(), ...this.deps.cfg };
    }
    now() {
        return (this.deps.now ?? (() => Date.now()))();
    }
    /**
     * Live для станции: режим live И отдельный гейт live-исполнения в снимке
     * настроек. Вне этого live не существует — станция работает как dry_run.
     * Снимок передаёт ход (неизменяемая ревизия); без него читается текущий.
     * deps.cfg.stations — только тестовая подмена, прод его не задаёт.
     */
    stationAllowed(stationDevice, snap) {
        if (this.deps.cfg?.stations)
            return this.cfg().stations.includes(stationDevice);
        const s = snap ?? this.snapOf(stationDevice);
        return !!s && s.alfredMode === 'live' && s.liveEnabled;
    }
    /** Allowlist устройства: ровно подтверждённые deviceId этой станции, группы отсекаются. */
    deviceAllowed(deviceId, stationDevice) {
        if (!deviceId || deviceId.startsWith('group:'))
            return false;
        if (this.deps.cfg?.devices)
            return this.cfg().devices.includes(deviceId);
        if (!stationDevice)
            return false;
        const s = this.snapOf(stationDevice);
        return !!s && s.liveDevices.includes(deviceId);
    }
    snapOf(stationDevice) {
        const row = (this.deps.stationLookup ?? defaultStationLookup)(stationDevice);
        return row ? getStationConfig(row) : null;
    }
    /**
     * Запомнить последнюю цель станции. Только allowlist (станция+устройство) —
     * вне live-рамок контекст не хранится и не применяется.
     */
    setLastTarget(stationDevice, deviceId, action, label) {
        if (!this.stationAllowed(stationDevice) || !this.deviceAllowed(deviceId, stationDevice))
            return;
        this.lastTargets.set(stationDevice, { deviceId, action, at: this.now(), label });
    }
    /** Свежая последняя цель станции или null (просроченная удаляется). */
    getLastTarget(stationDevice) {
        const t = this.lastTargets.get(stationDevice);
        if (!t)
            return null;
        if (this.now() - t.at > this.cfg().lastTargetTtlMs) {
            this.lastTargets.delete(stationDevice);
            return null;
        }
        return t;
    }
    /** Сброс контекста: смена комнаты, неоднозначность, протухшее состояние. */
    clearLastTarget(stationDevice) {
        this.lastTargets.delete(stationDevice);
    }
    /**
     * Подтверждённое свежее состояние (StateProvider-совместимо): только
     * readback-подтверждённое и в пределах TTL, иначе null (unknown — не выдумываем).
     */
    get(deviceId) {
        const st = this.confirmed.get(deviceId);
        if (!st)
            return null;
        if (this.now() - st.at > this.cfg().stateTtlMs)
            return null;
        return st;
    }
    /**
     * Выполнить turn_on/turn_off над allowlisted устройством.
     * Повторную мутацию не шлём: даблклик схлопывается single-flight + кэшем,
     * неподтверждённая мутация — pendingTtlMs; после POST всегда readback,
     * при неизвестности — честный текст без выдуманного подтверждения.
     */
    async execute(input) {
        const t0 = this.now();
        const { deviceId, action } = input;
        // A migrated device has exactly one owner. Never consult cloud/local caches or fall back.
        const mapping = haEnabled() ? homeMapping(deviceId) : undefined;
        if (mapping?.active_provider === 'ha') {
            const r = await (this.deps.home ?? getHaHomeProvider()).call(mapping.entity_id, action, {}, input.operation_id ?? operationId());
            if (r.outcome === 'executed' || r.outcome === 'no_op')
                this.confirmed.set(deviceId, { on: action === 'turn_on', at: this.now() });
            else
                this.confirmed.delete(deviceId);
            const text = r.outcome === 'executed' ? executedText(action) : r.outcome === 'no_op' ? noopText(action) : r.outcome === 'unconfirmed' ? unconfirmedText(action) : LIVE_TEXT.unavailable;
            const answer = { outcome: r.outcome, text, deviceId, action, ms: this.now() - t0, via: 'ha' };
            this.writeAudit(answer);
            return answer;
        }
        const done = (outcome, text, diag) => {
            const r = {
                outcome,
                text,
                deviceId,
                action,
                ms: this.now() - t0,
                readbackAttempts: diag?.readbackAttempts,
                lastChangeAt: diag?.lastChangeAt,
                via: diag?.via,
                localReason: diag?.localReason,
            };
            this.writeAudit(r);
            return r;
        };
        // Даблклик/повтор во время выполнения: ждём первую мутацию, второй POST не шлём.
        const running = this.inflight.get(deviceId);
        if (running)
            await running.catch(() => { });
        // Подтверждённое свежее состояние совпадает → no-op без POST.
        const st = this.get(deviceId);
        if (st && st.on === (action === 'turn_on')) {
            return done('no_op', noopText(action));
        }
        // Неподтверждённая мутация ещё «висит» → честный текст, повтор того же
        // действия не шлём. Противоположное действие — не дубль: проходит.
        const pending = this.unconfirmedUntil.get(deviceId);
        if (pending && pending.until > this.now() && pending.action === action) {
            return done('unconfirmed', unconfirmedText(action));
        }
        const task = this.run(deviceId, action);
        this.inflight.set(deviceId, task);
        try {
            const r = await task;
            return done(r.outcome, r.text, r);
        }
        finally {
            this.inflight.delete(deviceId);
        }
    }
    async run(deviceId, action) {
        const t0 = this.now();
        const desired = action === 'turn_on';
        const cfg = this.cfg();
        let localReason;
        const base = { deviceId, action, ms: 0, via: 'cloud' };
        // Локальный провайдер (opt-in, alfred/live-local.ts): zigbee-устройства из
        // allowlist при настроенном ALFRED_LIVE_LOCAL_SERIAL. Ровно одна попытка;
        // fallback → один облачный заход ниже, второго локального POST не бывает.
        // Без env handles() false — ветка не существует, облако по умолчанию.
        const local = this.deps.local ?? getLiveLocalProvider();
        if ((!haEnabled() || !homeMapping(deviceId) || homeMapping(deviceId)?.active_provider === 'local') && local.handles(deviceId)) {
            let lr;
            try {
                lr = await bounded(local.execute(deviceId, action), cfg.localBudgetMs + 500);
            }
            catch {
                lr = { kind: 'fallback', reason: 'local_deadline', ms: 0 };
            }
            if (lr.kind === 'executed') {
                // completed=SUCCESS в maind.log — подтверждение исполнения самой
                // командой; кэш состояния честный (не выдуман readback'ом).
                this.confirmed.set(deviceId, { on: desired, at: this.now() });
                this.unconfirmedUntil.delete(deviceId);
                return { ...base, outcome: 'executed', text: executedText(action), ms: this.now() - t0, via: 'local' };
            }
            if (lr.kind === 'unconfirmed') {
                // Директива дошла до maind, SUCCESS не дождались: облаком не дублируем.
                this.confirmed.delete(deviceId);
                this.markUnconfirmed(deviceId, action);
                return { ...base, outcome: 'unconfirmed', text: unconfirmedText(action), ms: this.now() - t0, via: 'local' };
            }
            localReason = lr.reason;
        }
        // POST. Ошибка/таймаут = «не знаем, дошла ли» — НЕ повторяем и не выдумываем.
        let actionRes;
        try {
            actionRes = await bounded((this.deps.action ?? defaultAction)(deviceId, desired ? 'on' : 'off', cfg.actionTimeoutMs), cfg.actionTimeoutMs + 250);
        }
        catch {
            this.markUnconfirmed(deviceId, action);
            return { ...base, outcome: 'unconfirmed', text: unconfirmedText(action), ms: this.now() - t0, localReason };
        }
        // Readback обязателен: accepted провайдера — не доказательство состояния.
        // Хаб Яндекса часто опаздывает (POST 200 + DEVICE_UNREACHABLE, а GET ещё
        // 2–10 с показывает старое состояние) — поэтому серия коротких попыток с
        // backoff в общем потолке бюджета. Повторного POST нет НИКОГДА.
        const rb = await this.readbackLoop(deviceId, desired, t0, cfg);
        if (rb.confirmed) {
            this.confirmed.set(deviceId, { on: desired, at: rb.at });
            this.unconfirmedUntil.delete(deviceId);
            return { ...base, outcome: 'executed', text: executedText(action), ms: this.now() - t0, readbackAttempts: rb.attempts, lastChangeAt: rb.lastChangeAt, localReason };
        }
        // Состояние не подтверждено: offline устройства — отдельный честный текст
        // («не отвечает»), это НЕ то же самое, что «принята, но не подтверждена».
        this.confirmed.delete(deviceId); // старому кэшу больше не верим
        this.markUnconfirmed(deviceId, action);
        if (rb.offline || actionRes.unreachable) {
            return { ...base, outcome: 'unavailable', text: LIVE_TEXT.unavailable, ms: this.now() - t0, readbackAttempts: rb.attempts, lastChangeAt: rb.lastChangeAt, localReason };
        }
        return { ...base, outcome: 'unconfirmed', text: unconfirmedText(action), ms: this.now() - t0, readbackAttempts: rb.attempts, lastChangeAt: rb.lastChangeAt, localReason };
    }
    /**
     * Серия readback-попыток в общем потолке readbackBudgetMs. POST здесь не
     * отправляется никогда — только перечитывание состояния.
     *
     * Правила (без выдумок, unknown остаётся unknown):
     *  - on === desired → подтверждено (даже если lastChangeAt старый: конечное
     *    состояние достигнуто; метка лишь диагностика);
     *  - on !== desired и lastChangeAt >= начала команды — устройство УЖЕ
     *    изменилось после команды, но не в целевое: ждать дальше бессмысленно;
     *  - on !== desired и метки нет/она старше команды — хаб ещё показывает
     *    старое состояние: короткий backoff и следующая попытка;
     *  - offline — немедленный стоп (устройство не отвечает), попытки не жгутся;
     *  - таймаут попытки — «не знаем», а не «не получилось»: следующая попытка.
     */
    async readbackLoop(deviceId, desired, startedAt, cfg) {
        const deadline = this.now() + Math.max(1, cfg.readbackBudgetMs);
        const maxAttempts = Math.max(1, cfg.readbackAttempts);
        let attempts = 0;
        let last = null;
        for (;;) {
            if (attempts >= maxAttempts)
                break;
            if (attempts > 0) {
                const pause = Math.min(Math.max(1, cfg.readbackBackoffMs), deadline - this.now());
                if (pause <= 0)
                    break; // бюджет исчерпан — честный unknown
                await new Promise((r) => setTimeout(r, pause));
            }
            if (deadline - this.now() <= 0)
                break;
            attempts++;
            const perAttempt = Math.max(1, Math.min(cfg.readbackTimeoutMs, deadline - this.now()));
            try {
                last = await bounded((this.deps.readback ?? defaultReadback)(deviceId, perAttempt), perAttempt + 150);
            }
            catch {
                last = { on: null, offline: false, at: this.now(), lastChangeAt: null };
            }
            if (last.offline) {
                return { confirmed: false, offline: true, at: last.at, attempts, lastChangeAt: last.lastChangeAt ?? null };
            }
            if (last.on === desired) {
                return { confirmed: true, offline: false, at: last.at, attempts, lastChangeAt: last.lastChangeAt ?? null };
            }
            // Устройство уже изменилось после команды, но не в целевое — стоп.
            if (last.lastChangeAt != null && last.lastChangeAt >= startedAt) {
                return { confirmed: false, offline: false, at: last.at, attempts, lastChangeAt: last.lastChangeAt };
            }
        }
        return {
            confirmed: false,
            offline: false,
            at: last?.at ?? this.now(),
            attempts,
            lastChangeAt: last?.lastChangeAt ?? null,
        };
    }
    markUnconfirmed(deviceId, action) {
        this.unconfirmedUntil.set(deviceId, { until: this.now() + this.cfg().pendingTtlMs, action });
    }
    /**
     * Одна короткая попытка прочитать состояние перед командой по сохранённой
     * цели станции (чтение через облако ~5.2 с, поэтому ровно одна попытка с
     * потолком min(readbackTimeoutMs, readbackBudgetMs); POST здесь не
     * отправляется никогда). Успешное чтение → подтверждённый кэш: execute
     * сам решит no-op/POST. Нечитаемо / offline / таймаут → null: кэш и
     * pending не трогаем, ничего не выдумываем — execute честно отправит POST
     * известной allowlisted лампе и ответит по исходу своего readback.
     */
    async probe(deviceId) {
        const mapping = haEnabled() ? homeMapping(deviceId) : undefined;
        if (mapping?.active_provider === 'ha') {
            const state = await (this.deps.home ?? getHaHomeProvider()).readState(mapping.entity_id);
            if (!state || !['on', 'off'].includes(state.state))
                return null;
            const st = { on: state.state === 'on', at: this.now() };
            this.confirmed.set(deviceId, st);
            return st;
        }
        const cfg = this.cfg();
        const perAttempt = Math.max(1, Math.min(cfg.readbackTimeoutMs, cfg.readbackBudgetMs));
        try {
            const r = await bounded((this.deps.readback ?? defaultReadback)(deviceId, perAttempt), perAttempt + 150);
            if (r.offline || r.on === null)
                return null;
            const st = { on: r.on, at: this.now() };
            this.confirmed.set(deviceId, st);
            return st;
        }
        catch {
            return null;
        }
    }
    /** Краткий audit: исход, действие, длительность. Сырой deviceId и текст команды не пишем. */
    writeAudit(r) {
        try {
            const fn = this.deps.auditFn ?? ((event, meta) => audit(event, meta));
            const dev = createHash('sha256').update(r.deviceId).digest('hex').slice(0, 12);
            fn('alfred.live', {
                dev,
                action: r.action,
                outcome: r.outcome,
                via: r.via,
                localReason: r.localReason,
                ms: Math.round(r.ms),
                rbAttempts: r.readbackAttempts,
                lastChangeAt: r.lastChangeAt ?? undefined,
            });
        }
        catch {
            /* audit не должен ломать голосовой путь */
        }
    }
}
let shared = null;
/** Ленивый синглтон для service.ts (прод-конфиг из env). */
export function getLiveExecutor() {
    if (!shared)
        shared = new AlfredLiveExecutor();
    return shared;
}
/** Тестовый хук: подменить executor (null — сброс к ленивому прод-конфигу). */
export function _setLiveExecutorForTests(e) {
    shared = e;
}
