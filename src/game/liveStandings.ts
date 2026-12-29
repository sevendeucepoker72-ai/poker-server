/**
 * Owner 2026-12-29 ("When people are playing in league or the weekly qualifier
 * they want to know the standings while they play. It should show", and which
 * league: "Online league") - what the `tournamentStandings` answer says while an
 * event is being played, on top of what it always said (lobbyLists.StandingsRow):
 *
 *   on the row of a player STILL IN
 *     stack    his chips INCLUDING what he has in the pot of the hand being
 *              played now, until he folds it (`chipCount` stays the seat's
 *              chips without the pot);
 *     table    the number of the table he sits at;
 *   on the asking account's own row (still in, out or finished)
 *     isYou    true - by ACCOUNT, never by a name; on nobody else's row;
 *   on the row of a player who went out in a hand-for-hand hand that is not over
 *   at every table yet
 *     placePending  true - `finishPosition` can still change when the hand is
 *              settled (two players out in the same hand are placed by the chips
 *              they started it with), so the app shows no place until then;
 *   beside the rows, at an online qualifier / Online League night only
 *     event    which event it is, what it pays and its numbers.
 *
 * Pure: it reads the seats, tables and records it is handed - no cards, no
 * clock, no DB, no socket. TournamentManager.getTournamentStandings puts it
 * together, index.ts publicTournamentStandings decides what leaves the server.
 *
 * Why the pot counts: what a player has put into a hand he is still in can come
 * back to him. So nobody's place jumps with every bet and an all-in player is
 * never at 0. Who FOLDS has lost it that moment: his stack is what lies in front
 * of him, the number on his own plate at the table (after folding is when he looks
 * at the standings). At every moment the stacks of the players still in, plus what
 * the folded ones have in the hands being played, add up to entries x the starting
 * stack (tests/liveStandings.test.ts checks it after every action of played hands).
 */
import { tableNoOf } from '../broadcast/broadcastSnapshot';
import { isLeagueEvent } from './qualifierSchedule';
import type { FinishedStandingsRecord, StandingsRow } from './lobbyLists';
import type { TournamentStatus } from './TournamentManager';

/** One row of the answer: the row of before + what is added while the event is played. */
export interface LiveStandingsRow extends StandingsRow {
  /** Only a player still in: his chips incl. what he has in the pot of the hand being played now, until he folds it. */
  stack?: number;
  /** Only a player still in who has a seat: his table's number (tableNoOf, as on the stream). */
  table?: number;
  /** The asking account's own entry (only ever `true`). */
  isYou?: true;
  /** Out in a hand-for-hand hand that is not settled yet: his place is not final (only ever `true`). */
  placePending?: true;
}

/** Which online event the standings belong to, and its numbers (the same ones the tables' clock shows). */
export interface StandingsEvent {
  kind: 'league' | 'qualifier';
  type: string;
  leagueId: string | null;
  leaguePoints: boolean | null;
  leaguePrize: string | null;
  leagueAwardsMinField: number | null;
  /** Championship seats per place ({"1": 3, "2": 2, ...}), or null = the standard award. */
  seatPackage: Record<number, number> | null;
  /** The last place that wins a seat; 0 = none (a league night). */
  seatsForTop: number;
  entries: number;
  playersLeft: number;
  avgStack: number | null;
  startingStack: number;
  level: number | null;
  bb: number | null;
  /** Tables with at least one player still in (0 once the event is over). */
  tables: number;
  /** A late entry or a re-entry is still taken: whoever is out can still move down a place. */
  lateEntryOpen: boolean;
}

/** What getTournamentStandings answers. */
export interface StandingsAnswer {
  tournamentId: string;
  name: string;
  status: TournamentStatus;
  eliminationOrder: string[];
  players: LiveStandingsRow[];
  finishedAt?: number;
  event?: StandingsEvent;
}

/** The account that asks (index.ts tournamentViewerOf); null = signed out. */
export type StandingsViewer = { userId?: number; masterUserId?: string | null } | null | undefined;

/** A seat as the standings read it: no cards (by type). */
export interface StandingsSeatView {
  state?: string;
  playerId?: string;
  eliminated?: boolean;
  folded?: boolean;
  chipCount?: number;
  totalInvestedThisHand?: number;
}
/** A table as the standings read it: no deck, no board, no cards (by type). */
export interface StandingsTableView {
  config?: { tableName?: string };
  seats?: ReadonlyArray<StandingsSeatView | null | undefined>;
  isHandInProgress?(): boolean;
}

/** A whole number of chips, never below 0 (anything that is not a number is 0). */
export function wholeChips(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

const isSettled = (settled: number | null | undefined): settled is number => typeof settled === 'number' && Number.isFinite(settled);

/**
 * The chips a seat stands for now: its own, plus what it has put into the hand
 * being played - as long as it has not folded.
 *
 * Nothing is added once a hand is over: the engine pays the pot and sets every
 * totalInvestedThisHand back to 0 in one go (PokerTable.determineWinners) before
 * anybody can ask, and a table with no hand in progress never counts it.
 *
 * `settled` = what the seat holds in a hand that is STUCK in Showdown after a
 * payout fault (index.ts restingShowdownHoldings): the pot may already be in the
 * winners' chips, and adding the invested chips would count it twice.
 */
export function seatStackOf(seat: StandingsSeatView, handInProgress: boolean, settled?: number | null): number {
  if (isSettled(settled)) return wholeChips(settled);
  return wholeChips(seat.chipCount) + (handInProgress && seat.folded !== true ? wholeChips(seat.totalInvestedThisHand) : 0);
}

/** What a seat has folded into the hand being played: in nobody's stack until the pot is won. */
export function foldedChipsOf(seat: StandingsSeatView, handInProgress: boolean, settled?: number | null): number {
  return handInProgress && seat.folded === true && !isSettled(settled) ? wholeChips(seat.totalInvestedThisHand) : 0;
}

/** A seat an entrant has at one of the event's tables. */
export interface EventSeat {
  tableId: string;
  tableNo: number | null;
  /** Which seat of which table. */
  seat: string;
  stack: number;
  /** Folded into the hand being played (foldedChipsOf). */
  folded: number;
}
/** The entrants' seats, by player id. */
export interface EventSeats {
  /** The seat he plays from. */
  live: Map<string, EventSeat>;
  /** Seats the engine has flagged out (0 chips). A re-entry leaves the one he busted from on its table, under the same id. */
  out: Map<string, EventSeat[]>;
}
/** The chips a player still in was last seen with, and at which seat (null = at none since he came back in). */
export interface LastSeen {
  stack: number;
  seat: string | null;
}

/**
 * Every entrant's seats at the event's tables: ONE pass over the tables, so an
 * answer never searches them per player. Two live seats of one player (never in
 * play): the one his table map names. A table that cannot be read is skipped
 * (`onError`), it never costs the other tables theirs.
 */
export function eventSeatsOf(o: {
  tableIds: ReadonlyArray<string>;
  tableOf: (tableId: string) => StandingsTableView | null | undefined;
  settledHoldingsOf?: ((table: any) => ReadonlyArray<number> | null) | null;
  mappedTableOf?: (playerId: string) => string | undefined;
  onError?: (e: unknown) => void;
}): EventSeats {
  const live = new Map<string, EventSeat>();
  const out = new Map<string, EventSeat[]>();
  o.tableIds.forEach((tableId, index) => {
    try {
      const table = o.tableOf(tableId);
      if (!table || !Array.isArray(table.seats)) return;
      const inHand = typeof table.isHandInProgress === 'function' && table.isHandInProgress() === true;
      const settled = inHand && o.settledHoldingsOf ? o.settledHoldingsOf(table) : null;
      const tableNo = tableNoOf(table.config?.tableName, index);
      table.seats.forEach((s: StandingsSeatView | null | undefined, i: number) => {
        if (!s || s.state !== 'occupied' || !s.playerId) return;
        const paid = settled ? settled[i] : null;
        const at: EventSeat = { tableId, tableNo, seat: `${tableId}#${i}`, stack: seatStackOf(s, inHand, paid), folded: foldedChipsOf(s, inHand, paid) };
        if (s.eliminated) out.set(s.playerId, [...(out.get(s.playerId) ?? []), at]);
        else if (!live.has(s.playerId) || o.mappedTableOf?.(s.playerId) === tableId) live.set(s.playerId, at);
      });
    } catch (e) {
      o.onError?.(e);
    }
  });
  return { live, out };
}

/** An entrant as the live rows read him (TournamentPlayer). */
export interface StandingsEntrant {
  playerId: string;
  chips?: number;
  eliminated?: boolean;
  finishPosition?: number;
}

/**
 * Still in: not out, no place recorded (the rule `chipCount` goes by). A player staff
 * removed who bought back in is still in too: he plays with new chips, although his
 * entry keeps `disqualified` (and with it no result at the finish, as before).
 */
export function isStillIn(p: StandingsEntrant): boolean {
  return !p.eliminated && !(typeof p.finishPosition === 'number' && p.finishPosition > 0);
}

/**
 * What a player still in has now, and at which seat. His LIVE seat always wins.
 * A flagged-out seat counts only when it is the one he was playing from (0 chips,
 * its bust check still to run) - any other one is an entry he busted before and
 * came back from, never what he has now. A player without a seat at this moment
 * (he is being moved) keeps the chips he was last seen with (`lastSeen`, kept up
 * to date here), else what his entry started with.
 */
function holdingOf(p: StandingsEntrant, seats: EventSeats, lastSeen: Map<string, LastSeen>): { stack: number; seat: EventSeat | null } {
  const last = lastSeen.get(p.playerId);
  const seat = seats.live.get(p.playerId) ?? seats.out.get(p.playerId)?.find((s) => !last || s.seat === last.seat);
  if (!seat) return { stack: wholeChips(last ? last.stack : p.chips), seat: null };
  lastSeen.set(p.playerId, { stack: seat.stack, seat: seat.seat });
  return { stack: seat.stack, seat };
}

/**
 * The chips of all players still in, together: the stacks the list shows and what is
 * folded into the hands being played (it is won when they are over, so the average does
 * not go down and up with every hand). Entries x the starting stack, less what left the
 * game with its owner (removed for sitting out, a no-show, a ban). null = somebody was
 * never seen at a seat yet.
 */
export function chipsStillIn(entrants: ReadonlyArray<StandingsEntrant>, seats: EventSeats, lastSeen: Map<string, LastSeen>): number | null {
  let all = 0;
  for (const p of entrants) {
    if (!isStillIn(p)) continue;
    const { stack, seat } = holdingOf(p, seats, lastSeen);
    all += stack + (seat ? seat.folded : 0);
    if (!lastSeen.has(p.playerId)) return null;
  }
  return all;
}

/**
 * `stack` and `table` onto the rows of the players still in (`rows[i]` is
 * `entrants[i]`'s row; holdingOf); every other row stays as it is, and a player
 * without a seat has no table. Returns how many tables have a player still in.
 */
export function addStacksAndTables(
  rows: ReadonlyArray<LiveStandingsRow>, entrants: ReadonlyArray<StandingsEntrant>,
  seats: EventSeats, lastSeen: Map<string, LastSeen>,
): number {
  const tables = new Set<string>();
  rows.forEach((row, i) => {
    const p = entrants[i];
    if (!isStillIn(p)) { lastSeen.delete(p.playerId); return; }
    const { stack, seat } = holdingOf(p, seats, lastSeen);
    row.stack = stack;
    if (!seat) return;
    if (seat.tableNo !== null) row.table = seat.tableNo;
    tables.add(seat.tableId);
  });
  return tables.size;
}

/** The parts of a qualifier registry entry (index.ts QualifierTournamentReg) the event block reads. */
export interface StandingsEventSource {
  qualifierType: string;
  leagueId?: string | null;
  leaguePoints?: boolean | null;
  leaguePrize?: string | null;
  leagueAwardsMinField?: number | null;
  seatPackage?: Record<number, number> | null;
}

/**
 * The `event` block. Its numbers are COPIED from the tables' own clock
 * (`tournamentClock`: entries, playersLeft, avgStack, level, bb, paidPlaces) and
 * never worked out again here, so the list and the clock cannot disagree. The
 * league fields and the seat package are the lobby card's (null at a qualifier /
 * without a package). null = no clock to read: the answer then has no block.
 */
export function standingsEventBlock(o: {
  qt: StandingsEventSource; clock: Record<string, unknown> | null | undefined; startingStack: number; tables: number; lateEntryOpen?: boolean;
}): StandingsEvent | null {
  const { qt, clock } = o;
  if (!clock) return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const league = isLeagueEvent(qt);
  return {
    kind: league ? 'league' : 'qualifier',
    type: String(qt.qualifierType),
    leagueId: league ? (qt.leagueId ?? null) : null,
    leaguePoints: league ? (qt.leaguePoints ?? null) : null,
    leaguePrize: league ? (qt.leaguePrize ?? null) : null,
    leagueAwardsMinField: league ? (qt.leagueAwardsMinField ?? null) : null,
    seatPackage: qt.seatPackage || null,
    seatsForTop: Math.max(0, num(clock.paidPlaces) ?? 0),
    entries: num(clock.entries) ?? 0,
    playersLeft: num(clock.playersLeft) ?? 0,
    avgStack: num(clock.avgStack),
    startingStack: o.startingStack,
    level: num(clock.level),
    bb: num(clock.bb),
    tables: o.tables,
    lateEntryOpen: o.lateEntryOpen === true,
  };
}

/**
 * Which row of a KEPT finished roster is the asking account's (-1 = none). The
 * roster keeps its entrants' account keys beside its rows, in the same order, but
 * only of entrants who have one: as many keys as rows (every league night and
 * qualifier: nobody enters without an account) = key i is row i. Fewer (a Sit &
 * Go with bots) = nothing says whose row is whose, so no row is marked. Nothing
 * new is stored for this. The rule is entryOfAccount's: local user id, else
 * master id.
 */
export function keptRowIndexOf(rec: Pick<FinishedStandingsRecord, 'players' | 'accounts'>, viewer: StandingsViewer): number {
  if (!viewer || !Array.isArray(rec.accounts) || rec.accounts.length !== rec.players.length) return -1;
  return rec.accounts.findIndex((a) =>
    (viewer.userId !== undefined && a.userId !== undefined && a.userId === viewer.userId)
    || (!!viewer.masterUserId && !!a.masterUserId && String(a.masterUserId) === String(viewer.masterUserId)));
}
