// Friend system — DURABLE (Postgres via authManager pool), unlike the
// ephemeral better-sqlite3 club store. A friendship is one row with a
// canonical (lo,hi) user-id pair so (A,B) and (B,A) can't both exist;
// `requested_by` + `status` model the pending→accepted handshake.
//
// 2026-06-18 — Phase 3a of the .online remediation (build the mock features
// for real). Client: components/ui/FriendSystem.jsx.
import { getPool } from '../auth/authManager';
// 2026-10-11 (R1, APPUI-14) — friends see each other's public display name, never users.username.
import { publicDisplayName, FRIEND_VISIBLE_USER_SQL } from './publicIdentity';

export interface FriendRow {
  userId: number;
  username: string;
  status: 'pending_in' | 'pending_out' | 'accepted';
}

function pair(a: number, b: number): [number, number] {
  return a < b ? [a, b] : [b, a];
}

export async function initFriendTables(): Promise<void> {
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS friendships (
      id          SERIAL PRIMARY KEY,
      user_lo     INTEGER NOT NULL,
      user_hi     INTEGER NOT NULL,
      requested_by INTEGER NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'accepted'
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT friendships_pair_uniq UNIQUE (user_lo, user_hi),
      CONSTRAINT friendships_pair_order CHECK (user_lo < user_hi)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS friendships_lo_idx ON friendships(user_lo)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS friendships_hi_idx ON friendships(user_hi)`);
}

// Send (or auto-accept) a friend request. If the other side already
// requested us, this accepts it. Returns the resulting status.
export async function sendFriendRequest(fromId: number, toId: number): Promise<{ ok: boolean; status?: string; error?: string }> {
  if (!fromId || !toId || fromId === toId) return { ok: false, error: 'Invalid user' };
  const pool = getPool();
  const [lo, hi] = pair(fromId, toId);
  const existing = await pool.query('SELECT status, requested_by FROM friendships WHERE user_lo=$1 AND user_hi=$2', [lo, hi]);
  if (existing.rows.length) {
    const row = existing.rows[0];
    if (row.status === 'accepted') return { ok: true, status: 'accepted' };
    // pending: if the OTHER person requested, accept it; else it's a dup
    if (row.requested_by !== fromId) {
      await pool.query("UPDATE friendships SET status='accepted', updated_at=now() WHERE user_lo=$1 AND user_hi=$2", [lo, hi]);
      return { ok: true, status: 'accepted' };
    }
    return { ok: true, status: 'pending' };
  }
  await pool.query(
    "INSERT INTO friendships (user_lo, user_hi, requested_by, status) VALUES ($1,$2,$3,'pending')",
    [lo, hi, fromId]
  );
  return { ok: true, status: 'pending' };
}

export async function acceptFriendRequest(userId: number, otherId: number): Promise<{ ok: boolean; error?: string }> {
  const pool = getPool();
  const [lo, hi] = pair(userId, otherId);
  // Only the addressee (not the requester) may accept.
  const r = await pool.query(
    "UPDATE friendships SET status='accepted', updated_at=now() WHERE user_lo=$1 AND user_hi=$2 AND status='pending' AND requested_by<>$3",
    [lo, hi, userId]
  );
  return r.rowCount ? { ok: true } : { ok: false, error: 'No pending request' };
}

/** R3 (S1-5) — are these two accounts ACCEPTED friends (a pending request is not)? */
export async function areAcceptedFriends(userId: number, otherId: number): Promise<boolean> {
  if (!userId || !otherId || userId === otherId) return false;
  const [lo, hi] = pair(userId, otherId);
  const r = await getPool().query("SELECT 1 FROM friendships WHERE user_lo=$1 AND user_hi=$2 AND status='accepted'", [lo, hi]);
  return (r.rows?.length ?? 0) > 0;
}

export async function removeFriend(userId: number, otherId: number): Promise<{ ok: boolean }> {
  const pool = getPool();
  const [lo, hi] = pair(userId, otherId);
  await pool.query('DELETE FROM friendships WHERE user_lo=$1 AND user_hi=$2', [lo, hi]);
  return { ok: true };
}

/**
 * 2026-11-26 (players/profiles build, ON-4; contract online C4 + R-9) - how many INCOMING friend
 * requests wait for this account: `pending` rows the OTHER party sent, counted only when that
 * party passes FRIEND_VISIBLE_USER_SQL (the same rows listFriends shows as `pending_in`). The
 * live lobby never showed incoming requests (0 friendships ever completed); poker-3d now shows
 * them with a count badge fed by `friendRequestsPending {count}`. Not a positive integer id -> 0.
 */
export async function pendingFriendRequestCount(userId: number): Promise<number> {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return 0;
  const r = await getPool().query(
    `SELECT COUNT(*)::int AS n
       FROM friendships f
       JOIN (SELECT id FROM users WHERE ${FRIEND_VISIBLE_USER_SQL}) u
         ON u.id = (CASE WHEN f.user_lo=$1 THEN f.user_hi ELSE f.user_lo END)
      WHERE (f.user_lo=$1 OR f.user_hi=$1) AND f.status='pending' AND f.requested_by<>$1`,
    [id]
  );
  const n = Number(r.rows?.[0]?.n);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// All relationships for a user, with the other party's username and a
// per-viewer status (pending_in = they need to accept; pending_out = waiting).
// 2026-11-26 (players/profiles build, ON-11; contract R-9): only rows whose OTHER party passes
// FRIEND_VISIBLE_USER_SQL (not banned, not a merge tombstone, not a retired guest, not a closed
// website account; an admin's friendships stay) - the list kept banned / retired rows. The
// friendship rows themselves are never deleted (removeFriend still clears any id).
export async function listFriends(userId: number): Promise<FriendRow[]> {
  if (!userId) return [];
  const pool = getPool();
  const r = await pool.query(
    `SELECT f.user_lo, f.user_hi, f.requested_by, f.status,
            u.id AS other_id, u.display_name AS other_name
       FROM friendships f
       JOIN (SELECT id, display_name FROM users WHERE ${FRIEND_VISIBLE_USER_SQL}) u
         ON u.id = (CASE WHEN f.user_lo=$1 THEN f.user_hi ELSE f.user_lo END)
      WHERE f.user_lo=$1 OR f.user_hi=$1
      ORDER BY f.status DESC, LOWER(COALESCE(u.display_name, '')) ASC, u.id ASC`,
    [userId]
  );
  return r.rows.map((row: any) => {
    let status: FriendRow['status'];
    if (row.status === 'accepted') status = 'accepted';
    else status = row.requested_by === userId ? 'pending_out' : 'pending_in';
    return { userId: row.other_id, username: publicDisplayName(row.other_name), status };
  });
}
