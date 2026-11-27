/**
 * 2026-11-26 (players/profiles build, NAME-2 ".online"; contract names C-17 + R-7; owner DEC-3 (a),
 * DEC-21 (a)) - staff (website site admins, through the per-action .online admin decision) can see
 * and fix a player's .online display name: socket `adminSetDisplayName {userId, name}`.
 *   - a name: the player's set-time rules (whitelist, 2-20, a letter / digit, no phone number,
 *     not 'Player') + ACTIVE-row uniqueness; not rate-limited; stamped displayNameSource 'staff'
 *     (the website follow leaves it); overrides the player's own choice;
 *   - null / '' = follow the website again: the website public name, else "First L." of the row's
 *     own OIDC full name, else NULL (never 'Player'); master down + no local name = server_error;
 *   - the target's live sessions take it + `profileNameUpdated {displayName, source}`, his seats at
 *     the next hand boundary; durable ADMIN_SET_DISPLAY_NAME {targetUserId, from, to, source}, the
 *     stdout [AUDIT] line without names.
 * The REAL code: auth/onlineNames.staffSetDisplayName, authManager's rules, the index.ts handler.
 *
 * Fails on 8535938: there was no adminSetDisplayName handler (poker-3d's Rename timed out).
 */
interface Captured { sql: string; params: unknown[] | undefined }
const mockPg: { queries: Captured[]; reply: ((sql: string, params: unknown[] | undefined) => unknown) | null } = { queries: [], reply: null };
jest.mock('pg', () => ({
  Pool: class FakePool {
    constructor(public opts: unknown) {}
    on(): this { return this; }
    async query(sql: string, params?: unknown[]): Promise<unknown> {
      mockPg.queries.push({ sql, params });
      const r = mockPg.reply ? mockPg.reply(sql, params) : undefined;
      if (r instanceof Error) throw r;
      return r || { rows: [], rowCount: 0 };
    }
    async connect(): Promise<unknown> { return { query: (sql: string, params?: unknown[]) => this.query(sql, params), release: () => undefined }; }
    async end(): Promise<void> {}
  },
  types: { setTypeParser() {} },
}));

import { staffSetDisplayName, isFollowWebsiteRequest, type StaffRenameDeps, type NameRow } from '../src/auth/onlineNames';
import { handlerSrc, fnSrc, slice, load, flush } from './helpers/indexSource';
/* eslint-disable @typescript-eslint/no-var-requires */
const am = require('../src/auth/authManager') as typeof import('../src/auth/authManager');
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
beforeEach(() => { mockPg.queries = []; mockPg.reply = null; });

const M = '11111111-2222-4333-8444-555555555555';

function deps(opts: { row?: NameRow | null; taken?: boolean; me?: unknown; casResults?: boolean[] } = {}) {
  const writes: Array<{ id: number; old: string | null; next: string | null; patch: Record<string, string>; drop: readonly string[] }> = [];
  const meCalls: string[] = [];
  const cas = [...(opts.casResults || [])];
  let row: NameRow | null = opts.row === undefined ? { id: 7, display_name: 'John Smith', stats: JSON.stringify({ masterUserId: M, masterDisplayName: 'John Smith' }) } : opts.row;
  const d: StaffRenameDeps = {
    readRow: async () => row,
    refusal: (n) => am.displayNameRefusal(n),
    nameTaken: async () => !!opts.taken,
    fetchMe: async (m) => { meCalls.push(m); return opts.me === undefined ? { firstName: 'John', lastName: 'Smith', displayName: 'Johnny S' } : opts.me; },
    applyName: async (id, old, next, patch, drop) => {
      const ok = cas.length ? cas.shift()! : true;
      if (ok) { writes.push({ id, old, next, patch, drop }); if (row) row = { ...row, display_name: next }; }
      return ok;
    },
  };
  return { d, writes, meCalls, setRow: (r: NameRow | null) => { row = r; } };
}

describe('staffSetDisplayName (pure, real rules)', () => {
  it("a valid name is written and stamped 'staff' (overrides the player's choice; no rate limit)", async () => {
    const t = deps({ row: { id: 7, display_name: 'Ace High', stats: JSON.stringify({ masterUserId: M, displayNameSource: 'player' }) } });
    for (let i = 0; i < 6; i++) {
      const r = await staffSetDisplayName(t.d, 7, i % 2 ? '  Ace High ' : 'Clean Name');
      expect(r).toMatchObject({ success: true, userId: 7, source: 'staff' });
    }
    expect(t.writes[0]).toEqual({ id: 7, old: 'Ace High', next: 'Clean Name', patch: { displayNameSource: 'staff' }, drop: [] });
    expect(t.writes[1].next).toBe('Ace High');   // trimmed
    expect(t.writes).toHaveLength(6);
    expect(t.meCalls).toEqual([]);   // a named rename never asks the master
  });

  it("the player's set-time rules apply, with their codes; a name an ACTIVE row holds is refused; nothing written", async () => {
    const t = deps();
    const cases: Array<[unknown, string]> = [
      ['A', 'name_length'], ['x'.repeat(21), 'name_length'], ['Bob<script>', 'name_chars'], ['...', 'name_no_alnum'],
      ['303 555 1234', 'name_phone_like'], ['player', 'name_reserved'], [42, 'name_length'], [undefined, 'name_length'],
    ];
    for (const [name, code] of cases) expect(await staffSetDisplayName(t.d, 7, name)).toMatchObject({ success: false, code });
    const taken = deps({ taken: true });
    expect(await staffSetDisplayName(taken.d, 7, 'Mike S.')).toEqual({ success: false, code: 'name_taken', error: 'Name already taken' });
    expect(t.writes).toEqual([]);
    expect(taken.writes).toEqual([]);
  });

  it('follow the website (null / blank): the website public name, stamped website + websiteName', async () => {
    expect(isFollowWebsiteRequest(null)).toBe(true);
    expect(isFollowWebsiteRequest('  ')).toBe(true);
    expect(isFollowWebsiteRequest(undefined)).toBe(false);
    const t = deps();
    expect(await staffSetDisplayName(t.d, 7, null)).toEqual({ success: true, userId: 7, displayName: 'Johnny S', from: 'John Smith', source: 'website' });
    expect(t.writes[0]).toMatchObject({ next: 'Johnny S', patch: { displayNameSource: 'website', websiteName: 'Johnny S' } });
    expect(t.meCalls).toEqual([M]);
    const noOwn = deps({ me: { firstName: 'mary', lastName: 'jones' } });
    expect(await staffSetDisplayName(noOwn.d, 7, '')).toMatchObject({ success: true, displayName: 'Mary J.' });
  });

  it("master unreachable: the row's own OIDC full name gives 'First L.'; none -> server_error and NOTHING written", async () => {
    const t = deps({ me: null });
    expect(await staffSetDisplayName(t.d, 7, null)).toMatchObject({ success: true, displayName: 'John S.', source: 'website' });
    const slugOnly = deps({ me: null, row: { id: 7, display_name: 'john.smith2', stats: JSON.stringify({ masterUserId: M, masterDisplayName: 'john.smith2' }) } });
    expect(await staffSetDisplayName(slugOnly.d, 7, null)).toEqual({ success: false, code: 'server_error', error: 'Server error' });
    expect(slugOnly.writes).toEqual([]);
  });

  it("no valid name anywhere stores NULL (never 'Player'): an unlinked row, or a website account with no name", async () => {
    const unlinked = deps({ row: { id: 9, display_name: 'Guest1234', stats: '{}' } });
    expect(await staffSetDisplayName(unlinked.d, 9, null)).toEqual({ success: true, userId: 9, displayName: null, from: 'Guest1234', source: 'website' });
    expect(unlinked.writes[0]).toEqual({ id: 9, old: 'Guest1234', next: null, patch: { displayNameSource: 'website' }, drop: ['websiteName'] });
    expect(unlinked.meCalls).toEqual([]);
    const nameless = deps({ me: { firstName: '', lastName: '', displayName: 'Player' }, row: { id: 7, display_name: 'Old', stats: JSON.stringify({ masterUserId: M }) } });
    expect(await staffSetDisplayName(nameless.d, 7, null)).toMatchObject({ success: true, displayName: null });
    for (const w of [...unlinked.writes, ...nameless.writes]) expect(w.next).not.toBe('Player');
  });

  it('a rename that raced another write is re-read and tried once more; a second loss is server_error', async () => {
    const once = deps({ casResults: [false, true] });
    expect(await staffSetDisplayName(once.d, 7, 'New Name')).toMatchObject({ success: true, displayName: 'New Name' });
    const twice = deps({ casResults: [false, false] });
    expect(await staffSetDisplayName(twice.d, 7, 'New Name')).toEqual({ success: false, code: 'server_error', error: 'Server error' });
  });

  it('an unknown or invalid user id is user_not_found', async () => {
    const t = deps({ row: null });
    expect(await staffSetDisplayName(t.d, 7, 'Fine Name')).toEqual({ success: false, code: 'user_not_found', error: 'User not found' });
    for (const bad of [0, -1, 'x', null, 1.5]) expect(await staffSetDisplayName(t.d, bad, 'Fine Name')).toMatchObject({ code: 'user_not_found' });
  });
});

describe('isDisplayNameTakenByOther - the ONE active-row rule (player and staff)', () => {
  it('the same SQL setDisplayName always ran; setDisplayName now calls it', async () => {
    mockPg.reply = (sql) => (/LOWER\(TRIM\(display_name\)\)/.test(sql) ? { rows: [{ '?column?': 1 }], rowCount: 1 } : undefined);
    expect(await am.isDisplayNameTakenByOther('  Ace ', 5)).toBe(true);
    const q = mockPg.queries[0];
    expect(q.params).toEqual(['Ace', 5]);
    const sql = q.sql.replace(/\s+/g, ' ');
    for (const c of ['COALESCE(banned, FALSE) = FALSE', `position('"mergedInto"' in COALESCE(stats::text, '')) = 0`, `position('"claimedBy"' in COALESCE(stats::text, '')) = 0`]) expect(sql).toContain(c);
    expect(sql).not.toContain('is_admin');
    const amSrc: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'auth', 'authManager.ts'), 'utf8');
    const at = amSrc.indexOf('export async function setDisplayName(');
    expect(amSrc.slice(at, amSrc.indexOf('\n}\n', at))).toContain('if (await isDisplayNameTakenByOther(trimmed, userId))');
  });
});

describe('the adminSetDisplayName handler (REAL src/index.ts)', () => {
  const H = handlerSrc('adminSetDisplayName', '\n  });\n');
  function world(opts: { allowed?: boolean; result?: any; throws?: boolean } = {}) {
    const authSessions = new Map<string, any>([
      ['A1', { userId: 1, username: 'm:admin' }],
      ['T1', { userId: 7, username: 'm:target', displayName: 'John Smith' }],
      ['T2', { userId: 7, username: 'm:target', displayName: 'John Smith' }],
      ['O1', { userId: 8, username: 'm:other', displayName: 'Other' }],
    ]);
    const toEmits: Array<[string, string, any]> = [];
    const audits: any[] = [];
    const queued: Array<[number, string]> = [];
    const calls: any[] = [];
    const { exports: wire, stubbed } = load(`function wire(socket) {\n${H}\n}`, {
      authSessions,
      onlineAdminGate: async () => (opts.allowed === false ? { allowed: false, reason: 'not_site_admin' } : { allowed: true, reason: 'site_admin' }),
      staffSetDisplayName: async (_d: unknown, id: number, name: unknown) => {
        calls.push([id, name]);
        if (opts.throws) throw new Error('db down');
        return opts.result || { success: true, userId: 7, displayName: 'Johnny S', from: 'John Smith', source: 'staff' };
      },
      staffRenameDeps: {},
      auditLog: (actor: string, action: string, details: any, o: any) => audits.push({ actor, action, details, o }),
      io: { to: (sid: string) => ({ emit: (ev: string, d: any) => toEmits.push([sid, ev, d]) }) },
      queueAccountSeatRename: (uid: number, n: string) => queued.push([uid, n]),
    }, 'wire');
    const emitted: Array<[string, any]> = [];
    const handlers: Record<string, any> = {};
    (wire as any)({ id: 'A1', on: (e: string, f: any) => { handlers[e] = f; }, emit: (e: string, d: any) => emitted.push([e, d]) });
    return { call: async (d: any) => { await handlers.adminSetDisplayName(d); await flush(); }, emitted, toEmits, audits, queued, calls, authSessions, stubbed };
  }

  it('a non-admin gets Access denied with the decision code; nothing changes', async () => {
    const w = world({ allowed: false });
    await w.call({ userId: 7, name: 'Johnny S' });
    expect(w.emitted).toEqual([['error', { message: 'Access denied', code: 'not_site_admin' }]]);
    expect(w.calls).toEqual([]);
    expect(w.audits).toEqual([]);
  });

  it('success: the result frame, every live session of the target + profileNameUpdated, his seats queued, a durable audit without names on stdout', async () => {
    const w = world();
    await w.call({ userId: 7, name: 'Johnny S' });
    expect(w.calls).toEqual([[7, 'Johnny S']]);
    expect(w.emitted).toEqual([['adminSetDisplayNameResult', { success: true, userId: 7, displayName: 'Johnny S' }]]);
    expect(w.toEmits).toEqual([['T1', 'profileNameUpdated', { displayName: 'Johnny S', source: 'staff' }], ['T2', 'profileNameUpdated', { displayName: 'Johnny S', source: 'staff' }]]);
    expect(w.authSessions.get('T1').displayName).toBe('Johnny S');
    expect(w.authSessions.get('T1').username).toBe('m:target');   // the login handle is never overwritten
    expect(w.authSessions.get('O1').displayName).toBe('Other');
    expect(w.queued).toEqual([[7, 'Johnny S']]);
    expect(w.audits).toEqual([{
      actor: 'm:admin', action: 'ADMIN_SET_DISPLAY_NAME',
      details: { targetUserId: 7, from: 'John Smith', to: 'Johnny S', source: 'staff' },
      o: { printed: { targetUserId: 7, source: 'staff', cleared: false } },
    }]);
    expect(JSON.stringify(w.audits[0].o.printed)).not.toMatch(/John|Johnny/);
    expect([...w.stubbed].filter((n) => !n.includes('.'))).toEqual([]);
  });

  it('a follow-website result of NULL clears the session name without a profileNameUpdated or a seat rename', async () => {
    const w = world({ result: { success: true, userId: 7, displayName: null, from: 'Guest1', source: 'website' } });
    await w.call({ userId: 7, name: null });
    expect(w.emitted).toEqual([['adminSetDisplayNameResult', { success: true, userId: 7, displayName: null }]]);
    expect(w.toEmits).toEqual([]);
    expect(w.queued).toEqual([]);
    expect(w.authSessions.get('T1').displayName).toBeNull();
  });

  it('a refusal carries error + code (+ userId); a thrown error answers server_error', async () => {
    const w = world({ result: { success: false, code: 'name_taken', error: 'Name already taken' } });
    await w.call({ userId: 7, name: 'Taken' });
    expect(w.emitted).toEqual([['adminSetDisplayNameResult', { success: false, error: 'Name already taken', code: 'name_taken', userId: 7 }]]);
    expect(w.audits).toEqual([]);
    const t = world({ throws: true });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await t.call({ userId: 7, name: 'X Y' });
    warn.mockRestore();
    expect(t.emitted).toEqual([['adminSetDisplayNameResult', { success: false, error: 'Server error', code: 'server_error', userId: 7 }]]);
  });

  it('wiring: durable audit action, the deps use the player rules + the locked CAS, auditLog prints `printed`', () => {
    const durable = slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);');
    expect(durable).toContain("'ADMIN_SET_DISPLAY_NAME'");
    const depsSrc = slice('const staffRenameDeps: StaffRenameDeps = {', '\n};\n');
    expect(depsSrc).toContain('refusal: (name) => displayNameRefusal(name),');
    expect(depsSrc).toContain('nameTaken: (name, exceptUserId) => isDisplayNameTakenByOther(name, exceptUserId),');
    expect(depsSrc).toContain('applyDisplayNameIfUnchanged(getPool(), userId, oldName, newName, patch, dropKeys)');
    const audit = fnSrc('function auditLog(');
    expect(audit).toContain('JSON.stringify(opts.printed ?? details)');
  });
});
