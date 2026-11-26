/**
 * 2026-11-14 - duplicate accounts build, lane online-fold (L3-6 / L5-4;
 * workspace CONTRACT 3.8 and section 4 step 8).
 *
 * FILE ONLY. NEVER RUN BY THE BUILD LANES. It moves play-money balances: it
 * runs only after poker-server is deployed with POST /api/internal/master-merge,
 * MASTER_MERGE_FOLD_KEY is set on both sides, and the owner said yes.
 *
 * WHAT. Every master merge made before this build left the merged-away
 * account's .online chips, stars and level stranded on a row bound to an
 * archived master account. The master's read-only export
 * (poker-api src/scripts/export-past-merges.js, a one-off Cloud Run job) prints
 * one JSON line per past merge, oldest first:
 *   {"mergeId":"<uuid>"|"audit:<id>","loserMasterId":"...","keeperMasterId":"...","mergedAt":"ISO"}
 * Paste those lines between the markers of PAST_MERGES_JSONL below (or pass the
 * file path as the first argument). This script then asks the fold endpoint to
 * fold each merge, OLDEST FIRST (a chain L -> K -> J must fold L -> K before
 * K -> J), one at a time. The endpoint is idempotent per mergeId, so a rerun
 * after a partial run is safe: done merges answer already_folded.
 *
 * HOW (dry run by default; only --apply calls the endpoint):
 *   POKER_SERVER_URL=https://poker-server-production-60c0.up.railway.app \
 *   MASTER_MERGE_FOLD_KEY=<the secret> \
 *   npx ts-node scripts/backfill-master-merges.ts [export.jsonl] [--apply]
 * Outcomes per merge go to stdout as JSON lines (ids and counts only). A merge
 * answered 409 player_seated is listed under "retry" at the end: run again
 * later. Never on a Sunday from 8 AM until the qualifier results, and never
 * while a stream or qualifier is on air.
 */
import fs from 'fs';
import { parseFoldRequest, MASTER_MERGE_FOLD_ROUTE, type FoldRequest } from '../src/auth/masterMergeFold';

/** Paste the export's JSON lines between the two marker lines (or pass a file path). */
export const PAST_MERGES_JSONL = `
# --- paste export-past-merges.js output below this line ---
# --- end of pasted output ---
`;

export interface PastMerge extends FoldRequest { mergedAt: string }

export interface BackfillPlan {
  ordered: PastMerge[];
  rejected: Array<{ line: number; reason: 'not_json' | 'invalid' | 'no_merged_at' | 'duplicate_merge_id' }>;
}

/** Pure: validate, de-duplicate and order the export's lines (oldest merge first, then by merge id). */
export function planBackfill(input: string): BackfillPlan {
  const out: BackfillPlan = { ordered: [], rejected: [] };
  const seen = new Set<string>();
  const lines = String(input || '').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    let obj: unknown;
    try { obj = JSON.parse(line); } catch { out.rejected.push({ line: i + 1, reason: 'not_json' }); return; }
    const req = parseFoldRequest(obj);
    if (!req) { out.rejected.push({ line: i + 1, reason: 'invalid' }); return; }
    if (!req.mergedAt) { out.rejected.push({ line: i + 1, reason: 'no_merged_at' }); return; }
    if (seen.has(req.mergeId)) { out.rejected.push({ line: i + 1, reason: 'duplicate_merge_id' }); return; }
    seen.add(req.mergeId);
    out.ordered.push({ ...req, mergedAt: req.mergedAt });
  });
  out.ordered.sort((a, b) => (a.mergedAt < b.mergedAt ? -1 : a.mergedAt > b.mergedAt ? 1 : a.mergeId < b.mergeId ? -1 : a.mergeId > b.mergeId ? 1 : 0));
  return out;
}

async function postFold(base: string, key: string, m: PastMerge): Promise<{ http: number; body: any }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  try {
    const r = await fetch(`${base.replace(/\/+$/, '')}${MASTER_MERGE_FOLD_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Merge-Fold-Key': key },
      body: JSON.stringify(m),
      signal: ac.signal,
    });
    let body: any = null;
    try { body = await r.json(); } catch { body = null; }
    return { http: r.status, body };
  } catch (e: any) {
    return { http: 0, body: { error: e?.name === 'AbortError' ? 'timeout' : 'unreachable' } };
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const file = args.find((a) => !a.startsWith('--'));
  const plan = planBackfill(file ? fs.readFileSync(file, 'utf8') : PAST_MERGES_JSONL);
  console.log(JSON.stringify({ event: 'backfill_plan', merges: plan.ordered.length, rejected: plan.rejected, apply }));
  if (!apply) {
    for (const m of plan.ordered) console.log(JSON.stringify({ event: 'would_fold', ...m }));
    return 0;
  }
  const base = String(process.env.POKER_SERVER_URL || 'https://poker-server-production-60c0.up.railway.app');
  const key = String(process.env.MASTER_MERGE_FOLD_KEY || '');
  if (key.trim().length < 32) {
    console.error(JSON.stringify({ event: 'backfill_refused', reason: 'MASTER_MERGE_FOLD_KEY unset or shorter than 32 characters' }));
    return 1;
  }
  const retry: string[] = [];
  const failed: string[] = [];
  for (const m of plan.ordered) {
    const r = await postFold(base, key, m);
    const status = r.body && typeof r.body.status === 'string' ? r.body.status : null;
    const error = r.body && typeof r.body.error === 'string' ? r.body.error : null;
    console.log(JSON.stringify({
      event: 'fold', mergeId: m.mergeId, http: r.http, status, error,
      keeperLocalId: r.body?.keeperLocalId ?? null, chipsMoved: r.body?.chipsMoved ?? null, starsMoved: r.body?.starsMoved ?? null,
    }));
    if (r.http === 409 && error === 'player_seated') retry.push(m.mergeId);
    else if (r.http !== 200) failed.push(m.mergeId);
    if (r.http === 403) break; // wrong key: every call would fail the same way
  }
  console.log(JSON.stringify({ event: 'backfill_done', merges: plan.ordered.length, retry, failed }));
  return failed.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(JSON.stringify({ event: 'backfill_failed', error: String(e?.message || e).slice(0, 200) }));
    process.exit(1);
  });
}
