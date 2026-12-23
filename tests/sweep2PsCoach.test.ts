/**
 * Platform sweep 2 (2026-12-22, group ps) — the training coach's numbers.
 *
 *  ps-rest-gap-3  countOuts: J-Q-K-A and A-2-3-4 are ONE-way straight draws (4 outs),
 *                 not open-ended (8); a double gutter is 8 (it was 4).
 *  ps-rest-gap-2  describeHandStrength / getFullTrainingData: Omaha names the best
 *                 exactly-2-hole + 3-board hand; the Crazy Pineapple flop (3 hole cards)
 *                 describes the two the engine keeps; the line's '(N outs)' equals `outs`.
 */
import { Card, Rank, Suit } from '../src/game/Card';
import { countOuts, describeHandStrength, getFullTrainingData } from '../src/training/TrainingEngine';

const RANKS: Record<string, Rank> = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 } as any;
const SUITS: Record<string, Suit> = { h: Suit.Hearts, d: Suit.Diamonds, c: Suit.Clubs, s: Suit.Spades };
const cs = (s: string): Card[] => s.split(' ').filter(Boolean).map((t) => ({ rank: RANKS[t[0]], suit: SUITS[t[1]] }) as Card);

describe('ps-rest-gap-3 — a straight draw is counted by the ranks that complete it', () => {
  it('A-K on Q-J-4 (Broadway, one way): 4 straight outs + 6 overcard outs = 10, a gutshot', () => {
    expect(countOuts(cs('Ah Kd'), cs('Qc Js 4h'))).toEqual({ outs: 10, drawType: 'gutshot straight draw + overcards' });
  });
  it('A-2 on 3-4-K (the wheel, one way): 4 + 3 = 7', () => {
    expect(countOuts(cs('Ah 2d'), cs('3c 4s Kh'))).toEqual({ outs: 7, drawType: 'gutshot straight draw + overcards' });
  });
  it('a real open-ender stays 8; a double gutter is 8 (it scored 4)', () => {
    expect(countOuts(cs('9h 8d'), cs('7c 6s Kh'))).toEqual({ outs: 8, drawType: 'open-ended straight draw' });
    expect(countOuts(cs('5h 7d'), cs('8c 9s Jh'))).toEqual({ outs: 8, drawType: 'open-ended straight draw' });
  });
  it('a plain gutshot stays 4; a flush draw + open-ender keeps its overlap rule (9 + 6)', () => {
    expect(countOuts(cs('9h 8d'), cs('6c 5s Kh'))).toEqual({ outs: 4, drawType: 'gutshot straight draw' });
    expect(countOuts(cs('6h 5h'), cs('7h 8s 2h'))).toEqual({ outs: 15, drawType: 'flush draw + open-ended straight draw' });
  });
});

describe('ps-rest-gap-2 — the Hand Strength line names a hand the player can make', () => {
  it("Omaha Ah Kh Qh Jh on 2h 7c 9d: no flush (one heart on the board); the '(N outs)' equals the payload's outs", () => {
    const d = getFullTrainingData(cs('Ah Kh Qh Jh'), cs('2h 7c 9d'), 2, 0, 100, 5000, 'Flop', true);
    expect(d.handStrength).not.toMatch(/Flush/);
    expect(d.handStrength.startsWith('High Card, Ace high')).toBe(true);
    const n = /\((\d+) outs\)/.exec(d.handStrength);
    if (n) expect(Number(n[1])).toBe(d.outs);
  });
  it('Omaha As Ac Ks Kd on Ad 7c 2s: three aces (two hole cards + three board), not a full house', () => {
    expect(describeHandStrength(cs('As Ac Ks Kd'), cs('Ad 7c 2s'), true)).toMatch(/^Three of a Kind, Aces/);
    // Hold'em reading of the same cards is unchanged (no Omaha flag).
    expect(describeHandStrength(cs('As Ac Ks Kd'), cs('Ad 7c 2s'))).toMatch(/^Full House/);
  });
  it('Crazy Pineapple flop Ah Kh Qh on Jh Tc 2c: not a straight; 7h 7d 2h on 7c 2c Ks: not a full house', () => {
    const a = getFullTrainingData(cs('Ah Kh Qh'), cs('Jh Tc 2c'), 2, 0, 100, 5000, 'Flop');
    expect(a.handStrength.startsWith('Straight')).toBe(false);
    const n = /\((\d+) outs\)/.exec(a.handStrength);
    if (n) expect(Number(n[1])).toBe(a.outs);
    expect(describeHandStrength(cs('7h 7d 2h'), cs('7c 2c Ks'))).not.toMatch(/^Full House/);
  });
  it("Hold'em with two hole cards is unchanged", () => {
    expect(describeHandStrength(cs('Ah Kd'), cs('Ac 7s 2h'))).toBe('Top Pair, King kicker');
    expect(getFullTrainingData(cs('9h 8d'), cs('7c 6s Kh'), 1, 0, 100, 5000, 'Flop').handStrength)
      .toBe('High Card, King high with open-ended straight draw (8 outs)');
  });
});
