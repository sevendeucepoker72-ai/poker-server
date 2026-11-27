/**
 * 2026-11-26 (players/profiles build, ON-11 + ON-13; contract online C11, C12 note, R-9; owner
 * DEC-22 (a)).
 *
 * ON-11 - look-ups of ANOTHER player by id answer LISTABLE rows only, friends lists drop
 *   banned / merged / retired-guest / closed rows (an admin's friendships stay: R-9), and
 *   per-account limits:
 *   - publicIdentity: FRIEND_VISIBLE_USER_SQL = LISTABLE without the "not an admin" clause,
 *     a live binding that gains master_status with LISTABLE;
 *   - authManager.getListablePublicNames (the id lookup) filters by LISTABLE;
 *   - friendManager.listFriends joins only FRIEND_VISIBLE rows;
 *   - the REAL requestProfile / sendFriendRequest handlers: an unlisted id is "not found"; his
 *     OWN id (and own public id) is always answered; 30 profile look-ups a minute
 *     (profileData {notFound:true, code:'rate_limited'}), 20 friend requests an hour
 *     (friendError {code:'rate_limited', message}).
 * ON-13 - the All-Time board (authManager.getLeaderboard) ranks by RANKABLE (LISTABLE + not an
 *   unclaimed GuestNNNN row), like Daily / Weekly / Season.
 * Real Postgres (PGlite, skipped without PGLITE_PATH + --experimental-vm-modules): the predicates
 *   against rows of every kind.
 *
 * Fails on 9b06e47: getListablePublicNames / FRIEND_VISIBLE_USER_SQL / rankableUserSql did not
 * exist; requestProfile {userId} and sendFriendRequest {userId} answered banned / merged / admin
 * rows (getPublicNames, unfiltered), listFriends was unfiltered, there were no limits, and the
 * All-Time board listed an unclaimed guest at #49.
 */
import vm from 'vm';
import * as publicIdentity from '../src/social/publicIdentity';
import * as economyDb from '../src/economy/economyDb';
import { createWindowRateLimiter } from '../src/auth/rateLimit';
import { handlerSrc, load } from './helpers/indexSource';

// The real authManager / friendManager query through the module pool; capture their SQL.
const captured: Array<{ sql: string; params: unknown[] }> = [];
let queryImpl: ((sql: string, params: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>) | null = null;
jest.mock('pg', () => ({
  Pool: class FakePool {
    on(): this { return this; }
    async query(sql: string, params: unknown[] = []): Promise<unknown> {
      captured.push({ sql, params });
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

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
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
beforeEach(() => { captured.length = 0; queryImpl = null; });
afterEach(() => { publicIdentity.setListableMasterStatusFilter(false); });

describe('ON-11 / ON-13 - the predicates', () => {
  it('FRIEND_VISIBLE = LISTABLE without the admin clause; both gain master_status together (live bindings)', () => {
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toContain('COALESCE(banned, FALSE) = FALSE');
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toContain(`position('"mergedInto"' in COALESCE(stats::text, '')) = 0`);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toContain(`position('"claimedBy"' in COALESCE(stats::text, '')) = 0`);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).not.toContain('is_admin');
    expect(publicIdentity.LISTABLE_USER_SQL).toContain('COALESCE(is_admin, FALSE) = FALSE');
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).not.toContain('master_status');
    publicIdentity.setListableMasterStatusFilter(true);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toContain('AND master_status IS NULL');
    expect(publicIdentity.LISTABLE_USER_SQL).toContain('AND master_status IS NULL');
    publicIdentity.setListableMasterStatusFilter(false);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).not.toContain('master_status');
  });

  it('review fix: FRIEND_VISIBLE is DERIVED from LISTABLE - exactly LISTABLE minus the admin clause, before and after the master_status switch', () => {
    const minusAdmin = (sql: string) => sql.replace(`${publicIdentity.LISTABLE_ONLY_ADMIN_CLAUSE_SQL} AND `, '');
    expect(publicIdentity.LISTABLE_ONLY_ADMIN_CLAUSE_SQL).toBe('COALESCE(is_admin, FALSE) = FALSE');
    // the predicate text is unchanged by the refactor (every query that embeds it, every index plan)
    // + ON-12 (2026-11-26, DEC-22): the retired-unclaimed-guest clause, appended at the END.
    expect(publicIdentity.LISTABLE_USER_SQL).toBe(`COALESCE(banned, FALSE) = FALSE AND COALESCE(is_admin, FALSE) = FALSE AND position('"mergedInto"' in COALESCE(stats::text, '')) = 0 AND position('"claimedBy"' in COALESCE(stats::text, '')) = 0 AND position('"guestRetiredAt"' in COALESCE(stats::text, '')) = 0`);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toBe(minusAdmin(publicIdentity.LISTABLE_USER_SQL));
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).not.toBe(publicIdentity.LISTABLE_USER_SQL);
    publicIdentity.setListableMasterStatusFilter(true);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toBe(minusAdmin(publicIdentity.LISTABLE_USER_SQL));
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL.endsWith(' AND master_status IS NULL')).toBe(true);
    publicIdentity.setListableMasterStatusFilter(false);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toBe(minusAdmin(publicIdentity.LISTABLE_USER_SQL));
  });

  it('rankableUserSql = LISTABLE + the unclaimed-guest clause = economyDb.RANKABLE_USER_SQL (same text as before)', () => {
    expect(publicIdentity.rankableUserSql()).toBe(`${publicIdentity.LISTABLE_USER_SQL} AND NOT (username ~ '^Guest[0-9]+$' AND position('"masterUserId"' in COALESCE(stats::text, '')) = 0)`);
    expect(economyDb.RANKABLE_USER_SQL).toBe(publicIdentity.rankableUserSql());
    publicIdentity.setListableMasterStatusFilter(true);
    expect(economyDb.RANKABLE_USER_SQL).toBe(publicIdentity.rankableUserSql());
    expect(publicIdentity.rankableUserSql()).toContain('master_status IS NULL');
  });
});

describe('ON-11 / ON-13 - the real queries (fake pool)', () => {
  it('getLeaderboard (All-Time) ranks by RANKABLE: unclaimed GuestNNNN rows are left out', async () => {
    await am.getLeaderboard(50, 'alltime');
    const q = norm(captured[0].sql);
    expect(q).toContain(`username ~ '^Guest[0-9]+$' AND position('"masterUserId"' in COALESCE(stats::text, '')) = 0`);
    expect(q).toContain('COALESCE(is_admin, FALSE) = FALSE');
  });

  it('getListablePublicNames filters by LISTABLE; getPublicNames (names of accounts already held) does not', async () => {
    queryImpl = async () => ({ rows: [{ id: 5, display_name: 'Ace High' }] });
    expect([...(await am.getListablePublicNames([5, 5, -1, 0]))]).toEqual([[5, 'Ace High']]);
    expect(norm(captured[0].sql)).toBe(`SELECT id, display_name FROM users WHERE id = ANY($1::int[]) AND ${publicIdentity.LISTABLE_USER_SQL}`);
    expect(captured[0].params).toEqual([[5]]);
    await am.getPublicNames([5]);
    expect(norm(captured[1].sql)).toBe('SELECT id, display_name FROM users WHERE id = ANY($1::int[])');
    expect((await am.getListablePublicNames([])).size).toBe(0);
  });

  it('listFriends joins only FRIEND_VISIBLE rows (statuses and names unchanged)', async () => {
    queryImpl = async () => ({ rows: [
      { user_lo: 3, user_hi: 9, requested_by: 9, status: 'pending', other_id: 9, other_name: 'Ace High' },
      { user_lo: 2, user_hi: 3, requested_by: 3, status: 'accepted', other_id: 2, other_name: '3035550100' },
    ] });
    expect(await fm.listFriends(3)).toEqual([
      { userId: 9, username: 'Ace High', status: 'pending_in' },
      { userId: 2, username: 'Player', status: 'accepted' },
    ]);
    expect(norm(captured[0].sql)).toContain(`JOIN (SELECT id, display_name FROM users WHERE ${publicIdentity.FRIEND_VISIBLE_USER_SQL}) u ON u.id = (CASE WHEN f.user_lo=$1 THEN f.user_hi ELSE f.user_lo END)`);
  });
});

function fakeSocket(id: string) {
  const emitted: Array<[string, any]> = [];
  const handlers: Record<string, (...a: any[]) => any> = {};
  return { id, emitted, handlers, connected: true, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]), join() {}, leave() {} };
}

describe('ON-11 - the REAL requestProfile / sendFriendRequest handlers', () => {
  const PROFILE = handlerSrc('requestProfile', "\n      socket.emit('profileData', emptyProfile);\n    }\n  });\n");
  const FRIEND = handlerSrc('sendFriendRequest', '\n  });\n');
  // Accounts: 7 = the viewer (an ADMIN row: not listable), 8 = a normal listed player, 9 = a banned row.
  const LISTED = new Set([8]);
  const ALL = new Map([[7, 'Viewer'], [8, 'Ace High'], [9, 'Banned Guy']]);
  const PUBLIC_IDS = new Map([[7, 'p000000000000007'], [8, 'p000000000000008'], [9, 'p000000000000009']]);
  function world() {
    const io = { to: () => ({ emit() {} }) };
    const scope = {
      io, profileLookupLimiter: createWindowRateLimiter(30, 60_000), friendRequestLimiter: createWindowRateLimiter(20, 60 * 60_000),
      listedLookupStats: { profileRateLimited: 0, friendRequestRateLimited: 0, profileNotListed: 0, friendTargetNotListed: 0 },
      authSessions: new Map<string, any>([['s7', { userId: 7, username: 'm:7' }]]),
      getListablePublicNames: async (ids: number[]) => new Map(ids.filter((i) => LISTED.has(i)).map((i) => [i, ALL.get(i)!])),
      getPublicNames: async (ids: number[]) => new Map(ids.filter((i) => ALL.has(i)).map((i) => [i, ALL.get(i)!])),
      userIdForPublicId: async (p: string) => { for (const [id, pid] of PUBLIC_IDS) if (pid === p && LISTED.has(id)) return id; return null; },
      publicIdsFor: async (ids: number[]) => new Map(ids.map((i) => [i, PUBLIC_IDS.get(i)!])),
      publicNameForUser: async (id: number) => ALL.get(id),
      findUsersByDisplayName: async () => [],
      isPublicDisplayName: () => true,
      getPool: () => ({ query: async (_s: string, p: unknown[]) => ({ rows: ALL.has(Number(p[0])) ? [{ level: 3, xp: 10, stats: '{}', achievements: '[]' }] : [] }) }),
      progressionManager: { userRecord: () => null, getSeasonXp: () => 0 },
      socketAtQualifierTable: () => null, loadInventory: async () => [], seasonXpOf: () => 0, vipTierForSeasonXp: () => null,
      sendFriendRequest: async () => ({ ok: true, status: 'pending' }),
      console: { log() {}, warn() {}, error() {} },
    };
    const { exports: wire } = load(`function wire(socket) {\n${PROFILE}\n${FRIEND}\n}`, scope, 'wire');
    const sock = fakeSocket('s7');
    (wire as any)(sock);
    return { sock, scope };
  }
  const last = (s: ReturnType<typeof fakeSocket>) => s.emitted[s.emitted.length - 1];

  it('requestProfile {userId}: a listed player is answered; an unlisted (banned) row is notFound', async () => {
    const w = world();
    await w.sock.handlers.requestProfile({ userId: 8 });
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ userId: 8, displayName: 'Ace High', isYou: false })]);
    await w.sock.handlers.requestProfile({ userId: 9 });
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ userId: 9, notFound: true })]);
    expect(last(w.sock)[1].displayName).toBeUndefined();
    expect(w.scope.listedLookupStats.profileNotListed).toBe(1);
  });

  it("his OWN profile (an admin row: not listable) is always answered - by id and by his own public id", async () => {
    const w = world();
    await w.sock.handlers.requestProfile({ userId: 7 });
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ userId: 7, displayName: 'Viewer', isYou: true })]);
    await w.sock.handlers.requestProfile({ publicId: 'p000000000000007' });
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ publicId: 'p000000000000007', displayName: 'Viewer', isYou: true })]);
    await w.sock.handlers.requestProfile({ publicId: 'p000000000000009' });   // someone else's unlisted row
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ notFound: true })]);
  });

  it('31 look-ups of OTHER players in a minute: the 31st is {notFound, code:rate_limited}; his own profile is never limited', async () => {
    const w = world();
    for (let i = 0; i < 30; i++) await w.sock.handlers.requestProfile({ userId: 8 });
    expect(last(w.sock)[1].notFound).toBeUndefined();
    await w.sock.handlers.requestProfile({ userId: 8 });
    expect(last(w.sock)).toEqual(['profileData', { username: '', userId: 8, notFound: true, code: 'rate_limited' }]);
    await w.sock.handlers.requestProfile({ userId: 7 });
    expect(last(w.sock)).toEqual(['profileData', expect.objectContaining({ isYou: true })]);
    expect(w.scope.listedLookupStats.profileRateLimited).toBe(1);
  });

  it('sendFriendRequest {userId}: an unlisted row is "Player not found"; the 21st request in an hour is friend_rate_limited', async () => {
    const w = world();
    await w.sock.handlers.sendFriendRequest({ userId: 9 });
    expect(last(w.sock)).toEqual(['friendError', { message: 'Player not found', code: 'friend_not_found' }]);
    expect(w.scope.listedLookupStats.friendTargetNotListed).toBe(1);
    await w.sock.handlers.sendFriendRequest({ userId: 8 });
    expect(w.sock.emitted.some(([e]) => e === 'friendRequestSent')).toBe(true);
    for (let i = 0; i < 18; i++) await w.sock.handlers.sendFriendRequest({ userId: 8 });
    await w.sock.handlers.sendFriendRequest({ userId: 8 });
    expect(last(w.sock)).toEqual(['friendError', { code: 'friend_rate_limited', message: 'Too many friend requests - try again later.' }]);
    expect(w.scope.listedLookupStats.friendRequestRateLimited).toBe(1);
  });

  it("review fix: the friend-request limit's code is NOT the invites' rate_limited (the live FriendSystem words that 'Wait a minute' and drops its invite-sent state)", () => {
    // Live poker-3d a233db2: FriendSystem shows inviteErrorText(d) || FRIEND_ERRORS[d.code] || d.message, and
    // inviteErrorText knows exactly these codes; an unknown code reaches `message` (the 1-hour wording).
    const INVITE_CODES = ['invite_not_seated', 'invite_not_joinable', 'not_friends', 'rate_limited', 'invite_target_offline'];
    const FRIEND_PANEL_CODES = ['friend_not_found', 'friend_name_ambiguous', ...INVITE_CODES];
    const FRIEND = handlerSrc('sendFriendRequest', '\n  });\n');
    const codes = [...FRIEND.matchAll(/friendRequestLimiter[\s\S]*?code: '([a-z_]+)'/g)].map((m) => m[1]);
    expect(codes).toEqual(['friend_rate_limited']);
    expect(FRIEND_PANEL_CODES).not.toContain(codes[0]);
  });
});

// ─── Real Postgres (PGlite) ───────────────────────────────────────────────────
let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

describeDb('the predicates on Postgres (PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  const q = async (sql: string, params: unknown[] = []) => {
    const r = await db.query(sql, params);
    return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  beforeEach(async () => {
    db = new PGlite();
    await db.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT, chips BIGINT DEFAULT 50000,
      level INT DEFAULT 1, stats TEXT DEFAULT '{}', is_admin BOOLEAN DEFAULT FALSE, banned BOOLEAN DEFAULT FALSE, master_status TEXT)`);
    await db.query(`CREATE TABLE friendships (id SERIAL PRIMARY KEY, user_lo INT NOT NULL, user_hi INT NOT NULL, requested_by INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`);
    const rows: Array<[string, string | null, number, string, boolean, boolean, string | null]> = [
      ['m:a', 'Ann L.', 90_000, '{"masterUserId":"a"}', false, false, null],        // 1 listed player
      ['Guest1234', null, 900_000, '{}', false, false, null],                         // 2 unclaimed guest (the #49 case)
      ['m:admin', 'Site Admin', 80_000, '{"masterUserId":"s"}', true, false, null],    // 3 site admin
      ['m:b', 'Banned B.', 70_000, '{"masterUserId":"b"}', false, true, null],         // 4 banned
      ['merged-5', 'Old', 60_000, '{"masterUserId":"c","mergedInto":1}', false, false, null], // 5 tombstone
      ['Guest77', 'Gus', 50_000, '{"claimedBy":1}', false, false, null],              // 6 retired (claimed) guest
      ['m:d', 'Closed D.', 40_000, '{"masterUserId":"d"}', false, false, 'archived'], // 7 closed website account
      ['Guest88', 'Linked', 30_000, '{"masterUserId":"e"}', false, false, null],      // 8 a guest-named row with a master stamp
    ];
    for (const r of rows) await db.query('INSERT INTO users (username, display_name, chips, stats, is_admin, banned, master_status) VALUES ($1,$2,$3,$4,$5,$6,$7)', r);
    for (const other of [2, 3, 4, 5, 6, 7, 8]) await db.query("INSERT INTO friendships (user_lo, user_hi, requested_by, status) VALUES (1, $1, $1, 'accepted')", [other]);
  });
  afterEach(async () => { await db.close(); });

  it('All-Time board: the unclaimed guest and every unlisted row are out; the master-stamped Guest row stays', async () => {
    publicIdentity.setListableMasterStatusFilter(true);
    const board = await am.getLeaderboard(50, 'alltime', { query: q });
    expect(board.map((e) => e.userId)).toEqual([1, 8]);
  });

  it('getListablePublicNames: only listed rows answer an id lookup', async () => {
    publicIdentity.setListableMasterStatusFilter(true);
    const names = await am.getListablePublicNames([1, 2, 3, 4, 5, 6, 7, 8], { query: q });
    expect([...names.keys()].sort()).toEqual([1, 2, 8]);   // the unclaimed guest is still LISTABLE (DEC-22: All-Time only)
  });

  it("listFriends: banned / tombstone / retired guest / closed rows drop out; the site admin's friendship stays", async () => {
    publicIdentity.setListableMasterStatusFilter(true);
    queryImpl = (sql, params) => q(sql, params);
    const friends = await fm.listFriends(1);
    expect(friends.map((f) => f.userId).sort()).toEqual([2, 3, 8]);
    expect(await db.query('SELECT COUNT(*)::int AS n FROM friendships')).toMatchObject({ rows: [{ n: 7 }] });   // nothing deleted
  });
});
