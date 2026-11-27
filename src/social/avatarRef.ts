/**
 * 2026-11-26 (players/profiles build, PIC-4; contract avatars C7) - the per-seat avatar reference.
 *
 * Before: .online looked a player's website photo up by his DISPLAY NAME (poker-3d asked the
 * master's /avatars/display/<name>), so a photo never showed for a real account and two players
 * sharing a name could show each other's photo. Now every `gameState` seat carries `avatarRef`:
 * the MASTER account id (the master API's users.id uuid, lower-case, hyphenated) of the account
 * playing that seat - the SAME account whose cosmetics and publicId the seat shows
 * (index.ts seatAccountsOfTable), so look, profile id and photo can never belong to two people.
 * `null` for an empty seat, an AI seat, an account-less seat, or when no master id is known.
 * poker-3d looks the photo up by this id ONLY (no name fallback).
 *
 * Never derived from a name, never the local integer id, never a client-supplied value, and never
 * copied into a Facebook broadcast frame (broadcast/contract.ts: no masterUserId in any payload;
 * the frames are built from the table in broadcastFrame.ts, not from the seat payload). Master ids
 * are already public by design (the website's public leaderboards carry them, every avatar image
 * URL embeds one), so this adds no new class of exposure.
 */
// Dependency-free on purpose (economyDb imports it; the auth modules' own copies -
// masterMergeFold.canonicalMasterId, masterMe.masterMeKey - pull heavier import chains).
const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A master account id in its one canonical spelling (lower-case, hyphenated uuid), or null. */
export function avatarRefOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!UUID_RE.test(s)) return null;
  const h = s.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The first candidate that is a master uuid, canonical; null when none is. The caller lists the
 * candidates of ONE account in priority order (a junk value never hides a later valid one of the
 * same account).
 */
export function firstAvatarRef(candidates: readonly unknown[]): string | null {
  for (const c of candidates) {
    const ref = avatarRefOf(c);
    if (ref) return ref;
  }
  return null;
}
