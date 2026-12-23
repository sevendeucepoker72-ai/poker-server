/**
 * Platform sweep 2 (2026-12-22, ps-index-2-5) — the 'Win Rate by Position'
 * bucket of one seat in a finished hand.
 *
 * The hand-complete path used `(seat - button + occupied) % occupied`, which
 * mixed a physical seat index (0-8) with a COUNT of occupied seats: with six
 * players in seats 0-5 and the button on 0 the button was filed as a 'blind'
 * and the big blind as 'early'; with seats {0, 3, 8} the index went negative
 * and every seat was a 'blind'.
 *
 * Now the position is read off the ring of the seats DEALT INTO the hand:
 * k = 0 is the first seat after the button, k = n - 1 the button.
 *   - 'blind':  the hand's small blind or big blind seat (heads-up: both seats);
 *   - 'late':   the cutoff and the button (k >= n - 2);
 *   - 'early':  the first seats after the blinds (k <= 1 + ceil((n - 4) / 2):
 *               UTG 5- and 6-handed, UTG to UTG+2 at nine);
 *   - 'middle': the rest, and any seat the ring cannot place.
 */
export type PositionCategory = 'blind' | 'early' | 'middle' | 'late';

export function positionCategoryOf(
  seatIndex: number,
  dealtInSeats: Iterable<number>,
  buttonSeat: number,
  smallBlindSeat: number,
  bigBlindSeat: number,
): PositionCategory {
  if (seatIndex >= 0 && (seatIndex === smallBlindSeat || seatIndex === bigBlindSeat)) return 'blind';
  const ring = [...new Set([...dealtInSeats].filter((s) => Number.isInteger(s) && s >= 0))].sort((a, b) => a - b);
  const n = ring.length;
  if (n < 2) return 'middle';
  const at = ring.indexOf(seatIndex);
  const btn = ring.indexOf(buttonSeat);
  if (at < 0 || btn < 0) return 'middle';
  const k = (at - btn - 1 + n) % n;
  if (k >= n - 2) return 'late';
  if (k <= 1 + Math.ceil((n - 4) / 2)) return 'early';
  return 'middle';
}
