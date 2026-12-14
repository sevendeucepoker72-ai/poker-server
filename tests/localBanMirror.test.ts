/**
 * 2026-12-11 - player discipline step 9 (P9-SPEC.md 5.2 / 5.3): the .online local-ban mirror
 * outbox (src/auth/localBanMirror.ts) and the REAL ban handlers' wiring (src/index.ts banUser /
 * unbanUser / adminIPBan / adminMirrorLocalBan, sliced by tests/helpers/indexSource, with the REAL
 * auditLog so the stdout lines are the real ones).
 *
 * The DB parts run on an in-memory fake that implements the module's few statements (same
 * semantics as the SQL); the PGlite block at the end runs the REAL SQL and SKIPS unless BOTH
 * PGLITE_PATH (the @electric-sql/pglite package dir) is set AND node runs with
 * --experimental-vm-modules (the masterMergeFold.test.ts pattern):
 *   PGLITE_PATH=.../@electric-sql/pglite node --experimental-vm-modules node_modules/jest/bin/jest.js tests/localBanMirror.test.ts
 *
 * Names and ids are invented. No reason text may ever reach stdout (SENTINEL below).
 */

import vm from 'vm';
import { SRC, handlerSrc, load, flush } from './helpers/indexSource';
import {
  cleanReason, cleanRequiredReason, banKindOf, classifyAnswer, mirrorBackoffMs, mirrorRequestBody,
  ensureLocalBanMirrorTable, readBanState, enqueueMirror, latestMirrorOf, latestMirrorByUser,
  drainLocalBanMirrors, drainLocalBanMirrorsOnce, mirrorCounters, openBanMirrorOf, createLocalBanMirrorTick,
  MIRROR_REASON_MAX, NO_REASON_TEXT, LOCAL_BAN_MIRROR_ROUTE, MIRROR_WAIT_MS,
  type DrainDeps, type MirrorRow,
} from '../src/auth/localBanMirror';

const SENTINEL = 'SENTINEL-REASON-7f3a staff text';
const MIN = 60_000;

// Every console line of the file (the module's, the drain's and the REAL auditLog's).
const lines: string[] = [];
beforeAll(() => {
  for (const k of ['log', 'warn', 'error', 'info'] as const) {
    jest.spyOn(console, k).mockImplementation((...a: unknown[]) => { lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
  }
});
afterAll(() => { jest.restoreAllMocks(); });
afterEach(() => {
  // Rule: a reason is staff text; it is never printed.
  expect(lines.filter((l) => l.includes('SENTINEL-REASON'))).toEqual([]);
  lines.length = 0;
});

// ---------------------------------------------------------------------------
// An in-memory stand-in for the statements the module (and auditLog) issue.
// ---------------------------------------------------------------------------

interface FakeRow {
  id: number; mirror_key: string; op: string; via: string; local_user_id: number; master_user_id: string | null;
  actor_local_user_id: number | null; actor_master_id: string | null; reason: string; local_at: Date | null; status: string;
  attempts: number; failures: number; next_attempt_at: number; last_error: string | null; master_result: string | null; master_action_id: string | null;
  created_at: number; sent_at: number | null;
}

class FakeDb {
  rows: FakeRow[] = [];
  users = new Map<number, { banned: boolean; stats: string }>();
  audits: Array<{ actor: unknown; action: string; details: any }> = [];
  /** Write order (the handlers' local writes push here too). */
  order: string[] = [];
  failInsert = false;
  failAll = false;
  failOpenCheck = false;
  private seq = 0;
  async query(sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    await Promise.resolve();
    if (this.failAll) throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    const now = Date.now();
    const s = sql.replace(/\s+/g, ' ').trim();
    const out = (rows: any[]) => ({ rows, rowCount: rows.length });
    if (s.startsWith('CREATE') || s.startsWith('ALTER')) return out([]);
    if (s.startsWith('INSERT INTO audit_log')) { this.audits.push({ actor: params[0], action: params[1], details: params[2] }); return out([]); }
    if (s.startsWith('INSERT INTO local_ban_mirrors')) {
      this.order.push('mirror_insert');
      if (this.failInsert) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      const [mirror_key, op, via, local_user_id, master_user_id, actor_local_user_id, actor_master_id, reason, local_at, status] = params;
      if (this.rows.some((r) => r.mirror_key === mirror_key)) throw Object.assign(new Error('duplicate'), { code: '23505' });
      this.rows.push({
        id: ++this.seq, mirror_key, op, via, local_user_id, master_user_id, actor_local_user_id, actor_master_id, reason,
        local_at: local_at ? new Date(local_at) : null, status, attempts: 0, failures: 0, next_attempt_at: now, last_error: null,
        master_result: null, master_action_id: null, created_at: now, sent_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('SELECT COUNT(*)::int AS n FROM local_ban_mirrors')) return out([{ n: this.rows.filter((r) => r.status === 'pending').length }]);
    if (s.startsWith('SELECT m.* FROM local_ban_mirrors m')) {
      return out(this.rows
        .filter((m) => m.status === 'pending' && m.next_attempt_at <= now
          && !this.rows.some((e) => e.local_user_id === m.local_user_id && e.status === 'pending' && e.id < m.id))
        .sort((a, b) => a.id - b.id).slice(0, 20)
        .map((r) => ({ ...r, next_attempt_at: new Date(r.next_attempt_at), created_at: new Date(r.created_at) })));
    }
    if (s.startsWith("UPDATE local_ban_mirrors SET next_attempt_at = NOW() + INTERVAL '2 minutes'")) {
      const r = this.rows.find((x) => x.id === Number(params[0]) && x.status === 'pending' && x.next_attempt_at <= now);
      if (!r) return out([]);
      r.next_attempt_at = now + 2 * MIN;
      return out([{ id: r.id }]);
    }
    if (s.startsWith('UPDATE local_ban_mirrors SET status = $2::text')) {
      const r = this.rows.find((x) => x.id === Number(params[0]))!;
      const [, status, retryMs, lastError, masterResult, masterActionId, failInc] = params;
      if (!s.includes('failures = failures + $7::int')) throw new Error('FakeDb: RESULT_SQL lost failures');
      r.status = status;
      r.attempts++;
      r.failures += Number(failInc);
      if (status === 'pending') r.next_attempt_at = now + Number(retryMs);
      r.last_error = lastError;
      r.master_result = masterResult;
      r.master_action_id = masterActionId;
      if (status === 'sent') r.sent_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('SELECT DISTINCT ON (m.local_user_id)')) {
      if (!s.includes("LEFT JOIN (SELECT DISTINCT ON (local_user_id) local_user_id, op FROM local_ban_mirrors WHERE status IN ('pending', 'sent')")) throw new Error('FakeDb: latestMirrorByUser lost its open-note join');
      const latest = new Map<number, FakeRow>();
      const open = new Map<number, FakeRow>();
      for (const r of this.rows) {
        if (!latest.has(r.local_user_id) || latest.get(r.local_user_id)!.id < r.id) latest.set(r.local_user_id, r);
        if ((r.status === 'pending' || r.status === 'sent') && (!open.has(r.local_user_id) || open.get(r.local_user_id)!.id < r.id)) open.set(r.local_user_id, r);
      }
      return out([...latest.values()].map((r) => ({
        local_user_id: r.local_user_id, op: r.op, status: r.status, last_error: r.last_error, master_result: r.master_result,
        created_at: new Date(r.created_at), sent_at: r.sent_at == null ? null : new Date(r.sent_at), open_op: open.get(r.local_user_id)?.op ?? null,
      })));
    }
    if (s.startsWith('SELECT op, status FROM local_ban_mirrors WHERE local_user_id = $1')) {
      const mine = this.rows.filter((r) => r.local_user_id === Number(params[0])).sort((a, b) => b.id - a.id);
      return out(mine.slice(0, 1).map((r) => ({ op: r.op, status: r.status })));
    }
    if (s.startsWith("SELECT op, master_user_id FROM local_ban_mirrors WHERE local_user_id = $1 AND status IN ('pending', 'sent') ORDER BY id DESC LIMIT 1")) {
      if (this.failOpenCheck) throw Object.assign(new Error('read failed'), { code: '57014' });
      const mine = this.rows.filter((r) => r.local_user_id === Number(params[0]) && (r.status === 'pending' || r.status === 'sent')).sort((a, b) => b.id - a.id);
      return out(mine.slice(0, 1).map((r) => ({ op: r.op, master_user_id: r.master_user_id })));
    }
    if (s.startsWith('SELECT banned, stats::text AS stats FROM users WHERE id = $1')) {
      const u = this.users.get(Number(params[0]));
      return out(u ? [{ banned: u.banned, stats: u.stats }] : []);
    }
    throw new Error(`FakeDb: unexpected SQL: ${s.slice(0, 90)}`);
  }
  mirrorOf(localUserId: number): FakeRow[] { return this.rows.filter((r) => r.local_user_id === localUserId); }
  makeDue(): void { for (const r of this.rows) r.next_attempt_at = 0; }
}

type Answer = { status: number; body?: unknown } | 'throw' | 'abort';
function fetchStub(answers: Answer[]) {
  const calls: Array<{ url: string; init: any; body: any }> = [];
  const queue = [...answers];
  const fn = async (url: string, init: any) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    await new Promise((r) => setImmediate(r));
    const a = queue.length > 1 ? queue.shift()! : queue[0];
    if (a === 'throw') throw new TypeError('fetch failed');
    if (a === 'abort') { const e: any = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; }
    return { status: a.status, json: async () => { if (a.body === undefined) throw new SyntaxError('Unexpected token <'); return a.body; } };
  };
  return { fn, calls };
}
const MIRRORED = { status: 201, body: { success: true, data: { result: 'mirrored', actionId: 'act-0001', userId: 'u-0001' } } };
const LIFTED = { status: 200, body: { success: true, data: { result: 'lifted', actionIds: ['act-0001'], userId: 'u-0001' } } };
const NOT_READY = { status: 503, body: { success: false, message: 'discipline_not_ready', code: 'discipline_not_ready' } };

function depsFor(db: FakeDb, f: ReturnType<typeof fetchStub>, over: Partial<DrainDeps> = {}): DrainDeps {
  return {
    db: db as any, fetch: f.fn as any,
    baseUrl: () => 'https://master.example.test/poker-api/', token: () => 'tok-test', now: () => Date.now(),
    log: (l: string) => lines.push(l),
    ...over,
  };
}
const ban = (localUserId: number, over: Partial<Parameters<typeof enqueueMirror>[1]> = {}) => ({
  op: 'ban' as const, via: 'ban' as const, localUserId, masterUserId: `m-${localUserId}`, actorLocalUserId: 1, actorMasterId: 'm-admin',
  reason: SENTINEL, localAt: '2026-12-11T18:00:00.000Z', ...over,
});
const unban = (localUserId: number, over: Partial<Parameters<typeof enqueueMirror>[1]> = {}) => ({
  ...ban(localUserId), op: 'unban' as const, via: 'unban' as const, ...over,
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('cleanReason / cleanRequiredReason', () => {
  it('optional reason: none, empty, blank, non-string -> NO_REASON_TEXT (given false)', () => {
    for (const raw of [undefined, null, '', '   \n\t ', 42, { a: 1 }]) {
      expect(cleanReason(raw)).toEqual({ ok: true, reason: NO_REASON_TEXT, given: false });
    }
    expect(NO_REASON_TEXT).toBe('No reason given (older .online dashboard).');
  });
  it('trimmed; control characters removed (newline kept, tab a space, CRLF a newline); an unpaired surrogate U+FFFD', () => {
    expect(cleanReason('  Chip dumping  ')).toEqual({ ok: true, reason: 'Chip dumping', given: true });
    expect(cleanReason('a\u0000b\u0007c\u001bd\u007fe\u0085f')).toEqual({ ok: true, reason: 'abcdef', given: true });
    expect(cleanReason('line one\r\nline\ttwo\rthree')).toEqual({ ok: true, reason: 'line one\nline two\nthree', given: true });
    expect(cleanReason('bad \ud800 pair')).toEqual({ ok: true, reason: 'bad � pair', given: true });
    expect(cleanReason('\u0000\u0001')).toEqual({ ok: true, reason: NO_REASON_TEXT, given: false });
  });
  it('500 characters are kept; 501 -> reason_too_long (the master limit)', () => {
    expect(MIRROR_REASON_MAX).toBe(500);
    expect(cleanReason('x'.repeat(500))).toEqual({ ok: true, reason: 'x'.repeat(500), given: true });
    expect(cleanReason(` ${'x'.repeat(500)} `)).toMatchObject({ ok: true });
    expect(cleanReason('x'.repeat(501))).toEqual({ ok: false, code: 'reason_too_long' });
  });
  it('required reason ("Add to main record"): missing / blank -> reason_required; 501 -> reason_too_long', () => {
    for (const raw of [undefined, '', '  ', '\u0000', 7]) expect(cleanRequiredReason(raw)).toEqual({ ok: false, code: 'reason_required' });
    expect(cleanRequiredReason('x'.repeat(501))).toEqual({ ok: false, code: 'reason_too_long' });
    expect(cleanRequiredReason(' Ban evasion ')).toEqual({ ok: true, reason: 'Ban evasion' });
  });
});

describe('banKindOf', () => {
  it('not banned -> null whatever the stats; banned -> merged / retired / ban', () => {
    expect(banKindOf(false, JSON.stringify({ mergedInto: 5 }))).toBeNull();
    expect(banKindOf(null, {})).toBeNull();
    expect(banKindOf('t', {})).toBeNull();
    expect(banKindOf(true, JSON.stringify({ mergedInto: 5, mergedAt: '2026-10-10' }))).toBe('merged');
    expect(banKindOf(true, { mergedInto: 5, adminSeedRetiredAt: '2026-11-26' })).toBe('merged');
    expect(banKindOf(true, { adminSeedRetiredAt: '2026-11-26T12:00:00Z' })).toBe('retired');
    expect(banKindOf(true, { masterUserId: 'm-1', mergedInto: '' })).toBe('ban');
    expect(banKindOf(true, '{corrupt')).toBe('ban');
    expect(banKindOf(true, null)).toBe('ban');
  });
});

describe('mirrorRequestBody', () => {
  const row: MirrorRow = {
    id: '9', mirror_key: '0b9f1f2e-4a51-4c1e-9d55-6f2b8d1c0a11', op: 'ban', via: 'ip_ban', local_user_id: '42',
    master_user_id: 'M-UPPER-CASE', actor_master_id: 'm-admin', reason: 'Ban evasion', local_at: new Date('2026-12-11T18:00:00Z'), attempts: 0,
  };
  it('is exactly the route body: op, via, mirrorKey, localUserId (a number), masterUserId, actorMasterId, reason, at (ISO)', () => {
    expect(mirrorRequestBody(row)).toStrictEqual({
      op: 'ban', via: 'ip_ban', mirrorKey: '0b9f1f2e-4a51-4c1e-9d55-6f2b8d1c0a11', localUserId: 42,
      masterUserId: 'M-UPPER-CASE', actorMasterId: 'm-admin', reason: 'Ban evasion', at: '2026-12-11T18:00:00.000Z',
    });
  });
  it('a backfill has at: null; a text time is normalised; garbage -> null', () => {
    expect(mirrorRequestBody({ ...row, via: 'backfill', local_at: null }).at).toBeNull();
    expect(mirrorRequestBody({ ...row, local_at: '2026-12-11 18:00:00+00' }).at).toBe('2026-12-11T18:00:00.000Z');
    expect(mirrorRequestBody({ ...row, local_at: 'not a time' }).at).toBeNull();
  });
});

describe('classifyAnswer — every status / code row of P9-SPEC.md 5.2', () => {
  it('2xx with success:true -> sent (code = data.result)', () => {
    expect(classifyAnswer(201, MIRRORED.body)).toEqual({ status: 'sent', code: 'mirrored' });
    expect(classifyAnswer(200, { success: true, data: { result: 'already_mirrored', actionId: 'a' } })).toEqual({ status: 'sent', code: 'already_mirrored' });
    expect(classifyAnswer(200, { success: true, data: { result: 'already_in_force', actionId: 'a' } })).toEqual({ status: 'sent', code: 'already_in_force' });
    expect(classifyAnswer(200, LIFTED.body)).toEqual({ status: 'sent', code: 'lifted' });
    expect(classifyAnswer(200, { success: true, data: { result: 'nothing_to_lift', actionIds: [] } })).toEqual({ status: 'sent', code: 'nothing_to_lift' });
  });
  it('the master is not ready / switched off / capped / token drift / route missing -> pending, retry in 60 minutes', () => {
    expect(MIRROR_WAIT_MS).toBe(60 * MIN);
    const wait = (s: number, b: unknown, code: string) => expect(classifyAnswer(s, b, 3)).toEqual({ status: 'pending', retryInMs: 60 * MIN, code, wait: true });
    wait(409, { success: false, message: 'online_scope_off', code: 'online_scope_off' }, 'online_scope_off');
    wait(503, { success: false, message: 'discipline_not_ready', code: 'discipline_not_ready' }, 'discipline_not_ready');
    wait(503, { success: false, message: 'scopes_unavailable', code: 'scopes_unavailable' }, 'scopes_unavailable');
    wait(503, null, 'http_503');
    wait(429, { success: false, message: 'too_many_bans', code: 'too_many_bans' }, 'too_many_bans');
    wait(401, { success: false, message: 'Internal auth required' }, 'Internal auth required');
    wait(404, null, 'http_404');                                                          // an HTML "Cannot POST" page
    wait(404, { success: false, message: 'Not found' }, 'Not found');
  });
  it('never takeable -> refused: any 400, 403 actor_not_site_admin, 404 player_not_found', () => {
    for (const code of ['invalid_body', 'invalid_op', 'invalid_via', 'invalid_mirror_key', 'invalid_local_user', 'invalid_master_user', 'actor_required', 'reason_required', 'reason_too_long']) {
      expect(classifyAnswer(400, { success: false, message: code, code })).toEqual({ status: 'refused', code });
    }
    expect(classifyAnswer(403, { success: false, message: 'actor_not_site_admin', code: 'actor_not_site_admin' })).toEqual({ status: 'refused', code: 'actor_not_site_admin' });
    expect(classifyAnswer(404, { success: false, message: 'player_not_found', code: 'player_not_found' })).toEqual({ status: 'refused', code: 'player_not_found' });
  });
  it('anything else (5xx, another 403 / 409 / 429, a 2xx without success, no answer) -> pending with the backoff', () => {
    expect(classifyAnswer(500, { success: false, message: 'Internal server error' }, 0)).toEqual({ status: 'pending', retryInMs: MIN, code: 'Internal server error' });
    expect(classifyAnswer(403, { success: false, message: 'Forbidden' }, 1)).toEqual({ status: 'pending', retryInMs: 5 * MIN, code: 'Forbidden' });
    expect(classifyAnswer(409, { code: 'something_else' }, 2)).toEqual({ status: 'pending', retryInMs: 15 * MIN, code: 'something_else' });
    expect(classifyAnswer(429, { message: 'Too Many Requests' }, 3)).toEqual({ status: 'pending', retryInMs: 60 * MIN, code: 'Too Many Requests' });
    expect(classifyAnswer(200, { success: false }, 4)).toEqual({ status: 'pending', retryInMs: 360 * MIN, code: 'http_200' });
    expect(classifyAnswer(null, { code: 'timeout' }, 0)).toEqual({ status: 'pending', retryInMs: MIN, code: 'timeout' });
    expect(classifyAnswer(null, { code: 'network_error' }, 9)).toEqual({ status: 'pending', retryInMs: 360 * MIN, code: 'network_error' });
  });
  it('the code is body.code, else body.message, else http_<status>, at most 60 characters', () => {
    expect(classifyAnswer(500, { code: 'c_one', message: 'm' }).code).toBe('c_one');
    expect(classifyAnswer(500, { message: 'm'.repeat(80) }).code).toBe('m'.repeat(60));
    expect(classifyAnswer(502, 'not an object').code).toBe('http_502');
  });
  it('the backoff ladder: 1, 5, 15, 60 minutes, then 360 forever (no give-up)', () => {
    expect([0, 1, 2, 3, 4, 5, 50].map((n) => mirrorBackoffMs(n) / MIN)).toEqual([1, 5, 15, 60, 360, 360, 360]);
    expect(mirrorBackoffMs(-1)).toBe(MIN);
  });
});

// ---------------------------------------------------------------------------
// enqueue + drain (fake DB)
// ---------------------------------------------------------------------------

describe('enqueueMirror', () => {
  it('pending when both ids are known; not_linked without the account\'s master id; actor_not_linked without the admin\'s', async () => {
    const db = new FakeDb();
    const before = mirrorCounters();
    const a = await enqueueMirror(db as any, ban(7));
    const b = await enqueueMirror(db as any, ban(8, { masterUserId: '' }));
    const c = await enqueueMirror(db as any, ban(9, { actorMasterId: null }));
    expect([a.status, b.status, c.status]).toEqual(['pending', 'not_linked', 'actor_not_linked']);
    for (const k of [a, b, c]) expect(k.mirrorKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set([a.mirrorKey, b.mirrorKey, c.mirrorKey]).size).toBe(3);
    expect(db.rows[0]).toMatchObject({ op: 'ban', via: 'ban', local_user_id: 7, master_user_id: 'm-7', actor_local_user_id: 1, actor_master_id: 'm-admin', reason: SENTINEL, status: 'pending', attempts: 0 });
    expect(db.rows[1].master_user_id).toBeNull();
    const after = mirrorCounters();
    expect(after.enqueued - before.enqueued).toBe(3);
    expect(after.notLinked - before.notLinked).toBe(1);
    expect(after.actorNotLinked - before.actorNotLinked).toBe(1);
  });
  it('a via that does not fit the op, or a DB error, THROWS (the caller answers enqueue_failed; the ban stands)', async () => {
    const db = new FakeDb();
    const before = mirrorCounters().enqueueFailures;
    await expect(enqueueMirror(db as any, ban(7, { via: 'unban' }))).rejects.toThrow(/does not fit/);
    await expect(enqueueMirror(db as any, unban(7, { via: 'ip_ban' }))).rejects.toThrow(/does not fit/);
    db.failInsert = true;
    await expect(enqueueMirror(db as any, ban(7))).rejects.toMatchObject({ code: '42P01' });
    expect(mirrorCounters().enqueueFailures - before).toBe(3);
    expect(db.rows).toEqual([]);
  });
  it('an empty reason is stored as NO_REASON_TEXT (the master requires one)', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7, { reason: '   ' }));
    expect(db.rows[0].reason).toBe(NO_REASON_TEXT);
  });
});

describe('drainLocalBanMirrors', () => {
  it('one POST per row to <MASTER_API_URL>/discipline/online-local-ban/internal with X-Internal-Token and the row body; sent is recorded', async () => {
    const db = new FakeDb();
    const { mirrorKey } = await enqueueMirror(db as any, ban(7));
    const f = fetchStub([MIRRORED]);
    const before = mirrorCounters().sent;
    const r = await drainLocalBanMirrorsOnce(depsFor(db, f));
    expect(r).toMatchObject({ pending: 1, picked: 1, sent: 1, refused: 0, retried: 0 });
    expect(LOCAL_BAN_MIRROR_ROUTE).toBe('/discipline/online-local-ban/internal');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe('https://master.example.test/poker-api/discipline/online-local-ban/internal');
    expect(f.calls[0].init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Token': 'tok-test' } });
    expect(f.calls[0].body).toStrictEqual({
      op: 'ban', via: 'ban', mirrorKey, localUserId: 7, masterUserId: 'm-7', actorMasterId: 'm-admin', reason: SENTINEL, at: '2026-12-11T18:00:00.000Z',
    });
    expect(db.rows[0]).toMatchObject({ status: 'sent', attempts: 1, master_result: 'mirrored', master_action_id: 'act-0001', last_error: null });
    expect(db.rows[0].sent_at).not.toBeNull();
    expect(mirrorCounters().sent - before).toBe(1);
    expect(mirrorCounters().lastSentAt).toEqual(expect.any(String));
    expect(lines).toContain('[local-ban-mirror] {"event":"local_ban_mirror_sent","localUserId":7,"op":"ban","result":"mirrored"}');
  });

  it('per account in order: a pending ban blocks its later unban; other accounts are not held up', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    await enqueueMirror(db as any, unban(7));
    await enqueueMirror(db as any, ban(8));
    const down = fetchStub([NOT_READY]);
    const r1 = await drainLocalBanMirrorsOnce(depsFor(db, down));
    expect(down.calls.map((c) => [c.body.localUserId, c.body.op])).toEqual([[7, 'ban'], [8, 'ban']]);
    expect(r1).toMatchObject({ picked: 2, retried: 2, sent: 0 });
    expect(db.mirrorOf(7).map((x) => [x.op, x.status, x.attempts, x.last_error])).toEqual([['ban', 'pending', 1, 'discipline_not_ready'], ['unban', 'pending', 0, null]]);
    const waitMs = db.rows[0].next_attempt_at - Date.now();
    expect(waitMs).toBeGreaterThan(59 * MIN);
    expect(waitMs).toBeLessThanOrEqual(60 * MIN);
    // Not due yet: nothing at all is sent (the unban still waits behind its ban).
    const quiet = fetchStub([MIRRORED]);
    await drainLocalBanMirrorsOnce(depsFor(db, quiet));
    expect(quiet.calls).toEqual([]);
    // Due again and the master is up: the multi-pass drain sends the ban, THEN the unban.
    db.makeDue();
    const up = fetchStub([MIRRORED, MIRRORED, LIFTED]);
    const r2 = await drainLocalBanMirrors(depsFor(db, up));
    expect(up.calls.map((c) => [c.body.localUserId, c.body.op])).toEqual([[7, 'ban'], [8, 'ban'], [7, 'unban']]);
    expect(r2.sent).toBe(3);
    expect(db.rows.every((x) => x.status === 'sent')).toBe(true);
    expect(lines.some((l) => l.includes('"event":"local_ban_mirror_retry"') && l.includes('"code":"discipline_not_ready"') && l.includes('"attempts":1'))).toBe(true);
  });

  it('the lease: two drains running at once (two instances) send a row ONCE', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    await enqueueMirror(db as any, ban(8));
    const f = fetchStub([MIRRORED]);
    const [a, b] = await Promise.all([drainLocalBanMirrorsOnce(depsFor(db, f)), drainLocalBanMirrorsOnce(depsFor(db, f))]);
    expect(f.calls.map((c) => c.body.localUserId).sort()).toEqual([7, 8]);
    expect(a.sent + b.sent).toBe(2);
    expect(db.rows.map((x) => [x.status, x.attempts])).toEqual([['sent', 1], ['sent', 1]]);
  });

  it('single-flight: a second call while a drain runs joins it (and asks for one more pass); nothing is sent twice', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    const f = fetchStub([MIRRORED]);
    const p1 = drainLocalBanMirrors(depsFor(db, f));
    const p2 = drainLocalBanMirrors(depsFor(db, f));
    expect(p2).toBe(p1);
    await p1;
    expect(f.calls).toHaveLength(1);
  });

  it('no token configured: nothing is sent, every row stays pending, the pending count is still reported', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    await enqueueMirror(db as any, ban(8));
    const f = fetchStub([MIRRORED]);
    const r = await drainLocalBanMirrors(depsFor(db, f, { token: () => '   ' }));
    expect(r).toMatchObject({ skipped: 'no_token', sent: 0, pending: 2 });
    expect(f.calls).toEqual([]);
    expect(db.rows.map((x) => x.status)).toEqual(['pending', 'pending']);
    expect(mirrorCounters().pendingSeen).toBe(2);
  });

  it('refused (404 player_not_found) is recorded once and never sent again; not_linked / actor_not_linked rows are never sent', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    await enqueueMirror(db as any, ban(8, { masterUserId: null }));
    await enqueueMirror(db as any, ban(9, { actorMasterId: '' }));
    const f = fetchStub([{ status: 404, body: { success: false, message: 'player_not_found', code: 'player_not_found', detail: 'No account has that id.' } }]);
    const before = mirrorCounters().refused;
    await drainLocalBanMirrors(depsFor(db, f));
    db.makeDue();
    await drainLocalBanMirrors(depsFor(db, f));
    expect(f.calls.map((c) => c.body.localUserId)).toEqual([7]);
    expect(db.mirrorOf(7)[0]).toMatchObject({ status: 'refused', last_error: 'player_not_found', attempts: 1 });
    expect(db.mirrorOf(8)[0].status).toBe('not_linked');
    expect(db.mirrorOf(9)[0].status).toBe('actor_not_linked');
    expect(mirrorCounters().refused - before).toBe(1);
    expect(lines).toContain('[local-ban-mirror] {"event":"local_ban_mirror_refused","localUserId":7,"op":"ban","code":"player_not_found"}');
  });

  it('no answer: network error / timeout back off 1, 5, 15, 60, then 360 minutes; the row is never dropped', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    const seen: Array<[number, string | null, number]> = [];
    for (const a of ['throw', 'abort', 'throw', 'throw', 'throw', 'throw'] as Answer[]) {
      db.makeDue();
      await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([a])));
      const r = db.rows[0];
      seen.push([r.attempts, r.last_error, Math.round((r.next_attempt_at - Date.now()) / MIN)]);
    }
    expect(seen).toEqual([[1, 'network_error', 1], [2, 'timeout', 5], [3, 'network_error', 15], [4, 'network_error', 60], [5, 'network_error', 360], [6, 'network_error', 360]]);
    expect(db.rows[0].status).toBe('pending');
    expect(db.rows[0].failures).toBe(6);
  });

  it('F16 (b6 fix round 1): hourly waits neither use up nor reset the ladder; attempts stays the total', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    const seen: Array<[number, number, string | null, number]> = [];
    const step = async (a: Answer) => {
      db.makeDue();
      await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([a])));
      const r = db.rows[0];
      seen.push([r.attempts, r.failures, r.last_error, Math.round((r.next_attempt_at - Date.now()) / MIN)]);
    };
    // Five hours of 503 discipline_not_ready (a migration lag): five fixed waits, no failure counted.
    for (let i = 0; i < 5; i++) await step(NOT_READY);
    // The master is back but the first resend times out once: the FIRST rung (1 minute), not 360.
    await step('abort');
    await step('throw');
    // Another wait in between: 60 minutes, and the ladder neither moves nor resets.
    await step({ status: 429, body: { success: false, message: 'too_many_bans', code: 'too_many_bans' } });
    await step('throw');
    expect(seen).toEqual([
      [1, 0, 'discipline_not_ready', 60], [2, 0, 'discipline_not_ready', 60], [3, 0, 'discipline_not_ready', 60],
      [4, 0, 'discipline_not_ready', 60], [5, 0, 'discipline_not_ready', 60],
      [6, 1, 'timeout', 1], [7, 2, 'network_error', 5], [8, 2, 'too_many_bans', 60], [9, 3, 'network_error', 15],
    ]);
    // The retry log line still carries the TOTAL attempts.
    expect(lines.some((l) => l.includes('"event":"local_ban_mirror_retry"') && l.includes('"code":"timeout"') && l.includes('"attempts":6'))).toBe(true);
    // A sent / refused answer leaves failures as it was.
    await step(MIRRORED);
    expect(db.rows[0]).toMatchObject({ status: 'sent', attempts: 10, failures: 3 });
  });

  it('F16: classifyAnswer marks only the fixed waits (wait:true); the backoff reads the FAILURES it is given', () => {
    expect(classifyAnswer(503, NOT_READY.body, 9)).toEqual({ status: 'pending', retryInMs: 60 * MIN, code: 'discipline_not_ready', wait: true });
    expect(classifyAnswer(500, { message: 'x' }, 0)).toEqual({ status: 'pending', retryInMs: MIN, code: 'x' });
    expect(classifyAnswer(500, { message: 'x' }, 0).wait).toBeUndefined();
    expect(classifyAnswer(201, MIRRORED.body, 4).wait).toBeUndefined();
    expect(classifyAnswer(400, { code: 'invalid_body' }, 4).wait).toBeUndefined();
  });

  describe('F14 (b6 fix round 1): the 60 s tick retries a failed DDL', () => {
    function tickWorld(opts: { ready?: boolean; ensureFails?: number; drainThrows?: boolean } = {}) {
      let ready = opts.ready === true;
      let fails = opts.ensureFails ?? 0;
      const calls: string[] = [];
      let release: (() => void) | null = null;
      const gate = { hold: false };
      const warns: string[] = [];
      const logs: string[] = [];
      const tick = createLocalBanMirrorTick({
        isReady: () => ready,
        ensure: async () => {
          calls.push('ensure');
          if (gate.hold) await new Promise<void>((r) => { release = r; });
          if (fails > 0) { fails--; throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }); }
        },
        markReady: () => { calls.push('ready'); ready = true; },
        drain: async () => { calls.push('drain'); if (opts.drainThrows) throw new Error('boom'); return {}; },
        log: (l) => logs.push(l), warn: (l) => warns.push(l),
      });
      return { tick, calls, gate, warns, logs, isReady: () => ready, release: () => release && release() };
    }

    it('not ready + the DDL fails: not_ready, nothing drained, counted, logged (no ids); the next tick succeeds, marks ready, drains', async () => {
      const w = tickWorld({ ensureFails: 1 });
      const before = mirrorCounters().tableRetryFailures;
      expect(await w.tick()).toBe('not_ready');
      expect(w.calls).toEqual(['ensure']);
      expect(w.isReady()).toBe(false);
      expect(mirrorCounters().tableRetryFailures - before).toBe(1);
      expect(mirrorCounters().lastErrorCode).toBe('ddl_ECONNRESET');
      if (before === 0) expect(w.warns).toEqual(['[local-ban-mirror] {"event":"local_ban_mirror_table_retry_failed","code":"ECONNRESET","failures":1}']);
      expect(await w.tick()).toBe('drained');
      expect(w.calls).toEqual(['ensure', 'ensure', 'ready', 'drain']);
      expect(w.isReady()).toBe(true);
      expect(w.logs.some((l) => l.includes('"event":"local_ban_mirror_table_ready"') && l.includes('"via":"tick"'))).toBe(true);
      // Ready from now on: the DDL is never run again; every tick just drains.
      expect(await w.tick()).toBe('drained');
      expect(w.calls).toEqual(['ensure', 'ensure', 'ready', 'drain', 'drain']);
    });

    it('ready at boot: a tick never runs the DDL, it only drains (the old interval call)', async () => {
      const w = tickWorld({ ready: true });
      for (let i = 0; i < 3; i++) expect(await w.tick()).toBe('drained');
      expect(w.calls).toEqual(['drain', 'drain', 'drain']);
    });

    it('single-flight: a tick while a DDL try still runs does nothing (busy); two tries never overlap', async () => {
      const w = tickWorld();
      w.gate.hold = true;
      const first = w.tick();
      await flush();
      expect(await w.tick()).toBe('busy');
      expect(await w.tick()).toBe('busy');
      expect(w.calls).toEqual(['ensure']);
      w.release();
      expect(await first).toBe('drained');
      expect(w.calls).toEqual(['ensure', 'ready', 'drain']);
    });

    it('a DDL that keeps failing is logged once an hour, not every minute; a tick never throws', async () => {
      const w = tickWorld({ ensureFails: 200 });
      const before = mirrorCounters().tableRetryFailures;
      for (let i = 0; i < 120; i++) expect(await w.tick()).toBe('not_ready');
      const n0 = before;
      const expected = Array.from({ length: 120 }, (_, i) => n0 + i + 1).filter((n) => n === 1 || n % 60 === 0).length;
      expect(w.warns).toHaveLength(expected);
      const thrower = tickWorld({ ready: true, drainThrows: true });
      await expect(thrower.tick()).resolves.toBe('drained');
    });

    it('the handlers follow the flag the tick sets: refused while not ready, enqueued once the tick marked it ready', async () => {
      const w = handlerWorld({ ready: false, master: MIRRORED });
      await w.call('banUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'enqueue_failed' }]);
      const tick = createLocalBanMirrorTick({
        isReady: () => w.scope.localBanMirrorReady === true,
        ensure: async () => { /* the DDL succeeds now */ },
        markReady: () => { w.scope.localBanMirrorReady = true; },
        drain: async () => ({}),
        log: () => {}, warn: () => {},
      });
      expect(await tick()).toBe('drained');
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('adminMirrorLocalBanResult')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
      expect(w.db.rows).toHaveLength(1);
      expect(w.db.rows[0]).toMatchObject({ op: 'ban', via: 'backfill', status: 'sent' });
    });
  });

  it('a DB that is down never throws out of the drain', async () => {
    const db = new FakeDb();
    db.failAll = true;
    const f = fetchStub([MIRRORED]);
    await expect(drainLocalBanMirrors(depsFor(db, f))).resolves.toMatchObject({ skipped: 'failed' });
    expect(f.calls).toEqual([]);
    expect(lines.some((l) => l.includes('local_ban_mirror_drain_failed') && l.includes('ECONNREFUSED'))).toBe(true);
  });

  it('latestMirrorOf / latestMirrorByUser: the newest row per account; code = master_result when sent, last_error when pending / refused', async () => {
    const db = new FakeDb();
    await enqueueMirror(db as any, ban(7));
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([MIRRORED])));
    await enqueueMirror(db as any, unban(7));
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([NOT_READY])));
    await enqueueMirror(db as any, ban(8));
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([{ status: 403, body: { code: 'actor_not_site_admin', message: 'actor_not_site_admin' } }])));
    await enqueueMirror(db as any, ban(9, { masterUserId: null }));
    await enqueueMirror(db as any, ban(10));
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([MIRRORED])));
    expect(await latestMirrorOf(db as any, 7)).toEqual({ op: 'unban', status: 'pending' });
    expect(await latestMirrorOf(db as any, 99)).toBeNull();
    const all = await latestMirrorByUser(db as any);
    expect(all['7']).toMatchObject({ op: 'unban', status: 'pending', code: 'discipline_not_ready', noteOpen: false });
    expect(all['8']).toMatchObject({ op: 'ban', status: 'refused', code: 'actor_not_site_admin', noteOpen: false });
    expect(all['9']).toMatchObject({ op: 'ban', status: 'not_linked', code: null, noteOpen: false });
    expect(all['10']).toMatchObject({ op: 'ban', status: 'sent', code: 'mirrored', noteOpen: true });
    for (const e of Object.values(all)) expect(e.at).toEqual(expect.any(String));
    expect(Object.keys(all).sort()).toEqual(['10', '7', '8', '9']);
    // F17 (b6 fix round 1): an unban that never reached the master leaves the note open.
    await enqueueMirror(db as any, unban(10, { actorMasterId: null }));
    expect((await latestMirrorByUser(db as any))['10']).toMatchObject({ op: 'unban', status: 'actor_not_linked', noteOpen: true });
  });

  it('openBanMirrorOf (F15): the newest pending / sent row when it is a ban (with ITS master id); else null', async () => {
    const db = new FakeDb();
    expect(await openBanMirrorOf(db as any, 7)).toBeNull();                              // no row
    await enqueueMirror(db as any, ban(7, { masterUserId: 'm-note' }));
    expect(await openBanMirrorOf(db as any, 7)).toEqual({ masterUserId: 'm-note' });     // pending ban
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([MIRRORED])));
    expect(await openBanMirrorOf(db as any, 7)).toEqual({ masterUserId: 'm-note' });     // sent ban
    // An unban that is never sent (no admin link) does not close it.
    await enqueueMirror(db as any, unban(7, { actorMasterId: null }));
    expect(await openBanMirrorOf(db as any, 7)).toEqual({ masterUserId: 'm-note' });
    // A queued unban does (the drain sends it after the ban).
    await enqueueMirror(db as any, unban(7));
    expect(await openBanMirrorOf(db as any, 7)).toBeNull();
    // Rows the master never holds (not_linked / refused bans) are not an open note.
    await enqueueMirror(db as any, ban(8, { masterUserId: null }));
    expect(await openBanMirrorOf(db as any, 8)).toBeNull();
    await enqueueMirror(db as any, ban(9));
    await drainLocalBanMirrorsOnce(depsFor(db, fetchStub([{ status: 404, body: { code: 'player_not_found' } }])));
    expect(await openBanMirrorOf(db as any, 9)).toBeNull();
  });

  it('readBanState: one read of the row (banned, kind, master id)', async () => {
    const db = new FakeDb();
    db.users.set(1, { banned: true, stats: JSON.stringify({ masterUserId: 'm-1' }) });
    db.users.set(2, { banned: true, stats: JSON.stringify({ mergedInto: 1 }) });
    db.users.set(3, { banned: true, stats: JSON.stringify({ adminSeedRetiredAt: '2026-11-26T00:00:00Z' }) });
    db.users.set(4, { banned: false, stats: JSON.stringify({ masterUserId: 'm-4' }) });
    expect(await readBanState(db as any, 1)).toEqual({ exists: true, banned: true, kind: 'ban', masterUserId: 'm-1' });
    expect(await readBanState(db as any, 2)).toEqual({ exists: true, banned: true, kind: 'merged', masterUserId: null });
    expect(await readBanState(db as any, 3)).toMatchObject({ banned: true, kind: 'retired' });
    expect(await readBanState(db as any, 4)).toEqual({ exists: true, banned: false, kind: null, masterUserId: 'm-4' });
    expect(await readBanState(db as any, 5)).toEqual({ exists: false, banned: false, kind: null, masterUserId: null });
  });
});

// ---------------------------------------------------------------------------
// The REAL handlers (src/index.ts) + the REAL auditLog
// ---------------------------------------------------------------------------

const AUDIT_SRC = SRC.slice(SRC.indexOf('const DURABLE_AUDIT_ACTIONS = new Set(['), SRC.indexOf('\n}\n', SRC.indexOf('function auditLog(')) + 3);
const HANDLERS_SRC = ['banUser', 'unbanUser', 'adminIPBan', 'adminKickPlayer', 'adminMirrorLocalBan'].map((e) => handlerSrc(e, '\n  });\n')).join('\n');
const TARGET = 42;
const IP = '203.0.113.9';

function handlerWorld(opts: {
  admin?: boolean; actorMaster?: string | null; targetMaster?: string | null; ready?: boolean;
  banWrite?: boolean; unbanWrite?: boolean; master?: Answer; stats?: Record<string, unknown>; banned?: boolean;
} = {}) {
  const db = new FakeDb();
  db.users.set(TARGET, { banned: opts.banned ?? false, stats: JSON.stringify(opts.stats ?? { masterUserId: 'm-target' }) });
  const f = fetchStub([opts.master ?? 'throw']);
  const drains: Array<Promise<unknown>> = [];
  const emitted: Array<[string, any]> = [];
  const targetSocket = { id: 'S-t', emitted: [] as string[], emit(ev: string) { this.emitted.push(ev); }, disconnect() { /* dropped */ } };
  const unbanWrites: number[] = [];
  const banWrites: number[] = [];
  const scope: Record<string, unknown> = {
    authSessions: new Map<string, any>([['S-admin', { userId: 1, username: 'staff.one' }], ['S-t', { userId: TARGET, username: 'm:m-target' }]]),
    onlineAdminGate: async () => (opts.admin === false ? { allowed: false, reason: 'not_site_admin' } : { allowed: true, reason: 'site_admin' }),
    socketsForUser: (uid: number) => (uid === TARGET ? ['S-t'] : []),
    io: { sockets: { sockets: new Map<string, unknown>([['S-t', targetSocket]]) } },
    realClientIp: () => IP, bannedIPs: new Set<string>(),
    adminRemovalTargetAccount: async (uid: number) => ({ userId: uid, username: String(uid), ...(opts.targetMaster === null ? {} : { masterUserId: opts.targetMaster ?? 'm-target' }) }),
    leaveTournamentSeatOnAdminRemoval: () => false,
    disqualifyAwayTournamentEntriesOnAdminRemoval: () => 0,
    revokeTokensOnSignOut: async () => 'revoked', tournamentIdOfTable: () => undefined,
    banUserDB: async (uid: number) => {
      db.order.push('ban_write'); banWrites.push(uid);
      if (opts.banWrite === false) return false;
      const u = db.users.get(uid); if (u) u.banned = true;
      return true;
    },
    unbanUserDB: async (uid: number) => {
      db.order.push('unban_write'); unbanWrites.push(uid);
      if (opts.unbanWrite === false) return false;
      const u = db.users.get(uid); if (u) u.banned = false;
      return true;
    },
    resolveMasterId: async () => (opts.actorMaster === undefined ? 'm-admin' : opts.actorMaster),
    localBanMirrorReady: opts.ready !== false,
    getPool: () => db,
    cleanReason, cleanRequiredReason, enqueueMirror, readBanState, latestMirrorOf, openBanMirrorOf,
    drainLocalBanMirrors: (d: DrainDeps) => { const p = drainLocalBanMirrors(d); drains.push(p); return p; },
    localBanMirrorDeps: () => depsFor(db, f),
    Sentry: null,
  };
  const { exports, stubbed } = load(`${AUDIT_SRC}\nfunction wire(socket) {\n${HANDLERS_SRC}\n}`, scope, '{ wire }');
  const handlers: Record<string, (d: unknown) => Promise<void>> = {};
  exports.wire({ id: 'S-admin', on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]) });
  const call = async (ev: string, d: unknown) => {
    await handlers[ev](d);
    await flush();
    await Promise.all(drains);
    await flush();
  };
  const frame = (ev: string) => emitted.filter(([e]) => e === ev).map(([, d]) => d);
  return { db, f, emitted, frame, call, stubbed, scope, banWrites, unbanWrites, targetSocket };
}

describe('the REAL handlers: the local ban first, the mirror never in its way', () => {
  it('nothing the handlers rely on is an inert stub (every handler run once)', async () => {
    const w = handlerWorld({ master: MIRRORED });
    await w.call('banUser', { userId: TARGET, reason: SENTINEL });
    await w.call('adminMirrorLocalBan', { userId: TARGET, reason: SENTINEL });
    await w.call('adminIPBan', { userId: TARGET, reason: SENTINEL });
    await w.call('adminKickPlayer', { userId: TARGET, reason: SENTINEL });
    await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
    await flush();
    expect([...w.stubbed]).toEqual([]);
    expect(w.emitted.map(([e, d]) => [e, d.success])).toEqual([
      ['userBanned', true], ['adminMirrorLocalBanResult', false], ['adminIPBanResult', true], ['adminKickResult', true], ['userUnbanned', true],
    ]);
  });

  it('banUser: the local write happens BEFORE the enqueue; a master that is DOWN changes nothing in the answer; the row waits (pending)', async () => {
    const w = handlerWorld({ master: 'throw' });
    await w.call('banUser', { userId: TARGET, reason: SENTINEL });
    expect(w.db.order).toEqual(['ban_write', 'mirror_insert']);
    expect(w.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
    expect(w.db.users.get(TARGET)!.banned).toBe(true);
    expect(w.f.calls).toHaveLength(1);                                         // the enqueue's drain tried at once
    expect(w.db.rows[0]).toMatchObject({ op: 'ban', via: 'ban', local_user_id: TARGET, master_user_id: 'm-target', actor_local_user_id: 1, actor_master_id: 'm-admin', reason: SENTINEL, status: 'pending', attempts: 1, last_error: 'network_error' });
    // ONE durable BAN_USER row with the reason + mirrorKey; the stdout line has neither the reason nor the key.
    await flush();
    const rows = w.db.audits.filter((a) => a.action === 'BAN_USER');
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ targetUserId: TARGET, banSaved: true, reason: SENTINEL, mirrorKey: w.db.rows[0].mirror_key, mirror: 'queued' });
    const out = lines.find((l) => l.includes('| BAN_USER |'))!;
    expect(out).toContain('"reasonGiven":true');
    expect(out).toContain('"mirror":"queued"');
    expect(out).not.toContain(w.db.rows[0].mirror_key);
  });

  it('banUser: the master up -> the row is sent at once', async () => {
    const w = handlerWorld({ master: MIRRORED });
    await w.call('banUser', { userId: TARGET, reason: SENTINEL });
    expect(w.db.rows[0]).toMatchObject({ status: 'sent', master_result: 'mirrored' });
  });

  it('banUser: a failed local write -> ban_not_saved and NO enqueue', async () => {
    const w = handlerWorld({ banWrite: false });
    await w.call('banUser', { userId: TARGET, reason: SENTINEL });
    expect(w.frame('userBanned')).toEqual([{ success: false, userId: TARGET, code: 'ban_not_saved', error: 'The ban was not saved. Try again.' }]);
    expect(w.db.order).toEqual(['ban_write']);
    expect(w.db.rows).toEqual([]);
  });

  it('banUser: an enqueue that THROWS -> success:true, mirror enqueue_failed; the ban stands; logged without the reason', async () => {
    const w = handlerWorld();
    w.db.failInsert = true;
    await w.call('banUser', { userId: TARGET, reason: SENTINEL });
    expect(w.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'enqueue_failed' }]);
    expect(w.db.users.get(TARGET)!.banned).toBe(true);
    expect(lines.some((l) => l.includes('local_ban_mirror_enqueue_failed') && l.includes(`"localUserId":${TARGET}`) && l.includes('42P01'))).toBe(true);
  });

  it('banUser: table not ready -> enqueue_failed with no INSERT; target / admin not linked -> not_linked / actor_not_linked, never sent', async () => {
    const notReady = handlerWorld({ ready: false });
    await notReady.call('banUser', { userId: TARGET });
    expect(notReady.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'enqueue_failed' }]);
    expect(notReady.db.order).toEqual(['ban_write']);
    const noTarget = handlerWorld({ targetMaster: null, master: MIRRORED });
    await noTarget.call('banUser', { userId: TARGET });
    expect(noTarget.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_linked' }]);
    expect(noTarget.f.calls).toEqual([]);
    const noActor = handlerWorld({ actorMaster: null, master: MIRRORED });
    await noActor.call('banUser', { userId: TARGET });
    expect(noActor.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'actor_not_linked' }]);
    expect(noActor.f.calls).toEqual([]);
  });

  it('an older dashboard (no reason) still bans; the record says NO_REASON_TEXT', async () => {
    const w = handlerWorld({ master: MIRRORED });
    await w.call('banUser', { userId: TARGET });
    expect(w.frame('userBanned')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
    expect(w.f.calls[0].body.reason).toBe(NO_REASON_TEXT);
    expect(lines.find((l) => l.includes('| BAN_USER |'))).toContain('"reasonGiven":false');
  });

  it('the gate stays first: a non-admin changes nothing', async () => {
    const w = handlerWorld({ admin: false });
    for (const ev of ['banUser', 'unbanUser', 'adminIPBan', 'adminMirrorLocalBan']) await w.call(ev, { userId: TARGET, reason: SENTINEL });
    expect(w.emitted.map(([e, d]) => [e, d.message, d.code])).toEqual(Array(4).fill(['error', 'Access denied', 'not_site_admin']));
    expect(w.db.order).toEqual([]);
    expect(w.db.audits).toEqual([]);
  });

  it('unbanUser: a merge tombstone / the retired admin seed -> system_ban, no write, no mirror', async () => {
    for (const stats of [{ mergedInto: 7, mergedAt: '2026-10-10' }, { adminSeedRetiredAt: '2026-11-26T00:00:00Z' }]) {
      const w = handlerWorld({ banned: true, stats });
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: false, userId: TARGET, code: 'system_ban', error: 'This account was closed by an account merge or retired. It stays banned.' }]);
      expect(w.unbanWrites).toEqual([]);
      expect(w.db.rows).toEqual([]);
      expect(w.db.users.get(TARGET)!.banned).toBe(true);
    }
  });

  it('unbanUser: not banned -> success, mirror not_needed, no write; banned -> AWAITED write then the mirror with the ROW\'s master id', async () => {
    const free = handlerWorld({ banned: false });
    await free.call('unbanUser', { userId: TARGET });
    expect(free.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_needed' }]);
    expect(free.unbanWrites).toEqual([]);
    const w = handlerWorld({ banned: true, stats: { masterUserId: 'm-row-stamp' }, targetMaster: 'm-ignored', master: LIFTED });
    await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
    expect(w.db.order).toEqual(['unban_write', 'mirror_insert']);
    expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
    expect(w.db.rows[0]).toMatchObject({ op: 'unban', via: 'unban', master_user_id: 'm-row-stamp', status: 'sent', master_result: 'lifted' });
    expect(w.db.audits.find((a) => a.action === 'UNBAN_USER')!.details).toMatchObject({ targetUserId: TARGET, unbanSaved: true, reason: SENTINEL, mirror: 'queued' });
    const failed = handlerWorld({ banned: true, unbanWrite: false });
    await failed.call('unbanUser', { userId: TARGET });
    expect(failed.frame('userUnbanned')).toEqual([{ success: false, userId: TARGET, code: 'unban_not_saved', error: 'The unban was not saved. Try again.' }]);
    expect(failed.db.rows).toEqual([]);
  });

  describe('F15 / F17 (b6 fix round 1): an unban whose mirror was never written can be sent again', () => {
    it('ban sent -> unban saved but its enqueue THROWS -> pressing Unban again queues the unban (no 2nd local write) and closes the note', async () => {
      const w = handlerWorld({ banned: false, master: MIRRORED });
      await w.call('banUser', { userId: TARGET, reason: SENTINEL });
      expect(w.db.rows[0]).toMatchObject({ op: 'ban', status: 'sent' });
      w.db.failInsert = true;
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'enqueue_failed' }]);
      expect(w.db.users.get(TARGET)!.banned).toBe(false);
      expect(w.db.rows).toHaveLength(1);
      // The master is answering again; the admin presses Unban again (the row is already unbanned).
      w.db.failInsert = false;
      const lifted = fetchStub([LIFTED]);
      w.scope.localBanMirrorDeps = () => depsFor(w.db, lifted);
      await w.call('unbanUser', { userId: TARGET, reason: 'second press' });
      expect(w.frame('userUnbanned')[1]).toEqual({ success: true, userId: TARGET, mirror: 'queued' });
      expect(w.unbanWrites).toEqual([TARGET]);                                        // ONE local write, from the first press
      expect(w.db.rows).toHaveLength(2);
      expect(w.db.rows[1]).toMatchObject({ op: 'unban', via: 'unban', master_user_id: 'm-target', actor_master_id: 'm-admin', local_at: null, status: 'sent', master_result: 'lifted' });
      expect(lifted.calls.map((c) => [c.body.op, c.body.via, c.body.masterUserId, c.body.at])).toEqual([['unban', 'unban', 'm-target', null]]);
      await flush();
      const rows = w.db.audits.filter((a) => a.action === 'UNBAN_USER');
      expect(rows[1].details).toEqual({
        targetUserId: TARGET, wasBanned: false, unbanSaved: false, mirrorCatchUp: true, reason: 'second press', mirrorKey: w.db.rows[1].mirror_key, mirror: 'queued',
      });
      const out = lines.filter((l) => l.includes('| UNBAN_USER |')).pop()!;
      expect(out).toContain('"mirrorCatchUp":true');
      expect(out).toContain('"mirror":"queued"');
      expect(out).not.toContain(w.db.rows[1].mirror_key);
      // A third press: the newest sent / pending row is now the unban -> exactly as before.
      await w.call('unbanUser', { userId: TARGET });
      expect(w.frame('userUnbanned')[2]).toEqual({ success: true, userId: TARGET, mirror: 'not_needed' });
      expect(w.db.rows).toHaveLength(2);
      expect([...w.stubbed]).toEqual([]);
    });

    it('the unban goes to the BAN row\'s master id (the account the note is on), not a changed local stamp', async () => {
      const w = handlerWorld({ banned: false, stats: { masterUserId: 'm-restamped' }, master: LIFTED });
      await enqueueMirror(w.db as any, ban(TARGET, { masterUserId: 'm-note-owner' }));
      w.db.rows[0].status = 'sent';
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
      expect(w.db.rows[1]).toMatchObject({ op: 'unban', master_user_id: 'm-note-owner', status: 'sent' });
    });

    it('a pending ban (never sent yet) is followed by the unban, in order', async () => {
      const w = handlerWorld({ banned: false, master: 'throw' });
      await enqueueMirror(w.db as any, ban(TARGET));
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
      expect(w.db.mirrorOf(TARGET).map((r) => [r.op, r.status])).toEqual([['ban', 'pending'], ['unban', 'pending']]);
      expect(w.f.calls.map((c) => c.body.op)).toEqual(['ban']);                     // the unban waits behind its ban
    });

    it('an earlier unban that was never sent (no admin link) is re-queued by a linked admin; an unlinked admin gets actor_not_linked', async () => {
      const w = handlerWorld({ banned: false, master: LIFTED });
      await enqueueMirror(w.db as any, ban(TARGET));
      w.db.rows[0].status = 'sent';
      await enqueueMirror(w.db as any, unban(TARGET, { actorMasterId: null }));
      w.scope.resolveMasterId = async () => null;
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'actor_not_linked' }]);
      w.scope.resolveMasterId = async () => 'm-admin';
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')[1]).toEqual({ success: true, userId: TARGET, mirror: 'queued' });
      expect(w.db.mirrorOf(TARGET).map((r) => [r.op, r.status])).toEqual([['ban', 'sent'], ['unban', 'actor_not_linked'], ['unban', 'actor_not_linked'], ['unban', 'sent']]);
    });

    it('a plain not-banned account answers exactly as before; so does one we cannot check (table not ready / read failed)', async () => {
      const plain = handlerWorld({ banned: false, master: MIRRORED });
      await plain.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(plain.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_needed' }]);
      await flush();
      expect(plain.db.audits.find((a) => a.action === 'UNBAN_USER')!.details).toEqual({
        targetUserId: TARGET, wasBanned: false, unbanSaved: false, reason: SENTINEL, mirrorKey: null, mirror: 'not_needed',
      });
      expect(plain.db.rows).toEqual([]);
      expect(plain.f.calls).toEqual([]);
      // The newest sent row is an unban: the note is closed.
      const closed = handlerWorld({ banned: false, master: MIRRORED });
      await enqueueMirror(closed.db as any, ban(TARGET));
      await enqueueMirror(closed.db as any, unban(TARGET));
      for (const r of closed.db.rows) r.status = 'sent';
      await closed.call('unbanUser', { userId: TARGET });
      expect(closed.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_needed' }]);
      expect(closed.db.rows).toHaveLength(2);
      // Table not ready: no read at all, today's answer.
      const notReady = handlerWorld({ banned: false, ready: false });
      await enqueueMirror(notReady.db as any, ban(TARGET));
      await notReady.call('unbanUser', { userId: TARGET });
      expect(notReady.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_needed' }]);
      expect(notReady.db.rows).toHaveLength(1);
      // The read fails: today's answer, logged without the reason.
      const failing = handlerWorld({ banned: false });
      await enqueueMirror(failing.db as any, ban(TARGET));
      failing.db.failOpenCheck = true;
      await failing.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(failing.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'not_needed' }]);
      expect(lines.some((l) => l.includes('local_ban_mirror_open_check_failed') && l.includes(`"localUserId":${TARGET}`) && l.includes('57014'))).toBe(true);
    });

    it('the catch-up enqueue throws -> enqueue_failed again (and the next press can still catch it up)', async () => {
      const w = handlerWorld({ banned: false, master: LIFTED });
      await enqueueMirror(w.db as any, ban(TARGET));
      w.db.rows[0].status = 'sent';
      w.db.failInsert = true;
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')).toEqual([{ success: true, userId: TARGET, mirror: 'enqueue_failed' }]);
      expect(lines.some((l) => l.includes('local_ban_mirror_enqueue_failed') && l.includes('"op":"unban"') && l.includes('42P01'))).toBe(true);
      w.db.failInsert = false;
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')[1]).toEqual({ success: true, userId: TARGET, mirror: 'queued' });
    });

    it('a system ban (tombstone / retired seed) is still refused before any mirror read', async () => {
      const w = handlerWorld({ banned: true, stats: { mergedInto: 7 } });
      await enqueueMirror(w.db as any, ban(TARGET));
      await w.call('unbanUser', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('userUnbanned')[0]).toMatchObject({ success: false, code: 'system_ban' });
      expect(w.db.rows).toHaveLength(1);
    });
  });

  it('a bad id or a too-long reason is refused with the handler\'s own result event, before any write', async () => {
    const w = handlerWorld({ banned: true });
    for (const ev of ['banUser', 'unbanUser', 'adminIPBan', 'adminKickPlayer', 'adminMirrorLocalBan']) {
      await w.call(ev, { userId: 'abc' });
      await w.call(ev, { userId: TARGET, reason: 'y'.repeat(501) });
    }
    const codes = w.emitted.map(([e, d]) => [e, d.success, d.code]);
    expect(codes).toEqual([
      ['userBanned', false, 'invalid_user'], ['userBanned', false, 'reason_too_long'],
      ['userUnbanned', false, 'invalid_user'], ['userUnbanned', false, 'reason_too_long'],
      ['adminIPBanResult', false, 'invalid_user'], ['adminIPBanResult', false, 'reason_too_long'],
      ['adminKickResult', false, 'invalid_user'], ['adminKickResult', false, 'reason_too_long'],
      ['adminMirrorLocalBanResult', false, 'invalid_user'], ['adminMirrorLocalBanResult', false, 'reason_too_long'],
    ]);
    expect(w.emitted[0][1]).toEqual({ success: false, userId: 'abc', code: 'invalid_user', error: 'Pick a player first.' });
    expect(w.db.order).toEqual([]);
    expect(w.targetSocket.emitted).toEqual([]);
  });

  it('adminIPBan: banSaved + mirror via ip_ban; the IPs and the reason are in the durable row only, never on stdout', async () => {
    const w = handlerWorld({ master: MIRRORED });
    await w.call('adminIPBan', { userId: TARGET, reason: SENTINEL });
    expect(w.frame('adminIPBanResult')).toEqual([{ success: true, userId: TARGET, ipsBanned: 1, awayTournamentEntriesDisqualified: 0, banSaved: true, mirror: 'queued' }]);
    expect(w.targetSocket.emitted).toEqual(['kickedByAdmin']);
    expect(w.db.rows[0]).toMatchObject({ op: 'ban', via: 'ip_ban', status: 'sent' });
    await flush();
    expect(w.db.audits.find((a) => a.action === 'ADMIN_IP_BAN')!.details).toMatchObject({ ips: [IP], reason: SENTINEL, banSaved: true, mirror: 'queued' });
    const out = lines.find((l) => l.includes('| ADMIN_IP_BAN |'))!;
    expect(out).toContain('"ipCount":1');
    expect(lines.filter((l) => l.includes(IP))).toEqual([]);
    const failed = handlerWorld({ banWrite: false });
    await failed.call('adminIPBan', { userId: TARGET });
    expect(failed.frame('adminIPBanResult')).toEqual([{ success: true, userId: TARGET, ipsBanned: 1, awayTournamentEntriesDisqualified: 0, banSaved: false }]);
    expect(failed.db.rows).toEqual([]);
  });

  it('adminKickPlayer: the reason in the durable ADMIN_KICK row only; no mirror (a kick is not a ban)', async () => {
    const w = handlerWorld();
    await w.call('adminKickPlayer', { userId: TARGET, reason: SENTINEL });
    expect(w.frame('adminKickResult')[0]).toMatchObject({ success: true, userId: TARGET, kicked: 1 });
    await flush();
    expect(w.db.audits.find((a) => a.action === 'ADMIN_KICK')!.details).toEqual({ targetUserId: TARGET, tokenRevocation: 'revoked', reason: SENTINEL });
    expect(lines.find((l) => l.includes('| ADMIN_KICK |'))).toContain('{"targetUserId":42,"tokenRevocation":"revoked","reasonGiven":true}');
    expect(w.db.rows).toEqual([]);
  });

  it('F20 (b6 fix round 1): a kick with NO reason stores reason null (never "older .online dashboard"); ban / unban keep NO_REASON_TEXT', async () => {
    for (const reason of [undefined, '', '   ', '\u0000']) {
      const w = handlerWorld();
      await w.call('adminKickPlayer', { userId: TARGET, ...(reason === undefined ? {} : { reason }) });
      expect(w.frame('adminKickResult')[0]).toMatchObject({ success: true, userId: TARGET, kicked: 1 });
      await flush();
      expect(w.db.audits.find((a) => a.action === 'ADMIN_KICK')!.details).toEqual({ targetUserId: TARGET, tokenRevocation: 'revoked', reason: null });
      expect(lines.filter((l) => l.includes('| ADMIN_KICK |')).pop()).toContain('{"targetUserId":42,"tokenRevocation":"revoked","reasonGiven":false}');
      expect(JSON.stringify(w.db.audits)).not.toContain(NO_REASON_TEXT);
    }
    const b = handlerWorld({ master: MIRRORED });
    await b.call('banUser', { userId: TARGET });
    await b.call('unbanUser', { userId: TARGET });
    await flush();
    expect(b.db.audits.find((a) => a.action === 'BAN_USER')!.details.reason).toBe(NO_REASON_TEXT);
    expect(b.db.audits.find((a) => a.action === 'UNBAN_USER')!.details.reason).toBe(NO_REASON_TEXT);
  });

  describe('adminMirrorLocalBan ("Add to main record")', () => {
    it('a required reason; not banned / tombstone / retired / not linked / admin not linked are refused with their codes', async () => {
      const cases: Array<[Parameters<typeof handlerWorld>[0], unknown, string, string]> = [
        [{ banned: true }, undefined, 'reason_required', 'Say why (staff only).'],
        [{ banned: true }, '   ', 'reason_required', 'Say why (staff only).'],
        [{ banned: false }, SENTINEL, 'not_banned', 'This account is not banned on .online.'],
        [{ banned: true, stats: { mergedInto: 3 } }, SENTINEL, 'system_ban', 'This account was closed by an account merge or retired. It stays banned.'],
        [{ banned: true, stats: { adminSeedRetiredAt: '2026-11-26' } }, SENTINEL, 'system_ban', 'This account was closed by an account merge or retired. It stays banned.'],
        [{ banned: true, stats: {} }, SENTINEL, 'not_linked', 'This .online account is not linked to an American Pub Poker account.'],
        [{ banned: true, actorMaster: null }, SENTINEL, 'actor_not_linked', 'Your .online admin session is not linked to your American Pub Poker account. Sign out and back in, then try again.'],
        [{ banned: true, ready: false }, SENTINEL, 'mirror_unavailable', 'Adding to the main record is not available right now. Try again later.'],
      ];
      for (const [o, reason, code, error] of cases) {
        const w = handlerWorld(o);
        await w.call('adminMirrorLocalBan', { userId: TARGET, reason });
        expect(w.frame('adminMirrorLocalBanResult')).toEqual([{ success: false, userId: TARGET, code, error }]);
        expect(w.db.rows).toEqual([]);
      }
    });

    it('queues a backfill row (at: null) with the pressing admin as the actor; a LOCAL_BAN_MIRROR_BACKFILL durable row; a second press -> already_mirrored', async () => {
      const w = handlerWorld({ banned: true, master: MIRRORED });
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: SENTINEL });
      expect(w.frame('adminMirrorLocalBanResult')).toEqual([{ success: true, userId: TARGET, mirror: 'queued' }]);
      expect(w.f.calls[0].body).toMatchObject({ op: 'ban', via: 'backfill', localUserId: TARGET, masterUserId: 'm-target', actorMasterId: 'm-admin', reason: SENTINEL, at: null });
      await flush();
      expect(w.db.audits.find((a) => a.action === 'LOCAL_BAN_MIRROR_BACKFILL')!.details).toMatchObject({ targetUserId: TARGET, reason: SENTINEL, mirrorKey: w.db.rows[0].mirror_key });
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: 'again' });
      expect(w.frame('adminMirrorLocalBanResult')[1]).toEqual({ success: false, userId: TARGET, code: 'already_mirrored', error: 'It is already on their main record.' });
      expect(w.db.rows).toHaveLength(1);
    });

    it('allowed again after the latest row is an unban, or was refused by the master', async () => {
      const w = handlerWorld({ banned: true, master: { status: 403, body: { code: 'actor_not_site_admin', message: 'actor_not_site_admin' } } });
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: 'first' });
      expect(w.db.rows[0].status).toBe('refused');
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: 'second' });
      expect(w.frame('adminMirrorLocalBanResult').map((d) => d.success)).toEqual([true, true]);
      expect(w.db.rows).toHaveLength(2);
      // The newest row an unban (pending): a new backfill is accepted too.
      await enqueueMirror(w.db as any, unban(TARGET, { masterUserId: null }));
      await w.call('adminMirrorLocalBan', { userId: TARGET, reason: 'third' });
      expect(w.frame('adminMirrorLocalBanResult')[2]).toMatchObject({ success: true });
    });
  });

  it('wiring (source): DURABLE_AUDIT_ACTIONS has LOCAL_BAN_MIRROR_BACKFILL (not UNBAN_REFUSED_SYSTEM_BAN); boot creates the table and ALWAYS schedules the tick (F14)', () => {
    const durable = SRC.slice(SRC.indexOf('const DURABLE_AUDIT_ACTIONS = new Set(['), SRC.indexOf(']);', SRC.indexOf('const DURABLE_AUDIT_ACTIONS = new Set([')));
    expect(durable).toContain("'LOCAL_BAN_MIRROR_BACKFILL'");
    expect(durable).not.toContain('UNBAN_REFUSED_SYSTEM_BAN');
    for (const a of ["'BAN_USER'", "'UNBAN_USER'", "'ADMIN_IP_BAN'", "'ADMIN_KICK'"]) expect(durable).toContain(a);
    const boot = SRC.slice(SRC.indexOf('await ensureMasterMergeFoldTable(getPool());'), SRC.indexOf('ensureMasterStatusColumns(getPool())'));
    expect(boot).toContain('try { await ensureLocalBanMirrorTable(getPool()); localBanMirrorReady = true; } catch (e: any) {');
    expect(boot).toContain("[local-ban-mirror] table create failed (bans still work; the 60 s tick retries it):");
    expect(boot).not.toContain('mirrors wait for the next boot');
    // b6 fix round 1 (F14): the interval + the first drain are scheduled whether or not the boot
    // DDL succeeded (no `if (localBanMirrorReady)` gate); the tick retries the DDL and marks ready.
    expect(boot).not.toContain('if (localBanMirrorReady) {');
    const tickAt = boot.indexOf('const localBanMirrorTick = createLocalBanMirrorTick({');
    expect(tickAt).toBeGreaterThan(boot.indexOf('localBanMirrorReady = true; } catch'));
    const tickSrc = boot.slice(tickAt, boot.indexOf('});', tickAt));
    expect(tickSrc).toContain('isReady: () => localBanMirrorReady,');
    expect(tickSrc).toContain('ensure: () => ensureLocalBanMirrorTable(getPool()),');
    expect(tickSrc).toContain('markReady: () => { localBanMirrorReady = true; },');
    expect(tickSrc).toContain('drain: () => drainLocalBanMirrors(localBanMirrorDeps()),');
    expect(boot).toContain('setInterval(() => { void localBanMirrorTick(); }, 60_000).unref?.();');
    expect(boot).toContain('const firstDrain = setTimeout(() => { void localBanMirrorTick(); }, 30_000);');
    // The interval is not nested in any block (it sits at the boot function's own indentation).
    expect(boot).toContain('\n  setInterval(() => { void localBanMirrorTick(); }, 60_000)');
    // The stale "Add to main record catches it up" claim for an unban is gone (F17).
    const decl = SRC.slice(SRC.indexOf('// 2026-12-11 (player discipline step 9, P9-SPEC.md 5.2) — the local-ban mirror outbox.'), SRC.indexOf('let localBanMirrorReady = false;'));
    expect(decl).toContain('Only a BAN is caught up by the dashboard\'s "Add to');
    expect(decl).not.toContain('"Add to main record" catches it up later');
    // b6 fix round 2 (G04): the dashboard shows Unban only on a row listed as banned, so the F15
    // catch-up is described as reachable only from an out-of-date list, and the admin app as the
    // normal way to close a note an unban left open (no "press Unban again" promise).
    const declText = decl.replace(/\s*\n\s*\/\/\s*/g, ' ');
    expect(declText).toContain('staff close it in the admin app (lift or void the note there)');
    expect(declText).toContain('so that happens only from an out-of-date list');
    expect(declText).not.toContain('An UNBAN is caught up by pressing Unban again');
    expect(SRC).not.toContain('mirrors wait for the next boot');
    // /api/health gains localBanMirror (counters, no ids); adminStats gains localBanMirrors only once ready.
    expect(SRC).toContain("localBanMirror: healthSection('localBanMirror', () => ({");
    const stats = handlerSrc('getAdminStats', '\n  });\n');
    expect(stats).toContain('if (localBanMirrorReady) {');
    expect(stats).toContain('...(localBanMirrors ? { localBanMirrors } : {}),');
    // The chip-velocity auto-ban is unchanged and not mirrored (no admin actor).
    const auto = SRC.slice(SRC.indexOf("'AUTO_BAN_CHIP_VELOCITY'") - 1500, SRC.indexOf("'AUTO_BAN_CHIP_VELOCITY'") + 400);
    expect(auto).not.toContain('enqueueMirror');
  });
});

// ---------------------------------------------------------------------------
// The real SQL on PGlite
// ---------------------------------------------------------------------------

let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
/** PGlite's dynamic import() of node built-ins needs jest's ESM sandbox (node --experimental-vm-modules). */
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;
if (PGlite && !VM_MODULES) {
  // eslint-disable-next-line no-console
  console.info('[localBanMirror.test] PGLITE_PATH is set but node runs without --experimental-vm-modules: the PGlite suite is SKIPPED');
}

function adapter(db: any): any {
  const query = async (text: string, params?: unknown[]) => {
    const r = await db.query(text, params ?? []);
    return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  return { query };
}

describeDb('the outbox on Postgres (PGlite)', () => {
  jest.setTimeout(120_000);
  let db: any;
  let pool: any;
  beforeEach(async () => {
    db = new PGlite();
    pool = adapter(db);
    await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT, banned BOOLEAN DEFAULT FALSE, stats TEXT DEFAULT '{}')`);
    await ensureLocalBanMirrorTable(pool);
    await ensureLocalBanMirrorTable(pool);                                    // twice: idempotent
  });
  afterEach(async () => { await db.close(); });

  it('the table: created twice without error; its CHECKs refuse a bad op / via / status; mirror_key is unique', async () => {
    const ins = (k: string, op: string, via: string, status = 'pending') => pool.query(
      `INSERT INTO local_ban_mirrors (mirror_key, op, via, local_user_id, reason, status) VALUES ($1, $2, $3, 7, 'r', $4)`, [k, op, via, status]);
    await ins('k-00000001', 'ban', 'ban');
    await expect(ins('k-00000002', 'bogus', 'ban')).rejects.toThrow();
    await expect(ins('k-00000003', 'ban', 'bogus')).rejects.toThrow();
    await expect(ins('k-00000004', 'ban', 'ban', 'bogus')).rejects.toThrow();
    await expect(ins('k-00000001', 'ban', 'ban')).rejects.toThrow();
    const idx = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'local_ban_mirrors' ORDER BY indexname`);
    expect(idx.rows.map((r: any) => r.indexname)).toEqual(expect.arrayContaining(['idx_local_ban_mirrors_pending', 'idx_local_ban_mirrors_user']));
  });

  it('readBanState on real rows', async () => {
    await pool.query(`INSERT INTO users (id, username, banned, stats) VALUES (1, 'a', TRUE, $1), (2, 'b', TRUE, $2), (3, 'c', FALSE, $3)`,
      [JSON.stringify({ masterUserId: 'm-1' }), JSON.stringify({ mergedInto: 1 }), JSON.stringify({ masterUserId: 'm-3' })]);
    expect(await readBanState(pool, 1)).toEqual({ exists: true, banned: true, kind: 'ban', masterUserId: 'm-1' });
    expect(await readBanState(pool, 2)).toMatchObject({ banned: true, kind: 'merged', masterUserId: null });
    expect(await readBanState(pool, 3)).toEqual({ exists: true, banned: false, kind: null, masterUserId: 'm-3' });
    expect(await readBanState(pool, 4)).toMatchObject({ exists: false });
  });

  it('enqueue -> drain on the real SQL: per-account order, the retry wait, the lease, sent recorded, the latest per account', async () => {
    await enqueueMirror(pool, ban(7));
    await enqueueMirror(pool, unban(7));
    await enqueueMirror(pool, ban(8));
    await enqueueMirror(pool, ban(9, { masterUserId: null }));
    const down = fetchStub([NOT_READY]);
    await drainLocalBanMirrorsOnce(depsFor(pool, down));
    expect(down.calls.map((c) => [c.body.localUserId, c.body.op])).toEqual([[7, 'ban'], [8, 'ban']]);
    const waits = await pool.query(`SELECT local_user_id, op, status, attempts, last_error,
        EXTRACT(EPOCH FROM (next_attempt_at - NOW()))::int AS wait_s FROM local_ban_mirrors ORDER BY id`);
    expect(waits.rows.map((r: any) => [r.local_user_id, r.op, r.status, r.attempts, r.last_error])).toEqual([
      [7, 'ban', 'pending', 1, 'discipline_not_ready'], [7, 'unban', 'pending', 0, null], [8, 'ban', 'pending', 1, 'discipline_not_ready'], [9, 'ban', 'not_linked', 0, null],
    ]);
    expect(waits.rows[0].wait_s).toBeGreaterThan(3500);
    expect(waits.rows[0].wait_s).toBeLessThanOrEqual(3600);
    // Nothing due: nothing sent.
    const quiet = fetchStub([MIRRORED]);
    await drainLocalBanMirrorsOnce(depsFor(pool, quiet));
    expect(quiet.calls).toEqual([]);
    // Due: two drains at once (the lease) and the multi-pass order (ban 7 before unban 7).
    await pool.query(`UPDATE local_ban_mirrors SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE status = 'pending'`);
    const up = fetchStub([MIRRORED]);
    await Promise.all([drainLocalBanMirrorsOnce(depsFor(pool, up)), drainLocalBanMirrorsOnce(depsFor(pool, up))]);
    expect(up.calls.map((c) => [c.body.localUserId, c.body.op]).sort()).toEqual([[7, 'ban'], [8, 'ban']]);
    await drainLocalBanMirrors(depsFor(pool, up));
    expect(up.calls.map((c) => [c.body.localUserId, c.body.op])).toContainEqual([7, 'unban']);
    expect(up.calls).toHaveLength(3);
    const sent = await pool.query(`SELECT op, status, attempts, master_result, master_action_id, sent_at IS NOT NULL AS has_sent FROM local_ban_mirrors WHERE local_user_id = 7 ORDER BY id`);
    expect(sent.rows).toEqual([
      { op: 'ban', status: 'sent', attempts: 2, master_result: 'mirrored', master_action_id: 'act-0001', has_sent: true },
      { op: 'unban', status: 'sent', attempts: 1, master_result: 'mirrored', master_action_id: 'act-0001', has_sent: true },
    ]);
    const all = await latestMirrorByUser(pool);
    expect(all['7']).toMatchObject({ op: 'unban', status: 'sent', code: 'mirrored', noteOpen: false });
    expect(all['8']).toMatchObject({ op: 'ban', status: 'sent', noteOpen: true });
    expect(all['9']).toMatchObject({ op: 'ban', status: 'not_linked', code: null, noteOpen: false });
    expect(await latestMirrorOf(pool, 8)).toEqual({ op: 'ban', status: 'sent' });
    // F17: an unban row that is never sent leaves account 8's note open; a queued one closes it.
    await enqueueMirror(pool, unban(8, { actorMasterId: null }));
    expect((await latestMirrorByUser(pool))['8']).toMatchObject({ op: 'unban', status: 'actor_not_linked', noteOpen: true });
    await enqueueMirror(pool, unban(8));
    expect((await latestMirrorByUser(pool))['8']).toMatchObject({ op: 'unban', status: 'pending', noteOpen: false });
  });

  it('F16: `failures` is added to a table made BEFORE it (additive, idempotent, existing rows 0); waits leave it, failures count', async () => {
    // A table in the pre-fix shape (no `failures`) with a pending row, as an earlier boot left it.
    await pool.query('DROP TABLE local_ban_mirrors');
    await pool.query(`CREATE TABLE local_ban_mirrors (
      id BIGSERIAL PRIMARY KEY, mirror_key TEXT NOT NULL UNIQUE, op TEXT NOT NULL, via TEXT NOT NULL, local_user_id INTEGER NOT NULL,
      master_user_id TEXT, actor_local_user_id INTEGER, actor_master_id TEXT, reason TEXT NOT NULL, local_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT, master_result TEXT, master_action_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sent_at TIMESTAMPTZ)`);
    await pool.query(`INSERT INTO local_ban_mirrors (mirror_key, op, via, local_user_id, master_user_id, actor_master_id, reason, attempts)
      VALUES ('k-old-0001', 'ban', 'ban', 7, 'm-7', 'm-admin', 'r', 4)`);
    await ensureLocalBanMirrorTable(pool);
    await ensureLocalBanMirrorTable(pool);
    const col = await pool.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'local_ban_mirrors' AND column_name = 'failures'`);
    expect(col.rows).toEqual([{ data_type: 'integer', is_nullable: 'NO', column_default: '0' }]);
    expect((await pool.query('SELECT attempts, failures FROM local_ban_mirrors')).rows).toEqual([{ attempts: 4, failures: 0 }]);
    // The old row (4 attempts, all of them hourly waits) times out once: the FIRST rung, 1 minute.
    await drainLocalBanMirrorsOnce(depsFor(pool, fetchStub(['abort'])));
    const after = async () => (await pool.query(`SELECT attempts, failures, last_error,
      ROUND(EXTRACT(EPOCH FROM (next_attempt_at - NOW())) / 60)::int AS wait_min FROM local_ban_mirrors`)).rows[0];
    expect(await after()).toEqual({ attempts: 5, failures: 1, last_error: 'timeout', wait_min: 1 });
    await pool.query(`UPDATE local_ban_mirrors SET next_attempt_at = NOW() - INTERVAL '1 second'`);
    await drainLocalBanMirrorsOnce(depsFor(pool, fetchStub([NOT_READY])));
    expect(await after()).toEqual({ attempts: 6, failures: 1, last_error: 'discipline_not_ready', wait_min: 60 });
    await pool.query(`UPDATE local_ban_mirrors SET next_attempt_at = NOW() - INTERVAL '1 second'`);
    await drainLocalBanMirrorsOnce(depsFor(pool, fetchStub(['throw'])));
    expect(await after()).toEqual({ attempts: 7, failures: 2, last_error: 'network_error', wait_min: 5 });
    await pool.query(`UPDATE local_ban_mirrors SET next_attempt_at = NOW() - INTERVAL '1 second'`);
    await drainLocalBanMirrorsOnce(depsFor(pool, fetchStub([MIRRORED])));
    expect((await pool.query('SELECT status, attempts, failures FROM local_ban_mirrors')).rows).toEqual([{ status: 'sent', attempts: 8, failures: 2 }]);
  });

  it('F15: openBanMirrorOf on the real SQL (the newest pending / sent row, when it is a ban)', async () => {
    expect(await openBanMirrorOf(pool, 7)).toBeNull();
    await enqueueMirror(pool, ban(7, { masterUserId: 'm-note' }));
    await drainLocalBanMirrorsOnce(depsFor(pool, fetchStub([MIRRORED])));
    expect(await openBanMirrorOf(pool, 7)).toEqual({ masterUserId: 'm-note' });
    await enqueueMirror(pool, unban(7, { actorMasterId: null }));
    expect(await openBanMirrorOf(pool, 7)).toEqual({ masterUserId: 'm-note' });
    await enqueueMirror(pool, unban(7));
    expect(await openBanMirrorOf(pool, 7)).toBeNull();
    await enqueueMirror(pool, ban(8, { masterUserId: null }));
    expect(await openBanMirrorOf(pool, 8)).toBeNull();
  });
});
