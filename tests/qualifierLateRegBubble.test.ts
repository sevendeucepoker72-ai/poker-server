/**
 * Online qualifier LATE ENTRY and RE-ENTRY: the EARLY close (or 2:00 PM MT,
 * whichever comes first).
 *
 * 2026-12-06 (owner, verbatim: "Late entry shouldn't close until atleast 1pm and
 * after that when it reach 10 players"). That Sunday's weekly (12 entrants, the
 * top-10 seat package) closed late entry at its FIRST knockout, 11:10 AM (12 ->
 * 11), because the close was seatsForTop + 1 at any time inside the window
 * (2026-10-24 "Fix both"). The rule now, on the REAL TournamentManager (no
 * index.ts slicing):
 *  - closeAtAlive = seatsForTop (Sunday: 10), notBefore = scheduledAt + 2 h
 *    (1:00 PM MT), openUntil = the 2:00 PM late close (index.ts answers it per
 *    event: TournamentManager.lateEntryBubbleOf -> {closeAtAlive, notBefore, openUntil});
 *  - it closes when notBefore <= now <= openUntil AND the field PLAYED above
 *    closeAtAlive AND the alive count is closeAtAlive or below — at the
 *    elimination that gets it there (trigger 'elimination'), or, for a field
 *    already that small when 1:00 PM comes, at the 1:00 PM tick / any read /
 *    the next entry attempt (closeLateEntryIfDue, trigger 'not_before', no playerId);
 *  - before 1:00 PM nothing ever closes early; a field that never played above
 *    closeAtAlive stays open until 2:00 PM; removeLateEntrant is not an elimination;
 *  - once closed it never reopens: addLateEntrant / reinstateForReentry refuse
 *    at their top (no push, no place shift — places stay 1..N);
 *  - lateEntryCloseArmed (index.ts hand-for-hand's "settled") from 1:00 PM.
 *
 * Every test runs on a fake clock set to that Sunday (11:00 AM MST = 18:00Z).
 */
import { TournamentManager } from '../src/game/TournamentManager';
import {
  QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT, qualifierLateRegClosedText, qualifierLateRegCloseRule,
  QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS, QUALIFIER_LATE_REG_MS, ONLINE_LEAGUE_TYPE, seatsForTopWith, qualifierWindows,
} from '../src/game/qualifierSchedule';

const HOUR = 3600_000;
const MIN = 60_000;
/** Sunday 2026-12-06, 11:00 AM MST (UTC-7): the weekly's start. */
const START = Date.parse('2026-12-06T18:00:00.000Z');
const ONE_PM = START + 2 * HOUR;
const TWO_PM = START + 3 * HOUR;
const SUNDAY_PACKAGE = { 1: 3, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 };
/** Move the fake clock to h:mm:ss MT that Sunday; returns the new now. */
const at = (h: number, m = 0, s = 0): number => { jest.setSystemTime(START + (h - 11) * HOUR + m * MIN + s * 1000); return Date.now(); };

/** A running qualifier-shaped tournament of `n` entrants p0..p{n-1} (50,000 stacks), events recorded in order. */
function field(n: number, resolver?: ((tid: string) => any) | null) {
  const tm = new TournamentManager();
  if (resolver !== undefined) tm.lateEntryBubbleOf = resolver;
  const tid = tm.createTournament({
    name: 'Qualifier Tournament', buyIn: 0, prizePool: 0, maxPlayers: 200, startInterval: 0,
    blindLevels: [{ sb: 25, bb: 50, ante: 0, duration: 720 }], startingChips: 50_000,
  } as any);
  for (let i = 0; i < n; i++) tm.registerPlayer(tid, `p${i}`, `P${i}`, `s${i}`, undefined, `m-${i}`);
  expect(tm.startTournament(tid)).toBeTruthy();
  const events: Array<[string, any]> = [];
  tm.onEvent(tid, (ev, d) => { events.push([ev, d]); });
  const t = tm.getTournament(tid)!;
  const place = (id: string) => t.players.find((p) => p.playerId === id)!.finishPosition;
  const names = () => events.map(([ev]) => ev).filter((ev) => ev === 'lateEntryClosedAtBubble' || ev === 'playerEliminated');
  const closes = () => events.filter(([ev]) => ev === 'lateEntryClosedAtBubble').map(([, d]) => d);
  const late = (id: string) => tm.addLateEntrant(tid, id, id.toUpperCase(), `s-${id}`, 50_000, { masterUserId: `m-${id}` });
  const playOut = (winner: string) => { for (const p of [...t.players]) if (!p.eliminated && p.playerId !== winner) tm.eliminatePlayer(tid, p.playerId); };
  const isPermutation = () => {
    const places = t.players.map((p) => p.finishPosition).sort((a, b) => a - b);
    return places.every((v, i) => v === i + 1);
  };
  return { tm, tid, t, events, place, names, closes, late, playOut, isPermutation };
}
/** Sunday's rule, exactly what qualifierLateRegCloseRule answers for it (LB11 proves it): 10 left, not before 1:00 PM, until 2:00 PM. */
const sunday = () => (_tid: string) => ({ closeAtAlive: 10, notBefore: ONE_PM, openUntil: TWO_PM });

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  at(11, 0);
});
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

describe('LB1 — before 1:00 PM late entry NEVER closes early, even at 10 or fewer left', () => {
  it('the 2026-12-06 weekly (12 entrants): the first knockout at 11:10 AM (12 -> 11) closes nothing (251b827: closed there); busts to 9 by 12:30 close nothing; a late entry and a re-entry at 12:59:59 are taken', () => {
    const w = field(12, sunday());
    at(11, 10);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11 alive
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    at(12, 30);
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // 10
    w.tm.eliminatePlayer(w.tid, 'p9');                                      // 9
    expect(w.tm.getAliveCount(w.tid)).toBe(9);
    at(12, 59, 59);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(false);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.late('late-1')).toBeTruthy();                                  // 10
    expect(w.tm.reinstateForReentry(w.tid, 'p9', 50_000)).toBe(true);       // 11
    expect(w.tm.getAliveCount(w.tid)).toBe(11);
    expect([w.place('p11'), w.place('p10')]).toEqual([13, 12]);             // the late entry moved each busted place down one
    expect(w.closes()).toEqual([]);
    expect(w.tm.lateEntryBubbleStats).toEqual({ closed: 0, resolverErrors: 0, lockRefusals: 0 });
  });
});

describe('LB2 — from 1:00 PM the bust from 11 to 10 closes late entry and re-entry, durably; 11 left stays open', () => {
  it('13 entrants: 11 left at 1:00 PM → still open (armed); 11 -> 10 at 1:20 PM → closed {alive:10, closeAtAlive:10, playerId, trigger:elimination}, emitted BEFORE playerEliminated; refusals touch no place; never a second close', () => {
    const w = field(13, sunday());
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');                                     // 12
    at(13, 0, 0);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(true);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11: open
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.closes()).toEqual([]);
    w.events.length = 0;
    const now = at(13, 20);
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // 10: closed
    expect(w.tm.getAliveCount(w.tid)).toBe(10);
    const rec = w.tm.lateEntryClosedAtBubble(w.tid);
    expect(rec).toEqual({ at: now, alive: 10, closeAtAlive: 10, playerId: 'p10', trigger: 'elimination' });
    expect(w.names()).toEqual(['lateEntryClosedAtBubble', 'playerEliminated']);   // the audit is written before the bust's own handling
    expect(w.closes()).toEqual([{ tournamentId: w.tid, alive: 10, closeAtAlive: 10, playerId: 'p10', at: now, trigger: 'elimination' }]);

    // A late entry is refused: nobody added, no busted place moved.
    const players = w.t.players.length;
    expect(w.late('late-1')).toBeNull();
    expect(w.t.players.length).toBe(players);
    expect([w.place('p12'), w.place('p11'), w.place('p10')]).toEqual([13, 12, 11]);
    expect(w.t.entries).toBe(13);
    // The buster's own re-entry is refused: he stays out, in 11th (the first place without a seat).
    expect(w.tm.reinstateForReentry(w.tid, 'p10', 50_000)).toBe(false);
    expect(w.t.players.find((p) => p.playerId === 'p10')).toMatchObject({ eliminated: true, finishPosition: 11 });
    expect(w.tm.getAliveCount(w.tid)).toBe(10);
    // A further bust: no second close, the first record kept.
    w.tm.eliminatePlayer(w.tid, 'p9');
    expect(w.closes()).toHaveLength(1);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toEqual(rec);
    expect(w.tm.lateEntryBubbleStats).toEqual({ closed: 1, resolverErrors: 0, lockRefusals: 2 });
  });

  it('11 left after 1:00 PM: a late entry is TAKEN (12); his bust (12 -> 11) closes nothing; the next (11 -> 10) closes', () => {
    const w = field(13, sunday());
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    at(13, 5);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11
    expect(w.late('late-1')).toBeTruthy();                                  // 12
    w.tm.eliminatePlayer(w.tid, 'late-1');                                  // 11
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // 10
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toMatchObject({ alive: 10, playerId: 'p10', trigger: 'elimination' });
    expect(w.late('late-2')).toBeNull();
  });

  it('two players out in one batch at 1:30 PM (11 -> 9): the first elimination passes through 10 and closes; exactly one close', () => {
    const w = field(13, sunday());
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    w.tm.eliminatePlayer(w.tid, 'p11');
    at(13, 30);
    w.tm.disqualifyPlayers(w.tid, ['p0', 'p1']);
    expect(w.tm.getAliveCount(w.tid)).toBe(9);
    expect(w.closes()).toEqual([expect.objectContaining({ alive: 10, closeAtAlive: 10, playerId: 'p0', trigger: 'elimination' })]);
  });

  it('CONTROL — with no resolver (every tournament that is not a qualifier) nothing ever closes, at any hour: the late entry at 10 alive after 1:00 PM is added and shifts the busted places', () => {
    const w = field(13, null);
    at(13, 30);
    for (const id of ['p12', 'p11', 'p10']) w.tm.eliminatePlayer(w.tid, id);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(false);
    expect(w.late('late-1')).toBeTruthy();
    expect([w.place('p12'), w.place('p11'), w.place('p10')]).toEqual([14, 13, 12]);
    expect(w.tm.reinstateForReentry(w.tid, 'p10', 50_000)).toBe(true);
    expect(w.tm.lateEntryBubbleStats).toEqual({ closed: 0, resolverErrors: 0, lockRefusals: 0 });
  });
});

describe('LB3 — a field ALREADY at 10 or fewer when 1:00 PM comes is closed with no elimination (trigger not_before)', () => {
  it('13 entrants, 10 left at noon: open at 12:59:59; the 1:00 PM tick (closeLateEntryIfDue) closes {alive:10, playerId:null, trigger:not_before} and emits once; idempotent; every later entry refused', () => {
    const w = field(13, sunday());
    at(11, 10);
    for (const id of ['p12', 'p11', 'p10']) w.tm.eliminatePlayer(w.tid, id);   // 10 alive before 1:00 PM
    expect(w.closes()).toEqual([]);
    at(12, 59, 59);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    at(13, 0, 0);
    w.events.length = 0;
    const rec = w.tm.closeLateEntryIfDue(w.tid);
    expect(rec).toEqual({ at: ONE_PM, alive: 10, closeAtAlive: 10, playerId: null, trigger: 'not_before' });
    expect(w.events).toEqual([['lateEntryClosedAtBubble', { tournamentId: w.tid, alive: 10, closeAtAlive: 10, playerId: null, at: ONE_PM, trigger: 'not_before' }]]);
    at(13, 0, 30);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBe(rec);                      // the next tick: the same record, no second event
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBe(rec);
    expect(w.closes()).toHaveLength(1);
    expect(w.late('late-1')).toBeNull();
    expect(w.tm.reinstateForReentry(w.tid, 'p10', 50_000)).toBe(false);
    expect([w.place('p12'), w.place('p11'), w.place('p10')]).toEqual([13, 12, 11]);
    expect(w.tm.lateEntryBubbleStats).toEqual({ closed: 1, resolverErrors: 0, lockRefusals: 2 });
  });

  it('7 left at 1:00 PM (fewer than 10): closed at the tick with alive 7', () => {
    const w = field(13, sunday());
    at(12, 0);
    for (let i = 12; i >= 7; i--) w.tm.eliminatePlayer(w.tid, `p${i}`);
    at(13, 0, 1);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toMatchObject({ alive: 7, closeAtAlive: 10, playerId: null, trigger: 'not_before' });
  });

  it('the ENTRY GATE at 1:00:05 with 10 left, before any tick ran: the read itself applies the close (so index.ts refuses before any credit is consumed); at 12:59 the same read let a late entry in', () => {
    const w = field(13, sunday());
    at(11, 10);
    for (const id of ['p12', 'p11', 'p10']) w.tm.eliminatePlayer(w.tid, id);   // 10
    at(12, 59);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();                 // the gate at 12:59: open
    expect(w.late('late-1')).toBeTruthy();                                  // 11
    at(12, 59, 30);
    w.tm.eliminatePlayer(w.tid, 'late-1');                                  // 10, still before 1:00 PM: nothing
    expect(w.closes()).toEqual([]);
    const now = at(13, 0, 5);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toEqual({ at: now, alive: 10, closeAtAlive: 10, playerId: null, trigger: 'not_before' });
    expect(now).toBe(ONE_PM + 5_000);
    expect(w.closes()).toHaveLength(1);
    expect(w.late('late-2')).toBeNull();
    expect(w.tm.lateEntryBubbleStats).toMatchObject({ closed: 1, lockRefusals: 1 });
  });

  it('the second lock: addLateEntrant / reinstateForReentry called at 1:00:05 with NO read before apply the due close at their top and refuse (no push, no place shift)', () => {
    for (const call of ['late', 'reentry'] as const) {
      const w = field(13, sunday());
      at(11, 10);
      for (const id of ['p12', 'p11', 'p10']) w.tm.eliminatePlayer(w.tid, id);
      at(13, 0, 5);
      const before = w.t.players.map((p) => [p.playerId, p.finishPosition]);
      if (call === 'late') expect(w.late('late-1')).toBeNull();
      else expect(w.tm.reinstateForReentry(w.tid, 'p10', 50_000)).toBe(false);
      expect({ call, places: w.t.players.map((p) => [p.playerId, p.finishPosition]) }).toEqual({ call, places: before });
      expect({ call, closes: w.closes() }).toEqual({ call, closes: [expect.objectContaining({ alive: 10, trigger: 'not_before', playerId: null })] });
      expect({ call, stats: w.tm.lateEntryBubbleStats }).toEqual({ call, stats: { closed: 1, resolverErrors: 0, lockRefusals: 1 } });
    }
  });
});

describe('LB4 — a field that never played above 10 stays open until 2:00 PM; the 2:00 PM clock close is unchanged; places stay 1..N', () => {
  it('8 entrants busted to 5 before 1:00 PM: at 1:30 PM and at 2:00 PM nothing closes and a late entry is taken', () => {
    const w = field(8, sunday());
    at(11, 30);
    for (const id of ['p7', 'p6', 'p5']) w.tm.eliminatePlayer(w.tid, id);   // 5
    at(13, 30);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(true);                    // armed, but the field never played above 10
    expect(w.late('late-1')).toBeTruthy();
    at(14, 0, 0);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.closes()).toEqual([]);
  });

  it('after 2:00 PM (the clock already closed it in index.ts): a bust to 10 and the tick close nothing HERE', () => {
    const w = field(13, sunday());
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    at(13, 30);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11, open
    at(14, 0, 1);
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // 10, after openUntil
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.closes()).toEqual([]);
  });

  it('late entries and a re-entry before 1:00 PM, a close at the 1:00 PM tick, played out: the places are a permutation of 1..N', () => {
    const w = field(8, sunday());
    at(11, 30);
    for (const id of ['p7', 'p6', 'p5']) w.tm.eliminatePlayer(w.tid, id);   // 5
    for (let i = 0; i < 7; i++) expect(w.late(`late-${i}`)).toBeTruthy();   // 12
    expect([w.place('p7'), w.place('p6'), w.place('p5')]).toEqual([15, 14, 13]);
    expect(w.tm.reinstateForReentry(w.tid, 'p7', 50_000)).toBe(true);       // 13
    at(12, 30);
    for (const id of ['late-0', 'late-1', 'late-2']) w.tm.eliminatePlayer(w.tid, id);   // 10, before 1:00 PM: open
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    at(13, 0, 0);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toMatchObject({ alive: 10, trigger: 'not_before' });
    expect(w.late('late-9')).toBeNull();
    w.playOut('p0');
    expect(w.t.status).toBe('finished');
    expect(w.t.players).toHaveLength(15);
    expect(w.isPermutation()).toBe(true);
  });
});

describe('LB5 — once closed it never reopens', () => {
  it('closed at 1:20 PM: a resolver that later has no answer, a rule moved lower, and the clock past 2:00 PM never reopen it', () => {
    let answer: any = { closeAtAlive: 10, notBefore: ONE_PM, openUntil: TWO_PM };
    const w = field(13, () => answer);
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    w.tm.eliminatePlayer(w.tid, 'p11');
    at(13, 20);
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // closed
    const rec = w.tm.lateEntryClosedAtBubble(w.tid);
    expect(rec).toMatchObject({ alive: 10, trigger: 'elimination' });
    answer = null;
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBe(rec);
    expect(w.late('late-1')).toBeNull();
    answer = { closeAtAlive: 3, notBefore: ONE_PM, openUntil: TWO_PM };
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBe(rec);
    expect(w.tm.reinstateForReentry(w.tid, 'p10', 50_000)).toBe(false);
    at(14, 30);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBe(rec);
    expect(w.closes()).toHaveLength(1);
  });
});

describe('LB6 — a broken resolver closes nothing and never breaks the elimination', () => {
  it('a THROWING resolver: nothing closes; every failed ask is counted (the elimination, then each read); the elimination still sets the place and emits playerEliminated', () => {
    const w = field(13, () => { throw new Error('registry read failed'); });
    at(13, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    expect(w.place('p12')).toBe(13);
    expect(w.names()).toEqual(['playerEliminated']);
    expect(w.tm.lateEntryBubbleStats.resolverErrors).toBe(1);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(false);
    expect(w.tm.lateEntryBubbleStats.resolverErrors).toBe(3);
    expect(w.late('late-1')).toBeTruthy();                                  // open: nothing closed
  });

  it('garbage answers (null, a NaN time, no notBefore — the 2026-10-24 shape —, notBefore not before openUntil, a count below 2, a fraction) close nothing and never arm', () => {
    const answers = [
      null,
      { closeAtAlive: 10, notBefore: ONE_PM, openUntil: NaN },
      { closeAtAlive: 10, notBefore: NaN, openUntil: TWO_PM },
      { closeAtAlive: 10, openUntil: TWO_PM },
      { closeAtAlive: 10, notBefore: TWO_PM, openUntil: TWO_PM },
      { closeAtAlive: 1, notBefore: ONE_PM, openUntil: TWO_PM },
      { closeAtAlive: 10.5, notBefore: ONE_PM, openUntil: TWO_PM },
    ];
    for (const ans of answers) {
      at(11, 30);
      const w = field(13, () => ans);
      at(13, 30);
      for (const id of ['p12', 'p11', 'p10', 'p9']) w.tm.eliminatePlayer(w.tid, id);
      expect({ ans, closed: w.tm.lateEntryClosedAtBubble(w.tid), tick: w.tm.closeLateEntryIfDue(w.tid), armed: w.tm.lateEntryCloseArmed(w.tid) })
        .toEqual({ ans, closed: null, tick: null, armed: false });
    }
  });

  it('a listener that throws on the close cannot undo it (either trigger): the lock holds and the caller completes', () => {
    const errs = jest.spyOn(console, 'error').mockImplementation(() => {});
    // At an elimination.
    const w = field(13, sunday());
    w.tm.onEvent(w.tid, (ev) => { if (ev === 'lateEntryClosedAtBubble') throw new Error('listener boom'); });
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');
    w.tm.eliminatePlayer(w.tid, 'p11');
    at(13, 10);
    expect(() => w.tm.eliminatePlayer(w.tid, 'p10')).not.toThrow();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toMatchObject({ alive: 10 });
    expect(w.names()).toEqual(['playerEliminated', 'playerEliminated', 'lateEntryClosedAtBubble', 'playerEliminated']);
    expect(w.late('late-1')).toBeNull();
    // At the 1:00 PM tick.
    at(11, 30);
    const v = field(13, sunday());
    v.tm.onEvent(v.tid, (ev) => { if (ev === 'lateEntryClosedAtBubble') throw new Error('listener boom'); });
    for (const id of ['p12', 'p11', 'p10']) v.tm.eliminatePlayer(v.tid, id);
    at(13, 0, 10);
    expect(() => v.tm.closeLateEntryIfDue(v.tid)).not.toThrow();
    expect(v.tm.lateEntryClosedAtBubble(v.tid)).toMatchObject({ alive: 10, trigger: 'not_before' });
    expect(v.late('late-1')).toBeNull();
    expect(errs.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('"event":"late_entry_closed_listener_failed"'),
      expect.stringContaining('"event":"late_entry_closed_listener_failed"'),
    ]);
    errs.mockRestore();
  });
});

describe('LB7 — what never counts as the field playing above 10', () => {
  it('a 30-player start whose 20 no-shows are released before the deal (10 left) never played above 10: open after 1:00 PM, until 2:00 PM', () => {
    const w = field(30, sunday());
    for (let i = 10; i < 30; i++) w.tm.removeLateEntrant(w.tid, `p${i}`);
    expect(w.tm.getAliveCount(w.tid)).toBe(10);
    at(13, 10);
    w.tm.eliminatePlayer(w.tid, 'p9');                                      // 9
    expect(w.tm.closeLateEntryIfDue(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.late('late-1')).toBeTruthy();
  });

  it('an elimination during the prestart hold does not count either: 30 seated, one disqualified while held, 19 no-shows released, 10 left; after 1:00 PM nothing closes', () => {
    const w = field(30, sunday());
    expect(w.tm.pauseTournament(w.tid, true, 'prestart')).toBe(true);
    w.tm.eliminatePlayer(w.tid, 'p29');
    for (let i = 10; i < 29; i++) w.tm.removeLateEntrant(w.tid, `p${i}`);
    expect(w.tm.getAliveCount(w.tid)).toBe(10);
    expect(w.tm.pauseTournament(w.tid, false, 'prestart')).toBe(true);
    at(13, 10);
    w.tm.eliminatePlayer(w.tid, 'p9');
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.late('late-1')).toBeTruthy();
  });

  it('removeLateEntrant (an undone seat) is not an elimination: it raises no close in its own call; the field having played at 12, the next tick / read applies the rule (10 left after 1:00 PM → not_before)', () => {
    const w = field(12, sunday());
    at(13, 10);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11, played at 12
    expect(w.tm.removeLateEntrant(w.tid, 'p0')).toBe(true);                 // 10
    expect(w.closes()).toEqual([]);
    expect(w.tm.closeLateEntryIfDue(w.tid)).toMatchObject({ alive: 10, playerId: null, trigger: 'not_before' });
  });

  it('a Sit & Go / any tournament whose resolver has no answer (null) never closes; an unknown tournament reads null', () => {
    const w = field(13, () => null);
    at(13, 30);
    for (const id of ['p12', 'p11', 'p10', 'p9']) w.tm.eliminatePlayer(w.tid, id);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.tm.lateEntryClosedAtBubble('no-such-tournament')).toBeNull();
    expect(w.tm.closeLateEntryIfDue('no-such-tournament')).toBeNull();
    expect(w.tm.lateEntryCloseArmed('no-such-tournament')).toBe(false);
  });
});

describe('LB8 — the count is reached by any elimination / read at or below it once the field PLAYED above it (review fix-up of 2026-10-24, kept)', () => {
  it('the resolver has no answer at the 11 -> 10 bust (a registry read at that moment), then answers again: the next read closes (not_before); a later late entry is refused and the seat-winning busters keep their places', () => {
    let blind = false;
    const w = field(13, (_tid: string) => (blind ? null : { closeAtAlive: 10, notBefore: ONE_PM, openUntil: TWO_PM }));
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');                                     // 12
    at(13, 10);
    w.tm.eliminatePlayer(w.tid, 'p11');                                     // 11
    blind = true;
    w.tm.eliminatePlayer(w.tid, 'p10');                                     // 10: no answer, nothing closes
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    blind = false;
    const now = at(13, 11);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toEqual({ at: now, alive: 10, closeAtAlive: 10, playerId: null, trigger: 'not_before' });
    w.tm.eliminatePlayer(w.tid, 'p9');                                      // 9: p9 finished 10th (a seat)
    expect(w.place('p9')).toBe(10);
    expect(w.late('late-1')).toBeNull();
    expect(w.tm.reinstateForReentry(w.tid, 'p11', 50_000)).toBe(false);
    expect([w.place('p9'), w.place('p10'), w.place('p11'), w.place('p12')]).toEqual([10, 11, 12, 13]);
    expect(w.closes()).toHaveLength(1);
  });

  it('the seat package moves the count from 10 to 12 while 12 are left (a field of 20) after 1:00 PM: the next bust (12 -> 11) closes', () => {
    let count = 10;
    const w = field(20, (_tid: string) => ({ closeAtAlive: count, notBefore: ONE_PM, openUntil: TWO_PM }));
    at(11, 30);
    for (let i = 19; i >= 12; i--) w.tm.eliminatePlayer(w.tid, `p${i}`);    // 20 -> 12
    at(13, 10);
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    count = 12;                                                              // the owner widened the package to the top 12
    w.tm.eliminatePlayer(w.tid, 'p11');                                      // 11
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toMatchObject({ alive: 11, closeAtAlive: 12, playerId: 'p11', trigger: 'elimination' });
  });

  it('CONTROL — a count moved ABOVE the largest field that played (13 entrants, raised to 14) never closes: that field never played above it', () => {
    let count = 10;
    const w = field(13, (_tid: string) => ({ closeAtAlive: count, notBefore: ONE_PM, openUntil: TWO_PM }));
    at(11, 30);
    w.tm.eliminatePlayer(w.tid, 'p12');                                      // 12
    count = 14;
    at(13, 10);
    for (const id of ['p11', 'p10', 'p9']) w.tm.eliminatePlayer(w.tid, id);  // 9
    expect(w.tm.lateEntryClosedAtBubble(w.tid)).toBeNull();
    expect(w.late('late-1')).toBeTruthy();
  });
});

describe('LB9 — lateEntryCloseArmed (index.ts hand-for-hand reads it as "late registration settled")', () => {
  it('false before 1:00 PM; true from 1:00:00.000 (and after 2:00 PM); false for a tournament that is not running', () => {
    const w = field(13, sunday());
    at(12, 59, 59);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(false);
    jest.setSystemTime(ONE_PM - 1);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(false);
    jest.setSystemTime(ONE_PM);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(true);
    at(14, 30);
    expect(w.tm.lateEntryCloseArmed(w.tid)).toBe(true);
    const done = field(2, sunday());
    done.tm.eliminatePlayer(done.tid, 'p1');
    expect(done.t.status).toBe('finished');
    expect(done.tm.lateEntryCloseArmed(done.tid)).toBe(false);
  });
});

describe('LB10 — the player-facing sentences (plain ASCII, short)', () => {
  it('the refusal and the room notice', () => {
    // Review fix-up (2026-12-06) — PLACES, true by construction: the master's 10-seat cap and a
    // suspended finisher pass a place's seat down, so "every player left wins a seat" could be false.
    expect(QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT).toBe('Late entry and re-entry are closed: the field is down to the seat-winning places.');
    expect(QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT).not.toContain('wins a seat');
    expect(qualifierLateRegClosedText(10, 10)).toBe('Late entry and re-entry are now closed: 10 players are left and the top 10 win seats.');
    for (const s of [QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT, qualifierLateRegClosedText(10, 10)]) {
      expect(s.length).toBeLessThanOrEqual(200);
      expect(/^[\x20-\x7e]+$/.test(s)).toBe(true);
    }
  });
});

describe('LB11 — qualifierLateRegCloseRule (pure): which events have an early close', () => {
  it('the Sunday weekly (top-10 package, 11:00 AM): 10 left, not before 1:00 PM, until 2:00 PM — exactly the stub above', () => {
    expect(QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS).toBe(2 * HOUR);
    expect(QUALIFIER_LATE_REG_MS).toBe(3 * HOUR);
    expect(qualifierLateRegCloseRule(START, 'weekly', seatsForTopWith('weekly', SUNDAY_PACKAGE))).toEqual(sunday()('x'));
    expect(qualifierWindows(START, 'weekly').lateRegUntil).toBe(TWO_PM);
  });

  it('weekly default (top 3) closes at 3; monthly (top 6) at 6; the TOC (1 seat), no seat, a fraction, no time → null', () => {
    expect(qualifierLateRegCloseRule(START, 'weekly', seatsForTopWith('weekly', null))).toEqual({ closeAtAlive: 3, notBefore: ONE_PM, openUntil: TWO_PM });
    expect(qualifierLateRegCloseRule(START, 'monthly', seatsForTopWith('monthly', null))).toEqual({ closeAtAlive: 6, notBefore: ONE_PM, openUntil: TWO_PM });
    expect(qualifierLateRegCloseRule(START, 'toc', seatsForTopWith('toc', null))).toBeNull();
    expect(qualifierLateRegCloseRule(START, 'weekly', 0)).toBeNull();
    expect(qualifierLateRegCloseRule(START, 'weekly', 9.5)).toBeNull();
    expect(qualifierLateRegCloseRule(NaN, 'weekly', 10)).toBeNull();
    expect(qualifierLateRegCloseRule(new Date(undefined as any).getTime(), 'weekly', 10)).toBeNull();
    expect(qualifierLateRegCloseRule(undefined as any, 'weekly', 10)).toBeNull();
  });

  it('an Online League night never has one (late entry ends 1 hour after its start; the not-before time is 2 hours): unchanged, its clock only — even with a seat package', () => {
    const night = Date.parse('2026-12-07T01:00:00.000Z');   // 6:00 PM MST
    expect(qualifierLateRegCloseRule(night, ONLINE_LEAGUE_TYPE, seatsForTopWith(ONLINE_LEAGUE_TYPE, null))).toBeNull();
    expect(qualifierLateRegCloseRule(night, ONLINE_LEAGUE_TYPE, 10)).toBeNull();
  });
});
