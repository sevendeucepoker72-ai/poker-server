/**
 * Platform sweep 2 (2026-12-22, group ps) — the deep-link sign-ins.
 *
 *  ps-index-1-gap-1  authWithTicket / joinWithWaitlistContext are rate-limited per socket
 *                    (6 a minute) and per client IP (20 a minute) BEFORE the ticket is
 *                    burned and before the master verify (a junk flood used up the master's
 *                    one shared verify bucket and locked every player's link out). The
 *                    replay guard's memory is pruned from the front and capped.
 *  ps-index-2-gap-1  the waitlist link honors maintenance mode: no session for a
 *                    non-admin, and no seat / buy-in for anyone (as joinTable).
 *
 * The REAL index.ts source (sliced + transpiled) and the REAL ticketReplay module.
 * Ids, names and tokens are invented.
 */
import { slice, fnSrc, handlerSrc, load, flush } from './helpers/indexSource';
import { createWindowRateLimiter } from '../src/auth/rateLimit';
import { createTicketReplayGuard, ticketReplayStats, TICKET_HASH_TTL_MS, TICKET_MEMORY_MAX } from '../src/auth/ticketReplay';
import { createFakePokerDb } from './helpers/fakePokerDb';

const LOCAL_ID = 4101;
const MASTER_ID = 'm-jamie';

function world(opts: { row?: Record<string, unknown> } = {}) {
  const ticketsBurned: string[] = [];
  const verifies: string[] = [];
  const deducts: number[] = [];
  const detached: string[] = [];
  const left: string[] = [];
  const authSessions = new Map<string, any>();
  const playerSessions = new Map<string, any>();
  const row = { id: LOCAL_ID, username: 'm:jamie', display_name: 'Jamie T.', is_admin: false, banned: false, ...(opts.row || {}) };
  const scope: Record<string, unknown> = {
    authSessions, playerSessions,
    createWindowRateLimiter,
    realClientIp: (s: any) => s.ip,
    trackLogin: (_s: unknown, _via: string, fn: any) => fn,
    awaitIdentityGate: async () => {},
    normalizeRequestId: (x: unknown) => (typeof x === 'string' ? x : undefined),
    failLogin: (s: any, f: any) => s.emit('loginResult', { success: false, code: f.code, message: f.message, requestId: f.requestId }),
    markTicketUsed: async (t: string) => { ticketsBurned.push(t); return true; },
    fetch: async (url: string) => {
      if (url.endsWith('/online-link-token/verify')) {
        verifies.push(url);
        return { ok: true, json: async () => ({ valid: true, payload: { userId: MASTER_ID } }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
    reportAuthEvent() {},
    assertPlayable: async () => null,
    loginTracker: { begin: () => () => {} },
    findLocalUserByMasterId: async () => row,
    getPool: () => ({}),
    releaseSocketForAccountSwitch() {},
    loginSocketGone: (s: any) => !s.connected,
    LOCAL_BAN_MESSAGE: 'BANNED',
    waitlistAccountMismatches: { refused: 0 },
    WAITLIST_ACCOUNT_MISMATCH_MESSAGE: 'MISMATCH',
    detachSocketFromOtherTables: (s: any) => { detached.push(s.id); throw new Error('stop here'); },
    handlePlayerLeave: (s: any) => { left.push(s.id); },
    deductChips: async (_uid: number, amt: number) => { deducts.push(amt); return true; },
    console: { log() {}, warn() {}, error() {} },
  };
  const code = [
    'let maintenanceMode = false;',
    'function setMaintenance(v) { maintenanceMode = v; }',
    fnSrc('function maintenanceBlocksLogin('),
    fnSrc('function maintenanceBlocksNewSeat('),
    slice('const ticketSignInSocketLimiter = ', '\n  return true;\n}\n'),
    `function wire(socket) {\n${handlerSrc('authWithTicket', '\n    })\n  );\n')}\n${handlerSrc('joinWithWaitlistContext', '\n    }\n  );')}\n}`,
  ].join('\n');
  const { exports: m, stubbed } = load(code, scope, '{ wire, setMaintenance, ticketSignInStats }');
  const mk = (id: string, ip = '203.0.113.7') => {
    const h: Record<string, (d: any) => Promise<void>> = {};
    const frames: Array<[string, any]> = [];
    const s: any = { id, ip, connected: true, on: (ev: string, fn: any) => { h[ev] = fn; }, emit: (ev: string, p: any) => frames.push([ev, p]), join() {}, leave() {} };
    m.wire(s);
    return { h, frames, s, codes: () => frames.filter(([ev]) => ev === 'loginResult').map(([, p]) => p.code) };
  };
  return { m, stubbed, mk, ticketsBurned, verifies, deducts, detached, left, authSessions, playerSessions };
}

describe('ps-index-1-gap-1 — deep-link sign-ins are rate-limited before the ticket burn', () => {
  it('authWithTicket: the 7th attempt in a minute on one socket is refused rate_limited — no burn, no master verify', async () => {
    const w = world();
    const a = w.mk('S1');
    for (let i = 0; i < 7; i++) await a.h.authWithTicket({ token: `junk-${i}`, requestId: `r${i}` });
    await flush();
    expect(w.ticketsBurned).toHaveLength(6);
    expect(w.verifies).toHaveLength(6);
    const last = a.frames.filter(([ev]) => ev === 'loginResult').pop()![1];
    expect(last).toMatchObject({ code: 'rate_limited', message: 'Too many sign-in attempts — please wait a moment.', requestId: 'r6' });
    expect(w.ticketsBurned).not.toContain('junk-6');   // a limited attempt keeps its ticket
    expect(w.m.ticketSignInStats.rateLimited).toBe(1);
  });

  it('joinWithWaitlistContext: the same per-socket limit, answered on both frames', async () => {
    const w = world();
    const a = w.mk('S1');
    // The control path signs in and stops at the scrub (the fake throws there): a real attempt each time.
    for (let i = 0; i < 7; i++) await a.h.joinWithWaitlistContext({ token: `wl-${i}`, requestId: `w${i}`, context: {} });
    await flush();
    expect(w.ticketsBurned).toHaveLength(6);
    expect(w.verifies).toHaveLength(6);
    expect(a.codes().pop()).toBe('rate_limited');
    expect(a.frames.filter(([ev, p]) => ev === 'error' && p.code === 'rate_limited')).toHaveLength(1);
  });

  it('per client IP: 20 a minute across sockets (the sockets\' own limits not reached); another IP is not affected', async () => {
    const w = world();
    const socks = [w.mk('S1'), w.mk('S2'), w.mk('S3'), w.mk('S4')];
    let n = 0;
    for (const s of socks) for (let i = 0; i < 5; i++) await s.h.authWithTicket({ token: `t-${n++}` });
    expect(w.ticketsBurned).toHaveLength(20);
    const fifth = w.mk('S5');
    await fifth.h.authWithTicket({ token: 't-20' });
    expect(fifth.codes()).toEqual(['rate_limited']);
    const elsewhere = w.mk('S6', '198.51.100.9');
    await elsewhere.h.authWithTicket({ token: 't-21' });
    expect(elsewhere.codes()).not.toContain('rate_limited');
    expect(w.ticketsBurned).toHaveLength(21);
    expect([...w.stubbed]).toEqual([]);
  });

  it('a missing token is still answered ticket_missing first (no attempt counted)', async () => {
    const w = world();
    const a = w.mk('S1');
    for (let i = 0; i < 8; i++) await a.h.authWithTicket({});
    expect(a.codes()).toEqual(Array(8).fill('ticket_missing'));
    await a.h.authWithTicket({ token: 'real' });
    expect(a.codes().pop()).not.toBe('rate_limited');
  });
});

describe('ps-index-1-gap-1 — the replay guard memory is bounded', () => {
  it('a junk flood never grows the memory past the cap (oldest out, counted)', async () => {
    const g = createTicketReplayGuard(() => null, { warn() {} });
    const before = ticketReplayStats.memoryEvicted;
    for (let i = 0; i < TICKET_MEMORY_MAX + 25; i++) await g.claim(`junk-${i}`);
    expect(g.memorySize()).toBe(TICKET_MEMORY_MAX);
    expect(ticketReplayStats.memoryEvicted - before).toBe(25);
  });

  it('an evicted (still live) ticket is still refused by the durable ledger', async () => {
    const db = createFakePokerDb();
    const g = createTicketReplayGuard(() => db.pool as any, { warn() {}, maxMemory: 2 });
    expect(await g.claim('T1')).toBe(true);
    expect(await g.claim('T2')).toBe(true);
    expect(await g.claim('T3')).toBe(true);          // T1 leaves the memory
    expect(g.memorySize()).toBe(2);
    expect(await g.claim('T1')).toBe(false);          // the ledger answers
    expect(await g.claim('T3')).toBe(false);          // still in memory
  });

  it('expired entries leave from the front; live ones stay', async () => {
    let now = Date.parse('2026-12-22T18:00:00Z');
    const g = createTicketReplayGuard(() => null, { now: () => now, warn() {} });
    await g.claim('A');
    now += 60 * 60_000;
    await g.claim('B');
    now += TICKET_HASH_TTL_MS - 60 * 60_000 + 1;      // A expired, B not
    await g.claim('C');
    expect(g.memorySize()).toBe(2);
    expect(await g.claim('B')).toBe(false);
    expect(await g.claim('A')).toBe(true);            // expired: a fresh claim (no ledger here)
  });
});

describe('ps-index-2-gap-1 — the waitlist link honors maintenance mode', () => {
  it('a non-admin: refused maintenance (echoed requestId, both frames + maintenanceMode); no session, no seat, no buy-in', async () => {
    const w = world();
    w.m.setMaintenance(true);
    const a = w.mk('S1');
    await a.h.joinWithWaitlistContext({ token: 'wl-1', requestId: 'req-9', context: {} });
    await flush();
    const login = a.frames.find(([ev]) => ev === 'loginResult')![1];
    expect(login).toMatchObject({ code: 'maintenance', message: 'The server is under maintenance. Please try again shortly.', requestId: 'req-9' });
    expect(a.frames.some(([ev, p]) => ev === 'error' && p.code === 'maintenance')).toBe(true);
    expect(a.frames.some(([ev, p]) => ev === 'maintenanceMode' && p.enabled === true)).toBe(true);
    expect(w.authSessions.has('S1')).toBe(false);
    expect([w.detached, w.left, w.deducts]).toEqual([[], [], []]);
  });

  it('a socket already signed in (the bootstrap is skipped): refused before the scrub; his current seat is kept', async () => {
    const w = world();
    w.m.setMaintenance(true);
    const a = w.mk('S1');
    w.authSessions.set('S1', { userId: LOCAL_ID, username: 'm:jamie', masterUserId: MASTER_ID });
    w.playerSessions.set('S1', { tableId: 'cash1', seatIndex: 2 });
    await a.h.joinWithWaitlistContext({ token: 'wl-2', requestId: 'req-2', context: {} });
    expect(a.codes()).toEqual(['maintenance']);
    expect([w.detached, w.left, w.deducts]).toEqual([[], [], []]);
    expect(w.playerSessions.get('S1')).toEqual({ tableId: 'cash1', seatIndex: 2 });
  });

  it('an admin signs in (as authWithTicket) but gets no new seat while maintenance is on (as joinTable)', async () => {
    const w = world({ row: { is_admin: true } });
    w.m.setMaintenance(true);
    const a = w.mk('S1');
    await a.h.joinWithWaitlistContext({ token: 'wl-3', requestId: 'req-3', context: {} });
    expect(w.authSessions.get('S1')).toMatchObject({ userId: LOCAL_ID, masterUserId: MASTER_ID });
    expect(a.codes()).toEqual(['maintenance']);
    expect([w.detached, w.deducts]).toEqual([[], []]);
  });

  it('CONTROL — maintenance off: the link signs in and goes on to the seat step', async () => {
    const w = world();
    const a = w.mk('S1');
    await a.h.joinWithWaitlistContext({ token: 'wl-4', requestId: 'req-4', context: {} });
    expect(w.authSessions.has('S1')).toBe(true);
    expect(w.detached).toEqual(['S1']);
    expect(a.codes()).not.toContain('maintenance');
  });
});
