import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { HomeJournal, type JournalRecord } from './journal.js';
import type { HomeResult } from './types.js';

export const operationId = (): string => randomUUID();
const OUTCOMES = ['executed', 'no_change', 'unconfirmed', 'unavailable', 'rejected'];
const BLOCK_MS = 15000;
const defaultLog = (entry: object): void => { console.info(JSON.stringify({ event: 'home.operation', ...entry })); };

export interface HomeOperationsOptions { dir?: string; log?: (entry: object) => void }

/** Дедупликация и неопределённость после падения — из durable JSONL-журнала,
 *  не из памяти процесса. `started` фиксируется на диске (fsync) ДО вызова
 *  сервиса, итоговая строка — после. Повтор opId после перезапуска:
 *  `started` без итога → `unconfirmed` и блок сущности на 15 с; запись с
 *  готовым итогом → прежний результат без обращения к провайдеру. Сбой записи
 *  `started` отклоняет операцию: мутация без журнала запрещена. Лимита записей
 *  нет: при 5 МБ журнал прокручивается и вытесняет самые старые записи. */
export class HomeOperations {
  private readonly journal: HomeJournal;
  private readonly records = new Map<string, { fingerprint: string; settled: boolean; result: Promise<HomeResult> }>();
  private readonly busy = new Set<string>();
  private readonly blockedUntil = new Map<string, number>();
  private seeded = false;
  readonly audit: Array<{ operation_id: string; entity: string; outcome: string; reason: string; ms: number }> = [];
  constructor(private readonly options: HomeOperationsOptions = {}) {
    this.journal = new HomeJournal(options.dir ?? config.homeOpsDir);
    this.journal.onEvicted = () => { for (const [id, r] of this.records) if (r.settled) this.records.delete(id); };
  }
  run(entity: string, service: string, data: Record<string, unknown>, id: string, fn: () => Promise<HomeResult>): Promise<HomeResult> {
    const fingerprint = createHash('sha256').update(JSON.stringify([entity, service, data])).digest('hex');
    const old = this.records.get(id);
    const rejected = (reason: string): HomeResult => ({ outcome: 'rejected', reason, operation_id: id, ms: 0 });
    if (!id || id.length > 128 || !/^[\w-]+$/.test(id)) return Promise.resolve(rejected('invalid_operation_id'));
    if (old) return old.fingerprint === fingerprint ? old.result : Promise.resolve(rejected('operation_id_conflict'));
    const task = Promise.resolve().then(async (): Promise<HomeResult> => {
      // Резервируем сущность синхронно, до любых await: конкурентный вызов с
      // другим opId обязан увидеть entity_busy, а не проскочить мимо.
      if (this.busy.has(entity)) return rejected('entity_busy');
      this.busy.add(entity);
      try {
        try { await this.journal.ready(); } catch { this.records.delete(id); return rejected('journal_unavailable'); }
        if (!this.seeded) {
          // После перезапуска каждая висящая операция держит сущность 15 с.
          this.seeded = true;
          const now = Date.now();
          for (const e of this.journal.dangling()) if (!this.blockedUntil.has(e)) this.blockedUntil.set(e, now + BLOCK_MS);
        }
        const prior = this.journal.get(id);
        if (prior) {
          if (prior.fingerprint && prior.fingerprint !== fingerprint) return rejected('operation_id_conflict');
          if (prior.outcome === undefined) {
            // Повтор оборванной операции: мутация могла дойти — не повторяем её.
            this.blockedUntil.set(prior.entityId || entity, Date.now() + BLOCK_MS);
            const unconfirmed: HomeResult = { outcome: 'unconfirmed', reason: 'unconfirmed_after_restart', operation_id: id, ms: 0 };
            try { this.journal.append({ ...prior, outcome: unconfirmed.outcome, reason: unconfirmed.reason, ms: 0 }); } catch { /* запись останется висеть; ответ всё равно unconfirmed */ }
            return unconfirmed;
          }
          const r: HomeResult = { outcome: prior.outcome === 'no_op' ? 'no_change' : OUTCOMES.includes(prior.outcome) ? prior.outcome as HomeResult['outcome'] : 'unconfirmed', reason: prior.reason ?? '', operation_id: id, ms: prior.ms ?? 0, execution: prior.execution };
          if (prior.state) r.state = prior.state;
          return r;
        }
        const until = this.blockedUntil.get(entity);
        if (until !== undefined) {
          if (until > Date.now()) { this.records.delete(id); return rejected('previous_operation_unconfirmed'); }
          this.blockedUntil.delete(entity);
        }
        const startedAt = Date.now();
        const started: JournalRecord = { opId: id, entityId: entity, service, startedAt, fingerprint };
        try { this.journal.append(started); }
        catch { this.records.delete(id); return rejected('journal_unavailable'); }
        let result: HomeResult;
        let rethrow: unknown; let threw = false;
        try { result = await fn(); }
        catch (e) { threw = true; rethrow = e; result = { outcome: 'unconfirmed', reason: 'operation_threw', operation_id: id, ms: 0 }; }
        try { this.journal.append({ ...started, outcome: result.outcome, reason: result.reason, ms: result.ms, state: result.state, execution: result.execution }); }
        catch { /* итог не зафиксирован: после рестарта повтор даст unconfirmed — безопасно */ }
        if (threw) { this.records.delete(id); throw rethrow; }
        return result;
      } finally { this.busy.delete(entity); }
    }).then(result => {
      const settled = this.records.get(id);
      if (settled) settled.settled = true;
      const entry = { operation_id: id, entity: createHash('sha256').update(entity).digest('hex').slice(0, 12), outcome: result.outcome, reason: result.reason, ms: result.ms };
      this.audit.push(entry);
      if (this.audit.length > 100) this.audit.shift();
      try { (this.options.log ?? defaultLog)(entry); } catch { /* лог не меняет исход */ }
      return result;
    }, error => { const r = this.records.get(id); if (r) r.settled = true; throw error; });
    this.records.set(id, { fingerprint, settled: false, result: task });
    return task;
  }
  close(): void { this.journal.close(); }
}
