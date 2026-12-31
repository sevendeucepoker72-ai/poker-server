/**
 * Platform sweep 2 (2026-12-22, group ps) — x-p3d-game-gap-1 (the poker-server half of
 * p3d-game-gap-1). In multi-table mode the emote / reaction always went to the socket's
 * MAIN seat's table, whatever table was on screen. 'emote' and 'tableReaction' now
 * resolve the seat at the table the client names (seatSessionFor: no tableId = the main
 * seat, as before) and stamp tableId on the frame, so the client can drop another
 * table's frame. Rate limits stay per socket.
 *
 * The REAL handler text of src/index.ts (sliced + transpiled). Names and ids are invented.
 */
import { handlerSrc, load, SEAT_SESSION_FOR_SRC } from './helpers/indexSource';

function world() {
  const playerSessions = new Map<string, any>([
    ['S1', { socketId: 'S1', tableId: 'A', seatIndex: 2, playerName: 'Jamie T.', playerId: 'player-1' }],
  ]);
  const multiTableSessions = new Map<string, any[]>([
    ['S1', [{ socketId: 'S1', tableId: 'B', seatIndex: 5, playerName: 'Jamie T.', playerId: 'player-2' }]],
  ]);
  const sent: Array<{ room: string; ev: string; data: any }> = [];
  const own: Array<[string, any]> = [];
  const lastEmoteTime = new Map<string, number>();
  const lastReactionTime = new Map<string, number>();
  const seen: Array<[string, number]> = [];                     // 2026-12-31 — the Online League's sign of him (awayStreakSeenAt)
  const scope: Record<string, unknown> = {
    awayStreakSeenAt: (tableId: string, seatIndex: number) => { seen.push([tableId, seatIndex]); },
    playerSessions, multiTableSessions, lastEmoteTime, lastReactionTime,
    authSessions: new Map([['S1', { userId: 41 }]]),
    progressionManager: { canUseEmote: (_uid: number, id: string) => id !== 'crown' },
    FREE_EMOTES: ['gg'],
    seatNameForSocket: (_s: unknown, n: string) => n,
    io: { to: (room: string) => ({ emit: (ev: string, data: any) => { sent.push({ room, ev, data }); } }) },
  };
  const code = `function wire(socket) {\n${SEAT_SESSION_FOR_SRC}\n${handlerSrc('emote', '\n  });\n')}\n${handlerSrc('tableReaction', '\n  });\n')}\n}`;
  const { exports: m, stubbed } = load(code, scope, '{ wire }');
  const handlers: Record<string, (d: any) => Promise<void>> = {};
  m.wire({ id: 'S1', on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => { own.push([ev, d]); } });
  return { handlers, sent, own, stubbed, seen, lastEmoteTime, lastReactionTime };
}

describe('x-p3d-game-gap-1 — an emote / reaction goes to the table the client names', () => {
  it('emote naming table B (an extra seat): room B only, seat 5, tableId B', async () => {
    const w = world();
    await w.handlers.emote({ emoteId: 'gg', tableId: 'B' });
    expect(w.sent).toEqual([{ room: 'table:B', ev: 'emote', data: { seatIndex: 5, emoteId: 'gg', playerName: 'Jamie T.', tableId: 'B' } }]);
    expect([...w.stubbed]).toEqual([]);
    expect(w.seen).toEqual([['B', 5]]);                         // the sign of him is at that table too
  });

  it('emote with no tableId (an older client): the main seat\'s table, as before (+ tableId on the frame)', async () => {
    const w = world();
    await w.handlers.emote({ emoteId: 'gg' });
    expect(w.sent).toEqual([{ room: 'table:A', ev: 'emote', data: { seatIndex: 2, emoteId: 'gg', playerName: 'Jamie T.', tableId: 'A' } }]);
  });

  it('a table he holds no seat at: nothing is sent, nothing said; a locked emote is still refused', async () => {
    const w = world();
    await w.handlers.emote({ emoteId: 'gg', tableId: 'C' });
    await w.handlers.tableReaction({ reactionId: 'clap', tableId: 'C' });
    expect(w.sent).toEqual([]);
    expect(w.own).toEqual([]);
    await w.handlers.emote({ emoteId: 'crown', tableId: 'B' });
    expect(w.sent).toEqual([]);
    expect(w.own).toEqual([['emoteRefused', { emoteId: 'crown', code: 'emote_locked' }]]);
  });

  it('tableReaction naming B: room B, seat 5, tableId B; none named: room A, seat 2', async () => {
    const w = world();
    await w.handlers.tableReaction({ reactionId: 'clap', tableId: 'B' });
    w.lastReactionTime.clear();
    await w.handlers.tableReaction({ reactionId: 'clap' });
    expect(w.sent).toEqual([
      { room: 'table:B', ev: 'tableReaction', data: { seatIndex: 5, reactionId: 'clap', playerName: 'Jamie T.', tableId: 'B' } },
      { room: 'table:A', ev: 'tableReaction', data: { seatIndex: 2, reactionId: 'clap', playerName: 'Jamie T.', tableId: 'A' } },
    ]);
  });

  it('the rate limits stay per socket (one table\'s emote holds the other\'s)', async () => {
    const w = world();
    await w.handlers.emote({ emoteId: 'gg', tableId: 'B' });
    await w.handlers.emote({ emoteId: 'gg', tableId: 'A' });
    await w.handlers.tableReaction({ reactionId: 'clap', tableId: 'A' });
    await w.handlers.tableReaction({ reactionId: 'clap', tableId: 'B' });
    expect(w.sent.map((s) => `${s.ev}:${s.room}`)).toEqual(['emote:table:B', 'tableReaction:table:A']);
  });
});
