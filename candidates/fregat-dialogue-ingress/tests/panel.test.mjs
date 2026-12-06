import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('../app/fregat_dialogue/', import.meta.url);
const script = readFileSync(new URL('panel.js', root), 'utf8');
const html = readFileSync(new URL('panel.html', root), 'utf8');

test('three rooms; relative short HTTPS fetch, plain text, TTL and hide', async () => {
  const ids = [...html.matchAll(/data-station="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(ids, [1, 2, 10]);
  const rooms = ids.map((id) => {
    const nodes = Object.fromEntries(['heard', 'speech', 'status', 'content'].map((name) => [name, {
      children: [], replaceChildren(...items) { this.children = items; }, hidden: true,
    }]));
    return {dataset: {station: String(id)}, nodes, querySelector: (sel) => nodes[sel.slice(1)]};
  });
  const timers = new Map(), events = new Map();
  let seq = 0, calls = 0;
  const document = {hidden: false, querySelectorAll: () => rooms, createElement: () => ({}),
    addEventListener: (name, fn) => events.set(name, fn)};
  const fetch = async (url, opts) => {
    calls++;
    assert.equal(url, './snapshot');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.credentials, 'same-origin');
    return {ok: true, headers: new Headers({'Content-Type': 'application/json'}),
      json: async () => [{station_id: 1, ttl_ms: 1234, heard: [{ts_ms: 1, text: '<img src=x>'}], speech: []},
        {station_id: 2, ttl_ms: 0}, {station_id: 10, ttl_ms: 500, heard: [], speech: []}]};
  };
  const globals = {document, window: document, fetch, location: {protocol: 'https:'}, performance: {now: () => 10},
    AbortController, setTimeout: (fn, delay) => (timers.set(++seq, [fn, delay]), seq), clearTimeout: (id) => timers.delete(id)};
  runInNewContext(script, globals);
  await new Promise(setImmediate);
  assert.equal(rooms[0].nodes.heard.children[0].textContent, '<img src=x>');
  assert.equal(rooms[0].nodes.content.hidden, false);
  assert.equal(rooms[1].nodes.content.hidden, true);
  assert.equal(rooms[1].nodes.status.textContent, 'Источник не подключён');
  assert.equal(rooms[2].nodes.status.textContent, 'Нет свежих реплик');
  [...timers.values()].find(([, ms]) => ms === 1234)[0]();
  assert.equal(rooms[0].nodes.heard.children.length, 0);
  document.hidden = true;
  events.get('visibilitychange')();
  assert.equal(timers.size, 0);
  runInNewContext(script, {...globals, location: {protocol: 'http:'}, document: {...document, hidden: false}});
  await new Promise(setImmediate);
  assert.equal(calls, 1);
});

test('provisioning is explicit, never posts on open/cancel, uses the session challenge', async () => {
  const actions = ['refresh', 'canary', 'confirm-backup', 'tls', 'generate', 'enable-live'];
  const buttons = actions.map((action) => ({dataset: {action}, addEventListener(_, fn) { this.click = fn; }}));
  const fields = new Map();
  const setup = {open: true, querySelectorAll: () => buttons,
    querySelector(s) { if (!fields.has(s)) fields.set(s, {}); return fields.get(s); },
    addEventListener(_, fn) { this.toggle = fn; }};
  const calls = [];
  let confirmed = false;
  runInNewContext(script, {
    document: {hidden: true, querySelectorAll: () => [], querySelector: () => setup, addEventListener() {}},
    window: {addEventListener() {}, confirm: () => confirmed}, location: {protocol: 'https:', origin: 'https://ha.home.ru'},
    AbortSignal, fetch: async (url, opts) => {
      calls.push([url, opts]);
      return {ok: true, headers: new Headers({'Content-Type': 'application/json'}),
        json: async () => ({state: opts.method === 'POST' ? 'live' : 'key', ca: true, tls: true, csrf: 'session-challenge'})};
    },
  });
  assert.equal(calls.length, 0);
  setup.toggle();
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  buttons.at(-1).click();
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  confirmed = true;
  buttons.at(-1).click();
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(([url, o]) => [url, o.method]), [
    ['./provision', 'GET'], ['./provision', 'GET'], ['./provision/enable-live', 'POST'],
  ]);
  assert.equal(calls[2][1].headers['X-Dialogue-CSRF'], 'session-challenge');
  assert.equal(calls[2][1].referrerPolicy, 'origin');
  assert.equal(calls[2][1].body, undefined);
});
