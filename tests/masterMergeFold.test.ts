/**
 * 2026-11-14 - duplicate accounts build, lane online-fold (L3-6 / L5-4;
 * workspace CONTRACT 3.8 and the section 6 "poker-server" test plan):
 * POST /api/internal/master-merge folds a master merge into the .online rows.
 *
 * Pure parts always run, and so do the index.ts parts (the real
 * localAccountsBusyForFold / afterMasterMergeFold sliced out of src/index.ts).
 * The DB parts run the REAL fold SQL on PGlite (Postgres 17 in WASM) and SKIP
 * unless BOTH PGLITE_PATH (the @electric-sql/pglite package dir) is set AND
 * node runs with --experimental-vm-modules (PGlite loads node built-ins with a
 * dynamic import(), which jest's module sandbox only allows with that flag):
 *   PGLITE_PATH=.../@electric-sql/pglite node --experimental-vm-modules node_modules/jest/bin/jest.js tests/masterMergeFold.test.ts
 */
import crypto from 'crypto';
import vm from 'vm';
import { fnSrc, load, SRC } from './helpers/indexSource';
import {
  foldKeyMatches, parseFoldRequest, canonicalMasterId, canonicalMergeId, fetchMasterArchived, handleMasterMergeFold,
  adaptPlanForMasterFold, ensureMasterMergeFoldTable, masterMergeFoldStats, MIN_FOLD_KEY_LENGTH,
  type MasterMergeFoldDeps, type MasterArchivedAnswer,
} from '../src/auth/masterMergeFold';
import {
  planAccountMerge, identityStampPatch, findLocalUserByMasterId, ensureMergeTables, installMergedCreditRedirect,
  runAccountMerge, identityResolverStats, REPOINT_SPECS, writeMergePlan, type LocalUserRow,
} from '../src/auth/accountMerge';
import { initEconomyTables } from '../src/economy/schema';
import { planBackfill } from '../scripts/backfill-master-merges';

// The module logs every refusal / fold ([master-merge-fold], [identity], [AntiCheat]); keep the output readable.
beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterAll(() => { jest.restoreAllMocks(); });

const KEY = 'k'.repeat(40);
const L = '11111111-1111-4111-8111-111111111111';
const K = '22222222-2222-4222-8222-222222222222';
const J = '33333333-3333-4333-8333-333333333333';
const MERGE1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fakeDeps(over: Partial<MasterMergeFoldDeps> = {}): MasterMergeFoldDeps {
  return {
    pool: { query: async () => { throw new Error('no db in this test'); }, connect: async () => { throw new Error('no db'); } } as any,
    foldKey: () => KEY,
    askArchived: async () => ({ archived: true, reason: 'ok' }),
    busyReason: () => null,
    audit: () => {},
    chipAlertThreshold: 1_000_000,
    log: () => {},
    ...over,
  };
}

describe('X-Merge-Fold-Key - constant time, fails closed', () => {
  it('matches only the configured key', () => {
    expect(foldKeyMatches(KEY, KEY)).toBe(true);
    expect(foldKeyMatches(KEY + 'x', KEY)).toBe(false);
    expect(foldKeyMatches('', KEY)).toBe(false);
    expect(foldKeyMatches(undefined, KEY)).toBe(false);
    expect(foldKeyMatches(['a'], KEY)).toBe(false);
  });
  it('an unset or short server key never matches anything (not even an empty header)', () => {
    expect(foldKeyMatches('', '')).toBe(false);
    expect(foldKeyMatches(undefined, undefined)).toBe(false);
    const short = 's'.repeat(MIN_FOLD_KEY_LENGTH - 1);
    expect(foldKeyMatches(short, short)).toBe(false);
  });
  it('compares with crypto.timingSafeEqual on equal-length buffers', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    try {
      foldKeyMatches('short-wrong', KEY);
      expect(spy).toHaveBeenCalledTimes(1);
      const [a, b] = spy.mock.calls[0] as unknown as [Buffer, Buffer];
      expect(a.length).toBe(b.length);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the route refuses before touching the database', () => {
  const body = { mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-11-14T10:00:00Z' };
  it('403 forbidden for a missing or wrong key', async () => {
    const a = await handleMasterMergeFold(fakeDeps(), {}, body);
    expect(a).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    const b = await handleMasterMergeFold(fakeDeps(), { 'x-merge-fold-key': 'nope' }, body);
    expect(b.status).toBe(403);
  });
  it('403 forbidden when MASTER_MERGE_FOLD_KEY is unset - fails closed', async () => {
    const before = masterMergeFoldStats.keyUnsetRefusals;
    const a = await handleMasterMergeFold(fakeDeps({ foldKey: () => undefined }), { 'x-merge-fold-key': '' }, body);
    expect(a.status).toBe(403);
    const b = await handleMasterMergeFold(fakeDeps({ foldKey: () => '' }), { 'x-merge-fold-key': KEY }, body);
    expect(b.status).toBe(403);
    expect(masterMergeFoldStats.keyUnsetRefusals).toBe(before + 2);
  });
  it('400 bad_request for a malformed body', async () => {
    const h = { 'x-merge-fold-key': KEY };
    for (const bad of [null, [], {}, { ...body, mergeId: 'x' }, { ...body, loserMasterId: K }, { ...body, keeperMasterId: 'bob' }, { ...body, mergedAt: 'yesterday' }]) {
      const a = await handleMasterMergeFold(fakeDeps(), h, bad);
      expect(a).toEqual({ status: 400, body: { success: false, error: 'bad_request' } });
    }
  });
});

describe('parseFoldRequest', () => {
  it('canonicalizes the master ids (one spelling: lower-case, hyphenated)', () => {
    const r = parseFoldRequest({ mergeId: MERGE1.toUpperCase(), loserMasterId: L.replace(/-/g, ''), keeperMasterId: K.toUpperCase() });
    expect(r).toEqual({ mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: null });
    expect(canonicalMasterId(' ' + K + ' ')).toBe(K);
  });
  it('accepts the backfill ids audit:<id> and an ISO mergedAt', () => {
    expect(canonicalMergeId('audit:12345')).toBe('audit:12345');
    expect(canonicalMergeId('audit:')).toBeNull();
    expect(canonicalMergeId('audit:1;drop')).toBeNull();
    const r = parseFoldRequest({ mergeId: 'audit:77', loserMasterId: L, keeperMasterId: K, mergedAt: '2026-05-01T00:00:00Z' });
    expect(r?.mergedAt).toBe('2026-05-01T00:00:00.000Z');
  });
});

describe("fetchMasterArchived - the master's own record of the loser", () => {
  const ok = (body: unknown, status = 200) => async (_u: any, _i?: any) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as any;
  it('sends X-Auth-Server-Key and reads data.archived', async () => {
    const seen: any[] = [];
    const f = async (u: any, i: any) => { seen.push([u, i]); return ok({ success: true, data: { id: L, archived: true } })(u, i); };
    const a = await fetchMasterArchived(L, { baseUrl: 'https://m.example.com/poker-api/', bypassKey: 'bk', fetchImpl: f as any });
    expect(a).toEqual({ archived: true, reason: 'ok' });
    expect(seen[0][0]).toBe(`https://m.example.com/poker-api/users/${L}/me`);
    expect(seen[0][1].headers['X-Auth-Server-Key']).toBe('bk');
  });
  it('false only when the master SAYS so (archived:false or no such account)', async () => {
    expect((await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: 'bk', fetchImpl: ok({ data: { archived: false } }) as any })).archived).toBe(false);
    expect((await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: 'bk', fetchImpl: ok({}, 404) as any })).archived).toBe(false);
  });
  it('null (could not tell) without the field, on an error status, a network failure, or no bypass key', async () => {
    expect((await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: 'bk', fetchImpl: ok({ data: { roles: [] } }) as any })).archived).toBeNull();
    expect((await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: 'bk', fetchImpl: ok({}, 503) as any })).archived).toBeNull();
    expect((await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: 'bk', fetchImpl: (async () => { throw new Error('down'); }) as any })).archived).toBeNull();
    let called = false;
    const r = await fetchMasterArchived(L, { baseUrl: 'u', bypassKey: '', fetchImpl: (async () => { called = true; return ok({})(0); }) as any });
    expect(r).toEqual({ archived: null, reason: 'bypass_key_unset' });
    expect(called).toBe(false);
  });
});

function row(over: Partial<LocalUserRow> & { id: number }): LocalUserRow {
  return {
    username: `u${over.id}`, display_name: `U${over.id}`, chips: 50_000, stars: 0, level: 1, xp: 0,
    stats: '{}', achievements: '[]', is_admin: false, banned: false, token_version: 0, created_at: '2026-05-01T00:00:00.000Z',
    login_streak: 0, last_login_claim_date: null, scratch_cards_available: 0, hands_since_last_scratch: 0, customization: {}, preferences: {},
    ...over,
  };
}

describe('the plan for a fold of TWO master accounts', () => {
  const keeper = row({ id: 10, stats: JSON.stringify({ masterUserId: K, masterUsername: 'keeper.slug', accountMergedFrom: [3] }), lastHandAt: 1 } as any);
  const loser = row({
    id: 20, is_admin: true, chips: 900, level: 7,
    stats: JSON.stringify({ masterUserId: L, masterUsername: 'loser.slug', masterPhone: '3035550100', lastHandAt: 99 }),
  });
  it('planAccountMerge keeps the named survivor (the keeper), not the most recently played row', () => {
    expect(planAccountMerge(K, [keeper, loser], '2026-11-14T00:00:00.000Z').survivorId).toBe(20);
    expect(planAccountMerge(K, [keeper, loser], '2026-11-14T00:00:00.000Z', { survivorId: 10 }).survivorId).toBe(10);
  });
  it('never carries is_admin or the loser identity stamps; keeps earlier merge records; names the loser master on the tombstone', () => {
    const raw = planAccountMerge(K, [keeper, loser], '2026-11-14T00:00:00.000Z', { survivorId: 10 });
    expect(raw.survivor.is_admin).toBe(true); // the boot merge rule (one person's rows) ORs it
    const p = adaptPlanForMasterFold(raw, { mergeId: MERGE1, loserMasterId: L, targetMasterId: K, keeperRows: [keeper], loserRows: [loser], nowIso: '2026-11-14T00:00:00.000Z' });
    expect(p.survivor.is_admin).toBe(false);
    const s = JSON.parse(p.survivor.stats);
    expect(s.masterUserId).toBe(K);
    expect(s.masterUsername).toBe('keeper.slug');
    expect(s.masterPhone).toBeUndefined();
    expect(s.accountMergedFrom).toEqual([3, 20]);
    expect(s.masterMergeFoldIds).toEqual([MERGE1]);
    const t = JSON.parse(p.tombstones[0].stats);
    expect(t.mergedInto).toBe(10);
    expect(t.mergedFromMasterUserId).toBe(L);
    expect(t.masterMergeId).toBe(MERGE1);
    expect(t.masterUserId).toBeUndefined();
  });
});

describe('writeMergePlan - the fold credits the survivor with ADDITIVE SQL (chip rules)', () => {
  const keeper = row({ id: 10, chips: 100, stars: 1, stats: JSON.stringify({ masterUserId: K }) });
  const loser = row({ id: 20, chips: 900, stars: 2, scratch_cards_available: 3, stats: JSON.stringify({ masterUserId: L }) });
  const plan = planAccountMerge(K, [keeper, loser], '2026-11-14T00:00:00.000Z', { survivorId: 10 });
  const capture = () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return { calls, client: { query: async (sql: string, params: unknown[]) => { calls.push({ sql: sql.replace(/\s+/g, ' '), params }); return { rows: [], rowCount: 1 }; } } as any };
  };
  it('additive: chips = chips + the retired rows; the tombstone is zeroed first', async () => {
    const c = capture();
    await writeMergePlan(c.client, plan, { additive: { chips: 900, stars: 2, scratch: 3 } });
    expect(c.calls[0].sql).toContain('chips = 0');
    expect(c.calls[0].params[0]).toBe(20);
    expect(c.calls[1].sql).toContain('chips = chips + $2, stars = COALESCE(stars, 0) + $3, scratch_cards_available = COALESCE(scratch_cards_available, 0) + $4');
    expect(c.calls[1].params.slice(0, 4)).toEqual([10, 900, 2, 3]);
  });
  it('the boot merge (no option) keeps its absolute totals', async () => {
    const c = capture();
    await writeMergePlan(c.client, plan);
    expect(c.calls[1].sql).toContain('SET chips = $2, stars = $3, scratch_cards_available = $4,');
    expect(c.calls[1].params.slice(0, 4)).toEqual([10, 1000, 3, 3]);
  });
});

describe('identityStampPatch never re-keys a row another master owns', () => {
  it('a followed (folded) row keeps its owner', () => {
    expect(identityStampPatch(JSON.stringify({ masterUserId: K }), { masterUserId: L, masterUsername: 'x' })).toBeNull();
  });
  it('unchanged for the row of the same master', () => {
    expect(identityStampPatch(JSON.stringify({ masterUserId: K }), { masterUserId: K, masterUsername: 'x' })).toEqual({ masterUsername: 'x' });
    expect(identityStampPatch('{}', { masterUserId: K })).toEqual({ masterUserId: K });
  });
});

describe('REPOINT_SPECS covers the economy ledgers (else every fold refuses on an unknown FK)', () => {
  it('lists user_achievements and user_battle_pass_premium', () => {
    const keys = REPOINT_SPECS.map((s) => `${s.table}.${s.col}`);
    expect(keys).toContain('user_achievements.user_id');
    expect(keys).toContain('user_battle_pass_premium.user_id');
  });
});

describe('backfill planner (scripts/backfill-master-merges.ts, file only)', () => {
  it('orders by mergedAt, then mergeId; drops malformed and repeated lines', () => {
    const lines = [
      JSON.stringify({ mergeId: 'audit:9', loserMasterId: K, keeperMasterId: J, mergedAt: '2026-09-01T00:00:00Z' }),
      '',
      '# a comment',
      JSON.stringify({ mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-06-01T00:00:00Z' }),
      'not json',
      JSON.stringify({ mergeId: 'audit:9', loserMasterId: K, keeperMasterId: J, mergedAt: '2026-09-01T00:00:00Z' }),
      JSON.stringify({ mergeId: 'audit:3', loserMasterId: L, keeperMasterId: L, mergedAt: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ mergeId: 'audit:4', loserMasterId: J, keeperMasterId: K }),
      JSON.stringify({ mergeId: 'audit:1', loserMasterId: J, keeperMasterId: L, mergedAt: '2026-05-31T23:59:59Z' }),
      JSON.stringify({ mergeId: 'audit:8', loserMasterId: K, keeperMasterId: L, mergedAt: '2026-06-01T00:00:00Z' }),
    ].join('\n');
    const p = planBackfill(lines);
    // oldest first; the same instant by merge id ('aaaaaaaa-...' < 'audit:8')
    expect(p.ordered.map((m) => m.mergeId)).toEqual(['audit:1', MERGE1, 'audit:8', 'audit:9']);
    expect(p.ordered[1]).toEqual({ mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-06-01T00:00:00.000Z' });
    expect(p.rejected.map((r) => r.reason)).toEqual(['not_json', 'duplicate_merge_id', 'invalid', 'no_merged_at']);
  });
});

// ---------------------------------------------------------------------------
// The REAL index.ts wiring (sliced out of src/index.ts)
// ---------------------------------------------------------------------------

describe('index.ts wiring', () => {
  it('registers the route, the durable audit action, the boot DDL and the health section', () => {
    expect(SRC).toContain('app.post(MASTER_MERGE_FOLD_ROUTE, async (req, res) => {');
    const durable = SRC.slice(SRC.indexOf('const DURABLE_AUDIT_ACTIONS = new Set(['), SRC.indexOf(']);', SRC.indexOf('const DURABLE_AUDIT_ACTIONS = new Set([')));
    expect(durable).toContain("'MASTER_MERGE_FOLD'");
    expect(SRC).toContain('await ensureMasterMergeFoldTable(getPool());');
    expect(SRC).toContain("masterMergeFold: healthSection('masterMergeFold'");
    // the key is read from its OWN env var, never INTERNAL_NOTIFY_TOKEN
    const deps = SRC.slice(SRC.indexOf('const masterMergeFoldDeps: MasterMergeFoldDeps = {'), SRC.indexOf('app.post(MASTER_MERGE_FOLD_ROUTE'));
    expect(deps).toContain('foldKey: () => process.env.MASTER_MERGE_FOLD_KEY');
    expect(deps).not.toContain('INTERNAL_NOTIFY_TOKEN');
    expect(deps).toContain("bypassKey: process.env.AUTH_SERVER_BYPASS_KEY || ''");
  });

  describe('localAccountsBusyForFold - why a fold waits (409 player_seated)', () => {
    function world() {
      const tables = new Map<string, any>();
      const tournaments = new Map<string, any>();
      const scope: Record<string, unknown> = {
        reservedSeats: new Map<number, unknown>(),
        pendingSeatRemovalAfterHand: new Map<string, Map<number, any>>(),
        authSessions: new Map<string, any>(),
        playerSessions: new Map<string, any>(),
        multiTableSessions: new Map<string, any[]>(),
        tableManager: { getAllTableIds: () => Array.from(tables.keys()), getTable: (id: string) => tables.get(id) },
        tournamentManager: {
          tournaments,
          tournamentIdsWithStatus: (status: string): string[] =>
            Array.from(tournaments.entries()).filter(([, t]) => t.status === status).map(([id]) => id),
          getTournament: (id: string) => tournaments.get(id),
        },
        qualifierTournaments: new Map<string, any>(),
      };
      const { exports, stubbed } = load(fnSrc('function localAccountsBusyForFold('), scope, 'localAccountsBusyForFold');
      return { scope, tables, busy: exports as (ids: number[], masters: string[]) => string | null, stubbed };
    }
    it('nothing in play: null (and nothing it relies on was stubbed)', () => {
      const w = world();
      expect(w.busy([7, 8], [L, K])).toBeNull();
      expect(Array.from(w.stubbed)).toEqual([]);
    });
    it('a reserved seat, a live session seat, an extra-table seat, a stamped cash seat, a seat leaving after the hand', () => {
      let w = world();
      (w.scope.reservedSeats as Map<number, unknown>).set(8, {});
      expect(w.busy([7, 8], [])).toBe('reserved_seat');
      w = world();
      (w.scope.authSessions as Map<string, any>).set('s1', { userId: 7 });
      expect(w.busy([7], [])).toBeNull(); // signed in, not seated: the fold runs (the session is refreshed after)
      (w.scope.playerSessions as Map<string, any>).set('s1', { tableId: 't', seatIndex: 0 });
      expect(w.busy([7], [])).toBe('seated');
      w = world();
      (w.scope.authSessions as Map<string, any>).set('s2', { userId: 8 });
      (w.scope.multiTableSessions as Map<string, any[]>).set('s2', [{ tableId: 't2', seatIndex: 1 }]);
      expect(w.busy([8], [])).toBe('seated');
      w = world();
      w.tables.set('t3', { seats: [{ state: 'occupied', isAI: true, playerId: 'user_9' }, { state: 'empty', playerId: 'user_9' }] });
      expect(w.busy([9], [])).toBeNull();
      w.tables.set('t4', { seats: [null, { state: 'occupied', isAI: false, playerId: 'user_9' }] });
      expect(w.busy([9], [])).toBe('seated');
      w = world();
      (w.scope.pendingSeatRemovalAfterHand as Map<string, Map<number, any>>).set('t5', new Map([[2, { userId: 11, username: 'x' }]]));
      expect(w.busy([12], [])).toBeNull();
      expect(w.busy([11], [])).toBe('seated'); // left mid-hand: the pot is credited at the hand's end
    });
    it('a tournament registration / an alive entrant (by local id or master id) and a qualifier registrant', () => {
      const w = world();
      const tm = w.scope.tournamentManager as any;
      tm.tournaments.set('a', { status: 'running', players: [{ userId: 7, eliminated: true }] });
      tm.tournaments.set('b', { status: 'finished', players: [{ userId: 7, eliminated: false }] });
      expect(w.busy([7], [L])).toBeNull();
      tm.tournaments.set('c', { status: 'registering', players: [{ masterUserId: L, eliminated: false }] });
      expect(w.busy([7], [L])).toBe('tournament');
      tm.tournaments.clear();
      tm.tournaments.set('d', { status: 'running', players: [{ userId: 7, eliminated: false }] });
      expect(w.busy([7], [])).toBe('tournament');
      tm.tournaments.clear();
      const q = w.scope.qualifierTournaments as Map<string, any>;
      q.set('q1', { status: 'finished', players: [{ masterPlayerId: K }] });
      expect(w.busy([], [K])).toBeNull();
      q.set('q2', { status: 'registering', players: [{ masterPlayerId: K }] });
      expect(w.busy([], [K])).toBe('tournament');
    });
  });

  it('afterMasterMergeFold ends the sessions on retired / re-keyed loser rows, reloads progress, pushes the keeper', async () => {
    const authSessions = new Map<string, any>([
      ['keeper', { userId: 10, masterUserId: K }],
      ['tomb', { userId: 20, masterUserId: L }],
      ['other', { userId: 99, masterUserId: J }],
    ]);
    const rehydrated: number[] = [];
    const pushed: number[] = [];
    const scope = {
      authSessions,
      progressionManager: { rehydrateUser: async (id: number) => { rehydrated.push(id); return []; } },
      pushProgressToUser: async (id: number) => { pushed.push(id); },
    };
    const { exports, stubbed } = load(fnSrc('async function afterMasterMergeFold('), scope, 'afterMasterMergeFold');
    await exports({ mergeId: MERGE1, status: 'folded', keeperLocalId: 10, loserLocalId: 20, loserLocalIds: [20], retiredLocalIds: [20], rekeyed: false, chipsMoved: 1, starsMoved: 0, scratchMoved: 0, levelAfter: 1, targetMasterId: K, bannedByFold: false });
    expect(Array.from(authSessions.keys())).toEqual(['keeper', 'other']);
    expect(rehydrated.sort()).toEqual([10, 20]);
    expect(pushed).toEqual([10]);
    expect(Array.from(stubbed).filter((n) => n !== 'console')).toEqual([]);
    // re-key: the row stays, but a session that signed in as the LOSER master on it ends
    const s2 = new Map<string, any>([['loser', { userId: 30, masterUserId: L }], ['keeperNow', { userId: 30, masterUserId: K }]]);
    const { exports: after2 } = load(fnSrc('async function afterMasterMergeFold('), { ...scope, authSessions: s2 }, 'afterMasterMergeFold');
    await after2({ mergeId: MERGE1, status: 'folded', keeperLocalId: 30, loserLocalId: 30, loserLocalIds: [30], retiredLocalIds: [], rekeyed: true, chipsMoved: 1, starsMoved: 0, scratchMoved: 0, levelAfter: 1, targetMasterId: K, bannedByFold: false });
    expect(Array.from(s2.keys())).toEqual(['keeperNow']);
  });
});

// ---------------------------------------------------------------------------
// The real SQL on PGlite
// ---------------------------------------------------------------------------

let PGlite: any = null;
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
/** PGlite's dynamic import() of node built-ins needs jest's ESM sandbox (node --experimental-vm-modules). */
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;
if (PGlite && !VM_MODULES) {
  // eslint-disable-next-line no-console
  console.info('[masterMergeFold.test] PGLITE_PATH is set but node runs without --experimental-vm-modules: the PGlite suite is SKIPPED');
}

function adapter(db: any): any {
  const query = async (text: string, params?: unknown[]) => {
    const r = await db.query(text, params ?? []);
    return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  return { query, connect: async () => ({ query, release: () => {} }) };
}

const USERS_DDL = `CREATE TABLE users (
  id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT, password_hash TEXT NOT NULL DEFAULT 'x',
  chips BIGINT DEFAULT 50000, level INTEGER DEFAULT 1, xp INTEGER DEFAULT 0, stats TEXT DEFAULT '{}', achievements TEXT DEFAULT '[]',
  is_admin BOOLEAN DEFAULT FALSE, banned BOOLEAN DEFAULT FALSE, token_version INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(),
  stars INTEGER NOT NULL DEFAULT 0, login_streak INTEGER NOT NULL DEFAULT 0, last_login_claim_date DATE,
  scratch_cards_available INTEGER NOT NULL DEFAULT 0, hands_since_last_scratch INTEGER NOT NULL DEFAULT 0,
  customization JSONB NOT NULL DEFAULT '{}', preferences JSONB NOT NULL DEFAULT '{}')`;
const CHILD_DDL = [
  `CREATE TABLE user_hand_history (id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     hand_id TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (user_id, hand_id))`,
  `CREATE TABLE user_inventory (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, item_type TEXT NOT NULL, item_id TEXT NOT NULL,
     acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), equipped BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY (user_id, item_type, item_id))`,
  `CREATE TABLE prediction_wallets (user_id INTEGER PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 1000, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE one_time_ops (op_id TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), detail JSONB)`,
];

describeDb('the fold on Postgres (PGlite)', () => {
  jest.setTimeout(120_000);
  let db: any;
  let pool: any;
  const audits: Array<{ action: string; details: any }> = [];
  let archived: Record<string, boolean | null> = {};
  let busy: string | null = null;

  const deps = (over: Partial<MasterMergeFoldDeps> = {}): MasterMergeFoldDeps => ({
    pool,
    foldKey: () => KEY,
    askArchived: async (m: string): Promise<MasterArchivedAnswer> => {
      const v = Object.prototype.hasOwnProperty.call(archived, m) ? archived[m] : true;
      return { archived: v ?? null, reason: v === null ? 'unreachable' : 'ok' };
    },
    busyReason: () => busy,
    audit: (_actor, action, details) => { audits.push({ action, details }); },
    chipAlertThreshold: 1_000_000,
    gateOpen: () => true,
    log: () => {},
    ...over,
  });
  const fold = (b: Record<string, unknown>, over: Partial<MasterMergeFoldDeps> = {}) =>
    handleMasterMergeFold(deps(over), { 'x-merge-fold-key': KEY }, b);
  const user = async (id: number) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  const insertUser = async (u: Record<string, unknown>): Promise<number> => {
    const cols = Object.keys(u);
    const { rows } = await pool.query(
      `INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      cols.map((c) => u[c]),
    );
    return Number(rows[0].id);
  };
  const count = async (sql: string, p: unknown[] = []) => Number((await pool.query(sql, p)).rows[0].n);

  beforeEach(async () => {
    db = new PGlite();
    pool = adapter(db);
    await pool.query(USERS_DDL);
    for (const d of CHILD_DDL) await pool.query(d);
    await initEconomyTables(pool);
    await ensureMergeTables(pool);
    await installMergedCreditRedirect(pool);
    await ensureMasterMergeFoldTable(pool);
    audits.length = 0;
    archived = {};
    busy = null;
  });
  afterEach(async () => { await db.close(); });

  async function seedPair() {
    const keeperId = await insertUser({
      username: `m:${K}`, display_name: 'Pat', chips: 1000, stars: 5, level: 3, xp: 10, is_admin: false,
      achievements: JSON.stringify(['first_win']), stats: JSON.stringify({ masterUserId: K, handsPlayed: 10, lastHandAt: 5 }),
    });
    const loserId = await insertUser({
      username: `m:${L}`, display_name: 'Pat B', chips: 1_250_000, stars: 7, level: 9, xp: 40, is_admin: true, scratch_cards_available: 2,
      achievements: JSON.stringify(['pot_10k']), stats: JSON.stringify({ masterUserId: L, handsPlayed: 20, lastHandAt: 9, masterPhone: '3035550100' }),
    });
    await pool.query(`INSERT INTO user_hand_history (user_id, hand_id) VALUES ($1, 'h1'), ($1, 'h2'), ($2, 'h9')`, [loserId, keeperId]);
    await pool.query(`INSERT INTO user_achievements (user_id, ach_id) VALUES ($1, 'first_win'), ($1, 'pot_10k'), ($2, 'first_win')`, [loserId, keeperId]);
    await pool.query(`INSERT INTO user_chip_wins (user_id, day, won, hands) VALUES ($1, '2026-11-13', 300, 3), ($1, '2026-11-12', 50, 1), ($2, '2026-11-13', 200, 2)`, [loserId, keeperId]);
    await pool.query(`INSERT INTO user_battle_pass_premium (user_id, season_id, stars_paid) VALUES ($1, 's1', 10), ($2, 's1', 10), ($1, 's0', 5)`, [loserId, keeperId]);
    await pool.query(`INSERT INTO prediction_wallets (user_id, balance) VALUES ($1, 400), ($2, 600)`, [loserId, keeperId]);
    return { keeperId, loserId };
  }
  const body1 = { mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-11-14T10:00:00Z' };

  it('folds the loser into the keeper: chips / stars additive, audited, alerted; level ratchet; achievements union; child rows re-pointed; tombstone', async () => {
    const { keeperId, loserId } = await seedPair();
    const a = await fold(body1);
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ success: true, mergeId: MERGE1, status: 'folded', keeperLocalId: keeperId, loserLocalId: loserId, chipsMoved: 1_250_000, starsMoved: 7, rekeyed: false });
    const k = await user(keeperId);
    expect(Number(k.chips)).toBe(1_251_000);
    expect(k.stars).toBe(12);
    expect(k.scratch_cards_available).toBe(2);
    expect(k.level).toBe(9);
    expect(k.xp).toBe(40);
    expect(k.is_admin).toBe(false); // never carried from the loser
    const ach = JSON.parse(k.achievements);
    expect(ach).toEqual(expect.arrayContaining(['first_win', 'pot_10k']));
    const ks = JSON.parse(k.stats);
    expect(ks.masterUserId).toBe(K);
    expect(ks.handsPlayed).toBe(30);
    expect(ks.masterPhone).toBeUndefined();
    const t = await user(loserId);
    expect(Number(t.chips)).toBe(0);
    expect(t.stars).toBe(0);
    expect(t.banned).toBe(true);
    expect(t.token_version).toBe(1);
    expect(t.username).toBe(`merged-${loserId}-m:${L}`);
    const ts = JSON.parse(t.stats);
    expect(ts.mergedInto).toBe(keeperId);
    expect(ts.mergedFromMasterUserId).toBe(L);
    expect(ts.masterUserId).toBeUndefined();
    // child rows
    expect(await count(`SELECT count(*)::int AS n FROM user_hand_history WHERE user_id = $1`, [keeperId])).toBe(3);
    expect(await count(`SELECT count(*)::int AS n FROM user_achievements WHERE user_id = $1`, [keeperId])).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM user_achievements WHERE user_id = $1`, [loserId])).toBe(0);
    const wins = (await pool.query(`SELECT day::text AS day, won, hands FROM user_chip_wins WHERE user_id = $1 ORDER BY day`, [keeperId])).rows;
    expect(wins).toEqual([{ day: '2026-11-12', won: 50, hands: 1 }, { day: '2026-11-13', won: 500, hands: 5 }]);
    expect(await count(`SELECT count(*)::int AS n FROM user_battle_pass_premium WHERE user_id = $1`, [keeperId])).toBe(2);
    expect((await pool.query(`SELECT balance FROM prediction_wallets WHERE user_id = $1`, [keeperId])).rows[0].balance).toBe(1000);
    expect(await count(`SELECT count(*)::int AS n FROM merged_rows_archive WHERE loser_id = $1`, [loserId])).toBe(4);
    // records
    expect(await count(`SELECT count(*)::int AS n FROM account_merges WHERE survivor_id = $1`, [keeperId])).toBe(1);
    const rec = (await pool.query(`SELECT status, target_master_id FROM master_merge_folds WHERE merge_id = $1`, [MERGE1])).rows[0];
    expect(rec).toEqual({ status: 'folded', target_master_id: K });
    // audit + large-grant alert
    expect(audits.map((x) => x.action)).toEqual(['MASTER_MERGE_FOLD', 'ECON_LARGE_CREDIT']);
    expect(audits[0].details).toMatchObject({ mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, chipsMoved: 1_250_000, keeperLocalId: keeperId });
  });

  it('is idempotent per mergeId: a repeat answers already_folded and moves nothing', async () => {
    const { keeperId } = await seedPair();
    expect((await fold(body1)).body.status).toBe('folded');
    audits.length = 0;
    const again = await fold(body1);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ success: true, status: 'already_folded', keeperLocalId: keeperId, chipsMoved: 1_250_000 });
    expect(Number((await user(keeperId)).chips)).toBe(1_251_000);
    expect(audits).toEqual([]);
    expect(await count(`SELECT count(*)::int AS n FROM account_merges`)).toBe(1);
  });

  it('a merge id reused for other accounts is 400', async () => {
    await seedPair();
    await fold(body1);
    const a = await fold({ ...body1, keeperMasterId: J });
    expect(a).toEqual({ status: 400, body: { success: false, error: 'bad_request' } });
  });

  it('findLocalUserByMasterId(keeper) after a fold finds the keeper row; the loser id follows the fold to it', async () => {
    const { keeperId } = await seedPair();
    await fold(body1);
    expect(Number((await findLocalUserByMasterId(pool, K)).id)).toBe(keeperId);
    const before = identityResolverStats.foldFollowed;
    const viaLoser = await findLocalUserByMasterId(pool, L);
    expect(Number(viaLoser.id)).toBe(keeperId);
    expect(viaLoser.foldedFromMasterUserId).toBe(L);
    expect(Object.keys(viaLoser)).not.toContain('foldedFromMasterUserId');
    expect(identityResolverStats.foldFollowed).toBe(before + 1);
  });

  it('a credit that still lands on the loser tombstone goes to the keeper (redirect trigger)', async () => {
    const { keeperId, loserId } = await seedPair();
    await fold(body1);
    await pool.query('UPDATE users SET chips = chips + 500 WHERE id = $1', [loserId]);
    expect(Number((await user(loserId)).chips)).toBe(0);
    expect(Number((await user(keeperId)).chips)).toBe(1_251_500);
  });

  it('the keeper has no row: the loser row is RE-KEYED to him (no fresh 50k row)', async () => {
    const loserId = await insertUser({ username: `m:${L}`, chips: 7777, stars: 3, level: 4, is_admin: true, stats: JSON.stringify({ masterUserId: L, masterUsername: 'old.slug' }) });
    const users = await count('SELECT count(*)::int AS n FROM users');
    const a = await fold(body1);
    expect(a.body).toMatchObject({ status: 'folded', rekeyed: true, keeperLocalId: loserId, loserLocalId: loserId, chipsMoved: 7777 });
    const r = await user(loserId);
    expect(Number(r.chips)).toBe(7777);
    expect(r.is_admin).toBe(false);
    expect(r.token_version).toBe(1);
    const s = JSON.parse(r.stats);
    expect(s).toMatchObject({ masterUserId: K, rekeyedFromMasterUserId: L });
    expect(s.masterUsername).toBeUndefined();
    expect(Number((await findLocalUserByMasterId(pool, K)).id)).toBe(loserId);
    expect(await count('SELECT count(*)::int AS n FROM users')).toBe(users);
    expect(audits[0]).toMatchObject({ action: 'MASTER_MERGE_FOLD', details: { rekeyed: true, chipsMoved: 7777 } });
  });

  it('409 player_seated while either account is at a table - nothing changes', async () => {
    const { keeperId, loserId } = await seedPair();
    let asked: any = null;
    busy = 'seated';
    const a = await fold(body1, { busyReason: (ids, masters) => { asked = { ids, masters }; return 'seated'; } });
    expect(a).toEqual({ status: 409, body: { success: false, error: 'player_seated' } });
    expect(asked.ids.sort()).toEqual([keeperId, loserId].sort());
    expect(asked.masters).toEqual(expect.arrayContaining([L, K]));
    expect(Number((await user(loserId)).chips)).toBe(1_250_000);
    expect(await count(`SELECT count(*)::int AS n FROM master_merge_folds`)).toBe(0);
    busy = null;
    expect((await fold(body1)).body.status).toBe('folded'); // the master's retry
  });

  it('409 loser_not_archived when the master does not report the loser archived - folds nothing', async () => {
    const { loserId } = await seedPair();
    archived[L] = false;
    const a = await fold(body1);
    expect(a).toEqual({ status: 409, body: { success: false, error: 'loser_not_archived' } });
    expect(Number((await user(loserId)).chips)).toBe(1_250_000);
    expect(await count(`SELECT count(*)::int AS n FROM master_merge_folds`)).toBe(0);
    expect(audits).toEqual([]);
  });

  it('500 fold_failed (retryable) when the master could not be asked', async () => {
    const { loserId } = await seedPair();
    archived[L] = null;
    const a = await fold(body1);
    expect(a).toEqual({ status: 500, body: { success: false, error: 'fold_failed' } });
    expect(Number((await user(loserId)).chips)).toBe(1_250_000);
  });

  it('nothing_to_fold when the loser never played .online; it is never followed by a sign-in and is re-evaluated on a repeat', async () => {
    const keeperId = await insertUser({ username: `m:${K}`, stats: JSON.stringify({ masterUserId: K }) });
    const a = await fold(body1);
    expect(a.body).toMatchObject({ success: true, status: 'nothing_to_fold', keeperLocalId: keeperId, chipsMoved: 0 });
    expect(await findLocalUserByMasterId(pool, L)).toBeNull();
    expect((await fold(body1)).body.status).toBe('nothing_to_fold');
  });

  it('a chain L -> K -> J folded out of order lands on J while the master reports K archived', async () => {
    const jId = await insertUser({ username: `m:${J}`, chips: 10, stats: JSON.stringify({ masterUserId: J }) });
    // K -> J first (K never played): nothing_to_fold.
    expect((await fold({ mergeId: 'audit:2', loserMasterId: K, keeperMasterId: J, mergedAt: '2026-11-14T11:00:00Z' })).body.status).toBe('nothing_to_fold');
    const loserId = await insertUser({ username: `m:${L}`, chips: 90, stats: JSON.stringify({ masterUserId: L }) });
    archived[K] = true;
    const a = await fold(body1);
    expect(a.body).toMatchObject({ status: 'folded', keeperLocalId: jId, targetMasterId: J, chipsMoved: 90 });
    expect(Number((await user(jId)).chips)).toBe(100);
    expect(JSON.parse((await user(loserId)).stats).mergedInto).toBe(jId);
  });

  it('...but stays on K when the master reports K active (that later merge was undone)', async () => {
    await insertUser({ username: `m:${J}`, chips: 10, stats: JSON.stringify({ masterUserId: J }) });
    await fold({ mergeId: 'audit:2', loserMasterId: K, keeperMasterId: J });
    const loserId = await insertUser({ username: `m:${L}`, chips: 90, stats: JSON.stringify({ masterUserId: L }) });
    archived[K] = false;
    const a = await fold(body1);
    expect(a.body).toMatchObject({ status: 'folded', rekeyed: true, keeperLocalId: loserId, targetMasterId: K });
  });

  it('a loser master that is still split (two rows) is folded whole', async () => {
    const keeperId = await insertUser({ username: `m:${K}`, chips: 1, stats: JSON.stringify({ masterUserId: K }) });
    const l1 = await insertUser({ username: 'l1', chips: 10, stats: JSON.stringify({ masterUserId: L }) });
    const l2 = await insertUser({ username: 'l2', chips: 20, stats: JSON.stringify({ masterUserId: L }) });
    const a = await fold(body1);
    expect(a.body).toMatchObject({ status: 'folded', keeperLocalId: keeperId, chipsMoved: 30 });
    expect(Number((await user(keeperId)).chips)).toBe(31);
    expect(JSON.parse((await user(l1)).stats).mergedInto).toBe(keeperId);
    expect(JSON.parse((await user(l2)).stats).mergedInto).toBe(keeperId);
  });

  it('the boot merge (runAccountMerge) still folds a split master after the shared helpers were extracted', async () => {
    const a = await insertUser({ username: 'a', chips: 5, level: 2, stats: JSON.stringify({ masterUserId: J, lastHandAt: 2 }) });
    const b = await insertUser({ username: 'b', chips: 7, level: 5, stats: JSON.stringify({ masterUserId: J, lastHandAt: 1 }) });
    await pool.query(`INSERT INTO user_hand_history (user_id, hand_id) VALUES ($1, 'x')`, [b]);
    const out = await runAccountMerge(pool, () => {}, '2026-11-14T00:00:00.000Z');
    expect(out).toMatchObject({ status: 'done', groups: 1, merged: 1, rowsRetired: 1 });
    expect(Number((await user(a)).chips)).toBe(12);
    expect(JSON.parse((await user(b)).stats).mergedInto).toBe(a);
    expect(await count(`SELECT count(*)::int AS n FROM user_hand_history WHERE user_id = $1`, [a])).toBe(1);
  });
});
