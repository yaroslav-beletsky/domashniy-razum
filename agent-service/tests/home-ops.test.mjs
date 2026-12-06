import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HomeOperations } from '../dist/home/ops.js';
import { HOME_OPS_ROTATE_BYTES } from '../dist/home/journal.js';
import { HaHomeProvider } from '../dist/home/ha.js';
import { config } from '../dist/config.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'home-ops-'));
const nop = () => {};
const never = () => new Promise(() => {});
const executed = (id, ms = 5) => ({
  outcome: 'executed', reason: 'fresh_state_changed', operation_id: id, ms,
  state: { entity_id: 'light.x', state: 'on', last_updated: '2026-11-25T00:00:00.000Z' },
});
const lines = dir => readFileSync(join(dir, 'ops.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

test('config: HOME_OPS_DIR env переопределяет каталог журнала', () => {
  assert.equal(config.homeOpsDir, process.env.HOME_OPS_DIR);
});

test('отсутствующий каталог создаётся с правами 0700; started пишется до вызова сервиса', async () => {
  const dir = join(tmp(), 'deep', 'nested', 'home-ops');
  const ops = new HomeOperations({ dir, log: nop });
  let calls = 0;
  let startedOnDiskBeforeFn = false;
  const r = await ops.run('light.hall', 'turn_on', {}, 'op-create', async () => {
    calls++;
    startedOnDiskBeforeFn = lines(dir).length === 1 && lines(dir)[0].opId === 'op-create';
    return executed('op-create');
  });
  assert.equal(r.outcome, 'executed');
  assert.equal(calls, 1);
  assert.ok(startedOnDiskBeforeFn, 'started durable до вызова fn');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const recs = lines(dir);
  assert.equal(recs.length, 2);
  assert.ok(!('outcome' in recs[0]));
  assert.deepEqual({ opId: recs[0].opId, entityId: recs[0].entityId, service: recs[0].service }, { opId: 'op-create', entityId: 'light.hall', service: 'turn_on' });
  assert.equal(recs[1].outcome, 'executed');
  ops.close();
});

test('перезапуск посреди операции: started без итога → unconfirmed, сущность заблокирована 15 с', async () => {
  const dir = tmp();
  const crashed = new HomeOperations({ dir, log: nop });
  void crashed.run('light.room', 'turn_on', {}, 'op-crash', never); // упали посреди вызова сервиса
  await new Promise(r => setImmediate(r));
  assert.equal(lines(dir).length, 1, 'только started, итога нет');

  const restarted = new HomeOperations({ dir, log: nop });
  let calls = 0;
  const fn = async id => { calls++; return executed(id); };
  const r = await restarted.run('light.room', 'turn_on', {}, 'op-crash', () => fn('op-crash'));
  assert.equal(r.outcome, 'unconfirmed');
  assert.equal(r.reason, 'unconfirmed_after_restart');
  assert.equal(calls, 0, 'без обращения к сервису');

  const blocked = await restarted.run('light.room', 'turn_off', {}, 'op-fresh', () => fn('op-fresh'));
  assert.equal(blocked.outcome, 'rejected');
  assert.equal(blocked.reason, 'previous_operation_unconfirmed');
  assert.equal(calls, 0);

  // тот же opId с другим payload → конфликт, не повторная мутация
  const conflict = await restarted.run('light.room', 'turn_off', {}, 'op-crash', () => fn('op-crash'));
  assert.equal(conflict.reason, 'operation_id_conflict');
  assert.equal(calls, 0);
  crashed.close();
  restarted.close();
});

test('повтор завершённой операции возвращает прежний результат без обращения к сервису', async () => {
  const dir = tmp();
  const first = new HomeOperations({ dir, log: nop });
  const r1 = await first.run('light.kitchen', 'turn_on', {}, 'op-done', async () => executed('op-done', 42));
  first.close();

  const restarted = new HomeOperations({ dir, log: nop });
  let calls = 0;
  const r2 = await restarted.run('light.kitchen', 'turn_on', {}, 'op-done', async () => { calls++; return executed('op-done', 1); });
  assert.equal(calls, 0);
  assert.equal(r2.outcome, 'executed');
  assert.equal(r2.ms, 42);
  assert.deepEqual(r2.state, r1.state);
  assert.equal(lines(dir).length, 2, 'новых строк не добавлено');
  restarted.close();
});

test('битая последняя строка обрезается, предыдущие записи живы, журнал принимает новые', async () => {
  const dir = tmp();
  const good = JSON.stringify({ opId: 'op-good', entityId: 'light.a', service: 'turn_on', startedAt: 1, fingerprint: 'fg', outcome: 'executed', reason: 'r', ms: 7 });
  const torn = '{"opId":"op-broken","entityId":"light.a","ser';
  writeFileSync(join(dir, 'ops.jsonl'), `${good}\n${torn}`);

  const ops = new HomeOperations({ dir, log: nop });
  let calls = 0;
  const r = await ops.run('light.a', 'turn_on', {}, 'op-good', async () => { calls++; return executed('op-good'); });
  assert.equal(calls, 0);
  assert.equal(r.outcome, 'executed');
  assert.equal(r.ms, 7);

  const after = readFileSync(join(dir, 'ops.jsonl'), 'utf8');
  assert.ok(!after.includes('op-broken'), 'битый хвост обрезан');
  assert.ok(after.endsWith('\n'));

  const r2 = await ops.run('light.a', 'turn_off', {}, 'op-next', async () => ({ outcome: 'no_op', reason: 'already_desired', operation_id: 'op-next', ms: 1 }));
  assert.equal(r2.outcome, 'no_op');
  assert.ok(readFileSync(join(dir, 'ops.jsonl'), 'utf8').includes('op-next'));
  ops.close();
});

test('ротация на 5 МБ: одна прокрутка, старые записи вытесняются, а не отказ', async () => {
  const dir = tmp();
  const parts = [];
  let bytes = 0;
  for (let i = 0; bytes < HOME_OPS_ROTATE_BYTES; i++) {
    const line = JSON.stringify({ opId: `old-${i}`, entityId: 'light.old', service: 'turn_on', startedAt: 1, fingerprint: `f${i}`, outcome: 'executed', reason: 'r', ms: 1 });
    parts.push(line);
    bytes += line.length + 1;
  }
  writeFileSync(join(dir, 'ops.jsonl'), `${parts.join('\n')}\n`);

  const ops = new HomeOperations({ dir, log: nop });
  let calls = 0;
  const r = await ops.run('light.new', 'turn_on', {}, 'op-new', async () => { calls++; return executed('op-new'); });
  assert.equal(r.outcome, 'executed');
  assert.equal(calls, 1, 'новая операция принята, не отказ');

  assert.ok(existsSync(join(dir, 'ops.jsonl.1')), 'прокрутка сохранена');
  assert.ok(statSync(join(dir, 'ops.jsonl.1')).size >= HOME_OPS_ROTATE_BYTES);
  const cur = readFileSync(join(dir, 'ops.jsonl'), 'utf8');
  assert.ok(cur.includes('op-new'));
  assert.ok(!cur.includes('old-0'), 'текущее поколение без старых записей');
  assert.ok(statSync(join(dir, 'ops.jsonl')).size < HOME_OPS_ROTATE_BYTES);

  // вытесненный opId выполняется как новая операция
  let replay = 0;
  const r2 = await ops.run('light.old', 'turn_on', {}, 'old-0', async () => { replay++; return executed('old-0'); });
  assert.equal(replay, 1);
  assert.equal(r2.outcome, 'executed');
  ops.close();
});

test('HaHomeProvider пишет операции в журнал каталога opsDir', async () => {
  const dir = tmp();
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'fake-test-token', { mode: 0o600 });
  const entity = 'light.test';
  const allow = { domains: ['light'], services: ['light.turn_on', 'light.turn_off'], entities: [entity] };
  class Socket extends EventEmitter {
    addEventListener(type, fn) { this.on(type, fn); }
    message(m) { this.emit('message', { data: JSON.stringify(m) }); }
    close() { this.emit('close'); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.type === 'auth') return queueMicrotask(() => this.message({ type: 'auth_ok' }));
      let result = null;
      if (m.type === 'get_states') result = [{ entity_id: entity, state: 'off', last_updated: '2020-01-01T00:00:00Z' }];
      if (m.type === 'call_service') queueMicrotask(() => this.message({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: entity, new_state: { entity_id: entity, state: 'on', last_updated: new Date().toISOString() } } } }));
      queueMicrotask(() => this.message({ type: 'result', id: m.id, success: true, result }));
    }
  }
  const p = new HaHomeProvider({
    url: 'http://ha.invalid:8123', tokenFile, budgetMs: 60, reconnectMs: 2, allow, opsDir: join(dir, 'journal'), stationMode: () => 'live',
    socket: () => { const s = new Socket(); queueMicrotask(() => s.message({ type: 'auth_required' })); return s; },
    fetch: async () => { throw new Error('unexpected REST'); }, log: nop,
  });
  p.readCatalog = async () => ({ areas: [], devices: [], entities: [{ entity_id: entity }] });
  p.readCatalogOnce = p.readCatalog;
  p.catalogLease = async () => ({ catalog: await p.readCatalog(), current: () => true });
  try {
    const r = await p.call(entity, 'turn_on', {}, 'ha-op-1', 1);
    assert.equal(r.outcome, 'executed');
    const recs = lines(join(dir, 'journal'));
    assert.equal(recs.length, 2);
    assert.equal(recs[0].entityId, entity);
    assert.ok(!('outcome' in recs[0]));
    assert.equal(recs[1].outcome, 'executed');
    assert.equal(statSync(join(dir, 'journal')).mode & 0o777, 0o700);
  } finally { p.close(); }
});
