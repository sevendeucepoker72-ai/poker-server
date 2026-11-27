/**
 * 2026-11-26 (players/profiles build, ON-9; contract online C8.2) - how often a .online
 * player may rename himself (`setDisplayName`). In memory, per ACCOUNT, reset on boot
 * (designer pick, contract open question 2):
 *   - at most RENAMES_PER_DAY (3) successful renames per rolling 24 h;
 *   - at most RENAME_ATTEMPTS_PER_MINUTE (10) attempts per rolling minute (each one costs a
 *     uniqueness query).
 * The FIRST name of an account that has none (needsUsername) is never limited and never
 * counted. Staff renames (DEC-3) do not go through setDisplayName and are not limited.
 * Refusals carry `retryAfterSec` (whole seconds until a slot frees up, >= 1).
 *
 * Sliding windows of timestamps; memory is bounded: an account's expired stamps are dropped
 * on every touch, and past `maxKeys` accounts every expired entry is pruned (and the map is
 * reset if all are still live - a limiter must never become a leak or an outage).
 */

export const RENAMES_PER_DAY = 3;
export const RENAME_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RENAME_ATTEMPTS_PER_MINUTE = 10;
export const RENAME_ATTEMPT_WINDOW_MS = 60 * 1000;

export type RenameReservation = { ok: true; release: () => void } | { ok: false; retryAfterSec: number };

export interface RenameLimiter {
  /** Count one attempt; null = allowed, else the seconds to wait (the attempt is not counted then). */
  attempt(accountId: number, now?: number): number | null;
  /**
   * Hold one of the account's renames for a write about to happen (`release()` gives it back
   * when the write then fails). A refusal = the seconds to wait.
   */
  reserveRename(accountId: number, now?: number): RenameReservation;
  stats(): { accounts: number; attemptsRefused: number; renamesRefused: number; renamesHeld: number };
}

export function createRenameLimiter(opts: {
  renamesPerDay?: number; renameWindowMs?: number; attemptsPerMinute?: number; attemptWindowMs?: number; maxKeys?: number;
} = {}): RenameLimiter {
  const maxRenames = opts.renamesPerDay ?? RENAMES_PER_DAY;
  const renameWindow = opts.renameWindowMs ?? RENAME_WINDOW_MS;
  const maxAttempts = opts.attemptsPerMinute ?? RENAME_ATTEMPTS_PER_MINUTE;
  const attemptWindow = opts.attemptWindowMs ?? RENAME_ATTEMPT_WINDOW_MS;
  const maxKeys = opts.maxKeys ?? 10_000;
  const renames = new Map<number, number[]>();
  const attempts = new Map<number, number[]>();
  const counters = { attemptsRefused: 0, renamesRefused: 0, renamesHeld: 0 };

  const live = (m: Map<number, number[]>, key: number, windowMs: number, now: number): number[] => {
    const kept = (m.get(key) || []).filter((t) => now - t < windowMs);
    if (kept.length) m.set(key, kept); else m.delete(key);
    return kept;
  };
  const bound = (m: Map<number, number[]>, windowMs: number, now: number): void => {
    if (m.size < maxKeys) return;
    for (const [k, list] of m) {
      const kept = list.filter((t) => now - t < windowMs);
      if (kept.length) m.set(k, kept); else m.delete(k);
    }
    if (m.size >= maxKeys) m.clear();
  };
  const waitSec = (oldest: number, windowMs: number, now: number): number => Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));

  return {
    attempt(accountId: number, now: number = Date.now()): number | null {
      const list = live(attempts, accountId, attemptWindow, now);
      if (list.length >= maxAttempts) {
        counters.attemptsRefused++;
        return waitSec(list[0], attemptWindow, now);
      }
      bound(attempts, attemptWindow, now);
      attempts.set(accountId, [...list, now]);
      return null;
    },
    reserveRename(accountId: number, now: number = Date.now()): RenameReservation {
      const list = live(renames, accountId, renameWindow, now);
      if (list.length >= maxRenames) {
        counters.renamesRefused++;
        return { ok: false, retryAfterSec: waitSec(list[0], renameWindow, now) };
      }
      bound(renames, renameWindow, now);
      renames.set(accountId, [...list, now]);
      counters.renamesHeld++;
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          counters.renamesHeld--;
          const cur = renames.get(accountId) || [];
          const i = cur.lastIndexOf(now);
          if (i >= 0) cur.splice(i, 1);
          if (cur.length) renames.set(accountId, cur); else renames.delete(accountId);
        },
      };
    },
    stats: () => ({ accounts: renames.size, ...counters }),
  };
}

/** "3 hours" / "20 minutes" / "1 minute" - the wait in a refusal sentence. */
export function renameWaitText(retryAfterSec: number): string {
  const s = Math.max(1, Math.ceil(retryAfterSec));
  if (s >= 3600) { const h = Math.ceil(s / 3600); return `${h} hour${h === 1 ? '' : 's'}`; }
  const m = Math.max(1, Math.ceil(s / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}
