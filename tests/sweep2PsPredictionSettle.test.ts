/**
 * Platform sweep 2 (2026-12-22, group ps) — railway-live-errors-3.
 *
 * Prediction-bet settlement ran a status UPDATE and a separate wallet credit as two
 * autocommit statements, once per hand (32 'settle failed' lines 12-16..12-21). A
 * timeout left the hand's bets 'open' for good with the stake taken, or 'won' with the
 * payout never paid. Now:
 *   - each bet's status change and payout are ONE transaction, the status change
 *     guarded on status='open' (a retry, a stale read, a second process: one payout);
 *   - each pick's resolve and its streak update likewise;
 *   - a connection / timeout failure is retried with the same facts;
 *   - a bet still 'open' 30 minutes after it was placed gets its stake back;
 *   - placing a bet: the bet row and the stake deduct are one transaction (a bet row
 *     exists only with its stake taken — what the refund sweep relies on).
 *
 * The REAL predictionManager runs on an in-memory Postgres stand-in with BEGIN /
 * COMMIT / ROLLBACK. Ids are invented.
 */
interface Bet {
  id: number; user_id: number; table_id: string; hand_number: number; market_id: string; outcome: string;
  stake: number; odds: number; potential_win: number; status: string; created_at: number;
}
interface Pick { id: number; user_id: number; table_id: string; hand_number: number; predicted_seat: number; status: string; correct: boolean | null }
interface State { bets: Bet[]; wallets: Map<number, number>; picks: Pick[]; stats: Map<number, { correct: number; total: number; streak: number; best_streak: number }> }

const mockDb = {
  state: { bets: [], wallets: new Map(), picks: [], stats: new Map() } as State,
  failures: [] as Array<{ match: RegExp; err: Error }>,
  /** A stale read: the open-bet SELECT returns the hand's bets whatever their status (another process settled them after it read). */
  staleBetRead: false,
  log: [] as string[],
  releases: [] as unknown[],
  now: () => Date.now(),
  /** Runs once at the next BEGIN (before its snapshot): a change made by someone else between two statements. */
  onBegin: null as null | (() => void),
};
const clone = (s: State): State => ({
  bets: s.bets.map((b) => ({ ...b })), wallets: new Map(s.wallets), picks: s.picks.map((p) => ({ ...p })),
  stats: new Map([...s.stats].map(([k, v]) => [k, { ...v }])),
});
const res = (rows: any[], rowCount = rows.length) => ({ rows, rowCount });

function runSql(sql: string, p: any[]): { rows: any[]; rowCount: number } {
  const q = sql.replace(/\s+/g, ' ').trim();
  mockDb.log.push(q);
  const at = mockDb.failures.findIndex((f) => f.match.test(q));
  if (at >= 0) { const [f] = mockDb.failures.splice(at, 1); throw f.err; }
  const s = mockDb.state;
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(q)) return res([]);
  if (/^INSERT INTO prediction_wallets \(user_id, balance\) VALUES \(\$1,\$2\) ON CONFLICT \(user_id\) DO NOTHING$/.test(q)) {
    if (!s.wallets.has(p[0])) s.wallets.set(p[0], p[1]);
    return res([]);
  }
  if (q === 'SELECT balance FROM prediction_wallets WHERE user_id=$1') return res(s.wallets.has(p[0]) ? [{ balance: s.wallets.get(p[0]) }] : []);
  if (q === 'UPDATE prediction_wallets SET balance=$2, updated_at=now() WHERE user_id=$1') { s.wallets.set(p[0], p[1]); return res([], 1); }
  if (q === 'UPDATE prediction_wallets SET balance = balance - $2, updated_at=now() WHERE user_id=$1 AND balance >= $2 RETURNING balance') {
    const b = s.wallets.get(p[0]);
    if (b === undefined || b < p[1]) return res([], 0);
    s.wallets.set(p[0], b - p[1]);
    return res([{ balance: b - p[1] }]);
  }
  if (q === 'UPDATE prediction_wallets SET balance = balance + $2, updated_at=now() WHERE user_id=$1') {
    if (!s.wallets.has(p[0])) return res([], 0);
    s.wallets.set(p[0], s.wallets.get(p[0])! + p[1]);
    return res([], 1);
  }
  if (/^INSERT INTO prediction_bets \(user_id, table_id, hand_number, market_id, outcome, stake, odds, potential_win\) VALUES/.test(q)) {
    if (s.bets.some((b) => b.user_id === p[0] && b.table_id === p[1] && b.hand_number === p[2] && b.market_id === p[3])) {
      throw Object.assign(new Error('duplicate key value violates unique constraint "prediction_bets_uniq"'), { code: '23505' });
    }
    s.bets.push({ id: s.bets.length + 1, user_id: p[0], table_id: p[1], hand_number: p[2], market_id: p[3], outcome: p[4], stake: p[5], odds: p[6], potential_win: p[7], status: 'open', created_at: mockDb.now() });
    return res([], 1);
  }
  if (q === "SELECT id, user_id, market_id, outcome, potential_win FROM prediction_bets WHERE table_id=$1 AND hand_number=$2 AND status='open'") {
    return res(s.bets.filter((b) => b.table_id === p[0] && b.hand_number === p[1] && (mockDb.staleBetRead || b.status === 'open')).map((b) => ({ ...b })));
  }
  if (q === "UPDATE prediction_bets SET status=$2, resolved_at=now() WHERE id=$1 AND status='open'") {
    const b = s.bets.find((x) => x.id === p[0] && x.status === 'open');
    if (!b) return res([], 0);
    b.status = p[1];
    return res([], 1);
  }
  if (/^SELECT id, user_id, stake FROM prediction_bets WHERE status='open' AND created_at < now\(\) - \(\$1::int \* interval '1 minute'\) ORDER BY id LIMIT \$2$/.test(q)) {
    const cutoff = mockDb.now() - p[0] * 60_000;
    return res(s.bets.filter((b) => b.status === 'open' && b.created_at < cutoff).slice(0, p[1]).map((b) => ({ id: b.id, user_id: b.user_id, stake: b.stake })));
  }
  if (q === "UPDATE prediction_bets SET status='refunded', resolved_at=now() WHERE id=$1 AND status='open'") {
    const b = s.bets.find((x) => x.id === p[0] && x.status === 'open');
    if (!b) return res([], 0);
    b.status = 'refunded';
    return res([], 1);
  }
  if (/^INSERT INTO prediction_picks/.test(q)) {
    const ex = s.picks.find((x) => x.user_id === p[0] && x.table_id === p[1] && x.hand_number === p[2]);
    if (ex) { if (ex.status === 'open') ex.predicted_seat = p[3]; } else s.picks.push({ id: s.picks.length + 1, user_id: p[0], table_id: p[1], hand_number: p[2], predicted_seat: p[3], status: 'open', correct: null });
    return res([], 1);
  }
  if (q === "SELECT id, user_id, predicted_seat FROM prediction_picks WHERE table_id=$1 AND hand_number=$2 AND status='open'") {
    return res(s.picks.filter((x) => x.table_id === p[0] && x.hand_number === p[1] && x.status === 'open').map((x) => ({ ...x })));
  }
  if (q === "UPDATE prediction_picks SET status='resolved', correct=$2, resolved_at=now() WHERE id=$1 AND status='open'") {
    const x = s.picks.find((y) => y.id === p[0] && y.status === 'open');
    if (!x) return res([], 0);
    x.status = 'resolved'; x.correct = p[1];
    return res([], 1);
  }
  if (/^INSERT INTO prediction_spectator_stats/.test(q)) {
    const cur = s.stats.get(p[0]);
    if (!cur) s.stats.set(p[0], { correct: p[1], total: 1, streak: p[2], best_streak: p[2] });
    else {
      const streak = p[3] ? cur.streak + 1 : 0;
      s.stats.set(p[0], { correct: cur.correct + p[1], total: cur.total + 1, streak, best_streak: Math.max(cur.best_streak, p[3] ? cur.streak + 1 : cur.best_streak) });
    }
    return res([], 1);
  }
  if (q === 'SELECT correct, total, streak, best_streak FROM prediction_spectator_stats WHERE user_id=$1') {
    const st = s.stats.get(p[0]);
    return res(st ? [{ ...st }] : []);
  }
  throw new Error(`unexpected SQL in the fake: ${q}`);
}

jest.mock('../src/auth/authManager', () => ({
  getPool: () => ({
    query: async (sql: string, p: any[] = []) => runSql(sql, p),
    connect: async () => {
      let snapshot: State | null = null;
      return {
        query: async (sql: string, p: any[] = []) => {
          const q = sql.trim();
          if (q === 'BEGIN') {
            const hook = mockDb.onBegin; mockDb.onBegin = null; hook?.();
            snapshot = clone(mockDb.state);
          }
          if (q === 'ROLLBACK' && snapshot) { mockDb.state = snapshot; snapshot = null; }
          if (q === 'COMMIT') snapshot = null;
          return runSql(sql, p);
        },
        release: (err?: unknown) => { mockDb.releases.push(err); },
      };
    },
  }),
}));

import {
  placeMarketBet, placePick, settleHand, refundStaleOpenBets, predictionSettleRetry, STALE_OPEN_BET_MINUTES,
  type PredictionFacts,
} from '../src/social/predictionManager';

const FACTS: PredictionFacts = { showdown: true, flopPaired: false, allIn: false, bigPot: false, riverSeen: true, foldPreflop: false };
const timeout = () => new Error('Query read timeout');
const U = 41;

let warn: jest.SpyInstance;
beforeEach(() => {
  mockDb.state = { bets: [], wallets: new Map(), picks: [], stats: new Map() };
  mockDb.failures = []; mockDb.staleBetRead = false; mockDb.log = []; mockDb.releases = []; mockDb.now = () => Date.now(); mockDb.onBegin = null;
  predictionSettleRetry.delaysMs = [0, 0, 0];
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { warn.mockRestore(); });

/** Jamie bets 100 on "showdown: yes" (55%: potential 182) at T1 hand 7. */
async function betShowdownYes() {
  const r = await placeMarketBet(U, 'T1', 7, 'showdown', 'yes', 100);
  expect(r).toMatchObject({ ok: true, balance: 900, bet: { stake: 100, potentialWin: 182 } });
}
const wallet = () => mockDb.state.wallets.get(U);
const bet = () => mockDb.state.bets[0];

describe('railway-live-errors-3 — a prediction bet is paid exactly once, or refunded', () => {
  it('the wallet credit times out: the whole bet rolls back (still open, nothing paid); the retry pays it ONCE', async () => {
    await betShowdownYes();
    mockDb.failures.push({ match: /^UPDATE prediction_wallets SET balance = balance \+ \$2/, err: timeout() });
    predictionSettleRetry.delaysMs = [];   // first: no retry — what one failed attempt leaves
    await expect(settleHand('T1', 7, FACTS, [3])).rejects.toThrow('Query read timeout');
    expect(bet().status).toBe('open');   // it used to say 'won' here, with the payout lost
    expect(wallet()).toBe(900);
    predictionSettleRetry.delaysMs = [0, 0, 0];
    mockDb.failures.push({ match: /^UPDATE prediction_wallets SET balance = balance \+ \$2/, err: timeout() });
    const out = await settleHand('T1', 7, FACTS, [3]);
    expect(bet().status).toBe('won');
    expect(wallet()).toBe(900 + 182);
    expect(out.bets.get(U)).toEqual([{ marketId: 'showdown', result: 'yes', won: true, payout: 182 }]);
    expect(out.wallets.get(U)).toBe(1082);
  });

  it('the open-bet SELECT times out: retried with the same facts; settled once', async () => {
    await betShowdownYes();
    mockDb.failures.push({ match: /^SELECT id, user_id, market_id/, err: new Error('timeout exceeded when trying to connect') });
    await settleHand('T1', 7, FACTS, [3]);
    expect(bet().status).toBe('won');
    expect(wallet()).toBe(1082);
  });

  it('settling the same hand twice, or from a STALE read (another process settled it first), pays once', async () => {
    await betShowdownYes();
    await settleHand('T1', 7, FACTS, [3]);
    const again = await settleHand('T1', 7, FACTS, [3]);
    mockDb.staleBetRead = true;
    const stale = await settleHand('T1', 7, FACTS, [3]);
    expect(wallet()).toBe(1082);
    expect(again.bets.size).toBe(0);
    expect(stale.bets.size).toBe(0);
  });

  it('a non-transient error is not retried (it reaches the caller\'s warning)', async () => {
    await betShowdownYes();
    mockDb.failures.push({ match: /^SELECT id, user_id, market_id/, err: Object.assign(new Error('relation does not exist'), { code: '42P01' }) });
    await expect(settleHand('T1', 7, FACTS, [3])).rejects.toThrow('relation does not exist');
    expect(mockDb.log.filter((q) => q.startsWith('SELECT id, user_id, market_id'))).toHaveLength(1);
  });

  it('a pick: its streak update times out once — retried, counted ONCE', async () => {
    await placePick(U, 'T1', 7, 3);
    mockDb.failures.push({ match: /^INSERT INTO prediction_spectator_stats/, err: timeout() });
    const out = await settleHand('T1', 7, FACTS, [3]);
    expect(mockDb.state.stats.get(U)).toEqual({ correct: 1, total: 1, streak: 1, best_streak: 1 });
    expect(mockDb.state.picks[0]).toMatchObject({ status: 'resolved', correct: true });
    expect(out.picks.get(U)).toEqual({ winnerSeat: 3, correct: true, stats: { correct: 1, total: 1, streak: 1, bestStreak: 1 } });
  });
});

describe('railway-live-errors-3 — a bet left open is refunded by the sweep', () => {
  it(`a bet still open ${STALE_OPEN_BET_MINUTES} minutes after it was placed gets its stake back once; a newer or settled bet is left alone`, async () => {
    const t0 = Date.now();
    mockDb.now = () => t0;
    await betShowdownYes();                                                         // will go stale
    expect(await placeMarketBet(U, 'T2', 3, 'allIn', 'no', 50)).toMatchObject({ ok: true });   // settled below
    mockDb.now = () => t0 + 20 * 60_000;
    expect(await placeMarketBet(U, 'T3', 1, 'bigPot', 'yes', 20)).toMatchObject({ ok: true });  // only 25 min old at the sweep
    await settleHand('T2', 3, FACTS, [1]);                                          // allIn=false → 'no' wins 50*100/88 = 57
    expect(wallet()).toBe(1000 - 100 - 50 - 20 + 57);
    mockDb.now = () => t0 + 45 * 60_000;
    expect(await refundStaleOpenBets()).toBe(1);
    expect(mockDb.state.bets.map((b) => b.status)).toEqual(['refunded', 'won', 'open']);
    expect(wallet()).toBe(887 + 100);
    expect(await refundStaleOpenBets()).toBe(0);                                    // a second pass (or process): nothing
    // A late settlement of the refunded bet's hand pays nothing.
    const late = await settleHand('T1', 7, FACTS, [3]);
    expect(late.bets.size).toBe(0);
    expect(wallet()).toBe(987);
  });

  it('a refund whose wallet credit fails rolls back: the bet stays open for the next pass', async () => {
    const t0 = Date.now();
    mockDb.now = () => t0;
    await betShowdownYes();
    mockDb.now = () => t0 + 45 * 60_000;
    mockDb.failures.push({ match: /^UPDATE prediction_wallets SET balance = balance \+ \$2/, err: timeout() });
    await expect(refundStaleOpenBets()).rejects.toThrow('Query read timeout');
    expect(bet().status).toBe('open');
    expect(wallet()).toBe(900);
    expect(await refundStaleOpenBets()).toBe(1);
    expect(wallet()).toBe(1000);
  });
});

describe('railway-live-errors-3 — placing a bet: the row exists only with its stake taken', () => {
  it('the stake deduct fails: no bet row is left behind (it used to stay open with no stake taken)', async () => {
    await placeMarketBet(U, 'T0', 1, 'riverSeen', 'yes', 10);   // makes the wallet (900+...)
    mockDb.failures.push({ match: /^UPDATE prediction_wallets SET balance = balance - \$2/, err: timeout() });
    await expect(placeMarketBet(U, 'T1', 7, 'showdown', 'yes', 100)).rejects.toThrow('Query read timeout');
    expect(mockDb.state.bets.filter((b) => b.table_id === 'T1')).toEqual([]);
    expect(wallet()).toBe(990);
  });

  it('the balance was drained in between: "Insufficient balance", no bet row; a repeat bet: "Already bet this market"', async () => {
    await betShowdownYes();
    expect(await placeMarketBet(U, 'T1', 7, 'showdown', 'no', 100)).toEqual({ ok: false, error: 'Already bet this market' });
    // The wallet is drained after getWallet read it (another tab's bet): the race the guard covers.
    mockDb.onBegin = () => { mockDb.state.wallets.set(U, 15); };
    expect(await placeMarketBet(U, 'T1', 8, 'riverSeen', 'yes', 500)).toEqual({ ok: false, error: 'Insufficient balance' });
    expect(mockDb.state.bets.filter((b) => b.hand_number === 8)).toEqual([]);
    expect(wallet()).toBe(15);
  });
});
