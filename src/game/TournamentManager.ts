import { v4 as uuidv4 } from 'uuid';
import {
  FinishedStandingsStore, FinishedStandingsRecord, FinishedStandingsPersistence, registrantNamesOf, keptCardOf,
  keptFinishedItemOf, rosterHasAccount, standingsPlaceOf, qualifierCardKey, StandingsRow,
} from './lobbyLists';
import {
  addStacksAndTables, chipsStillIn, EventSeats, eventSeatsOf, keptRowIndexOf, LastSeen, LiveStandingsRow, StandingsAnswer, StandingsEvent,
  StandingsViewer,
} from './liveStandings';

export interface BlindLevel {
  sb: number;
  bb: number;
  ante: number;
  duration: number; // seconds
}

export interface TournamentConfig {
  tournamentId: string;
  name: string;
  buyIn: number;
  prizePool: number;
  maxPlayers: number;
  startInterval: number; // ms between auto-starts (0 = manual)
  blindLevels: BlindLevel[];
  isBounty?: boolean; // bounty tournament — earn chips for eliminating players
  bountyAmount?: number; // chips awarded per knockout
  startingChips?: number; // 2026-07-07 gap-fill [14] — custom starting stack (default 1000)
  /**
   * R2 (2026-10-11, P3) — an on-demand tournament starts at this many
   * registrants (clamped to 2..maxPlayers). Unset (every template): min(4, max)
   * as before. A custom tournament defaults to its maxPlayers (starts when
   * full) unless the director set one — it used to start at 4 whatever its max.
   */
  minPlayers?: number;
  /**
   * R2 (TOURNEY-14) — a CLUB tournament: listed only to its own entrants
   * (getTournamentList) and never open to registerTournament (its members are
   * entered by the club start, their buy-ins already paid to the club).
   */
  unlisted?: boolean;
  /**
   * 2026-10-23 (qualifier lifecycle S3, owner: "take breaks") — a SCHEDULED
   * break of `seconds` after every `everyLevels`-th level (never after the last
   * one). Only the online qualifiers set it (index.ts startQualifierTournament);
   * every other tournament runs its levels back to back, as before.
   */
  breaks?: TournamentBreaks;
  /**
   * 2026-10-24 (Sit & Go fix-all F9) — born from a lobby TEMPLATE
   * (createTemplateTournaments / a template's re-creation). Only these are
   * re-created (one registering instance per template); a custom, club or
   * qualifier event never is, whatever its name.
   */
  fromTemplate?: boolean;
  /**
   * 2026-11-26 (lobby-lists review fix, finding 5) — the qualifier event type
   * this engine tournament plays ('weekly', 'monthly', 'online_league', …):
   * set only by index.ts startQualifierTournament. Its finished roster's card
   * is then `qualifier:<type>` (lobbyLists.qualifierCardKey), which the kept
   * rosters' size bound evicts LAST. Nothing else reads it.
   */
  qualifierType?: string;
}

/** S3 — the break schedule: `seconds` of break after every `everyLevels`-th level. */
export interface TournamentBreaks {
  everyLevels: number;
  seconds: number;
}

/** S3 — why a running tournament's clock is stopped (null = not paused). */
export type TournamentPauseReason = 'director' | 'break' | 'prestart';

/**
 * S3 — the level clock as the tables show it (getLevelClock). `remainingMs` is
 * live while the clock runs, frozen while paused (null on a break: the level is
 * over and the next one starts with its full time).
 */
export interface TournamentLevelClock {
  level: number;
  levels: number;
  durationSec: number;
  levelEndsAt: number | null;
  remainingMs: number | null;
  paused: boolean;
  pauseReason: TournamentPauseReason | null;
  breakUntil: number | null;
  sb: number;
  bb: number;
  ante: number;
  next: { sb: number; bb: number; ante: number } | null;
  entries: number;
  alive: number;
}

export interface TournamentPlayer {
  playerId: string;
  playerName: string;
  socketId: string;
  chips: number;
  eliminated: boolean;
  finishPosition: number;
  bounties: number; // number of players knocked out
  bountyEarnings: number; // total chips earned from bounties
  // 2026-06-11 tournament economy: wallet user id of a PAYING human entrant
  // (undefined for AI fill / unauthenticated). Prize credits on finish go to
  // this id; only entrants with a userId paid the entry fee and fund the pool.
  userId?: number;
  // 2026-10-10 (F4) — the MASTER account id the entrant registered with. A
  // QUALIFIER entrant has no local userId (startQualifierTournament registers
  // him by the qualifier registration's playerId); his identity is the master
  // id that registration holds (qualifierTournaments[].players[].masterPlayerId).
  // The hand-start play gate screens an ABSENT entrant by it. Never a payout key.
  masterUserId?: string;
  // 2026-10-09 — set by disqualifyPlayer (play gate: suspended mid-tournament).
  // A disqualified entrant is eliminated and is paid NO prize (his share stays
  // unpaid — never redistributed, never minted).
  disqualified?: boolean;
  /** R2 (C2) — this registration's own id (the lobby's `entryId`). */
  entryId?: string;
  registeredAt?: number;
  /**
   * R2 (P3) — busted in the SAME hand as other entrants with an EQUAL pre-hand
   * stack (markSimultaneousBustTie): they tie, and finishTournament splits the
   * prize money of their places equally between them (TDA). Was: ordered by
   * seat number.
   */
  tieGroup?: number;
  /**
   * 2026-10-24 (Sit & Go fix-all F15) — the login handle he registered with
   * (index.ts sets it after registerPlayer): every entry-fee audit row (deduct,
   * unregister, stall-cancel, restart refund) names him by it. Identity only.
   */
  login?: string;
  /**
   * 2026-11-25 (owner: "A tournament player can't sit out more than 30 hands
   * in a row"; 2026-12-31: 20 on an Online League night) — this ENTRY's run of
   * hands sat out in a row, counted by index.ts awayStreakAtHandEnd at each hand
   * end. Kept on the entry (not a table seat, a session or a reservation), so it
   * survives table moves, breaks, reconnects and reservations. Reset to 0 by a
   * voluntary action, I'm back and acting from sit-out (2026-12-31, an Online
   * League night: also by his tap on "Go to my table" and, once, by the first sign
   * of him since the start); a walk leaves it as it is. Cleared with the fields
   * below by a re-entry (clearAwayStreak). Server-side only, never sent as is.
   */
  sitOutHands?: number;
  /**
   * 2026-12-31 (owner: "gone for 20 straight hands") — an Online League night: how
   * often in THIS run his removal was put off because a page of his had just signed
   * in again (index.ts removeAwayLimitSeats 'playing'; 3 at most:
   * awayStreakHoldsUsed). Unset while the run is under the limit. Server-side only.
   */
  sitOutHolds?: number;
  /** The 3-hand warning went out in THIS run (once per run; reset with the count). */
  sitOutWarned?: boolean;
  /** `${tableId}:${handNumber}` of the last hand counted: one count per hand. */
  sitOutLastHand?: string;
  /**
   * 2026-11-26 (owner 2026-11-25: "A player who is seated before 6 and then
   * leaves before never played a hand so they should get the 1st hour to play a
   * hand") — this entrant has PLAYED A HAND in this event: a hand end where he
   * was dealt in at his live seat AND either took a voluntary action or a
   * session played his seat at that hand end (connected, not sitting out) with
   * no server act for his seat that hand (review fix 2026-11-26: HE played it,
   * never the server — a timeout fold with the tab open is not a played hand).
   * Set by index.ts awayStreakAtHandEnd; a sign-in / seat restore alone never
   * sets it. NEVER cleared: a re-entry keeps it (clearAwayStreak leaves it), so the
   * Online League's first hour (Tournament.leagueFirstHourUntil) is gone for
   * good once he played. Server-side only.
   */
  playedAHand?: boolean;
  /**
   * 2026-12-31 (owner: "they have to be gone from start time all the way to 1
   * hour past start - never playing 1 hand or they have to be gone for 20
   * straight hands") — an ONLINE LEAGUE night only: he was THERE at least once
   * after the start, so the end of the first hour alone never removes him any
   * more (index.ts awayStreakNoShowDue): only a run of 20 hands away does.
   * Set, once the night's first hour is marked (Tournament.leagueFirstHourUntil),
   * by a late entry or a re-entry (he was there to do it), an action, I'm back,
   * sitting back in, Sit Out, Back to Lobby, Show, a chat line or an emoji, "Go to
   * my table", and by a sign-in of his account on any device, seat or no seat; a
   * night dealt late marks whoever signed up or was online after 6:00 PM
   * (markLeagueFirstHour). The FIRST sign ends his run of hands away, once
   * (awayStreakSeen). NOT by a tab left open since before the start (his clock runs
   * out, nobody touches it), nor by being seated absent. Before it, somebody who
   * signed up late at 6:59 PM and missed two clocks was removed at 7:04 PM
   * (2026-12-30). NEVER cleared (a re-entry sets it). Server-side only.
   */
  seenSinceStart?: boolean;
  /** Set by the bust check that REMOVED him for sitting out: the elimination notices say why. */
  removedFor?: 'sat_out_limit';
  /** The hands in a row he was removed at (the notices' `handsSatOut`; a no-show: his real count). */
  removedSatOutHands?: number;
  /**
   * Review fix (2026-11-26) — removed as an Online League NO-SHOW: away from the
   * start until late entry closed (whatever his count; 2026-12-31: never there
   * since the start, seenSinceStart unset): the notices add `noShow: true`.
   */
  removedNoShow?: boolean;
}

/**
 * 2026-11-25 (owner) — a re-entry (or any un-elimination) starts a fresh entry:
 * no sat-out run, no warning, no removal reason. 2026-11-26 — `playedAHand` is
 * KEPT: a re-entrant who played a hand never gets the league's first hour back.
 * 2026-12-31 — `seenSinceStart` too (a re-entry sets it: he was there to do it).
 */
export function clearAwayStreak(p: TournamentPlayer): void {
  delete p.sitOutHands;
  delete p.sitOutHolds;
  delete p.sitOutWarned;
  delete p.sitOutLastHand;
  delete p.removedFor;
  delete p.removedSatOutHands;
  delete p.removedNoShow;
}

export type TournamentStatus = 'registering' | 'running' | 'finished' | 'cancelled';

export interface Tournament {
  config: TournamentConfig;
  status: TournamentStatus;
  players: TournamentPlayer[];
  currentBlindLevel: number;
  blindTimer: NodeJS.Timeout | null;
  nextStartTime: number; // timestamp
  createdAt: number; // timestamp registration opened (for the stalled-tournament sweep)
  tableId: string | null;
  tableIds: string[]; // multi-table: all active table IDs
  startedAt: number;
  eliminationOrder: string[]; // playerIds in elimination order
  turboMode: boolean; // fast AI actions for stress testing
  playerTableMap: Map<string, string>; // playerId → tableId mapping
  // 2026-06-11 tournament economy: the prize pool is FUNDED by collected
  // entry fees (sum of buyIn over paying human entrants), NOT the template
  // `prizePool` constant. Payouts are distributed from this — guaranteeing
  // Σpayouts ≤ Σcollected, so the tournament can never mint chips.
  collectedEntryFees: number;
  // 2026-07-07 gap-fill [15] — live director pause. When true, the blind clock
  // is stopped and tournament tables hold at the next hand boundary (never
  // mid-hand). Resuming re-arms the blind timer and re-kicks the tables.
  paused: boolean;
  /**
   * R2 (TOURNEY-5) — when the CURRENT field's first registrant registered
   * (null while nobody is registered). The stall clock of an on-demand buy-in
   * tournament runs from here: it used to run from `createdAt` (the template's
   * creation at boot), so the first registration more than 30 minutes after a
   * deploy was cancelled ~10 seconds later.
   */
  firstRegistrationAt: number | null;
  /** R2 — when it finished / was cancelled (finished non-template tournaments are pruned an hour later). */
  finishedAt: number | null;
  /**
   * 2026-10-23 (qualifier lifecycle S3, owner: "run the blinds and raise them,
   * take breaks") — the level clock. `levelEndsAt` = when the current level
   * ends (set every time the blind timer is armed; null while paused / on a
   * break). `levelRemainingMs` = what was left of the level when it was
   * paused (Resume arms exactly that — it used to restart the level at full
   * length). `pauseReason` = why `paused` is set: a director's pause, a
   * scheduled break, or the hold before the first deal ('prestart' — only a
   * 'prestart' resume ends it). `breakUntil` = when a running break ends.
   * `advanceOnResume` = the level is OVER (a break, or a director pause that
   * replaced one): the resume starts the NEXT level with its full time.
   */
  levelEndsAt: number | null;
  levelRemainingMs: number | null;
  pauseReason: TournamentPauseReason | null;
  breakUntil: number | null;
  advanceOnResume: boolean;
  /**
   * S3 — every entry made: the field at the start, plus each late entry and
   * each re-entry (minus a late entry undone). The average stack is
   * entries x the starting stack / alive.
   */
  entries: number;
  /**
   * Late entry AND re-entry CLOSED EARLY (null / absent = not closed that way; the
   * 2:00 PM close is index.ts's lateRegUntil). Owner 2026-12-06: never before 1:00 PM,
   * then at seatsForTop players left (see lateEntryBubbleOf). Set by eliminatePlayer in
   * the same synchronous call that lowered the alive count, or — a field already that
   * small at 1:00 PM — by closeLateEntryIfDue (the 1:00 PM tick, any read of
   * lateEntryClosedAtBubble, the top of addLateEntrant / reinstateForReentry). The
   * automatic rules never clear it; since 2026-12-06 (owner: "Also need a switch to open
   * registration without restarting the server") ONLY the director's switch does
   * (setLateEntryOverride 'open' clears any close; 'auto' clears a director close), and
   * 'closed' sets it with trigger 'director'.
   */
  lateEntryClosed?: LateEntryClosedAtBubble | null;
  /**
   * 2026-12-06 — the tournament director's LATE-ENTRY SWITCH in force (null / absent =
   * 'auto': the normal rules). See setLateEntryOverride. In memory only (a restart
   * cancels a running qualifier anyway).
   */
  lateEntryOverride?: LateEntryOverride | null;
  /**
   * 2026-10-24 review fix-up — the largest field that PLAYED: the alive count just
   * before each elimination after the first deal (an elimination during the
   * 'prestart' hold is not counted; a no-show release / an undone seat is not an
   * elimination). The bubble is reached by any elimination that leaves the alive
   * count at the bubble or below once this went above it — so a crossing the
   * resolver could not judge (no answer at that moment) or a bubble the seat
   * package moved closes at the next elimination instead of never.
   */
  lateEntryPeakAlive?: number;
  /**
   * 2026-10-24 (Sit & Go fix-all F7) — finishTournament's results (each
   * entrant's position + payout), kept on the record so prizeForEntrant can
   * answer the runner-up's bust notice (his bust is what finished it).
   */
  finalResults?: Array<{ playerId: string; position: number; payout: number; tied?: boolean; disqualified?: boolean }>;
  /**
   * 2026-11-26 (owner 2026-11-25: "A player who is seated before 6 and then
   * leaves before never played a hand so they should get the 1st hour to play a
   * hand") — an ONLINE LEAGUE night only: the night's lateRegUntil (7:00 PM MT).
   * Until then, an entrant who has NOT PLAYED A HAND yet in this event
   * (TournamentPlayer.playedAHand unset) is never removed for sitting out; after
   * it, one who was never there since the start (seenSinceStart unset; owner
   * 2026-12-31) and still has not played a hand goes at the first hand end.
   * Set by index.ts markLeagueFirstHour at both league starts; absent on every
   * other tournament (weekly / monthly / Sit & Go / ...: no first hour). Its
   * presence is also how the hand end knows the night's limit: 20 hands in a
   * row, not 30 (index.ts awayStreakLimitOf).
   */
  leagueFirstHourUntil?: number;
  /**
   * Review fix (2026-11-26) — the night's no-shows were counted (index.ts
   * noteLeagueNoShowsAtHourEnd, health noShowsAtHourEnd): once per night, at its
   * first hand end after leagueFirstHourUntil.
   */
  leagueNoShowsCounted?: boolean;
}

/**
 * 2026-10-24 — when (`at`, ms), at what alive count (`alive`, = closeAtAlive or
 * below), against which count (`closeAtAlive`) and by whose elimination
 * (`playerId`) late entry closed early. 2026-12-06: `playerId` is null and
 * `trigger` 'not_before' when no elimination closed it (a field already at or
 * below closeAtAlive when the not-before time, 1:00 PM, came).
 * 2026-12-06 (owner: "Also need a switch to open registration without restarting the
 * server") — trigger 'director': the director's switch closed it ('closed'; playerId null,
 * closeAtAlive = the rule's count or 0 without one). index.ts names it lateRegClosedReason
 * 'director' (the other triggers stay 'seat_bubble').
 */
export interface LateEntryClosedAtBubble {
  at: number;
  alive: number;
  closeAtAlive: number;
  playerId: string | null;
  trigger: 'elimination' | 'not_before' | 'director';
}

/**
 * 2026-12-06 — the director's late-entry switch in force (setLateEntryOverride): 'open'
 * (held open; `until` = the late window's new END in ms, null = the normal close) or
 * 'closed' (closed, trigger 'director'). `at` = when it was set (ms), `by` = who
 * (cleaned free text, logs / audit only; null = not given).
 */
export interface LateEntryOverride {
  mode: 'open' | 'closed';
  at: number;
  by: string | null;
  until: number | null;
  /**
   * 2026-12-08 (owner's pick: "extended" vs "reopened") — 'open' only: true = this open streak
   * REOPENED a late entry the players had seen closed (any close reason); false = late entry was
   * still open (the director holds it open / extends it). Kept while the switch stays 'open'
   * (a new `until` keeps it; a true — a close inside the streak — always wins). Absent = not
   * told (index.ts then sends lateRegExtended null).
   */
  afterClose?: boolean;
}

/**
 * What lateEntryBubbleOf answers for a tournament (null = no early close: not a
 * qualifier, or an event whose rule is null — qualifierSchedule.qualifierLateRegCloseRule).
 * Anything unusable (a fraction or a closeAtAlive below 2, a non-finite time,
 * notBefore not before openUntil) closes nothing.
 */
export interface LateEntryBubble {
  /** Owner 2026-12-06 — the alive count late entry closes at: seatsForTop, the last seat place (Sunday's top 10 → 10; was seatsForTop + 1). An integer >= 2. */
  closeAtAlive: number;
  /** Owner 2026-12-06 — never closes before this (ms): scheduledAt + 2 h (11:00 AM start → 1:00 PM MT). */
  notBefore: number;
  /** The 2:00 PM late close (ms): after it nothing closes here (late entry is already closed by the clock). */
  openUntil: number;
}

export const DEFAULT_BLIND_LEVELS: BlindLevel[] = [
  { sb: 10, bb: 20, ante: 0, duration: 300 },
  { sb: 15, bb: 30, ante: 0, duration: 300 },
  { sb: 25, bb: 50, ante: 5, duration: 300 },
  { sb: 50, bb: 100, ante: 10, duration: 240 },
  { sb: 75, bb: 150, ante: 15, duration: 240 },
  { sb: 100, bb: 200, ante: 25, duration: 180 },
  { sb: 150, bb: 300, ante: 25, duration: 180 },
  { sb: 200, bb: 400, ante: 50, duration: 120 },
  { sb: 300, bb: 600, ante: 50, duration: 120 },
  { sb: 500, bb: 1000, ante: 100, duration: 120 },
];

export interface TournamentTemplate {
  name: string;
  buyIn: number;
  prizePool: number;
  maxPlayers: number;
  startInterval: number;
  blindLevels: BlindLevel[];
  isBounty?: boolean;
  bountyAmount?: number;
  startingChips?: number;
  /** R2 — see TournamentConfig.minPlayers. */
  minPlayers?: number;
  /** R2 — see TournamentConfig.unlisted (a club tournament). */
  unlisted?: boolean;
  /** S3 (2026-10-23) — see TournamentConfig.breaks (qualifiers only). */
  breaks?: TournamentBreaks;
  /** 2026-11-26 (finding 5) — see TournamentConfig.qualifierType (qualifier engine tournaments only). */
  qualifierType?: string;
}

/**
 * R2 (2026-10-11, P3) — the prize split by the size of the field. The pool is
 * split 50 / 30 / 20 (unchanged for 3 or more entrants); a field SMALLER than
 * the paid places used to leave the missing places' shares unpaid — a
 * 2-player event never paid its 3rd-place 20% (those chips simply vanished).
 * Now the places that exist share the whole pool in the same proportions
 * (2 entrants: 62.5 / 37.5) — always the whole pool (floors aside).
 */
export const PAYOUT_PERCENTS = [50, 30, 20];
export function payoutSharesFor(entrants: number, percents: number[] = PAYOUT_PERCENTS): number[] {
  const places = Math.max(0, Math.min(percents.length, Math.floor(entrants)));
  const used = percents.slice(0, places);
  const total = used.reduce((a, b) => a + b, 0);
  return total > 0 ? used.map((x) => x / total) : [];
}

const SNG_BLIND_LEVELS: BlindLevel[] = [
  { sb: 10, bb: 20, ante: 0, duration: 180 },
  { sb: 20, bb: 40, ante: 0, duration: 180 },
  { sb: 30, bb: 60, ante: 5, duration: 150 },
  { sb: 50, bb: 100, ante: 10, duration: 150 },
  { sb: 75, bb: 150, ante: 15, duration: 120 },
  { sb: 100, bb: 200, ante: 25, duration: 120 },
  { sb: 150, bb: 300, ante: 25, duration: 90 },
  { sb: 200, bb: 400, ante: 50, duration: 90 },
  { sb: 300, bb: 600, ante: 50, duration: 60 },
  { sb: 500, bb: 1000, ante: 100, duration: 60 },
];

/**
 * 2026-10-24 (owner 2026-10-23: "5-minute levels"; Sit & Go fix-all F21) — the
 * two Sit & Go templates' OWN structures. The blind / ante amounts of the old
 * SNG_BLIND_LEVELS are kept level for level; every level now lasts the same
 * time (Sit & Go 5 minutes, Turbo 3 minutes), and the schedule is extended past
 * 500/1000 (ante = bb / 10) until one hand's forced bets at a full table cover
 * every chip in play (9 x 1,500), so a long game never sits on the last level.
 * SNG_BLIND_LEVELS itself is unchanged: Bounty Turbo is still derived from it.
 */
const SNG_STRUCTURE_AMOUNTS: Array<[number, number, number]> = [
  ...SNG_BLIND_LEVELS.map((l): [number, number, number] => [l.sb, l.bb, l.ante]),
  [750, 1500, 150], [1000, 2000, 200], [1500, 3000, 300], [2000, 4000, 400], [3000, 6000, 600], [5000, 10000, 1000],
];
function sitAndGoStructure(levelSeconds: number): BlindLevel[] {
  return SNG_STRUCTURE_AMOUNTS.map(([sb, bb, ante]) => ({ sb, bb, ante, duration: levelSeconds }));
}
/** F21 — 'Sit & Go' (9 max): 1,500 chips, 5-minute levels. */
export const SIT_AND_GO_LEVELS: BlindLevel[] = sitAndGoStructure(5 * 60);
/** F21 — 'Sit & Go Turbo' (6 max): 1,500 chips, 3-minute levels. */
export const SIT_AND_GO_TURBO_LEVELS: BlindLevel[] = sitAndGoStructure(3 * 60);
export const SIT_AND_GO_STARTING_CHIPS = 1500;

const TOURNAMENT_TEMPLATES: TournamentTemplate[] = [
  {
    name: 'Freeroll',
    buyIn: 0,
    prizePool: 1000,
    maxPlayers: 9,
    startInterval: 30 * 60 * 1000, // 30 minutes
    blindLevels: DEFAULT_BLIND_LEVELS,
  },
  {
    name: 'Daily 5K',
    buyIn: 500,
    prizePool: 5000,
    maxPlayers: 12,
    startInterval: 0, // manual start when full
    blindLevels: DEFAULT_BLIND_LEVELS,
  },
  {
    name: 'High Stakes',
    buyIn: 5000,
    prizePool: 50000,
    maxPlayers: 18,
    startInterval: 0,
    blindLevels: DEFAULT_BLIND_LEVELS.map((l) => ({
      ...l,
      sb: l.sb * 5,
      bb: l.bb * 5,
      ante: l.ante * 5,
    })),
  },
  {
    name: 'Sit & Go',
    buyIn: 100,
    prizePool: 900,
    maxPlayers: 9,
    // 2026-10-24 (owner: "Make the sit and gos not start until full") — every seat
    // taken, never the templates' default of 4 (startThreshold).
    minPlayers: 9,
    startInterval: 0, // starts when full
    // F21 (owner 2026-10-23: "5-minute levels") — its own structure: 1,500 chips, 5-minute levels.
    blindLevels: SIT_AND_GO_LEVELS,
    startingChips: SIT_AND_GO_STARTING_CHIPS,
  },
  {
    name: 'Sit & Go Turbo',
    buyIn: 250,
    prizePool: 2250,
    maxPlayers: 6,
    minPlayers: 6,   // 2026-10-24 (owner) — starts only when full
    startInterval: 0,
    // F21 — its own structure: 1,500 chips, 3-minute levels.
    blindLevels: SIT_AND_GO_TURBO_LEVELS,
    startingChips: SIT_AND_GO_STARTING_CHIPS,
  },
  {
    name: 'Bounty Hunter',
    buyIn: 500,
    prizePool: 3000,
    maxPlayers: 9,
    startInterval: 0,
    blindLevels: DEFAULT_BLIND_LEVELS,
    isBounty: true,
    bountyAmount: 200,
  },
  {
    name: 'Bounty Turbo',
    buyIn: 1000,
    prizePool: 7000,
    maxPlayers: 6,
    startInterval: 0,
    isBounty: true,
    bountyAmount: 500,
    blindLevels: SNG_BLIND_LEVELS.map((l) => ({
      ...l,
      sb: l.sb * 2,
      bb: l.bb * 2,
      ante: l.ante * 2,
      duration: Math.floor(l.duration * 0.5),
    })),
  },
];

export class TournamentManager {
  /**
   * 2026-10-24 (Sit & Go fix-all F8) — an on-demand buy-in event still short
   * of its start threshold this long after its earliest REMAINING entry is
   * cancelled and refunded (checkStalledTournaments). The lobby item says so
   * (stallCancelMs / stallCancelAt).
   */
  static readonly STALL_MS = 30 * 60 * 1000;
  private tournaments: Map<string, Tournament> = new Map();
  private eventCallbacks: Map<string, Array<(event: string, data: any) => void>> = new Map();
  /**
   * 2026-10-23 (qualifier lifecycle S3) — the scheduled-break switch. Read at
   * each level boundary: off = the level advances with no break (a break
   * already running is NOT ended by turning it off — a director resume ends
   * it). index.ts sets it from Railway env QUALIFIER_BREAKS ('0' = off) at
   * boot and from POST /api/qualifiers/breaks at runtime.
   */
  breaksEnabled = true;
  /**
   * S3 — health r2Play.qualifiers.breaks: `taken` = breaks started; `endedEarly`
   * = breaks a director action interrupted (a pause, which replaces the break,
   * or a resume, which ends it at once).
   */
  readonly breakStats = { taken: 0, endedEarly: 0 };
  /**
   * The EARLY LATE-ENTRY CLOSE rule of a tournament (null / a null answer = it
   * never closes early: every tournament that is not an online qualifier, and the
   * Online League). index.ts assigns qualifierLateEntryBubbleOf at boot (the
   * event's live seat package and scheduled time; the 2:00 PM late close).
   *
   * Owner 2026-12-06, verbatim: "Late entry shouldn't close until atleast 1pm and
   * after that when it reach 10 players". The rule: late entry and re-entry CLOSE
   * when notBefore <= now <= openUntil (1:00 PM to 2:00 PM MT) AND the alive count
   * is at closeAtAlive (= seatsForTop, Sunday 10) or below AND the field has PLAYED
   * above closeAtAlive (lateEntryPeakAlive: the alive count before each elimination
   * after the first deal). Checked (a) at EVERY elimination (eliminatePlayer:
   * normally the bust from 11 to 10 after 1:00 PM), and (b) when no elimination
   * comes — a field already at 10 or fewer at 1:00 PM — by closeLateEntryIfDue:
   * index.ts's 30 s qualifier tick, every lateEntryClosedAtBubble read (each late
   * entry / re-entry tap reads it before any credit is consumed) and the top of
   * addLateEntrant / reinstateForReentry. One elimination removes one player, so a
   * double bust passes through closeAtAlive on the first of the two. A field that
   * never played above closeAtAlive stays open until openUntil; removeLateEntrant
   * (a no-show release, an undone seat) never counts. Once closed, addLateEntrant /
   * reinstateForReentry refuse (no push, no place shift) for the rest of the event —
   * unless the director's switch reopens it (2026-12-06, setLateEntryOverride 'open':
   * while held open none of these closes fire; 'auto' applies them again at once).
   * (2026-10-24 "Fix both" closed at seatsForTop + 1 at any time inside the window.)
   */
  lateEntryBubbleOf: ((tournamentId: string) => LateEntryBubble | null) | null = null;
  /**
   * 2026-10-24 — health r2Play.qualifiers.lateRegBubble: `closed` = events closed
   * early (at an elimination or at the not-before time; 2026-12-06 also the quiet close
   * the director's 'auto' records over his own close, which index.ts does not "notice");
   * `resolverErrors` = lateEntryBubbleOf threw (nothing closed —
   * should stay 0); `lockRefusals` = late entries / re-entries refused HERE
   * because the event was closed (index.ts refuses them before any credit is
   * consumed, so this is the second lock).
   */
  readonly lateEntryBubbleStats = { closed: 0, resolverErrors: 0, lockRefusals: 0 };
  /**
   * 2026-11-25 (owner: "a list for it to show who busted in each position") —
   * every FINISHED tournament's roster, kept >= 24 h after its finish
   * (src/game/lobbyLists.ts; bounded). getTournamentStandings answers from it
   * once this record is dropped (a template 10 s after its finish, any other an
   * hour after), and the lobby items' resultsTournamentId points into it.
   * Health r2Play.lobbyLists (finishedStandingsHealth).
   */
  private readonly finishedStandings = new FinishedStandingsStore();
  /**
   * 2026-12-29 (owner: "When people are playing in league or the weekly qualifier they
   * want to know the standings while they play. It should show") — what only index.ts
   * knows about an event being played, for getTournamentStandings (assigned at boot;
   * null = a world without it, the answer then goes without):
   *  - liveStandingsEventOf: the `event` block of an online qualifier / Online League
   *    night (its numbers are the tables' own clock), null for any other tournament;
   *  - settledHoldingsOf: what each seat holds in a hand STUCK in Showdown after a
   *    payout fault (restingShowdownHoldings), null for every other table.
   */
  liveStandingsEventOf: ((tournamentId: string, tables: number) => StandingsEvent | null) | null = null;
  settledHoldingsOf: ((table: any) => number[] | null) | null = null;
  /** Did this entrant bust in a hand-for-hand hand that is not settled yet (handForHandBustPending)? His stored place can still change. */
  placePendingOf: ((tournamentId: string, playerId: string) => boolean) | null = null;
  /**
   * 2026-12-29 — the chips each player still in was last seen with (and at which seat), for
   * the moment he has no seat (he is being moved): never his starting stack again, never 0,
   * never the seat of an entry he busted. In memory only, gone with the tournament.
   */
  private readonly lastSeenStacks = new WeakMap<Tournament, Map<string, LastSeen>>();
  /**
   * 2026-12-29 — parts of a standings answer that could not be built (the rest of the
   * answer went out). Health r2Play.lobbyLists.standingsFailures — should stay 0; the log
   * line `standings_part_failed` comes at most once a minute (everybody at the tables asks).
   */
  private standingsFailures = 0;
  private standingsFailureLoggedAt = 0;

  constructor() {
    this.createTemplateTournaments();
  }

  private createTemplateTournaments(): void {
    for (const template of TOURNAMENT_TEMPLATES) {
      this.createTournament(template, { fromTemplate: true });
    }
  }

  createTournament(template: TournamentTemplate, opts?: { fromTemplate?: boolean }): string {
    const tournamentId = uuidv4();
    const config: TournamentConfig = {
      tournamentId,
      name: template.name,
      buyIn: template.buyIn,
      prizePool: template.prizePool,
      maxPlayers: template.maxPlayers,
      startInterval: template.startInterval,
      blindLevels: template.blindLevels,
      isBounty: template.isBounty || false,
      bountyAmount: template.bountyAmount || 0,
      startingChips: template.startingChips || 1000,
      ...(template.minPlayers !== undefined ? { minPlayers: template.minPlayers } : {}),
      ...(template.unlisted ? { unlisted: true } : {}),
      ...(template.breaks ? { breaks: { everyLevels: template.breaks.everyLevels, seconds: template.breaks.seconds } } : {}),
      ...(opts?.fromTemplate ? { fromTemplate: true } : {}),   // F9
      // 2026-11-26 (lobby-lists finding 5) — a qualifier / league engine tournament's type (its results card).
      ...(typeof template.qualifierType === 'string' && template.qualifierType ? { qualifierType: template.qualifierType } : {}),
    };

    const now = Date.now();
    const tournament: Tournament = {
      config,
      status: 'registering',
      players: [],
      currentBlindLevel: 0,
      blindTimer: null,
      nextStartTime: template.startInterval > 0 ? now + template.startInterval : 0,
      createdAt: now,
      tableId: null,
      tableIds: [],
      startedAt: 0,
      eliminationOrder: [],
      turboMode: false,
      playerTableMap: new Map(),
      collectedEntryFees: 0,
      paused: false,
      firstRegistrationAt: null,
      finishedAt: null,
      levelEndsAt: null,
      levelRemainingMs: null,
      pauseReason: null,
      breakUntil: null,
      advanceOnResume: false,
      entries: 0,
    };

    this.tournaments.set(tournamentId, tournament);
    return tournamentId;
  }

  /** R2 — a tournament is gone for good: its record AND its event listeners (they used to leak, one set per tournament). */
  private dropTournament(tournamentId: string): void {
    this.tournaments.delete(tournamentId);
    this.eventCallbacks.delete(tournamentId);
  }

  /**
   * R2 — the template this tournament re-creates after it ends (templates only;
   * ad-hoc tournaments are not resurrected). F9 (2026-10-24): only a
   * tournament BORN from a template (config.fromTemplate) — a custom / club
   * event named like a template used to be cloned.
   */
  private templateOf(t: Tournament): TournamentTemplate | undefined {
    if (!t.config.fromTemplate) return undefined;
    return TOURNAMENT_TEMPLATES.find((x) => x.name === t.config.name);
  }

  /** F9 — is a template instance of this name open for registration right now? */
  private hasRegisteringInstanceOf(name: string): boolean {
    for (const t of this.tournaments.values()) {
      if (t.config.fromTemplate && t.config.name === name && t.status === 'registering') return true;
    }
    return false;
  }

  /**
   * F9 — re-create a template instance, unless one of that template is already
   * registering (exactly one registering instance per template at any time).
   */
  private recreateTemplateIfNone(template: TournamentTemplate): void {
    if (this.hasRegisteringInstanceOf(template.name)) return;
    this.createTournament(template, { fromTemplate: true });
  }

  /**
   * R2 — finished / cancelled NON-template tournaments (qualifiers, custom,
   * club, simulations) older than `maxAgeMs` are dropped with their listeners
   * (they used to stay in memory forever). Returns the ids dropped.
   */
  pruneEndedTournaments(now: number = Date.now(), maxAgeMs: number = 60 * 60 * 1000): string[] {
    const dropped: string[] = [];
    for (const [id, t] of this.tournaments) {
      if (t.status !== 'finished' && t.status !== 'cancelled') continue;
      if (this.templateOf(t)) continue;   // a template is re-created by its own timer
      if (t.finishedAt === null || now - t.finishedAt < maxAgeMs) continue;
      this.dropTournament(id);
      dropped.push(id);
    }
    // 2026-11-25 — kept finished rosters past their 24 h+ window go too (the 10 s sweep calls this).
    this.finishedStandings.prune(now);
    return dropped;
  }

  /**
   * R2 (P3) — a TIMED freeroll whose start passed with fewer than two
   * registrants rolls its start forward by its interval (its registrants stay
   * registered). It used to keep the past time forever: the lobby said
   * "Starting soon" all day. (A timed BUY-IN event is left to the stall sweep,
   * which cancels and refunds it.) Returns the ids rolled.
   */
  rollOverdueFreerollStarts(now: number = Date.now(), graceMs: number = 60 * 1000): string[] {
    const rolled: string[] = [];
    for (const [id, t] of this.tournaments) {
      if (t.status !== 'registering' || t.config.startInterval <= 0 || (t.config.buyIn || 0) > 0) continue;
      if (now < t.nextStartTime + graceMs || t.players.length >= 2) continue;
      while (t.nextStartTime <= now) t.nextStartTime += t.config.startInterval;
      rolled.push(id);
    }
    return rolled;
  }

  /**
   * The lobby's list. R2 (C2) — `viewer` (the asking socket's account): every
   * item carries `registered` (an entry of THIS account — by local userId or
   * master id) and `entryId` (that entry's id, else null). Without a viewer
   * both are false / null. `minPlayers` = the start threshold.
   *
   * 2026-11-26 review fix (finding 3) — then, newest first, a 'finished' item
   * (lobbyLists.keptFinishedItemOf: the card at the finish, resultsKept: true)
   * for every KEPT roster of a custom / club / other non-template,
   * non-qualifier event whose live record was already dropped (an hour after
   * its finish), for the rest of the keep window (>= 24 h): its results stay
   * openable from the lobby. A club (unlisted) one reaches only its own
   * entrants (rosterHasAccount — the entryOfAccount rule on the kept account
   * keys). A template's roster is reached from its registering card
   * (resultsTournamentId); a qualifier's from the qualifier lobby.
   */
  getTournamentList(viewer?: { userId?: number; masterUserId?: string | null } | null): object[] {
    const list: object[] = [];
    for (const [id, t] of this.tournaments) {
      if (t.status === 'cancelled') continue; // don't surface cancelled tournaments
      const mine = viewer ? this.entryOfAccount(id, viewer) : undefined;
      if (t.config.unlisted && !mine) continue;   // R2 — a club tournament: its own entrants only
      list.push(this.listItemOf(id, t, mine));
    }
    for (const rec of this.finishedStandings.listable()) {
      if (this.tournaments.has(rec.tournamentId)) continue;   // still live: listed above
      const mine = viewer ? rosterHasAccount(rec, viewer) : false;
      if (rec.unlisted && !mine) continue;                     // a club event: its own entrants only
      list.push(keptFinishedItemOf(rec, mine));
    }
    return list;
  }

  /** One lobby item (getTournamentList; the same fields since R2 — 2026-11-26 moved here so a finish can keep its card). */
  private listItemOf(id: string, t: Tournament, mine: TournamentPlayer | undefined): Record<string, unknown> {
      const currentBlinds = t.config.blindLevels[t.currentBlindLevel] || t.config.blindLevels[0];
      const isFreeroll = (t.config.buyIn || 0) === 0;
      return {
        registered: !!mine,
        entryId: mine?.entryId ?? null,
        minPlayers: this.startThreshold(t),
        tournamentId: id,
        name: t.config.name,
        buyIn: t.config.buyIn,
        prizePool: t.config.prizePool,
        // What will ACTUALLY be paid: freerolls are house-funded to the
        // advertised pool; buy-in events pay the collected entry fees (grows as
        // players register). Lets the client show the real, honest prize pool.
        fundedPool: isFreeroll ? (t.config.prizePool || 0) : t.collectedEntryFees,
        isFreeroll,
        maxPlayers: t.config.maxPlayers,
        registeredPlayers: t.players.length,
        status: t.status,
        // 2026-07-07 gap-fill [15] — surface director pause state in the polled
        // list so an admin watching from the LOBBY (not in the tournament's
        // table room, where the tournamentPaused echo goes) still sees it.
        paused: t.paused,
        // 2026-10-23 (qualifier lifecycle S3 review fix-up) — WHY it is paused
        // (additive): 'director' | 'break' | 'prestart', null when not paused —
        // the same rule as getLevelClock. The lobby's TD control (poker-3d
        // TournamentLobby, marksDirectorPause) offers '▶ Resume' only for a
        // director pause; without this every scheduled break read as one, and
        // a TD's click ended the break at once.
        pauseReason: t.paused ? (t.pauseReason ?? 'director') : null,
        nextStartTime: t.nextStartTime,
        currentBlinds: t.status === 'running' ? { sb: currentBlinds.sb, bb: currentBlinds.bb, ante: currentBlinds.ante } : null,
        blindLevel: t.currentBlindLevel + 1,
        blindLevelCount: t.config.blindLevels.length,
        // F7 (2026-10-24) — the payout table (places paid + amounts) for the card /
        // detail, before registering: the SAME floor(pool x share) finishTournament
        // pays. payoutField = the field it is computed for; payoutsProjected =
        // the field (so the table) can still change. [] when nothing is paid.
        ...(() => { const pt = this.payoutTableOf(t); return { payouts: pt.payouts, payoutField: pt.field, payoutsProjected: pt.projected }; })(),
        // F8 (2026-10-24) — an on-demand BUY-IN event (startInterval 0) is cancelled
        // + refunded STALL_MS after its earliest remaining entry if still short of
        // `minPlayers`: stallCancelMs (null for other events) and stallCancelAt
        // (ms; only while registering with an entrant, else null). Additive.
        ...this.stallFieldsOf(t),
        // F17 (2026-10-24) — capability flag (additive): this server holds a running
        // tournament's fairness seeds until it ends (index.ts fairnessSeedHoldOf) and
        // keeps every hand of it 7 days. Absent on an older server.
        seedsHeldUntilEnd: true,
        // 2026-11-25 (owner: "see who is registered in the lobby") — additive:
        // registrantNames = the PUBLIC names of the field in registration order
        // (lobbyLists.registrantNamesOf: publicNameOf, each entry once, at most
        // REGISTRANT_NAMES_MAX — registeredPlayers is the full count; never an id,
        // a login or a phone). Only on items this viewer sees (a club tournament:
        // its own entrants, above).
        registrantNames: registrantNamesOf(t.players.map((p) => ({ key: p.playerId, name: p.playerName }))),
        // 2026-11-25 (owner: "a list ... who busted in each position") — additive:
        // the tournament whose finish order this card opens (socket
        // getTournamentStandings {tournamentId}): its own while running / finished,
        // else the latest finished instance of the same template still kept
        // (>= 24 h), else null.
        resultsTournamentId: this.resultsTournamentIdOf(id, t),
        // F21 (2026-10-24) — the structure, for the lobby card / detail (additive):
        // the starting stack, the one level length in seconds (null when the
        // levels differ) and every level.
        ...this.structureOf(t),
      };
  }

  /**
   * 2026-10-24 (owner 2026-10-23: "Fix all"; Sit & Go fix-all F7) — the payout
   * table of a tournament: `field` (running / finished: the entrants; else the
   * field it starts with: the registrants, at least the start threshold, at
   * most maxPlayers), `projected` (registering and that field can still change)
   * and `payouts` [{place, amount}] = floor(pool x payoutSharesFor(field)), the
   * same numbers finishTournament pays. pool: a freeroll's advertised prizePool;
   * a buy-in event's collected fees once running, buyIn x field before. [] when
   * the pool is 0 (a qualifier pays seats, not chips).
   */
  payoutTableOf(t: Tournament): { field: number; projected: boolean; payouts: Array<{ place: number; amount: number }> } {
    const started = t.status === 'running' || t.status === 'finished';
    const max = Math.max(1, t.config.maxPlayers);
    const field = started ? t.players.length : Math.min(max, Math.max(t.players.length, this.startThreshold(t)));
    const freeroll = (t.config.buyIn || 0) === 0;
    const pool = freeroll ? (t.config.prizePool || 0) : (started ? t.collectedEntryFees : (t.config.buyIn || 0) * field);
    const projected = t.status === 'registering' && (t.config.startInterval > 0 || this.startThreshold(t) < max);
    if (!(pool > 0) || !(field > 0)) return { field, projected, payouts: [] };
    const payouts = payoutSharesFor(field).map((share, i) => ({ place: i + 1, amount: Math.floor(pool * share) }));
    return { field, projected, payouts };
  }

  /**
   * F7 — the prize of one entrant, for HIS notices: finished → his payout in
   * the stored results (0 = null); running and eliminated in a PAID place, not
   * in a tie group (the split is known at the finish) and not disqualified →
   * floor(pool x share) of his place (a non-qualifier field is fixed after the
   * start); otherwise null. A qualifier's pool is 0 → always null.
   */
  prizeForEntrant(tournamentId: string, playerId: string): number | null {
    const t = this.tournaments.get(tournamentId);
    if (!t) return null;
    if (t.status === 'finished') {
      const r = t.finalResults?.find((x) => x.playerId === playerId);
      return r && r.payout > 0 ? r.payout : null;
    }
    if (t.status !== 'running') return null;
    const p = t.players.find((x) => x.playerId === playerId);
    if (!p || !p.eliminated || !(p.finishPosition > 0) || p.tieGroup !== undefined || p.disqualified) return null;
    const row = this.payoutTableOf(t).payouts.find((x) => x.place === p.finishPosition);
    return row && row.amount > 0 ? row.amount : null;
  }

  /**
   * 2026-11-25 — the card a finished roster belongs to: its template, else the
   * tournament itself. 2026-11-26 (finding 5) — a qualifier / league engine
   * tournament (config.qualifierType): `qualifier:<type>`, evicted last by the
   * kept rosters' size bound (lobbyLists.evictionRankOf).
   */
  private standingsCardKeyOf(tournamentId: string, t: Tournament): string {
    if (t.config.qualifierType) return qualifierCardKey(t.config.qualifierType);
    return t.config.fromTemplate ? `template:${t.config.name}` : `tournament:${tournamentId}`;
  }

  /**
   * 2026-11-26 (lobby-lists review fix, finding 4) — the entrants who TIE
   * (TDA): once finished, the stored finalResults `tied` rows; before that the
   * same rule finishTournament applies — a tie group (markSimultaneousBustTie /
   * placeSimultaneousBusts) with 2+ ELIMINATED members.
   */
  private tiedPlayerIdsOf(t: Tournament): Set<string> {
    if (Array.isArray(t.finalResults)) return new Set(t.finalResults.filter((r) => r.tied === true).map((r) => r.playerId));
    const groups = new Map<number, string[]>();
    for (const p of t.players) {
      if (p.tieGroup === undefined || !p.eliminated) continue;
      const g = groups.get(p.tieGroup) || [];
      g.push(p.playerId);
      groups.set(p.tieGroup, g);
    }
    const out = new Set<string>();
    for (const ids of groups.values()) if (ids.length >= 2) for (const id of ids) out.add(id);
    return out;
  }

  /** 2026-11-25 — a lobby item's resultsTournamentId (see getTournamentList). */
  private resultsTournamentIdOf(tournamentId: string, t: Tournament): string | null {
    if (t.status === 'running' || t.status === 'finished') return tournamentId;
    if (t.status !== 'registering') return null;
    return this.finishedStandings.latestIdFor(this.standingsCardKeyOf(tournamentId, t));
  }

  /**
   * 2026-11-25 — getTournamentStandings can answer for this id: a live record
   * (any status), or a finished roster still kept. index.ts's qualifier list
   * points its resultsTournamentId only at ids this answers true for.
   */
  hasStandings(tournamentId: string, now: number = Date.now()): boolean {
    return this.tournaments.has(tournamentId) || this.finishedStandings.has(tournamentId, now);
  }

  /**
   * Review fix (2026-11-26) — an entrant's STORED place in the kept finished
   * roster (the live record is gone: pruned an hour after the finish), or null
   * (not kept / past the window / no place: disqualified). index.ts
   * tellRemovalSignInNotices: a removal told at the next sign-in carries his
   * place after every later late-entry shift. Not counted as `served`.
   */
  keptFinishPositionOf(tournamentId: string, playerId: string, now: number = Date.now()): number | null {
    const row = this.finishedStandings.get(tournamentId, now)?.players.find((p) => p.playerId === playerId);
    const fp = row?.finishPosition;
    return typeof fp === 'number' && Number.isInteger(fp) && fp > 0 ? fp : null;
  }

  /** 2026-11-25 — health r2Play.lobbyLists: the kept finished rosters (see lobbyLists.FinishedStandingsStats) + how many are kept now. */
  finishedStandingsHealth(): Record<string, number> {
    return { ...this.finishedStandings.stats, kept: this.finishedStandings.size, standingsFailures: this.standingsFailures };
  }

  /** 2026-12-29 — count (and, at most once a minute, log) a part of a standings answer that could not be built. */
  noteStandingsFailure(part: string, tournamentId: string | null, e: unknown): void {
    this.standingsFailures++;
    const now = Date.now();
    if (now - this.standingsFailureLoggedAt < 60_000) return;
    this.standingsFailureLoggedAt = now;
    const error = e instanceof Error ? e.message : typeof e;
    console.warn(`[Tournament] ${JSON.stringify({ event: 'standings_part_failed', part, tournamentId, error, failures: this.standingsFailures })}`);
  }

  /**
   * 2026-11-26 review fix (finding 1) — where kept rosters are written so a
   * restart keeps them (index.ts: Redis). null = memory only (tests, no Redis).
   */
  setFinishedStandingsPersistence(p: FinishedStandingsPersistence | null): void {
    this.finishedStandings.setPersistence(p);
  }

  /** 2026-11-26 (finding 1) — the previous process's kept rosters, read back at boot (parsed by lobbyLists.parseFinishedStandings). Returns how many were kept. */
  restoreFinishedStandings(recs: ReadonlyArray<FinishedStandingsRecord | null | undefined>, now: number = Date.now()): number {
    return this.finishedStandings.restore(recs, now);
  }

  /**
   * 2026-11-26 (finding 1) — index.ts markQualifierFinished: this finished
   * tournament's roster is the results of qualifier event `q` (its lobby card
   * is in the qualifier lobby, and a restart still finds the latest of a type).
   */
  tagFinishedStandingsQualifier(tournamentId: string, q: { type: string; id: string }): boolean {
    return this.finishedStandings.tagQualifier(tournamentId, q);
  }

  /** 2026-11-26 (finding 1) — the latest kept qualifier roster of a type (qualifierResultsPointer's keptLatest). */
  latestQualifierResults(qualifierType: string, now: number = Date.now()): { tournamentId: string; qualifierId: string; finishedAt: number } | null {
    return this.finishedStandings.latestQualifier(qualifierType, now);
  }

  /**
   * 2026-11-25 — record a FINISHED tournament's roster (the
   * getTournamentStandings shape: everyone has his place, so no live stack is
   * read). Called by finishTournament before 'tournamentFinished' is emitted;
   * never throws (a failure is counted + logged and the finish goes on).
   * 2026-11-26 review fix (finding 3) — + the event's lobby card at the
   * finish (keptCardOf), `unlisted` and the entrants' account keys
   * (server-side only), so its kept 'finished' item can stay listed.
   * 2026-11-26 review fix (finding 4) — each row through standingsPlaceOf
   * (the live path's rule): a disqualified entrant has no place
   * (`disqualified: true`), a TDA tie keeps its stored place + `tied: true`.
   */
  private noteFinishedStandings(tournamentId: string, t: Tournament): void {
    try {
      const accounts: Array<{ userId?: number; masterUserId?: string }> = [];
      for (const p of t.players) {
        const a: { userId?: number; masterUserId?: string } = {};
        if (typeof p.userId === 'number') a.userId = p.userId;
        if (p.masterUserId) a.masterUserId = String(p.masterUserId);
        if (a.userId !== undefined || a.masterUserId !== undefined) accounts.push(a);
      }
      const tied = this.tiedPlayerIdsOf(t);
      const rec: FinishedStandingsRecord = {
        tournamentId,
        name: t.config.name,
        status: 'finished',
        eliminationOrder: [...(t.eliminationOrder || [])],
        players: t.players.map((p): StandingsRow => {
          const placed = !!p.finishPosition && p.finishPosition > 0;
          const out = !!p.eliminated || placed;
          return {
            playerId: p.playerId,
            playerName: p.playerName,
            chipCount: out ? 0 : (p.chips ?? 0),
            ...standingsPlaceOf(p, tied.has(p.playerId)),
          };
        }),
        finishedAt: t.finishedAt ?? Date.now(),
        cardKey: this.standingsCardKeyOf(tournamentId, t),
        ...(t.config.unlisted ? { unlisted: true } : {}),
        accounts,
        card: keptCardOf(this.listItemOf(tournamentId, t, undefined)),
      };
      this.finishedStandings.note(rec);
    } catch (e: any) {
      this.finishedStandings.stats.noteErrors++;
      console.warn(`[Tournament] ${JSON.stringify({ event: 'finished_standings_note_failed', tournamentId, error: String(e?.message || e) })}`);
    }
  }

  /** F8 — the stall-cancel fields of a lobby item (see getTournamentList). */
  private stallFieldsOf(t: Tournament): { stallCancelMs: number | null; stallCancelAt: number | null } {
    const onDemandBuyIn = t.config.startInterval === 0 && (t.config.buyIn || 0) > 0;
    if (!onDemandBuyIn) return { stallCancelMs: null, stallCancelAt: null };
    const at = t.status === 'registering' && t.players.length > 0 && t.firstRegistrationAt !== null
      ? t.firstRegistrationAt + TournamentManager.STALL_MS : null;
    return { stallCancelMs: TournamentManager.STALL_MS, stallCancelAt: at };
  }

  /**
   * F21 (2026-10-24) — the structure fields of a lobby item: `startingChips`,
   * `levelSeconds` (every level's length when they are all the same, else null)
   * and `blindStructure` [{level, sb, bb, ante, durationSec}].
   */
  private structureOf(t: Tournament): { startingChips: number; levelSeconds: number | null; blindStructure: Array<{ level: number; sb: number; bb: number; ante: number; durationSec: number }> } {
    const levels = t.config.blindLevels || [];
    const first = levels.length > 0 ? levels[0].duration : null;
    const uniform = first !== null && levels.every((l) => l.duration === first);
    return {
      startingChips: t.config.startingChips || 1000,
      levelSeconds: uniform ? first : null,
      blindStructure: levels.map((l, i) => ({ level: i + 1, sb: l.sb, bb: l.bb, ante: l.ante, durationSec: l.duration })),
    };
  }

  /**
   * R2 (C2) — the entry THIS account holds in a tournament: by local userId,
   * else by master id (a qualifier entrant has no local userId). Never by a
   * display name or a socket.
   */
  entryOfAccount(tournamentId: string, account: { userId?: number; masterUserId?: string | null }): TournamentPlayer | undefined {
    const t = this.tournaments.get(tournamentId);
    if (!t) return undefined;
    return t.players.find((p) =>
      (account.userId !== undefined && p.userId !== undefined && p.userId === account.userId)
      || (!!account.masterUserId && !!p.masterUserId && String(p.masterUserId) === String(account.masterUserId)));
  }

  /** The number of registrants an on-demand tournament starts at. */
  private startThreshold(t: Tournament): number {
    const max = Math.max(2, t.config.maxPlayers);
    const want = t.config.minPlayers !== undefined ? Math.floor(t.config.minPlayers) : Math.min(4, max);
    return Math.max(2, Math.min(max, Number.isFinite(want) ? want : 4));
  }

  registerPlayer(
    tournamentId: string, playerId: string, playerName: string, socketId: string, userId?: number,
    /** F4 (2026-10-10) — the entrant's attested MASTER id (qualifier registrations); identity only, never paid by it. */
    masterUserId?: string,
  ): { success: boolean; error?: string; code?: string; entryId?: string } {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) return { success: false, error: 'Tournament not found', code: 'tournament_not_found' };
    if (tournament.status !== 'registering') return { success: false, error: 'Tournament not open for registration', code: 'registration_closed' };
    // R2 (C2 / TOURNEY-7) — ONE entry per ACCOUNT: a second registration by the
    // same local user or master id is refused (it used to dedupe on the random
    // per-request playerId only — two lobby mounts registered twice, paid twice,
    // and a freeroll could be farmed).
    if (tournament.players.some((p) => p.playerId === playerId)
        || this.entryOfAccount(tournamentId, { userId, masterUserId: masterUserId ?? null })) {
      return { success: false, error: 'You are already registered for this tournament', code: 'already_registered' };
    }
    if (tournament.players.length >= tournament.config.maxPlayers) return { success: false, error: 'Tournament is full', code: 'tournament_full' };

    const entryId = uuidv4();
    const now = Date.now();
    tournament.players.push({
      playerId,
      playerName,
      socketId,
      chips: 1000, // starting stack
      eliminated: false,
      finishPosition: 0,
      bounties: 0,
      bountyEarnings: 0,
      userId,
      ...(masterUserId ? { masterUserId } : {}),
      entryId,
      registeredAt: now,
    });
    if (tournament.firstRegistrationAt === null) tournament.firstRegistrationAt = now;

    // 2026-06-11 tournament economy: a PAYING human entrant (has a userId and
    // the table has a buy-in) funds the prize pool by exactly their entry fee.
    // The caller (registerTournament in index.ts) has already deducted this
    // from their wallet before calling — keep the two in lockstep so the pool
    // equals real collected chips (Σpayouts ≤ Σcollected ⇒ never mints).
    if (userId !== undefined && tournament.config.buyIn > 0) {
      tournament.collectedEntryFees += tournament.config.buyIn;
    }

    return { success: true, entryId };
  }

  /**
   * R2 (TOURNEY-3, qualifier LATE entry) — add a NEW entrant to a RUNNING
   * tournament (the caller seats him at the same moment with `chips`).
   * registerPlayer refuses a running tournament; a late registrant used to be
   * charged a qualifier credit and never seated. Refused for an account that
   * already has an entry (a busted one re-enters through its own path).
   */
  addLateEntrant(
    tournamentId: string, playerId: string, playerName: string, socketId: string, chips: number,
    identity: { userId?: number; masterUserId?: string },
  ): TournamentPlayer | null {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return null;
    // 2026-10-24 — closed early: nobody is added (no push, no place shift). 2026-12-06 —
    // a close that is DUE now (1:00 PM passed, the field already at seatsForTop or fewer) is applied first;
    // a DIRECTOR close (the switch's 'closed') refuses the same way; held 'open' nothing closes here.
    if (this.closeLateEntryIfDueOn(tournamentId, t)) { this.lateEntryBubbleStats.lockRefusals++; return null; }
    if (t.players.some((p) => p.playerId === playerId)
        || this.entryOfAccount(tournamentId, { userId: identity.userId, masterUserId: identity.masterUserId ?? null })) return null;
    const tp: TournamentPlayer = {
      playerId, playerName, socketId, chips, eliminated: false, finishPosition: 0, bounties: 0, bountyEarnings: 0,
      ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
      ...(identity.masterUserId ? { masterUserId: identity.masterUserId } : {}),
      entryId: uuidv4(), registeredAt: Date.now(),
      // 2026-12-31 (owner) — an Online League night that has started: whoever signs up (or takes
      // his pending seat) now, on a live socket, IS here; seated absent ('' socket) is not.
      ...(socketId && typeof t.leagueFirstHourUntil === 'number' ? { seenSinceStart: true } : {}),
    };
    t.players.push(tp);
    t.entries++;   // S3 — one more entry (the average stack counts it)
    if (t.config.maxPlayers < t.players.length) t.config.maxPlayers = t.players.length;
    // 2026-10-20 — the field grew: everyone already out finished BELOW the new
    // entrant, so each busted place moves down one. A place is fixed at the
    // bust ("players still alive + 1"); without this shift the next bust got a
    // place someone already held and the last place was never given (local
    // rig: 31 entrants, a late entry after 15 busts -> two 16ths, no 31st).
    this.shiftBustedPlaces(t, null, +1);
    return tp;
  }

  /**
   * 2026-10-20 — move busted entrants' places by `delta`: all of them
   * (`better === null`), or only those who finished BETTER than `better`
   * (a smaller place number). Keeps places a permutation of 1..N as the field
   * grows (late entry, re-entry) or shrinks back (removeLateEntrant).
   */
  private shiftBustedPlaces(t: Tournament, better: number | null, delta: number): void {
    for (const p of t.players) {
      if (!p.eliminated || !(p.finishPosition > 0)) continue;
      if (better === null || p.finishPosition < better) p.finishPosition += delta;
    }
  }

  /**
   * 2026-10-20 — a busted entrant RE-ENTERS (qualifier re-entry): he is alive
   * again with `chips`, his old place is freed, and everyone who busted AFTER
   * him (a better place) moves down one — so the next bust gets a free place
   * and places stay 1..N. false = not a busted entrant of a running tournament.
   */
  reinstateForReentry(tournamentId: string, playerId: string, chips: number): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return false;
    // 2026-10-24 — closed early: he stays out, every place unchanged (2026-12-06: a due close applied first).
    if (this.closeLateEntryIfDueOn(tournamentId, t)) { this.lateEntryBubbleStats.lockRefusals++; return false; }
    const p = t.players.find((x) => x.playerId === playerId);
    if (!p || !p.eliminated) return false;
    const old = p.finishPosition;
    if (old > 0) {
      p.eliminated = false;          // out of the shift below (his own place is freed)
      this.shiftBustedPlaces(t, old, +1);
    }
    p.eliminated = false;
    p.finishPosition = 0;
    p.chips = chips;
    this.lastSeenStacksOf(t).set(playerId, { stack: chips, seat: null });   // 2026-12-29 — the chips he comes back with, never the entry he busted
    delete p.tieGroup;
    clearAwayStreak(p);   // 2026-11-25 — a fresh entry: the sat-out run starts again at 0
    if (typeof t.leagueFirstHourUntil === 'number') p.seenSinceStart = true;   // 2026-12-31 — he is here: he re-entered
    t.eliminationOrder = t.eliminationOrder.filter((id) => id !== playerId);
    t.entries++;   // S3 — a re-entry is another entry (a fresh starting stack in play)
    return true;
  }

  /** R2 — undo addLateEntrant when the seat could not be taken after all (nothing else references him yet). */
  removeLateEntrant(tournamentId: string, playerId: string): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t) return false;
    const before = t.players.length;
    t.players = t.players.filter((p) => p.playerId !== playerId || p.eliminated);
    t.playerTableMap.delete(playerId);
    // 2026-10-20 — the field shrank back: undo addLateEntrant's place shift.
    if (t.players.length < before) {
      this.shiftBustedPlaces(t, null, -1);
      t.entries = Math.max(0, t.entries - 1);   // S3 — the entry was undone
    }
    return t.players.length < before;
  }

  /**
   * Refund a player's contribution to the collected pool (used when the
   * caller deducted the entry fee but then could not complete registration /
   * seating, and has refunded the wallet). Keeps collectedEntryFees in lockstep
   * with real wallet chips.
   */
  refundEntryFee(tournamentId: string, userId?: number): void {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || userId === undefined || tournament.config.buyIn <= 0) return;
    tournament.collectedEntryFees = Math.max(0, tournament.collectedEntryFees - tournament.config.buyIn);
  }

  /**
   * Remove a registrant. Returns true ONLY when a registration was actually
   * removed. 2026-10-09 (D5): it used to return true for a player who was not
   * (or no longer) registered, and both callers refund the entry fee on true —
   * so the tournament start screen, working from a snapshot taken before an
   * await, refunded a suspended registrant a SECOND time when he had already
   * left (and been refunded by leaveTournament) during that await.
   */
  unregisterPlayer(tournamentId: string, playerId: string): boolean {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'registering') return false;
    const before = tournament.players.length;
    tournament.players = tournament.players.filter((p) => p.playerId !== playerId);
    // R2 (TOURNEY-5) — an empty field's stall clock starts again at the next registration.
    if (tournament.players.length === 0) tournament.firstRegistrationAt = null;
    // 2026-10-24 (owner 2026-10-23: "Fix all"; Sit & Go fix-all F8) — else the
    // clock restarts from the EARLIEST REMAINING entry: it kept the first
    // registrant's time after he left, so the others could be cancelled minutes
    // after they entered.
    else if (tournament.players.length < before) {
      const now = Date.now();
      tournament.firstRegistrationAt = Math.min(...tournament.players.map((p) => p.registeredAt ?? now));
    }
    return tournament.players.length < before;
  }

  /**
   * Find buy-in tournaments STUCK in registration that can never start, so the
   * caller can cancel + refund every entrant (2026-07-01 audit #3 — otherwise a
   * tournament that never reaches its start threshold leaves entry fees debited
   * with no reclaim). Only flags tournaments with a real entry fee and ≥1
   * registrant. Two stall shapes:
   *   - timed (startInterval > 0): past nextStartTime + grace with < 2 players.
   *   - on-demand (startInterval === 0): STALL_MS after its FIRST registration
   *     (R2, TOURNEY-5 — it used to be the template's creation at boot) and
   *     still below its start threshold.
   */
  checkStalledTournaments(now: number = Date.now()): string[] {
    const STALL_MS = TournamentManager.STALL_MS; // 30 min (F8: also shown in the lobby)
    const GRACE_MS = 5 * 60 * 1000;  // 5 min past the scheduled start
    const stalled: string[] = [];
    for (const [id, t] of this.tournaments) {
      if (t.status !== 'registering') continue;
      if ((t.config.buyIn || 0) <= 0) continue;   // nothing to refund
      if (t.players.length === 0) continue;         // nobody to strand
      if (t.config.startInterval > 0) {
        if (now >= t.nextStartTime + GRACE_MS && t.players.length < 2) stalled.push(id);
      } else {
        const since = t.firstRegistrationAt ?? now;
        if (now - since >= STALL_MS && t.players.length < this.startThreshold(t)) stalled.push(id);
      }
    }
    return stalled;
  }

  /**
   * Cancel a still-registering tournament and return its registrants (with
   * userId + the per-entrant refund amount) so the caller can refund wallets.
   * Sets status to 'cancelled' and zeroes the collected pool. Idempotent.
   */
  cancelTournament(tournamentId: string): { playerId: string; userId?: number; refund: number; login?: string }[] {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'registering') return [];
    const entryFee = tournament.config.buyIn || 0;
    const registrants = tournament.players.map((p) => ({
      playerId: p.playerId,
      userId: p.userId,
      refund: (entryFee > 0 && p.userId !== undefined) ? entryFee : 0,
      // F15 (2026-10-24) — for the audit rows (additive; only when known).
      ...(p.login ? { login: p.login } : {}),
    }));
    tournament.status = 'cancelled';
    tournament.players = [];
    tournament.collectedEntryFees = 0;
    tournament.firstRegistrationAt = null;
    tournament.finishedAt = Date.now();

    // B1 fix (2026-07-01 review): recreate the template for the next round so a
    // stalled-and-cancelled tournament REAPPEARS in the lobby — otherwise the
    // type is filtered out of getTournamentList forever (until process restart).
    // Mirrors finishTournament's recreate; gated on a real template name so
    // ad-hoc qualifier/simulated tournaments are NOT resurrected.
    const template = this.templateOf(tournament);
    if (template) {
      const recreate = setTimeout(() => {
        this.dropTournament(tournamentId);
        this.recreateTemplateIfNone(template);   // F9 — never a second registering instance
      }, 10000);
      (recreate as any)?.unref?.();   // R2 — a pending re-creation never holds the process open
    }

    return registrants;
  }

  /**
   * R2 (item 1, the shutdown flush) — a RUNNING tournament cannot survive the
   * restart (it lives in memory): it is VOIDED — status 'cancelled' (no
   * elimination can finish it any more, so no prize is paid on top of the
   * refund), clock stopped — and every PAYING entrant (eliminated or not) is
   * returned with his entry fee to refund. Idempotent (a second call returns []).
   */
  voidRunningTournament(tournamentId: string): { playerId: string; userId?: number; entryId?: string; refund: number; login?: string }[] {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return [];
    const fee = t.config.buyIn || 0;
    t.status = 'cancelled';
    t.finishedAt = Date.now();
    if (t.blindTimer) { clearTimeout(t.blindTimer); t.blindTimer = null; }
    return t.players.map((p) => ({
      playerId: p.playerId, userId: p.userId, ...(p.entryId ? { entryId: p.entryId } : {}),
      // A DISQUALIFIED entrant (suspended mid-tournament) is never paid — not even his fee back (2026-10-09 S4 rule).
      refund: fee > 0 && p.userId !== undefined && !p.disqualified ? fee : 0,
      ...(p.login ? { login: p.login } : {}),   // F15 — the audit rows (only when known)
    }));
  }

  /** R2 — the ids of tournaments in a given state (the shutdown flush, the stall / prune sweeps). */
  tournamentIdsWithStatus(status: TournamentStatus): string[] {
    const out: string[] = [];
    for (const [id, t] of this.tournaments) if (t.status === status) out.push(id);
    return out;
  }

  canStart(tournamentId: string): boolean {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) return false;
    if (tournament.status !== 'registering') return false;
    // Need at least 2 players, or if timed, need at least 2 and time passed
    if (tournament.players.length < 2) return false;
    if (tournament.config.startInterval > 0) {
      return Date.now() >= tournament.nextStartTime && tournament.players.length >= 2;
    }
    // Manual start: when its start threshold is reached (R2 — a custom
    // tournament's own minPlayers; templates min(4, max) as before).
    return tournament.players.length >= this.startThreshold(tournament);
  }

  startTournament(tournamentId: string): { success: boolean; startingChips: number; blinds: BlindLevel } | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'registering') return null;
    if (tournament.players.length < 2) return null;

    tournament.status = 'running';
    tournament.startedAt = Date.now();
    tournament.currentBlindLevel = 0;
    tournament.entries = tournament.players.length;   // S3 — the field at the start

    // 2026-07-07 gap-fill [14] — honor a custom starting stack; defaults to 1000
    // (every hardcoded template omits startingChips, so their behavior is unchanged).
    const startingChips = tournament.config.startingChips || 1000;
    for (const p of tournament.players) {
      p.chips = startingChips;
      p.eliminated = false;
      p.finishPosition = 0;
    }

    const firstLevel = tournament.config.blindLevels[0];

    // Schedule blind level ups
    this.scheduleBlindUp(tournamentId);

    // 2026-10-24 (owner 2026-10-23: "Fix all"; Sit & Go fix-all F9) — an
    // on-demand TEMPLATE event (the Sit & Gos, Daily 5K, ...) opens a fresh
    // registering instance the moment it starts, so arriving players queue for
    // the next table (there used to be none until 10 s after this one ENDED).
    // The timed Freeroll keeps its finish + 10 s re-creation (its cadence).
    const template = this.templateOf(tournament);
    if (template && tournament.config.startInterval === 0) this.recreateTemplateIfNone(template);

    return { success: true, startingChips, blinds: firstLevel };
  }

  /**
   * Arms the blind timer for the CURRENT level: its full duration, or
   * `durationMs` (S3: what was left of it when it was paused). Sets
   * `levelEndsAt` (the level clock the tables show). Never while paused.
   */
  private scheduleBlindUp(tournamentId: string, durationMs?: number): void {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running') return;
    // 2026-07-07 gap-fill [15] — never re-arm the clock while paused.
    if (tournament.paused) return;

    const currentLevel = tournament.config.blindLevels[tournament.currentBlindLevel];
    if (!currentLevel) return;

    // 2026-07-07 review fix — ALWAYS clear any pending timer before arming a new
    // one. Without this, a redundant resume (or a double-fired resume from two
    // admins) would leak the running timer and arm a second, double-advancing
    // the blind level and leaving an untracked timer that pause can't cancel.
    if (tournament.blindTimer) { clearTimeout(tournament.blindTimer); tournament.blindTimer = null; }

    const ms = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? Math.round(durationMs)
      : currentLevel.duration * 1000;
    // S3 (2026-10-23) — the level clock: when this level ends.
    tournament.levelEndsAt = Date.now() + ms;
    tournament.levelRemainingMs = null;
    tournament.blindTimer = setTimeout(() => {
      this.advanceBlindLevel(tournamentId);
    }, ms);
    (tournament.blindTimer as any)?.unref?.();   // R2 — a blind clock never holds the process open
  }

  /**
   * The blind timer fired: the current level is over. S3 (2026-10-23, owner:
   * "take breaks") — a SCHEDULED BREAK starts instead of the next level when
   * the tournament has a break schedule (qualifiers only), the switch is on
   * (`breaksEnabled`), the level that ended is a multiple of `everyLevels` and
   * it is not the last level. Else the next level starts, as before.
   */
  private advanceBlindLevel(tournamentId: string): void {
    if (this.startBreakIfDue(tournamentId)) return;
    this.doAdvanceLevel(tournamentId);
  }

  /**
   * S3 — start the break due at the end of the current level (see
   * advanceBlindLevel). The tournament is PAUSED with reason 'break' (every
   * table holds at its next hand boundary, exactly as a director's pause), and
   * the break's end timer is the tournament's `blindTimer`, so finish / void /
   * a director pause clear it like the level timer. `advanceOnResume`: the
   * level is over, so the end of the break (or a director's resume) starts the
   * NEXT level with its full time. Emits 'tournamentBreak' {tournamentId,
   * afterLevel, resumesAt (ms)}. true = a break started.
   */
  private startBreakIfDue(tournamentId: string): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running' || t.paused) return false;
    const b = t.config.breaks;
    if (!b || !this.breaksEnabled) return false;
    const every = Math.floor(Number(b.everyLevels));
    const seconds = Number(b.seconds);
    if (!(every >= 1) || !(seconds > 0) || !Number.isFinite(seconds)) return false;
    const endedLevel = t.currentBlindLevel + 1;                        // 1-based
    if (endedLevel % every !== 0) return false;
    if (endedLevel >= t.config.blindLevels.length) return false;       // never after the last level
    const ms = Math.max(1000, Math.round(seconds * 1000));
    const now = Date.now();
    if (t.blindTimer) { clearTimeout(t.blindTimer); t.blindTimer = null; }
    t.paused = true;
    t.pauseReason = 'break';
    t.breakUntil = now + ms;
    t.levelEndsAt = null;
    t.levelRemainingMs = null;
    t.advanceOnResume = true;
    t.blindTimer = setTimeout(() => { this.endBreak(tournamentId); }, ms);
    (t.blindTimer as any)?.unref?.();
    this.breakStats.taken++;
    this.emitEvent(tournamentId, 'tournamentBreak', { tournamentId, afterLevel: endedLevel, resumesAt: t.breakUntil });
    return true;
  }

  /**
   * S3 — the break's own timer fired. Only while the break is still running
   * (a director pause replaced it, or a resume ended it: nothing to do). It
   * un-pauses, then starts the next level (blindLevelUp, full time), then
   * emits 'tournamentBreakEnded' {tournamentId, level} — index.ts balances the
   * tables and re-deals them.
   */
  private endBreak(tournamentId: string): void {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running' || !t.paused || t.pauseReason !== 'break') return;
    t.blindTimer = null;
    t.paused = false;
    t.pauseReason = null;
    t.breakUntil = null;
    t.advanceOnResume = false;
    t.levelRemainingMs = null;
    this.doAdvanceLevel(tournamentId);
    this.emitEvent(tournamentId, 'tournamentBreakEnded', { tournamentId, level: t.currentBlindLevel + 1 });
  }

  // 2026-07-07 gap-fill [15] — shared blind-up body so BOTH the automatic timer
  // and a director's manual "Advance Level" run identical logic. Returns the new
  // BlindLevel (or null if already at the top / not running).
  private doAdvanceLevel(tournamentId: string): BlindLevel | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running') return null;

    // 2026-06-11 audit E3: STOP at the final level. The old code clamped
    // currentBlindLevel to the max but then ALWAYS rescheduled — so at the top
    // level it fired forever, re-emitting blindLevelUp (and the per-level push
    // notification) every `duration`. Once we're at the last level, don't
    // increment, emit, or reschedule again.
    if (tournament.currentBlindLevel >= tournament.config.blindLevels.length - 1) {
      return null;
    }

    tournament.currentBlindLevel++;

    const newLevel = tournament.config.blindLevels[tournament.currentBlindLevel];
    // S3 (2026-10-23) — the new level's clock is armed BEFORE the event, so
    // blindLevelUp carries its `levelEndsAt` (additive).
    this.scheduleBlindUp(tournamentId);
    this.emitEvent(tournamentId, 'blindLevelUp', {
      level: tournament.currentBlindLevel + 1,
      sb: newLevel.sb,
      bb: newLevel.bb,
      ante: newLevel.ante,
      levelEndsAt: tournament.levelEndsAt,
    });
    return newLevel;
  }

  // 2026-07-07 gap-fill [15] — manual director "Advance Level". Clears the
  // pending auto timer (so we don't double-advance), then advances one level via
  // the shared body. The blindLevelUp event listener in index.ts mutates the
  // live table blinds + broadcasts, so a manual advance rides that path too.
  advanceLevel(tournamentId: string): BlindLevel | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running' || tournament.paused) return null;
    if (tournament.blindTimer) { clearTimeout(tournament.blindTimer); tournament.blindTimer = null; }
    return this.doAdvanceLevel(tournamentId);
  }

  // 2026-07-07 gap-fill [15] — director pause/resume. Pausing stops the blind
  // clock; index.ts holds the tables at the next hand boundary. Returns false
  // if the tournament isn't running.
  //
  // 2026-10-23 (qualifier lifecycle S3) — `reason`: 'director' (the default:
  // the TD's Pause / Resume, POST /api/qualifiers/pause) or 'prestart' (the
  // hold before the first deal).
  //   Pause stores what is left of the level (levelRemainingMs, at least 1 s)
  //   and stops the clock; a 'prestart' hold keeps the FULL first level. A
  //   pause during a running BREAK replaces the break with a director's pause
  //   (its end timer stops; the level stays over — advanceOnResume).
  //   Resume arms exactly the time that was left (it used to restart the level
  //   at its FULL length); after a break (advanceOnResume) it starts the NEXT
  //   level with its full time; a 'prestart' resume arms the full first level.
  //   A 'prestart' hold is ended ONLY by a 'prestart' resume: any other resume
  //   is refused (false).
  pauseTournament(tournamentId: string, paused: boolean, reason: 'director' | 'prestart' = 'director'): boolean {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running') return false;
    // S3 — a director's pause during a BREAK: the break becomes his pause.
    if (paused && tournament.paused && tournament.pauseReason === 'break' && reason === 'director') {
      if (tournament.blindTimer) { clearTimeout(tournament.blindTimer); tournament.blindTimer = null; }
      tournament.pauseReason = 'director';
      tournament.breakUntil = null;
      this.breakStats.endedEarly++;
      this.emitEvent(tournamentId, 'tournamentPaused', { tournamentId, reason: 'director' });
      return true;
    }
    // 2026-07-07 review fix — no-op if already in the requested state. Without
    // this, a redundant resume (paused already false) would call scheduleBlindUp
    // on a running tournament and (pre-clearTimeout-fix) leak/duplicate the timer.
    if (tournament.paused === paused) return true;
    if (paused) {
      const level = tournament.config.blindLevels[tournament.currentBlindLevel];
      const full = level ? level.duration * 1000 : null;
      if (tournament.blindTimer) { clearTimeout(tournament.blindTimer); tournament.blindTimer = null; }
      tournament.levelRemainingMs = reason === 'prestart'
        ? full
        : (tournament.levelEndsAt !== null ? Math.max(1000, tournament.levelEndsAt - Date.now()) : full);
      tournament.levelEndsAt = null;
      tournament.paused = true;
      tournament.pauseReason = reason;
      tournament.breakUntil = null;
      this.emitEvent(tournamentId, 'tournamentPaused', { tournamentId, reason });
    } else {
      // S3 — the hold before the first deal ends only at the start.
      if (tournament.pauseReason === 'prestart' && reason !== 'prestart') return false;
      const was = tournament.pauseReason;
      const remaining = tournament.levelRemainingMs;
      const advance = tournament.advanceOnResume;
      if (was === 'break') this.breakStats.endedEarly++;   // a resume ended a break early
      if (tournament.blindTimer) { clearTimeout(tournament.blindTimer); tournament.blindTimer = null; }
      tournament.paused = false;
      tournament.pauseReason = null;
      tournament.breakUntil = null;
      tournament.advanceOnResume = false;
      tournament.levelRemainingMs = null;
      if (advance) this.doAdvanceLevel(tournamentId);                   // the level was over: the next one, full time
      else if (was === 'prestart') this.scheduleBlindUp(tournamentId);  // the start: the full first level
      else this.scheduleBlindUp(tournamentId, remaining ?? undefined);  // what was left of the level
      this.emitEvent(tournamentId, 'tournamentResumed', { tournamentId, reason });
    }
    return true;
  }

  /**
   * S3 (2026-10-23) — the level clock (index.ts puts it in every tournament
   * table's state). null = no such tournament. `remainingMs`: live while the
   * clock runs; frozen while paused; null on a break (the level is over) and
   * once the tournament is no longer running. `next` = the next level's blinds
   * (null at the last level).
   */
  getLevelClock(tournamentId: string): TournamentLevelClock | null {
    const t = this.tournaments.get(tournamentId);
    if (!t) return null;
    const levels = t.config.blindLevels;
    if (levels.length === 0) return null;
    const idx = Math.max(0, Math.min(levels.length - 1, t.currentBlindLevel));
    const cur = levels[idx];
    const nxt = idx + 1 < levels.length ? levels[idx + 1] : null;
    const running = t.status === 'running';
    const paused = running && t.paused;
    let remainingMs: number | null = null;
    if (running && !t.paused && t.levelEndsAt !== null) remainingMs = Math.max(0, t.levelEndsAt - Date.now());
    else if (paused && !t.advanceOnResume) remainingMs = t.levelRemainingMs;
    return {
      level: idx + 1,
      levels: levels.length,
      durationSec: cur.duration,
      levelEndsAt: running && !t.paused ? t.levelEndsAt : null,
      remainingMs,
      paused,
      pauseReason: paused ? (t.pauseReason ?? 'director') : null,
      breakUntil: paused && t.pauseReason === 'break' ? t.breakUntil : null,
      sb: cur.sb,
      bb: cur.bb,
      ante: cur.ante,
      next: nxt ? { sb: nxt.sb, bb: nxt.bb, ante: nxt.ante } : null,
      entries: t.entries,
      alive: this.getAliveCount(tournamentId),
    };
  }

  eliminatePlayer(tournamentId: string, playerId: string, eliminatorId?: string): { finished: boolean; position: number; payout: number; bountyPayout?: number } | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running') return null;

    const player = tournament.players.find((p) => p.playerId === playerId);
    if (!player || player.eliminated) return null;

    player.eliminated = true;
    tournament.eliminationOrder.push(playerId);

    const alivePlayers = tournament.players.filter((p) => !p.eliminated);
    player.finishPosition = alivePlayers.length + 1;

    // 2026-10-24 — does THIS elimination close late entry early? (Owner 2026-12-06:
    // from 1:00 PM, at seatsForTop left.) Decided here, in the same synchronous call
    // that lowered the alive count, BEFORE the bounty and 'playerEliminated' (so no
    // late entry can slip in between, and the close is recorded before the bust is handled).
    this.closeLateEntryIfBubbleReached(tournamentId, tournament, alivePlayers.length, playerId);

    // Bounty payout: award the eliminator if this is a bounty tournament
    let bountyPayout = 0;
    if (tournament.config.isBounty && tournament.config.bountyAmount && eliminatorId) {
      const eliminator = tournament.players.find((p) => p.playerId === eliminatorId && !p.eliminated);
      if (eliminator) {
        eliminator.bounties++;
        eliminator.bountyEarnings += tournament.config.bountyAmount;
        bountyPayout = tournament.config.bountyAmount;
        this.emitEvent(tournamentId, 'bountyAwarded', {
          eliminatorId,
          eliminatorName: eliminator.playerName,
          eliminatedName: player.playerName,
          bountyAmount: tournament.config.bountyAmount,
        });
      }
    }

    this.emitEvent(tournamentId, 'playerEliminated', {
      playerId,
      playerName: player.playerName,
      position: player.finishPosition,
      eliminatorId,
      // 2026-11-25 (owner) — additive, only for an entrant REMOVED for sitting out
      // (index.ts sets removedFor before it eliminates him): the room copy says why.
      // Review fix (2026-11-26): + noShow: true for a league no-show removed when late entry closed.
      ...(player.removedFor ? { reason: player.removedFor, handsSatOut: player.removedSatOutHands, ...(player.removedNoShow ? { noShow: true } : {}) } : {}),
    });

    // Check if tournament is over
    if (alivePlayers.length <= 1) {
      return this.finishTournament(tournamentId);
    }

    return { finished: false, position: player.finishPosition, payout: 0, bountyPayout };
  }

  /**
   * The early close of a tournament (null = late entry was not closed that way).
   * 2026-12-06 — reading it APPLIES a close that is due now first (closeLateEntryIfDue:
   * 1:00 PM passed and the field is already at seatsForTop or fewer), so every
   * reader — the entry gate before any credit is consumed, the lobby item, the
   * hand-for-hand inputs — sees the rule as of this moment, not as of the last tick.
   * Idempotent: the close is recorded and announced once.
   */
  lateEntryClosedAtBubble(tournamentId: string): LateEntryClosedAtBubble | null {
    const t = this.tournaments.get(tournamentId);
    return t ? this.closeLateEntryIfDueOn(tournamentId, t) : null;
  }

  /**
   * 2026-12-06 review fix (S-SRV-1) — the close AS RECORDED (a copy), WITHOUT applying one
   * that is due now (lateEntryClosedAtBubble applies it). Only the director's switch reads
   * this, for its "before" state: a read that applied a due close would queue that close's
   * notices (room toast, lobby card, stream ticker, audit) as a side effect of the switch's
   * own read, and the switch then undoes or replaces it at once. Every gate keeps the
   * applying read. Never throws.
   */
  lateEntryClosedRecord(tournamentId: string): LateEntryClosedAtBubble | null {
    const rec = this.tournaments.get(tournamentId)?.lateEntryClosed;
    return rec ? { ...rec } : null;
  }

  /**
   * 2026-12-06 (owner: "Late entry shouldn't close until atleast 1pm and after that
   * when it reach 10 players") — the close WITHOUT an elimination: a running
   * tournament whose rule (lateEntryBubbleOf) is in force now (notBefore <= now <=
   * openUntil), whose field PLAYED above closeAtAlive (lateEntryPeakAlive) and is
   * at closeAtAlive or below now, is closed at once (trigger 'not_before', no
   * playerId) with the same 'lateEntryClosedAtBubble' event as an elimination's
   * close. index.ts's 30 s qualifier tick calls it (closes within 30 s of 1:00 PM).
   * Returns the close record (an earlier one if already closed), else null. Never throws.
   */
  closeLateEntryIfDue(tournamentId: string): LateEntryClosedAtBubble | null {
    const t = this.tournaments.get(tournamentId);
    return t ? this.closeLateEntryIfDueOn(tournamentId, t) : null;
  }

  /**
   * 2026-12-06 — is the early close ARMED for this running tournament: it has a rule
   * (lateEntryBubbleOf) and now >= its notBefore (1:00 PM)? From then the bust from
   * closeAtAlive + 1 to closeAtAlive closes late entry inside that elimination, so the
   * place of the player out at closeAtAlive + 1 is final (index.ts hand-for-hand reads
   * this as "late registration settled"). Never throws.
   */
  lateEntryCloseArmed(tournamentId: string): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return false;
    // 2026-12-06 — held OPEN by the director: no early close can fire, so nothing is settled
    // by it (hand-for-hand must not run while places can still shift).
    if (t.lateEntryOverride?.mode === 'open') return false;
    const rule = this.lateEntryRuleOf(tournamentId);
    return !!rule && Date.now() >= rule.notBefore;
  }

  /**
   * 2026-12-06 (owner, Sun ~11:40 AM MT, verbatim: "Also need a switch to open registration
   * without restarting the server") — the director's switch in force for this tournament
   * (a copy), or null = 'auto' (the normal rules). Never throws.
   */
  lateEntryOverrideOf(tournamentId: string): LateEntryOverride | null {
    const o = this.tournaments.get(tournamentId)?.lateEntryOverride;
    return o ? { ...o } : null;
  }

  /**
   * 2026-12-06 — the late window's END the director set (ms): only while the switch holds
   * late entry 'open' with an `until`; else null = the event's normal close (index.ts
   * qualifierWindows(...).lateRegUntil, 2:00 PM MT). index.ts reads THIS at every late-window
   * gate (the entry handler's every check, the lobby item, every lobby push, the no-show
   * notice, hand-for-hand's "closed by the clock", the broadcast program), so the window has
   * ONE effective end. Never throws.
   */
  lateEntryOpenUntil(tournamentId: string): number | null {
    const o = this.tournaments.get(tournamentId)?.lateEntryOverride;
    return o && o.mode === 'open' && typeof o.until === 'number' && Number.isFinite(o.until) ? o.until : null;
  }

  /**
   * 2026-12-06 — APPLY the director's late-entry switch to a RUNNING tournament (false =
   * not running: nothing changed). index.ts (POST /api/qualifiers/late-reg) validates the
   * request, works out what changed and tells the rooms / lobbies; this only moves the state:
   *  - 'open': any close is cleared (the early close at the seat-winning places, an earlier
   *    director close; a 2:00 PM clock close is index.ts's — an `until` moves the window's
   *    end) and the switch is held 'open' with `until` (ms | null = the normal close). While
   *    held open the automatic early close never fires (the elimination test, the 1:00 PM
   *    tick, the lazy reads, the top of addLateEntrant / reinstateForReentry) and
   *    lateEntryCloseArmed answers false. lateEntryPeakAlive keeps being recorded. The same
   *    'open' again (same `until`) keeps the first record. 2026-12-08: `afterClose` (index.ts:
   *    did the players last see late entry closed?) is stored with it and kept for the whole
   *    open streak (LateEntryOverride.afterClose: "reopened" vs "extended"); a true (a real
   *    close inside the streak, e.g. its `until` ran out) always wins.
   *  - 'closed': late entry and re-entry CLOSED now (lateEntryClosed, trigger 'director',
   *    playerId null) — every later late entry / re-entry is refused at the same two locks
   *    as the early close — until 'open' or 'auto'. Already closed by the director: kept.
   *  - 'auto': the switch and any extension cleared, a DIRECTOR close cleared (an automatic
   *    close is kept), then the normal rule applied AT ONCE (closeLateEntryIfDue: a close
   *    that is due now is recorded through the existing path, its 'lateEntryClosedAtBubble'
   *    event and notices included). Review fix (S-SRV-2): when 'auto' REPLACES a director
   *    close with an automatic close that is due now, that close is recorded QUIETLY (no
   *    'lateEntryClosedAtBubble' event): late entry was never open in between, so the rooms
   *    get no second "now closed" toast, the stream ticker no second "closed" line and the
   *    audit no QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE for it; index.ts's switch log, its
   *    durable audit (before 'director' → after 'seat_bubble') and its lobby push carry it.
   * The switch's own changes emit nothing (index.ts logs, audits and tells). Never throws.
   */
  setLateEntryOverride(tournamentId: string, mode: 'open' | 'closed' | 'auto', opts: { by?: string | null; until?: number | null; afterClose?: boolean } = {}): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return false;
    const now = Date.now();
    const by = typeof opts.by === 'string' && opts.by ? opts.by : null;
    if (mode === 'open') {
      const until = typeof opts.until === 'number' && Number.isFinite(opts.until) ? opts.until : null;
      t.lateEntryClosed = null;
      const cur = t.lateEntryOverride;
      // 2026-12-08 — "reopened" vs "extended" belongs to the open STREAK: an 'open' while already
      // held open keeps the first answer (a new `until` only moves the end) — except that a real
      // close inside the streak (its own `until` ran out: closed by the clock) makes the next
      // 'open' a reopen (afterClose true wins).
      const afterClose = opts.afterClose === true
        ? true
        : (cur && cur.mode === 'open' && typeof cur.afterClose === 'boolean'
          ? cur.afterClose
          : (typeof opts.afterClose === 'boolean' ? opts.afterClose : undefined));
      if (!(cur && cur.mode === 'open' && cur.until === until)) {
        t.lateEntryOverride = { mode: 'open', at: now, by, until, ...(typeof afterClose === 'boolean' ? { afterClose } : {}) };
      }
      return true;
    }
    if (mode === 'closed') {
      if (t.lateEntryOverride?.mode === 'closed' && t.lateEntryClosed?.trigger === 'director') return true;
      const rule = this.lateEntryRuleOf(tournamentId);
      t.lateEntryClosed = {
        at: now, alive: t.players.filter((p) => !p.eliminated).length, closeAtAlive: rule ? rule.closeAtAlive : 0,
        playerId: null, trigger: 'director',
      };
      t.lateEntryOverride = { mode: 'closed', at: now, by, until: null };
      return true;
    }
    if (mode !== 'auto') return false;
    const replacesDirectorClose = t.lateEntryClosed?.trigger === 'director';
    t.lateEntryOverride = null;
    if (replacesDirectorClose) t.lateEntryClosed = null;
    this.closeLateEntryIfDueOn(tournamentId, t, replacesDirectorClose);
    return true;
  }

  /** The resolver's answer, validated (see LateEntryBubble); a throw is counted (resolverErrors) and is no rule. */
  private lateEntryRuleOf(tournamentId: string): LateEntryBubble | null {
    if (!this.lateEntryBubbleOf) return null;
    let raw: LateEntryBubble | null;
    try {
      raw = this.lateEntryBubbleOf(tournamentId);
    } catch {
      this.lateEntryBubbleStats.resolverErrors++;
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const { closeAtAlive, notBefore, openUntil } = raw;
    if (!Number.isInteger(closeAtAlive) || closeAtAlive < 2) return null;
    if (typeof openUntil !== 'number' || !Number.isFinite(openUntil)) return null;
    if (typeof notBefore !== 'number' || !Number.isFinite(notBefore) || !(notBefore < openUntil)) return null;
    return { closeAtAlive, notBefore, openUntil };
  }

  /** closeLateEntryIfDue on a record already looked up (see there). `quiet`: record a due close without its event (setLateEntryOverride 'auto' over a director close only). */
  private closeLateEntryIfDueOn(tournamentId: string, t: Tournament, quiet = false): LateEntryClosedAtBubble | null {
    if (t.lateEntryClosed) return t.lateEntryClosed;
    // 2026-12-06 — held OPEN by the director's switch: no automatic close (1:00 PM tick, lazy read, entry tap).
    if (t.lateEntryOverride?.mode === 'open') return null;
    if (t.status !== 'running' || !this.lateEntryBubbleOf) return null;
    const peak = t.lateEntryPeakAlive ?? 0;
    if (!(peak > 0)) return null;                                      // no elimination after the deal yet: the field never "played"
    const rule = this.lateEntryRuleOf(tournamentId);
    if (!rule) return null;
    const now = Date.now();
    if (now < rule.notBefore || now > rule.openUntil) return null;
    const alive = t.players.filter((p) => !p.eliminated).length;
    if (!(peak > rule.closeAtAlive && alive <= rule.closeAtAlive)) return null;
    return this.recordLateEntryClose(tournamentId, t, { at: now, alive, closeAtAlive: rule.closeAtAlive, playerId: null, trigger: 'not_before' }, quiet);
  }

  /**
   * The close itself (both triggers): the state FIRST (the lock holds even if a
   * listener throws), counted, then 'lateEntryClosedAtBubble' {tournamentId, alive,
   * closeAtAlive, playerId, at, trigger}; a throwing listener is logged and never
   * breaks the caller. `quiet` (review fix S-SRV-2: 'auto' replacing a director close,
   * late entry never open in between): the state and the count only, no event.
   */
  private recordLateEntryClose(tournamentId: string, t: Tournament, rec: LateEntryClosedAtBubble, quiet = false): LateEntryClosedAtBubble {
    t.lateEntryClosed = rec;
    this.lateEntryBubbleStats.closed++;
    if (quiet) return rec;
    try {
      this.emitEvent(tournamentId, 'lateEntryClosedAtBubble', {
        tournamentId, alive: rec.alive, closeAtAlive: rec.closeAtAlive, playerId: rec.playerId, at: rec.at, trigger: rec.trigger,
      });
    } catch (e) {
      console.error(`[Tournament] ${JSON.stringify({ event: 'late_entry_closed_listener_failed', tournamentId, error: String((e as Error)?.message || e) })}`);
    }
    return rec;
  }

  /**
   * eliminatePlayer's early-close test (see lateEntryBubbleOf). `alive` = the alive
   * count AFTER this elimination (it was alive + 1). Never throws: a resolver that
   * throws is counted and closes nothing.
   */
  private closeLateEntryIfBubbleReached(tournamentId: string, t: Tournament, alive: number, playerId: string): void {
    if (!this.lateEntryBubbleOf) return;
    // Review fix-up — the field that played (alive + 1 were playing), recorded
    // BEFORE the resolver is asked, so a moment it has no answer is not lost (and
    // so a field that played above closeAtAlive before 1:00 PM closes at 1:00 PM).
    // 2026-12-06 — recorded in EVERY state (closed, or held open by the director's switch):
    // a reopened event's 'auto' must judge the field that really played.
    if (!(t.paused && t.pauseReason === 'prestart')) t.lateEntryPeakAlive = Math.max(t.lateEntryPeakAlive ?? 0, alive + 1);
    if (t.lateEntryClosed) return;
    // 2026-12-06 — held OPEN by the director: this elimination closes nothing.
    if (t.lateEntryOverride?.mode === 'open') return;
    const rule = this.lateEntryRuleOf(tournamentId);
    if (!rule) return;
    const { closeAtAlive, notBefore, openUntil } = rule;
    const now = Date.now();
    if (now > openUntil) return;                                       // after 2:00 PM: already closed by the clock
    if (now < notBefore) return;                                       // owner 2026-12-06: never before 1:00 PM
    // At or below closeAtAlive now, having PLAYED above it (the crossing
    // elimination itself, or the first elimination after a crossing the resolver
    // could not judge / after the package moved the count).
    if (!((t.lateEntryPeakAlive ?? 0) > closeAtAlive && alive <= closeAtAlive)) return;
    this.recordLateEntryClose(tournamentId, t, { at: now, alive, closeAtAlive, playerId, trigger: 'elimination' });
  }

  /**
   * 2026-10-09 — DISQUALIFY a running entrant (play gate: found suspended at a
   * hand boundary mid-tournament). Standing his seat up WITHOUT eliminating
   * him would leave him "alive" in `players` forever, so the tournament could
   * never reach one survivor and finish. So: mark disqualified, zero his
   * tournament stack, and eliminate him through the normal path (no
   * eliminator → no bounty), which records a finish position and finishes the
   * tournament if only one entrant is left. finishTournament pays a
   * disqualified entrant nothing. Returns null if he is not a live entrant.
   */
  disqualifyPlayer(tournamentId: string, playerId: string): { finished: boolean; position: number } | null {
    return this.disqualifyPlayers(tournamentId, [playerId]).get(playerId) ?? null;
  }

  /**
   * 2026-10-09 (S4) — disqualify SEVERAL running entrants found suspended at
   * the SAME hand boundary. ALL of them are flagged `disqualified` (stack
   * zeroed) BEFORE any is eliminated: eliminating one can finish the
   * tournament synchronously, and finishTournament pays the last entrant
   * alive — if that survivor is himself being disqualified he must already
   * carry the flag, or he is paid 1st place (heads-up with both players
   * suspended: the second one used to win the pool). A survivor who is
   * flagged gets position 1 and payout 0; his share stays unpaid (no
   * redistribution, no mint). Per player: `{finished, position}`, or null if
   * he was not a live entrant of a running tournament.
   */
  disqualifyPlayers(tournamentId: string, playerIds: string[]): Map<string, { finished: boolean; position: number } | null> {
    const out = new Map<string, { finished: boolean; position: number } | null>();
    const ids = Array.from(new Set(playerIds));
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament || tournament.status !== 'running') {
      for (const id of ids) out.set(id, null);
      return out;
    }
    const live = new Map<string, TournamentPlayer>();
    for (const id of ids) {
      const p = tournament.players.find((x) => x.playerId === id);
      if (p && !p.eliminated) live.set(id, p);
    }
    // 1. Flag every one of them first (nothing is eliminated yet).
    for (const p of live.values()) {
      p.disqualified = true;
      p.chips = 0;
    }
    // 2. Then eliminate them one by one through the normal path.
    for (const id of ids) {
      const p = live.get(id);
      if (!p) { out.set(id, null); continue; }
      if (tournament.status !== 'running') {
        // An earlier elimination in this batch finished the tournament and he
        // was its survivor: already flagged, so he was paid nothing.
        out.set(id, { finished: true, position: p.finishPosition });
        continue;
      }
      const r = this.eliminatePlayer(tournamentId, id);
      out.set(id, r ? { finished: r.finished, position: p.finishPosition } : null);
    }
    return out;
  }

  /**
   * R2 (P3) — these entrants busted in the SAME hand with an EQUAL pre-hand
   * stack: they tie (TDA). Call it before eliminating them (the bust check);
   * their places are still assigned one by one, and finishTournament splits the
   * prize money of all their places equally between them. Fewer than two live
   * entrants: nothing to tie.
   */
  private nextTieGroup = 1;
  markSimultaneousBustTie(tournamentId: string, playerIds: string[]): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return false;
    const live = t.players.filter((p) => playerIds.includes(p.playerId) && !p.eliminated);
    if (live.length < 2) return false;
    const group = this.nextTieGroup++;
    for (const p of live) p.tieGroup = group;
    return true;
  }

  /**
   * 2026-10-24 (owner 2026-10-23, TDA; the HAND-FOR-HAND companion) — these
   * entrants busted in the SAME hand-for-hand hand, at one table or several. Each
   * was eliminated at once (eliminatePlayer: alive + 1 at that moment), so their
   * places followed whichever table's bust check ran first. They are re-placed
   * among their OWN place numbers by their stack at the START of that hand: the
   * bigger stack takes the better (smaller) place.
   *  - Members: entrants of this RUNNING tournament that are eliminated with a
   *    place (> 0) and not disqualified; ids de-duplicated (the first entry
   *    counts). Fewer than two → [] and nothing changes.
   *  - Equal starting stacks: the larger `order` (the caller's table order x
   *    MAX_SEATS + seat index) takes the better number — the LOWER-numbered seat
   *    (Qualifier Table 1 before 2) takes the WORSE place, the existing in-table
   *    rule — and every such group of 2+ gets ONE fresh tie group (overriding an
   *    in-table one), so finishTournament splits their places' money and marks
   *    them tied (the existing tie rule; a qualifier's pool is 0).
   *  - eliminationOrder: the members' slots are refilled worst place first.
   * Only the members' own numbers are permuted, so places stay a permutation of
   * 1..N, everyone once. The members are re-placed among their place numbers AS
   * THEY STAND AT THE SETTLE: since 2026-12-06 hand-for-hand can run while late
   * entry is still open (from 1:00 PM at the bubble, the close ARMED), so a late
   * entry / re-entry during a round can shift places before this runs (a late
   * entrant moves every busted place down one; a re-entrant frees his place and
   * everyone who busted after him moves down one — shiftBustedPlaces keeps 1..N
   * either way). index.ts drops a round bust who re-entered before the settle
   * (still alive: not a member here, never told). No chip or credit moves. Returns every member's
   * {playerId, from, to}, best place first.
   */
  placeSimultaneousBusts(
    tournamentId: string, busts: Array<{ playerId: string; startStack: number; order: number }>,
  ): Array<{ playerId: string; from: number; to: number }> {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running' || !Array.isArray(busts)) return [];
    const seen = new Set<string>();
    const members: Array<{ p: TournamentPlayer; startStack: number; order: number }> = [];
    for (const b of busts) {
      if (!b || typeof b.playerId !== 'string' || seen.has(b.playerId)) continue;
      const p = t.players.find((x) => x.playerId === b.playerId);
      if (!p || !p.eliminated || !(p.finishPosition > 0) || p.disqualified) continue;
      seen.add(b.playerId);
      members.push({
        p,
        startStack: Number.isFinite(b.startStack) ? b.startStack : 0,
        order: Number.isFinite(b.order) ? b.order : 0,
      });
    }
    if (members.length < 2) return [];
    const places = members.map((m) => m.p.finishPosition).sort((a, b) => a - b);
    const ranked = [...members].sort((a, b) => (b.startStack - a.startStack) || (b.order - a.order));
    const out: Array<{ playerId: string; from: number; to: number }> = [];
    ranked.forEach((m, k) => {
      out.push({ playerId: m.p.playerId, from: m.p.finishPosition, to: places[k] });
      m.p.finishPosition = places[k];
    });
    // eliminationOrder runs worst place first: the members' own slots, refilled in that order.
    const slots: number[] = [];
    t.eliminationOrder.forEach((id, i) => { if (seen.has(id)) slots.push(i); });
    if (slots.length === ranked.length) {
      const worstFirst = [...ranked].reverse().map((m) => m.p.playerId);
      slots.forEach((slot, k) => { t.eliminationOrder[slot] = worstFirst[k]; });
    }
    // An exact tie (equal starting stacks): one fresh tie group per group of 2+.
    const byStack = new Map<number, TournamentPlayer[]>();
    for (const m of ranked) {
      const g = byStack.get(m.startStack) || [];
      g.push(m.p);
      byStack.set(m.startStack, g);
    }
    for (const g of byStack.values()) {
      if (g.length < 2) continue;
      const group = this.nextTieGroup++;
      for (const p of g) p.tieGroup = group;
    }
    return out;
  }

  private finishTournament(tournamentId: string): { finished: boolean; position: number; payout: number } | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) return null;

    tournament.status = 'finished';
    tournament.finishedAt = Date.now();
    if (tournament.blindTimer) {
      clearTimeout(tournament.blindTimer);
      tournament.blindTimer = null;
    }

    const alivePlayers = tournament.players.filter((p) => !p.eliminated);
    if (alivePlayers.length === 1) {
      alivePlayers[0].finishPosition = 1;
    }

    // Tournament economy (product decision 2026-07-05):
    //  • FREEROLLS (buyIn 0) are HOUSE-SPONSORED — pay the advertised prizePool.
    //    Previously they collected $0 in fees and therefore paid $0, so an
    //    advertised "1,000 chip freeroll" was a lie. The house now funds it: an
    //    intentional, audited play-money mint. Only human (userId) winners are
    //    credited in index.ts, so an all-AI freeroll mints nothing.
    //  • BUY-IN events still pay the FUNDED pool (collected entry fees), so a
    //    large advertised guarantee on an under-subscribed event can't trigger a
    //    runaway house mint. Σpayouts ≤ collected for these — mint-free.
    const isFreeroll = (tournament.config.buyIn || 0) === 0;
    const prizePool = isFreeroll
      ? (tournament.config.prizePool || 0)
      : tournament.collectedEntryFees;
    // R2 (P3) — the shares by the size of the field (payoutSharesFor): a
    // 2-entrant event pays 62.5 / 37.5 — its "3rd place" 20% used to vanish.
    const shares = payoutSharesFor(tournament.players.length);
    const payouts: Record<number, number> = {};
    shares.forEach((s, i) => { payouts[i + 1] = Math.floor(prizePool * s); });
    // R2 (P3) — a TIE (busted in the same hand with equal stacks): the money of
    // all the tied places, split equally (floors; the remainder stays unpaid —
    // never minted).
    const tiedPayout = new Map<number, number>();
    const groups = new Map<number, TournamentPlayer[]>();
    for (const p of tournament.players) {
      if (p.tieGroup === undefined || !p.eliminated) continue;
      const g = groups.get(p.tieGroup) || [];
      g.push(p);
      groups.set(p.tieGroup, g);
    }
    for (const [group, members] of groups) {
      if (members.length < 2) continue;
      const sum = members.reduce((a, p) => a + (payouts[p.finishPosition] || 0), 0);
      tiedPayout.set(group, Math.floor(sum / members.length));
    }

    const results = tournament.players.map((p) => {
      const tied = p.tieGroup !== undefined && tiedPayout.has(p.tieGroup);
      const base = tied ? tiedPayout.get(p.tieGroup!)! : (payouts[p.finishPosition] || 0);
      return {
        playerId: p.playerId,
        playerName: p.playerName,
        position: p.finishPosition,
        // 2026-10-09 — a disqualified entrant (suspended mid-tournament) is paid
        // nothing; his position's share stays unpaid (no redistribution, no mint).
        payout: p.disqualified ? 0 : base,
        userId: p.userId,
        // (No master id here: these results go to every socket in the table
        // rooms — index.ts finds a master id on the entrant record.)
        ...(p.entryId ? { entryId: p.entryId } : {}),
        ...(tied ? { tied: true } : {}),
        ...(p.disqualified ? { disqualified: true } : {}),
      };
    });

    // F7 (2026-10-24) — kept for prizeForEntrant (the runner-up's own bust notice).
    tournament.finalResults = results.map((r) => ({
      playerId: r.playerId, position: r.position, payout: r.payout,
      ...(r.tied ? { tied: true } : {}), ...(r.disqualified ? { disqualified: true } : {}),
    }));

    // 2026-11-25 (owner: "a list ... who busted in each position") — the finish
    // order kept >= 24 h (this record is dropped 10 s / 1 h from now), BEFORE the
    // event: a listener that asks for the standings already finds them. Never throws.
    this.noteFinishedStandings(tournamentId, tournament);

    this.emitEvent(tournamentId, 'tournamentFinished', {
      tournamentId,
      results,
    });

    // Re-create the tournament for next round after a delay. F9 (2026-10-24):
    // the finished record is dropped; a new instance only if none of that
    // template is registering (an on-demand one opened at this one's start).
    const recreate = setTimeout(() => {
      const template = this.templateOf(tournament);
      if (template) {
        this.dropTournament(tournamentId);
        this.recreateTemplateIfNone(template);
      }
    }, 10000);
    (recreate as any)?.unref?.();   // R2 — a pending re-creation never holds the process open

    return { finished: true, position: 1, payout: payouts[1] || 0 };
  }

  getTournament(tournamentId: string): Tournament | undefined {
    return this.tournaments.get(tournamentId);
  }

  getCurrentBlinds(tournamentId: string): BlindLevel | null {
    const tournament = this.tournaments.get(tournamentId);
    if (!tournament) return null;
    return tournament.config.blindLevels[tournament.currentBlindLevel] || null;
  }

  setTableId(tournamentId: string, tableId: string): void {
    const tournament = this.tournaments.get(tournamentId);
    if (tournament) {
      tournament.tableId = tableId;
    }
  }

  // Event system
  onEvent(tournamentId: string, callback: (event: string, data: any) => void): void {
    if (!this.eventCallbacks.has(tournamentId)) {
      this.eventCallbacks.set(tournamentId, []);
    }
    this.eventCallbacks.get(tournamentId)!.push(callback);
  }

  private emitEvent(tournamentId: string, event: string, data: any): void {
    const callbacks = this.eventCallbacks.get(tournamentId) || [];
    for (const cb of callbacks) {
      cb(event, data);
    }
  }

  // Auto-check timed tournaments
  checkTimedTournaments(): string[] {
    const readyToStart: string[] = [];
    for (const [id, t] of this.tournaments) {
      if (t.status === 'registering' && t.config.startInterval > 0) {
        if (Date.now() >= t.nextStartTime && t.players.length >= 2) {
          readyToStart.push(id);
        }
      }
    }
    return readyToStart;
  }

  // ========== Multi-Table Tournament Support ==========

  /** Set all table IDs for a multi-table tournament */
  setTableIds(tournamentId: string, tableIds: string[]): void {
    const t = this.tournaments.get(tournamentId);
    if (t) {
      t.tableIds = [...tableIds];
      // Legacy single-table compat
      if (!t.tableId && tableIds.length > 0) t.tableId = tableIds[0];
    }
  }

  /** Map a player to their current table */
  setPlayerTable(tournamentId: string, playerId: string, tableId: string): void {
    const t = this.tournaments.get(tournamentId);
    if (t) t.playerTableMap.set(playerId, tableId);
  }

  /** Get which table a player is at */
  getPlayerTable(tournamentId: string, playerId: string): string | undefined {
    return this.tournaments.get(tournamentId)?.playerTableMap.get(playerId);
  }

  /** Remove a table from the tournament (after breaking) */
  removeTable(tournamentId: string, tableId: string): void {
    const t = this.tournaments.get(tournamentId);
    if (t) {
      t.tableIds = t.tableIds.filter(id => id !== tableId);
    }
  }

  /**
   * 2026-10-22 (owner: "Build it for Sunday") — a table OPENED in a running
   * tournament (index.ts openQualifierOverflowTable: a qualifier late entrant
   * or re-entrant found every seat alive). Appended to the LIVE tableIds — a
   * new array, like removeTable — only while the tournament is running and only
   * once; the tournament's one event listener (blind-ups, eliminations, the
   * finish, the table retirement) reads the live tableIds, so the table follows
   * it with no second listener. Before, tables were only ever removed.
   * false = not added.
   */
  addTable(tournamentId: string, tableId: string): boolean {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running' || !tableId || t.tableIds.includes(tableId)) return false;
    t.tableIds = [...t.tableIds, tableId];
    return true;
  }

  /** Get alive (non-eliminated) player count */
  getAliveCount(tournamentId: string): number {
    const t = this.tournaments.get(tournamentId);
    if (!t) return 0;
    return t.players.filter(p => !p.eliminated).length;
  }

  /** Get count of active tables */
  getActiveTableCount(tournamentId: string): number {
    return this.tournaments.get(tournamentId)?.tableIds.length || 0;
  }

  /** Get alive players on a specific table */
  getAlivePlayersOnTable(tournamentId: string, tableId: string): TournamentPlayer[] {
    const t = this.tournaments.get(tournamentId);
    if (!t) return [];
    return t.players.filter(p => !p.eliminated && t.playerTableMap.get(p.playerId) === tableId);
  }

  /** Minimum players per table when multiple tables are in play */
  static readonly MIN_TABLE_PLAYERS = 5;

  /**
   * Check if tables should be combined and return the table to break.
   *
   * Rules:
   * 1. If total alive players fit in fewer tables, break the smallest.
   * 2. Any table with fewer than MIN_TABLE_PLAYERS (5) must be broken
   *    when multiple tables are still in play.
   * 3. The final table (only 1 table left) plays with any number of players.
   *
   * 2026-10-10 (P1) — CAPACITY. A table is broken ONLY when the other tables'
   * free seats can hold every player it would move: before this, Rule 2 broke
   * any table under 5 without looking (TA 6 / TB 4 alive: TB's 4 players met 3
   * free seats on TA — one was left seatless while still alive, and the
   * tournament could never finish). `freeSeatsOf(tableId)` = the seats a moved
   * player could take there RIGHT NOW (index.ts counts empty seats plus busted
   * seats it stands up before placing); without it, 9 minus the alive players
   * mapped to that table. When no table can be broken this returns null: the
   * short table plays on short-handed until a bust elsewhere frees seats.
   */
  checkRebalance(tournamentId: string, freeSeatsOf?: (tableId: string) => number): {
    breakTableId: string;
    playersToMove: { playerId: string; playerName: string }[];
  } | null {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.tableIds.length <= 1) return null;

    const alive = this.getAliveCount(tournamentId);
    const tableCount = t.tableIds.length;
    const threshold = (tableCount - 1) * 9;

    // Build table population list
    const tablePops: { tid: string; count: number }[] = [];
    for (const tid of t.tableIds) {
      tablePops.push({ tid, count: this.getAlivePlayersOnTable(tournamentId, tid).length });
    }
    tablePops.sort((a, b) => a.count - b.count);

    const free = new Map<string, number>();
    for (const tp of tablePops) {
      const n = freeSeatsOf ? freeSeatsOf(tp.tid) : 9 - tp.count;
      free.set(tp.tid, Math.max(0, Number.isFinite(n) ? Math.floor(n) : 0));
    }
    /** P1 — can the OTHER tables seat every player `tp` would move? */
    const fits = (tp: { tid: string; count: number }): boolean => {
      let room = 0;
      for (const [tid, n] of free) if (tid !== tp.tid) room += n;
      return room >= tp.count;
    };
    const breakOf = (tp: { tid: string }) => ({
      breakTableId: tp.tid,
      playersToMove: this.getAlivePlayersOnTable(tournamentId, tp.tid)
        .map(p => ({ playerId: p.playerId, playerName: p.playerName })),
    });

    // Rule 1: can we fit everyone in fewer tables?
    if (alive <= threshold) {
      const smallest = tablePops[0];
      if (smallest && fits(smallest)) return breakOf(smallest);
    }

    // Rule 2: any table with < 5 players must be broken (unless it's the final
    // table) — the smallest one whose players the other tables can seat.
    if (tableCount > 1) {
      for (const tp of tablePops) {
        if (tp.count > 0 && tp.count < TournamentManager.MIN_TABLE_PLAYERS && fits(tp)) return breakOf(tp);
      }
    }

    return null;
  }

  /** Set turbo mode for fast AI */
  setTurboMode(tournamentId: string, turbo: boolean): void {
    const t = this.tournaments.get(tournamentId);
    if (t) t.turboMode = turbo;
  }

  isTurboMode(tournamentId: string): boolean {
    return this.tournaments.get(tournamentId)?.turboMode || false;
  }

  /** Get tournament summary for overlay display */
  getTournamentStatus(tournamentId: string): {
    totalPlayers: number;
    alivePlayers: number;
    tables: number;
    blindLevel: number;
    blinds: { sb: number; bb: number; ante: number } | null;
    turbo: boolean;
  } | null {
    const t = this.tournaments.get(tournamentId);
    if (!t) return null;
    const blinds = t.config.blindLevels[t.currentBlindLevel] || null;
    return {
      totalPlayers: t.players.length,
      alivePlayers: this.getAliveCount(tournamentId),
      tables: t.tableIds.length || (t.tableId ? 1 : 0),
      blindLevel: t.currentBlindLevel + 1,
      blinds: blinds ? { sb: blinds.sb, bb: blinds.bb, ante: blinds.ante } : null,
      turbo: t.turboMode,
    };
  }

  /**
   * Full standings roster for the Live Bracket UI (TournamentBracket.jsx). The
   * component treats a non-null finishPosition as ELIMINATED, so we translate
   * the start/alive value 0 -> null. TournamentPlayer.chips is start-only, so we
   * resolve each alive player's LIVE stack from their seat via playerTableMap +
   * tableManager. Eliminated players report 0.
   *
   * 2026-11-25 (owner: "a list ... who busted in each position") — a FINISHED
   * tournament answers too: from its live record while it is kept (+ additive
   * `finishedAt`), then from the roster finishTournament kept (>= 24 h,
   * lobbyLists.FinishedStandingsStore) once the record is dropped. Places are
   * always the STORED finishPosition (ties, hand-for-hand, late-entry shifts:
   * whatever the engine recorded), never recomputed.
   *
   * 2026-11-26 (lobby-lists review fix, finding 4) — additive row flags, the
   * server's own treatment (lobbyLists.standingsPlaceOf, the kept roster's
   * rule too): a DISQUALIFIED entrant (suspended mid-tournament: paid nothing,
   * no qualifier / master result, never the champion) holds no place —
   * finishPosition null + `disqualified: true`, chipCount 0; a TDA TIE keeps its
   * stored place + `tied: true`. Nobody else's place changes.
   *
   * 2026-12-29 (owner: "When people are playing in league or the weekly qualifier
   * they want to know the standings while they play") — with `live` (the socket
   * handler; `viewer` = the account that asks, null = signed out) the answer ALSO
   * says, for the players still in, their chips including the pot of a hand they are
   * in (`stack`) and their table (`table`), marks the asking account's own row (`isYou`) and the
   * places that can still change (`placePending`) and names the event with its
   * numbers (`event`): src/game/liveStandings.ts. Additive:
   * every key and value of before is the same with or without it, and a part
   * that cannot be built is left out (noteStandingsFailure) — it never costs the
   * answer, which everybody at the tables asks for every few seconds.
   */
  getTournamentStandings(tournamentId: string, tableManager: any, live?: { viewer: StandingsViewer }): StandingsAnswer | null {
    const t = this.tournaments.get(tournamentId);
    if (!t) {
      const kept = this.finishedStandings.get(tournamentId);
      if (!kept) return null;
      this.finishedStandings.stats.served++;
      const players: LiveStandingsRow[] = kept.players;   // copies (FinishedStandingsStore.get)
      const own = live ? keptRowIndexOf(kept, live.viewer) : -1;
      if (own >= 0) players[own].isYou = true;
      return {
        tournamentId: kept.tournamentId, name: kept.name, status: kept.status,
        eliminationOrder: kept.eliminationOrder, players, finishedAt: kept.finishedAt,
      };
    }
    const tied = this.tiedPlayerIdsOf(t);
    const rowOf = (p: TournamentPlayer): LiveStandingsRow => {
      const eliminated = !!p.eliminated || (p.finishPosition && p.finishPosition > 0);
      let chipCount = 0;
      if (!eliminated) {
        // 2026-10-21 (gameplay F94) — a SINGLE-table tournament never maps its
        // players (playerTableMap stays empty; only `tableId` is set), so every
        // alive player showed the starting stack: his table is `tableId` then.
        const tid = t.playerTableMap.get(p.playerId) ?? t.tableId ?? undefined;
        const table = tid ? tableManager?.getTable?.(tid) : null;
        // F97 — his LIVE seat first: a qualifier re-entry leaves his old busted
        // seat (occupied, eliminated, 0 chips) on the table under the same
        // playerId, and the first match showed the re-entered player at 0.
        const seats: any[] = Array.isArray(table?.seats) ? table.seats : [];
        const seat = seats.find((s: any) => s?.state === 'occupied' && !s.eliminated && s.playerId === p.playerId)
          ?? seats.find((s: any) => s?.state === 'occupied' && s.playerId === p.playerId);
        chipCount = seat?.chipCount ?? p.chips ?? 0;
      }
      return {
        playerId: p.playerId,
        playerName: p.playerName,
        chipCount,
        ...standingsPlaceOf(p, tied.has(p.playerId)),
      };
    };
    // 2026-12-29 — a row that cannot be read is left out: it never costs the others theirs.
    const entrants: TournamentPlayer[] = [];
    const players: LiveStandingsRow[] = [];
    for (const p of t.players) {
      try {
        players.push(rowOf(p));
        entrants.push(p);
      } catch (e) {
        this.noteStandingsFailure('row', tournamentId, e);
      }
    }
    const answer: StandingsAnswer = {
      tournamentId,
      name: t.config.name,
      status: t.status,
      eliminationOrder: t.eliminationOrder || [],
      players,
      // 2026-11-25 — additive, a finished tournament only: when it finished (ms).
      ...(t.status === 'finished' && t.finishedAt !== null ? { finishedAt: t.finishedAt } : {}),
    };
    if (live) this.addLiveStandings(answer, t, entrants, tableManager, live.viewer);
    return answer;
  }

  private lastSeenStacksOf(t: Tournament): Map<string, LastSeen> {
    let seen = this.lastSeenStacks.get(t);
    if (!seen) this.lastSeenStacks.set(t, seen = new Map());
    return seen;
  }

  private seatsNow(t: Tournament, tableManager: any, onError: (e: unknown) => void): EventSeats {
    return eventSeatsOf({
      // A single-table tournament keeps only `tableId` (F94).
      tableIds: t.tableIds.length > 0 ? t.tableIds : (t.tableId ? [t.tableId] : []),
      tableOf: (id) => tableManager?.getTable?.(id),
      settledHoldingsOf: this.settledHoldingsOf,
      mappedTableOf: (playerId) => t.playerTableMap.get(playerId),
      onError,
    });
  }

  /**
   * 2026-12-29 — the chips of the players still in, together (the pots of the hands being
   * played included): what the tables' clock works the average stack out of. null = not
   * being played, a table cannot be read, or somebody was never at a seat yet.
   */
  chipsStillIn(tournamentId: string, tableManager: any): number | null {
    const t = this.tournaments.get(tournamentId);
    if (!t || t.status !== 'running') return null;
    let unread = false;
    const seats = this.seatsNow(t, tableManager, () => { unread = true; });
    return unread ? null : chipsStillIn(t.players, seats, this.lastSeenStacksOf(t));
  }

  /**
   * 2026-12-29 — the live part of a standings answer (`answer.players[i]` is
   * `entrants[i]`'s row): his own row, the places that are still open, the stacks
   * and tables of the players still in, the event. Each part stands alone: one that
   * fails is left out.
   */
  private addLiveStandings(
    answer: StandingsAnswer, t: Tournament, entrants: TournamentPlayer[], tableManager: any, viewer: StandingsViewer,
  ): void {
    const tournamentId = answer.tournamentId;
    try {
      // By ACCOUNT (local user id, else master id) — never by a name, two players can share one.
      const own = viewer ? this.entryOfAccount(tournamentId, viewer) : undefined;
      const at = own ? entrants.indexOf(own) : -1;
      if (at >= 0) answer.players[at].isYou = true;
    } catch (e) {
      this.noteStandingsFailure('own_row', tournamentId, e);
    }
    try {
      const pending = t.status === 'running' ? this.placePendingOf : null;
      if (pending) entrants.forEach((p, i) => { if (p.eliminated && pending(tournamentId, p.playerId)) answer.players[i].placePending = true; });
    } catch (e) {
      this.noteStandingsFailure('place_pending', tournamentId, e);
    }
    let tables = 0;
    if (t.status === 'running') {   // registering: nobody has a stack yet; finished: nobody is still in
      try {
        const seats = this.seatsNow(t, tableManager, (e) => this.noteStandingsFailure('table', tournamentId, e));
        tables = addStacksAndTables(answer.players, entrants, seats, this.lastSeenStacksOf(t));
      } catch (e) {
        this.noteStandingsFailure('stacks', tournamentId, e);
      }
    }
    try {
      const event = this.liveStandingsEventOf ? this.liveStandingsEventOf(tournamentId, tables) : null;
      if (event) answer.event = event;
    } catch (e) {
      this.noteStandingsFailure('event', tournamentId, e);
    }
  }
}
