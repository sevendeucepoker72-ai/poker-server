/**
 * Platform sweep 2 (2026-12-22, group ps) — clubs.
 *
 *  ps-index-2-1 / ps-rest-2 / ps-rest-3  getClubAnnouncements + getScheduledClubTables need an
 *                 active membership (signed-out and non-member sockets get an 'error', no data).
 *  ps-index-2-2   sendClubMessage: only owners / managers post an 'announcement'; a client
 *                 'system' (or any other) type is stored as 'chat'; the activity row keeps the
 *                 500-character text.
 *  ps-rest-1      a scheduled table's naive datetime-local is America/Denver wall time.
 *  ps-rest-4      invites resolve the PUBLIC display name among listable rows (exactly one match),
 *                 never users.username (a phone, a slug, m:<id>).
 *  ps-rest-5      a manual Activate of a recurring row queues its next occurrence.
 *  ps-rest-6      a referral join honors Require Approval (pending, no reward until approved).
 *  ps-rest-7      club stats and club XP are single atomic statements.
 *  ps-rest-8      a club tournament registration locks the tournament row before it counts.
 *  crons-gap-3    a recurring table steps 1 or 7 days on the Denver calendar (DST keeps its wall time).
 *
 * clubManager runs against in-memory stand-ins; index.ts handlers are the REAL source
 * (sliced + transpiled). Names and ids are invented.
 */
import { handlerSrc, load, flush } from './helpers/indexSource';
import { createFakePokerDb } from './helpers/fakePokerDb';

const mockDb: { current: any } = { current: null };
jest.mock('../src/auth/authManager', () => {
  const actual = jest.requireActual('../src/auth/authManager');
  return { ...actual, getPool: () => mockDb.current.pool };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const clubs = require('../src/clubs/clubManager');

const OWNER = 1;
const MANAGER = 2;
const MEMBER = 3;
const OUTSIDER = 9;

/** A small club world: regex-routed statements on plain arrays. */
function clubWorld(opts: { requireApproval?: boolean } = {}) {
  const users = new Map<number, { id: number; username: string; display_name: string; listable: boolean }>([
    [OWNER, { id: OWNER, username: 'm:owner', display_name: 'Jamie T.', listable: true }],
    [MANAGER, { id: MANAGER, username: 'm:mgr', display_name: 'Casey R.', listable: true }],
    [MEMBER, { id: MEMBER, username: '3035550199', display_name: 'Riley P.', listable: true }],
    [OUTSIDER, { id: OUTSIDER, username: 'm:abc', display_name: 'Mike R.', listable: true }],
    [10, { id: 10, username: '3035550100', display_name: 'Sam Q.', listable: true }],
  ]);
  const members: Array<{ clubid: number; userid: number; role: string; status: string; referral_code?: string | null; referred_by?: number | null }> = [
    { clubid: 7, userid: OWNER, role: 'owner', status: 'active' },
    { clubid: 7, userid: MANAGER, role: 'manager', status: 'active' },
    { clubid: 7, userid: MEMBER, role: 'member', status: 'active', referral_code: 'REF-7-3-ABC' },
  ];
  const club = { id: 7, clubcode: 'PUB7', name: 'Pub Club', description: '', ownerid: OWNER, clubxp: 1000, clublevel: 3, badge: 'S',
    settings: JSON.stringify({ rake: 0, maxMembers: 100, isPrivate: true, requireApproval: !!opts.requireApproval }) };
  const invitations: any[] = [];
  const grants: any[] = [];
  const stats = new Map<string, any>();
  const statements: string[] = [];
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      statements.push(q);
      const res = (rows: any[], rowCount = rows.length) => ({ rows, rowCount });
      if (/^SELECT \* FROM clubs WHERE id = \$1$/.test(q)) return res(Number(params[0]) === 7 ? [{ ...club }] : []);
      if (/^SELECT role FROM club_members WHERE clubId = \$1 AND userId = \$2 AND status = \$3$/.test(q)) {
        return res(members.filter((m) => m.clubid === Number(params[0]) && m.userid === Number(params[1]) && m.status === params[2]).map((m) => ({ role: m.role })));
      }
      if (/^SELECT display_name FROM users WHERE id = \$1$/.test(q)) { const u = users.get(Number(params[0])); return res(u ? [{ display_name: u.display_name }] : []); }
      if (/^SELECT id, display_name FROM users WHERE .* AND LOWER\(TRIM\(display_name\)\) = LOWER\(\$1\) ORDER BY id LIMIT \$2$/.test(q)) {
        return res([...users.values()].filter((u) => u.listable && u.display_name.trim().toLowerCase() === String(params[0]).toLowerCase())
          .slice(0, Number(params[1])).map((u) => ({ id: u.id, display_name: u.display_name })));
      }
      if (/FROM users WHERE LOWER\(username\)/.test(q)) throw new Error('invite must never look up users.username');
      if (/^SELECT id FROM club_invitations WHERE clubId = \$1 AND invited_user_id = \$2 AND status = \$3$/.test(q)) {
        return res(invitations.filter((i) => i.clubid === Number(params[0]) && i.invited_user_id === Number(params[1]) && i.status === params[2]).map((i) => ({ id: i.id })));
      }
      if (/^INSERT INTO club_invitations/.test(q)) {
        const [clubid, clubname, inviterid, invitername, invitedusername, status, invited_user_id] = params;
        invitations.push({ id: invitations.length + 1, clubid, clubname, inviterid, invitername, invitedusername, status, invited_user_id });
        return res([{ id: invitations.length }]);
      }
      if (/^SELECT cm\.clubId, cm\.userId as referrerId FROM club_members cm WHERE cm\.referral_code = \$1$/.test(q)) {
        return res(members.filter((m) => m.referral_code === params[0]).map((m) => ({ clubid: m.clubid, referrerid: m.userid })));
      }
      if (/^SELECT COUNT\(\*\)::int as cnt FROM club_members WHERE clubId = \$1 AND status = \$2$/.test(q)) {
        return res([{ cnt: members.filter((m) => m.clubid === Number(params[0]) && m.status === params[1]).length }]);
      }
      if (/^INSERT INTO club_members \(clubId, userId, role, status, referred_by\) VALUES/.test(q)) {
        const [clubid, userid, role, status, referred_by] = params;
        if (members.some((m) => m.clubid === clubid && m.userid === userid)) throw new Error('duplicate key value violates unique constraint');
        members.push({ clubid, userid, role, status, referred_by });
        return res([]);
      }
      if (/^INSERT INTO referral_reward_grants/.test(q)) {
        const [refereeid, referrerid, clubid] = params;
        if (grants.some((g) => g.refereeid === refereeid)) return res([]);
        grants.push({ refereeid, referrerid, clubid });
        return res([{ refereeid }]);
      }
      if (/^SELECT badge, clubXp, clubLevel FROM clubs WHERE id = \$1$/.test(q)) return res([{ badge: club.badge, clubxp: club.clubxp, clublevel: club.clublevel }]);
      if (/^UPDATE club_members SET status = \$1 WHERE clubId = \$2 AND userId = \$3 AND status = \$4 RETURNING referred_by$/.test(q)) {
        const hit = members.filter((m) => m.clubid === Number(params[1]) && m.userid === Number(params[2]) && m.status === params[3]);
        for (const m of hit) m.status = params[0];
        return res(hit.map((m) => ({ referred_by: m.referred_by ?? null })));
      }
      // ps-rest-7 — the atomic statements (Postgres serializes them; this stand-in applies them in order).
      if (/^INSERT INTO club_stats .* ON CONFLICT \(clubId, userId\) DO UPDATE SET/.test(q)) {
        const [clubid, userid, username, hp, cw, cl, bp, tw] = params;
        const k = `${clubid}:${userid}`;
        const e = stats.get(k);
        if (!e) stats.set(k, { username, handsplayed: hp, chipswon: cw, chipslost: cl, biggestpot: bp, tournamentswon: tw });
        else Object.assign(e, { username, handsplayed: e.handsplayed + hp, chipswon: e.chipswon + cw, chipslost: e.chipslost + cl, biggestpot: Math.max(e.biggestpot, bp), tournamentswon: e.tournamentswon + tw });
        return res([]);
      }
      if (/^UPDATE clubs SET clubXp = COALESCE\(clubXp, 0\) \+ \$1 WHERE id = \$2 RETURNING clubXp, clubLevel$/.test(q)) {
        club.clubxp += Number(params[0]);
        return res([{ clubxp: club.clubxp, clublevel: club.clublevel }]);
      }
      if (/^UPDATE clubs SET clubLevel = \$1 WHERE id = \$2 AND COALESCE\(clubLevel, 1\) < \$1 RETURNING clubLevel$/.test(q)) {
        if (club.clublevel >= Number(params[0])) return res([]);
        club.clublevel = Number(params[0]);
        return res([{ clublevel: club.clublevel }]);
      }
      throw new Error(`clubWorld: unhandled SQL: ${q.slice(0, 140)}`);
    },
  };
  mockDb.current = { pool };
  return { users, members, club, invitations, grants, stats, statements };
}

describe('ps-rest-4 — a club invite finds the PUBLIC name, never the login key', () => {
  it('the name players see ("mike r.") resolves to its one listable row; the invite stores the resolved name and id', async () => {
    const w = clubWorld();
    const r = await clubs.inviteToClub(7, OWNER, 'Jamie T.', ' mike r. ');
    expect(r).toMatchObject({ success: true, invitation: { invitedUsername: 'Mike R.' } });
    expect(w.invitations).toEqual([expect.objectContaining({ invited_user_id: OUTSIDER, invitedusername: 'Mike R.' })]);
    // A second invite to the same account is refused by its id (whatever was typed).
    expect(await clubs.inviteToClub(7, OWNER, 'Jamie T.', 'MIKE R.')).toEqual({ success: false, error: 'An invitation is already pending for this user' });
  });

  it('a phone number (a login key) and a name two accounts share both answer "User not found" — no account is revealed', async () => {
    const w = clubWorld();
    expect(await clubs.inviteToClub(7, OWNER, 'Jamie T.', '3035550100')).toEqual({ success: false, error: 'User not found' });
    w.users.set(11, { id: 11, username: 'm:dup', display_name: 'Mike R.', listable: true });
    expect(await clubs.inviteToClub(7, OWNER, 'Jamie T.', 'Mike R.')).toEqual({ success: false, error: 'User not found' });
    // An unlisted row (banned / admin / tombstone) is never matched.
    w.users.delete(11);
    w.users.get(OUTSIDER)!.listable = false;
    expect(await clubs.inviteToClub(7, OWNER, 'Jamie T.', 'Mike R.')).toEqual({ success: false, error: 'User not found' });
    expect(w.invitations).toEqual([]);
    expect(w.statements.some((s) => /LOWER\(username\)/.test(s))).toBe(false);
  });

  it('a member (not owner / manager) still cannot invite', async () => {
    clubWorld();
    expect(await clubs.inviteToClub(7, MEMBER, 'Riley P.', 'Mike R.')).toEqual({ success: false, error: 'Only owners and managers can invite players' });
  });
});

describe('ps-rest-6 — a referral join honors Require Approval', () => {
  it('approval required: the outsider is PENDING, no reward is granted; approval then grants it once', async () => {
    const w = clubWorld({ requireApproval: true });
    const r = await clubs.joinByReferral('REF-7-3-ABC', OUTSIDER);
    expect(r).toMatchObject({ success: true, status: 'pending', rewardAmount: 0, bonusChips: 0 });
    expect(w.members.find((m) => m.userid === OUTSIDER)).toMatchObject({ status: 'pending', referred_by: MEMBER });
    expect(w.grants).toEqual([]);
    const a = await clubs.approveMember(OWNER, 7, OUTSIDER);
    expect(a).toEqual({ success: true, referrerUserId: MEMBER, refereeUserId: OUTSIDER, rewardAmount: 500 });
    expect(w.grants).toEqual([{ refereeid: OUTSIDER, referrerid: MEMBER, clubid: 7 }]);
    expect(w.members.find((m) => m.userid === OUTSIDER)!.status).toBe('active');
  });

  it('no approval required: active at once with the 500 reward to each side (unchanged); an approval with no referrer grants nothing', async () => {
    const w = clubWorld();
    expect(await clubs.joinByReferral('REF-7-3-ABC', OUTSIDER)).toMatchObject({ success: true, status: 'active', rewardAmount: 500, referrerUserId: MEMBER, refereeUserId: OUTSIDER });
    expect(w.members.find((m) => m.userid === OUTSIDER)!.status).toBe('active');
    w.members.push({ clubid: 7, userid: 10, role: 'member', status: 'pending', referred_by: null });
    expect(await clubs.approveMember(MANAGER, 7, 10)).toEqual({ success: true });
    expect(w.grants).toHaveLength(1);
  });
});

describe('ps-rest-7 — club stats and club XP never lose a concurrent update', () => {
  it('club stats: one INSERT ... ON CONFLICT DO UPDATE (no read-modify-write); ten at once all count', async () => {
    const w = clubWorld();
    await Promise.all(Array.from({ length: 10 }, (_, i) => clubs.updateClubStats(7, MEMBER, { handsPlayed: 1, chipsWon: i, biggestPot: 100 * i })));
    expect(w.stats.get(`7:${MEMBER}`)).toMatchObject({ handsplayed: 10, chipswon: 45, biggestpot: 900, username: 'Riley P.' });
    expect(w.statements.some((s) => /^SELECT \* FROM club_stats/.test(s))).toBe(false);
  });

  it('club XP: an additive UPDATE ... RETURNING; the level only rises, and only one call reports the level-up', async () => {
    const w = clubWorld();
    const before = w.club.clubxp;
    const results = await Promise.all(Array.from({ length: 20 }, () => clubs.addClubXp(7, 3)));
    expect(w.club.clubxp).toBe(before + 60);
    expect(results.every((r: any) => r.success)).toBe(true);
    expect(w.statements.some((s) => /^SELECT clubXp, clubLevel FROM clubs/.test(s))).toBe(false);
    // A big grant crosses thresholds: the level moves up once, never down.
    const lvl = w.club.clublevel;
    const big = await clubs.addClubXp(7, 1_000_000);
    expect(big.leveledUp).toBe(true);
    expect(w.club.clublevel).toBeGreaterThan(lvl);
    const again = await clubs.addClubXp(7, 1);
    expect(again.leveledUp).toBe(false);
  });
});

describe('ps-rest-1 — a scheduled table time typed in Denver is stored as that moment', () => {
  function db() {
    const d = createFakePokerDb({});
    d.clubs.set(7, { id: 7, name: 'Pub Club' });
    d.members.push({ clubid: 7, userid: OWNER, role: 'owner', status: 'active' });
    mockDb.current = d;
    return d;
  }
  const cfg = { name: 'Tuesday Game', smallBlind: 10, bigBlind: 20, minBuyIn: 400, maxBuyIn: 2000 };
  it('7:30 PM in December (MST) is 02:30Z next day; in July (MDT) 01:30Z; a time with a zone is kept', async () => {
    const d = db();
    expect((await clubs.scheduleTable(7, OWNER, cfg, '2026-12-23T19:30', false)).scheduledTable.scheduledTime).toBe('2026-12-24T02:30:00.000Z');
    expect((await clubs.scheduleTable(7, OWNER, cfg, '2026-07-07T19:30', true, 'weekly')).scheduledTable.scheduledTime).toBe('2026-07-08T01:30:00.000Z');
    expect((await clubs.scheduleTable(7, OWNER, cfg, '2026-12-23T19:30:00.000Z', false)).scheduledTable.scheduledTime).toBe('2026-12-23T19:30:00.000Z');
    expect((await clubs.scheduleTable(7, OWNER, cfg, '2026-12-23T19:30:15', false)).scheduledTable.scheduledTime).toBe('2026-12-24T02:30:15.000Z');
    expect([...d.scheduledTables.values()].map((r) => r.scheduledtime)).toEqual([
      '2026-12-24T02:30:00.000Z', '2026-07-08T01:30:00.000Z', '2026-12-23T19:30:00.000Z', '2026-12-24T02:30:15.000Z',
    ]);
  });
});

describe('ps-rest-8 — a registration locks the tournament row before it counts the field', () => {
  it('the FOR UPDATE read comes before the count; the cap and the status are read from the LOCKED row', async () => {
    const d = createFakePokerDb({ [OWNER]: 10_000, [MEMBER]: 10_000, [MANAGER]: 10_000 });
    d.clubs.set(7, { id: 7, name: 'Pub Club' });
    d.members.push({ clubid: 7, userid: OWNER, role: 'owner', status: 'active' }, { clubid: 7, userid: MEMBER, role: 'member', status: 'active' }, { clubid: 7, userid: MANAGER, role: 'manager', status: 'active' });
    mockDb.current = d;
    const made = await clubs.createClubTournament(7, OWNER, { name: 'Friday Freezeout', buyIn: 500, startingChips: 5000, maxPlayers: 2, scheduledAt: '2026-12-26T19:00' });
    const id = made.tournament.id as number;
    expect(await clubs.registerForClubTournament(id, OWNER)).toMatchObject({ success: true, registered: true });
    const at = d.statements.length;
    // The cap shrank after this caller read the row (a manager edit): the LOCKED row decides.
    d.clubTournaments.get(id)!.maxplayers = 1;
    expect(await clubs.registerForClubTournament(id, MEMBER)).toMatchObject({ success: false, code: 'tournament_full' });
    const after = d.statements.slice(at);
    const lock = after.findIndex((s) => /^SELECT status, maxPlayers FROM club_tournaments WHERE id = \$1 FOR UPDATE/.test(s));
    const count = after.findIndex((s) => /^SELECT COUNT\(\*\)::int as cnt FROM club_tournament_registrations/.test(s));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(count);
    expect(d.wallets.get(MEMBER)).toBe(10_000);
    d.clubTournaments.get(id)!.maxplayers = 2;
    expect(await clubs.registerForClubTournament(id, MEMBER)).toMatchObject({ success: true, registered: true, charged: 500 });
    expect(await clubs.registerForClubTournament(id, MANAGER)).toMatchObject({ success: false, code: 'tournament_full' });
    expect(d.wallets.get(MANAGER)).toBe(10_000);
  });
});

// ---------------------------------------------------------------------------
// index.ts socket handlers
// ---------------------------------------------------------------------------

function handlers(scopeExtra: Record<string, unknown>) {
  const REQUIRE = handlerSrc('getClubMessages', '\n  });\n');
  const memberGate = (() => {
    const SRC = require('./helpers/indexSource').SRC as string;
    const at = SRC.indexOf('  const requireClubMember = async (clubId: number)');
    return SRC.slice(at, SRC.indexOf('\n  };\n', at) + 5);
  })();
  const code = `function wire(socket) {\n${memberGate}\n${REQUIRE}\n${handlerSrc('getClubAnnouncements', '\n  });\n')}\n${handlerSrc('getScheduledClubTables', '\n  });\n')}\n${handlerSrc('sendClubMessage', '\n  });\n')}\n${handlerSrc('activateScheduledClubTable', '\n  });\n')}\n}`;
  const emitted: Array<[string, string, any]> = [];
  const roles = new Map<number, string>([[OWNER, 'owner'], [MANAGER, 'manager'], [MEMBER, 'member']]);
  const authSessions = new Map<string, any>();
  const scope: Record<string, unknown> = {
    authSessions,
    getMemberRole: async (_c: number, uid: number) => roles.get(uid) ?? null,
    isClubMember: async (_c: number, uid: number) => roles.has(uid),
    getClubMessages: async () => ({ success: true, messages: [] }),
    getAnnouncements: async () => ({ success: true, announcements: [{ id: 1, message: 'pinned' }] }),
    getScheduledTables: async () => ({ success: true, scheduledTables: [{ id: 4 }] }),
    chatGateFor: () => null, lastChatTime: new Map(),
    seatNameForSocket: (s: any) => s.name,
    io: { to: () => ({ emit() {} }), emit() {} },
    console: { log() {}, warn() {}, error() {} },
    ...scopeExtra,
  };
  const { exports: m, stubbed } = load(code, scope, '{ wire }');
  const mk = (id: string, uid?: number) => {
    const h: Record<string, (d: any) => Promise<void>> = {};
    const s: any = { id, name: `P${uid}`, on: (ev: string, fn: any) => { h[ev] = fn; }, emit: (ev: string, p: any) => emitted.push([id, ev, p]) };
    if (uid !== undefined) authSessions.set(id, { userId: uid, username: `u${uid}` });
    m.wire(s);
    return h;
  };
  return { mk, emitted, stubbed };
}

describe('ps-index-2-1 / ps-rest-2 / ps-rest-3 — club announcements and scheduled tables are for members', () => {
  it('signed out and non-member sockets get an error and NO data; a member gets both lists', async () => {
    const w = handlers({});
    const anon = w.mk('S0');
    const stranger = w.mk('S9', OUTSIDER);
    const member = w.mk('S3', MEMBER);
    for (const h of [anon, stranger, member]) {
      await h.getClubAnnouncements({ clubId: 7 });
      await h.getScheduledClubTables({ clubId: 7 });
    }
    expect(w.emitted.filter(([sid]) => sid === 'S0').map(([, ev, p]) => [ev, p.message])).toEqual([['error', 'Not authenticated'], ['error', 'Not authenticated']]);
    expect(w.emitted.filter(([sid]) => sid === 'S9').map(([, ev, p]) => [ev, p.message])).toEqual([['error', 'You must be a member of this club'], ['error', 'You must be a member of this club']]);
    expect(w.emitted.filter(([sid]) => sid === 'S3').map(([, ev]) => ev)).toEqual(['clubAnnouncements', 'scheduledClubTables']);
  });
});

describe('ps-index-2-2 — announcements are for owners / managers; a client cannot post a system line', () => {
  it('a member\'s "announcement" is an ordinary chat line (not pinned, no activity); his "system" line is chat too; a manager\'s long announcement is capped at 500 in both places', async () => {
    const sent: any[] = [];
    const activity: any[] = [];
    const w = handlers({
      sendClubMessage: async (clubId: number, uid: number, name: string, text: string, type: string) => { sent.push({ uid, text, type }); return { success: true, message: { id: sent.length, type } }; },
      addActivity: async (_c: number, kind: string, d: any) => { activity.push({ kind, d }); },
    });
    const member = w.mk('S3', MEMBER);
    await member.sendClubMessage({ clubId: 7, message: 'Club closing - join another', type: 'announcement' });
    expect(sent).toEqual([{ uid: MEMBER, text: 'Club closing - join another', type: 'chat' }]);
    expect(activity).toEqual([]);
    expect(w.emitted.filter(([sid, ev]) => sid === 'S3' && ev === 'error')).toEqual([]);
    await new Promise((r) => setTimeout(r, 850));   // the 800 ms chat spacing
    await member.sendClubMessage({ clubId: 7, message: 'Mike R. joined the club', type: 'system' });
    expect(sent[1]).toEqual({ uid: MEMBER, text: 'Mike R. joined the club', type: 'chat' });
    const manager = w.mk('S2', MANAGER);
    await manager.sendClubMessage({ clubId: 7, message: 'x'.repeat(2000), type: 'announcement' });
    expect(sent[2]).toEqual({ uid: MANAGER, text: 'x'.repeat(500), type: 'announcement' });
    expect(activity).toEqual([{ kind: 'announcement', d: { username: 'P2', message: 'x'.repeat(500) } }]);
    await flush();
  });
});

describe('ps-rest-5 — a manual Activate keeps a recurring series going', () => {
  it('after the table opens, rescheduleRecurring(id) runs (it skips a non-recurring row itself); a failed open queues nothing', async () => {
    const rescheduled: number[] = [];
    let made: string | null = 'T1';
    const w = handlers({
      activateScheduledTable: async () => ({ success: true, tableConfig: { name: 'Tuesday' }, clubId: 7 }),
      createTableFromScheduledConfig: async (_row: any, _cfg: any, out: any) => { if (!made) out.reason = 'retry'; return made; },
      rescheduleRecurring: async (id: number) => { rescheduled.push(id); },
    });
    const mgr = w.mk('S2', MANAGER);
    await mgr.activateScheduledClubTable({ id: 41, clubId: 7 });
    expect(rescheduled).toEqual([41]);
    expect(w.emitted.filter(([sid]) => sid === 'S2').map(([, ev]) => ev)).toEqual(['scheduledClubTableActivated']);
    made = null;
    await mgr.activateScheduledClubTable({ id: 42, clubId: 7 });
    expect(rescheduled).toEqual([41]);
  });
});

describe('crons-gap-3 — a recurring club table keeps its Denver wall time across DST', () => {
  /** rescheduleRecurring on one row, with Date.now() pinned at `nowIso`; returns the next row's scheduledTime. */
  async function nextOf(scheduledtime: string, pattern: 'daily' | 'weekly', nowIso: string): Promise<string[]> {
    const d = createFakePokerDb({});
    mockDb.current = d;
    d.scheduledTables.set(900, {
      id: 900, clubid: 7, tableconfig: '{"name":"Tuesday Game"}', scheduledtime, recurring: 1, recurrencepattern: pattern,
      status: 'active', createdby: OWNER, clubtableid: 12,
    });
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(nowIso));
    try { await clubs.rescheduleRecurring(900); } finally { now.mockRestore(); }
    const made = [...d.scheduledTables.values()].filter((r) => r.id !== 900);
    for (const r of made) expect(r).toMatchObject({ clubid: 7, recurring: 1, recurrencepattern: pattern, status: 'scheduled', clubtableid: 12 });
    return made.map((r) => r.scheduledtime);
  }

  it('weekly Wed 7:30 PM MST (3-10) -> Wed 3-17 7:30 PM MDT (01:30Z), not 8:30 PM (the old 7 x 24 h step)', async () => {
    expect(await nextOf('2027-03-11T02:30:00.000Z', 'weekly', '2027-03-11T02:31:00.000Z')).toEqual(['2027-03-18T01:30:00.000Z']);
  });

  it('daily Sat 10-31 7:30 PM MDT -> Sun 11-01 7:30 PM MST (02:30Z), not 6:30 PM', async () => {
    expect(await nextOf('2026-11-01T01:30:00.000Z', 'daily', '2026-11-01T01:31:00.000Z')).toEqual(['2026-11-02T02:30:00.000Z']);
  });

  it('a backlog walks past now to the first FUTURE occurrence, at the same Denver wall time', async () => {
    // Tuesdays 7:30 PM from 1-5-2027 (MST); now is Wed 3-31 6 PM MDT: Tue 3-30 has passed -> Tue 4-6 7:30 PM MDT.
    expect(await nextOf('2027-01-06T02:30:00.000Z', 'weekly', '2027-04-01T00:00:00.000Z')).toEqual(['2027-04-07T01:30:00.000Z']);
    // Daily, years behind: still the next 7:30 PM Denver after now.
    expect(await nextOf('2023-06-01T01:30:00.000Z', 'daily', '2026-12-23T10:00:00.000Z')).toEqual(['2026-12-24T02:30:00.000Z']);
  });

  it('no DST change in between: the same answer as before; the seconds of the typed time are kept', async () => {
    expect(await nextOf('2026-12-24T02:30:15.000Z', 'daily', '2026-12-24T02:31:00.000Z')).toEqual(['2026-12-25T02:30:15.000Z']);
    expect(await nextOf('2026-07-08T01:30:00.000Z', 'weekly', '2026-07-08T01:31:00.000Z')).toEqual(['2026-07-15T01:30:00.000Z']);
  });

  it('a non-recurring row queues nothing', async () => {
    const d = createFakePokerDb({});
    mockDb.current = d;
    d.scheduledTables.set(901, {
      id: 901, clubid: 7, tableconfig: '{}', scheduledtime: '2027-03-11T02:30:00.000Z', recurring: 0, recurrencepattern: null,
      status: 'active', createdby: OWNER, clubtableid: null,
    });
    await clubs.rescheduleRecurring(901);
    expect(d.scheduledTables.size).toBe(1);
  });
});
