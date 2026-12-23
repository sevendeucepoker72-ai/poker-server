/**
 * Platform sweep 2 (2026-12-22, ps-index-2-6) — the admin dashboard's "hands played today"
 * counts the America/Denver day: it no longer resets at 5 PM / 6 PM local (the server's UTC
 * midnight), and a new day with no hand yet reads 0 instead of yesterday's total.
 *
 * The REAL counter (sliced + transpiled) with the real denverDateKey and a fixed clock.
 */
import { slice, load } from './helpers/indexSource';
import { denverDateKey } from '../src/economy/denverTime';

const COUNTER = slice('let handsPlayedToday = 0;', '\n// ========== Quick-Play & Career Tracking ==========');

function world(startIso: string) {
  let now = Date.parse(startIso);
  const RealDate = Date;
  const FakeDate = class extends RealDate { static now() { return now; } } as DateConstructor;
  const { exports: m, stubbed } = load(COUNTER, { denverDateKey, Date: FakeDate }, '{ incrementHandsPlayed, handsPlayedTodayCount }');
  return { m, stubbed, at: (iso: string) => { now = Date.parse(iso); } };
}

describe('ps-index-2-6 — hands played today follows the Denver day', () => {
  it('hands at 4 PM and 7 PM MST (00:00 UTC between them) are one day: 2, not 1', () => {
    const w = world('2026-12-22T23:00:00.000Z');          // 4 PM MST
    w.m.incrementHandsPlayed();
    w.at('2026-12-23T02:00:00.000Z');                      // 7 PM MST, the next UTC day
    w.m.incrementHandsPlayed();
    expect(w.m.handsPlayedTodayCount()).toBe(2);
    expect([...w.stubbed]).toEqual([]);
  });

  it('after Denver midnight with no hand yet: 0 (not yesterday\'s total); the first hand starts the new day at 1', () => {
    const w = world('2026-12-22T20:00:00.000Z');
    for (let i = 0; i < 5; i++) w.m.incrementHandsPlayed();
    expect(w.m.handsPlayedTodayCount()).toBe(5);
    w.at('2026-12-23T07:30:00.000Z');                      // 00:30 MST Dec 23
    expect(w.m.handsPlayedTodayCount()).toBe(0);
    w.m.incrementHandsPlayed();
    expect(w.m.handsPlayedTodayCount()).toBe(1);
  });
});
