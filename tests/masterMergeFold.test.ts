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
  resolveKeeperTarget, runMasterMergeFoldTx, FOLD_START_DEADLINE_MS, logId,
  type MasterMergeFoldDeps, type MasterArchivedAnswer, type FoldRequest,
} from '../src/auth/masterMergeFold';
import { loginClaimSetsAdminMirror } from '../src/auth/onlineAdmin';
import {
  planAccountMerge, identityStampPatch, findLocalUserByMasterId, ensureMergeTables, installMergedCreditRedirect,
  runAccountMerge, identityResolverStats, REPOINT_SPECS, writeMergePlan, withMasterLock,
  configureFoldFollow, FoldFollowUnverifiedError, MasterLookupError,
  type LocalUserRow, type FoldFollowConfig,
} from '../src/auth/accountMerge';
import { parseStatsColumn } from '../src/auth/loginIdentity';
import { createOrAdoptMasterRow } from '../src/auth/masterRow';
import { accountDisplayName } from '../src/auth/displayName';
import { initEconomyTables } from '../src/economy/schema';
import { planBackfill } from '../scripts/backfill-master-merges';

// The module logs every refusal / fold ([master-merge-fold], [identity], [AntiCheat]); keep the output readable.
beforeAll(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {}); // a refused fold follow is logged loudly by design
});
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
    it('an ALIVE entrant of a RUNNING tournament (by local id or master id) and a qualifier being seated', () => {
      const w = world();
      const tm = w.scope.tournamentManager as any;
      tm.tournaments.set('a', { status: 'running', players: [{ userId: 7, eliminated: true }] });
      tm.tournaments.set('b', { status: 'finished', players: [{ userId: 7, eliminated: false }] });
      expect(w.busy([7], [L])).toBeNull();
      tm.tournaments.set('d', { status: 'running', players: [{ userId: 7, eliminated: false }] });
      expect(w.busy([7], [])).toBe('tournament');
      tm.tournaments.clear();
      tm.tournaments.set('e', { status: 'running', players: [{ masterUserId: L, eliminated: false }] });
      expect(w.busy([], [L])).toBe('tournament'); // a qualifier entrant: master id only
      tm.tournaments.clear();
      const q = w.scope.qualifierTournaments as Map<string, any>;
      q.set('q3', { status: 'starting', players: [{ masterPlayerId: K }] });
      expect(w.busy([], [K])).toBe('tournament');
    });
    it('refix (review P2, contract 3.8 states only): a registration alone, a qualifier sign-up and an eliminated entrant never make the fold wait', () => {
      const w = world();
      const tm = w.scope.tournamentManager as any;
      // a Sit & Go that may never fill, by local id and by master id
      tm.tournaments.set('c', { status: 'registering', players: [{ userId: 7, eliminated: false }, { masterUserId: L, eliminated: false }] });
      expect(w.busy([7], [L])).toBeNull();
      const q = w.scope.qualifierTournaments as Map<string, any>;
      // the 3 h sign-up before a weekly qualifier
      q.set('q2', { status: 'registering', players: [{ masterPlayerId: K, localUserId: 8 }] });
      expect(w.busy([8], [K])).toBeNull();
      // a running qualifier: its registrant list still holds the busted players
      q.set('q2', { status: 'running', players: [{ masterPlayerId: K, localUserId: 8 }] });
      tm.tournaments.set('qt', { status: 'running', players: [{ masterUserId: K, eliminated: true }] });
      expect(w.busy([8], [K])).toBeNull();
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
      logId,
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
// Refix 2026-11-14 (review P1 / P3): control flow on a STRICT fake database.
// These run in `npm test` and CI (no PGlite needed). Every statement the code
// sends must be one the fake knows, or the test fails.
// ---------------------------------------------------------------------------

const MERGE2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const X = '44444444-4444-4444-8444-444444444444';

interface FRow {
  id: number; username: string; display_name: string | null; stats: string; chips: number; stars: number; level: number;
  is_admin: boolean; banned: boolean; token_version: number; scratch_cards_available: number;
}
interface FRec { merge_id: string; loser_master_id: string; keeper_master_id: string; target_master_id: string | null; status: string; result: any; seq: number }

function strictDb(users: Array<Partial<FRow> & { id: number; stats: string }>, recs: Array<Omit<FRec, 'seq' | 'result'>> = []) {
  const rows: FRow[] = users.map((u) => ({
    username: `u${u.id}`, display_name: null, chips: 0, stars: 0, level: 1, is_admin: false, banned: false, token_version: 0, scratch_cards_available: 0, ...u,
  }));
  let seq = 0;
  let nextId = Math.max(0, ...rows.map((r) => r.id)) + 1;
  const folds: FRec[] = recs.map((r) => ({ ...r, result: {}, seq: ++seq }));
  const log: Array<{ sql: string; params: any[] }> = [];
  let connects = 0;
  const ownerOf = (r: FRow): string | null => {
    const s = parseStatsColumn(r.stats);
    if (s.mergedInto != null && s.mergedInto !== '') return null;
    return s.masterUserId == null ? null : String(s.masterUserId);
  };
  const latest = (m: string, status?: string) =>
    folds.filter((f) => f.loser_master_id === m && (!status || f.status === status)).sort((a, b) => b.seq - a.seq)[0];
  async function query(sql: string, p: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    log.push({ sql: s, params: p });
    const out = (rs: any[], n?: number) => ({ rows: rs.map((r) => ({ ...r })), rowCount: n ?? rs.length });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return out([]);
    if (s === 'SELECT pg_advisory_xact_lock(hashtext($1))') return out([]);
    if (s === 'SELECT status, loser_master_id, keeper_master_id, result FROM master_merge_folds WHERE merge_id = $1') {
      const f = folds.find((x) => x.merge_id === p[0]);
      return out(f ? [f] : []);
    }
    if (s === "SELECT COALESCE(target_master_id, keeper_master_id) AS next FROM master_merge_folds WHERE loser_master_id = $1 AND status = 'folded' ORDER BY created_at DESC LIMIT 1") {
      const f = latest(p[0], 'folded');
      return out(f ? [{ next: f.target_master_id ?? f.keeper_master_id }] : []);
    }
    if (s === 'SELECT COALESCE(target_master_id, keeper_master_id) AS next, status, merge_id FROM master_merge_folds WHERE loser_master_id = $1 ORDER BY created_at DESC LIMIT 1') {
      const f = latest(p[0]);
      return out(f ? [{ next: f.target_master_id ?? f.keeper_master_id, status: f.status, merge_id: f.merge_id }] : []);
    }
    if (s === 'SELECT merge_id, status FROM master_merge_folds WHERE loser_master_id = $1 ORDER BY created_at DESC LIMIT 1') {
      const f = latest(p[0]);
      return out(f ? [{ merge_id: f.merge_id, status: f.status }] : []);
    }
    if (s.startsWith('INSERT INTO master_merge_folds (merge_id, loser_master_id, keeper_master_id, target_master_id, status, result, merged_at)')
      && s.includes("WHERE master_merge_folds.status <> 'folded'")) {
      const [mergeId, loser, keeper, target, status, result] = p;
      const f = folds.find((x) => x.merge_id === mergeId);
      if (!f) folds.push({ merge_id: mergeId, loser_master_id: loser, keeper_master_id: keeper, target_master_id: target, status, result: JSON.parse(result), seq: ++seq });
      else if (f.status !== 'folded') Object.assign(f, { status, result: JSON.parse(result), target_master_id: target });
      return out([], 1);
    }
    if (s.includes("->> 'masterUserId' END) = $1") && s.includes("? 'mergedInto'")) {
      const hits = rows.filter((r) => ownerOf(r) === String(p[0])).sort((a, b) => a.id - b.id);
      if (/^SELECT id FROM users WHERE .* ORDER BY id$/.test(s)) return out(hits.map((r) => ({ id: r.id })));
      if (/^SELECT \* FROM users WHERE .* ORDER BY id FOR UPDATE$/.test(s)) return out(hits);
      if (/^SELECT \* FROM users WHERE .* LIMIT 10$/.test(s)) return out(hits.slice(0, 10));
    }
    if (s === 'UPDATE users SET stats = $2, token_version = COALESCE(token_version, 0) + 1, is_admin = FALSE WHERE id = $1') {
      const r = rows.find((x) => x.id === p[0])!;
      Object.assign(r, { stats: p[1], token_version: r.token_version + 1, is_admin: false });
      return out([], 1);
    }
    if (s.startsWith('INSERT INTO account_merges (master_user_id, survivor_id, loser_ids, before, after, repointed, archived_rows)')) return out([], 1);
    if (s === 'UPDATE users SET is_admin = TRUE WHERE id = $1') {
      const r = rows.find((x) => x.id === p[0]); if (r) r.is_admin = true;
      return out([], r ? 1 : 0);
    }
    if (s === 'UPDATE users SET display_name = $2 WHERE id = $1 AND display_name IS NULL') {
      const r = rows.find((x) => x.id === p[0]); if (r && r.display_name == null) r.display_name = p[1];
      return out([]);
    }
    if (s.startsWith('INSERT INTO users (username, display_name, password_hash, chips, level, xp, stats, is_admin)') && s.includes('ON CONFLICT DO NOTHING RETURNING *')) {
      const [username, display, , chips, level, , stats, isAdmin] = p;
      if (rows.some((r) => r.username.toLowerCase() === String(username).toLowerCase())) return out([]);
      const r: FRow = { id: nextId++, username, display_name: display, stats, chips, stars: 0, level, is_admin: !!isAdmin, banned: false, token_version: 0, scratch_cards_available: 0 };
      rows.push(r);
      return out([r]);
    }
    // 2026-11-26 (ON-3): the re-key asks whether users.master_status exists (clearMasterStatusOnRekey).
    // This fake schema predates the column: the probe answers without it, so no status write follows.
    if (s === "SELECT table_name || '.' || column_name AS tc FROM information_schema.columns WHERE table_schema = 'public'") {
      return out([{ tc: 'users.id' }, { tc: 'users.stats' }]);
    }
    throw new Error(`strictDb: unhandled statement: ${s.slice(0, 160)}`);
  }
  const client = { query, release: () => {} };
  return {
    pool: { query, connect: async () => { connects++; return client; } } as any,
    rows, folds, log,
    connects: () => connects,
    byId: (id: number) => rows.find((r) => r.id === id)!,
    writes: () => log.filter((l) => /^(UPDATE|INSERT|DELETE)/.test(l.sql)),
  };
}

/** A fold-follow check answering from a map (default: archived), recording what it was asked. */
function followCheck(answers: Record<string, boolean | null> = {}) {
  const asked: string[] = [];
  const stale: any[] = [];
  const cfg: FoldFollowConfig = {
    isArchived: async (m: string) => {
      asked.push(m);
      const v = Object.prototype.hasOwnProperty.call(answers, m) ? answers[m] : true;
      return { archived: v, reason: v === null ? 'unreachable' : 'ok' };
    },
    onStale: (info) => { stale.push(info); },
  };
  return { cfg, asked, stale };
}

describe('refix P1 - a sign-in follows a folded master merge ONLY while the master reports it archived', () => {
  // L was folded into K's row 10 (L's own row 20 is a tombstone now).
  const folded = () => strictDb(
    [
      { id: 10, username: `m:${K}`, display_name: 'Pat', chips: 900, stats: JSON.stringify({ masterUserId: K }) },
      { id: 20, username: `merged-20-m:${L}`, stats: JSON.stringify({ mergedInto: 10, mergedFromMasterUserId: L, masterMergeId: MERGE1 }), banned: true },
    ],
    [{ merge_id: MERGE1, loser_master_id: L, keeper_master_id: K, target_master_id: K, status: 'folded' }],
  );
  afterEach(() => configureFoldFollow(null));

  it('archived: the keeper row (the master asked about L once)', async () => {
    const db = folded();
    const c = followCheck({ [L]: true });
    const r = await findLocalUserByMasterId(db.pool, L, { foldFollow: c.cfg });
    expect(Number(r.id)).toBe(10);
    expect(r.foldedFromMasterUserId).toBe(L);
    expect(c.asked).toEqual([L]);
  });

  it('restored on the master (legacy-merge Undo / Unarchive): NOT the keeper row - null, logged stale', async () => {
    const db = folded();
    const c = followCheck({ [L]: false });
    const before = identityResolverStats.foldStale;
    expect(await findLocalUserByMasterId(db.pool, L, { foldFollow: c.cfg })).toBeNull();
    expect(identityResolverStats.foldStale).toBe(before + 1);
    expect(c.stale).toEqual([{ masterUserId: L, activeMasterUserId: L, keeperMasterUserId: K, localUserId: 10 }]);
  });

  it('the master could not be asked (or no check configured): refused at once, never a guess, no DB retry', async () => {
    const db = folded();
    const c = followCheck({ [L]: null });
    await expect(findLocalUserByMasterId(db.pool, L, { foldFollow: c.cfg })).rejects.toBeInstanceOf(FoldFollowUnverifiedError);
    const ownLookups = db.log.filter((l) => /^SELECT \* FROM users WHERE .* LIMIT 10$/.test(l.sql) && l.params[0] === L).length;
    expect(ownLookups).toBe(1);
    const err = await findLocalUserByMasterId(db.pool, L, { foldFollow: null }).catch((e) => e);
    expect(err).toBeInstanceOf(MasterLookupError); // every sign-in path already refuses (retryable) on this class
    configureFoldFollow(null);
    await expect(findLocalUserByMasterId(db.pool, L)).rejects.toBeInstanceOf(FoldFollowUnverifiedError);
  });

  it('a chain L -> K -> J is followed only while EVERY merged-away account on the way is archived', async () => {
    const db = strictDb(
      [{ id: 30, username: `m:${J}`, stats: JSON.stringify({ masterUserId: J }) }],
      [
        { merge_id: MERGE1, loser_master_id: L, keeper_master_id: K, target_master_id: K, status: 'folded' },
        { merge_id: MERGE2, loser_master_id: K, keeper_master_id: J, target_master_id: J, status: 'folded' },
      ],
    );
    const ok = followCheck();
    expect(Number((await findLocalUserByMasterId(db.pool, L, { foldFollow: ok.cfg })).id)).toBe(30);
    expect(ok.asked).toEqual([L, K]);
    const kBack = followCheck({ [K]: false });
    expect(await findLocalUserByMasterId(db.pool, L, { foldFollow: kBack.cfg })).toBeNull();
  });

  it('a normal sign-in (own row) or an id with no folded record never calls the master', async () => {
    const db = folded();
    const c = followCheck();
    expect(Number((await findLocalUserByMasterId(db.pool, K, { foldFollow: c.cfg })).id)).toBe(10);
    expect(await findLocalUserByMasterId(db.pool, J, { foldFollow: c.cfg })).toBeNull();
    expect(c.asked).toEqual([]);
  });

  describe('through the REAL upsertOidcLocalUser (src/index.ts)', () => {
    function realOidc(db: ReturnType<typeof strictDb>) {
      const code = fnSrc('async function upsertOidcLocalUser(') + fnSrc('async function upsertOidcLocalUserLocked(');
      const loaded = load(code, {
        getPool: () => db.pool,
        findLocalUserByMasterId, identityStampPatch, withMasterLock, parseStatsColumn, createOrAdoptMasterRow, accountDisplayName,
        // ONLINE_ADMIN_FROM_MASTER=0 (the only state where a claim may set the mirror, S1 review
        // fix): what keeps the keeper row non-admin below is then the fold-follow guard itself.
        loginClaimSetsAdminMirror: () => loginClaimSetsAdminMirror({ ONLINE_ADMIN_FROM_MASTER: '0' }),
        mergeUserStats: async () => { throw new Error('no stamp may be written on these rows'); },
        DEFAULT_CHIPS: 50_000, DEFAULT_LEVEL: 1, DEFAULT_XP: 0,
        Sentry: null,
        console: { log() {}, warn() {}, error() {} },
      }, '{ upsertOidcLocalUser }');
      expect([...loaded.stubbed]).toEqual([]);
      return (sub: string, isAdmin = false) => loaded.exports.upsertOidcLocalUser({ displayName: 'Pat B', sub, masterDisplayName: 'Pat B', isAdmin, via: 'oauthLogin' });
    }

    it('a RESTORED loser gets a row of his own; the keeper row is untouched', async () => {
      const db = folded();
      configureFoldFollow(followCheck({ [L]: false }).cfg);
      const r = await realOidc(db)(L, true);
      expect(r.ok).toBe(true);
      expect(r.how).toBe('created');
      expect(r.user.id).not.toBe(10);
      expect(r.user.username).toBe(`m:${L}`);
      expect(db.byId(10)).toMatchObject({ chips: 900, is_admin: false, stats: JSON.stringify({ masterUserId: K }) });
    });

    it('a restored loser whose row was RE-KEYED to the keeper: a suffixed new row, never the re-keyed one', async () => {
      const db = strictDb(
        [{ id: 40, username: `m:${L}`, chips: 7777, stats: JSON.stringify({ masterUserId: K, rekeyedFromMasterUserId: L }) }],
        [{ merge_id: MERGE1, loser_master_id: L, keeper_master_id: K, target_master_id: K, status: 'folded' }],
      );
      configureFoldFollow(followCheck({ [L]: false }).cfg);
      const r = await realOidc(db)(L);
      expect(r.ok).toBe(true);
      expect(r.user.id).not.toBe(40);
      expect(r.user.username.startsWith(`m:${L}:`)).toBe(true);
      expect(parseStatsColumn(db.byId(40).stats).masterUserId).toBe(K);
    });

    it('a merged-away (still archived) account with a valid token and an admin claim never makes the keeper row admin', async () => {
      const db = folded();
      configureFoldFollow(followCheck({ [L]: true }).cfg);
      const r = await realOidc(db)(L, true);
      expect(r.ok).toBe(true);
      expect(r.user.id).toBe(10);
      expect(db.byId(10).is_admin).toBe(false);
      expect(db.log.some((l) => l.sql === 'UPDATE users SET is_admin = TRUE WHERE id = $1')).toBe(false);
    });

    it('the master cannot be asked: the sign-in is refused (retryable) and nothing is inserted', async () => {
      const db = folded();
      configureFoldFollow(followCheck({ [L]: null }).cfg);
      const r = await realOidc(db)(L);
      expect(r).toMatchObject({ ok: false, code: 'user_upsert_failed' });
      expect(db.writes()).toEqual([]);
    });
  });
});

describe('refix P1 - a later fold asks the master about a FOLDED hop of the keeper chain too', () => {
  const chain = () => strictDb(
    [{ id: 30, username: `m:${J}`, stats: JSON.stringify({ masterUserId: J }) }],
    [{ merge_id: MERGE2, loser_master_id: K, keeper_master_id: J, target_master_id: J, status: 'folded' }],
  );
  const ask = (answers: Record<string, boolean | null>) => {
    const asked: string[] = [];
    return {
      asked,
      fn: async (m: string): Promise<MasterArchivedAnswer> => {
        asked.push(m);
        const v = Object.prototype.hasOwnProperty.call(answers, m) ? answers[m] : true;
        return { archived: v, reason: v === null ? 'unreachable' : 'ok' };
      },
    };
  };
  it('K restored on the master: the target is K itself (not the row K was folded into)', async () => {
    const a = ask({ [K]: false });
    const t = await resolveKeeperTarget(chain().pool, K, X, a.fn);
    expect(t).toEqual({ ok: true, target: K, hops: [], targetRecord: `${MERGE2}:folded` });
    expect(a.asked).toEqual([K]);
  });
  it('K still archived: followed to J', async () => {
    const t = await resolveKeeperTarget(chain().pool, K, X, ask({ [K]: true }).fn);
    expect(t).toEqual({ ok: true, target: J, hops: [J], targetRecord: null });
  });
  it('could not ask: fold_failed (retried), never a guess', async () => {
    const t = await resolveKeeperTarget(chain().pool, K, X, ask({ [K]: null }).fn);
    expect(t).toEqual({ ok: false, reason: 'keeper_chain_unknown:unreachable' });
  });
});

describe('refix P3 - runMasterMergeFoldTx control flow (plain jest, runs in CI)', () => {
  const req: FoldRequest = { mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-11-14T10:00:00.000Z' };
  const NOW = '2026-11-14T12:00:00.000Z';
  const users = () => strictDb([{ id: 20, username: `m:${L}`, chips: 7777, stars: 3, level: 4, is_admin: true, stats: JSON.stringify({ masterUserId: L, masterUsername: 'old.slug' }) }]);
  const userWrites = (db: ReturnType<typeof strictDb>) => db.writes().filter((w) => w.sql.startsWith('UPDATE users'));

  it("a 'folded' record seen INSIDE the transaction: already_folded, ROLLBACK, nothing written", async () => {
    const db = users();
    db.folds.push({ merge_id: MERGE1, loser_master_id: L, keeper_master_id: K, target_master_id: K, status: 'folded', result: { keeperLocalId: 20, chipsMoved: 7777 }, seq: 99 });
    const out = await runMasterMergeFoldTx(db.pool, req, K, NOW, { targetRecord: null });
    expect(out).toMatchObject({ kind: 'done', result: { status: 'already_folded', keeperLocalId: 20, chipsMoved: 7777 } });
    expect(db.writes()).toEqual([]);
    expect(db.log[db.log.length - 1].sql).toBe('ROLLBACK');
    expect(db.byId(20).stats).toBe(JSON.stringify({ masterUserId: L, masterUsername: 'old.slug' }));
  });

  it('no loser row: a nothing_to_fold record and COMMIT, no users write', async () => {
    const db = strictDb([{ id: 10, username: `m:${K}`, stats: JSON.stringify({ masterUserId: K }) }]);
    const out = await runMasterMergeFoldTx(db.pool, req, K, NOW, { targetRecord: null });
    expect(out).toMatchObject({ kind: 'done', result: { status: 'nothing_to_fold', keeperLocalId: 10, chipsMoved: 0 } });
    expect(userWrites(db)).toEqual([]);
    expect(db.folds).toEqual([expect.objectContaining({ merge_id: MERGE1, status: 'nothing_to_fold', target_master_id: K })]);
    expect(db.log[db.log.length - 1].sql).toBe('COMMIT');
  });

  it('one loser row, no keeper row: exactly the RE-KEY update (masterUserId = keeper, token_version + 1, is_admin FALSE) + a folded record', async () => {
    const db = users();
    const out = await runMasterMergeFoldTx(db.pool, req, K, NOW, { targetRecord: null });
    expect(out).toMatchObject({ kind: 'done', result: { status: 'folded', rekeyed: true, keeperLocalId: 20, loserLocalId: 20, chipsMoved: 7777, starsMoved: 3 } });
    const w = userWrites(db);
    expect(w.map((x) => x.sql)).toEqual(['UPDATE users SET stats = $2, token_version = COALESCE(token_version, 0) + 1, is_admin = FALSE WHERE id = $1']);
    expect(w[0].params[0]).toBe(20);
    const s = JSON.parse(w[0].params[1]);
    expect(s).toMatchObject({ masterUserId: K, rekeyedFromMasterUserId: L, masterMergeFoldIds: [MERGE1] });
    expect(s.masterUsername).toBeUndefined();
    expect(db.byId(20)).toMatchObject({ chips: 7777, is_admin: false, token_version: 1 });
    expect(db.folds).toEqual([expect.objectContaining({ merge_id: MERGE1, status: 'folded', target_master_id: K })]);
    expect(db.log[db.log.length - 1].sql).toBe('COMMIT');
  });

  it("the keeper's own merge was folded AFTER the chain was resolved: keeper_chain_moved, ROLLBACK, nothing written", async () => {
    const db = users();
    // K -> J committed while this fold waited for lock K: K has no live row any more.
    db.folds.push({ merge_id: MERGE2, loser_master_id: K, keeper_master_id: J, target_master_id: J, status: 'folded', result: {}, seq: 5 });
    const out = await runMasterMergeFoldTx(db.pool, req, K, NOW, { targetRecord: null });
    expect(out).toEqual({ kind: 'refused', reason: 'keeper_chain_moved' });
    expect(db.writes()).toEqual([]);
    expect(db.log[db.log.length - 1].sql).toBe('ROLLBACK');
    expect(parseStatsColumn(db.byId(20).stats).masterUserId).toBe(L);
  });

  it('...but a record the chain walk read and did not follow (K restored on the master) lets the re-key to K go on', async () => {
    const db = users();
    db.folds.push({ merge_id: MERGE2, loser_master_id: K, keeper_master_id: J, target_master_id: J, status: 'folded', result: {}, seq: 5 });
    const out = await runMasterMergeFoldTx(db.pool, req, K, NOW, { targetRecord: `${MERGE2}:folded` });
    expect(out).toMatchObject({ kind: 'done', result: { status: 'folded', rekeyed: true, targetMasterId: K } });
  });
});

describe('refix P3 - the route', () => {
  const body = { mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, mergedAt: '2026-11-14T10:00:00Z' };
  const h = { 'x-merge-fold-key': KEY };
  const reKeyDb = () => strictDb([{ id: 20, username: `m:${L}`, chips: 50, stats: JSON.stringify({ masterUserId: L }) }]);

  it('loser not archived: 409 and the fold transaction never opens', async () => {
    const db = reKeyDb();
    const a = await handleMasterMergeFold(fakeDeps({ pool: db.pool, askArchived: async () => ({ archived: false, reason: 'ok' }) }), h, body);
    expect(a).toEqual({ status: 409, body: { success: false, error: 'loser_not_archived' } });
    expect(db.connects()).toBe(0);
    expect(db.writes()).toEqual([]);
  });

  it('answers 200 right after COMMIT: the post-COMMIT work runs detached (never past the master 8 s timeout)', async () => {
    const db = reKeyDb();
    let afterCalls = 0;
    const deps = fakeDeps({ pool: db.pool, afterFold: () => { afterCalls++; return new Promise<void>(() => { /* never settles */ }); } });
    const TIMEOUT = Symbol('timeout');
    let timer: NodeJS.Timeout | undefined;
    const a = await Promise.race([
      handleMasterMergeFold(deps, h, body),
      new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), 3000); }),
    ]);
    clearTimeout(timer);
    expect(a).not.toBe(TIMEOUT);
    expect(a).toMatchObject({ status: 200, body: { success: true, status: 'folded', rekeyed: true, keeperLocalId: 20 } });
    await new Promise((r) => setImmediate(r));
    expect(afterCalls).toBe(1);
  });

  it('a fold that could only START its transaction after FOLD_START_DEADLINE_MS (slow master answers) folds nothing: 500, retried', async () => {
    const db = reKeyDb();
    let t = 0;
    const lines: string[] = [];
    // the second clock read (just before the transaction) is 6 s after the first: the archived check
    // + the chain walk + the lock waits took longer than the deadline
    const a = await handleMasterMergeFold(fakeDeps({ pool: db.pool, clock: () => (t += 6000), log: (l) => lines.push(l) }), h, body);
    expect(FOLD_START_DEADLINE_MS).toBeLessThan(8000); // the master's own timeout (onlineMergeFold TIMEOUT_MS)
    expect(a).toEqual({ status: 500, body: { success: false, error: 'fold_failed' } });
    expect(db.connects()).toBe(0);
    expect(db.writes()).toEqual([]);
    expect(lines.some((l) => l.includes('"reason":"start_deadline"'))).toBe(true);
    // in time: folds
    const b = await handleMasterMergeFold(fakeDeps({ pool: db.pool, clock: () => 0 }), h, body);
    expect(b).toMatchObject({ status: 200, body: { status: 'folded' } });
  });

  it('a post-COMMIT failure is logged, never turned into an error answer or an unhandled rejection', async () => {
    const db = reKeyDb();
    const lines: string[] = [];
    const a = await handleMasterMergeFold(fakeDeps({ pool: db.pool, log: (l) => lines.push(l), afterFold: async () => { throw new Error('rehydrate down'); } }), h, body);
    expect(a.status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(lines.some((l) => l.includes('"event":"fold_after_failed"'))).toBe(true);
  });

  it('S1 review fix (log rule D-9): stdout carries 8-character id prefixes, never a full master / merge uuid; the audit row keeps them', async () => {
    const db = reKeyDb();
    const lines: string[] = [];
    const audits: Array<[string, string, any]> = [];
    const warn = jest.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try {
      const a = await handleMasterMergeFold(fakeDeps({
        pool: db.pool, log: (l: string) => lines.push(l), chipAlertThreshold: 1, audit: (x: string, y: string, z: any) => audits.push([x, y, z]),
      }), h, body);
      expect(a.status).toBe(200);
      const bad = await handleMasterMergeFold(fakeDeps({ pool: db.pool, log: (l) => lines.push(l), askArchived: async () => ({ archived: false, reason: 'ok' }) }), h, body);
      expect(bad.status).toBe(200);   // already folded: repeat line
    } finally {
      warn.mockRestore();
    }
    expect(lines.some((l) => l.includes('"event":"fold_done"'))).toBe(true);
    expect(lines.some((l) => l.includes('LARGE CHIP GRANT ALERT'))).toBe(true);
    for (const l of lines) {
      for (const full of [L, K, MERGE1]) expect(l).not.toContain(full);
    }
    expect(lines.some((l) => l.includes(`"loserMasterId":"${L.slice(0, 8)}"`))).toBe(true);
    const fold = audits.find(([, act]) => act === 'MASTER_MERGE_FOLD');
    expect(fold?.[2]).toMatchObject({ mergeId: MERGE1, loserMasterId: L, keeperMasterId: K, targetMasterId: K });
    expect(logId(`audit:123`)).toBe('audit:123');
    expect(logId(null)).toBeNull();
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

  /** The sign-in's fold-follow check, answering from the same `archived` map as the fold. */
  const foldFollow = (): FoldFollowConfig => ({ isArchived: (m: string) => deps().askArchived(m) });

  it('findLocalUserByMasterId(keeper) after a fold finds the keeper row; the loser id follows the fold to it', async () => {
    const { keeperId } = await seedPair();
    await fold(body1);
    expect(Number((await findLocalUserByMasterId(pool, K, { foldFollow: foldFollow() })).id)).toBe(keeperId);
    const before = identityResolverStats.foldFollowed;
    const viaLoser = await findLocalUserByMasterId(pool, L, { foldFollow: foldFollow() });
    expect(Number(viaLoser.id)).toBe(keeperId);
    expect(viaLoser.foldedFromMasterUserId).toBe(L);
    expect(Object.keys(viaLoser)).not.toContain('foldedFromMasterUserId');
    expect(identityResolverStats.foldFollowed).toBe(before + 1);
  });

  it('refix P1: a loser the master RESTORED after the fold no longer resolves to the keeper row, and a fold INTO him targets him', async () => {
    const { keeperId } = await seedPair();
    await fold(body1);
    archived[L] = false; // e.g. Users-page Unarchive, or Undo of a merge from before the build
    expect(await findLocalUserByMasterId(pool, L, { foldFollow: foldFollow() })).toBeNull();
    const xId = await insertUser({ username: `m:${X}`, chips: 333, stats: JSON.stringify({ masterUserId: X }) });
    const a = await fold({ mergeId: MERGE2, loserMasterId: X, keeperMasterId: L, mergedAt: '2026-11-15T10:00:00Z' });
    expect(a.body).toMatchObject({ status: 'folded', rekeyed: true, targetMasterId: L, keeperLocalId: xId });
    expect(Number((await user(keeperId)).chips)).toBe(1_251_000); // the keeper row got nothing of X
    expect(Number((await findLocalUserByMasterId(pool, L, { foldFollow: foldFollow() })).id)).toBe(xId);
  });

  it("refix P3: a keeper merged away WHILE a fold into him waited for its locks - refused (retried), then lands on the new keeper", async () => {
    const jId = await insertUser({ username: `m:${J}`, chips: 10, stats: JSON.stringify({ masterUserId: J }) });
    const kId = await insertUser({ username: `m:${K}`, chips: 20, stats: JSON.stringify({ masterUserId: K }) });
    const lId = await insertUser({ username: `m:${L}`, chips: 30, stats: JSON.stringify({ masterUserId: L }) });
    let otherFoldRan = false;
    // Fold A (L -> K) resolves its target (K has a row), then - before it gets its locks - fold B (K -> J) commits.
    const racingLock = async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
      if (!otherFoldRan) {
        otherFoldRan = true;
        const b = await fold({ mergeId: 'audit:7', loserMasterId: K, keeperMasterId: J, mergedAt: '2026-11-14T11:00:00Z' });
        expect(b.body).toMatchObject({ status: 'folded', keeperLocalId: jId });
      }
      return withMasterLock(id, fn);
    };
    const a1 = await fold(body1, { lock: racingLock });
    expect(a1).toEqual({ status: 500, body: { success: false, error: 'fold_failed' } });
    expect(JSON.parse((await user(lId)).stats).masterUserId).toBe(L); // not re-keyed to the archived K
    const a2 = await fold(body1); // the master's retry
    expect(a2.body).toMatchObject({ status: 'folded', targetMasterId: J, keeperLocalId: jId, chipsMoved: 30 });
    expect(Number((await user(jId)).chips)).toBe(60);
    expect(JSON.parse((await user(kId)).stats).mergedInto).toBe(jId);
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

  it('2026-11-26 (ON-3, online C1 x C3): a RE-KEY clears the website status the sweep gave the archived loser (one row and the split case)', async () => {
    await pool.query('ALTER TABLE users ADD COLUMN master_status TEXT');
    await pool.query('ALTER TABLE users ADD COLUMN master_status_at TIMESTAMPTZ');
    const loserId = await insertUser({ username: `m:${L}`, chips: 7777, master_status: 'archived', stats: JSON.stringify({ masterUserId: L }) });
    const a = await fold(body1);
    expect(a.body).toMatchObject({ status: 'folded', rekeyed: true, keeperLocalId: loserId });
    const r = await user(loserId);
    expect(r.master_status).toBeNull();
    expect(r.master_status_at).not.toBeNull();
    // the split case (two loser rows, no keeper row): the survivor is re-keyed and listed again
    const l1 = await insertUser({ username: 'sl1', chips: 10, master_status: 'archived', stats: JSON.stringify({ masterUserId: J }) });
    const l2 = await insertUser({ username: 'sl2', chips: 20, master_status: 'archived', stats: JSON.stringify({ masterUserId: J }) });
    archived['99999999-9999-4999-8999-999999999999'] = false;
    const b = await fold({ mergeId: 'audit:77', loserMasterId: J, keeperMasterId: '99999999-9999-4999-8999-999999999999', mergedAt: '2026-11-14T12:00:00Z' });
    expect(b.body).toMatchObject({ status: 'folded', rekeyed: true });
    const survivor = Number(b.body.keeperLocalId);
    expect([l1, l2]).toContain(survivor);
    expect((await user(survivor)).master_status).toBeNull();
    const tomb = survivor === l1 ? l2 : l1;
    expect((await user(tomb)).master_status).toBe('archived');   // a tombstone keeps what it had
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
