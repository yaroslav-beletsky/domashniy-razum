import test from 'node:test';
import assert from 'node:assert/strict';

// Фасад тест с подменённым транспортом (инъекция зависимостей): сеть не
// трогаем вообще. Кадры — СВЕРЕННЫЕ живьём формы midi gen2 «Кабинет»
// (2026-11-27): {status, state: {playing, volume: доля 0..1, playerState,
// aliceState}}; ак-кадр команды приходит со СТАРЫМ state, доказательство —
// следующим кадром.
const { stationDeviceIp, volumeOf, playbackStateOf, executeYandexService, _setYandexServiceDepsForTests } =
  await import('../dist/lanes/yandex-service.js');

const STATION = { device: '192.168.88.48-5555', name: 'Кабинет', room: 'Кабинет' };

/** State-кадр станции (реальная форма): playing / volume-доля / track (null = idle). */
const frame = ({ playing, volume = 0.3, track }) => ({
  status: 'SUCCESS',
  state: {
    playing,
    volume,
    playerState: track ? { title: track, duration: 200 } : false,
    aliceState: 'IDLE',
  },
});

/** Мини-симулятор glagolExchange: семантика кадров как в mcp/glagol.ts
 *  (ошибка кадра → errorKind "station"; stopOn ДО onFrame). */
function fakeExchange(script) {
  return async (ip, token, opts) => {
    assert.equal(ip, '192.168.88.48', 'цель — ip станции из device');
    assert.ok(token, 'токен передан');
    assert.equal(opts.initial?.command, 'ping', 'обмен начинается с ping-читателя состояния');
    const sent = [opts.initial];
    const frames = [];
    for (const msg of script) {
      frames.push(msg);
      const err = msg?.errorCode || msg?.errorText;
      if (err) return { sent, frames, ms: 5, error: `станция вернула ошибку: ${err}`, errorKind: 'station' };
      if (opts.stopOn?.(msg)) return { sent, frames, ms: 5 };
      const next = opts.onFrame?.(msg);
      if (next !== undefined) sent.push(next);
    }
    return { sent, frames, ms: 5 };
  };
}

let resolveCalls = [];
let exchangeImpl = null;

function setTransport(script, match = { station: { name: 'Кабинет', deviceId: 'U008' }, token: 'jwt-target', hasToken: true }) {
  resolveCalls = [];
  exchangeImpl = script ? fakeExchange(script) : null;
  _setYandexServiceDepsForTests({
    resolveStationByIp: async (ip) => {
      resolveCalls.push(ip);
      return match;
    },
    exchange: async (...a) => exchangeImpl(...a),
  });
}

test('yandex-service: экстракторы кадров — живые формы + лежачий fallback', () => {
  // живые формы (.48, midi gen2)
  assert.equal(volumeOf(frame({ playing: false, volume: 0.3 })), 30, 'доля 0.3 → 30 %');
  assert.equal(volumeOf(frame({ playing: false, volume: 0.45 })), 45, 'доля 0.45 → 45 %');
  assert.equal(volumeOf(frame({ playing: false, volume: 0 })), 0);
  assert.equal(volumeOf(frame({ playing: false, volume: 1 })), 100);
  assert.equal(volumeOf(frame({ playing: false, volume: 1.4 })), null, 'доля вне 0..1 — не громкость');
  assert.equal(playbackStateOf(frame({ playing: true, track: 'Move' })), 'playing');
  assert.equal(playbackStateOf(frame({ playing: false, track: 'Move' })), 'paused', 'трек загружен, стоит');
  assert.equal(playbackStateOf(frame({ playing: false })), 'idle', 'холодный idle: нет playerState');
  assert.equal(playbackStateOf({ state: { playing: false, aliceState: 'SPEAKING' } }), 'idle', 'говорит Алиса, плеер не загружен — idle');
  // лежачий fallback (старые прошивки)
  assert.equal(volumeOf({ volume: 40 }), 40);
  assert.equal(volumeOf({ player: { extra: { volume: 15 } } }), 15);
  assert.equal(volumeOf({ volume: 140 }), null, 'вне диапазона — не громкость');
  assert.equal(volumeOf({ volume: '40' }), null, 'строка — не громкость');
  assert.equal(volumeOf({ other: 1 }), null);
  assert.equal(playbackStateOf({ player: { state: 'playing' } }), 'playing');
  assert.equal(playbackStateOf({ state: 'PAUSED' }), 'paused');
  assert.equal(playbackStateOf({ state: 'idle' }), 'idle');
  assert.equal(playbackStateOf({ aliceState: 'SPEAKING' }), null, 'aliceState — не состояние плеера');
  assert.equal(playbackStateOf({ foo: 'bar' }), null);
  assert.equal(stationDeviceIp('192.168.88.48-5555'), '192.168.88.48');
  assert.equal(stationDeviceIp('192.168.88.48'), '192.168.88.48');
  assert.equal(stationDeviceIp('kabinet'), null);
  assert.equal(stationDeviceIp('route-live'), null);
});

test('yandex-service: media.play с паузы → команда play, readback playing → executed', async () => {
  setTransport([frame({ playing: false, track: 'Move' }), frame({ playing: true, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'executed');
  assert.equal(r.intent, 'media.play');
  assert.match(r.text, /Играю/);
  assert.ok(r.ms >= 0);
});

test('yandex-service: media.play — уже играет → честный no_op БЕЗ мутации', async () => {
  setTransport([frame({ playing: true, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'no_op');
  assert.match(r.text, /Уже играет/);
});

test('yandex-service: media.play из холодного idle → serverAction player_continue (сверено живьём)', async () => {
  const commands = [];
  _setYandexServiceDepsForTests({
    resolveStationByIp: async () => ({ station: { name: 'Кабинет' }, token: 't', hasToken: true }),
    exchange: async (ip, token, opts) => {
      const sent = [opts.initial];
      const frames = [];
      const step = (msg) => {
        frames.push(msg);
        if (opts.stopOn?.(msg)) return true;
        const next = opts.onFrame?.(msg);
        if (next !== undefined) { sent.push(next); commands.push(next); }
        return false;
      };
      if (step(frame({ playing: false }))) return { sent, frames, ms: 5 };
      if (step(frame({ playing: true, track: 'Move' }))) return { sent, frames, ms: 5 };
      return { sent, frames, ms: 5 };
    },
  });
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'executed');
  assert.match(r.text, /Играю/);
  assert.equal(commands.length, 1, 'ровно одна мутация');
  const cmd = commands[0];
  assert.equal(cmd.command, 'serverAction', 'холодный старт — сценарий, не play');
  assert.equal(
    cmd.serverActionEventPayload.payload.form_update.name,
    'personal_assistant.scenarios.player_continue'
  );
});

test('yandex-service: media.pause → команда stop (глагол пауза = стоп очереди), одна мутация', async () => {
  const commands = [];
  _setYandexServiceDepsForTests({
    resolveStationByIp: async () => ({ station: { name: 'Кабинет' }, token: 't', hasToken: true }),
    exchange: async (ip, token, opts) => {
      const sent = [opts.initial];
      const frames = [];
      const step = (msg) => {
        frames.push(msg);
        if (opts.stopOn?.(msg)) return true;
        const next = opts.onFrame?.(msg);
        if (next !== undefined) { sent.push(next); commands.push(next); }
        return false;
      };
      if (step(frame({ playing: true, track: 'Move' }))) return { sent, frames, ms: 5 };
      if (step(frame({ playing: false, track: 'Move' }))) return { sent, frames, ms: 5 };
      return { sent, frames, ms: 5 };
    },
  });
  const r = await executeYandexService(STATION, 'media.pause', null);
  assert.equal(r.outcome, 'executed');
  assert.match(r.text, /Пауза/);
  assert.deepEqual(commands, [{ command: 'stop' }], 'пауза = stop, ровно один');
});

test('yandex-service: media.stop — executed', async () => {
  setTransport([frame({ playing: true, track: 'Move' }), frame({ playing: false, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'media.stop', null);
  assert.equal(r.outcome, 'executed');
  assert.match(r.text, /Остановила музыку/);
});

test('yandex-service: media.pause при idle → честный no_op, не тихий успех', async () => {
  setTransport([frame({ playing: false })]);
  const r = await executeYandexService(STATION, 'media.pause', null);
  assert.equal(r.outcome, 'no_op');
  assert.match(r.text, /Ничего не играет/);
});

test('yandex-service: media.next — доказательство сменой трека → executed', async () => {
  setTransport([frame({ playing: true, track: 'Move' }), frame({ playing: true, track: 'Я хочу любить' })]);
  const r = await executeYandexService(STATION, 'media.next', null);
  assert.equal(r.outcome, 'executed');
  assert.match(r.text, /Следующий трек/);
});

test('yandex-service: media.next при idle → честный no_op', async () => {
  setTransport([frame({ playing: false })]);
  const r = await executeYandexService(STATION, 'media.next', null);
  assert.equal(r.outcome, 'no_op');
  assert.match(r.text, /Ничего не играет/);
});

test('yandex-service: плеер без кадра-доказательства → unconfirmed, не выдумка', async () => {
  setTransport([frame({ playing: true, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'media.pause', null);
  assert.equal(r.outcome, 'unconfirmed');
  assert.match(r.text, /не подтвердила/);
});

test('yandex-service: ак-кадр UNSUPPORTED после команды → rejected (реальный случай прошивки)', async () => {
  setTransport([
    frame({ playing: false, track: 'Move' }),
    { status: 'UNSUPPORTED', state: { playing: false, volume: 0.3, playerState: false, aliceState: 'IDLE' } },
  ]);
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'rejected');
  assert.match(r.text, /не приняла/);
});

test('yandex-service: станция ответила errorCode → rejected', async () => {
  setTransport([frame({ playing: false, track: 'Move' }), { errorCode: 'Command.NotSupported' }]);
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'rejected');
});

test('yandex-service: станция закрыла соединение (errorKind station) → rejected', async () => {
  _setYandexServiceDepsForTests({
    resolveStationByIp: async () => ({ station: { name: 'Кабинет' }, token: 't', hasToken: true }),
    exchange: async () => ({
      sent: [{ command: 'ping' }, { command: 'stop' }],
      frames: [frame({ playing: true, track: 'Move' })],
      ms: 5,
      error: 'станция закрыла соединение: 1012',
      errorKind: 'station',
    }),
  });
  const r = await executeYandexService(STATION, 'media.pause', null);
  assert.equal(r.outcome, 'rejected');
  assert.match(r.text, /не приняла/);
});

test('yandex-service: не добрались до станции → unavailable', async () => {
  setTransport(null, { error: 'adb (127.0.0.1:15548) недоступен' });
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'unavailable');
  assert.match(r.text, /Не смогла дотянуться/);
  assert.equal(exchangeImpl, null);
});

test('yandex-service: протухший токен → unavailable, без вызова станции', async () => {
  setTransport(null, { station: { name: 'Кабинет' }, token: null, hasToken: true });
  const r = await executeYandexService(STATION, 'media.play', null);
  assert.equal(r.outcome, 'unavailable');
  assert.match(r.detail, /протух/);
});

test('yandex-service: device без ip → unavailable', async () => {
  setTransport(null);
  const r = await executeYandexService({ device: 'kabinet' }, 'media.play', null);
  assert.equal(r.outcome, 'unavailable');
  assert.deepEqual(resolveCalls, []);
});

test('yandex-service: таймеры — честный отказ БЕЗ вызова транспорта', async () => {
  setTransport([frame({ playing: true, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'timer.create', { duration_s: 300 });
  assert.equal(r.outcome, 'rejected');
  assert.match(r.text, /Таймерами/);
  assert.deepEqual(resolveCalls, [], 'транспорт не трогаем вовсе');
  assert.equal(r.ms, 0);
});

test('yandex-service: громкость set — read→write(ровно один)→readback → executed', async () => {
  setTransport([frame({ playing: false, volume: 0.4 }), frame({ playing: false, volume: 0.3 })]);
  const r = await executeYandexService(STATION, 'volume.set', { level: 30 });
  assert.equal(r.outcome, 'executed');
  assert.equal(r.volume, 30);
  assert.match(r.text, /Громкость 30/);
  assert.match(r.detail, /40 → 30/);
});

test('yandex-service: громкость adjust +10 от 40 → set 0.5, один setVolume за ход', async () => {
  let writes = 0;
  _setYandexServiceDepsForTests({
    resolveStationByIp: async () => ({ station: { name: 'Кабинет' }, token: 't', hasToken: true }),
    exchange: async (ip, token, opts) => {
      const sent = [opts.initial];
      const frames = [];
      const step = (msg) => {
        frames.push(msg);
        if (opts.stopOn?.(msg)) return true;
        const next = opts.onFrame?.(msg);
        if (next !== undefined) {
          if (next && next.command === 'setVolume') writes++;
          sent.push(next);
        }
        return false;
      };
      // сценарий: 0.4 → (set 0.5) → readback 0.5
      if (step(frame({ playing: false, volume: 0.4 }))) return { sent, frames, ms: 5 };
      if (step(frame({ playing: false, volume: 0.5 }))) return { sent, frames, ms: 5 };
      return { sent, frames, ms: 5 };
    },
  });
  const r = await executeYandexService(STATION, 'volume.adjust', { delta: 10 });
  assert.equal(r.outcome, 'executed');
  assert.equal(r.volume, 50);
  assert.match(r.text, /Громкость 50/);
  assert.equal(writes, 1, 'ровно одна мутация за ход');
});

test('yandex-service: громкость уже на цели → no_op, мутации НЕТ', async () => {
  setTransport([frame({ playing: false, volume: 0.4 })]);
  const r = await executeYandexService(STATION, 'volume.set', { level: 40 });
  assert.equal(r.outcome, 'no_op');
  assert.equal(r.volume, 40);
  assert.match(r.text, /уже 40/);
});

test('yandex-service: громкость set без подтверждения → unconfirmed', async () => {
  setTransport([frame({ playing: false, volume: 0.4 })]);
  const r = await executeYandexService(STATION, 'volume.set', { level: 30 });
  assert.equal(r.outcome, 'unconfirmed');
  assert.match(r.text, /не подтвердила/);
});

test('yandex-service: кламп 0..100 на фасаде', async () => {
  setTransport([frame({ playing: false, volume: 0.95 }), frame({ playing: false, volume: 1 })]);
  const up = await executeYandexService(STATION, 'volume.adjust', { delta: 10 });
  assert.equal(up.outcome, 'executed');
  assert.equal(up.volume, 100);

  setTransport([frame({ playing: false, volume: 0.05 }), frame({ playing: false, volume: 0 })]);
  const down = await executeYandexService(STATION, 'volume.adjust', { delta: -10 });
  assert.equal(down.outcome, 'executed');
  assert.equal(down.volume, 0);
});

test('yandex-service: громкость 33 → уставка квантуется к 30 (уровни станции кратны 10 %)', async () => {
  setTransport([frame({ playing: false, volume: 0.4 }), frame({ playing: false, volume: 0.3 })]);
  const r = await executeYandexService(STATION, 'volume.set', { level: 33 });
  assert.equal(r.outcome, 'executed');
  assert.equal(r.volume, 30);
  assert.match(r.detail, /кратен 10/);
});

test('yandex-service: state без громкости → unavailable (честно, не «0»)', async () => {
  setTransport([{ softwareVersion: 'x' }]);
  const r = await executeYandexService(STATION, 'volume.set', { level: 30 });
  assert.equal(r.outcome, 'unavailable');
  assert.match(r.text, /Не смогла узнать громкость/);
});

test('yandex-service: неизвестный интент → rejected, не тихий успех', async () => {
  setTransport([frame({ playing: true, track: 'Move' })]);
  const r = await executeYandexService(STATION, 'media.rewind', null);
  assert.equal(r.outcome, 'rejected');
  assert.match(r.text, /нет/);
  assert.deepEqual(resolveCalls, []);
});

test('yandex-service: восстановление настоящего транспорта после тестов', () => {
  _setYandexServiceDepsForTests(null);
});
