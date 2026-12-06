import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

const tokens = { owner: 'fixture-owner-old-independent', ha: 'fixture-ha-independent', panel: 'fixture-panel-independent' };
Object.assign(process.env, { AGENT_ADMIN_TOKEN: tokens.owner, AGENT_HA_ADMIN_TOKEN: tokens.ha,
  AGENT_PANEL_ADMIN_TOKEN: tokens.panel, OPENCLAW_FACADE_TOKEN: 'fixture-facade-independent' });
const { createApps } = await import('../dist/http-apps.js');
const { assertBootConfig, config } = await import('../dist/config.js');
const { voice, facade, admin } = createApps();

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return (path, token, method = 'GET', body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body,
  });
}

test('voice, Facade and admin listeners are disjoint', async t => {
  const v = await listen(t, voice);
  const f = await listen(t, facade);
  const a = await listen(t, admin);
  assert.equal((await v('/health')).status, 200);
  const path = '/internal/openclaw/v1/chat/completions';
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.equal((await v('/admin/voice-settings', tokens.owner, method)).status, 404, method);
    assert.equal((await v(path, 'fixture-facade-independent', method)).status, 404, method);
    assert.equal((await f('/admin/voice-settings', tokens.owner, method)).status, 404, method);
    if (method !== 'POST') assert.equal((await f(path, 'fixture-facade-independent', method)).status, 404, method);
  }
  assert.equal((await f('/health')).status, 404);
  assert.equal((await f('/v1/models')).status, 404);
  assert.equal((await f('/v1/chat/completions', null, 'POST')).status, 404);
  assert.equal((await a('/health', tokens.owner)).status, 404);
  assert.equal((await a('/v1/chat/completions', tokens.owner, 'POST')).status, 404);
  assert.equal((await a('/internal/openclaw/v1/chat/completions', null, 'POST')).status, 404);
  assert.equal((await f(path, null, 'POST')).status, 401);
  assert.equal((await f(path, tokens.owner, 'POST')).status, 401);
  assert.equal((await f(path, 'fixture-facade-independent', 'POST', '{}')).status, 400);
  assert.equal((await a('/admin/stations')).status, 401);
  assert.equal((await a('/admin/stations', 'fixture-previous-shared')).status, 401);
});

test('HA status is owner-only and exposes no selection policy', async t => {
  const saved = config.homeProvider;
  t.after(() => { config.homeProvider = saved; });
  config.homeProvider = 'ha';
  const v = await listen(t, voice), a = await listen(t, admin);
  const path = '/admin/home/status';
  assert.deepEqual(await (await a(path,tokens.owner)).json(), {provider:'ha'});
  assert.equal((await a(path)).status,401);
  assert.equal((await a(path,tokens.ha)).status,403);
  assert.equal((await a(path,tokens.panel)).status,403);
  assert.equal((await v(path,tokens.owner)).status,404);
  assert.ok(!Object.hasOwn(await (await v('/health')).json(),'entity_allowlist_empty'));
});

test('boot rejects listener port collisions', () => {
  const previous = config.port;
  try {
    for (const port of [config.facadePort, config.adminPort, 0, 65536, 1.5]) {
      config.port = port;
      assert.throws(assertBootConfig, /distinct valid listener ports/);
    }
  } finally { config.port = previous; }
});

test('service grants are method-bound; MCP changes, secrets and delay probe stay owner-only', async t => {
  const a = await listen(t, admin);
  for (const role of ['ha', 'panel']) {
    for (const path of ['/stations', '/agents', '/audit?limit=1']) assert.equal((await a('/admin' + path, tokens[role])).status, 200);
    assert.equal((await a('/admin/stations/9999/voice-budget', tokens[role], 'PATCH', '{"override_s":14}')).status, 404);
    assert.equal((await a('/admin/stations/not-an-id/config', tokens[role])).status, 403);
    for (const [method, path] of [['HEAD', '/stations'], ['GET', '/mcp/1/secrets'], ['PUT', '/mcp/1/secrets'], ['POST', '/mcp'],
      ['PATCH', '/mcp/1'], ['PATCH', '/stations/1/voice-delay-probe'], ['GET', '/unregistered']]) {
      assert.equal((await a('/admin' + path, tokens[role], method)).status, 403, `${role}: ${method} ${path}`);
    }
  }
  assert.equal((await a('/admin/stations/9999/restart-bridge', tokens.ha, 'POST')).status, 404);
  assert.equal((await a('/admin/stations/9999/restart-bridge', tokens.panel, 'POST')).status, 403);
  assert.equal((await a('/admin/mcp', tokens.ha)).status, 403);
  assert.equal((await a('/admin/mcp', tokens.panel)).status, 200);
  assert.equal((await a('/admin/mcp/9999/secrets', tokens.owner)).status, 404);
  assert.equal((await a('/admin/new-operation', tokens.owner)).status, 403);
});

test('HA can reboot and restart the bridge; panel can read local control and manage station keys', async t => {
  const a = await listen(t, admin);
  // Absent station: 404 means the grant passed, without touching any device or keys.
  for (const [method, op] of [['POST', 'reboot'], ['POST', 'restart-bridge']]) {
    assert.equal((await a(`/admin/stations/9999/${op}`, tokens.ha, method)).status, 404);
    assert.equal((await a(`/admin/stations/9999/${op}`, tokens.panel, method)).status, 403);
  }
  for (const [method, op] of [['POST', 'key'], ['DELETE', 'key'], ['GET', 'local-control']]) {
    assert.equal((await a(`/admin/stations/9999/${op}`, tokens.panel, method)).status, 404);
    assert.equal((await a(`/admin/stations/9999/${op}`, tokens.ha, method)).status, 403);
  }
  assert.equal((await a('/admin/stations/9999/key', tokens.panel, 'GET')).status, 403);
});

test('boot requires all three nonblank admin credentials and reports only variable names', () => {
  assert.doesNotThrow(assertBootConfig);
  for (const [key, env] of [['adminToken', 'AGENT_ADMIN_TOKEN'], ['haAdminToken', 'AGENT_HA_ADMIN_TOKEN'],
    ['panelAdminToken', 'AGENT_PANEL_ADMIN_TOKEN']]) {
    const previous = config[key];
    try {
      for (const blank of ['', ' \t']) {
        config[key] = blank;
        assert.throws(assertBootConfig, { message: `Missing required admin credentials: ${env}` });
      }
    } finally { config[key] = previous; }
  }
});

test('duplicate credentials fail boot and cannot authorize a request', async t => {
  const a = await listen(t, admin);
  const previous = config.haAdminToken;
  config.haAdminToken = tokens.owner;
  try {
    assert.throws(assertBootConfig, /must be distinct/);
    assert.equal((await a('/admin/stations', tokens.owner)).status, 401);
  } finally { config.haAdminToken = previous; }
});
