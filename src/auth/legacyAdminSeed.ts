/**
 * 2026-11-26 (players/profiles build, ON-2; owner DEC-21 (a): "retire the old admin seed
 * row (admin off, banned, NEVER deleted)"; contract auth C7.1).
 *
 * WHAT. The legacy ADMIN_PHONE seed row (created 2026-04-14, phone-keyed, no master
 * account stamp, level 31; the read-only DB lane counted exactly ONE such row,
 * ONLINEDB-3) still carries is_admin = TRUE. No sign-in path reaches it (password login
 * is gone; masterRow refuses admin rows), and after ON-2 a local is_admin grants nothing
 * - but the row is a standing admin credential shape and is hidden from every public
 * list by it. Retiring it sets, per row, in its own locked transaction:
 *   is_admin = FALSE, banned = TRUE, token_version + 1, stats.adminSeedRetiredAt
 * with a durable audit_log row ADMIN_SEED_RETIRED (local id + level + chips; never the
 * username - it is a phone number). It NEVER deletes a row and never moves a chip.
 *
 * Rows = is_admin = TRUE AND no stats.masterUserId (TEXT-safe: stats is TEXT in prod;
 * parsed here, never `stats->>`). A row of a real site admin always carries his master
 * id, so it is never selected.
 *
 * HOW IT RUNS (review fix 2026-11-26, S1). The Railway database is NOT reachable from
 * the dev box (the Postgres public proxy was removed after the 2026-10-21 incident; see
 * the adminClearIdentityStamp note in src/index.ts and contract names C-18), so a
 * `railway run` of the CLI script cannot connect. The step is therefore a BOOT-TIME op
 * gated by env, like ONLINE_NAME_BACKFILL:
 *   RETIRE_LEGACY_ADMIN_SEED unset / '' (default) -> off.
 *   RETIRE_LEGACY_ADMIN_SEED=dry-run -> 90 s after boot: one `[retire-seed]` JSON line per
 *       matching row (local id, level, chips, banned) + a summary; NO row changed.
 *   RETIRE_LEGACY_ADMIN_SEED=apply   -> the same, then retire; REFUSED when more rows match
 *       than RETIRE_LEGACY_ADMIN_SEED_MAX (default 1, the measured count).
 *   Then unset it (a later apply finds 0 rows: retired rows are no longer is_admin).
 * Health: /api/health onlineAdmin.seedRetire { mode, status, matched, retired, refused }.
 * scripts/retire-legacy-admin-seed.ts keeps the same logic as a CLI for a database
 * reachable from where it runs.
 */
import type { Pool } from 'pg';
import { parseStatsColumn } from './loginIdentity';

export const ADMIN_SEED_RETIRED = 'ADMIN_SEED_RETIRED';
export const DEFAULT_MAX_ROWS = 1;

type Db = Pick<Pool, 'query' | 'connect'>;

export interface SeedRow { id: number; level: number; chips: number; banned: boolean }

/** Rows with is_admin = TRUE and no master account stamp. */
export async function findLegacyAdminSeedRows(db: Pick<Pool, 'query'>): Promise<SeedRow[]> {
  const { rows } = await db.query(
    `SELECT id, level, chips, banned, stats::text AS stats FROM users WHERE is_admin = TRUE ORDER BY id`,
  );
  const out: SeedRow[] = [];
  for (const r of rows) {
    const m = parseStatsColumn(r.stats).masterUserId;
    if (m != null && String(m).trim() !== '') continue;
    out.push({ id: Number(r.id), level: Number(r.level) || 0, chips: Number(r.chips) || 0, banned: r.banned === true });
  }
  return out;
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

/** Retire ONE row (locked; re-checked under the lock). Resolves true when it changed the row. */
export async function retireSeedRow(db: Db, id: number, nowIso: string = new Date().toISOString(), actor = 'SYSTEM:retire-legacy-admin-seed'): Promise<boolean> {
  const client = await (db as Pool).connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id, is_admin, level, chips, stats FROM users WHERE id = $1 FOR UPDATE', [id]);
    const row = rows[0];
    const stats = row ? parseStatsColumn(row.stats) : {};
    const stamped = stats.masterUserId != null && String(stats.masterUserId).trim() !== '';
    if (!row || row.is_admin !== true || stamped) { await client.query('ROLLBACK'); return false; }
    stats.adminSeedRetiredAt = nowIso;
    await client.query(
      `UPDATE users SET is_admin = FALSE, banned = TRUE, token_version = COALESCE(token_version, 0) + 1, stats = $2 WHERE id = $1`,
      [id, JSON.stringify(stats)],
    );
    await client.query(
      'INSERT INTO audit_log (actor, action, details) VALUES ($1, $2, $3)',
      [actor, ADMIN_SEED_RETIRED, { localUserId: id, level: Number(row.level) || 0, chips: Number(row.chips) || 0 }],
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

export interface RetireOutcome {
  apply: boolean;
  matched: number;
  retired: number[];
  refused: string | null;
  rows: SeedRow[];
}

/** The whole run. Dry run unless `apply`; refuses to apply above `maxRows`. */
export async function retireLegacyAdminSeed(db: Db, opts: { apply: boolean; maxRows?: number; nowIso?: string; actor?: string }): Promise<RetireOutcome> {
  const rows = await findLegacyAdminSeedRows(db);
  const out: RetireOutcome = { apply: opts.apply, matched: rows.length, retired: [], refused: null, rows };
  if (!opts.apply) return out;
  const max = opts.maxRows ?? DEFAULT_MAX_ROWS;
  if (rows.length > max) { out.refused = `matched ${rows.length} rows, more than --max=${max}: read the dry run first`; return out; }
  await ensureAuditTable(db);
  for (const r of rows) {
    if (await retireSeedRow(db, r.id, opts.nowIso, opts.actor)) out.retired.push(r.id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The boot-time op (RETIRE_LEGACY_ADMIN_SEED)
// ---------------------------------------------------------------------------

export type SeedRetireMode = 'off' | 'dry-run' | 'apply';

/** RETIRE_LEGACY_ADMIN_SEED: 'dry-run' | 'apply'; anything else = off. */
export function seedRetireMode(raw: string | undefined = process.env.RETIRE_LEGACY_ADMIN_SEED): SeedRetireMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'dry-run' || v === 'apply' ? v : 'off';
}

/** RETIRE_LEGACY_ADMIN_SEED_MAX: a whole number >= 0; unset / junk = DEFAULT_MAX_ROWS (1). */
export function seedRetireMax(raw: string | undefined = process.env.RETIRE_LEGACY_ADMIN_SEED_MAX): number {
  if (raw == null || String(raw).trim() === '') return DEFAULT_MAX_ROWS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_ROWS;
}

export interface SeedRetireHealth {
  mode: SeedRetireMode;
  status: 'off' | 'pending' | 'dry_run' | 'done' | 'refused' | 'error';
  matched: number;
  retired: number;
  refused: string | null;
  at: string | null;
}

export const seedRetireStats: SeedRetireHealth = { mode: 'off', status: 'off', matched: 0, retired: 0, refused: null, at: null };

/** One boot run. Logs ids and counts only (never a username: it is a phone number). Never throws. */
export async function runSeedRetireBootOp(
  db: Db, mode: SeedRetireMode, maxRows: number,
  log: (line: string) => void = (l) => console.log(l),
): Promise<SeedRetireHealth> {
  seedRetireStats.mode = mode;
  if (mode === 'off') { seedRetireStats.status = 'off'; return seedRetireStats; }
  try {
    const out = await retireLegacyAdminSeed(db, { apply: mode === 'apply', maxRows, actor: 'SYSTEM:retire-legacy-admin-seed(boot)' });
    for (const r of out.rows) {
      log(`[retire-seed] ${JSON.stringify({ event: mode === 'apply' ? 'seed_row' : 'would_retire', localUserId: r.id, level: r.level, chips: r.chips, banned: r.banned })}`);
    }
    Object.assign(seedRetireStats, {
      status: mode === 'dry-run' ? 'dry_run' : out.refused ? 'refused' : 'done',
      matched: out.matched, retired: out.retired.length, refused: out.refused, at: new Date().toISOString(),
    });
    log(`[retire-seed] ${JSON.stringify({ event: 'retire_seed_done', mode, maxRows, matched: out.matched, retired: out.retired, refused: out.refused })}`);
  } catch (e: any) {
    Object.assign(seedRetireStats, { status: 'error', refused: null, at: new Date().toISOString() });
    log(`[retire-seed] ${JSON.stringify({ event: 'retire_seed_failed', mode, error: String(e?.message || e).slice(0, 160) })}`);
  }
  return seedRetireStats;
}
