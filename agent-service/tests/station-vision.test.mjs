import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rename, symlink, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { parseRegistry, parseSelector } from '../dist/vision/cameras.js';
import { readCameraRegistry } from '../dist/vision/camera-registry.js';
import { correlatedPath, readSnapshot, GATEWAY_OUTBOX } from '../dist/vision/capture.js';
import { isVisionAlias, visionModelReader } from '../dist/openclaw/vision-model.js';
import { createServer } from 'node:net';
import { visionClient } from '../dist/vision/describe.js';
import { scene, within, SCENE_UNAVAILABLE, CAMERA_UNAVAILABLE, ASK_ROOM, ASK_VIEW, NO_CAMERA } from '../dist/vision/scene.js';
import { grantScene } from '../dist/vision/voice-lease.js';
import { stripVoiceMedia } from '../dist/loop/voice.js';
import { config } from '../dist/config.js';
import { db } from '../dist/db.js';
import { createFacadeRouter } from '../dist/openclaw/model-facade.js';
import { createHash, createHmac } from 'node:crypto';

const raw = await readFile(new URL('../config/cameras.json', import.meta.url), 'utf8');
const file = 'nvr-ch6-20261206-000000-ae05ef5d.jpg';
const path = `${GATEWAY_OUTBOX}/${file}`;
const jpeg = Buffer.from([255, 216, 255, 224, 255, 217]);
const live = () => new AbortController().signal;
const cmd = '{"room_id":"кабинет"}';
const end = () => Date.now() + 500;
const deps = () => ({ model: async () => 'vision-test', supports: async () => true,
  registry: async () => parseRegistry(raw), capture: async () => ({path, jpeg}), describe: async () => 'Вижу дверь.', log() {} });

test('vision reader rejects URLs, accepts aliases, and fails closed on absent socket', async () => {
  assert.equal(isVisionAlias('openrouter/org/model'), true);
  assert.equal(isVisionAlias('https://x/model'), false);
  assert.throws(() => visionModelReader('ws://localhost/model'));
  assert.equal(await visionModelReader('/nonexistent/fixture.sock')(live()), null);
});

test('vision reader sends exactly one RPC and requires the exact response shape', async () => {
  const dir = await import('node:fs/promises').then(fs => fs.mkdtemp('/tmp/vision-client-'));
  const path = `${dir}/model.sock`;
  let answer = '{"modelRef":"alias-A"}\n';
  const requests = [];
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    let raw = '';
    socket.on('data', chunk => {
      raw += chunk;
      if (!raw.includes('\n')) return;
      requests.push(raw);
      if (answer !== null) socket.end(answer);
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(path, resolve));
  try {
    const read = visionModelReader(path);
    assert.equal(await read(live()), 'alias-A');
    answer = '{"modelRef":"alias-B","extra":true}\n';
    assert.equal(await read(live()), null);
    answer = null;
    assert.equal(await read(live()), null);
    assert.deepEqual(requests, Array(3).fill('{"method":"station.vision-model.get","params":{}}\n'));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await import('node:fs/promises').then(fs => fs.rm(dir, { recursive: true, force: true }));
  }
});

test('registry strict XOR and camera id types', () => {
  for (const v of ['{', '{}', '{"room_id":"кабинет","camera_id":"nvr-6"}', '{"view":"дверь"}', '{"camera_id":["nvr-6"]}', '{"room_id":"кабинет","url":"https://x"}']) assert.equal(parseSelector(v), null);
  assert.deepEqual(parseSelector('{"room_id":"Кабинет"}'), {room_id:'кабинет'});
  assert.throws(() => parseRegistry(raw.replace('false', 'true')));
});

test('registry reopens after atomic rename and fails on malformed replacement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-registry-'));
  try {
    const target = join(dir, 'cameras.json');
    await writeFile(target, raw);
    assert.equal((await readCameraRegistry(target, live()))[5].room_id, 'кабинет');
    for (const value of [raw.replace('кабинет', 'тест'), 'bad']) {
      await writeFile(join(dir, 'swap'), value); await rename(join(dir, 'swap'), target);
      if (value === 'bad') await assert.rejects(readCameraRegistry(target, live()));
      else assert.equal((await readCameraRegistry(target, live()))[5].room_id, 'тест');
    }
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test('correlates exact MCP path and rejects duplicates, traversal and wrong channel', () => {
  const result = t => ({content:[{type:'text', text:t}]});
  assert.equal(correlatedPath(result(`path=${path}\nMEDIA:${path}`), 6), path);
  for (const t of [`MEDIA:${path}`, `path=${path}\npath=${path}`, `path=${path.replace('ch6','ch7')}`, `path=${GATEWAY_OUTBOX}/x/../${file}`]) assert.throws(() => correlatedPath(result(t), 6));
});

test('single fd rejects swapped symlink, stale, oversized and non-JPEG', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-jpeg-'));
  try {
    const f = join(dir, file);
    await writeFile(f, jpeg);
    assert.deepEqual(await readSnapshot(dir, path, Date.now(), live()), jpeg);
    await utimes(f, 1, 1); await assert.rejects(readSnapshot(dir, path, Date.now(), live()));
    await writeFile(f, Buffer.alloc(5 * 1024 * 1024 + 1)); await assert.rejects(readSnapshot(dir, path, Date.now(), live()));
    await writeFile(f, 'hello'); await assert.rejects(readSnapshot(dir, path, Date.now(), live()));
    await rename(f, join(dir, 'outside')); await symlink(join(dir,'outside'), f);
    await assert.rejects(readSnapshot(dir, path, Date.now(), live()));
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test('without an allowed model no camera or vision side effect', async () => {
  const d = deps(); let hits = 0;
  const logs = [];
  d.log = event => logs.push(event);
  d.capture = d.describe = async () => { hits++; throw Error(); };
  d.model = async () => null;
  const run = scene(d);
  assert.equal(await run(cmd,end(),live()), SCENE_UNAVAILABLE);
  d.model = async () => 'changed'; d.supports = async () => false;
  assert.equal(await run(cmd,end(),live()), SCENE_UNAVAILABLE);
  assert.equal(logs.at(-1).alias, null);
  assert.equal(hits, 0);
});

test('real socket client and catalog failures stop before capture or JPEG upload', async () => {
  const dir = await mkdtemp('/tmp/vision-gate-');
  const socketPath = join(dir, 'model.sock');
  let response = '';
  const server = createServer(peer => peer.once('data', () => peer.end(response)));
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  const originalFetch = globalThis.fetch;
  let catalogCalls = 0, shots = 0, uploads = 0;
  globalThis.fetch = async url => {
    if (new URL(url).pathname !== '/model/info') { uploads++; throw Error('unexpected upload'); }
    catalogCalls++;
    return Response.json({data:[{model_name:'text-only',model_info:{supports_vision:false,mode:'chat'}}]});
  };
  try {
    const run = scene({...deps(), model:visionModelReader(socketPath), ...visionClient('http://fixture/v1','fixture'),
      capture:async () => { shots++; return {path,jpeg}; }});
    for (response of ['', '{"modelRef":null}\n', '{"method":"wrong"}\n', '{"modelRef":"unknown"}\n', '{"modelRef":"text-only"}\n']) {
      assert.equal(await run(cmd,end(),live()), SCENE_UNAVAILABLE);
    }
    assert.deepEqual({catalogCalls,shots,uploads}, {catalogCalls:2,shots:0,uploads:0});
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise(resolve => server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('selection, errors, live model change, and only description in voice', async () => {
  const d = deps(); const seen = []; let model = 'one';
  d.model = async () => model;
  d.capture = async n => { seen.push(n); return { path, jpeg }; };
  d.describe = async alias => { seen.push(alias); return 'Вижу дверь.'; };
  const run = scene(d);
  // Комната названа, а камеры на неё нет — фраза 6, без захвата.
  assert.equal(await run('{"room_id":"балкон"}', end(), live()), NO_CAMERA);
  assert.equal(await run('{"camera_id":"nvr-1"}', end(), live()), CAMERA_UNAVAILABLE);
  const r = await run(cmd, end(),live());
  assert.deepEqual(r, { description: 'Вижу дверь.', frame: { path, jpeg } });
  assert.equal(stripVoiceMedia(r.description).trim(), 'Вижу дверь.');
  model = 'two'; await run('{"camera_id":"nvr-7"}', end(),live());
  d.registry = async () => [{camera_id:'nvr-2',channel:2,enabled:true,room_id:'кабинет'}, {camera_id:'nvr-6',channel:6,enabled:true,room_id:'кабинет'}];
  assert.equal(await run(cmd,end(),live()), ASK_VIEW);
  assert.deepEqual(seen,[6,'one',7,'two']);
});

for (const stage of ['model','capture','describe']) {
  test(`phase ${stage}: deadline and cancellation leave no next phase`, async () => {
    const d = deps(); let hits = 0;
    d[stage] = async () => { hits++; return new Promise(() => {}); };
    const run = scene(d); const expected = stage === 'capture' ? CAMERA_UNAVAILABLE : SCENE_UNAVAILABLE;
    const keepAlive = setTimeout(() => {}, 2000);
    try { assert.equal(await run(cmd,Date.now()+25,live()),expected); } finally { clearTimeout(keepAlive); }
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 20);
    try { assert.equal(await run(cmd,end(),ac.signal),expected); } finally { clearTimeout(timer); }
    assert.equal(hits,2);
  });
}

test('parallel request cannot take a second snapshot while vision is running', async () => {
  const d = deps(); let resume, started;
  const seen = new Promise(r=> { started=r; });
  d.describe = () => new Promise(r => { resume=r; started(); });
  const run = scene(d); const first = run(cmd,end(),live()); await seen;
  assert.equal(await run('{"camera_id":"nvr-7"}',end(),live()),CAMERA_UNAVAILABLE);
  resume('Вижу дверь.'); assert.deepEqual((await first).frame, { path, jpeg });
});

test('LiteLLM revalidates aliases and fails closed on catalog outage, forbids fallback and MEDIA injection', async () => {
  let info = 0, body, text = 'Вижу дверь.', outage = false;
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (new URL(url).pathname === '/model/info') {
      info++; if (outage) throw new Error('catalog unavailable');
      return Response.json({data:[{model_name:'one',model_info:{supports_vision:true,mode:'chat'}}, {model_name:'tts',model_info:{supports_vision:true,mode:'audio_speech'}}, {model_name:'text',model_info:{supports_vision:false,mode:'chat'}}]});
    }
    body = JSON.parse(opts.body);
    return Response.json({choices:[{finish_reason:'stop',message:{content:text}}]});
  };
  try {
    const v = visionClient('http://127.0.0.1/v1','test');
    assert.equal(await v.supports('https://x',live()),false);
    assert.equal(await v.supports('one',live()),true);
    assert.equal(await v.supports('tts',live()),false);
    assert.equal(await v.supports('text',live()),false);
    assert.equal(await v.supports('ONE',live()),false);
    outage = true;
    assert.equal(await v.supports('one',live()),false);
    assert.equal(info,5);
    assert.equal(await v.describe('one',jpeg,'Что там происходит?',live()),'Вижу дверь.');
    assert.deepEqual(body.fallbacks,[]); assert.equal(body.num_retries,0); assert.equal(body.max_tokens,120);
    // Вопрос едет с кадром, указание Дизайнера — system-сообщением.
    assert.match(body.messages[0].content,/свежему снимку/);
    assert.equal(body.messages[1].content[0].text,'Что там происходит?');
    assert.match(body.messages[1].content[1].image_url.url,/^data:image\/jpeg;base64,/);
    // Пустой ответ — не сбой формата: scene классифицирует его как UNCLEAR.
    text = ''; assert.equal(await v.describe('one',jpeg,'Что видно?',live()),'');
    text = 'Вижу дверь.\nMEDIA:/etc/password'; await assert.rejects(v.describe('one',jpeg,'Что видно?',live()));
  } finally { globalThis.fetch = saved; }
});

test('Facade JSON/SSE stop, one text call, mixed/forged/replayed calls do not execute', async () => {
  Object.assign(config,{openClawFacadeToken:'local-facade-test',openClawSharedAgent:'brain',stationSceneEnabled:true});
  db.prepare("insert or ignore into agents(slug,system_prompt,model,tools_enabled,max_rounds,budget_ms,max_tokens,memory_turns,created_at,updated_at) values('home','','text-test','[]',3,12000,250,1,0,0)").run();
  const id = db.prepare("select id from agents where slug='home'").get().id;
  db.prepare("insert into stations(device,brain,agent_id,created_at,updated_at) values('vision-test','openclaw',?,0,0)").run(id);
  let shots = 0, sent = [], mixed = false;
  const d = deps(); d.capture = async () => { shots++; return {path,jpeg}; };
  const app = express(); app.use(express.json(), createFacadeRouter(scene(d)));
  const srv = app.listen(0,'127.0.0.1'); await new Promise(r=>srv.once('listening',r));
  const saved = globalThis.fetch;
  const prevKey = process.env.STATION_SCENE_RECEIPT_KEY;
  const key = Buffer.alloc(32, 7);
  process.env.STATION_SCENE_RECEIPT_KEY = key.toString('hex');
  const receipt = (id, deadline) => {
    const data = `${id}.${deadline}.${file}.${createHash('sha256').update(jpeg).digest('hex')}.${createHash('sha256').update('Вижу дверь.').digest('hex')}`;
    return `${data}.${createHmac('sha256', key).update(`station-scene-result-v1\nagent:brain:stations\n${data}`).digest('hex')}`;
  };
  globalThis.fetch = async (_url, opts) => {
    sent.push(JSON.parse(opts.body));
    const tool_calls = [{id:'x',type:'function',function:{name:'station_describe_scene',arguments:cmd}}];
    if (mixed) tool_calls.push({id:'y',type:'function',function:{name:'other',arguments:'{}'}});
    return Response.json({choices:[{finish_reason:'tool_calls',message:{tool_calls}}]});
  };
  const post = (marker, stream = false, tool_choice = 'auto') => saved(`http://127.0.0.1:${srv.address().port}/v1/chat/completions`, {method:'POST',headers:{Authorization:'Bearer local-facade-test','Content-Type':'application/json'},body:JSON.stringify({model:'station/home',stream,tool_choice,messages:[{role:'system',content:marker}],tools:[{type:'function',function:{name:'other'}}]})});
  try {
    const deadline = Date.now()+3000;
    const g = grantScene(deadline,live());
    try {
      const resp = await post(g.system);
      assert.equal(resp.headers.get('x-station-scene-receipt'), receipt(g.id, deadline));
      const j = await resp.json();
      assert.equal(j.choices[0].finish_reason,'stop'); assert.equal(j.choices[0].message.content,'Вижу дверь.');
      assert.equal(j.choices[0].message.tool_calls,undefined); assert.equal(sent.length,1);
      assert.equal(sent[0].tools.at(-1).function.name,'station_describe_scene');
      assert.match(sent[0].tools.at(-1).function.description, /Каждый вызов делает свежий снимок\. На любой вопрос о том, что происходит сейчас, вызывай инструмент заново: прежние описания устарели\./);
      assert.ok(!JSON.stringify(sent[0]).includes(g.system));
      assert.equal((await post(g.system)).headers.get('x-station-scene-receipt'),null);
      assert.equal(sent.at(-1).tools.length,1);
    } finally {g.close();}
    const s = grantScene(Date.now()+3000,live());
    try { const r = await post(s.system,true); assert.ok(r.headers.has('x-station-scene-receipt')); const text = await r.text(); assert.match(text,/"finish_reason":"stop"/); assert.doesNotMatch(text,/MEDIA:/); }
    finally {s.close();}
    const h = grantScene(Date.now()+3000,live()); mixed = true;
    try { const j = await (await post(h.system)).json(); assert.equal(j.choices[0].message.content,SCENE_UNAVAILABLE); }
    finally {h.close();}
    const f = grantScene(Date.now()+3000,live());
    try { await post(f.system,false,'none'); assert.equal(sent.at(-1).tools.length,1); } finally {f.close();}
    assert.equal((await post('[station-scene-grant:'+'1'.repeat(64)+']')).headers.get('x-station-scene-receipt'), null);
    assert.equal(shots,2); assert.equal(sent.length,6);
  } finally {
    if (prevKey === undefined) delete process.env.STATION_SCENE_RECEIPT_KEY;
    else process.env.STATION_SCENE_RECEIPT_KEY = prevKey;
    globalThis.fetch = saved; srv.close();
  }
});
