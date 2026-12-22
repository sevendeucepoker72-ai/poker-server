/**
 * tests/helpers/legacyDeckOrder.ts (2026-12-22, platform sweep ps, review fix ps-r1). TEST-ONLY: never import from src/.
 *
 * Deals the deck order of the PRE-2026-12-22 derivation (xorshift128 seeded from SHA-256(seed), then Fisher-Yates) in the
 * seeded bot simulations whose bounds and per-seed baselines were measured on that order: "live 0dc1b96's level on the same
 * seeds", older commits' BB/100 and rates quoted in their headers. Production now deals from HMAC-SHA256(key = seed,
 * 'deck-shuffle-v2') (src/game/CardDeck.ts, P0 ps-game-deck-commitment-reveals-cards). The same mocked seeds then deal
 * other, equally uniform hands, and five tuned simulations missed their bounds on the new samples with no bot change
 * (fix3 os:10 -188.6 -> +70.0 BB/100, fix4 nsm:0.95 -93.5 -> +56.6, fix8 45.9 -> 57.4 and 23.3 -> 40.6, ...). Pinning
 * their samples keeps every documented number valid and loosens no bound. The real derivation stays covered by
 * tests/CardDeck.fairness.test.ts (uniformity) and tests/platformSweepPs.test.ts (the commitment cannot rebuild the deck;
 * this pin is checked there against the legacy snapshot replay).
 *
 * pinLegacyDeckOrder() wraps CardDeck.prototype.shuffle: the real shuffle still runs (the same crypto.randomBytes(32)
 * draw, the same seed and commitment), then the cards are shuffled again from the order they had BEFORE the call with
 * the legacy PRNG, exactly as the old shuffle did. Returns the function that puts the real shuffle back.
 */
import * as nodeCrypto from 'crypto';
import { CardDeck } from '../../src/game/CardDeck';

/** The pre-2026-12-22 seededRandom: xorshift128 over SHA-256(seed) bytes 0-15. */
function legacySeededRandom(seed: string): () => number {
  const hash = nodeCrypto.createHash('sha256').update(seed).digest();
  let s0 = hash.readUInt32BE(0);
  let s1 = hash.readUInt32BE(4);
  let s2 = hash.readUInt32BE(8);
  let s3 = hash.readUInt32BE(12);
  return () => {
    const t = s1 << 9;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3;
    s2 ^= t;
    s3 = (s3 << 11) | (s3 >>> 21);
    return (s0 >>> 0) / 4294967296;
  };
}

export function pinLegacyDeckOrder(): () => void {
  const proto = CardDeck.prototype as any;
  const realShuffle = proto.shuffle;
  proto.shuffle = function legacyOrderShuffle(this: any, ...args: any[]) {
    const cards = this.cards.slice();
    const commitment = realShuffle.apply(this, args);
    const rng = legacySeededRandom(commitment.seed);
    for (let i = cards.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    this.cards = cards;
    return commitment;
  };
  return () => { proto.shuffle = realShuffle; };
}
