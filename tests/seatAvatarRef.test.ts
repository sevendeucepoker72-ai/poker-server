/**
 * 2026-11-26 (players/profiles build, PIC-4; contract avatars C7) - every `gameState` seat carries
 * `avatarRef`: the MASTER account id of the account seatAccountsOfTable picked for that seat (the
 * one whose cosmetics + publicId it shows), lower-case hyphenated, else null. poker-3d looks the
 * website photo up by it only. Leaderboard rows carry it too. The REAL src/index.ts code, sliced.
 *
 * Fails on aac7427: no seat or leaderboard row had `avatarRef`.
 */
import { PokerTable, GamePhase, MAX_SEATS } from '../src/game/PokerTable';
import { cardToString } from '../src/game/Card';
import { avatarRefOf, firstAvatarRef } from '../src/social/avatarRef';
import { masterIdsFor } from '../src/economy/economyDb';
import { SRC, fnSrc, handlerSrc, load, SEAT_IDENTITY_SRC } from './helpers/indexSource';

const T = 'cash-a';
const M1 = '11111111-2222-4333-8444-555555555555';
const M2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const M3 = '99999999-8888-4777-8666-555555555555';
const cfg = () => ({ tableId: T, tableName: T, smallBlind: 25, bigBlind: 50, ante: 0, minBuyIn: 1000 } as any);

describe('avatarRefOf / firstAvatarRef (pure)', () => {
  it('a uuid in any spelling becomes the canonical lower-case hyphenated id; anything else is null', () => {
    expect(avatarRefOf(M1)).toBe(M1);
    expect(avatarRefOf(M1.toUpperCase())).toBe(M1);
    expect(avatarRefOf(M1.replace(/-/g, ''))).toBe(M1);
    expect(avatarRefOf(`  ${M1}  `)).toBe(M1);
    for (const bad of ['', 'Player', '42', 'm:' + M1, `${M1}x`, null, undefined, 42, {}]) expect(avatarRefOf(bad)).toBeNull();
  });
  it('the first VALID candidate wins (a junk stamp never hides a later valid id of the same account)', () => {
    expect(firstAvatarRef([undefined, null, 'junk', M2, M1])).toBe(M2);
    expect(firstAvatarRef([])).toBeNull();
    expect(firstAvatarRef([null, 'x'])).toBeNull();
  });
});

describe('gameState seats carry avatarRef (REAL getGameStateForPlayer + seatAccountsOfTable + seatAvatarRefsOfTable)', () => {
  const STATE = [
    fnSrc('function getVariantInfo('), fnSrc('function getGameStateForPlayer('), SEAT_IDENTITY_SRC,
    fnSrc('function seatAccountsOfTable('), fnSrc('function seatAvatarRefsOfTable('),
  ].join('\n');

  function world(opts: {
    authSessions?: Map<string, any>; playerSessions?: Map<string, any>; multiTableSessions?: Map<string, any>;
    reservedSeats?: Map<number, any>; absent?: Map<number, any>; tournamentId?: string; entrants?: any[];
  } = {}) {
    const { exports, stubbed } = load(STATE, {
      MAX_SEATS, GamePhase, cardToString, PokerTable, firstAvatarRef,
      authSessions: opts.authSessions || new Map(), playerSessions: opts.playerSessions || new Map(),
      multiTableSessions: opts.multiTableSessions || new Map(), reservedSeats: opts.reservedSeats || new Map(),
      absentSeatMasterIds: opts.absent || new Map(),
      tournamentIdOfTable: () => opts.tournamentId,
      tournamentManager: { getTournament: (id: string) => (id === opts.tournamentId ? { players: opts.entrants || [] } : undefined) },
      turnStartedAtMap: new Map(), TURN_TIMEOUT_MS: 30000, bombPotActive: new Map(), dealersChoiceState: new Map(),
      DEALERS_CHOICE_VARIANTS: [], insuranceQuoteForSeat: () => null, rebuyAllowedAt: () => true,
      isTournamentTable: () => !!opts.tournamentId, spinGoMultipliers: new Map(), careerTables: new Map(), allInOrFoldTables: new Set(),
      quickTables: new Set(), challengeTables: new Map(), clubTableIds: new Set(), privateTableIds: new Set(),
      sitOutTracker: new Map(),
      progressionManager: { getProgress: () => null, seatCosmetics: () => null, equippedTheme: () => null, userRecord:(uid: number) => ({ publicId: `p${String(uid).padStart(15, '0')}` }) },
    }, '{ getGameStateForPlayer, seatAvatarRefsOfTable }');
    return { m: exports as any, stubbed };
  }

  it('an occupied human seat carries its account master id; AI / empty seats null; two humans with the SAME name get their own ids', () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Player', 5000, 'user_7', false);
    table.sitDown(1, 'Player', 5000, 'user_8', false);
    table.sitDown(2, 'Bot', 5000, 'ai-2', true);
    const w = world({
      authSessions: new Map([['s7', { userId: 7, masterUserId: M1.toUpperCase() }], ['s8', { userId: 8, masterUserId: null, statsMasterUserId: M2.replace(/-/g, '') }]]),
      playerSessions: new Map([
        ['s7', { socketId: 's7', tableId: T, seatIndex: 0, playerName: 'Player', playerId: 'user_7' }],
        ['s8', { socketId: 's8', tableId: T, seatIndex: 1, playerName: 'Player', playerId: 'user_8' }],
      ]),
    });
    const st = w.m.getGameStateForPlayer(table, 0, false);
    expect(st.seats[0]).toMatchObject({ playerName: 'Player', avatarRef: M1, publicId: 'p000000000000007' });
    expect(st.seats[1]).toMatchObject({ playerName: 'Player', avatarRef: M2, publicId: 'p000000000000008' });   // statsMasterUserId fallback (display key)
    expect(st.seats[2].avatarRef).toBeNull();
    for (let i = 3; i < MAX_SEATS; i++) {
      expect(st.seats[i]).toHaveProperty('avatarRef');   // ALWAYS present, so a delta clears it
      expect(st.seats[i].avatarRef).toBeNull();
    }
    expect(w.stubbed.has('firstAvatarRef')).toBe(false);
  });

  it('a reserved (absent) seat shows its reservation snapshot; else the absent-seat cache; no account -> null', () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Ace', 5000, 'user_7', false);
    table.sitDown(1, 'Bob', 5000, 'user_9', false);
    table.sitDown(4, 'Guest', 5000, 'g-4', false);   // no session, no reservation: no account
    const w = world({
      reservedSeats: new Map([[7, { tableId: T, seatIndex: 0, masterUserId: M1 }], [9, { tableId: T, seatIndex: 1, masterUserId: undefined }]]),
      absent: new Map([[9, { masterId: M3, at: Date.now() }]]),
    });
    const st = w.m.getGameStateForPlayer(table, -1, false);
    expect(st.seats[0].avatarRef).toBe(M1);
    expect(st.seats[1].avatarRef).toBe(M3);
    expect(st.seats[4].avatarRef).toBeNull();
    expect(st.seats[4].publicId).toBeNull();
  });

  it("never another account's id: a session of a DIFFERENT account bound to the seat gives nothing; a junk stamp is null", () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Ace', 5000, 'user_7', false);
    // The seat's account is 7 (reservation); a stale extra-table session of account 8 points at it.
    const w = world({
      authSessions: new Map([['x8', { userId: 8, masterUserId: M2 }]]),
      multiTableSessions: new Map([['x8', [{ socketId: 'x8', tableId: T, seatIndex: 0, playerName: 'Ace', playerId: 'user_8' }]]]),
      reservedSeats: new Map(),
    });
    // seatAccountsOfTable picks account 8 for the extra-table session, so the ref is 8's (same account as publicId).
    let st = w.m.getGameStateForPlayer(table, -1, false);
    expect(st.seats[0]).toMatchObject({ publicId: 'p000000000000008', avatarRef: M2 });
    // The ref follows the SAME account as the cosmetics / publicId: a reservation of 7 is not used for 8's seat.
    const refs = w.m.seatAvatarRefsOfTable(table, new Map([[0, 7]]));
    expect(refs.get(0)).toBeUndefined();   // 8's session does not count for 7; 7 has no reservation / cache
    const junk = world({
      authSessions: new Map([['s7', { userId: 7, masterUserId: 'Player', statsMasterUserId: '12345' }]]),
      playerSessions: new Map([['s7', { socketId: 's7', tableId: T, seatIndex: 0, playerName: 'Ace', playerId: 'user_7' }]]),
    });
    st = junk.m.getGameStateForPlayer(table, -1, false);
    expect(st.seats[0].avatarRef).toBeNull();
  });

  it("a tournament seat: the entrant's masterUserId when the entrant is that account (or has no local id)", () => {
    const table = new PokerTable(cfg());
    table.sitDown(0, 'Ace', 5000, 'tp-a', false);
    table.sitDown(1, 'Bob', 5000, 'tp-b', false);
    const w = world({
      tournamentId: 'Q1',
      entrants: [{ playerId: 'tp-a', userId: 7, masterUserId: M1 }, { playerId: 'tp-b', userId: 99, masterUserId: M3 }],
      authSessions: new Map([['s7', { userId: 7, masterUserId: null }], ['s8', { userId: 8, masterUserId: M2 }]]),
      playerSessions: new Map([
        ['s7', { socketId: 's7', tableId: T, seatIndex: 0, playerName: 'Ace', playerId: 'tp-a' }],
        ['s8', { socketId: 's8', tableId: T, seatIndex: 1, playerName: 'Bob', playerId: 'tp-b' }],
      ]),
    });
    const st = w.m.getGameStateForPlayer(table, -1, false);
    expect(st.seats[0].avatarRef).toBe(M1);   // the entrant record (account 7) wins
    expect(st.seats[1].avatarRef).toBe(M2);   // entrant 99 is not account 8: his own session's id, never M3
  });

  it('never in a Facebook broadcast frame, never derived from a name', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', 'src', 'broadcast');
    for (const f of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toContain('avatarRef');
    const fn = fnSrc('function seatAvatarRefsOfTable(');
    expect(fn).not.toMatch(/playerName|displayName/);
    expect(SRC).toContain('seatData.avatarRef = seatUid !== undefined ? (seatAvatarRefs?.get(seat.seatIndex) ?? null) : null;');
  });
});

describe('leaderboard rows carry avatarRef', () => {
  it('masterIdsFor: the TOP-LEVEL stats.masterUserId only (a nested client blob cannot spoof it), canonical', async () => {
    const db = {
      query: jest.fn(async (_t: string, p: unknown[]) => ({
        rows: [
          { id: 1, stats: JSON.stringify({ masterUserId: M1.toUpperCase() }) },
          { id: 2, stats: JSON.stringify({ clientData: { masterUserId: M2 } }) },
          { id: 3, stats: 'not json' },
          { id: 4, stats: JSON.stringify({ masterUserId: 'junk' }) },
        ].filter((r) => (p[0] as number[]).includes(r.id)),
      })),
    };
    const out = await masterIdsFor([1, 2, 3, 4, 1, -5, NaN], db as any);
    expect([...out]).toEqual([[1, M1]]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual([[1, 2, 3, 4]]);
    expect(await masterIdsFor([], db as any)).toEqual(new Map());
  });

  it("the All-Time board (REAL handler) adds each row's avatarRef; unknown -> null; the period board reads the row's own stats", async () => {
    const H = handlerSrc('getLeaderboard', '\n  });\n');
    const emitted: Array<[string, any]> = [];
    const handlers: Record<string, any> = {};
    const socket = { id: 'S1', on: (e: string, f: any) => { handlers[e] = f; }, emit: (e: string, d: any) => emitted.push([e, d]) };
    const { exports: wire } = load(`function wire(socket) {\n${H}\n}`, {
      authSessions: new Map([['S1', { userId: 2 }]]),
      getLeaderboard: async () => [
        { rank: 1, username: 'Ace', displayName: 'Ace', chips: 9, level: 1, handsPlayed: 0, handsWon: 0, winRate: 0, biggestPot: 0, userId: 1 },
        { rank: 2, username: 'Bob', displayName: 'Bob', chips: 5, level: 1, handsPlayed: 0, handsWon: 0, winRate: 0, biggestPot: 0, userId: 2 },
      ],
      publicIdsFor: async () => new Map([[1, 'p000000000000001'], [2, 'p000000000000002']]),
      masterIdsFor: async () => new Map([[1, M1]]),
      periodLeaderboard: async () => ({ entries: [], meta: {} }),
    }, 'wire');
    (wire as any)(socket);
    await handlers.getLeaderboard({ period: 'alltime' });
    const d = emitted.find(([e]) => e === 'leaderboardData')![1];
    expect(d.entries.map((e: any) => [e.username, e.publicId, e.avatarRef, e.isYou])).toEqual([['Ace', 'p000000000000001', M1, false], ['Bob', 'p000000000000002', null, true]]);
    expect(d.entries.every((e: any) => !('userId' in e))).toBe(true);
    const period = fnSrc('async function periodLeaderboard(');
    expect(period).toContain('avatarRef: avatarRefOf(r.stats?.masterUserId) ?? null,');
  });
});

