// IndexedDB session log (zero dependencies): the meeting survives refreshes and crashes.
//
//   sessions  keyPath id            config, speaker names, start/end, status
//   segments  keyPath id, by session TranscriptSegment + sessionId (appended on commit)
//   cards     keyPath id, by session ConsultantCard + sessionId
//   ledgers   keyPath sessionId      latest MeetingLedger
//
// Retention: a session is deleted on "New meeting"; anything from a prior local
// calendar day (or older than 24 h) is purged at startup ("new day, fresh tab").
// Writes are fire-and-forget: a failed write must never break the live meeting.
import type { ConsultantCard, MeetingLedger, SessionConfig, SpeakerNames, TranscriptSegment } from '../types.ts';
import { isToday } from './dayKey.ts';

const DB_NAME = 'sidekick';
const DB_VERSION = 1;
export const RETENTION_MS = 24 * 60 * 60 * 1000;

export interface SessionRecord {
  id: string;
  config: SessionConfig;
  names: SpeakerNames;
  scratchpadNotes?: string;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  status: 'live' | 'ended';
}

export interface StoredSession {
  record: SessionRecord;
  segments: TranscriptSegment[];
  cards: ConsultantCard[];
  ledger: MeetingLedger | null;
}

export interface RecoverySummary {
  id: string;
  projectName: string;
  startedAt: number;
  status: 'live' | 'ended';
  durationMs: number;
  segmentCount: number;
  cardCount: number;
}

export interface SessionLogWriter {
  begin: (record: SessionRecord) => void;
  update: (patch: Partial<Omit<SessionRecord, 'id'>>) => void;
  putSegment: (segment: TranscriptSegment) => void;
  putCard: (card: ConsultantCard) => void;
  putLedger: (ledger: MeetingLedger) => void;
}

type WithSession<T> = T & { sessionId: string };

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function strip<T extends object>(row: WithSession<T>): T {
  const copy = { ...row } as Partial<WithSession<T>>;
  delete copy.sessionId;
  return copy as T;
}

export class SessionLog {
  private readonly db: IDBDatabase;
  private warned = false;

  constructor(db: IDBDatabase) {
    this.db = db;
  }

  private write(stores: string[], fn: (tx: IDBTransaction) => void) {
    try {
      const tx = this.db.transaction(stores, 'readwrite');
      fn(tx);
      done(tx).catch(() => this.warn());
    } catch {
      this.warn();
    }
  }

  private warn() {
    if (this.warned) return;
    this.warned = true;
    console.warn('[sessionLog] a write failed; the meeting continues but may not be fully recoverable');
  }

  /** Writer bound to one session. Pass the existing record when resuming a restored session. */
  writer(sessionId: string, existing?: SessionRecord): SessionLogWriter {
    let record: SessionRecord | null = existing ?? null;
    const putRecord = () => {
      if (!record) return;
      const snapshot = { ...record };
      this.write(['sessions'], (tx) => tx.objectStore('sessions').put(snapshot));
    };
    return {
      begin: (r) => {
        record = { ...r, id: sessionId };
        putRecord();
      },
      update: (patch) => {
        if (!record) return;
        record = { ...record, ...patch, id: sessionId, updatedAt: Date.now() };
        putRecord();
      },
      putSegment: (segment) => {
        const row: WithSession<TranscriptSegment> = { ...segment, sessionId };
        this.write(['segments'], (tx) => tx.objectStore('segments').put(row));
      },
      putCard: (card) => {
        const row: WithSession<ConsultantCard> = { ...card, sessionId };
        this.write(['cards'], (tx) => tx.objectStore('cards').put(row));
      },
      putLedger: (ledger) => {
        this.write(['ledgers'], (tx) => tx.objectStore('ledgers').put({ sessionId, ledger, updatedAt: Date.now() }));
      },
    };
  }

  /**
   * Every session with at least one transcript line (live or ended), newest first.
   * Listing ALL of them (not just the latest) means starting a new meeting after a refresh
   * can never hide the long meeting you lost.
   */
  async listRecoverable(limit = 6): Promise<RecoverySummary[]> {
    const tx = this.db.transaction(['sessions', 'segments', 'cards'], 'readonly');
    const sessions = (await promisify(tx.objectStore('sessions').getAll())) as SessionRecord[];
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const out: RecoverySummary[] = [];
    for (const s of sessions) {
      if (out.length >= limit) break;
      const segments = (await promisify(
        tx.objectStore('segments').index('sessionId').getAll(IDBKeyRange.only(s.id)),
      )) as TranscriptSegment[];
      if (!segments.length) continue;
      const cardCount = await promisify(tx.objectStore('cards').index('sessionId').count(IDBKeyRange.only(s.id)));
      const lastEnd = segments.reduce((m, seg) => Math.max(m, seg.endMs), s.startedAt);
      out.push({
        id: s.id,
        projectName: s.config.projectName,
        startedAt: s.startedAt,
        status: s.status,
        durationMs: Math.max(0, lastEnd - s.startedAt),
        segmentCount: segments.length,
        cardCount,
      });
    }
    return out;
  }

  /** Most recent recoverable session (kept for callers/tests that want one). */
  async latestRecoverable(): Promise<RecoverySummary | null> {
    return (await this.listRecoverable(1))[0] ?? null;
  }

  async load(id: string): Promise<StoredSession | null> {
    const tx = this.db.transaction(['sessions', 'segments', 'cards', 'ledgers'], 'readonly');
    const record = (await promisify(tx.objectStore('sessions').get(id))) as SessionRecord | undefined;
    if (!record) return null;
    const range = IDBKeyRange.only(id);
    const segRows = (await promisify(tx.objectStore('segments').index('sessionId').getAll(range))) as WithSession<TranscriptSegment>[];
    const cardRows = (await promisify(tx.objectStore('cards').index('sessionId').getAll(range))) as WithSession<ConsultantCard>[];
    const ledgerRow = (await promisify(tx.objectStore('ledgers').get(id))) as { ledger: MeetingLedger } | undefined;
    return {
      record,
      segments: segRows.map(strip).sort((a, b) => a.startMs - b.startMs),
      cards: cardRows.map(strip).sort((a, b) => a.createdAt - b.createdAt),
      ledger: ledgerRow?.ledger ?? null,
    };
  }

  async delete(id: string): Promise<void> {
    const tx = this.db.transaction(['sessions', 'segments', 'cards', 'ledgers'], 'readwrite');
    tx.objectStore('sessions').delete(id);
    tx.objectStore('ledgers').delete(id);
    for (const name of ['segments', 'cards']) {
      const index = tx.objectStore(name).index('sessionId');
      const keys = await promisify(index.getAllKeys(IDBKeyRange.only(id)));
      for (const key of keys) tx.objectStore(name).delete(key);
    }
    await done(tx);
  }

  /** Delete sessions from prior local calendar days or untouched for `maxAgeMs` (24 h). */
  async purge(maxAgeMs = RETENTION_MS, now = Date.now()): Promise<number> {
    const tx = this.db.transaction(['sessions'], 'readonly');
    const sessions = (await promisify(tx.objectStore('sessions').getAll())) as SessionRecord[];
    const stale = sessions.filter((s) => !isToday(s.updatedAt, now) || now - s.updatedAt > maxAgeMs);
    for (const s of stale) await this.delete(s.id);
    return stale.length;
  }
}

let opening: Promise<SessionLog | null> | null = null;

/** Opens (once) the IndexedDB log; null where IndexedDB is unavailable. */
export function openSessionLog(): Promise<SessionLog | null> {
  if (opening) return opening;
  opening = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('segments')) {
        db.createObjectStore('segments', { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
      }
      if (!db.objectStoreNames.contains('cards')) {
        db.createObjectStore('cards', { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
      }
      if (!db.objectStoreNames.contains('ledgers')) db.createObjectStore('ledgers', { keyPath: 'sessionId' });
    };
    request.onsuccess = () => resolve(new SessionLog(request.result));
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return opening;
}
