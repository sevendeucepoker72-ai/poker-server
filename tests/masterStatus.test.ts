/**
 * 2026-11-26 (players/profiles build, ON-3; owner DEC-8 (a); contract online C3.2):
 * .online keeps the WEBSITE account status of every linked row and its lists follow it.
 *
 * - nextMasterStatus / anonymisedUsername / sweepIntervalMs: the pure rules.
 * - fetchAccountStatuses: the wire (POST /internal/account-status, X-Internal-Token, {ids}),
 *   and every reply that is not a clean same-order answer = no answer (fail open).
 * - LISTABLE_USER_SQL / RANKABLE_USER_SQL gain `master_status IS NULL` only when switched on.
 * - The sweep on PGlite (skipped without PGLITE_PATH + --experimental-vm-modules): archived
 *   rows hidden, an Unarchive lists again, a deleted row anonymised ONCE (kept for audit),
 *   found:false / 404 change nothing, tombstones never asked, 'deleted' never downgraded.
 */
import vm from 'vm';
import {
  nextMasterStatus, anonymisedUsername, sweepIntervalMs, fetchAccountStatuses, ensureMasterStatusColumns,
  runMasterStatusSweep, masterAccountStatusStats, ANONYMISE_STATS_KEYS, ACCOUNT_STATUS_ROUTE, type MasterAccountStatusHealth,
  applySweepAnswer, markDeletedAndAnonymise, sameMasterId,
} from '../src/auth/masterStatus';
import * as publicIdentity from '../src/social/publicIdentity';
import * as economyDb from '../src/economy/economyDb';
import { SRC, slice } from './helpers/indexSource';
import * as stampClear from '../src/auth/identityStampClear';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const D = 'dddddddd-4444-4444-8444-444444444444';
const E = 'eeeeeeee-5555-4555-8555-555555555555';

describe('pure rules', () => {
  const ans = (o: Partial<{ found: boolean; archived: boolean; deleted: boolean }>) => ({ id: A, found: true, archived: false, deleted: false, ...o });
  it.each([
    ['found:false changes nothing', null, ans({ found: false, archived: true }), undefined],
    ['archived hides a listed row', null, ans({ archived: true }), 'archived'],
    ['archived again: no change', 'archived', ans({ archived: true }), undefined],
    ['deleted hides (and anonymises)', null, ans({ deleted: true, archived: true }), 'deleted'],
    ['deleted after archived', 'archived', ans({ deleted: true }), 'deleted'],
    ['deleted is never re-applied', 'deleted', ans({ deleted: true }), undefined],
    ['deleted is never downgraded to archived', 'deleted', ans({ archived: true }), undefined],
    ['an Unarchive lists the row again', 'archived', ans({}), null],
    ['a deleted row stays deleted when the master says active', 'deleted', ans({}), undefined],
    ['active and listed: no change', null, ans({}), undefined],
  ])('%s', (_l, cur, a, want) => {
    expect(nextMasterStatus(cur as any, a)).toBe(want);
  });

  it('anonymisedUsername: m:<uuid> keys stay, phones / slugs / names become deleted:<id>', () => {
    expect(anonymisedUsername(`m:${A}`, 7)).toBe(`m:${A}`);
    expect(anonymisedUsername(`m:${A}:ab12cd34`, 7)).toBe(`m:${A}:ab12cd34`);
    expect(anonymisedUsername('3035550100', 7)).toBe('deleted:7');
    expect(anonymisedUsername('josh.hall2', 7)).toBe('deleted:7');
    expect(anonymisedUsername('John Smith', 7)).toBe('deleted:7');
    expect(anonymisedUsername(null, 7)).toBe('deleted:7');
  });

  it('MASTER_STATUS_SWEEP_MS: unset 30 min, 0 off, junk default, floor 60 s', () => {
    expect(sweepIntervalMs(undefined)).toBe(1_800_000);
    expect(sweepIntervalMs('')).toBe(1_800_000);
    expect(sweepIntervalMs('0')).toBe(0);
    expect(sweepIntervalMs('abc')).toBe(1_800_000);
    expect(sweepIntervalMs('-5')).toBe(1_800_000);
    expect(sweepIntervalMs('1000')).toBe(60_000);
    expect(sweepIntervalMs('600000')).toBe(600_000);
  });

  it('sameMasterId: hyphens / case ignored; blanks never match', () => {
    expect(sameMasterId(A, A.replace(/-/g, '').toUpperCase())).toBe(true);
    expect(sameMasterId(` ${A} `, A)).toBe(true);
    expect(sameMasterId(A, B)).toBe(false);
    expect(sameMasterId('', '')).toBe(false);
    expect(sameMasterId(undefined, null)).toBe(false);
  });

  it('S1 review fix: adminClearIdentityStamp clears an archived status with the stamp (deleted stays), only when the column is proven', () => {
    const h = slice("socket.on('adminClearIdentityStamp'", "auditLog(auth.username, 'ADMIN_CLEAR_IDENTITY_STAMP'");
    // 2026-11-26 (ON-18): the write moved into ONE locked transaction (auth/identityStampClear.ts); same SQL.
    expect(h).toContain('{ masterStatusColumn: masterAccountStatusStats.columnReady }');
    expect(h).toContain('clearIdentityStampLocked(getPool(),');
    expect(stampClear.STAMP_CLEAR_UPDATE_WITH_STATUS_SQL).toContain("master_status = CASE WHEN master_status = 'archived' THEN NULL ELSE master_status END");
    expect(stampClear.STAMP_CLEAR_UPDATE_WITH_STATUS_SQL).toContain("master_status_at = CASE WHEN master_status = 'archived' THEN NOW() ELSE master_status_at END");
    expect(stampClear.STAMP_CLEAR_UPDATE_SQL).toBe('UPDATE users SET stats = $1 WHERE id = $2');
  });

  it('the anonymise list removes the name / phone / slug / client keys, never masterUserId', () => {
    for (const k of ['masterUsername', 'masterDisplayName', 'masterPhone', 'clientData']) expect(ANONYMISE_STATS_KEYS).toContain(k);
    expect(ANONYMISE_STATS_KEYS).not.toContain('masterUserId');
  });
});

describe('fetchAccountStatuses — the wire (contract online C3.1)', () => {
  function f(reply: { status?: number; body?: unknown; throws?: boolean }) {
    const calls: any[] = [];
    const fetchImpl: any = async (url: string, init: any) => {
      calls.push({ url, init });
      if (reply.throws) throw new Error('net');
      return { ok: (reply.status ?? 200) === 200, status: reply.status ?? 200, json: async () => reply.body };
    };
    return { calls, fetchImpl };
  }
  const ok = (ids: string[], over: Record<number, any> = {}) => ({
    success: true, accounts: ids.map((id, i) => over[i] ?? { id, found: true, archived: false, deleted: false }),
  });

  it('POSTs {ids} with X-Internal-Token to <MASTER_API_URL>/internal/account-status; answers in order', async () => {
    const ids = [A, B.replace(/-/g, '')];
    const t = f({ body: ok(ids, { 1: { id: ids[1], found: true, archived: true, deleted: false } }) });
    const r = await fetchAccountStatuses(ids, { baseUrl: 'https://m.example/poker-api/', token: 'tok', fetchImpl: t.fetchImpl });
    expect(r.reason).toBe('ok');
    expect(r.answers).toEqual([
      { id: A, found: true, archived: false, deleted: false },
      { id: ids[1], found: true, archived: true, deleted: false },
    ]);
    expect(t.calls[0].url).toBe(`https://m.example/poker-api${ACCOUNT_STATUS_ROUTE}`);
    expect(t.calls[0].init.method).toBe('POST');
    expect(t.calls[0].init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Internal-Token': 'tok' });
    expect(JSON.parse(t.calls[0].init.body)).toEqual({ ids });
  });

  it('no answer (= change nothing): no token, 401, 404 (route not live), 500, timeout/throw, wrong length, wrong order, no found field', async () => {
    const ids = [A, B];
    const cases: Array<[string, any, string]> = [
      ['401', { status: 401, body: {} }, 'http_401'],
      ['404', { status: 404, body: {} }, 'http_404'],
      ['500', { status: 500, body: {} }, 'http_500'],
      ['throw', { throws: true }, 'unreachable'],
      ['short', { body: { success: true, accounts: [{ id: A, found: true }] } }, 'bad_shape'],
      ['order', { body: { success: true, accounts: [{ id: B, found: true }, { id: A, found: true }] } }, 'bad_shape'],
      ['no found', { body: { success: true, accounts: [{ id: A }, { id: B }] } }, 'bad_shape'],
      ['not json', { body: null }, 'bad_shape'],
    ];
    for (const [label, reply, reason] of cases) {
      const t = f(reply);
      const r = await fetchAccountStatuses(ids, { baseUrl: 'https://m', token: 'tok', fetchImpl: t.fetchImpl });
      expect({ label, answers: r.answers, reason: r.reason }).toEqual({ label, answers: null, reason });
    }
    const none = f({ body: ok(ids) });
    expect(await fetchAccountStatuses(ids, { baseUrl: 'https://m', token: '', fetchImpl: none.fetchImpl })).toEqual({ answers: null, reason: 'token_unset' });
    expect(none.calls).toEqual([]);
  });
});

describe('LISTABLE / RANKABLE gain the master_status clause only when switched on (fail safe)', () => {
  afterEach(() => publicIdentity.setListableMasterStatusFilter(false));
  it('off by default; on adds it to both live bindings; off removes it', () => {
    expect(publicIdentity.LISTABLE_USER_SQL).not.toContain('master_status');
    expect(economyDb.RANKABLE_USER_SQL).not.toContain('master_status');
    publicIdentity.setListableMasterStatusFilter(true);
    expect(publicIdentity.LISTABLE_USER_SQL).toContain('AND master_status IS NULL');
    expect(economyDb.RANKABLE_USER_SQL).toContain('AND master_status IS NULL');
    expect(economyDb.RANKABLE_USER_SQL).toContain("username ~ '^Guest[0-9]+$'");
    for (const k of ['COALESCE(banned, FALSE) = FALSE', 'COALESCE(is_admin, FALSE) = FALSE', '"mergedInto"', '"claimedBy"']) {
      expect(publicIdentity.LISTABLE_USER_SQL).toContain(k);
    }
    expect(publicIdentity.listableMasterStatusFilterOn()).toBe(true);
    publicIdentity.setListableMasterStatusFilter(false);
    expect(publicIdentity.LISTABLE_USER_SQL).not.toContain('master_status');
    expect(economyDb.RANKABLE_USER_SQL).not.toContain('master_status');
  });

  it('src/index.ts: the clause is switched on only from the column probe; health + durable audit', () => {
    const boot = slice('const statusReady = await ensureMasterStatusColumns(getPool());', "console.error('[master-status] boot setup failed");
    expect(boot).toContain('setListableMasterStatusFilter(statusReady);');
    expect(boot).toContain("token: () => process.env.INTERNAL_NOTIFY_TOKEN || ''");
    expect(SRC).toContain("masterAccountStatus: healthSection('masterAccountStatus'");
    expect(slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);')).toContain("'ONLINE_ACCOUNT_ANONYMISED'");
  });
});

// ---------------------------------------------------------------------------
// PGlite
// ---------------------------------------------------------------------------
let PGlite: any = null;
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

function adapter(db: any): any {
  const query = async (text: string, params?: unknown[]) => {
    const r = await db.query(text, params ?? []);
    return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  return { query, connect: async () => ({ query, release: () => {} }) };
}

describeDb('the sweep on Postgres (PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  let pool: any;
  let audits: Array<[string, string, any]>;
  let st: MasterAccountStatusHealth;
  const fresh = (): MasterAccountStatusHealth => ({ ...masterAccountStatusStats, sweeps: 0, checked: 0, hiddenArchived: 0, hiddenDeleted: 0, unhidden: 0, anonymised: 0, failOpen: 0, lastError: null, columnReady: true });
  const user = async (id: number) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];

  beforeEach(async () => {
    db = new PGlite();
    pool = adapter(db);
    await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT, chips BIGINT DEFAULT 50000,
      level INT DEFAULT 1, stats TEXT DEFAULT '{}', is_admin BOOLEAN DEFAULT FALSE, banned BOOLEAN DEFAULT FALSE,
      customization JSONB NOT NULL DEFAULT '{}', preferences JSONB NOT NULL DEFAULT '{}', token_version INTEGER DEFAULT 0)`);
    audits = [];
    st = fresh();
  });
  afterEach(async () => { await db.close(); });

  it('ensureMasterStatusColumns adds and PROVES both columns (idempotent)', async () => {
    expect(await ensureMasterStatusColumns(pool)).toBe(true);
    expect(await ensureMasterStatusColumns(pool)).toBe(true);
    const { rows } = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name LIKE 'master_status%' ORDER BY column_name`);
    expect(rows).toEqual([{ column_name: 'master_status', data_type: 'text' }, { column_name: 'master_status_at', data_type: 'timestamp with time zone' }]);
  });

  it('one sweep: archived hidden, deleted anonymised once (kept for audit), unarchived listed again, found:false untouched, tombstone never asked', async () => {
    await ensureMasterStatusColumns(pool);
    const ins = async (username: string, display: string | null, stats: object, extra = '') =>
      Number((await pool.query(`INSERT INTO users (username, display_name, stats${extra ? ', master_status' : ''}) VALUES ($1, $2, $3${extra ? ', $4' : ''}) RETURNING id`,
        extra ? [username, display, JSON.stringify(stats), extra] : [username, display, JSON.stringify(stats)])).rows[0].id);
    const a = await ins(`m:${A}`, 'Ann L.', { masterUserId: A });
    const b = await ins('3035550100', 'Bob Smith', { masterUserId: B, masterPhone: '3035550100', masterDisplayName: 'Bob Smith', masterUsername: 'bob.smith', clientData: { notes: 1 }, handsPlayed: 12 });
    await pool.query(`UPDATE users SET customization = '{"hairColor":"#000"}', preferences = '{"muteAll":true}', chips = 123456 WHERE id = $1`, [b]);
    const c = await ins(`m:${C}`, 'Cy', { masterUserId: C });
    const d = await ins(`m:${D}`, 'Di', { masterUserId: D }, 'archived');
    const e = await ins(`m:${E}`, 'Ed', { masterUserId: E }, 'deleted');
    await ins('merged-9-x', 'Old', { masterUserId: A, mergedInto: a });
    await ins('Guest1234', null, {});
    const asked: string[][] = [];
    const fetchImpl: any = async (_url: string, init: any) => {
      const { ids } = JSON.parse(init.body);
      asked.push(ids);
      const map: Record<string, any> = {
        [A]: { found: true, archived: true, deleted: false },
        [B]: { found: true, archived: true, deleted: true },
        [C]: { found: false, archived: false, deleted: false },
        [D]: { found: true, archived: false, deleted: false },
        [E]: { found: true, archived: true, deleted: false },
      };
      return { ok: true, status: 200, json: async () => ({ success: true, accounts: ids.map((id: string) => ({ id, ...map[id] })) }) };
    };
    const deps = { pool, baseUrl: () => 'https://m', token: () => 'tok', audit: (x: string, y: string, z: any) => audits.push([x, y, z]), fetchImpl, log: () => {} };
    await runMasterStatusSweep(deps, st);
    expect(asked).toEqual([[A, B, C, D, E]]);   // tombstone + unstamped guest never asked
    expect((await user(a)).master_status).toBe('archived');
    // S1 review fix: hiding a row revokes its resume / legacy tokens (token_version + 1); nothing else does
    expect((await user(a)).token_version).toBe(1);
    expect((await user(b)).token_version).toBe(1);
    expect((await user(c)).token_version).toBe(0);
    expect((await user(d)).token_version).toBe(0);   // an Unarchive lists the row again, no bump
    expect((await user(e)).token_version).toBe(0);   // 'deleted' is never re-applied
    const rb = await user(b);
    expect(rb).toMatchObject({ master_status: 'deleted', display_name: null, username: `deleted:${b}`, customization: {}, preferences: {} });
    expect(Number(rb.chips)).toBe(123456);   // money and progress are KEPT
    const sb = JSON.parse(rb.stats);
    expect(sb.masterUserId).toBe(B);
    expect(sb.handsPlayed).toBe(12);
    for (const k of ['masterPhone', 'masterDisplayName', 'masterUsername', 'clientData']) expect(sb[k]).toBeUndefined();
    expect((await user(c)).master_status).toBeNull();
    expect((await user(d)).master_status).toBeNull();
    expect((await user(e)).master_status).toBe('deleted');
    expect(audits).toEqual([['SYSTEM', 'ONLINE_ACCOUNT_ANONYMISED', { localUserId: b }]]);
    expect(st).toMatchObject({ checked: 5, hiddenArchived: 1, hiddenDeleted: 1, anonymised: 1, unhidden: 1, failOpen: 0, lastError: null });

    // a second sweep changes nothing and never anonymises twice
    await runMasterStatusSweep(deps, st);
    expect(audits.length).toBe(1);
    expect(st.anonymised).toBe(1);

    // the lists follow the column once the filter is on
    publicIdentity.setListableMasterStatusFilter(true);
    try {
      const { rows } = await pool.query(`SELECT id FROM users WHERE ${publicIdentity.LISTABLE_USER_SQL} ORDER BY id`);
      expect(rows.map((r: any) => Number(r.id))).toEqual([c, d, b + 5]);   // Cy, Di, the guest row (id 7)
    } finally {
      publicIdentity.setListableMasterStatusFilter(false);
    }
  });

  it('S1 review fix: a fold that RE-KEYS the row to the keeper while the sweep awaits the master - the loser\'s archived / deleted answer is NOT written', async () => {
    await ensureMasterStatusColumns(pool);
    const K = '12345678-9999-4999-8999-999999999999';
    const ins = async (username: string, display: string, stats: object) =>
      Number((await pool.query('INSERT INTO users (username, display_name, stats) VALUES ($1, $2, $3) RETURNING id', [username, display, JSON.stringify(stats)])).rows[0].id);
    const arch = await ins(`m:${A}`, 'Ann L.', { masterUserId: A, masterUsername: 'ann.lee' });
    const del = await ins(`m:${B}`, 'Bob S.', { masterUserId: B, masterUsername: 'bob.smith', handsPlayed: 3 });
    const fetchImpl: any = async (_url: string, init: any) => {
      const { ids } = JSON.parse(init.body);
      // the fold commits in this window: both rows now belong to keeper K (and their status is cleared)
      await pool.query(`UPDATE users SET stats = $2, master_status = NULL WHERE id = $1`, [arch, JSON.stringify({ masterUserId: K, rekeyedFromMasterUserId: A })]);
      await pool.query(`UPDATE users SET stats = $2, master_status = NULL WHERE id = $1`, [del, JSON.stringify({ masterUserId: K.toUpperCase().replace(/-/g, ''), rekeyedFromMasterUserId: B, handsPlayed: 3 })]);
      const map: Record<string, any> = { [A]: { found: true, archived: true, deleted: false }, [B]: { found: true, archived: true, deleted: true } };
      return { ok: true, status: 200, json: async () => ({ success: true, accounts: ids.map((id: string) => ({ id, ...map[id] })) }) };
    };
    await runMasterStatusSweep({ pool, baseUrl: () => 'https://m', token: () => 'tok', audit: (x: string, y: string, z: any) => audits.push([x, y, z]), fetchImpl, log: () => {} }, st);
    const ra = await user(arch);
    expect(ra.master_status).toBeNull();          // the keeper's live row stays listed
    expect(ra.token_version).toBe(0);
    const rd = await user(del);
    expect(rd).toMatchObject({ master_status: null, display_name: 'Bob S.', username: `m:${B}`, token_version: 0 });   // never anonymised
    expect(JSON.parse(rd.stats).handsPlayed).toBe(3);
    expect(audits).toEqual([]);
    expect(st).toMatchObject({ checked: 2, hiddenArchived: 0, hiddenDeleted: 0, anonymised: 0, ownerChanged: 2 });
  });

  it('S1 review fix: applySweepAnswer decides from the LOCKED row (same master in another spelling still counts; a tombstone never)', async () => {
    await ensureMasterStatusColumns(pool);
    const id = Number((await pool.query('INSERT INTO users (username, stats) VALUES ($1, $2) RETURNING id', [`m:${A}`, JSON.stringify({ masterUserId: A.replace(/-/g, '').toUpperCase() })])).rows[0].id);
    const ans = (o: object) => ({ id: A, found: true, archived: false, deleted: false, ...o });
    expect(await applySweepAnswer(pool, id, A, ans({ archived: true }))).toBe('archived');
    expect(await applySweepAnswer(pool, id, A, ans({ archived: true }))).toBe('no_change');   // already archived under the lock
    expect(await applySweepAnswer(pool, id, A, ans({}))).toBe('unhidden');
    expect(await applySweepAnswer(pool, id, B, ans({ archived: true }))).toBe('owner_changed');
    expect(await applySweepAnswer(pool, 99999, A, ans({ archived: true }))).toBe('gone');
    const tomb = Number((await pool.query('INSERT INTO users (username, stats) VALUES ($1, $2) RETURNING id', ['merged-1', JSON.stringify({ masterUserId: A, mergedInto: id })])).rows[0].id);
    expect(await markDeletedAndAnonymise(pool, tomb, A)).toBe(false);
    expect((await user(tomb)).master_status).toBeNull();
    expect(await markDeletedAndAnonymise(pool, id, A)).toBe(true);
    expect(await markDeletedAndAnonymise(pool, id, A)).toBe(false);   // once
    expect((await user(id)).token_version).toBe(2);   // archived (+1), deleted (+1)
  });

  it('fail open: the master route not deployed (404) / unreachable changes nothing; no column = no sweep', async () => {
    await ensureMasterStatusColumns(pool);
    const a = Number((await pool.query(`INSERT INTO users (username, stats) VALUES ($1, $2) RETURNING id`, [`m:${A}`, JSON.stringify({ masterUserId: A })])).rows[0].id);
    const notFound: any = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await runMasterStatusSweep({ pool, baseUrl: () => 'https://m', token: () => 'tok', audit: () => {}, fetchImpl: notFound, log: () => {} }, st);
    expect((await user(a)).master_status).toBeNull();
    expect(st).toMatchObject({ failOpen: 1, lastError: 'http_404' });
    const st2 = { ...fresh(), columnReady: false };
    let called = false;
    await runMasterStatusSweep({ pool, baseUrl: () => 'https://m', token: () => 'tok', audit: () => {}, fetchImpl: (async () => { called = true; }) as any, log: () => {} }, st2);
    expect(called).toBe(false);
    expect(st2.lastError).toBe('column_not_ready');
  });
});
