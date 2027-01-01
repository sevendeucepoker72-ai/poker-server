/**
 * 2026-10-10 — the tournament REBALANCE, follow-up to F1 (owner: "fix all").
 *
 * P1. The rebalance stranded ALIVE entrants. checkRebalance broke tables with
 * no capacity check (TA 6 / TB 4 alive: TB's 4 players met 3 free seats on TA
 * — one was left without a seat and the tournament could never finish), and a
 * BUSTED seat (handleHandComplete leaves it occupied: eliminated, 0 chips)
 * looked taken, so a moved player found "no empty seats" at a table with
 * room. Now a table is broken only when the other tables' free seats (empty +
 * busted, the busted ones stood up right before the move) hold every player
 * it moves; otherwise the short table plays on. A table is also never broken
 * in the MIDDLE of a hand (its pot would be left behind on a table about to be
 * removed) — the break waits for that table's hand boundary — and a 0-chip
 * player the bust check is eliminating right now is not moved (he used to be
 * resurrected on the target table with his STARTING stack).
 *
 * P2. The rebalance's "restart hands on tables that were waiting" step ran
 * inside the bust's elimination — i.e. inside a table's own 'handResult' emit
 * — and started that table's NEXT hand there: determineWinners then revealed
 * the NEW hand's deck seed (published by the unauthenticated /api/fairness
 * endpoints) and never the finished hand's. Now the restart hands a finished
 * table to the hand-boundary scheduler, and PokerTable refuses startNewHand
 * while a hand is completing (and reveals the commitment it read BEFORE any
 * listener ran).
 *
 * P6. The rebalance moved a human's session only through the socket he
 * REGISTERED with; a player who had reconnected since stayed on the broken
 * table while his stack played on at the new one. Now every live session at
 * his old seat, on any socket, and his reservation, follow the stack.
 *
 * Q1/Q2 (2026-10-10, review of P1). The 'pending bust is never moved' skip
 * assumed the rebalance ran INSIDE the broken table's own bust loop: when
 * ANOTHER table's bust (or the 5s sweep) broke a table whose bust check was
 * still in its DB awaits, the 0-chip entrant was neither moved nor (the table
 * having left tournamentTables) ever eliminated — the tournament could never
 * finish. Now such a break is DEFERRED until that bust check has run, and the
 * bust check resolves a just-broken table's tournament through the broken-table
 * registry. And the mover's seat is his LIVE seat (occupied, not eliminated):
 * a re-entered qualifier player's OLD busted seat carries the same playerId.
 *
 * Everything runs the REAL source of src/index.ts (sliced + transpiled) with
 * the REAL PokerTable and TournamentManager.
 */
import { PokerTable, GamePhase } from '../src/game/PokerTable';
import { TournamentManager, DEFAULT_BLIND_LEVELS } from '../src/game/TournamentManager';
// R2 (C3, 2026-10-11): startQualifierTournament runs the qualifier structure (qualifierBlindLevels).
import { qualifierBlindLevels } from '../src/game/qualifierSchedule';
// 2026-11-21 (Online League) — startQualifierTournament reads the event config (its name, tables, level length).
import { qualifierEventConfig } from '../src/game/qualifierSchedule';
import { planHandStartGate, masterIdFromStats, resolveSessionMasterId, HAND_GATE_MAX_STATUS_AGE_MS } from '../src/auth/playGate';
import { cleanReason, NO_REASON_TEXT } from '../src/auth/localBanMirror';
import { OmahaTable } from '../src/game/variants/OmahaTable';
import { SevenStudTable } from '../src/game/variants/SevenStudTable';
import { SRC, slice, fnSrc, handlerSrc, load, flush, deferred, SEAT_TEARDOWN_SRC, SEAT_SESSION_FOR_SRC, SEAT_RESTORE_SRC, JOIN_PRECHECK_SRC } from './helpers/indexSource';
// 2026-12-27 — the end-of-hand window (its arithmetic, real).
import { handEndLeftMs, openHandEndWindow, runoutFromBoard } from '../src/game/handEndWindow';
// 2026-10-22 — the overflow-table manifest lock (C9).
import fs from 'fs';
import path from 'path';
// 2026-10-23 (qualifier lifecycle S1) — startQualifierTournament's seat draw (crypto randomInt).
import { randomInt, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

const P = {
  absentIds: slice('const ABSENT_SEAT_MASTER_ID_TTL_MS', '\n}\n'),
  absentSeatMasterId: fnSrc('function absentSeatMasterId('),
  brokenTables: slice('const brokenTournamentTables = new Map', 'brokenTournamentTables.has(tableId);\n}\n'),
  isTournamentReservation: fnSrc('function isTournamentReservation('),
  // 2026-12-27 — the end-of-hand window. No record is made unless a test notes one (noteHandEndWindow).
  handEndWindow: slice('// ===== End-of-hand window (owner 2026-12-27) =====', '// ===== end end-of-hand window =====\n'),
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
  // R3 (S3-2) — handleHandComplete's per-seat chips-won resolution (gated: never a tournament hand).
  chipsWonSeats: fnSrc('function chipsWonSeatsOfHand(') + fnSrc('function dealtInSeatAccount('),
  events: slice('  tournamentManager.onEvent(tournamentId, (event, data) => {', '\n  });\n', SRC.indexOf('function bootstrapTournamentTables(')),
  // S1/S2/M3 (2026-10-10): the socket 'startHand' and 'returnToTournamentSeat' handlers, the seat-keep
  // region (keepTournamentSeatOnLeave / restoreAbsentTournamentSeat / detachTournamentEntrantSockets),
  // the disconnect's reservation (the keep reuses it) and the account switch.
  startHand: handlerSrc('startHand', '\n  });\n'),
  returnToTournament: handlerSrc('returnToTournamentSeat', '\n  });\n'),
  seatKeep: slice('// ===== Tournament seat kept on leave', '// ===== end tournament seat kept on leave =====\n'),
  // 2026-10-21 (gameplay S6): + the restore block (isDeadTournamentSeat — G184; the F80 claims the disconnect uses).
  departure: fnSrc('function otherSessionHoldsSeat(') + fnSrc('function reserveSeatForDeparture(') + fnSrc('function cashOutAdditionalSeatsOnDeparture(') + SEAT_RESTORE_SRC,
  noteNotCashed: fnSrc('function noteTournamentReservationNotCashed('),
  accountSwitch: slice('const socketAccountSwitches = {', '\n}\n'),
  // Round 5 (2026-10-10): the REAL seat / spectate handlers P-g covers and the admin removals (P-f gap).
  quickHeadsUp: handlerSrc('quickHeadsUp', '\n  });\n'),
  joinByInviteCode: handlerSrc('joinByInviteCode', '\n  });\n'),
  spectate: slice("socket.on('spectate', async", '\n  });\n'),
  adminKick: handlerSrc('adminKickPlayer', '\n  });\n'),
  adminIPBan: handlerSrc('adminIPBan', '\n  });\n'),
  // Round 6 (2026-10-10): spectateNextTable (pe5 X5 — a busted player's dead seat) and banUser (P-k).
  spectateNextTable: handlerSrc('spectateNextTable', '\n  });\n'),
  banUser: handlerSrc('banUser', '\n  });\n'),
  // S8 fix-up (2026-10-21): 'stopSpectating' (Back to Lobby from a busted seat ends its dead session).
  stopSpectating: handlerSrc('stopSpectating', '\n  });\n'),
  // R3 (K1-6): restoreAbsentTournamentSeat gives the session its fast-mode choice back and tells the socket.
  fastModeRestore: fnSrc('function restoreFastModeOnSeatRestore('),
  // Z1 (2026-10-10): the main (last-registered) disconnect handler — its seat reserve runs after the save await.
  disconnect: slice("  socket.on('disconnect', async (reason: unknown = '') => {\n    console.log(`Player disconnected: ${socket.id}`);", '\n  });\n'),
};

/** The pre-P1 planning: no capacity check (every table "has room"), no "not enough seats" abort. */
const PLAN = 'planTournamentRebalance(tournamentId)';
const ABORT = 'if (targets.length < movers.length) {';
function withoutCapacityPlan(rebalance: string): string {
  expect(rebalance).toContain(PLAN);
  expect(rebalance).toContain(ABORT);
  return rebalance.split(PLAN).join('tournamentManager.checkRebalance(tournamentId, () => 99)').replace(ABORT, 'if (false) {');
}
/** Q1 — the deferral of a break whose table still holds a pending bust (removed by the controls). */
const PENDING_DEFER = '  if (pendingBustIdx >= 0) {';
function withoutPendingBustDeferral(rebalance: string): string {
  expect(rebalance).toContain(PENDING_DEFER);
  return rebalance.replace(PENDING_DEFER, '  if (false) {');
}
/** The P1 (pre-Q1) skip of a 0-chip mover, put back for the controls. */
const MOVER_PUSH = '    movers.push({ player, breakSeatIdx, breakSeat });';
function withPendingBustSkip(rebalance: string): string {
  expect(rebalance).toContain(MOVER_PUSH);
  return rebalance.replace(MOVER_PUSH, "    if (breakSeat && breakSeat.chipCount <= 0) { console.log('rebalance_pending_bust_not_moved ' + player.playerId); continue; }\n" + MOVER_PUSH);
}
/** Q2 — the pre-Q2 (P1) mover lookup: by playerId alone. */
const LIVE_LOOKUP = '    const breakSeatIdx = tournamentLiveSeatIndex(breakTable, player.playerId);';
function withPlayerIdOnlyLookup(rebalance: string): string {
  expect(rebalance).toContain(LIVE_LOOKUP);
  return rebalance.replace(LIVE_LOOKUP, "    const breakSeatIdx = breakTable ? breakTable.seats.findIndex(s => s.state === 'occupied' && s.playerId === player.playerId) : -1;");
}
/**
 * Q1 — the pre-Q1 bust-check lookup: tournamentTables alone. S1 (2026-10-10): the bust check is
 * runTournamentBustCheck (in the rebalance helpers), so the control mutates the helpers.
 */
const BUST_LOOKUP = 'const tournamentId = tournamentTables.get(tableId) ?? brokenTournamentTables.get(tableId)?.tournamentId;';
function withLiveOnlyBustLookup(helpers: string): string {
  expect(helpers).toContain(BUST_LOOKUP);
  return helpers.replace(BUST_LOOKUP, 'const tournamentId = tournamentTables.get(tableId);');
}
/** M1 (2026-10-10) — the pre-M1 mover stack: his record's starting stack / 5000 when his seat had none, an AI by default. */
const MOVER_STACK = '    const chips = breakSeat.chipCount;\n    const isAI = !!breakSeat.isAI;';
function withPreM1MoverStack(rebalance: string): string {
  expect(rebalance).toContain(MOVER_STACK);
  return rebalance.replace(MOVER_STACK,
    '    const chips = breakSeat?.chipCount || tournament.players.find(p => p.playerId === player.playerId)?.chips || 5000;\n    const isAI = breakSeat?.isAI ?? true;');
}
/** The pre-P1 seat search: a busted (occupied) seat is never placeable. */
const BUSTED_PLACEABLE = "  if (seat.state !== 'occupied' || !seat.eliminated || seat.chipCount > 0) return false;\n";

function compile(over: Partial<typeof P> = {}): string {
  const p = { ...P, ...over };
  return `
${p.absentIds}
${p.absentSeatMasterId}
${p.brokenTables}
${p.handEndWindow}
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
function registerEvents(tournamentId) {
${p.events}
}
function wireSocket(socket) {
${SEAT_SESSION_FOR_SRC}
  ${p.startHand}
  ${p.returnToTournament}
  ${p.quickHeadsUp}
  ${p.joinByInviteCode}
  ${p.spectate}
  ${p.adminKick}
  ${p.adminIPBan}
  ${p.spectateNextTable}
  ${p.banUser}
  ${p.stopSpectating}
  ${p.disconnect}
}`;
}

interface Entrant { pid: string; name: string; stack: number; uid?: number; master?: string }
const SB = 100;
const BB = 200;

function world(opts: {
  layout: Record<string, Entrant[]>; startingStack?: number; over?: Partial<typeof P>;
  /** Q1: extra module-scope fakes (e.g. the hand-complete persistence awaits). */
  scope?: Record<string, unknown>;
  /** Extra tournament config (e.g. a bounty tournament). */
  config?: Record<string, unknown>;
}) {
  const startingStack = opts.startingStack ?? 5000;
  const tm = new TournamentManager();
  const tid = tm.createTournament({
    name: 'Rebalance Cup', buyIn: 0, prizePool: 0, maxPlayers: 99, startInterval: 0,
    blindLevels: [{ sb: SB, bb: BB, ante: 0, duration: 600 }],
    ...(opts.config || {}),
  } as any);
  const tables = new Map<string, PokerTable>();
  const tournamentTables = new Map<string, string>();
  for (const list of Object.values(opts.layout)) for (const e of list) tm.registerPlayer(tid, e.pid, e.name, `reg-${e.pid}`, e.uid);
  expect(tm.startTournament(tid)).toBeTruthy();
  tm.setTableIds(tid, Object.keys(opts.layout));
  for (const [id, list] of Object.entries(opts.layout)) {
    const t = new PokerTable({ tableId: id, tableName: id, smallBlind: SB, bigBlind: BB, minBuyIn: startingStack, maxBuyIn: startingStack * 10, maxPlayers: 9 } as any);
    tables.set(id, t);
    tournamentTables.set(id, tid);
    list.forEach((e, i) => {
      expect(t.sitDown(i, e.name, e.stack, e.pid, false, true)).toBe(true);
      tm.setPlayerTable(tid, e.pid, id);
    });
  }

  const authSessions = new Map<string, any>();
  const playerSessions = new Map<string, any>();
  const multiTableSessions = new Map<string, any[]>();
  const reservedSeats = new Map<number, any>();
  const spectators = new Map<string, Set<string>>();
  const live = new Map<string, any>();
  const statusCache = new Map<string, boolean>();
  const audits: Array<{ actor: string; action: string; d: any }> = [];
  const credits: Array<{ uid: number; amount: number }> = [];
  const logs: string[] = [];
  const scheduled: string[] = [];
  const pendingAutoStartTimers = new Map<string, any>();
  // 2026-12-11 (player discipline step 9) — every enqueueMirror call of the ban handlers.
  const mirrorCalls: any[] = [];
  const scope: Record<string, unknown> = {
    tournamentTables, tournamentManager: tm, qualifierTournaments: new Map(),
    // 2026-10-24 (Sit & Go fix-all F14) — the durable result rows: a DB side effect, inert in this world.
    recordTournamentResultsBust() {}, recordTournamentResultsStart() {}, recordTournamentResultsFinish() {},
    // 2026-10-24 (Sit & Go fix-all F19 review fix-up) — roomEliminationPayload (in the helpers block):
    // no qualifier here, so a room copy's ids are opaque tokens (createHmac / randomBytes real).
    qualifierOfTournament: () => null, qualifierEngineTournamentIds: new Set<string>(), createHmac, randomBytes,
    tableManager: { getTable: (id: string) => tables.get(id), removeTable: (id: string) => tables.delete(id) },
    DEFAULT_BLIND_LEVELS, GamePhase, handEndLeftMs, openHandEndWindow, runoutFromBoard,
    reservedSeats, playerSessions, authSessions, multiTableSessions, spectators, aiProfiles: new Map(),
    tableProgressListeners: new Set(), sitOutTracker: new Map(), pendingSeatRemovalAfterHand: new Map(),
    pendingAutoStartTimers, scheduleAutoStart: (id: string) => { scheduled.push(id); },
    io: { to: () => { const op: any = { emit() {}, except: () => op }; return op; }, emit() {}, sockets: { sockets: live } },
    loadLocalStats: async () => '{}', masterIdFromStats, planHandStartGate, HAND_GATE_MAX_STATUS_AGE_MS, resolveSessionMasterId,
    playStatusClient: {
      peek: (id: string) => (statusCache.has(id) ? { status: { suspended: statusCache.get(id)!, failedOpen: false }, ageMs: 0, expired: false } : null),
      getPlayStatus: async () => ({ suspended: false, failedOpen: false }),
    },
    auditLog: (actor: string, action: string, d: any) => { audits.push({ actor, action, d }); },
    addChipsToUser: async (uid: number, amount: number) => { credits.push({ uid, amount }); return true; },
    payTournamentPrizes: async () => {}, postQualifierResults() {},
    syncSitOutToTable() {}, broadcastGameState() {}, scheduleAIAction() {}, releaseSeatedSlot() {}, cleanupQuickTable() {},
    // R2 (S1): the Spin & Go (prize format) helpers the leave / reservation paths ask.
    isPrizeFormatTable: () => false, leavePrizeFormatSeat: () => false, quickGameEndCheck: () => false,
    settleDecidedQuickGame: () => false,   // R3 (S1-4) — no quick game decided here
    shutdownFlushActive: () => false,   // R2 (item 1) — the shutdown flush is not running
    getGameStateForPlayer: () => ({}), emitGameState() {}, notifyPlayer: async () => {}, userIdForSeat: () => undefined,
    ensureTableProgressListener() {}, activateBombPotIfPending() {},
    dealersChoiceState: new Map(), bombPotActive: new Map(), bombPotPending: new Map(), insuranceCashouts: new Map(),
    quickTables: new Set(), tickReservedSeatHands() {},
    playGateRefusals: { player_suspended: 0 }, PLAYER_SUSPENDED_MESSAGE: 'SUSPENDED', SEAT_RESERVE_MS: 6 * 3600_000, MAX_SEATS: 9,
    // S2: the disconnect reservation's hand limit; the play gate of 'returnToTournamentSeat' (allowed by default).
    DISCONNECT_HANDS_LIMIT: 20, assertPlayable: async () => null,
    Sentry: null,
    console: {
      log: (...a: any[]) => logs.push(a.join(' ')), warn: (...a: any[]) => logs.push(a.join(' ')), error: (...a: any[]) => logs.push(`ERR ${a.join(' ')}`),
    },
    process: { env: {} },
    // Review fix-up (ff9a1cb) — the overflow cap in force (the feed is off at 0: the runtime kill switch).
    qualifierOverflowTablesMax: 6,
    // 2026-11-02 (.online tournament broadcast) — the /broadcast handle the onEvent / rebalance /
    // hand-for-hand hooks read: not registered in this world (null; tests/broadcastEvents.test.ts
    // tests the hooks); no qualifier table here, so no voice forced off (qualifierVoiceOff.test.ts).
    broadcastFeed: null,
    forceVoiceOffAtQualifierTable: () => 0,
    // 2026-12-11 (player discipline step 9, P9-SPEC.md 5.3) — the ban handlers' reason + mirror
    // outbox: the REAL cleanReason, a recording enqueueMirror (its INSERT is covered by
    // tests/localBanMirror.test.ts), no drain, the acting admin's master id, the table ready.
    cleanReason,
    enqueueMirror: async (_db: unknown, input: unknown) => { mirrorCalls.push(input); return { mirrorKey: 'mk-test', status: 'pending' }; },
    drainLocalBanMirrors: async () => {}, resolveMasterId: async () => 'm-admin', localBanMirrorReady: true,
    ...(opts.scope || {}),
  };
  const { exports: m, stubbed } = load(compile(opts.over), scope, `{
    standUpSuspendedSeatsBeforeDeal, registerEvents, handleTableRebalance, autoStartNextHand, handleHandComplete,
    tournamentHandStartSafety, tournamentBreaksAwaitingHandEnd, isTournamentTable, brokenTournamentTables,
    wireSocket, handlePlayerLeave, tournamentSeatKeep, restoreAbsentTournamentSeat, releaseSocketForAccountSwitch,
    tournamentBustChecksPending, tournamentDealsHeldForBustCheck, runPendingTournamentBustChecks,
    leaveTournamentSeatOnAdminRemoval, tellKeptTournamentSeats, voluntarilyAbsentTournamentEntrants,
    detachSocketFromOtherTables, tableViewDetaches, disqualifyAwayTournamentEntriesOnAdminRemoval,
    finishedTournamentRecords, tournamentFinishedNotices,
    qualifierOverflowTables, qualifierOverflow, serviceQualifierOverflowTables, startFreshTournamentTable, feedLoneQualifierTable,
    noteHandEndWindow, handEndWindowOf, handEndWindowLeftMs, handEndWindowStats, handEndWindows,
  }`);
  m.registerEvents(tid);
  for (const [id, t] of tables) {
    t.on('beforeHandStart', () => { try { m.standUpSuspendedSeatsBeforeDeal(t, id); } catch (e: any) { logs.push(`gate threw ${e?.message}`); } });
  }
  const mkSocket = (sid: string) => {
    const s: any = { id: sid, connected: true, emitted: [] as any[], rooms: new Set<string>() };
    s.emit = (ev: string, d: any) => s.emitted.push([ev, d]);
    s.join = (r: string) => s.rooms.add(r);
    s.leave = (r: string) => s.rooms.delete(r);
    live.set(sid, s);
    return s;
  };
  /** A live, signed-in socket seated at (tableId, seat). */
  const seatLive = (sid: string, tableId: string, seatIndex: number, uid: number, master: string) => {
    const s = mkSocket(sid);
    authSessions.set(sid, { userId: uid, username: `u${uid}`, masterUserId: master });
    const seat = tables.get(tableId)!.seats[seatIndex];
    // R2 (2026-10-11, GAME-11): handleHandComplete persists / credits only the
    // seats DEALT INTO the hand (they hold its cards). These scenarios fake a
    // finished hand (phase HandComplete, nothing dealt), so a live player's seat
    // is given the two cards it would hold; a real startNewHand replaces them.
    if (seat.state === 'occupied' && seat.holeCards.length === 0) seat.holeCards = [{ rank: 2, suit: 0 }, { rank: 7, suit: 1 }] as any;
    playerSessions.set(sid, { socketId: sid, tableId, seatIndex, playerName: seat.playerName, playerId: seat.playerId, sittingOut: false });
    s.join(`table:${tableId}`);
    return s;
  };
  /** Every alive entrant's seats on the tables still in play. */
  const seatsOf = () => {
    const t = tm.getTournament(tid)!;
    const out = new Map<string, string[]>();
    for (const p of t.players) if (!p.eliminated) out.set(p.playerId, []);
    for (const id of t.tableIds) tables.get(id)?.seats.forEach((s) => { if (s.state === 'occupied' && out.has(s.playerId)) out.get(s.playerId)!.push(id); });
    return out;
  };
  const seatless = () => [...seatsOf().entries()].filter(([, at]) => at.length === 0).map(([p]) => p);
  const chipsInPlay = () => {
    let sum = 0;
    for (const id of tm.getTournament(tid)!.tableIds) for (const s of tables.get(id)!.seats) if (s.state === 'occupied') sum += s.chipCount + (s.totalInvestedThisHand || 0);
    return sum;
  };
  const couldNotPlace = () => logs.filter((l) => /Could not place/.test(l));
  /** S1/S2 — a live socket with the real 'startHand' / 'returnToTournamentSeat' handlers wired on it. */
  const wireSocket = (sid: string) => {
    const s: any = live.get(sid) || mkSocket(sid);
    s.handlers = {};
    s.on = (ev: string, fn: any) => { s.handlers[ev] = fn; };
    m.wireSocket(s);
    return s;
  };
  return {
    m, stubbed, tm, tid, tables, tournamentTables, reservedSeats, playerSessions, authSessions, multiTableSessions, spectators,
    live, statusCache, audits, credits, logs, scheduled, pendingAutoStartTimers, mkSocket, seatLive, seatsOf, seatless, chipsInPlay, couldNotPlace,
    wireSocket, mirrorCalls,
  };
}

const field = (prefix: string, n: number, stack: number, uidBase: number): Entrant[] =>
  Array.from({ length: n }, (_, i) => ({ pid: `${prefix}${i}`, name: `${prefix}${i}`, stack, uid: uidBase + i, master: `m-${prefix}${i}` }));

/** Every seated entrant on a live socket except `skipPid`. */
function seatEveryoneLiveExcept(w: ReturnType<typeof world>, skipPid: string) {
  let n = 0;
  for (const [id, t] of w.tables) {
    t.seats.forEach((s, i) => {
      if (s.state === 'occupied' && !s.eliminated && s.playerId !== skipPid) w.seatLive(`S-${s.playerId}`, id, i, 500 + n++, `m-${s.playerId}`);
    });
  }
}
/** `pid` is ABSENT (disconnected, reserved with the master-id snapshot) and suspended (cached). */
function absentSuspended(w: ReturnType<typeof world>, pid: string, uid: number) {
  seatEveryoneLiveExcept(w, pid);
  const tableId = w.tm.getTournament(w.tid)!.playerTableMap.get(pid)!;
  const seatIndex = w.tables.get(tableId)!.seats.findIndex((s) => s.playerId === pid);
  w.reservedSeats.set(uid, {
    tableId, seatIndex, playerName: pid, chips: 5000, expiresAt: Date.now() + 3600e3, cleanupTimer: setTimeout(() => {}, 1e9),
    handsRemaining: 20, tournament: true, masterUserId: `m-${pid}`,
  });
  w.statusCache.set(`m-${pid}`, true);
}
/**
 * Busts from EARLIER hands, the way handleHandComplete leaves them: 0 chips,
 * eliminated, the seat still occupied. (Set on the tournament record directly —
 * set-up, not an elimination event.)
 */
function bust(w: ReturnType<typeof world>, tableId: string, seatIdxs: number[]) {
  const t = w.tables.get(tableId)!;
  const players = w.tm.getTournament(w.tid)!.players;
  for (const i of seatIdxs) {
    t.seats[i].chipCount = 0;
    t.seats[i].eliminated = true;
    const p = players.find((x) => x.playerId === t.seats[i].playerId)!;
    p.eliminated = true;
    p.finishPosition = players.filter((x) => !x.eliminated).length + 1;
  }
}
/** Fold the current hand down to one player. */
function foldOut(t: PokerTable) {
  let guard = 0;
  while (t.isHandInProgress() && guard++ < 20) {
    const i = t.activeSeatIndex;
    if (i < 0) break;
    t.playerFold(i);
  }
}

beforeEach(() => { jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }); });
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

describe('P1 — a rebalance never leaves an alive entrant without a seat', () => {
  it('TA 6 / TB 5, an absent suspended entrant at TB: TB (4 left) cannot fit into TA (3 free) — NOT broken, plays on short-handed, nobody seatless', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    absentSuspended(w, 'b4', 204);
    const TB = w.tables.get('TB')!;
    expect(TB.startNewHand()).toBe(true);                                    // dealt 4-handed
    expect(w.tm.getTournament(w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);
    expect(w.couldNotPlace()).toEqual([]);
    expect(w.seatless()).toEqual([]);
    expect(w.tm.getAliveCount(w.tid)).toBe(10);
    expect(w.m.tournamentHandStartSafety).toMatchObject({ handStartsVetoed: 0, breaksAbortedNoSeats: 0 });
    expect(TB.seats.filter((s) => s.state === 'occupied' && s.holeCards.length === 2)).toHaveLength(4);
  });

  it('CONTROL — the pre-P1 plan (no capacity check) breaks TB anyway: b3 is left seatless while still alive', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over: { rebalance: withoutCapacityPlan(P.rebalance) } });
    absentSuspended(w, 'b4', 204);
    expect(w.tables.get('TB')!.startNewHand()).toBe(false);                 // vetoed: TB was broken
    expect(w.couldNotPlace()).toHaveLength(1);
    expect(w.seatless()).toEqual(['b3']);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
  });

  it('TA has 5 alive + 3 BUSTED seats (still occupied), TB 5 incl. an absent suspended entrant: the busted seats are stood up and TB\'s 4 players take them — TB broken, nobody seatless', () => {
    const w = world({ layout: { TA: field('a', 8, 5000, 100), TB: field('b', 5, 5000, 200) } });
    bust(w, 'TA', [5, 6, 7]);
    absentSuspended(w, 'b4', 204);
    // a5 busted but is still watching on a live socket whose session points at his old seat.
    const a5 = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    const TA = w.tables.get('TA')!;
    const TB = w.tables.get('TB')!;
    const before = w.chipsInPlay();
    expect(TB.startNewHand()).toBe(false);                                    // TB broken by the held rebalance → its deal vetoed
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.couldNotPlace()).toEqual([]);
    expect(w.seatless()).toEqual([]);
    expect(TA.seats.filter((s) => s.state === 'occupied')).toHaveLength(9);
    expect(TA.seats.filter((s) => s.eliminated)).toHaveLength(0);
    expect(w.m.tournamentHandStartSafety).toMatchObject({ bustedSeatsVacated: 3, handStartsVetoed: 1 });
    // a5's stale session no longer points at the seat b-something now holds — he spectates instead.
    expect(w.playerSessions.has('S-a5')).toBe(false);
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
    expect(a5.connected).toBe(true);
    // Conservation: the 4 moved stacks are on TA; b4's (disqualified) stack is gone from play, never credited.
    expect(w.chipsInPlay()).toBe(before - 5000);
    expect(w.credits).toEqual([]);
  });

  it('CONTROL — the pre-P1 seat search (empty seats only) and plan: 3 of TB\'s 4 players are left seatless', () => {
    const w = world({
      layout: { TA: field('a', 8, 5000, 100), TB: field('b', 5, 5000, 200) },
      over: { rebalance: withoutCapacityPlan(P.rebalance), helpers: P.helpers.replace(BUSTED_PLACEABLE, '  return false;\n') },
    });
    expect(P.helpers).toContain(BUSTED_PLACEABLE);
    bust(w, 'TA', [5, 6, 7]);
    absentSuspended(w, 'b4', 204);
    w.tables.get('TB')!.startNewHand();
    expect(w.couldNotPlace()).toHaveLength(3);
    expect(w.seatless()).toHaveLength(3);
    expect(w.tables.get('TA')!.seats.filter((s) => s.state === 'occupied')).toHaveLength(9);   // 6 + 3 busted
  });

  // FIX 1 (owner 2026-11-25: "While 2 or more tables are in play, a tournament table must never deal
  // with fewer than 4 players") — this pin is about 4 alive, which still deals. With 1-3 alive the
  // table is HELD now, but never the stall below: the short-table fill always brings it to 4 (or a
  // break takes it) — FIX1-1 .. FIX1-10 and H-FIX1 at the end of the S2 block / the H block.
  it('a short table (4 alive) that cannot be broken DEALS (it used to wait for a rebalance that never came — a stall)', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) } });
    const TB = w.tables.get('TB')!;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const start = jest.spyOn(TB, 'startNewHand');
    w.m.autoStartNextHand('TB');
    expect(start).toHaveBeenCalledTimes(1);
    expect(TB.handNumber).toBe(1);
  });

  it('CONTROL — the pre-P1 guard (< 5 alive → wait for a rebalance) never deals that table', () => {
    const NEW = 'if (aliveOnTable < 5 && planTournamentRebalance(tId)) {';
    expect(P.autoStart).toContain(NEW);
    // The P1 plan says "no break possible"; the old guard waits for one anyway — forever. (FIX 1's
    // hold differs: it waits only below 4, and only while its fill — which always exists — has not run.)
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) }, over: { autoStart: P.autoStart.replace(NEW, 'if (aliveOnTable < 5) {') } });
    const TB = w.tables.get('TB')!;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const start = jest.spyOn(TB, 'startNewHand');
    w.m.autoStartNextHand('TB');
    expect(start).not.toHaveBeenCalled();
    expect(w.tm.getTournament(w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);
  });

  it('a table is never broken MID-HAND: the break waits for its hand boundary, and every chip of the pot travels with the players', () => {
    // 9 alive on 2 tables → Rule 1: TB (3) fits into TA (3 free).
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 3, 5000, 200) } });
    const TB = w.tables.get('TB')!;
    const total = w.chipsInPlay();
    expect(TB.startNewHand()).toBe(true);                                    // TB's hand is live: blinds in the pot
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);   // deferred
    expect(w.m.tournamentBreaksAwaitingHandEnd.get('TB')).toBe(w.tid);
    expect(w.m.tournamentHandStartSafety.breaksDeferredMidHand).toBe(1);
    w.m.handleTableRebalance(w.tid);                                         // asked again (5s sweep): counted once
    expect(w.m.tournamentHandStartSafety.breaksDeferredMidHand).toBe(1);
    foldOut(TB);                                                             // TB's hand ends
    expect(TB.currentPhase).toBe(GamePhase.HandComplete);
    w.m.autoStartNextHand('TB');                                             // its hand boundary: the break runs now
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.m.tournamentBreaksAwaitingHandEnd.has('TB')).toBe(false);
    expect(w.seatless()).toEqual([]);
    expect(w.chipsInPlay()).toBe(total);                                     // nothing left behind on TB
  });

  it('CONTROL — without the deferral a mid-hand break leaves the live pot on the broken table (tournament chips destroyed)', () => {
    const DEFER = '  if (breakTable && breakTable.isHandInProgress()) {';
    expect(P.rebalance).toContain(DEFER);
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 3, 5000, 200) }, over: { rebalance: P.rebalance.replace(DEFER, '  if (false) {') } });
    const total = w.chipsInPlay();
    expect(w.tables.get('TB')!.startNewHand()).toBe(true);
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.chipsInPlay()).toBe(total - (SB + BB));                         // the blinds stayed in TB's pot
  });

  it('a 0-chip player the bust check is eliminating is NOT moved (he used to be resurrected with his starting stack) — the break waits for his elimination (Q1)', () => {
    // TA 5 / TB 5: two busts on TB in ONE hand — the FIRST elimination (9 alive ≤ 9) asks to break TB from
    // inside TB's own bust loop, while the second bust (b4, 0 chips) is still alive in the tournament:
    // Q1 defers that break; b4's own elimination (next in the loop) re-runs it and TB breaks then.
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;                                               // b3 and b4 lost everything this hand
    TB.seats[4].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const before = w.chipsInPlay();
    void w.m.handleHandComplete('TB', []);
    expect(w.tm.getTournament(w.tid)!.players.filter((p) => ['b3', 'b4'].includes(p.playerId)).every((p) => p.eliminated)).toBe(true);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    const TA = w.tables.get('TA')!;
    expect(TA.seats.filter((s) => s.state === 'occupied').map((s) => s.playerId).sort()).toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1', 'b2']);
    expect(w.seatless()).toEqual([]);
    expect(w.chipsInPlay()).toBe(before);                                    // no starting stack conjured for b3/b4
    expect(w.logs.filter((l) => l.includes('rebalance_pending_bust_not_moved'))).toEqual([expect.stringContaining('"playerId":"b4"')]);
    expect(w.logs.filter((l) => l.includes('rebalance_pending_bust_not_moved'))).toEqual([expect.stringContaining('"outcome":"break_deferred"')]);
    expect(w.m.tournamentHandStartSafety.breaksDeferredPendingBust).toBe(1);
    expect(w.m.tournamentBreaksAwaitingHandEnd.has('TB')).toBe(false);
    expect(w.couldNotPlace()).toEqual([]);
  });

  it('CONTROL — moving the pending bust (pre-P1) seats him on TA with a phantom stack while he is eliminated', () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 5, 5000, 200) }, over: { rebalance: withPreM1MoverStack(withoutPendingBustDeferral(P.rebalance)) } });
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;
    TB.seats[4].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const before = w.chipsInPlay();
    void w.m.handleHandComplete('TB', []);
    const zombie = w.tables.get('TA')!.seats.find((s) => s.state === 'occupied' && s.playerId === 'b4');
    expect(zombie!.chipCount).toBeGreaterThan(0);                            // a stack conjured (his record's starting chips) for an eliminated player
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b4')!.eliminated).toBe(true);
    expect(w.chipsInPlay()).toBeGreaterThan(before);
  });
});

describe('P2 — a hand is never started inside the previous hand\'s completion; the FINISHED hand\'s seed is the one revealed', () => {
  function bustOnTA() {
    // TA 7 / TB 5 / TC 6 = 18 on 3 tables; a6 busts on TA → TB (smallest) is broken from INSIDE TA's 'handResult'.
    const w = world({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 5, 5000, 200), TC: field('c', 6, 5000, 300) } });
    const TA = w.tables.get('TA')!;
    const commits: Array<{ h: number; hash: string }> = [];
    const reveals: Array<{ h: number; hash: string; seed: string }> = [];
    TA.on('deckCommitment', (c: any) => commits.push({ h: c.handNumber, hash: c.hash }));
    TA.on('deckSeedRevealed', (c: any) => reveals.push({ h: c.handNumber, hash: c.hash, seed: c.seed }));
    let duringHandResult: { hand: number; phase: string } | null = null;
    // The real wiring: ensureTableProgressListener's 'handResult' → handleHandComplete (sync up to the bust check here).
    TA.on('handResult', (d: any) => {
      void w.m.handleHandComplete('TA', d.results);
      duringHandResult = { hand: TA.handNumber, phase: TA.currentPhase };
    });
    return { w, TA, commits, reveals, get duringHandResult() { return duringHandResult; } };
  }

  it('a bust on TA breaks TB inside TA.determineWinners: TA is NOT restarted there; the revealed seed is hand 1\'s (its committed hash); hand 2\'s seed is never revealed', async () => {
    const x = bustOnTA();
    const refusedBefore = PokerTable.completingHandStartsRefused;
    expect(x.TA.startNewHand()).toBe(true);
    const a6 = x.TA.seats.find((s) => s.playerId === 'a6')!;
    a6.chipCount = 0; a6.folded = true;                                       // a6 lost everything this hand
    foldOut(x.TA);
    await flush();
    expect(x.w.tm.getTournament(x.w.tid)!.tableIds.sort()).toEqual(['TA', 'TC']);   // TB broken by the bust
    expect(x.duringHandResult).toEqual({ hand: 1, phase: GamePhase.HandComplete });   // not restarted inside its own handResult
    expect(x.TA.handNumber).toBe(1);
    expect(PokerTable.completingHandStartsRefused).toBe(refusedBefore);              // the restart never even tried
    expect(x.reveals).toHaveLength(1);
    expect(x.reveals[0].h).toBe(1);
    expect(x.reveals[0].hash).toBe(x.commits.find((c) => c.h === 1)!.hash);
    // Its next hand comes from the hand-boundary scheduler (autoStartNextHand), later:
    expect(x.TA.startNewHand()).toBe(true);
    expect(x.TA.handNumber).toBe(2);
    expect(x.reveals.map((r) => r.h)).toEqual([1]);                          // hand 2 is live: its seed stays secret
  });

  it('CONTROL — the pre-P2 restart loop (start a finished table right there) tries to deal TA inside its own handResult; only PokerTable\'s completing-hand guard refuses it', async () => {
    const SKIP = ' || table.isCompletingHand()';
    const SCHEDULE = '    if (table.currentPhase === GamePhase.HandComplete) {\n      if (!pendingAutoStartTimers.has(tid)) scheduleAutoStart(tid);\n      continue;\n    }\n';
    expect(P.helpers).toContain(SKIP);
    expect(P.helpers).toContain(SCHEDULE);
    const w = world({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 5, 5000, 200), TC: field('c', 6, 5000, 300) }, over: { helpers: P.helpers.replace(SKIP, '').replace(SCHEDULE, '') } });
    const TA = w.tables.get('TA')!;
    const reveals: number[] = [];
    TA.on('deckSeedRevealed', (c: any) => reveals.push(c.handNumber));
    TA.on('handResult', (d: any) => { void w.m.handleHandComplete('TA', d.results); });
    const refusedBefore = PokerTable.completingHandStartsRefused;
    expect(TA.startNewHand()).toBe(true);
    const a6 = TA.seats.find((s) => s.playerId === 'a6')!;
    a6.chipCount = 0; a6.folded = true;
    foldOut(TA);
    await flush();
    expect(PokerTable.completingHandStartsRefused).toBe(refusedBefore + 1);   // the nested start WAS attempted…
    expect(TA.handNumber).toBe(1);                                            // …and refused
    expect(reveals).toEqual([1]);
  });

  it('PokerTable: a handResult listener calling startNewHand is refused (counted); the revealed commitment is the finished hand\'s', () => {
    const t = new PokerTable({ tableId: 'x', tableName: 'x', smallBlind: 10, bigBlind: 20, minBuyIn: 100, maxBuyIn: 1000, maxPlayers: 9 } as any);
    for (let i = 0; i < 3; i++) t.sitDown(i, `p${i}`, 1000, `p${i}`, true);
    const commits: any[] = [];
    const reveals: any[] = [];
    t.on('deckCommitment', (c: any) => commits.push(c));
    t.on('deckSeedRevealed', (c: any) => reveals.push(c));
    const before = PokerTable.completingHandStartsRefused;
    let inner: boolean | null = null;
    let completingInside = false;
    t.once('handResult', () => { completingInside = t.isCompletingHand(); inner = t.startNewHand(); });
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    expect(completingInside).toBe(true);
    expect(inner).toBe(false);
    expect(PokerTable.completingHandStartsRefused).toBe(before + 1);
    expect(t.isCompletingHand()).toBe(false);
    expect(t.handNumber).toBe(1);
    expect(reveals.map((r) => [r.handNumber, r.hash])).toEqual([[1, commits[0].hash]]);
    expect(t.startNewHand()).toBe(true);                                     // the next start (after the completion) deals normally
    expect(t.handNumber).toBe(2);
  });

  it('CONTROL — without the completing-hand guard a handResult listener deals hand 2 INSIDE hand 1\'s completion', () => {
    class PreP2Table extends PokerTable {
      protected whileCompletingHand(fn: () => void): void { fn(); }
    }
    const t = new PreP2Table({ tableId: 'y', tableName: 'y', smallBlind: 10, bigBlind: 20, minBuyIn: 100, maxBuyIn: 1000, maxPlayers: 9 } as any);
    for (let i = 0; i < 3; i++) t.sitDown(i, `p${i}`, 1000, `p${i}`, true);
    let inner: boolean | null = null;
    t.once('handResult', () => { inner = t.startNewHand(); });
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    expect(inner).toBe(true);                                                // dealt from inside the previous hand's emit
    expect(t.handNumber).toBe(2);
  });

  it('variants: an Omaha / Stud override emitting handResult itself is covered too (startNewHand refused inside it)', () => {
    // The guard is in PokerTable.emit for every 'handResult' / 'handHistory' emit, whichever determineWinners sent it.
    const t = new PokerTable({ tableId: 'z', tableName: 'z', smallBlind: 10, bigBlind: 20, minBuyIn: 100, maxBuyIn: 1000, maxPlayers: 9 } as any);
    for (let i = 0; i < 3; i++) t.sitDown(i, `p${i}`, 1000, `p${i}`, true);
    let inner: boolean | null = null;
    t.once('handResult', () => { inner = t.startNewHand(); });
    t.emit('handResult', { results: [], handNumber: 0 });                    // as OmahaTable / SevenStudTable hi-lo do
    expect(inner).toBe(false);
    expect(t.isCompletingHand()).toBe(false);
  });
});

describe('P6 — the rebalance moves a player by his SEAT, on every live socket, and his reservation', () => {
  /** T1 4 / T2 5 = 9 alive on 2 tables → threshold 9 → T1 breaks. Alice = T1 seat 0, registered on socket reg-alice (gone). */
  function twoTables() {
    const w = world({
      layout: {
        T1: [{ pid: 'p-alice', name: 'alice', stack: 7000, uid: 101 }, ...field('d', 3, 5000, 110)],
        T2: field('g', 5, 5000, 120),
      },
    });
    return w;
  }

  it('a player who RECONNECTED (session on S2, not his registration socket): his session, room and tournament socket follow the stack to T2; playerMoved is sent', () => {
    const w = twoTables();
    const s2 = w.seatLive('S2', 'T1', 0, 101, 'm-alice');
    w.m.handleTableRebalance(w.tid);
    const T2 = w.tables.get('T2')!;
    const seat = T2.seats.findIndex((s) => s.playerId === 'p-alice');
    expect(seat).toBeGreaterThan(-1);
    expect(w.playerSessions.get('S2')).toMatchObject({ tableId: 'T2', seatIndex: seat });
    expect([...s2.rooms]).toEqual(['table:T2']);
    expect(s2.emitted).toEqual([['playerMoved', { fromTable: 'T1', toTable: 'T2', toSeat: seat, tableId: 'T2' }]]);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'p-alice')!.socketId).toBe('S2');
    expect(w.m.tournamentHandStartSafety.reconnectedSessionsMoved).toBe(1);
  });

  it('CONTROL — moving only the REGISTRATION socket\'s session (pre-P6) leaves the reconnected player on the broken table', () => {
    const OLD = "(fromSeat >= 0 ? s.seatIndex === fromSeat : sid === tp?.socketId)";
    expect(P.helpers).toContain(OLD);
    const w = world({
      layout: { T1: [{ pid: 'p-alice', name: 'alice', stack: 7000, uid: 101 }, ...field('d', 3, 5000, 110)], T2: field('g', 5, 5000, 120) },
      over: { helpers: P.helpers.replace(OLD, 'sid === tp?.socketId') },
    });
    w.seatLive('S2', 'T1', 0, 101, 'm-alice');
    w.m.handleTableRebalance(w.tid);
    expect(w.playerSessions.get('S2')).toMatchObject({ tableId: 'T1', seatIndex: 0 });   // stuck on the broken table
    expect(w.tables.get('T2')!.seats.some((s) => s.playerId === 'p-alice')).toBe(true);  // while his stack plays on T2
  });

  it('a DISCONNECTED player\'s reservation follows the stack (his reconnect restores the NEW seat)', () => {
    const w = twoTables();
    w.reservedSeats.set(101, { tableId: 'T1', seatIndex: 0, playerName: 'alice', chips: 7000, expiresAt: Date.now() + 3600e3, cleanupTimer: null, handsRemaining: 20, tournament: true });
    w.m.handleTableRebalance(w.tid);
    const seat = w.tables.get('T2')!.seats.findIndex((s) => s.playerId === 'p-alice');
    expect(w.reservedSeats.get(101)).toMatchObject({ tableId: 'T2', seatIndex: seat, tournament: true });
    expect(w.m.tournamentHandStartSafety.reservationsMoved).toBe(1);
  });

  it('a session of ANOTHER account that points at the old seat is never moved onto the stack', () => {
    const w = twoTables();
    w.seatLive('S-mallory', 'T1', 0, 999, 'm-mallory');                    // stale pointer, someone else's account
    w.m.handleTableRebalance(w.tid);
    expect(w.playerSessions.get('S-mallory')).toMatchObject({ tableId: 'T1', seatIndex: 0 });
    expect(w.logs.some((l) => l.includes('rebalance_session_not_moved_other_account'))).toBe(true);
  });

  it('a session on a socket that is GONE is left to its disconnect handler', () => {
    const w = twoTables();
    const s = w.seatLive('S2', 'T1', 0, 101, 'm-alice');
    s.connected = false;
    w.live.delete('S2');
    w.m.handleTableRebalance(w.tid);
    expect(w.playerSessions.get('S2')).toMatchObject({ tableId: 'T1' });
  });
});

describe('P1/P2 — wiring', () => {
  it('every rebalance decision uses the capacity plan; the restart loop never starts a finished table itself', () => {
    expect(P.rebalance).not.toContain('tournamentManager.checkRebalance(');
    expect(P.autoStart).toContain('planTournamentRebalance(tId)');
    expect(SRC).toContain('return tournamentManager.checkRebalance(tournamentId, (tid) => tournamentFreeSeats(tournamentId, tid));');
    const interval = fnSrc('function sweepTournamentRebalances(');
    expect(interval).toContain('planTournamentRebalance(tournamentId)');
    expect(interval).toContain('pruneBrokenTournamentTables();');
    expect(SRC).toContain('setInterval(sweepTournamentRebalances, 5000);');
    // The only startNewHand in the restart path is for a WaitingForPlayers table.
    const restart = fnSrc('function restartWaitingTournamentTables(');
    expect(restart.indexOf('scheduleAutoStart(tid)')).toBeLessThan(restart.indexOf('table.startNewHand()'));
    expect(SRC).toContain("completingHandStartsRefused: PokerTable.completingHandStartsRefused,");
  });
});

// ───────────────────────────── Q1 / Q2 (2026-10-10, review of P1) ─────────────────────────────

/**
 * The hand-complete persistence handleHandComplete awaits for every signed-in
 * human BEFORE its bust check (mergeUserStats → saveProgress → tickScratchProgress).
 * `hold` gates the first one so a test can run another table's events meanwhile.
 */
function persistenceScope(hold: Promise<void> | null) {
  const noop = () => undefined;
  const progressionManager = new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => {
      if (k === 'getClientProgress') return () => ({ hydrated: true, xp: 0, level: 1, achievements: [] });
      if (k === 'getProgress') return () => ({});
      return noop;
    },
  });
  return {
    progressionManager,
    sendProgressToPlayer: noop,
    mergeUserStats: async () => { if (hold) await hold; },
    saveProgress: async () => true,
    tickScratchProgress: async () => false,
    pushActivity: noop,
  };
}

/** Every playerEliminated event (eliminator attribution) for this world's tournament. */
function eliminations(w: ReturnType<typeof world>) {
  const out: Array<{ playerId: string; eliminatorId?: string }> = [];
  w.tm.onEvent(w.tid, (ev, d) => { if (ev === 'playerEliminated') out.push({ playerId: d.playerId, eliminatorId: d.eliminatorId }); });
  return out;
}

/**
 * Play the tournament down: everyone alive except `keep` busts (TournamentManager
 * directly) — everyone who HAS a seat: a seatless entrant can never bust.
 */
function playDownTo(w: ReturnType<typeof world>, keep: string) {
  const t = w.tm.getTournament(w.tid)!;
  const seatless = new Set(w.seatless());
  for (const p of [...t.players]) if (!p.eliminated && p.playerId !== keep && !seatless.has(p.playerId)) w.tm.eliminatePlayer(w.tid, p.playerId);
  return t;
}

describe('Q1 — a break never strands a bust whose check is still pending (another table\'s bust breaks TB during TB\'s hand-complete awaits)', () => {
  /**
   * The reviewer's e1, with the REAL awaits: TA 6 / TB 4. TB's hand ends with
   * b3 at 0 chips and TB's handleHandComplete is suspended in a signed-in
   * player's persistence (its bust check has not run). TA's hand ends with a5
   * busting → playerEliminated → handleTableRebalance: 9 alive ≤ 9 → Rule 1
   * breaks TB (4) into TA (3 empty + a5's busted seat).
   */
  async function e1(over: Partial<typeof P> = {}) {
    const hold = deferred();
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) }, over, scope: persistenceScope(hold.p) });
    const elim = eliminations(w);
    const TA = w.tables.get('TA')!;
    const TB = w.tables.get('TB')!;
    const sB1 = w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');                     // a signed-in human on TB
    TB.seats[3].chipCount = 0;                                                 // b3 lost everything this hand
    (TB as any).currentPhase = GamePhase.HandComplete;
    TA.seats[5].chipCount = 0;                                                 // a5 too, on TA
    (TA as any).currentPhase = GamePhase.HandComplete;
    const before = w.chipsInPlay();
    const tbDone = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 400 }]);   // b0 won TB's pot
    await flush();                                                            // …TB is now inside mergeUserStats
    await w.m.handleHandComplete('TA', []);                                   // TA's bust check runs first
    const mid = {
      tableIds: [...w.tm.getTournament(w.tid)!.tableIds].sort(),
      b3Alive: !w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b3')!.eliminated,
      seatless: w.seatless(),
    };
    return { w, elim, TA, TB, sB1, before, tbDone, hold, mid };
  }

  it('the break is DEFERRED until TB\'s bust check has run; then b3 is eliminated (by b0), TB broken, nobody seatless, no chip lost or minted, the tournament finishes', async () => {
    const x = await e1();
    expect(x.mid).toEqual({ tableIds: ['TA', 'TB'], b3Alive: true, seatless: [] });   // NOT broken under the pending bust
    expect(x.w.m.tournamentBreaksAwaitingHandEnd.get('TB')).toBe(x.w.tid);
    expect(x.w.m.tournamentHandStartSafety.breaksDeferredPendingBust).toBe(1);
    expect(x.w.logs.some((l) => l.includes('rebalance_pending_bust_not_moved') && l.includes('"outcome":"break_deferred"') && l.includes('"playerId":"b3"'))).toBe(true);
    // TB's own hand boundary meanwhile (its scheduled autoStartNextHand): it neither deals nor breaks.
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(0);
    expect(x.w.tm.getTournament(x.w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);
    // TB's persistence finishes → its bust check eliminates b3 → that elimination breaks TB.
    x.hold.resolve();
    await x.tbDone;
    await flush();
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(t.tableIds).toEqual(['TA']);
    expect(t.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(true);
    expect(x.elim.filter((e) => e.playerId === 'b3')).toEqual([{ playerId: 'b3', eliminatorId: 'b0' }]);
    expect(x.w.seatless()).toEqual([]);
    expect(x.w.couldNotPlace()).toEqual([]);
    expect(x.w.chipsInPlay()).toBe(x.before);                                 // every chip is on TA, none conjured
    expect(x.w.credits).toEqual([]);                                          // nothing credited to any wallet
    expect(x.w.m.tournamentBreaksAwaitingHandEnd.has('TB')).toBe(false);
    expect(x.w.playerSessions.get('S-b1')).toMatchObject({ tableId: 'TA' });  // P6: b1's session followed his stack
    // Exactly once: TB's bust check running again finds nothing new.
    await x.w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 400 }]);
    expect(x.elim.filter((e) => e.playerId === 'b3')).toHaveLength(1);
    expect(t.eliminationOrder.filter((id: string) => id === 'b3')).toHaveLength(1);
    // The tournament can finish.
    playDownTo(x.w, 'a0');
    expect(t.status).toBe('finished');
    expect(x.w.seatless()).toEqual([]);
  });

  it('CONTROL — pre-Q1 (P1\'s "pending bust is never moved" skip, no deferral, bust check by tournamentTables alone): b3 is left seatless and ALIVE — the tournament can never finish', async () => {
    const x = await e1({ rebalance: withPendingBustSkip(withoutPendingBustDeferral(P.rebalance)), helpers: withLiveOnlyBustLookup(P.helpers) });
    expect(x.mid).toEqual({ tableIds: ['TA'], b3Alive: true, seatless: ['b3'] });   // TB broken under him
    x.hold.resolve();
    await x.tbDone;
    await flush();
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(t.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(false);   // never eliminated
    expect(x.w.seatless()).toEqual(['b3']);
    playDownTo(x.w, 'a0');
    expect(t.status).toBe('running');                                                // a0 + the seatless b3: stuck forever
    expect(t.players.filter((p) => !p.eliminated).map((p) => p.playerId).sort()).toEqual(['a0', 'b3']);
  });

  it('(a) alone — even when TB WAS broken under the pending bust, its late bust check resolves the tournament through the broken-table registry: b3 eliminated once (by b0), the tournament finishes', async () => {
    const x = await e1({ rebalance: withPendingBustSkip(withoutPendingBustDeferral(P.rebalance)) });
    expect(x.mid).toEqual({ tableIds: ['TA'], b3Alive: true, seatless: ['b3'] });   // broken (the deferral is off)
    x.hold.resolve();
    await x.tbDone;
    await flush();
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(x.w.logs.some((l) => l.includes('bust_check_on_broken_table'))).toBe(true);
    expect(x.elim.filter((e) => e.playerId === 'b3')).toEqual([{ playerId: 'b3', eliminatorId: 'b0' }]);
    expect(x.w.seatless()).toEqual([]);
    await x.w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 400 }]);         // and only once
    expect(x.elim.filter((e) => e.playerId === 'b3')).toHaveLength(1);
    playDownTo(x.w, 'a0');
    expect(t.status).toBe('finished');
  });

  it('(b) alone — with the bust check still looking at tournamentTables only, the deferral keeps TB a tournament table until b3 is eliminated: same good outcome', async () => {
    const x = await e1({ helpers: withLiveOnlyBustLookup(P.helpers) });
    expect(x.mid).toEqual({ tableIds: ['TA', 'TB'], b3Alive: true, seatless: [] });
    x.hold.resolve();
    await x.tbDone;
    await flush();
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(t.tableIds).toEqual(['TA']);
    expect(x.w.seatless()).toEqual([]);
    playDownTo(x.w, 'a0');
    expect(t.status).toBe('finished');
  });

  it('the 5s sweep asking for the same break while the bust check is pending defers it too (no break, counted once)', async () => {
    const x = await e1();
    x.w.m.handleTableRebalance(x.w.tid);                                      // sweep / admin rebalance
    x.w.m.handleTableRebalance(x.w.tid);
    expect(x.w.tm.getTournament(x.w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);
    expect(x.w.m.tournamentHandStartSafety.breaksDeferredPendingBust).toBe(1);
    x.hold.resolve();
    await x.tbDone;
    await flush();
    expect(x.w.tm.getTournament(x.w.tid)!.tableIds).toEqual(['TA']);
    expect(x.w.seatless()).toEqual([]);
  });

  it('a throw in one player\'s hand-complete persistence no longer skips the bust check', async () => {
    const w = world({
      layout: { TA: field('a', 5, 5000, 100), TB: field('b', 5, 5000, 200) },
      scope: { ...persistenceScope(null), mergeUserStats: async () => { throw new Error('pool exhausted'); } },
    });
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await expect(w.m.handleHandComplete('TB', [])).resolves.toBeUndefined();
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(true);
    expect(w.logs.some((l) => l.includes('progress persistence failed'))).toBe(true);
  });
});

/** The REAL qualifier re-entry re-seat block (registerQualifierTournament, step (d)). */
const REENTRY = slice('        const startingStack = qt.startingStack || 50000;', '          if (seated) break;\n        }\n');
function reenter(w: ReturnType<typeof world>, pid: string, socket: any, body: string = REENTRY) {
  const code = `function reenterSeat(tournament, qt, existingEntry, socket) {\n${body}\n  return seated;\n}`;
  const f = load(code, {
    tableManager: { getTable: (id: string) => w.tables.get(id) }, tournamentManager: w.tm, playerSessions: w.playerSessions,
    spectators: w.spectators, tournamentHandStartSafety: w.m.tournamentHandStartSafety, console: { log() {} },
  }, '{ reenterSeat }').exports.reenterSeat;
  return f(w.tm.getTournament(w.tid)!, { startingStack: 5000, tournamentId: w.tid }, { playerId: pid, playerName: pid }, socket);
}
const seatsOfTable = (t: PokerTable) => t.seats.filter((x) => x.state === 'occupied').map((x) => `${x.seatIndex}:${x.playerId}:${x.chipCount}:${x.eliminated ? 'E' : 'A'}`);

describe('Q2 — the rebalance finds a mover by his LIVE seat (a re-entered qualifier player\'s OLD busted seat has the same playerId)', () => {
  /** The reviewer's e3: a3 busted at TA seat 3, re-entered at TA seat 4 (5000); TA 4 alive / TB 5 → Rule 1 breaks TA into TB. */
  function e3(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 4, 5000, 100), TB: field('b', 5, 5000, 200) }, over });
    bust(w, 'TA', [3]);
    const s = w.seatLive('S-a3', 'TA', 3, 103, 'm-a3');
    expect(reenter(w, 'a3', s)).toBe(true);                                   // the REAL re-entry block: seat 4
    const TA = w.tables.get('TA')!;
    expect(seatsOfTable(TA)).toEqual(['0:a0:5000:A', '1:a1:5000:A', '2:a2:5000:A', '3:a3:0:E', '4:a3:5000:A']);
    expect(w.playerSessions.get('S-a3')).toMatchObject({ tableId: 'TA', seatIndex: 4 });
    const before = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    return { w, s, before };
  }

  it('a3 is moved from his LIVE seat with his live stack; his session follows; nobody seatless; no chip lost or minted', () => {
    const { w, s, before } = e3();
    const TB = w.tables.get('TB')!;
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    expect(w.seatless()).toEqual([]);
    const a3 = TB.seats.find((x) => x.state === 'occupied' && x.playerId === 'a3')!;
    expect(a3.chipCount).toBe(5000);
    expect(w.playerSessions.get('S-a3')).toMatchObject({ tableId: 'TB', seatIndex: a3.seatIndex });
    expect(s.emitted).toContainEqual(['playerMoved', expect.objectContaining({ fromTable: 'TA', toTable: 'TB', toSeat: a3.seatIndex })]);
    expect(w.chipsInPlay()).toBe(before);
    expect(w.credits).toEqual([]);
  });

  it('CONTROL — the P1 lookup (playerId only) hits a3\'s OLD busted seat: he is taken for a pending bust, left seatless, and his 5000 go with TA', () => {
    const { w, before } = e3({ rebalance: withPendingBustSkip(withPlayerIdOnlyLookup(P.rebalance)) });
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    expect(w.seatless()).toEqual(['a3']);
    expect(w.chipsInPlay()).toBe(before - 5000);
  });

  it('a re-entered player\'s OLD busted seat is free capacity (and is stood up for a mover); his live seat is never touched', () => {
    // TA: a0-a4 + a5 busted at seat 5, re-entered at seat 6; seats 7, 8 empty. TB: 3 alive.
    // 9 alive ≤ 9 → Rule 1: TB fits only if a5's dead seat counts (2 empty + 1 = 3).
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 3, 5000, 200) } });
    // 2026-10-23 (S2) — the re-entry now tries the FEWEST-alive table first (TB, 3):
    // TB is capped at its 3 seats so a5 still re-enters at TA seat 6 (this test's set-up).
    w.tables.get('TB')!.maxOccupiableSeats = 3;
    bust(w, 'TA', [5]);
    expect(reenter(w, 'a5', w.mkSocket('S-a5'))).toBe(true);
    const TA = w.tables.get('TA')!;
    expect(seatsOfTable(TA).slice(5)).toEqual(['5:a5:0:E', '6:a5:5000:A']);
    const before = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.seatless()).toEqual([]);
    expect(TA.seats[6]).toMatchObject({ playerId: 'a5', chipCount: 5000, state: 'occupied' });
    expect(TA.seats.filter((x) => x.state === 'occupied' && x.eliminated)).toHaveLength(0);   // the dead seat went to a mover
    expect(w.m.tournamentHandStartSafety.bustedSeatsVacated).toBe(1);
    expect(w.chipsInPlay()).toBe(before);
  });

  it('CONTROL — the P1 placeability (alive entrant → never placeable) ignores that dead seat: TB cannot be broken', () => {
    const NEW = "  if (!tp || tp.eliminated) return true;\n  // Q2 — alive again (re-entry): placeable only if his LIVE seat is elsewhere.\n  return !!tournamentLiveSeatOf(tournamentId, tp.playerId);\n";
    expect(P.helpers).toContain(NEW);
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 3, 5000, 200) }, over: { helpers: P.helpers.replace(NEW, '  return !tp || !!tp.eliminated;\n') } });
    w.tables.get('TB')!.maxOccupiableSeats = 3;                              // 2026-10-23 (S2): a5 re-enters at TA seat 6, as above
    bust(w, 'TA', [5]);
    expect(reenter(w, 'a5', w.mkSocket('S-a5'))).toBe(true);
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds.sort()).toEqual(['TA', 'TB']);
  });

  it('a bounty is credited to the eliminator\'s LIVE seat, never to his old busted seat', async () => {
    const OLD = "const bountySeat = table.seats.find((es) => es?.playerId === eliminatorId && es.state === 'occupied');";
    // S1/M2 (2026-10-10): the bust check is runTournamentBustCheck (rebalance helpers); "broken" is read after the elimination.
    const NEW = 'const bountySeat = tournamentLiveSeatOf(tournamentId, eliminatorId, brokenNow ? undefined : tableId);';
    expect(P.helpers).toContain(NEW);
    const run = async (helpers: string) => {
      const w = world({ layout: { TA: field('a', 4, 5000, 100) }, config: { isBounty: true, bountyAmount: 1000 }, over: { helpers } });
      bust(w, 'TA', [0]);
      expect(reenter(w, 'a0', w.mkSocket('S-a0'))).toBe(true);              // a0 re-entered at seat 4
      const TA = w.tables.get('TA')!;
      TA.seats[1].chipCount = 0;                                              // a1 busts; a0 (seat 4) won the pot
      (TA as any).currentPhase = GamePhase.HandComplete;
      await w.m.handleHandComplete('TA', [{ seatIndex: 4, amount: 5000 }]);
      return { dead: TA.seats[0].chipCount, live: TA.seats[4].chipCount };
    };
    expect(await run(P.helpers)).toEqual({ dead: 0, live: 6000 });
    expect(await run(P.helpers.replace(NEW, OLD))).toEqual({ dead: 1000, live: 5000 });   // CONTROL: the dead seat got it
  });
});

describe('minor (2026-10-10) — a qualifier re-entry after his busted seat was vacated gets a session (he can act)', () => {
  function vacatedThenReentered(reentryBody: string = REENTRY) {
    // TA: a0-a4 alive + a5-a8 busted, a5 still watching on his live socket; TB 3; TC 7.
    // 15 alive on 3 tables → Rule 1 breaks TB: TC's 2 empty seats first, then a5's busted seat (vacated).
    const w = world({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 3, 5000, 200), TC: field('c', 7, 5000, 300) } });
    bust(w, 'TA', [5, 6, 7, 8]);
    const s = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TC']);
    expect(w.playerSessions.has('S-a5')).toBe(false);                        // vacated: he spectates
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
    const TA = w.tables.get('TA')!;
    TA.standUp(6);                                                            // later, a seat frees up
    expect(reenter(w, 'a5', s, reentryBody)).toBe(true);                     // re-entered at TA seat 6
    return { w, TA };
  }

  it('the re-entry creates his session at the new seat (and he no longer spectates)', () => {
    const { w, TA } = vacatedThenReentered();
    expect(TA.seats[6]).toMatchObject({ playerId: 'a5', chipCount: 5000, state: 'occupied' });
    expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 6, playerId: 'a5' });
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(false);
    expect(w.m.tournamentHandStartSafety.reentrySessionsCreated).toBe(1);
  });

  it('CONTROL — the pre-fix re-entry only MOVED an existing session: seated with no session, he could never act', () => {
    // 2026-12-31 — the reused session's branch grew (it is sat back in); the end of it is where the new session starts.
    const OLD = "reason: 'back', tableId: tid });\n              }\n            } else {";
    expect(REENTRY.split(OLD).length).toBe(2);
    const { w, TA } = vacatedThenReentered(REENTRY.replace(OLD, OLD.replace('} else {', '} else if (false) {')));
    expect(TA.seats[6]).toMatchObject({ playerId: 'a5', state: 'occupied' });
    expect(w.playerSessions.has('S-a5')).toBe(false);
  });
});

describe('minor (2026-10-10) — the 5s sweep services EVERY tournament, even while one tournament\'s break is deferred', () => {
  const SWEEP = fnSrc('function sweepTournamentRebalances(');
  function run(sweep: string) {
    const tournamentTables = new Map([['T1a', 'tour1'], ['T1b', 'tour1'], ['T2a', 'tour2'], ['T2b', 'tour2']]);
    const calls: string[] = [];
    const { exports } = load(sweep, {
      tournamentTables, tournamentBreaksAwaitingHandEnd: new Map([['T1a', 'tour1']]),
      pruneBrokenTournamentTables() {},
      tournamentManager: { getTournament: (id: string) => ({ status: 'running', tableIds: id === 'tour1' ? ['T1a', 'T1b'] : ['T2a', 'T2b'] }) },
      planTournamentRebalance: (id: string) => ({ breakTableId: id === 'tour1' ? 'T1a' : 'T2b', playersToMove: [] }),
      handleTableRebalance: (id: string) => { calls.push(id); },                // tour1's break stays deferred (mid-hand)
      // S1 (2026-10-10): the sweep also prunes removed tables' bust-check captures.
      tournamentBustChecksPending: new Map(), tournamentDealsHeldForBustCheck: new Set(), tableManager: { getTable: () => ({}) },
    }, '{ sweepTournamentRebalances }');
    exports.sweepTournamentRebalances();
    exports.sweepTournamentRebalances();
    return calls;
  }
  it('both tournaments are rebalanced on every tick, each once', () => {
    expect(run(SWEEP)).toEqual(['tour1', 'tour2', 'tour1', 'tour2']);
  });
  it('CONTROL — the old `break` after the first tournament starves tour2 while tour1\'s break is deferred', () => {
    const CONT = 'continue; // never stop servicing the other tournaments (a deferred break re-asks every tick)';
    expect(SWEEP).toContain(CONT);
    expect(run(SWEEP.replace(CONT, 'break;'))).toEqual(['tour1', 'tour1']);
  });
});

describe('minor (2026-10-10) — Omaha / Stud HI-LO hands reveal their deck seed like every other hand (fairness)', () => {
  const cfg = (id: string) => ({ tableId: id, tableName: id, smallBlind: 10, bigBlind: 20, minBuyIn: 100, maxBuyIn: 1000, maxPlayers: 9 } as any);
  function playOne(t: PokerTable) {
    for (let i = 0; i < 3; i++) t.sitDown(i, `p${i}`, 1000, `p${i}`, true);
    const commits: any[] = [];
    const reveals: any[] = [];
    t.on('deckCommitment', (c: any) => commits.push(c));
    t.on('deckSeedRevealed', (c: any) => reveals.push(c));
    let inner: boolean | null = null;
    let potNames: string[] = [];
    t.once('handResult', (d: any) => { potNames = d.results.map((r: any) => r.potName); inner = t.startNewHand(); });   // P2 holds inside the hi-lo emit too
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    return { commits, reveals, inner, potNames };
  }
  it('Omaha Hi-Lo: the finished hand\'s committed seed is revealed', () => {
    const x = playOne(new OmahaTable(cfg('o8'), true));
    expect(x.commits).toHaveLength(1);
    expect(x.reveals.map((r) => [r.handNumber, r.hash])).toEqual([[1, x.commits[0].hash]]);
    expect(x.inner).toBe(false);
  });
  it('Seven Card Stud Hi-Lo: the finished hand\'s committed seed is revealed', () => {
    // An ante, so the winner has invested and the HI-LO split runs (with nothing invested it defers to the base class).
    const x = playOne(new SevenStudTable({ ...cfg('s8'), ante: 10 }, false, true));
    expect(x.potNames).toEqual(['Main Pot (High)']);                    // the hi-lo override's own award
    expect(x.commits).toHaveLength(1);
    expect(x.reveals.map((r) => [r.handNumber, r.hash])).toEqual([[1, x.commits[0].hash]]);
    expect(x.inner).toBe(false);
  });
  it('wiring: both hi-lo overrides end through the base emitHandCompletion (no bare handResult emit left)', () => {
    const fs = require('fs');
    const path = require('path');
    for (const f of ['OmahaTable.ts', 'SevenStudTable.ts']) {
      const src: string = fs.readFileSync(path.join(__dirname, '..', 'src', 'game', 'variants', f), 'utf8');
      expect({ f, bare: src.includes("this.emit('handResult'") }).toEqual({ f, bare: false });
      expect({ f, via: src.includes('this.emitHandCompletion(results, ') }).toEqual({ f, via: true });
    }
  });
});

describe('minor (2026-10-10) — a tournament start binds a registrant\'s seat only to a socket still signed in as HIM', () => {
  const HELPERS = slice('const registrantBindings = {', 'return bound;\n}\n');
  // 2026-10-24 (Sit & Go fix-all F6) — + drawSeatOrder (the start's random seat draw).
  const START = fnSrc('function startTournamentGame(') + '\n' + fnSrc('function drawSeatOrder(');
  const START_Q = fnSrc('function startQualifierTournament(');
  function harness(start: string) {
    const tm = new TournamentManager();
    const tables = new Map<string, PokerTable>();
    let n = 0;
    const authSessions = new Map<string, any>();
    const playerSessions = new Map<string, any>();
    const live = new Map<string, any>();
    const mkSocket = (sid: string) => {
      const s: any = { id: sid, connected: true, emitted: [] as any[], rooms: new Set<string>() };
      s.emit = (ev: string, d: any) => s.emitted.push([ev, d]);
      s.join = (r: string) => s.rooms.add(r);
      s.leave = (r: string) => s.rooms.delete(r);
      live.set(sid, s);
      return s;
    };
    const { exports } = load(`${HELPERS}\n${start}`, {
      tournamentManager: tm, tournamentTables: new Map(), fastModeTables: new Map(), authSessions, playerSessions,
      io: { to: () => { const op: any = { emit() {}, except: () => op }; return op; }, emit() {}, sockets: { sockets: live } }, DEFAULT_BLIND_LEVELS, qualifierBlindLevels, qualifierEventConfig,
      tableManager: {
        createQuickTable: (name: string, _seats: number, sb: number, bb: number, buyIn: number) => {
          const id = `T${++n}`;
          tables.set(id, new PokerTable({ tableId: id, tableName: name, smallBlind: sb, bigBlind: bb, minBuyIn: buyIn, maxBuyIn: buyIn * 10, maxPlayers: 9 } as any));
          return id;
        },
        getTable: (id: string) => tables.get(id),
      },
      notifyPlayer: async () => {}, ensureTableProgressListener() {}, broadcastGameState() {}, scheduleAIAction() {},
      bootstrapTournamentTables() {}, console: { log() {}, warn() {}, error() {} },
      randomInt,   // 2026-10-23 (S1) — the qualifier seat draw
    }, '{ startTournamentGame: typeof startTournamentGame !== "undefined" ? startTournamentGame : null, startQualifierTournament: typeof startQualifierTournament !== "undefined" ? startQualifierTournament : null, registrantBindings }');
    return { tm, tables, authSessions, playerSessions, mkSocket, m: exports };
  }

  it('startTournamentGame: Alice\'s registration socket now signed in as BOB (with his own seat) → Alice is bound to her OWN other socket; Carl\'s signed-out socket → his seat is absent; Dave unchanged', () => {
    const h = harness(START);
    const tid = h.tm.createTournament({ name: 'SNG', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: DEFAULT_BLIND_LEVELS } as any);
    for (const [pid, sid, uid] of [['p-alice', 'S1', 101], ['p-carl', 'S3', 103], ['p-dave', 'S4', 104]] as const) {
      h.mkSocket(sid);
      h.tm.registerPlayer(tid, pid, pid, sid, uid);
    }
    h.authSessions.set('S1', { userId: 102, username: 'bob' });               // B's stored sign-in landed on A's socket
    const bobSeat = { socketId: 'S1', tableId: 'cash', seatIndex: 2, playerName: 'bob', playerId: 'p-bob' };
    h.playerSessions.set('S1', bobSeat);
    h.mkSocket('S1b');
    h.authSessions.set('S1b', { userId: 101, username: 'alice' });            // Alice reconnected on S1b (no seat)
    h.authSessions.set('S4', { userId: 104, username: 'dave' });
    h.m.startTournamentGame(tid);
    const t = h.tm.getTournament(tid)!;
    expect(h.playerSessions.get('S1')).toBe(bobSeat);                         // Bob's own session untouched
    expect(h.playerSessions.get('S1b')).toMatchObject({ playerId: 'p-alice' });
    expect(h.playerSessions.get('S3')).toBeUndefined();                       // Carl: absent seat, no session
    expect(h.playerSessions.get('S4')).toMatchObject({ playerId: 'p-dave' });
    expect(Object.fromEntries(t.players.map((p) => [p.playerId, p.socketId]))).toEqual({ 'p-alice': 'S1b', 'p-carl': '', 'p-dave': 'S4' });
    expect(h.m.registrantBindings).toEqual({ rebound: 1, unbound: 1 });
    expect(h.tables.get('T1')!.seats.filter((s) => s.state === 'occupied')).toHaveLength(3);   // every registrant is seated
  });

  it('CONTROL — the pre-fix start binds Alice\'s seat to whoever holds her registration socket (Bob), overwriting his session', () => {
    const OLD = '    const boundSid = bindRegistrantSocket(tournamentId, tp);\n    if (!boundSid) continue;\n';
    expect(START).toContain(OLD);
    const h = harness(START.replace(OLD, '    const boundSid = tp.socketId;\n'));
    const tid = h.tm.createTournament({ name: 'SNG', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: DEFAULT_BLIND_LEVELS } as any);
    h.mkSocket('S1'); h.mkSocket('S4');
    h.tm.registerPlayer(tid, 'p-alice', 'alice', 'S1', 101);
    h.tm.registerPlayer(tid, 'p-dave', 'dave', 'S4', 104);
    h.authSessions.set('S1', { userId: 102, username: 'bob' });
    h.m.startTournamentGame(tid);
    expect(h.playerSessions.get('S1')).toMatchObject({ playerId: 'p-alice' });   // Bob's socket now plays Alice's stack
  });

  it('startQualifierTournament: by the registration\'s attested MASTER id', () => {
    const h = harness(START_Q);
    h.mkSocket('Q1'); h.mkSocket('Q2');
    h.authSessions.set('Q1', { userId: 102, username: 'bob', masterUserId: 'm-bob' });   // Alice's registration socket, now Bob
    h.authSessions.set('Q2', { userId: 103, username: 'carl', masterUserId: 'm-carl' });
    const r = h.m.startQualifierTournament([
      { id: 'q-alice', name: 'Alice A.', socketId: 'Q1', masterId: 'm-alice' },
      { id: 'q-carl', name: 'Carl C.', socketId: 'Q2', masterId: 'm-carl' },
    ], 50000);
    expect(r).toBeTruthy();
    expect(h.playerSessions.get('Q1')).toBeUndefined();
    expect(h.playerSessions.get('Q2')).toMatchObject({ playerId: 'q-carl' });
    const t = h.tm.getTournament(r.tournamentId)!;
    expect(t.players.find((p) => p.playerId === 'q-alice')!.socketId).toBe('');
  });
});

describe('Q1/Q2 + minors — wiring', () => {
  it('the mover lookup is the live-seat one; the pending-bust deferral precedes any move; no playerId-only seat lookup is left in the rebalance', () => {
    expect(P.rebalance).toContain(LIVE_LOOKUP);
    // The P1 log tag now names the DEFERRAL (outcome break_deferred) — no mover is skipped any more.
    expect(P.rebalance.indexOf("event: 'rebalance_pending_bust_not_moved', outcome: 'break_deferred'")).toBeGreaterThan(P.rebalance.indexOf(PENDING_DEFER));
    expect(P.rebalance.indexOf(PENDING_DEFER)).toBeLessThan(P.rebalance.indexOf('const movers'));
    // M1 (2026-10-10): the ONLY mover not moved is one with no live seat there (settled after the break).
    const moverLoop = P.rebalance.slice(P.rebalance.indexOf('const movers'), P.rebalance.indexOf(MOVER_PUSH));
    expect(moverLoop.split('continue;').length - 1).toBe(1);
    expect(moverLoop).toContain('if (!breakSeat) { withoutLiveSeat.push(player); continue; }');
    expect(P.rebalance).not.toMatch(/seats\.find(Index)?\(s => s\.state === 'occupied' && s\.playerId ===/);
    expect(P.helpers).toContain(BUST_LOOKUP);   // S1: runTournamentBustCheck
    expect(P.helpers).toContain("return table.seats.findIndex((s) => s.state === 'occupied' && !s.eliminated && s.playerId === playerId);");
    expect(SRC).toContain('breaksDeferredPendingBust: 0, reentrySessionsCreated: 0,');
  });
});

// ───────────────────────────── S1 / S2 / M1-M4 (2026-10-10, review pe2) ─────────────────────────────

/** S1 controls: the pieces the fix added, taken out again. */
const DEAL_GUARD = '    if (tournamentDealWaitsForBustCheck(tableId, tId, table)) {';
const LEFTOVER = '    if (!s.eliminated || unsettledLeftover(s)) bustedSeatIdx.push(i);';
const START_ROUTE = '    if (liveTournamentId) {';
function withoutDealGuard(autoStart: string): string {
  expect(autoStart).toContain(DEAL_GUARD);
  return autoStart.replace(DEAL_GUARD, '    if (false) {');
}
function withoutLeftoverBusts(helpers: string): string {
  expect(helpers).toContain(LEFTOVER);
  return helpers.replace(LEFTOVER, '    if (!s.eliminated) bustedSeatIdx.push(i);');
}
// F50 (2026-10-21): a hand END deals through autoStartNextHand at EVERY table now (not only
// inside the tournament branch) — the pre-S1 control takes that route out as well.
// (fix round 3: that deal is `try { autoStartNextHand(…) } catch (err) { … settleDealThrow … }`.)
const HAND_END_COND = '    if (table.currentPhase === GamePhase.HandComplete) {\n      // Fix round 3 (2026-11-05) — its deal settles a deal-time payout fault';
const HAND_END_ROUTE = `${HAND_END_COND} like the timers' (others rethrown).\n      try { autoStartNextHand(session.tableId); }`;
function withoutStartHandRoute(startHand: string): string {
  expect(startHand).toContain(START_ROUTE);
  expect(startHand).toContain(HAND_END_ROUTE);
  return startHand.replace(START_ROUTE, '    if (false) {').replace(HAND_END_COND, '    if (false) {\n      // Fix round 3 (2026-11-05) — its deal settles a deal-time payout fault');
}
/** All three S1 locks out: the pre-S1 code. */
const PRE_S1 = { autoStart: withoutDealGuard(P.autoStart), helpers: withoutLeftoverBusts(P.helpers), startHand: withoutStartHandRoute(P.startHand) };
const STALE_MS = (() => {
  const m = /const TOURNAMENT_BUST_CHECK_STALE_MS = ([0-9_]+);/.exec(SRC);
  if (!m) throw new Error('TOURNAMENT_BUST_CHECK_STALE_MS not found');
  return Number(m[1].replace(/_/g, ''));
})();

describe('S1 — a tournament table never deals before its bust check has run', () => {
  /**
   * The reviewer's X1: TA 7 / TB 5 / TC 7 (19 alive). TB's hand ends with b4 at 0 (b0 won it) and
   * TB's handleHandComplete is held in a signed-in player's persistence (its bust check has not run).
   * TA's hand busts a6 → 18 alive → Rule 1 wants TB broken: DEFERRED (Q1 — pending bust). TB has
   * 5 alive, so the under-5 wait never held its deal: the server's timer — and the client's
   * auto-deal 'startHand' — dealt it, and PokerTable flagged b4 eliminated on the table only.
   */
  async function x1(over: Partial<typeof P> = {}) {
    const hold = deferred();
    const w = world({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 5, 5000, 200), TC: field('c', 7, 5000, 300) }, over, scope: persistenceScope(hold.p) });
    const elim = eliminations(w);
    const TA = w.tables.get('TA')!;
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    const sB1 = w.wireSocket('S-b1');
    TB.seats[4].chipCount = 0;
    TB.seats[0].chipCount = 10000;                                          // b0 won b4's stack
    (TB as any).currentPhase = GamePhase.HandComplete;
    TA.seats[6].chipCount = 0;
    TA.seats[0].chipCount = 10000;
    (TA as any).currentPhase = GamePhase.HandComplete;
    const before = w.chipsInPlay();
    const tbDone = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    await flush();                                                          // …TB is inside mergeUserStats
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);   // a6 busts → TB's break deferred
    expect(w.m.tournamentBreaksAwaitingHandEnd.get('TB')).toBe(w.tid);
    return { w, elim, TA, TB, sB1, hold, tbDone, before };
  }
  const b4 = (x: Awaited<ReturnType<typeof x1>>) => ({
    hand: x.TB.handNumber, seat: { chips: x.TB.seats[4].chipCount, eliminated: x.TB.seats[4].eliminated },
    aliveInTM: !x.w.tm.getTournament(x.w.tid)!.players.find((p) => p.playerId === 'b4')!.eliminated,
  });

  it('TB (5 alive) does NOT deal while its bust check is pending — neither the server timer nor the client\'s startHand; then b4 is eliminated ONCE by b0, TB breaks, nobody seatless, nothing minted or credited, the tournament finishes', async () => {
    const x = await x1();
    x.w.m.autoStartNextHand('TB');                                          // the server's own hand-boundary timer
    await x.sB1.handlers.startHand();                                       // poker-3d auto-deal (~2s after HandComplete)
    expect(b4(x)).toEqual({ hand: 0, seat: { chips: 0, eliminated: false }, aliveInTM: true });
    expect(x.w.m.tournamentHandStartSafety).toMatchObject({ dealsHeldForBustCheck: 1, clientHandStartsRouted: 1 });
    expect(x.w.m.tournamentDealsHeldForBustCheck.has('TB')).toBe(true);
    expect(x.w.scheduled).toContain('TB');                                  // re-scheduled (the stale backstop)
    x.w.scheduled.length = 0;
    x.hold.resolve();
    await x.tbDone;
    await flush();
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(x.elim.filter((e) => e.playerId === 'b4')).toEqual([{ playerId: 'b4', eliminatorId: 'b0' }]);
    expect([...t.tableIds].sort()).toEqual(['TA', 'TC']);                   // b4's elimination ran the deferred break
    expect(x.w.m.tournamentDealsHeldForBustCheck.has('TB')).toBe(false);    // re-kicked
    expect(x.w.scheduled).toContain('TB');
    expect(x.w.seatless()).toEqual([]);
    expect(x.w.couldNotPlace()).toEqual([]);
    expect(x.w.chipsInPlay()).toBe(x.before);
    expect(x.w.credits).toEqual([]);
    expect(x.w.m.tournamentHandStartSafety.bustLeftoversEliminated).toBe(0);
    expect([...x.w.stubbed].filter((n) => /BustCheck|bustCheck|Tournament|tournament|scheduleAutoStart/.test(n))).toEqual([]);
    playDownTo(x.w, 'a0');
    expect(t.status).toBe('finished');
  });

  it('CONTROL — pre-S1 (no deal guard, no startHand route, no leftover lock): TB deals hand 1, b4 is flagged on the table only and stays ALIVE in the tournament after his bust check', async () => {
    const x = await x1(PRE_S1);
    x.w.m.autoStartNextHand('TB');
    expect(b4(x)).toEqual({ hand: 1, seat: { chips: 0, eliminated: true }, aliveInTM: true });
    x.hold.resolve();
    await x.tbDone;
    await flush();
    expect(b4(x).aliveInTM).toBe(true);                                     // the bust check skipped him: never eliminated
    expect(x.elim.filter((e) => e.playerId === 'b4')).toEqual([]);
  });

  it('CONTROL — the pre-S1 socket startHand (the client\'s auto-deal) deals TB at once, bypassing the tournament guards', async () => {
    const x = await x1({ startHand: withoutStartHandRoute(P.startHand) });
    await x.sB1.handlers.startHand();
    expect(b4(x)).toMatchObject({ hand: 1, seat: { chips: 0, eliminated: true } });
  });

  it('(c) alone — a deal that slipped in first (no deal guard): the bust check still eliminates b4, ONCE, attributed to b0 (his hand\'s capture)', async () => {
    const x = await x1({ autoStart: withoutDealGuard(P.autoStart) });
    x.w.m.autoStartNextHand('TB');
    expect(b4(x)).toMatchObject({ hand: 1, seat: { chips: 0, eliminated: true } });
    x.hold.resolve();
    await x.tbDone;
    await flush();
    expect(x.elim.filter((e) => e.playerId === 'b4')).toEqual([{ playerId: 'b4', eliminatorId: 'b0' }]);
    expect(x.w.m.tournamentHandStartSafety.bustLeftoversEliminated).toBe(1);
    expect(x.w.logs.some((l) => l.includes('bust_check_leftover_eliminated') && l.includes('"attributed":true'))).toBe(true);
    await x.w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 1 }]);   // a later check: nothing new
    expect(x.elim.filter((e) => e.playerId === 'b4')).toHaveLength(1);
  });

  it('(a) alone — the deal guard without the leftover lock: same good outcome (b4 eliminated once by b0)', async () => {
    const x = await x1({ helpers: withoutLeftoverBusts(P.helpers) });
    x.w.m.autoStartNextHand('TB');
    expect(b4(x).hand).toBe(0);
    x.hold.resolve();
    await x.tbDone;
    await flush();
    expect(x.elim.filter((e) => e.playerId === 'b4')).toEqual([{ playerId: 'b4', eliminatorId: 'b0' }]);
  });

  it('startHand on a live tournament table obeys the director pause and a deferred break (a table not at a hand end is refused, code tournament_hand_held)', async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 3, 5000, 200) } });
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    const s = w.wireSocket('S-b1');
    (TB as any).currentPhase = GamePhase.HandComplete;
    w.tm.pauseTournament(w.tid, true);
    await s.handlers.startHand();
    expect(TB.handNumber).toBe(0);                                          // paused: held at the boundary
    w.tm.pauseTournament(w.tid, false);
    (TB as any).currentPhase = GamePhase.WaitingForPlayers;                 // its first deal never happened
    w.m.tournamentBreaksAwaitingHandEnd.set('TB', w.tid);
    await s.handlers.startHand();
    expect(TB.handNumber).toBe(0);
    expect(s.emitted).toContainEqual(['error', expect.objectContaining({ code: 'tournament_hand_held', reason: 'break_pending' })]);
  });

  /** X1b — one table: TB 4. b3 busts; TB's bust check is held in persistence. */
  async function single(over: Partial<typeof P> = {}, hold: Promise<void> | null = null) {
    const w = world({ layout: { TB: field('b', 4, 5000, 200) }, over, scope: persistenceScope(hold) });
    const elim = eliminations(w);
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    const s = w.wireSocket('S-b1');
    TB.seats[3].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const tbDone = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    return { w, elim, TB, s, tbDone };
  }
  /** b0 busts b1 and b2 in the next hand (real bust check). */
  async function bustTheRest(x: Awaited<ReturnType<typeof single>>) {
    if (x.TB.currentPhase === GamePhase.HandComplete) x.w.m.autoStartNextHand('TB');
    foldOut(x.TB);
    x.TB.seats[0].chipCount = 20000;
    x.TB.seats[1].chipCount = 0;
    x.TB.seats[2].chipCount = 0;
    (x.TB as any).currentPhase = GamePhase.HandComplete;
    await x.w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 1 }]);
  }

  it('single table: the next deal (timer AND client startHand) waits for the bust check; b3 is eliminated by b0; the tournament FINISHES', async () => {
    const hold = deferred();
    const x = await single({}, hold.p);
    x.w.m.autoStartNextHand('TB');
    await x.s.handlers.startHand();
    expect(x.TB.handNumber).toBe(0);
    hold.resolve();
    await x.tbDone;
    await flush();
    expect(x.elim).toEqual([{ playerId: 'b3', eliminatorId: 'b0' }]);
    await bustTheRest(x);
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(t.status).toBe('finished');
    expect(t.players.filter((p) => !p.eliminated).map((p) => p.playerId)).toEqual(['b0']);
    expect(x.w.credits).toEqual([]);
  });

  it('CONTROL — single table pre-S1 (X1b): the deal lands first, b3 is never eliminated — the tournament can never finish', async () => {
    const hold = deferred();
    const x = await single(PRE_S1, hold.p);
    x.w.m.autoStartNextHand('TB');
    hold.resolve();
    await x.tbDone;
    await flush();
    await bustTheRest(x);
    const t = x.w.tm.getTournament(x.w.tid)!;
    expect(t.status).toBe('running');
    expect(t.players.filter((p) => !p.eliminated).map((p) => p.playerId).sort()).toEqual(['b0', 'b3']);
    expect(x.TB.startNewHand()).toBe(false);                                // no hand can ever be dealt again
  });

  it(`a bust check whose handler HANGS is run by the deal guard after ${STALE_MS}ms, from its capture (b3 by b0); the table deals; the late handler then does nothing`, async () => {
    const hold = deferred();
    const x = await single({}, hold.p);
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(0);
    jest.advanceTimersByTime(STALE_MS + 1);
    x.w.m.autoStartNextHand('TB');
    expect(x.elim).toEqual([{ playerId: 'b3', eliminatorId: 'b0' }]);
    expect(x.TB.handNumber).toBe(1);
    expect(x.w.m.tournamentHandStartSafety.bustChecksRunLate).toBe(1);
    expect(x.w.logs.some((l) => l.includes('bust_check_run_late') && l.includes('"reason":"stale"'))).toBe(true);
    hold.resolve();
    await x.tbDone;
    await flush();
    expect(x.elim).toHaveLength(1);
  });

  it('a hand-complete handler that THROWS after its capture: the handResult listener\'s catch (runPendingTournamentBustChecks) runs the check at once and re-kicks the held deal', async () => {
    const w = world({
      layout: { TB: field('b', 4, 5000, 200) },
      scope: {
        ...persistenceScope(null),
        progressionManager: new Proxy({} as Record<string, unknown>, {
          get: (_t, k) => (k === 'recordHandPlayed' ? () => { throw new Error('progression boom'); } : () => undefined),
        }),
      },
    });
    const elim = eliminations(w);
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    TB.seats[3].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await expect(w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }])).rejects.toThrow('progression boom');
    expect(w.m.tournamentBustChecksPending.has('TB')).toBe(true);
    w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(0);                                          // held (not dealt over a pending bust)
    w.scheduled.length = 0;
    w.m.runPendingTournamentBustChecks('TB', 'hand_complete_threw');
    expect(elim).toEqual([{ playerId: 'b3', eliminatorId: 'b0' }]);
    expect(w.scheduled).toContain('TB');                                // re-kicked
    expect(w.m.tournamentDealsHeldForBustCheck.has('TB')).toBe(false);
    expect(w.m.tournamentBustChecksPending.has('TB')).toBe(false);
  });

  it('V1 (a) — a hand with NO bust holds the next deal too, until ITS check has run; then the table deals', async () => {
    const hold = deferred();
    const w = world({ layout: { TB: field('b', 4, 5000, 200) }, scope: persistenceScope(hold.p) });
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    (TB as any).currentPhase = GamePhase.HandComplete;
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 300 }]);
    await flush();
    expect(w.m.tournamentBustChecksPending.get('TB')?.size).toBe(1);        // pending although nobody busted
    w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(0);
    expect(w.m.tournamentHandStartSafety.dealsHeldForBustCheck).toBe(1);
    w.scheduled.length = 0;
    hold.resolve();
    await done;
    await flush();
    expect(w.m.tournamentBustChecksPending.has('TB')).toBe(false);
    expect(w.scheduled).toContain('TB');                                  // re-kicked by the check
    w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(1);
  });

  it('wiring: handleHandComplete captures before its first await and runs + re-kicks at its end; the handResult listener catches; startHand routes live tournament tables', () => {
    const hhc = P.handComplete;
    const capAt = hhc.indexOf('const tournamentBustCheck = captureTournamentBustCheck(tableId, table, results);');
    expect(capAt).toBeGreaterThan(-1);
    expect(capAt).toBeLessThan(hhc.indexOf('await mergeUserStats('));
    expect(hhc.indexOf("runTournamentBustCheck(tableId, table, tournamentBustCheck, 'hand_complete');")).toBeLessThan(hhc.indexOf('rekickTournamentDealAfterBustCheck(tableId);'));
    expect(SRC).toContain('handleHandComplete(tableId, data.results).catch((e: any) => {');
    expect(SRC).toContain("runPendingTournamentBustChecks(tableId, 'hand_complete_threw');");
    expect(P.autoStart.indexOf(DEAL_GUARD)).toBeLessThan(P.autoStart.indexOf('const started = table.startNewHand();'));
    expect(P.autoStart.indexOf(DEAL_GUARD)).toBeLessThan(P.autoStart.indexOf('if (tournamentBreaksAwaitingHandEnd.get(tableId) === tId) {'));
    // fix round 3: the deal is `try { started = table.startNewHand(); } catch (err) { … settleDealThrow … }`
    expect(P.startHand.indexOf(START_ROUTE)).toBeLessThan(P.startHand.indexOf('started = table.startNewHand();'));
    expect(P.startHand).toContain('autoStartNextHand(session.tableId);');
  });
});

describe('S2 — a voluntary leave from a LIVE tournament seat keeps the seat in play, absent; he can come back', () => {
  /** TA 6 / TB 5; b2 seated on his live, signed-in socket at TB. */
  function leaveWorld(over: Partial<typeof P> = {}, scope: Record<string, unknown> = {}) {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over, scope });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    return { w, s, TB: w.tables.get('TB')! };
  }
  const PRE_S2 = { handlePlayerLeave: P.handlePlayerLeave.replace('  if (table && !keepTournamentSeatOnLeave(socket, session, table, tournamentSeat)) {', '  if (table) {') };

  it('Back to Lobby (leaveTable → handlePlayerLeave): his seat stays occupied with his 5000, absent (no session, out of the room), reserved past its hand limit (short clock); nothing credited; he is told (tournamentSeatKept)', () => {
    const { w, s, TB } = leaveWorld();
    const before = w.chipsInPlay();
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000, eliminated: false, playerId: 'b2' });
    expect(w.playerSessions.has('S-b2')).toBe(false);
    expect(s.rooms.has('table:TB')).toBe(false);
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TB', seatIndex: 2, tournament: true, handsRemaining: 0, masterUserId: 'm-b2' });
    expect(w.seatless()).toEqual([]);
    expect(w.chipsInPlay()).toBe(before);
    expect(w.credits).toEqual([]);
    expect(s.emitted).toContainEqual(['tournamentSeatKept', { tournamentId: w.tid, tableId: 'TB', seatIndex: 2, tournamentName: 'Rebalance Cup', chips: 5000 }]);
    expect(w.audits).toContainEqual(expect.objectContaining({
      action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ userId: 202, amount: 5000, reason: 'voluntary_leave_seat_kept', seatKept: true }),
    }));
    expect(w.m.tournamentSeatKeep).toMatchObject({ kept: 1, keptUnreserved: 0 });
    // the real reservation / keep / audit code ran (nothing it relies on was an inert stub)
    expect([...w.stubbed].filter((n) => /reserve|keep|Tournament|tournament|auditLog|noteAbsent/.test(n))).toEqual([]);
  });

  it('CONTROL — pre-S2 the leave stood the seat up: his 5000 gone, b2 ALIVE with no seat (the X3 repro)', () => {
    const { w, s, TB } = leaveWorld(PRE_S2);
    const before = w.chipsInPlay();
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2].state).toBe('empty');
    expect(w.seatless()).toEqual(['b2']);
    expect(w.chipsInPlay()).toBe(before - 5000);
  });

  it('mid-hand, on his turn FACING a raise: folded at once, the seat stays in the hand (no deferred stand-up, no pot erased)', () => {
    const { w, s, TB } = leaveWorld();
    expect(TB.startNewHand()).toBe(true);
    expect(TB.playerRaise(TB.activeSeatIndex, 400)).toBe(true);             // the first to act raises
    for (let g = 0; g < 10 && TB.activeSeatIndex !== 2; g++) { const a = TB.activeSeatIndex; if (!TB.playerCall(a)) TB.playerCheck(a); }
    expect(TB.activeSeatIndex).toBe(2);
    expect(TB.currentBetToMatch - TB.seats[2].currentBet).toBeGreaterThan(0);
    const total = w.chipsInPlay();
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', folded: true });
    expect(TB.activeSeatIndex).not.toBe(2);
    expect(w.chipsInPlay()).toBe(total);
    expect(w.credits).toEqual([]);
  });

  it('Z6 — mid-hand, on his turn with a FREE check (the big blind\'s option): CHECKED, not folded — the seat stays live in the hand; nothing moves', () => {
    const { w, s, TB } = leaveWorld();
    expect(TB.startNewHand()).toBe(true);
    for (let g = 0; g < 10 && TB.activeSeatIndex !== 2; g++) { const a = TB.activeSeatIndex; if (!TB.playerCall(a)) TB.playerCheck(a); }
    expect(TB.activeSeatIndex).toBe(2);
    expect(TB.currentBetToMatch - TB.seats[2].currentBet).toBe(0);           // b2 is the big blind, everyone limped
    const total = w.chipsInPlay();
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', folded: false });
    expect(TB.currentPhase).toBe(GamePhase.Flop);                            // his check closed the pre-flop round
    expect(w.chipsInPlay()).toBe(total);
    expect(w.credits).toEqual([]);
  });

  it('the absent seat is played out: when its stack is gone the bust check eliminates him; the reservation\'s 6h expiry credits nothing; the tournament finishes; no wallet credit ever', async () => {
    const { w, s, TB } = leaveWorld();
    const elim = eliminations(w);
    w.m.handlePlayerLeave(s);
    TB.seats[0].chipCount += TB.seats[2].chipCount;                         // blinded / folded out to b0
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    expect(elim).toEqual([{ playerId: 'b2', eliminatorId: 'b0' }]);
    jest.advanceTimersByTime(6 * 3600_000);
    await flush();
    expect(w.credits).toEqual([]);
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ reason: 'reserve_expiry' }) }));
    const t = playDownTo(w, 'a0');
    expect(t.status).toBe('finished');
    expect(w.credits).toEqual([]);
  });

  it('Return to tournament (returnToTournamentSeat): back on the SAME seat (the seat\'s entrant id), his reservation consumed (its timer cleared), reconnectedToTable + success on the ack and returnToTournamentResult', async () => {
    const { w, s, TB } = leaveWorld();
    w.m.handlePlayerLeave(s);
    const sock = w.wireSocket('S-b2');
    const acks: unknown[] = [];
    await sock.handlers.returnToTournamentSeat({}, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 }]);
    expect(sock.emitted).toContainEqual(['returnToTournamentResult', { success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 }]);
    expect(sock.emitted).toContainEqual(['reconnectedToTable', { tableId: 'TB', seatIndex: 2, tournamentId: w.tid, sittingOut: false }]);   // F87 (2026-10-21): + sittingOut
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'TB', seatIndex: 2, playerId: 'b2' });
    expect(sock.rooms.has('table:TB')).toBe(true);
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    jest.advanceTimersByTime(6 * 3600_000);
    expect(w.audits.filter((a) => a.d?.reason === 'reserve_expiry')).toEqual([]);   // the consumed reservation's timer was cleared
    expect(w.m.tournamentSeatKeep.returned).toBe(1);
  });

  it('a cash join from that socket leaves the seat in play too; an existing CASH reservation of his is never overwritten (its stack would be stranded) — the seat stays absent unreserved and is still found by account', async () => {
    const { w, s, TB } = leaveWorld();
    const cashTimer = setTimeout(() => {}, 6 * 3600_000);
    const cashRes = { tableId: 'CASH-1', seatIndex: 3, playerName: 'b2', chips: 2000, expiresAt: Date.now() + 3600e3, cleanupTimer: cashTimer, handsRemaining: 20, tournament: false };
    w.reservedSeats.set(202, cashRes);
    w.m.handlePlayerLeave(s);                                               // what joinTable / quickPlay / the waitlist do first
    expect(w.reservedSeats.get(202)).toBe(cashRes);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.m.tournamentSeatKeep).toMatchObject({ kept: 1, keptUnreserved: 1 });
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat(undefined, (r: unknown) => acks.push(r));
    expect(acks[0]).toMatchObject({ success: true, tableId: 'TB', seatIndex: 2 });
    expect(w.reservedSeats.get(202)).toBe(cashRes);                         // the cash seat's own reservation, untouched
  });

  it('not kept for an entrant who is OUT (the hand-start suspension stand-up disqualifies first): stood up as before, nothing credited', () => {
    const { w, s, TB } = leaveWorld();
    w.tm.disqualifyPlayers(w.tid, ['b2']);
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2].state).toBe('empty');
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.credits).toEqual([]);
    expect(w.m.tournamentSeatKeep.kept).toBe(0);
  });

  it('return refusals: a SUSPENDED player is not put back (play gate; the seat stays absent for the hand-start gate); another account has no seat there; a socket seated at ANOTHER (cash) table gets already_seated', async () => {
    let refusal: any = { code: 'player_suspended', message: 'SUSPENDED' };
    const { w, s } = leaveWorld({}, { assertPlayable: async () => refusal });
    w.m.handlePlayerLeave(s);
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({}, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: false, error: 'SUSPENDED', code: 'player_suspended' }]);
    expect(w.playerSessions.has('S-b2')).toBe(false);
    refusal = null;
    const other = w.wireSocket('S-x');
    w.authSessions.set('S-x', { userId: 999, username: 'x', masterUserId: 'm-x' });
    await other.handlers.returnToTournamentSeat({}, (r: unknown) => acks.push(r));
    expect(acks[1]).toMatchObject({ success: false, code: 'no_tournament_seat' });
    // b2 sits at a CASH table on the same socket (P-c: the server's answer is authoritative).
    const cash = new PokerTable({ tableId: 'CASH-1', tableName: 'Beginner', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any);
    w.tables.set('CASH-1', cash);
    expect(cash.sitDown(4, 'b2', 2000, 'user_202', false)).toBe(true);
    w.playerSessions.set('S-b2', { socketId: 'S-b2', tableId: 'CASH-1', seatIndex: 4, playerName: 'b2', playerId: 'user_202', sittingOut: false });
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks[2]).toMatchObject({ success: false, code: 'already_seated' });
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'CASH-1', seatIndex: 4 });   // untouched
    expect(w.tables.get('TB')!.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    // A socket seated at ITS OWN live tournament seat is answered success (already there), never already_seated.
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    const seated = w.wireSocket('S-b1');
    await seated.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks[3]).toEqual({ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 1 });
    expect(w.m.tournamentSeatKeep.returnAlreadyThere).toBe(1);
  });

  it('a single-table tournament still FINISHES after a player left it (his absent seat is played out and busts)', async () => {
    const w = world({ layout: { TB: field('b', 3, 5000, 200) } });
    const elim = eliminations(w);
    const TB = w.tables.get('TB')!;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s);
    TB.seats[0].chipCount = 15000;
    TB.seats[1].chipCount = 0;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 10000 }]);
    expect(elim.map((e) => e.playerId).sort()).toEqual(['b1', 'b2']);
    expect(w.tm.getTournament(w.tid)!.status).toBe('finished');
    expect(w.credits).toEqual([]);
  });

  it('wiring: handlePlayerLeave asks keepTournamentSeatOnLeave before any teardown; returnToTournamentSeat is gated first', () => {
    const hpl = P.handlePlayerLeave;
    // R2 (2026-10-11): the teardown itself is the ONE helper (teardownSeat), still only after the keep.
    expect(hpl.indexOf('if (table && !keepTournamentSeatOnLeave(socket, session, table, tournamentSeat)) {')).toBeGreaterThan(-1);
    expect(hpl.indexOf('if (table && !keepTournamentSeatOnLeave(socket, session, table, tournamentSeat)) {')).toBeLessThan(hpl.indexOf('teardownSeat('));
    const rts = P.returnToTournament;
    expect(rts.indexOf("await assertPlayable(socket, 'returnToTournamentSeat')")).toBeLessThan(rts.indexOf('restoreAbsentTournamentSeat('));
    expect(P.seatKeep).toContain('if (!tp || tp.eliminated) return false;');
    expect(P.seatKeep).toContain('if (!existing || (existing.tableId === session.tableId && existing.seatIndex === session.seatIndex)) {');
  });
});

describe('M1 — a break mover with no live seat is never seated with a stack nobody paid for', () => {
  const PRE_M1 = (rebalance: string) => withPreM1MoverStack(rebalance.replace('    if (!breakSeat) { withoutLiveSeat.push(player); continue; }\n', ''));

  /** The reviewer's X4: b3's 0-chip seat was flagged by PokerTable before his bust check; TA 5 + TB 4 → Rule 1 breaks TB. */
  function zombie(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) }, over });
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;
    TB.seats[3].eliminated = true;
    const before = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    const t = w.tm.getTournament(w.tid)!;
    const b3Seats = [...w.tables.values()].flatMap((tb) => (t.tableIds.includes(tb.config.tableId)
      ? tb.seats.filter((x) => x.state === 'occupied' && x.playerId === 'b3' && !x.eliminated).map((x) => ({ chips: x.chipCount, isAI: x.isAI }))
      : []));
    return { w, t, b3Seats, chipsDelta: w.chipsInPlay() - before };
  }

  it('his 0-chip (PokerTable-flagged) seat: not moved — eliminated through TournamentManager, audited; nobody seatless; chips conserved', () => {
    const z = zombie();
    expect(z.t.tableIds).toEqual(['TA']);
    expect(z.b3Seats).toEqual([]);
    expect(z.t.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(true);
    expect(z.chipsDelta).toBe(0);
    expect(z.w.seatless()).toEqual([]);
    expect(z.w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_ENTRANT_ELIMINATED_NO_LIVE_SEAT', d: expect.objectContaining({ playerId: 'b3', reason: 'busted_seat', credited: 0 }) }));
    expect(z.w.m.tournamentHandStartSafety.moversWithoutLiveSeat).toBe(1);
  });

  it('CONTROL — the pre-M1 mover seats him on TA as an AI with a stack nobody paid for (X4)', () => {
    const z = zombie({ rebalance: PRE_M1(P.rebalance) });
    expect(z.b3Seats).toEqual([{ chips: expect.any(Number), isAI: true }]);
    expect(z.b3Seats[0].chips).toBeGreaterThan(0);
    expect(z.chipsDelta).toBeGreaterThan(0);
  });

  it('no seat at all on the break table (a pre-S2 leave stood him up): eliminated, audited no_seat — never re-seated', () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) } });
    w.tables.get('TB')!.standUp(2);
    w.m.handleTableRebalance(w.tid);
    const t = w.tm.getTournament(w.tid)!;
    expect(t.tableIds).toEqual(['TA']);
    expect(t.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(true);
    expect(w.tables.get('TA')!.seats.some((x) => x.state === 'occupied' && x.playerId === 'b2')).toBe(false);
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_ENTRANT_ELIMINATED_NO_LIVE_SEAT', d: expect.objectContaining({ playerId: 'b2', reason: 'no_seat' }) }));
  });

  it('a live seat on ANOTHER table (a stale map): re-mapped, not moved, not eliminated', () => {
    // TA 5 + b2 physically on TA (3 free), TC 5 (4 free), TB 4 by the map (3 seated) → Rule 1 breaks TB.
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200), TC: field('c', 5, 5000, 300) } });
    const TA = w.tables.get('TA')!;
    expect(TA.sitDown(8, 'b2', 5000, 'b2', false, true)).toBe(true);        // his real seat is on TA…
    w.tables.get('TB')!.standUp(2);                                         // …the map still says TB
    const before = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    const t = w.tm.getTournament(w.tid)!;
    expect(t.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect([...t.tableIds].sort()).toEqual(['TA', 'TC']);                  // TB was the table broken
    expect(t.playerTableMap.get('b2')).toBe('TA');
    expect(w.m.tournamentHandStartSafety.moversWithoutLiveSeat).toBe(1);
    expect(TA.seats.filter((x) => x.state === 'occupied' && x.playerId === 'b2')).toHaveLength(1);
    expect(w.chipsInPlay()).toBe(before);
  });
});

describe('M2 — a bounty whose bust breaks the eliminator\'s own table reaches his NEW live seat', () => {
  const NEW = 'const bountySeat = tournamentLiveSeatOf(tournamentId, eliminatorId, brokenNow ? undefined : tableId);';
  async function run(helpers: string) {
    // TA 5 / TB 5: b0 busts b4 on TB → 9 alive → b4's elimination itself breaks TB (b0's stack moves to TA).
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: persistenceScope(null), config: { isBounty: true, bountyAmount: 1000 }, over: { helpers } });
    const TB = w.tables.get('TB')!;
    TB.seats[4].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const before = w.chipsInPlay();
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    const t = w.tm.getTournament(w.tid)!;
    const b0 = w.tables.get('TA')!.seats.find((s) => s.state === 'occupied' && s.playerId === 'b0');
    return { tableIds: t.tableIds, b0OnTA: b0?.chipCount, bountyEarnings: t.players.find((p) => p.playerId === 'b0')!.bountyEarnings, chipsDelta: w.chipsInPlay() - before };
  }
  it('the 1000 bounty is on b0\'s TA seat (11000), in play', async () => {
    expect(P.helpers).toContain(NEW);
    expect(await run(P.helpers)).toEqual({ tableIds: ['TA'], b0OnTA: 11000, bountyEarnings: 1000, chipsDelta: 1000 });
  });
  it('CONTROL — "broken?" read before the elimination: the bounty lands on the discarded TB copy (b0 plays on with 10000)', async () => {
    expect(await run(P.helpers.replace(NEW, 'const bountySeat = tournamentLiveSeatOf(tournamentId, eliminatorId, tableBroken ? undefined : tableId);')))
      .toEqual({ tableIds: ['TA'], b0OnTA: 10000, bountyEarnings: 1000, chipsDelta: 0 });
  });
});

describe('M3 — an elimination notice never goes to a socket now signed in as ANOTHER account', () => {
  const NOTICE = 'const bustSid = bustTp ? tournamentEntrantSocket(tournamentId, bustTp, tableId, i) : null;';
  /** Round 5 (P-e') — the "plays the seat AT this table" gate; a control switches it off (pre-P-e': any socket not seated elsewhere). */
  const PE_PRIME = '    const bustSidPlaysHere = !!bustSid && playerSessions.get(bustSid)?.tableId === tableId;\n';
  async function bustAbsentB3(helpers: string = P.helpers) {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 6, 5000, 200) }, over: { helpers } });
    // b3's tournament record names his registration socket 'reg-b3' — now signed in as Bob (999); b3 is away.
    const bob = w.mkSocket('reg-b3');
    w.authSessions.set('reg-b3', { userId: 999, username: 'bob', masterUserId: 'm-bob' });
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    return { w, bob };
  }
  it('b3 busts while away: Bob\'s socket gets no eliminatedToSpectator, no plain notice, and is not made a spectator of b3\'s table', async () => {
    expect(P.helpers).toContain(NOTICE);
    const { w, bob } = await bustAbsentB3();
    expect(bob.emitted.filter(([ev]: [string]) => ev === 'eliminatedToSpectator' || ev === 'playerEliminated')).toEqual([]);
    expect(w.spectators.get('TB')?.has('reg-b3') ?? false).toBe(false);
  });
  it('M3 alone (the P-e\' gate off) — still never Bob\'s socket: the ownership check keeps it out', async () => {
    expect(P.helpers).toContain(PE_PRIME);
    const { w, bob } = await bustAbsentB3(P.helpers.replace(PE_PRIME, '    const bustSidPlaysHere = !!bustSid;\n'));
    expect(bob.emitted.filter(([ev]: [string]) => ev === 'eliminatedToSpectator')).toEqual([]);
    expect(w.spectators.get('TB')?.has('reg-b3') ?? false).toBe(false);
  });
  it('CONTROL — the pre-M3 notice (tp.socketId, no ownership check) goes to Bob and makes him spectate b3\'s table', async () => {
    const { w, bob } = await bustAbsentB3(P.helpers.replace(NOTICE, 'const bustSid = bustTp ? bustTp.socketId : null;').replace(PE_PRIME, '    const bustSidPlaysHere = !!bustSid;\n'));
    expect(bob.emitted.filter(([ev]: [string]) => ev === 'eliminatedToSpectator')).toHaveLength(1);
    expect(w.spectators.get('TB')?.has('reg-b3')).toBe(true);
  });
  it('his OWN live socket at the seat is told', async () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 6, 5000, 200) } });
    const own = w.seatLive('S-b3', 'TB', 3, 203, 'm-b3');
    const TB = w.tables.get('TB')!;
    TB.seats[3].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    expect(own.emitted.filter(([ev]: [string]) => ev === 'eliminatedToSpectator')).toHaveLength(1);
  });
  it('an account switch (P4) detaches the tournament record from the socket: to his own other live socket, else none', () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 6, 5000, 200) } });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const t = w.tm.getTournament(w.tid)!;
    const b2 = t.players.find((p) => p.playerId === 'b2')!;
    b2.socketId = 'S-b2';
    w.m.releaseSocketForAccountSwitch(s, 999, 'test');                      // Bob's sign-in lands on b2's socket
    expect(b2.socketId).toBe('');
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TB', seatIndex: 2, tournament: true });   // P4: kept for b2
    // with another live socket of his own:
    const s3 = w.seatLive('S-b3', 'TB', 3, 203, 'm-b3');
    w.mkSocket('S-b3-phone');
    w.authSessions.set('S-b3-phone', { userId: 203, username: 'u203', masterUserId: 'm-b3' });
    const b3 = t.players.find((p) => p.playerId === 'b3')!;
    b3.socketId = 'S-b3';
    w.m.releaseSocketForAccountSwitch(s3, 999, 'test');
    expect(b3.socketId).toBe('S-b3-phone');
    expect(w.m.tournamentHandStartSafety.entrantSocketsDetached).toBe(2);
  });
});

describe('M4 — the waitlist link\'s state-changed cancellation never says "try again" (its ticket is burned)', () => {
  it('the waitlist answers with its own sentence: tap Play Online in the app again', () => {
    const m = /const WAITLIST_BUY_IN_CANCELLED_MESSAGE = '([^']+)';/.exec(SRC);
    expect(m).toBeTruthy();
    expect(m![1]).not.toMatch(/try again/i);
    expect(m![1]).toContain('Tap Play Online in the American Pub Poker app again');
    // pe3 minor (2026-10-10): + the machine-readable cancelCode on both frames (error + loginResult).
    expect(SRC).toContain("answer: (reason) => failWaitlist('handler_exception', WAITLIST_BUY_IN_CANCELLED_MESSAGE, { stage: 'state_changed', reason }, { cancelCode: WAITLIST_BUY_IN_CANCEL_CODE }),");
    expect(SRC).toContain("const WAITLIST_BUY_IN_CANCEL_CODE = 'buy_in_cancelled';");
    expect(SRC).not.toContain("failWaitlist('handler_exception', BUY_IN_CANCELLED_MESSAGE");
  });
});

describe('S1 — the 5s sweep bounds the bust-check bookkeeping of removed tables', () => {
  it('a removed table\'s stale capture and held-deal mark are dropped; a fresh capture and a live table\'s are kept', () => {
    const now = Date.now();
    const pending = new Map<string, Map<number, any>>([
      ['GONE', new Map([[3, { handNumber: 3, capturedAt: now - STALE_MS - 1 }], [4, { handNumber: 4, capturedAt: now }]])],
      ['GONE2', new Map([[7, { handNumber: 7, capturedAt: now - STALE_MS - 1 }]])],
      ['LIVE', new Map([[9, { handNumber: 9, capturedAt: now - STALE_MS - 1 }]])],
    ]);
    const held = new Set(['GONE', 'LIVE']);
    const { exports } = load(fnSrc('function sweepTournamentRebalances('), {
      tournamentTables: new Map(), tournamentBreaksAwaitingHandEnd: new Map(), pruneBrokenTournamentTables() {},
      tournamentBustChecksPending: pending, tournamentDealsHeldForBustCheck: held, TOURNAMENT_BUST_CHECK_STALE_MS: STALE_MS,
      tableManager: { getTable: (id: string) => (id === 'LIVE' ? {} : undefined) },
    }, '{ sweepTournamentRebalances }');
    exports.sweepTournamentRebalances();
    expect([...pending.keys()].sort()).toEqual(['GONE', 'LIVE']);
    expect([...pending.get('GONE')!.keys()]).toEqual([4]);
    expect([...pending.get('LIVE')!.keys()]).toEqual([9]);                 // a live table's stale capture is its deal guard's to run
    expect([...held]).toEqual(['LIVE']);
  });
});

// ───────────────── V1-V5 + minors (2026-10-10, review pe3 — the FIXED S2 protocol, CONTRACTS C5) ─────────────────

/** V1 controls: the two pieces V1 added, taken out again. */
const V1A_PENDING = '  // V1 (a) — pending whatever the hand left (see above).\n  let pend = tournamentBustChecksPending.get(tableId);';
const V1B_SKIP = '    if (inHandInProgress(s)) continue;\n';
const V1B_LOOP = ' || inHandInProgress(seat)) continue;';
/** Pre-V1 (a): only a hand that left a 0-chip seat registers a pending capture. */
function withPreV1aCapture(helpers: string): string {
  expect(helpers).toContain(V1A_PENDING);
  return helpers.replace(V1A_PENDING, '  if (bustedThisHand.size === 0) return check;\n  let pend = tournamentBustChecksPending.get(tableId);');
}
/** Pre-V1 (b): the bust check also takes a 0-chip seat that is all-in in a hand in progress. */
function withoutInHandGuard(helpers: string): string {
  expect(helpers).toContain(V1B_SKIP);
  expect(helpers).toContain(V1B_LOOP);
  return helpers.replace(V1B_SKIP, '').replace(V1B_LOOP, ') continue;');
}
const PRE_V1 = { helpers: withoutInHandGuard(withPreV1aCapture(P.helpers)) };

/** Everyone else calls / checks until `victim` is all-in. */
function driveToAllIn(t: PokerTable, victim: number) {
  let g = 0;
  while (t.isHandInProgress() && g++ < 30) {
    const a = t.activeSeatIndex;
    if (a < 0) break;
    if (a === victim) { t.playerAllIn(a); if (t.seats[victim].allIn) break; continue; }
    if (!t.playerCall(a)) t.playerCheck(a);
  }
}
/** Play the hand out (calls / checks); its handResult results. */
function playOut(t: PokerTable): any[] {
  let results: any[] = [];
  t.once('handResult', (d: any) => { results = d.results; });
  let g = 0;
  while (t.isHandInProgress() && g++ < 80) {
    const a = t.activeSeatIndex;
    if (a < 0) break;
    if (!t.playerCall(a)) t.playerCheck(a);
  }
  expect(t.isHandInProgress()).toBe(false);
  return results;
}
/** After a hand's OWN bust check: exactly the 0-chip seats are out, chips conserved, finished iff one is left. */
function expectSettled(w: ReturnType<typeof world>, t: PokerTable, total: number) {
  const tour = w.tm.getTournament(w.tid)!;
  const seats = t.seats.filter((s) => s.state === 'occupied');
  expect(seats.reduce((a, s) => a + s.chipCount, 0)).toBe(total);
  for (const s of seats) {
    const tp = tour.players.find((p) => p.playerId === s.playerId)!;
    expect({ p: s.playerId, out: tp.eliminated }).toEqual({ p: s.playerId, out: s.chipCount === 0 });
  }
  expect(tour.status).toBe(tour.players.filter((p) => !p.eliminated).length === 1 ? 'finished' : 'running');
}

describe('V1 — a late bust check never eliminates a player who is all-in in the NEXT, already dealt hand', () => {
  /** The reviewer's E1: heads-up TB, b0 9000 / b1 1000; hand N ends with NO bust, its check held in mergeUserStats. */
  async function headsUp(over: Partial<typeof P> = {}) {
    const hold = deferred();
    const w = world({ layout: { TB: [{ pid: 'b0', name: 'b0', stack: 9000, uid: 200 }, { pid: 'b1', name: 'b1', stack: 1000, uid: 201 }] }, over, scope: persistenceScope(hold.p) });
    const elim = eliminations(w);
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b0', 'TB', 0, 200, 'm-b0');
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    (TB as any).currentPhase = GamePhase.HandComplete;
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 300 }]);
    await flush();
    return { w, elim, TB, hold, done };
  }

  it('E1 heads-up: hand N+1 waits for hand N\'s (no-bust) check; dealt after it; b1 all-in there is never eliminated mid-hand; the hand plays out and ITS check settles it (the final finishes correctly)', async () => {
    const x = await headsUp();
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(0);                                         // V1 (a): held
    x.hold.resolve();
    await x.done;
    await flush();
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(1);
    driveToAllIn(x.TB, 1);
    expect(x.TB.seats[1]).toMatchObject({ chipCount: 0, allIn: true, eliminated: false });
    expect(x.elim).toEqual([]);
    const results = playOut(x.TB);
    await x.w.m.handleHandComplete('TB', results);
    await flush();
    expectSettled(x.w, x.TB, 10000);
    expect(x.elim).toEqual(x.TB.seats[1].chipCount === 0 ? [{ playerId: 'b1', eliminatorId: 'b0' }] : []);
  });

  it('E1 (b) alone — the deal slips in before hand N\'s check (no deal guard): the late check does NOT take the all-in b1; the hand plays out; its own check settles it', async () => {
    const x = await headsUp({ autoStart: withoutDealGuard(P.autoStart) });
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(1);
    driveToAllIn(x.TB, 1);
    x.hold.resolve();
    await x.done;                                                            // hand N's check runs NOW, mid hand N+1
    await flush();
    expect(x.TB.isHandInProgress()).toBe(true);
    expect(x.TB.seats[1]).toMatchObject({ chipCount: 0, allIn: true, eliminated: false });
    expect(x.elim).toEqual([]);
    expect(x.w.tm.getTournament(x.w.tid)!.status).toBe('running');
    const results = playOut(x.TB);
    await x.w.m.handleHandComplete('TB', results);
    await flush();
    expectSettled(x.w, x.TB, 10000);
  });

  it('CONTROL — pre-V1 (no-bust hands never pending, no in-hand guard): the E1 repro — b1 is eliminated mid-hand and the tournament is FINISHED with the hand unplayed', async () => {
    const x = await headsUp(PRE_V1);
    expect(x.w.m.tournamentBustChecksPending.has('TB')).toBe(false);
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(1);
    driveToAllIn(x.TB, 1);
    x.hold.resolve();
    await x.done;
    await flush();
    expect(x.TB.isHandInProgress()).toBe(true);
    expect(x.elim).toEqual([{ playerId: 'b1' }]);
    expect(x.w.tm.getTournament(x.w.tid)!.status).toBe('finished');
  });

  /** The reviewer's E1c: 3-handed, b1 / b2 150 each against blinds 100/200 — a forced blind puts a short stack all-in at the deal. */
  async function threeHanded(over: Partial<typeof P> = {}) {
    const hold = deferred();
    const w = world({
      layout: { TB: [{ pid: 'b0', name: 'b0', stack: 9000, uid: 200 }, { pid: 'b1', name: 'b1', stack: 150, uid: 201 }, { pid: 'b2', name: 'b2', stack: 150, uid: 202 }] },
      over, scope: persistenceScope(hold.p),
    });
    const elim = eliminations(w);
    const TB = w.tables.get('TB')!;
    w.seatLive('S-b0', 'TB', 0, 200, 'm-b0');
    (TB as any).currentPhase = GamePhase.HandComplete;
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 300 }]);   // no bust
    await flush();
    const blindAllIns = () => TB.seats.filter((s) => s.state === 'occupied' && s.allIn && s.chipCount === 0).map((s) => s.playerId);
    return { w, elim, TB, hold, done, blindAllIns };
  }

  it('E1c 3-handed: held until hand N\'s check, then dealt; the blind all-in is never eliminated before his hand ends; settled by that hand\'s own check', async () => {
    const x = await threeHanded();
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(0);
    x.hold.resolve();
    await x.done;
    await flush();
    x.w.m.autoStartNextHand('TB');
    expect(x.TB.handNumber).toBe(1);
    expect(x.blindAllIns().length).toBeGreaterThan(0);
    expect(x.elim).toEqual([]);
    const results = playOut(x.TB);
    await x.w.m.handleHandComplete('TB', results);
    await flush();
    expectSettled(x.w, x.TB, 9300);
  });

  it('E1c (b) alone — dealt during hand N\'s pending check: its late run leaves the blind all-in alone', async () => {
    const x = await threeHanded({ autoStart: withoutDealGuard(P.autoStart) });
    x.w.m.autoStartNextHand('TB');
    const allIn = x.blindAllIns();
    expect(allIn.length).toBeGreaterThan(0);
    x.hold.resolve();
    await x.done;
    await flush();
    expect(x.TB.isHandInProgress()).toBe(true);
    expect(x.elim).toEqual([]);
    const results = playOut(x.TB);
    await x.w.m.handleHandComplete('TB', results);
    await flush();
    expectSettled(x.w, x.TB, 9300);
  });

  it('CONTROL — E1c pre-V1: the blind all-in is eliminated at the deal by the previous hand\'s late check', async () => {
    const x = await threeHanded(PRE_V1);
    x.w.m.autoStartNextHand('TB');
    const allIn = x.blindAllIns();
    expect(allIn.length).toBeGreaterThan(0);
    x.hold.resolve();
    await x.done;
    await flush();
    expect(x.TB.isHandInProgress()).toBe(true);
    expect(x.elim.map((e) => e.playerId).sort()).toEqual([...allIn].sort());
  });

  it('wiring: every completed tournament hand is pending; the in-hand guard sits in both bust-check loops', () => {
    const cap = P.helpers.slice(P.helpers.indexOf('function captureTournamentBustCheck('), P.helpers.indexOf('function runTournamentBustCheck('));
    expect(cap).toContain(V1A_PENDING);
    expect(cap).not.toContain('if (bustedThisHand.size > 0)');
    expect(P.helpers).toContain('const inHandInProgress = (s: Seat): boolean => table.isHandInProgress() && (s.totalInvestedThisHand || 0) > 0;');
  });
});

describe('V3 / P-a — a voluntary leave ends the socket\'s session BEFORE any fold / broadcast it triggers', () => {
  /** broadcastGameState recorded: who it would reach (sessions, spectators, the room). */
  function recWorld(over: Partial<typeof P> = {}) {
    const sent: Array<{ tableId: string; to: string[] }> = [];
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over,
      scope: {
        broadcastGameState: (tid: string) => {
          const to: string[] = [];
          for (const [sid, s] of ref.w!.playerSessions) if (s.tableId === tid) to.push(`session:${sid}`);
          for (const sid of ref.w!.spectators.get(tid) || []) to.push(`spectator:${sid}`);
          for (const [sid, sock] of ref.w!.live) if (sock.rooms?.has(`table:${tid}`)) to.push(`room:${sid}`);
          sent.push({ tableId: tid, to });
        },
      },
    });
    ref.w = w;
    const TB = w.tables.get('TB')!;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    expect(TB.startNewHand()).toBe(true);
    for (let g = 0; g < 10 && TB.activeSeatIndex !== 2; g++) { const a = TB.activeSeatIndex; if (!TB.playerCall(a)) TB.playerCheck(a); }
    expect(TB.activeSeatIndex).toBe(2);
    return { w, sent, TB, s };
  }
  const EARLY = '  socket.leave(`table:${session.tableId}`);\n  if (playerSessions.get(socket.id) === session) playerSessions.delete(socket.id);\n';

  it('leave on his own turn: he is acted for (Z6: his free check — the big blind\'s option — is checked) and the table is broadcast — none of it reaches the leaving socket (no session, not in the room); only tournamentSeatKept is sent to it', () => {
    const { w, sent, TB, s } = recWorld();
    expect(TB.currentBetToMatch - TB.seats[2].currentBet).toBe(0);
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', folded: false, chipCount: expect.any(Number) });
    expect(TB.activeSeatIndex === 2 && TB.currentPhase === GamePhase.PreFlop).toBe(false);   // acted for
    const tb = sent.filter((x) => x.tableId === 'TB');
    expect(tb.length).toBeGreaterThan(0);                                   // the action was broadcast…
    expect(tb.flatMap((x) => x.to).filter((r) => r.endsWith(':S-b2'))).toEqual([]);   // …never to him
    expect(s.emitted.map(([ev]: [string]) => ev)).toEqual(['tournamentSeatKept']);
    expect(w.reservedSeats.get(202)).toMatchObject({ voluntary: true, handsRemaining: 0 });
  });

  it('CONTROL — the pre-P-a order (session ended only after the keep\'s fold + broadcast): the fold\'s broadcast reaches the leaving socket (the late delta poker-3d merged into a stale seat)', () => {
    expect(P.seatKeep).toContain(EARLY);
    const { w, sent, s } = recWorld({ seatKeep: P.seatKeep.replace(EARLY, '') });
    w.m.handlePlayerLeave(s);
    const tb = sent.filter((x) => x.tableId === 'TB');
    expect(tb.flatMap((x) => x.to).filter((r) => r.endsWith(':S-b2')).length).toBeGreaterThan(0);
  });
});

/** The REAL broadcastGameState, recording what each socket is sent. */
function realBroadcast(w: ReturnType<typeof world>) {
  const got: Array<{ sid: string; tableId: string; yourSeat: number; isSpectator?: boolean }> = [];
  const { exports } = load(fnSrc('function broadcastGameState('), {
    tableManager: { getTable: (id: string) => w.tables.get(id) },
    playerSessions: w.playerSessions, multiTableSessions: w.multiTableSessions, spectators: w.spectators, reservedSeats: w.reservedSeats,
    io: { to: () => ({ emit() {} }), sockets: { sockets: w.live } },
    getGameStateForPlayer: (t: PokerTable, seat: number) => ({ tableId: t.config.tableId, yourSeat: seat }),
    emitGameState: (sock: any, state: any) => got.push({ sid: sock.id, tableId: state.tableId, yourSeat: state.yourSeat, ...(state.isSpectator ? { isSpectator: true } : {}) }),
    DrawPhases: [], isHandStoreReady: () => false, console: { log() {}, warn() {}, error() {} },
  }, '{ broadcastGameState }');
  return { bc: exports.broadcastGameState as (id: string) => void, got };
}

describe('V2 / P-e — a kept-absent seat that busts while its player sits at CASH on the same socket never makes that socket a spectator', () => {
  async function bustWhileAtCash(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over, scope: persistenceScope(null) });
    const TB = w.tables.get('TB')!;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.socketId = 'S-b2';   // registered from this socket
    w.m.handlePlayerLeave(s);                                                // Back to Lobby: kept absent (P-a)
    // …then a cash seat on the SAME socket (what joinTable does after the leave).
    const cash = new PokerTable({ tableId: 'CASH-1', tableName: 'Beginner', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any);
    w.tables.set('CASH-1', cash);
    expect(cash.sitDown(4, 'b2', 2000, 'user_202', false)).toBe(true);
    w.playerSessions.set('S-b2', { socketId: 'S-b2', tableId: 'CASH-1', seatIndex: 4, playerName: 'b2', playerId: 'user_202', sittingOut: false });
    s.join('table:CASH-1');
    s.emitted.length = 0;
    // His absent stack is blinded / folded away and busts.
    TB.seats[0].chipCount += TB.seats[2].chipCount;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    return { w, s, TB };
  }

  it('b2 is eliminated; his socket (seated at CASH-1) is NOT made a spectator and gets the plain notice (playerEliminated + tournamentId); TB\'s broadcasts never reach it, CASH-1\'s do', async () => {
    const { w, s } = await bustWhileAtCash();
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(true);
    expect(w.spectators.get('TB')?.has('S-b2') ?? false).toBe(false);
    expect(s.rooms.has('table:TB')).toBe(false);
    const evs = s.emitted.map(([ev]: [string]) => ev);
    expect(evs).not.toContain('eliminatedToSpectator');
    expect(s.emitted.find(([ev]: [string]) => ev === 'playerEliminated')![1]).toEqual({ tournamentId: w.tid, playerId: 'b2', playerName: 'b2', position: expect.any(Number) });
    expect(w.m.tournamentHandStartSafety.eliminationsToSocketSeatedElsewhere).toBe(1);
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('CASH-1');
    expect(got.filter((g) => g.sid === 'S-b2')).toEqual([{ sid: 'S-b2', tableId: 'CASH-1', yourSeat: 4 }]);
  });

  /** Round 5 — the 'plays the seat AT this table' gate of runTournamentBustCheck (P-e'). */
  const PE_PRIME_GATE = '    const bustSidPlaysHere = !!bustSid && playerSessions.get(bustSid)?.tableId === tableId;\n';
  /** Round 5 — the spectator switch's combined gate (P-e + P-e'). */
  const TO_SPECTATOR = '    const toSpectator = !!bustSid && !!bustSock && bustSidPlaysHere && !seatedElsewhere;\n';

  it('CONTROL — without the P-e / P-e\' gates (the E2 repro): his socket joins TB\'s spectators and TB\'s spectator state is pushed on the same channel as his cash seat', async () => {
    const CHECK = 'const seatedElsewhere = !!bustSid && !!bustSock && socketHoldsPlayerSessionElsewhere(bustSid, tableId);';
    expect(P.helpers).toContain(CHECK);
    expect(P.helpers).toContain(TO_SPECTATOR);
    const { w, s } = await bustWhileAtCash({
      helpers: P.helpers.replace(CHECK, 'const seatedElsewhere = false;').replace(TO_SPECTATOR, '    const toSpectator = !!bustSid && !!bustSock;\n'),
    });
    expect(w.spectators.get('TB')?.has('S-b2')).toBe(true);
    expect(s.emitted.map(([ev]: [string]) => ev)).toContain('eliminatedToSpectator');
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('CASH-1');
    expect(got.filter((g) => g.sid === 'S-b2').map((g) => g.tableId)).toEqual(['TB', 'CASH-1']);   // interleaved
  });

  // ── P-e' (round 5, 2026-10-10) — an AWAY seat's bust never makes a socket a
  // spectator / joins it to the table's room unless it plays the seat there.
  /** b2 left TB (Back to Lobby: kept absent, voluntary) and is in the lobby on S-b2; `prep` runs before his absent stack busts. */
  async function bustInLobby(over: Partial<typeof P> = {}, prep?: (w: ReturnType<typeof world>, s: any) => void, scope?: (ref: { w?: ReturnType<typeof world> }) => Record<string, unknown>) {
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over, scope: scope ? scope(ref) : persistenceScope(null) });
    ref.w = w;
    const TB = w.tables.get('TB')!;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.socketId = 'S-b2';
    w.m.handlePlayerLeave(s);
    if (prep) prep(w, s);
    s.emitted.length = 0;
    TB.seats[0].chipCount += TB.seats[2].chipCount;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(true);
    return { w, s, TB };
  }
  const plainNotice = (w: ReturnType<typeof world>) => ['playerEliminated', { tournamentId: w.tid, playerId: 'b2', playerName: 'b2', position: expect.any(Number) }];

  it('P-e\': a busted AWAY entrant in the lobby is NOT made a spectator and NOT joined to TB\'s room — the plain notice only (playerEliminated + tournamentId)', async () => {
    const { w, s } = await bustInLobby();
    expect(w.spectators.get('TB')?.has('S-b2') ?? false).toBe(false);
    expect(s.rooms.has('table:TB')).toBe(false);
    expect(s.emitted).toEqual([plainNotice(w)]);
    expect(w.m.tournamentHandStartSafety.eliminationsToAwaySocket).toBe(1);
  });

  it('CONTROL — round 4 (P-e only: any socket not seated elsewhere): the lobby socket became TB\'s spectator, re-joined its room and was sent eliminatedToSpectator (the pe4 W2 start)', async () => {
    expect(P.helpers).toContain(PE_PRIME_GATE);
    const { w, s } = await bustInLobby({ helpers: P.helpers.replace(PE_PRIME_GATE, '    const bustSidPlaysHere = !!bustSid;\n') });
    expect(w.spectators.get('TB')?.has('S-b2')).toBe(true);
    expect(s.rooms.has('table:TB')).toBe(true);
    expect(s.emitted.map(([ev]: [string]) => ev)).toEqual(['eliminatedToSpectator']);
  });

  it('P-e\': a lobby socket WATCHING another table when his absent seat busts keeps watching THAT table only (never switched to TB); plain notice', async () => {
    const { w, s } = await bustInLobby({}, (w2, s2) => { w2.spectators.set('TA', new Set(['S-b2'])); s2.join('table:TA'); });
    expect(w.spectators.get('TA')?.has('S-b2')).toBe(true);
    expect(w.spectators.get('TB')?.has('S-b2') ?? false).toBe(false);
    expect([...s.rooms]).toEqual(['table:TA']);
    expect(s.emitted).toEqual([plainNotice(w)]);
  });

  it('CONTROL — round 4: his TA view was ended and he was switched to TB\'s spectator view', async () => {
    const { w, s } = await bustInLobby({ helpers: P.helpers.replace(PE_PRIME_GATE, '    const bustSidPlaysHere = !!bustSid;\n') }, (w2, s2) => { w2.spectators.set('TA', new Set(['S-b2'])); s2.join('table:TA'); });
    expect(w.spectators.get('TB')?.has('S-b2')).toBe(true);
    expect(w.spectators.get('TA')?.has('S-b2') ?? false).toBe(false);
    expect([...s.rooms]).toEqual(['table:TB']);
  });

  it('P-e\': an away socket WATCHING his own tournament table (in TB\'s room) is told the plain notice too — the room\'s broadcast carries no tournamentId', async () => {
    const { w, s } = await bustInLobby({}, (w2, s2) => { w2.spectators.set('TB', new Set(['S-b2'])); s2.join('table:TB'); });
    expect(s.emitted).toEqual([plainNotice(w)]);
    expect(s.emitted.map(([ev]: [string]) => ev)).not.toContain('eliminatedToSpectator');
  });

  /** Round 6 — an io whose room broadcasts record their .except() list; "delivered" = in the room and not excepted. */
  function exceptIo(ref: { w?: ReturnType<typeof world> }) {
    const roomEmits: Array<{ room: string; ev: string; except: string[]; d: any }> = [];
    const io: any = {
      to: (room: string) => {
        const op: any = { ex: [] as string[] };
        op.except = (ids: string | string[]) => { op.ex = [...op.ex, ...(Array.isArray(ids) ? ids : [ids])]; return op; };
        op.emit = (ev: string, d: any) => roomEmits.push({ room, ev, except: op.ex, d });
        return op;
      },
      emit() {},
      sockets: { get sockets() { return ref.w!.live; } },
    };
    return { io, roomEmits };
  }
  const watchTB = (w2: ReturnType<typeof world>, s2: any) => { w2.spectators.set('TB', new Set(['S-b2'])); s2.join('table:TB'); };
  /** Every playerEliminated for b2 that reached S-b2: the direct ones, plus the room copies of rooms he is in that did not except him. */
  const noticesFor = (s: any, roomEmits: Array<{ room: string; ev: string; except: string[]; d: any }>) => [
    ...s.emitted.filter(([ev, d]: [string, any]) => ev === 'playerEliminated' && d.playerId === 'b2').map(() => 'direct'),
    // F19 review fix-up — the room copy's playerId is an opaque token at a non-qualifier event: matched by name.
    ...roomEmits.filter((e) => e.ev === 'playerEliminated' && e.d.playerName === 'b2' && !String(e.d.playerId).startsWith('b') && s.rooms.has(e.room) && !e.except.includes('S-b2')).map(() => 'room'),
  ];

  it('round 6 — ONE notice: watching his own table, the away entrant gets the direct notice (with tournamentId) and the room\'s copy skips him (.except) — one toast, not two', async () => {
    let roomEmits: Array<{ room: string; ev: string; except: string[]; d: any }> = [];
    const { s } = await bustInLobby({}, watchTB, (ref) => { const x = exceptIo(ref); roomEmits = x.roomEmits; return { ...persistenceScope(null), io: x.io }; });
    expect(noticesFor(s, roomEmits)).toEqual(['direct']);
    const room = roomEmits.filter((e) => e.ev === 'playerEliminated' && e.d.playerName === 'b2');   // F19 review fix-up: by name (opaque id)
    for (const e of room) expect(e.d.playerId).toMatch(/^e-[0-9a-f]{16}$/);
    expect(room.length).toBeGreaterThan(0);
    for (const e of room) expect(e.except).toEqual(['S-b2']);
  });

  it('CONTROL — round 5 (no except): the room\'s generic copy reaches him as well as the direct one (two toasts)', async () => {
    const SET = '      eliminationDirectNotice = noticeSids.length > 0 ? { playerId: seat.playerId, sids: noticeSids } : null;\n';
    expect(P.helpers).toContain(SET);
    let roomEmits: Array<{ room: string; ev: string; except: string[]; d: any }> = [];
    const { s } = await bustInLobby({ helpers: P.helpers.replace(SET, '      eliminationDirectNotice = null;\n') }, watchTB, (ref) => { const x = exceptIo(ref); roomEmits = x.roomEmits; return { ...persistenceScope(null), io: x.io }; });
    expect(noticesFor(s, roomEmits).sort()).toEqual(['direct', 'room']);
  });

  it('the socket that PLAYED the seat still gets the room\'s copy (never excepted) plus eliminatedToSpectator — unchanged', async () => {
    const ref: { w?: ReturnType<typeof world> } = {};
    const x = exceptIo(ref);
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: { ...persistenceScope(null), io: x.io } });
    ref.w = w;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const TB = w.tables.get('TB')!;
    TB.seats[0].chipCount += TB.seats[2].chipCount;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    expect(noticesFor(s, x.roomEmits)).toEqual(['room']);
    expect(s.emitted.map(([ev]: [string]) => ev)).toContain('eliminatedToSpectator');
  });

  it('CONTROL — the round-4 notice skipped a socket in the table\'s room: his away seat could never end', async () => {
    const PUSH = '    if (io.sockets.sockets.get(sid)?.connected) out.push(sid);\n';
    expect(P.seatKeep).toContain(PUSH);
    const { s } = await bustInLobby({ seatKeep: P.seatKeep.replace(PUSH, "    if (io.sockets.sockets.get(sid)?.connected && !io.sockets.sockets.get(sid).rooms?.has('table:TB')) out.push(sid);\n") },
      (w2, s2) => { w2.spectators.set('TB', new Set(['S-b2'])); s2.join('table:TB'); });
    expect(s.emitted).toEqual([]);
  });

  it('the socket that PLAYED the seat still gets eliminatedToSpectator when this very elimination breaks another table INTO his (his busted seat vacated for a mover — read before the elimination)', async () => {
    // TA 6 / TB 4: a5 busts on TA (his live socket S-a5 plays it) → 9 alive → TB is broken into TA, a5's busted seat taken.
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) }, scope: persistenceScope(null) });
    const a5 = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    const TA = w.tables.get('TA')!;
    TA.seats[0].chipCount += TA.seats[5].chipCount;
    TA.seats[5].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);                // TB broken into TA
    expect(w.playerSessions.has('S-a5')).toBe(false);                           // his busted seat was vacated
    expect(a5.emitted.map(([ev]: [string]) => ev)).toContain('eliminatedToSpectator');
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
  });

  it('CONTROL — "plays here" read AFTER the elimination: the vacated seat holder is never told eliminatedToSpectator', async () => {
    const BEFORE = '    const bustSidPlaysHere = !!bustSid && playerSessions.get(bustSid)?.tableId === tableId;\n';
    // 2026-10-24 — the notices moved verbatim into tellTournamentBustNow; "after the
    // elimination" is now just before the bust check hands it what it decided.
    const AFTER_IF = '        const bustCtx = { sid: bustSid, toSpectator, seatedElsewhere, playsHere: bustSidPlaysHere };\n';
    const AFTER_RECOMPUTE = '        toSpectator = !!bustSid && !!bustSock && playerSessions.get(bustSid)?.tableId === tableId && !seatedElsewhere;\n';
    expect(P.helpers).toContain(BEFORE);
    expect(P.helpers).toContain(TO_SPECTATOR);
    expect(P.helpers).toContain(AFTER_IF);
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) }, scope: persistenceScope(null),
      over: { helpers: P.helpers.replace(TO_SPECTATOR, '    let toSpectator = false;\n').replace(AFTER_IF, AFTER_RECOMPUTE + AFTER_IF) },
    });
    const a5 = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    const TA = w.tables.get('TA')!;
    TA.seats[0].chipCount += TA.seats[5].chipCount;
    TA.seats[5].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
    expect(a5.emitted.map(([ev]: [string]) => ev)).not.toContain('eliminatedToSpectator');
  });

  /** Round 5 — the REAL quickHeadsUp / joinByInviteCode handlers need a table factory and a buy-in. */
  function seatPathScope(ref: { w?: ReturnType<typeof world> }): Record<string, unknown> {
    return {
      ...persistenceScope(null),
      tableManager: {
        getTable: (id: string) => ref.w!.tables.get(id),
        removeTable: (id: string) => ref.w!.tables.delete(id),
        createHeadsUpTable: () => {
          ref.w!.tables.set('HU-1', new PokerTable({ tableId: 'HU-1', tableName: 'HU-1', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any));
          return 'HU-1';
        },
        getTableByInviteCode: (code: string) => (ref.w!.tables.get('PRIV-1') && code === 'priv-1' ? { tableId: 'PRIV-1', table: ref.w!.tables.get('PRIV-1') } : null),
      },
      // R2 (C12): an invite code opens a PRIVATE table only (privateTableByInviteCode).
      privateTableByInviteCode: (code: string) => (ref.w!.tables.get('PRIV-1') && code === 'PRIV-1' ? { tableId: 'PRIV-1', table: ref.w!.tables.get('PRIV-1') } : null),
      ensureChipsForBuyIn: async () => 1_000_000, deductChips: async () => true,
      generateRandomProfile: () => ({ botName: 'HU-Bot' }),
    };
  }
  const HU_DETACH = "    detachSocketFromOtherTables(socket, tableId, 'seat', 'quickHeadsUp');   // P-g (round 5) — one table view per socket\n";

  it('W2 end to end: busted while away in the lobby, then a REAL quickHeadsUp on the same socket — only HU-1\'s state reaches it, never TB\'s; not in TB\'s room', async () => {
    const { w, s } = await bustInLobby({}, undefined, seatPathScope);
    const sock = w.wireSocket('S-b2');
    await sock.handlers.quickHeadsUp({ playerName: 'b2' });
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'HU-1', seatIndex: 0 });
    expect(s.rooms.has('table:TB')).toBe(false);
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('HU-1');
    expect(got.filter((g) => g.sid === 'S-b2').map((g) => g.tableId)).toEqual(['HU-1']);
  });

  it('CONTROL — round 4 (P-e\' off) with the pre-P-g quickHeadsUp (no detach): TB\'s spectator state and HU-1\'s seat interleave on his one delta channel (the pe4 W2 repro)', async () => {
    expect(P.quickHeadsUp).toContain(HU_DETACH);
    const { w, s } = await bustInLobby({ helpers: P.helpers.replace(PE_PRIME_GATE, '    const bustSidPlaysHere = !!bustSid;\n'), quickHeadsUp: P.quickHeadsUp.replace(HU_DETACH, '') }, undefined, seatPathScope);
    const sock = w.wireSocket('S-b2');
    await sock.handlers.quickHeadsUp({ playerName: 'b2' });
    expect(s.rooms.has('table:TB')).toBe(true);
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('HU-1');
    expect(got.filter((g) => g.sid === 'S-b2').map((g) => g.tableId)).toEqual(['TB', 'HU-1']);
  });

  it('P-g: a socket WATCHING TA (the real spectate handler) that starts a quick game stops watching TA and leaves its room; only HU-1 reaches it', async () => {
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: seatPathScope(ref) });
    ref.w = w;
    w.mkSocket('S-x');
    w.authSessions.set('S-x', { userId: 901, username: 'x', masterUserId: 'm-x' });
    const sock = w.wireSocket('S-x');
    await sock.handlers.spectate({ tableId: 'TA' });
    expect(w.spectators.get('TA')?.has('S-x')).toBe(true);
    expect(sock.rooms.has('table:TA')).toBe(true);
    await sock.handlers.quickHeadsUp({ playerName: 'x' });
    expect(w.spectators.get('TA')?.has('S-x') ?? false).toBe(false);
    expect([...sock.rooms]).toEqual(['table:HU-1']);
    const { bc, got } = realBroadcast(w);
    bc('TA');
    bc('HU-1');
    expect(got.filter((g) => g.sid === 'S-x').map((g) => g.tableId)).toEqual(['HU-1']);
    expect(w.m.tableViewDetaches.calls).toBeGreaterThan(0);
  });

  it('CONTROL — the pre-P-g quickHeadsUp: still TA\'s spectator; TA\'s state and HU-1\'s interleave', async () => {
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: seatPathScope(ref), over: { quickHeadsUp: P.quickHeadsUp.replace(HU_DETACH, '') } });
    ref.w = w;
    w.mkSocket('S-x');
    w.authSessions.set('S-x', { userId: 901, username: 'x', masterUserId: 'm-x' });
    const sock = w.wireSocket('S-x');
    await sock.handlers.spectate({ tableId: 'TA' });
    await sock.handlers.quickHeadsUp({ playerName: 'x' });
    expect(w.spectators.get('TA')?.has('S-x')).toBe(true);
    const { bc, got } = realBroadcast(w);
    bc('TA');
    bc('HU-1');
    expect(got.filter((g) => g.sid === 'S-x').map((g) => g.tableId)).toEqual(['TA', 'HU-1']);
  });

  it('P-g / P-a: joinByInviteCode from a LIVE tournament seat goes through handlePlayerLeave — the seat is kept (voluntary, reserved, told tournamentSeatKept), the socket leaves TB\'s room and sits at the private table', async () => {
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: seatPathScope(ref) });
    ref.w = w;
    w.tables.set('PRIV-1', new PokerTable({ tableId: 'PRIV-1', tableName: 'Home', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any));
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const sock = w.wireSocket('S-b2');
    await sock.handlers.joinByInviteCode({ inviteCode: 'PRIV-1', playerName: 'b2', buyIn: 1000 });
    expect(w.tables.get('TB')!.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TB', seatIndex: 2, voluntary: true });
    expect(s.emitted.find(([ev]: [string]) => ev === 'tournamentSeatKept')?.[1]).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'PRIV-1' });
    expect(s.rooms.has('table:TB')).toBe(false);
    expect(s.rooms.has('table:PRIV-1')).toBe(true);
    expect(w.credits).toEqual([]);
  });

  it('CONTROL — the pre-fix invite join (no leave): the session is overwritten — the seat absent with NO reservation, no voluntary mark, nothing told; the socket still in TB\'s room', async () => {
    const LEAVE = "    if (playerSessions.get(socket.id)) handlePlayerLeave(socket);\n    detachSocketFromOtherTables(socket, tableId, 'seat', 'joinByInviteCode');\n";
    const COMMIT = "    detachSocketFromOtherTables(socket, tableId, 'seat', 'joinByInviteCode');   // P-g — at the commit too\n";
    expect(P.joinByInviteCode).toContain(LEAVE);
    expect(P.joinByInviteCode).toContain(COMMIT);
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: seatPathScope(ref), over: { joinByInviteCode: P.joinByInviteCode.replace(LEAVE, '').replace(COMMIT, '') } });
    ref.w = w;
    w.tables.set('PRIV-1', new PokerTable({ tableId: 'PRIV-1', tableName: 'Home', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any));
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const sock = w.wireSocket('S-b2');
    await sock.handlers.joinByInviteCode({ inviteCode: 'PRIV-1', playerName: 'b2', buyIn: 1000 });
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.m.voluntarilyAbsentTournamentEntrants.size).toBe(0);
    expect(s.emitted.map(([ev]: [string]) => ev)).not.toContain('tournamentSeatKept');
    expect(s.rooms.has('table:TB')).toBe(true);
  });
});

describe('V4 — a rebalance that moves an ABSENT seat tells his sockets; Return follows the seat', () => {
  /** TA 5 / TB 4 → Rule 1 breaks TB. b2 left TB (kept absent) and sits in the lobby on S-b2. */
  function movedWorld(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) }, over });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s);
    s.emitted.length = 0;
    w.m.handleTableRebalance(w.tid);
    const t = w.tm.getTournament(w.tid)!;
    expect(t.tableIds).toEqual(['TA']);
    const seat = w.tables.get('TA')!.seats.findIndex((x) => x.state === 'occupied' && x.playerId === 'b2' && !x.eliminated);
    expect(seat).toBeGreaterThan(-1);
    return { w, s, seat };
  }

  it('his lobby socket gets an updated tournamentSeatKept (TA, the new seat); his reservation (still voluntary) moved; Return puts him there — reconnectedToTable {TA, seat, tournamentId}', async () => {
    const { w, s, seat } = movedWorld();
    expect(s.emitted).toEqual([['tournamentSeatKept', { tournamentId: w.tid, tableId: 'TA', seatIndex: seat, tournamentName: 'Rebalance Cup', chips: 5000 }]]);
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TA', seatIndex: seat, voluntary: true });
    expect(w.m.tournamentHandStartSafety.absentSeatsMovedNotified).toBe(1);
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: true, tournamentId: w.tid, tableId: 'TA', seatIndex: seat }]);
    expect(sock.emitted).toContainEqual(['reconnectedToTable', { tableId: 'TA', seatIndex: seat, tournamentId: w.tid, sittingOut: false }]);   // F87 (2026-10-21): + sittingOut
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'TA', seatIndex: seat });
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.m.voluntarilyAbsentTournamentEntrants.size).toBe(0);
    expect(w.credits).toEqual([]);
  });

  it('CONTROL — without the V4 notice the away socket is never told where the seat went', () => {
    const NOTE = '  if (tp && !firstLive && tournamentId) noteAbsentTournamentSeatMoved(tournamentId, tp, toTableId, toSeat);\n';
    expect(P.helpers).toContain(NOTE);
    const { s } = movedWorld({ helpers: P.helpers.replace(NOTE, '') });
    expect(s.emitted).toEqual([]);
  });
});

describe('P-c — returnToTournamentSeat answers authoritatively; a repeated tap for the seat he holds again is success', () => {
  it('Return, then Return again: both success (the second answered from the seat he holds — reconnectedToTable + a full gameState again), never already_seated', async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s);
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks).toEqual([
      { success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 },
      { success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 },
    ]);
    expect(sock.emitted.filter(([ev]: [string]) => ev === 'reconnectedToTable')).toHaveLength(2);
    expect(sock.emitted.filter(([ev]: [string]) => ev === 'returnToTournamentResult')).toHaveLength(2);
    expect(w.m.tournamentSeatKeep).toMatchObject({ returned: 1, returnAlreadyThere: 1 });
  });

  it('a session left on his DEAD (busted) seat of another tournament table is cleared, his spectating ends, and the return goes on', async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s);
    // a stale session of this socket on a busted seat (eliminated, 0 chips), and spectating TA
    bust(w, 'TA', [5]);
    w.playerSessions.set('S-b2', { socketId: 'S-b2', tableId: 'TA', seatIndex: 5, playerName: 'a5', playerId: 'a5', sittingOut: false });
    w.spectators.set('TA', new Set(['S-b2']));
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 }]);
    expect(w.spectators.get('TA')?.has('S-b2') ?? false).toBe(false);
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
  });
});

describe('P-b — what a sign-in tells about kept seats (tellKeptTournamentSeats)', () => {
  it('a VOLUNTARY seat is told to every sign-in; a disconnect (non-voluntary) absent seat only to authWithTicket (\'all\'); nothing to another account', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s2 = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s2);                                               // b2: voluntary
    w.seatLive('S-b3', 'TB', 3, 203, 'm-b3');
    w.playerSessions.delete('S-b3');                                         // b3: absent, NOT voluntary (a dropped socket)
    const fresh2 = w.mkSocket('F-b2');
    w.authSessions.set('F-b2', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    const fresh3 = w.mkSocket('F-b3');
    w.authSessions.set('F-b3', { userId: 203, username: 'u203', masterUserId: 'm-b3' });
    expect(w.m.tellKeptTournamentSeats(fresh2, w.authSessions.get('F-b2'), 'voluntary', 'test')).toBe(1);
    expect(fresh2.emitted).toEqual([['tournamentSeatKept', { tournamentId: w.tid, tableId: 'TB', seatIndex: 2, tournamentName: 'Rebalance Cup', chips: 5000 }]]);
    expect(w.m.tellKeptTournamentSeats(fresh3, w.authSessions.get('F-b3'), 'voluntary', 'test')).toBe(0);
    expect(w.m.tellKeptTournamentSeats(fresh3, w.authSessions.get('F-b3'), 'all', 'authWithTicket')).toBe(1);
    expect(fresh3.emitted).toEqual([['tournamentSeatKept', { tournamentId: w.tid, tableId: 'TB', seatIndex: 3, tournamentName: 'Rebalance Cup', chips: 5000 }]]);
    const other = w.mkSocket('F-x');
    w.authSessions.set('F-x', { userId: 999, username: 'x', masterUserId: 'm-x' });
    expect(w.m.tellKeptTournamentSeats(other, w.authSessions.get('F-x'), 'all', 'test')).toBe(0);
    expect(w.m.tournamentSeatKeep.signInNotices).toBe(2);
  });

  it('wiring: every sign-in tells AFTER its loginResult — oauthLogin, tokenLogin ×2, resumeSession, the waitlist bootstrap (voluntary), authWithTicket (all)', () => {
    const after = (body: string, result: string, tell: string) => {
      const r = body.indexOf(result);
      const t = body.indexOf(tell);
      expect({ tell, r: r > -1, t: t > -1 }).toEqual({ tell, r: true, t: true });
      expect({ tell, order: t > r }).toEqual({ tell, order: true });
    };
    const oauth = slice("socket.on('oauthLogin', trackLogin(socket, 'oauthLogin', async", '\n  }));\n');
    after(oauth, "socket.emit('loginResult', {\n        success: true,", "if (!data?.skipSeatRecovery) tellKeptTournamentSeats(socket, oauthSession, 'voluntary', 'oauthLogin');");
    const tl = slice("socket.on('tokenLogin', trackLogin(socket, 'tokenLogin', async", '\n  }));\n');
    after(tl, 'success: true, token: data.token, userData: { ...progress.userData, ...signInNameFields(', "tellKeptTournamentSeats(socket, tlSession, 'voluntary', 'tokenLogin');");
    after(tl, "socket.emit('loginResult', { ...result,", "tellKeptTournamentSeats(socket, legacyAuthNow, 'voluntary', 'tokenLogin_legacy');");
    const rs = slice('  let resumeWindowStart = 0;', '\n    })\n  );\n');
    after(rs, "socket.emit('loginResult', {\n          success: true,", "if (!data?.skipSeatRecovery) tellKeptTournamentSeats(socket, rsSession, 'voluntary', 'resumeSession');");
    const tk = slice("    'authWithTicket',", '\n    })\n  );\n');
    after(tk, "socket.emit('loginResult', {\n          success: true, token: data.token, userData,", "tellKeptTournamentSeats(socket, tkSession, 'all', 'authWithTicket');");
    const wl = handlerSrc('joinWithWaitlistContext', '\n    }\n  );');
    after(wl, "socket.emit('gameState', getGameStateForPlayer(table, targetSeat));", "if (wlAuthNow) tellKeptTournamentSeats(socket, wlAuthNow, 'voluntary', 'joinWithWaitlistContext');");
    // Every reservation-path reconnectedToTable carries the tournament (P-b).
    // 2026-10-21 (gameplay S6) — the sign-ins restore through the ONE shared restore: its emit carries it.
    const shared = fnSrc('function restoreSeatReservation(');
    expect(shared.split("socket.emit('reconnectedToTable'").length - 1).toBe(1);
    expect(shared).toContain('...reconnectTournamentFields(reserved), sittingOut: keepSitOut,');
    for (const [name, body] of [['oauthLogin', oauth], ['tokenLogin', tl], ['resumeSession', rs]] as const) {
      const n = body.split("socket.emit('reconnectedToTable'").length - 1;
      expect({ name, withTournament: body.split('...reconnectTournamentFields(reserved)').length - 1 }).toEqual({ name, withTournament: n });
    }
  });
});

describe('P-f — an admin kick / IP-ban from a LIVE tournament seat disqualifies the entrant; the seat is never kept', () => {
  function kickWorld() {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    return { w, s, TB: w.tables.get('TB')! };
  }

  it('between hands: b2 disqualified (no prize, no eliminator), his seat stood up, its 5000 NEVER credited (audited), no reservation, no tournamentSeatKept; audited TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN', () => {
    const { w, s, TB } = kickWorld();
    const elim = eliminations(w);
    const before = w.chipsInPlay();
    w.m.leaveTournamentSeatOnAdminRemoval(s, 'admin_kick', 'the.admin');
    const b2 = w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!;
    expect(b2).toMatchObject({ eliminated: true, disqualified: true });
    expect(elim).toEqual([{ playerId: 'b2' }]);
    expect(TB.seats[2].state).toBe('empty');
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.playerSessions.has('S-b2')).toBe(false);
    expect(s.emitted.map(([ev]: [string]) => ev)).not.toContain('tournamentSeatKept');
    expect(w.credits).toEqual([]);
    expect(w.chipsInPlay()).toBe(before - 5000);                            // out of play, never minted into a wallet
    expect(w.audits).toContainEqual(expect.objectContaining({
      actor: 'the.admin', action: 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN',
      d: expect.objectContaining({ via: 'admin_kick', playerId: 'b2', targetUserId: 202, disqualified: true, credited: 0 }),
    }));
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ amount: 5000 }) }));
    expect(w.m.tournamentHandStartSafety.adminRemovalsDisqualified).toBe(1);
    expect(w.m.voluntarilyAbsentTournamentEntrants.size).toBe(0);
  });

  it('CONTROL — the pre-P-f kick (a plain leave): his seat is KEPT absent and reserved, he stays alive — he could sign back into it', () => {
    const { w, s, TB } = kickWorld();
    w.m.handlePlayerLeave(s);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.reservedSeats.has(202)).toBe(true);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
  });

  it('mid-hand with chips in the pot: disqualified at once, his seat folded and left for the hand\'s end (no pot erased), nothing credited', () => {
    const { w, s, TB } = kickWorld();
    expect(TB.startNewHand()).toBe(true);
    for (let g = 0; g < 10 && TB.activeSeatIndex !== 2; g++) { const a = TB.activeSeatIndex; if (!TB.playerCall(a)) TB.playerCheck(a); }
    TB.playerCall(2);                                                        // b2 has chips in the pot
    expect(TB.seats[2].totalInvestedThisHand).toBeGreaterThan(0);
    const total = w.chipsInPlay();
    w.m.leaveTournamentSeatOnAdminRemoval(s, 'admin_ip_ban', 'the.admin');
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.disqualified).toBe(true);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', folded: true });
    expect(w.chipsInPlay()).toBe(total);
    expect(w.credits).toEqual([]);
  });

  it('a cash seat is the normal leave (credited to his wallet as before); both admin handlers route through it', async () => {
    const { w } = kickWorld();
    const cash = new PokerTable({ tableId: 'CASH-1', tableName: 'Beginner', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any);
    w.tables.set('CASH-1', cash);
    expect(cash.sitDown(4, 'x', 2000, 'user_901', false)).toBe(true);
    const c = w.mkSocket('S-x');
    w.authSessions.set('S-x', { userId: 901, username: 'x' });
    w.playerSessions.set('S-x', { socketId: 'S-x', tableId: 'CASH-1', seatIndex: 4, playerName: 'x', playerId: 'user_901', sittingOut: false });
    w.m.leaveTournamentSeatOnAdminRemoval(c, 'admin_kick', 'the.admin');
    await flush();
    expect(w.credits).toEqual([{ uid: 901, amount: 2000 }]);
    expect(w.audits.filter((a) => a.action === 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN')).toEqual([]);
    expect(handlerSrc('adminKickPlayer', '\n  });\n')).toContain("leaveTournamentSeatOnAdminRemoval(s, 'admin_kick', auth.username, target)");
    expect(handlerSrc('adminIPBan', '\n  });\n')).toContain("leaveTournamentSeatOnAdminRemoval(s, 'admin_ip_ban', auth.username)");
    expect(handlerSrc('adminKickPlayer', '\n  });\n')).not.toContain('handlePlayerLeave(s)');
  });
});

describe('P-d — every full gameState says whether its table is a tournament table (isTournament + tournamentId)', () => {
  function stateFn(tournamentTables: Map<string, string>) {
    const code = slice('const brokenTournamentTables = new Map', 'brokenTournamentTables.has(tableId);\n}\n') + fnSrc('function getGameStateForPlayer(');
    return load(code, {
      tournamentTables, playerSessions: new Map(), progressionManager: { getProgress: () => null },
      getVariantInfo: () => ({ variant: 'texas-holdem', variantName: "Texas Hold'em", holeCardCount: 2, hasDrawPhase: false, isStudGame: false }),
      turnStartedAtMap: new Map(), TURN_TIMEOUT_MS: 30000, bombPotActive: new Map(), dealersChoiceState: new Map(),
      MAX_SEATS: 9, GamePhase, SEAT_RESERVE_MS: 6 * 3600_000, cardToString: (c: any) => `${c.rank}${c.suit}`,
    }, '{ getGameStateForPlayer, noteBrokenTournamentTable }').exports;
  }
  const mk = (id: string) => {
    const t = new PokerTable({ tableId: id, tableName: id, smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any);
    t.sitDown(0, 'p0', 2000, 'p0', false);
    return t;
  };

  it('tournament table → isTournament:true + its tournamentId (a just-broken one too); cash table → false / null (always present)', () => {
    const m = stateFn(new Map([['TB', 'tour-1']]));
    expect(m.getGameStateForPlayer(mk('TB'), 0)).toMatchObject({ tableId: 'TB', isTournament: true, tournamentId: 'tour-1' });
    expect(m.getGameStateForPlayer(mk('CASH-1'), 0)).toMatchObject({ tableId: 'CASH-1', isTournament: false, tournamentId: null });
    m.noteBrokenTournamentTable('TX', 'tour-1');
    expect(m.getGameStateForPlayer(mk('TX'), -1)).toMatchObject({ isTournament: true, tournamentId: 'tour-1' });
  });

  it('the per-socket delta carries the change when one socket moves from a tournament table to a cash table (never a stale isTournament:true)', () => {
    const m = stateFn(new Map([['TB', 'tour-1']]));
    const code = slice('const ALWAYS_EMIT_KEYS', ';\n') + fnSrc('function shallowDiff(') + fnSrc('function pickAlwaysEmit(') + fnSrc('function emitGameState(');
    // F64 (2026-10-21): a frame for ANOTHER table than the socket's baseline is
    // now always FULL (it carries the cash values outright); the delta path the
    // pre-F64 emitGameState took carries them too (both checked).
    const F64 = ' || prev.tableId !== state?.tableId';
    expect(code).toContain(F64);
    for (const [src, full] of [[code, true], [code.replace(F64, ''), false]] as const) {
      const { exports: e } = load(src, { lastSentState: new Map(), lastSentJson: new Map() }, '{ emitGameState }');
      const sent: any[] = [];
      const sock = { id: 'S1', emit: (_ev: string, d: any) => sent.push(d) };
      e.emitGameState(sock, m.getGameStateForPlayer(mk('TB'), 0), true);
      e.emitGameState(sock, m.getGameStateForPlayer(mk('CASH-1'), 0));
      expect(sent[0].state).toMatchObject({ isTournament: true, tournamentId: 'tour-1' });
      expect(sent[1].full).toBe(full);
      expect(full ? sent[1].state : sent[1].delta).toMatchObject({ tableId: 'CASH-1', isTournament: false, tournamentId: null });
    }
  });
});

// ══ Round 5 (2026-10-10, pe4 review, owner "fix all") — protocol amendments P-e' / P-g / P-h / P-c' + server minors ══

describe('P-g (round 5) — one socket, one table view: detachSocketFromOtherTables', () => {
  it('a seat at Y: every other spectating ends (Y\'s too), every other table room is left except the main seat\'s and the extra seats\'; the delta baseline is dropped', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.mkSocket('S-x');
    w.spectators.set('TA', new Set(['S-x', 'S-other']));
    w.spectators.set('Y', new Set(['S-x']));
    for (const r of ['table:TA', 'table:TB', 'table:Y', 'table:MAIN', 'table:EXTRA', 'club:7']) s.join(r);
    const mainTable = new PokerTable({ tableId: 'MAIN', tableName: 'MAIN', smallBlind: 10, bigBlind: 20, minBuyIn: 1000, maxBuyIn: 10000, maxPlayers: 9 } as any);
    expect(mainTable.sitDown(1, 'x', 2000, 'px', false)).toBe(true);         // a LIVE main seat (cash) — never ended
    w.tables.set('MAIN', mainTable);
    w.playerSessions.set('S-x', { socketId: 'S-x', tableId: 'MAIN', seatIndex: 1, playerName: 'x', playerId: 'px' });
    w.multiTableSessions.set('S-x', [{ socketId: 'S-x', tableId: 'EXTRA', seatIndex: 2, playerName: 'x', playerId: 'px2' }]);
    w.m.detachSocketFromOtherTables(s, 'Y', 'seat', 'test');
    expect(w.spectators.get('TA')).toEqual(new Set(['S-other']));
    expect(w.spectators.has('Y')).toBe(false);
    expect([...s.rooms].sort()).toEqual(['club:7', 'table:EXTRA', 'table:MAIN', 'table:Y']);
    expect(w.m.tableViewDetaches).toMatchObject({ calls: 1, spectatorViewsEnded: 2, roomsLeft: 2, deadSeatSessionsEnded: 0 });
    expect(w.playerSessions.get('S-x')).toMatchObject({ tableId: 'MAIN' });
  });

  it('spectating X: X\'s own spectating is kept; nothing detached → nothing counted', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.mkSocket('S-x');
    w.spectators.set('TA', new Set(['S-x']));
    s.join('table:TA');
    w.m.detachSocketFromOtherTables(s, 'TA', 'spectate', 'test');
    expect(w.spectators.get('TA')?.has('S-x')).toBe(true);
    expect([...s.rooms]).toEqual(['table:TA']);
    expect(w.m.tableViewDetaches.calls).toBe(0);
  });

  /** pe5 X5: b2 PLAYS TB on S-b2 and busts there — eliminatedToSpectator; then he taps Next Table (the REAL spectateNextTable). */
  async function bustedSpectatorMovesOn(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over, scope: persistenceScope(null) });
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const TB = w.tables.get('TB')!;
    TB.seats[0].chipCount += TB.seats[2].chipCount;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    expect(s.emitted.map(([ev]: [string]) => ev)).toContain('eliminatedToSpectator');
    expect(w.spectators.get('TB')?.has('S-b2')).toBe(true);
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'TB', seatIndex: 2 });   // his DEAD seat's session (he watches his own table)
    const sock = w.wireSocket('S-b2');
    await sock.handlers.spectateNextTable({ tournamentId: w.tid, currentTableId: 'TB' });
    return { w, s };
  }

  it('pe5 X5 (round 6): a busted player who moves on with spectateNextTable loses his DEAD seat\'s session — only TA\'s spectator frames reach him, never TB\'s player view; the seat itself is untouched', async () => {
    const { w, s } = await bustedSpectatorMovesOn();
    expect(w.playerSessions.has('S-b2')).toBe(false);
    expect(w.spectators.get('TA')?.has('S-b2')).toBe(true);
    expect(w.spectators.get('TB')?.has('S-b2') ?? false).toBe(false);
    expect([...s.rooms]).toEqual(['table:TA']);
    expect(w.m.tableViewDetaches.deadSeatSessionsEnded).toBe(1);
    expect(w.tables.get('TB')!.seats[2]).toMatchObject({ state: 'occupied', chipCount: 0, eliminated: true });
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-b2').map((g) => [g.tableId, !!g.isSpectator])).toEqual([['TA', true]]);
  });

  it('CONTROL — round 5 (the detach kept any main session): TB\'s player-view frames and TA\'s spectator frames interleave on his one socket (the pe5 X5 repro)', async () => {
    const DEAD = '  if (main && main.tableId !== tableId) {\n';
    expect(P.seatKeep).toContain(DEAD);
    const { w } = await bustedSpectatorMovesOn({ seatKeep: P.seatKeep.replace(DEAD, '  if (false) {\n') });
    expect(w.playerSessions.get('S-b2')).toMatchObject({ tableId: 'TB' });
    const { bc, got } = realBroadcast(w);
    bc('TB');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-b2').map((g) => g.tableId)).toEqual(['TB', 'TA']);
  });

  it('a sign-in restore BY ACCOUNT (restoreAbsentTournamentSeat) from a socket watching TA: seated at TB, no longer TA\'s spectator, out of TA\'s room (pe4 minor, RVX D4)', () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
    const s = w.mkSocket('S-b2');
    w.authSessions.set('S-b2', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    w.spectators.set('TA', new Set(['S-b2']));
    s.join('table:TA');
    const r = w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-b2'), 'oauthLogin');
    expect(r).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.spectators.get('TA')?.has('S-b2') ?? false).toBe(false);
    expect([...s.rooms]).toEqual(['table:TB']);
    // R3 (K1-6): + its fast-mode choice (off here), right after reconnectedToTable.
    expect(s.emitted.map(([ev]: [string]) => ev)).toEqual(['reconnectedToTable', 'fastModeSet']);
  });

  it('CONTROL — the round-4 restore (only THIS table\'s spectating ended): still TA\'s spectator and in its room while seated at TB', () => {
    const DETACH = "  detachSocketFromOtherTables(socket, tableId, 'seat', via);\n";
    expect(P.seatKeep).toContain(DETACH);
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over: { seatKeep: P.seatKeep.replace(DETACH, '') } });
    const s = w.mkSocket('S-b2');
    w.authSessions.set('S-b2', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    w.spectators.set('TA', new Set(['S-b2']));
    s.join('table:TA');
    w.m.restoreAbsentTournamentSeat(s, w.authSessions.get('S-b2'), 'oauthLogin');
    expect(w.spectators.get('TA')?.has('S-b2')).toBe(true);
    expect([...s.rooms].sort()).toEqual(['table:TA', 'table:TB']);
  });

  it('wiring: every seat / spectate path detaches the socket BEFORE it binds the session or the spectator view', () => {
    const cases: Array<[string, string, string]> = [
      // [handler start needle, detach call, the binding it must precede]
      ["    'joinTable',\n", "detachSocketFromOtherTables(socket, tableId, 'seat', 'joinTable');\n      playerSessions.set(socket.id, session);", 'playerSessions.set(socket.id, session);'],
      ["    'quickPlay',\n", "detachSocketFromOtherTables(socket, chosenTableId, 'seat', 'quickPlay');", 'playerSessions.set(socket.id, session);'],
      ["    'joinWithWaitlistContext',\n", "detachSocketFromOtherTables(socket, bestTable.tableId, 'seat', 'joinWithWaitlistContext');", 'playerSessions.set(socket.id, session);'],
      ["socket.on('quickHeadsUp'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'quickHeadsUp');", 'playerSessions.set(socket.id, session);'],
      ["socket.on('quickSpinGo'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'quickSpinGo');", 'playerSessions.set(socket.id, session);'],
      ["socket.on('quickAllInOrFold'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'quickAllInOrFold');", 'playerSessions.set(socket.id, session);'],
      ["socket.on('startCareerGame'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'startCareerGame');", 'playerSessions.set(socket.id, session);'],
      ["socket.on('joinByInviteCode'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'joinByInviteCode');   // P-g — at the commit too", 'playerSessions.set(socket.id, session);'],
      ["socket.on('joinAdditionalTable'", "detachSocketFromOtherTables(socket, tableId, 'seat', 'joinAdditionalTable');", 'multiTableSessions.get(socket.id)!.push(session);'],
      ["socket.on('spectate', async", "detachSocketFromOtherTables(socket, tableId, 'spectate', 'spectate');", 'spectators.get(tableId)!.add(socket.id);'],
      ["socket.on('spectateTournament'", "detachSocketFromOtherTables(socket, bestTable, 'spectate', 'spectateTournament');", 'specSet.add(socket.id);'],
      ["socket.on('spectateNextTable'", "detachSocketFromOtherTables(socket, nextTableId, 'spectate', 'spectateNextTable');", 'newSet.add(socket.id);'],
      // 2026-10-21 (gameplay S6) — oauthLogin, tokenLogin ×2, resumeSession, joinTable's rejoin and the
      // F80 adoption restore a reservation through ONE function (its `via` names the caller).
      ['function restoreSeatReservation(', "detachSocketFromOtherTables(socket, reserved.tableId, 'seat', via);", 'playerSessions.set(socket.id, session);'],
      // F155 — a resync of a table the socket has no seat at watches it (the 'spectate' path minus the leave).
      ['  const resyncTableView = ', "detachSocketFromOtherTables(socket, wanted, 'spectate', via);", 'spectators.get(wanted)!.add(socket.id);'],
      ['function restoreAbsentTournamentSeat(', "detachSocketFromOtherTables(socket, tableId, 'seat', via);", 'playerSessions.set(socket.id, {'],
      ['function startTournamentGame(', "detachSocketFromOtherTables(sock, tableId, 'seat', 'startTournamentGame');", 'playerSessions.set(boundSid, session);'],
      ['function startQualifierTournament(', "detachSocketFromOtherTables(sock, tid, 'seat', 'startQualifierTournament');", 'playerSessions.set(boundSid, sess);'],
      ['function startMultiTableTournament(', "detachSocketFromOtherTables(sock, tid, 'seat', 'startMultiTableTournament');", 'playerSessions.set(humanSocketId, session);'],
    ];
    for (const [handler, detach, bind] of cases) {
      const at = SRC.indexOf(handler);
      const d = SRC.indexOf(detach, at);
      const b = SRC.indexOf(bind, d);
      expect({ handler, detach, ok: at > -1 && d > at && b > d }).toEqual({ handler, detach, ok: true });
    }
    // joinByInviteCode leaves a held seat through handlePlayerLeave first (P-a).
    const invite = handlerSrc('joinByInviteCode', '\n  });\n');
    expect(invite.indexOf('if (playerSessions.get(socket.id)) handlePlayerLeave(socket);')).toBeLessThan(invite.indexOf('playerSessions.set(socket.id, session);'));
    // The old spectator-only scrubs are gone (they left the socket in the rooms).
    expect(SRC).not.toContain('if (s.delete(socket.id) && s.size === 0) spectators.delete(tid);');
  });
});

describe('P-g (round 5) — a busted seat vacated for a mover never pulls a socket away from the table it now watches', () => {
  /** TA: a0-a4 alive + a5 BUSTED (his live socket S-a5 still points at it, but he cycled to watch TC); TB 4 → broken into TA (a5's seat taken). */
  function vacateWorld(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200), TC: field('c', 9, 5000, 300) }, over });
    bust(w, 'TA', [5]);
    const s = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    w.spectators.set('TC', new Set(['S-a5']));                               // spectateNextTable took him to TC
    s.leave('table:TA');
    s.join('table:TC');
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds.sort()).toEqual(['TA', 'TC']);   // TB broken into TA
    expect(w.playerSessions.has('S-a5')).toBe(false);                         // his busted seat was vacated
    return { w, s };
  }
  it('he keeps watching TC only — not pulled back to TA, not in TA\'s room', () => {
    const { w, s } = vacateWorld();
    expect(w.spectators.get('TC')?.has('S-a5')).toBe(true);
    expect(w.spectators.get('TA')?.has('S-a5') ?? false).toBe(false);
    expect([...s.rooms]).toEqual(['table:TC']);
  });
  it('CONTROL — the pre-round-5 vacate: he is ALSO made TA\'s spectator (two spectator views on one delta channel)', () => {
    const NEW = slice('    const vacatedSock = io.sockets.sockets.get(sid);\n', '      }\n    }\n', SRC.indexOf('function vacateBustedTournamentSeat('));
    expect(P.helpers).toContain(NEW);
    const OLD = '    if (io.sockets.sockets.get(sid)) {\n      if (!spectators.has(tableId)) spectators.set(tableId, new Set());\n      spectators.get(tableId)!.add(sid);\n    }\n';
    const { w } = vacateWorld({ helpers: P.helpers.replace(NEW, OLD) });
    expect(w.spectators.get('TC')?.has('S-a5')).toBe(true);
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
  });
});

describe('P-h / P-h\' — the end of a tournament reaches EVERY entrant (tournamentFinishedForEntrant outside the rooms); a Return after the end says so (tournamentFinished + position)', () => {
  function recIo() {
    const roomEmits: Array<[string, string, any]> = [];
    const io: any = { to: (room: string) => ({ emit: (ev: string, d: any) => roomEmits.push([room, ev, d]) }), emit() {}, sockets: { sockets: new Map() } };
    return { io, roomEmits };
  }
  /** T1 heads-up; b1 taps Back to Lobby (kept absent); his last opponent busts → b1 WINS while away (RVX D2). */
  function awayWinner(over: Partial<typeof P> = {}, config?: Record<string, unknown>) {
    const { io, roomEmits } = recIo();
    const w = world({ layout: { T1: field('b', 2, 5000, 200) }, over, config, scope: { ...persistenceScope(null), io } });
    io.sockets = { sockets: w.live };
    const s0 = w.seatLive('S-b0', 'T1', 0, 200, 'm-b0');
    const s1 = w.seatLive('S-b1', 'T1', 1, 201, 'm-b1');
    w.m.handlePlayerLeave(s1);
    s0.emitted.length = 0;
    s1.emitted.length = 0;
    w.tm.eliminatePlayer(w.tid, 'b0', 'b1');
    return { w, s0, s1, roomEmits };
  }

  it('P-h\' (round 6): the away winner\'s lobby socket gets its OWN event tournamentFinishedForEntrant {tournamentId, position 1, prize, tournamentName} — never a second tournamentFinished; the table room gets tournamentFinished as before; the seated socket only through the room', () => {
    const { w, s0, s1, roomEmits } = awayWinner({}, { prizePool: 1000 });
    const t = w.tm.getTournament(w.tid)!;
    expect(t.status).toBe('finished');
    // 2026-10-24 (Sit & Go fix-all F7) — a non-qualifier finish is sent per socket in the rooms (with myResult), not one room broadcast.
    expect(roomEmits.filter(([, ev]) => ev === 'tournamentFinished')).toEqual([]);
    expect(s1.emitted.filter(([ev]: [string]) => ev === 'tournamentFinished')).toEqual([]);
    expect(s1.emitted.filter(([ev]: [string]) => ev === 'tournamentFinishedForEntrant')).toEqual([
      // R2 (P3): a heads-up field pays the whole pool, 62.5 / 37.5 (the 3rd-place 20% used to vanish).
      ['tournamentFinishedForEntrant', { tournamentId: w.tid, position: 1, prize: 625, tournamentName: 'Rebalance Cup' }],
    ]);
    expect(s0.emitted.filter(([ev]: [string]) => ev === 'tournamentFinishedForEntrant')).toEqual([]);   // he is in the room
    expect(s0.emitted.filter(([ev]: [string]) => ev === 'tournamentFinished').map(([, d]: [string, any]) => d.myResult)).toEqual([{ place: 2, prize: 375 }]);   // F7 — his own result, one frame
    expect(w.m.tournamentFinishedNotices).toEqual({ roomBroadcasts: 1, entrantSockets: 1 });
  });

  it('P-h\': an unpaid place carries no `prize`', () => {
    const { w, s1 } = awayWinner();
    expect(s1.emitted.find(([ev]: [string]) => ev === 'tournamentFinishedForEntrant')?.[1]).toEqual({ tournamentId: w.tid, position: 1, tournamentName: 'Rebalance Cup' });
  });

  it('CONTROL — round 4 (room only): the away winner is never told', () => {
    const CALL = '      emitTournamentFinishedToEntrants(tournamentId, tournamentManager.getTournament(tournamentId)?.tableIds || [], data);\n';
    expect(P.events).toContain(CALL);
    const { s1, roomEmits } = awayWinner({ events: P.events.replace(CALL, "      for (const tid of tournamentManager.getTournament(tournamentId)?.tableIds || []) io.to(`table:${tid}`).emit('tournamentFinished', data);\n") });
    expect(roomEmits.filter(([, ev]) => ev === 'tournamentFinished')).toHaveLength(1);
    expect(s1.emitted.filter(([ev]: [string]) => ev === 'tournamentFinished' || ev === 'tournamentFinishedForEntrant')).toEqual([]);
  });

  it('his Return after the end: no_tournament_seat + tournamentFinished:true + position 1 — also after TournamentManager dropped the tournament (kept by the server for the late tap)', async () => {
    const { w } = awayWinner();
    const sock = w.wireSocket('S-b1');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    (w.tm as any).tournaments.delete(w.tid);                                  // a template tournament is dropped 10s after its end
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    for (const a of acks) {
      expect(a).toEqual({
        success: false, code: 'no_tournament_seat', tournamentId: w.tid, tournamentFinished: true, position: 1,
        error: 'This tournament has finished — you placed 1st.',
      });
    }
    expect(sock.emitted.filter(([ev]: [string]) => ev === 'returnToTournamentResult').map(([, d]: [string, any]) => d.tournamentFinished)).toEqual([true, true]);
    expect(w.m.tournamentSeatKeep.returnAfterFinish).toBe(2);
    expect(w.m.finishedTournamentRecords.get(w.tid).entrants.map((e: any) => [e.playerId, e.position])).toEqual([['b0', 2], ['b1', 1]]);
  });

  it('a Return with NO tournamentId never guesses (plain no_tournament_seat)', async () => {
    const { w } = awayWinner();
    const sock = w.wireSocket('S-b1');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({}, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: false, code: 'no_tournament_seat', error: 'You have no seat waiting in a running tournament.' }]);
  });

  it('out of a RUNNING tournament (his away seat busted): eliminated:true + his position', async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: persistenceScope(null) });
    const TB = w.tables.get('TB')!;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(s);
    TB.seats[0].chipCount += TB.seats[2].chipCount;
    TB.seats[2].chipCount = 0;
    (TB as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    const pos = w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.finishPosition;
    const sock = w.wireSocket('S-b2');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks).toEqual([{ success: false, code: 'no_tournament_seat', tournamentId: w.tid, eliminated: true, position: pos, error: `You are out of this tournament — you finished ${pos}th.` }]);
  });
});

describe('P-c\'\' (round 6) — LATEST CONNECTION WINS: a Return takes the seat from another live socket of the SAME account; never "held elsewhere"', () => {
  /** b2 left TB (Back to Lobby, voluntary) on tab A (S-A); tab B (S-B) is signed in as him too. */
  function twoTabs(over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over });
    const a = w.seatLive('S-A', 'TB', 2, 202, 'm-b2');
    w.m.handlePlayerLeave(a);                                                  // tab A: Back to Lobby
    w.mkSocket('S-B');
    w.authSessions.set('S-B', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    return { w, a: w.wireSocket('S-A'), b: w.wireSocket('S-B') };
  }
  const ret = async (w: ReturnType<typeof world>, sock: any) => {
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    return acks[0];
  };
  const TAKEN = (w: ReturnType<typeof world>) => ['tournamentSeatTakenOver', { tournamentId: w.tid, tableId: 'TB', seatIndex: 2 }];

  it('tab B returns, then tab A returns: A gets the seat; B\'s session ends, B leaves TB\'s room and is told tournamentSeatTakenOver; B again — ping-pong, the latest Return always wins; the stack never moves', async () => {
    const { w, a, b } = twoTabs();
    expect(await ret(w, b)).toEqual({ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 });
    b.emitted.length = 0;
    expect(await ret(w, a)).toEqual({ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.get('S-A')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.has('S-B')).toBe(false);
    expect(a.rooms.has('table:TB')).toBe(true);
    expect(b.rooms.has('table:TB')).toBe(false);
    expect(b.emitted).toEqual([TAKEN(w)]);                                    // and no further frame for TB
    a.emitted.length = 0;
    expect(await ret(w, b)).toMatchObject({ success: true, tableId: 'TB', seatIndex: 2 });
    expect(a.emitted).toEqual([TAKEN(w)]);
    expect(w.playerSessions.has('S-A')).toBe(false);
    expect(w.playerSessions.get('S-B')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.m.tournamentSeatKeep.returnTakeOvers).toBe(2);
    expect(w.tables.get('TB')!.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.socketId).toBe('S-B');
    expect(w.credits).toEqual([]);
    expect(SRC).not.toContain('seatHeldElsewhere');
  });

  it('a repeated / duplicated Return on the socket that already holds the seat is an idempotent success (a lost answer is simply re-sent) — nobody is told taken over', async () => {
    const { w, a, b } = twoTabs();
    const r1 = await ret(w, b);
    const r2 = await ret(w, b);
    expect(r1).toEqual({ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 });
    expect(r2).toEqual(r1);
    expect(w.m.tournamentSeatKeep).toMatchObject({ returnAlreadyThere: 1, returnTakeOvers: 0 });
    expect([...a.emitted, ...b.emitted].map(([ev]: [string]) => ev)).not.toContain('tournamentSeatTakenOver');
  });

  /**
   * pe5 X1: his Return on S1 was processed (the seat is bound to S1) but every
   * answer was lost in a network change; the server still counts S1 connected
   * (pingTimeout). The phone reconnects as S2 and taps Return again.
   */
  async function staleConnection(over: Partial<typeof P> = {}) {
    const { w, a } = twoTabs(over);
    expect(await ret(w, a)).toMatchObject({ success: true });                 // processed on S-A — its answer "lost"
    w.mkSocket('S-A2');
    w.authSessions.set('S-A2', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    const a2 = w.wireSocket('S-A2');
    a.emitted.length = 0;
    return { w, a, a2, answer: await ret(w, a2) };
  }

  it('X1: his OWN stale connection still holds the seat — the new connection\'s Return takes it (success, never "held elsewhere"); the stale one is told tournamentSeatTakenOver and gets no more frames', async () => {
    const { w, a, answer } = await staleConnection();
    expect(answer).toEqual({ success: true, tournamentId: w.tid, tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.get('S-A2')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.has('S-A')).toBe(false);
    expect(a.emitted).toEqual([TAKEN(w)]);
    expect(a.rooms.has('table:TB')).toBe(false);
  });

  it('CONTROL — round 5 (no takeover): the new connection is refused no_tournament_seat while the stale socket holds the seat (the X1 lock-out)', async () => {
    // Z4 (2026-10-10): the takeover flag is `takeOver` (a NAMED tournament) — off here.
    const R1 = "    const takeOver = wanted !== undefined;\n";
    const R2 = "    const restored = restoreAbsentTournamentSeat(socket, auth, 'returnToTournamentSeat', wanted, 'any', takeOver);\n";
    expect(P.returnToTournament).toContain(R1);
    expect(P.returnToTournament).toContain(R2);
    const { w, answer } = await staleConnection({
      returnToTournament: P.returnToTournament.replace(R1, '    const takeOver = false;\n'),
    });
    expect(answer).toMatchObject({ success: false, code: 'no_tournament_seat' });
    expect(w.playerSessions.get('S-A')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
  });

  it('a seat a live socket of ANOTHER account plays is never taken (no account mixing): plain no_tournament_seat, nothing moved', async () => {
    const { w, b } = twoTabs();
    w.mkSocket('S-X');
    w.authSessions.set('S-X', { userId: 999, username: 'x', masterUserId: 'm-x' });
    w.playerSessions.set('S-X', { socketId: 'S-X', tableId: 'TB', seatIndex: 2, playerName: 'b2', playerId: 'b2', sittingOut: false });
    expect(await ret(w, b)).toEqual({ success: false, code: 'no_tournament_seat', tournamentId: w.tid, error: 'You have no seat waiting in a running tournament.' });
    expect(w.playerSessions.get('S-X')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.playerSessions.has('S-B')).toBe(false);
  });

  it('a sign-in never takes a seat another live socket of his plays (only a Return does)', () => {
    const { w, a, b } = twoTabs();
    expect(w.m.restoreAbsentTournamentSeat(b, w.authSessions.get('S-B'), 'oauthLogin', w.tid, 'any')).toMatchObject({ tableId: 'TB' });
    expect(w.m.restoreAbsentTournamentSeat(a, w.authSessions.get('S-A'), 'oauthLogin', w.tid, 'any')).toBeNull();
    expect(w.playerSessions.get('S-B')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
  });
});

describe('P-f gap / P-k — IP-ban and banUser disqualify his AWAY entries (never paid); a kick acts only on the table it targets', () => {
  /** b2 tapped Back to Lobby (kept absent, voluntary); his lobby socket S-b2 is live. The admin socket has the REAL handlers. */
  function awayBanWorld(over: Partial<typeof P> = {}, extraScope: Record<string, unknown> = {}) {
    const ref: { w?: ReturnType<typeof world> } = {};
    const pendingSeatRemovalAfterHand = new Map<string, Map<number, unknown>>();
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over,
      scope: {
        pendingSeatRemovalAfterHand,
        isUserAdmin: async (uid: number) => uid === 1,
        onlineAdminGate: async (a: any) => (a && a.userId === 1 ? { allowed: true, reason: 'site_admin' } : { allowed: false, reason: a ? 'not_site_admin' : 'not_signed_in' }),
        revokeTokensOnSignOut: async () => 'revoked',
        socketsForUser: (uid: number) => [...ref.w!.authSessions].filter(([, a]) => a.userId === uid).map(([sid]) => sid),
        ...extraScope,
      },
    });
    ref.w = w;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    s.disconnect = () => { s.connected = false; w.live.delete('S-b2'); };
    w.m.handlePlayerLeave(s);
    w.mkSocket('S-admin');
    w.authSessions.set('S-admin', { userId: 1, username: 'the.admin' });
    const admin = w.wireSocket('S-admin');
    return { w, s, admin, TB: w.tables.get('TB')!, pendingSeatRemovalAfterHand };
  }
  /** A NEW socket signed in as b2 taps Return (RVX D3: oauthLogin is not ban-gated). */
  async function returnAgain(w: ReturnType<typeof world>) {
    w.mkSocket('S-b2x');
    w.authSessions.set('S-b2x', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
    const sock = w.wireSocket('S-b2x');
    const acks: any[] = [];
    await sock.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    return acks[0];
  }

  it('IP-ban: his away entry is disqualified (no prize, no eliminator), the seat stood up, its 5000 NEVER credited (audited), reservation + voluntary mark gone; a later Return finds no seat', async () => {
    const { w, admin, TB } = awayBanWorld();
    const before = w.chipsInPlay();
    await admin.handlers.adminIPBan({ userId: 202 });
    const b2 = w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!;
    expect(b2).toMatchObject({ eliminated: true, disqualified: true });
    expect(TB.seats[2].state).toBe('empty');
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.m.voluntarilyAbsentTournamentEntrants.size).toBe(0);
    expect(w.credits).toEqual([]);
    expect(w.chipsInPlay()).toBe(before - 5000);
    expect(w.audits).toContainEqual(expect.objectContaining({
      actor: 'the.admin', action: 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN',
      d: expect.objectContaining({ via: 'admin_ip_ban', away: true, playerId: 'b2', targetUserId: 202, disqualified: true, credited: 0 }),
    }));
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ amount: 5000, reason: 'admin_ip_ban_away_disqualified' }) }));
    expect(admin.emitted.find(([ev]: [string]) => ev === 'adminIPBanResult')?.[1]).toMatchObject({ success: true, awayTournamentEntriesDisqualified: 1 });
    expect(w.m.tournamentHandStartSafety).toMatchObject({ adminRemovalsDisqualified: 1, adminRemovalsAwayDisqualified: 1 });
    expect(await returnAgain(w)).toMatchObject({ success: false, code: 'no_tournament_seat', eliminated: true });
  });

  it('CONTROL — round 4 (only a seat a kicked SOCKET sat at): the away entry is untouched and he Returns to it (RVX D3)', async () => {
    const CALL = "      try { awayDisqualified = disqualifyAwayTournamentEntriesOnAdminRemoval(banAccount, 'admin_ip_ban', auth.username); } catch (e: any) {\n";
    expect(P.adminIPBan).toContain(CALL);
    const { w, admin, TB } = awayBanWorld({ adminIPBan: P.adminIPBan.replace(CALL, '      try { awayDisqualified = 0; } catch (e: any) {\n') });
    await admin.handlers.adminIPBan({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(await returnAgain(w)).toMatchObject({ success: true, tableId: 'TB', seatIndex: 2 });
  });

  it('P-k (round 6): a kick from the dashboard (no table named) acts only on his MAIN seat\'s table — he is away, so NOTHING is disqualified; his away seat stays in play; tokens still revoked (pe5 X4)', async () => {
    const { w, admin, TB } = awayBanWorld();
    await admin.handlers.adminKickPlayer({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(admin.emitted.find(([ev]: [string]) => ev === 'adminKickResult')?.[1]).toMatchObject({ success: true, tokensRevoked: true, awayTournamentEntriesDisqualified: 0 });
    expect(w.audits.filter((a) => a.action === 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN')).toEqual([]);
    expect(w.credits).toEqual([]);
  });

  it('CONTROL — round 5: the same dashboard kick disqualified EVERY away entry he held (a kick from a cash table or another tournament\'s seat too)', async () => {
    const ACCT = "    const kickAccount = typeof target === 'string' && Number.isInteger(targetUserId) && targetUserId > 0\n";
    const GATE = "    if (kickAccount && typeof target === 'string') {\n";
    expect(P.adminKick).toContain(ACCT);
    expect(P.adminKick).toContain(GATE);
    const { w, admin, TB } = awayBanWorld({
      adminKick: P.adminKick.replace(ACCT, "    const kickAccount = target !== null && Number.isInteger(targetUserId) && targetUserId > 0\n").replace(GATE, '    if (kickAccount) {\n'),
    });
    await admin.handlers.adminKickPlayer({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!).toMatchObject({ eliminated: true, disqualified: true });
    expect(TB.seats[2].state).toBe('empty');
  });

  it('P-k: a kick NAMING a cash table never disqualifies the tournament seat his socket plays — the seat is kept absent (unflagged), never stood up or credited', async () => {
    const ref: { w?: ReturnType<typeof world> } = {};
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) },
      scope: {
        isUserAdmin: async (uid: number) => uid === 1, onlineAdminGate: async (a: any) => (a && a.userId === 1 ? { allowed: true, reason: 'site_admin' } : { allowed: false, reason: a ? 'not_site_admin' : 'not_signed_in' }), revokeTokensOnSignOut: async () => 'revoked',
        socketsForUser: (uid: number) => [...ref.w!.authSessions].filter(([, a]) => a.userId === uid).map(([sid]) => sid),
      },
    });
    ref.w = w;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    s.disconnect = () => { s.connected = false; w.live.delete('S-b2'); };
    w.mkSocket('S-admin');
    w.authSessions.set('S-admin', { userId: 1, username: 'the.admin' });
    const admin = w.wireSocket('S-admin');
    await admin.handlers.adminKickPlayer({ userId: 202, tableId: 'CASH-9' } as any);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect(w.tables.get('TB')!.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TB', seatIndex: 2 });
    expect(w.reservedSeats.get(202).voluntary).toBeUndefined();
    expect(s.connected).toBe(false);
    expect(w.credits).toEqual([]);
  });

  it('P-k: banUser disqualifies EVERY away entry (audited admin_ban, never credited) and THEN writes the ban; his Return afterwards is refused player_suspended', async () => {
    const banned = new Set<number>();
    const { w, admin, TB } = awayBanWorld({}, {
      banUserDB: async (uid: number) => { banned.add(uid); return true; },
      isUserBanned: async (uid: number) => banned.has(uid),
    });
    const before = w.chipsInPlay();
    await admin.handlers.banUser({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!).toMatchObject({ eliminated: true, disqualified: true });
    expect(TB.seats[2].state).toBe('empty');
    expect(w.reservedSeats.has(202)).toBe(false);
    expect(w.credits).toEqual([]);
    expect(w.chipsInPlay()).toBe(before - 5000);
    expect(banned.has(202)).toBe(true);
    expect(w.audits).toContainEqual(expect.objectContaining({
      actor: 'the.admin', action: 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN',
      d: expect.objectContaining({ via: 'admin_ban', away: true, playerId: 'b2', disqualified: true, credited: 0 }),
    }));
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ amount: 5000, reason: 'admin_ban_away_disqualified' }) }));
    expect(w.audits).toContainEqual(expect.objectContaining({
      action: 'BAN_USER',
      d: { targetUserId: 202, seatedTournamentEntriesDisqualified: 0, awayTournamentEntriesDisqualified: 1, banSaved: true, reason: NO_REASON_TEXT, mirrorKey: 'mk-test', mirror: 'queued' },
    }));
    expect(admin.emitted).toContainEqual(['userBanned', { success: true, userId: 202, mirror: 'queued' }]);
    expect(await returnAgain(w)).toMatchObject({ success: false, code: 'player_suspended' });
  });

  it('step 9: a SAVED ban queues ONE mirror row (target master id, acting admin, the reason) and answers mirror queued', async () => {
    const banned = new Set<number>();
    const { w, admin } = awayBanWorld({}, {
      banUserDB: async (uid: number) => { banned.add(uid); return true; },
      isUserBanned: async (uid: number) => banned.has(uid),
    });
    await admin.handlers.banUser({ userId: 202, reason: '  Chip dumping between two accounts  ' });
    expect(w.mirrorCalls).toEqual([{
      op: 'ban', via: 'ban', localUserId: 202, masterUserId: 'm-b2', actorLocalUserId: 1, actorMasterId: 'm-admin',
      reason: 'Chip dumping between two accounts', localAt: expect.any(String),
    }]);
    expect(admin.emitted).toContainEqual(['userBanned', { success: true, userId: 202, mirror: 'queued' }]);
    expect(w.audits.filter((a) => a.action === 'BAN_USER')).toHaveLength(1);
    expect(w.audits.find((a) => a.action === 'BAN_USER')!.d).toMatchObject({ banSaved: true, reason: 'Chip dumping between two accounts', mirrorKey: 'mk-test', mirror: 'queued' });
  });

  it('step 9: a ban whose WRITE fails answers ban_not_saved and queues no mirror; the away entry was already disqualified (audited)', async () => {
    const { w, admin, TB } = awayBanWorld({}, { banUserDB: async () => false, isUserBanned: async () => false });
    await admin.handlers.banUser({ userId: 202, reason: 'Collusion at one table' });
    expect(admin.emitted).toContainEqual(['userBanned', { success: false, userId: 202, code: 'ban_not_saved', error: 'The ban was not saved. Try again.' }]);
    expect(admin.emitted.filter(([ev]: [string]) => ev === 'userBanned')).toHaveLength(1);
    expect(w.mirrorCalls).toEqual([]);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!).toMatchObject({ eliminated: true, disqualified: true });
    expect(TB.seats[2].state).toBe('empty');
    expect(w.audits).toContainEqual(expect.objectContaining({
      action: 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN', d: expect.objectContaining({ via: 'admin_ban', away: true, playerId: 'b2', disqualified: true, credited: 0 }),
    }));
    expect(w.audits).toContainEqual(expect.objectContaining({
      action: 'BAN_USER',
      d: { targetUserId: 202, seatedTournamentEntriesDisqualified: 0, awayTournamentEntriesDisqualified: 1, banSaved: false, reason: 'Collusion at one table', mirrorKey: null, mirror: null },
    }));
  });

  it('step 9: a bad id or a too-long reason is refused BEFORE any disqualification (no write, no mirror)', async () => {
    const writes: number[] = [];
    const { w, admin, TB } = awayBanWorld({}, { banUserDB: async (uid: number) => { writes.push(uid); return true; } });
    await admin.handlers.banUser({ userId: 0 } as any);
    await admin.handlers.banUser({ userId: 202, reason: 'x'.repeat(501) });
    expect(admin.emitted.filter(([ev]: [string]) => ev === 'userBanned').map(([, d]: [string, any]) => d.code)).toEqual(['invalid_user', 'reason_too_long']);
    expect(writes).toEqual([]);
    expect(w.mirrorCalls).toEqual([]);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
  });

  it('step 9: an IP ban reports banSaved and mirrors via ip_ban; its durable row keeps the IPs', async () => {
    const { w, admin } = awayBanWorld({}, { banUserDB: async () => true });
    await admin.handlers.adminIPBan({ userId: 202, reason: 'Ban evasion' });
    expect(admin.emitted.find(([ev]: [string]) => ev === 'adminIPBanResult')?.[1]).toMatchObject({ success: true, banSaved: true, mirror: 'queued', awayTournamentEntriesDisqualified: 1 });
    expect(w.mirrorCalls).toEqual([expect.objectContaining({ op: 'ban', via: 'ip_ban', localUserId: 202, masterUserId: 'm-b2', actorMasterId: 'm-admin', reason: 'Ban evasion' })]);
    expect(w.audits.find((a) => a.action === 'ADMIN_IP_BAN')!.d).toMatchObject({ targetUserId: 202, ips: expect.any(Array), banSaved: true, reason: 'Ban evasion', mirrorKey: 'mk-test', mirror: 'queued' });
  });

  it('CONTROL — the pre-P-k banUser (the DB flag only, no ban check on Return): his away entry stays in play and he Returns to it', async () => {
    const CALL = "      try { awayDisqualified = disqualifyAwayTournamentEntriesOnAdminRemoval(banAccount, 'admin_ban', auth.username); } catch (e: any) {\n";
    expect(P.banUser).toContain(CALL);
    const { w, admin, TB } = awayBanWorld({ banUser: P.banUser.replace(CALL, '      try { awayDisqualified = 0; } catch (e: any) {\n') }, {
      banUserDB: async () => true, isUserBanned: async () => false,
    });
    await admin.handlers.banUser({ userId: 202 });
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(await returnAgain(w)).toMatchObject({ success: true, tableId: 'TB', seatIndex: 2 });
  });

  it('kick naming a CASH table: his away tournament entry is left alone (the tournament of the table he was kicked from — none)', async () => {
    const { w, admin, TB } = awayBanWorld();
    await admin.handlers.adminKickPlayer({ userId: 202, tableId: 'CASH-9' } as any);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect(TB.seats[2].state).toBe('occupied');
    await admin.handlers.adminKickPlayer({ userId: 202, tableId: 'TB' } as any);   // naming his tournament's table
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(true);
  });

  it('away with chips in a LIVE pot: disqualified at once, his seat folded and left for the hand\'s end (no pot erased, stood up by the after-hand removal, which never credits a tournament table)', async () => {
    const { w, admin, TB, pendingSeatRemovalAfterHand } = awayBanWorld();
    // b2 is back on another socket, calls into a hand, then that socket drops (absent, chips in the pot).
    w.reservedSeats.delete(202);
    w.m.voluntarilyAbsentTournamentEntrants.clear();
    expect(TB.startNewHand()).toBe(true);
    for (let g = 0; g < 10 && TB.activeSeatIndex !== 2; g++) { const a = TB.activeSeatIndex; if (!TB.playerCall(a)) TB.playerCheck(a); }
    TB.playerCall(2);
    expect(TB.seats[2].totalInvestedThisHand).toBeGreaterThan(0);
    const total = w.chipsInPlay();
    await admin.handlers.adminIPBan({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.disqualified).toBe(true);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', folded: true });
    expect(w.chipsInPlay()).toBe(total);
    expect(w.credits).toEqual([]);
    expect([...pendingSeatRemovalAfterHand.get('TB')!.keys()]).toEqual([2]);
  });

  it('wiring: both admin handlers read the account BEFORE dropping his sockets and disqualify the away entries AFTER', () => {
    for (const [ev, via] of [['adminKickPlayer', 'admin_kick'], ['adminIPBan', 'admin_ip_ban']] as const) {
      const body = handlerSrc(ev, '\n  });\n');
      const acct = body.indexOf('await adminRemovalTargetAccount(targetUserId, socketsForUser(targetUserId))');
      const drop = body.indexOf('s.disconnect(true)');
      const dq = body.indexOf(`disqualifyAwayTournamentEntriesOnAdminRemoval(${ev === 'adminKickPlayer' ? 'kickAccount' : 'banAccount'}, '${via}', auth.username`);
      expect({ ev, order: acct > -1 && acct < drop && drop < dq }).toEqual({ ev, order: true });
    }
    // P-k (round 6): banUser reads the account, disqualifies every away entry, THEN writes the ban; the kick only a NAMED tournament's.
    const ban = handlerSrc('banUser', '\n  });\n');
    const bAcct = ban.indexOf('await adminRemovalTargetAccount(banTargetId, socketsForUser(banTargetId))');
    const bDq = ban.indexOf("disqualifyAwayTournamentEntriesOnAdminRemoval(banAccount, 'admin_ban', auth.username)");
    const bWrite = ban.indexOf('const banSaved = await banUserDB(banTargetId);');
    expect({ order: bAcct > -1 && bAcct < bDq && bDq < bWrite }).toEqual({ order: true });
    expect(handlerSrc('adminKickPlayer', '\n  });\n')).toContain("disqualifyAwayTournamentEntriesOnAdminRemoval(kickAccount, 'admin_kick', auth.username, target)");
  });
});

describe('round 5 (pe4 nit, RVX D1) — a leave whose own fold ends the hand and synchronously breaks the table tells the leaving socket the FINAL seat only', () => {
  /** TB: b0 (250, all-in), b1, b2 — b2 the only live session; b2 leaves on his turn after b1 called: his fold ends the hand, b0 busts, TB (2 alive) is broken into TA. */
  function leaveBreaks(over: Partial<typeof P> = {}) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const w = world({
        layout: { TA: field('a', 6, 5000, 100), TB: [
          { pid: 'b0', name: 'b0', stack: 250, uid: 200, master: 'm-b0' },
          { pid: 'b1', name: 'b1', stack: 5000, uid: 201, master: 'm-b1' },
          { pid: 'b2', name: 'b2', stack: 5000, uid: 202, master: 'm-b2' },
        ] },
        over, scope: persistenceScope(null),
      });
      const TB = w.tables.get('TB')!;
      TB.on('handResult', (d: any) => { void w.m.handleHandComplete('TB', d.results); });
      const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
      if (!TB.startNewHand()) continue;
      let left = false;
      for (let g = 0; g < 40 && TB.isHandInProgress() && !left; g++) {
        const a = TB.activeSeatIndex;
        if (a < 0) break;
        const st = TB.seats;
        if (a === 0) { if (!TB.playerAllIn(0)) TB.playerCall(0); continue; }
        if (a === 1) { if (!TB.playerCall(1)) TB.playerCheck(1); continue; }
        const toMatch = (TB as any).currentBetToMatch;
        if (st[0].allIn && st[1].currentBet === toMatch && (st[1] as any).lastAction !== 'none') {
          s.emitted.length = 0;
          w.m.handlePlayerLeave(s);
          left = true;
        } else if (!TB.playerCall(2)) TB.playerCheck(2);
      }
      if (!left) continue;
      const t = w.tm.getTournament(w.tid)!;
      if (!t.players.find((p) => p.playerId === 'b0')!.eliminated || t.tableIds.includes('TB')) continue;
      const seatOnTA = w.tables.get('TA')!.seats.findIndex((x) => x.state === 'occupied' && x.playerId === 'b2' && !x.eliminated);
      return { w, s, seatOnTA };
    }
    throw new Error('no deal produced the synchronous break in 80 attempts');
  }

  it('exactly ONE tournamentSeatKept, carrying the NEW seat on TA (where the reservation moved too)', () => {
    const { w, s, seatOnTA } = leaveBreaks();
    expect(seatOnTA).toBeGreaterThan(-1);
    expect(s.emitted.filter(([ev]: [string]) => ev === 'tournamentSeatKept').map(([, d]: [string, any]) => [d.tableId, d.seatIndex])).toEqual([['TA', seatOnTA]]);
    expect(w.reservedSeats.get(202)).toMatchObject({ tableId: 'TA', seatIndex: seatOnTA, voluntary: true });
  });

  it('CONTROL — round 4 (V4 told this socket during the keep; the keep then told the OLD seat): NEW then OLD (broken TB) — the stale one last', () => {
    const SKIP = '    if (keepingTournamentSeatOnLeave.has(sid)) continue;\n';
    const FINAL = 'socket.emit(\'tournamentSeatKept\', tournamentSeatKeptPayload(tournamentId, now.tableId, now.seatIndex, now.seat));';
    expect(P.seatKeep).toContain(SKIP);
    expect(P.seatKeep).toContain(FINAL);
    const { s, seatOnTA } = leaveBreaks({
      seatKeep: P.seatKeep.replace(SKIP, '').replace(FINAL, 'socket.emit(\'tournamentSeatKept\', tournamentSeatKeptPayload(tournamentId, session.tableId, session.seatIndex, seat));'),
    });
    expect(s.emitted.filter(([ev]: [string]) => ev === 'tournamentSeatKept').map(([, d]: [string, any]) => [d.tableId, d.seatIndex])).toEqual([['TA', seatOnTA], ['TB', 2]]);
  });
});

describe('P-l (round 6) — the hand-complete DB writes run SERIALLY again (round 5\'s parallel writes reverted: pool max 10, db-f1-micro); the bust check still follows all of them', () => {
  function twoWriters(over: Partial<typeof P> = {}) {
    const started: number[] = [];
    const holds = new Map<number, { p: Promise<void>; resolve: () => void }>([[201, deferred()], [202, deferred()]]);
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over,
      scope: { ...persistenceScope(null), mergeUserStats: async (uid: number) => { started.push(uid); await holds.get(uid)?.p; } },
    });
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    const TB = w.tables.get('TB')!;
    TB.seats[0].chipCount += TB.seats[3].chipCount;
    TB.seats[3].chipCount = 0;                                                 // b3 busted this hand
    (TB as any).currentPhase = GamePhase.HandComplete;
    const b3Out = () => w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b3')!.eliminated;
    return { w, started, holds, b3Out };
  }

  it('one player at a time: the second player\'s write starts only after the first resolves; the check (and so the next deal — V1 a) waits for both; b3 eliminated only after both', async () => {
    const { w, started, holds, b3Out } = twoWriters();
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    expect(started).toEqual([201]);                                           // serial: one connection at a time
    expect(b3Out()).toBe(false);
    expect(w.m.tournamentBustChecksPending.get('TB')?.size).toBe(1);          // the deal still waits (V1 a)
    holds.get(201)!.resolve();
    await flush();
    expect(started).toEqual([201, 202]);
    expect(b3Out()).toBe(false);                                              // 202 still writing
    holds.get(202)!.resolve();
    await done;
    expect(b3Out()).toBe(true);
    expect(w.m.tournamentBustChecksPending.has('TB')).toBe(false);
  });

  it('CONTROL — writes that do not wait for each other (round 5\'s shape: one pool connection per player at once) start together', async () => {
    const AWAIT = '            await mergeUserStats(authSession.userId, {';
    expect(P.handComplete).toContain(AWAIT);
    const { w, started, holds } = twoWriters({ handComplete: P.handComplete.replace(AWAIT, '            void mergeUserStats(authSession.userId, {') });
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    expect(started.sort()).toEqual([201, 202]);
    holds.get(201)!.resolve();
    holds.get(202)!.resolve();
    await done;
  });

  it('wiring: no parallel fan-out is left in handleHandComplete', () => {
    expect(P.handComplete).not.toContain('persistOne');
    expect(P.handComplete).not.toContain('Promise.all(persisting)');
    expect(P.handComplete).toContain('for (const [socketId, session] of playerSessions) {');
  });
});

// ===================== 2026-10-10 fourteenth pass (pe6 review, owner "fix all") — Z1 / Z2 / Z4 / Z5 =====================

describe('Z1 — a disconnect acts on its seat only while the seat is still its own AFTER the save await (pe6 RV6_F5)', () => {
  const GUARD = '          if (currentSession !== session || !seatStillHis || playedElsewhere) {\n';
  /**
   * Heads-up T1: b0 live on S-b0, b1 live on S1. S1 drops when it is NOT his
   * turn; its saveProgress is HELD. With `returnInWindow` his new socket S2
   * taps Return meanwhile. Then b0 acts, so it is b1's turn, and the save is
   * released.
   */
  async function dropDuringSave(returnInWindow: boolean, over: Partial<typeof P> = {}) {
    const hold = deferred();
    let holdSave = true;
    const saved: number[] = [];
    const scope = { ...persistenceScope(null), saveProgress: async (uid: number) => { saved.push(uid); if (holdSave) await hold.p; return true; } };
    const w = world({ layout: { T1: field('b', 2, 5000, 200) }, scope, over });
    const T1 = w.tables.get('T1')!;
    w.seatLive('S-b0', 'T1', 0, 200, 'm-b0');
    w.seatLive('S1', 'T1', 1, 201, 'm-b1');
    w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b1')!.socketId = 'S1';
    const s1 = w.wireSocket('S1');
    expect(T1.startNewHand()).toBe(true);
    if (T1.activeSeatIndex === 1) { if (!T1.playerCall(1)) T1.playerCheck(1); }
    expect(T1.activeSeatIndex).toBe(0);
    // socket.io 4.x: out of the namespace and connected=false BEFORE 'disconnect' fires.
    s1.connected = false;
    w.live.delete('S1');
    const disc = s1.handlers.disconnect();
    await flush();
    expect(saved).toEqual([201]);                                             // inside its save await
    const acks: any[] = [];
    if (returnInWindow) {
      const s2 = w.wireSocket('S2');
      w.authSessions.set('S2', { userId: 201, username: 'u201', masterUserId: 'm-b1' });
      await s2.handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
      await flush();
    }
    if (!T1.playerCall(0)) T1.playerCheck(0);                                  // b0 acts: b1's turn now
    expect(T1.activeSeatIndex).toBe(1);
    const at = { hand: T1.handNumber, phase: T1.currentPhase };
    const before = w.chipsInPlay();
    holdSave = false;
    hold.resolve();
    await disc;
    await flush();
    const r = w.reservedSeats.get(201);
    const s2s = w.playerSessions.get('S2');
    return {
      w, T1, ack: acks[0],
      s2Session: s2s ? { tableId: s2s.tableId, seatIndex: s2s.seatIndex } : null,
      stillHisTurn: T1.handNumber === at.hand && T1.currentPhase === at.phase && T1.activeSeatIndex === 1,
      reservation: r ? { tableId: r.tableId, seatIndex: r.seatIndex, handsRemaining: r.handsRemaining } : null,
      s1Left: !w.authSessions.has('S1') && !w.playerSessions.has('S1'),
      chipsKept: w.chipsInPlay() === before,
    };
  }

  it('his new socket Returns during the save await: the seat is NOT re-reserved and NOT acted for — still his turn, played by S2; S1\'s auth ends; logged', async () => {
    const x = await dropDuringSave(true);
    expect(x.ack).toMatchObject({ success: true, tableId: 'T1', seatIndex: 1 });
    expect(x.s2Session).toEqual({ tableId: 'T1', seatIndex: 1 });
    expect(x.stillHisTurn).toBe(true);
    expect(x.T1.seats[1].folded).toBe(false);
    expect(x.reservation).toBeNull();
    expect(x.s1Left).toBe(true);
    expect(x.chipsKept).toBe(true);
    expect(x.w.credits).toEqual([]);
    expect(x.w.logs.some((l) => l.includes('disconnect_session_replaced_during_save'))).toBe(true);
  });

  it('CONTROL — pre-Z1 (no re-check after the await): the seat S2 now plays is re-reserved and the server acts for it on its turn', async () => {
    expect(P.disconnect).toContain(GUARD);
    const x = await dropDuringSave(true, { disconnect: P.disconnect.replace(GUARD, '          if (false) {\n') });
    expect(x.s2Session).toEqual({ tableId: 'T1', seatIndex: 1 });
    expect(x.reservation).toEqual({ tableId: 'T1', seatIndex: 1, handsRemaining: 20 });   // re-reserved while S2 plays it
    // F46 (2026-10-21) — a dropped socket's turn is left to its clock (no act at the drop), so the
    // re-reservation no longer acts at once; the stray reservation above is the pre-Z1 defect.
    expect(x.stillHisTurn).toBe(true);
  });

  it('no Return in the window: the plain disconnect reserves the seat exactly as before (S1 session + auth end)', async () => {
    const x = await dropDuringSave(false);
    expect(x.reservation).toEqual({ tableId: 'T1', seatIndex: 1, handsRemaining: 20 });
    expect(x.s1Left).toBe(true);
    expect(x.stillHisTurn).toBe(true);                                        // F46 (2026-10-21): left to his turn clock, not acted for at the drop
    expect(x.T1.seats[1].folded).toBe(false);
    expect(x.chipsKept).toBe(true);
    expect(x.w.logs.some((l) => l.includes('disconnect_session_replaced_during_save'))).toBe(false);
  });
});

describe('Z2 — the FINAL bust tells the runner-up HIS place (2nd), never the winner\'s 1st (pe6 RV6_F2)', () => {
  const BUST_POS = 'const bustPosition = bustTp && bustTp.eliminated && bustTp.finishPosition > 0\n        ? bustTp.finishPosition : (result ? result.position : 0);';
  function recExceptIo(ref: { w?: ReturnType<typeof world> }) {
    const roomEmits: Array<{ room: string; ev: string; except: string[]; d: any }> = [];
    const io: any = {
      to: (room: string) => {
        const op: any = { ex: [] as string[] };
        op.except = (ids: string | string[]) => { op.ex = [...op.ex, ...(Array.isArray(ids) ? ids : [ids])]; return op; };
        op.emit = (ev: string, d: any) => roomEmits.push({ room, ev, except: op.ex, d });
        return op;
      },
      emit() {},
      sockets: { get sockets() { return ref.w!.live; } },
    };
    return { io, roomEmits };
  }
  /** Heads-up final: b1's stack busts, b0 wins. 'lobby' / 'watching': b1 tapped Back to Lobby (watching T1 or not); 'played': S-b1 plays the seat. */
  async function finalBust(mode: 'lobby' | 'watching' | 'played', over: Partial<typeof P> = {}) {
    const ref: { w?: ReturnType<typeof world> } = {};
    const x = recExceptIo(ref);
    const w = world({ layout: { T1: field('b', 2, 5000, 200) }, over, scope: { ...persistenceScope(null), io: x.io }, config: { prizePool: 1000 } });
    ref.w = w;
    const T1 = w.tables.get('T1')!;
    w.seatLive('S-b0', 'T1', 0, 200, 'm-b0');
    const s1 = w.seatLive('S-b1', 'T1', 1, 201, 'm-b1');
    w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b1')!.socketId = 'S-b1';
    if (mode !== 'played') w.m.handlePlayerLeave(s1);
    if (mode === 'watching') { w.spectators.set('T1', new Set(['S-b1'])); s1.join('table:T1'); }
    s1.emitted.length = 0;
    T1.seats[0].chipCount += T1.seats[1].chipCount;
    T1.seats[1].chipCount = 0;
    (T1 as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('T1', [{ seatIndex: 0, amount: 5000 }]);
    const t = w.tm.getTournament(w.tid)!;
    return {
      status: t.status,
      place: t.players.find((p) => p.playerId === 'b1')!.finishPosition,
      told: s1.emitted
        .filter(([ev]: [string]) => ['playerEliminated', 'eliminatedToSpectator', 'tournamentFinishedForEntrant'].includes(ev))
        .map(([ev, d]: [string, any]) => [ev, d.position]),
      roomCopies: x.roomEmits.filter((e) => e.ev === 'playerEliminated' && e.d.playerName === 'b1' && s1.rooms.has(e.room) && !e.except.includes('S-b1')).map((e) => e.d.position),   // F19 review fix-up: by name
    };
  }

  it('away in the lobby: his finished notice AND his elimination notice both say 2nd', async () => {
    const r = await finalBust('lobby');
    expect(r).toEqual({ status: 'finished', place: 2, told: [['tournamentFinishedForEntrant', 2], ['playerEliminated', 2]], roomCopies: [] });
  });

  it('away, watching his own table: ONE notice (the direct one), 2nd', async () => {
    const r = await finalBust('watching');
    expect(r).toEqual({ status: 'finished', place: 2, told: [['playerEliminated', 2]], roomCopies: [] });
  });

  it('the socket that PLAYED the seat: eliminatedToSpectator says 2nd too (the room copy, unchanged, also 2nd)', async () => {
    const r = await finalBust('played');
    expect(r).toEqual({ status: 'finished', place: 2, told: [['eliminatedToSpectator', 2]], roomCopies: [2] });
  });

  it('a bust that does NOT finish the tournament: unchanged (his place)', async () => {
    const w = world({ layout: { T1: field('b', 3, 5000, 200) }, scope: persistenceScope(null) });
    const T1 = w.tables.get('T1')!;
    w.seatLive('S-b0', 'T1', 0, 200, 'm-b0');
    const s2 = w.seatLive('S-b2', 'T1', 2, 202, 'm-b2');
    w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.socketId = 'S-b2';
    w.m.handlePlayerLeave(s2);
    s2.emitted.length = 0;
    T1.seats[0].chipCount += T1.seats[2].chipCount;
    T1.seats[2].chipCount = 0;
    (T1 as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('T1', [{ seatIndex: 0, amount: 5000 }]);
    expect(w.tm.getTournament(w.tid)!.status).toBe('running');
    expect(s2.emitted.filter(([ev]: [string]) => ev === 'playerEliminated').map(([, d]: [string, any]) => d.position)).toEqual([3]);
  });

  it('CONTROL — pre-Z2 (eliminatePlayer\'s result.position): the runner-up is told 1st — the WINNER\'s place', async () => {
    expect(P.helpers).toContain(BUST_POS);
    const over = { helpers: P.helpers.replace(BUST_POS, 'const bustPosition = result ? result.position : 0;') };
    expect((await finalBust('lobby', over)).told).toEqual([['tournamentFinishedForEntrant', 2], ['playerEliminated', 1]]);
    expect((await finalBust('played', over)).told).toEqual([['eliminatedToSpectator', 1]]);
  });
});

describe('Z4 — a Return WITHOUT tournamentId restores an ABSENT seat only; the P-c\'\' takeover needs a NAMED tournament (pe6 RV6_F3)', () => {
  const TAKE = '    const takeOver = wanted !== undefined;\n';
  /** Tab 1 PLAYS his tournament-A seat (TA) live; with `awayAtTX` his tournament-B seat (TX) is away. Tab 2 (same account) taps Return with `payload`. */
  async function twoTournaments(payload: (tidA: string, tidB: string | null) => unknown, awayAtTX: boolean, over: Partial<typeof P> = {}) {
    const w = world({ layout: { TA: field('a', 2, 5000, 100) }, scope: persistenceScope(null), over });
    let tid2: string | null = null;
    if (awayAtTX) {
      tid2 = w.tm.createTournament({ name: 'Second Cup', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: [{ sb: 100, bb: 200, ante: 0, duration: 600 }] } as any);
      w.tm.registerPlayer(tid2, 'x-me', 'a1', 'reg-x-me', 101);
      w.tm.registerPlayer(tid2, 'x-other', 'other', 'reg-x-other', 999);
      expect(w.tm.startTournament(tid2)).toBeTruthy();
      w.tm.setTableIds(tid2, ['TX']);
      const tx = new PokerTable({ tableId: 'TX', tableName: 'TX', smallBlind: 100, bigBlind: 200, minBuyIn: 5000, maxBuyIn: 50000, maxPlayers: 9 } as any);
      expect(tx.sitDown(0, 'a1', 5000, 'x-me', false, true)).toBe(true);
      expect(tx.sitDown(1, 'other', 5000, 'x-other', false, true)).toBe(true);
      w.tm.setPlayerTable(tid2, 'x-me', 'TX'); w.tm.setPlayerTable(tid2, 'x-other', 'TX');
      w.tables.set('TX', tx); w.tournamentTables.set('TX', tid2);
    }
    const tab1 = w.seatLive('S-tab1', 'TA', 1, 101, 'm-a1');
    const tab2 = w.wireSocket('S-tab2');
    w.authSessions.set('S-tab2', { userId: 101, username: 'u101', masterUserId: 'm-a1' });
    const acks: any[] = [];
    await tab2.handlers.returnToTournamentSeat(payload(w.tid, tid2), (r: unknown) => acks.push(r));
    await flush();
    return {
      ack: acks[0],
      tab1Plays: w.playerSessions.get('S-tab1')?.tableId ?? null,
      tab1Told: tab1.emitted.map(([ev]: [string]) => ev),
      tab2Plays: w.playerSessions.get('S-tab2')?.tableId ?? null,
      takeOvers: w.m.tournamentSeatKeep.returnTakeOvers,
    };
  }

  it('no tournamentId, an away seat at TX and a live one at TA (tab 1): he is put back on TX — tab 1 keeps playing TA, untouched', async () => {
    const r = await twoTournaments(() => ({}), true);
    expect(r.ack).toMatchObject({ success: true, tableId: 'TX', seatIndex: 0 });
    expect(r).toMatchObject({ tab1Plays: 'TA', tab1Told: [], tab2Plays: 'TX', takeOvers: 0 });
  });

  it('no tournamentId and NO away seat (his only seat is played by tab 1): no_tournament_seat — nothing guessed, tab 1 untouched', async () => {
    const r = await twoTournaments(() => ({}), false);
    expect(r.ack).toEqual({ success: false, code: 'no_tournament_seat', error: 'You have no seat waiting in a running tournament.' });
    expect(r).toMatchObject({ tab1Plays: 'TA', tab1Told: [], tab2Plays: null, takeOvers: 0 });
  });

  it('a NAMED tournament is unchanged (P-c\'\' latest connection wins): naming TA\'s tournament takes the seat from tab 1, which is told', async () => {
    const r = await twoTournaments((tidA) => ({ tournamentId: tidA }), true);
    expect(r.ack).toMatchObject({ success: true, tableId: 'TA', seatIndex: 1 });
    expect(r).toMatchObject({ tab1Plays: null, tab1Told: ['tournamentSeatTakenOver'], tab2Plays: 'TA', takeOvers: 1 });
  });

  it('CONTROL — round 6 (takeover with no tournamentId): tab 2 takes tab 1\'s LIVE TA seat while his TX seat stays away', async () => {
    expect(P.returnToTournament).toContain(TAKE);
    const over = { returnToTournament: P.returnToTournament.replace(TAKE, '    const takeOver = true;\n') };
    const r = await twoTournaments(() => ({}), true, over);
    expect(r).toMatchObject({ tab1Plays: null, tab1Told: ['tournamentSeatTakenOver'], tab2Plays: 'TA', takeOvers: 1 });
  });
});

describe('Z5 — banUser on an entrant whose live socket PLAYS his tournament seat disqualifies that entry too (as IP-ban does): audited, never credited, never paid', () => {
  const SEATED = "        try { if (leaveTournamentSeatOnAdminRemoval(s, 'admin_ban', auth.username, undefined, true)) seatedDisqualified++; } catch (e: any) {\n";
  /** b2 plays TB seat 2 on his live socket S-b2; with `withCashSeat` his second socket S-c sits at a CASH table. The admin socket has the REAL handler. */
  function seatedBanWorld(over: Partial<typeof P> = {}, withCashSeat = false) {
    const ref: { w?: ReturnType<typeof world> } = {};
    const banned = new Set<number>();
    const w = world({
      layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, over,
      scope: {
        isUserAdmin: async (uid: number) => uid === 1,
        onlineAdminGate: async (a: any) => (a && a.userId === 1 ? { allowed: true, reason: 'site_admin' } : { allowed: false, reason: a ? 'not_site_admin' : 'not_signed_in' }),
        socketsForUser: (uid: number) => [...ref.w!.authSessions].filter(([, a]) => a.userId === uid).map(([sid]) => sid),
        banUserDB: async (uid: number) => { banned.add(uid); return true; },
        isUserBanned: async (uid: number) => banned.has(uid),
      },
    });
    ref.w = w;
    const s = w.seatLive('S-b2', 'TB', 2, 202, 'm-b2');
    let cash: PokerTable | null = null;
    if (withCashSeat) {
      cash = new PokerTable({ tableId: 'CASH-1', tableName: 'CASH-1', smallBlind: 10, bigBlind: 20, minBuyIn: 400, maxBuyIn: 4000, maxPlayers: 9 } as any);
      expect(cash.sitDown(0, 'b2', 3000, 'user_202', false, true)).toBe(true);
      expect(cash.sitDown(1, 'zed', 3000, 'user_900', false, true)).toBe(true);
      w.tables.set('CASH-1', cash);
      w.mkSocket('S-c');
      w.authSessions.set('S-c', { userId: 202, username: 'u202', masterUserId: 'm-b2' });
      w.playerSessions.set('S-c', { socketId: 'S-c', tableId: 'CASH-1', seatIndex: 0, playerName: 'b2', playerId: 'user_202', sittingOut: false });
    }
    w.mkSocket('S-admin');
    w.authSessions.set('S-admin', { userId: 1, username: 'the.admin' });
    const admin = w.wireSocket('S-admin');
    return { w, s, admin, TB: w.tables.get('TB')!, banned, cash };
  }

  it('his seat is disqualified (no prize), stood up, its 5000 NEVER credited (audited); BAN_USER counts it; his socket is not kicked; a later Return is refused', async () => {
    const { w, s, admin, TB, banned } = seatedBanWorld();
    const before = w.chipsInPlay();
    await admin.handlers.banUser({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!).toMatchObject({ eliminated: true, disqualified: true });
    expect(TB.seats[2].state).toBe('empty');
    expect(w.playerSessions.has('S-b2')).toBe(false);
    expect(w.credits).toEqual([]);
    expect(w.chipsInPlay()).toBe(before - 5000);
    expect(w.audits).toContainEqual(expect.objectContaining({
      actor: 'the.admin', action: 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN',
      d: expect.objectContaining({ via: 'admin_ban', playerId: 'b2', targetUserId: 202, disqualified: true, credited: 0 }),
    }));
    expect(w.audits.find((a) => a.action === 'TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN')!.d.away).toBeUndefined();
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'TOURNAMENT_STACK_NOT_CASHED', d: expect.objectContaining({ userId: 202, amount: 5000 }) }));
    expect(w.audits).toContainEqual(expect.objectContaining({
      action: 'BAN_USER',
      d: { targetUserId: 202, seatedTournamentEntriesDisqualified: 1, awayTournamentEntriesDisqualified: 0, banSaved: true, reason: NO_REASON_TEXT, mirrorKey: 'mk-test', mirror: 'queued' },
    }));
    expect(w.m.tournamentHandStartSafety).toMatchObject({ adminRemovalsDisqualified: 1, adminRemovalsAwayDisqualified: 0 });
    expect(banned.has(202)).toBe(true);
    expect(s.connected).toBe(true);
    expect(s.emitted.map(([ev]: [string]) => ev)).not.toContain('kickedByAdmin');
    const acks: any[] = [];
    await w.wireSocket('S-b2').handlers.returnToTournamentSeat({ tournamentId: w.tid }, (r: unknown) => acks.push(r));
    expect(acks[0]).toMatchObject({ success: false, code: 'player_suspended' });
  });

  it('CONTROL — round 6 (away entries only): his played seat is untouched; once he leaves it the seat is kept in play and he is never disqualified — he can still finish in the money', async () => {
    expect(P.banUser).toContain(SEATED);
    const { w, s, admin, TB } = seatedBanWorld({ banUser: P.banUser.replace(SEATED, '        try { void s; } catch (e: any) {\n') });
    await admin.handlers.banUser({ userId: 202 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.eliminated).toBe(false);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    w.m.handlePlayerLeave(s);                                                 // Back to Lobby: kept absent, in play
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', chipCount: 5000 });
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b2')!.disqualified).toBeUndefined();
  });

  it('only a LIVE tournament seat: his CASH seat on another socket is left exactly as it was (never stood up, never credited; banUser never kicks)', async () => {
    const { w, admin, TB, cash } = seatedBanWorld({}, true);
    await admin.handlers.banUser({ userId: 202 });
    expect(TB.seats[2].state).toBe('empty');                                  // the tournament seat: disqualified
    expect(cash!.seats[0]).toMatchObject({ state: 'occupied', chipCount: 3000 });
    expect(w.playerSessions.get('S-c')).toMatchObject({ tableId: 'CASH-1', seatIndex: 0 });
    expect(w.credits).toEqual([]);
    expect(w.audits).toContainEqual(expect.objectContaining({ action: 'BAN_USER', d: expect.objectContaining({ seatedTournamentEntriesDisqualified: 1 }) }));
  });

  it('wiring: banUser reads the account, then disqualifies the seats his sockets play, then the away entries, THEN writes the ban', () => {
    const ban = handlerSrc('banUser', '\n  });\n');
    const acct = ban.indexOf('await adminRemovalTargetAccount(banTargetId, socketsForUser(banTargetId))');
    const seated = ban.indexOf("leaveTournamentSeatOnAdminRemoval(s, 'admin_ban', auth.username, undefined, true)");
    const away = ban.indexOf("disqualifyAwayTournamentEntriesOnAdminRemoval(banAccount, 'admin_ban', auth.username)");
    const write = ban.indexOf('const banSaved = await banUserDB(banTargetId);');
    expect({ order: acct > -1 && acct < seated && seated < away && away < write }).toEqual({ order: true });
    expect(ban).not.toContain('s.disconnect(');
  });
});

// ═══════════════════════════════════════════════ gameplay S8 (2026-10-21) ══
const S8_RANKS: Record<string, number> = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 };
const S8_SUITS: Record<string, number> = { h: 0, d: 1, c: 2, s: 3 };
const s8Cards = (s: string): any[] => s.trim().split(/\s+/).map((t) => ({ rank: S8_RANKS[t[0]], suit: S8_SUITS[t[1]] }));
/** Fix the hole cards of the given seats and the board (burn, flop, burn, turn, burn, river). */
function s8Rig(t: PokerTable, holes: Record<number, string>, board: string): void {
  const used = new Set<number>();
  for (const [i, h] of Object.entries(holes)) {
    t.seats[Number(i)].holeCards = s8Cards(h);
    for (const c of s8Cards(h)) used.add(c.suit * 16 + c.rank);
  }
  const b = s8Cards(board);
  for (const c of b) used.add(c.suit * 16 + c.rank);
  const rest: any[] = [];
  for (let suit = 0; suit < 4; suit++) for (let rank = 2; rank <= 14; rank++) if (!used.has(suit * 16 + rank)) rest.push({ suit, rank });
  const deck = (t as any).deck;
  deck.cards = [rest[0], b[0], b[1], b[2], rest[1], b[3], rest[2], b[4], ...rest.slice(3)];
  deck.currentIndex = 0;
}

describe('F92 — a bounty goes to the winner of the pot that took the busted player\'s last chips', () => {
  const NEW_ELIM = 'check?.eliminatorBySeat?.get(i) ?? ';
  /** A 300 / B 500 / C 1000, everyone all-in on a real hand (rigged), bounty 200; its handResult through the real hand-complete + bust check. */
  async function allIn(holes: Record<number, string>, board: string, over: Partial<typeof P> = {}) {
    const w = world({
      layout: { TA: [{ pid: 'A', name: 'A', stack: 300, uid: 100 }, { pid: 'B', name: 'B', stack: 500, uid: 101 }, { pid: 'C', name: 'C', stack: 1000, uid: 102 }] },
      scope: persistenceScope(null), config: { isBounty: true, bountyAmount: 200 }, over,
    });
    const elim = eliminations(w);
    const TA = w.tables.get('TA')!;
    expect(TA.startNewHand()).toBe(true);
    s8Rig(TA, holes, board);
    let results: any[] = [];
    TA.once('handResult', (d: any) => { results = d.results; });
    for (let g = 0; g < 40 && TA.isHandInProgress(); g++) {
      const a = TA.activeSeatIndex;
      if (a < 0) break;
      if (!TA.playerAllIn(a) && !TA.playerCall(a)) TA.playerCheck(a);
    }
    expect(TA.isHandInProgress()).toBe(false);
    await w.m.handleHandComplete('TA', results);
    await flush();
    const t = w.tm.getTournament(w.tid)!;
    const bounties = Object.fromEntries(t.players.map((p) => [p.playerId, p.bountyEarnings]));
    return { w, elim, results: results.map((r) => [r.potName, r.seatIndex, r.amount]), bounties, stacks: [0, 1, 2].map((i) => TA.seats[i].chipCount) };
  }

  it('the SHORT all-in wins the main pot, C wins side pot 1 and busts B: C knocked B out (+200 on his stack), not A', async () => {
    expect(P.helpers).toContain(NEW_ELIM);
    const r = await allIn({ 0: 'Ah Ad', 1: 'Qh Qd', 2: 'Kh Kd' }, '2c 7d 9s 3h 4c');
    expect(r.results).toEqual([['Main Pot', 0, 900], ['Side Pot 1', 2, 400]]);
    expect(r.elim).toEqual([{ playerId: 'B', eliminatorId: 'C' }]);
    expect(r.bounties).toEqual({ A: 0, B: 0, C: 200 });
    expect(r.stacks).toEqual([900, 0, 1100]);
  });

  it('a SPLIT main pot (A and C tie) and C alone wins side pot 1: the bust is C\'s', async () => {
    const r = await allIn({ 0: 'Ah Kd', 1: 'Qh Td', 2: 'As Kc' }, '2c 7d 9s 3h 5c');
    expect(r.elim).toEqual([{ playerId: 'B', eliminatorId: 'C' }]);
    expect(r.bounties).toEqual({ A: 0, B: 0, C: 200 });
  });

  it('CONTROL — the k-th bust paired with the k-th pot RESULT (pre-F92): A gets B\'s bounty although C won his chips', async () => {
    const r = await allIn({ 0: 'Ah Ad', 1: 'Qh Qd', 2: 'Kh Kd' }, '2c 7d 9s 3h 4c', { helpers: P.helpers.replace(NEW_ELIM, '') });
    expect(r.elim).toEqual([{ playerId: 'B', eliminatorId: 'A' }]);
    expect(r.bounties).toEqual({ A: 200, B: 0, C: 0 });
    expect(r.stacks).toEqual([1100, 0, 900]);
  });

  it('a synthetic hand result with no pot record (no eliminatorBySeat entry) keeps the positional pairing', async () => {
    const w = world({ layout: { TA: field('a', 3, 5000, 100) }, scope: persistenceScope(null) });
    const elim = eliminations(w);
    const TA = w.tables.get('TA')!;
    TA.seats[0].chipCount += TA.seats[1].chipCount;
    TA.seats[1].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
    expect(elim).toEqual([{ playerId: 'a1', eliminatorId: 'a0' }]);
  });
});

/** The REAL broadcastGameState (+ F98's dead-seat test), recording what each socket is sent. */
function realBroadcastS8(w: ReturnType<typeof world>, deadSeatTest?: () => boolean) {
  const got: Array<{ sid: string; tableId: string; yourSeat: number; isSpectator?: boolean }> = [];
  const code = (deadSeatTest ? '' : fnSrc('function watchesFromDeadTournamentSeat(')) + fnSrc('function broadcastGameState(');
  const { exports } = load(code, {
    tableManager: { getTable: (id: string) => w.tables.get(id) },
    playerSessions: w.playerSessions, multiTableSessions: w.multiTableSessions, spectators: w.spectators, reservedSeats: w.reservedSeats,
    io: { to: () => ({ emit() {} }), sockets: { sockets: w.live } }, isTournamentTable: w.m.isTournamentTable,
    ...(deadSeatTest ? { watchesFromDeadTournamentSeat: deadSeatTest } : {}),
    getGameStateForPlayer: (t: PokerTable, seat: number) => ({ tableId: t.config.tableId, yourSeat: seat }),
    emitGameState: (sock: any, state: any) => got.push({ sid: sock.id, tableId: state.tableId, yourSeat: state.yourSeat, ...(state.isSpectator ? { isSpectator: true } : {}) }),
    DrawPhases: [], isHandStoreReady: () => false, console: { log() {}, warn() {}, error() {} },
  }, '{ broadcastGameState }');
  return { bc: exports.broadcastGameState as (id: string) => void, got };
}

/** TA 6 / TB 5: a5 PLAYS TA on S-a5 and busts there (eliminatedToSpectator: TA's spectator, his DEAD seat's session kept). */
async function bustA5Live(over: Partial<typeof P> = {}, scope: Record<string, unknown> = {}) {
  const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: { ...persistenceScope(null), ...scope }, over });
  const TA = w.tables.get('TA')!;
  const s5 = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
  TA.seats[0].chipCount += TA.seats[5].chipCount;
  TA.seats[5].chipCount = 0;
  (TA as any).currentPhase = GamePhase.HandComplete;
  await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
  await flush();
  expect(s5.emitted.map(([ev]: [string]) => ev)).toContain('eliminatedToSpectator');
  expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
  expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 5 });
  return { w, s5, TA };
}

describe('F98 — a busted player watching his own table gets ONLY the spectator view (one view per socket)', () => {
  it('every broadcast: one spectator frame for S-a5 (no dead-seat frame), and he stays TA\'s spectator', async () => {
    const { w } = await bustA5Live();
    const { bc, got } = realBroadcastS8(w);
    bc('TA');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a5')).toEqual([
      { sid: 'S-a5', tableId: 'TA', yourSeat: -1, isSpectator: true }, { sid: 'S-a5', tableId: 'TA', yourSeat: -1, isSpectator: true },
    ]);
    expect(w.spectators.get('TA')?.has('S-a5')).toBe(true);
    expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 5 });   // kept (chat, nameplate, disconnect)
    // A LIVE seat is untouched: a0 still gets his own seat's view.
    w.seatLive('S-a0', 'TA', 0, 100, 'm-a0');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a0')).toEqual([{ sid: 'S-a0', tableId: 'TA', yourSeat: 0 }]);
  });

  it('CONTROL — pre-F98 (no dead-seat test): the dead seat\'s player view, and the F155 choke drops him from the spectators (no spectator view at all)', async () => {
    const { w } = await bustA5Live();
    const { bc, got } = realBroadcastS8(w, () => false);
    bc('TA');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a5')).toEqual([{ sid: 'S-a5', tableId: 'TA', yourSeat: 5 }, { sid: 'S-a5', tableId: 'TA', yourSeat: 5 }]);
    expect(w.spectators.get('TA')?.has('S-a5') ?? false).toBe(false);
  });

  it('a resync (requestState) answers him with the spectator view, never the dead seat\'s', async () => {
    const { w } = await bustA5Live();
    const frames: any[] = [];
    const run = (deadSeatTest?: () => boolean) => {
      const code = `${deadSeatTest ? '' : fnSrc('function watchesFromDeadTournamentSeat(')}\nfunction wire(socket) {\n${SEAT_SESSION_FOR_SRC}\n  ${handlerSrc('requestState', '\n  });\n')}\n}`;
      const { exports } = load(code, {
        tableManager: { getTable: (id: string) => w.tables.get(id) }, playerSessions: w.playerSessions, multiTableSessions: w.multiTableSessions,
        spectators: w.spectators, isTournamentTable: w.m.isTournamentTable, ...(deadSeatTest ? { watchesFromDeadTournamentSeat: deadSeatTest } : {}),
        getGameStateForPlayer: (t: PokerTable, seat: number) => ({ tableId: t.config.tableId, yourSeat: seat }),
        emitGameState: (_s: any, state: any) => frames.push(state), console: { log() {}, warn() {}, error() {} },
      }, '{ wire }');
      const sock: any = { id: 'S-a5', handlers: {}, on: (ev: string, fn: any) => { sock.handlers[ev] = fn; }, emit() {}, join() {}, leave() {} };
      exports.wire(sock);
      sock.handlers.requestState();
    };
    run();
    run(() => false);
    expect(frames.map((f) => [f.yourSeat, !!f.isSpectator])).toEqual([[-1, true], [5, false]]);   // fixed, then the pre-F98 control
  });
});

describe('G186 — a broken table\'s watchers (busted players, lobby spectators) move to a live table', () => {
  const REHOME = '    rehomeBrokenTableWatchers(tournamentId, breakTableId);\n';
  /** a5 busts live on TA (watching it), a lobby socket watches TA, then a4 busts: 9 alive → TA (4 left) broken into TB. */
  async function breakWithWatchers(over: Partial<typeof P> = {}) {
    const frames: Array<{ sid: string; state: any }> = [];
    const { w, s5, TA } = await bustA5Live(over, { emitGameState: (sock: any, state: any) => frames.push({ sid: sock.id, state }) });
    const watch = w.mkSocket('S-watch');
    w.spectators.get('TA')!.add('S-watch');
    watch.join('table:TA');
    TA.seats[0].chipCount += TA.seats[4].chipCount;
    TA.seats[4].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    s5.emitted.length = 0;
    watch.emitted.length = 0;
    frames.length = 0;
    jest.advanceTimersByTime(6000);
    return { w, s5, watch, frames };
  }

  it('5s later: both watch TB (spectator set, room, a FULL spectator state, spectatingTournament); a5\'s dead-seat session ended; TA removed', async () => {
    const { w, s5, watch, frames } = await breakWithWatchers();
    expect(w.tables.has('TA')).toBe(false);
    expect(w.spectators.has('TA')).toBe(false);
    expect([...(w.spectators.get('TB') || [])].sort()).toEqual(['S-a5', 'S-watch']);
    expect(w.playerSessions.has('S-a5')).toBe(false);
    expect([...s5.rooms]).toEqual(['table:TB']);
    expect([...watch.rooms]).toEqual(['table:TB']);
    for (const s of [s5, watch]) {
      expect(s.emitted.filter(([ev]: [string]) => ev === 'spectatingTournament').map(([, d]: [string, any]) => d))
        .toEqual([expect.objectContaining({ tournamentId: w.tid, tableId: 'TB', tableIds: ['TB'] })]);
    }
    expect(frames.map((f) => [f.sid, f.state.isSpectator, f.state.tournamentTableIds])).toEqual([['S-a5', true, ['TB']], ['S-watch', true, ['TB']]]);
    expect(w.m.tableViewDetaches.deadSeatSessionsEnded).toBeGreaterThanOrEqual(1);
  });

  it('CONTROL — pre-G186 (no re-home): both are left on the removed table — its spectators, its room, a5\'s dead session pointing at it; nothing is sent', async () => {
    const { w, s5, watch } = await breakWithWatchers({ rebalance: P.rebalance.replace(REHOME, '') });
    expect(w.tables.has('TA')).toBe(false);
    expect([...(w.spectators.get('TA') || [])].sort()).toEqual(['S-a5', 'S-watch']);
    expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA' });
    expect([...s5.rooms]).toEqual(['table:TA']);
    expect(s5.emitted).toEqual([]);
    expect(watch.emitted).toEqual([]);
  });

  it('wiring: the re-home runs in the break\'s removal timer, before the table is removed', () => {
    expect(P.rebalance).toContain(REHOME);
    expect(P.rebalance.indexOf(REHOME)).toBeLessThan(P.rebalance.indexOf('    tableManager.removeTable(breakTableId);'));
    expect(P.rebalance.indexOf(REHOME)).toBeGreaterThan(P.rebalance.indexOf('noteBrokenTournamentTable(breakTableId, tournamentId);'));
  });
});

describe('S8 fix-up (F98 / F160) — Back to Lobby (stopSpectating) from his busted table ends the dead-seat session: that seat\'s frames stop', () => {
  const STOP_END = "    endDeadTournamentSeatSession(socket, 'stopSpectating');\n";
  /** a5 busts live on TA (TA's spectator, dead-seat session kept), then taps Back to Lobby: the real 'stopSpectating'. */
  async function backToLobby(over: Partial<typeof P> = {}) {
    const { w, s5, TA } = await bustA5Live(over);
    w.wireSocket('S-a5').handlers.stopSpectating();
    return { w, s5, TA };
  }

  it('his dead-seat session ends with the spectating (no room, no spectator set); broadcasts send that lobby socket NOTHING; the seat is untouched', async () => {
    expect(P.stopSpectating).toContain(STOP_END);
    const { w, s5, TA } = await backToLobby();
    expect(w.playerSessions.has('S-a5')).toBe(false);
    expect(w.spectators.get('TA')?.has('S-a5') ?? false).toBe(false);
    expect([...s5.rooms]).toEqual([]);
    expect(s5.emitted.filter(([ev]: [string]) => ev === 'gameState').map(([, d]: [string, any]) => d.state)).toEqual([null]);
    const { bc, got } = realBroadcastS8(w);
    bc('TA');
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a5')).toEqual([]);
    expect(TA.seats[5]).toMatchObject({ state: 'occupied', eliminated: true, chipCount: 0, playerId: 'a5' });
    expect(w.m.tableViewDetaches.deadSeatSessionsEndedSilently).toBe(1);
  });

  it('CONTROL — the pre-fix stopSpectating (spectator set + room only): the lobby socket keeps getting his DEAD seat\'s player view on every broadcast', async () => {
    const { w, s5 } = await backToLobby({ stopSpectating: P.stopSpectating.replace(STOP_END, '') });
    expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 5 });
    expect([...s5.rooms]).toEqual([]);
    const { bc, got } = realBroadcastS8(w);
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a5')).toEqual([{ sid: 'S-a5', tableId: 'TA', yourSeat: 5 }]);
  });

  it('a LIVE seat is never ended by stopSpectating: a0 keeps his session, his room and his own seat\'s view', async () => {
    const { w } = await bustA5Live();
    const s0 = w.seatLive('S-a0', 'TA', 0, 100, 'm-a0');
    w.wireSocket('S-a0').handlers.stopSpectating();
    expect(w.playerSessions.get('S-a0')).toMatchObject({ tableId: 'TA', seatIndex: 0 });
    expect(s0.rooms.has('table:TA')).toBe(true);
    const { bc, got } = realBroadcastS8(w);
    bc('TA');
    expect(got.filter((g) => g.sid === 'S-a0')).toEqual([{ sid: 'S-a0', tableId: 'TA', yourSeat: 0 }]);
    expect(w.m.tableViewDetaches.deadSeatSessionsEndedSilently).toBe(0);
  });
});

describe('S8 fix-up (G186) — a break re-homes only sockets WATCHING the broken table: a lobby socket\'s dead-seat session just ends', () => {
  const WATCH_TEST = 'if (liveSeatHere || !watching || socketHoldsPlayerSessionElsewhere(sid, breakTableId)) {';
  const PRE_WATCH_TEST = 'if (liveSeatHere || socketHoldsPlayerSessionElsewhere(sid, breakTableId)) {';
  /**
   * a5 busts live on TA, then leaves the table view (`how`): 'old' = exactly what the pre-fix
   * stopSpectating did (spectator set + room only — the dead-seat session kept), 'real' = the
   * real handler. Then a4 busts: TA (4 left) is broken into TB; 6s later the re-home runs.
   */
  async function lobbyThenBreak(how: 'old' | 'real', over: Partial<typeof P> = {}) {
    const frames: Array<{ sid: string; state: any }> = [];
    const { w, s5, TA } = await bustA5Live(over, { emitGameState: (sock: any, state: any) => frames.push({ sid: sock.id, state }) });
    if (how === 'old') {
      w.spectators.get('TA')!.delete('S-a5');
      s5.leave('table:TA');
      expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 5 });
    } else {
      w.wireSocket('S-a5').handlers.stopSpectating();
    }
    TA.seats[0].chipCount += TA.seats[4].chipCount;
    TA.seats[4].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    s5.emitted.length = 0;
    frames.length = 0;
    jest.advanceTimersByTime(6000);
    expect(w.tables.has('TA')).toBe(false);
    return { w, s5, frames };
  }

  it('a dead-seat session left on a lobby socket: the break ends it SILENTLY — not TB\'s spectator, in no room, no spectatingTournament / tableClosed / frame', async () => {
    expect(P.helpers).toContain(WATCH_TEST);
    const { w, s5, frames } = await lobbyThenBreak('old');
    expect(w.spectators.get('TB')?.has('S-a5') ?? false).toBe(false);
    expect([...s5.rooms]).toEqual([]);
    expect(s5.emitted).toEqual([]);
    expect(frames.filter((f) => f.sid === 'S-a5')).toEqual([]);
    expect(w.playerSessions.has('S-a5')).toBe(false);
    expect(w.m.tableViewDetaches.deadSeatSessionsEndedSilently).toBe(1);
  });

  it('CONTROL — the pre-fix re-home (every dead-seat session is a watcher): the lobby socket is made TB\'s spectator, joins its room, gets its frame and spectatingTournament', async () => {
    const { w, s5, frames } = await lobbyThenBreak('old', { helpers: P.helpers.replace(WATCH_TEST, PRE_WATCH_TEST) });
    expect(w.spectators.get('TB')?.has('S-a5')).toBe(true);
    expect([...s5.rooms]).toEqual(['table:TB']);
    expect(s5.emitted.map(([ev]: [string]) => ev)).toEqual(['spectatingTournament']);
    expect(frames.filter((f) => f.sid === 'S-a5').map((f) => f.state.isSpectator)).toEqual([true]);
  });

  it('end to end (the real stopSpectating, then the break): nothing of TB reaches the lobby socket', async () => {
    const { w, s5, frames } = await lobbyThenBreak('real');
    expect(w.spectators.get('TB')?.has('S-a5') ?? false).toBe(false);
    expect([...s5.rooms]).toEqual([]);
    expect(s5.emitted).toEqual([]);
    expect(frames.filter((f) => f.sid === 'S-a5')).toEqual([]);
    expect(w.playerSessions.has('S-a5')).toBe(false);
  });

  it('a busted seat whose socket also plays an EXTRA table elsewhere (P-e: never a spectator): the break ends its dead session and leaves the broken room — never TB\'s spectator', async () => {
    const frames: Array<{ sid: string; state: any }> = [];
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) }, scope: { ...persistenceScope(null), emitGameState: (sock: any, state: any) => frames.push({ sid: sock.id, state }) } });
    const TA = w.tables.get('TA')!;
    const s5 = w.seatLive('S-a5', 'TA', 5, 105, 'm-a5');
    w.multiTableSessions.set('S-a5', [{ socketId: 'S-a5', tableId: 'TX', seatIndex: 0, playerName: 'a5', playerId: 'a5' }]);
    s5.join('table:TX');
    for (const [busted, cleared] of [[5, true], [4, false]] as Array<[number, boolean]>) {
      TA.seats[0].chipCount += TA.seats[busted].chipCount;
      TA.seats[busted].chipCount = 0;
      (TA as any).currentPhase = GamePhase.HandComplete;
      await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 5000 }]);
      await flush();
      if (cleared) {
        expect(s5.emitted.map(([ev]: [string]) => ev)).not.toContain('eliminatedToSpectator');   // P-e: seated elsewhere
        expect(w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TA', seatIndex: 5 });
      }
    }
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TB']);
    s5.emitted.length = 0;
    jest.advanceTimersByTime(6000);
    expect(w.playerSessions.has('S-a5')).toBe(false);
    expect([...s5.rooms]).toEqual(['table:TX']);                                     // his extra table's room is kept
    expect(w.multiTableSessions.get('S-a5')).toEqual([expect.objectContaining({ tableId: 'TX' })]);
    expect(w.spectators.get('TB')?.has('S-a5') ?? false).toBe(false);
    expect(s5.emitted).toEqual([]);
    expect(frames.filter((f) => f.sid === 'S-a5')).toEqual([]);
  });
});

describe('F99 — a busted human leaving a tournament table with bots never strips them (end to end)', () => {
  it('a0 busts on TA (4 bots alive), then leaves: the bots stay seated with their stacks, as TournamentManager counts them', async () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100) }, scope: persistenceScope(null) });
    const TA = w.tables.get('TA')!;
    for (let i = 1; i <= 4; i++) TA.seats[i].isAI = true;                    // the admin's simulated tournament: bots are entrants
    const s0 = w.seatLive('S-a0', 'TA', 0, 100, 'm-a0');
    TA.seats[1].chipCount += TA.seats[0].chipCount;
    TA.seats[0].chipCount = 0;
    (TA as any).currentPhase = GamePhase.HandComplete;
    await w.m.handleHandComplete('TA', [{ seatIndex: 1, amount: 5000 }]);
    await flush();
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'a0')!.eliminated).toBe(true);
    w.m.handlePlayerLeave(s0);
    // Old: [] — every bot stood up while 4 entrants stayed alive on TA.
    expect(TA.seats.filter((s) => s.state === 'occupied' && s.isAI).map((s) => [s.playerId, s.chipCount]))
      .toEqual([['a1', 10000], ['a2', 5000], ['a3', 5000], ['a4', 5000]]);
    expect(w.tm.getAliveCount(w.tid)).toBe(4);
  });
});

// ───────────── 2026-10-22 (owner: "Build it for Sunday") — qualifier OVERFLOW tables ─────────────
describe('2026-10-22 (owner: "Build it for Sunday") — a qualifier OVERFLOW table: fed from the fullest table, broken back when room appears, dealt once two are alive', () => {
  /** Every entrant seated at `tables` (default: all) on a live socket signed in as HIM (his own userId), except `skip`. */
  function seatAllLive(w: ReturnType<typeof world>, skip: string[] = []) {
    const players = w.tm.getTournament(w.tid)!.players;
    for (const [id, t] of w.tables) {
      t.seats.forEach((s, i) => {
        if (s.state !== 'occupied' || s.eliminated || skip.includes(s.playerId)) return;
        const tp = players.find((p) => p.playerId === s.playerId)!;
        w.seatLive(`S-${s.playerId}`, id, i, tp.userId!, `m-${s.playerId}`);
      });
    }
  }
  /**
   * TA 9 / TB 9 (every seat alive) + TL, the OVERFLOW table a late entrant
   * opened: l0 alone there, never dealt (WaitingForPlayers). Everyone on a live
   * socket unless listed in `absent`.
   */
  function lone(o: {
    layout?: Record<string, Entrant[]>; absent?: string[]; over?: Partial<typeof P>; scope?: Record<string, unknown>;
    config?: Record<string, unknown>; seatCaps?: Record<string, number>; overflow?: boolean;
  } = {}) {
    const sitOutTracker = new Map<string, Set<number>>();
    const pendingSeatRemovalAfterHand = new Map<string, Map<number, any>>();
    const w = world({
      layout: o.layout ?? { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) },
      over: o.over, config: o.config, scope: { sitOutTracker, pendingSeatRemovalAfterHand, ...(o.scope || {}) },
    });
    for (const [id, cap] of Object.entries(o.seatCaps || {})) w.tables.get(id)!.maxOccupiableSeats = cap;
    if (o.overflow !== false) w.m.qualifierOverflowTables.set('TL', w.tid);
    seatAllLive(w, o.absent);
    return { w, sitOutTracker, pendingSeatRemovalAfterHand, TA: w.tables.get('TA')!, TB: w.tables.get('TB')!, TL: w.tables.get('TL')! };
  }
  /** One real hand on `t` (dealer seat 0, small blind 1, big blind 2 on a fresh table), folded to its end: its hand boundary. */
  function handOn(t: PokerTable) {
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  }
  const dealt = (t: PokerTable) => t.seats.filter((s) => s.state === 'occupied' && !s.eliminated && s.holeCards.length === 2).length;

  // FIX 1 (owner 2026-11-25: "a tournament table must never deal with fewer than 4 players" while 2+
  // tables play) — the feed still moves ONE player (its own rules, unchanged), but TL is held at 2:
  // the short-table fill that runs right after the feed tops it up to 4 from the same boundary, and
  // TL's first hand is 4-handed (it used to be heads-up).
  it('C1 — the lone entrant is FED at the fullest table\'s hand boundary: the player due the big blind moves (TDA), his stack exact, every pointer follows him; FIX 1: TL is held at 2, the fill brings it to 4 (the next big-blind-due seats), TL deals its first hand 4-handed, TA deals 6-handed', async () => {
    const x = lone();
    const { w, TA, TL } = x;
    handOn(TA);
    expect(TA.previousBigBlindSeat).toBe(2);                                  // a3 is due the big blind next
    const a3Stack = TA.seats[3].chipCount;
    const stacks = [4, 5].map((i) => TA.seats[i].chipCount);
    const total = w.chipsInPlay();
    // Stale pointers at TA:3 that are not his: another account's reservation, a dead socket's extra-table session.
    w.reservedSeats.set(999, { tableId: 'TA', seatIndex: 3, playerName: 'ghost', chips: 0, expiresAt: Date.now() + 3600e3, cleanupTimer: setTimeout(() => {}, 1e9), handsRemaining: 20, tournament: true });
    w.multiTableSessions.set('S-dead', [{ socketId: 'S-dead', tableId: 'TA', seatIndex: 3, playerName: 'a3', playerId: 'a3', sittingOut: false }]);

    w.m.autoStartNextHand('TA');

    expect(TA.seats[3].state).toBe('empty');
    expect(TL.seats[1]).toMatchObject({ state: 'occupied', playerId: 'a3', isAI: false });
    expect(TL.seats[1].chipCount + TL.seats[1].totalInvestedThisHand).toBe(a3Stack);
    // FIX 1 — the fill: a4 and a5 (the next seats due TA's big blind) take TL's next seats, stacks exact.
    expect([2, 3].map((i) => TL.seats[i].playerId)).toEqual(['a4', 'a5']);
    expect([2, 3].map((i) => TL.seats[i].chipCount + TL.seats[i].totalInvestedThisHand)).toEqual(stacks);
    expect(w.chipsInPlay()).toBe(total);                                      // nothing minted, nothing lost
    const sock = w.live.get('S-a3');
    expect(w.playerSessions.get('S-a3')).toMatchObject({ tableId: 'TL', seatIndex: 1 });
    expect(sock.rooms.has('table:TL')).toBe(true);
    expect(sock.rooms.has('table:TA')).toBe(false);
    expect(sock.emitted.filter(([ev]: [string]) => ev === 'playerMoved')).toEqual([['playerMoved', { fromTable: 'TA', toTable: 'TL', toSeat: 1, tableId: 'TL' }]]);
    // The fill's movers are told why (additive 'playerMoved' reason).
    expect(w.live.get('S-a4').emitted.filter(([ev]: [string]) => ev === 'playerMoved'))
      .toEqual([['playerMoved', { fromTable: 'TA', toTable: 'TL', toSeat: 2, tableId: 'TL', reason: 'short_table' }]]);
    // Nothing points at TA:3 any more (a seat a later mover or late entrant takes).
    expect([...w.playerSessions.values()].filter((s) => s.tableId === 'TA' && s.seatIndex === 3)).toEqual([]);
    expect([...w.multiTableSessions.values()].flat().filter((s) => s.tableId === 'TA' && s.seatIndex === 3)).toEqual([]);
    expect([...w.reservedSeats.values()].filter((r) => r.tableId === 'TA' && r.seatIndex === 3)).toEqual([]);
    expect(x.sitOutTracker.get('TA')?.has(3) ?? false).toBe(false);
    expect(x.pendingSeatRemovalAfterHand.get('TA')?.has(3) ?? false).toBe(false);
    expect(w.tm.getTournament(w.tid)!.playerTableMap.get('a3')).toBe('TL');
    // FIX 1 — at 2 alive TL was HELD (the feed's first deal refused: never heads-up); the fill
    // re-kicked its first deal at 4 (as the feed does: startFreshTournamentTable).
    expect(w.logs.filter((l) => l.includes('"event":"tournament_short_table_held"'))).toEqual([expect.stringContaining('"tableId":"TL"')]);
    await flush();
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(4);
    expect(TA.handNumber).toBe(2);
    expect(dealt(TA)).toBe(6);
    expect(w.m.qualifierOverflow).toMatchObject({ feeds: 1, firstDeals: 1, feedErrors: 0 });
    expect(w.seatless()).toEqual([]);
    expect(w.couldNotPlace()).toEqual([]);
    expect(w.logs.filter((l) => l.includes('"event":"qualifier_overflow_fed"'))).toHaveLength(1);
    expect(w.logs.filter((l) => l.includes('"event":"qualifier_overflow_first_deal"'))).toHaveLength(1);
    expect(w.logs.filter((l) => l.includes('"event":"tournament_short_table_filled"'))).toHaveLength(2);
    // Stable: at the next boundaries nobody else is fed (TL has 4).
    foldOut(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow.feeds).toBe(1);
    expect(w.logs.filter((l) => l.includes('"event":"tournament_short_table_filled"'))).toHaveLength(2);
  });

  it('C2 (a) — no FEED when the lone entrant has no live session (the feed\'s own rule); FIX 1: the short-table fill (owner: "present or away") still brings his table to 4 and it deals 4-handed', async () => {
    const { w, TA, TL } = lone({ absent: ['l0'] });
    handOn(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow.feeds).toBe(0);
    expect(TL.seats.filter((s) => s.state === 'occupied').map((s) => s.playerId)).toEqual(['l0', 'a3', 'a4', 'a5']);
    expect(dealt(TA)).toBe(6);
    await flush();
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(4);
    expect(w.seatless()).toEqual([]);
  });

  it('C2 (b) — no feed while a free seat exists elsewhere (empty or busted): Rule 1 breaks TL instead and the lone entrant takes that seat', () => {
    for (const kind of ['empty', 'busted'] as const) {
      const layout = { TA: field('a', 9, 5000, 100), TB: field('b', kind === 'empty' ? 8 : 9, 5000, 200), TL: field('l', 1, 5000, 300) };
      const { w, TA, TB, TL } = lone({ layout });
      if (kind === 'busted') bust(w, 'TB', [4]);
      handOn(TA);
      w.m.autoStartNextHand('TA');
      expect(w.m.qualifierOverflow.feeds).toBe(0);
      expect(dealt(TA)).toBe(9);
      w.m.handleTableRebalance(w.tid);                                        // the 5s sweep / the bust's own rebalance
      expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
      expect(TB.seats[kind === 'empty' ? 8 : 4]).toMatchObject({ state: 'occupied', playerId: 'l0', chipCount: 5000 });
      expect(TL.handNumber).toBe(0);
      expect(w.seatless()).toEqual([]);
      expect(w.couldNotPlace()).toEqual([]);
    }
  });

  it('C2 (c) — the source keeps at least 5: a 6-alive source feeds, a 5-alive one does not; only the FULLEST table feeds', () => {
    const six = lone({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 6, 5000, 200), TL: field('l', 1, 5000, 300) }, seatCaps: { TA: 6, TB: 6 } });
    handOn(six.TA);
    six.w.m.autoStartNextHand('TA');
    expect(six.w.m.qualifierOverflow.feeds).toBe(1);
    expect(six.TL.seats[1]).toMatchObject({ playerId: 'a3' });
    expect(dealt(six.TA)).toBe(5);

    const five = lone({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 5, 5000, 200), TL: field('l', 1, 5000, 300) }, seatCaps: { TA: 5, TB: 5 } });
    handOn(five.TA);
    five.w.m.autoStartNextHand('TA');
    expect(five.w.m.qualifierOverflow.feeds).toBe(0);
    expect(dealt(five.TA)).toBe(5);

    const notFullest = lone({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) }, seatCaps: { TA: 6 } });
    handOn(notFullest.TA);
    notFullest.w.m.autoStartNextHand('TA');
    expect(notFullest.w.m.qualifierOverflow.feeds).toBe(0);                   // TB has more
    handOn(notFullest.TB);
    notFullest.w.m.autoStartNextHand('TB');
    expect(notFullest.w.m.qualifierOverflow.feeds).toBe(1);
    expect(notFullest.TL.seats[1]).toMatchObject({ playerId: 'b3' });
  });

  it('C2 (d) — no feed for a table that is not an overflow table; FIX 1: a lone ORIGINAL table is filled to 4 by the short-table fill (every table, not only overflow ones)', () => {
    const { w, TA, TL } = lone({ overflow: false });
    handOn(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow.feeds).toBe(0);
    expect(TL.seats.filter((s) => s.state === 'occupied')).toHaveLength(4);
    expect(w.tm.getAlivePlayersOnTable(w.tid, 'TL')).toHaveLength(4);
  });

  it('C2 (e) — no feed while TL is mid-hand or has a break pending', () => {
    const mid = lone();
    (mid.TL as any).currentPhase = GamePhase.PreFlop;
    handOn(mid.TA);
    mid.w.m.autoStartNextHand('TA');
    expect(mid.w.m.qualifierOverflow.feeds).toBe(0);

    const pending = lone();
    pending.w.m.tournamentBreaksAwaitingHandEnd.set('TL', pending.w.tid);
    handOn(pending.TA);
    pending.w.m.autoStartNextHand('TA');
    expect(pending.w.m.qualifierOverflow.feeds).toBe(0);
    expect(dealt(pending.TA)).toBe(9);
  });

  it('C2 (f) — no feed while the director has paused the tournament', () => {
    const { w, TA, TL } = lone();
    handOn(TA);
    expect(w.tm.pauseTournament(w.tid, true)).toBe(true);
    w.m.autoStartNextHand('TA');
    expect(w.m.feedLoneQualifierTable(w.tid, 'TA', TA)).toBe(false);
    expect(w.m.qualifierOverflow.feeds).toBe(0);
    expect(TL.seats.filter((s) => s.state === 'occupied')).toHaveLength(1);
    expect(TA.currentPhase).toBe(GamePhase.HandComplete);                     // held at its boundary, as before
  });

  it('C3 — a fed TL (FIX 1: filled to 4, dealt 4-handed) and one bust at TB: Rule 1 breaks TL — deferred while TL is mid-hand, run at TL\'s own boundary; all placed, chips conserved; the sweep forgets TL', async () => {
    const { w, TA, TB, TL } = lone();
    handOn(TA);
    w.m.autoStartNextHand('TA');                                              // a3 fed to TL, a4 + a5 filled in; TA mid-hand
    await flush();                                                            // TL's first deal (re-kicked, deferred): mid-hand
    expect(w.m.qualifierOverflow.feeds).toBe(1);
    expect(TL.isHandInProgress()).toBe(true);
    expect(dealt(TL)).toBe(4);
    bust(w, 'TB', [4]);                                                       // 6 + 8 + 4 = 18 alive fit two tables
    const total = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    expect(w.m.tournamentBreaksAwaitingHandEnd.get('TL')).toBe(w.tid);      // never mid-hand
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB', 'TL']);
    foldOut(TL);
    w.m.autoStartNextHand('TL');                                              // its hand boundary: the break runs
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
    expect(w.tournamentTables.has('TL')).toBe(false);
    expect(TA.seats[3]).toMatchObject({ state: 'occupied', playerId: 'a3' });
    expect(TA.seats[4]).toMatchObject({ state: 'occupied', playerId: 'a4' });
    expect(TA.seats[5]).toMatchObject({ state: 'occupied', playerId: 'a5' });
    expect(TB.seats[4]).toMatchObject({ state: 'occupied', playerId: 'l0' });
    expect(w.chipsInPlay()).toBe(total);
    expect(w.seatless()).toEqual([]);
    expect(w.couldNotPlace()).toEqual([]);
    expect(w.m.qualifierOverflowTables.has('TL')).toBe(true);
    w.m.serviceQualifierOverflowTables();
    expect(w.m.qualifierOverflowTables.has('TL')).toBe(false);
  });

  it('C4 — a lone TL and one bust elsewhere: TL (never dealt) is broken at once, the lone entrant takes the busted seat; no feed afterwards', () => {
    const { w, TA, TB } = lone();
    TB.seats[4].chipCount = 0;
    TB.seats[4].eliminated = true;
    w.tm.eliminatePlayer(w.tid, 'b4');                                        // its rebalance (the tournament listener)
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
    expect(TB.seats[4]).toMatchObject({ state: 'occupied', playerId: 'l0', chipCount: 5000 });
    expect(w.playerSessions.get('S-l0')).toMatchObject({ tableId: 'TB', seatIndex: 4 });
    handOn(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow.feeds).toBe(0);
    expect(dealt(TA)).toBe(9);
    expect(w.seatless()).toEqual([]);
  });

  it('C5 — TL filled while the director paused (its first deal held): on resume a 4-alive original table is broken INTO TL\'s empty seats and the rebalance tail deals TL\'s first hand', () => {
    const { w, TB, TL } = lone({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 5, 5000, 300) } });
    bust(w, 'TB', [4, 5, 6, 7, 8]);
    expect(w.tm.pauseTournament(w.tid, true)).toBe(true);
    w.m.serviceQualifierOverflowTables();
    expect(TL.handNumber).toBe(0);                                            // never dealt while paused
    expect(w.tm.pauseTournament(w.tid, false)).toBe(true);
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TL']);
    expect(TL.seats.filter((s) => s.state === 'occupied').map((s) => s.playerId).sort()).toEqual(['b0', 'b1', 'b2', 'b3', 'l0', 'l1', 'l2', 'l3', 'l4']);
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(9);
    expect(w.seatless()).toEqual([]);
    expect(TB.seats.filter((s) => s.state === 'occupied' && !s.eliminated)).toHaveLength(4);   // the broken table, removed 5s later
  });

  it('C6 — the 5s sweep backstop deals an overflow table once 4 are alive (FIX 1: at 2 or 3 it is held, short_table) and nothing holds it; never a non-overflow table, never paused, never alone', () => {
    // FIX 1 (owner 2026-11-25) — 2 alive while 2+ tables play: held, never dealt heads-up.
    const two = lone({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 2, 5000, 300) } });
    two.w.m.serviceQualifierOverflowTables();
    expect(two.TL.handNumber).toBe(0);
    expect(two.w.logs.filter((l) => l.includes('"event":"tournament_short_table_held"'))).toEqual([expect.stringContaining('"via":"deal_hold"')]);
    two.w.m.serviceQualifierOverflowTables();
    expect(two.w.logs.filter((l) => l.includes('"event":"tournament_short_table_held"'))).toHaveLength(1);   // once per episode
    expect(two.w.m.qualifierOverflow.firstDeals).toBe(0);

    const four = lone({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 4, 5000, 300) } });
    four.w.m.serviceQualifierOverflowTables();
    expect(four.TL.handNumber).toBe(1);
    expect(dealt(four.TL)).toBe(4);
    four.w.m.serviceQualifierOverflowTables();
    expect(four.TL.handNumber).toBe(1);                                       // once: it is in its hand now
    expect(four.TB.handNumber).toBe(0);                                       // an ORIGINAL waiting table is not the backstop's
    expect(four.w.m.qualifierOverflow.firstDeals).toBe(1);

    const notOverflow = lone({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 4, 5000, 300) }, overflow: false });
    notOverflow.w.m.serviceQualifierOverflowTables();
    expect(notOverflow.TL.handNumber).toBe(0);

    const paused = lone({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 4, 5000, 300) } });
    paused.w.tm.pauseTournament(paused.w.tid, true);
    paused.w.m.serviceQualifierOverflowTables();
    expect(paused.TL.handNumber).toBe(0);

    const alone = lone();
    alone.w.m.serviceQualifierOverflowTables();
    expect(alone.TL.handNumber).toBe(0);
    expect(alone.w.m.qualifierOverflow.firstDeals).toBe(0);
  });

  it('C7 — the ONE bootstrap listener serves an added table: its blinds follow the clock; the finish posts the results exactly once', () => {
    const posts: unknown[] = [];
    const w = world({
      layout: { TA: field('a', 2, 5000, 100) },
      config: { blindLevels: [{ sb: SB, bb: BB, ante: 0, duration: 600 }, { sb: 200, bb: 400, ante: 50, duration: 600 }] },
      scope: { postQualifierResults: (...a: unknown[]) => { posts.push(a); } },
    });
    const TL = new PokerTable({ tableId: 'TL', tableName: 'Qualifier Table 2', smallBlind: SB, bigBlind: BB, minBuyIn: 5000, maxBuyIn: 50000, maxPlayers: 9 } as any);
    w.tables.set('TL', TL);
    w.tournamentTables.set('TL', w.tid);
    expect(w.tm.addTable(w.tid, 'TL')).toBe(true);
    w.m.qualifierOverflowTables.set('TL', w.tid);
    w.tm.advanceLevel(w.tid);
    expect(TL.config).toMatchObject({ smallBlind: 200, bigBlind: 400, ante: 50 });
    w.tm.eliminatePlayer(w.tid, 'a0');                                        // one left: finished
    expect(w.tm.getTournament(w.tid)!.status).toBe('finished');
    expect(posts).toHaveLength(1);
    const open = fnSrc('function openQualifierOverflowTable(');
    expect(open).not.toContain('bootstrapTournamentTables(');
    expect(open).not.toContain('tournamentManager.onEvent(');
  });

  it('C8 — a feed that throws never stops the source\'s deal and never leaves a second seat: the stack stays where it was', () => {
    const NAME = 'function moveTournamentSeatPointers(';
    expect(P.helpers.split(NAME)).toHaveLength(2);
    const over = { helpers: `${P.helpers.replace(NAME, 'function moveTournamentSeatPointersReal(')}\nfunction moveTournamentSeatPointers() { throw new Error('feed boom'); }\n` };
    const { w, TA, TL } = lone({ over });
    handOn(TA);
    const a3Stack = TA.seats[3].chipCount;
    const total = w.chipsInPlay();
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow).toMatchObject({ feedErrors: 1, feeds: 0 });
    expect(TA.handNumber).toBe(2);
    expect(dealt(TA)).toBe(9);
    expect(TA.seats[3]).toMatchObject({ state: 'occupied', playerId: 'a3' });
    expect(TA.seats[3].chipCount + TA.seats[3].totalInvestedThisHand).toBe(a3Stack);
    expect(TL.seats[1].state).toBe('empty');
    expect(w.tm.getTournament(w.tid)!.playerTableMap.get('a3')).toBe('TA');
    expect(w.playerSessions.get('S-a3')).toMatchObject({ tableId: 'TA', seatIndex: 3 });
    expect(TL.handNumber).toBe(0);
    expect(w.chipsInPlay()).toBe(total);
    expect(w.logs.some((l) => l.includes('qualifier_overflow_feed_failed'))).toBe(true);
    // Review fix-up (ff9a1cb) — a failed feed says it moved nothing, and is never a follow-up error.
    expect(w.logs.find((l) => l.includes('qualifier_overflow_feed_failed'))).toContain('"moved":false');
    expect(w.m.qualifierOverflow.feedFollowUpErrors).toBe(0);
  });

  // FIX 1 (owner 2026-11-25) — the feed's follow-up threw before its own first-deal call; the
  // short-table fill that follows brings TL to 4 and ITS re-kick deals TL (the sweep used to).
  it('C10 — review fix-up: the feed MOVED him, then a follow-up threw (the lone table\'s broadcast) — counted as a feed + feedFollowUpErrors, never as a failed feed; the move stands, chips conserved, nothing points at the old seat; FIX 1: the fill (its own follow-up errors counted) brings TL to 4 and deals it', () => {
    let armed = true;
    const { w, TA, TL } = lone({ scope: { broadcastGameState: (id: string) => { if (armed && id === 'TL') throw new Error('broadcast boom'); } } });
    handOn(TA);
    const a3Stack = TA.seats[3].chipCount;
    const total = w.chipsInPlay();
    w.m.autoStartNextHand('TA');
    // ff9a1cb: feeds 1 AND feedErrors 1 + 'qualifier_overflow_feed_failed' — read as "rolled back" while he had moved.
    expect(w.m.qualifierOverflow).toMatchObject({ feeds: 1, feedErrors: 0, feedFollowUpErrors: 1 });
    expect(TA.seats[3].state).toBe('empty');
    expect(TL.seats[1]).toMatchObject({ state: 'occupied', playerId: 'a3' });
    expect(TL.seats[1].chipCount + TL.seats[1].totalInvestedThisHand).toBe(a3Stack);   // FIX 1: TL is dealt (blinds posted)
    expect(w.chipsInPlay()).toBe(total);
    expect(w.playerSessions.get('S-a3')).toMatchObject({ tableId: 'TL', seatIndex: 1 });
    expect(w.tm.getTournament(w.tid)!.playerTableMap.get('a3')).toBe('TL');
    expect([...w.playerSessions.values()].filter((s) => s.tableId === 'TA' && s.seatIndex === 3)).toEqual([]);
    // FIX 1 — the short-table fill that follows the feed moved a4 + a5 (TL at 4); ITS broadcasts of TL
    // threw too: counted as its own follow-up errors, never as failed moves (the moves stand).
    expect(TL.seats.filter((s) => s.state === 'occupied')).toHaveLength(4);
    expect(w.logs.filter((l) => l.includes('tournament_short_table_fill_followup_failed'))).toHaveLength(2);
    expect(w.logs.some((l) => l.includes('"event":"tournament_short_table_fill_failed"'))).toBe(false);
    expect(TA.handNumber).toBe(2);                                            // the source still deals
    expect(dealt(TA)).toBe(6);
    // The fill's re-kick dealt TL 4-handed; that deal's own broadcast threw: counted as a
    // first-deal error, the deal stands (returned dealt), nothing re-dealt by the backstop.
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(4);
    expect(w.m.qualifierOverflow).toMatchObject({ firstDeals: 1, firstDealErrors: 1 });
    const followUp = w.logs.filter((l) => l.includes('qualifier_overflow_feed_followup_failed'));
    expect(followUp).toHaveLength(1);
    expect(followUp[0]).toContain('"moved":true');
    expect(w.logs.some((l) => l.includes('qualifier_overflow_feed_failed'))).toBe(false);
    armed = false;
    w.m.serviceQualifierOverflowTables();                                     // the backstop: nothing left to deal
    expect(TL.handNumber).toBe(1);
    expect(w.m.qualifierOverflow).toMatchObject({ firstDeals: 1, feeds: 1 });
    expect(w.chipsInPlay()).toBe(total);
  });

  // FIX 1 (owner 2026-11-25) — the short-table fill reads NO switch (a held table nothing fills
  // would wait forever: the P1 stall). The overflow cap still stops new overflow tables and the feed.
  it('C11 — review fix-up: the runtime kill switch (cap 0) stops the feed too; FIX 1: the short-table fill does not read it — the lone table is brought to 4 and deals 4-handed, the source 6-handed', async () => {
    const { w, TA, TL } = lone({ scope: { qualifierOverflowTablesMax: 0 } });
    handOn(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow).toMatchObject({ feeds: 0, feedErrors: 0, feedFollowUpErrors: 0 });
    expect(TL.seats.filter((s) => s.state === 'occupied')).toHaveLength(4);
    expect(dealt(TA)).toBe(6);
    await flush();
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(4);
  });

  // FIX 1 (owner 2026-11-25: "a tournament table must never deal with fewer than 4 players") — the
  // documented heads-up of this test (review 2026-10-22) is gone: the feed + the short-table fill make
  // it [6,4] and TL deals 4-handed; the next bust still merges TL back (Rule 1, at TL's hand end).
  it('C12 — the FINAL table full (9 alive, nothing busted) + a lone overflow entrant → the feed moves the player due its big blind and (FIX 1) the fill two more: TL deals 4-handed, never heads-up; the next bust anywhere merges TL back (Rule 1, at TL\'s hand end); chips conserved', async () => {
    const { w, TA, TL } = lone({ layout: { TA: field('a', 9, 5000, 100), TL: field('l', 1, 5000, 300) } });
    handOn(TA);
    w.m.autoStartNextHand('TA');
    expect(w.m.qualifierOverflow.feeds).toBe(1);
    expect(TL.seats.filter((s) => s.state === 'occupied' && !s.eliminated).map((s) => s.playerId).sort()).toEqual(['a3', 'a4', 'a5', 'l0']);
    await flush();
    expect(TL.handNumber).toBe(1);
    expect(dealt(TL)).toBe(4);                                                // never heads-up
    expect(dealt(TA)).toBe(6);
    foldOut(TA);
    bust(w, 'TA', [6]);                                                       // the next bust: 5 + 4 = 9 alive fit one table
    const total = w.chipsInPlay();
    w.m.handleTableRebalance(w.tid);
    expect(w.m.tournamentBreaksAwaitingHandEnd.get('TL')).toBe(w.tid);      // never mid-hand
    foldOut(TL);
    w.m.autoStartNextHand('TL');
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(TA.seats.filter((s) => s.state === 'occupied' && !s.eliminated).map((s) => s.playerId).sort())
      .toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a7', 'a8', 'l0']);
    expect(w.chipsInPlay()).toBe(total);
    expect(w.seatless()).toEqual([]);
    expect(w.couldNotPlace()).toEqual([]);
  });

  it('C9 — wiring + locks: the feed runs after the under-5 wait and before the deal; the sweep services overflow tables; the F95 lock stands; every token is in the manifest', () => {
    const auto = P.autoStart;
    const under5 = auto.indexOf('aliveOnTable < 5 && planTournamentRebalance(tId)');
    const feed = auto.indexOf('feedLoneQualifierTable(tId, tableId, table);');
    const deal = auto.indexOf('const started = table.startNewHand();');
    expect(under5).toBeGreaterThan(0);
    expect(feed).toBeGreaterThan(under5);
    expect(deal).toBeGreaterThan(feed);
    expect(auto.split('feedLoneQualifierTable(').length).toBe(2);             // once
    expect(fnSrc('function sweepTournamentRebalances(')).toContain('serviceQualifierOverflowTables();');
    expect(SRC).toContain('scheduleDealAfterTournamentSeat(tid);   // F95');
    const root = path.join(__dirname, '..');
    const schedule = fs.readFileSync(path.join(root, 'src', 'game', 'qualifierSchedule.ts'), 'utf8');
    const manifest = fs.readFileSync(path.join(root, 'canonical-features.txt'), 'utf8').split('\n').map((l) => l.trim());
    const TOKENS = [
      'qualifier_overflow_table_opened', 'qualifier_overflow_fed', 'qualifier_overflow_first_deal', 'qualifier_overflow_cap_reached',
      'serviceQualifierOverflowTables();', 'feedLoneQualifierTable(tId, tableId, table);',
      'seatQualifierLateEntrantOnOverflowTable(socket, qt, registrant)',
      'seatQualifierReentrantOnOverflowTable(socket, qt, tournament, existingEntry, startingStack)',
      'QUALIFIER_OVERFLOW_TABLES_MAX = Infinity', 'overflowTable: true',
      // Review fix-up (ff9a1cb): the runtime kill switch, the honest feed / first-deal error logs, the deferred first deal.
      '/api/qualifiers/overflow', 'qualifier_overflow_cap_set', 'qualifier_overflow_feed_followup_failed',
      'qualifier_overflow_first_deal_failed', 'setImmediate(() => startFreshTournamentTable(tableId))',
    ];
    for (const tok of TOKENS) {
      expect({ tok, inSource: (SRC + schedule).includes(tok) }).toEqual({ tok, inSource: true });
      expect({ tok, inManifest: manifest.includes(tok) }).toEqual({ tok, inManifest: true });
    }
  });
});

// ───────────── 2026-10-23 (qualifier lifecycle S2, owner 2026-10-22: "auto balance tables") — TDA table BALANCING ─────────────
describe('2026-10-23 (qualifier lifecycle S2, owner: "auto balance tables") — TDA table balancing: the big-blind-due player moves from the fullest table to the shortest; a pre-deal pass; fewest-alive placement', () => {
  /** The REAL extras these worlds run on top of the rebalance helpers. */
  const QOT = fnSrc('function qualifierOfTournament(');
  const DEAL_HOOK = fnSrc('function scheduleDealAfterTournamentSeat(');
  const LATE_SEAT = slice('function seatQualifierLateEntrant(', '\n  return null;\n}\n');
  const BUSTED_SEAT = fnSrc('function seatQualifierReentrantOnBustedSeat(');
  const SWITCH = [
    fnSrc('function setQualifierTableBalance('),
    fnSrc('function internalTokenMatches('),
    slice("app.post('/api/qualifiers/balance'", '\n});\n'),
  ].join('\n');
  /** Hands the real functions out through a scope object (the world's export list is left as it is). */
  const OUT = `
s2x.balance = balanceQualifierTables; s2x.balanceNow = balanceQualifierTablesNow; s2x.stats = qualifierBalance;
s2x.plan = planTournamentRebalance; s2x.late = seatQualifierLateEntrant; s2x.busted = seatQualifierReentrantOnBustedSeat;
s2x.short = tournamentShortTableHolds; s2x.holdReason = tournamentDealHoldReason; s2x.sweep = serviceShortTournamentTables;
s2x.fillNow = fillShortTournamentTablesNow; s2x.episodes = tournamentShortTableEpisodes;
s2x.restartWaiting = restartWaitingTournamentTables; s2x.isShort = tournamentTableShortHeld;
s2x.tableHoldForState = tournamentTableHoldForState;
`;
  const BALANCED = '"event":"qualifier_table_balanced"';

  function seatAllLive(w: ReturnType<typeof world>, skip: string[] = []) {
    const players = w.tm.getTournament(w.tid)!.players;
    for (const [id, t] of w.tables) {
      t.seats.forEach((s, i) => {
        if (s.state !== 'occupied' || s.eliminated || skip.includes(s.playerId)) return;
        const tp = players.find((p) => p.playerId === s.playerId)!;
        w.seatLive(`S-${s.playerId}`, id, i, tp.userId!, `m-${s.playerId}`);
      });
    }
  }
  /**
   * A running QUALIFIER (registered in qualifierTournaments) on 9-seat tables,
   * the REAL rebalance helpers + autoStartNextHand + tournamentDealHoldReason +
   * qualifierOfTournament + the F95 deal hook + the runtime switch route.
   * Everyone on a live socket unless listed in `absent`.
   */
  function bal(o: {
    layout: Record<string, Entrant[]>; absent?: string[]; env?: Record<string, string>; qualifier?: boolean;
    overflow?: string[]; over?: (helpers: string) => string; scope?: Record<string, unknown>;
    /** FIX 1 CONTROLs — other slices replaced (e.g. autoStartNextHand without the short-table hold). */
    overP?: Partial<typeof P>;
  }) {
    const qualifierTournaments = new Map<string, any>();
    const routes = new Map<string, (req: any, res: any) => void>();
    const s2x: Record<string, any> = {};
    const proc = { env: { ...(o.env || {}) } as Record<string, string | undefined> };
    const helpers = `${P.helpers}\n${QOT}\n${DEAL_HOOK}\n${LATE_SEAT}\n${BUSTED_SEAT}\n${SWITCH}\n${OUT}`;
    const w = world({
      layout: o.layout,
      over: { ...(o.overP || {}), helpers: o.over ? o.over(helpers) : helpers },
      scope: {
        qualifierTournaments, s2x, process: proc, sitOutTracker: new Map(), pendingSeatRemovalAfterHand: new Map(),
        app: { post: (p: string, fn: (req: any, res: any) => void) => { routes.set(p, fn); } }, createHash, timingSafeEqual,
        qualifierLateEntries: { reentrySeatedOnBustedSeat: 0 }, QUALIFIER_BASE_STACK: 5000,
        ...(o.scope || {}),
      },
    });
    if (o.qualifier !== false) qualifierTournaments.set('Q-weekly', { tournamentId: w.tid, status: 'running', startingStack: 5000 });
    for (const id of o.overflow || []) w.m.qualifierOverflowTables.set(id, w.tid);
    seatAllLive(w, o.absent);
    /** POST /api/qualifiers/balance through the REAL route: {status, body}. */
    const post = (body: unknown, token?: string) => {
      const out: { status: number; body: any } = { status: 200, body: null };
      const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
      routes.get('/api/qualifiers/balance')!({ headers: token === undefined ? {} : { 'x-internal-token': token }, body }, res);
      return out;
    };
    const t = (id: string) => w.tables.get(id)!;
    const ids = () => [...w.tm.getTournament(w.tid)!.tableIds];
    const counts = () => ids().map((id) => w.tm.getAlivePlayersOnTable(w.tid, id).length);
    const balanced = () => w.logs.filter((l) => l.includes(BALANCED)).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
    /** The seat due `id`'s big blind next (the mover the balance must pick there). */
    const due = (id: string) => { const tb = t(id); const i = tb.getNextOccupiedSeat(tb.previousBigBlindSeat + 1); return { seat: i, playerId: tb.seats[i].playerId }; };
    return { w, s2x, proc, post, t, ids, counts, balanced, due, qualifierTournaments };
  }
  type Bal = ReturnType<typeof bal>;
  /** One real hand on `t`, folded to its end (fresh table: button 0, small blind 1, big blind 2). */
  function handOn(t: PokerTable) {
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  }
  /** `id`'s hand boundary: its live hand folded to its end, then the REAL autoStartNextHand (+ any deferred deal). */
  async function boundary(x: Bal, id: string) {
    const tb = x.t(id);
    if (tb.isHandInProgress()) foldOut(tb);
    x.w.m.autoStartNextHand(id);
    await flush();
  }
  /** The invariants every scenario keeps after every boundary: no break, nothing seatless, chips conserved. */
  function invariants(x: Bal, tables: string[], total: number) {
    expect(x.ids()).toEqual(tables);                                         // no table broken
    expect(x.s2x.plan(x.w.tid)).toBeNull();                                  // no break became possible
    expect([...x.w.m.tournamentBreaksAwaitingHandEnd.keys()]).toEqual([]);
    expect(x.w.logs.filter((l) => /Breaking table|table_break_aborted_no_seats/.test(l))).toEqual([]);
    expect(x.w.seatless()).toEqual([]);
    expect(x.w.couldNotPlace()).toEqual([]);
    expect(x.w.chipsInPlay()).toBe(total);
  }
  const dealt = (t: PokerTable) => t.seats.filter((s) => s.state === 'occupied' && !s.eliminated && s.holeCards.length === 2).length;

  // FIX 1 (owner 2026-11-25: "a tournament table must never deal with fewer than 4 players") — TB (2)
  // is a SHORT table now: at TA's first hand end the short-table fill brings it to 4 (the two seats due
  // TA's big blind), then the balance (same boundary, its own rules) evens it to [6,5]. It used to take
  // three TA hand ends, one balance move each, and TB dealt 3- and 4-handed meanwhile.
  it('S2-1 — [9,2] reaches [6,5] at the source\'s FIRST hand end: FIX 1\'s fill moves the two seats due ITS big blind (TB at 4), the balance one more; each stack exact, session + playerMoved follow, TB\'s deal kicked (F95); never a break, chips conserved, the source deals its own hand', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    expect(x.due('TA')).toEqual({ seat: 3, playerId: 'a3' });
    const stacks = new Map([3, 4, 5].map((i) => [x.t('TA').seats[i].playerId, x.t('TA').seats[i].chipCount]));
    x.w.scheduled.length = 0;
    await boundary(x, 'TA');
    for (const [k, pid] of ['a3', 'a4', 'a5'].entries()) {
      const at = x.t('TB').seats.findIndex((s) => s.state === 'occupied' && s.playerId === pid);
      expect({ k, pid, at }).toEqual({ k, pid, at: 2 + k });                 // TB's first placeable seat, in big-blind order
      expect(x.t('TB').seats[at].chipCount).toBe(stacks.get(pid));
      expect(x.t('TA').seats[3 + k].state).toBe('empty');
      expect(x.w.playerSessions.get(`S-${pid}`)).toMatchObject({ tableId: 'TB', seatIndex: at });
      // The fill's movers carry reason 'short_table'; the balance's move does not.
      expect(x.w.live.get(`S-${pid}`).emitted.filter(([ev]: [string]) => ev === 'playerMoved'))
        .toEqual([['playerMoved', { fromTable: 'TA', toTable: 'TB', toSeat: at, tableId: 'TB', ...(k < 2 ? { reason: 'short_table' } : {}) }]]);
      expect([...x.w.playerSessions.values()].filter((s) => s.tableId === 'TA' && s.seatIndex === 3 + k)).toEqual([]);
      expect(x.w.tm.getTournament(x.w.tid)!.playerTableMap.get(pid)).toBe('TB');
    }
    expect(x.w.scheduled).toContain('TB');                                   // F95: TB (HandComplete, idle) deals again
    expect(x.t('TA').handNumber).toBe(2);                                    // the source still deals
    invariants(x, ['TA', 'TB'], total);
    expect(x.counts()).toEqual([6, 5]);
    const filled = x.w.logs.filter((l) => l.includes('"event":"tournament_short_table_filled"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
    expect(filled.map((b) => [b.fromAlive, b.toAlive, b.via])).toEqual([[8, 3, 'hand_end'], [7, 4, 'hand_end']]);
    expect(x.balanced().map((b) => [b.fromAlive, b.toAlive, b.via])).toEqual([[6, 5, 'hand_end']]);
    expect([...filled, ...x.balanced()].every((b) => b.fromAlive >= 5)).toBe(true);   // the source never drops below 5
    expect(x.s2x.short).toMatchObject({ fills: 1, playersMoved: 2, errors: 0, followUpErrors: 0 });
    // Stable: [6,5] is within one — the next boundaries move nobody.
    await boundary(x, 'TA');
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([6, 5]);
    expect(x.s2x.stats).toMatchObject({ moves: 1, preDealMoves: 0, errors: 0, followUpErrors: 0 });
    expect(x.s2x.short.playersMoved).toBe(2);
    expect(dealt(x.t('TA'))).toBe(6);
    invariants(x, ['TA', 'TB'], total);
  });

  it('S2-2 — [9,9,5] reaches [8,8,7]: only a FULLEST table gives (a tie is fine), each move evens the tables, then nothing moves', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 5, 5000, 300) } });
    for (const id of ['TA', 'TB', 'TC']) handOn(x.t(id));
    const total = x.w.chipsInPlay();
    for (let round = 0; round < 3; round++) {
      for (const id of ['TC', 'TA', 'TB']) { await boundary(x, id); invariants(x, ['TA', 'TB', 'TC'], total); }
    }
    expect(x.counts()).toEqual([8, 8, 7]);
    expect(x.balanced().map((b) => [b.fromTableId, b.toTableId])).toEqual([['TA', 'TC'], ['TB', 'TC']]);
    expect(x.s2x.stats.moves).toBe(2);
  });

  // FIX 1 (owner 2026-11-25) — the feed makes TD 2 and the short-table fill (same TA boundary) 4, so
  // TD's first hand is 4-handed; the balance evens the rest (4 moves, one of them into TA, where it used
  // to be 5 moves all into TD while TD dealt heads-up / 3-handed).
  it('S2-3 — [9,9,9,1] (a lone OVERFLOW table, its entrant present) reaches [7,7,7,7]: the feed makes it 2, FIX 1\'s fill 4, then the balance — movers into a MID-HAND table sit that hand out; no break ever; chips conserved', async () => {
    const x = bal({
      layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 9, 5000, 300), TD: field('d', 1, 5000, 400) },
      overflow: ['TD'],
    });
    for (const id of ['TA', 'TB', 'TC']) handOn(x.t(id));
    const total = x.w.chipsInPlay();
    let sawMidHandMove = false;
    for (let round = 0; round < 4; round++) {
      for (const id of ['TA', 'TB', 'TC', 'TD']) {
        const before = x.balanced().length;
        const tdMidHand = x.t('TD').isHandInProgress();
        await boundary(x, id);
        const now = x.balanced();
        if (now.length > before && tdMidHand && now[now.length - 1].toTableId === 'TD') {
          sawMidHandMove = true;
          const mover = now[now.length - 1];
          expect(x.t('TD').seats[mover.toSeat]).toMatchObject({ folded: true, holeCards: [] });   // not in TD's live hand
        }
        invariants(x, ['TA', 'TB', 'TC', 'TD'], total);
      }
    }
    expect(x.counts()).toEqual([7, 7, 7, 7]);
    expect(x.w.m.qualifierOverflow.feeds).toBe(1);
    expect(x.s2x.short).toMatchObject({ playersMoved: 2, errors: 0, followUpErrors: 0 });
    expect(x.s2x.stats).toMatchObject({ moves: 4, errors: 0, followUpErrors: 0 });
    expect(sawMidHandMove).toBe(true);
    expect(x.balanced().every((b) => b.fromAlive >= 5)).toBe(true);
    // TD never dealt with fewer than 4 (its first hand was 4-handed).
    expect(x.w.logs.filter((l) => l.includes('"event":"tournament_short_table_filled"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))).toAlive)).toEqual([3, 4]);
  });

  it('S2-4 — a MID-HAND target: the mover sits out its live hand (folded, no cards, his stack untouched) and is dealt the next one', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    handOn(x.t('TA'));
    expect(x.t('TB').startNewHand()).toBe(true);                             // TB mid-hand (heads-up)
    const d = x.due('TA');
    const stack = x.t('TA').seats[d.seat].chipCount;
    const total = x.w.chipsInPlay();
    await boundary(x, 'TA');
    const TB = x.t('TB');
    expect(TB.isHandInProgress()).toBe(true);
    expect(TB.seats[2]).toMatchObject({ state: 'occupied', playerId: d.playerId, chipCount: stack, folded: true, holeCards: [] });
    expect(dealt(TB)).toBe(2);                                                // the live hand goes on heads-up
    expect(x.w.chipsInPlay()).toBe(total);
    await boundary(x, 'TB');                                                  // TB's hand ends; its next deal
    expect(TB.handNumber).toBe(2);
    expect(TB.seats[2].holeCards).toHaveLength(2);                           // dealt in (he posts the big blind)
    expect(TB.previousBigBlindSeat).toBe(2);
    expect(x.w.chipsInPlay()).toBe(total);
  });

  it('S2-5 — the mover is the seat due the big blind even when he is ABSENT (presence is not required into a target of 3+ alive): his reservation follows the stack', async () => {
    // (Review fix-up: TB has 3 alive — a target of <= 2 takes only a PRESENT mover, S2-15.)
    // FIX 1 (2026-11-25): TB has 4 alive — a 3-alive TB is a SHORT table now, filled by the
    // short-table fill (absent movers too) before the balance runs; this test pins the BALANCE.
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 4, 5000, 200) }, absent: ['a3'] });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    expect(x.due('TA')).toEqual({ seat: 3, playerId: 'a3' });
    x.w.reservedSeats.set(103, {
      tableId: 'TA', seatIndex: 3, playerName: 'a3', chips: 5000, expiresAt: Date.now() + 3600e3, cleanupTimer: setTimeout(() => {}, 1e9),
      handsRemaining: 20, tournament: true, masterUserId: 'm-a3',
    });
    await boundary(x, 'TA');
    expect(x.t('TB').seats[4]).toMatchObject({ state: 'occupied', playerId: 'a3' });
    expect(x.w.reservedSeats.get(103)).toMatchObject({ tableId: 'TB', seatIndex: 4 });
    expect(x.balanced()).toHaveLength(1);
    expect(x.s2x.stats).toMatchObject({ moves: 1, skippedAbsentMover: 0 });
    expect(x.s2x.short.playersMoved).toBe(0);                                // not a short table: the fill moved nobody
  });

  // FIX 1 (owner 2026-11-25: a table never deals with fewer than 4 "present or away") — the BALANCE's
  // own rule still skips an absent lone target (pinned here through the balance itself), but at the
  // hand boundary the short-table fill runs first and brings that table to 4 — away or not.
  it('S2-6 — the BALANCE skips a LONE target whose only player is ABSENT (feeding an absent seat gives chips away); CONTROL: him present, the balance gives him the mover; FIX 1: at the hand boundary the short-table fill brings the absent lone table to 4 anyway', async () => {
    for (const overflow of [true, false]) {
      const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) }, absent: ['l0'], overflow: overflow ? ['TL'] : [] });
      handOn(x.t('TA'));
      expect(x.s2x.balance(x.w.tid, 'TA', x.t('TA'))).toBe(false);
      expect(x.counts()).toEqual([9, 9, 1]);
      expect(x.s2x.stats.moves).toBe(0);
      expect(x.s2x.stats.skippedAbsentTarget).toBeGreaterThanOrEqual(1);
      await boundary(x, 'TA');
      expect(x.counts()).toEqual([6, 9, 4]);                                 // FIX 1: filled (a3, a4, a5)
      expect(x.s2x.short.playersMoved).toBe(3);
      expect(x.s2x.stats.moves).toBe(0);
      expect(x.w.m.qualifierOverflow.feeds).toBe(0);
      expect(dealt(x.t('TA'))).toBe(6);
      expect(x.t('TL').handNumber).toBe(1);                                  // re-kicked: its first hand, 4-handed
      expect(dealt(x.t('TL'))).toBe(4);
    }
    const ctl = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) } });
    handOn(ctl.t('TA'));
    expect(ctl.s2x.balance(ctl.w.tid, 'TA', ctl.t('TA'))).toBe(true);
    expect(ctl.counts()).toEqual([8, 9, 2]);
    expect(ctl.s2x.stats).toMatchObject({ moves: 1, skippedAbsentTarget: 0 });
  });

  it('S2-7 — [6,4] → [5,5]: the source keeps at least 5, and a 5-alive table never gives', async () => {
    const x = bal({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 4, 5000, 200) } });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([5, 5]);
    for (let k = 0; k < 3; k++) { await boundary(x, 'TA'); await boundary(x, 'TB'); }
    expect(x.counts()).toEqual([5, 5]);
    expect(x.s2x.stats.moves).toBe(1);
    invariants(x, ['TA', 'TB'], total);
  });

  // FIX 1 (owner 2026-11-25) — the short-table fill reads no switch and serves every tournament: with
  // the balance OFF, or in a tournament that is not a qualifier, TB (2) is still brought to 4 — and
  // nothing more (the balance moves nobody).
  it('S2-8 — the switch OFF (Railway env QUALIFIER_TABLE_BALANCE=0 at boot) → zero balance moves (hand end and pre-deal); not a qualifier → zero balance moves; FIX 1: the short-table fill still brings TB to 4 in both', async () => {
    for (const o of [{ env: { QUALIFIER_TABLE_BALANCE: '0' } }, { qualifier: false }]) {
      const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) }, ...o });
      handOn(x.t('TA'));
      handOn(x.t('TB'));
      for (let k = 0; k < 3; k++) await boundary(x, 'TA');
      expect(x.counts()).toEqual([7, 4]);
      expect(x.s2x.short.playersMoved).toBe(2);
      expect(x.s2x.stats.moves).toBe(0);
      expect(x.balanced()).toEqual([]);
      expect(x.t('TA').handNumber).toBe(4);
      expect(x.s2x.balanceNow(x.w.tid)).toBe(0);                             // the pre-deal pass is off too
    }
  });

  it('S2-9 — a break planned (Rule 1: TA 7 alive + 2 busted seats, TB 2) → zero moves: a break always wins', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    bust(x.w, 'TA', [7, 8]);
    handOn(x.t('TA'));
    expect(x.s2x.plan(x.w.tid)).toMatchObject({ breakTableId: 'TB' });
    await boundary(x, 'TA');
    expect(x.s2x.stats.moves).toBe(0);
    expect(x.balanced()).toEqual([]);
    expect(x.s2x.balanceNow(x.w.tid)).toBe(0);
  });

  it('S2-10 — the runtime switch (no restart): POST /api/qualifiers/balance — 403 without / with a wrong token / with no token configured (fails closed), 400 on a bad body (nothing changes), 200 {success, previous, on}; OFF stops the next move, ON resumes; audited QUALIFIER_BALANCE_SET', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) }, env: { INTERNAL_NOTIFY_TOKEN: 'tok' } });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    expect(x.post({ on: 0 })).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    expect(x.post({ on: 0 }, 'wrong')).toMatchObject({ status: 403 });
    for (const bad of [{ on: 'no' }, { on: 2 }, {}, null, { on: '0' }]) {
      expect(x.post(bad, 'tok')).toMatchObject({ status: 400, body: { success: false, on: true } });
    }
    expect(x.post({ on: 0 }, 'tok')).toEqual({ status: 200, body: { success: true, previous: true, on: false } });
    await boundary(x, 'TA');
    expect(x.s2x.stats.moves).toBe(0);
    expect(x.counts()).toEqual([7, 4]);                                      // FIX 1: the short-table fill reads no switch
    expect(x.post({ on: true }, 'tok')).toEqual({ status: 200, body: { success: true, previous: false, on: true } });
    await boundary(x, 'TA');
    expect(x.s2x.stats.moves).toBe(1);
    expect(x.counts()).toEqual([6, 5]);
    expect(x.post({ on: false }, 'tok').body).toEqual({ success: true, previous: true, on: false });
    expect(x.w.audits.filter((a) => a.action === 'QUALIFIER_BALANCE_SET').map((a) => [a.d.previous, a.d.on])).toEqual([[true, false], [false, true], [true, false]]);
    expect(x.w.logs.filter((l) => l.includes('"event":"qualifier_balance_set"'))).toHaveLength(3);
    // No token configured on the server: every request is refused, even one carrying a token.
    delete x.proc.env.INTERNAL_NOTIFY_TOKEN;
    expect(x.post({ on: 1 }, 'tok')).toMatchObject({ status: 403 });
    expect(x.post({ on: 1 }, '')).toMatchObject({ status: 403 });
    expect(x.w.audits.filter((a) => a.action === 'QUALIFIER_BALANCE_SET')).toHaveLength(3);
  });

  it('S2-11 — the PRE-DEAL pass (break end / 11:00 deal; runs while the tournament is still paused): [9,9,3] → [7,7,7]; the post-break residue [9,9,9,9,2] ends within one; a table in a hand is skipped as source and target', () => {
    const a = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 3, 5000, 300) } });
    expect(a.w.tm.pauseTournament(a.w.tid, true)).toBe(true);
    const totalA = a.w.chipsInPlay();
    expect(a.s2x.balanceNow(a.w.tid)).toBe(4);
    expect(a.counts()).toEqual([7, 7, 7]);
    expect(a.s2x.stats).toMatchObject({ preDealMoves: 4, moves: 0, errors: 0 });
    expect(a.balanced().every((b) => b.via === 'pre_deal' && b.fromAlive >= 5)).toBe(true);
    expect(a.s2x.balanceNow(a.w.tid)).toBe(0);                               // nothing left to even
    expect(a.w.chipsInPlay()).toBe(totalA);
    expect(a.w.seatless()).toEqual([]);
    expect(a.s2x.plan(a.w.tid)).toBeNull();

    const r = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 9, 5000, 300), TD: field('d', 9, 5000, 400), TE: field('e', 2, 5000, 500) } });
    for (const id of ['TA', 'TB', 'TC', 'TD', 'TE']) handOn(r.t(id));
    const totalR = r.w.chipsInPlay();
    expect(r.w.tm.pauseTournament(r.w.tid, true)).toBe(true);
    expect(r.s2x.balanceNow(r.w.tid)).toBe(5);
    const c = r.counts();
    expect(Math.max(...c) - Math.min(...c)).toBeLessThanOrEqual(1);
    expect(c.reduce((s, n) => s + n, 0)).toBe(38);
    expect(r.w.chipsInPlay()).toBe(totalR);
    expect(r.ids()).toEqual(['TA', 'TB', 'TC', 'TD', 'TE']);
    expect(r.s2x.plan(r.w.tid)).toBeNull();

    const m = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 3, 5000, 300) } });
    expect(m.t('TB').startNewHand()).toBe(true);                             // TB in a hand
    const tbSeats = m.t('TB').seats.map((s) => `${s.state}:${s.playerId}`);
    m.s2x.balanceNow(m.w.tid);
    expect(m.counts()).toEqual([6, 9, 6]);
    expect(m.t('TB').seats.map((s) => `${s.state}:${s.playerId}`)).toEqual(tbSeats);
    expect(m.balanced().every((b) => b.fromTableId !== 'TB' && b.toTableId !== 'TB')).toBe(true);
  });

  it('S2-12 — late entry, re-entry (empty seats) and re-entry (busted seats) pick the FEWEST-alive table and put a table whose break is pending LAST', () => {
    // TA 8 alive (+ a8 busted), TB 6 alive, TC 4 alive (break pending in "pending").
    const mk = (pending: boolean) => {
      const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 6, 5000, 200), TC: field('c', 4, 5000, 300) } });
      bust(x.w, 'TA', [8]);
      if (pending) x.w.m.tournamentBreaksAwaitingHandEnd.set('TC', x.w.tid);
      return x;
    };
    const qtOf = (x: Bal) => ({ tournamentId: x.w.tid, startingStack: 5000 });
    // Late entry (seatQualifierLateEntrant).
    for (const [pending, want] of [[false, 'TC'], [true, 'TB']] as const) {
      const x = mk(pending);
      const sock = x.w.mkSocket('S-late');
      const seat = x.s2x.late(sock, qtOf(x), { playerId: 'late1', playerName: 'late1', masterPlayerId: 'm-late1' });
      expect({ pending, tableId: seat && seat.tableId }).toEqual({ pending, tableId: want });
    }
    // Re-entry onto an EMPTY seat (the register handler's REAL step (d) loop).
    const reenterS2 = (x: Bal, pid: string, socket: any) => {
      const code = `function reenterSeat(tournament, qt, existingEntry, socket) {\n${REENTRY}\n  return seated;\n}`;
      const f = load(code, {
        tableManager: { getTable: (id: string) => x.w.tables.get(id) }, tournamentManager: x.w.tm, playerSessions: x.w.playerSessions,
        spectators: x.w.spectators, tournamentHandStartSafety: x.w.m.tournamentHandStartSafety, console: { log() {} },
        tournamentBreaksAwaitingHandEnd: x.w.m.tournamentBreaksAwaitingHandEnd,
      }, '{ reenterSeat }').exports.reenterSeat;
      return f(x.w.tm.getTournament(x.w.tid)!, qtOf(x), { playerId: pid, playerName: pid }, socket);
    };
    for (const [pending, want] of [[false, 'TC'], [true, 'TB']] as const) {
      const x = mk(pending);
      expect(reenterS2(x, 'a8', x.w.mkSocket('S-a8b'))).toBe(true);
      expect({ pending, tableId: x.w.tm.getTournament(x.w.tid)!.playerTableMap.get('a8') }).toEqual({ pending, tableId: want });
    }
    // Re-entry onto a BUSTED seat (seatQualifierReentrantOnBustedSeat): TA 6 alive + dead seats 6, 7;
    // TB 5 alive + dead seats 5-8; the re-entrant (a8) has no dead seat of his own left.
    for (const [pending, want] of [[false, 'TB'], [true, 'TA']] as const) {
      const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200) } });
      bust(x.w, 'TA', [6, 7, 8]);
      bust(x.w, 'TB', [5, 6, 7, 8]);
      x.t('TA').standUp(8);
      if (pending) x.w.m.tournamentBreaksAwaitingHandEnd.set('TB', x.w.tid);
      const t = x.w.tm.getTournament(x.w.tid)!;
      const seat = x.s2x.busted(x.w.mkSocket('S-a8c'), qtOf(x), t, { playerId: 'a8', playerName: 'a8' }, 5000);
      expect({ pending, tableId: seat && seat.tableId }).toEqual({ pending, tableId: want });
    }
  });

  it('S2-13 — never throws: a balance whose move throws is rolled back (the stack stays, nothing points at the new seat), counted in errors; the source still deals', async () => {
    const NAME = 'function moveTournamentSeatPointers(';
    const x = bal({
      layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) },
      over: (h) => `${h.replace(NAME, 'function moveTournamentSeatPointersReal(')}\nfunction moveTournamentSeatPointers() { throw new Error('balance boom'); }\n`,
    });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    const d = x.due('TA');
    await boundary(x, 'TA');
    expect(x.s2x.stats).toMatchObject({ moves: 0, errors: 1, followUpErrors: 0 });
    expect(x.t('TA').seats[d.seat]).toMatchObject({ state: 'occupied', playerId: d.playerId });
    expect(x.t('TB').seats[2].state).toBe('empty');
    expect(x.w.tm.getTournament(x.w.tid)!.playerTableMap.get(d.playerId)).toBe('TA');
    expect(x.w.playerSessions.get(`S-${d.playerId}`)).toMatchObject({ tableId: 'TA', seatIndex: d.seat });
    expect(x.t('TA').handNumber).toBe(2);
    expect(dealt(x.t('TA'))).toBe(9);
    expect(x.w.chipsInPlay()).toBe(total);
    expect(x.w.logs.find((l) => l.includes('qualifier_table_balance_failed'))).toContain('"moved":false');
  });

  it('S2-14 — wiring + locks: the balance runs only when the feed moved nobody, after every hold and before the deal; the feed shares the guarded move; health, durable audit and manifest tokens', () => {
    const auto = P.autoStart;
    const under5 = auto.indexOf('aliveOnTable < 5 && planTournamentRebalance(tId)');
    const feed = auto.indexOf('const fed = feedLoneQualifierTable(tId, tableId, table);');
    const bal2 = auto.indexOf('if (!fed) balanceQualifierTables(tId, tableId, table);');
    const deal = auto.indexOf('const started = table.startNewHand();');
    expect(under5).toBeGreaterThan(0);
    expect(feed).toBeGreaterThan(under5);
    expect(bal2).toBeGreaterThan(feed);
    expect(deal).toBeGreaterThan(bal2);
    expect(auto.split('balanceQualifierTables(').length).toBe(2);
    const feedFn = fnSrc('function feedLoneQualifierTable(');
    expect(feedFn).toContain('moveTournamentStack(tournamentId, sourceTableId, sourceTable, from, mover, loneTableId, lone, to)');
    expect(feedFn).toContain('forgetSeatPointers(sourceTableId, from);');
    expect(SRC).toContain("let qualifierBalanceOn = process.env.QUALIFIER_TABLE_BALANCE !== '0';");
    expect(SRC).toContain('balance: { on: qualifierBalanceOn, ...qualifierBalance },');
    expect(slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);')).toContain("'QUALIFIER_BALANCE_SET'");
    const root = path.join(__dirname, '..');
    const manifest = fs.readFileSync(path.join(root, 'canonical-features.txt'), 'utf8').split('\n').map((l) => l.trim());
    for (const tok of ['qualifier_table_balanced', '/api/qualifiers/balance', 'balanceQualifierTables(tId, tableId, table);']) {
      expect({ tok, inSource: SRC.includes(tok) }).toEqual({ tok, inSource: true });
      expect({ tok, inManifest: manifest.includes(tok) }).toEqual({ tok, inManifest: true });
    }
  });

  // Review fix-up (2026-10-23): the mirror of S2-6. Before it, the balance moved an
  // ABSENT big-blind-due seat into a lone PRESENT table (or a 2-alive one): heads-up /
  // 3-handed his stack posts a blind every hand or two and is checked or folded for —
  // chips handed to the present player. The feed has always required a present mover.
  // FIX 1 (owner 2026-11-25) — every target here has 1-3 alive, a SHORT table now: at a hand boundary
  // the short-table fill (absent movers too: the table deals only once it has 4) runs before the
  // balance. The balance's own presence rule is pinned through the balance itself (balanceQualifierTables
  // at TA's hand end, as autoStartNextHand calls it); (c) also shows the fill at the boundary.
  it('S2-15 — a SHORT target (<= 2 alive) takes only a PRESENT mover from the BALANCE: the first present entrant after the absent big-blind-due seat moves; none present → no move; CONTROL: a 3-alive target still takes the absent big-blind-due seat; FIX 1: the fill at the boundary moves absent seats too', async () => {
    /** TA's hand end, the BALANCE step alone; the mover it picked (null = nobody moved). */
    const run = async (layout: Record<string, Entrant[]>, absent: string[], dealt: string[]) => {
      const x = bal({ layout, absent });
      for (const id of dealt) handOn(x.t(id));
      const total = x.w.chipsInPlay();
      expect(x.due('TA')).toEqual({ seat: 3, playerId: 'a3' });
      x.s2x.balance(x.w.tid, 'TA', x.t('TA'));
      await flush();
      expect(x.w.chipsInPlay()).toBe(total);
      expect(x.w.seatless()).toEqual([]);
      const b = x.balanced();
      return { x, mover: b.length ? b[0] : null };
    };
    // (a) A LONE present target that is not an overflow table (the feed never touches it):
    //     a3 (due TA's big blind) is absent → a4 moves, a3 stays.
    {
      const { x, mover } = await run({ TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) }, ['a3'], ['TA']);
      expect(mover).toMatchObject({ fromTableId: 'TA', toTableId: 'TL', fromSeat: 4, toSeat: 1 });
      expect(x.t('TL').seats[1]).toMatchObject({ state: 'occupied', playerId: 'a4' });
      expect(x.t('TA').seats[3]).toMatchObject({ state: 'occupied', playerId: 'a3' });
      expect(x.counts()).toEqual([8, 9, 2]);
      expect(x.s2x.stats).toMatchObject({ moves: 1, skippedAbsentMover: 1, errors: 0 });
      expect(x.w.m.qualifierOverflow.feeds).toBe(0);
    }
    // (b) A 2-alive target: a3 AND a4 absent → a5, the first PRESENT entrant from the big-blind seat on.
    {
      const { x, mover } = await run({ TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) }, ['a3', 'a4'], ['TA', 'TB']);
      expect(mover).toMatchObject({ fromTableId: 'TA', toTableId: 'TB', fromSeat: 5, toSeat: 2 });
      expect(x.t('TB').seats[2]).toMatchObject({ state: 'occupied', playerId: 'a5' });
      expect(x.w.playerSessions.get('S-a5')).toMatchObject({ tableId: 'TB', seatIndex: 2 });
      expect(x.counts()).toEqual([8, 3]);
      expect(x.s2x.stats).toMatchObject({ moves: 1, skippedAbsentMover: 1 });
    }
    // (c) Nobody at TA is present → no move into the 2-alive table (hand end AND pre-deal pass).
    {
      const all = Array.from({ length: 9 }, (_, i) => `a${i}`);
      const { x, mover } = await run({ TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) }, all, ['TA', 'TB']);
      expect(mover).toBeNull();
      expect(x.counts()).toEqual([9, 2]);
      expect(x.s2x.stats.moves).toBe(0);
      expect(x.s2x.stats.skippedAbsentMover).toBeGreaterThanOrEqual(1);
      expect(x.s2x.balanceNow(x.w.tid)).toBe(0);
      expect(x.counts()).toEqual([9, 2]);
      // FIX 1 — at TA's real hand boundary the short-table fill moves the two seats due its big
      // blind, away or not (a3, a4): TB deals only once it has 4. TB (4) is no longer a short
      // target for the balance either, so its TDA move (absent a5) follows in the same boundary.
      const total = x.w.chipsInPlay();
      await boundary(x, 'TA');
      expect(x.counts()).toEqual([6, 5]);
      expect([2, 3, 4].map((i) => x.t('TB').seats[i].playerId)).toEqual(['a3', 'a4', 'a5']);
      expect(x.s2x.short.playersMoved).toBe(2);
      expect(x.s2x.stats.moves).toBe(1);
      expect(x.t('TA').handNumber).toBe(2);                                    // the source still deals its own hand
      expect(x.w.chipsInPlay()).toBe(total);
    }
    // CONTROL: the same all-absent TA, a 3-alive target → the absent big-blind-due seat moves (TDA; S2-5).
    {
      const all = Array.from({ length: 9 }, (_, i) => `a${i}`);
      const { x, mover } = await run({ TA: field('a', 9, 5000, 100), TB: field('b', 3, 5000, 200) }, all, ['TA', 'TB']);
      expect(mover).toMatchObject({ fromTableId: 'TA', toTableId: 'TB', fromSeat: 3, toSeat: 3 });
      expect(x.counts()).toEqual([8, 4]);
      expect(x.s2x.stats).toMatchObject({ moves: 1, skippedAbsentMover: 0 });
    }
  });

  // Review fix-up (2026-10-23): the docs said the switch OFF is "exactly the behaviour
  // before S2"; it stops every balance MOVE, but the fewest-alive placement stays.
  it('S2-16 — the switch OFF stops every balance MOVE, not the placement: late entry and the busted-seat re-entry still take the fewest-alive table; no placement path reads the switch', async () => {
    const off = { QUALIFIER_TABLE_BALANCE: '0' };
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 6, 5000, 200), TC: field('c', 4, 5000, 300) }, env: off });
    bust(x.w, 'TA', [8]);
    const late = x.s2x.late(x.w.mkSocket('S-late'), { tournamentId: x.w.tid, startingStack: 5000 }, { playerId: 'late1', playerName: 'late1', masterPlayerId: 'm-late1' });
    expect(late && late.tableId).toBe('TC');
    expect(x.s2x.balanceNow(x.w.tid)).toBe(0);
    handOn(x.t('TA'));
    await boundary(x, 'TA');
    expect(x.s2x.stats.moves).toBe(0);
    const y = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200) }, env: off });
    bust(y.w, 'TA', [6, 7, 8]);
    bust(y.w, 'TB', [5, 6, 7, 8]);
    y.t('TA').standUp(8);
    const busted = y.s2x.busted(y.w.mkSocket('S-a8c'), { tournamentId: y.w.tid, startingStack: 5000 }, y.w.tm.getTournament(y.w.tid)!, { playerId: 'a8', playerName: 'a8' }, 5000);
    expect(busted && busted.tableId).toBe('TB');
    for (const src of [LATE_SEAT, BUSTED_SEAT, REENTRY]) expect(src).not.toContain('qualifierBalanceOn');
    expect(REENTRY).toContain('reentryTables');
  });

  // ═══════════ FIX 1 (owner 2026-11-25) — a SHORT table never deals while 2+ tables play ═══════════
  // Owner: "While 2 or more tables are in play, a tournament table must never deal with fewer than 4
  // players ... dealing on THAT table pauses until auto-balancing brings it to 4+ (players moved in from
  // fuller tables, or the table broken / merged when the others have room). The final table plays with
  // any number." Every tournament kind; the fill reads no switch. Real autoStartNextHand,
  // tournamentDealHoldReason, restartWaitingTournamentTables, the play gate and the 5 s sweep step.
  /** autoStartNextHand's FIX 1 hold, removed by the CONTROLs (the pre-FIX-1 deal). */
  const HOLD_LINE = "    if (tournamentShortTableHoldsDeal(tId, tableId, 'hand_end', true)) return;\n";
  const heldLogs = (x: Bal) => x.w.logs.filter((l) => l.includes('"event":"tournament_short_table_held"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  const filledLogs = (x: Bal) => x.w.logs.filter((l) => l.includes('"event":"tournament_short_table_filled"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  const seven3 = () => ({ TA: field('a', 7, 5000, 100), TB: field('b', 3, 5000, 200) });

  it('FIX1-1 — [7,3] qualifier: TB (3) is HELD at its own hand end (no deal, logged once, tournamentDealHoldReason short_table); TA\'s next hand end moves the seat due ITS big blind in, TB is re-kicked and deals 4-handed; chips conserved, nobody seatless; CONTROL: without the hold TB deals 3-handed', async () => {
    const x = bal({ layout: seven3() });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    expect(x.s2x.plan(x.w.tid)).toBeNull();                                 // 10 alive: no Rule 1; TB's 3 do not fit TA's 2 free seats
    expect(x.t('TA').startNewHand()).toBe(true);                             // TA mid-hand: no idle table to pull from
    await boundary(x, 'TB');
    expect(x.t('TB').handNumber).toBe(1);                                   // HELD (it used to deal 3-handed here)
    expect(x.s2x.isShort(x.w.tid, 'TB')).toBe(true);
    expect(x.s2x.holdReason('TB', x.w.tid, x.t('TB'))).toBe('short_table');
    expect(heldLogs(x)).toEqual([expect.objectContaining({ tableId: 'TB', alive: 3, tables: 2, via: 'hand_end' })]);
    await boundary(x, 'TB');                                                 // asked again (an elimination elsewhere): still held, logged once
    expect(x.t('TB').handNumber).toBe(1);
    expect(heldLogs(x)).toHaveLength(1);
    expect(x.s2x.episodes.get('TB')).toBe(x.w.tid);
    const d = x.due('TA');
    x.w.scheduled.length = 0;
    await boundary(x, 'TA');                                                 // TA's hand ends: the fill, then the balance
    expect(x.t('TB').seats[3]).toMatchObject({ state: 'occupied', playerId: d.playerId });
    expect(filledLogs(x)).toEqual([expect.objectContaining({ fromTableId: 'TA', toTableId: 'TB', fromAlive: 6, toAlive: 4, via: 'hand_end' })]);
    expect(x.counts()).toEqual([5, 5]);                                      // + the qualifier balance's own move (6 vs 4)
    expect(x.w.scheduled).toContain('TB');                                   // re-kicked
    expect(x.s2x.isShort(x.w.tid, 'TB')).toBe(false);
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TB').handNumber).toBe(2);
    expect(dealt(x.t('TB'))).toBe(5);
    expect(x.s2x.short).toMatchObject({ held: 1, fills: 1, playersMoved: 1, errors: 0, followUpErrors: 0 });
    expect(x.s2x.episodes.has('TB')).toBe(false);
    invariants(x, ['TA', 'TB'], total);

    // CONTROL — the pre-FIX-1 autoStartNextHand (no hold): TB deals 3-handed while two tables play.
    expect(P.autoStart).toContain(HOLD_LINE);
    const ctl = bal({ layout: seven3(), overP: { autoStart: P.autoStart.replace(HOLD_LINE, '') } });
    handOn(ctl.t('TA'));
    handOn(ctl.t('TB'));
    expect(ctl.t('TA').startNewHand()).toBe(true);
    await boundary(ctl, 'TB');
    expect(ctl.t('TB').handNumber).toBe(2);
    expect(dealt(ctl.t('TB'))).toBe(3);
  });

  it('FIX1-2 — the same [7,3] in a tournament that is NOT a qualifier (club / custom / template event / simulation): held, filled at TA\'s hand end ([6,4]: no balance there) and dealt 4-handed; with TA IDLE between hands TB pulls the player at its own hand end and deals at once; CONTROL: without the hold it deals 3-handed', async () => {
    const x = bal({ layout: seven3(), qualifier: false });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    expect(x.t('TA').startNewHand()).toBe(true);
    await boundary(x, 'TB');
    expect(x.t('TB').handNumber).toBe(1);
    expect(heldLogs(x)).toHaveLength(1);
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([6, 4]);
    expect(x.s2x.stats.moves).toBe(0);                                       // the qualifier balance never runs here
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TB').handNumber).toBe(2);
    expect(dealt(x.t('TB'))).toBe(4);
    invariants(x, ['TA', 'TB'], total);
    expect(x.w.seatless()).toEqual([]);

    // The pull: TA idle at its hand boundary (nobody in a hand) — TB takes the player itself and deals.
    const y = bal({ layout: seven3(), qualifier: false });
    handOn(y.t('TA'));
    handOn(y.t('TB'));
    await boundary(y, 'TB');
    expect(y.counts()).toEqual([6, 4]);
    expect(y.t('TB').handNumber).toBe(2);
    expect(dealt(y.t('TB'))).toBe(4);
    expect(heldLogs(y)).toEqual([]);                                         // never held: the pull came first
    expect(filledLogs(y)).toEqual([expect.objectContaining({ fromTableId: 'TA', toTableId: 'TB', via: 'held' })]);

    const ctl = bal({ layout: seven3(), qualifier: false, overP: { autoStart: P.autoStart.replace(HOLD_LINE, '') } });
    handOn(ctl.t('TA'));
    handOn(ctl.t('TB'));
    expect(ctl.t('TA').startNewHand()).toBe(true);
    await boundary(ctl, 'TB');
    expect(dealt(ctl.t('TB'))).toBe(3);
  });

  // (A 5-alive table beside a short one cannot exist outside Rule 1's domain on 9-seat tables — the
  // proof at the FIX 1 block in index.ts — so "the source keeps >= 5" is pinned by fromAlive.)
  it('FIX1-3 — [9,9,3]: a source at its hand end gives ONE (TC 4, it keeps 8); [9,7,3]: the NON-fullest table (7) gives too and keeps 6; chips conserved', async () => {
    const a = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 3, 5000, 300) }, qualifier: false });
    for (const id of ['TA', 'TB', 'TC']) handOn(a.t(id));
    const totalA = a.w.chipsInPlay();
    await boundary(a, 'TB');
    expect(a.counts()).toEqual([9, 8, 4]);
    expect(a.w.chipsInPlay()).toBe(totalA);

    const b = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 7, 5000, 200), TC: field('c', 3, 5000, 300) } });
    for (const id of ['TA', 'TB', 'TC']) handOn(b.t(id));
    expect(b.s2x.plan(b.w.tid)).toBeNull();
    await boundary(b, 'TB');
    expect(b.counts()).toEqual([9, 6, 4]);                                   // TB was not the fullest: it gave anyway
    expect(filledLogs(b)).toEqual([expect.objectContaining({ fromTableId: 'TB', toTableId: 'TC', fromAlive: 6, toAlive: 4 })]);
    expect([...filledLogs(a), ...filledLogs(b)].every((f) => f.fromAlive >= 5)).toBe(true);
  });

  it('FIX1-4 — a LATE ENTRY onto a 1-alive table (the fewest-alive placement): no heads-up first deal (short_table); the next source hand end fills it to 4 and it deals (a non-overflow waiting table: startFreshTournamentTable, waitingDeals)', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TL: field('l', 1, 5000, 300) } });
    expect(x.t('TA').startNewHand()).toBe(true);
    expect(x.t('TB').startNewHand()).toBe(true);                             // both mid-hand: nothing idle to pull from
    const seat = x.s2x.late(x.w.mkSocket('S-late'), { tournamentId: x.w.tid, startingStack: 5000 }, { playerId: 'late1', playerName: 'late1', masterPlayerId: 'm-late1' });
    expect(seat && seat.tableId).toBe('TL');
    await flush();                                                           // its (deferred) seat hook
    expect(x.t('TL').handNumber).toBe(0);                                    // never heads-up
    expect(x.s2x.holdReason('TL', x.w.tid, x.t('TL'))).toBe('short_table');
    expect(heldLogs(x)).toEqual([expect.objectContaining({ tableId: 'TL', alive: 2, via: 'deal_hold' })]);
    const total = x.w.chipsInPlay();
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([7, 9, 4]);
    expect(x.t('TL').handNumber).toBe(1);
    expect(dealt(x.t('TL'))).toBe(4);
    expect(x.s2x.short.waitingDeals).toBe(1);
    expect(x.w.logs.filter((l) => l.includes('"event":"tournament_waiting_table_dealt"'))).toHaveLength(1);
    expect(x.w.chipsInPlay()).toBe(total);
    expect(x.w.seatless()).toEqual([]);
  });

  it('FIX1-5 — restartWaitingTournamentTables (after a break, the early rooms\' deal, a hand-for-hand round) never deals a waiting table short: [9,7,3] deals TA and TB only; the sweep cannot fill TC while both are in a hand; TB\'s hand end fills it and TC\'s first hand is dealt 4-handed', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 7, 5000, 200), TC: field('c', 3, 5000, 300) }, qualifier: false });
    x.s2x.restartWaiting(x.w.tid, { startWaiting: true });
    expect(['TA', 'TB', 'TC'].map((id) => x.t(id).handNumber)).toEqual([1, 1, 0]);
    expect(heldLogs(x)).toEqual([expect.objectContaining({ tableId: 'TC', alive: 3, via: 'restart_waiting' })]);
    x.s2x.sweep();                                                           // TA and TB in a hand: no idle source
    expect(x.counts()).toEqual([9, 7, 3]);
    expect(x.t('TC').handNumber).toBe(0);
    await boundary(x, 'TB');
    expect(x.counts()).toEqual([9, 6, 4]);
    expect(x.t('TC').handNumber).toBe(1);
    expect(dealt(x.t('TC'))).toBe(4);
    expect(x.s2x.short).toMatchObject({ waitingDeals: 1, playersMoved: 1, errors: 0 });
  });

  it('FIX1-6 — the PLAY GATE\'s disqualification leaves a 4-alive table at 3 INSIDE startNewHand: the deal is VETOED (tournament_table_short); the 5 s sweep fills it from an idle table and re-kicks it; it deals 4-handed', async () => {
    const x = bal({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 4, 5000, 200) }, absent: ['b3'], qualifier: false });
    // b3 away (a disconnect's reservation) and suspended (cached): the gate disqualifies him at TB's next deal.
    x.w.reservedSeats.set(203, {
      tableId: 'TB', seatIndex: 3, playerName: 'b3', chips: 5000, expiresAt: Date.now() + 3600e3, cleanupTimer: setTimeout(() => {}, 1e9),
      handsRemaining: 20, tournament: true, masterUserId: 'm-b3',
    });
    x.w.statusCache.set('m-b3', true);
    expect(x.t('TA').startNewHand()).toBe(true);                             // TA mid-hand
    (x.t('TB') as any).currentPhase = GamePhase.HandComplete;
    x.w.m.autoStartNextHand('TB');                                           // 4 alive → it deals → the gate takes b3 → 3
    expect(x.w.tm.getTournament(x.w.tid)!.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(true);
    expect(x.t('TB').handNumber).toBe(0);                                    // vetoed: never dealt 3-handed
    expect(x.s2x.short).toMatchObject({ dealsVetoed: 1, held: 1 });
    expect(heldLogs(x)).toEqual([expect.objectContaining({ tableId: 'TB', via: 'play_gate' })]);
    expect(x.w.m.tournamentHandStartSafety.handStartsVetoed).toBe(0);       // that counter stays the broken-table veto's
    // TA's hand ends and (a missed boundary) nobody deals it: the sweep fills TB from idle TA and re-kicks it.
    foldOut(x.t('TA'));
    x.w.scheduled.length = 0;
    x.s2x.sweep();
    expect(x.counts()).toEqual([6, 4]);
    expect(filledLogs(x)).toEqual([expect.objectContaining({ fromTableId: 'TA', toTableId: 'TB', via: 'sweep' })]);
    expect(x.s2x.short.sweepFills).toBe(1);
    expect(x.w.scheduled).toContain('TB');
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TB').handNumber).toBe(1);
    expect(dealt(x.t('TB'))).toBe(4);
    expect(x.s2x.episodes.has('TB')).toBe(false);
    expect(x.w.seatless()).toEqual([]);
  });

  it('FIX1-7 — the sweep backstop re-kicks a table FIX 1 held that is no longer short and sits idle with no timer (a lost re-kick); never a table FIX 1 did not hold, never a paused tournament', () => {
    const x = bal({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 4, 5000, 200) }, qualifier: false });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    x.s2x.sweep();
    expect(x.w.scheduled).toEqual([]);                                       // nobody FIX 1 held
    x.s2x.episodes.set('TB', x.w.tid);                                       // held, then filled — its re-kick lost
    x.w.tm.pauseTournament(x.w.tid, true);
    x.s2x.sweep();
    expect(x.w.scheduled).toEqual([]);                                       // paused: the resume re-kicks
    x.w.tm.pauseTournament(x.w.tid, false);
    x.s2x.sweep();
    expect(x.w.scheduled).toEqual(['TB']);
    expect(x.s2x.short.sweepRekicks).toBe(1);
    expect(x.w.logs.filter((l) => l.includes('"event":"tournament_short_table_rekicked"'))).toHaveLength(1);
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TB').handNumber).toBe(2);
    expect(x.s2x.episodes.has('TB')).toBe(false);                            // the episode ends at its deal
  });

  it('FIX1-8 — the FINAL table is never held: [5,4] and [6,3] MERGE (Rule 1 — the under-5 planned break runs before the hold); one table left deals 3-handed; a single-table event (no tableIds: Sit & Go) deals heads-up', () => {
    for (const [na, nb] of [[5, 4], [6, 3]]) {
      const w = world({ layout: { TA: field('a', na, 5000, 100), TB: field('b', nb, 5000, 200) } });
      (w.tables.get('TB') as any).currentPhase = GamePhase.HandComplete;
      w.m.autoStartNextHand('TB');
      expect({ na, nb, tables: w.tm.getTournament(w.tid)!.tableIds }).toEqual({ na, nb, tables: ['TA'] });
      expect(w.tm.getAlivePlayersOnTable(w.tid, 'TA')).toHaveLength(9);
      expect(w.logs.filter((l) => l.includes('tournament_short_table_held'))).toEqual([]);
      expect(w.seatless()).toEqual([]);
    }
    const one = world({ layout: { TA: field('a', 3, 5000, 100) } });
    (one.tables.get('TA') as any).currentPhase = GamePhase.HandComplete;
    one.m.autoStartNextHand('TA');
    expect(one.tables.get('TA')!.handNumber).toBe(1);
    expect(one.tables.get('TA')!.seats.filter((s) => s.holeCards.length === 2)).toHaveLength(3);
    const sng = world({ layout: { TA: field('a', 2, 5000, 100) } });
    sng.tm.setTableIds(sng.tid, []);                                         // a single-table event: tableIds stay empty
    (sng.tables.get('TA') as any).currentPhase = GamePhase.HandComplete;
    sng.m.autoStartNextHand('TA');
    expect(sng.tables.get('TA')!.handNumber).toBe(1);
    expect(sng.tables.get('TA')!.seats.filter((s) => s.holeCards.length === 2)).toHaveLength(2);
    expect([...one.logs, ...sng.logs].filter((l) => l.includes('tournament_short_table_held'))).toEqual([]);
  });

  it('FIX1-9 — the hold is decided AFTER the bust check: [7,4] with a 0-chip seat at TB waits for its bust check (b3 still counts alive — never a short_table decision then); once b3 is out TB (3) is held', async () => {
    const hold = deferred();
    const w = world({ layout: { TA: field('a', 7, 5000, 100), TB: field('b', 4, 5000, 200) }, scope: persistenceScope(hold.p) });
    const TA = w.tables.get('TA')!;
    const TB = w.tables.get('TB')!;
    expect(TA.startNewHand()).toBe(true);                                    // TA mid-hand: nothing to pull from
    w.seatLive('S-b1', 'TB', 1, 201, 'm-b1');
    TB.seats[3].chipCount = 0;
    TB.seats[0].chipCount = 10000;
    (TB as any).currentPhase = GamePhase.HandComplete;
    const done = w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 5000 }]);
    await flush();
    w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(0);
    expect(w.m.tournamentHandStartSafety.dealsHeldForBustCheck).toBe(1);   // held for the bust check, nothing else
    expect(w.logs.filter((l) => l.includes('tournament_short_table_held'))).toEqual([]);
    hold.resolve();
    await done;
    await flush();
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'b3')!.eliminated).toBe(true);
    expect(w.scheduled).toContain('TB');                                     // re-kicked by the check
    w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(0);                                           // 3 alive now: held
    expect(w.logs.filter((l) => l.includes('"event":"tournament_short_table_held"'))).toHaveLength(1);
  });

  it('FIX1-10 — the simulation: a BOT is moved by the fill (it sits down as a bot, its AI profile follows the stack); a pre-deal fill while paused (a break end / resume) fills from idle tables, never deals', async () => {
    const aiProfiles = new Map<string, Map<number, any>>();
    const all = [...Array.from({ length: 7 }, (_, i) => `a${i}`), ...Array.from({ length: 3 }, (_, i) => `b${i}`)];
    const x = bal({ layout: seven3(), qualifier: false, absent: all, scope: { aiProfiles } });
    for (const id of ['TA', 'TB']) x.t(id).seats.forEach((s) => { if (s.state === 'occupied') s.isAI = true; });
    const profiles = new Map<number, any>();
    for (let i = 0; i < 7; i++) profiles.set(i, { name: `bot-a${i}` });
    aiProfiles.set('TA', profiles);
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    const total = x.w.chipsInPlay();
    const d = x.due('TA');
    await boundary(x, 'TA');
    expect(x.t('TB').seats[3]).toMatchObject({ state: 'occupied', playerId: d.playerId, isAI: true });
    expect(aiProfiles.get('TB')?.get(3)).toEqual({ name: `bot-${d.playerId}` });
    expect(aiProfiles.get('TA')?.has(d.seat)).toBe(false);
    expect(x.w.chipsInPlay()).toBe(total);

    const p = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 3, 5000, 300) }, qualifier: false });
    expect(p.w.tm.pauseTournament(p.w.tid, true)).toBe(true);
    expect(p.s2x.fillNow(p.w.tid, 'break_end')).toBe(1);
    expect(p.counts()).toEqual([8, 9, 4]);                                   // the fullest first (a tie: table order)
    expect(p.t('TC').handNumber).toBe(0);                                    // paused: never dealt (the break end / resume kicks it)
  });

  // FIX 1 review fix-up (2026-11-25) — the gameState's `tableHold` is 'short_table' only when FIX 1 is
  // really what holds the table: never while the tournament is PAUSED. The early rooms' hold before the
  // first deal (pauseReason 'prestart': a weekly with 12 registrants opens [3,2] for up to 10 minutes),
  // a director's pause and a scheduled break hold every table whatever its count; those tables used to
  // show "Waiting for players to be moved to this table." for the whole pause.
  /** The REAL table state (getVariantInfo + getGameStateForPlayer) and its tableHold line. */
  const GAME_STATE = fnSrc('function getVariantInfo(') + fnSrc('function getGameStateForPlayer(');
  const TABLE_HOLD_LINE = 'stateObj.tableHold = stateTournamentId ? tournamentTableHoldForState(stateTournamentId, table.config.tableId) : null;';
  /** The line before the fix-up (the CONTROL): the short-table predicate alone. */
  const PRE_FIXUP_TABLE_HOLD_LINE = "stateObj.tableHold = stateTournamentId && tournamentTableShortHeld(stateTournamentId, table.config.tableId) ? 'short_table' : null;";
  /** `id`'s tableHold as a spectator's full state shows it, through the REAL getGameStateForPlayer on world `x`. */
  function tableHoldOf(x: Bal, src: string = GAME_STATE) {
    const { exports: g, stubbed } = load(src, {
      tournamentIdOfTable: (id: string) => (x.ids().includes(id) ? x.w.tid : null), tournamentManager: x.w.tm,
      tournamentTableHoldForState: x.s2x.tableHoldForState, tournamentTableShortHeld: x.s2x.isShort,
      PokerTable, GamePhase, MAX_SEATS: 9, playerSessions: new Map(), multiTableSessions: new Map(), reservedSeats: new Map(),
      authSessions: new Map(), turnStartedAtMap: new Map(), TURN_TIMEOUT_MS: 30000, bombPotActive: new Map(), dealersChoiceState: new Map(),
      cardToString: (c: any) => `${c.rank}${c.suit}`, insuranceQuoteForSeat: () => null, tableKindOf: () => 'tournament', rebuyAllowedAt: () => false,
    }, '{ getGameStateForPlayer }');
    expect([...stubbed].filter((n) => /tableHold|ShortHeld|tournamentIdOfTable|tournamentManager/.test(n))).toEqual([]);
    return (id: string) => (g.getGameStateForPlayer(x.t(id), -1) as any).tableHold;
  }

  it('FIX1-11 — tableHold is null while the tournament is PAUSED (early rooms prestart [3,2], a director pause, a break) and \'short_table\' again the moment it runs; the deal rule is unchanged (still short, deal hold \'paused\'); CONTROL: the pre-fix-up line said short_table through the prestart hold', () => {
    expect(GAME_STATE).toContain(TABLE_HOLD_LINE);
    // (a) The early rooms: a weekly with 12 registrants opens [3,2], held before the first deal.
    const e = bal({ layout: { TA: field('a', 3, 5000, 100), TB: field('b', 2, 5000, 200) } });
    expect(e.w.tm.pauseTournament(e.w.tid, true, 'prestart')).toBe(true);
    expect(e.w.tm.getTournament(e.w.tid)!.pauseReason).toBe('prestart');
    const hold = tableHoldOf(e);
    expect([hold('TA'), hold('TB')]).toEqual([null, null]);
    expect([e.s2x.tableHoldForState(e.w.tid, 'TA'), e.s2x.tableHoldForState(e.w.tid, 'TB')]).toEqual([null, null]);
    expect([e.s2x.isShort(e.w.tid, 'TA'), e.s2x.isShort(e.w.tid, 'TB')]).toEqual([true, true]);   // the count did not change
    expect(e.s2x.holdReason('TB', e.w.tid, e.t('TB'))).toBe('paused');                          // what really holds it
    // CONTROL — the line before the fix-up: both early rooms said short_table for the whole hold.
    const pre = tableHoldOf(e, GAME_STATE.replace(TABLE_HOLD_LINE, PRE_FIXUP_TABLE_HOLD_LINE));
    expect([pre('TA'), pre('TB')]).toEqual(['short_table', 'short_table']);
    // The start (the 'prestart' resume): a table still short now IS held by FIX 1, and says so.
    expect(e.w.tm.pauseTournament(e.w.tid, false, 'prestart')).toBe(true);
    expect([hold('TA'), hold('TB')]).toEqual(['short_table', 'short_table']);

    // (b) [7,3] mid-tournament: TB is short, TA is not.
    const x = bal({ layout: seven3() });
    const h = tableHoldOf(x);
    expect([h('TA'), h('TB')]).toEqual([null, 'short_table']);             // CONTROL: running, FIX 1 holds TB
    // A director's pause: the pause holds it.
    expect(x.w.tm.pauseTournament(x.w.tid, true, 'director')).toBe(true);
    expect([h('TA'), h('TB')]).toEqual([null, null]);
    expect(x.s2x.isShort(x.w.tid, 'TB')).toBe(true);
    expect(x.w.tm.pauseTournament(x.w.tid, false, 'director')).toBe(true);
    expect([h('TA'), h('TB')]).toEqual([null, 'short_table']);
    // A scheduled break (the REAL break start / end of TournamentManager and the REAL event handlers).
    // TA's hand runs into it, so the break end's balance / fill find no idle source and TB stays short.
    const t = x.w.tm.getTournament(x.w.tid)!;
    t.config.blindLevels = [...t.config.blindLevels, { sb: 100, bb: 200, ante: 0, duration: 600 }, { sb: 200, bb: 400, ante: 0, duration: 600 }];
    (t.config as any).breaks = { everyLevels: 1, seconds: 300 };
    expect(x.t('TA').startNewHand()).toBe(true);
    expect((x.w.tm as any).startBreakIfDue(x.w.tid)).toBe(true);
    expect(t.pauseReason).toBe('break');
    expect([h('TA'), h('TB')]).toEqual([null, null]);
    (x.w.tm as any).endBreak(x.w.tid);
    expect(t.paused).toBe(false);
    expect(x.counts()).toEqual([7, 3]);
    expect([h('TA'), h('TB')]).toEqual([null, 'short_table']);
    // Off a tournament (a cash table): always present, null.
    const cashHold = tableHoldOf({ ...x, ids: () => [] } as Bal);
    expect(cashHold('TB')).toBeNull();
  });

  it('FIX1-W — wiring + locks: the hold sits in every deal path (after the bust check, the under-5 break and the hand-for-hand gate; after the feed, the fill and the balance; before the deal); every fill caller; the gameState field; the lobby flag; health; manifest tokens', () => {
    const A = P.autoStart;
    const order = [
      'if (tournamentDealWaitsForBustCheck(tableId, tId, table)) {',
      'if (aliveOnTable < 5 && planTournamentRebalance(tId)) {',
      'if (handForHandHoldsDeal(tId, tableId, table)) return;',
      'const fed = feedLoneQualifierTable(tId, tableId, table);',
      'fillShortTournamentTables(tId, tableId, table);',
      'if (!fed) balanceQualifierTables(tId, tableId, table);',
      HOLD_LINE.trim(),
      'const started = table.startNewHand();',
    ].map((s) => ({ s, at: A.indexOf(s) }));
    for (const o of order) expect({ s: o.s, found: o.at > 0 }).toEqual({ s: o.s, found: true });
    for (let i = 1; i < order.length; i++) expect({ after: order[i].s, at: order[i].at > order[i - 1].at }).toEqual({ after: order[i].s, at: true });
    expect(A.split('fillShortTournamentTables(').length).toBe(2);
    const R = fnSrc('function tournamentDealHoldReason(');
    expect(R.indexOf("if (tournamentShortTableHoldsDeal(tournamentId, tableId, 'deal_hold')) return 'short_table';")).toBeGreaterThan(R.indexOf("return 'hand_for_hand'"));
    const W = fnSrc('function restartWaitingTournamentTables(');
    const wHold = W.indexOf("if (tournamentShortTableHoldsDeal(tournamentId, tid, 'restart_waiting')) continue;");
    expect(wHold).toBeGreaterThan(W.indexOf('if (handForHandHoldsDeal(tournamentId, tid, table)) continue;'));
    expect(wHold).toBeLessThan(W.indexOf('table.startNewHand()'));
    expect(fnSrc('function releaseTournamentRebalance(')).toContain("table.vetoHandStart('tournament_table_short');");
    expect(fnSrc('function bootstrapTournamentTables(')).toContain("if (deal && !tournamentShortTableHoldsDeal(tournamentId, tid, 'bootstrap')) {");
    const round = fnSrc('function startHandForHandRound(');
    expect(round).toContain("fillShortTournamentTablesNow(tournamentId, 'hand_for_hand', { rekick: false });");
    expect(round).toContain('tournamentShortTableHolds.hfhMarked++;');
    expect(round.indexOf("fillShortTournamentTablesNow(tournamentId, 'hand_for_hand'")).toBeLessThan(round.indexOf('r.base.set(tid, table.handNumber);'));
    expect(fnSrc('function sweepTournamentRebalances(')).toContain('serviceShortTournamentTables();');
    expect(fnSrc('function runPreStartDeal(')).toContain("fillShortTournamentTablesNow(tournamentId, 'pre_start', { rekick: false });");
    expect(fnSrc('function applyDirectorPause(')).toContain("fillShortTournamentTablesNow(tournamentId, 'resume');");
    expect(P.events).toContain("fillShortTournamentTablesNow(tournamentId, 'break_end');");
    // Review fix-up: the gameState asks tournamentTableHoldForState (never 'short_table' while paused), not the bare predicate.
    expect(fnSrc('function getGameStateForPlayer(')).toContain('stateObj.tableHold = stateTournamentId ? tournamentTableHoldForState(stateTournamentId, table.config.tableId) : null;');
    expect(fnSrc('function getGameStateForPlayer(')).not.toContain('tournamentTableShortHeld(');
    const HS = fnSrc('function tournamentTableHoldForState(');
    expect(HS.indexOf('if (tournamentManager.getTournament(tournamentId)?.paused) return null;')).toBeGreaterThan(0);
    expect(HS.indexOf('if (tournamentManager.getTournament(tournamentId)?.paused) return null;')).toBeLessThan(HS.indexOf('tournamentTableShortHeld(tournamentId, tableId)'));
    expect(SRC.split('tournamentTableHoldForState(').length - 1).toBe(2);          // its definition + the gameState line
    expect(fnSrc('function qualifierListItem(')).toContain('minTablePlayers: 4,');
    expect(fnSrc('function executeShortTableFillMove(')).toContain("m.dstTid, m.dst, m.to, 'short_table')");
    expect(SRC).toContain('shortTableHolds: { ...tournamentShortTableHolds, heldNow: tournamentShortTableEpisodes.size },');
    expect(SRC).toContain('const TOURNAMENT_MIN_TABLE_PLAYERS_TO_DEAL = 4;');
    // Nothing switches the fill off: it reads neither the balance switch nor the overflow cap.
    for (const fn of ['function planShortTableFill(', 'function runShortTableFill(', 'function tournamentShortTableHoldsDeal(']) {
      expect(fnSrc(fn)).not.toMatch(/qualifierBalanceOn|qualifierOverflowTablesMax|qualifierOfTournament/);
    }
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'canonical-features.txt'), 'utf8').split(/\r?\n/).map((l) => l.trim());
    for (const tok of ['tournament_short_table_held', 'tournament_short_table_filled', 'tournament_waiting_table_dealt',
      'tournament_short_table_rekicked', 'tournament_short_table_fill_failed', 'tournament_short_table_fill_refused',
      'tournament_short_table_fill_followup_failed', 'tournament_short_table_check_failed', 'tournament_short_table_sweep_failed',
      'tournament_waiting_table_deal_failed', "return 'short_table';", 'shortTableHolds',
      'TOURNAMENT_MIN_TABLE_PLAYERS_TO_DEAL = 4', 'stateObj.tableHold =', 'tournamentTableHoldForState(', 'minTablePlayers: 4', 'tournament_table_short',
      'fillShortTournamentTables(tId, tableId, table);', 'serviceShortTournamentTables();']) {
      expect({ tok, listed: manifest.includes(tok), inSource: SRC.includes(tok) }).toEqual({ tok, listed: true, inSource: true });
    }
  });

  // Owner 2026-12-27 — the end-of-hand window: a player is never moved off a table whose finished
  // hand is still on screen; the pre-deal passes (sweep, resume, round start) skip it as a source.
  it('2026-12-27 — [9,2]: while TA\'s finished hand is on screen neither the short-table fill nor the balance takes anybody from it (sweep, pre-deal pass, a second boundary); when it is over its own boundary moves them as before', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    x.w.m.noteHandEndWindow('TA', x.t('TA'));
    expect(x.w.m.handEndWindowLeftMs('TA')).toBe(3000);
    const total = x.w.chipsInPlay();
    x.s2x.sweep();
    expect(x.s2x.fillNow(x.w.tid, 'sweep')).toBe(0);
    expect(x.s2x.balanceNow(x.w.tid)).toBe(0);
    expect(x.s2x.balance(x.w.tid, 'TA', x.t('TA'))).toBe(false);
    await boundary(x, 'TA');                                                 // the gate: nothing at all happens there
    expect(x.counts()).toEqual([9, 2]);
    expect(x.t('TA').handNumber).toBe(1);
    jest.advanceTimersByTime(3000);
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([6, 5]);
    expect(x.t('TA').handNumber).toBe(2);
    invariants(x, ['TA', 'TB'], total);
  });

  it('2026-12-27 — a mover never gets a busted seat whose cards are still on the target\'s screen: the next free seat, else the next pass', async () => {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 6, 5000, 200) } });
    handOn(x.t('TA'));
    handOn(x.t('TB'));
    x.w.m.noteHandEndWindow('TB', x.t('TB'));
    // b0 and b1 lost the hand on TB's screen (dealt in, 0 chips, eliminated) and sit in its first seats.
    const TB = x.t('TB');
    const players = x.w.tm.getTournament(x.w.tid)!.players;
    for (const i of [0, 1]) {
      TB.seats[4].chipCount += TB.seats[i].chipCount;
      TB.seats[i].chipCount = 0;
      TB.seats[i].eliminated = true;
      const p = players.find((q) => q.playerId === `b${i}`)!;
      p.eliminated = true;
      p.finishPosition = 15 - i;
      expect(TB.seats[i].holeCards.length).toBe(2);
    }
    await boundary(x, 'TA');
    expect(x.counts()).toEqual([8, 5]);
    expect(TB.seats[0].playerId).toBe('b0');                                 // untouched
    expect(TB.seats[1].playerId).toBe('b1');
    expect(TB.seats[6]).toMatchObject({ state: 'occupied', playerId: 'a3' });
    jest.advanceTimersByTime(3000);                                          // TB's window is over: its first busted seat is free again
    x.s2x.balance(x.w.tid, 'TA', x.t('TA'));
    if (x.t('TA').currentPhase !== GamePhase.HandComplete) foldOut(x.t('TA'));
    x.s2x.balance(x.w.tid, 'TA', x.t('TA'));
    expect(x.counts()).toEqual([7, 6]);
    expect(TB.seats[0].playerId).not.toBe('b0');
  });

  /** TA: 9 seated, a1 lost the hand on its screen (a real hand: he holds cards); its window is open (3 s). */
  function bustedOnScreen(tb: number) {
    const x = bal({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', tb, 5000, 200) } });
    handOn(x.t('TA'));
    x.w.m.noteHandEndWindow('TA', x.t('TA'));
    bust(x.w, 'TA', [1]);
    expect(x.t('TA').seats[1].holeCards).toHaveLength(2);
    expect(x.w.m.handEndWindowLeftMs('TA')).toBe(3000);
    return x;
  }
  const lateInto = (x: Bal, pid: string) => x.s2x.late(x.w.mkSocket(`S-${pid}`), { tournamentId: x.w.tid, startingStack: 5000 }, { playerId: pid, playerName: pid, masterPlayerId: `m-${pid}` });

  it('2026-12-27 — a LATE ENTRY never sits down on a busted seat whose cards are still on screen while another seat is free (another table too); it is still seated there when nothing else is, and as before once the window is over', () => {
    // An empty seat of the SAME table, higher up.
    const same = bustedOnScreen(9);
    same.t('TA').standUp(8);
    const a8 = same.w.tm.getTournament(same.w.tid)!.players.find((p) => p.playerId === 'a8')!;
    a8.eliminated = true;
    expect(lateInto(same, 'late1')).toEqual({ tableId: 'TA', seatIndex: 8 });
    expect(same.t('TA').seats[1]).toMatchObject({ playerId: 'a1', eliminated: true });
    expect(same.t('TA').seats[1].holeCards).toHaveLength(2);
    // Only that busted seat at TA (8 alive), TB full but for a seat (8 alive): TB.
    const other = bustedOnScreen(8);
    expect(lateInto(other, 'late1')).toEqual({ tableId: 'TB', seatIndex: 8 });
    expect(other.t('TA').seats[1].holeCards).toHaveLength(2);
    // Nothing else anywhere: he is seated, not refused.
    const only = bustedOnScreen(9);
    expect(lateInto(only, 'late1')).toEqual({ tableId: 'TA', seatIndex: 1 });
    expect(only.t('TA').seats[1]).toMatchObject({ playerId: 'late1', chipCount: 5000, eliminated: false });
    // The window over: the first placeable seat of the fewest-alive table, as before.
    const over = bustedOnScreen(8);
    jest.advanceTimersByTime(3000);
    expect(lateInto(over, 'late1')).toEqual({ tableId: 'TA', seatIndex: 1 });
  });

  it('2026-12-27 — a RE-ENTRY seconds after his bust: his own dead seat stays on screen while another busted seat is free; else (or once the window is over) his own seat first, as before', () => {
    const again = (x: Bal) => x.s2x.busted(x.w.mkSocket('S-a1b'), { tournamentId: x.w.tid, startingStack: 5000 }, x.w.tm.getTournament(x.w.tid)!, { playerId: 'a1', playerName: 'a1' }, 5000);
    const x = bustedOnScreen(9);
    bust(x.w, 'TB', [8]);                                                    // busted earlier: no cards on TB's screen
    expect(again(x)).toEqual({ tableId: 'TB', seatIndex: 8 });
    expect(x.t('TA').seats[1]).toMatchObject({ playerId: 'a1', eliminated: true });
    expect(x.t('TA').seats[1].holeCards).toHaveLength(2);
    expect(x.w.tm.getTournament(x.w.tid)!.players.find((p) => p.playerId === 'a1')).toMatchObject({ eliminated: false, chips: 5000 });
    expect(x.w.seatless()).toEqual([]);
    const only = bustedOnScreen(9);
    expect(again(only)).toEqual({ tableId: 'TA', seatIndex: 1 });
    const over = bustedOnScreen(9);
    bust(over.w, 'TB', [8]);
    jest.advanceTimersByTime(3000);
    expect(again(over)).toEqual({ tableId: 'TA', seatIndex: 1 });
  });
});

/**
 * Owner 2026-12-27 ("the end of hand thing is sometimes way too fast and people can't see what
 * happened") — a table whose finished hand is still on screen (the end-of-hand window) is treated
 * like a mid-hand one: not broken, nobody moved off it, no seat with cards on screen given away.
 * The hand itself is settled at once: busts, places and prizes never wait.
 */
describe('2026-12-27 — the end-of-hand window: a table break waits for it', () => {
  /** `id` plays one real hand, folded out; its window opens (3 s: someone is there). */
  function endHandWithWindow(w: ReturnType<typeof world>, id: string): PokerTable {
    const t = w.tables.get(id)!;
    expect(t.startNewHand()).toBe(true);
    foldOut(t);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    w.m.noteHandEndWindow(id, t);
    return t;
  }

  it("another table's bust wants to break TB 1 s into TB's window: deferred, everybody stays; TB's own next step breaks it when the window is over, not before", () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) } });
    seatEveryoneLiveExcept(w, 'nobody');
    const TB = endHandWithWindow(w, 'TB');
    const total = w.chipsInPlay();
    expect(w.m.handEndWindowLeftMs('TB')).toBe(3000);
    jest.advanceTimersByTime(1000);
    w.m.handleTableRebalance(w.tid);                                         // TA's bust / the 5 s sweep
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
    expect(TB.seats.filter((s) => s.state === 'occupied')).toHaveLength(4);
    expect(w.m.tournamentBreaksAwaitingHandEnd.get('TB')).toBe(w.tid);
    expect(w.m.handEndWindowStats).toMatchObject({ breaksWaited: 1, errors: 0 });   // one table, one wait
    expect(w.scheduled).toContain('TB');                                     // its next step is armed
    // A stray timer / 'Deal now' inside the window: no break, no deal.
    w.m.autoStartNextHand('TB');
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
    expect(TB.handNumber).toBe(1);
    jest.advanceTimersByTime(2000);
    w.m.autoStartNextHand('TB');
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.m.brokenTournamentTables.has('TB')).toBe(true);
    expect(w.seatless()).toEqual([]);
    expect(w.couldNotPlace()).toEqual([]);
    expect(w.chipsInPlay()).toBe(total);
    expect(TB.handNumber).toBe(1);                                           // a broken table never deals again
    // Its record leaves with the table (removed 5 s after the break).
    expect(w.m.handEndWindows.has('TB')).toBe(true);
    jest.advanceTimersByTime(5000);
    expect(w.tables.has('TB')).toBe(false);
    expect(w.m.handEndWindows.has('TB')).toBe(false);
  });

  it('CONTROL — without the window the same rebalance breaks TB at once (the behaviour before 2026-12-27)', () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) } });
    seatEveryoneLiveExcept(w, 'nobody');
    const TB = w.tables.get('TB')!;
    expect(TB.startNewHand()).toBe(true);
    foldOut(TB);
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
  });

  it('nobody there (no live session, no watcher): the break waits 1.5 s only', () => {
    const w = world({ layout: { TA: field('a', 5, 5000, 100), TB: field('b', 4, 5000, 200) } });
    endHandWithWindow(w, 'TB');
    expect(w.m.handEndWindowLeftMs('TB')).toBe(1500);
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA', 'TB']);
    jest.advanceTimersByTime(1500);
    w.m.autoStartNextHand('TB');
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
  });

  it("the players of a broken table fill empty and old busted seats first; a busted seat whose cards are still on TA's screen only when nothing else is left", () => {
    // TA: 9 seats, 5 alive; a7, a8 busted EARLIER (no cards), a5, a6 busted in the hand on screen.
    const w = world({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    bust(w, 'TA', [7, 8]);
    seatEveryoneLiveExcept(w, 'nobody');
    const TA = endHandWithWindow(w, 'TA');
    for (const i of [7, 8]) TA.seats[i].holeCards = [];
    bust(w, 'TA', [5, 6]);
    expect(TA.seats[5].holeCards.length).toBe(2);
    (w.tables.get('TB') as any).currentPhase = GamePhase.HandComplete;
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.seatless()).toEqual([]);
    expect([5, 6, 7, 8].map((i) => TA.seats[i].playerId)).toEqual(['a5', 'a6', 'b0', 'b1']);
    expect(TA.seats[5].holeCards.length).toBe(2);                            // still there to see
  });

  it('no room but those: the break still seats everybody (a player without a seat is worse than a hidden hand)', () => {
    const w = world({ layout: { TA: field('a', 9, 5000, 100), TB: field('b', 2, 5000, 200) } });
    seatEveryoneLiveExcept(w, 'nobody');
    const TA = endHandWithWindow(w, 'TA');
    bust(w, 'TA', [7, 8]);
    (w.tables.get('TB') as any).currentPhase = GamePhase.HandComplete;
    w.m.handleTableRebalance(w.tid);
    expect(w.tm.getTournament(w.tid)!.tableIds).toEqual(['TA']);
    expect(w.seatless()).toEqual([]);
    expect([7, 8].map((i) => TA.seats[i].playerId)).toEqual(['b0', 'b1']);
  });

  it("a player's 'startHand' inside the window deals nothing (the REAL handler); after it, it deals", async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 6, 5000, 200) } });
    seatEveryoneLiveExcept(w, 'nobody');
    const TA = endHandWithWindow(w, 'TA');
    const s = w.wireSocket('S-a0');
    await s.handlers.startHand({});
    expect(TA.handNumber).toBe(1);
    jest.advanceTimersByTime(3000);
    await s.handlers.startHand({});
    expect(TA.handNumber).toBe(2);
  });

  it('places never wait: the bust check of the hand on screen runs inside the window', async () => {
    const w = world({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 6, 5000, 200) }, scope: persistenceScope(null) });
    seatEveryoneLiveExcept(w, 'nobody');
    const TA = endHandWithWindow(w, 'TA');
    TA.seats[0].chipCount += TA.seats[5].chipCount;
    TA.seats[5].chipCount = 0;
    await w.m.handleHandComplete('TA', [{ seatIndex: 0, amount: 1 }]);
    expect(w.m.handEndWindowLeftMs('TA')).toBe(3000);
    expect(w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === 'a5')).toMatchObject({ eliminated: true, finishPosition: 12 });
    expect(w.tm.getAliveCount(w.tid)).toBe(11);
  });
});

// ═══════════════════════ 2026-10-24 — H: HAND-FOR-HAND at the qualifier seat bubble ══
/**
 * Owner 2026-10-23: "Build it for Sunday" — HAND-FOR-HAND at an online
 * qualifier's SEAT BUBBLE (Sunday: 15 seats to the top 10, so 11 alive), and
 * the TDA companion: players busted in the SAME hand-for-hand hand (at the same
 * or different tables) are placed by their chip count at the START of that hand.
 *
 * Engages only when ALL hold: late registration CLOSED (now > lateRegUntil),
 * 2+ tables in play, alive === seatsForTop + 1 and > 9. Every table is held
 * between hands; when every table is idle and its bust check has run, the
 * round's busts are placed (and only THEN told — never a provisional place) and
 * the next round deals every table ONE hand together. A watchdog releases every
 * held table after 4 minutes (fail OPEN; never during a pause or a break). The
 * runtime switch POST /api/qualifiers/hand-for-hand needs no restart.
 *
 * The REAL autoStartNextHand, handleHandComplete, runTournamentBustCheck,
 * tournamentDealHoldReason, restartWaitingTournamentTables, the bootstrap
 * listener, the 'startHand' handler and the route (the rebalance helpers block
 * holds the hand-for-hand block), on real PokerTables. Every index.ts slice is
 * taken INSIDE the world builder: on 5b8ad77 only these tests fail.
 */
describe('2026-10-24 (owner 2026-10-23: "Build it for Sunday") — H: HAND-FOR-HAND at the qualifier seat bubble; same-hand busts placed by starting stack', () => {
  // require (not import): on 5b8ad77 these names do not exist and the rest of this file must still compile.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const QS: Record<string, any> = require('../src/game/qualifierSchedule');
  const PKG = { 1: 3, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 };   // Sunday: top 10 win seats
  const HOUR = 3600_000;
  const uniq = (xs: string[]) => [...new Set(xs)];
  const json = (l: string) => JSON.parse(l.slice(l.indexOf('{')));

  interface HOpts {
    layout?: Record<string, Entrant[]>;
    /** Earlier busts (bust()): default TA seats 6 and 7 — 13 entrants, 11 alive. */
    earlier?: Record<string, number[]>;
    /** The event's scheduled start (ms); default 3 h 1 min ago = the late window closed a minute ago. null = no scheduledAt. */
    scheduledAt?: number | null;
    seatPackage?: Record<number, number> | null;
    env?: Record<string, string | undefined>;
    scope?: Record<string, unknown>;
    config?: Record<string, unknown>;
    /** qualifierOfTournament answers this many calls, then throws (H12). */
    qotThrowsAfter?: number;
    /** FIX 1 (2026-11-25) — the composed helpers slice rewritten (e.g. a move that throws). */
    helpersOver?: (helpers: string) => string;
  }

  /**
   * A running weekly qualifier with Sunday's seat package on 9-seat tables:
   * default TA 8 seats (a6, a7 busted earlier → 6 alive) + TB 5 = 11 alive, 13
   * entrants. Everyone alive on a live socket. Room emits recorded (with their
   * .except list); scheduleAutoStart is the world's recorder (`scheduled`).
   */
  function hfh(o: HOpts = {}) {
    const QOT = fnSrc('function qualifierOfTournament(');
    const DEAL_HOOK = fnSrc('function scheduleDealAfterTournamentSeat(');
    const SWITCH = [
      fnSrc('function setQualifierHandForHand('),
      fnSrc('function internalTokenMatches('),
      slice("app.post('/api/qualifiers/hand-for-hand'", '\n});\n'),
    ].join('\n');
    expect(P.helpers).toContain('// ===== Hand-for-hand at the qualifier seat bubble');
    const OUT = `
hx.states = handForHandStates; hx.stats = handForHandStats; hx.tripped = handForHandTripped;
hx.holdReason = tournamentDealHoldReason; hx.restartWaiting = restartWaitingTournamentTables;
hx.serviceAll = serviceAllHandForHand; hx.clock = handForHandClockFields; hx.health = handForHandHealth;
hx.noticesTold = handForHandNoticesTold;
hx.isOn = () => qualifierHandForHandOn;
hx.drains = handForHandDrains; hx.pending = handForHandBustPending;
hx.outcome = tournamentEntryOutcomeOfAccount; hx.tellDead = tellDeadTournamentSeat;
hx.bubbleOf = qualifierLateEntryBubbleOf;
hx.short = tournamentShortTableHolds;
`;
    // 2026-10-24 (owner 2026-10-23: "Fix both") — the per-event seat bubble TournamentManager asks
    // (H18 / H19 assign it; on 9c37499 it does not exist and resolves to an inert stub).
    const BUBBLE = SRC.includes('function qualifierLateEntryBubbleOf(') ? fnSrc('function qualifierLateEntryBubbleOf(') : '';
    const hx: Record<string, any> = {};
    const qualifierTournaments = new Map<string, any>();
    const routes = new Map<string, (req: any, res: any) => void>();
    const roomEmits: Array<{ room: string; ev: string; d: any; except: string[] }> = [];
    const ref: { w?: ReturnType<typeof world> } = {};
    const io: any = {
      to: (room: string) => {
        const op: any = { ex: [] as string[] };
        op.except = (ids: string | string[]) => { op.ex = [...op.ex, ...(Array.isArray(ids) ? ids : [ids])]; return op; };
        op.emit = (ev: string, d: any) => roomEmits.push({ room, ev, d, except: op.ex });
        return op;
      },
      emit() {},
      sockets: { get sockets() { return ref.w!.live; } },
    };
    const proc = { env: { INTERNAL_NOTIFY_TOKEN: 'tok', ...(o.env || {}) } as Record<string, string | undefined> };
    let qotCalls = 0;
    const qotScope = o.qotThrowsAfter === undefined ? {} : {
      qualifierOfTournament: (tId: string) => {
        qotCalls++;
        if (qotCalls > o.qotThrowsAfter!) throw new Error('registry read failed');
        for (const [qualId, qt] of qualifierTournaments) if (qt.tournamentId === tId) return { qualId, qt };
        return null;
      },
    };
    const layout = o.layout ?? { TA: field('a', 8, 5000, 100), TB: field('b', 5, 5000, 200) };
    const w = world({
      layout,
      config: o.config,
      over: { helpers: ((h: string) => (o.helpersOver ? o.helpersOver(h) : h))(`${P.helpers}\n${o.qotThrowsAfter === undefined ? QOT : ''}\n${DEAL_HOOK}\n${SWITCH}\n${BUBBLE}\n${OUT}`) },
      scope: {
        ...persistenceScope(null),
        qualifierTournaments, hx, process: proc, io,
        app: { post: (p: string, fn: (req: any, res: any) => void) => { routes.set(p, fn); } }, createHash, timingSafeEqual,
        qualifierLateEntries: { reentrySeatedOnBustedSeat: 0 }, QUALIFIER_BASE_STACK: 5000,
        qualifierWindows: QS.qualifierWindows, seatsForTopWith: QS.seatsForTopWith, qualifierTestTimeScale: QS.qualifierTestTimeScale,
        // 2026-12-06 (owner: "Late entry shouldn't close until atleast 1pm and after that when it reach
        // 10 players") — the early close's rule the per-event resolver answers (H18-H22).
        qualifierLateRegCloseRule: QS.qualifierLateRegCloseRule,
        handForHandApplies: QS.handForHandApplies, qualifierHandForHandOnAtBoot: QS.qualifierHandForHandOnAtBoot,
        qualifierHandForHandWatchdogMs: QS.qualifierHandForHandWatchdogMs, qualifierHandForHandOnText: QS.qualifierHandForHandOnText,
        qualifierHandForHandHardCapMs: QS.qualifierHandForHandHardCapMs, QUALIFIER_HAND_FOR_HAND_STALL_MS: QS.QUALIFIER_HAND_FOR_HAND_STALL_MS,
        QUALIFIER_HAND_FOR_HAND_TEXT: QS.QUALIFIER_HAND_FOR_HAND_TEXT, QUALIFIER_HAND_FOR_HAND_OFF_TEXT: QS.QUALIFIER_HAND_FOR_HAND_OFF_TEXT,
        // 2026-12-08 (owner's pick: the pop-up the first time only) — the REAL notice rule (H25 / H23).
        handForHandNoticePops: QS.handForHandNoticePops,
        ...qotScope,
        ...(o.scope || {}),
      },
    });
    ref.w = w;
    const earlier = o.earlier ?? (o.layout ? {} : { TA: [6, 7] });
    for (const [id, seats] of Object.entries(earlier)) bust(w, id, seats);
    const scheduledAt = o.scheduledAt === null ? undefined : new Date(o.scheduledAt ?? (Date.now() - 3 * HOUR - 60_000)).toISOString();
    qualifierTournaments.set('Q-weekly', {
      qualifierId: 'Q-weekly', tournamentId: w.tid, status: 'running', startingStack: 5000, qualifierType: 'weekly',
      scheduledAt, seatPackage: o.seatPackage === undefined ? PKG : o.seatPackage, players: [],
    });
    // Everyone alive on a live socket (his own account).
    const players = w.tm.getTournament(w.tid)!.players;
    for (const [id, t] of w.tables) {
      t.seats.forEach((s, i) => {
        if (s.state !== 'occupied' || s.eliminated) return;
        const tp = players.find((p) => p.playerId === s.playerId)!;
        w.seatLive(`S-${s.playerId}`, id, i, tp.userId!, `m-${s.playerId}`);
      });
    }
    /** POST /api/qualifiers/hand-for-hand through the REAL route: {status, body}. */
    const post = (body: unknown, token?: string) => {
      const out: { status: number; body: any } = { status: 200, body: null };
      const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
      routes.get('/api/qualifiers/hand-for-hand')!({ headers: token === undefined ? {} : { 'x-internal-token': token }, body }, res);
      return out;
    };
    const t = (id: string) => w.tables.get(id)!;
    const ids = () => [...w.tm.getTournament(w.tid)!.tableIds];
    const lines = (ev: string) => w.logs.filter((l) => l.includes(`"event":"${ev}"`)).map(json);
    const tp = (pid: string) => w.tm.getTournament(w.tid)!.players.find((p) => p.playerId === pid)!;
    return { w, hx, proc, post, t, ids, lines, tp, roomEmits, qualifierTournaments };
  }
  type H = ReturnType<typeof hfh>;

  /** Every hand boundary the (fake) scheduleAutoStart queued, once each, in order. */
  function runScheduled(x: H): string[] {
    const ids = uniq(x.w.scheduled.splice(0));
    for (const id of ids) x.w.m.autoStartNextHand(id);
    return ids;
  }
  /**
   * `tableId`'s hand ends (folded out); each of `busts` loses his whole stack to
   * the first other live seat (chips conserved), then the REAL handleHandComplete
   * (capture → the persistence awaits → the bust check).
   */
  async function endHand(x: H, tableId: string, busts: string[] = []): Promise<void> {
    const t = x.t(tableId);
    if (t.isHandInProgress()) foldOut(t);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    const win = t.seats.findIndex((s) => s.state === 'occupied' && !s.eliminated && s.chipCount > 0 && !busts.includes(s.playerId));
    for (const pid of busts) {
      const i = t.seats.findIndex((s) => s.state === 'occupied' && !s.eliminated && s.playerId === pid);
      expect({ pid, i: i >= 0 }).toEqual({ pid, i: true });
      t.seats[win].chipCount += t.seats[i].chipCount;
      t.seats[i].chipCount = 0;
    }
    await x.w.m.handleHandComplete(tableId, win >= 0 ? [{ seatIndex: win, amount: 1 }] : []);
  }
  /** Both tables idle at a hand end (nothing dealt yet): TA's boundary engages, TB's gathers, round 1 deals both ONE hand. */
  async function toRound1(x: H): Promise<void> {
    for (const id of x.ids()) (x.t(id) as any).currentPhase = GamePhase.HandComplete;
    x.w.m.autoStartNextHand('TA');
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TA').handNumber + x.t('TB').handNumber).toBe(0);
    await flush();
    expect(runScheduled(x)).toEqual(['TA', 'TB']);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);
  }
  const notices = (s: any) => s.emitted.filter(([ev]: [string]) => ev === 'eliminatedToSpectator' || ev === 'playerEliminated');
  const roomBusts = (x: H, pid: string) => x.roomEmits.filter((e) => e.ev === 'playerEliminated' && e.d.playerId === pid);
  const announcements = (x: H) => x.roomEmits.filter((e) => e.ev === 'serverAnnouncement').map((e) => [e.room, e.d.kind, e.d.on]);
  /** Play the tournament out (TournamentManager) and return its final places, sorted. */
  function playOut(x: H, keep: string): number[] {
    const t = playDownTo(x.w, keep);
    expect(t.status).toBe('finished');
    return t.players.map((p) => p.finishPosition).sort((a, b) => a - b);
  }
  const permutation = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('H1 — engaged at the bubble (late close passed, 2 tables, 11 alive, top 10): a table that ends its hand while the other is mid-hand does NOT deal; when both are idle round 1 deals every table ONE hand together; a table that finished its round hand waits again', async () => {
    const x = hfh();
    const TA = x.t('TA');
    const TB = x.t('TB');
    expect(TB.startNewHand()).toBe(true);                                    // TB mid-hand (before hand-for-hand)
    (TA as any).currentPhase = GamePhase.HandComplete;                       // TA at its hand end
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(0);                                           // HELD — 5b8ad77 dealt hand 1 here
    expect(x.lines('qualifier_hand_for_hand_engaged')).toEqual([expect.objectContaining({
      tournamentId: x.w.tid, qualifierId: 'Q-weekly', alive: 11, seatsForTop: 10, tables: 2, watchdogMs: 240_000,
    })]);
    expect(announcements(x)).toEqual([['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true]]);
    expect(x.roomEmits.find((e) => e.ev === 'serverAnnouncement')!.d.message)
      .toBe('Hand-for-hand: 11 players left and the top 10 win seats. Every table now plays one hand at a time; your table waits for the others between hands.');
    expect(x.hx.holdReason('TA', x.w.tid, TA)).toBe('hand_for_hand');
    await flush();
    expect(x.w.scheduled).toEqual([]);                                       // TB still mid-hand: no round yet
    await endHand(x, 'TB');                                                  // TB's (pre-engagement) hand ends
    x.w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(1);                                           // held too
    await flush();
    expect(uniq(x.w.scheduled)).toEqual(['TA', 'TB']);                       // round 1: both kicked in ONE pass
    expect(x.lines('qualifier_hand_for_hand_round')).toEqual([{
      event: 'qualifier_hand_for_hand_round', tournamentId: x.w.tid, round: 1, alive: 11,
      tables: [{ tableId: 'TA', hand: 1, alive: 6 }, { tableId: 'TB', hand: 2, alive: 5 }],
    }]);
    runScheduled(x);
    expect([TA.handNumber, TB.handNumber]).toEqual([1, 2]);                  // each table: exactly ONE hand
    expect(TA.isHandInProgress() && TB.isHandInProgress()).toBe(true);
    // TA ends its round hand while TB is still in its: TA waits (the server timer and a repeated boundary).
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(1);
    expect(x.hx.health()).toMatchObject({ on: true, engagedTotal: 1, rounds: 1, errors: 0, watchdogReleases: 0 });
    expect(x.hx.health().engaged).toEqual([expect.objectContaining({ tournamentId: x.w.tid, qualifierId: 'Q-weekly', round: 1, gathering: false, held: 1 })]);
    // TB ends: round 2 deals both together again.
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(runScheduled(x)).toEqual(['TA', 'TB']);
    expect([TA.handNumber, TB.handNumber]).toEqual([2, 3]);
    expect(x.hx.stats).toMatchObject({ rounds: 2, errors: 0 });
    expect([...x.w.stubbed].filter((n) => /andForHand|qualifierWindows|seatsForTop|qualifierOfTournament/.test(n))).toEqual([]);
  });

  it('H2 — engages ONLY when every condition holds: the late window open, 12 alive, one table, the switch off, no scheduledAt → the table deals at once; the all-hold case holds', async () => {
    const dealsAtOnce = (o: HOpts) => {
      const x = hfh(o);
      for (const id of x.ids()) if (id !== 'TA') expect(x.t(id).startNewHand()).toBe(true);   // the others mid-hand
      (x.t('TA') as any).currentPhase = GamePhase.HandComplete;
      x.w.m.autoStartNextHand('TA');
      return { dealt: x.t('TA').handNumber === 1, engaged: x.lines('qualifier_hand_for_hand_engaged').length };
    };
    expect(dealsAtOnce({ scheduledAt: Date.now() - 1 * HOUR })).toEqual({ dealt: true, engaged: 0 });                      // late registration open
    expect(dealsAtOnce({ scheduledAt: Date.now() - 3 * HOUR })).toEqual({ dealt: true, engaged: 0 });                      // now === lateRegUntil
    expect(dealsAtOnce({ earlier: { TA: [7] } })).toEqual({ dealt: true, engaged: 0 });                                    // 12 alive
    expect(dealsAtOnce({ layout: { TA: field('a', 9, 5000, 100) }, seatPackage: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 } })).toEqual({ dealt: true, engaged: 0 });   // one table at its bubble
    expect(dealsAtOnce({ env: { QUALIFIER_HAND_FOR_HAND: '0' } })).toEqual({ dealt: true, engaged: 0 });                 // the switch off at boot
    expect(dealsAtOnce({ scheduledAt: null })).toEqual({ dealt: true, engaged: 0 });                                      // no schedule
    expect(dealsAtOnce({ seatPackage: null })).toEqual({ dealt: true, engaged: 0 });                                      // the standard top 3
    expect(dealsAtOnce({})).toEqual({ dealt: false, engaged: 1 });                                                        // ALL hold → held
  });

  it('H3 — a table whose round-hand bust check is still pending keeps the round unsettled; when it runs (its re-kick) the round settles and round 2 kicks every table together', async () => {
    let holdNext: Promise<void> | null = null;
    const hold = deferred();
    const x = hfh({ scope: { mergeUserStats: async () => { const h = holdNext; if (h) await h; } } });
    await toRound1(x);
    foldOut(x.t('TB'));
    holdNext = hold.p;
    const tbDone = x.w.m.handleHandComplete('TB', [{ seatIndex: 0, amount: 1 }]);   // its capture is pending…
    holdNext = null;
    expect(x.w.m.tournamentBustChecksPending.get('TB')?.size).toBe(1);
    x.w.m.autoStartNextHand('TB');                                           // S1: waits for its bust check
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');                                           // held
    await flush();
    expect(x.lines('qualifier_hand_for_hand_round')).toHaveLength(1);        // NOT settled: TB's check has not run
    expect(x.w.scheduled.filter((id) => id === 'TA')).toEqual([]);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);
    x.w.scheduled.length = 0;
    hold.resolve();
    await tbDone;
    await flush();
    expect(x.w.scheduled).toEqual(['TB']);                                   // S1's re-kick
    runScheduled(x);                                                         // TB's boundary: held → the round settles
    await flush();
    expect(x.lines('qualifier_hand_for_hand_round').map((l) => l.round)).toEqual([1, 2]);
    expect(runScheduled(x)).toEqual(['TA', 'TB']);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
  });

  it('H4 — same-hand busts at TWO tables are placed by starting stack (a0 9,000 → 10th, b0 3,000 → 11th, although a0\'s check ran first), and told ONLY at the settle, once each, with the FINAL place', async () => {
    const layout = { TA: field('a', 8, 5000, 100), TB: field('b', 5, 5000, 200) };
    layout.TA[0].stack = 9000;
    layout.TB[0].stack = 3000;
    const x = hfh({ layout, earlier: { TA: [6, 7] } });
    const total = x.w.chipsInPlay();
    const sA0 = x.w.live.get('S-a0');
    const sB0 = x.w.live.get('S-b0');
    await toRound1(x);
    await endHand(x, 'TA', ['a0']);                                          // a0's check runs FIRST
    expect(x.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 11 });   // provisional (eliminated at once)
    x.w.m.autoStartNextHand('TA');                                           // held (TB mid-hand)
    await flush();
    await endHand(x, 'TB', ['b0']);                                          // 9 alive → Rule 1 breaks TB into TA
    expect(x.ids()).toEqual(['TA']);
    expect(x.w.seatless()).toEqual([]);
    expect(x.w.couldNotPlace()).toEqual([]);
    // Nothing told yet: no direct notice, no room copy.
    expect([notices(sA0), notices(sB0), roomBusts(x, 'a0'), roomBusts(x, 'b0')]).toEqual([[], [], [], []]);
    runScheduled(x);                                                         // TA's boundary → the settle
    await flush();
    expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);   // 5b8ad77: a0 11th, b0 10th
    expect(notices(sA0)).toEqual([['eliminatedToSpectator', expect.objectContaining({ tournamentId: x.w.tid, tableId: 'TA', position: 10 })]]);
    expect(notices(sB0)).toEqual([['eliminatedToSpectator', expect.objectContaining({ tournamentId: x.w.tid, tableId: 'TA', position: 11 })]]);
    expect(roomBusts(x, 'a0').map((e) => [e.room, e.d.position, e.d.handForHand])).toEqual([['table:TA', 10, true]]);
    expect(roomBusts(x, 'b0').map((e) => [e.room, e.d.position, e.d.handForHand])).toEqual([['table:TA', 11, true]]);
    // Worst place told first.
    expect(x.roomEmits.findIndex((e) => e.ev === 'playerEliminated' && e.d.playerId === 'b0'))
      .toBeLessThan(x.roomEmits.findIndex((e) => e.ev === 'playerEliminated' && e.d.playerId === 'a0'));
    expect(x.lines('qualifier_hand_for_hand_busts_placed')).toEqual([{
      event: 'qualifier_hand_for_hand_busts_placed', tournamentId: x.w.tid, round: 1, running: true,
      busts: [
        { playerId: 'a0', tableId: 'TA', seatIndex: 0, startStack: 9000, from: 11, to: 10 },
        { playerId: 'b0', tableId: 'TB', seatIndex: 0, startStack: 3000, from: 10, to: 11 },
      ],
    }]);
    expect(x.w.audits.filter((a) => a.action === 'QUALIFIER_HAND_FOR_HAND_PLACES')).toHaveLength(1);
    expect(x.hx.stats).toMatchObject({ bustsPlaced: 2, placesChanged: 2, errors: 0 });
    // 9 alive: the bubble burst — released, everyone told.
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst', rounds: 1, alive: 9 })]);
    expect(x.w.chipsInPlay()).toBe(total);
    expect(x.w.credits).toEqual([]);
    expect(playOut(x, 'a1')).toEqual(permutation(13));
    expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);
  });

  it('H5 — the bubble bursts (one bust in a round): released (bubble_burst) at the settle, both tables re-kicked, the end announced, the clock fields gone; then a table deals on without waiting', async () => {
    const x = hfh();
    await toRound1(x);
    await endHand(x, 'TA', ['a1']);
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    expect(x.hx.clock(x.w.tid)).toEqual({ handForHand: true, handForHandRound: 1, handForHandText: 'Hand-for-hand: waiting for the other tables to finish their hand' });
    await flush();
    expect(x.tp('a1').finishPosition).toBe(11);
    expect(notices(x.w.live.get('S-a1'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([{ event: 'qualifier_hand_for_hand_ended', tournamentId: x.w.tid, reason: 'bubble_burst', rounds: 1, alive: 10 }]);
    expect(announcements(x).slice(-2)).toEqual([['table:TA', 'hand_for_hand', false], ['table:TB', 'hand_for_hand', false]]);
    expect(x.roomEmits.filter((e) => e.ev === 'serverAnnouncement').pop()!.d.message).toBe('Hand-for-hand is over: normal play resumes.');
    expect(x.hx.clock(x.w.tid)).toEqual({});
    expect(x.hx.health()).toMatchObject({ engaged: [], released: expect.objectContaining({ bubble_burst: 1 }) });
    expect(runScheduled(x)).toEqual(['TA', 'TB']);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([4, 2]);    // TA dealt twice while TB is mid-hand
  });

  it('H6 — a table BROKEN mid-round (its 2 busts → 9 alive → Rule 1 breaks idle TA into mid-hand TB): the movers sit TB\'s hand out with their stacks exact; the round settles on TB alone; the busts are placed by starting stack; released', async () => {
    const layout = { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) };
    layout.TA[1].stack = 4000;
    layout.TA[2].stack = 7000;
    const x = hfh({ layout });
    const total = x.w.chipsInPlay();
    await toRound1(x);
    const before = new Map(['a0', 'a3', 'a4', 'a5'].map((pid) => [pid, x.t('TA').seats.find((s) => s.playerId === pid)!]));
    await endHand(x, 'TA', ['a1', 'a2']);
    expect(x.ids()).toEqual(['TB']);                                         // TA broken into TB
    const TB = x.t('TB');
    expect(TB.isHandInProgress()).toBe(true);
    for (const [pid, old] of before) {
      const s = TB.seats.find((z) => z.state === 'occupied' && z.playerId === pid)!;
      expect({ pid, folded: s.folded, cards: s.holeCards.length, chips: s.chipCount }).toEqual({ pid, folded: true, cards: 0, chips: old.chipCount });
    }
    expect(x.w.seatless()).toEqual([]);
    expect(x.w.couldNotPlace()).toEqual([]);
    expect([notices(x.w.live.get('S-a1')), notices(x.w.live.get('S-a2'))]).toEqual([[], []]);
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_busts_placed')[0].busts.map((b: any) => [b.playerId, b.startStack, b.to])).toEqual([['a1', 4000, 11], ['a2', 7000, 10]]);
    expect(notices(x.w.live.get('S-a1'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11, tableId: 'TB' })]]);
    expect(notices(x.w.live.get('S-a2'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 10, tableId: 'TB' })]]);
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst', alive: 9 })]);
    expect(x.w.chipsInPlay()).toBe(total);
    expect(playOut(x, 'b0')).toEqual(permutation(11));
  });

  it('H7 — the WATCHDOG fails OPEN: a round STUCK (TB never acts again) is checked at 4 minutes, given the 90 s stall window, then releases every held table (logged, counted, durable audit), trips the event (it deals on at the bubble); {on:1} re-arms it', async () => {
    const x = hfh();
    await toRound1(x);
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');                                           // held; TB stuck mid-hand
    x.w.scheduled.length = 0;
    jest.advanceTimersByTime(240_000);
    // Review fix-up — at 4 minutes TB is first SAMPLED (a hand in progress): more time, logged once.
    expect(x.hx.stats).toMatchObject({ watchdogReleases: 0, watchdogExtensions: 1 });
    expect(x.lines('qualifier_hand_for_hand_watchdog_extended')).toEqual([expect.objectContaining({ round: 1, heldMs: 240_000, playing: ['TB'], hardCapMs: 600_000, stallMs: 90_000 })]);
    jest.advanceTimersByTime(90_000 - 1);
    expect(x.hx.stats.watchdogReleases).toBe(0);
    expect(x.w.scheduled).toEqual([]);
    jest.advanceTimersByTime(1);                                             // 90 s with no progress at TB: STALLED
    expect(x.hx.stats).toMatchObject({ watchdogReleases: 1, watchdogExtensions: 1, released: expect.objectContaining({ watchdog: 1 }), errors: 0 });
    expect(x.lines('qualifier_hand_for_hand_watchdog_extended')).toHaveLength(1);
    const line = x.lines('qualifier_hand_for_hand_watchdog_released')[0];
    expect(line).toMatchObject({ tournamentId: x.w.tid, round: 1, heldMs: 330_000, cause: 'stalled', stalled: ['TB'], held: ['TA'] });
    expect(x.hx.health().drains).toEqual([]);                                // no bust recorded, one table in flight: nothing to keep open
    expect(line.waitingOn).toEqual([expect.objectContaining({ tableId: 'TB', handNumber: 1, base: 0, bustCheckPending: false })]);
    expect(x.w.audits.filter((a) => a.action === 'QUALIFIER_HAND_FOR_HAND_WATCHDOG')).toHaveLength(1);
    expect([...x.hx.tripped]).toEqual([x.w.tid]);
    expect(x.hx.health().tripped).toEqual([x.w.tid]);
    expect(x.w.scheduled).toContain('TA');                                   // released → kicked
    runScheduled(x);
    expect(x.t('TA').handNumber).toBe(2);
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');                                           // tripped: no hand-for-hand although 11 alive / 2 tables
    expect(x.t('TA').handNumber).toBe(3);
    expect(x.post({ on: 1 }, 'tok').body).toEqual({ success: true, previous: true, on: true, released: 0, rearmed: 1 });
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    expect(x.t('TA').handNumber).toBe(3);                                    // held again
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(2);
  });

  it('H8 — the watchdog never fires during a director pause or a scheduled break; busts are placed and told during the pause; the resume / break end starts ONE new round with every table dealt once', async () => {
    // (a) A director pause of 12 minutes with TA held: no release; the sweep settles the round → gathering; resume → round 2.
    {
      const x = hfh();
      await toRound1(x);
      await endHand(x, 'TA');
      x.w.m.autoStartNextHand('TA');
      expect(x.w.tm.pauseTournament(x.w.tid, true)).toBe(true);
      await endHand(x, 'TB');
      x.w.m.autoStartNextHand('TB');                                         // paused: holds before the gate
      jest.advanceTimersByTime(6 * 60_000);
      x.hx.serviceAll();                                                     // the 5 s sweep
      expect(x.hx.stats).toMatchObject({ watchdogReleases: 0, rounds: 1 });
      expect(x.hx.health().engaged).toEqual([expect.objectContaining({ round: null, gathering: true })]);
      jest.advanceTimersByTime(6 * 60_000);
      expect(x.hx.stats.watchdogReleases).toBe(0);
      expect(x.w.tm.pauseTournament(x.w.tid, false)).toBe(true);
      x.w.m.autoStartNextHand('TA');                                         // the resume's re-kick (applyDirectorPause)
      x.w.m.autoStartNextHand('TB');
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);
      await flush();
      expect(runScheduled(x)).toEqual(['TA', 'TB']);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
      expect(x.hx.stats).toMatchObject({ rounds: 2, watchdogReleases: 0, errors: 0 });
    }
    // (b) A bust in the round that ran into the pause: placed and TOLD during the pause (the bubble burst → released; nothing dealt while paused).
    {
      const x = hfh();
      await toRound1(x);
      await endHand(x, 'TA', ['a1']);
      x.w.m.autoStartNextHand('TA');
      expect(x.w.tm.pauseTournament(x.w.tid, true)).toBe(true);
      await endHand(x, 'TB');
      x.w.m.autoStartNextHand('TB');
      expect(notices(x.w.live.get('S-a1'))).toEqual([]);
      x.hx.serviceAll();
      expect(notices(x.w.live.get('S-a1'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
      expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst' })]);
      runScheduled(x);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);   // paused: nothing dealt
    }
    // (c) A SCHEDULED break (after level 1, 300 s) while TA is held: the watchdog re-arms through it; its end deals round 2.
    {
      const x = hfh({ config: { blindLevels: [{ sb: 100, bb: 200, ante: 0, duration: 60 }, { sb: 150, bb: 300, ante: 0, duration: 3600 }], breaks: { everyLevels: 1, seconds: 300 } } });
      await toRound1(x);
      await endHand(x, 'TA');
      x.w.m.autoStartNextHand('TA');
      jest.advanceTimersByTime(60_000);                                      // the break starts
      expect(x.w.tm.getTournament(x.w.tid)!.pauseReason).toBe('break');
      await endHand(x, 'TB');
      x.w.m.autoStartNextHand('TB');
      jest.advanceTimersByTime(299_000);
      expect(x.hx.stats.watchdogReleases).toBe(0);
      x.w.scheduled.length = 0;
      jest.advanceTimersByTime(1_000);                                       // the break ends: every table re-kicked
      expect(x.w.tm.getTournament(x.w.tid)!.paused).toBe(false);
      expect(runScheduled(x)).toEqual(['TA', 'TB']);                         // both held: the round settles
      await flush();
      expect(runScheduled(x)).toEqual(['TA', 'TB']);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
      jest.advanceTimersByTime(200_000);
      expect(x.hx.stats).toMatchObject({ watchdogReleases: 0, rounds: 2, errors: 0 });
    }
    // (d) A pause while a table is still DUE its round hand: after the resume that hand gets the full watchdog
    //     time (the paused time never counts — no 5 s sweep needed): a 3m50s hand right after the resume is fine.
    {
      const x = hfh();
      for (const id of x.ids()) (x.t(id) as any).currentPhase = GamePhase.HandComplete;
      x.w.m.autoStartNextHand('TA');
      x.w.m.autoStartNextHand('TB');
      await flush();                                                         // round 1 (the watchdog runs from here)
      expect(uniq(x.w.scheduled.splice(0))).toEqual(['TA', 'TB']);
      x.w.m.autoStartNextHand('TA');                                         // TA deals its round hand…
      expect(x.w.tm.pauseTournament(x.w.tid, true)).toBe(true);              // …the pause lands before TB's
      x.w.m.autoStartNextHand('TB');                                         // paused: TB still DUE (hand 0)
      await endHand(x, 'TA');
      x.w.m.autoStartNextHand('TA');
      jest.advanceTimersByTime(270_000);                                     // 4m30s paused
      expect(x.hx.stats.watchdogReleases).toBe(0);
      expect(x.w.tm.pauseTournament(x.w.tid, false)).toBe(true);
      x.w.m.autoStartNextHand('TA');                                         // the resume's re-kick
      x.w.m.autoStartNextHand('TB');
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]); // TB dealt its round hand; TA holds
      jest.advanceTimersByTime(230_000);                                     // TB's hand runs 3m50s after the resume
      expect(x.hx.stats.watchdogReleases).toBe(0);
      expect(x.hx.health().engaged).toEqual([expect.objectContaining({ round: 1 })]);
      await endHand(x, 'TB');
      x.w.m.autoStartNextHand('TB');
      await flush();
      expect(runScheduled(x)).toEqual(['TA', 'TB']);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
      expect(x.hx.stats).toMatchObject({ rounds: 2, watchdogReleases: 0, errors: 0 });
    }
  });

  it('H9 — POST /api/qualifiers/hand-for-hand: 403 without / with a wrong token, 403 with no token configured, 400 for a bad value; {on:0} while engaged releases AT ONCE (the held table kicked and dealt; the recorded bust told when TB\'s round hand, still in flight, has ended — the drain); {on:1} answers previous:false', async () => {
    const x = hfh();
    expect(x.post({ on: 0 })).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    expect(x.post({ on: 0 }, 'nope')).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    expect(x.post({ on: 'x' }, 'tok')).toEqual({ status: 400, body: { success: false, error: 'on must be 0, 1, true or false', on: true } });
    expect(x.hx.isOn()).toBe(true);
    const unset = hfh({ env: { INTERNAL_NOTIFY_TOKEN: undefined } });
    expect(unset.post({ on: 0 }, 'tok').status).toBe(403);
    expect(unset.hx.isOn()).toBe(true);
    await toRound1(x);
    await endHand(x, 'TA', ['a1']);
    x.w.m.autoStartNextHand('TA');                                           // held; a1's notice waits
    expect(notices(x.w.live.get('S-a1'))).toEqual([]);
    x.w.scheduled.length = 0;
    expect(x.post({ on: 0 }, 'tok')).toEqual({ status: 200, body: { success: true, previous: true, on: false, released: 1, rearmed: 0 } });
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'switch_off' })]);
    expect(x.lines('qualifier_hand_for_hand_set')).toEqual([expect.objectContaining({ previous: true, on: false, released: 1, actor: 'internal:hand_for_hand' })]);
    expect(x.w.audits.filter((a) => a.action === 'QUALIFIER_HAND_FOR_HAND_SET')).toEqual([{ actor: 'internal:hand_for_hand', action: 'QUALIFIER_HAND_FOR_HAND_SET', d: { previous: true, on: false, released: 1, rearmed: 0 } }]);
    expect(runScheduled(x)).toEqual(['TA']);
    expect(x.t('TA').handNumber).toBe(2);                                    // dealt at once (never held by the drain)
    // Review fix-up — TB's round hand is still being played: the round's bust batch stays open (the DRAIN).
    expect(notices(x.w.live.get('S-a1'))).toEqual([]);
    expect(x.lines('qualifier_hand_for_hand_drain_open')).toEqual([expect.objectContaining({ round: 1, reason: 'switch_off', waitingOn: ['TB'], busts: ['a1'] })]);
    expect(x.hx.health().drains).toEqual([expect.objectContaining({ tournamentId: x.w.tid, round: 1, reason: 'switch_off', waiting: ['TB'], busts: 1 })]);
    expect(x.hx.pending(x.w.tid, 'a1')).toBe(true);
    await endHand(x, 'TB');                                                  // TB's round hand ends (nobody busts)
    x.w.m.autoStartNextHand('TB');                                           // its boundary: the drain is checked
    await flush();
    expect(notices(x.w.live.get('S-a1'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
    expect(x.lines('qualifier_hand_for_hand_drain_closed')).toEqual([expect.objectContaining({ round: 1, why: 'settled', busts: 1 })]);
    expect(x.hx.health()).toMatchObject({ drains: [], drainsOpened: 1, drainsClosed: { settled: 1, cap: 0, tournament_over: 0, replaced: 0 } });
    expect(x.hx.pending(x.w.tid, 'a1')).toBe(false);
    expect(x.post({ on: 1 }, 'tok').body).toEqual({ success: true, previous: false, on: true, released: 0, rearmed: 0 });
    expect(x.hx.stats.switchChanges).toBe(2);
  });

  it('H10 — the client\'s startHand: a held HandComplete table does not deal; a held WaitingForPlayers table is answered tournament_hand_held, reason \'hand_for_hand\' (then dealt by the round)', async () => {
    const x = hfh();
    (x.t('TA') as any).currentPhase = GamePhase.HandComplete;               // TA at a hand end; TB never dealt (WaitingForPlayers)
    x.w.m.autoStartNextHand('TA');                                           // engaged, TA held
    const sA = x.w.wireSocket('S-a1');
    await sA.handlers.startHand();
    expect(x.t('TA').handNumber).toBe(0);
    expect(sA.emitted.filter(([ev]: [string]) => ev === 'error')).toEqual([]);
    const sB = x.w.wireSocket('S-b1');
    await sB.handlers.startHand();
    expect(x.t('TB').handNumber).toBe(0);
    expect(sB.emitted.filter(([ev]: [string]) => ev === 'error')).toEqual([['error', { message: 'The tournament deals the next hand itself.', code: 'tournament_hand_held', reason: 'hand_for_hand' }]]);
    await flush();                                                           // both idle → round 1
    expect(x.t('TB').handNumber).toBe(1);                                    // the waiting table dealt by the round
    runScheduled(x);
    expect(x.t('TA').handNumber).toBe(1);
  });

  it('H11 — the 5 s sweep: a FINISHED tournament\'s state is dropped (watchdog cleared, the waiting notice told with its place as it stands); a settled round no table re-entered is serviced', async () => {
    {
      const x = hfh();
      await toRound1(x);
      await endHand(x, 'TA', ['a1']);
      x.w.m.autoStartNextHand('TA');
      playDownTo(x.w, 'a0');
      expect(x.w.tm.getTournament(x.w.tid)!.status).toBe('finished');
      expect(notices(x.w.live.get('S-a1'))).toEqual([]);
      x.hx.serviceAll();
      expect(x.hx.health().engaged).toEqual([]);
      expect(x.hx.stats.released.tournament_over).toBe(1);
      expect(notices(x.w.live.get('S-a1'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
      jest.advanceTimersByTime(10 * 60_000);
      expect(x.lines('qualifier_hand_for_hand_watchdog_released')).toEqual([]);
    }
    {
      const x = hfh({ layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) } });
      await toRound1(x);
      await endHand(x, 'TA', ['a1', 'a2']);                                  // TA broken into TB
      await endHand(x, 'TB');                                                // …and nobody re-enters a boundary
      expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([]);
      x.hx.serviceAll();
      expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst' })]);
      expect(notices(x.w.live.get('S-a1')).length + notices(x.w.live.get('S-a2')).length).toBe(2);
    }
  });

  it('H12 — the hand-for-hand code never throws into a deal: a registry read that throws (in the gate, or after engagement in the round service) → counted, tripped, released, and the table DEALS', async () => {
    // (a) the gate's very first read throws.
    {
      const x = hfh({ qotThrowsAfter: 0 });
      expect(x.t('TB').startNewHand()).toBe(true);
      (x.t('TA') as any).currentPhase = GamePhase.HandComplete;
      x.w.m.autoStartNextHand('TA');
      expect(x.t('TA').handNumber).toBe(1);                                  // dealt
      expect(x.hx.stats.errors).toBe(1);
      expect([...x.hx.tripped]).toEqual([x.w.tid]);
      expect(x.lines('qualifier_hand_for_hand_failed')).toEqual([expect.objectContaining({ where: 'gate', tableId: 'TA', error: 'registry read failed' })]);
    }
    // (b) engaged fine, then the round service's read throws.
    {
      const x = hfh({ qotThrowsAfter: 1 });
      expect(x.t('TB').startNewHand()).toBe(true);
      (x.t('TA') as any).currentPhase = GamePhase.HandComplete;
      x.w.m.autoStartNextHand('TA');
      expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(1);
      await endHand(x, 'TB');
      x.w.m.autoStartNextHand('TB');
      await flush();
      expect(x.hx.stats).toMatchObject({ errors: 1, released: expect.objectContaining({ error: 1 }) });
      expect([...x.hx.tripped]).toEqual([x.w.tid]);
      expect(runScheduled(x)).toEqual(['TA', 'TB']);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 2]);   // both DEAL
    }
  });

  it('H13 — wiring: the gate sits in every deal path (after the pause / bust-check / break / under-5 holds, before the feed and the balance); the room notice of a round bust waits; durable audits; health; the sweep; the boot switch; the manifest', () => {
    const A = fnSrc('function autoStartNextHand(tableId: string): void {');
    const gate = A.indexOf('if (handForHandHoldsDeal(tId, tableId, table)) return;');
    expect(gate).toBeGreaterThan(A.indexOf('if (aliveOnTable < 5 && planTournamentRebalance(tId)) {'));
    expect(gate).toBeGreaterThan(A.indexOf('if (tournamentDealWaitsForBustCheck(tableId, tId, table)) {'));
    expect(gate).toBeLessThan(A.indexOf('const fed = feedLoneQualifierTable(tId, tableId, table);'));
    const R = fnSrc('function tournamentDealHoldReason(');
    expect(R).toContain("if (handForHandHoldsDeal(tournamentId, tableId, table)) return 'hand_for_hand';");
    expect(R.indexOf("return 'hand_for_hand'")).toBeGreaterThan(R.indexOf("return 'rebalance_pending'"));
    const W = fnSrc('function restartWaitingTournamentTables(');
    const wg = W.indexOf('if (handForHandHoldsDeal(tournamentId, tid, table)) continue;');
    expect(wg).toBeGreaterThan(W.indexOf('if (!opts.startWaiting || t.paused) continue;'));
    expect(wg).toBeLessThan(W.indexOf('table.startNewHand()'));
    const ev = P.events.slice(P.events.indexOf("if (event === 'playerEliminated') {"));
    expect(ev).toContain('if (!handForHandNoticeDeferred(data?.playerId)) {');
    expect(ev.indexOf('handleTableRebalance(tournamentId);')).toBeGreaterThan(ev.indexOf('if (!handForHandNoticeDeferred('));
    const B = fnSrc('function runTournamentBustCheck(');
    expect(B).toContain('handForHandQuietBust = seat.playerId;');
    expect(B).toContain('tellTournamentBustNow(');
    const durable = slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);');
    for (const a of ['QUALIFIER_HAND_FOR_HAND_SET', 'QUALIFIER_HAND_FOR_HAND_PLACES', 'QUALIFIER_HAND_FOR_HAND_WATCHDOG']) expect(durable).toContain(`'${a}'`);
    expect(SRC).toContain('handForHand: handForHandHealth(),');
    expect(fnSrc('function sweepTournamentRebalances(')).toContain('serviceAllHandForHand();');
    expect(SRC).toContain('let qualifierHandForHandOn = qualifierHandForHandOnAtBoot(process.env.QUALIFIER_HAND_FOR_HAND);');
    expect(SRC).toContain("app.post('/api/qualifiers/hand-for-hand'");
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'canonical-features.txt'), 'utf8').split(/\r?\n/).map((l) => l.trim());
    // Review fix-up — + the watchdog's extension of a moving round and the drain of a released round.
    for (const tok of ['qualifier_hand_for_hand_engaged', 'qualifier_hand_for_hand_busts_placed', '/api/qualifiers/hand-for-hand',
      'qualifier_hand_for_hand_watchdog_extended', 'qualifier_hand_for_hand_drain_open']) {
      expect({ tok, listed: manifest.includes(tok), inSource: SRC.includes(tok) }).toEqual({ tok, listed: true, inSource: true });
    }
  });

  // ─── Review fix-up (0e6744d) ───
  /** H4's field: a0 (Table 1) starts the round with 9,000, b0 (Table 2) with 3,000; a6 / a7 out earlier → 11 alive. */
  const stacked = () => {
    const layout = { TA: field('a', 8, 5000, 100), TB: field('b', 5, 5000, 200) };
    layout.TA[0].stack = 9000;
    layout.TB[0].stack = 3000;
    return layout;
  };
  /** One action at `tableId`'s seat to act — a check, else a call: the hand MOVES without ending. */
  function act(x: H, tableId: string): void {
    const t = x.t(tableId);
    const i = t.activeSeatIndex;
    expect({ tableId, inHand: t.isHandInProgress(), acting: i >= 0 }).toEqual({ tableId, inHand: true, acting: true });
    expect(t.playerCheck(i) || t.playerCall(i)).toBe(true);
  }
  /** Round 1 dealt; a0 busts at TA (eliminated at once: provisional 11th) and TA holds while TB plays its round hand. */
  async function a0OutTbPlaying(o: HOpts = {}): Promise<H> {
    const x = hfh({ layout: stacked(), earlier: { TA: [6, 7] }, ...o });
    await toRound1(x);
    await endHand(x, 'TA', ['a0']);
    expect(x.tp('a0')).toMatchObject({ eliminated: true, finishPosition: 11 });
    x.w.m.autoStartNextHand('TA');
    await flush();
    expect(x.t('TA').handNumber).toBe(1);                                    // held
    expect(x.t('TB').isHandInProgress()).toBe(true);
    return x;
  }

  it('H14 — the watchdog never trips a SLOW but MOVING round: TB acts every 25 s for 5 minutes (past 4:00); more time is given (logged once, counted), nothing released or tripped; b0\'s bust in that same hand is placed with a0\'s by starting stack (a0 10th, b0 11th) — 0e6744d tripped the event at 4:00 and b0 took 10th and the seat', async () => {
    const x = await a0OutTbPlaying();
    const total = x.w.chipsInPlay();
    for (let k = 0; k < 12; k++) {                                           // TB's round hand: one decision every 25 s
      jest.advanceTimersByTime(25_000);
      act(x, 'TB');
    }
    expect(x.t('TB').isHandInProgress()).toBe(true);
    expect(x.hx.stats).toMatchObject({ watchdogReleases: 0, watchdogExtensions: 1, errors: 0 });
    expect(x.lines('qualifier_hand_for_hand_watchdog_extended')).toEqual([expect.objectContaining({
      tournamentId: x.w.tid, round: 1, heldMs: 240_000, playing: ['TB'], hardCapMs: 600_000, stallMs: 90_000,
    })]);
    expect(x.lines('qualifier_hand_for_hand_watchdog_released')).toEqual([]);
    expect([...x.hx.tripped]).toEqual([]);
    expect(x.t('TA').handNumber).toBe(1);                                    // still held: one hand per round
    expect(notices(x.w.live.get('S-a0'))).toEqual([]);
    await endHand(x, 'TB', ['b0']);                                          // b0 out in the SAME round hand (9 alive → Rule 1)
    runScheduled(x);
    await flush();
    expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);
    expect(notices(x.w.live.get('S-a0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 10 })]]);
    expect(notices(x.w.live.get('S-b0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst', rounds: 1, alive: 9 })]);
    expect(x.w.chipsInPlay()).toBe(total);
    expect(x.w.credits).toEqual([]);
    expect(playOut(x, 'a1')).toEqual(permutation(13));
    expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);
  });

  it('H15 — a release MID-ROUND keeps the round\'s bust batch OPEN for the tables still in their round hand (the drain): (a) the HARD cap (rig scale 12: watchdog 20 s, cap 50 s) fails a moving round open — TA deals at once, a0 is not told a provisional place, b0\'s bust in TB\'s round hand is placed with his (a0 10th, b0 11th); (b) the same with {on:0}; (c) a drain never waits past its cap: a0 is told 11th then, and b0\'s later bust is an ordinary one', async () => {
    // (a) the hard cap.
    {
      const x = await a0OutTbPlaying({ env: { QUALIFIER_TEST_TIME_SCALE: '12' } });
      const total = x.w.chipsInPlay();
      expect(x.hx.health()).toMatchObject({ watchdogMs: 20_000, hardCapMs: 50_000, stallMs: 90_000 });
      x.w.scheduled.length = 0;
      for (let k = 0; k < 4; k++) {                                          // TB moves every 10 s
        jest.advanceTimersByTime(10_000);
        act(x, 'TB');
      }
      expect(x.hx.stats).toMatchObject({ watchdogReleases: 0, watchdogExtensions: 1 });
      jest.advanceTimersByTime(10_000);                                      // 50 s from the round's start: the HARD cap
      expect(x.hx.stats).toMatchObject({ watchdogReleases: 1, released: expect.objectContaining({ watchdog: 1 }), errors: 0 });
      expect(x.lines('qualifier_hand_for_hand_watchdog_released')).toEqual([expect.objectContaining({ round: 1, heldMs: 50_000, cause: 'hard_cap', stalled: [], held: ['TA'] })]);
      expect([...x.hx.tripped]).toEqual([x.w.tid]);
      expect(x.lines('qualifier_hand_for_hand_drain_open')).toEqual([{
        event: 'qualifier_hand_for_hand_drain_open', tournamentId: x.w.tid, round: 1, reason: 'watchdog', waitingOn: ['TB'], busts: ['a0'], capMs: 20_000,
      }]);
      expect(notices(x.w.live.get('S-a0'))).toEqual([]);                    // never a provisional place
      expect(roomBusts(x, 'a0')).toEqual([]);
      expect(runScheduled(x)).toEqual(['TA']);                               // released: TA deals at once
      expect(x.t('TA').handNumber).toBe(2);
      act(x, 'TB');
      await endHand(x, 'TB', ['b0']);                                        // TB's ROUND hand ends: b0 out (9 alive)
      expect(notices(x.w.live.get('S-b0'))).toEqual([]);                    // recorded into the drain
      x.hx.serviceAll();                                                     // the 5 s sweep closes it (TB was broken: no boundary)
      expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);   // 0e6744d: a0 11th, b0 10th
      expect(notices(x.w.live.get('S-a0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 10 })]]);
      expect(notices(x.w.live.get('S-b0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
      expect(roomBusts(x, 'a0').map((e) => [e.d.position, e.d.handForHand])).toEqual([[10, true]]);
      expect(x.lines('qualifier_hand_for_hand_busts_placed')).toEqual([expect.objectContaining({
        round: 1, running: true,
        busts: [
          { playerId: 'a0', tableId: 'TA', seatIndex: 0, startStack: 9000, from: 11, to: 10 },
          { playerId: 'b0', tableId: 'TB', seatIndex: 0, startStack: 3000, from: 10, to: 11 },
        ],
      })]);
      expect(x.lines('qualifier_hand_for_hand_drain_closed')).toEqual([expect.objectContaining({ round: 1, why: 'settled', busts: 2 })]);
      expect(x.hx.health()).toMatchObject({ drains: [], drainsOpened: 1, drainsClosed: expect.objectContaining({ settled: 1 }) });
      expect(x.w.seatless()).toEqual([]);
      expect(x.w.couldNotPlace()).toEqual([]);
      expect(x.w.chipsInPlay()).toBe(total);
      expect(x.w.credits).toEqual([]);
      expect(playOut(x, 'a1')).toEqual(permutation(13));
    }
    // (b) the switch turned off between the two busts.
    {
      const x = await a0OutTbPlaying();
      expect(x.post({ on: 0 }, 'tok').body).toMatchObject({ success: true, on: false, released: 1 });
      expect(notices(x.w.live.get('S-a0'))).toEqual([]);
      expect(runScheduled(x)).toEqual(['TA']);
      await endHand(x, 'TB', ['b0']);
      x.hx.serviceAll();
      expect([x.tp('a0').finishPosition, x.tp('b0').finishPosition]).toEqual([10, 11]);   // 0e6744d: a0 11th, b0 10th
      expect(notices(x.w.live.get('S-a0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 10 })]]);
      expect(playOut(x, 'a1')).toEqual(permutation(13));
    }
    // (c) the drain's cap (the watchdog's length, 4 minutes): notices never wait longer.
    {
      const x = await a0OutTbPlaying();
      x.post({ on: 0 }, 'tok');
      jest.advanceTimersByTime(240_000 - 1);
      expect(notices(x.w.live.get('S-a0'))).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(notices(x.w.live.get('S-a0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 11 })]]);
      expect(x.lines('qualifier_hand_for_hand_drain_closed')).toEqual([expect.objectContaining({ why: 'cap', busts: 1 })]);
      expect(x.hx.health().drains).toEqual([]);
      await endHand(x, 'TB', ['b0']);                                        // after the cap: an ordinary bust, told at once
      expect(x.tp('b0').finishPosition).toBe(10);
      expect(notices(x.w.live.get('S-b0'))).toEqual([['eliminatedToSpectator', expect.objectContaining({ position: 10 })]]);
      expect(playOut(x, 'a1')).toEqual(permutation(13));
    }
  });

  it('H16 — a bust at a table BROKEN mid-round whose removal re-homed his socket (5 s) BEFORE the settle still gets eliminatedToSpectator, on the live table he now watches — 0e6744d sent only the plain toast', async () => {
    const layout = { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) };
    layout.TA[1].stack = 4000;
    layout.TA[2].stack = 7000;
    const x = hfh({ layout });
    await toRound1(x);
    await endHand(x, 'TA', ['a1', 'a2']);                                   // 9 alive → TA broken into mid-hand TB
    expect(x.ids()).toEqual(['TB']);
    jest.advanceTimersByTime(6_000);                                         // TA removed: its watchers re-homed to TB
    const evs = (sid: string) => x.w.live.get(sid).emitted
      .filter(([ev]: [string]) => ['spectatingTournament', 'eliminatedToSpectator', 'playerEliminated'].includes(ev))
      .map(([ev, d]: [string, any]) => [ev, d.tableId ?? null, d.position ?? null]);
    expect(evs('S-a1')).toEqual([['spectatingTournament', 'TB', null]]);
    expect(x.w.playerSessions.has('S-a1')).toBe(false);                    // his dead-seat session ended by the re-home
    expect(x.w.spectators.get('TB')?.has('S-a1')).toBe(true);
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(evs('S-a1')).toEqual([['spectatingTournament', 'TB', null], ['eliminatedToSpectator', 'TB', 11]]);
    expect(evs('S-a2')).toEqual([['spectatingTournament', 'TB', null], ['eliminatedToSpectator', 'TB', 10]]);
    expect(x.w.spectators.get('TB')?.has('S-a1')).toBe(true);               // still watching TB (never moved)
    expect(playOut(x, 'b0')).toEqual(permutation(11));
  });

  it('H17 — while a round bust is not placed yet, a Return / sign-in names NO place (position 0; the dead-seat notice waits for the settle); after the settle his FINAL place, on his other live socket too', async () => {
    const x = await a0OutTbPlaying();
    const auth = x.w.authSessions.get('S-a0');
    expect(x.hx.pending(x.w.tid, 'a0')).toBe(true);
    expect(x.hx.outcome(auth, x.w.tid)).toEqual({ kind: 'eliminated', position: 0 });   // 0e6744d: 11 (provisional)
    const phone = x.w.mkSocket('S-a0-phone');
    x.w.authSessions.set('S-a0-phone', { ...auth });
    x.hx.tellDead(phone, auth, { tournamentId: x.w.tid, playerId: 'a0', playerName: 'a0' });
    expect(notices(phone)).toEqual([]);                                      // 0e6744d: playerEliminated position 11
    await endHand(x, 'TB', ['b0']);
    runScheduled(x);
    await flush();
    expect(x.hx.pending(x.w.tid, 'a0')).toBe(false);
    expect(x.hx.outcome(auth, x.w.tid)).toEqual({ kind: 'eliminated', position: 10 });
    expect(notices(phone)).toEqual([['playerEliminated', { tournamentId: x.w.tid, playerId: 'a0', playerName: 'a0', position: 10 }]]);
    // An ordinary (not hand-for-hand) bust keeps its place in the answer.
    expect(x.hx.outcome(x.w.authSessions.get('S-b0'), x.w.tid)).toEqual({ kind: 'eliminated', position: 11 });
  });

  // 2026-12-06 (owner: "Late entry shouldn't close until atleast 1pm and after that when it reach 10
  // players") — late entry closes at 10 left, never before 1:00 PM. From 1:00 PM the close is ARMED
  // (the bust from 11 to 10 closes it inside that very elimination), which hand-for-hand reads as
  // "late registration settled": it engages at 11 while late entry is still OPEN. A late entry /
  // re-entry that lifts the field back to 12 ends it at the next settle ('not_bubble'); a round bust
  // who re-entered before the settle is never told. Before 1:00 PM it never engages inside the window.
  // (2026-10-24 "Fix both": late entry closed at 11 at any time; H18 / H19 encoded that.)
  /** The scheduled start that makes now 1:10 PM (an 11:00 AM start + 2 h 10 min). */
  const ONE_TEN_PM = () => Date.now() - 2 * HOUR - 10 * 60_000;
  const LATE_SEAT = () => fnSrc('function seatQualifierLateEntrant(');
  /** Engaged at 11 after a0's bust at TA (12 → 11), round 1 dealt on both tables (hands [2, 2]). */
  async function engagedAt11WithLateEntryOpen(x: H): Promise<void> {
    (x.w.tm as any).lateEntryBubbleOf = x.hx.bubbleOf;                       // index.ts assigns it at boot
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(12);
    expect(x.t('TA').startNewHand()).toBe(true);
    expect(x.t('TB').startNewHand()).toBe(true);                             // TB mid-hand
    await endHand(x, 'TA', ['a0']);                                          // the bust check: 12 → 11
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(11);
    x.w.m.autoStartNextHand('TA');
    expect(x.t('TA').handNumber).toBe(1);                                    // HELD
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(runScheduled(x)).toEqual(['TA', 'TB']);                           // round 1: both together
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
  }

  it('H18 — AFTER 1:00 PM (1:10 PM), 12 alive: the REAL bust check takes one player out (12 → 11): late entry stays OPEN (the close is armed) and both tables hold for hand-for-hand at once; the round\'s bust (11 → 10) closes late entry inside that elimination; released bubble_burst', async () => {
    const x = hfh({ scheduledAt: ONE_TEN_PM(), earlier: { TA: [7] } });   // TA 7 alive + TB 5 = 12, 13 entrants
    (x.w.tm as any).lateEntryBubbleOf = x.hx.bubbleOf;
    const TA = x.t('TA');
    const TB = x.t('TB');
    expect(TA.startNewHand()).toBe(true);
    expect(TB.startNewHand()).toBe(true);
    await endHand(x, 'TA', ['a0']);                                          // 12 → 11
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toBeNull();             // open at 11 (251b827: closed here, at any hour)
    expect(x.w.tm.lateEntryCloseArmed(x.w.tid)).toBe(true);
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(1);                                           // HELD: hand-for-hand engaged before 2:00 PM
    expect(x.lines('qualifier_hand_for_hand_engaged')).toEqual([expect.objectContaining({
      tournamentId: x.w.tid, alive: 11, seatsForTop: 10, tables: 2, lateRegClosedAtBubble: false, lateRegCloseArmed: true,
    })]);
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(1);                                           // held too
    await flush();
    expect(runScheduled(x)).toEqual(['TA', 'TB']);                           // round 1: both together
    expect([TA.handNumber, TB.handNumber]).toEqual([2, 2]);
    await endHand(x, 'TA', ['a1']);                                          // the round's bust: 11 → 10
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toMatchObject({ alive: 10, closeAtAlive: 10, playerId: 'a1', trigger: 'elimination' });
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(x.tp('a1').finishPosition).toBe(11);
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'bubble_burst', alive: 10 })]);
    expect(x.hx.stats).toMatchObject({ errors: 0, bustsReentered: 0 });
  });

  it('H18b — BEFORE 1:00 PM (an hour after the start), the same 12 → 11 bust: late entry stays open, the close is NOT armed, hand-for-hand does NOT engage (TA deals on)', async () => {
    const x = hfh({ scheduledAt: Date.now() - 1 * HOUR, earlier: { TA: [7] } });
    (x.w.tm as any).lateEntryBubbleOf = x.hx.bubbleOf;
    const TA = x.t('TA');
    expect(TA.startNewHand()).toBe(true);
    expect(x.t('TB').startNewHand()).toBe(true);
    await endHand(x, 'TA', ['a0']);
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(11);
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toBeNull();
    expect(x.w.tm.lateEntryCloseArmed(x.w.tid)).toBe(false);
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(2);                                           // deals on
    expect(x.lines('qualifier_hand_for_hand_engaged')).toEqual([]);
  });

  it('H19 — two busts in ONE hand after 1:00 PM (12 → 10): the second elimination closes late entry (alive 10) and hand-for-hand never engages (the bubble burst in the same hand)', async () => {
    const x = hfh({ scheduledAt: ONE_TEN_PM(), earlier: { TA: [7] } });
    (x.w.tm as any).lateEntryBubbleOf = x.hx.bubbleOf;
    const TA = x.t('TA');
    expect(TA.startNewHand()).toBe(true);
    expect(x.t('TB').startNewHand()).toBe(true);
    await endHand(x, 'TA', ['a0', 'a1']);
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(10);
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toMatchObject({ alive: 10, closeAtAlive: 10, trigger: 'elimination' });
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(2);                                           // deals on: 10 alive is past the bubble
    expect(x.lines('qualifier_hand_for_hand_engaged')).toEqual([]);
  });

  it('H20 — engaged at 11 after 1:00 PM, late entry open: a LATE ENTRY seated at the HELD table (the REAL seatQualifierLateEntrant) lifts the field to 12; the round settles (not_bubble), both tables are dealt and he is dealt in; the next bust (12 → 11) re-engages', async () => {
    const x = hfh({
      scheduledAt: ONE_TEN_PM(), earlier: { TA: [7] },
      helpersOver: (h) => `${h}\n${LATE_SEAT()}\nhx.seatLate = seatQualifierLateEntrant;\n`,
    });
    await engagedAt11WithLateEntryOpen(x);
    const TA = x.t('TA');
    const TB = x.t('TB');
    await endHand(x, 'TB');                                                  // TB finished its round hand: HELD
    x.w.m.autoStartNextHand('TB');
    expect(TB.handNumber).toBe(2);
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toBeNull();             // late entry is open at 11
    const sock = x.w.mkSocket('S-late');
    const seat = x.hx.seatLate(sock, x.qualifierTournaments.get('Q-weekly'), { playerId: 'late-1', playerName: 'late-1', masterPlayerId: 'm-late-1' });
    expect(seat).toEqual({ tableId: 'TB', seatIndex: 5 });                   // the fewest-alive table: the held one
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(12);
    runScheduled(x);                                                         // the seat's deal kick: still held (TA is in its round hand)
    expect(TB.handNumber).toBe(2);
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([]);
    await endHand(x, 'TA');                                                  // TA's round hand ends: the settle
    x.w.m.autoStartNextHand('TA');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'not_bubble', alive: 12, rounds: 1 })]);
    expect(x.hx.health()).toMatchObject({ engaged: [], released: expect.objectContaining({ not_bubble: 1 }) });
    expect(runScheduled(x).sort()).toEqual(['TA', 'TB']);
    expect([TA.handNumber, TB.handNumber]).toEqual([3, 3]);
    expect(TB.seats[5]).toMatchObject({ state: 'occupied', playerId: 'late-1' });
    expect(TB.seats[5].holeCards).toHaveLength(2);                            // dealt in
    // The next bust (12 → 11): engaged again at the next boundary (the close still armed, still open).
    await endHand(x, 'TA', ['a2']);
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toBeNull();
    x.w.m.autoStartNextHand('TA');
    expect(TA.handNumber).toBe(3);                                           // HELD
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(2);
    expect(x.hx.stats).toMatchObject({ errors: 0 });
  });

  it('H21 — the same on an OVERFLOW table (no placeable seat anywhere — forced with maxOccupiableSeats; structurally unreachable at 11 on 9-seat tables): the late entrant gets a new table whose first deal waits and never blocks the round; the round settles (not_bubble, 12); then the existing overflow rules (the feed; Rule 1 breaks it back once room appears) take over and he is dealt in', async () => {
    const box: { w?: any } = {};
    const tableManager = {
      getTable: (id: string) => box.w?.tables.get(id),
      removeTable: (id: string) => box.w?.tables.delete(id),
      createQuickTable: (name: string, _seats: number, sb: number, bb: number, buyIn: number) => {
        box.w.tables.set('TC', new PokerTable({ tableId: 'TC', tableName: name, smallBlind: sb, bigBlind: bb, minBuyIn: buyIn, maxBuyIn: buyIn * 10, maxPlayers: 9 } as any));
        return 'TC';
      },
    };
    const OVERFLOW = ['function seatQualifierLateEntrant(', 'function openQualifierOverflowTable(', 'function seatQualifierLateEntrantOnOverflowTable(', 'function nextQualifierTableNumber(']
      .map((sig) => fnSrc(sig)).join('\n');
    const x = hfh({
      scheduledAt: ONE_TEN_PM(), layout: { TA: field('a', 6, 5000, 100), TB: field('b', 5, 5000, 200) },
      helpersOver: (h) => `${h}\n${OVERFLOW}\nhx.seatLate = seatQualifierLateEntrant; hx.seatLateOverflow = seatQualifierLateEntrantOnOverflowTable;\n`,
      scope: { tableManager, qualifierEventConfig: QS.qualifierEventConfig, fastModeTables: new Map(), qualifierOverflowCapLabel: QS.qualifierOverflowCapLabel },
    });
    box.w = x.w;
    (x.w.tm as any).lateEntryBubbleOf = x.hx.bubbleOf;
    x.t('TA').maxOccupiableSeats = 6;                                        // every seat of both tables alive: none placeable
    x.t('TB').maxOccupiableSeats = 5;
    await toRound1(x);                                                       // 11 alive after 1:00 PM: engaged (armed), round 1 dealt
    expect(x.lines('qualifier_hand_for_hand_engaged')).toEqual([expect.objectContaining({ alive: 11, lateRegClosedAtBubble: false, lateRegCloseArmed: true })]);
    await endHand(x, 'TB');                                                  // TB finished its round hand: HELD
    x.w.m.autoStartNextHand('TB');
    const sock = x.w.mkSocket('S-late');
    const qt = x.qualifierTournaments.get('Q-weekly');
    const reg = { playerId: 'late-1', playerName: 'late-1', masterPlayerId: 'm-late-1' };
    expect(x.hx.seatLate(sock, qt, reg)).toBeNull();                         // no seat on TA / TB
    expect(x.hx.seatLateOverflow(sock, qt, reg)).toEqual({ tableId: 'TC', seatIndex: 0 });
    expect(x.ids()).toEqual(['TA', 'TB', 'TC']);
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(12);
    const TC = x.t('TC');
    await flush();
    expect(TC.handNumber).toBe(0);                                           // waits (alone; never mid-round)
    expect(x.hx.holdReason('TC', x.w.tid, TC)).not.toBeNull();
    await endHand(x, 'TA');                                                  // TA's round hand ends: the settle WITHOUT TC
    x.w.m.autoStartNextHand('TA');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'not_bubble', alive: 12, rounds: 1 })]);
    // Normal play (nothing of hand-for-hand left): the existing overflow rules take over — TA's next
    // boundary FEEDS the overflow table (its big-blind-due player); FIX 1 holds it short at 2.
    expect(runScheduled(x).sort()).toEqual(['TA', 'TB']);
    await flush();
    expect(x.lines('qualifier_overflow_fed')).toEqual([expect.objectContaining({ fromTableId: 'TA', toTableId: 'TC' })]);
    expect(TC.seats[0]).toMatchObject({ state: 'occupied', playerId: 'late-1' });
    // The artificial seat caps go (real 9-seat tables: room appears), and play goes on — the hand
    // boundaries and the 5 s sweep's steps (the overflow service, the rebalance: Rule 1 breaks the
    // short overflow table back into the free seats) — until he is DEALT IN, wherever the existing
    // overflow / break-back rules seat him.
    x.t('TA').maxOccupiableSeats = 9;
    x.t('TB').maxOccupiableSeats = 9;
    const lateDealt = () => [...x.w.tables.values()].some((t) => t.seats.some((s) => s.state === 'occupied' && !s.eliminated && s.playerId === 'late-1' && s.holeCards.length === 2));
    for (let i = 0; i < 6 && !lateDealt(); i++) {
      x.w.m.serviceQualifierOverflowTables();
      x.w.m.handleTableRebalance(x.w.tid);
      await flush();
      for (const id of x.ids()) {
        const t = x.t(id);
        if (t.isHandInProgress()) await endHand(x, id);
        if (t.currentPhase === GamePhase.HandComplete) x.w.m.autoStartNextHand(id);
        await flush();
      }
    }
    expect(lateDealt()).toBe(true);                                          // dealt in
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(12);
    expect(x.w.seatless()).toEqual([]);
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(1);       // never re-engaged at 12
    expect(x.hx.stats).toMatchObject({ errors: 0 });
  });

  it('H22 — a round bust who RE-ENTERS before the settle (late entry open: a late entry had lifted the field to 12 first) is never told he is out and never re-placed (bustsReentered 1); places stay 1..N', async () => {
    const REENTRY_SEAT = fnSrc('function seatQualifierReentrantOnBustedSeat(');
    const x = hfh({
      scheduledAt: ONE_TEN_PM(), earlier: { TA: [7] },
      helpersOver: (h) => `${h}\n${LATE_SEAT()}\n${REENTRY_SEAT}\nhx.seatLate = seatQualifierLateEntrant; hx.seatReentry = seatQualifierReentrantOnBustedSeat;\n`,
    });
    await engagedAt11WithLateEntryOpen(x);
    await endHand(x, 'TB');                                                  // TB held
    x.w.m.autoStartNextHand('TB');
    expect(x.hx.seatLate(x.w.mkSocket('S-late'), x.qualifierTournaments.get('Q-weekly'), { playerId: 'late-1', playerName: 'late-1', masterPlayerId: 'm-late-1' }))
      .toEqual({ tableId: 'TB', seatIndex: 5 });                             // 12
    await endHand(x, 'TA', ['a1']);                                          // TA's round hand: a1 out, 12 → 11 (no close: 11 > 10)
    expect(x.tp('a1').eliminated).toBe(true);
    expect(x.w.tm.lateEntryClosedAtBubble(x.w.tid)).toBeNull();
    expect(x.hx.pending(x.w.tid, 'a1')).toBe(true);
    // a1 RE-ENTERS before the settle (late entry is open): his own busted seat.
    const sA1 = x.w.live.get('S-a1');
    const tour = x.w.tm.getTournament(x.w.tid)!;
    expect(x.hx.seatReentry(sA1, x.qualifierTournaments.get('Q-weekly'), tour, { playerId: 'a1', playerName: 'a1', masterPlayerId: 'm-a1' }, 5000))
      .toEqual({ tableId: 'TA', seatIndex: 1 });
    expect(x.tp('a1')).toMatchObject({ eliminated: false, finishPosition: 0 });
    x.w.m.autoStartNextHand('TA');                                           // TA's boundary: the settle
    await flush();
    expect(notices(sA1)).toEqual([]);                                        // never told he is out
    expect(roomBusts(x, 'a1')).toEqual([]);
    expect(x.lines('qualifier_hand_for_hand_busts_placed')).toEqual([]);
    expect(x.hx.stats).toMatchObject({ bustsReentered: 1, errors: 0 });
    expect(x.hx.health()).toMatchObject({ bustsReentered: 1 });
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'not_bubble', alive: 12 })]);
    expect(x.tp('a1')).toMatchObject({ eliminated: false });
    expect(playOut(x, 'a2')).toEqual(permutation(14));                       // 13 entrants + the late entrant
  });

  // FIX 1 (owner 2026-11-25: "a tournament table must never deal with fewer than 4 players" while 2+
  // tables play) — at the seat bubble a SHORT table must never keep a round unsettled (the watchdog
  // would trip hand-for-hand for the rest of the bubble, where places award championship seats).
  it('H-FIX1 — a SHORT table at the bubble never wedges a round: (a) the round start fills it from the idle tables (with the balance switch OFF) and both tables deal their round hand; (b) a fill that fails leaves it short: it is marked played (hfhMarked), the round settles on the other table alone and the next one starts; nothing trips', async () => {
    const layout = () => ({ TA: field('a', 9, 5000, 100), TB: field('b', 3, 5000, 200) });
    const gather = async (x: H) => {
      expect(x.w.tm.getAliveCount(x.w.tid)).toBe(11);                       // the bubble (top 10)
      for (const id of x.ids()) (x.t(id) as any).currentPhase = GamePhase.HandComplete;
      x.w.m.autoStartNextHand('TA');
      x.w.m.autoStartNextHand('TB');
      expect(x.t('TA').handNumber + x.t('TB').handNumber).toBe(0);
      await flush();
    };
    // (a) the balance OFF: only FIX 1's fill can bring TB to 4.
    const a = hfh({ layout: layout(), earlier: { TA: [8] }, env: { QUALIFIER_TABLE_BALANCE: '0' } });
    await gather(a);
    expect(a.w.tm.getAlivePlayersOnTable(a.w.tid, 'TB')).toHaveLength(4);
    expect(runScheduled(a)).toEqual(['TA', 'TB']);
    expect([a.t('TA').handNumber, a.t('TB').handNumber]).toEqual([1, 1]);
    expect(a.t('TB').seats.filter((s) => s.holeCards.length === 2)).toHaveLength(4);
    expect(a.hx.short).toMatchObject({ playersMoved: 1, hfhMarked: 0 });
    expect(a.hx.tripped.size).toBe(0);

    // (b) every fill move throws (rolled back): TB stays at 3 — marked played, never waited for.
    const NAME = 'function moveTournamentSeatPointers(';
    const b = hfh({
      layout: layout(), earlier: { TA: [8] }, env: { QUALIFIER_TABLE_BALANCE: '0' },
      helpersOver: (h) => `${h.replace(NAME, 'function moveTournamentSeatPointersReal(')}\nfunction moveTournamentSeatPointers() { throw new Error('fill boom'); }\n`,
    });
    await gather(b);
    expect(b.w.tm.getAlivePlayersOnTable(b.w.tid, 'TB')).toHaveLength(3);
    expect(b.hx.short).toMatchObject({ hfhMarked: 1, errors: 1 });
    expect(runScheduled(b)).toEqual(['TA', 'TB']);
    expect([b.t('TA').handNumber, b.t('TB').handNumber]).toEqual([1, 0]); // TB never dealt 3-handed
    await endHand(b, 'TA');                                                  // TA's round hand ends: the round settles
    b.w.m.autoStartNextHand('TA');
    await flush();
    expect(b.hx.states.get(b.w.tid).rounds).toBe(2);                         // the next round started — no wedge
    expect(b.hx.short.hfhMarked).toBe(2);
    expect(b.hx.tripped.size).toBe(0);
    expect(b.hx.stats).toMatchObject({ errors: 0 });
  });

  // 2026-12-06 (owner, Sun ~11:40 AM MT: "Also need a switch to open registration without
  // restarting the server") — the director's LATE-ENTRY SWITCH (POST /api/qualifiers/late-reg,
  // the REAL switch block) on the REAL hand-for-hand: 'open' ends it at once and it never runs
  // while late entry is held open (the effective late-window end); 'closed' lets it engage.
  // tests/qualifierLateRegSwitch.test.ts covers the rest of the switch.
  it('H23 — the late-entry switch: "open" while hand-for-hand is engaged (2:01 PM, closed by the clock; 11 alive, top 10) ends it AT ONCE (late_reg_open): the held table is dealt, the rooms told; no re-engage at the next boundary while held open; "closed" by the director lets it engage again', async () => {
    const SW = slice('// ===== Director late-entry switch (2026-12-06) =====', '// ===== end director late-entry switch =====\n');
    const x = hfh({
      helpersOver: (h) => `${h}\n${SW}\nhx.lateReg = applyQualifierLateRegSwitch;\n`,
      scope: {
        QUALIFIER_LATE_REG_SWITCH_MAX_MS: QS.QUALIFIER_LATE_REG_SWITCH_MAX_MS, denverClockText: QS.denverClockText,
        qualifierLateRegReopenedText: QS.qualifierLateRegReopenedText, qualifierLateRegExtendedText: QS.qualifierLateRegExtendedText,
        QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT: QS.QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT,
        QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT: QS.QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT,
        parseQualifierLateRegUntil: QS.parseQualifierLateRegUntil, cleanQualifierLateRegBy: QS.cleanQualifierLateRegBy,
        broadcastQualifierUpdate() {},
      },
    });
    await toRound1(x);
    expect(x.hx.states.has(x.w.tid)).toBe(true);
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');                                           // TA held: TB still in its round hand
    expect(x.t('TA').handNumber).toBe(1);
    x.w.scheduled.length = 0;
    const until = Date.now() + 30 * 60_000;
    const r = x.hx.lateReg({ mode: 'open', until: new Date(until).toISOString(), by: 'TD' });
    expect(r).toMatchObject({ status: 200, body: { success: true, changed: true, lateReg: { mode: 'open', lateRegOpen: true, handForHand: false, lateRegUntil: new Date(until).toISOString() } } });
    expect(x.hx.states.has(x.w.tid)).toBe(false);
    expect(x.hx.stats.released).toMatchObject({ late_reg_open: 1 });
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'late_reg_open' })]);
    expect(x.lines('qualifier_late_reg_switch')).toEqual([expect.objectContaining({ mode: 'open', changed: true, handForHandEnded: 'late_reg_open' })]);
    // 2026-12-08 (owner's pick: later on / off flips update the banner without a pop-up) — the
    // director's 'open' ends hand-for-hand QUIETLY: the rooms get "late entry open again" (a real
    // reopen: closed by the clock at 2:00 PM) and the table state, never "Hand-for-hand is over".
    expect(announcements(x)).toEqual([
      ['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true],
      ['table:TA', 'late_reg_reopened', undefined], ['table:TB', 'late_reg_reopened', undefined],
    ]);
    expect(x.hx.clock(x.w.tid)).toEqual({});                                 // the banner is gone
    expect(x.hx.health()).toMatchObject({ noticesQuiet: { on: 0, off: 1 } });
    expect(runScheduled(x)).toEqual(['TA']);
    expect(x.t('TA').handNumber).toBe(2);                                    // dealt at once
    await endHand(x, 'TB');                                                  // TB's round hand ends
    x.w.m.autoStartNextHand('TB');
    expect(x.t('TB').handNumber).toBe(2);                                    // deals on: no re-engage while held open
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(1);
    // Closed by the director: the bubble (11 alive, 2 tables) engages again at the next boundary.
    expect(x.hx.lateReg({ mode: 'closed' }).body).toMatchObject({ changed: true, lateReg: { lateRegClosedReason: 'director', lateRegOpen: false } });
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    expect(x.hx.states.has(x.w.tid)).toBe(true);
    expect(x.t('TA').handNumber).toBe(2);                                    // held
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(2);
    // 2026-12-08 — the SECOND engage is quiet: no new pop-up, but the banner (clock fields) is back.
    expect(announcements(x).filter(([, kind]) => kind === 'hand_for_hand')).toEqual([['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true]]);
    expect(x.hx.clock(x.w.tid)).toMatchObject({ handForHand: true, handForHandText: QS.QUALIFIER_HAND_FOR_HAND_TEXT });
    expect(x.hx.health()).toMatchObject({ noticesQuiet: { on: 1, off: 1 } });
    expect(x.hx.stats).toMatchObject({ errors: 0 });
  });

  // 2026-12-08 (owner's pick, verbatim: "Show 'hand-for-hand on' the first time only. Later on/off
  // flips update the table banner without a pop-up message.") — between 1:00 and 2:00 PM a late
  // entry lifts the field 11 → 12 and a bust drops it back: hand-for-hand flips off and on. Only
  // the FIRST engage and the real end (the bubble bursts: the seats are decided) pop up; every
  // flip still re-broadcasts the tables' state (the banner), and the record leaves with the event.
  it('H25 — flips are quiet: ON pops once; a late entry back to 12 ends it (not_bubble) with NO pop-up; the next bust re-engages with NO pop-up (banner back); the bubble burst pops "Hand-for-hand is over" ONCE; the per-event record is dropped when the tournament ends', async () => {
    const states: string[] = [];
    const x = hfh({
      scheduledAt: ONE_TEN_PM(), earlier: { TA: [7] },
      helpersOver: (h) => `${h}\n${LATE_SEAT()}\nhx.seatLate = seatQualifierLateEntrant;\n`,
      scope: { broadcastGameState: (tid: string) => { states.push(tid); } },
    });
    const hfhNotices = () => announcements(x).filter(([, kind]) => kind === 'hand_for_hand');
    await engagedAt11WithLateEntryOpen(x);
    const TA = x.t('TA');
    const TB = x.t('TB');
    // The first engage: popped to every room, once.
    expect(hfhNotices()).toEqual([['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true]]);
    expect(x.hx.noticesTold.get(x.w.tid)).toEqual({ on: true, off: false });
    // A late entry lifts the field to 12; the round settles: ended (not_bubble) — QUIET.
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    x.hx.seatLate(x.w.mkSocket('S-late'), x.qualifierTournaments.get('Q-weekly'), { playerId: 'late-1', playerName: 'late-1', masterPlayerId: 'm-late-1' });
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(12);
    states.length = 0;
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'not_bubble', alive: 12 })]);
    expect(hfhNotices()).toHaveLength(2);                                    // no "Hand-for-hand is over" for a flip
    expect(x.hx.clock(x.w.tid)).toEqual({});                                 // the banner's fields are gone ...
    expect(states).toEqual(expect.arrayContaining(['TA', 'TB']));            // ... and every table's state was re-sent
    runScheduled(x);
    // The next bust (12 → 11): re-engaged at the next boundary — QUIET, the banner back.
    await endHand(x, 'TA', ['a2']);
    states.length = 0;
    x.w.m.autoStartNextHand('TA');
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(2);
    expect(hfhNotices()).toHaveLength(2);                                    // no second "Hand-for-hand: 11 players left"
    expect(x.hx.clock(x.w.tid)).toMatchObject({ handForHand: true, handForHandText: QS.QUALIFIER_HAND_FOR_HAND_TEXT });
    expect(states).toEqual(expect.arrayContaining(['TA', 'TB']));
    expect(x.hx.health()).toMatchObject({ noticesQuiet: { on: 1, off: 1 }, noticesTold: 1 });
    // The bubble bursts (11 → 10 in the round): the real end POPS, once.
    await endHand(x, 'TB');                                                  // TB was mid-hand: its hand ends, held
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(runScheduled(x).sort()).toEqual(['TA', 'TB']);                    // the round: both together
    expect([TA.handNumber, TB.handNumber]).toEqual([4, 4]);
    await endHand(x, 'TA', ['a3']);
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_ended').map((l) => l.reason)).toEqual(['not_bubble', 'bubble_burst']);
    expect(hfhNotices()).toEqual([
      ['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true],
      ['table:TA', 'hand_for_hand', false], ['table:TB', 'hand_for_hand', false],
    ]);
    expect(x.roomEmits.filter((e) => e.ev === 'serverAnnouncement' && e.d.kind === 'hand_for_hand').pop()!.d.message).toBe(QS.QUALIFIER_HAND_FOR_HAND_OFF_TEXT);
    expect(x.hx.noticesTold.get(x.w.tid)).toEqual({ on: true, off: true });
    // Bounded memory: kept while the event runs, dropped by the sweep once it no longer does.
    x.hx.serviceAll();
    expect(x.hx.noticesTold.has(x.w.tid)).toBe(true);
    (x.w.tm.getTournament(x.w.tid) as any).status = 'finished';
    x.hx.serviceAll();
    expect(x.hx.noticesTold.has(x.w.tid)).toBe(false);
    expect(x.hx.stats).toMatchObject({ errors: 0 });
  });

  // Review fix S1 (2026-12-08) — the bubble burst that decides the seats ALWAYS pops. On 49370c4 an
  // earlier real end that had already shown "over" (here the operator's {on:0}; in the field a burst
  // a director reopen undid, or a watchdog release) made the later REAL burst silent: the seats were
  // decided and the banner just vanished.
  it('H26 — an earlier "over" (the switch turned OFF while engaged: pops once) never silences the REAL burst: {on:1} re-engages QUIETLY (banner back), the bust 11 → 10 (bubble_burst) pops "Hand-for-hand is over" again', async () => {
    const x = hfh();
    const hfhNotices = () => announcements(x).filter(([, kind]) => kind === 'hand_for_hand');
    await toRound1(x);
    expect(hfhNotices()).toEqual([['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true]]);
    // Round 1 settles with no bust (11 alive): round 2 is kicked; the operator turns it OFF first.
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(x.post({ on: 0 }, 'tok').body).toMatchObject({ success: true, previous: true, on: false, released: 1 });
    expect(x.lines('qualifier_hand_for_hand_ended')).toEqual([expect.objectContaining({ reason: 'switch_off', alive: 11 })]);
    expect(hfhNotices()).toEqual([
      ['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true],
      ['table:TA', 'hand_for_hand', false], ['table:TB', 'hand_for_hand', false],
    ]);
    expect(x.hx.noticesTold.get(x.w.tid)).toEqual({ on: true, off: true });
    runScheduled(x);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
    // Back ON: the next boundary re-engages (still 11 alive, late entry closed by the clock) — QUIET.
    expect(x.post({ on: 1 }, 'tok').body).toMatchObject({ success: true, previous: false, on: true });
    await endHand(x, 'TA');
    x.w.m.autoStartNextHand('TA');
    expect(x.hx.states.has(x.w.tid)).toBe(true);
    expect(x.lines('qualifier_hand_for_hand_engaged')).toHaveLength(2);
    expect(hfhNotices()).toHaveLength(4);                                    // no second "Hand-for-hand: 11 players left"
    expect(x.hx.clock(x.w.tid)).toMatchObject({ handForHand: true, handForHandText: QS.QUALIFIER_HAND_FOR_HAND_TEXT });
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(runScheduled(x).sort()).toEqual(['TA', 'TB']);                    // the round: both together
    // The round's bust takes the field 11 → 10: the bubble bursts — the seats are decided — and it POPS.
    await endHand(x, 'TA', ['a1']);
    x.w.m.autoStartNextHand('TA');
    await endHand(x, 'TB');
    x.w.m.autoStartNextHand('TB');
    await flush();
    expect(x.lines('qualifier_hand_for_hand_ended').map((l) => l.reason)).toEqual(['switch_off', 'bubble_burst']);
    expect(x.w.tm.getAliveCount(x.w.tid)).toBe(10);
    expect(hfhNotices()).toEqual([
      ['table:TA', 'hand_for_hand', true], ['table:TB', 'hand_for_hand', true],
      ['table:TA', 'hand_for_hand', false], ['table:TB', 'hand_for_hand', false],
      ['table:TA', 'hand_for_hand', false], ['table:TB', 'hand_for_hand', false],
    ]);
    expect(x.roomEmits.filter((e) => e.ev === 'serverAnnouncement' && e.d.kind === 'hand_for_hand').pop()!.d.message).toBe(QS.QUALIFIER_HAND_FOR_HAND_OFF_TEXT);
    expect(x.hx.clock(x.w.tid)).toEqual({});
    expect(x.hx.health()).toMatchObject({ noticesQuiet: { on: 1, off: 0 } });
    expect(x.hx.stats).toMatchObject({ errors: 0 });
  });

  // Owner 2026-12-27 — the end-of-hand window: a round's busts are placed and told at once; the next
  // round starts for every table together when no table has a finished hand on screen any more.
  it('2026-12-27 — the next round waits for the LAST open window, then deals every table once (its own boundary, or the sweep alone)', async () => {
    for (const via of ['boundary', 'sweep'] as const) {
      const x = hfh();
      await toRound1(x);
      await endHand(x, 'TA');
      x.w.m.noteHandEndWindow('TA', x.t('TA'));                              // TA: on screen until 3 s
      x.w.m.autoStartNextHand('TA');                                         // the gate: re-armed, nothing else
      jest.advanceTimersByTime(1000);
      await endHand(x, 'TB');
      x.w.m.noteHandEndWindow('TB', x.t('TB'));                              // TB: on screen until 4 s
      x.w.m.autoStartNextHand('TB');
      await flush();
      x.hx.serviceAll();                                                     // the 5 s sweep, inside both windows
      await flush();
      expect(x.lines('qualifier_hand_for_hand_round')).toHaveLength(1);
      jest.advanceTimersByTime(2000);                                        // 3 s: TA's window is over, TB's is not
      x.w.scheduled.length = 0;
      x.w.m.autoStartNextHand('TA');
      await flush();
      x.hx.serviceAll();
      await flush();
      expect(x.lines('qualifier_hand_for_hand_round')).toHaveLength(1);
      expect(x.w.scheduled).toEqual([]);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);
      jest.advanceTimersByTime(1000);                                        // 4 s: both over
      if (via === 'boundary') x.w.m.autoStartNextHand('TB'); else x.hx.serviceAll();
      await flush();
      expect(x.lines('qualifier_hand_for_hand_round')).toHaveLength(2);
      expect(runScheduled(x)).toEqual(['TA', 'TB']);
      expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
      expect(x.hx.stats).toMatchObject({ rounds: 2, errors: 0, watchdogReleases: 0 });
    }
  });

  it('2026-12-27 — the bust that ends hand-for-hand is placed and told inside the open windows; then each table deals at the end of its OWN window', async () => {
    const x = hfh();
    await toRound1(x);
    await endHand(x, 'TA', ['a5']);
    x.w.m.noteHandEndWindow('TA', x.t('TA'));                                // until 3 s
    jest.advanceTimersByTime(1000);
    await endHand(x, 'TB');
    x.w.m.noteHandEndWindow('TB', x.t('TB'));                                // until 4 s
    x.w.scheduled.length = 0;
    x.hx.serviceAll();
    await flush();
    expect(x.tp('a5')).toMatchObject({ eliminated: true, finishPosition: 11 });
    expect(roomBusts(x, 'a5').length).toBeGreaterThan(0);
    expect(x.w.m.handEndWindowLeftMs('TA')).toBe(2000);
    for (const id of ['TA', 'TB']) x.w.m.autoStartNextHand(id);              // whatever the release kicked: the gate holds both
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([1, 1]);
    jest.advanceTimersByTime(2000);
    for (const id of ['TA', 'TB']) x.w.m.autoStartNextHand(id);
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 1]);
    jest.advanceTimersByTime(1000);
    x.w.m.autoStartNextHand('TB');
    expect([x.t('TA').handNumber, x.t('TB').handNumber]).toEqual([2, 2]);
    expect(x.hx.stats).toMatchObject({ errors: 0, watchdogReleases: 0 });
  });

  /**
   * Review of the end-of-hand window: the worst outcome is a table that never deals again. A whole
   * 27-player qualifier on the REAL scheduler (scheduleAutoStart), gate, breaks, fills, balance,
   * hand-for-hand and 5 s sweep, on the clock: random play, 'Deal now' (the REAL 'startHand') tapped
   * at random, director pauses that start and end anywhere (inside a window too).
   */
  async function playEvent(seed: number) {
    let n = seed * 7919;
    const rnd = () => (n = (n * 48271) % 2147483647) / 2147483647;
    const x = hfh({
      layout: { TA: field('a', 9, 5000, 100), TB: field('b', 9, 5000, 200), TC: field('c', 9, 5000, 300) },
      helpersOver: (h) => `${h}\n${fnSrc('function scheduleAutoStart(')}\n${fnSrc('function sweepTournamentRebalances(')}\nhx.schedule = scheduleAutoStart; hx.sweep = sweepTournamentRebalances;\n`,
      scope: { clearHandSnapshot: async () => {} },
    });
    const wrong: string[] = [];
    const rested = new Map<string, { at: number; ms: number }>();             // the finished hand each table rests on
    let pauses = 0, lastPause = 0, exact = 0, soleSince = Infinity;
    const early = (id: string, what: string) => {
      const r = rested.get(id);
      if (r && Date.now() - r.at < r.ms) wrong.push(`${what} ${id} ${Date.now() - r.at} ms into its ${r.ms} ms`);
    };
    for (const [id, t] of x.w.tables) {
      t.on('handStarted', () => {
        early(id, 'dealt');
        const r = rested.get(id);
        // One table left, no pause since: nothing else may hold the deal, so it comes exactly at the end of the window.
        if (r && x.ids().length === 1 && lastPause < r.at && r.at > soleSince) { exact++; if (Date.now() - r.at !== r.ms) wrong.push(`the last table waited ${Date.now() - r.at} ms, not ${r.ms}`); }
        rested.delete(id);
      });
      t.on('handResult', (d: any) => {                                        // the listener's own order
        x.w.m.noteHandEndWindow(id, t);
        rested.set(id, { at: Date.now(), ms: x.w.m.handEndWindowLeftMs(id) });
        void x.w.m.handleHandComplete(id, d.results);
        x.hx.schedule(id);
      });
    }
    const push = x.roomEmits.push.bind(x.roomEmits);
    x.roomEmits.push = (...e) => { for (const i of e) if (i.ev === 'tableBroken') early(i.d.tableId, 'broken'); return push(...e); };
    const cup = () => x.w.tm.getTournament(x.w.tid)!;
    const act = (t: PokerTable) => {
      const i = t.activeSeatIndex;
      if (i < 0) return;
      const r = rnd();
      const facing = t.currentBetToMatch > t.seats[i].currentBet;
      if (r < 0.05) { if (t.playerAllIn(i)) return; }
      else if (r < 0.45 && facing) { t.playerFold(i); return; }
      if (facing ? !t.playerCall(i) && !t.playerAllIn(i) : !t.playerCheck(i)) t.playerFold(i);
    };
    x.hx.restartWaiting(x.w.tid, { startWaiting: true });
    let resumeAt = 0;
    for (let ms = 200; cup().status === 'running' && ms < 6 * HOUR && wrong.length === 0; ms += 200) {
      jest.advanceTimersByTime(200);
      if (ms % 5000 === 0) x.hx.sweep();
      for (const id of x.ids()) { const t = x.w.tables.get(id); if (t?.isHandInProgress() && rnd() < 0.6) act(t); }
      await flush();
      if (cup().status !== 'running') break;
      if (soleSince === Infinity && x.ids().length === 1) soleSince = Date.now();
      if (rnd() < 0.05) {                                                     // somebody taps 'Deal now'
        const sids = [...x.w.playerSessions.keys()];
        const sid = sids[Math.floor(rnd() * sids.length)];
        if (sid) await x.w.wireSocket(sid).handlers.startHand({});
      }
      if (!cup().paused && rnd() < 0.002) { x.w.tm.pauseTournament(x.w.tid, true); pauses++; resumeAt = Date.now() + 1000 + Math.floor(rnd() * 20_000); lastPause = Date.now(); }
      else if (cup().paused) {
        lastPause = Date.now();
        if (Date.now() >= resumeAt) { x.w.tm.pauseTournament(x.w.tid, false); for (const id of x.ids()) x.hx.schedule(id); }
      }
      for (const id of x.ids()) {
        const r = rested.get(id);
        if (!r || cup().paused || x.w.tm.getAlivePlayersOnTable(x.w.tid, id).length < 2) continue;
        const idle = Date.now() - Math.max(r.at, lastPause);
        if (idle > 120_000) wrong.push(`${id} has not dealt for ${idle} ms (timer ${x.w.pendingAutoStartTimers.has(id)}, break pending ${x.w.m.tournamentBreaksAwaitingHandEnd.has(id)}, hand-for-hand ${x.hx.states.size})`);
      }
    }
    return { x, wrong, pauses, exact, places: cup().players.map((p) => p.finishPosition).sort((p, q) => p - q), status: cup().status };
  }

  it('2026-12-27 — whole events on the real clock (random play, Deal now taps, pauses anywhere): no table ever stops dealing, none deals or breaks inside a window, the last table deals exactly when its window ends, and every event ends with places 1..27', async () => {
    const sum = { rounds: 0, breaksWaited: 0, dealsWaited: 0, pauses: 0, exact: 0 };
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const e = await playEvent(seed);
      expect({ seed, wrong: e.wrong, status: e.status, places: e.places }).toEqual({ seed, wrong: [], status: 'finished', places: permutation(27) });
      expect(e.x.w.m.handEndWindowStats.errors).toBe(0);
      expect(e.x.hx.stats).toMatchObject({ errors: 0, watchdogReleases: 0 });
      expect(e.x.w.logs.filter((l) => l.startsWith('ERR'))).toEqual([]);
      sum.rounds += e.x.hx.stats.rounds;
      sum.breaksWaited += e.x.w.m.handEndWindowStats.breaksWaited;
      sum.dealsWaited += e.x.w.m.handEndWindowStats.dealsWaited;
      sum.pauses += e.pauses;
      sum.exact += e.exact;
    }
    // It really went through what it is about.
    for (const [k, v] of Object.entries(sum)) expect({ k, happened: v > 0 }).toEqual({ k, happened: true });
  }, 120_000);
});
