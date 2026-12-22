/**
 * Hand-state checkpoint to Redis.
 *
 * Writes a compact JSON snapshot of every in-progress hand, keyed by
 * table id. On server restart we scan `hand:*` and rehydrate tables so
 * gameplay continues across Railway deploys. If Redis is unavailable
 * (REDIS_URL not set, or connection fails) this module degrades to
 * no-op — everything still works, just without checkpoint survival.
 *
 * TTL on each key is 2h so abandoned snapshots expire. A successfully
 * completed hand deletes its key explicitly.
 *
 * Writes are debounced per-table (default 100ms) so a burst of state
 * changes during a single action doesn't hammer Redis.
 */
import { createClient, RedisClientType } from 'redis';

const KEY_PREFIX = 'hand:';
const KEY_TTL_SECONDS = 60 * 60 * 2; // 2 hours
const DEFAULT_DEBOUNCE_MS = 100;

// Provably-fair revealed-commitment buffer keys: one LIST per table,
// newest-first (LPUSH + LTRIM 0 49), capped at 50 entries to match the
// in-process FAIRNESS_BUFFER_SIZE — except a qualifier table, which keeps
// every hand of the event (FAIRNESS_LIST_MAX, 2026-10-24 review fix-up).
// 7-day TTL — older verifications aren't useful to clients and we don't
// want unbounded growth.
const FAIRNESS_KEY_PREFIX = 'poker:fairness:';
const FAIRNESS_KEY_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const FAIRNESS_LIST_CAP = 50;
/**
 * 2026-10-24 (review fix-up, owner 2026-10-23: "Fix both") — the most entries one
 * table's list may keep: a QUALIFIER table keeps EVERY hand of the event (its
 * seeds are held until the qualifier ends, so a 50-entry ring would trim them
 * before anyone could verify them; a 4-6 hour table plays ~300 hands). index.ts
 * asks for this cap (appendFairnessCommitment `keep`) only while the table's
 * buffer holds event hands; every other table keeps FAIRNESS_LIST_CAP, as
 * before. Must equal index.ts FAIRNESS_EVENT_BUFFER_MAX.
 */
export const FAIRNESS_LIST_MAX = 2000;

let client: RedisClientType | null = null;
let ready = false;
let connectAttempted = false;

const pendingTimers = new Map<string, NodeJS.Timeout>();
const pendingValues = new Map<string, string>();

export function isRedisReady(): boolean {
  return ready && !!client;
}

/**
 * Ping Redis (returns 'PONG' on success). Used by /api/health to detect a
 * dead/disconnected Redis even when our `ready` flag hasn't been flipped yet.
 * Resolves to 'SKIP' when Redis is not configured (so health checks don't
 * fail on local dev / instances without REDIS_URL set).
 */
export async function pingRedis(): Promise<string> {
  if (!isRedisReady() || !client) return 'SKIP';
  return await client.ping();
}

/**
 * Connect to Redis if REDIS_URL is set. Safe to call multiple times —
 * only connects once. Returns true if connection succeeds, false on
 * any failure (including missing URL).
 */
export async function connectRedis(): Promise<boolean> {
  if (connectAttempted) return ready;
  connectAttempted = true;

  if (!process.env.REDIS_URL) {
    // 2026-06-10 audit: elevated from console.log to console.warn so this
    // is visible in Railway's log filter. Without REDIS_URL, in-progress
    // hands are LOST on every redeploy (rehydration becomes a no-op) — an
    // operator who forgets to set it on a fresh service only finds out
    // when a player reports a vanished hand. A warn-level line surfaces it
    // at deploy time instead.
    console.warn('[redisStore] ⚠️  REDIS_URL not set — hand-state persistence DISABLED. In-progress hands will NOT survive a redeploy. Set REDIS_URL on Railway.');
    return false;
  }

  try {
    client = createClient({ url: process.env.REDIS_URL });
    client.on('error', (err) => {
      console.warn('[redisStore] Redis client error:', err?.message);
      ready = false;
    });
    client.on('ready', () => {
      ready = true;
      console.log('[redisStore] ready');
    });
    await client.connect();
    return true;
  } catch (err) {
    console.warn('[redisStore] Connect failed:', (err as Error)?.message);
    client = null;
    ready = false;
    return false;
  }
}

/**
 * Debounced write. Repeated calls within the debounce window only
 * push the LAST value.
 */
export function snapshotHand(tableId: string, state: unknown, debounceMs: number = DEFAULT_DEBOUNCE_MS): void {
  if (!isRedisReady()) return;
  try {
    const json = JSON.stringify(state);
    pendingValues.set(tableId, json);

    if (pendingTimers.has(tableId)) return; // timer already scheduled
    const timer = setTimeout(async () => {
      pendingTimers.delete(tableId);
      const latest = pendingValues.get(tableId);
      pendingValues.delete(tableId);
      if (latest == null) return;
      try {
        if (client && ready) {
          await client.set(KEY_PREFIX + tableId, latest, { EX: KEY_TTL_SECONDS });
        }
      } catch (err) {
        console.warn(`[redisStore] snapshot set failed for ${tableId}:`, (err as Error)?.message);
      }
    }, debounceMs);
    pendingTimers.set(tableId, timer);
  } catch (err) {
    console.warn('[redisStore] snapshotHand serialize failed:', (err as Error)?.message);
  }
}

/** Synchronous write that flushes any pending debounced snapshot first. */
export async function flushHand(tableId: string): Promise<void> {
  const timer = pendingTimers.get(tableId);
  if (timer) clearTimeout(timer);
  pendingTimers.delete(tableId);
  const latest = pendingValues.get(tableId);
  pendingValues.delete(tableId);
  if (!latest || !isRedisReady() || !client) return;
  try {
    await client.set(KEY_PREFIX + tableId, latest, { EX: KEY_TTL_SECONDS });
  } catch (err) {
    console.warn(`[redisStore] flushHand failed for ${tableId}:`, (err as Error)?.message);
  }
}

/** Delete a hand snapshot (called when a hand completes cleanly). */
export async function clearHand(tableId: string): Promise<void> {
  const timer = pendingTimers.get(tableId);
  if (timer) clearTimeout(timer);
  pendingTimers.delete(tableId);
  pendingValues.delete(tableId);
  if (!isRedisReady() || !client) return;
  try {
    await client.del(KEY_PREFIX + tableId);
  } catch (err) {
    console.warn(`[redisStore] clearHand failed for ${tableId}:`, (err as Error)?.message);
  }
}

/**
 * Scan all hand:* keys and return [tableId, parsedState] pairs.
 * Called on startup to rehydrate in-progress hands.
 */
export async function scanHands(): Promise<Array<{ tableId: string; state: unknown }>> {
  if (!isRedisReady() || !client) return [];
  const results: Array<{ tableId: string; state: unknown }> = [];
  try {
    for await (const key of client.scanIterator({ MATCH: KEY_PREFIX + '*', COUNT: 100 })) {
      // Node Redis v5 scanIterator can yield either a single string or
      // an array of strings depending on version — handle both.
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        const tableId = (k as string).slice(KEY_PREFIX.length);
        try {
          const raw = await client.get(k as string);
          if (!raw) continue;
          const state = JSON.parse(raw);
          results.push({ tableId, state });
        } catch (err) {
          console.warn(`[redisStore] skip corrupt snapshot ${k}:`, (err as Error)?.message);
        }
      }
    }
  } catch (err) {
    console.warn('[redisStore] scanHands failed:', (err as Error)?.message);
  }
  return results;
}

/** Flush all pending writes (for graceful shutdown). */
export async function flushAll(): Promise<void> {
  const tableIds = Array.from(pendingTimers.keys());
  await Promise.all(tableIds.map((id) => flushHand(id)));
}

// ===== Provably-fair revealed-commitment buffer =====
//
// The in-process `revealedCommitmentsByTable` Map in index.ts is the
// authoritative read source for /api/fairness/*. These helpers mirror
// it to Redis so a Railway restart doesn't erase the last 50 revealed
// commitments per table. On Redis-less instances they no-op (matching
// the rest of this module).

export interface RevealedFairnessEntry {
  handNumber: number;
  seed: string;
  hash: string;
  revealedAt: number;
  /**
   * 2026-10-24 (owner 2026-10-23: "Fix both") — the qualifier tournament that was
   * RUNNING when the hand was played: index.ts serves the seed only once that
   * tournament is no longer running (after a restart it is unknown → served).
   * 2026-12-22 (owner: "yes") — set on EVERY hand of an event (tournament or
   * `spingo:<tableId>`); an entry WITHOUT it (a cash / private / club / quick
   * table hand) is never served its seed (index.ts fairnessSeedIsPrivate). The
   * seed itself is still stored here (private).
   */
  holdForTournamentId?: string;
}

let fairnessRedisWarned = false;
function warnFairnessUnavailableOnce(reason: string): void {
  if (fairnessRedisWarned) return;
  fairnessRedisWarned = true;
  console.warn(`[redisStore] fairness buffer persistence disabled (${reason}) — in-process only, will be lost on restart`);
}

/**
 * Append a revealed commitment to the persistent rolling list for the
 * given table. Newest-first (LPUSH), capped via LTRIM at `keep` entries
 * (default FAIRNESS_LIST_CAP = 50; clamped to FAIRNESS_LIST_CAP..FAIRNESS_LIST_MAX
 * — index.ts passes FAIRNESS_LIST_MAX while the table's buffer holds a
 * qualifier's hands), with a 7-day TTL. Safe to call on Redis-less
 * instances — degrades to a one-time warning.
 */
export async function appendFairnessCommitment(tableId: string, entry: RevealedFairnessEntry, keep: number = FAIRNESS_LIST_CAP): Promise<void> {
  if (!isRedisReady() || !client) {
    warnFairnessUnavailableOnce(process.env.REDIS_URL ? 'redis not ready' : 'no REDIS_URL');
    return;
  }
  try {
    const key = FAIRNESS_KEY_PREFIX + tableId;
    const json = JSON.stringify(entry);
    const cap = Number.isInteger(keep) ? Math.min(FAIRNESS_LIST_MAX, Math.max(FAIRNESS_LIST_CAP, keep)) : FAIRNESS_LIST_CAP;
    // Pipeline so all three commands ship in one round-trip and the
    // cap+TTL are guaranteed to apply alongside the push.
    const multi = client.multi();
    multi.lPush(key, json);
    multi.lTrim(key, 0, cap - 1);
    multi.expire(key, FAIRNESS_KEY_TTL_SECONDS);
    await multi.exec();
  } catch (err) {
    console.warn(`[redisStore] appendFairnessCommitment failed for ${tableId}:`, (err as Error)?.message);
  }
}

/**
 * Load the persisted fairness buffer for one table. Returns newest-first
 * (matching the in-process Map shape); up to FAIRNESS_LIST_MAX entries (a
 * qualifier table's event hands — 2026-10-24 review fix-up; every other
 * table's list holds at most 50). index.ts trims it with its own rule
 * (restoreFairnessBuffer). Empty array if Redis is down or the key doesn't exist.
 */
export async function loadFairnessBuffer(tableId: string): Promise<RevealedFairnessEntry[]> {
  if (!isRedisReady() || !client) return [];
  try {
    const raw = await client.lRange(FAIRNESS_KEY_PREFIX + tableId, 0, FAIRNESS_LIST_MAX - 1);
    const out: RevealedFairnessEntry[] = [];
    for (const item of raw) {
      try {
        const parsed = JSON.parse(item);
        if (parsed && typeof parsed.handNumber === 'number' && typeof parsed.seed === 'string' && typeof parsed.hash === 'string') {
          out.push(parsed as RevealedFairnessEntry);
        }
      } catch {
        // skip corrupt entry
      }
    }
    return out;
  } catch (err) {
    console.warn(`[redisStore] loadFairnessBuffer failed for ${tableId}:`, (err as Error)?.message);
    return [];
  }
}

/**
 * Scan every poker:fairness:* key and return per-table buffers.
 * Called on startup after connectRedis() to rehydrate the in-process
 * `revealedCommitmentsByTable` Map.
 */
export async function scanFairnessBuffers(): Promise<Array<{ tableId: string; entries: RevealedFairnessEntry[] }>> {
  if (!isRedisReady() || !client) return [];
  const results: Array<{ tableId: string; entries: RevealedFairnessEntry[] }> = [];
  try {
    for await (const key of client.scanIterator({ MATCH: FAIRNESS_KEY_PREFIX + '*', COUNT: 100 })) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        const tableId = (k as string).slice(FAIRNESS_KEY_PREFIX.length);
        const entries = await loadFairnessBuffer(tableId);
        if (entries.length > 0) results.push({ tableId, entries });
      }
    }
  } catch (err) {
    console.warn('[redisStore] scanFairnessBuffers failed:', (err as Error)?.message);
  }
  return results;
}

// ── 2026-11-26 lobby-lists review fix (finding 1) — kept finished tournament
// rosters (src/game/lobbyLists.ts FinishedStandingsStore) survive a restart.
// One STRING per tournament (`poker:finishedStandings:<tournamentId>`, the
// serialized roster: public names, places, the card, the qualifier tag and the
// entrants' account keys — read only by this server, never served raw), TTL =
// what is left of the 25 h keep window, so nothing outlives it. index.ts reads
// them back at boot (scanFinishedStandings -> parseFinishedStandings ->
// tournamentManager.restoreFinishedStandings). Redis-less: no-op (memory only).

const FINISHED_STANDINGS_KEY_PREFIX = 'poker:finishedStandings:';
/** At most this many kept rosters are read back at boot (the store keeps at most 200; the rest of a flood just expires). */
export const FINISHED_STANDINGS_SCAN_MAX = 1000;

/** Write one kept roster for `ttlSeconds`. Resolves true when written, false when Redis is not configured / ready; REJECTS on a Redis error (the store counts it). */
export async function saveFinishedStandings(tournamentId: string, json: string, ttlSeconds: number): Promise<boolean> {
  if (!isRedisReady() || !client) return false;
  const ttl = Math.max(1, Math.ceil(Number(ttlSeconds) || 0));
  await client.set(FINISHED_STANDINGS_KEY_PREFIX + tournamentId, json, { EX: ttl });
  return true;
}

/** Remove one kept roster (the store's size bound pushed it out). Resolves false without Redis; rejects on a Redis error. */
export async function deleteFinishedStandings(tournamentId: string): Promise<boolean> {
  if (!isRedisReady() || !client) return false;
  await client.del(FINISHED_STANDINGS_KEY_PREFIX + tournamentId);
  return true;
}

/** Every kept roster's text (at most FINISHED_STANDINGS_SCAN_MAX), for the boot restore. [] without Redis or on an error (logged). */
export async function scanFinishedStandings(): Promise<string[]> {
  if (!isRedisReady() || !client) return [];
  const out: string[] = [];
  try {
    for await (const key of client.scanIterator({ MATCH: FINISHED_STANDINGS_KEY_PREFIX + '*', COUNT: 100 })) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        if (out.length >= FINISHED_STANDINGS_SCAN_MAX) return out;
        const v = await client.get(k as string);
        if (typeof v === 'string' && v) out.push(v);
      }
    }
  } catch (err) {
    console.warn('[redisStore] scanFinishedStandings failed:', (err as Error)?.message);
  }
  return out;
}
