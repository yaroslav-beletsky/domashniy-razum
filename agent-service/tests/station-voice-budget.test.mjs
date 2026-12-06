import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { after } from 'node:test';
import express from 'express';
import { voiceClean } from '../dist/loop/voice.js';

Object.assign(process.env, { HOME_DISPATCH: '1', HOME_PROVIDER: 'none', OPENCLAW_ENABLED: '1', OPENCLAW_BASE_URL: 'http://gateway.fixture',
  OPENCLAW_GATEWAY_TOKEN: 'fixture', OPENCLAW_SHARED_AGENT: 'brain', OPENCLAW_SHARED_STATIONS: 'a,b', AGENT_ADMIN_TOKEN: 'fixture-admin' });
const { dataRouter } = await import('../dist/routes/data.js');
const { adminRouter } = await import('../dist/routes/admin.js');
const { hashStationKey } = await import('../dist/auth.js');
const { db } = await import('../dist/db.js');
const { resolveVoiceWindow } = await import('../dist/voice/budget.js');
const { runOpenClawTurn } = await import('../dist/loop/brain.js');
const { openClawChat } = await import('../dist/openclaw/client.js');
const { openVoiceResponse } = await import('../dist/voice/http-turn.js');
const agentId = db.prepare("INSERT INTO agents(slug,model,budget_ms,created_at,updated_at) VALUES ('voice-fixture','unused',40,0,0)").run().lastInsertRowid;
const createStation = (device) => {
  const key = `sk-station-${device}-fixture`;
  const id = Number(db.prepare("INSERT INTO stations(device,key_hash,agent_id,brain,created_at,updated_at) VALUES (?,?,?,'openclaw',0,0)")
    .run(device, hashStationKey(key), agentId).lastInsertRowid);
  return { id, key, path: `/admin/stations/${id}/voice-budget`, probe: `/admin/stations/${id}/voice-delay-probe` };
};
const a = createStation('a');
const b = createStation('b');
const app = express();
app.use(express.json(), dataRouter);
app.use('/admin', adminRouter);
app.get('/fixture-expired', async (_req, res) => {
  const voice = openVoiceResponse(res, a.id, Number(agentId), resolveVoiceWindow(a.id, Date.now() - 7950));
  await sleep(100);
  if (voice.canReply()) res.status(200).send('не должна звучать');
});
const server = createServer(app).listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const httpFetch = globalThis.fetch;
let gateway = async () => { throw new Error('unexpected Gateway call'); };
globalThis.fetch = (url, opts) => String(url).startsWith('http://gateway.fixture/') ? gateway(opts) : httpFetch(url, opts);
const complete = (content) => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const request = (path, key = 'fixture-admin', method = 'GET', body, signal) => httpFetch(base + path, {
  method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, signal,
});
const turn = (station, content, signal) => request('/v1/chat/completions', station.key, 'POST', {
  model: 'agent:voice-fixture', messages: [{ role: 'user', content }],
}, signal);
const patch = (path, body) => request(path, undefined, 'PATCH', body);
const settings = '/admin/voice-settings';
const read = async (path) => (await request(path)).json();
const spoken = (r) => r.json().then((j) => j.choices[0].message.content);
const audit = (event) => db.prepare('SELECT station_id, meta FROM audit WHERE event=? ORDER BY id').all(event).map(r => ({ station: r.station_id, ...JSON.parse(r.meta) }));

test('voice removes whole MEDIA lines (CRLF and long paths), preserves prose and handles attachment-only', () => {
  assert.equal(voiceClean('Готово.\r\n \tMEDIA:/local/foo.jpg\r\n'), 'Готово.');
  assert.equal(voiceClean(' \tMEDIA: /a.jpg\r\n MEDIA: /b.jpg\n  '), 'Снимок в чате');
  assert.equal(voiceClean('Тег MEDIA: встречается в предложении.'), 'Тег MEDIA: встречается в предложении.');
  const long = voiceClean(` MEDIA:/${'a'.repeat(800)}\r\n${'Длинный текст '.repeat(100)}\nMEDIA:/b.jpg`, 60);
  assert.ok(long.startsWith('Длинный текст') && long.endsWith('…') && long.length <= 61);
  assert.ok(!long.includes('MEDIA:'));
});

test('authorized SQLite settings, bounds, inheritance, no writes on invalid input, persists across process restart', async () => {
  assert.equal((await request(settings, a.key)).status, 401);
  assert.equal((await request(a.path, a.key, 'PATCH', { override_s: 9 })).status, 401);
  assert.deepEqual(await read(settings), { default_budget_s: 12, min_s: 8, max_s: 24, step_s: 1 });
  assert.deepEqual(await read(a.path), { station_id: a.id, default_s: 12, override_s: null, effective_s: 12, min_s: 8, max_s: 24, step_s: 1 });
  for (const n of [7, 25, 12.5, '12', null, true]) assert.equal((await patch(settings, { default_budget_s: n })).status, 400);
  for (const body of [{ override_s: 7 }, { override_s: 25 }, { override_s: '12' }, { override_s: 12.5 }, {}, { override_s: 12, foo: 1 }]) {
    assert.equal((await patch(a.path, body)).status, 400);
  }
  assert.equal((await request('/admin/stations/999999/voice-budget')).status, 404);
  assert.equal((await read(a.path)).effective_s, 12);
  assert.equal((await patch(settings, { default_budget_s: 16 })).status, 200);
  assert.equal((await patch(a.path, { override_s: 24 })).status, 200);
  assert.equal((await read(b.path)).effective_s, 16);
  const script = `const {getStationVoiceBudget}=await import('./dist/voice/budget.js'); console.log(JSON.stringify(getStationVoiceBudget(${a.id})))`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), await read(a.path));
  assert.equal((await patch(a.path, { override_s: null })).status, 200);
  assert.equal((await read(a.path)).effective_s, 16);
  assert.equal(db.prepare('SELECT budget_ms FROM agents WHERE id=?').get(agentId).budget_ms, 40);
});

test('both voice routes use the snapshotted deadline and strip attachments, not the agent budget or web history', async () => {
  for (const dispatch of ['1', '0']) {
    process.env.HOME_DISPATCH = dispatch;
    await patch(a.path, { override_s: 24 });
    let active;
    const entered = new Promise((resolve) => { active = resolve; });
    gateway = async ({ body }) => { active(JSON.parse(body)); await sleep(100); return complete(' MEDIA: /capture.jpg\r\n'); };
    const underway = turn(a, 'Какой сегодня день?');
    assert.deepEqual((await entered).messages, [{ role: 'user', content: 'Какой сегодня день?' }]);
    await patch(a.path, { override_s: 8 });
    assert.equal(await spoken(await underway), 'Снимок в чате');
    const next = await turn(a, 'Почему небо голубое?');
    assert.equal(await spoken(next), 'Снимок в чате');
    assert.deepEqual(audit('voice.response_sent').filter(x => x.station === a.id).slice(-2).map(x => x.effective_s), [24, 8]);
  }
  const wireText = 'Подпись\nMEDIA: /capture.jpg';
  gateway = async () => complete(wireText);
  const raw = await openClawChat({ messages: [{ role: 'user', content: 'Покажи снимок' }], timeoutMs: 1000 });
  assert.equal(raw.content, wireText, 'Gateway client payload is not rewritten globally');
});

test('expired before Gateway admission, active Gateway abort on client close, no late response', async () => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId);
  const station = db.prepare('SELECT * FROM stations WHERE id=?').get(a.id);
  let calls = 0;
  let onStart;
  let onAbort;
  const ready = new Promise(r => { onStart = r; });
  const canceled = new Promise(r => { onAbort = r; });
  gateway = async ({ signal }) => {
    calls++;
    signal.addEventListener('abort', onAbort, { once: true });
    onStart();
    await sleep(150);
    return complete('Поздний ответ');
  };
  const expired = await runOpenClawTurn({ agent, station, messages: [{ role: 'user', content: 'Просрочено' }],
    voiceWindow: resolveVoiceWindow(a.id, Date.now() - 5500) });
  assert.equal(expired.deadline, true);
  assert.equal(calls, 0);
  const before = audit('voice.response_sent').length;
  const controller = new AbortController();
  const request = turn(a, 'Отмена', controller.signal);
  const rejected = assert.rejects(request, { name: 'AbortError' });
  await ready;
  controller.abort();
  await rejected;
  await canceled;
  await sleep(160);
  assert.equal(audit('voice.response_sent').length, before);
  const closed = audit('voice.client_closed').at(-1);
  assert.equal(closed.station, a.id);
  assert.equal((await httpFetch(base + '/fixture-expired')).status, 204);
  const deadline = audit('voice.deadline').at(-1);
  assert.equal(deadline.phase, 'turn');
  assert.ok(!audit('voice.response_sent').some(x => x.turn_id === deadline.turn_id));
});

test('probe sequence is admin-only, station-bound, exact after normalization, cancels and exhausts in order', async () => {
  const { takeVoiceProbe } = await import('../dist/voice/probe.js');
  const trigger = 'Проверка задержки ответа';
  const delays_s = [8, 12, 12, 24];
  assert.equal(takeVoiceProbe(a.id, trigger), undefined);
  assert.equal((await request(a.probe, a.key, 'PATCH', { delays_s, trigger })).status, 401);
  for (const body of [{ delays_s: [], trigger }, { delays_s: [9.5], trigger }, { delays_s: [31], trigger },
    { delays_s: ['8'], trigger }, { delays_s: [8], trigger: '…' }, { delays_s: Array(41).fill(8), trigger }]) {
    assert.equal((await patch(a.probe, body)).status, 400);
  }
  const armed = await (await patch(a.probe, { delays_s, trigger })).json();
  assert.equal(takeVoiceProbe(b.id, trigger), undefined);
  assert.equal(takeVoiceProbe(a.id, `${trigger} пожалуйста`), undefined);
  assert.equal((await patch(b.probe, { delays_s: null })).status, 204);
  const attempts = delays_s.map(() => takeVoiceProbe(a.id, 'ПРОВЕРКА  задержки, ответа!'));
  assert.deepEqual(attempts.map(({ attempt }) => attempt.delay_s), delays_s);
  assert.deepEqual(attempts.map(({ attempt }) => attempt.attempt_no), [1, 2, 3, 4]);
  assert.deepEqual(attempts.map(({ attempt }) => attempt.last_attempt), [false, false, false, true]);
  assert.ok(attempts.every(({ attempt }) => attempt.sequence_id === armed.sequence_id));
  assert.equal(takeVoiceProbe(a.id, trigger), undefined);
  assert.equal((await patch(a.probe, { delays_s: null })).status, 204);
  assert.ok(attempts.every(({ signal }) => signal.aborted));
});

test('sequence over HTTP records client_closed, sends only the next reply and finishes without a model', async () => {
  process.env.HOME_DISPATCH = '1';
  const trigger = 'Проверка задержки ответа';
  const arm = async (delays_s) => (await patch(a.probe, { delays_s, trigger })).json();
  const events = (name, id) => audit(`voice.${name}`).filter(e => e.sequence_id === id);
  const wait = async (fn) => {
    for (let i = 0; i < 100; i++) { const result = fn(); if (result) return result; await sleep(10); }
    assert.fail('audit event not recorded');
  };
  let modelCalls = 0;
  gateway = async () => { modelCalls++; return complete('Обычный ответ.'); };
  const { sequence_id: id } = await arm([8, 8]);
  assert.equal(await spoken(await turn(a, 'Почему небо голубое?')), 'Обычный ответ.');
  const controller = new AbortController();
  const first = assert.rejects(turn(a, trigger, controller.signal), { name: 'AbortError' });
  await wait(() => events('probe_started', id)[0]);
  controller.abort();
  await first;
  const closed = await wait(() => events('client_closed', id)[0]);
  assert.equal(closed.attempt_no, 1);
  assert.equal(closed.delay_s, 8);
  assert.ok(closed.client_closed_at_ms >= closed.started_at_ms);
  assert.equal(await spoken(await turn(a, trigger)), 'Номер 2. Проверка закончена.');
  const sent = events('response_sent', id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].attempt_no, 2);
  assert.ok(sent[0].response_sent_at_ms - sent[0].started_at_ms >= 7900);
  assert.equal(modelCalls, 1);
  assert.equal(await spoken(await turn(a, trigger)), 'Обычный ответ.');
  assert.equal(modelCalls, 2);
  const { sequence_id: canceledId } = await arm([8]);
  const inFlight = turn(a, trigger);
  await wait(() => events('probe_started', canceledId)[0]);
  assert.equal((await patch(a.probe, { delays_s: null })).status, 204);
  assert.equal((await inFlight).status, 204);
  assert.equal(events('probe_canceled', canceledId).length, 1);
  assert.equal(events('response_sent', canceledId).length, 0);
});
