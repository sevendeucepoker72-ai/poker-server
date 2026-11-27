/**
 * What other players may see of an account (2026-10-11, .online R1 — ECON-3 /
 * AUTH-7 / APPUI-1, P0 PII).
 *
 * `users.username` is a LOGIN handle: for many rows it is the owner's phone
 * number (12 in the leaderboard's top 50, the admin seed row at #1) or a
 * first.last slug. It was sent to every client by the leaderboard, player
 * search, staking offers, tournament standings, profiles, friend events and
 * club views. It is never sent to another player any more; they see the
 * DISPLAY NAME — and only one that passes the display-name whitelist
 * (authManager.setDisplayName: 2-20 chars of [A-Za-z0-9 _.'-] with a letter
 * or digit) and does not look like a phone number. Anything else is shown as
 * 'Player' (the same fallback contract #3 uses for seat names).
 */
export const PUBLIC_NAME_FALLBACK = 'Player';

const DISPLAY_NAME_RE = /^[A-Za-z0-9 _.'-]+$/;

/** Seven or more digits anywhere — a phone number (or a fragment of one), never a name to show. */
export function isPhoneLike(value: string): boolean {
  return (value.match(/\d/g) || []).length >= 7;
}

/** The name other players may see for a `users.display_name` value (else 'Player'). */
export function publicDisplayName(displayName: unknown): string {
  if (typeof displayName !== 'string') return PUBLIC_NAME_FALLBACK;
  const t = displayName.trim();
  if (t.length < 2 || t.length > 20) return PUBLIC_NAME_FALLBACK;
  if (!DISPLAY_NAME_RE.test(t) || !/[A-Za-z0-9]/.test(t) || isPhoneLike(t)) return PUBLIC_NAME_FALLBACK;
  return t;
}

/** True when `displayName` is shown as itself (not replaced by the fallback). */
export function isPublicDisplayName(displayName: unknown): displayName is string {
  return typeof displayName === 'string' && publicDisplayName(displayName) === displayName.trim() && displayName.trim() !== PUBLIC_NAME_FALLBACK;
}

/**
 * A free-text name or seat label already shown somewhere (a tournament
 * registration name, a seat name): shown as itself only when it passes the
 * same rules, else 'Player'. Bots' names always pass.
 */
export function publicNameOf(value: unknown): string {
  return publicDisplayName(value);
}

/** Escape LIKE wildcards so a search for "%" or "_" matches those characters, not everything. */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * The clauses of the listed-row predicates, ONE list (ON-11 review, 2026-11-26): LISTABLE is
 * every clause; FRIEND_VISIBLE is every clause except the "not an admin" one. A new clause
 * (e.g. ON-12's retired-guest rule) is added HERE and reaches both predicates; only
 * `NOT_ADMIN_SQL` is LISTABLE-only. TEXT-safe on users.stats (it is TEXT in prod).
 */
const NOT_BANNED_SQL = `COALESCE(banned, FALSE) = FALSE`;
const NOT_ADMIN_SQL = `COALESCE(is_admin, FALSE) = FALSE`;
const NOT_MERGE_TOMBSTONE_SQL = `position('"mergedInto"' in COALESCE(stats::text, '')) = 0`;
const NOT_CARRIED_OVER_GUEST_SQL = `position('"claimedBy"' in COALESCE(stats::text, '')) = 0`;
/**
 * 2026-11-26 (players/profiles build, ON-12; owner DEC-22 (a); contract online C12) - not an
 * unclaimed guest row the retire step retired after the carry-over window closed
 * (scripts/retire-unclaimed-guests.ts stamps stats.guestRetiredAt; auth/guestClaim.ts). Inert
 * until that step runs (no row carries the key before 2027-04-01).
 */
const NOT_RETIRED_GUEST_SQL = `position('"guestRetiredAt"' in COALESCE(stats::text, '')) = 0`;
/** Every clause, in the order the predicate text has always had (new clauses at the end). */
const LISTABLE_CLAUSES: readonly string[] = [NOT_BANNED_SQL, NOT_ADMIN_SQL, NOT_MERGE_TOMBSTONE_SQL, NOT_CARRIED_OVER_GUEST_SQL, NOT_RETIRED_GUEST_SQL];

/**
 * SQL predicate (no parameters) for rows another player may be shown: not
 * banned, not an admin, not an account-merge tombstone, not a retired
 * (carried-over) guest row, not an unclaimed guest row retired after the carry-over closed (ON-12).
 */
const LISTABLE_BASE_SQL = LISTABLE_CLAUSES.join(' AND ');

/**
 * 2026-11-26 (players/profiles build, ON-11; contract R-9) - the predicate for the OTHER party
 * of a friendship (friends lists, the pending-request count): LISTABLE without the "not an
 * admin" clause. listFriends was unfiltered; applying the full LISTABLE would newly hide a site
 * admin's existing friendships (a feature loss), so only banned rows, merge tombstones, retired
 * guests and (with the column) closed website accounts drop out. Public discovery (boards,
 * search, name / id lookups) keeps LISTABLE. DERIVED from LISTABLE's clause list (never a
 * hand-written copy), so it can never miss a clause LISTABLE gains.
 */
const FRIEND_VISIBLE_BASE_SQL = LISTABLE_CLAUSES.filter((c) => c !== NOT_ADMIN_SQL).join(' AND ');

/** The one clause LISTABLE has and FRIEND_VISIBLE does not (tests pin the derivation). */
export const LISTABLE_ONLY_ADMIN_CLAUSE_SQL = NOT_ADMIN_SQL;

/**
 * 2026-11-26 (ON-13; DEC-22 (a)) - the clause RANKABLE adds to LISTABLE: not a GUEST row (a
 * GuestNNNN username with no master account stamp). The period boards always used it; the
 * All-Time board now does too (economyDb.RANKABLE_USER_SQL is built from rankableUserSql()).
 */
export const UNCLAIMED_GUEST_EXCLUSION_SQL =
  ` AND NOT (username ~ '^Guest[0-9]+$' AND position('"masterUserId"' in COALESCE(stats::text, '')) = 0)`;

/**
 * 2026-11-26 (players/profiles build, ON-3; owner DEC-8 (a)) - a row whose WEBSITE
 * account is closed or archived (users.master_status, kept by the sweep in
 * auth/masterStatus.ts) is not listed. Unqualified column, like the clauses
 * above (the one JOIN, economyDb.chipsWonStandings, joins user_chip_wins, which
 * has no such column). Games-suspended players stay listed (DEC-8).
 */
export const MASTER_STATUS_LISTABLE_SQL = ` AND master_status IS NULL`;

/**
 * The predicate in force. A live binding: it gains MASTER_STATUS_LISTABLE_SQL
 * only after the boot DDL PROVED the column exists (setListableMasterStatusFilter),
 * so a failed ALTER can never make every leaderboard / search query fail with
 * 42703 (fail safe: lists keep the old rule for that boot; /api/health says so).
 */
export let LISTABLE_USER_SQL = LISTABLE_BASE_SQL;

/** ON-11 (R-9) - the friendship predicate in force (a live binding: gains the master_status clause with LISTABLE). */
export let FRIEND_VISIBLE_USER_SQL = FRIEND_VISIBLE_BASE_SQL;

/** ON-13 - LISTABLE + not an unclaimed guest row: the predicate every leaderboard ranks by (read at call time). */
export function rankableUserSql(): string {
  return `${LISTABLE_USER_SQL}${UNCLAIMED_GUEST_EXCLUSION_SQL}`;
}

const listableListeners: Array<() => void> = [];
let masterStatusFilterOn = false;

/** A module that builds its own predicate FROM LISTABLE_USER_SQL (economyDb RANKABLE) re-builds on a change. */
export function onListableUserSqlChange(fn: () => void): void {
  listableListeners.push(fn);
}

/** Turn the master_status clause on (boot, after the column probe) or off. */
export function setListableMasterStatusFilter(on: boolean): void {
  if (masterStatusFilterOn === on) return;
  masterStatusFilterOn = on;
  LISTABLE_USER_SQL = LISTABLE_BASE_SQL + (on ? MASTER_STATUS_LISTABLE_SQL : '');
  FRIEND_VISIBLE_USER_SQL = FRIEND_VISIBLE_BASE_SQL + (on ? MASTER_STATUS_LISTABLE_SQL : '');
  for (const fn of listableListeners) {
    try { fn(); } catch { /* a listener never blocks the switch */ }
  }
}

export function listableMasterStatusFilterOn(): boolean {
  return masterStatusFilterOn;
}
