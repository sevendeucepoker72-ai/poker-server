/**
 * 2026-10-11 (.online R2, S1) — online qualifiers from the MASTER schedule
 * (TOURNEY-2 / TOURNEY-3 / TOURNEY-13 / AUTH-9 / APPUI-44, contract C3).
 * Pure: parsing, windows, status, structure, the lobby item. index.ts owns the
 * registry, the master calls and the tournament.
 *
 * Before: syncQualifierSchedule read `body.schedule` while the master answers
 * `{ success, data: { schedule } }` — the registry was always EMPTY, so the
 * first Register created a FAKE event 7 days out ("Signup opens in 165h", 0
 * registrations in 30 days for 637 qualified players); the registry was per
 * TYPE (one 'weekly-qualifier' forever, never 'finished'); the server ran
 * 10/20 blinds on a 50,000 stack (never-ending) while the lobby advertised 15
 * levels of 20 minutes.
 */
// 2026-12-06 — the late-entry switch's toast names the Denver wall clock (denverClockText).
import { denverParts } from '../economy/denverTime';

export interface MasterScheduleEntry {
  id: string;
  name: string;
  type: string;
  clientQualifierId: string;
  scheduledAt: number;   // ms
  status: string;
  /** 2026-10-21 — the event's championship SEAT PACKAGE ({place: seats}); null = the standard award. */
  seatPackage: Record<number, number> | null;
  /**
   * 2026-11-21 (Online League, owner) — 'league' for an 'online_league' night, else
   * 'qualifier'. From the TYPE only (never the item's own `kind`).
   */
  kind: 'qualifier' | 'league';
  /** The Online League's id on the master (league nights only; null otherwise / unusable). */
  leagueId: string | null;
  /** The master's ONLINE_LEAGUE_POINTS switch for this night (league nights only; null = not said). */
  leaguePoints: boolean | null;
  /** 'chair_month' while the master's ONLINE_LEAGUE_PRIZES is on (league nights only); else null. */
  leaguePrize: 'chair_month' | null;
  /** The master's ONLINE_LEAGUE_MIN_FIELD (an integer >= 1; league nights only; null = not said = 1). */
  leagueAwardsMinField: number | null;
}

/**
 * 2026-11-21 (owner decisions, binding) — the ONLINE LEAGUE on .online: a FREE
 * No-Limit Hold'em tournament every Monday to Saturday at 6:00 PM America/Denver
 * (the master's online_qualifiers type 'online_league', one row per night). The
 * master lists those rows ONLY to a caller that asks (GET
 * /qualifiers/schedule?kinds=league, index.ts syncQualifierSchedule).
 */
export const ONLINE_LEAGUE_TYPE = 'online_league';

/**
 * 2026-11-21 — the rules an online event runs by, from its TYPE. The ONE place
 * they live (qualifierEventConfig): every existing type keeps today's exact
 * values; the Online League is free (no qualifier credit checked or consumed),
 * ONE re-entry, sign-up from 3:00 PM, late entry and the re-entry until 7:00 PM,
 * 10-minute levels.
 */
export interface QualifierEventConfig {
  kind: 'qualifier' | 'league';
  /** false = free entry: no qualifier-credit gate, nothing consumed / refunded. */
  requiresQualifierCredit: boolean;
  /** Re-entries per entrant (null = no cap: for a qualifier, his credits are the limit). */
  maxReEntries: number | null;
  /** Sign-up opens this long before the start. */
  signupOpensBeforeMs: number;
  /** Late entry AND re-entry close this long after the start (also the too-few-players cancel). */
  lateRegMs: number;
  /** Every blind level's length (minutes). */
  levelMinutes: number;
  /** The engine tournament's name (frames, the seat-kept notice). */
  tournamentName: string;
  /** Its tables are '<tableLabel> N' (overflow tables too). */
  tableLabel: string;
  /** What a refusal calls it ('This <noun> has finished.'). */
  noun: string;
}

/** Online League sign-up: 3 hours before the 6:00 PM start = 3:00 PM MT (owner 2026-11-25: "signup should be 3 hours before"; was 2 h / 4:00 PM). Change together with the API's ONLINE_LEAGUE_SIGNUP_OPENS_BEFORE_MINUTES (utils/onlineLeague.js) and the .online card / rules text. */
export const ONLINE_LEAGUE_SIGNUP_OPENS_BEFORE_MS = 3 * 60 * 60 * 1000;
/** Online League late entry + the re-entry: until 1 hour after the start = 7:00 PM MT (owner 2026-11-21). */
export const ONLINE_LEAGUE_LATE_REG_MS = 60 * 60 * 1000;
/** Online League levels: 10 minutes (owner 2026-11-21). Breaks are the weekly's: 5 minutes after every 5th level. */
export const ONLINE_LEAGUE_LEVEL_MINUTES = 10;
/** Online League: ONE re-entry per player (owner 2026-11-21). */
export const ONLINE_LEAGUE_MAX_REENTRIES = 1;

/**
 * The rules of an online event of `type` (see QualifierEventConfig). Anything
 * that is not exactly 'online_league' — weekly, monthly, console_*, toc, yearly,
 * unknown, missing — answers today's qualifier values. Frozen objects.
 */
export function qualifierEventConfig(type: unknown): Readonly<QualifierEventConfig> {
  // (The two frozen configs are declared below QUALIFIER_LEVEL_MINUTES: they read the constants above it.)
  return type === ONLINE_LEAGUE_TYPE ? ONLINE_LEAGUE_EVENT_CONFIG : STANDARD_QUALIFIER_EVENT_CONFIG;
}

/** An online event's registry entry (or anything with its type) is an Online League night. */
export function isLeagueEvent(qt: { qualifierType?: unknown } | null | undefined): boolean {
  return qualifierEventConfig(qt?.qualifierType).kind === 'league';
}

/**
 * 2026-11-21 repair round 2 — the not_qualified refusal a credit-gated event
 * answers a player with no credit of its tier (poker-3d shows it as is).
 * Monthly qualifiers are OFF and hidden (owner: never show a monthly), so it
 * never names the monthly route any more ("... or finishing top-20% of your
 * league standings (monthly)"); a monthly-tier event (never listed while
 * hidden) gets a plain sentence. The WEEKLY also names the Online League route
 * (owner: the top 5 each night earn a weekly credit) while a league night that
 * gives credits is listed (`onlineLeagueCredits`: the master lists one only
 * while ONLINE_LEAGUE_ENABLED is on, and the credits ride on its points).
 */
export function notQualifiedText(qualifierType: unknown, onlineLeagueCredits: boolean): string {
  const t = String(qualifierType ?? '');
  if (/monthly/i.test(t)) return 'You need a qualifier credit to enter this event.';
  const league = onlineLeagueCredits && t === 'weekly' ? ' or in a nightly Online League game on americanpubpoker.online' : '';
  return `You need a ${t} qualifier credit to enter. Earn one by finishing top-5 in a live game${league}.`;
}

/** Does the registry hold an Online League night that gives weekly credits (its points are on)? */
export function onlineLeagueGivesWeeklyCredits(entries: Iterable<{ qualifierType?: unknown; leaguePoints?: boolean | null }>): boolean {
  for (const x of entries) {
    if (isLeagueEvent(x) && x.leaguePoints === true) return true;
  }
  return false;
}

/**
 * 2026-11-21 — what a FINISH frame (qualifierResults, the per-socket
 * tournamentFinished) adds on an Online League night: kind:'league', the master's
 * league fields for the night and `field` (the finishers, disqualified left out),
 * so poker-3d promises a weekly qualifier credit / the chair prize only when the
 * master said they are on and the field is big enough. {} on any qualifier.
 */
export function leagueFinishFrameFields(
  qt: { qualifierType?: unknown; leagueId?: string | null; leaguePoints?: boolean | null; leaguePrize?: string | null; leagueAwardsMinField?: number | null } | null | undefined,
  field: number,
): Record<string, unknown> {
  if (!qt || !isLeagueEvent(qt)) return {};
  return {
    kind: 'league',
    leagueId: qt.leagueId ?? null,
    leaguePoints: qt.leaguePoints ?? null,
    leaguePrize: qt.leaguePrize ?? null,
    leagueAwardsMinField: qt.leagueAwardsMinField ?? null,
    field: Number.isInteger(field) && field >= 0 ? field : 0,
  };
}

/** The master's league id: 32-36 hex / hyphen characters (a hyphen-less id is accepted; the master canonicalises). */
const LEAGUE_ID_RE = /^[0-9a-f-]{32,36}$/i;

/**
 * 2026-10-21 (owner: "1st gets 3 seats, 2nd thru 4th get 2 seats and 5th
 * through 10th get 1 seat") — the master's `seatPackage` ({"<place>": <seats>})
 * → {place: seats}, or null when absent / unusable. Same rules as the master's
 * championshipCap.normalizeSeatPackage: places 1-100, 1-10 seats each, at most
 * 100 seats.
 */
export function parseSeatPackage(raw: unknown): Record<number, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<number, number> = {};
  let total = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const place = Number(k);
    const seats = Number(v);
    if (!Number.isInteger(place) || place < 1 || place > 100) return null;
    if (!Number.isInteger(seats) || seats < 1 || seats > 10) return null;
    out[place] = seats;
    total += seats;
  }
  return total > 0 && total <= 100 ? out : null;
}

/** The lowest place that still wins a seat: the package's last place, else the standard rule. */
export function seatsForTopWith(type: string, pkg: Record<number, number> | null | undefined): number {
  if (pkg) return Math.max(...Object.keys(pkg).map(Number));
  return seatsForTopOf(type);
}

/** Championship seats a finish at `place` wins: the package's count, else 1 inside the standard top. */
export function seatsWonAt(type: string, pkg: Record<number, number> | null | undefined, place: number): number {
  if (!(place > 0)) return 0;
  if (pkg) return pkg[place] || 0;
  return place <= seatsForTopOf(type) ? 1 : 0;
}

/**
 * The master's `/qualifiers/schedule` answer — `{ success, data: { schedule } }`
 * (a bare `{ schedule }` is read too). Only entries with an id and a valid
 * scheduled time (an event without a time cannot be played online).
 */
export function parseMasterSchedule(body: unknown): MasterScheduleEntry[] {
  const b = body as { data?: { schedule?: unknown }; schedule?: unknown } | null;
  const list = Array.isArray(b?.data?.schedule) ? b!.data!.schedule as unknown[] : Array.isArray(b?.schedule) ? b!.schedule as unknown[] : [];
  const out: MasterScheduleEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const id = r.id !== undefined && r.id !== null ? String(r.id) : '';
    const at = typeof r.scheduledAt === 'string' || typeof r.scheduledAt === 'number' ? new Date(r.scheduledAt as any).getTime() : NaN;
    if (!id || !Number.isFinite(at)) continue;
    const type = typeof r.type === 'string' && r.type ? r.type : 'weekly';
    // 2026-11-21 (Online League) — additive. kind from the TYPE; the league fields only on
    // a league night (a qualifier never carries them); unusable values → null.
    const league = qualifierEventConfig(type).kind === 'league';
    const minField = r.leagueAwardsMinField;
    out.push({
      id,
      name: typeof r.name === 'string' && r.name ? r.name.slice(0, 80) : 'Qualifier',
      type,
      clientQualifierId: typeof r.clientQualifierId === 'string' && r.clientQualifierId ? r.clientQualifierId : id,
      scheduledAt: at,
      status: typeof r.status === 'string' ? r.status : 'open',
      seatPackage: parseSeatPackage(r.seatPackage),
      kind: league ? 'league' : 'qualifier',
      leagueId: league && typeof r.leagueId === 'string' && LEAGUE_ID_RE.test(r.leagueId) ? r.leagueId : null,
      leaguePoints: league && typeof r.leaguePoints === 'boolean' ? r.leaguePoints : null,
      leaguePrize: league && r.leaguePrize === 'chair_month' ? 'chair_month' : null,
      leagueAwardsMinField: league && typeof minField === 'number' && Number.isInteger(minField) && minField >= 1 && minField <= 100_000 ? minField : null,
    });
  }
  return out;
}

/**
 * Signup opens 3h before the start; registration (late entry and re-entry
 * included) closes QUALIFIER_LATE_REG_MS after it.
 * 2026-10-22 (owner: "There should be late entries until 2pm") — 3 hours (was
 * 90 minutes = 12:30): the weekly (Sunday) and the monthly (3rd Saturday) both
 * start at 11:00 AM Denver, so 11:00 + 3h = 2:00 PM Denver. The ONE late-entry
 * constant: the register window, the late seat, the re-entry window, the
 * too-few-players cancel, the no-show notice and the lobby's lateRegUntil /
 * signupClosesAt all follow it. Owner-correctable here.
 * 2026-11-21 — for every QUALIFIER type; the Online League has its own
 * (ONLINE_LEAGUE_SIGNUP_OPENS_BEFORE_MS / ONLINE_LEAGUE_LATE_REG_MS, through
 * qualifierEventConfig).
 */
export const QUALIFIER_SIGNUP_OPENS_BEFORE_MS = 3 * 60 * 60 * 1000;
export const QUALIFIER_LATE_REG_MS = 180 * 60 * 1000;

/**
 * 2026-10-22 (owner: "re entries if they have more credits and each entry
 * consume a credit") — the per-event re-entry cap. null = NO cap: a busted
 * entrant may re-enter (until QUALIFIER_LATE_REG_MS) as often as he holds an
 * unused credit of the event's tier, and every entry — the first and each
 * re-entry — consumes exactly one (the master's atomic consume is the limit).
 * Was a hard-coded 3. A number here caps every event (a per-event
 * `maxReEntries` still overrides it). Owner-correctable here.
 */
export const QUALIFIER_MAX_REENTRIES: number | null = null;

/**
 * 2026-10-22 (owner: "Build it for Sunday") — OVERFLOW tables. When a late
 * entrant or a re-entrant finds every seat of a RUNNING qualifier alive (no
 * empty seat, no busted one), index.ts opens a new table for him instead of
 * refusing `no_seat` (openQualifierOverflowTable). A new table opens only when
 * every seat of every table — earlier overflow tables included — is alive, so
 * at most one table is ever under-filled; this cap is the blast-radius guard:
 * at most this many overflow tables of one event in play at once (6 = 54
 * extra seats). Reached → the next arrival gets the old no_seat refund.
 * Railway env `QUALIFIER_OVERFLOW_TABLES_MAX` sets it at boot; 0 = OFF (the
 * kill switch: exactly the behaviour before overflow tables). Review fix-up:
 * it can ALSO be changed while the server runs, with no restart (a restart
 * cancels a running qualifier) — POST /api/qualifiers/overflow {max} with the
 * X-Internal-Token (index.ts setQualifierOverflowTablesMax; 0 also stops the
 * feed). That value lasts until the next restart, which reads the env again.
 *
 * 2026-10-23 — OWNER (2026-10-22): "No cap on extra tables". The default is now
 * UNLIMITED (Infinity): a new overflow table opens whenever every seat is alive,
 * however many are already in play. 0 is still the kill switch (OFF). A number
 * still sets a cap (floored, at least 0, no upper clamp); "unlimited" means no
 * cap. JSON surfaces show it via qualifierOverflowCapLabel ('unlimited').
 */
export const QUALIFIER_OVERFLOW_TABLES_MAX = Infinity;

/** The overflow-table cap from the env value: unset / blank / "unlimited" / not a number → unlimited (Infinity); else floored, at least 0 (0 = off). */
export function qualifierOverflowTablesCap(raw: string | undefined): number {
  if (raw === undefined || raw === null) return QUALIFIER_OVERFLOW_TABLES_MAX;
  const text = String(raw).trim().toLowerCase();
  if (text === '' || text === 'unlimited') return QUALIFIER_OVERFLOW_TABLES_MAX;
  const n = Number(text);
  if (!Number.isFinite(n)) return QUALIFIER_OVERFLOW_TABLES_MAX;
  return Math.max(0, Math.floor(n));
}

/** The cap as JSON can carry it: a number, or 'unlimited' for no cap (JSON has no Infinity). */
export function qualifierOverflowCapLabel(cap: number): number | 'unlimited' {
  return Number.isFinite(cap) ? cap : 'unlimited';
}

/**
 * Review fix-up (2026-10-22) — the cap an operator asks for WHILE THE SERVER
 * RUNS (POST /api/qualifiers/overflow {max}). Stricter than the env read: a
 * missing / blank / non-numeric value is refused (null → 400, nothing changes)
 * instead of quietly meaning the default. A number (or numeric string) is
 * floored, at least 0, no upper clamp (2026-10-23, owner: no cap); 0 = OFF;
 * the string "unlimited" = no cap.
 */
export function parseQualifierOverflowCapUpdate(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const text = String(raw).trim().toLowerCase();
  if (text === 'unlimited') return Infinity;
  if (text === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

/**
 * 2026-10-23 (qualifier lifecycle S4, owner 2026-10-22: "open the rooms 10
 * minutes before game start so people can join and then start the game on
 * time") — EARLY ROOMS. This many minutes before the start, the tables are
 * created and every registrant who is online is SEATED (more join as they come
 * online), but the tournament is held ('prestart' pause): no card and no blind
 * clock until the scheduled start second, when the no-shows are released and
 * refunded exactly as before and every table is dealt at once (index.ts
 * openQualifierTablesEarly / runPreStartDeal). Railway env
 * QUALIFIER_TABLES_OPEN_BEFORE_MIN sets it at boot (clamped 0..30, garbage →
 * 10); **0 = OFF** = the 11:00 start of before S4. While the server runs:
 * POST /api/qualifiers/tables-open {minutes} (X-Internal-Token; a restart
 * cancels a running qualifier, so never change the env during an event).
 * Owner-correctable here.
 */
export const QUALIFIER_TABLES_OPEN_BEFORE_MIN = 10;
const QUALIFIER_TABLES_OPEN_BEFORE_HARD_MAX = 30;

/** The early-rooms lead (minutes) from the env value: unset / blank / not a number → 10; else floored and clamped to 0..30 (0 = off). */
export function qualifierTablesOpenBeforeMin(raw: string | undefined): number {
  if (raw === undefined || raw === null) return QUALIFIER_TABLES_OPEN_BEFORE_MIN;
  const text = String(raw).trim();
  if (text === '') return QUALIFIER_TABLES_OPEN_BEFORE_MIN;
  const n = Number(text);
  if (!Number.isFinite(n)) return QUALIFIER_TABLES_OPEN_BEFORE_MIN;
  return Math.min(QUALIFIER_TABLES_OPEN_BEFORE_HARD_MAX, Math.max(0, Math.floor(n)));
}

/**
 * S4 — the lead an operator asks for WHILE THE SERVER RUNS (POST
 * /api/qualifiers/tables-open {minutes}). Stricter than the env read: a missing
 * / blank / non-numeric value is refused (null → 400, nothing changes) instead
 * of quietly meaning 10. A number (or numeric string) is floored and clamped to
 * 0..30 like the env value; 0 = OFF.
 */
export function parseQualifierTablesOpenUpdate(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const text = String(raw).trim();
  if (text === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  return qualifierTablesOpenBeforeMin(text);
}

/**
 * 2026-10-22 — the re-entries a busted (or still-playing) entrant may still
 * make: his unused credits of the tier (`creditsHeld`, each re-entry consumes
 * one), within the cap if one is set (`cap - used`). null = not known (the
 * credit list was never read and there is no cap) — the lobby then relies on
 * the player's qualifications.
 */
export function qualifierReEntriesLeft(creditsHeld: number | null, cap: number | null | undefined, used: number): number | null {
  const capLeft = cap === null || cap === undefined || !Number.isFinite(cap) ? null : Math.max(0, Math.floor(cap) - Math.max(0, Math.floor(used || 0)));
  const held = creditsHeld === null || !Number.isFinite(creditsHeld) ? null : Math.max(0, Math.floor(creditsHeld));
  if (held === null) return capLeft;
  return capLeft === null ? held : Math.min(capLeft, held);
}

/**
 * 2026-11-21 (Online League) — `type` (the event's qualifierType): its own windows
 * (qualifierEventConfig). No type / any qualifier type = today's 3 h / 3 h, byte for
 * byte; 'online_league' = sign-up 3 h before (3:00 PM), closes 60 min after (7:00 PM).
 */
export function qualifierWindows(scheduledAt: number, type?: unknown): { signupOpensAt: number; signupClosesAt: number; lateRegUntil: number } {
  const cfg = qualifierEventConfig(type);
  return {
    signupOpensAt: scheduledAt - cfg.signupOpensBeforeMs,
    signupClosesAt: scheduledAt + cfg.lateRegMs,
    lateRegUntil: scheduledAt + cfg.lateRegMs,
  };
}

export type QualifierPhase = 'pending' | 'running' | 'finished';
export type QualifierStatus = 'scheduled' | 'registering' | 'running' | 'finished';

/** C3 status: before signup opens 'scheduled'; then 'registering' until it starts; 'running'; 'finished' (incl. cancelled). 2026-11-21 — `type`: its sign-up window. */
export function qualifierStatusOf(phase: QualifierPhase, scheduledAt: number, now: number, type?: unknown): QualifierStatus {
  if (phase === 'finished') return 'finished';
  if (phase === 'running') return 'running';
  return now < qualifierWindows(scheduledAt, type).signupOpensAt ? 'scheduled' : 'registering';
}

/** Championship seats the master awards from a finish (its recordQualifierResults rules). */
export function seatsForTopOf(type: string): number {
  if (type === 'weekly' || type === 'console_weekly') return 3;
  if (type === 'monthly' || type === 'console_monthly') return 6;
  if (type === 'toc') return 1;
  return 0;
}

/**
 * The structure the server RUNS (C3 `structure`): the lobby's advertised 15
 * levels (25/50 … 3000/6000, designed for a 50,000 stack), scaled to the real
 * starting stack, then continued until one big blind is four starting stacks —
 * a qualifier always ends (the blind clock stops at the LAST level).
 * 2026-10-20 (owner: "about 4-5 hours") — 12-minute levels (were 20: 6-9
 * hours). A field of 20-150 reaches its last few levels in roughly 4-5 hours.
 */
export const QUALIFIER_BASE_STACK = 50_000;
const ADVERTISED: Array<[number, number, number]> = [
  [25, 50, 0], [50, 100, 0], [75, 150, 25], [100, 200, 25], [150, 300, 50], [200, 400, 50], [300, 600, 75],
  [400, 800, 100], [500, 1000, 100], [600, 1200, 200], [800, 1600, 200], [1000, 2000, 300], [1500, 3000, 500],
  [2000, 4000, 500], [3000, 6000, 1000],
];
const CONTINUATION: Array<[number, number, number]> = [
  [4000, 8000, 1000], [5000, 10000, 1500], [6000, 12000, 2000], [8000, 16000, 2000], [10000, 20000, 3000],
  [15000, 30000, 5000], [20000, 40000, 5000], [30000, 60000, 10000], [50000, 100000, 10000],
  [75000, 150000, 25000], [100000, 200000, 25000],
];
export const QUALIFIER_LEVEL_MINUTES = 12;

/**
 * 2026-10-23 (qualifier lifecycle S3, owner: "take breaks") — a 5-minute break
 * after every 5th level (the usual live-room rhythm: about one an hour). With
 * 12-minute levels from 11:00 the breaks fall at 12:00, 1:05, 2:10, 3:15 and
 * 4:20 MT; never after the last level. The engine runs it (TournamentManager
 * `config.breaks`); the lobby shows it (`structure.breaks`, additive). Runtime
 * switch: POST /api/qualifiers/breaks {on} (index.ts); Railway env
 * QUALIFIER_BREAKS=0 turns it off at boot. Owner-correctable here.
 */
export const QUALIFIER_BREAK_EVERY_LEVELS = 5;
export const QUALIFIER_BREAK_MINUTES = 5;

/** 2026-11-21 — the two event configs (qualifierEventConfig): every qualifier type, and the Online League. */
const STANDARD_QUALIFIER_EVENT_CONFIG: Readonly<QualifierEventConfig> = Object.freeze({
  kind: 'qualifier',
  requiresQualifierCredit: true,
  maxReEntries: QUALIFIER_MAX_REENTRIES,
  signupOpensBeforeMs: QUALIFIER_SIGNUP_OPENS_BEFORE_MS,
  lateRegMs: QUALIFIER_LATE_REG_MS,
  levelMinutes: QUALIFIER_LEVEL_MINUTES,
  tournamentName: 'Qualifier Tournament',
  tableLabel: 'Qualifier Table',
  noun: 'qualifier',
});
const ONLINE_LEAGUE_EVENT_CONFIG: Readonly<QualifierEventConfig> = Object.freeze({
  kind: 'league',
  requiresQualifierCredit: false,
  maxReEntries: ONLINE_LEAGUE_MAX_REENTRIES,
  signupOpensBeforeMs: ONLINE_LEAGUE_SIGNUP_OPENS_BEFORE_MS,
  lateRegMs: ONLINE_LEAGUE_LATE_REG_MS,
  levelMinutes: ONLINE_LEAGUE_LEVEL_MINUTES,
  tournamentName: 'Online League',
  tableLabel: 'Online League Table',
  noun: 'Online League game',
});

/** A level length as the structure uses it: a finite number > 0, else the qualifier's 12 minutes. */
function levelMinutesOf(levelMinutes: unknown): number {
  return typeof levelMinutes === 'number' && Number.isFinite(levelMinutes) && levelMinutes > 0 ? levelMinutes : QUALIFIER_LEVEL_MINUTES;
}

/** 2026-11-21 — `levelMinutes`: the event's level length (qualifierEventConfig; the Online League's 10). Default = today's 12. */
export function qualifierStructure(startingStack: number = QUALIFIER_BASE_STACK, levelMinutes: number = QUALIFIER_LEVEL_MINUTES): {
  startingStack: number;
  levels: Array<{ sb: number; bb: number; ante: number; minutes: number }>;
  breaks: { everyLevels: number; minutes: number };
} {
  const stack = Number.isFinite(startingStack) && startingStack > 0 ? Math.floor(startingStack) : QUALIFIER_BASE_STACK;
  const k = stack / QUALIFIER_BASE_STACK;
  const scale = (n: number) => (n <= 0 ? 0 : Math.max(1, Math.round(n * k)));
  const minutes = levelMinutesOf(levelMinutes);
  const levels = [...ADVERTISED, ...CONTINUATION].map(([sb, bb, ante]) => {
    const s = scale(sb);
    return { sb: s, bb: Math.max(s * 2, scale(bb)), ante: scale(ante), minutes };
  });
  return { startingStack: stack, levels, breaks: { everyLevels: QUALIFIER_BREAK_EVERY_LEVELS, minutes: QUALIFIER_BREAK_MINUTES } };
}

/**
 * S3 — the RIG-ONLY time scale (env QUALIFIER_TEST_TIME_SCALE): the engine's
 * level durations and break length are divided by it so a local rig can play
 * a 12-minute level in 12 s. ALWAYS 1 in production: NODE_ENV=production, or
 * ANY Railway runtime variable set (Railway's nixpacks build does NOT set
 * NODE_ENV — authManager.ts JWT guard — so a NODE_ENV-only test would leave the
 * knob live on Railway). Otherwise the value floored and clamped to 1..120;
 * unset / blank / not a number → 1. The lobby's advertised 12-minute levels
 * never change; /api/health r2Play.qualifiers.testTimeScale shows it.
 */
const RAILWAY_RUNTIME_VARS = [
  'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_ENVIRONMENT_ID',
  'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_DEPLOYMENT_ID',
];
export function qualifierTestTimeScale(env: Record<string, string | undefined> = process.env): number {
  if (!env) return 1;
  if (env.NODE_ENV === 'production') return 1;
  for (const k of RAILWAY_RUNTIME_VARS) if (env[k]) return 1;
  const raw = env.QUALIFIER_TEST_TIME_SCALE;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 1;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) return 1;
  return Math.min(120, Math.max(1, Math.floor(n)));
}

/** A time scale as the engine uses it: a finite number >= 1, else 1. */
function engineTimeScale(timeScale: unknown): number {
  return typeof timeScale === 'number' && Number.isFinite(timeScale) && timeScale >= 1 ? timeScale : 1;
}

/**
 * The same structure as TournamentManager BlindLevels (duration in seconds).
 * S3 — `timeScale` (the rig knob, qualifierTestTimeScale; 1 = real time)
 * divides the duration (at least 1 s). Production always passes 1.
 */
export function qualifierBlindLevels(startingStack: number = QUALIFIER_BASE_STACK, timeScale: number = 1, levelMinutes: number = QUALIFIER_LEVEL_MINUTES): Array<{ sb: number; bb: number; ante: number; duration: number }> {
  const k = engineTimeScale(timeScale);
  // 2026-11-21 — `levelMinutes`: the event's level length (the Online League's 10; default today's 12).
  return qualifierStructure(startingStack, levelMinutes).levels.map((l) => ({ sb: l.sb, bb: l.bb, ante: l.ante, duration: Math.max(1, Math.round((l.minutes * 60) / k)) }));
}

/** S3 — the engine's break schedule (TournamentManager `config.breaks`): every 5th level, 5 minutes (divided by the rig's time scale, at least 1 s). */
export function qualifierBreakConfig(timeScale: number = 1): { everyLevels: number; seconds: number } {
  const k = engineTimeScale(timeScale);
  return { everyLevels: QUALIFIER_BREAK_EVERY_LEVELS, seconds: Math.max(1, Math.round((QUALIFIER_BREAK_MINUTES * 60) / k)) };
}

/**
 * 2026-10-24 (owner 2026-10-23: "Build it for Sunday") — HAND-FOR-HAND at the
 * qualifier's SEAT BUBBLE (index.ts, the hand-for-hand block of the rebalance
 * helpers). When the last player out of the seats is about to bust, every table
 * plays ONE hand at a time and waits for the others between hands, so nobody can
 * stall into a seat; players busted in the SAME such hand (at one table or
 * several) are placed by their stack at the START of that hand.
 *
 * Engages only when ALL hold (handForHandApplies): the late registration is
 * SETTLED (now > lateRegUntil; or late entry already closed early; or — owner
 * 2026-12-06 — the early close is ARMED: from 1:00 PM the bust from 11 to 10
 * closes late entry inside that same elimination, so the 11th place is final
 * even while late entry is still open at 11);
 * two or more tables are in play; alive === seatsForTop + 1 (the event's seat
 * package: Sunday's top 10 → 11 alive); and the field does not fit one table
 * (alive > QUALIFIER_TABLE_SEATS — Rule 1 merges a field of 9 or fewer onto
 * the final table). The weekly default (top 3) and the monthly (top 6) never
 * engage. It ends the moment alive <= seatsForTop or one table is left.
 * The WATCHDOG (QUALIFIER_HAND_FOR_HAND_WATCHDOG_MS) releases every held table
 * when a round has not settled in time — fail OPEN; never during a break or a
 * director pause. Review fix-up: a round still MAKING PROGRESS at that point (a
 * slow hand: 20 s per decision, players tanking at the bubble) is given more
 * time, every table checked for progress, until QUALIFIER_HAND_FOR_HAND_HARD_CAP_MS;
 * a table with no progress for QUALIFIER_HAND_FOR_HAND_STALL_MS fails it open
 * at once. Railway env QUALIFIER_HAND_FOR_HAND at boot ('0' = off, unset
 * = on); while the server runs: POST /api/qualifiers/hand-for-hand {on}
 * (X-Internal-Token). Owner-correctable here.
 */
export const QUALIFIER_HAND_FOR_HAND_WATCHDOG_MS = 240_000;
export const QUALIFIER_HAND_FOR_HAND_MIN_WATCHDOG_MS = 5_000;
/**
 * Review fix-up (2026-10-24) — the watchdog's HARD cap from a round's start
 * (paused time never counts): a round still making progress after the 4-minute
 * watchdog keeps its tables held, but never past this. 10 minutes = 30 decisions
 * on the full 20 s clock (owner 2026-12-27; a worst-case hand is about 15) plus
 * slack. The end-of-hand window (at most 12.2 s) runs after a table's hand has
 * settled: it never counts as a table without progress.
 */
export const QUALIFIER_HAND_FOR_HAND_HARD_CAP_MS = 600_000;
/**
 * Review fix-up (2026-10-24) — a table of an unsettled round with NO progress
 * (no action, street, hand, bust check or hand-state change) for this long is
 * STALLED and fails the round open. Never scaled by the rig: the turn clock
 * (20 s + 15 s grace) and the wedge watchdog (~20-25 s, sampled every 15 s) that
 * bound a legitimate pause between two actions are not scaled either.
 */
export const QUALIFIER_HAND_FOR_HAND_STALL_MS = 90_000;
/** The seats of a qualifier table (TournamentManager.checkRebalance's own 9). */
export const QUALIFIER_TABLE_SEATS = 9;

/** The hand-for-hand switch at boot from env QUALIFIER_HAND_FOR_HAND: '0' = OFF, unset / anything else = ON (the QUALIFIER_TABLE_BALANCE pattern). */
export function qualifierHandForHandOnAtBoot(raw: string | undefined): boolean {
  return raw !== '0';
}

/**
 * The watchdog's length: 4 minutes, divided by the RIG time scale
 * (qualifierTestTimeScale — always 1 on Railway / NODE_ENV=production), never
 * under 5 s. Garbage → 4 minutes.
 */
export function qualifierHandForHandWatchdogMs(timeScale: number = 1): number {
  return Math.max(QUALIFIER_HAND_FOR_HAND_MIN_WATCHDOG_MS, Math.round(QUALIFIER_HAND_FOR_HAND_WATCHDOG_MS / engineTimeScale(timeScale)));
}

/**
 * The hard cap's length: 10 minutes, divided by the RIG time scale like the
 * watchdog (always 1 in production), never under the watchdog itself. Garbage →
 * 10 minutes.
 */
export function qualifierHandForHandHardCapMs(timeScale: number = 1): number {
  return Math.max(qualifierHandForHandWatchdogMs(timeScale), Math.round(QUALIFIER_HAND_FOR_HAND_HARD_CAP_MS / engineTimeScale(timeScale)));
}

/**
 * Does hand-for-hand apply right now? Pure; every input must be a real number (an event with no scheduled time never engages).
 * 2026-10-24 — `lateRegClosed`: late entry has CLOSED EARLY (TournamentManager
 * .lateEntryClosedAtBubble; since 2026-12-06 that happens at seatsForTop left, past the bubble).
 * "Late registration settled" is that OR now > lateRegUntil (2:00 PM) OR `lateRegCloseArmed`.
 * Only a real `true` counts; `now` must still be a real number.
 * 2026-12-06 (owner: "Late entry shouldn't close until atleast 1pm and after that when it reach
 * 10 players") — `lateRegCloseArmed`: the event's early close is ARMED (TournamentManager
 * .lateEntryCloseArmed: it has a close rule and now >= its notBefore, 1:00 PM). Then the bust
 * from seatsForTop + 1 to seatsForTop closes late entry in the same synchronous elimination,
 * so hand-for-hand may run at the bubble while late entry is still open: a late entry or
 * re-entry that lifts the field above the bubble ends it at the next settle ('not_bubble') and
 * it re-engages at the next bubble. Before 1:00 PM it never engages inside the window. Only a
 * real `true` counts.
 */
export function handForHandApplies(o: {
  now: number; lateRegUntil: number; alive: number; seatsForTop: number; tablesInPlay: number; lateRegClosed?: boolean; lateRegCloseArmed?: boolean;
}): boolean {
  if (!o || typeof o !== 'object') return false;
  const { now, lateRegUntil, alive, seatsForTop, tablesInPlay } = o;
  if (!Number.isFinite(now)) return false;
  const closedByClock = Number.isFinite(lateRegUntil) && now > lateRegUntil;
  if (!(o.lateRegClosed === true || o.lateRegCloseArmed === true || closedByClock)) return false;
  if (!Number.isFinite(tablesInPlay) || tablesInPlay < 2) return false;
  if (!Number.isInteger(seatsForTop) || seatsForTop < 1) return false;
  if (!Number.isInteger(alive) || alive !== seatsForTop + 1) return false;
  return alive > QUALIFIER_TABLE_SEATS;
}

/** What every table room is told when hand-for-hand starts (the existing 'serverAnnouncement' toast; ASCII, <= 200 chars). */
export function qualifierHandForHandOnText(alive: number, seatsForTop: number): string {
  return `Hand-for-hand: ${alive} players left and the top ${seatsForTop} win seats. Every table now plays one hand at a time; your table waits for the others between hands.`;
}
/** The table clock's banner while hand-for-hand is on (tournamentClock.handForHandText). */
export const QUALIFIER_HAND_FOR_HAND_TEXT = 'Hand-for-hand: waiting for the other tables to finish their hand';
/** What every table room is told when hand-for-hand ends. */
export const QUALIFIER_HAND_FOR_HAND_OFF_TEXT = 'Hand-for-hand is over: normal play resumes.';

/**
 * 2026-12-08 (owner's pick, verbatim: "Show 'hand-for-hand on' the first time only. Later on/off
 * flips update the table banner without a pop-up message.") — the end reasons that are a FLIP,
 * never a pop-up: 'not_bubble' (a late entry / re-entry lifted the field back above the bubble,
 * between 1:00 PM and the early close; it re-engages at the next bubble) and 'late_reg_open' (the
 * director's switch held late entry open). The table's state still flips on every one of them:
 * the gameState's tournamentClock.handForHand / handForHandText (the table banner) and the
 * /broadcast program's handForHand are built from the engaged state, never from a notice.
 */
export const QUALIFIER_HAND_FOR_HAND_QUIET_END_REASONS: readonly string[] = Object.freeze(['not_bubble', 'late_reg_open']);

/**
 * 2026-12-08 (owner's pick above) — does this hand-for-hand change POP UP (the rooms'
 * 'serverAnnouncement' toast, kind 'hand_for_hand')? `told` = what this tournament's rooms were
 * already shown (index.ts keeps it per tournament, dropped with the tournament).
 *  - ON: only the FIRST time per tournament; every later engage is quiet (the banner says it).
 *  - OFF for a flip reason (QUALIFIER_HAND_FOR_HAND_QUIET_END_REASONS): never.
 *  - OFF because the bubble BURST ('bubble_burst' = the seats are decided): ALWAYS (review fix S1,
 *    2026-12-08). An earlier real end that already popped "over" (a burst the director's reopen
 *    undid, a watchdog / switch_off end the operator re-armed) never silences the burst that
 *    really decides the seats. It cannot flicker: hand-for-hand engages again after a burst only
 *    once someone acts (the director reopens late entry: it never engages while he holds it
 *    open; or the operator re-arms a tripped event), and each burst is a real "seats decided".
 *  - OFF for any other real end ('one_table', or an operator / fail-open end: 'switch_off',
 *    'watchdog', 'error'): the first OFF per tournament pops; a later one is quiet.
 * The OFF message is ONE text for every reason (QUALIFIER_HAND_FOR_HAND_OFF_TEXT), so no client
 * could tell a flip from the real end: the server decides here, by reason. Pure, never throws.
 */
export function handForHandNoticePops(told: { on?: boolean; off?: boolean } | null | undefined, on: boolean, reason?: string | null): boolean {
  const t = told && typeof told === 'object' ? told : null;
  if (on === true) return !(t && t.on === true);
  if (typeof reason === 'string' && QUALIFIER_HAND_FOR_HAND_QUIET_END_REASONS.includes(reason)) return false;
  // Review fix S1 (2026-12-08) — the burst that decides the seats always says so.
  if (reason === 'bubble_burst') return true;
  return !(t && t.off === true);
}

/**
 * 2026-12-06 (owner, verbatim: "Late entry shouldn't close until atleast 1pm and after
 * that when it reach 10 players") — THE EARLY LATE-ENTRY CLOSE. Late entry AND re-entry
 * close at 2:00 PM MT (QUALIFIER_LATE_REG_MS) or EARLIER, but never before `notBefore`
 * = the event's scheduledAt + QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS (11:00 AM start →
 * 1:00 PM MT), and then only once the field is down to `closeAtAlive` = seatsForTop
 * (the last seat place of the live seat package: Sunday's top 10 → 10 players left).
 * From notBefore it closes at the first elimination that leaves seatsForTop or fewer,
 * or — for a field already that small at 1:00 PM — at the 1:00 PM tick / the next
 * entry attempt; only for a field that PLAYED above seatsForTop (a field that never
 * went above it stays open until 2:00 PM). Once closed the automatic rules never reopen
 * it; only the director's late-entry switch can (2026-12-06, QUALIFIER_LATE_REG_SWITCH_MAX_MS
 * below: 'open' reopens it and holds it open, 'auto' applies this rule again). (History:
 * 2026-10-24 "Fix both" closed it at seatsForTop + 1 at any time inside the window;
 * the 2026-12-06 weekly closed at 11:10 AM on its first knockout, 12 → 11.)
 * TournamentManager applies it (lateEntryBubbleOf = index.ts qualifierLateEntryBubbleOf,
 * which answers this rule). Owner-correctable here.
 */
export const QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS = 2 * 60 * 60 * 1000;

/**
 * The early close rule of an event (see QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS), or
 * null = it has none (it closes at its late window's end only): no real scheduled
 * time, fewer than 2 seat places (the TOC's 1: "1 left" is the finish), or a notBefore
 * that is not before the late window's end — an Online League night (late entry until
 * 1 hour after its start, notBefore 2 hours after) never has one. `openUntil` = the
 * event's lateRegUntil (qualifierWindows). Pure.
 * Review note (2026-12-06): before this rule a 1-seat event (the TOC) closed at 2 left
 * (seatsForTop + 1); now it has no early close. Moot online today: the master gives a TOC
 * no scheduled time (poker-api qualifiers.js computeScheduledAt returns null for 'toc')
 * and parseMasterSchedule drops an entry without one, so no TOC reaches this server.
 */
export function qualifierLateRegCloseRule(scheduledAt: number, type: unknown, seatsForTop: number): { closeAtAlive: number; notBefore: number; openUntil: number } | null {
  if (typeof scheduledAt !== 'number' || !Number.isFinite(scheduledAt)) return null;
  if (!Number.isInteger(seatsForTop) || seatsForTop < 2) return null;
  const openUntil = qualifierWindows(scheduledAt, type).lateRegUntil;
  const notBefore = scheduledAt + QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS;
  if (!(notBefore < openUntil)) return null;
  return { closeAtAlive: seatsForTop, notBefore, openUntil };
}

/**
 * The refusal of a late entry / re-entry after the early close (qualifierRegistrationResult
 * `registration_closed`, reason 'seat_bubble' — the code clients key on is kept). True by the
 * rule: it closes only at seatsForTop (the LAST place that wins a seat) or fewer left, and the
 * field only shrinks after it, so every player left finishes inside the seat-winning places.
 * Review fix-up (2026-12-06) — it says PLACES, not "every player left wins a seat": the master
 * does not guarantee each of those players a seat (the 10-seat yearly cap and a suspended
 * finisher pass a place's seat down — poker-api championshipCap.awardSeatPackageWithPassdown —
 * and a sparse package can have a place inside its range that wins 0).
 */
export const QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT = 'Late entry and re-entry are closed: the field is down to the seat-winning places.';
/** What every table room of the event is told at the close (the existing 'serverAnnouncement' toast, kind 'late_reg_closed'). */
export function qualifierLateRegClosedText(alive: number, seatsForTop: number): string {
  return `Late entry and re-entry are now closed: ${alive} players are left and the top ${seatsForTop} win seats.`;
}

/**
 * 2026-12-06 (owner, Sun ~11:40 AM MT, verbatim: "Also need a switch to open registration
 * without restarting the server") — the tournament director's LATE-ENTRY SWITCH (index.ts
 * GET / POST /api/qualifiers/late-reg, X-Internal-Token; the master's site-admin route
 * /admin/qualifiers/late-reg proxies it). Three modes, per running qualifier, in memory:
 *  - 'open': late entry AND re-entry open NOW, whatever closed them (the early close at the
 *    seat-winning places, an earlier director close, or the clock when a later `until` is
 *    given); while held open the automatic early close never fires and hand-for-hand never
 *    runs. Open until `until` when given, else the normal close (lateRegUntil, 2:00 PM MT).
 *    `until` may be at most QUALIFIER_LATE_REG_SWITCH_MAX_MS after the start (5:00 PM MT for
 *    an 11:00 AM start): it becomes the ONE effective late-window end every gate reads.
 *  - 'closed': closed NOW (reason 'director') until 'open' or 'auto'.
 *  - 'auto': the switch cleared (any extension too) and the normal rules applied at once.
 * Owner-correctable here.
 */
export const QUALIFIER_LATE_REG_SWITCH_MAX_MS = 6 * 60 * 60 * 1000;

/** The Denver wall clock of `ms` as "2:00 PM" — plain ASCII (Intl's en-US time can carry a narrow no-break space). */
export function denverClockText(ms: number): string {
  const p = denverParts(ms);
  const h12 = p.hh % 12 === 0 ? 12 : p.hh % 12;
  return `${h12}:${String(p.mm).padStart(2, '0')} ${p.hh < 12 ? 'AM' : 'PM'}`;
}

/** Every table room of the event, when the director's switch REOPENS late entry ('serverAnnouncement' kind 'late_reg_reopened'); `untilMs` = the effective end. */
export function qualifierLateRegReopenedText(untilMs: number): string {
  return `Late entry and re-entry are open again until ${denverClockText(untilMs)} MT.`;
}
/**
 * 2026-12-08 (owner's pick: a late entry the director holds open or extends before it ever
 * closed reads "extended", never "reopened") — every table room of the event, when the switch
 * moves the END of a late entry the rooms last heard was OPEN ('serverAnnouncement' kind
 * 'late_reg_reopened' with `extended: true`): "Late entry and re-entry are extended until
 * 3:00 PM MT." An end moved EARLIER than `previousUntilMs` (only an API call with an earlier
 * `until` does that; the admin panel sends an `until` only after the normal close) is not an
 * extension: "Late entry and re-entry now close at 1:20 PM MT." "Open again"
 * (qualifierLateRegReopenedText) stays for a real reopen after a close (any close reason).
 */
export function qualifierLateRegExtendedText(untilMs: number, previousUntilMs?: number | null): string {
  const at = denverClockText(untilMs);
  if (typeof previousUntilMs === 'number' && Number.isFinite(previousUntilMs) && untilMs < previousUntilMs) {
    return `Late entry and re-entry now close at ${at} MT.`;
  }
  return `Late entry and re-entry are extended until ${at} MT.`;
}
/** Every table room of the event, when the director's switch CLOSES late entry (the existing kind 'late_reg_closed'). */
export const QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT = 'Late entry and re-entry are now closed by the tournament director.';
/** A late entry / re-entry refused while the director holds it closed (registration_closed, reason 'director') — the .online card's own sentence. */
export const QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT = 'Late entry and re-entry were closed by the tournament director.';
/**
 * 2026-12-06 review fix (S-SRV-3) — every table room of the event, when the switch's 'auto'
 * ENDS an extension after the normal close (late entry was open, held past `normalUntilMs`,
 * and is closed by the clock at once: lateRegClosedReason 'time'; kind 'late_reg_closed').
 * The rooms had been told "open again until H:MM PM MT", so they are told it ended. The
 * extension simply running out at its own `until` stays silent, as the 2:00 PM close always has.
 */
export function qualifierLateRegClosedTimeText(normalUntilMs: number): string {
  return `Late entry and re-entry are now closed: it is past the normal ${denverClockText(normalUntilMs)} MT close.`;
}

/** An ISO-8601 date-time WITH a time zone ('Z' or +hh:mm): a director's `until` never depends on a machine's local zone. */
const LATE_REG_UNTIL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/**
 * The switch's `until` (POST /api/qualifiers/late-reg): absent (undefined / null / '') →
 * {ok: true, until: null}; an ISO date-time with a zone → {ok: true, until: ms}; anything
 * else → {ok: false}. Range checks (later than now, at most 6 h after the start) are the
 * caller's. Pure.
 */
export function parseQualifierLateRegUntil(raw: unknown): { ok: true; until: number | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, until: null };
  if (typeof raw !== 'string') return { ok: false };
  const s = raw.trim();
  if (!LATE_REG_UNTIL_ISO.test(s)) return { ok: false };
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? { ok: true, until: ms } : { ok: false };
}

/** Who used the switch (logs / audit / the status's override.by): printable ASCII only, trimmed, at most 80 characters; null when nothing is left. Pure. */
export function cleanQualifierLateRegBy(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 80).trim();
  return s ? s : null;
}

/**
 * 2026-10-24 (owner 2026-10-23: "Turn all off") — NO HELP TOOLS at a qualifier
 * table (training data, AI coach, session recap, coach whispers, table
 * commentary). The refusal's words (code `help_tools_off_qualifier`); the same
 * sentence poker-3d shows in its table menu (utils/qualifierHelpTools.js).
 */
export const QUALIFIER_HELP_TOOLS_OFF_TEXT = 'Help tools are off in qualifier tournaments.';
