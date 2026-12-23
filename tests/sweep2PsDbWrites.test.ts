/**
 * Platform sweep 2 (2026-12-22, group ps) — what the live Railway logs showed.
 *
 *  railway-live-errors-2  recordHand (a player's Hand History copy) made ONE attempt: 38
 *        copies were lost to "Query read timeout" bursts 12-15..12-18, and its pool
 *        acquire sat outside the try (an acquire timeout was never even logged). Now a
 *        connection / acquire / timeout failure is retried with the same handId (the
 *        INSERT is ON CONFLICT DO NOTHING, so a retry never adds a second row).
 *        recordChipWins (the season ranking's ledger) retries only while ACQUIRING its
 *        connection fails: that never reached the server, so it cannot count a hand
 *        twice. The upsert itself still runs once (a read timeout may have committed).
 *        Review: hand-complete fires one recordHand per viewer, unawaited, so at most 3
 *        run at once (the pool has 10 connections), and a query timeout (that attempt
 *        held a connection 8-16 s) is retried once; acquire failures keep all three.
 *  railway-live-errors-4  the pool 'error' handler logged the raw error; pg-pool hangs
 *        the idle Client on it, and the dump printed the DB host, user, database and the
 *        backend cancel key. Now: code, severity and a masked message only.
 *
 * Runs the REAL authManager / economyDb on a fake pg Pool. Names and ids are invented.
 */
export {};   // a module (its own scope): other fake-pg tests declare the same harness names

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-sweep2-db-writes';
const FAKE_URL = 'postgres://pg_app_user:s3cretpw@db.internal.example:5432/railway_db';

interface Failure { match: RegExp; err: Error }
const mockPg = {
  onError: null as null | ((e: unknown) => void),
  connects: 0,
  connectFailures: [] as Error[],
  failures: [] as Failure[],
  queries: [] as Array<{ sql: string; params: unknown[] | undefined }>,
  releases: [] as unknown[],
  hands: new Set<string>(),
  chipWins: new Map<string, number>(),
  active: 0,                               // connections handed out and not yet released
  maxActive: 0,
  insertGate: null as null | Promise<void>, // a hand-history INSERT waits on it (a slow DB)
};
const pgErr = (message: string, code?: string): Error => Object.assign(new Error(message), code ? { code } : {});

jest.mock('pg', () => ({
  Pool: class FakePool {
    constructor(public opts: unknown) {}
    on(ev: string, fn: (e: unknown) => void): this { if (ev === 'error') mockPg.onError = fn; return this; }
    async query(sql: string, params?: unknown[]): Promise<unknown> {
      mockPg.queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    }
    async connect(): Promise<unknown> {
      mockPg.connects++;
      const cf = mockPg.connectFailures.shift();
      if (cf) throw cf;
      const pendingHands: string[] = [];
      mockPg.active++;
      mockPg.maxActive = Math.max(mockPg.maxActive, mockPg.active);
      return {
        query: async (sql: string, params: unknown[] = []) => {
          const q = sql.replace(/\s+/g, ' ').trim();
          mockPg.queries.push({ sql: q, params });
          if (mockPg.insertGate && /^INSERT INTO user_hand_history/.test(q)) await mockPg.insertGate;
          const at = mockPg.failures.findIndex((f) => f.match.test(q));
          if (at >= 0) { const [f] = mockPg.failures.splice(at, 1); throw f.err; }
          if (/^INSERT INTO user_hand_history/.test(q)) pendingHands.push(`${params[0]}|${params[1]}`);
          if (q === 'COMMIT') { for (const k of pendingHands) mockPg.hands.add(k); pendingHands.length = 0; }
          if (q === 'ROLLBACK') pendingHands.length = 0;
          if (/^INSERT INTO user_chip_wins/.test(q)) {
            const k = `${params[0]}|${params[1]}`;
            mockPg.chipWins.set(k, (mockPg.chipWins.get(k) || 0) + Number(params[2]));
          }
          return { rows: [], rowCount: 0 };
        },
        release: (err?: unknown) => { mockPg.active--; mockPg.releases.push(err); },
      };
    }
    async end(): Promise<void> {}
  },
  types: { setTypeParser() {} },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const am = require('../src/auth/authManager') as typeof import('../src/auth/authManager');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const edb = require('../src/economy/economyDb') as typeof import('../src/economy/economyDb');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pgErrorLogText, isTransientPgError, isQueryTimeout } = require('../src/auth/pgErrors') as typeof import('../src/auth/pgErrors');

let savedUrl: string | undefined;
beforeAll(async () => {
  savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = FAKE_URL;
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try { await am.initDB(); } finally { log.mockRestore(); }
});
afterAll(() => { if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl; });

let warn: jest.SpyInstance;
beforeEach(() => {
  mockPg.connects = 0; mockPg.connectFailures = []; mockPg.failures = []; mockPg.queries = []; mockPg.releases = [];
  mockPg.hands.clear(); mockPg.chipWins.clear();
  mockPg.active = 0; mockPg.maxActive = 0; mockPg.insertGate = null;
  am.handWriteRetry.delaysMs = [0, 0, 0];
  am.handWriteRetry.maxQueryTimeoutRetries = 1;
  am.handWriteLimit.concurrency = 3; am.handWriteLimit.queueMax = 500;
  edb.chipWinsConnectRetry.delaysMs = [0, 0, 0];
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { warn.mockRestore(); });

const inserts = () => mockPg.queries.filter((q) => /^INSERT INTO user_hand_history/.test(q.sql));
const HAND_ID = 'T1-7-3-1766400000000';

describe('railway-live-errors-2 — a Hand History copy survives a DB blip', () => {
  it('an acquire timeout is retried (it used to escape the try: never logged, never retried); one row', async () => {
    mockPg.connectFailures.push(pgErr('timeout exceeded when trying to connect'));
    await expect(am.recordHand(41, HAND_ID, { handNumber: 7 })).resolves.toBeUndefined();
    expect(mockPg.connects).toBe(2);
    expect([...mockPg.hands]).toEqual([`41|${HAND_ID}`]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['[recordHand 41] attempt 1 failed (retrying):']);
  });

  it('a read timeout on the INSERT: rolled back, retried with the SAME handId; one row', async () => {
    mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('Query read timeout') });
    await am.recordHand(41, HAND_ID, { handNumber: 7 });
    expect(inserts().map((q) => q.params?.[1])).toEqual([HAND_ID, HAND_ID]);
    expect(mockPg.queries.map((q) => q.sql).filter((s) => s === 'ROLLBACK')).toHaveLength(1);
    expect([...mockPg.hands]).toEqual([`41|${HAND_ID}`]);
    expect(mockPg.releases).toEqual([undefined, undefined]);   // both connections went back healthy
  });

  it('a COMMIT that timed out on the client but committed on the server: the retry is a no-op (ON CONFLICT DO NOTHING)', async () => {
    mockPg.hands.add(`41|${HAND_ID}`);   // the server kept attempt 1
    mockPg.failures.push({ match: /^COMMIT$/, err: pgErr('Connection terminated unexpectedly') });
    await am.recordHand(41, HAND_ID, { handNumber: 7 });
    expect(inserts()[1].sql).toContain('ON CONFLICT (user_id, hand_id) DO NOTHING');
    expect([...mockPg.hands]).toEqual([`41|${HAND_ID}`]);
  });

  it('a non-transient error is not retried; recordHand never rejects', async () => {
    mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('invalid input syntax for type json', '22P02') });
    await expect(am.recordHand(41, HAND_ID, { handNumber: 7 })).resolves.toBeUndefined();
    expect(inserts()).toHaveLength(1);
    expect(mockPg.hands.size).toBe(0);
    expect(String(warn.mock.calls[0][0])).toBe('[recordHand 41] failed:');
  });

  it('bounded: 1 attempt + 3 retries, then it gives up (logged); a connection whose ROLLBACK failed is destroyed', async () => {
    for (let i = 0; i < 6; i++) mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('Connection terminated unexpectedly') });
    mockPg.failures.push({ match: /^ROLLBACK$/, err: pgErr('Connection terminated unexpectedly') });
    await expect(am.recordHand(41, HAND_ID, { handNumber: 7 })).resolves.toBeUndefined();
    expect(inserts()).toHaveLength(4);
    expect(mockPg.releases).toEqual([true, undefined, undefined, undefined]);
    expect(mockPg.hands.size).toBe(0);
    expect(String(warn.mock.calls[warn.mock.calls.length - 1][0])).toBe('[recordHand 41] failed:');
  });
});

describe('railway-live-errors-2 review — hand-history retries never starve the pool', () => {
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const gate = () => {
    let open!: () => void;
    mockPg.insertGate = new Promise<void>((r) => { open = r; });
    return () => { mockPg.insertGate = null; open(); };
  };

  it('a query timeout (that attempt sat on a connection 8-16 s) is retried ONCE, not three times', async () => {
    for (let i = 0; i < 6; i++) mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('Query read timeout') });
    await expect(am.recordHand(41, HAND_ID, { handNumber: 7 })).resolves.toBeUndefined();
    expect(inserts()).toHaveLength(2);
    expect(mockPg.hands.size).toBe(0);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['[recordHand 41] attempt 1 failed (retrying):', '[recordHand 41] failed:']);
  });

  it('a statement timeout (57014) on the trim counts the same: two attempts, then it gives up', async () => {
    for (let i = 0; i < 3; i++) mockPg.failures.push({ match: /^DELETE FROM user_hand_history/, err: pgErr('canceling statement due to statement timeout', '57014') });
    await am.recordHand(41, HAND_ID, { handNumber: 7 });
    expect(inserts()).toHaveLength(2);
    expect(mockPg.hands.size).toBe(0);
  });

  it('acquire failures (no server connection held) keep the full ladder and do not use up the timeout retry', async () => {
    mockPg.connectFailures.push(pgErr('timeout exceeded when trying to connect'), pgErr('timeout exceeded when trying to connect'));
    mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('Query read timeout') });
    await am.recordHand(41, HAND_ID, { handNumber: 7 });
    expect(mockPg.connects).toBe(4);
    expect(inserts()).toHaveLength(2);
    expect([...mockPg.hands]).toEqual([`41|${HAND_ID}`]);
  });

  it('a 9-seat hand end holds at most 3 pool connections at once; every copy still lands', async () => {
    const open = gate();
    const writes = Array.from({ length: 9 }, (_, i) => am.recordHand(100 + i, `T1-7-${i}-1766400000000`, { handNumber: 7 }));
    await tick(); await tick();
    expect(mockPg.connects).toBe(3);
    expect(mockPg.active).toBe(3);
    open();
    await Promise.all(writes);
    expect(mockPg.connects).toBe(9);
    expect(mockPg.maxActive).toBe(3);
    expect(mockPg.active).toBe(0);
    expect(mockPg.hands.size).toBe(9);
  });

  it('the limit holds while copies retry; each failed copy is retried and lands', async () => {
    for (let i = 0; i < 3; i++) mockPg.failures.push({ match: /^INSERT INTO user_hand_history/, err: pgErr('Query read timeout') });
    mockPg.connectFailures.push(pgErr('timeout exceeded when trying to connect'));
    await Promise.all(Array.from({ length: 9 }, (_, i) => am.recordHand(200 + i, `T2-3-${i}-1766400000000`, { handNumber: 3 })));
    expect(mockPg.maxActive).toBeLessThanOrEqual(3);
    expect(mockPg.active).toBe(0);
    expect(mockPg.hands.size).toBe(9);
  });

  it('past queueMax waiting writes a new copy is dropped (logged once, no user id); the queued ones land', async () => {
    am.handWriteLimit.concurrency = 1; am.handWriteLimit.queueMax = 2;
    const open = gate();
    const writes = Array.from({ length: 5 }, (_, i) => am.recordHand(300 + i, `T3-9-${i}-1766400000000`, { handNumber: 9 }));
    await tick(); await tick();
    expect(mockPg.connects).toBe(1);
    const full = warn.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('write queue full'));
    expect(full).toEqual(['[recordHand] write queue full (2 waiting): hand history copies dropped since the last report: 1']);
    open();
    await Promise.all(writes);
    expect([...mockPg.hands].sort()).toEqual(['300|T3-9-0-1766400000000', '301|T3-9-1-1766400000000', '302|T3-9-2-1766400000000']);
    expect(mockPg.maxActive).toBe(1);
  });
});

describe('railway-live-errors-2 — a winner\'s chips-won row survives a pool-acquire failure, never twice', () => {
  const upserts = () => mockPg.queries.filter((q) => /^INSERT INTO user_chip_wins/.test(q.sql));

  it('the acquire fails once, then works: the hand\'s net is added ONCE', async () => {
    mockPg.connectFailures.push(pgErr('timeout exceeded when trying to connect'));
    await edb.recordChipWins(41, '2026-12-21', 1200, 1);
    expect(mockPg.connects).toBe(2);
    expect(upserts()).toHaveLength(1);
    expect(mockPg.chipWins.get('41|2026-12-21')).toBe(1200);
  });

  it('a read timeout on the upsert is NOT retried (it may have committed); the error reaches the caller\'s failure counter', async () => {
    mockPg.failures.push({ match: /^INSERT INTO user_chip_wins/, err: pgErr('Query read timeout') });
    await expect(edb.recordChipWins(41, '2026-12-21', 1200, 1)).rejects.toThrow('Query read timeout');
    expect(upserts()).toHaveLength(1);
    expect(mockPg.releases).toEqual([true]);   // the busy connection is destroyed
  });

  it('an acquire that keeps failing gives up after 1 + 3 tries', async () => {
    for (let i = 0; i < 6; i++) mockPg.connectFailures.push(pgErr('Connection terminated due to connection timeout'));
    await expect(edb.recordChipWins(41, '2026-12-21', 1200, 1)).rejects.toThrow('connection timeout');
    expect(mockPg.connects).toBe(4);
    expect(upserts()).toHaveLength(0);
  });

  it('an explicit connection (a caller\'s own) is used as is: one query, no acquire', async () => {
    const own = { query: jest.fn(async () => ({ rows: [], rowCount: 1 })) };
    await edb.recordChipWins(41, '2026-12-21', -300, 1, own);
    expect(own.query).toHaveBeenCalledTimes(1);
    expect(mockPg.connects).toBe(0);
  });
});

describe('railway-live-errors-4 — the pool error log never prints the connection', () => {
  const idleClientError = (message: string) => Object.assign(pgErr(message, '57P01'), {
    severity: 'FATAL',
    client: {
      connectionParameters: { user: 'pg_app_user', database: 'railway_db', port: 5432, host: 'db.internal.example', application_name: 'poker-server:x' },
      processID: 4242, secretKey: 987654321, _queryQueue: [], stream: {},
    },
  });

  it('a Postgres restart: code, severity and message are logged; no Client, host, user, database or cancel key', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(mockPg.onError).toBeInstanceOf(Function);
      mockPg.onError!(idleClientError('terminating connection due to administrator command'));
      expect(err).toHaveBeenCalledTimes(1);
      const printed = err.mock.calls[0].map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      expect(err.mock.calls[0].every((a) => typeof a === 'string')).toBe(true);   // never an object to inspect
      expect(printed).toBe('[Auth] PostgreSQL pool error: code=57P01 severity=FATAL message=terminating connection due to administrator command');
      for (const leak of ['connectionParameters', 'secretKey', '987654321', '4242', 'db.internal.example', 'pg_app_user', 'railway_db', 's3cretpw']) {
        expect(printed).not.toContain(leak);
      }
    } finally { err.mockRestore(); }
  });

  it('a message that names the host, user, database, password or an address is masked', () => {
    const text = pgErrorLogText(pgErr('connect ECONNREFUSED 10.20.30.40:5432 (db.internal.example) for user "pg_app_user" on railway_db pw s3cretpw', 'ECONNREFUSED'), FAKE_URL);
    expect(text).toBe('code=ECONNREFUSED severity=- message=connect ECONNREFUSED [addr] ([redacted]) for user "[redacted]" on [redacted] pw [redacted]');
    expect(pgErrorLogText(undefined, FAKE_URL)).toBe('code=- severity=- message=-');
    expect(pgErrorLogText(pgErr('x'.repeat(400)), FAKE_URL).length).toBeLessThan(340);
  });

  it('isTransientPgError: connection / acquire / timeout / shutdown classes only', () => {
    for (const e of [pgErr('timeout exceeded when trying to connect'), pgErr('Connection terminated due to connection timeout'),
      pgErr('Connection terminated unexpectedly'), pgErr('Query read timeout'), pgErr('canceling statement due to statement timeout', '57014'),
      pgErr('terminating connection due to administrator command', '57P01'), pgErr('read ECONNRESET', 'ECONNRESET'), pgErr('deadlock detected', '40P01')]) {
      expect(isTransientPgError(e)).toBe(true);
    }
    for (const e of [pgErr('duplicate key value violates unique constraint', '23505'), pgErr('invalid input syntax', '22P02'),
      pgErr('relation "x" does not exist', '42P01'), new TypeError('Converting circular structure to JSON'), null, undefined]) {
      expect(isTransientPgError(e)).toBe(false);
    }
  });

  it('isQueryTimeout: only a timeout of a query already running on a connection', () => {
    for (const e of [pgErr('Query read timeout'), pgErr('canceling statement due to statement timeout', '57014'),
      pgErr('canceling statement due to user request', '57014')]) {
      expect(isQueryTimeout(e)).toBe(true);
    }
    for (const e of [pgErr('timeout exceeded when trying to connect'), pgErr('Connection terminated due to connection timeout'),
      pgErr('timeout expired'), pgErr('Connection terminated unexpectedly'), pgErr('read ECONNRESET', 'ECONNRESET'),
      pgErr('deadlock detected', '40P01'), null, undefined]) {
      expect(isQueryTimeout(e)).toBe(false);
    }
  });
});
