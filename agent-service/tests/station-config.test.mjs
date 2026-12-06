// Настройки станции в SQLite: версия, конфликт, одноразовый импорт env,
// неизменяемость чужой станции и откат.
import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../dist/db.js';
import {
  getStationConfig, saveStationConfig, importEnvConfigOnce, configHistory, ConfigConflict,
} from '../dist/station-config.js';

function station(device) {
  const t = Date.now();
  const r = db.prepare(
    'INSERT INTO stations (device, agent_id, name, room, alfred_mode, brain, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(device, null, device, '', 'off', 'legacy', t, t);
  return db.prepare('SELECT * FROM stations WHERE id = ?').get(r.lastInsertRowid);
}

const patch = (over = {}) => ({
  classifier: false, yandexService: false, alfredMode: 'off', liveEnabled: false,
  liveDevices: [], mcpServers: [], brain: 'legacy', ...over,
});

test('повторный импорт env ничего не меняет', () => {
  // Первый импорт делает старт db.ts; здесь проверяем, что второй — холостой.
  const again = importEnvConfigOnce([]);
  assert.equal(again.imported, false);
});

test('сохранение растит версию, конфликт ничего не меняет', () => {
  const s = station('cfg-a');
  const v1 = getStationConfig(s);
  const v2 = saveStationConfig(s, patch({ classifier: true }), v1.configVersion, 'тест');
  assert.equal(v2.configVersion, v1.configVersion + 1);
  assert.equal(v2.classifier, true);

  assert.throws(
    () => saveStationConfig(s, patch({ classifier: false, brain: 'openclaw' }), v1.configVersion, 'чужой'),
    (e) => e instanceof ConfigConflict && e.current.configVersion === v2.configVersion,
  );
  const fresh = getStationConfig(db.prepare('SELECT * FROM stations WHERE id = ?').get(s.id));
  assert.equal(fresh.classifier, true);
  assert.equal(fresh.brain, 'legacy');
});

test('канал сервисов без классификатора отклоняется', () => {
  const s = station('cfg-b');
  const v = getStationConfig(s);
  assert.throws(() => saveStationConfig(s, patch({ yandexService: true }), v.configVersion, 'тест'));
});

test('без моста канал сервисов недоступен, устройство вне привязок отклоняется', () => {
  const s = station('cfg-c');
  const v = getStationConfig(s);
  assert.throws(() => saveStationConfig(s, patch({ classifier: true, yandexService: true }), v.configVersion, 'тест', { bridge: false }));
  assert.throws(() => saveStationConfig(s, patch({ liveDevices: ['alien-device'] }), v.configVersion, 'тест', { knownDevices: ['own-device'] }));
  const ok = saveStationConfig(s, patch({ liveDevices: ['own-device'] }), v.configVersion, 'тест', { knownDevices: ['own-device'] });
  assert.deepEqual(ok.liveDevices, ['own-device']);
});

test('изменение одной станции не трогает другую', () => {
  const a = station('cfg-d1');
  const b = station('cfg-d2');
  const vb = getStationConfig(b);
  saveStationConfig(a, patch({ classifier: true, brain: 'openclaw' }), getStationConfig(a).configVersion, 'тест');
  const after = getStationConfig(db.prepare('SELECT * FROM stations WHERE id = ?').get(b.id));
  assert.equal(after.configVersion, vb.configVersion);
  assert.equal(after.classifier, false);
});

test('откат создаёт новую ревизию с содержимым старой', () => {
  const s = station('cfg-e');
  const v1 = getStationConfig(s);
  const v2 = saveStationConfig(s, patch({ classifier: true }), v1.configVersion, 'тест');
  const back = saveStationConfig(s, patch(v1), v2.configVersion, 'откат');
  assert.equal(back.classifier, false);
  assert.equal(back.configVersion, v2.configVersion + 1);
  const hist = configHistory(s.id, 10);
  assert.ok(hist.length >= 2);
  assert.equal(hist[0].version, back.configVersion);
});
