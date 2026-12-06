const tag = 'station-llm-dialogue-push';
const stations = Object.freeze({ 1: '192.168.88.48-5555', 2: '192.168.88.79-5555', 10: '192.168.88.27-5555' });

class StationDialogue extends HTMLElement {
  #hass;
  #context;
  #config;
  #pending;
  #poll;
  #expiry;
  #status;
  #results;

  setConfig(config) {
    if (typeof config.entry_id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(config.entry_id)
      || !Number.isInteger(config.station_id) || !Object.hasOwn(stations, config.station_id)) {
      throw new Error('Для «Диалога» нужны entry_id интеграции и числовой station_id.');
    }
    this.#config = { entry_id: config.entry_id, station_id: config.station_id,
      name: typeof config.name === 'string' ? config.name.slice(0, 60) : 'Станция' };
    this.#reset();
  }

  set hass(value) {
    const changed = this.#context?.connection !== value?.connection
      || this.#context?.id !== value?.user?.id || this.#context?.admin !== value?.user?.is_admin;
    this.#hass = value;
    this.#context = { connection: value?.connection, id: value?.user?.id, admin: value?.user?.is_admin };
    if (changed) this.#reset();
  }

  #visibility = () => this.#reset();
  connectedCallback() { document.addEventListener('visibilitychange', this.#visibility); this.#reset(); }
  disconnectedCallback() { document.removeEventListener('visibilitychange', this.#visibility); this.#clear(); }
  getCardSize() { return 3; }

  #clear() {
    this.#pending?.abort();
    this.#pending = undefined;
    clearTimeout(this.#poll);
    clearTimeout(this.#expiry);
    this.shadowRoot?.replaceChildren();
  }

  #reset() {
    this.#clear();
    if (!this.isConnected || !this.#config || !this.#context?.admin || document.hidden || location.protocol !== 'https:') return;
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    const style = element('style', `
      .body { padding: 16px; }
      header { display: flex; align-items: start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      h2, h3, p { margin: 0; }
      h2 { font-size: 1.25rem; line-height: 1.25; }
      h3 { font-size: 1rem; margin-bottom: 6px; }
      header p, .status, time, .note { color: var(--secondary-text-color); }
      .status { margin-top: 12px; }
      .results { display: grid; gap: 16px; }
      .results:not(:empty) { margin-top: 16px; }
      .note { margin-top: 10px; }
      ul { padding-inline-start: 1.25em; margin: 0; }
      li + li { margin-top: 8px; }
      li, section p { overflow-wrap: anywhere; max-width: 68ch; }
      time { display: block; font-size: .8125rem; }
    `);
    const card = element('ha-card');
    const body = element('div', undefined, 'body');
    const header = element('header');
    const title = element('div');
    title.append(element('h2', 'Диалог'), element('p', this.#config.name));
    header.append(title);
    this.#status = element('p', 'Ожидаем свежий снимок голосового аудита…', 'status');
    this.#status.setAttribute('role', 'status');
    this.#results = element('div', undefined, 'results');
    body.append(header, this.#status, this.#results);
    card.append(body);
    root.append(style, card);
    void this.#load();
  }

  async #load() {
    if (!this.#context?.admin || this.#pending || !this.isConnected || location.protocol !== 'https:') return;
    const pending = new AbortController();
    this.#pending = pending;
    const started = performance.now();
    const timeout = setTimeout(() => pending.abort(), 3500);
    const clearRows = (message) => {
      clearTimeout(this.#expiry);
      this.#results.replaceChildren();
      this.#status.textContent = message;
    };
    try {
      const { entry_id, station_id } = this.#config;
      // Do not use auth.data.hassUrl as the destination: it may be a configured HTTP origin.
      const auth = this.#hass.auth;
      // Let the frontend renew its own session; this component makes no external request.
      if (!auth || auth.expired || typeof auth.accessToken !== 'string' || !auth.accessToken) throw new Error();
      if (this.#pending !== pending || pending.signal.aborted || location.protocol !== 'https:') return;
      const response = await fetch(new URL(`/api/station_llm/dialogue/${entry_id}/${station_id}`, location.origin), {
        signal: pending.signal, cache: 'no-store', redirect: 'error', mode: 'same-origin', credentials: 'same-origin',
        headers: { authorization: `Bearer ${auth.accessToken}` },
      });
      if (this.#pending !== pending) return;
      if (response.status === 401 || response.status === 403) {
        clearRows('Нет доступа к диалогу станции.');
        return;
      }
      if (!response.ok) throw new Error();
      const { snapshot: data } = await response.json();
      if (this.#pending !== pending) return;
      if (pending.signal.aborted) throw new Error();
      if (data === null) { clearRows('Нет свежего снимка.'); return; }
      if (data?.station_id !== station_id || data.device !== stations[station_id] || data.source !== 'voice_audit' || data.openclaw_final !== null
        || !Number.isInteger(data.ttl_ms) || data.ttl_ms < 0 || data.ttl_ms > 25_000
        || !validRows(data.heard, 300) || !validRows(data.speech, 1000)) throw new Error();
      const remaining = data.ttl_ms - (performance.now() - started);
      if (remaining <= 0) { clearRows('Нет свежего снимка.'); return; }
      clearTimeout(this.#expiry);
      this.#expiry = setTimeout(() => clearRows('Снимок устарел.'), remaining);
      this.#results.replaceChildren(rows('Распознанные фразы', data.heard), rows('Текст к озвучке', data.speech));
      this.#status.textContent = 'Периодический снимок, не в реальном времени. Списки не сопоставлены. Это не дословный ответ модели и не подтверждение озвучки.';
    } catch {
      if (this.#pending === pending) clearRows('Голосовой аудит недоступен.');
    } finally {
      clearTimeout(timeout);
      if (this.#pending === pending) {
        this.#pending = undefined;
        this.#poll = setTimeout(() => void this.#load(), 5000);
      }
    }
  }
}

function validRows(rows, limit) {
  return Array.isArray(rows) && rows.length <= 5 && rows.every((row) => row
    && Number.isSafeInteger(row.ts_ms) && row.ts_ms > 0 && row.ts_ms <= 8_640_000_000_000_000
    && typeof row.text === 'string' && row.text.length > 0 && [...row.text].length <= limit);
}

function element(tagName, text, className) {
  const node = document.createElement(tagName);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function rows(label, items) {
  const section = element('section');
  section.append(element('h3', label));
  if (!items.length) {
    section.append(element('p', 'Нет данных'));
    return section;
  }
  const list = element('ul');
  for (const { ts_ms, text } of items) {
    const li = element('li');
    const date = new Date(ts_ms);
    const time = element('time', date.toLocaleString('ru-RU'));
    time.dateTime = date.toISOString();
    li.append(time, element('div', text));
    list.append(li);
  }
  section.append(list);
  return section;
}

if (!customElements.get(tag)) customElements.define(tag, StationDialogue);
