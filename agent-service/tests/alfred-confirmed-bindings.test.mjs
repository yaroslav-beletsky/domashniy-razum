import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decide,
  resolveClarificationReply,
  normalizeDevice,
  normalizeRoom,
} from '../dist/alfred/policy.js';
import { getEngine, modelAvailable } from '../dist/alfred/engine.js';
import { loadConfirmedBindings } from '../dist/alfred/catalog.js';
import { alfredHandle } from '../dist/alfred/service.js';
import { db } from '../dist/db.js';

// Герметичность: файл привязок в этом наборе не используется (только deps.bindings).
delete process.env.ALFRED_CONFIRMED_BINDINGS_FILE;

/**
 * Подтверждённые владельцем привязки Alfred (confirmed bindings).
 *
 * Сценарий владельца: лампа «Кухня» фактически числится в каталоге за
 * комнатой «Гостиная», но фраза «свет на кухне» означает именно её.
 * Правило: type light + логическая комната + явный deviceId; opt-in и off по
 * умолчанию; невалидная цель / группа / удалённая цель / конфликт с
 * реальными кандидатами → уточнение без действия. Комнату устройства в
 * Яндексе НЕ меняем, модель не трогаем, глобальной догадки по имени нет.
 *
 * Все id синтетические. Ключевой позитив — на РЕАЛЬНОЙ NLU-фразе через
 * ONNX-модель (слоты не проставляются вручную); ручные слоты — только для
 * негативных случаев, которые моделью не контролируются.
 */

const BOUND_ID = 'lamp-kitchen-01'; // синтетический id подтверждённой лампы «Кухня»

const baseCatalog = () => ({
  rooms: ['Кухня', 'Гостиная', 'Спальня'],
  devices: [
    // фактическая каталожная комната — «Гостиная», комнату НЕ меняем
    { id: BOUND_ID, name: 'Кухня', aliases: ['кухня'], room: 'Гостиная', canPower: true },
    { id: 'light-bedroom-01', name: 'Свет', aliases: ['свет'], room: 'Спальня', canPower: true },
    { id: 'tv-living-01', name: 'Телевизор', aliases: ['телевизор', 'телик'], room: 'Гостиная', canPower: true },
  ],
});

const BINDING = { type: 'light', room: 'кухня', deviceId: BOUND_ID };
const NOW = 1_700_000_000_000;

const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const room = (value) => ({ entity: 'room', value, confidence: 0.98 });

const run = (over) =>
  decide({
    text: 'выключи свет на кухне',
    predictions: pred('turn_off', [dev('свет'), room('кухне')]),
    stationRoom: null,
    catalog: baseCatalog(),
    state: () => null,
    now: NOW,
    ...over,
  });

// ---------- policy: позитив и границы ----------

test('off по умолчанию: без правил фраза «свет на кухне» уходит в основной путь', () => {
  const d = run({});
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('привязка резолвит фразу в подтверждённую лампу с её фактической комнатой', () => {
  const d = run({ bindings: [BINDING] });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, BOUND_ID);
  assert.equal(d.room, 'Гостиная', 'фактическая каталожная комната, не логическая из фразы');
  assert.equal(d.via, 'confirmed_binding');
  assert.match(d.text, /Кухня/);
  assert.match(d.text, /Гостиная/);
  assert.match(d.text, /не отправлена/);
});

test('no-op по привязке — только по свежему состоянию; просроченное/неизвестное → planned', () => {
  const fresh = run({ bindings: [BINDING], state: (id) => (id === BOUND_ID ? { on: false, at: NOW - 1000 } : null) });
  assert.equal(fresh.outcome, 'no_op');
  assert.equal(fresh.via, 'confirmed_binding');
  assert.match(fresh.text, /уже выключен/);

  const stale = run({ bindings: [BINDING], state: (id) => (id === BOUND_ID ? { on: false, at: NOW - 6 * 60_000 } : null) });
  assert.equal(stale.outcome, 'planned', 'no-op не возникает от просроченного state');
  assert.match(stale.text, /не отправлена/);

  const unknown = run({ bindings: [BINDING], state: () => null });
  assert.equal(unknown.outcome, 'planned', 'неизвестное состояние — не подтверждение');
});

test('конфликт с реальным кандидатом в логической комнате — уточнение без действия', () => {
  const catalog = baseCatalog();
  catalog.devices.push({ id: 'light-kitchen-real', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true });
  const d = run({ catalog, bindings: [BINDING] });
  assert.equal(d.kind, 'clarify', 'привязка молча не перехватывает реального кандидата');
  assert.equal(d.deviceId, undefined, 'действия нет');
  assert.equal(d.pending.candidates.length, 2);
  assert.deepEqual(
    d.pending.candidates.map((c) => c.id).sort(),
    [BOUND_ID, 'light-kitchen-real'].sort(),
  );
  assert.match(d.question, /Где выключить свет/);
  // Ответ на уточнение различает кандидатов: комната лампы — её фактическая «Гостиная».
  assert.equal(resolveClarificationReply(d.pending, 'в гостиной')?.id, BOUND_ID);
  assert.equal(resolveClarificationReply(d.pending, 'кухня')?.id, 'light-kitchen-real');
});

test('конфликт с двумя реальными кандидатами — уточнение среди всех', () => {
  const catalog = baseCatalog();
  catalog.devices.push(
    { id: 'light-kitchen-real', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-kitchen-2', name: 'Подсветка', aliases: ['подсветка'], room: 'Кухня', canPower: true },
  );
  const d = run({ catalog, bindings: [BINDING] });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.pending.candidates.length, 3);
});

test('невалидный тип цели (без питания) — уточнение без действия', () => {
  const catalog = baseCatalog();
  catalog.devices.push({ id: 'sensor-kitchen-01', name: 'Датчик кухни', aliases: ['датчик'], room: 'Кухня', canPower: false });
  const d = run({ catalog, bindings: [{ type: 'light', room: 'кухня', deviceId: 'sensor-kitchen-01' }] });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.deviceId, undefined);
  assert.match(d.question, /не сработала/);
  assert.match(d.question, /не поддерживает включение и выключение/);
});

test('цель-группа — уточнение без действия', () => {
  const catalog = baseCatalog();
  catalog.devices.push({ id: 'group:kitchen-lights', name: 'Кухня группа', aliases: ['кухня группа'], room: 'Кухня', canPower: true });
  const d = run({ catalog, bindings: [{ type: 'light', room: 'кухня', deviceId: 'group:kitchen-lights' }] });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.deviceId, undefined);
  assert.match(d.question, /группа устройств/);
});

test('удалённая цель — уточнение без действия', () => {
  const d = run({ bindings: [{ type: 'light', room: 'кухня', deviceId: 'lamp-deleted-99' }] });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.deviceId, undefined);
  assert.match(d.question, /не найдено в каталоге/);
});

test('нет глобальной догадки по имени: другой тип устройства привязку не активирует', () => {
  const d = run({
    text: 'включи телевизор на кухне',
    predictions: pred('turn_on', [dev('телевизор'), room('кухне')]),
    bindings: [BINDING],
  });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('другая логическая комната привязки не срабатывает', () => {
  const d = run({ bindings: [{ type: 'light', room: 'спальня', deviceId: BOUND_ID }] });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('комната станции привязку не активирует — правило про формулировку фразы', () => {
  const d = run({
    text: 'выключи свет',
    predictions: pred('turn_off', [dev('свет')]),
    stationRoom: 'Кухня',
    bindings: [BINDING],
  });
  // В Кухне света нет, привязка без явной комнаты в фразе молчит.
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('защиты перед мутациями идут раньше привязки: отрицание — passthrough', () => {
  const d = run({
    text: 'не выключай свет на кухне',
    bindings: [BINDING],
  });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'negation']);
});

test('точная фраза «подсветка мха» резолвит лампу без комнаты в команде', () => {
  const catalog = baseCatalog();
  catalog.rooms.push('Ванная', 'Коридор');
  catalog.devices.push(
    { id: 'pano', name: 'Пано', aliases: ['пано'], room: 'Коридор', canPower: true },
    { id: 'bath', name: 'Подсветка ванны', aliases: ['подсветка ванны', 'подсветка'], room: 'Ванная', canPower: true },
  );
  const bindings = [{ type: 'light', room: '', phrase: 'подсветка мха', deviceId: 'pano' }];
  const d = run({
    text: 'включи подсветку мха',
    predictions: pred('turn_on', [dev('подсветку'), dev('мха')]),
    catalog,
    bindings,
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'pano');
  assert.equal(d.via, 'confirmed_binding');
});

test('голое «подсветка» точную фразу «подсветка мха» не активирует', () => {
  const catalog = baseCatalog();
  catalog.rooms.push('Ванная');
  catalog.devices.push(
    { id: 'pano', name: 'Пано', aliases: ['пано'], room: 'Коридор', canPower: true },
    { id: 'bath', name: 'Подсветка ванны', aliases: ['подсветка'], room: 'Ванная', canPower: true },
  );
  const bindings = [{ type: 'light', room: '', phrase: 'подсветка мха', deviceId: 'pano' }];
  const d = run({
    text: 'включи подсветку',
    predictions: pred('turn_on', [dev('подсветку')]),
    catalog,
    bindings,
  });
  // «подсветка» — канонический синоним «свет», поэтому без точной фразы
  // правило Пано молчит и цель выбирается обычным путём, не привязкой.
  assert.notEqual(d.deviceId, 'pano');
  assert.notEqual(d.via, 'confirmed_binding');
});

test('фраза «пано» резолвится даже если модель не поставила слот устройства', () => {
  const catalog = baseCatalog();
  catalog.devices.push({ id: 'pano', name: 'Пано', aliases: ['пано'], room: 'Коридор', canPower: true });
  const d = run({
    text: 'включи пано',
    predictions: pred('activate', [], 0.7),
    catalog,
    bindings: [{ type: 'light', room: '', phrase: 'пано', deviceId: 'pano' }],
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'pano');
  assert.equal(d.via, 'confirmed_binding');
});

test('логическая комната привязки вне каталога — честный ответ, без действия', () => {
  const catalog = baseCatalog();
  catalog.rooms = ['Гостиная', 'Спальня']; // «Кухни» как комнаты нет
  const d = run({ catalog, bindings: [BINDING] });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'no_op');
  assert.match(d.text, /не нашла/);
});

// ---------- загрузчик файла привязок ----------

test('loadConfirmedBindings: без файла — пусто; битая схема — ошибка конфига', () => {
  assert.deepEqual(loadConfirmedBindings(''), []);
  assert.deepEqual(loadConfirmedBindings('/nonexistent/alfred-bindings.json'), []);

  const dir = mkdtempSync(join(tmpdir(), 'alfred-bindings-'));
  try {
    const file = join(dir, 'bindings.json');
    writeFileSync(file, JSON.stringify([{ type: 'light', room: 'кухня', deviceId: BOUND_ID }]));
    assert.deepEqual(loadConfirmedBindings(file), [BINDING]);

    writeFileSync(file, JSON.stringify([{ type: 'light', room: '', phrase: 'пано', deviceId: BOUND_ID }]));
    assert.deepEqual(loadConfirmedBindings(file), [{ type: 'light', room: '', phrase: 'пано', deviceId: BOUND_ID }]);

    writeFileSync(file, JSON.stringify([{ type: 'light', phrase: '  ', deviceId: BOUND_ID }]));
    assert.throws(() => loadConfirmedBindings(file), /phrase/);

    writeFileSync(file, JSON.stringify([{ type: 'tv', room: 'кухня', deviceId: BOUND_ID }]));
    assert.throws(() => loadConfirmedBindings(file), /type must be "light"/);

    writeFileSync(file, JSON.stringify([{ type: 'light', room: 'кухня' }]));
    assert.throws(() => loadConfirmedBindings(file), /deviceId/);

    writeFileSync(file, JSON.stringify({ type: 'light' }));
    assert.throws(() => loadConfirmedBindings(file), /JSON array/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- реальная NLU-фраза через ONNX-модель ----------

const hasModel = modelAvailable();

test(
  'реальная фраза «выключи свет на кухне» → привязка; слоты НЕ проставляются вручную',
  { skip: !hasModel && 'модель alfred-1 недоступна (ALFRED_MODEL_DIR)' },
  async () => {
    const engine = await getEngine();
    assert.ok(engine, 'engine загрузился');

    for (const text of ['выключи свет на кухне', 'включи свет на кухне', 'погаси свет на кухне']) {
      const predictions = await engine.predict(text); // реальная NLU-разметка
      assert.equal(predictions.length, 1, `${text}: один сегмент`);
      const p = predictions[0];
      assert.ok(['turn_on', 'turn_off'].includes(p.action), `${text}: action ${p.action}`);
      assert.ok(
        p.slots.some((s) => s.entity === 'device' && normalizeDevice(s.value) === 'свет'),
        `${text}: реальный слот device=свет (${JSON.stringify(p.slots)})`,
      );
      assert.ok(
        p.slots.some((s) => s.entity === 'room' && normalizeRoom(s.value) === 'кухня'),
        `${text}: реальный слот room=кухня (${JSON.stringify(p.slots)})`,
      );
      const d = decide({
        text,
        predictions,
        stationRoom: null,
        catalog: baseCatalog(),
        state: () => null,
        now: NOW,
        bindings: [BINDING],
      });
      assert.equal(d.kind, 'answer', text);
      assert.equal(d.outcome, 'planned', text);
      assert.equal(d.deviceId, BOUND_ID, text);
      assert.equal(d.room, 'Гостиная', `${text}: фактическая комната`);
      assert.equal(d.via, 'confirmed_binding', text);
    }
  },
);

test(
  'реальная фраза: конфликт и чужой тип — без действия',
  { skip: !hasModel && 'модель alfred-1 недоступна (ALFRED_MODEL_DIR)' },
  async () => {
    const engine = await getEngine();
    const catalog = baseCatalog();
    catalog.devices.push({ id: 'light-kitchen-real', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true });

    const conflict = decide({
      text: 'выключи свет на кухне',
      predictions: await engine.predict('выключи свет на кухне'),
      stationRoom: null,
      catalog,
      state: () => null,
      now: NOW,
      bindings: [BINDING],
    });
    assert.equal(conflict.kind, 'clarify');
    assert.equal(conflict.pending.candidates.length, 2);

    const wrongType = decide({
      text: 'включи телевизор на кухне',
      predictions: await engine.predict('включи телевизор на кухне'),
      stationRoom: null,
      catalog: baseCatalog(),
      state: () => null,
      now: NOW,
      bindings: [BINDING],
    });
    assert.deepEqual([wrongType.kind, wrongType.reason], ['passthrough', 'device_not_in_catalog']);
  },
);

// ---------- сервисный уровень: dry_run, проводка bindings и audit ----------

const station = (device, room = null, mode = 'dry_run') => ({
  id: 2000 + Math.abs([...device].reduce((a, c) => a + c.charCodeAt(0), 0)),
  device,
  key_hash: null,
  agent_id: null,
  name: null,
  room,
  alfred_mode: mode,
  created_at: 0,
  updated_at: 0,
});

test('dry_run: привязка через сервис — ответ с фактической комнатой, via в audit', async () => {
  const st = station('svc-binding', null, 'dry_run');
  const r = await alfredHandle(
    { station: st, text: 'выключи свет на кухне' },
    {
      predict: async () => pred('turn_off', [dev('свет'), room('кухне')]),
      catalog: baseCatalog(),
      state: () => null,
      now: () => NOW,
      bindings: [BINDING],
    },
  );
  assert.equal(r.handled, true);
  assert.equal(r.decision.deviceId, BOUND_ID);
  assert.match(r.text, /Кухня/);
  assert.match(r.text, /Гостиная/);
  assert.match(r.text, /не отправлена/);
  const meta = JSON.parse(
    db.prepare("select meta from audit where event='alfred.decision' order by id desc limit 1").get().meta,
  );
  assert.equal(meta.decision, 'answer');
  assert.equal(meta.outcome, 'planned');
  assert.equal(meta.via, 'confirmed_binding');
});

test('dry_run: без deps.bindings и без файла — правила выключены (прежнее поведение)', async () => {
  const st = station('svc-nobinding', null, 'dry_run');
  const r = await alfredHandle(
    { station: st, text: 'выключи свет на кухне' },
    {
      predict: async () => pred('turn_off', [dev('свет'), room('кухне')]),
      catalog: baseCatalog(),
      state: () => null,
      now: () => NOW,
      // bindings не переданы; env ALFRED_CONFIRMED_BINDINGS_FILE не задан
    },
  );
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'device_not_in_catalog');
});
