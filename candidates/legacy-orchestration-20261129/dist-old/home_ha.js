import fs from 'node:fs';
import { config } from '../config.js';
import { guardHome, parseHomeAllow } from './guard.js';
import { consumeCatalogLightGrant, unsafeLightState } from './dispatch.js';
import { HomeOperations } from './ops.js';
/** Путь, который home.query имеет право читать по REST (restGet): только состояния.
 *  Комнат и устройств в REST API HA нет (404) — они читаются по сокету, HA_READ_COMMANDS. */
export const HA_READ_PATHS = new Set(['/api/states']);
/** Команды каталога, которые home.query имеет право читать по сокету (readCatalog):
 *  только list. Подписки на события и вызовы сервисов сюда не входят. */
export const HA_READ_COMMANDS = ['config/area_registry/list', 'config/device_registry/list', 'config/entity_registry/list'];
/** One persistent authenticated socket. Reads may retry; mutations NEVER replay. */
export class HaHomeProvider {
    options;
    operations;
    socket;
    connecting;
    ready = false;
    closed = false;
    seq = 0;
    backoff = 0;
    retry;
    pending = new Map();
    listeners = new Set();
    uncertain = new Map();
    constructor(options) {
        this.options = options;
        this.operations = new HomeOperations({ dir: options.opsDir, log: options.log });
    }
    capabilities() { return { provider: 'ha', entities: [...this.options.allow.entities], services: [...this.options.allow.services] }; }
    token() {
        const token = fs.readFileSync(this.options.tokenFile, 'utf8').trim();
        if (!token)
            throw new Error('ha_token_missing');
        return token;
    }
    endpoint(path) {
        const u = new URL(this.options.url);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
            throw new Error('ha_url_invalid');
        u.pathname = path;
        return u.toString();
    }
    request(message) {
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('ha_deadline')); }, this.options.budgetMs);
            this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: () => { clearTimeout(timer); reject(new Error('ha_disconnected')); } });
            try {
                this.socket.send(JSON.stringify({ ...message, id }));
            }
            catch {
                this.pending.get(id)?.reject();
                this.pending.delete(id);
            }
        });
    }
    connect() {
        if (this.closed)
            return Promise.reject(new Error('ha_closed'));
        if (this.ready)
            return Promise.resolve();
        if (this.connecting)
            return this.connecting;
        this.connecting = new Promise((resolve, reject) => {
            let settled = false;
            let ws;
            const timer = setTimeout(() => { fail(); ws?.close(); }, this.options.budgetMs);
            const fail = () => { clearTimeout(timer); if (!settled) {
                settled = true;
                reject(new Error('ha_connect_failed'));
            } };
            try {
                const token = this.token();
                ws = (this.options.socket ?? (url => new WebSocket(url)))(this.endpoint('/api/websocket').replace(/^http/, 'ws'));
                this.socket = ws;
                ws.addEventListener('message', event => {
                    if (ws !== this.socket)
                        return;
                    let m;
                    try {
                        m = JSON.parse(String(event.data));
                    }
                    catch {
                        return;
                    }
                    if (m.type === 'auth_required') {
                        ws.send(JSON.stringify({ type: 'auth', access_token: token }));
                        return;
                    }
                    if (m.type === 'auth_invalid') {
                        fail();
                        ws.close();
                        return;
                    }
                    if (m.type === 'auth_ok') {
                        // HA has no server entity filter; only listeners for in-flight exact targets below.
                        void this.request({ type: 'subscribe_events', event_type: 'state_changed' }).then(() => {
                            if (settled || ws !== this.socket)
                                return;
                            this.ready = true;
                            this.backoff = 0;
                            settled = true;
                            clearTimeout(timer);
                            resolve();
                        }, () => { fail(); ws.close(); });
                        return;
                    }
                    if (m.type === 'result') {
                        const p = this.pending.get(m.id);
                        this.pending.delete(m.id);
                        if (m.success)
                            p?.resolve(m.result);
                        else
                            p?.reject();
                    }
                    if (m.type === 'event' && m.event?.event_type === 'state_changed') {
                        const d = m.event.data;
                        if (typeof d?.entity_id === 'string' && d.new_state?.entity_id === d.entity_id) {
                            for (const listener of this.listeners)
                                listener(d.new_state);
                        }
                    }
                });
                const disconnected = () => {
                    if (ws !== this.socket)
                        return;
                    this.ready = false;
                    this.socket = undefined;
                    fail();
                    for (const p of this.pending.values())
                        p.reject();
                    this.pending.clear();
                    this.scheduleReconnect();
                };
                ws.addEventListener('close', disconnected);
                ws.addEventListener('error', () => { disconnected(); ws.close(); });
            }
            catch {
                fail();
            }
        }).finally(() => { this.connecting = undefined; });
        return this.connecting;
    }
    scheduleReconnect() {
        if (this.closed || this.retry)
            return;
        this.retry = setTimeout(() => {
            this.retry = undefined;
            void this.connect().catch(() => this.scheduleReconnect());
        }, Math.min(30000, (this.options.reconnectMs ?? 500) * 2 ** Math.min(this.backoff++, 6)));
        this.retry.unref();
    }
    async discover() {
        const r = await (this.options.fetch ?? fetch)(this.endpoint('/api/states'), { headers: { Authorization: `Bearer ${this.token()}` }, signal: AbortSignal.timeout(this.options.budgetMs) });
        if (!r.ok)
            throw new Error('ha_discovery_failed');
        return await r.json();
    }
    async readState(entityId) {
        if (!this.options.allow.entities.includes(entityId))
            return null;
        try {
            await this.connect();
            const states = await this.request({ type: 'get_states' });
            return states.find(s => s.entity_id === entityId) ?? null;
        }
        catch {
            if (this.ready)
                return null;
            // Only read-only REST fallback, never a service POST.
            try {
                const r = await (this.options.fetch ?? fetch)(this.endpoint(`/api/states/${encodeURIComponent(entityId)}`), { headers: { Authorization: `Bearer ${this.token()}` }, signal: AbortSignal.timeout(this.options.budgetMs) });
                if (!r.ok)
                    return null;
                const state = await r.json();
                return state.entity_id === entityId ? state : null;
            }
            catch {
                return null;
            }
        }
    }
    /** Read-only REST GET (home.query): только /api/states, только GET, коды ошибок ha_*. */
    async restGet(path, budgetMs) {
        if (!HA_READ_PATHS.has(path))
            throw new Error('ha_path_forbidden');
        let token;
        try {
            token = this.token();
        }
        catch {
            throw new Error('ha_token_missing');
        }
        let r;
        try {
            r = await (this.options.fetch ?? fetch)(this.endpoint(path), { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(Math.max(1, budgetMs ?? this.options.budgetMs)) });
        }
        catch (e) {
            throw new Error(e?.name === 'TimeoutError' ? 'ha_timeout' : 'ha_connect_failed');
        }
        if (r.status === 401 || r.status === 403)
            throw new Error('ha_unauthorized');
        if (!r.ok)
            throw new Error('ha_request_failed');
        return await r.json();
    }
    /** Каталог для home.query: реестры HA по разовому authenticated-сокету — только
     *  auth и команды из HA_READ_COMMANDS; без подписок и вызовов сервисов, соединение
     *  закрывается сразу. Постоянный сокет провайдера не трогает. Коды ошибок ha_*. */
    async readCatalog(budgetMs, lightDetails = false) {
        let token;
        try {
            token = this.token();
        }
        catch {
            throw new Error('ha_token_missing');
        }
        const commands = HA_READ_COMMANDS;
        return new Promise((resolve, reject) => {
            let ws;
            let done = false;
            let timer;
            const finish = (code, value) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                try {
                    ws?.close();
                }
                catch { /* already closed */ }
                if (code)
                    reject(new Error(code));
                else
                    resolve(value);
            };
            const send = (message) => {
                try {
                    ws.send(JSON.stringify(message));
                }
                catch {
                    finish('ha_connect_failed');
                }
            };
            timer = setTimeout(() => finish('ha_timeout'), Math.max(1, budgetMs ?? this.options.budgetMs));
            try {
                ws = (this.options.socket ?? (url => new WebSocket(url)))(this.endpoint('/api/websocket').replace(/^http/, 'ws'));
            }
            catch {
                finish('ha_connect_failed');
                return;
            }
            const results = [];
            const detailId = commands.length + 1;
            let lightIds;
            ws.addEventListener('message', event => {
                let m;
                try {
                    m = JSON.parse(String(event.data));
                }
                catch {
                    return;
                }
                if (m.type === 'auth_required')
                    send({ type: 'auth', access_token: token });
                else if (m.type === 'auth_invalid')
                    finish('ha_unauthorized');
                else if (m.type === 'auth_ok')
                    commands.forEach((type, id) => send({ id: id + 1, type }));
                else if (m.type === 'result') {
                    if (m.id === detailId && lightIds) {
                        if (m.success !== true || !m.result || typeof m.result !== 'object' || Array.isArray(m.result) ||
                            lightIds.some(id => !Object.hasOwn(m.result, id) || (m.result[id] !== null && m.result[id]?.entity_id !== id))) {
                            return finish('ha_request_failed');
                        }
                        // An entity missing in the second read is not a target (rename/removal).
                        const detailed = new Set(lightIds);
                        const others = results[2].filter(e => e && !detailed.has(e.entity_id));
                        const details = lightIds.flatMap(id => m.result[id] === null ? [] : [m.result[id]]);
                        // Keep sibling entries, including non-light actuators, for channel disambiguation.
                        return finish(null, { areas: results[0], devices: results[1], entities: [...details, ...others] });
                    }
                    const i = Number(m.id) - 1;
                    if (!(i >= 0 && i < commands.length))
                        return; // чужой id: ответа не ждём
                    if (m.success !== true || !Array.isArray(m.result))
                        return finish('ha_request_failed');
                    results[i] = m.result;
                    if (!commands.every((_, index) => Array.isArray(results[index])) || lightIds)
                        return;
                    if (lightDetails) {
                        lightIds = [...new Set(results[2]
                                .filter(e => e && /^light\.[a-z0-9_]+$/.test(e.entity_id) && !e.disabled_by && !e.entity_category)
                                .map(e => e.entity_id))];
                        // HA's list is partial; aliases/classes are on the extended entries.
                        if (lightIds.length)
                            return send({ id: detailId, type: 'config/entity_registry/get_entries', entity_ids: lightIds });
                    }
                    finish(null, { areas: results[0], devices: results[1], entities: results[2] });
                }
            });
            ws.addEventListener('error', () => finish('ha_connect_failed'));
            ws.addEventListener('close', () => finish('ha_connect_failed'));
        });
    }
    call(entityId, service, data, opId, budgetMs = this.options.budgetMs, grant) {
        const budget = Math.max(1, Math.min(budgetMs, this.options.budgetMs));
        const deadline = Date.now() + budget;
        const scoped = !!this.options.catalogLights && /^light\.[a-z0-9_]+$/.test(entityId) &&
            consumeCatalogLightGrant(grant, entityId, service, opId);
        // The exact catalog capability substitutes only the entity list, never
        // the domain/service/data checks. Ordinary call() remains static.
        const allow = scoped ? { ...this.options.allow, entities: [entityId] } : this.options.allow;
        return this.operations.run(entityId, service, data, opId, async () => {
            const t0 = Date.now();
            let sent = false;
            const result = (outcome, reason, state) => ({ outcome, reason, operation_id: opId, ms: Date.now() - t0, state });
            const denied = guardHome(allow, entityId, service, data);
            if (denied)
                return result('rejected', denied);
            const pending = this.uncertain.get(entityId);
            if (pending?.service === service && pending.until > t0)
                return result('unconfirmed', 'previous_operation_unconfirmed');
            let listener;
            let timer;
            try {
                // Total budget includes connection, baseline and confirmation. On expiry no later send.
                if (t0 >= deadline)
                    return result('unavailable', 'budget_before_send');
                const work = async () => {
                    await this.connect();
                    const states = await this.request({ type: 'get_states' });
                    const old = states.find(s => s.entity_id === entityId);
                    if (!old || !['on', 'off'].includes(old.state))
                        return result('unavailable', 'entity_unavailable');
                    if (scoped && unsafeLightState(old.attributes))
                        return result('rejected', 'unsafe_light_state');
                    const desired = service === 'turn_on' ? 'on' : 'off';
                    if (Date.now() >= deadline)
                        return result('unavailable', 'budget_before_send');
                    if (old.state === desired)
                        return result('no_op', 'already_desired', old);
                    const sentAt = Date.now();
                    const confirmation = new Promise(resolve => {
                        listener = state => {
                            const updated = Date.parse(state.last_updated);
                            if (state.entity_id === entityId && state.state === desired && updated >= sentAt && updated > Date.parse(old.last_updated))
                                resolve(state);
                        };
                        this.listeners.add(listener);
                    });
                    sent = true; // even a throwing send can have an uncertain outcome
                    void this.request({ type: 'call_service', domain: entityId.split('.')[0], service, target: { entity_id: entityId }, service_data: {} }).catch(() => { });
                    const state = await confirmation;
                    return result('executed', 'fresh_state_changed', state);
                };
                const outcome = await Promise.race([work(), new Promise(resolve => {
                        timer = setTimeout(() => resolve(result(sent ? 'unconfirmed' : 'unavailable', sent ? 'confirmation_timeout' : 'connection_timeout')), Math.max(1, deadline - Date.now()));
                    })]);
                if (outcome.outcome === 'unconfirmed')
                    this.uncertain.set(entityId, { service, until: Date.now() + 15000 });
                else
                    this.uncertain.delete(entityId);
                return outcome;
            }
            catch {
                if (sent)
                    this.uncertain.set(entityId, { service, until: Date.now() + 15000 });
                return result(sent ? 'unconfirmed' : 'unavailable', sent ? 'transport_after_send' : 'transport_unavailable');
            }
            finally {
                if (timer)
                    clearTimeout(timer);
                if (listener)
                    this.listeners.delete(listener);
            }
        });
    }
    close() {
        this.closed = true;
        if (this.retry)
            clearTimeout(this.retry);
        this.socket?.close();
        this.operations.close();
    }
}
let shared;
export function getHaHomeProvider() {
    return shared ??= new HaHomeProvider({ url: config.homeHaUrl, tokenFile: config.homeHaTokenFile, budgetMs: config.homeHaBudgetMs, allow: parseHomeAllow(config.homeHaAllow), opsDir: config.homeOpsDir, catalogLights: config.homeHaCatalogLights });
}
