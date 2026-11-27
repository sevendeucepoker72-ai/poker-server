/**
 * 2026-11-26 (players/profiles build, PRIV-13; contract auth C6) - a sign-in token NEVER carries a
 * phone number. The auth-server drops the `phone_number` claim; poker-server's validator no longer
 * maps `phone` / `phone_number` from either path (introspection answer, JWT access token), so a
 * phone can never become a login key or a stored stamp through a token again. (The live value was
 * already absent: the master's X-Auth-Server-Key /me shape has no phone.) resolveLoginIdentity
 * keys the row by the username claim exactly as every live sign-in does today.
 *
 * Fails on aac7427: both paths returned `phone: <phone_number claim>`.
 */
let jwtPayload: Record<string, unknown> | null = null;
jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(() => ({})),
  jwtVerify: jest.fn(async () => {
    if (!jwtPayload) throw Object.assign(new Error('bad'), { code: 'ERR_JWS_INVALID' });
    return { payload: jwtPayload };
  }),
}));

import { resolveLoginIdentity } from '../src/auth/loginIdentity';

type V = typeof import('../src/auth/oauthValidator');

describe('PRIV-13 - the token validator never maps a phone', () => {
  const realFetch = global.fetch;
  let v: V;
  beforeEach(() => {
    process.env.OAUTH_CLIENT_SECRET = 'test-secret';
    jest.isolateModules(() => { v = require('../src/auth/oauthValidator'); });
    jwtPayload = null;
  });
  afterEach(() => {
    (global as any).fetch = realFetch;
    delete process.env.OAUTH_CLIENT_SECRET;
  });

  it('introspection: phone / phone_number in the answer are ignored; the identity keys by username', async () => {
    (global as any).fetch = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ active: true, sub: 'm-1', username: 'Ace High', phone_number: '3035551234', phone: '3035551234' }),
    }));
    const r = await v.validateOAuthToken('opaque-token');
    expect(r).toMatchObject({ valid: true, sub: 'm-1', username: 'Ace High', isAdmin: false });
    expect(r.phone).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('3035551234');
    const id = resolveLoginIdentity(r as any);
    expect(id).toEqual({ ok: true, identity: { key: 'Ace High', displayName: 'Ace High', source: 'username' } });
  });

  it('a JWT access token: phone / phone_number claims are ignored', async () => {
    jwtPayload = { sub: 'm-2', username: 'Bob', phone_number: '7205550000', phone: '7205550000', is_admin: true };
    const r = await v.validateOAuthToken('aaa.bbb.ccc');
    expect(r).toMatchObject({ valid: true, sub: 'm-2', username: 'Bob', isAdmin: true });
    expect(r.phone).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('7205550000');
  });

  it('the source maps no phone claim on either path', () => {
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'auth', 'oauthValidator.ts'), 'utf8');
    expect(src).not.toMatch(/phone:\s*\(?\s*(payload|data)\./);
    expect(src).not.toMatch(/(payload|data)\.phone_number/);
  });
});
