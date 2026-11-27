/**
 * 2026-11-26 (players/profiles build, ON-2; owner DEC-21 (a); contract auth C7.1)
 * - .online admin = the WEBSITE's site admins only, decided on EVERY admin action.
 *
 * Before: a TRUE `is_admin` claim (auth-server: siteAdmin OR leagueAdmin) set the
 * local `users.is_admin` column at sign-in, nothing ever cleared it, and every
 * admin socket handler checked only that column (authManager.isUserAdmin). A
 * league admin got the full .online tools (mint chips, ban, make admins,
 * qualifier codes) for good, and a demoted admin kept them.
 *
 * Now `decide(auth)` asks the master (shared fetchMasterMe, cached 60 s / 10 s):
 *   - no master id for the session or its row       -> not_signed_in        (DENY)
 *   - no answer (non-200, timeout, no bypass key)    -> admin_check_unavailable (DENY, nothing written)
 *   - `archived === true`                            -> not_site_admin       (DENY)
 *   - `roles` missing or EMPTY                       -> admin_check_unavailable (DENY, nothing written;
 *                                                       CLAUDE.md Pattern C: never trust an empty list)
 *   - roles include `siteAdmin` or `admin`           -> site_admin           (ALLOW)
 *   - roles listed, neither of the two               -> not_site_admin       (DENY; leagueAdmin alone is NOT enough)
 *
 * The local `is_admin` column becomes a MIRROR of the last DEFINITIVE answer
 * (UI hint + the existing LISTABLE "not an admin" rule), never a source of power:
 * site_admin -> TRUE where it is not; not_site_admin -> FALSE where it is TRUE
 * (audited ADMIN_SYNC_REVOKED). An unknown answer never writes, so a master
 * outage or an empty role list can never strip admins wholesale. The mirror is
 * written only on a row OWNED by the master asked (its own stats.masterUserId):
 * a merged-away account that signs in on the keeper's row (fold follow) never
 * changes the keeper's flag.
 *
 * Kill switch: ONLINE_ADMIN_FROM_MASTER=0 = the legacy local-column check (a
 * master outage). Health: /api/health onlineAdmin.
 */
import { parseStatsColumn } from './loginIdentity';
import { masterMeKey } from './masterMe';

export type OnlineAdminReason = 'site_admin' | 'not_site_admin' | 'admin_check_unavailable' | 'not_signed_in';

export interface OnlineAdminDecision {
  allowed: boolean;
  reason: OnlineAdminReason;
}

/** The slice of an authSessions entry the decision reads. */
export interface OnlineAdminAuth {
  userId: number;
  masterUserId?: string | null;
  statsMasterUserId?: string | null;
}

/** DEC-21 (a): the website roles that are .online admins. */
export const ONLINE_ADMIN_ROLES: readonly string[] = ['siteAdmin', 'admin'];

/** The refusal sentence of adminToggleAdmin (DEC-21 (a): a local grant gives no power). */
export const ADMIN_FROM_WEBSITE_ERROR =
  '.online admin comes from the website: give the person the Site Admin role in the admin site.';

/**
 * Review fix (2026-11-26, S1): may a sign-in's TRUE `is_admin` CLAIM set the local mirror?
 * Only under the kill switch (ONLINE_ADMIN_FROM_MASTER=0, the legacy local-column rule).
 * With the master deciding (default), the claim is NOT the site-admin rule: until the
 * auth-server ships C7.3 it is siteAdmin OR leagueAdmin, so a leagueAdmin-only sign-in would
 * set the mirror TRUE (admin dashboard shown, row unlisted), then the background decision
 * would set it FALSE with a durable ADMIN_SYNC_REVOKED row - on EVERY sign-in. The background
 * decision after each OIDC sign-in (afterSignInIdentitySync) sets the mirror both ways from
 * the master's answer instead. A new site admin's first sign-in therefore shows the admin
 * tools from his next sign-in / page reload on.
 */
export function loginClaimSetsAdminMirror(env: Record<string, string | undefined> = process.env): boolean {
  return env.ONLINE_ADMIN_FROM_MASTER === '0';
}

/**
 * Pure: the decision a master /me answer (service shape) gives. `null` / not an
 * object = no answer.
 */
export function adminReasonFromMe(me: unknown): Exclude<OnlineAdminReason, 'not_signed_in'> {
  if (!me || typeof me !== 'object' || Array.isArray(me)) return 'admin_check_unavailable';
  const m = me as Record<string, unknown>;
  if (m.archived === true) return 'not_site_admin';
  const roles = m.roles;
  if (!Array.isArray(roles) || roles.length === 0) return 'admin_check_unavailable';
  return roles.some((r) => typeof r === 'string' && ONLINE_ADMIN_ROLES.includes(r)) ? 'site_admin' : 'not_site_admin';
}

/**
 * masterStillAdmin's answer from the same rule: true = site admin, false = the
 * master says no (or archived), null = could not tell.
 */
export function stillAdminFromMe(me: unknown): boolean | null {
  const r = adminReasonFromMe(me);
  return r === 'site_admin' ? true : r === 'not_site_admin' ? false : null;
}

export interface OnlineAdminRow {
  stats: unknown;
  is_admin: boolean | null;
}

export interface OnlineAdminDeps {
  /** fetchMasterMe (auth/masterMe.ts). */
  fetchMe: (masterUserId: string) => Promise<unknown | null>;
  /** The local row (stats + is_admin), or null. May throw (treated as no row). */
  loadRow: (userId: number) => Promise<OnlineAdminRow | null>;
  /** Write the mirror; resolves true when a row changed. May throw (logged, ignored). */
  setMirror: (userId: number, value: boolean) => Promise<boolean>;
  audit: (actor: string, action: string, details: Record<string, unknown>) => void;
  /** false = ONLINE_ADMIN_FROM_MASTER=0 (legacy local-column check). */
  fromMaster: () => boolean;
  /** The legacy check (authManager.isUserAdmin). */
  legacyIsAdmin: (userId: number) => Promise<boolean>;
  log?: (line: string) => void;
}

export interface OnlineAdminStats {
  allowed: number;
  notSiteAdmin: number;
  unavailable: number;
  notSignedIn: number;
  legacyChecks: number;
  mirrorGranted: number;
  mirrorRevoked: number;
  mirrorSkippedForeignRow: number;
  mirrorFailed: number;
}

export interface OnlineAdmin {
  /** The decision for this session. `opts.mirror === false` skips the mirror write. Never throws. */
  decide(auth: OnlineAdminAuth | null | undefined, opts?: { mirror?: boolean }): Promise<OnlineAdminDecision>;
  stats(): OnlineAdminStats;
}

function rowMasterId(row: OnlineAdminRow | null): string | null {
  if (!row) return null;
  const m = parseStatsColumn(row.stats).masterUserId;
  if (m == null) return null;
  const s = String(m).trim();
  return s || null;
}

export function createOnlineAdmin(deps: OnlineAdminDeps): OnlineAdmin {
  const log = deps.log || ((l: string) => console.warn(l));
  const st: OnlineAdminStats = {
    allowed: 0, notSiteAdmin: 0, unavailable: 0, notSignedIn: 0, legacyChecks: 0,
    mirrorGranted: 0, mirrorRevoked: 0, mirrorSkippedForeignRow: 0, mirrorFailed: 0,
  };
  const count = (d: OnlineAdminDecision): OnlineAdminDecision => {
    if (d.reason === 'site_admin') st.allowed++;
    else if (d.reason === 'not_site_admin') st.notSiteAdmin++;
    else if (d.reason === 'admin_check_unavailable') st.unavailable++;
    else st.notSignedIn++;
    return d;
  };

  return {
    async decide(auth, opts = {}) {
      const userId = Number(auth?.userId);
      if (!auth || !Number.isInteger(userId) || userId <= 0) return count({ allowed: false, reason: 'not_signed_in' });

      if (!deps.fromMaster()) {
        st.legacyChecks++;
        let ok = false;
        try { ok = (await deps.legacyIsAdmin(userId)) === true; } catch { ok = false; }
        return count({ allowed: ok, reason: ok ? 'site_admin' : 'not_site_admin' });
      }

      let row: OnlineAdminRow | null = null;
      try { row = await deps.loadRow(userId); } catch { row = null; }
      const ownMaster = rowMasterId(row);
      const sessionMaster = String(auth.masterUserId || auth.statsMasterUserId || '').trim();
      const masterId = sessionMaster || ownMaster;
      if (!masterId) return count({ allowed: false, reason: 'not_signed_in' });

      let me: unknown = null;
      try { me = await deps.fetchMe(masterId); } catch { me = null; }
      const reason = adminReasonFromMe(me);
      const decision = count({ allowed: reason === 'site_admin', reason });

      if (opts.mirror !== false && row && reason !== 'admin_check_unavailable') {
        if (!ownMaster || masterMeKey(ownMaster) !== masterMeKey(masterId)) {
          st.mirrorSkippedForeignRow++;
        } else {
          try {
            if (reason === 'site_admin' && row.is_admin !== true) {
              if (await deps.setMirror(userId, true)) st.mirrorGranted++;
            } else if (reason === 'not_site_admin' && row.is_admin === true) {
              if (await deps.setMirror(userId, false)) {
                st.mirrorRevoked++;
                deps.audit('SYSTEM', 'ADMIN_SYNC_REVOKED', { targetUserId: userId });
                log(`[online-admin] ${JSON.stringify({ event: 'admin_sync_revoked', localUserId: userId, master: masterMeKey(masterId).slice(0, 8) })}`);
              }
            }
          } catch (e: any) {
            st.mirrorFailed++;
            log(`[online-admin] ${JSON.stringify({ event: 'admin_mirror_failed', localUserId: userId, error: String(e?.message || e).slice(0, 120) })}`);
          }
        }
      }
      return decision;
    },
    stats() {
      return { ...st };
    },
  };
}
