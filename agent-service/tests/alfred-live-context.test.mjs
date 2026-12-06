import test from 'node:test';
import assert from 'node:assert/strict';
import { alfredHandle, _setAlfredDepsForTests } from '../dist/alfred/service.js';
import { AlfredLiveExecutor, _setLiveExecutorForTests, LIVE_TEXT } from '../dist/alfred/live.js';

/**
 * Live-контекст станции и отрицания.
 *
 * 1) lastTarget: после разрешённой команды («включи свет на кухне») станция
 *    помнит цель (устройство+действие, голосовая метка, TTL ~8 мин — окно
 *    владельца 5–10 минут); «выключи»/«включи» без объекта применяются к
 *    ней С ОЗВУЧКОЙ цели («Выключила свет в комнате «Кухня»» — тут комната
 *    в метке законна: «Свет» есть и в Гостиной, без комнаты непонятно).
 *    Метка уникального предмета — короткая («Выключила мох»). Сначала одна
 *    короткая попытка чтения
 *    (probe, потолок — readback-бюджет): читается — no-op/POST по факту
 *    состояния; не читается — POST известной лампе всё равно, ответ честный
 *    по исходу readback, без выдуманного успеха. Сброс контекста — только
 *    явная смена комнаты, неоднозначность и протухание TTL; недоступный
 *    readback (unavailable/unconfirmed) цель НЕ сбрасывает. Повтор того же
 *    действия в пределах pending не шлётся (не двоим POST при неизвестном
 *    исходе), противоположное действие — новое намерение, оно проходит.
 * 2) Отрицание без мутации — фиксированные «Не включаю»/«Не выключаю»:
 *    и текстовый guard («не включай свет», «не надо включать»), и модельные
 *    negate_on/negate_off (раньше уходили с reason action:negate_* в раннер).
 *    Fail-closed: POST при отрицании не отправляется никогда.
 */

const NOW = 1_700_000_000_000;

const catalog = {
  rooms: ['Кухня', 'Гостиная', 'Спальня'],
  devices: [
    { id: 'light-kitchen', name: 'Свет', aliases: ['свет'], room: 'Кухня', canPower: true },
    { id: 'light-living', name: 'Свет', aliases: ['свет'], room: 'Гостиная', canPower: true },
  ],
};

const station = (device, room = null, mode = 'live') => ({
  id: 3000 + Math.abs([...device].reduce((a, c) => a + c.charCodeAt(0), 0)),
  device,
  key_hash: null,
  agent_id: null,
  name: null,
  room,
  alfred_mode: mode,
  created_at: 0,
  updated_at: 0,
});

const pred = (action, slots = [], confidence = 0.97) => [{ action, slots, confidence }];
const dev = (value, confidence = 0.98) => ({ entity: 'device', value, confidence });
const roomSlot = (value) => ({ entity: 'room', value, confidence: 0.98 });

/** Исполнитель с spy-зависимостями и управляемым временем. */
const {withMockHa} = await import('./alfred-ha-fixture.mjs');

function makeLive(over = {}) {
  const calls = { action: [], readback: 0 };
  const state = { t: NOW, lastOnOff: null };
  const live = new AlfredLiveExecutor(withMockHa({
    cfg: {
      stations: ['svc-live'],
      devices: ['light-kitchen'],
      actionTimeoutMs: 100,
      readbackTimeoutMs: 100,
      pendingTtlMs: 10_000,
      stateTtlMs: 300_000,
      ...over.cfg,
    },
    now: () => state.t,
    action: over.action ?? (async (id, onOff) => {
      calls.action.push([id, onOff]);
      state.lastOnOff = onOff;
      return { accepted: true, unreachable: false };
    }),
    readback: over.readback ?? (async () => {
      calls.readback++;
      return { on: state.lastOnOff === 'on', offline: false, at: state.t };
    }),
    auditFn: () => {},
  }));
  return { live, calls, state };
}

/**
 * predict по тексту фразы: голое «включи»/«выключи» — без слота устройства
 * (no_device), «включи/выключи свет» — со слотом (обычное разрешение цели).
 */
const switchPredict = async (t) => {
  const bare = !t.includes('свет');
  if (t.includes('выключ')) return bare ? pred('turn_off', []) : pred('turn_off', [dev('свет')]);
  return bare ? pred('turn_on', []) : pred('turn_on', [dev('свет')]);
};

function setup(liveOver = {}, depsOver = {}) {
  const ctx = makeLive(liveOver);
  _setLiveExecutorForTests(ctx.live);
  _setAlfredDepsForTests({
    predict: switchPredict,
    catalog,
    state: () => null,
    now: () => ctx.state.t,
    ...depsOver,
  });
  return ctx;
}

test.afterEach(() => {
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
});

// ---------- lastTarget: применение ----------

test('lastTarget: «выключи» после «включи свет» применяется к цели станции', async () => {
  const { calls } = setup();
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r1.text, 'Включаю');
  const r2 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r2.handled, true);
  assert.equal(r2.text, 'Выключила свет в комнате «Кухня»');
  assert.equal(r2.decision.outcome, 'executed');
  assert.equal(r2.decision.via, 'last_target');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

test('lastTarget: цепочка on→off→off→on; повтор без смены состояния — no-op, второго POST нет', async () => {
  const { calls } = setup();
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'включи свет' })).text, 'Включаю');
  assert.equal((await alfredHandle({ station: st, text: 'выключи' })).text, 'Выключила свет в комнате «Кухня»');
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.text, 'Уже выключена');
  assert.equal(r3.decision.outcome, 'no_op');
  assert.equal(calls.action.length, 2, 'повторное «выключи» — без POST');
  assert.equal((await alfredHandle({ station: st, text: 'включи' })).text, 'Включила свет в комнате «Кухня»');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off'], ['light-kitchen', 'on']]);
});

test('lastTarget: «включи» после «выключи свет» — тоже применяется', async () => {
  const { calls } = setup();
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'выключи свет' })).text, 'Выключила');
  const r = await alfredHandle({ station: st, text: 'включи' });
  assert.equal(r.text, 'Включила свет в комнате «Кухня»');
  assert.equal(r.decision.via, 'last_target');
  assert.deepEqual(calls.action, [['light-kitchen', 'off'], ['light-kitchen', 'on']]);
});

// ---------- lastTarget: границы ----------

test('lastTarget: «выключи» без предшествующей команды — прежний раннер', async () => {
  const { calls } = setup();
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'выключи' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'no_device');
  assert.equal(calls.action.length, 0);
});

test('lastTarget: TTL ~8 мин истёк — прежний раннер', async () => {
  const { calls, state } = setup();
  const st = station('svc-live', 'Кухня');
  await alfredHandle({ station: st, text: 'включи свет' });
  state.t = NOW + 481_000; // lastTargetTtlMs по умолчанию 480_000 (окно 5–10 мин)
  const r = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'no_device');
  assert.equal(calls.action.length, 1, 'второго POST нет');
});

test('lastTarget: протухший кэш цель не сбрасывает — probe читает состояние, команда исполняется', async () => {
  const { calls, state } = setup({ cfg: { stateTtlMs: 1_000 } });
  const st = station('svc-live', 'Кухня');
  await alfredHandle({ station: st, text: 'включи свет' });
  state.t = NOW + 2_000; // lastTarget свежий (8 мин), но подтверждённый кэш протух
  const r = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Выключила свет в комнате «Кухня»');
  assert.equal(r.decision.via, 'last_target');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

test('lastTarget: неподтверждённая мутация — следующая «выключи» всё равно шлёт POST (не дубль)', async () => {
  const { calls } = setup({ readback: async () => ({ on: null, offline: false, at: NOW }) });
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r1.decision.outcome, 'unconfirmed');
  const r2 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r2.handled, true);
  assert.equal(r2.text, 'Команду отправила, но результат не подтверждён.');
  assert.equal(r2.decision.outcome, 'unconfirmed');
  assert.equal(r2.decision.via, 'last_target');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

test('lastTarget: неоднозначность (уточнение комнаты) — сброс контекста', async () => {
  const { calls } = setup({}, {
    predict: async (t) => {
      if (t.includes('выключ')) return pred('turn_off', []);
      if (t.includes('кухн')) return pred('turn_on', [dev('свет'), roomSlot('кухне')]);
      return pred('turn_on', [dev('свет')]);
    },
  });
  const st = station('svc-live', null);
  const r1 = await alfredHandle({ station: st, text: 'включи свет на кухне' });
  assert.equal(r1.text, 'Включаю');
  const r2 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r2.text, LIVE_TEXT.clarify);
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.handled, false);
  assert.equal(r3.reason, 'no_device');
  assert.equal(calls.action.length, 1);
});

test('lastTarget: смена комнаты (цель не найдена) — сброс контекста', async () => {
  const { calls } = setup({}, {
    predict: async (t) => {
      if (t.includes('спальн')) return pred('turn_off', [dev('свет'), roomSlot('спальне')]);
      if (t.includes('выключ')) return pred('turn_off', []);
      return pred('turn_on', [dev('свет')]);
    },
  });
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'включи свет' })).text, 'Включаю');
  const r2 = await alfredHandle({ station: st, text: 'выключи свет в спальне' });
  assert.equal(r2.text, LIVE_TEXT.noTarget);
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.handled, false);
  assert.equal(r3.reason, 'no_device');
  assert.equal(calls.action.length, 1);
});

test('lastTarget: явная комната вне allowlist (раннер) — сброс контекста', async () => {
  const { calls } = setup({}, {
    predict: async (t) => {
      if (t.includes('гостин')) return pred('turn_on', [dev('свет'), roomSlot('гостиной')]);
      if (t.includes('выключ')) return pred('turn_off', []);
      return pred('turn_on', [dev('свет')]);
    },
  });
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'включи свет' })).text, 'Включаю');
  const r2 = await alfredHandle({ station: st, text: 'включи свет в гостиной' });
  assert.equal(r2.handled, false);
  assert.equal(r2.reason, 'live_device_not_allowed');
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.handled, false);
  assert.equal(r3.reason, 'no_device');
  assert.equal(calls.action.length, 1);
});

test('lastTarget: unavailable цель не сбрасывает — следующая «выключи» шлёт POST в известную лампу', async () => {
  let online = false;
  const ctx = setup({
    readback: async () => (online
      ? { on: ctx.state.lastOnOff === 'on', offline: false, at: ctx.state.t }
      : { on: null, offline: true, at: ctx.state.t }),
  });
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  assert.equal(r1.text, 'Устройство не отвечает.');
  assert.equal(r1.decision.outcome, 'unavailable');
  // Цель жива: короткая команда идёт той же лампе, POST отправляется.
  const r2 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r2.handled, true);
  assert.equal(r2.decision.via, 'last_target');
  assert.deepEqual(ctx.calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
  // Чтение восстановилось: лампа реально выключена прошлым POST — честный no-op.
  online = true;
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.text, 'Уже выключена');
  assert.equal(r3.decision.outcome, 'no_op');
  assert.equal(ctx.calls.action.length, 2, 'POST не дублируется');
});

test('lastTarget: висящее чтение обрезается бюджетом — честный текст, POST один, цель жива', async () => {
  const ctx = setup({
    cfg: { readbackTimeoutMs: 30, readbackBudgetMs: 80, readbackAttempts: 3, readbackBackoffMs: 5 },
    readback: async () => new Promise(() => {}), // чтение висит навсегда
  });
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'включи свет' });
  // POST прошёл, readback не уложился — честный текст без выдуманного успеха.
  assert.equal(r1.handled, true);
  assert.equal(['unconfirmed', 'unavailable'].includes(r1.decision.outcome), true);
  assert.equal(ctx.calls.action.length, 1, 'POST не двоится внутри одной команды');
  // Цель сохранена: короткая команда идёт той же лампе, противоположное
  // действие — не дубль, POST отправляется.
  const r2 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r2.handled, true);
  assert.equal(r2.decision.via, 'last_target');
  assert.deepEqual(ctx.calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

// ---------- отрицание без мутации ----------

test('negation: «не включай свет» — фиксированное «Не включаю», POST не шлём', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_on', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'не включай свет' });
  assert.equal(r.handled, true);
  assert.equal(r.mode, 'live');
  assert.equal(r.text, 'Не включаю');
  assert.equal(r.decision.outcome, 'no_op');
  assert.equal(calls.action.length, 0, 'fail-closed: мутации нет');
});

test('negation: «не выключай свет» — фиксированное «Не выключаю», POST не шлём', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_off', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'не выключай свет' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Не выключаю');
  assert.equal(calls.action.length, 0);
});

test('negation: «не включай» без устройства — тоже фиксированный ответ', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_on', []) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'не включай' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Не включаю');
  assert.equal(calls.action.length, 0);
});

test('negation: «не надо включать» и «свет не включай» — текстовый guard, «Не включаю»', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_on', [dev('свет')]) });
  const st = station('svc-live', 'Кухня');
  const r1 = await alfredHandle({ station: st, text: 'не надо включать' });
  assert.equal(r1.text, 'Не включаю');
  const r2 = await alfredHandle({ station: st, text: 'свет не включай' });
  assert.equal(r2.text, 'Не включаю');
  assert.equal(calls.action.length, 0);
});

test('negation: модель отвечает negate_on — «Не включаю», без раннера и POST', async () => {
  const { calls } = setup({}, { predict: async () => pred('negate_on', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'не включай свет' });
  assert.equal(r.handled, true);
  assert.equal(r.mode, 'live');
  assert.equal(r.text, 'Не включаю');
  assert.equal(r.decision.outcome, 'no_op');
  assert.equal(calls.action.length, 0, 'fail-closed: мутации нет');
});

test('negation: модель отвечает negate_off — «Не выключаю», без раннера и POST', async () => {
  const { calls } = setup({}, { predict: async () => pred('negate_off', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня'), text: 'не выключай свет' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Не выключаю');
  assert.equal(calls.action.length, 0);
});

test('negation: модельный negate_* в dry_run — прежний passthrough в раннер', async () => {
  const { calls } = setup({}, { predict: async () => pred('negate_on', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня', 'dry_run'), text: 'не включай свет' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'negation');
  assert.equal(calls.action.length, 0);
});

test('negation: отрицание не трогает lastTarget — следующее «выключи» применяется', async () => {
  const { calls } = setup({}, {
    predict: async (t) => {
      if (t.includes('не выключ')) return pred('turn_off', [dev('свет')]);
      if (t.includes('выключ')) return pred('turn_off', []);
      return pred('turn_on', [dev('свет')]);
    },
  });
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'включи свет' })).text, 'Включаю');
  assert.equal((await alfredHandle({ station: st, text: 'не выключай свет' })).text, 'Не выключаю');
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.text, 'Выключила свет в комнате «Кухня»');
  assert.equal(r3.decision.via, 'last_target');
  assert.deepEqual(calls.action, [['light-kitchen', 'on'], ['light-kitchen', 'off']]);
});

test('negation: отрицание с явной комнатой — сброс lastTarget (смена комнаты)', async () => {
  const { calls } = setup({}, {
    predict: async (t) => {
      if (t.includes('спальн')) return pred('turn_off', [dev('свет'), roomSlot('спальне')]);
      if (t.includes('выключ')) return pred('turn_off', []);
      return pred('turn_on', [dev('свет')]);
    },
  });
  const st = station('svc-live', 'Кухня');
  assert.equal((await alfredHandle({ station: st, text: 'включи свет' })).text, 'Включаю');
  assert.equal((await alfredHandle({ station: st, text: 'не выключай свет в спальне' })).text, 'Не выключаю');
  const r3 = await alfredHandle({ station: st, text: 'выключи' });
  assert.equal(r3.handled, false);
  assert.equal(r3.reason, 'no_device');
  assert.equal(calls.action.length, 1);
});

test('negation: dry_run не меняется — отрицание остаётся passthrough в раннер', async () => {
  const { calls } = setup({}, { predict: async () => pred('turn_off', [dev('свет')]) });
  const r = await alfredHandle({ station: station('svc-live', 'Кухня', 'dry_run'), text: 'не выключай свет' });
  assert.equal(r.handled, false);
  assert.equal(r.reason, 'negation');
  assert.equal(calls.action.length, 0);
});
