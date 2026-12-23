/**
 * Platform sweep 2026-12-22, group ps (poker-server). One regression guard per fix:
 *
 *  1. P0 ps-game-deck-commitment-reveals-cards (+ p3d-deck-fingerprint-reveals-cards,
 *     open-online-deck-commitment-leaks-every-card): the pre-hand deckCommitment hash
 *     is sha256(seed); the shuffle's PRNG used to be seeded from that same digest, so
 *     the hash rebuilt every hole card and the board. Now the PRNG comes from
 *     HMAC-SHA256(key = seed, 'deck-shuffle-v2'). The hash stays sha256(seed).
 *  2. ps-game-qualifiers-tier-pii-public (+ open-online-qualifiers-endpoint-leaks-names-ids):
 *     GET /api/qualifiers/:tier answers an anonymous caller {success, tier, count} only;
 *     the rows need X-Internal-Token; an unknown tier is a 404.
 *  3. ps-game-qualifier-refresh-unauth-amplifier: concurrent callers share ONE master
 *     read; an anonymous POST /api/qualifiers/refresh forces at most one per minute.
 *  4. ps-game-cashout-single-attempt-loss: a cash-out / refund credit carries ONE
 *     idempotency key; a failed first attempt is settled by the prize ledger under the
 *     same key (never twice, even when the first attempt had committed).
 *  5. ps-game-league-reentry-no-audit: tests/onlineLeague.test.ts (LEAGUE_REENTRY row).
 *  6. ps-game-posted-bb-zero: no 'posted SB 0' / 'posted BB 0' line.
 *  7. open-entry-code-credit-insert-500-burns-code (poker-server half): a code is not
 *     burned when the master refused the credit; a credited code is never re-claimed.
 *
 * The PGlite block runs the REAL credit SQL and SKIPS unless PGLITE_PATH is set AND node
 * runs with --experimental-vm-modules (the localBanMirror.test.ts pattern):
 *   PGLITE_PATH=.../@electric-sql/pglite node --experimental-vm-modules node_modules/jest/bin/jest.js tests/platformSweepPs.test.ts
 * Names and ids are invented.
 */
import vm from 'vm';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { CardDeck } from '../src/game/CardDeck';
import { PokerTable } from '../src/game/PokerTable';
import { createPrizeLedger, PRIZE_LEDGER_DDL } from '../src/game/prizeLedger';
import { addChipsToUser, IDEMPOTENT_CHIP_CREDIT_SQL } from '../src/auth/authManager';
import { SRC, slice, fnSrc, handlerSrc, load, flush } from './helpers/indexSource';
import { createFakeLedgerDb } from './helpers/fakeLedgerDb';
import { pinLegacyDeckOrder } from './helpers/legacyDeckOrder';

const quiet = { log() {}, warn() {}, error() {}, info() {} };

// ---------------------------------------------------------------------------
// 1. The deck commitment does not reveal the deck
// ---------------------------------------------------------------------------

type C = { suit: number; rank: number };
const id = (c: C) => c.suit * 13 + (c.rank - 2);
const freshOrder = (): C[] => { const a: C[] = []; for (let s = 0; s <= 3; s++) for (let r = 2; r <= 14; r++) a.push({ suit: s, rank: r }); return a; };
function xorshift(digest: Buffer): () => number {
  let s0 = digest.readUInt32BE(0), s1 = digest.readUInt32BE(4), s2 = digest.readUInt32BE(8), s3 = digest.readUInt32BE(12);
  return () => {
    const t = s1 << 9;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = (s3 << 11) | (s3 >>> 21);
    return (s0 >>> 0) / 4294967296;
  };
}
function fisherYates(rng: () => number, cards: C[] = freshOrder()): number[] {
  for (let i = cards.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [cards[i], cards[j]] = [cards[j], cards[i]]; }
  return cards.map(id);
}
/** What an observer could rebuild from the PUBLIC hash (the attack: the hash bytes were the PRNG state). */
const fromHash = (hashHex: string) => fisherYates(xorshift(Buffer.from(hashHex, 'hex')));
/** The documented replay from the REVEALED seed (verification after the hand). */
const fromSeed = (seed: string) => fisherYates(xorshift(createHmac('sha256', seed).update('deck-shuffle-v2').digest()));
const dealt = (d: CardDeck) => ((d as any).cards as C[]).map(id);

describe('P0 — the pre-hand deck commitment cannot rebuild the deck', () => {
  it('the hash is still sha256(seed); the order rebuilt from the hash never matches the dealt order (it matched 50 / 50 live)', () => {
    let leaks = 0;
    for (let n = 0; n < 300; n++) {
      const d = new CardDeck();
      const c = d.shuffle(n);
      expect(c.hash).toBe(createHash('sha256').update(c.seed).digest('hex'));
      if (fromHash(c.hash).join(',') === dealt(d).join(',')) leaks++;
      // Not even the first card dealt (it was the first hole card of the first seat).
      expect(fromHash(c.hash).slice(0, 18)).not.toEqual(dealt(d).slice(0, 18));
    }
    expect(leaks).toBe(0);
  });

  it('the revealed seed replays the exact order (HMAC-SHA256(key = seed, "deck-shuffle-v2") into the same xorshift + Fisher-Yates)', () => {
    for (let n = 0; n < 50; n++) {
      const d = new CardDeck();
      const c = d.shuffle(n);
      expect(fromSeed(c.seed)).toEqual(dealt(d));
    }
  });

  it('serialize -> deserialize replays the same order and deal pointer; a snapshot from the old process (no deckDerivation) replays the OLD order', () => {
    const d = new CardDeck();
    const c = d.shuffle(7);
    d.dealOne(); d.dealOne(); d.dealOne();
    const snap = d.serialize();
    expect(snap.deckDerivation).toBe(2);
    const back = CardDeck.deserialize(snap);
    expect(dealt(back)).toEqual(dealt(d));
    expect(back.getDealIndex()).toBe(3);
    expect(back.commitment).toEqual(c);
    // A pre-fix Redis snapshot: the order it was dealt with (sha256 PRNG), never a new one.
    const legacy = CardDeck.deserialize({ commitment: c, currentIndex: 3 });
    expect(dealt(legacy)).toEqual(fisherYates(xorshift(createHash('sha256').update(c.seed).digest())));
  });

  it('shuffleForeignCards (draw-game discards) is unchanged: sha256(seed + ":" + domain), never exposed', () => {
    const d = new CardDeck();
    const c = d.shuffle(3);
    const cards = freshOrder().slice(0, 20);
    const got = d.shuffleForeignCards(cards, 'discards:2').map(id);
    expect(got).toEqual(fisherYates(xorshift(createHash('sha256').update(c.seed + ':discards:2').digest()), freshOrder().slice(0, 20)));
  });

  it('every card exactly once (the derivation change kept a valid permutation)', () => {
    for (let n = 0; n < 200; n++) {
      const d = new CardDeck();
      d.shuffle(n);
      expect(new Set(dealt(d)).size).toBe(52);
    }
  });

  it('TEST-ONLY pin (tests/helpers/legacyDeckOrder.ts, the bot simulations\' samples): the pre-fix order from the same seed and commitment; restored, the keyed order again', () => {
    const unpin = pinLegacyDeckOrder();
    try {
      for (let n = 0; n < 20; n++) {
        const d = new CardDeck();
        const c = d.shuffle(n);
        expect(c.hash).toBe(createHash('sha256').update(c.seed).digest('hex'));
        // = the replay of a pre-fix snapshot (the old order), not the production order
        expect(dealt(d)).toEqual(dealt(CardDeck.deserialize({ commitment: c, currentIndex: 0 })));
        expect(dealt(d)).not.toEqual(fromSeed(c.seed));
        // a shuffle without a reset first continues from the current order, as the old shuffle did
        const prev = ((d as any).cards as C[]).slice();
        const c2 = d.shuffle(n + 100);
        expect(dealt(d)).toEqual(fisherYates(xorshift(createHash('sha256').update(c2.seed).digest()), prev));
      }
    } finally { unpin(); }
    const d = new CardDeck();
    const c = d.shuffle(1);
    expect(dealt(d)).toEqual(fromSeed(c.seed));
  });
});

// ---------------------------------------------------------------------------
// 6. No 'posted SB 0' / 'posted BB 0'
// ---------------------------------------------------------------------------

describe("ps-game-posted-bb-zero — a blind the ante already took whole is not logged as 'posted 0'", () => {
  const holdem = (stacks: Array<[number, number]>) => {
    const t = new PokerTable({ tableId: 'T', tableName: 'T', smallBlind: 50, bigBlind: 100, ante: 25, minBuyIn: 1, maxBuyIn: 1_000_000, maxPlayers: 9 } as any);
    for (const [seat, chips] of stacks) t.sitDown(seat, `P${seat}`, chips, `p${seat}`, false);
    return t;
  };
  it('the big blind whose ante took his whole stack: no BB line, no 0 blindPosted; the posts still add up to the pot', () => {
    const probe = holdem([[0, 5000], [1, 5000], [2, 5000], [3, 5000]]);
    expect(probe.startNewHand()).toBe(true);
    const bb = probe.previousBigBlindSeat;
    const sb = probe.smallBlindSeat;
    expect(bb).toBeGreaterThanOrEqual(0);
    const t = holdem([0, 1, 2, 3].map((s) => [s, s === bb || s === sb ? 25 : 5000] as [number, number]));
    const blinds: any[] = [];
    t.on('blindPosted', (e: any) => blinds.push(e));
    expect(t.startNewHand()).toBe(true);
    expect(t.previousBigBlindSeat).toBe(bb);
    const lines = t.actionLog.map((a) => a.action);
    expect(lines.filter((a) => /^posted (SB|BB) 0$/.test(a))).toEqual([]);
    expect(lines.some((a) => a.startsWith('posted BB'))).toBe(false);
    expect(lines.some((a) => a.startsWith('posted SB'))).toBe(false);
    expect(blinds.filter((b) => b.amount === 0)).toEqual([]);
    const amount = (a: string) => Number((/(\d+)\s*$/.exec(a) || [])[1] || 0);
    expect(lines.filter((a) => a.startsWith('posted ')).reduce((s, a) => s + amount(a), 0)).toBe(t.getTotalPot());
  });
  it('CONTROL — deep stacks: SB and BB are logged as before', () => {
    const t = holdem([[0, 5000], [1, 5000], [2, 5000]]);
    expect(t.startNewHand()).toBe(true);
    expect(t.actionLog.map((a) => a.action.replace(/ \d+$/, ''))).toEqual(['posted ante', 'posted ante', 'posted ante', 'posted SB', 'posted BB']);
  });
});

// ---------------------------------------------------------------------------
// 2 + 3. The qualifier credit list routes
// ---------------------------------------------------------------------------

describe('qualifier list routes — no names to anonymous callers, one master read at a time, a throttled refresh', () => {
  const LIST = slice('const qualifiedPlayers = new Map<string, QualifiedPlayer[]>();', '\n  return false;\n}\n');
  const ROUTES = slice('const QUALIFIER_LIST_TIERS = new Set', 'retryAfterSec: Math.ceil(waitMs / 1000) }) });\n});\n');
  const TOKEN = 'test-internal-token-0123456789abcdef';
  function world() {
    const reads: string[] = [];
    const held: Array<() => void> = [];
    const ctl = { hold: false };
    const routes = new Map<string, (req: any, res: any) => Promise<void> | void>();
    const credits = [
      { player_id: 'm-aaaa', tier: 'weekly', first_name: 'Alpha', last_name: 'Tester', venue_name: 'Bar One', earned_at: '2026-12-01', phone_number: '000' },
      { player_id: 'm-aaaa', tier: 'weekly', first_name: 'Alpha', last_name: 'Tester', venue_name: 'Bar One', earned_at: '2026-12-02' },
      { player_id: 'm-bbbb', tier: 'monthly', first_name: 'Bravo', last_name: 'Sample', venue_name: 'Bar Two', earned_at: '2026-12-03' },
    ];
    const scope: Record<string, unknown> = {
      process: { env: { MASTER_API_URL: 'https://master.test', INTERNAL_NOTIFY_TOKEN: TOKEN } },
      console: quiet,
      fetch: async (url: string) => {
        reads.push(url);
        if (ctl.hold) await new Promise<void>((r) => held.push(r));
        return { ok: true, status: 200, json: async () => ({ success: true, credits }) };
      },
      app: {
        get: (p: string, fn: any) => { routes.set(`GET ${p}`, fn); },
        post: (p: string, fn: any) => { routes.set(`POST ${p}`, fn); },
      },
      createHash, timingSafeEqual,
    };
    const { exports: m, stubbed } = load(`${LIST}\n${fnSrc('function internalTokenMatches(')}\n${ROUTES}`, scope,
      '{ getQualifiedPlayers, qualifiedPlayers, qualifierCreditReadStats, state: () => ({ lastQualifierFetch }) }');
    const call = async (method: string, path: string, params: Record<string, string>, headers: Record<string, string> = {}) => {
      const res: any = { code: 200, body: undefined, status(c: number) { res.code = c; return res; }, json(b: unknown) { res.body = b; } };
      await routes.get(`${method} ${path}`)!({ params, headers, query: {}, body: {} }, res);
      return res;
    };
    return { m, stubbed, reads, held, ctl, call };
  }
  let clock = 0;
  const realNow = Date.now;
  beforeEach(() => { clock = Date.parse('2026-12-22T18:00:00Z'); Date.now = () => clock; });
  afterEach(() => { Date.now = realNow; });

  it('anonymous GET /api/qualifiers/weekly: 200 {success, tier, count} - no names, ids, venues or dates (it served all of them)', async () => {
    const w = world();
    const r = await w.call('GET', '/api/qualifiers/:tier', { tier: 'weekly' });
    expect(r.code).toBe(200);
    expect(r.body).toEqual({ success: true, tier: 'weekly', count: 1 });
    expect(JSON.stringify(r.body)).not.toMatch(/Alpha|Tester|m-aaaa|Bar One/);
    // A wrong token is anonymous too.
    const bad = await w.call('GET', '/api/qualifiers/:tier', { tier: 'weekly' }, { 'x-internal-token': 'nope' });
    expect(bad.body).toEqual({ success: true, tier: 'weekly', count: 1 });
    expect([...w.stubbed]).toEqual([]);
  });

  it('with the shared X-Internal-Token: the rows as before (phone still stripped)', async () => {
    const w = world();
    const r = await w.call('GET', '/api/qualifiers/:tier', { tier: 'weekly' }, { 'x-internal-token': TOKEN });
    expect(r.body.count).toBe(1);
    expect(r.body.players).toEqual([{ playerId: 'm-aaaa', firstName: 'Alpha', lastName: 'Tester', tier: 'weekly', creditCount: 2, venueName: 'Bar One', earnedAt: '2026-12-01' }]);
  });

  it('an unknown tier is a 404 and reads nothing (each new name forced a full master read and a permanent cache entry)', async () => {
    const w = world();
    for (const tier of ['online_league', 'abc', 'late-reg2']) {
      const r = await w.call('GET', '/api/qualifiers/:tier', { tier });
      expect(r.code).toBe(404);
      expect(r.body).toEqual({ success: false, error: 'unknown_tier' });
    }
    expect(w.reads).toEqual([]);
    expect(w.m.qualifiedPlayers.size).toBe(0);
  });

  it('20 callers at once with a stale cache share ONE master read', async () => {
    const w = world();
    w.ctl.hold = true;
    const calls = Array.from({ length: 20 }, () => w.m.getQualifiedPlayers('weekly'));
    await flush();
    expect(w.reads).toHaveLength(1);
    w.ctl.hold = false;
    w.held.splice(0).forEach((r) => r());
    const answers = await Promise.all(calls);
    for (const a of answers) expect(a).toHaveLength(1);
    expect(w.m.qualifierCreditReadStats).toEqual({ reads: 1, joined: 19 });
    // Cached now: the next caller reads nothing.
    await w.m.getQualifiedPlayers('weekly');
    expect(w.reads).toHaveLength(1);
  });

  it('POST /api/qualifiers/refresh: anonymous forces a read at most once a minute (concurrent ones share it); the token always forces one', async () => {
    const w = world();
    w.ctl.hold = true;
    const burst = Array.from({ length: 10 }, () => w.call('POST', '/api/qualifiers/refresh', {}));
    await flush();
    w.ctl.hold = false;
    w.held.splice(0).forEach((r) => r());
    const answers = await Promise.all(burst);
    // TEN refreshes = ONE read per tier (weekly, then monthly): every caller joined the read in flight.
    expect(w.reads.filter((u) => u.includes('/qualifier-credits'))).toHaveLength(2);
    expect(w.m.qualifierCreditReadStats.reads).toBe(2);
    expect(answers[0].body).toMatchObject({ success: true, weekly: 1, refreshed: true });
    expect(answers.slice(1).every((a) => a.body.refreshed === false && a.body.retryAfterSec === 60)).toBe(true);
    const readsAfterBurst = w.reads.length;
    clock += 30_000;
    const soon = await w.call('POST', '/api/qualifiers/refresh', {});
    expect(soon.body).toMatchObject({ success: true, refreshed: false, retryAfterSec: 30 });
    expect(w.reads.length).toBe(readsAfterBurst);                                     // served from the cache
    const forced = await w.call('POST', '/api/qualifiers/refresh', {}, { 'x-internal-token': TOKEN });
    expect(forced.body).toMatchObject({ success: true, refreshed: true });
    expect(w.reads.length).toBe(readsAfterBurst + 1);
    clock += 61_000;
    const later = await w.call('POST', '/api/qualifiers/refresh', {});
    expect(later.body).toMatchObject({ success: true, refreshed: true });
    expect(w.reads.length).toBe(readsAfterBurst + 2);
  });

  it('wiring: the late-reg GET is still registered BEFORE :tier; the health block reports the reads', () => {
    expect(SRC.indexOf("app.get('/api/qualifiers/late-reg'")).toBeLessThan(SRC.indexOf("app.get('/api/qualifiers/:tier'"));
    expect(SRC).toContain('creditReads: { ...qualifierCreditReadStats }, entryCodes: { ...entryCodeRedeemStats },');
  });
});

// ---------------------------------------------------------------------------
// 7. Promo entry codes are not burned by a refused credit
// ---------------------------------------------------------------------------

describe('open-entry-code-credit-insert-500-burns-code (poker-server half)', () => {
  const HANDLER = handlerSrc('redeemEntryCode', '\n  });\n');
  type Row = { code: string; qualifier_type: string | null; expires_at: Date | null; redeemed_by: number | null; redeemed_at: Date | null; master_credit_id: string | null };
  function world(answers: Array<{ issued: boolean; alreadyIssued?: boolean; creditId?: string; error?: string }>) {
    const rows = new Map<string, Row>([['CODE2345', { code: 'CODE2345', qualifier_type: 'weekly', expires_at: null, redeemed_by: null, redeemed_at: null, master_credit_id: null }]]);
    const issues: Array<{ masterId: string; tier: string; note: string }> = [];
    const audits: Array<{ action: string; d: any }> = [];
    const pool = {
      async query(sql: string, p: any[] = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/^UPDATE online_entry_codes SET redeemed_by = \$1, redeemed_at = NOW\(\)/.test(s)) {
          expect(s).toContain('AND master_credit_id IS NULL');
          const r = rows.get(p[1]);
          if (!r || (r.redeemed_by !== null && r.redeemed_by !== p[0]) || r.master_credit_id !== null) return { rows: [], rowCount: 0 };
          r.redeemed_by = p[0]; r.redeemed_at = new Date();
          return { rows: [{ qualifier_type: r.qualifier_type }], rowCount: 1 };
        }
        if (/^SELECT redeemed_by, expires_at, master_credit_id FROM online_entry_codes WHERE code = \$1$/.test(s)) {
          const r = rows.get(p[0]);
          return { rows: r ? [{ redeemed_by: r.redeemed_by, expires_at: r.expires_at, master_credit_id: r.master_credit_id }] : [], rowCount: r ? 1 : 0 };
        }
        if (/^UPDATE online_entry_codes SET redeemed_by = NULL, redeemed_at = NULL WHERE code = \$1 AND redeemed_by = \$2 AND master_credit_id IS NULL$/.test(s)) {
          const r = rows.get(p[0]);
          if (!r || r.redeemed_by !== p[1] || r.master_credit_id !== null) return { rows: [], rowCount: 0 };
          r.redeemed_by = null; r.redeemed_at = null;
          return { rows: [], rowCount: 1 };
        }
        if (/^UPDATE online_entry_codes SET master_credit_id = \$1 WHERE code = \$2$/.test(s)) {
          const r = rows.get(p[1]);
          if (r) r.master_credit_id = p[0];
          return { rows: [], rowCount: r ? 1 : 0 };
        }
        throw new Error(`unexpected SQL: ${s}`);
      },
    };
    const authSessions = new Map<string, any>([
      ['SA', { userId: 11, username: 'alpha.x', masterUserId: 'm-alpha' }],
      ['SB', { userId: 12, username: 'bravo.x', masterUserId: 'm-bravo' }],
    ]);
    const scope: Record<string, unknown> = {
      assertPlayable: async () => null, authSessions, getPool: () => pool, console: quiet,
      issueQualifierCreditOnMaster: async (masterId: string, tier: string, note: string) => {
        issues.push({ masterId, tier, note });
        return answers.length > 1 ? answers.shift()! : answers[0];
      },
      auditLog: (_a: string, action: string, d: any) => audits.push({ action, d }),
      lastQualifierFetch: 1,
    };
    const code = `${fnSrc('function entryCodeIssueRefused(')}\n${slice('const entryCodeRedeemStats = {', '};\n')}\nfunction wire(socket) {\n${HANDLER}\n}`;
    const { exports: m, stubbed } = load(code, scope, '{ wire, entryCodeRedeemStats }');
    const sockets: Record<string, any> = {};
    const out: Array<[string, any]> = [];
    for (const sid of ['SA', 'SB']) {
      const handlers: Record<string, any> = {};
      sockets[sid] = { id: sid, handlers, on: (e: string, fn: any) => { handlers[e] = fn; }, emit: (e: string, d: any) => out.push([sid, d]) };
      m.wire(sockets[sid]);
    }
    const redeem = async (sid: string) => { await sockets[sid].handlers.redeemEntryCode({ code: 'code2345' }); return out[out.length - 1][1]; };
    return { rows, issues, audits, m, stubbed, redeem };
  }

  it("the master's own 500 (the credit INSERT failed): the code is RELEASED, the player is told it was not used, a durable row is written", async () => {
    const w = world([{ issued: false, error: 'http_500' }]);
    const r = await w.redeem('SA');
    expect(r).toEqual({ success: false, error: 'We could not add your qualifier credit right now. Your code was not used. Please try again later.' });
    expect(w.rows.get('CODE2345')).toMatchObject({ redeemed_by: null, redeemed_at: null, master_credit_id: null });
    expect(w.audits).toEqual([{ action: 'REDEEM_ENTRY_CODE_FAILED', d: { code: 'CODE2345', tier: 'weekly', error: 'http_500', released: true } }]);
    expect(w.m.entryCodeRedeemStats).toEqual({ failed: 1, released: 1 });
    expect(SRC).toContain("'LEAGUE_REENTRY', 'REDEEM_ENTRY_CODE_FAILED', 'WALLET_CREDIT_RECOVERED', 'WALLET_CREDIT_PENDING_RETRY',");
    expect([...w.stubbed]).toEqual([]);
  });

  it('released after a 4xx too; another player can then redeem it', async () => {
    const w = world([{ issued: false, error: 'http_403' }, { issued: true, creditId: 'cr-1' }]);
    await w.redeem('SA');
    expect(w.rows.get('CODE2345')!.redeemed_by).toBeNull();
    expect(await w.redeem('SB')).toEqual({ success: true, tier: 'weekly', code: 'CODE2345' });
    expect(w.rows.get('CODE2345')).toMatchObject({ redeemed_by: 12, master_credit_id: 'cr-1' });
  });

  it('an UNKNOWN outcome (timeout, network error, 502/503/504) keeps the code held by THIS player only (his retry is idempotent)', async () => {
    for (const error of ['timeout', 'fetch failed', 'http_502', 'http_503', 'http_504']) {
      const w = world([{ issued: false, error }, { issued: false, alreadyIssued: true }]);
      expect(await w.redeem('SA')).toEqual({ success: false, error: 'Server error — please try again' });
      expect(w.rows.get('CODE2345')!.redeemed_by).toBe(11);
      expect(w.audits[0]).toEqual({ action: 'REDEEM_ENTRY_CODE_FAILED', d: { code: 'CODE2345', tier: 'weekly', error, released: false } });
      expect(await w.redeem('SB')).toEqual({ success: false, error: 'Code already used' });
      // His retry: the master's dedup answers already_issued -> success, and the code is DONE.
      expect(await w.redeem('SA')).toEqual({ success: true, tier: 'weekly', code: 'CODE2345' });
      expect(w.rows.get('CODE2345')!.master_credit_id).toBe('already_issued');
    }
  });

  it('a code whose credit was issued is never claimed again - not even by its redeemer (a consume rewrites the notes the master dedups on: a second credit)', async () => {
    const w = world([{ issued: true, creditId: 'cr-9' }]);
    expect(await w.redeem('SA')).toEqual({ success: true, tier: 'weekly', code: 'CODE2345' });
    expect(await w.redeem('SA')).toEqual({ success: false, error: 'You already redeemed this code. Its credit is on your account.' });
    expect(await w.redeem('SB')).toEqual({ success: false, error: 'Code already used' });
    expect(w.issues).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Cash-out / refund credits: one key, retried by the ledger, never twice
// ---------------------------------------------------------------------------

describe('ps-game-cashout-single-attempt-loss — a failed cash-out credit is retried under ONE key, never paid twice', () => {
  const HELPERS = [
    slice('const walletCreditRetryStats = {', '};\n'),
    fnSrc('function walletCreditKey('),
    fnSrc('function settleFailedWalletCredit('),
  ].join('\n');
  function world(wallets: Record<number, number>) {
    const db = createFakeLedgerDb(wallets);
    const ledger = createPrizeLedger({ connect: () => db.connect() as any, sleep: async () => {}, log: () => {} });
    const audits: Array<{ action: string; d: any }> = [];
    const pushes: number[] = [];
    let n = 0;
    const scope: Record<string, unknown> = {
      prizeLedger: ledger, Sentry: null, console: quiet, uuidv4: () => `uuid-${++n}`,
      auditLog: (_a: string, action: string, d: any) => audits.push({ action, d }),
      refreshWalletAfterCashOut: (uid: number) => pushes.push(uid),
    };
    const { exports: m, stubbed } = load(HELPERS, scope, '{ walletCreditKey, settleFailedWalletCredit, walletCreditRetryStats }');
    return { db, ledger, audits, pushes, m, stubbed };
  }

  it('a key per event: wallet:<kind>:<uuid>, with the kind and details', () => {
    const w = world({});
    expect(w.m.walletCreditKey('CASH_OUT', { tableId: 't1', reason: 'leave' })).toEqual({ key: 'wallet:cash_out:uuid-1', kind: 'CASH_OUT', details: { tableId: 't1', reason: 'leave' } });
    expect(w.m.walletCreditKey('CASH_OUT', {}).key).toBe('wallet:cash_out:uuid-2');
  });

  it('first attempt failed (nothing written): the ledger pays it once - WALLET_CREDIT_RECOVERED, the bank refreshed', async () => {
    const w = world({ 7: 100 });
    const credit = w.m.walletCreditKey('CASH_OUT', { tableId: 't1', reason: 'leave' });
    await w.m.settleFailedWalletCredit('p7.x', 7, 4_000, credit);
    expect(w.db.wallets.get(7)).toBe(4_100);
    expect(w.db.payouts.get(credit.key)).toMatchObject({ userId: 7, amount: 4_000, kind: 'CASH_OUT' });
    expect(w.audits).toEqual([{ action: 'WALLET_CREDIT_RECOVERED', d: { tableId: 't1', reason: 'leave', kind: 'CASH_OUT', key: credit.key, userId: 7, amount: 4_000, attempts: 1 } }]);
    expect(w.pushes).toEqual([7]);
    // The same key again (a duplicate hand-off): nothing more.
    await w.m.settleFailedWalletCredit('p7.x', 7, 4_000, credit);
    expect(w.db.wallets.get(7)).toBe(4_100);
    expect(w.m.walletCreditRetryStats).toMatchObject({ handedToLedger: 2, recovered: 1, alreadyCredited: 1 });
    expect([...w.stubbed]).toEqual([]);
  });

  it('the first attempt HAD committed (its answer was lost): the ledger finds the key and credits NOTHING', async () => {
    const w = world({ 7: 4_100 });
    const credit = w.m.walletCreditKey('CASH_OUT', { tableId: 't1', reason: 'leave' });
    w.db.payouts.set(credit.key, { userId: 7, amount: 4_000, kind: 'CASH_OUT', credited: true });   // what the first statement wrote
    await w.m.settleFailedWalletCredit('p7.x', 7, 4_000, credit);
    expect(w.db.wallets.get(7)).toBe(4_100);
    expect(w.audits[0]).toMatchObject({ action: 'WALLET_CREDIT_RECOVERED', d: { alreadyCredited: true, key: credit.key } });
  });

  it('the DB stays down: PENDING_RETRY (durable), kept by the ledger; its retry pays once and only once', async () => {
    const w = world({ 7: 0 });
    const credit = w.m.walletCreditKey('BUY_IN_REFUND', { tableId: 't2', reason: 'sitDown_failed' });
    w.db.failNext(/BEGIN/, 4);
    await w.m.settleFailedWalletCredit('p7.x', 7, 2_000, credit);
    expect(w.db.wallets.get(7)).toBe(0);
    expect(w.audits[0]).toMatchObject({ action: 'WALLET_CREDIT_PENDING_RETRY', d: { kind: 'BUY_IN_REFUND', key: credit.key, amount: 2_000, persisted: false } });
    expect(w.ledger.pendingLabels()).toEqual([credit.key]);
    expect(await w.ledger.retryPending()).toBe(1);
    expect(await w.ledger.retryPending()).toBe(0);
    expect(w.db.wallets.get(7)).toBe(2_000);
  });

  it('creditSeatStackToWallet: the first attempt carries the key; a false answer hands THAT key to the ledger and the CASH_OUT_FAILED row names it', async () => {
    const calls: any[][] = [];
    const handed: any[][] = [];
    const audits: Array<{ action: string; d: any }> = [];
    const scope: Record<string, unknown> = {
      shutdownFlushActive: () => false, isTournamentTable: () => false, isPrizeFormatTable: () => false,
      addChipsToUser: async (...a: any[]) => { calls.push(a); return false; },
      walletCreditKey: (kind: string, details: any) => ({ key: 'wallet:cash_out:K1', kind, details }),
      settleFailedWalletCredit: (...a: any[]) => { handed.push(a); return Promise.resolve(); },
      auditLog: (_a: string, action: string, d: any) => audits.push({ action, d }),
      refreshWalletAfterCashOut() {}, Sentry: null, console: quiet,
    };
    const { exports: m } = load(fnSrc('function creditSeatStackToWallet('), scope, '{ creditSeatStackToWallet }');
    await m.creditSeatStackToWallet(7, 'p7.x', 't1', { chipCount: 3_500 }, 'leave');
    await flush();
    expect(calls).toEqual([[7, 3_500, undefined, { key: 'wallet:cash_out:K1', kind: 'CASH_OUT', details: { tableId: 't1', reason: 'leave' } }]]);
    expect(handed).toEqual([['p7.x', 7, 3_500, { key: 'wallet:cash_out:K1', kind: 'CASH_OUT', details: { tableId: 't1', reason: 'leave' } }]]);
    expect(audits).toEqual([{ action: 'CASH_OUT_FAILED', d: { userId: 7, tableId: 't1', amount: 3_500, reason: 'leave_returned_false', retryKey: 'wallet:cash_out:K1' } }]);
  });

  it('wiring: every cash-out and every buy-in refund passes a key and hands a failure to the ledger', () => {
    const keyed = SRC.split('\n').filter((l) => /addChipsToUser\([^)]*, undefined, (credit|refundCredit)\)/.test(l));
    // creditSeatStackToWallet, endCashReservation, the guest stand-up, the quick-game end, the admin
    // force-close and 12 buy-in / re-entry / rebuy / escrow refunds; platform sweep 2: + buyInSocketGone's
    // refund (ps-index-1-2) and the suspended-at-start entry-fee refund (ps-index-3-1).
    expect(keyed.length).toBe(19);
    expect(SRC.match(/settleFailedWalletCredit\(/g)!.length).toBe(20);   // 19 sites + the definition
  });
});

// ---------------------------------------------------------------------------
// The REAL credit SQL on PGlite
// ---------------------------------------------------------------------------

let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;
if (PGlite && !VM_MODULES) {
  // eslint-disable-next-line no-console
  console.info('[platformSweepPs.test] PGLITE_PATH is set but node runs without --experimental-vm-modules: the PGlite suite is SKIPPED');
}

describeDb('the idempotent wallet credit on Postgres (PGlite)', () => {
  jest.setTimeout(120_000);
  let db: any;
  let pool: any;
  beforeEach(async () => {
    db = new PGlite();
    const query = async (text: string, params?: unknown[]) => {
      const r = await db.query(text, params ?? []);
      return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
    };
    pool = { query, connect: async () => ({ query, release() {} }) };
    await pool.query('CREATE TABLE users (id SERIAL PRIMARY KEY, chips INTEGER DEFAULT 0)');
    await pool.query(PRIZE_LEDGER_DDL);
    await pool.query('INSERT INTO users (chips) VALUES (100), (0)');
  });
  afterEach(async () => { await db.close(); });
  const chips = async (uid: number) => Number((await pool.query('SELECT chips FROM users WHERE id = $1', [uid])).rows[0].chips);

  it('the statement parses (every parameter typed) and credits once per key; the same key again credits nothing', async () => {
    const credit = { key: 'wallet:cash_out:pg-1', kind: 'CASH_OUT', details: { tableId: 't1', reason: 'leave' } };
    expect(await addChipsToUser(1, 4_000, pool, credit)).toBe(true);
    expect(await chips(1)).toBe(4_100);
    expect(await addChipsToUser(1, 4_000, pool, credit)).toBe(true);
    expect(await chips(1)).toBe(4_100);
    const row = (await pool.query('SELECT user_id, amount, kind, details, credited FROM prize_payouts WHERE payout_key = $1', [credit.key])).rows[0];
    expect(row).toMatchObject({ user_id: 1, kind: 'CASH_OUT', credited: true });
    expect(Number(row.amount)).toBe(4_000);
    expect(row.details).toEqual({ tableId: 't1', reason: 'leave' });
    // Another key is another credit; no key = the plain additive credit as before.
    expect(await addChipsToUser(1, 10, pool, { key: 'wallet:cash_out:pg-2', kind: 'CASH_OUT' })).toBe(true);
    expect(await addChipsToUser(1, 5, pool)).toBe(true);
    expect(await chips(1)).toBe(4_115);
    expect(IDEMPOTENT_CHIP_CREDIT_SQL).toContain('ON CONFLICT (payout_key) DO NOTHING');
  });

  it('the prize ledger retrying a key the first attempt committed pays nothing; a key it never wrote is paid once', async () => {
    const ledger = createPrizeLedger({ connect: pool.connect, sleep: async () => {}, log: () => {} });
    await addChipsToUser(2, 700, pool, { key: 'wallet:buy_in_refund:pg-3', kind: 'BUY_IN_REFUND' });
    const again = await ledger.settle({ label: 'wallet:buy_in_refund:pg-3', credits: [{ key: 'wallet:buy_in_refund:pg-3', userId: 2, amount: 700, kind: 'BUY_IN_REFUND' }] });
    expect(again.status).toBe('committed');
    expect(again.alreadyPaid).toHaveLength(1);
    expect(await chips(2)).toBe(700);
    const fresh = await ledger.settle({ label: 'wallet:buy_in_refund:pg-4', credits: [{ key: 'wallet:buy_in_refund:pg-4', userId: 2, amount: 300, kind: 'BUY_IN_REFUND' }] });
    expect(fresh.paid).toHaveLength(1);
    expect(await chips(2)).toBe(1_000);
    // And the keyed statement after the ledger paid that key: nothing.
    expect(await addChipsToUser(2, 300, pool, { key: 'wallet:buy_in_refund:pg-4', kind: 'BUY_IN_REFUND' })).toBe(true);
    expect(await chips(2)).toBe(1_000);
  });
});
