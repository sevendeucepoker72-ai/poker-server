/**
 * 2026-11-26 (players/profiles build, ON-7; contract names C-16): authManager.setDisplayName
 * - "Name already taken" is checked against ACTIVE rows only: a banned row, a merged-away
 *   tombstone ("mergedInto") and a carried-over guest row ("claimedBy") no longer reserve a name
 *   (134 names were blocked by such rows); admin rows still do;
 * - a successful rename stamps stats.displayNameSource = 'player' in the SAME locked write as the
 *   name (the website follow never overwrites a name the player chose).
 * Runs on a fake pg Pool (the real module, its initDB on the fake).
 */
export {};   // a module (its own scope): econScratchDailyCap.test.ts declares the same harness names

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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const am = require('../src/auth/authManager') as typeof import('../src/auth/authManager');

beforeAll(async () => {
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://fake:fake@127.0.0.1:1/fake';
  try { await am.initDB(); } finally {
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
  }
});

beforeEach(() => { mockPg.queries = []; mockPg.reply = null; });

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('setDisplayName — active-row uniqueness + the player source stamp', () => {
  it('the taken-check ignores banned rows, tombstones and claimed guests (admins still count); trimmed + case-insensitive', async () => {
    mockPg.reply = (sql) => (/FOR UPDATE/.test(sql) ? { rows: [{ stats: '{"masterUserId":"m1","handsPlayed":3}' }], rowCount: 1 } : undefined);
    // + ON-9: firstName (the locked row had no valid name: this is his first pick).
    expect(await am.setDisplayName(5, '  Ace High ')).toEqual({ success: true, firstName: true });
    const check = norm(mockPg.queries[0].sql);
    expect(check).toContain('LOWER(TRIM(display_name)) = LOWER($1) AND id <> $2');
    expect(check).toContain('COALESCE(banned, FALSE) = FALSE');
    expect(check).toContain(`position('"mergedInto"' in COALESCE(stats::text, '')) = 0`);
    expect(check).toContain(`position('"claimedBy"' in COALESCE(stats::text, '')) = 0`);
    expect(check).not.toContain('is_admin');
    expect(check).not.toContain('master_status');   // the column may not exist (ON-3 probes it)
    expect(mockPg.queries[0].params).toEqual(['Ace High', 5]);
  });

  it('a success writes the name AND displayNameSource:player in one locked transaction (other stats kept)', async () => {
    mockPg.reply = (sql) => (/FOR UPDATE/.test(sql) ? { rows: [{ stats: '{"masterUserId":"m1","handsPlayed":3,"displayNameSource":"website"}' }], rowCount: 1 } : undefined);
    await am.setDisplayName(5, 'Ace');
    const seq = mockPg.queries.map((q) => norm(q.sql));
    const at = seq.indexOf('BEGIN');
    expect(seq.slice(at)).toEqual([
      'BEGIN',
      'SELECT stats, display_name FROM users WHERE id = $1 FOR UPDATE',   // + display_name (ON-9: first name or a rename)
      'UPDATE users SET display_name = $1, stats = $2 WHERE id = $3',
      'COMMIT',
    ]);
    const upd = mockPg.queries[at + 2].params!;
    expect(upd[0]).toBe('Ace');
    expect(JSON.parse(String(upd[1]))).toEqual({ masterUserId: 'm1', handsPlayed: 3, displayNameSource: 'player' });
    expect(upd[2]).toBe(5);
  });

  it('a name held by an ACTIVE row is refused and nothing is written', async () => {
    mockPg.reply = (sql) => (/LOWER\(TRIM\(display_name\)\)/.test(sql) ? { rows: [{ '?column?': 1 }], rowCount: 1 } : undefined);
    expect(await am.setDisplayName(5, 'Taken')).toEqual({ success: false, error: 'Name already taken', code: 'name_taken' });   // + code (ON-9)
    expect(mockPg.queries.map((q) => norm(q.sql))).not.toContain('BEGIN');
  });

  it('the whitelist refusals are unchanged (no query; + their ON-9 code)', async () => {
    expect(await am.setDisplayName(5, 'A')).toEqual({ success: false, error: 'Name must be 2-20 characters', code: 'name_length' });
    expect(await am.setDisplayName(5, 'Bob<')).toMatchObject({ success: false });
    expect(mockPg.queries).toEqual([]);
  });
});
