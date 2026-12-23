/**
 * Platform sweep 2 (2026-12-22, ps-index-2-5) — the 'Win Rate by Position' bucket
 * of a seat comes from the ring of the seats DEALT INTO the hand, never from a
 * seat index mixed with a count of occupied seats (the button was filed as a
 * blind, the big blind as early; seats {0, 3, 8} gave negative positions).
 */
import { positionCategoryOf } from '../src/game/positionCategory';
import { SRC } from './helpers/indexSource';

describe('ps-index-2-5 — position buckets from the ring of dealt-in seats', () => {
  const cat = (seat: number, ring: number[], btn: number, sb: number, bb: number) => positionCategoryOf(seat, ring, btn, sb, bb);
  it('six in seats 0-5, button 0, SB 1, BB 2: the button and cutoff are late, the blinds blind, UTG early, the hijack middle', () => {
    const ring = [0, 1, 2, 3, 4, 5];
    expect(ring.map((s) => cat(s, ring, 0, 1, 2))).toEqual(['late', 'blind', 'blind', 'early', 'middle', 'late']);
  });
  it('seats {0, 3, 8}, button 8, SB 0, BB 3: no negative index; the button is late', () => {
    expect([0, 3, 8].map((s) => cat(s, [0, 3, 8], 8, 0, 3))).toEqual(['blind', 'blind', 'late']);
  });
  it('heads-up (button = SB): both seats are blinds; nine-handed: UTG..UTG+2 early, MP / HJ middle', () => {
    expect([2, 7].map((s) => cat(s, [2, 7], 2, 2, 7))).toEqual(['blind', 'blind']);
    const nine = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    expect(nine.map((s) => cat(s, nine, 0, 1, 2))).toEqual(['late', 'blind', 'blind', 'early', 'early', 'early', 'middle', 'middle', 'late']);
  });
  it('a seat or button the ring cannot place is middle (never a crash)', () => {
    expect(cat(4, [0, 1, 2], 0, 1, 2)).toBe('middle');
    expect(cat(1, [1], 1, -1, -1)).toBe('middle');
    expect(cat(1, [0, 1, 5], -1, -1, -1)).toBe('middle');
  });
  it('wiring: the hand-complete path uses it with the dealt-in seats and the hand\'s blind seats', () => {
    expect(SRC).toContain('const posCategory = positionCategoryOf(session.seatIndex, dealtInSeats, handButtonSeat, handSmallBlindSeat, handBigBlindSeat);');
    expect(SRC).toContain('const handBigBlindSeat = table.previousBigBlindSeat;');
    expect(SRC).not.toContain('let relativePos = (seatPos - dealerSeat + totalOccupied) % totalOccupied;');
  });
});
