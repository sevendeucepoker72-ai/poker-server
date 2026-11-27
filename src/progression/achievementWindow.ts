/**
 * 2026-11-26 (players/profiles build, ON-6; contract online C6) - THE window of the
 * daily / weekly achievements and of the daily hand-XP limit (dailyStats /
 * HAND_XP_FULL_PER_DAY).
 *
 * Until the cutover these windows were UTC days and UTC weeks (Sunday 00:00 UTC):
 * "daily" achievements and the reduced-XP limit rolled at 5-6 PM Denver, just
 * before the 6 PM Online League, and the weekly ones on Saturday evening, while
 * missions, the login reward and the spin run on the Denver day. From the cutover
 * on they are the Denver day and the Denver week (Sunday start), the calendar of
 * economy/denverTime.ts.
 *
 * NOBODY IS PAID TWICE. The ledger rows (`user_daily_achievements.claim_date`,
 * `user_weekly_achievements.week_start_date`, both ON CONFLICT DO NOTHING) are keyed
 * by the strings below. The cutover is a fixed Denver midnight (a code constant,
 * never "the first midnight after boot": a restart in the 17:00-23:59 MT gap would
 * then open a fresh window). At ANY Denver midnight the UTC date equals the Denver
 * date and the UTC Sunday equals the Denver Sunday, so the key a player holds in the
 * last UTC window is the SAME string as the first Denver window's: an achievement
 * earned at 6 PM MT on Nov 30 (UTC key 2026-12-01) is not paid again at 9 AM MT on
 * Dec 1 (Denver key 2026-12-01). The transition day simply lasts 31 hours (Dec 1
 * 00:00 UTC to Dec 2 00:00 MST) and the transition week runs Sun Nov 29 00:00 UTC to
 * Sun Dec 6 00:00 MST.
 *
 * Rollback note: rolling back to a build without this file after the cutover lets
 * one evening window (17:00-24:00 MT) pay a daily achievement a second time for the
 * players active then. Acceptable; avoid rollbacks in that span.
 */
import {
  addDaysToDateKey, denverDateKey, denverWallTimeToMs, denverWeekRange, nextDenverMidnightMs,
} from '../economy/denverTime';

/** Denver midnight starting 2026-12-01 (MST = UTC-7). */
export const ACHIEVEMENT_WINDOWS_DENVER_FROM_ISO = '2026-12-01T07:00:00.000Z';
export const ACHIEVEMENT_WINDOWS_DENVER_FROM_MS = Date.parse(ACHIEVEMENT_WINDOWS_DENVER_FROM_ISO);

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
function utcWeekKey(ms: number): string {
  const d = new Date(ms);
  const sunday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay()));
  return sunday.toISOString().slice(0, 10);
}
/** Epoch ms of the Denver Sunday 00:00 that ends the Denver week of `ms`. */
function denverWeekEndMs(ms: number): number {
  const [y, m, d] = addDaysToDateKey(denverWeekRange(ms).last, 1).split('-').map(Number);
  return denverWallTimeToMs(y, m, d);
}

/** True from the cutover on (Denver windows). */
export function achievementWindowsAreDenver(ms: number = Date.now()): boolean {
  return ms >= ACHIEVEMENT_WINDOWS_DENVER_FROM_MS;
}

/** 'YYYY-MM-DD' - the daily window of `ms` (UTC date before the cutover, Denver date from it). */
export function achievementDayKey(ms: number = Date.now()): string {
  return achievementWindowsAreDenver(ms) ? denverDateKey(ms) : utcDayKey(ms);
}

/** 'YYYY-MM-DD' - the Sunday that starts the weekly window of `ms` (UTC before the cutover, Denver from it). */
export function achievementWeekKey(ms: number = Date.now()): string {
  return achievementWindowsAreDenver(ms) ? denverWeekRange(ms).first : utcWeekKey(ms);
}

/**
 * Epoch ms at which the daily / weekly window of `ms` ends (= the first instant whose key
 * differs): what achievementsList.windowEndsAt counts down to. Before the cutover a UTC
 * window that would end AFTER the cutover continues as the Denver window of the cutover
 * (same key), so it ends at the next Denver midnight / Denver Sunday.
 */
export function achievementWindowEnds(ms: number = Date.now()): { daily: number; weekly: number } {
  const cut = ACHIEVEMENT_WINDOWS_DENVER_FROM_MS;
  if (ms >= cut) return { daily: nextDenverMidnightMs(ms), weekly: denverWeekEndMs(ms) };
  const d = new Date(ms);
  const utcDailyEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  const utcWeeklyEnd = utcDailyEnd + (6 - d.getUTCDay()) * DAY_MS;
  return {
    daily: utcDailyEnd <= cut ? utcDailyEnd : nextDenverMidnightMs(cut),
    weekly: utcWeeklyEnd <= cut ? utcWeeklyEnd : denverWeekEndMs(cut),
  };
}
