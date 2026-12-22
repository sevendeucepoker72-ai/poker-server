import { Card, Suit, Rank } from './Card';
import * as crypto from 'crypto';

export interface DeckCommitment {
  seed: string;       // revealed after hand
  hash: string;       // committed before hand (SHA-256 of seed)
  handNumber: number;
}

/**
 * Platform sweep 2026-12-22 (P0 ps-game-deck-commitment-reveals-cards) — the
 * shuffle's PRNG state is derived from the seed with a KEYED hash:
 * HMAC-SHA256(key = seed, message = DECK_SHUFFLE_DOMAIN). The deck order was
 * seeded from SHA-256(seed), which IS the commitment hash broadcast to every
 * client (deckCommitment) and served by /api/fairness BEFORE the hand: anyone
 * could rebuild every hole card and the board from it. The commitment stays
 * SHA-256(seed) (frames, /api/fairness and its `verified` check unchanged); the
 * deck can no longer be computed from it, and the revealed seed still replays
 * the exact order (xorshift128 over the HMAC bytes 0-15, then Fisher-Yates).
 * The domain-tagged shuffles (shuffleForeignCards: SHA-256(seed + ':' + domain),
 * Short Deck: SHA-256(seed + ':shortdeck')) were never the published hash and
 * are unchanged. NEVER seed a deal from SHA-256(seed) again.
 */
const DECK_SHUFFLE_DOMAIN = 'deck-shuffle-v2';
/** serialize()'s marker: a snapshot without it was dealt by the old derivation (replayed as such). */
const DECK_DERIVATION_VERSION = 2;

function deckShuffleDigest(seed: string): Buffer {
  return crypto.createHmac('sha256', seed).update(DECK_SHUFFLE_DOMAIN).digest();
}

function seededRandom(seed: string, digest?: Buffer): () => number {
  // Simple xorshift PRNG seeded from SHA-256 of seed string (or the given digest)
  const hash = digest || crypto.createHash('sha256').update(seed).digest();
  let s0 = hash.readUInt32BE(0);
  let s1 = hash.readUInt32BE(4);
  let s2 = hash.readUInt32BE(8);
  let s3 = hash.readUInt32BE(12);
  return () => {
    const t = s1 << 9;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3;
    s2 ^= t;
    s3 = (s3 << 11) | (s3 >>> 21);
    const result = ((s0 >>> 0) / 4294967296);
    return result;
  };
}

export class CardDeck {
  private cards: Card[] = [];
  private currentIndex: number = 0;
  private _commitment: DeckCommitment | null = null;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.cards = [];
    for (let suit = Suit.Hearts; suit <= Suit.Spades; suit++) {
      for (let rank = Rank.Two; rank <= Rank.Ace; rank++) {
        this.cards.push({ suit, rank });
      }
    }
    this.currentIndex = 0;
    this._commitment = null;
  }

  shuffle(handNumber: number = 0): DeckCommitment {
    this.currentIndex = 0;
    // Generate random seed
    const seed = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(seed).digest('hex');
    this._commitment = { seed, hash, handNumber };

    // Fisher-Yates shuffle using seeded PRNG (keyed from the seed: never from the public hash)
    const rng = seededRandom(seed, deckShuffleDigest(seed));
    for (let i = this.cards.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [this.cards[i], this.cards[j]] = [this.cards[j], this.cards[i]];
    }

    // Return commitment (hash only — seed stays secret until hand ends)
    return this._commitment;
  }

  revealSeed(): DeckCommitment | null {
    return this._commitment;
  }

  dealOne(): Card | null {
    if (this.currentIndex >= this.cards.length) return null;
    return this.cards[this.currentIndex++];
  }

  cardsRemaining(): number {
    return this.cards.length - this.currentIndex;
  }

  // Read/restore the deal pointer. Used by rabbit hunt to simulate the
  // remaining board off the committed deck order and then rewind, leaving the
  // deck untouched (the hand is already over, but this keeps it side-effect free).
  getDealIndex(): number {
    return this.currentIndex;
  }

  setDealIndex(i: number): void {
    this.currentIndex = Math.max(0, Math.min(i, this.cards.length));
  }

  get commitment(): DeckCommitment | null {
    return this._commitment;
  }

  /**
   * Shuffle a foreign array of cards using a PRNG derived from this deck's
   * commitment seed (plus a domain tag so the same seed produces a different
   * shuffle for different purposes — e.g., reshuffling discards in 5-card draw).
   * Falls back to a fresh per-call seed if no commitment exists yet.
   */
  shuffleForeignCards(cards: Card[], domain: string): Card[] {
    const seed = (this._commitment?.seed || crypto.randomBytes(16).toString('hex')) + ':' + domain;
    const rng = seededRandom(seed);
    const arr = [...cards];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /**
   * Serialize enough state to restore a deck identically after a
   * server restart. We only persist the commitment (seed + hash +
   * handNumber) and currentIndex. On restore we reset, re-run Fisher-
   * Yates with the same seed (deterministic because the PRNG is seeded
   * from the seed), and advance the index — producing the exact same
   * card order and the same "cards already dealt" pointer without ever
   * serializing the card array itself.
   */
  serialize(): { commitment: DeckCommitment | null; currentIndex: number; deckDerivation: number } {
    return {
      commitment: this._commitment,
      currentIndex: this.currentIndex,
      // Platform sweep 2026-12-22 — which PRNG derivation dealt this deck (2 = keyed, above).
      deckDerivation: DECK_DERIVATION_VERSION,
    };
  }

  static deserialize(snapshot: { commitment: DeckCommitment | null; currentIndex: number; deckDerivation?: number }): CardDeck {
    const deck = new CardDeck();
    deck.reset();
    if (snapshot.commitment) {
      // Replay the shuffle deterministically with the original seed. A snapshot
      // written before 2026-12-22 (no deckDerivation) was dealt from SHA-256(seed):
      // it is replayed that way so a restored hand keeps the cards it was dealt.
      deck._commitment = snapshot.commitment;
      const seed = snapshot.commitment.seed;
      const rng = snapshot.deckDerivation === DECK_DERIVATION_VERSION
        ? seededRandom(seed, deckShuffleDigest(seed))
        : seededRandom(seed);
      for (let i = deck.cards.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [deck.cards[i], deck.cards[j]] = [deck.cards[j], deck.cards[i]];
      }
    }
    deck.currentIndex = Math.max(0, Math.min(snapshot.currentIndex, deck.cards.length));
    return deck;
  }
}
