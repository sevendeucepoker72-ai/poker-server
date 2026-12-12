/**
 * 2026-12-11 (player discipline step 7, P7-SPEC section 6 + Tests) — the table chat evidence
 * ring (src/social/tableChatRing.ts): 50 lines per table, 30-minute expiry, only the asked
 * account's lines, cleared when the table is removed (the REAL TableManager listener), at most
 * `maxTables` tables (the one whose last line is oldest goes), never a non-string, never logged.
 */
import vm from 'vm';
import { TableChatRing, CHAT_RING_LINE_MAX, wellFormedText } from '../src/social/tableChatRing';
import { TableManager } from '../src/game/TableManager';

const T0 = Date.UTC(2026, 11, 11, 19, 0, 0);
const MIN = 60_000;
const ALICE = 11;
const BOB = 12;
const CARL = 13;

describe('TableChatRing', () => {
  it('keeps the last 50 lines per table (oldest dropped first)', () => {
    const ring = new TableChatRing();
    for (let i = 0; i < 60; i++) ring.push('T1', i % 2 === 0 ? ALICE : BOB, `line ${i}`, T0 + i * 1000);
    expect(ring.lineCount()).toBe(50);
    const now = T0 + 60_000;
    const alice = ring.linesOf('T1', ALICE, 100, now);
    const bob = ring.linesOf('T1', BOB, 100, now);
    expect(alice.length + bob.length).toBe(50);
    // lines 0..9 are gone; 10..59 stay
    expect(alice[0].text).toBe('line 10');
    expect(bob[bob.length - 1].text).toBe('line 59');
  });

  it('a custom perTable cap applies the same way', () => {
    const ring = new TableChatRing({ perTable: 3 });
    for (let i = 0; i < 5; i++) ring.push('T1', ALICE, `l${i}`, T0 + i);
    expect(ring.linesOf('T1', ALICE, 10, T0 + 10).map((l) => l.text)).toEqual(['l2', 'l3', 'l4']);
  });

  it('a line older than 30 minutes is not returned, and prune() drops it (an emptied table is forgotten)', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, 'old', T0);
    ring.push('T1', ALICE, 'new', T0 + 20 * MIN);
    ring.push('T2', BOB, 'only', T0);
    expect(ring.linesOf('T1', ALICE, 10, T0 + 30 * MIN).map((l) => l.text)).toEqual(['old', 'new']);   // exactly 30 min: kept
    expect(ring.linesOf('T1', ALICE, 10, T0 + 30 * MIN + 1).map((l) => l.text)).toEqual(['new']);
    expect(ring.size()).toBe(2);
    ring.prune(T0 + 31 * MIN);
    expect(ring.size()).toBe(1);                     // T2 emptied -> forgotten
    expect(ring.lineCount()).toBe(1);
    expect(ring.linesOf('T2', BOB, 10, T0 + 31 * MIN)).toEqual([]);
  });

  it('a push drops the expired lines of that table first', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, 'a', T0);
    ring.push('T1', BOB, 'b', T0 + 31 * MIN);
    expect(ring.lineCount()).toBe(1);
  });

  it("linesOf gives ONLY that account's lines at that table, newest last, at most `max`, as {at, text} copies", () => {
    const ring = new TableChatRing();
    for (let i = 0; i < 15; i++) {
      ring.push('T1', BOB, `bob ${i}`, T0 + i * 1000);
      ring.push('T1', ALICE, `alice ${i}`, T0 + i * 1000 + 1);
      ring.push('T2', BOB, `bob elsewhere ${i}`, T0 + i * 1000 + 2);
    }
    const lines = ring.linesOf('T1', BOB, 10, T0 + MIN);
    expect(lines).toHaveLength(10);
    expect(lines.map((l) => l.text)).toEqual(Array.from({ length: 10 }, (_, k) => `bob ${k + 5}`));
    for (const l of lines) expect(Object.keys(l).sort()).toEqual(['at', 'text']);
    expect(ring.linesOf('T1', CARL, 10, T0 + MIN)).toEqual([]);
    expect(ring.linesOf('T9', BOB, 10, T0 + MIN)).toEqual([]);
    lines[0].text = 'mutated';
    expect(ring.linesOf('T1', BOB, 10, T0 + MIN)[0].text).toBe('bob 5');
  });

  it('never holds a non-string (or empty) line, a missing account or a missing table', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, ['a', 'b'] as unknown as string, T0);
    ring.push('T1', ALICE, { length: 1 } as unknown as string, T0);
    ring.push('T1', ALICE, 42 as unknown as string, T0);
    ring.push('T1', ALICE, '', T0);
    ring.push('T1', undefined, 'no account', T0);
    ring.push('T1', 0, 'no account', T0);
    ring.push('', ALICE, 'no table', T0);
    expect(ring.lineCount()).toBe(0);
    expect(ring.size()).toBe(0);
  });

  it('caps a line at 200 characters (the chat gate already refuses longer)', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, 'x'.repeat(500), T0);
    expect(ring.linesOf('T1', ALICE, 10, T0)[0].text).toHaveLength(CHAT_RING_LINE_MAX);
  });

  // 2026-12-11 review fix F01 (ring half): Postgres refuses a lone surrogate escape in jsonb, so one
  // such chat line made every .online report about its speaker answer 500 (relay_failed) for 30 min.
  // Built with String.fromCharCode so the test file stays pure ASCII.
  const HI = String.fromCharCode(0xd83d);   // high half of U+1F600
  const LO = String.fromCharCode(0xde00);   // low half of U+1F600
  const FFFD = String.fromCharCode(0xfffd);
  // A lone surrogate does not survive a UTF-8 round trip (it becomes EF BF BD); well-formed text does.
  const wellFormed = (s: string) => Buffer.from(s, 'utf8').toString('utf8') === s;

  it('stores an unpaired UTF-16 surrogate as U+FFFD and keeps a real pair (review fix F01)', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, `abuse line ${HI}`, T0);              // lone high at the end
    ring.push('T1', ALICE, `${LO} starts low`, T0 + 1);          // lone low at the start
    ring.push('T1', ALICE, `two ${HI}${HI}${LO} highs`, T0 + 2); // a lone high, then a real pair
    ring.push('T1', ALICE, `reversed ${LO}${HI}`, T0 + 3);       // a reversed pair = two lone halves
    ring.push('T1', ALICE, `smile ${HI}${LO}`, T0 + 4);          // a real pair: unchanged
    ring.push('T1', ALICE, 'plain words', T0 + 5);
    const texts = ring.linesOf('T1', ALICE, 10, T0 + 10).map((l) => l.text);
    expect(texts).toEqual([
      `abuse line ${FFFD}`,
      `${FFFD} starts low`,
      `two ${FFFD}${HI}${LO} highs`,
      `reversed ${FFFD}${FFFD}`,
      `smile ${HI}${LO}`,
      'plain words',
    ]);
    for (const t of texts) expect(wellFormed(t)).toBe(true);
    // what the relay serialises carries no lone-surrogate escape (backslash-u-d8xx..dfxx) for Postgres to refuse
    const json = JSON.stringify({ chat: texts });
    expect(JSON.parse(json).chat).toEqual(texts);
    const BS = String.fromCharCode(92);
    for (const hex of ['d83d', 'de00']) expect(json.toLowerCase()).not.toContain(`${BS}u${hex}`);
    // control: the raw line does carry that escape
    expect(JSON.stringify(`abuse line ${HI}`).toLowerCase()).toContain(`${BS}ud83d`);
  });

  it('a 200-unit cut that splits a pair leaves U+FFFD, still exactly 200 units (review fix F01)', () => {
    const ring = new TableChatRing();
    ring.push('T1', ALICE, 'x'.repeat(CHAT_RING_LINE_MAX - 1) + HI + LO, T0);   // 201 units; the cut splits the pair
    const [line] = ring.linesOf('T1', ALICE, 10, T0);
    expect(line.text).toHaveLength(CHAT_RING_LINE_MAX);
    expect(line.text).toBe('x'.repeat(CHAT_RING_LINE_MAX - 1) + FFFD);
    expect(wellFormed(line.text)).toBe(true);
  });

  it('wellFormedText is the identity on well-formed text and repeatable (the /g regex keeps no state)', () => {
    const ok = `gl ${HI}${LO} nh`;
    expect(wellFormedText(ok)).toBe(ok);
    expect(wellFormedText('')).toBe('');
    for (let i = 0; i < 3; i++) expect(wellFormedText(`a${HI}b${LO}c`)).toBe(`a${FFFD}b${FFFD}c`);
  });

  it('past maxTables the table whose LAST line is oldest is dropped', () => {
    const ring = new TableChatRing({ maxTables: 3 });
    ring.push('A', ALICE, 'a1', T0 + 1);
    ring.push('B', ALICE, 'b1', T0 + 2);
    ring.push('C', ALICE, 'c1', T0 + 3);
    ring.push('A', ALICE, 'a2', T0 + 4);     // A is now the freshest
    ring.push('D', ALICE, 'd1', T0 + 5);     // 4 tables: B (last line T0+2) goes
    expect(ring.size()).toBe(3);
    expect(ring.linesOf('B', ALICE, 10, T0 + 10)).toEqual([]);
    expect(ring.linesOf('A', ALICE, 10, T0 + 10).map((l) => l.text)).toEqual(['a1', 'a2']);
    expect(ring.linesOf('D', ALICE, 10, T0 + 10).map((l) => l.text)).toEqual(['d1']);
  });

  it('the default limits are 50 lines, 30 minutes, 2000 tables', () => {
    const ring = new TableChatRing();
    expect([ring.perTable, ring.maxAgeMs, ring.maxTables]).toEqual([50, 30 * MIN, 2000]);
    for (let i = 0; i < 2001; i++) ring.push(`T${i}`, ALICE, 'x', T0 + i);
    expect(ring.size()).toBe(2000);
    expect(ring.linesOf('T0', ALICE, 10, T0 + 5000)).toEqual([]);   // the oldest table went
  });

  it('clearTable forgets a table; a removed table is cleared through the REAL TableManager listener', () => {
    const ring = new TableChatRing();
    const tm = new TableManager();
    tm.onTableRemoved((id) => ring.clearTable(id));
    const id = tm.createQuickTable('Ring test', 6, 25, 50, 1000);
    const other = tm.getAllTableIds()[0];
    ring.push(id, ALICE, 'gl', T0);
    ring.push(other, BOB, 'hi', T0);
    expect(tm.removeTable(id)).toBe(true);
    expect(ring.linesOf(id, ALICE, 10, T0)).toEqual([]);
    expect(ring.linesOf(other, BOB, 10, T0).map((l) => l.text)).toEqual(['hi']);
    expect(ring.size()).toBe(1);
  });

  it('never logs (no line text can reach a log)', () => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    try {
      const ring = new TableChatRing({ maxTables: 1 });
      ring.push('A', ALICE, 'secret words', T0);
      ring.push('B', ALICE, 'more secret words', T0 + 1);
      ring.linesOf('B', ALICE, 10, T0 + 2);
      ring.prune(T0 + 60 * MIN);
      ring.clearTable('B');
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

// Real Postgres (PGlite; runs only with PGLITE_PATH + --experimental-vm-modules, the reportPlayer.test.ts
// gate): the master stores the relayed chat with JSON.stringify(...) into $N::jsonb. Review fix F01.
let PGlite: any = null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

describeDb('ring lines as jsonb on Postgres (PGlite; review fix F01)', () => {
  jest.setTimeout(60_000);
  let db: any;
  beforeEach(async () => { db = new PGlite(); });
  afterEach(async () => { await db.close(); });

  it('a raw lone surrogate is refused as jsonb; the same line out of the ring is stored', async () => {
    const raw = `abuse line ${String.fromCharCode(0xd83d)}`;
    await expect(db.query('SELECT $1::jsonb AS v', [JSON.stringify({ chat: [{ text: raw }] })])).rejects.toThrow(/json/i);
    const ring = new TableChatRing();
    ring.push('T1', ALICE, raw, T0);
    ring.push('T1', ALICE, `smile ${String.fromCharCode(0xd83d, 0xde00)}`, T0 + 1);
    const chat = ring.linesOf('T1', ALICE, 10, T0 + 2).map((l) => ({ text: l.text }));
    const res = await db.query('SELECT $1::jsonb AS v', [JSON.stringify({ chat })]);
    expect(res.rows[0].v).toEqual({ chat });
    expect(chat[0].text).toBe(`abuse line ${String.fromCharCode(0xfffd)}`);
  });
});
