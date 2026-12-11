/**
 * 2026-12-11 (player discipline step 7, P7-SPEC section 6 + Tests) — the index.ts wiring of
 * "Report a player" (tests/helpers/indexSource pattern: the REAL src/index.ts source):
 *   - the chat ring push (guarded by `typeof chatMsg.message === 'string'`) is the statement
 *     right before the chatMessage broadcast, after every gate;
 *   - getReportConfig / reportPlayer are registered and answer the event AND the ack, driven
 *     end to end through the real module-level block (ring, limits, conduct sections, relay)
 *     and the real per-socket block (seatSessionFor, seatAccountsOfTable, handRecordKindOf);
 *   - TableManager.removeTable listeners fire once per actually-deleted table, and a throwing
 *     listener stops neither the others nor the delete; the ring is cleared through it;
 *   - the deckCommitment emit is untouched (the card leak is an open owner decision).
 * Names and ids are invented.
 */
import fs from 'fs';
import path from 'path';
import { SRC, slice, fnSrc, handlerSrc, load, flush, SEAT_SESSION_FOR_SRC } from './helpers/indexSource';
import { TableManager } from '../src/game/TableManager';
import { TableChatRing } from '../src/social/tableChatRing';
import {
  createReportPlayer, createReportConfig, createConductSections, createMasterRelay, createStoredTogether, createRollingCounter,
  onlineReportsEnabled, REPORT_RETRY, REPORT_TEXT_MAX, REPORT_THANKS, REPORT_OFF, REPORT_NOT_TOGETHER, DEFAULT_MASTER_API_URL,
} from '../src/social/reportPlayer';
import { createWindowRateLimiter } from '../src/auth/rateLimit';
import { normalizeRequestId } from '../src/auth/loginIdentity';

const REPORTER_LOCAL = 1414;
const SUBJECT_LOCAL = 2718;
const BYSTANDER_LOCAL = 1732;
const REPORTER_MASTER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SUBJECT_MASTER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const BYSTANDER_MASTER = 'cccccccc-3333-4333-8333-cccccccccccc';
const SUBJECT_PID = 'p0123456789abcde';
const MASTER = 'https://master.example.test/poker-api';

const MODULE_BLOCK = slice('// ===== Player reports: chat ring + limits (discipline step 7, 2026-12-11) =====', '// ===== end player reports (module) =====\n');
const SOCKET_BLOCK = slice('  // ========== Player reports (discipline step 7, 2026-12-11) ==========', '  // ========== end player reports ==========\n');
const CHAT = handlerSrc('chatMessage', '\n  });\n');
const strip = (src: string): string => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');

const CONDUCT_BODY = {
  success: true,
  data: {
    version: 1, title: 'Code of Conduct',
    rules: [
      { code: '1.1', section: '1', heading: 'Accounts', item: 'One account per person.', serious: true },
      { code: '2.1', section: '2', heading: 'Respect', item: 'No abuse.', serious: true },
      { code: '3.1', section: '3', heading: 'Etiquette', item: 'Act in turn.', serious: false },
      { code: '4.1', section: '4', heading: 'Fair play', item: 'No collusion.', serious: true },
      { code: '5.1', section: '5', heading: 'Chat', item: 'Keep chat clean.', serious: false },
      { code: '6.1', section: '6', heading: 'The venue', item: 'Respect bar staff.', serious: false },
    ],
  },
};
const ONLINE_SECTIONS = [
  { code: '1', heading: 'Accounts' }, { code: '2', heading: 'Respect' }, { code: '3', heading: 'Etiquette' },
  { code: '4', heading: 'Fair play' }, { code: '5', heading: 'Chat' },
];

describe('source wiring (src/index.ts)', () => {
  it('the ring push, guarded by typeof chatMsg.message === "string", is the statement right before the chatMessage broadcast', () => {
    const body = strip(CHAT);
    const emit = "io.to(`table:${session.tableId}`).emit('chatMessage', chatMsg);";
    const emitAt = body.indexOf(emit);
    expect(emitAt).toBeGreaterThan(0);
    expect(body.split(emit).length - 1).toBe(1);
    const before = body.slice(0, emitAt).trimEnd();
    const lastTry = before.lastIndexOf('try {');
    expect(before.slice(lastTry).replace(/\s+/g, ' ')).toBe(
      "try { const ringUserId = authSessions.get(socket.id)?.userId; if (ringUserId && typeof chatMsg.message === 'string') tableChatRing.push(session.tableId, ringUserId, chatMsg.message); } catch { }",
    );
    // ... and after every gate: the session, the chat restriction, the length gate and the 1.5 s limit.
    const pushAt = body.indexOf('tableChatRing.push(');
    for (const gate of ['if (!session) return;', 'chatGateFor(socket)', 'data.message.length > 200', 'lastChatTime.set(socket.id, now);', 'const chatMsg = {']) {
      const at = body.indexOf(gate);
      expect({ gate, found: at >= 0, beforePush: at < pushAt }).toEqual({ gate, found: true, beforePush: true });
    }
    expect(SRC.split('tableChatRing.push(').length - 1).toBe(1);
  });

  it('the module block: one ring, the 3-a-minute burst limiter, the daily counter, the removal listener, an unref\'d 5-minute prune', () => {
    const b = strip(MODULE_BLOCK);
    expect(b).toContain('const tableChatRing = new TableChatRing();');
    expect(b).toContain('const reportBurstLimiter = createWindowRateLimiter(3, 60_000);');
    expect(b).toContain('const reportDailyCounter = createRollingCounter();');
    expect(b).toContain('tableManager.onTableRemoved((id) => tableChatRing.clearTable(id));');
    expect(b.replace(/\s+/g, ' ')).toContain('setInterval(() => { try { tableChatRing.prune(); } catch { } }, 5 * 60_000).unref();');
    expect(SRC.split('new TableChatRing(').length - 1).toBe(1);
    // It sits OUTSIDE the publicNames.test.ts slice ('// ========== Public names ...' onward).
    expect(SRC.indexOf(MODULE_BLOCK)).toBeLessThan(SRC.indexOf('// ========== Public names (R1 2026-10-11'));
  });

  it('both socket handlers are registered (each answers its event AND the ack); the client-facing frames are reportConfigResult / reportPlayerResult', () => {
    const cfg = strip(handlerSrc('getReportConfig', '\n  });\n'));
    const rep = strip(handlerSrc('reportPlayer', '\n  });\n'));
    expect(cfg).toContain("answerReportFrame('reportConfigResult', frame, rid, ack);");
    expect(rep).toContain("answerReportFrame('reportPlayerResult', result, rid, ack);");
    expect(SRC.split("socket.on('getReportConfig'").length - 1).toBe(1);
    expect(SRC.split("socket.on('reportPlayer'").length - 1).toBe(1);
    const answer = strip(SOCKET_BLOCK);
    expect(answer.replace(/\s+/g, ' ')).toContain('socket.emit(event, frame); if (typeof ack === \'function\') {');
  });

  it('every tableManager.removeTable call site stays, and TableManager deletes a table ONLY inside removeTable (so the listener sees every removal)', () => {
    expect((SRC.match(/tableManager\.removeTable\(/g) || []).length).toBeGreaterThanOrEqual(7);
    const tm = fs.readFileSync(path.join(__dirname, '..', 'src', 'game', 'TableManager.ts'), 'utf8');
    expect(tm.split('this.tables.delete(').length - 1).toBe(1);
    const remove = tm.slice(tm.indexOf('  removeTable(tableId: string): boolean {'));
    expect(remove.slice(0, remove.indexOf('\n  }\n'))).toContain('const removed = this.tables.delete(tableId);');
    expect(strip(MODULE_BLOCK + SOCKET_BLOCK)).not.toContain('removeTable(');
  });

  it('the deckCommitment emit is untouched (open owner decision), and no step-7 code mentions it', () => {
    const line = "io.to(`table:${tableId}`).emit('deckCommitment', { ...c, ...seedHeldFieldsFor(tableId), committedAt: Date.now(), tableId });";
    expect(SRC.split(line).length - 1).toBe(1);
    expect(SRC).toContain("table.on('deckCommitment', (c: { hash: string; handNumber: number }) => {");
    for (const f of ['tableChatRing.ts', 'reportPlayer.ts']) {
      expect(fs.readFileSync(path.join(__dirname, '..', 'src', 'social', f), 'utf8')).not.toMatch(/deckCommitment/i);
    }
    expect(MODULE_BLOCK + SOCKET_BLOCK + CHAT).not.toMatch(/deckCommitment/i);
  });

  it('the step-7 modules never send anything to the reported player (no emit / io / notify in them) and never log text', () => {
    for (const f of ['tableChatRing.ts', 'reportPlayer.ts']) {
      const src = strip(fs.readFileSync(path.join(__dirname, '..', 'src', 'social', f), 'utf8'));
      expect(src).not.toMatch(/\bio\.|\.emit\(|notifyPlayer|\bsms\b|twilio/i);
      expect(src).not.toMatch(/console\./);
    }
  });
});

describe('TableManager.onTableRemoved', () => {
  it('fires once per ACTUALLY deleted table, with the id; a missing id fires nothing; removeTable returns as before', () => {
    const tm = new TableManager();
    const seen: string[] = [];
    tm.onTableRemoved((id) => seen.push(id));
    const id = tm.createQuickTable('Listener', 6, 25, 50, 1000);
    expect(tm.removeTable(id)).toBe(true);
    expect(tm.removeTable(id)).toBe(false);
    expect(tm.removeTable('no-such-table')).toBe(false);
    expect(seen).toEqual([id]);
    expect(tm.getTable(id)).toBeUndefined();
  });

  it('a throwing listener stops neither the others nor the delete', () => {
    const tm = new TableManager();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const seen: string[] = [];
      tm.onTableRemoved(() => { throw new Error('listener broke'); });
      tm.onTableRemoved((id) => seen.push(id));
      const id = tm.createQuickTable('Throwing', 6, 25, 50, 1000);
      expect(tm.removeTable(id)).toBe(true);
      expect(seen).toEqual([id]);
      expect(tm.getTable(id)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('the unsubscribe function stops a listener', () => {
    const tm = new TableManager();
    const seen: string[] = [];
    const off = tm.onTableRemoved((id) => seen.push(id));
    off();
    tm.removeTable(tm.createQuickTable('Off', 6, 25, 50, 1000));
    expect(seen).toEqual([]);
  });
});

describe('end to end through the REAL index.ts blocks', () => {
  const savedEnv = { on: process.env.ONLINE_REPORTS_ENABLED, tok: process.env.INTERNAL_NOTIFY_TOKEN, url: process.env.MASTER_API_URL };
  afterEach(() => {
    for (const [k, v] of [['ONLINE_REPORTS_ENABLED', savedEnv.on], ['INTERNAL_NOTIFY_TOKEN', savedEnv.tok], ['MASTER_API_URL', savedEnv.url]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  function world() {
    process.env.MASTER_API_URL = MASTER;
    process.env.INTERNAL_NOTIFY_TOKEN = 'tok-wiring';
    const tableManager = new TableManager();
    const tableId = tableManager.createQuickTable('Wiring Table', 6, 25, 50, 1000);
    const table = tableManager.getTable(tableId)!;
    expect(table.sitDown(0, 'Rex R.', 1000, 'pid-r', false)).toBe(true);
    expect(table.sitDown(1, 'Sam P.', 1000, 'pid-s', false)).toBe(true);
    const authSessions = new Map<string, any>([
      ['SR', { userId: REPORTER_LOCAL, username: 'u1' }], ['SS', { userId: SUBJECT_LOCAL, username: 'u2' }], ['SB', { userId: BYSTANDER_LOCAL, username: 'u3' }],
    ]);
    const playerSessions = new Map<string, any>([
      ['SR', { socketId: 'SR', tableId, seatIndex: 0, playerName: 'Rex R.', playerId: 'pid-r' }],
      ['SS', { socketId: 'SS', tableId, seatIndex: 1, playerName: 'Sam P.', playerId: 'pid-s' }],
    ]);
    const fetches: Array<{ url: string; init: any }> = [];
    const logs: string[] = [];
    const intervals: Array<{ ms: number; unref: jest.Mock }> = [];
    const room: Array<[string, string, any]> = [];
    const queries: Array<[string, unknown[]]> = [];
    const scope: Record<string, unknown> = {
      TableChatRing, createWindowRateLimiter, createRollingCounter, createConductSections, createReportConfig, createMasterRelay,
      createStoredTogether, createReportPlayer, onlineReportsEnabled, REPORT_RETRY, REPORT_TEXT_MAX, DEFAULT_MASTER_API_URL, normalizeRequestId,
      tableManager, authSessions, playerSessions, multiTableSessions: new Map(), reservedSeats: new Map(),
      setInterval: (fn: () => void, ms: number) => { const unref = jest.fn(); intervals.push({ ms, unref }); void fn; return { unref }; },
      fetch: async (url: string, init: any) => {
        fetches.push({ url, init });
        if (url.endsWith('/conduct/current')) return { status: 200, ok: true, json: async () => CONDUCT_BODY };
        if (url.endsWith('/discipline/reports/internal')) return { status: 202, ok: true, json: async () => ({ success: true, data: { received: true } }) };
        return { status: 404, ok: false, json: async () => ({}) };
      },
      getPool: () => ({ query: async (text: string, params: unknown[]) => { queries.push([text, params]); return { rows: [] }; } }),
      resolveMasterId: async (s: { id: string }) => ({ SR: REPORTER_MASTER, SS: SUBJECT_MASTER, SB: BYSTANDER_MASTER } as Record<string, string>)[s.id] ?? null,
      userIdForPublicId: async (p: string) => (p === SUBJECT_PID ? SUBJECT_LOCAL : null),
      masterIdsFor: async (ids: number[]) => new Map(ids.filter((i) => i === SUBJECT_LOCAL).map((i) => [i, SUBJECT_MASTER] as [number, string])),
      publicNameForUser: async () => 'Sam P.',
      tableKindOf: () => 'cash', tournamentIdOfTable: () => undefined,
      chatGateFor: () => null, emitChatRefusal() {}, lastChatTime: new Map(), progressionManager: { recordAction() {} },
      seatNameForSocket: (_s: unknown, n: string) => n,
      io: { to: (r: string) => ({ emit: (ev: string, d: any) => room.push([r, ev, d]) }) },
      console: { log: (l: string) => logs.push(String(l)), warn() {}, error() {} },
    };
    const code = [
      fnSrc('function seatAccountsOfTable('), fnSrc('function handRecordKindOf('), MODULE_BLOCK,
      `function wire(socket) {\n${SEAT_SESSION_FOR_SRC}\n${CHAT}\n${SOCKET_BLOCK}\n}`,
    ].join('\n');
    const { exports: m, stubbed } = load(code, scope, '{ wire, tableChatRing, reportBurstLimiter, reportDailyCounter }');
    const sockets = new Map<string, { handlers: Record<string, (...a: any[]) => any>; emitted: Array<[string, any]> }>();
    const connect = (id: string) => {
      const s = { id, handlers: {} as Record<string, (...a: any[]) => any>, emitted: [] as Array<[string, any]>,
        on(ev: string, fn: any) { this.handlers[ev] = fn; }, emit(ev: string, d: any) { this.emitted.push([ev, d]); } };
      m.wire(s);
      sockets.set(id, s);
      return s;
    };
    const ask = async (id: string, event: string, data: unknown) => {
      const s = sockets.get(id) || connect(id);
      let acked: any;
      await s.handlers[event](data, (frame: any) => { acked = frame; });
      await flush();
      return { acked, emitted: s.emitted.filter(([e]) => e === `${event === 'getReportConfig' ? 'reportConfigResult' : 'reportPlayerResult'}`).map(([, d]) => d) };
    };
    return { m, stubbed, tableManager, tableId, table, fetches, logs, intervals, room, queries, connect, ask };
  }

  it('module load: ONE 5-minute prune interval, unref\'d; nothing stubbed silently', () => {
    const w = world();
    w.connect('SR');
    expect(w.intervals.map((i) => i.ms)).toEqual([5 * 60_000]);
    expect(w.intervals[0].unref).toHaveBeenCalledTimes(1);
    expect([...w.stubbed]).toEqual([]);
  });

  it('switch off: getReportConfig -> enabled:false (the master is never asked); reportPlayer -> reports_off; both answer the event AND the ack with the requestId', async () => {
    delete process.env.ONLINE_REPORTS_ENABLED;
    const w = world();
    const cfg = await w.ask('SR', 'getReportConfig', { requestId: 'c1' });
    expect(cfg.acked).toEqual({ enabled: false, sections: [], textMax: 1000, requestId: 'c1' });
    expect(cfg.emitted).toEqual([cfg.acked]);
    const rep = await w.ask('SR', 'reportPlayer', { publicId: SUBJECT_PID, tableId: w.tableId, ruleCode: '2', text: 'x', requestId: 'r1' });
    expect(rep.acked).toEqual({ ok: false, code: 'reports_off', message: REPORT_OFF, requestId: 'r1' });
    expect(rep.emitted).toEqual([rep.acked]);
    expect(w.fetches).toEqual([]);
    expect([...w.stubbed]).toEqual([]);
  });

  it('switch on: the config lists sections 1-5; a seated reporter reports a seated player; the relay carries the live facts and ONLY the subject\'s chat line', async () => {
    process.env.ONLINE_REPORTS_ENABLED = '1';
    const w = world();
    w.table.handNumber = 17;
    const cfg = await w.ask('SR', 'getReportConfig', {});
    expect(cfg.acked).toEqual({ enabled: true, sections: ONLINE_SECTIONS, textMax: 1000 });
    expect(w.fetches.map((f) => f.url)).toEqual([`${MASTER}/conduct/current`]);
    // a signed-out socket never sees it on
    expect((await w.ask('GUEST', 'getReportConfig', {})).acked).toEqual({ enabled: false, sections: [], textMax: 1000 });
    // table chat: the subject's line and the reporter's line, through the REAL chatMessage handler
    const ss = w.connect('SS');
    await ss.handlers.chatMessage({ message: 'you are all terrible', tableId: w.tableId });
    await w.ask('SR', 'reportPlayer', { publicId: 'p000000000000fff', tableId: w.tableId, ruleCode: '2', text: 'warm-up' });   // not found, counts on the burst
    const res = await w.ask('SR', 'reportPlayer', { publicId: SUBJECT_PID, tableId: w.tableId, ruleCode: '2', text: '  They insulted everyone.  ', handNumber: 3, tournamentId: 'hint', requestId: 'r2' });
    expect(res.acked).toEqual({ ok: true, message: REPORT_THANKS, requestId: 'r2' });
    const relays = w.fetches.filter((f) => f.url === `${MASTER}/discipline/reports/internal`);
    expect(relays).toHaveLength(1);
    expect(relays[0].init.method).toBe('POST');
    expect(relays[0].init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Internal-Token': 'tok-wiring' });
    const body = JSON.parse(relays[0].init.body);
    expect(body).toEqual({
      reporterMasterId: REPORTER_MASTER,
      subjectMasterId: SUBJECT_MASTER,
      subjectPublicId: SUBJECT_PID,
      subjectName: null,
      ruleCode: '2',
      text: 'They insulted everyone.',
      onlineRef: { tableId: w.tableId, tableKind: 'cash', tournamentId: null, handNumber: 17, handSource: 'live' },
      chat: [{ at: expect.any(String), text: 'you are all terrible' }],
    });
    expect(w.queries).toEqual([]);                          // live: the stored hand read never ran
    expect(w.logs.filter((l) => l.startsWith('[report-player] ')).map((l) => JSON.parse(l.slice(16)).event)).toEqual(['report_refused', 'report_relayed']);
    expect(w.logs.join('\n')).not.toContain('insulted');
  });

  it('a socket not seated at that table and with no stored hand there: not_together (the stored read ran on the pool)', async () => {
    process.env.ONLINE_REPORTS_ENABLED = '1';
    const w = world();
    const res = await w.ask('SB', 'reportPlayer', { publicId: SUBJECT_PID, tableId: w.tableId, ruleCode: '3', text: 'Slow rolled.' });
    expect(res.acked).toEqual({ ok: false, code: 'not_together', message: REPORT_NOT_TOGETHER });
    expect(w.queries).toHaveLength(1);
    expect(w.queries[0][1]).toEqual([BYSTANDER_LOCAL, w.tableId, JSON.stringify([{ publicId: SUBJECT_PID }]), null]);
    expect(w.fetches.filter((f) => f.url.endsWith('/discipline/reports/internal'))).toEqual([]);
  });

  it('a malformed reportPlayer payload never throws out of the handler: it answers', async () => {
    process.env.ONLINE_REPORTS_ENABLED = '1';
    const w = world();
    const res = await w.ask('SR', 'reportPlayer', { publicId: 42 });
    expect(res.acked).toMatchObject({ ok: false, code: 'invalid_body' });
  });

  it('removing a table (the REAL TableManager) clears its chat lines from the ring', async () => {
    const w = world();
    const ss = w.connect('SS');
    await ss.handlers.chatMessage({ message: 'gl all', tableId: w.tableId });
    expect(w.m.tableChatRing.linesOf(w.tableId, SUBJECT_LOCAL, 10).map((l: { text: string }) => l.text)).toEqual(['gl all']);
    expect(w.tableManager.removeTable(w.tableId)).toBe(true);
    expect(w.m.tableChatRing.linesOf(w.tableId, SUBJECT_LOCAL, 10)).toEqual([]);
    expect(w.m.tableChatRing.size()).toBe(0);
  });
});
