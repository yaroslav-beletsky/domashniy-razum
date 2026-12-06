import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchHome } from '../dist/home/dispatch.js';
import { safetyDenied } from '../dist/home/guard.js';

const catalog = {
  areas: [{ area_id: 'bath', name: 'Ванная' }, { area_id: 'living', name: 'Гостиная', aliases: ['Зал'] }],
  devices: [{ id: 'car', name: 'Машина' }, { id: 'ordinary', name_by_user: 'Розетка', area_id: 'living' }, { id: 'relay', name: 'Реле', area_id: 'living' }, { id: 'pendant', name_by_user: 'Люстра', area_id: 'living' }],
  entities: [
    { entity_id: 'switch.car_load', name: '开关', device_id: 'car', area_id: 'bath' },
    { entity_id: 'switch.load', name: '开关', device_id: 'ordinary' },
    { entity_id: 'switch.window', name: 'Розетка у окна', area_id: 'living' },
    { entity_id: 'switch.relay_a', name: 'Канал один', device_id: 'relay' },
    { entity_id: 'switch.relay_b', name: 'Канал два', device_id: 'relay' },
    { entity_id: 'light.fan', name: 'Вентилятор', area_id: 'bath' },
    { entity_id: 'light.pendant', device_id: 'pendant', aliases: ['Маяк'] },
    { entity_id: 'light.floor', name: 'Торшер', area_id: 'living' },
    { entity_id: 'cover.window', name: 'Штора', area_id: 'living' },
    { entity_id: 'sensor.temp', name: 'Термометр', area_id: 'living' },
    { entity_id: 'sensor.coords', name: 'Координаты', area_id: 'living' },
  ],
};
function fixture(temp = '0') {
  const rows = catalog.entities.map(e => ({ entity_id: e.entity_id, state: e.entity_id === 'sensor.temp' ? temp : e.entity_id.startsWith('cover.') ? 'closed' : 'off', attributes: e.entity_id === 'sensor.temp' ? { device_class: 'temperature', unit_of_measurement: '°C' } : {} }));
  const calls = [];
  return { calls, deps: { catalog: async () => ({ catalog, current: () => true }), states: async () => rows, call: async (...args) => { calls.push(args.slice(0, 4)); return { outcome: 'executed', operation_id: args[2], reason: 'fresh_state_changed' }; } } };
}
test('catalog ignores absent, empty and unrelated HOME_HA_ALLOW', async t => {
  const old = process.env.HOME_HA_ALLOW;
  t.after(() => { if (old === undefined) delete process.env.HOME_HA_ALLOW; else process.env.HOME_HA_ALLOW = old; });
  for (const allow of [undefined, '', '{"entities":["light.unrelated"]}']) {
    if (allow === undefined) delete process.env.HOME_HA_ALLOW; else process.env.HOME_HA_ALLOW = allow;
    const f = fixture();
    assert.equal((await dispatchHome('включи маяк в зале', 'Ванная', f.deps)).outcome, 'confirmed');
    assert.equal(f.calls[0][0], 'light.pendant');
    assert.equal((await dispatchHome('включи розетку у окна', null, f.deps)).entity, 'switch.window');
    assert.equal((await dispatchHome('включи реле канал два', null, f.deps)).entity, 'switch.relay_b');
    assert.equal((await dispatchHome('включи реле', null, f.deps)).outcome, 'denied');
    assert.equal((await dispatchHome('включи лампу розетку у окна', null, f.deps)).reason, 'target_type_mismatch');
    assert.equal((await dispatchHome('включи свет в ванной', null, f.deps)).reason, 'not_found');
    assert.equal((await dispatchHome('включи свет в зале', null, f.deps)).outcome, 'clarification');
    assert.equal(f.calls.length, 3);
  }
});
test('Chinese entity on car device is concealed, same label on ordinary device works', async () => {
  const f = fixture();
  for (const phrase of ['включи 开关 в ванной', 'включен ли 开关 в ванной']) {
    const r = await dispatchHome(phrase, null, f.deps);
    assert.equal(r.reason, 'safety_denied');
    assert.equal(r.text, 'Такого устройства не нашла.');
    assert.equal(r.entity, undefined);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await dispatchHome('включи 开关 в зале', null, f.deps)).entity, 'switch.load');
  assert.equal((await dispatchHome('включен ли 开关 в зале', null, f.deps)).outcome, 'answered');
  for (const d of [{ name: 'Машина' }, { name_by_user: 'Машина' }, { model: 'Garage Door' }, { manufacturer: 'Vehicle' }]) assert.ok(safetyDenied('switch.x', undefined, { id:'fixture', ...d }));
});
test('cover is read-only and sensors distinguish zero, missing, entity and house unavailable', async () => {
  const f = fixture();
  assert.match((await dispatchHome('закрыта ли штора', null, f.deps)).text, /закрыто/);
  assert.equal((await dispatchHome('открой штору', null, f.deps)).reason, 'unsupported_action');
  assert.equal((await dispatchHome('горит ли маяк', null, f.deps)).text, 'Свет не горит.');
  assert.equal((await dispatchHome('какая температура в зале', null, f.deps)).text, '0 градусов по Цельсию.');
  for (const [state, expected] of [['unknown', 'no_data'], ['unavailable', 'entity_unavailable']]) assert.equal((await dispatchHome('какая температура', 'Зал', fixture(state).deps)).outcome, expected);
  assert.equal((await dispatchHome('какая температура', 'Зал', { ...f.deps, states: async () => { throw Error('offline'); } })).reason, 'ha_unavailable');
  assert.equal(f.calls.length, 0);
});
test('brightness and color normalize into scalar data; no arbitrary payload', async () => {
  const f = fixture();
  assert.equal((await dispatchHome('поставь яркость маяка на 50 процентов', 'Зал', f.deps)).outcome, 'confirmed');
  assert.equal((await dispatchHome('установи цвет маяка на синий', 'Зал', f.deps)).outcome, 'confirmed');
  assert.deepEqual(f.calls.map(([id, action, , value]) => [id, action, value]), [['light.pendant', 'set_brightness', 50], ['light.pendant', 'set_color', 'blue']]);
});

test('power commands ignore a same-device identify button, but never guess between two power targets', async () => {
  const f = fixture();
  const snapshot = {
    areas: [{ area_id: 'outdoors', name: 'Улица' }],
    devices: [{ id: 'decoration', name_by_user: 'Гирлянда', area_id: 'outdoors' }],
    entities: [
      { entity_id: 'light.decoration', device_id: 'decoration' },
      { entity_id: 'button.identify', original_name: 'Идентификация', device_id: 'decoration' },
      { entity_id: 'update.firmware', original_name: 'Обновление прошивки', device_id: 'decoration' },
    ],
  };
  const states = [
    { entity_id: 'light.decoration', state: 'off', attributes: { friendly_name: 'Гирлянда' } },
    { entity_id: 'button.identify', state: 'unknown', attributes: { friendly_name: 'Гирлянда Идентификация', device_class: 'identify' } },
  ];
  const deps = { ...f.deps, catalog: async () => ({ catalog: snapshot, current: () => true }), states: async () => states };
  for (const [phrase, action] of [['включи гирлянду', 'turn_on'], ['выключи гирлянду', 'turn_off']]) {
    const r = await dispatchHome(phrase, 'Кабинет', deps);
    assert.deepEqual([r.outcome, r.entity, r.action], ['confirmed', 'light.decoration', action]);
  }
  assert.deepEqual(f.calls.splice(0).map(([id, action]) => [id, action]), [['light.decoration', 'turn_on'], ['light.decoration', 'turn_off']]);
  assert.equal((await dispatchHome('включи идентификацию', 'Кабинет', deps)).reason, 'unsupported_action');
  snapshot.entities.push({ entity_id: 'switch.other', name: 'Другая розетка', aliases: ['Гирлянда'], area_id: 'outdoors' });
  states.push({ entity_id: 'switch.other', state: 'off', attributes: {} });
  for (const phrase of ['включи гирлянду', 'выключи гирлянду']) {
    const r = await dispatchHome(phrase, 'Кабинет', deps);
    assert.deepEqual([r.reason, r.execution], ['ambiguous_target', 'none']);
    assert.deepEqual(r.choices.map(c => c.id), ['light.decoration', 'switch.other']);
  }
  assert.deepEqual(f.calls, []);
});
