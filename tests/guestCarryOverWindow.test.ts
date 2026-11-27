/**
 * 2026-11-26 (players/profiles build, ON-12; owner DEC-22 (a); contract online C12) - the guest
 * carry-over window and the dated retire step:
 *   - peek / claim answer `carry_over_closed` ("Guest progress could be brought over until March 31,
 *     2027.") from 2027-04-01T06:00:00Z (the end of 2027-03-31 in Denver), before any read;
 *   - the peek's `displayName` (the prompt says whose guest it is) = the guest row's PUBLIC display
 *     name, else its GuestNNNN username: never null on success, never a phone, never 'Player';
 *   - the retire step (boot op RETIRE_UNCLAIMED_GUESTS / scripts/retire-unclaimed-guests.ts): dry
 *     run by default, `apply` refused before the closing date and above the row cap; per row,
 *     locked and re-checked: stats.guestRetiredAt + token_version + 1, never a delete, never a chip;
 *     one durable GUEST_ROWS_RETIRED row (counts); a retired row is not claimable and not LISTED.
 *
 * Fails on 49213cd: no window, no code, displayName could be a phone / null, no retire step.
 */
import {
  peekGuestProgress, claimGuestProgress, guestCarryOverClosed, guestPeekDisplayName, guestRowState, isClaimableGuestRow,
  GUEST_CARRY_OVER_CLOSES_AT_ISO, GUEST_CLAIM_MESSAGES, GUEST_RETIRED_AT_KEY,
  type GuestClaimDb, type GuestClaimDeps, type ClaimUserRow,
} from '../src/auth/guestClaim';
import {
  findUnclaimedGuestRows, retireUnclaimedGuests, runGuestRetireBootOp, guestRetireMode, guestRetireMax, guestRetireStats,
  GUEST_ROWS_RETIRED, DEFAULT_MAX_GUEST_ROWS,
} from '../src/auth/guestRetire';
import * as publicIdentity from '../src/social/publicIdentity';
import * as economyDb from '../src/economy/economyDb';
import { SRC } from './helpers/indexSource';

const OPEN = Date.parse('2027-04-01T05:59:59.999Z');   // 2027-03-31 23:59:59.999 MDT
const CLOSED = Date.parse('2027-04-01T06:00:00.000Z');
const OLD = '2026-09-01T12:00:00Z';                     // before the 2026-10-09 guest shutoff

function guestRow(over: Partial<ClaimUserRow> = {}): ClaimUserRow {
  return {
    id: 40, username: 'Guest1971', display_name: 'PappyR', chips: 5000, stars: 10, level: 3, xp: 50,
    achievements: '[]', stats: '{}', banned: false, token_version: 2, created_at: OLD, ...over,
  };
}
function deps(row: ClaimUserRow | null, nowMs: number): { d: GuestClaimDeps; reads: string[] } {
  const reads: string[] = [];
  const db: GuestClaimDb = {
    readUser: async (id) => { reads.push(`read:${id}`); return id === 40 ? row : null; },
    findGuestClaimedBy: async () => { reads.push('claimedBy'); return null; },
    transaction: async (fn) => {
      reads.push('tx');
      return fn({
        lockUser: async (id: number) => (id === 40 ? row : { ...guestRow({ id: 7, username: 'm:x', stats: '{"masterUserId":"m"}' }) }),
        findGuestClaimedBy: async () => null,
        retireGuest: async () => undefined,
        creditCaller: async () => ({ level: 3, xp: 50 }),
      } as any);
    },
  };
  return { d: { db, verifyGuestToken: () => ({ ok: true, userId: 40, tokenVersion: 2, username: 'Guest1971' }), now: () => nowMs }, reads };
}
const input = { callerLocalId: 7, callerMasterId: '11111111-2222-4333-8444-555555555555', guestToken: 't' };

describe('the carry-over window (DEC-22: open until 2027-03-31 Denver)', () => {
  it('closes at exactly 2027-04-01T06:00:00Z', () => {
    expect(GUEST_CARRY_OVER_CLOSES_AT_ISO).toBe('2027-04-01T06:00:00Z');
    expect(guestCarryOverClosed(OPEN)).toBe(false);
    expect(guestCarryOverClosed(CLOSED)).toBe(true);
    expect(guestCarryOverClosed(Date.parse('2026-11-26T12:00:00Z'))).toBe(false);
    expect(GUEST_CLAIM_MESSAGES.carry_over_closed).toBe('Guest progress could be brought over until March 31, 2027.');
  });

  it('open: peek offers it as before; closed: peek AND claim answer carry_over_closed before any read', async () => {
    const open = deps(guestRow(), OPEN);
    expect(await peekGuestProgress(open.d, input)).toMatchObject({ success: true, guestUserId: 40, chips: 5000, displayName: 'PappyR' });
    const closed = deps(guestRow(), CLOSED);
    const want = { success: false, code: 'carry_over_closed', error: 'Guest progress could be brought over until March 31, 2027.' };
    expect(await peekGuestProgress(closed.d, input)).toEqual(want);
    expect(await claimGuestProgress(closed.d, input)).toEqual(want);
    expect(await peekGuestProgress(closed.d, { callerLocalId: null, callerMasterId: null, guestToken: null })).toEqual(want);
    expect(closed.reads).toEqual([]);
  });
});

describe('peek displayName = whose guest it is (public name, else GuestNNNN)', () => {
  it('the public display name; a phone / Player / blank / bad name -> the GuestNNNN username; never null', async () => {
    expect(guestPeekDisplayName({ display_name: '  PappyR ', username: 'Guest1971' })).toBe('PappyR');
    for (const bad of ['3035551234', 'Player', '', null, 'Bob<b>', 'x']) {
      expect(guestPeekDisplayName({ display_name: bad as any, username: 'Guest1971' })).toBe('Guest1971');
    }
    const t = deps(guestRow({ display_name: '720 555 0000' }), OPEN);
    expect(await peekGuestProgress(t.d, input)).toMatchObject({ success: true, displayName: 'Guest1971' });
    const n = deps(guestRow({ display_name: null }), OPEN);
    expect(await peekGuestProgress(n.d, input)).toMatchObject({ success: true, displayName: 'Guest1971' });
  });
});

describe('a retired guest row is not claimable and not listed', () => {
  it(`stats.${GUEST_RETIRED_AT_KEY} -> guestRowState not_a_guest; peek refuses it`, async () => {
    const retired = guestRow({ stats: JSON.stringify({ [GUEST_RETIRED_AT_KEY]: '2027-04-02T15:00:00.000Z' }) });
    expect(guestRowState(retired)).toBe('not_a_guest');
    expect(isClaimableGuestRow(retired)).toBe(false);
    expect(isClaimableGuestRow(guestRow())).toBe(true);
    expect(await peekGuestProgress(deps(retired, OPEN).d, input)).toMatchObject({ success: false, code: 'not_a_guest' });
  });

  it('LISTABLE, FRIEND_VISIBLE and RANKABLE all carry the retired-guest clause', () => {
    const clause = `position('"guestRetiredAt"' in COALESCE(stats::text, '')) = 0`;
    expect(publicIdentity.LISTABLE_USER_SQL).toContain(clause);
    expect(publicIdentity.FRIEND_VISIBLE_USER_SQL).toContain(clause);
    expect(publicIdentity.rankableUserSql()).toContain(clause);
    expect(economyDb.RANKABLE_USER_SQL).toContain(clause);
  });
});

// A fake pool: the rows of `users`, every statement recorded.
function fakePool(rows: Array<Record<string, any>>) {
  const sql: string[] = [];
  const audit: any[] = [];
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  const query = async (text: string, params: any[] = []) => {
    sql.push(text.replace(/\s+/g, ' ').trim());
    if (/^SELECT id, username, chips, level, banned, created_at, stats::text AS stats FROM users/.test(text.trim())) {
      return { rows: [...byId.values()].filter((r) => /^Guest[0-9]+$/i.test(r.username)).map((r) => ({ ...r, stats: r.stats })) };
    }
    if (/FOR UPDATE/.test(text)) { const r = byId.get(params[0]); return { rows: r ? [{ ...r }] : [] }; }
    if (/^UPDATE users SET stats = \$2, token_version/.test(text.trim())) {
      const r = byId.get(params[0])!; r.stats = params[1]; r.token_version = (r.token_version || 0) + 1; return { rows: [], rowCount: 1 };
    }
    if (/^INSERT INTO audit_log/.test(text.trim())) { audit.push(params); return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) };
  return { pool: pool as any, sql, audit, byId };
}
const ROWS = () => [
  { id: 40, username: 'Guest1971', chips: 5000, level: 3, banned: false, created_at: OLD, stats: '{}', token_version: 2 },
  { id: 41, username: 'Guest9629', chips: 900, level: 1, banned: false, created_at: OLD, stats: '{}', token_version: 0 },
  { id: 42, username: 'Guest1111', chips: 1, level: 1, banned: false, created_at: OLD, stats: '{"claimedBy":7}', token_version: 1 },       // already claimed
  { id: 43, username: 'Guest2222', chips: 1, level: 1, banned: true, created_at: OLD, stats: '{}', token_version: 0 },                    // banned
  { id: 44, username: 'Guest3333', chips: 1, level: 1, banned: false, created_at: OLD, stats: '{"masterUserId":"m"}', token_version: 0 }, // linked
  { id: 45, username: 'Guest4444', chips: 1, level: 1, banned: false, created_at: '2026-10-20T00:00:00Z', stats: '{}', token_version: 0 }, // after the shutoff
  { id: 46, username: 'm:abc', chips: 1, level: 1, banned: false, created_at: OLD, stats: '{}', token_version: 0 },                       // not a guest
];

describe('the retire step (dated, dry-run first, never a delete)', () => {
  it('finds exactly the rows the carry-over could still claim', async () => {
    const f = fakePool(ROWS());
    expect((await findUnclaimedGuestRows(f.pool)).map((r) => r.id)).toEqual([40, 41]);
  });

  it('dry run (the default): counts only, nothing written', async () => {
    const f = fakePool(ROWS());
    const out = await retireUnclaimedGuests(f.pool, { apply: false, nowMs: CLOSED });
    expect(out).toMatchObject({ apply: false, matched: 2, retired: [], refused: null });
    expect(f.sql.some((s) => /^(UPDATE|INSERT|DELETE)/.test(s))).toBe(false);
  });

  it('apply BEFORE the closing date is refused, nothing written', async () => {
    const f = fakePool(ROWS());
    const out = await retireUnclaimedGuests(f.pool, { apply: true, nowMs: OPEN });
    expect(out.retired).toEqual([]);
    expect(out.refused).toContain('2027-04-01T06:00:00Z');
    expect(f.sql.some((s) => /^(UPDATE|INSERT|DELETE)/.test(s))).toBe(false);
  });

  it('apply above the row cap is refused', async () => {
    const f = fakePool(ROWS());
    const out = await retireUnclaimedGuests(f.pool, { apply: true, nowMs: CLOSED, maxRows: 1 });
    expect(out.refused).toContain('more than --max=1');
    expect(f.sql.some((s) => /^(UPDATE|INSERT|DELETE)/.test(s))).toBe(false);
  });

  it('apply after the closing date: each row locked + re-checked, stamped + token bumped; chips untouched; one audit row; no DELETE', async () => {
    const f = fakePool(ROWS());
    const out = await retireUnclaimedGuests(f.pool, { apply: true, nowMs: CLOSED });
    expect(out).toMatchObject({ matched: 2, retired: [40, 41], refused: null });
    for (const id of [40, 41]) {
      const r = f.byId.get(id)!;
      expect(JSON.parse(r.stats)[GUEST_RETIRED_AT_KEY]).toBe('2027-04-01T06:00:00.000Z');
      expect(isClaimableGuestRow({ username: r.username, stats: r.stats, created_at: r.created_at, banned: r.banned })).toBe(false);
    }
    expect(f.byId.get(40)!.token_version).toBe(3);
    expect(f.byId.get(40)!.chips).toBe(5000);
    expect(f.byId.get(42)!.stats).toBe('{"claimedBy":7}');
    expect(f.sql.filter((s) => s.endsWith('FOR UPDATE'))).toHaveLength(2);
    expect(f.sql.some((s) => /DELETE|chips =/.test(s))).toBe(false);
    expect(f.audit).toEqual([['SYSTEM:retire-unclaimed-guests', GUEST_ROWS_RETIRED, { matched: 2, retired: 2, retiredLocalIds: [40, 41], at: '2027-04-01T06:00:00.000Z' }]]);
    // A second run finds nothing (retired rows are not claimable).
    const again = await retireUnclaimedGuests(f.pool, { apply: true, nowMs: CLOSED });
    expect(again).toMatchObject({ matched: 0, retired: [] });
  });

  it('a row claimed between the read and the lock is skipped (re-checked under the lock)', async () => {
    const f = fakePool(ROWS());
    const origConnect = f.pool.connect;
    f.pool.connect = async () => {
      f.byId.get(40)!.stats = '{"claimedBy":9}';   // claimed meanwhile
      return origConnect();
    };
    const out = await retireUnclaimedGuests(f.pool, { apply: true, nowMs: CLOSED });
    expect(out.retired).toEqual([41]);
    expect(f.byId.get(40)!.stats).toBe('{"claimedBy":9}');
  });

  it('the boot op: env modes, the cap, health, counts-only log lines; never throws', async () => {
    expect(guestRetireMode(undefined)).toBe('off');
    expect(guestRetireMode(' Dry-Run ')).toBe('dry-run');
    expect(guestRetireMode('apply')).toBe('apply');
    expect(guestRetireMode('yes')).toBe('off');
    expect(guestRetireMax(undefined)).toBe(DEFAULT_MAX_GUEST_ROWS);
    expect(guestRetireMax('300')).toBe(300);
    expect(guestRetireMax('junk')).toBe(DEFAULT_MAX_GUEST_ROWS);
    const lines: string[] = [];
    const f = fakePool(ROWS());
    await runGuestRetireBootOp(f.pool, 'dry-run', 250, (l) => lines.push(l), () => CLOSED);
    expect(guestRetireStats).toMatchObject({ mode: 'dry-run', status: 'dry_run', matched: 2, retired: 0 });
    expect(lines[0]).toMatch(/^\[retire-guests\] /);
    expect(JSON.parse(lines[0].slice('[retire-guests] '.length))).toMatchObject({ event: 'dry_run', matched: 2, sampleLocalIds: [40, 41] });
    await runGuestRetireBootOp(f.pool, 'apply', 250, () => undefined, () => OPEN);
    expect(guestRetireStats.status).toBe('refused');
    const broken = { query: async () => { throw new Error('db down'); }, connect: async () => { throw new Error('db down'); } } as any;
    await expect(runGuestRetireBootOp(broken, 'apply', 250, () => undefined, () => CLOSED)).resolves.toMatchObject({ status: 'error' });
  });

  it('wiring: the boot op is OFF unless RETIRE_UNCLAIMED_GUESTS is set; health guestClaims.closesAt / closed / retire', () => {
    expect(SRC).toContain('const guestMode = guestRetireMode();');
    expect(SRC).toContain("if (guestMode !== 'off') {");
    expect(SRC).toContain('guestClaims: { ...guestClaimStats, closesAt: GUEST_CARRY_OVER_CLOSES_AT_ISO, closed: guestCarryOverClosed(), retire: { ...guestRetireStats } },');
    const script = require('fs').readFileSync(require('path').join(__dirname, '..', 'scripts', 'retire-unclaimed-guests.ts'), 'utf8');
    expect(script).toContain("const apply = args.includes('--apply');");
    expect(script).toContain('retireUnclaimedGuests(pool, { apply, maxRows');
  });
});
