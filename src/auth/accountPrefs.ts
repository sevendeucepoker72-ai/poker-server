/**
 * 2026-11-26 (players/profiles build, ON-17; contract online C17) - what .online STORES and
 * SENDS BACK for an account's avatar look (`updateAvatar` -> users.customization) and its
 * settings (`updatePreferences` -> users.preferences).
 *
 * Both handlers stored ANY JSON keys a client sent (`customization || patch`): an
 * out-of-date or scripted client could grow the row without bound and park junk that every
 * later sign-in read back. Now only the keys poker-3d actually sends are kept (the avatar
 * customizer's fields = gameStore DEFAULT_AVATAR + `seatColor`; the Settings panel =
 * settingsPrefs DEFAULT_SETTINGS + `quickShowdown`, its RESTORABLE set), each with its
 * value rule; unknown keys are DROPPED (never refused), `photo` is never kept (a seat photo
 * goes through the moderated master-API pipeline), and a cleaned avatar patch over
 * CUSTOMIZATION_MAX_BYTES is not stored (`customizationUpdated {success:false,
 * code:'too_large'}`). The read side (`durableState.customization / .preferences`) runs
 * the same filters, so junk already stored is never sent (no DB rewrite).
 *
 * If poker-3d adds an avatar / settings key, add it HERE in the same release (poker-server
 * first) or it is silently dropped.
 */

export const CUSTOMIZATION_STYLE_KEYS = ['bodyType', 'hairStyle', 'topStyle', 'bottomStyle', 'accessory'] as const;
export const CUSTOMIZATION_COLOR_KEYS = ['skinTone', 'hairColor', 'eyeColor', 'topColor', 'bottomColor', 'seatColor'] as const;
export const CUSTOMIZATION_FACE_KEYS = ['jawWidth', 'noseLength', 'cheekHeight', 'browHeight', 'lipFullness', 'eyeSize'] as const;
export const CUSTOMIZATION_MAX_BYTES = 2048;

export const PREFERENCE_VOLUME_KEYS = ['masterVolume', 'sfxVolume', 'musicVolume'] as const;
export const PREFERENCE_BOOLEAN_KEYS = [
  'muteAll', 'showHandStrength', 'showPotOdds', 'skipAllInConfirmation', 'fourColorDeck', 'colorBlindMode', 'quickShowdown',
] as const;
export const PREFERENCE_FONT_SIZES = ['small', 'medium', 'large'] as const;

/** A style id: a short identifier ('tshirt', 'female_athletic', 'none'), at most 32 characters. */
const STYLE_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** #RGB .. #RRGGBBAA (what the customizer's swatches and <input type=color> send). */
const COLOR_RE = /^#[0-9A-Fa-f]{3,8}$/;

/** Counts only, for /api/health (identityGuard.accountPrefs). */
export const accountPrefsStats = { avatarKeysDropped: 0, preferenceKeysDropped: 0, avatarTooLarge: 0 };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** The allowlisted avatar look in `raw` (unknown keys / bad values dropped; never `photo`). */
export function cleanCustomization(raw: unknown, opts: { count?: boolean } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(raw)) return out;
  let kept = 0;
  for (const k of CUSTOMIZATION_STYLE_KEYS) {
    const v = raw[k];
    if (typeof v === 'string' && STYLE_RE.test(v)) { out[k] = v; kept++; }
  }
  for (const k of CUSTOMIZATION_COLOR_KEYS) {
    const v = raw[k];
    if (typeof v === 'string' && COLOR_RE.test(v)) { out[k] = v; kept++; }
  }
  if (isPlainObject(raw.faceShape)) {
    const face: Record<string, number> = {};
    for (const k of CUSTOMIZATION_FACE_KEYS) {
      const v = (raw.faceShape as Record<string, unknown>)[k];
      if (typeof v === 'number' && Number.isFinite(v)) face[k] = clamp(v, 0, 1);
    }
    if (Object.keys(face).length) { out.faceShape = face; kept++; }
  }
  if (opts.count) accountPrefsStats.avatarKeysDropped += Math.max(0, Object.keys(raw).length - kept);
  return out;
}

/** True when a cleaned avatar patch is too big to store (CUSTOMIZATION_MAX_BYTES, UTF-8 JSON). */
export function customizationTooLarge(clean: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(clean), 'utf8') > CUSTOMIZATION_MAX_BYTES;
}

/** The allowlisted settings in `raw` (volumes clamped to 0..100, booleans, font size; others dropped). */
export function cleanPreferences(raw: unknown, opts: { count?: boolean } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(raw)) return out;
  for (const k of PREFERENCE_VOLUME_KEYS) {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = clamp(v, 0, 100);
  }
  for (const k of PREFERENCE_BOOLEAN_KEYS) {
    const v = raw[k];
    if (typeof v === 'boolean') out[k] = v;
  }
  const fs = raw.fontSize;
  if (typeof fs === 'string' && (PREFERENCE_FONT_SIZES as readonly string[]).includes(fs)) out.fontSize = fs;
  if (opts.count) accountPrefsStats.preferenceKeysDropped += Math.max(0, Object.keys(raw).length - Object.keys(out).length);
  return out;
}
