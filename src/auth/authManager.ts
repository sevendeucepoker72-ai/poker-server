import { Pool, type PoolClient } from 'pg';
import { TOURNAMENT_RESULTS_DDL } from '../game/tournamentResults';
import { PRIZE_LEDGER_PENDING_DDL, PRIZE_LEDGER_DDL } from '../game/prizeLedger';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
// Shared reader for the users.stats column, which may arrive as a jsonb object
// or as JSON text depending on the live column type (see probeStatsColumnType
// in index.ts — /api/health reports the answer). Using it instead of a bare
// JSON.parse is what stops mergeUserStats from silently wiping the column.
import { parseStatsColumn } from './loginIdentity';
// 2026-10-11 (R1, ECON-3) — what other players may see of an account.
import { publicDisplayName, isPublicDisplayName, escapeLikePattern, LISTABLE_USER_SQL, isPhoneLike, rankableUserSql } from '../social/publicIdentity';
// 2026-11-26 (ON-9) — the account's FIRST name (none stored yet) is never rate-limited.
import { signInDisplayName, isReservedDisplayName } from './displayName';
// 2026-10-11 (R2, ECON-10) — counters merge, never last-writer-wins.
import { mergeProgressStats, isProgressRuleKey } from '../progression/progressMerge';
import { achievementDayKey, achievementWeekKey } from '../progression/achievementWindow';
// 2026-12-11 (player discipline step 9) — getAllUsers' masterUserId + banKind (additive).
import { masterIdFromStats } from './playGate';
import { banKindOf, type BanKind } from './localBanMirror';
import { pgErrorLogText, isTransientPgError, isQueryTimeout } from './pgErrors';

// JWT secret. H1 (2026-07-01 audit): the old guard keyed the fatal check on
// NODE_ENV==='production' ONLY, but Railway uses nixpacks and does NOT set
// NODE_ENV — so on Railway a missing JWT_SECRET silently fell through to the
// PUBLIC hardcoded fallback, letting anyone forge a legacy HS256 tokenLogin JWT
// (jwt.sign({userId:1,...}, '<public fallback>')) = full account takeover.
//
// We deliberately do NOT process.exit() here: a hard exit would crash-loop a
// LIVE Railway deploy if the var were simply forgotten. Instead we detect the
// production-like environment the same way oauthValidator does, and when we're
// running on the fallback secret in prod we DISABLE legacy HS256 token
// verification (getUserFromToken returns invalid) so the weak secret can't be
// used to forge tokens. OAuth (RS256) login is unaffected. Setting JWT_SECRET
// re-enables legacy tokens and is still the correct fix.
const JWT_IS_PRODUCTION = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
const JWT_USING_FALLBACK = !process.env.JWT_SECRET;
export const JWT_LEGACY_DISABLED = JWT_USING_FALLBACK && JWT_IS_PRODUCTION;
if (JWT_USING_FALLBACK) {
  if (JWT_IS_PRODUCTION) {
    console.error('[Auth] SECURITY: JWT_SECRET is not set in a production-like environment — legacy HS256 token auth is DISABLED (token-forgery guard). Set JWT_SECRET to re-enable it.');
  } else {
    console.warn('[Auth] WARNING: JWT_SECRET env var not set. Using insecure dev fallback.');
  }
}
const JWT_SECRET = process.env.JWT_SECRET || 'american-pub-poker-jwt-secret-2024-dev-only';
const JWT_EXPIRES_IN = '7d';
const BCRYPT_ROUNDS = 10;

// 2026-06-19 Phase 5: exported as the single source of truth for the new-user
// grant. index.ts INSERT paths + the boot-time top-up ratchet import these
// instead of re-hardcoding 50000/1/0 (which would silently drift if the
// starting bankroll ever changes again — the exact failure mode CLAUDE.md
// warns about).
export const DEFAULT_CHIPS = 50000; // 2026-06-12 — starting bankroll raised 10k -> 50k
export const DEFAULT_LEVEL = 1;
export const DEFAULT_XP = 0;

const USERNAME_REGEX = /^[a-zA-Z0-9_-]{3,20}$/;

export interface UserData {
  id: number;
  username: string;
  displayName: string | null;
  chips: number;
  level: number;
  xp: number;
  stats: string;
  achievements: string;
  isAdmin: number;
  banned: number;
  tokenVersion: number;
  createdAt: string;
}

export interface AuthResult {
  success: boolean;
  error?: string;
  token?: string;
  userData?: {
    id: number;
    username: string;
    chips: number;
    level: number;
    xp: number;
    stats: Record<string, any>;
    achievements: string[];
    isAdmin?: boolean;
    /** formatUserData: the stored display_name (null = none). The sign-in answers pass it through signInNameFields (ON-8). */
    displayName?: string | null;
    needsUsername?: boolean;
  };
}

// ── PostgreSQL connection ──────────────────────────────────────────────────────

let pool: Pool;

/** pg application_name of this process's sessions (<= 63 chars, Postgres NAMEDATALEN). */
export const DB_APPLICATION_NAME = ('poker-server:' + String(process.env.RAILWAY_DEPLOYMENT_ID || process.env.HOSTNAME || 'local')).slice(0, 63);

/** Access the lazy-initialized PG pool (call after initDB). */
export function getPool(): Pool {
  if (!pool) throw new Error('DB not initialized');
  return pool;
}

function rowToUserData(row: any): UserData {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || null,
    chips: row.chips,
    level: row.level,
    xp: row.xp,
    stats: row.stats || '{}',
    achievements: row.achievements || '[]',
    isAdmin: row.is_admin ? 1 : 0,
    banned: row.banned ? 1 : 0,
    tokenVersion: row.token_version || 0,
    createdAt: row.created_at,
  };
}

export async function initDB(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('[Auth] FATAL: DATABASE_URL env var not set. Cannot connect to PostgreSQL.');
    process.exit(1);
  }

  // Explicit timeouts so a slow/broken DB can't stall auth indefinitely.
  // Without these, pool.connect() could wait on the default kernel TCP
  // timeout (~2 min), leaving login sockets hanging past the client's
  // 10–15s timeout with no error surfaced.
  //
  // 2026-05-12 round-5 audit P1: declare `max` explicitly. node-postgres
  // defaults to 10 if omitted, but a silent default makes the connection
  // budget invisible at code-review time — anyone planning capacity has
  // to know off-hand that pg's default is 10 and double-check it didn't
  // change between versions. Setting it here means a future reviewer can
  // see "Railway DB headroom = 10 connections per poker-server replica"
  // without leaving the file, and bumping it (e.g. for scale-out) is a
  // visible diff rather than a config addition.
  pool = new Pool({
    connectionString: dbUrl,
    // 2026-10-10 — every session of THIS process is labelled, so the one-time
    // account merge (auth/accountMerge.ts waitForPreviousInstanceGone) can see
    // the previous Railway container's sessions (unlabelled or another label)
    // during the deploy overlap.
    application_name: DB_APPLICATION_NAME,
    max: 10,                          // explicit pg default; visible to review
    connectionTimeoutMillis: 5_000,   // give up acquiring a conn after 5s
    idleTimeoutMillis: 30_000,        // recycle idle conns after 30s
    statement_timeout: 8_000,         // any single query aborts after 8s
    query_timeout: 8_000,
  });

  // Platform sweep 2 (railway-live-errors-4) — never the raw error: pg-pool attaches the
  // idle Client (err.client), whose dump printed the DB host, user, database and the
  // backend cancel key into Railway's logs. Code, severity and a masked message only.
  pool.on('error', (err) => {
    console.error('[Auth] PostgreSQL pool error:', pgErrorLogText(err, dbUrl));
  });

  // Create users table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT,
      password_hash TEXT NOT NULL,
      chips INTEGER DEFAULT ${DEFAULT_CHIPS},
      level INTEGER DEFAULT ${DEFAULT_LEVEL},
      xp INTEGER DEFAULT ${DEFAULT_XP},
      stats TEXT DEFAULT '{}',
      achievements TEXT DEFAULT '[]',
      is_admin BOOLEAN DEFAULT FALSE,
      banned BOOLEAN DEFAULT FALSE,
      token_version INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Create case-insensitive unique index
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username))
  `).catch(() => { /* index may already exist */ });

  // Migration: add display_name column if it doesn't exist
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`).catch(() => {});

  // =====================================================================
  // Persistence sweep (2026-04-17): stars, inventory, daily claims,
  // battle pass, customization, preferences, hand history.
  // All IF NOT EXISTS — safe to re-run on every boot.
  // =====================================================================
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS stars INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS login_streak INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_claim_date DATE`).catch(() => {});
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS scratch_cards_available INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS hands_since_last_scratch INTEGER NOT NULL DEFAULT 0`).catch(() => {});
  // 2026-11 (bots review, E7) — the daily scratch-card cap from hands
  // (tickScratchProgress): the Denver day of the last card banked from hands,
  // and how many were banked that day.
  // Fix round 2 (ECON-R2 / SCD-1, 2026-11-05) — a failure is logged and flagged,
  // never swallowed (scratchCapColumnState): with a column missing every tick
  // used to fail for the whole boot; it now runs the pre-cap UPDATE instead.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS scratch_earned_on DATE`).catch((e) => noteScratchCapAlterFailed('scratch_earned_on', e));
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS scratch_earned_today INTEGER NOT NULL DEFAULT 0`).catch((e) => noteScratchCapAlterFailed('scratch_earned_today', e));
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS customization JSONB NOT NULL DEFAULT '{}'`).catch(() => {});
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences   JSONB NOT NULL DEFAULT '{}'`).catch(() => {});
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_stars ON users(stars)`).catch(() => {});

  // 2026-05-19 — fast lookup of local user row by the master-API userId
  // baked into stats JSONB. Required by authWithTicket's masterUserId
  // lookup (added 2026-05-19 BUG 6 fix in index.ts:5743) to avoid a full
  // table scan on every Play Online click. Without this index, the
  // `stats->>'masterUserId'` filter is sequential, which adds visible
  // latency on top of Railway cold-start during sign-in via the deep-
  // link bridge — user reports the "Signing you in…" spinner sitting
  // longer than before. Functional expression index is the canonical
  // form for JSONB key lookups.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_users_stats_master_user_id
       ON users ((stats->>'masterUserId'))
       WHERE stats->>'masterUserId' IS NOT NULL`
  ).catch(() => {});

  // 2026-06-12 — One-time bankroll top-up to match the new 50k start.
  // The starting bankroll was raised 10k -> 50k (DEFAULT_CHIPS above); per
  // product, EXISTING players are floored to 50k too. This MUST run exactly
  // once — an unconditional boot top-up would re-mint 50k for every broke
  // player on EVERY restart and defeat the broke-refill economy (claimRefill
  // is the only ongoing path back to chips). The one_time_ops sentinel makes
  // it run-once and race-safe across replicas: the INSERT ... ON CONFLICT DO
  // NOTHING RETURNING row is won by exactly one booting instance. `WHERE
  // chips < 50000` is a ratchet — it only ever RAISES a wallet, never lowers
  // a player who already has more (CLAUDE.md "user data MUST persist"). By
  // the time this runs the old instance's SIGTERM cash-out has already
  // flushed every seated stack into users.chips, so there is no on-table
  // balance to double-count.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS one_time_ops (
      op_id   TEXT PRIMARY KEY,
      ran_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      detail  JSONB
    )
  `).catch((e: any) => console.warn('[Auth] one_time_ops:', e.message));
  try {
    const claim = await pool.query(
      `INSERT INTO one_time_ops (op_id) VALUES ('topup_all_to_50k_2026_06_12')
         ON CONFLICT (op_id) DO NOTHING
       RETURNING op_id`
    );
    if (claim.rowCount === 1) {
      const upd = await pool.query(`UPDATE users SET chips = 50000 WHERE chips < 50000`);
      await pool.query(
        `UPDATE one_time_ops SET detail = $1 WHERE op_id = 'topup_all_to_50k_2026_06_12'`,
        [JSON.stringify({ raised: upd.rowCount, floor: 50000 })]
      );
      console.log(`[Auth] one-time top-up: raised ${upd.rowCount} player(s) below 50k to 50,000 chips`);
    }
  } catch (e: any) {
    console.warn('[Auth] one-time 50k top-up skipped:', e.message);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_inventory (
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_type    TEXT    NOT NULL,
      item_id      TEXT    NOT NULL,
      acquired_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      equipped     BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (user_id, item_type, item_id)
    )
  `).catch((e: any) => console.warn('[Auth] user_inventory:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_inventory_equipped ON user_inventory(user_id, item_type) WHERE equipped = TRUE`).catch(() => {});

  // 2026-07-07 gap-fill — durable Career Mode progress (was localStorage-only,
  // lost cross-device / on cache clear — violated the "user data must persist"
  // rule) + a once-per-venue reward claim guard so the advertised venue payout
  // is granted exactly once even on replay.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_career_progress (
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      venue        INTEGER NOT NULL,
      stage        INTEGER NOT NULL,
      stars        INTEGER NOT NULL DEFAULT 0,
      completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, venue, stage)
    )
  `).catch((e: any) => console.warn('[Auth] user_career_progress:', e.message));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_career_reward_claims (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      venue       INTEGER NOT NULL,
      claimed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, venue)
    )
  `).catch((e: any) => console.warn('[Auth] user_career_reward_claims:', e.message));

  // 2026-07-07 gap-fill — idempotency ledger so a season leaderboard award run
  // can NEVER double-pay a winner (admin-triggered payout, once per season+user).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS season_leaderboard_awards (
      season_key TEXT    NOT NULL,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      place      SMALLINT NOT NULL,
      chips      INTEGER NOT NULL,
      badge_id   TEXT,
      awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (season_key, user_id)
    )
  `).catch((e: any) => console.warn('[Auth] season_leaderboard_awards:', e.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_daily_claims (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      claim_type  TEXT    NOT NULL,
      claim_date  DATE    NOT NULL,
      payload     JSONB,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, claim_type, claim_date)
    )
  `).catch((e: any) => console.warn('[Auth] user_daily_claims:', e.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_battle_pass_claims (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      season_id   TEXT    NOT NULL,
      tier_id     INTEGER NOT NULL,
      track       TEXT    NOT NULL DEFAULT 'free',
      claimed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, season_id, tier_id, track)
    )
  `).catch((e: any) => console.warn('[Auth] user_battle_pass_claims:', e.message));
  // 2026-07-07 gap-fill — make claims track-aware so the FREE and PREMIUM reward
  // for a tier are each claimable exactly once (previously PK was (user,season,
  // tier) → only ONE claim per tier, so a player could never collect both the
  // free chips AND the premium cosmetic). Idempotent for existing DBs: back-add
  // the column, then rebuild the PK to include track (existing rows default to
  // 'free', which stays unique under the 4-col PK).
  await pool.query("ALTER TABLE user_battle_pass_claims ADD COLUMN IF NOT EXISTS track TEXT NOT NULL DEFAULT 'free'").catch((e: any) => console.warn('[Auth] bp_claims track col:', e.message));
  await pool.query(`DO $$ BEGIN
    ALTER TABLE user_battle_pass_claims DROP CONSTRAINT user_battle_pass_claims_pkey;
    ALTER TABLE user_battle_pass_claims ADD PRIMARY KEY (user_id, season_id, tier_id, track);
  EXCEPTION WHEN others THEN NULL; END $$;`).catch((e: any) => console.warn('[Auth] bp_claims pk rebuild:', e.message));

  // 2026-10-24 (Sit & Go fix-all F14) — durable tournament results (tournament_results,
  // tournament_result_players); ASCII-only DDL shared with the writer's lazy retry.
  for (const sql of TOURNAMENT_RESULTS_DDL) {
    await pool.query(sql).catch((e: any) => console.warn('[Auth] tournament results DDL:', e.message));
  }
  // 2026-10-24 (Sit & Go fix-all F16) — prize / refund settlements still pending (retried after a restart).
  await pool.query(PRIZE_LEDGER_PENDING_DDL).catch((e: any) => console.warn('[Auth] prize_ledger_pending:', e.message));
  // Platform sweep 2026-12-22 — the ledger's key table at boot too (it was created lazily by the
  // ledger's first settlement): a keyed cash-out credit (addChipsToUser + WalletCreditKey) writes it.
  await pool.query(PRIZE_LEDGER_DDL).catch((e: any) => console.warn('[Auth] prize_payouts:', e.message));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_hand_history (
      id          BIGSERIAL PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      hand_id     TEXT    NOT NULL,
      data        JSONB   NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, hand_id)
    )
  `).catch((e: any) => console.warn('[Auth] user_hand_history:', e.message));
  // Idempotent ALTER for existing DBs that pre-date the inline UNIQUE constraint.
  // Postgres doesn't support IF NOT EXISTS on constraints, so swallow duplicate
  // errors in a DO block.
  await pool.query(`
    DO $$ BEGIN
      ALTER TABLE user_hand_history
        ADD CONSTRAINT user_hand_history_user_hand_uniq UNIQUE (user_id, hand_id);
    EXCEPTION
      WHEN duplicate_table THEN NULL;
      WHEN duplicate_object THEN NULL;
    END $$;
  `).catch((e: any) => console.warn('[Auth] user_hand_history uniq:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_hand_history_user_created ON user_hand_history(user_id, created_at DESC)`).catch(() => {});

  // Daily achievements — (user, ach_id, date) composite PK so the same
  // achievement can be earned once per UTC calendar day.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_daily_achievements (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ach_id      TEXT    NOT NULL,
      claim_date  DATE    NOT NULL,
      claimed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, ach_id, claim_date)
    )
  `).catch((e: any) => console.warn('[Auth] user_daily_achievements:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_daily_ach_user_date ON user_daily_achievements(user_id, claim_date DESC)`).catch(() => {});

  // Weekly achievements — keyed by ISO week-start date (Sunday 00:00 UTC).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_weekly_achievements (
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ach_id          TEXT    NOT NULL,
      week_start_date DATE    NOT NULL,
      claimed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, ach_id, week_start_date)
    )
  `).catch((e: any) => console.warn('[Auth] user_weekly_achievements:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_weekly_ach_user_date ON user_weekly_achievements(user_id, week_start_date DESC)`).catch(() => {});

  // Staking marketplace — persisted so offers survive Railway redeploys.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS staking_offers (
      id UUID PRIMARY KEY,
      tournament_id TEXT NOT NULL,
      total_pct NUMERIC NOT NULL,
      price_per_pct NUMERIC NOT NULL,
      remaining NUMERIC NOT NULL,
      seller_id INTEGER NOT NULL REFERENCES users(id),
      player_name TEXT NOT NULL,
      backers JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      settled_at TIMESTAMPTZ
    )
  `).catch((e: any) => console.warn('[Auth] staking_offers:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_staking_offers_open ON staking_offers(created_at) WHERE settled_at IS NULL`).catch(() => {});
  // Batch 5c: paid_out_at marks a staking offer whose backers have been paid
  // their share of the seller's tournament prize (distinct from settled_at =
  // "fully sold"). NULL = not yet settled. Makes staking payout idempotent.
  await pool.query(`ALTER TABLE staking_offers ADD COLUMN IF NOT EXISTS paid_out_at TIMESTAMPTZ`).catch(() => {});
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_staking_offers_unpaid ON staking_offers(tournament_id, seller_id) WHERE paid_out_at IS NULL`).catch(() => {});

  // Batch 5b: promo ENTRY CODES. Admins generate codes; a player redeems one to
  // receive a qualifier credit (issued on the master). Previously the whole
  // system was client-side sessionStorage and codes were unredeemable.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS online_entry_codes (
      code           TEXT PRIMARY KEY,
      qualifier_type TEXT,                          -- 'weekly' | 'monthly' | null
      promotion_name TEXT,
      expires_at     TIMESTAMPTZ,
      created_by     INTEGER REFERENCES users(id),
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      redeemed_by    INTEGER REFERENCES users(id),
      redeemed_at    TIMESTAMPTZ,
      master_credit_id TEXT
    )
  `).catch((e: any) => console.warn('[Auth] online_entry_codes:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_entry_codes_open ON online_entry_codes(created_at) WHERE redeemed_by IS NULL`).catch(() => {});

  // Promotions — named, date-ranged campaigns that entry codes / qualifiers are
  // scoped to. Previously client sessionStorage only (never shared, lost on tab
  // close). Now server-persisted so all admins see the same promotions.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS online_promotions (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT DEFAULT '',
      color       TEXT DEFAULT '',
      start_date  TEXT,
      end_date    TEXT,
      created_by  INTEGER REFERENCES users(id),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch((e: any) => console.warn('[Auth] online_promotions:', e.message));
  // 2026-07-07 gap-fill — back-add color for existing DBs (CREATE IF NOT EXISTS
  // won't alter). The admin promo editor sets a color that was silently dropped.
  await pool.query("ALTER TABLE online_promotions ADD COLUMN IF NOT EXISTS color TEXT DEFAULT ''").catch((e: any) => console.warn('[Auth] online_promotions color:', e.message));

  // Admin-authored qualifier configs (icon/color/stack/blinds/schedule) as a
  // single shared JSON blob. Previously client sessionStorage only, so a custom
  // qualifier was invisible on any other browser/admin. Single-row (id=1).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS qualifier_configs (
      id         INTEGER PRIMARY KEY,
      data       TEXT NOT NULL DEFAULT '[]',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch((e: any) => console.warn('[Auth] qualifier_configs:', e.message));

  // 2026-11-02 (.online tournament broadcast, P2-S4) — broadcast keys (src/broadcast/
  // broadcastToken.ts): the jti and its metadata, NEVER the token string. Loaded at
  // boot so a revocation survives a restart; a jti this process does not know is
  // refused (fail-closed). issued_by_* = the signed-in admin who minted it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS broadcast_tokens (
      jti              TEXT PRIMARY KEY,
      ev               TEXT NOT NULL,
      scopes           TEXT[] NOT NULL,
      label            TEXT NOT NULL DEFAULT '',
      issued_by_master TEXT,
      issued_by_user   INTEGER,
      nbf              TIMESTAMPTZ NOT NULL,
      exp              TIMESTAMPTZ NOT NULL,
      revoked_at       TIMESTAMPTZ,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      parent_jti       TEXT
    )
  `).catch((e: any) => console.warn('[Auth] broadcast_tokens:', e.message));
  // 2026-11-02 (broadcast review fix) — the producer key a key was minted from (bc:producer:mintKey):
  // a child is capped at its parent's exp and revoked with it. Additive; NULL = minted by an admin.
  await pool.query(`ALTER TABLE broadcast_tokens ADD COLUMN IF NOT EXISTS parent_jti TEXT`).catch((e: any) => console.warn('[Auth] broadcast_tokens.parent_jti:', e.message));
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_broadcast_tokens_exp ON broadcast_tokens(exp)`).catch(() => {});
  // 2026-11-02 (broadcast P2-S9) — which event each broadcast channel shows
  // (src/broadcast/programStore.ts): a producer's binding survives a mid-week
  // redeploy. No row (or event_key NULL) = the channel's default.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS broadcast_channels (
      channel    TEXT PRIMARY KEY,
      event_key  TEXT,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch((e: any) => console.warn('[Auth] broadcast_channels:', e.message));

  console.log('[Auth] Persistence sweep DDL applied');

  // 2026-10-11 (AUTH-8 / AUTH-15) — NO admin seed any more. Every boot used to
  // upsert a row keyed on ADMIN_PHONE (unset on Railway, so a hardcoded real
  // phone number in this PUBLIC repo) with password_hash = ADMIN_PASSWORD and
  // is_admin = TRUE: an unowned is_admin row whose only use was the socket
  // password `login` (removed) — and, through the name-keyed sign-in upsert
  // (AUTH-1, fixed), a takeover target. Admin rights come from the master
  // account (the OIDC is_admin claim, granted onto the master's own row).
  if (process.env.ADMIN_PASSWORD) {
    console.warn('[Auth] ADMIN_PASSWORD is set but no longer used (no admin seed, no password login since 2026-10-11) — remove it from the environment.');
  }

  console.log('[Auth] PostgreSQL database initialized');
}

// ── Helpers ─────────────────────────────────────────────────────────────────────

function generateToken(userId: number, username: string, tokenVersion: number = 0): string {
  return jwt.sign({ userId, username, tokenVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function formatUserData(user: UserData) {
  let stats: Record<string, any> = {};
  let achievements: string[] = [];
  try { stats = JSON.parse(user.stats || '{}'); } catch { stats = {}; }
  try { achievements = JSON.parse(user.achievements || '[]'); } catch { achievements = []; }
  return {
    id: user.id,
    username: user.displayName || user.username, // Public name — never expose phone
    phone: user.username, // Internal use only — not sent to other players
    displayName: user.displayName,
    needsUsername: !user.displayName, // Frontend should prompt to choose a name
    chips: user.chips,
    level: user.level,
    xp: user.xp,
    stats,
    achievements,
    isAdmin: user.isAdmin === 1,
  };
}

// ── Public API (all async) ──────────────────────────────────────────────────────

export async function isUsernameTaken(username: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [(username || '').trim()]);
  return rows.length > 0;
}

export async function registerUser(username: string, password: string): Promise<AuthResult> {
  const trimmed = (username || '').trim();
  if (!USERNAME_REGEX.test(trimmed)) return { success: false, error: 'Username must be 3-20 characters (letters, numbers, _ or -)' };
  if (!password || password.length < 4) return { success: false, error: 'Password must be at least 4 characters' };

  const existing = await pool.query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [trimmed]);
  if (existing.rows.length > 0) return { success: false, error: 'Username already taken' };

  const hash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  // 2026-05-02 audit: pre-check + INSERT is a TOCTOU. If two registrations
  // race for the same username, both pass the existence check, second hits
  // UNIQUE on INSERT (23505) and the user sees a 500. Now: catch the unique
  // violation and return the same graceful error as the pre-check path.
  let rows;
  try {
    const result = await pool.query(
      'INSERT INTO users (username, password_hash, chips, level, xp) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [trimmed, hash, DEFAULT_CHIPS, DEFAULT_LEVEL, DEFAULT_XP]
    );
    rows = result.rows;
  } catch (err: any) {
    if (err?.code === '23505') {
      return { success: false, error: 'Username already taken' };
    }
    throw err;
  }

  const user = rowToUserData(rows[0]);
  const token = generateToken(user.id, user.username);
  return { success: true, token, userData: formatUserData(user) };
}

// 2026-10-11 (AUTH-8) — the password login is gone: authenticateWithMasterAPI,
// syncMasterUser, loginUser and loginUserAsync (+ their in-memory lockout) were
// only reached from the socket `login` handler, removed from index.ts (no client
// has emitted it since 2026-04-20). loginUserAsync fell back to a LOCAL
// bcrypt.compareSync on ANY master failure (stale passwords, the ADMIN_PASSWORD
// seed of the is_admin row 1, a lockout checked before the await, ~100ms of
// blocked event loop per attempt). Sign-in is OIDC / ticket / resume only.

export async function getUserFromToken(token: string): Promise<AuthResult> {
  try {
    // H1 forgery guard: if we're running on the public fallback secret in a
    // production-like env, refuse ALL legacy HS256 tokens — they'd be
    // trivially forgeable. Clients use OAuth (validated separately), so this
    // only blocks the exploitable path. See the JWT_SECRET note at top.
    if (JWT_LEGACY_DISABLED) return { success: false, error: 'Legacy token auth disabled' };
    const decoded = jwt.verify(token, JWT_SECRET) as { userId: number; username: string; tokenVersion?: number };
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
    if (rows.length === 0) return { success: false, error: 'User not found' };

    const user = rowToUserData(rows[0]);
    if ((decoded.tokenVersion ?? 0) < (user.tokenVersion || 0)) return { success: false, error: 'Session invalidated. Please log in again.' };
    if (user.banned) return { success: false, error: 'Account banned' };

    const newToken = generateToken(user.id, user.username, user.tokenVersion || 0);
    return { success: true, token: newToken, userData: formatUserData(user) };
  } catch {
    return { success: false, error: 'Invalid or expired token' };
  }
}

/**
 * 2026-10-09 — a signing key DERIVED from JWT_SECRET for exactly one purpose
 * (`scope`), e.g. the .online resume token (auth/resumeToken.ts). Deriving
 * (HMAC-SHA256(JWT_SECRET, scope)) instead of reusing JWT_SECRET directly is
 * domain separation: a token minted for one purpose can never verify as a
 * legacy HS256 login token (getUserFromToken) or vice versa.
 *
 * Returns null when legacy HS256 is DISABLED (JWT_SECRET unset in a
 * production-like env): a key derived from the public fallback secret would
 * be just as forgeable as the fallback itself, so the feature turns off.
 */
export function getScopedSigningKey(scope: string): string | null {
  if (JWT_LEGACY_DISABLED) return null;
  return crypto.createHmac('sha256', JWT_SECRET).update(String(scope)).digest('hex');
}

export type LegacyTokenCheck =
  /** `username` = the token's username claim (generateToken always sets it); null when absent. */
  | { ok: true; userId: number; tokenVersion: number; expired: boolean; username: string | null }
  | { ok: false; reason: 'disabled' | 'invalid' | 'expired' };

/**
 * 2026-10-09 — the legacy HS256 verifier's checks (JWT_SECRET signature +
 * the JWT_LEGACY_DISABLED forgery guard, exactly as getUserFromToken), but
 * returning the CLAIMS instead of logging the token in, so a caller can run
 * its own row checks (token_version, banned) under a row lock. Used by the
 * guest carry-over (auth/guestClaim.ts) to prove the caller holds a guest
 * account's credential.
 *
 * `allowExpired`: accept a correctly SIGNED token whose `exp` has passed, no
 * matter how long ago (contract R2). Legacy tokens live 7 days and are
 * refreshed on every visit; both former guests named by the owner have been
 * away for weeks, so the token on their device is expired — and it still
 * proves the same thing: this device was signed in as that guest. What keeps
 * an old token from being reused is the row's token_version, which the claim
 * bumps (one claim per row). NEVER used for a LOGIN — getUserFromToken keeps
 * enforcing `exp`.
 */
export function verifyLegacyTokenClaims(
  token: unknown,
  opts: { allowExpired?: boolean; nowMs?: number } = {},
): LegacyTokenCheck {
  if (JWT_LEGACY_DISABLED) return { ok: false, reason: 'disabled' };
  if (typeof token !== 'string' || !token || token.length > 4096) return { ok: false, reason: 'invalid' };
  const tok: string = token;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const verify = (ignoreExpiration: boolean) =>
    jwt.verify(tok, JWT_SECRET, { algorithms: ['HS256'], ignoreExpiration, clockTimestamp: nowSec }) as any;
  let decoded: any;
  let expired = false;
  try {
    decoded = verify(false);
  } catch (e: any) {
    if (e?.name !== 'TokenExpiredError') return { ok: false, reason: 'invalid' };
    if (!opts.allowExpired) return { ok: false, reason: 'expired' };
    // Signature (and alg) are checked again here; only `exp` is waived.
    try { decoded = verify(true); } catch { return { ok: false, reason: 'invalid' }; }
    expired = true;
  }
  const userId = Number(decoded?.userId);
  if (!Number.isInteger(userId) || userId <= 0) return { ok: false, reason: 'invalid' };
  const tokenVersion = decoded?.tokenVersion == null ? 0 : Number(decoded.tokenVersion);
  if (!Number.isInteger(tokenVersion) || tokenVersion < 0) return { ok: false, reason: 'invalid' };
  const username = typeof decoded?.username === 'string' && decoded.username ? decoded.username : null;
  return { ok: true, userId, tokenVersion, expired, username };
}

/**
 * SERVER-SIDE progress write (hand-complete, disconnect, graceful shutdown,
 * shop boosters). 2026-10-09 (D4): the socket `saveProgress` handler no
 * longer forwards level / xp / achievements from the CLIENT — it passes only
 * `stats.clientData` (see progression/clientProgressSave.ts). `db` is optional
 * (default: the shared pool), for tests.
 */
export async function saveProgress(userId: number, data: { level?: number; xp?: number; stats?: Record<string, any>; achievements?: string[] }, db?: ChipQueryable): Promise<boolean> {
  try {
    const sets: string[] = [];
    const vals: any[] = [];
    let idx = 1;
    // SECURITY: `chips` is intentionally NOT in the accepted shape.
    // All chip mutations must flow through server-authoritative paths:
    //   - pot distribution (hand-complete)
    //   - addChipsToUser / deductChips (buy-in, rebuy, shop, daily rewards)
    //   - adminGrantChips (audited admin flow)
    // A client that sends chips here would have had its value written raw
    // before 2026-04-22. The socket handler strips chips before calling,
    // but this function also refuses at the DB boundary as defense-in-depth
    // — if any future caller passes `chips`, TypeScript rejects it and
    // runtime-strict destructuring below ignores it.
    // Level can ONLY go up — use GREATEST so a race-condition save
    // (in-memory fresh-init level 1 overwriting DB level 9) is rejected
    // at the database layer. This is the third-layer safety net on top of
    // the `hydrated` gate in the hand-complete handler and the in-memory
    // hydration step. Belt + suspenders for the "level keeps resetting"
    // bug users reported.
    let levelIdx = 0;
    if (data.level !== undefined) {
      levelIdx = idx;
      sets.push(`level = GREATEST(level, $${idx++})`);
      vals.push(data.level);
    }
    // XP resets on level-up and can temporarily go down, BUT only if the
    // level field also advanced in the same write. Guard: accept xp write
    // only if either (a) level also bumped up, or (b) new xp >= old xp.
    // Use a subquery-driven ternary via CASE to handle both cases.
    if (data.xp !== undefined) {
      if (data.level !== undefined) {
        // 2026-10-11 (R2, ECON-10) — paired with a level write, the xp belongs
        // to THAT level: taken as-is when the level advances, ratcheted at the
        // same level, and IGNORED when the row is already at a higher level (a
        // stale entry's xp used to land under the row's higher level). The
        // CASE reads the row's OLD level (every SET expression does).
        sets.push(`xp = CASE WHEN $${levelIdx} > level THEN $${idx} WHEN $${levelIdx} = level THEN GREATEST(xp, $${idx}) ELSE xp END`);
        idx++;
        vals.push(data.xp);
      } else {
        // Lone xp write: ratchet — only accept if >= current.
        sets.push(`xp = GREATEST(xp, $${idx++})`);
        vals.push(data.xp);
      }
    }
    // JSONB merge instead of full replacement: preserves DB keys that
    // aren't part of this caller's payload (chipRecoveryGrantApplied,
    // starsRecoveryGrantApplied, lastSeen, welcomedAt, etc.). A plain
    // `stats = $N` write would clobber those — exactly the failure mode
    // CLAUDE.md describes for stats-shaped fields. The `||` operator
    // concatenates JSONB objects with right-hand precedence.
    // 2026-10-11 (R2, ECON-10) — progress COUNTERS in a stats patch (the
    // SIGTERM flush passes handsPlayed / handsWon / …) are MERGED under the row
    // lock (mergeUserStats monotonic: never lowered); only the other keys
    // (clientData, …) are written by the `||` below.
    let monotonicStats: Record<string, any> | null = null;
    let plainStats: Record<string, any> | undefined;
    if (data.stats !== undefined && data.stats && typeof data.stats === 'object') {
      for (const [k, v] of Object.entries(data.stats)) {
        // (a caller-supplied client `db` keeps the plain write: the merge takes its own pooled lock)
        if (!db && isProgressRuleKey(k)) (monotonicStats ||= {})[k] = v;
        else (plainStats ||= {})[k] = v;
      }
    }
    if (plainStats !== undefined) {
      // 2026-10-10 hotfix — prod users.stats is TEXT (index.ts
      // probeStatsColumnType); COALESCE(text, jsonb) failed the WHOLE UPDATE
      // (42804) — level / xp / achievements included — on every hand-complete
      // save since 89ac65e. Correct under BOTH column types (the loginIdentity.ts
      // masterIdGuardSql pattern): no trailing ::text — the assignment casts
      // jsonb->text for a TEXT column and is a no-op for a jsonb one.
      sets.push(`stats = COALESCE(NULLIF(stats::text, '')::jsonb, '{}'::jsonb) || $${idx++}::jsonb`);
      vals.push(JSON.stringify(plainStats));
    }
    // Achievements list should only grow — use a JSONB union via SQL so a
    // stale (empty) write doesn't erase unlocked achievements. We merge
    // existing + incoming, dedup, sort for stable comparison.
    if (data.achievements !== undefined) {
      sets.push(`achievements = (
        SELECT jsonb_agg(DISTINCT a ORDER BY a)::text
        FROM (
          SELECT jsonb_array_elements_text(achievements::jsonb) AS a
          UNION ALL
          SELECT jsonb_array_elements_text($${idx}::jsonb) AS a
        ) s
      )`);
      vals.push(JSON.stringify(data.achievements));
      idx++;
    }
    if (sets.length > 0) {
      vals.push(userId);
      await (db || pool).query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${idx}`, vals);
    }
    if (monotonicStats) await mergeUserStats(userId, monotonicStats, { monotonic: true });
    return true;
  } catch (err) {
    console.error(`[Auth] Failed to save progress userId=${userId} keys=${Object.keys(data).join(',')}:`, err);
    return false;
  }
}

export async function loadProgress(userId: number): Promise<AuthResult> {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
  if (rows.length === 0) return { success: false, error: 'User not found' };
  return { success: true, userData: formatUserData(rowToUserData(rows[0])) };
}

export async function isUserAdmin(userId: number): Promise<boolean> {
  const { rows } = await pool.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
  return rows[0]?.is_admin === true;
}

// Character whitelist for display names.
//
// 2026-05-13 — narrowed from Unicode-letter whitelist to ASCII-only per
// product decision. The prior \p{L}/\p{N} regex was deliberately
// permissive to support international names (João, Владимир, 美琪) but
// the lack of a script restriction allowed users to set sentence-length
// CJK display names that were unreadable to most players and didn't
// fit in leaderboard / chat / hand-history layouts. Going forward,
// display names must be plain ASCII letters/digits with the same
// basic punctuation as before.
//
// Existing rows that violate this rule are NOT auto-rewritten — they
// stay as-is until the user next edits, at which point they'll be
// forced to pick a conforming name. Admin can rewrite via the
// admin-app users page if a specific row needs immediate moderation.
//
// No angle brackets, quotes, semicolons, backticks, HTML entities —
// those have been the XSS/injection vectors in the wild when names
// get echoed back unescaped (chat lines, leaderboard, hand history).
const DISPLAY_NAME_RE = /^[A-Za-z0-9 _.'-]+$/;

/**
 * 2026-11-26 (players/profiles build, ON-9; contract online C8.2) - the machine codes of a
 * refused rename (`setDisplayNameResult.code`, additive: the live client shows `error`).
 */
export type DisplayNameRefusalCode =
  | 'name_length' | 'name_chars' | 'name_no_alnum' | 'name_phone_like' | 'name_reserved' | 'name_taken';

/**
 * The refusal for a raw name, or null when it may be stored (pure). The whitelist above
 * plus, since ON-9 (R-6: set-time and show-time rules agree), the two rules the SHOW-time
 * name already applied: 7+ digits = a phone number (it was accepted, then everyone else saw
 * "Player"), and 'Player' itself (the fallback, any case) is reserved.
 */
export function displayNameRefusal(name: unknown): { code: DisplayNameRefusalCode; error: string } | null {
  const trimmed = (typeof name === 'string' ? name : '').trim();
  if (trimmed.length < 2 || trimmed.length > 20) return { code: 'name_length', error: 'Name must be 2-20 characters' };
  if (!DISPLAY_NAME_RE.test(trimmed)) {
    return { code: 'name_chars', error: 'Name can only contain English letters, numbers, spaces, and _ . - \'' };
  }
  // Reject all-whitespace / all-punctuation names (would pass the regex
  // but look blank when rendered). Require at least one letter OR digit.
  if (!/[A-Za-z0-9]/.test(trimmed)) {
    return { code: 'name_no_alnum', error: 'Name must contain at least one letter or number' };
  }
  if (isPhoneLike(trimmed)) {
    return { code: 'name_phone_like', error: 'Name cannot contain 7 or more digits (it looks like a phone number)' };
  }
  if (isReservedDisplayName(trimmed)) {
    return { code: 'name_reserved', error: '"Player" is reserved - choose another name' };
  }
  return null;
}

export interface SetDisplayNameResult {
  success: boolean;
  error?: string;
  code?: DisplayNameRefusalCode | 'rename_rate_limited';
  retryAfterSec?: number;
  /** Success only: the account had NO valid name before (its first name; never rate-limited). */
  firstName?: boolean;
}

/**
 * ON-9 - the per-account rename limit, asked UNDER the row lock with whether this is the
 * account's first name. ok -> the rename is counted (`release()` if the write then fails).
 * Not asked at all when the name sent is exactly the one stored (a no-op save).
 */
export interface RenameGate {
  reserve(firstName: boolean): { ok: true; release: () => void } | { ok: false; retryAfterSec: number };
}

/**
 * Is `name` (trimmed, case-insensitive) already the display name of another ACTIVE row
 * (2026-11-26, players/profiles build ON-7, contract names C-16)? A banned row, a merged-away
 * tombstone ("mergedInto") and a carried-over guest row ("claimedBy") no longer reserve a name
 * (134 names were blocked by such rows, incl. a re-case of a player's own name held by his own
 * tombstone). Admin rows stay in the check (nobody takes an admin's name). The ONE rule of the
 * player's setDisplayName and the staff rename (adminSetDisplayName, NAME-2 / C-17).
 */
export async function isDisplayNameTakenByOther(name: string, exceptUserId: number): Promise<boolean> {
  const existing = await pool.query(
    `SELECT 1 FROM users WHERE LOWER(TRIM(display_name)) = LOWER($1) AND id <> $2
        AND COALESCE(banned, FALSE) = FALSE
        AND position('"mergedInto"' in COALESCE(stats::text, '')) = 0
        AND position('"claimedBy"' in COALESCE(stats::text, '')) = 0
      LIMIT 1`,
    [String(name).trim(), exceptUserId],
  );
  return existing.rows.length > 0;
}

export async function setDisplayName(userId: number, name: unknown, opts: { renameGate?: RenameGate } = {}): Promise<SetDisplayNameResult> {
  const refusal = displayNameRefusal(name);
  if (refusal) return { success: false, error: refusal.error, code: refusal.code };
  const trimmed = String(name).trim();
  // Already taken by another ACTIVE user (C-16; isDisplayNameTakenByOther above)?
  if (await isDisplayNameTakenByOther(trimmed, userId)) return { success: false, error: 'Name already taken', code: 'name_taken' };
  // The name and its source (displayNameSource 'player': the website follow never
  // overwrites a name the player chose) land in ONE locked write, so a concurrent
  // website sync (auth/onlineNames.ts, compare-and-set) can never stamp over it.
  // ON-9: the rename limit is asked under the same lock, with whether the row had a valid
  // name (its FIRST name is never limited): two renames in flight cannot both take the last slot.
  const client = await pool.connect();
  let held: { release: () => void } | null = null;
  let firstName = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT stats, display_name FROM users WHERE id = $1 FOR UPDATE', [userId]);
    firstName = signInDisplayName(rows[0]?.display_name) === null;
    // ON-9 review (2026-11-26) - saving the name he already has (the .online editor opens
    // filled in with it; Save / Enter with no edit still sends it) is not a rename: it never
    // takes one of the 3-per-24 h slots. Exact text only - a re-case is a rename. The write
    // below still runs (it stamps displayNameSource 'player', as any save always did).
    const stored = rows[0]?.display_name;
    const unchanged = typeof stored === 'string' && stored.trim() === trimmed;
    if (opts.renameGate && !unchanged) {
      const gate = opts.renameGate.reserve(firstName);
      if (!gate.ok) {
        await client.query('ROLLBACK');
        return {
          success: false, code: 'rename_rate_limited', retryAfterSec: gate.retryAfterSec,
          error: 'You have changed your name too often - try again later.',
        };
      }
      held = gate;
    }
    const stats = { ...parseStatsColumn(rows[0]?.stats), displayNameSource: 'player' };
    await client.query('UPDATE users SET display_name = $1, stats = $2 WHERE id = $3', [trimmed, JSON.stringify(stats), userId]);
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    if (held) held.release();
    throw e;
  } finally {
    client.release();
  }
  return { success: true, firstName };
}

export async function isUserBanned(userId: number): Promise<boolean> {
  const { rows } = await pool.query('SELECT banned FROM users WHERE id = $1', [userId]);
  return rows[0]?.banned === true;
}

/**
 * Every user for the ADMIN dashboard (admin-gated caller). 2026-10-11 (R2,
 * APPUI-34): also xp / handsPlayed / handsWon / winRate (0-100, 1 decimal) /
 * displayName — the user drawer showed zeros for XP, Hands and Win.
 * 2026-12-11 (player discipline step 9, P9-SPEC.md 5.3; additive): + masterUserId (the row's
 * stats.masterUserId stamp, null when none: the dashboard's "Suspend with notice in the admin
 * app" link) and banKind ('ban' | 'merged' | 'retired' | null: a merge tombstone and the retired
 * admin seed are banned too, and are never "an admin banned this person"). Parsed from the stats
 * this query already reads.
 */
export async function getAllUsers(): Promise<Array<{
  id: number; username: string; displayName: string | null; chips: number; level: number; xp: number;
  handsPlayed: number; handsWon: number; winRate: number; isAdmin: boolean; banned: boolean;
  masterUserId: string | null; banKind: BanKind | null;
}>> {
  const { rows } = await pool.query('SELECT id, username, display_name, chips, level, xp, stats::text AS stats, is_admin, banned FROM users');
  return rows.map((u: any) => {
    const s = parseStatsColumn(u.stats);
    const handsPlayed = Number(s.handsPlayed || s.totalHandsPlayed) || 0;
    const handsWon = Number(s.handsWon) || 0;
    return {
      id: u.id, username: u.username, displayName: u.display_name ?? null, chips: Number(u.chips) || 0, level: u.level,
      xp: Number(u.xp) || 0, handsPlayed, handsWon, winRate: handsPlayed > 0 ? Math.round((handsWon / handsPlayed) * 1000) / 10 : 0,
      isAdmin: u.is_admin, banned: u.banned,
      masterUserId: masterIdFromStats(s), banKind: banKindOf(u.banned, s),
    };
  });
}

export async function banUser(userId: number): Promise<boolean> {
  try { await pool.query('UPDATE users SET banned = TRUE, token_version = COALESCE(token_version, 0) + 1 WHERE id = $1', [userId]); return true; } catch { return false; }
}

export async function unbanUser(userId: number): Promise<boolean> {
  try { await pool.query('UPDATE users SET banned = FALSE WHERE id = $1', [userId]); return true; } catch { return false; }
}

export async function getUserChips(userId: number): Promise<number> {
  const { rows } = await pool.query('SELECT chips FROM users WHERE id = $1', [userId]);
  return rows[0]?.chips ?? 0;
}

/**
 * The query surface the chip paths need. 2026-10-09: `deductChips` /
 * `addChipsToUser` accept an optional `db` so a caller that must move chips
 * INSIDE its own transaction (the guest carry-over, auth/guestClaim.ts) runs
 * the SAME atomic statement on its transaction client instead of hand-writing
 * a second chip-write path. Omitted = the shared pool, exactly as before.
 */
export interface ChipQueryable {
  query(text: string, params?: unknown[]): Promise<{ rowCount?: number | null }>;
}

/**
 * 2026-10-11 (.online R1, AUTH-4) — a chip / star movement is a positive
 * whole number. `chips = chips - $1` with a NEGATIVE amount is a credit (a
 * private table with minBuyIn -1,000,000 minted that way), and an
 * `addChipsToUser` with one is an unchecked debit; NaN / fractions failed in
 * Postgres anyway. Refused here before any SQL (logged `[chip-amount-refused]`)
 * as the second line of defence behind the handlers' own validation. Every
 * caller was checked: none moves a negative or fractional amount on purpose.
 */
function isPositiveWholeAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount > 0;
}
function refuseAmount(fn: string, userId: number, amount: unknown): false {
  console.warn(`[chip-amount-refused] ${JSON.stringify({ fn, userId, amount: String(amount) })}`);
  return false;
}

export async function deductChips(userId: number, amount: number, db?: ChipQueryable): Promise<boolean> {
  // A deduction of nothing is never a valid buy-in / fee either (0 refused too).
  if (!isPositiveWholeAmount(amount)) return refuseAmount('deductChips', userId, amount);
  try {
    const { rowCount } = await (db || pool).query('UPDATE users SET chips = chips - $1 WHERE id = $2 AND chips >= $1', [amount, userId]);
    return (rowCount ?? 0) > 0;
  } catch { return false; }
}

/**
 * Platform sweep 2026-12-22 (ps-game-cashout-single-attempt-loss) — an
 * idempotency key for ONE wallet credit (a cash-out, a buy-in refund). The same
 * key is credited at most once, ever: by addChipsToUser below, or by the prize
 * ledger (src/game/prizeLedger.ts) retrying it, which shares prize_payouts.
 */
export interface WalletCreditKey {
  key: string;
  /** prize_payouts.kind, e.g. CASH_OUT, BUY_IN_REFUND. */
  kind: string;
  details?: Record<string, unknown>;
}

/**
 * The idempotent credit: the key's prize_payouts row and the wallet credit in
 * ONE statement (one implicit transaction), so they commit together or not at
 * all. A key already in prize_payouts (an earlier attempt committed, even one
 * whose answer was lost) inserts nothing and credits nothing. Casts on every
 * parameter: each is typed once for both statements.
 */
export const IDEMPOTENT_CHIP_CREDIT_SQL = `WITH ins AS (
  INSERT INTO prize_payouts (payout_key, user_id, amount, kind, details)
  VALUES ($1::text, $2::integer, $3::bigint, $4::text, $5::jsonb)
  ON CONFLICT (payout_key) DO NOTHING
  RETURNING payout_key
)
UPDATE users SET chips = chips + $3::bigint WHERE id = $2::integer AND EXISTS (SELECT 1 FROM ins)`;

export async function addChipsToUser(userId: number, chips: number, db?: ChipQueryable, idem?: WalletCreditKey): Promise<boolean> {
  if (chips === 0) return true; // nothing to credit (no write; same result as before)
  if (!isPositiveWholeAmount(chips)) return refuseAmount('addChipsToUser', userId, chips);
  try {
    // Platform sweep 2026-12-22 — with a key: exactly once (a retry under the same key is a no-op).
    if (idem && typeof idem.key === 'string' && idem.key) {
      await (db || pool).query(IDEMPOTENT_CHIP_CREDIT_SQL, [idem.key, userId, chips, String(idem.kind || 'CREDIT'), JSON.stringify(idem.details || {})]);
      return true;
    }
    await (db || pool).query('UPDATE users SET chips = chips + $1 WHERE id = $2', [chips, userId]);
    return true;
  } catch { return false; }
}

/**
 * Atomically commit a level-up reward: credit chips + stars AND ratchet the level
 * in a SINGLE UPDATE, gated on the level actually advancing (`level < $newLevel`).
 * 2026-07-05 audit P3 fix: ProgressionManager.addXP used to credit the chips
 * (addChipsToUser) and ratchet the level (saveProgress) as two independent
 * fire-and-forget writes; a crash between them let a rehydrate reload the OLD
 * level, re-cross the threshold, and re-mint that level's chips. Doing both in one
 * statement with the level-advance guard makes it exactly-once: either both land
 * (level up + credited once) or neither (retried on rehydrate), and a retry after
 * a successful commit is a no-op because `level < $newLevel` is then false.
 */
export async function commitLevelUpReward(
  userId: number, chips: number, stars: number, newLevel: number, xp: number
): Promise<void> {
  try {
    await pool.query(
      `UPDATE users
          SET chips = chips + $1,
              stars = stars + $2,
              level = GREATEST(level, $3),
              xp = $4
        WHERE id = $5 AND level < $3`,
      [chips, stars, newLevel, xp, userId]
    );
  } catch (e: any) {
    console.warn(`[commitLevelUpReward ${userId}]`, e?.message);
  }
}

/**
 * Atomic "broke refill": add `amount` chips ONLY if the user is currently below
 * `threshold`. Returns the new balance, or null if not applied (not broke, or a
 * concurrent refill already fired). Closes the claimRefill TOCTOU (audit H6,
 * 2026-07-01) where a read-then-add let two concurrent emits both pass the
 * broke check and each add the refill. The `chips < threshold` predicate lives
 * INSIDE the UPDATE so exactly one of N concurrent calls can match.
 */
export async function refillBrokeUser(userId: number, threshold: number, amount: number): Promise<number | null> {
  try {
    const { rows } = await pool.query(
      'UPDATE users SET chips = chips + $1 WHERE id = $2 AND chips < $3 RETURNING chips',
      [amount, userId, threshold]
    );
    return rows.length ? Number(rows[0].chips) : null;
  } catch (e: any) {
    console.warn(`[refillBrokeUser ${userId}]`, e?.message);
    return null;
  }
}

export async function bumpTokenVersion(userId: number): Promise<void> {
  await pool.query('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1', [userId]);
}

export async function getTotalUsers(): Promise<number> {
  const { rows } = await pool.query('SELECT COUNT(*) as count FROM users');
  return parseInt(rows[0].count);
}

/**
 * Merge `patch` into users.stats under a row lock. `opts.monotonic` (2026-10-11,
 * R2 — ECON-10) merges by the progress rules (progression/progressMerge): the
 * counters only ever go up (max), sets union, dated windows keep the newest —
 * the hand-complete save of the per-user progress record uses it, so no save
 * (a stale entry, a second process) can ever lower a counter. Without it the
 * patch's keys overwrite (identity stamps, one-time flags).
 * `opts.rethrow` (2026-11-02, broadcast P1-S1) — a failed merge is still rolled
 * back and logged, then THROWN, for a caller that must tell the user it did not
 * save (setBroadcastOptOut answers `save_failed`). Every existing caller omits it:
 * unchanged, a failure resolves as before.
 */
export async function mergeUserStats(userId: number, patch: Record<string, any>, opts: { monotonic?: boolean; rethrow?: boolean } = {}): Promise<void> {
  // Earned 2026-05-02 audit: pre-fix, this was a plain read-modify-write.
  // Two concurrent calls both read {handsWon: 5}, both write back, second
  // wins → first's increment lost. Now wrap SELECT + UPDATE in a transaction
  // with `FOR UPDATE` row lock so concurrent merges serialize cleanly.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT stats FROM users WHERE id = $1 FOR UPDATE', [userId]);
    // 2026-08-17 P1 — was `JSON.parse(rows[0]?.stats || '{}')` inside a
    // swallowing try/catch. That is a SILENT FULL-COLUMN WIPE whenever the pg
    // driver hands back an object, which it does when the column is jsonb:
    // `JSON.parse(someObject)` stringifies to "[object Object]", throws
    // SyntaxError, the catch leaves `existing = {}`, and the UPDATE below then
    // writes ONLY `patch` — replacing every other key in the column. This
    // function is named "merge" and runs on EVERY completed hand, so under the
    // jsonb hypothesis it was quietly deleting chipRecoveryGrantApplied,
    // starsRecoveryGrantApplied, and (newly, and much more dangerously) the
    // `masterUserId` ownership stamp the identity guard depends on — for
    // exactly the most active players.
    //
    // `parseStatsColumn` is the shared reader: object in ⇒ object out, JSON
    // text in ⇒ parsed out, anything else ⇒ {}. Nothing depended on the old
    // throw; the catch discarded it and fell through to the same `{}`, so this
    // strictly restores the documented merge behaviour under jsonb and is a
    // no-op under TEXT. See index.ts probeStatsColumnType for which one prod
    // actually has — /api/health reports it.
    const existing = parseStatsColumn(rows[0]?.stats);
    const merged = opts.monotonic ? mergeProgressStats(existing, patch) : { ...existing, ...patch };
    await client.query('UPDATE users SET stats = $1 WHERE id = $2', [JSON.stringify(merged), userId]);
    await client.query('COMMIT');
  } catch (e: any) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    console.warn(`[mergeUserStats ${userId}] failed (nothing written):`, e?.message || e);
    if (opts.rethrow) throw e;
  } finally {
    client.release();
  }
}

/**
 * 2026-11-02 (.online tournament broadcast, P1-S1) — the per-player broadcast
 * opt-out (`users.stats.broadcastOptOut`, written through mergeUserStats) of
 * local rows, looked up by local id and / or by MASTER id (a qualifier entrant
 * has no local id on the tournament record — only `masterUserId`). TEXT-safe
 * and corrupt-row-safe like accountMerge.masterRowSql (pg_input_is_valid); a
 * merged tombstone row is skipped. At most 500 ids of each kind. Local ids
 * are a primary-key read; master ids need the stats expression (a scan of
 * users on a TEXT column), so the broadcast cache asks by local id whenever it
 * has one (every qualifier registrant records his localUserId) and by master id
 * only for an entrant it has none for.
 * THROWS on a DB error: the caller keeps those players unknown, which the
 * broadcast shows as 'Player' (fail-closed).
 */
export async function loadBroadcastOptOuts(q: { userIds?: number[]; masterIds?: string[] }): Promise<Array<{ id: number; masterUserId: string | null; optOut: boolean }>> {
  const userIds = [...new Set((q.userIds || []).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  const masterIds = [...new Set((q.masterIds || []).filter((s) => typeof s === 'string' && s.length > 0).map(String))].slice(0, 500);
  const cols = `id,
       CASE WHEN pg_input_is_valid(stats::text, 'jsonb') THEN (stats::text)::jsonb ->> 'masterUserId' END AS m,
       CASE WHEN pg_input_is_valid(stats::text, 'jsonb') THEN (stats::text)::jsonb ->> 'broadcastOptOut' END AS o,
       COALESCE(CASE WHEN pg_input_is_valid(stats::text, 'jsonb') THEN ((stats::text)::jsonb ? 'mergedInto') END, false) AS tomb`;
  const out = new Map<number, { id: number; masterUserId: string | null; optOut: boolean }>();
  const take = (rows: any[]) => {
    for (const r of rows) if (!r.tomb) out.set(Number(r.id), { id: Number(r.id), masterUserId: r.m ? String(r.m) : null, optOut: r.o === 'true' });
  };
  if (userIds.length > 0) take((await pool.query(`SELECT ${cols} FROM users WHERE id = ANY($1::int[])`, [userIds])).rows);
  if (masterIds.length > 0) {
    take((await pool.query(
      `SELECT ${cols} FROM users
        WHERE (CASE WHEN pg_input_is_valid(stats::text, 'jsonb') THEN (stats::text)::jsonb ->> 'masterUserId' END) = ANY($1::text[])`,
      [masterIds],
    )).rows);
  }
  return [...out.values()];
}

export interface LeaderboardEntry {
  /**
   * 2026-10-11 (R1, ECON-3) — the PUBLIC display name (social/publicIdentity),
   * never users.username (phone numbers / first.last slugs). Kept under the
   * key `username` because that is what poker-3d's leaderboards render.
   */
  rank: number; username: string; displayName: string; chips: number; level: number;
  handsPlayed: number; handsWon: number; winRate: number; biggestPot: number;
  /** INTERNAL — the socket handler turns it into the viewer's `isYou` and drops it. */
  userId: number;
}

/** Read-only query surface (R1: lets the public-name readers run against a test double). */
export interface RowQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export async function getLeaderboard(limit = 50, period = 'alltime', db?: RowQueryable): Promise<LeaderboardEntry[]> {
  const now = Date.now();
  let cutoff = 0;
  if (period === 'daily') cutoff = now - 86400000;
  else if (period === 'weekly') cutoff = now - 7 * 86400000;
  else if (period === 'season') cutoff = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();

  // For time-filtered periods we must fetch a large pool first, then filter by activity
  // window and re-rank within it. Capping at top-N by chips before filtering would silently
  // exclude active players who happen to sit outside the chip-count top-N.
  const fetchLimit = cutoff > 0 ? 5000 : limit;
  // R1 (ECON-3) — never an admin row (the seed admin sat at #1 with ~2B
  // chips), a banned row, an account-merge tombstone or a retired guest row;
  // the display name only (else 'Player').
  // 2026-11-26 (players/profiles build ON-13; owner DEC-22 (a)) — the RANKABLE filter of the
  // Daily / Weekly / Season boards (LISTABLE + not an unclaimed GuestNNNN row): an unclaimed
  // guest, who can never play again, sat at #49 All-Time while the other boards hid it. Guests
  // stay visible in search / profiles until the retire step (DEC-22 says All-Time only).
  const { rows } = await (db || pool).query(
    `SELECT id, display_name, chips, level, stats FROM users WHERE ${rankableUserSql()} ORDER BY chips DESC LIMIT $1`,
    [fetchLimit]
  );

  const candidates: LeaderboardEntry[] = [];
  for (const row of rows) {
    const stats: Record<string, any> = parseStatsColumn(row.stats);
    if (cutoff > 0 && (stats.lastHandAt || 0) < cutoff) continue;
    const handsPlayed = stats.handsPlayed || stats.totalHandsPlayed || 0;
    const handsWon = stats.handsWon || 0;
    const name = publicDisplayName(row.display_name);
    candidates.push({ rank: 0, username: name, displayName: name, chips: row.chips, level: row.level,
      handsPlayed, handsWon, winRate: handsPlayed > 0 ? Math.round((handsWon / handsPlayed) * 1000) / 10 : 0,
      biggestPot: stats.biggestPot || 0, userId: Number(row.id) });
  }

  // Re-sort by chips within the filtered window, then assign ranks
  candidates.sort((a, b) => b.chips - a.chips);
  return candidates.slice(0, limit).map((e, i) => ({ ...e, rank: i + 1 }));
}

/**
 * 2026-10-11 (R1, ECON-3 / APPUI-1) — player search on the DISPLAY NAME (it
 * used to LIKE-match users.username and return id, username — phone numbers
 * — and the wallet balance). Only listable rows whose display name is shown
 * as itself; LIKE wildcards in the query are escaped. No chips, no username.
 */
export async function searchUsers(query: string, limit = 10, db?: RowQueryable): Promise<Array<{ id: number; displayName: string; level: number }>> {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  const { rows } = await (db || pool).query(
    `SELECT id, display_name, level FROM users
      WHERE ${LISTABLE_USER_SQL} AND display_name IS NOT NULL AND LOWER(display_name) LIKE $1 ESCAPE '\\'
      ORDER BY LOWER(display_name) LIMIT $2`,
    [`%${escapeLikePattern(q)}%`, Math.max(1, Math.min(25, limit * 2))]
  );
  return rows
    .filter((r: any) => isPublicDisplayName(r.display_name))
    .slice(0, limit)
    .map((r: any) => ({ id: Number(r.id), displayName: String(r.display_name).trim(), level: Number(r.level) || 1 }));
}

/**
 * 2026-10-11 (R1, APPUI-14) — the accounts whose display name is EXACTLY
 * `name` (case-insensitive, listable rows only; at most `limit`). A friend
 * request by name resolves only when this returns exactly one.
 */
export async function findUsersByDisplayName(name: string, limit = 2, db?: RowQueryable): Promise<Array<{ id: number; displayName: string }>> {
  const n = String(name || '').trim();
  if (!isPublicDisplayName(n)) return [];
  const { rows } = await (db || pool).query(
    `SELECT id, display_name FROM users WHERE ${LISTABLE_USER_SQL} AND LOWER(TRIM(display_name)) = LOWER($1) ORDER BY id LIMIT $2`,
    [n, Math.max(1, limit)]
  );
  return rows.map((r: any) => ({ id: Number(r.id), displayName: String(r.display_name).trim() }));
}

/**
 * 2026-11-26 (players/profiles build, ON-11; contract online C11) — public names of the local
 * user ids ANOTHER player may look up by id (`requestProfile {userId}`, `sendFriendRequest
 * {userId}`): LISTABLE rows only (not banned, not an admin, not a merge tombstone, not a retired
 * guest, not a closed website account). getPublicNames (no filter) answered any id - a scripted
 * client could read banned / merged / admin rows and map any local id to a public id. Unknown or
 * unlisted ids are absent.
 */
export async function getListablePublicNames(userIds: number[], db?: RowQueryable): Promise<Map<number, string>> {
  const ids = [...new Set(userIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map<number, string>();
  if (ids.length === 0) return out;
  const { rows } = await (db || pool).query(`SELECT id, display_name FROM users WHERE id = ANY($1::int[]) AND ${LISTABLE_USER_SQL}`, [ids]);
  for (const r of rows) out.set(Number(r.id), publicDisplayName(r.display_name));
  return out;
}

/**
 * 2026-10-11 (R1) — public names (publicDisplayName) of local user ids; unknown ids are absent.
 * NOT filtered: for names of accounts the server already holds (the sender of a request, the
 * entrants of a game). A lookup BY ID for another player uses getListablePublicNames (ON-11).
 */
export async function getPublicNames(userIds: number[], db?: RowQueryable): Promise<Map<number, string>> {
  const ids = [...new Set(userIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map<number, string>();
  if (ids.length === 0) return out;
  const { rows } = await (db || pool).query('SELECT id, display_name FROM users WHERE id = ANY($1::int[])', [ids]);
  for (const r of rows) out.set(Number(r.id), publicDisplayName(r.display_name));
  return out;
}

// =============================================================================
// Persistence sweep helpers (stars, inventory, claims, customization, etc.)
// =============================================================================

/** Update the stars balance for a user. Fire-and-forget friendly.
 *
 * WARNING: plain SET — callers must hold a hydrated in-memory source of
 * truth before writing, or data from parallel grants can be clobbered.
 * Prefer `addStarsToUser` / `deductStars` for grants. `persistStars` is
 * only appropriate for full-snapshot resync paths (graceful shutdown,
 * durable-state reconciliation) where the caller has loaded fresh DB
 * state first.
 */
export async function persistStars(userId: number, stars: number): Promise<void> {
  try {
    // GREATEST ratchet: a stale in-memory stars value (e.g. fresh-init 0
    // racing a real grant) cannot regress the DB. Mirrors the pattern
    // used for `level` and session `xp` in saveProgress. Belt + suspenders
    // on top of the `progress.hydrated` gate at the call site.
    // Earned: CLAUDE.md cites this as a class of historical regression.
    // 2026-10-10 — never on a row the account merge retired: an ABSOLUTE write
    // there would be redirected to the survivor as a fresh credit by the
    // redirect_merged_account_credit trigger (a mint). No caller today.
    await pool.query(`UPDATE users SET stars = GREATEST(stars, $1) WHERE id = $2 AND position('"mergedInto"' in COALESCE(stats::text, '')) = 0`, [Math.max(0, Math.floor(stars)), userId]);
  } catch (e: any) {
    console.warn(`[persistStars ${userId}]`, e.message);
  }
}

/** Atomic additive star credit — analogous to addChipsToUser.
 *  Postgres serializes `stars = stars + $1` correctly across concurrent
 *  writes, so grants can't clobber each other. Use for daily rewards,
 *  battle pass, scratch cards, shop refunds — anywhere a delta is added. */
export async function addStarsToUser(userId: number, stars: number, db?: ChipQueryable): Promise<boolean> {
  // R1 (AUTH-4) — a negative, fractional or non-numeric grant is refused (it
  // used to be floored / clamped silently); 0 stays a no-op success.
  // R2 — `db`: run on a caller's transaction client (economy settlements).
  if (stars === 0) return true;
  if (!isPositiveWholeAmount(stars)) return refuseAmount('addStarsToUser', userId, stars);
  try {
    const amount = stars;
    await (db || pool).query('UPDATE users SET stars = stars + $1 WHERE id = $2', [amount, userId]);
    return true;
  } catch (e: any) {
    console.error(`[addStarsToUser ${userId}] amount=${stars}`, e.message);
    return false;
  }
}

/** Atomic check-and-deduct — returns false if balance insufficient. */
export async function deductStars(userId: number, stars: number): Promise<boolean> {
  try {
    const amount = Math.max(0, Math.floor(stars));
    if (amount === 0) return true;
    const { rowCount } = await pool.query(
      'UPDATE users SET stars = stars - $1 WHERE id = $2 AND stars >= $1',
      [amount, userId]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.error(`[deductStars ${userId}] amount=${stars}`, e.message);
    return false;
  }
}

/** Load the durable progression fields from DB (seed values for ProgressionManager.getOrCreateProgress). */
/** stats.clientData of a users.stats value (TEXT or JSONB), or null — never throws on a bad row. */
function clientDataOf(stats: unknown): Record<string, unknown> | null {
  let o: any = stats;
  if (typeof o === 'string') { try { o = JSON.parse(o || '{}'); } catch { return null; } }
  const cd = o && typeof o === 'object' ? o.clientData : null;
  return cd && typeof cd === 'object' && !Array.isArray(cd) ? cd : null;
}

export async function loadDurableProgress(userId: number): Promise<{
  stars: number;
  loginStreak: number;
  lastLoginClaimDate: string | null;
  scratchCardsAvailable: number;
  handsSinceLastScratch: number;
  customization: any;
  preferences: any;
  /** R2 — the client-owned saved blob (stats.clientData: settings / career / missions UI state), or null. */
  clientData: Record<string, unknown> | null;
} | null> {
  try {
    const { rows } = await pool.query(
      `SELECT stars, login_streak, last_login_claim_date, scratch_cards_available, hands_since_last_scratch, customization, preferences, stats
         FROM users WHERE id = $1`,
      [userId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      stars: r.stars || 0,
      loginStreak: r.login_streak || 0,
      lastLoginClaimDate: r.last_login_claim_date ? new Date(r.last_login_claim_date).toISOString().slice(0, 10) : null,
      scratchCardsAvailable: r.scratch_cards_available || 0,
      handsSinceLastScratch: r.hands_since_last_scratch || 0,
      customization: r.customization || {},
      preferences: r.preferences || {},
      clientData: clientDataOf(r.stats),
    };
  } catch (e: any) {
    console.warn(`[loadDurableProgress ${userId}]`, e.message);
    return null;
  }
}

/** Load the user's full inventory with equipped flags. */
export async function loadInventory(userId: number): Promise<Array<{ item_type: string; item_id: string; equipped: boolean; acquired_at: string }>> {
  try {
    const { rows } = await pool.query(
      `SELECT item_type, item_id, equipped, acquired_at FROM user_inventory WHERE user_id = $1 ORDER BY acquired_at`,
      [userId]
    );
    return rows;
  } catch (e: any) {
    console.warn(`[loadInventory ${userId}]`, e.message);
    return [];
  }
}

/** Grant a cosmetic item. Returns true if newly granted, false if already owned. `db` = a transaction client (R2). */
export async function grantItem(userId: number, itemType: string, itemId: string, db?: ChipQueryable): Promise<boolean> {
  try {
    const { rowCount } = await (db || pool).query(
      `INSERT INTO user_inventory (user_id, item_type, item_id) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, item_type, item_id) DO NOTHING`,
      [userId, itemType, itemId]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[grantItem ${userId} ${itemType}/${itemId}]`, e.message);
    return false;
  }
}

/** Equip an item. Unequips other items of the same type first. Returns true if owned+equipped. */
export async function equipItem(userId: number, itemType: string, itemId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount: owns } = await client.query(
      `SELECT 1 FROM user_inventory WHERE user_id = $1 AND item_type = $2 AND item_id = $3`,
      [userId, itemType, itemId]
    );
    if ((owns || 0) === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(`UPDATE user_inventory SET equipped = FALSE WHERE user_id = $1 AND item_type = $2`, [userId, itemType]);
    await client.query(`UPDATE user_inventory SET equipped = TRUE WHERE user_id = $1 AND item_type = $2 AND item_id = $3`, [userId, itemType, itemId]);
    await client.query('COMMIT');
    return true;
  } catch (e: any) {
    try { await client.query('ROLLBACK'); } catch {}
    console.warn(`[equipItem ${userId} ${itemType}/${itemId}]`, e.message);
    return false;
  } finally {
    client.release();
  }
}

// 2026-07-07 gap-fill — Career Mode durable progress + once-per-venue reward.
/** Upsert career progress; ratchets stars up (never down) and is idempotent. */
export async function upsertCareerProgress(userId: number, venue: number, stage: number, stars: number): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO user_career_progress (user_id, venue, stage, stars) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, venue, stage)
         DO UPDATE SET stars = GREATEST(user_career_progress.stars, EXCLUDED.stars), completed_at = NOW()`,
      [userId, venue, stage, stars]
    );
  } catch (e: any) {
    console.warn(`[upsertCareerProgress ${userId} v${venue}/s${stage}]`, e.message);
  }
}

/** Load a user's career progress as {venue, stage, stars} rows. */
export async function loadCareerProgress(userId: number): Promise<Array<{ venue: number; stage: number; stars: number }>> {
  try {
    const { rows } = await pool.query(
      `SELECT venue, stage, stars FROM user_career_progress WHERE user_id = $1 ORDER BY venue, stage`,
      [userId]
    );
    return rows.map((r: any) => ({ venue: r.venue, stage: r.stage, stars: r.stars }));
  } catch (e: any) {
    console.warn(`[loadCareerProgress ${userId}]`, e.message);
    return [];
  }
}

/** Atomically claim a venue's one-time completion reward. Returns true only the
 *  FIRST time (so the chip/cosmetic payout is granted exactly once per venue). */
export async function claimCareerReward(userId: number, venue: number): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO user_career_reward_claims (user_id, venue) VALUES ($1, $2)
         ON CONFLICT (user_id, venue) DO NOTHING`,
      [userId, venue]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[claimCareerReward ${userId} v${venue}]`, e.message);
    return false;
  }
}

/** Check if a daily claim of a given type has already been made today. */
export async function hasClaimedToday(userId: number, claimType: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM user_daily_claims WHERE user_id = $1 AND claim_type = $2 AND claim_date = (NOW() AT TIME ZONE 'America/Denver')::date`,
      [userId, claimType]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[hasClaimedToday ${userId} ${claimType}]`, e.message);
    return false;
  }
}

/**
 * Insert into user_daily_claims with ON CONFLICT DO NOTHING. Returns true
 * if this is a new claim (row was inserted), false if it was already
 * claimed today.
 * 2026-05-11 stats audit — claimDailyBonus used to be in-memory only,
 * letting a Railway redeploy + rehydrate desync state and double-credit
 * within seconds.
 */
export async function recordDailyClaim(userId: number, claimType: string, payload: any = null): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO user_daily_claims (user_id, claim_type, claim_date, payload) VALUES ($1, $2, (NOW() AT TIME ZONE 'America/Denver')::date, $3)
         ON CONFLICT (user_id, claim_type, claim_date) DO NOTHING`,
      [userId, claimType, payload ? JSON.stringify(payload) : null]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[recordDailyClaim ${userId} ${claimType}]`, e.message);
    return false;
  }
}

/** Update login streak after a successful claim. */
export async function updateLoginStreak(userId: number, streak: number): Promise<void> {
  try {
    await pool.query(
      `UPDATE users SET login_streak = $1, last_login_claim_date = (NOW() AT TIME ZONE 'America/Denver')::date WHERE id = $2`,
      [streak, userId]
    );
  } catch (e: any) {
    console.warn(`[updateLoginStreak ${userId}]`, e.message);
  }
}

/**
 * One dealt-in hand's scratch-card tick + the row's wallet after it (C5: the
 * hand-complete push is DB-fresh). `capped` (2026-11, bots review E7): the
 * hand would have banked a card but today's (Denver) SCRATCH_CARDS_PER_DAY
 * cards from hands are already banked; the counter holds at
 * SCRATCH_HANDS_PER_CARD until the next Denver day.
 */
export interface ScratchTick { awarded: boolean; chips: number; stars: number; scratchCardsAvailable: number; capped: boolean }

/** Rewarded hands per scratch card banked from hands. */
export const SCRATCH_HANDS_PER_CARD = 20;
/**
 * 2026-11 (bots review, E7) — cards a user can bank from hands per Denver day.
 * Env SCRATCH_CARDS_PER_DAY (a non-negative integer); default 10; 0 = no cap
 * (the no-deploy rollback). Owner call 2026-11-04: 10.
 */
export const SCRATCH_CARDS_PER_DAY: number = ((raw: string | undefined): number => {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(n) && n >= 0 ? n : 10;
})(process.env.SCRATCH_CARDS_PER_DAY);

/**
 * Fix round 2 (ECON-R2 / SCD-1, 2026-11-05) — the E7 columns at this boot (health
 * economy.handRewards.scratchCapColumns). alterFailed / alterFailures: initDB's ADD
 * COLUMN for users.scratch_earned_on / scratch_earned_today failed (a lock wait past
 * the 8 s statement_timeout in a deploy overlap, …; logged `[scratch-cap-columns]`).
 * uncappedTicks: ticks whose capped UPDATE found a column missing (Postgres 42703)
 * and ran the pre-cap UPDATE instead (0dc1b96's: no daily cap) — scratch progress
 * never stops; the cap is back at the first boot whose ALTER succeeds.
 */
export const scratchCapColumnState = { alterFailed: false, alterFailures: 0, uncappedTicks: 0, lastError: null as string | null };
const SCRATCH_CAP_COLUMNS_TAG = '[scratch-cap-columns]';
function noteScratchCapAlterFailed(column: string, e: any): void {
  scratchCapColumnState.alterFailed = true;
  scratchCapColumnState.alterFailures++;
  scratchCapColumnState.lastError = String(e?.message || e).slice(0, 200);
  console.error(`${SCRATCH_CAP_COLUMNS_TAG} ${JSON.stringify({ event: 'alter_failed', column, code: e?.code || null, error: scratchCapColumnState.lastError })}`);
}

/**
 * Increment hands_since_last_scratch; when it reaches SCRATCH_HANDS_PER_CARD,
 * bank a card and reset the counter, unless the user already banked
 * SCRATCH_CARDS_PER_DAY cards from hands today (Denver) — then the counter
 * holds at SCRATCH_HANDS_PER_CARD and the tick reports `capped`; the first
 * hand of the next Denver day banks (no card is owed retroactively). Returns
 * the tick (awarded + the wallet columns the same UPDATE returns — R2: the
 * hand-complete progress push reads the wallet from here, no extra round
 * trip), or false on a missing row / DB error.
 */
export async function tickScratchProgress(userId: number): Promise<ScratchTick | false> {
  try {
    // 2026-06-19 fix: do the increment + cross-threshold reset/award in ONE
    // atomic UPDATE. The previous two-statement version (increment, read, then a
    // separate reset+award) let two concurrent hand-completes for the same user
    // both read >=20 and both award → double-banked card. After this single
    // statement, hands_since_last_scratch is 0 exactly when a card was just
    // awarded (a +1 can never produce 0 otherwise), so that's our award signal.
    //
    // 2026-11 (bots review, E7) — the daily cap. The award condition
    //   A = hands_since_last_scratch + 1 >= $2
    //       AND NOT ($3 > 0 AND scratch_earned_on IS NOT DISTINCT FROM d.today AND scratch_earned_today >= $3)
    // is written INLINE in every CASE (never computed in the FROM subquery):
    // every SET expression reads the OLD row under the row lock, so the
    // 2026-06-19 double-award guard still holds. d.today is the Denver date.
    const { rows } = await pool.query(
      `UPDATE users SET
         hands_since_last_scratch = CASE
           WHEN hands_since_last_scratch + 1 >= $2
            AND NOT ($3 > 0 AND scratch_earned_on IS NOT DISTINCT FROM d.today AND scratch_earned_today >= $3)
           THEN 0 ELSE LEAST(hands_since_last_scratch + 1, $2) END,
         scratch_cards_available = scratch_cards_available + CASE
           WHEN hands_since_last_scratch + 1 >= $2
            AND NOT ($3 > 0 AND scratch_earned_on IS NOT DISTINCT FROM d.today AND scratch_earned_today >= $3)
           THEN 1 ELSE 0 END,
         scratch_earned_today = CASE
           WHEN hands_since_last_scratch + 1 >= $2
            AND NOT ($3 > 0 AND scratch_earned_on IS NOT DISTINCT FROM d.today AND scratch_earned_today >= $3)
           THEN (CASE WHEN scratch_earned_on IS NOT DISTINCT FROM d.today THEN scratch_earned_today + 1 ELSE 1 END)
           ELSE scratch_earned_today END,
         scratch_earned_on = CASE
           WHEN hands_since_last_scratch + 1 >= $2
            AND NOT ($3 > 0 AND scratch_earned_on IS NOT DISTINCT FROM d.today AND scratch_earned_today >= $3)
           THEN d.today ELSE scratch_earned_on END
       FROM (SELECT (NOW() AT TIME ZONE 'America/Denver')::date AS today) d
       WHERE users.id = $1
       RETURNING users.hands_since_last_scratch, users.chips, users.stars, users.scratch_cards_available,
                 (users.hands_since_last_scratch >= $2) AS capped`,
      [userId, SCRATCH_HANDS_PER_CARD, SCRATCH_CARDS_PER_DAY]
    );
    if (rows.length === 0) return false;
    return {
      awarded: Number(rows[0].hands_since_last_scratch) === 0,
      chips: Number(rows[0].chips) || 0,
      stars: Number(rows[0].stars) || 0,
      scratchCardsAvailable: Number(rows[0].scratch_cards_available) || 0,
      capped: rows[0].capped === true,
    };
  } catch (e: any) {
    // ECON-R2 / SCD-1 — a scratch_earned_* column is missing (its boot ALTER failed): the
    // pre-cap tick, so the hand still counts toward a card (the cap is off meanwhile).
    if (e?.code === '42703') return tickScratchProgressUncapped(userId, e);
    console.warn(`[tickScratchProgress ${userId}]`, e.message);
    return false;
  }
}

/** The 0dc1b96 tick (no daily cap): one atomic UPDATE, never `capped`. Only after a 42703 above. */
async function tickScratchProgressUncapped(userId: number, cause: any): Promise<ScratchTick | false> {
  scratchCapColumnState.uncappedTicks++;
  scratchCapColumnState.lastError = String(cause?.message || cause).slice(0, 200);
  const n = scratchCapColumnState.uncappedTicks;
  if (n === 1 || n % 1000 === 0) {
    console.error(`${SCRATCH_CAP_COLUMNS_TAG} ${JSON.stringify({ event: 'uncapped_tick', uncappedTicks: n, error: scratchCapColumnState.lastError })}`);
  }
  try {
    const { rows } = await pool.query(
      `UPDATE users SET
         hands_since_last_scratch = CASE WHEN hands_since_last_scratch + 1 >= $2 THEN 0 ELSE hands_since_last_scratch + 1 END,
         scratch_cards_available = scratch_cards_available + CASE WHEN hands_since_last_scratch + 1 >= $2 THEN 1 ELSE 0 END
       WHERE id = $1
       RETURNING hands_since_last_scratch, chips, stars, scratch_cards_available`,
      [userId, SCRATCH_HANDS_PER_CARD]
    );
    if (rows.length === 0) return false;
    return {
      awarded: Number(rows[0].hands_since_last_scratch) === 0,
      chips: Number(rows[0].chips) || 0,
      stars: Number(rows[0].stars) || 0,
      scratchCardsAvailable: Number(rows[0].scratch_cards_available) || 0,
      capped: false,
    };
  } catch (e: any) {
    console.warn(`[tickScratchProgress ${userId}] (uncapped)`, e.message);
    return false;
  }
}

/** Consume one scratch card. Returns true if consumed, false if none available. */
export async function consumeScratchCard(userId: number): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `UPDATE users SET scratch_cards_available = scratch_cards_available - 1
         WHERE id = $1 AND scratch_cards_available > 0`,
      [userId]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[consumeScratchCard ${userId}]`, e.message);
    return false;
  }
}

/** Try to claim a battle pass tier on a given track. Returns true if newly claimed.
 *  2026-07-07 gap-fill — now track-aware (free|premium), one claim per (tier,track). */
export async function claimBattlePassTier(userId: number, seasonId: string, tierId: number, track: 'free' | 'premium' = 'free', db?: ChipQueryable): Promise<boolean> {
  try {
    const { rowCount } = await (db || pool).query(
      `INSERT INTO user_battle_pass_claims (user_id, season_id, tier_id, track) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, season_id, tier_id, track) DO NOTHING`,
      [userId, seasonId, tierId, track]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[claimBattlePassTier ${userId} ${seasonId}/${tierId}/${track}]`, e.message);
    return false;
  }
}

/** List claimed battle pass tiers for a season as `${tier}:${track}` keys
 *  (2026-07-07 gap-fill — track-aware so the client can mark free vs premium
 *  cells independently). Legacy rows read back as `${tier}:free`. */
export async function loadBattlePassClaims(userId: number, seasonId: string): Promise<string[]> {
  try {
    const { rows } = await pool.query(
      `SELECT tier_id, track FROM user_battle_pass_claims WHERE user_id = $1 AND season_id = $2 ORDER BY tier_id`,
      [userId, seasonId]
    );
    return rows.map((r: any) => `${r.tier_id}:${r.track || 'free'}`);
  } catch (e: any) {
    console.warn(`[loadBattlePassClaims ${userId} ${seasonId}]`, e.message);
    return [];
  }
}

/** Merge customization fields. */
export async function persistCustomization(userId: number, patch: any): Promise<void> {
  try {
    await pool.query(
      `UPDATE users SET customization = customization || $1::jsonb WHERE id = $2`,
      [JSON.stringify(patch || {}), userId]
    );
  } catch (e: any) {
    console.warn(`[persistCustomization ${userId}]`, e.message);
  }
}

/** Merge preference fields. */
export async function persistPreferences(userId: number, patch: any): Promise<void> {
  try {
    await pool.query(
      `UPDATE users SET preferences = preferences || $1::jsonb WHERE id = $2`,
      [JSON.stringify(patch || {}), userId]
    );
  } catch (e: any) {
    console.warn(`[persistPreferences ${userId}]`, e.message);
  }
}

/** Record a hand into user_hand_history. Caps to latest 100 per user. */
export async function recordHand(userId: number, handId: string, data: any): Promise<void> {
  // 2026-05-11 stats audit:
  //   (1) ON CONFLICT (user_id, hand_id) DO NOTHING — retries are
  //       idempotent (network reconnect can't double-insert the same hand).
  //   (2) INSERT + DELETE wrapped in BEGIN/COMMIT so the 100-row cap is
  //       enforced atomically. Pre-fix, a DELETE failure silently left
  //       the table growing past 100 rows.
  // Platform sweep 2 (railway-live-errors-2) — a connection / acquire / timeout
  // failure is retried (handWriteRetry.delaysMs back-off): 38 copies were lost to
  // one-attempt "Query read timeout" bursts 12-15..12-18. Safe: the handId is fixed
  // before the call and the INSERT is ON CONFLICT DO NOTHING (an attempt that
  // committed on the server despite the client's timeout makes the retry a no-op).
  // The acquire is inside the try now: its timeout used to reach only the caller's
  // `.catch(() => {})` (never logged, never retried). Never throws.
  // Platform sweep 2 review — hand-complete fires one recordHand per viewer, in
  // parallel and unawaited, and retries made each one hold a connection longer while
  // the DB is slow. So: at most handWriteLimit.concurrency of them run at once,
  // process-wide (the pool has 10 connections; logins and chip credits need the rest),
  // and a query timeout (an attempt that sat on a connection 8-16 s) is retried at
  // most handWriteRetry.maxQueryTimeoutRetries times. Acquire / connect failures,
  // which hold no server connection, keep the full back-off ladder.
  if (!(await takeHandWriteSlot())) {
    noteHandWriteDropped();
    return;
  }
  try {
    await recordHandWithRetries(userId, handId, data);
  } finally {
    giveHandWriteSlot();
  }
}

async function recordHandWithRetries(userId: number, handId: string, data: any): Promise<void> {
  let queryTimeoutRetries = 0;
  for (let attempt = 0; ; attempt++) {
    let client: PoolClient | null = null;
    let failure: unknown = null;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO user_hand_history (user_id, hand_id, data) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, hand_id) DO NOTHING`,
        [userId, handId, JSON.stringify(data)]
      );
      await client.query(
        `DELETE FROM user_hand_history WHERE user_id = $1 AND id NOT IN (
          SELECT id FROM user_hand_history WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100
        )`,
        [userId]
      );
      await client.query('COMMIT');
    } catch (e: any) {
      failure = e ?? new Error('recordHand failed');
      let broken = false;
      if (client) {
        try { await client.query('ROLLBACK'); } catch (_) { broken = true; }
        // A connection whose ROLLBACK failed is destroyed, never handed back to the pool.
        client.release(broken ? true : undefined);
        client = null;
      }
    }
    if (client) client.release();
    if (!failure) return;
    const delay = handWriteRetry.delaysMs[attempt];
    const queryTimeout = isQueryTimeout(failure);
    if (delay === undefined || !isTransientPgError(failure)
        || (queryTimeout && queryTimeoutRetries >= handWriteRetry.maxQueryTimeoutRetries)) {
      console.warn(`[recordHand ${userId}] failed:`, pgErrorLogText(failure));
      return;
    }
    if (queryTimeout) queryTimeoutRetries++;
    console.warn(`[recordHand ${userId}] attempt ${attempt + 1} failed (retrying):`, pgErrorLogText(failure));
    await new Promise((r) => setTimeout(r, delay));
  }
}

/**
 * Platform sweep 2 (railway-live-errors-2) — the back-off (ms) before each retry of
 * a per-hand write (recordHand): 3 retries. Of those, at most maxQueryTimeoutRetries
 * may follow a query timeout ("Query read timeout" / statement timeout: that attempt
 * held a connection for the whole timeout); an acquire / connect failure may use all
 * three. Tests shorten the delays.
 */
export const handWriteRetry: { delaysMs: number[]; maxQueryTimeoutRetries: number } = {
  delaysMs: [500, 2000, 5000],
  maxQueryTimeoutRetries: 1,
};

/**
 * Platform sweep 2 review (railway-live-errors-2) — recordHand's process-wide gate: at
 * most `concurrency` hand-history writes hold (or wait for) a pool connection at once,
 * including their retries and back-off. The rest wait in FIFO order; past `queueMax`
 * waiting writes a new copy is dropped (counted, logged at most once a minute), so a
 * long DB outage cannot grow memory without bound. Tests change the numbers.
 */
export const handWriteLimit: { concurrency: number; queueMax: number } = { concurrency: 3, queueMax: 500 };
let handWritesActive = 0;
const handWriteWaiters: Array<() => void> = [];
let handWriteDrops = 0;
let handWriteDropLoggedAt = 0;
const HAND_WRITE_DROP_LOG_MS = 60_000;

/** Resolves true once the caller holds a write slot; false (at once) when the queue is full. */
function takeHandWriteSlot(): Promise<boolean> {
  if (handWritesActive < handWriteLimit.concurrency) {
    handWritesActive++;
    return Promise.resolve(true);
  }
  if (handWriteWaiters.length >= handWriteLimit.queueMax) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => { handWriteWaiters.push(() => resolve(true)); });
}

/** Hands the slot straight to the next waiter, or frees it. */
function giveHandWriteSlot(): void {
  const next = handWriteWaiters.shift();
  if (next) next();
  else handWritesActive = Math.max(0, handWritesActive - 1);
}

function noteHandWriteDropped(): void {
  handWriteDrops++;
  const now = Date.now();
  if (now - handWriteDropLoggedAt < HAND_WRITE_DROP_LOG_MS) return;
  console.warn(`[recordHand] write queue full (${handWriteLimit.queueMax} waiting): hand history copies dropped since the last report: ${handWriteDrops}`);
  handWriteDropLoggedAt = now;
  handWriteDrops = 0;
}

/**
 * R3 (H1 / TABLEUI-6) — a stored hand record as it may leave the server: every
 * player whose `holeCards` are absent (null / empty — not tabled) loses his
 * `handName`. Records stored before R1 named the strength of hidden hands (888
 * of 8,463 rows: "Two Pair" next to an uncontested winner's masked cards); the
 * rows stay in the DB, the hand name never leaves the server. Pure; a record
 * stored as JSON text is parsed; anything unreadable is returned unchanged.
 */
export function maskUnshownHandNames(rec: any): any {
  let r = rec;
  if (typeof r === 'string') {
    try { r = JSON.parse(r); } catch { return rec; }
  }
  if (!r || typeof r !== 'object' || !Array.isArray(r.players)) return r;
  return {
    ...r,
    players: r.players.map((p: any) => {
      if (!p || typeof p !== 'object') return p;
      const shown = Array.isArray(p.holeCards) && p.holeCards.length > 0;
      return shown || p.handName == null ? p : { ...p, handName: null };
    }),
  };
}

/** Load the most recent N hand history rows for a user. */
export async function loadHandHistory(userId: number, limit = 100): Promise<any[]> {
  try {
    const { rows } = await pool.query(
      `SELECT hand_id, data, created_at FROM user_hand_history WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit]
    );
    // R3 (H1) — no hidden hand's strength leaves the server (maskUnshownHandNames).
    return rows.map((r: any) => ({ ...maskUnshownHandNames(r.data), handId: r.hand_id, timestamp: r.created_at }));
  } catch (e: any) {
    console.warn(`[loadHandHistory ${userId}]`, e.message);
    return [];
  }
}

// ── Daily / Weekly achievement persistence ─────────────────────────────────
//
// Daily:  keyed by (user, ach_id, achievement day). PK is unique so a second
//         insert for the same day is a no-op via ON CONFLICT DO NOTHING.
//         Returns true if the row was actually inserted (first earn today).
// Weekly: same pattern but keyed by week_start_date (the achievement week's Sunday).
// 2026-11-26 (ON-6): both keys come from the ONE window-key function of
// progression/achievementWindow.ts - UTC before 2026-12-01 00:00 MT, the Denver
// calendar from it (equal across the cutover: nobody is paid twice).

/** Today's achievement-day key (YYYY-MM-DD). */
function utcDateStr(): string {
  return achievementDayKey(Date.now());
}
/** The Sunday (YYYY-MM-DD) that starts the current achievement week. */
function utcWeekStartStr(): string {
  return achievementWeekKey(Date.now());
}

export async function recordDailyAchievement(userId: number, achId: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO user_daily_achievements (user_id, ach_id, claim_date)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, achId, utcDateStr()]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[recordDailyAchievement ${userId} ${achId}]`, e.message);
    return false;
  }
}

export async function recordWeeklyAchievement(userId: number, achId: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO user_weekly_achievements (user_id, ach_id, week_start_date)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, achId, utcWeekStartStr()]
    );
    return (rowCount || 0) > 0;
  } catch (e: any) {
    console.warn(`[recordWeeklyAchievement ${userId} ${achId}]`, e.message);
    return false;
  }
}

/** Return the IDs of daily achievements this user already earned TODAY. */
export async function loadTodayDailyAchievements(userId: number): Promise<string[]> {
  try {
    const { rows } = await pool.query(
      `SELECT ach_id FROM user_daily_achievements WHERE user_id = $1 AND claim_date = $2`,
      [userId, utcDateStr()]
    );
    return rows.map((r: any) => r.ach_id);
  } catch (e: any) {
    console.warn(`[loadTodayDailyAchievements ${userId}]`, e.message);
    return [];
  }
}

/** Return the IDs of weekly achievements this user already earned THIS WEEK. */
export async function loadThisWeekWeeklyAchievements(userId: number): Promise<string[]> {
  try {
    const { rows } = await pool.query(
      `SELECT ach_id FROM user_weekly_achievements WHERE user_id = $1 AND week_start_date = $2`,
      [userId, utcWeekStartStr()]
    );
    return rows.map((r: any) => r.ach_id);
  } catch (e: any) {
    console.warn(`[loadThisWeekWeeklyAchievements ${userId}]`, e.message);
    return [];
  }
}
