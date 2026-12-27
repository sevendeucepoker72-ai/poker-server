/**
 * Owner 2026-12-27: "The turn timer needs to be changed to 20 seconds instead of
 * 30 - the end of hand thing is sometimes way too fast and people can't see what
 * happened". TOURNAMENT tables only:
 *   - a finished hand stays on screen for its whole window before the next deal,
 *     whoever ended it (a bot, a timeout, a human) and whatever asks for the next
 *     hand sooner (one player's 'Deal now', a second timer, a sweep); re-arming
 *     neither cuts it short nor adds a second wait;
 *   - every game state carries handEndMs / runoutFrom / runoutStepMs (seated
 *     players and spectators), set with the finished hand and cleared by the next;
 *   - the turn clock is 20 s, with the watchdog and the "I'm back" rest on the
 *     same number.
 * A cash table is unchanged: 1.5 s after a bot, 3 s after a human, 30 s a turn.
 *
 * The REAL code sliced from src/index.ts (the window block, scheduleAutoStart,
 * autoStartNextHand, executeAIAction, the 'action' and 'startHand' handlers, the
 * 'handResult' / 'handHistory' listeners, armTurnTimer, the wedge watchdog,
 * broadcastGameState, the per-socket delta and getGameStateForPlayer) on the REAL
 * engine. Table breaks, moves and hand-for-hand: rebalanceSafety.test.ts.
 */
import { PokerTable, GamePhase, PlayerAction, MAX_SEATS } from '../src/game/PokerTable';
import { FiveCardDrawTable } from '../src/game/variants/FiveCardDrawTable';
import { cardToString } from '../src/game/Card';
import { RUNOUT_STEP_MS, handEndLeftMs, openHandEndWindow, runoutFromBoard } from '../src/game/handEndWindow';
import { SRC, slice, fnSrc, handlerSrc, load, SEAT_SESSION_FOR_SRC, SEAT_IDENTITY_SRC, INSURANCE_HISTORY_SRC } from './helpers/indexSource';

const T = 't1';
const constOf = (name: string): number => Number(new RegExp(`const ${name} = ([0-9_]+);`).exec(SRC)![1].replace(/_/g, ''));
const CASH_TURN = constOf('TURN_TIMEOUT_MS');
const TOURNAMENT_TURN = constOf('TOURNAMENT_TURN_TIMEOUT_MS');
const SHORT_TURN = constOf('ABSENT_TOURNAMENT_SEAT_TURN_MS');
const NAMES = ['Casey R.', 'Morgan T.', 'Riley P.', 'Jordan K.', 'Taylor B.', 'Alex W.'];

const WINDOW = slice('// ===== End-of-hand window (owner 2026-12-27) =====', '// ===== end end-of-hand window =====\n');
const CODE = [
  slice('const brokenTournamentTables = new Map', 'brokenTournamentTables.has(tableId);\n}\n'),
  WINDOW,
  fnSrc('function scheduleAutoStart('),
  fnSrc('function autoStartNextHand(tableId: string): void {'),
  fnSrc('function executeAIAction('),
  slice('function seatHasPlayingSession(', "  t.playerFold(seatIndex);\n  return 'fold';\n}\n"),
  slice('// ===== Absent tournament seat clock (Sit & Go fix-all F10) =====', '// ===== end absent tournament seat clock =====\n'),
  fnSrc('function armTurnTimer('),
  slice('const wiredTurnListeners = new WeakSet<object>();', '\n}\n'),
  fnSrc('function seatHasAnySession('), fnSrc('function seatHasAnyPlayingSession('), fnSrc('function seatHasLiveSession('),
  fnSrc('function watchesFromDeadTournamentSeat('), fnSrc('function broadcastGameState('),
  slice('const lastSentState = new Map', 'lastSentState.set(socket.id, { ...prev, ...forceKeys });\n    }\n  }\n}\n'),
  fnSrc('function getGameStateForPlayer('),
  slice('const WEDGE_TURN_GRACE_MS', '}, 15000);'),
  `function wireSocket(socket) {\n${SEAT_SESSION_FOR_SRC}\n${handlerSrc('action', '\n  );\n')}\n${handlerSrc('startHand', '\n  });\n')}\n}`,
  // The REAL listeners of ensureTableProgressListener.
  `function wireListeners(table, tableId) {\n${slice("  table.on('handResult', async (data: { results: any[]; handNumber: number }) => {", '\n  });\n')}\n${slice("  table.on('handHistory', (history: HandHistoryRecord) => {", '\n  });\n')}\n}`,
  fnSrc('function handRecordKindOf('), fnSrc('function handRecordPlaceOf('), fnSrc('function handHistoryViewerOf('),
  fnSrc('function dealtInSeatAccount('), fnSrc('function seatPlayedByAnotherAccount('), SEAT_IDENTITY_SRC, INSURANCE_HISTORY_SRC,
  slice('// ===== Hand-history copies for every seated account (Sit & Go fix-all F11) =====', '// ===== end hand-history copies =====\n'),
].join('\n');

interface Opts {
  tournament?: boolean;
  /** seat → 'human' (live session) | 'bot' | 'absent' (a person with no session). */
  seats?: Array<'human' | 'bot' | 'absent'>;
  stacks?: number[];
  watcher?: boolean;
  decide?: () => any;
}

function world(o: Opts = {}) {
  const tournament = o.tournament ?? true;
  const seats = o.seats ?? ['human', 'human', 'human'];
  const table = new PokerTable({ tableId: T, tableName: 'Weekly Table 1', smallBlind: 25, bigBlind: 50, minBuyIn: 1000, maxBuyIn: 1000000, maxPlayers: 9 } as any);
  const playerSessions = new Map<string, any>();
  const sockets = new Map<string, any>();
  const frames: Array<{ sid: string; at: number; full: boolean; state: any }> = [];
  const events: Array<{ sid: string; ev: string; d: any }> = [];
  const recorded: Array<{ uid: number; data: any }> = [];
  const authSessions = new Map<string, any>();
  const spectators = new Map<string, Set<string>>();
  const mkSocket = (sid: string) => {
    const s: any = { id: sid, connected: true, handlers: {} as Record<string, (d?: any) => any> };
    s.emit = (ev: string, d: any) => { if (ev === 'gameState') frames.push({ sid, at: Date.now(), full: !!d.full, state: d.full ? d.state : d.delta }); else events.push({ sid, ev, d }); };
    s.on = (ev: string, fn: any) => { s.handlers[ev] = fn; };
    sockets.set(sid, s);
    return s;
  };
  seats.forEach((kind, i) => {
    expect(table.sitDown(i, NAMES[i], o.stacks?.[i] ?? 5000, `p-${i}`, kind === 'bot', tournament)).toBe(true);
    if (kind !== 'human') return;
    playerSessions.set(`S-${i}`, { socketId: `S-${i}`, tableId: T, seatIndex: i, playerName: NAMES[i], playerId: `p-${i}`, sittingOut: false, trainingEnabled: false });
    authSessions.set(`S-${i}`, { userId: 100 + i });
    mkSocket(`S-${i}`);
  });
  if (o.watcher) { spectators.set(T, new Set(['SPEC'])); mkSocket('SPEC'); }
  const pendingAutoStartTimers = new Map<string, any>();
  const turnTimers = new Map<string, any>();
  const deals: number[] = [];
  const errors: string[] = [];
  const paused = { on: false };
  const record = { players: [] as any[], paused: false, tableIds: [T], playerTableMap: new Map(), config: { name: 'Sunday Weekly' }, blindClockHeld: false };
  const scope: Record<string, unknown> = {
    tableManager: { getTable: (id: string) => (id === T ? table : undefined), getTableList: () => [{ tableId: T }] },
    tournamentTables: new Map(tournament ? [[T, 'tour-1']] : []),
    tournamentIdOfTable: (id: string) => (tournament && id === T ? 'tour-1' : undefined),
    tournamentManager: { getTournament: (id: string) => (id === 'tour-1' ? { ...record, paused: paused.on } : undefined), getUserIdForPlayer: () => null },
    qualifierIdOfTable: () => null, tableKindOf: () => (tournament ? 'tournament' : 'cash'), rebuyAllowedAt: () => !tournament, straddleAllowedAt: () => false, bombPotAllowedAt: () => false,
    playerSessions, multiTableSessions: new Map(), authSessions, spectators, reservedSeats: new Map(), sitOutTracker: new Map(), pendingSeatRemovalAfterHand: new Map(),
    tournamentHandStartSafety: { allAbsentAutoCalls: 0, clientHandStartsRouted: 0 }, challengeTables: new Map(), quickTables: new Set(['never']), tournamentBreaksAwaitingHandEnd: new Map(),
    isFixedRosterQuickTable: () => false, clubTableIds: new Set(), tableHasHumanSeat: () => true, dealersChoiceState: new Map(), bombPotActive: new Map(), bombPotPending: new Map(),
    allInOrFoldTables: new Set(), actionNonces: new Map(), actionTimings: new Map(), fastModeTables: new Map(),
    MAX_SEATS, GamePhase, PlayerAction, FiveCardDrawTable, DrawPhases: [],
    TURN_TIMEOUT_MS: CASH_TURN, TOURNAMENT_TURN_TIMEOUT_MS: TOURNAMENT_TURN, ABSENT_TOURNAMENT_SEAT_TURN_MS: SHORT_TURN, CASH_TABLE_TARGET_OCCUPIED: 7,
    turnTimers, turnWarningTimers: new Map(), turnStartedAtMap: new Map(), turnStartedSeatMap: new Map(), turnStartedHandMap: new Map(), turnStartedPhaseMap: new Map(), globalTurnId: 0,
    drawTimers: new Map(), aiTimeouts: new Map(), pendingAutoStartTimers,
    aiProfiles: new Map([[T, new Map(seats.map((k, i) => [i, { difficulty: 'medium', kind: k }]))]]),
    decideAction: () => (o.decide ? o.decide() : { action: PlayerAction.Fold }),
    scheduleAIAction() {}, ensureInsuranceHoldWired() {}, isHandStoreReady: () => false, ensureTableProgressListener() {}, clearHandSnapshot: async () => {},
    openHandEndWindow, handEndLeftMs, runoutFromBoard, RUNOUT_STEP_MS,
    handleHandComplete: async () => {}, settlePredictionsForHand: async () => {}, handForHandHoldsDeal: () => false,
    getVariantInfo: () => ({ variant: 'texas-holdem', variantName: "Texas Hold'em", holeCardCount: 2, hasDrawPhase: false, isStudGame: false, isPineapple: false, pineappleDiscardActive: false }),
    cardToString, progressionManager: { getProgress: () => null, seatCosmetics: () => null, userRecord: () => null }, seatAccountsOfTable: () => new Map(),
    recordHand: async (uid: number, _id: string, data: any) => { recorded.push({ uid, data }); },
    process: { env: {}, uptime: () => 1 }, Sentry: undefined, broadcastFeed: null,
    io: { sockets: { sockets }, to: () => ({ emit() {} }), emit() {} },
    log: { debug() {}, info() {}, warn() {} }, console: { log() {}, warn() {}, error: (...a: any[]) => errors.push(a.join(' ')) },
    gameShowdownHeld: () => false,
  };
  const { exports: m, stubbed } = load(CODE, scope, `{
    noteHandEndWindow, handEndWindowOf, handEndWindowLeftMs, pruneHandEndWindows, handEndWindows, handEndWindowStats, someoneAtTable,
    scheduleAutoStart, autoStartNextHand, executeAIAction, armTurnTimer, currentTurnTimeoutMs, broadcastGameState, getGameStateForPlayer, wireSocket, wireListeners,
  }`);
  m.wireListeners(table, T);
  for (const s of sockets.values()) m.wireSocket(s);
  table.on('handStarted', () => deals.push(Date.now()));
  let nonce = 0;
  const act = (seat: number, type: string, amount?: number) => sockets.get(`S-${seat}`).handlers.action({ type, amount, nonce: `n-${nonce++}` });
  const startHand = (seat: number) => sockets.get(`S-${seat}`).handlers.startHand({});
  /** What this client holds now: full frames replace, deltas merge. */
  const merged = (sid: string) => frames.filter((f) => f.sid === sid).reduce((acc: any, f) => (f.full ? { ...f.state } : { ...acc, ...f.state }), {} as any);
  const deal = () => { expect(table.startNewHand()).toBe(true); m.broadcastGameState(T); };
  const handOver = () => table.currentPhase === GamePhase.HandComplete;
  return { m, stubbed, table, scope, sockets, frames, events, recorded, playerSessions, spectators, pendingAutoStartTimers, turnTimers, deals, errors, paused, act, startHand, merged, deal, handOver };
}
type W = ReturnType<typeof world>;

/** Everybody folds to the last seat standing (humans through the REAL 'action' handler). */
function foldOutByHumans(w: W): void {
  for (let g = 0; g < 9 && w.table.isHandInProgress(); g++) w.act(w.table.activeSeatIndex, 'fold');
  expect(w.handOver()).toBe(true);
}
/** Everybody all in, called: the board runs out from wherever it is. */
function allIn(w: W): void {
  for (let g = 0; g < 12 && w.table.isHandInProgress(); g++) w.act(w.table.activeSeatIndex, 'allIn');
  expect(w.handOver()).toBe(true);
}
/** Check / call to the river and show down. */
function checkDown(w: W): void {
  for (let g = 0; g < 60 && w.table.isHandInProgress(); g++) {
    const a = w.table.activeSeatIndex;
    w.act(a, w.table.seats[a].currentBet < w.table.currentBetToMatch ? 'call' : 'check');
  }
  expect(w.handOver()).toBe(true);
}
/** ms from now until the next hand is dealt (stepping the clock), or null within `max`. */
function untilDealt(w: W, max = 60_000): number | null {
  const from = Date.now();
  const hand = w.table.handNumber;
  for (let t = 0; t < max; t += 100) { if (w.table.handNumber !== hand) return Date.now() - from; jest.advanceTimersByTime(100); }
  return w.table.handNumber !== hand ? Date.now() - from : null;
}

beforeEach(() => { jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }); jest.setSystemTime(1_798_300_000_000); });
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

describe('the harness runs the real window code', () => {
  it('nothing it relies on was stubbed', () => {
    const w = world({ watcher: true });
    w.deal();
    foldOutByHumans(w);
    untilDealt(w);
    const critical = ['noteHandEndWindow', 'handEndWindowOf', 'handEndWindowLeftMs', 'openHandEndWindow', 'handEndLeftMs', 'runoutFromBoard', 'scheduleAutoStart',
      'autoStartNextHand', 'isTournamentTable', 'handRecordPlaceOf', 'multiTableSessions', 'spectators', 'TOURNAMENT_TURN_TIMEOUT_MS', 'RUNOUT_STEP_MS'];
    expect([...w.stubbed].filter((s) => critical.includes(s))).toEqual([]);
    expect(w.errors).toEqual([]);
  });
});

describe('the next hand waits for the whole window, whoever ended the hand', () => {
  it('a human folds and ends it: 3 s; the next hand is dealt then, once', () => {
    const w = world();
    w.deal();
    foldOutByHumans(w);
    expect(w.m.handEndWindowOf(T, w.table)).toMatchObject({ handNumber: 1, ms: 3000, runoutFrom: null });
    expect(untilDealt(w)).toBe(3000);
    expect(w.table.handNumber).toBe(2);
    expect(w.pendingAutoStartTimers.has(T)).toBe(false);
    expect(w.m.handEndWindowStats.dealsWaited).toBe(0);   // his own path armed the right time, not the gate
  });

  it('a bot ends it (its path deals after 1.5 s at a cash table): the whole 3 s', () => {
    const w = world({ seats: ['human', 'bot'] });
    w.deal();
    const bot = 1;
    if (w.table.activeSeatIndex !== bot) w.act(0, 'call');
    expect(w.table.activeSeatIndex).toBe(bot);
    w.m.executeAIAction(T, bot, { difficulty: 'medium' });
    expect(w.handOver()).toBe(true);
    expect(untilDealt(w)).toBe(3000);
    expect(w.m.handEndWindowStats.dealsWaited).toBe(0);
  });

  it('a timeout ends it: the last player to act lets 20 s run out, then the whole 3 s', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    const dealtAt = Date.now();
    for (let t = 0; t < 40_000 && !w.handOver(); t += 100) jest.advanceTimersByTime(100);
    expect(w.handOver()).toBe(true);
    expect(Date.now() - dealtAt).toBe(TOURNAMENT_TURN);
    expect(untilDealt(w)).toBe(3000);
  });

  it('a showdown: 6 s; a three-way showdown with every hand shown: 7 s', () => {
    const two = world({ seats: ['human', 'human'] });
    two.deal();
    checkDown(two);
    expect(two.table.wentToShowdown).toBe(true);
    expect(two.m.handEndWindowOf(T, two.table).ms).toBe(6000);
    expect(untilDealt(two)).toBe(6000);
    expect(two.m.handEndWindowStats.dealsWaited).toBe(0);   // the human path armed 6 s itself (3 s at a cash table)
    const three = world();
    three.deal();
    checkDown(three);
    const shown = three.table.lastHandResult!.showdownHands.length - three.table.showdownMuckedSeats().size;
    expect(three.m.handEndWindowOf(T, three.table).ms).toBe(shown === 3 ? 7000 : 6000);
  });

  it('all in before the flop, one pot: 3 streets of run-out on top, 10.2 s', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    allIn(w);
    expect(w.m.handEndWindowOf(T, w.table)).toMatchObject({ runoutFrom: 0, ms: 6000 + 3 * 1200 + 600 });
    // Somebody is broke, but this table's own next step still waits for the whole window.
    jest.advanceTimersByTime(10_199);
    expect(w.table.handNumber).toBe(1);
    expect(w.m.handEndWindowLeftMs(T)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(w.m.handEndWindowLeftMs(T)).toBe(0);
  });

  it('side pots: three stacks all in before the flop, 12.2 s and never more', () => {
    const w = world({ seats: ['human', 'human', 'human'], stacks: [1000, 2000, 4000] });
    w.deal();
    allIn(w);
    const paid = w.table.lastHandResult!.pots.filter((p) => p.amount > 0).length;
    expect(paid).toBeGreaterThanOrEqual(2);
    expect(w.m.handEndWindowOf(T, w.table)).toMatchObject({ runoutFrom: 0, ms: 12_200 });
  });

  it('all in on the flop / the turn: 2 streets / 1 street', () => {
    for (const [phase, from, ms] of [[GamePhase.Flop, 3, 6000 + 2400 + 600], [GamePhase.Turn, 4, 6000 + 1200 + 600]] as const) {
      const w = world({ seats: ['human', 'human'] });
      w.deal();
      for (let g = 0; g < 20 && w.table.currentPhase !== phase; g++) {
        const a = w.table.activeSeatIndex;
        w.act(a, w.table.seats[a].currentBet < w.table.currentBetToMatch ? 'call' : 'check');
      }
      allIn(w);
      expect(w.m.handEndWindowOf(T, w.table)).toMatchObject({ runoutFrom: from, ms });
    }
  });

  it('nobody there (bots and an absent player only): 1.5 s; one watcher makes it the whole window', () => {
    const empty = world({ seats: ['bot', 'bot', 'absent'] });
    expect(empty.m.someoneAtTable(T)).toBe(false);
    empty.deal();
    for (let g = 0; g < 9 && empty.table.isHandInProgress(); g++) empty.table.playerFold(empty.table.activeSeatIndex);
    expect(empty.m.handEndWindowOf(T, empty.table).ms).toBe(1500);
    expect(empty.m.handEndWindowStats).toMatchObject({ opened: 1, nobodyThere: 1 });
    expect(untilDealt(empty)).toBe(1500);
    const watched = world({ seats: ['bot', 'bot', 'absent'], watcher: true });
    watched.deal();
    for (let g = 0; g < 9 && watched.table.isHandInProgress(); g++) watched.table.playerFold(watched.table.activeSeatIndex);
    expect(watched.m.handEndWindowOf(T, watched.table).ms).toBe(3000);
    expect(untilDealt(watched)).toBe(3000);
  });

  it('a player whose EXTRA table this is counts as there', () => {
    const w = world({ seats: ['bot', 'bot'] });
    (w.scope.multiTableSessions as Map<string, any[]>).set('S-x', [{ socketId: 'S-x', tableId: T, seatIndex: 1 }]);
    expect(w.m.someoneAtTable(T)).toBe(true);
    expect(w.m.someoneAtTable('another')).toBe(false);
  });
});

describe('nothing shortens the window and nothing stacks a second one', () => {
  it("one player taps 'Deal now' 1 s after the showdown, again and again: dealt at 6 s, not before, and only once", async () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    checkDown(w);
    for (const at of [1000, 1000, 2000, 1900]) {
      jest.advanceTimersByTime(at);
      await w.startHand(0);
      expect(w.table.handNumber).toBe(1);
    }
    expect(w.m.handEndWindowStats.dealsWaited).toBe(4);
    expect(untilDealt(w)).toBe(100);                      // 5.9 s gone: the last 0.1 s, not another 6 s
    expect(w.table.handNumber).toBe(2);
    expect(w.events.filter((e) => e.ev === 'error')).toEqual([]);
  });

  it('a re-arm in the middle (a bust check, a sweep) sets the timer for what is LEFT, whatever delay it asked for', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    checkDown(w);
    jest.advanceTimersByTime(4000);
    w.m.scheduleAutoStart(T, 1500);                      // never shorter
    w.m.scheduleAutoStart(T, 60_000);                    // never longer
    w.m.autoStartNextHand(T);
    expect(w.table.handNumber).toBe(1);
    expect(untilDealt(w)).toBe(2000);
  });

  it('a timer that fires 1 ms early, the last ms passing while it is re-armed: dealt at once, not 1.5 s later on top of the whole window', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    checkDown(w);
    const endsAt = w.m.handEndWindowOf(T, w.table).endsAt;
    clearTimeout(w.pendingAutoStartTimers.get(T));        // the early timer is the call below
    w.pendingAutoStartTimers.delete(T);
    jest.advanceTimersByTime(5999);
    const clock = jest.spyOn(Date, 'now');
    clock.mockReturnValueOnce(endsAt - 1).mockReturnValue(endsAt);   // the gate reads 1 ms, the re-arm reads 0
    w.m.autoStartNextHand(T);
    clock.mockRestore();
    expect(w.m.handEndWindowStats.dealsWaited).toBe(1);
    expect(w.table.handNumber).toBe(1);
    jest.advanceTimersByTime(1);
    expect(w.table.handNumber).toBe(2);
  });

  it('once it is over, a re-arm uses its own delay as before, and a deal by hand works at once', async () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    foldOutByHumans(w);
    w.paused.on = true;                                   // the director holds the deal: nothing is pending afterwards
    jest.advanceTimersByTime(20_000);
    expect(w.table.handNumber).toBe(1);
    expect(w.pendingAutoStartTimers.has(T)).toBe(false);
    w.paused.on = false;
    await w.startHand(0);
    expect(w.table.handNumber).toBe(2);
  });

  it('a paused director holds the table; the resume (scheduleAutoStart 1.5 s) inside the window waits for its end only', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    checkDown(w);
    w.paused.on = true;
    jest.advanceTimersByTime(2000);
    w.paused.on = false;
    w.m.scheduleAutoStart(T);
    expect(untilDealt(w)).toBe(4000);
  });

  it('the record belongs to ONE hand: it is not remade by a second handResult and it says nothing once the next hand runs', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    foldOutByHumans(w);
    const first = w.m.handEndWindowOf(T, w.table);
    jest.advanceTimersByTime(1000);
    w.m.noteHandEndWindow(T, w.table);
    expect(w.m.handEndWindowOf(T, w.table)).toBe(first);
    untilDealt(w);
    expect(w.m.handEndWindowOf(T, w.table)).toBeNull();
    expect(w.m.handEndWindowLeftMs(T)).toBe(0);
  });

  it('it never throws: a table whose record cannot be made deals as it always did, and says so', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    w.scope.runoutFromBoard = () => { throw new Error('injected'); };
    checkDown(w);
    expect(w.m.handEndWindowStats.errors).toBe(1);
    expect(w.errors.some((l) => l.includes('hand_end_window_failed'))).toBe(true);
    expect(untilDealt(w)).toBe(3000);                     // the human path's own delay
  });
});

describe('a cash table is unchanged', () => {
  it('a human ends the hand: 3 s; a bot ends it: 1.5 s; a timeout: 1.5 s after 30 s; no window, no fields', () => {
    const h = world({ tournament: false, seats: ['human', 'human'] });
    h.deal();
    foldOutByHumans(h);
    expect(h.m.handEndWindows.size).toBe(0);
    expect(h.merged('S-0')).toMatchObject({ handEndMs: 0, runoutFrom: null, runoutStepMs: 0 });
    expect(untilDealt(h)).toBe(3000);

    const b = world({ tournament: false, seats: ['human', 'bot'] });
    b.deal();
    if (b.table.activeSeatIndex !== 1) b.act(0, 'call');
    b.m.executeAIAction(T, 1, { difficulty: 'medium' });
    expect(b.handOver()).toBe(true);
    expect(untilDealt(b)).toBe(1500);

    const t = world({ tournament: false, seats: ['human', 'human'] });
    t.deal();
    const dealtAt = Date.now();
    for (let g = 0; g < 40_000 && !t.handOver(); g += 100) jest.advanceTimersByTime(100);
    expect(Date.now() - dealtAt).toBe(30_000);
    expect(untilDealt(t)).toBe(1500);
  });

  it("'Deal now' deals at once; an all-in hand carries no window", async () => {
    const w = world({ tournament: false, seats: ['human', 'human', 'human'], stacks: [2000, 4000, 4000] });
    w.deal();
    allIn(w);
    expect(w.table.boardAtRunout).toBe(0);
    expect(w.merged('S-0')).toMatchObject({ handEndMs: 0, runoutFrom: null, runoutStepMs: 0 });
    const w2 = world({ tournament: false, seats: ['human', 'human'] });
    w2.deal();
    foldOutByHumans(w2);
    await w2.startHand(0);
    expect(w2.table.handNumber).toBe(2);
  });
});

describe('the game state: handEndMs, runoutFrom, runoutStepMs', () => {
  it('0 / null / 0 while a hand runs; set with the HandComplete frame for the players AND a watcher; cleared by the next deal', () => {
    const w = world({ seats: ['human', 'human', 'human'], stacks: [5000, 5000, 5000], watcher: true });
    w.deal();
    for (const sid of ['S-0', 'S-1', 'S-2', 'SPEC']) expect(w.merged(sid)).toMatchObject({ handEndMs: 0, runoutFrom: null, runoutStepMs: 0 });
    // One folds, two go all in.
    w.act(w.table.activeSeatIndex, 'fold');
    const before = w.frames.length;
    allIn(w);
    for (const sid of ['S-0', 'S-1', 'S-2', 'SPEC']) {
      const first = w.frames.slice(before).find((f) => f.sid === sid && f.state.phase === 'HandComplete')
        ?? w.frames.slice(before).find((f) => f.sid === sid && f.state.handEndMs > 0);
      // the very frame that says the hand is over carries all three
      expect(first?.state).toMatchObject({ handEndMs: 10_200, runoutFrom: 0, runoutStepMs: 1200 });
      expect(w.merged(sid)).toMatchObject({ handEndMs: 10_200, runoutFrom: 0, runoutStepMs: 1200 });
    }
    // The next hand (the loser re-stacked by hand: this is about the frames only).
    for (const s of w.table.seats) if (s.state === 'occupied' && s.chipCount === 0) { s.chipCount = 5000; s.eliminated = false; }
    const at = w.frames.length;
    jest.advanceTimersByTime(10_200);
    expect(w.table.handNumber).toBe(2);
    for (const sid of ['S-0', 'S-1', 'S-2', 'SPEC']) {
      expect(w.merged(sid)).toMatchObject({ handEndMs: 0, runoutFrom: null, runoutStepMs: 0 });
      // a delta really carries the cleared values
      const cleared = w.frames.slice(at).find((f) => f.sid === sid && 'handEndMs' in f.state);
      expect(cleared!.state).toMatchObject({ handEndMs: 0, runoutFrom: null, runoutStepMs: 0 });
    }
  });

  it('a hand without a run-out: its ms, no street steps; the number stays the WHOLE window for a late viewer', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    foldOutByHumans(w);
    expect(w.merged('S-0')).toMatchObject({ handEndMs: 3000, runoutFrom: null, runoutStepMs: 0 });
    jest.advanceTimersByTime(2000);
    expect(w.m.getGameStateForPlayer(w.table, 0, false)).toMatchObject({ handEndMs: 3000 });
  });

  it('the pots, the chips and the phase are settled at once: only the deal waits', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    allIn(w);
    expect(w.table.currentPhase).toBe(GamePhase.HandComplete);
    expect(w.table.seats.reduce((n, s) => n + s.chipCount, 0)).toBe(10_000);
    expect(w.table.seats.every((s) => (s.totalInvestedThisHand || 0) === 0)).toBe(true);
    expect(w.table.communityCards).toHaveLength(5);
  });
});

describe('the turn clock: 20 s at a tournament table, 30 s everywhere else', () => {
  it('the constants, the frame, the timer', () => {
    expect([TOURNAMENT_TURN, CASH_TURN]).toEqual([20_000, 30_000]);
    for (const [tournament, ms] of [[true, 20_000], [false, 30_000]] as const) {
      const w = world({ tournament });
      w.deal();
      expect(w.merged('S-0').turnTimeout).toBe(ms);
      const seat = w.table.activeSeatIndex;
      expect(w.turnTimers.get(T)).toMatchObject({ seatIndex: seat, fullMs: ms, short: false });
      jest.advanceTimersByTime(ms - 1);
      expect(w.table.activeSeatIndex).toBe(seat);
      jest.advanceTimersByTime(1);
      expect(w.table.activeSeatIndex).not.toBe(seat);
    }
  });

  it("an away player's short clock stays 3 s; back inside it he gets the rest of 20 s", () => {
    const w = world();
    expect(w.table.startNewHand()).toBe(true);
    const seat = w.table.activeSeatIndex;
    const session = w.playerSessions.get(`S-${seat}`);
    session.sittingOut = true;
    w.scope.isAbsentTournamentSeatPastHandLimit = () => session.sittingOut;
    w.m.broadcastGameState(T);
    expect(w.m.currentTurnTimeoutMs(T)).toBe(3000);
    jest.advanceTimersByTime(1000);
    session.sittingOut = false;
    expect(w.m.currentTurnTimeoutMs(T)).toBe(20_000);
    jest.advanceTimersByTime(18_999);
    expect(w.table.activeSeatIndex).toBe(seat);
    jest.advanceTimersByTime(1);
    expect(w.table.activeSeatIndex).not.toBe(seat);
  });

  it('the wedge watchdog waits for the clock of THIS turn + 15 s: a dead clock is recovered at its first look past 35 s at a tournament table, past 45 s at a cash table', () => {
    // It looks every 15 s: dealt 8 s after its start, the looks fall 7, 22, 37 and 52 s into the turn.
    for (const [tournament, recovered] of [[true, 37_000], [false, 52_000]] as const) {
      const w = world({ tournament });
      jest.advanceTimersByTime(8000);
      w.deal();
      const seat = w.table.activeSeatIndex;
      const started = Date.now();
      clearTimeout(w.turnTimers.get(T).timeout);          // the clock died; its entry still says when the turn began
      let movedAt = 0;
      for (let t = 0; t < 120_000 && !movedAt; t += 1000) { jest.advanceTimersByTime(1000); if (w.table.activeSeatIndex !== seat || !w.table.isHandInProgress()) movedAt = Date.now() - started; }
      expect({ tournament, movedAt }).toEqual({ tournament, movedAt: recovered });
    }
  });

  it("the lobby's qualifier card says the same number: turnSeconds is built from the clock's constant", () => {
    const item = fnSrc('function qualifierListItem(');
    expect(item).toContain('turnSeconds: TOURNAMENT_TURN_TIMEOUT_MS / 1000,');
  });
});

describe('the hand record: when, where, the button, the run-out and the winner\'s best five', () => {
  const kept = (w: W, uid: number) => w.recorded.filter((r) => r.uid === uid).map((r) => r.data);
  const live = (w: W, sid: string) => w.events.filter((e) => e.sid === sid && e.ev === 'handHistory').map((e) => e.d);

  it('a showdown at a tournament table: every field, the same live and stored; bestFive are five cards of his own hand and the board', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    allIn(w);
    const [rec] = kept(w, 100);
    expect(rec).toMatchObject({ endedAt: Date.now(), tableName: 'Weekly Table 1', tournamentName: 'Sunday Weekly', buttonSeat: w.table.dealerButtonSeat, runoutFrom: 0 });
    expect(rec.winners.length).toBeGreaterThanOrEqual(1);
    for (const win of rec.winners) {
      const row = rec.players.find((p: any) => p.seatIndex === win.seatIndex);
      expect(row.holeCards).toHaveLength(2);
      expect(win.bestFive).toHaveLength(5);
      const pool = [...row.holeCards, ...rec.communityCards].map((c: any) => c.display);
      for (const c of win.bestFive) { expect(Object.keys(c).sort()).toEqual(['display', 'rank', 'suit']); expect(pool).toContain(c.display); }
    }
    expect(live(w, 'S-0')[0]).toMatchObject({ endedAt: rec.endedAt, tableName: rec.tableName, tournamentName: rec.tournamentName, buttonSeat: rec.buttonSeat, runoutFrom: 0, winners: rec.winners });
  });

  it('everyone folded: no bestFive anywhere, runoutFrom null', () => {
    const w = world({ seats: ['human', 'human', 'human'] });
    w.deal();
    foldOutByHumans(w);
    for (const rec of [...kept(w, 100), ...kept(w, 101), ...live(w, 'S-2')]) {
      expect(rec.runoutFrom).toBeNull();
      expect(JSON.stringify(rec.winners)).not.toContain('bestFive');
      expect(rec.players.filter((p: any) => p.holeCards && p.seatIndex !== rec.viewerSeat)).toEqual([]);
    }
  });

  it('a cash table: no tournamentName, the rest is there', () => {
    const w = world({ tournament: false, seats: ['human', 'human'] });
    w.deal();
    checkDown(w);
    const [rec] = kept(w, 101);
    expect(rec).toMatchObject({ endedAt: Date.now(), tableName: 'Weekly Table 1', runoutFrom: null });
    expect('tournamentName' in rec).toBe(false);
  });

  it('nothing about the money changed: winners keep seat, name, chips and hand name; pots as before', () => {
    const w = world({ seats: ['human', 'human', 'human'], stacks: [1000, 2000, 4000] });
    w.deal();
    allIn(w);
    const [rec] = kept(w, 100);
    for (const win of rec.winners) expect(Object.keys(win).sort()).toEqual(['bestFive', 'chipsWon', 'handName', 'name', 'seatIndex']);
    expect(rec.pots.reduce((n: number, p: any) => n + p.amount, 0)).toBeGreaterThanOrEqual(5000);
    expect(w.table.seats.reduce((n, s) => n + s.chipCount, 0)).toBe(7000);
  });
});

describe('the record goes away with its table; a finished tournament keeps its last hand on screen', () => {
  it('pruneHandEndWindows forgets a table that is gone, and only that one', () => {
    const w = world({ seats: ['human', 'human'] });
    w.deal();
    foldOutByHumans(w);
    w.m.handEndWindows.set('gone', { ...w.m.handEndWindowOf(T, w.table) });
    w.m.pruneHandEndWindows();
    expect([...w.m.handEndWindows.keys()]).toEqual([T]);
  });

  it('every teardown of a tournament table drops it, and the 5 s sweep prunes the rest', () => {
    expect(fnSrc('function endTableViewsAndTimers(')).toContain('handEndWindows.delete(tableId);');
    expect(fnSrc('function closeUnusedQualifierOverflowTable(')).toContain('handEndWindows.delete(tableId);');
    expect(fnSrc('function handleTableRebalance(tournamentId: string): void {')).toContain('handEndWindows.delete(breakTableId);');
    expect(fnSrc('function sweepTournamentRebalances(): void {')).toContain('pruneHandEndWindows();');
  });

  it("the last hand of a tournament: its table is retired a minute after the finish, five times the longest window", () => {
    expect(constOf('FINISHED_TOURNAMENT_TABLE_RETIRE_MS')).toBeGreaterThanOrEqual(5 * 12_000);
    expect(SRC).toMatch(/FINISHED_TOURNAMENT_TABLE_RETIRE_MS/);
    // Heads-up, all in, one of them is broke: nothing deals, the frame keeps the whole window.
    const w = world({ seats: ['human', 'human'], stacks: [5000, 5000] });
    w.deal();
    allIn(w);
    const alive = w.table.seats.filter((s) => s.state === 'occupied' && s.chipCount > 0).length;
    const ms = w.m.handEndWindowOf(T, w.table).ms;
    expect(ms).toBe(10_200);
    jest.advanceTimersByTime(ms - 1);
    expect(w.table.handNumber).toBe(1);
    expect(w.merged('S-1')).toMatchObject({ handEndMs: 10_200, runoutFrom: 0 });
    jest.advanceTimersByTime(30_000);
    if (alive === 1) expect(w.table.handNumber).toBe(1);
  });
});
