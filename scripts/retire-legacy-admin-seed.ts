/**
 * 2026-11-26 (players/profiles build, ON-2; owner DEC-21 (a): "retire the old
 * admin seed row (admin off, banned, NEVER deleted)"; contract auth C7.1).
 *
 * FILE ONLY. NEVER RUN BY THE BUILD LANES. Run at ship time, after poker-server
 * ships ON-2 (per-action admin from the website) and the owner said yes.
 *
 * WHAT. The legacy ADMIN_PHONE seed row (created 2026-04-14, phone-keyed, no
 * master account stamp, level 31; the read-only DB lane counted exactly ONE
 * such row, ONLINEDB-3) still carries is_admin = TRUE. No sign-in path reaches
 * it (password login is gone; masterRow refuses admin rows), and after ON-2 a
 * local is_admin grants nothing - but the row is a standing admin credential
 * shape and is hidden from every public list by it. This script turns it off:
 *   is_admin = FALSE, banned = TRUE, token_version + 1, stats.adminSeedRetiredAt
 * per row, in its own locked transaction, with a durable audit_log row
 * ADMIN_SEED_RETIRED (local id + level + chips; never the username - it is a
 * phone number). It NEVER deletes a row and never moves a chip.
 *
 * Rows = is_admin = TRUE AND no stats.masterUserId (TEXT-safe: stats is TEXT in
 * prod; parsed here, never `stats->>`). A row of a real site admin always carries
 * his master id, so it is never selected.
 *
 * HOW (dry run by default; only --apply writes):
 *   railway run --service poker-server npx ts-node scripts/retire-legacy-admin-seed.ts
 *   railway run --service poker-server npx ts-node scripts/retire-legacy-admin-seed.ts --apply
 * `--apply` is REFUSED when more rows match than `--max=<n>` (default 1, the
 * measured count): look at the dry run first. Output: JSON lines, ids and counts.
 */
import { Pool } from 'pg';
import { parseStatsColumn } from '../src/auth/loginIdentity';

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
export async function retireSeedRow(db: Db, id: number, nowIso: string = new Date().toISOString()): Promise<boolean> {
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
      ['SYSTEM:retire-legacy-admin-seed', ADMIN_SEED_RETIRED, { localUserId: id, level: Number(row.level) || 0, chips: Number(row.chips) || 0 }],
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
export async function retireLegacyAdminSeed(db: Db, opts: { apply: boolean; maxRows?: number; nowIso?: string }): Promise<RetireOutcome> {
  const rows = await findLegacyAdminSeedRows(db);
  const out: RetireOutcome = { apply: opts.apply, matched: rows.length, retired: [], refused: null, rows };
  if (!opts.apply) return out;
  const max = opts.maxRows ?? DEFAULT_MAX_ROWS;
  if (rows.length > max) { out.refused = `matched ${rows.length} rows, more than --max=${max}: read the dry run first`; return out; }
  await ensureAuditTable(db);
  for (const r of rows) {
    if (await retireSeedRow(db, r.id, opts.nowIso)) out.retired.push(r.id);
  }
  return out;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const maxArg = args.find((a) => a.startsWith('--max='));
  const maxRows = maxArg ? Math.max(0, Math.floor(Number(maxArg.slice(6)) || 0)) : DEFAULT_MAX_ROWS;
  const url = process.env.DATABASE_URL;
  if (!url) { console.error(JSON.stringify({ event: 'retire_seed_refused', reason: 'DATABASE_URL unset' })); return 1; }
  const pool = new Pool({ connectionString: url, max: 2, application_name: 'poker-server:retire-legacy-admin-seed', statement_timeout: 8000 });
  try {
    const out = await retireLegacyAdminSeed(pool, { apply, maxRows });
    for (const r of out.rows) console.log(JSON.stringify({ event: apply ? 'seed_row' : 'would_retire', localUserId: r.id, level: r.level, chips: r.chips, banned: r.banned }));
    console.log(JSON.stringify({ event: 'retire_seed_done', apply, matched: out.matched, retired: out.retired, refused: out.refused }));
    return out.refused ? 1 : 0;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(JSON.stringify({ event: 'retire_seed_failed', error: String(e?.message || e).slice(0, 200) }));
    process.exit(1);
  });
}
