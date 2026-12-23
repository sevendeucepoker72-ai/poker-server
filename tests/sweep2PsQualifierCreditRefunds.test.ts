/**
 * Platform sweep 2 (2026-12-22, ps-index-1-1) — a qualifier credit refund the
 * master did not answer is kept and retried until it does.
 *
 * Before: one POST with a 6 s abort; a timeout / 5xx was only audited
 * (QUALIFIER_*_CREDIT_REFUND_FAILED) and the registration had already dropped
 * the credit id, so the earned entry stayed used on the master for good.
 *
 * (1) the queue itself (src/game/qualifierCreditRefunds.ts) against an in-memory
 *     table; (2) the REAL index.ts wiring (refundQualifierCreditOnMaster +
 *     releaseQualifierRegistration, sliced + transpiled) with a fake fetch.
 * Ids are invented.
 */
import {
  createQualifierCreditRefundQueue, qualifierCreditRefundStats, QUALIFIER_CREDIT_REFUND_PENDING_DDL,
  type QualifierCreditRefundOutcome,
} from '../src/game/qualifierCreditRefunds';
import { SRC, fnSrc, load, flush } from './helpers/indexSource';

/** The statements the queue runs, on a Map. */
function fakeTable() {
  const rows = new Map<string, any>();
  const statements: string[] = [];
  let failing = 0;
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      statements.push(q);
      if (failing > 0) { failing--; throw new Error('simulated db failure'); }
      if (q.startsWith('CREATE TABLE IF NOT EXISTS qualifier_credit_refund_pending')) return { rows: [], rowCount: 0 };
      if (q.startsWith('INSERT INTO qualifier_credit_refund_pending')) {
        if (rows.has(params[0])) return { rows: [], rowCount: 0 };
        rows.set(params[0], {
          refund_key: params[0], credit_id: params[5] ?? params[0], qualifier_id: params[1], actor: params[2], reason: params[3],
          redeemed_at: params[6] ?? null, attempts: 0, first_failed_at: new Date(), next_at: params[4],
        });
        return { rows: [], rowCount: 1 };
      }
      if (q.startsWith('UPDATE qualifier_credit_refund_pending SET attempts')) {
        const r = rows.get(params[0]);
        if (r) { r.attempts = params[1]; r.next_at = params[2]; }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (q.startsWith('DELETE FROM qualifier_credit_refund_pending')) {
        const had = rows.delete(params[0]);
        return { rows: [], rowCount: had ? 1 : 0 };
      }
      if (q.startsWith('SELECT credit_id')) return { rows: [...rows.values()].map((r) => ({ ...r })), rowCount: rows.size };
      throw new Error(`unhandled SQL: ${q}`);
    },
  };
  return { rows, statements, pool, failNext: (n = 1) => { failing = n; } };
}

describe('ps-index-1-1 (1) — the refund queue keeps an unanswered refund until the master answers', () => {
  function queue(answers: QualifierCreditRefundOutcome[], opts: { held?: Set<string>; t?: { now: number } } = {}) {
    const table = fakeTable();
    const calls: string[] = [];
    const resolved: Array<[string, string, number]> = [];
    const clock = opts.t ?? { now: 1_000_000 };
    const q = createQualifierCreditRefundQueue({
      db: () => table.pool,
      attempt: async (id) => { calls.push(id); return answers.shift() ?? 'failed'; },
      heldLocally: (id) => !!opts.held?.has(id),
      onResolved: (e, how, attempts) => resolved.push([e.creditId, how, attempts]),
      now: () => clock.now,
      log: () => {},
    });
    return { q, table, calls, resolved, clock };
  }

  it('enqueue keeps it in memory AND in the table; the retry waits for its backoff, then a refunded:true answer clears both', async () => {
    const w = queue(['refunded']);
    await w.q.enqueue({ creditId: 'cr-1', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'absent_at_start' });
    expect(w.q.pendingCreditIds()).toEqual(['cr-1']);
    expect(w.table.rows.get('cr-1')).toMatchObject({ qualifier_id: 'weekly-1', actor: 'jamie.t', reason: 'absent_at_start', attempts: 0 });
    expect(await w.q.retryPending()).toBe(0);          // not due yet (30 s backoff)
    expect(w.calls).toEqual([]);
    w.clock.now += 30_000;
    expect(await w.q.retryPending()).toBe(1);
    expect(w.calls).toEqual(['cr-1']);
    expect(w.resolved).toEqual([['cr-1', 'refunded', 1]]);
    expect(w.q.pendingCount()).toBe(0);
    expect(w.table.rows.size).toBe(0);
    expect(await w.q.retryPending({ force: true })).toBe(0);
    expect(w.calls).toEqual(['cr-1']);               // never called again
  });

  it('a retry that fails again backs off (attempts saved); refunded:false (an earlier attempt had landed) also clears it', async () => {
    const w = queue(['failed', 'not_redeemed']);
    await w.q.enqueue({ creditId: 'cr-2', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'cancelled' });
    expect(await w.q.retryPending({ force: true })).toBe(0);
    expect(w.table.rows.get('cr-2').attempts).toBe(1);
    w.clock.now += 59_000;
    expect(await w.q.retryPending()).toBe(0);          // second wait is 60 s
    expect(w.calls).toEqual(['cr-2']);
    w.clock.now += 1_000;
    expect(await w.q.retryPending()).toBe(1);
    expect(w.resolved).toEqual([['cr-2', 'not_redeemed', 2]]);
    expect(w.table.rows.size).toBe(0);
  });

  it('a credit this process holds again for a live registration is dropped WITHOUT calling the master (a late retry never frees a credit that pays for a new entry)', async () => {
    const held = new Set<string>();
    const w = queue(['refunded'], { held });
    await w.q.enqueue({ creditId: 'cr-3', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'no_seat' });
    held.add('cr-3');
    expect(await w.q.retryPending({ force: true })).toBe(1);
    expect(w.calls).toEqual([]);
    expect(w.resolved).toEqual([['cr-3', 'held_again', 0]]);
    expect(w.table.rows.size).toBe(0);
  });

  it('the same credit queued twice is one entry; the DB down at enqueue still retries from memory', async () => {
    const w = queue(['refunded']);
    w.table.failNext(5);
    await w.q.enqueue({ creditId: 'cr-4', qualifierId: null, actor: 'jamie.t', reason: 'unregistered' });
    await w.q.enqueue({ creditId: 'cr-4', qualifierId: null, actor: 'jamie.t', reason: 'unregistered' });
    expect(w.q.pendingCount()).toBe(1);
    expect(w.table.rows.size).toBe(0);
    expect(await w.q.retryPending({ force: true })).toBe(1);
    expect(w.resolved).toEqual([['cr-4', 'refunded', 1]]);
  });

  it('a NEW process reads the saved rows back (the shutdown flush / a crash) and retries them at once', async () => {
    const first = queue([]);
    await first.q.enqueue({ creditId: 'cr-5', qualifierId: 'weekly-2', actor: 'casey.r', reason: 'server_restart' });
    const second = createQualifierCreditRefundQueue({
      db: () => first.table.pool, attempt: async () => 'refunded', now: () => first.clock.now, log: () => {},
    });
    expect(await second.loadPersisted()).toBe(1);
    expect(second.pendingCreditIds()).toEqual(['cr-5']);
    expect(await second.retryPending()).toBe(1);       // due at once after a restart
    expect(first.table.rows.size).toBe(0);
  });

  it('unanswered for 7 days: given up and reported (gave_up), the row removed', async () => {
    const w = queue(['failed']);
    await w.q.enqueue({ creditId: 'cr-6', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'cancelled' });
    w.clock.now += 7 * 24 * 60 * 60 * 1000;
    expect(await w.q.retryPending()).toBe(1);
    expect(w.resolved).toEqual([['cr-6', 'gave_up', 1]]);
    expect(w.table.rows.size).toBe(0);
  });

  it('review fix-up — a refund with the consume\'s stamp is saved with it; every retry and a NEW process send it back', async () => {
    const table = fakeTable();
    const sent: Array<[string, string | null]> = [];
    const clock = { now: 1_000_000 };
    const q = createQualifierCreditRefundQueue({
      db: () => table.pool, attempt: async (id, stamp) => { sent.push([id, stamp]); return 'failed'; }, now: () => clock.now, log: () => {},
    });
    await q.enqueue({ creditId: 'cr-7', qualifierId: 'weekly-3', actor: 'jamie.t', reason: 'cancelled', redeemedAt: 'stamp-A' });
    expect(table.rows.get('cr-7|stamp-A')).toMatchObject({ credit_id: 'cr-7', redeemed_at: 'stamp-A', qualifier_id: 'weekly-3' });
    expect(await q.retryPending({ force: true })).toBe(0);
    expect(sent).toEqual([['cr-7', 'stamp-A']]);
    const next = createQualifierCreditRefundQueue({
      db: () => table.pool, attempt: async (id, stamp) => { sent.push([id, stamp]); return 'not_redeemed'; }, now: () => clock.now, log: () => {},
    });
    expect(await next.loadPersisted()).toBe(1);
    expect(next.pendingCreditIds()).toEqual(['cr-7']);
    expect(await next.retryPending()).toBe(1);
    expect(sent).toEqual([['cr-7', 'stamp-A'], ['cr-7', 'stamp-A']]);
    expect(table.rows.size).toBe(0);
    // No stamp (an older master, an earlier process's credit): null, the row keyed by the credit id alone.
    await q.enqueue({ creditId: 'cr-8', qualifierId: null, actor: 'jamie.t', reason: 'no_seat' });
    expect(table.rows.get('cr-8')).toMatchObject({ credit_id: 'cr-8', redeemed_at: null });
  });

  it('review fix-up — two refunds of ONE credit for two consumes (first answer lost, re-entered, released again) are two entries, each sent with its own stamp: the newer is never dropped as a duplicate', async () => {
    const table = fakeTable();
    const sent: Array<[string, string | null]> = [];
    const resolved: Array<[string, string | null | undefined, string]> = [];
    // The master holds the credit as used by the SECOND consume: the first's stamp no longer matches.
    const q = createQualifierCreditRefundQueue({
      db: () => table.pool,
      attempt: async (id, stamp) => { sent.push([id, stamp]); return stamp === 'stamp-2' ? 'refunded' : 'not_redeemed'; },
      onResolved: (e, how) => resolved.push([e.creditId, e.redeemedAt, how]),
      now: () => 1_000_000, log: () => {},
    });
    await q.enqueue({ creditId: 'cr-9', qualifierId: 'weekly-3', actor: 'jamie.t', reason: 'no_seat', redeemedAt: 'stamp-2' });
    await q.enqueue({ creditId: 'cr-9', qualifierId: 'weekly-3', actor: 'jamie.t', reason: 'absent_at_start', redeemedAt: 'stamp-1' });
    await q.enqueue({ creditId: 'cr-9', qualifierId: 'weekly-3', actor: 'jamie.t', reason: 'absent_at_start', redeemedAt: 'stamp-1' });
    expect(q.pendingCount()).toBe(2);
    expect([...table.rows.keys()].sort()).toEqual(['cr-9|stamp-1', 'cr-9|stamp-2']);
    expect(await q.retryPending({ force: true })).toBe(2);
    expect(sent.sort()).toEqual([['cr-9', 'stamp-1'], ['cr-9', 'stamp-2']]);
    expect(resolved.sort()).toEqual([['cr-9', 'stamp-1', 'not_redeemed'], ['cr-9', 'stamp-2', 'refunded']]);
    expect(table.rows.size).toBe(0);
  });

  it('the DDL names the table and is plain ASCII', () => {
    expect(QUALIFIER_CREDIT_REFUND_PENDING_DDL).toContain('CREATE TABLE IF NOT EXISTS qualifier_credit_refund_pending');
    expect(/^[\x00-\x7F]*$/.test(QUALIFIER_CREDIT_REFUND_PENDING_DDL)).toBe(true);
    expect(qualifierCreditRefundStats).toHaveProperty('pending');
  });
});

describe('ps-index-1-1 (2) — index.ts: a refund with no answer goes to the queue; an answered one never does', () => {
  const CODE = [
    fnSrc('function qualifierCreditStamp('),
    fnSrc('async function consumeQualifierCreditOnMaster('),
    fnSrc('async function attemptQualifierCreditRefund('),
    fnSrc('async function refundQualifierCreditOnMaster('),
    fnSrc('function releaseQualifierRegistration('),
  ].join('\n');

  function world(answer: (creditId: string) => Promise<any>, consume: () => any = () => ({})) {
    const queued: any[] = [];
    const audits: Array<{ actor: string; action: string; d: any }> = [];
    const fetches: string[] = [];
    const refundBodies: any[] = [];
    const scope: Record<string, unknown> = {
      process: { env: { MASTER_API_URL: 'https://master.test/poker-api', INTERNAL_NOTIFY_TOKEN: 't' } },
      AbortController, setTimeout, clearTimeout,
      fetch: async (url: string, init: any) => {
        fetches.push(url);
        if (url.endsWith('/qualifier-credits/refund/internal')) { refundBodies.push(JSON.parse(init.body)); return answer(JSON.parse(init.body).creditId); }
        if (url.endsWith('/qualifier-credits/consume/internal')) { const data = consume(); return { ok: true, json: async () => data }; }
        return { ok: true, json: async () => ({}) };
      },
      qualifierCreditOwners: new Map(), noteQualifierCreditChange() {}, refusalMessageFromBody: () => '',
      qualifierCreditRefunds: { enqueue: async (e: any) => { queued.push(e); } },
      auditLog: (actor: string, action: string, d: any) => audits.push({ actor, action, d }),
      lastQualifierFetch: 5,
      console: { log() {}, warn() {}, error() {} },
    };
    const { exports: m, stubbed } = load(CODE, scope, '{ refundQualifierCreditOnMaster, releaseQualifierRegistration, attemptQualifierCreditRefund, consumeQualifierCreditOnMaster }');
    return { m, stubbed, queued, audits, fetches, refundBodies, scope };
  }
  const qt = () => ({ masterQualifierId: null }) as any;
  const reg = () => ({ playerId: 'jamie.t', masterPlayerId: 'm-1', consumedCreditId: 'cr-10', reentryCreditIds: ['cr-11'] }) as any;

  it('the master times out / 5xx: BOTH credits are queued with their context (audited PENDING_RETRY); the FAILED row is unchanged', async () => {
    const w = world(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await w.m.releaseQualifierRegistration('weekly-1', qt(), reg(), 'absent_at_start');
    await flush();
    expect(w.queued).toEqual([
      { creditId: 'cr-10', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'absent_at_start' },
      { creditId: 'cr-11', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'absent_at_start' },
    ]);
    const rows = (action: string) => w.audits.filter((a) => a.action === action).map((a) => [a.actor, a.d.creditId, a.d.reason]).sort();
    expect(rows('QUALIFIER_CREDIT_REFUND_PENDING_RETRY')).toEqual([['jamie.t', 'cr-10', 'absent_at_start'], ['jamie.t', 'cr-11', 'absent_at_start']]);
    expect(rows('QUALIFIER_CREDIT_REFUND_FAILED')).toEqual([['jamie.t', 'cr-10', 'absent_at_start'], ['jamie.t', 'cr-11', 'absent_at_start']]);
    expect(w.audits).toHaveLength(4);
    expect([...w.stubbed]).toEqual([]);
  });

  it('a thrown fetch (abort) is queued too; refunded:true and refunded:false (a definite answer) are NOT queued', async () => {
    const thrown = world(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    expect(await thrown.m.attemptQualifierCreditRefund('cr-12')).toBe('failed');
    expect(await thrown.m.refundQualifierCreditOnMaster('cr-12', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'cancelled' })).toBe(false);
    expect(thrown.queued.map((e) => e.creditId)).toEqual(['cr-12']);

    const ok = world(async () => ({ ok: true, json: async () => ({ refunded: true }) }));
    expect(await ok.m.refundQualifierCreditOnMaster('cr-13', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'cancelled' })).toBe(true);
    const notUsed = world(async () => ({ ok: true, json: async () => ({ refunded: false }) }));
    expect(await notUsed.m.attemptQualifierCreditRefund('cr-14')).toBe('not_redeemed');
    expect(await notUsed.m.refundQualifierCreditOnMaster('cr-14', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'cancelled' })).toBe(false);
    expect([...ok.queued, ...notUsed.queued]).toEqual([]);
  });

  it('review fix-up — the consume\'s redeemedAt stamp rides on the refund (first attempt AND the queued retry); a re-consume of the same credit gets its own stamp, the earlier queued refund keeps the old one', async () => {
    const stamps = ['2026-12-22 18:03:01.123456+00', '2026-12-22 18:03:09.654321+00'];
    const w = world(async () => ({ ok: false, status: 503, json: async () => ({}) }), () => ({ consumed: true, creditId: 'cr-20', redeemedAt: stamps.shift() }));
    expect(await w.m.consumeQualifierCreditOnMaster('m-1', 'weekly', 'weekly-1', 'entry')).toMatchObject({ consumed: true, creditId: 'cr-20' });
    expect((w.scope.qualifierCreditOwners as Map<string, any>).get('cr-20')).toEqual({ masterId: 'm-1', tier: 'weekly', redeemedAt: '2026-12-22 18:03:01.123456+00' });
    expect(await w.m.refundQualifierCreditOnMaster('cr-20', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'no_seat' })).toBe(false);
    // The first refund HAD landed (answer lost); he enters again and the master hands him the same credit.
    expect(await w.m.consumeQualifierCreditOnMaster('m-1', 'weekly', 'weekly-1', 'entry')).toMatchObject({ consumed: true, creditId: 'cr-20' });
    expect((w.scope.qualifierCreditOwners as Map<string, any>).get('cr-20').redeemedAt).toBe('2026-12-22 18:03:09.654321+00');
    expect(await w.m.refundQualifierCreditOnMaster('cr-20', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'cancelled' })).toBe(false);
    expect(w.refundBodies).toEqual([
      { creditId: 'cr-20', redeemedAt: '2026-12-22 18:03:01.123456+00' },
      { creditId: 'cr-20', redeemedAt: '2026-12-22 18:03:09.654321+00' },
    ]);
    expect(w.queued).toEqual([
      { creditId: 'cr-20', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'no_seat', redeemedAt: '2026-12-22 18:03:01.123456+00' },
      { creditId: 'cr-20', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'cancelled', redeemedAt: '2026-12-22 18:03:09.654321+00' },
    ]);
    // The queue's retry sends the stamp it was given (attemptQualifierCreditRefund's 2nd argument).
    await w.m.attemptQualifierCreditRefund('cr-20', 'stamp-x');
    expect(w.refundBodies[2]).toEqual({ creditId: 'cr-20', redeemedAt: 'stamp-x' });
    expect(SRC).toContain('const qualifierCreditRefunds = createQualifierCreditRefundQueue({\n  db: () => { try { return getPool(); } catch { return null; } },\n  attempt: (creditId, redeemedAt) => attemptQualifierCreditRefund(creditId, redeemedAt),');
    expect([...w.stubbed]).toEqual([]);
  });

  it('review fix-up — a master that sends no stamp (or a junk one): the refund body is { creditId } alone and the queued entry has none, as before', async () => {
    for (const redeemedAt of [undefined, '', 42, 'x'.repeat(65)]) {
      const w = world(async () => ({ ok: false, status: 500, json: async () => ({}) }), () => ({ consumed: true, creditId: 'cr-21', redeemedAt }));
      await w.m.consumeQualifierCreditOnMaster('m-1', 'weekly', 'weekly-1', 'entry');
      expect((w.scope.qualifierCreditOwners as Map<string, any>).get('cr-21')).toEqual({ masterId: 'm-1', tier: 'weekly' });
      await w.m.refundQualifierCreditOnMaster('cr-21', { actor: 'jamie.t', qualifierId: 'weekly-1', reason: 'no_seat' });
      expect(w.refundBodies).toEqual([{ creditId: 'cr-21' }]);
      expect(w.queued).toEqual([{ creditId: 'cr-21', qualifierId: 'weekly-1', actor: 'jamie.t', reason: 'no_seat' }]);
    }
  });

  it('without a retry context (no caller passed one) nothing is queued — the boolean answer is unchanged', async () => {
    const w = world(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    expect(await w.m.refundQualifierCreditOnMaster('cr-15')).toBe(false);
    expect(w.queued).toEqual([]);
  });

  it('wiring: every refund call site passes a retry context; the minute sweep, the boot and the shutdown flush retry the queue', () => {
    const calls = SRC.split('\n').filter((l) => /refundQualifierCreditOnMaster\(/.test(l) && !/async function refundQualifierCreditOnMaster\(/.test(l));
    expect(calls.length).toBe(6);
    for (const l of calls) expect(l).toMatch(/refundQualifierCreditOnMaster\([^)]*, \{/);
    expect(SRC).toContain('void qualifierCreditRefunds.loadPersisted()');
    expect(SRC).toContain("await bounded('qualifier credit refunds', qualifierCreditRefunds.retryPending({ force: true }));");
    expect(SRC).toMatch(/setInterval\(\(\) => \{\n {2}if \(qualifierCreditRefunds\.pendingCount\(\) === 0\) return;/);
    expect(SRC).toContain('qualifierCreditRefunds: { ...qualifierCreditRefundStats },');
  });
});
