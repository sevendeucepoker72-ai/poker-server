/**
 * Platform sweep 2 (2026-12-22, group ps) — two refunds that were bare credits now
 * carry an idempotency key, and a failed one is settled by the prize ledger under
 * that SAME key (tonight's wallet-credit pattern: walletCreditKey +
 * addChipsToUser(..., credit) + settleFailedWalletCredit).
 *
 *  ps-index-1-2  buyInSocketGone: a buy-in deducted for a socket that left / a table
 *                that changed is refunded once, keyed; a failed refund is retried.
 *  ps-index-3-1  entryFeeRefunder: a non-club tournament's entry fee refunded at the
 *                suspension screen (suspended_at_start), keyed; a failure is retried.
 *
 * The REAL index.ts source (sliced + transpiled). Ids and names are invented.
 */
import { slice, fnSrc, load, flush } from './helpers/indexSource';

const BUY_IN_GONE = slice('const buyInsOnDeadSocket = {', '\n  return true;\n}\n');

function world(answer: boolean | 'throw') {
  const calls: any[][] = [];
  const handed: any[][] = [];
  const audits: Array<{ actor: string; action: string; d: any }> = [];
  let n = 0;
  const scope: Record<string, unknown> = {
    shutdownFlushActive: () => false,
    addChipsToUser: async (...a: any[]) => { calls.push(a); if (answer === 'throw') throw new Error('db down'); return answer; },
    walletCreditKey: (kind: string, details: any) => ({ key: `wallet:${kind.toLowerCase()}:K${++n}`, kind, details }),
    settleFailedWalletCredit: (...a: any[]) => { handed.push(a); return Promise.resolve(); },
    auditLog: (actor: string, action: string, d: any) => audits.push({ actor, action, d }),
    clubLiveTournaments: new Map<string, number>(),
    Sentry: null,
    console: { log() {}, warn() {}, error() {} },
  };
  const { exports: m, stubbed } = load(`${BUY_IN_GONE}\n${fnSrc('function entryFeeRefunder(')}`, scope, '{ buyInSocketGone, entryFeeRefunder, buyInsOnDeadSocket }');
  return { m, calls, handed, audits, stubbed };
}
const gone = () => ({ id: 'S1', connected: false, emit: jest.fn() });

describe('ps-index-1-2 — buyInSocketGone refunds under one idempotency key', () => {
  it('the refund passes its key; a refund that went through hands nothing to the ledger', async () => {
    const w = world(true);
    expect(await w.m.buyInSocketGone(gone(), 'joinTable', 'deduct', { userId: 7, username: 'jamie.t', amount: 2000, tableId: 't1' })).toBe(true);
    await flush();
    expect(w.calls).toEqual([[7, 2000, undefined, { key: 'wallet:buy_in_refund:K1', kind: 'BUY_IN_REFUND', details: { tableId: 't1', reason: 'socket_gone', via: 'joinTable', stage: 'deduct' } }]]);
    expect(w.handed).toEqual([]);
    expect(w.audits).toEqual([{ actor: 'jamie.t', action: 'BUY_IN_REFUND', d: { userId: 7, tableId: 't1', amount: 2000, reason: 'socket_gone', via: 'joinTable', stage: 'deduct' } }]);
    expect(w.m.buyInsOnDeadSocket).toEqual({ abandoned: 1, refunded: 1, refundFailed: 0 });
    expect([...w.stubbed]).toEqual([]);
  });

  it('a refund answered false is handed to the ledger under the SAME key (audited with retryKey); the action name is kept', async () => {
    const w = world(false);
    await w.m.buyInSocketGone(gone(), 'registerTournament', 'deduct', { userId: 7, username: 'jamie.t', amount: 500, action: 'TOURNAMENT_BUYIN_REFUND', extra: { tournamentId: 'tour-1' } });
    await flush();
    const key = { key: 'wallet:tournament_buyin_refund:K1', kind: 'TOURNAMENT_BUYIN_REFUND', details: { tableId: null, reason: 'socket_gone', via: 'registerTournament', stage: 'deduct', tournamentId: 'tour-1' } };
    expect(w.calls).toEqual([[7, 500, undefined, key]]);
    expect(w.handed).toEqual([['jamie.t', 7, 500, key]]);
    expect(w.audits.map((a) => [a.action, a.d.retryKey])).toEqual([['TOURNAMENT_BUYIN_REFUND_FAILED', 'wallet:tournament_buyin_refund:K1']]);
    expect(w.m.buyInsOnDeadSocket.refundFailed).toBe(1);
  });

  it('a refund that threw is handed to the ledger too (one retry, never a second bare credit)', async () => {
    const w = world('throw');
    await w.m.buyInSocketGone(gone(), 'joinTable', 'deduct', { userId: 8, username: 'casey.r', amount: 1000, tableId: 't2' });
    await flush();
    expect(w.calls).toHaveLength(1);
    expect(w.handed.map((h) => [h[0], h[1], h[2], h[3].key])).toEqual([['casey.r', 8, 1000, 'wallet:buy_in_refund:K1']]);
    expect(w.audits[0]).toMatchObject({ action: 'BUY_IN_REFUND_FAILED', d: { error: 'db down', retryKey: 'wallet:buy_in_refund:K1' } });
  });

  it('no deduct to give back (amount 0): no credit, no key, nothing handed', async () => {
    const w = world(true);
    await w.m.buyInSocketGone(gone(), 'joinTable', 'balance', { userId: 7, username: 'jamie.t', amount: 0 });
    expect([w.calls, w.handed, w.audits]).toEqual([[], [], []]);
  });
});

describe('ps-index-3-1 — the suspended-at-start entry-fee refund is keyed', () => {
  it('a non-club tournament: the refund passes its key; true when credited', async () => {
    const w = world(true);
    expect(await w.m.entryFeeRefunder('tour-9')(7, 300)).toBe(true);
    await flush();
    expect(w.calls).toEqual([[7, 300, undefined, { key: 'wallet:tournament_entry_refund:K1', kind: 'TOURNAMENT_ENTRY_REFUND', details: { tournamentId: 'tour-9', reason: 'suspended_at_start' } }]]);
    expect(w.handed).toEqual([]);
  });

  it('a failed refund answers false (audited by its caller as before) AND is handed to the ledger under the same key', async () => {
    const w = world(false);
    expect(await w.m.entryFeeRefunder('tour-9')(7, 300)).toBe(false);
    await flush();
    expect(w.handed).toEqual([['user:7', 7, 300, { key: 'wallet:tournament_entry_refund:K1', kind: 'TOURNAMENT_ENTRY_REFUND', details: { tournamentId: 'tour-9', reason: 'suspended_at_start' } }]]);
  });
});
