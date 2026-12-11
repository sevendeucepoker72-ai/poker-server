/**
 * 2026-12-11 (player discipline step 7, "Report a player" on .online; P7-SPEC section 6).
 *
 * A signed-in .online player reports another player they were at a table with. poker-server
 * checks who both people are and that they were really together, attaches the REPORTED
 * player's last chat lines (memory only, social/tableChatRing.ts), and relays ONE report to the
 * master API (`POST /discipline/reports/internal`, X-Internal-Token = INTERNAL_NOTIFY_TOKEN).
 * The master stores it in `discipline_reports` for the office's To review tab. Nothing is ever
 * sent to the reported player, no text / SMS / push goes anywhere, and nothing is penalised
 * automatically (R17).
 *
 * Pure: every outside effect (sessions, the database, the master, the clock, logging) is an
 * injected dependency, so Jest drives it with fakes. index.ts wires the real ones.
 *
 * Switch: ONLINE_REPORTS_ENABLED, only the exact value '1' turns it on (read on every call).
 * Off: getReportConfig answers enabled:false (poker-3d hides every report entry) and
 * reportPlayer answers `reports_off`. The chat ring keeps recording either way.
 *
 * Logs: one `[report-player]` line per handled attempt (past the burst limit) with the event,
 * code, status and table kind only. No ids except an 8-character prefix of the reporter's
 * master id on a relay failure. Never the report text, a chat line or a name.
 */
import { avatarRefOf } from './avatarRef';
import type { ChatRingLine } from './tableChatRing';

// ── Player-facing sentences (copied byte-for-byte from P7-SPEC section 2 / 6; owner approves
//    them before the switch is turned on) ─────────────────────────────────────────────────
export const REPORT_RETRY = 'Your report did not go through. Try again in a minute.';
export const REPORT_THANKS =
  'Thanks. Your report went to the American Pub Poker™ office. The player will not be told who reported them. We may not be able to tell you what we decide.';
export const REPORT_DUPLICATE = 'You already reported this player for this game. The office has your report.';
export const REPORT_LIMIT = 'You can send 5 reports a day. Try again tomorrow.';
export const REPORT_SIGN_IN = 'Sign in to report a player.';
export const REPORT_NOT_TOGETHER = 'You can report only a player you were at a table with in the last 7 days.';
export const REPORT_SELF = "You can't report yourself.";
export const REPORT_NOT_FOUND = "We couldn't find that player.";
export const REPORT_WAIT = 'Please wait a moment, then try again.';
export const REPORT_OFF = 'Reports are not available right now.';
/** Section 2 `invalid_body`. */
export const REPORT_INVALID = "We couldn't read that report.";
/** Section 2 `text_required`. */
export const REPORT_TEXT_REQUIRED = 'Tell us what happened.';
/** Section 2 `text_too_long`. */
export const REPORT_TEXT_TOO_LONG = 'Please keep it to 1,000 characters.';

export const REPORT_TEXT_MAX = 1000;
/** Advisory per-account limit of successful relays per rolling 24 hours (the master is authoritative). */
export const REPORT_DAILY_LIMIT = 5;
/** Burst limit: attempts per account per minute. */
export const REPORT_BURST_MAX = 3;
export const REPORT_BURST_WINDOW_MS = 60_000;
export const REPORT_DAILY_WINDOW_MS = 24 * 60 * 60_000;
/** The reported player's chat lines attached at most. */
export const REPORT_CHAT_LINES = 10;
export const REPORT_CHAT_LINE_MAX = 200;
/** Master timeouts / caches (P7-SPEC section 6). */
export const REPORT_RELAY_TIMEOUT_MS = 6000;
export const CONDUCT_FETCH_TIMEOUT_MS = 4000;
export const CONDUCT_CACHE_MS = 10 * 60_000;
export const CONDUCT_FAIL_CACHE_MS = 60_000;
/** The Code section .online never offers (6 "The venue" is about bars and bar staff). */
export const ONLINE_EXCLUDED_SECTION = '6';
export const DEFAULT_MASTER_API_URL = 'https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api';

const PUBLIC_ID_RE = /^p[0-9a-f]{15}$/;

/** Every refusal code -> the sentence the player sees. */
export const REPORT_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  reports_off: REPORT_OFF,
  sign_in_required: REPORT_SIGN_IN,
  report_in_progress: REPORT_WAIT,
  too_fast: REPORT_WAIT,
  invalid_body: REPORT_INVALID,
  text_required: REPORT_TEXT_REQUIRED,
  text_too_long: REPORT_TEXT_TOO_LONG,
  player_not_found: REPORT_NOT_FOUND,
  cannot_report_self: REPORT_SELF,
  not_together: REPORT_NOT_TOGETHER,
  report_limit: REPORT_LIMIT,
  relay_failed: REPORT_RETRY,
  server_error: REPORT_RETRY,
});

/** ONLINE_REPORTS_ENABLED: only the exact value '1' is on. */
export function onlineReportsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONLINE_REPORTS_ENABLED === '1';
}

// ── Code of Conduct sections ─────────────────────────────────────────────────

export interface ReportSection {
  code: string;
  heading: string;
}

/**
 * The report sections from a master `GET /conduct/current` body
 * (`{success:true, data:{version, title, ..., rules:[{code, section, heading, item, serious}]}}`):
 * the distinct `section` / `heading` pairs in rules order (the first heading of a section
 * wins), WITHOUT section '6'. Anything else (a 404 `no_published_conduct` body, another shape,
 * no usable section) gives null = unknown.
 */
export function sectionsFromConduct(body: unknown): ReportSection[] | null {
  const b = body as { success?: unknown; data?: { rules?: unknown } } | null;
  if (!b || typeof b !== 'object' || b.success !== true || !b.data || typeof b.data !== 'object') return null;
  const rules = (b.data as { rules?: unknown }).rules;
  if (!Array.isArray(rules)) return null;
  const out: ReportSection[] = [];
  const seen = new Set<string>();
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue;
    const rawSection = (r as { section?: unknown }).section;
    const rawHeading = (r as { heading?: unknown }).heading;
    const code = typeof rawSection === 'string' ? rawSection.trim()
      : (typeof rawSection === 'number' && Number.isInteger(rawSection) ? String(rawSection) : '');
    const heading = typeof rawHeading === 'string' ? rawHeading.trim() : '';
    if (!code || code.length > 8 || !heading || heading.length > 120) continue;
    if (seen.has(code)) continue;
    seen.add(code);
    if (code === ONLINE_EXCLUDED_SECTION) continue;
    out.push({ code, heading });
  }
  return out.length ? out : null;
}

/** The minimal `fetch` shape used here (globalThis.fetch satisfies it). */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

const defaultFetch: FetchLike = (url, init) => globalThis.fetch(url, init as Parameters<typeof fetch>[1]);

export interface ConductSectionsDeps {
  fetchFn?: FetchLike;
  baseUrl?: () => string;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  failTtlMs?: number;
}

export interface ConductSectionsCache {
  /** The cached sections, fetching when stale; null = unknown (a failure, cached 60 s). Never throws. */
  get(): Promise<ReportSection[] | null>;
  /** Forget the cache (tests). */
  clear(): void;
}

/**
 * The master's published Code sections, fetched from the PUBLIC `GET /conduct/current` (no
 * auth; 4 s timeout), cached 10 minutes; a failure is cached 60 s. One fetch at a time.
 */
export function createConductSections(deps: ConductSectionsDeps = {}): ConductSectionsCache {
  const fetchFn = deps.fetchFn || defaultFetch;
  const baseUrl = deps.baseUrl || (() => process.env.MASTER_API_URL || DEFAULT_MASTER_API_URL);
  const now = deps.now || (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? CONDUCT_FETCH_TIMEOUT_MS;
  const ttlMs = deps.ttlMs ?? CONDUCT_CACHE_MS;
  const failTtlMs = deps.failTtlMs ?? CONDUCT_FAIL_CACHE_MS;
  let cached: { value: ReportSection[] | null; until: number } | null = null;
  let inFlight: Promise<ReportSection[] | null> | null = null;

  const fetchOnce = async (): Promise<ReportSection[] | null> => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${baseUrl()}/conduct/current`, { method: 'GET', signal: ac.signal });
      if (!res || res.status !== 200) return null;
      let body: unknown = null;
      try { body = await res.json(); } catch { body = null; }
      return sectionsFromConduct(body);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async get() {
      if (cached && now() < cached.until) return cached.value;
      if (!inFlight) {
        inFlight = (async () => {
          let value: ReportSection[] | null = null;
          try { value = await fetchOnce(); } catch { value = null; }
          cached = { value, until: now() + (value ? ttlMs : failTtlMs) };
          return value;
        })().finally(() => { inFlight = null; });
      }
      return inFlight;
    },
    clear() {
      cached = null;
    },
  };
}

export interface ReportConfigFrame {
  enabled: boolean;
  sections: ReportSection[];
  textMax: number;
}

/**
 * `getReportConfig` -> `reportConfigResult {enabled, sections, textMax}`. enabled = the switch
 * is on AND the socket is signed in with an account AND the sections are known. When off or
 * signed out the master is never asked.
 */
export function createReportConfig(deps: { enabled: () => boolean; sections: () => Promise<ReportSection[] | null> }) {
  const off: ReportConfigFrame = { enabled: false, sections: [], textMax: REPORT_TEXT_MAX };
  return async (ctx: { signedIn: boolean }): Promise<ReportConfigFrame> => {
    try {
      if (!deps.enabled() || !ctx || !ctx.signedIn) return { ...off, sections: [] };
      const sections = await deps.sections();
      if (!sections || sections.length === 0) return { ...off, sections: [] };
      return { enabled: true, sections: sections.map((s) => ({ code: s.code, heading: s.heading })), textMax: REPORT_TEXT_MAX };
    } catch {
      return { ...off, sections: [] };
    }
  };
}

// ── Payload ──────────────────────────────────────────────────────────────────

/** Control characters except the line feed, removed from report text (P7-SPEC section 2 "Text"). */
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_LF = /[\u0000-\u0009\u000B-\u001F\u007F]/g;

/** Remove control characters except `\n`, then trim. Non-strings give ''. */
export function cleanReportText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_EXCEPT_LF, '').trim();
}

export interface ReportPayload {
  publicId: string;
  tableId: string;
  /** The client's hint only; the server-known value goes to the master. */
  tournamentId: string | null;
  /** The client's hint only (prefers that stored hand); the server-known value goes to the master. */
  handNumber: number | null;
  ruleCode: string;
  text: string;
  requestId?: string;
}

export type ValidateResult = { ok: true; value: ReportPayload } | { ok: false; code: string };

/**
 * `reportPlayer {publicId, tableId, tournamentId?, handNumber?, ruleCode, text, requestId?}`:
 * publicId `^p[0-9a-f]{15}$`, tableId a string of 1-64, tournamentId an optional string up to
 * 64, handNumber an optional integer >= 0, ruleCode one of the config sections (so '6' is
 * refused), text cleaned and trimmed to 1-1000. Codes: invalid_body / text_required /
 * text_too_long.
 */
export function validateReportPayload(data: unknown, sections: ReportSection[] | null | undefined): ValidateResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, code: 'invalid_body' };
  const d = data as Record<string, unknown>;
  if (typeof d.publicId !== 'string' || !PUBLIC_ID_RE.test(d.publicId)) return { ok: false, code: 'invalid_body' };
  if (typeof d.tableId !== 'string' || d.tableId.length < 1 || d.tableId.length > 64) return { ok: false, code: 'invalid_body' };
  let tournamentId: string | null = null;
  if (d.tournamentId !== undefined && d.tournamentId !== null && d.tournamentId !== '') {
    if (typeof d.tournamentId !== 'string' || d.tournamentId.length > 64) return { ok: false, code: 'invalid_body' };
    tournamentId = d.tournamentId;
  }
  let handNumber: number | null = null;
  if (d.handNumber !== undefined && d.handNumber !== null) {
    if (typeof d.handNumber !== 'number' || !Number.isInteger(d.handNumber) || d.handNumber < 0) return { ok: false, code: 'invalid_body' };
    handNumber = d.handNumber;
  }
  const codes = new Set((sections || []).map((s) => s.code));
  if (typeof d.ruleCode !== 'string' || !codes.has(d.ruleCode)) return { ok: false, code: 'invalid_body' };
  const text = cleanReportText(d.text);
  if (!text) return { ok: false, code: 'text_required' };
  if (text.length > REPORT_TEXT_MAX) return { ok: false, code: 'text_too_long' };
  const requestId = typeof d.requestId === 'string' && d.requestId ? d.requestId.slice(0, 64) : undefined;
  return {
    ok: true,
    value: { publicId: d.publicId, tableId: d.tableId, tournamentId, handNumber, ruleCode: d.ruleCode, text, ...(requestId ? { requestId } : {}) },
  };
}

// ── Limits ───────────────────────────────────────────────────────────────────

export interface RollingCounter {
  /** Events for `key` inside the window ending `now`. */
  count(key: string, now?: number): number;
  /** Record one event for `key` at `now`. */
  add(key: string, now?: number): void;
  /** Keys tracked (tests). */
  size(): number;
}

/**
 * A rolling-window event counter (the advisory "5 reports a day" per account). Memory is
 * bounded like createWindowRateLimiter: expired keys are pruned past `maxKeys`, and if every
 * key is still live the map is reset (a limiter must never become a leak; the master is the
 * authoritative limit).
 */
export function createRollingCounter(windowMs: number = REPORT_DAILY_WINDOW_MS, maxKeys = 10_000): RollingCounter {
  const events = new Map<string, number[]>();
  const live = (key: string, now: number): number[] => {
    const list = (events.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length) events.set(key, list);
    else events.delete(key);
    return list;
  };
  return {
    count(key, now = Date.now()) {
      return live(key, now).length;
    },
    add(key, now = Date.now()) {
      const list = live(key, now);
      if (!events.has(key) && events.size >= maxKeys) {
        for (const k of [...events.keys()]) live(k, now);
        if (events.size >= maxKeys) events.clear();
      }
      list.push(now);
      events.set(key, list);
    },
    size: () => events.size,
  };
}

// ── Seen together (stored hand records) ──────────────────────────────────────

export interface TogetherFacts {
  tableKind: string | null;
  tournamentId: string | null;
  handNumber: number | null;
}

/**
 * The reporter's own stored hand copies (user_hand_history, at most 100 kept per account) from
 * the last 7 days at that table that include the subject's public id; the hand the client named
 * first (P7-SPEC section 6 step 9).
 */
export const STORED_TOGETHER_SQL = `SELECT data->>'handNumber' AS hand_number, data->>'tableKind' AS table_kind, data->>'tournamentId' AS tournament_id
  FROM user_hand_history
 WHERE user_id = $1 AND created_at > NOW() - INTERVAL '7 days'
   AND data->>'tableId' = $2 AND data->'players' @> $3::jsonb
 ORDER BY (data->>'handNumber' = $4::text) DESC NULLS LAST, created_at DESC
 LIMIT 1`;

export type QueryFn = (text: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

const shortTextOrNull = (v: unknown): string | null => (typeof v === 'string' && v && v.length <= 64 ? v : null);
const handNumberOrNull = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v !== 'string' || !/^\d{1,12}$/.test(v)) return null;
  return Number(v);
};

/** storedTogether through a query function. Throws on a database error (the caller answers retry). */
export function createStoredTogether(query: QueryFn) {
  return async (reporterLocal: number, tableId: string, subjectPublicId: string, handHint: number | null): Promise<TogetherFacts | null> => {
    const { rows } = await query(STORED_TOGETHER_SQL, [
      reporterLocal, tableId, JSON.stringify([{ publicId: subjectPublicId }]), handHint == null ? null : String(handHint),
    ]);
    const r = rows && rows[0];
    if (!r) return null;
    return { tableKind: shortTextOrNull(r.table_kind), tournamentId: shortTextOrNull(r.tournament_id), handNumber: handNumberOrNull(r.hand_number) };
  };
}

// ── The relay to the master ──────────────────────────────────────────────────

/** The body of `POST /discipline/reports/internal` (P7-SPEC section 2.4 = section 6 step 12). */
export interface RelayBody {
  reporterMasterId: string;
  subjectMasterId: string | null;
  subjectPublicId: string;
  subjectName: string | null;
  ruleCode: string;
  text: string;
  onlineRef: {
    tableId: string;
    tableKind: string | null;
    tournamentId: string | null;
    handNumber: number | null;
    handSource: 'record' | 'live';
  };
  chat: Array<{ at: string; text: string }>;
}

/** What the master answered: an HTTP status (0 = never answered) and its refusal `code`. */
export interface RelayOutcome {
  status: number;
  code: string | null;
}

export interface MasterRelayDeps {
  fetchFn?: FetchLike;
  baseUrl?: () => string;
  token?: () => string;
  timeoutMs?: number;
}

/**
 * The relay (the consumeQualifierCreditOnMaster template): `POST ${MASTER_API_URL}/discipline/reports/internal`
 * with `Content-Type: application/json`, `X-Internal-Token: INTERNAL_NOTIFY_TOKEN` and a 6000 ms
 * AbortController. No token configured = nothing is sent (`no_token`: fail closed). The refusal
 * code is read from the JSON body's `code` (codedResponse); a body that does not parse = null.
 * Never throws.
 */
export function createMasterRelay(deps: MasterRelayDeps = {}) {
  const fetchFn = deps.fetchFn || defaultFetch;
  const baseUrl = deps.baseUrl || (() => process.env.MASTER_API_URL || DEFAULT_MASTER_API_URL);
  const token = deps.token || (() => process.env.INTERNAL_NOTIFY_TOKEN || '');
  const timeoutMs = deps.timeoutMs ?? REPORT_RELAY_TIMEOUT_MS;
  return async (body: RelayBody): Promise<RelayOutcome> => {
    const tok = String(token() || '');
    if (!tok.trim()) return { status: 0, code: 'no_token' };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${baseUrl()}/discipline/reports/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': tok },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const status = Number(res && res.status) || 0;
      if (status === 202) return { status, code: null };
      let parsed: unknown = null;
      try { parsed = await res.json(); } catch { parsed = null; }
      const code = parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string'
        ? String((parsed as { code: string }).code).slice(0, 64) : null;
      return { status, code };
    } catch (e: unknown) {
      return { status: 0, code: (e as { name?: string })?.name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ── The handler ──────────────────────────────────────────────────────────────

export interface ReportResult {
  ok: boolean;
  code?: string;
  message: string;
  duplicate?: boolean;
}

export interface ReportSocketCtx {
  socketId: string;
  socket: unknown;
}

export interface ReportPlayerDeps {
  /** ONLINE_REPORTS_ENABLED === '1', read on every call. */
  enabled: () => boolean;
  /** The cached .online sections (no '6'); null = unknown. */
  sections: () => Promise<ReportSection[] | null>;
  /** The LOCAL account id signed in on that socket, or null. */
  localUserIdOf: (socketId: string) => number | null | undefined;
  /** The reporter's MASTER id (index.ts resolveMasterId), or null. */
  masterIdOf: (socket: unknown) => Promise<string | null | undefined>;
  userIdForPublicId: (publicId: string) => Promise<number | null>;
  masterIdsFor: (userIds: number[]) => Promise<Map<number, string>>;
  /** The reporter is seated at that table now AND the subject holds a seat there; else null. */
  liveTogether: (tableId: string, reporterLocal: number, subjectLocal: number, socketId: string) => TogetherFacts | null | Promise<TogetherFacts | null>;
  /** One of the reporter's own stored hands from the last 7 days at that table includes the subject; else null. */
  storedTogether: (reporterLocal: number, tableId: string, subjectPublicId: string, handHint: number | null) => Promise<TogetherFacts | null>;
  /** The SUBJECT's lines at that table (the ring), newest last. */
  chatLines: (tableId: string, subjectLocal: number) => ChatRingLine[];
  relay: (body: RelayBody) => Promise<RelayOutcome>;
  /** The subject's PUBLIC name (index.ts publicNameForUser: what other players already see). */
  publicNameOf: (localId: number) => Promise<string>;
  burstLimiter: { hit(key: string, now?: number): boolean };
  dailyCounter: RollingCounter;
  now: () => number;
  log: (line: string) => void;
}

const refusal = (code: string): ReportResult => ({ ok: false, code, message: REPORT_MESSAGES[code] || REPORT_RETRY });

/**
 * `createReportPlayer(deps)` -> `handle(socketCtx, data)`: a Promise of
 * `{ok, code?, message, duplicate?}`. Never throws; never sends anything to anyone but the
 * master. Flow (P7-SPEC section 6): switch, signed in, one report in flight per socket, burst
 * limit (3 a minute per account, every attempt), validate, reporter master id, subject local
 * id (listable accounts only), self, subject master id, seen together (live seat, else a stored
 * hand), daily limit (advisory), the subject's chat lines, relay.
 */
export function createReportPlayer(deps: ReportPlayerDeps) {
  const inFlight = new Set<string>();

  const logLine = (fields: { event: string; code: string | null; status: number | null; tableKind: string | null; reporter?: string | null }) => {
    try {
      deps.log(`[report-player] ${JSON.stringify(fields)}`);
    } catch { /* logging never affects the answer */ }
  };

  return async function handle(socketCtx: ReportSocketCtx, data: unknown): Promise<ReportResult> {
    // 1. The switch.
    try {
      if (!deps.enabled()) return refusal('reports_off');
    } catch {
      return refusal('reports_off');
    }
    // 2. A signed-in account on this socket.
    const socketId = String(socketCtx && socketCtx.socketId || '');
    let reporterLocal: number | null = null;
    try {
      const id = Number(deps.localUserIdOf(socketId));
      reporterLocal = Number.isInteger(id) && id > 0 ? id : null;
    } catch {
      reporterLocal = null;
    }
    if (!socketId || reporterLocal === null) return refusal('sign_in_required');
    // 3. One report in flight per socket.
    if (inFlight.has(socketId)) return refusal('report_in_progress');
    inFlight.add(socketId);
    let tableKind: string | null = null;
    try {
      // 4. Burst limit, over all attempts.
      if (!deps.burstLimiter.hit(`local:${reporterLocal}`, deps.now())) return refusal('too_fast');

      const refuse = (code: string, status: number | null = null): ReportResult => {
        logLine({ event: 'report_refused', code, status, tableKind });
        return refusal(code);
      };

      // 5. Validate against the cached .online sections.
      const sections = await deps.sections();
      if (!sections || sections.length === 0) return refuse('reports_off');
      const v = validateReportPayload(data, sections);
      if (!v.ok) return refuse(v.code);
      const p = v.value;

      // 6. The reporter's master id.
      const reporterMaster = avatarRefOf(await deps.masterIdOf(socketCtx.socket));
      if (!reporterMaster) return refuse('sign_in_required');

      // 7. The subject's local account (listable accounts only).
      const subjectLocalRaw = await deps.userIdForPublicId(p.publicId);
      const subjectLocal = Number(subjectLocalRaw);
      if (subjectLocalRaw == null || !Number.isInteger(subjectLocal) || subjectLocal <= 0) return refuse('player_not_found');
      if (subjectLocal === reporterLocal) return refuse('cannot_report_self');

      // 8. The subject's master id, or null (no master link).
      let subjectMaster: string | null = null;
      const masters = await deps.masterIdsFor([subjectLocal]);
      subjectMaster = avatarRefOf(masters && typeof masters.get === 'function' ? masters.get(subjectLocal) : null);
      if (subjectMaster && subjectMaster === reporterMaster) return refuse('cannot_report_self');

      // 9. Seen together: at the table now, else in one of the reporter's stored hands.
      let facts: TogetherFacts | null = await deps.liveTogether(p.tableId, reporterLocal, subjectLocal, socketId);
      let handSource: 'live' | 'record' = 'live';
      if (!facts) {
        facts = await deps.storedTogether(reporterLocal, p.tableId, p.publicId, p.handNumber);
        handSource = 'record';
      }
      if (!facts) return refuse('not_together');
      tableKind = shortTextOrNull(facts.tableKind);

      // 10. Advisory daily limit (successful relays, rolling 24 h).
      if (deps.dailyCounter.count(`local:${reporterLocal}`, deps.now()) >= REPORT_DAILY_LIMIT) return refuse('report_limit');

      // 11. ONLY the reported player's chat lines at that table.
      let chat: Array<{ at: string; text: string }> = [];
      try {
        chat = (deps.chatLines(p.tableId, subjectLocal) || [])
          .filter((l) => l && typeof l.text === 'string' && Number.isFinite(l.at))
          .slice(-REPORT_CHAT_LINES)
          .map((l) => ({ at: new Date(l.at).toISOString(), text: l.text.slice(0, REPORT_CHAT_LINE_MAX) }));
      } catch {
        chat = [];
      }

      // 12. Relay.
      let subjectName: string | null = null;
      if (!subjectMaster) {
        try {
          const name = await deps.publicNameOf(subjectLocal);
          subjectName = typeof name === 'string' && name ? name.slice(0, 200) : null;
        } catch {
          subjectName = null;
        }
      }
      const body: RelayBody = {
        reporterMasterId: reporterMaster,
        subjectMasterId: subjectMaster,
        subjectPublicId: p.publicId,
        subjectName,
        ruleCode: p.ruleCode,
        text: p.text,
        onlineRef: {
          tableId: p.tableId,
          tableKind,
          tournamentId: shortTextOrNull(facts.tournamentId),
          handNumber: handNumberOrNull(facts.handNumber),
          handSource,
        },
        chat,
      };
      let outcome: RelayOutcome;
      try {
        outcome = await deps.relay(body);
      } catch {
        outcome = { status: 0, code: 'network' };
      }
      // 13. The answer, and one log line.
      if (outcome.status === 202) {
        deps.dailyCounter.add(`local:${reporterLocal}`, deps.now());
        logLine({ event: 'report_relayed', code: null, status: 202, tableKind });
        return { ok: true, message: REPORT_THANKS };
      }
      if (outcome.status === 409 && outcome.code === 'already_reported') {
        logLine({ event: 'report_refused', code: 'already_reported', status: 409, tableKind });
        return { ok: true, duplicate: true, message: REPORT_DUPLICATE };
      }
      if (outcome.status === 429 && outcome.code === 'report_limit') {
        logLine({ event: 'report_refused', code: 'report_limit', status: 429, tableKind });
        return refusal('report_limit');
      }
      // code: the master's refusal code, or timeout / network / no_token (never a sentence, never an id).
      logLine({
        event: 'report_relay_failed',
        code: outcome.code || 'relay_failed',
        status: outcome.status || null,
        tableKind,
        reporter: reporterMaster.slice(0, 8),
      });
      return refusal('relay_failed');
    } catch {
      logLine({ event: 'report_refused', code: 'server_error', status: null, tableKind });
      return refusal('server_error');
    } finally {
      inFlight.delete(socketId);
    }
  };
}
