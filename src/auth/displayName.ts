/**
 * 2026-10-11 — the ONE rule for a player name that OTHER players see (R1
 * contract #3; audit AUTH-6, APPUI-13, TOURNEY-12, AUTH-1).
 *
 * Same whitelist as authManager.setDisplayName (CLAUDE.md: "Display-name /
 * username input has a strict ASCII whitelist"): plain ASCII letters, digits,
 * space and _ . ' -, 2-20 characters, at least one letter or digit. On top of
 * it, a value with NO letter and 7+ digits is refused: it is a phone number
 * (legacy rows were keyed and sometimes named by the player's phone), never a
 * name to put on a seat.
 *
 * `users.username` is NOT a display value: it is a phone number, a master slug,
 * a legacy display name or (since 2026-10-11, AUTH-1) the collision-proof key
 * `m:<master id>`. What players see is `users.display_name`, through this rule.
 */

export const DISPLAY_NAME_FALLBACK = 'Player';
/** = authManager DISPLAY_NAME_RE (setDisplayName). Keep the two in step. */
export const DISPLAY_NAME_RE = /^[A-Za-z0-9 _.'-]+$/;
export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 20;

// Merge of R1 lanes (2026-10-11): the SAME phone rule as
// social/publicIdentity.isPhoneLike (7+ digits anywhere, letters or not), so a
// seat name and a leaderboard/profile name never disagree about one account.
function looksLikePhone(v: string): boolean {
  return (v.match(/\d/g) || []).length >= 7;
}

/** True when `v` may be shown to other players as-is. */
export function isWhitelistDisplayName(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  if (v !== v.trim()) return false;
  if (v.length < DISPLAY_NAME_MIN || v.length > DISPLAY_NAME_MAX) return false;
  if (!DISPLAY_NAME_RE.test(v)) return false;
  if (!/[A-Za-z0-9]/.test(v)) return false;
  return !looksLikePhone(v);
}

/**
 * The whitelist-valid form of a raw name, or null. Whitespace is collapsed; a
 * "First Last" that is too long, or whose surname is not plain ASCII, becomes
 * "First L." when THAT passes (the Play Online ticket path's own convention).
 * Never invents a name from anything but `raw`.
 */
export function toWhitelistDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\s+/g, ' ').trim();
  if (isWhitelistDisplayName(t)) return t;
  const words = t.split(' ').filter(Boolean);
  if (words.length >= 2) {
    const short = `${words[0]} ${words[words.length - 1].charAt(0)}.`;
    if (isWhitelistDisplayName(short)) return short;
  }
  return null;
}

/** A name to show for an account: its whitelist-valid display name, else 'Player'. */
export function accountDisplayName(raw: unknown): string {
  return toWhitelistDisplayName(raw) ?? DISPLAY_NAME_FALLBACK;
}

// ---------------------------------------------------------------------------
// 2026-11-26 (players/profiles build, ON-8; contract online C8.1 + R-7) - the server
// never STORES 'Player'. 'Player' is the SHOW-time fallback (seats, lists); a row with
// no valid name stores NULL, so the next OIDC sign-in answers needsUsername:true and the
// player is asked to pick a name (before, an unwhitelistable sign-in name was stored as
// 'Player' and he was never asked: everyone saw "Player" for good).
// ---------------------------------------------------------------------------

/** True for the fallback itself ('Player', any case) - a placeholder, never a chosen name. */
export function isReservedDisplayName(v: unknown): boolean {
  return typeof v === 'string' && v.trim().toLowerCase() === DISPLAY_NAME_FALLBACK.toLowerCase();
}

/** What a row may STORE for a raw sign-in name: its whitelist-valid form, never 'Player'; else null. */
export function storableDisplayName(raw: unknown): string | null {
  const v = toWhitelistDisplayName(raw);
  return v && !isReservedDisplayName(v) ? v : null;
}

/**
 * The account's OWN name in a sign-in answer: the stored display_name when it passes the
 * display-name rule and is not 'Player', else null (= no name yet).
 */
export function signInDisplayName(stored: unknown): string | null {
  if (typeof stored !== 'string') return null;
  const t = stored.trim();
  return isWhitelistDisplayName(t) && !isReservedDisplayName(t) ? t : null;
}

/**
 * The name fields of EVERY sign-in answer (`loginResult.userData`; contract online C8.1):
 *  - `displayName`: signInDisplayName(stored) (valid, not 'Player') or null;
 *  - `username`: displayName ?? 'Player' - never the login key (`m:<id>`, a phone, a slug);
 *  - `needsUsername`: displayName === null on the OIDC sign-ins (oauthLogin / tokenLogin,
 *    `askForName: true`); ALWAYS false on the ticket-family frames (authWithTicket,
 *    resumeSession, the waitlist link): the live client keeps a player the waitlist ticket
 *    just SEATED on the choose-a-name screen otherwise (App.jsx `isWaitlist && !needsUsername`)
 *    while his seat is blinded off - he is asked at his next OIDC sign-in.
 */
export function signInNameFields(stored: unknown, opts: { askForName: boolean }): {
  displayName: string | null; username: string; needsUsername: boolean;
} {
  const displayName = signInDisplayName(stored);
  return {
    displayName,
    username: displayName ?? DISPLAY_NAME_FALLBACK,
    needsUsername: opts.askForName ? displayName === null : false,
  };
}

// ---------------------------------------------------------------------------
// 2026-11-26 (players/profiles build, PRIV-4 / ON-7; owner DEC-2 (a)) - the ONE
// public-name rule shared with every repo (contract names C-1; canonical
// implementation poker-api utils/publicName.js; same vector table in
// tests/onlineNames.test.ts). Others see the player's chosen display name when
// it passes the display-name rule, otherwise "First L." built from the LEGAL
// names (Title Case, accents folded, never "First ." / "First ?."), otherwise
// the fallback. poker-server STORES names, so every storage caller passes
// `fallback = null` (contract R-7; null = no valid name). Since ON-8 (2026-11-26,
// contract C8.1) createOrAdoptMasterRow (masterRow.ts insert + adoption COALESCE)
// stores storableDisplayName (NULL, never 'Player') too: no storage path writes
// 'Player'. Full surnames are staff-only: a new .online row never stores one.
// ---------------------------------------------------------------------------

/** All whitespace runs -> one space, trimmed. Non-strings -> ''. */
export function collapseName(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

/** 'Jose' for 'José' (accents dropped); non-Latin scripts stay non-ASCII (and then fail the rule). */
export function asciiFold(s: string): string {
  return String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Display-only Title Case of a LEGAL name (never written back to a legal name):
 * per space-separated word, a word with no ASCII letter is kept; an all
 * lower-case word, or an all upper-case word with 3+ letters, is lower-cased
 * with its first letter and every letter after '-' or "'" upper-cased; any
 * other word (McDonald, DeAndre, JJ) is kept as is.
 */
export function titleCaseName(s: string): string {
  return String(s ?? '').split(' ').map((w) => {
    const letters = w.match(/[A-Za-z]/g);
    if (!letters) return w;
    const allLower = w === w.toLowerCase();
    const allUpper = w === w.toUpperCase() && letters.length >= 3;
    if (!allLower && !allUpper) return w;
    return w.toLowerCase().replace(/(^|[-'])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
  }).join(' ');
}

/**
 * "First L." from the legal names (C-1 step 2), else `fallback` (step 3).
 * Storage callers pass `fallback = null`.
 */
export function publicNameFromParts(first: unknown, last: unknown, fallback: string | null = DISPLAY_NAME_FALLBACK): string | null {
  const f = titleCaseName(asciiFold(collapseName(first)));
  if (!f) return fallback;
  const l = asciiFold(collapseName(last));
  const c = l.charAt(0);
  const li = /^[A-Za-z]$/.test(c) ? c.toUpperCase() : '';
  const candidate = li ? `${f} ${li}.` : f;
  return isWhitelistDisplayName(candidate) ? candidate : fallback;
}

/**
 * poker-server only (it holds a FULL name: the auth-server `username` claim is
 * "First Last"): first word + initial of the last word, through the rule above.
 */
export function publicNameFromFullName(full: unknown, fallback: string | null = DISPLAY_NAME_FALLBACK): string | null {
  const words = collapseName(full).split(' ').filter(Boolean);
  if (words.length === 0) return fallback;
  return publicNameFromParts(words[0], words.length > 1 ? words[words.length - 1] : '', fallback);
}

/**
 * Review fix (2026-11-26, S1; DEC-2: login usernames are STAFF-ONLY) - true when a
 * sign-in name is a master LOGIN SLUG, not a person's name. The auth-server `username`
 * claim is `[firstName, lastName].join(' ') || user.username`, so an account with no first
 * or last name signs in with its slug (`first.last` + an optional number, users.js
 * createUser). Slug shape: a digit anywhere, or a dot BETWEEN two letters / digits
 * ("josh.hall2", "jacob.barshay", "mike22"). A real name like "J.R. Smith" also matches;
 * that only costs the row its first-sign-in name (null -> the sign-in sync then applies
 * the website's own name), never leaks anything.
 */
export function looksLikeLoginSlug(v: unknown): boolean {
  const t = collapseName(v);
  if (!t) return false;
  return /\d/.test(t) || /[A-Za-z0-9]\.[A-Za-z0-9]/.test(t);
}

/**
 * The PUBLIC name a row stores for the OIDC `username` claim ("First Last" -> "First L."),
 * or null: never the login slug an account with no first / last name signs in with
 * (looksLikeLoginSlug), never 'Player' (storage callers; the row's name then comes from the
 * website through the sign-in sync).
 */
export function publicNameFromClaim(claim: unknown): string | null {
  if (looksLikeLoginSlug(claim)) return null;
  const v = publicNameFromFullName(claim, null);
  return isReservedDisplayName(v) ? null : v;   // ON-8: 'Player' is never stored
}

/**
 * The website's public name for a master account from its /me record (service
 * shape): the API's `displayName` (the C-1 public name, from the API's names
 * batch) when it passes the display-name rule, else "First L." from
 * firstName / lastName, else null (do nothing).
 */
export function websiteNameFromMe(me: unknown): string | null {
  if (!me || typeof me !== 'object') return null;
  const m = me as Record<string, unknown>;
  const own = collapseName(m.displayName);
  // The API's own fallback ('Player') is not a name: never stored (R-7).
  if (own && isWhitelistDisplayName(own) && own.toLowerCase() !== DISPLAY_NAME_FALLBACK.toLowerCase()) return own;
  const v = publicNameFromParts(m.firstName, m.lastName, null);
  return isReservedDisplayName(v) ? null : v;   // ON-8: 'Player' is never stored
}
