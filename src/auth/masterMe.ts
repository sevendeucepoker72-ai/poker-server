/**
 * 2026-11-26 (players/profiles build, contract R-8; ON-2 / PRIV-4 / ON-7) - the ONE
 * fetch of the master account record for poker-server.
 *
 * `GET {MASTER_API_URL}/users/:masterUserId/me` with `X-Auth-Server-Key:
 * AUTH_SERVER_BYPASS_KEY` answers the master's SERVICE shape (public-safe:
 * id, username, firstName, lastName, roles, archived, VIP fields, and from the
 * API's names batch `displayName`). Three readers share it:
 *   - the .online admin decision (auth/onlineAdmin.ts): `roles` + `archived`;
 *   - masterStillAdmin (the broadcast re-check): the same rule;
 *   - the website name follow (auth/onlineNames.ts): `displayName`,
 *     `firstName`, `lastName`.
 * The fold branch keeps its own `fetchMasterArchived` (masterMergeFold.ts).
 *
 * Rules: 4 s timeout; definitive answers (roles listed, or archived) cached 60 s;
 * failures (null) and records with no / EMPTY roles 10 s; at most 500 entries;
 * concurrent asks for one id share one request; null on a non-200, a network
 * error, a timeout, a body that is not an object, or no bypass key (the call
 * would 401 under REQUIRE_AUTH_ENFORCE=1). Never throws. Never logs
 * the body (it is a person's record).
 */

export type MasterMeAnswer = Record<string, any>;

export interface MasterMeStats {
  fetched: number;
  cacheHits: number;
  failed: number;
  noKey: number;
  joined: number;
}

export interface MasterMeClient {
  /** The master's service-shape record for `masterUserId`, or null (could not tell). */
  fetch(masterUserId: string): Promise<MasterMeAnswer | null>;
  /** Store an answer another caller already fetched (authWithTicket / the waitlist link hold /me). */
  seed(masterUserId: string, me: unknown): void;
  /** Drop one cached answer. */
  forget(masterUserId: string): void;
  stats(): MasterMeStats & { cached: number };
}

export interface MasterMeOptions {
  baseUrl?: () => string;
  bypassKey?: () => string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  answerTtlMs?: number;
  nullTtlMs?: number;
  maxEntries?: number;
}

export const MASTER_ME_ANSWER_TTL_MS = 60_000;
export const MASTER_ME_NULL_TTL_MS = 10_000;
export const MASTER_ME_MAX_ENTRIES = 500;
export const DEFAULT_MASTER_API_URL = 'https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api';

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Cache key: the canonical (lower-case, hyphenated) spelling of a uuid, else the trimmed string. */
export function masterMeKey(masterUserId: unknown): string {
  const s = String(masterUserId ?? '').trim();
  if (!UUID_RE.test(s)) return s;
  const h = s.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Review fix (2026-11-26, S1; contract auth C7.1: "admin_check_unavailable is not cached
 * longer than 10 s"): a record counts as a DEFINITIVE answer - kept the full 60 s - only when
 * it says `archived: true` or lists at least one role. A record with no roles (missing or
 * EMPTY) is what the master's best-effort roles query returns when it fails (users.js getUserMe
 * public-safe path: `catch (e) { best-effort }` -> roles []); the admin decision maps it to
 * admin_check_unavailable (Pattern C), so it is kept only the failure TTL and asked again soon.
 */
export function isDefinitiveMasterMe(me: MasterMeAnswer | null | undefined): boolean {
  if (!me) return false;
  if (me.archived === true) return true;
  return Array.isArray(me.roles) && me.roles.length > 0;
}

function asRecord(body: unknown): MasterMeAnswer | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, any>;
  const user = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b;
  return user && typeof user === 'object' ? user : null;
}

export function createMasterMeClient(opts: MasterMeOptions = {}): MasterMeClient {
  const baseUrl = opts.baseUrl || (() => process.env.MASTER_API_URL || DEFAULT_MASTER_API_URL);
  const bypassKey = opts.bypassKey || (() => process.env.AUTH_SERVER_BYPASS_KEY || '');
  const now = opts.now || Date.now;
  const answerTtl = opts.answerTtlMs ?? MASTER_ME_ANSWER_TTL_MS;
  const nullTtl = opts.nullTtlMs ?? MASTER_ME_NULL_TTL_MS;
  const maxEntries = opts.maxEntries ?? MASTER_ME_MAX_ENTRIES;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const cache = new Map<string, { at: number; me: MasterMeAnswer | null }>();
  const inflight = new Map<string, Promise<MasterMeAnswer | null>>();
  const st: MasterMeStats = { fetched: 0, cacheHits: 0, failed: 0, noKey: 0, joined: 0 };

  const put = (key: string, me: MasterMeAnswer | null) => {
    cache.delete(key);
    cache.set(key, { at: now(), me });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const fetchOnce = async (key: string): Promise<MasterMeAnswer | null> => {
    const k = bypassKey();
    if (!k) { st.noKey++; return null; }
    const doFetch = opts.fetchImpl || fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const base = String(baseUrl() || '').replace(/\/+$/, '');
      const r = await doFetch(`${base}/users/${encodeURIComponent(key)}/me`, {
        headers: { 'X-Auth-Server-Key': k },
        signal: ac.signal,
      });
      if (!r || !r.ok) { st.failed++; return null; }
      const body = await r.json().catch(() => null);
      const me = asRecord(body);
      if (!me) { st.failed++; return null; }
      st.fetched++;
      return me;
    } catch {
      st.failed++;
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async fetch(masterUserId: string) {
      const key = masterMeKey(masterUserId);
      if (!key) return null;
      const hit = cache.get(key);
      if (hit) {
        // A failure (null) or a record with no roles: the 10 s TTL (isDefinitiveMasterMe).
        const ttl = isDefinitiveMasterMe(hit.me) ? answerTtl : nullTtl;
        if (now() - hit.at < ttl) { st.cacheHits++; return hit.me; }
        cache.delete(key);
      }
      const running = inflight.get(key);
      if (running) { st.joined++; return running; }
      const p = (async () => {
        try {
          const me = await fetchOnce(key);
          put(key, me);
          return me;
        } catch {
          return null;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
      return p;
    },
    seed(masterUserId: string, me: unknown) {
      const key = masterMeKey(masterUserId);
      const rec = asRecord(me);
      if (key && rec) put(key, rec);
    },
    forget(masterUserId: string) {
      cache.delete(masterMeKey(masterUserId));
    },
    stats() {
      return { ...st, cached: cache.size };
    },
  };
}

/** The process-wide client (env: MASTER_API_URL, AUTH_SERVER_BYPASS_KEY). */
export const masterMe: MasterMeClient = createMasterMeClient();

/** R-8 name: the master's service-shape record, or null. Never throws. */
export function fetchMasterMe(masterUserId: string): Promise<MasterMeAnswer | null> {
  return masterMe.fetch(masterUserId);
}
