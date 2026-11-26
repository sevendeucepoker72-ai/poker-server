/**
 * 2026-11-26 (players/profiles build, ON-3; owner DEC-8 (a); contract online C3.2)
 * - .online keeps the WEBSITE account status of every linked row and its public
 * lists follow it.
 *
 * Before: a player who closed (deleted) or lost (archived) his website account
 * stayed findable on .online - search, profile, friend requests, the boards -
 * because nothing told poker-server. Now a sweep PULLS the status from the
 * master: `POST {MASTER_API_URL}/internal/account-status` (internalAuth header
 * `X-Internal-Token` = INTERNAL_NOTIFY_TOKEN, the token poker-server already
 * sends to /play-status/internal), body `{ids}` (1..200 master ids), answer
 * `{success, accounts:[{id (as sent), found, archived, deleted}]}` in the SAME
 * order. No suspension field: games-suspended players stay listed (DEC-8).
 *
 * Per answer:
 *   found && (archived || deleted) -> users.master_status = 'deleted' | 'archived'
 *                                     ('deleted' is never downgraded to 'archived')
 *   found && neither               -> master_status = NULL (an Unarchive lists the
 *                                     row again); a 'deleted' row stays deleted
 *   found:false / any error / 401 / 404 (route not deployed) / timeout
 *                                  -> NO change (absence of evidence is not
 *                                     evidence: fail-open = today's lists)
 * The first time a row becomes 'deleted' it is ANONYMISED once (DEC-8 "kept for
 * audit"), row locked, one transaction: display_name NULL; stats loses the
 * master's name / phone / slug keys and the client blob (key removal inside the
 * lock, never a rewrite from an earlier read); customization and preferences
 * '{}'; a phone-like or non-`m:<uuid>` username becomes `deleted:<id>`. KEPT:
 * the id, stats.masterUserId (the audit link), chips / stars / level / xp,
 * counters, hand history, friendship rows (hidden by LISTABLE), public_id.
 * Sessions and seats are not touched (archived accounts cannot sign in; a seat
 * left behind ends through the normal reservation / cash-out paths, which credit
 * the kept row). Audit ONLINE_ACCOUNT_ANONYMISED (ids only).
 *
 * LISTABLE_USER_SQL (social/publicIdentity.ts) gains `AND master_status IS NULL`
 * only once the boot DDL has proven the column exists (setListableMasterStatusFilter),
 * so a failed ALTER can never make every leaderboard query fail (42703).
 *
 * Env: MASTER_STATUS_SWEEP_MS (default 1800000 = 30 min, read per run; 0 = off),
 * MASTER_API_URL, INTERNAL_NOTIFY_TOKEN. Health: /api/health masterAccountStatus.
 */
import type { Pool, PoolClient } from 'pg';
import { parseStatsColumn } from './loginIdentity';

export const ACCOUNT_STATUS_ROUTE = '/internal/account-status';
export const ACCOUNT_STATUS_BATCH = 200;
export const MASTER_STATUS_SWEEP_DEFAULT_MS = 1_800_000;
export const MASTER_STATUS_FIRST_SWEEP_DELAY_MS = 60_000;
export const ONLINE_ACCOUNT_ANONYMISED = 'ONLINE_ACCOUNT_ANONYMISED';

export type MasterStatus = 'archived' | 'deleted';

/** stats keys that carry the person's name / phone / slug / client data: removed when a row is anonymised. */
export const ANONYMISE_STATS_KEYS: readonly string[] = [
  'masterUsername', 'masterDisplayName', 'masterPhone', 'clientData',
  // names this build stores (auth/onlineNames.ts)
  'websiteName', 'displayNameBeforeBackfill',
];

export interface AccountStatusAnswer { id: string; found: boolean; archived: boolean; deleted: boolean }

export interface MasterAccountStatusHealth {
  enabled: boolean;
  intervalMs: number;
  sweeps: number;
  lastSweepAt: string | null;
  lastError: string | null;
  checked: number;
  hiddenArchived: number;
  hiddenDeleted: number;
  unhidden: number;
  anonymised: number;
  failOpen: number;
  columnReady: boolean;
}

export const masterAccountStatusStats: MasterAccountStatusHealth = {
  enabled: false, intervalMs: MASTER_STATUS_SWEEP_DEFAULT_MS, sweeps: 0, lastSweepAt: null, lastError: null,
  checked: 0, hiddenArchived: 0, hiddenDeleted: 0, unhidden: 0, anonymised: 0, failOpen: 0, columnReady: false,
};

/** MASTER_STATUS_SWEEP_MS, read per run: unset / invalid = 30 min; 0 = off. */
export function sweepIntervalMs(raw: string | undefined = process.env.MASTER_STATUS_SWEEP_MS): number {
  if (raw == null || String(raw).trim() === '') return MASTER_STATUS_SWEEP_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return MASTER_STATUS_SWEEP_DEFAULT_MS;
  if (n === 0) return 0;
  return Math.max(60_000, Math.floor(n));
}

/**
 * Boot DDL (poker-server's own Railway DB): users.master_status TEXT NULL +
 * users.master_status_at TIMESTAMPTZ NULL, then PROVE both exist through
 * information_schema (never trust the ALTER's silence). Never throws.
 */
export async function ensureMasterStatusColumns(pool: Pick<Pool, 'query'>): Promise<boolean> {
  try {
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS master_status TEXT');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS master_status_at TIMESTAMPTZ');
  } catch (e: any) {
    console.error('[master-status] ALTER users failed (lists keep the old rule this boot):', String(e?.message || e).slice(0, 160));
  }
  try {
    const { rows } = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users' AND column_name IN ('master_status', 'master_status_at')`,
    );
    const names = new Set(rows.map((r: any) => String(r.column_name)));
    return names.has('master_status') && names.has('master_status_at');
  } catch (e: any) {
    console.error('[master-status] column probe failed:', String(e?.message || e).slice(0, 160));
    return false;
  }
}

/** The answer of POST /internal/account-status for `ids`, or null (no answer: change nothing). */
export async function fetchAccountStatuses(
  ids: string[],
  opts: { baseUrl: string; token: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{ answers: AccountStatusAnswer[] | null; reason: string }> {
  if (!opts.token) return { answers: null, reason: 'token_unset' };
  if (!ids.length) return { answers: [], reason: 'ok' };
  const doFetch = opts.fetchImpl || fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 4000);
  try {
    const base = String(opts.baseUrl || '').replace(/\/+$/, '');
    const r = await doFetch(`${base}${ACCOUNT_STATUS_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': opts.token },
      body: JSON.stringify({ ids }),
      signal: ac.signal,
    });
    if (!r.ok) return { answers: null, reason: `http_${r.status}` };
    const body: any = await r.json().catch(() => null);
    const list = body && Array.isArray(body.accounts) ? body.accounts : null;
    if (!list || list.length !== ids.length) return { answers: null, reason: 'bad_shape' };
    const out: AccountStatusAnswer[] = [];
    for (let i = 0; i < ids.length; i++) {
      const a = list[i];
      if (!a || typeof a !== 'object' || String(a.id) !== ids[i] || typeof a.found !== 'boolean') return { answers: null, reason: 'bad_shape' };
      out.push({ id: ids[i], found: a.found, archived: a.archived === true, deleted: a.deleted === true });
    }
    return { answers: out, reason: 'ok' };
  } catch (e: any) {
    return { answers: null, reason: e?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/** What one answer does to a row's status: the new value, or undefined = no change. Pure. */
export function nextMasterStatus(current: string | null | undefined, a: AccountStatusAnswer): MasterStatus | null | undefined {
  if (!a.found) return undefined;
  const cur = current === 'deleted' || current === 'archived' ? current : null;
  if (a.deleted) return cur === 'deleted' ? undefined : 'deleted';
  if (a.archived) return cur === null ? 'archived' : undefined;   // 'deleted' is never downgraded
  return cur === 'archived' ? null : undefined;                  // an Unarchive lists the row again; 'deleted' stays
}

/**
 * A username to keep on an anonymised row: the collision-proof `m:<master uuid>` key
 * (masterRow.ts, optionally `:<hex>` suffixed) stays - it names no one; anything else (a
 * phone number, a first.last slug, a legacy display name) -> `deleted:<id>`.
 */
export function anonymisedUsername(username: unknown, id: number): string {
  const u = typeof username === 'string' ? username : '';
  const masterKey = /^m:[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(:[0-9a-f]+)?$/i.test(u);
  return masterKey ? u : `deleted:${id}`;
}

/** The rows the sweep asks about: master-stamped, not a merge tombstone. TEXT-safe on users.stats. */
export async function loadSweepRows(pool: Pick<Pool, 'query'>): Promise<Array<{ id: number; masterUserId: string; masterStatus: string | null }>> {
  const { rows } = await pool.query(
    `SELECT id, stats::text AS stats, master_status FROM users
      WHERE position('"masterUserId"' in COALESCE(stats::text, '')) > 0
        AND position('"mergedInto"' in COALESCE(stats::text, '')) = 0
      ORDER BY id`,
  );
  const out: Array<{ id: number; masterUserId: string; masterStatus: string | null }> = [];
  for (const r of rows) {
    const m = parseStatsColumn(r.stats).masterUserId;
    const s = m == null ? '' : String(m).trim();
    if (!s) continue;
    out.push({ id: Number(r.id), masterUserId: s, masterStatus: r.master_status ?? null });
  }
  return out;
}

/**
 * Mark a row 'deleted' and anonymise it, ONCE (row locked; a row already
 * 'deleted' is left alone). Resolves true when this call did it.
 */
export async function markDeletedAndAnonymise(pool: Pick<Pool, 'connect'>, id: number): Promise<boolean> {
  const client: PoolClient = await (pool as Pool).connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id, username, stats, master_status FROM users WHERE id = $1 FOR UPDATE', [id]);
    const row = rows[0];
    if (!row || row.master_status === 'deleted') { await client.query('ROLLBACK'); return false; }
    const stats = parseStatsColumn(row.stats);
    for (const k of ANONYMISE_STATS_KEYS) delete stats[k];
    stats.onlineAnonymisedAt = new Date().toISOString();
    await client.query(
      `UPDATE users SET master_status = 'deleted', master_status_at = NOW(), display_name = NULL,
              stats = $2, customization = '{}', preferences = '{}', username = $3
        WHERE id = $1`,
      [id, JSON.stringify(stats), anonymisedUsername(row.username, id)],
    );
    await client.query('COMMIT');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

export interface MasterStatusSweepDeps {
  pool: Pick<Pool, 'query' | 'connect'>;
  baseUrl: () => string;
  token: () => string;
  audit: (actor: string, action: string, details: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

/** One sweep over every master-stamped row. Never throws (errors land in the health block). */
export async function runMasterStatusSweep(deps: MasterStatusSweepDeps, st: MasterAccountStatusHealth = masterAccountStatusStats): Promise<void> {
  const log = deps.log || ((l: string) => console.log(l));
  st.sweeps++;
  st.lastSweepAt = new Date().toISOString();
  if (!st.columnReady) { st.lastError = 'column_not_ready'; return; }
  let rows: Array<{ id: number; masterUserId: string; masterStatus: string | null }>;
  try { rows = await loadSweepRows(deps.pool); } catch (e: any) { st.lastError = `load: ${String(e?.message || e).slice(0, 120)}`; return; }
  const counts = { checked: 0, hiddenArchived: 0, hiddenDeleted: 0, unhidden: 0, anonymised: 0, failOpen: 0 };
  let lastError: string | null = null;
  for (let i = 0; i < rows.length; i += ACCOUNT_STATUS_BATCH) {
    const batch = rows.slice(i, i + ACCOUNT_STATUS_BATCH);
    const { answers, reason } = await fetchAccountStatuses(batch.map((r) => r.masterUserId), {
      baseUrl: deps.baseUrl(), token: deps.token(), fetchImpl: deps.fetchImpl, timeoutMs: 4000,
    });
    if (!answers) { counts.failOpen++; lastError = reason; continue; }
    for (let j = 0; j < batch.length; j++) {
      const row = batch[j];
      counts.checked++;
      const next = nextMasterStatus(row.masterStatus, answers[j]);
      if (next === undefined) continue;
      try {
        if (next === 'deleted') {
          if (await markDeletedAndAnonymise(deps.pool, row.id)) {
            counts.hiddenDeleted++;
            counts.anonymised++;
            deps.audit('SYSTEM', ONLINE_ACCOUNT_ANONYMISED, { localUserId: row.id });
          }
        } else if (next === 'archived') {
          const r = await deps.pool.query(
            `UPDATE users SET master_status = 'archived', master_status_at = NOW() WHERE id = $1 AND master_status IS NULL`, [row.id],
          );
          if ((r.rowCount ?? 0) > 0) counts.hiddenArchived++;
        } else {
          const r = await deps.pool.query(
            `UPDATE users SET master_status = NULL, master_status_at = NOW() WHERE id = $1 AND master_status = 'archived'`, [row.id],
          );
          if ((r.rowCount ?? 0) > 0) counts.unhidden++;
        }
      } catch (e: any) {
        lastError = `write: ${String(e?.message || e).slice(0, 120)}`;
      }
    }
  }
  st.checked += counts.checked;
  st.hiddenArchived += counts.hiddenArchived;
  st.hiddenDeleted += counts.hiddenDeleted;
  st.unhidden += counts.unhidden;
  st.anonymised += counts.anonymised;
  st.failOpen += counts.failOpen;
  st.lastError = lastError;
  log(`[master-status] ${JSON.stringify({ event: 'sweep_done', rows: rows.length, ...counts })}`);
}

/**
 * Start the sweep: first run MASTER_STATUS_FIRST_SWEEP_DELAY_MS after boot, then
 * every MASTER_STATUS_SWEEP_MS (read before each run; 0 = stop). Timers are
 * unref'd. Returns a stop function (tests).
 */
export function startMasterStatusSweep(deps: MasterStatusSweepDeps, firstDelayMs = MASTER_STATUS_FIRST_SWEEP_DELAY_MS): () => void {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const plan = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(async () => {
      const interval = sweepIntervalMs();
      masterAccountStatusStats.intervalMs = interval;
      masterAccountStatusStats.enabled = interval > 0;
      if (interval === 0) return;
      try { await runMasterStatusSweep(deps); } catch (e: any) { masterAccountStatusStats.lastError = String(e?.message || e).slice(0, 120); }
      plan(sweepIntervalMs() || MASTER_STATUS_SWEEP_DEFAULT_MS);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };
  const interval = sweepIntervalMs();
  masterAccountStatusStats.intervalMs = interval;
  masterAccountStatusStats.enabled = interval > 0;
  if (interval > 0) plan(firstDelayMs);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
