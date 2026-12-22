/**
 * 2026-12-22 (owner, platform sweep question 8: ".online 'fair deck' page: it
 * shows each cash hand's deck seconds after the hand, which reveals everyone's
 * folded cards. Hide it, like you did for the table?" — "yes").
 *
 * GET /api/fairness/:tableId and /:tableId/:handNumber are unauthenticated and
 * GET /api/tables lists every cash table id. On 843fc7a both routes served a
 * cash hand's SEED the moment the hand ended; the seed replays the whole deck
 * (CardDeck.ts, public repo), so anyone saw every folded / mucked hole card.
 * Now:
 *  - a hand played outside any event (cash, private, club cash, Heads-Up /
 *    All-in-or-Fold / career / club-challenge quick tables) is served as its
 *    commitment only: `{handNumber, hash, revealedAt, seed: null, seedPrivate:
 *    true}` (the single route adds tableId; no computedHash / verified);
 *  - an EVENT hand (qualifier, Sit & Go / scheduled / club tournament, Spin &
 *    Go) keeps the after-the-event reveal exactly as before (held while it
 *    runs, served and verifiable once it ends) — including the hand that ENDS
 *    the event, which is recorded after the event's status changed (it is now
 *    stamped by fairnessEventKeyOf, so the stricter rule cannot hide it);
 *  - an entry restored from Redis without a stamp (a previous process's cash
 *    hand) is private too;
 *  - the pre-hand 'deckCommitment' frame and the server-side record (memory +
 *    private Redis, seed kept) are unchanged; 'deckSeedRevealed' still reaches
 *    no room.
 *
 * The REAL index.ts source (sliced): both routes, recordRevealedCommitment, the
 * hold / private helpers, the deck listeners and tournamentIdOfTable — on the
 * REAL PokerTable and TournamentManager.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { PokerTable, GamePhase } from '../src/game/PokerTable';
import { TournamentManager } from '../src/game/TournamentManager';
import { SRC, slice, fnSrc, load } from './helpers/indexSource';

const CODE = [
  slice('const brokenTournamentTables = new Map', 'brokenTournamentTables.has(tableId);\n}\n'),
  fnSrc('function qualifierOfTournament('),
  slice('// Rolling buffer of revealed deck commitments per table', '// ===== end fairness seed hold =====\n'),
  slice("app.get('/api/fairness/:tableId', (req, res) => {", '\n});\n'),
  slice("app.get('/api/fairness/:tableId/:handNumber', (req, res) => {", '\n});\n'),
  `function wireFairness(table, tableId) {\n${slice("  table.on('deckSeedRevealed',", "committedAt: Date.now(), tableId });\n  });\n")}\n}`,
].join('\n');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const PRIVATE = { handNumber: expect.any(Number), hash: expect.stringMatching(/^[0-9a-f]{64}$/), revealedAt: expect.any(Number), seed: null, seedPrivate: true };

function world() {
  const tm = new TournamentManager();
  const tournamentTables = new Map<string, string>();
  const qualifierTournaments = new Map<string, any>();
  const quickGames = new Map<string, any>();
  const spinGoMultipliers = new Map<string, number>();
  const routes = new Map<string, (req: any, res: any) => void>();
  const room: Array<[string, string, any]> = [];
  const appended: Array<[string, any, number | undefined]> = [];
  const scope: Record<string, unknown> = {
    tournamentManager: tm, tournamentTables, qualifierTournaments, quickGames, spinGoMultipliers, SEAT_RESERVE_MS: 6 * 3600_000,
    app: { get: (p: string, fn: (req: any, res: any) => void) => { routes.set(p, fn); } },
    io: { to: (r: string) => ({ emit: (ev: string, d: any) => room.push([r, ev, d]) }) },
    appendFairnessCommitment: async (tid: string, e: any, keep?: number) => { appended.push([tid, e, keep]); },
    console: { log() {}, warn() {}, error() {} },
  };
  const { exports: m, stubbed } = load(CODE, scope, `{
    revealedCommitmentsByTable, wireFairness, restoreFairnessBuffer, fairnessSeedHoldStats,
    fairnessEventKeyOf, fairnessSeedIsPrivate, fairnessSeedHoldOf, seedHeldFieldsFor,
  }`);
  const start = (name: string, n = 2) => {
    const tid = tm.createTournament({ name, buyIn: 0, prizePool: 0, maxPlayers: 9, startInterval: 0, blindLevels: [{ sb: 25, bb: 50, ante: 0, duration: 720 }], startingChips: 50_000 } as any);
    for (let i = 0; i < n; i++) tm.registerPlayer(tid, `${tid}-p${i}`, `P${i}`, `s${i}`, 100 + i);
    expect(tm.startTournament(tid)).toBeTruthy();
    const t = tm.getTournament(tid)!;
    if (t.blindTimer) clearTimeout(t.blindTimer);
    return tid;
  };
  const finish = (tid: string) => {
    const t = tm.getTournament(tid)!;
    for (const p of [...t.players].slice(1)) tm.eliminatePlayer(tid, p.playerId);
    expect(t.status).toBe('finished');
  };
  const table = (id: string, opts: { tournamentId?: string; quick?: string } = {}) => {
    const t = new PokerTable({ tableId: id, tableName: id, smallBlind: 25, bigBlind: 50, minBuyIn: 1000, maxBuyIn: 1_000_000, maxPlayers: 9 } as any);
    t.sitDown(0, 'Ann', 500_000, `${id}-a`, false);
    t.sitDown(1, 'Bob', 500_000, `${id}-b`, false);
    if (opts.tournamentId) tournamentTables.set(id, opts.tournamentId);
    if (opts.quick === 'spinGo') {
      spinGoMultipliers.set(id, 3);
      quickGames.set(id, { format: 'spinGo', ended: false, settlement: 'open', started: true, multiplier: 3 });
    } else if (opts.quick) {
      quickGames.set(id, { format: opts.quick, ended: false, settlement: 'open', started: true });
    }
    m.wireFairness(t, id);
    return t;
  };
  const play = (t: PokerTable, hands: number) => {
    for (let h = 0; h < hands; h++) {
      expect(t.startNewHand()).toBe(true);
      while (t.isHandInProgress()) t.playerFold(t.activeSeatIndex);
      expect(t.currentPhase).toBe(GamePhase.HandComplete);
    }
  };
  const get = (p: string, params: Record<string, string>) => {
    const out: { status: number; body: any } = { status: 200, body: null };
    const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = JSON.parse(JSON.stringify(b)); return res; } };
    routes.get(p)!({ params }, res);
    return out;
  };
  const list = (id: string) => get('/api/fairness/:tableId', { tableId: id });
  const one = (id: string, hand: number) => get('/api/fairness/:tableId/:handNumber', { tableId: id, handNumber: String(hand) });
  const seedsOf = (id: string): string[] => (m.revealedCommitmentsByTable.get(id) || []).map((r: any) => r.seed);
  return { tm, m, stubbed, room, appended, quickGames, spinGoMultipliers, qualifierTournaments, tournamentTables, start, finish, table, play, list, one, seedsOf };
}

describe('CS1 — a cash hand is served as its commitment only, on both routes (843fc7a: its seed, seconds after the hand)', () => {
  it('list: every entry {handNumber, hash, revealedAt, seed:null, seedPrivate:true}; single: + tableId, no computedHash / verified; no seed string anywhere in either answer', () => {
    const w = world();
    const C1 = w.table('C1');
    w.play(C1, 3);
    const lst = w.list('C1');
    expect(lst.status).toBe(200);
    expect(lst.body.tableId).toBe('C1');
    expect(lst.body.commitments).toHaveLength(3);
    for (const c of lst.body.commitments) expect(c).toEqual(PRIVATE);
    expect(lst.body.commitments.map((c: any) => c.handNumber)).toEqual([3, 2, 1]);   // newest-first, as before
    const single = w.one('C1', 2);
    expect(single.status).toBe(200);
    expect(single.body).toEqual({ tableId: 'C1', handNumber: 2, hash: lst.body.commitments[1].hash, revealedAt: expect.any(Number), seed: null, seedPrivate: true });
    expect('computedHash' in single.body).toBe(false);
    expect('verified' in single.body).toBe(false);
    // The private buffer still holds each real seed (server-side) and it matches the served hash...
    const seeds = w.seedsOf('C1');
    expect(seeds).toHaveLength(3);
    seeds.forEach((s, i) => expect(sha(s)).toBe(lst.body.commitments[i].hash));
    // ...but no seed leaves through either route.
    for (const s of seeds) expect(JSON.stringify([lst.body, single.body])).not.toContain(s);
    // Unknown hand: 404 exactly as before.
    expect(w.one('C1', 99)).toEqual({ status: 404, body: { error: 'no revealed commitment for that hand' } });
    // Counted (health r2Play.qualifiers.fairnessHold.privateEntriesServed); nothing counted as held.
    expect(w.m.fairnessSeedHoldStats).toEqual({ heldEntriesServed: 0, privateEntriesServed: 4 });   // list 3 + single 1
  });

  it('every table outside an event is private: a private / club cash table (no quick entry), Heads-Up, All-in-or-Fold, career and club-challenge quick tables', () => {
    const w = world();
    const kinds: Array<[string, string | undefined]> = [['PRV', undefined], ['HU', 'headsUp'], ['AOF', 'allInOrFold'], ['CAR', 'career'], ['CHL', 'challenge']];
    for (const [id, quick] of kinds) {
      const t = w.table(id, quick ? { quick } : {});
      w.play(t, 2);
      for (const c of w.list(id).body.commitments) expect(c).toEqual(PRIVATE);
      expect(w.one(id, 1).body).toEqual({ tableId: id, ...PRIVATE, handNumber: 1 });
      expect(w.m.fairnessEventKeyOf(id)).toBeNull();
    }
  });

  it('the hand is still recorded server-side exactly as before: unstamped, seed kept, Redis keep 50 (only the serving changed)', () => {
    const w = world();
    const C1 = w.table('C1');
    w.play(C1, 2);
    const mine = w.appended.filter(([t]) => t === 'C1');
    expect(mine.map(([, e]) => Object.keys(e))).toEqual([['seed', 'hash', 'handNumber', 'revealedAt'], ['seed', 'hash', 'handNumber', 'revealedAt']]);
    expect(mine.map(([, , keep]) => keep)).toEqual([50, 50]);
    expect(mine.every(([, e]) => typeof e.seed === 'string' && sha(e.seed) === e.hash)).toBe(true);
  });
});

describe('CS2 — the table frames are unchanged: deckCommitment has no new key at a cash table; no room ever gets deckSeedRevealed', () => {
  it('cash: {hash, handNumber, committedAt, tableId} only; a running Sit & Go still says seedHeld + seedHeldFor', () => {
    const w = world();
    const C1 = w.table('C1');
    const sng = w.start('Sit & Go');
    const SG = w.table('SG', { tournamentId: sng });
    w.play(C1, 1);
    w.play(SG, 1);
    const frame = (id: string) => w.room.filter(([r, ev]) => r === `table:${id}` && ev === 'deckCommitment').map(([, , d]) => d)[0];
    expect(Object.keys(frame('C1')).sort()).toEqual(['committedAt', 'handNumber', 'hash', 'tableId']);
    expect(frame('SG')).toMatchObject({ seedHeld: true, seedHeldFor: 'tournament' });
    expect(w.m.seedHeldFieldsFor('C1')).toEqual({});
    expect(w.room.filter(([, ev]) => ev === 'deckSeedRevealed')).toEqual([]);
  });
});

describe('CS3 — event hands keep the after-the-event reveal exactly as before', () => {
  it('a QUALIFIER: held while it runs (no seedPrivate / seedHeldFor key), every seed served and verified once it ends (the stamp stripped)', () => {
    const w = world();
    const q = w.start('Qualifier Tournament', 3);
    w.qualifierTournaments.set('Q-weekly', { tournamentId: q, status: 'running', qualifierType: 'weekly', players: [] });
    const QA = w.table('QA', { tournamentId: q });
    w.play(QA, 3);
    for (const c of w.list('QA').body.commitments) expect(c).toEqual({ handNumber: expect.any(Number), hash: expect.any(String), revealedAt: expect.any(Number), seed: null, seedHeld: true });
    expect(w.one('QA', 1).body).toEqual({ tableId: 'QA', handNumber: 1, hash: expect.any(String), revealedAt: expect.any(Number), seed: null, seedHeld: true });
    w.finish(q);
    for (const c of w.list('QA').body.commitments) {
      expect(Object.keys(c)).toEqual(['seed', 'hash', 'handNumber', 'revealedAt']);
      expect(sha(c.seed)).toBe(c.hash);
      expect(w.one('QA', c.handNumber).body).toEqual({ tableId: 'QA', handNumber: c.handNumber, seed: c.seed, hash: c.hash, computedHash: c.hash, verified: true, revealedAt: c.revealedAt });
    }
    expect(w.m.fairnessSeedHoldStats.privateEntriesServed).toBe(0);
  });

  it('a Sit & Go and a Spin & Go: held while they run (seedHeldFor tournament), every seed verifies once they end', () => {
    const w = world();
    const sng = w.start('Sit & Go');
    const SG = w.table('SG', { tournamentId: sng });
    const SP = w.table('SP', { quick: 'spinGo' });
    w.play(SG, 2);
    w.play(SP, 2);
    for (const id of ['SG', 'SP']) for (const c of w.list(id).body.commitments) expect(c).toMatchObject({ seed: null, seedHeld: true, seedHeldFor: 'tournament' });
    w.finish(sng);
    w.quickGames.get('SP').ended = true;
    for (const id of ['SG', 'SP']) {
      for (const c of w.list(id).body.commitments) {
        expect(sha(c.seed)).toBe(c.hash);
        expect(w.one(id, c.handNumber).body).toMatchObject({ verified: true, seed: c.seed });
      }
    }
  });
});

describe('CS4 — the hand that ENDS an event is recorded after its status changed: it is stamped, so it still verifies after the event (a "no stamp = private" rule alone would hide it forever)', () => {
  it('a tournament finished inside the last hand\'s handResult (the bust check runs before deckSeedRevealed when no await intervenes): that hand is stamped with the tournament and served with its seed', () => {
    const w = world();
    const sng = w.start('Sit & Go');
    const SG = w.table('SG', { tournamentId: sng });
    w.play(SG, 2);
    SG.once('handResult', () => w.finish(sng));
    w.play(SG, 1);   // hand 3: the tournament is already 'finished' when its seed is recorded
    expect(w.m.fairnessSeedHoldOf('SG')).toBeNull();
    expect(w.appended.filter(([t]) => t === 'SG').map(([, e]) => e.holdForTournamentId)).toEqual([sng, sng, sng]);
    const last = w.one('SG', 3).body;
    expect(last).toMatchObject({ handNumber: 3, verified: true });
    expect(sha(last.seed)).toBe(last.hash);
    expect(w.list('SG').body.commitments.every((c: any) => typeof c.seed === 'string' && !('seedPrivate' in c))).toBe(true);
  });

  it('a Spin & Go whose game is decided inside the last hand\'s handResult (quickGameEndCheck sets ended): that hand is stamped spingo:<table> and served with its seed', () => {
    const w = world();
    const SP = w.table('SP', { quick: 'spinGo' });
    w.play(SP, 1);
    SP.once('handResult', () => { w.quickGames.get('SP').ended = true; });
    w.play(SP, 1);
    expect(w.appended.filter(([t]) => t === 'SP').map(([, e]) => e.holdForTournamentId)).toEqual(['spingo:SP', 'spingo:SP']);
    expect(w.one('SP', 2).body).toMatchObject({ handNumber: 2, verified: true });
    // Its table removed afterwards (finishQuickGame): still served (released, as before).
    w.quickGames.delete('SP');
    w.spinGoMultipliers.delete('SP');
    expect(w.one('SP', 1).body).toMatchObject({ verified: true });
  });
});

describe('CS5 — entries restored from Redis at boot (a previous process\'s tables)', () => {
  it('no stamp (a cash hand, or one recorded before this change): private; stamped with an event this process never knew: released and verifies, as before', () => {
    const w = world();
    const s1 = 'a'.repeat(64);
    const s2 = 'b'.repeat(64);
    expect(w.m.restoreFairnessBuffer('OLDCASH', [{ seed: s1, hash: sha(s1), handNumber: 41, revealedAt: 5 }])).toBe(1);
    expect(w.m.restoreFairnessBuffer('OLDQ', [{ seed: s2, hash: sha(s2), handNumber: 7, revealedAt: 6, holdForTournamentId: 'a-previous-process-tournament' }])).toBe(1);
    expect(w.list('OLDCASH').body.commitments).toEqual([{ handNumber: 41, hash: sha(s1), revealedAt: 5, seed: null, seedPrivate: true }]);
    expect(w.one('OLDCASH', 41).body).toEqual({ tableId: 'OLDCASH', handNumber: 41, hash: sha(s1), revealedAt: 5, seed: null, seedPrivate: true });
    expect(JSON.stringify([w.list('OLDCASH').body, w.one('OLDCASH', 41).body])).not.toContain(s1);
    expect(w.list('OLDQ').body.commitments).toEqual([{ seed: s2, hash: sha(s2), handNumber: 7, revealedAt: 6 }]);
    expect(w.one('OLDQ', 7).body).toMatchObject({ seed: s2, verified: true });
  });

  it('fairnessSeedIsPrivate: only a non-empty string stamp releases a seed', () => {
    const w = world();
    expect(w.m.fairnessSeedIsPrivate({})).toBe(true);
    expect(w.m.fairnessSeedIsPrivate({ holdForTournamentId: '' })).toBe(true);
    expect(w.m.fairnessSeedIsPrivate({ holdForTournamentId: 42 as any })).toBe(true);
    expect(w.m.fairnessSeedIsPrivate(null as any)).toBe(true);
    expect(w.m.fairnessSeedIsPrivate({ holdForTournamentId: 'T1' })).toBe(false);
  });
});

describe('CS6 — wiring', () => {
  it('nothing the rule relies on is stubbed in the harness', () => {
    const w = world();
    for (const name of ['tournamentIdOfTable', 'quickGames', 'spinGoMultipliers', 'fairnessEventKeyOf', 'fairnessSeedIsPrivate', 'privateFairnessEntry']) {
      expect([...w.stubbed].some((n) => n === name || n.startsWith(`${name}.`))).toBe(false);
    }
  });

  it('both routes go through the private rule; the record stamps every event hand; the listener note records the 12-22 decision; health + manifest', () => {
    expect(slice("app.get('/api/fairness/:tableId', (req, res) => {", '\n});\n')).toContain('commitments: buf.map(publicFairnessEntry)');
    expect(fnSrc('function publicFairnessEntry(')).toContain('if (fairnessSeedIsPrivate(rc)) return privateFairnessEntry(rc);');
    const singleRoute = slice("app.get('/api/fairness/:tableId/:handNumber', (req, res) => {", '\n});\n');
    expect(singleRoute.indexOf('if (fairnessSeedIsPrivate(rc))')).toBeGreaterThan(-1);
    expect(singleRoute.indexOf('if (fairnessSeedIsPrivate(rc))')).toBeLessThan(singleRoute.indexOf("createHash('sha256').update(rc.seed)"));
    expect(fnSrc('function recordRevealedCommitment(')).toContain('const holdFor = fairnessSeedHoldOf(tableId) || fairnessEventKeyOf(tableId);');
    const note = slice('  // Capture revealed deck seeds into the fairness buffer', "  table.on('deckSeedRevealed',");
    expect(note).toContain('DECIDED 2026-12-22');
    expect(note).not.toContain('OWNER DECISION PENDING');
    expect(SRC).not.toContain("io.to(`table:${tableId}`).emit('deckSeedRevealed'");
    expect(SRC).toContain('const fairnessSeedHoldStats = { heldEntriesServed: 0, privateEntriesServed: 0 };');
    expect(SRC).toContain('fairnessHold: { ...fairnessSeedHoldStats, ...fairnessEventBufferStats },');
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'canonical-features.txt'), 'utf8').split('\n').map((l) => l.trim());
    expect(manifest).toContain('seedPrivate: true');
  });
});
