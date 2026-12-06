import test from 'node:test';
import assert from 'node:assert/strict';
import { matchCloud, matchScore, resolveCloudTargets, cloudCandidates, cloudSelection, clarificationCandidates, clarificationText, selectClarification, isClarificationReply } from '../dist/mcp/cloud-target.js';

const lamp = { id: 'pano', name: 'Пано', type: 'devices.types.light', roomName: 'Коридор второй этаж' };
const household = { devices: [lamp, { id: 'other', name: 'Свет' }], groups: [{ id: 'hall', name: 'Коридор' }] };
test('Пано resolves without case, quotes, command words or alphabet sensitivity', () => {
  for (const query of ['Пано', 'пано', 'Pano', 'выключи Пано', '  «ПАНО»  ', 'выключи свет Пано в коридоре']) {
    assert.equal(matchCloud(household, query)?.hit.id, 'pano', query);
  }
});
test('normalization, compound names and generic words', () => {
  assert.ok(matchScore('  Лампа\u00a0Пано  ', 'пано') > matchScore('Свет', 'выключи свет Пано'));
  assert.equal(matchScore('Тёплый   свет', 'теплый свет'), 100);
  assert.equal(matchScore('Панорама', 'пано'), 0);
});
test('ambiguous device names never pick an arbitrary lamp', () => {
  assert.equal(matchCloud({ devices: [lamp, { ...lamp, id: 'second' }], groups: [] }, 'Пано'), null);
});

const rooms = ['Кабинет', 'Детская', 'Гостиная', 'Спальня', 'Ванная', 'Коридор'];
const home = { devices: rooms.map((roomName, i) => ({ id: String(i), name: 'Свет', roomName, type: 'devices.types.light' })), groups: [{ id: 'group', name: 'Свет в гостиной' }] };
test('room cases select the room lamp rather than a similarly named group or station', () => {
  const withStation = { ...home, devices: [...home.devices, { id: 'station', name: 'Станция Кабинет', roomName: 'Кабинет', type: 'devices.types.smart_speaker' }] };
  for (const q of ['свет в кабинете', 'выключи свет в кабинете', 'свет кабинет', 'Свет, Кабинет', 'свет кабинета']) {
    assert.equal(matchCloud(withStation, q)?.hit.id, '0', q);
    assert.equal(cloudCandidates(withStation, q)[0].score, 300);
  }
  for (const [room, q] of [['Детская','детской'], ['Гостиная','гостиной'], ['Спальня','спальне'], ['Ванная','ванной'], ['Коридор','коридоре']]) {
    if (room !== 'Гостиная') assert.equal(matchCloud(home, `свет в ${q}`)?.hit.roomName, room);
  }
  assert.equal(matchCloud(home, 'Свет'), null);
});
test('several room lamps require selection; specific names stay specific', () => {
  const h = { ...home, devices: [...home.devices, { id: 'desk', name: 'Настольная лампа', roomName: 'Кабинет', type: 'devices.types.light' }] };
  assert.deepEqual(resolveCloudTargets(h, 'выключи свет в кабинете'), []);
  assert.equal(cloudSelection(h, 'выключи свет в кабинете').length, 2);
  assert.equal(matchCloud(h, 'настольная лампа в кабинете')?.hit.id, 'desk');
  assert.deepEqual(resolveCloudTargets(h, 'свет в кабинете и спальне'), []);
});

test('bare light asks, max four candidates are spoken, exact groups remain one target', () => {
  const candidates = clarificationCandidates(cloudSelection(home, 'свет'));
  assert.equal(candidates.length, 6);
  const text = clarificationText(candidates, 'off');
  for (const room of rooms.slice(0, 4)) assert.ok(text.includes(room));
  for (const room of rooms.slice(4)) assert.ok(!text.includes(room));
  assert.match(text, /ещё 2.*Где выключить/);
  assert.equal(matchCloud(home, 'свет в гостиной')?.hit.id, 'group');
  assert.equal(matchCloud({ ...home, groups: [{ id: 'floor', name: 'Свет на втором этаже' }] }, 'выключи свет на втором этаже')?.hit.id, 'floor');
  assert.deepEqual(selectClarification(candidates, 'в кабинете').map(c => c.id), ['0']);
  assert.deepEqual(selectClarification(candidates, 'спальню').map(c => c.id), ['3']);
  assert.deepEqual(selectClarification(candidates, 'первый').map(c => c.id), ['0']);
  assert.deepEqual(selectClarification(candidates, 'Пано'), []);
  assert.equal(isClarificationReply('в кабинете'), true);
  assert.equal(isClarificationReply('выключи пано'), false);
});
