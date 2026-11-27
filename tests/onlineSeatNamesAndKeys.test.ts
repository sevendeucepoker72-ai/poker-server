/**
 * 2026-11-26 (players/profiles build, ON-8 / ON-9 / ON-10; contract online C8.1, C8.2, C10) -
 * the REAL src/index.ts code, sliced:
 *
 * ON-8  every sign-in answer (oauthLogin, tokenLogin x2, authWithTicket, resumeSession, the
 *       waitlist link) builds its name fields with signInNameFields: needsUsername only on the
 *       OIDC doors, never the login key as `username`.
 * ON-9  the setDisplayName handler: additive codes (not_authenticated, rename_rate_limited +
 *       retryAfterSec), the per-account limit (his first name never limited), the session's
 *       login handle is NOT overwritten, every live session takes the name, the seats are queued.
 *       The seat follow-up (queueAccountSeatRename / applyPendingSeatRenames): an idle table
 *       renames at once; a running hand keeps the dealt name until the pre-deal hook; a seat
 *       another account took is never renamed; the reservation's name follows (restore paths
 *       compare it with the seat's).
 *       Review fixes: a finished hand on a table that cannot deal (alone) renames at once; a
 *       closed table's entry is pruned; tournament seats rename with their entrant record and a
 *       tournament move carries the queued rename; every attempt (a nameless account's too) is
 *       attempt-limited; a DB error answers code server_error.
 * ON-10 getGameStateForPlayer attaches rank + avatar by SEAT INDEX (two 'Player's at one table
 *       got each other's); the handHistory rows carry the account's opaque publicId (null for
 *       a bot), never an account id.
 *
 * Fails on 9b06e47: the sign-in builders sent `username: localUser.username` (m:<id> / a phone)
 * and no needsUsername; setDisplayName overwrote auth.username, had no limit and no codes, and
 * never touched a seat; seats took rank / avatar from a name -> session map.
 */
import { PokerTable, GamePhase, MAX_SEATS } from '../src/game/PokerTable';
import { cardToString } from '../src/game/Card';
import { signInDisplayName } from '../src/auth/displayName';
import { createRenameLimiter, renameWaitText } from '../src/auth/renameLimits';
import { sameMasterId } from '../src/auth/masterStatus';
import { SRC, slice, fnSrc, handlerSrc, load, flush, SEAT_IDENTITY_SRC } from './helpers/indexSource';

const T = 'cash-1';
const cfg = (over: Record<string, unknown> = {}) => ({ tableId: T, tableName: T, smallBlind: 25, bigBlind: 50, ante: 0, minBuyIn: 1000, ...over } as any);
function fakeSocket(id: string) {
  const emitted: Array<[string, any]> = [];
  const handlers: Record<string, (...a: any[]) => any> = {};
  return { id, emitted, handlers, connected: true, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]), join() {}, leave() {} };
}

describe('ON-8 - every sign-in answer uses the ONE name rule', () => {
  it('OIDC doors ask for a name (askForName: true); ticket / resume / waitlist never do', () => {
    const oauth = slice("socket.on('oauthLogin', trackLogin(socket, 'oauthLogin', async", '\n  }));\n');
    expect(oauth).toContain('...signInNameFields(baseUserData.displayName, { askForName: true }),');
    const tl = slice("socket.on('tokenLogin', trackLogin(socket, 'tokenLogin', async", '\n  }));\n');
    expect(tl).toContain('userData: { ...progress.userData, ...signInNameFields(progress.userData.displayName, { askForName: true }) }');
    expect(tl).toContain('...signInNameFields(result.userData.displayName, { askForName: true })');
    const tk = slice("    'authWithTicket',", '\n    })\n  );\n');
    expect(tk).toContain('...signInNameFields(localUser.display_name, { askForName: false }),');
    expect(tk).not.toMatch(/userData = \{\s*id: localUser\.id,\s*username: localUser\.username,/);
    const rs = slice('  let resumeWindowStart = 0;', '\n    })\n  );\n');
    expect(rs).toContain('...signInNameFields(row.display_name, { askForName: false }),');
    expect(rs).not.toContain('          username: row.username,\n          displayName: row.display_name,');
    const wl = handlerSrc('joinWithWaitlistContext', '\n    }\n  );');
    expect(wl).toContain('...signInNameFields(lu.display_name, { askForName: false }),');
    expect(wl).not.toContain('username: lu.username,');
    // The sessions still carry the login handle as `username` (audit actor) - only the ANSWER changed.
    expect(rs).toContain('userId, username: row.username, masterUserId: claims.masterUserId,');
  });
});

describe('ON-9 - the setDisplayName handler (REAL source)', () => {
  const H = handlerSrc('setDisplayName', '\n  });\n');
  function world(opts: { displayName?: string | null; result?: any } = {}) {
    const authSessions = new Map<string, any>([
      ['s1', { userId: 7, username: 'm:aaaa', displayName: opts.displayName === undefined ? 'Ace High' : opts.displayName }],
      ['s2', { userId: 7, username: 'm:aaaa', displayName: 'Ace High' }],
      ['s3', { userId: 8, username: 'm:bbbb', displayName: 'Other' }],
    ]);
    const calls: any[] = [];
    const queued: Array<[number, string]> = [];
    const renameLimiter = createRenameLimiter();
    const { exports: wire } = load(`function wire(socket) {\n${H}\n}`, {
      authSessions, renameLimiter, renameWaitText, signInDisplayName,
      setDisplayName: async (uid: number, name: unknown, o: any) => {
        calls.push([uid, name]);
        if (opts.result) return opts.result;
        const g = o.renameGate.reserve(false);
        return g.ok ? { success: true, firstName: false } : { success: false, code: 'rename_rate_limited', retryAfterSec: g.retryAfterSec, error: 'x' };
      },
      queueAccountSeatRename: (uid: number, name: string) => { queued.push([uid, name]); },
    }, 'wire');
    const sock = fakeSocket('s1');
    wire(sock);
    return { sock, authSessions, calls, queued, renameLimiter };
  }

  it('success: every live session of the account takes the name, the login handle stays, the seats are queued', async () => {
    const w = world();
    await w.sock.handlers.setDisplayName({ name: '  Ace Low ' });
    expect(w.sock.emitted).toEqual([['setDisplayNameResult', { success: true, displayName: 'Ace Low' }]]);
    expect(w.authSessions.get('s1')).toMatchObject({ username: 'm:aaaa', displayName: 'Ace Low' });
    expect(w.authSessions.get('s2')).toMatchObject({ username: 'm:aaaa', displayName: 'Ace Low' });
    expect(w.authSessions.get('s3')).toMatchObject({ displayName: 'Other' });
    expect(w.queued).toEqual([[7, 'Ace Low']]);
  });

  it('a refusal passes error + code through and changes nothing', async () => {
    const w = world({ result: { success: false, error: 'Name already taken', code: 'name_taken' } });
    await w.sock.handlers.setDisplayName({ name: 'Taken' });
    expect(w.sock.emitted).toEqual([['setDisplayNameResult', { success: false, error: 'Name already taken', code: 'name_taken' }]]);
    expect(w.queued).toEqual([]);
    expect(w.authSessions.get('s1').displayName).toBe('Ace High');
  });

  it('not signed in: code not_authenticated (the error text unchanged)', async () => {
    const w = world();
    const other = fakeSocket('nobody');
    const { exports: wire } = load(`function wire(socket) {\n${H}\n}`, { authSessions: new Map() }, 'wire');
    wire(other);
    await other.handlers.setDisplayName({ name: 'Ace' });
    expect(other.emitted).toEqual([['setDisplayNameResult', { success: false, error: 'Not authenticated', code: 'not_authenticated' }]]);
    expect(w.calls).toEqual([]);
  });

  it('the 4th rename in 24 h is refused: rename_rate_limited + retryAfterSec + a sentence with the wait', async () => {
    const w = world();
    for (const n of ['A1 x', 'A2 x', 'A3 x']) await w.sock.handlers.setDisplayName({ name: n });
    await w.sock.handlers.setDisplayName({ name: 'A4 x' });
    const last = w.sock.emitted[w.sock.emitted.length - 1][1];
    expect(last).toMatchObject({ success: false, code: 'rename_rate_limited' });
    expect(last.retryAfterSec).toBeGreaterThan(23 * 3600);
    expect(last.error).toMatch(/^You can change your name again in (23|24) hours\.$/);
    expect(w.queued).toHaveLength(3);
  });

  it('11 attempts in a minute: the 11th is refused before any DB call', async () => {
    const w = world({ result: { success: false, error: 'Name already taken', code: 'name_taken' } });
    for (let i = 0; i < 10; i++) await w.sock.handlers.setDisplayName({ name: `Try ${i}` });
    await w.sock.handlers.setDisplayName({ name: 'Try 10' });
    expect(w.calls).toHaveLength(10);
    expect(w.sock.emitted[10][1]).toMatchObject({ success: false, code: 'rename_rate_limited', retryAfterSec: expect.any(Number) });
    expect(w.sock.emitted[10][1].error).toMatch(/^Too many name changes - try again in 1 minute\.$/);
  });

  it('review fix: a NAMELESS session is attempt-limited too (11 taken names in a minute -> the 11th refused, no DB call); its first pick is still never COUNTED as a rename', async () => {
    for (const nameless of ['m:aaaa', null, 'Player']) {
      const first = world({ displayName: nameless, result: { success: false, error: 'Name already taken', code: 'name_taken' } });
      for (let i = 0; i < 11; i++) await first.sock.handlers.setDisplayName({ name: `Try ${i}` });
      expect(first.calls).toHaveLength(10);
      expect(first.sock.emitted[10][1]).toMatchObject({ success: false, code: 'rename_rate_limited', retryAfterSec: expect.any(Number) });
    }
    // the 3-per-24-h count: the gate passed to setDisplayName lets a FIRST name through without a slot
    const w = world();
    const gates: any[] = [];
    const { exports: wire } = load(`function wire(socket) {\n${H}\n}`, {
      authSessions: w.authSessions, renameLimiter: w.renameLimiter, renameWaitText, signInDisplayName,
      setDisplayName: async (_u: number, _n: unknown, o: any) => { gates.push(o.renameGate); return { success: true, firstName: true }; },
      queueAccountSeatRename: () => undefined,
    }, 'wire');
    const sock = fakeSocket('s1');
    (wire as any)(sock);
    for (let i = 0; i < 5; i++) await sock.handlers.setDisplayName({ name: `First ${i}` });
    expect(gates.every((g) => g.reserve(true).ok === true)).toBe(true);
    expect(w.renameLimiter.stats().renamesHeld).toBe(0);
  });

  it('review fix: a DB error is ANSWERED (code server_error), never left to spin the Save button; nothing changes', async () => {
    const w = world();
    const { exports: wire } = load(`function wire(socket) {\n${H}\n}`, {
      authSessions: w.authSessions, renameLimiter: w.renameLimiter, renameWaitText, signInDisplayName,
      setDisplayName: async () => { throw new Error('connection terminated'); },
      queueAccountSeatRename: (uid: number, name: string) => { w.queued.push([uid, name]); },
      console: { log() {}, warn() {}, error() {} },
    }, 'wire');
    const sock = fakeSocket('s1');
    (wire as any)(sock);
    await sock.handlers.setDisplayName({ name: 'Ace Low' });
    expect(sock.emitted).toEqual([['setDisplayNameResult', { success: false, error: 'Could not save your name - try again.', code: 'server_error' }]]);
    expect(w.queued).toEqual([]);
    expect(w.authSessions.get('s1').displayName).toBe('Ace High');
  });
});

describe('ON-9 - the seats follow a rename at the hand boundary (REAL source)', () => {
  const BLOCK = [slice('// ===== Seat names follow a rename', '// ===== end seat names follow a rename =====\n'), SEAT_IDENTITY_SRC].join('\n');
  function world(opts: { tournament?: { players: any[] }; reservedSeats?: Map<number, any> } = {}) {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Ace High', 5000, 'user_7', false);
    table.sitDown(1, 'Ace High', 5000, 'user_8', false);   // another account, same public name
    table.sitDown(2, 'Bot', 5000, 'ai-2', true);
    const playerSessions = new Map<string, any>([
      ['s1', { socketId: 's1', tableId: T, seatIndex: 0, playerName: 'Ace High', playerId: 'user_7' }],
      ['s8', { socketId: 's8', tableId: T, seatIndex: 1, playerName: 'Ace High', playerId: 'user_8' }],
    ]);
    const authSessions = new Map<string, any>([['s1', { userId: 7, masterUserId: 'aaaaaaaa-1111-4111-8111-111111111111' }], ['s8', { userId: 8 }]]);
    const broadcasts: string[] = [];
    const tables = new Map<string, PokerTable>([[T, table]]);
    const reservedSeats = opts.reservedSeats || new Map<number, any>();
    const { exports } = load(BLOCK, {
      playerSessions, authSessions, multiTableSessions: new Map(), reservedSeats,
      socketIdsOfUser: (uid: number) => [...authSessions].filter(([, a]) => a.userId === uid).map(([sid]) => sid),
      tableManager: { getTable: (id: string) => tables.get(id) }, GamePhase,
      tournamentIdOfTable: (id: string) => (opts.tournament && id.startsWith('cash-') ? 'tourn-1' : undefined),
      tournamentManager: { getTournament: (id: string) => (opts.tournament && id === 'tourn-1' ? opts.tournament : undefined) },
      sameMasterId,
      broadcastGameState: (t: string) => { broadcasts.push(t); },
    }, '{ queueAccountSeatRename, applyPendingSeatRenames, carryPendingSeatRename, seatRenameAppliesNow, pendingSeatRenames, seatRenameStats }');
    return { table, tables, playerSessions, authSessions, reservedSeats, broadcasts, ...exports } as any;
  }
  /** Fold the hand out (real engine): the first to act folds until one player is left -> HandComplete. */
  function playHandToComplete(table: PokerTable): void {
    expect(table.startNewHand()).toBe(true);
    for (let i = 0; i < 10 && table.currentPhase !== GamePhase.HandComplete; i++) table.playerFold(table.activeSeatIndex);
    expect(table.currentPhase).toBe(GamePhase.HandComplete);
  }

  it('no hand running: the seat and its session take the name at once (one broadcast); the same-named seat of another account does not', () => {
    const w = world();
    expect(w.table.currentPhase).toBe(GamePhase.WaitingForPlayers);
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(w.table.seats[1].playerName).toBe('Ace High');
    expect(w.broadcasts).toEqual([T]);
    expect(w.seatRenameStats).toMatchObject({ queued: 1, applied: 1, appliedAtOnce: 1 });
  });

  it('a hand running: the dealt name stays for that hand; the pre-deal hook of the NEXT hand renames the seat', () => {
    const w = world();
    expect(w.table.startNewHand()).toBe(true);
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace High');
    expect([...w.pendingSeatRenames.get(T)]).toEqual([[7, 'Ace Low']]);
    expect(w.broadcasts).toEqual([]);
    expect(w.applyPendingSeatRenames(w.table, T)).toBe(1);   // what 'beforeHandStart' runs
    expect(w.table.seats[0].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(w.pendingSeatRenames.has(T)).toBe(false);
  });

  it('a seat move executed at the same boundary: the account\'s NEW seat takes the name (renames are keyed by account)', () => {
    const w = world();
    w.table.startNewHand();
    w.queueAccountSeatRename(7, 'Ace Low');
    // the queued moveSeat runs first at the boundary: seat 0 -> seat 4 (same playerId)
    w.table.seats[4].state = 'occupied'; w.table.seats[4].playerId = 'user_7'; w.table.seats[4].playerName = 'Ace High'; w.table.seats[4].isAI = false;
    w.table.seats[0].state = 'empty'; w.table.seats[0].playerId = ''; w.table.seats[0].playerName = '';
    w.playerSessions.get('s1').seatIndex = 4;
    expect(w.applyPendingSeatRenames(w.table, T)).toBe(1);
    expect(w.table.seats[4].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(w.table.seats[1].playerName).toBe('Ace High');
  });

  it('the seat changed hands before the boundary (another account sits there now): never renamed', () => {
    const w = world();
    w.table.startNewHand();
    w.queueAccountSeatRename(7, 'Ace Low');
    w.playerSessions.delete('s1');
    w.authSessions.delete('s1');
    w.table.seats[0].playerId = 'user_9';
    w.table.seats[0].playerName = 'Someone';
    expect(w.applyPendingSeatRenames(w.table, T)).toBe(0);
    expect(w.table.seats[0].playerName).toBe('Someone');
    expect(w.seatRenameStats.dropped).toBe(1);
  });

  it("an absent player's reserved seat: the seat AND the reservation's name follow (the restore compares them)", () => {
    const reservedSeats = new Map<number, any>([[7, { userId: 7, tableId: T, seatIndex: 0, playerName: 'Ace High', playerId: 'user_7' }]]);
    const w = world({ reservedSeats });
    w.playerSessions.delete('s1');
    w.authSessions.delete('s1');
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace Low');
    expect(reservedSeats.get(7).playerName).toBe('Ace Low');
    expect(w.table.seats[0].playerName).toBe(reservedSeats.get(7).playerName);
  });

  it('review fix: a FINISHED hand on a table that cannot deal (he is alone now) renames at once - real hand played to HandComplete', () => {
    const w = world();
    playHandToComplete(w.table);
    w.table.standUp(1);
    w.table.standUp(2);
    expect(w.seatRenameAppliesNow(w.table)).toBe(true);
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(w.pendingSeatRenames.has(T)).toBe(false);
    expect(w.broadcasts).toEqual([T]);
    expect(w.seatRenameStats).toMatchObject({ appliedAtOnce: 1 });
  });

  it('review fix: a finished hand with the next deal coming (2+ can play) waits for the pre-deal hook; one able + one sitting-out counts as alone', () => {
    const w = world();
    playHandToComplete(w.table);
    expect(w.seatRenameAppliesNow(w.table)).toBe(false);   // 3 seats able: autoStartNextHand deals in seconds
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace High');
    expect(w.broadcasts).toEqual([]);
    w.table.standUp(2);
    w.table.seats[1].chipCount = 0;                        // busted: cannot play
    expect(w.seatRenameAppliesNow(w.table)).toBe(true);
    // a mid-hand table never applies now
    const busy = world();
    busy.table.startNewHand();
    expect(busy.seatRenameAppliesNow(busy.table)).toBe(false);
  });

  it('review fix: entries of tables removed before their next deal are pruned (no leak)', () => {
    const w = world();
    w.table.startNewHand();
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.pendingSeatRenames.has(T)).toBe(true);
    w.tables.delete(T);                                       // the table closed (any teardown path ends its sessions)
    w.playerSessions.clear();
    w.queueAccountSeatRename(42, 'Bee');                      // the next rename anywhere sweeps
    expect(w.pendingSeatRenames.has(T)).toBe(false);
    expect(w.seatRenameStats.staleTablesPruned).toBe(1);
  });

  it('review fix (C8.2 "each seat"): a TOURNAMENT seat renames with its entrant record (standings, results and moves read it); never another account\'s entry', () => {
    const tournament = { players: [
      { playerId: 'user_7', playerName: 'Ace High', userId: 7, eliminated: false },
      { playerId: 'user_8', playerName: 'Ace High', userId: 8, eliminated: false },
    ] };
    const w = world({ tournament });
    w.table.startNewHand();
    w.queueAccountSeatRename(7, 'Ace Low');
    expect(w.table.seats[0].playerName).toBe('Ace High');        // the hand being played keeps it
    expect(w.applyPendingSeatRenames(w.table, T)).toBe(1);          // the pre-deal hook
    expect(w.table.seats[0].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(tournament.players[0].playerName).toBe('Ace Low');
    expect(tournament.players[1].playerName).toBe('Ace High');
    expect(w.seatRenameStats).toMatchObject({ tournamentEntrants: 1, applied: 1 });

    // a seat whose entry is provably another account's (local id) is left alone - seat AND entry
    const other = { players: [{ playerId: 'user_7', playerName: 'Ace High', userId: 99, eliminated: false }] };
    const w2 = world({ tournament: other });
    w2.queueAccountSeatRename(7, 'Ace Low');
    expect(w2.table.seats[0].playerName).toBe('Ace High');
    expect(other.players[0].playerName).toBe('Ace High');
    expect(w2.seatRenameStats.otherAccountEntrant).toBe(1);

    // a qualifier entrant (no local id): matched by master id, any spelling
    const q = { players: [{ playerId: 'user_7', playerName: 'Ace High', masterUserId: 'AAAAAAAA111141118111111111111111', eliminated: false }] };
    const w3 = world({ tournament: q });
    w3.queueAccountSeatRename(7, 'Ace Low');
    expect(w3.table.seats[0].playerName).toBe('Ace Low');
    expect(q.players[0].playerName).toBe('Ace Low');
    const q2 = { players: [{ playerId: 'user_7', playerName: 'Ace High', masterUserId: 'bbbbbbbb-1111-4111-8111-111111111111', eliminated: false }] };
    const w4 = world({ tournament: q2 });
    w4.queueAccountSeatRename(7, 'Ace Low');
    expect(w4.table.seats[0].playerName).toBe('Ace High');
    expect(q2.players[0].playerName).toBe('Ace High');
  });

  it('review fix: a tournament MOVE carries the queued rename to the target table (a broken source never deals again)', () => {
    const tournament = { players: [{ playerId: 'user_7', playerName: 'Ace High', userId: 7, eliminated: false }] };
    const w = world({ tournament });
    w.table.startNewHand();
    w.queueAccountSeatRename(7, 'Ace Low');
    w.queueAccountSeatRename(8, 'Bee');
    const T2 = 'cash-2';
    const dst = new PokerTable(cfg({ tableId: T2, tableName: T2 }));
    w.tables.set(T2, dst);
    dst.sitDown(3, 'Ace High', 5000, 'user_7', false);              // the rebalance sat him with the ENTRANT's (old) name
    dst.sitDown(4, 'Other', 5000, 'user_5', false);
    dst.sitDown(5, 'Other2', 5000, 'user_6', false);
    w.carryPendingSeatRename(T, 0, T2);                               // moveTournamentSeatPointers runs it first
    w.playerSessions.get('s1').tableId = T2;                          // ...then moves the pointers
    w.playerSessions.get('s1').seatIndex = 3;
    expect([...w.pendingSeatRenames.get(T)]).toEqual([[8, 'Bee']]);   // only the moved account's entry left
    expect([...w.pendingSeatRenames.get(T2)]).toEqual([[7, 'Ace Low']]);
    expect(w.seatRenameStats.carriedOnMove).toBe(1);
    expect(dst.seats[3].playerName).toBe('Ace High');                 // seat / session / reservation / entrant still agree
    expect(w.applyPendingSeatRenames(dst, T2)).toBe(1);               // the target's pre-deal hook
    expect(dst.seats[3].playerName).toBe('Ace Low');
    expect(w.playerSessions.get('s1').playerName).toBe('Ace Low');
    expect(tournament.players[0].playerName).toBe('Ace Low');
    // nothing queued for the seat being moved: no-op
    w.carryPendingSeatRename(T, 2, T2);
    expect(w.seatRenameStats.carriedOnMove).toBe(1);
  });

  it('wiring: the pre-deal hook applies renames (never throws into the deal); the website follow renames seats too; tournament moves carry them', () => {
    const hook = slice("  table.on('beforeHandStart', () => {", '\n  });\n');
    expect(hook).toContain('try { applyPendingSeatRenames(table, tableId); } catch (_) { seatRenameStats.errors++; }');
    const mover = fnSrc('function moveTournamentSeatPointers(');
    const carry = 'try { carryPendingSeatRename(fromTableId, fromSeat, toTableId); } catch (_) { seatRenameStats.errors++; }';
    expect(mover).toContain(carry);
    expect(mover.indexOf(carry)).toBeLessThan(mover.indexOf('for (const [sid, s] of playerSessions)'));   // before the pointers move
    const follow = slice('const onlineNameSync = createNameSync({', '\n});\n');
    expect(follow).toContain('try { queueAccountSeatRename(userId, displayName); } catch (_) { /* best-effort */ }');
    expect(SRC).toContain("renames: healthSection('identityGuard.renames'");
  });
});

describe('ON-10 - rank and avatar by SEAT, public ids on hand records (REAL source)', () => {
  const STATE = [fnSrc('function getVariantInfo('), fnSrc('function getGameStateForPlayer('), SEAT_IDENTITY_SRC].join('\n');
  function stateOf(table: PokerTable, playerSessions: Map<string, any>, multiTableSessions = new Map<string, any>()) {
    const ranks: Record<string, string> = { user_7: 'Gold', user_8: 'Bronze' };
    const { exports } = load(STATE, {
      MAX_SEATS, GamePhase, cardToString, playerSessions, multiTableSessions,
      turnStartedAtMap: new Map(), TURN_TIMEOUT_MS: 30000, bombPotActive: new Map(), dealersChoiceState: new Map(),
      DEALERS_CHOICE_VARIANTS: [], insuranceQuoteForSeat: () => null, tournamentIdOfTable: () => undefined, rebuyAllowedAt: () => true,
      isTournamentTable: () => false, spinGoMultipliers: new Map(), careerTables: new Map(), allInOrFoldTables: new Set(), quickTables: new Set(),
      challengeTables: new Map(), clubTableIds: new Set(), privateTableIds: new Set(), PokerTable,
      seatAccountsOfTable: () => new Map(),
      progressionManager: { getProgress: (pid: string) => (ranks[pid] ? { rank: ranks[pid] } : null), seatCosmetics: () => null, userRecord: () => null },
    }, 'getGameStateForPlayer');
    return (exports as any)(table, 0, false) as any;
  }

  it('two players with the SAME public name each keep their own rank and look', () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Player', 5000, 'user_7', false);
    table.sitDown(1, 'Player', 5000, 'user_8', false);
    const sessions = new Map<string, any>([
      ['s7', { socketId: 's7', tableId: T, seatIndex: 0, playerName: 'Player', playerId: 'user_7', avatar: { seatColor: '#111111' } }],
      ['s8', { socketId: 's8', tableId: T, seatIndex: 1, playerName: 'Player', playerId: 'user_8', avatar: { seatColor: '#222222' } }],
    ]);
    const st = stateOf(table, sessions);
    expect(st.seats[0]).toMatchObject({ playerName: 'Player', rank: 'Gold', avatar: { seatColor: '#111111' } });
    expect(st.seats[1]).toMatchObject({ playerName: 'Player', rank: 'Bronze', avatar: { seatColor: '#222222' } });
  });

  it("an extra-table (Multi-Table View) seat gets its own rank + look; a session that no longer holds the seat gives nothing", () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Ace', 5000, 'user_7', false);
    table.sitDown(1, 'Bob', 5000, 'user_9', false);   // Bob's seat; the stale session below points at it
    const multi = new Map<string, any>([['x7', [{ socketId: 'x7', tableId: T, seatIndex: 0, playerName: 'Ace', playerId: 'user_7', avatar: { seatColor: '#333333' } }]]]);
    const stale = new Map<string, any>([['s8', { socketId: 's8', tableId: T, seatIndex: 1, playerName: 'Ben', playerId: 'user_8', avatar: { seatColor: '#444444' } }]]);
    const st = stateOf(table, stale, multi);
    expect(st.seats[0]).toMatchObject({ rank: 'Gold', avatar: { seatColor: '#333333' } });
    expect(st.seats[1].rank).toBeUndefined();
    expect(st.seats[1].avatar).toBeUndefined();
  });

  it('the source no longer keys a seat by its name', () => {
    const g = fnSrc('function getGameStateForPlayer(');
    expect(g).not.toContain('nameToPlayerId');
    expect(g).not.toContain('nameToAvatar');
    expect(g).toContain('seatSessionByIndex.get(seat.seatIndex)');
  });

  it('handHistoryPublicIds: the account behind each row (session / extra seat / reservation, else dealt-in account); null for a bot or no account', () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Player', 5000, 'user_7', false);
    table.sitDown(1, 'Player', 5000, 'user_8', false);
    table.sitDown(2, 'Bot', 5000, 'ai-2', true);
    table.sitDown(3, 'Guest', 5000, 'g-3', false);
    const { exports } = load(fnSrc('function handHistoryPublicIds('), {
      seatAccountsOfTable: () => new Map([[0, 7]]),
      dealtInSeatAccount: (_t: string, seat: any) => (seat.seatIndex === 1 ? 8 : null),
      progressionManager: { userRecord: (uid: number) => ({ 7: { publicId: 'p000000000000007' }, 8: { publicId: 'p000000000000008' } } as any)[uid] },
    }, 'handHistoryPublicIds');
    const ids = (exports as any)(table, T, [{ seatIndex: 0 }, { seatIndex: 1 }, { seatIndex: 2 }, { seatIndex: 3 }]) as Map<number, string | null>;
    expect([...ids]).toEqual([[0, 'p000000000000007'], [1, 'p000000000000008'], [2, null], [3, null]]);
  });

  it('wiring: every handHistory row carries publicId (emitted, saved and F11 copies share serializedHistory)', () => {
    const l = slice("  table.on('handHistory', (history: HandHistoryRecord) => {", '\n  });\n');
    expect(l).toContain('const historyPublicIds = handHistoryPublicIds(table, tableId, history.players);');
    expect(l).toContain('publicId: historyPublicIds?.get(p.seatIndex) ?? null,');
    expect(l.indexOf('const historyPublicIds')).toBeLessThan(l.indexOf('const serializedHistory'));
  });
});

afterAll(async () => { await flush(); });
