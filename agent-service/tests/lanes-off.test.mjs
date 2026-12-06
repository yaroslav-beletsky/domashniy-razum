import test from 'node:test';
import assert from 'node:assert/strict';

// Оба режима lanes ЭТАПА 1 off по умолчанию (env не задан): гейт обязан быть
// инертным для любой станции — прежний путь без единой строки исполнения.
const { isLanesStation, isYandexServiceStation } = await import('../dist/lanes/handler.js');
const { config, parseGlagolEndpoints } = await import('../dist/config.js');

test('lanes off по умолчанию: glagol-мапа пуста — TLS прямо на ip станции', () => {
  assert.deepEqual(config.glagolEndpoints, {});
  assert.deepEqual(parseGlagolEndpoints(''), {});
  assert.deepEqual(parseGlagolEndpoints('192.168.88.48=host.docker.internal:19648'), {
    '192.168.88.48': { host: 'host.docker.internal', port: 19648 },
  });
  assert.deepEqual(parseGlagolEndpoints('a=,=b,ip=host:port,ip2=host:0,ip2=host:99999'), {});
});

test('lanes off по умолчанию: пустые списки, гейт инертен для всех станций', () => {
  assert.deepEqual(config.lanesClassifierStations, []);
  assert.deepEqual(config.yandexServiceStations, []);
  for (const device of ['192.168.88.48-5555', '192.168.88.79-5555', 'route-live', 'kabinet']) {
    assert.equal(isLanesStation({ device }), false, `${device}: классификатор не активен`);
    assert.equal(isYandexServiceStation({ device }), false, `${device}: сервис-канал не активен`);
  }
});

test('lanes off по умолчанию: таймаут фасада в безопасных рамках', () => {
  assert.ok(config.yandexServiceTimeoutMs >= 1500 && config.yandexServiceTimeoutMs <= 5000, `${config.yandexServiceTimeoutMs}`);
  assert.equal(config.lanesMinConfidence, 0.85);
  assert.equal(config.lanesMinMargin, 0.15);
  assert.equal(config.lanesClarifyTtlMs, 90_000);
});
