/**
 * Owner 2026-12-27 ("the end of hand thing is sometimes way too fast and people
 * can't see what happened") - how long a FINISHED hand stays on screen at a
 * TOURNAMENT table before the next hand is dealt, the table is broken or a
 * player is moved off it.
 *
 * Pure arithmetic: index.ts keeps one record per table (noteHandEndWindow) and
 * every deal / break / move path reads what is left of it (handEndWindowLeftMs).
 * The hand itself is settled at once, as before: pots, busts, places, prizes and
 * saving never wait. poker-3d gets the numbers as `handEndMs`, `runoutFrom` and
 * `runoutStepMs` in every game state and paces its reveal by them, so the two
 * sides share these constants: board street k (1..n) is shown at
 * k x RUNOUT_STEP_MS, the winner at n x RUNOUT_STEP_MS + RUNOUT_TAIL_MS.
 */

/** Everyone folded: who won and how much. */
export const HAND_END_FOLD_MS = 3000;
/** A showdown between two hands for one pot. */
export const HAND_END_SHOWDOWN_MS = 6000;
/** One more pot / one more hand on its back. */
export const HAND_END_PER_EXTRA_POT_MS = 1000;
export const HAND_END_PER_EXTRA_HAND_MS = 1000;
/** A showdown never takes longer than this (before the run-out is added). */
export const HAND_END_SHOWDOWN_MAX_MS = 8000;
/** An all-in run-out: one street every RUNOUT_STEP_MS, then a pause before the winner. */
export const RUNOUT_STEP_MS = 1200;
export const RUNOUT_TAIL_MS = 600;
/** No person at the table (no live session on a seat, nobody watching). */
export const HAND_END_NOBODY_THERE_MS = 1500;
/** The longest window there is: a preflop all-in with side pots (8000 + 3 streets + the tail). */
export const HAND_END_MAX_MS = HAND_END_SHOWDOWN_MAX_MS + 3 * RUNOUT_STEP_MS + RUNOUT_TAIL_MS;

/** Board cards out when the betting closed and the rest was dealt in one go; null = no run-out. */
export type RunoutFrom = 0 | 3 | 4 | null;

/** A board count as a RunoutFrom (anything that is not a street start is "no run-out"). */
export function runoutFromBoard(cards: number | null | undefined): RunoutFrom {
  return cards === 0 || cards === 3 || cards === 4 ? cards : null;
}

/** How many streets the run-out dealt: 3 before the flop, 2 on the flop, 1 on the turn. */
export function runoutStreets(from: RunoutFrom): number {
  return from === 0 ? 3 : from === 3 ? 2 : from === 4 ? 1 : 0;
}

export interface HandEndFacts {
  /** Two or more hands reached the end of the hand (never "everyone folded"). */
  showdown: boolean;
  /** Pots that were paid (main + side). */
  pots: number;
  /** Hands on their backs (a mucked hand is not one). */
  handsShown: number;
  runoutFrom: RunoutFrom;
  /** A person with a live session on a seat there, or anybody watching. */
  someoneThere: boolean;
}

const count = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** THE length of the window, in ms. */
export function handEndWindowMs(f: HandEndFacts): number {
  if (!f.someoneThere) return HAND_END_NOBODY_THERE_MS;
  if (!f.showdown && f.runoutFrom === null) return HAND_END_FOLD_MS;
  const shown = Math.min(
    HAND_END_SHOWDOWN_MAX_MS,
    HAND_END_SHOWDOWN_MS
      + Math.max(0, count(f.pots) - 1) * HAND_END_PER_EXTRA_POT_MS
      + Math.max(0, count(f.handsShown) - 2) * HAND_END_PER_EXTRA_HAND_MS,
  );
  const streets = runoutStreets(f.runoutFrom);
  return shown + (streets > 0 ? streets * RUNOUT_STEP_MS + RUNOUT_TAIL_MS : 0);
}

/** One table's finished hand: made once when the hand ends, never changed afterwards. */
export interface HandEndWindow {
  handNumber: number;
  /** The whole window, ms (what the players are told). */
  ms: number;
  startedAt: number;
  endsAt: number;
  runoutFrom: RunoutFrom;
}

export function openHandEndWindow(handNumber: number, f: HandEndFacts, now: number): HandEndWindow {
  const ms = handEndWindowMs(f);
  return { handNumber, ms, startedAt: now, endsAt: now + ms, runoutFrom: f.runoutFrom };
}

/**
 * What is left of the window at `now` (0 = over). A clock that jumped back
 * behind the hand's end counts as over: a table is never frozen by the clock.
 */
export function handEndLeftMs(w: HandEndWindow | null | undefined, now: number): number {
  if (!w || now < w.startedAt) return 0;
  return Math.max(0, w.endsAt - now);
}
