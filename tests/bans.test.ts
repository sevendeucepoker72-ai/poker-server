/**
 * 2026-10-11 — AUTH-12: a locally BANNED account (banUser / adminIPBan:
 * users.banned) is refused at SIGN-IN (oauthLogin, tokenLogin, authWithTicket,
 * the waitlist deep link — resumeSession and the legacy token already refused
 * it) and at EVERY play entry (assertPlayable). Before, the ban was checked
 * only by joinTable, the Return and the seat restores: a banned player could
 * sign in, quick-play, register for tournaments, take a waitlist seat, rebuy.
 *
 * Runs the REAL assertPlayable / bannedAccountRefusal and the REAL oauthLogin /
 * tokenLogin handlers sliced from src/index.ts.
 *
 * 2026-12-11 (player discipline step 9, P9-SPEC.md 5.1): every LOCAL-ban refusal says
 * LOCAL_BAN_MESSAGE ('.online only'), never the master's 'any games' sentence
 * (PLAYER_SUSPENDED_MESSAGE stays on the MASTER suspension sites). The scopes below inject BOTH
 * names with different values, so a site that picks the wrong one fails here.
 */

import fs from 'fs';
import path from 'path';
import { fnSrc, handlerSrc, load, flush, slice, SRC } from './helpers/indexSource';
import { resolveLoginIdentity } from '../src/auth/loginIdentity';
import { LOCAL_BAN_MESSAGE, PLAYER_SUSPENDED_MESSAGE } from '../src/auth/playGate';

describe('assertPlayable — the ban is checked at every play entry', () => {
  function gate(opts: { banned?: number[]; masterRefusal?: unknown; dbDown?: boolean; session?: boolean } = {}) {
    const lookups: number[] = [];
    const logs: string[] = [];
    const authSessions = new Map<string, any>(opts.session === false ? [] : [['S1', { userId: 7, username: 'm:x' }]]);
    const { exports } = load(fnSrc('async function assertPlayable(') + fnSrc('async function bannedAccountRefusal('), {
      assertPlayableForSocket: async () => opts.masterRefusal ?? null,
      authSessions,
      isUserBanned: async (uid: number) => { lookups.push(uid); if (opts.dbDown) throw new Error('db down'); return (opts.banned || []).includes(uid); },
      PLAYER_SUSPENDED_MESSAGE: 'SUSPENDED', LOCAL_BAN_MESSAGE: 'LOCAL',
      console: { log() {}, warn: (l: string) => logs.push(l), error() {} },
    }, 'assertPlayable');
    return { assertPlayable: exports as (s: any, where: string) => Promise<any>, lookups, logs };
  }
  const socket = { id: 'S1' };

  it('a banned signed-in account → player_suspended with the LOCAL-ban sentence (step 9; never the master\'s "any games" one), logged', async () => {
    const g = gate({ banned: [7] });
    expect(await g.assertPlayable(socket, 'quickHeadsUp')).toEqual({ code: 'player_suspended', message: 'LOCAL' });
    expect(g.logs.some((l) => l.includes('banned_account_refused') && l.includes('quickHeadsUp'))).toBe(true);
  });
  it('not banned → null; no session → null without a lookup; a master refusal wins without a lookup', async () => {
    expect(await gate().assertPlayable(socket, 'rebuy')).toBeNull();
    const none = gate({ session: false });
    expect(await none.assertPlayable(socket, 'rebuy')).toBeNull();
    expect(none.lookups).toEqual([]);
    const m = gate({ banned: [7], masterRefusal: { code: 'login_required', message: 'L' } });
    expect(await m.assertPlayable(socket, 'rebuy')).toEqual({ code: 'login_required', message: 'L' });
    expect(m.lookups).toEqual([]);
  });
  it('a DB error fails OPEN (like the master suspension lookup), logged', async () => {
    const g = gate({ dbDown: true });
    expect(await g.assertPlayable(socket, 'registerTournament')).toBeNull();
    expect(g.logs.some((l) => l.includes('ban_check_failed_open'))).toBe(true);
  });
});

describe('sign-in — a banned row signs in nowhere', () => {
  function signIn(event: 'oauthLogin' | 'tokenLogin', banned: boolean) {
    const frames: any[] = [];
    const emitted: Array<[string, any]> = [];
    const authSessions = new Map<string, any>();
    const loadProgress = jest.fn(async () => ({ success: false }));
    const release = jest.fn();
    const code = event === 'oauthLogin' ? handlerSrc('oauthLogin', '\n  }));\n') : handlerSrc('tokenLogin', '\n  }));\n');
    const { exports, stubbed } = load(`function wire(socket) {\n${code}\n}`, {
      trackLogin: (_s: unknown, _v: unknown, fn: unknown) => fn,
      normalizeRequestId: (x: unknown) => (typeof x === 'string' ? x : undefined),
      validateOAuthToken: async () => ({ valid: true, sub: 'm-banned', username: 'Banned Person', isAdmin: false }),
      resolveLoginIdentity,
      maintenanceBlocksLogin: () => false,
      upsertOidcLocalUser: async () => ({ ok: true, how: 'master', user: { id: 9, username: 'm:m-banned', display_name: 'Banned Person', banned } }),
      failLogin: (_s: unknown, f: unknown) => frames.push(f),
      PLAYER_SUSPENDED_MESSAGE: 'SUSPENDED', LOCAL_BAN_MESSAGE: 'LOCAL',
      authSessions, playerSessions: new Map(), reservedSeats: new Map(), tokenLoginAttempts: new Map(),
      loadProgress, releaseSocketForAccountSwitch: release,
      reportAuthEvent() {}, Sentry: null, console: { log() {}, warn() {}, error() {} },
    }, '{ wire }');
    const handlers: Record<string, (...a: any[]) => any> = {};
    const socket = { id: 'S1', connected: true, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]), join() {}, leave() {} };
    exports.wire(socket);
    expect(stubbed.has('failLogin')).toBe(false);
    return { handlers, frames, emitted, authSessions, loadProgress, release };
  }

  it.each(['oauthLogin', 'tokenLogin'] as const)('%s: refused player_suspended BEFORE any session, seat restore or progress', async (event) => {
    const w = signIn(event, true);
    await w.handlers[event](event === 'oauthLogin' ? { accessToken: 'tok', requestId: 'r1' } : { token: 'tok', requestId: 'r1' });
    await flush();
    expect(w.frames).toEqual([expect.objectContaining({ code: 'player_suspended', message: 'LOCAL', via: event })]);
    // tokenLogin also answers on its own channel - with the same LOCAL-ban sentence (step 9).
    if (event === 'tokenLogin') expect(w.emitted).toContainEqual(['tokenLoginResult', { success: false, message: 'LOCAL' }]);
    expect(JSON.stringify(w.emitted)).not.toContain('SUSPENDED');
    expect(w.authSessions.has('S1')).toBe(false);
    expect(w.release).not.toHaveBeenCalled();
    expect(w.loadProgress).not.toHaveBeenCalled();
  });

  it.each(['oauthLogin', 'tokenLogin'] as const)('CONTROL — %s with the same row NOT banned goes on to load the account', async (event) => {
    const w = signIn(event, false);
    await w.handlers[event](event === 'oauthLogin' ? { accessToken: 'tok' } : { token: 'tok' });
    await flush();
    expect(w.loadProgress).toHaveBeenCalledWith(9);
    expect(w.frames.some((f) => f.code === 'player_suspended')).toBe(false);
  });

  it('wiring: authWithTicket refuses a banned row before binding the session', () => {
    const tk = SRC.slice(SRC.indexOf("trackLogin(socket, 'authWithTicket'"), SRC.indexOf("'resumeSession',"));
    const banAt = tk.indexOf('if (localUser.banned) {');
    expect(banAt).toBeGreaterThan(-1);
    expect(tk.indexOf("failTicket('player_suspended', LOCAL_BAN_MESSAGE", banAt)).toBeGreaterThan(banAt);
    expect(tk).not.toContain("failTicket('player_suspended', PLAYER_SUSPENDED_MESSAGE");
    expect(tk.indexOf('authSessions.set(socket.id', banAt)).toBeGreaterThan(banAt);
    expect(tk.slice(0, banAt)).not.toContain('authSessions.set(socket.id');
  });

  it('wiring: the waitlist deep link never binds a banned row and refuses the link before any seat or deduct', () => {
    const wl = SRC.slice(SRC.indexOf("'joinWithWaitlistContext',"), SRC.indexOf("socket.on('selectPineappleDiscard'"));
    const flagAt = wl.indexOf('if (wlRow?.banned) {');
    const bindAt = wl.indexOf('releaseSocketForAccountSwitch(socket, wlRow.id');
    const refuseAt = wl.indexOf("if (wlBootstrapBanned) {\n          failWaitlist('player_suspended', LOCAL_BAN_MESSAGE);");
    expect(flagAt).toBeGreaterThan(-1);
    expect(bindAt).toBeGreaterThan(flagAt);
    expect(refuseAt).toBeGreaterThan(bindAt);
    expect(wl.indexOf('deductChips(', refuseAt)).toBeGreaterThan(refuseAt);
    expect(wl.indexOf('.sitDown(', refuseAt)).toBeGreaterThan(refuseAt);
  });
});

describe('step 9 (P9-SPEC.md 5.1) — the LOCAL-ban sentence: .online only, every local-ban site, never a master site', () => {
  it('LOCAL_BAN_MESSAGE is the exact sentence; it never says "any games"; the master sentence is unchanged', () => {
    expect(LOCAL_BAN_MESSAGE).toBe('Your access to americanpubpoker.online is blocked. Message Support in the American Pub Poker app.');
    expect(LOCAL_BAN_MESSAGE).not.toMatch(/any games/i);
    expect(PLAYER_SUSPENDED_MESSAGE).toBe('You are suspended from playing any games with American Pub Poker.');
    expect(LOCAL_BAN_MESSAGE).not.toContain('\u00ae');
  });

  it('joinTable\'s own ban check answers the C5 refusal frame (code player_suspended + LOCAL_BAN_MESSAGE) and stops; not banned goes on', async () => {
    const block = slice('      // Local .online ban — moved up here 2026-10-07', '\n      }\n');
    expect(block).toContain("emitPlayRefusal(socket, { code: 'player_suspended', message: LOCAL_BAN_MESSAGE });");
    expect(SRC).not.toContain("{ message: 'Your account has been banned' }");
    const run = (banned: boolean) => {
      const emitted: Array<[string, any]> = [];
      const authSessions = new Map<string, any>([['S1', { userId: 7, username: 'u7' }]]);
      const { exports, stubbed } = load(`async function gateBan(socket) {\n${block}\n  return 'continued';\n}\n${fnSrc('function emitPlayRefusal(')}`, {
        authSessions, isUserBanned: async (uid: number) => banned && uid === 7, LOCAL_BAN_MESSAGE,
      }, 'gateBan');
      expect([...stubbed]).toEqual([]);
      const socket = { id: 'S1', emit: (ev: string, d: any) => emitted.push([ev, d]) };
      return { result: (exports as (s: any) => Promise<unknown>)(socket), emitted };
    };
    const banned = run(true);
    expect(await banned.result).toBeUndefined();
    expect(banned.emitted).toEqual([['error', { message: LOCAL_BAN_MESSAGE, code: 'player_suspended' }]]);
    const ok = run(false);
    expect(await ok.result).toBe('continued');
    expect(ok.emitted).toEqual([]);
  });

  it('every local-ban site uses LOCAL_BAN_MESSAGE (sign-in x4, bannedAccountRefusal, joinTable) and none keeps the "any games" constant', () => {
    const oauth = handlerSrc('oauthLogin', '\n  }));\n');
    const oauthBan = oauth.slice(oauth.indexOf('if (localUser.banned) {'), oauth.indexOf('const userId = localUser.id;'));
    expect(oauthBan).toContain("code: 'player_suspended', message: LOCAL_BAN_MESSAGE, via: 'oauthLogin'");
    expect(oauthBan).not.toContain('PLAYER_SUSPENDED_MESSAGE');
    const token = handlerSrc('tokenLogin', '\n  }));\n');
    const tokenBan = token.slice(token.indexOf('if (_tlLocalUser.banned) {'), token.indexOf('const userId = _tlLocalUser.id;'));
    expect(tokenBan).toContain("socket.emit('tokenLoginResult', { success: false, message: LOCAL_BAN_MESSAGE });");
    expect(tokenBan).toContain("code: 'player_suspended', message: LOCAL_BAN_MESSAGE, via: 'tokenLogin'");
    expect(tokenBan).not.toContain('PLAYER_SUSPENDED_MESSAGE');
    const refusal = fnSrc('async function bannedAccountRefusal(');
    expect(refusal).toContain("return { code: 'player_suspended', message: LOCAL_BAN_MESSAGE };");
    expect(refusal).not.toContain('PLAYER_SUSPENDED_MESSAGE');
    // The 7 uses + the import (comment lines not counted); a new use must be added here on purpose.
    const codeLines = SRC.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    expect(codeLines.split('LOCAL_BAN_MESSAGE').length - 1).toBe(8);
  });

  it('the MASTER suspension sites never use LOCAL_BAN_MESSAGE and keep the forms step 5 left them in', () => {
    // Hand-start stand-up (step 5 review fix PS-B3-2: the cached answer's sentence, the constant as the fallback).
    const standUp = fnSrc('function standUpSuspendedSeat(');
    expect(standUp).toContain("message: standUpStatus?.message || PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended', tableId,");
    expect(standUp).not.toContain('LOCAL_BAN_MESSAGE');
    // The two qualifier consume 423 answers.
    const regAt = SRC.indexOf("socket.on('registerQualifierTournament'");
    expect(regAt).toBeGreaterThan(-1);
    const regRest = SRC.slice(regAt + 10);
    const reg = SRC.slice(regAt, regAt + 10 + regRest.search(/\n {2}socket\.on\(/));
    expect(reg.split("error: consumeRes.message || PLAYER_SUSPENDED_MESSAGE, code: 'player_suspended'").length - 1).toBe(2);
    expect(reg).not.toContain('LOCAL_BAN_MESSAGE');
    // evaluatePlayable (auth/playGate.ts): the master's message, the constant as the fallback;
    // LOCAL_BAN_MESSAGE appears in playGate.ts only where it is declared (and its comments).
    const gateSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'auth', 'playGate.ts'), 'utf8');
    expect(gateSrc).toContain("message: statuses[idx].message || PLAYER_SUSPENDED_MESSAGE, masterId: ids[idx]");
    const code = gateSrc.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    expect(code.split('LOCAL_BAN_MESSAGE').length - 1).toBe(1);
    expect(code).toContain("export const LOCAL_BAN_MESSAGE = '");
  });
});
