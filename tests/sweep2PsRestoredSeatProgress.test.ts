/**
 * Platform sweep 2 (2026-12-22, group ps) — railway-live-errors-1.
 *
 * restoreSeatReservation rebuilds the seat's session with playerId `user_<id>`.
 * Only hydrateAndPushProgress made that id an alias of the account's ONE progress
 * record (`user-<id>`), and the reaped-claim adoption, the joinTable rejoin and the
 * joinByInviteCode rejoin never call it. With no alias, hand-complete's
 * recordHandPlayed / addXP were no-ops (no XP, hands, missions or achievements) and
 * getClientProgress was null, so the disconnect logged "SKIPPED saveProgress"
 * (16 such lines in the live Railway logs, every one right after a reaped_claim
 * restore). Every restore now aliases the id itself.
 *
 * The REAL restore block of src/index.ts (sliced + transpiled) runs against the REAL
 * ProgressionManager on a fake DB layer; a CONTROL runs the pre-fix text. Names and
 * ids are invented.
 */
import { PokerTable } from '../src/game/PokerTable';
import { SEAT_RESTORE_SRC, load, flush } from './helpers/indexSource';

const db = { users: new Map<number, { level: number; xp: number; stats: Record<string, any> }>() };
jest.mock('../src/economy/economyDb', () => ({
  loadProgressBundle: jest.fn(async (userId: number) => {
    const u = db.users.get(userId);
    if (!u) return null;
    return {
      userId, displayName: 'Jamie T.', publicId: `p${String(userId).padStart(15, '0')}`, chips: 50000, level: u.level, xp: u.xp, stars: 0,
      stats: JSON.parse(JSON.stringify(u.stats)), achievements: [], lifetimeLedger: [], loginStreak: 0, lastLoginClaimDate: null,
      scratchCardsAvailable: 0, inventory: [], dailyAchievementIds: [], weeklyAchievementIds: [], missionClaims: [],
      spinClaimedToday: false, vipMonthlyClaimed: false, battlePassPremium: false,
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      denverToday: require('../src/economy/denverTime').denverDateKey(), denverMonth: require('../src/economy/denverTime').denverMonthKey(),
    };
  }),
  settleAchievementReward: jest.fn(async () => ({ status: 'already', chips: 0, stars: 0, balances: null })),
  settleLevelUps: jest.fn(async () => ({ paidLevels: [], chips: 0, stars: 0, balances: null })),
}));
jest.mock('../src/auth/authManager', () => ({
  addChipsToUser: jest.fn(async () => true),
  addStarsToUser: jest.fn(async () => true),
  mergeUserStats: jest.fn(async () => undefined),
}));

import { ProgressionManager, userProgressKey } from '../src/progression/ProgressionManager';

const JAMIE = 41;
const FIX_LINE = '  progressionManager.getOrCreateProgress(session.playerId, reserved.playerName, userId);\n';
const quiet = { log() {}, warn() {}, error() {}, info() {} };

function fakeSocket(id: string) {
  const emitted: Array<[string, any]> = [];
  return {
    id, emitted, connected: true,
    emit: (ev: string, d: any) => { emitted.push([ev, d]); },
    join() {}, leave() {},
  };
}

async function world(src = SEAT_RESTORE_SRC) {
  db.users.set(JAMIE, { level: 12, xp: 40, stats: { handsPlayed: 300, handsWon: 20 } });
  const pm = new ProgressionManager();
  pm.hydrateBackoffMs = [0, 0, 0];
  pm.hydrateRetryDelaysMs = [5, 5, 5];
  // His account record from an earlier sign-in, hydrated; no `user_<id>` alias is left
  // (aliases die with their record after 30 min offline, evictIdle).
  pm.getOrCreateProgress(userProgressKey(JAMIE), 'Jamie T.', JAMIE);
  await flush();
  expect(pm.userRecord(JAMIE)?.hydrated).toBe(true);
  // The restored session's id is `user_41` (underscore); the record key is `user-41` (hyphen).
  expect(`user_${JAMIE}`).not.toBe(userProgressKey(JAMIE));
  expect(pm.getProgress(`user_${JAMIE}`)).toBeUndefined();

  const T1 = new PokerTable({ tableId: 'T1', tableName: 'T1', smallBlind: 25, bigBlind: 50, ante: 0, minBuyIn: 1000, maxPlayers: 9 } as any);
  expect(T1.sitDown(3, 'Jamie T.', 4000, 'player-uuid-1', false)).toBe(true);
  expect(T1.sitDown(6, 'Riley P.', 4000, 'p-riley', false)).toBe(true);
  const tables = new Map([['T1', T1]]);
  const playerSessions = new Map<string, any>();
  const authSessions = new Map<string, any>();
  const reservedSeats = new Map<number, any>();
  const sockets = new Map<string, ReturnType<typeof fakeSocket>>();
  const scope: Record<string, unknown> = {
    reservedSeats, playerSessions, authSessions, sitOutTracker: new Map(), progressionManager: pm,
    tableManager: { getTable: (id: string) => tables.get(id) },
    io: { sockets: { sockets }, to: () => ({ emit() {} }) },
    isTournamentReservation: () => false, getGameStateForPlayer: () => ({}),
    refuseSeatRestoreIfBarred: async () => null,
    console: quiet,
  };
  const { exports: m } = load(src, scope, '{ restoreSeatReservation, noteHeldSeatClaim, adoptReservationByPendingClaim }');
  const reserve = () => reservedSeats.set(JAMIE, {
    tableId: 'T1', seatIndex: 3, playerName: 'Jamie T.', playerId: 'player-uuid-1', expiresAt: Date.now() + 3600_000, voluntary: false,
  });
  const sock = (id: string) => {
    const s = fakeSocket(id);
    sockets.set(id, s);
    authSessions.set(id, { userId: JAMIE, username: 'jamie.t' });
    return s;
  };
  return { pm, T1, m, playerSessions, reservedSeats, reserve, sock, sockets };
}

/** What hand-complete and the disconnect do with the restored session's playerId. */
function playAHandAndDisconnect(pm: ProgressionManager, playerId: string) {
  const rec = pm.userRecord(JAMIE)!;
  const handsBefore = rec.totalHandsPlayed;
  const xpBefore = rec.xp;
  pm.recordHandPlayed(playerId, 'holdem', { tableId: 'T1', handNumber: 1 });
  pm.addXP(playerId, 25);
  const prog = pm.getClientProgress(playerId) as any;   // the disconnect's save gate reads this
  return { hands: rec.totalHandsPlayed - handsBefore, xpGained: rec.xp - xpBefore >= 25, saveGateOpen: !!prog?.hydrated };
}

describe('railway-live-errors-1 — a restored seat earns progress and is saved', () => {
  it('a reaped-claim restore: `user_<id>` is the account record; the hand counts, XP lands, the disconnect save runs', async () => {
    const w = await world();
    const s1 = w.sock('S1');
    w.playerSessions.set('S1', { socketId: 'S1', tableId: 'T1', seatIndex: 3, playerName: 'Jamie T.', playerId: 'player-uuid-1' });
    const s2 = w.sock('S2');
    expect(w.m.noteHeldSeatClaim(s2, JAMIE, 'oauthLogin')).toBe(true);
    // S1 is reaped: its departure reserved the seat, then the claim adopts it.
    w.playerSessions.delete('S1');
    s1.connected = false; w.sockets.delete('S1');
    w.reserve();
    w.m.adoptReservationByPendingClaim(JAMIE, 'S1', 'T1', 3);
    await flush();
    expect(w.playerSessions.get('S2')).toMatchObject({ tableId: 'T1', seatIndex: 3, playerId: `user_${JAMIE}` });
    expect(s2.emitted.map(([e]) => e)).toContain('reconnectedToTable');
    expect(w.pm.getProgress(`user_${JAMIE}`)).toBe(w.pm.userRecord(JAMIE));
    expect(playAHandAndDisconnect(w.pm, `user_${JAMIE}`)).toEqual({ hands: 1, xpGained: true, saveGateOpen: true });
    expect(w.pm.size).toBe(1);   // still ONE record for the account
  });

  it.each(['joinTable', 'joinByInviteCode'])('the %s rejoin restore aliases the id too', async (via) => {
    const w = await world();
    const s2 = w.sock('S2');
    w.reserve();
    expect(w.m.restoreSeatReservation(s2, JAMIE, via, { clearGhosts: true, allowSecondary: true, onlyTableId: 'T1' })).toEqual({ outcome: 'restored' });
    expect(w.pm.getProgress(`user_${JAMIE}`)).toBe(w.pm.userRecord(JAMIE));
    expect(playAHandAndDisconnect(w.pm, `user_${JAMIE}`)).toEqual({ hands: 1, xpGained: true, saveGateOpen: true });
  });

  it('a restore before the account record exists starts its hydrate; the alias reaches it once loaded', async () => {
    const w = await world();
    w.pm.evictIdle(() => false, 0);
    expect(w.pm.userRecord(JAMIE)).toBeUndefined();
    const s2 = w.sock('S2');
    w.reserve();
    expect(w.m.restoreSeatReservation(s2, JAMIE, 'joinTable', { clearGhosts: true, allowSecondary: true, onlyTableId: 'T1' })).toEqual({ outcome: 'restored' });
    await flush();
    expect(w.pm.userRecord(JAMIE)?.hydrated).toBe(true);
    expect(w.pm.getProgress(`user_${JAMIE}`)).toBe(w.pm.userRecord(JAMIE));
    expect(w.pm.userRecord(JAMIE)!.totalHandsPlayed).toBe(300);   // the DB value, never a fresh zero
  });

  it('CONTROL — pre-fix text: the restored id misses the record; the hand and the XP are lost and the save gate stays shut', async () => {
    expect(SEAT_RESTORE_SRC).toContain(FIX_LINE);
    const w = await world(SEAT_RESTORE_SRC.split(FIX_LINE).join(''));
    // What the live logs show: an alias-less `user_<id>` (after evictIdle dropped an old alias).
    const s2 = w.sock('S2');
    w.reserve();
    expect(w.m.restoreSeatReservation(s2, JAMIE, 'reaped_claim', { clearGhosts: true, onlyTableId: 'T1' })).toEqual({ outcome: 'restored' });
    // keyOf(`user_41`) is `user_41`: there is no such record.
    const rec = w.pm.userRecord(JAMIE)!;
    w.pm.recordHandPlayed(`user_${JAMIE}`, 'holdem', { tableId: 'T1', handNumber: 1 });
    w.pm.addXP(`user_${JAMIE}`, 25);
    expect(rec.totalHandsPlayed).toBe(300);
    expect(rec.xp).toBe(40);
    expect(w.pm.getClientProgress(`user_${JAMIE}`)).toBeNull();
  });
});
