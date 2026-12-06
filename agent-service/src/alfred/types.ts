/**
 * Alfred — офлайн NLU быстрого пути умного дома (модель из home-nlu-spec,
 * read-only источник). Здесь только типы, общие для engine/policy/service.
 */

/** Действия модели alfred-1 (action2id.json). */
export type AlfredActionName =
  | 'O'
  | 'activate'
  | 'close'
  | 'decrease'
  | 'get_status'
  | 'get_value'
  | 'increase'
  | 'negate_off'
  | 'negate_on'
  | 'notify'
  | 'open'
  | 'out_of_scope'
  | 'query'
  | 'set_color'
  | 'set_value'
  | 'timer'
  | 'turn_off'
  | 'turn_on';

export interface AlfredSlot {
  entity: string; // device | room | value | color | scene | metric | condition | duration | time
  value: string;
  confidence: number;
}

/** Один смысловой сегмент предсказания (модель умеет multi-action → несколько сегментов). */
export interface AlfredPrediction {
  action: AlfredActionName | string;
  confidence: number;
  slots: AlfredSlot[];
}

/** Устройство каталога умного дома (синтетический каталог в тестах, кэш Яндекса в проде). */
export interface CatalogDevice {
  id: string;
  name: string;
  /** Дополнительные имена/синонимы в нижнем регистре (как произносит владелец). */
  aliases: string[];
  /** Комната (каноническое имя, как в station.room). */
  room: string | null;
  /** Может ли устройство быть включено/выключено. */
  canPower: boolean;
}

export interface Catalog {
  rooms: string[];
  devices: CatalogDevice[];
}

/** Подтверждённое состояние устройства. Свежесть проверяет policy по at. */
export interface DeviceState {
  on: boolean;
  at: number;
}

export type StateProvider = (deviceId: string) => DeviceState | null;

/** Ожидающее уточнение комнаты/устройства, привязанное к станции, с TTL. */
export interface PendingRoomClarification {
  action: 'turn_on' | 'turn_off';
  deviceQuery: string; // как прозвучало устройство
  candidates: { id: string; name: string; room: string | null }[];
  expiresAt: number;
}

/**
 * Точечное правило подтверждённой владельцем привязки (opt-in; без явного
 * конфига ALFRED_CONFIRMED_BINDINGS_FILE — выключено). Случай: лампа «Кухня»
 * фактически висит в каталоге на «Гостиной», но владелец подтвердил, что
 * фраза «свет на кухне» означает именно её. Правило НЕ меняет комнату
 * устройства в Яндексе и не учит модель: это локальная переадресация цели
 * внутри resolver'а. Никакой глобальной догадки по имени: правило срабатывает
 * только когда канонический тип устройства из фразы совпадает (только «свет»)
 * и явная комната из фразы совпадает с логической комнатой правила.
 * Опциональная `phrase` — точная формулировка цели («пано», «подсветка мха»):
 * тогда комната не нужна, а более короткое слово («подсветка») правило не ловит.
 */
export interface ConfirmedBinding {
  /** Тип устройства из фразы (каноническое слово NLU). Поддержан только 'light'. */
  type: 'light';
  /**
   * Логическая комната из фразы (канонизируется normalizeRoom при сравнении).
   * Пустая строка допустима только вместе с `phrase`.
   */
  room: string;
  /** Подтверждённый владельцем deviceId из каталога (синтетический в тестах). */
  deviceId: string;
  /**
   * Точная формулировка цели, как произносит владелец. Сравнивается с текстом
   * целиком (normalize), а не с отдельным слотом: короткое слово внутри более
   * длинной фразы правило не активирует и чужое устройство не перетягивает.
   */
  phrase?: string;
}

export type AlfredDecision =
  | {
      kind: 'passthrough';
      reason: string;
      /**
       * Действие уверенной команды on/off, дошедшей до passthrough (guard
       * «negation», «no_device»): live использует его для фиксированного
       * ответа на отрицание и для контекста «выключи» без объекта.
       */
      action?: 'turn_on' | 'turn_off';
    }
  | {
      kind: 'answer';
      text: string;
      /**
       * no_op — состояние уже совпадает; planned — команда НЕ отправлена (dry-run);
       * executed/unconfirmed/unavailable — исход реального выполнения в live-режиме
       * (ставит service после POST+readback, policy их не производит).
       */
      outcome: 'no_op' | 'planned' | 'executed' | 'unconfirmed' | 'unavailable' | 'rejected';
      deviceId?: string;
      room?: string | null;
      /** Действие над целью (только turn_on/turn_off доходят до fast path). */
      action?: 'turn_on' | 'turn_off';
      /** Цель выбрана подтверждённой привязкой владельца или контекстом последней цели. */
      via?: 'confirmed_binding' | 'last_target';
    }
  | { kind: 'clarify'; question: string; pending: PendingRoomClarification };

/**
 * off — выключен; shadow — фоновый аудит; dry_run — ответы без команд дому;
 * live — ограниченное реальное выполнение: только allowlist станций/устройств,
 * только turn_on/turn_off одиночного света, всё остальное — прежний раннер.
 */
export type AlfredMode = 'off' | 'shadow' | 'dry_run' | 'live';

/**
 * ЕДИНСТВЕННЫЙ источник правды о допустимых режимах. Используется и валидацией
 * в admin-роуте, и нормализацией stations.alfred_mode при старте (db.ts).
 * История дефекта: нормализация со своим зашитым списком ('off','shadow',
 * 'dry_run') без 'live' на каждом рестарте контейнера перетирала выбранный
 * владельцем live → off. Новые режимы добавляются ТОЛЬКО сюда.
 */
export const ALFRED_MODES: readonly AlfredMode[] = ['off', 'shadow', 'dry_run', 'live'];

export function isAlfredMode(v: unknown): v is AlfredMode {
  return typeof v === 'string' && (ALFRED_MODES as readonly string[]).includes(v);
}
