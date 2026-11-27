/**
 * 2026-11-26 (players/profiles build, ON-17; contract online C17) - .online stores and sends
 * back only the avatar / settings keys poker-3d actually uses:
 *   - cleanCustomization: the customizer's style ids (<= 32 chars), #hex colours (#RGB..#RRGGBBAA),
 *     the six face sliders clamped 0..1; `photo` and every unknown key dropped (not refused);
 *   - customizationTooLarge: a cleaned patch over 2 KB is not stored;
 *   - cleanPreferences: volumes 0..100, the seven switches, fontSize small / medium / large;
 *   - the REAL updateAvatar / updatePreferences / getDurableState handlers: only the cleaned
 *     patch reaches persistCustomization / persistPreferences (nothing at all for an all-junk
 *     patch), too_large answers {success:false, code:'too_large'}, and junk already stored is
 *     never sent back in durableState.
 *
 * Fails on 9b06e47: accountPrefs.ts did not exist; updateAvatar stored every key but `photo`,
 * updatePreferences stored the whole payload, durableState echoed both columns as stored.
 */
import {
  cleanCustomization, cleanPreferences, customizationTooLarge, accountPrefsStats, CUSTOMIZATION_MAX_BYTES,
} from '../src/auth/accountPrefs';
import { handlerSrc, load, flush } from './helpers/indexSource';

const DEFAULT_AVATAR = {   // = poker-3d gameStore.js DEFAULT_AVATAR + the customizer's seatColor
  bodyType: 'male', skinTone: '#C68642', hairStyle: 'short', hairColor: '#2C1B0E', eyeColor: '#4A90D9',
  topStyle: 'tshirt', topColor: '#0c1a44', bottomStyle: 'jeans', bottomColor: '#2D3A4A', accessory: 'none', seatColor: '#6366f1',
  faceShape: { jawWidth: 0.5, noseLength: 0.5, cheekHeight: 0.5, browHeight: 0.5, lipFullness: 0.5, eyeSize: 0.5 },
};
const DEFAULT_SETTINGS = {  // = poker-3d settingsPrefs.js DEFAULT_SETTINGS + quickShowdown (its RESTORABLE set)
  masterVolume: 80, sfxVolume: 100, musicVolume: 30, muteAll: false, showHandStrength: true, showPotOdds: true,
  skipAllInConfirmation: false, fourColorDeck: false, fontSize: 'medium', colorBlindMode: false, quickShowdown: true,
};

describe('cleanCustomization / cleanPreferences', () => {
  it('everything the live client sends survives unchanged', () => {
    expect(cleanCustomization(DEFAULT_AVATAR)).toEqual(DEFAULT_AVATAR);
    expect(cleanPreferences(DEFAULT_SETTINGS)).toEqual(DEFAULT_SETTINGS);
    expect(cleanCustomization({ seatColor: '#11223344', hairStyle: 'female_athletic' })).toEqual({ seatColor: '#11223344', hairStyle: 'female_athletic' });
  });

  it('photo, unknown keys and bad values are dropped; sliders clamped; non-objects -> {}', () => {
    const before = accountPrefsStats.avatarKeysDropped;
    expect(cleanCustomization({
      ...DEFAULT_AVATAR, photo: 'data:image/png;base64,AAAA', shirtColor: '#fff', __proto_junk: { a: 1 }, bigBlob: 'x'.repeat(10_000),
      skinTone: 'red; background:url(http://x)', hairStyle: 'x'.repeat(33), accessory: '<b>', faceShape: { jawWidth: 7, eyeSize: -2, extra: 0.3, noseLength: 'big' },
    }, { count: true })).toEqual({
      bodyType: 'male', hairColor: '#2C1B0E', eyeColor: '#4A90D9', topStyle: 'tshirt', topColor: '#0c1a44', bottomStyle: 'jeans',
      bottomColor: '#2D3A4A', seatColor: '#6366f1', faceShape: { jawWidth: 1, eyeSize: 0 },
    });
    expect(accountPrefsStats.avatarKeysDropped - before).toBe(7);   // photo, shirtColor, __proto_junk, bigBlob, skinTone, hairStyle, accessory
    expect(cleanCustomization(null)).toEqual({});
    expect(cleanCustomization([1, 2])).toEqual({});
    expect(cleanCustomization({ faceShape: [0.5] })).toEqual({});
    expect(cleanPreferences({ masterVolume: 140, sfxVolume: -5, musicVolume: '30', muteAll: 'yes', fontSize: 'huge', theme: 'dark', quickShowdown: false }))
      .toEqual({ masterVolume: 100, sfxVolume: 0, quickShowdown: false });
    expect(cleanPreferences('x')).toEqual({});
  });

  it('a cleaned patch can never exceed the cap; the cap check refuses anything over 2 KB', () => {
    expect(CUSTOMIZATION_MAX_BYTES).toBe(2048);
    const worst = cleanCustomization({
      ...Object.fromEntries(['bodyType', 'hairStyle', 'topStyle', 'bottomStyle', 'accessory'].map((k) => [k, 'x'.repeat(32)])),
      ...Object.fromEntries(['skinTone', 'hairColor', 'eyeColor', 'topColor', 'bottomColor', 'seatColor'].map((k) => [k, '#12345678'])),
      faceShape: Object.fromEntries(['jawWidth', 'noseLength', 'cheekHeight', 'browHeight', 'lipFullness', 'eyeSize'].map((k) => [k, 0.123456789012345])),
    });
    expect(customizationTooLarge(worst)).toBe(false);
    expect(customizationTooLarge({ blob: 'x'.repeat(2100) })).toBe(true);
  });
});

function fakeSocket(id: string) {
  const emitted: Array<[string, any]> = [];
  const handlers: Record<string, (...a: any[]) => any> = {};
  return { id, emitted, handlers, connected: true, on: (ev: string, fn: any) => { handlers[ev] = fn; }, emit: (ev: string, d: any) => emitted.push([ev, d]), join() {}, leave() {} };
}

describe('the REAL updateAvatar / updatePreferences / getDurableState handlers', () => {
  const CODE = [
    handlerSrc('updateAvatar', '\n  });\n'),
    handlerSrc('updatePreferences', '\n  });\n'),
    handlerSrc('getDurableState', '\n  });\n'),
  ].join('\n');
  function world(stored: { customization?: unknown; preferences?: unknown } = {}, tooLarge = false) {
    const writes: Array<[string, number, any]> = [];
    const { exports: wire } = load(`function wire(socket) {\n${CODE}\n}`, {
      ensureHydrated: async () => ({ userId: 5, playerId: 'user-5', hydrated: true }),
      cleanCustomization, cleanPreferences, accountPrefsStats,
      customizationTooLarge: tooLarge ? () => true : customizationTooLarge,
      persistCustomization: async (uid: number, patch: any) => { writes.push(['customization', uid, patch]); },
      persistPreferences: async (uid: number, patch: any) => { writes.push(['preferences', uid, patch]); },
      loadInventory: async () => [], loadBattlePassClaims: async () => [], loadHandHistory: async () => [], loadCareerProgress: async () => null,
      durableTournamentResultsFor: async () => [], CURRENT_BATTLE_PASS_SEASON: 's1',
      loadDurableProgress: async () => ({ stars: 1, loginStreak: 0, lastLoginClaimDate: null, scratchCardsAvailable: 0, clientData: null, ...stored }),
      progressionManager: { userRecord: () => ({ battlePassPremium: false }) },
      console: { log() {}, warn() {}, error() {} },
    }, 'wire');
    const sock = fakeSocket('s5');
    (wire as any)(sock);
    return { sock, writes };
  }

  it('updateAvatar stores (and echoes) only the cleaned look; an all-junk patch writes nothing', async () => {
    const w = world();
    await w.sock.handlers.updateAvatar({ ...DEFAULT_AVATAR, photo: 'data:...', shirtColor: '#fff', note: 'x'.repeat(5000) });
    expect(w.writes).toEqual([['customization', 5, DEFAULT_AVATAR]]);
    expect(w.sock.emitted).toEqual([['customizationUpdated', { success: true, customization: DEFAULT_AVATAR }]]);
    await w.sock.handlers.updateAvatar({ junk: 1, photo: 'x' });
    expect(w.writes).toHaveLength(1);
    expect(w.sock.emitted[1]).toEqual(['customizationUpdated', { success: true, customization: {} }]);
  });

  it('a cleaned patch over the cap: not stored, {success:false, code:too_large}', async () => {
    const w = world({}, true);
    await w.sock.handlers.updateAvatar(DEFAULT_AVATAR);
    expect(w.writes).toEqual([]);
    expect(w.sock.emitted).toEqual([['customizationUpdated', { success: false, code: 'too_large' }]]);
  });

  it('updatePreferences stores only the Settings keys; the ack is unchanged', async () => {
    const w = world();
    await w.sock.handlers.updatePreferences({ ...DEFAULT_SETTINGS, theme: 'dark', blob: 'x'.repeat(5000) });
    expect(w.writes).toEqual([['preferences', 5, DEFAULT_SETTINGS]]);
    expect(w.sock.emitted).toEqual([['preferencesUpdated', { success: true }]]);
    await w.sock.handlers.updatePreferences({ theme: 'dark' });
    expect(w.writes).toHaveLength(1);
  });

  it('durableState never sends junk that is already stored', async () => {
    const w = world({ customization: { ...DEFAULT_AVATAR, photo: 'data:x', shirtColor: '#fff' }, preferences: { ...DEFAULT_SETTINGS, theme: 'dark' } });
    await w.sock.handlers.getDurableState({});
    await flush();
    const ds = w.sock.emitted.find(([e]) => e === 'durableState')![1];
    expect(ds.customization).toEqual(DEFAULT_AVATAR);
    expect(ds.preferences).toEqual(DEFAULT_SETTINGS);
    const empty = world({ customization: null, preferences: undefined });
    await empty.sock.handlers.getDurableState({});
    await flush();
    const ds2 = empty.sock.emitted.find(([e]) => e === 'durableState')![1];
    expect(ds2.customization).toEqual({});
    expect(ds2.preferences).toEqual({});
  });
});
