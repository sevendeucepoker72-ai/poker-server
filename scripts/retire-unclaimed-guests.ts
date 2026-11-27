/**
 * 2026-11-26 (players/profiles build, ON-12; owner DEC-22 (a): "keep guest carry-over open until
 * 2027-03-31, then retire the 202 guest rows (never delete) - a dated, dry-run-first script, not
 * an automatic job"; contract online C12).
 *
 * FILE ONLY. NEVER RUN BY THE BUILD LANES. The logic lives in src/auth/guestRetire.ts (what it
 * changes, per still-claimable unclaimed guest row: stats.guestRetiredAt + token_version + 1, one
 * durable GUEST_ROWS_RETIRED audit row with the counts; never deletes a row, never moves a chip).
 * `--apply` is REFUSED before 2027-04-01T06:00:00Z (GUEST_CARRY_OVER_CLOSES_AT_ISO, the end of
 * 2027-03-31 in Denver) and when more rows match than `--max=<n>` (default 250; ~202 measured).
 *
 * HOW TO RUN IT ON PRODUCTION: NOT this script - the Railway Postgres is not reachable from the
 * dev box. Use the boot-time op, on/after 2027-04-01 and only with the owner's OK:
 *   1. Railway variable RETIRE_UNCLAIMED_GUESTS=dry-run, restart inside the allowed window; ~90 s
 *      after boot read the `[retire-guests]` line (counts + sample local ids) or /api/health
 *      guestClaims.retire.
 *   2. RETIRE_UNCLAIMED_GUESTS=apply (optional RETIRE_UNCLAIMED_GUESTS_MAX), restart, read again.
 *   3. Unset RETIRE_UNCLAIMED_GUESTS (a later run finds 0 rows: retired rows are not claimable).
 *
 * This CLI stays for a database that IS reachable from where it runs:
 *   DATABASE_URL=<reachable url> npx ts-node scripts/retire-unclaimed-guests.ts [--apply] [--max=<n>]
 * Dry run by default. Output: JSON lines, counts and local ids only.
 */
import { Pool } from 'pg';
import { DEFAULT_MAX_GUEST_ROWS, retireUnclaimedGuests } from '../src/auth/guestRetire';
import { GUEST_CARRY_OVER_CLOSES_AT_ISO } from '../src/auth/guestClaim';

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const maxArg = args.find((a) => a.startsWith('--max='));
  const maxRows = maxArg ? Math.max(0, Math.floor(Number(maxArg.slice(6)) || 0)) : DEFAULT_MAX_GUEST_ROWS;
  const url = process.env.DATABASE_URL;
  if (!url) { console.error(JSON.stringify({ event: 'retire_guests_refused', reason: 'DATABASE_URL unset' })); return 1; }
  const pool = new Pool({ connectionString: url, max: 2, application_name: 'poker-server:retire-unclaimed-guests', statement_timeout: 8000 });
  try {
    const out = await retireUnclaimedGuests(pool, { apply, maxRows, actor: 'SYSTEM:retire-unclaimed-guests(cli)' });
    for (const r of out.rows) console.log(JSON.stringify({ event: apply ? 'guest_row' : 'would_retire', localUserId: r.id, level: r.level, chips: r.chips }));
    console.log(JSON.stringify({ event: 'retire_guests_done', apply, closesAt: GUEST_CARRY_OVER_CLOSES_AT_ISO, matched: out.matched, retired: out.retired.length, refused: out.refused }));
    return out.refused ? 1 : 0;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(JSON.stringify({ event: 'retire_guests_failed', error: String(e?.message || e).slice(0, 200) }));
    process.exit(1);
  });
}
