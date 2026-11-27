/**
 * 2026-11-26 (players/profiles build, ON-18) - adminClearIdentityStamp removes the identity
 * stamp in ONE locked transaction (SELECT ... FOR UPDATE, the key removed from THAT value,
 * UPDATE, COMMIT on the same client) - the old handler read the stats with a plain SELECT and
 * rewrote the whole column afterwards, so the counters of a hand that completed in between
 * were lost.
 *   - the statement sequence on one client (fake pool), by id and by username;
 *   - already unowned / not found: nothing written (ROLLBACK);
 *   - a DB error rolls back and throws;
 *   - the handler is wired to it (and keeps its answers);
 *   - on Postgres (PGlite): only masterUserId goes, every other stats key stays, 'archived'
 *     is cleared with the stamp when the column is proven, 'deleted' stays.
 *
 * Fails on 9b06e47: identityStampClear.ts did not exist; the handler's stats read was a plain
 * getPool().query (no lock, no transaction).
 */
import vm from 'vm';
import { clearIdentityStampLocked, STAMP_CLEAR_UPDATE_SQL, STAMP_CLEAR_UPDATE_WITH_STATUS_SQL } from '../src/auth/identityStampClear';
import { handlerSrc } from './helpers/indexSource';

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
function fakePool(reply: (sql: string, params: unknown[]) => any) {
  const log: Array<{ client: number; sql: string; params: unknown[] }> = [];
  let clients = 0;
  let released = 0;
  return {
    log, released: () => released,
    connect: async () => {
      const id = ++clients;
      return {
        query: async (sql: string, params: unknown[] = []) => {
          log.push({ client: id, sql: norm(sql), params });
          const r = reply(norm(sql), params);
          if (r instanceof Error) throw r;
          return r || { rows: [], rowCount: 0 };
        },
        release: () => { released++; },
      };
    },
  };
}

describe('clearIdentityStampLocked (fake pool)', () => {
  const row = { id: 42, stats: JSON.stringify({ masterUserId: 'm-1', masterUsername: 'ann.lee', handsPlayed: 120, handsWon: 30 }), is_admin: false };

  it('by id: BEGIN, SELECT ... FOR UPDATE, UPDATE from the LOCKED value, COMMIT - all on ONE client', async () => {
    const pool = fakePool((sql) => (sql.startsWith('SELECT') ? { rows: [row] } : undefined));
    const r = await clearIdentityStampLocked(pool, { userId: 42 }, { masterStatusColumn: true });
    expect(r).toEqual({ found: true, userId: 42, isAdmin: false, clearedMasterUserId: 'm-1' });
    expect(pool.log.map((l) => l.sql)).toEqual([
      'BEGIN',
      'SELECT id, stats, is_admin FROM users WHERE id = $1 FOR UPDATE',
      norm(STAMP_CLEAR_UPDATE_WITH_STATUS_SQL),
      'COMMIT',
    ]);
    expect(new Set(pool.log.map((l) => l.client)).size).toBe(1);
    expect(JSON.parse(String(pool.log[2].params[0]))).toEqual({ masterUsername: 'ann.lee', handsPlayed: 120, handsWon: 30 });
    expect(pool.log[2].params[1]).toBe(42);
    expect(pool.released()).toBe(1);
  });

  it('by username (case-insensitive, one row, locked); without the proven column the plain UPDATE', async () => {
    const pool = fakePool((sql) => (sql.startsWith('SELECT') ? { rows: [row] } : undefined));
    await clearIdentityStampLocked(pool, { userId: null, username: 'Ann.Lee' }, { masterStatusColumn: false });
    expect(pool.log[1]).toMatchObject({ sql: 'SELECT id, stats, is_admin FROM users WHERE LOWER(username) = LOWER($1) ORDER BY id LIMIT 1 FOR UPDATE', params: ['Ann.Lee'] });
    expect(pool.log[2].sql).toBe(STAMP_CLEAR_UPDATE_SQL);
  });

  it('already unowned / not found: nothing written (ROLLBACK)', async () => {
    const unowned = fakePool((sql) => (sql.startsWith('SELECT') ? { rows: [{ id: 7, stats: '{"handsPlayed":3}', is_admin: true }] } : undefined));
    expect(await clearIdentityStampLocked(unowned, { userId: 7 }, { masterStatusColumn: true })).toEqual({ found: true, userId: 7, isAdmin: true, clearedMasterUserId: null });
    expect(unowned.log.map((l) => l.sql)).toEqual(['BEGIN', 'SELECT id, stats, is_admin FROM users WHERE id = $1 FOR UPDATE', 'ROLLBACK']);
    const none = fakePool(() => undefined);
    expect(await clearIdentityStampLocked(none, { userId: 8 }, { masterStatusColumn: true })).toEqual({ found: false });
    expect(none.log.map((l) => l.sql)).toEqual(['BEGIN', 'SELECT id, stats, is_admin FROM users WHERE id = $1 FOR UPDATE', 'ROLLBACK']);
  });

  it('a DB error rolls back, releases and throws', async () => {
    const pool = fakePool((sql) => (sql.startsWith('SELECT') ? { rows: [row] } : sql.startsWith('UPDATE') ? new Error('blip') : undefined));
    await expect(clearIdentityStampLocked(pool, { userId: 42 }, { masterStatusColumn: true })).rejects.toThrow('blip');
    expect(pool.log[pool.log.length - 1].sql).toBe('ROLLBACK');
    expect(pool.released()).toBe(1);
  });

  it('wiring: the handler writes only through it (no plain read-then-rewrite left) and keeps its answers', () => {
    const h = handlerSrc('adminClearIdentityStamp', '\n  });\n');
    expect(h).toContain('const res = await clearIdentityStampLocked(getPool(), {');
    expect(h).not.toContain("getPool().query('SELECT id, username, stats, is_admin FROM users");
    expect(h).not.toContain('await getPool().query(');
    expect(h).toContain("socket.emit('adminClearIdentityStampResult', { success: false, error: 'User not found' });");
    expect(h).toContain("message: 'Row was already unowned — nothing to clear.',");
    expect(h).toContain("auditLog(auth.username, 'ADMIN_CLEAR_IDENTITY_STAMP', {");
    expect(h).toContain('success: true, userId: row.id, cleared: true, previousMasterUserId: clearedMasterUserId,');
  });
});

let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

describeDb('clearIdentityStampLocked on Postgres (PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  const pool = () => {
    const query = async (text: string, params?: unknown[]) => {
      const r = await db.query(text, params ?? []);
      return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
    };
    return { connect: async () => ({ query, release: () => {} }) };
  };
  beforeEach(async () => {
    db = new PGlite();
    await db.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, stats TEXT DEFAULT '{}', is_admin BOOLEAN DEFAULT FALSE,
      master_status TEXT, master_status_at TIMESTAMPTZ)`);
  });
  afterEach(async () => { await db.close(); });

  it("only masterUserId goes; every other key stays; 'archived' cleared with it, 'deleted' kept", async () => {
    const s = { masterUserId: 'm-1', masterUsername: 'ann.lee', masterPhone: '3035550100', handsPlayed: 120, handsWon: 30, biggestPot: 9000 };
    await db.query("INSERT INTO users (username, stats, master_status) VALUES ('m:1', $1, 'archived'), ('m:2', $1, 'deleted')", [JSON.stringify(s)]);
    const a = await clearIdentityStampLocked(pool(), { userId: 1 }, { masterStatusColumn: true });
    const b = await clearIdentityStampLocked(pool(), { username: 'M:2' }, { masterStatusColumn: true });
    expect([a, b]).toEqual([
      { found: true, userId: 1, isAdmin: false, clearedMasterUserId: 'm-1' },
      { found: true, userId: 2, isAdmin: false, clearedMasterUserId: 'm-1' },
    ]);
    const { rows } = await db.query('SELECT id, stats, master_status FROM users ORDER BY id');
    const rest = { masterUsername: 'ann.lee', masterPhone: '3035550100', handsPlayed: 120, handsWon: 30, biggestPot: 9000 };
    expect(rows.map((r: any) => [r.id, JSON.parse(r.stats), r.master_status])).toEqual([[1, rest, null], [2, rest, 'deleted']]);
    expect(await clearIdentityStampLocked(pool(), { userId: 1 }, { masterStatusColumn: true })).toMatchObject({ clearedMasterUserId: null });
  });
});
