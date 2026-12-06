// Прямой путь сцены: намерение распознаётся по текущей реплике, захват идёт
// без текстовой модели (отравленная история не может подменить кадр), голос
// слышит только фразы Дизайнера, квитанция — только с кадром.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createHash, createHmac } from 'node:crypto';
import { parseRegistry, SCENE_TOOL_NAME } from '../dist/vision/cameras.js';
import { GATEWAY_OUTBOX } from '../dist/vision/capture.js';
import { sceneDirect, sceneRunners, SCENE_UNAVAILABLE, CAMERA_UNAVAILABLE, ASK_ROOM, NO_CAMERA, UNCLEAR } from '../dist/vision/scene.js';
import { mayBeScene, recognizeSceneIntent, sceneBindingForTurn } from '../dist/vision/intent.js';
import { grantScene, lastSceneFor, recordLastScene, noteSceneClarify, pendingSceneQuestion, clearSceneClarify, LAST_SCENE_TTL_MS } from '../dist/vision/voice-lease.js';
import { createFacadeRouter } from '../dist/openclaw/model-facade.js';
import { config } from '../dist/config.js';
import { db } from '../dist/db.js';

const registryRaw = JSON.stringify([
  { camera_id: 'nvr-1', recorder_id: 'nvr', channel: 1, room_id: null, enabled: false },
  { camera_id: 'nvr-2', recorder_id: 'nvr', channel: 2, room_id: null, enabled: false },
  { camera_id: 'nvr-3', recorder_id: 'nvr', channel: 3, room_id: null, enabled: false },
  { camera_id: 'nvr-4', recorder_id: 'nvr', channel: 4, room_id: null, enabled: false },
  { camera_id: 'nvr-5', recorder_id: 'nvr', channel: 5, room_id: 'гараж', enabled: false },
  { camera_id: 'nvr-6', recorder_id: 'nvr', channel: 6, room_id: 'кабинет', enabled: true },
  { camera_id: 'nvr-7', recorder_id: 'nvr', channel: 7, room_id: null, enabled: false },
  { camera_id: 'nvr-8', recorder_id: 'nvr', channel: 8, room_id: null, enabled: false },
]);
const file = 'nvr-ch6-20261206-000000-ae05ef5d.jpg';
const path = `${GATEWAY_OUTBOX}/${file}`;
const jpeg = Buffer.from([255, 216, 255, 224, 255, 217]);
const live = () => new AbortController().signal;
const end = () => Date.now() + 500;
const canonical = () => ({ rooms: ['коридор'], synonyms: { 'прихожая': 'коридор' } });
const deps = () => ({ model: async () => 'vision-test', supports: async () => true,
  registry: async () => parseRegistry(registryRaw), capture: async () => ({ path, jpeg }),
  describe: async () => 'Вижу дверь.', log() {} });

test('intent: current utterance only, registry ∪ canonical rooms, non-rooms to brain', () => {
  const ctx = { rooms: ['кабинет', 'гараж', 'коридор'], synonyms: { 'прихожая': 'коридор' } };
  const cap = (question, room) => ({ kind: 'capture', question, selector: { room_id: room } });
  // Обычные вопросы — мозгу, сцена их не трогает.
  assert.equal(recognizeSceneIntent('2+2', ctx), null);
  assert.equal(recognizeSceneIntent('Как дела?', ctx), null);
  assert.equal(recognizeSceneIntent('Что происходит в Украине?', ctx), null);
  // Явный вопрос с комнатой — захват, вопрос едет целиком.
  assert.deepEqual(recognizeSceneIntent('Что там происходит в кабинете?', ctx), cap('Что там происходит в кабинете?', 'кабинет'));
  assert.deepEqual(recognizeSceneIntent('Покажи кабинет', ctx), cap('Покажи кабинет', 'кабинет'));
  // Каноническая комната вне реестра — тоже захват (scene ответит фразой 6).
  assert.deepEqual(recognizeSceneIntent('Что происходит в коридоре?', ctx), cap('Что происходит в коридоре?', 'коридор'));
  // Синоним склоняется: «в прихожей» → «коридор».
  assert.deepEqual(recognizeSceneIntent('Что происходит в прихожей?', ctx), cap('Что происходит в прихожей?', 'коридор'));
  // Явный вопрос без комнаты: с привязкой — захват, без — «В какой комнате?».
  assert.deepEqual(recognizeSceneIntent('Что происходит?', { ...ctx, lastSelector: { room_id: 'кабинет' } }), cap('Что происходит?', 'кабинет'));
  assert.deepEqual(recognizeSceneIntent('Что происходит?', ctx), { kind: 'ask_room', question: 'Что происходит?' });
  // Местоимённое уточнение: с привязкой — новый кадр с этим вопросом, без — мозг.
  assert.deepEqual(recognizeSceneIntent('А что он держит?', { ...ctx, lastSelector: { room_id: 'кабинет' } }), cap('А что он держит?', 'кабинет'));
  assert.equal(recognizeSceneIntent('А что он держит?', ctx), null);
  assert.deepEqual(recognizeSceneIntent('Что на столе?', { ...ctx, lastSelector: { room_id: 'кабинет' } }), cap('Что на столе?', 'кабинет'));
  assert.equal(recognizeSceneIntent('Что на столе?', ctx), null);
  // Голая комната: ответ на уточнение — с сохранённым вопросом; внутри живой
  // привязки — переключение комнаты с вопросом последней сцены; одна — мозг.
  assert.deepEqual(recognizeSceneIntent('В кабинете', { ...ctx, pendingQuestion: 'Что происходит?' }),
    { kind: 'capture', question: 'Что происходит?', selector: { room_id: 'кабинет' }, fromPending: true });
  assert.deepEqual(recognizeSceneIntent('А в кухне?', { ...ctx, rooms: [...ctx.rooms, 'кухня'], lastSelector: { room_id: 'кабинет' }, lastQuestion: 'Что там?' }),
    cap('Что там?', 'кухня'));
  assert.equal(recognizeSceneIntent('В кабинете', ctx), null);
});

test('prefilter: non-candidates never touch the registry', () => {
  assert.equal(mayBeScene('2+2', false), false);
  assert.equal(mayBeScene('2+2', true), true); // ждём ответ комнатой
  assert.equal(mayBeScene('Что происходит?', false), true);
  assert.equal(mayBeScene('В кабинете', false), true);
  assert.equal(mayBeScene('Как дела?', false), false);
});

test('turn binding: registry read only for candidates, canonical rooms, pending consumed', async () => {
  let reads = 0;
  const deps = { registry: async () => { reads++; return parseRegistry(registryRaw); }, canonicalRooms: canonical, signal: live() };
  assert.equal(await sceneBindingForTurn('bind-1', '2+2', deps), undefined);
  assert.equal(reads, 0);
  assert.deepEqual(await sceneBindingForTurn('bind-1', 'Что происходит в гараже?', deps),
    { device: 'bind-1', question: 'Что происходит в гараже?', selector: { room_id: 'гараж' } });
  assert.deepEqual(await sceneBindingForTurn('bind-1', 'Что происходит в коридоре?', deps),
    { device: 'bind-1', question: 'Что происходит в коридоре?', selector: { room_id: 'коридор' } });
  assert.equal(await sceneBindingForTurn('bind-1', 'Что происходит в Украине?', deps), undefined);
  // Ответ комнатой на «В какой комнате посмотреть?» — захват с сохранённым вопросом.
  noteSceneClarify('bind-1', 'Что происходит?');
  assert.deepEqual(await sceneBindingForTurn('bind-1', 'В кабинете', deps),
    { device: 'bind-1', question: 'Что происходит?', selector: { room_id: 'кабинет' } });
  assert.equal(pendingSceneQuestion('bind-1'), null);
  // Ошибка чтения реестра = нет привязки: ход ломаться не должен.
  const broken = { ...deps, registry: async () => { throw new Error('io'); } };
  assert.equal(await sceneBindingForTurn('bind-1', 'Что происходит в кабинете?', broken), undefined);
});

test('direct adapter: no selector asks room, no camera refuses before capture, question travels', async () => {
  let shots = 0;
  const counting = { ...deps(), capture: async () => { shots++; return { path, jpeg }; } };
  // Нет селектора — «В какой комнате посмотреть?», без захвата.
  assert.equal(await sceneDirect(counting)({ question: 'Что происходит?' }, end(), live()), ASK_ROOM);
  // Комната без камеры (выключенный канал или каноническая вне реестра) —
  // фраза 6, ноль захватов, мозгу не отдаётся.
  assert.equal(await sceneDirect(counting)({ question: 'Что происходит в гараже?', selector: { room_id: 'гараж' } }, end(), live()), NO_CAMERA);
  assert.equal(await sceneDirect(counting)({ question: 'Что происходит в коридоре?', selector: { room_id: 'коридор' } }, end(), live()), NO_CAMERA);
  assert.equal(shots, 0);
  // Выключенная камера по id — «камера не ответила».
  assert.equal(await sceneDirect(counting)({ question: 'Что там?', selector: { camera_id: 'nvr-5' } }, end(), live()), CAMERA_UNAVAILABLE);
  // Вопрос едет с кадром в describe.
  const seen = [];
  const q = { ...deps(), describe: async (alias, j, question) => { seen.push(question); return 'Вижу дверь.'; } };
  const r = await sceneDirect(q)({ question: 'А что он держит?', selector: { room_id: 'кабинет' } }, end(), live());
  assert.deepEqual(r, { description: 'Вижу дверь.', frame: { path, jpeg } });
  assert.deepEqual(seen, ['А что он держит?']);
});

test('direct adapter: useless description keeps the frame, failures are honest phrases', async () => {
  const binding = { question: 'Что происходит в кабинете?', selector: { room_id: 'кабинет' } };
  // Пустое и бесполезное описание — фраза 7, вложение остаётся.
  assert.deepEqual(await sceneDirect({ ...deps(), describe: async () => '' })(binding, end(), live()), { description: UNCLEAR, frame: { path, jpeg } });
  assert.deepEqual(await sceneDirect({ ...deps(), describe: async () => 'Ничего не видно, слишком темно.' })(binding, end(), live()), { description: UNCLEAR, frame: { path, jpeg } });
  // Сбой описания/захвата/модели — честные фразы без кадра.
  assert.equal(await sceneDirect({ ...deps(), describe: async () => { throw new Error('upstream'); } })(binding, end(), live()), SCENE_UNAVAILABLE);
  assert.equal(await sceneDirect({ ...deps(), capture: async () => { throw new Error('io'); } })(binding, end(), live()), CAMERA_UNAVAILABLE);
  assert.equal(await sceneDirect({ ...deps(), model: async () => null })(binding, end(), live()), SCENE_UNAVAILABLE);
});

test('direct adapter: describe is cut by the turn deadline remainder, not a new timer', async () => {
  const d = { ...deps(), describe: async () => new Promise(() => {}) };
  const t0 = Date.now();
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    assert.equal(await sceneDirect(d)({ question: 'Что там?', selector: { room_id: 'кабинет' } }, Date.now() + 40, live()), SCENE_UNAVAILABLE);
  } finally { clearTimeout(keepAlive); }
  assert.ok(Date.now() - t0 < 1000);
});

test('direct and tool adapters share one capture lock', async () => {
  let resume, started;
  const seen = new Promise(r => { started = r; });
  const d = { ...deps(), describe: () => new Promise(r => { resume = r; started(); }) };
  const runners = sceneRunners(d);
  const binding = { question: 'Что там?', selector: { room_id: 'кабинет' } };
  const first = runners.direct(binding, end(), live());
  await seen;
  assert.equal(await runners.direct(binding, end(), live()), CAMERA_UNAVAILABLE);
  resume('Вижу дверь.');
  assert.deepEqual((await first).frame, { path, jpeg });
});

test('last scene binding and pending question roundtrip, TTL is five minutes', () => {
  assert.equal(LAST_SCENE_TTL_MS, 5 * 60_000);
  recordLastScene('lease-1', { room_id: 'кабинет' }, 'Что происходит?');
  const last = lastSceneFor('lease-1');
  assert.equal(last.question, 'Что происходит?');
  assert.deepEqual(last.selector, { room_id: 'кабинет' });
  // Привязка без селектора (ask_room) последнюю сцену не затирает.
  recordLastScene('lease-1', undefined, 'игнор');
  assert.equal(lastSceneFor('lease-1').question, 'Что происходит?');
  assert.equal(lastSceneFor('lease-2'), null);
  noteSceneClarify('lease-1', 'Что там?');
  assert.equal(pendingSceneQuestion('lease-1'), 'Что там?');
  clearSceneClarify('lease-1');
  assert.equal(pendingSceneQuestion('lease-1'), null);
});

function facadeFixture() {
  Object.assign(config, { openClawFacadeToken: 'local-facade-test', openClawSharedAgent: 'brain', stationSceneEnabled: true });
  db.prepare("insert or ignore into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','text-test','[]',3,12000,250,1,0,0)").run();
  const id = db.prepare("select id from agents where slug='home'").get().id;
  db.prepare("insert into stations(device,brain,agent_id,created_at,updated_at) values(?,?,?,0,0)").run(`vision-direct-${Math.random().toString(36).slice(2, 8)}`, 'openclaw', id);
  const key = Buffer.alloc(32, 9);
  const receipt = (id, deadline, description) => {
    const data = `${id}.${deadline}.${file}.${createHash('sha256').update(jpeg).digest('hex')}.${createHash('sha256').update(description).digest('hex')}`;
    return `${data}.${createHmac('sha256', key).update(`station-scene-result-v1\nagent:brain:stations\n${data}`).digest('hex')}`;
  };
  return { key, receipt };
}

async function serve(router, realFetch) {
  const app = express(); app.use(express.json(), router);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const post = (marker, stream = false) => realFetch(`http://127.0.0.1:${srv.address().port}/v1/chat/completions`, { method: 'POST',
    headers: { Authorization: 'Bearer local-facade-test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'station/home', stream, messages: [{ role: 'system', content: marker }, { role: 'user', content: 'Что происходит в кабинете?' }], tools: [{ type: 'function', function: { name: 'other' } }] }) });
  return { srv, post };
}

test('facade direct path: no text model, receipt with frame, binding recorded, lease single-use', async () => {
  const { key, receipt } = facadeFixture();
  let fetches = 0;
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { fetches++; return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'обычный ответ мозга' } }] }); };
  const bindings = [];
  const direct = async (binding) => { bindings.push(binding); return { description: 'Синтетическое описание.', frame: { path, jpeg } }; };
  const { srv, post } = await serve(createFacadeRouter(null, direct), saved);
  const prevKey = process.env.STATION_SCENE_RECEIPT_KEY;
  process.env.STATION_SCENE_RECEIPT_KEY = key.toString('hex');
  try {
    const deadline = Date.now() + 3000;
    const g = grantScene(deadline, live(), { device: 'station-1', question: 'Что происходит в кабинете?', selector: { room_id: 'кабинет' } });
    try {
      const resp = await post(g.system);
      assert.equal(fetches, 0); // текстовая модель не вызывалась вовсе
      assert.equal(resp.headers.get('x-station-scene-receipt'), receipt(g.id, deadline, 'Синтетическое описание.'));
      const j = await resp.json();
      assert.equal(j.choices[0].finish_reason, 'stop');
      assert.equal(j.choices[0].message.content, 'Синтетическое описание.');
      assert.deepEqual(bindings, [{ question: 'Что происходит в кабинете?', selector: { room_id: 'кабинет' } }]);
      // Привязка к последней сцене записана — уточнение следующим ходом снимет заново.
      const last = lastSceneFor('station-1');
      assert.equal(last.question, 'Что происходит в кабинете?');
      assert.deepEqual(last.selector, { room_id: 'кабинет' });
      // Допуск одноразовый: повтор идёт обычным путём через текстовую модель.
      const replay = await post(g.system);
      assert.equal(fetches, 1);
      assert.equal(replay.headers.get('x-station-scene-receipt'), null);
      assert.equal((await replay.json()).choices[0].message.content, 'обычный ответ мозга');
    } finally { g.close(); }
  } finally {
    if (prevKey === undefined) delete process.env.STATION_SCENE_RECEIPT_KEY;
    else process.env.STATION_SCENE_RECEIPT_KEY = prevKey;
    globalThis.fetch = saved; srv.close();
  }
});

test('facade direct path: ask_room notes the question, refusals have no receipt, unclear keeps it', async () => {
  const { key, receipt } = facadeFixture();
  let fetches = 0;
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { fetches++; return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'мозг' } }] }); };
  let directImpl = async () => ASK_ROOM;
  const direct = (binding, deadline, signal) => directImpl(binding, deadline, signal);
  const { srv, post } = await serve(createFacadeRouter(null, direct), saved);
  const { srv: srvNull, post: postNull } = await serve(createFacadeRouter(null, null), saved);
  const prevKey = process.env.STATION_SCENE_RECEIPT_KEY;
  process.env.STATION_SCENE_RECEIPT_KEY = key.toString('hex');
  try {
    // «В какой комнате посмотреть?» — вопрос запоминается, квитанции нет.
    const d1 = Date.now() + 3000;
    const g1 = grantScene(d1, live(), { device: 'station-2', question: 'Что происходит?' });
    try {
      const resp = await post(g1.system);
      assert.equal(await resp.text().then(t => JSON.parse(t).choices[0].message.content), ASK_ROOM);
      assert.equal(resp.headers.get('x-station-scene-receipt'), null);
      assert.equal(fetches, 0);
      assert.equal(pendingSceneQuestion('station-2'), 'Что происходит?');
      assert.equal(lastSceneFor('station-2'), null);
    } finally { g1.close(); }
    // Фраза 6 — честный отказ без кадра и без привязки.
    directImpl = async () => NO_CAMERA;
    const d2 = Date.now() + 3000;
    const g2 = grantScene(d2, live(), { device: 'station-3', question: 'Что происходит в гараже?', selector: { room_id: 'гараж' } });
    try {
      const resp = await post(g2.system);
      assert.equal((await resp.json()).choices[0].message.content, NO_CAMERA);
      assert.equal(resp.headers.get('x-station-scene-receipt'), null);
      assert.equal(lastSceneFor('station-3'), null);
    } finally { g2.close(); }
    // Фраза 7 — снимок честный: квитанция и вложение остаются (SSE тоже).
    directImpl = async () => ({ description: UNCLEAR, frame: { path, jpeg } });
    const d3 = Date.now() + 3000;
    const g3 = grantScene(d3, live(), { device: 'station-4', question: 'Что там?', selector: { room_id: 'кабинет' } });
    try {
      const resp = await post(g3.system, true);
      assert.equal(resp.headers.get('x-station-scene-receipt'), receipt(g3.id, d3, UNCLEAR));
      const text = await resp.text();
      assert.match(text, /"finish_reason":"stop"/);
      assert.ok(text.includes(UNCLEAR));
      assert.equal(lastSceneFor('station-4').question, 'Что там?');
    } finally { g3.close(); }
    // Прямой путь выключен на старте — честная фраза, мозг не зовётся.
    const d4 = Date.now() + 3000;
    const g4 = grantScene(d4, live(), { device: 'station-5', question: 'Что там?', selector: { room_id: 'кабинет' } });
    try {
      const resp = await postNull(g4.system);
      assert.equal((await resp.json()).choices[0].message.content, SCENE_UNAVAILABLE);
      assert.equal(resp.headers.get('x-station-scene-receipt'), null);
      assert.equal(fetches, 0);
    } finally { g4.close(); }
  } finally {
    if (prevKey === undefined) delete process.env.STATION_SCENE_RECEIPT_KEY;
    else process.env.STATION_SCENE_RECEIPT_KEY = prevKey;
    globalThis.fetch = saved; srv.close(); srvNull.close();
  }
});

test('TTL: binding and pending question expire after five minutes, follow-ups go to brain', async () => {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    recordLastScene('ttl-1', { room_id: 'кабинет' }, 'Что происходит?');
    noteSceneClarify('ttl-2', 'Что происходит?');
    assert.equal(lastSceneFor('ttl-1').question, 'Что происходит?');
    assert.equal(pendingSceneQuestion('ttl-2'), 'Что происходит?');
    // На границе TTL ещё живо, за границей — пусто (без реального ожидания).
    now += LAST_SCENE_TTL_MS;
    assert.equal(lastSceneFor('ttl-1').question, 'Что происходит?');
    assert.equal(pendingSceneQuestion('ttl-2'), 'Что происходит?');
    now += 1;
    assert.equal(lastSceneFor('ttl-1'), null);
    assert.equal(pendingSceneQuestion('ttl-2'), null);
    // Полный путь привязки: просроченная сцена — местоимённое уточнение мозгу.
    const turnDeps = { registry: async () => parseRegistry(registryRaw), canonicalRooms: canonical, signal: live() };
    recordLastScene('ttl-3', { room_id: 'кабинет' }, 'Что происходит?');
    now += LAST_SCENE_TTL_MS + 1;
    assert.equal(await sceneBindingForTurn('ttl-3', 'А что он держит?', turnDeps), undefined);
    // Просроченный сохранённый вопрос: голая комната — тоже мозгу, захвата нет.
    noteSceneClarify('ttl-4', 'Что происходит?');
    now += LAST_SCENE_TTL_MS + 1;
    assert.equal(await sceneBindingForTurn('ttl-4', 'В кабинете', turnDeps), undefined);
  } finally { Date.now = realNow; }
});

test('facade isolation: scene on station A leaves station B to the brain, zero captures, A marker replay gives nothing', async () => {
  facadeFixture();
  let fetches = 0;
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { fetches++; return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ответ мозга' } }] }); };
  let captures = 0;
  const direct = async () => { captures++; return { description: 'Описание кадра.', frame: { path, jpeg } }; };
  const { srv, post } = await serve(createFacadeRouter(null, direct), saved);
  const turnDeps = { registry: async () => parseRegistry(registryRaw), canonicalRooms: canonical, signal: live() };
  const prevKey = process.env.STATION_SCENE_RECEIPT_KEY;
  process.env.STATION_SCENE_RECEIPT_KEY = Buffer.alloc(32, 9).toString('hex');
  try {
    // Станция A: сценовый ход через полный путь (распознавание → допуск → фасад).
    const bindA = await sceneBindingForTurn('iso-a', 'Что происходит в кабинете?', turnDeps);
    assert.deepEqual(bindA, { device: 'iso-a', question: 'Что происходит в кабинете?', selector: { room_id: 'кабинет' } });
    const gA = grantScene(Date.now() + 3000, live(), bindA);
    try {
      const resp = await post(gA.system);
      assert.equal((await resp.json()).choices[0].message.content, 'Описание кадра.');
      assert.equal(captures, 1);
      assert.equal(lastSceneFor('iso-a').question, 'Что происходит в кабинете?');
      // Станция B: «а что он держит?» — привязка живёт у A, у B её нет → мозг.
      const bindB = await sceneBindingForTurn('iso-b', 'А что он держит?', turnDeps);
      assert.equal(bindB, undefined);
      const gB = grantScene(Date.now() + 3000, live(), bindB);
      try {
        const respB = await post(gB.system);
        assert.equal((await respB.json()).choices[0].message.content, 'ответ мозга');
        assert.equal(respB.headers.get('x-station-scene-receipt'), null);
        assert.equal(captures, 1); // у B ноль захватов
        assert.equal(lastSceneFor('iso-b'), null);
      } finally { gB.close(); }
      // Маркер допуска A в запросе станции B: допуск израсходован при первом
      // обращении — повтор идёт мозгу, захвата и квитанции нет.
      const replay = await post(gA.system);
      assert.equal((await replay.json()).choices[0].message.content, 'ответ мозга');
      assert.equal(replay.headers.get('x-station-scene-receipt'), null);
      assert.equal(captures, 1);
      assert.equal(fetches, 2);
    } finally { gA.close(); }
  } finally {
    if (prevKey === undefined) delete process.env.STATION_SCENE_RECEIPT_KEY;
    else process.env.STATION_SCENE_RECEIPT_KEY = prevKey;
    globalThis.fetch = saved; srv.close();
  }
});

test('facade without a voice turn (WebChat): no admission, model called as usual, scene tool neither offered nor executed', async () => {
  facadeFixture();
  let fetches = 0;
  const seenTools = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetches++;
    seenTools.push((JSON.parse(init.body).tools ?? []).map(t => t.function?.name));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ответ вебчата' } }] });
  };
  let captures = 0, toolRuns = 0;
  const direct = async () => { captures++; return { description: 'x', frame: { path, jpeg } }; };
  const tool = async () => { toolRuns++; return 'x'; };
  const { srv, post } = await serve(createFacadeRouter(tool, direct), saved);
  const prevKey = process.env.STATION_SCENE_RECEIPT_KEY;
  process.env.STATION_SCENE_RECEIPT_KEY = Buffer.alloc(32, 9).toString('hex');
  try {
    // WebChat идёт тем же alias station/home, но без маркера допуска: допуска
    // нет — модель вызывается как обычно, инструмент сцены ей не предлагается.
    const resp = await post('Ты — веб-чат владельца.');
    assert.equal(fetches, 1);
    const j = await resp.json();
    assert.equal(j.choices[0].message.content, 'ответ вебчата');
    assert.equal(j.choices[0].message.tool_calls, undefined);
    assert.equal(resp.headers.get('x-station-scene-receipt'), null);
    assert.ok(!seenTools[0].includes(SCENE_TOOL_NAME));
    assert.equal(captures, 0);
    assert.equal(toolRuns, 0);
    // Модель сама зовёт инструмент сцены без допуска — не исполняется,
    // честный отказ вместо вызова, tool_calls наружу не уходят.
    globalThis.fetch = async () => { fetches++; return Response.json({ choices: [{ finish_reason: 'tool_calls',
      message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: SCENE_TOOL_NAME, arguments: '{}' } }] } }] }); };
    const forged = await post('Ты — веб-чат владельца.');
    const fj = await forged.json();
    assert.equal(fj.choices[0].message.content, SCENE_UNAVAILABLE);
    assert.equal(fj.choices[0].finish_reason, 'stop');
    assert.equal(fj.choices[0].message.tool_calls, undefined);
    assert.equal(forged.headers.get('x-station-scene-receipt'), null);
    assert.equal(toolRuns, 0);
    assert.equal(captures, 0);
  } finally {
    if (prevKey === undefined) delete process.env.STATION_SCENE_RECEIPT_KEY;
    else process.env.STATION_SCENE_RECEIPT_KEY = prevKey;
    globalThis.fetch = saved; srv.close();
  }
});
