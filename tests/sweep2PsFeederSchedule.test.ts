/**
 * Platform sweep 2 (2026-12-23, group ps) - x3-feeder-schedule.
 *
 * .github/workflows/monthly-qualifier-feeders.yml POSTs the master API's
 * /qualifiers/feeders/cron-run, which (a) runs the monthly feeder only when the
 * UTC day is the 1st and (b) awards a season that has ended. A season's ends_at
 * is a Denver midnight: 07:00Z in winter (fall_2026 ends 2027-01-01 07:00Z),
 * 06:00Z in summer. The old '0 6 1 * *' schedule fired BEFORE the winter
 * boundary, so an on-time run found no ended season (the live API's
 * "ended today in Denver" match, and the merged API's 7-day catch-up, both
 * need ends_at <= now). The new schedule is 09:00Z on the 1st plus a 15:00Z
 * backup on the 2nd (a re-fire 409s quietly; the 2nd's call also raises the
 * admin alert when the 1st awarded nothing).
 *
 * Reads the REAL workflow text (no yaml dependency: the schedule lines are
 * plain `- cron: '...'` entries) and checks the schedule against every season
 * boundary with a small 5-field cron matcher. The CONTROL runs the same checks
 * on the pre-fix schedule and shows what it got wrong.
 */
import fs from 'fs';
import path from 'path';

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'monthly-qualifier-feeders.yml');
const SRC = fs.readFileSync(WORKFLOW, 'utf8');

/** The cron strings under `on: schedule:` (the block ends at workflow_dispatch). */
function scheduleCrons(src: string): string[] {
  const start = src.indexOf('\n  schedule:\n');
  const end = src.indexOf('\n  workflow_dispatch:', start);
  if (start < 0 || end < 0) throw new Error('schedule block not found');
  const block = src.slice(start, end);
  return [...block.matchAll(/^[ \t]*-[ \t]*cron:[ \t]*'([^']+)'[ \t]*$/gm)].map((m) => m[1]);
}

function fieldMatches(field: string, value: number): boolean {
  return field.split(',').some((part) => {
    const [range, stepStr] = part.split('/');
    const step = stepStr ? Number(stepStr) : 1;
    let lo: number;
    let hi: number;
    if (range === '*') { lo = -Infinity; hi = Infinity; }
    else if (range.includes('-')) { [lo, hi] = range.split('-').map(Number); }
    else { lo = Number(range); hi = stepStr ? Infinity : lo; }
    if (value < lo || value > hi) return false;
    return range === '*' ? value % step === 0 : (value - (Number.isFinite(lo) ? lo : 0)) % step === 0;
  });
}

/** Standard 5-field cron, evaluated in UTC (GitHub Actions schedules are UTC). */
function firesAt(cron: string, t: Date): boolean {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`not a 5-field cron: ${cron}`);
  const [min, hour, dom, mon, dow] = f;
  if (!fieldMatches(min, t.getUTCMinutes()) || !fieldMatches(hour, t.getUTCHours()) || !fieldMatches(mon, t.getUTCMonth() + 1)) return false;
  const domOk = fieldMatches(dom, t.getUTCDate());
  const dowOk = fieldMatches(dow, t.getUTCDay());
  // Vixie cron: when BOTH day fields are restricted, either one matches.
  return dom !== '*' && dow !== '*' ? domOk || dowOk : domOk && dowOk;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Every scheduled run time in [from, to). */
function runsBetween(crons: string[], from: number, to: number): number[] {
  const out: number[] = [];
  for (let t = from; t < to; t += MIN) if (crons.some((c) => firesAt(c, new Date(t)))) out.push(t);
  return out;
}

// Denver-midnight season ends (ends_at is exclusive = the next season's start).
const SEASON_ENDS = [
  '2026-07-01T06:00:00Z', // MDT
  '2026-10-01T06:00:00Z', // MDT
  '2027-01-01T07:00:00Z', // MST - fall_2026, the one the old schedule missed
  '2027-04-01T06:00:00Z', // MDT
];
const CATCHUP_DAYS = 7;        // merged API: SEASON_AWARD_CATCHUP_DAYS
const MIN_DELAY_SLACK_H = 12;  // GitHub starts scheduled runs hours late

/** What the schedule gets wrong; [] = fine. */
function problems(crons: string[]): string[] {
  const out: string[] = [];
  if (crons.length === 0) return ['no schedule'];
  for (const iso of SEASON_ENDS) {
    const end = Date.parse(iso);
    const firstUtc = Date.UTC(new Date(end).getUTCFullYear(), new Date(end).getUTCMonth(), 1);
    const secondUtc = firstUtc + DAY;
    const onFirst = runsBetween(crons, firstUtc, secondUtc);
    if (onFirst.length === 0) { out.push(`${iso}: no run on the UTC 1st (the monthly feeder needs one)`); continue; }
    // A run on the 1st before the season ended awards nothing (live API: and
    // never retries that day).
    if (onFirst.some((t) => t < end)) out.push(`${iso}: a run on the 1st comes before the season ends`);
    // Live API: the award needs a call on the UTC 1st, after the end, with
    // room for GitHub's late starts before the UTC day turns.
    const awardable = onFirst.filter((t) => t >= end && secondUtc - t >= MIN_DELAY_SLACK_H * HOUR);
    if (awardable.length === 0) out.push(`${iso}: no run on the 1st after the end with ${MIN_DELAY_SLACK_H} h to spare`);
    // Merged API: a backup a day or more after the end, inside the catch-up
    // window, awards a missed season and raises the admin alert.
    const backup = runsBetween(crons, end + DAY, end + CATCHUP_DAYS * DAY);
    if (backup.length === 0) out.push(`${iso}: no backup run 1-${CATCHUP_DAYS} days after the end`);
  }
  // Every month needs one call on the UTC 1st for the monthly feeder.
  for (let m = 0; m < 12; m++) {
    const first = Date.UTC(2027, m, 1);
    if (runsBetween(crons, first, first + DAY).length === 0) out.push(`month ${m + 1}: no run on the 1st`);
  }
  return out;
}

describe('sweep2 x3-feeder-schedule: the monthly qualifier feeder workflow runs after the season ends', () => {
  it('the schedule is 09:00Z on the 1st plus a 15:00Z backup on the 2nd', () => {
    expect(scheduleCrons(SRC)).toEqual(['0 9 1 * *', '0 15 2 * *']);
    // No other cron line anywhere in the file.
    expect((SRC.match(/^[ \t]*-[ \t]*cron:/gm) || []).length).toBe(2);
  });

  it('every season end (MST and MDT) gets a run on the 1st after it, and a backup inside the catch-up window', () => {
    expect(problems(scheduleCrons(SRC))).toEqual([]);
    // fall_2026 specifically: the first scheduled runs after it ends.
    const end = Date.parse('2027-01-01T07:00:00Z');
    const runs = runsBetween(scheduleCrons(SRC), end - DAY, end + 3 * DAY).map((t) => new Date(t).toISOString());
    expect(runs).toEqual(['2027-01-01T09:00:00.000Z', '2027-01-02T15:00:00.000Z']);
  });

  it('CONTROL: the old 06:00Z schedule ran before the winter season ended and had no backup', () => {
    const p = problems(['0 6 1 * *']);
    expect(p).toContain('2027-01-01T07:00:00Z: a run on the 1st comes before the season ends');
    expect(p).toContain('2027-01-01T07:00:00Z: no run on the 1st after the end with 12 h to spare');
    expect(p).toContain('2027-01-01T07:00:00Z: no backup run 1-7 days after the end');
    // A backup alone never replaces the run on the 1st.
    expect(problems(['0 15 2 * *'])).toContain('month 1: no run on the 1st');
  });

  it('the cron matcher reads the fields it is given', () => {
    expect(firesAt('0 9 1 * *', new Date('2027-01-01T09:00:00Z'))).toBe(true);
    expect(firesAt('0 9 1 * *', new Date('2027-01-01T09:01:00Z'))).toBe(false);
    expect(firesAt('0 9 1 * *', new Date('2027-01-02T09:00:00Z'))).toBe(false);
    expect(firesAt('*/15 9-10 1,2 * *', new Date('2027-01-02T10:45:00Z'))).toBe(true);
    expect(firesAt('0 6 * * 0', new Date('2026-12-27T06:00:00Z'))).toBe(true); // a Sunday
  });

  it('the rest of the workflow is unchanged: manual dispatch, no overlap, the cron-run POST, the success check', () => {
    expect(SRC).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(SRC).toMatch(/^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}\n {2}cancel-in-progress: false$/m);
    expect(SRC).toContain('URL="https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api/qualifiers/feeders/cron-run"');
    expect(SRC).toContain('-H "X-Cron-Secret: $CRON_SECRET"');
    expect(SRC).toContain(`grep -q '"success":true'`);
  });
});
