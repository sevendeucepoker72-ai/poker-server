/**
 * 2026-12-11 (player discipline step 7, "Report a player" on .online; P7-SPEC section 6 and the
 * full-plan section 11 poker-server item) — src/social/reportPlayer.ts, driven with injected
 * fakes:
 *   - publicId -> local account -> master id; self refused (same local, same master);
 *   - seen together live (a seat now) or stored (a hand record), else not_together;
 *   - the burst (3 a minute) and advisory daily (5 per rolling 24 h) limits;
 *   - ONLY the reported player's chat lines ride along;
 *   - the relay body shape and X-Internal-Token (createMasterRelay over a fake fetch);
 *   - 202 thanks, 409 duplicate, 429 limit; 500 / timeout / network = the retry sentence;
 *   - switch off = reports_off; getReportConfig hides section 6 and is enabled:false when off,
 *     signed out or on a conduct fetch failure;
 *   - subjectName from publicNameOf, cut to 200;
 *   - a non-string chat payload never reaches the ring (the REAL chatMessage handler);
 *   - the stored-together SQL on real Postgres (PGlite; skipped without PGLITE_PATH and
 *     --experimental-vm-modules).
 * Names and ids are invented.
 */
import vm from 'vm';
import {
  createReportPlayer, createReportConfig, createConductSections, createMasterRelay, createStoredTogether, createRollingCounter,
  validateReportPayload, cleanReportText, sectionsFromConduct, onlineReportsEnabled, STORED_TOGETHER_SQL, REPORT_MESSAGES,
  REPORT_RETRY, REPORT_THANKS, REPORT_DUPLICATE, REPORT_LIMIT, REPORT_SIGN_IN, REPORT_NOT_TOGETHER, REPORT_SELF, REPORT_NOT_FOUND,
  REPORT_WAIT, REPORT_OFF, REPORT_INVALID, REPORT_TEXT_REQUIRED, REPORT_TEXT_TOO_LONG, REPORT_TEXT_MAX, DEFAULT_MASTER_API_URL,
  type ReportPlayerDeps, type RelayBody, type RelayOutcome, type TogetherFacts, type ReportSection, type FetchLike,
} from '../src/social/reportPlayer';
import { TableChatRing } from '../src/social/tableChatRing';
import { createWindowRateLimiter } from '../src/auth/rateLimit';
import { handlerSrc, load, SEAT_SESSION_FOR_SRC } from './helpers/indexSource';

const T0 = Date.UTC(2026, 11, 11, 19, 0, 0);
const MIN = 60_000;
const REPORTER_LOCAL = 1414;
const SUBJECT_LOCAL = 2718;
const OTHER_LOCAL = 1732;
const REPORTER_MASTER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SUBJECT_MASTER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const SUBJECT_PID = 'p0123456789abcde';
const REPORTER_PID = 'pfedcba987654321';
const TABLE = 'c0ffee00-0000-4000-8000-000000000001';
const TEXT = 'They kept insulting the table after I asked them to stop.';
const SECTIONS: ReportSection[] = [
  { code: '1', heading: 'Accounts' }, { code: '2', heading: 'Respect' }, { code: '3', heading: 'Etiquette' },
  { code: '4', heading: 'Fair play' }, { code: '5', heading: 'Chat' },
];
const PAYLOAD = { publicId: SUBJECT_PID, tableId: TABLE, ruleCode: '2', text: TEXT, requestId: 'r-1' };
const LIVE: TogetherFacts = { tableKind: 'cash', tournamentId: null, handNumber: 42 };

/** The published Code as GET /conduct/current answers it (codes / headings of Code v1). */
const CONDUCT_BODY = {
  success: true,
  data: {
    version: 1, title: 'Code of Conduct', publishedAt: '2026-12-10T19:00:00.000Z', publishedLabel: 'Dec 10, 2026', content: '...',
    rules: [
      { code: '1.1', section: '1', heading: 'Accounts', item: 'One account per person.', serious: true },
      { code: '1.2', section: '1', heading: 'Accounts', item: 'Keep your details true.', serious: false },
      { code: '2.1', section: '2', heading: 'Respect', item: 'No abuse.', serious: true },
      { code: '3.1', section: '3', heading: 'Etiquette', item: 'Act in turn.', serious: false },
      { code: '4.1', section: '4', heading: 'Fair play', item: 'No collusion.', serious: true },
      { code: '5.1', section: '5', heading: 'Chat', item: 'Keep chat clean.', serious: false },
      { code: '6.1', section: '6', heading: 'The venue', item: 'Respect bar staff.', serious: false },
    ],
    changeSummary: null,
  },
};

interface WorldState {
  enabled: boolean;
  sections: ReportSection[] | null;
  sessions: Map<string, number>;
  reporterMaster: string | null;
  publicIds: Map<string, number>;
  masters: Map<number, string>;
  live: TogetherFacts | null;
  stored: TogetherFacts | null;
  subjectName: string;
  relayAnswer: RelayOutcome | (() => Promise<RelayOutcome>);
}

function world(over: Partial<ReportPlayerDeps> = {}) {
  let clock = T0;
  const ring = new TableChatRing();
  const relayed: RelayBody[] = [];
  const logs: string[] = [];
  const calls = {
    userIdForPublicId: [] as string[], masterIdsFor: [] as number[][], live: [] as unknown[][], stored: [] as unknown[][], names: [] as number[],
  };
  const state: WorldState = {
    enabled: true,
    sections: SECTIONS,
    sessions: new Map([['S1', REPORTER_LOCAL], ['S2', OTHER_LOCAL]]),
    reporterMaster: REPORTER_MASTER,
    publicIds: new Map([[SUBJECT_PID, SUBJECT_LOCAL], [REPORTER_PID, REPORTER_LOCAL]]),
    masters: new Map([[SUBJECT_LOCAL, SUBJECT_MASTER], [REPORTER_LOCAL, REPORTER_MASTER]]),
    live: LIVE,
    stored: null,
    subjectName: 'Sam P.',
    relayAnswer: { status: 202, code: null },
  };
  const deps: ReportPlayerDeps = {
    enabled: () => state.enabled,
    sections: async () => state.sections,
    localUserIdOf: (sid) => state.sessions.get(sid) ?? null,
    masterIdOf: async () => state.reporterMaster,
    userIdForPublicId: async (p) => { calls.userIdForPublicId.push(p); return state.publicIds.get(p) ?? null; },
    masterIdsFor: async (ids) => {
      calls.masterIdsFor.push(ids);
      return new Map(ids.filter((i) => state.masters.has(i)).map((i) => [i, state.masters.get(i)!] as [number, string]));
    },
    liveTogether: (tableId, r, s, sid) => { calls.live.push([tableId, r, s, sid]); return state.live; },
    storedTogether: async (r, t, pid, hint) => { calls.stored.push([r, t, pid, hint]); return state.stored; },
    chatLines: (tableId, subjectLocal) => ring.linesOf(tableId, subjectLocal, 10, clock),
    relay: async (body) => {
      relayed.push(body);
      return typeof state.relayAnswer === 'function' ? state.relayAnswer() : state.relayAnswer;
    },
    publicNameOf: async (id) => { calls.names.push(id); return state.subjectName; },
    burstLimiter: createWindowRateLimiter(3, 60_000),
    dailyCounter: createRollingCounter(),
    now: () => clock,
    log: (l) => logs.push(l),
    ...over,
  };
  const handle = createReportPlayer(deps);
  const send = (data: unknown, sid = 'S1') => handle({ socketId: sid, socket: { id: sid } }, data);
  return {
    state, ring, relayed, logs, calls, send,
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
  };
}

describe('the sentences (P7-SPEC section 2 / 6, copied byte-for-byte)', () => {
  it('match the spec exactly; the thanks carries the real TM sign, never the registered sign; no exclamation marks', () => {
    expect(REPORT_RETRY).toBe('Your report did not go through. Try again in a minute.');
    expect(REPORT_THANKS).toBe('Thanks. Your report went to the American Pub Poker™ office. The player will not be told who reported them. We may not be able to tell you what we decide.');
    expect(REPORT_THANKS).toContain(String.fromCharCode(0x2122));   // the real TM sign, U+2122
    expect(REPORT_DUPLICATE).toBe('You already reported this player for this game. The office has your report.');
    expect(REPORT_LIMIT).toBe('You can send 5 reports a day. Try again tomorrow.');
    expect(REPORT_SIGN_IN).toBe('Sign in to report a player.');
    expect(REPORT_NOT_TOGETHER).toBe('You can report only a player you were at a table with in the last 7 days.');
    expect(REPORT_SELF).toBe("You can't report yourself.");
    expect(REPORT_NOT_FOUND).toBe("We couldn't find that player.");
    expect(REPORT_WAIT).toBe('Please wait a moment, then try again.');
    expect(REPORT_OFF).toBe('Reports are not available right now.');
    expect(REPORT_INVALID).toBe("We couldn't read that report.");
    expect(REPORT_TEXT_REQUIRED).toBe('Tell us what happened.');
    expect(REPORT_TEXT_TOO_LONG).toBe('Please keep it to 1,000 characters.');
    for (const s of [...Object.values(REPORT_MESSAGES), REPORT_THANKS, REPORT_DUPLICATE]) {
      expect(s).not.toContain(String.fromCharCode(0xae));   // the registered sign, never used
      expect(s).not.toContain('!');
    }
  });

  it('ONLINE_REPORTS_ENABLED: only the exact value 1 is on', () => {
    expect(onlineReportsEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    for (const v of ['0', 'true', ' 1', '1 ', 'yes', '']) expect(onlineReportsEnabled({ ONLINE_REPORTS_ENABLED: v } as NodeJS.ProcessEnv)).toBe(false);
    expect(onlineReportsEnabled({ ONLINE_REPORTS_ENABLED: '1' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('reportPlayer: who is who', () => {
  it('resolves publicId -> local -> master and relays exactly the spec body (subject has a master: no subjectName)', async () => {
    const w = world();
    const res = await w.send(PAYLOAD);
    expect(res).toEqual({ ok: true, message: REPORT_THANKS });
    expect(w.calls.userIdForPublicId).toEqual([SUBJECT_PID]);
    expect(w.calls.masterIdsFor).toEqual([[SUBJECT_LOCAL]]);
    expect(w.calls.names).toEqual([]);
    expect(w.relayed).toHaveLength(1);
    const body = w.relayed[0];
    expect(Object.keys(body).sort()).toEqual(['chat', 'onlineRef', 'reporterMasterId', 'ruleCode', 'subjectMasterId', 'subjectName', 'subjectPublicId', 'text']);
    expect(body).toEqual({
      reporterMasterId: REPORTER_MASTER,
      subjectMasterId: SUBJECT_MASTER,
      subjectPublicId: SUBJECT_PID,
      subjectName: null,
      ruleCode: '2',
      text: TEXT,
      onlineRef: { tableId: TABLE, tableKind: 'cash', tournamentId: null, handNumber: 42, handSource: 'live' },
      chat: [],
    });
    expect(Object.keys(body.onlineRef).sort()).toEqual(['handNumber', 'handSource', 'tableId', 'tableKind', 'tournamentId']);
  });

  it('master ids go out in their one canonical spelling (a hyphen-less upper-case spelling is canonicalised)', async () => {
    const w = world();
    w.state.reporterMaster = REPORTER_MASTER.replace(/-/g, '').toUpperCase();
    w.state.masters.set(SUBJECT_LOCAL, SUBJECT_MASTER.toUpperCase());
    expect((await w.send(PAYLOAD)).ok).toBe(true);
    expect(w.relayed[0].reporterMasterId).toBe(REPORTER_MASTER);
    expect(w.relayed[0].subjectMasterId).toBe(SUBJECT_MASTER);
  });

  it('a subject with no master link is still reported: subjectMasterId null, subjectName = the PUBLIC name from publicNameOf, cut to 200', async () => {
    const w = world();
    w.state.masters.delete(SUBJECT_LOCAL);
    w.state.subjectName = 'N'.repeat(250);
    expect(await w.send(PAYLOAD)).toEqual({ ok: true, message: REPORT_THANKS });
    expect(w.calls.names).toEqual([SUBJECT_LOCAL]);
    expect(w.relayed[0].subjectMasterId).toBeNull();
    expect(w.relayed[0].subjectName).toBe('N'.repeat(200));
    expect(w.relayed[0].subjectPublicId).toBe(SUBJECT_PID);
  });

  it('the public name the relay sends is whatever publicNameOf gives (e.g. "Sam P."), only for an unlinked subject', async () => {
    const w = world();
    w.state.masters.delete(SUBJECT_LOCAL);
    await w.send(PAYLOAD);
    expect(w.relayed[0].subjectName).toBe('Sam P.');
  });

  it('self is refused: the publicId is the reporter\'s own account', async () => {
    const w = world();
    const res = await w.send({ ...PAYLOAD, publicId: REPORTER_PID });
    expect(res).toEqual({ ok: false, code: 'cannot_report_self', message: REPORT_SELF });
    expect(w.relayed).toEqual([]);
  });

  it('self is refused: another local row of the SAME master account (any spelling)', async () => {
    const w = world();
    w.state.masters.set(SUBJECT_LOCAL, REPORTER_MASTER.replace(/-/g, '').toUpperCase());
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'cannot_report_self', message: REPORT_SELF });
    expect(w.relayed).toEqual([]);
  });

  it('an unknown / unlisted publicId: player_not_found', async () => {
    const w = world();
    expect(await w.send({ ...PAYLOAD, publicId: 'p000000000000fff' })).toEqual({ ok: false, code: 'player_not_found', message: REPORT_NOT_FOUND });
    expect(w.relayed).toEqual([]);
  });

  it('no account on the socket, no master id, or a master id that is not a uuid: sign_in_required', async () => {
    const w = world();
    expect(await w.send(PAYLOAD, 'GUEST')).toEqual({ ok: false, code: 'sign_in_required', message: REPORT_SIGN_IN });
    w.state.reporterMaster = null;
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'sign_in_required', message: REPORT_SIGN_IN });
    w.state.reporterMaster = 'not-a-master-id';
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'sign_in_required', message: REPORT_SIGN_IN });
    expect(w.calls.userIdForPublicId).toEqual([]);
    expect(w.relayed).toEqual([]);
  });

  it('switch off: reports_off, and nothing else is asked or counted', async () => {
    const w = world();
    w.state.enabled = false;
    for (let i = 0; i < 5; i++) expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'reports_off', message: REPORT_OFF });
    expect(w.calls).toEqual({ userIdForPublicId: [], masterIdsFor: [], live: [], stored: [], names: [] });
    expect(w.relayed).toEqual([]);
    expect(w.logs).toEqual([]);
    w.state.enabled = true;
    expect((await w.send(PAYLOAD)).ok).toBe(true);     // the burst budget was not used while off
  });

  it('the sections are unknown (conduct fetch failed): reports_off, nothing relayed', async () => {
    const w = world();
    w.state.sections = null;
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'reports_off', message: REPORT_OFF });
    expect(w.relayed).toEqual([]);
  });
});

describe('reportPlayer: seen together', () => {
  it('live: the seat check runs with (tableId, reporter local, subject local, socket); the stored read is skipped', async () => {
    const w = world();
    await w.send({ ...PAYLOAD, tournamentId: 'client-hint', handNumber: 3 });
    expect(w.calls.live).toEqual([[TABLE, REPORTER_LOCAL, SUBJECT_LOCAL, 'S1']]);
    expect(w.calls.stored).toEqual([]);
    // the client's tournamentId / handNumber are hints only: the server-known values go out
    expect(w.relayed[0].onlineRef).toEqual({ tableId: TABLE, tableKind: 'cash', tournamentId: null, handNumber: 42, handSource: 'live' });
  });

  it('stored: no live seat, one of the reporter\'s stored hands at that table has the subject (the client\'s hand is preferred)', async () => {
    const w = world();
    w.state.live = null;
    w.state.stored = { tableKind: 'tournament', tournamentId: 'tourn-9', handNumber: 7 };
    expect(await w.send({ ...PAYLOAD, tournamentId: 'client-hint', handNumber: 5 })).toEqual({ ok: true, message: REPORT_THANKS });
    expect(w.calls.stored).toEqual([[REPORTER_LOCAL, TABLE, SUBJECT_PID, 5]]);
    expect(w.relayed[0].onlineRef).toEqual({ tableId: TABLE, tableKind: 'tournament', tournamentId: 'tourn-9', handNumber: 7, handSource: 'record' });
  });

  it('neither: not_together, nothing relayed', async () => {
    const w = world();
    w.state.live = null;
    w.state.stored = null;
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'not_together', message: REPORT_NOT_TOGETHER });
    expect(w.calls.stored).toHaveLength(1);
    expect(w.relayed).toEqual([]);
  });

  it('a database error while checking: the retry sentence (fail closed), never a silent drop', async () => {
    const w = world({ storedTogether: async () => { throw new Error('db down'); } });
    w.state.live = null;
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'server_error', message: REPORT_RETRY });
    expect(w.relayed).toEqual([]);
  });
});

describe('reportPlayer: limits', () => {
  it('burst: 3 attempts a minute per account (refused attempts count too); the 4th is too_fast; another account is not affected', async () => {
    const w = world();
    expect((await w.send({ ...PAYLOAD, text: '' })).code).toBe('text_required');
    expect((await w.send(PAYLOAD)).ok).toBe(true);
    expect((await w.send(PAYLOAD)).ok).toBe(true);
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'too_fast', message: REPORT_WAIT });
    expect(w.relayed).toHaveLength(2);
    expect((await w.send(PAYLOAD, 'S2')).ok).toBe(true);                 // another account
    w.advance(60_000);
    expect((await w.send(PAYLOAD)).ok).toBe(true);                       // the next minute
  });

  it('daily (advisory): 5 successful relays per rolling 24 h; the 6th is report_limit without asking the master; duplicates do not count', async () => {
    const w = world();
    for (let i = 0; i < 4; i++) { expect((await w.send(PAYLOAD)).ok).toBe(true); w.advance(61_000); }
    w.state.relayAnswer = { status: 409, code: 'already_reported' };
    for (let i = 0; i < 3; i++) { expect((await w.send(PAYLOAD)).duplicate).toBe(true); w.advance(61_000); }
    w.state.relayAnswer = { status: 202, code: null };
    expect(await w.send(PAYLOAD)).toEqual({ ok: true, message: REPORT_THANKS });   // the 5th success
    w.advance(61_000);
    const before = w.relayed.length;
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'report_limit', message: REPORT_LIMIT });
    expect(w.relayed).toHaveLength(before);
    w.advance(24 * 60 * MIN);
    expect((await w.send(PAYLOAD)).ok).toBe(true);                       // rolling: a day later
  });

  it('one report in flight per socket: a second one while the first waits on the master is report_in_progress', async () => {
    const w = world();
    let release!: () => void;
    w.state.relayAnswer = () => new Promise<RelayOutcome>((r) => { release = () => r({ status: 202, code: null }); });
    const first = w.send(PAYLOAD);
    await new Promise((r) => setImmediate(r));
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'report_in_progress', message: REPORT_WAIT });
    release();
    expect(await first).toEqual({ ok: true, message: REPORT_THANKS });
    w.state.relayAnswer = { status: 202, code: null };
    expect((await w.send(PAYLOAD)).ok).toBe(true);                       // free again
    expect(w.relayed).toHaveLength(2);
  });

  it('createRollingCounter counts a rolling window per key', () => {
    const c = createRollingCounter(1000);
    c.add('k', 0); c.add('k', 500); c.add('j', 500);
    expect(c.count('k', 900)).toBe(2);
    expect(c.count('k', 1200)).toBe(1);
    expect(c.count('k', 1600)).toBe(0);
    expect(c.count('j', 1499)).toBe(1);
    const small = createRollingCounter(1000, 2);
    small.add('a', 0); small.add('b', 0); small.add('c', 0);
    expect(small.size()).toBeLessThanOrEqual(2);
  });
});

describe('reportPlayer: the chat evidence', () => {
  it("attaches ONLY the reported player's lines at that table (last 10, ISO times); never the reporter's or anyone else's", async () => {
    const w = world();
    const base = w.now() - 20 * MIN;
    w.ring.push(TABLE, SUBJECT_LOCAL, 'too old line', w.now() - 31 * MIN);
    for (let i = 0; i < 12; i++) {
      w.ring.push(TABLE, SUBJECT_LOCAL, `subject line ${i}`, base + i * 1000);
      w.ring.push(TABLE, REPORTER_LOCAL, `reporter line ${i}`, base + i * 1000 + 1);
      w.ring.push(TABLE, OTHER_LOCAL, `bystander line ${i}`, base + i * 1000 + 2);
      w.ring.push('another-table', SUBJECT_LOCAL, `elsewhere ${i}`, base + i * 1000 + 3);
    }
    await w.send(PAYLOAD);
    const chat = w.relayed[0].chat;
    expect(chat).toHaveLength(10);
    expect(chat.map((c) => c.text)).toEqual(Array.from({ length: 10 }, (_, k) => `subject line ${k + 2}`));
    expect(chat[0].at).toBe(new Date(base + 2000).toISOString());
    for (const c of chat) expect(Object.keys(c).sort()).toEqual(['at', 'text']);
    const wire = JSON.stringify(w.relayed[0]);
    for (const bad of ['reporter line', 'bystander line', 'elsewhere', 'too old line']) expect(wire).not.toContain(bad);
  });
});

describe('reportPlayer: what the master answered', () => {
  const run = async (answer: RelayOutcome | (() => Promise<RelayOutcome>)) => {
    const w = world();
    w.state.relayAnswer = answer;
    return { w, res: await w.send(PAYLOAD) };
  };

  it('202: thanks; 409 already_reported: duplicate (ok); 429 report_limit: the limit sentence', async () => {
    expect((await run({ status: 202, code: null })).res).toEqual({ ok: true, message: REPORT_THANKS });
    expect((await run({ status: 409, code: 'already_reported' })).res).toEqual({ ok: true, duplicate: true, message: REPORT_DUPLICATE });
    expect((await run({ status: 429, code: 'report_limit' })).res).toEqual({ ok: false, code: 'report_limit', message: REPORT_LIMIT });
  });

  it.each([
    ['500', { status: 500, code: null }],
    ['409 with another code', { status: 409, code: 'something_else' }],
    ['429 without report_limit', { status: 429, code: 'too_many_requests' }],
    ['404 reports_off (master switch off)', { status: 404, code: 'reports_off' }],
    ['401 internal auth', { status: 401, code: null }],
    ['200 (not the 202 the contract names)', { status: 200, code: null }],
    ['timeout', { status: 0, code: 'timeout' }],
    ['network', { status: 0, code: 'network' }],
    ['no token', { status: 0, code: 'no_token' }],
  ] as Array<[string, RelayOutcome]>)('%s: exactly the retry sentence (fail closed)', async (_label, answer) => {
    const { res } = await run(answer);
    expect(res).toEqual({ ok: false, code: 'relay_failed', message: 'Your report did not go through. Try again in a minute.' });
  });

  it('a relay that throws: the retry sentence too', async () => {
    const { res } = await run(() => Promise.reject(new Error('boom')));
    expect(res).toEqual({ ok: false, code: 'relay_failed', message: REPORT_RETRY });
  });

  it('the log lines carry event / code / status / tableKind only; the 8-character reporter prefix only on a relay failure; never text, chat or names', async () => {
    const ok = await run({ status: 202, code: null });
    const dup = await run({ status: 409, code: 'already_reported' });
    const failed = await run({ status: 0, code: 'timeout' });
    const w = world();
    w.state.live = null;
    await w.send(PAYLOAD);
    const lines = [...ok.w.logs, ...dup.w.logs, ...failed.w.logs, ...w.logs];
    expect(lines).toHaveLength(4);
    const parsed = lines.map((l) => {
      expect(l.startsWith('[report-player] ')).toBe(true);
      return JSON.parse(l.slice('[report-player] '.length));
    });
    expect(parsed[0]).toEqual({ event: 'report_relayed', code: null, status: 202, tableKind: 'cash' });
    expect(parsed[1]).toEqual({ event: 'report_refused', code: 'already_reported', status: 409, tableKind: 'cash' });
    expect(parsed[2]).toEqual({ event: 'report_relay_failed', code: 'timeout', status: null, tableKind: 'cash', reporter: REPORTER_MASTER.slice(0, 8) });
    expect(parsed[3]).toEqual({ event: 'report_refused', code: 'not_together', status: null, tableKind: null });
    const all = lines.join('\n');
    for (const bad of [TEXT, 'Sam P.', SUBJECT_PID, SUBJECT_MASTER.slice(0, 8), String(SUBJECT_LOCAL), REPORTER_MASTER.slice(8)]) expect(all).not.toContain(bad);
  });
});

describe('createMasterRelay — the relay body and X-Internal-Token', () => {
  const BODY: RelayBody = {
    reporterMasterId: REPORTER_MASTER, subjectMasterId: null, subjectPublicId: SUBJECT_PID, subjectName: 'Sam P.', ruleCode: '4', text: TEXT,
    onlineRef: { tableId: TABLE, tableKind: 'tournament', tournamentId: 'tourn-9', handNumber: 7, handSource: 'record' },
    chat: [{ at: new Date(T0).toISOString(), text: 'nice hand' }],
  };
  type Call = { url: string; init: Parameters<FetchLike>[1] };
  const fakeFetch = (answer: (call: Call) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>) => {
    const calls: Call[] = [];
    const fn: FetchLike = (url, init) => { const call = { url, init }; calls.push(call); return answer(call); };
    return { fn, calls };
  };
  const reply = (status: number, body: unknown) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });

  it('POSTs the body as JSON to <MASTER_API_URL>/discipline/reports/internal with Content-Type + X-Internal-Token and a 6 s abort signal', async () => {
    const f = fakeFetch(reply(202, { success: true, data: { received: true } }));
    const relay = createMasterRelay({ fetchFn: f.fn, baseUrl: () => 'https://master.example.test/poker-api', token: () => 'tok-123' });
    expect(await relay(BODY)).toEqual({ status: 202, code: null });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe('https://master.example.test/poker-api/discipline/reports/internal');
    expect(f.calls[0].init?.method).toBe('POST');
    expect(f.calls[0].init?.headers).toEqual({ 'Content-Type': 'application/json', 'X-Internal-Token': 'tok-123' });
    expect(JSON.parse(String(f.calls[0].init?.body))).toEqual(BODY);
    expect(f.calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('the defaults: MASTER_API_URL (else the prod URL) and INTERNAL_NOTIFY_TOKEN, read per call', async () => {
    const saved = { url: process.env.MASTER_API_URL, tok: process.env.INTERNAL_NOTIFY_TOKEN };
    try {
      const f = fakeFetch(reply(202, {}));
      const relay = createMasterRelay({ fetchFn: f.fn });
      delete process.env.MASTER_API_URL;
      process.env.INTERNAL_NOTIFY_TOKEN = 'env-token';
      await relay(BODY);
      expect(f.calls[0].url).toBe(`${DEFAULT_MASTER_API_URL}/discipline/reports/internal`);
      expect(DEFAULT_MASTER_API_URL).toBe('https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api');
      expect((f.calls[0].init?.headers as Record<string, string>)['X-Internal-Token']).toBe('env-token');
      process.env.MASTER_API_URL = 'https://staging.example.test/poker-api';
      await relay(BODY);
      expect(f.calls[1].url).toBe('https://staging.example.test/poker-api/discipline/reports/internal');
    } finally {
      if (saved.url === undefined) delete process.env.MASTER_API_URL; else process.env.MASTER_API_URL = saved.url;
      if (saved.tok === undefined) delete process.env.INTERNAL_NOTIFY_TOKEN; else process.env.INTERNAL_NOTIFY_TOKEN = saved.tok;
    }
  });

  it('no token configured: nothing is sent (fail closed)', async () => {
    for (const tok of ['', '   ']) {
      const f = fakeFetch(reply(202, {}));
      expect(await createMasterRelay({ fetchFn: f.fn, token: () => tok })(BODY)).toEqual({ status: 0, code: 'no_token' });
      expect(f.calls).toEqual([]);
    }
  });

  it('a refusal code is read from the JSON body (codedResponse); an unparsable body gives code null', async () => {
    const coded = { success: false, message: 'already_reported', code: 'already_reported', detail: 'You already reported this player for this game. The office has your report.' };
    expect(await createMasterRelay({ fetchFn: fakeFetch(reply(409, coded)).fn, token: () => 't' })(BODY)).toEqual({ status: 409, code: 'already_reported' });
    expect(await createMasterRelay({ fetchFn: fakeFetch(reply(429, { success: false, code: 'report_limit' })).fn, token: () => 't' })(BODY)).toEqual({ status: 429, code: 'report_limit' });
    const bad = fakeFetch(async () => ({ status: 500, ok: false, json: async () => { throw new Error('not json'); } }));
    expect(await createMasterRelay({ fetchFn: bad.fn, token: () => 't' })(BODY)).toEqual({ status: 500, code: null });
  });

  it('a timeout aborts (status 0, timeout) and a network error is status 0, network', async () => {
    const hang = fakeFetch((call) => new Promise((_res, rej) => {
      call.init?.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    }));
    expect(await createMasterRelay({ fetchFn: hang.fn, token: () => 't', timeoutMs: 20 })(BODY)).toEqual({ status: 0, code: 'timeout' });
    const down = fakeFetch(async () => { throw new TypeError('fetch failed'); });
    expect(await createMasterRelay({ fetchFn: down.fn, token: () => 't' })(BODY)).toEqual({ status: 0, code: 'network' });
  });

  it('end to end: the handler over the real relay — a hanging master gives exactly the retry sentence', async () => {
    const hang = fakeFetch((call) => new Promise((_res, rej) => {
      call.init?.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    }));
    const w = world({ relay: createMasterRelay({ fetchFn: hang.fn, token: () => 't', timeoutMs: 20 }) });
    expect(await w.send(PAYLOAD)).toEqual({ ok: false, code: 'relay_failed', message: 'Your report did not go through. Try again in a minute.' });
    expect(hang.calls).toHaveLength(1);
    const ok = fakeFetch(reply(202, { success: true, data: { received: true } }));
    const w2 = world({ relay: createMasterRelay({ fetchFn: ok.fn, token: () => 't' }) });
    expect(await w2.send(PAYLOAD)).toEqual({ ok: true, message: REPORT_THANKS });
    expect((ok.calls[0].init?.headers as Record<string, string>)['X-Internal-Token']).toBe('t');
    expect(JSON.parse(String(ok.calls[0].init?.body)).subjectPublicId).toBe(SUBJECT_PID);
  });
});

describe('getReportConfig (createReportConfig over createConductSections)', () => {
  function cfgWorld(opts: { enabled?: boolean; answer?: () => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>; timeoutMs?: number } = {}) {
    let clock = T0;
    let enabled = opts.enabled ?? true;
    const fetched: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
    let answer = opts.answer || (async () => ({ status: 200, ok: true, json: async () => CONDUCT_BODY }));
    const sections = createConductSections({
      fetchFn: (url, init) => { fetched.push({ url, init }); return answer(); },
      baseUrl: () => 'https://master.example.test/poker-api',
      now: () => clock,
      timeoutMs: opts.timeoutMs ?? 4000,
    });
    const config = createReportConfig({ enabled: () => enabled, sections: () => sections.get() });
    return {
      config, fetched,
      advance: (ms: number) => { clock += ms; },
      setEnabled: (v: boolean) => { enabled = v; },
      setAnswer: (a: typeof answer) => { answer = a; },
    };
  }

  it('on + signed in: the published sections WITHOUT section 6 (The venue), textMax 1000; the public GET /conduct/current, no token', async () => {
    const w = cfgWorld();
    expect(await w.config({ signedIn: true })).toEqual({ enabled: true, sections: SECTIONS, textMax: REPORT_TEXT_MAX });
    expect(REPORT_TEXT_MAX).toBe(1000);
    expect(w.fetched).toHaveLength(1);
    expect(w.fetched[0].url).toBe('https://master.example.test/poker-api/conduct/current');
    expect(w.fetched[0].init?.method).toBe('GET');
    expect(w.fetched[0].init?.headers).toBeUndefined();
  });

  it('off: enabled:false, sections [], the master is never asked', async () => {
    const w = cfgWorld({ enabled: false });
    expect(await w.config({ signedIn: true })).toEqual({ enabled: false, sections: [], textMax: 1000 });
    expect(w.fetched).toEqual([]);
  });

  it('signed out: enabled:false, the master is never asked', async () => {
    const w = cfgWorld();
    expect(await w.config({ signedIn: false })).toEqual({ enabled: false, sections: [], textMax: 1000 });
    expect(w.fetched).toEqual([]);
  });

  it.each([
    ['404 no_published_conduct', async () => ({ status: 404, ok: false, json: async () => ({ success: false, code: 'no_published_conduct', message: 'no_published_conduct' }) })],
    ['503', async () => ({ status: 503, ok: false, json: async () => ({ success: false }) })],
    ['a body without data.rules', async () => ({ status: 200, ok: true, json: async () => ({ success: true, data: { version: 1 } }) })],
    ['rules with no usable section', async () => ({ status: 200, ok: true, json: async () => ({ success: true, data: { rules: [{ code: '6.1', section: '6', heading: 'The venue' }, { code: 'x' }] } }) })],
    ['a body that does not parse', async () => ({ status: 200, ok: true, json: async () => { throw new Error('bad json'); } })],
    ['a network error', async () => { throw new TypeError('fetch failed'); }],
  ] as Array<[string, () => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>]>)('conduct fetch failure (%s): enabled:false', async (_l, answer) => {
    const w = cfgWorld({ answer });
    expect(await w.config({ signedIn: true })).toEqual({ enabled: false, sections: [], textMax: 1000 });
  });

  it('a conduct fetch that hangs times out (4 s in production): enabled:false', async () => {
    let aborted = false;
    const w = cfgWorld({ timeoutMs: 20 });
    w.setAnswer(() => new Promise((_res, rej) => {
      const call = w.fetched[w.fetched.length - 1];
      call.init?.signal?.addEventListener('abort', () => { aborted = true; const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    }));
    expect(await w.config({ signedIn: true })).toEqual({ enabled: false, sections: [], textMax: 1000 });
    expect(aborted).toBe(true);
  });

  it('a failure is cached 60 s; a success 10 minutes; concurrent asks share one fetch', async () => {
    const w = cfgWorld({ answer: async () => ({ status: 503, ok: false, json: async () => ({}) }) });
    await w.config({ signedIn: true });
    w.advance(59_000);
    await w.config({ signedIn: true });
    expect(w.fetched).toHaveLength(1);
    w.setAnswer(async () => ({ status: 200, ok: true, json: async () => CONDUCT_BODY }));
    w.advance(2_000);
    const [a, b] = await Promise.all([w.config({ signedIn: true }), w.config({ signedIn: true })]);
    expect(a.enabled && b.enabled).toBe(true);
    expect(w.fetched).toHaveLength(2);
    w.advance(9 * MIN);
    await w.config({ signedIn: true });
    expect(w.fetched).toHaveLength(2);
    w.advance(MIN + 1);
    await w.config({ signedIn: true });
    expect(w.fetched).toHaveLength(3);
  });

  it('sectionsFromConduct: distinct section / heading pairs in rules order, the first heading wins, no 6; other shapes are null', () => {
    expect(sectionsFromConduct(CONDUCT_BODY)).toEqual(SECTIONS);
    expect(sectionsFromConduct({ success: true, data: { rules: [
      { section: '2', heading: 'Respect' }, { section: '1', heading: 'Accounts' }, { section: '2', heading: 'Other' }, { section: 3, heading: 'Etiquette' },
    ] } })).toEqual([{ code: '2', heading: 'Respect' }, { code: '1', heading: 'Accounts' }, { code: '3', heading: 'Etiquette' }]);
    for (const bad of [null, undefined, 'x', {}, { success: false, data: CONDUCT_BODY.data }, { success: true }, { success: true, data: { rules: 'x' } }]) {
      expect(sectionsFromConduct(bad)).toBeNull();
    }
  });
});

describe('validateReportPayload', () => {
  const ok = (over: Record<string, unknown> = {}) => validateReportPayload({ ...PAYLOAD, ...over }, SECTIONS);

  it('a good payload: the cleaned value (the hints kept as hints)', () => {
    expect(ok({ tournamentId: 'tourn-1', handNumber: 0 })).toEqual({
      ok: true,
      value: { publicId: SUBJECT_PID, tableId: TABLE, tournamentId: 'tourn-1', handNumber: 0, ruleCode: '2', text: TEXT, requestId: 'r-1' },
    });
    expect(ok({ requestId: undefined, tournamentId: null, handNumber: null })).toEqual({
      ok: true, value: { publicId: SUBJECT_PID, tableId: TABLE, tournamentId: null, handNumber: null, ruleCode: '2', text: TEXT },
    });
    expect((ok({ requestId: 'x'.repeat(100) }) as any).value.requestId).toHaveLength(64);
  });

  it.each([
    ['not an object', 'nope'],
    ['an array', [PAYLOAD]],
    ['publicId upper-case', { ...PAYLOAD, publicId: 'P0123456789ABCDE' }],
    ['publicId too short', { ...PAYLOAD, publicId: 'p0123' }],
    ['publicId missing', { ...PAYLOAD, publicId: undefined }],
    ['tableId empty', { ...PAYLOAD, tableId: '' }],
    ['tableId 65 characters', { ...PAYLOAD, tableId: 't'.repeat(65) }],
    ['tableId not a string', { ...PAYLOAD, tableId: 7 }],
    ['tournamentId 65 characters', { ...PAYLOAD, tournamentId: 'x'.repeat(65) }],
    ['tournamentId not a string', { ...PAYLOAD, tournamentId: 9 }],
    ['handNumber negative', { ...PAYLOAD, handNumber: -1 }],
    ['handNumber fractional', { ...PAYLOAD, handNumber: 1.5 }],
    ['handNumber a string', { ...PAYLOAD, handNumber: '3' }],
    ['ruleCode 6 (The venue is not offered on .online)', { ...PAYLOAD, ruleCode: '6' }],
    ['ruleCode a rule, not a section', { ...PAYLOAD, ruleCode: '2.1' }],
    ['ruleCode missing', { ...PAYLOAD, ruleCode: undefined }],
  ] as Array<[string, unknown]>)('%s: invalid_body', (_l, data) => {
    expect(validateReportPayload(data, SECTIONS)).toEqual({ ok: false, code: 'invalid_body' });
  });

  it('no sections known: every ruleCode is refused', () => {
    expect(validateReportPayload(PAYLOAD, null)).toEqual({ ok: false, code: 'invalid_body' });
    expect(validateReportPayload(PAYLOAD, [])).toEqual({ ok: false, code: 'invalid_body' });
  });

  it('text: control characters except a line feed are removed, then trimmed; empty = text_required; over 1000 = text_too_long', () => {
    expect(cleanReportText('  a\u0000b\u0007c\r\nd\te\u007f  ')).toBe('abc\nde');
    expect(cleanReportText(42)).toBe('');
    expect(ok({ text: ' \n\t ' })).toEqual({ ok: false, code: 'text_required' });
    expect(ok({ text: undefined })).toEqual({ ok: false, code: 'text_required' });
    expect(ok({ text: ['x'] })).toEqual({ ok: false, code: 'text_required' });
    expect(ok({ text: 'y'.repeat(1001) })).toEqual({ ok: false, code: 'text_too_long' });
    expect((ok({ text: ` ${'y'.repeat(1000)} ` }) as any).value.text).toHaveLength(1000);
  });

  it('through the handler: the refusals carry their sentences', async () => {
    const w = world();
    expect(await w.send({ ...PAYLOAD, ruleCode: '6' })).toEqual({ ok: false, code: 'invalid_body', message: REPORT_INVALID });
    expect(await w.send({ ...PAYLOAD, text: '' })).toEqual({ ok: false, code: 'text_required', message: REPORT_TEXT_REQUIRED });
    expect(await w.send({ ...PAYLOAD, text: 'z'.repeat(1001) })).toEqual({ ok: false, code: 'text_too_long', message: REPORT_TEXT_TOO_LONG });
    expect(w.relayed).toEqual([]);
  });
});

describe('createStoredTogether (the reporter\'s stored hand copies)', () => {
  it('runs the spec query with (reporter local, tableId, [{publicId}], hint as text) and maps the row', async () => {
    const seen: Array<[string, unknown[]]> = [];
    const stored = createStoredTogether(async (text, params) => {
      seen.push([text, params]);
      return { rows: [{ hand_number: '7', table_kind: 'tournament', tournament_id: 'tourn-9' }] };
    });
    expect(await stored(REPORTER_LOCAL, TABLE, SUBJECT_PID, 5)).toEqual({ tableKind: 'tournament', tournamentId: 'tourn-9', handNumber: 7 });
    expect(seen[0][0]).toBe(STORED_TOGETHER_SQL);
    expect(seen[0][1]).toEqual([REPORTER_LOCAL, TABLE, JSON.stringify([{ publicId: SUBJECT_PID }]), '5']);
    await stored(REPORTER_LOCAL, TABLE, SUBJECT_PID, null);
    expect(seen[1][1][3]).toBeNull();
    expect(STORED_TOGETHER_SQL).toContain("created_at > NOW() - INTERVAL '7 days'");
    expect(STORED_TOGETHER_SQL).toContain("data->'players' @> $3::jsonb");
    expect(STORED_TOGETHER_SQL).toContain('LIMIT 1');
  });

  it('no row: null; junk values: null fields', async () => {
    expect(await createStoredTogether(async () => ({ rows: [] }))(1, TABLE, SUBJECT_PID, null)).toBeNull();
    expect(await createStoredTogether(async () => ({ rows: [{ hand_number: 'x', table_kind: null, tournament_id: '' }] }))(1, TABLE, SUBJECT_PID, null))
      .toEqual({ tableKind: null, tournamentId: null, handNumber: null });
  });
});

describe('a non-string chat payload never reaches the ring (the REAL chatMessage handler)', () => {
  function chatWorld(ringOverride?: unknown) {
    const ring = new TableChatRing();
    const authSessions = new Map<string, any>([['S1', { userId: SUBJECT_LOCAL, username: 'u' }]]);
    const playerSessions = new Map<string, any>([
      ['S1', { socketId: 'S1', tableId: TABLE, seatIndex: 0, playerName: 'Sam P.', playerId: 'pid-1' }],
      ['G1', { socketId: 'G1', tableId: TABLE, seatIndex: 1, playerName: 'Guest', playerId: 'pid-2' }],
    ]);
    const lastChatTime = new Map<string, number>();
    const room: Array<[string, string, any]> = [];
    const code = `function wire(socket) {\n${SEAT_SESSION_FOR_SRC}\n${handlerSrc('chatMessage', '\n  });\n')}\n}`;
    const { exports: m } = load(code, {
      tableChatRing: ringOverride ?? ring,
      authSessions, playerSessions, multiTableSessions: new Map(), lastChatTime,
      chatGateFor: () => null, emitChatRefusal() {},
      progressionManager: { recordAction() {} },
      seatNameForSocket: (_s: unknown, n: string) => n,
      io: { to: (r: string) => ({ emit: (ev: string, d: any) => room.push([r, ev, d]) }) },
    }, '{ wire }');
    const sock = (id: string) => {
      const handlers: Record<string, (...a: any[]) => any> = {};
      const s = { id, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit() {} };
      m.wire(s);
      return handlers;
    };
    return { ring, room, lastChatTime, sock };
  }

  it('an array / {length} object / number is broadcast as before (unchanged) but never recorded; a string is', async () => {
    const w = chatWorld();
    const h = w.sock('S1');
    for (const message of [['a', 'b'], { length: 1 }, 7]) {
      w.lastChatTime.clear();
      await h.chatMessage({ message, tableId: TABLE });
    }
    expect(w.room.map(([, ev]) => ev)).toEqual(['chatMessage', 'chatMessage', 'chatMessage']);
    expect(w.ring.lineCount()).toBe(0);
    w.lastChatTime.clear();
    await h.chatMessage({ message: 'nice hand', tableId: TABLE });
    expect(w.ring.linesOf(TABLE, SUBJECT_LOCAL, 10).map((l) => l.text)).toEqual(['nice hand']);
    expect(w.room).toHaveLength(4);
  });

  it('a socket without an account is broadcast but never recorded; a refused (rate-limited) line is not recorded', async () => {
    const w = chatWorld();
    await w.sock('G1').chatMessage({ message: 'hello', tableId: TABLE });
    expect(w.room).toHaveLength(1);
    expect(w.ring.lineCount()).toBe(0);
    const h = w.sock('S1');
    await h.chatMessage({ message: 'first', tableId: TABLE });
    await h.chatMessage({ message: 'too soon', tableId: TABLE });          // inside 1.5 s: dropped by the gate
    expect(w.ring.linesOf(TABLE, SUBJECT_LOCAL, 10).map((l) => l.text)).toEqual(['first']);
    expect(w.room).toHaveLength(2);
  });

  it('a ring that throws never stops the broadcast', async () => {
    const w = chatWorld({ push() { throw new Error('ring broke'); } });
    await w.sock('S1').chatMessage({ message: 'still said', tableId: TABLE });
    expect(w.room).toEqual([[`table:${TABLE}`, 'chatMessage', expect.objectContaining({ message: 'still said', tableId: TABLE })]]);
  });
});

// ─── Real Postgres (PGlite) ───────────────────────────────────────────────────
let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

describeDb('the stored-together query on Postgres (PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  const q = async (sql: string, params: unknown[] = []) => ({ rows: (await db.query(sql, params)).rows });
  const hand = (handNumber: number, players: Array<string | null>, extra: Record<string, unknown> = {}) => JSON.stringify({
    tableId: TABLE, handNumber, tableKind: 'cash', players: players.map((publicId, seatIndex) => ({ seatIndex, name: `Seat ${seatIndex}`, publicId })), ...extra,
  });
  beforeEach(async () => {
    db = new PGlite();
    await db.query(`CREATE TABLE user_hand_history (id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL, hand_id TEXT NOT NULL,
      data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (user_id, hand_id))`);
    const ins = (uid: number, id: string, data: string, ageMinutes: number) =>
      db.query(`INSERT INTO user_hand_history (user_id, hand_id, data, created_at) VALUES ($1, $2, $3::jsonb, NOW() - ($4::int * INTERVAL '1 minute'))`, [uid, id, data, ageMinutes]);
    await ins(REPORTER_LOCAL, 'h1', hand(10, [REPORTER_PID, SUBJECT_PID, null]), 120);
    await ins(REPORTER_LOCAL, 'h2', hand(11, [REPORTER_PID, SUBJECT_PID]), 60);
    await ins(REPORTER_LOCAL, 'h3', hand(12, [REPORTER_PID, 'p999999999999999']), 30);                 // subject not in it
    await ins(REPORTER_LOCAL, 'h4', hand(3, [REPORTER_PID, SUBJECT_PID], { tableId: 'other-table' }), 10);
    await ins(REPORTER_LOCAL, 'h5', hand(1, [REPORTER_PID, 'p0000000000000aa'], { tableKind: 'tournament', tournamentId: 'tourn-old' }), 8 * 24 * 60);
    await ins(OTHER_LOCAL, 'h6', hand(20, [SUBJECT_PID, 'p0000000000000bb']), 5);                     // someone else's copy
  });
  afterEach(async () => { await db.close(); });

  it('the newest of the reporter\'s own hands at that table with the subject; the hinted hand first', async () => {
    const stored = createStoredTogether(q);
    expect(await stored(REPORTER_LOCAL, TABLE, SUBJECT_PID, null)).toEqual({ tableKind: 'cash', tournamentId: null, handNumber: 11 });
    expect(await stored(REPORTER_LOCAL, TABLE, SUBJECT_PID, 10)).toEqual({ tableKind: 'cash', tournamentId: null, handNumber: 10 });
    expect(await stored(REPORTER_LOCAL, TABLE, SUBJECT_PID, 999)).toEqual({ tableKind: 'cash', tournamentId: null, handNumber: 11 });
  });

  it('another table, someone else\'s copy, a hand without the subject, or older than 7 days: null', async () => {
    const stored = createStoredTogether(q);
    expect(await stored(REPORTER_LOCAL, 'no-such-table', SUBJECT_PID, null)).toBeNull();
    expect(await stored(OTHER_LOCAL, TABLE, 'p0000000000000cc', null)).toBeNull();
    expect(await stored(REPORTER_LOCAL, TABLE, 'p999999999999999', null)).toEqual({ tableKind: 'cash', tournamentId: null, handNumber: 12 });
    expect(await stored(REPORTER_LOCAL, TABLE, 'p0000000000000aa', null)).toBeNull();                  // 8 days old
  });
});
