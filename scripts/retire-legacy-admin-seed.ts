/**
 * 2026-11-26 (players/profiles build, ON-2; owner DEC-21 (a): "retire the old
 * admin seed row (admin off, banned, NEVER deleted)"; contract auth C7.1).
 *
 * FILE ONLY. NEVER RUN BY THE BUILD LANES. The logic lives in
 * src/auth/legacyAdminSeed.ts (what it changes: is_admin = FALSE, banned = TRUE,
 * token_version + 1, stats.adminSeedRetiredAt, durable ADMIN_SEED_RETIRED; never
 * deletes a row, never moves a chip).
 *
 * HOW TO RUN IT ON PRODUCTION (review fix 2026-11-26, S1): NOT this script.
 * `railway run` runs a command on the dev box with the service's PRIVATE
 * DATABASE_URL, and the Railway Postgres is not reachable from the dev box (its
 * public TCP proxy was removed after the 2026-10-21 incident). Use the boot-time
 * op instead, after poker-server ships ON-2 and the owner said yes:
 *   1. Railway variable RETIRE_LEGACY_ADMIN_SEED=dry-run, restart inside the
 *      allowed window; ~90 s after boot read the `[retire-seed]` lines (local id,
 *      level, chips; expected exactly 1 row) or /api/health onlineAdmin.seedRetire.
 *   2. RETIRE_LEGACY_ADMIN_SEED=apply (refused when more rows match than
 *      RETIRE_LEGACY_ADMIN_SEED_MAX, default 1), restart, read the lines again.
 *   3. Unset RETIRE_LEGACY_ADMIN_SEED (a later run would find 0 rows anyway).
 *
 * This CLI stays for a database that IS reachable from where it runs (a local
 * copy, or a temporary proxy the owner adds and removes again):
 *   DATABASE_URL=<reachable url> npx ts-node scripts/retire-legacy-admin-seed.ts [--apply] [--max=<n>]
 * Dry run by default; `--apply` is REFUSED when more rows match than `--max=<n>`
 * (default 1, the measured count). Output: JSON lines, ids and counts.
 */
import { Pool } from 'pg';
import {
  ADMIN_SEED_RETIRED, DEFAULT_MAX_ROWS, findLegacyAdminSeedRows, retireSeedRow, retireLegacyAdminSeed,
  type SeedRow, type RetireOutcome,
} from '../src/auth/legacyAdminSeed';

export { ADMIN_SEED_RETIRED, DEFAULT_MAX_ROWS, findLegacyAdminSeedRows, retireSeedRow, retireLegacyAdminSeed };
export type { SeedRow, RetireOutcome };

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
