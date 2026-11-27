/**
 * 2026-11-26 (players/profiles build, ON-8 + ON-9; contract online C8.1 / C8.2 + R-6 / R-7).
 *
 * ON-8 - the server never STORES 'Player' and every sign-in answer carries the ONE name rule:
 *   storableDisplayName / signInDisplayName / signInNameFields (displayName valid-or-null,
 *   username = that or 'Player' - never the login key, needsUsername only on the OIDC doors);
 *   the storage helpers of the doors (publicNameFromClaim, websiteNameFromMe) refuse 'Player'.
 * ON-9 - renames:
 *   - displayNameRefusal: the whitelist codes + the two rules the SHOW-time name applied
 *     (7+ digits = phone-like; 'Player' reserved): set-time and show-time agree;
 *   - createRenameLimiter: 3 renames per rolling 24 h, 10 attempts per rolling minute, per
 *     ACCOUNT, retryAfterSec, a failed write gives its slot back;
 *   - authManager.setDisplayName (the real module on a fake pg Pool): codes on every refusal,
 *     the limit asked UNDER the row lock with "first name?" (his first pick is never limited),
 *     a refusal writes nothing, a failed write releases the slot.
 *
 * Fails on 9b06e47: displayNameRefusal / renameLimits / signInNameFields / storableDisplayName
 * did not exist; "Ace1234567" and "Player" were accepted (and then shown as "Player" to
 * everyone else), there was no rename limit, and an unwhitelistable sign-in name was STORED
 * as 'Player' (needsUsername false: never asked).
 */
export {};   // a module (its own scope)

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
    async connect(): Promise<unknown> {
      return { query: (sql: string, params?: unknown[]) => this.query(sql, params), release: () => undefined };
    }
    async end(): Promise<void> {}
  },
  types: { setTypeParser() {} },
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const am = require('../src/auth/authManager') as typeof import('../src/auth/authManager');
const dn = require('../src/auth/displayName') as typeof import('../src/auth/displayName');
const rl = require('../src/auth/renameLimits') as typeof import('../src/auth/renameLimits');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeAll(async () => {
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://fake:fake@127.0.0.1:1/fake';
  try { await am.initDB(); } finally {
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
  }
});
beforeEach(() => { mockPg.queries = []; mockPg.reply = null; });
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('ON-8 - never store Player; the ONE sign-in name rule', () => {
  it('storableDisplayName: the whitelist form, else NULL - never "Player" (any case)', () => {
    expect(dn.storableDisplayName('John S.')).toBe('John S.');
    expect(dn.storableDisplayName('Christopher Montgomery-Smithson')).toBe('Christopher M.');
    expect(dn.storableDisplayName('美琪 王')).toBeNull();
    expect(dn.storableDisplayName('7205551234')).toBeNull();
    expect(dn.storableDisplayName('Player')).toBeNull();
    expect(dn.storableDisplayName(' player ')).toBeNull();
    expect(dn.storableDisplayName(null)).toBeNull();
    expect(dn.accountDisplayName(null)).toBe('Player');   // the SHOW-time fallback is unchanged
  });

  it('the doors never produce "Player" to store (claim / website name)', () => {
    expect(dn.publicNameFromClaim('Player')).toBeNull();
    expect(dn.publicNameFromClaim('John Smith')).toBe('John S.');
    expect(dn.websiteNameFromMe({ firstName: 'Player', lastName: '' })).toBeNull();
    expect(dn.websiteNameFromMe({ displayName: 'Player', firstName: 'Ann', lastName: 'Lee' })).toBe('Ann L.');
  });

  it.each([
    // stored, askForName -> displayName, username, needsUsername
    ['Ace High', true, 'Ace High', 'Ace High', false],
    [null, true, null, 'Player', true],
    ['Player', true, null, 'Player', true],
    ['player', true, null, 'Player', true],
    ['Bob?', true, null, 'Player', true],
    ['7205551234', true, null, 'Player', true],
    ['m:aaaaaaaa-1111-4111-8111-111111111111', true, null, 'Player', true],
    [' Ace High ', true, 'Ace High', 'Ace High', false],
    [null, false, null, 'Player', false],          // ticket / resume / waitlist: never the choose-a-name screen
    ['Ace High', false, 'Ace High', 'Ace High', false],
  ])('signInNameFields(%p, ask=%p)', (stored, ask, displayName, username, needs) => {
    expect(dn.signInNameFields(stored, { askForName: ask as boolean })).toEqual({ displayName, username, needsUsername: needs });
  });
});

describe('ON-9 - displayNameRefusal (set-time = show-time rules)', () => {
  it.each([
    ['A', 'name_length'],
    ['x'.repeat(21), 'name_length'],
    ['Bob<', 'name_chars'],
    ['José', 'name_chars'],
    ['...', 'name_no_alnum'],
    ['Ace1234567', 'name_phone_like'],
    ['Ace 123-456-7', 'name_phone_like'],
    ['Player', 'name_reserved'],
    ['PLAYER', 'name_reserved'],
    [42, 'name_length'],
  ])('%p -> %s', (name, code) => {
    expect(am.displayNameRefusal(name)).toMatchObject({ code });
  });
  it('a good name passes; 6 digits are fine', () => {
    expect(am.displayNameRefusal('Ace 123456')).toBeNull();
    expect(am.displayNameRefusal("O'Neil-Smith_2")).toBeNull();
    expect(am.displayNameRefusal('  Ace High ')).toBeNull();
  });
});

describe('ON-9 - createRenameLimiter', () => {
  const H = 60 * 60_000;
  it('3 renames per rolling 24 h per account; retryAfterSec until the oldest frees; other accounts unaffected', () => {
    const lim = rl.createRenameLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(lim.reserveRename(7, t0 + i * H).ok).toBe(true);
    const refused = lim.reserveRename(7, t0 + 5 * H);
    expect(refused).toEqual({ ok: false, retryAfterSec: 19 * 3600 });
    expect(lim.reserveRename(8, t0 + 5 * H).ok).toBe(true);
    expect(lim.reserveRename(7, t0 + 24 * H).ok).toBe(true);          // the first one aged out
    expect(lim.stats()).toMatchObject({ renamesRefused: 1 });
  });

  it('a failed write releases its slot (once)', () => {
    const lim = rl.createRenameLimiter();
    const a = lim.reserveRename(7, 10);
    const b = lim.reserveRename(7, 20);
    const c = lim.reserveRename(7, 30);
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    if (c.ok) { c.release(); c.release(); }
    expect(lim.reserveRename(7, 40).ok).toBe(true);
    expect(lim.reserveRename(7, 50).ok).toBe(false);
  });

  it('10 attempts per rolling minute; a refused attempt is not counted', () => {
    const lim = rl.createRenameLimiter();
    for (let i = 0; i < 10; i++) expect(lim.attempt(7, 1000 + i)).toBeNull();
    expect(lim.attempt(7, 30_000)).toBe(31);                          // 1000 + 60 s - 30 s
    expect(lim.attempt(7, 61_000)).toBeNull();                          // the first stamp aged out
    expect(lim.stats().attemptsRefused).toBe(1);
  });

  it('memory stays bounded (expired accounts pruned past maxKeys)', () => {
    const lim = rl.createRenameLimiter({ maxKeys: 5 });
    for (let id = 1; id <= 50; id++) lim.reserveRename(id, id * 25 * H);
    expect(lim.stats().accounts).toBeLessThanOrEqual(5);
  });

  it('renameWaitText', () => {
    expect(rl.renameWaitText(19 * 3600)).toBe('19 hours');
    expect(rl.renameWaitText(3600)).toBe('1 hour');
    expect(rl.renameWaitText(31)).toBe('1 minute');
    expect(rl.renameWaitText(600)).toBe('10 minutes');
  });
});

describe('ON-9 - authManager.setDisplayName (real module, fake pg)', () => {
  const lockedRow = (displayName: string | null) => (sql: string) => (/FOR UPDATE/.test(sql)
    ? { rows: [{ stats: '{"masterUserId":"m1"}', display_name: displayName }], rowCount: 1 } : undefined);

  it('phone-like and "Player" names are refused with their code and nothing is queried', async () => {
    expect(await am.setDisplayName(5, 'Ace1234567')).toMatchObject({ success: false, code: 'name_phone_like' });
    expect(await am.setDisplayName(5, 'player')).toMatchObject({ success: false, code: 'name_reserved' });
    expect(mockPg.queries).toEqual([]);
  });

  it("a RENAME asks the limit under the row lock (firstName false); refused -> ROLLBACK, no UPDATE, rename_rate_limited + retryAfterSec", async () => {
    mockPg.reply = lockedRow('Ace High');
    const asked: boolean[] = [];
    const r = await am.setDisplayName(5, 'Ace Low', { renameGate: { reserve: (first) => { asked.push(first); return { ok: false, retryAfterSec: 3600 }; } } });
    expect(r).toEqual({ success: false, code: 'rename_rate_limited', retryAfterSec: 3600, error: expect.any(String) });
    expect(asked).toEqual([false]);
    const seq = mockPg.queries.map((q) => norm(q.sql));
    expect(seq.slice(seq.indexOf('BEGIN'))).toEqual(['BEGIN', 'SELECT stats, display_name FROM users WHERE id = $1 FOR UPDATE', 'ROLLBACK']);
  });

  it('his FIRST name (no valid name stored: NULL, "Player", a phone) is asked as firstName true and reported', async () => {
    for (const stored of [null, 'Player', '7205551234']) {
      mockPg.queries = [];
      mockPg.reply = lockedRow(stored);
      const asked: boolean[] = [];
      const r = await am.setDisplayName(5, 'Ace High', { renameGate: { reserve: (first) => { asked.push(first); return { ok: true, release: () => undefined }; } } });
      expect(r).toEqual({ success: true, firstName: true });
      expect(asked).toEqual([true]);
    }
  });

  it('review fix: saving the UNCHANGED name (the editor opens filled in) never takes a slot - 4 no-op saves, then 3 real renames still pass', async () => {
    const lim = rl.createRenameLimiter();
    const gate = { reserve: (first: boolean) => (first ? { ok: true as const, release: () => undefined } : lim.reserveRename(5)) };
    let stored = 'Ace High';
    mockPg.reply = (sql, params) => {
      if (/FOR UPDATE/.test(sql)) return { rows: [{ stats: '{}', display_name: stored }], rowCount: 1 };
      if (/^UPDATE users SET display_name/.test(norm(sql))) { stored = String((params as unknown[])[0]); return { rows: [], rowCount: 1 }; }
      return undefined;
    };
    for (let i = 0; i < 4; i++) expect(await am.setDisplayName(5, 'Ace High', { renameGate: gate })).toEqual({ success: true, firstName: false });
    expect(await am.setDisplayName(5, ' Ace High ', { renameGate: gate })).toEqual({ success: true, firstName: false });   // trimmed = unchanged
    expect(lim.stats().renamesHeld).toBe(0);
    // the no-op save still writes (the 'player' source stamp, as any save did)
    expect(mockPg.queries.filter((q) => /^UPDATE users SET display_name/.test(norm(q.sql))).length).toBe(5);
    for (const n of ['Ace Low', 'Ace Mid', 'Ace Top']) expect(await am.setDisplayName(5, n, { renameGate: gate })).toMatchObject({ success: true });
    expect(await am.setDisplayName(5, 'Ace Again', { renameGate: gate })).toMatchObject({ success: false, code: 'rename_rate_limited' });
    expect(lim.stats().renamesHeld).toBe(3);
  });

  it('a re-case of the stored name counts as a rename (others see it)', async () => {
    mockPg.reply = lockedRow('ace high');
    const asked: boolean[] = [];
    await am.setDisplayName(5, 'Ace High', { renameGate: { reserve: (first) => { asked.push(first); return { ok: true, release: () => undefined }; } } });
    expect(asked).toEqual([false]);
  });

  it('a write that throws after the slot was taken releases it', async () => {
    mockPg.reply = (sql) => (/FOR UPDATE/.test(sql) ? { rows: [{ stats: '{}', display_name: 'Ace High' }], rowCount: 1 }
      : /^UPDATE users SET display_name/.test(norm(sql)) ? new Error('db blip') : undefined);
    let released = 0;
    await expect(am.setDisplayName(5, 'Ace Low', { renameGate: { reserve: () => ({ ok: true, release: () => { released++; } }) } })).rejects.toThrow('db blip');
    expect(released).toBe(1);
  });
});
