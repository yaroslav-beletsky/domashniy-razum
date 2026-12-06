import fs from 'node:fs';
import path from 'node:path';
import type { HomeResult, HomeState } from './types.js';

export const HOME_OPS_ROTATE_BYTES = 5 * 1024 * 1024;

/** Одна запись журнала: `started` пишется до вызова сервиса (без outcome),
 *  итоговая строка — после. В свернутом виде (после fold) outcome заполнен. */
export interface JournalRecord {
  opId: string;
  entityId: string;
  service: string;
  startedAt: number;
  fingerprint: string;
  outcome?: string;
  reason?: string;
  ms?: number;
  state?: HomeState;
  execution?: HomeResult['execution'];
}

/** Durable append-only JSONL журнал операций.
 *  - один активный файл `ops.jsonl` плюс одна прокрутка `ops.jsonl.1`;
 *  - битая последняя строка (обрыв записи при падении) обрезается на старте,
 *    старт никогда не падает;
 *  - при достижении 5 МБ файл прокручивается: старое поколение становится
 *    `.1` (замещая прежнее), его записи вытесняются — журнал ограничен
 *    вытеснением, а не отказом в новых операциях;
 *  - сбой записи `started` выбрасывается наверх: мутация без durable-записи
 *    запрещена (fail closed). */
export class HomeJournal {
  private readonly file: string;
  private fd: number | undefined;
  private size = 0;
  private initPromise: Promise<void> | undefined;
  private readonly records = new Map<string, JournalRecord>();
  /** Вызывается после вытеснения старого поколения при ротации. */
  onEvicted?: () => void;

  constructor(private readonly dir: string) { this.file = path.join(dir, 'ops.jsonl'); }

  ready(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = new Promise<void>(resolve => { this.initSync(); resolve(); });
      // Каталог может появиться позже: следующая операция повторит инициализацию.
      this.initPromise.catch(() => { this.initPromise = undefined; });
    }
    return this.initPromise;
  }

  get(opId: string): JournalRecord | undefined { return this.records.get(opId); }

  /** Сущности с `started` без итога: мутация могла дойти до HA. */
  dangling(): string[] {
    const out: string[] = [];
    for (const r of this.records.values()) if (r.outcome === undefined && r.entityId) out.push(r.entityId);
    return out;
  }

  /** Синхронная запись + fsync: строка durable до возврата. */
  append(rec: JournalRecord): void {
    this.ensureOpen();
    if (this.size >= HOME_OPS_ROTATE_BYTES) this.rotate();
    const buf = Buffer.from(JSON.stringify(rec) + '\n', 'utf8');
    let written = 0;
    while (written < buf.length) written += fs.writeSync(this.fd!, buf, written, buf.length - written);
    fs.fsyncSync(this.fd!);
    this.size += buf.length;
    this.foldValue(rec);
  }

  close(): void {
    if (this.fd === undefined) return;
    try { fs.closeSync(this.fd); } catch { /* уже закрыт */ }
    this.fd = undefined;
  }

  private ensureOpen(): void {
    if (this.fd !== undefined) return;
    this.fd = fs.openSync(this.file, 'a', 0o600);
    this.size = fs.fstatSync(this.fd).size;
  }

  private initSync(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dir, 0o700); } catch { /* каталог уже существует и недоступен для chmod — увидим на записи */ }
    let raw = '';
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { /* первый старт */ }
    const kept = this.trimBrokenTail(raw);
    if (kept !== raw) fs.truncateSync(this.file, Buffer.byteLength(kept, 'utf8'));
    for (const line of kept.split('\n')) if (line) this.fold(line);
    this.ensureOpen();
  }

  /** Обрезает неполную последнюю строку и битые замыкающие строки; середина
   *  с повреждениями не обрезается, такие строки пропускаются при fold. */
  private trimBrokenTail(raw: string): string {
    if (raw === '') return raw;
    const lines = raw.split('\n');
    let dropped = false;
    if (lines[lines.length - 1] === '') lines.pop();
    else { lines.pop(); dropped = true; }
    while (lines.length > 0) {
      const last = lines[lines.length - 1];
      if (last.trim() !== '' && this.parses(last)) break;
      lines.pop();
      dropped = true;
    }
    if (!dropped) return raw;
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  private parses(line: string): boolean {
    try { const v = JSON.parse(line); return !!v && typeof v === 'object' && typeof (v as Record<string, unknown>).opId === 'string'; }
    catch { return false; }
  }

  private fold(line: string): void {
    let v: unknown;
    try { v = JSON.parse(line); } catch { return; }
    this.foldValue(v);
  }

  private foldValue(v: unknown): void {
    if (!v || typeof v !== 'object') return;
    const r = v as Record<string, unknown>;
    if (typeof r.opId !== 'string' || !r.opId) return;
    const rec = this.records.get(r.opId);
    if (r.outcome === undefined) {
      const started: JournalRecord = {
        opId: r.opId,
        entityId: typeof r.entityId === 'string' ? r.entityId : '',
        service: typeof r.service === 'string' ? r.service : '',
        startedAt: Number(r.startedAt) || 0,
        fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : '',
      };
      if (rec) Object.assign(rec, started);
      else this.records.set(r.opId, started);
      return;
    }
    const patch = {
      outcome: String(r.outcome),
      reason: typeof r.reason === 'string' ? r.reason : '',
      ms: Number(r.ms) || 0,
      state: (r.state && typeof r.state === 'object' ? r.state : undefined) as JournalRecord['state'],
    };
    if (rec) Object.assign(rec, patch);
    else this.records.set(r.opId, { opId: r.opId, entityId: '', service: '', startedAt: 0, fingerprint: '', ...patch });
  }

  private rotate(): void {
    this.close();
    try { fs.rmSync(`${this.file}.1`, { force: true }); } catch { /* лучшее усилие */ }
    try { fs.renameSync(this.file, `${this.file}.1`); } catch { /* нечего прокручивать */ }
    this.records.clear();
    try { this.onEvicted?.(); } catch { /* колбэк хоста не должен ломать ротацию */ }
    this.ensureOpen();
    this.size = 0;
  }
}
