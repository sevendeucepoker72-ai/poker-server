/**
 * Owner 2026-12-27 ("the end of hand thing is sometimes way too fast and people
 * can't see what happened") - the length of the end-of-hand window, pure
 * arithmetic (src/game/handEndWindow.ts). The server's use of it is covered by
 * tests/tournamentHandEnd.test.ts and rebalanceSafety.test.ts.
 */
import {
  HAND_END_FOLD_MS, HAND_END_SHOWDOWN_MS, HAND_END_SHOWDOWN_MAX_MS, HAND_END_NOBODY_THERE_MS, HAND_END_MAX_MS,
  RUNOUT_STEP_MS, RUNOUT_TAIL_MS, HandEndFacts, handEndLeftMs, handEndWindowMs, openHandEndWindow, runoutFromBoard, runoutStreets,
} from '../src/game/handEndWindow';

const facts = (over: Partial<HandEndFacts> = {}): HandEndFacts =>
  ({ showdown: true, pots: 1, handsShown: 2, runoutFrom: null, someoneThere: true, ...over });

describe('handEndWindowMs - how long a finished hand stays on screen', () => {
  it('everyone folded: 3 s, whatever the pots', () => {
    expect(handEndWindowMs(facts({ showdown: false, handsShown: 0 }))).toBe(3000);
    expect(handEndWindowMs(facts({ showdown: false, pots: 3, handsShown: 0 }))).toBe(3000);
    expect(HAND_END_FOLD_MS).toBe(3000);
  });

  it('a showdown: 6 s, +1 s per pot after the first, +1 s per hand shown after two, never over 8 s', () => {
    expect(handEndWindowMs(facts())).toBe(6000);
    expect(handEndWindowMs(facts({ handsShown: 1 }))).toBe(6000);           // the other hand was mucked
    expect(handEndWindowMs(facts({ pots: 2 }))).toBe(7000);
    expect(handEndWindowMs(facts({ handsShown: 3 }))).toBe(7000);
    expect(handEndWindowMs(facts({ pots: 2, handsShown: 3 }))).toBe(8000);
    expect(handEndWindowMs(facts({ pots: 4, handsShown: 6 }))).toBe(8000);
    expect([HAND_END_SHOWDOWN_MS, HAND_END_SHOWDOWN_MAX_MS]).toEqual([6000, 8000]);
  });

  it('an all-in run-out adds 1.2 s a street and 0.6 s before the winner: 3 streets before the flop, 2 on it, 1 on the turn', () => {
    expect(handEndWindowMs(facts({ runoutFrom: 0 }))).toBe(6000 + 3 * 1200 + 600);
    expect(handEndWindowMs(facts({ runoutFrom: 3 }))).toBe(6000 + 2 * 1200 + 600);
    expect(handEndWindowMs(facts({ runoutFrom: 4 }))).toBe(6000 + 1200 + 600);
    expect([RUNOUT_STEP_MS, RUNOUT_TAIL_MS]).toEqual([1200, 600]);
  });

  it('the longest window there is: a three-way all-in before the flop with side pots, 12.2 s', () => {
    expect(handEndWindowMs(facts({ runoutFrom: 0, pots: 3, handsShown: 3 }))).toBe(12200);
    expect(HAND_END_MAX_MS).toBe(12200);
  });

  it('nobody there: 1.5 s, whatever happened', () => {
    expect(handEndWindowMs(facts({ someoneThere: false }))).toBe(1500);
    expect(handEndWindowMs(facts({ someoneThere: false, runoutFrom: 0, pots: 3, handsShown: 4 }))).toBe(1500);
    expect(handEndWindowMs(facts({ someoneThere: false, showdown: false }))).toBe(1500);
    expect(HAND_END_NOBODY_THERE_MS).toBe(1500);
  });

  it('a count that is not a number never makes the window NaN or longer', () => {
    for (const bad of [NaN, -3, Infinity, undefined as any, null as any]) {
      expect(handEndWindowMs(facts({ pots: bad, handsShown: bad }))).toBe(6000);
    }
  });
});

describe('runoutFromBoard / runoutStreets', () => {
  it('0, 3 and 4 board cards are a run-out; anything else is none', () => {
    expect([0, 3, 4].map(runoutFromBoard)).toEqual([0, 3, 4]);
    expect([null, undefined, 1, 2, 5, NaN].map((n) => runoutFromBoard(n as any))).toEqual([null, null, null, null, null, null]);
    expect([0, 3, 4, null].map((n) => runoutStreets(n as any))).toEqual([3, 2, 1, 0]);
  });
});

describe('the record of one finished hand', () => {
  it('is fixed when the hand ends: number, length, start and end', () => {
    expect(openHandEndWindow(17, facts({ runoutFrom: 4 }), 1_000)).toEqual({ handNumber: 17, ms: 7800, startedAt: 1_000, endsAt: 8_800, runoutFrom: 4 });
  });

  it('handEndLeftMs counts down to 0 and stays there', () => {
    const w = openHandEndWindow(1, facts(), 1_000);
    expect(handEndLeftMs(w, 1_000)).toBe(6000);
    expect(handEndLeftMs(w, 4_000)).toBe(3000);
    expect(handEndLeftMs(w, 6_999)).toBe(1);
    expect(handEndLeftMs(w, 7_000)).toBe(0);
    expect(handEndLeftMs(w, 99_000)).toBe(0);
    expect(handEndLeftMs(null, 1_000)).toBe(0);
    expect(handEndLeftMs(undefined, 1_000)).toBe(0);
  });

  it('a server clock that jumped back behind the hand end never freezes the table: over', () => {
    expect(handEndLeftMs(openHandEndWindow(1, facts(), 10_000), 9_999)).toBe(0);
  });
});
