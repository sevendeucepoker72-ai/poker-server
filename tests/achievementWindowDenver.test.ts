/**
 * 2026-11-26 (players/profiles build, ON-6; contract online C6): the daily / weekly
 * achievement windows (and the daily hand-XP limit, which shares dailyStats) move from
 * UTC days / weeks to the Denver calendar at a FIXED cutover, 2026-12-01 00:00 MT
 * (07:00 UTC) - and nobody is paid twice:
 *   - the pure keys: UTC before the cutover, Denver from it, EQUAL across the cutover
 *     (the ledger keys user_daily_achievements.claim_date / week_start_date);
 *   - windowEndsAt (achievementsList): UTC ends before, Denver midnight / Sunday after,
 *     and the window that straddles the cutover ends at the Denver end;
 *   - the REAL ProgressionManager (the progressionPerUser fake-DB pattern): a daily
 *     achievement paid in the last UTC window is NOT paid again after the cutover, the
 *     next one opens at Denver midnight (not UTC midnight), the weekly key holds over the
 *     cutover week, and handXpFor rolls at Denver midnight after the cutover.
 *
 * Fails on 9b06e47: the windows were UTC-only (utcDateKey / utcWeekStartKey) and
 * achievementWindow.ts did not exist; after Dec 1 a daily achievement paid at 6 PM MT was
 * paid again at midnight UTC, and windowEndsAt counted down to 5 PM MT.
 */

interface FakeUser { chips: number; stars: number; level: number; xp: number; achievements: string[]; stats: Record<string, any> }
const db = {
  users: new Map<number, FakeUser>(),
  lifetime: new Set<string>(),
  windows: new Set<string>(),
  settleCalls: [] as string[],
  bundleCtx: [] as any[],
};
const user = (id: number, over: Partial<FakeUser> = {}): FakeUser => {
  const u: FakeUser = { chips: 50000, stars: 100, level: 10, xp: 50, achievements: [], stats: {}, ...over };
  db.users.set(id, u);
  return u;
};

jest.mock('../src/economy/economyDb', () => ({
  loadProgressBundle: jest.fn(async (userId: number, ctx: any) => {
    db.bundleCtx.push(ctx);
    const u = db.users.get(userId);
    if (!u) return null;
    const dailyIds = [...db.windows].filter((k) => k.startsWith(`${userId}|daily|`) && k.endsWith(`|${ctx.achievementDay}`)).map((k) => k.split('|')[2]);
    const weeklyIds = [...db.windows].filter((k) => k.startsWith(`${userId}|weekly|`) && k.endsWith(`|${ctx.achievementWeekStart}`)).map((k) => k.split('|')[2]);
    return {
      userId, displayName: `Player ${userId}`, publicId: `p${String(userId).padStart(15, '0')}`, chips: u.chips, level: u.level, xp: u.xp,
      stars: u.stars, stats: JSON.parse(JSON.stringify(u.stats)), achievements: [...u.achievements],
      lifetimeLedger: [], loginStreak: 0, lastLoginClaimDate: null, scratchCardsAvailable: 0, inventory: [],
      dailyAchievementIds: dailyIds, weeklyAchievementIds: weeklyIds,
      missionClaims: [], spinClaimedToday: false, vipMonthlyClaimed: false, battlePassPremium: false,
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      denverToday: require('../src/economy/denverTime').denverDateKey(), denverMonth: require('../src/economy/denverTime').denverMonthKey(),
    };
  }),
  settleAchievementReward: jest.fn(async (userId: number, category: string, achId: string, windowKey: string, reward: { chips: number; stars: number }) => {
    const key = category === 'lifetime' ? `${userId}|${achId}` : `${userId}|${category}|${achId}|${windowKey}`;
    db.settleCalls.push(key);
    const u = db.users.get(userId)!;
    const ledger = category === 'lifetime' ? db.lifetime : db.windows;
    if (ledger.has(key)) return { status: 'already', chips: 0, stars: 0, balances: null };
    ledger.add(key);
    u.chips += reward.chips;
    u.stars += reward.stars;
    return { status: 'paid', chips: reward.chips, stars: reward.stars, balances: { chips: u.chips, stars: u.stars, scratchCardsAvailable: 0 } };
  }),
  settleLevelUps: jest.fn(async (userId: number, levels: Array<{ level: number; chips: number; stars: number }>) => {
    const u = db.users.get(userId)!;
    return { paidLevels: levels.map((l) => l.level), chips: 0, stars: 0, balances: { chips: u.chips, stars: u.stars, scratchCardsAvailable: 0 } };
  }),
}));
jest.mock('../src/auth/authManager', () => ({
  addChipsToUser: jest.fn(async () => true),
  addStarsToUser: jest.fn(async () => true),
  mergeUserStats: jest.fn(async () => {}),
}));

import fs from 'fs';
import path from 'path';
import {
  ACHIEVEMENT_WINDOWS_DENVER_FROM_ISO, ACHIEVEMENT_WINDOWS_DENVER_FROM_MS, achievementDayKey, achievementWeekKey,
  achievementWindowEnds, achievementWindowsAreDenver,
} from '../src/progression/achievementWindow';
import { ProgressionManager, HAND_XP, HAND_XP_AFTER_CAP } from '../src/progression/ProgressionManager';

const CUT = ACHIEVEMENT_WINDOWS_DENVER_FROM_MS;
const H = 60 * 60_000;
const at = (iso: string) => Date.parse(iso);
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

describe('the window keys (pure)', () => {
  it('the cutover is Denver midnight starting 2026-12-01 (07:00 UTC, MST), a code constant', () => {
    expect(ACHIEVEMENT_WINDOWS_DENVER_FROM_ISO).toBe('2026-12-01T07:00:00.000Z');
    expect(CUT).toBe(Date.UTC(2026, 11, 1, 7, 0, 0));
    expect(achievementWindowsAreDenver(CUT - 1)).toBe(false);
    expect(achievementWindowsAreDenver(CUT)).toBe(true);
  });

  it('before the cutover: UTC days and UTC Sunday weeks (unchanged)', () => {
    // Nov 25 2026, 6 PM MST = Nov 26 01:00 UTC: the UTC day already rolled (the old 5 PM reset).
    expect(achievementDayKey(at('2026-11-26T01:00:00Z'))).toBe('2026-11-26');
    expect(achievementDayKey(at('2026-11-25T23:59:59Z'))).toBe('2026-11-25');
    // Sat Nov 28 2026 6 PM MST = Sun Nov 29 01:00 UTC: the UTC week (Sunday Nov 29) already started.
    expect(achievementWeekKey(at('2026-11-29T01:00:00Z'))).toBe('2026-11-29');
    expect(achievementWeekKey(at('2026-11-28T23:00:00Z'))).toBe('2026-11-22');
  });

  it('across the cutover the keys are the SAME strings (the ledger never sees a new window there)', () => {
    expect(achievementDayKey(CUT - 1)).toBe('2026-12-01');      // UTC date at 11:59 PM MT Nov 30
    expect(achievementDayKey(CUT)).toBe('2026-12-01');          // Denver date at 00:00 MT Dec 1
    expect(achievementWeekKey(CUT - 1)).toBe('2026-11-29');
    expect(achievementWeekKey(CUT)).toBe('2026-11-29');
    // The first UTC instant of Dec 1 (5 PM MT Nov 30) already holds the key the Denver window keeps.
    expect(achievementDayKey(at('2026-12-01T00:00:00Z'))).toBe('2026-12-01');
  });

  it('after the cutover: Denver days (roll at 00:00 MT, not 5 PM) and Denver Sunday weeks', () => {
    expect(achievementDayKey(at('2026-12-02T06:59:59Z'))).toBe('2026-12-01');   // 11:59 PM MT Dec 1
    expect(achievementDayKey(at('2026-12-02T07:00:00Z'))).toBe('2026-12-02');   // 00:00 MT Dec 2
    expect(achievementDayKey(at('2026-12-03T01:00:00Z'))).toBe('2026-12-02');   // 6 PM MT Dec 2 (league time): same day
    expect(achievementWeekKey(at('2026-12-06T01:00:00Z'))).toBe('2026-11-29');  // Sat Dec 5 6 PM MT: still the Nov 29 week
    expect(achievementWeekKey(at('2026-12-06T07:00:00Z'))).toBe('2026-12-06');  // Sun Dec 6 00:00 MT
    // DST: summer days roll at 06:00 UTC (MDT).
    expect(achievementDayKey(at('2027-07-04T05:59:59Z'))).toBe('2027-07-03');
    expect(achievementDayKey(at('2027-07-04T06:00:00Z'))).toBe('2027-07-04');
  });

  it('windowEndsAt: UTC ends before; the straddling window ends at the Denver end; Denver ends after', () => {
    expect(achievementWindowEnds(at('2026-11-25T12:00:00Z'))).toEqual({
      daily: at('2026-11-26T00:00:00Z'), weekly: at('2026-11-29T00:00:00Z'),
    });
    // 6 PM MT Nov 30 (Dec 1 01:00 UTC): the UTC day "2026-12-01" continues as Denver Dec 1.
    expect(achievementWindowEnds(at('2026-12-01T01:00:00Z'))).toEqual({
      daily: at('2026-12-02T07:00:00Z'), weekly: at('2026-12-06T07:00:00Z'),
    });
    // Nov 29 12:00 UTC: the UTC day ends before the cutover; the UTC week straddles it.
    expect(achievementWindowEnds(at('2026-11-29T12:00:00Z'))).toEqual({
      daily: at('2026-11-30T00:00:00Z'), weekly: at('2026-12-06T07:00:00Z'),
    });
    expect(achievementWindowEnds(at('2026-12-02T20:00:00Z'))).toEqual({
      daily: at('2026-12-03T07:00:00Z'), weekly: at('2026-12-06T07:00:00Z'),
    });
    expect(achievementWindowEnds(at('2027-07-04T12:00:00Z'))).toEqual({
      daily: at('2027-07-05T06:00:00Z'), weekly: at('2027-07-11T06:00:00Z'),
    });
  });

  it('every key change happens exactly at its windowEnds instant (a 30-minute walk over the cutover)', () => {
    for (let t = at('2026-11-28T00:00:00Z'); t < at('2026-12-08T00:00:00Z'); t += 30 * 60_000) {
      const ends = achievementWindowEnds(t);
      expect(ends.daily).toBeGreaterThan(t);
      expect(achievementDayKey(ends.daily - 1)).toBe(achievementDayKey(t));
      expect(achievementDayKey(ends.daily)).not.toBe(achievementDayKey(t));
      expect(achievementWeekKey(ends.weekly - 1)).toBe(achievementWeekKey(t));
      expect(achievementWeekKey(ends.weekly)).not.toBe(achievementWeekKey(t));
    }
  });
});

function freshPm(clock: { t: number }): ProgressionManager {
  const pm = new ProgressionManager();
  pm.hydrateBackoffMs = [0, 0, 0];
  pm.hydrateRetryDelaysMs = [5, 5, 5];
  pm.now = () => clock.t;
  return pm;
}
let hn = 0;
const hand = (pm: ProgressionManager, id: string): boolean =>
  pm.recordHandPlayed(id, 'texas-holdem', { tableId: 'T1', handNumber: ++hn }, true, true);

let warn: jest.SpyInstance;
beforeEach(() => {
  db.users.clear(); db.lifetime.clear(); db.windows.clear(); db.settleCalls = []; db.bundleCtx = [];
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { warn.mockRestore(); });

describe('ProgressionManager across the cutover (REAL module, fake DB)', () => {
  it('a daily achievement paid at 6 PM MT on Nov 30 (UTC window) is NOT paid again on Dec 1; the next one opens at Denver midnight', async () => {
    user(201);
    const clock = { t: at('2026-12-01T01:00:00Z') };   // 6 PM MT Nov 30 - the league hour
    const pm = freshPm(clock);
    const rec = pm.getOrCreateProgress('seat-201', 'P', 201);
    await flush();
    expect(db.bundleCtx[0]).toEqual(expect.objectContaining({ achievementDay: '2026-12-01', achievementWeekStart: '2026-11-29' }));
    for (let i = 0; i < 5; i++) hand(pm, 'seat-201');
    await pm.flushPending();
    expect(db.settleCalls.filter((k) => k === '201|daily|d_play_5|2026-12-01')).toHaveLength(1);

    clock.t = at('2026-12-01T16:00:00Z');                // 9 AM MT Dec 1 - after the cutover
    for (let i = 0; i < 5; i++) hand(pm, 'seat-201');
    await pm.flushPending();
    expect(rec.dailyStatsDate).toBe('2026-12-01');
    expect(rec.dailyStats.handsPlayed).toBe(10);          // the window did NOT reset at the cutover
    expect(db.settleCalls.filter((k) => k.includes('|daily|d_play_5|'))).toEqual(['201|daily|d_play_5|2026-12-01']);

    clock.t = at('2026-12-02T01:00:00Z');                // 6 PM MT Dec 1 = UTC midnight passed: same Denver day
    hand(pm, 'seat-201');
    expect(rec.dailyStatsDate).toBe('2026-12-01');
    expect(rec.dailyStats.handsPlayed).toBe(11);

    clock.t = at('2026-12-02T07:00:00Z');                // 00:00 MT Dec 2: a new day
    for (let i = 0; i < 5; i++) hand(pm, 'seat-201');
    await pm.flushPending();
    expect(rec.dailyStatsDate).toBe('2026-12-02');
    expect(db.settleCalls.filter((k) => k.includes('|daily|d_play_5|'))).toEqual(['201|daily|d_play_5|2026-12-01', '201|daily|d_play_5|2026-12-02']);
  });

  it('a fresh boot after the cutover reads the SAME ledger window (no re-pay), and the summary counts down to Denver midnight / Sunday', async () => {
    user(202);
    db.windows.add('202|daily|d_play_5|2026-12-01');      // paid before the deploy, in the UTC window "2026-12-01"
    db.windows.add('202|weekly|w_play_100|2026-11-29');
    const clock = { t: at('2026-12-01T18:00:00Z') };      // 11 AM MT Dec 1, after a restart
    const pm = freshPm(clock);
    const rec = pm.getOrCreateProgress('seat-202', 'P', 202);
    await flush();
    expect(rec.dailyAchievementsToday).toContain('d_play_5');
    expect(rec.weeklyAchievementsThisWeek).toContain('w_play_100');
    for (let i = 0; i < 5; i++) hand(pm, 'seat-202');
    await pm.flushPending();
    expect(db.settleCalls.filter((k) => k.includes('d_play_5'))).toEqual([]);
    const s = pm.getAchievementsSummary('seat-202')!;
    expect(s.windowEndsAt).toEqual({ daily: at('2026-12-02T07:00:00Z'), weekly: at('2026-12-06T07:00:00Z') });
  });

  it('handXpFor after the cutover: the full-XP day rolls at Denver midnight, not at 5 PM MT', async () => {
    user(203);
    const clock = { t: at('2026-12-02T20:00:00Z') };      // 1 PM MT Dec 2
    const pm = freshPm(clock);
    pm.getOrCreateProgress('seat-203', 'P', 203);
    await flush();
    for (let i = 0; i < 12; i++) hand(pm, 'seat-203');
    expect(pm.handXpFor('seat-203', 10)).toBe(HAND_XP_AFTER_CAP);
    clock.t = at('2026-12-03T00:30:00Z');                // 5:30 PM MT: the old UTC reset - still capped now
    expect(pm.handXpFor('seat-203', 10)).toBe(HAND_XP_AFTER_CAP);
    clock.t = at('2026-12-03T07:00:00Z');                // 00:00 MT Dec 3
    expect(pm.handXpFor('seat-203', 10)).toBe(HAND_XP);
  });
});

describe('one window-key function (source)', () => {
  const root = path.join(__dirname, '..', 'src');
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
  it('ProgressionManager and authManager use achievementWindow.ts; no private UTC key helper is left', () => {
    const pmSrc = read('progression/ProgressionManager.ts');
    expect(pmSrc).not.toMatch(/function utcDateKey|function utcWeekStartKey/);
    expect(pmSrc).toContain("from './achievementWindow'");
    expect(pmSrc).toContain('achievementWindowEnds(this.now())');
    const amSrc = read('auth/authManager.ts');
    expect(amSrc).toContain("from '../progression/achievementWindow'");
    expect(amSrc).toContain('return achievementDayKey(Date.now());');
    expect(amSrc).toContain('return achievementWeekKey(Date.now());');
    expect(amSrc).not.toContain('d.getUTCDay()');
  });
});
