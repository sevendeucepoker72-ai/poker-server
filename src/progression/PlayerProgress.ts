export interface PlayerProgress {
  playerId: string;
  /** Numeric users.id in Postgres — set by ProgressionManager.hydrateFromDB.
   *  Required for persistStars and other DB writes. May be 0 for AI / unauth. */
  userId?: number;
  playerName: string;
  level: number;
  xp: number;
  xpToNextLevel: number;
  totalHandsPlayed: number;
  handsWon: number;
  biggestPot: number;
  currentStreak: number;
  bestStreak: number;
  achievements: string[];
  dailyMissions: Mission[];
  dailyMissionsRefreshAt: number;
  chips: number;
  stars: number;
  dailyLoginStreak: number;
  lastLoginDate: string;
  lastDailyBonusClaimed: string;
  equippedCardBack: string;
  equippedTableTheme: string;
  ownedCardBacks: string[];
  ownedTableThemes: string[];
  // Detailed stats
  handsPerRank: Record<string, number>; // handRankName -> count
  actionCounts: Record<string, number>; // fold/check/call/raise/allin -> count
  chipHistory: number[]; // last 20 hand chip totals
  positionWins: Record<string, { wins: number; total: number }>; // early/middle/late/blind
  // Real HUD stats — hands in which the player voluntarily put money in preflop
  // (VPIP) and hands in which they raised preflop (PFR). Denominator is
  // totalHandsPlayed. Aggression factor (AF) is derived from actionCounts.
  vpipHands: number;
  pfrHands: number;
  // Showdown stats: hands where the player saw a flop, reached showdown, and won
  // at showdown. WTSD = showdownHands / flopsSeenHands; W$SD = showdownWins /
  // showdownHands.
  flopsSeenHands: number;
  showdownHands: number;
  showdownWins: number;
  // 3-bet stats: hands where the player faced a preflop open (3-bet opportunity)
  // and hands where they re-raised it. 3-Bet% = threeBets / threeBetOpps.
  threeBetOpps: number;
  threeBets: number;

  // Ranked system
  elo: number;          // ELO rating (starts at 500)
  rank: string;         // e.g. "Silver I"
  rankedWins: number;
  rankedLosses: number;
  peakElo: number;
  // 2026-07-07 gap-fill — bounded ELO samples {t,elo} for the rank sparkline
  // (real in-session trend; client shows an honest empty state until >=2 points).
  eloHistory?: Array<{ t: number; elo: number }>;

  // Cosmetics
  ownedThemes: string[]; // theme IDs owned

  // Internal tracking not sent to client
  bluffWins: number;
  allInWins: number;
  chatMessagesSent: number;

  // ── Daily / weekly rolling stat windows (for daily/weekly achievements) ──
  // Reset lazily on first stat-touch in a new window: the achievement day / week of
  // progression/achievementWindow.ts (UTC before 2026-12-01 00:00 MT, Denver from it; ON-6).
  dailyStats: DailyStats;
  dailyStatsDate: string;        // 'YYYY-MM-DD' achievement day
  weeklyStats: WeeklyStats;
  weeklyStatsWeekStart: string;  // 'YYYY-MM-DD' Sunday that starts the achievement week

  // Cached IDs of daily/weekly achievements already earned in the current
  // window — hydrated from DB on login, appended to on each new unlock.
  dailyAchievementsToday: string[];
  weeklyAchievementsThisWeek: string[];

  // Rare-hand counters (for lifetime achievements)
  straightFlushHits: number;
  fullHouseHits: number;
  quadsHits: number;
  royalFlushHits: number;
  // Tournament tracking
  tournamentsWon: number;
  tournamentsPlayed: number;
  // Variant breadth tracking for "variety" achievements
  variantsPlayed: string[];      // distinct variantIds

  /**
   * True once hydrateFromDB has completed for this progress entry.
   * The hand-complete save path MUST check this before writing xp/level
   * to Postgres — otherwise a hand that resolves before the async hydrate
   * finishes overwrites the user's real DB values with the fresh-init
   * defaults (level 1, xp 0). This was the root cause of "level resets
   * every login" reports: first hand after join kept bulldozing the
   * previous session's progress.
   * 2026-10-11 (R2, ECON-12): set ONLY after every DB read succeeded.
   */
  hydrated: boolean;

  // ── 2026-10-11 (.online R2) — the per-USER record (one per account, C5) ──
  /** True once ANY hydrate succeeded: later loads MERGE (never re-seed) — see ProgressionManager.applyBundle. */
  everHydrated?: boolean;
  /** Banked scratch cards (users.scratch_cards_available). */
  scratchCardsAvailable?: number;
  /** Denver YYYY-MM-DD of the last daily-login claim (users.last_login_claim_date). */
  lastLoginClaimDate?: string | null;
  /** VIP pass expiry (epoch ms; 0 = none) — users.stats.vipExpiresAt. */
  vipExpiresAt?: number;
  /** Live boosters by kind — users.stats.activeBoosters. */
  activeBoosters?: Record<string, { mult: number; expiresAt: number }>;
  /** Battle Pass premium owned for the current season. */
  battlePassPremium?: boolean;
  /** Owned cosmetics as "type:id" (user_inventory). */
  owned?: Set<string>;
  /** Equipped item per slot type (user_inventory.equipped). */
  equipped?: Record<string, string>;
  /** Today's (Denver) missions: progress per template + claimed templates. */
  missionDay?: { date: string; progress: Record<string, number>; claimed: string[] };
  /** Denver 'YYYY-MM' the VIP monthly bonus was claimed for. */
  vipMonthlyClaimedMonth?: string | null;
  /** Denver date of today's daily spin, if claimed. */
  spinClaimedDate?: string | null;
  lastHandAt?: number;
  /** Eviction clock (ms). */
  lastTouchedAt?: number;
  /** users.public_id — the opaque id other players may see (seats, leaderboards, profiles). */
  publicId?: string | null;
}

export interface Mission {
  id: string;
  type: MissionType;
  description: string;
  target: number;
  progress: number;
  completed: boolean;
  claimed: boolean;
  reward: { chips: number; xp: number; stars?: number };
}

export enum MissionType {
  PlayHands = 'PlayHands',
  WinHands = 'WinHands',
  WinPotOver = 'WinPotOver',
  GetHandRank = 'GetHandRank',
  PlayAllIn = 'PlayAllIn',
  WinStreak = 'WinStreak',
  FoldPreFlop = 'FoldPreFlop',
  WinWithBluff = 'WinWithBluff',
}

/** Per-day counters used by daily-achievement check functions. */
export interface DailyStats {
  handsPlayed: number;
  handsWon: number;
  chipsWon: number;            // total chips won today (sum of pot wins)
  bestPotToday: number;
  currentWinStreakToday: number;
  bluffWinsToday: number;
  allInWinsToday: number;
  variantsPlayedToday: string[];
  flushesHit: number;          // flush or better
  straightsHit: number;        // straight or better (excluding flushes)
  fullHousesHit: number;
  foldsToday: number;
  preflopRaisesToday: number;
}

/** Per-week counters — reset every Sunday 00:00 UTC. */
export interface WeeklyStats {
  handsPlayed: number;
  handsWon: number;
  chipsWonThisWeek: number;
  tournamentsWonThisWeek: number;
  daysActive: number;          // incremented once per distinct day
  lastActiveDate: string;      // 'YYYY-MM-DD' for daysActive accounting
  variantsPlayedThisWeek: string[];
  bestPotThisWeek: number;
  winStreakThisWeek: number;
}

export const emptyDailyStats = (): DailyStats => ({
  handsPlayed: 0,
  handsWon: 0,
  chipsWon: 0,
  bestPotToday: 0,
  currentWinStreakToday: 0,
  bluffWinsToday: 0,
  allInWinsToday: 0,
  variantsPlayedToday: [],
  flushesHit: 0,
  straightsHit: 0,
  fullHousesHit: 0,
  foldsToday: 0,
  preflopRaisesToday: 0,
});

export const emptyWeeklyStats = (): WeeklyStats => ({
  handsPlayed: 0,
  handsWon: 0,
  chipsWonThisWeek: 0,
  tournamentsWonThisWeek: 0,
  daysActive: 0,
  lastActiveDate: '',
  variantsPlayedThisWeek: [],
  bestPotThisWeek: 0,
  winStreakThisWeek: 0,
});
