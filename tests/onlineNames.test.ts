/**
 * 2026-11-26 (players/profiles build, PRIV-4 + ON-7; owner DEC-2 (a); contract names C-1 / C-16 /
 * C-18, R-7 / R-8):
 * - the ONE public-name rule (the shared C-1 vector table, verbatim) in src/auth/displayName.ts;
 * - the three sign-in doors store the PUBLIC name ("First L."), never the full legal name, never
 *   "First ." (source checks of src/index.ts);
 * - the website name follow (createNameSync): only names the server or the website produced
 *   follow; a name the player chose never does; own row only; compare-and-set;
 * - the one-time backfill (planNameBackfill + runNameBackfill on PGlite: dry run changes
 *   nothing; apply once with the undo record; undo).
 */
import vm from 'vm';
import {
  asciiFold, titleCaseName, publicNameFromParts, publicNameFromFullName, websiteNameFromMe, looksLikeLoginSlug, publicNameFromClaim,
} from '../src/auth/displayName';
import {
  classifyLegacyName, createNameSync, planNameBackfill, applyDisplayNameIfUnchanged, runNameBackfill, nameBackfillMode,
  isLoginSlugName, NAME_BACKFILL_OP_ID, type NameRow, type NameSyncDeps, type NameCasOptions,
} from '../src/auth/onlineNames';
import { SRC, fnSrc, slice } from './helpers/indexSource';

const M = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';

describe('C-1 shared vector table (display_name | first | last -> what others see)', () => {
  // The poker-server composition of the rule: the chosen name when it passes, else "First L.", else 'Player'.
  const shown = (d: unknown, f: unknown, l: unknown) => websiteNameFromMe({ displayName: d, firstName: f, lastName: l }) ?? 'Player';
  it.each([
    [1, 'Ace', 'Josh', 'Hall', 'Ace'],
    [2, null, 'josh', 'hall', 'Josh H.'],
    [3, '', 'JOSH', 'HALL', 'Josh H.'],
    [4, 'Josh Hall', 'Josh', 'Hall', 'Josh Hall'],
    [5, null, 'José', 'Núñez', 'Jose N.'],
    [6, null, 'DeAndre', 'smith', 'DeAndre S.'],
    [7, null, 'mary-jane', "o'neil", 'Mary-Jane O.'],
    [8, null, 'JJ', 'watt', 'JJ W.'],
    [9, null, 'John', '', 'John'],
    [10, null, 'John', '?', 'John'],
    [11, null, '', 'Hall', 'Player'],
    [12, null, '美琪', '王', 'Player'],
    [13, '5551234567', 'Ann', 'Lee', 'Ann L.'],
    [14, '  Ace   High ', 'x', 'y', 'Ace High'],
    [15, 'A', 'Ann', 'Lee', 'Ann L.'],
    [16, null, 'Christopherson-Smythe', 'Lee', 'Player'],
    [17, 'ace', 'x', 'y', 'ace'],
    [18, null, '  john   paul ', 'jones', 'John Paul J.'],
    [19, null, 'Bob<', 'X', 'Player'],
  ])('#%i', (_n, d, f, l, want) => {
    expect(shown(d, f, l)).toBe(want);
  });

  it('publicNameFromParts: storage callers pass fallback null (R-7: Player is never stored)', () => {
    expect(publicNameFromParts('josh', 'hall')).toBe('Josh H.');
    expect(publicNameFromParts('', 'Hall')).toBe('Player');
    expect(publicNameFromParts('', 'Hall', null)).toBeNull();
    expect(publicNameFromParts('美琪', '王', null)).toBeNull();
    expect(publicNameFromParts('Dealer', '', 'Dealer')).toBe('Dealer');
  });

  it('publicNameFromFullName vectors (poker-server holds a FULL name)', () => {
    expect(publicNameFromFullName('John Smith')).toBe('John S.');
    expect(publicNameFromFullName('john')).toBe('John');
    expect(publicNameFromFullName('Mary Ann Smith')).toBe('Mary S.');
    expect(publicNameFromFullName('José Núñez')).toBe('Jose N.');
    expect(publicNameFromFullName('')).toBe('Player');
    expect(publicNameFromFullName('', null)).toBeNull();
    expect(publicNameFromFullName('7205551234', null)).toBeNull();   // a phone key is never a name
  });

  it('asciiFold / titleCaseName', () => {
    expect(asciiFold('Zoë Ångström')).toBe('Zoe Angstrom');
    expect(titleCaseName('JOSH')).toBe('Josh');
    expect(titleCaseName('JJ')).toBe('JJ');
    expect(titleCaseName('McDonald')).toBe('McDonald');
    expect(titleCaseName("o'neil-smith")).toBe("O'Neil-Smith");
    expect(titleCaseName('van der berg')).toBe('Van Der Berg');
    expect(titleCaseName('1st')).toBe('1st');
  });

  it('S1 review fix (DEC-2: login usernames are staff-only): the OIDC claim of an account with no first / last name is its SLUG - never a public name', () => {
    // auth-server extraTokenClaims: username = [firstName, lastName].join(' ') || user.username
    for (const slug of ['josh.hall2', 'jacob.barshay', 'Mary.Smith', 'mike22', 'john_doe.3']) {
      expect(looksLikeLoginSlug(slug)).toBe(true);
      expect(publicNameFromClaim(slug)).toBeNull();
    }
    expect(publicNameFromFullName('josh.hall2', null)).toBe('Josh.hall2');   // what the door stored before the fix
    for (const [claim, want] of [['John Smith', 'John S.'], ['john', 'John'], ['Mary Ann Smith', 'Mary S.'], ['José Núñez', 'Jose N.'], ["O'Neil", "O'Neil"]] as const) {
      expect(looksLikeLoginSlug(claim)).toBe(false);
      expect(publicNameFromClaim(claim)).toBe(want);
    }
    expect(publicNameFromClaim('J.R. Smith')).toBeNull();   // a false positive only costs the first-sign-in name (the sync fills it)
    expect(publicNameFromClaim('')).toBeNull();
    expect(publicNameFromClaim(null)).toBeNull();
  });

  it('websiteNameFromMe: the API displayName when valid (never its "Player"), else First L., else null', () => {
    expect(websiteNameFromMe({ displayName: 'Ace High', firstName: 'Josh', lastName: 'Hall' })).toBe('Ace High');
    expect(websiteNameFromMe({ displayName: 'Player', firstName: 'Josh', lastName: 'Hall' })).toBe('Josh H.');
    expect(websiteNameFromMe({ firstName: 'Josh', lastName: '' })).toBe('Josh');           // never "Josh ."
    expect(websiteNameFromMe({ displayName: 'Player', firstName: '', lastName: '' })).toBeNull();
    expect(websiteNameFromMe(null)).toBeNull();
  });
});

describe('the three sign-in doors store the PUBLIC name (src/index.ts)', () => {
  it('OIDC (oauthLogin / tokenLogin): publicNameFromClaim of the claim (First L., never the login slug), never the claim itself', () => {
    const fn = fnSrc('async function upsertOidcLocalUserLocked(');
    expect(fn).toContain('const publicName = publicNameFromClaim(displayName);');
    expect(fn).toContain('displayName: publicName,');
    expect(fn).toContain("newRowStats: { displayNameSource: 'website', websiteName: publicName }");
    expect(fn).not.toMatch(/accountDisplayName\(displayName\)/);
  });

  it('Play Online ticket + waitlist link: the website name; the old "First ." builder is gone', () => {
    expect(SRC).toContain('const displayName = websiteNameFromMe(masterUser);');
    expect(SRC).toContain('const wlDisplayName = websiteNameFromMe(masterUser);');
    expect(SRC).not.toContain("(masterUser.lastName || '')[0] || ''}.`");
  });

  it('every sign-in with a master id runs the name follow after loginResult; health + kill switch', () => {
    const hook = fnSrc('function afterSignInIdentitySync(');
    expect(hook).toContain('onlineNameSync.sync(auth.userId, String(auth.masterUserId))');
    expect(SRC).toContain("followEnabled: () => process.env.ONLINE_NAME_FOLLOW_WEBSITE !== '0'");
    expect(SRC).toContain("io.to(sid).emit('profileNameUpdated', { displayName, source: 'website' })");
    expect(SRC).toContain("nameSync: healthSection('identityGuard.nameSync'");
    expect(SRC).toContain("nameBackfill: healthSection('identityGuard.nameBackfill'");
    expect(slice('const DURABLE_AUDIT_ACTIONS = new Set([', ']);')).toContain("'ONLINE_NAME_BACKFILL'");
  });
});

describe('classifyLegacyName — which stored names the player never chose', () => {
  const me = { firstName: 'John', lastName: 'Smith' };
  const row = (display_name: string | null, stats: object = {}) => ({ display_name, stats });
  it.each([
    ['the untouched full claim name', row('John Smith', { masterDisplayName: 'John Smith' }), 'website'],
    ['the full name without a stamp (me carries it)', row('john smith'), 'website'],
    ['the old ticket form', row('John S.'), 'website'],
    ['the old ticket stray dot', row('John .'), 'website'],
    ['Player', row('Player'), 'website'],
    ['empty', row(null), 'website'],
    ['a short chosen name', row('Ace', {}), 'player'],
    ['a name the player typed', row('RiverRat'), 'player'],
    // S1 review fix: names the old doors made that the player never chose
    ['the login slug the ticket door stored (stats.masterUsername)', row('josh.hall2', { masterUsername: 'josh.hall2' }), 'website'],
    ['the slug, re-cased', row('Josh.Hall2', { masterUsername: 'josh.hall2' }), 'website'],
    ['the slug as an OIDC claim (masterDisplayName)', row('Josh.hall2', { masterDisplayName: 'josh.hall2' }), 'website'],
    ['a phone number the ticket door stored', row('3035550100'), 'website'],
    ['a mangled non-ASCII name', row('John ?.'), 'website'],
    ['a chosen name with a few digits', row('Ace22'), 'player'],
    ['an international name chosen before the ASCII rule (never auto-rewritten)', row('João'), 'player'],
  ])('%s', (_l, r, want) => {
    expect(classifyLegacyName(r, me)).toBe(want);
  });
  it('the /me username (the slug) counts as the website\'s too', () => {
    expect(classifyLegacyName(row('jane.doe3'), { username: 'jane.doe3', firstName: 'Jane', lastName: 'Doe' })).toBe('website');
    expect(classifyLegacyName(row('jane.doe3'), { firstName: 'Jane', lastName: 'Doe' })).toBe('player');   // nothing says it is hers
  });
  it('the current website display name counts as the website\'s', () => {
    expect(classifyLegacyName(row('Ace High'), { displayName: 'Ace High', firstName: 'John', lastName: 'Smith' })).toBe('website');
  });
});

/**
 * applyName records every write. `applied` = renames (old !== new); `patched` = the stamps (old === new, only the
 * stats patch changes). `lockedSource` = the source a concurrent write left on the row by the time the sync's locked
 * compare-and-set runs: the fake refuses it exactly as applyDisplayNameIfUnchanged does (refuseSources).
 */
function syncHarness(o: { row: NameRow | null; me?: unknown; follow?: boolean; casOk?: boolean; lockedSource?: string }) {
  const calls: string[] = [];
  const applied: any[] = [];
  const patched: any[] = [];
  const opts: Array<NameCasOptions | undefined> = [];
  const renamed: any[] = [];
  const deps: NameSyncDeps = {
    fetchMe: async (m) => { calls.push(`me:${m}`); return o.me === undefined ? { firstName: 'John', lastName: 'Smith' } : o.me; },
    readRow: async () => o.row,
    applyName: async (id, oldN, newN, patch, opt) => {
      opts.push(opt);
      if (o.casOk === false) return false;
      if (o.lockedSource && opt?.refuseSources?.includes(o.lockedSource)) return false;
      if (oldN === newN) patched.push([id, patch]); else applied.push([id, oldN, newN, patch]);
      return true;
    },
    followEnabled: () => o.follow !== false,
    onRenamed: (id, n) => renamed.push([id, n]),
    log: () => {},
  };
  return { sync: createNameSync(deps), calls, applied, patched, opts, renamed };
}

describe('createNameSync — the website follow (own row, compare-and-set, never a chosen name)', () => {
  const own = (display_name: string | null, extra: object = {}): NameRow => ({ id: 7, display_name, stats: JSON.stringify({ masterUserId: M, ...extra }) });

  it('PRIV-4: a stored full name becomes the website "First L."; live sessions told', async () => {
    const h = syncHarness({ row: own('John Smith', { masterDisplayName: 'John Smith' }) });
    expect(await h.sync.sync(7, M)).toBe('synced');
    expect(h.applied).toEqual([[7, 'John Smith', 'John S.', { displayNameSource: 'website', websiteName: 'John S.' }]]);
    expect(h.renamed).toEqual([[7, 'John S.']]);
  });

  it('ON-7: a website rename reaches .online (API displayName); "John ." fixed', async () => {
    const h = syncHarness({ row: own('John S.', { displayNameSource: 'website', websiteName: 'John S.' }), me: { displayName: 'Ace', firstName: 'John', lastName: 'Smith' } });
    expect(await h.sync.sync(7, M)).toBe('synced');
    expect(h.applied[0][2]).toBe('Ace');
    const dot = syncHarness({ row: own('John .'), me: { firstName: 'John', lastName: '' } });
    expect(await dot.sync.sync(7, M)).toBe('synced');
    expect(dot.applied[0][2]).toBe('John');
  });

  it('a name the PLAYER chose is never followed (stamped once; then no master call at all)', async () => {
    const h = syncHarness({ row: own('RiverRat') });
    expect(await h.sync.sync(7, M)).toBe('skipped_player');
    expect(h.patched).toEqual([[7, { displayNameSource: 'player' }]]);
    expect(h.applied).toEqual([]);
    const again = syncHarness({ row: own('RiverRat', { displayNameSource: 'player' }) });
    expect(await again.sync.sync(7, M)).toBe('skipped_player');
    expect(again.calls).toEqual([]);
    const staff = syncHarness({ row: own('Fixed Name', { displayNameSource: 'staff' }) });
    expect(await staff.sync.sync(7, M)).toBe('skipped_staff');
  });

  it('never another master\'s row (fold follow), a tombstone, a claimed guest or a banned row', async () => {
    for (const row of [
      own('John Smith', {}),
      { id: 7, display_name: 'John Smith', stats: JSON.stringify({ masterUserId: M, mergedInto: 3 }) },
      { id: 7, display_name: 'John Smith', stats: JSON.stringify({ masterUserId: M, claimedBy: 3 }) },
      { id: 7, display_name: 'John Smith', stats: JSON.stringify({ masterUserId: M }), banned: true },
    ]) {
      const h = syncHarness({ row });
      const signer = row === undefined ? M : (row.stats as string).includes('mergedInto') || (row.stats as string).includes('claimedBy') || row.banned ? M : OTHER;
      expect(await h.sync.sync(7, signer)).toBe('skipped_row');
      expect(h.applied).toEqual([]);
    }
  });

  it('a hyphen-less stamp of the same master is its own row', async () => {
    const h = syncHarness({ row: { id: 7, display_name: 'John Smith', stats: JSON.stringify({ masterUserId: M.replace(/-/g, '').toUpperCase() }) } });
    expect(await h.sync.sync(7, M)).toBe('synced');
  });

  it('no answer / archived / no valid website name / kill switch / a concurrent rename: nothing written', async () => {
    expect(await syncHarness({ row: own('John Smith'), me: null }).sync.sync(7, M)).toBe('fetch_failed');
    expect(await syncHarness({ row: own('John Smith'), me: { archived: true, firstName: 'John', lastName: 'Smith' } }).sync.sync(7, M)).toBe('skipped_row');
    const noName = syncHarness({ row: own('Player'), me: { firstName: '美琪', lastName: '王' } });
    expect(await noName.sync.sync(7, M)).toBe('no_name');
    expect(noName.applied).toEqual([]);
    const off = syncHarness({ row: own('John Smith'), follow: false });
    expect(await off.sync.sync(7, M)).toBe('follow_off');
    expect(off.applied).toEqual([]);
    const raced = syncHarness({ row: own('John Smith'), casOk: false });
    expect(await raced.sync.sync(7, M)).toBe('raced');
    expect(raced.renamed).toEqual([]);
  });

  it('already the website name: only the stamp is written (once)', async () => {
    const h = syncHarness({ row: own('John S.') });
    expect(await h.sync.sync(7, M)).toBe('stamped');
    expect(h.patched).toEqual([[7, { displayNameSource: 'website', websiteName: 'John S.' }]]);
    const done = syncHarness({ row: own('John S.', { displayNameSource: 'website', websiteName: 'John S.' }) });
    expect(await done.sync.sync(7, M)).toBe('unchanged');
    expect(done.patched).toEqual([]);
  });

  it('S1 review fix: a setDisplayName that commits between the read and the write wins - the website stamp / rename are refused under the lock', async () => {
    // The player re-saved the SAME name as his own ('player') after the sync read the row: the name compare
    // alone passes, the source guard refuses the 'website' stamp (it would make the next sign-in replace it).
    const stamp = syncHarness({ row: own('John S.'), lockedSource: 'player' });
    expect(await stamp.sync.sync(7, M)).toBe('raced');
    expect(stamp.patched).toEqual([]);
    expect(stamp.opts).toEqual([{ refuseSources: ['player', 'staff'] }]);
    // staff picked a name meanwhile: the rename is refused too
    const rename = syncHarness({ row: own('John Smith', { masterDisplayName: 'John Smith' }), lockedSource: 'staff' });
    expect(await rename.sync.sync(7, M)).toBe('raced');
    expect(rename.applied).toEqual([]);
    expect(rename.renamed).toEqual([]);
    expect(rename.opts).toEqual([{ refuseSources: ['player', 'staff'] }]);
    // the 'player' classification stamp is written only while the row still has NO source
    const typed = syncHarness({ row: own('RiverRat'), lockedSource: 'staff' });
    expect(await typed.sync.sync(7, M)).toBe('skipped_player');
    expect(typed.patched).toEqual([]);
    expect(typed.opts).toEqual([{ refuseSources: ['website', 'player', 'staff'] }]);
  });
});

describe('planNameBackfill (C-18) — only untouched full names and stray dots; never Player, never NULL', () => {
  const r = (id: number, display_name: string | null, stats: object, banned = false): NameRow => ({ id, display_name, stats: JSON.stringify(stats), banned });
  it('plans exactly the approved rows', () => {
    const plan = planNameBackfill([
      r(1, 'John Smith', { masterUserId: M, masterDisplayName: 'John Smith' }),               // (a) -> John S.
      r(2, 'mary ann smith', { masterUserId: M, masterDisplayName: 'Mary Ann Smith' }),       // (a) ci -> Mary S.
      r(3, 'Bo .', { masterUserId: M }),                                                     // (b) -> Bo
      r(4, '? .', { masterUserId: M }),                                                      // (b) no valid word -> skipped
      r(5, 'RiverRat', { masterUserId: M, masterDisplayName: 'John Smith' }),                 // chosen: not a candidate
      r(6, 'John Smith', { masterUserId: M, masterDisplayName: 'John Smith', displayNameSource: 'player' }), // has a source
      r(7, 'John Smith', { masterDisplayName: 'John Smith' }),                                // unlinked
      r(8, 'John Smith', { masterUserId: M, masterDisplayName: 'John Smith', mergedInto: 1 }), // tombstone
      r(9, 'John Smith', { masterUserId: M, masterDisplayName: 'John Smith' }, true),          // banned
      r(10, 'Cher', { masterUserId: M, masterDisplayName: 'Cher' }),                           // one word: not a full name
    ]);
    expect(plan.changes).toEqual([
      { id: 1, old: 'John Smith', next: 'John S.', reason: 'full_name' },
      { id: 2, old: 'mary ann smith', next: 'Mary S.', reason: 'full_name' },
      { id: 3, old: 'Bo .', next: 'Bo', reason: 'stray_dot' },
    ]);
    expect(plan).toMatchObject({ candidates: 4, skipped: { no_valid_name: 1 }, byReason: { full_name: 2, stray_dot: 2 } });
  });

  it('S1 review fix: (c) login_slug - a stored slug becomes "First L." of a real stamped full name, else it is skipped (counted)', () => {
    const plan = planNameBackfill([
      r(1, 'josh.hall2', { masterUserId: M, masterUsername: 'josh.hall2' }),                                   // ticket door, no full name known
      r(2, 'Josh.hall2', { masterUserId: M, masterDisplayName: 'josh.hall2' }),                                // OIDC slug claim
      r(3, 'ann.lee', { masterUserId: M, masterUsername: 'ann.lee', masterDisplayName: 'Ann Lee' }),           // a full name was stamped later
      r(4, 'Ace', { masterUserId: M, masterUsername: 'ace.high' }),                                            // chosen: not the slug
      r(5, 'bo.diddley', { masterUserId: M, masterUsername: 'bo.diddley', displayNameSource: 'player' }),      // has a source
    ]);
    expect(plan.changes).toEqual([{ id: 3, old: 'ann.lee', next: 'Ann L.', reason: 'login_slug' }]);
    expect(plan).toMatchObject({ candidates: 3, skipped: { no_valid_name: 2 }, byReason: { login_slug: 3 } });
    expect(isLoginSlugName('JOSH.HALL2', { masterUsername: 'josh.hall2' })).toBe(true);
    expect(isLoginSlugName('Cher', { masterDisplayName: 'Cher' })).toBe(false);   // a one-word real name is not a slug
    expect(isLoginSlugName('', { masterUsername: 'x.y' })).toBe(false);
  });

  it('ONLINE_NAME_BACKFILL modes', () => {
    expect(nameBackfillMode(undefined)).toBe('off');
    expect(nameBackfillMode('')).toBe('off');
    expect(nameBackfillMode('DRY-RUN')).toBe('dry-run');
    expect(nameBackfillMode('apply')).toBe('apply');
    expect(nameBackfillMode('undo')).toBe('undo');
    expect(nameBackfillMode('yes')).toBe('off');
  });
});

// ---------------------------------------------------------------------------
// PGlite
// ---------------------------------------------------------------------------
let PGlite: any = null;
try { PGlite = process.env.PGLITE_PATH ? require(process.env.PGLITE_PATH).PGlite : null; } catch { PGlite = null; }
const VM_MODULES = typeof (vm as any).SourceTextModule === 'function';
const describeDb = PGlite && VM_MODULES ? describe : describe.skip;

function adapter(db: any): any {
  const query = async (text: string, params?: unknown[]) => {
    const r = await db.query(text, params ?? []);
    return { rows: r.rows, rowCount: (r.affectedRows ?? 0) || r.rows.length };
  };
  return { query, connect: async () => ({ query, release: () => {} }) };
}

describeDb('applyDisplayNameIfUnchanged + runNameBackfill on Postgres (PGlite)', () => {
  jest.setTimeout(60_000);
  let db: any;
  let pool: any;
  const audits: any[] = [];
  const name = async (id: number) => (await pool.query('SELECT display_name, stats FROM users WHERE id = $1', [id])).rows[0];
  beforeEach(async () => {
    db = new PGlite();
    pool = adapter(db);
    await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT, stats TEXT DEFAULT '{}', banned BOOLEAN DEFAULT FALSE)`);
    await pool.query(`CREATE TABLE one_time_ops (op_id TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), detail JSONB)`);
    const ins = (u: string, d: string | null, s: object) => pool.query('INSERT INTO users (username, display_name, stats) VALUES ($1, $2, $3)', [u, d, JSON.stringify(s)]);
    await ins('m:1', 'John Smith', { masterUserId: M, masterDisplayName: 'John Smith', handsPlayed: 4 });
    await ins('m:2', 'Bo .', { masterUserId: OTHER });
    await ins('m:3', 'RiverRat', { masterUserId: OTHER, masterDisplayName: 'Rita Reyes' });
    audits.length = 0;
  });
  afterEach(async () => { await db.close(); });

  it('compare-and-set: writes name + stats patch together; refuses when the name moved', async () => {
    expect(await applyDisplayNameIfUnchanged(pool, 1, 'John Smith', 'John S.', { displayNameSource: 'website', websiteName: 'John S.' })).toBe(true);
    const r = await name(1);
    expect(r.display_name).toBe('John S.');
    expect(JSON.parse(r.stats)).toEqual({ masterUserId: M, masterDisplayName: 'John Smith', handsPlayed: 4, displayNameSource: 'website', websiteName: 'John S.' });
    expect(await applyDisplayNameIfUnchanged(pool, 1, 'John Smith', 'Other', {})).toBe(false);
    expect((await name(1)).display_name).toBe('John S.');
  });

  it('S1 review fix: refuseSources - the locked row\'s source is checked under the lock; a setDisplayName racing the sync keeps the player\'s name for good', async () => {
    // pure CAS guard
    await pool.query(`UPDATE users SET stats = $2 WHERE id = $1`, [1, JSON.stringify({ masterUserId: M, displayNameSource: 'player' })]);
    expect(await applyDisplayNameIfUnchanged(pool, 1, 'John Smith', 'John Smith', { displayNameSource: 'website', websiteName: 'John Smith' }, [], { refuseSources: ['player', 'staff'] })).toBe(false);
    expect(JSON.parse((await name(1)).stats).displayNameSource).toBe('player');
    expect(await applyDisplayNameIfUnchanged(pool, 1, 'John Smith', 'John Smith', { note: 'x' }, [], { refuseSources: ['staff'] })).toBe(true);

    // the race end to end: the sync reads row 3 (no source), then the player saves "Rita R." as her own
    // (setDisplayName: same name, stamp 'player', one locked write) BEFORE the sync's stamp lands.
    await pool.query(`UPDATE users SET display_name = 'Rita R.', stats = $1 WHERE id = 3`, [JSON.stringify({ masterUserId: OTHER })]);
    let raced = false;
    const deps: NameSyncDeps = {
      fetchMe: async () => ({ firstName: 'Rita', lastName: 'Reyes' }),
      readRow: async (id) => {
        const r = (await pool.query('SELECT id, display_name, stats, banned FROM users WHERE id = $1', [id])).rows[0];
        if (!raced) {
          raced = true;
          await pool.query(`UPDATE users SET stats = $2 WHERE id = $1`, [id, JSON.stringify({ masterUserId: OTHER, displayNameSource: 'player' })]);
        }
        return { id: Number(r.id), display_name: r.display_name, stats: r.stats, banned: r.banned };
      },
      applyName: (id, o, n, p, opt) => applyDisplayNameIfUnchanged(pool, id, o, n, p, [], opt),
      followEnabled: () => true,
      onRenamed: () => {},
      log: () => {},
    };
    const sync = createNameSync(deps);
    expect(await sync.sync(3, OTHER)).toBe('raced');
    expect(JSON.parse((await name(3)).stats).displayNameSource).toBe('player');   // NOT stamped back to 'website'
    // the website renames her later: the next sign-in never follows it
    const later = createNameSync({ ...deps, fetchMe: async () => ({ displayName: 'Queen Rita', firstName: 'Rita', lastName: 'Reyes' }) });
    expect(await later.sync(3, OTHER)).toBe('skipped_player');
    expect((await name(3)).display_name).toBe('Rita R.');
  });

  it('dry-run changes no row; apply once with the undo record; a second apply is a no-op; undo restores', async () => {
    const audit = (a: string, b: string, c: any) => audits.push([a, b, c]);
    const dry = await runNameBackfill(pool, 'dry-run', audit, () => {});
    expect(dry).toMatchObject({ status: 'dry_run', candidates: 2, changed: 0 });
    expect((await name(1)).display_name).toBe('John Smith');
    const op = (await pool.query('SELECT detail FROM one_time_ops WHERE op_id = $1', [NAME_BACKFILL_OP_ID])).rows[0].detail;
    expect(op).toMatchObject({ status: 'dry_run', candidates: 2, wouldChange: 2 });

    const applied = await runNameBackfill(pool, 'apply', audit, () => {});
    expect(applied).toMatchObject({ status: 'done', changed: 2 });
    expect((await name(1)).display_name).toBe('John S.');
    expect(JSON.parse((await name(1)).stats)).toMatchObject({ displayNameSource: 'website', websiteName: 'John S.', displayNameBeforeBackfill: 'John Smith', handsPlayed: 4 });
    expect((await name(2)).display_name).toBe('Bo');
    expect((await name(3)).display_name).toBe('RiverRat');
    expect(audits).toEqual([['SYSTEM', 'ONLINE_NAME_BACKFILL', expect.objectContaining({ mode: 'apply', changed: 2 })]]);

    const again = await runNameBackfill(pool, 'apply', audit, () => {});
    expect(again.status).toBe('done');
    expect(audits.length).toBe(1);

    const undone = await runNameBackfill(pool, 'undo', audit, () => {});
    expect(undone).toMatchObject({ status: 'undone', changed: 2 });
    expect((await name(1)).display_name).toBe('John Smith');
    const s1 = JSON.parse((await name(1)).stats);
    expect(s1.displayNameSource).toBe('staff');       // the sign-in follow leaves an undone row alone
    expect(s1.displayNameBeforeBackfill).toBeUndefined();
  });
});
