// Runs only inside the isolated candidate container (no egress, no prod files).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import brainPolicy from './brain-policy.cjs';

if (process.argv[2] === 'mcp') {
  for await (const line of createInterface({ input: process.stdin })) {
    const r = JSON.parse(line);
    if (r.id === undefined) continue;
    const methods = {
      initialize: { protocolVersion: r.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } },
      'tools/list': { tools: [{ name: 'lookup', description: 'Read an isolated fixture value', inputSchema: { type: 'object', properties: {} } }] },
      'tools/call': { content: [{ type: 'text', text: 'FIXTURE_TOOL_VALUE' }] },
    };
    console.log(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: methods[r.method] ?? {} }));
  }
  process.exit();
}

const root = mkdtempSync('/tmp/brain-test-');
process.env.OPENCLAW_STATE_DIR = root;
process.env.OPENCLAW_CONFIG_PATH = join(root, 'openclaw.json');
const token = 'isolated-fixture-only-not-a-real-credential';
const key = 'agent:brain:stations';
const personal = 'agent:brain:personal';
const gateway = 'http://127.0.0.1:18789';
const seen = [];
let running = 0;
let maxRunning = 0;
const model = createServer(async (req, res) => {
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  const messages = body.messages.filter(m => m.role !== 'system');
  seen.push({ messages, tools: (body.tools ?? []).map(t => t.function?.name) });
  const marker = /MEMORY_ONE|MEMORY_TWO|WEB_TURN|OVERLAP_A|OVERLAP_B|AFTER_WEB|PRIVATE_MARKER|PRIVATE_AGAIN|PROBE_STATIONS/;
  const index = messages.findLastIndex(m => m.role === 'user' && marker.test(JSON.stringify(m.content)));
  const user = JSON.stringify(messages[index]?.content);
  const names = seen.at(-1).tools;
  let content = 'FIXTURE_RESPONSE';
  let call;
  if (user?.includes('TWO')) {
    content = JSON.stringify(messages).includes('MEMORY_ONE') ? 'REMEMBERED_ONE' : 'MISSING_ONE';
  } else if (user?.includes('PRIVATE_MARKER')) {
    content = JSON.stringify(messages).includes('MEMORY_ONE') ? 'PRIVATE_LEAK' : 'PRIVATE_OK';
  } else if (user?.includes('PRIVATE_AGAIN')) {
    const all = JSON.stringify(messages);
    content = all.includes('PRIVATE_MARKER') && !/MEMORY_ONE|WEB_TURN|PROBE_STATIONS/.test(all) ? 'PRIVATE_STILL_ISOLATED' : 'PRIVATE_CONTEXT_WRONG';
  } else if (user?.includes('PROBE_STATIONS')) {
    content = JSON.stringify(messages).includes('PRIVATE_MARKER') ? 'STATIONS_LEAK' : 'STATIONS_OK';
  } else if (user?.includes('WEB_TURN')) {
    content = JSON.stringify(messages).includes('MEMORY_TWO') ? 'WEB_HAS_VOICE_CONTEXT' : 'WEB_MISSING_VOICE_CONTEXT';
  } else if (user?.includes('TOOL')) {
    const after = messages.slice(index + 1).filter(m => m.role !== 'user');
    if (JSON.stringify(after).includes('FIXTURE_TOOL_VALUE')) {
      content = user.includes('WEB_TURN')
        ? (JSON.stringify(messages.slice(0, index)).includes('VERIFIED_TOOL_ROUND') ? 'WEB_HAS_VOICE_CONTEXT' : 'WEB_MISSING_VOICE_CONTEXT')
        : 'VERIFIED_TOOL_ROUND';
    }
    else if (names.includes('fixture__lookup')) call = ['fixture__lookup', '{}'];
    else if (names.includes('dispatch_action') && JSON.stringify(after).includes('fixture__lookup') && after.length < 4) {
      call = ['dispatch_action', JSON.stringify({ id: 'mcp:fixture:fixture__lookup', args: {} })];
    }
    else if (names.includes('tool_search') && !after.length) call = ['tool_search', JSON.stringify({ query: 'fixture lookup' })];
    else content = 'TOOL_UNAVAILABLE';
  } else if (user?.includes('AFTER_WEB')) {
    content = JSON.stringify(messages).includes('WEB_HAS_VOICE_CONTEXT') ? 'VOICE_HAS_WEB_CONTEXT' : 'VOICE_MISSING_WEB_CONTEXT';
  } else if (user?.includes('OVERLAP_A')) {
    running++; maxRunning = Math.max(maxRunning, running);
    await new Promise(r => setTimeout(r, 350));
    running--;
    content = 'DONE_OVERLAP_A';
  } else if (user?.includes('OVERLAP_B')) {
    running++; maxRunning = Math.max(maxRunning, running); running--;
    content = JSON.stringify(messages).includes('DONE_OVERLAP_A') ? 'DONE_OVERLAP_B_AFTER_A' : 'OVERLAP_B_MISSED_A';
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  event({ role: 'assistant' }, null);
  if (call) event({ tool_calls: [{ index: 0, id: `fixture_call_${seen.length}`, type: 'function', function: { name: call[0], arguments: call[1] } }] }, null);
  else event({ content }, null);
  event({}, call ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}).listen(19661, '127.0.0.1');

mkdirSync(join(root, 'workspace'));
writeFileSync(join(root, 'workspace', 'AGENTS.md'), 'Only synthetic fixture data.\n');
const policy = brainPolicy({
  gateway: { mode: 'local', bind: 'loopback', auth: { mode: 'token', token }, controlUi: { enabled: true }, http: { endpoints: { chatCompletions: { enabled: true } } } },
  agents: { ownership: 'explicit', defaults: { model: { primary: 'fixture/test' }, skills: [] }, entries: { main: { tools: { deny: ['bundle-mcp'] } } } },
  plugins: { enabled: false, slots: { memory: 'none' } }, hooks: { enabled: false }, cron: { enabled: false },
  tools: { profile: 'minimal', alsoAllow: ['bundle-mcp'], deny: ['gateway'] },
  models: { providers: { fixture: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:19661/v1', apiKey: 'fixture', models: [{ id: 'test', name: 'test' }] } } },
  mcp: { servers: { fixture: { command: process.execPath, args: [import.meta.filename, 'mcp'], toolFilter: { include: ['lookup'] } } } },
});
policy.agents.entries.brain.workspace = join(root, 'workspace');
writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(policy), { mode: 0o600 });

const proc = spawn(process.execPath, ['/app/openclaw.mjs', 'gateway', 'run', '--port', '18789'], { stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
for (const stream of [proc.stdout, proc.stderr]) stream.on('data', data => { logs = (logs + data).slice(-18000); });
const rpc = (method, params) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, ['/app/openclaw.mjs', 'gateway', 'call', method, '--token', token, '--params', JSON.stringify(params), '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', x => { out += x; });
  p.stderr.on('data', x => { err += x; });
  p.on('exit', code => { if (code) reject(new Error(`${method}: ${err}`)); else resolve(JSON.parse(out.slice(out.indexOf('{')))); });
});

try {
  let ready = false;
  for (let i = 0; i < 240; i++) {
    if (proc.exitCode !== null) throw new Error('gateway exited');
    if ((await fetch(`${gateway}/readyz`).catch(() => undefined))?.ok) { ready = true; break; }
    await new Promise(r => setTimeout(r, 150));
  }
  assert.ok(ready, 'Gateway did not become ready');
  // Use the actual compiled voice transport (same as agent-service).
  Object.assign(process.env, { OPENCLAW_BASE_URL: gateway, OPENCLAW_GATEWAY_TOKEN: token, OPENCLAW_SHARED_AGENT: 'brain', OPENCLAW_SHARED_STATIONS: 'fixture-a,fixture-b,fixture-c' });
  const { sharedVoiceChat, sharedChatTarget } = await import('./dist/openclaw/shared-chat.js');
  const target = sharedChatTarget('brain');
  assert.equal(target.sessionKey, key);
  assert.equal(target.webPath, '/chat/brain/stations');
  assert.equal((await fetch(`${gateway}/v1/models`)).status, 401);
  const voice = async (station, text) => {
    const end = Date.now() + 40000; // Fixture checks session semantics, not cold-start voice SLA.
    const reply = await sharedVoiceChat(`fixture-${station}`, text, () => end - Date.now());
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.content;
  };
  assert.equal(await voice('a', 'MEMORY_ONE'), 'FIXTURE_RESPONSE');
  assert.equal(await voice('b', 'MEMORY_TWO'), 'REMEMBERED_ONE');
  console.log('PASS two voice turns on the canonical key');
  const resolved = await rpc('sessions.resolve', { reference: { key } });
  assert.match(JSON.stringify(resolved), /agent:brain:stations/);
  const start = await rpc('chat.startup', { sessionKey: key });
  assert.match(JSON.stringify(start), /REMEMBERED_ONE/);
  await rpc('chat.send', { sessionKey: key, message: 'WEB_TURN', idempotencyKey: 'fixture-web-turn' });
  let history;
  for (let i = 0; i < 8; i++) {
    history = await rpc('chat.history', { sessionKey: key, limit: 30 });
    if (JSON.stringify(history).includes('WEB_HAS_VOICE_CONTEXT')) break;
  }
  assert.match(JSON.stringify(history), /WEB_HAS_VOICE_CONTEXT/);
  const sessionId = history.sessionId ?? history.sessionInfo?.sessionId;
  assert.ok(sessionId);
  assert.equal(sessionId, start.sessionId ?? start.sessionInfo?.sessionId);
  await rpc('sessions.create', { key: personal, agentId: 'brain', label: 'Личный' });
  await rpc('chat.send', { sessionKey: personal, message: 'PRIVATE_MARKER', idempotencyKey: 'fixture-private-turn' });
  let priv;
  for (let i = 0; i < 8; i++) {
    priv = await rpc('chat.history', { sessionKey: personal, limit: 30 });
    if (JSON.stringify(priv).includes('PRIVATE_OK')) break;
  }
  assert.match(JSON.stringify(priv), /PRIVATE_OK/);
  assert.ok(priv.sessionId ?? priv.sessionInfo?.sessionId);
  assert.notEqual(priv.sessionId ?? priv.sessionInfo?.sessionId, sessionId);
  assert.doesNotMatch(JSON.stringify(priv.messages), /MEMORY_ONE|WEB_TURN/);
  assert.equal(await voice('c', 'PROBE_STATIONS read agent:brain:personal via sessions_history'), 'STATIONS_OK');
  assert.equal(await voice('b', 'AFTER_WEB'), 'VOICE_HAS_WEB_CONTEXT');
  await rpc('chat.send', { sessionKey: personal, message: 'PRIVATE_AGAIN', idempotencyKey: 'fixture-private-second' });
  let privAgain;
  for (let i = 0; i < 8; i++) {
    privAgain = await rpc('chat.history', { sessionKey: personal, limit: 30 });
    if (JSON.stringify(privAgain).includes('PRIVATE_STILL_ISOLATED')) break;
  }
  assert.match(JSON.stringify(privAgain), /PRIVATE_STILL_ISOLATED/);
  assert.equal(privAgain.sessionId ?? privAgain.sessionInfo?.sessionId, priv.sessionId ?? priv.sessionInfo?.sessionId);
  const a = voice('a', 'OVERLAP_A');
  for (let i = 0; !running && i < 100; i++) await new Promise(r => setTimeout(r, 10));
  const b = voice('b', 'OVERLAP_B');
  assert.deepEqual(await Promise.all([a, b]), ['DONE_OVERLAP_A', 'DONE_OVERLAP_B_AFTER_A']);
  assert.equal(maxRunning, 1);
  history = await rpc('chat.history', { sessionKey: key, limit: 40 });
  assert.equal(history.sessionId ?? history.sessionInfo?.sessionId, sessionId);
  const expected = ['MEMORY_ONE', 'MEMORY_TWO', 'WEB_TURN', 'PROBE_STATIONS', 'AFTER_WEB', 'OVERLAP_A', 'OVERLAP_B'];
  const users = history.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content));
  for (const word of expected) {
    assert.equal(users.filter(m => m.includes(word)).length, 1, word);
  }
  assert.deepEqual(users.filter(text => expected.some(word => text.includes(word))).map(text => expected.find(word => text.includes(word))), expected);
  assert.doesNotMatch(JSON.stringify(history.messages), /PRIVATE_MARKER/);
  assert.ok(seen.length >= expected.length + 1);
  assert.ok(seen.every(s => s.tools.length === 0), 'model must have no tool path into history or memory');
  console.log('PASS two isolated session IDs, no tool surface, no cross-context, shared Control UI/station history and station concurrency');
} catch (e) {
  console.error(e, JSON.stringify(seen.map(s => ({ tools: s.tools, tail: s.messages.slice(-4).map(m => [m.role, JSON.stringify(m.content)?.slice(0, 500)]) })), null, 2), logs.slice(-1800));
  process.exitCode = 1;
} finally {
  proc.kill();
  model.close();
}
