/**
 * Owner 2026-12-27 (the last hand feature "needs improved majorly") - the additive
 * fields of a finished hand's record, from the engine: buttonSeat, runoutFrom and
 * winners[].bestFive; and PokerTable.boardAtRunout, the board count the end-of-hand
 * window and the app's street-by-street reveal are built on.
 *
 * THE RULE: bestFive appears only where the SAME record shows that winner's hole
 * cards (a contested showdown he did not muck). A pot won because everyone folded,
 * a folded hand and a mucked hand never get a card out through it. No pot, chip or
 * place is touched.
 */
import { PokerTable, GamePhase, HandHistoryRecord } from '../src/game/PokerTable';
import { OmahaTable } from '../src/game/variants/OmahaTable';
import { SevenStudTable } from '../src/game/variants/SevenStudTable';
import { FiveCardDrawTable } from '../src/game/variants/FiveCardDrawTable';
import { PineappleTable } from '../src/game/variants/PineappleTable';
import { ShortDeckTable } from '../src/game/variants/ShortDeckTable';
import { Card, Suit, Rank } from '../src/game/Card';

const S: Record<string, Suit> = { h: Suit.Hearts, d: Suit.Diamonds, c: Suit.Clubs, s: Suit.Spades };
const R: Record<string, Rank> = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 } as any;
const cards = (str: string): Card[] => str.split(' ').map((x) => ({ rank: R[x[0]], suit: S[x[1]] }));
const key = (c: Card) => `${c.rank}/${c.suit}`;
const cfg = (id: string) => ({ tableId: id, tableName: id, smallBlind: 10, bigBlind: 20, ante: 2, minBuyIn: 400 } as any);
const NAMES = ['Casey R.', 'Morgan T.', 'Riley P.'];

function seated(t: PokerTable, stacks = [2000, 2000, 2000]): HandHistoryRecord[] {
  stacks.forEach((chips, i) => expect(t.sitDown(i, NAMES[i], chips, `p${i}`, false)).toBe(true));
  const records: HandHistoryRecord[] = [];
  t.on('handHistory', (h: HandHistoryRecord) => records.push(h));
  return records;
}
function step(t: PokerTable, until: () => boolean): void {
  for (let g = 0; g < 200 && t.isHandInProgress() && !until(); g++) {
    const a = t.activeSeatIndex;
    if (a < 0) break;
    if (t.currentBetToMatch > t.seats[a].currentBet) t.playerCall(a); else if (!t.playerCheck(a)) t.playerCall(a);
  }
}
function allIn(t: PokerTable): void {
  for (let g = 0; g < 20 && t.isHandInProgress() && !t.isRunoutHeld(); g++) t.playerAllIn(t.activeSeatIndex);
}
/** The rule itself, on any record. */
function assertMasked(h: HandHistoryRecord): void {
  for (const w of h.winners) {
    const row = h.players.find((p) => p.seatIndex === w.seatIndex)!;
    if (row.folded || !row.holeCards) expect(w.bestFive).toBeUndefined();
  }
  expect(h.players.every((p) => !('bestFive' in p))).toBe(true);
}

describe('boardAtRunout / runoutFrom - how many board cards were out when the rest was dealt in one go', () => {
  it.each([
    ['before the flop', GamePhase.PreFlop, 0], ['on the flop', GamePhase.Flop, 3], ['on the turn', GamePhase.Turn, 4],
  ] as const)('all in %s: %s -> %d; the next hand starts without one', (_name, phase, from) => {
    const t = new PokerTable(cfg('RO'));
    const records = seated(t, [2000, 2000]);
    expect(t.startNewHand()).toBe(true);
    expect(t.boardAtRunout).toBeNull();
    step(t, () => t.currentPhase === phase);
    allIn(t);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.boardAtRunout).toBe(from);
    expect(records[0].runoutFrom).toBe(from);
    for (const s of t.seats) if (s.state === 'occupied') { s.chipCount = 2000; s.eliminated = false; }
    expect(t.startNewHand()).toBe(true);
    expect(t.boardAtRunout).toBeNull();
  });

  it('all in on the river, a plain showdown and a fold: no run-out', () => {
    const river = new PokerTable(cfg('RV'));
    const r1 = seated(river, [2000, 2000]);
    river.startNewHand();
    step(river, () => river.currentPhase === GamePhase.River);
    allIn(river);
    expect(river.wentToShowdown).toBe(true);
    const plain = new PokerTable(cfg('PL'));
    const r2 = seated(plain);
    plain.startNewHand();
    step(plain, () => false);
    const fold = new PokerTable(cfg('FO'));
    const r3 = seated(fold);
    fold.startNewHand();
    for (let g = 0; g < 5 && fold.isHandInProgress(); g++) fold.playerFold(fold.activeSeatIndex);
    expect([r1[0].runoutFrom, r2[0].runoutFrom, r3[0].runoutFrom]).toEqual([null, null, null]);
  });

  it('the insurance decision window holds the board: nothing is recorded until the rest is really dealt', () => {
    const t = new PokerTable(cfg('IN'));
    const records = seated(t, [2000, 2000]);
    t.runoutHoldDecider = () => true;
    t.startNewHand();
    step(t, () => t.currentPhase === GamePhase.Flop);
    allIn(t);
    expect(t.isRunoutHeld()).toBe(true);
    expect(t.boardAtRunout).toBeNull();
    expect(t.releaseRunoutHold()).toBe(true);
    expect(t.boardAtRunout).toBe(3);
    expect(records[0].runoutFrom).toBe(3);
  });

  it('Crazy Pineapple: the discard window deals the flop first, so its run-out starts at 3; without the window at 0', () => {
    for (const [hold, from] of [[true, 3], [false, 0]] as const) {
      const t = new PineappleTable(cfg('CP'), true);
      const records = seated(t, [2000, 2000]);
      t.discardHoldDecider = () => hold;
      t.startNewHand();
      allIn(t);
      if (hold) { expect(t.isDiscardHeld()).toBe(true); expect(t.releaseDiscardHold()).toBe(true); }
      expect(t.currentPhase).toBe(GamePhase.HandComplete);
      expect(t.boardAtRunout).toBe(from);
      expect(records[0].runoutFrom).toBe(from);
    }
  });

  it.each([
    ['Omaha Hi-Lo', () => new OmahaTable(cfg('OH'), true, 4) as PokerTable, 0], ['Short Deck', () => new ShortDeckTable(cfg('SD')) as PokerTable, 0],
    ['Five Card Draw', () => new FiveCardDrawTable(cfg('FD')) as PokerTable, null], ['Seven Card Stud', () => new SevenStudTable(cfg('ST')) as PokerTable, null],
    ['Stud Hi-Lo', () => new SevenStudTable(cfg('SH'), false, true) as PokerTable, null],
  ] as const)('%s, all in on the first round: runoutFrom is a board count or null (no board)', (_n, make, from) => {
    const t = make();
    const records = seated(t, [400, 400]);
    expect(t.startNewHand()).toBe(true);
    for (let g = 0; g < 120 && t.isHandInProgress(); g++) {
      if ((t as any).playerDraw && [GamePhase.Draw1, GamePhase.Draw2, GamePhase.Draw3].includes(t.currentPhase)) {
        for (let i = 0; i < 2; i++) (t as any).playerDraw(i, []);
        continue;
      }
      const a = t.activeSeatIndex;
      if (a < 0) break;
      if (!t.playerAllIn(a) && !t.playerRaise(a, t.currentBetToMatch + 40) && !t.playerCall(a)) t.playerCheck(a);
    }
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(records).toHaveLength(1);
    if (from === null) expect(records[0].runoutFrom).toBeNull();
    else { expect(records[0].runoutFrom).toBe(t.boardAtRunout); expect([0, 3, 4]).toContain(records[0].runoutFrom); }
    assertMasked(records[0]);
  });
});

describe('winners[].bestFive - only next to hole cards the same record shows', () => {
  it('a contested showdown: the five cards that made the winning hand', () => {
    const t = new PokerTable(cfg('B1'));
    const records = seated(t);
    t.startNewHand();
    step(t, () => t.currentPhase === GamePhase.River);
    t.communityCards = cards('2c 7d 9h Js 3s');
    t.seats[0].holeCards = cards('Jh Jd');
    t.seats[1].holeCards = cards('9c 9d');
    t.seats[2].holeCards = cards('Ah Kc');
    step(t, () => false);
    expect(records[0].winners).toHaveLength(1);
    const w = records[0].winners[0];
    expect(w).toMatchObject({ seatIndex: 0, name: 'Casey R.' });
    expect(w.bestFive!.map(key).sort()).toEqual(cards('Jh Jd Js 9h 7d').map(key).sort());
    assertMasked(records[0]);
  });

  it('it is a copy: a client-side change of the record cannot reach the engine', () => {
    const t = new PokerTable(cfg('B2'));
    const records = seated(t, [2000, 2000]);
    t.startNewHand();
    step(t, () => false);
    const mine = records[0].winners[0].bestFive!;
    const theirs = t.lastHandResult!.winners[0].bestFiveCards;
    expect(mine.map(key)).toEqual(theirs.map(key));
    expect(mine[0]).not.toBe(theirs[0]);
  });

  it('everyone folded on the river: five cards exist in the engine, none in the record', () => {
    const t = new PokerTable(cfg('B3'));
    const records = seated(t);
    t.startNewHand();
    step(t, () => t.currentPhase === GamePhase.River);
    expect(t.playerRaise(t.activeSeatIndex, 40)).toBe(true);
    for (let g = 0; g < 5 && t.isHandInProgress(); g++) t.playerFold(t.activeSeatIndex);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.wentToShowdown).toBe(false);
    expect(records[0].winners.map((w) => w.bestFive)).toEqual([undefined]);
    expect(JSON.stringify(records[0])).not.toContain('bestFive');
  });

  it('a row whose cards are hidden (mucked) or folded blocks it, even if the engine knew five cards for that seat', () => {
    const t = new PokerTable(cfg('B4'));
    const records = seated(t);
    t.startNewHand();
    step(t, () => false);
    const h = records[0];
    const seat = h.winners[0].seatIndex;
    const ask = (over: any) => (t as any).winnersOfRecord({ ...h, winners: h.winners.map(({ bestFive: _b, ...w }) => w), players: h.players.map((p) => (p.seatIndex === seat ? { ...p, ...over } : p)) });
    expect(ask({})[0].bestFive).toHaveLength(5);
    expect(ask({ holeCards: null, mucked: true })[0].bestFive).toBeUndefined();
    expect(ask({ folded: true })[0].bestFive).toBeUndefined();
    t.wentToShowdown = false;
    expect(ask({})[0].bestFive).toBeUndefined();
  });

  it('a losing hand that mucked: no row, no winner entry and no bestFive shows its cards', () => {
    let seen = 0;
    for (let i = 0; i < 40 && seen < 3; i++) {
      const t = new PokerTable(cfg(`M${i}`));
      const records = seated(t);
      t.startNewHand();
      step(t, () => false);
      const h = records[0];
      const mucked = h.players.filter((p) => p.mucked);
      if (mucked.length === 0) continue;
      seen++;
      for (const m of mucked) {
        const his = t.seats[m.seatIndex].holeCards.map(key);
        const out = h.winners.flatMap((w) => w.bestFive || []).map(key);
        expect(out.filter((c) => his.includes(c))).toEqual([]);
      }
      assertMasked(h);
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('Omaha Hi-Lo and Stud Hi-Lo: a fold win shows nothing; a showdown shows five cards of shown hands only', () => {
    for (const make of [() => new OmahaTable(cfg('H1'), true, 4) as PokerTable, () => new SevenStudTable(cfg('H2'), false, true) as PokerTable]) {
      const folded = make();
      const r1 = seated(folded);
      folded.startNewHand();
      for (let g = 0; g < 20 && folded.isHandInProgress(); g++) { const a = folded.activeSeatIndex; if (!folded.playerFold(a)) folded.playerCheck(a); }
      expect(folded.wentToShowdown).toBe(false);
      expect(JSON.stringify(r1[0])).not.toContain('bestFive');
      const shown = make();
      const r2 = seated(shown);
      shown.startNewHand();
      step(shown, () => false);
      expect(shown.wentToShowdown).toBe(true);
      assertMasked(r2[0]);
      for (const w of r2[0].winners) if (w.bestFive) {
        const pool = [...r2[0].players.find((p) => p.seatIndex === w.seatIndex)!.holeCards!, ...r2[0].communityCards].map(key);
        expect(w.bestFive.every((c) => pool.includes(key(c)))).toBe(true);
      }
    }
  });
});

describe('buttonSeat, and nothing else moved', () => {
  it('buttonSeat is the seat the button was on in THAT hand, and it moves with it', () => {
    const t = new PokerTable(cfg('BT'));
    const records = seated(t);
    for (let hand = 0; hand < 3; hand++) {
      expect(t.startNewHand()).toBe(true);
      const button = t.dealerButtonSeat;
      for (let g = 0; g < 5 && t.isHandInProgress(); g++) t.playerFold(t.activeSeatIndex);
      expect(records[hand].buttonSeat).toBe(button);
    }
    expect(new Set(records.map((r) => r.buttonSeat)).size).toBe(3);
  });

  it('winners, pots and chips are what they were: only bestFive is added to a winner', () => {
    const t = new PokerTable(cfg('MO'));
    const records = seated(t, [500, 1000, 2000]);
    t.startNewHand();
    allIn(t);
    const h = records[0];
    for (const w of h.winners) expect(Object.keys(w).filter((k) => k !== 'bestFive').sort()).toEqual(['chipsWon', 'handName', 'name', 'seatIndex']);
    expect(t.seats.reduce((n, s) => n + s.chipCount, 0)).toBe(3500);
    expect(h.pots.reduce((n, p) => n + p.amount, 0)).toBeGreaterThan(0);
  });
});
