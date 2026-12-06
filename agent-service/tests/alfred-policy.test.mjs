import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decide,
  resolveClarificationReply,
  pendingExpired,
  normalizeRoom,
  normalizeDevice,
} from '../dist/alfred/policy.js';

// Синтетический каталог: свет в трёх комнатах, телевизор в одной.
const catalog = {
  rooms: ['Кухня', 'Гостиная', 'Спальня'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет', 'лампочка'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
    { id: 'light-bedroom', name: 'Свет', aliases: ['свет'], room: 'Спальня', canPower: true },
    { id: 'tv-living', name: 'Телевизор', aliases: ['телик'], room: 'Гостиная', canPower: true },
    { id: 'sensor-kitchen', name: 'Датчик', aliases: ['датчик'], room: 'Кухня', canPower: false },
  ],
};

const NOW = 1_700_000_000_000;
const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const room = (value) => ({ entity: 'room', value, confidence: 0.98 });
const noState = () => null;

const run = (over) =>
  decide({
    text: 'команда',
    predictions: pred('turn_on', [dev('свет')]),
    stationRoom: null,
    catalog,
    state: noState,
    now: NOW,
    ...over,
  });

test('явная комната в команде приоритетнее доверенной привязки станции', () => {
  const d = run({
    text: 'выключи свет в гостиной',
    predictions: pred('turn_off', [dev('свет'), room('гостиной')]),
    stationRoom: 'Кухня',
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'light-living');
  assert.equal(d.room, 'Гостиная');
});

test('без явной комнаты — комната станции; цель однозначна, не спрашиваем', () => {
  const d = run({ stationRoom: 'Кухня' });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'light-kitchen');
  assert.match(d.text, /Кухня/);
  assert.match(d.text, /не отправлена/);
});

test('цель однозначна без комнаты — не спрашиваем', () => {
  const d = run({ predictions: pred('turn_on', [dev('телевизор')]) });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'tv-living');
  assert.equal(d.room, 'Гостиная');
});

test('неоднозначность без привязки — уточнение с TTL на станцию', () => {
  const d = run({ text: 'включи свет' });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.pending.candidates.length, 3);
  assert.equal(d.pending.expiresAt, NOW + 90_000);
  assert.match(d.question, /Где включить свет/);
  assert.match(d.question, /Кухня/);
  assert.match(d.question, /Гостиная/);
  assert.match(d.question, /Спальня/);
});

test('низкая уверенность перед мутацией — passthrough', () => {
  const d = run({ predictions: pred('turn_on', [dev('свет')], 0.5) });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'low_confidence']);
});

test('мусорный слот (низкая уверенность) — passthrough', () => {
  const d = run({
    predictions: pred('turn_on', [{ entity: 'device', value: 'свет', confidence: 0.3 }]),
    stationRoom: 'Кухня',
  });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'low_slot_confidence']);
});

test('отрицание, вопрос, условие, multi-action — passthrough, мутации не планируются', () => {
  const cases = [
    ['не выключай свет', pred('turn_off', [dev('свет')]), 'negation'],
    ['выключи свет?', pred('turn_off', [dev('свет')]), 'question'],
    ['как включить свет', pred('turn_on', [dev('свет')]), 'question'],
    ['включи свет, если темно', pred('turn_on', [dev('свет'), { entity: 'condition', value: 'темно', confidence: 0.9 }]), 'condition'],
    ['включи свет когда вернусь', pred('turn_on', [dev('свет')]), 'condition'],
    ['включи свет и телевизор', [pred('turn_on', [dev('свет')])[0], pred('turn_on', [dev('телевизор')])[0]], 'multi_action'],
    // один action, но два device-слота — частичная мутация недопустима
    ['включи свет и телевизор', pred('turn_on', [dev('свет'), dev('телевизор')]), 'multi_device'],
  ];
  for (const [text, predictions, reason] of cases) {
    const d = run({ text, predictions, stationRoom: 'Кухня' });
    assert.equal(d.kind, 'passthrough', text);
    assert.equal(d.reason, reason, text);
  }
});

test('out_of_scope и неподдерживаемые действия — passthrough', () => {
  assert.equal(run({ predictions: pred('out_of_scope', []) }).reason, 'out_of_scope');
  assert.equal(run({ predictions: pred('set_value', [dev('свет')]) }).reason, 'action:set_value');
});

test('отрицания модели (negate_on/negate_off) — passthrough «negation» с действием, не action:negate_*', () => {
  const on = run({ text: 'не включай телевизор', predictions: pred('negate_on', [dev('телевизор')]) });
  assert.deepEqual([on.kind, on.reason, on.action], ['passthrough', 'negation', 'turn_on']);
  const off = run({ text: 'не выключай свет', predictions: pred('negate_off', [dev('свет')]) });
  assert.deepEqual([off.kind, off.reason, off.action], ['passthrough', 'negation', 'turn_off']);
  // Низкая уверенность отрицания — как обычно, в основной путь.
  const low = run({ text: 'не включай свет', predictions: pred('negate_on', [dev('свет')], 0.5) });
  assert.deepEqual([low.kind, low.reason], ['passthrough', 'low_confidence']);
});

test('неизвестная явная комната — честный ответ без мутации', () => {
  const d = run({ predictions: pred('turn_on', [dev('свет'), room('гараже')]) });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'no_op');
  assert.match(d.text, /Комнату «гараже» не нашла/);
});

test('устройство вне каталога — passthrough в основной путь', () => {
  const d = run({ predictions: pred('turn_on', [dev('пылесос')]) });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('датчик (не canPower) не считается целью', () => {
  const d = run({ predictions: pred('turn_on', [dev('датчик')]), stationRoom: 'Кухня' });
  assert.deepEqual([d.kind, d.reason], ['passthrough', 'device_not_in_catalog']);
});

test('свежее подтверждённое состояние совпадает — no-op «уже включено»', () => {
  const state = (id) => (id === 'light-kitchen' ? { on: true, at: NOW - 1000 } : null);
  const d = run({ stationRoom: 'Кухня', state });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'no_op');
  assert.match(d.text, /уже включён/);
  assert.doesNotMatch(d.text, /не отправлена/);
});

test('свежее состояние «выключен» при команде выключить — no-op', () => {
  const state = (id) => (id === 'light-kitchen' ? { on: false, at: NOW - 5000 } : null);
  const d = run({ text: 'выключи свет', predictions: pred('turn_off', [dev('свет')]), stationRoom: 'Кухня', state });
  assert.equal(d.outcome, 'no_op');
  assert.match(d.text, /уже выключен/);
});

test('устаревшее состояние не считается подтверждением — planned', () => {
  const state = (id) => (id === 'light-kitchen' ? { on: true, at: NOW - 6 * 60_000 } : null);
  const d = run({ stationRoom: 'Кухня', state });
  assert.equal(d.outcome, 'planned');
  assert.match(d.text, /не отправлена/);
});

test('неизвестное состояние — planned, не no-op', () => {
  const d = run({ stationRoom: 'Кухня', state: () => null });
  assert.equal(d.outcome, 'planned');
});

test('устройство без комнаты не матчится под фильтр комнаты', () => {
  const cat = {
    rooms: ['Кухня'],
    devices: [
      { id: 'x', name: 'Свет', aliases: ['свет'], room: null, canPower: true },
      { id: 'y', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    ],
  };
  const d = run({ catalog: cat, stationRoom: 'Кухня' });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'y');
});

test('разбор ответа на уточнение: комната, порядковое, номер, мимо', () => {
  const pending = {
    action: 'turn_on',
    deviceQuery: 'свет',
    candidates: [
      { id: 'a', name: 'Свет', room: 'Кухня' },
      { id: 'b', name: 'Свет', room: 'Гостиная' },
      { id: 'c', name: 'Свет', room: 'Спальня' },
    ],
    expiresAt: NOW + 90_000,
  };
  assert.equal(resolveClarificationReply(pending, 'в гостиной')?.id, 'b');
  assert.equal(resolveClarificationReply(pending, 'второй')?.id, 'b');
  assert.equal(resolveClarificationReply(pending, '2')?.id, 'b');
  assert.equal(resolveClarificationReply(pending, 'кухня')?.id, 'a');
  assert.equal(resolveClarificationReply(pending, 'балкон'), null);
  assert.equal(pendingExpired(pending, NOW + 89_000), false);
  assert.equal(pendingExpired(pending, NOW + 90_001), true);
});

test('нормализация комнат и устройств (падежи)', () => {
  assert.equal(normalizeRoom('на кухне'), 'кухня');
  assert.equal(normalizeRoom('гостиной'), 'гостиная');
  assert.equal(normalizeRoom('детскую'), 'детская');
  assert.equal(normalizeDevice('лампочку'), 'свет');
  assert.equal(normalizeDevice('телик'), 'телевизор');
});
