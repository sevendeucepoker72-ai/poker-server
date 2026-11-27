/**
 * 2026-11-26 (players/profiles build, ON-2; owner DEC-21 (a); contract auth C7.1 + R-8 / R-24):
 * .online admin = the website's site admins, decided per admin action.
 *
 * - adminReasonFromMe: every mapping row (empty roles never revokes, archived revokes,
 *   leagueAdmin alone is denied, unreachable denies).
 * - createOnlineAdmin.decide: the mirror writes only on a DEFINITIVE answer and only on the
 *   account's own row; the kill switch; not_signed_in.
 * - fetchMasterMe (auth/masterMe.ts): 60 s / 10 s cache, one request for concurrent asks, no
 *   key = no call, canonical key, bounded.
 * - src/index.ts wiring: no admin handler gates on the local column any more; adminToggleAdmin
 *   never writes (admin_from_website); masterStillAdmin uses the same rule.
 * - scripts/retire-legacy-admin-seed.ts on PGlite (skipped without PGLITE_PATH +
 *   --experimental-vm-modules, as tests/masterMergeFold.test.ts).
 */
import vm from 'vm';
import {
  adminReasonFromMe, stillAdminFromMe, createOnlineAdmin, loginClaimSetsAdminMirror, ADMIN_FROM_WEBSITE_ERROR,
  type OnlineAdminDeps, type OnlineAdminRow,
} from '../src/auth/onlineAdmin';
import { createMasterMeClient, masterMeKey, isDefinitiveMasterMe } from '../src/auth/masterMe';
import { SRC, fnSrc, handlerSrc, load, slice } from './helpers/indexSource';
import { findLegacyAdminSeedRows, retireLegacyAdminSeed } from '../scripts/retire-legacy-admin-seed';
import { seedRetireMode, seedRetireMax, runSeedRetireBootOp, seedRetireStats } from '../src/auth/legacyAdminSeed';

const M1 = '7cb738db-1111-4222-8333-444455556666';
const M2 = '6d525ddf-aaaa-4bbb-8ccc-ddddeeeeffff';

describe('adminReasonFromMe — the DEC-21 (a) mapping (Pattern C: an empty list is no answer)', () => {
  it.each([
    ['no answer (null)', null, 'admin_check_unavailable'],
    ['not an object', 'x', 'admin_check_unavailable'],
    ['roles missing', { id: M1 }, 'admin_check_unavailable'],
    ['roles not an array', { roles: 'siteAdmin' }, 'admin_check_unavailable'],
    ['EMPTY roles', { roles: [] }, 'admin_check_unavailable'],
    ['archived site admin', { roles: ['siteAdmin'], archived: true }, 'not_site_admin'],
    ['archived with empty roles', { roles: [], archived: true }, 'not_site_admin'],
    ['siteAdmin', { roles: ['player', 'siteAdmin'], archived: false }, 'site_admin'],
    ['admin', { roles: ['admin'] }, 'site_admin'],
    ['leagueAdmin alone', { roles: ['leagueAdmin', 'player'] }, 'not_site_admin'],
    ['leagueOwner + dealer', { roles: ['leagueOwner', 'dealer'] }, 'not_site_admin'],
    ['snake_case is not a role name', { roles: ['site_admin'] }, 'not_site_admin'],
  ])('%s', (_label, me, want) => {
    expect(adminReasonFromMe(me)).toBe(want);
  });

  it('masterStillAdmin view: true / false / null (could not tell)', () => {
    expect(stillAdminFromMe({ roles: ['siteAdmin'] })).toBe(true);
    expect(stillAdminFromMe({ roles: ['leagueAdmin'] })).toBe(false);
    expect(stillAdminFromMe({ roles: ['siteAdmin'], archived: true })).toBe(false);
    expect(stillAdminFromMe({ roles: [] })).toBeNull();
    expect(stillAdminFromMe(null)).toBeNull();
  });
});

function harness(o: {
  me?: unknown; row?: OnlineAdminRow | null; fromMaster?: boolean; legacy?: boolean; fetchThrows?: boolean; setMirrorThrows?: boolean;
}) {
  const writes: Array<[number, boolean]> = [];
  const audits: Array<[string, string, any]> = [];
  const asked: string[] = [];
  let row = o.row === undefined ? { stats: JSON.stringify({ masterUserId: M1 }), is_admin: false } : o.row;
  const deps: OnlineAdminDeps = {
    fetchMe: async (m) => { asked.push(m); if (o.fetchThrows) throw new Error('boom'); return o.me ?? null; },
    loadRow: async () => row,
    setMirror: async (id, v) => {
      if (o.setMirrorThrows) throw new Error('db down');
      writes.push([id, v]);
      if (row) row = { ...row, is_admin: v };
      return true;
    },
    audit: (a, b, c) => audits.push([a, b, c]),
    fromMaster: () => o.fromMaster !== false,
    legacyIsAdmin: async () => o.legacy === true,
    log: () => undefined,
  };
  return { admin: createOnlineAdmin(deps), writes, audits, asked };
}

describe('createOnlineAdmin.decide — per action, mirror only on a definitive answer', () => {
  it('a website site admin is ALLOWED and his row mirrors TRUE (once)', async () => {
    const h = harness({ me: { roles: ['siteAdmin'] } });
    expect(await h.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: true, reason: 'site_admin' });
    expect(h.writes).toEqual([[5, true]]);
    await h.admin.decide({ userId: 5, masterUserId: M1 });
    expect(h.writes).toEqual([[5, true]]);   // already TRUE: no second write
    expect(h.admin.stats()).toMatchObject({ allowed: 2, mirrorGranted: 1 });
  });

  it('a league admin alone is DENIED and a TRUE mirror is cleared, audited ADMIN_SYNC_REVOKED', async () => {
    const h = harness({ me: { roles: ['leagueAdmin'] }, row: { stats: { masterUserId: M1 }, is_admin: true } });
    expect(await h.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: false, reason: 'not_site_admin' });
    expect(h.writes).toEqual([[5, false]]);
    expect(h.audits).toEqual([['SYSTEM', 'ADMIN_SYNC_REVOKED', { targetUserId: 5 }]]);
  });

  it('an ARCHIVED master is denied and revoked', async () => {
    const h = harness({ me: { roles: ['siteAdmin'], archived: true }, row: { stats: { masterUserId: M1 }, is_admin: true } });
    expect((await h.admin.decide({ userId: 5, masterUserId: M1 })).reason).toBe('not_site_admin');
    expect(h.writes).toEqual([[5, false]]);
  });

  it('Pattern C: EMPTY roles deny the action but NEVER revoke (nothing written)', async () => {
    const h = harness({ me: { roles: [] }, row: { stats: { masterUserId: M1 }, is_admin: true } });
    expect(await h.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: false, reason: 'admin_check_unavailable' });
    expect(h.writes).toEqual([]);
    expect(h.audits).toEqual([]);
  });

  it('master unreachable (null / throws): DENY, nothing written - an outage never strips admins wholesale', async () => {
    for (const o of [{ me: null }, { fetchThrows: true }]) {
      const h = harness({ ...o, row: { stats: { masterUserId: M1 }, is_admin: true } });
      expect(await h.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: false, reason: 'admin_check_unavailable' });
      expect(h.writes).toEqual([]);
    }
  });

  it('the legacy admin seed (no master id on the session or the row) is not_signed_in: denied, master never asked', async () => {
    const h = harness({ me: { roles: ['siteAdmin'] }, row: { stats: '{}', is_admin: true } });
    expect(await h.admin.decide({ userId: 1 })).toEqual({ allowed: false, reason: 'not_signed_in' });
    expect(h.asked).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(await h.admin.decide(undefined)).toEqual({ allowed: false, reason: 'not_signed_in' });
  });

  it('a legacy session (no attested id) is decided by its OWN row stamp', async () => {
    const h = harness({ me: { roles: ['admin'] } });
    expect((await h.admin.decide({ userId: 5, statsMasterUserId: null })).allowed).toBe(true);
    expect(h.asked).toEqual([M1]);
  });

  it('fold follow: a merged-away master on the KEEPER\'s row is decided as himself and never writes the keeper\'s flag', async () => {
    const h = harness({ me: { roles: ['siteAdmin'], archived: true }, row: { stats: { masterUserId: M1 }, is_admin: true } });
    expect((await h.admin.decide({ userId: 5, masterUserId: M2 })).allowed).toBe(false);
    expect(h.asked).toEqual([M2]);
    expect(h.writes).toEqual([]);
    expect(h.admin.stats().mirrorSkippedForeignRow).toBe(1);
  });

  it('a hyphen-less spelling of the row\'s own master id still counts as its own row', async () => {
    const h = harness({ me: { roles: ['siteAdmin'] }, row: { stats: { masterUserId: M1.replace(/-/g, '').toUpperCase() }, is_admin: false } });
    await h.admin.decide({ userId: 5, masterUserId: M1 });
    expect(h.writes).toEqual([[5, true]]);
  });

  it('opts.mirror === false decides without writing; a failed mirror write never changes the decision', async () => {
    const a = harness({ me: { roles: ['siteAdmin'] } });
    expect((await a.admin.decide({ userId: 5, masterUserId: M1 }, { mirror: false })).allowed).toBe(true);
    expect(a.writes).toEqual([]);
    const b = harness({ me: { roles: ['siteAdmin'] }, setMirrorThrows: true });
    expect((await b.admin.decide({ userId: 5, masterUserId: M1 })).allowed).toBe(true);
    expect(b.admin.stats().mirrorFailed).toBe(1);
  });

  it('S1 review fix: a leagueAdmin-only OIDC sign-in (claim is_admin TRUE until C7.3) leaves the mirror FALSE and writes no audit row', async () => {
    // The sign-in path: the claim sets the mirror only under the kill switch (default: master decides).
    expect(loginClaimSetsAdminMirror({})).toBe(false);
    expect(loginClaimSetsAdminMirror({ ONLINE_ADMIN_FROM_MASTER: '1' })).toBe(false);
    expect(loginClaimSetsAdminMirror({ ONLINE_ADMIN_FROM_MASTER: '0' })).toBe(true);
    // So the row stays FALSE after the sign-in; the background decision then finds nothing to revoke.
    const h = harness({ me: { roles: ['leagueAdmin', 'player'] }, row: { stats: { masterUserId: M1 }, is_admin: false } });
    for (let i = 0; i < 3; i++) {
      expect(await h.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: false, reason: 'not_site_admin' });
    }
    expect(h.writes).toEqual([]);
    expect(h.audits).toEqual([]);
  });

  it('kill switch ONLINE_ADMIN_FROM_MASTER=0: the legacy local column decides; the master is not asked', async () => {
    const yes = harness({ fromMaster: false, legacy: true, me: { roles: [] } });
    expect(await yes.admin.decide({ userId: 5, masterUserId: M1 })).toEqual({ allowed: true, reason: 'site_admin' });
    const no = harness({ fromMaster: false, legacy: false });
    expect((await no.admin.decide({ userId: 5, masterUserId: M1 })).allowed).toBe(false);
    expect([...yes.asked, ...no.asked]).toEqual([]);
  });
});

describe('fetchMasterMe (auth/masterMe.ts, R-8) — one cached fetch', () => {
  function client(o: { status?: number; body?: unknown; key?: string; throws?: boolean } = {}) {
    let now = 1_000_000;
    const urls: string[] = [];
    const headers: any[] = [];
    const fetchImpl: any = async (url: string, init: any) => {
      urls.push(url); headers.push(init?.headers);
      if (o.throws) throw new Error('net');
      return { ok: (o.status ?? 200) === 200, status: o.status ?? 200, json: async () => o.body ?? { success: true, data: { id: M1, roles: ['siteAdmin'] } } };
    };
    const c = createMasterMeClient({ baseUrl: () => 'https://m.example/poker-api/', bypassKey: () => (o.key ?? 'k'.repeat(40)), fetchImpl, now: () => now, maxEntries: 3 });
    return { c, urls, headers, tick: (ms: number) => { now += ms; } };
  }

  it('GET <base>/users/<canonical id>/me with X-Auth-Server-Key; unwraps data; caches 60 s', async () => {
    const t = client();
    const me = await t.c.fetch(M1.replace(/-/g, '').toUpperCase());
    expect(me).toEqual({ id: M1, roles: ['siteAdmin'] });
    expect(t.urls).toEqual([`https://m.example/poker-api/users/${M1}/me`]);
    expect(t.headers[0]).toEqual({ 'X-Auth-Server-Key': 'k'.repeat(40) });
    t.tick(59_000);
    await t.c.fetch(M1);
    expect(t.urls.length).toBe(1);
    t.tick(2_000);
    await t.c.fetch(M1);
    expect(t.urls.length).toBe(2);
  });

  it('a failure is null, cached only 10 s; concurrent asks share one request', async () => {
    const t = client({ status: 503 });
    const [a, b] = await Promise.all([t.c.fetch(M1), t.c.fetch(M1)]);
    expect(a).toBeNull(); expect(b).toBeNull();
    expect(t.urls.length).toBe(1);
    t.tick(9_000); await t.c.fetch(M1); expect(t.urls.length).toBe(1);
    t.tick(2_000); await t.c.fetch(M1); expect(t.urls.length).toBe(2);
    expect(t.c.stats().joined).toBe(1);
  });

  it('S1 review fix (C7.1): a record with EMPTY / missing roles is cached only 10 s, so a site admin is not locked out for a minute', async () => {
    let body: any = { success: true, data: { id: M1, roles: [] } };
    let now = 1_000_000;
    const urls: string[] = [];
    const fetchImpl: any = async (url: string) => { urls.push(url); return { ok: true, status: 200, json: async () => body }; };
    const c = createMasterMeClient({ baseUrl: () => 'https://m', bypassKey: () => 'k'.repeat(40), fetchImpl, now: () => now });
    const admin = createOnlineAdmin({
      fetchMe: (m) => c.fetch(m), loadRow: async () => ({ stats: { masterUserId: M1 }, is_admin: true }),
      setMirror: async () => true, audit: () => {}, fromMaster: () => true, legacyIsAdmin: async () => false, log: () => {},
    });
    expect((await admin.decide({ userId: 5, masterUserId: M1 })).reason).toBe('admin_check_unavailable');
    body = { success: true, data: { id: M1, roles: ['siteAdmin'] } };   // the master's roles query works again
    now += 9_000;
    expect((await admin.decide({ userId: 5, masterUserId: M1 })).reason).toBe('admin_check_unavailable');   // still the 10 s entry
    now += 2_000;
    expect((await admin.decide({ userId: 5, masterUserId: M1 })).reason).toBe('site_admin');                // 11 s: asked again
    expect(urls.length).toBe(2);
    // a definitive answer keeps the full 60 s; archived counts as definitive too
    now += 59_000;
    await c.fetch(M1);
    expect(urls.length).toBe(2);
    expect(isDefinitiveMasterMe({ roles: ['player'] })).toBe(true);
    expect(isDefinitiveMasterMe({ roles: [], archived: true })).toBe(true);
    expect(isDefinitiveMasterMe({ roles: [] })).toBe(false);
    expect(isDefinitiveMasterMe({ id: M1 })).toBe(false);
    expect(isDefinitiveMasterMe(null)).toBe(false);
  });

  it('no bypass key = no call (it would 401 under enforce) and null; a throw is null', async () => {
    const t = client({ key: '' });
    expect(await t.c.fetch(M1)).toBeNull();
    expect(t.urls).toEqual([]);
    expect(t.c.stats().noKey).toBe(1);
    const u = client({ throws: true });
    expect(await u.c.fetch(M1)).toBeNull();
  });

  it('seed() fills the cache (authWithTicket already holds /me); the map is bounded', async () => {
    const t = client();
    t.c.seed(M2, { data: { id: M2, roles: ['player'] } });
    expect(await t.c.fetch(M2)).toEqual({ id: M2, roles: ['player'] });
    expect(t.urls).toEqual([]);
    for (const id of ['a1', 'a2', 'a3', 'a4']) t.c.seed(id, { id });
    expect(t.c.stats().cached).toBe(3);
    expect(masterMeKey(` ${M1.toUpperCase()} `)).toBe(M1);
  });
});

describe('src/index.ts wiring (ON-2)', () => {
  it('no socket handler gates on the local is_admin column any more; every gate is the per-action decision with a code', () => {
    expect(SRC).not.toContain('await isUserAdmin(auth.userId)');
    const gates = SRC.split('const adminGate = await onlineAdminGate(auth);').length - 1;
    expect(gates).toBeGreaterThanOrEqual(28);
    const refusals = SRC.split('code: adminGate.reason').length - 1;
    expect(refusals).toBe(gates);
    expect(SRC).toContain("fromMaster: () => process.env.ONLINE_ADMIN_FROM_MASTER !== '0'");
    expect(SRC).toContain("onlineAdmin: healthSection('onlineAdmin'");
    const durable = slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);');
    expect(durable).toContain("'ADMIN_SYNC_REVOKED'");
  });

  it('masterStillAdmin (broadcast re-check) uses the shared fetch and the site-admin rule; the broadcast handlers take adminOf', () => {
    const fn = slice('async function masterStillAdmin(', '\n}\n');
    expect(fn).toContain('stillAdminFromMe(await fetchMasterMe(m))');
    expect(fn).not.toContain("roles.includes('leagueAdmin')");
    expect(SRC.split('adminOf: async (auth) => (await onlineAdminGate(auth)).allowed,').length - 1).toBe(2);
  });

  it('adminToggleAdmin answers admin_from_website and never writes is_admin (a non-admin still gets Access denied first)', async () => {
    const body = handlerSrc('adminToggleAdmin', '\n  });\n');
    expect(body).not.toMatch(/UPDATE users SET is_admin/);
    const run = async (allowed: boolean) => {
      const emits: Array<[string, any]> = [];
      const audits: string[] = [];
      const db: string[] = [];
      const scope: Record<string, unknown> = {
        authSessions: new Map([['S', { userId: 1, username: 'admin', masterUserId: M1 }]]),
        onlineAdminGate: async () => ({ allowed, reason: allowed ? 'site_admin' : 'not_site_admin' }),
        auditLog: (_u: string, a: string) => { audits.push(a); },
        getPool: () => ({ query: async (q: string) => { db.push(q); return { rows: [] }; } }),
        ADMIN_FROM_WEBSITE_ERROR,
      };
      const { exports: h } = load(`function wire(socket) {\n${body}\n}`, scope, '{ wire }');
      const handlers = new Map<string, (d: any) => Promise<void>>();
      h.wire({ id: 'S', on: (ev: string, fn: any) => handlers.set(ev, fn), emit: (ev: string, d: any) => emits.push([ev, d]) });
      await handlers.get('adminToggleAdmin')!({ userId: 42 });
      return { emits, audits, db };
    };
    const denied = await run(false);
    expect(denied.emits).toEqual([['error', { message: 'Access denied', code: 'not_site_admin' }]]);
    const ok = await run(true);
    expect(ok.emits).toEqual([['adminToggleAdminResult', { success: false, code: 'admin_from_website', error: ADMIN_FROM_WEBSITE_ERROR, userId: 42 }]]);
    expect(ok.db).toEqual([]);
    expect(ok.audits).toEqual(['ADMIN_TOGGLE_ADMIN_REFUSED']);
  });

  it('S1 review fix: the OIDC sign-in grants the mirror from the claim ONLY under the kill switch (existing row and new row)', () => {
    const fn = fnSrc('async function upsertOidcLocalUserLocked(');
    expect(fn).toContain('if (isAdmin && loginClaimSetsAdminMirror() && !byMaster.is_admin && !byMaster.foldedFromMasterUserId) {');
    expect(fn).toContain('isAdmin: isAdmin && loginClaimSetsAdminMirror(),');
    expect(fn).not.toMatch(/^\s*isAdmin,\s*$/m);
  });

  it('S1 review fix: the legacy admin seed is retired by a BOOT op (RETIRE_LEGACY_ADMIN_SEED), the database is not reachable from the dev box', () => {
    const boot = slice('const seedMode = seedRetireMode();', '\n  }\n');
    expect(boot).toContain('runSeedRetireBootOp(getPool(), seedMode, seedRetireMax())');
    expect(boot).toContain('90_000');
    expect(slice("onlineAdmin: healthSection('onlineAdmin'", '})),')).toContain('seedRetire: { ...seedRetireStats }');
    expect(seedRetireMode(undefined)).toBe('off');
    expect(seedRetireMode('')).toBe('off');
    expect(seedRetireMode('DRY-RUN')).toBe('dry-run');
    expect(seedRetireMode('apply')).toBe('apply');
    expect(seedRetireMode('yes')).toBe('off');
    expect(seedRetireMax(undefined)).toBe(1);
    expect(seedRetireMax('3')).toBe(3);
    expect(seedRetireMax('-1')).toBe(1);
    expect(seedRetireMax('x')).toBe(1);
  });

  it('every sign-in with a master id syncs the mirror in the background (after loginResult)', () => {
    for (const via of ['oauthLogin', 'tokenLogin', 'authWithTicket', 'resumeSession', 'joinWithWaitlistContext']) {
      expect(SRC).toContain(`afterSignInIdentitySync(socket, '${via}'`);
    }
  });
});

// ---------------------------------------------------------------------------
// scripts/retire-legacy-admin-seed.ts on PGlite
// ---------------------------------------------------------------------------
let PGlite: any = null;
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

function poolOf(db: any): any {
  const query = async (text: string, params?: unknown[]) => {
    const r = await db.query(text, params);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  };
  return { query, connect: async () => ({ query, release: () => undefined }) };
}

describeDb('scripts/retire-legacy-admin-seed.ts (PGlite): dry run first, ban + admin off, never delete', () => {
  let db: any;
  let pool: any;
  beforeEach(async () => {
    db = new PGlite();
    pool = poolOf(db);
    await db.exec(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, chips BIGINT DEFAULT 0, level INT DEFAULT 1,
      stats TEXT DEFAULT '{}', is_admin BOOLEAN DEFAULT FALSE, banned BOOLEAN DEFAULT FALSE, token_version INT DEFAULT 0)`);
    await db.query(`INSERT INTO users (username, chips, level, stats, is_admin) VALUES ('5550001111', 2000000000, 31, '{"handsPlayed":9}', TRUE)`);
    await db.query(`INSERT INTO users (username, chips, level, stats, is_admin) VALUES ('m:${M1}', 50000, 4, $1, TRUE)`, [JSON.stringify({ masterUserId: M1 })]);
    await db.query(`INSERT INTO users (username, chips, level, stats) VALUES ('m:${M2}', 50000, 2, $1)`, [JSON.stringify({ masterUserId: M2 })]);
  });

  it('finds ONLY the unstamped admin row; a dry run writes nothing', async () => {
    const rows = await findLegacyAdminSeedRows(pool);
    expect(rows.map((r) => r.id)).toEqual([1]);
    const out = await retireLegacyAdminSeed(pool, { apply: false });
    expect(out).toMatchObject({ apply: false, matched: 1, retired: [], refused: null });
    const { rows: u } = await db.query('SELECT id, is_admin, banned FROM users ORDER BY id');
    expect(u).toEqual([{ id: 1, is_admin: true, banned: false }, { id: 2, is_admin: true, banned: false }, { id: 3, is_admin: false, banned: false }]);
  });

  it('--apply: admin off + banned + token bump + stamp, durable ADMIN_SEED_RETIRED, the row KEPT; a site admin\'s row untouched; idempotent', async () => {
    const out = await retireLegacyAdminSeed(pool, { apply: true, nowIso: '2026-11-26T18:00:00.000Z' });
    expect(out.retired).toEqual([1]);
    const { rows: u } = await db.query('SELECT id, is_admin, banned, token_version, chips::text AS chips, stats FROM users ORDER BY id');
    expect(u.length).toBe(3);
    expect(u[0]).toMatchObject({ id: 1, is_admin: false, banned: true, token_version: 1, chips: '2000000000' });
    expect(JSON.parse(u[0].stats)).toEqual({ handsPlayed: 9, adminSeedRetiredAt: '2026-11-26T18:00:00.000Z' });
    expect(u[1]).toMatchObject({ id: 2, is_admin: true, banned: false });
    const { rows: a } = await db.query('SELECT actor, action, details FROM audit_log');
    expect(a).toEqual([{ actor: 'SYSTEM:retire-legacy-admin-seed', action: 'ADMIN_SEED_RETIRED', details: { localUserId: 1, level: 31, chips: 2000000000 } }]);
    const again = await retireLegacyAdminSeed(pool, { apply: true });
    expect(again).toMatchObject({ matched: 0, retired: [] });
  });

  it('S1 review fix: the BOOT op - dry-run logs ids/counts and writes nothing; apply retires; above the max it refuses', async () => {
    const lines: string[] = [];
    const dry = await runSeedRetireBootOp(pool, 'dry-run', 1, (l) => lines.push(l));
    expect(dry).toMatchObject({ mode: 'dry-run', status: 'dry_run', matched: 1, retired: 0, refused: null });
    expect(lines.some((l) => l.includes('"event":"would_retire"') && l.includes('"localUserId":1'))).toBe(true);
    expect(lines.join('\n')).not.toContain('5550001111');   // never the username (a phone number)
    expect((await db.query('SELECT is_admin, banned FROM users WHERE id = 1')).rows[0]).toEqual({ is_admin: true, banned: false });
    const applied = await runSeedRetireBootOp(pool, 'apply', 1, () => {});
    expect(applied).toMatchObject({ mode: 'apply', status: 'done', matched: 1, retired: 1 });
    expect((await db.query('SELECT is_admin, banned FROM users WHERE id = 1')).rows[0]).toEqual({ is_admin: false, banned: true });
    expect((await db.query(`SELECT actor, action FROM audit_log`)).rows).toEqual([{ actor: 'SYSTEM:retire-legacy-admin-seed(boot)', action: 'ADMIN_SEED_RETIRED' }]);
    await db.query(`INSERT INTO users (username, is_admin) VALUES ('5550002222', TRUE), ('5550003333', TRUE)`);
    const refused = await runSeedRetireBootOp(pool, 'apply', 1, () => {});
    expect(refused).toMatchObject({ status: 'refused', matched: 2, retired: 0 });
    expect(seedRetireStats.status).toBe('refused');
    expect((await db.query('SELECT COUNT(*)::int AS n FROM users WHERE banned = TRUE')).rows[0].n).toBe(1);
    expect((await runSeedRetireBootOp(pool, 'off', 1, () => {})).status).toBe('off');
  });

  it('--apply is REFUSED when more rows match than --max (read the dry run first)', async () => {
    await db.query(`INSERT INTO users (username, is_admin) VALUES ('5550002222', TRUE)`);
    const out = await retireLegacyAdminSeed(pool, { apply: true });
    expect(out.refused).toMatch(/more than --max=1/);
    const { rows: u } = await db.query('SELECT COUNT(*)::int AS n FROM users WHERE banned = TRUE');
    expect(u[0].n).toBe(0);
  });
});
