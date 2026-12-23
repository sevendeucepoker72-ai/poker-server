/**
 * Platform sweep 2 (2026-12-22, group ps) — the AI post-hand coach (coachHand).
 *
 *  ps-index-2-3  the 1-per-10-s limit is per ACCOUNT across sockets (it was per connection:
 *                a second tab or a reconnect spent another paid model call at once).
 *  ps-index-2-4  a provider error is logged (status / type only); the player gets the existing
 *                'Coach error' text, never the provider's message.
 *
 * The REAL handler (sliced + transpiled) with a fake Anthropic client. Names are invented.
 */
import { SRC, slice, handlerSrc, load, flush } from './helpers/indexSource';

const MODULE_LIMIT = slice('const coachLastRequest = new Map<number, number>();', '\n');
const HAND = { handHistory: { players: [{ name: 'Jamie T.', actions: ['call', 'check'] }], communityCards: [], winners: [] }, playerName: 'Jamie T.' };

function world(create: () => Promise<any>) {
  const created: string[] = [];
  const emitted: Array<[string, string, any]> = [];
  const logs: string[] = [];
  const authSessions = new Map<string, any>();
  class Anthropic { messages = { create: async () => { created.push('create'); return create(); } }; }
  const code = `${MODULE_LIMIT}\nfunction wire(socket) {\n${handlerSrc('coachHand', '\n  });\n')}\n}`;
  const { exports: m, stubbed } = load(code, {
    authSessions, socketAtQualifierTable: () => null, Anthropic,
    process: { env: { ANTHROPIC_API_KEY: 'k' } },
    console: { log() {}, warn() {}, error: (l: unknown) => logs.push(String(l)) },
  }, '{ wire, coachLastRequest }');
  const mk = (id: string, userId: number) => {
    const handlers: Record<string, (d: any) => Promise<void>> = {};
    authSessions.set(id, { userId, username: `u${userId}` });
    m.wire({ id, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, p: any) => emitted.push([id, ev, p]) });
    return handlers;
  };
  return { m, mk, created, emitted, logs, stubbed };
}

describe('ps-index-2-3 — the coach limit is per account, across sockets', () => {
  it('two sockets of the same account within 10 s: ONE model call; the second gets the existing wait text', async () => {
    const w = world(async () => ({ content: [{ type: 'text', text: '{"score":7,"summary":"ok","decisions":[],"keyLesson":"x"}' }] }));
    const tab1 = w.mk('S1', 7);
    const tab2 = w.mk('S2', 7);
    await tab1.coachHand(HAND);
    await tab2.coachHand(HAND);
    await flush();
    expect(w.created).toEqual(['create']);
    expect(w.emitted.map(([sid, , p]) => [sid, p.success === true ? 'analysis' : p.error])).toEqual([
      ['S1', 'analysis'], ['S2', 'Please wait a moment before requesting another analysis'],
    ]);
    // Another account is not held back by it.
    await w.mk('S3', 8).coachHand(HAND);
    expect(w.created).toHaveLength(2);
    expect([...w.stubbed]).toEqual([]);
  });

  it('wiring: one module-level map, none inside the connection handler', () => {
    const conn = SRC.indexOf("io.on('connection', (socket: Socket) => {");
    expect(SRC.indexOf('const coachLastRequest = new Map<number, number>();')).toBeLessThan(conn);
    expect(SRC.split('const coachLastRequest = new Map').length).toBe(2);
  });
});

describe('ps-index-2-4 — a coach failure never sends the provider\'s error text', () => {
  it('messages.create rejects with a billing message: the player gets "Coach error"; the log has status / type only', async () => {
    const w = world(async () => {
      throw Object.assign(new Error('400 {"type":"error","error":{"message":"Your credit balance is too low"}}'), { status: 400, error: { type: 'invalid_request_error' } });
    });
    await w.mk('S1', 7).coachHand(HAND);
    expect(w.emitted).toEqual([['S1', 'coachResult', { error: 'Coach error' }]]);
    expect(w.logs).toHaveLength(1);
    expect(JSON.parse(w.logs[0].slice('[coach] '.length))).toEqual({ event: 'coach_analysis_failed', status: 400, type: 'invalid_request_error' });
    expect(w.logs[0]).not.toContain('credit');
  });
});
