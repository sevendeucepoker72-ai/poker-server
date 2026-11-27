/**
 * 2026-11-26 (players/profiles build, ON-4; contract online C4 + R-9) - incoming .online friend
 * requests are counted and pushed: `friendRequestsPending {count}` after every sign-in, to the
 * recipient after a new request (and `friendRequestReceived` gains an additive `pendingCount`),
 * and to the acting account after accept / decline (removeFriend). The count = `pending` rows the
 * OTHER party sent, whose party passes FRIEND_VISIBLE_USER_SQL (listFriends' `pending_in` rows).
 * The live lobby never showed incoming requests: 0 friendships ever completed.
 *
 * Fails on 4a83551: no count, no event, no pendingCount.
 */
import vm from 'vm';
import * as publicIdentity from '../src/social/publicIdentity';
import { SRC, slice, fnSrc, load, flush } from './helpers/indexSource';
import { createWindowRateLimiter } from '../src/auth/rateLimit';

let queryImpl: ((sql: string, params: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>) | null = null;
jest.mock('pg', () => ({
  Pool: class FakePool {
    on(): this { return this; }
    async query(sql: string, params: unknown[] = []): Promise<unknown> {
      return queryImpl ? queryImpl(sql, params) : { rows: [], rowCount: 0 };
    }
    async connect(): Promise<unknown> { return { query: (s: string, p?: unknown[]) => this.query(s, p), release: () => undefined }; }
    async end(): Promise<void> {}
  },
  types: { setTypeParser() {} },
}));
/* eslint-disable @typescript-eslint/no-var-requires */
const am = require('../src/auth/authManager') as typeof import('../src/auth/authManager');
const fm = require('../src/social/friendManager') as typeof import('../src/social/friendManager');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeAll(async () => {
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://fake:fake@127.0.0.1:1/fake';
  const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
  const quietW = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try { await am.initDB(); } finally {
    quiet.mockRestore(); quietW.mockRestore();
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
  }
});
afterEach(() => { queryImpl = null; publicIdentity.setListableMasterStatusFilter(false); });

// Real Postgres (PGlite), the repo pattern: skipped without PGLITE_PATH + --experimental-vm-modules.
let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const describeDb = PGlite && typeof (vm as any).SourceTextModule === 'function' ? describe : describe.skip;

describeDb('pendingFriendRequestCount (real SQL on PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  const q = async (sql: string, params: unknown[] = []) => {
    const r = await db.query(sql, params);
    return { rows: r.rows as any[], rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  beforeEach(async () => {
    db = new PGlite();
    await db.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT,
      stats TEXT DEFAULT '{}', is_admin BOOLEAN DEFAULT FALSE, banned BOOLEAN DEFAULT FALSE, master_status TEXT)`);
    await db.query(`CREATE TABLE friendships (id SERIAL PRIMARY KEY, user_lo INT NOT NULL, user_hi INT NOT NULL, requested_by INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`);
    const rows: Array<[string, string, string, boolean, boolean, string | null]> = [
      ['m:me', 'Me', '{"masterUserId":"a"}', false, false, null],          // 1 the viewer
      ['m:x', 'Asks Me', '{"masterUserId":"b"}', false, false, null],      // 2 sent ME a request
      ['m:y', 'I Asked', '{"masterUserId":"c"}', false, false, null],      // 3 I sent HIM one (outgoing: not counted)
      ['m:z', 'Friend', '{"masterUserId":"d"}', false, false, null],       // 4 accepted (not counted)
      ['m:ban', 'Banned', '{"masterUserId":"e"}', false, true, null],      // 5 banned sender (not counted)
      ['m:adm', 'Admin', '{"masterUserId":"f"}', true, false, null],       // 6 site admin sender (COUNTED: R-9)
      ['m:cls', 'Closed', '{"masterUserId":"g"}', false, false, 'deleted'],// 7 closed website account (not counted once the filter is on)
      ['old-8', 'Tomb', '{"mergedInto":2}', false, false, null],           // 8 merge tombstone sender (not counted)
    ];
    for (const r of rows) await db.query('INSERT INTO users (username, display_name, stats, is_admin, banned, master_status) VALUES ($1,$2,$3,$4,$5,$6)', r);
    const fr: Array<[number, number, number, string]> = [
      [1, 2, 2, 'pending'], [1, 3, 1, 'pending'], [1, 4, 4, 'accepted'], [1, 5, 5, 'pending'], [1, 6, 6, 'pending'], [1, 7, 7, 'pending'], [1, 8, 8, 'pending'],
    ];
    for (const f of fr) await db.query('INSERT INTO friendships (user_lo, user_hi, requested_by, status) VALUES ($1,$2,$3,$4)', f);
    queryImpl = (sql, params) => q(sql, params);
  });
  afterEach(async () => { await db.close(); });

  it("counts only INCOMING pending requests from friend-visible parties (an admin's counts; banned / tombstone / closed do not)", async () => {
    expect(await fm.pendingFriendRequestCount(1)).toBe(3);   // 2, 6, 7 (the master_status clause is not proven yet)
    publicIdentity.setListableMasterStatusFilter(true);
    expect(await fm.pendingFriendRequestCount(1)).toBe(2);   // 2, 6
    // The same rows listFriends shows as pending_in (the badge and the list agree).
    const pendingIn = (await fm.listFriends(1)).filter((f) => f.status === 'pending_in').map((f) => f.userId).sort();
    expect(pendingIn).toEqual([2, 6]);
    expect(await fm.pendingFriendRequestCount(3)).toBe(1);   // 3 received mine
    expect(await fm.pendingFriendRequestCount(4)).toBe(0);
    expect(await db.query('SELECT COUNT(*)::int AS n FROM friendships')).toMatchObject({ rows: [{ n: 7 }] });   // read-only
  });
});

describe('pendingFriendRequestCount (no DB)', () => {
  it('the query: pending rows the OTHER party sent, joined to FRIEND_VISIBLE users', async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    queryImpl = async (sql, params) => { seen.push({ sql, params }); return { rows: [{ n: 5 }] }; };
    expect(await fm.pendingFriendRequestCount(9)).toBe(5);
    const sql = seen[0].sql.replace(/\s+/g, ' ');
    expect(sql).toContain(`JOIN (SELECT id FROM users WHERE ${publicIdentity.FRIEND_VISIBLE_USER_SQL}) u`);
    expect(sql).toContain("f.status='pending' AND f.requested_by<>$1");
    expect(seen[0].params).toEqual([9]);
    queryImpl = async () => ({ rows: [{ n: null }] });
    expect(await fm.pendingFriendRequestCount(9)).toBe(0);
  });

  it('a non-integer / non-positive id is 0 without a query', async () => {
    const seen: string[] = [];
    queryImpl = async (sql) => { seen.push(sql); return { rows: [] }; };
    for (const bad of [0, -3, NaN, 1.5, undefined as any]) expect(await fm.pendingFriendRequestCount(bad)).toBe(0);
    expect(seen).toEqual([]);
  });
});

describe('the friend handlers push the count (REAL src/index.ts)', () => {
  const FRIENDS = slice('  // ========== Friends (durable, Postgres)', "other !== auth.userId) void pushFriendRequestCount(other);\n  });\n");
  const HELPERS = [fnSrc('async function friendRequestCountOf('), fnSrc('async function pushFriendRequestCount(')].join('\n');

  function world(opts: { counts?: Record<number, number>; countFails?: boolean; sendStatus?: string } = {}) {
    const authSessions = new Map<string, any>([['S1', { userId: 1 }], ['S2', { userId: 2 }], ['S2b', { userId: 2 }], ['S3', { userId: 3 }]]);
    const toEmits: Array<[string, string, any]> = [];
    const counts = opts.counts || { 1: 4, 2: 1, 3: 0 };
    const scope: Record<string, unknown> = {
      authSessions, playerSessions: new Map(),
      io: { to: (sid: string) => ({ emit: (ev: string, d: any) => { toEmits.push([sid, ev, d]); } }) },
      pendingFriendRequestCount: async (uid: number) => { if (opts.countFails) throw new Error('db down'); return counts[uid] ?? 0; },
      listFriends: async () => [], publicIdsFor: async () => new Map([[1, 'p000000000000001']]),
      friendRequestLimiter: createWindowRateLimiter(20, 60 * 60_000),
      listedLookupStats: { profileRateLimited: 0, friendRequestRateLimited: 0, profileNotListed: 0, friendTargetNotListed: 0 },
      getListablePublicNames: async (ids: number[]) => new Map(ids.map((i) => [i, `P${i}`])),
      userIdForPublicId: async () => null, findUsersByDisplayName: async () => [],
      sendFriendRequest: async () => ({ ok: true, status: opts.sendStatus || 'pending' }),
      publicNameForUser: async (uid: number) => `Player ${uid}`,
      acceptFriendRequest: async () => ({ ok: true }), removeFriend: async () => ({ ok: true }),
    };
    const { exports, stubbed } = load(`${HELPERS}\nfunction wire(socket) {\n${FRIENDS}\n}`, scope, '{ wire, pushFriendRequestCount }');
    const mk = (id: string) => {
      const emitted: Array<[string, any]> = [];
      const handlers: Record<string, any> = {};
      const socket = { id, emitted, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]) };
      exports.wire(socket);
      return { socket, emitted, call: async (ev: string, d?: any) => { await handlers[ev](d); await flush(); } };
    };
    return { mk, toEmits, stubbed, m: exports };
  }

  it("a new request: the recipient's every socket gets friendRequestReceived + pendingCount and friendRequestsPending {count}", async () => {
    const w = world();
    await w.mk('S1').call('sendFriendRequest', { userId: 2 });
    expect(w.toEmits).toEqual([
      ['S2', 'friendRequestReceived', { from: 'Player 1', fromPublicId: 'p000000000000001', pendingCount: 1 }],
      ['S2', 'friendRequestsPending', { count: 1 }],
      ['S2b', 'friendRequestReceived', { from: 'Player 1', fromPublicId: 'p000000000000001', pendingCount: 1 }],
      ['S2b', 'friendRequestsPending', { count: 1 }],
    ]);
    expect([...w.stubbed].filter((n) => !n.includes('.'))).toEqual([]);
  });

  it('a request that ACCEPTED his own pending one also re-sends HIS count', async () => {
    const w = world({ sendStatus: 'accepted' });
    await w.mk('S1').call('sendFriendRequest', { userId: 2 });
    expect(w.toEmits).toContainEqual(['S1', 'friendRequestsPending', { count: 4 }]);
  });

  it('an unreadable count: the toast still goes (no pendingCount), no count event', async () => {
    const w = world({ countFails: true });
    await w.mk('S1').call('sendFriendRequest', { userId: 2 });
    expect(w.toEmits).toEqual([
      ['S2', 'friendRequestReceived', { from: 'Player 1', fromPublicId: 'p000000000000001' }],
      ['S2b', 'friendRequestReceived', { from: 'Player 1', fromPublicId: 'p000000000000001' }],
    ]);
    expect(w.toEmits.every(([, , d]) => !('pendingCount' in d))).toBe(true);
  });

  it('accept: the acting account gets its new count; decline (removeFriend): both accounts get theirs', async () => {
    const w = world();
    const s2 = w.mk('S2');
    await s2.call('acceptFriendRequest', { userId: 1 });
    expect(s2.emitted).toContainEqual(['friendsChanged', undefined]);
    expect(w.toEmits.filter(([, ev]) => ev === 'friendRequestsPending')).toEqual([['S2', 'friendRequestsPending', { count: 1 }], ['S2b', 'friendRequestsPending', { count: 1 }]]);
    w.toEmits.length = 0;
    await s2.call('removeFriend', { userId: 3 });
    expect(w.toEmits.filter(([, ev]) => ev === 'friendRequestsPending')).toEqual([
      ['S2', 'friendRequestsPending', { count: 1 }], ['S2b', 'friendRequestsPending', { count: 1 }], ['S3', 'friendRequestsPending', { count: 0 }],
    ]);
  });

  it('pushFriendRequestCount(uid, socket) sends to that ONE socket; never throws', async () => {
    const w = world();
    const one: Array<[string, any]> = [];
    expect(await w.m.pushFriendRequestCount(1, { emit: (e: string, d: any) => one.push([e, d]) })).toBe(4);
    expect(one).toEqual([['friendRequestsPending', { count: 4 }]]);
    expect(w.toEmits).toEqual([]);
    const bad = world({ countFails: true });
    await expect(bad.m.pushFriendRequestCount(1)).resolves.toBeNull();
  });

  it('every sign-in sends it: hydrateAndPushProgress (OIDC, ticket, resume, guest claim) and the waitlist link', () => {
    const h = fnSrc('async function hydrateAndPushProgress(');
    expect(h).toContain('if (authSessions.get(socket.id)?.userId === userId) void pushFriendRequestCount(userId, socket);');
    const wl = SRC.slice(SRC.indexOf("afterSignInIdentitySync(socket, 'joinWithWaitlistContext');"), SRC.indexOf("afterSignInIdentitySync(socket, 'joinWithWaitlistContext');") + 400);
    expect(wl).toContain('void pushFriendRequestCount(seatedAuth.userId, socket);');
  });
});
