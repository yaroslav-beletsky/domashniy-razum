import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// Различение световых целей на станции «Кабинет» (владелец, 26.11.2026).
// Рядом со станцией .48 теперь ДВЕ световые цели:
//  - лампа «Свет» в Кабинете (новая room-привязка «кабинет», локальный zigbee);
//  - «Пано» в Коридоре 2 этажа (room-привязка «коридор» + фразовые
//    «пано»/«мха»/«подсветка мха»/«мох»).
// Три команды — три РАЗНЫХ механизма резолва, и они не должны путаться:
//  1) «выключи свет» без комнаты → каталог по комнате станции → лампа Кабинета
//     (фразовой привязки «свет» нет — глобального перехвата фразы нет);
//  2) «выключи подсветку мха» → ТОЧНАЯ фразовая привязка (до слотов):
//     phraseKey «подсветк мха» ≠ «свет»; каноническое «подсветка»→«свет»
//     не уводит фразу с «мхой» в кабинет;
//  3) «выключи свет в коридоре» → room-привязка «коридор» → Пано.
// «выключи свет в кабинете» → room-привязка «кабинет»: цель привязки =
// единственный реальный кандидат каталога → исполнение без уточнения.
// Станция «Детская» (в каталоге два «света») — уточнение без мутации:
// кабинетная привязка на другие станции не подтекает.
// Каталог и список комнат зеркалят прод (есть и «Коридор», и «Коридор
// второй этаж» — проверка комнаты в policy:355 проходит до привязки).

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-targets-'));
const bindingsPath = path.join(dir, 'alfred-bindings.json');
// Прод-структура привязок + новая запись «кабинет» (стиль сохранён, id
// синтетические; прод-лампа — 74b345f7-2492-4a8c-9415-125d4156cd79).
fs.writeFileSync(
  bindingsPath,
  JSON.stringify([
    { type: 'light', room: 'кухня', deviceId: 'lamp-kitchen' },
    { type: 'light', room: 'коридор', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'пано', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'мха', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'подсветка мха', deviceId: 'pano-corridor' },
    { type: 'light', room: '', phrase: 'мох', deviceId: 'pano-corridor' },
    { type: 'light', room: 'кабинет', deviceId: 'lamp-office' },
  ]),
);
process.env.ALFRED_CONFIRMED_BINDINGS_FILE = bindingsPath;

const { alfredHandle, _setAlfredDepsForTests } = await import('../dist/alfred/service.js');
const { AlfredLiveExecutor, _setLiveExecutorForTests } = await import('../dist/alfred/live.js');
const { decide } = await import('../dist/alfred/policy.js');

const CATALOG = () => ({
  rooms: ['Кабинет', 'Коридор', 'Коридор второй этаж', 'Гостиная', 'Детская', 'Кухня'],
  devices: [
    { id: 'lamp-office', name: 'Свет', aliases: [], room: 'Кабинет', canPower: true },
    { id: 'cond-office', name: 'Кондиционер', aliases: [], room: 'Кабинет', canPower: true },
    { id: 'pano-corridor', name: 'Пано', aliases: ['подсветка мха', 'мох'], room: 'Коридор второй этаж', canPower: true },
    { id: 'lamp-kitchen', name: 'Кухня', aliases: [], room: 'Гостиная', canPower: true },
    { id: 'child-main', name: 'Основной свет', aliases: [], room: 'Детская', canPower: true },
    { id: 'child-extra', name: 'Дополнительный свет', aliases: [], room: 'Детская', canPower: true },
  ],
});
const BINDINGS = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));

const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value) => ({ entity: 'device', value, confidence: 0.98 });
const roomSlot = (value) => ({ entity: 'room', value, confidence: 0.98 });
const NOW = 1_700_000_000_000;

const runPolicy = (over = {}) =>
  decide({
    text: 'выключи свет',
    predictions: pred('turn_off', [dev('свет')]),
    stationRoom: 'Кабинет',
    catalog: CATALOG(),
    state: () => null,
    now: NOW,
    bindings: BINDINGS,
    ...over,
  });

// ---------- policy: различение трёх механизмов ----------

test('«выключи свет» без комнаты → лампа Кабинета (каталог по комнате станции), не Пано', () => {
  const d = runPolicy();
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'lamp-office', 'цель — лампа Кабинета, не Пано');
});

test('«выключи подсветку мха» → Пано по фразовой привязке даже при слоте «свет» (каноника не уводит в кабинет)', () => {
  // Адверсариальный слот: DEVICE_CANONICAL «подсветка»→«свет» мог бы
  // резолвить в лампу Кабинета — фразовая привязка срабатывает РАНЬШЕ слотов.
  const d = runPolicy({ text: 'выключи подсветку мха', predictions: pred('turn_off', [dev('свет')]) });
  assert.equal(d.deviceId, 'pano-corridor');
  assert.equal(d.via, 'confirmed_binding');
});

test('«выключи подсветку мха» с реалистичным слотом → Пано', () => {
  const d = runPolicy({ text: 'выключи подсветку мха', predictions: pred('turn_off', [dev('подсветка мха')]) });
  assert.equal(d.deviceId, 'pano-corridor');
});

test('«выключи мох» → Пано по фразовой привязке', () => {
  const d = runPolicy({ text: 'выключи мох', predictions: pred('turn_off', [dev('мох')]) });
  assert.equal(d.deviceId, 'pano-corridor');
});

test('«выключи свет в коридоре» → Пано по room-привязке «коридор»', () => {
  const d = runPolicy({
    text: 'выключи свет в коридоре',
    predictions: pred('turn_off', [dev('свет'), roomSlot('коридоре')]),
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'pano-corridor', 'цель — Пано, не лампа Кабинета');
  assert.equal(d.via, 'confirmed_binding');
});

test('«выключи свет в кабинете» → лампа Кабинета без уточнения (цель привязки = единственный реальный кандидат)', () => {
  const d = runPolicy({
    text: 'выключи свет в кабинете',
    predictions: pred('turn_off', [dev('свет'), roomSlot('кабинете')]),
  });
  assert.equal(d.kind, 'answer', 'не clarify: уточнять не о чем');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'lamp-office');
  assert.equal(d.via, 'confirmed_binding');
});

test('конфликт остаётся: в кабинете ДРУГОЙ реальный «свет» помимо цели привязки → уточнение', () => {
  const catalog = CATALOG();
  catalog.devices.push({ id: 'lamp-office-2', name: 'Настольная лампа', aliases: ['настольная'], room: 'Кабинет', canPower: true });
  const d = runPolicy({
    catalog,
    text: 'выключи свет в кабинете',
    predictions: pred('turn_off', [dev('свет'), roomSlot('кабинете')]),
  });
  assert.equal(d.kind, 'clarify', 'несколько реальных кандидатов — без действия');
  assert.equal(d.deviceId, undefined);
  assert.deepEqual(
    d.pending.candidates.map((c) => c.id).sort(),
    ['lamp-office', 'lamp-office-2'],
  );
});

test('станция «Детская»: «выключи свет» — два кандидата → уточнение, кабинет не подтекает', () => {
  const d = runPolicy({ stationRoom: 'Детская' });
  assert.equal(d.kind, 'clarify');
  assert.equal(d.deviceId, undefined);
  assert.deepEqual(
    d.pending.candidates.map((c) => c.id).sort(),
    ['child-extra', 'child-main'],
  );
});

// ---------- service: live-исполнение с файлом привязок (как в проде) ----------

// Новый экземпляр на тест: confirmed-кэш/last_target не переносятся.
const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive() {
  const executeInputs = [];
  const actionCalls = [];
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: ['st-48-x', 'st-79-x'],
      devices: ['lamp-office', 'pano-corridor', 'lamp-kitchen'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 60,
      readbackBudgetMs: 120,
      readbackAttempts: 2,
      readbackBackoffMs: 10,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
    },
    action: async (id, onOff) => {
      actionCalls.push([id, onOff]);
      return { accepted: true, unreachable: false };
    },
    readback: async () => ({ on: actionCalls.at(-1)?.[1] === 'on', offline: false, at: Date.now() }),
  }));
  const origExecute = live.execute.bind(live);
  live.execute = async (input) => {
    executeInputs.push(input);
    return origExecute(input);
  };
  _setLiveExecutorForTests(live);
  return { executeInputs, actionCalls };
}

let predictMap = {};
_setAlfredDepsForTests({
  predict: async (text) => predictMap[text] ?? [],
  catalog: CATALOG(),
  state: () => null,
  now: () => Date.now(),
});

const st48 = { id: 48, device: 'st-48-x', key_hash: null, agent_id: null, name: null, room: 'Кабинет', alfred_mode: 'live', created_at: 0, updated_at: 0 };
const st79 = { ...st48, id: 79, device: 'st-79-x', room: 'Детская' };

test('live: «выключи свет» исполняет лампу Кабинета', async () => {
  predictMap = { 'выключи свет': pred('turn_off', [dev('свет')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'выключи свет' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Выключила');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(executeInputs.length, 1);
  assert.equal(executeInputs[0].deviceId, 'lamp-office');
  assert.equal(executeInputs[0].action, 'turn_off');
});

test('live: «включи свет» исполняет лампу Кабинета (turn_on)', async () => {
  predictMap = { 'включи свет': pred('turn_on', [dev('свет')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'включи свет' });
  assert.equal(r.text, 'Включаю');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(executeInputs[0].deviceId, 'lamp-office');
  assert.equal(executeInputs[0].action, 'turn_on');
});

test('live: «выключи подсветку мха» исполняет Пано, не лампу Кабинета', async () => {
  predictMap = { 'выключи подсветку мха': pred('turn_off', [dev('подсветка мха')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'выключи подсветку мха' });
  assert.equal(r.text, 'Выключила');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(executeInputs.length, 1);
  assert.equal(executeInputs[0].deviceId, 'pano-corridor');
});

test('live: «включи подсветку мха» → Пано (turn_on)', async () => {
  predictMap = { 'включи подсветку мха': pred('turn_on', [dev('подсветка мха')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'включи подсветку мха' });
  assert.equal(r.text, 'Включаю');
  assert.equal(executeInputs[0].deviceId, 'pano-corridor');
  assert.equal(executeInputs[0].action, 'turn_on');
});

test('live: «выключи свет в коридоре» исполняет Пано (room-привязка)', async () => {
  predictMap = { 'выключи свет в коридоре': pred('turn_off', [dev('свет'), roomSlot('коридоре')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'выключи свет в коридоре' });
  assert.equal(r.text, 'Выключила');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(executeInputs.length, 1);
  assert.equal(executeInputs[0].deviceId, 'pano-corridor');
});

test('live: «включи свет в кабинете» исполняет лампу Кабинета без уточнения', async () => {
  predictMap = { 'включи свет в кабинете': pred('turn_on', [dev('свет'), roomSlot('кабинете')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'включи свет в кабинете' });
  assert.equal(r.text, 'Включаю');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(executeInputs[0].deviceId, 'lamp-office');
  assert.equal(executeInputs[0].action, 'turn_on');
});

test('live: станция «Детская», «выключи свет» — уточнение, мутации нет', async () => {
  predictMap = { 'выключи свет': pred('turn_off', [dev('свет')]) };
  const { executeInputs } = makeLive();
  const r = await alfredHandle({ station: st79, text: 'выключи свет' });
  assert.equal(r.handled, true);
  assert.equal(r.decision.kind, 'clarify');
  assert.equal(executeInputs.length, 0, 'мутации нет — уточнение');
});

// ---------- NLU-инверсия action: глагол в тексте авторитетнее модели ----------

test('NLU-инверсия: «выключи свет в кабинете» при NLU turn_on → turn_off (глагол авторитетнее)', () => {
  // Инцидент 26.11.2026: action-голова модели на заглавной букве ASR давала
  // turn_on для «выключи …» — исполнялось обратное. Гвард: императив в начале
  // текста перекрывает action предсказания.
  const d = runPolicy({
    text: 'выключи свет в кабинете',
    predictions: pred('turn_on', [dev('свет'), roomSlot('кабинете')]),
  });
  assert.equal(d.kind, 'answer');
  assert.equal(d.outcome, 'planned');
  assert.equal(d.deviceId, 'lamp-office');
  assert.equal(d.action, 'turn_off', 'действие из текста, не из NLU');
});

test('NLU-инверсия: «включи свет» при NLU turn_off → turn_on', () => {
  const d = runPolicy({ text: 'включи свет', predictions: pred('turn_off', [dev('свет')]) });
  assert.equal(d.kind, 'answer');
  assert.equal(d.deviceId, 'lamp-office');
  assert.equal(d.action, 'turn_on');
});

test('live: NLU-инверсия — «выключи свет» физически исполняет off, не on', async () => {
  predictMap = { 'выключи свет': pred('turn_on', [dev('свет')]) };
  const { actionCalls } = makeLive();
  const r = await alfredHandle({ station: st48, text: 'выключи свет' });
  assert.equal(r.text, 'Выключила');
  assert.equal(r.decision.outcome, 'executed');
  assert.equal(actionCalls.length, 1);
  assert.equal(actionCalls[0][0], 'lamp-office');
  assert.equal(actionCalls[0][1], 'off', 'в мутацию ушло off, не инвертированный on');
});

test.after(() => {
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
