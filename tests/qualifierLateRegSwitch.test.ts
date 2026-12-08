/**
 * 2026-12-06 — the tournament director's LATE-ENTRY SWITCH (cross-repo contract
 * part A, poker-server half). Owner, Sun 2026-12-06 ~11:40 AM MT, verbatim:
 * "Also need a switch to open registration without restarting the server".
 *
 *   GET  /api/qualifiers/late-reg[?qualifierId=]  → {success, qualifiers: LateRegStatus[]}
 *   POST /api/qualifiers/late-reg {qualifierId?, mode:'open'|'closed'|'auto', until?, by?}
 *        → {success, changed, lateReg: LateRegStatus}
 *
 * X-Internal-Token (fails closed: 403). 'open' reopens late entry AND re-entry
 * (whatever closed them) and suppresses every automatic close until `until`
 * (or the normal 2:00 PM close; past it an `until` is required, at most start +
 * 6 h) and ends hand-for-hand; 'closed' closes them now (reason 'director'),
 * refused before any credit is consumed; 'auto' clears the switch and applies
 * the rules at once. Every accepted POST is logged, audited (durable) and
 * counted; a change tells the table rooms and every lobby; changed:false tells
 * nobody.
 *
 * Runs the REAL src/index.ts source (sliced + transpiled: the switch block, the
 * entry handler, the lobby item and pushes, the tick, the close notice) with the
 * REAL TournamentManager and PokerTables, and the REAL pure qualifierSchedule /
 * broadcastSnapshot modules. The hand-for-hand release on real tables is
 * tests/rebalanceSafety.test.ts H23 / H24.
 */
import { PokerTable } from '../src/game/PokerTable';
import { TournamentManager } from '../src/game/TournamentManager';
import {
  parseMasterSchedule, qualifierWindows, qualifierStatusOf, seatsForTopOf, qualifierStructure, qualifierBlindLevels,
  seatsForTopWith, seatsWonAt, QUALIFIER_BASE_STACK, QUALIFIER_LATE_REG_MS, QUALIFIER_MAX_REENTRIES, qualifierReEntriesLeft,
  parseQualifierOverflowCapUpdate, qualifierOverflowCapLabel,
  QUALIFIER_LATE_REG_SWITCH_MAX_MS, denverClockText, qualifierLateRegReopenedText, QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT,
  QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT, parseQualifierLateRegUntil, cleanQualifierLateRegBy, handForHandApplies,
  qualifierLateRegClosedTimeText, qualifierLateRegExtendedText,
} from '../src/game/qualifierSchedule';
import { samplePresence, partitionByPresence, QUALIFIER_PRESENCE_LEAD_MS, noShowsSeatedAbsent, presentNeededToStart } from '../src/game/qualifierNoShow';
import { SRC, slice, fnSrc, handlerSrc, load, flush } from './helpers/indexSource';
import { registrantNamesOf, qualifierResultsPointer } from '../src/game/lobbyLists';
import { buildProgramData } from '../src/broadcast/broadcastSnapshot';
import { resolveEventKey } from '../src/broadcast/eventKey';
import { qualifierWorld } from './helpers/broadcastWorld';
import { createHash, timingSafeEqual } from 'crypto';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const QS: Record<string, any> = require('../src/game/qualifierSchedule');

const WEEKLY = '0e10e632-5a4c-4d0d-a5e9-b785266149fb';
const MASTER_BODY = {
  success: true,
  data: {
    schedule: [
      { id: WEEKLY, name: 'Weekly Qualifier', type: 'weekly', clientQualifierId: 'weekly-qualifier', scheduledAt: '2026-10-11T12:00:00.000Z', weekStarting: '2026-10-05T00:00:00.000Z', status: 'open' },
    ],
  },
};
const H = 3600_000;
const M = 60_000;
const LATE = QUALIFIER_LATE_REG_MS;
const ALICE = 101;
const BOB = 102;
const TOKEN = 't';
/** Sunday's seat package: top 10 (the early close at 10 left). */
const PKG = { 1: 3, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 };
const BY = 'Josh H. (ab12cd34)';

// ─────────────────────────── the pure pieces ───────────────────────────
describe('qualifierSchedule — the switch\'s pure pieces', () => {
  it('denverClockText: the Denver wall clock, 12-hour (MST in December, MDT in July)', () => {
    expect(denverClockText(Date.parse('2026-12-06T21:00:00.000Z'))).toBe('2:00 PM');
    expect(denverClockText(Date.parse('2026-12-06T22:30:00.000Z'))).toBe('3:30 PM');
    expect(denverClockText(Date.parse('2026-12-06T19:05:00.000Z'))).toBe('12:05 PM');
    expect(denverClockText(Date.parse('2026-12-06T18:00:00.000Z'))).toBe('11:00 AM');
    expect(denverClockText(Date.parse('2026-12-07T07:00:00.000Z'))).toBe('12:00 AM');
    expect(denverClockText(Date.parse('2026-07-05T18:30:00.000Z'))).toBe('12:30 PM');
    expect(qualifierLateRegReopenedText(Date.parse('2026-12-06T22:00:00.000Z'))).toBe('Late entry and re-entry are open again until 3:00 PM MT.');
    // 2026-12-08 — the director moved the end of a late entry that was still open: "extended" (or,
    // moved EARLIER by an API until, "now close at"); never "open again".
    expect(qualifierLateRegExtendedText(Date.parse('2026-12-06T22:00:00.000Z'))).toBe('Late entry and re-entry are extended until 3:00 PM MT.');
    expect(qualifierLateRegExtendedText(Date.parse('2026-12-06T22:00:00.000Z'), Date.parse('2026-12-06T21:00:00.000Z'))).toBe('Late entry and re-entry are extended until 3:00 PM MT.');
    expect(qualifierLateRegExtendedText(Date.parse('2026-12-06T20:30:00.000Z'), Date.parse('2026-12-06T21:00:00.000Z'))).toBe('Late entry and re-entry now close at 1:30 PM MT.');
    expect(qualifierLateRegExtendedText(Date.parse('2026-12-06T22:00:00.000Z'), NaN)).toBe('Late entry and re-entry are extended until 3:00 PM MT.');
    expect(qualifierLateRegExtendedText(Date.parse('2026-12-06T22:00:00.000Z'), null)).toBe('Late entry and re-entry are extended until 3:00 PM MT.');
    expect(QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT).toBe('Late entry and re-entry are now closed by the tournament director.');
    expect(QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT).toBe('Late entry and re-entry were closed by the tournament director.');
    expect(qualifierLateRegClosedTimeText(Date.parse('2026-12-06T21:00:00.000Z'))).toBe('Late entry and re-entry are now closed: it is past the normal 2:00 PM MT close.');
    expect(QUALIFIER_LATE_REG_SWITCH_MAX_MS).toBe(6 * H);
  });

  it('parseQualifierLateRegUntil: absent = null; an ISO time WITH a zone; anything else refused', () => {
    for (const v of [undefined, null, '']) expect(parseQualifierLateRegUntil(v)).toEqual({ ok: true, until: null });
    expect(parseQualifierLateRegUntil('2026-12-06T22:00:00.000Z')).toEqual({ ok: true, until: Date.parse('2026-12-06T22:00:00.000Z') });
    expect(parseQualifierLateRegUntil('2026-12-06T15:00-07:00')).toEqual({ ok: true, until: Date.parse('2026-12-06T22:00:00.000Z') });
    expect(parseQualifierLateRegUntil(' 2026-12-06T22:00:00Z ')).toEqual({ ok: true, until: Date.parse('2026-12-06T22:00:00.000Z') });
    for (const v of ['2026-12-06T15:00', '2026-12-06', 'tomorrow', '3 PM', 1765058400000, {}, [], true, '2026-13-45T99:00:00Z']) {
      expect({ v, r: parseQualifierLateRegUntil(v) }).toEqual({ v, r: { ok: false } });
    }
  });

  it('cleanQualifierLateRegBy: printable ASCII only, trimmed, at most 80; nothing left = null', () => {
    expect(cleanQualifierLateRegBy('  Josh H. (ab12cd34) ')).toBe('Josh H. (ab12cd34)');
    expect(cleanQualifierLateRegBy('José — TD\n')).toBe('Jos  TD');
    expect(cleanQualifierLateRegBy('x'.repeat(200))).toHaveLength(80);
    for (const v of [undefined, null, '', '   ', 'éé', 42, {}]) expect(cleanQualifierLateRegBy(v)).toBeNull();
  });
});

// ─────────────────────────── TournamentManager ───────────────────────────
describe('TournamentManager.setLateEntryOverride — the state the switch moves (fake clock, Sunday 11:00 AM MST start)', () => {
  const START = Date.parse('2026-12-06T18:00:00.000Z');
  const at = (h: number, m = 0): number => { jest.setSystemTime(START + (h - 11) * H + m * M); return Date.now(); };
  beforeEach(() => { jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }); at(11); });
  afterEach(() => { jest.useRealTimers(); });

  function tmField(n: number) {
    const tm = new TournamentManager();
    tm.lateEntryBubbleOf = () => QS.qualifierLateRegCloseRule(START, 'weekly', 10);
    const tid = tm.createTournament({ name: 'Q', buyIn: 0, prizePool: 0, maxPlayers: 200, startInterval: 0, blindLevels: [{ sb: 25, bb: 50, ante: 0, duration: 720 }], startingChips: 50_000 } as any);
    for (let i = 0; i < n; i++) tm.registerPlayer(tid, `p${i}`, `P${i}`, `s${i}`, undefined, `m-${i}`);
    expect(tm.startTournament(tid)).toBeTruthy();
    const closes: any[] = [];
    tm.onEvent(tid, (ev, d) => { if (ev === 'lateEntryClosedAtBubble') closes.push(d); });
    const t = tm.getTournament(tid)!;
    let next = 0;
    const bust = () => { const p = t.players.find((x) => !x.eliminated && x.playerId === `p${next}`)!; next++; tm.eliminatePlayer(tid, p.playerId); };
    return { tm, tid, t, closes, bust };
  }

  it('open: an early close is cleared and none fires while held open (elimination, tick, lazy read, entry tap); the peak is still recorded; a late entry and a re-entry are taken', () => {
    const f = tmField(12);
    at(13, 10);
    f.bust(); f.bust();                                                       // 12 → 10: closed at 10 (elimination)
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toMatchObject({ trigger: 'elimination', alive: 10 });
    expect(f.tm.addLateEntrant(f.tid, 'late1', 'L1', 'sl1', 50_000, { masterUserId: 'm-l1' })).toBeNull();
    expect(f.tm.setLateEntryOverride(f.tid, 'open', { by: BY })).toBe(true);
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toBeNull();
    expect(f.tm.lateEntryOverrideOf(f.tid)).toEqual({ mode: 'open', at: Date.now(), by: BY, until: null });
    expect(f.tm.lateEntryOpenUntil(f.tid)).toBeNull();
    expect(f.tm.lateEntryCloseArmed(f.tid)).toBe(false);
    expect(f.tm.addLateEntrant(f.tid, 'late1', 'L1', 'sl1', 50_000, { masterUserId: 'm-l1' })).not.toBeNull();   // 11
    expect(f.tm.reinstateForReentry(f.tid, 'p0', 50_000)).toBe(true);                                               // 12
    expect(f.tm.addLateEntrant(f.tid, 'late2', 'L2', 'sl2', 50_000, { masterUserId: 'm-l2' })).not.toBeNull();   // 13
    expect(f.tm.getAliveCount(f.tid)).toBe(13);
    f.bust(); f.bust(); f.bust(); f.bust();                                   // 13 → 9: nothing closes
    expect(f.tm.getAliveCount(f.tid)).toBe(9);
    expect(f.tm.closeLateEntryIfDue(f.tid)).toBeNull();                       // the tick
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toBeNull();                   // a lazy read
    expect(f.closes).toHaveLength(1);                                         // only the first close
    expect(f.t.lateEntryPeakAlive).toBe(13);                                  // kept being recorded while held open (was 12)
    // The same 'open' again keeps the first record (its `at`).
    const first = f.tm.lateEntryOverrideOf(f.tid)!.at;
    at(13, 20);
    f.tm.setLateEntryOverride(f.tid, 'open', { by: 'someone else' });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ at: first, by: BY });
    // A new `until` replaces it.
    f.tm.setLateEntryOverride(f.tid, 'open', { until: START + 4 * H });
    expect(f.tm.lateEntryOpenUntil(f.tid)).toBe(START + 4 * H);
    // A copy, never the live record.
    (f.tm.lateEntryOverrideOf(f.tid) as any).mode = 'closed';
    expect(f.tm.lateEntryOverrideOf(f.tid)!.mode).toBe('open');
  });

  it('closed: trigger director, both locks refuse, kept when repeated; auto clears only a DIRECTOR close and applies a due close at once (its event); not running = false', () => {
    const f = tmField(12);
    at(12);
    expect(f.tm.setLateEntryOverride(f.tid, 'closed', { by: BY })).toBe(true);
    const rec = f.tm.lateEntryClosedAtBubble(f.tid)!;
    expect(rec).toEqual({ at: Date.now(), alive: 12, closeAtAlive: 10, playerId: null, trigger: 'director' });
    expect(f.tm.addLateEntrant(f.tid, 'late1', 'L1', 'sl1', 50_000, { masterUserId: 'm-l1' })).toBeNull();
    f.bust();
    expect(f.tm.reinstateForReentry(f.tid, 'p0', 50_000)).toBe(false);
    at(12, 5);
    f.tm.setLateEntryOverride(f.tid, 'closed');
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toBe(f.t.lateEntryClosed);
    expect(f.tm.lateEntryClosedAtBubble(f.tid)!.at).toBe(rec.at);             // kept
    expect(f.closes).toEqual([]);                                             // the switch emits nothing itself
    // auto before 1:00 PM: reopened (nothing due).
    f.tm.setLateEntryOverride(f.tid, 'auto');
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toBeNull();
    expect(f.tm.lateEntryOverrideOf(f.tid)).toBeNull();
    // closed again, the field down to 10, then auto after 1:00 PM: closes AT ONCE (not_before) —
    // review fix S-SRV-2: QUIETLY over the director's close (no event: it was never open in between).
    f.tm.setLateEntryOverride(f.tid, 'closed');
    f.bust();                                                                 // 11 → 10 while closed: no automatic close
    expect(f.closes).toEqual([]);
    at(13, 10);
    const closedBefore = f.tm.lateEntryBubbleStats.closed;
    f.tm.setLateEntryOverride(f.tid, 'auto');
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toMatchObject({ trigger: 'not_before', alive: 10, playerId: null });
    expect(f.closes).toEqual([]);                                             // quiet: no 'lateEntryClosedAtBubble'
    expect(f.tm.lateEntryBubbleStats.closed).toBe(closedBefore + 1);          // still counted (a close recorded)
    // auto keeps an AUTOMATIC close.
    f.tm.setLateEntryOverride(f.tid, 'auto');
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toMatchObject({ trigger: 'not_before' });
    expect(f.closes).toEqual([]);
    // auto over an OPEN switch (not a director close): a due close is recorded WITH its event.
    f.tm.setLateEntryOverride(f.tid, 'open');
    expect(f.tm.lateEntryClosedAtBubble(f.tid)).toBeNull();
    f.tm.setLateEntryOverride(f.tid, 'auto');
    expect(f.closes).toEqual([expect.objectContaining({ trigger: 'not_before', alive: 10, playerId: null })]);
    expect(f.tm.setLateEntryOverride('no-such', 'open')).toBe(false);
    expect(f.tm.setLateEntryOverride(f.tid, 'bogus' as any)).toBe(false);
    expect(f.tm.lateEntryOverrideOf('no-such')).toBeNull();
    expect(f.tm.lateEntryOpenUntil('no-such')).toBeNull();
  });

  it('lateEntryClosedRecord (review fix S-SRV-1): the close AS RECORDED — a due close is NOT applied by it (no event), a copy', () => {
    const f = tmField(12);
    at(12);
    f.bust(); f.bust();                                                       // 12 → 10 before 1:00 PM: nothing closes
    at(13);
    jest.setSystemTime(Date.now() + 5_000);                                   // 1:00:05 PM: due, not applied yet
    expect(f.tm.lateEntryClosedRecord(f.tid)).toBeNull();
    expect(f.closes).toEqual([]);
    expect(f.t.lateEntryClosed ?? null).toBeNull();
    const rec = f.tm.lateEntryClosedAtBubble(f.tid)!;                         // the applying read
    expect(rec).toMatchObject({ trigger: 'not_before', alive: 10 });
    expect(f.closes).toHaveLength(1);
    expect(f.tm.lateEntryClosedRecord(f.tid)).toEqual(rec);
    expect(f.tm.lateEntryClosedRecord(f.tid)).not.toBe(rec);                  // a copy
    expect(f.tm.lateEntryClosedRecord('no-such')).toBeNull();
  });

  it('2026-12-08 afterClose ("reopened" vs "extended"): stored with "open", kept for the open streak (a new until keeps it), a true always wins, cleared by "closed" / "auto"; absent when not told', () => {
    const f = tmField(12);
    at(13, 10);
    // Not told: no key at all (the record stays exactly as before).
    f.tm.setLateEntryOverride(f.tid, 'open', { by: BY });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toEqual({ mode: 'open', at: Date.now(), by: BY, until: null });
    f.tm.setLateEntryOverride(f.tid, 'auto');
    // Held open while it was still open: false, kept across a new until; a later true (a close inside the streak) wins.
    f.tm.setLateEntryOverride(f.tid, 'open', { afterClose: false });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ mode: 'open', afterClose: false });
    f.tm.setLateEntryOverride(f.tid, 'open', { until: START + 4 * H, afterClose: false });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ until: START + 4 * H, afterClose: false });
    f.tm.setLateEntryOverride(f.tid, 'open', { until: START + 5 * H });                       // not told: kept
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ until: START + 5 * H, afterClose: false });
    f.tm.setLateEntryOverride(f.tid, 'open', { until: START + 4.5 * H, afterClose: true });   // a close in the streak
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ until: START + 4.5 * H, afterClose: true });
    // Reopened after a close: true, kept across a new until told false (the rooms heard "open again").
    f.tm.setLateEntryOverride(f.tid, 'closed');
    expect(f.tm.lateEntryOverrideOf(f.tid)).toEqual({ mode: 'closed', at: Date.now(), by: null, until: null });
    f.tm.setLateEntryOverride(f.tid, 'open', { afterClose: true });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ mode: 'open', afterClose: true });
    f.tm.setLateEntryOverride(f.tid, 'open', { until: START + 4 * H, afterClose: false });
    expect(f.tm.lateEntryOverrideOf(f.tid)).toMatchObject({ until: START + 4 * H, afterClose: true });
    f.tm.setLateEntryOverride(f.tid, 'auto');
    expect(f.tm.lateEntryOverrideOf(f.tid)).toBeNull();
  });
});

// ─────────────────────────── the real index.ts paths ───────────────────────────
const SWITCH = slice('// ===== Director late-entry switch (2026-12-06) =====', '// ===== end director late-entry switch =====\n');
const optFnSrc = (signature: string): string => (SRC.includes(signature) ? fnSrc(signature) : '');
const CODE = [
  fnSrc('function applyQualifierSchedule('),
  fnSrc('function qualifierEventFor('),
  fnSrc('function qualifierListItem('),
  fnSrc('function qualifierList('),
  fnSrc('function qualifierLobbyListFields('),
  fnSrc('function releaseQualifierRegistration('),
  fnSrc('function socketsOfMaster('),
  slice('/** R2 (TOURNEY-9) — the answer when a qualifier seat would take over', '\n  return null;\n}\n'),
  slice('const qualifierCancellations = { cancelled: 0, creditsRefunded: 0 };', '\n}\n'),
  fnSrc('function markQualifierFinished('),
  fnSrc('function qualifierOfTournament('),
  fnSrc('function qualifierResultOf('),
  fnSrc('function pruneFinishedQualifiers('),
  slice('const qualifierNoShows = { released: 0, toldOnSignIn: 0 };', '\n    return 0;\n  }\n}\n'),
  slice('const QUALIFIER_START_TIMER_LEAD_MS', ';\n'),
  slice('const qualifierStartTimers = new Map', ';\n'),
  optFnSrc('function closeQualifierLateEntryIfDue('),
  fnSrc('function tickQualifierAutoStart('),
  slice('const postedQualifierResults = new Set<string>();', '\n}\n'),
  fnSrc('function emitTournamentFinishedToEntrants('),
  fnSrc('function socketPlaysLiveSeatElsewhere('),
  fnSrc('function tournamentEntrantPlayerId('),
  slice('const buyInsOnDeadSocket = {', '\n  return true;\n}\n'),
  fnSrc('function tournamentLiveSeatIndex('),
  fnSrc('function tournamentLiveSeatOf('),
  fnSrc('function tournamentSeatIsPlaceable('),
  fnSrc('function vacateBustedTournamentSeat('),
  fnSrc('function seatQualifierReentrantOnBustedSeat('),
  slice('const qualifierOverflowTables = new Map', ';\n'),
  slice('const qualifierOverflow = {', ';\n'),
  slice('const qualifierOverflowTableNumbers = new Map', ';\n'),
  fnSrc('function tournamentFreeSeats('),
  fnSrc('function nextQualifierTableNumber('),
  fnSrc('function openQualifierOverflowTable('),
  fnSrc('function closeUnusedQualifierOverflowTable('),
  fnSrc('function seatQualifierLateEntrantOnOverflowTable('),
  fnSrc('function seatQualifierReentrantOnOverflowTable('),
  fnSrc('function qualifierOverflowSeatFlags('),
  fnSrc('function startFreshTournamentTable('),
  fnSrc('function setQualifierOverflowTablesMax('),
  fnSrc('function internalTokenMatches('),
  fnSrc('function qualifierLateEntryBubbleOf('),
  fnSrc('function noteQualifierLateRegClosedAtBubble('),
  // The switch itself: its state, status, apply, the POST route and the GET route function.
  SWITCH,
].join('\n');
const HANDLERS = ['registerQualifierTournament', 'unregisterQualifierTournament', 'getQualifierTournaments']
  .map((ev) => handlerSrc(ev, '\n  });\n')).join('\n  ');

function world() {
  const qualifierTournaments = new Map<string, any>();
  const tm = new TournamentManager();
  const tables = new Map<string, PokerTable>();
  const authSessions = new Map<string, any>();
  const playerSessions = new Map<string, any>();
  const multiTableSessions = new Map<string, any[]>();
  const sockets = new Map<string, any>();
  const globalEmits: Array<[string, any]> = [];
  const roomEmits: Array<[string, string, any]> = [];
  const audits: Array<{ actor: string; action: string; d: any }> = [];
  const consumed: Array<{ masterId: string; tier: string; label: string }> = [];
  const creditRefunds: string[] = [];
  const logs: string[] = [];
  const wallet = new Map<number, number>([[ALICE, 100_000], [BOB, 100_000]]);
  const tournamentTables = new Map<string, string>();
  const qualifiedPlayers = new Map<string, Array<{ playerId: string; creditCount: number }>>();
  const routes = new Map<string, (req: any, res: any) => void>();
  // Hand-for-hand, recorded (the real release on real tables: rebalanceSafety H23 / H24).
  const handForHandStates = new Map<string, any>();
  const released: Array<[string, string]> = [];
  const hfh = { endReason: null as string | null };
  let creditN = 0;
  const env: Record<string, string> = { INTERNAL_NOTIFY_TOKEN: TOKEN, MASTER_API_URL: 'https://master.test' };
  const scope: Record<string, unknown> = {
    qualifierTournaments, tournamentManager: tm, authSessions, playerSessions, multiTableSessions, spectators: new Map(),
    tableManager: { getTable: (id: string) => tables.get(id), createQuickTable: () => { throw new Error('no overflow here'); }, removeTable: (id: string) => tables.delete(id) },
    io: {
      emit: (ev: string, d: any) => globalEmits.push([ev, d]),
      to: (room: string) => ({ emit: (ev: string, d: any) => roomEmits.push([room, ev, d]) }),
      sockets: { sockets },
    },
    qualifierSyncStats: { syncs: 0, failures: 0, lastSyncAt: null, listed: 0, cancelledOffSchedule: 0 },
    qualifierWindows, qualifierStatusOf, seatsForTopOf, seatsForTopWith, seatsWonAt, qualifierStructure, QUALIFIER_BASE_STACK,
    qualifierEventConfig: QS.qualifierEventConfig, leagueFinishFrameFields: QS.leagueFinishFrameFields,
    registrantNamesOf, qualifierResultsPointer,
    QUALIFIER_MAX_REENTRIES, qualifierReEntriesLeft, qualifiedPlayers,
    samplePresence, partitionByPresence, QUALIFIER_PRESENCE_LEAD_MS, noShowsSeatedAbsent, presentNeededToStart,
    assertPlayable: async () => null,
    isPlayerQualified: async () => true,
    consumeQualifierCreditOnMaster: async (masterId: string, tier: string, _q: string, label: string) => {
      consumed.push({ masterId, tier, label });
      return { consumed: true, creditId: `credit-${++creditN}` };
    },
    refundQualifierCreditOnMaster: async (id: string) => { creditRefunds.push(id); return true; },
    realClientIp: (s: any) => s.ip || '10.0.0.1',
    seatNameForSocket: (s: any) => authSessions.get(s.id)?.displayName || 'Player',
    progressionManager: { getOrCreateProgress() {} },
    publicNameOf: (n: unknown) => String(n ?? 'Player'),
    detachSocketFromOtherTables() {}, broadcastGameState() {},
    startQualifierTournament: () => ({ tournamentId: 'TQ', tableIds: ['Q9'], tableCount: 1 }),
    noteFinishedTournament: () => ({ finishedAt: Date.now(), entrants: [] }),
    finishedEntrantIsAccount: () => false,
    tournamentFinishedNotices: { roomBroadcasts: 0, entrantSockets: 0 },
    ensureChipsForBuyIn: async (uid: number) => wallet.get(uid) ?? 0,
    deductChips: async (uid: number, a: number) => { const h = wallet.get(uid) ?? 0; if (h < a) return false; wallet.set(uid, h - a); return true; },
    addChipsToUser: async (uid: number, a: number) => { wallet.set(uid, (wallet.get(uid) ?? 0) + a); return true; },
    auditLog: (actor: string, action: string, d: any) => audits.push({ actor, action, d }),
    PLAYER_SUSPENDED_MESSAGE: 'SUSPENDED', lastQualifierFetch: 1,
    process: { env },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    uuidv4: () => `u${Math.random().toString(36).slice(2, 10)}`,
    console: { log: (l: string) => logs.push(String(l)), warn: (l: string) => logs.push(String(l)), error: (l: string) => logs.push(String(l)) },
    MAX_SEATS: 9, reservedSeats: new Map(), pendingSeatRemovalAfterHand: new Map(), sitOutTracker: new Map(), aiProfiles: new Map(),
    syncSitOutToTable() {}, tournamentHandStartSafety: { bustedSeatsVacated: 0 }, tournamentTables,
    handlePlayerLeave() {}, getGameStateForPlayer: () => ({}), emitGameState() {},
    qualifierOverflowTablesMax: 0,
    fastModeTables: new Map(), tableProgressListeners: new Set(),
    ensureTableProgressListener() {}, scheduleAIAction() {},
    tournamentDealHoldReason: () => null,
    app: { post: (p: string, fn: (req: any, res: any) => void) => { routes.set(p, fn); } },
    createHash, timingSafeEqual, parseQualifierOverflowCapUpdate, qualifierOverflowCapLabel,
    QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT: QS.QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT, qualifierLateRegClosedText: QS.qualifierLateRegClosedText,
    qualifierLateRegCloseRule: QS.qualifierLateRegCloseRule,
    // The switch's pure pieces.
    QUALIFIER_LATE_REG_SWITCH_MAX_MS, denverClockText, qualifierLateRegReopenedText, QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT,
    QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TEXT, parseQualifierLateRegUntil, cleanQualifierLateRegBy,
    qualifierLateRegClosedTimeText: QS.qualifierLateRegClosedTimeText,
    qualifierLateRegExtendedText: QS.qualifierLateRegExtendedText,
    handForHandStates,
    handForHandEndReason: () => hfh.endReason,
    releaseHandForHand: (tid: string, why: string) => { released.push([tid, why]); handForHandStates.delete(tid); },
    handForHandFailed: (tid: string, where: string, e: unknown) => { throw new Error(`handForHandFailed ${tid} ${where} ${String(e)}`); },
  };
  const loaded = load(`${CODE}\nfunction wire(socket) {\n  ${HANDLERS}\n}`, scope, `{
    wire, applyQualifierSchedule, qualifierList, tickQualifierAutoStart, tellQualifierNoShowReleases, qualifierNoShowNotices,
    qualifierLateEntryBubbleOf, noteQualifierLateRegClosedAtBubble, qualifierLateRegBubble,
    applyQualifierLateRegSwitch, qualifierLateRegStatus, qualifierLateRegSwitchEvents, qualifierLateRegGetRoute, qualifierLateRegSwitchStats,
  }`);
  const m = loaded.exports;
  const emitted: Array<[string, string, any]> = [];
  const mkSocket = (id: string, userId: number | null, master: string | null, name = 'Player') => {
    const handlers: Record<string, (...a: any[]) => any> = {};
    const s: any = {
      id, connected: true, handlers, rooms: new Set<string>(), ip: `10.0.0.${sockets.size + 2}`,
      on: (ev: string, fn: any) => { handlers[ev] = fn; },
      emit: (ev: string, p: any) => emitted.push([id, ev, p]),
      join(r: string) { s.rooms.add(r); }, leave(r: string) { s.rooms.delete(r); },
    };
    sockets.set(id, s);
    if (userId !== null) authSessions.set(id, { userId, username: `${name.toLowerCase()}.x`, masterUserId: master ?? undefined, displayName: name });
    m.wire(s);
    return s;
  };
  const of = (sid: string, ev: string) => emitted.filter(([s, e]) => s === sid && e === ev).map(([, , p]) => p);
  const sync = (at: number) => {
    const body = JSON.parse(JSON.stringify(MASTER_BODY));
    body.data.schedule[0].scheduledAt = new Date(at).toISOString();
    m.applyQualifierSchedule(parseMasterSchedule(body), Date.now());
  };
  /** POST /api/qualifiers/late-reg through the REAL route: {status, body}. token null = no header. */
  const post = (body: unknown, token: string | null = TOKEN) => {
    const out: { status: number; body: any } = { status: 200, body: null };
    const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
    routes.get('/api/qualifiers/late-reg')!({ headers: token === null ? {} : { 'x-internal-token': token }, body }, res);
    return out;
  };
  /** GET /api/qualifiers/late-reg through the REAL route function (registered before '/api/qualifiers/:tier'). token null = no header. */
  const get = (query: Record<string, string> = {}, token: string | null = TOKEN) => {
    const out: { status: number; body: any } = { status: 200, body: null };
    const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
    m.qualifierLateRegGetRoute({ headers: token === null ? {} : { 'x-internal-token': token }, query }, res);
    return out;
  };
  const logEvents = (ev: string) => logs.filter((l) => l.includes(`"event":"${ev}"`)).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  return {
    m, tm, tables, scope, env, qualifierTournaments, authSessions, sockets, emitted, globalEmits, roomEmits, audits, consumed, creditRefunds,
    logs, logEvents, mkSocket, of, sync, post, get, tournamentTables, handForHandStates, released, hfh, stubbed: loaded.stubbed,
  };
}

/**
 * A RUNNING weekly with Sunday's package (top 10), started `ago` ms ago (default 2 h 10 min:
 * 1:10 PM for an 11:00 AM start — the early close armed; late entry open until 2:00 PM), on
 * two 9-seat tables: `n` entrants user-301.. (master m-301..), the first `busted` out earlier.
 * TournamentManager asks the REAL qualifierLateEntryBubbleOf and its close reaches the REAL
 * notice (the bootstrap listener's branch, forwarded here). (r2Qualifiers' bubbleField.)
 */
function field(n = 14, busted = 2, ago = 2 * H + 10 * M) {
  const w = world();
  // A brand-new event past its late window is never opened by the sync: listed earlier, then moved.
  w.sync(Date.now() - Math.min(ago, 2 * H));
  const qt = w.qualifierTournaments.get(WEEKLY);
  expect(qt).toBeTruthy();
  qt.scheduledAt = new Date(Date.now() - ago).toISOString();
  qt.seatPackage = PKG;
  (w.tm as any).lateEntryBubbleOf = w.m.qualifierLateEntryBubbleOf;
  const tid = w.tm.createTournament({ name: 'Qualifier Tournament', buyIn: 0, prizePool: 0, maxPlayers: 99, startInterval: 0, blindLevels: qualifierBlindLevels(50_000), startingChips: 50_000 } as any);
  const uids = Array.from({ length: n }, (_, i) => 301 + i);
  for (const u of uids) w.tm.registerPlayer(tid, `user-${u}`, `P${u}`, `s${u}`, undefined, `m-${u}`);
  expect(w.tm.startTournament(tid)).toBeTruthy();
  w.tm.onEvent(tid, (ev: string, d: any) => { if (ev === 'lateEntryClosedAtBubble') w.m.noteQualifierLateRegClosedAtBubble(tid, d); });
  const tables: PokerTable[] = [];
  for (const id of ['Q1', 'Q2']) {
    const t = new PokerTable({ tableId: id, tableName: id, smallBlind: 25, bigBlind: 50, minBuyIn: 50_000, maxBuyIn: 500_000, maxPlayers: 9 } as any);
    w.tables.set(id, t);
    w.tournamentTables.set(id, tid);
    tables.push(t);
  }
  w.tm.setTableIds(tid, ['Q1', 'Q2']);
  uids.forEach((u, i) => {
    const t = tables[i % 2];
    expect(t.sitDown(Math.floor(i / 2), `P${u}`, 50_000, `user-${u}`, false, true)).toBe(true);
    w.tm.setPlayerTable(tid, `user-${u}`, t.config.tableId);
  });
  Object.assign(qt, {
    status: 'running', tournamentId: tid,
    players: uids.map((u) => ({ playerId: `user-${u}`, masterPlayerId: `m-${u}`, playerName: `P${u}`, phone: '', socketId: `s${u}`, consumedCreditId: `c-${u}` })),
  });
  const bust = (pid: string) => {
    for (const t of tables) {
      const i = t.seats.findIndex((s) => s.state === 'occupied' && !s.eliminated && s.playerId === pid);
      if (i < 0) continue;
      t.seats[i].chipCount = 0;
      (t.seats[i] as any).eliminated = true;
      w.tm.eliminatePlayer(tid, pid);
      return;
    }
    throw new Error(`no live seat for ${pid}`);
  };
  for (let i = 0; i < busted; i++) bust(`user-${uids[i]}`);
  const start = new Date(qt.scheduledAt).getTime();
  const alive = () => w.tm.getAliveCount(tid);
  const liveSeats = (pid: string) => tables.flatMap((t) => t.seats.filter((s) => s.state === 'occupied' && !s.eliminated && s.playerId === pid));
  const closeAudits = () => w.audits.filter((a) => a.action === 'QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE');
  const switchAudits = () => w.audits.filter((a) => a.action === 'QUALIFIER_LATE_REG_SWITCH');
  const toasts = (kind?: string) => w.roomEmits.filter(([, ev, d]) => ev === 'serverAnnouncement' && (!kind || d.kind === kind));
  const updates = () => w.globalEmits.filter(([ev]) => ev === 'qualifierTournamentUpdate').map(([, d]) => d);
  const item = (now?: number) => w.m.qualifierList(null, now)[0];
  return { w, qt, tid, tables, bust, alive, liveSeats, closeAudits, switchAudits, toasts, updates, item, start };
}
const enter = (s: any) => s.handlers.registerQualifierTournament({ qualifierId: WEEKLY, playerName: 'x' });
const last = (w: any, sid: string) => w.of(sid, 'qualifierRegistrationResult').slice(-1)[0];
const iso = (ms: number) => new Date(ms).toISOString();
const directorRefusal = () => expect.objectContaining({
  success: false, code: 'registration_closed', reason: 'director', qualifierId: WEEKLY,
  error: 'Late entry and re-entry were closed by the tournament director.', lateRegClosedAt: expect.any(String),
});

describe('POST / GET /api/qualifiers/late-reg — auth and refusals (nothing changes)', () => {
  it('403 forbidden without a token, with a wrong one, and with NO token configured (fails closed) — GET and POST; never counted, nothing changed', () => {
    const x = field();
    for (const tok of [null, '', 'nope', 'tt']) {
      expect(x.w.post({ mode: 'closed' }, tok)).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
      expect(x.w.get({}, tok)).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    }
    x.w.env.INTERNAL_NOTIFY_TOKEN = '';
    expect(x.w.post({ mode: 'closed' }, '')).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    expect(x.w.post({ mode: 'closed' }, TOKEN)).toEqual({ status: 403, body: { success: false, error: 'forbidden' } });
    expect(x.w.get({}, TOKEN).status).toBe(403);
    x.w.env.INTERNAL_NOTIFY_TOKEN = '   ';
    expect(x.w.post({ mode: 'closed' }, '   ').status).toBe(403);
    expect(x.w.m.qualifierLateRegSwitchStats).toEqual({ open: 0, closed: 0, auto: 0, unchanged: 0, refused: 0, lastMode: null, lastAt: null });
    expect(x.w.tm.lateEntryOverrideOf(x.tid)).toBeNull();
    expect(x.switchAudits()).toEqual([]);
    expect(x.item().lateRegOpen).toBe(true);
  });

  it('400 bad_mode / bad_until (unparseable, no zone, a number, or sent with closed / auto) — counted refused, nothing changed', () => {
    const x = field();
    for (const mode of [undefined, 'OPEN', 'on', 1, true, null]) {
      expect(x.w.post({ mode })).toEqual({ status: 400, body: { success: false, error: 'bad_mode', message: "mode must be 'open', 'closed' or 'auto'." } });
    }
    for (const until of ['tomorrow', '2026-12-06T15:00', 1765058400000, {}]) {
      expect(x.w.post({ mode: 'open', until })).toMatchObject({ status: 400, body: { success: false, error: 'bad_until' } });
    }
    const later = iso(Date.now() + 30 * M);
    expect(x.w.post({ mode: 'closed', until: later })).toEqual({ status: 400, body: { success: false, error: 'bad_until', message: "until is only for mode 'open'." } });
    expect(x.w.post({ mode: 'auto', until: later }).body.error).toBe('bad_until');
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ refused: 12, open: 0, closed: 0, auto: 0, unchanged: 0, lastMode: null });
    expect(x.w.tm.lateEntryOverrideOf(x.tid)).toBeNull();
    expect(x.switchAudits()).toEqual([]);
    expect(x.w.logEvents('qualifier_late_reg_switch_refused')).toHaveLength(12);
    expect(x.toasts()).toEqual([]);
  });

  it('404 no_running_qualifier / qualifier_not_running; GET [] when none runs', () => {
    const w = world();
    expect(w.post({ mode: 'open' })).toEqual({ status: 404, body: { success: false, error: 'no_running_qualifier' } });
    expect(w.get()).toEqual({ status: 200, body: { success: true, qualifiers: [] } });
    w.sync(Date.now() + H);                                                   // registering, not running
    expect(w.post({ mode: 'open' }).body.error).toBe('no_running_qualifier');
    expect(w.post({ mode: 'open', qualifierId: WEEKLY })).toEqual({ status: 404, body: { success: false, error: 'qualifier_not_running' } });
    expect(w.post({ mode: 'open', qualifierId: 'no-such-id' }).body.error).toBe('qualifier_not_running');
    expect(w.get().body.qualifiers).toEqual([]);
    // Running in the registry, but its tournament is over: not running.
    const x = field();
    x.w.tm.getTournament(x.tid)!.status = 'finished';
    expect(x.w.post({ mode: 'open' })).toEqual({ status: 404, body: { success: false, error: 'qualifier_not_running' } });
  });

  it('409 several_running (+ their ids) without a qualifierId; naming one works; GET lists both, ?qualifierId= one', () => {
    const x = field();
    const tid2 = x.w.tm.createTournament({ name: 'Qualifier Tournament', buyIn: 0, prizePool: 0, maxPlayers: 99, startInterval: 0, blindLevels: qualifierBlindLevels(50_000), startingChips: 50_000 } as any);
    for (const u of [901, 902]) x.w.tm.registerPlayer(tid2, `user-${u}`, `P${u}`, `s${u}`, undefined, `m-${u}`);
    expect(x.w.tm.startTournament(tid2)).toBeTruthy();
    x.w.qualifierTournaments.set('Q-SECOND', { ...x.qt, qualifierId: 'Q-SECOND', masterQualifierId: 'Q-SECOND', tournamentId: tid2, players: [] });
    expect(x.w.post({ mode: 'closed' })).toEqual({ status: 409, body: { success: false, error: 'several_running', qualifierIds: [WEEKLY, 'Q-SECOND'] } });
    expect(x.w.get().body.qualifiers.map((q: any) => [q.qualifierId, q.tournamentId])).toEqual([[WEEKLY, x.tid], ['Q-SECOND', tid2]]);
    expect(x.w.get({ qualifierId: 'Q-SECOND' }).body.qualifiers.map((q: any) => q.qualifierId)).toEqual(['Q-SECOND']);
    expect(x.w.get({ qualifierId: 'nope' }).body.qualifiers).toEqual([]);
    const r = x.w.post({ mode: 'closed', qualifierId: 'Q-SECOND' });
    expect(r).toMatchObject({ status: 200, body: { success: true, changed: true, lateReg: { qualifierId: 'Q-SECOND', mode: 'closed' } } });
    expect(x.w.tm.lateEntryOverrideOf(x.tid)).toBeNull();                     // the other event untouched
  });

  it('409 not_allowed: before the first deal (prestart), an until already past, an until past start + 6 h (+ latestUntil), "open" past the normal close without an until', () => {
    const x = field(14, 2, 3 * H + 30 * M);                                   // 2:30 PM
    const t = x.w.tm.getTournament(x.tid)!;
    t.paused = true;
    t.pauseReason = 'prestart';
    expect(x.w.post({ mode: 'closed' })).toEqual({ status: 409, body: { success: false, error: 'not_allowed', message: 'This tournament has not dealt its first hand yet: entries are still open.' } });
    t.paused = false;
    t.pauseReason = null as any;
    expect(x.w.post({ mode: 'open', until: iso(Date.now() - 1_000) })).toEqual({ status: 409, body: { success: false, error: 'not_allowed', message: 'The time to keep late entry open until has already passed.' } });
    const latest = x.start + 6 * H;
    expect(x.w.post({ mode: 'open', until: iso(latest + 60_000) })).toEqual({ status: 409, body: {
      success: false, error: 'not_allowed', latestUntil: iso(latest),
      message: `Late entry can be held open until ${denverClockText(latest)} MT at the latest (6 hours after the start).`,
    } });
    expect(x.w.post({ mode: 'open' })).toEqual({ status: 409, body: {
      success: false, error: 'not_allowed', latestUntil: iso(latest),
      message: `It is past the normal ${denverClockText(x.start + LATE)} MT close: choose a time to keep late entry open until.`,
    } });
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ refused: 4, open: 0, closed: 0 });
    expect(x.w.tm.lateEntryOverrideOf(x.tid)).toBeNull();
    // Exactly start + 6 h is allowed.
    expect(x.w.post({ mode: 'open', until: iso(latest) }).status).toBe(200);
  });

  it('the Online League is not the switch\'s: not listed, not picked as "the one running", refused not_allowed by name; its card has no override', () => {
    const x = field();
    x.qt.kind = 'league';
    x.qt.qualifierType = 'online_league';
    expect(x.w.get().body.qualifiers).toEqual([]);
    expect(x.w.post({ mode: 'open' })).toEqual({ status: 404, body: { success: false, error: 'no_running_qualifier' } });
    expect(x.w.post({ mode: 'closed', qualifierId: WEEKLY })).toEqual({ status: 409, body: {
      success: false, error: 'not_allowed', message: 'An Online League night keeps its own late-entry window: the switch is for qualifiers only.',
    } });
    expect(x.w.tm.lateEntryOverrideOf(x.tid)).toBeNull();
    const league = x.w.m.qualifierList(null, Date.now(), { includeLeague: true })[0];
    expect(league).toMatchObject({ kind: 'league', lateRegOverride: null });
    // Its late window is still its own (1 hour after its start): unchanged by this work.
    expect(league.lateRegUntil).toBe(iso(qualifierWindows(x.start, 'online_league').lateRegUntil));
  });
});

describe('mode "open" — reopens late entry and re-entry; every automatic close suppressed', () => {
  it('after a seat_bubble close: 200 changed; the buster RE-ENTERS and a new player LATE-ENTERS, one credit each (the credit path unchanged); toast + lobby + log + audit + health', async () => {
    const x = field(14, 3);                                                   // 1:10 PM, 11 alive
    x.bust('user-304');                                                       // 11 → 10: closed (seat_bubble)
    expect(x.closeAudits()).toHaveLength(1);
    const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
    await enter(alice);
    expect(last(x.w, 'SA')).toMatchObject({ success: false, reason: 'seat_bubble' });
    expect(x.w.consumed).toEqual([]);
    await flush();
    const toastsBefore = x.toasts().length;
    const updatesBefore = x.updates().length;
    const r = x.w.post({ mode: 'open', by: `  ${BY}é ` });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, changed: true, lateReg: {
      qualifierId: WEEKLY, tournamentId: x.tid, name: x.qt.qualifierName, qualifierType: 'weekly', scheduledAt: iso(x.start),
      mode: 'open', lateRegOpen: true, lateRegClosedReason: null, lateRegClosedAt: null,
      lateRegUntil: iso(x.start + LATE), lateRegUntilDefault: iso(x.start + LATE),
      lateRegCloseNotBefore: iso(x.start + 2 * H), lateRegCloseAtPlayersLeft: 10, playersLeft: 10, registered: 14,
      finishedInSeatPlaces: 0, handForHand: false,
      override: { mode: 'open', at: expect.any(String), by: BY, until: null },
    } });
    // The rooms: reopened, until the normal 2:00 PM close.
    const reopened = x.toasts('late_reg_reopened');
    expect(reopened.map(([room]) => room).sort()).toEqual(['table:Q1', 'table:Q2']);
    expect(reopened[0][2]).toEqual({
      message: qualifierLateRegReopenedText(x.start + LATE), kind: 'late_reg_reopened', tournamentId: x.tid, qualifierId: WEEKLY,
      at: expect.any(Number), lateRegUntil: iso(x.start + LATE), extended: false,                  // 2026-12-08: a real reopen
    });
    expect(x.toasts().length).toBe(toastsBefore + 2);
    // Every lobby: one update with the live state.
    const ups = x.updates().slice(updatesBefore);
    expect(ups).toEqual([expect.objectContaining({
      qualifierId: WEEKLY, status: 'running', tournamentId: x.tid, lateRegOpen: true, lateRegClosedAt: null, lateRegClosedReason: null,
      lateRegUntil: iso(x.start + LATE), lateRegOverride: 'open', lateRegCloseNotBefore: iso(x.start + 2 * H), lateRegCloseAtPlayersLeft: 10, playersLeft: 10,
      lateRegExtended: false,                                                 // 2026-12-08: reopened after a real close
    })]);
    // Log + durable audit + health.
    const rec = {
      qualifierId: WEEKLY, tournamentId: x.tid, mode: 'open', by: BY, changed: true,
      before: { mode: 'auto', lateRegOpen: false, reason: 'seat_bubble', until: iso(x.start + LATE) },
      after: { mode: 'open', lateRegOpen: true, reason: null, until: iso(x.start + LATE) },
      playersLeft: 10, finishedInSeatPlaces: 0, until: null, handForHandEnded: null,
    };
    expect(x.switchAudits()).toEqual([{ actor: 'internal:late-reg', action: 'QUALIFIER_LATE_REG_SWITCH', d: rec }]);
    expect(x.w.logEvents('qualifier_late_reg_switch')).toEqual([{ event: 'qualifier_late_reg_switch', ...rec }]);
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ open: 1, closed: 0, auto: 0, unchanged: 0, refused: 0, lastMode: 'open', lastAt: expect.any(String) });
    // The buster re-enters (his re-entry) and Alice late-enters: seated, one credit each, nothing refunded.
    const buster = x.w.mkSocket('S304', 304, 'm-304', 'P304');
    await enter(buster);
    expect(last(x.w, 'S304')).toEqual(expect.objectContaining({ success: true, reentry: true }));
    await enter(alice);
    expect(last(x.w, 'SA')).toEqual(expect.objectContaining({ success: true, lateEntry: true }));
    expect(x.liveSeats('user-304')).toHaveLength(1);
    expect(x.liveSeats('user-101')).toHaveLength(1);
    expect(x.w.consumed.map((c) => [c.masterId, c.label])).toEqual([['m-304', 're-entry'], ['m-alice', 'entry']]);
    expect(x.w.creditRefunds).toEqual([]);
    expect(x.alive()).toBe(12);
    // The lobby item: open, the switch named, signup open again.
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegClosedReason: null, lateRegOverride: 'open', lateRegExtended: false, signupOpen: true, playersLeft: 12 });
    // The close's notice that raced the reopen (none here) — and the bubble close stays recorded once.
    expect(x.closeAudits()).toHaveLength(1);
  });

  it('held open: the elimination close, the 1:00 PM tick and the lazy read (lobby, a tap) never close it; a field down to 9 still takes a late entry', async () => {
    const x = field(14, 2);                                                   // 1:10 PM, 12 alive
    expect(x.w.post({ mode: 'open' }).body.changed).toBe(true);
    for (const pid of ['user-303', 'user-304', 'user-305']) x.bust(pid);     // 12 → 9
    expect(x.closeAudits()).toEqual([]);
    x.w.m.tickQualifierAutoStart();                                          // the 30 s tick
    expect(x.closeAudits()).toEqual([]);
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegClosedReason: null, playersLeft: 9, lateRegOverride: 'open' });
    expect(x.w.tm.lateEntryCloseArmed(x.tid)).toBe(false);
    const bob = x.w.mkSocket('SB', BOB, 'm-bob', 'Bob');
    await enter(bob);
    expect(last(x.w, 'SB')).toEqual(expect.objectContaining({ success: true, lateEntry: true }));
    expect(x.alive()).toBe(10);
    await flush();
    expect(x.toasts('late_reg_closed')).toEqual([]);
    expect(x.w.m.qualifierLateRegBubble).toMatchObject({ noticed: 0, refusedBeforeConsume: 0 });
  });

  it('review fix S-SRV-1: a close that is DUE (no tick yet) is NOT applied by the POST\'s own read — "open" holds it open with no close recorded, no toast, no notice, no ticker event', async () => {
    const x = field(14, 4, H);                                                // noon, 10 alive (played above 10)
    x.qt.scheduledAt = iso(Date.now() - 2 * H - 5_000);                       // 1:00:05 PM: due, not applied yet
    expect(x.closeAudits()).toEqual([]);
    const tmEvents: string[] = [];
    x.w.tm.onEvent(x.tid, (ev: string) => { tmEvents.push(ev); });             // what the stream ticker would capture
    const r = x.w.post({ mode: 'open' });
    expect(r.body).toMatchObject({ changed: true, lateReg: { lateRegOpen: true, mode: 'open' } });
    expect(x.switchAudits()[0].d).toMatchObject({ before: { mode: 'auto', lateRegOpen: true, reason: null }, after: { mode: 'open', lateRegOpen: true } });
    await flush();
    expect(x.closeAudits()).toEqual([]);                                      // never recorded
    expect(tmEvents).not.toContain('lateEntryClosedAtBubble');
    expect(x.toasts()).toEqual([]);                                           // the rooms heard "open" and it is open, same end
    expect(x.updates().filter((d) => d.lateRegClosedReason === 'seat_bubble')).toEqual([]);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOpen: true, lateRegOverride: 'open' });
    expect(x.w.logEvents('qualifier_late_reg_closed_notice_skipped')).toEqual([]);
  });

  it('review fix S-SRV-1: a close that is DUE and the director CLOSES: his close and his toast, never the seat_bubble notice / card', async () => {
    const x = field(14, 4, H);
    x.qt.scheduledAt = iso(Date.now() - 2 * H - 5_000);                       // 1:00:05 PM: due, not applied yet
    const r = x.w.post({ mode: 'closed', by: BY });
    expect(r.body).toMatchObject({ changed: true, lateReg: { lateRegOpen: false, lateRegClosedReason: 'director', mode: 'closed' } });
    await flush();
    expect(x.closeAudits()).toEqual([]);
    expect(x.toasts().map(([room, , d]) => [room, d.kind, d.reason, d.message])).toEqual([
      ['table:Q1', 'late_reg_closed', 'director', QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT],
      ['table:Q2', 'late_reg_closed', 'director', QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT],
    ]);
    expect(x.updates().map((d) => d.lateRegClosedReason)).toEqual(['director']);
    expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'director', lateRegOverride: 'closed' });
  });

  it('review fix S-SRV-1: a close RECORDED earlier in the same event-loop turn (its notice still queued), then the switch: "closed" → notice skipped (replaced), the director\'s toast + card only; "open" → skipped (reopened), no "closed", no "open again"', async () => {
    // closed
    const a = field(14, 3);                                                   // 1:10 PM, 11 alive
    a.bust('user-304');                                                       // 11 → 10: closed (seat_bubble), notice QUEUED
    const ra = a.w.post({ mode: 'closed', by: BY });                         // same turn: before the notice runs
    expect(ra.body).toMatchObject({ changed: true, lateReg: { lateRegClosedReason: 'director' } });
    await flush();
    expect(a.closeAudits()).toHaveLength(1);                                  // the elimination's close is a fact (audited)
    expect(a.w.logEvents('qualifier_late_reg_closed_notice_skipped')).toEqual([{ event: 'qualifier_late_reg_closed_notice_skipped', tournamentId: a.tid, why: 'replaced' }]);
    expect(a.toasts().map(([, , d]) => [d.kind, d.reason, d.message])).toEqual([
      ['late_reg_closed', 'director', QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT],
      ['late_reg_closed', 'director', QUALIFIER_LATE_REG_CLOSED_DIRECTOR_TOAST_TEXT],
    ]);
    expect(a.updates().filter((d) => d.lateRegClosedReason === 'seat_bubble')).toEqual([]);
    expect(a.updates().filter((d) => 'lateRegClosedReason' in d).slice(-1)[0]).toMatchObject({ lateRegClosedReason: 'director', lateRegOverride: 'closed' });
    expect(a.w.m.qualifierLateRegBubble).toMatchObject({ noticed: 1, noticesSkipped: 1 });
    // open
    const b = field(14, 3);
    b.bust('user-304');
    const rb = b.w.post({ mode: 'open' });
    expect(rb.body).toMatchObject({ changed: true, lateReg: { lateRegOpen: true, lateRegClosedReason: null } });
    await flush();
    expect(b.w.logEvents('qualifier_late_reg_closed_notice_skipped')).toEqual([{ event: 'qualifier_late_reg_closed_notice_skipped', tournamentId: b.tid, why: 'reopened' }]);
    expect(b.toasts()).toEqual([]);                                           // never told "closed", still open until 2:00 PM
    expect(b.updates().filter((d) => d.lateRegClosedReason === 'seat_bubble')).toEqual([]);
    expect(b.item()).toMatchObject({ lateRegOpen: true, lateRegOverride: 'open', lateRegExtended: true });   // 2026-12-08: nobody heard "closed"
    // A close whose notice DID go out first: "open" → "open again" (the rooms heard "closed").
    const c = field(14, 3);
    c.bust('user-304');
    await flush();
    expect(c.toasts('late_reg_closed')).toHaveLength(2);
    c.w.post({ mode: 'open' });
    expect(c.toasts('late_reg_reopened')).toHaveLength(2);
    expect(c.toasts('late_reg_reopened').map(([, , d]) => [d.message, d.extended])).toEqual([
      [qualifierLateRegReopenedText(c.start + LATE), false], [qualifierLateRegReopenedText(c.start + LATE), false],
    ]);
    expect(c.item()).toMatchObject({ lateRegOpen: true, lateRegExtended: false });
  });

  it('hand-for-hand engaged: ended at once (late_reg_open), recorded in the log / audit; with nothing engaged nothing is released', () => {
    const x = field(14, 2);
    x.w.handForHandStates.set(x.tid, { tournamentId: x.tid });
    const r = x.w.post({ mode: 'open' });
    expect(r.body).toMatchObject({ changed: true, lateReg: { handForHand: false } });
    expect(x.w.released).toEqual([[x.tid, 'late_reg_open']]);
    expect(x.switchAudits()[0].d).toMatchObject({ handForHandEnded: 'late_reg_open' });
    // 'closed' with hand-for-hand engaged and its own test still holding: not released.
    x.w.handForHandStates.set(x.tid, { tournamentId: x.tid });
    x.w.hfh.endReason = null;
    expect(x.w.post({ mode: 'closed' }).body.lateReg.handForHand).toBe(true);
    expect(x.w.released).toHaveLength(1);
    // 'auto' whose test now says it ends (e.g. not_bubble): released with THAT reason.
    x.w.hfh.endReason = 'not_bubble';
    expect(x.w.post({ mode: 'auto' }).body.changed).toBe(true);
    expect(x.w.released).toEqual([[x.tid, 'late_reg_open'], [x.tid, 'not_bubble']]);
    // The switch's wiring: the end reason is a real HandForHandEndReason with a health counter.
    expect(SRC).toContain("| 'not_bubble' | 'late_reg_open';");
    expect(SRC).toContain('not_bubble: 0, late_reg_open: 0 } as Record<HandForHandEndReason, number>,');
  });
});

describe('mode "closed" — closed by the director, refused before any credit', () => {
  it('closes now (reason director): toast + lobby; every late entry and re-entry refused BEFORE a credit is consumed; later busts add no close; hand-for-hand may engage (the gate reads it as closed)', async () => {
    const x = field(14, 2, H);                                                // noon, 12 alive, open
    const r = x.w.post({ mode: 'closed', by: BY });
    expect(r.body).toEqual({ success: true, changed: true, lateReg: expect.objectContaining({
      mode: 'closed', lateRegOpen: false, lateRegClosedReason: 'director', lateRegClosedAt: expect.any(String), lateRegUntil: iso(x.start + LATE),
      override: { mode: 'closed', at: expect.any(String), by: BY, until: null }, playersLeft: 12,
    }) });
    expect(x.toasts('late_reg_closed').map(([room, , d]) => [room, d.message, d.reason])).toEqual([
      ['table:Q1', 'Late entry and re-entry are now closed by the tournament director.', 'director'],
      ['table:Q2', 'Late entry and re-entry are now closed by the tournament director.', 'director'],
    ]);
    expect(x.toasts('late_reg_reopened')).toEqual([]);
    expect(x.updates().slice(-1)).toEqual([expect.objectContaining({
      lateRegOpen: false, lateRegClosedReason: 'director', lateRegClosedAt: r.body.lateReg.lateRegClosedAt, lateRegOverride: 'closed', playersLeft: 12,
    })]);
    expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'director', lateRegClosedAt: r.body.lateReg.lateRegClosedAt, signupOpen: false, lateRegOverride: 'closed' });
    // Taps: a new late entry and a busted player's re-entry — refused, nothing consumed.
    const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
    const buster = x.w.mkSocket('S301', 301, 'm-301', 'P301');
    await enter(alice);
    await enter(buster);
    expect(last(x.w, 'SA')).toEqual(directorRefusal());
    expect(last(x.w, 'S301')).toEqual(directorRefusal());
    expect(x.w.consumed).toEqual([]);
    expect(x.w.creditRefunds).toEqual([]);
    expect(x.w.m.qualifierLateRegBubble).toMatchObject({ refusedBeforeConsume: 2 });
    // Busts to 10 after 1:00 PM: no automatic close on top of the director's.
    x.qt.scheduledAt = iso(Date.now() - 2 * H - 10 * M);
    x.bust('user-303');
    x.bust('user-304');
    expect(x.closeAudits()).toEqual([]);
    expect(x.w.tm.lateEntryClosedAtBubble(x.tid)).toMatchObject({ trigger: 'director' });
    // Hand-for-hand's gate (index.ts handForHandInputs → handForHandApplies) reads it as closed:
    // at 11 alive on 2 tables it applies even before 1:00 PM.
    x.qt.scheduledAt = iso(Date.now() - H);
    expect(handForHandApplies({
      now: Date.now(), lateRegUntil: new Date(x.qt.scheduledAt).getTime() + LATE, alive: 11, seatsForTop: 10, tablesInPlay: 2,
      lateRegClosed: !!x.w.tm.lateEntryClosedAtBubble(x.tid), lateRegCloseArmed: x.w.tm.lateEntryCloseArmed(x.tid),
    })).toBe(true);
    expect(x.switchAudits()[0].d).toMatchObject({ mode: 'closed', by: BY, before: { mode: 'auto', lateRegOpen: true, reason: null }, after: { mode: 'closed', lateRegOpen: false, reason: 'director' } });
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ closed: 1, lastMode: 'closed' });
  });

  it('closing over a seat_bubble close: reason becomes director (changed), lobby updated, no toast (it was already closed)', async () => {
    const x = field(14, 3);
    x.bust('user-304');                                                       // seat_bubble close
    await flush();
    const toasts = x.toasts().length;
    const r = x.w.post({ mode: 'closed' });
    expect(r.body).toMatchObject({ changed: true, lateReg: { lateRegClosedReason: 'director', mode: 'closed' } });
    expect(x.toasts().length).toBe(toasts);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegClosedReason: 'director', lateRegOverride: 'closed' });
  });
});

describe('mode "auto" — the rules again, at once', () => {
  it('after closed (before 1:00 PM, nothing due): reopened — toast + lobby with no override; then after 1:00 PM with 10 left a closed → auto CLOSES AT ONCE, QUIETLY (review fix S-SRV-2: still closed — no second toast, no close audit; the switch\'s lobby push + audit carry seat_bubble)', async () => {
    const x = field(14, 2, H);                                                // noon, 12 alive
    x.w.post({ mode: 'closed' });
    const r = x.w.post({ mode: 'auto' });
    expect(r.body).toMatchObject({ changed: true, lateReg: { mode: 'auto', lateRegOpen: true, lateRegClosedReason: null, override: null } });
    expect(x.toasts('late_reg_reopened').map(([, , d]) => d.message)).toEqual([qualifierLateRegReopenedText(x.start + LATE), qualifierLateRegReopenedText(x.start + LATE)]);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOpen: true, lateRegOverride: null, lateRegClosedReason: null });
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ closed: 1, auto: 1 });
    // Closed again; the field falls to 10; 1:10 PM; auto → the due close is applied at once.
    x.w.post({ mode: 'closed' });
    x.bust('user-303');
    x.bust('user-304');
    expect(x.closeAudits()).toEqual([]);
    x.qt.scheduledAt = iso(Date.now() - 2 * H - 10 * M);
    await flush();
    const toastsBefore = x.toasts().length;
    const a = x.w.post({ mode: 'auto' });
    expect(a.body).toMatchObject({ changed: true, lateReg: { mode: 'auto', lateRegOpen: false, lateRegClosedReason: 'seat_bubble', override: null } });
    expect(x.w.tm.lateEntryClosedAtBubble(x.tid)).toMatchObject({ alive: 10, trigger: 'not_before', playerId: null });
    await flush();
    expect(x.closeAudits()).toEqual([]);                                      // quiet: no QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE
    expect(x.toasts().length).toBe(toastsBefore);                             // the rooms heard "closed by the director": still closed
    expect(x.w.m.qualifierLateRegBubble).toMatchObject({ noticed: 0 });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'seat_bubble', lateRegOverride: null });
    expect(x.switchAudits().slice(-1)[0].d).toMatchObject({
      mode: 'auto', changed: true, before: { mode: 'closed', lateRegOpen: false, reason: 'director' }, after: { mode: 'auto', lateRegOpen: false, reason: 'seat_bubble' },
    });
    const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
    await enter(alice);
    expect(last(x.w, 'SA')).toMatchObject({ success: false, reason: 'seat_bubble' });
    expect(x.w.consumed).toEqual([]);
  });

  it('after open: re-checks AT ONCE (1:10 PM, the field fell to 10 while held open → closed now, seat_bubble)', async () => {
    const x = field(14, 2);                                                   // 1:10 PM, 12 alive
    x.w.post({ mode: 'open' });
    x.bust('user-303');
    x.bust('user-304');                                                       // 10: no close while held open
    expect(x.closeAudits()).toEqual([]);
    const r = x.w.post({ mode: 'auto', by: BY });
    expect(r.body).toMatchObject({ changed: true, lateReg: { mode: 'auto', lateRegOpen: false, lateRegClosedReason: 'seat_bubble' } });
    expect(x.closeAudits()).toHaveLength(1);
    expect(x.switchAudits().slice(-1)[0].d).toMatchObject({ mode: 'auto', before: { mode: 'open', lateRegOpen: true }, after: { mode: 'auto', lateRegOpen: false, reason: 'seat_bubble' } });
    await flush();
    expect(x.toasts('late_reg_closed')).toHaveLength(2);                      // the close's own notice, once per room
  });
});

describe('an "open" with an until — the ONE effective late-window end every gate reads', () => {
  it('2:30 PM (closed by the clock): open until 3:00 PM → late entry and re-entry seated (the handler\'s every gate), the lobby / no-show notice carry 3:00 PM; after 3:00 PM it closes by "time" and a tap is refused with no credit consumed', async () => {
    const x = field(14, 3, 3 * H + 30 * M);                                   // 2:30 PM, 11 alive
    expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time', signupOpen: false });
    const until = x.start + 4 * H;                                            // 3:00 PM
    const r = x.w.post({ mode: 'open', until: iso(until), by: BY });
    expect(r.body).toMatchObject({ success: true, changed: true, lateReg: {
      mode: 'open', lateRegOpen: true, lateRegClosedReason: null, lateRegUntil: iso(until), lateRegUntilDefault: iso(x.start + LATE),
      override: { mode: 'open', by: BY, until: iso(until) },
    } });
    expect(x.toasts('late_reg_reopened')[0][2].message).toBe(qualifierLateRegReopenedText(until));
    expect(x.toasts('late_reg_reopened')[0][2].extended).toBe(false);           // 2026-12-08: closed by the clock first = reopened
    expect(x.item().lateRegExtended).toBe(false);
    expect(x.switchAudits()[0].d).toMatchObject({ until: iso(until), before: { reason: 'time', lateRegOpen: false }, after: { lateRegOpen: true, until: iso(until) } });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOpen: true, lateRegUntil: iso(until), lateRegOverride: 'open' });
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegUntil: iso(until), signupClosesAt: iso(until), signupOpen: true, lateRegOverride: 'open' });
    // The entry handler: a late entry (the signup-window check, isLateReg, the check after the consume) and a
    // re-entry (its check after the consume).
    const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
    await enter(alice);
    expect(last(x.w, 'SA')).toEqual(expect.objectContaining({ success: true, lateEntry: true }));
    const buster = x.w.mkSocket('S301', 301, 'm-301', 'P301');
    await enter(buster);
    expect(last(x.w, 'S301')).toEqual(expect.objectContaining({ success: true, reentry: true }));
    expect(x.w.consumed.map((c) => c.label)).toEqual(['entry', 're-entry']);
    // A no-show told now: late entry open, until 3:00 PM.
    const g = x.w.mkSocket('SG', 901, 'm-ghost', 'Ghost');
    x.w.m.qualifierNoShowNotices.set('m-ghost', [{ qualifierId: WEEKLY, qualifierName: x.qt.qualifierName, lateRegUntil: x.start + LATE, creditRefunded: true, at: Date.now() }]);
    expect(x.w.m.tellQualifierNoShowReleases(g, x.w.authSessions.get('SG'), 'test')).toBe(1);
    expect(x.w.of('SG', 'qualifierCancelled')).toEqual([expect.objectContaining({ lateRegOpen: true, lateRegUntil: iso(until) })]);
    // 3:00:01 PM: closed by the clock (its new end).
    const spy = jest.spyOn(Date, 'now').mockReturnValue(until + 1_000);
    try {
      expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time', lateRegClosedAt: iso(until), signupOpen: false, lateRegOverride: 'open' });
      expect(x.w.get().body.qualifiers[0]).toMatchObject({ mode: 'open', lateRegOpen: false, lateRegClosedReason: 'time', lateRegClosedAt: iso(until) });
      const bob = x.w.mkSocket('SB', BOB, 'm-bob', 'Bob');
      await enter(bob);
      expect(last(x.w, 'SB')).toMatchObject({ success: false, code: 'signup_closed' });
      expect(x.w.consumed).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('review fix S-SRV-3: an extension past 2:00 PM ended by "auto" (closed by the clock at once) is TOLD to the rooms (late_reg_closed, reason time); the extension running out by itself, and "auto" / "closed" after a clock close, stay silent', async () => {
    const x = field(14, 3, 3 * H + 30 * M);                                   // 2:30 PM, closed by the clock
    const until = x.start + 4 * H;                                            // 3:00 PM
    x.w.post({ mode: 'open', until: iso(until), by: BY });
    expect(x.toasts('late_reg_reopened')).toHaveLength(2);                    // "open again until 3:00 PM MT"
    const r = x.w.post({ mode: 'auto', by: BY });
    expect(r.body).toMatchObject({ changed: true, lateReg: {
      mode: 'auto', lateRegOpen: false, lateRegClosedReason: 'time', lateRegClosedAt: iso(x.start + LATE), lateRegUntil: iso(x.start + LATE), override: null,
    } });
    const told = { message: qualifierLateRegClosedTimeText(x.start + LATE), kind: 'late_reg_closed', reason: 'time', tournamentId: x.tid, qualifierId: WEEKLY, at: expect.any(Number) };
    expect(x.toasts('late_reg_closed').map(([room, , d]) => [room, d])).toEqual([['table:Q1', told], ['table:Q2', told]]);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time', lateRegUntil: iso(x.start + LATE), lateRegOverride: null });
    // Silent: 'closed' then 'auto' after a clock close (the rooms already know it is closed).
    const y = field(14, 3, 3 * H + 30 * M);
    expect(y.w.post({ mode: 'closed' }).body).toMatchObject({ changed: true, lateReg: { lateRegClosedReason: 'director' } });
    expect(y.w.post({ mode: 'auto' }).body).toMatchObject({ changed: true, lateReg: { lateRegOpen: false, lateRegClosedReason: 'time' } });
    expect(y.toasts()).toEqual([]);
    // Silent: the extension running out at its own until (as the 2:00 PM close always has).
    const z = field(14, 3, 3 * H + 30 * M);
    z.w.post({ mode: 'open', until: iso(until) });
    const spy = jest.spyOn(Date, 'now').mockReturnValue(until + 1_000);
    try {
      expect(z.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time' });
      expect(z.w.get().body.qualifiers[0]).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time' });
    } finally {
      spy.mockRestore();
    }
    await flush();
    expect(z.toasts('late_reg_closed')).toEqual([]);
  });

  it('an until EARLIER than 2:00 PM shortens the window (closed by "time" at it); an until moved while open is changed + told again; the same until again is unchanged', async () => {
    const x = field(14, 2);                                                   // 1:10 PM
    const soon = Date.now() + 10 * M;
    expect(x.w.post({ mode: 'open', until: iso(soon) }).body).toMatchObject({ changed: true, lateReg: { lateRegOpen: true, lateRegUntil: iso(soon) } });
    expect(x.toasts('late_reg_reopened')).toHaveLength(2);                    // it was open, but its END moved
    // 2026-12-08: it was open — never "open again"; moved EARLIER than 2:00 PM: "now close at".
    expect(x.toasts('late_reg_reopened').map(([, , d]) => [d.message, d.extended])).toEqual([
      [qualifierLateRegExtendedText(soon, x.start + LATE), true], [qualifierLateRegExtendedText(soon, x.start + LATE), true],
    ]);
    expect(x.toasts('late_reg_reopened')[0][2].message).toMatch(/^Late entry and re-entry now close at /);
    // Review fix S2 — a window SHORTENED below the normal close is not "extended" on the card:
    // lateRegExtended null + lateRegShortened true (.online "Late entry open until H:MM PM MT").
    // On 49370c4 the item and push said lateRegExtended true ("Late entry extended - open until 1:20 PM MT").
    expect(x.item()).toMatchObject({ lateRegExtended: null, lateRegShortened: true });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegUntil: iso(soon), lateRegExtended: null, lateRegShortened: true });
    expect(x.w.post({ mode: 'open', until: iso(soon) }).body.changed).toBe(false);
    expect(x.toasts('late_reg_reopened')).toHaveLength(2);
    const later = Date.now() + 20 * M;
    expect(x.w.post({ mode: 'open', until: iso(later) }).body.changed).toBe(true);
    expect(x.toasts('late_reg_reopened')).toHaveLength(4);
    expect(x.toasts('late_reg_reopened').slice(2).map(([, , d]) => [d.message, d.extended])).toEqual([
      [qualifierLateRegExtendedText(later, soon), true], [qualifierLateRegExtendedText(later, soon), true],
    ]);
    expect(x.toasts('late_reg_reopened')[2][2].message).toMatch(/^Late entry and re-entry are extended until /);
    // Later than before but still before 2:00 PM: still a SHORTENED window on the card (vs the normal close).
    expect(x.item()).toMatchObject({ lateRegExtended: null, lateRegShortened: true });
    // Past the normal close (3:00 PM): an extension again — the flag follows the live end, never sticks.
    const pastNormal = x.start + 4 * H;
    expect(x.w.post({ mode: 'open', until: iso(pastNormal) }).body.changed).toBe(true);
    expect(x.item()).toMatchObject({ lateRegExtended: true, lateRegShortened: false });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegExtended: true, lateRegShortened: false });
    expect(x.w.post({ mode: 'open', until: iso(later) }).body.changed).toBe(true);
    expect(x.item()).toMatchObject({ lateRegExtended: null, lateRegShortened: true });
    const spy = jest.spyOn(Date, 'now').mockReturnValue(later + 1);
    try {
      expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time', lateRegClosedAt: iso(later) });
      const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
      await enter(alice);
      expect(last(x.w, 'SA')).toMatchObject({ success: false, code: 'registration_closed' });
      expect(x.w.consumed).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

// 2026-12-08 (owner's pick) — the director opening a late entry that is STILL OPEN is an
// extension: the toast says "extended until H:MM PM MT" (`extended: true`) and the lobby item /
// push carry lateRegExtended true (.online: "Late entry extended - open until H:MM PM MT");
// "open again" / "reopened" only after a real close (any reason). The kind stays
// 'late_reg_reopened' (the contract's code; old clients show any kind's message).
describe('2026-12-08 — "extended" while open, "reopened" only after a real close', () => {
  it('open while still open (1:10 PM, 12 left): no toast (same end), lateRegExtended true on the push + item; then until 3:00 PM: "extended until" to every room; closed / auto / registering: null', () => {
    const x = field(14, 2);                                                   // 1:10 PM, 12 alive, open until 2:00 PM
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegOverride: null, lateRegExtended: null });
    expect(x.w.post({ mode: 'open', by: BY }).body).toMatchObject({ changed: true, lateReg: { lateRegOpen: true } });
    expect(x.toasts()).toEqual([]);
    expect(x.updates()).toEqual([expect.objectContaining({ lateRegOpen: true, lateRegOverride: 'open', lateRegExtended: true, lateRegShortened: false })]);
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegOverride: 'open', lateRegExtended: true, lateRegShortened: false });
    const until = x.start + 4 * H;                                            // 3:00 PM
    expect(x.w.post({ mode: 'open', until: iso(until), by: BY }).body).toMatchObject({ changed: true, lateReg: { lateRegUntil: iso(until) } });
    const told = x.toasts('late_reg_reopened');
    expect(told.map(([room]) => room).sort()).toEqual(['table:Q1', 'table:Q2']);
    expect(told[0][2]).toEqual({
      message: qualifierLateRegExtendedText(until, x.start + LATE), kind: 'late_reg_reopened', tournamentId: x.tid, qualifierId: WEEKLY,
      at: expect.any(Number), lateRegUntil: iso(until), extended: true,
    });
    expect(told[0][2].message).toMatch(/^Late entry and re-entry are extended until \d{1,2}:\d{2} [AP]M MT\.$/);
    expect(told[0][2].message).not.toMatch(/again/);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegUntil: iso(until), lateRegOverride: 'open', lateRegExtended: true });
    expect(x.item()).toMatchObject({ lateRegUntil: iso(until), lateRegExtended: true });
    // The GET status is unchanged (exactly its old fields).
    expect(Object.keys(x.w.get().body.qualifiers[0])).not.toContain('lateRegExtended');
    // closed / auto: no open streak → null.
    x.w.post({ mode: 'closed' });
    expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegOverride: 'closed', lateRegExtended: null });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOverride: 'closed', lateRegExtended: null });
    x.w.post({ mode: 'auto' });
    expect(x.item()).toMatchObject({ lateRegOverride: null, lateRegExtended: null });
    // Then 'open' after the director's own close: a reopen.
    const before = x.toasts('late_reg_reopened').length;
    x.w.post({ mode: 'closed' });
    x.w.post({ mode: 'open' });
    expect(x.toasts('late_reg_reopened').slice(before).slice(-2).map(([, , d]) => [d.message, d.extended])).toEqual([
      [qualifierLateRegReopenedText(x.start + LATE), false], [qualifierLateRegReopenedText(x.start + LATE), false],
    ]);
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegExtended: false });
    // A registering event: null.
    const w = world();
    w.sync(Date.now() + H);
    expect(w.m.qualifierList(null)[0]).toMatchObject({ status: 'registering', lateRegExtended: null });
  });

  it('reopened after a close, then its end moved: the toast says "extended" (the rooms last heard "open again"), the card stays "reopened" for the open streak', async () => {
    const x = field(14, 3);                                                   // 1:10 PM, 11 alive
    x.bust('user-304');                                                       // 10: closed (seat_bubble)
    await flush();
    expect(x.toasts('late_reg_closed')).toHaveLength(2);
    x.w.post({ mode: 'open' });
    expect(x.toasts('late_reg_reopened').map(([, , d]) => d.extended)).toEqual([false, false]);
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegExtended: false });
    const until = x.start + 4 * H;
    x.w.post({ mode: 'open', until: iso(until) });
    expect(x.toasts('late_reg_reopened').slice(2).map(([, , d]) => [d.message, d.extended])).toEqual([
      [qualifierLateRegExtendedText(until, x.start + LATE), true], [qualifierLateRegExtendedText(until, x.start + LATE), true],
    ]);
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegUntil: iso(until), lateRegExtended: false });
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegUntil: iso(until), lateRegExtended: false });
  });

  it('an extension that ran out at its own until (closed by the clock), then "open" again: a REOPEN ("open again", lateRegExtended false)', () => {
    const x = field(14, 2);                                                   // 1:10 PM, open
    const soon = Date.now() + 10 * M;
    x.w.post({ mode: 'open', until: iso(soon) });
    // Review fix S2 — held open (never closed) to 1:20 PM, before the normal 2:00 PM close: shortened, not extended.
    expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegExtended: null, lateRegShortened: true });
    const spy = jest.spyOn(Date, 'now').mockReturnValue(soon + 1_000);
    try {
      expect(x.item()).toMatchObject({ lateRegOpen: false, lateRegClosedReason: 'time', lateRegExtended: null, lateRegShortened: true });
      const again = soon + 30 * M;
      expect(x.w.post({ mode: 'open', until: iso(again) }).body).toMatchObject({ changed: true, lateReg: { lateRegOpen: true, lateRegUntil: iso(again) } });
      expect(x.toasts('late_reg_reopened').slice(2).map(([, , d]) => [d.message, d.extended])).toEqual([
        [qualifierLateRegReopenedText(again), false], [qualifierLateRegReopenedText(again), false],
      ]);
      expect(x.item()).toMatchObject({ lateRegOpen: true, lateRegExtended: false, lateRegShortened: false });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('changed:false — nobody is told', () => {
  it('the same open / closed / auto again: 200 changed:false, no toast, no lobby update; still logged + audited + counted unchanged', () => {
    const x = field(14, 2, H);
    expect(x.w.post({ mode: 'auto' }).body).toMatchObject({ success: true, changed: false, lateReg: { mode: 'auto', lateRegOpen: true } });
    expect(x.toasts()).toEqual([]);
    expect(x.updates()).toEqual([]);
    expect(x.w.post({ mode: 'open' }).body.changed).toBe(true);               // auto → open: the mode moved (no toast: it was open, same end)
    expect(x.toasts()).toEqual([]);
    expect(x.updates()).toHaveLength(1);
    expect(x.w.post({ mode: 'open', by: 'someone else' }).body.changed).toBe(false);
    expect(x.w.post({ mode: 'closed' }).body.changed).toBe(true);
    const t = x.toasts().length;
    const u = x.updates().length;
    expect(x.w.post({ mode: 'closed' }).body).toMatchObject({ changed: false, lateReg: { mode: 'closed', lateRegClosedReason: 'director' } });
    expect(x.toasts().length).toBe(t);
    expect(x.updates().length).toBe(u);
    expect(x.switchAudits().map((a) => [a.d.mode, a.d.changed])).toEqual([['auto', false], ['open', true], ['open', false], ['closed', true], ['closed', false]]);
    expect(x.w.logEvents('qualifier_late_reg_switch')).toHaveLength(5);
    expect(x.w.m.qualifierLateRegSwitchStats).toMatchObject({ open: 1, closed: 1, auto: 0, unchanged: 3, refused: 0, lastMode: 'closed' });
  });
});

describe('the status (GET) and the lobby item', () => {
  it('finishedInSeatPlaces counts the players already OUT inside the seat-winning places (top 10: places 10 and 9 when 8 are left)', () => {
    const x = field(14, 2, H);                                                // noon: nothing closes early
    for (const pid of ['user-303', 'user-304', 'user-305', 'user-306']) x.bust(pid);   // places 12, 11, 10, 9
    expect(x.alive()).toBe(8);
    const s = x.w.get().body.qualifiers[0];
    expect(s).toMatchObject({ playersLeft: 8, registered: 14, finishedInSeatPlaces: 2 });
    expect(x.w.post({ mode: 'open' }).body.lateReg.finishedInSeatPlaces).toBe(2);
    expect(x.switchAudits()[0].d).toMatchObject({ finishedInSeatPlaces: 2, playersLeft: 8 });
  });

  it('GET: exactly the LateRegStatus fields; the lobby item and every lobby push carry lateRegOverride (null = automatic) and the effective end', async () => {
    const x = field(14, 2, H);
    const s = x.w.get().body.qualifiers[0];
    expect(Object.keys(s).sort()).toEqual([
      'finishedInSeatPlaces', 'handForHand', 'lateRegCloseAtPlayersLeft', 'lateRegCloseNotBefore', 'lateRegClosedAt', 'lateRegClosedReason',
      'lateRegOpen', 'lateRegUntil', 'lateRegUntilDefault', 'mode', 'name', 'override', 'playersLeft', 'qualifierId', 'qualifierType',
      'registered', 'scheduledAt', 'tournamentId',
    ]);
    expect(s).toMatchObject({ mode: 'auto', override: null, lateRegOpen: true, lateRegUntil: iso(x.start + LATE), handForHand: false });
    expect(x.item().lateRegOverride).toBeNull();
    const until = x.start + 5 * H;
    x.w.post({ mode: 'open', until: iso(until) });
    expect(x.item()).toMatchObject({ lateRegOverride: 'open', lateRegUntil: iso(until), signupClosesAt: iso(until) });
    // A late entry's own lobby push (broadcastQualifierUpdate) carries it too.
    const alice = x.w.mkSocket('SA', ALICE, 'm-alice', 'Alice');
    await enter(alice);
    expect(x.updates().slice(-1)[0]).toMatchObject({ lateRegOverride: 'open', registeredCount: 15 });
    x.w.post({ mode: 'auto' });
    expect(x.item()).toMatchObject({ lateRegOverride: null, lateRegUntil: iso(x.start + LATE), signupClosesAt: iso(x.start + LATE) });
    // A registering event: no override, the 2:00 PM contract unchanged.
    const w = world();
    w.sync(Date.now() + H);
    expect(w.m.qualifierList(null)[0]).toMatchObject({ status: 'registering', lateRegOverride: null, lateRegOpen: null });
  });
});

describe('the broadcast program (broadcastSnapshot) — the effective end and the director reason', () => {
  function build(w: ReturnType<typeof qualifierWorld>) {
    const r = resolveEventKey(w.world, `q:${w.qualId}`);
    if (!r.ok) throw new Error(`not resolved: ${r.code}`);
    return buildProgramData({ world: w.world, ev: r.ev, channel: 'weekly', now: Date.now(), ticker: [], rankMemory: undefined }).program;
  }
  it('lateReg.until follows the switch\'s until; a director close is closedReason "director"; a world without lateEntryOpenUntil reads the normal end', () => {
    const w = qualifierWorld();
    const normal = qualifierWindows(new Date(w.qt.scheduledAt).getTime(), 'weekly').lateRegUntil;
    expect(build(w).event.lateReg).toEqual({ open: true, until: normal, closedReason: null });
    const until = normal + H;
    w.tm.setLateEntryOverride(w.tid, 'open', { until });
    expect(build(w).event.lateReg).toEqual({ open: true, until: normal, closedReason: null });   // no reader: as before
    (w.world as any).lateEntryOpenUntil = (id: string) => w.tm.lateEntryOpenUntil(id);
    expect(build(w).event.lateReg).toEqual({ open: true, until, closedReason: null });
    w.tm.setLateEntryOverride(w.tid, 'closed');
    expect(build(w).event.lateReg).toEqual({ open: false, until: normal, closedReason: 'director' });
    (w.world as any).lateEntryOpenUntil = () => { throw new Error('boom'); };
    expect(build(w).event.lateReg.until).toBe(normal);
  });
});

describe('wiring + locks', () => {
  it('routes, audit, health, the handler\'s gates, hand-for-hand, broadcast world, manifest tokens', () => {
    // GET registered BEFORE the public ':tier' route (it would answer {tier:'late-reg'} with no token).
    const get = SRC.indexOf("app.get('/api/qualifiers/late-reg', (req, res) => qualifierLateRegGetRoute(req, res));");
    expect(get).toBeGreaterThan(0);
    expect(get).toBeLessThan(SRC.indexOf("app.get('/api/qualifiers/:tier'"));
    expect(SWITCH).toContain("app.post('/api/qualifiers/late-reg', (req, res) => {");
    expect(slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);')).toContain("'QUALIFIER_LATE_REG_SWITCH'");
    expect(SRC).toContain('lateRegSwitch: { ...qualifierLateRegSwitchStats },');
    // The entry handler reads the effective end at every late-window gate.
    const h = handlerSrc('registerQualifierTournament', '\n  });\n');
    expect(h).toContain('const lateRegUntilNow = (): number => {');
    expect(h).toContain('now <= lateRegUntilNow() && !bubbleClosedAtTap');
    expect(h).toContain('|| Date.now() > lateRegUntilNow()) {');
    expect(h).toContain('Date.now() <= lateRegUntilNow() && !bubbleAfterEntryConsume');
    expect(h).toContain("Math.max(windows.signupClosesAt, lateRegUntilNow())");
    expect(h).not.toMatch(/[<>]=? windows\.lateRegUntil/);
    expect(h).toContain("reason: 'director', lateRegClosedAt:");
    // Hand-for-hand's "closed by the clock" waits for the effective end; the broadcast reads it.
    expect(fnSrc('function handForHandInputs(')).toContain('lateRegUntil: tournamentManager.lateEntryOpenUntil?.(tournamentId) ?? qualifierWindows(');
    expect(SRC).toContain('lateEntryOpenUntil: (tid) => tournamentManager.lateEntryOpenUntil?.(tid) ?? null,');
    // Every lobby push carries lateRegOverride.
    expect(fnSrc('function broadcastQualifierUpdate(')).toContain('lateRegOverride: item.lateRegOverride ?? null,');
    expect(fnSrc('function qualifierUpdateCloseRuleFields(')).toContain('lateRegOverride: item.lateRegOverride ?? null,');
    // 2026-12-08 — and lateRegExtended ("extended" vs "reopened"), from the switch's afterClose.
    expect(fnSrc('function broadcastQualifierUpdate(')).toContain('lateRegExtended: item.lateRegExtended ?? null,');
    expect(fnSrc('function qualifierUpdateCloseRuleFields(')).toContain('lateRegExtended: item.lateRegExtended ?? null,');
    // Review fix S2 — and lateRegShortened (held open, never closed, to an end before the normal close).
    expect(fnSrc('function broadcastQualifierUpdate(')).toContain('lateRegShortened: item.lateRegShortened === true,');
    expect(fnSrc('function qualifierUpdateCloseRuleFields(')).toContain('lateRegShortened: item.lateRegShortened === true,');
    expect(SWITCH).toContain('const heardOpenBeforeSwitch = before.lateRegOpen || !!pendingCloseNotice;');
    expect(SWITCH).toContain("{ afterClose: !heardOpenBeforeSwitch }");
    const manifest = require('fs').readFileSync(require('path').join(__dirname, '..', 'canonical-features.txt'), 'utf8');
    for (const tok of [
      '/api/qualifiers/late-reg', 'qualifier_late_reg_switch', 'QUALIFIER_LATE_REG_SWITCH', 'late_reg_reopened', 'lateRegOverride',
      'finishedInSeatPlaces', 'lateRegSwitch', 'late_reg_open', 'Late entry and re-entry are now closed by the tournament director.',
      'Late entry and re-entry were closed by the tournament director.', 'Late entry and re-entry are open again until',
      'qualifier_late_reg_closed_notice_skipped', 'lateEntryOpenUntil',
      // Review fixes S-SRV-1 / S-SRV-3.
      'lateEntryClosedRecord', 'noticesSkipped', 'Late entry and re-entry are now closed: it is past the normal',
      // 2026-12-08 — "extended" vs "reopened".
      'Late entry and re-entry are extended until', 'Late entry and re-entry now close at', 'lateRegExtended',
      // Review fix S2.
      'lateRegShortened',
    ]) expect({ tok, inManifest: manifest.split(/\r?\n/).includes(tok) }).toEqual({ tok, inManifest: true });
    // S-SRV-1: the POST's "before" read is the non-applying one; the queued close notice re-checks the close it noted.
    expect(SWITCH).toContain('const before = qualifierLateRegStatus(qualId, qt, now, false);');
    expect(fnSrc('function noteQualifierLateRegClosedAtBubble(')).toContain('sameAutomaticLateRegClose(cur, data)');
  });

  it('the switch slice resolves nothing it relies on to an inert stub', () => {
    const x = field();
    x.w.post({ mode: 'open' });
    x.w.get();
    const own = [...x.w.stubbed].filter((n) => /lateReg|LateReg|handForHand|denverClock|qualifierWindows|seatsForTop|internalToken/.test(n));
    expect(own).toEqual([]);
  });
});
