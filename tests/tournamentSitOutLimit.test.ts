/**
 * 2026-11-25 (owner: "A tournament player can't sit out more than 30 hands in a
 * row") — FIX 2, every tournament (weekly / monthly qualifiers, the nightly
 * Online League, Sit & Go, club, custom, template events, simulation).
 *
 *  - A hand COUNTS as sat out (per ENTRY: TournamentPlayer.sitOutHands) when the
 *    seat was dealt in, is the entrant's live seat, is human, nobody PLAYS it at
 *    the hand's end (no session that is not sitting out on a live socket) and it
 *    made no voluntary action (an un-stamped fold / check / call / bet / raise /
 *    all-in; blinds, antes, dead blinds are not actions).
 *  - A voluntary action, I'm back and acting from sit-out reset it; a hand played
 *    with no action (a walk) and a restore alone never do. On an Online League
 *    night (2026-12-31) his own tap on "Go to my table" does too, and the FIRST
 *    sign of him since the start ends, once, the run from before he came.
 *  - At 3: ONE 'tournamentSitOutWarning' to every live socket of the entrant.
 *  - At 30 (2026-12-31: 20 on an Online League night): REMOVED at that hand's end
 *    through the bust check, as if busted (next
 *    place, no bounty, not disqualified, chips out of play, same-hand ties and
 *    hand-for-hand rounds like busts), never mid-hand, never twice, never the
 *    last one standing; the notices say why (reason 'sat_out_limit').
 *  - The Online League's first hour (owner 2026-11-25 11:15 PM: "A player who
 *    is seated before 6 and then leaves before never played a hand so they
 *    should get the 1st hour to play a hand"): every entrant who has NOT PLAYED
 *    A HAND yet (playedAHand unset) is protected until lateRegUntil (7:00 PM
 *    MT). Owner 2026-12-31 ("they have to be gone from start time all the way to
 *    1 hour past start - never playing 1 hand or they have to be gone for 20
 *    straight hands"): one who was NEVER there since the start (seenSinceStart
 *    unset) is removed at the first hand end after it whatever his count (notices
 *    add noShow: true); one who was there goes by the run alone.
 *    Once he played a hand it is gone for good (a re-entry keeps playedAHand).
 *    The weekly / every other tournament has no first hour.
 *  - Sitting back IN through 'sitOut' {sittingOut:false} resets like I'm back
 *    (review fix 2026-11-26).
 *
 * Runs the REAL source of src/index.ts (sliced + transpiled) with the REAL
 * PokerTable and TournamentManager. CONTROL cases put the pre-fix code back.
 */
import fs from 'fs';
import path from 'path';
import { createHmac, randomBytes } from 'crypto';
import { PokerTable, GamePhase } from '../src/game/PokerTable';
import { TournamentManager, DEFAULT_BLIND_LEVELS, clearAwayStreak } from '../src/game/TournamentManager';
import { planHandStartGate, masterIdFromStats, resolveSessionMasterId, HAND_GATE_MAX_STATUS_AGE_MS } from '../src/auth/playGate';
import { SRC, slice, fnSrc, handlerSrc, load, flush, deferred, SEAT_TEARDOWN_SRC, SEAT_SESSION_FOR_SRC, SEAT_RESTORE_SRC, JOIN_PRECHECK_SRC } from './helpers/indexSource';

// The CONTROL cases load several copies of the real source: 2-3 s alone, over jest's 5 s on a busy machine (full run 2026-12-31).
jest.setTimeout(30_000);

const P = {
  absentIds: slice('const ABSENT_SEAT_MASTER_ID_TTL_MS', '\n}\n'),
  absentSeatMasterId: fnSrc('function absentSeatMasterId('),
  brokenTables: slice('const brokenTournamentTables = new Map', 'brokenTournamentTables.has(tableId);\n}\n'),
  isTournamentReservation: fnSrc('function isTournamentReservation('),
  gateState: slice('const playGateHandStart = {', '\n}\n'),
  rebalanceIsHeld: fnSrc('function tournamentRebalanceIsHeld('),
  releaseRebalance: fnSrc('function releaseTournamentRebalance('),
  absentEntrantIdentity: fnSrc('function absentEntrantIdentity('),
  qualifierEntrantMasterId: fnSrc('function qualifierEntrantMasterId('),
  reservationHolderAt: fnSrc('function reservationHolderAt('),
  seatOwnerSocket: fnSrc('function seatOwnerSocket('),
  gate: fnSrc('function standUpSuspendedSeatsBeforeDeal('),
  canStandUp: fnSrc('function suspendedSeatCanStandUp('),
  standUpAbsent: fnSrc('function standUpAbsentTournamentSeat('),
  standUpSuspended: fnSrc('function standUpSuspendedSeat('),
  handlePlayerLeave: fnSrc('function handlePlayerLeave(socket: Socket, tournamentSeat: TournamentSeatLeaveKind'),
  creditSeat: fnSrc('function creditSeatStackToWallet('),
  helpers: slice('// ===== Tournament rebalance helpers', '// ===== end tournament rebalance helpers =====\n'),
  rebalance: fnSrc('function handleTableRebalance(tournamentId: string): void {'),
  autoStart: fnSrc('function autoStartNextHand(tableId: string): void {'),
  handComplete: fnSrc('async function handleHandComplete('),
  chipsWonSeats: fnSrc('function chipsWonSeatsOfHand(') + fnSrc('function dealtInSeatAccount('),
  events: slice('  tournamentManager.onEvent(tournamentId, (event, data) => {', '\n  });\n', SRC.indexOf('function bootstrapTournamentTables(')),
  seatKeep: slice('// ===== Tournament seat kept on leave', '// ===== end tournament seat kept on leave =====\n'),
  fastModeRestore: fnSrc('function restoreFastModeOnSeatRestore('),
  departure: fnSrc('function otherSessionHoldsSeat(') + fnSrc('function reserveSeatForDeparture(') + fnSrc('function cashOutAdditionalSeatsOnDeparture(') + SEAT_RESTORE_SRC,
  noteNotCashed: fnSrc('function noteTournamentReservationNotCashed('),
  accountSwitch: slice('const socketAccountSwitches = {', '\n}\n'),
  // 2026-11-25 — the away test, the absent clock (with the sit-out limit section) and the seat controls.
  liveSession: fnSrc('function seatHasLiveSession('),
  playing: slice('function seatHasPlayingSession(', "  t.playerFold(seatIndex);\n  return 'fold';\n}\n"),
  absentClock: slice('// ===== Absent tournament seat clock (Sit & Go fix-all F10) =====', '// ===== end absent tournament seat clock =====\n'),
  playerBack: handlerSrc('playerBack', '\n  });\n'),
  sitOut: handlerSrc('sitOut', '\n  });\n'),
  playerAFK: handlerSrc('playerAFK', '\n  });\n'),
  // 2026-12-31 — the person's other taps: "Go to my table" / Return, a line in the table chat, Back to Lobby.
  returnToSeat: handlerSrc('returnToTournamentSeat', '\n  });\n'),
  chatMessage: handlerSrc('chatMessage', '\n  });\n'),
  leaveTable: handlerSrc('leaveTable', '\n  });\n'),
  // … an emoji, a reaction, Show.
  emote: handlerSrc('emote', '\n  });\n'),
  tableReaction: handlerSrc('tableReaction', '\n  });\n'),
  showMuckedHand: handlerSrc('showMuckedHand', '\n  });\n'),
};

function compile(over: Partial<typeof P> = {}): string {
  const p = { ...P, ...over };
  return `
${p.absentIds}
${p.absentSeatMasterId}
${p.brokenTables}
${p.isTournamentReservation}
${p.gateState}
${p.rebalanceIsHeld}
${p.releaseRebalance}
${p.absentEntrantIdentity}
${p.qualifierEntrantMasterId}
${p.reservationHolderAt}
${p.seatOwnerSocket}
${p.gate}
${p.canStandUp}
${p.standUpAbsent}
${p.standUpSuspended}
${p.seatKeep}
${p.fastModeRestore}
${p.departure}
${p.noteNotCashed}
${p.accountSwitch}
${p.handlePlayerLeave}
${p.creditSeat}
${SEAT_TEARDOWN_SRC}
${p.helpers}
${p.rebalance}
${p.autoStart}
${p.handComplete}
${p.chipsWonSeats}
${JOIN_PRECHECK_SRC}
${p.liveSession}
${p.playing}
${p.absentClock}
function registerEvents(tournamentId) {
${p.events}
}
function wireSocket(socket) {
${SEAT_SESSION_FOR_SRC}
  ${p.playerBack}
  ${p.sitOut}
  ${p.playerAFK}
  ${p.returnToSeat}
  ${p.chatMessage}
  ${p.leaveTable}
  ${p.emote}
  ${p.tableReaction}
  ${p.showMuckedHand}
}`;
}

interface Entrant { pid: string; name: string; stack: number; uid?: number; master?: string; ai?: boolean }
const SB = 100;
const BB = 200;
const ANTE = 25;   // every hand posts an ante: an un-stamped 'posted ante' line for every dealt-in seat

function world(opts: {
  layout: Record<string, Entrant[]>; over?: Partial<typeof P>; scope?: Record<string, unknown>; config?: Record<string, unknown>;
}) {
  const tm = new TournamentManager();
  const tid = tm.createTournament({
    name: 'Sit Out Cup', buyIn: 0, prizePool: 0, maxPlayers: 99, startInterval: 0,
    blindLevels: [{ sb: SB, bb: BB, ante: ANTE, duration: 600 }],
    ...(opts.config || {}),
  } as any);
  const tables = new Map<string, PokerTable>();
  const tournamentTables = new Map<string, string>();
  for (const list of Object.values(opts.layout)) for (const e of list) tm.registerPlayer(tid, e.pid, e.name, `reg-${e.pid}`, e.ai ? undefined : e.uid);
  expect(tm.startTournament(tid)).toBeTruthy();
  tm.setTableIds(tid, Object.keys(opts.layout));
  for (const [id, list] of Object.entries(opts.layout)) {
    const t = new PokerTable({ tableId: id, tableName: id, smallBlind: SB, bigBlind: BB, ante: ANTE, minBuyIn: 1000, maxBuyIn: 100000, maxPlayers: 9 } as any);
    tables.set(id, t);
    tournamentTables.set(id, tid);
    list.forEach((e, i) => {
      expect(t.sitDown(i, e.name, e.stack, e.pid, !!e.ai, true)).toBe(true);
      tm.setPlayerTable(tid, e.pid, id);
    });
  }
  const authSessions = new Map<string, any>();
  const playerSessions = new Map<string, any>();
  const multiTableSessions = new Map<string, any[]>();
  const reservedSeats = new Map<number, any>();
  const spectators = new Map<string, Set<string>>();
  const live = new Map<string, any>();
  const audits: Array<{ actor: string; action: string; d: any }> = [];
  const logs: string[] = [];
  const scheduled: string[] = [];
  const roomEmits: Array<[string, string, any]> = [];
  const scope: Record<string, unknown> = {
    tournamentTables, tournamentManager: tm, qualifierTournaments: new Map(),
    recordTournamentResultsBust() {}, recordTournamentResultsStart() {}, recordTournamentResultsFinish() {},
    // A qualifier-like event by default: outside the durable results (a removal nobody heard of waits for his sign-in).
    tournamentResultsInScope: () => false,
    qualifierOfTournament: () => null, qualifierEngineTournamentIds: new Set<string>(), createHmac, randomBytes,
    tableManager: { getTable: (id: string) => tables.get(id), removeTable: (id: string) => tables.delete(id) },
    tournamentIdOfTable: (id: string) => tournamentTables.get(id),
    DEFAULT_BLIND_LEVELS, GamePhase,
    reservedSeats, playerSessions, authSessions, multiTableSessions, spectators, aiProfiles: new Map(),
    tableProgressListeners: new Set(), sitOutTracker: new Map(), pendingSeatRemovalAfterHand: new Map(),
    pendingAutoStartTimers: new Map(), scheduleAutoStart: (id: string) => { scheduled.push(id); },
    io: {
      to: (room: string) => {
        const op: any = { emit: (ev: string, d: any) => { roomEmits.push([room, ev, d]); }, except: () => op };
        return op;
      },
      emit() {}, sockets: { sockets: live },
    },
    loadLocalStats: async () => '{}', masterIdFromStats, planHandStartGate, HAND_GATE_MAX_STATUS_AGE_MS, resolveSessionMasterId,
    playStatusClient: { peek: () => null, getPlayStatus: async () => ({ suspended: false, failedOpen: false }) },
    auditLog: (actor: string, action: string, d: any) => { audits.push({ actor, action, d }); },
    addChipsToUser: async () => true,
    payTournamentPrizes: async () => {}, postQualifierResults() {}, markQualifierFinished() {},
    syncSitOutToTable() {}, broadcastGameState() {}, scheduleAIAction() {}, releaseSeatedSlot() {}, cleanupQuickTable() {},
    isPrizeFormatTable: () => false, leavePrizeFormatSeat: () => false, quickGameEndCheck: () => false,
    settleDecidedQuickGame: () => false, shutdownFlushActive: () => false,
    getGameStateForPlayer: () => ({}), emitGameState() {}, notifyPlayer: async () => {}, userIdForSeat: () => undefined,
    ensureTableProgressListener() {}, activateBombPotIfPending() {},
    dealersChoiceState: new Map(), bombPotActive: new Map(), bombPotPending: new Map(), insuranceCashouts: new Map(),
    quickTables: new Set(), tickReservedSeatHands() {}, challengeTables: new Map(),
    playGateRefusals: { player_suspended: 0 }, PLAYER_SUSPENDED_MESSAGE: 'SUSPENDED', SEAT_RESERVE_MS: 6 * 3600_000, MAX_SEATS: 9,
    DISCONNECT_HANDS_LIMIT: 20, assertPlayable: async () => null, Sentry: null,
    console: {
      log: (...a: any[]) => logs.push(a.join(' ')), warn: (...a: any[]) => logs.push(a.join(' ')), error: (...a: any[]) => logs.push(`ERR ${a.join(' ')}`),
    },
    log: { debug() {}, info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    process: { env: {} },
    qualifierOverflowTablesMax: 6, broadcastFeed: null, forceVoiceOffAtQualifierTable: () => 0,
    ...(opts.scope || {}),
  };
  const { exports: m, stubbed } = load(compile(opts.over), scope, `{
    registerEvents, handleTableRebalance, autoStartNextHand, handleHandComplete, wireSocket,
    tournamentBustChecksPending, tournamentDealsHeldForBustCheck, runTournamentBustCheck, captureTournamentBustCheck,
    restoreAbsentTournamentSeat, restoreSeatReservation, tellKeptTournamentSeats, returnTournamentSessionFromSitOut,
    sitOutTournamentSeatAfterTimeout, autoActForSeat, seatHasPlayingSession, awayStreakAtHandEnd, awayStreakResetAt, awayStreakViewOf, awayStreakStats,
    markLeagueFirstHour, removalSignInNotices, handForHandStates, placeAndTellHandForHandBusts,
    keepTournamentSeatOnLeave, TOURNAMENT_SIT_OUT_HANDS_LIMIT, TOURNAMENT_SIT_OUT_WARN_AT, LEAGUE_SIT_OUT_HANDS_LIMIT, awayStreakLimitOf, awayStreakSeenAt, awayStreakReturnTapAt, timeoutSitOutFirstHourFields,
  }`);
  m.registerEvents(tid);
  const pending = new Map<string, Promise<void>>();
  for (const [id, t] of tables) t.on('handResult', (d: any) => { pending.set(id, m.handleHandComplete(id, d.results)); });
  const mkSocket = (sid: string, uid?: number) => {
    const s: any = { id: sid, connected: true, emitted: [] as any[], rooms: new Set<string>() };
    s.emit = (ev: string, d: any) => s.emitted.push([ev, d]);
    s.join = (r: string) => s.rooms.add(r);
    s.leave = (r: string) => s.rooms.delete(r);
    live.set(sid, s);
    if (uid !== undefined) authSessions.set(sid, { userId: uid, username: `u${uid}`, masterUserId: `m-${uid}` });
    return s;
  };
  /** A live, signed-in socket PLAYING (tableId, seat). */
  const seatLive = (sid: string, tableId: string, seatIndex: number) => {
    const seat = tables.get(tableId)!.seats[seatIndex];
    const tp = tm.getTournament(tid)!.players.find((p) => p.playerId === seat.playerId)!;
    const s = mkSocket(sid, tp.userId);
    playerSessions.set(sid, { socketId: sid, tableId, seatIndex, playerName: seat.playerName, playerId: seat.playerId, sittingOut: false });
    s.join(`table:${tableId}`);
    return s;
  };
  /** Every human seat a live session except the `away` player ids. */
  const seatEveryoneExcept = (...away: string[]) => {
    for (const [id, t] of tables) t.seats.forEach((s, i) => {
      if (s.state === 'occupied' && !s.isAI && !away.includes(s.playerId)) seatLive(`S-${s.playerId}`, id, i);
    });
  };
  const tp = (pid: string) => tm.getTournament(tid)!.players.find((p) => p.playerId === pid)!;
  /** His live seat on a table still IN PLAY (a broken table keeps its old copy until it is removed). */
  const seatOf = (pid: string) => {
    for (const id of tm.getTournament(tid)!.tableIds) {
      const t = tables.get(id);
      if (!t) continue;
      const i = t.seats.findIndex((s) => s.state === 'occupied' && !s.eliminated && s.playerId === pid);
      if (i >= 0) return { tableId: id, table: t, seatIndex: i, seat: t.seats[i] };
    }
    return null;
  };
  /**
   * Deal `tableId` and play the hand out: a seat nobody plays is acted for by the REAL
   * autoActForSeat (stamped auto 'away'); a played seat checks, else folds (voluntary),
   * unless `act` says otherwise. Waits for its handleHandComplete (bust check included).
   */
  const playHand = async (
    tableId: string, act?: (seatIndex: number, t: PokerTable) => boolean,
    o: { deal?: boolean; onDeal?: (t: PokerTable) => void } = {},
  ) => {
    const t = tables.get(tableId)!;
    if (o.deal !== false) expect(t.startNewHand()).toBe(true);
    o.onDeal?.(t);
    for (let g = 0; g < 300 && t.isHandInProgress(); g++) {
      const a = t.activeSeatIndex;
      if (a < 0) break;
      if (act && act(a, t)) continue;
      if (t.seats[a].isAI || !m.seatHasPlayingSession(tableId, a)) { m.autoActForSeat(tableId, t, a, 'away'); continue; }
      if (!t.playerCheck(a)) t.playerFold(a);
    }
    expect(t.isHandInProgress()).toBe(false);
    await pending.get(tableId);
    await flush();
  };
  return {
    m, stubbed, tm, tid, tables, tournamentTables, reservedSeats, playerSessions, authSessions, spectators, live, audits, logs,
    scheduled, roomEmits, pending, mkSocket, seatLive, seatEveryoneExcept, tp, seatOf, playHand, scope,
  };
}
type World = ReturnType<typeof world>;

const field = (prefix: string, n: number, stack: number, uidBase: number): Entrant[] =>
  Array.from({ length: n }, (_, i) => ({ pid: `${prefix}${i}`, name: `${prefix}${i}`, stack, uid: uidBase + i, master: `m-${prefix}${i}` }));

const evs = (s: any, ev: string) => s.emitted.filter(([e]: [string]) => e === ev).map(([, d]: [string, any]) => d);
const LIMIT = 30;
/** 2026-12-31 (owner: "gone for 20 straight hands") — an Online League night. */
const LEAGUE_LIMIT = 20;

/** Play `n` hands at `tableId` (counts only what the rules count). */
async function hands(w: World, tableId: string, n: number) {
  for (let k = 0; k < n; k++) await w.playHand(tableId);
}

// -------------------------------------------------------------------------------------------------
// Review fix (2026-11-26, owner rule: "played a hand" must mean HE played it, never the server) — a
// session holding his seat at the hand end PLAYED the hand only when the server never acted for his
// seat that hand (awayStreakServerActed). The flag and the count share the rule: a hand is either
// played (playedAHand set, not counted) or sat out (counted).
// CONTROL = the pre-fix line (any connected, not-sitting-out session at the hand end = played).
// -------------------------------------------------------------------------------------------------
const NEW_PLAYED = '      const played = awayStreakPlayedNow(tableId, i) && !awayStreakServerActed(table, i);';
const OLD_PLAYED = '      const played = awayStreakPlayedNow(tableId, i);';
function prePlayedFix(): Partial<typeof P> {
  expect(P.absentClock.split(NEW_PLAYED).length).toBe(2);
  return { absentClock: P.absentClock.replace(NEW_PLAYED, OLD_PLAYED) };
}

describe('the count: per ENTRY, only dealt-in hands nobody plays and the seat never acted in', () => {
  it('an AWAY seat (no session) at a level WITH antes counts 1, 2, 3 …: blind / ante lines are never actions; the played seats stay 0', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    await w.playHand('TA');
    const t = w.tables.get('TA')!;
    // The hand really posted antes (un-stamped lines) for the away seat.
    expect(t.actionLog.some((e) => e.seatIndex === 0 && /^posted ante/.test(e.action) && !e.auto)).toBe(true);
    expect(w.tp('a0').sitOutHands).toBe(1);
    await hands(w, 'TA', 4);
    expect(w.tp('a0').sitOutHands).toBe(5);
    expect(w.tp('a1').sitOutHands ?? 0).toBe(0);
    expect(w.tp('a2').sitOutHands ?? 0).toBe(0);
    expect(w.m.TOURNAMENT_SIT_OUT_HANDS_LIMIT).toBe(30);
    expect(w.m.LEAGUE_SIT_OUT_HANDS_LIMIT).toBe(20);
    expect(w.m.TOURNAMENT_SIT_OUT_WARN_AT).toBe(3);
  });

  it('CONTROL: the naive rule (any un-stamped log line is an action) — the ante line resets him every hand: he never gets past 0', async () => {
    const naive = P.absentClock.replace(
      "    if (a === 'folded' || a === 'checked' || /^(called|bet|raised to|went all-in for) /.test(a)) return true;",
      '    return true;',
    );
    expect(naive).not.toBe(P.absentClock);
    const w = world({ layout: { TA: field('a', 3, 20000, 100) }, over: { absentClock: naive } });
    w.seatEveryoneExcept('a0');
    await hands(w, 'TA', 5);
    expect(w.tp('a0').sitOutHands ?? 0).toBe(0);
  });

  it('a session SITTING OUT counts; a session on a DEAD socket counts (nobody plays it); the same hand is never counted twice', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept();
    w.playerSessions.get('S-a0').sittingOut = true;
    await w.playHand('TA');
    expect(w.tp('a0').sitOutHands).toBe(1);
    expect(w.tp('a0').playedAHand).toBeUndefined();     // 2026-11-26 — sitting out is not PLAYING a hand
    expect(w.tp('a1').playedAHand).toBe(true);          // acted voluntarily at his live seat
    w.playerSessions.get('S-a0').sittingOut = false;
    w.live.get('S-a0').connected = false;            // dropped; the disconnect handler has not run yet
    await w.playHand('TA', (a, t) => {
      if (a !== 0) return false;
      w.m.autoActForSeat('TA', t, 0, 'timeout');     // his clock runs out: the server acts for him
      return true;
    });
    expect(w.tp('a0').sitOutHands).toBe(2);
    expect(w.tp('a0').playedAHand).toBeUndefined();     // a dead socket's session plays nothing
    // Review fix (2026-11-26, owner: "played a hand" means HE played it, never the server) — the
    // same seat on a LIVE socket whose every act that hand was the SERVER's is NOT played: counted
    // (it used to read as "played", unchanged, and set playedAHand).
    w.live.get('S-a0').connected = true;
    await w.playHand('TA', (a, t) => {
      if (a !== 0) return false;
      w.m.autoActForSeat('TA', t, 0, 'timeout');
      return true;
    });
    expect(w.tp('a0').sitOutHands).toBe(3);
    expect(w.tp('a0').playedAHand).toBeUndefined();
    // Idempotent per tableId:handNumber: the same hand again changes nothing.
    const t = w.tables.get('TA')!;
    const c = w.m.captureTournamentBustCheck('TA', t, []);
    w.m.awayStreakAtHandEnd('TA', t, c);
    w.m.awayStreakAtHandEnd('TA', t, c);
    expect(w.tp('a0').sitOutHands).toBe(3);
    w.m.runTournamentBustCheck('TA', t, c, 'test');
  });

  it('what is a PLAYED hand: his voluntary FOLD (un-stamped) is one; a voluntary call then a timed-out check later in the hand is one; the server\'s act for a connected seat is NOT (counted); CONTROL: the pre-fix rule called the server\'s act a played hand', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const w = world({ layout: { TA: field('a', 4, 20000, 100) }, over });
      w.seatEveryoneExcept();
      const TA = w.tables.get('TA')!;
      const mine = (seat: number) => TA.actionLog.filter((e) => e.seatIndex === seat && !/^posted /.test(e.action));
      // Hand 1: a1 FOLDS himself (no auto stamp); everyone else plays it out (check / call).
      await w.playHand('TA', (a, t) => {
        if (a === 1) { expect(t.playerFold(1)).toBe(true); return true; }
        if (!t.playerCheck(a)) t.playerCall(a);
        return true;
      });
      expect(mine(1)).toEqual([expect.objectContaining({ action: 'folded' })]);
      expect(mine(1)[0].auto).toBeUndefined();
      const fold = { played: w.tp('a1').playedAHand, n: w.tp('a1').sitOutHands ?? 0 };
      // Hand 2: a2 CALLS / CHECKS himself on his first turn, then his clock runs out on a later turn
      // (the server checks for him): he acted voluntarily, so it is his hand.
      let a2Turns = 0;
      await w.playHand('TA', (a, t) => {
        if (a === 2 && ++a2Turns > 1) { w.m.autoActForSeat('TA', t, 2, 'timeout'); return true; }
        if (!t.playerCheck(a)) t.playerCall(a);
        return true;
      });
      expect(a2Turns).toBeGreaterThan(1);
      expect(mine(2).some((e) => e.auto === 'timeout')).toBe(true);
      expect(mine(2).some((e) => !e.auto)).toBe(true);
      const mixed = { played: w.tp('a2').playedAHand, n: w.tp('a2').sitOutHands ?? 0 };
      // A fresh table's first hand: c3 is connected and not sitting out, but EVERY act of his seat is the server's.
      const w3 = world({ layout: { TC: field('c', 4, 20000, 300) }, over });
      w3.seatEveryoneExcept();
      const TC = w3.tables.get('TC')!;
      await w3.playHand('TC', (a, t) => {
        if (a === 3) { w3.m.autoActForSeat('TC', t, 3, 'timeout'); return true; }
        if (!t.playerCheck(a)) t.playerCall(a);
        return true;
      });
      const c3 = TC.actionLog.filter((e) => e.seatIndex === 3 && !/^(posted |uncalled bet)/.test(e.action));
      expect(c3.length).toBeGreaterThan(0);
      expect(c3.every((e) => e.auto === 'timeout')).toBe(true);
      expect(w3.playerSessions.get('S-c3')).toMatchObject({ sittingOut: false });
      expect(w3.live.get('S-c3').connected).toBe(true);
      expect(w3.tp('c0').playedAHand).toBe(true);            // the others played it themselves
      const server = { played: w3.tp('c3').playedAHand, n: w3.tp('c3').sitOutHands ?? 0 };
      // A fresh table: its first hand is a WALK for the big blind (present, everyone folds to him):
      // nothing of his and nothing the server did for him — a session played his seat.
      const w2 = world({ layout: { TB: field('b', 4, 20000, 200) }, over });
      w2.seatEveryoneExcept();
      const TB = w2.tables.get('TB')!;
      let bb = -1;
      await w2.playHand('TB', (a, t) => {
        if (a === bb) return false;
        expect(t.playerFold(a)).toBe(true);
        return true;
      }, { onDeal: (t) => { bb = t.actionLog.find((e) => /^posted BB/.test(e.action))!.seatIndex; } });
      expect(bb).toBeGreaterThanOrEqual(0);
      // (only his blind / ante and the uncalled part of his blind returned: no action of his, no auto stamp)
      expect(TB.actionLog.filter((e) => e.seatIndex === bb && (e.auto || /^(folded|checked|called |bet |raised to |went all-in)/.test(e.action)))).toEqual([]);
      const bbTp = w2.tp(TB.seats[bb].playerId);
      const walk = { played: bbTp.playedAHand, n: bbTp.sitOutHands ?? 0 };
      return { fold, mixed, server, walk };
    };
    const fixed = await run();
    expect(fixed.fold).toEqual({ played: true, n: 0 });
    expect(fixed.mixed).toEqual({ played: true, n: 0 });
    expect(fixed.server).toEqual({ played: undefined, n: 1 });   // NOT his hand: a sat-out hand, counted
    expect(fixed.walk).toEqual({ played: true, n: 0 });          // a walk while present IS his hand
    // CONTROL: the pre-fix rule — the server's act for a connected seat was "played" (flag set, not counted).
    const ctl = await run(prePlayedFix());
    expect(ctl.fold).toEqual({ played: true, n: 0 });
    expect(ctl.server).toEqual({ played: true, n: 0 });
    // CONTROL (the other side): a rule that kept only voluntary actions would lose the walk.
    const voluntaryOnly = await run({ absentClock: P.absentClock.replace(NEW_PLAYED, '      const played = false;') });
    expect(voluntaryOnly.walk).toEqual({ played: undefined, n: 1 });
    expect(voluntaryOnly.fold).toEqual({ played: true, n: 0 });
  });

  it('a WALK while present (he is back, the others fold to his big blind) leaves the run unchanged; then his first voluntary action resets it to 0', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    const TA = w.tables.get('TA')!;
    const isBB0 = (t: PokerTable) => t.actionLog.some((e) => e.seatIndex === 0 && /^posted BB/.test(e.action));
    const a0Acted = () => TA.actionLog.some((e) => e.seatIndex === 0 && !e.auto && /^(folded|checked|called |bet |raised to |went all-in)/.test(e.action));
    // Away hands until (after 3+) a hand deals him the big blind: he comes back for it.
    let walkedAt = -1;
    for (let k = 0; k < 12 && walkedAt < 0; k++) {
      const before = w.tp('a0').sitOutHands || 0;
      let back = false;
      await w.playHand('TA', (a, t) => {
        if (!back || a === 0) return false;
        t.playerFold(a);                                // the others fold to him
        return true;
      }, { onDeal: (t) => { if (before >= 3 && isBB0(t)) { w.seatLive('S-a0', 'TA', 0); back = true; } } });
      if (back) {
        expect(a0Acted()).toBe(false);                  // a walk: nothing of his
        expect(TA.actionLog.some((e) => e.seatIndex === 0 && e.auto)).toBe(false);   // … and nothing the server did for him
        expect(w.tp('a0').sitOutHands).toBe(before);    // played, no action: unchanged
        expect(w.tp('a0').playedAHand).toBe(true);      // 2026-11-26 — but he PLAYED a hand (a session at the hand end)
        walkedAt = k;
      } else {
        expect(w.tp('a0').playedAHand).toBeUndefined();  // away hands are never a played hand
      }
    }
    expect(walkedAt).toBeGreaterThanOrEqual(0);
    // Present from now on: the first hand he acts in resets it.
    for (let k = 0; k < 4 && (w.tp('a0').sitOutHands || 0) > 0; k++) {
      const before = w.tp('a0').sitOutHands;
      await w.playHand('TA');
      expect(w.tp('a0').sitOutHands).toBe(a0Acted() ? 0 : before);
    }
    expect(w.tp('a0').sitOutHands).toBe(0);
    expect(w.m.awayStreakStats.resetsByAction).toBeGreaterThanOrEqual(1);
  });

  it('I\'m back (the REAL playerBack handler) resets to 0; acting from sit-out (returnTournamentSessionFromSitOut) resets to 0; counted in health', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept();
    w.playerSessions.get('S-a0').sittingOut = true;
    await hands(w, 'TA', 3);
    expect(w.tp('a0').sitOutHands).toBe(3);
    const sock = w.live.get('S-a0');
    sock.handlers = {};
    sock.on = (ev: string, fn: any) => { sock.handlers[ev] = fn; };
    w.m.wireSocket(sock);
    await sock.handlers.playerBack({ tableId: 'TA' });
    expect(w.tp('a0').sitOutHands).toBe(0);
    expect(w.m.awayStreakStats.resetsByBack).toBe(1);
    w.playerSessions.get('S-a0').sittingOut = true;
    await hands(w, 'TA', 2);
    expect(w.tp('a0').sitOutHands).toBe(2);
    w.m.returnTournamentSessionFromSitOut(sock, w.playerSessions.get('S-a0'), 'action');
    expect(w.tp('a0').sitOutHands).toBe(0);
    expect(w.m.awayStreakStats.resetsByAction).toBe(1);
    expect([...w.stubbed].filter((n) => /awayStreak|SIT_OUT|removal|Removal|NoShow/.test(n))).toEqual([]);
  });

  // Review fix (2026-11-26) — the app's "Sitting Out · I'm back" menu button and the quick Sit Out
  // button come back through 'sitOut' {sittingOut:false} (tableStore.toggleSitOut), not 'playerBack'.
  // That sit-in used to leave the run (and the warned flag) as it was: one timeout before his first
  // action and a 27-hand run went on from 28.
  const sitOutWorld = (over?: Partial<typeof P>) => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) }, over, scope: { DrawPhases: [] } });
    w.seatEveryoneExcept();
    const sock = w.live.get('S-a0');
    sock.handlers = {};
    sock.on = (ev: string, fn: any) => { sock.handlers[ev] = fn; };
    w.m.wireSocket(sock);
    return { w, sock, TA: w.tables.get('TA')! };
  };

  it('sitting back IN through the REAL \'sitOut\' handler ({sittingOut:false}, and its toggle) resets the run to 0 like I\'m back', async () => {
    const { w, sock, TA } = sitOutWorld();
    expect(TA.activeSeatIndex).not.toBe(0);                   // between hands: the sit-out never acts for him
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: true });
    expect(w.playerSessions.get('S-a0').sittingOut).toBe(true);
    await hands(w, 'TA', 4);
    expect(w.tp('a0')).toMatchObject({ sitOutHands: 4, sitOutWarned: true });
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: false });
    expect(w.playerSessions.get('S-a0').sittingOut).toBe(false);
    expect(evs(sock, 'sitOutToggled').pop()).toEqual({ sittingOut: false, tableId: 'TA' });
    expect(w.tp('a0')).toMatchObject({ sitOutHands: 0, sitOutWarned: false });
    expect(w.m.awayStreakStats.resetsByBack).toBe(1);
    // The toggle (no boolean), out and back in again.
    await sock.handlers.sitOut({ tableId: 'TA' });
    expect(w.playerSessions.get('S-a0').sittingOut).toBe(true);
    await hands(w, 'TA', 2);
    expect(w.tp('a0').sitOutHands).toBe(2);
    await sock.handlers.sitOut({ tableId: 'TA' });
    expect(w.playerSessions.get('S-a0').sittingOut).toBe(false);
    expect(w.tp('a0').sitOutHands).toBe(0);
    expect(w.m.awayStreakStats.resetsByBack).toBe(2);
    // Sitting OUT never resets anything.
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: true });
    await hands(w, 'TA', 1);
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: true });   // 'unchanged'
    expect(w.tp('a0').sitOutHands).toBe(1);
    expect([...w.stubbed].filter((n) => /awayStreak|SIT_OUT|isTournamentTable|seatSessionFor/.test(n))).toEqual([]);
  });

  it('CONTROL: without the reset in the sit-in branch, the run and the warned flag survive his return (27 stays 27)', async () => {
    const line = "      awayStreakResetAt(session.tableId, session.seatIndex, 'back');\n";
    expect(P.sitOut).toContain(line);
    const { w, sock } = sitOutWorld({ sitOut: P.sitOut.replace(line, '') });
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: true });
    await hands(w, 'TA', 3);
    preCount(w, 'a0', 27);
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: false });
    expect(w.playerSessions.get('S-a0').sittingOut).toBe(false);
    expect(w.tp('a0')).toMatchObject({ sitOutHands: 27, sitOutWarned: true });
    expect(w.m.awayStreakStats.resetsByBack).toBe(0);
  });

  it('a RESTORE alone never resets it (restoreAbsentTournamentSeat / restoreSeatReservation); the count follows the ENTRY through a reservation', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    await hands(w, 'TA', 6);
    expect(w.tp('a0').sitOutHands).toBe(6);
    // His sign-in restores the absent seat by account: PLAYING again, the run unchanged.
    const s = w.mkSocket('S-back', 100);
    const restored = w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-back'), 'test');
    expect(restored).toMatchObject({ tableId: 'TA', seatIndex: 0 });
    expect(w.tp('a0').sitOutHands).toBe(6);
    // His socket drops: a reservation keeps the seat; the hands count on the ENTRY.
    w.playerSessions.delete('S-back');
    w.reservedSeats.set(100, { tableId: 'TA', seatIndex: 0, playerName: 'a0', chips: 1, sittingOut: false, expiresAt: Date.now() + 600_000, handsRemaining: 20, tournament: true, playerId: 'a0' });
    await hands(w, 'TA', 2);
    expect(w.tp('a0').sitOutHands).toBe(8);
    const s2 = w.mkSocket('S-back2', 100);
    expect(w.m.restoreSeatReservation(s2, 100, 'test')).toMatchObject({ outcome: 'restored' });
    expect(w.tp('a0').sitOutHands).toBe(8);
  });

  it('the count survives a table BREAK (the stack moves under the same playerId) and keeps counting at the new table', async () => {
    const w = world({ layout: { TA: field('a', 2, 20000, 100), TB: field('b', 3, 20000, 200) } });
    w.seatEveryoneExcept('a0');
    await hands(w, 'TA', 4);
    expect(w.tp('a0').sitOutHands).toBe(4);
    // a1 busts at TA: 4 alive fit one table → TA breaks into TB (the real rebalance).
    const TA = w.tables.get('TA')!;
    TA.seats[1].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', []);
    await flush();
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    const at = w.seatOf('a0')!;
    expect(at.tableId).toBe('TB');
    expect(w.tp('a0').sitOutHands).toBe(4);
    await w.playHand('TB');
    expect(w.tp('a0').sitOutHands).toBe(5);
  });

  it('AI seats are never counted; a busted seat is never counted', async () => {
    const layout = { TA: [{ pid: 'bot', name: 'Bot', stack: 20000, ai: true }, ...field('a', 2, 20000, 100)] };
    const w = world({ layout });
    w.seatEveryoneExcept();
    await hands(w, 'TA', 4);
    expect(w.tp('bot').sitOutHands ?? 0).toBe(0);
  });

  it('a re-entry starts a fresh run (reinstateForReentry clears the count, the warning and the reason) but KEEPS playedAHand (2026-11-26)', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    const p = w.tp('a0');
    Object.assign(p, { sitOutHands: 12, sitOutWarned: true, sitOutLastHand: 'TA:9', playedAHand: true, removedFor: 'sat_out_limit', removedSatOutHands: 30 });
    w.tm.eliminatePlayer(w.tid, 'a0');
    expect(w.tm.reinstateForReentry(w.tid, 'a0', 20000)).toBe(true);
    expect(p).not.toHaveProperty('sitOutHands');
    expect(p).not.toHaveProperty('sitOutWarned');
    expect(p).not.toHaveProperty('sitOutLastHand');
    expect(p).not.toHaveProperty('removedFor');
    expect(p.playedAHand).toBe(true);                   // he played: no league first hour on the new entry
    // The other un-elimination path (index.ts's re-entry fallback) calls clearAwayStreak directly: same.
    p.eliminated = true;
    clearAwayStreak(p);
    expect(p.playedAHand).toBe(true);
  });

  it('a CASH table (no capture) counts nothing', () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    const t = w.tables.get('TA')!;
    w.tournamentTables.delete('TA');
    expect(t.startNewHand()).toBe(true);
    while (t.isHandInProgress()) w.m.autoActForSeat('TA', t, t.activeSeatIndex, 'away');
    w.m.awayStreakAtHandEnd('TA', t, null);
    expect(w.tp('a0').sitOutHands ?? 0).toBe(0);
  });
});

describe('the 3-hand warning', () => {
  it('ONCE per run, at 3, to every live socket signed in as him (lobby + another tab); a reset starts a new run', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    const lobby = w.mkSocket('L1', 100);
    const tab = w.mkSocket('L2', 100);
    const stranger = w.mkSocket('X', 999);
    await hands(w, 'TA', 2);
    expect(evs(lobby, 'tournamentSitOutWarning')).toEqual([]);
    await w.playHand('TA');
    const expected = {
      tournamentId: w.tid, tableId: 'TA', handsSatOut: 3, handsLimit: 30, handsLeft: 27, protectedUntil: null,
      message: 'You have sat out 3 hands in a row. Come back within 27 hands or you will be removed from the tournament.',
    };
    expect(evs(lobby, 'tournamentSitOutWarning')).toEqual([expected]);
    expect(evs(tab, 'tournamentSitOutWarning')).toEqual([expected]);
    expect(evs(stranger, 'tournamentSitOutWarning')).toEqual([]);
    await hands(w, 'TA', 3);
    expect(evs(lobby, 'tournamentSitOutWarning')).toHaveLength(1);
    expect(w.audits.filter((a) => a.action === 'TOURNAMENT_SIT_OUT_WARNED')).toHaveLength(1);
    expect(w.logs.some((l) => l.includes('"event":"tournament_sit_out_warned"'))).toBe(true);
    // A reset (I'm back) and three more hands: a new run, a new warning.
    w.m.awayStreakResetAt('TA', 0, 'back');            // no session at the seat: the helper still ends his run
    await hands(w, 'TA', 3);
    expect(evs(lobby, 'tournamentSitOutWarning')).toHaveLength(2);
  });

  it('a protected league entrant (no hand played yet) is told the late-entry wording (protectedUntil set)', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    const until = Date.now() + 3600_000;
    expect(w.m.markLeagueFirstHour(w.tid, until)).toBe(3);   // nobody has played a hand yet
    const lobby = w.mkSocket('L1', 100);
    await hands(w, 'TA', 3);
    expect(evs(lobby, 'tournamentSitOutWarning')).toEqual([expect.objectContaining({
      handsSatOut: 3, protectedUntil: until,
      message: 'You have sat out 3 hands in a row. If you are still away when late entry closes, you will be removed from the tournament.',
    })]);
    expect(evs(lobby, 'tournamentSitOutWarning')[0]).toMatchObject({ handsLimit: 20, handsLeft: 17 });   // 2026-12-31 — the league's number
    expect(w.m.awayStreakViewOf(w.tid, w.tables.get('TA'), 0)).toEqual({ handsSatOut: 3, handsLimit: 20, handsLeft: 17, protectedUntil: until });
    expect(w.m.awayStreakViewOf(w.tid, w.tables.get('TA'), 1)).toBeNull();   // nobody's run at a played seat
  });
});

/** Bring `pid` (away) to `n` hands sat out without dealing 30 real hands. */
function preCount(w: World, pid: string, n: number) {
  Object.assign(w.tp(pid), { sitOutHands: n, sitOutWarned: n >= 3 });
}

describe('the removal at 30 — as if busted, at the hand end, through the bust check', () => {
  it('the 30th hand: removed at its end — place alive+1, NOT disqualified, seat dead (0 chips, eliminated), no bounty, the rebalance runs, every notice says why', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100), TB: field('b', 3, 20000, 200) }, config: { isBounty: true, bountyAmount: 500 } });
    w.seatEveryoneExcept('a0');
    const lobby = w.mkSocket('L1', 100);
    preCount(w, 'a0', LIMIT - 1);
    const TA = w.tables.get('TA')!;
    await w.playHand('TA');
    const p = w.tp('a0');
    expect(p).toMatchObject({ eliminated: true, finishPosition: 6, removedFor: 'sat_out_limit' });
    expect(p.disqualified).toBeUndefined();
    const t = w.tm.getTournament(w.tid)!;
    expect(t.players.reduce((n, x) => n + x.bounties, 0)).toBe(0);         // nobody collects a bounty
    // His seat is dead: 0 chips, eliminated (his chips left play).
    expect({ chips: TA.seats[0].chipCount, eliminated: TA.seats[0].eliminated, pid: TA.seats[0].playerId }).toEqual({ chips: 0, eliminated: true, pid: 'a0' });
    // The rebalance ran at once: 5 alive fit one table, TA broke into TB.
    expect(t.tableIds).toEqual(['TB']);
    // His own socket: the plain notice WITH the reason; the room copy too.
    expect(evs(lobby, 'playerEliminated')).toEqual([{ tournamentId: w.tid, playerId: 'a0', playerName: 'a0', position: 6, reason: 'sat_out_limit', handsSatOut: 30 }]);
    const room = w.roomEmits.filter(([, ev, d]) => ev === 'playerEliminated' && d.reason === 'sat_out_limit');
    expect(room.length).toBeGreaterThan(0);
    expect(room[0][2]).toMatchObject({ position: 6, reason: 'sat_out_limit', handsSatOut: 30 });
    expect(room[0][2].eliminatorId).toBeUndefined();
    // Durable record + log + health.
    expect(w.audits.filter((a) => a.action === 'TOURNAMENT_SIT_OUT_REMOVED').map((a) => a.d)).toEqual([expect.objectContaining({
      tournamentId: w.tid, tableId: 'TA', playerId: 'a0', place: 6, placeFinal: true, handsSatOut: 30,
    })]);
    expect(w.logs.some((l) => l.includes('"event":"tournament_sit_out_removed"'))).toBe(true);
    expect(w.m.awayStreakStats.removed).toBe(1);
    // He kept his place: the event plays out and a0 is 6th, paid as a 6th (not dropped as disqualified).
    for (const x of [...t.players]) if (!x.eliminated && x.playerId !== 'b0') w.tm.eliminatePlayer(w.tid, x.playerId);
    expect(t.status).toBe('finished');
    expect(t.players.map((x) => x.finishPosition).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(w.tp('a0').finishPosition).toBe(6);
  });

  it('CONTROL: without the removal in the bust check, the 30th hand leaves him alive with his chips', async () => {
    const helpers = P.helpers.replace(
      '  const removedNow: Set<number> = check?.awayLimitSeats && check.awayLimitSeats.size > 0',
      '  const removedNow: Set<number> = false',
    );
    expect(helpers).not.toBe(P.helpers);
    const w = world({ layout: { TA: field('a', 3, 20000, 100) }, over: { helpers } });
    w.seatEveryoneExcept('a0');
    preCount(w, 'a0', LIMIT - 1);
    await w.playHand('TA');
    expect(w.tp('a0').eliminated).toBe(false);
    expect(w.seatOf('a0')!.seat.chipCount).toBeGreaterThan(0);
  });

  it('the table does NOT deal again before the check removed him (the deal waits for the pending capture)', async () => {
    const gate = deferred();
    const noop = () => undefined;
    const progressionManager = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => {
        if (k === 'getClientProgress') return () => ({ hydrated: true, xp: 0, level: 1, achievements: [] });
        if (k === 'getProgress') return () => ({});
        return noop;
      },
    });
    const w = world({
      layout: { TA: field('a', 3, 20000, 100) },
      scope: {
        progressionManager, sendProgressToPlayer: noop, saveProgress: async () => true, tickScratchProgress: async () => false, pushActivity: noop,
        mergeUserStats: async () => { await gate.p; },
      },
    });
    w.seatEveryoneExcept('a0');
    preCount(w, 'a0', LIMIT - 1);
    const t = w.tables.get('TA')!;
    expect(t.startNewHand()).toBe(true);
    for (let g = 0; g < 300 && t.isHandInProgress(); g++) {
      const a = t.activeSeatIndex;
      if (!w.m.seatHasPlayingSession('TA', a)) w.m.autoActForSeat('TA', t, a, 'away');
      else if (!t.playerCheck(a)) t.playerFold(a);
    }
    const hand = t.handNumber;
    await flush();
    expect(w.m.tournamentBustChecksPending.get('TA')?.get(hand)?.awayLimitSeats?.get(0)).toBe('a0');
    w.m.autoStartNextHand('TA');
    expect(t.handNumber).toBe(hand);                                          // held for the bust check
    expect(w.tp('a0').eliminated).toBe(false);
    gate.resolve();
    await w.pending.get('TA');
    await flush();
    expect(w.tp('a0').eliminated).toBe(true);
    expect(t.handNumber).toBe(hand);
  });

  it('never MID-HAND: a (late) check that runs while the next hand is in progress skips him; he is removed at THAT hand\'s end', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    preCount(w, 'a0', LIMIT);
    const t = w.tables.get('TA')!;
    expect(t.startNewHand()).toBe(true);                    // a hand in progress
    const stack = t.seats[0].chipCount;
    const late = {
      handNumber: t.handNumber - 1, capturedAt: Date.now() - 30_000, orderedWinnerIds: [], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 20000], [1, 20000], [2, 20000]]), bustedThisHand: new Map(), awayLimitSeats: new Map([[0, 'a0']]),
    };
    w.m.runTournamentBustCheck('TA', t, late, 'deal_guard_stale');
    expect(w.tp('a0').eliminated).toBe(false);
    expect(t.seats[0].chipCount).toBe(stack);
    expect(w.logs.some((l) => l.includes('"skip":"hand_in_progress"'))).toBe(true);
    // The hand plays out (he is still away): its own hand end removes him.
    await w.playHand('TA', undefined, { deal: false });
    expect(w.tp('a0').sitOutHands).toBe(LIMIT + 1);
    expect(w.tp('a0')).toMatchObject({ eliminated: true, removedFor: 'sat_out_limit' });
  });

  it('never TWICE: at 30 on the very hand he busts, he is busted ONCE (by the pot winner), not removed', async () => {
    const w = world({ layout: { TA: field('a', 2, 20000, 100), TB: field('b', 2, 20000, 200) } });
    w.seatEveryoneExcept('a0');
    preCount(w, 'a0', LIMIT - 1);
    const t = w.tables.get('TA')!;
    // a0 is all-in for his whole stack and loses: simulate a finished hand (0 chips, a1 won).
    t.seats[0].holeCards = [{ rank: 2, suit: 0 }, { rank: 7, suit: 1 }] as any;
    t.seats[1].holeCards = [{ rank: 14, suit: 0 }, { rank: 14, suit: 1 }] as any;
    t.seats[0].chipCount = 0;
    t.seats[1].chipCount = 40000;
    (t as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 1, amount: 20000 }]);
    await flush();
    expect(w.tp('a0')).toMatchObject({ eliminated: true });
    expect(w.tp('a0').removedFor).toBeUndefined();
    expect(w.tm.getTournament(w.tid)!.eliminationOrder.filter((x) => x === 'a0')).toHaveLength(1);
  });

  it('two removed on the SAME hand with EQUAL pre-hand stacks TIE (as same-hand busts); a bigger pre-hand stack finishes better', async () => {
    const w = world({ layout: { TA: [...field('a', 2, 20000, 100), ...field('c', 2, 20000, 300)], TB: field('b', 2, 20000, 200) } });
    const TA = w.tables.get('TA')!;
    // TA: a0, a1 away (equal stacks); c0, c1 present. TB: b0, b1 present.
    w.seatEveryoneExcept('a0', 'a1');
    preCount(w, 'a0', LIMIT - 1);
    preCount(w, 'a1', LIMIT - 1);
    // Both start the hand with 20000 (PokerTable.startChips: the stacks BEFORE blinds / antes).
    await w.playHand('TA');
    expect([TA.startChips.get(0), TA.startChips.get(1)]).toEqual([20000, 20000]);
    const a0 = w.tp('a0');
    const a1 = w.tp('a1');
    expect([a0.eliminated, a1.eliminated]).toEqual([true, true]);
    expect([a0.finishPosition, a1.finishPosition].sort()).toEqual([5, 6]);
    expect(a0.tieGroup).toBeDefined();
    expect(a0.tieGroup).toBe(a1.tieGroup);
  });

  it('equal pre-hand stacks of two removals on one hand → one tie group (direct capture)', () => {
    const w = world({ layout: { TA: [...field('a', 2, 20000, 100), ...field('c', 2, 20000, 300)], TB: field('b', 2, 20000, 200) } });
    w.seatEveryoneExcept('a0', 'a1');
    const TA = w.tables.get('TA')!;
    preCount(w, 'a0', LIMIT);
    preCount(w, 'a1', LIMIT);
    const c = {
      handNumber: 7, capturedAt: Date.now(), orderedWinnerIds: ['c0'], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 18000], [1, 18000], [2, 20000], [3, 20000]]), bustedThisHand: new Map(),
      awayLimitSeats: new Map([[0, 'a0'], [1, 'a1']]),
    };
    w.m.runTournamentBustCheck('TA', TA, c, 'test');
    const a0 = w.tp('a0');
    const a1 = w.tp('a1');
    expect([a0.eliminated, a1.eliminated]).toEqual([true, true]);
    expect(a0.tieGroup).toBeDefined();
    expect(a0.tieGroup).toBe(a1.tieGroup);
    expect([a0.finishPosition, a1.finishPosition].sort()).toEqual([5, 6]);
    // CONTROL: without the removal in the tie grouping, they are ordered by seat number only.
    const helpers = P.helpers.replace(
      "      if (!s || (check.bustedThisHand.get(i) !== s.playerId && !removedNow.has(i))) continue;   // + this hand's removals (2026-11-25)",
      '      if (!s || check.bustedThisHand.get(i) !== s.playerId) continue;',
    );
    expect(helpers).not.toBe(P.helpers);
    const w2 = world({ layout: { TA: [...field('a', 2, 20000, 100), ...field('c', 2, 20000, 300)], TB: field('b', 2, 20000, 200) }, over: { helpers } });
    w2.seatEveryoneExcept('a0', 'a1');
    preCount(w2, 'a0', LIMIT);
    preCount(w2, 'a1', LIMIT);
    w2.m.runTournamentBustCheck('TA', w2.tables.get('TA'), { ...c, ran: false, awayLimitSeats: new Map([[0, 'a0'], [1, 'a1']]) }, 'test');
    expect(w2.tp('a0').tieGroup).toBeUndefined();
  });

  it('a removal and a BUST on the same hand are ordered together by pre-hand stack (the bigger stack finishes better)', () => {
    const w = world({ layout: { TA: [...field('a', 2, 20000, 100), ...field('c', 2, 20000, 300)], TB: field('b', 2, 20000, 200) } });
    w.seatEveryoneExcept('a0');
    const TA = w.tables.get('TA')!;
    preCount(w, 'a0', LIMIT);
    TA.seats[1].chipCount = 0;                               // a1 busted this hand (pre-hand 30000)
    const c = {
      handNumber: 3, capturedAt: Date.now(), orderedWinnerIds: ['c0'], eliminatorBySeat: new Map([[1, 'c0']]), ran: false,
      startChips: new Map([[0, 12000], [1, 30000], [2, 20000], [3, 20000]]), bustedThisHand: new Map([[1, 'a1']]),
      awayLimitSeats: new Map([[0, 'a0']]),
    };
    w.m.runTournamentBustCheck('TA', TA, c, 'test');
    expect(w.tp('a0').finishPosition).toBe(6);              // the smaller pre-hand stack: worse
    expect(w.tp('a1').finishPosition).toBe(5);
  });

  it('an I\'m back (or an action) during the hand-end awaits CANCELS the removal; nobody playing the seat NOW is required', () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    const TA = w.tables.get('TA')!;
    preCount(w, 'a0', LIMIT);
    const mk = () => ({
      handNumber: 4, capturedAt: Date.now(), orderedWinnerIds: [], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 20000], [1, 20000], [2, 20000]]), bustedThisHand: new Map(), awayLimitSeats: new Map([[0, 'a0']]),
    });
    w.m.awayStreakResetAt('TA', 0, 'back');
    w.m.runTournamentBustCheck('TA', TA, mk(), 'test');
    expect(w.tp('a0').eliminated).toBe(false);
    // A restore (a sign-in) during the awaits: he plays the seat now — not removed now (counted on).
    preCount(w, 'a0', LIMIT);
    w.seatLive('S-a0', 'TA', 0);
    w.m.runTournamentBustCheck('TA', TA, mk(), 'test');
    expect(w.tp('a0').eliminated).toBe(false);
    expect(w.logs.filter((l) => l.includes('tournament_sit_out_removal_skipped')).map((l) => JSON.parse(l.slice(l.indexOf('{'))).skip)).toEqual(['back', 'playing']);
  });

  it('heads-up, BOTH at 30 on one hand: never the last one standing — the smaller stack is removed, the other WINS', () => {
    const w = world({ layout: { TA: field('a', 2, 20000, 100) } });
    const TA = w.tables.get('TA')!;
    preCount(w, 'a0', LIMIT);
    preCount(w, 'a1', LIMIT);
    TA.seats[0].chipCount = 15000;
    TA.seats[1].chipCount = 25000;
    const c = {
      handNumber: 50, capturedAt: Date.now(), orderedWinnerIds: [], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 15000], [1, 25000]]), bustedThisHand: new Map(), awayLimitSeats: new Map([[0, 'a0'], [1, 'a1']]),
    };
    w.m.runTournamentBustCheck('TA', TA, c, 'test');
    const t = w.tm.getTournament(w.tid)!;
    expect(t.status).toBe('finished');
    expect(w.tp('a0').finishPosition).toBe(2);
    expect(w.tp('a1').finishPosition).toBe(1);
    expect(w.tp('a1').removedFor).toBeUndefined();
    expect(TA.seats[1].chipCount).toBe(25000);
  });

  it('a removal during an engaged HAND-FOR-HAND round is one of the round\'s busts: placed at the settle by starting stack, told then (with the reason)', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100), TB: field('b', 3, 20000, 200) } });
    w.seatEveryoneExcept('a0');
    const lobby = w.mkSocket('L1', 100);
    const TA = w.tables.get('TA')!;
    const TB = w.tables.get('TB')!;
    const st: any = {
      tournamentId: w.tid, qualifierId: null, engagedAt: Date.now(), rounds: 1,
      round: { no: 1, order: ['TA', 'TB'], base: new Map([['TA', 6], ['TB', 8]]), attempted: new Set(), startedAt: Date.now(), busts: [] },
      held: new Set(), heldSince: null, watchdog: null, progress: new Map(), extendedRound: null,
    };
    w.m.handForHandStates.set(w.tid, st);
    preCount(w, 'a0', LIMIT);
    // TB's round hand (9): b1 busts first (pre-hand 15000) → provisional 6th.
    TB.seats[1].chipCount = 0;
    w.m.runTournamentBustCheck('TB', TB, {
      handNumber: 9, capturedAt: Date.now(), orderedWinnerIds: ['b0'], eliminatorBySeat: new Map([[1, 'b0']]), ran: false,
      startChips: new Map([[0, 20000], [1, 15000], [2, 20000]]), bustedThisHand: new Map([[1, 'b1']]),
    }, 'test');
    expect(w.tp('b1').finishPosition).toBe(6);
    // TA's round hand (7), checked later: a0 removed (pre-hand 9000) → provisional 5th.
    TA.seats[0].chipCount = 9000;
    w.m.runTournamentBustCheck('TA', TA, {
      handNumber: 7, capturedAt: Date.now(), orderedWinnerIds: [], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 9000], [1, 20000], [2, 20000]]), bustedThisHand: new Map(), awayLimitSeats: new Map([[0, 'a0']]),
    }, 'test');
    expect(w.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 5 });
    expect(st.round.busts.map((b: any) => b.playerId)).toEqual(['b1', 'a0']);
    expect(evs(lobby, 'playerEliminated')).toEqual([]);                     // quiet until the settle
    w.m.placeAndTellHandForHandBusts(st);
    // Re-placed with the round's busts by starting stack: the smaller (a0, 9000) takes the worse place.
    expect(w.tp('a0').finishPosition).toBe(6);
    expect(w.tp('b1').finishPosition).toBe(5);
    expect(evs(lobby, 'playerEliminated')).toEqual([expect.objectContaining({ playerId: 'a0', position: 6, reason: 'sat_out_limit', handsSatOut: 30 })]);
    const roomA0 = w.roomEmits.filter(([, ev, d]) => ev === 'playerEliminated' && d.handForHand && d.reason === 'sat_out_limit');
    expect(roomA0.length).toBeGreaterThan(0);
    expect(w.audits.find((a) => a.action === 'TOURNAMENT_SIT_OUT_REMOVED')!.d).toMatchObject({ placeFinal: false });
  });
});

describe('a removed player nobody could tell: one notice at his next sign-in', () => {
  it('qualifier / league (outside the durable results): told ONCE at sign-in with the reason; a non-qualifier event queues nothing (its durable result tells him)', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100), TB: field('b', 3, 20000, 200) } });
    w.seatEveryoneExcept('a0');
    preCount(w, 'a0', LIMIT - 1);
    await w.playHand('TA');
    expect(w.tp('a0').eliminated).toBe(true);
    expect(w.m.removalSignInNotices.size).toBe(1);
    const s = w.mkSocket('S-signin', 100);
    w.m.tellKeptTournamentSeats(s, w.authSessions.get('S-signin'), 'voluntary', 'oauthLogin');
    expect(evs(s, 'playerEliminated')).toEqual([expect.objectContaining({
      tournamentId: w.tid, playerId: 'a0', position: 6, atSignIn: true, reason: 'sat_out_limit', handsSatOut: 30,
    })]);
    w.m.tellKeptTournamentSeats(s, w.authSessions.get('S-signin'), 'voluntary', 'oauthLogin');
    expect(evs(s, 'playerEliminated')).toHaveLength(1);                      // once
    const w2 = world({ layout: { TA: field('a', 3, 20000, 100), TB: field('b', 3, 20000, 200) }, scope: { tournamentResultsInScope: () => true } });
    w2.seatEveryoneExcept('a0');
    preCount(w2, 'a0', LIMIT - 1);
    await w2.playHand('TA');
    expect(w2.tp('a0').eliminated).toBe(true);
    expect(w2.m.removalSignInNotices.size).toBe(0);
  });
});

describe('a non-qualifier event: its durable untold result tells him at sign-in, now with the reason', () => {
  it('tellUnseenTournamentResults adds reason / handsSatOut for a removed entrant still known here (running and finished)', async () => {
    const tm = new TournamentManager();
    const tid = tm.createTournament({ name: 'Cup', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: [{ sb: SB, bb: BB, ante: 0, duration: 600 }] } as any);
    for (let i = 0; i < 3; i++) tm.registerPlayer(tid, `user-${i}`, `P${i}`, `s${i}`, i + 1);
    tm.startTournament(tid);
    Object.assign(tm.getTournament(tid)!.players[0], { removedFor: 'sat_out_limit', removedSatOutHands: 30 });
    tm.eliminatePlayer(tid, 'user-0');
    const rows = [
      { tournamentId: tid, playerId: 'user-0', playerName: 'P0', place: 3, prize: 0, name: 'Cup', status: 'running' },
      { tournamentId: tid, playerId: 'user-1', playerName: 'P1', place: 9, prize: 0, name: 'Cup', status: 'finished' },
    ];
    const emitted: Array<[string, any]> = [];
    const socket: any = { id: 'S1', connected: true, emit: (ev: string, d: any) => emitted.push([ev, d]) };
    const auth = { userId: 1, masterUserId: 'm-1' };
    const { exports: m } = load(fnSrc('function removalNoticeFields(') + fnSrc('function tellUnseenTournamentResults('), {
      tournamentResults: { unseenFor: async () => rows, markTold: async () => {} },
      tournamentManager: tm, authSessions: new Map([['S1', auth]]), console: { log() {}, warn() {}, error() {} },
    }, '{ tellUnseenTournamentResults }');
    m.tellUnseenTournamentResults(socket, auth, null);
    await flush();
    expect(emitted).toEqual([
      ['playerEliminated', { tournamentId: tid, playerId: 'user-0', playerName: 'P0', position: 3, atSignIn: true, reason: 'sat_out_limit', handsSatOut: 30 }],
      ['tournamentFinishedForEntrant', { tournamentId: tid, position: 9, tournamentName: 'Cup', atSignIn: true }],   // not removed: no reason
    ]);
    const t = tm.getTournament(tid)!;
    if (t.blindTimer) clearTimeout(t.blindTimer);
  });
});

describe('the Online League first hour: protected until he plays a hand, removed at the first hand end after it', () => {
  it('seated absent at the start: hands count, never removed before lateRegUntil; removed at the first hand end after it (health removedProtectedAfterHour)', async () => {
    const w = world({ layout: { TA: field('a', 3, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    let now = Date.parse('2026-11-26T01:00:00.000Z');           // 6:00 PM MT
    const until = now + 60 * 60_000;                            // 7:00 PM MT
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(w.m.markLeagueFirstHour(w.tid, until)).toBe(3);   // the whole night: nobody has played a hand yet
      expect(w.tm.getTournament(w.tid)!.leagueFirstHourUntil).toBe(until);
      preCount(w, 'a0', LIMIT + 5);
      now = until - 1000;
      await w.playHand('TA');
      expect(w.tp('a0').eliminated).toBe(false);
      expect(w.tp('a0').sitOutHands).toBe(LIMIT + 6);            // still counting
      expect(w.m.awayStreakStats.protectedHands).toBe(1);
      now = until + 1000;
      await w.playHand('TA');
      expect(w.tp('a0').eliminated).toBe(true);
      expect(w.tp('a0').removedFor).toBe('sat_out_limit');
      expect(w.m.awayStreakStats.removedProtectedAfterHour).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  // Review fix (2026-11-26) — the owner's order: "if still away then, removed at the first hand end
  // after lateRegUntil". The removal used to wait for 30 as well: a no-show at 22 hands at 7:00 PM
  // stayed in, blinded, until about his 30th hand — against his own warning ("If you are still away
  // when late entry closes, you will be removed") and the client's noShow line (never sent).
  const SIX_PM_MT = Date.parse('2026-11-26T01:00:00.000Z');          // 6:00 PM MT
  const noShowNight = (over?: Partial<typeof P>) => {
    const w = world({ layout: { TA: field('a', 4, 20000, 100) }, over });
    w.seatEveryoneExcept('a0');                                   // a1 is HERE at the start: not a no-show
    return w;
  };

  it('a no-show still away when late entry closes is removed at the FIRST hand end after it at ANY count (12 here): noShow: true, his real count, next place', async () => {
    const w = noShowNight();
    let now = SIX_PM_MT;
    const until = now + 60 * 60_000;                              // 7:00 PM MT
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(w.m.markLeagueFirstHour(w.tid, until)).toBe(4);
      await w.playHand('TA');                                     // 6:00 PM: a1..a3 PLAY a hand, a0 is away
      expect(w.tp('a1').playedAHand).toBe(true);
      w.playerSessions.delete('S-a1');                            // a1 leaves AFTER playing a hand: away, NOT protected
      const lobby = w.mkSocket('L1', 100);
      preCount(w, 'a0', 11);
      preCount(w, 'a1', 11);
      now = until - 1000;
      await w.playHand('TA');
      expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 12 });
      // Before 7:00 PM his view is protected; after it, he goes at THIS hand's end: 1 left.
      expect(w.m.awayStreakViewOf(w.tid, w.tables.get('TA'), 0)).toEqual({ handsSatOut: 12, handsLimit: 20, handsLeft: 8, protectedUntil: until });
      now = until + 1000;
      expect(w.m.awayStreakViewOf(w.tid, w.tables.get('TA'), 0)).toEqual({ handsSatOut: 12, handsLimit: 20, handsLeft: 1, protectedUntil: null });
      await w.playHand('TA');
      expect(w.tp('a0')).toMatchObject({
        eliminated: true, finishPosition: 4, sitOutHands: 13, removedFor: 'sat_out_limit', removedSatOutHands: 13, removedNoShow: true,
      });
      expect(w.tp('a0').disqualified).toBeUndefined();
      // a1 (away, played a hand: no first hour, 13) is NOT touched by the no-show rule: he still has 7 hands.
      expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 13 });
      expect(w.tp('a1').removedNoShow).toBeUndefined();
      expect(evs(lobby, 'playerEliminated')).toEqual([{
        tournamentId: w.tid, playerId: 'a0', playerName: 'a0', position: 4, reason: 'sat_out_limit', handsSatOut: 13, noShow: true,
      }]);
      // The room copy (TournamentManager's, its player id masked for the room) carries the flag too.
      const room = w.roomEmits.filter(([, ev, d]) => ev === 'playerEliminated' && d.reason === 'sat_out_limit');
      expect(room).toHaveLength(1);
      expect(room[0][2]).toMatchObject({ position: 4, reason: 'sat_out_limit', handsSatOut: 13, noShow: true });
      expect(w.audits.find((a) => a.action === 'TOURNAMENT_SIT_OUT_REMOVED')!.d).toMatchObject({ playerId: 'a0', place: 4, noShow: true, handsSatOut: 13 });
      expect(w.m.awayStreakStats.removedProtectedAfterHour).toBe(1);
      // A re-entry clears the no-show reason with the rest.
      expect(w.tm.reinstateForReentry(w.tid, 'a0', 20000)).toBe(true);
      expect(w.tp('a0')).not.toHaveProperty('removedNoShow');
    } finally {
      spy.mockRestore();
    }
  });

  it('CONTROL: with the pre-fix hand-end rule (the full count needed) the same no-show stays in after 7:00 PM, blinded', async () => {
    const old = P.absentClock.replace(
      '      if (tp.sitOutHands < limit && !noShowDue) {',
      '      if (tp.sitOutHands < limit) {',
    );
    expect(old).not.toBe(P.absentClock);
    const w = noShowNight({ absentClock: old });
    let now = SIX_PM_MT;
    const until = now + 60 * 60_000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(w.m.markLeagueFirstHour(w.tid, until)).toBe(4);
      preCount(w, 'a0', 11);
      now = until + 1000;
      await w.playHand('TA');
      expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 12 });
    } finally {
      spy.mockRestore();
    }
  });

  it('the bust check re-checks the same rule: a due entrant (never there, past 7:00 PM) at 10 is removed; one who PLAYED a hand or was THERE meanwhile is skipped as back, one a sign-in plays NOW as playing; CONTROL: the pre-fix re-check skipped the due one', () => {
    const mk = () => ({
      handNumber: 4, capturedAt: Date.now(), orderedWinnerIds: [], eliminatorBySeat: new Map(), ran: false,
      startChips: new Map([[0, 20000], [1, 20000], [2, 20000], [3, 20000]]), bustedThisHand: new Map(), awayLimitSeats: new Map([[0, 'a0']]),
    });
    const due = (w: World) => {
      w.tm.getTournament(w.tid)!.leagueFirstHourUntil = Date.now() - 1000;   // the league night's first hour is over
      Object.assign(w.tp('a0'), { sitOutHands: 10, sitOutWarned: true });    // no hand played (playedAHand unset)
    };
    const w = noShowNight();
    due(w);
    w.m.runTournamentBustCheck('TA', w.tables.get('TA'), mk(), 'test');
    expect(w.tp('a0')).toMatchObject({ eliminated: true, removedNoShow: true, removedSatOutHands: 10 });
    // He PLAYED a hand (the flag a played hand end sets): not removed at 10.
    const w2 = noShowNight();
    due(w2);
    w2.tp('a0').playedAHand = true;
    w2.m.runTournamentBustCheck('TA', w2.tables.get('TA'), mk(), 'test');
    expect(w2.tp('a0').eliminated).toBe(false);
    expect(w2.logs.some((l) => l.includes('"skip":"back"'))).toBe(true);
    // 2026-12-31 — he was there during the hand-end awaits (I'm back) and is gone again: 10 is not 20.
    const w2a = noShowNight();
    due(w2a);
    w2a.tp('a0').seenSinceStart = true;
    w2a.m.runTournamentBustCheck('TA', w2a.tables.get('TA'), mk(), 'test');
    expect(w2a.tp('a0').eliminated).toBe(false);
    expect(w2a.logs.some((l) => l.includes('"skip":"back"'))).toBe(true);
    // … but at the league's limit he goes, whatever else (his real number, not a no-show).
    const w2c = noShowNight();
    due(w2c);
    Object.assign(w2c.tp('a0'), { seenSinceStart: true, sitOutHands: 27 });
    w2c.m.runTournamentBustCheck('TA', w2c.tables.get('TA'), mk(), 'test');
    expect(w2c.tp('a0')).toMatchObject({ eliminated: true, removedSatOutHands: 27 });
    expect(w2c.tp('a0').removedNoShow).toBeUndefined();
    // A sign-in during the hand-end awaits put a session on his seat: he is not away now.
    const w2b = noShowNight();
    due(w2b);
    w2b.seatLive('S-a0', 'TA', 0);
    w2b.m.runTournamentBustCheck('TA', w2b.tables.get('TA'), mk(), 'test');
    expect(w2b.tp('a0').eliminated).toBe(false);
    expect(w2b.logs.some((l) => l.includes('"skip":"playing"'))).toBe(true);
    // CONTROL: the pre-fix re-check.
    const helpers = P.helpers.replace(
      '    else if ((tp.sitOutHands || 0) < limit && !awayStreakNoShowDue(t, tp, now)) skip = \'back\';',
      '    else if ((tp.sitOutHands || 0) < limit) skip = \'back\';',
    );
    expect(helpers).not.toBe(P.helpers);
    const w3 = noShowNight({ helpers });
    due(w3);
    w3.m.runTournamentBustCheck('TA', w3.tables.get('TA'), mk(), 'test');
    expect(w3.tp('a0').eliminated).toBe(false);
  });

  it('a no-show whose 3rd hand ends after 7:00 PM is removed WITHOUT a "come back within 27 hands" warning first (CONTROL: the warning went out)', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const w = noShowNight(over);
      let now = SIX_PM_MT;
      const until = now + 60 * 60_000;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        w.m.markLeagueFirstHour(w.tid, until);
        const lobby = w.mkSocket('L1', 100);
        preCount(w, 'a0', 2);
        now = until + 1000;
        await w.playHand('TA');
        return { w, warned: evs(lobby, 'tournamentSitOutWarning') };
      } finally {
        spy.mockRestore();
      }
    };
    const fixed = await run();
    expect(fixed.w.tp('a0')).toMatchObject({ eliminated: true, removedNoShow: true, removedSatOutHands: 3 });
    expect(fixed.warned).toEqual([]);
    const old = P.absentClock.replace(
      '!tp.sitOutWarned && !noShowDue) awayStreakWarn(',
      '!tp.sitOutWarned) awayStreakWarn(',
    );
    expect(old).not.toBe(P.absentClock);
    const ctl = await run({ absentClock: old });
    expect(ctl.warned).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------------
  // 2026-11-26 (owner 2026-11-25 ~11:15 PM MT, replaces the "never arrived" rule): "A player who is
  // seated before 6 and then leaves before never played a hand so they should get the 1st hour to
  // play a hand." The first hour belongs to EVERY entrant who has NOT PLAYED A HAND yet in the event
  // (a hand end dealt in at his live seat with a voluntary action, or a session PLAYING the seat).
  // runNight: 4 entrants at TA, everyone at his seat but a0 (never came: away at the start); the
  // league start marks the night (markLeagueFirstHour, 7:00 PM); `pid` (a1 unless named) is brought
  // to one hand under the limit (2026-12-31: 19 of 20 on a league night, 29 of 30 on a weekly); the
  // next one ends at 6:20 PM (inside the first hour); then one hand ends at 7:00:01 PM (the first
  // hand end after it).
  // CONTROL `previous` = the PREVIOUS rule (039757f): a per-ENTRY mark (sitOutProtectedUntil) on
  // the start's NAMED "never arrived" no-shows only (marked here as the start named them), ended
  // by a sign-in restore or by a played / acted hand. tests/r2Qualifiers.test.ts E7e / E7f run the
  // REAL starts.
  // ---------------------------------------------------------------------------------------------
  const MIN = 60_000;
  const SEVEN_PM_MT = SIX_PM_MT + 60 * MIN;
  const MARK_PLAYED = '      if (acted || played) tp.playedAHand = true;';
  const previousRule = (): Partial<typeof P> => {
    const firstHour = fnSrc('function awayStreakFirstHourUntil(');
    const returned = '  tournamentSeatKeep.returned++;\n';
    expect(P.absentClock).toContain(firstHour);
    expect(P.absentClock).toContain(MARK_PLAYED);
    expect(P.seatKeep.split(returned).length).toBe(2);
    return {
      absentClock: P.absentClock
        .replace(firstHour, "function awayStreakFirstHourUntil(t, tp) {\n  return typeof tp.sitOutProtectedUntil === 'number' ? tp.sitOutProtectedUntil : null;\n}\n")
        .replace(MARK_PLAYED, '      if (acted || played) delete tp.sitOutProtectedUntil;'),
      // The previous sign-in restore ended the mark ("he arrived").
      seatKeep: P.seatKeep.replace(returned, `  delete tp.sitOutProtectedUntil;\n${returned}`),
    };
  };
  interface Night {
    pid?: string;
    /** Who is where at 6:00 PM (before the start's mark). */
    before?: (w: World) => void;
    /** After the mark, before the hand that brings him to the limit. */
    after?: (w: World) => void | Promise<void>;
    /** CONTROL: the previous rule; the start NAMED these "never arrived" no-shows. */
    previous?: string[];
    over?: Partial<typeof P>;
    /** false = no league mark (the weekly / every other tournament). */
    league?: boolean;
    /** Who acts for a seat in the 6:20 PM / 7:00 PM hands (default: playHand's own rule). */
    act?: (w: World) => (seatIndex: number, t: PokerTable) => boolean;
  }
  interface NightRun { w: World; at30: any; view: any; after: any }
  const runNight = async (c: Night): Promise<NightRun> => {
    const pid = c.pid ?? 'a1';
    const over = c.previous ? { ...previousRule(), ...(c.over || {}) } : c.over;
    const w = world({ layout: { TA: field('a', 4, 20000, 100) }, over });
    w.seatEveryoneExcept('a0');
    c.before?.(w);
    let now = SIX_PM_MT;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      if (c.league !== false) w.m.markLeagueFirstHour(w.tid, SEVEN_PM_MT);
      for (const id of c.previous || []) (w.tp(id) as any).sitOutProtectedUntil = SEVEN_PM_MT;
      await c.after?.(w);
      preCount(w, pid, (c.league === false ? LIMIT : LEAGUE_LIMIT) - 1);
      const act = c.act?.(w);
      now = SIX_PM_MT + 20 * MIN;
      await w.playHand('TA', act);                              // his 20th (weekly: 30th) hand sat out, at 6:20 PM
      const at = w.seatOf(pid);
      const at30 = { ...w.tp(pid) };
      const view = at ? w.m.awayStreakViewOf(w.tid, at.table, at.seatIndex) : null;
      now = SEVEN_PM_MT + 1000;
      await w.playHand('TA', act);                              // the first hand end after 7:00 PM
      return { w, at30, view, after: { ...w.tp(pid) } };
    } finally {
      spy.mockRestore();
    }
  };
  /**
   * The first hour: kept at the limit through 7:00 PM (protectedUntil shown), removed at the first hand end
   * after it with his real count. `seen` (2026-12-31): he was there since the start, so what removes him is
   * his run of 20+, never the end of the hour: no noShow.
   */
  const expectFirstHour = (r: NightRun, seen = false) => {
    expect(r.at30).toMatchObject({ eliminated: false, sitOutHands: LEAGUE_LIMIT });
    expect(r.view).toEqual({ handsSatOut: LEAGUE_LIMIT, handsLimit: LEAGUE_LIMIT, handsLeft: 0, protectedUntil: SEVEN_PM_MT });
    expect(r.after).toMatchObject({
      eliminated: true, sitOutHands: LEAGUE_LIMIT + 1, removedFor: 'sat_out_limit', removedSatOutHands: LEAGUE_LIMIT + 1,
    });
    expect(r.after.removedNoShow).toBe(seen ? undefined : true);
    expect(!!r.after.seenSinceStart).toBe(seen);
    expect(r.after.playedAHand).toBeUndefined();
    expect(r.after.disqualified).toBeUndefined();
  };
  /** No first hour: removed at the limit at 6:20 PM by the run (not as a no-show): 20 on a league night, 30 on a weekly. */
  const expectRemovedAtLimit = (r: NightRun, limit = LEAGUE_LIMIT) => {
    expect(r.at30).toMatchObject({ eliminated: true, sitOutHands: limit, removedFor: 'sat_out_limit', removedSatOutHands: limit });
    expect(r.at30.removedNoShow).toBeUndefined();
  };

  it('THE OWNER\'S CASE: SEATED at his early-room seat before 6:00 PM and LEFT before any hand — protected at 20 through 7:00 PM, removed at the first hand end after it (noShow); CONTROL: the previous rule (not named) removed him at the limit at 6:20 PM', async () => {
    const leftHisSeat = (w: World) => { w.playerSessions.delete('S-a1'); };   // back to the lobby: nobody plays his seat
    const r = await runNight({ before: leftHisSeat });
    expectFirstHour(r);
    // a0 never came: protected too, removed at the same hand end at his real count.
    expect(r.w.tp('a0')).toMatchObject({ eliminated: true, sitOutHands: 2, removedNoShow: true, removedSatOutHands: 2 });
    // Review fix (2026-11-26): the mark counts the whole field (firstHourEntrants); the REAL no-shows (a0, a1) at 7:00 PM.
    expect(r.w.m.awayStreakStats).toMatchObject({ firstHourEntrants: 4, noShowsAtHourEnd: 2, protectedHands: 1, removed: 2, removedProtectedAfterHour: 2 });
    const ctl = await runNight({ before: leftHisSeat, previous: ['a0'] });
    expectRemovedAtLimit(ctl);
    expect(ctl.w.tp('a0')).toMatchObject({ eliminated: true, removedNoShow: true });   // the named no-show: as now
  });

  it('AWAY at the start (never came): protected, removed after 7:00 PM — unchanged (the previous rule named him too)', async () => {
    expectFirstHour(await runNight({ pid: 'a0' }));
    expectFirstHour(await runNight({ pid: 'a0', previous: ['a0'] }));
  });

  it('PLAYING at another table at the start (his live socket sits at a cash table): protected; CONTROL: the previous rule (he was here) removed him at 30', async () => {
    const elsewhere = (w: World) => { w.playerSessions.set('S-a1', { ...w.playerSessions.get('S-a1'), tableId: 'CASH', seatIndex: 3 }); };
    const r = await runNight({ before: elsewhere });
    expectFirstHour(r);
    expect(r.w.playerSessions.get('S-a1')).toMatchObject({ tableId: 'CASH', seatIndex: 3 });   // his cash seat is untouched
    expectRemovedAtLimit(await runNight({ before: elsewhere, previous: ['a0'] }));
  });

  it('DROPPED less than 2 minutes before the start (his session is on a dead socket): protected; CONTROL: the previous rule (inside the grace: here) removed him at 30', async () => {
    const dropped = (w: World) => { w.live.get('S-a1').connected = false; };
    // A dead socket sends nothing: his clock runs out and the server acts for him (stamped auto).
    const serverActs = (w: World) => (a: number, t: PokerTable) => {
      if (a !== 1) return false;
      w.m.autoActForSeat('TA', t, 1, 'timeout');
      return true;
    };
    expectFirstHour(await runNight({ before: dropped, act: serverActs }));
    expectRemovedAtLimit(await runNight({ before: dropped, act: serverActs, previous: ['a0'] }));
  });

  // Review fix (2026-11-26, owner rule: "played a hand" must mean HE played it, never the server).
  it('THE OWNER\'S TAB-OPEN CASE: at his early-room seat on a LIVE socket, he walked away; his clock runs out at the 6:00 PM deal and the server\'s fold ENDS the hand (its hand end runs before the timeout sits him out) — not a played hand, and nobody touched anything: not THERE either (2026-12-31): protected at 20, removed after 7:00 PM as a no-show; CONTROL: the pre-fix rule (a connected session at the hand end = played) took his first hour: removed at the limit at 6:20 PM', async () => {
    const timedOutAtTheDeal = async (w: World) => {
      const TA = w.tables.get('TA')!;
      TA.presetFirstButton(3);                                  // the 6:00 PM hand: a1 (seat 1) is the big blind, last to act
      let timedOut = false;
      await w.playHand('TA', (a, t) => {
        if (a === 2) { expect(t.playerRaise(2, 3 * BB)).toBe(true); return true; }   // a2 raises
        if (a === 3) { expect(t.playerFold(3)).toBe(true); return true; }            // a3 folds
        if (a !== 1) return false;                              // a0 (away): the server folds for him
        // His 30 s clock runs out (armTurnTimer's order): the server acts for him, THEN the
        // timeout rule sits him out (sitOutTournamentSeatAfterTimeout).
        expect(w.playerSessions.get('S-a1')).toMatchObject({ sittingOut: false });
        expect(w.live.get('S-a1').connected).toBe(true);    // the tab is open
        w.m.autoActForSeat('TA', t, 1, 'timeout');
        expect(t.isHandInProgress()).toBe(false);             // his fold ENDED the hand (its hand end has run)
        expect(w.m.sitOutTournamentSeatAfterTimeout('TA', 1)).toBe(true);
        timedOut = true;
        return true;
      });
      expect(timedOut).toBe(true);
      expect(TA.actionLog.some((e) => e.seatIndex === 1 && /^posted BB/.test(e.action))).toBe(true);
      expect(TA.actionLog.filter((e) => e.seatIndex === 1 && !/^posted /.test(e.action))).toEqual([
        expect.objectContaining({ action: 'folded', auto: 'timeout' }),
      ]);
      expect(w.playerSessions.get('S-a1')).toMatchObject({ sittingOut: true });   // sat out by the timeout, after the hand end
    };
    const r = await runNight({ after: timedOutAtTheDeal });
    expectFirstHour(r);
    expect(r.w.tp('a2').playedAHand).toBe(true);                // the raiser played (voluntary)
    expect(r.w.tp('a3').playedAHand).toBe(true);                // the folder played (voluntary)
    const ctl = await runNight({ after: timedOutAtTheDeal, over: prePlayedFix() });
    expect(ctl.at30.playedAHand).toBe(true);
    expectRemovedAtLimit(ctl);
  });

  it('SITTING OUT at his seat on a live socket from the start (sitting out is not playing a hand): protected; CONTROL: removed at 30', async () => {
    const satOut = (w: World) => { w.playerSessions.get('S-a1').sittingOut = true; };
    expectFirstHour(await runNight({ before: satOut }));
    expectRemovedAtLimit(await runNight({ before: satOut, previous: ['a0'] }));
  });

  it('SIGNED IN after the start (a sign-in restored his seat) but never played a hand, then LEFT: still protected until 7:00 PM; he WAS there (2026-12-31): after it his run of 20+ removes him, not the hour; CONTROL: the previous rule (named, the restore ended the mark) removed him at the limit at 6:20 PM', async () => {
    const away = (w: World) => { w.playerSessions.delete('S-a1'); };
    const signInThenLeave = (w: World) => {
      const s = w.mkSocket('S-back', 101);
      expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-back'), 'test')).toMatchObject({ tableId: 'TA', seatIndex: 1 });
      expect(w.tp('a1').playedAHand).toBeUndefined();          // a sign-in / restore alone is not a played hand
      w.playerSessions.delete('S-back');                         // he leaves before any hand ends
    };
    expectFirstHour(await runNight({ before: away, after: signInThenLeave }), true);
    expectRemovedAtLimit(await runNight({ before: away, after: signInThenLeave, previous: ['a0', 'a1'] }));
  });

  it('a LATE entrant who left before his first hand: protected until 7:00 PM (a fresh entry has played no hand); he WAS there (2026-12-31): after it his run of 20+ removes him, not the hour; CONTROL: the previous rule never marked a late entrant: removed at the limit at 6:20 PM', async () => {
    const lateEntry = (w: World) => {
      expect(w.tm.addLateEntrant(w.tid, 'late1', 'late1', 'reg-late1', 20000, { userId: 150 })).toBeTruthy();
      expect(w.tables.get('TA')!.sitDown(4, 'late1', 20000, 'late1', false, true)).toBe(true);
      w.tm.setPlayerTable(w.tid, 'late1', 'TA');
      expect(w.tp('late1').playedAHand).toBeUndefined();
    };
    expectFirstHour(await runNight({ pid: 'late1', after: lateEntry }), true);
    expectRemovedAtLimit(await runNight({ pid: 'late1', after: lateEntry, previous: ['a0'] }));
  });

  it('PLAYED one hand, then LEFT: NOT protected — the 20-hand rule at 6:20 PM; CONTROL: without the played-a-hand mark he would keep the first hour', async () => {
    const playOneThenLeave = async (w: World) => {
      await w.playHand('TA');                                   // 6:00 PM: he plays (checks / folds himself)
      w.playerSessions.delete('S-a1');
    };
    const r = await runNight({ after: playOneThenLeave });
    expect(r.at30.playedAHand).toBe(true);
    expectRemovedAtLimit(r);
    const noMark = P.absentClock.replace(MARK_PLAYED, '');
    expect(noMark).not.toBe(P.absentClock);
    const ctl = await runNight({ after: playOneThenLeave, over: { absentClock: noMark } });
    expect(ctl.at30).toMatchObject({ eliminated: false, sitOutHands: LEAGUE_LIMIT });
  });

  it('a RE-ENTRANT (played a hand, busted, re-entered, left) is NOT protected: playedAHand survives the re-entry; CONTROL: a re-entry that cleared it would give the first hour back', async () => {
    const reenter = (clear: boolean) => async (w: World) => {
      await w.playHand('TA');                                   // he plays a hand …
      w.tm.eliminatePlayer(w.tid, 'a1');                        // … busts …
      expect(w.tm.reinstateForReentry(w.tid, 'a1', 20000)).toBe(true);   // … re-enters …
      if (clear) delete w.tp('a1').playedAHand;                 // (CONTROL: as if clearAwayStreak dropped it)
      expect(!!w.tp('a1').playedAHand).toBe(!clear);
      w.playerSessions.delete('S-a1');                          // … and leaves
    };
    expectRemovedAtLimit(await runNight({ after: reenter(false) }));
    const ctl = await runNight({ after: reenter(true) });
    expect(ctl.at30).toMatchObject({ eliminated: false, sitOutHands: LEAGUE_LIMIT });
  });

  it('a WEEKLY (no league mark) is unchanged: one who never played is removed at 30 at 6:20 PM and an away one under 30 is NOT removed after 7:00 PM; CONTROL: the league mark protects the first and removes the second', async () => {
    const away = (w: World) => { w.playerSessions.delete('S-a1'); };
    const weekly = await runNight({ before: away, league: false });
    expectRemovedAtLimit(weekly, LIMIT);
    expect(weekly.w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 2 });
    expect(weekly.w.tp('a0').removedNoShow).toBeUndefined();
    expect(weekly.w.tm.getTournament(weekly.w.tid)!.leagueFirstHourUntil).toBeUndefined();
    const league = await runNight({ before: away });
    expectFirstHour(league);
    expect(league.w.tp('a0')).toMatchObject({ eliminated: true, removedNoShow: true });
  });

  it('markLeagueFirstHour marks the NIGHT (nobody named): it counts the alive entrants with no hand played; a bad time or an unknown event marks nothing', async () => {
    const w = world({ layout: { TA: field('a', 4, 20000, 100) } });
    w.seatEveryoneExcept('a0');
    await w.playHand('TA');                                     // a1..a3 played a hand; a0 is away
    expect(w.m.markLeagueFirstHour(w.tid, Number.NaN)).toBe(0);
    expect(w.m.markLeagueFirstHour('no-such-event', SEVEN_PM_MT)).toBe(0);
    expect(w.tm.getTournament(w.tid)!.leagueFirstHourUntil).toBeUndefined();
    expect(w.m.markLeagueFirstHour(w.tid, SEVEN_PM_MT)).toBe(1);   // a0 is the only one who has not played
    expect(w.tm.getTournament(w.tid)!.leagueFirstHourUntil).toBe(SEVEN_PM_MT);
    expect(w.m.awayStreakStats.firstHourEntrants).toBe(1);
    expect(w.logs.filter((l) => l.includes('"event":"tournament_no_show_protected"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))))).toEqual([
      { event: 'tournament_no_show_protected', tournamentId: w.tid, until: SEVEN_PM_MT, entrants: 1 },
    ]);
  });

  // ---------------------------------------------------------------------------------------------
  // Review fix (2026-11-26) — health: `noShowsProtected` always equalled the whole field (both
  // league starts mark the night before any of its hands ends). Renamed `firstHourEntrants`; the
  // REAL no-show count is `noShowsAtHourEnd`: the alive entrants still with no hand played at the
  // night's FIRST hand end (any table) after 7:00 PM, once per night (Tournament.leagueNoShowsCounted).
  // ---------------------------------------------------------------------------------------------
  const NOTE_NO_SHOWS = '    noteLeagueNoShowsAtHourEnd(t, tournamentId, now);   // review fix 2026-11-26 — after this hand\'s played flags\n';
  const ONCE_GUARD = ' || t.leagueNoShowsCounted) return;\n  t.leagueNoShowsCounted = true;\n';
  /** 12 entrants on two tables; a0 (TA) and b0 (TB) never came; everyone else plays a hand at 6:10 PM. */
  const twoTableNight = async (o: { league?: boolean; over?: Partial<typeof P> } = {}) => {
    const w = world({ layout: { TA: field('a', 6, 20000, 100), TB: field('b', 6, 20000, 200) }, over: o.over });
    w.seatEveryoneExcept('a0', 'b0');
    let now = SIX_PM_MT;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      if (o.league !== false) expect(w.m.markLeagueFirstHour(w.tid, SEVEN_PM_MT)).toBe(12);   // the whole field
      now = SIX_PM_MT + 10 * MIN;
      await w.playHand('TA');
      await w.playHand('TB');
      now = SEVEN_PM_MT - 1000;
      await w.playHand('TA');                                   // inside the hour: nothing counted
      const before = w.m.awayStreakStats.noShowsAtHourEnd;
      now = SEVEN_PM_MT + 1000;
      await w.playHand('TA');                                   // the night's FIRST hand end after 7:00 PM
      const atFirst = w.m.awayStreakStats.noShowsAtHourEnd;
      now = SEVEN_PM_MT + 5 * MIN;
      await w.playHand('TA');                                   // later hand ends, either table: never again
      await w.playHand('TB');
      const noShowLogs = w.logs.filter((l) => l.includes('"event":"tournament_no_shows_at_hour_end"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
      return { w, before, atFirst, stats: { ...w.m.awayStreakStats }, noShowLogs };
    } finally {
      spy.mockRestore();
    }
  };

  it('noShowsAtHourEnd = the night\'s REAL no-shows (2 of 12), counted ONCE at its first hand end after 7:00 PM, across tables; firstHourEntrants = the whole field; a weekly counts nothing', async () => {
    const r = await twoTableNight();
    expect(r.before).toBe(0);
    expect(r.atFirst).toBe(2);                                  // a0 (this table) AND b0 (the other table)
    expect(r.stats).toMatchObject({ firstHourEntrants: 12, noShowsAtHourEnd: 2 });
    expect(r.noShowLogs).toEqual([{ event: 'tournament_no_shows_at_hour_end', tournamentId: r.w.tid, until: SEVEN_PM_MT, noShows: 2 }]);
    expect(r.w.tm.getTournament(r.w.tid)!.leagueNoShowsCounted).toBe(true);
    // Both were removed as no-shows (the count is taken before this hand's bust check removes them).
    expect(r.w.tp('a0')).toMatchObject({ eliminated: true, removedNoShow: true });
    expect(r.w.tp('b0')).toMatchObject({ eliminated: true, removedNoShow: true });
    expect(r.stats.removedProtectedAfterHour).toBe(2);
    expect('noShowsProtected' in r.stats).toBe(false);
    const weekly = await twoTableNight({ league: false });
    expect(weekly.stats).toMatchObject({ firstHourEntrants: 0, noShowsAtHourEnd: 0 });
    expect(weekly.noShowLogs).toEqual([]);
    expect(weekly.w.tm.getTournament(weekly.w.tid)!.leagueNoShowsCounted).toBeUndefined();
  });

  it('CONTROL: before the fix only the mark-time counter existed — it says 12 (the whole field), the no-shows are never counted; without the once-per-night flag every later hand end adds them again', async () => {
    expect(P.absentClock.split(NOTE_NO_SHOWS).length).toBe(2);
    const noCount = await twoTableNight({ over: { absentClock: P.absentClock.replace(NOTE_NO_SHOWS, '') } });
    expect(noCount.stats).toMatchObject({ firstHourEntrants: 12, noShowsAtHourEnd: 0 });
    expect(P.absentClock.split(ONCE_GUARD).length).toBe(2);
    const everyHand = await twoTableNight({ over: { absentClock: P.absentClock.replace(ONCE_GUARD, ') return;\n') } });
    expect(everyHand.atFirst).toBe(2);
    expect(everyHand.stats.noShowsAtHourEnd).toBeGreaterThan(2);   // b0 again at 7:05 (TA), and at TB's hand end
    expect(everyHand.noShowLogs.length).toBeGreaterThan(1);
  });

  // ---------------------------------------------------------------------------------------------
  // Review fix (2026-11-26) — the client's timeout toast promised "You can't sit out more than 30
  // hands in a row" to a league entrant who has not played a hand: the server removes him at the
  // first hand end after 7:00 PM whatever his count. The timeout's 'sitOutToggled' {reason:'timeout'}
  // now says which: protectedUntil (7:00 PM ms, inside his first hour) / noShowDue (past it).
  // 2026-12-31 — + handsLimit, this tournament's number (20 on a league night, else 30).
  // CONTROL = the pre-fix emit (neither field).
  // ---------------------------------------------------------------------------------------------
  const NEW_TIMEOUT_EMIT = "    io.sockets.sockets.get(sid)?.emit('sitOutToggled', { sittingOut: true, reason: 'timeout', tableId, ...firstHour });";
  const OLD_TIMEOUT_EMIT = "    io.sockets.sockets.get(sid)?.emit('sitOutToggled', { sittingOut: true, reason: 'timeout', tableId });";
  const timeoutToggles = async (over?: Partial<typeof P>, league = true) => {
    const w = noShowNight(over);                                // a1..a3 at their seats, a0 never came
    let now = SIX_PM_MT;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const timeOut = (pid: string, at: number) => {
      now = at;
      const sid = `S-${pid}`;
      w.playerSessions.get(sid).sittingOut = false;
      const s = w.live.get(sid);
      s.emitted.length = 0;
      expect(w.m.sitOutTournamentSeatAfterTimeout('TA', w.seatOf(pid)!.seatIndex)).toBe(true);
      return evs(s, 'sitOutToggled');
    };
    try {
      if (league) w.m.markLeagueFirstHour(w.tid, SEVEN_PM_MT);
      w.tp('a2').playedAHand = true;                            // a2 has played a hand (the flag a played hand end sets)
      const out = {
        inHour: timeOut('a1', SIX_PM_MT + 40 * MIN),            // 6:40 PM, never played
        dueNow: timeOut('a1', SEVEN_PM_MT + 60_000),            // 7:01 PM, never played
        played: timeOut('a2', SEVEN_PM_MT + 60_000),            // 7:01 PM, played a hand
      };
      // Every other 'sitOutToggled' stays as it was (acting from sit-out: reason 'action').
      const s1 = w.live.get('S-a1');
      s1.emitted.length = 0;
      w.m.returnTournamentSessionFromSitOut(s1, w.playerSessions.get('S-a1'), 'action');
      return { ...out, back: evs(s1, 'sitOutToggled') };
    } finally {
      spy.mockRestore();
    }
  };

  it('the timeout\'s sitOutToggled says the first hour: protectedUntil = 7:00 PM inside it, noShowDue once it is over (never played), neither once he played or on a weekly; other sitOutToggled events unchanged; CONTROL: the pre-fix payload had neither', async () => {
    const r = await timeoutToggles();
    expect(r.inHour).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: SEVEN_PM_MT, noShowDue: false, handsLimit: 20 }]);
    expect(r.dueNow).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: true, handsLimit: 20 }]);
    expect(r.played).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: false, handsLimit: 20 }]);
    expect(r.back).toEqual([{ sittingOut: false, reason: 'action', tableId: 'TA' }]);
    const weekly = await timeoutToggles(undefined, false);
    expect(weekly.inHour).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: false, handsLimit: 30 }]);
    expect(weekly.dueNow).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: false, handsLimit: 30 }]);
    // CONTROL: the pre-fix emit — the client could not tell (its toast promised 30 hands to both).
    expect(P.absentClock.split(NEW_TIMEOUT_EMIT).length).toBe(2);
    const ctl = await timeoutToggles({ absentClock: P.absentClock.replace(NEW_TIMEOUT_EMIT, OLD_TIMEOUT_EMIT) });
    expect(ctl.inHour).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA' }]);
    expect(ctl.dueNow).toEqual([{ sittingOut: true, reason: 'timeout', tableId: 'TA' }]);
  });

  // ---------------------------------------------------------------------------------------------
  // Review fix (2026-11-26) — a removal nobody could tell waits up to 24 h for his sign-in, but a
  // qualifier / league record is pruned an hour after the finish: the notice then said "30 hands",
  // without noShow, and the place he had at the removal (before later late-entry shifts). The queued
  // notice now keeps handsSatOut / noShow; the place comes from the kept finished roster (25 h).
  // CONTROL = the pre-fix queue + tell lines.
  // ---------------------------------------------------------------------------------------------
  const SIGN_IN_FIX: Array<[string, string]> = [
    [
      '\n      // Review fix (2026-11-26) — WHY, kept with the notice: the record is pruned an hour after the finish.\n      handsSatOut: tp.removedSatOutHands ?? awayStreakLimitOf(t), noShow: !!tp.removedNoShow,',
      '',
    ],
    [
      '      const position = tp && tp.eliminated && tp.finishPosition > 0\n        ? tp.finishPosition\n        : (!tp ? tournamentManager.keptFinishPositionOf(n.tournamentId, n.playerId, now) : null) ?? n.position;',
      '      const position = tp && tp.eliminated && tp.finishPosition > 0 ? tp.finishPosition : n.position;',
    ],
    [
      "        reason: 'sat_out_limit' as const, handsSatOut: tp?.removedSatOutHands ?? n.handsSatOut,\n        ...(tp?.removedNoShow || n.noShow ? { noShow: true as const } : {}),",
      "        reason: 'sat_out_limit' as const, handsSatOut: tp?.removedSatOutHands ?? TOURNAMENT_SIT_OUT_HANDS_LIMIT,\n        ...(tp?.removedNoShow ? { noShow: true as const } : {}),",
    ],
  ];
  const preSignInFix = (): Partial<typeof P> => {
    let helpers = P.helpers;
    for (const [now, was] of SIGN_IN_FIX) {
      expect(helpers.split(now).length).toBe(2);
      helpers = helpers.replace(now, was);
    }
    return { helpers };
  };
  /** Sign in as a0 (uid 100) on a fresh socket; his notices. */
  const signInAsA0 = (w: World) => {
    const s = w.mkSocket(`S-signin-${w.live.size}`, 100);
    w.m.tellKeptTournamentSeats(s, w.authSessions.get(s.id), 'voluntary', 'oauthLogin');
    return { finished: evs(s, 'tournamentFinishedForEntrant'), running: evs(s, 'playerEliminated') };
  };

  it('a league NO-SHOW removed while away (no socket), told at the next morning\'s sign-in AFTER the night\'s record was pruned: noShow + his real count; CONTROL: the pre-fix notice said 30 hands with no noShow', async () => {
    const night = async (over?: Partial<typeof P>) => {
      const w = noShowNight(over);
      let now = SIX_PM_MT;
      const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        w.m.markLeagueFirstHour(w.tid, SEVEN_PM_MT);
        await w.playHand('TA');                                 // 6:00 PM: a1..a3 play a hand, a0 never came
        now = SEVEN_PM_MT + 1000;
        await w.playHand('TA');                                 // the first hand end after 7:00 PM: a0 removed
        expect(w.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 4, removedNoShow: true, removedSatOutHands: 2 });
        expect(w.m.removalSignInNotices.size).toBe(1);          // nobody to tell: queued for his sign-in
        for (const id of ['a3', 'a2']) w.tm.eliminatePlayer(w.tid, id);   // the night plays out (a1 wins)
        expect(w.tm.getTournament(w.tid)!.status).toBe('finished');
        now += 61 * MIN;
        expect(w.tm.pruneEndedTournaments(now)).toEqual([w.tid]);   // its record goes an hour after the finish
        expect(w.tm.getTournament(w.tid)).toBeUndefined();
        now = SEVEN_PM_MT + 14 * 60 * MIN;                       // 9:00 AM: he signs in
        return signInAsA0(w);
      } finally {
        spy.mockRestore();
      }
    };
    const fixed = await night();
    expect(fixed.running).toEqual([]);
    expect(fixed.finished).toEqual([{
      tournamentId: expect.any(String), position: 4, tournamentName: 'Sit Out Cup', atSignIn: true,
      reason: 'sat_out_limit', handsSatOut: 2, noShow: true,
    }]);
    const ctl = await night(preSignInFix());
    expect(ctl.finished).toEqual([{
      tournamentId: expect.any(String), position: 4, tournamentName: 'Sit Out Cup', atSignIn: true,
      reason: 'sat_out_limit', handsSatOut: 30,
    }]);
  });

  it('a WEEKLY-style removal at 30, then a late entry moves every busted place down one: told after the prune with his STORED place from the kept roster (5th); CONTROL: the pre-fix notice used the place at the removal (4th)', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const w = world({ layout: { TA: field('a', 4, 20000, 100) }, over });
      w.seatEveryoneExcept('a0');
      preCount(w, 'a0', LIMIT - 1);
      await w.playHand('TA');                                   // his 30th: removed 4th, nobody to tell
      expect(w.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 4, removedSatOutHands: LIMIT });
      expect(w.m.removalSignInNotices.size).toBe(1);
      expect(w.tm.addLateEntrant(w.tid, 'late', 'late', 'sock-late', 20000, { userId: 999 })).toBeTruthy();
      expect(w.tp('a0').finishPosition).toBe(5);                // the field grew: he is 5th now
      for (const id of ['late', 'a3', 'a2']) w.tm.eliminatePlayer(w.tid, id);
      expect(w.tm.getTournament(w.tid)!.status).toBe('finished');
      expect(w.tp('a0').finishPosition).toBe(5);
      expect(w.tm.pruneEndedTournaments(Date.now() + 61 * MIN)).toEqual([w.tid]);
      expect(w.tm.keptFinishPositionOf(w.tid, 'a0')).toBe(5);   // the kept roster (25 h)
      return signInAsA0(w);
    };
    const fixed = await run();
    expect(fixed.finished).toEqual([{
      tournamentId: expect.any(String), position: 5, tournamentName: 'Sit Out Cup', atSignIn: true, reason: 'sat_out_limit', handsSatOut: LIMIT,
    }]);
    const ctl = await run(preSignInFix());
    expect(ctl.finished).toEqual([expect.objectContaining({ position: 4, handsSatOut: LIMIT })]);
  });
});

// -------------------------------------------------------------------------------------------------
// 2026-12-31 (owner, after a player who had signed up at 6:59 PM was removed at 7:04 PM with a full
// stack: "they have to be gone from start time all the way to 1 hour past start - never playing 1 hand
// or they have to be gone for 20 straight hands"), Online League only.
//  A. never THERE since the start (seenSinceStart unset) and no hand played: out at the first hand end
//     after 7:00 PM, whatever the count (the describe above);
//  B. away 20 hands in a row: out at the end of the 20th (every other tournament: 30).
//  And nobody who has not played a hand yet goes before 7:00 PM (owner 2026-11-25).
// CONTROL `until1230` = the rule until then: no hand played + away after 7:00 PM = out.
// -------------------------------------------------------------------------------------------------
describe('2026-12-31 — the Online League: gone the whole first hour, or gone 20 straight hands', () => {
  const MIN = 60_000;
  const SIX = Date.parse('2026-12-31T01:00:00.000Z');          // 6:00 PM MT
  const SEVEN = SIX + 60 * MIN;
  const SEEN_TEST = '  return until !== null && now > until && !tp.seenSinceStart;';
  const until1230 = (): Partial<typeof P> => {
    expect(P.absentClock.split(SEEN_TEST).length).toBe(2);
    return { absentClock: P.absentClock.replace(SEEN_TEST, '  return until !== null && now > until;') };
  };
  let restoreClock: (() => void) | null = null;
  afterEach(() => { restoreClock?.(); restoreClock = null; });

  /** A league night (or, league: false, a weekly) at one table: a0..a4, live except `away`; the time is clock.now. */
  const nightOf = (o: { away?: string[]; over?: Partial<typeof P>; league?: boolean; beforeStart?: (w: World) => void } = {}) => {
    const w = world({ layout: { TA: field('a', 5, 50000, 100) }, over: o.over, scope: {
      DrawPhases: [],
      progressionManager: new Proxy({ canUseEmote: () => true } as any, { get: (t, k) => t[k] ?? (() => undefined) }),
    } });
    w.seatEveryoneExcept(...(o.away || []));
    const clock = { now: SIX - 2 * MIN };
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
    // Also ends the 6 h timer of a seat left held (Back to Lobby, a closed page): Jest waited for it.
    const before = restoreClock;                                // a test may play several nights
    restoreClock = () => { before?.(); spy.mockRestore(); for (const r of w.reservedSeats.values()) if (r.cleanupTimer) clearTimeout(r.cleanupTimer); };
    o.beforeStart?.(w);
    clock.now = SIX;
    if (o.league !== false) expect(w.m.markLeagueFirstHour(w.tid, SEVEN)).toBe(5);
    const TA = w.tables.get('TA')!;
    /** The REAL 'playerBack' / 'sitOut' / 'playerAFK' handlers of this socket. */
    const wire = (sid: string) => {
      const sock = w.live.get(sid);
      sock.handlers = {};
      sock.on = (ev: string, fn: any) => { sock.handlers[ev] = fn; };
      w.m.wireSocket(sock);
      return sock;
    };
    /** Seat `i`'s clock runs out on its turns: the server acts for it, THEN sits it out (armTurnTimer's order); `then` runs once after that. */
    const clockRunsOut = (i: number, then?: () => void) => {
      let once = false;
      return (a: number, t: PokerTable) => {
        if (a !== i) return false;
        w.m.autoActForSeat('TA', t, i, 'timeout');
        w.m.sitOutTournamentSeatAfterTimeout('TA', i);
        if (!once) { once = true; then?.(); }
        return true;
      };
    };
    /** Signs up at `at` on a live socket ('' = seated absent): the entry (addLateEntrant), the seat, the session. */
    const signUp = (pid: string, uid: number, at: number, live = true) => {
      clock.now = at;
      const sid = live ? `S-${pid}` : '';
      const s = live ? w.mkSocket(sid, uid) : null;
      expect(w.tm.addLateEntrant(w.tid, pid, pid, sid, 50000, { userId: uid })).toBeTruthy();
      const i = TA.seats.findIndex((x) => x.state === 'empty');
      expect(TA.sitDown(i, pid, 50000, pid, false, true)).toBe(true);
      w.tm.setPlayerTable(w.tid, pid, 'TA');
      if (live) w.playerSessions.set(sid, { socketId: sid, tableId: 'TA', seatIndex: i, playerName: pid, playerId: pid, sittingOut: false });
      return { s, i };
    };
    const leave = (sid: string) => { w.playerSessions.delete(sid); };
    return { w, clock, TA, wire, clockRunsOut, signUp, leave };
  };

  it('THE 2026-12-30 CASE: signed up at 6:59:32 PM, his clock ran out, I\'m back, it ran out again — still in after 7:04 PM with his stack; gone for good after that: out at the end of the 20th hand in a row; CONTROL: the rule until then removed him at 7:04 PM', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const n = nightOf({ over });
      const { w, clock } = n;
      await w.playHand('TA');                                   // 6:00 PM: the others play
      const { s, i } = n.signUp('late', 150, SEVEN - 28_000);   // 6:59:32 PM
      const sock = n.wire('S-late');
      clock.now = SEVEN + 68_000;                               // 7:01:08 PM: his clock runs out; he taps I'm back in the same hand
      await w.playHand('TA', n.clockRunsOut(i, () => { void sock.handlers.playerBack({ tableId: 'TA' }); }));
      expect(evs(s, 'sitOutToggled').map((e: any) => e.reason)).toEqual(['timeout', 'back']);
      expect(w.tp('late')).toMatchObject({ eliminated: false, sitOutHands: 1 });
      clock.now = SEVEN + 4 * MIN + 28_000;                     // 7:04:28 PM: it runs out again
      await w.playHand('TA', n.clockRunsOut(i));
      return { ...n, s, i };
    };
    const { w, clock, TA, s, i, leave } = await run();
    expect(w.tp('late')).toMatchObject({ eliminated: false, seenSinceStart: true, sitOutHands: 2 });
    expect(w.tp('late').playedAHand).toBeUndefined();           // he has not played a hand: that alone removes nobody
    expect(TA.seats[i].chipCount).toBeGreaterThan(49_000);
    // What he is told: 20 hands, never "when late entry closes" nor "this hand".
    expect(evs(s, 'sitOutToggled').filter((e: any) => e.reason === 'timeout')).toEqual([
      { sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: false, handsLimit: 20 },
      { sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, noShowDue: false, handsLimit: 20 },
    ]);
    expect(w.m.awayStreakViewOf(w.tid, TA, i)).toEqual({ handsSatOut: 2, handsLimit: 20, handsLeft: 18, protectedUntil: null });
    // Gone for good: 17 more hands and he is still in, the 20th in a row is the last.
    leave('S-late');
    clock.now += MIN;
    await hands(w, 'TA', 17);
    expect(w.tp('late')).toMatchObject({ eliminated: false, sitOutHands: 19 });
    expect(w.m.awayStreakViewOf(w.tid, TA, i)).toMatchObject({ handsLeft: 1 });
    await w.playHand('TA');
    expect(w.tp('late')).toMatchObject({ eliminated: true, finishPosition: 6, sitOutHands: 20, removedFor: 'sat_out_limit', removedSatOutHands: 20 });
    expect(w.tp('late').removedNoShow).toBeUndefined();
    expect(evs(s, 'playerEliminated')).toEqual([{ tournamentId: w.tid, playerId: 'late', playerName: 'late', position: 6, reason: 'sat_out_limit', handsSatOut: 20 }]);
    expect(w.m.awayStreakStats).toMatchObject({ removed: 1, removedProtectedAfterHour: 0, errors: 0 });
    // CONTROL: the rule he fell under.
    const old = await run(until1230());
    expect(old.w.tp('late')).toMatchObject({ eliminated: true, finishPosition: 6, sitOutHands: 2, removedNoShow: true });
  });

  it('signed up at 6:50 PM and left at once: the end of the first hour does nothing to him (9 hands away), the 20th hand in a row does; CONTROL: out at the first hand end after 7:00 PM', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const n = nightOf({ over });
      n.signUp('late', 150, SEVEN - 10 * MIN);
      n.leave('S-late');
      await hands(n.w, 'TA', 8);
      expect(n.w.tp('late')).toMatchObject({ eliminated: false, sitOutHands: 8 });
      n.clock.now = SEVEN + 1000;
      await n.w.playHand('TA');                                 // the first hand end after 7:00 PM
      return n;
    };
    const { w } = await run();
    expect(w.tp('late')).toMatchObject({ eliminated: false, sitOutHands: 9 });
    await hands(w, 'TA', 10);
    expect(w.tp('late')).toMatchObject({ eliminated: false, sitOutHands: 19 });
    await w.playHand('TA');
    expect(w.tp('late')).toMatchObject({ eliminated: true, removedSatOutHands: 20 });
    expect((await run(until1230())).w.tp('late')).toMatchObject({ eliminated: true, sitOutHands: 9, removedNoShow: true });
  });

  // Each sign of the person at 6:30 PM, once; then he is gone again (nobody at his seat). At 7:00:01 PM he has
  // 9 hands away: in when he was there, out (a no-show) when he never was.
  type Sign = { what: string; there: boolean; away?: boolean; do: (n: ReturnType<typeof nightOf>) => void | Promise<void> };
  const SIGNS: Sign[] = [
    { what: 'I\'m back (the REAL playerBack)', there: true, do: async (n) => { n.w.playerSessions.get('S-a1').sittingOut = true; await n.wire('S-a1').handlers.playerBack({ tableId: 'TA' }); } },
    { what: 'I\'m back with no run and not sitting out', there: true, do: (n) => n.wire('S-a1').handlers.playerBack({ tableId: 'TA' }) },
    { what: 'sits back in with the Sit Out button (the REAL sitOut)', there: true, do: async (n) => { n.w.playerSessions.get('S-a1').sittingOut = true; await n.wire('S-a1').handlers.sitOut({ tableId: 'TA', sittingOut: false }); } },
    { what: 'taps Sit Out (the REAL sitOut)', there: true, do: (n) => n.wire('S-a1').handlers.sitOut({ tableId: 'TA', sittingOut: true }) },
    {
      what: 'taps Sit Out when his clock has already sat him out ("unchanged")', there: true, do: async (n) => {
        n.w.playerSessions.get('S-a1').sittingOut = true;
        await n.wire('S-a1').handlers.sitOut({ tableId: 'TA', sittingOut: true });
        expect(evs(n.w.live.get('S-a1'), 'sitOutToggled')).toEqual([{ sittingOut: true, reason: 'unchanged', tableId: 'TA' }]);
      },
    },
    {
      what: 'taps "Go to my table" in the lobby (the REAL returnToTournamentSeat)', there: true, away: true, do: async (n) => {
        n.w.mkSocket('S-a1', 101);
        await n.wire('S-a1').handlers.returnToTournamentSeat({ tournamentId: n.w.tid });
        expect(n.w.playerSessions.get('S-a1')).toMatchObject({ tableId: 'TA', seatIndex: 1, sittingOut: false });
      },
    },
    {
      what: 'taps Back to Lobby (the REAL leaveTable)', there: true, do: async (n) => {
        await n.wire('S-a1').handlers.leaveTable();
        expect(n.w.playerSessions.has('S-a1')).toBe(false);
        expect(evs(n.w.live.get('S-a1'), 'tournamentSeatKept')).toHaveLength(1);
      },
    },
    { what: 'writes a line in the table chat (the REAL chatMessage)', there: true, do: (n) => n.wire('S-a1').handlers.chatMessage({ message: 'hi', tableId: 'TA' }) },
    { what: 'a sign-in gives him his seat back (by account)', there: true, away: true, do: (n) => { const s = n.w.mkSocket('S-a1', 101); expect(n.w.m.restoreAbsentTournamentSeat(s, n.w.authSessions.get('S-a1'), 'test')).toMatchObject({ seatIndex: 1 }); } },
    {
      what: 'a sign-in gives him his seat back (his reservation)', there: true, away: true, do: (n) => {
        n.w.reservedSeats.set(101, { tableId: 'TA', seatIndex: 1, playerName: 'a1', chips: 1, sittingOut: false, expiresAt: Date.now() + 60 * MIN, handsRemaining: 20, tournament: true, playerId: 'a1' });
        expect(n.w.m.restoreSeatReservation(n.w.mkSocket('S-a1', 101), 101, 'test')).toMatchObject({ outcome: 'restored' });
      },
    },
    {
      what: 'signs in on his phone while his old page still holds his seat (the phone gets no seat)', there: true, do: (n) => {
        const s = n.w.mkSocket('S-phone', 101);
        const auth = n.w.authSessions.get('S-phone');
        expect(n.w.m.restoreAbsentTournamentSeat(s, auth, 'oauthLogin')).toBeNull();
        expect(n.w.m.tellKeptTournamentSeats(s, auth, 'voluntary', 'oauthLogin')).toBe(0);
        expect([n.w.playerSessions.has('S-phone'), n.w.playerSessions.has('S-a1')]).toEqual([false, true]);
      },
    },
    {
      what: 'comes in with "Play Online" (authWithTicket gives no seat: Return is only offered)', there: true, away: true, do: (n) => {
        const s = n.w.mkSocket('S-ticket', 101);
        expect(n.w.m.tellKeptTournamentSeats(s, n.w.authSessions.get('S-ticket'), 'all', 'authWithTicket')).toBe(1);
        expect(n.w.playerSessions.has('S-ticket')).toBe(false);
      },
    },
    { what: 'taps an emoji (the REAL emote)', there: true, do: (n) => n.wire('S-a1').handlers.emote({ emoteId: 'nice', tableId: 'TA' }) },
    { what: 'taps a reaction (the REAL tableReaction)', there: true, do: (n) => n.wire('S-a1').handlers.tableReaction({ reactionId: 'clap', tableId: 'TA' }) },
    { what: 'taps Show (the REAL showMuckedHand), also for a hand that is over', there: true, do: (n) => n.wire('S-a1').handlers.showMuckedHand({ tableId: 'TA', handNumber: 0 }) },
    {
      what: 'nothing of his: somebody else signs in', there: false, away: true, do: (n) => {
        const s = n.w.mkSocket('S-else', 999);
        expect(n.w.m.tellKeptTournamentSeats(s, n.w.authSessions.get('S-else'), 'all', 'authWithTicket')).toBe(0);
      },
    },
    { what: 're-enters after a bust', there: true, do: (n) => { n.w.tm.eliminatePlayer(n.w.tid, 'a1'); expect(n.w.tm.reinstateForReentry(n.w.tid, 'a1', 50000)).toBe(true); } },
    { what: 'nothing: his tab is open, his clock runs out', there: false, do: (n) => n.w.playHand('TA', n.clockRunsOut(1)) },
    { what: 'nothing: the app\'s own inactivity signal (the REAL playerAFK)', there: false, do: (n) => n.wire('S-a1').handlers.playerAFK({ tableId: 'TA' }) },
    {
      what: 'nothing: his page closed (the kept seat of a dropped connection: no choice of his)', there: false, do: (n) => {
        const sess = n.w.playerSessions.get('S-a1');
        expect(n.w.m.keepTournamentSeatOnLeave(n.wire('S-a1'), sess, n.TA, 'kept')).toBe(true);
        expect(n.w.playerSessions.has('S-a1')).toBe(false);
      },
    },
    { what: 'nothing at all: never came', there: false, away: true, do: () => {} },
  ];
  it.each(SIGNS)('at 6:30 PM: $what -> was there: $there', async (sign) => {
    const n = nightOf({ away: sign.away ? ['a1'] : [] });
    const { w, clock } = n;
    clock.now = SIX + 30 * MIN;
    await sign.do(n);
    expect(!!w.tp('a1').seenSinceStart).toBe(sign.there);
    expect(w.tp('a1').playedAHand).toBeUndefined();
    n.leave('S-a1');
    preCount(w, 'a1', 8);
    clock.now = SEVEN + 1000;
    await w.playHand('TA');
    expect(w.tp('a1')).toMatchObject({ eliminated: !sign.there, sitOutHands: 9 });
    expect(w.tp('a1').removedNoShow).toBe(sign.there ? undefined : true);
    expect(w.m.awayStreakStats).toMatchObject({ noShowsAtHourEnd: sign.there ? 0 : 1, errors: 0 });   // the night's REAL no-shows
    if (sign.there) {                                           // … and the 20th in a row is the last, as for anybody
      preCount(w, 'a1', 19);
      await w.playHand('TA');
      expect(w.tp('a1')).toMatchObject({ eliminated: true, removedSatOutHands: 20 });
      expect(w.tp('a1').removedNoShow).toBeUndefined();
    }
  });

  // The hands from before he came are not his ("gone for 20 straight hands": he was gone THEN). Once: a phone that signs in
  // again by itself must not hold a seat.
  const FIRST_SIGN_ENDS_RUN = '  if (!(tp.sitOutHands && tp.sitOutHands > 0) && !tp.sitOutWarned) return;\n  tp.sitOutHands = 0;\n  tp.sitOutWarned = false;\n  awayStreakStats.resetsBySeen++;\n';
  it('away from the start, back at 6:56 PM with 25 hands behind him: the first sign of him ends that run, two missed hands later he is in at 7:00 PM; the next sign-in ends nothing; CONTROL: without it those two hands put him out at 7:00 PM', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const n = nightOf({ away: ['a1'], over });
      const { w, clock } = n;
      const signIn = (sid: string) => {
        const s = w.mkSocket(sid, 101);
        expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get(sid), 'resumeSession')).toMatchObject({ seatIndex: 1 });
        return s;
      };
      preCount(w, 'a1', 25);
      clock.now = SEVEN - 4 * MIN;
      signIn('S-a1');
      const atSignIn = { sitOutHands: w.tp('a1').sitOutHands, sitOutWarned: w.tp('a1').sitOutWarned };
      await w.playHand('TA', n.clockRunsOut(1));
      clock.now = SEVEN + 1000;
      await w.playHand('TA');                                   // still sat out at the first hand end after 7:00 PM
      return { ...n, signIn, atSignIn };
    };
    const { w, signIn, leave, atSignIn } = await run();
    expect(atSignIn).toEqual({ sitOutHands: 0, sitOutWarned: false });
    expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 2, seenSinceStart: true });
    expect(w.m.awayStreakStats).toMatchObject({ resetsBySeen: 1, resetsByBack: 0, errors: 0 });
    leave('S-a1');
    preCount(w, 'a1', 12);
    signIn('S-a1b');
    expect(w.tp('a1')).toMatchObject({ sitOutHands: 12, sitOutWarned: true });
    expect(w.m.awayStreakStats.resetsBySeen).toBe(1);
    expect(P.absentClock.split(FIRST_SIGN_ENDS_RUN).length).toBe(2);
    const old = await run({ absentClock: P.absentClock.replace(FIRST_SIGN_ENDS_RUN, '') });
    expect(old.atSignIn).toEqual({ sitOutHands: 25, sitOutWarned: true });
    expect(old.w.tp('a1')).toMatchObject({ eliminated: true, removedSatOutHands: 27 });
  });

  it('tapped Back to Lobby in the early room at 5:58 PM and opens the site at 6:56 PM: he is only OFFERED his seat, and he is there: 25 hands away end, in at 7:00 PM, out at 20 in a row after it; CONTROL: without the sign-in he went as one who never came; signing in before the start, or on the Sunday weekly, marks nothing', async () => {
    const SIGNED_IN = '    awayStreakSignedIn(auth);\n';
    expect(P.seatKeep.split(SIGNED_IN).length).toBe(2);
    const run = async (o: { over?: Partial<typeof P>; league?: boolean } = {}) => {
      const signIn = (w: World, sid: string) => {
        const s = w.mkSocket(sid, 101);
        expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get(sid), 'oauthLogin')).toBeNull();   // he LEFT it: only told
        expect(w.m.tellKeptTournamentSeats(s, w.authSessions.get(sid), 'voluntary', 'oauthLogin')).toBe(1);
        return s;
      };
      const n = nightOf({
        ...o, beforeStart: (w) => {
          expect(w.m.keepTournamentSeatOnLeave(w.live.get('S-a1'), w.playerSessions.get('S-a1'), w.tables.get('TA')!, 'voluntary')).toBe(true);
          signIn(w, 'S-early');                                 // 5:58 PM: before the start nothing makes him "there"
        },
      });
      const { w, clock } = n;
      expect(w.tp('a1').seenSinceStart).toBeUndefined();
      preCount(w, 'a1', 25);
      clock.now = SEVEN - 4 * MIN;
      signIn(w, 'S-a1b');
      const atSignIn = { seen: w.tp('a1').seenSinceStart, run: w.tp('a1').sitOutHands };
      clock.now = SEVEN + 1000;
      await w.playHand('TA');
      return { ...n, atSignIn };
    };
    const { w, atSignIn } = await run();
    expect(atSignIn).toEqual({ seen: true, run: 0 });
    expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 1 });
    expect(w.m.awayStreakStats).toMatchObject({ resetsBySeen: 1, noShowsAtHourEnd: 0, errors: 0 });
    preCount(w, 'a1', 19);
    await w.playHand('TA');
    expect(w.tp('a1')).toMatchObject({ eliminated: true, removedSatOutHands: 20 });
    expect(w.tp('a1').removedNoShow).toBeUndefined();
    const old = await run({ over: { seatKeep: P.seatKeep.replace(SIGNED_IN, '') } });
    expect(old.atSignIn).toEqual({ seen: undefined, run: 25 });
    expect(old.w.tp('a1')).toMatchObject({ eliminated: true, removedNoShow: true });
    const weekly = await run({ league: false });
    expect(weekly.atSignIn).toEqual({ seen: undefined, run: 25 });
    expect(weekly.w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 26 });
  });

  it('"Go to my table" (the REAL returnToTournamentSeat) is an I\'m back on a league night, every time: 12 hands away, his tap, three times over; on the Sunday weekly a return leaves the run as it was', async () => {
    const run = async (league: boolean) => {
      const n = nightOf({ league });
      const { w } = n;
      await w.playHand('TA');                                   // he played a hand: only the hands in a row count
      n.leave('S-a1');
      const after: number[] = [];
      for (let k = 0; k < 3; k++) {
        preCount(w, 'a1', (w.tp('a1').sitOutHands || 0) + 12);
        const s = w.mkSocket(`R${k}`, 101);
        await n.wire(`R${k}`).handlers.returnToTournamentSeat({ tournamentId: w.tid });
        expect(evs(s, 'returnToTournamentResult')).toEqual([{ success: true, tournamentId: w.tid, tableId: 'TA', seatIndex: 1 }]);
        after.push(w.tp('a1').sitOutHands || 0);
        n.leave(`R${k}`);
      }
      return { after, stats: w.m.awayStreakStats };
    };
    expect(await run(true)).toMatchObject({ after: [0, 0, 0], stats: { resetsByBack: 3, errors: 0 } });
    expect(await run(false)).toMatchObject({ after: [12, 24, 36], stats: { resetsByBack: 0, errors: 0 } });
  });

  it('"Go to my table" on the page whose clock sat him out (it still holds his seat): on a league night he sits back in and plays on; on the weekly he stays sat out, as before; CONTROL: the league night did the same and put him out at 7:00 PM as one who never came', async () => {
    const run = async (league: boolean, over?: Partial<typeof P>) => {
      const n = nightOf({ league, over });
      const { w, clock } = n;
      clock.now = SIX + 50 * MIN;
      preCount(w, 'a1', 8);
      await w.playHand('TA', n.clockRunsOut(1));
      expect(w.playerSessions.get('S-a1').sittingOut).toBe(true);
      const sock = n.wire('S-a1');
      sock.emitted.length = 0;
      await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid });
      expect(evs(sock, 'returnToTournamentResult')).toEqual([{ success: true, tournamentId: w.tid, tableId: 'TA', seatIndex: 1 }]);
      const told = { toggled: evs(sock, 'sitOutToggled'), back: evs(sock, 'reconnectedToTable') };
      const state = { sittingOut: w.playerSessions.get('S-a1').sittingOut, sitOutHands: w.tp('a1').sitOutHands };
      clock.now = SEVEN + 1000;
      await w.playHand('TA');
      return { w, told, state };
    };
    const league = await run(true);
    expect(league.state).toEqual({ sittingOut: false, sitOutHands: 0 });
    expect(league.told).toEqual({
      toggled: [{ sittingOut: false, reason: 'action', tableId: 'TA' }],
      back: [{ tableId: 'TA', seatIndex: 1, tournamentId: league.w.tid, sittingOut: false }],
    });
    expect(league.w.tp('a1')).toMatchObject({ eliminated: false, playedAHand: true, sitOutHands: 0 });
    const weekly = await run(false);
    expect(weekly.state).toEqual({ sittingOut: true, sitOutHands: 9 });
    expect(weekly.told).toEqual({ toggled: [], back: [{ tableId: 'TA', seatIndex: 1, tournamentId: weekly.w.tid, sittingOut: true }] });
    expect(weekly.w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 10 });
    const block = P.returnToSeat.slice(
      P.returnToSeat.indexOf('        if (awayStreakIsLeague(tournamentManager.getTournament(ownTournamentId))) {\n'),
      P.returnToSeat.indexOf('        // F87 (2026-10-21) — + sittingOut (the client takes'),
    );
    expect(block).toContain('awayStreakReturnTapAt(own.tableId, own.seatIndex);');
    const old = await run(true, { returnToSeat: P.returnToSeat.replace(block, '') });
    expect(old.state).toEqual({ sittingOut: true, sitOutHands: 9 });
    expect(old.w.tp('a1')).toMatchObject({ eliminated: true, removedNoShow: true });
  });

  it('left for good, his phone signs in again by itself whenever he gets the big blind and the others fold to it (a walk): out at the 20th counted hand; CONTROL: a walk that ended the run kept his seat for ever', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const w = world({ layout: { TA: field('a', 3, 50000, 100) }, over });
      w.seatEveryoneExcept();
      w.m.markLeagueFirstHour(w.tid, Date.now() - 1);           // a league night, its first hour over
      await w.playHand('TA');                                   // he played a hand
      w.playerSessions.delete('S-a0');
      let k = 0;
      let walks = 0;
      for (; k < 60 && !w.tp('a0').eliminated; k++) {
        let phone = '';
        await w.playHand('TA', (a, t) => {
          if (!phone || a === 0) return false;
          t.playerFold(a);
          return true;
        }, {
          onDeal: (t) => {
            if (!t.actionLog.some((e) => e.seatIndex === 0 && /^posted BB/.test(e.action))) return;
            phone = `P${k}`;
            const s = w.mkSocket(phone, 100);
            expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get(phone), 'resumeSession')).toMatchObject({ seatIndex: 0 });
          },
        });
        if (phone) { walks++; w.playerSessions.delete(phone); }  // … and it is gone again
      }
      return { w, k, walks };
    };
    const { w, k, walks } = await run();
    expect(w.tp('a0')).toMatchObject({ eliminated: true, removedSatOutHands: 20 });
    expect(walks).toBeGreaterThan(5);
    expect(k).toBeLessThanOrEqual(20 + walks + 1);
    const KEEP = '      if (played) continue;\n';
    expect(P.absentClock.split(KEEP).length).toBe(2);
    const old = await run({ absentClock: P.absentClock.replace(KEEP, '      if (played) { tp.sitOutHands = 0; tp.sitOutWarned = false; continue; }\n') });
    expect(old.k).toBe(60);
    expect(old.w.tp('a0').eliminated).toBe(false);
  });

  // The hole a checker measured on 2026-12-31 (83 hands away, never out): the phone of somebody who left signs in again by
  // itself after the server acted for him and before the hand ends, so "somebody plays the seat now" at its bust check.
  const HOLDS_TEST = " && !awayStreakHoldsUsed(t, tp)) skip = 'playing';";
  const noHoldLimit = (): Partial<typeof P> => {
    expect(P.helpers.split(HOLDS_TEST).length).toBe(2);
    return { helpers: P.helpers.replace(HOLDS_TEST, ") skip = 'playing';") };
  };
  /** One hand: the server acts for seat `i`, then `after` runs with the hand still on (the others call until then, then check or fold). */
  const serverActsThen = async (w: World, i: number, after: () => void) => {
    let acted = false;
    await w.playHand('TA', (a, t) => {
      if (a !== i) return !acted && (t.playerCall(a) || t.playerCheck(a));
      w.m.autoActForSeat('TA', t, i, 'away');
      if (!acted) {
        acted = true;
        expect(t.isHandInProgress()).toBe(true);
        after();
      }
      return true;
    });
    expect(acted).toBe(true);
  };
  /** A page of entrant a<i> signs in by itself (no tap): it gets the seat back, playing. */
  const signsIn = (w: World, sid: string, i: number) => {
    const s = w.mkSocket(sid, 100 + i);
    expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get(sid), 'resumeSession')).toMatchObject({ seatIndex: i });
  };
  const skips = (w: World) => w.logs.filter((l) => l.includes('tournament_sit_out_removal_skipped')).map((l) => JSON.parse(l.slice(l.indexOf('{'))).skip);
  /** Four at one table, a0 has played a hand and is gone; a league night with its first hour over (league: false = the weekly). */
  const a0Left = async (o: { league?: boolean; over?: Partial<typeof P> } = {}) => {
    const w = world({ layout: { TA: field('a', 4, 50000, 100) }, over: o.over });
    w.seatEveryoneExcept();
    if (o.league !== false) w.m.markLeagueFirstHour(w.tid, Date.now() - 1);
    await w.playHand('TA');
    w.m.awayStreakSeenAt('TA', 0);
    w.playerSessions.delete('S-a0');
    return w;
  };

  it('left for good, his phone drops and signs in again by itself in every hand, after the server acted for him: put off three times, out at the end of the 23rd hand; CONTROL: it held his seat for ever; the Sunday weekly is as before', async () => {
    const run = async (o: { league?: boolean; over?: Partial<typeof P> } = {}) => {
      const w = await a0Left(o);
      let k = 0;
      for (; k < 45 && !w.tp('a0').eliminated; k++) {
        await serverActsThen(w, 0, () => signsIn(w, `P${k}`, 0));
        w.playerSessions.delete(`P${k}`);                       // … and it is gone again
      }
      return { w, k };
    };
    const { w, k } = await run();
    expect(k).toBe(23);
    expect(w.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 4, sitOutHands: 23, removedFor: 'sat_out_limit', removedSatOutHands: 23 });
    expect(w.tp('a0').removedNoShow).toBeUndefined();
    expect(skips(w)).toEqual(['playing', 'playing', 'playing']);
    const old = await run({ over: noHoldLimit() });
    expect(old.k).toBe(45);
    expect(old.w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 45 });
    const weekly = await run({ league: false });
    expect(weekly.k).toBe(45);
    expect(weekly.w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 45 });
    expect(weekly.w.tp('a0')).not.toHaveProperty('sitOutHolds');
  });

  it('that never takes the seat of somebody who is back: he signs in during his 20th hand away and plays the next one -> in; gone again: a new run, with its own three; gone with no page: the next hand is the last', async () => {
    const w = await a0Left();
    preCount(w, 'a0', 19);
    await serverActsThen(w, 0, () => signsIn(w, 'P1', 0));
    expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 20, sitOutHolds: 1 });
    // He is there: he acts himself (a walk in between is no action of his).
    for (let g = 0; g < 3 && w.tp('a0').sitOutHands; g++) await w.playHand('TA');
    expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 0 });
    w.playerSessions.delete('P1');
    await w.playHand('TA');
    expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 1 });
    expect(w.tp('a0')).not.toHaveProperty('sitOutHolds');       // nothing left of the old run
    preCount(w, 'a0', 19);
    for (const n of [1, 2]) {
      await serverActsThen(w, 0, () => signsIn(w, `Q${n}`, 0));
      expect(w.tp('a0')).toMatchObject({ eliminated: false, sitOutHands: 19 + n, sitOutHolds: n });
      w.playerSessions.delete(`Q${n}`);
    }
    await w.playHand('TA');                                     // no page signs in any more: nothing puts it off
    expect(w.tp('a0')).toMatchObject({ eliminated: true, removedSatOutHands: 22 });
  });

  it('nor of somebody who comes back just before 7:00 PM with 45 hands away (he was there once, played no hand): the first hand end after it finds him back, the next hand is his', async () => {
    const n = nightOf();
    const { w, clock } = n;
    w.m.awayStreakSeenAt('TA', 1);
    n.leave('S-a1');
    preCount(w, 'a1', 45);
    clock.now = SEVEN - 10_000;
    await serverActsThen(w, 1, () => { signsIn(w, 'P1', 1); clock.now = SEVEN + 5_000; });   // the hand ends after 7:00 PM
    expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 46, sitOutHolds: 1 });
    expect(skips(w)).toEqual(['playing']);
    for (let g = 0; g < 3 && w.tp('a1').sitOutHands; g++) await w.playHand('TA');
    expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 0, playedAHand: true });
  });

  it.each([[20, true], [30, false]] as Array<[number, boolean]>)('the clock that runs out on his LAST hand of %d (league: %s) says so ("Come back this hand"), the one before it does not; then he is out; CONTROL: it said "more than N hands in a row" seconds before he was out', async (limit, league) => {
    const run = async (over?: Partial<typeof P>) => {
      const n = nightOf({ league, over });
      const { w } = n;
      await w.playHand('TA');                                   // he played a hand: only the hands in a row count
      preCount(w, 'a1', limit - 2);
      const s = w.live.get('S-a1');
      const clockOut = async () => {
        w.playerSessions.get('S-a1').sittingOut = false;        // (a sign-in gave him his seat back: it ends no run)
        await w.playHand('TA', n.clockRunsOut(1));
        return evs(s, 'sitOutToggled').pop();
      };
      const lastButOne = await clockOut();
      expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: limit - 1 });
      const last = await clockOut();
      expect(w.tp('a1')).toMatchObject({ eliminated: true, removedSatOutHands: limit });
      expect(w.tp('a1').removedNoShow).toBeUndefined();
      return { lastButOne, last };
    };
    const told = { sittingOut: true, reason: 'timeout', tableId: 'TA', protectedUntil: null, handsLimit: limit };
    expect(await run()).toEqual({ lastButOne: { ...told, noShowDue: false }, last: { ...told, noShowDue: true } });
    const LAST_HAND = '      noShowDue: awayStreakNoShowDue(t, tp, now) || lastHand,\n';
    expect(P.absentClock.split(LAST_HAND).length).toBe(2);
    const old = await run({ absentClock: P.absentClock.replace(LAST_HAND, '      noShowDue: awayStreakNoShowDue(t, tp, now),\n') });
    expect(old.last).toEqual({ ...told, noShowDue: false });
  });

  // A night dealt late: fewer than two signed up, or nobody here, at 6:00 PM. No seat, so nothing at a seat, could say "he is here".
  it('a night DEALT LATE at 7:00 PM: who signed up or was online after 6:00 PM was not "gone from start time": his first missed clock does not put him out; who was last seen before 6:00 PM still goes; CONTROL: all of them went', async () => {
    const run = async (night: boolean) => {
      const n = nightOf({ league: false });                     // (the mark is this test's own)
      const { w, clock } = n;
      clock.now = SEVEN;
      const registrants = [
        { playerId: 'a0', registeredAt: SIX - 60 * MIN, lastOnlineAt: SEVEN },            // signed up at 5:00 PM, here at the deal
        { playerId: 'a1', registeredAt: SEVEN - 20_000 },                                 // signed up at 6:59:40 PM
        { playerId: 'a2', registeredAt: SIX - 60 * MIN, lastOnlineAt: SIX - 2 * MIN },    // last seen at 5:58 PM
        { playerId: 'a3', registeredAt: SIX - 60 * MIN },                                 // never seen since he signed up
        { playerId: 'gone', registeredAt: SEVEN - 20_000, lastOnlineAt: SEVEN },          // not in the field (released): nothing
      ];
      expect(w.m.markLeagueFirstHour(w.tid, SEVEN, ...(night ? [{ scheduledAt: SIX, registrants }] : []))).toBe(5);
      const ids = ['a0', 'a1', 'a2', 'a3', 'a4'];
      const there = ids.filter((p) => w.tp(p).seenSinceStart);
      n.leave('S-a2');
      n.leave('S-a3');
      clock.now = SEVEN + 20_000;
      const a1 = n.clockRunsOut(1);
      await w.playHand('TA', (a, t) => {                       // nobody folds: his turn comes, his clock runs out
        if (a1(a, t)) return true;
        if (!w.m.seatHasPlayingSession('TA', a)) return false;
        if (!t.playerCheck(a)) t.playerCall(a);
        return true;
      });
      expect(w.tp('a1').playedAHand).toBeUndefined();
      return { there, out: ids.filter((p) => w.tp(p).eliminated), log: w.logs.filter((l) => l.includes('tournament_no_show_protected')) };
    };
    const { there, out, log } = await run(true);
    expect(there).toEqual(['a0', 'a1']);
    expect(out).toEqual(['a2', 'a3']);
    expect(log).toEqual([expect.stringContaining('"entrants":5,"hereAfterStart":2}')]);
    const old = await run(false);
    expect(old.there).toEqual([]);
    expect(old.out).toEqual(['a1', 'a2', 'a3']);
    expect(old.log).toEqual([expect.stringContaining('"entrants":5}')]);
  });

  it.each([[0, 0], [30_000, 0], [60_000, 0], [60_001, 5]] as Array<[number, number]>)('dealt %d ms after 6:00 PM with everybody online: %d marked as there (on time an open page is not a person: nobody)', (lateMs, marked) => {
    const n = nightOf({ league: false });
    n.clock.now = SIX + lateMs;
    const registrants = ['a0', 'a1', 'a2', 'a3', 'a4'].map((playerId) => ({ playerId, registeredAt: SIX - 30 * MIN, lastOnlineAt: SIX + lateMs + 1 }));
    n.w.m.markLeagueFirstHour(n.w.tid, SEVEN, { scheduledAt: SIX, registrants });
    expect(n.w.tm.getTournament(n.w.tid)!.players.filter((p) => p.seenSinceStart)).toHaveLength(marked);
  });

  it('BEFORE the start nothing makes him "there": he signed in and sat at his early-room seat at 5:58 PM, tapped I\'m back, and left -> out at the first hand end after 7:00 PM', async () => {
    const n = nightOf({
      away: ['a1'],
      beforeStart: (w) => {
        const s = w.mkSocket('S-a1', 101);
        expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-a1'), 'test')).toMatchObject({ seatIndex: 1 });
        w.m.awayStreakResetAt('TA', 1, 'back');
        w.playerSessions.delete('S-a1');
      },
    });
    expect(n.w.tp('a1').seenSinceStart).toBeUndefined();
    preCount(n.w, 'a1', 8);
    n.clock.now = SEVEN + 1000;
    await n.w.playHand('TA');
    expect(n.w.tp('a1')).toMatchObject({ eliminated: true, sitOutHands: 9, removedNoShow: true });
  });

  it('seated ABSENT after the start (no live socket): never there -> out at the first hand end after 7:00 PM', async () => {
    const n = nightOf();
    n.signUp('ghost', 160, SIX + 5 * MIN, false);
    expect(n.w.tp('ghost').seenSinceStart).toBeUndefined();
    preCount(n.w, 'ghost', 4);
    n.clock.now = SEVEN + 1000;
    await n.w.playHand('TA');
    expect(n.w.tp('ghost')).toMatchObject({ eliminated: true, sitOutHands: 5, removedNoShow: true });
  });

  it('PLAYED a hand, then gone: 19 hands and he is in, the 20th at 6:40 PM and he is out; the Sunday weekly keeps him at 20 and removes him at 30', async () => {
    const run = async (league: boolean) => {
      const n = nightOf({ league });
      await n.w.playHand('TA');
      expect(n.w.tp('a1').playedAHand).toBe(true);
      n.leave('S-a1');
      preCount(n.w, 'a1', 18);
      n.clock.now = SIX + 39 * MIN;
      await n.w.playHand('TA');
      expect(n.w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 19 });
      n.clock.now = SIX + 40 * MIN;
      await n.w.playHand('TA');
      return n;
    };
    const league = await run(true);
    expect(league.w.tp('a1')).toMatchObject({ eliminated: true, sitOutHands: 20, removedSatOutHands: 20 });
    expect(league.w.tp('a1').removedNoShow).toBeUndefined();
    const weekly = await run(false);
    expect(weekly.w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 20 });
    expect(weekly.w.m.awayStreakViewOf(weekly.w.tid, weekly.TA, 1)).toEqual({ handsSatOut: 20, handsLimit: 30, handsLeft: 10, protectedUntil: null });
    preCount(weekly.w, 'a1', 29);
    await weekly.w.playHand('TA');
    expect(weekly.w.tp('a1')).toMatchObject({ eliminated: true, sitOutHands: 30, removedSatOutHands: 30 });
  });

  it('was there, never played a hand, gone for more than 20 hands before 7:00 PM: kept until then (and told so), out at the first hand end after it with his REAL number, not as a no-show', async () => {
    const n = nightOf();
    const { w, clock, TA } = n;
    await n.wire('S-a1').handlers.playerBack({ tableId: 'TA' });
    n.leave('S-a1');
    preCount(w, 'a1', 18);
    clock.now = SIX + 40 * MIN;
    await w.playHand('TA');
    // One hand left at 6:40 PM: he is NOT removed at the next hand's end, so he is told 7:00 PM, never "come back this hand".
    expect(w.m.awayStreakViewOf(w.tid, TA, 1)).toEqual({ handsSatOut: 19, handsLimit: 20, handsLeft: 1, protectedUntil: SEVEN });
    await w.playHand('TA');
    // At the limit, only the first hour still keeps him.
    expect(w.tp('a1')).toMatchObject({ eliminated: false, sitOutHands: 20 });
    expect(w.m.awayStreakViewOf(w.tid, TA, 1)).toEqual({ handsSatOut: 20, handsLimit: 20, handsLeft: 0, protectedUntil: SEVEN });
    expect(w.m.awayStreakStats.protectedHands).toBe(1);
    preCount(w, 'a1', 26);
    clock.now = SEVEN + 1000;
    await w.playHand('TA');
    expect(w.tp('a1')).toMatchObject({ eliminated: true, sitOutHands: 27, removedSatOutHands: 27 });
    expect(w.tp('a1').removedNoShow).toBeUndefined();
  });

  it('the 3-hand warning at 6:50 PM tells each what is true for him: never there -> late entry; was there -> 17 hands', async () => {
    const n = nightOf({ away: ['a0', 'a1'] });
    const { w } = n;
    const lobby0 = w.mkSocket('L0', 100);
    const lobby1 = w.mkSocket('L1', 101);
    w.m.awayStreakSeenAt('TA', 1);                              // a1 was at his seat for a moment
    n.clock.now = SEVEN - 10 * MIN;
    await hands(w, 'TA', 3);
    expect(evs(lobby0, 'tournamentSitOutWarning')).toEqual([{
      tournamentId: w.tid, tableId: 'TA', handsSatOut: 3, handsLimit: 20, handsLeft: 17, protectedUntil: SEVEN,
      message: 'You have sat out 3 hands in a row. If you are still away when late entry closes, you will be removed from the tournament.',
    }]);
    expect(evs(lobby1, 'tournamentSitOutWarning')).toEqual([{
      tournamentId: w.tid, tableId: 'TA', handsSatOut: 3, handsLimit: 20, handsLeft: 17, protectedUntil: null,
      message: 'You have sat out 3 hands in a row. Come back within 17 hands or you will be removed from the tournament.',
    }]);
  });

  // What he is told follows what comes LATER for him: 20 hands away, or 7:00 PM (nobody who has not played a hand goes before it).
  // [minutes to 7:00 PM, hands away, what he is told]
  it.each([
    [50, 3, 'time'], [40, 0, 'time'], [30, 1, 'time'], [25, 1, 'hands'], [20, 3, 'hands'], [20, 5, 'time'], [2, 19, 'time'], [1, 19, 'hands'], [1, 20, 'time'], [0.4, 0, 'hands'],
  ] as Array<[number, number, 'time' | 'hands']>)('was there, no hand played, %d min before 7:00 PM with %d hands away -> told the %s (timeout frame, view); never there -> always the time; the weekly -> always the hands', async (left, away, told) => {
    const n = nightOf();
    const { w, TA } = n;
    w.m.awayStreakSeenAt('TA', 1);
    for (const pid of ['a1', 'a2']) preCount(w, pid, away);
    n.clock.now = SEVEN - left * MIN;
    const until = told === 'time' ? SEVEN : null;
    expect(w.m.timeoutSitOutFirstHourFields('TA', 1)).toEqual({ protectedUntil: until, noShowDue: false, handsLimit: 20 });
    expect(w.m.timeoutSitOutFirstHourFields('TA', 2)).toEqual({ protectedUntil: SEVEN, noShowDue: false, handsLimit: 20 });
    if (away > 0) {
      expect(w.m.awayStreakViewOf(w.tid, TA, 1)).toEqual({ handsSatOut: away, handsLimit: 20, handsLeft: 20 - away, protectedUntil: until });
      expect(w.m.awayStreakViewOf(w.tid, TA, 2)).toMatchObject({ protectedUntil: SEVEN });
    }
    w.tp('a1').playedAHand = true;                              // once he played a hand only the hands count
    expect(w.m.timeoutSitOutFirstHourFields('TA', 1)).toMatchObject({ protectedUntil: null });
    restoreClock?.(); restoreClock = null;
    const weekly = nightOf({ league: false });
    weekly.clock.now = SEVEN - left * MIN;
    expect(weekly.w.m.timeoutSitOutFirstHourFields('TA', 1)).toEqual({ protectedUntil: null, noShowDue: false, handsLimit: 30 });
  });

  it('late entry held open past 7:00 PM: signed up at 7:10 PM, his first clock runs out -> in; CONTROL: the rule until 2026-12-30 removed him at that hand\'s end', async () => {
    const run = async (over?: Partial<typeof P>) => {
      const n = nightOf({ over });
      const { i } = n.signUp('late', 150, SEVEN + 10 * MIN);
      await n.w.playHand('TA', n.clockRunsOut(i));
      return n.w.tp('late');
    };
    expect(await run()).toMatchObject({ eliminated: false, sitOutHands: 1, seenSinceStart: true });
    expect(await run(until1230())).toMatchObject({ eliminated: true, removedNoShow: true });
  });

  it('every other tournament has no such mark: I\'m back, Sit Out, a sign-in, a chat line, "Go to my table", Back to Lobby, a late entry and a re-entry leave seenSinceStart unset, the limit is 30', async () => {
    const n = nightOf({ league: false, away: ['a2'] });
    const { w } = n;
    const sock = n.wire('S-a1');
    await sock.handlers.playerBack({ tableId: 'TA' });
    await sock.handlers.sitOut({ tableId: 'TA', sittingOut: true });
    const s = w.mkSocket('S-a2', 102);
    expect(w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-a2'), 'test')).toMatchObject({ seatIndex: 2 });
    preCount(w, 'a2', 5);
    const sock2 = n.wire('S-a2');
    await sock2.handlers.chatMessage({ message: 'hi', tableId: 'TA' });
    await sock2.handlers.returnToTournamentSeat({ tournamentId: w.tid });
    await sock2.handlers.leaveTable();
    expect(w.tp('a2').sitOutHands).toBe(5);                     // none of them ends a run there
    n.signUp('late', 150, SIX + 30 * MIN);
    w.tm.eliminatePlayer(w.tid, 'a3');
    expect(w.tm.reinstateForReentry(w.tid, 'a3', 50000)).toBe(true);
    for (const p of w.tm.getTournament(w.tid)!.players) expect(p).not.toHaveProperty('seenSinceStart');
    expect(w.m.awayStreakLimitOf(w.tm.getTournament(w.tid))).toBe(30);
    expect(w.m.awayStreakLimitOf(null)).toBe(30);
    expect([...w.stubbed].filter((x) => /awayStreak|SIT_OUT|seenSince/.test(x))).toEqual([]);
  });
});

describe('wiring + locks (source)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  it('handleHandComplete counts right after the capture and before its first await; the check runs after', () => {
    const hhc = fnSrc('async function handleHandComplete(');
    const cap = hhc.indexOf('const tournamentBustCheck = captureTournamentBustCheck(tableId, table, results);');
    const count = hhc.indexOf('awayStreakAtHandEnd(tableId, table, tournamentBustCheck);');
    expect(cap).toBeGreaterThan(0);
    expect(count).toBeGreaterThan(cap);
    expect(count).toBeLessThan(hhc.indexOf('await mergeUserStats('));   // the first await
    expect(hhc.indexOf("runTournamentBustCheck(tableId, table, tournamentBustCheck, 'hand_complete');")).toBeGreaterThan(count);
  });

  it('the resets are wired: I\'m back, acting from sit-out, any voluntary action; a restore resets nothing and ends no first hour', () => {
    expect(handlerSrc('playerBack', '\n  });\n')).toContain("awayStreakResetAt(session.tableId, session.seatIndex, 'back');");
    // Review fix (2026-11-26) — the sit-IN branch of 'sitOut' (the app's "Sitting Out · I'm back" button), never its sit-out branch.
    const sitOut = handlerSrc('sitOut', '\n  });\n');
    const sitIn = sitOut.indexOf('// Returning from sit-out');
    expect(sitIn).toBeGreaterThan(0);
    expect(sitOut.indexOf("awayStreakResetAt(session.tableId, session.seatIndex, 'back');")).toBeGreaterThan(sitIn);
    expect(sitOut.split('awayStreakResetAt(').length).toBe(2);
    expect(fnSrc('function returnTournamentSessionFromSitOut(')).toContain("awayStreakResetAt(session.tableId, session.seatIndex, 'action');");
    const action = handlerSrc('action', '\n  );\n');
    expect(action).toContain("else awayStreakResetAt(session.tableId, session.seatIndex, 'action');");
    // 2026-11-26 (owner: "seated before 6 and then leaves before never played a hand") — a sign-in /
    // restore ends NO first hour any more (only a played hand end does), and resets no run.
    for (const src of [fnSrc('function restoreAbsentTournamentSeat('), SEAT_RESTORE_SRC]) {
      expect(src).not.toContain('awayStreakResetAt');
      expect(src).not.toContain('sitOutProtectedUntil');
      expect(src).not.toContain('playedAHand');
      expect(src).not.toContain('awayStreakArrivedAt');
      // 2026-12-31 — but it says "he was there" (once), so the hour's end alone never removes him.
      expect(src.split('awayStreakSeenAt(').length).toBe(2);
    }
    // 2026-12-31 — also tapping Sit Out (its sit-out branch), and every reset (I'm back, sitting in, an action).
    expect(sitOut.indexOf('awayStreakSeenAt(session.tableId, session.seatIndex);')).toBeGreaterThan(0);
    expect(sitOut.indexOf('awayStreakSeenAt(session.tableId, session.seatIndex);')).toBeLessThan(sitIn);
    expect(sitOut.split('awayStreakSeenAt(').length).toBe(3);                    // … and again when he was sat out already
    expect(fnSrc('function awayStreakResetAt(')).toContain('    if (awayStreakIsLeague(tournamentManager.getTournament(tournamentId))) tp.seenSinceStart = true;');
    // His own tap on "Go to my table" / Return: an I'm back on a league night only; every other way back only a sign of him.
    expect(fnSrc('function restoreAbsentTournamentSeat(')).toContain("  if (via === 'returnToTournamentSeat') awayStreakReturnTapAt(tableId, seatIndex);\n  else awayStreakSeenAt(tableId, seatIndex);");
    expect(fnSrc('function awayStreakReturnTapAt(')).toContain("if (tournamentId && awayStreakIsLeague(tournamentManager.getTournament(tournamentId))) awayStreakResetAt(tableId, seatIndex, 'back');");
    expect(handlerSrc('returnToTournamentSeat', '\n  });\n').split('awayStreakReturnTapAt(').length).toBe(2);
    // A line in the table chat (after its gates), a leave of his own (never a kept seat of a dropped connection).
    expect(handlerSrc('chatMessage', '\n  });\n').split('awayStreakSeenAt(').length).toBe(2);
    expect(fnSrc('function keepTournamentSeatOnLeave(')).toContain('  if (voluntary) awayStreakSeenAt(session.tableId, session.seatIndex);');
    for (const tap of ['emote', 'tableReaction', 'showMuckedHand']) expect(handlerSrc(tap, '\n  });\n').split('awayStreakSeenAt(').length).toBe(2);
    // Every sign-in (the one hook they all run last): also one that gives him no seat.
    expect(fnSrc('function tellKeptTournamentSeats(').split('awayStreakSignedIn(auth);').length).toBe(2);
    expect(SRC.split('awayStreakSignedIn(').length).toBe(3);                    // its definition and that call
    // Never the app's own inactivity signal, nor a clock that ran out: nobody touched anything.
    expect(handlerSrc('playerAFK', '\n  });\n')).not.toContain('awayStreakSeenAt');
    expect(fnSrc('function sitOutTournamentSeatAfterTimeout(')).not.toContain('awayStreakSeenAt');
    // Late entry and re-entry mark it themselves (TournamentManager; the register handler's fallback).
    expect(read('src/game/TournamentManager.ts').split('seenSinceStart').length).toBeGreaterThan(3);
    expect(SRC).toContain("if (typeof tournament.leagueFirstHourUntil === 'number') tp.seenSinceStart = true;");
    expect(SRC).not.toContain('function awayStreakArrivedAt(');
    expect(SRC).not.toContain('sitOutProtectedUntil');
    expect(fnSrc('function awayStreakResetAt(')).not.toContain('playedAHand');
    // The ONE writer of playedAHand: a played hand end (never cleared, a re-entry keeps it).
    expect(SRC.split('playedAHand = ').length).toBe(2);
    expect(fnSrc('function awayStreakAtHandEnd(')).toContain('      if (acted || played) tp.playedAHand = true;');
    // Review fix (2026-11-26) — a session at the hand end plays it only when the server never acted for the seat.
    expect(fnSrc('function awayStreakAtHandEnd(')).toContain(NEW_PLAYED);
    expect(fnSrc('function awayStreakServerActed(')).toContain("if (e.auto || e.action === 'folded (left table)') return true;");
    const tmSrc = read('src/game/TournamentManager.ts');
    const clearAt = tmSrc.indexOf('export function clearAwayStreak(');
    const clear = tmSrc.slice(clearAt, tmSrc.indexOf('\n}\n', clearAt));
    expect(clear).toContain('delete p.sitOutHands;');
    expect(clear).not.toContain('playedAHand');
    expect(tmSrc).not.toContain('sitOutProtectedUntil');
  });

  it('both league start paths mark the NIGHT (nobody named); the gameState carries mySitOutLimit (always present); the lobby item says 20 for a league night, 30 for every other', () => {
    // 2026-11-26 (owner 2026-11-25 11:15 PM) — no list of "never arrived" no-shows: the whole night.
    const tick = fnSrc('function tickQualifierAutoStart(');
    expect(tick).toContain('if (noShowsSeatedAbsent(qt.kind)) markLeagueFirstHour(result.tournamentId, qualifierWindows(scheduledTime, qt.qualifierType).lateRegUntil, { scheduledAt: scheduledTime, registrants: qt.players });');
    expect(tick.split('markLeagueFirstHour(').length).toBe(2);
    const deal = fnSrc('function runPreStartDeal(');
    // Review fix (2026-11-26) — in the ALWAYS-run part (its own try), after the (1)-(6) try, before the hold ends.
    const markAt = deal.indexOf('      const leagueStart = new Date(qt.scheduledAt).getTime();\n      markLeagueFirstHour(tournamentId, qualifierWindows(leagueStart, qt.qualifierType).lateRegUntil, { scheduledAt: leagueStart, registrants: qt.players });');
    expect(markAt).toBeGreaterThan(deal.indexOf("step: 'prepare'"));
    expect(markAt).toBeLessThan(deal.indexOf("tournamentManager.pauseTournament(tournamentId, false, 'prestart');"));
    expect(deal).toContain('if (qt && qt.tournamentId === tournamentId && noShowsSeatedAbsent(qt.kind) && tournamentManager.getTournament(tournamentId)?.status === \'running\') {');
    expect(deal).not.toContain('if (keepNoShows) markLeagueFirstHour(');
    expect(deal.split('markLeagueFirstHour(').length).toBe(2);
    expect(deal).not.toContain('noShowIds');
    expect(SRC).not.toContain('markNoShowProtection');
    // Only those two starts mark a night (a weekly / monthly / any other tournament never has a first hour).
    expect(SRC.split('markLeagueFirstHour(').length).toBe(4);   // the two calls + the definition
    expect(SRC.split('leagueFirstHourUntil = ').length).toBe(2);
    expect(fnSrc('function markLeagueFirstHour(')).toContain('t.leagueFirstHourUntil = until;');
    const gs = fnSrc('function getGameStateForPlayer(');
    expect(gs).toContain('stateObj.mySitOutLimit = stateTournamentId && playerSeatIndex >= 0');
    expect(gs).toContain('(awayStreakViewOf(stateTournamentId, table, playerSeatIndex) ?? null) : null;');
    expect(fnSrc('function qualifierListItem(')).toContain('sitOutLimitHands: isLeague ? 20 : 30,');
    expect(SRC).toContain('const TOURNAMENT_SIT_OUT_HANDS_LIMIT = 30;');
    expect(SRC).toContain('const LEAGUE_SIT_OUT_HANDS_LIMIT = 20;');
    // Health says both numbers.
    expect(SRC).toContain('handsLimit: TOURNAMENT_SIT_OUT_HANDS_LIMIT, leagueHandsLimit: LEAGUE_SIT_OUT_HANDS_LIMIT,');
    // The cash rule is untouched.
    expect(SRC).toContain('const SIT_OUT_HANDS_LIMIT = 30;');
  });

  it('the elimination notices carry the reason (spectator switch, direct, hand-for-hand room copy, TournamentManager room copy)', () => {
    expect(fnSrc('function tellTournamentBustNow(')).toContain('...removalNoticeFields(tournamentId, bust.playerId),');
    expect(fnSrc('function noticeTournamentEliminationToEntrant(')).toContain('...removalNoticeFields(tournamentId, playerId),');
    expect(fnSrc('function emitHandForHandRoomBust(')).toContain('...removalNoticeFields(tournamentId, payload.playerId),');
    expect(read('src/game/TournamentManager.ts')).toContain("...(player.removedFor ? { reason: player.removedFor, handsSatOut: player.removedSatOutHands, ...(player.removedNoShow ? { noShow: true } : {}) } : {}),");
    // Review fix (2026-11-26): the no-show flag rides on every copy (removalNoticeFields, the sign-in notice).
    expect(fnSrc('function removalNoticeFields(')).toContain('...(tp.removedNoShow ? { noShow: true as const } : {})');
    // Review fix (2026-11-26): + the queued notice's own noShow (the record is pruned an hour after the finish).
    expect(fnSrc('function tellRemovalSignInNotices(')).toContain('...(tp?.removedNoShow || n.noShow ? { noShow: true as const } : {}),');
    expect(fnSrc('function queueRemovalSignInNotice(')).toContain('handsSatOut: tp.removedSatOutHands ?? awayStreakLimitOf(t), noShow: !!tp.removedNoShow,');
    // The timeout's first-hour fields ride ONLY on the timeout's sitOutToggled.
    expect(SRC.split('...firstHour }').length).toBe(2);
    expect(fnSrc('function sitOutTournamentSeatAfterTimeout(')).toContain("emit('sitOutToggled', { sittingOut: true, reason: 'timeout', tableId, ...firstHour });");
  });

  it('a removal is a DURABLE audit row (it decides places / seats); the warning stays stdout-only', () => {
    const durable = slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);');
    expect(durable).toContain("'TOURNAMENT_SIT_OUT_REMOVED'");
    expect(durable).not.toContain("'TOURNAMENT_SIT_OUT_WARNED'");
  });

  it('canonical-features.txt locks the tokens', () => {
    const manifest = read('canonical-features.txt');
    for (const tok of [
      'TOURNAMENT_SIT_OUT_HANDS_LIMIT = 30', 'TOURNAMENT_SIT_OUT_WARN_AT = 3', 'tournamentSitOutWarning', 'tournament_sit_out_warned',
      'TOURNAMENT_SIT_OUT_WARNED', 'tournament_sit_out_removed', 'TOURNAMENT_SIT_OUT_REMOVED', 'sat_out_limit', 'mySitOutLimit',
      'sitOutLimitHands', 'tournamentSitOutLimit', 'tournament_no_show_protected', 'tournament_sit_out_removal_told_on_sign_in',
    ]) expect(manifest).toContain(tok);
    // Review fix (2026-11-26) tokens.
    // + the owner's first-hour rule (2026-11-26): the night's mark and the one played-a-hand writer.
    for (const tok of ['function awayStreakNoShowDue(', 'removedNoShow', 'function markLeagueFirstHour(', 'leagueFirstHourUntil', 'tp.playedAHand = true', 'function awayStreakServerActed(']) {
      expect(manifest.split('\n')).toContain(tok);
      expect(SRC + read('src/game/TournamentManager.ts')).toContain(tok);
    }
    // Review fixes (2026-11-26, tourney-1126): the renamed / new health counters, the timeout's first-hour fields, the kept place.
    for (const tok of ['firstHourEntrants', 'noShowsAtHourEnd', 'tournament_no_shows_at_hour_end', 'function timeoutSitOutFirstHourFields(', 'keptFinishPositionOf']) {
      expect(manifest.split('\n')).toContain(tok);
      expect(SRC + read('src/game/TournamentManager.ts')).toContain(tok);
    }
    // 2026-12-31 (owner: gone the whole first hour, or 20 straight hands) tokens.
    for (const tok of [
      'LEAGUE_SIT_OUT_HANDS_LIMIT = 20', 'function awayStreakSeenAt(', 'seenSinceStart', 'leagueHandsLimit', 'sitOutLimitHands: isLeague ? 20 : 30',
      'function awayStreakReturnTapAt(', 'LEAGUE_DEALT_LATE_MS', 'hereAfterStart', 'resetsBySeen', 'function awayStreakSignedIn(',
    ]) {
      expect(manifest.split('\n')).toContain(tok);
      expect(SRC + read('src/game/TournamentManager.ts')).toContain(tok);
    }
    expect(slice('const awayStreakStats = {', '\n};\n')).not.toContain('noShowsProtected');
    expect(SRC).not.toContain('awayStreakStats.noShowsProtected');
    // No token of the replaced "never arrived" rule is left in the manifest.
    for (const gone of ['markNoShowProtection', 'sitOutProtectedUntil', 'awayStreakArrivedAt']) expect(manifest).not.toContain(gone);
    // The existing locks stay.
    for (const tok of ['tournament_timeout_sit_out', 'QUALIFIER_NO_SHOW_SEATED_ABSENT']) expect(manifest).toContain(tok);
  });

  it('the CASH sit-out lock cannot be satisfied by the tournament constant (review fix 2026-11-26: \'SIT_OUT_HANDS_LIMIT = 30\' was a substring of it)', () => {
    const tokens = read('canonical-features.txt').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(tokens).toContain('const SIT_OUT_HANDS_LIMIT = 30');
    expect(tokens).not.toContain('SIT_OUT_HANDS_LIMIT = 30');
    // The CI check is `blob.includes(token)`: with the cash constant gone (or changed), only the
    // tournament line is left, and the cash token must then be MISSING.
    const cashLine = 'const SIT_OUT_HANDS_LIMIT = 30;';
    expect(SRC).toContain(cashLine);
    const withoutCash = SRC.replace(cashLine, 'const SIT_OUT_HANDS_LIMIT = 20;');
    expect(withoutCash.includes('const SIT_OUT_HANDS_LIMIT = 30')).toBe(false);
    expect(withoutCash.includes('const TOURNAMENT_SIT_OUT_HANDS_LIMIT = 30')).toBe(true);
    // CONTROL: the old bare token still "passed" with the cash constant changed.
    expect(withoutCash.includes('SIT_OUT_HANDS_LIMIT = 30')).toBe(true);
  });
});
