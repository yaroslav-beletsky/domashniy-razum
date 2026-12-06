import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

// home.query — чтение конфигурации дома «на лету» из Home Assistant:
//  - состояния — REST GET /api/states через общий HA-клиент, всегда свежие;
//    каталог комнат/устройств — read-only реестры по разовому authenticated-сокету
//    (в REST API HA их нет), кэш каталога 15 с;
//  - фильтры area/name/domain, неоднозначность → candidates + ambiguous,
//    пусто → empty (не ошибка), allowlist доменов чтения;
//  - модель получает сокращённую нагрузку (без attributes);
//  - никаких мутаций: исполнитель/guardHome не участвуют, по проводу только GET,
//    по сокету — только auth и …/list.
// Конфиг — до импортов dist (config.ts читает env на загрузке): HA и OpenClaw
// поднимаются на 127.0.0.1 раньше импорта.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-query-'));
const tokenFile = path.join(dir, 'ha.token');
fs.writeFileSync(tokenFile, 'test-ha-token\n', { mode: 0o600 });
const bindings = path.join(dir, 'bindings.json');
fs.writeFileSync(
  bindings,
  JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'dev-kitchen' },
    { type: 'light', phrase: 'мох', deviceId: 'dev-corridor' },
  ]),
);
const EMPTY_TOKEN = path.join(dir, 'empty.token');
fs.writeFileSync(EMPTY_TOKEN, '');

// ---------- fixture «Home Assistant» (одна и та же для in-memory HA и HTTP+WS) ----------
const AREAS = [
  { area_id: 'spalnya', name: 'Спальня', aliases: ['bedroom'] },
  { area_id: 'spalnya_detskaya', name: 'Спальня детская' },
  { area_id: 'detskaya', name: 'Детская' },
  { area_id: 'kukhnya', name: 'Кухня' },
  { area_id: 'gostinaya', name: 'Гостиная' },
];
// Реестр устройств — как отдаёт HA по сокету: без списка сущностей.
const DEVICES = [
  { id: 'dev_climate_bed', name: 'Датчики спальни', name_by_user: null, area_id: 'spalnya' },
  { id: 'dev_lustra_bed', name: 'Люстра спальни', area_id: 'spalnya' },
  { id: 'dev_sensor_kids', name: 'Датчик Aqara', area_id: 'detskaya' },
  { id: 'dev_lamp_1', name: 'Лампа', area_id: 'kukhnya' },
  { id: 'dev_lamp_2', name: 'Лампа', area_id: 'gostinaya' },
  { id: 'dev_locked', name: 'Замок спальни', area_id: 'spalnya' },
  { id: 'dev_disabled', name: 'Старое', area_id: 'spalnya', disabled_by: 'user' },
];
// Реестр сущностей: устройство и комната каждой сущности; entity_category — служебные.
// У датчика движения комната сущности (Гостиная) важнее комнаты его устройства (Спальня) — как в HA.
const ENTITIES = [
  { entity_id: 'sensor.temp_bed', device_id: 'dev_climate_bed', area_id: null },
  { entity_id: 'sensor.hum_bed', device_id: 'dev_climate_bed' },
  { entity_id: 'climate.bed', device_id: 'dev_climate_bed' },
  { entity_id: 'light.lustra_bed', device_id: 'dev_lustra_bed' },
  { entity_id: 'sensor.lustra_bed_linkquality', device_id: 'dev_lustra_bed', entity_category: 'diagnostic' },
  { entity_id: 'binary_sensor.motion_bed', device_id: 'dev_lustra_bed', area_id: 'gostinaya' },
  { entity_id: 'sensor.aqara_t', device_id: 'dev_sensor_kids' },
  { entity_id: 'sensor.aqara_h', device_id: 'dev_sensor_kids' },
  { entity_id: 'light.lamp_1', device_id: 'dev_lamp_1' },
  { entity_id: 'light.lamp_2', device_id: 'dev_lamp_2' },
  { entity_id: 'lock.door', device_id: 'dev_locked' },
  { entity_id: 'light.old', device_id: 'dev_disabled', disabled_by: 'user' },
];
const st = (entity_id, state, attributes = {}) => ({ entity_id, state, attributes, last_updated: '2026-11-28T12:00:00+03:00' });
const baseStates = () => [
  st('sensor.temp_bed', '21.4', { friendly_name: 'Температура спальни', unit_of_measurement: '°C', device_class: 'temperature', battery: 87, firmware: '1.0.4', linkquality: 120 }),
  st('sensor.hum_bed', '44', { friendly_name: 'Влажность спальни', unit_of_measurement: '%', device_class: 'humidity' }),
  st('climate.bed', 'heat', { friendly_name: 'Термостат спальни', current_temperature: 20.5, current_humidity: 43, target_temp_step: 0.5, preset_mode: 'home' }),
  st('light.lustra_bed', 'on', { friendly_name: 'Люстра спальни', brightness: 200, rgb_color: [255, 255, 255] }),
  st('sensor.lustra_bed_linkquality', '120', { friendly_name: 'Люстра спальни Linkquality', unit_of_measurement: 'lqi' }),
  st('binary_sensor.motion_bed', 'off', { friendly_name: 'Датчик движения', device_class: 'motion' }),
  st('sensor.aqara_t', '22.7', { friendly_name: '0x844e00fffe1a2b3cTemperature', unit_of_measurement: '°C', device_class: 'temperature' }),
  st('sensor.aqara_h', '41', { friendly_name: '0x844e00fffe1a2b3cHumidity', unit_of_measurement: '%', device_class: 'humidity' }),
  st('light.lamp_1', 'off', { friendly_name: 'Лампа' }),
  st('light.lamp_2', 'on', { friendly_name: 'Лампа' }),
  st('sensor.co2_bed', '620', { friendly_name: 'CO2 спальни', unit_of_measurement: 'ppm' }),
  // Вне allowlist чтения — даже с «спальня» в имени не должны попасть в ответ.
  st('lock.door', 'locked', { friendly_name: 'Замок спальни' }),
  st('media_player.tv', 'playing', { friendly_name: 'ТВ спальни' }),
  st('alarm_control_panel.home', 'armed_home', { friendly_name: 'Спальня охрана' }),
  st('script.restart', 'off', { friendly_name: 'Спальня сценарий' }),
  ...[1, 2, 3, 4, 5].map((i) => st(`sensor.k_${i}`, String(i), { friendly_name: `Коридор датчик ${i}` })),
];
const HA = { '/api/states': baseStates() };
const CATALOG = { areas: AREAS, devices: DEVICES, entities: ENTITIES };
const failing = new Set(); // '/api/states' | 'catalog'
let failError = new Error('ha_connect_failed');

// ---------- минимальный RFC6455 ----------
// Прод идёт на node:22 с глобальным WebSocket; локальные тесты — на Node 20, где его нет:
// клиент с тем же интерфейсом (addEventListener/send/close). Серверная часть — на
// «HA» ниже, чтобы журнал провода показывал, что уходит по сокету на самом деле.
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Кадр текста (opcode 0x1) или close (0x8); кадры клиента маскируются, сервера — нет. */
function frame(text, masked, opcode = 0x1) {
  const p = Buffer.from(text);
  const head = Buffer.alloc(10);
  let n = 2;
  head[0] = 0x80 | opcode;
  head[1] = masked ? 0x80 : 0;
  if (p.length < 126) head[1] |= p.length;
  else if (p.length < 65536) { head[1] |= 126; head.writeUInt16BE(p.length, 2); n = 4; }
  else { head[1] |= 127; head.writeBigUInt64BE(BigInt(p.length), 2); n = 10; }
  const mask = masked ? Buffer.from([0x11, 0x22, 0x33, 0x44]) : null;
  if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
  return Buffer.concat([head.subarray(0, n), ...(mask ? [mask] : []), p]);
}
/** Разбор кадров из потока: onText — текст, onClose — close. Длины 7/16/64 бит. */
function readFrames(onText, onClose) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = Boolean(buf[1] & 0x80);
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len + (masked ? 4 : 0)) return;
      const key = masked ? buf.subarray(off, off + 4) : null;
      if (masked) off += 4;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (key) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      buf = buf.subarray(off + len);
      if (opcode === 0x1) onText(payload.toString());
      else if (opcode === 0x8) return onClose();
    }
  };
}
class MiniWebSocket {
  constructor(url) {
    this.listeners = new Map();
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
    req.on('upgrade', (_res, socket, head) => {
      this.socket = socket;
      // Кадры, пришедшие тем же сегментом с ответом 101, Node отдаёт в head, а не через 'data'.
      const onChunk = readFrames((text) => this.emit('message', { data: text }), () => this.emit('close', {}));
      socket.on('data', onChunk);
      if (head.length) onChunk(head);
      socket.on('close', () => this.emit('close', {}));
      socket.on('error', () => this.emit('error', {}));
    });
    req.on('error', () => this.emit('error', {}));
    req.end();
  }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  emit(type, event) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  send(data) { this.socket.write(frame(data, true)); }
  close() { try { this.socket.end(frame('', false, 0x8)); } catch { /* already closed */ } }
}
globalThis.WebSocket ??= MiniWebSocket;

// ---------- HTTP + WebSocket «HA» на 127.0.0.1: журнал провода ----------
const haLog = []; // REST: method, url, auth, body
const wsLog = []; // сокет, клиент → HA: type, id; access_token сводится к token_ok
let haMode = 'ok'; // ok | 401 | 500
const LIST = { 'config/area_registry/list': 'areas', 'config/device_registry/list': 'devices', 'config/entity_registry/list': 'entities' };
const upgraded = new Set();
const haServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    haLog.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
    if (haMode === '401') { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('401: Unauthorized'); return; }
    if (haMode === '500') { res.writeHead(500); res.end(); return; }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (req.headers.authorization !== 'Bearer test-ha-token') { res.writeHead(401); res.end(); return; }
    const data = HA[req.url];
    if (!data) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
});
haServer.on('upgrade', (req, socket, head) => {
  upgraded.add(socket);
  socket.on('close', () => upgraded.delete(socket));
  socket.on('error', () => {});
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (m) => socket.write(frame(JSON.stringify(m), false));
  const onChunk = readFrames((text) => {
    const m = JSON.parse(text);
    wsLog.push({ type: m.type, id: m.id, ...(m.type === 'auth' ? { token_ok: m.access_token === 'test-ha-token' } : {}) });
    if (m.type === 'auth') {
      if (haMode === '401' || m.access_token !== 'test-ha-token') { send({ type: 'auth_invalid' }); socket.end(); }
      else send({ type: 'auth_ok', ha_version: 'test' });
      return;
    }
    const key = haMode === '500' ? undefined : LIST[m.type];
    send({ id: m.id, type: 'result', success: key !== undefined, ...(key ? { result: CATALOG[key] } : { error: { code: 'unknown_command', message: String(m.type) } }) });
  }, () => socket.end());
  socket.on('data', onChunk);
  if (head.length) onChunk(head);
  send({ type: 'auth_required' });
});
await new Promise((r) => haServer.listen(0, '127.0.0.1', r));
const HA_PORT = haServer.address().port;

const OC_PORT = 4297;
process.env.HOME_HA_URL = `http://127.0.0.1:${HA_PORT}`;
process.env.HOME_HA_TOKEN_FILE = tokenFile;
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindings;
process.env.OPENCLAW_ENABLED = '1';
process.env.OPENCLAW_BASE_URL = `http://127.0.0.1:${OC_PORT}`;
process.env.OPENCLAW_GATEWAY_TOKEN = 'openclaw-test-token-not-secret';
process.env.PERSONA_FILE = path.resolve('config/persona.home.yaml');

const { db } = await import('../dist/db.js');
const { hashStationKey } = await import('../dist/auth.js');
const { HomeQuery, parseHomeQueryArgs, HOME_READ_DOMAINS, HOME_QUERY_DOMAINS, HOME_QUERY_MAX_STATES } = await import('../dist/home/query.js');
const { HaHomeProvider, HA_READ_COMMANDS } = await import('../dist/home/ha.js');
const { guardHome } = await import('../dist/home/guard.js');
const { registrySnapshot, executeToolCall, _setToolRegistryExecutorForTests } = await import('../dist/tools/registry.js');
const { runOpenClawTurn } = await import('../dist/loop/brain.js');

// In-memory HA для юнит-тестов HomeQuery (без сети): те же две функции, что в getHomeQuery().
function fakeHa() {
  const calls = [];
  const states = async (budget) => {
    calls.push({ p: '/api/states', budget });
    if (failing.has('/api/states')) throw failError;
    return structuredClone(HA['/api/states']);
  };
  const catalog = async (budget) => {
    calls.push({ p: 'catalog', budget });
    if (failing.has('catalog')) throw failError;
    return structuredClone(CATALOG);
  };
  return { calls, states, catalog };
}
const qOf = (f = fakeHa(), extra = {}) => new HomeQuery({ states: f.states, catalog: f.catalog, ...extra });
const cat = (calls) => calls.filter((c) => c.p === 'catalog').length;
const sts = (calls) => calls.filter((c) => c.p === '/api/states').length;
const names = (r) => JSON.parse(r.text).states?.map((s) => s.name);
const lastAudit = (event) => db.prepare('select meta from audit where event=? order by id desc limit 1').get(event)?.meta ?? '';

// ---------- юнит-тесты HomeQuery ----------

test('areas: комнаты с числом устройств; каталог кэшируется 15 с', async () => {
  failing.clear();
  let now = 1_000_000;
  const f = fakeHa();
  const q = qOf(f, { now: () => now });
  const r = await q.run({ what: 'areas' }, 4000);
  assert.equal(r.outcome, 'ok');
  const p = JSON.parse(r.text);
  assert.deepEqual(p.areas.map((a) => a.name), [...AREAS.map((a) => a.name)].sort((a, b) => a.localeCompare(b, 'ru')));
  assert.equal(p.areas.find((a) => a.name === 'Спальня').devices, 3, 'отключённое устройство не считается');
  assert.equal(cat(f.calls), 1, 'каталог — одна загрузка');
  assert.equal(sts(f.calls), 0, 'для списка комнат состояния не нужны');
  assert.ok(f.calls[0].budget > 0 && f.calls[0].budget <= 1500, 'каталог — укороченный бюджет');
  await q.run({ what: 'areas' }, 4000);
  now += 14_999;
  await q.run({ what: 'devices', area: 'Спальня' }, 4000);
  assert.equal(cat(f.calls), 1, 'внутри TTL каталог не перечитывается');
  now += 1;
  await q.run({ what: 'areas' }, 4000);
  assert.equal(cat(f.calls), 2, 'после 15 с — свежий каталог');
});

test('state: фильтр по комнате и имени — свежие состояния, сокращённая нагрузка без attributes', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const f = fakeHa();
  const q = qOf(f);
  const r = await q.run({ what: 'state', area: 'Спальня', name: 'температура' }, 4000);
  assert.equal(r.outcome, 'ok');
  assert.equal(r.ok, true);
  const p = JSON.parse(r.text);
  assert.deepEqual(p.states.map((s) => s.name), ['Температура спальни']);
  const t = p.states.find((s) => s.name === 'Температура спальни');
  assert.equal(t.state, '21.4');
  assert.equal(t.unit, '°C');
  assert.equal(t.area, 'Спальня');
  assert.equal(t.domain, 'sensor');
  assert.equal(t.battery, 87, 'один важный атрибут: батарея');
  assert.ok(!r.text.includes('Термостат спальни'));
  for (const s of p.states) for (const k of Object.keys(s)) assert.ok(['name', 'area', 'domain', 'state', 'unit', 'battery', 'temperature'].includes(k), `лишнее поле ${k}`);
  for (const leaked of ['attributes', 'firmware', 'linkquality', 'rgb_color', 'current_humidity', 'preset_mode', 'device_id', 'area_id']) assert.ok(!r.text.includes(leaked), leaked);
  assert.match(r.voice, /Температура спальни: 21\.4 градуса по Цельсию/);
  assert.deepEqual(r.summary.entities, ['sensor.temp_bed']);
  assert.equal(r.summary.matches, 1);

  // Падеж и предлог в аргументе: «в спальне» → комната «Спальня».
  const declined = JSON.parse((await q.run({ what: 'state', area: 'в спальне', name: 'температура' }, 4000)).text);
  assert.equal(declined.area, 'Спальня');
  assert.deepEqual(declined.states.map((s) => s.name), ['Температура спальни']);

  // Комната сущности важнее комнаты устройства: датчик на «Люстре спальни» числится в Гостиной.
  const moved = JSON.parse((await q.run({ what: 'state', area: 'Гостиная', domain: 'binary_sensor' }, 4000)).text);
  assert.deepEqual(moved.states, [{ name: 'Датчик движения', area: 'Гостиная', domain: 'binary_sensor', state: 'off' }]);
  assert.equal((await q.run({ what: 'state', area: 'Спальня', domain: 'binary_sensor' }, 4000)).outcome, 'empty');

  // Состояния всегда свежие: изменились в HA → изменились в ответе, каталог не тронут.
  HA['/api/states'] = HA['/api/states'].map((s) => (s.entity_id === 'sensor.temp_bed' ? { ...s, state: '19.9' } : s));
  const catBefore = cat(f.calls);
  const statesBefore = sts(f.calls);
  const r2 = await q.run({ what: 'state', area: 'Спальня', name: 'температура' }, 4000);
  assert.equal(JSON.parse(r2.text).states.find((s) => s.name === 'Температура спальни').state, '19.9');
  assert.equal(sts(f.calls), statesBefore + 1, '/api/states перечитан');
  assert.equal(cat(f.calls), catBefore, 'каталог из кэша');
});

test('state: влажность в спальне; странно названный сенсор — имя как есть и значение', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  const h = await q.run({ what: 'state', area: 'Спальня', name: 'влажность' }, 4000);
  const hp = JSON.parse(h.text);
  assert.deepEqual(hp.states.map((s) => [s.name, s.state, s.unit]), [['Влажность спальни', '44', '%']]);
  assert.match(h.voice, /Влажность спальни: 44%/);
  // Сенсор с техническим именем найден по device_class; в ответе имя ровно как в HA.
  const odd = await q.run({ what: 'state', area: 'Детская', name: 'температура' }, 4000);
  const op = JSON.parse(odd.text);
  assert.equal(op.states.length, 1);
  assert.equal(op.states[0].name, '0x844e00fffe1a2b3cTemperature');
  assert.equal(op.states[0].state, '22.7');
  assert.equal(op.states[0].unit, '°C');
  assert.equal(op.states[0].area, 'Детская');
  // Запасной голосовой ответ согласовывает числительное: 21 градус / 23 градуса / 25 градусов.
  for (const [value, word] of [['21', 'градус'], ['23', 'градуса'], ['25', 'градусов']]) {
    HA['/api/states'] = baseStates().map((s) => (s.entity_id === 'sensor.aqara_t' ? { ...s, state: value } : s));
    assert.match((await qOf().run({ what: 'state', area: 'Детская', name: 'температура' }, 4000)).voice, new RegExp(`: ${value} ${word} по Цельсию$`));
  }
});

test('state: имя попало в несколько устройств → ambiguous + кандидаты (имя + комната)', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  const r = await q.run({ what: 'state', name: 'лампа' }, 4000);
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'ambiguous');
  const p = JSON.parse(r.text);
  assert.equal(p.ambiguous, true);
  assert.equal(p.reason, 'name_matches_several_devices');
  assert.deepEqual(p.candidates, [{ name: 'Лампа', area: 'Кухня' }, { name: 'Лампа', area: 'Гостиная' }]);
  assert.equal('states' in p, false, 'модель не получает значения, пока не уточнит');
  // Запасной вопрос голосом — с кандидатами (имя + комната): его мозг произносит, если модель не ответила текстом.
  assert.equal(r.voice, 'Не поняла, что именно ты имеешь в виду: Лампа (Кухня) или Лампа (Гостиная)?');
  assert.match(p.hint, /назови 2–3 варианта из candidates/);
  assert.equal(r.summary.matches, 2);
  // Та же лампа с комнатой — однозначный ответ.
  const r2 = await q.run({ what: 'state', area: 'Гостиная', name: 'лампа' }, 4000);
  assert.equal(r2.outcome, 'ok');
  assert.deepEqual(JSON.parse(r2.text).states, [{ name: 'Лампа', area: 'Гостиная', domain: 'light', state: 'on' }]);
});

test(`state: больше ${HOME_QUERY_MAX_STATES} совпадений → ambiguous too_many_matches`, async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  const r = await q.run({ what: 'state', domain: 'sensor' }, 4000);
  assert.equal(r.outcome, 'ambiguous');
  const p = JSON.parse(r.text);
  assert.equal(p.reason, 'too_many_matches');
  assert.equal(r.summary.matches, 10);
  assert.equal(p.candidates.length, 8, 'короткий список');
  assert.equal(p.more, 2);
  assert.equal('states' in p, false);
  assert.equal(r.voice, 'Не поняла, что именно ты имеешь в виду: 0x844e00fffe1a2b3cHumidity (Детская), 0x844e00fffe1a2b3cTemperature (Детская) или CO2 спальни (Спальня)?');
  // Сужение доменом + комнатой укладывается в лимит.
  const ok = await q.run({ what: 'state', domain: 'sensor', area: 'Спальня' }, 4000);
  assert.equal(ok.outcome, 'ok');
  assert.deepEqual(names(ok).sort(), ['CO2 спальни', 'Влажность спальни', 'Температура спальни']);
});

test('пусто — не ошибка; неизвестная комната называет известные', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  const none = await q.run({ what: 'state', area: 'Спальня', name: 'давление' }, 4000);
  assert.equal(none.ok, true);
  assert.equal(none.outcome, 'empty');
  assert.equal(JSON.parse(none.text).empty, true);
  assert.equal(none.summary.matches, 0);
  const cover = await q.run({ what: 'state', domain: 'cover' }, 4000);
  assert.equal(cover.outcome, 'empty');
  const unknown = await q.run({ what: 'state', area: 'Чердак' }, 4000);
  assert.equal(unknown.outcome, 'empty');
  assert.equal(unknown.ok, true);
  assert.match(JSON.parse(unknown.text).hint, /известные комнаты: .*Спальня/);
  const dev = await q.run({ what: 'devices', area: 'Чердак' }, 4000);
  assert.equal(dev.outcome, 'empty');
  assert.match(JSON.parse(dev.text).hint, /известные комнаты/);
  // Комната находится и по началу слова («гостин» → Гостиная).
  assert.equal((await q.run({ what: 'state', area: 'гостин', domain: 'light' }, 4000)).outcome, 'ok');
});

test('комната неоднозначна → ambiguous area_matches_several со списком комнат', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  // «спальня д» и начало «спаль» — обе спальни; модель должна уточнить.
  for (const area of ['спальня д', 'спаль']) {
    const r = await q.run({ what: 'state', area, name: 'температура' }, 4000);
    assert.equal(r.outcome, 'ambiguous', area);
    const p = JSON.parse(r.text);
    assert.equal(p.reason, 'area_matches_several');
    assert.deepEqual(p.areas, ['Спальня', 'Спальня детская']);
    assert.equal('states' in p, false);
    assert.equal(r.voice, 'Не поняла, что именно ты имеешь в виду: Спальня или Спальня детская?', 'запасной вопрос — и для неоднозначной комнаты');
  }
  // Падеж и точное имя — однозначно.
  assert.equal((await q.run({ what: 'state', area: 'спальни', name: 'температура' }, 4000)).outcome, 'ok');
  assert.equal((await q.run({ what: 'state', area: 'Спальня', name: 'температура' }, 4000)).outcome, 'ok');
});

test('защищённые сущности и климат не попадают в home.query', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const q = qOf();
  const r = await q.run({ what: 'state', area: 'Спальня' }, 4000);
  assert.equal(r.outcome, 'ok');
  const p = JSON.parse(r.text);
  assert.equal(p.states.length, 4);
  assert.deepEqual(p.states.map((s) => s.domain).sort(), ['light', 'sensor', 'sensor', 'sensor']);
  for (const forbidden of ['lock', 'media_player', 'alarm_control_panel', 'script', 'automation']) {
    assert.ok(!HOME_READ_DOMAINS.includes(forbidden), forbidden);
    assert.ok(!HOME_QUERY_DOMAINS.includes(forbidden), forbidden);
    assert.ok(!r.text.includes(forbidden), forbidden);
  }
  // Домены записи в аргументах не принимаются.
  assert.ok('error' in parseHomeQueryArgs({ what: 'state', domain: 'lock' }));
  assert.ok('error' in parseHomeQueryArgs({ what: 'state', domain: 'script' }));
  // Диагностика (lqi/rssi) без имени в выдачу не попадает, по имени — находится.
  assert.equal(p.states.some((s) => s.name === 'Люстра спальни Linkquality'), false);
  const diag = JSON.parse((await q.run({ what: 'state', area: 'Спальня', name: 'linkquality' }, 4000)).text);
  assert.deepEqual(diag.states, [{ name: 'Люстра спальни Linkquality', area: 'Спальня', domain: 'sensor', state: '120', unit: 'lqi' }]);
});

test('home.query hides metadata and state of protected parents and private entities', async () => {
  const rows = [
    st('switch.vehicle_load', 'on', { friendly_name: '开关' }),
    st('switch.house_load', 'off', { friendly_name: '开关' }),
    st('sensor.vehicle_temp', '28', { friendly_name: '车内温度', device_class: 'temperature' }),
    st('sensor.coordinate', 'unknown', { latitude: 1, longitude: 2 }),
    st('binary_sensor.presence', 'on', { device_class: 'presence' }),
    st('sensor.boiler_battery', '89', { friendly_name: 'Термостат батарейка', device_class: 'battery' }),
  ];
  const q = new HomeQuery({
    requireCatalog: true,
    states: async () => rows,
    catalog: async () => ({ areas: [], devices: [{ id: 'a', name: 'Машина' }, { id: 'b', name: 'Розетка' }, { id: 'c', name: 'Термостат' }], entities: rows.map((r, i) => ({ entity_id: r.entity_id, device_id: i === 0 || i === 2 ? 'a' : i === 5 ? 'c' : 'b' })) }),
  });
  const state = await q.run({ what: 'state', name: '开关' }, 1000);
  assert.deepEqual(state.summary.entities, ['switch.house_load']);
  const telemetry = await q.run({ what: 'state', name: 'батарейка' }, 1000);
  assert.deepEqual(telemetry.summary.entities, ['sensor.boiler_battery']);
  const listed = await q.run({ what: 'devices' }, 1000);
  assert.deepEqual(JSON.parse(listed.text).devices.flatMap(d => d.entities.map(e => e.entity_id)).sort(), ['sensor.boiler_battery', 'switch.house_load']);
  assert.doesNotMatch(listed.text, /Машина|vehicle|coordinate|presence/);
});

test('каталог недоступен: state работает по состояниям, areas/devices честно сообщают ошибку; сбой кэшируется на TTL', async () => {
  let now = 5_000_000;
  const f = fakeHa();
  const q = qOf(f, { now: () => now });
  HA['/api/states'] = baseStates();
  failing.add('catalog');
  const areas = await q.run({ what: 'areas' }, 4000);
  assert.equal(areas.ok, false);
  assert.equal(areas.outcome, 'unavailable');
  assert.equal(areas.summary.reason, 'ha_connect_failed');
  const s = await q.run({ what: 'state', name: 'влажность спальни' }, 4000);
  assert.equal(s.outcome, 'ok', 'потеря каталога не ломает чтение состояний');
  assert.equal(JSON.parse(s.text).states[0].name, 'Влажность спальни');
  assert.equal(JSON.parse(s.text).states[0].area, null);
  const d = await q.run({ what: 'devices', area: 'Спальня' }, 4000);
  assert.equal(d.outcome, 'unavailable');
  failing.clear();
  const catBefore = cat(f.calls);
  assert.equal((await q.run({ what: 'areas' }, 4000)).outcome, 'unavailable', 'сбой помнится до конца TTL');
  assert.equal(cat(f.calls), catBefore);
  now += 15_001;
  assert.equal((await q.run({ what: 'areas' }, 4000)).outcome, 'ok');
});

test('HA недоступен → unavailable честным текстом, без выдуманных значений', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  failing.add('/api/states');
  const q = qOf();
  const r = await q.run({ what: 'state', area: 'Спальня', name: 'температура' }, 4000);
  failing.clear();
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'unavailable');
  const p = JSON.parse(r.text);
  assert.equal(p.ok, false);
  assert.equal(p.outcome, 'unavailable');
  assert.equal(p.reason, 'ha_connect_failed');
  assert.equal('states' in p, false);
  assert.match(p.hint, /не выдумывай/);
  assert.equal(r.voice, 'Умный дом сейчас не отвечает');
});

test('только чтение: состояния — REST, каталог — одна загрузка, всё в бюджете; guardHome не смягчён', async () => {
  failing.clear();
  HA['/api/states'] = baseStates();
  const f = fakeHa();
  const q = qOf(f);
  for (const args of [{ what: 'areas' }, { what: 'devices', area: 'Спальня' }, { what: 'state', area: 'Спальня' }]) await q.run(args, 4000);
  assert.deepEqual([...new Set(f.calls.map((c) => c.p))].sort(), ['/api/states', 'catalog']);
  for (const c of f.calls) assert.ok(Number.isInteger(c.budget) && c.budget > 0 && c.budget <= 4000, `budget ${c.budget}`);
  // guardHome не смягчён: записи по-прежнему только turn_on/turn_off разрешённых сущностей, без data.
  const baseline = { entity_id: 'light.bed', state: 'off', last_updated: '' };
  assert.equal(guardHome('light.bed', 'turn_on', undefined, baseline).service, 'turn_on');
  assert.equal(guardHome('light.bed', 'toggle', undefined, baseline), 'unsupported_action');
  assert.equal(guardHome('light.bed', 'turn_on', { brightness: 255 }, baseline), 'invalid_action_data');
  assert.equal(guardHome('lock.door', 'turn_on', undefined, baseline), 'safety_denied');
  assert.equal(HOME_READ_DOMAINS.includes('light'), true, 'свет читается, но включается только через light.set/guardHome');
});

test('parseHomeQueryArgs: строгая валидация по схеме дескриптора', () => {
  for (const bad of [undefined, null, 'state', [], {}, { what: 'foo' }, { what: 'state' }, { what: 'state', domain: 'lock' },
    { what: 'state', area: 'Спальня', extra: 1 }, { what: 'state', name: 5 }, { what: 'state', on: true }]) {
    assert.ok('error' in parseHomeQueryArgs(bad), JSON.stringify(bad));
  }
  assert.deepEqual(parseHomeQueryArgs({ what: 'state', area: '  Спальня  ', name: '', domain: null }), { args: { what: 'state', area: 'Спальня' } });
  assert.deepEqual(parseHomeQueryArgs({ what: 'devices', domain: 'light' }), { args: { what: 'devices', domain: 'light' } });
  assert.deepEqual(parseHomeQueryArgs({ what: 'areas' }), { args: { what: 'areas' } });
  assert.equal(parseHomeQueryArgs({ what: 'areas', area: 'x'.repeat(100) }).args.area.length, 60);
});

// ---------- HaHomeProvider: только чтение (restGet и readCatalog) ----------

test('readCatalog: по разовому сокету только auth и три …/list; ошибки — кодами ha_*', async () => {
  const sent = []; // всё, что клиент отправил в HA
  /** Сокет «HA» по протоколу: auth_required → auth → auth_ok → результаты list-команд. */
  function haWs(mode = 'ok') {
    let closed = 0;
    class Socket extends EventEmitter {
      addEventListener(type, fn) { this.on(type, fn); }
      message(m) { this.emit('message', { data: JSON.stringify(m) }); }
      close() { closed++; this.emit('close'); }
      send(raw) {
        const m = JSON.parse(raw);
        sent.push(m);
        if (m.type === 'auth') return queueMicrotask(() => this.message(mode === 'auth_invalid' ? { type: 'auth_invalid' } : { type: 'auth_ok', ha_version: 'test' }));
        if (mode === 'drop') return queueMicrotask(() => this.close());
        const key = LIST[m.type];
        // Чужой id не должен ни завершить чтение, ни сломать его.
        if (m.id === 1) queueMicrotask(() => this.message({ id: 99, type: 'result', success: false, error: { code: 'id_not_found' } }));
        queueMicrotask(() => this.message({ id: m.id, type: 'result', success: key !== undefined && mode !== 'failed', ...(key && mode !== 'failed' ? { result: CATALOG[key] } : { error: { code: 'unknown_command', message: 'x' } }) }));
      }
    }
    const sockets = [];
    return {
      sockets,
      get closed() { return closed; },
      factory(url) {
        assert.equal(url, 'ws://127.0.0.1:8123/api/websocket');
        const s = new Socket();
        sockets.push(s);
        queueMicrotask(() => s.message({ type: 'auth_required' }));
        return s;
      },
    };
  }
  const mk = (socket, token = tokenFile, budgetMs = 2000) => new HaHomeProvider({ url: 'http://127.0.0.1:8123', tokenFile: token, budgetMs, socket });

  const ok = haWs();
  assert.deepEqual(await mk(ok.factory).readCatalog(), CATALOG);
  assert.deepEqual(sent.map((m) => m.type), ['auth', ...HA_READ_COMMANDS]);
  assert.deepEqual([...HA_READ_COMMANDS], ['config/area_registry/list', 'config/device_registry/list', 'config/entity_registry/list']);
  assert.deepEqual(sent.slice(1).map((m) => m.id), [1, 2, 3]);
  assert.equal(sent[0].access_token, 'test-ha-token', 'токен — только в auth');
  assert.equal(Object.keys(sent[0]).length, 2, 'в auth ничего лишнего');
  assert.equal(ok.closed, 1, 'соединение закрыто сразу после ответов');
  for (const m of sent.slice(1)) assert.deepEqual(Object.keys(m), ['id', 'type'], 'в list-командах никаких данных');

  sent.length = 0;
  await assert.rejects(mk(haWs('auth_invalid').factory).readCatalog(), (e) => e.message === 'ha_unauthorized');
  assert.deepEqual(sent.map((m) => m.type), ['auth'], 'после отказа в авторизации команды не отправляются');
  await assert.rejects(mk(haWs('failed').factory).readCatalog(), (e) => e.message === 'ha_request_failed');
  await assert.rejects(mk(haWs('drop').factory).readCatalog(), (e) => e.message === 'ha_connect_failed');
  let created = 0;
  await assert.rejects(mk(() => { created++; throw new Error('offline'); }).readCatalog(), (e) => e.message === 'ha_connect_failed');
  assert.equal(created, 1);
  // Немой сервер — тайм-аут в бюджете; пустой файл токена — отказ до сокета.
  sent.length = 0;
  const mute = haWs('mute');
  await assert.rejects(mk((url) => { const s = mute.factory(url); s.send = () => {}; return s; }, tokenFile, 40).readCatalog(), (e) => e.message === 'ha_timeout');
  await assert.rejects(mk(() => { assert.fail('сокет не открывается'); }, EMPTY_TOKEN).readCatalog(), (e) => e.message === 'ha_token_missing');
});

// ---------- реестр + настоящий HTTP/WS «HA» ----------

function agentWithTools(id, toolsJson) {
  db.prepare(
    `insert or replace into agents(id,slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values(${id},'hq-${id}','','m',null,?,3,12000,250,1,0,0)`,
  ).run(toolsJson);
  return db.prepare('select * from agents where id=?').get(id);
}
let execCalls = [];
_setToolRegistryExecutorForTests({
  execute: async (input) => { execCalls.push({ execute: input }); return { outcome: 'executed', text: 'Включаю', deviceId: input.deviceId, action: input.action, ms: 1, via: 'cloud' }; },
  probe: async (deviceId) => { execCalls.push({ probe: deviceId }); return null; },
  get: () => null,
});

test('registrySnapshot: home.query только при opts.home, настроенном HA и каталоге агента', () => {
  const star = agentWithTools(78, '["*"]');
  const on = registrySnapshot(star, { home: true });
  const hq = on.tools.find((t) => t.name === 'home.query');
  assert.ok(hq, 'home.query в снимке');
  assert.equal(hq.side_effect, 'read');
  assert.equal(hq.timeout_ms, 4000);
  assert.equal(hq.executor, 'builtin');
  assert.equal(hq.target_kind, 'home');
  assert.equal(hq.confirmation, 'none');
  assert.deepEqual(hq.input_schema.required, ['what']);
  assert.equal(hq.input_schema.additionalProperties, false);
  assert.deepEqual(hq.input_schema.properties.what.enum, ['areas', 'devices', 'state']);
  assert.deepEqual(hq.input_schema.properties.domain.enum, [...HOME_QUERY_DOMAINS]);
  assert.ok(hq.description.includes('Home Assistant') && hq.description.includes('ambiguous') && hq.description.includes('light.set'));
  assert.deepEqual(on.tools.map((t) => t.name), ['light.set', 'home.status', 'home.query']);

  const off = registrySnapshot(star);
  assert.deepEqual(off.tools.map((t) => t.name), ['light.set', 'home.status'], 'без opt-in — как раньше');
  assert.equal(registrySnapshot(star, { home: false }).tools.length, 2);
  assert.notEqual(off.version, on.version, 'версия снимка отражает состав инструментов');

  // Поимённый каталог: как у прод-агента home — только названные инструменты.
  assert.deepEqual(registrySnapshot(agentWithTools(78, '["light.set","home.query"]'), { home: true }).tools.map((t) => t.name), ['light.set', 'home.query']);
  assert.deepEqual(registrySnapshot(agentWithTools(78, '["light.set","home.query"]')).tools.map((t) => t.name), ['light.set']);
  assert.equal(registrySnapshot(agentWithTools(78, '["light.set"]'), { home: true }).tools.some((t) => t.name === 'home.query'), false);
  // Без привязок света home.query всё равно проектируется: он от света не зависит.
  const saved = fs.readFileSync(bindings, 'utf8');
  try {
    fs.writeFileSync(bindings, '[]');
    const noLights = registrySnapshot(star, { home: true });
    assert.deepEqual(noLights.tools.map((t) => t.name), ['home.query']);
    assert.notEqual(noLights.version, 'no-lights');
    assert.equal(registrySnapshot(star).version, 'no-lights');
  } finally { fs.writeFileSync(bindings, saved); }
});

test('executeToolCall home.query: состояния по REST GET, каталог по read-only сокету, audit tools.call, исполнитель не зовётся', async () => {
  haMode = 'ok';
  failing.clear();
  HA['/api/states'] = baseStates();
  const agent = agentWithTools(78, '["*"]');
  db.prepare("insert or replace into stations(id,device,key_hash,brain,agent_id,created_at,updated_at) values(78,'hq-station',null,'openclaw',78,0,0)").run();
  const station = db.prepare('select * from stations where id=78').get();
  const ctx = (extra = {}) => ({ station, agent, mutations: 'allow', remainingMs: () => 8000, turnId: 'hq-turn', ...extra });
  const snap = registrySnapshot(agent, { home: true });
  execCalls = [];
  const logStart = haLog.length;
  const wsStart = wsLog.length;

  const res = await executeToolCall(snap, 'home.query', { what: 'state', area: 'Спальня', name: 'влажность' }, ctx());
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'ok');
  assert.equal(res.mutated, undefined, 'чтение — не мутация');
  assert.equal(res.operationId, undefined);
  const p = JSON.parse(res.text);
  assert.deepEqual(p.states.map((s) => [s.name, s.state, s.unit]), [['Влажность спальни', '44', '%']]);
  assert.match(res.voice, /Влажность спальни: 44%/);
  const meta = lastAudit('tools.call');
  assert.match(meta, /"tool":"home\.query"/);
  assert.match(meta, /"what":"state"/);
  assert.match(meta, /"area":"Спальня"/);
  assert.match(meta, /"name":"влажность"/);
  assert.match(meta, /"outcome":"ok"/);
  assert.match(meta, /"entities":\["sensor\.hum_bed"\]/);

  // По проводу: состояния — единственный REST GET; каталог — разовый сокет, только auth и list.
  const wire = haLog.slice(logStart);
  assert.deepEqual(wire.map((w) => w.url), ['/api/states']);
  for (const w of wire) {
    assert.equal(w.method, 'GET');
    assert.equal(w.body, '', 'GET без тела');
    assert.equal(w.auth, 'Bearer test-ha-token', 'токен из файла HOME_HA_TOKEN_FILE');
  }
  const ws = wsLog.slice(wsStart);
  assert.deepEqual(ws.map((m) => m.type), ['auth', ...HA_READ_COMMANDS]);
  assert.equal(ws[0].token_ok, true, 'токен из файла HOME_HA_TOKEN_FILE');
  assert.deepEqual(execCalls, [], 'Alfred/guardHome-исполнитель не участвовал');

  const devices = await executeToolCall(snap, 'home.query', { what: 'devices', area: 'спальня' }, ctx());
  assert.equal(devices.outcome, 'ok');
  const dp = JSON.parse(devices.text);
  assert.equal(dp.area, 'Спальня');
  assert.deepEqual(dp.devices.map((d) => d.name), ['Датчики спальни', 'Люстра спальни', 'прочее (без устройства)']);
  assert.deepEqual(dp.devices[0].entities.map((e) => [e.name, e.domain, e.entity_id]), [
    ['Влажность спальни', 'sensor', 'sensor.hum_bed'],
    ['Температура спальни', 'sensor', 'sensor.temp_bed'],
  ]);
  assert.deepEqual(dp.devices[1].entities.map((e) => e.entity_id), ['light.lustra_bed'], 'диагностика и сущности другой комнаты — не в списке');
  assert.deepEqual(dp.devices[2].entities.map((e) => e.name), ['CO2 спальни'], 'сущности без устройства — тоже в комнате');
  assert.ok(!devices.text.includes('Замок спальни'), 'устройство без сущностей читаемых доменов не показывается');
  assert.doesNotMatch(devices.voice, /Термостат спальни/);

  const ambiguous = await executeToolCall(snap, 'home.query', { what: 'state', name: 'лампа' }, ctx());
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.equal(JSON.parse(ambiguous.text).ambiguous, true);
  assert.match(lastAudit('tools.call'), /"outcome":"ambiguous"/);

  const empty = await executeToolCall(snap, 'home.query', { what: 'state', area: 'Чердак' }, ctx());
  assert.equal(empty.outcome, 'empty');
  assert.equal(empty.ok, true);

  // dry_run станции блокирует записи, но не чтение.
  const dry = await executeToolCall(snap, 'home.query', { what: 'state', area: 'Спальня', name: 'влажность' }, ctx({ mutations: 'block' }));
  assert.equal(dry.outcome, 'ok');
  assert.equal(JSON.parse(dry.text).states[0].state, '44');
  for (const w of haLog.slice(logStart)) assert.equal(w.method, 'GET');
  for (const m of wsLog.slice(wsStart)) assert.ok(m.type === 'auth' || HA_READ_COMMANDS.includes(m.type), m.type);
});

test('executeToolCall home.query: плохие аргументы → rejected без обращения к HA', async () => {
  const agent = agentWithTools(78, '["*"]');
  const station = db.prepare('select * from stations where id=78').get();
  const ctx = { station, agent, mutations: 'allow', remainingMs: () => 8000, turnId: 'hq-turn' };
  const snap = registrySnapshot(agent, { home: true });
  const before = haLog.length;
  const wsBefore = wsLog.length;
  for (const args of [{}, { what: 'state' }, { what: 'state', domain: 'lock' }, { what: 'toggle', entity: 'light.bed' }, undefined]) {
    const res = await executeToolCall(snap, 'home.query', args, ctx);
    assert.equal(res.outcome, 'rejected', JSON.stringify(args));
    assert.equal(res.ok, false);
    assert.equal(JSON.parse(res.text).ok, false);
  }
  assert.equal(haLog.length, before, 'к HA не ходили');
  assert.equal(wsLog.length, wsBefore, 'сокет не открывали');
  assert.match(lastAudit('tools.call'), /"outcome":"rejected"/);
});

test('restGet: только /api/states и только GET; ошибки — кодами ha_*', async () => {
  const seen = [];
  let reply = async () => Response.json({ ok: 1 });
  const mk = (token = tokenFile) => new HaHomeProvider({ url: `http://127.0.0.1:${HA_PORT}`, tokenFile: token, budgetMs: 2000, fetch: async (url, opts) => { seen.push({ url: String(url), opts }); return reply(); } });
  const p = mk();
  assert.deepEqual(await p.restGet('/api/states'), { ok: 1 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `http://127.0.0.1:${HA_PORT}/api/states`);
  assert.equal(seen[0].opts.method, 'GET');
  assert.equal(seen[0].opts.body, undefined);
  assert.equal(seen[0].opts.headers.Authorization, 'Bearer test-ha-token');
  // Всё вне /api/states отклоняется до сети: сервисы, реестры (они — только по сокету), произвольные URL, обход через …
  for (const bad of ['/api/states/../secrets', '/api/services/light/turn_on', '/api/config/entries', '/api/config/area_registry', '/api/config/device_registry', '/api/states/light.bed', '/config', '/api/', 'http://evil.example/api/states', '/api/config/device_registry/../auth', '']) {
    await assert.rejects(p.restGet(bad), /ha_path_forbidden/, bad);
  }
  assert.equal(seen.length, 1, 'запрещённые пути не дошли до fetch');
  // Исходы HTTP.
  const cases = [
    [401, 'ha_unauthorized'], [403, 'ha_unauthorized'], [404, 'ha_request_failed'], [500, 'ha_request_failed'],
  ];
  for (const [status, code] of cases) {
    reply = async () => new Response('x', { status });
    await assert.rejects(mk().restGet('/api/states'), (e) => e.message === code, String(status));
  }
  reply = async () => { throw new DOMException('signal', 'TimeoutError'); };
  await assert.rejects(mk().restGet('/api/states'), (e) => e.message === 'ha_timeout');
  reply = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(mk().restGet('/api/states'), (e) => e.message === 'ha_connect_failed');
  // Пустой файл токена — до сети.
  const n = seen.length;
  await assert.rejects(mk(EMPTY_TOKEN).restGet('/api/states'), (e) => e.message === 'ha_token_missing');
  assert.equal(seen.length, n);
});

// ---------- мозг: home.query в подсказке, tool-loop и аудите ----------

const realFetch = globalThis.fetch;
let ocCalls = [];
let ocMode = 'home_query'; // home_query | plain
let ocArgs = { what: 'state', area: 'Спальня', name: 'температура' };
const FINAL = 'В спальне 21,4 градуса.';
const plainMsg = (content) => ({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], model: 'openclaw/default' });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith(`http://127.0.0.1:${OC_PORT}`)) {
    ocCalls.push({ url: u, method: opts.method, body: JSON.parse(opts.body ?? '{}') });
    if (ocMode === 'plain' || ocCalls.length > 1) return Response.json(plainMsg(FINAL));
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [
      { id: 'call_hq', type: 'function', function: { name: 'home.query', arguments: JSON.stringify(ocArgs) } },
    ] }, finish_reason: 'tool_calls' }], model: 'openclaw/default' });
  }
  return realFetch(url, opts);
};

test('runOpenClawTurn: home.query видят home/general/неизвестный lane, не видят yandex_service/clarify', async () => {
  haMode = 'ok';
  ocMode = 'plain';
  db.prepare("insert or replace into agents(slug,system_prompt,model,fallback_model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','mock',null,'[\"*\"]',3,12000,250,1,0,0)").run();
  const agent = db.prepare("select * from agents where slug='home'").get();
  db.prepare("insert or ignore into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values('hq-lane',null,'Детская','openclaw',?,'off',0,0)").run(agent.id);
  const station = db.prepare("select * from stations where device='hq-lane'").get();
  for (const [lane, expected] of [[undefined, true], ['home', true], ['general', true], ['yandex_service', false], ['clarify', false]]) {
    ocCalls = [];
    const turn = await runOpenClawTurn({ agent, station, messages: [{ role: 'user', content: 'привет' }], lane });
    assert.equal(turn.ok, true, `lane=${lane}`);
    const first = ocCalls[0].body;
    const names = first.tools.map((t) => t.function.name);
    assert.equal(names.includes('home.query'), expected, `lane=${lane}`);
    assert.deepEqual(names.filter((n) => n !== 'home.query'), ['light.set', 'home.status']);
    if (!expected) assert.ok(!first.messages[0].content.includes('home.query'), `lane=${lane}: подсказки тоже нет`);
  }
});

test('маршрут: Альфред не справился → мозг → home.query → follow-up role:tool → финальный текст; аудит', async () => {
  haMode = 'ok';
  failing.clear();
  HA['/api/states'] = baseStates();
  execCalls = [];
  const agent = db.prepare("select * from agents where slug='home'").get();
  const key = 'sk-station-hq-route-testkey1234567890';
  db.prepare("insert or ignore into stations(device,key_hash,room,brain,agent_id,alfred_mode,created_at,updated_at) values('hq-route',?,'Детская','openclaw',?,'off',0,0)").run(hashStationKey(key), agent.id);
  const express = (await import('express')).default;
  const { dataRouter } = await import('../dist/routes/data.js');
  const app = express();
  app.use(express.json());
  app.use(dataRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  ocMode = 'home_query';
  ocCalls = [];
  const haStart = haLog.length;
  const wsStart = wsLog.length;
  let j;
  try {
    j = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'agent:home', messages: [{ role: 'user', content: 'какая температура в спальне' }] }));
    });
  } finally { server.close(); }

  assert.equal(j.choices[0].message.content, FINAL);
  assert.equal(j.agent_meta.brain, 'openclaw');
  assert.equal(j.agent_meta.mutated, undefined, 'чтение не считается мутацией');
  assert.deepEqual(j.agent_meta.tools.map((t) => [t.name, t.outcome]), [['home.query', 'ok']]);
  // Раунд 1: home.query в tools и в подсказке реестра.
  assert.equal(ocCalls.length, 2, 'два model-хода');
  const first = ocCalls[0].body;
  assert.deepEqual(first.tools.map((t) => t.function.name), ['light.set', 'home.status', 'home.query']);
  const hint = first.messages[0].content;
  assert.match(hint, /\[station-lane: unknown\]/);
  for (const needle of ['home.query(', 'Home Assistant', 'ambiguous: true', 'не угадывай', 'light.set', 'Инструменты умного дома']) assert.ok(hint.includes(needle), needle);
  // Раунд 2: role:tool с честным результатом home.query.
  const second = ocCalls[1].body;
  const asst = second.messages.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(asst.tool_calls[0].function.name, 'home.query');
  const toolMsg = second.messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'call_hq');
  const toolPayload = JSON.parse(toolMsg.content);
  assert.equal(toolPayload.ok, true);
  assert.equal(toolPayload.states.find((s) => s.name === 'Температура спальни').state, '21.4');
  // По проводу к HA — только GET и read-only сокет; исполнитель Альфреда не звали.
  assert.ok(haLog.length > haStart);
  for (const w of haLog.slice(haStart)) assert.equal(w.method, 'GET', w.method);
  for (const m of wsLog.slice(wsStart)) assert.ok(m.type === 'auth' || HA_READ_COMMANDS.includes(m.type), m.type);
  assert.deepEqual(execCalls, []);
  // Аудит: вызов home.query и brain-ход с инструментом.
  assert.match(lastAudit('tools.call'), /"tool":"home\.query".*"outcome":"ok"/);
  const brainMeta = lastAudit('brain.openclaw');
  assert.match(brainMeta, /"ok":true/);
  assert.match(brainMeta, /"tools":\[\{"name":"home\.query","outcome":"ok"/);
  assert.match(brainMeta, /"registry":"/);
});

test('HA отвечает 401 или недоступен → home.query честно unavailable, мозг не выдумывает', async () => {
  const agent = db.prepare("select * from agents where slug='home'").get();
  const station = db.prepare("select * from stations where device='hq-route'").get();
  const ctx = { station, agent, mutations: 'allow', remainingMs: () => 8000, turnId: 'hq-down' };
  const snap = registrySnapshot(agent, { home: true });
  haMode = '401';
  const unauthorized = await executeToolCall(snap, 'home.query', { what: 'state', area: 'Спальня', name: 'температура' }, ctx);
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.outcome, 'unavailable');
  assert.equal(JSON.parse(unauthorized.text).reason, 'ha_unauthorized');
  assert.equal(unauthorized.voice, 'Умный дом сейчас не отвечает');
  assert.match(lastAudit('tools.call'), /"tool":"home\.query".*"reason":"ha_unauthorized"/);
  haMode = '500';
  const broken = await executeToolCall(snap, 'home.query', { what: 'state', area: 'Спальня', name: 'температура' }, ctx);
  assert.equal(broken.outcome, 'unavailable');
  assert.equal(JSON.parse(broken.text).reason, 'ha_request_failed');
});

test.after(() => {
  globalThis.fetch = realFetch;
  for (const s of upgraded) s.destroy();
  haServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
