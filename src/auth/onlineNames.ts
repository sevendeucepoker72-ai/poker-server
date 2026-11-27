/**
 * 2026-11-26 (players/profiles build, PRIV-4 + ON-7; owner DEC-2 (a); contract names C-16 / C-18,
 * reconciled by R-7 / R-8) - a linked .online account shows the WEBSITE's public name until the
 * player (or staff) picks a .online name, and that name follows the website.
 *
 * Before: oauthLogin / tokenLogin stored the auth-server `username` claim - the FULL legal name
 * ("John Smith") - as the .online display name of a new row, so every table, chat and the public
 * tables list showed it; the Play Online ticket door stored "John S." (and "John ." with no last
 * name). A website rename never reached .online (~168 linked rows still carry the full name).
 *
 * users.stats keys (TEXT JSON, written only through locked patches):
 *   displayNameSource  'website' | 'player' | 'staff'
 *   websiteName        the last website name applied
 *   displayNameBeforeBackfill  the value the one-time backfill replaced (its undo record)
 *
 * Sign-in sync (`createNameSync(...).sync`, run AFTER loginResult, never blocking a sign-in):
 *   1. source = stats.displayNameSource, else classifyLegacyName(row, me): 'website' when the
 *      stored name is one this server or the website produced (the untouched full claim name, the
 *      website's "First L.", the old ticket "First L." / "First .", "Player", empty, the login
 *      slug, a phone number, a mangled '?' name), else 'player'.
 *   2. 'player' / 'staff': stamp the source if missing; never rename.
 *   3. 'website': the website name (websiteNameFromMe) differs -> compare-and-set display_name +
 *      stats in ONE locked transaction (a concurrent setDisplayName wins), every live session of
 *      the account takes it and gets `profileNameUpdated {displayName, source:'website'}`.
 *      Website names are not uniqueness-checked (two real "Mike S." may both have it).
 *   Every write of steps 1-3 (the stamps too) is that locked compare-and-set, refused when the
 *   locked row's source is 'player' / 'staff' (review fix, S1).
 *   Only on the account's OWN row (stats.masterUserId = the signer; a fold-followed keeper row or
 *   a tombstone / claimed guest / banned row is never renamed). Kill switch
 *   ONLINE_NAME_FOLLOW_WEBSITE=0 (step 3 off). The follow never stores 'Player' (R-7).
 *
 * One-time backfill (ONLINE_NAME_BACKFILL = dry-run | apply | undo; unset = off): the linked rows
 * with no source whose name is (a) the untouched full claim name (2+ words) -> "First L.", or
 * (b) a stray "<word> ." -> the word when it passes the rule (else skipped `no_valid_name`), or
 * (c) the account's login slug -> "First L." of a real full claim name when one is stamped (else
 * skipped `no_valid_name`; the sign-in follow fixes it). Compare-and-set per row, undo record
 * kept. one_time_ops `online_public_names_2026_11`.
 */
import type { Pool, PoolClient } from 'pg';
import { parseStatsColumn } from './loginIdentity';
import {
  collapseName, isWhitelistDisplayName, toWhitelistDisplayName, publicNameFromParts, publicNameFromFullName,
  websiteNameFromMe, looksLikeLoginSlug, DISPLAY_NAME_FALLBACK, publicNameFromClaim,
} from './displayName';

export type NameSource = 'website' | 'player' | 'staff';
export const NAME_SOURCES: readonly NameSource[] = ['website', 'player', 'staff'];

export interface NameRow {
  id: number;
  display_name: string | null;
  stats: unknown;
  banned?: boolean | null;
}

const lc = (s: string | null | undefined) => collapseName(s ?? '').toLowerCase();

function canonicalMaster(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(s)) return s;
  return s.replace(/-/g, '').toLowerCase();
}

/** The stored source, or null when missing / unknown. */
export function storedNameSource(stats: unknown): NameSource | null {
  const v = parseStatsColumn(stats).displayNameSource;
  return typeof v === 'string' && (NAME_SOURCES as readonly string[]).includes(v) ? (v as NameSource) : null;
}

/**
 * A row with no recorded source: 'website' when its name is one a sign-in door or the website
 * produced (the player never chose it), else 'player'. Case-insensitive, whitespace-collapsed.
 *
 * Review fix (2026-11-26, S1; DEC-2 "login usernames are staff-only") - also 'website':
 *   - the account's LOGIN SLUG (stats.masterUsername, stamped by the ticket / waitlist doors,
 *     or the /me `username`): the old Play Online ticket and waitlist builders stored
 *     `masterUser.username` as the name when the master had no firstName;
 *   - a name with 7+ digits: the old ticket builder's phone fallback stored the phone number
 *     as the name; it fails the display rule, so others are shown 'Player' instead of it (DEC-2:
 *     a name that fails the rule shows "First L.", which the website follow then stores);
 *   - a name with a '?' (a mangled non-ASCII name): setDisplayName never accepted '?'.
 * Other names that fail today's rule (an international name chosen before the 2026-05-13 ASCII
 * rule) stay the player's (CLAUDE.md: existing non-conforming names are not auto-rewritten).
 */
export function classifyLegacyName(row: Pick<NameRow, 'display_name' | 'stats'>, me: unknown): 'website' | 'player' {
  const cur = lc(row.display_name);
  if (!cur) return 'website';
  if (/^\S+ \.$/.test(collapseName(row.display_name))) return 'website';   // the old ticket "First ." (no last name)
  if (cur === DISPLAY_NAME_FALLBACK.toLowerCase()) return 'website';
  if ((cur.match(/\d/g) || []).length >= 7 || cur.includes('?')) return 'website';   // a phone / a mangled name
  const stats = parseStatsColumn(row.stats);
  const m = (me && typeof me === 'object' ? me : {}) as Record<string, unknown>;
  const first = collapseName(m.firstName);
  const last = collapseName(m.lastName);
  const candidates = new Set<string>();
  const add = (v: string | null | undefined) => { const k = lc(v); if (k) candidates.add(k); };
  add(toWhitelistDisplayName(stats.masterDisplayName));                    // the untouched full claim name (OIDC door)
  add(typeof stats.masterDisplayName === 'string' ? stats.masterDisplayName : '');
  if (first) {
    const full = `${first} ${last}`.trim();
    add(toWhitelistDisplayName(full));                                     // the claim is "First Last"
    const ticket = `${m.firstName} ${(String(m.lastName || ''))[0] || ''}.`.trim();   // the old ticket builder, verbatim
    add(ticket);
    add(toWhitelistDisplayName(ticket));
  }
  add(publicNameFromParts(m.firstName, m.lastName, null));                 // the website's "First L."
  add(websiteNameFromMe(me));                                              // the current website name
  // The login slug the old ticket / waitlist builders stored (review fix, S1).
  for (const slug of [stats.masterUsername, m.username]) {
    if (typeof slug !== 'string') continue;
    add(slug);
    add(toWhitelistDisplayName(slug));
  }
  return candidates.has(cur) ? 'website' : 'player';
}

export type NameSyncOutcome =
  | 'synced' | 'unchanged' | 'stamped' | 'skipped_player' | 'skipped_staff' | 'fetch_failed'
  | 'skipped_row' | 'no_name' | 'follow_off' | 'raced' | 'error';

export interface NameSyncStats {
  synced: number;
  unchanged: number;
  skippedPlayer: number;
  skippedStaff: number;
  fetchFailed: number;
  skippedRow: number;
  noName: number;
  followOff: number;
  raced: number;
  errors: number;
}

/** Options of the locked compare-and-set (applyDisplayNameIfUnchanged). */
export interface NameCasOptions {
  /** ROLLBACK (resolve false) when the LOCKED row's stats.displayNameSource is one of these. */
  refuseSources?: readonly string[];
}

/** The sources a website write must never overwrite (a name the player or staff chose). */
export const CHOSEN_NAME_SOURCES: readonly NameSource[] = ['player', 'staff'];

export interface NameSyncDeps {
  /** fetchMasterMe (auth/masterMe.ts). */
  fetchMe: (masterUserId: string) => Promise<unknown | null>;
  readRow: (userId: number) => Promise<NameRow | null>;
  /**
   * Locked compare-and-set of display_name + a stats patch (applyDisplayNameIfUnchanged).
   * Review fix (S1): EVERY sync write goes through it with a source guard - the stamps too
   * (they were a plain stats patch, so a setDisplayName committing between the sync's read and
   * its stamp got its 'player' source overwritten with 'website', and the next sign-in then
   * replaced the chosen name).
   */
  applyName: (userId: number, oldName: string | null, newName: string | null, statsPatch: Record<string, string>, opts?: NameCasOptions) => Promise<boolean>;
  /** false = ONLINE_NAME_FOLLOW_WEBSITE=0. */
  followEnabled: () => boolean;
  /** Live sessions take the name + `profileNameUpdated`. */
  onRenamed: (userId: number, displayName: string) => void;
  log?: (line: string) => void;
}

export function createNameSync(deps: NameSyncDeps): { sync(userId: number, masterUserId: string): Promise<NameSyncOutcome>; stats(): NameSyncStats } {
  const log = deps.log || ((l: string) => console.log(l));
  const st: NameSyncStats = {
    synced: 0, unchanged: 0, skippedPlayer: 0, skippedStaff: 0, fetchFailed: 0, skippedRow: 0, noName: 0, followOff: 0, raced: 0, errors: 0,
  };
  const done = (o: NameSyncOutcome): NameSyncOutcome => {
    switch (o) {
      case 'synced': st.synced++; break;
      case 'unchanged': case 'stamped': st.unchanged++; break;
      case 'skipped_player': st.skippedPlayer++; break;
      case 'skipped_staff': st.skippedStaff++; break;
      case 'fetch_failed': st.fetchFailed++; break;
      case 'skipped_row': st.skippedRow++; break;
      case 'no_name': st.noName++; break;
      case 'follow_off': st.followOff++; break;
      case 'raced': st.raced++; break;
      default: st.errors++;
    }
    return o;
  };
  return {
    async sync(userId, masterUserId) {
      try {
        const row = await deps.readRow(userId);
        if (!row || row.banned) return done('skipped_row');
        const stats = parseStatsColumn(row.stats);
        if (stats.mergedInto != null || stats.claimedBy != null) return done('skipped_row');
        if (!masterUserId || canonicalMaster(stats.masterUserId) !== canonicalMaster(masterUserId)) return done('skipped_row');
        const stored = storedNameSource(stats);
        // A name the player or staff chose is never followed: no master call needed.
        if (stored === 'player') return done('skipped_player');
        if (stored === 'staff') return done('skipped_staff');
        const me = await deps.fetchMe(masterUserId);
        if (!me) return done('fetch_failed');
        if ((me as any).archived === true) return done('skipped_row');
        const cur = row.display_name ?? null;
        // No recorded source: a name the player typed himself is recorded as his and kept.
        // Locked: stamped only while the row still has NO source and the same name.
        if (!stored && classifyLegacyName(row, me) === 'player') {
          await deps.applyName(userId, cur, cur, { displayNameSource: 'player' }, { refuseSources: NAME_SOURCES });
          return done('skipped_player');
        }
        const next = websiteNameFromMe(me);
        if (!next) return done('no_name');
        if (!deps.followEnabled()) return done('follow_off');
        // The website stamp and the rename: locked, refused when the player / staff chose a
        // name since the read above (the name compare alone misses a re-save of the same name).
        const guard: NameCasOptions = { refuseSources: CHOSEN_NAME_SOURCES };
        if (next === cur) {
          if (stored !== 'website' || stats.websiteName !== next) {
            const stamped = await deps.applyName(userId, cur, cur, { displayNameSource: 'website', websiteName: next }, guard);
            return done(stamped ? 'stamped' : 'raced');
          }
          return done('unchanged');
        }
        const ok = await deps.applyName(userId, cur, next, { displayNameSource: 'website', websiteName: next }, guard);
        if (!ok) return done('raced');
        deps.onRenamed(userId, next);
        log(`[name-sync] ${JSON.stringify({ event: 'website_name_applied', localUserId: userId })}`);
        return done('synced');
      } catch (e: any) {
        log(`[name-sync] ${JSON.stringify({ event: 'name_sync_failed', localUserId: userId, error: String(e?.message || e).slice(0, 120) })}`);
        return done('error');
      }
    },
    stats: () => ({ ...st }),
  };
}

/**
 * Locked compare-and-set: display_name changes from `oldName` to `newName` and the stats patch is
 * merged in the SAME transaction (row FOR UPDATE), so a concurrent rename either wins entirely or
 * loses entirely. Resolves false when the stored name is no longer `oldName`.
 */
export async function applyDisplayNameIfUnchanged(
  pool: Pick<Pool, 'connect'>, userId: number, oldName: string | null, newName: string | null, statsPatch: Record<string, unknown>,
  dropKeys: readonly string[] = [],
  opts: NameCasOptions = {},
): Promise<boolean> {
  const client: PoolClient = await (pool as Pool).connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT display_name, stats FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!rows[0] || (rows[0].display_name ?? null) !== (oldName ?? null)) { await client.query('ROLLBACK'); return false; }
    const locked = parseStatsColumn(rows[0].stats);
    // Review fix (S1): a source the caller must not overwrite (the player / staff chose a name).
    if (opts.refuseSources && opts.refuseSources.length) {
      const src = locked.displayNameSource;
      if (typeof src === 'string' && opts.refuseSources.includes(src)) { await client.query('ROLLBACK'); return false; }
    }
    const stats = { ...locked, ...statsPatch };
    for (const k of dropKeys) delete stats[k];
    await client.query('UPDATE users SET display_name = $2, stats = $3 WHERE id = $1', [userId, newName, JSON.stringify(stats)]);
    await client.query('COMMIT');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// C-18 one-time backfill
// ---------------------------------------------------------------------------

export const NAME_BACKFILL_OP_ID = 'online_public_names_2026_11';
export type NameBackfillMode = 'off' | 'dry-run' | 'apply' | 'undo';

export function nameBackfillMode(raw: string | undefined = process.env.ONLINE_NAME_BACKFILL): NameBackfillMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'dry-run' || v === 'apply' || v === 'undo' ? v : 'off';
}

export type NameBackfillReason = 'full_name' | 'stray_dot' | 'login_slug';
export interface NameBackfillChange { id: number; old: string; next: string; reason: NameBackfillReason }

/**
 * Review fix (S1, DEC-2): the stored name is the account's LOGIN SLUG - stats.masterUsername
 * (the ticket / waitlist doors stored it when the master had no firstName), or the slug an
 * OIDC sign-in with no first / last name carried as its claim (stats.masterDisplayName).
 */
export function isLoginSlugName(displayName: string | null | undefined, stats: Record<string, any>): boolean {
  const cur = lc(displayName);
  if (!cur) return false;
  const slug = typeof stats.masterUsername === 'string' ? stats.masterUsername : '';
  if (slug && (cur === lc(slug) || cur === lc(toWhitelistDisplayName(slug)))) return true;
  const claim = typeof stats.masterDisplayName === 'string' ? stats.masterDisplayName : '';
  return !!claim && looksLikeLoginSlug(claim) && (cur === lc(claim) || cur === lc(toWhitelistDisplayName(claim)));
}
export interface NameBackfillPlan {
  candidates: number;
  changes: NameBackfillChange[];
  skipped: Record<string, number>;
  byReason: Record<string, number>;
}

/** Pure: which rows the backfill changes, and to what (never 'Player', never NULL; R-7). */
export function planNameBackfill(rows: NameRow[]): NameBackfillPlan {
  const out: NameBackfillPlan = { candidates: 0, changes: [], skipped: {}, byReason: {} };
  const skip = (k: string) => { out.skipped[k] = (out.skipped[k] || 0) + 1; };
  for (const r of rows) {
    const stats = parseStatsColumn(r.stats);
    const master = stats.masterUserId == null ? '' : String(stats.masterUserId).trim();
    if (!master || r.banned || stats.mergedInto != null || stats.claimedBy != null || storedNameSource(stats)) continue;
    const cur = typeof r.display_name === 'string' ? r.display_name : '';
    let reason: NameBackfillReason | null = null;
    let next: string | null = null;
    const full = typeof stats.masterDisplayName === 'string' ? stats.masterDisplayName : '';
    const fullShown = toWhitelistDisplayName(full);
    const realFull = collapseName(full).split(' ').length >= 2 && !looksLikeLoginSlug(full);
    if (cur && fullShown && lc(cur) === lc(fullShown) && collapseName(full).split(' ').length >= 2) {
      reason = 'full_name';
      next = publicNameFromFullName(full, null);
    } else if (/^\S+ \.$/.test(collapseName(cur))) {
      reason = 'stray_dot';
      const word = collapseName(cur).split(' ')[0];
      next = isWhitelistDisplayName(word) && word.toLowerCase() !== DISPLAY_NAME_FALLBACK.toLowerCase() ? word : null;
    } else if (isLoginSlugName(cur, stats)) {
      // (c) review fix (S1): the login slug is staff-only (DEC-2). The full name from an OIDC
      // sign-in gives "First L."; with none known offline the row is SKIPPED (no_valid_name)
      // and the sign-in sync (classifyLegacyName counts the slug as server-made) fixes it.
      reason = 'login_slug';
      next = realFull ? publicNameFromFullName(full, null) : null;
    }
    if (!reason) continue;
    out.candidates++;
    out.byReason[reason] = (out.byReason[reason] || 0) + 1;
    if (!next) { skip('no_valid_name'); continue; }
    if (next === cur) { skip('same'); continue; }
    out.changes.push({ id: r.id, old: cur, next, reason });
  }
  return out;
}

export interface NameBackfillHealth {
  mode: NameBackfillMode;
  status: string | null;
  candidates: number;
  changed: number;
  skipped: Record<string, number>;
}
export const nameBackfillStats: NameBackfillHealth = { mode: 'off', status: null, candidates: 0, changed: 0, skipped: {} };

/** The linked rows the backfill looks at (TEXT-safe; parsed in JS). */
export async function loadNameBackfillRows(pool: Pick<Pool, 'query'>): Promise<NameRow[]> {
  const { rows } = await pool.query(
    `SELECT id, display_name, stats::text AS stats, banned FROM users
      WHERE position('"masterUserId"' in COALESCE(stats::text, '')) > 0 ORDER BY id`,
  );
  return rows.map((r: any) => ({ id: Number(r.id), display_name: r.display_name ?? null, stats: r.stats, banned: r.banned === true }));
}

async function opStatus(pool: Pick<Pool, 'query'>, opId: string): Promise<string | null> {
  const { rows } = await pool.query(`SELECT detail->>'status' AS s FROM one_time_ops WHERE op_id = $1`, [opId]);
  return rows[0]?.s ?? null;
}

async function writeOp(pool: Pick<Pool, 'query'>, opId: string, detail: Record<string, unknown>, onlyIfNotDone: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO one_time_ops (op_id, detail) VALUES ($1, $2::jsonb)
       ON CONFLICT (op_id) DO UPDATE SET ran_at = NOW(), detail = $2::jsonb
       ${onlyIfNotDone ? "WHERE COALESCE(one_time_ops.detail->>'status', '') <> 'done'" : ''}`,
    [opId, JSON.stringify(detail)],
  );
}

/** Claim the apply run (a 'done' op never re-runs; a 'dry_run' / crashed 'running' one may). */
async function claimApply(pool: Pick<Pool, 'query'>, opId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO one_time_ops (op_id, detail) VALUES ($1, '{"status":"running"}'::jsonb)
       ON CONFLICT (op_id) DO UPDATE SET ran_at = NOW(), detail = '{"status":"running"}'::jsonb
         WHERE COALESCE(one_time_ops.detail->>'status', '') NOT IN ('done', 'undone')
     RETURNING op_id`,
    [opId],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * The boot-time op. dry-run: plan + one `[name-backfill]` line (counts + up to 8 local ids, never
 * names) + one_time_ops detail {status:'dry_run', ...}; changes no user row. apply: once (claim),
 * per row compare-and-set with the undo record. undo: rows the backfill changed whose name is still
 * the applied one get their old name back, stamped 'staff' so the sign-in sync leaves them. Never
 * throws.
 */
export async function runNameBackfill(
  pool: Pick<Pool, 'query' | 'connect'>, mode: NameBackfillMode,
  audit: (actor: string, action: string, details: Record<string, unknown>) => void,
  log: (line: string) => void = (l) => console.log(l),
): Promise<NameBackfillHealth> {
  nameBackfillStats.mode = mode;
  if (mode === 'off') return nameBackfillStats;
  try {
    if (mode === 'undo') {
      const rows = await loadNameBackfillRows(pool);
      let restored = 0;
      for (const r of rows) {
        const s = parseStatsColumn(r.stats);
        const before = s.displayNameBeforeBackfill;
        if (typeof before !== 'string' || s.displayNameSource !== 'website' || r.display_name !== s.websiteName) continue;
        if (await applyDisplayNameIfUnchanged(pool, r.id, r.display_name, before, { displayNameSource: 'staff', nameBackfillUndoneAt: new Date().toISOString() }, ['displayNameBeforeBackfill'], { refuseSources: CHOSEN_NAME_SOURCES })) restored++;
      }
      Object.assign(nameBackfillStats, { status: 'undone', changed: restored });
      await writeOp(pool, NAME_BACKFILL_OP_ID, { status: 'undone', restored }, false);
      audit('SYSTEM', 'ONLINE_NAME_BACKFILL', { mode, restored });
      log(`[name-backfill] ${JSON.stringify({ event: 'undo_done', restored })}`);
      return nameBackfillStats;
    }
    const status = await opStatus(pool, NAME_BACKFILL_OP_ID);
    if (status === 'done' || status === 'undone') {
      nameBackfillStats.status = status;
      log(`[name-backfill] ${JSON.stringify({ event: 'already_' + status, mode })}`);
      return nameBackfillStats;
    }
    const plan = planNameBackfill(await loadNameBackfillRows(pool));
    Object.assign(nameBackfillStats, { candidates: plan.candidates, skipped: { ...plan.skipped } });
    if (mode === 'dry-run') {
      const detail = { status: 'dry_run', candidates: plan.candidates, wouldChange: plan.changes.length, byReason: plan.byReason, skipped: plan.skipped };
      await writeOp(pool, NAME_BACKFILL_OP_ID, detail, true);
      Object.assign(nameBackfillStats, { status: 'dry_run', changed: 0 });
      log(`[name-backfill] ${JSON.stringify({ event: 'dry_run', ...detail, sampleLocalIds: plan.changes.slice(0, 8).map((c) => c.id) })}`);
      return nameBackfillStats;
    }
    if (!(await claimApply(pool, NAME_BACKFILL_OP_ID))) {
      nameBackfillStats.status = 'not_claimed';
      return nameBackfillStats;
    }
    let changed = 0;
    const skipped: Record<string, number> = { ...plan.skipped };
    for (const c of plan.changes) {
      try {
        // Locked; refused when the player / staff chose a name since the plan was read (review fix, S1).
        const ok = await applyDisplayNameIfUnchanged(pool, c.id, c.old, c.next, { displayNameSource: 'website', websiteName: c.next, displayNameBeforeBackfill: c.old }, [], { refuseSources: CHOSEN_NAME_SOURCES });
        if (ok) changed++; else skipped.changed_meanwhile = (skipped.changed_meanwhile || 0) + 1;
      } catch {
        skipped.error = (skipped.error || 0) + 1;
      }
    }
    const final = skipped.error ? 'partial' : 'done';
    await writeOp(pool, NAME_BACKFILL_OP_ID, { status: final, candidates: plan.candidates, changed, skipped, byReason: plan.byReason }, false);
    Object.assign(nameBackfillStats, { status: final, changed, skipped });
    audit('SYSTEM', 'ONLINE_NAME_BACKFILL', { mode, candidates: plan.candidates, changed, skipped });
    log(`[name-backfill] ${JSON.stringify({ event: 'apply_done', status: final, candidates: plan.candidates, changed, skipped })}`);
  } catch (e: any) {
    nameBackfillStats.status = 'error';
    log(`[name-backfill] ${JSON.stringify({ event: 'failed', error: String(e?.message || e).slice(0, 160) })}`);
  }
  return nameBackfillStats;
}

// ---------------------------------------------------------------------------
// C-17 staff rename (NAME-2 ".online"; owner DEC-3 (a) / DEC-21 (a); R-7)
// ---------------------------------------------------------------------------

/** The refusal codes of `adminSetDisplayNameResult` (the C8.2 vocabulary + user_not_found / server_error). */
export type StaffRenameCode =
  | 'name_length' | 'name_chars' | 'name_no_alnum' | 'name_phone_like' | 'name_reserved' | 'name_taken'
  | 'user_not_found' | 'server_error';

export type StaffRenameResult =
  | { success: true; userId: number; displayName: string | null; from: string | null; source: 'staff' | 'website' }
  | { success: false; code: StaffRenameCode; error: string };

export interface StaffRenameDeps {
  readRow: (userId: number) => Promise<NameRow | null>;
  /** authManager.displayNameRefusal: the player's set-time rule (whitelist, length, phone-like, 'Player'). */
  refusal: (name: unknown) => { code: StaffRenameCode; error: string } | null;
  /** authManager.isDisplayNameTakenByOther: the ACTIVE-row uniqueness rule (C-16). */
  nameTaken: (name: string, exceptUserId: number) => Promise<boolean>;
  /** fetchMasterMe (auth/masterMe.ts). */
  fetchMe: (masterUserId: string) => Promise<unknown | null>;
  /** applyDisplayNameIfUnchanged: locked compare-and-set of the name + a stats patch (+ keys dropped). */
  applyName: (userId: number, oldName: string | null, newName: string | null, statsPatch: Record<string, string>, dropKeys: readonly string[]) => Promise<boolean>;
}

const STAFF_RENAME_ERRORS: Record<'user_not_found' | 'server_error' | 'name_taken', string> = {
  user_not_found: 'User not found',
  server_error: 'Server error',
  name_taken: 'Name already taken',
};

/** "Follow the website again" asked: `name` null, or a blank string. */
export function isFollowWebsiteRequest(name: unknown): boolean {
  return name === null || (typeof name === 'string' && name.trim() === '');
}

/**
 * The staff rename (socket `adminSetDisplayName {userId, name}`; the caller has passed the
 * .online admin decision). Staff renames apply the SAME name rules as a player's
 * (setDisplayName: whitelist, 2-20, a letter or digit, no phone number, not 'Player', not an
 * ACTIVE row's name), are NOT rate-limited (DEC-3), and override the player's own choice.
 *   - `name` a string: the name, stamped `displayNameSource:'staff'` (the website follow then
 *     leaves it).
 *   - `name` null / blank = "follow the website again": the website's public name
 *     (websiteNameFromMe of the master's /me), else the "First L." of the full name the row's
 *     OIDC sign-in carried (stats.masterDisplayName; never a login slug), stamped
 *     `displayNameSource:'website'`. No valid name (an unlinked row, or a website account
 *     with no name) stores NULL - never 'Player' (R-7; the player is asked at his next OIDC
 *     sign-in). The master unreachable AND no local name -> server_error (nothing written;
 *     staff retry).
 * Locked compare-and-set; a rename that raced a concurrent write is re-read and tried once more.
 */
export async function staffSetDisplayName(deps: StaffRenameDeps, targetUserId: unknown, name: unknown): Promise<StaffRenameResult> {
  const id = Number(targetUserId);
  const fail = (code: StaffRenameCode, error?: string): StaffRenameResult => ({
    success: false, code, error: error ?? (STAFF_RENAME_ERRORS as Record<string, string>)[code] ?? 'Server error',
  });
  if (!Number.isInteger(id) || id <= 0) return fail('user_not_found');
  const follow = isFollowWebsiteRequest(name);
  let next: string | null = null;
  if (!follow) {
    const r = deps.refusal(name);
    if (r) return fail(r.code, r.error);
    next = String(name).trim();
    if (await deps.nameTaken(next, id)) return fail('name_taken');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await deps.readRow(id);
    if (!row) return fail('user_not_found');
    const cur = row.display_name ?? null;
    if (!follow) {
      if (await deps.applyName(id, cur, next, { displayNameSource: 'staff' }, [])) {
        return { success: true, userId: id, displayName: next, from: cur, source: 'staff' };
      }
      continue;
    }
    const stats = parseStatsColumn(row.stats);
    const master = stats.masterUserId == null ? '' : String(stats.masterUserId).trim();
    let website: string | null = null;
    let reached = false;
    if (master && stats.mergedInto == null) {
      const me = await deps.fetchMe(master);
      reached = !!me;
      website = me ? websiteNameFromMe(me) : null;
    }
    // The local fallback: the full name the row's own OIDC sign-in carried, shortened.
    const local = master ? publicNameFromClaim(stats.masterDisplayName) : null;
    const target = website ?? local;
    if (master && !reached && !target) return fail('server_error');
    const ok = target
      ? await deps.applyName(id, cur, target, { displayNameSource: 'website', websiteName: target }, [])
      : await deps.applyName(id, cur, null, { displayNameSource: 'website' }, ['websiteName']);
    if (ok) return { success: true, userId: id, displayName: target, from: cur, source: 'website' };
  }
  return fail('server_error');
}
