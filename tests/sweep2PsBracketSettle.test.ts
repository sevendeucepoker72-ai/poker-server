/**
 * Platform sweep 2 (2026-12-22, ps-rest-9) — a bracket's escrowed side bets are settled
 * even when the settlement at the final elimination rolled back.
 *
 * Before: the eliminate handler caught the rollback with a console.warn and nothing ever
 * tried again — the bracket stayed 'complete' with sidebets_settled = FALSE, every
 * bettor's escrow stayed deducted and the winners were never paid.
 * Now: settleAndAnnounceBracket (the same audit / alert / balance push) runs from the
 * eliminate handler, from getSocialBracket for a complete-but-unsettled bracket, and from
 * a boot + 5-minute sweep. settleBracketSideBets is idempotent, so extra calls never pay
 * twice.
 *
 * The REAL index.ts source (sliced + transpiled) against a fake bracket store whose
 * settlement is one all-or-nothing step, like the real transaction. Names are invented.
 */
import { SRC, fnSrc, handlerSrc, load, flush } from './helpers/indexSource';

const BRACKET = 'BRK1';
const ORGANIZER = 10;
const ALICE_FAN = 21;   // backed the champion
const BOB_FAN = 22;     // backed the runner-up

function world() {
  const store = {
    status: 'active' as 'active' | 'complete',
    settled: false,
    bets: [
      { userId: ALICE_FAN, target: 'Alice R.', amount: 300 },
      { userId: BOB_FAN, target: 'Bob K.', amount: 200 },
    ],
    failSettles: 0,
  };
  const wallets = new Map<number, number>([[ALICE_FAN, 0], [BOB_FAN, 0]]);
  const audits: Array<{ action: string; d: any }> = [];
  const econ: any[] = [];
  const toasts: Array<{ sid: string; p: any }> = [];
  const roomStates: Array<{ room: string; p: any }> = [];
  const state = () => ({
    bracketId: BRACKET, name: 'Friday Cup', theme: 'neon', status: store.status, createdBy: ORGANIZER,
    sidebetsSettled: store.settled, players: [], sideBets: [],
  });
  const settleBracketSideBets = async (id: string) => {
    if (id !== BRACKET) return [];
    if (store.failSettles > 0) { store.failSettles--; throw new Error('pool timeout'); }   // rolled back: nothing moved
    if (store.status !== 'complete' || store.settled) return [];                       // the idempotency claim
    store.settled = true;
    const pool = store.bets.reduce((s, b) => s + b.amount, 0);
    const winners = store.bets.filter((b) => b.target === 'Alice R.');
    return winners.map((b) => { wallets.set(b.userId, (wallets.get(b.userId) || 0) + pool); return { userId: b.userId, amount: pool, reason: 'sidebet_win', target: 'Alice R.' }; });
  };
  const authSessions = new Map<string, any>([['S21', { userId: ALICE_FAN }], ['S10', { userId: ORGANIZER }]]);
  const scope: Record<string, unknown> = {
    authSessions,
    settleBracketSideBets,
    getBracket: async (id: string) => (id === BRACKET ? state() : null),
    listUnsettledCompleteBrackets: async () => (store.status === 'complete' && !store.settled ? [BRACKET] : []),
    eliminateBracketPlayer: async () => { store.status = 'complete'; return { ok: true, state: state() }; },
    getUserChips: async (uid: number) => wallets.get(uid) || 0,
    auditLog: (_a: string, action: string, d: any) => audits.push({ action, d }),
    auditEconomyCredit: (...a: any[]) => econ.push(a),
    io: {
      to: (room: string) => ({ emit: (ev: string, p: any) => (ev === 'socialSideBetSettled' ? toasts.push({ sid: room, p }) : roomStates.push({ room, p })) }),
    },
    console: { log() {}, warn() {}, error() {} },
  };
  const code = [
    fnSrc('async function settleAndAnnounceBracket('),
    // socialBracketRoom is one line: its slice runs on through the busy flag and the sweep.
    fnSrc('function socialBracketRoom('),
    `function wire(socket) {\n  const bracketRoom = (id) => \`bracket:\${String(id).toUpperCase()}\`;\n${handlerSrc('getSocialBracket', '\n  });\n')}\n${handlerSrc('socialBracketEliminate', '\n  });\n')}\n}`,
  ].join('\n');
  expect(code).toContain('async function sweepUnsettledBrackets(');
  const { exports: m, stubbed } = load(code, scope, '{ wire, sweepUnsettledBrackets }');
  const mk = (id: string) => {
    const h: Record<string, (d: any) => Promise<void>> = {};
    const own: Array<[string, any]> = [];
    const others: Array<[string, any]> = [];
    const s: any = {
      id, on: (ev: string, fn: any) => { h[ev] = fn; }, emit: (ev: string, p: any) => own.push([ev, p]),
      join() {}, to: () => ({ emit: (ev: string, p: any) => others.push([ev, p]) }),
    };
    m.wire(s);
    return { h, own, others };
  };
  return { m, store, wallets, audits, econ, toasts, roomStates, mk, stubbed };
}

describe('ps-rest-9 — a rolled-back side-bet settlement is retried', () => {
  it('the final elimination settles at once when the DB answers (one payout, audited, toast + balance)', async () => {
    const w = world();
    const org = w.mk('S10');
    await org.h.socialBracketEliminate({ bracketId: BRACKET, playerName: 'Bob K.' });
    expect(w.store.settled).toBe(true);
    expect(w.wallets.get(ALICE_FAN)).toBe(500);
    expect(w.audits.map((a) => a.action)).toEqual(['BRACKET_SIDEBET_PAYOUT']);
    expect(w.econ).toEqual([[ALICE_FAN, 'BRACKET_SIDEBET_WIN', 500, 0, { bracketId: BRACKET }]]);
    expect(w.toasts).toEqual([{ sid: 'S21', p: { bracketId: BRACKET, amount: 500, won: true, chips: 500 } }]);
    expect(w.roomStates.map((r) => [r.room, r.p.sidebetsSettled])).toEqual([['bracket:BRK1', true]]);
    expect([...w.stubbed]).toEqual([]);
  });

  it('a rollback at the final elimination is settled by the sweep: Σpayout == Σescrow, once; a second sweep moves nothing', async () => {
    const w = world();
    w.store.failSettles = 1;
    const org = w.mk('S10');
    await org.h.socialBracketEliminate({ bracketId: BRACKET, playerName: 'Bob K.' });
    // Rolled back: complete, unsettled, nothing paid, nobody told it was paid.
    expect([w.store.status, w.store.settled, w.wallets.get(ALICE_FAN)]).toEqual(['complete', false, 0]);
    expect(w.toasts).toEqual([]);
    expect(w.roomStates.map((r) => r.p.sidebetsSettled)).toEqual([false]);

    expect(await w.m.sweepUnsettledBrackets()).toBe(1);
    expect(w.store.settled).toBe(true);
    expect(w.wallets.get(ALICE_FAN)).toBe(300 + 200);   // the whole pool to the champion's backer
    expect(w.toasts).toHaveLength(1);
    expect(w.roomStates.map((r) => [r.room, r.p.sidebetsSettled])).toEqual([['bracket:BRK1', false], ['bracket:BRK1', true]]);

    expect(await w.m.sweepUnsettledBrackets()).toBe(0);
    expect(w.wallets.get(ALICE_FAN)).toBe(500);
    expect(w.audits.map((a) => a.action)).toEqual(['BRACKET_SIDEBET_PAYOUT']);
  });

  it('a sweep that fails again leaves the bracket for the next pass', async () => {
    const w = world();
    w.store.status = 'complete';
    w.store.failSettles = 2;
    expect(await w.m.sweepUnsettledBrackets()).toBe(0);
    expect(await w.m.sweepUnsettledBrackets()).toBe(0);
    expect(w.store.settled).toBe(false);
    expect(await w.m.sweepUnsettledBrackets()).toBe(1);
    expect(w.wallets.get(ALICE_FAN)).toBe(500);
  });

  it('opening a complete-but-unsettled bracket settles it; the viewer and the room see the settled state', async () => {
    const w = world();
    w.store.status = 'complete';
    const viewer = w.mk('S30');
    await viewer.h.getSocialBracket({ bracketId: 'brk1' });
    expect(w.store.settled).toBe(true);
    expect(w.wallets.get(ALICE_FAN)).toBe(500);
    expect(viewer.own.map(([ev]) => ev)).toEqual(['socialBracketRole', 'socialBracketState']);
    expect(viewer.own[1][1].sidebetsSettled).toBe(true);
    expect(viewer.others.map(([ev, p]) => [ev, p.sidebetsSettled])).toEqual([['socialBracketState', true]]);
    // Opened again: already settled, nothing more moves.
    await viewer.h.getSocialBracket({ bracketId: 'BRK1' });
    expect(w.audits).toHaveLength(1);
  });

  it('opening it while the DB still fails still shows the bracket (no error), unsettled', async () => {
    const w = world();
    w.store.status = 'complete';
    w.store.failSettles = 1;
    const viewer = w.mk('S30');
    await viewer.h.getSocialBracket({ bracketId: BRACKET });
    expect(viewer.own.map(([ev, p]) => [ev, p.sidebetsSettled])).toEqual([['socialBracketRole', undefined], ['socialBracketState', false]]);
    expect(w.store.settled).toBe(false);
    await flush();
  });

  it('wiring: the sweep runs at boot after initBracketTables and every 5 minutes', () => {
    const boot = SRC.indexOf('try { await initBracketTables(); }');
    expect(SRC.indexOf('void sweepUnsettledBrackets();', boot)).toBeGreaterThan(boot);
    expect(SRC).toContain('setInterval(() => { void sweepUnsettledBrackets(); }, 5 * 60_000).unref?.();');
  });
});
