/**
 * 2026-12-11 - PLAYER DISCIPLINE STEP 9 (.online local-ban clean-up; P9-SPEC.md section 5.2).
 *
 * WHY. The .online admin dashboard's emergency tools (banUser, adminIPBan) write a LOCAL ban
 * (users.banned on the Railway database). Nothing told the main record (the master API), so a
 * site admin looking at the player in the admin app never saw it.
 *
 * WHAT. A durable OUTBOX. The local ban is ALWAYS written first and never waits for, or depends
 * on, the master. The handler then INSERTs one `local_ban_mirrors` row; a background drain POSTs
 * it to the master's `POST /discipline/online-local-ban/internal` (X-Internal-Token) and records
 * the answer. A master outage never blocks a ban, and a failed send is retried, never lost:
 *  - one account's rows go strictly in order (a ban always reaches the master before its unban);
 *  - every row is LEASED before it is sent (a second instance skips it);
 *  - there is no give-up: the row is the record, the local ban is the enforcement;
 *  - rows are never deleted.
 * On the master the mirror is a NOTE on the main record (owner default 2026-12-14: record-only;
 * it blocks nothing there). The .online local ban still blocks the .online account.
 *
 * PRIVACY. `reason` is staff text: it lives only in this table, in the durable audit_log row and
 * on the master (private). It is never printed to stdout. Log lines carry local integer ids,
 * the op, the answer code and counts only.
 */

import crypto from 'crypto';
import type { Pool } from 'pg';
import { parseStatsColumn } from './loginIdentity';
import { masterIdFromStats } from './playGate';
import { wellFormedText } from '../social/tableChatRing';

export const MIRROR_REASON_MAX = 500;
export const NO_REASON_TEXT = 'No reason given (older .online dashboard).';
export const LOCAL_BAN_MIRRORS_TABLE = 'local_ban_mirrors';
/** The master route (poker-api, internalAuth). Appended to MASTER_API_URL. */
export const LOCAL_BAN_MIRROR_ROUTE = '/discipline/online-local-ban/internal';
export const MIRROR_TIMEOUT_MS = 8_000;
export const MIRROR_BATCH = 20;
/** Max passes of one drain call (a sent ban makes the same account's unban eligible). */
export const MIRROR_MAX_PASSES = 5;
/** Route missing / switched off / token drift / capped: try again in an hour. */
export const MIRROR_WAIT_MS = 60 * 60_000;
/** Any other failure: back off by attempts already made (1, 5, 15, 60 minutes, then 360). */
export const MIRROR_BACKOFF_MINUTES: readonly number[] = [1, 5, 15, 60];
export const MIRROR_BACKOFF_CAP_MINUTES = 360;
const CODE_MAX = 60;

export type MirrorOp = 'ban' | 'unban';
export type MirrorVia = 'ban' | 'ip_ban' | 'backfill' | 'unban';
export type MirrorStatus = 'pending' | 'sent' | 'not_linked' | 'actor_not_linked' | 'refused';
export type BanKind = 'ban' | 'merged' | 'retired';

type MirrorDb = Pick<Pool, 'query'>;

// ---------------------------------------------------------------------------
// Counters (health: localBanMirror; since boot; no ids)
// ---------------------------------------------------------------------------

const counters = {
  tableReady: false,
  enqueued: 0,
  enqueueFailures: 0,
  sent: 0,
  refused: 0,
  notLinked: 0,
  actorNotLinked: 0,
  retries: 0,
  pendingSeen: 0,
  lastErrorCode: null as string | null,
  lastSentAt: null as string | null,
};

export function mirrorCounters(): typeof counters {
  return { ...counters };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// C0 / C1 control characters and DEL, except the newline (kept) and the tab (a space).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

function scrub(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return wellFormedText(raw.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROL_CHARS, '')).trim();
}

/**
 * The reason a dashboard sent (OPTIONAL at the server: an open, older dashboard tab sends
 * `{userId}` only, and an emergency tool must never fail on it). Trimmed, control characters
 * removed, an unpaired UTF-16 surrogate made U+FFFD (the audit row is JSONB). Empty ->
 * NO_REASON_TEXT. Above MIRROR_REASON_MAX characters -> reason_too_long (the master's limit).
 * `given` = the dashboard sent a real reason.
 */
export function cleanReason(raw: unknown): { ok: true; reason: string; given: boolean } | { ok: false; code: 'reason_too_long' } {
  const t = scrub(raw);
  if (t.length > MIRROR_REASON_MAX) return { ok: false, code: 'reason_too_long' };
  return t ? { ok: true, reason: t, given: true } : { ok: true, reason: NO_REASON_TEXT, given: false };
}

/** The REQUIRED reason of "Add to main record" (no older dashboard sends that event). */
export function cleanRequiredReason(raw: unknown): { ok: true; reason: string } | { ok: false; code: 'reason_required' | 'reason_too_long' } {
  const t = scrub(raw);
  if (!t) return { ok: false, code: 'reason_required' };
  if (t.length > MIRROR_REASON_MAX) return { ok: false, code: 'reason_too_long' };
  return { ok: true, reason: t };
}

/**
 * Why a row is banned: 'merged' (an account-merge tombstone: stats.mergedInto), 'retired' (the
 * retired legacy admin seed: stats.adminSeedRetiredAt), 'ban' (an admin / auto ban), null (not
 * banned). `users.banned` alone does not mean "an admin banned this person".
 */
export function banKindOf(banned: unknown, rawStats: unknown): BanKind | null {
  if (banned !== true) return null;
  const s = parseStatsColumn(rawStats);
  if (s.mergedInto != null && s.mergedInto !== '') return 'merged';
  if (s.adminSeedRetiredAt != null && s.adminSeedRetiredAt !== '') return 'retired';
  return 'ban';
}

const capCode = (s: string): string => s.slice(0, CODE_MAX);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Backoff after `priorAttempts` failed sends (0 = the first failure): 1, 5, 15, 60, then 360 minutes. */
export function mirrorBackoffMs(priorAttempts: number): number {
  const n = Number.isInteger(priorAttempts) && priorAttempts >= 0 ? priorAttempts : 0;
  const minutes = n < MIRROR_BACKOFF_MINUTES.length ? MIRROR_BACKOFF_MINUTES[n] : MIRROR_BACKOFF_CAP_MINUTES;
  return minutes * 60_000;
}

export interface MirrorAnswer {
  status: 'sent' | 'pending' | 'refused';
  retryInMs?: number;
  code: string;
}

/**
 * The master's answer -> what the row becomes. `httpStatus` null = no answer (the caller passes
 * `{code:'timeout'}` / `{code:'network_error'}` as the body). The master's bodies:
 * 2xx `{success:true, data:{result, ...}}`; 4xx `{success:false, message:code, code, detail}`.
 */
export function classifyAnswer(httpStatus: number | null, body: unknown, priorAttempts = 0): MirrorAnswer {
  const b: any = body && typeof body === 'object' ? body : {};
  if ((httpStatus === 200 || httpStatus === 201) && b.success === true) {
    const result = b.data && typeof b.data === 'object' ? str(b.data.result) : '';
    return { status: 'sent', code: capCode(result || 'ok') };
  }
  const named = str(b.code) || str(b.message);
  const code = capCode(named || `http_${httpStatus ?? 0}`);
  // Waits for the master (route not deployed, `online` switched off, token drift, the hourly cap, an outage).
  if ((httpStatus === 409 && named === 'online_scope_off')
    || httpStatus === 503
    || (httpStatus === 429 && named === 'too_many_bans')
    || httpStatus === 401
    || (httpStatus === 404 && named !== 'player_not_found')) {
    return { status: 'pending', retryInMs: MIRROR_WAIT_MS, code };
  }
  // The master will never take this one.
  if (httpStatus === 400
    || (httpStatus === 403 && named === 'actor_not_site_admin')
    || (httpStatus === 404 && named === 'player_not_found')) {
    return { status: 'refused', code };
  }
  return { status: 'pending', retryInMs: mirrorBackoffMs(priorAttempts), code };
}

export interface MirrorRow {
  id: number | string;
  mirror_key: string;
  op: MirrorOp;
  via: MirrorVia;
  local_user_id: number | string;
  master_user_id: string | null;
  actor_master_id: string | null;
  reason: string;
  local_at: Date | string | null;
  attempts: number | string;
}

function isoOrNull(v: unknown): string | null {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The POST body for one row (the B1 <-> B3 contract, P9-SPEC.md section 2). */
export function mirrorRequestBody(row: MirrorRow): {
  op: MirrorOp; via: MirrorVia; mirrorKey: string; localUserId: number; masterUserId: string | null;
  actorMasterId: string | null; reason: string; at: string | null;
} {
  return {
    op: row.op,
    via: row.via,
    mirrorKey: row.mirror_key,
    localUserId: Number(row.local_user_id),
    masterUserId: row.master_user_id,
    actorMasterId: row.actor_master_id,
    reason: row.reason,
    at: isoOrNull(row.local_at),
  };
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------

/** Boot DDL (Railway DB). Idempotent. Rows are never deleted. */
export async function ensureLocalBanMirrorTable(pool: MirrorDb): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS ${LOCAL_BAN_MIRRORS_TABLE} (
    id                  BIGSERIAL PRIMARY KEY,
    mirror_key          TEXT NOT NULL UNIQUE,
    op                  TEXT NOT NULL CHECK (op IN ('ban', 'unban')),
    via                 TEXT NOT NULL CHECK (via IN ('ban', 'ip_ban', 'backfill', 'unban')),
    local_user_id       INTEGER NOT NULL,
    master_user_id      TEXT,
    actor_local_user_id INTEGER,
    actor_master_id     TEXT,
    reason              TEXT NOT NULL,
    local_at            TIMESTAMPTZ,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sent', 'not_linked', 'actor_not_linked', 'refused')),
    attempts            INTEGER NOT NULL DEFAULT 0,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error          TEXT,
    master_result       TEXT,
    master_action_id    TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at             TIMESTAMPTZ
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_local_ban_mirrors_pending ON ${LOCAL_BAN_MIRRORS_TABLE} (next_attempt_at, id) WHERE status = 'pending'`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_local_ban_mirrors_user ON ${LOCAL_BAN_MIRRORS_TABLE} (local_user_id, id DESC)`);
  counters.tableReady = true;
}

export interface BanState {
  exists: boolean;
  banned: boolean;
  kind: BanKind | null;
  masterUserId: string | null;
}

/** One read of the local row: banned, why, and its master id stamp (stats.masterUserId). */
export async function readBanState(db: MirrorDb, localUserId: number): Promise<BanState> {
  const { rows } = await db.query('SELECT banned, stats::text AS stats FROM users WHERE id = $1', [localUserId]);
  if (!rows.length) return { exists: false, banned: false, kind: null, masterUserId: null };
  const banned = rows[0].banned === true;
  return { exists: true, banned, kind: banKindOf(banned, rows[0].stats), masterUserId: masterIdFromStats(rows[0].stats) };
}

export interface EnqueueInput {
  op: MirrorOp;
  via: MirrorVia;
  localUserId: number;
  masterUserId: string | null | undefined;
  actorLocalUserId: number | null | undefined;
  actorMasterId: string | null | undefined;
  reason: string;
  /** ISO time the local ban / unban was written (null for a backfill). */
  localAt: string | null | undefined;
}

/**
 * One INSERT. status `not_linked` when the banned account has no master id, `actor_not_linked`
 * when the admin's session has none (neither is ever sent), else `pending`. Throws on a DB error
 * (the caller catches it; the ban stands).
 */
export async function enqueueMirror(db: MirrorDb, input: EnqueueInput): Promise<{ mirrorKey: string; status: MirrorStatus }> {
  try {
    if ((input.op === 'unban') !== (input.via === 'unban')) throw new Error(`local_ban_mirror: via ${input.via} does not fit op ${input.op}`);
    const mirrorKey = crypto.randomUUID();
    const master = str(input.masterUserId);
    const actor = str(input.actorMasterId);
    const status: MirrorStatus = !master ? 'not_linked' : !actor ? 'actor_not_linked' : 'pending';
    const reason = (str(input.reason) || NO_REASON_TEXT).slice(0, MIRROR_REASON_MAX);
    const actorLocal = Number.isInteger(input.actorLocalUserId) ? input.actorLocalUserId : null;
    await db.query(
      `INSERT INTO ${LOCAL_BAN_MIRRORS_TABLE}
         (mirror_key, op, via, local_user_id, master_user_id, actor_local_user_id, actor_master_id, reason, local_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [mirrorKey, input.op, input.via, input.localUserId, master || null, actorLocal, actor || null, reason, isoOrNull(input.localAt), status],
    );
    counters.enqueued++;
    if (status === 'not_linked') counters.notLinked++;
    if (status === 'actor_not_linked') counters.actorNotLinked++;
    return { mirrorKey, status };
  } catch (e) {
    counters.enqueueFailures++;
    throw e;
  }
}

/** The newest row of one local account (for "Add to main record": already there?). */
export async function latestMirrorOf(db: MirrorDb, localUserId: number): Promise<{ op: MirrorOp; status: MirrorStatus } | null> {
  const { rows } = await db.query(
    `SELECT op, status FROM ${LOCAL_BAN_MIRRORS_TABLE} WHERE local_user_id = $1 ORDER BY id DESC LIMIT 1`,
    [localUserId],
  );
  return rows.length ? { op: rows[0].op, status: rows[0].status } : null;
}

export interface LatestMirrorEntry {
  op: MirrorOp;
  status: MirrorStatus;
  code: string | null;
  at: string | null;
}

/** Every local account's newest row (the dashboard's per-user mirror line; adminStats.localBanMirrors). */
export async function latestMirrorByUser(db: MirrorDb): Promise<Record<string, LatestMirrorEntry>> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (local_user_id) local_user_id, op, status, last_error, master_result, created_at, sent_at
       FROM ${LOCAL_BAN_MIRRORS_TABLE} ORDER BY local_user_id, id DESC`,
  );
  const out: Record<string, LatestMirrorEntry> = {};
  for (const r of rows) {
    const code = r.status === 'sent' ? (r.master_result ?? null)
      : (r.status === 'pending' || r.status === 'refused') ? (r.last_error ?? null) : null;
    out[String(r.local_user_id)] = { op: r.op, status: r.status, code, at: isoOrNull(r.sent_at) ?? isoOrNull(r.created_at) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// The drain
// ---------------------------------------------------------------------------

export type MirrorFetch = (url: string, init: {
  method: string; headers: Record<string, string>; body: string; signal: AbortSignal;
}) => Promise<{ status: number; json: () => Promise<unknown> }>;

export interface DrainDeps {
  db: MirrorDb;
  fetch: MirrorFetch;
  baseUrl: () => string;
  token: () => string;
  now: () => number;
  /** Where the [local-ban-mirror] lines go (default console.log / console.warn). */
  log?: (line: string) => void;
}

export interface DrainResult {
  pending: number;
  picked: number;
  sent: number;
  refused: number;
  retried: number;
  leaseLost: number;
  skipped?: 'no_token' | 'failed';
}

const PICK_SQL = `SELECT m.* FROM ${LOCAL_BAN_MIRRORS_TABLE} m
   WHERE m.status = 'pending' AND m.next_attempt_at <= NOW()
     AND NOT EXISTS (SELECT 1 FROM ${LOCAL_BAN_MIRRORS_TABLE} e
                      WHERE e.local_user_id = m.local_user_id AND e.status = 'pending' AND e.id < m.id)
   ORDER BY m.id LIMIT ${MIRROR_BATCH}`;
const LEASE_SQL = `UPDATE ${LOCAL_BAN_MIRRORS_TABLE} SET next_attempt_at = NOW() + INTERVAL '2 minutes'
   WHERE id = $1 AND status = 'pending' AND next_attempt_at <= NOW() RETURNING id`;
const RESULT_SQL = `UPDATE ${LOCAL_BAN_MIRRORS_TABLE} SET status = $2::text, attempts = attempts + 1,
     next_attempt_at = CASE WHEN $2::text = 'pending' THEN NOW() + ($3::double precision * INTERVAL '1 millisecond') ELSE next_attempt_at END,
     last_error = $4::text, master_result = $5::text, master_action_id = $6::text,
     sent_at = CASE WHEN $2::text = 'sent' THEN NOW() ELSE sent_at END
   WHERE id = $1`;

function line(event: string, fields: Record<string, unknown>): string {
  return `[local-ban-mirror] ${JSON.stringify({ event, ...fields })}`;
}

async function postOne(deps: DrainDeps, row: MirrorRow): Promise<{ httpStatus: number | null; body: unknown }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), MIRROR_TIMEOUT_MS);
  try {
    const res = await deps.fetch(`${deps.baseUrl().replace(/\/+$/, '')}${LOCAL_BAN_MIRROR_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': deps.token() },
      body: JSON.stringify(mirrorRequestBody(row)),
      signal: ac.signal,
    });
    let body: unknown = null;
    try { body = await res.json(); } catch { body = null; }
    return { httpStatus: res.status, body };
  } catch (e: any) {
    return { httpStatus: null, body: { code: e?.name === 'AbortError' || ac.signal.aborted ? 'timeout' : 'network_error' } };
  } finally {
    clearTimeout(timer);
  }
}

function masterActionIdOf(body: unknown): string | null {
  const d: any = body && typeof body === 'object' ? (body as any).data : null;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.actionId === 'string' && d.actionId) return d.actionId.slice(0, 64);
  if (Array.isArray(d.actionIds) && typeof d.actionIds[0] === 'string') return d.actionIds[0].slice(0, 64);
  return null;
}

/**
 * ONE pass (no single-flight: exported for the lease test). Counts the pending rows, then -
 * only when a token is configured - picks up to MIRROR_BATCH due rows (the earliest pending row
 * of each account only), leases each, POSTs it (8 s timeout) and records the answer.
 */
export async function drainLocalBanMirrorsOnce(deps: DrainDeps): Promise<DrainResult> {
  const out: DrainResult = { pending: 0, picked: 0, sent: 0, refused: 0, retried: 0, leaseLost: 0 };
  const log = deps.log ?? ((l: string) => console.log(l));
  try {
    const c = await deps.db.query(`SELECT COUNT(*)::int AS n FROM ${LOCAL_BAN_MIRRORS_TABLE} WHERE status = 'pending'`);
    out.pending = Number(c.rows[0]?.n) || 0;
    counters.pendingSeen = out.pending;
    if (!String(deps.token() || '').trim()) { out.skipped = 'no_token'; return out; }
    if (out.pending === 0) return out;
    const { rows } = await deps.db.query(PICK_SQL);
    out.picked = rows.length;
    for (const row of rows as MirrorRow[]) {
      const leased = await deps.db.query(LEASE_SQL, [row.id]);
      if (!leased.rows.length) { out.leaseLost++; continue; }
      const prior = Number(row.attempts) || 0;
      const { httpStatus, body } = await postOne(deps, row);
      const a = classifyAnswer(httpStatus, body, prior);
      const localUserId = Number(row.local_user_id);
      if (a.status === 'sent') {
        await deps.db.query(RESULT_SQL, [row.id, 'sent', null, null, a.code, masterActionIdOf(body)]);
        out.sent++;
        counters.sent++;
        counters.lastSentAt = new Date(deps.now()).toISOString();
        log(line('local_ban_mirror_sent', { localUserId, op: row.op, result: a.code }));
      } else if (a.status === 'refused') {
        await deps.db.query(RESULT_SQL, [row.id, 'refused', null, a.code, null, null]);
        out.refused++;
        counters.refused++;
        counters.lastErrorCode = a.code;
        log(line('local_ban_mirror_refused', { localUserId, op: row.op, code: a.code }));
      } else {
        await deps.db.query(RESULT_SQL, [row.id, 'pending', a.retryInMs ?? mirrorBackoffMs(prior), a.code, null, null]);
        out.retried++;
        counters.retries++;
        counters.lastErrorCode = a.code;
        log(line('local_ban_mirror_retry', { localUserId, op: row.op, code: a.code, attempts: prior + 1 }));
      }
    }
  } catch (e: any) {
    out.skipped = 'failed';
    counters.lastErrorCode = capCode(`drain_${String(e?.code || 'error')}`);
    try { console.warn(line('local_ban_mirror_drain_failed', { code: String(e?.code || 'error').slice(0, 40) })); } catch { /* never throw */ }
  }
  return out;
}

let inflight: Promise<DrainResult> | null = null;
let rerun = false;

/**
 * Single-flight drain (the 60 s interval, the boot drain and every enqueue call it). A call while
 * a drain runs returns that drain and makes it run one more pass. A pass that sent or refused a
 * row runs again (the same account's next row is now due), at most MIRROR_MAX_PASSES. Never throws.
 */
export function drainLocalBanMirrors(deps: DrainDeps): Promise<DrainResult> {
  if (inflight) { rerun = true; return inflight; }
  inflight = (async () => {
    const total: DrainResult = { pending: 0, picked: 0, sent: 0, refused: 0, retried: 0, leaseLost: 0 };
    try {
      for (let pass = 0; pass < MIRROR_MAX_PASSES; pass++) {
        rerun = false;
        const r = await drainLocalBanMirrorsOnce(deps);
        total.pending = r.pending;
        total.picked += r.picked;
        total.sent += r.sent;
        total.refused += r.refused;
        total.retried += r.retried;
        total.leaseLost += r.leaseLost;
        if (r.skipped) total.skipped = r.skipped;
        if (r.skipped || (!rerun && r.sent + r.refused === 0)) break;
      }
    } finally {
      inflight = null;
    }
    return total;
  })();
  return inflight;
}
