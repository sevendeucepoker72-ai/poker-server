/**
 * 2026-11-26 (players/profiles build, ON-12; owner DEC-22 (a): "keep guest carry-over open until
 * 2027-03-31, then retire the 202 guest rows (never delete) - build the retire step as a dated,
 * dry-run-first script, not an automatic job"; contract online C12).
 *
 * WHAT. Every row the carry-over could still claim (auth/guestClaim.isClaimableGuestRow: a
 * pre-shutoff GuestNNNN row, no master stamp, unclaimed, not banned) gets, in its own locked
 * transaction (re-checked under the lock):
 *   stats.guestRetiredAt = <ISO now>, token_version + 1
 * so its legacy token dies, guestRowState no longer calls it a guest (peek / claim refuse it) and
 * LISTABLE (social/publicIdentity) hides it from search / profiles / friends (the All-Time board
 * already hides unclaimed guests, ON-13). NEVER deletes a row, never moves a chip or a star. One
 * durable audit_log row GUEST_ROWS_RETIRED with the counts (local ids only, never a name).
 *
 * WHEN. `apply` is REFUSED before GUEST_CARRY_OVER_CLOSES_AT_ISO (2027-04-01T06:00Z = the end of
 * 2027-03-31 in Denver), and above `maxRows` (default 250; the measured count is ~202). A dry run
 * (the default) changes nothing and may run any time.
 *
 * HOW IT RUNS. Never automatically. The Railway database is not reachable from the dev box (its
 * public proxy was removed after the 2026-10-21 incident), so - like the legacy admin seed
 * retirement - it is a BOOT-TIME op gated by env, OFF unless set:
 *   RETIRE_UNCLAIMED_GUESTS=dry-run -> 90 s after boot: one `[retire-guests]` summary line
 *       (counts + up to 8 local ids); NO row changed.
 *   RETIRE_UNCLAIMED_GUESTS=apply   -> the same, then retire (refused before the closing date
 *       and above RETIRE_UNCLAIMED_GUESTS_MAX, default 250); then unset the variable.
 * Health: /api/health guestClaims.retire. scripts/retire-unclaimed-guests.ts keeps the same logic
 * as a CLI for a database reachable from where it runs.
 */
import type { Pool } from 'pg';
import { parseStatsColumn } from './loginIdentity';
import { isClaimableGuestRow, guestCarryOverClosed, GUEST_CARRY_OVER_CLOSES_AT_ISO, GUEST_RETIRED_AT_KEY } from './guestClaim';

export const GUEST_ROWS_RETIRED = 'GUEST_ROWS_RETIRED';
export const DEFAULT_MAX_GUEST_ROWS = 250;

type Db = Pick<Pool, 'query' | 'connect'>;

export interface GuestRetireRow { id: number; chips: number; level: number }

/** The rows the carry-over could still claim (parsed in JS: users.stats is TEXT on prod). */
export async function findUnclaimedGuestRows(db: Pick<Pool, 'query'>): Promise<GuestRetireRow[]> {
  const { rows } = await db.query(
    `SELECT id, username, chips, level, banned, created_at, stats::text AS stats FROM users
      WHERE username ~* '^Guest[0-9]+$' ORDER BY id`,
  );
  const out: GuestRetireRow[] = [];
  for (const r of rows) {
    if (!isClaimableGuestRow({ username: r.username, stats: r.stats, created_at: r.created_at, banned: r.banned })) continue;
    out.push({ id: Number(r.id), chips: Number(r.chips) || 0, level: Number(r.level) || 0 });
  }
  return out;
}

/** Retire ONE row (locked; re-checked under the lock). Resolves true when it changed the row. */
export async function retireGuestRow(db: Db, id: number, nowIso: string): Promise<boolean> {
  const client = await (db as Pool).connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id, username, banned, created_at, stats FROM users WHERE id = $1 FOR UPDATE', [id]);
    const row = rows[0];
    if (!row || !isClaimableGuestRow({ username: row.username, stats: row.stats, created_at: row.created_at, banned: row.banned })) {
      await client.query('ROLLBACK');
      return false;
    }
    const stats = parseStatsColumn(row.stats);
    stats[GUEST_RETIRED_AT_KEY] = nowIso;
    await client.query('UPDATE users SET stats = $2, token_version = COALESCE(token_version, 0) + 1 WHERE id = $1', [id, JSON.stringify(stats)]);
    await client.query('COMMIT');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

async function ensureAuditTable(db: Pick<Pool, 'query'>): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor TEXT,
    action TEXT NOT NULL,
    details JSONB
  )`);
}

export interface GuestRetireOutcome {
  apply: boolean;
  matched: number;
  retired: number[];
  refused: string | null;
  rows: GuestRetireRow[];
}

/** The whole run. Dry run unless `apply`; `apply` refused before the closing date and above `maxRows`. */
export async function retireUnclaimedGuests(db: Db, opts: { apply: boolean; nowMs?: number; maxRows?: number; actor?: string }): Promise<GuestRetireOutcome> {
  const nowMs = opts.nowMs ?? Date.now();
  const rows = await findUnclaimedGuestRows(db);
  const out: GuestRetireOutcome = { apply: opts.apply, matched: rows.length, retired: [], refused: null, rows };
  if (!opts.apply) return out;
  if (!guestCarryOverClosed(nowMs)) {
    out.refused = `the guest carry-over is open until ${GUEST_CARRY_OVER_CLOSES_AT_ISO}: apply is refused before then (owner DEC-22)`;
    return out;
  }
  const max = opts.maxRows ?? DEFAULT_MAX_GUEST_ROWS;
  if (rows.length > max) { out.refused = `matched ${rows.length} rows, more than --max=${max}: read the dry run first`; return out; }
  const nowIso = new Date(nowMs).toISOString();
  for (const r of rows) {
    if (await retireGuestRow(db, r.id, nowIso)) out.retired.push(r.id);
  }
  await ensureAuditTable(db);
  await db.query(
    'INSERT INTO audit_log (actor, action, details) VALUES ($1, $2, $3)',
    [opts.actor || 'SYSTEM:retire-unclaimed-guests', GUEST_ROWS_RETIRED, { matched: out.matched, retired: out.retired.length, retiredLocalIds: out.retired, at: nowIso }],
  );
  return out;
}

// ---------------------------------------------------------------------------
// The boot-time op (RETIRE_UNCLAIMED_GUESTS)
// ---------------------------------------------------------------------------

export type GuestRetireMode = 'off' | 'dry-run' | 'apply';

/** RETIRE_UNCLAIMED_GUESTS: 'dry-run' | 'apply'; anything else = off. */
export function guestRetireMode(raw: string | undefined = process.env.RETIRE_UNCLAIMED_GUESTS): GuestRetireMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'dry-run' || v === 'apply' ? v : 'off';
}

/** RETIRE_UNCLAIMED_GUESTS_MAX: a whole number >= 0; unset / junk = DEFAULT_MAX_GUEST_ROWS (250). */
export function guestRetireMax(raw: string | undefined = process.env.RETIRE_UNCLAIMED_GUESTS_MAX): number {
  if (raw == null || String(raw).trim() === '') return DEFAULT_MAX_GUEST_ROWS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_GUEST_ROWS;
}

export interface GuestRetireHealth {
  mode: GuestRetireMode;
  status: 'off' | 'pending' | 'dry_run' | 'done' | 'refused' | 'error';
  matched: number;
  retired: number;
  refused: string | null;
  at: string | null;
}

export const guestRetireStats: GuestRetireHealth = { mode: 'off', status: 'off', matched: 0, retired: 0, refused: null, at: null };

/** One boot run. Logs counts and local ids only. Never throws. */
export async function runGuestRetireBootOp(
  db: Db, mode: GuestRetireMode, maxRows: number,
  log: (line: string) => void = (l) => console.log(l),
  nowMs: () => number = Date.now,
): Promise<GuestRetireHealth> {
  guestRetireStats.mode = mode;
  if (mode === 'off') { guestRetireStats.status = 'off'; return guestRetireStats; }
  try {
    const out = await retireUnclaimedGuests(db, { apply: mode === 'apply', maxRows, nowMs: nowMs(), actor: 'SYSTEM:retire-unclaimed-guests(boot)' });
    Object.assign(guestRetireStats, {
      status: mode === 'dry-run' ? 'dry_run' : out.refused ? 'refused' : 'done',
      matched: out.matched, retired: out.retired.length, refused: out.refused, at: new Date().toISOString(),
    });
    log(`[retire-guests] ${JSON.stringify({
      event: mode === 'dry-run' ? 'dry_run' : 'retire_guests_done', mode, maxRows, closesAt: GUEST_CARRY_OVER_CLOSES_AT_ISO,
      matched: out.matched, retired: out.retired.length, refused: out.refused, sampleLocalIds: out.rows.slice(0, 8).map((r) => r.id),
    })}`);
  } catch (e: any) {
    Object.assign(guestRetireStats, { status: 'error', refused: null, at: new Date().toISOString() });
    log(`[retire-guests] ${JSON.stringify({ event: 'retire_guests_failed', mode, error: String(e?.message || e).slice(0, 160) })}`);
  }
  return guestRetireStats;
}
