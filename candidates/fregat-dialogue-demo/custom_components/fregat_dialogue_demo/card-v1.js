const tag = 'fregat-dialogue-demo';
const names = { 1: 'Кабинет', 2: 'Детская', 10: 'Гостинная' };
const id = /^[a-zA-Z0-9_-]{1,64}$/;

function node(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}

class FixtureCard extends HTMLElement {
  #config;
  #hass;
  #auth;
  #session;
  #pending;
  #status;
  #rows;

  setConfig(config) {
    if (!Number.isInteger(config.station_id) || !Object.hasOwn(names, config.station_id)
      || ![config.entry_id, config.subentry_id].every((v) => typeof v === 'string' && id.test(v))) {
      throw new Error('Нужны точные entry_id, subentry_id и числовой station_id.');
    }
    this.#config = { station_id: config.station_id, entry_id: config.entry_id, subentry_id: config.subentry_id };
    this.#reset();
  }

  set hass(value) {
    const changed = this.#hass?.connection !== value?.connection || this.#hass?.user?.id !== value?.user?.id
      || this.#hass?.user?.is_admin !== value?.user?.is_admin || this.#auth !== value?.auth?.accessToken;
    this.#hass = value;
    this.#auth = value?.auth?.accessToken;
    if (changed) this.#reset();
  }

  #reset = () => {
    this.#clear();
    if (!this.isConnected || !this.#config || this.#hass?.user?.is_admin !== true
      || document.hidden || location.protocol !== 'https:') return;
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    const card = node('ha-card');
    const body = node('div');
    body.style.padding = '16px';
    this.#status = node('p', 'Загрузка ДЕМО…');
    this.#status.setAttribute('role', 'status');
    this.#rows = node('div');
    body.append(node('h2', `ДЕМО · ${names[this.#config.station_id]}`),
      node('p', 'Вымышленные строки. Не диалог с колонкой.'), this.#status, this.#rows);
    card.append(body);
    root.append(card);
    this.#session = {};
    void this.#load(this.#session);
  };

  #clear = () => {
    this.#session = undefined;
    this.#pending?.abort();
    this.#pending = undefined;
    this.#rows?.replaceChildren();
    this.shadowRoot?.replaceChildren();
  };

  connectedCallback() {
    document.addEventListener('visibilitychange', this.#reset);
    window.addEventListener('pagehide', this.#clear);
    window.addEventListener('pageshow', this.#reset);
    this.#reset();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this.#reset);
    window.removeEventListener('pagehide', this.#clear);
    window.removeEventListener('pageshow', this.#reset);
    this.#clear();
  }

  async #load(session) {
    if (this.#session !== session || document.hidden) return;
    const ctl = new AbortController();
    this.#pending = ctl;
    const timeout = setTimeout(() => ctl.abort(), 3000);
    let denied = false;
    try {
      const { station_id, entry_id, subentry_id } = this.#config;
      const auth = this.#hass.auth;
      if (!auth || auth.expired || typeof auth.accessToken !== 'string' || !auth.accessToken) throw new Error();
      const response = await fetch(`/api/fregat_dialogue_demo/v1/${entry_id}/${subentry_id}/${station_id}`, {
        mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: ctl.signal,
        headers: { authorization: `Bearer ${auth.accessToken}` },
      });
      if (this.#session !== session) return;
      denied = response.status === 401 || response.status === 403;
      if (!response.ok) throw new Error();
      const row = await response.json();
      if (this.#session !== session) return;
      if (ctl.signal.aborted || document.hidden) throw new Error();
      if (row?.demo !== true || row.station_id !== station_id || Object.keys(row).length !== 4
        || ![row.heard, row.speech].every((text) => typeof text === 'string'
          && text.startsWith('ДЕМО: ') && [...text].length <= 200)) throw new Error();
      this.#rows.replaceChildren(node('p', `Фраза: ${row.heard}`), node('p', `Ответ: ${row.speech}`));
      this.#status.textContent = '';
    } catch {
      if (this.#session === session) {
        this.#rows.replaceChildren();
        this.#status.textContent = denied ? 'Нет доступа к ДЕМО.' : 'ДЕМО недоступно.';
      }
    } finally {
      clearTimeout(timeout);
      if (this.#session === session) this.#pending = undefined;
    }
  }
}

if (!customElements.get(tag)) customElements.define(tag, FixtureCard);
