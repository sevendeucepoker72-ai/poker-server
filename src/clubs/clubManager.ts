import { getPool, findUsersByDisplayName } from '../auth/authManager';
// Platform sweep 2 (2026-12-22, ps-rest-1) — a scheduled table's naive time is Denver wall time;
// crons-gap-3 — a recurring series steps on the Denver calendar.
import { denverWallTimeToMs, denverParts, denverDateKey, addDaysToDateKey } from '../economy/denverTime';
// 2026-10-11 (R1, ECON-3 / AUTH-7) — club views show the public display name, never users.username.
import { publicDisplayName } from '../social/publicIdentity';
// 2026-10-11 (.online R2, TOURNEY-14) — club tournament numbers a manager may set.
import { clubTournamentNumbers } from '../game/clubTournaments';

// ========== Types ==========

export interface ClubSettings {
  rake: number;        // 0-5 percentage
  maxMembers: number;  // default 100
  isPrivate: boolean;
  requireApproval: boolean;
}

export interface Club {
  id: number;
  clubCode: string;    // 6-digit unique code
  name: string;
  description: string;
  ownerId: number;
  settings: ClubSettings;
  createdAt: string;
}

export interface ClubMember {
  id: number;
  clubId: number;
  userId: number;
  username?: string;
  role: 'owner' | 'manager' | 'member';
  joinedAt: string;
  status: 'active' | 'pending' | 'banned';
}

export interface ClubTable {
  id: number;
  clubId: number;
  tableName: string;
  variant: string;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  maxSeats: number;
  isActive: boolean;
  tableId?: string; // runtime table ID in TableManager
}

export interface ClubInfo {
  id: number;
  /** The join code. getClubInfo includes it ONLY for an active member (R1, CLUBS-2). */
  clubCode?: string;
  name: string;
  description: string;
  ownerId: number;
  ownerName?: string;
  settings: ClubSettings;
  memberCount: number;
  createdAt: string;
  myRole?: string;
  badge?: string;
  clubLevel?: number;
  clubXp?: number;
}

export interface ClubInvitation {
  id: number;
  clubId: number;
  clubName: string;
  inviterId: number;
  inviterName: string;
  invitedUsername: string;
  status: 'pending' | 'accepted' | 'declined';
  createdAt: string;
}

export interface ClubUnion {
  id: number;
  name: string;
  description: string;
  leaderClubId: number;
  createdAt: string;
}

export interface UnionMember {
  id: number;
  unionId: number;
  clubId: number;
  joinedAt: string;
  status: string;
}

export interface MemberProfile {
  username: string;
  role: string;
  joinedAt: string;
  handsPlayed: number;
  chipsWon: number;
  chipsLost: number;
  biggestPot: number;
  winRate: number;
}

// ========== Club Level Thresholds ==========

export const CLUB_LEVEL_THRESHOLDS = [
  0, 100, 300, 600, 1000, 1500, 2200, 3000, 4000, 5200,
  6500, 8000, 10000, 12500, 15500, 19000, 23000, 28000, 34000, 41000,
];

export const CLUB_LEVEL_PERKS: { level: number; perk: string }[] = [
  { level: 1, perk: 'Base club: 100 max members' },
  { level: 3, perk: 'Max members increased to 150' },
  { level: 5, perk: 'Max members increased to 200' },
  { level: 7, perk: 'Higher max stakes unlocked' },
  { level: 10, perk: 'Max members increased to 300' },
  { level: 13, perk: 'Custom badge slots unlocked' },
  { level: 15, perk: 'Max members increased to 500' },
  { level: 18, perk: 'Exclusive tournament hosting' },
  { level: 20, perk: 'Legendary club status' },
];

export interface ClubMessage {
  id: number;
  clubId: number;
  userId: number;
  username: string;
  message: string;
  type: 'chat' | 'announcement' | 'system';
  isPinned: number;
  createdAt: string;
}

export interface ClubStat {
  id: number;
  clubId: number;
  userId: number;
  username: string;
  handsPlayed: number;
  chipsWon: number;
  chipsLost: number;
  biggestPot: number;
  tournamentsWon: number;
  updatedAt: string;
}

export interface ClubActivityItem {
  id: number;
  clubId: number;
  type: 'member_join' | 'member_leave' | 'big_win' | 'tournament' | 'announcement';
  data: string;
  createdAt: string;
}

export interface BlindLevel {
  smallBlind: number;
  bigBlind: number;
  ante: number;
  durationMinutes: number;
}

export interface BlindStructure {
  id: number;
  clubId: number;
  name: string;
  levels: BlindLevel[];
  createdBy: number;
}

export interface ClubTournament {
  id: number;
  clubId: number;
  name: string;
  format: 'freezeout' | 'rebuy' | 'bounty';
  blindStructure: { level: number; smallBlind: number; bigBlind: number; ante: number; duration: number }[];
  buyIn: number;
  startingChips: number;
  maxPlayers: number;
  status: 'scheduled' | 'registering' | 'running' | 'finished' | 'cancelled';
  scheduledAt: string;
  startedAt: string | null;
  createdBy: number;
  registeredCount?: number;
  /** R2 — the live tournament a started club tournament plays (TournamentManager id). */
  liveTournamentId?: string | null;
}

export interface ClubChallenge {
  id: number;
  clubId: number;
  challengerId: number;
  challengerName: string;
  challengedId: number;
  challengedName: string;
  stakes: number;
  status: 'pending' | 'accepted' | 'playing' | 'completed';
  winnerId: number | null;
  tableId?: string | null;
  createdAt: string;
}

export interface ScheduledTable {
  id: number;
  clubId: number;
  tableConfig: string;
  scheduledTime: string;
  recurring: boolean;
  recurrencePattern: string | null;
  status: 'scheduled' | 'active' | 'completed';
  createdBy: number;
}

// ========== Database ==========
//
// Migrated 2026-06-19 from ephemeral better-sqlite3 to the durable Postgres
// pool (authManager.getPool()). Two bugs fixed by this migration:
//   1. Clubs data was wiped on every Railway redeploy (SQLite file on an
//      ephemeral FS with no volume).
//   2. clubManager queried a `users` table it never created, so member
//      names showed 'Unknown' and invites failed. Username/displayName now
//      resolve against the REAL Postgres `users` table owned by authManager
//      (columns: id, username, display_name).
//
// Boolean-ish columns are kept as INTEGER (0/1) so all existing comparison
// logic (isActive === 1, isPinned, recurring ? 1 : 0, etc.) is unchanged.

export async function initClubTables(): Promise<void> {
  const pool = getPool();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS clubs (
      id SERIAL PRIMARY KEY,
      clubCode TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      ownerId INTEGER NOT NULL,
      settings TEXT DEFAULT '{}',
      createdAt TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_members (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joinedAt TIMESTAMPTZ DEFAULT now(),
      status TEXT NOT NULL DEFAULT 'active',
      UNIQUE(clubId, userId),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_tables (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      tableName TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT 'texas-holdem',
      smallBlind INTEGER NOT NULL DEFAULT 5,
      bigBlind INTEGER NOT NULL DEFAULT 10,
      minBuyIn INTEGER NOT NULL DEFAULT 100,
      maxBuyIn INTEGER NOT NULL DEFAULT 1000,
      maxSeats INTEGER NOT NULL DEFAULT 9,
      isActive INTEGER NOT NULL DEFAULT 1,
      tableId TEXT DEFAULT NULL,
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_messages (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      username TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'chat',
      isPinned INTEGER NOT NULL DEFAULT 0,
      createdAt TIMESTAMPTZ DEFAULT now(),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_stats (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      username TEXT NOT NULL,
      handsPlayed INTEGER NOT NULL DEFAULT 0,
      chipsWon INTEGER NOT NULL DEFAULT 0,
      chipsLost INTEGER NOT NULL DEFAULT 0,
      biggestPot INTEGER NOT NULL DEFAULT 0,
      tournamentsWon INTEGER NOT NULL DEFAULT 0,
      updatedAt TIMESTAMPTZ DEFAULT now(),
      UNIQUE(clubId, userId),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  // Idempotency ledger for referral REWARD chip grants — one wallet reward per
  // referee, ever (bounds leave+rejoin farming). PK on refereeId enforces it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS referral_reward_grants (
      refereeId INTEGER PRIMARY KEY,
      referrerId INTEGER NOT NULL,
      clubId INTEGER NOT NULL,
      grantedAt TIMESTAMPTZ DEFAULT now()
    )
  `);

  // Club challenge: link a challenge to the heads-up table it's played on. The
  // stakes ARE the buy-in, so chips flow through the normal join/cleanup paths
  // (each buys in `stakes`, winner takes the 2x pot) — no custom escrow.
  await pool.query(`ALTER TABLE club_challenges ADD COLUMN IF NOT EXISTS tableId TEXT`).catch(() => {});

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_activity (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      createdAt TIMESTAMPTZ DEFAULT now(),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_tournaments (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      name TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'freezeout',
      blindStructure TEXT NOT NULL DEFAULT '[]',
      buyIn INTEGER NOT NULL DEFAULT 100,
      startingChips INTEGER NOT NULL DEFAULT 5000,
      maxPlayers INTEGER NOT NULL DEFAULT 20,
      status TEXT NOT NULL DEFAULT 'scheduled',
      scheduledAt TEXT NOT NULL,
      startedAt TEXT DEFAULT NULL,
      createdBy INTEGER NOT NULL,
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_tournament_registrations (
      id SERIAL PRIMARY KEY,
      tournamentId INTEGER NOT NULL,
      userId INTEGER NOT NULL,
      registeredAt TIMESTAMPTZ DEFAULT now(),
      UNIQUE(tournamentId, userId),
      FOREIGN KEY (tournamentId) REFERENCES club_tournaments(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_challenges (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      challengerId INTEGER NOT NULL,
      challengerName TEXT NOT NULL,
      challengedId INTEGER NOT NULL,
      challengedName TEXT NOT NULL,
      stakes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      winnerId INTEGER DEFAULT NULL,
      createdAt TIMESTAMPTZ DEFAULT now(),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS scheduled_tables (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      tableConfig TEXT NOT NULL DEFAULT '{}',
      scheduledTime TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 0,
      recurrencePattern TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      createdBy INTEGER NOT NULL,
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS blind_structures (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      name TEXT NOT NULL,
      levels TEXT NOT NULL DEFAULT '[]',
      createdBy INTEGER NOT NULL,
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  // ── Feature 10: Club Invitations ──
  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_invitations (
      id SERIAL PRIMARY KEY,
      clubId INTEGER NOT NULL,
      clubName TEXT NOT NULL,
      inviterId INTEGER NOT NULL,
      inviterName TEXT NOT NULL,
      invitedUsername TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      createdAt TIMESTAMPTZ DEFAULT now(),
      FOREIGN KEY (clubId) REFERENCES clubs(id) ON DELETE CASCADE
    )
  `);

  // ── Feature 11: Club Unions ──
  await pool.query(`
    CREATE TABLE IF NOT EXISTS club_unions (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      leaderClubId INTEGER NOT NULL,
      createdAt TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS union_members (
      id SERIAL PRIMARY KEY,
      unionId INTEGER NOT NULL,
      clubId INTEGER NOT NULL,
      joinedAt TIMESTAMPTZ DEFAULT now(),
      status TEXT NOT NULL DEFAULT 'active',
      UNIQUE(unionId, clubId),
      FOREIGN KEY (unionId) REFERENCES club_unions(id) ON DELETE CASCADE
    )
  `);

  // ── Feature 13: Club Badges - add badge column ──
  await pool.query(`ALTER TABLE clubs ADD COLUMN IF NOT EXISTS badge TEXT DEFAULT '♠'`).catch(() => {});

  // ── Feature 14: Referral Codes - add referral_code column ──
  await pool.query(`ALTER TABLE club_members ADD COLUMN IF NOT EXISTS referral_code TEXT DEFAULT NULL`).catch(() => {});

  // ── Feature 15: Club Levels - add clubXp and clubLevel columns ──
  await pool.query(`ALTER TABLE clubs ADD COLUMN IF NOT EXISTS clubXp INTEGER DEFAULT 0`).catch(() => {});
  await pool.query(`ALTER TABLE clubs ADD COLUMN IF NOT EXISTS clubLevel INTEGER DEFAULT 1`).catch(() => {});

  // ── 2026-07-05 audit P3 fixes ──
  // referred_by: who referred this member (joinByReferral) so getReferralStats can
  // count real referrals instead of hardcoding 0.
  await pool.query(`ALTER TABLE club_members ADD COLUMN IF NOT EXISTS referred_by INTEGER DEFAULT NULL`).catch(() => {});
  // invited_user_id: stable identity for a pending invite so it survives the invitee
  // renaming their display name (accept/decline/list matched by mutable username).
  await pool.query(`ALTER TABLE club_invitations ADD COLUMN IF NOT EXISTS invited_user_id INTEGER DEFAULT NULL`).catch(() => {});

  // ── 2026-10-11 (.online R2, TOURNEY-14) — club tournaments are played for
  // real: the buy-in each registration PAID (refunded exactly once on
  // unregister / cancel), when it moved into the live tournament's prize pool
  // (the start — from then on the tournament settles it), and that live
  // tournament's id.
  await pool.query(`ALTER TABLE club_tournament_registrations ADD COLUMN IF NOT EXISTS paid INTEGER NOT NULL DEFAULT 0`).catch((e) => console.error('[Clubs] club_tournament_registrations.paid:', e?.message));
  await pool.query(`ALTER TABLE club_tournament_registrations ADD COLUMN IF NOT EXISTS transferredAt TIMESTAMPTZ DEFAULT NULL`).catch((e) => console.error('[Clubs] club_tournament_registrations.transferredAt:', e?.message));
  await pool.query(`ALTER TABLE club_tournaments ADD COLUMN IF NOT EXISTS liveTournamentId TEXT DEFAULT NULL`).catch((e) => console.error('[Clubs] club_tournaments.liveTournamentId:', e?.message));
  // 2026-10-21 (gameplay F104) — the club_tables row a scheduled table fired as
  // (a recurring series reuses it: clubTableForScheduledTable).
  await pool.query(`ALTER TABLE scheduled_tables ADD COLUMN IF NOT EXISTS clubTableId INTEGER DEFAULT NULL`).catch((e) => console.error('[Clubs] scheduled_tables.clubTableId:', e?.message));

  console.log('[Clubs] Database tables initialized (with social features)');
}

// ========== Helpers ==========

async function generateClubCode(): Promise<string> {
  const pool = getPool();
  let code: string;
  let attempts = 0;
  do {
    code = String(Math.floor(100000 + Math.random() * 900000));
    const existing = (await pool.query('SELECT id FROM clubs WHERE clubCode = $1', [code])).rows[0] ?? null;
    if (!existing) return code;
    attempts++;
  } while (attempts < 100);
  throw new Error('Could not generate unique club code');
}

async function getUsername(userId: number): Promise<string> {
  const pool = getPool();
  const user = (await pool.query(
    'SELECT display_name FROM users WHERE id = $1',
    [userId]
  )).rows[0] as { display_name: string | null } | undefined;
  return user ? publicDisplayName(user.display_name) : 'Unknown';
}

export async function getMemberRole(clubId: number, userId: number): Promise<string | null> {
  const pool = getPool();
  const row = (await pool.query(
    'SELECT role FROM club_members WHERE clubId = $1 AND userId = $2 AND status = $3',
    [clubId, userId, 'active']
  )).rows[0] as { role: string } | undefined;
  return row?.role || null;
}

// NOTE on identifier case: Postgres folds unquoted column names to
// lowercase, so a column created as `clubCode` comes back on the result
// row as `clubcode`. We map result rows explicitly (lowercase keys →
// camelCase fields) rather than spreading, so the public return shapes are
// identical to the old better-sqlite3 versions.
function rowToClub(row: any): Club {
  return {
    id: row.id,
    clubCode: row.clubcode,
    name: row.name,
    description: row.description,
    ownerId: row.ownerid,
    settings: JSON.parse(row.settings || '{}'),
    createdAt: row.createdat,
  };
}

async function getClubById(clubId: number): Promise<Club | null> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM clubs WHERE id = $1', [clubId])).rows[0] as any;
  if (!row) return null;
  return rowToClub(row);
}

async function getClubByCode(code: string): Promise<Club | null> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM clubs WHERE clubCode = $1', [code])).rows[0] as any;
  if (!row) return null;
  return rowToClub(row);
}

// ========== Club Operations ==========

export async function createClub(
  ownerId: number,
  name: string,
  description: string,
  settings: Partial<ClubSettings>
): Promise<{ success: boolean; error?: string; club?: ClubInfo }> {
  if (!name || name.trim().length < 2) {
    return { success: false, error: 'Club name must be at least 2 characters' };
  }

  const pool = getPool();
  const clubCode = await generateClubCode();
  const fullSettings: ClubSettings = {
    rake: settings.rake ?? 0,
    maxMembers: settings.maxMembers ?? 100,
    isPrivate: settings.isPrivate ?? true,
    requireApproval: settings.requireApproval ?? false,
  };

  try {
    const result = await pool.query(
      'INSERT INTO clubs (clubCode, name, description, ownerId, settings) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [clubCode, name.trim(), description?.trim() || '', ownerId, JSON.stringify(fullSettings)]
    );

    const clubId = result.rows[0].id as number;

    // Add owner as member
    await pool.query(
      'INSERT INTO club_members (clubId, userId, role, status) VALUES ($1, $2, $3, $4)',
      [clubId, ownerId, 'owner', 'active']
    );

    return {
      success: true,
      club: {
        id: clubId,
        clubCode,
        name: name.trim(),
        description: description?.trim() || '',
        ownerId,
        ownerName: await getUsername(ownerId),
        settings: fullSettings,
        memberCount: 1,
        createdAt: new Date().toISOString(),
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Create error:', err);
    return { success: false, error: 'Failed to create club' };
  }
}

export async function joinClub(
  userId: number,
  clubCode: string
): Promise<{ success: boolean; error?: string; club?: ClubInfo; status?: string }> {
  const club = await getClubByCode(clubCode);
  if (!club) {
    return { success: false, error: 'Club not found. Check the code and try again.' };
  }

  const pool = getPool();

  // Check if already a member
  const existing = (await pool.query('SELECT * FROM club_members WHERE clubId = $1 AND userId = $2', [club.id, userId])).rows[0] as any;
  if (existing) {
    if (existing.status === 'active') {
      return { success: false, error: 'You are already a member of this club' };
    }
    if (existing.status === 'banned') {
      return { success: false, error: 'You have been banned from this club' };
    }
    if (existing.status === 'pending') {
      return { success: false, error: 'Your join request is already pending approval' };
    }
  }

  // Check member limit
  const settings = club.settings;
  const memberCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [club.id, 'active'])).rows[0] as any).cnt;
  if (memberCount >= settings.maxMembers) {
    return { success: false, error: 'This club is full' };
  }

  const status = settings.requireApproval ? 'pending' : 'active';

  try {
    await pool.query(
      'INSERT INTO club_members (clubId, userId, role, status) VALUES ($1, $2, $3, $4)',
      [club.id, userId, 'member', status]
    );

    const newCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [club.id, 'active'])).rows[0] as any).cnt;

    return {
      success: true,
      status,
      club: {
        id: club.id,
        clubCode: club.clubCode,
        name: club.name,
        description: club.description,
        ownerId: club.ownerId,
        ownerName: await getUsername(club.ownerId),
        settings: club.settings,
        memberCount: newCount,
        createdAt: club.createdAt,
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Join error:', err);
    return { success: false, error: 'Failed to join club' };
  }
}

export async function leaveClub(
  userId: number,
  clubId: number
): Promise<{ success: boolean; error?: string }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  if (club.ownerId === userId) {
    return { success: false, error: 'Owners cannot leave their own club. Transfer ownership or delete the club.' };
  }

  const pool = getPool();
  const result = await pool.query('DELETE FROM club_members WHERE clubId = $1 AND userId = $2', [clubId, userId]);
  if (result.rowCount === 0) {
    return { success: false, error: 'You are not a member of this club' };
  }

  return { success: true };
}

export async function getClubInfo(
  clubId: number,
  requesterId?: number
): Promise<{ success: boolean; error?: string; club?: ClubInfo }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const memberCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [clubId, 'active'])).rows[0] as any).cnt;

  let myRole: string | undefined;
  if (requesterId) {
    myRole = (await getMemberRole(clubId, requesterId)) || undefined;
  }

  // Get badge and level from raw row
  const rawRow = (await pool.query('SELECT badge, clubXp, clubLevel FROM clubs WHERE id = $1', [clubId])).rows[0] as any;

  return {
    success: true,
    club: {
      id: club.id,
      // 2026-10-11 (.online R1, CLUBS-2) — the join code only for an ACTIVE
      // member (getMemberRole reads active rows only). getClubInfo answers any
      // signed-in socket for any SERIAL id, so returning it to everyone let
      // anyone walk the ids and join every PRIVATE club. Public clubs' codes
      // still come from searchClubs / getFeaturedClubs (isPrivate = false).
      ...(myRole ? { clubCode: club.clubCode } : {}),
      name: club.name,
      description: club.description,
      ownerId: club.ownerId,
      ownerName: await getUsername(club.ownerId),
      settings: club.settings,
      memberCount,
      createdAt: club.createdAt,
      myRole,
      badge: rawRow?.badge || '♠',
      clubLevel: rawRow?.clublevel || 1,
      clubXp: rawRow?.clubxp || 0,
    },
  };
}

export async function getClubMembers(
  clubId: number
): Promise<{ success: boolean; error?: string; members?: ClubMember[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    `SELECT cm.*, u.display_name AS display_name FROM club_members cm
     LEFT JOIN users u ON cm.userId = u.id
     WHERE cm.clubId = $1
     ORDER BY
       CASE cm.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END,
       cm.joinedAt ASC`,
    [clubId]
  )).rows as any[];

  const members: ClubMember[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    userId: r.userid,
    username: publicDisplayName(r.display_name),
    role: r.role,
    joinedAt: r.joinedat,
    status: r.status,
  }));

  return { success: true, members };
}

export async function getMyClubs(
  userId: number
): Promise<{ success: boolean; clubs: ClubInfo[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    `SELECT c.*, cm.role as myRole,
      (SELECT COUNT(*)::int FROM club_members WHERE clubId = c.id AND status = 'active') as memberCount
     FROM clubs c
     JOIN club_members cm ON c.id = cm.clubId
     WHERE cm.userId = $1 AND cm.status = 'active'
     ORDER BY cm.joinedAt DESC`,
    [userId]
  )).rows as any[];

  const clubs: ClubInfo[] = await Promise.all(rows.map(async (r) => ({
    id: r.id,
    clubCode: r.clubcode,
    name: r.name,
    description: r.description,
    ownerId: r.ownerid,
    ownerName: await getUsername(r.ownerid),
    settings: JSON.parse(r.settings || '{}'),
    memberCount: r.membercount,
    createdAt: r.createdat,
    myRole: r.myrole,
    badge: r.badge || '♠',
    clubLevel: r.clublevel || 1,
    clubXp: r.clubxp || 0,
  })));

  return { success: true, clubs };
}

export async function approveMember(
  managerId: number,
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string; referrerUserId?: number; refereeUserId?: number; rewardAmount?: number }> {
  const managerRole = await getMemberRole(clubId, managerId);
  if (!managerRole || (managerRole !== 'owner' && managerRole !== 'manager')) {
    return { success: false, error: 'Only owners and managers can approve members' };
  }

  const pool = getPool();
  const result = await pool.query(
    'UPDATE club_members SET status = $1 WHERE clubId = $2 AND userId = $3 AND status = $4 RETURNING referred_by',
    ['active', clubId, userId, 'pending']
  );

  if (result.rowCount === 0) {
    return { success: false, error: 'No pending request found for this user' };
  }

  // Platform sweep 2 (2026-12-22, ps-rest-6) — a request that came by a referral earns the
  // referral reward now (joinByReferral defers it while approval is required): the same
  // once-per-referee ledger; the caller credits the wallets, as for a referral join.
  const referredBy = Number((result.rows[0] as any)?.referred_by) || 0;
  if (referredBy > 0 && referredBy !== userId) {
    let granted = false;
    try {
      const ins = await pool.query(
        `INSERT INTO referral_reward_grants (refereeId, referrerId, clubId) VALUES ($1, $2, $3)
         ON CONFLICT (refereeId) DO NOTHING RETURNING refereeId`,
        [userId, referredBy, clubId]
      );
      granted = (ins.rowCount || 0) > 0;
    } catch { granted = false; }
    if (granted) return { success: true, referrerUserId: referredBy, refereeUserId: userId, rewardAmount: 500 };
  }

  return { success: true };
}

export async function removeMember(
  managerId: number,
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const managerRole = await getMemberRole(clubId, managerId);
  if (!managerRole || (managerRole !== 'owner' && managerRole !== 'manager')) {
    return { success: false, error: 'Only owners and managers can remove members' };
  }

  // Managers can't remove owners or other managers
  const targetRole = await getMemberRole(clubId, userId);
  if (targetRole === 'owner') {
    return { success: false, error: 'Cannot remove the club owner' };
  }
  if (targetRole === 'manager' && managerRole !== 'owner') {
    return { success: false, error: 'Only the owner can remove managers' };
  }

  const pool = getPool();
  await pool.query('UPDATE club_members SET status = $1 WHERE clubId = $2 AND userId = $3', ['banned', clubId, userId]);
  return { success: true };
}

export async function promoteToManager(
  ownerId: number,
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== ownerId) {
    return { success: false, error: 'Only the club owner can promote members' };
  }

  const pool = getPool();
  const result = await pool.query(
    'UPDATE club_members SET role = $1 WHERE clubId = $2 AND userId = $3 AND status = $4',
    ['manager', clubId, userId, 'active']
  );

  if (result.rowCount === 0) {
    return { success: false, error: 'Member not found or not active' };
  }

  return { success: true };
}

// 2026-07-07 gap-fill — the reverse of promoteToManager. Previously a
// mis-promoted manager was permanent (no demote path existed anywhere).
// Owner-only; refuses to demote the owner themselves.
export async function demoteToMember(
  ownerId: number,
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== ownerId) {
    return { success: false, error: 'Only the club owner can demote managers' };
  }
  if (club.ownerId === userId) {
    return { success: false, error: 'Cannot demote the club owner' };
  }

  const pool = getPool();
  const result = await pool.query(
    'UPDATE club_members SET role = $1 WHERE clubId = $2 AND userId = $3 AND status = $4',
    ['member', clubId, userId, 'active']
  );

  if (result.rowCount === 0) {
    return { success: false, error: 'Member not found or not active' };
  }

  return { success: true };
}

export async function createClubTable(
  managerId: number,
  clubId: number,
  config: {
    tableName: string;
    variant?: string;
    smallBlind?: number;
    bigBlind?: number;
    minBuyIn?: number;
    maxBuyIn?: number;
    maxSeats?: number;
  }
): Promise<{ success: boolean; error?: string; table?: ClubTable }> {
  const role = await getMemberRole(clubId, managerId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can create tables' };
  }

  if (!config.tableName || config.tableName.trim().length < 2) {
    return { success: false, error: 'Table name must be at least 2 characters' };
  }

  try {
    return { success: true, table: await insertClubTableRow(clubId, config) };
  } catch (err: any) {
    console.error('[Clubs] Create table error:', err);
    return { success: false, error: 'Failed to create table' };
  }
}

/** The club_tables row itself (createClubTable after its checks; a scheduled table when it fires — F104). */
async function insertClubTableRow(
  clubId: number,
  config: { tableName: string; variant?: string; smallBlind?: number; bigBlind?: number; minBuyIn?: number; maxBuyIn?: number; maxSeats?: number }
): Promise<ClubTable> {
  const pool = getPool();
  const sb = config.smallBlind || 5;
  const bb = config.bigBlind || 10;
  const minBuy = config.minBuyIn || bb * 20;
  const maxBuy = config.maxBuyIn || bb * 100;
  const maxSeats = Math.min(9, Math.max(2, config.maxSeats || 9));
  const variant = config.variant || 'texas-holdem';

  const result = await pool.query(
    `INSERT INTO club_tables (clubId, tableName, variant, smallBlind, bigBlind, minBuyIn, maxBuyIn, maxSeats)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [clubId, config.tableName.trim(), variant, sb, bb, minBuy, maxBuy, maxSeats]
  );

  return {
    id: result.rows[0].id as number,
    clubId,
    tableName: config.tableName.trim(),
    variant,
    smallBlind: sb,
    bigBlind: bb,
    minBuyIn: minBuy,
    maxBuyIn: maxBuy,
    maxSeats,
    isActive: true,
  };
}

/**
 * 2026-10-21 (gameplay F104) — the REAL club table a scheduled table fires as
 * (the Activate button and the auto-fire sweep): a club_tables row of the
 * SCHEDULE's club, so it is listed (getClubTables) and joinable
 * (joinClubTable). It used to be a bare runtime table with no row — no member
 * could ever sit there, it ran bots-only for good, and a recurring schedule
 * added one more each day. A recurring series keeps ONE table: the row an
 * earlier occurrence made is reused while it is open (scheduled_tables
 * .clubTableId, carried to the next occurrence by rescheduleRecurring). No role
 * re-check — the schedule was authorised when it was made.
 */
export async function clubTableForScheduledTable(
  scheduledId: number,
  clubId: number,
  config: { tableName: string; variant?: string; smallBlind?: number; bigBlind?: number; minBuyIn?: number; maxBuyIn?: number; maxSeats?: number }
): Promise<ClubTable> {
  const pool = getPool();
  const st = (await pool.query('SELECT clubTableId FROM scheduled_tables WHERE id = $1', [scheduledId])).rows[0] as any;
  const priorId = Number(st?.clubtableid);
  if (Number.isInteger(priorId) && priorId > 0) {
    const prior = await getClubTableById(priorId);
    if (prior && prior.isActive && prior.clubId === clubId) return prior;
  }
  const row = await insertClubTableRow(clubId, config);
  await pool.query('UPDATE scheduled_tables SET clubTableId = $1 WHERE id = $2', [row.id, scheduledId]);
  return row;
}

export async function getClubTables(
  clubId: number
): Promise<{ success: boolean; error?: string; tables?: ClubTable[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM club_tables WHERE clubId = $1 AND isActive = 1',
    [clubId]
  )).rows as any[];

  const tables: ClubTable[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    tableName: r.tablename,
    variant: r.variant,
    smallBlind: r.smallblind,
    bigBlind: r.bigblind,
    minBuyIn: r.minbuyin,
    maxBuyIn: r.maxbuyin,
    maxSeats: r.maxseats,
    isActive: r.isactive === 1,
    tableId: r.tableid || undefined,
  }));

  return { success: true, tables };
}

export async function updateClubTableId(clubTableId: number, runtimeTableId: string): Promise<void> {
  const pool = getPool();
  await pool.query('UPDATE club_tables SET tableId = $1 WHERE id = $2', [runtimeTableId, clubTableId]);
}

export async function removeClubTable(clubTableId: number): Promise<void> {
  const pool = getPool();
  await pool.query('UPDATE club_tables SET isActive = 0 WHERE id = $1', [clubTableId]);
}

export async function updateClubSettings(
  ownerId: number,
  clubId: number,
  newSettings: Partial<ClubSettings> & { name?: string; description?: string }
): Promise<{ success: boolean; error?: string; club?: ClubInfo }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== ownerId) {
    return { success: false, error: 'Only the club owner can update settings' };
  }

  const pool = getPool();
  const updatedSettings: ClubSettings = {
    rake: newSettings.rake ?? club.settings.rake,
    maxMembers: newSettings.maxMembers ?? club.settings.maxMembers,
    isPrivate: newSettings.isPrivate ?? club.settings.isPrivate,
    requireApproval: newSettings.requireApproval ?? club.settings.requireApproval,
  };

  const updatedName = newSettings.name?.trim() || club.name;
  const updatedDesc = newSettings.description !== undefined ? newSettings.description.trim() : club.description;

  await pool.query(
    'UPDATE clubs SET name = $1, description = $2, settings = $3 WHERE id = $4',
    [updatedName, updatedDesc, JSON.stringify(updatedSettings), clubId]
  );

  const memberCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [clubId, 'active'])).rows[0] as any).cnt;

  return {
    success: true,
    club: {
      id: clubId,
      clubCode: club.clubCode,
      name: updatedName,
      description: updatedDesc,
      ownerId,
      ownerName: await getUsername(ownerId),
      settings: updatedSettings,
      memberCount,
      createdAt: club.createdAt,
    },
  };
}

/**
 * 2026-10-21 (gameplay F103) — deleting a club no longer destroys its club
 * tournaments' buy-ins. `DELETE FROM clubs` cascades to club_tournaments and on
 * to club_tournament_registrations (ON DELETE CASCADE): every PAID registration
 * vanished unrefunded, and a RUNNING club tournament lost the row its prize /
 * refund settlement is guarded by (CLUB_TOURNAMENT_OUTCOME_GUARD) — its prizes
 * could never be paid. Now ONE transaction: the club row and its tournament
 * rows are locked (a concurrent registration / start / new tournament waits,
 * then finds nothing); a RUNNING tournament refuses the delete
 * (club_tournament_running — delete it after it finishes); every tournament not
 * yet started is cancelled and each registration refunded what it paid (the
 * cancelClubTournament statements); then the club goes. `cancelled` / `refunded`
 * list them for the caller's audit / notices.
 */
export async function deleteClub(
  ownerId: number,
  clubId: number
): Promise<{ success: boolean; error?: string; code?: string; cancelled?: number[]; refunded?: Array<{ tournamentId: number; userId: number; paid: number }> }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== ownerId) {
    return { success: false, error: 'Only the club owner can delete the club' };
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const own = await client.query('SELECT id FROM clubs WHERE id = $1 AND ownerId = $2 FOR UPDATE', [clubId, ownerId]);
    if (!own.rowCount) { await client.query('ROLLBACK'); return { success: false, error: 'Only the club owner can delete the club' }; }
    const tourneys = (await client.query('SELECT id, status FROM club_tournaments WHERE clubId = $1 FOR UPDATE', [clubId])).rows as any[];
    if (tourneys.some((t) => t.status === 'running')) {
      await client.query('ROLLBACK');
      return { success: false, error: 'A club tournament is in play — delete the club after it finishes.', code: 'club_tournament_running' };
    }
    const refunded: Array<{ tournamentId: number; userId: number; paid: number }> = [];
    const cancelled: number[] = [];
    for (const t of tourneys) {
      if (t.status !== 'registering' && t.status !== 'scheduled') continue;
      const tid = Number(t.id);
      const claim = await client.query(
        `UPDATE club_tournaments SET status = 'cancelled' WHERE id = $1 AND status IN ('registering', 'scheduled') RETURNING id`,
        [tid]
      );
      if (!claim.rowCount) continue;
      cancelled.push(tid);
      const regs = await client.query(
        'DELETE FROM club_tournament_registrations WHERE tournamentId = $1 AND transferredAt IS NULL RETURNING userId, paid',
        [tid]
      );
      for (const r of regs.rows as any[]) {
        const paid = Math.max(0, Number(r.paid) || 0);
        if (paid > 0) await client.query('UPDATE users SET chips = chips + $1 WHERE id = $2', [paid, r.userid]);
        refunded.push({ tournamentId: tid, userId: Number(r.userid), paid });
      }
    }
    await client.query('DELETE FROM club_members WHERE clubId = $1', [clubId]);
    await client.query('DELETE FROM club_tables WHERE clubId = $1', [clubId]);
    await client.query('DELETE FROM clubs WHERE id = $1', [clubId]);
    await client.query('COMMIT');
    return { success: true, cancelled, refunded };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Clubs] delete club failed:', err?.message || err);
    return { success: false, error: 'Could not delete the club — nothing was changed. Please try again.', code: 'delete_failed' };
  } finally {
    client.release();
  }
}

export async function searchClubs(
  query: string
): Promise<{ success: boolean; clubs: ClubInfo[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    `SELECT c.*,
      (SELECT COUNT(*)::int FROM club_members WHERE clubId = c.id AND status = 'active') as memberCount
     FROM clubs c
     WHERE c.name ILIKE $1 AND (c.settings::jsonb ->> 'isPrivate') = 'false'
     ORDER BY memberCount DESC
     LIMIT 20`,
    [`%${query}%`]
  )).rows as any[];

  const clubs: ClubInfo[] = await Promise.all(rows.map(async (r) => ({
    id: r.id,
    clubCode: r.clubcode,
    name: r.name,
    description: r.description,
    ownerId: r.ownerid,
    ownerName: await getUsername(r.ownerid),
    settings: JSON.parse(r.settings || '{}'),
    memberCount: r.membercount,
    createdAt: r.createdat,
  })));

  return { success: true, clubs };
}

export async function isClubMember(clubId: number, userId: number): Promise<boolean> {
  const role = await getMemberRole(clubId, userId);
  return role !== null;
}

export async function getClubTableById(clubTableId: number): Promise<ClubTable | null> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM club_tables WHERE id = $1', [clubTableId])).rows[0] as any;
  if (!row) return null;
  return {
    id: row.id,
    clubId: row.clubid,
    tableName: row.tablename,
    variant: row.variant,
    smallBlind: row.smallblind,
    bigBlind: row.bigblind,
    minBuyIn: row.minbuyin,
    maxBuyIn: row.maxbuyin,
    maxSeats: row.maxseats,
    isActive: row.isactive === 1,
    tableId: row.tableid || undefined,
  };
}

// ========== Club Messages ==========

export async function sendClubMessage(
  clubId: number,
  userId: number,
  username: string,
  message: string,
  type: 'chat' | 'announcement' | 'system' = 'chat'
): Promise<{ success: boolean; error?: string; message?: ClubMessage }> {
  if (!message || message.trim().length === 0) {
    return { success: false, error: 'Message cannot be empty' };
  }

  const pool = getPool();
  try {
    const isPinned = type === 'announcement' ? 1 : 0;
    const result = await pool.query(
      'INSERT INTO club_messages (clubId, userId, username, message, type, isPinned) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [clubId, userId, username, message.trim(), type, isPinned]
    );

    const msg: ClubMessage = {
      id: result.rows[0].id as number,
      clubId,
      userId,
      username,
      message: message.trim(),
      type,
      isPinned,
      createdAt: new Date().toISOString(),
    };

    return { success: true, message: msg };
  } catch (err: any) {
    console.error('[Clubs] Send message error:', err);
    return { success: false, error: 'Failed to send message' };
  }
}

export async function getClubMessages(
  clubId: number,
  limit: number = 50
): Promise<{ success: boolean; messages: ClubMessage[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM club_messages WHERE clubId = $1 ORDER BY createdAt DESC LIMIT $2',
    [clubId, limit]
  )).rows as any[];

  const messages: ClubMessage[] = rows.reverse().map((r) => ({
    id: r.id,
    clubId: r.clubid,
    userId: r.userid,
    username: r.username,
    message: r.message,
    type: r.type,
    isPinned: r.ispinned,
    createdAt: r.createdat,
  }));

  return { success: true, messages };
}

export async function pinMessage(
  clubId: number,
  messageId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const result = await pool.query(
    'UPDATE club_messages SET isPinned = 1 WHERE id = $1 AND clubId = $2',
    [messageId, clubId]
  );
  if (result.rowCount === 0) {
    return { success: false, error: 'Message not found' };
  }
  return { success: true };
}

export async function unpinMessage(
  clubId: number,
  messageId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const result = await pool.query(
    'UPDATE club_messages SET isPinned = 0 WHERE id = $1 AND clubId = $2',
    [messageId, clubId]
  );
  if (result.rowCount === 0) {
    return { success: false, error: 'Message not found' };
  }
  return { success: true };
}

export async function getAnnouncements(
  clubId: number
): Promise<{ success: boolean; announcements: ClubMessage[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    "SELECT * FROM club_messages WHERE clubId = $1 AND (type = 'announcement' OR isPinned = 1) ORDER BY createdAt DESC LIMIT 10",
    [clubId]
  )).rows as any[];

  const announcements: ClubMessage[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    userId: r.userid,
    username: r.username,
    message: r.message,
    type: r.type,
    isPinned: r.ispinned,
    createdAt: r.createdat,
  }));

  return { success: true, announcements };
}

// ========== Club Stats / Leaderboard ==========

export async function updateClubStats(
  clubId: number,
  userId: number,
  data: { handsPlayed?: number; chipsWon?: number; chipsLost?: number; biggestPot?: number; tournamentsWon?: number }
): Promise<{ success: boolean }> {
  const pool = getPool();
  const username = await getUsername(userId);

  // Platform sweep 2 (2026-12-22, ps-rest-7) — ONE statement, additive in SQL (biggestPot a
  // GREATEST ratchet): the SELECT-then-UPDATE lost a hand when two finished at once (both read
  // the same row and the second write overwrote the first), and two first hands both INSERTed
  // (the second hit UNIQUE(clubId, userId) and was dropped).
  await pool.query(
    `INSERT INTO club_stats (clubId, userId, username, handsPlayed, chipsWon, chipsLost, biggestPot, tournamentsWon)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (clubId, userId) DO UPDATE SET
       username = EXCLUDED.username,
       handsPlayed = club_stats.handsPlayed + EXCLUDED.handsPlayed,
       chipsWon = club_stats.chipsWon + EXCLUDED.chipsWon,
       chipsLost = club_stats.chipsLost + EXCLUDED.chipsLost,
       biggestPot = GREATEST(club_stats.biggestPot, EXCLUDED.biggestPot),
       tournamentsWon = club_stats.tournamentsWon + EXCLUDED.tournamentsWon,
       updatedAt = now()`,
    [clubId, userId, username, data.handsPlayed || 0, data.chipsWon || 0, data.chipsLost || 0, data.biggestPot || 0, data.tournamentsWon || 0]
  );

  return { success: true };
}

export async function getClubLeaderboard(
  clubId: number,
  period: 'today' | 'week' | 'alltime' = 'alltime'
): Promise<{ success: boolean; leaderboard: ClubStat[] }> {
  const pool = getPool();

  // For simplicity, alltime uses club_stats directly.
  // period filtering would require per-hand timestamped data; approximate with updatedAt
  let dateFilter = '';
  if (period === 'today') {
    dateFilter = "AND updatedAt >= now() - interval '1 day'";
  } else if (period === 'week') {
    dateFilter = "AND updatedAt >= now() - interval '7 days'";
  }

  const rows = (await pool.query(
    `SELECT * FROM club_stats WHERE clubId = $1 ${dateFilter} ORDER BY chipsWon DESC LIMIT 50`,
    [clubId]
  )).rows as any[];

  const leaderboard: ClubStat[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    userId: r.userid,
    username: r.username,
    handsPlayed: r.handsplayed,
    chipsWon: r.chipswon,
    chipsLost: r.chipslost,
    biggestPot: r.biggestpot,
    tournamentsWon: r.tournamentswon,
    updatedAt: r.updatedat,
  }));

  return { success: true, leaderboard };
}

export async function getClubStatistics(
  clubId: number
): Promise<{ success: boolean; statistics: { totalMembers: number; totalHandsPlayed: number; biggestPotEver: number; mostActivePlayer: string; clubAge: string } }> {
  const pool = getPool();

  const totalMembers = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [clubId, 'active'])).rows[0] as any).cnt;

  const statsAgg = (await pool.query(
    'SELECT COALESCE(SUM(handsPlayed), 0)::int as totalHands, COALESCE(MAX(biggestPot), 0)::int as bigPot FROM club_stats WHERE clubId = $1',
    [clubId]
  )).rows[0] as any;

  const mostActive = (await pool.query(
    'SELECT username FROM club_stats WHERE clubId = $1 ORDER BY handsPlayed DESC LIMIT 1',
    [clubId]
  )).rows[0] as any;

  const club = (await pool.query('SELECT createdAt FROM clubs WHERE id = $1', [clubId])).rows[0] as any;
  const clubCreated = club?.createdat || '';
  let clubAge = 'Unknown';
  if (clubCreated) {
    const diff = Date.now() - new Date(clubCreated).getTime();
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    clubAge = days <= 0 ? 'Today' : `${days} day${days === 1 ? '' : 's'}`;
  }

  return {
    success: true,
    statistics: {
      totalMembers,
      totalHandsPlayed: statsAgg.totalhands,
      biggestPotEver: statsAgg.bigpot,
      mostActivePlayer: mostActive?.username || 'N/A',
      clubAge,
    },
  };
}

// ========== Club Activity Feed ==========

export async function addActivity(
  clubId: number,
  type: 'member_join' | 'member_leave' | 'big_win' | 'tournament' | 'announcement',
  data: Record<string, any>
): Promise<{ success: boolean }> {
  const pool = getPool();
  try {
    await pool.query(
      'INSERT INTO club_activity (clubId, type, data) VALUES ($1, $2, $3)',
      [clubId, type, JSON.stringify(data)]
    );
    return { success: true };
  } catch (err: any) {
    console.error('[Clubs] Add activity error:', err);
    return { success: false };
  }
}

export async function getActivityFeed(
  clubId: number,
  limit: number = 20
): Promise<{ success: boolean; activities: ClubActivityItem[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM club_activity WHERE clubId = $1 ORDER BY createdAt DESC LIMIT $2',
    [clubId, limit]
  )).rows as any[];

  const activities: ClubActivityItem[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    type: r.type,
    data: r.data,
    createdAt: r.createdat,
  }));

  return { success: true, activities };
}

// ========== Club Tournaments ==========
// 2026-10-11 (.online R2, TOURNEY-14) — played for real: the buy-in is charged
// at registration (atomically with the registration row, `paid`), refunded
// exactly once on unregister / cancel (atomically with the row's removal); the
// start (owner / manager) moves every paid registration into a real
// TournamentManager tournament (index.ts) — `transferredAt` marks the money as
// the live tournament's from then on (its prizes, or its refunds if it is
// cancelled / voided).

export async function createClubTournament(
  clubId: number,
  managerId: number,
  config: {
    name: string;
    format?: 'freezeout' | 'rebuy' | 'bounty';
    blindStructure?: { level: number; smallBlind: number; bigBlind: number; ante: number; duration: number }[];
    buyIn?: number;
    startingChips?: number;
    maxPlayers?: number;
    scheduledAt: string;
  }
): Promise<{ success: boolean; error?: string; tournament?: ClubTournament }> {
  const role = await getMemberRole(clubId, managerId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can create tournaments' };
  }
  if (!config || typeof config.name !== 'string' || config.name.trim().length < 2) {
    return { success: false, error: 'Tournament name must be at least 2 characters' };
  }

  const pool = getPool();
  const format = config.format === 'rebuy' || config.format === 'bounty' ? config.format : 'freezeout';
  const blindStructure = Array.isArray(config.blindStructure) && config.blindStructure.length > 0 ? config.blindStructure.slice(0, 40) : [
    { level: 1, smallBlind: 25, bigBlind: 50, ante: 0, duration: 15 },
    { level: 2, smallBlind: 50, bigBlind: 100, ante: 0, duration: 15 },
    { level: 3, smallBlind: 100, bigBlind: 200, ante: 25, duration: 15 },
  ];
  // R2 — whole numbers in range (a free club tournament, buyIn 0, is real: it
  // used to become 100 through `|| 100`).
  const { buyIn, startingChips, maxPlayers } = clubTournamentNumbers(config);
  const name = config.name.trim().slice(0, 60);
  const scheduledAt = typeof config.scheduledAt === 'string' && config.scheduledAt ? config.scheduledAt.slice(0, 40) : new Date().toISOString();

  try {
    const result = await pool.query(
      `INSERT INTO club_tournaments (clubId, name, format, blindStructure, buyIn, startingChips, maxPlayers, status, scheduledAt, createdBy)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'registering', $8, $9) RETURNING id`,
      [clubId, name, format, JSON.stringify(blindStructure), buyIn, startingChips, maxPlayers, scheduledAt, managerId]
    );

    const tournament: ClubTournament = {
      id: result.rows[0].id as number,
      clubId,
      name,
      format,
      blindStructure,
      buyIn,
      startingChips,
      maxPlayers,
      status: 'registering',
      scheduledAt,
      startedAt: null,
      createdBy: managerId,
      registeredCount: 0,
    };

    return { success: true, tournament };
  } catch (err: any) {
    console.error('[Clubs] Create tournament error:', err);
    return { success: false, error: 'Failed to create tournament' };
  }
}

export async function getClubTournaments(
  clubId: number
): Promise<{ success: boolean; error?: string; tournaments?: ClubTournament[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    `SELECT ct.*,
      (SELECT COUNT(*)::int FROM club_tournament_registrations WHERE tournamentId = ct.id) as registeredCount
     FROM club_tournaments ct
     WHERE ct.clubId = $1
     ORDER BY ct.scheduledAt DESC`,
    [clubId]
  )).rows as any[];

  const tournaments: ClubTournament[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    name: r.name,
    format: r.format,
    blindStructure: JSON.parse(r.blindstructure || '[]'),
    buyIn: r.buyin,
    startingChips: r.startingchips,
    maxPlayers: r.maxplayers,
    status: r.status,
    scheduledAt: r.scheduledat,
    startedAt: r.startedat,
    createdBy: r.createdby,
    registeredCount: r.registeredcount || 0,
    liveTournamentId: r.livetournamentid ?? null,
  }));

  return { success: true, tournaments };
}

/**
 * Register (or, when already registered, UNregister — the toggle the client
 * uses) for a club tournament. R2: the buy-in is charged in the SAME
 * transaction as the registration row (`paid`), and an unregister refunds
 * exactly what that row paid, in the same transaction as its removal — never
 * a registration without its charge, never a refund twice.
 */
export async function registerForClubTournament(
  tournamentId: number,
  userId: number
): Promise<{ success: boolean; error?: string; code?: string; registered?: boolean; charged?: number; refunded?: number }> {
  const pool = getPool();
  const tourney = (await pool.query('SELECT * FROM club_tournaments WHERE id = $1', [tournamentId])).rows[0] as any;
  if (!tourney) return { success: false, error: 'Tournament not found', code: 'tournament_not_found' };
  if (tourney.status !== 'registering') return { success: false, error: 'Tournament is not accepting registrations', code: 'registration_closed' };

  if (!(await isClubMember(tourney.clubid, userId))) {
    return { success: false, error: 'You must be a club member to register', code: 'not_a_member' };
  }

  const existing = (await pool.query('SELECT id FROM club_tournament_registrations WHERE tournamentId = $1 AND userId = $2', [tournamentId, userId])).rows[0];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (existing) {
      // Unregister: the row and its refund together (only before the start).
      const del = await client.query(
        `DELETE FROM club_tournament_registrations
          WHERE tournamentId = $1 AND userId = $2 AND transferredAt IS NULL
            AND (SELECT status FROM club_tournaments WHERE id = $1) = 'registering'
          RETURNING paid`,
        [tournamentId, userId]
      );
      if (!del.rowCount) { await client.query('ROLLBACK'); return { success: false, error: 'Tournament is not accepting registrations', code: 'registration_closed' }; }
      const paid = Math.max(0, Number(del.rows[0].paid) || 0);
      if (paid > 0) await client.query('UPDATE users SET chips = chips + $1 WHERE id = $2', [paid, userId]);
      await client.query('COMMIT');
      return { success: true, registered: false, refunded: paid };
    }
    // Platform sweep 2 (2026-12-22, ps-rest-8) — the tournament row is LOCKED before the field
    // is counted: two registrations at once both counted maxPlayers - 1 (READ COMMITTED) and both
    // went in, a field over its cap. The cap and the status are read from the locked row.
    const locked = (await client.query('SELECT status, maxPlayers FROM club_tournaments WHERE id = $1 FOR UPDATE', [tournamentId])).rows[0] as any;
    if (!locked || locked.status !== 'registering') { await client.query('ROLLBACK'); return { success: false, error: 'Tournament is not accepting registrations', code: 'registration_closed' }; }
    const regCount = ((await client.query('SELECT COUNT(*)::int as cnt FROM club_tournament_registrations WHERE tournamentId = $1', [tournamentId])).rows[0] as any).cnt;
    if (regCount >= Number(locked.maxplayers)) { await client.query('ROLLBACK'); return { success: false, error: 'Tournament is full', code: 'tournament_full' }; }
    const buyIn = Math.max(0, Math.floor(Number(tourney.buyin) || 0));
    if (buyIn > 0) {
      const charged = await client.query('UPDATE users SET chips = chips - $1 WHERE id = $2 AND chips >= $1', [buyIn, userId]);
      if (!charged.rowCount) {
        await client.query('ROLLBACK');
        return { success: false, error: `You need ${buyIn.toLocaleString()} chips to enter this tournament`, code: 'insufficient_chips' };
      }
    }
    const ins = await client.query(
      `INSERT INTO club_tournament_registrations (tournamentId, userId, paid)
       SELECT $1, $2, $3 WHERE (SELECT status FROM club_tournaments WHERE id = $1) = 'registering'
       ON CONFLICT (tournamentId, userId) DO NOTHING
       RETURNING id`,
      [tournamentId, userId, buyIn]
    );
    if (!ins.rowCount) {
      // Registered meanwhile (another tab) or no longer registering: nothing charged.
      await client.query('ROLLBACK');
      return { success: false, error: 'Tournament is not accepting registrations', code: 'registration_closed' };
    }
    await client.query('COMMIT');
    return { success: true, registered: true, charged: buyIn };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Clubs] club tournament registration failed:', err?.message || err);
    return { success: false, error: 'Registration failed — no chips were moved. Please try again.', code: 'registration_failed' };
  } finally {
    client.release();
  }
}

/**
 * R2 — the START (owner / manager): the row moves registering → running and
 * every PAID registration is marked transferred (its buy-in now belongs to the
 * live tournament the caller creates) in ONE transaction. Needs two paid
 * registrations. A registration that paid less than the buy-in (none exist —
 * pre-R2 registrations were free) is removed and refunded what it paid, never
 * entered for free.
 */
export async function startClubTournament(
  tournamentId: number,
  userId: number
): Promise<{
  success: boolean; error?: string; code?: string;
  tournament?: { id: number; clubId: number; name: string; buyIn: number; startingChips: number; blindStructure: string };
  entrants?: Array<{ userId: number; paid: number }>;
  refunded?: Array<{ userId: number; paid: number }>;
}> {
  const pool = getPool();
  const tourney = (await pool.query('SELECT * FROM club_tournaments WHERE id = $1', [tournamentId])).rows[0] as any;
  if (!tourney) return { success: false, error: 'Tournament not found', code: 'tournament_not_found' };

  const role = await getMemberRole(tourney.clubid, userId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can start tournaments', code: 'not_allowed' };
  }
  if (tourney.status !== 'registering') {
    return { success: false, error: 'Tournament cannot be started in current state', code: 'registration_closed' };
  }
  const buyIn = Math.max(0, Math.floor(Number(tourney.buyin) || 0));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `UPDATE club_tournaments SET status = 'running', startedAt = now() WHERE id = $1 AND status = 'registering' RETURNING id`,
      [tournamentId]
    );
    if (!claim.rowCount) { await client.query('ROLLBACK'); return { success: false, error: 'Tournament cannot be started in current state', code: 'registration_closed' }; }
    const moved = await client.query(
      `UPDATE club_tournament_registrations SET transferredAt = now()
        WHERE tournamentId = $1 AND transferredAt IS NULL AND paid >= $2
        RETURNING userId, paid`,
      [tournamentId, buyIn]
    );
    if ((moved.rowCount || 0) < 2) {
      await client.query('ROLLBACK');
      return { success: false, error: 'At least 2 registered players are needed to start', code: 'not_enough_players' };
    }
    const stray = await client.query(
      'DELETE FROM club_tournament_registrations WHERE tournamentId = $1 AND transferredAt IS NULL RETURNING userId, paid',
      [tournamentId]
    );
    const refunded: Array<{ userId: number; paid: number }> = [];
    for (const r of stray.rows as any[]) {
      const paid = Math.max(0, Number(r.paid) || 0);
      if (paid > 0) await client.query('UPDATE users SET chips = chips + $1 WHERE id = $2', [paid, r.userid]);
      refunded.push({ userId: Number(r.userid), paid });
    }
    await client.query('COMMIT');
    return {
      success: true,
      tournament: {
        id: tourney.id, clubId: tourney.clubid, name: tourney.name, buyIn,
        startingChips: Number(tourney.startingchips) || 5000, blindStructure: tourney.blindstructure || '[]',
      },
      entrants: (moved.rows as any[]).map((r) => ({ userId: Number(r.userid), paid: Number(r.paid) || 0 })),
      refunded,
    };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Clubs] club tournament start failed:', err?.message || err);
    return { success: false, error: 'Could not start the tournament — please try again.', code: 'start_failed' };
  } finally {
    client.release();
  }
}

/**
 * R2 — CANCEL before the start (owner / manager): the row becomes 'cancelled'
 * and every registration is removed and refunded what it paid — one
 * transaction (each once).
 */
export async function cancelClubTournament(
  tournamentId: number,
  userId: number
): Promise<{ success: boolean; error?: string; code?: string; clubId?: number; refunded?: Array<{ userId: number; paid: number }> }> {
  const pool = getPool();
  const tourney = (await pool.query('SELECT * FROM club_tournaments WHERE id = $1', [tournamentId])).rows[0] as any;
  if (!tourney) return { success: false, error: 'Tournament not found', code: 'tournament_not_found' };
  const role = await getMemberRole(tourney.clubid, userId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can cancel tournaments', code: 'not_allowed' };
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `UPDATE club_tournaments SET status = 'cancelled' WHERE id = $1 AND status IN ('registering', 'scheduled') RETURNING id`,
      [tournamentId]
    );
    if (!claim.rowCount) { await client.query('ROLLBACK'); return { success: false, error: 'Only a tournament that has not started can be cancelled', code: 'registration_closed' }; }
    const regs = await client.query(
      'DELETE FROM club_tournament_registrations WHERE tournamentId = $1 AND transferredAt IS NULL RETURNING userId, paid',
      [tournamentId]
    );
    const refunded: Array<{ userId: number; paid: number }> = [];
    for (const r of regs.rows as any[]) {
      const paid = Math.max(0, Number(r.paid) || 0);
      if (paid > 0) await client.query('UPDATE users SET chips = chips + $1 WHERE id = $2', [paid, r.userid]);
      refunded.push({ userId: Number(r.userid), paid });
    }
    await client.query('COMMIT');
    return { success: true, clubId: tourney.clubid, refunded };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Clubs] club tournament cancel failed:', err?.message || err);
    return { success: false, error: 'Could not cancel the tournament — please try again.', code: 'cancel_failed' };
  } finally {
    client.release();
  }
}

/** R2 — the live tournament a started club tournament plays (index.ts, after creating it). */
export async function setClubTournamentLive(tournamentId: number, liveTournamentId: string): Promise<void> {
  await getPool().query('UPDATE club_tournaments SET liveTournamentId = $1 WHERE id = $2', [liveTournamentId, tournamentId]);
}

/** R2 — a started club tournament's end: 'finished' or 'cancelled' (only from 'running'). */
export async function endClubTournament(tournamentId: number, status: 'finished' | 'cancelled'): Promise<boolean> {
  const r = await getPool().query(`UPDATE club_tournaments SET status = $1 WHERE id = $2 AND status = 'running' RETURNING id`, [status, tournamentId]);
  return (r.rowCount || 0) > 0;
}

/**
 * R2 — club tournaments left 'running' by a previous process (tournaments live
 * in memory): each with its live id and the buy-ins its registrations
 * transferred into it — for the boot sweep's refund.
 */
export async function strandedClubTournaments(): Promise<Array<{ id: number; liveTournamentId: string | null; entrants: Array<{ userId: number; paid: number }> }>> {
  const pool = getPool();
  const rows = (await pool.query(`SELECT id, liveTournamentId FROM club_tournaments WHERE status = 'running'`)).rows as any[];
  const out: Array<{ id: number; liveTournamentId: string | null; entrants: Array<{ userId: number; paid: number }> }> = [];
  for (const r of rows) {
    const regs = (await pool.query(
      'SELECT userId, paid FROM club_tournament_registrations WHERE tournamentId = $1 AND transferredAt IS NOT NULL',
      [r.id]
    )).rows as any[];
    out.push({ id: Number(r.id), liveTournamentId: r.livetournamentid ?? null, entrants: regs.map((x) => ({ userId: Number(x.userid), paid: Number(x.paid) || 0 })) });
  }
  return out;
}

// ========== Club Challenges ==========

export async function createChallenge(
  clubId: number,
  challengerId: number,
  challengedId: number,
  stakes: number
): Promise<{ success: boolean; error?: string; challenge?: ClubChallenge }> {
  if (!(await isClubMember(clubId, challengerId))) {
    return { success: false, error: 'You must be a club member' };
  }
  if (!(await isClubMember(clubId, challengedId))) {
    return { success: false, error: 'Challenged player is not a club member' };
  }
  if (challengerId === challengedId) {
    return { success: false, error: 'You cannot challenge yourself' };
  }

  const pool = getPool();
  const challengerName = await getUsername(challengerId);
  const challengedName = await getUsername(challengedId);

  try {
    const result = await pool.query(
      `INSERT INTO club_challenges (clubId, challengerId, challengerName, challengedId, challengedName, stakes, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING id`,
      [clubId, challengerId, challengerName, challengedId, challengedName, stakes || 0]
    );

    const challenge: ClubChallenge = {
      id: result.rows[0].id as number,
      clubId,
      challengerId,
      challengerName,
      challengedId,
      challengedName,
      stakes: stakes || 0,
      status: 'pending',
      winnerId: null,
      createdAt: new Date().toISOString(),
    };

    return { success: true, challenge };
  } catch (err: any) {
    console.error('[Clubs] Create challenge error:', err);
    return { success: false, error: 'Failed to create challenge' };
  }
}

export async function acceptChallenge(
  challengeId: number,
  userId: number
): Promise<{ success: boolean; error?: string; challenge?: { id: number; clubId: number; challengerId: number; challengedId: number; stakes: number } }> {
  const pool = getPool();
  const ch = (await pool.query('SELECT * FROM club_challenges WHERE id = $1', [challengeId])).rows[0] as any;
  if (!ch) return { success: false, error: 'Challenge not found' };
  if (ch.challengedid !== userId) return { success: false, error: 'Only the challenged player can accept' };
  if (ch.status !== 'pending') return { success: false, error: 'Challenge is not pending' };

  // Guarded transition so a double-accept can't spawn two tables.
  const upd = await pool.query(
    `UPDATE club_challenges SET status = 'playing' WHERE id = $1 AND status = 'pending' RETURNING id`,
    [challengeId]
  );
  if ((upd.rowCount || 0) === 0) return { success: false, error: 'Challenge is no longer pending' };
  return {
    success: true,
    challenge: { id: ch.id, clubId: ch.clubid, challengerId: ch.challengerid, challengedId: ch.challengedid, stakes: ch.stakes },
  };
}

/** Link a now-playing challenge to its spawned heads-up table. */
export async function setChallengeTable(challengeId: number, tableId: string): Promise<void> {
  await getPool().query('UPDATE club_challenges SET tableId = $1 WHERE id = $2', [tableId, challengeId]).catch(() => {});
}

/** Mark a challenge finished with its winner (idempotent — only from 'playing'). */
export async function resolveChallenge(challengeId: number, winnerId: number | null): Promise<void> {
  await getPool().query(
    `UPDATE club_challenges SET status = 'completed', winnerId = $1 WHERE id = $2 AND status = 'playing'`,
    [winnerId, challengeId]
  ).catch(() => {});
}

export async function declineChallenge(
  challengeId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const ch = (await pool.query('SELECT * FROM club_challenges WHERE id = $1', [challengeId])).rows[0] as any;
  if (!ch) return { success: false, error: 'Challenge not found' };
  if (ch.challengedid !== userId && ch.challengerid !== userId) {
    return { success: false, error: 'Only participants can decline/cancel a challenge' };
  }
  if (ch.status !== 'pending') return { success: false, error: 'Challenge is not pending' };

  await pool.query('DELETE FROM club_challenges WHERE id = $1', [challengeId]);
  return { success: true };
}

export async function getClubChallenges(
  clubId: number
): Promise<{ success: boolean; error?: string; challenges?: ClubChallenge[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM club_challenges WHERE clubId = $1 ORDER BY createdAt DESC LIMIT 50',
    [clubId]
  )).rows as any[];

  const challenges: ClubChallenge[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    challengerId: r.challengerid,
    challengerName: r.challengername,
    challengedId: r.challengedid,
    challengedName: r.challengedname,
    stakes: r.stakes,
    status: r.status,
    winnerId: r.winnerid,
    tableId: r.tableid || null,
    createdAt: r.createdat,
  }));

  return { success: true, challenges };
}

// ========== Table Scheduling ==========

export async function scheduleTable(
  clubId: number,
  managerId: number,
  config: any,
  time: string,
  recurring: boolean,
  recurrencePattern?: string
): Promise<{ success: boolean; error?: string; scheduledTable?: ScheduledTable }> {
  const role = await getMemberRole(clubId, managerId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can schedule tables' };
  }

  const pool = getPool();
  // 2026-07-07 gap-fill [10] — normalize the client's datetime-local string to a
  // full ISO string BEFORE insert. The auto-fire sweep compares scheduledTime <=
  // now.toISOString() lexically, which is only correct when both sides share the
  // ISO format. Platform sweep 2 (2026-12-22, ps-rest-1) — a naive datetime-local
  // ("2026-07-07T14:30", no zone: what the Schedule Table form sends) is the manager's
  // America/Denver wall time; it was read as server-UTC (Railway runs UTC), so a 7:30 PM
  // table opened at 12:30 PM and the list showed the wrong start. A time with a zone is kept.
  const isoTime = (() => {
    const naive = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(typeof time === 'string' ? time.trim() : '');
    if (naive) {
      const ms = denverWallTimeToMs(Number(naive[1]), Number(naive[2]), Number(naive[3]), Number(naive[4]), Number(naive[5])) + Number(naive[6] || 0) * 1000;
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
    const d = new Date(time); return isNaN(d.getTime()) ? time : d.toISOString();
  })();
  try {
    const result = await pool.query(
      `INSERT INTO scheduled_tables (clubId, tableConfig, scheduledTime, recurring, recurrencePattern, status, createdBy)
       VALUES ($1, $2, $3, $4, $5, 'scheduled', $6) RETURNING id`,
      [clubId, JSON.stringify(config), isoTime, recurring ? 1 : 0, recurrencePattern || null, managerId]
    );

    const st: ScheduledTable = {
      id: result.rows[0].id as number,
      clubId,
      tableConfig: JSON.stringify(config),
      scheduledTime: isoTime,
      recurring,
      recurrencePattern: recurrencePattern || null,
      status: 'scheduled',
      createdBy: managerId,
    };

    return { success: true, scheduledTable: st };
  } catch (err: any) {
    console.error('[Clubs] Schedule table error:', err);
    return { success: false, error: 'Failed to schedule table' };
  }
}

export async function getScheduledTables(
  clubId: number
): Promise<{ success: boolean; error?: string; scheduledTables?: ScheduledTable[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM scheduled_tables WHERE clubId = $1 AND status != $2 ORDER BY scheduledTime ASC',
    [clubId, 'completed']
  )).rows as any[];

  const scheduledTables: ScheduledTable[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    tableConfig: r.tableconfig,
    scheduledTime: r.scheduledtime,
    recurring: r.recurring === 1,
    recurrencePattern: r.recurrencepattern,
    status: r.status,
    createdBy: r.createdby,
  }));

  return { success: true, scheduledTables };
}

export async function activateScheduledTable(
  id: number,
  userId: number
): Promise<{ success: boolean; error?: string; tableConfig?: any; clubId?: number }> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM scheduled_tables WHERE id = $1', [id])).rows[0] as any;
  if (!row) return { success: false, error: 'Scheduled table not found' };

  const role = await getMemberRole(row.clubid, userId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can activate scheduled tables' };
  }

  // 2026-07-07 review fix — ATOMIC claim so a manual Activate can't double-create
  // with the auto-fire sweep (or a double-click). Only proceed if THIS call flips
  // the row from 'scheduled' to 'active'.
  const { rowCount } = await pool.query(
    `UPDATE scheduled_tables SET status = 'active' WHERE id = $1 AND status = 'scheduled'`,
    [id]
  );
  if (!rowCount) return { success: false, error: 'Already activated' };

  // F104 (2026-10-21) — the ROW's club (the one the role check used), never the client's clubId.
  return { success: true, tableConfig: JSON.parse(row.tableconfig || '{}'), clubId: Number(row.clubid) };
}

export async function deleteScheduledTable(
  id: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM scheduled_tables WHERE id = $1', [id])).rows[0] as any;
  if (!row) return { success: false, error: 'Scheduled table not found' };

  const role = await getMemberRole(row.clubid, userId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can delete scheduled tables' };
  }

  await pool.query('DELETE FROM scheduled_tables WHERE id = $1', [id]);
  return { success: true };
}

// 2026-07-07 gap-fill [10] — auto-fire support for scheduled/recurring tables.
// poker-server has no cron; index.ts runs a 60s setInterval sweep that calls
// getDueScheduledTables, creates each due table, marks it activated, and (if
// recurring) spawns the next occurrence as a fresh row.
export async function getDueScheduledTables(now: string): Promise<ScheduledTable[]> {
  const pool = getPool();
  const rows = (await pool.query(
    `SELECT * FROM scheduled_tables WHERE status = 'scheduled' AND scheduledTime <= $1 ORDER BY scheduledTime ASC LIMIT 50`,
    [now]
  )).rows as any[];
  return rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    tableConfig: r.tableconfig,
    scheduledTime: r.scheduledtime,
    recurring: r.recurring === 1,
    recurrencePattern: r.recurrencepattern,
    status: r.status,
    createdBy: r.createdby,
  }));
}

/**
 * 2026-10-21 (gameplay F104) — a claimed ('active') scheduled row whose club
 * table could not be made (a DB error) goes back to 'scheduled': the next
 * sweep / an Activate retries it instead of the occurrence being lost.
 */
export async function releaseScheduledActivation(id: number): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE scheduled_tables SET status = 'scheduled' WHERE id = $1 AND status = 'active'`,
    [id]
  );
  return (rowCount || 0) > 0;
}

// 2026-07-07 review fix — ATOMIC claim. Flips 'scheduled'->'active' only if the
// row is still 'scheduled', and returns whether THIS call won the claim. The
// sweep calls this BEFORE creating the table, so two overlapping sweeps (slow
// DB) can never both create a table for the same row: the loser gets false.
export async function markScheduledActivated(id: number): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE scheduled_tables SET status = 'active' WHERE id = $1 AND status = 'scheduled'`,
    [id]
  );
  return (rowCount || 0) > 0;
}

// Spawn the NEXT occurrence of a recurring row as a brand-new 'scheduled' row so
// the recurrence keeps going without an unbounded/mutated row. No-op for
// non-recurring rows. nextTime = scheduledTime + (weekly ? 7d : 1d).
export async function rescheduleRecurring(id: number): Promise<void> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM scheduled_tables WHERE id = $1', [id])).rows[0] as any;
  if (!row || row.recurring !== 1) return;
  const base = new Date(row.scheduledtime).getTime();
  if (isNaN(base)) return;
  // Platform sweep 2 (2026-12-22, crons-gap-3) — the step is 1 or 7 days on the
  // America/Denver CALENDAR, at the row's Denver wall time: the next occurrence used
  // to be the previous UTC instant + 24 h / 7 x 24 h, so every DST change moved the
  // table an hour (a winter 7:30 PM series opened at 8:30 PM MDT from March on).
  const stepDays = row.recurrencepattern === 'weekly' ? 7 : 1;
  const wall = denverParts(base);
  const subMinuteMs = wall.ss * 1000 + (((base % 1000) + 1000) % 1000);
  const occurrenceMs = (dateKey: string): number => {
    const [y, m, d] = dateKey.split('-').map(Number);
    return denverWallTimeToMs(y, m, d, wall.hh, wall.mm) + subMinuteMs;
  };
  // 2026-07-07 review fix — advance PAST now, not just one step from the old
  // time. Otherwise a row whose scheduledTime is already in the past (server
  // downtime, or a backlog) would produce a next occurrence that is STILL in the
  // past, so the 60s sweep re-fires it every minute — spawning a spurious live
  // table each pass — until the series slowly walks forward to the present.
  // A long backlog starts about one step before now (the same calendar occurrences, fewer walks).
  const now = Date.now();
  const behind = Math.floor((now - base) / (stepDays * 86_400_000)) - 1;
  let dayKey = addDaysToDateKey(denverDateKey(base), stepDays * Math.max(1, behind));
  let nextMs = occurrenceMs(dayKey);
  while (Number.isFinite(nextMs) && nextMs <= now) {
    dayKey = addDaysToDateKey(dayKey, stepDays);
    nextMs = occurrenceMs(dayKey);
  }
  if (!Number.isFinite(nextMs)) return;
  const nextTime = new Date(nextMs).toISOString();
  // F104 (2026-10-21) — the next occurrence fires as the same club table (clubTableId).
  await pool.query(
    `INSERT INTO scheduled_tables (clubId, tableConfig, scheduledTime, recurring, recurrencePattern, status, createdBy, clubTableId)
     VALUES ($1, $2, $3, $4, $5, 'scheduled', $6, $7)`,
    [row.clubid, row.tableconfig, nextTime, row.recurring, row.recurrencepattern || null, row.createdby, row.clubtableid ?? null]
  );
}

// ========== Custom Blind Structures ==========

export async function createBlindStructure(
  clubId: number,
  managerId: number,
  name: string,
  levels: BlindLevel[]
): Promise<{ success: boolean; error?: string; structure?: BlindStructure }> {
  const role = await getMemberRole(clubId, managerId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can create blind structures' };
  }
  if (!name || name.trim().length < 2) {
    return { success: false, error: 'Name must be at least 2 characters' };
  }
  if (!levels || levels.length === 0) {
    return { success: false, error: 'At least one blind level is required' };
  }

  const pool = getPool();
  try {
    const result = await pool.query(
      'INSERT INTO blind_structures (clubId, name, levels, createdBy) VALUES ($1, $2, $3, $4) RETURNING id',
      [clubId, name.trim(), JSON.stringify(levels), managerId]
    );

    const structure: BlindStructure = {
      id: result.rows[0].id as number,
      clubId,
      name: name.trim(),
      levels,
      createdBy: managerId,
    };

    return { success: true, structure };
  } catch (err: any) {
    console.error('[Clubs] Create blind structure error:', err);
    return { success: false, error: 'Failed to create blind structure' };
  }
}

export async function getBlindStructures(
  clubId: number
): Promise<{ success: boolean; error?: string; structures?: BlindStructure[] }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM blind_structures WHERE clubId = $1 ORDER BY id DESC',
    [clubId]
  )).rows as any[];

  const structures: BlindStructure[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    name: r.name,
    levels: JSON.parse(r.levels || '[]'),
    createdBy: r.createdby,
  }));

  return { success: true, structures };
}

export async function deleteBlindStructure(
  id: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const row = (await pool.query('SELECT * FROM blind_structures WHERE id = $1', [id])).rows[0] as any;
  if (!row) return { success: false, error: 'Blind structure not found' };

  const role = await getMemberRole(row.clubid, userId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can delete blind structures' };
  }

  await pool.query('DELETE FROM blind_structures WHERE id = $1', [id]);
  return { success: true };
}

// ═══════════════════════════════════════════
// Feature 10: Club Invitations
// ═══════════════════════════════════════════

async function getUserIdByUsername(username: string): Promise<number | null> {
  const pool = getPool();
  const row = (await pool.query(
    'SELECT id FROM users WHERE LOWER(username) = LOWER($1)',
    [(username || '').trim()]
  )).rows[0] as { id: number } | undefined;
  return row?.id || null;
}

export async function inviteToClub(
  clubId: number,
  inviterId: number,
  inviterName: string,
  invitedUsername: string
): Promise<{ success: boolean; error?: string; invitation?: ClubInvitation }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };

  const role = await getMemberRole(clubId, inviterId);
  if (!role || (role !== 'owner' && role !== 'manager')) {
    return { success: false, error: 'Only owners and managers can invite players' };
  }

  // Platform sweep 2 (2026-12-22, ps-rest-4) — the invitee is the ONE listable account whose
  // public display name is what the owner typed (the name players see), never users.username:
  // that login key (a phone, a slug, m:<id>) is shown to nobody, so invites by name always
  // failed, and typing phone numbers told an owner which of them had accounts. No match and
  // two matches answer the same 'User not found'. (getUserIdByUsername is kept, unused.)
  const pool = getPool();
  let hits: Array<{ id: number; displayName: string }> = [];
  try { hits = await findUsersByDisplayName(invitedUsername, 2, pool); } catch (err: any) {
    console.error('[Clubs] Invite lookup error:', err?.message || err);
    return { success: false, error: 'Failed to send invitation' };
  }
  if (hits.length !== 1) {
    return { success: false, error: 'User not found' };
  }
  const invitedUserId = hits[0].id;
  const invitedName = hits[0].displayName;

  if (await isClubMember(clubId, invitedUserId)) {
    return { success: false, error: 'User is already a member of this club' };
  }

  // ps-rest-4 — a pending invite to the same ACCOUNT, whatever was typed.
  const existing = (await pool.query(
    'SELECT id FROM club_invitations WHERE clubId = $1 AND invited_user_id = $2 AND status = $3',
    [clubId, invitedUserId, 'pending']
  )).rows[0] as any;
  if (existing) {
    return { success: false, error: 'An invitation is already pending for this user' };
  }

  try {
    const result = await pool.query(
      // 2026-07-05 audit P3 fix: store the resolved invited_user_id (already looked
      // up above) as the stable join key so the invite survives a display-name change.
      'INSERT INTO club_invitations (clubId, clubName, inviterId, inviterName, invitedUsername, status, invited_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [clubId, club.name, inviterId, inviterName, invitedName, 'pending', invitedUserId]   // ps-rest-4: the resolved name
    );

    return {
      success: true,
      invitation: {
        id: result.rows[0].id as number,
        clubId,
        clubName: club.name,
        inviterId,
        inviterName,
        invitedUsername: invitedName,
        status: 'pending',
        createdAt: new Date().toISOString(),
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Invite error:', err);
    return { success: false, error: 'Failed to send invitation' };
  }
}

export async function getMyInvitations(
  userId: number
): Promise<{ success: boolean; invitations: ClubInvitation[] }> {
  const pool = getPool();
  const username = await getUsername(userId);
  // 2026-07-05 audit P3 fix: match by the stable invited_user_id; fall back to the
  // username only for legacy rows created before the column existed (invited_user_id
  // IS NULL), so a rename no longer orphans a pending invite.
  const rows = (await pool.query(
    'SELECT * FROM club_invitations WHERE (invited_user_id = $1 OR (invited_user_id IS NULL AND invitedUsername = $2)) AND status = $3 ORDER BY createdAt DESC',
    [userId, username, 'pending']
  )).rows as any[];

  const invitations: ClubInvitation[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    clubName: r.clubname,
    inviterId: r.inviterid,
    inviterName: r.invitername,
    invitedUsername: r.invitedusername,
    status: r.status,
    createdAt: r.createdat,
  }));

  return { success: true, invitations };
}

export async function acceptInvitation(
  invitationId: number,
  userId: number
): Promise<{ success: boolean; error?: string; club?: ClubInfo }> {
  const pool = getPool();
  const username = await getUsername(userId);
  // 2026-07-05 audit P3 fix: match by stable invited_user_id (username fallback for legacy rows).
  const inv = (await pool.query('SELECT * FROM club_invitations WHERE id = $1 AND (invited_user_id = $2 OR (invited_user_id IS NULL AND invitedUsername = $3)) AND status = $4', [invitationId, userId, username, 'pending'])).rows[0] as any;
  if (!inv) return { success: false, error: 'Invitation not found or already handled' };

  const club = await getClubById(inv.clubid);
  if (!club) return { success: false, error: 'Club no longer exists' };

  if (await isClubMember(inv.clubid, userId)) {
    await pool.query('UPDATE club_invitations SET status = $1 WHERE id = $2', ['accepted', invitationId]);
    return { success: false, error: 'You are already a member of this club' };
  }

  try {
    await pool.query(
      'INSERT INTO club_members (clubId, userId, role, status) VALUES ($1, $2, $3, $4)',
      [inv.clubid, userId, 'member', 'active']
    );
    await pool.query('UPDATE club_invitations SET status = $1 WHERE id = $2', ['accepted', invitationId]);

    const memberCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [inv.clubid, 'active'])).rows[0] as any).cnt;
    const rawRow = (await pool.query('SELECT badge, clubXp, clubLevel FROM clubs WHERE id = $1', [inv.clubid])).rows[0] as any;

    return {
      success: true,
      club: {
        id: club.id,
        clubCode: club.clubCode,
        name: club.name,
        description: club.description,
        ownerId: club.ownerId,
        ownerName: await getUsername(club.ownerId),
        settings: club.settings,
        memberCount,
        createdAt: club.createdAt,
        badge: rawRow?.badge || '♠',
        clubLevel: rawRow?.clublevel || 1,
        clubXp: rawRow?.clubxp || 0,
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Accept invitation error:', err);
    return { success: false, error: 'Failed to accept invitation' };
  }
}

export async function declineInvitation(
  invitationId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const username = await getUsername(userId);
  // 2026-07-05 audit P3 fix: match by stable invited_user_id (username fallback for legacy rows).
  const result = await pool.query('UPDATE club_invitations SET status = $1 WHERE id = $2 AND (invited_user_id = $3 OR (invited_user_id IS NULL AND invitedUsername = $4)) AND status = $5', ['declined', invitationId, userId, username, 'pending']);
  if (result.rowCount === 0) {
    return { success: false, error: 'Invitation not found or already handled' };
  }
  return { success: true };
}

export async function getClubInvitations(
  clubId: number
): Promise<{ success: boolean; invitations: ClubInvitation[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    'SELECT * FROM club_invitations WHERE clubId = $1 ORDER BY createdAt DESC LIMIT 50',
    [clubId]
  )).rows as any[];

  const invitations: ClubInvitation[] = rows.map((r) => ({
    id: r.id,
    clubId: r.clubid,
    clubName: r.clubname,
    inviterId: r.inviterid,
    inviterName: r.invitername,
    invitedUsername: r.invitedusername,
    status: r.status,
    createdAt: r.createdat,
  }));

  return { success: true, invitations };
}

// ═══════════════════════════════════════════
// Feature 11: Club Unions (Alliance System)
// ═══════════════════════════════════════════

export async function createUnion(
  clubId: number,
  userId: number,
  name: string,
  description: string
): Promise<{ success: boolean; error?: string; union?: ClubUnion }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== userId) {
    return { success: false, error: 'Only the club owner can create a union' };
  }
  if (!name || name.trim().length < 2) {
    return { success: false, error: 'Union name must be at least 2 characters' };
  }

  const pool = getPool();
  const existing = (await pool.query(
    'SELECT um.id FROM union_members um WHERE um.clubId = $1 AND um.status = $2',
    [clubId, 'active']
  )).rows[0] as any;
  if (existing) {
    return { success: false, error: 'Your club is already in a union' };
  }

  try {
    const result = await pool.query(
      'INSERT INTO club_unions (name, description, leaderClubId) VALUES ($1, $2, $3) RETURNING id',
      [name.trim(), description?.trim() || '', clubId]
    );

    const unionId = result.rows[0].id as number;
    await pool.query(
      'INSERT INTO union_members (unionId, clubId, status) VALUES ($1, $2, $3)',
      [unionId, clubId, 'active']
    );

    return {
      success: true,
      union: {
        id: unionId,
        name: name.trim(),
        description: description?.trim() || '',
        leaderClubId: clubId,
        createdAt: new Date().toISOString(),
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Create union error:', err);
    return { success: false, error: 'Failed to create union' };
  }
}

export async function inviteToUnion(
  unionId: number,
  inviterClubId: number,
  targetClubId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const union = (await pool.query('SELECT * FROM club_unions WHERE id = $1', [unionId])).rows[0] as any;
  if (!union) return { success: false, error: 'Union not found' };
  if (union.leaderclubid !== inviterClubId) {
    return { success: false, error: 'Only the leader club can invite others' };
  }
  const club = await getClubById(inviterClubId);
  if (!club || club.ownerId !== userId) {
    return { success: false, error: 'Only the club owner can invite to the union' };
  }

  const existing = (await pool.query(
    'SELECT id FROM union_members WHERE unionId = $1 AND clubId = $2',
    [unionId, targetClubId]
  )).rows[0] as any;
  if (existing) {
    return { success: false, error: 'Club is already in or invited to this union' };
  }

  await pool.query('INSERT INTO union_members (unionId, clubId, status) VALUES ($1, $2, $3)', [unionId, targetClubId, 'pending']);
  return { success: true };
}

export async function joinUnion(
  unionId: number,
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string }> {
  const club = await getClubById(clubId);
  if (!club || club.ownerId !== userId) {
    return { success: false, error: 'Only the club owner can join a union' };
  }

  const pool = getPool();
  const invite = (await pool.query(
    'SELECT id FROM union_members WHERE unionId = $1 AND clubId = $2 AND status = $3',
    [unionId, clubId, 'pending']
  )).rows[0] as any;
  if (!invite) {
    return { success: false, error: 'No pending union invitation found' };
  }

  await pool.query('UPDATE union_members SET status = $1 WHERE unionId = $2 AND clubId = $3', ['active', unionId, clubId]);
  return { success: true };
}

export async function getUnionInfo(
  clubId: number
): Promise<{ success: boolean; union?: ClubUnion & { clubs: { clubId: number; clubName: string; memberCount: number; badge: string }[] } }> {
  const pool = getPool();
  const membership = (await pool.query(
    'SELECT unionId FROM union_members WHERE clubId = $1 AND status = $2',
    [clubId, 'active']
  )).rows[0] as any;
  if (!membership) {
    return { success: true };
  }

  const union = (await pool.query('SELECT * FROM club_unions WHERE id = $1', [membership.unionid])).rows[0] as any;
  if (!union) return { success: true };

  const members = (await pool.query(
    `SELECT um.clubId, c.name as clubName, c.badge,
      (SELECT COUNT(*)::int FROM club_members WHERE clubId = c.id AND status = 'active') as memberCount
     FROM union_members um
     JOIN clubs c ON um.clubId = c.id
     WHERE um.unionId = $1 AND um.status = $2
     ORDER BY um.joinedAt ASC`,
    [union.id, 'active']
  )).rows as any[];

  return {
    success: true,
    union: {
      id: union.id,
      name: union.name,
      description: union.description,
      leaderClubId: union.leaderclubid,
      createdAt: union.createdat,
      clubs: members.map((m: any) => ({
        clubId: m.clubid,
        clubName: m.clubname,
        memberCount: m.membercount,
        badge: m.badge || '♠',
      })),
    },
  };
}

/**
 * Pending union invitations for a club (invitations it has received but not yet
 * accepted). Powers the client "Pending Union Invitations" list. Column names
 * fold to lowercase (quoteless camelCase), so read unionid / leaderclubname etc.
 */
export async function getPendingUnionInvites(
  clubId: number
): Promise<{ unionId: number; name: string; description: string; leaderClubId: number; leaderClubName: string }[]> {
  const pool = getPool();
  const rows = (await pool.query(
    `SELECT um.unionId, cu.name, cu.description, cu.leaderClubId, lc.name AS leaderClubName
       FROM union_members um
       JOIN club_unions cu ON um.unionId = cu.id
       JOIN clubs lc ON cu.leaderClubId = lc.id
      WHERE um.clubId = $1 AND um.status = 'pending'`,
    [clubId]
  )).rows as any[];
  return rows.map((r) => ({
    unionId: r.unionid,
    name: r.name,
    description: r.description,
    leaderClubId: r.leaderclubid,
    leaderClubName: r.leaderclubname,
  }));
}

// ═══════════════════════════════════════════
// Feature 12: Member Profiles
// ═══════════════════════════════════════════

export async function getMemberProfile(
  clubId: number,
  targetUserId: number
): Promise<{ success: boolean; error?: string; profile?: MemberProfile }> {
  const pool = getPool();
  const member = (await pool.query(
    'SELECT cm.role, cm.joinedAt, u.display_name AS display_name FROM club_members cm LEFT JOIN users u ON cm.userId = u.id WHERE cm.clubId = $1 AND cm.userId = $2 AND cm.status = $3',
    [clubId, targetUserId, 'active']
  )).rows[0] as any;
  if (!member) return { success: false, error: 'Member not found' };

  const stats = (await pool.query(
    'SELECT handsPlayed, chipsWon, chipsLost, biggestPot FROM club_stats WHERE clubId = $1 AND userId = $2',
    [clubId, targetUserId]
  )).rows[0] as any;

  const handsPlayed = stats?.handsplayed || 0;
  const chipsWon = stats?.chipswon || 0;
  const chipsLost = stats?.chipslost || 0;
  const winRate = handsPlayed > 0 ? Math.round((chipsWon / (chipsWon + chipsLost || 1)) * 100) : 0;

  return {
    success: true,
    profile: {
      username: publicDisplayName(member.display_name),
      role: member.role,
      joinedAt: member.joinedat,
      handsPlayed,
      chipsWon,
      chipsLost,
      biggestPot: stats?.biggestpot || 0,
      winRate,
    },
  };
}

// ═══════════════════════════════════════════
// Feature 13: Club Badges/Logos
// ═══════════════════════════════════════════

export async function updateClubBadge(
  clubId: number,
  ownerId: number,
  badge: string
): Promise<{ success: boolean; error?: string }> {
  const club = await getClubById(clubId);
  if (!club) return { success: false, error: 'Club not found' };
  if (club.ownerId !== ownerId) {
    return { success: false, error: 'Only the club owner can change the badge' };
  }

  const pool = getPool();
  await pool.query('UPDATE clubs SET badge = $1 WHERE id = $2', [badge, clubId]);
  return { success: true };
}

// ═══════════════════════════════════════════
// Feature 14: Referral Rewards
// ═══════════════════════════════════════════

export async function generateReferralCode(
  clubId: number,
  userId: number
): Promise<{ success: boolean; error?: string; referralCode?: string }> {
  if (!(await isClubMember(clubId, userId))) {
    return { success: false, error: 'You are not a member of this club' };
  }

  const pool = getPool();
  const existing = (await pool.query(
    'SELECT referral_code FROM club_members WHERE clubId = $1 AND userId = $2',
    [clubId, userId]
  )).rows[0] as any;

  if (existing?.referral_code) {
    return { success: true, referralCode: existing.referral_code };
  }

  const code = `REF-${clubId}-${userId}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
  await pool.query('UPDATE club_members SET referral_code = $1 WHERE clubId = $2 AND userId = $3', [code, clubId, userId]);

  return { success: true, referralCode: code };
}

export async function joinByReferral(
  referralCode: string,
  userId: number
): Promise<{ success: boolean; error?: string; status?: 'active' | 'pending'; club?: ClubInfo; bonusChips?: number; referrerUserId?: number; refereeUserId?: number; rewardAmount?: number }> {
  const pool = getPool();
  const referrer = (await pool.query(
    'SELECT cm.clubId, cm.userId as referrerId FROM club_members cm WHERE cm.referral_code = $1',
    [referralCode]
  )).rows[0] as any;

  if (!referrer) {
    return { success: false, error: 'Invalid referral code' };
  }

  const club = await getClubById(referrer.clubid);
  if (!club) return { success: false, error: 'Club not found' };

  if (await isClubMember(referrer.clubid, userId)) {
    return { success: false, error: 'You are already a member of this club' };
  }

  const memberCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [referrer.clubid, 'active'])).rows[0] as any).cnt;
  if (memberCount >= club.settings.maxMembers) {
    return { success: false, error: 'This club is full' };
  }

  // Platform sweep 2 (2026-12-22, ps-rest-6) — a club that requires approval gets a PENDING
  // request from a referral too (any member's code let anyone in as an active member), and
  // the referral reward waits for the approval (approveMember grants it, once per referee).
  const status: 'active' | 'pending' = club.settings.requireApproval ? 'pending' : 'active';

  try {
    await pool.query(
      // 2026-07-05 audit P3 fix: record who referred this member so getReferralStats
      // can count real referrals instead of hardcoding 0.
      'INSERT INTO club_members (clubId, userId, role, status, referred_by) VALUES ($1, $2, $3, $4, $5)',
      [referrer.clubid, userId, 'member', status, referrer.referrerid]
    );

    // Real referral reward: 500 REAL wallet chips to BOTH the referrer and the
    // new member — but ONLY once per referee (idempotency ledger below), and NO
    // LONGER written to club_stats.chipsWon (which polluted the club leaderboard
    // as if the player had won 500 at a table). The wallet credit itself is done
    // by the caller (index.ts) via ProgressionManager so a live referrer's
    // in-memory balance + client update stay in sync. rewardGranted signals a
    // first-time grant; a re-join (referee already in the ledger) grants nothing.
    let rewardGranted = false;
    if (status === 'active') {   // ps-rest-6 — a pending request earns nothing until approved
      try {
        const ins = await pool.query(
          `INSERT INTO referral_reward_grants (refereeId, referrerId, clubId) VALUES ($1, $2, $3)
           ON CONFLICT (refereeId) DO NOTHING RETURNING refereeId`,
          [userId, referrer.referrerid, referrer.clubid]
        );
        rewardGranted = (ins.rowCount || 0) > 0;
      } catch { rewardGranted = false; }
    }

    const newCount = ((await pool.query('SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND status = $2', [referrer.clubid, 'active'])).rows[0] as any).cnt;
    const rawRow = (await pool.query('SELECT badge, clubXp, clubLevel FROM clubs WHERE id = $1', [referrer.clubid])).rows[0] as any;

    return {
      success: true,
      status,
      bonusChips: rewardGranted ? 500 : 0,
      // Grant metadata for the caller to credit REAL wallets (0 amount when the
      // ledger already had this referee — idempotent).
      referrerUserId: referrer.referrerid,
      refereeUserId: userId,
      rewardAmount: rewardGranted ? 500 : 0,
      club: {
        id: club.id,
        clubCode: club.clubCode,
        name: club.name,
        description: club.description,
        ownerId: club.ownerId,
        ownerName: await getUsername(club.ownerId),
        settings: club.settings,
        memberCount: newCount,
        createdAt: club.createdAt,
        badge: rawRow?.badge || '♠',
        clubLevel: rawRow?.clublevel || 1,
        clubXp: rawRow?.clubxp || 0,
      },
    };
  } catch (err: any) {
    console.error('[Clubs] Referral join error:', err);
    return { success: false, error: 'Failed to join club via referral' };
  }
}

export async function getReferralStats(
  clubId: number,
  userId: number
): Promise<{ success: boolean; referralCode?: string; referralCount: number; chipsEarned: number }> {
  const pool = getPool();
  const member = (await pool.query(
    'SELECT referral_code FROM club_members WHERE clubId = $1 AND userId = $2',
    [clubId, userId]
  )).rows[0] as any;

  if (!member?.referral_code) {
    return { success: true, referralCount: 0, chipsEarned: 0 };
  }

  // 2026-07-05 audit P3 fix: count REAL referrals (members whose referred_by is this
  // user) instead of hardcoding 0, and report the actual referral chips earned
  // (a deterministic 500 per successful referral, per joinByReferral) rather than
  // club_stats.chipsWon, which also accumulates from every other stat path.
  const referralCount = ((await pool.query(
    'SELECT COUNT(*)::int as cnt FROM club_members WHERE clubId = $1 AND referred_by = $2 AND status = $3',
    [clubId, userId, 'active']
  )).rows[0] as any).cnt;

  return {
    success: true,
    referralCode: member.referral_code,
    referralCount,
    chipsEarned: referralCount * 500,
  };
}

// ═══════════════════════════════════════════
// Feature 15: Club Levels
// ═══════════════════════════════════════════

export async function addClubXp(
  clubId: number,
  amount: number
): Promise<{ success: boolean; newLevel?: number; newXp?: number; leveledUp?: boolean }> {
  const pool = getPool();
  // Platform sweep 2 (2026-12-22, ps-rest-7) — the XP is added IN SQL (the read-then-write lost
  // XP when two hands finished at once), and the level only rises, through a guarded UPDATE:
  // exactly one caller sees the level-up (rowCount), never a level written back down.
  const club = (await pool.query('UPDATE clubs SET clubXp = COALESCE(clubXp, 0) + $1 WHERE id = $2 RETURNING clubXp, clubLevel', [amount, clubId])).rows[0] as any;
  if (!club) return { success: false };

  const currentXp = Number(club.clubxp) || 0;
  let currentLevel = Number(club.clublevel) || 1;
  const storedLevel = currentLevel;

  while (currentLevel < 20 && currentXp >= CLUB_LEVEL_THRESHOLDS[currentLevel]) {
    currentLevel++;
  }

  let leveledUp = false;
  if (currentLevel > storedLevel) {
    const up = await pool.query('UPDATE clubs SET clubLevel = $1 WHERE id = $2 AND COALESCE(clubLevel, 1) < $1 RETURNING clubLevel', [currentLevel, clubId]);
    leveledUp = (up.rowCount || 0) > 0;
  }

  return { success: true, newLevel: currentLevel, newXp: currentXp, leveledUp };
}

export async function getClubLevel(
  clubId: number
): Promise<{ success: boolean; level: number; xp: number; nextLevelXp: number; perks: { level: number; perk: string; unlocked: boolean }[] }> {
  const pool = getPool();
  const club = (await pool.query('SELECT clubXp, clubLevel FROM clubs WHERE id = $1', [clubId])).rows[0] as any;
  const level = club?.clublevel || 1;
  const xp = club?.clubxp || 0;
  const nextLevelXp = level < 20 ? CLUB_LEVEL_THRESHOLDS[level] : CLUB_LEVEL_THRESHOLDS[19];

  const perks = CLUB_LEVEL_PERKS.map((p) => ({
    ...p,
    unlocked: level >= p.level,
  }));

  return { success: true, level, xp, nextLevelXp, perks };
}

// ═══════════════════════════════════════════
// Feature 16: Featured Clubs Directory
// ═══════════════════════════════════════════

export async function getFeaturedClubs(): Promise<{ success: boolean; clubs: ClubInfo[] }> {
  const pool = getPool();
  const rows = (await pool.query(
    `SELECT c.*,
      (SELECT COUNT(*)::int FROM club_members WHERE clubId = c.id AND status = 'active') as memberCount,
      (SELECT COALESCE(SUM(handsPlayed), 0)::int FROM club_stats WHERE clubId = c.id) as totalHands
     FROM clubs c
     WHERE (c.settings::jsonb ->> 'isPrivate') = 'false'
     ORDER BY memberCount DESC, totalHands DESC
     LIMIT 10`
  )).rows as any[];

  const clubs: ClubInfo[] = await Promise.all(rows.map(async (r) => ({
    id: r.id,
    clubCode: r.clubcode,
    name: r.name,
    description: r.description,
    ownerId: r.ownerid,
    ownerName: await getUsername(r.ownerid),
    settings: JSON.parse(r.settings || '{}'),
    memberCount: r.membercount,
    createdAt: r.createdat,
    badge: r.badge || '♠',
    clubLevel: r.clublevel || 1,
    clubXp: r.clubxp || 0,
  })));

  return { success: true, clubs };
}

export async function getClubOfWeek(): Promise<{ success: boolean; club?: ClubInfo }> {
  const pool = getPool();
  const row = (await pool.query(
    `SELECT c.*,
      (SELECT COUNT(*)::int FROM club_members WHERE clubId = c.id AND status = 'active') as memberCount,
      (SELECT COALESCE(SUM(handsPlayed), 0)::int FROM club_stats WHERE clubId = c.id AND updatedAt >= now() - interval '7 days') as weeklyHands
     FROM clubs c
     WHERE (c.settings::jsonb ->> 'isPrivate') = 'false'
     ORDER BY weeklyHands DESC, memberCount DESC
     LIMIT 1`
  )).rows[0] as any;

  if (!row) return { success: true };

  return {
    success: true,
    club: {
      id: row.id,
      clubCode: row.clubcode,
      name: row.name,
      description: row.description,
      ownerId: row.ownerid,
      ownerName: await getUsername(row.ownerid),
      settings: JSON.parse(row.settings || '{}'),
      memberCount: row.membercount,
      createdAt: row.createdat,
      badge: row.badge || '♠',
      clubLevel: row.clublevel || 1,
      clubXp: row.clubxp || 0,
    },
  };
}

/**
 * R3 (S1-5) — the ACTIVE club_tables row a runtime table belongs to: its row
 * id (what joinClubTable takes) and its club. null = no such row (a scheduled
 * club table has none, a closed one is inactive).
 */
export async function getClubTableRowForRuntimeTable(runtimeTableId: string): Promise<{ clubTableId: number; clubId: number } | null> {
  const { rows } = await getPool().query('SELECT id, clubId FROM club_tables WHERE tableId = $1 AND isActive = 1 LIMIT 1', [runtimeTableId]);
  const row = rows[0] as any;
  if (!row) return null;
  const clubTableId = Number(row.id);
  const clubId = Number(row.clubid ?? row.clubId);
  return Number.isInteger(clubTableId) && clubTableId > 0 && Number.isInteger(clubId) && clubId > 0 ? { clubTableId, clubId } : null;
}

/**
 * 2026-10-11 (.online R2, CLUBS P3) — the club a RUNTIME table belongs to (the
 * club_tables row createClubTable stamped with it), else null. Used by the
 * hand-complete path to feed club_stats / club XP (updateClubStats and
 * addClubXp were never called, so every club leaderboard stayed empty).
 */
export async function getClubIdForRuntimeTable(runtimeTableId: string): Promise<number | null> {
  const { rows } = await getPool().query('SELECT clubId FROM club_tables WHERE tableId = $1 LIMIT 1', [runtimeTableId]);
  const id = rows[0] ? Number((rows[0] as any).clubid ?? (rows[0] as any).clubId) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}
