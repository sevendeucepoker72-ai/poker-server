/**
 * 2026-12-11 — player discipline step 5 (scopes): the .online side of the
 * scoped penalties (P5-SPEC.md item 10; src/auth/playGate.ts + the index.ts
 * sites it names). Pins:
 *   - the play-status parse keeps every OLD master answer exactly, copies each
 *     NEW optional field only when it has the expected type (strings trimmed and
 *     capped at 300; detailsUrl only the standing page), drops the rest, and is
 *     still bad_shape (fail open) on a non-boolean `suspended`;
 *   - evaluatePlayable answers the master's own (scoped) sentence, the old
 *     constant as the fallback;
 *   - prizeEventRefusal (Q8: a bar-games suspension also blocks the qualifiers
 *     and the free Online League, never casual play), chatRefusal (an expired
 *     `chatRestrictedUntil` allows), conductRefusal (off / on / failedOpen),
 *     refusalMessageFromBody, the registrant partition predicate;
 *   - index.ts: the prize-event + conduct gate in registerQualifierTournament
 *     (first entry, re-entry and the free Online League: the one handler), the
 *     start screen's predicate, the consume 423's master sentence, the chat gates
 *     in sendClubMessage / chatMessage / coachWhisper (sync: the chat never waits
 *     on the master), detailsUrl on refusals, the /api/health counters.
 * No real ids, names or phone numbers anywhere in this file.
 */

import {
  PLAYER_SUSPENDED_MESSAGE,
  STANDING_DETAILS_URL,
  STATUS_TEXT_MAX,
  CHAT_RESTRICTED_FALLBACK_MESSAGE,
  CONDUCT_ACCEPT_REQUIRED_MESSAGE,
  CHAT_GATE_MAX_STATUS_AGE_MS,
  HAND_GATE_MAX_STATUS_AGE_MS,
  createPlayStatusClient,
  parsePlayStatusBody,
  evaluatePlayable,
  prizeEventsBlockedBy,
  prizeEventRefusal,
  chatRefusal,
  conductRefusal,
  refusalMessageFromBody,
  partitionSuspendedRegistrants,
  findSuspendedRegistrants,
  type PlayStatus,
  type PlayStatusPeek,
} from '../src/auth/playGate';
import { SRC, slice, fnSrc, handlerSrc, load, flush, SEAT_SESSION_FOR_SRC } from './helpers/indexSource';

// Invented ids (never a real account).
const ID_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const ID_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const BASE = 'https://master.example/poker-api';
const TOKEN = 'internal-token-test';

// The master's P5 sentences (scopeText.js, P5-SPEC.md item 2) as play-status would carry them.
const ONLINE_SENTENCE = 'You are suspended from americanpubpoker.online until Thu, Dec 17 at 6 AM. You can still watch.';
const PRIZE_SENTENCE = "You can't enter American Pub Poker qualifiers or the Online League until Thu, Dec 17 at 6 AM, because their prizes are bar championship seats.";
const CHAT_SENTENCE = 'Your chat is turned off until Thu, Dec 17 at 6 AM. You can still play.';
const LINKED_CHAT_SENTENCE = "This phone number is linked to an account whose chat is turned off right now. If that isn't you, message Support in the American Pub Poker app.";

const quiet = { log() {}, warn() {}, error() {} };

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/** A real play-status client over a fake master whose answer per id is set by the test. */
function masterClient(answers: Map<string, unknown>, extra: Partial<Parameters<typeof createPlayStatusClient>[0]> = {}) {
  const logs: string[] = [];
  const calls: string[] = [];
  const fetchImpl = (async (url: any) => {
    calls.push(String(url));
    const m = /\/users\/([^/]+)\/play-status\/internal$/.exec(String(url));
    const id = m ? decodeURIComponent(m[1]) : '';
    const a = answers.get(id);
    if (typeof a === 'number') return jsonResponse(a, { success: false });
    return jsonResponse(200, a === undefined ? { success: true, suspended: false, message: null } : a);
  }) as unknown as typeof fetch;
  const c = createPlayStatusClient({ baseUrl: () => BASE, token: () => TOKEN, fetchImpl, logError: (l) => logs.push(l), ...extra });
  return { c, logs, calls };
}

async function parsedVia(body: unknown) {
  const { c, logs } = masterClient(new Map([[ID_A, body]]));
  return { status: await c.getPlayStatus(ID_A), logs };
}

const ok = (over: Partial<PlayStatus> = {}): PlayStatus => ({ suspended: false, failedOpen: false, ...over });
const peekOf = (status: PlayStatus, over: Partial<PlayStatusPeek> = {}): PlayStatusPeek => ({ status, ageMs: 1_000, expired: false, ...over });

// ═══════════════════════════════════════════════════════════════════ parse ══
describe('play-status parse — old answers unchanged, new fields optional', () => {
  it('every OLD master answer parses exactly as before (no new keys appear)', async () => {
    expect((await parsedVia({ success: true, suspended: false, message: null })).status)
      .toStrictEqual({ suspended: false, failedOpen: false });
    // The fixed sentence is the fallback, so it is not stored: the cached status is the old one.
    expect((await parsedVia({ success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE })).status)
      .toStrictEqual({ suspended: true, failedOpen: false });
    // The P1 form (endsAt once the discipline columns exist; null for a no-end row).
    expect((await parsedVia({ success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE, endsAt: null })).status)
      .toStrictEqual({ suspended: true, failedOpen: false });
    expect((await parsedVia({ success: true, suspended: true, message: 'Dated.', endsAt: '2026-12-17T13:00:00.000Z' })).status)
      .toStrictEqual({ suspended: true, failedOpen: false, message: 'Dated.', endsAt: '2026-12-17T13:00:00.000Z' });
    // ... and the refusal it gives reads exactly as before.
    const { c } = masterClient(new Map([[ID_A, { success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE }]]));
    expect(await evaluatePlayable([ID_A], (id) => c.getPlayStatus(id)))
      .toStrictEqual({ code: 'player_suspended', message: PLAYER_SUSPENDED_MESSAGE, masterId: ID_A });
    // The pre-P1 body with no message key at all.
    expect((await parsedVia({ success: true, suspended: false })).status).toStrictEqual({ suspended: false, failedOpen: false });
  });

  it('a full P5 answer keeps every field', async () => {
    const body = {
      success: true, suspended: false, message: null, endsAt: null,
      prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE,
      chatRestricted: true, chatMessage: CHAT_SENTENCE, chatRestrictedUntil: '2026-12-17T13:00:00.000Z',
      detailsUrl: STANDING_DETAILS_URL, conductAcceptRequired: true, conductVersion: 2,
    };
    expect((await parsedVia(body)).status).toStrictEqual({
      suspended: false, failedOpen: false,
      prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE,
      chatRestricted: true, chatMessage: CHAT_SENTENCE, chatRestrictedUntil: '2026-12-17T13:00:00.000Z',
      detailsUrl: STANDING_DETAILS_URL, conductAcceptRequired: true, conductVersion: 2,
    });
  });

  it.each([
    ['message', 42], ['message', { text: 'x' }], ['message', ''], ['message', '   '],
    ['endsAt', 1765976400000], ['prizeEventsBlocked', 'true'], ['prizeEventsBlocked', 1],
    ['prizeEventsMessage', ['x']], ['chatRestricted', 'yes'], ['chatRestricted', null], ['chatMessage', false],
    ['chatRestrictedUntil', 1765976400000], ['detailsUrl', 'https://americanpub.poker/standing/'],
    ['detailsUrl', 'http://americanpub.poker/standing'], ['detailsUrl', 'https://evil.example/standing'],
    ['detailsUrl', ` ${STANDING_DETAILS_URL}`], ['detailsUrl', 7], ['conductAcceptRequired', 'false'],
    ['conductAcceptRequired', 0], ['conductVersion', '2'], ['conductVersion', 1.5], ['conductVersion', null],
    ['conductVersion', Number.NaN],
  ])('a wrong-typed %s (%p) is dropped and never fails the answer', async (field, bad) => {
    const { status, logs } = await parsedVia({ success: true, suspended: true, message: ONLINE_SENTENCE, [field]: bad });
    expect(status.failedOpen).toBe(false);
    expect(status.suspended).toBe(true);
    if (field !== 'message') expect(status.message).toBe(ONLINE_SENTENCE);
    expect(field in status).toBe(false);
    expect(logs).toEqual([]);
  });

  it('strings are trimmed and capped at 300 characters', () => {
    const long = `  ${'x'.repeat(400)}  `;
    const s = parsePlayStatusBody({ suspended: true, message: `  ${ONLINE_SENTENCE}  `, prizeEventsMessage: long, chatMessage: long })!;
    expect(STATUS_TEXT_MAX).toBe(300);
    expect(s.message).toBe(ONLINE_SENTENCE);
    expect(s.prizeEventsMessage).toBe('x'.repeat(300));
    expect(s.chatMessage).toBe('x'.repeat(300));
  });

  it.each([['true'], [1], [null], [undefined], [{}]])('a non-boolean suspended (%p) is still bad_shape: fail open, logged', async (bad) => {
    const body: Record<string, unknown> = {
      success: true, message: ONLINE_SENTENCE, prizeEventsBlocked: true, chatRestricted: true, conductAcceptRequired: true,
    };
    if (bad !== undefined) body.suspended = bad;
    const { status, logs } = await parsedVia(body);
    expect(status).toStrictEqual({ suspended: false, failedOpen: true, reason: 'bad_shape' });
    expect(logs.join('\n')).toContain('"reason":"bad_shape"');
    expect(parsePlayStatusBody(body)).toBeNull();
  });

  it('parsePlayStatusBody: not an object -> null', () => {
    for (const b of [null, undefined, 'x', 3, [], true]) expect(parsePlayStatusBody(b)).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════ evaluatePlayable ══
describe('evaluatePlayable — the master message, the constant as the fallback', () => {
  it('answers the master sentence (and its detailsUrl) for a suspended id', async () => {
    const r = await evaluatePlayable([ID_A], async () => ok({ suspended: true, message: ONLINE_SENTENCE, detailsUrl: STANDING_DETAILS_URL }));
    expect(r).toStrictEqual({ code: 'player_suspended', message: ONLINE_SENTENCE, masterId: ID_A, detailsUrl: STANDING_DETAILS_URL });
  });

  it('an old answer (no message) -> PLAYER_SUSPENDED_MESSAGE, no detailsUrl key', async () => {
    expect(await evaluatePlayable([ID_A], async () => ok({ suspended: true })))
      .toStrictEqual({ code: 'player_suspended', message: PLAYER_SUSPENDED_MESSAGE, masterId: ID_A });
  });

  it('casual play stays open for a bar-games row (prizeEventsBlocked) and a chat-only row', async () => {
    expect(await evaluatePlayable([ID_A], async () => ok({ prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE }))).toBeNull();
    expect(await evaluatePlayable([ID_A], async () => ok({ chatRestricted: true, chatMessage: CHAT_SENTENCE }))).toBeNull();
  });

  it('end to end through the client: the dated online sentence reaches the refusal', async () => {
    const { c } = masterClient(new Map([[ID_A, { success: true, suspended: true, message: ONLINE_SENTENCE, detailsUrl: STANDING_DETAILS_URL }]]));
    expect(await evaluatePlayable([ID_A], (id) => c.getPlayStatus(id)))
      .toStrictEqual({ code: 'player_suspended', message: ONLINE_SENTENCE, masterId: ID_A, detailsUrl: STANDING_DETAILS_URL });
  });
});

// ═════════════════════════════════════════════════════ prizeEventRefusal ══
describe('prizeEventRefusal — qualifiers + the Online League (Q8)', () => {
  it('a bar-games row: refused with the prize sentence (code player_suspended) and the details link', () => {
    expect(prizeEventRefusal(ok({ prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE, detailsUrl: STANDING_DETAILS_URL })))
      .toStrictEqual({ code: 'player_suspended', message: PRIZE_SENTENCE, detailsUrl: STANDING_DETAILS_URL });
  });

  it('message precedence: prizeEventsMessage, then message, then the constant', () => {
    expect(prizeEventRefusal(ok({ suspended: true, message: ONLINE_SENTENCE, prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE }))!.message).toBe(PRIZE_SENTENCE);
    expect(prizeEventRefusal(ok({ suspended: true, message: ONLINE_SENTENCE }))).toStrictEqual({ code: 'player_suspended', message: ONLINE_SENTENCE });
    expect(prizeEventRefusal(ok({ suspended: true }))).toStrictEqual({ code: 'player_suspended', message: PLAYER_SUSPENDED_MESSAGE });
    expect(prizeEventRefusal(ok({ prizeEventsBlocked: true }))).toStrictEqual({ code: 'player_suspended', message: PLAYER_SUSPENDED_MESSAGE });
  });

  it('not blocked / an old answer / fail open / no status -> null', () => {
    expect(prizeEventRefusal(ok())).toBeNull();
    expect(prizeEventRefusal(ok({ chatRestricted: true, conductAcceptRequired: true }))).toBeNull();
    expect(prizeEventRefusal({ suspended: false, failedOpen: true, reason: 'timeout' })).toBeNull();
    expect(prizeEventRefusal({ suspended: false, failedOpen: false, prizeEventsBlocked: 'true' as unknown as boolean })).toBeNull();
    expect(prizeEventRefusal(null)).toBeNull();
    expect(prizeEventRefusal(undefined)).toBeNull();
  });

  it('prizeEventsBlockedBy: suspended OR prizeEventsBlocked === true', () => {
    expect([ok({ suspended: true }), ok({ prizeEventsBlocked: true }), ok(), ok({ chatRestricted: true }),
      { suspended: false, failedOpen: true }].map(prizeEventsBlockedBy)).toEqual([true, true, false, false, false]);
  });
});

// ═══════════════════════════════════════════════════════════ chatRefusal ══
describe('chatRefusal — from the cached answer only', () => {
  const NOW = Date.parse('2026-12-11T20:00:00.000Z');
  it('restricted with no end (or a linked match): refused with the master sentence', () => {
    expect(chatRefusal(peekOf(ok({ chatRestricted: true, chatMessage: CHAT_SENTENCE, detailsUrl: STANDING_DETAILS_URL })), NOW))
      .toStrictEqual({ code: 'chat_restricted', message: CHAT_SENTENCE, detailsUrl: STANDING_DETAILS_URL });
    expect(chatRefusal(peekOf(ok({ chatRestricted: true, chatMessage: LINKED_CHAT_SENTENCE })), NOW))
      .toStrictEqual({ code: 'chat_restricted', message: LINKED_CHAT_SENTENCE });
  });

  it('no chatMessage -> the fixed fallback sentence', () => {
    expect(CHAT_RESTRICTED_FALLBACK_MESSAGE).toBe('Your chat is turned off. You can still play.');
    expect(chatRefusal(peekOf(ok({ chatRestricted: true })), NOW)).toStrictEqual({ code: 'chat_restricted', message: CHAT_RESTRICTED_FALLBACK_MESSAGE });
  });

  it('chatRestrictedUntil in the future refuses; at or past it (or unreadable) allows', () => {
    const at = (iso: string) => chatRefusal(peekOf(ok({ chatRestricted: true, chatMessage: CHAT_SENTENCE, chatRestrictedUntil: iso })), NOW);
    expect(at('2026-12-11T20:00:01.000Z')).toMatchObject({ code: 'chat_restricted' });
    expect(at('2026-12-11T20:00:00.000Z')).toBeNull();
    expect(at('2026-12-10T20:00:00.000Z')).toBeNull();
    expect(at('not a date')).toBeNull();
  });

  it('a stale (expired) answer still answers; not restricted / fail open / no answer -> null', () => {
    expect(chatRefusal(peekOf(ok({ chatRestricted: true, chatMessage: CHAT_SENTENCE }), { expired: true, ageMs: 5 * 60_000 }), NOW)).toMatchObject({ code: 'chat_restricted' });
    expect(chatRefusal(peekOf(ok()), NOW)).toBeNull();
    expect(chatRefusal(peekOf(ok({ suspended: true, message: ONLINE_SENTENCE })), NOW)).toBeNull();
    expect(chatRefusal(peekOf({ suspended: false, failedOpen: true, reason: 'timeout' }), NOW)).toBeNull();
    expect(chatRefusal(null, NOW)).toBeNull();
    expect(chatRefusal(undefined, NOW)).toBeNull();
    expect(CHAT_GATE_MAX_STATUS_AGE_MS).toBe(10 * 60 * 1000);
  });
});

// ═════════════════════════════════════════════════════════ conductRefusal ══
describe('conductRefusal — only under ONLINE_CONDUCT_ENFORCE', () => {
  it('the exact sentence and code', () => {
    expect(CONDUCT_ACCEPT_REQUIRED_MESSAGE).toBe('Please read and accept the American Pub Poker Code of Conduct first: americanpub.poker/conduct');
  });
  it('off: never refuses', () => {
    expect(conductRefusal(ok({ conductAcceptRequired: true, conductVersion: 2 }), false)).toBeNull();
  });
  it('on: refuses only conductAcceptRequired === true, carrying the version (null when unknown)', () => {
    expect(conductRefusal(ok({ conductAcceptRequired: true, conductVersion: 2 }), true))
      .toStrictEqual({ code: 'conduct_acceptance_required', message: CONDUCT_ACCEPT_REQUIRED_MESSAGE, conductVersion: 2 });
    expect(conductRefusal(ok({ conductAcceptRequired: true }), true))
      .toStrictEqual({ code: 'conduct_acceptance_required', message: CONDUCT_ACCEPT_REQUIRED_MESSAGE, conductVersion: null });
    expect(conductRefusal(ok({ conductAcceptRequired: false, conductVersion: 2 }), true)).toBeNull();
    expect(conductRefusal(ok(), true)).toBeNull();
  });
  it('a fail-open status never refuses (the gate fails open)', () => {
    expect(conductRefusal({ suspended: false, failedOpen: true, conductAcceptRequired: true }, true)).toBeNull();
    expect(conductRefusal(null, true)).toBeNull();
  });
});

// ═════════════════════════════════════════════════ refusalMessageFromBody ══
describe('refusalMessageFromBody — the master 423 sentence', () => {
  it('a trimmed message string, capped at 300', () => {
    expect(refusalMessageFromBody({ success: false, code: 'player_suspended', message: `  ${PRIZE_SENTENCE} ` })).toBe(PRIZE_SENTENCE);
    expect(refusalMessageFromBody({ message: 'y'.repeat(500) })).toBe('y'.repeat(300));
  });
  it('anything else -> undefined', () => {
    for (const b of [null, undefined, 'text', 5, [], {}, { message: 5 }, { message: '' }, { message: '   ' }, { error: 'x' }]) {
      expect(refusalMessageFromBody(b)).toBeUndefined();
    }
  });
});

// ═══════════════════════════════════════════════ the registrant partition ══
describe('partitionSuspendedRegistrants / findSuspendedRegistrants — the optional predicate', () => {
  const answers = new Map<string, PlayStatus>([
    ['m-all', ok({ suspended: true })],
    ['m-bar', ok({ prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE })],
    ['m-chat', ok({ chatRestricted: true })],
    ['m-ok', ok()],
    ['m-down', { suspended: false, failedOpen: true, reason: 'timeout' }],
  ]);
  const get = async (id: string) => answers.get(id) || ok();
  const players = ['m-all', 'm-bar', 'm-chat', 'm-ok', 'm-down'].map((m) => ({ masterPlayerId: m })).concat([{ masterPlayerId: undefined as unknown as string }]);

  it('existing callers (no predicate) are unchanged: only suspended is removed', async () => {
    const r = await partitionSuspendedRegistrants(players, get);
    expect(r.suspended.map((p) => p.masterPlayerId)).toEqual(['m-all']);
    expect(r.keep).toHaveLength(5);
  });

  it('with prizeEventsBlockedBy (the qualifier / Online League start screen) a bar-games row is removed too; chat / fail open / no id stay', async () => {
    const r = await partitionSuspendedRegistrants(players, get, prizeEventsBlockedBy);
    expect(r.suspended.map((p) => p.masterPlayerId)).toEqual(['m-all', 'm-bar']);
    expect(r.keep.map((p) => p.masterPlayerId)).toEqual(['m-chat', 'm-ok', 'm-down', undefined]);
  });

  it('findSuspendedRegistrants passes the predicate through (default unchanged)', async () => {
    const regs = ['m-all', 'm-bar', 'm-ok'].map((m) => ({ playerId: `p-${m}`, m }));
    const masterIdOf = async (r: { m: string }) => r.m;
    expect((await findSuspendedRegistrants(regs, masterIdOf, get)).suspended.map((s) => s.masterId)).toEqual(['m-all']);
    expect((await findSuspendedRegistrants(regs, masterIdOf, get, prizeEventsBlockedBy)).suspended.map((s) => s.masterId)).toEqual(['m-all', 'm-bar']);
  });
});

// ═════════════════════════════════════════════════════ index.ts: structure ══
describe('index.ts — every P5 site calls its gate (structure)', () => {
  /** Body of a handler up to the next registration, // comments dropped (playGate.test.ts form). */
  function body(event: string): string {
    const at = SRC.indexOf(`socket.on('${event}'`);
    expect(at).toBeGreaterThan(0);
    const rest = SRC.slice(at + 10);
    const next = rest.search(/\n {2}socket\.on\(/);
    return SRC.slice(at, at + 10 + (next >= 0 ? next : rest.length)).split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
  }
  const before = (src: string, a: string, b: string) => {
    const ia = src.indexOf(a);
    const ib = src.indexOf(b);
    expect({ a, found: ia >= 0 }).toEqual({ a, found: true });
    expect({ b, found: ib >= 0 }).toEqual({ b, found: true });
    expect({ a, b, inOrder: ia < ib }).toEqual({ a, b, inOrder: true });
  };

  it('registerQualifierTournament: the prize / conduct gate runs right after the play gate, before the event lookup and every credit / chip / seat step', () => {
    const b = body('registerQualifierTournament');
    const gate = "const qPrizeGate = await prizeEventGateFor(socket, 'registerQualifierTournament');";
    before(b, "const qGate = await assertPlayable(socket, 'registerQualifierTournament');", gate);
    before(b, gate, 'const auth = authSessions.get(socket.id);');
    before(b, gate, 'qualifierEventFor(data?.qualifierId)');
    for (const fx of ['consumeQualifierCreditOnMaster(', 'deductChips(', 'registerPlayer(', 'ensureChipsForBuyIn(', 'isPlayerQualified(']) {
      if (b.includes(fx)) before(b, gate, fx);
    }
    expect(b).toContain("socket.emit('qualifierRegistrationResult', { success: false, error: qPrizeGate.message, code: qPrizeGate.code, qualifierId: data?.qualifierId, ...qPrizeGate.frameExtras });");
    // The play gate's own refusal carries the details link when the master sent one.
    expect(b).toContain('...(qGate.detailsUrl ? { detailsUrl: qGate.detailsUrl } : {})');
  });

  it('prizeEventGateFor: master id -> cached status -> prize refusal first, then the conduct refusal only under ONLINE_CONDUCT_ENFORCE === \'1\'', () => {
    const f = fnSrc('async function prizeEventGateFor(');
    before(f, 'await resolveMasterId(socket)', 'await playStatusClient.getPlayStatus(');
    before(f, 'prizeEventRefusal(status)', "process.env.ONLINE_CONDUCT_ENFORCE === '1'");
    before(f, "process.env.ONLINE_CONDUCT_ENFORCE === '1'", 'conductRefusal(status, true)');
    // Review fix PS-B3-1: a conduct refusal re-reads the master once (cache dropped) before it refuses.
    before(f, 'conductRefusal(status, true)', 'playStatusClient.invalidate(id);');
    // Round-2 fix R2-PS-REREAD: the fresh answer is kept and decides both checks, prize first.
    before(f, 'playStatusClient.invalidate(id);', 'const fresh = await playStatusClient.getPlayStatus(id);');
    before(f, 'const fresh = await playStatusClient.getPlayStatus(id);', 'const freshPrize = prizeEventRefusal(fresh);');
    before(f, 'const freshPrize = prizeEventRefusal(fresh);', 'if (freshPrize) return refusePrize(freshPrize);');
    before(f, 'if (freshPrize) return refusePrize(freshPrize);', 'conduct = conductRefusal(fresh, true);');
    before(f, 'conduct = conductRefusal(fresh, true);', 'playGateScopeRefusals.conduct++;');
    expect(f.split('playStatusClient.invalidate(').length - 1).toBe(1);
    expect(f.split('playStatusClient.getPlayStatus(').length - 1).toBe(2);   // the cached answer + ONE re-read
    // Both prize refusals (cached and fresh) go through the one counter + log line.
    expect(f.split('playGateScopeRefusals.prize++').length - 1).toBe(1);
    expect(f.split("event: 'prize_event_refused'").length - 1).toBe(1);
  });

  it('the start screen removes bar-games registrants (qualifiers and the Online League); casual tournaments keep `suspended` only', () => {
    const screen = fnSrc('async function screenQualifierRegistrants(');
    expect(screen).toContain('qt.players.slice(), (id) => playStatusClient.getPlayStatus(id), (s) => s.suspended || s.prizeEventsBlocked === true,');
    expect(screen.split('prizeEventsBlocked').length - 1).toBe(2);   // the comment + the predicate
    expect(fnSrc('async function screenAndStartTournament(')).not.toContain('prizeEventsBlocked');
  });

  it('the consume 423 carries the master sentence; both 423 answers use it with the constant as the fallback', () => {
    const f = fnSrc('async function consumeQualifierCreditOnMaster(');
    expect(f).toContain('message: refusalMessageFromBody(errBody)');
    const reg = body('registerQualifierTournament');
    expect(reg.split("error: consumeRes.message || PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended'").length - 1).toBe(2);
    expect(reg).not.toContain("error: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended'");
  });

  it('the hand-start stand-up still keys on `suspended`; its sentence (review fix PS-B3-2) is the same cached answer\'s message, the constant as the fallback', () => {
    expect(SRC).toContain('const plan = planHandStartGate(seats, (id) => playStatusClient.peek(id, HAND_GATE_MAX_STATUS_AGE_MS));');
    const su = fnSrc('function standUpSuspendedSeat(');
    expect(su).toContain('const standUpStatus = playStatusClient.peek(masterId, HAND_GATE_MAX_STATUS_AGE_MS)?.status;');
    expect(su).toContain("message: standUpStatus?.message || PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId,");
    expect(su).toContain('...(standUpStatus?.detailsUrl ? { detailsUrl: standUpStatus.detailsUrl } : {}),');
    expect(SRC).not.toContain("sock?.emit('error', { message: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId });");
    // The decision itself never reads the new fields.
    expect(su).not.toContain('prizeEventsBlocked');
    expect(su).not.toContain('chatRestricted');
  });

  it('emitPlayRefusal adds detailsUrl when present', () => {
    expect(fnSrc('function emitPlayRefusal(')).toContain('...(refusal.detailsUrl ? { detailsUrl: refusal.detailsUrl } : {})');
  });

  it.each([
    ['sendClubMessage', 'if (!(await isClubMember(data.clubId, auth.userId)))', 'lastChatTime.get(socket.id)'],
    ['chatMessage', 'if (!session) return;', 'lastChatTime.get(socket.id)'],
    ['coachWhisper', 'if (!auth) return;', 'relayPeerSharingRoom('],
  ])('%s calls the chat gate after its own check and before anything else', (event, after, beforeThis) => {
    const b = body(event);
    const gate = 'chatGateFor(socket)';
    before(b, after, gate);
    before(b, gate, beforeThis);
    expect(b).toContain(`emitChatRefusal(socket, `);
    expect(b).toContain(`, '${event}'); return; }`);
    expect(b.split('chatGateFor(').length - 1).toBe(1);
  });

  it('chatGateFor never waits on the master (sync; a background refresh only)', () => {
    const f = fnSrc('function chatGateFor(');
    expect(SRC).not.toContain('async function chatGateFor(');
    expect(f).not.toContain('await ');
    expect(f).toContain('playStatusClient.peek(id, CHAT_GATE_MAX_STATUS_AGE_MS)');
    expect(f).toContain('void playStatusClient.getPlayStatus(id)');
  });

  it('/api/health playGate carries the new counters and the switch', () => {
    const health = slice("app.get('/api/health', async (_req, res) => {", '\n});\n');
    for (const k of [
      'playGatePrizeRefusals: playGateScopeRefusals.prize,', 'playGateConductRefusals: playGateScopeRefusals.conduct,',
      'chatRefusals: playGateScopeRefusals.chat,', 'chatRefusalsByEvent: { ...playGateScopeRefusals.chatByEvent },',
      "onlineConductEnforce: process.env.ONLINE_CONDUCT_ENFORCE === '1',",
    ]) expect(health).toContain(k);
  });
});

// ═══════════════════════════════════════════════════ index.ts: behaviour ══
const COUNTERS_SRC = slice('const playGateScopeRefusals = {', '};\n') + fnSrc('function idPrefix8(');
// Review fix PS-B3-3: the per-socket log window emitChatRefusal reads.
const CHAT_REFUSAL_LOG_SRC = slice('const CHAT_REFUSAL_LOG_WINDOW_MS = ', 'new WeakMap<object, number>();\n');

describe('index.ts chat gates (the REAL handlers and helpers)', () => {
  const NOW0 = Date.parse('2026-12-11T20:00:00.000Z');
  // One clock for the play-status cache, chatRefusal's "now" and the handlers' rate limits.
  afterEach(() => { jest.restoreAllMocks(); });
  function fakeSocket(id: string, rooms: string[] = []) {
    const handlers: Record<string, (...a: any[]) => any> = {};
    const emitted: Array<[string, any]> = [];
    return {
      id, handlers, emitted, connected: true, rooms: new Set<string>([id, ...rooms]),
      on: (ev: string, fn: any) => { handlers[ev] = fn; },
      emit: (ev: string, d: any) => { emitted.push([ev, d]); },
      join(r: string) { this.rooms.add(r); }, leave(r: string) { this.rooms.delete(r); },
    };
  }
  type Sock = ReturnType<typeof fakeSocket>;
  const of = (s: Sock, ev: string) => s.emitted.filter(([e]) => e === ev).map(([, d]) => d);

  function world() {
    let clock = NOW0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const answers = new Map<string, unknown>();
    const hold: { gate: Promise<void> | null } = { gate: null };
    const fetchImpl = (async (url: any) => {
      if (hold.gate) await hold.gate;
      const m = /\/users\/([^/]+)\/play-status\/internal$/.exec(String(url));
      const a = answers.get(m ? decodeURIComponent(m[1]) : '');
      return jsonResponse(200, a === undefined ? { success: true, suspended: false, message: null } : a);
    }) as unknown as typeof fetch;
    const playStatusClient = createPlayStatusClient({ baseUrl: () => BASE, token: () => TOKEN, fetchImpl, now: () => clock, logError: () => {} });
    const lookups = jest.spyOn(playStatusClient, 'getPlayStatus');
    const authSessions = new Map<string, any>();
    const playerSessions = new Map<string, any>();
    const live = new Map<string, Sock>();
    const roomEmits: Array<[string, string, any]> = [];
    const clubWrites: Array<[number, number, string]> = [];
    const recorded: string[] = [];
    const lastChatTime = new Map<string, number>();
    const warns: string[] = [];
    const code = [
      COUNTERS_SRC, CHAT_REFUSAL_LOG_SRC, fnSrc('function chatGateFor('), fnSrc('function emitChatRefusal('), fnSrc('function relayPeerSharingRoom('),
      'function wire(socket) {', SEAT_SESSION_FOR_SRC,
      handlerSrc('sendClubMessage', '\n  });\n'), handlerSrc('chatMessage', '\n  });\n'), handlerSrc('coachWhisper', '\n  });\n'),
      '}',
    ].join('\n');
    const { exports: m, stubbed } = load(code, {
      playStatusClient, chatRefusal, CHAT_GATE_MAX_STATUS_AGE_MS, authSessions, playerSessions, multiTableSessions: new Map(),
      console: { log() {}, error() {}, warn: (l: string) => warns.push(String(l)) }, lastChatTime,
      seatNameForSocket: () => 'Pub Name', publicNameForUser: async () => 'Coach Pub',
      isClubMember: async () => true, addActivity: async () => undefined,
      sendClubMessage: async (clubId: number, userId: number, _n: string, text: string) => {
        clubWrites.push([clubId, userId, text]);
        return { success: true, message: { clubId, text } };
      },
      progressionManager: { recordAction: (pid: string) => recorded.push(pid) },
      socketAtQualifierTable: () => null,
      io: { sockets: { sockets: live }, to: (r: string) => ({ emit: (ev: string, d: any) => roomEmits.push([r, ev, d]) }) },
    }, '{ wire, playGateScopeRefusals }');
    expect([...stubbed].filter((n) => /chat|Chat|playStatus|Sessions|playGate/.test(n))).toEqual([]);
    const sock = (id: string, opts: { master?: string; stats?: string | null; rooms?: string[]; uid?: number; seatAt?: string } = {}) => {
      const s = fakeSocket(id, opts.rooms || []);
      live.set(id, s);
      authSessions.set(id, {
        userId: opts.uid ?? 1, username: `u-${id}`,
        ...(opts.master ? { masterUserId: opts.master } : {}),
        ...(opts.stats !== undefined ? { statsMasterUserId: opts.stats } : {}),
      });
      if (opts.seatAt) playerSessions.set(id, { socketId: id, tableId: opts.seatAt, seatIndex: 0, playerName: 'Hero', playerId: `pid-${id}` });
      m.wire(s);
      return s;
    };
    return {
      m, sock, answers, playStatusClient, lookups, roomEmits, clubWrites, recorded, lastChatTime, hold, warns,
      advance: (ms: number) => { clock += ms; },
    };
  }
  const RESTRICTED = { success: true, suspended: false, message: null, chatRestricted: true, chatMessage: CHAT_SENTENCE, chatRestrictedUntil: '2026-12-17T13:00:00.000Z', detailsUrl: STANDING_DETAILS_URL };

  it('a chat-restricted account: club chat, table chat and a coach whisper are refused with the chat frame; nothing is said, stored or relayed', async () => {
    const w = world();
    w.answers.set(ID_A, RESTRICTED);
    await w.playStatusClient.getPlayStatus(ID_A);                     // the play gate filled the cache earlier
    const a = w.sock('SA', { master: ID_A, rooms: ['table:T1'], seatAt: 'T1' });
    const student = w.sock('SS', { master: ID_B, rooms: ['table:T1'], uid: 2 });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'hello club' });
    await a.handlers.chatMessage({ message: 'gl all', tableId: 'T1' });
    await a.handlers.coachWhisper({ targetSocketId: 'SS', message: 'raise' });
    await flush();
    const frame = (event: string) => ({ code: 'chat_restricted', message: CHAT_SENTENCE, detailsUrl: STANDING_DETAILS_URL, event });
    expect(of(a, 'error')).toEqual([frame('sendClubMessage'), frame('chatMessage'), frame('coachWhisper')]);
    expect(w.clubWrites).toEqual([]);
    expect(w.roomEmits).toEqual([]);
    expect(of(student, 'coachWhisper')).toEqual([]);
    expect(w.recorded).toEqual([]);
    expect(w.lastChatTime.size).toBe(0);                               // refused before the rate limit
    expect(w.m.playGateScopeRefusals.chat).toBe(3);
    expect(w.m.playGateScopeRefusals.chatByEvent).toEqual({ sendClubMessage: 1, chatMessage: 1, coachWhisper: 1 });
  });

  it('a linked match (no end, no details link): the linked chat sentence, no detailsUrl key', async () => {
    const w = world();
    w.answers.set(ID_A, { success: true, suspended: false, chatRestricted: true, chatMessage: LINKED_CHAT_SENTENCE, chatRestrictedUntil: null });
    await w.playStatusClient.getPlayStatus(ID_A);
    const a = w.sock('SA', { master: ID_A });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'hi' });
    expect(of(a, 'error')).toStrictEqual([{ code: 'chat_restricted', message: LINKED_CHAT_SENTENCE, event: 'sendClubMessage' }]);
  });

  it('a normal account: every message goes through, unchanged', async () => {
    const w = world();
    await w.playStatusClient.getPlayStatus(ID_A);
    const a = w.sock('SA', { master: ID_A, rooms: ['table:T1'], seatAt: 'T1' });
    const student = w.sock('SS', { master: ID_B, rooms: ['table:T1'], uid: 2 });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'hello club' });
    w.advance(2_000);
    await a.handlers.chatMessage({ message: 'gl all', tableId: 'T1' });
    await a.handlers.coachWhisper({ targetSocketId: 'SS', message: 'raise' });
    await flush();
    expect(of(a, 'error')).toEqual([]);
    expect(w.clubWrites).toEqual([[7, 1, 'hello club']]);
    expect(w.roomEmits.map(([r, ev]) => [r, ev])).toEqual([['club:7', 'clubMessage'], ['table:T1', 'chatMessage']]);
    expect(of(student, 'coachWhisper')).toEqual([{ message: 'raise', coachName: 'Coach Pub' }]);
  });

  it('no cached answer: the message goes through AT ONCE (never waits on the master) and a lookup starts in the background; the next message uses it', async () => {
    const w = world();
    w.answers.set(ID_A, RESTRICTED);
    let release!: () => void;
    w.hold.gate = new Promise<void>((r) => { release = r; });           // the master is slow
    const a = w.sock('SA', { master: ID_A });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'first' });
    expect(w.clubWrites).toEqual([[7, 1, 'first']]);                   // said while the lookup is still out
    expect(w.lookups).toHaveBeenCalledTimes(1);
    expect(w.lookups).toHaveBeenCalledWith(ID_A);
    release();
    await flush();
    w.advance(1_000);
    await a.handlers.sendClubMessage({ clubId: 7, message: 'second' });
    expect(w.clubWrites).toHaveLength(1);
    expect(of(a, 'error')).toEqual([expect.objectContaining({ code: 'chat_restricted', event: 'sendClubMessage' })]);
  });

  it('a stale answer (past its 60 s TTL, under 10 min) still decides and is refreshed in the background; past 10 min it is not used', async () => {
    const w = world();
    w.answers.set(ID_A, RESTRICTED);
    await w.playStatusClient.getPlayStatus(ID_A);
    w.lookups.mockClear();
    const a = w.sock('SA', { master: ID_A });
    w.answers.set(ID_A, { success: true, suspended: false, message: null });   // lifted on the master meanwhile
    w.advance(5 * 60_000);
    let release!: () => void;
    w.hold.gate = new Promise<void>((r) => { release = r; });          // the refresh stays out
    await a.handlers.sendClubMessage({ clubId: 7, message: 'stale' });
    expect(of(a, 'error')).toHaveLength(1);                            // the stale restriction still applies ...
    expect(w.lookups).toHaveBeenCalledTimes(1);                        // ... and a refresh went out
    w.advance(6 * 60_000);                                             // 11 min old: not used
    await a.handlers.sendClubMessage({ clubId: 7, message: 'old' });
    expect(w.clubWrites).toEqual([[7, 1, 'old']]);
    release();                                                         // let the refresh finish (no timer left behind)
    await flush();
  });

  it('a restriction that has ended (chatRestrictedUntil passed) allows at once, before any refresh', async () => {
    const w = world();
    w.answers.set(ID_A, { ...RESTRICTED, chatRestrictedUntil: '2026-12-11T20:00:30.000Z' });
    await w.playStatusClient.getPlayStatus(ID_A);
    const a = w.sock('SA', { master: ID_A });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'early' });
    expect(w.clubWrites).toEqual([]);
    w.advance(31_000);
    await a.handlers.sendClubMessage({ clubId: 7, message: 'after' });
    expect(w.clubWrites).toEqual([[7, 1, 'after']]);
  });

  it('the stats master id counts too; no master id at all: allowed, no lookup', async () => {
    const w = world();
    w.answers.set(ID_A, RESTRICTED);
    await w.playStatusClient.getPlayStatus(ID_A);
    w.lookups.mockClear();
    const legacy = w.sock('SL', { stats: ID_A });
    await legacy.handlers.sendClubMessage({ clubId: 7, message: 'x' });
    expect(of(legacy, 'error')).toEqual([expect.objectContaining({ code: 'chat_restricted' })]);
    const none = w.sock('SN', { stats: null, uid: 3 });
    await none.handlers.sendClubMessage({ clubId: 7, message: 'y' });
    expect(w.clubWrites).toEqual([[7, 3, 'y']]);
    expect(w.lookups).not.toHaveBeenCalled();
  });

  it('a fail-open answer never refuses chat', async () => {
    const w = world();
    w.answers.set(ID_A, 'garbage');
    await w.playStatusClient.getPlayStatus(ID_A);
    const a = w.sock('SA', { master: ID_A });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'x' });
    expect(w.clubWrites).toEqual([[7, 1, 'x']]);
  });

  it('review fix PS-B3-3: a refused-line flood logs at most once per socket per 5 s; every line still gets its frame and is counted', async () => {
    const w = world();
    w.answers.set(ID_A, RESTRICTED);
    await w.playStatusClient.getPlayStatus(ID_A);
    const a = w.sock('SA', { master: ID_A, rooms: ['table:T1'], seatAt: 'T1' });
    const refusedLogs = () => w.warns.filter((l) => l.includes('"event":"chat_refused"'));
    for (let i = 0; i < 20; i++) await a.handlers.chatMessage({ message: `spam ${i}`, tableId: 'T1' });
    for (let i = 0; i < 5; i++) await a.handlers.coachWhisper({ targetSocketId: 'nobody', message: 'x' });
    await a.handlers.sendClubMessage({ clubId: 7, message: 'x' });
    expect(of(a, 'error')).toHaveLength(26);                           // every refused line is answered
    expect(w.m.playGateScopeRefusals.chat).toBe(26);                   // and counted
    expect(w.m.playGateScopeRefusals.chatByEvent).toEqual({ sendClubMessage: 1, chatMessage: 20, coachWhisper: 5 });
    expect(refusedLogs()).toHaveLength(1);                             // one log line in the window
    expect(refusedLogs()[0]).toContain(ID_A.slice(0, 8));
    expect(w.warns.join('\n')).not.toContain(ID_A);                    // 8-character prefix only
    w.advance(4_999);
    await a.handlers.chatMessage({ message: 'still inside', tableId: 'T1' });
    expect(refusedLogs()).toHaveLength(1);
    w.advance(1);                                                      // 5 s after the logged line
    await a.handlers.chatMessage({ message: 'next window', tableId: 'T1' });
    expect(refusedLogs()).toHaveLength(2);
    // The window is per socket: another socket's first refusal is logged at once.
    const b = w.sock('SB', { master: ID_A, uid: 1 });
    await b.handlers.sendClubMessage({ clubId: 7, message: 'y' });
    expect(refusedLogs()).toHaveLength(3);
    expect(of(a, 'error')).toHaveLength(28);
    expect(of(b, 'error')).toHaveLength(1);
    expect(w.clubWrites).toEqual([]);
    expect(w.roomEmits).toEqual([]);
  });
});

describe('index.ts prize-event gate + qualifier registration (the REAL handler and helper)', () => {
  function world(env: Record<string, string | undefined> = {}, gateSrc: (src: string) => string = (src) => src) {
    const answers = new Map<string, unknown>();
    const fetched: string[] = [];                                       // every request that reached the master
    const fetchImpl = (async (url: any) => {
      const m = /\/users\/([^/]+)\/play-status\/internal$/.exec(String(url));
      fetched.push(m ? decodeURIComponent(m[1]) : '');
      const a = answers.get(m ? decodeURIComponent(m[1]) : '');
      if (typeof a === 'number') return jsonResponse(a, { success: false });
      return jsonResponse(200, a === undefined ? { success: true, suspended: false, message: null } : a);
    }) as unknown as typeof fetch;
    const playStatusClient = createPlayStatusClient({ baseUrl: () => BASE, token: () => TOKEN, fetchImpl, logError: () => {} });
    const authSessions = new Map<string, any>();
    const logs: string[] = [];
    const code = [
      COUNTERS_SRC, gateSrc(fnSrc('async function prizeEventGateFor(')),
      'function wire(socket) {', handlerSrc('registerQualifierTournament', '\n  });\n'), '}',
    ].join('\n');
    const { exports: m, stubbed } = load(code, {
      playStatusClient, prizeEventRefusal, conductRefusal, authSessions,
      process: { env },
      console: { log() {}, error() {}, warn: (l: string) => logs.push(String(l)) },
      assertPlayable: async () => null,
      resolveMasterId: async (s: { id: string }) => authSessions.get(s.id)?.masterUserId || null,
      qualifierEventFor: () => null,                                    // stop right after the gates
      primeBroadcastOptOut: () => undefined,
    }, '{ wire, prizeEventGateFor, playGateScopeRefusals }');
    expect([...stubbed].filter((n) => /prize|Prize|conduct|Conduct|playStatus|playGate/.test(n))).toEqual([]);
    const sock = (id: string, master: string | null) => {
      const emitted: Array<[string, any]> = [];
      const handlers: Record<string, (...a: any[]) => any> = {};
      const s = { id, emitted, handlers, connected: true, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => { emitted.push([ev, d]); } };
      authSessions.set(id, { userId: 1, username: `u-${id}`, ...(master ? { masterUserId: master } : {}) });
      m.wire(s);
      return s;
    };
    const results = (s: { emitted: Array<[string, any]> }) => s.emitted.filter(([e]) => e === 'qualifierRegistrationResult').map(([, d]) => d);
    return { m, sock, answers, results, logs, playStatusClient, fetched };
  }
  const NOT_FOUND = expect.objectContaining({ success: false, code: 'qualifier_not_found' });

  it('a bar-games row: refused with the prize sentence and the details link, before the event lookup (qualifiers AND the Online League)', async () => {
    const w = world();
    w.answers.set(ID_A, { success: true, suspended: false, message: null, prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE, detailsUrl: STANDING_DETAILS_URL });
    const s = w.sock('SA', ID_A);
    for (const q of ['weekly-qualifier', 'online-league-night']) await s.handlers.registerQualifierTournament({ qualifierId: q, playerName: 'x', phone: '' });
    expect(w.results(s)).toStrictEqual(['weekly-qualifier', 'online-league-night'].map((q) => (
      { success: false, error: PRIZE_SENTENCE, code: 'player_suspended', qualifierId: q, detailsUrl: STANDING_DETAILS_URL })));
    expect(w.m.playGateScopeRefusals.prize).toBe(2);
    expect(w.logs.join('\n')).toContain('"event":"prize_event_refused"');
    expect(w.logs.join('\n')).not.toContain(ID_A);                       // 8-character prefix only
    expect(w.logs.join('\n')).toContain(ID_A.slice(0, 8));
  });

  it('a normal account, a chat-only row, an old master answer, a fail-open lookup: through the gate (the event lookup answers next)', async () => {
    const w = world();
    w.answers.set(ID_B, { success: true, suspended: false, chatRestricted: true, chatMessage: CHAT_SENTENCE });
    w.answers.set('0c0c0c0c-0000-4000-8000-00000000000c', 503);
    for (const id of [ID_A, ID_B, '0c0c0c0c-0000-4000-8000-00000000000c']) {
      const s = w.sock(`S-${id.slice(0, 4)}`, id);
      await s.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
      expect(w.results(s)).toEqual([NOT_FOUND]);
    }
    expect(w.m.playGateScopeRefusals.prize).toBe(0);
  });

  it('conduct: refused only when ONLINE_CONDUCT_ENFORCE is exactly \'1\' (+ conductVersion); the prize refusal wins over it', async () => {
    const required = { success: true, suspended: false, message: null, conductAcceptRequired: true, conductVersion: 2 };
    for (const v of [undefined, '0', 'true', 'yes']) {
      const w = world({ ONLINE_CONDUCT_ENFORCE: v });
      w.answers.set(ID_A, required);
      const s = w.sock('SA', ID_A);
      await s.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
      expect({ v, r: w.results(s) }).toEqual({ v, r: [NOT_FOUND] });
    }
    const w = world({ ONLINE_CONDUCT_ENFORCE: '1' });
    w.answers.set(ID_A, required);
    w.answers.set(ID_B, { ...required, prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE });
    const a = w.sock('SA', ID_A);
    await a.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
    expect(w.results(a)).toStrictEqual([{
      success: false, error: CONDUCT_ACCEPT_REQUIRED_MESSAGE, code: 'conduct_acceptance_required', qualifierId: 'weekly-qualifier', conductVersion: 2,
    }]);
    const b = w.sock('SB', ID_B);
    await b.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
    expect(w.results(b)).toEqual([expect.objectContaining({ code: 'player_suspended', error: PRIZE_SENTENCE })]);
    expect([w.m.playGateScopeRefusals.prize, w.m.playGateScopeRefusals.conduct]).toEqual([1, 1]);
    // An accepted account passes even with the switch on.
    w.answers.set('0d0d0d0d-0000-4000-8000-00000000000d', { success: true, suspended: false, conductAcceptRequired: false, conductVersion: 2 });
    const c = w.sock('SC', '0d0d0d0d-0000-4000-8000-00000000000d');
    await c.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
    expect(w.results(c)).toEqual([NOT_FOUND]);
  });

  it('prizeEventGateFor with no master id: null, no lookup', async () => {
    const w = world();
    expect(await w.m.prizeEventGateFor({ id: 'none' }, 'registerQualifierTournament')).toBeNull();
    expect(w.playStatusClient.counters().lookups).toBe(0);
  });

  // ── Review fix PS-B3-1 (+ missed-poker-3d): the .online Code sheet's "I agree" goes
  // straight to the master, so poker-server's cached answer (60 s) still says
  // conductAcceptRequired. A conduct refusal re-reads the master once first.
  const REQUIRED = { success: true, suspended: false, message: null, conductAcceptRequired: true, conductVersion: 2 };
  const ACCEPTED = { success: true, suspended: false, message: null, conductAcceptRequired: false, conductVersion: 2 };
  const register = (s: { handlers: Record<string, (...a: any[]) => any> }) =>
    s.handlers.registerQualifierTournament({ qualifierId: 'weekly-qualifier', playerName: 'x', phone: '' });
  const CONDUCT_FRAME = {
    success: false, error: CONDUCT_ACCEPT_REQUIRED_MESSAGE, code: 'conduct_acceptance_required', qualifierId: 'weekly-qualifier', conductVersion: 2,
  };

  it('PS-B3-1: refuse, accept on the master, register again within 60 s: allowed (one fresh read per refusal, none on an allowed entry)', async () => {
    const w = world({ ONLINE_CONDUCT_ENFORCE: '1' });
    w.answers.set(ID_A, REQUIRED);
    await w.playStatusClient.getPlayStatus(ID_A);                       // the play gate filled the cache
    const s = w.sock('SA', ID_A);
    await register(s);
    expect(w.results(s)).toStrictEqual([CONDUCT_FRAME]);                // still required on the fresh read
    expect(w.fetched).toEqual([ID_A, ID_A]);                            // the cached answer + ONE re-read
    expect(w.m.playGateScopeRefusals.conduct).toBe(1);
    w.answers.set(ID_A, ACCEPTED);                                      // "I agree" on the sheet (master only)
    await register(s);                                                  // seconds later: the cache still says required
    expect(w.results(s)).toEqual([CONDUCT_FRAME, NOT_FOUND]);           // through the gate (the event lookup answers next)
    expect(w.fetched).toEqual([ID_A, ID_A, ID_A]);
    expect(w.m.playGateScopeRefusals.conduct).toBe(1);
    expect(w.logs.filter((l) => l.includes('"event":"conduct_entry_refused"'))).toHaveLength(1);
    await register(s);                                                  // the fresh answer is cached: no extra read
    expect(w.results(s)).toEqual([CONDUCT_FRAME, NOT_FOUND, NOT_FOUND]);
    expect(w.fetched).toHaveLength(3);
    expect(w.logs.join('\n')).not.toContain(ID_A);                      // 8-character prefix only
  });

  it('PS-B3-1: a fail-open re-read allows; the switch off or an accepted account never re-reads', async () => {
    const w = world({ ONLINE_CONDUCT_ENFORCE: '1' });
    w.answers.set(ID_A, REQUIRED);
    await w.playStatusClient.getPlayStatus(ID_A);
    w.answers.set(ID_A, 503);                                           // the master is down at the re-read
    const s = w.sock('SA', ID_A);
    await register(s);
    expect(w.results(s)).toEqual([NOT_FOUND]);
    expect(w.fetched).toEqual([ID_A, ID_A]);
    expect(w.m.playGateScopeRefusals.conduct).toBe(0);
    // An accepted account with the switch on: the cached answer decides, no re-read.
    w.answers.set(ID_B, ACCEPTED);
    await w.playStatusClient.getPlayStatus(ID_B);
    const b = w.sock('SB', ID_B);
    await register(b);
    expect(w.results(b)).toEqual([NOT_FOUND]);
    expect(w.fetched.filter((x) => x === ID_B)).toHaveLength(1);
    // The switch off: a required account is never refused and never re-read.
    for (const v of [undefined, '0']) {
      const off = world({ ONLINE_CONDUCT_ENFORCE: v });
      off.answers.set(ID_A, REQUIRED);
      await off.playStatusClient.getPlayStatus(ID_A);
      const o = off.sock('SO', ID_A);
      await register(o);
      expect({ v, r: off.results(o), fetched: off.fetched.length }).toEqual({ v, r: [NOT_FOUND], fetched: 1 });
    }
  });

  it('PS-B3-1 CONTROL: without the re-read (the step-5 gate as built) the accepted player was refused again for up to 60 s', async () => {
    const FIX = [
      'playStatusClient.invalidate(id);', 'const fresh = await playStatusClient.getPlayStatus(id);',
      'const freshPrize = prizeEventRefusal(fresh);', 'if (freshPrize) return refusePrize(freshPrize);', 'conduct = conductRefusal(fresh, true);',
    ];
    const w = world({ ONLINE_CONDUCT_ENFORCE: '1' }, (src) => {
      for (const line of FIX) expect(src.split(line).length - 1).toBe(1);
      return FIX.reduce((acc, line) => acc.split(line).join(''), src);
    });
    w.answers.set(ID_A, REQUIRED);
    await w.playStatusClient.getPlayStatus(ID_A);
    const s = w.sock('SA', ID_A);
    await register(s);
    w.answers.set(ID_A, ACCEPTED);
    await register(s);
    expect(w.results(s)).toStrictEqual([CONDUCT_FRAME, CONDUCT_FRAME]);
    expect(w.fetched).toEqual([ID_A]);
  });

  // ── Round-2 fix R2-PS-REREAD: the re-read's FRESH answer decides the prize /
  // suspension check too (a ban issued inside the 60 s cache window), prize first.
  const BANNED_ACCEPTED = { success: true, suspended: true, message: ONLINE_SENTENCE, detailsUrl: STANDING_DETAILS_URL, conductAcceptRequired: false, conductVersion: 2 };
  const BAR_ACCEPTED = { success: true, suspended: false, message: null, prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE, conductAcceptRequired: false, conductVersion: 2 };
  const BAR_REQUIRED = { ...BAR_ACCEPTED, conductAcceptRequired: true };

  it('R2-PS-REREAD: cached "Code required", then the Code is accepted AND a ban is issued within 60 s: the fresh answer refuses with the suspension sentence', async () => {
    for (const [fresh, frame] of [
      [BANNED_ACCEPTED, { success: false, error: ONLINE_SENTENCE, code: 'player_suspended', qualifierId: 'weekly-qualifier', detailsUrl: STANDING_DETAILS_URL }],
      [BAR_ACCEPTED, { success: false, error: PRIZE_SENTENCE, code: 'player_suspended', qualifierId: 'weekly-qualifier' }],
      [BAR_REQUIRED, { success: false, error: PRIZE_SENTENCE, code: 'player_suspended', qualifierId: 'weekly-qualifier' }],   // prize wins, as on the cached answer
    ] as const) {
      const w = world({ ONLINE_CONDUCT_ENFORCE: '1' });
      w.answers.set(ID_A, REQUIRED);
      await w.playStatusClient.getPlayStatus(ID_A);                     // the play gate filled the cache (not suspended then)
      w.answers.set(ID_A, fresh);                                       // accepted on the master + banned, seconds later
      const s = w.sock('SA', ID_A);
      await register(s);
      expect(w.results(s)).toStrictEqual([frame]);
      expect(w.fetched).toEqual([ID_A, ID_A]);                          // the cached answer + ONE re-read
      expect([w.m.playGateScopeRefusals.prize, w.m.playGateScopeRefusals.conduct]).toEqual([1, 0]);
      expect(w.logs.filter((l) => l.includes('"event":"prize_event_refused"'))).toHaveLength(1);
      expect(w.logs.join('\n')).not.toContain(ID_A);                    // 8-character prefix only
      expect(w.logs.join('\n')).toContain(ID_A.slice(0, 8));
    }
  });

  it('R2-PS-REREAD: a fresh answer that is fine (accepted, no ban) or fail-open still allows; a fresh "still required" still refuses with the Code frame', async () => {
    for (const [fresh, expected, counters] of [
      [ACCEPTED, NOT_FOUND, [0, 0]],
      [503, NOT_FOUND, [0, 0]],
      [REQUIRED, CONDUCT_FRAME, [0, 1]],
    ] as const) {
      const w = world({ ONLINE_CONDUCT_ENFORCE: '1' });
      w.answers.set(ID_A, REQUIRED);
      await w.playStatusClient.getPlayStatus(ID_A);
      w.answers.set(ID_A, fresh);
      const s = w.sock('SA', ID_A);
      await register(s);
      expect({ fresh, r: w.results(s) }).toEqual({ fresh, r: [expected] });
      expect([w.m.playGateScopeRefusals.prize, w.m.playGateScopeRefusals.conduct]).toEqual(counters);
    }
  });

  it('R2-PS-REREAD CONTROL: the round-1 gate (fresh answer checked for the Code only) let the newly banned player through', async () => {
    const R2 = ['const freshPrize = prizeEventRefusal(fresh);', 'if (freshPrize) return refusePrize(freshPrize);'];
    const w = world({ ONLINE_CONDUCT_ENFORCE: '1' }, (src) => {
      for (const line of R2) expect(src.split(line).length - 1).toBe(1);
      return R2.reduce((acc, line) => acc.split(line).join(''), src);
    });
    w.answers.set(ID_A, REQUIRED);
    await w.playStatusClient.getPlayStatus(ID_A);
    w.answers.set(ID_A, BANNED_ACCEPTED);
    const s = w.sock('SA', ID_A);
    await register(s);
    expect(w.results(s)).toEqual([NOT_FOUND]);                          // through the gate: the defect
    expect(w.m.playGateScopeRefusals.prize).toBe(0);
  });
});

describe('index.ts screenQualifierRegistrants — the start screen (qualifiers and the Online League) also removes a bar-games row', () => {
  const SCREEN = fnSrc('async function screenQualifierRegistrants(');
  const PREDICATE = ' (s) => s.suspended || s.prizeEventsBlocked === true,';
  async function screen(src: string) {
    const answers = new Map<string, unknown>([
      ['m-all', { success: true, suspended: true, message: ONLINE_SENTENCE }],
      ['m-bar', { success: true, suspended: false, message: null, prizeEventsBlocked: true, prizeEventsMessage: PRIZE_SENTENCE }],
      ['m-chat', { success: true, suspended: false, message: null, chatRestricted: true, chatMessage: CHAT_SENTENCE }],
      ['m-old', { success: true, suspended: false, message: null }],
      ['m-down', 503],
    ]);
    const { c } = masterClient(answers);
    const refunds: string[] = [];
    const unregistered: string[] = [];
    const broadcasts: string[] = [];
    const { exports: m } = load(src, {
      partitionSuspendedRegistrants, playStatusClient: c, console: quiet,
      process: { env: { MASTER_API_URL: 'https://master.test', INTERNAL_NOTIFY_TOKEN: 't' } },
      refundQualifierCreditOnMaster: async (cid: string) => { refunds.push(cid); return true; },
      auditLog: () => undefined,
      fetch: async (_url: string, init: any) => { unregistered.push(JSON.parse(init.body).userId); return { ok: true }; },
      broadcastQualifierUpdate: (id: string) => broadcasts.push(id),
    }, '{ screenQualifierRegistrants }');
    const qt: any = {
      status: 'registering', masterQualifierId: 'mq-1',
      players: ['m-all', 'm-bar', 'm-chat', 'm-old', 'm-down'].map((id, i) => ({ playerId: `p-${i}`, masterPlayerId: id, consumedCreditId: `credit-${id}` })),
    };
    await m.screenQualifierRegistrants('Q-1', qt);
    await flush();
    return { kept: qt.players.map((p: any) => p.masterPlayerId), refunds, unregistered, broadcasts };
  }

  it('suspended and bar-games registrants are removed silently with their credit back; chat-only, an old answer and a fail-open lookup stay', async () => {
    expect(await screen(SCREEN)).toEqual({
      kept: ['m-chat', 'm-old', 'm-down'], refunds: ['credit-m-all', 'credit-m-bar'], unregistered: ['m-all', 'm-bar'], broadcasts: ['Q-1'],
    });
  });

  it('CONTROL — without the predicate (the pre-step-5 screen) the bar-games registrant would have been seated', async () => {
    expect(SCREEN).toContain(PREDICATE);
    const pre = SCREEN.split(PREDICATE).join('');
    expect((await screen(pre)).kept).toEqual(['m-bar', 'm-chat', 'm-old', 'm-down']);
  });
});

describe('index.ts consumeQualifierCreditOnMaster — the 423 body is read once for its sentence', () => {
  function consume(res: unknown) {
    const { exports: m } = load([slice('const qualifierCreditOwners = new Map', ';\n'), fnSrc('async function consumeQualifierCreditOnMaster(')].join('\n'), {
      process: { env: { MASTER_API_URL: 'https://master.test', INTERNAL_NOTIFY_TOKEN: 't' } },
      fetch: async () => res, refusalMessageFromBody, noteQualifierCreditChange: () => undefined, console: quiet,
    }, '{ consumeQualifierCreditOnMaster }');
    return m.consumeQualifierCreditOnMaster(ID_A, 'weekly', 'q', 'entry');
  }
  it('423 with the master body -> its message', async () => {
    expect(await consume({ ok: false, status: 423, json: async () => ({ success: false, code: 'player_suspended', message: PRIZE_SENTENCE }) }))
      .toStrictEqual({ consumed: false, error: 'http_423', message: PRIZE_SENTENCE });
  });
  it('an unreadable body / no json method -> no message, the status code unchanged', async () => {
    expect(await consume({ ok: false, status: 423, json: async () => { throw new Error('bad json'); } })).toEqual({ consumed: false, error: 'http_423' });
    expect(await consume({ ok: false, status: 500 })).toEqual({ consumed: false, error: 'http_500' });
  });
  it('a 200 answer is unchanged', async () => {
    expect(await consume({ ok: true, status: 200, json: async () => ({ consumed: true, creditId: 'c-1' }) })).toEqual({ consumed: true, creditId: 'c-1' });
  });
});

// ── Review fix PS-B3-2: the hand-start stand-up keeps its decision (`suspended`)
// but says the master's sentence from the same cached answer, as every join does.
describe('index.ts standUpSuspendedSeat — the master sentence (the REAL function)', () => {
  function world() {
    const answers = new Map<string, unknown>();
    const fetchImpl = (async (url: any) => {
      const m = /\/users\/([^/]+)\/play-status\/internal$/.exec(String(url));
      const a = answers.get(m ? decodeURIComponent(m[1]) : '');
      return jsonResponse(200, a === undefined ? { success: true, suspended: false, message: null } : a);
    }) as unknown as typeof fetch;
    const playStatusClient = createPlayStatusClient({ baseUrl: () => BASE, token: () => TOKEN, fetchImpl, logError: () => {} });
    const live = new Map<string, any>();
    const authSessions = new Map<string, any>();
    const multiTableSessions = new Map<string, any[]>();
    const left: string[] = [];
    const credits: number[] = [];
    const playGateHandStart = { disqualified: 0, standUps: 0 };
    const playGateRefusals = { player_suspended: 0 };
    const logs: string[] = [];                                          // console.warn lines (R2-PS-LOG)
    const code = [fnSrc('function suspendedSeatCanStandUp('), fnSrc('function standUpSuspendedSeat(')].join('\n');
    const { exports: m, stubbed } = load(code, {
      playStatusClient, HAND_GATE_MAX_STATUS_AGE_MS, PLAYER_SUSPENDED_MESSAGE, authSessions, multiTableSessions,
      io: { sockets: { sockets: live } }, tournamentTables: new Map(), playGateHandStart, playGateRefusals,
      handlePlayerLeave: (s: { id: string }) => { left.push(s.id); },
      tableManager: { getTable: () => undefined },                      // the leave tore the table down: no spectate step
      creditSeatStackToWallet: (_u: number, _n: string, _t: string, seat: { chipCount: number }) => { credits.push(seat.chipCount); },
      sitOutTracker: new Map(), syncSitOutToTable() {}, broadcastGameState() {},
      console: { ...quiet, warn: (l: unknown) => logs.push(String(l)) },
    }, '{ standUpSuspendedSeat }');
    expect([...stubbed].filter((n) => /playStatus|PLAYER_SUSPENDED|HAND_GATE|Sessions|playGate/.test(n))).toEqual([]);
    const seatAt = (sid: string, master: string, kind: 'main' | 'additional') => {
      const emitted: Array<[string, any]> = [];
      const sock = { id: sid, emitted, emit: (ev: string, d: any) => { emitted.push([ev, d]); }, leave() {}, join() {} };
      live.set(sid, sock);
      authSessions.set(sid, { userId: 1, username: `u-${sid}`, masterUserId: master });
      if (kind === 'additional') multiTableSessions.set(sid, [{ tableId: 'T1', seatIndex: 0 }]);
      const table = {
        seats: [{ state: 'occupied', isAI: false, chipCount: 500, playerId: `p-${sid}`, deadBlindOwedChips: 0, missedBlind: 'none' }],
        standUp(i: number) { this.seats[i] = { state: 'empty' } as any; },
      };
      m.standUpSuspendedSeat(table, 'T1', 0, { socketId: sid, kind }, master, false);
      return emitted.filter(([e]) => e === 'error').map(([, d]) => d);
    };
    return { answers, playStatusClient, seatAt, left, credits, playGateHandStart, playGateRefusals, logs };
  }

  it('an .online-only row: the scoped, dated sentence and the details link (main and additional seats)', async () => {
    const w = world();
    w.answers.set(ID_A, { success: true, suspended: true, message: ONLINE_SENTENCE, detailsUrl: STANDING_DETAILS_URL });
    await w.playStatusClient.getPlayStatus(ID_A);                       // the answer planHandStartGate stood him up on
    for (const kind of ['main', 'additional'] as const) {
      expect(w.seatAt(`S-${kind}`, ID_A, kind)).toStrictEqual([
        { message: ONLINE_SENTENCE, code: 'player_suspended', tableId: 'T1', detailsUrl: STANDING_DETAILS_URL },
      ]);
    }
    expect(w.left).toEqual(['S-main']);                                // the decision and the teardown are unchanged
    expect(w.credits).toEqual([500]);
    expect([w.playGateHandStart.standUps, w.playGateRefusals.player_suspended]).toEqual([2, 2]);
  });

  it('an old master answer (the fixed sentence or none) and a linked match: the frame is exactly as before / no detailsUrl key', async () => {
    const w = world();
    w.answers.set(ID_A, { success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE });
    w.answers.set(ID_B, { success: true, suspended: true, message: null });
    const LINKED = '0e0e0e0e-0000-4000-8000-00000000000e';
    // scopeText.js LINKED_PLAYER_MESSAGE (the P2 sentence).
    const LINKED_SENTENCE = "This phone number is linked to an account that can't play right now. If that isn't you, message Support in the American Pub Poker app.";
    w.answers.set(LINKED, { success: true, suspended: true, message: LINKED_SENTENCE });
    for (const id of [ID_A, ID_B, LINKED]) await w.playStatusClient.getPlayStatus(id);
    expect(w.seatAt('SA', ID_A, 'additional')).toStrictEqual([{ message: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId: 'T1' }]);
    expect(w.seatAt('SB', ID_B, 'main')).toStrictEqual([{ message: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId: 'T1' }]);
    expect(w.seatAt('SL', LINKED, 'additional')).toStrictEqual([{ message: LINKED_SENTENCE, code: 'player_suspended', tableId: 'T1' }]);
  });

  it('no cached answer any more (cannot happen between the plan and the stand-up, no await): the constant', () => {
    const w = world();
    expect(w.seatAt('SA', ID_A, 'additional')).toStrictEqual([{ message: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId: 'T1' }]);
  });

  // ── Round-2 R2-PS-STANDUP-TEST: the STEP-5 master's body for an OWN legacy
  // no-end all-games row (mono disciplineScopesSurfaces.test.js) carries the
  // owner's constant sentence AND the standing link. The frame is the constant +
  // a details link: the one documented delta from live for this case (every join
  // refusal after step 5 carries the same link). An OLD master's body (no
  // detailsUrl) still gives the exact old frame (the test above).
  it('the step-5 master\'s legacy own all-games body: the constant sentence + the details link (main and additional seats)', async () => {
    const w = world();
    w.answers.set(ID_A, {
      success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE, endsAt: null,
      prizeEventsBlocked: true, prizeEventsMessage: PLAYER_SUSPENDED_MESSAGE,
      chatRestricted: false, chatMessage: null, chatRestrictedUntil: null,
      detailsUrl: STANDING_DETAILS_URL, conductAcceptRequired: true, conductVersion: 1,
    });
    await w.playStatusClient.getPlayStatus(ID_A);
    for (const kind of ['main', 'additional'] as const) {
      expect(w.seatAt(`S-${kind}`, ID_A, kind)).toStrictEqual([
        { message: PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId: 'T1', detailsUrl: STANDING_DETAILS_URL },
      ]);
    }
    // The key order of the frame is the old frame's, the link appended last.
    expect(Object.keys(w.seatAt('S-again', ID_A, 'additional')[0])).toEqual(['message', 'code', 'tableId', 'detailsUrl']);
  });

  // ── Round-2 R2-PS-LOG: the stand-up log line carries an 8-character id prefix, never the whole master id.
  it('R2-PS-LOG: seat_stood_up_suspended logs the 8-character master id prefix only', async () => {
    const w = world();
    w.answers.set(ID_A, { success: true, suspended: true, message: PLAYER_SUSPENDED_MESSAGE });
    await w.playStatusClient.getPlayStatus(ID_A);
    for (const kind of ['main', 'additional'] as const) w.seatAt(`S-${kind}`, ID_A, kind);
    const lines = w.logs.filter((l) => l.includes('"event":"seat_stood_up_suspended"'));
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l).not.toContain(ID_A);
      expect(JSON.parse(l.replace(/^\[play-gate\] /, '')).masterId).toBe(ID_A.slice(0, 8));
    }
  });
});

describe('index.ts standUpAbsentTournamentSeat — R2-PS-LOG: its log lines carry the 8-character master id prefix only (the REAL function)', () => {
  function world() {
    const logs: string[] = [];
    const audits: Array<[string, string, any]> = [];
    const reservedSeats = new Map<number, any>();
    const playGateHandStart = { disqualified: 0, absentDisqualified: 0, standUps: 0 };
    const { exports: m, stubbed } = load(fnSrc('function standUpAbsentTournamentSeat('), {
      playGateHandStart, reservedSeats, playerSessions: new Map(), multiTableSessions: new Map(),
      auditLog: (actor: string, action: string, details: any) => { audits.push([actor, action, details]); },
      sitOutTracker: new Map(), syncSitOutToTable() {}, broadcastGameState() {}, tournamentTables: new Map([['T1', 'TOUR-1']]),
      console: { ...quiet, warn: (l: unknown) => logs.push(String(l)) },
    }, '{ standUpAbsentTournamentSeat }');
    expect([...stubbed]).toEqual([]);
    const table = () => ({
      seats: [{ state: 'occupied', isAI: false, chipCount: 0, playerId: 'p-1', deadBlindOwedChips: 0, missedBlind: 'none' }],
      standUp(i: number) { this.seats[i] = { state: 'empty' } as any; },
    });
    return { m, logs, audits, table, playGateHandStart };
  }
  const lineOf = (logs: string[], event: string) => logs.filter((l) => l.includes(`"event":"${event}"`)).map((l) => JSON.parse(l.replace(/^\[play-gate\] /, '')));

  it('seat_stood_up_suspended (absent) and absent_tournament_seat_not_disqualified: masterId is the prefix; nothing else changes', () => {
    const w = world();
    const away = { localUserId: 7, staleOwner: null };
    const t1 = w.table();
    w.m.standUpAbsentTournamentSeat(t1, 'T1', 0, away, ID_A, true);
    expect(t1.seats[0].state).toBe('empty');                            // stood up, as before
    expect(lineOf(w.logs, 'seat_stood_up_suspended')).toStrictEqual([{
      event: 'seat_stood_up_suspended', tableId: 'T1', seatIndex: 0, masterId: ID_A.slice(0, 8), localUserId: 7,
      kind: 'absent', tournamentId: 'TOUR-1', disqualified: true,
    }]);
    const t2 = w.table();
    w.m.standUpAbsentTournamentSeat(t2, 'T1', 0, away, ID_B, false);
    expect(t2.seats[0].state).toBe('occupied');                         // not disqualified: left in play, as before
    expect(lineOf(w.logs, 'absent_tournament_seat_not_disqualified')).toStrictEqual([{
      event: 'absent_tournament_seat_not_disqualified', tableId: 'T1', seatIndex: 0, masterId: ID_B.slice(0, 8), localUserId: 7,
    }]);
    expect(w.logs.join('\n')).not.toContain(ID_A);
    expect(w.logs.join('\n')).not.toContain(ID_B);
    expect([w.playGateHandStart.standUps, w.playGateHandStart.absentDisqualified]).toEqual([1, 1]);
  });
});
