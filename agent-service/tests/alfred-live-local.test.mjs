import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AlfredLiveLocalProvider,
  buildIotCaseLine,
  parseCaseOutcome,
  parseMaindTail,
  resolveZigbeeEndpoint,
} from '../dist/alfred/live-local.js';
import { AlfredLiveExecutor, _setLiveExecutorForTests } from '../dist/alfred/live.js';
import { alfredHandle, _setAlfredDepsForTests } from '../dist/alfred/service.js';
import { config } from '../dist/config.js';

/**
 * Alfred live — локальный провайдер (форк quasar-bridge, iot.cases).
 * Покрытие: точный формат кейса, SUCCESS → executed, таймаут → unconfirmed,
 * bad_directive/нет ответа → один облачный заход без второго локального POST,
 * ретрай транспорта adb (не директивы), allowlist и неизвестный формат id.
 */

const T0 = 1_700_000_000_000;
const SERIAL = '192.168.88.48:5555';
const ZIG = 'iot_zigbee_47906071A538C1A4';
const CLOUD_ID = '74b345f7-2492-4a8c-9415-125d4156cd79';
const OFF_B64 = 'wj4Qb25fb2ZmX2RpcmVjdGl2ZQ==';
const ON_B64 = 'wj4Qb25fb2ZmX2RpcmVjdGl2ZQgB';

// Карта cloudId → zigbee id для всех тестов файла (восстанавливается в afterEach).
const savedMap = config.alfredLiveLocalMap;
const savedSerial = config.alfredLiveLocalSerial;
config.alfredLiveLocalMap = { [CLOUD_ID]: ZIG };
config.alfredLiveLocalSerial = SERIAL;

test.afterEach(() => {
  config.alfredLiveLocalMap = { [CLOUD_ID]: ZIG };
  config.alfredLiveLocalSerial = SERIAL;
  _setLiveExecutorForTests(null);
  _setAlfredDepsForTests(null);
});

test.after(() => {
  config.alfredLiveLocalMap = savedMap;
  config.alfredLiveLocalSerial = savedSerial;
});

// ---------- эталонный формат кейса и payload ----------

test('формат кейса: id/type/name/endpoint_id/payload_b64/via — эталон iot_inject.go', () => {
  const line = buildIotCaseLine('case1', ZIG, true);
  const c = JSON.parse(line);
  assert.deepEqual(Object.keys(c), ['id', 'type', 'name', 'endpoint_id', 'payload_b64', 'via']);
  assert.equal(c.id, 'case1');
  assert.equal(c.type, 'client_action');
  assert.equal(c.name, 'on_off_directive');
  assert.equal(c.endpoint_id, ZIG);
  assert.equal(c.via, 'push');
  // payload on: proto TOnOffDirective{Name:"on_off_directive", On:true} —
  // поле 1000 Name обязательно, поле 1 varint 1 добавлено после Name.
  assert.equal(c.payload_b64, ON_B64);
  assert.deepEqual(
    Buffer.from(c.payload_b64, 'base64').toString('hex'),
    'c23e106f6e5f6f66665f6469726563746976650801',
  );
  // payload off: только Name (On по умолчанию false → ZCL 0x00).
  assert.equal(JSON.parse(buildIotCaseLine('case2', ZIG, false)).payload_b64, OFF_B64);
});

test('resolveZigbeeEndpoint: карта, сам zigbee id, неизвестный формат', () => {
  assert.equal(resolveZigbeeEndpoint({ [CLOUD_ID]: ZIG }, CLOUD_ID), ZIG);
  assert.equal(resolveZigbeeEndpoint({}, ZIG), ZIG);
  assert.equal(resolveZigbeeEndpoint({ [CLOUD_ID]: 'zigbee:xyz' }, CLOUD_ID), null);
  assert.equal(resolveZigbeeEndpoint({ [CLOUD_ID]: 'iot_zigbee_short' }, CLOUD_ID), null);
  assert.equal(resolveZigbeeEndpoint({}, 'light-kitchen'), null);
});

test('parseCaseOutcome: outcome из строки iot_case_result', () => {
  assert.equal(parseCaseOutcome('{"msg":"iot_case_result","id":"x","outcome":"sent"}'), 'sent');
  assert.equal(parseCaseOutcome('{"msg":"iot_case_result","id":"x","outcome":"bad_directive"}'), 'bad_directive');
  assert.equal(parseCaseOutcome('нет поля'), null);
});

test('parseMaindTail: свежий SUCCESS только по приросту над baseline', () => {
  const block = (success) =>
    [
      `I maind: routeDirective on_off_directive via OnOffCapability endpoint=${ZIG}`,
      success
        ? `I maind: directive on_off_directive endpoint=${ZIG} completed=SUCCESS`
        : `I maind: directive on_off_directive endpoint=${ZIG} queued`,
    ].join('\n');
  assert.equal(parseMaindTail(block(true), ZIG, 0), 'ok');
  assert.equal(parseMaindTail(block(true), ZIG, 1), null, 'baseline уже содержал этот SUCCESS — старый');
  assert.equal(parseMaindTail(block(false), ZIG, 0), null, 'SUCCESS ещё не было');
  assert.equal(
    parseMaindTail(`${block(false)}\nE maind: Failed to find handler for directive on_off_directive for endpoint ${ZIG}`, ZIG, 0),
    'no_handler',
  );
  assert.equal(parseMaindTail(`I maind: ${ZIG} on_off_directive ParseFailed`, ZIG, 0), 'parse_failed');
  assert.equal(parseMaindTail('шум без нашего endpoint', ZIG, 0), null);
});

// ---------- провайдер: сценарный adb ----------

function makeProvider(over = {}) {
  const calls = { adb: [], push: 0, connect: 0, caseLine: null, caseId: null };
  const clock = { t: T0 };
  const script = over.script ?? (() => '');
  const adb = async (args) => {
    calls.adb.push(args);
    if (args[0] === 'connect') {
      calls.connect++;
      if (over.connectThrows) throw new Error('cannot connect');
      return Buffer.from('');
    }
    const cmd = args.join(' ');
    if (cmd.includes(' push ')) calls.push++;
    const out = script(args, cmd);
    if (out instanceof Error) throw out;
    return Buffer.from(out ?? '');
  };
  const provider = new AlfredLiveLocalProvider({
    adb,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      await new Promise((r) => setImmediate(r));
    },
    writeCase: (content) => {
      calls.caseLine = content;
      calls.caseId = JSON.parse(content.trim()).id;
      return '/tmp/fake.iot';
    },
    removeFile: () => {},
    cfg: { serial: SERIAL, budgetMs: 2500, pollMs: 100, adbTimeoutMs: 1000, ...over.cfg },
  });
  return { provider, calls, clock };
}

const caseResultLine = (id, outcome) =>
  `{"time":"2026-11-25T00:00:00Z","level":"INFO","msg":"iot_case_result","id":"${id}","outcome":"${outcome}"}`;

const maindCalls = (calls) => calls.adb.filter((a) => a.join(' ').includes('maind.log')).length;

test('провайдер: sent + completed=SUCCESS → executed, один push, точный кейс', async () => {
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'sent') : '';
      if (cmd.includes('maind.log')) {
        if (maindCalls(calls) <= 1) return 'I maind: heartbeat'; // baseline до push
        return [
          `I maind: routeDirective on_off_directive via OnOffCapability endpoint=${ZIG}`,
          `I maind: directive on_off_directive endpoint=${ZIG} completed=SUCCESS`,
        ].join('\n');
      }
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'executed');
  assert.equal(r.reason, 'completed_success');
  assert.equal(r.caseId, calls.caseId);
  assert.equal(calls.push, 1, 'директива отправлена ровно один раз');
  const c = JSON.parse(calls.caseLine.trim());
  assert.equal(c.endpoint_id, ZIG);
  assert.equal(c.name, 'on_off_directive');
  assert.equal(c.type, 'client_action');
  assert.equal(c.via, 'push');
  assert.equal(c.payload_b64, ON_B64);
});

test('провайдер: turn_off → payload off (только Name), SUCCESS → executed', async () => {
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'sent') : '';
      if (cmd.includes('maind.log')) {
        if (maindCalls(calls) <= 1) return 'I maind: heartbeat';
        return `I maind: on_off_directive endpoint=${ZIG} completed=SUCCESS`;
      }
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_off');
  assert.equal(r.kind, 'executed');
  assert.equal(JSON.parse(calls.caseLine.trim()).payload_b64, OFF_B64);
});

test('провайдер: sent без SUCCESS за бюджет → unconfirmed, второго POST нет', async () => {
  const { provider, calls, clock } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'sent') : '';
      if (cmd.includes('maind.log')) return 'I maind: heartbeat'; // SUCCESS не появляется
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_off');
  assert.equal(r.kind, 'unconfirmed');
  assert.equal(r.reason, 'no_success_in_budget');
  assert.equal(calls.push, 1, 'второго локального POST нет');
  assert.ok(clock.t - T0 <= 2500, `бюджет соблюдён: ${clock.t - T0}`);
});

test('провайдер: bad_directive → fallback, директива не повторяется', async () => {
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'bad_directive') : '';
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'fallback');
  assert.equal(r.reason, 'bridge_bad_directive');
  assert.equal(calls.push, 1);
});

test('провайдер: send_failed от моста → fallback (директива не доставлена)', async () => {
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'send_failed') : '';
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'fallback');
  assert.equal(r.reason, 'bridge_send_failed');
  assert.equal(calls.push, 1);
});

test('провайдер: мост молчит (нет iot_case_result) → fallback по бюджету', async () => {
  const { provider, calls, clock } = makeProvider({ script: () => '' });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'fallback');
  assert.equal(r.reason, 'no_case_result');
  assert.equal(calls.push, 1);
  assert.ok(clock.t - T0 <= 2500, `бюджет соблюдён: ${clock.t - T0}`);
});

test('провайдер: adb No route to host → connect + один ретрай push → executed', async () => {
  let pushAttempt = 0;
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes(' push ')) {
        pushAttempt++;
        if (pushAttempt === 1) return new Error('adb: error: failed to push: No route to host');
        return '';
      }
      if (cmd.includes('service.log')) return calls.caseId ? caseResultLine(calls.caseId, 'sent') : '';
      if (cmd.includes('maind.log')) {
        if (maindCalls(calls) <= 1) return 'I maind: heartbeat';
        return `I maind: on_off_directive endpoint=${ZIG} completed=SUCCESS`;
      }
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'executed');
  assert.equal(calls.push, 2, 'транспорт ретраится один раз (та же директива)');
  assert.equal(calls.connect, 1, 'был adb connect перед ретраем');
  const firstPush = calls.adb.findIndex((a) => a.join(' ').includes(' push '));
  assert.equal(calls.adb[firstPush + 1][0], 'connect', 'connect сразу после отказа');
});

test('провайдер: adb отказал и после ретрая → fallback, второго ретрая нет', async () => {
  const { provider, calls } = makeProvider({
    script: (args, cmd) => {
      if (cmd.includes(' push ')) return new Error('error: closed');
      return '';
    },
  });
  const r = await provider.execute(CLOUD_ID, 'turn_on');
  assert.equal(r.kind, 'fallback');
  assert.equal(r.reason, 'adb_push_failed');
  assert.equal(calls.push, 2, 'push + один транспортный ретрай, дальше не долбим');
  assert.equal(calls.connect, 1);
});

test('провайдер: handles — serial + карта/формат id', () => {
  const noSerial = new AlfredLiveLocalProvider({ cfg: { serial: '' } });
  assert.equal(noSerial.handles(ZIG), false, 'без serial провайдер выключен');
  const { provider } = makeProvider({});
  assert.equal(provider.handles(CLOUD_ID), true, 'cloud id с записью в карте');
  assert.equal(provider.handles(ZIG), true, 'сам zigbee id (фикстурные стенды)');
  assert.equal(provider.handles('light-kitchen'), false, 'неизвестный формат id — облако');
  config.alfredLiveLocalMap = { [CLOUD_ID]: 'zigbee:xyz' };
  assert.equal(provider.handles(CLOUD_ID), false, 'битое значение карты — облако');
});

// ---------- executor: провайдер подключён через deps.local ----------

test('service: станция не пишет в локальную или облачную лампу мимо HA', async () => {
  const catalog = {
    rooms: ['Кабинет'],
    devices: [{ id: CLOUD_ID, name: 'Свет', aliases: ['свет'], room: 'Кабинет', canPower: true }],
  };
  const calls = { cloudAction: 0, localExecute: 0 };
  const audits = [];
  const live = new AlfredLiveExecutor({
    cfg: { stations: ['svc-cab'], devices: [CLOUD_ID], localBudgetMs: 2500 },
    now: () => T0,
    local: {
      handles: () => true,
      execute: async () => {
        calls.localExecute++;
        return { kind: 'executed', reason: 'completed_success', ms: 1300 };
      },
    },
    action: async () => {
      calls.cloudAction++;
      return { accepted: true, unreachable: false };
    },
    readback: async () => ({ on: true, offline: false, at: T0, lastChangeAt: T0 }),
    auditFn: (event, meta) => audits.push({ event, meta }),
  });
  _setLiveExecutorForTests(live);
  _setAlfredDepsForTests({
    predict: async () => [{ action: 'turn_on', confidence: 0.97, slots: [{ entity: 'device', value: 'свет', confidence: 0.98 }] }],
    catalog,
    state: () => null,
    now: () => T0,
  });
  const station = {
    id: 4242,
    device: 'svc-cab',
    key_hash: null,
    agent_id: null,
    name: null,
    room: 'Кабинет',
    alfred_mode: 'live',
    created_at: 0,
    updated_at: 0,
  };
  const r = await alfredHandle({ station, text: 'включи свет' });
  assert.equal(r.handled, true);
  assert.equal(r.text, 'Такого устройства не нашла.');
  assert.equal(audits.find(a => a.event === 'alfred.live').meta.reason_code, 'not_found');
  assert.equal(r.decision.outcome, 'rejected');
  assert.equal(calls.localExecute, 0);
  assert.equal(calls.cloudAction, 0);
});
