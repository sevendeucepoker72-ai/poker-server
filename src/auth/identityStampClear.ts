/**
 * 2026-11-26 (players/profiles build, ON-18; contract online "items with no cross-repo
 * contract") - the admin `adminClearIdentityStamp` write, in ONE locked transaction.
 *
 * The handler used to READ the row's stats with a plain SELECT, remove `masterUserId` in
 * memory and then REWRITE the whole stats column: a hand that completed in between (its
 * counters merged by mergeUserStats - handsPlayed, handsWon, biggestPot, the recovery flags)
 * was silently overwritten with the stale copy (players/profiles audit ONLINE-18). Now the
 * row is locked (`SELECT ... FOR UPDATE`) and the key is removed from THAT locked value in the
 * same transaction: every other stats writer that locks the row (mergeUserStats, the sweep,
 * the name sync, setDisplayName) waits for it, so no counter is lost.
 *
 * What it changes is unchanged: ONLY `masterUserId` is removed (clearMasterIdentityStamp; the
 * descriptive keys stay for support), and - when the column is proven (ON-3) - an 'archived'
 * website status is cleared with the stamp (the sweep only asks stamped rows, so the mark
 * would hide the row for good); a 'deleted' row stays hidden (it was anonymised).
 */
import { clearMasterIdentityStamp } from './loginIdentity';

export interface StampClearClient {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
  release(): void;
}
export interface StampClearPool {
  connect(): Promise<StampClearClient>;
}

export type StampClearResult =
  | { found: false }
  | { found: true; userId: number; isAdmin: boolean; clearedMasterUserId: string | null };

export const STAMP_CLEAR_UPDATE_SQL = 'UPDATE users SET stats = $1 WHERE id = $2';
export const STAMP_CLEAR_UPDATE_WITH_STATUS_SQL = `UPDATE users SET stats = $1,
        master_status_at = CASE WHEN master_status = 'archived' THEN NOW() ELSE master_status_at END,
        master_status = CASE WHEN master_status = 'archived' THEN NULL ELSE master_status END
  WHERE id = $2`;

/**
 * Remove the identity stamp of the row `target` names (by local id, else by login username,
 * case-insensitive), locked. `found: true, clearedMasterUserId: null` = the row was already
 * unowned (nothing written). Throws on a DB error (the transaction is rolled back).
 */
export async function clearIdentityStampLocked(
  pool: StampClearPool,
  target: { userId?: number | null; username?: string | null },
  opts: { masterStatusColumn: boolean },
): Promise<StampClearResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const byId = target.userId != null && Number.isFinite(target.userId);
    const { rows } = byId
      ? await client.query('SELECT id, stats, is_admin FROM users WHERE id = $1 FOR UPDATE', [target.userId])
      : await client.query('SELECT id, stats, is_admin FROM users WHERE LOWER(username) = LOWER($1) ORDER BY id LIMIT 1 FOR UPDATE', [String(target.username ?? '')]);
    const row = rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { found: false };
    }
    const userId = Number(row.id);
    const { stats, clearedMasterUserId } = clearMasterIdentityStamp(row.stats);
    if (!clearedMasterUserId) {
      await client.query('ROLLBACK');
      return { found: true, userId, isAdmin: !!row.is_admin, clearedMasterUserId: null };
    }
    await client.query(opts.masterStatusColumn ? STAMP_CLEAR_UPDATE_WITH_STATUS_SQL : STAMP_CLEAR_UPDATE_SQL, [JSON.stringify(stats), userId]);
    await client.query('COMMIT');
    return { found: true, userId, isAdmin: !!row.is_admin, clearedMasterUserId };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}
