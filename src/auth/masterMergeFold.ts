/**
 * 2026-11-14 - duplicate accounts build, lane online-fold (findings L3-6 / L5-4;
 * workspace CONTRACT 3.8): .online follows MASTER merges.
 *
 * WHY. An admin merge on the master (americanpub.poker) archives one account
 * (the loser) into another (the keeper). This server keeps its own users row per
 * master account (stats.masterUserId) with the play-money chips, stars, level,
 * achievements and hand history. Nobody told it about master merges, so the
 * loser's .online progress was stranded on a row bound to an archived account,
 * and the keeper got a fresh 50,000-chip row the next time he played.
 *
 * WHAT. POST /api/internal/master-merge (the master calls it after its merge
 * COMMIT, and its retry cron repeats it; utils/onlineMergeFold.js there):
 *   header  X-Merge-Fold-Key: <MASTER_MERGE_FOLD_KEY>
 *   body    { mergeId, loserMasterId, keeperMasterId, mergedAt }
 *   200 { success:true, mergeId, status:'folded'|'already_folded'|'nothing_to_fold',
 *         keeperLocalId, loserLocalId, chipsMoved, starsMoved, ... }
 *   403 { success:false, error:'forbidden' }   wrong / missing key; ALWAYS when the
 *                                              env is unset or shorter than 32 chars
 *   400 { success:false, error:'bad_request' }
 *   409 { success:false, error:'player_seated' }       either account is seated
 *                                              (a reserved seat too) or alive in a
 *                                              RUNNING tournament (the master
 *                                              retries later); a registration alone
 *                                              never makes it wait (refix)
 *   409 { success:false, error:'loser_not_archived' }  the master's own record of
 *                                              the loser (GET /users/:id/me with
 *                                              X-Auth-Server-Key) is not archived:
 *                                              the merge was undone, or never was
 *   500 { success:false, error:'fold_failed' } anything else (retryable; nothing
 *                                              is half-written: one transaction)
 *
 * THE FOLD reuses the 2026-10-10 boot merge (auth/accountMerge.ts): every live
 * row of the loser master and of the keeper master is locked, and ONE plan
 * (planAccountMerge) is applied in ONE transaction:
 *   - the keeper's row survives (a live session of the keeper stays on it);
 *   - chips / stars / scratch cards are SUMMED (the totals are asserted equal
 *     before and after: nothing minted, nothing lost), level = highest with its
 *     xp, achievements + variants unioned, every lifetime achievement the merged
 *     state satisfies pre-marked (never paid twice), hand counters summed;
 *   - every child row is re-pointed (REPOINT_SPECS; a collision is archived to
 *     merged_rows_archive, never dropped); the hand history past 100 archived;
 *   - the loser row becomes a TOMBSTONE (balances 0, banned, renamed,
 *     masterUserId removed, mergedInto = the keeper row, token_version + 1), so
 *     a late credit to it is moved by the redirect_merged_account_credit trigger;
 *   - is_admin is NEVER carried from the loser (local admin is grant-only from the
 *     keeper's own sign-in claim);
 *   - account_merges keeps the full before / after (the reversal record).
 * When the keeper master has NO local row, the loser's row is RE-KEYED to the
 * keeper (stats.masterUserId), token_version + 1 and is_admin cleared: no fresh
 * 50,000-chip row is ever created for him.
 * A keeper that was itself merged away later (a chain L -> K -> J) is followed to
 * the end of the chain through a recorded fold / nothing_to_fold of K, only while
 * the master still reports K archived (refix: a folded K can be restored too).
 *
 * IDEMPOTENT per mergeId: master_merge_folds(merge_id PRIMARY KEY, ...). A repeat
 * of a fold answers the stored result with status 'already_folded'. A
 * nothing_to_fold moved nothing, so it is evaluated again on a repeat.
 * Every fold is serialized (one advisory transaction lock) and runs under the
 * per-master sign-in lock (withMasterLock) of every master it touches, so a
 * sign-in can never create a row in the middle of it.
 *
 * NO UNFOLD. The master refuses to undo a LOGGED merge whose fold is done (409
 * merge_online_folded), marks a fold that is not done 'cancelled' and never
 * retries it. The archived check here is the backstop for a race between an
 * undo and a running fold. But a folded loser CAN come back on the master
 * without asking this server (refix 2026-11-14, review P1): Undo of a merge from
 * before the build (no merge log), the Users-page Unarchive, or an Undo after a
 * fold whose master call timed out. So a 'folded' record is followed - by a
 * sign-in (accountMerge.followFoldedMaster) and by a later fold's chain here -
 * only while the master still reports that loser archived. A restored loser gets
 * a row of his own; his old progress stays with the keeper (split by hand).
 * The answer is sent right after COMMIT; the session end / re-read / wallet push
 * run detached (afterFold), so they never push it past the master's 8 s timeout.
 */

import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { parseStatsColumn } from './loginIdentity';
import {
  planAccountMerge, pickSurvivor, masterRowSql, withMasterLock, unhandledUserForeignKeys,
  existingColumns, repointChildRows, countChildRows, writeMergePlan, archiveHandHistoryBeyondLimit,
  MASTER_MERGE_FOLDS_TABLE, type LocalUserRow, type MergePlan,
} from './accountMerge';

export const MASTER_MERGE_FOLD_ROUTE = '/api/internal/master-merge';
export const MASTER_MERGE_FOLD_KEY_HEADER = 'x-merge-fold-key';
export const MASTER_MERGE_FOLD_AUDIT_ACTION = 'MASTER_MERGE_FOLD';
/** The master refuses to call with a shorter key (onlineMergeFold MIN_KEY_LENGTH); so do we. */
export const MIN_FOLD_KEY_LENGTH = 32;
/** Longest chain of later merges a fold follows to find the keeper's current account. */
export const MAX_FOLD_CHAIN = 6;
/**
 * Refix 2026-11-14 (review P3): a fold never STARTS its transaction later than
 * this after the request arrived. The master gives up at 8 s (onlineMergeFold
 * TIMEOUT_MS) and records 'failed', which allows an Undo; a fold committing
 * after that is exactly the undo-after-fold case. Too late = 500 fold_failed
 * (nothing written; the master's retry finds a warm master).
 */
export const FOLD_START_DEADLINE_MS = 5000;
const DESCRIPTIVE_IDENTITY_KEYS = ['masterUsername', 'masterDisplayName', 'masterPhone'];
const FOLD_LOCK_KEY = 'poker-server:master_merge_fold';

/** /api/health -> masterMergeFold. Counts only, never an id. */
export const masterMergeFoldStats = {
  requests: 0, forbidden: 0, badRequest: 0, folded: 0, rekeyed: 0, alreadyFolded: 0, nothingToFold: 0,
  seated: 0, notArchived: 0, failed: 0, keyUnsetRefusals: 0,
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Constant-time key check: both sides hashed (sha256) first, so the buffers
 * handed to crypto.timingSafeEqual always have equal lengths. FAILS CLOSED: an
 * unset or short expected key never matches anything.
 */
export function foldKeyMatches(given: unknown, expected: string | null | undefined): boolean {
  const exp = typeof expected === 'string' ? expected.trim() : '';
  if (exp.length < MIN_FOLD_KEY_LENGTH) return false;
  if (typeof given !== 'string' || given.length === 0) return false;
  const a = crypto.createHash('sha256').update(given, 'utf8').digest();
  const b = crypto.createHash('sha256').update(exp, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A master account id in its one canonical spelling (lower-case, hyphenated), or null. */
export function canonicalMasterId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!UUID_RE.test(s)) return null;
  const h = s.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const AUDIT_MERGE_ID_RE = /^audit:[0-9A-Za-z-]{1,64}$/;

/**
 * 2026-11-26 review fix (S1; cross-repo log rule D-9: "8-character id prefixes only") - the
 * form of a master / merge id that goes to stdout: the first 8 characters of a uuid; an
 * 'audit:<n>' merge id (a user_audit_log row number, not a person) unchanged. The full ids
 * stay in the durable MASTER_MERGE_FOLD audit row and the master_merge_folds table.
 */
export function logId(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (AUDIT_MERGE_ID_RE.test(s)) return s;
  return s.slice(0, 8);
}

/** A merge id: the master's user_merge_log uuid, or 'audit:<user_audit_log id>' (the backfill of older merges). */
export function canonicalMergeId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (AUDIT_MERGE_ID_RE.test(s)) return s;
  return canonicalMasterId(s);
}

export interface FoldRequest {
  mergeId: string;
  loserMasterId: string;
  keeperMasterId: string;
  mergedAt: string | null;
}

/** The request body, validated and canonicalized, or null (400 bad_request). */
export function parseFoldRequest(body: unknown): FoldRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const mergeId = canonicalMergeId(b.mergeId);
  const loserMasterId = canonicalMasterId(b.loserMasterId);
  const keeperMasterId = canonicalMasterId(b.keeperMasterId);
  if (!mergeId || !loserMasterId || !keeperMasterId) return null;
  if (loserMasterId === keeperMasterId) return null;
  let mergedAt: string | null = null;
  if (b.mergedAt !== undefined && b.mergedAt !== null && b.mergedAt !== '') {
    if (typeof b.mergedAt !== 'string') return null;
    const t = Date.parse(b.mergedAt);
    if (!Number.isFinite(t)) return null;
    mergedAt = new Date(t).toISOString();
  }
  return { mergeId, loserMasterId, keeperMasterId, mergedAt };
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function unionList(prev: unknown, add: Array<string | number>, cap = 50): Array<string | number> {
  const base = Array.isArray(prev) ? prev.filter((x) => typeof x === 'string' || typeof x === 'number') : [];
  const out = Array.from(new Set([...base, ...add]));
  return out.length > cap ? out.slice(out.length - cap) : out;
}

/**
 * Adjust the boot merge's plan for a fold of TWO master accounts (pure):
 *   - is_admin only from the keeper master's own rows (never from the loser);
 *   - the descriptive identity keys only from the keeper master's rows;
 *   - accountMergedFrom is a union (an earlier boot merge's record is kept) and
 *     the merge id is recorded on the survivor;
 *   - every loser tombstone names the LOSER master it came from + the merge id.
 */
export function adaptPlanForMasterFold(
  plan: MergePlan,
  ctx: { mergeId: string; loserMasterId: string; targetMasterId: string; keeperRows: LocalUserRow[]; loserRows: LocalUserRow[]; nowIso: string },
): MergePlan {
  const keeperIds = new Set(ctx.keeperRows.map((r) => Number(r.id)));
  const loserIds = new Set(ctx.loserRows.map((r) => Number(r.id)));
  const survivorRow = [...ctx.keeperRows, ...ctx.loserRows].find((r) => Number(r.id) === plan.survivorId);
  const stats = JSON.parse(plan.survivor.stats);
  const prevStats = parseStatsColumn(survivorRow?.stats);
  for (const k of DESCRIPTIVE_IDENTITY_KEYS) {
    const fromKeeper = ctx.keeperRows
      .slice()
      .sort((a, b) => (Number(a.id) === plan.survivorId ? -1 : Number(b.id) === plan.survivorId ? 1 : 0))
      .map((r) => parseStatsColumn(r.stats)[k])
      .find((v) => v != null && v !== '');
    if (fromKeeper != null) stats[k] = fromKeeper; else delete stats[k];
  }
  stats.masterUserId = ctx.targetMasterId;
  stats.accountMergedFrom = unionList(prevStats.accountMergedFrom, plan.loserIds);
  stats.masterMergeFoldIds = unionList(prevStats.masterMergeFoldIds, [ctx.mergeId]);
  stats.masterMergeFoldedAt = ctx.nowIso;
  if (!keeperIds.size) stats.rekeyedFromMasterUserId = ctx.loserMasterId;
  const tombstones = plan.tombstones.map((t) => {
    const ts = JSON.parse(t.stats);
    if (loserIds.has(Number(t.id))) ts.mergedFromMasterUserId = ctx.loserMasterId;
    ts.masterMergeId = ctx.mergeId;
    return { ...t, stats: JSON.stringify(ts) };
  });
  return {
    ...plan,
    survivor: {
      ...plan.survivor,
      is_admin: ctx.keeperRows.some((r) => !!r.is_admin),
      stats: JSON.stringify(stats),
    },
    tombstones,
  };
}

// ---------------------------------------------------------------------------
// The master's record of the loser
// ---------------------------------------------------------------------------

export interface MasterArchivedAnswer {
  /** true / false = the master said so; null = could not tell (retry later). */
  archived: boolean | null;
  reason: string;
}

/**
 * GET <master>/users/:id/me with X-Auth-Server-Key (the trusted-service caller
 * shape adds `archived: boolean`). 404 = no such account = not archived. Any
 * other non-200, a network failure, a timeout or an answer without the boolean
 * (AUTH_SERVER_BYPASS_KEY unset here, or a master build older than the field)
 * is "could not tell". Never throws.
 */
export async function fetchMasterArchived(
  masterId: string,
  opts: { baseUrl: string; bypassKey: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<MasterArchivedAnswer> {
  if (!opts.bypassKey) return { archived: null, reason: 'bypass_key_unset' };
  const doFetch = opts.fetchImpl || fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 4000);
  try {
    const base = String(opts.baseUrl || '').replace(/\/+$/, '');
    const r = await doFetch(`${base}/users/${encodeURIComponent(masterId)}/me`, {
      headers: { 'X-Auth-Server-Key': opts.bypassKey },
      signal: ac.signal,
    });
    if (r.status === 404) return { archived: false, reason: 'http_404' };
    if (!r.ok) return { archived: null, reason: `http_${r.status}` };
    const body: any = await r.json().catch(() => null);
    const user = body && typeof body === 'object' ? (body.data && typeof body.data === 'object' ? body.data : body) : null;
    if (!user || typeof user.archived !== 'boolean') return { archived: null, reason: 'no_archived_field' };
    return { archived: user.archived, reason: 'ok' };
  } catch (e: any) {
    return { archived: null, reason: e?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * 2026-11-26 (players/profiles build, ON-3; contract online C1 x C3) - a row RE-KEYED to
 * the keeper sheds the loser's website status (users.master_status, kept by the
 * auth/masterStatus.ts sweep, which may have marked it 'archived' because the loser's
 * master account is archived): master_status = NULL, master_status_at = NOW(), in the
 * fold's own transaction. A tombstone keeps whatever it had (banned + mergedInto: already
 * unlisted). The fold never READS master_status. No-op while the column does not exist.
 */
export async function clearMasterStatusOnRekey(client: Pick<PoolClient, 'query'>, rowId: number, cols?: Set<string>): Promise<void> {
  const have = cols ?? await existingColumns(client as PoolClient);
  if (!have.has('users.master_status') || !have.has('users.master_status_at')) return;
  await client.query('UPDATE users SET master_status = NULL, master_status_at = NOW() WHERE id = $1', [rowId]);
}

export async function ensureMasterMergeFoldTable(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS ${MASTER_MERGE_FOLDS_TABLE} (
    merge_id TEXT PRIMARY KEY,
    loser_master_id TEXT NOT NULL,
    keeper_master_id TEXT NOT NULL,
    target_master_id TEXT,
    status TEXT NOT NULL,
    result JSONB NOT NULL DEFAULT '{}'::jsonb,
    merged_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_master_merge_folds_loser
    ON ${MASTER_MERGE_FOLDS_TABLE} (loser_master_id, created_at DESC)`);
}

async function liveRowIds(db: Queryable, masterId: string): Promise<number[]> {
  const { rows } = await db.query(`SELECT id FROM users WHERE ${masterRowSql('$1')} ORDER BY id`, [masterId]);
  return rows.map((r: any) => Number(r.id));
}

export interface StoredFold {
  status: string;
  loserMasterId: string;
  keeperMasterId: string;
  result: Record<string, unknown>;
}

export async function storedFold(db: Queryable, mergeId: string): Promise<StoredFold | null> {
  const { rows } = await db.query(
    `SELECT status, loser_master_id, keeper_master_id, result FROM ${MASTER_MERGE_FOLDS_TABLE} WHERE merge_id = $1`,
    [mergeId],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  let result: any = r.result;
  if (typeof result === 'string') { try { result = JSON.parse(result); } catch { result = {}; } }
  return { status: String(r.status), loserMasterId: String(r.loser_master_id), keeperMasterId: String(r.keeper_master_id), result: result || {} };
}

/**
 * The master account the keeper's .online progress lives under now: the keeper
 * itself, unless it has no live row AND a later merge of the keeper was
 * recorded here (a fold or a nothing_to_fold) AND the master still reports the
 * keeper archived. Refix 2026-11-14 (review P1): a 'folded' hop is asked too -
 * the master can restore a folded account (legacy-merge Undo, Unarchive, an Undo
 * after a timed-out fold call); a restored keeper is the target himself.
 * Bounded, cycle-safe.
 * `targetRecord` = `<merge_id>:<status>` of the target's own latest record that
 * this walk read and did NOT follow (null when it read none): the fold's
 * transaction refuses when the target has no live row and its latest record is
 * a different one (a merge of the target folded meanwhile: keeper_chain_moved).
 */
export async function resolveKeeperTarget(
  db: Queryable, keeperMasterId: string, loserMasterId: string,
  askArchived: (masterId: string) => Promise<MasterArchivedAnswer>,
): Promise<{ ok: true; target: string; hops: string[]; targetRecord: string | null } | { ok: false; reason: string }> {
  let cur = keeperMasterId;
  const seen = new Set<string>([loserMasterId, keeperMasterId]);
  const hops: string[] = [];
  let targetRecord: string | null = null;
  for (let i = 0; i < MAX_FOLD_CHAIN; i++) {
    if ((await liveRowIds(db, cur)).length > 0) break;
    const { rows } = await db.query(
      `SELECT COALESCE(target_master_id, keeper_master_id) AS next, status, merge_id FROM ${MASTER_MERGE_FOLDS_TABLE}
        WHERE loser_master_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [cur],
    );
    const rec = rows[0];
    if (!rec || !rec.next) break;
    targetRecord = `${rec.merge_id}:${rec.status}`;
    const a = await askArchived(cur);
    if (a.archived === null) return { ok: false, reason: `keeper_chain_unknown:${a.reason}` };
    if (a.archived !== true) break;
    const next = String(rec.next);
    if (seen.has(next)) break;
    seen.add(next);
    hops.push(next);
    cur = next;
    targetRecord = null;
  }
  return { ok: true, target: cur, hops, targetRecord };
}

/** `<merge_id>:<status>` of the latest master-merge record whose loser is `masterId`, or null. */
async function latestRecordOf(db: Queryable, masterId: string): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT merge_id, status FROM ${MASTER_MERGE_FOLDS_TABLE}
      WHERE loser_master_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [masterId],
  );
  return rows[0] ? `${rows[0].merge_id}:${rows[0].status}` : null;
}

export interface FoldResult {
  mergeId: string;
  status: 'folded' | 'already_folded' | 'nothing_to_fold';
  keeperLocalId: number | null;
  loserLocalId: number | null;
  loserLocalIds: number[];
  /** Rows that became tombstones (their live sessions must end). */
  retiredLocalIds: number[];
  rekeyed: boolean;
  chipsMoved: number;
  starsMoved: number;
  scratchMoved: number;
  levelAfter: number | null;
  targetMasterId: string;
  /** A loser row was banned locally and the keeper's rows were not: the keeper is banned now. */
  bannedByFold: boolean;
}

export type FoldTxOutcome =
  | { kind: 'done'; result: FoldResult }
  | { kind: 'refused'; reason: string };

function snapshot(r: any): Record<string, unknown> {
  const { password_hash: _omit, ...rest } = r;
  return { ...rest, stats: parseStatsColumn(r.stats) };
}

async function upsertFoldRecord(
  client: Queryable, req: FoldRequest, target: string, status: 'folded' | 'nothing_to_fold', result: FoldResult,
): Promise<void> {
  await client.query(
    `INSERT INTO ${MASTER_MERGE_FOLDS_TABLE} (merge_id, loser_master_id, keeper_master_id, target_master_id, status, result, merged_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
     ON CONFLICT (merge_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result,
       target_master_id = EXCLUDED.target_master_id, updated_at = NOW()
       WHERE ${MASTER_MERGE_FOLDS_TABLE}.status <> 'folded'`,
    [req.mergeId, req.loserMasterId, req.keeperMasterId, target, status, JSON.stringify(result), req.mergedAt],
  );
}

/**
 * The fold itself: ONE transaction, serialized with every other fold, every
 * involved row locked. Throws on an unexpected DB error or a failed invariant
 * (rolled back; the caller answers fold_failed). A planned refusal (int4
 * overflow, an unknown foreign key to users, keeper_chain_moved) is
 * { kind:'refused' }.
 * `opts.targetRecord`: resolveKeeperTarget's `targetRecord` (what it read of the
 * target's own merge records when it chose the target).
 */
export async function runMasterMergeFoldTx(
  pool: Pick<Pool, 'connect'>, req: FoldRequest, targetMasterId: string, nowIso: string,
  opts: { targetRecord?: string | null } = {},
): Promise<FoldTxOutcome> {
  const client = await (pool as Pool).connect();
  const L = req.loserMasterId;
  const T = targetMasterId;
  const base = (over: Partial<FoldResult>): FoldResult => ({
    mergeId: req.mergeId, status: 'folded', keeperLocalId: null, loserLocalId: null, loserLocalIds: [], retiredLocalIds: [],
    rekeyed: false, chipsMoved: 0, starsMoved: 0, scratchMoved: 0, levelAfter: null, targetMasterId: T, bannedByFold: false,
    ...over,
  });
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [FOLD_LOCK_KEY]);
    const prior = await storedFold(client, req.mergeId);
    if (prior && prior.status === 'folded') {
      await client.query('ROLLBACK');
      return { kind: 'done', result: { ...base({}), ...(prior.result as Partial<FoldResult>), mergeId: req.mergeId, status: 'already_folded' } };
    }
    const lockRows = async (m: string): Promise<LocalUserRow[]> =>
      (await client.query(`SELECT * FROM users WHERE ${masterRowSql('$1')} ORDER BY id FOR UPDATE`, [m])).rows as LocalUserRow[];
    const loserRows = await lockRows(L);
    const keeperRows = T === L ? [] : await lockRows(T);

    if (loserRows.length === 0) {
      const result = base({
        status: 'nothing_to_fold',
        keeperLocalId: keeperRows.length ? Number(pickSurvivor(keeperRows).id) : null,
      });
      await upsertFoldRecord(client, req, T, 'nothing_to_fold', result);
      await client.query('COMMIT');
      return { kind: 'done', result };
    }

    // Refix 2026-11-14 (review P3): the target was chosen BEFORE this fold's locks.
    // A merge of the target recorded meanwhile (a concurrent fold K -> J turned K's
    // row into a tombstone while this fold L -> K waited for lock K) must not get
    // L's row re-keyed to K, an account merged away: L's progress would sit on a
    // row only an archived account could reach. Refused (500 fold_failed, retried);
    // the master's retry resolves the chain again (to J).
    if (keeperRows.length === 0) {
      const latest = await latestRecordOf(client, T);
      if (latest !== null && latest !== (opts.targetRecord ?? null)) {
        await client.query('ROLLBACK');
        return { kind: 'refused', reason: 'keeper_chain_moved' };
      }
    }

    const loserIds = loserRows.map((r) => Number(r.id));
    const moved = {
      chips: loserRows.reduce((s, r) => s + num(r.chips), 0),
      stars: loserRows.reduce((s, r) => s + num(r.stars), 0),
      scratch: loserRows.reduce((s, r) => s + num(r.scratch_cards_available), 0),
    };
    const primaryLoser = Number(pickSurvivor(loserRows).id);

    // ---- The keeper has no row: RE-KEY the loser's row to him (no fresh row). ----
    if (keeperRows.length === 0 && loserRows.length === 1) {
      const row = loserRows[0];
      const stats = parseStatsColumn(row.stats);
      for (const k of DESCRIPTIVE_IDENTITY_KEYS) delete stats[k];
      stats.masterUserId = T;
      stats.rekeyedFromMasterUserId = L;
      stats.masterMergeFoldIds = unionList(stats.masterMergeFoldIds, [req.mergeId]);
      stats.masterMergeFoldedAt = nowIso;
      await client.query(
        `UPDATE users SET stats = $2, token_version = COALESCE(token_version, 0) + 1, is_admin = FALSE WHERE id = $1`,
        [row.id, JSON.stringify(stats)],
      );
      // 2026-11-26 (ON-3, contract online C1 x C3): the row now belongs to the KEEPER, whose
      // website account is live - the status sweep may already have hidden it as the archived
      // loser's ('archived'). Cleared in the same transaction. Only when the column exists.
      await clearMasterStatusOnRekey(client, Number(row.id));
      const t = (await liveRowIds(client, T)).filter((id) => id === Number(row.id));
      const l = await liveRowIds(client, L);
      if (t.length !== 1 || l.length !== 0) throw new Error(`rekey invariant failed: target ${t.length} loser ${l.length}`);
      await client.query(
        `INSERT INTO account_merges (master_user_id, survivor_id, loser_ids, before, after, repointed, archived_rows)
         VALUES ($1, $2, '{}'::int[], $3::jsonb, $4::jsonb, '{}'::jsonb, 0)`,
        [T, row.id, JSON.stringify([snapshot(row)]), JSON.stringify({ stats, rekeyedFromMasterUserId: L, masterMergeId: req.mergeId })],
      );
      const result = base({
        keeperLocalId: Number(row.id), loserLocalId: Number(row.id), loserLocalIds: [Number(row.id)], rekeyed: true,
        chipsMoved: moved.chips, starsMoved: moved.stars, scratchMoved: moved.scratch, levelAfter: num(row.level),
      });
      await upsertFoldRecord(client, req, T, 'folded', result);
      await client.query('COMMIT');
      return { kind: 'done', result };
    }

    // ---- Sum into the keeper's row (or, with no keeper row, into one loser row re-keyed). ----
    const unhandled = await unhandledUserForeignKeys(client);
    if (unhandled.length) {
      await client.query('ROLLBACK');
      return { kind: 'refused', reason: `unhandled_foreign_keys:${unhandled.join(',')}` };
    }
    const cols = await existingColumns(client);
    const survivorRow = keeperRows.length ? pickSurvivor(keeperRows) : pickSurvivor(loserRows);
    const allRows = [...keeperRows, ...loserRows];
    const liveIds = allRows.map((r) => Number(r.id));
    const raw = planAccountMerge(T, allRows, nowIso, { survivorId: Number(survivorRow.id) });
    if (raw.refuse) {
      await client.query('ROLLBACK');
      return { kind: 'refused', reason: 'int4_overflow' };
    }
    const plan = adaptPlanForMasterFold(raw, { mergeId: req.mergeId, loserMasterId: L, targetMasterId: T, keeperRows, loserRows, nowIso });
    const bannedByFold = plan.survivor.banned && (keeperRows.length > 0 && !keeperRows.some((r) => !!r.banned));

    const childBefore = await countChildRows(client, cols, liveIds);
    const walletSum = async (): Promise<number> => {
      if (!cols.has('prediction_wallets.balance')) return 0;
      const { rows: w } = await client.query(`SELECT COALESCE(sum(balance),0)::bigint AS b FROM prediction_wallets WHERE user_id = ANY($1::int[])`, [liveIds]);
      return num(w[0]?.b);
    };
    const walletBefore = await walletSum();
    const before = allRows.map((r) => snapshot(r));

    // Chip rules: the survivor is credited with ADDITIVE SQL (chips = chips + the
    // retired rows' balances), every row locked FOR UPDATE above; the totals
    // are asserted below.
    const retiredRows = allRows.filter((r) => Number(r.id) !== plan.survivorId);
    await writeMergePlan(client, plan, {
      additive: {
        chips: retiredRows.reduce((s, r) => s + num(r.chips), 0),
        stars: retiredRows.reduce((s, r) => s + num(r.stars), 0),
        scratch: retiredRows.reduce((s, r) => s + num(r.scratch_cards_available), 0),
      },
    });
    const repointed: Record<string, number> = {};
    let archived = 0;
    for (const loser of plan.loserIds) {
      const r = await repointChildRows(client, cols, T, plan.survivorId, loser);
      archived += r.archived;
      for (const [k, v] of Object.entries(r.moved)) repointed[k] = (repointed[k] || 0) + v;
    }
    archived += await archiveHandHistoryBeyondLimit(client, cols, T, plan.survivorId);
    // 2026-11-26 (ON-3): no keeper row = one loser row is RE-KEYED to the keeper (see above).
    if (keeperRows.length === 0) await clearMasterStatusOnRekey(client, plan.survivorId, cols);

    // Invariants - abort (roll back) on any mismatch.
    const { rows: after } = await client.query(
      `SELECT COALESCE(sum(chips),0)::bigint AS chips, COALESCE(sum(stars),0)::bigint AS stars,
              COALESCE(sum(scratch_cards_available),0)::bigint AS scratch
         FROM users WHERE id = ANY($1::int[])`, [liveIds],
    );
    const a = after[0];
    if (num(a.chips) !== plan.totals.chips || num(a.stars) !== plan.totals.stars || num(a.scratch) !== plan.totals.scratch) {
      throw new Error(`balance invariant failed: before ${JSON.stringify(plan.totals)} after ${JSON.stringify(a)}`);
    }
    if ((await walletSum()) !== walletBefore) throw new Error('prediction wallet invariant failed');
    const childAfter = await countChildRows(client, cols, liveIds);
    if (childAfter + archived !== childBefore) throw new Error(`child-row invariant failed: before ${childBefore} after ${childAfter} archived ${archived}`);
    const liveT = (await liveRowIds(client, T)).filter((id) => liveIds.includes(id));
    const liveL = (await liveRowIds(client, L)).filter((id) => liveIds.includes(id));
    if (liveT.length !== 1 || liveT[0] !== plan.survivorId || liveL.length !== 0) {
      throw new Error(`resolver invariant failed: target ${liveT.length} loser ${liveL.length}`);
    }

    await client.query(
      `INSERT INTO account_merges (master_user_id, survivor_id, loser_ids, before, after, repointed, archived_rows)
       VALUES ($1, $2, $3::int[], $4::jsonb, $5::jsonb, $6::jsonb, $7)`,
      [T, plan.survivorId, plan.loserIds, JSON.stringify(before),
        JSON.stringify({ ...plan.survivor, achievements: JSON.parse(plan.survivor.achievements), stats: JSON.parse(plan.survivor.stats), masterMergeId: req.mergeId, loserMasterId: L }),
        JSON.stringify(repointed), archived],
    );
    const result = base({
      keeperLocalId: plan.survivorId,
      loserLocalId: keeperRows.length ? primaryLoser : plan.survivorId,
      loserLocalIds: loserIds,
      retiredLocalIds: plan.loserIds.slice(),
      rekeyed: keeperRows.length === 0,
      chipsMoved: moved.chips, starsMoved: moved.stars, scratchMoved: moved.scratch,
      levelAfter: plan.survivor.level,
      bannedByFold,
    });
    await upsertFoldRecord(client, req, T, 'folded', result);
    await client.query('COMMIT');
    return { kind: 'done', result };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------

export interface MasterMergeFoldDeps {
  pool: Pick<Pool, 'query' | 'connect'>;
  /** MASTER_MERGE_FOLD_KEY (read per request: a Railway variable change restarts anyway). */
  foldKey: () => string | undefined;
  askArchived: (masterId: string) => Promise<MasterArchivedAnswer>;
  /**
   * Why a fold must wait (the master retries): 'seated' / 'reserved_seat' /
   * 'tournament', or null when none of these local rows / master ids is in play.
   */
  busyReason: (localIds: number[], masterIds: string[]) => string | null;
  audit: (actor: string, action: string, details: Record<string, unknown>) => void;
  chipAlertThreshold: number;
  /** Sign-ins wait for the boot account ops; a fold must not run before them either. */
  gateOpen?: () => boolean;
  /** After COMMIT: end sessions on retired rows, re-read live progress. Runs detached: the answer never waits for it. */
  afterFold?: (r: FoldResult, req: FoldRequest) => Promise<void> | void;
  now?: () => Date;
  /** Milliseconds clock for FOLD_START_DEADLINE_MS (defaults to Date.now). */
  clock?: () => number;
  log?: (line: string) => void;
  /** Per-master sign-in lock (defaults to accountMerge.withMasterLock). */
  lock?: <T>(masterId: string, fn: () => Promise<T>) => Promise<T>;
}

export interface FoldHttpAnswer { status: number; body: Record<string, unknown> }

function answer(status: number, body: Record<string, unknown>): FoldHttpAnswer {
  return { status, body };
}

async function withMasterLocks<T>(lock: NonNullable<MasterMergeFoldDeps['lock']>, ids: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = Array.from(new Set(ids)).sort();
  const run = (i: number): Promise<T> => (i >= sorted.length ? fn() : lock(sorted[i], () => run(i + 1)));
  return run(0);
}

function okBody(r: FoldResult): Record<string, unknown> {
  return {
    success: true, mergeId: r.mergeId, status: r.status,
    keeperLocalId: r.keeperLocalId, loserLocalId: r.loserLocalId, loserLocalIds: r.loserLocalIds,
    chipsMoved: r.chipsMoved, starsMoved: r.starsMoved, scratchMoved: r.scratchMoved,
    rekeyed: r.rekeyed, targetMasterId: r.targetMasterId,
  };
}

/** The whole request -> answer flow (framework-free, so tests drive it directly). Never throws. */
export async function handleMasterMergeFold(
  deps: MasterMergeFoldDeps, headers: Record<string, unknown>, body: unknown,
): Promise<FoldHttpAnswer> {
  const log = deps.log || ((l: string) => console.warn(l));
  const ev = (event: string, extra: Record<string, unknown> = {}) => log(`[master-merge-fold] ${JSON.stringify({ event, ...extra })}`);
  const clock = deps.clock || Date.now;
  const startedAt = clock();
  masterMergeFoldStats.requests++;
  const expected = String(deps.foldKey() || '').trim();
  if (expected.length < MIN_FOLD_KEY_LENGTH) {
    masterMergeFoldStats.forbidden++;
    masterMergeFoldStats.keyUnsetRefusals++;
    ev('fold_refused_key_unset');
    return answer(403, { success: false, error: 'forbidden' });
  }
  if (!foldKeyMatches(headers[MASTER_MERGE_FOLD_KEY_HEADER], expected)) {
    masterMergeFoldStats.forbidden++;
    ev('fold_refused_bad_key');
    return answer(403, { success: false, error: 'forbidden' });
  }
  const req = parseFoldRequest(body);
  if (!req) {
    masterMergeFoldStats.badRequest++;
    ev('fold_bad_request');
    return answer(400, { success: false, error: 'bad_request' });
  }
  // Logged ids are 8-character prefixes (D-9); the audit row below keeps the full ids.
  const ids = { mergeId: logId(req.mergeId), loserMasterId: logId(req.loserMasterId), keeperMasterId: logId(req.keeperMasterId) };
  const fullIds = { mergeId: req.mergeId, loserMasterId: req.loserMasterId, keeperMasterId: req.keeperMasterId };
  try {
    if (deps.gateOpen && !deps.gateOpen()) {
      masterMergeFoldStats.failed++;
      ev('fold_failed', { ...ids, reason: 'identity_gate_closed' });
      return answer(500, { success: false, error: 'fold_failed' });
    }
    const prior = await storedFold(deps.pool, req.mergeId);
    if (prior && (prior.loserMasterId !== req.loserMasterId || prior.keeperMasterId !== req.keeperMasterId)) {
      masterMergeFoldStats.badRequest++;
      ev('fold_bad_request', { ...ids, reason: 'merge_id_reused' });
      return answer(400, { success: false, error: 'bad_request' });
    }
    if (prior && prior.status === 'folded') {
      masterMergeFoldStats.alreadyFolded++;
      ev('fold_repeat', ids);
      return answer(200, { ...okBody({ ...(prior.result as unknown as FoldResult), mergeId: req.mergeId, status: 'already_folded' }) });
    }
    const arch = await deps.askArchived(req.loserMasterId);
    if (arch.archived === false) {
      masterMergeFoldStats.notArchived++;
      ev('fold_refused_loser_not_archived', { ...ids, reason: arch.reason });
      return answer(409, { success: false, error: 'loser_not_archived' });
    }
    if (arch.archived !== true) {
      masterMergeFoldStats.failed++;
      ev('fold_failed', { ...ids, reason: `archived_unknown:${arch.reason}` });
      return answer(500, { success: false, error: 'fold_failed' });
    }
    const tgt = await resolveKeeperTarget(deps.pool, req.keeperMasterId, req.loserMasterId, deps.askArchived);
    if (!tgt.ok) {
      masterMergeFoldStats.failed++;
      ev('fold_failed', { ...ids, reason: tgt.reason });
      return answer(500, { success: false, error: 'fold_failed' });
    }
    const target = tgt.target;
    const lock = deps.lock || withMasterLock;
    const tx: FoldTxOutcome | { kind: 'busy'; reason: string } | { kind: 'late'; ms: number } = await withMasterLocks(
      lock, [req.loserMasterId, req.keeperMasterId, target],
      async (): Promise<FoldTxOutcome | { kind: 'busy'; reason: string } | { kind: 'late'; ms: number }> => {
        const localIds = [...(await liveRowIds(deps.pool, req.loserMasterId)), ...(await liveRowIds(deps.pool, target))];
        const busy = deps.busyReason(localIds, [req.loserMasterId, req.keeperMasterId, target]);
        if (busy) return { kind: 'busy', reason: busy };
        const elapsed = clock() - startedAt;
        if (elapsed > FOLD_START_DEADLINE_MS) return { kind: 'late', ms: elapsed };
        return runMasterMergeFoldTx(deps.pool, req, target, (deps.now ? deps.now() : new Date()).toISOString(), { targetRecord: tgt.targetRecord });
      },
    );
    if (tx.kind === 'busy') {
      masterMergeFoldStats.seated++;
      ev('fold_waits_player_seated', { ...ids, reason: tx.reason });
      return answer(409, { success: false, error: 'player_seated' });
    }
    if (tx.kind === 'late') {
      masterMergeFoldStats.failed++;
      ev('fold_failed', { ...ids, reason: 'start_deadline', elapsedMs: tx.ms });
      return answer(500, { success: false, error: 'fold_failed' });
    }
    if (tx.kind === 'refused') {
      masterMergeFoldStats.failed++;
      ev('fold_failed', { ...ids, reason: tx.reason });
      return answer(500, { success: false, error: 'fold_failed' });
    }
    const r = tx.result;
    if (r.status === 'already_folded') {
      masterMergeFoldStats.alreadyFolded++;
      ev('fold_repeat', ids);
      return answer(200, okBody(r));
    }
    if (r.status === 'nothing_to_fold') {
      masterMergeFoldStats.nothingToFold++;
      ev('fold_nothing_to_fold', { ...ids, targetMasterId: logId(target), keeperLocalId: r.keeperLocalId });
      return answer(200, okBody(r));
    }
    masterMergeFoldStats.folded++;
    if (r.rekeyed) masterMergeFoldStats.rekeyed++;
    const details = {
      ...fullIds, targetMasterId: target, chainHops: tgt.hops, mergedAt: req.mergedAt,
      keeperLocalId: r.keeperLocalId, loserLocalIds: r.loserLocalIds, retiredLocalIds: r.retiredLocalIds, rekeyed: r.rekeyed,
      chipsMoved: r.chipsMoved, starsMoved: r.starsMoved, scratchMoved: r.scratchMoved, levelAfter: r.levelAfter,
      bannedByFold: r.bannedByFold,
    };
    try { deps.audit('SYSTEM', MASTER_MERGE_FOLD_AUDIT_ACTION, details); } catch { /* audit never blocks */ }
    if (r.chipsMoved >= deps.chipAlertThreshold) {
      console.warn(`[AntiCheat] LARGE CHIP GRANT ALERT: master merge fold moved ${r.chipsMoved} chips from master ${logId(req.loserMasterId)} to local userId=${r.keeperLocalId}`);
      try { deps.audit('SYSTEM', 'ECON_LARGE_CREDIT', { userId: r.keeperLocalId, action: MASTER_MERGE_FOLD_AUDIT_ACTION, chips: r.chipsMoved, stars: r.starsMoved, mergeId: req.mergeId }); } catch { /* never blocks */ }
    }
    if (r.bannedByFold) ev('fold_carried_local_ban', { ...ids, keeperLocalId: r.keeperLocalId });
    ev('fold_done', { ...ids, targetMasterId: logId(target), keeperLocalId: r.keeperLocalId, rekeyed: r.rekeyed, chipsMoved: r.chipsMoved });
    // Refix 2026-11-14 (review P3): the post-COMMIT work runs DETACHED. Awaited, the
    // re-reads could push the answer past the master's 8 s timeout after the fold had
    // committed: the master then recorded 'failed', which allows an Undo.
    if (deps.afterFold) {
      const after = deps.afterFold;
      void Promise.resolve()
        .then(() => after(r, req))
        .catch((e: any) => ev('fold_after_failed', { ...ids, error: String(e?.message || e).slice(0, 120) }));
    }
    return answer(200, okBody(r));
  } catch (e: any) {
    masterMergeFoldStats.failed++;
    ev('fold_failed', { ...ids, reason: 'error', error: String(e?.message || e).slice(0, 160) });
    return answer(500, { success: false, error: 'fold_failed' });
  }
}

/** Express handler for MASTER_MERGE_FOLD_ROUTE. */
export function createMasterMergeFoldHandler(deps: MasterMergeFoldDeps) {
  return async (req: { headers: Record<string, unknown>; body?: unknown }, res: { status: (n: number) => { json: (b: unknown) => unknown } }): Promise<void> => {
    const out = await handleMasterMergeFold(deps, req.headers || {}, req.body);
    res.status(out.status).json(out.body);
  };
}
