/**
 * Owner 2026-12-29: "When people are playing in league or the weekly qualifier they
 * want to know the standings while they play. It should show" - and which league:
 * "Online league". The game server's half: what `getTournamentStandings` answers
 * while an event is played (AGENT.md hard rule 59, src/game/liveStandings.ts).
 *
 *   - `stack`  his chips INCLUDING what he has in the pot of the hand being played,
 *              until he folds it: the same number from the deal to his fold (then the
 *              one on his plate) or to the end of the hand, and at every moment the
 *              stacks of the players still in, plus what is folded into the hands
 *              being played, add up to entries x the starting stack;
 *   - `table`  the number of his table; both only on a player still in;
 *   - `isYou`  the asking ACCOUNT's own row (never by a name), also once he is out;
 *   - `placePending`  out in a hand-for-hand hand that is not settled: no place yet;
 *   - `event`  which event it is and its numbers, copied from the tables' clock:
 *              a league night / qualifier only, running or just finished;
 *   - every key and value of before is unchanged, byte for byte (the functions of
 *     48aaf42 are in this file, word for word, and run beside the new ones);
 *   - no login, account id, master id or phone leaves, and nothing throws into the
 *     socket.
 *
 * REAL code: PokerTable, TableManager, TournamentManager, and - sliced from
 * src/index.ts - the socket handler, publicTournamentStandings, the tournament
 * clock, liveStandingsEventOf, restingShowdownHoldings, handForHandBustPending and
 * the boot lines that hand them to TournamentManager. The cards are the real
 * shuffle's: what is checked holds for any cards.
 */
import { createHash } from 'crypto';
import { GamePhase, PokerTable } from '../src/game/PokerTable';
import { TableManager } from '../src/game/TableManager';
import { TournamentManager } from '../src/game/TournamentManager';
import { parseFinishedStandings, serializeFinishedStandings, standingsPlaceOf } from '../src/game/lobbyLists';
import {
  addStacksAndTables, chipsStillIn, eventSeatsOf, foldedChipsOf, isStillIn, keptRowIndexOf, seatStackOf, standingsEventBlock, wholeChips,
} from '../src/game/liveStandings';
import { qualifierEventConfig, qualifierWindows, seatsForTopWith } from '../src/game/qualifierSchedule';
import { publicNameOf } from '../src/social/publicIdentity';
import { fnSrc, handlerSrc, load, slice } from './helpers/indexSource';

const START = 10_000;
const LEVELS = [
  { sb: 100, bb: 200, ante: 25, duration: 600 },
  { sb: 200, bb: 400, ante: 50, duration: 600 },
  { sb: 400, bb: 800, ante: 100, duration: 600 },
  { sb: 800, bb: 1600, ante: 200, duration: 600 },
];
const SUNDAY_PACKAGE = { 1: 3, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 };
const LEAGUE = { leagueId: 'league-1', leaguePoints: true, leaguePrize: 'chair_month', leagueAwardsMinField: 1 };
const HOUR = 60 * 60_000;
/** The real clock (the tests' own is a fake one): how long an answer takes. */
const realNow = performance.now.bind(performance);

beforeEach(() => { jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }); jest.setSystemTime(1_798_570_000_000); });
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); jest.restoreAllMocks(); });

// ═════════════════════════════════ the answer of 48aaf42 (live before this work) ══
/** TournamentManager.getTournamentStandings of 48aaf42, word for word. */
function answerOf48aaf42(this: any, tournamentId: string, tableManager: any): any {
  const t = this.tournaments.get(tournamentId);
  if (!t) {
    const kept = this.finishedStandings.get(tournamentId);
    if (!kept) return null;
    this.finishedStandings.stats.served++;
    return {
      tournamentId: kept.tournamentId, name: kept.name, status: kept.status,
      eliminationOrder: kept.eliminationOrder, players: kept.players, finishedAt: kept.finishedAt,
    };
  }
  const tied = this.tiedPlayerIdsOf(t);
  const players = t.players.map((p: any) => {
    const eliminated = !!p.eliminated || (p.finishPosition && p.finishPosition > 0);
    let chipCount = 0;
    if (!eliminated) {
      const tid = t.playerTableMap.get(p.playerId) ?? t.tableId ?? undefined;
      const table = tid ? tableManager?.getTable?.(tid) : null;
      const seats: any[] = Array.isArray(table?.seats) ? table.seats : [];
      const seat = seats.find((s: any) => s?.state === 'occupied' && !s.eliminated && s.playerId === p.playerId)
        ?? seats.find((s: any) => s?.state === 'occupied' && s.playerId === p.playerId);
      chipCount = seat?.chipCount ?? p.chips ?? 0;
    }
    return {
      playerId: p.playerId,
      playerName: p.playerName,
      chipCount,
      ...standingsPlaceOf(p, tied.has(p.playerId)),
    };
  });
  return {
    tournamentId,
    name: t.config.name,
    status: t.status,
    eliminationOrder: t.eliminationOrder || [],
    players,
    ...(t.status === 'finished' && t.finishedAt !== null ? { finishedAt: t.finishedAt } : {}),
  };
}
/** index.ts publicTournamentStandings of 48aaf42, word for word. */
function publicOf48aaf42(standings: any): any {
  if (!standings) return standings;
  const token = (playerId: unknown) => 'e' + createHash('sha256').update(String(standings.tournamentId) + '|' + String(playerId)).digest('hex').slice(0, 12);
  return {
    ...standings,
    eliminationOrder: (Array.isArray(standings.eliminationOrder) ? standings.eliminationOrder : []).map(token),
    players: (Array.isArray(standings.players) ? standings.players : []).map((p: any) => ({
      playerId: token(p.playerId),
      playerName: publicNameOf(p.playerName),
      chipCount: p.chipCount,
      ...(p.disqualified === true ? { disqualified: true } : {}),
      ...(p.tied === true ? { tied: true } : {}),
      finishPosition: p.finishPosition,
    })),
  };
}
/** What an app that knows nothing of the new keys reads out of an answer. */
function withoutTheNewKeys(answer: any): any {
  if (!answer) return answer;
  const { event: _event, ...rest } = answer;
  return { ...rest, players: rest.players.map(({ stack: _s, table: _t, isYou: _y, placePending: _p, ...row }: any) => row) };
}

// ════════════════════════════════════════════════════════════════ the world ══
/** Every key an answer may have (Contract S); anything else is a leak. */
const ANSWER_KEYS = ['tournamentId', 'name', 'status', 'eliminationOrder', 'players', 'finishedAt', 'event'];
const ROW_KEYS = ['playerId', 'playerName', 'chipCount', 'finishPosition', 'disqualified', 'tied', 'stack', 'table', 'isYou', 'placePending'];
const EVENT_KEYS = [
  'kind', 'type', 'leagueId', 'leaguePoints', 'leaguePrize', 'leagueAwardsMinField', 'seatPackage', 'seatsForTop',
  'entries', 'playersLeft', 'avgStack', 'startingStack', 'level', 'bb', 'tables', 'lateEntryOpen',
];

const NAMES = ['Casey R.', 'Morgan T.', 'Jordan P.', 'Riley K.', 'Avery S.', 'Quinn D.', 'Drew L.', 'Parker W.', 'Taylor B.'];
const PHONE = '3035550101';
interface Person { login: string; name: string; userId: number; master: string }
const person = (i: number): Person => ({
  login: `login-handle-${i + 1}`, name: NAMES[i] ?? `Entrant ${i + 1}`, userId: 991_700_001 + i, master: `mstr-0000-${String(i + 1).padStart(4, '0')}`,
});
const crowd = (n: number): Person[] => Array.from({ length: n }, (_, i) => person(i));

const CODE = [
  slice('// ===== Tournament level clock', '// ===== end tournament level clock =====\n'),
  slice('// ===== Live standings: the event block (owner 2026-12-29) =====', '// ===== end live standings event block =====\n'),
  fnSrc('function qualifierOfTournament('),
  fnSrc('function publicTournamentStandings('),
  fnSrc('function tournamentViewerOf('),
  fnSrc('function payoutSinceMark('),
  fnSrc('function restingShowdownHoldings('),
  // The REAL boot lines: what only index.ts knows, handed to TournamentManager.
  slice('tournamentManager.liveStandingsEventOf = liveStandingsEventOf;', 'tournamentManager.placePendingOf = handForHandBustPending;\n'),
  fnSrc('function handForHandBustPending('),
  `function wire(socket) {\n  ${handlerSrc('getTournamentStandings', '\n  });\n')}\n}`,
].join('\n');

type EventType = 'weekly' | 'online_league' | null;   // null = a custom tournament / Sit & Go
interface WorldOpts {
  people?: Person[];
  event?: EventType;
  /** The registry entry's own fields (seat package, league switches). */
  qt?: Record<string, unknown>;
  tables?: number;
  /** false = the single-table start: only `tableId`, nobody in the player -> table map. */
  mapped?: boolean;
}

function world(o: WorldOpts = {}) {
  const event: EventType = o.event === undefined ? 'weekly' : o.event;
  const people = o.people ?? crowd(4);
  const mapped = o.mapped ?? true;
  const tm = new TournamentManager();
  const tables = new TableManager();
  const authSessions = new Map<string, any>();
  const qualifierTournaments = new Map<string, any>();
  const handForHandStates = new Map<string, any>();
  const handForHandDrains = new Map<string, any>();
  const cfg = qualifierEventConfig(event);
  const name = event ? cfg.tournamentName : 'Friday Cup';
  const tid = tm.createTournament({
    name, buyIn: 0, prizePool: 0, maxPlayers: 999, startInterval: 0, blindLevels: LEVELS, startingChips: START,
    ...(event ? { qualifierType: event } : {}),
  } as any);
  const signIn = (p: Person): void => { authSessions.set(`S-${p.login}`, { userId: p.userId, masterUserId: p.master, username: p.login, phone: PHONE }); };
  // As index.ts does it: a qualifier / league entrant by his MASTER id only, any other by his local id.
  for (const p of people) {
    expect(tm.registerPlayer(tid, p.login, p.name, `S-${p.login}`, event ? undefined : p.userId, event ? p.master : undefined).success).toBe(true);
    signIn(p);
  }
  expect(tm.startTournament(tid)).toBeTruthy();
  if (event) {
    qualifierTournaments.set('Q-1', {
      qualifierId: 'Q-1', qualifierType: event, qualifierName: name, status: 'running', tournamentId: tid, startingStack: START,
      scheduledAt: new Date(Date.now() - 10 * 60_000).toISOString(),   // it began ten minutes ago: late entry is open
      players: people.map((p) => ({ playerId: p.login, masterPlayerId: p.master, playerName: p.name, phone: PHONE, socketId: `S-${p.login}` })),
      ...(event === 'online_league' ? { kind: 'league', ...LEAGUE } : {}), ...o.qt,
    });
  }
  const t = tm.getTournament(tid)!;
  const newTable = (n: number): PokerTable => {
    const label = event ? `${cfg.tableLabel} ${n}` : (mapped ? `Tournament: Friday Cup — Table ${n}` : 'Tournament: Friday Cup');
    const lvl = LEVELS[t.currentBlindLevel];
    return tables.getTable(tables.createQuickTable(label, 9, lvl.sb, lvl.bb, START, undefined, lvl.ante))!;
  };
  const start: PokerTable[] = Array.from({ length: o.tables ?? 1 }, (_, k) => newTable(k + 1));
  if (mapped) tm.setTableIds(tid, start.map((x) => x.config.tableId));
  else tm.setTableId(tid, start[0].config.tableId);
  const seat = (login: string, table: PokerTable, chips = START, at = table.seats.findIndex((s) => s.state === 'empty')): number => {
    expect(table.sitDown(at, t.players.find((p) => p.playerId === login)!.playerName, chips, login, false, true)).toBe(true);
    if (mapped) tm.setPlayerTable(tid, login, table.config.tableId);
    return at;
  };
  people.forEach((p, i) => seat(p.login, start[i % start.length]));

  const { exports: m, stubbed } = load(CODE, {
    tournamentManager: tm, tableManager: tables, authSessions, qualifierTournaments, handForHandStates, handForHandDrains,
    seatsForTopWith, qualifierWindows, standingsEventBlock, publicNameOf, createHash, GamePhase,
    // The clock's early-rooms / hand-for-hand parts, tested where they live.
    qualifierPreStartDealsAt: () => null, handForHandClockSig: () => '', handForHandClockFields: () => ({}),
  }, '{ wire, tournamentClockStateFor, publicTournamentStandings }');

  /** One question over a socket, through the REAL handler: the one answer, as it travels. `who` = a login, null = signed out. */
  const raw = (who: string | null, ...payload: unknown[]): any => {
    const sent: any[] = [];
    let handler: (...a: unknown[]) => void = () => { throw new Error('no handler'); };
    m.wire({
      id: who === null ? 'S-nobody' : `S-${who}`,
      on: (ev: string, f: any) => { expect(ev).toBe('getTournamentStandings'); handler = f; },
      emit: (ev: string, d: unknown) => { expect(ev).toBe('tournamentStandings'); sent.push(d); },
    });
    handler(...(payload.length > 0 ? payload : [{ tournamentId: tid }]));
    expect(sent).toHaveLength(1);   // answered at once: nothing is awaited (no DB, no network)
    return JSON.parse(JSON.stringify(sent[0]));
  };
  /** The answer every app got from 48aaf42 at this moment, as text. */
  const asBefore = (): string => JSON.stringify(publicOf48aaf42((answerOf48aaf42 as any).call(tm, tid, tables)));
  /** What may never be in an answer: socket ids, logins, local ids, master ids, a phone. */
  const secrets = (): string[] => [...[...authSessions].flatMap(([sid, s]) => [sid, s.username, s.userId, s.masterUserId]), PHONE].filter(Boolean).map(String);
  /** The answer about this world's tournament - with what must hold for EVERY answer. */
  const ask = (who: string | null = null): any => {
    const a = raw(who);
    expect(JSON.stringify(withoutTheNewKeys(a))).toBe(asBefore());
    const text = JSON.stringify(a);
    expect(secrets().filter((x) => text.includes(x))).toEqual([]);
    expect([
      ...Object.keys(a).filter((k) => !ANSWER_KEYS.includes(k)),
      ...a.players.flatMap((r: any) => Object.keys(r).filter((k) => !ROW_KEYS.includes(k))),
      ...(a.event ? Object.keys(a.event).filter((k) => !EVENT_KEYS.includes(k)).concat(EVENT_KEYS.filter((k) => !(k in a.event))) : []),
    ]).toEqual([]);
    return a;
  };
  /** A player's row (the rows follow the entrants' order). */
  const rowOf = (login: string, who: string | null = null): any => ask(who).players[t.players.findIndex((p) => p.playerId === login)];
  const eventTables = (): PokerTable[] => (mapped ? t.tableIds : [t.tableId!]).map((id) => tables.getTable(id)!).filter(Boolean);
  const L = people.map((p) => p.login);
  return { tm, tables, authSessions, tid, t, people, L, start, newTable, seat, signIn, raw, ask, asBefore, rowOf, eventTables, handForHandStates, handForHandDrains, m, stubbed };
}
type World = ReturnType<typeof world>;

const sum = (a: any): number => a.players.reduce((n: number, p: any) => n + (p.stack ?? 0), 0);
const col = (a: any, key: string): any[] => a.players.map((p: any) => p[key]);

// ═════════════════════════════════════ one hand, action by action, with numbers ══
describe('the chips in the pot belong to the player who put them in until he folds or the hand is over', () => {
  it('before the deal, blinds + antes, a raise, a call, a fold with chips in, the flop, an uncalled bet back, the hand over', () => {
    const w = world();
    const T = w.start[0];
    expect(col(w.ask(), 'stack')).toEqual([START, START, START, START]);
    expect(T.startNewHand()).toBe(true);
    // The first to act, the button, the small blind, the big blind.
    const order = [0, 1, 2, 3].map((k) => (T.activeSeatIndex + k) % 4);
    const inOrder = (key: string) => { const list = col(w.ask(), key); return order.map((i) => list[i]); };
    /** The list's numbers; the average never moves with a hand (what is folded into it is won when it is over). */
    const stacks = (...want: number[]) => { expect(inOrder('stack')).toEqual(want); expect(w.ask().event.avgStack).toBe(START); };
    const act = (f: (i: number) => boolean) => { expect(f(T.activeSeatIndex)).toBe(true); };

    expect(inOrder('chipCount')).toEqual([9_975, 9_975, 9_875, 9_775]);   // antes 25, blinds 100 / 200
    stacks(START, START, START, START);
    act((i) => T.playerRaise(i, 600));
    expect(inOrder('chipCount')).toEqual([9_375, 9_975, 9_875, 9_775]);
    stacks(START, START, START, START);
    act((i) => T.playerCall(i));
    stacks(START, START, START, START);
    act((i) => T.playerFold(i));                                          // the small blind folds: his 125 are gone that moment, the list has the number on his plate
    expect(inOrder('chipCount')).toEqual([9_375, 9_375, 9_875, 9_775]);
    stacks(START, START, 9_875, START);
    act((i) => T.playerCall(i));
    expect(T.currentPhase).toBe(GamePhase.Flop);
    stacks(START, START, 9_875, START);
    act((i) => T.playerCheck(i));                                         // the big blind
    act((i) => T.playerRaise(i, 1_000));                                  // the raiser bets
    expect(inOrder('chipCount')).toEqual([8_375, 9_375, 9_875, 9_375]);
    stacks(START, START, 9_875, START);
    act((i) => T.playerFold(i));
    stacks(START, 9_375, 9_875, START);
    act((i) => T.playerFold(i));                                          // nobody calls: his 1,000 come back, the pot is his
    expect(T.currentPhase).toBe(GamePhase.HandComplete);
    expect(T.actionLog.some((x) => x.action === 'uncalled bet (1000) returned')).toBe(true);
    expect(inOrder('stack')).toEqual([11_375, 9_375, 9_875, 9_375]);
    const over = w.ask();
    expect(col(over, 'stack')).toEqual(col(over, 'chipCount'));           // the hand is over: nothing is added any more
    expect([...w.stubbed]).toEqual([]);                                   // every name the real code read was real
  });

  it('an all-in player is not at 0 while his hand runs; when it is over the pot is counted once', () => {
    const w = world({ people: crowd(3) });
    const T = w.start[0];
    [2_000, 14_000, 14_000].forEach((c, i) => { T.seats[i].chipCount = c; });   // 3 x 10,000 in play
    T.presetFirstButton(0);                                                      // seat 0 (the short stack) acts first
    expect(T.startNewHand()).toBe(true);
    expect(T.activeSeatIndex).toBe(0);
    expect(T.playerAllIn(0) && T.playerCall(1) && T.playerCall(2)).toBe(true);
    expect(T.currentPhase).toBe(GamePhase.Flop);
    expect(w.ask().players.map((p: any) => [p.chipCount, p.stack])).toEqual([[0, 2_000], [12_000, 14_000], [12_000, 14_000]]);
    expect(T.playerRaise(1, 1_000) && T.playerCall(2)).toBe(true);
    expect(col(w.ask(), 'stack')).toEqual([2_000, 14_000, 14_000]);
    for (let g = 0; g < 9 && T.isHandInProgress(); g++) expect(T.playerCheck(T.activeSeatIndex)).toBe(true);
    expect(T.currentPhase).toBe(GamePhase.HandComplete);
    const over = w.ask();
    expect(sum(over)).toBe(3 * START);
    expect(col(over, 'stack')).toEqual(T.seats.slice(0, 3).map((s) => s.chipCount));
  });

  it('the engine pays, sets everybody\'s "in the pot" back to 0 and only then says the hand is over: whoever asks first counts nothing twice', () => {
    const w = world();
    const T = w.start[0];
    const atResult: unknown[] = [];
    T.on('handResult', () => { atResult.push([T.currentPhase, T.seats.reduce((n, s) => n + s.totalInvestedThisHand, 0), sum(w.ask())]); });
    expect(T.startNewHand()).toBe(true);
    for (let g = 0; g < 5 && T.isHandInProgress(); g++) expect(T.playerFold(T.activeSeatIndex)).toBe(true);
    expect(atResult).toEqual([[GamePhase.HandComplete, 0, 4 * START]]);
  });

  it('a missed blind is only a debt; the dead blind he comes back with is his until he folds', () => {
    const w = world();
    const T = w.start[0];
    T.presetFirstButton(0);
    /** One hand folded round; everybody keeps the stack he began it with until he folds. */
    const hand = (): string[] => {
      const before = T.seats.slice(0, 4).map((s) => s.chipCount);
      expect(T.startNewHand()).toBe(true);
      const posted = T.actionLog.map((x) => x.action);
      for (let g = 0; g < 9 && T.isHandInProgress(); g++) {
        expect(col(w.ask(), 'stack')).toEqual(before.map((chips, i) => (T.seats[i].folded ? T.seats[i].chipCount : chips)));
        expect(T.playerFold(T.activeSeatIndex)).toBe(true);
      }
      expect(T.isHandInProgress()).toBe(false);
      expect(sum(w.ask())).toBe(4 * START);
      return posted;
    };
    T.setSittingOutSeats([2]);
    hand(); hand(); hand();                               // seat 2 is away over both his blinds
    expect(T.seats[2]).toMatchObject({ missedBlind: 'both', deadBlindOwedChips: 300, chipCount: START });
    T.setSittingOutSeats([]);
    const back = [hand(), hand(), hand(), hand()].flat();
    expect(back.some((x) => x.startsWith('posted dead blind'))).toBe(true);
    expect(T.seats[2].deadBlindOwedChips).toBe(0);
  });

  it('a hand STUCK in Showdown after a payout fault: nothing paid, all paid, half paid - never a chip twice', () => {
    const stuck = (fault: 'before' | 'after' | 'half way') => {
      const w = world({ people: crowd(2) });
      const T = w.start[0];
      expect(T.startNewHand()).toBe(true);
      while (T.currentPhase !== GamePhase.River) { const i = T.activeSeatIndex; if (!T.playerCall(i)) expect(T.playerCheck(i)).toBe(true); }
      expect(T.playerCheck(T.activeSeatIndex)).toBe(true);
      // The faults of fix4ServerReview.test.ts: before a chip moves, after all are paid, half way.
      const pots = (T as any).sidePotManager;
      const award = pots.awardPots.bind(pots);
      if (fault === 'before') pots.awardPots = () => { throw new TypeError('staged fault'); };
      if (fault === 'after') (T as any).buildPotBreakdown = () => { throw new TypeError('staged fault'); };
      if (fault === 'half way') {
        pots.awardPots = (...x: any[]) => {
          const r = award(...x);
          const [who, amount] = [...r.winnings][0];
          return { ...r, winnings: { *[Symbol.iterator]() { yield [who, Math.floor(amount / 2)]; throw new TypeError('staged fault'); } } };
        };
      }
      expect(() => T.playerCheck(T.activeSeatIndex)).toThrow('staged fault');
      expect(T.currentPhase).toBe(GamePhase.Showdown);
      return w;
    };
    for (const fault of ['before', 'after', 'half way'] as const) expect([fault, sum(stuck(fault).ask())]).toEqual([fault, 2 * START]);
    // CONTROL: without index.ts's reading of such a table the paid pot counts double.
    const control = stuck('after');
    control.tm.settledHoldingsOf = null;
    expect(sum(control.ask())).toBeGreaterThan(2 * START);
  });
});

// ════════════════════════════════════════════════ whole events, played for real ══
describe('whole events, hand by hand on the real tables, two tables at the same time', () => {
  /** A repeatable number stream for the choices. */
  const dice = (seed: number) => { let s = seed >>> 0; return (n: number) => { s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0; return Math.floor((s / 2 ** 32) * n); }; };
  const live = (T: PokerTable) => T.seats.filter((s) => s.state === 'occupied' && !s.eliminated);

  function play(seed: number, event: EventType, seen: Set<string>): number {
    const roll = dice(seed);
    const w = world({ people: crowd(14), event, tables: 2, qt: event === 'weekly' ? { seatPackage: SUNDAY_PACKAGE } : {} });
    const due = new Map<string, number>(w.L.map((id) => [id, START]));   // the stack each player still in must be shown with NOW, less what he has folded into the hand being played
    let checks = 0;
    let lastTableNo = 2;

    type At = { T: PokerTable; s: PokerTable['seats'][number] };
    /** Ask (each time as another player) and compare the whole answer with the tables. `seatless` = who has no seat now; `flagged` = the seat just flagged out, its bust not settled. */
    const check = (seatless: string | null = null, flagged: At | null = null) => {
      const who = w.L[checks++ % w.L.length];
      const a = w.ask(who);
      const running = w.t.status === 'running';
      const at = new Map<string, At>();
      for (const T of w.eventTables()) for (const s of live(T)) at.set(s.playerId, { T, s });
      if (flagged) at.set(flagged.s.playerId, flagged);
      const stillIn = w.t.players.filter((p) => running && !p.eliminated);
      const tableNo = (id: string) => { const x = at.get(id); return x ? Number(/(\d+)$/.exec(x.T.config.tableName)![1]) : undefined; };
      const folded = (id: string): number => { const x = at.get(id); return x && x.T.isHandInProgress() && x.s.folded ? x.s.totalInvestedThisHand : 0; };
      expect(a.players.map((r: any, i: number) => [w.L[i], r.stack, r.table, r.isYou])).toEqual(w.t.players.map((p) => [
        p.playerId, stillIn.includes(p) ? due.get(p.playerId)! - folded(p.playerId) : undefined, stillIn.includes(p) ? tableNo(p.playerId) : undefined, p.playerId === who ? true : undefined,
      ]));
      expect(sum(a)).toBe(running ? w.t.entries * START - stillIn.reduce((n, p) => n + folded(p.playerId), 0) : 0);
      if (event) {
        const lvl = w.t.currentBlindLevel;
        expect(a.event).toMatchObject({
          entries: w.t.entries, startingStack: START, level: lvl + 1, bb: LEVELS[lvl].bb, playersLeft: running ? stillIn.length : 1,
          tables: new Set(stillIn.map((p) => tableNo(p.playerId)).filter(Boolean)).size,
          avgStack: Math.round((w.t.entries * START) / (running ? stillIn.length : 1)),
        });
      } else expect('event' in a).toBe(false);
      for (const p of stillIn) {
        const x = at.get(p.playerId);
        if (!x) { expect(p.playerId).toBe(seatless); seen.add('no seat for a moment'); continue; }
        const inHand = x.T.isHandInProgress();
        if (inHand && x.s.allIn && x.s.chipCount === 0) seen.add('all-in');
        if (inHand && x.s.folded && x.s.totalInvestedThisHand > 0) {
          seen.add('folded with chips in the pot');
          expect(a.players[w.t.players.indexOf(p)].stack).toBe(x.s.chipCount);   // the number on his plate
        }
        if (x.s.missedBlind !== 'none') seen.add('missed blind');
      }
    };

    const sit = (login: string, T: PokerTable, chips: number) => {
      if (!T.seats.some((s) => s.state === 'empty')) T.standUp(T.seats.findIndex((s) => s.eliminated));   // a full table: a busted player's seat is cleared, as index.ts does
      if (T.isHandInProgress()) seen.add('sat down in the middle of a hand');
      w.seat(login, T, chips);
      due.set(login, chips);
      check();
    };
    const move = (from: PokerTable, to: PokerTable, login: string) => {
      const { seatIndex, chipCount } = live(from).find((x) => x.playerId === login)!;
      from.standUp(seatIndex);
      check(login);                                       // he has no seat: still shown with his chips
      sit(login, to, chipCount);
      seen.add('moved');
    };
    /** `T`'s hand is over: busts, a re-entry, a table break, a balancing move, a new table, a new level. */
    const between = (T: PokerTable) => {
      for (const s of live(T)) due.set(s.playerId, s.chipCount);
      check();
      const busted = live(T).filter((s) => s.chipCount <= 0);
      for (const s of busted) {
        s.eliminated = true;
        check(null, { T, s });                            // flagged out on the table, not yet out in the event: 0 chips, at THIS table (an older busted seat of his can be at the other one)
        w.tm.eliminatePlayer(w.tid, s.playerId);
        seen.add('bust');
        check();
      }
      if (w.t.status !== 'running') return;
      if (busted.length > 0 && w.t.entries < 20) {
        const login = busted[0].playerId;
        expect(w.tm.reinstateForReentry(w.tid, login, START)).toBe(true);
        due.set(login, START);
        check(login);                                     // back in, no seat yet - his busted one is still on the table
        sit(login, T, START);
        if (T.seats.filter((s) => s.playerId === login).length > 1) seen.add('re-entry beside his old seat');
      }
      const other = w.eventTables().find((X) => X !== T);
      if (other && live(T).length + live(other).length <= 9) {
        for (const s of live(T)) move(T, other, s.playerId);
        w.tm.setTableIds(w.tid, w.t.tableIds.filter((id) => id !== T.config.tableId));
        seen.add('table broken');
        check();
        return;
      }
      const diff = other ? live(T).length - live(other).length : 0;
      if (other && live(other).length < 9 && (diff >= 2 || (diff > -2 && live(T).length > 3 && roll(100) < 15))) {
        move(T, other, live(T)[roll(live(T).length)].playerId);
      }
      if (!other && live(T).length >= 6 && roll(100) < 5) {   // a new table opens: number 3, 4, ...
        const extra = w.newTable(++lastTableNo);
        expect(w.tm.addTable(w.tid, extra.config.tableId)).toBe(true);
        for (const s of live(T).slice(0, 3)) move(T, extra, s.playerId);
      }
      if (w.t.currentBlindLevel < LEVELS.length - 1 && roll(100) < 8) {
        const lvl = w.tm.advanceLevel(w.tid)!;               // at the other table in the middle of its hand
        for (const X of w.eventTables()) { X.config.smallBlind = lvl.sb; X.config.bigBlind = lvl.bb; X.config.ante = lvl.ante; }
        check();
      }
    };
    const act = (T: PokerTable) => {
      const i = T.activeSeatIndex;
      const owes = T.currentBetToMatch - T.seats[i].currentBet;
      const r = roll(100);
      let ok = false;
      if (r < 4) ok = T.playerAllIn(i);
      else if (r < 28) ok = T.playerRaise(i, T.getMinRaise() + roll(4) * T.config.bigBlind);
      else if (r < 52 && owes > 0) ok = T.playerFold(i);
      expect(ok || (owes > 0 ? T.playerCall(i) : T.playerCheck(i)) || T.playerFold(i)).toBe(true);
      if (T.actionLog.some((x) => x.action.startsWith('uncalled bet'))) seen.add('uncalled bet back');
      if (T.actionLog.some((x) => x.action.startsWith('posted dead blind'))) seen.add('dead blind');
    };

    check();
    for (let step = 0; step < 30_000 && w.t.status === 'running'; step++) {
      const all = w.eventTables();
      const T = all[roll(all.length)];
      if (T.isHandInProgress()) act(T);
      else {
        T.setSittingOutSeats(live(T).filter(() => roll(100) < 15).map((s) => s.seatIndex));
        if (!T.startNewHand()) { T.setSittingOutSeats([]); T.startNewHand(); }
      }
      if (T.isHandInProgress()) check(); else between(T);
    }
    expect(w.t.status).toBe('finished');
    check();
    expect([...w.stubbed]).toEqual([]);
    return checks;
  }

  it('after EVERY action: the stacks and what is folded into the hands add up to entries x the starting stack, nobody\'s moves before he folds, tables and numbers are right, every key of before is as before', () => {
    const seen = new Set<string>();
    const must = [
      'all-in', 'folded with chips in the pot', 'uncalled bet back', 'missed blind', 'dead blind', 'bust', 're-entry beside his old seat',
      'moved', 'no seat for a moment', 'sat down in the middle of a hand', 'table broken',
    ];
    let checks = 0;
    // Three events at least, more until each of these has come up (the cards are not repeatable).
    for (let k = 1; k <= 3 || (k <= 40 && must.some((x) => !seen.has(x))); k++) checks += play(k, (['weekly', 'online_league', null] as const)[k % 3], seen);
    expect(must.filter((x) => !seen.has(x))).toEqual([]);
    expect(checks).toBeGreaterThan(300);
  }, 240_000);
});

// ═════════════════════════════════════════ tables, moves, re-entries, one by one ══
describe('the seat a player is shown with', () => {
  it('his table\'s number (as on the stream); while he is being moved: the chips he was last seen with and no table', () => {
    const w = world({ people: crowd(6), tables: 2 });
    const [A, B] = w.start;
    expect([A.config.tableName, B.config.tableName]).toEqual(['Qualifier Table 1', 'Qualifier Table 2']);
    A.seats[0].chipCount = 13_000; A.seats[1].chipCount = 7_000;
    const a = w.ask();
    expect(col(a, 'table')).toEqual([1, 2, 1, 2, 1, 2]);
    expect(col(a, 'stack')).toEqual([13_000, START, 7_000, START, START, START]);
    expect(a.event.tables).toBe(2);
    A.standUp(0);
    expect(w.rowOf(w.L[0])).toMatchObject({ stack: 13_000, chipCount: START });   // chipCount = what it always said at such a moment: his starting stack
    expect('table' in w.rowOf(w.L[0])).toBe(false);
    expect(sum(w.ask())).toBe(6 * START);
    w.seat(w.L[0], B, 13_000);
    expect(w.rowOf(w.L[0])).toMatchObject({ stack: 13_000, table: 2 });
    // Nobody had asked before he was moved: the chips his entry started with.
    const fresh = world();
    fresh.start[0].standUp(1);
    expect(fresh.rowOf(fresh.L[1])).toMatchObject({ stack: START, finishPosition: null });
  });

  it('`tables` = the tables with a player still in, not the ones that are open', () => {
    const w = world({ people: crowd(4), tables: 2 });
    const extra = w.newTable(3);
    expect(w.tm.addTable(w.tid, extra.config.tableId)).toBe(true);
    expect(w.ask().event.tables).toBe(2);
    w.start[1].standUp(w.start[1].seats.findIndex((s) => s.playerId === w.L[1]));
    w.seat(w.L[1], extra);
    expect(w.ask().event.tables).toBe(3);
    expect(w.rowOf(w.L[1]).table).toBe(3);
  });

  it('a re-entered player: his LIVE seat, never the one he busted from - also before he has a seat and while he is moved', () => {
    const w = world({ people: crowd(6), tables: 2 });
    const [A, B] = w.start;
    const me = w.L[2];                                            // table 1, seat 1
    expect(A.seats[1].playerId).toBe(me);
    A.seats[1].chipCount = 0; A.seats[0].chipCount = 2 * START;
    A.seats[1].eliminated = true;
    expect(w.rowOf(me)).toMatchObject({ stack: 0, table: 1, finishPosition: null });   // flagged out, his bust not yet settled
    w.tm.eliminatePlayer(w.tid, me);
    const out = w.rowOf(me, me);
    expect(out).toMatchObject({ finishPosition: 6, chipCount: 0, isYou: true });
    expect('stack' in out || 'table' in out).toBe(false);

    expect(w.tm.reinstateForReentry(w.tid, me, START)).toBe(true);
    expect(w.rowOf(me)).toMatchObject({ stack: START, finishPosition: null });   // back in, no seat yet: not the 0 of his busted seat
    expect('table' in w.rowOf(me)).toBe(false);
    expect(w.seat(me, A, START, 5)).toBe(5);
    expect(A.seats[1]).toMatchObject({ playerId: me, eliminated: true, chipCount: 0 });   // still there, and first in line
    expect(w.rowOf(me)).toMatchObject({ stack: START, table: 1 });
    expect(A.startNewHand()).toBe(true);
    while (A.activeSeatIndex !== 5) expect(A.playerCall(A.activeSeatIndex)).toBe(true);
    const inBefore = A.seats[5].totalInvestedThisHand - A.seats[5].currentBet;
    expect(A.playerRaise(5, 900)).toBe(true);
    expect(w.rowOf(me)).toMatchObject({ stack: START, chipCount: START - inBefore - 900 });
    for (let g = 0; g < 9 && A.isHandInProgress(); g++) expect(A.playerFold(A.activeSeatIndex)).toBe(true);
    const won = A.seats[5].chipCount;
    expect(won).toBeGreaterThan(START);
    expect(w.rowOf(me).stack).toBe(won);
    A.standUp(5);
    expect(w.rowOf(me).stack).toBe(won);                          // being moved: not the 0 of his busted seat
    w.seat(me, B, won);
    const a = w.ask(me);
    expect(a.players[2]).toMatchObject({ stack: won, table: 2, isYou: true });
    expect(sum(a)).toBe(7 * START);
    expect(a.event).toMatchObject({ entries: 7, playersLeft: 6, avgStack: Math.round((7 * START) / 6) });
    // He busts again, at table 2: that seat (his bust not settled yet), not the older one at table 1.
    const again = B.seats.find((s) => s.playerId === me)!;
    again.chipCount = 0; again.eliminated = true;
    expect(w.rowOf(me)).toMatchObject({ stack: 0, table: 2 });
  });

  it('a single-table tournament (nobody in the player -> table map)', () => {
    const w = world({ event: null, mapped: false });
    const T = w.start[0];
    expect([w.t.tableIds, w.t.playerTableMap.size]).toEqual([[], 0]);
    expect(T.startNewHand()).toBe(true);
    expect(T.playerRaise(T.activeSeatIndex, 700)).toBe(true);
    const a = w.ask(w.L[3]);
    expect(col(a, 'stack')).toEqual([START, START, START, START]);
    expect(col(a, 'table')).toEqual([1, 1, 1, 1]);
    expect(col(a, 'isYou')).toEqual([undefined, undefined, undefined, true]);
    expect('event' in a).toBe(false);
  });

  it('the early rooms, before the first deal; a late entrant, before and after he has a seat', () => {
    const w = world({ people: crowd(5), tables: 2, event: 'online_league' });
    expect(w.tm.pauseTournament(w.tid, true, 'prestart')).toBe(true);
    const early = w.ask(w.L[4]);
    expect([sum(early), col(early, 'table')]).toEqual([5 * START, [1, 2, 1, 2, 1]]);
    expect(early.event).toMatchObject({ entries: 5, playersLeft: 5, level: 1, bb: 200, avgStack: START, tables: 2 });
    const late = person(5);
    w.signIn(late);
    expect(w.tm.addLateEntrant(w.tid, late.login, late.name, `S-${late.login}`, START, { masterUserId: late.master })).toBeTruthy();
    expect(w.rowOf(late.login, late.login)).toMatchObject({ stack: START, isYou: true });
    expect('table' in w.rowOf(late.login)).toBe(false);
    w.seat(late.login, w.start[1]);
    expect(w.rowOf(late.login)).toMatchObject({ stack: START, table: 2 });
    expect(sum(w.ask())).toBe(6 * START);
  });

  it('while people register nobody has a stack or a table', () => {
    const w = world();
    const next = w.tm.createTournament({ name: 'Second Cup', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: LEVELS, startingChips: START } as any);
    w.tm.registerPlayer(next, w.L[0], w.people[0].name, `S-${w.L[0]}`, w.people[0].userId);
    const a = w.raw(w.L[0], { tournamentId: next });
    expect(a).toMatchObject({ status: 'registering', players: [{ playerName: 'Casey R.', isYou: true, finishPosition: null }] });
    expect('stack' in a.players[0] || 'table' in a.players[0] || 'event' in a).toBe(false);
  });
});

// ═════════════════════════════════════════════ out, tied, disqualified, finished ══
describe('places, the finish and the kept roster', () => {
  it('out / tied / disqualified: no stack, no table; the finish; an hour later (kept roster); after a restart - and always his own row', () => {
    const w = world({ people: crowd(6), event: 'online_league' });
    const stored: string[] = [];
    w.tm.setFinishedStandingsPersistence({ save: (rec) => { stored.push(serializeFinishedStandings(rec)); return true; }, drop: () => true });
    const T = w.start[0];
    const own = (a: any) => col(a, 'isYou').map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
    // Seats 4 and 5 bust in the same hand with equal stacks.
    [30_000, START, START, START, 0, 0].forEach((c, i) => { T.seats[i].chipCount = c; });
    expect(w.tm.markSimultaneousBustTie(w.tid, [w.L[4], w.L[5]])).toBe(true);
    for (const i of [4, 5]) { T.seats[i].eliminated = true; w.tm.eliminatePlayer(w.tid, w.L[i]); }
    let a = w.ask(w.L[5]);
    expect(a.players.slice(4)).toEqual([expect.objectContaining({ finishPosition: 6, tied: true }), expect.objectContaining({ finishPosition: 5, tied: true, isYou: true })]);
    expect(col(a, 'stack')).toEqual([30_000, START, START, START, undefined, undefined]);
    expect(col(a, 'table')).toEqual([1, 1, 1, 1, undefined, undefined]);
    // Disqualified: no place, no stack (the chips on his seat leave play with him, nobody is given them).
    expect(w.tm.disqualifyPlayer(w.tid, w.L[3])).toMatchObject({ finished: false });
    a = w.ask(w.L[3]);
    expect(a.players[3]).toEqual({ playerId: a.players[3].playerId, playerName: 'Riley K.', chipCount: 0, disqualified: true, isYou: true, finishPosition: null });
    expect(a.event).toMatchObject({ entries: 6, playersLeft: 3 });
    expect(sum(a)).toBe(5 * START);
    // The finish.
    for (const i of [2, 1]) { T.seats[0].chipCount += T.seats[i].chipCount; T.seats[i].chipCount = 0; T.seats[i].eliminated = true; w.tm.eliminatePlayer(w.tid, w.L[i]); }
    expect(w.t.status).toBe('finished');
    a = w.ask(w.L[1]);
    expect(col(a, 'finishPosition')).toEqual([1, 2, 3, null, 6, 5]);
    expect([...col(a, 'stack'), ...col(a, 'table')].filter((x) => x !== undefined)).toEqual([]);
    expect([a.status, typeof a.finishedAt, own(a)]).toEqual(['finished', 'number', [1]]);
    expect(a.event).toMatchObject({ kind: 'league', entries: 6, playersLeft: 1, tables: 0 });
    // The live record is dropped an hour after the finish: the kept roster answers, and still marks his own row.
    jest.setSystemTime(Date.now() + HOUR + 1_000);
    expect(w.tm.pruneEndedTournaments()).toEqual([w.tid]);
    const kept = w.L.map((id) => w.ask(id));
    expect(kept.map(own)).toEqual([[0], [1], [2], [3], [4], [5]]);
    expect(own(w.ask(null))).toEqual([]);
    expect(kept.every((x) => !('event' in x) && x.players.every((p: any) => !('stack' in p) && !('table' in p)))).toBe(true);
    // Nothing new is stored for it: the text that goes to Redis has the keys it always had.
    expect(stored.length).toBeGreaterThan(0);
    const rec = JSON.parse(stored[stored.length - 1]);
    expect(Object.keys(rec).sort()).toEqual(['accounts', 'card', 'cardKey', 'eliminationOrder', 'finishedAt', 'name', 'players', 'status', 'tournamentId', 'v']);
    expect([...new Set(rec.players.flatMap((p: any) => Object.keys(p)))].sort()).toEqual(['chipCount', 'disqualified', 'finishPosition', 'playerId', 'playerName', 'tied']);
    // After a restart: read back, his own row is still his.
    const after = new TournamentManager();
    expect(after.restoreFinishedStandings(stored.slice(-1).map(parseFinishedStandings))).toBe(1);
    const afterFor = (viewer: any) => own(w.m.publicTournamentStandings(after.getTournamentStandings(w.tid, w.tables, { viewer })));
    expect(w.people.map((p) => afterFor({ userId: p.userId, masterUserId: p.master }))).toEqual([[0], [1], [2], [3], [4], [5]]);
    expect(afterFor(null)).toEqual([]);
  });

  it('the kept roster of any other tournament: his row by his local id', () => {
    const w = world({ event: null, people: crowd(3) });
    w.tm.eliminatePlayer(w.tid, w.L[2]); w.tm.eliminatePlayer(w.tid, w.L[1]);
    jest.setSystemTime(Date.now() + HOUR + 1_000);
    expect(w.tm.pruneEndedTournaments()).toEqual([w.tid]);
    const marks = (who: string | null) => col(w.ask(who), 'isYou').map((x) => x === true);
    expect([...w.L, null].map(marks)).toEqual([[true, false, false], [false, true, false], [false, false, true], [false, false, false]]);
  });

  it('a kept roster with an entrant who has no account (a bot) marks nobody: nothing in it says whose row is whose', () => {
    const w = world({ event: null, people: crowd(3) });
    delete (w.t.players[0] as any).userId;                                        // as a bot is entered: no local id, no master id
    expect(col(w.ask(w.L[1]), 'isYou')).toEqual([undefined, true, undefined]);    // while it is played: by the live entries
    w.tm.eliminatePlayer(w.tid, w.L[2]); w.tm.eliminatePlayer(w.tid, w.L[1]);
    jest.setSystemTime(Date.now() + HOUR + 1_000);
    w.tm.pruneEndedTournaments();
    expect(col(w.ask(w.L[1]), 'isYou')).toEqual([undefined, undefined, undefined]);
    expect(col(w.ask(w.L[2]), 'isYou')).toEqual([undefined, undefined, undefined]);
    expect(keptRowIndexOf({ players: [{}, {}] as any, accounts: [{ userId: 7 }] }, { userId: 7 })).toBe(-1);
  });
});

// ═══════════════════════════════ hand for hand: no place before every table is done ══
describe('a bust of a hand-for-hand hand', () => {
  const bustsOf = (...logins: string[]) => ({ round: { busts: logins.map((playerId) => ({ playerId })) } });

  it('his place is open until the hand is settled at every table (also while the round drains), then it is the final one', () => {
    const w = world({ people: crowd(6), tables: 2 });
    expect(w.tm.eliminatePlayer(w.tid, w.L[4])!.position).toBe(6);                      // out before the round: told, final
    // The round's hand: L0 is out at table 1 while table 2 still plays it.
    w.tm.eliminatePlayer(w.tid, w.L[0]);
    w.handForHandStates.set(w.tid, bustsOf(w.L[0]));
    expect(col(w.ask(w.L[0]), 'placePending')).toEqual([true, undefined, undefined, undefined, undefined, undefined]);
    expect(w.rowOf(w.L[0], w.L[0])).toMatchObject({ isYou: true, placePending: true, finishPosition: 5 });   // the key an older app reads stays
    // Table 2: L1 is out too, with more chips at the start of the hand. Both wait for the settle.
    w.tm.eliminatePlayer(w.tid, w.L[1]);
    w.handForHandStates.set(w.tid, bustsOf(w.L[0], w.L[1]));
    expect(col(w.ask(), 'placePending')).toEqual([true, true, undefined, undefined, undefined, undefined]);
    // A release while a table still plays it: the round drains, the places are still open.
    w.handForHandStates.delete(w.tid);
    w.handForHandDrains.set(w.tid, { st: bustsOf(w.L[0], w.L[1]) });
    expect(col(w.ask(), 'placePending')).toEqual([true, true, undefined, undefined, undefined, undefined]);
    // Settled (index.ts placeAndTellHandForHandBusts: the busts are taken, then placed by their starting stacks).
    w.handForHandDrains.get(w.tid).st.round.busts.splice(0);
    w.tm.placeSimultaneousBusts(w.tid, [{ playerId: w.L[0], startStack: 9_000, order: 0 }, { playerId: w.L[1], startStack: 4_000, order: 9 }]);
    const a = w.ask(w.L[0]);
    expect(col(a, 'placePending').filter((x) => x !== undefined)).toEqual([]);
    expect([a.players[0].finishPosition, a.players[1].finishPosition]).toEqual([4, 5]);   // (5 and 4 before: the places that would have been shown)
  });

  it('a player who bought back in during the round is still in: nothing is open; when it cannot be read the answer goes without it', () => {
    const w = world({ people: crowd(4) });
    w.tm.eliminatePlayer(w.tid, w.L[0]);
    w.handForHandStates.set(w.tid, bustsOf(w.L[0]));
    w.t.players[0].eliminated = false;
    w.t.players[0].finishPosition = 0;
    expect(col(w.ask(), 'placePending')).toEqual([undefined, undefined, undefined, undefined]);
    w.t.players[0].eliminated = true;
    w.t.players[0].finishPosition = 4;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    w.tm.placePendingOf = () => { throw new TypeError('staged'); };
    const a = w.raw(w.L[1]);
    expect([col(a, 'placePending').filter(Boolean), a.players[1].isYou, a.event.entries]).toEqual([[], true, 4]);
    expect(w.tm.finishedStandingsHealth().standingsFailures).toBe(1);
  });

  it('once the event is over every place is the final one, also of a round that is not told yet (nothing is re-placed after the finish)', () => {
    const w = world({ people: crowd(3) });
    w.tm.eliminatePlayer(w.tid, w.L[2]);
    w.handForHandStates.set(w.tid, bustsOf(w.L[2]));
    expect(col(w.ask(), 'placePending')).toEqual([undefined, undefined, true]);
    w.tm.eliminatePlayer(w.tid, w.L[1]);
    expect(w.t.status).toBe('finished');
    const a = w.ask(w.L[2]);
    expect([col(a, 'placePending').filter(Boolean), col(a, 'finishPosition')]).toEqual([[], [1, 2, 3]]);
    w.tm.placeSimultaneousBusts(w.tid, [{ playerId: w.L[2], startStack: 9_000, order: 0 }, { playerId: w.L[1], startStack: 4_000, order: 1 }]);
    expect(col(w.ask(), 'finishPosition')).toEqual([1, 2, 3]);
  });
});

// ════════════════════════════════════════════════════════════ isYou: the account ══
describe('isYou is the asking ACCOUNT\'s own row', () => {
  it.each([['a qualifier: the master id', 'weekly'], ['any other tournament: the local id', null]] as Array<[string, EventType]>)(
    'four players with the same public name (%s)', (_label, event) => {
      const same = crowd(4).map((p) => ({ ...p, name: 'Jordan P.' }));
      const w = world({ people: same, event });
      const marks = (who: string | null) => col(w.ask(who), 'isYou').map((x) => x === true);
      expect(col(w.ask(), 'playerName')).toEqual(['Jordan P.', 'Jordan P.', 'Jordan P.', 'Jordan P.']);
      expect(w.L.map(marks)).toEqual([[true, false, false, false], [false, true, false, false], [false, false, true, false], [false, false, false, true]]);
      expect(marks(null)).toEqual([false, false, false, false]);                      // signed out
      // Signed in under the same name, but no entry.
      w.authSessions.set('S-somebody-else', { userId: 991_799_999, masterUserId: 'mstr-0000-9999', username: 'Somebody Else' });
      expect(marks('somebody-else')).toEqual([false, false, false, false]);
      // A session without any id never matches an entrant without that id.
      w.authSessions.set('S-no-ids', { userId: undefined, masterUserId: null, username: same[0].login });
      expect(marks('no-ids')).toEqual([false, false, false, false]);
    });

  it('the key is only ever `true`, and only on that row; the public builder names every key it lets out', () => {
    const w = world();
    const a = w.ask(w.L[2]);
    expect(a.players.filter((p: any) => 'isYou' in p)).toEqual([a.players[2]]);
    expect(a.players[2].isYou).toBe(true);
    const odd = w.m.publicTournamentStandings({ tournamentId: 'x', players: [{ playerId: 'a', playerName: 'Casey R.', chipCount: 1, finishPosition: null, isYou: 'yes', placePending: 1, stack: 1.5, table: '3', masterUserId: 'mstr' }] });
    expect(Object.keys(odd.players[0])).toEqual(['playerId', 'playerName', 'chipCount', 'finishPosition']);
  });
});

// ═════════════════════════════════════════════════════════════════ the event block ══
describe('event: a league night / qualifier only, its numbers the tables\' clock', () => {
  const clockOf = (w: World) => w.m.tournamentClockStateFor(w.tid).tournamentClock;
  const asTheClock = (w: World) => {
    jest.setSystemTime(Date.now() + 1_000);   // past the clock's own half-second memo
    const c = clockOf(w);
    const e = w.ask().event;
    expect([e.entries, e.playersLeft, e.avgStack, e.level, e.bb, e.seatsForTop]).toEqual([c.entries, c.playersLeft, c.avgStack, c.level, c.bb, c.paidPlaces]);
    return e;
  };

  it('the weekly qualifier with Sunday\'s seat package', () => {
    const w = world({ qt: { seatPackage: SUNDAY_PACKAGE, ...LEAGUE } });
    expect(asTheClock(w)).toEqual({
      kind: 'qualifier', type: 'weekly', leagueId: null, leaguePoints: null, leaguePrize: null, leagueAwardsMinField: null,
      seatPackage: { 1: 3, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 }, seatsForTop: 10,
      entries: 4, playersLeft: 4, avgStack: START, startingStack: START, level: 1, bb: 200, tables: 1, lateEntryOpen: true,
    });
    // Without a package: the standard award (top 3).
    expect(asTheClock(world())).toMatchObject({ seatPackage: null, seatsForTop: 3 });
  });

  it('a league night: its league fields, no seats; the numbers follow the blinds, a bust, a re-entry, a pause', () => {
    const w = world({ event: 'online_league', people: crowd(5) });
    expect(asTheClock(w)).toEqual({
      kind: 'league', type: 'online_league', leagueId: 'league-1', leaguePoints: true, leaguePrize: 'chair_month', leagueAwardsMinField: 1,
      seatPackage: null, seatsForTop: 0,
      entries: 5, playersLeft: 5, avgStack: START, startingStack: START, level: 1, bb: 200, tables: 1, lateEntryOpen: true,
    });
    w.tm.advanceLevel(w.tid);
    expect(asTheClock(w)).toMatchObject({ level: 2, bb: 400 });
    const [first, , , , last] = w.start[0].seats;
    [first.chipCount, last.chipCount] = [2 * START, 0];   // he lost his chips to the first
    w.tm.eliminatePlayer(w.tid, w.L[4]);
    expect(asTheClock(w)).toMatchObject({ entries: 5, playersLeft: 4, avgStack: 12_500 });
    w.start[0].standUp(4);
    w.tm.reinstateForReentry(w.tid, w.L[4], START);
    expect(asTheClock(w)).toMatchObject({ entries: 6, playersLeft: 5, avgStack: 12_000 });
    expect(w.tm.pauseTournament(w.tid, true)).toBe(true);
    expect(asTheClock(w)).toMatchObject({ level: 2, bb: 400, playersLeft: 5 });
  });

  it('a player who leaves WITH his chips (30 hands away, a no-show, a ban): the average is that of the stacks in the list, on the clock too', () => {
    const w = world({ event: 'online_league', people: crowd(6), tables: 2 });
    const [A, B] = w.start;
    const listed = (e: any) => { const a = w.ask(); expect(e.avgStack).toBe(Math.round(sum(a) / a.players.filter((p: any) => 'stack' in p).length)); };
    [A.seats[0].chipCount, A.seats[1].chipCount] = [16_000, 4_000];
    listed(asTheClock(w));
    // Removed for sitting out: index.ts sets his stack to 0 and settles it as a bust.
    A.seats[1].chipCount = 0;
    w.tm.eliminatePlayer(w.tid, w.L[2]);
    let e = asTheClock(w);
    expect(e).toMatchObject({ entries: 6, playersLeft: 5, avgStack: 56_000 / 5 });   // (6 x 10,000 / 5 = 12,000 was too much)
    listed(e);
    // Banned in the middle of a hand: disqualified, folded, his seat stood up. What he put in the pot is won by another when the hand is over.
    expect(B.startNewHand()).toBe(true);
    while (B.currentPhase === GamePhase.PreFlop) { const i = B.activeSeatIndex; expect(B.playerCall(i) || B.playerCheck(i)).toBe(true); }
    const banned = B.activeSeatIndex;
    const bannedId = B.seats[banned].playerId;
    const paid = B.seats[banned].totalInvestedThisHand;
    expect(paid).toBeGreaterThanOrEqual(200);
    w.tm.disqualifyPlayer(w.tid, bannedId);
    listed(asTheClock(w));
    for (let g = 0; g < 9 && B.isHandInProgress(); g++) expect(B.playerFold(B.activeSeatIndex)).toBe(true);
    B.standUp(banned);
    e = asTheClock(w);
    expect(e).toMatchObject({ entries: 6, playersLeft: 4, avgStack: Math.round((56_000 - START + paid) / 4) });
    listed(e);
    // A table that cannot be read, or a late entrant who was never at a seat yet: the entries' chips, as before.
    const read = jest.spyOn(B, 'isHandInProgress').mockImplementation(() => { throw new Error('staged fault'); });
    jest.setSystemTime(Date.now() + 1_000);
    expect(clockOf(w).avgStack).toBe((6 * START) / 4);
    read.mockRestore();
    const late = person(6);
    w.signIn(late);
    expect(w.tm.addLateEntrant(w.tid, late.login, late.name, `S-${late.login}`, START, { masterUserId: late.master })).toBeTruthy();
    expect(asTheClock(w).avgStack).toBe((7 * START) / 5);
    w.seat(late.login, B, START);
    e = asTheClock(w);
    expect(e.avgStack).toBe(Math.round((56_000 + paid) / 5));
    listed(e);
    // Removed by staff, and he buys back in while late entry is open: he plays, so he is in the list and his chips count
    // (his entry keeps `disqualified`, so his row does too; without a `stack` he was missing and the average too low).
    expect('stack' in w.rowOf(bannedId)).toBe(false);
    expect(w.tm.reinstateForReentry(w.tid, bannedId, START)).toBe(true);
    w.seat(bannedId, A, START);
    expect(w.rowOf(bannedId, bannedId)).toMatchObject({ stack: START, table: 1, disqualified: true, isYou: true });
    e = asTheClock(w);
    expect(e).toMatchObject({ playersLeft: 6, avgStack: Math.round((56_000 + paid + START) / 6) });
    listed(e);
  });

  it('lateEntryOpen: as long as a late entry or a re-entry is taken (a player who is out can still move down)', () => {
    const t0 = Date.now();
    const began = { scheduledAt: new Date(t0).toISOString() };
    const at = (w: World, ms: number): boolean => { jest.setSystemTime(t0 + ms); return w.ask().event.lateEntryOpen; };
    // A league night: an hour (7:00 PM), then the director's own times.
    const w = world({ event: 'online_league', qt: began });
    expect([at(w, 0), at(w, HOUR), at(w, HOUR + 1)]).toEqual([true, true, false]);
    expect(w.tm.setLateEntryOverride(w.tid, 'open', { until: t0 + 2 * HOUR })).toBe(true);
    expect([at(w, HOUR + 1), at(w, 2 * HOUR), at(w, 2 * HOUR + 1)]).toEqual([true, true, false]);
    // Sunday's weekly: three hours, or closed before that (the seat-winning places are reached, the director closes it).
    jest.setSystemTime(t0);
    const s = world({ qt: { ...began, seatPackage: SUNDAY_PACKAGE }, people: crowd(3) });
    expect([at(s, 0), at(s, 3 * HOUR), at(s, 3 * HOUR + 1), at(s, 2 * HOUR)]).toEqual([true, true, false, true]);
    expect(s.tm.setLateEntryOverride(s.tid, 'closed')).toBe(true);
    expect(at(s, 2 * HOUR)).toBe(false);
    expect(s.tm.setLateEntryOverride(s.tid, 'open')).toBe(true);
    expect([at(s, 2 * HOUR), at(s, 3 * HOUR + 1)]).toEqual([true, false]);
    // Over: nobody comes in any more, whatever the clock says.
    expect(at(s, 2 * HOUR)).toBe(true);
    s.tm.eliminatePlayer(s.tid, s.L[2]); s.tm.eliminatePlayer(s.tid, s.L[1]);
    expect([s.t.status, at(s, 2 * HOUR)]).toEqual(['finished', false]);
    expect([...w.stubbed, ...s.stubbed]).toEqual([]);
  });

  it('chips that came from somewhere else (a bounty paid in chips) do not change the clock\'s average: as before', () => {
    const w = world({ event: null });
    w.start[0].seats[0].chipCount += 5_000;
    expect(clockOf(w).avgStack).toBe(START);
  });

  it('never behind the rows of its own answer (the tables\' clock may be: it is kept for half a second)', () => {
    const w = world({ people: crowd(5) });
    expect(clockOf(w).playersLeft).toBe(5);
    w.tm.eliminatePlayer(w.tid, w.L[4]);
    const a = w.ask();
    expect(a.event.playersLeft).toBe(4);
    expect(a.players.filter((p: any) => p.finishPosition === null)).toHaveLength(4);
  });

  it('absent for any other tournament, for one that is not being played, and once a qualifier\'s live record is gone', () => {
    expect('event' in world({ event: null }).ask()).toBe(false);
    const w = world({ people: crowd(2) });
    w.tm.eliminatePlayer(w.tid, w.L[1]);
    expect(w.ask().event).toMatchObject({ playersLeft: 1, tables: 0 });   // just finished
    w.t.status = 'cancelled';
    expect('event' in w.ask()).toBe(false);
    w.t.status = 'finished';
    jest.setSystemTime(Date.now() + HOUR + 1_000);
    w.tm.pruneEndedTournaments();
    expect('event' in w.ask()).toBe(false);
  });
});

// ══════════════════════════════════════════ the handler: as before, and it never throws ══
describe('the socket handler', () => {
  it('without an id: the tournament the asker plays in, else the first one running, else null - as before', () => {
    const w = world();
    const second = w.tm.createTournament({ name: 'Second Cup', buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: LEVELS, startingChips: START } as any);
    const [p, q] = [person(6), person(7)];
    for (const x of [p, q]) { w.signIn(x); w.tm.registerPlayer(second, x.login, x.name, `S-${x.login}`, x.userId); }
    w.tm.startTournament(second);
    for (const none of [undefined, null, 5, 'x', {}, { tournamentId: 7 }, { tournamentId: '' }]) {
      expect(w.raw(p.login, none)).toMatchObject({ tournamentId: second, name: 'Second Cup', players: [{ isYou: true }, {}] });
      expect(w.raw(w.L[0], none).tournamentId).toBe(w.tid);
      expect(w.raw(null, none).tournamentId).toBe(w.tid);
    }
    expect(w.raw(p.login, { tournamentId: 'no-such-tournament' })).toBeNull();
    expect(w.raw(p.login, { tournamentId: w.tid }).tournamentId).toBe(w.tid);          // an id is an id
    for (const id of [w.tid, second]) w.tm.getTournament(id)!.status = 'cancelled';
    expect(w.raw(p.login, undefined)).toBeNull();
  });

  it('a row that cannot be read is left out, everybody else is answered (CONTROL: 48aaf42 threw - the crash flush, which voids the event being played)', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = world();
    Object.defineProperty(w.t.players[1], 'playerName', { get() { throw new TypeError('staged'); } });
    expect(() => w.asBefore()).toThrow('staged');
    const a = w.raw(w.L[2]);
    expect(col(a, 'playerName')).toEqual(['Casey R.', 'Jordan P.', 'Riley K.']);
    expect(col(a, 'isYou')).toEqual([undefined, true, undefined]);                     // each row is still its own entrant's
    expect(col(a, 'stack')).toEqual([START, START, START]);
    expect(a.event).toMatchObject({ entries: 4, playersLeft: 4 });
    // Counted every time, logged once a minute (everybody at the tables asks).
    w.raw(null); w.raw(null);
    expect(w.tm.finishedStandingsHealth().standingsFailures).toBe(3);
    const lines = () => warn.mock.calls.filter((c) => String(c[0]).includes('standings_part_failed'));
    expect(lines()).toHaveLength(1);
    expect(String(lines()[0][0])).toContain('"part":"row"');
    jest.setSystemTime(Date.now() + 60_001);
    w.raw(null);
    expect(lines()).toHaveLength(2);
  });

  it('a part that fails is left out: a table, the event, the own row, the stacks', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = world({ people: crowd(4), tables: 2 });
    w.start[1].seats[0].chipCount = 9_000; w.start[1].seats[1].chipCount = 11_000;
    w.ask();
    w.start[1].isHandInProgress = () => { throw new TypeError('staged'); };
    let a = w.raw(w.L[0]);
    expect(col(a, 'stack')).toEqual([START, 9_000, START, 11_000]);                    // the broken table's players: last seen
    expect(col(a, 'table')).toEqual([1, undefined, 1, undefined]);

    const e = world();
    e.tm.liveStandingsEventOf = () => { throw new TypeError('staged'); };
    a = e.raw(e.L[1]);
    expect(['event' in a, col(a, 'stack'), col(a, 'isYou')]).toEqual([false, [START, START, START, START], [undefined, true, undefined, undefined]]);

    const o = world();
    o.tm.entryOfAccount = () => { throw new TypeError('staged'); };
    a = o.raw(o.L[1]);
    expect([col(a, 'isYou').filter(Boolean), sum(a), a.event.entries]).toEqual([[], 4 * START, 4]);

    const s = world();
    s.t.tableIds = null as any;
    a = s.raw(s.L[1]);
    expect([col(a, 'chipCount'), col(a, 'stack').filter((x) => x !== undefined), a.players[1].isYou]).toEqual([[START, START, START, START], [], true]);
    for (const x of [w, e, o, s]) expect(x.tm.finishedStandingsHealth().standingsFailures).toBe(1);
  });

  it('when nothing can be answered it says null (the app keeps the list it has) and throws nothing', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = world();
    jest.spyOn(w.authSessions, 'get').mockImplementation(() => { throw new TypeError('staged'); });
    expect(w.raw(w.L[0])).toBeNull();
    const v = world();
    v.tm.getTournamentStandings = () => { throw new TypeError('staged'); };
    expect(v.raw(v.L[0])).toBeNull();
    const l = world();
    l.tm.getTournamentList = () => { throw new TypeError('staged'); };
    expect(l.raw(l.L[0], undefined)).toBeNull();
    for (const x of [w, v, l]) expect(x.tm.finishedStandingsHealth().standingsFailures).toBe(1);
  });

  it('the average is that of the chips in play while hands with folded chips run; without a hand, that of the list', () => {
    const w = world({ event: 'online_league', people: crowd(6), tables: 2 });
    const [A] = w.start;
    expect(w.tm.eliminatePlayer(w.tid, w.L[5])).toBeTruthy();               // he leaves with his 10,000 (his seat still holds them)
    w.start[1].seats.find((s) => s.playerId === w.L[5])!.eliminated = true;
    expect(A.startNewHand()).toBe(true);
    expect(A.playerRaise(A.activeSeatIndex, 2_000)).toBe(true);
    expect(A.playerFold(A.activeSeatIndex)).toBe(true);
    const a = w.ask();
    expect([sum(a), a.event.avgStack]).toEqual([5 * START - A.seats.reduce((n, s) => n + (s.folded ? s.totalInvestedThisHand : 0), 0), START]);
    expect(sum(a)).toBeLessThan(5 * START);
  });

  it('cheap: 80 players at 9 tables in the middle of their hands - each table is read once for the stacks, an answer is a matter of a millisecond', () => {
    const w = world({ people: crowd(80), tables: 9, qt: { seatPackage: SUNDAY_PACKAGE } });
    for (const T of w.start) { expect(T.startNewHand()).toBe(true); expect(T.playerRaise(T.activeSeatIndex, 500)).toBe(true); }
    const a = w.ask(w.L[79]);
    expect([sum(a), a.event.tables, a.players.length, a.players[79].isYou]).toEqual([80 * START, 9, 80, true]);
    const reads = jest.spyOn(w.tables, 'getTable');
    w.raw(w.L[79]);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(80 + 2 * 9);   // one per player for chipCount (as before) + one per table, and one more for the clock's average
    reads.mockRestore();
    const took: number[] = [];
    for (let i = 0; i < 60; i++) { const t0 = realNow(); w.raw(w.L[i]); took.push(realNow() - t0); }
    took.sort((x, y) => x - y);
    expect(took[30]).toBeLessThan(25);   // measured about 1 ms; the bound only catches another order of size
  });
});

// ══════════════════════════════════════════════════════════════ the small rules alone ══
describe('src/game/liveStandings.ts', () => {
  it('seatStackOf / foldedChipsOf / wholeChips / isStillIn', () => {
    expect(seatStackOf({ chipCount: 400, totalInvestedThisHand: 600 }, true)).toBe(1_000);
    expect(seatStackOf({ chipCount: 400, totalInvestedThisHand: 600 }, false)).toBe(400);   // no hand in progress: never counted
    expect(seatStackOf({ chipCount: 1_600, totalInvestedThisHand: 600 }, true, 1_600)).toBe(1_600);
    expect(seatStackOf({ chipCount: 400, totalInvestedThisHand: 600 }, true, null)).toBe(1_000);
    // Folded: what he put in is no longer his, and in nobody's stack until the pot is won - never counted twice, never without a hand.
    const gone = { chipCount: 400, totalInvestedThisHand: 600, folded: true };
    expect([seatStackOf(gone, true), foldedChipsOf(gone, true)]).toEqual([400, 600]);
    expect([seatStackOf(gone, false), foldedChipsOf(gone, false)]).toEqual([400, 0]);
    expect([seatStackOf(gone, true, 400), foldedChipsOf(gone, true, 400)]).toEqual([400, 0]);   // stuck in Showdown: the holdings are the truth
    expect(foldedChipsOf({ chipCount: 400, totalInvestedThisHand: 600 }, true)).toBe(0);
    expect(foldedChipsOf({ chipCount: 400, folded: true }, true)).toBe(0);
    expect([undefined, null, NaN, Infinity, -5, '7', 0, 2.6].map(wholeChips)).toEqual([0, 0, 0, 0, 0, 0, 0, 3]);
    expect([{}, { eliminated: true }, { finishPosition: 4 }, { finishPosition: 0 }].map((p) => isStillIn({ playerId: 'a', ...p }))).toEqual([true, false, false, true]);
    expect([true, false].map((eliminated) => isStillIn({ playerId: 'a', eliminated, disqualified: true } as any))).toEqual([false, true]);   // removed by staff; bought back in
  });

  it('eventSeatsOf: two live seats of one player (never in play) - the one his table map names; what is no seat or no table is skipped', () => {
    const table = (name: string, seats: any[]) => ({ config: { tableName: name }, seats, isHandInProgress: () => false });
    const all: Record<string, any> = {
      A: table('Qualifier Table 4', [{ state: 'occupied', playerId: 'p', chipCount: 1 }, null, { state: 'empty', playerId: 'q', chipCount: 9 }, { state: 'occupied', chipCount: 9 }]),
      B: table('Qualifier Table 5', [{ state: 'occupied', playerId: 'p', chipCount: 2 }]),
      C: { config: {}, seats: null },
    };
    const read = (mapped?: string) => eventSeatsOf({ tableIds: ['A', 'B', 'C', 'D'], tableOf: (id) => all[id], mappedTableOf: () => mapped });
    expect([...read('B').live]).toEqual([['p', { tableId: 'B', tableNo: 5, seat: 'B#0', stack: 2, folded: 0 }]]);
    expect([...read('A').live]).toEqual([['p', { tableId: 'A', tableNo: 4, seat: 'A#0', stack: 1, folded: 0 }]]);
    expect(read().live.get('p')!.stack).toBe(1);
  });

  it('addStacksAndTables: a table without a number has none; the players who are out keep nothing', () => {
    const rows: any[] = [{}, {}];
    const last = new Map([['b', { stack: 5, seat: 'A#1' }]]);
    const n = addStacksAndTables(rows, [{ playerId: 'a' }, { playerId: 'b', eliminated: true }], {
      live: new Map([['a', { tableId: 'A', tableNo: null, seat: 'A#0', stack: 77, folded: 5 }]]), out: new Map(),
    }, last);
    expect([n, rows]).toEqual([1, [{ stack: 77 }, {}]]);
    expect([...last]).toEqual([['a', { stack: 77, seat: 'A#0' }]]);
  });

  it('chipsStillIn: the stacks and what is folded into the hands being played; null while somebody was never seen at a seat', () => {
    const at = (stack: number, folded: number) => ({ tableId: 'A', tableNo: 1, seat: `A#${stack}`, stack, folded });
    const seats = { live: new Map([['a', at(70, 5)], ['b', at(20, 0)], ['c', at(9, 9)]]), out: new Map() };
    const people = [{ playerId: 'a' }, { playerId: 'b' }, { playerId: 'c', eliminated: true }];
    expect(chipsStillIn(people, seats, new Map())).toBe(95);
    expect(chipsStillIn([...people, { playerId: 'd', chips: 50 }], seats, new Map())).toBeNull();
    expect(chipsStillIn([...people, { playerId: 'd' }], seats, new Map([['d', { stack: 50, seat: null }]]))).toBe(145);
  });

  it('keptRowIndexOf: the local id, else the master id; no id never matches a missing one', () => {
    const rec = { players: [{}, {}, {}] as any, accounts: [{ userId: 7 }, { masterUserId: 'm-8' }, {}] };
    expect([{ userId: 7 }, { userId: 7, masterUserId: 'm-0' }, { masterUserId: 'm-8' }, { userId: 9, masterUserId: 'm-8' }].map((v) => keptRowIndexOf(rec, v))).toEqual([0, 0, 1, 1]);
    expect([null, undefined, {}, { userId: 8 }, { masterUserId: null }, { userId: undefined, masterUserId: 'm-7' }].map((v) => keptRowIndexOf(rec, v))).toEqual([-1, -1, -1, -1, -1, -1]);
  });

  it('standingsEventBlock: no clock, no block; a number it cannot read is null (never NaN)', () => {
    expect(standingsEventBlock({ qt: { qualifierType: 'weekly' }, clock: null, startingStack: 1, tables: 1 })).toBeNull();
    expect(standingsEventBlock({ qt: { qualifierType: 'weekly' }, clock: { avgStack: null, level: NaN, bb: 'x', paidPlaces: -1 }, startingStack: 1, tables: 0 }))
      .toEqual({
        kind: 'qualifier', type: 'weekly', leagueId: null, leaguePoints: null, leaguePrize: null, leagueAwardsMinField: null, seatPackage: null,
        seatsForTop: 0, entries: 0, playersLeft: 0, avgStack: null, startingStack: 1, level: null, bb: null, tables: 0, lateEntryOpen: false,
      });
  });
});
