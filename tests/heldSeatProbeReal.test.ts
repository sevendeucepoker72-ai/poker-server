/**
 * 2027-01-01 (league audit of five nights, owner: "Fix all") — the question a sign-in
 * asks the connection that still holds its seat (src/index.ts askSeatHolders /
 * closeSilentSeatHolder), against the REAL socket.io server on localhost with the live ping
 * settings. tests/absentSeat.test.ts tests the rules with a fake engine connection; this
 * one proves what those fakes assume about engine.io:
 *   - an extra engine ping reaches the client, a client answers it, and the connection goes
 *     on working as if nothing had happened;
 *   - a phone that changed networks (here: a client whose TCP socket stops reading) looks
 *     connected to the server, answers nothing, and close(true) ends it at once: its
 *     'disconnect' runs in the same moment, not when the other side hangs up;
 *   - what a page writes into the handshake (`auth.previous`, `auth.seated`) is there to read, and so
 *     is its browser's name, also on a connection that is a WebSocket from the start;
 *   - a line that died without a word ends with the reason 'ping timeout', a closed one does not;
 *   - the app's own question to the server is always answered.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { fnSrc, load, slice } from './helpers/indexSource';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebSocket = require('ws');   // engine.io's own dependency: a bare client, so the test decides what it answers

interface Client { ws: any; sid: string; pings: number }

/** A socket.io client by hand: engine handshake, namespace connect; answers pings (as engine.io-client does) unless `mute`. */
function connect(port: number, mute = false, auth?: unknown, browser?: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`, browser ? { headers: { 'User-Agent': browser } } : {});
    const c: Client = { ws, sid: '', pings: 0 };
    ws.on('error', reject);
    ws.on('message', (raw: unknown) => {
      const m = String(raw);
      if (m[0] === '0') { ws.send('40' + (auth ? JSON.stringify(auth) : '')); return; }
      if (m.startsWith('40')) {
        c.sid = JSON.parse(m.slice(2)).sid;
        if (mute) ws._socket.pause();   // the phone is on another network now: nothing arrives any more
        resolve(c);
        return;
      }
      if (m === '2') { c.pings++; ws.send('3'); }
    });
  });
}

describe('the question to the old connection, on real sockets', () => {
  let server: http.Server;
  let io: Server;
  let port = 0;
  const ends: Array<{ sid: string; reason: string; at: number }> = [];
  const said: Array<{ sid: string; what: string }> = [];

  beforeAll(async () => {
    server = http.createServer();
    io = new Server(server, { pingInterval: 20_000, pingTimeout: 45_000 });
    io.on('connection', (s) => {
      s.on('disconnect', (reason) => ends.push({ sid: s.id, reason: String(reason), at: Date.now() }));
      s.on('hello', () => said.push({ sid: s.id, what: 'hello' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>((r) => io.close(() => r())); });

  it('the live settings are the ones this test uses', () => {
    const live = slice('  pingInterval: ', 'pingTimeout: 45_000,');
    expect(live).toContain('pingInterval: 20_000,');
  });

  const USER = 7;
  /** The live code, for `claimer` whose seats are held by `alive` (seat 2) and `silent` (seat 4). */
  function asking(claimer: Client, alive: Client, silent: Client) {
    const scope: Record<string, unknown> = {
      io,
      shutdownFlushActive: () => false,
      authSessions: new Map([claimer, alive, silent].map((c) => [c.sid, { userId: USER, username: 'maya' }])),
      playerSessions: new Map([[alive.sid, { tableId: 't1', seatIndex: 2 }], [silent.sid, { tableId: 't1', seatIndex: 4 }]]),
      console: { log() {}, warn() {}, error() {} },
    };
    const holders = [alive, silent].map((c, i) => ({ socketId: c.sid, tableId: 't1', seatIndex: 2 + 2 * i }));
    scope.pendingSeatClaims = new Map([[USER, { socketId: claimer.sid, until: Date.now() + 130_000, heldBy: holders }]]);
    const { exports: m, stubbed } = load(
      slice('const HELD_SOCKET_PROBE_MS = ', '\nfunction askSeatHolders(').replace(/function askSeatHolders\($/, '')
        + fnSrc('function askSeatHolders(') + fnSrc('function closeSilentSeatHolder('),
      scope, '{ askSeatHolders, heldSocketProbeStats, HELD_SOCKET_PROBE_MS, HELD_SOCKET_PROBE_GRACE_MS }',
    );
    return { m, stubbed, holders };
  }

  it('silent: closed about 3 s after the question; alive: one answered ping, still connected and still talking', async () => {
    const claimer = await connect(port);
    const alive = await connect(port);
    const silent = await connect(port, true);
    const { m, stubbed, holders } = asking(claimer, alive, silent);
    expect(io.sockets.sockets.get(silent.sid)?.connected).toBe(true);   // dead, and the server cannot know
    const asked = Date.now();
    m.askSeatHolders(USER, claimer.sid, holders);
    await new Promise((r) => setTimeout(r, m.HELD_SOCKET_PROBE_MS + m.HELD_SOCKET_PROBE_GRACE_MS + 400));

    expect(ends).toEqual([{ sid: silent.sid, reason: 'forced close', at: expect.any(Number) }]);
    const tookMs = ends[0].at - asked;
    expect(tookMs).toBeGreaterThanOrEqual(m.HELD_SOCKET_PROBE_MS);
    expect(tookMs).toBeLessThan(m.HELD_SOCKET_PROBE_MS + m.HELD_SOCKET_PROBE_GRACE_MS + 300);
    expect(m.heldSocketProbeStats).toEqual({ asked: 2, answered: 1, closed: 1, named: 0, movedOn: 0, limited: 0, errors: 0 });

    expect(alive.pings).toBe(1);
    expect(io.sockets.sockets.get(alive.sid)?.connected).toBe(true);
    alive.ws.send('42["hello"]');
    await new Promise((r) => setTimeout(r, 100));
    expect(said).toEqual([{ sid: alive.sid, what: 'hello' }]);
    expect([...stubbed]).toEqual([]);
    for (const c of [claimer, alive, silent]) c.ws.terminate();
  }, 15_000);

  it('the connection the page names itself is closed at once; the other one is only asked', async () => {
    const alive = await connect(port);
    const silent = await connect(port, true);
    const claimer = await connect(port, false, { token: 'x', previous: ['long-gone', silent.sid], seated: false });
    const said = (io.sockets.sockets.get(claimer.sid) as any).handshake.auth;
    expect(said).toEqual({ token: 'x', previous: ['long-gone', silent.sid], seated: false });
    const { m, stubbed, holders } = asking(claimer, alive, silent);
    const asked = Date.now();
    m.askSeatHolders(USER, claimer.sid, holders, new Set(said.previous));
    await new Promise((r) => setTimeout(r, 300));
    const ended = ends.filter((e) => [claimer, alive, silent].some((c) => c.sid === e.sid));   // (not the first test's)
    expect(ended).toEqual([{ sid: silent.sid, reason: 'forced close', at: expect.any(Number) }]);
    expect(ended[0].at - asked).toBeLessThan(250);
    await new Promise((r) => setTimeout(r, m.HELD_SOCKET_PROBE_MS + m.HELD_SOCKET_PROBE_GRACE_MS));
    expect(m.heldSocketProbeStats).toEqual({ asked: 1, answered: 1, closed: 1, named: 1, movedOn: 0, limited: 0, errors: 0 });
    expect(io.sockets.sockets.get(alive.sid)?.connected).toBe(true);
    expect([...stubbed]).toEqual([]);
    for (const c of [claimer, alive, silent]) c.ws.terminate();
  }, 15_000);

  it('a line that died without a word ends with the reason "ping timeout", one that was closed does not; the browser says its name', async () => {
    const own = http.createServer();
    const quick = new Server(own, { pingInterval: 100, pingTimeout: 150 });   // the live 20 s + 45 s, only faster
    const ended: Record<string, string> = {};
    const browser: Record<string, unknown> = {};
    quick.on('connection', (s) => {
      browser[s.id] = s.handshake.headers['user-agent'];
      s.on('disconnect', (reason) => { ended[s.id] = reason; });
    });
    await new Promise<void>((r) => own.listen(0, '127.0.0.1', r));
    const at = (own.address() as AddressInfo).port;
    const dead = await connect(at, true, undefined, 'Phone/1');
    const closed = await connect(at, false, undefined, 'Laptop/2');
    closed.ws.close();
    const killed = await connect(at);
    killed.ws.terminate();
    await new Promise((r) => setTimeout(r, 600));
    expect(ended).toEqual({ [dead.sid]: 'ping timeout', [closed.sid]: 'transport close', [killed.sid]: 'transport close' });
    expect(browser).toEqual({ [dead.sid]: 'Phone/1', [closed.sid]: 'Laptop/2', [killed.sid]: undefined });
    const live = fnSrc('function noteHeldSeatClaim(');
    expect(live).toContain("s?.handshake?.headers?.['user-agent']");
    expect(slice("socket.on('disconnect', async (reason: unknown = '') => {", '\n  });')).toContain("timedOut: reason === 'ping timeout'");
    dead.ws.terminate();
    await new Promise<void>((r) => quick.close(() => r()));
  }, 15_000);

  it('the app asks the same from its side (poker-3d reconnectNow.js askServer): a room nobody made is refused at once, by socket.io itself, and the connection goes on', async () => {
    const c = await connect(port);
    const answers: string[] = [];
    c.ws.on('message', (raw: unknown) => { if (String(raw).startsWith('44')) answers.push(String(raw)); });
    for (let i = 1; i <= 20; i++) {
      c.ws.send('40/are-you-there,');
      for (let n = 0; n < 50 && answers.length < i; n++) await new Promise((r) => setTimeout(r, 10));
      expect(answers).toHaveLength(i);
    }
    expect(new Set(answers)).toEqual(new Set(['44/are-you-there,{"message":"Invalid namespace"}']));
    c.ws.send('42["hello"]');
    await new Promise((r) => setTimeout(r, 100));
    expect(said.filter((x) => x.sid === c.sid)).toEqual([{ sid: c.sid, what: 'hello' }]);
    expect(io.sockets.sockets.get(c.sid)?.connected).toBe(true);
    c.ws.terminate();
    // A second request for a namespace that EXISTS closes the connection: nobody may ever make this one,
    // nor one that is made on demand (io.of with a pattern or a function). The names this server has:
    const made = ['src/index.ts', 'src/broadcast/wire.ts'].flatMap((f) => [...fs.readFileSync(path.join(__dirname, '..', f), 'utf8').matchAll(/\bio\.of\(([^)]*)\)/g)].map((m) => m[1]));
    expect(made).toEqual(['BROADCAST_NAMESPACE']);
  }, 15_000);
});
