/**
 * 2027-01-01 — NOTHING LEFT TO DECIDE (Online League audit 2026-12-31; owner: "Fix all").
 *
 * One player in the hand can still bet, everyone else is all-in and nobody has more in
 * front than he has: there is nothing to call and nobody to bet against. The opening
 * round asked anyway (the later streets never did: advanceToNextStreet runs the board
 * out). A player who was away was then acted for by the clock, and the clock FOLDS to a
 * bet. Seen twice in 3,461 recorded league hands; both are replayed here (fake names).
 *
 * The last block plays the same random hands, same cards, on the engine with and
 * without the rule: every stack ends the same, only the pointless turns are gone.
 */
import { PokerTable, GamePhase } from '../src/game/PokerTable';
import { SevenStudTable } from '../src/game/variants/SevenStudTable';
import { OmahaTable } from '../src/game/variants/OmahaTable';
import { ShortDeckTable } from '../src/game/variants/ShortDeckTable';
import { PineappleTable } from '../src/game/variants/PineappleTable';
import { FiveCardDrawTable } from '../src/game/variants/FiveCardDrawTable';
import { BadugiTable } from '../src/game/variants/BadugiTable';
import { SRC } from './helpers/indexSource';

const cfg = (over: Record<string, unknown> = {}) =>
  ({ tableId: 't', tableName: 'T', smallBlind: 5000, bigBlind: 10000, ante: 0, minBuyIn: 100, maxBuyIn: 10_000_000, maxPlayers: 9, ...over } as any);
const seat = (t: PokerTable, chips: number[]) =>
  chips.forEach((c, i) => { if (c > 0) expect(t.sitDown(i, `P${i}`, c, `p${i}`, false, true)).toBe(true); });
const stacks = (t: PokerTable) => t.seats.reduce((n, s) => n + (s.state === 'occupied' ? s.chipCount : 0), 0);
/** Record every turn the engine hands out. */
const turnsOf = (t: PokerTable): number[] => {
  const turns: number[] = [];
  t.on('turnChanged', (d: { seatIndex: number }) => { if (d.seatIndex >= 0) turns.push(d.seatIndex); });
  return turns;
};
/** Seat i's line in the hand result: what it put in and got back. */
const potWon = (t: PokerTable) => (t.lastHandResult?.winners || []).reduce((n: number, w: any) => n + w.chipsWon, 0);
const sbOf = (t: PokerTable) => (t as any).smallBlindSeat as number;
const bbOf = (t: PokerTable) => (t as any).previousBigBlindSeat as number;
/** Heads-up: which of the seats 0 / 1 will post the small blind on the first deal. */
const firstSmallBlind = (): number => { const t = new PokerTable(cfg()); seat(t, [50000, 50000]); t.startNewHand(); return sbOf(t); };

describe('heads-up: the blinds alone close the betting', () => {
  const sb = firstSmallBlind();
  const bb = 1 - sb;

  it('small blind all-in for less than the big blind (the 2026-12-30 hand): nobody is asked, the excess goes back', () => {
    const t = new PokerTable(cfg({ smallBlind: 30000, bigBlind: 60000 }));
    const chips = [0, 0]; chips[sb] = 24160; chips[bb] = 400000;
    seat(t, chips);
    const turns = turnsOf(t);
    expect(t.startNewHand()).toBe(true);
    expect(turns).toEqual([]);                                   // old: the big blind got a turn
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.communityCards).toHaveLength(5);
    expect(t.activeSeatIndex).toBe(-1);
    expect(potWon(t)).toBe(2 * 24160);                           // 35,840 of the big blind was never called
    expect(stacks(t)).toBe(424160);
    expect([400000 - 24160, 400000 + 24160, 400000]).toContain(t.seats[bb].chipCount);
  });

  it('big blind all-in for 792 of 10,000 with 5,000 in front of the small blind (the 2026-12-29 hand): not asked for 5,000 more', () => {
    const t = new PokerTable(cfg());
    const chips = [0, 0]; chips[bb] = 792; chips[sb] = 300000;
    seat(t, chips);
    const turns = turnsOf(t);
    expect(t.startNewHand()).toBe(true);
    expect(turns).toEqual([]);                                   // old: the small blind was told to call 5,000
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(potWon(t)).toBe(2 * 792);
    expect([300000 - 792, 300000 + 792, 300000]).toContain(t.seats[sb].chipCount);
    expect(stacks(t)).toBe(300792);
  });

  it('a real decision is still asked: the big blind facing an all-in for MORE than he has in', () => {
    const t = new PokerTable(cfg());
    const chips = [0, 0]; chips[sb] = 12000; chips[bb] = 300000;
    seat(t, chips);
    t.startNewHand();
    expect(t.activeSeatIndex).toBe(sb);
    expect(t.playerAllIn(sb)).toBe(true);
    expect(t.activeSeatIndex).toBe(bb);                          // 2,000 more to call
    expect(t.currentBetToMatch - t.seats[bb].currentBet).toBe(2000);
    expect(t.playerFold(bb)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  });

  it('a small blind who COMPLETES all-in for exactly the big blind: the big blind has no option left', () => {
    const t = new PokerTable(cfg());
    const chips = [0, 0]; chips[sb] = 10000; chips[bb] = 300000;
    seat(t, chips);
    const turns = turnsOf(t);
    t.startNewHand();
    expect(t.playerAllIn(sb)).toBe(true);
    expect(turns).toEqual([sb]);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(potWon(t)).toBe(20000);
  });

  it('both with chips left: the big blind keeps his option', () => {
    const t = new PokerTable(cfg());
    seat(t, [300000, 300000]);
    t.startNewHand();
    expect(t.playerCall(sb)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.PreFlop);
    expect(t.activeSeatIndex).toBe(bb);
  });
});

describe('three players', () => {
  /** Deal 3-handed with the given stacks by POSITION (button, small blind, big blind). */
  const deal = (button: number, small: number, big: number, over: Record<string, unknown> = {}) => {
    const probe = new PokerTable(cfg()); seat(probe, [90000, 90000, 90000]); probe.startNewHand();
    const s = sbOf(probe), b = bbOf(probe), d = 3 - s - b;
    const t = new PokerTable(cfg(over));
    const chips = [0, 0, 0]; chips[d] = button; chips[s] = small; chips[b] = big;
    seat(t, chips);
    const turns = turnsOf(t);
    t.startNewHand();
    expect([sbOf(t), bbOf(t)]).toEqual([s, b]);
    return { t, turns, d, s, b };
  };

  it('the button folds, the small blind is all-in for less: the big blind is not asked', () => {
    const { t, turns, d } = deal(90000, 3000, 90000);
    expect(t.playerFold(d)).toBe(true);
    expect(turns).toEqual([d]);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(potWon(t)).toBe(6000);
    expect(stacks(t)).toBe(183000);
  });

  it('the big blind is all-in for less: the button still has to act; when he folds, the small blind is not asked to complete', () => {
    const { t, turns, d, s } = deal(90000, 90000, 792);
    expect(t.activeSeatIndex).toBe(d);
    expect(t.playerFold(d)).toBe(true);
    expect(turns).toEqual([d]);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.seats[s].chipCount + t.seats[3 - d - s].chipCount).toBe(90792);
  });

  it('the button calls: the small blind has a real decision against him', () => {
    const { t, d, s } = deal(90000, 90000, 792);
    expect(t.playerCall(d)).toBe(true);
    expect(t.activeSeatIndex).toBe(s);
    expect(t.playerFold(s)).toBe(true);                          // button v an all-in big blind: nothing left
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  });

  it('a player with more in front than every all-in is done; one all-in for more keeps him in', () => {
    const { t, d, s, b } = deal(8000, 90000, 792);
    expect(t.playerAllIn(d)).toBe(true);                         // 8,000, over the 5,000 in the small blind
    expect(t.activeSeatIndex).toBe(s);
    expect(t.playerCall(s)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.seats[d].chipCount + t.seats[s].chipCount + t.seats[b].chipCount).toBe(98792);
  });

  it('a leaver folded OUT OF TURN who leaves nothing to decide: the board runs out (old: the last player kept an empty turn)', () => {
    const { t, d, s, b } = deal(90000, 90000, 10000);            // the big blind is all-in
    expect(t.playerCall(d)).toBe(true);
    expect(t.playerCall(s)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.Flop);                 // small blind v button, the big blind all-in
    expect(t.activeSeatIndex).toBe(s);
    expect(t.forceFoldSeat(d)).toBe(true);                       // the button's player left
    expect(t.awardIfUncontested()).toBe(false);
    expect(t.runOutIfNothingLeftToDecide()).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.seats[s].folded).toBe(false);
    expect(potWon(t)).toBe(30000);
    expect(t.seats[s].chipCount + t.seats[b].chipCount).toBe(110000);
  });

  it("a folded seat's bigger bet still has to be matched: that stays a question, as before", () => {
    const { t, d, s } = deal(90000, 90000, 792);
    expect(t.playerCall(d)).toBe(true);                          // 10,000, then his player leaves
    expect(t.activeSeatIndex).toBe(s);
    expect(t.forceFoldSeat(d)).toBe(true);
    expect(t.runOutIfNothingLeftToDecide()).toBe(false);
    expect(t.activeSeatIndex).toBe(s);
    expect(t.playerCall(s)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(stacks(t)).toBe(180792);
  });

  it.each([['on the flop', true], ['before the flop', false]])('the leaver himself had the biggest bet in front, %s: nobody owes it, so the board runs out (old: a turn with 0 to call)', (_when, flop) => {
    const { t, d, s, b } = flop ? deal(90000, 90000, 10000) : deal(90000, 3000, 90000);
    const stays = flop ? d : b;
    const leaves = flop ? s : d;
    if (flop) {
      expect(t.playerCall(d)).toBe(true);
      expect(t.playerCall(s)).toBe(true);
      expect(t.currentPhase).toBe(GamePhase.Flop);               // the big blind is all-in, two can still bet
      expect(t.playerRaise(s, 30000)).toBe(true);
    } else {
      expect(t.playerRaise(d, 40000)).toBe(true);                // the small blind is all-in for 3,000
    }
    expect(t.activeSeatIndex).toBe(stays);
    expect(t.seats[leaves].currentBet).toBeGreaterThan(t.seats[stays].currentBet);
    expect(t.forceFoldSeat(leaves)).toBe(true);
    expect(t.currentBetToMatch).toBeLessThanOrEqual(t.seats[stays].currentBet);
    expect(t.runOutIfNothingLeftToDecide()).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(stacks(t)).toBe(flop ? 190000 : 183000);
  });

  it('runOutIfNothingLeftToDecide does nothing while somebody has a decision, between hands, and in a draw round', () => {
    const { t } = deal(90000, 90000, 90000);
    expect(t.runOutIfNothingLeftToDecide()).toBe(false);
    expect(t.currentPhase).toBe(GamePhase.PreFlop);
    const idle = new PokerTable(cfg()); seat(idle, [5000, 5000]);
    expect(idle.runOutIfNothingLeftToDecide()).toBe(false);
    const draw = new FiveCardDrawTable(cfg());
    seat(draw, [90000, 3000]);
    draw.startNewHand();
    while (draw.currentPhase === GamePhase.PreFlop) draw.playerAllIn(draw.activeSeatIndex);
    expect(draw.currentPhase).toBe(GamePhase.Draw1);
    expect(draw.runOutIfNothingLeftToDecide()).toBe(false);
    expect(draw.currentPhase).toBe(GamePhase.Draw1);
  });
});

describe('the other games', () => {
  const sb = firstSmallBlind();
  const bb = 1 - sb;
  const short = (who: number, n: number): number[] => { const c = [300000, 300000]; c[who] = n; return c; };

  it('five-card draw: no turn before the draw, but both still draw', () => {
    const t = new FiveCardDrawTable(cfg());
    seat(t, short(sb, 3000));
    const turns = turnsOf(t);
    t.startNewHand();
    expect(turns).toEqual([]);
    expect(t.currentPhase).toBe(GamePhase.Draw1);
    expect(t.playerDraw(sb, [0])).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.Draw1);
    expect(t.playerDraw(bb, [1, 2])).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(stacks(t)).toBe(303000);
  });

  it('Pineapple keeps the turn before the flop: the discard is picked there', () => {
    const t = new PineappleTable(cfg(), false);
    seat(t, short(sb, 3000));
    t.startNewHand();
    expect(t.currentPhase).toBe(GamePhase.PreFlop);
    expect(t.activeSeatIndex).toBe(bb);
    expect(t.selectPineappleDiscard(sb, 1)).toBe(true);
    expect(t.playerCheck(bb)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  });

  it('Crazy Pineapple runs to the flop and holds there for the discard', () => {
    const t = new PineappleTable(cfg(), true);
    t.discardHoldDecider = () => true;
    seat(t, short(sb, 3000));
    const turns = turnsOf(t);
    t.startNewHand();
    expect(turns).toEqual([]);
    expect(t.currentPhase).toBe(GamePhase.Flop);
    expect(t.isDiscardHeld()).toBe(true);
    expect(t.releaseDiscardHold()).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
  });

  it('Crazy Pineapple keeps the turn ON the flop: the discard is picked there', () => {
    const probe = new PokerTable(cfg()); seat(probe, [90000, 90000, 90000]); probe.startNewHand();
    const s = sbOf(probe), b = bbOf(probe), d = 3 - s - b;
    const t = new PineappleTable(cfg(), true);
    const chips = [0, 0, 0]; chips[d] = 90000; chips[s] = 90000; chips[b] = 10000;
    seat(t, chips);                                               // the big blind is all-in with his blind
    t.startNewHand();
    expect(t.playerCall(d)).toBe(true);
    expect(t.playerCall(s)).toBe(true);
    expect([t.currentPhase, t.activeSeatIndex]).toEqual([GamePhase.Flop, s]);
    expect(t.playerFold(s)).toBe(true);
    expect([t.currentPhase, t.activeSeatIndex]).toEqual([GamePhase.Flop, d]);   // the plain rule ran the board out here ...
    const held = t.seats[d].holeCards.slice();
    expect(held).toHaveLength(3);
    expect(t.selectPineappleDiscard(d, 1)).toBe(true);
    expect(t.playerCheck(d)).toBe(true);
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(t.discardOf(d)).toEqual(held[1]);                      // ... and threw a card of the server's choice away
    expect(stacks(t)).toBe(190000);
  });

  it('the insurance window still holds a hand that closed on the blinds; nobody is on the clock while it does', () => {
    const t = new PokerTable(cfg());
    let asked = 0;
    t.runoutHoldDecider = () => { asked++; return true; };
    seat(t, short(sb, 3000));
    t.startNewHand();
    expect(asked).toBe(1);
    expect(t.isRunoutHeld()).toBe(true);
    expect(t.activeSeatIndex).toBe(-1);
    expect(t.runOutIfNothingLeftToDecide()).toBe(false);
    (t as any).runOutBoard();
    expect(t.currentPhase).toBe(GamePhase.HandComplete);
    expect(stacks(t)).toBe(303000);
  });
});

describe('index.ts', () => {
  it('foldSeatOutOfHand runs the board out when the leaver left nothing to decide', () => {
    const at = SRC.indexOf('function foldSeatOutOfHand(');
    const body = SRC.slice(at, SRC.indexOf('\n}', at));
    expect(body.indexOf('table.awardIfUncontested()')).toBeGreaterThan(body.indexOf('table.forceFoldSeat(seatIndex)'));
    expect(body).toMatch(/else if \(table\.runOutIfNothingLeftToDecide\(\)\) seatTeardownStats\.ranOutNothingLeft\+\+;/);
  });
  it('a bomb pot asked for at a hand the deal already closed waits for the next deal', () => {
    const at = SRC.indexOf('function activateBombPotIfPending(');
    const body = SRC.slice(at, SRC.indexOf('\n}', at));
    const guard = body.indexOf('if (!table.isHandInProgress() || table.isRunoutHeld()) {');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.indexOf('bombPotPending.delete(tableId);'));
  });
});

// ---------------------------------------------------------------- the same hands with and without the rule

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Same cards on both tables: the deck of every deal is re-ordered from `seed`. */
function rigDeck(t: any, seed: number): void {
  const base = t.resetDeck.bind(t);
  t.resetDeck = () => {
    base();
    const own = Array.isArray(t._shortDeckCards);                // Short Deck deals from its own 36 cards
    const cards = (own ? t._shortDeckCards : t.deck.cards).slice().sort((a: any, b: any) => a.suit * 16 + a.rank - (b.suit * 16 + b.rank));
    const r = rng(seed ^ 0x5bd1e995);
    for (let i = cards.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [cards[i], cards[j]] = [cards[j], cards[i]]; }
    if (own) { t._shortDeckCards = cards; t._shortDeckIndex = 0; } else { t.deck.cards = cards; t.deck.currentIndex = 0; }
  };
}
const DRAWS = [GamePhase.Draw1, GamePhase.Draw2, GamePhase.Draw3];
const OVER = [GamePhase.HandComplete, GamePhase.WaitingForPlayers];

/** Plays one hand; the same `rnd` stream gives the same actions. Returns the number of pointless turns (answered call / check). */
function play(t: any, rnd: () => number, rule: (t: any) => boolean): number {
  let pointless = 0;
  for (let g = 0; g < 600 && !OVER.includes(t.currentPhase); g++) {
    if (DRAWS.includes(t.currentPhase)) {
      const next = t.seats.find((s: any) => s.state === 'occupied' && !s.folded && !s.eliminated && s.holeCards.length > 0 && !t.drawsCompleted.has(s.seatIndex));
      expect(t.playerDraw(next.seatIndex, [])).toBe(true);
      continue;
    }
    const i = t.activeSeatIndex;
    if (i < 0 || !t.canAct(t.seats[i])) throw new Error(`no actor: phase=${t.currentPhase} active=${i}`);
    const owed = Math.max(0, t.currentBetToMatch - t.seats[i].currentBet);
    if (rule(t)) {
      pointless++;
      if (!(owed > 0 ? t.playerCall(i) : t.playerCheck(i))) throw new Error('call / check refused');
      continue;
    }
    const r = rnd(), size = rnd();
    let ok = false;
    if (r < 0.2) ok = t.playerFold(i);
    else if (r < 0.45) ok = t.playerAllIn(i);
    else if (r < 0.6) {
      const max = t.seats[i].currentBet + t.seats[i].chipCount;
      const min = t.getMinRaise();
      if (max > t.currentBetToMatch) ok = t.playerRaise(i, Math.min(max, Math.max(min, Math.floor(min + size * (max - min)))));
    }
    if (!ok && owed > 0) ok = t.playerCall(i);
    if (!ok) ok = t.playerCheck(i);
    if (!ok) ok = t.playerFold(i);
    if (!ok) throw new Error('no legal action');
  }
  expect(OVER).toContain(t.currentPhase);
  return pointless;
}

const GAMES: Array<[string, () => PokerTable]> = [
  ["Hold'em", () => new PokerTable(cfg({ smallBlind: 25, bigBlind: 50 }))],
  ["Hold'em with an ante", () => new PokerTable(cfg({ smallBlind: 25, bigBlind: 50, ante: 50 }))],
  ['Omaha', () => new OmahaTable(cfg({ smallBlind: 25, bigBlind: 50 }))],
  ['Short Deck', () => new ShortDeckTable(cfg({ smallBlind: 25, bigBlind: 50, ante: 10 }))],
  ['Pineapple', () => new PineappleTable(cfg({ smallBlind: 25, bigBlind: 50 }), false)],
  ['Crazy Pineapple', () => new PineappleTable(cfg({ smallBlind: 25, bigBlind: 50 }), true)],
  ['Seven Card Stud', () => new SevenStudTable(cfg({ smallBlind: 25, bigBlind: 50, ante: 10 }))],
  ['Five Card Draw', () => new FiveCardDrawTable(cfg({ smallBlind: 25, bigBlind: 50 }))],
  ['Badugi', () => new BadugiTable(cfg({ smallBlind: 25, bigBlind: 50 }))],
];

describe('random hands, the same cards and actions with and without the rule: every stack ends the same', () => {
  for (const [name, make] of GAMES) {
    it(name, () => {
      const rule = (t: any): boolean => (PokerTable.prototype as any).nothingLeftToDecide.call(t);   // on both: what the rule calls pointless
      let asked = 0;
      for (let n = 0; n < 500; n++) {
        const seats = 2 + (n % 5);
        const r0 = rng(n * 7919 + 13);
        const chips = Array.from({ length: seats }, () => Math.floor(5 + r0() * (r0() < 0.5 ? 90 : 2500)));
        const [now, before] = [make(), make()] as any[];
        before.nothingLeftToDecide = () => false;               // the engine as it was
        const out = [now, before].map((t) => {
          rigDeck(t, n + 1);
          seat(t, chips);
          t.startNewHand();
          return play(t, rng(n * 104729 + 7), rule);
        });
        // Pineapple keeps the turn of the round its discard is picked in on purpose (before the flop; Crazy: on it).
        if (!/Pineapple/.test(name)) expect(out[0]).toBe(0);
        asked += out[1];
        const end = (t: any) => t.seats.slice(0, seats).map((s: any) => s.chipCount);
        expect({ n, chips, end: end(now) }).toEqual({ n, chips, end: end(before) });
        expect(stacks(now)).toBe(chips.reduce((a, b) => a + b, 0));
      }
      if (name !== 'Seven Card Stud') expect(asked).toBeGreaterThan(20);   // the old engine did ask (Stud's bring-in never did)
    });
  }
});
