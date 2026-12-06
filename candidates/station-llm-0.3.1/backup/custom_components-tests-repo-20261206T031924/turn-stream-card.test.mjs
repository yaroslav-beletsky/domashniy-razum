import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('карточка HA использует только HA WS, подхватывает курсор после reconnect и показывает gap', async () => {
  class Element {
    isConnected = true;
    style = {};
    children = [];
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    attachShadow() { return this.shadowRoot = new Element(); }
  }
  let Card;
  globalThis.HTMLElement = Element;
  globalThis.document = { createElement: () => new Element() };
  globalThis.customElements = { get: () => undefined, define: (_, type) => { Card = type; } };
  await import('../../custom_components/station_llm/turn-stream-card.js');

  const listeners = new Map();
  const requests = [];
  let unsubscribed = 0;
  const connection = {
    connected: true,
    addEventListener: (type, f) => listeners.set(type, f),
    removeEventListener: (type) => listeners.delete(type),
    async subscribeMessage(receive, command, options) {
      assert.equal(options.resubscribe, false);
      requests.push({ receive, command });
      return () => { unsubscribed++; };
    },
  };
  const card = new Card();
  card.setConfig({ entry_id: 'fixture-entry', station_id: 2, token: 'not-transmitted' });
  card.hass = { connection };
  await setImmediate();
  assert.deepEqual(requests[0].command, { type: 'station_llm/turn_stream', entry_id: 'fixture-entry', station_id: 2 });
  const [, status, gap, list] = card.shadowRoot.children[0].children[0].children;
  const cursor = '2.aabbccdd-1111-2222-3333-aabbccddeeff.1';
  requests[0].receive({ type: 'turn', cursor, data: { station_id: 2, seq: 1, ts_ms: 123, turn_id: 'deadbeef', kind: 'asr.received' } });
  assert.match(list.children[0].textContent, /распознавания/);
  connection.connected = false;
  listeners.get('disconnected')();
  connection.connected = true;
  listeners.get('ready')();
  await setImmediate();
  assert.equal(requests[1].command.cursor, cursor);
  assert.equal(unsubscribed, 1);
  requests[1].receive({ type: 'open' });
  assert.match(status.textContent, /подключён/);
  requests[1].receive({ type: 'reset', cursor, data: { station_id: 2, seq: 1, code: 'cursor_expired' } });
  assert.equal(gap.hidden, false);
  assert.match(gap.textContent, /больше не хранится/);
  assert.deepEqual(list.children, []);
  card.disconnectedCallback();
  await setImmediate();
  assert.equal(unsubscribed, 2);
  assert.equal(listeners.size, 0);
});
