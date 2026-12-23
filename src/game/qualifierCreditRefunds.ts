/**
 * Platform sweep 2 (2026-12-22, ps-index-1-1) — a qualifier credit refund the
 * master did not answer is KEPT and retried until it does.
 *
 * Before: every release of a qualifier registration (a cancelled event, a
 * no-show at the start, no seat at the deal, a withdraw, the shutdown flush,
 * a refused entry or re-entry) made ONE POST to the master's
 * /qualifier-credits/refund/internal with a 6 s abort. A timeout or a 5xx
 * (a Cloud Run cold start, the 10-24 DB jam) was only audited
 * (QUALIFIER_*_CREDIT_REFUND_FAILED); the registration had already forgotten
 * the credit id, so nothing could try again and the player's earned entry
 * stayed used on the master.
 *
 * Now a refund whose answer was not a definite one ('failed': no answer, a
 * timeout, a non-2xx) is handed to this queue. It is kept in memory AND in
 * qualifier_credit_refund_pending (poker-server's own DB), retried with
 * backoff by the minute sweep, at the shutdown flush and after the next boot,
 * and dropped only when the master answers 200:
 *   - refunded: true  -> 'refunded' (the credit is usable again),
 *   - refunded: false -> 'not_redeemed' (the credit is not used: an earlier
 *     attempt whose answer was lost had already returned it). Nothing more to do.
 * Before each retry, a credit this process holds again for a live registration
 * (`heldLocally`: the first refund HAD landed and the player entered again with
 * the same credit) is dropped without calling the master, so a late retry never
 * frees a credit that pays for a new entry. A refund still unanswered after
 * `maxAgeMs` (7 days) is given up and reported for a hand check.
 *
 * Review fix-up — the same guard across processes: an entry may carry
 * `redeemedAt`, the master's stamp for the consume the refund undoes. It is
 * saved with the entry and sent on every retry, so a master that checks it
 * answers refunded:false ('not_redeemed') when the credit was consumed AGAIN
 * since (an event that already left the registry, another process during a
 * deploy overlap, the first retry after a boot): the late retry never frees it.
 * An entry is keyed by the credit id AND that stamp (`refund_key`): two refunds
 * of one credit for two consumes (the first answer lost, the player re-entered
 * with it, that entry released while the master is still slow) are two entries,
 * each retried with its own stamp, so the newer one is never dropped as a
 * duplicate of the older one (whose retry the master answers refunded:false).
 *
 * Only the credit id and its context are stored (no names, no phones).
 * Never throws.
 */

export type QualifierCreditRefundOutcome = 'refunded' | 'not_redeemed' | 'failed';

export interface QualifierCreditRefundEntry {
  creditId: string;
  qualifierId: string | null;
  /** The audit actor (the registrant's player id / login). */
  actor: string;
  reason: string;
  /** The master's redeemed_at stamp for the consume this refund undoes (opaque), when known. */
  redeemedAt?: string | null;
}

export type QualifierCreditRefundResolution = 'refunded' | 'not_redeemed' | 'held_again' | 'gave_up';

export interface RefundQueueDb {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** ASCII-only DDL, run lazily before the first write / read. */
export const QUALIFIER_CREDIT_REFUND_PENDING_DDL = `CREATE TABLE IF NOT EXISTS qualifier_credit_refund_pending (
  refund_key TEXT PRIMARY KEY,
  credit_id TEXT NOT NULL,
  qualifier_id TEXT,
  actor TEXT,
  reason TEXT,
  redeemed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT
)`;

export const qualifierCreditRefundStats = {
  /** Refunds handed to the queue (a first attempt with no definite answer). */
  queued: 0,
  /** ...of which saved in qualifier_credit_refund_pending. */
  persisted: 0,
  /** A save / update / delete / load the DB refused (the in-memory copy still retries). */
  persistFailures: 0,
  /** Rows read back at boot. */
  restored: 0,
  /** Retry attempts made. */
  retried: 0,
  /** Retries the master answered refunded:true. */
  recovered: 0,
  /** Retries the master answered refunded:false (an earlier attempt had returned it). */
  alreadyReturned: 0,
  /** Dropped without a call: the credit pays for a live registration again. */
  heldAgain: 0,
  /** Unanswered past maxAgeMs: given up, reported for a hand check. */
  gaveUp: 0,
  /** Refunds waiting now. */
  pending: 0,
};

interface Pending {
  /** The credit id, plus `|<redeemedAt>` when the entry has a stamp. */
  key: string;
  entry: QualifierCreditRefundEntry;
  attempts: number;
  firstFailedAt: number;
  nextAt: number;
}

export interface QualifierCreditRefundQueueDeps {
  db: () => RefundQueueDb | null;
  /** One refund call to the master (`redeemedAt`: the entry's stamp, null when unknown). */
  attempt: (creditId: string, redeemedAt: string | null) => Promise<QualifierCreditRefundOutcome>;
  /** true = this process holds the credit for a live registration again. */
  heldLocally?: (creditId: string) => boolean;
  /** Told once per resolved entry (audit, cache reset). */
  onResolved?: (entry: QualifierCreditRefundEntry, how: QualifierCreditRefundResolution, attempts: number) => void;
  now?: () => number;
  log?: (line: string) => void;
  /** Wait before retry number `attempts + 1` (default 30 s doubling, at most 30 min). */
  backoffMs?: (attempts: number) => number;
  /** Give up after this long unanswered (default 7 days). */
  maxAgeMs?: number;
}

export interface QualifierCreditRefundQueue {
  /** Keep a refund that got no definite answer. Resolves once it is saved (or the save failed). Never throws. */
  enqueue(entry: QualifierCreditRefundEntry): Promise<void>;
  /** Retry every due refund once; resolves with how many were resolved. `force` ignores the backoff (shutdown). Never throws. */
  retryPending(opts?: { force?: boolean }): Promise<number>;
  /** At boot: the rows a previous process saved. Returns how many were added. Never throws. */
  loadPersisted(): Promise<number>;
  pendingCount(): number;
  pendingCreditIds(): string[];
}

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const defaultBackoff = (attempts: number): number => Math.min(30 * 60_000, 30_000 * 2 ** Math.min(attempts, 10));
/** One entry per credit AND consume stamp (the credit id alone when the stamp is unknown). */
const refundKeyOf = (creditId: string, redeemedAt: string | null): string => (redeemedAt ? `${creditId}|${redeemedAt}` : creditId);

export function createQualifierCreditRefundQueue(deps: QualifierCreditRefundQueueDeps): QualifierCreditRefundQueue {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((line: string) => console.warn(line));
  const backoff = deps.backoffMs ?? defaultBackoff;
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const pending = new Map<string, Pending>();
  let tableReady = false;
  let running: Promise<number> | null = null;

  const db = (): RefundQueueDb | null => {
    try { return deps.db(); } catch { return null; }
  };
  const short = (e: any): string => String(e?.message || e).slice(0, 200);
  const sync = (): void => { qualifierCreditRefundStats.pending = pending.size; };

  async function ready(pool: RefundQueueDb): Promise<void> {
    if (tableReady) return;
    await pool.query(QUALIFIER_CREDIT_REFUND_PENDING_DDL);
    tableReady = true;
  }

  async function dbWrite(event: string, creditId: string, sql: string, params: unknown[]): Promise<boolean> {
    const pool = db();
    if (!pool) { qualifierCreditRefundStats.persistFailures++; return false; }
    try {
      await ready(pool);
      await pool.query(sql, params);
      return true;
    } catch (e: any) {
      qualifierCreditRefundStats.persistFailures++;
      log(`[qualifier-credit-refund] ${JSON.stringify({ event, creditId, error: short(e) })}`);
      return false;
    }
  }

  function resolve(p: Pending, how: QualifierCreditRefundResolution): void {
    pending.delete(p.key);
    sync();
    if (how === 'refunded') qualifierCreditRefundStats.recovered++;
    else if (how === 'not_redeemed') qualifierCreditRefundStats.alreadyReturned++;
    else if (how === 'held_again') qualifierCreditRefundStats.heldAgain++;
    else qualifierCreditRefundStats.gaveUp++;
    log(`[qualifier-credit-refund] ${JSON.stringify({ event: 'credit_refund_resolved', how, creditId: p.entry.creditId, qualifierId: p.entry.qualifierId, reason: p.entry.reason, attempts: p.attempts })}`);
    try { deps.onResolved?.(p.entry, how, p.attempts); } catch { /* reporting only */ }
  }

  async function enqueue(entry: QualifierCreditRefundEntry): Promise<void> {
    const creditId = String(entry?.creditId || '');
    if (!creditId) return;
    const redeemedAt = entry.redeemedAt ? String(entry.redeemedAt) : null;
    const key = refundKeyOf(creditId, redeemedAt);
    if (pending.has(key)) return;
    const t = now();
    const p: Pending = {
      key,
      entry: { creditId, qualifierId: entry.qualifierId ?? null, actor: String(entry.actor || ''), reason: String(entry.reason || ''), redeemedAt },
      attempts: 0,
      firstFailedAt: t,
      nextAt: t + backoff(0),
    };
    pending.set(key, p);
    sync();
    qualifierCreditRefundStats.queued++;
    log(`[qualifier-credit-refund] ${JSON.stringify({ event: 'credit_refund_queued', creditId, qualifierId: p.entry.qualifierId, reason: p.entry.reason })}`);
    const saved = await dbWrite(
      'credit_refund_persist_failed', creditId,
      `INSERT INTO qualifier_credit_refund_pending (refund_key, qualifier_id, actor, reason, next_at, credit_id, redeemed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (refund_key) DO NOTHING`,
      [key, p.entry.qualifierId, p.entry.actor, p.entry.reason, new Date(p.nextAt), creditId, redeemedAt],
    );
    if (saved) qualifierCreditRefundStats.persisted++;
  }

  async function retryOne(p: Pending): Promise<boolean> {
    const creditId = p.entry.creditId;
    let heldAgain = false;
    try { heldAgain = !!deps.heldLocally?.(creditId); } catch { heldAgain = false; }
    if (heldAgain) {
      resolve(p, 'held_again');
      await dbWrite('credit_refund_delete_failed', creditId, 'DELETE FROM qualifier_credit_refund_pending WHERE refund_key = $1', [p.key]);
      return true;
    }
    qualifierCreditRefundStats.retried++;
    p.attempts++;
    let outcome: QualifierCreditRefundOutcome = 'failed';
    try { outcome = await deps.attempt(creditId, p.entry.redeemedAt ?? null); } catch { outcome = 'failed'; }
    if (outcome === 'refunded' || outcome === 'not_redeemed') {
      resolve(p, outcome);
      await dbWrite('credit_refund_delete_failed', creditId, 'DELETE FROM qualifier_credit_refund_pending WHERE refund_key = $1', [p.key]);
      return true;
    }
    const t = now();
    if (t - p.firstFailedAt >= maxAgeMs) {
      resolve(p, 'gave_up');
      await dbWrite('credit_refund_delete_failed', creditId, 'DELETE FROM qualifier_credit_refund_pending WHERE refund_key = $1', [p.key]);
      return true;
    }
    p.nextAt = t + backoff(p.attempts);
    await dbWrite(
      'credit_refund_update_failed', creditId,
      'UPDATE qualifier_credit_refund_pending SET attempts = $2, next_at = $3 WHERE refund_key = $1',
      [p.key, p.attempts, new Date(p.nextAt)],
    );
    return false;
  }

  async function runRetry(force: boolean): Promise<number> {
    let resolved = 0;
    const t = now();
    for (const p of [...pending.values()]) {
      if (!pending.has(p.key)) continue;
      if (!force && p.nextAt > t) continue;
      try { if (await retryOne(p)) resolved++; } catch { /* never throws */ }
    }
    return resolved;
  }

  function retryPending(opts: { force?: boolean } = {}): Promise<number> {
    if (running) return running;
    if (pending.size === 0) return Promise.resolve(0);
    running = runRetry(opts.force === true).finally(() => { running = null; });
    return running;
  }

  async function loadPersisted(): Promise<number> {
    const pool = db();
    if (!pool) return 0;
    let added = 0;
    try {
      await ready(pool);
      const r = await pool.query('SELECT credit_id, refund_key, qualifier_id, actor, reason, redeemed_at, attempts, first_failed_at FROM qualifier_credit_refund_pending');
      const t = now();
      for (const row of r.rows || []) {
        const creditId = String(row.credit_id || '');
        const redeemedAt = row.redeemed_at ? String(row.redeemed_at) : null;
        const key = String(row.refund_key || '') || refundKeyOf(creditId, redeemedAt);
        if (!creditId || pending.has(key)) continue;
        const first = new Date(row.first_failed_at).getTime();
        pending.set(key, {
          key,
          entry: { creditId, qualifierId: row.qualifier_id ?? null, actor: String(row.actor || ''), reason: String(row.reason || ''), redeemedAt },
          attempts: Math.max(0, Number(row.attempts) || 0),
          firstFailedAt: Number.isFinite(first) ? first : t,
          nextAt: t,
        });
        added++;
      }
    } catch (e: any) {
      qualifierCreditRefundStats.persistFailures++;
      log(`[qualifier-credit-refund] ${JSON.stringify({ event: 'credit_refund_load_failed', error: short(e) })}`);
    }
    qualifierCreditRefundStats.restored += added;
    sync();
    return added;
  }

  return {
    enqueue,
    retryPending,
    loadPersisted,
    pendingCount: () => pending.size,
    pendingCreditIds: () => [...pending.values()].map((p) => p.entry.creditId),
  };
}
