// Resource for a local Lovelace dashboard. Only the already authenticated HA WS is used.
const labels = {
  'asr.received': 'Текст распознавания принят',
  'route.selected': 'Маршрут выбран',
  'model.started': 'Запрос к модели начат',
  'model.finished': 'Запрос к модели завершён',
  'reply.sent': 'Ответ отправлен (HTTP, без подтверждения озвучки)',
  'stage.failed': 'Ошибка этапа',
};

class StationLlmTurnStream extends HTMLElement {
  #config;
  #connection;
  #generation = 0;
  #unsubscribe;
  #retry;
  #cursor;
  #rows = [];
  #status;
  #gap;
  #list;
  #disconnect = () => {
    this.#stop();
    if (this.#status) this.#status.textContent = 'Нет связи с HA, ожидание…';
  };
  #ready = () => { this.#stop(); this.#start(); };

  setConfig(config) {
    if (!config.entry_id || !Number.isInteger(config.station_id) || config.station_id <= 0) {
      throw Error('Укажите entry_id интеграции и числовой station_id.');
    }
    this.#stop();
    this.#config = { entry_id: config.entry_id, station_id: config.station_id };
    this.#cursor = undefined;
    this.#rows = [];
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    const card = document.createElement('ha-card');
    const body = document.createElement('div');
    body.style.padding = '16px';
    const title = document.createElement('h3');
    title.textContent = config.title ?? `Журнал хода — станция ${config.station_id}`;
    this.#status = document.createElement('div');
    this.#status.textContent = 'Ожидание соединения…';
    this.#gap = document.createElement('p');
    this.#gap.hidden = true;
    this.#list = document.createElement('ol');
    body.append(title, this.#status, this.#gap, this.#list);
    card.append(body);
    root.replaceChildren(card);
    if (this.isConnected) this.#start();
  }

  set hass(hass) {
    if (this.#connection === hass.connection) return;
    this.#stop();
    this.#unlisten();
    this.#connection = hass.connection;
    if (this.isConnected) { this.#listen(); this.#start(); }
  }

  connectedCallback() { this.#listen(); this.#start(); }
  disconnectedCallback() { this.#unlisten(); this.#stop(); }
  getCardSize() { return 4; }

  #listen() {
    this.#connection?.addEventListener('disconnected', this.#disconnect);
    this.#connection?.addEventListener('ready', this.#ready);
  }

  #unlisten() {
    this.#connection?.removeEventListener('disconnected', this.#disconnect);
    this.#connection?.removeEventListener('ready', this.#ready);
  }

  #stop() {
    this.#generation++;
    clearTimeout(this.#retry);
    if (this.#unsubscribe) Promise.resolve().then(this.#unsubscribe).catch(() => {});
    this.#unsubscribe = undefined;
  }

  async #start() {
    if (!this.#config || !this.#connection?.connected || !this.isConnected) return;
    const generation = ++this.#generation;
    const alive = () => this.isConnected && this.#generation === generation;
    const command = { type: 'station_llm/turn_stream', ...this.#config, ...(this.#cursor ? { cursor: this.#cursor } : {}) };
    this.#status.textContent = 'Соединяемся с журналом…';
    try {
      const unsubscribe = await this.#connection.subscribeMessage((event) => {
        if (!alive()) return;
        if (event.type === 'open') {
          this.#status.textContent = 'Поток подключён';
          return;
        }
        if (event.type === 'closed' || event.type === 'unavailable') {
          this.#stop();
          if (event.type === 'unavailable') {
            this.#status.textContent = 'Поток недоступен: проверьте доступ и настройки интеграции.';
          } else {
            this.#status.textContent = 'Поток прерван, переподключение…';
            this.#retry = setTimeout(() => this.#start(), 2000);
          }
          return;
        }
        const row = event.data;
        if (!row || row.station_id !== this.#config.station_id) return;
        if (event.type === 'reset') {
          this.#rows = [];
          this.#gap.textContent = row.code === 'cursor_expired' ? 'Часть событий больше не хранится.' : 'Курсор сброшен; начат новый поток.';
          this.#gap.hidden = false;
        } else {
          const label = labels[row.kind];
          if (!label || event.cursor === this.#cursor) return;
          const time = new Date(row.ts_ms).toLocaleTimeString();
          const suffix = row.backend ?? row.code;
          this.#rows.unshift(`${time} · #${row.seq} · ${row.turn_id.slice(0, 8)} · ${label}${suffix ? ` — ${suffix}` : ''}${row.call ? ` (${row.call})` : ''}`);
        }
        if (event.type === 'turn') this.#cursor = event.cursor;
        this.#rows.length = Math.min(this.#rows.length, 20);
        this.#list.replaceChildren(...this.#rows.map((text) => {
          const item = document.createElement('li');
          item.textContent = text;
          return item;
        }));
      }, command, { resubscribe: false });
      if (!alive()) { await unsubscribe(); return; }
      this.#unsubscribe = unsubscribe;
    } catch (error) {
      if (!alive()) return;
      if (['forbidden', 'unauthorized', 'unknown_command'].includes(error?.code)) {
        this.#status.textContent = 'Поток недоступен: проверьте доступ и настройки интеграции.';
      } else {
        this.#status.textContent = 'Нет связи с HA, переподключение…';
        this.#retry = setTimeout(() => this.#start(), 2000);
      }
    }
  }
}

if (!customElements.get('station-llm-turn-stream')) {
  customElements.define('station-llm-turn-stream', StationLlmTurnStream);
}
