import { describe, expect, it } from 'vitest';
import { fmtHour12, userDueEpoch } from './dates';
import {
  inNudgeWindow,
  NUDGE_HOURS_ERROR,
  NUDGE_KEY,
  NUDGE_SETTINGS_DEFAULTS,
  nudgeDayOf,
  nudgePatchError,
  nudgeRearmKeys,
  nudgeSettingsError,
  nudgeSettingsOf,
  nudgeWindow,
} from './nudges';
import { FUEL_NUDGE_TIMES } from './reminders';

const AT = (day: string, hhmm: string) => userDueEpoch(day, hhmm);
const DAY = '2026-11-04';
const NEXT = '2026-11-05';
const H = 3600_000;
const S = NUDGE_SETTINGS_DEFAULTS;
const win = (start: number, end: number, dayStart = 4, day = DAY) =>
  nudgeWindow(day, { nudgeStartHour: start, nudgeEndHour: end }, userDueEpoch, dayStart);

describe('nudge settings', () => {
  it('default to 8am–9pm, a 3 h Log gap and 2 Flux sessions; a missing field reads its default', () => {
    expect(nudgeSettingsOf({})).toEqual({
      nudgeStartHour: 8,
      nudgeEndHour: 21,
      nudgeJournalGapHours: 3,
      nudgeFluxTarget: 2,
    });
    expect(nudgeSettingsOf({ nudgeStartHour: 0, nudgeFluxTarget: 5 })).toEqual({
      ...S,
      nudgeStartHour: 0, // a stored midnight, not a missing value
      nudgeFluxTarget: 5,
    });
  });

  it('take every edge of each range', () => {
    expect(nudgeSettingsError(S)).toBeNull();
    expect(nudgeSettingsError({ ...S, nudgeStartHour: 0, nudgeEndHour: 24 })).toBeNull();
    expect(nudgeSettingsError({ ...S, nudgeJournalGapHours: 1 })).toBeNull();
    expect(nudgeSettingsError({ ...S, nudgeJournalGapHours: 8, nudgeFluxTarget: 6 })).toBeNull();
  });

  it('refuse out of range, a fraction, a non-number, and hours that do not start first', () => {
    expect(nudgeSettingsError({ ...S, nudgeJournalGapHours: 0 })).toMatch(/^Log gap/);
    expect(nudgeSettingsError({ ...S, nudgeFluxTarget: 9 })).toMatch(/^Flux target/);
    expect(nudgeSettingsError({ ...S, nudgeJournalGapHours: 1.5 })).toMatch(/whole number/);
    expect(nudgeSettingsError({ ...S, nudgeEndHour: '21' as unknown as number })).toMatch(
      /^Nudge end hour/,
    );
    expect(nudgeSettingsError({ ...S, nudgeEndHour: 25 })).toMatch(/^Nudge end hour/);
    for (const start of [21, 22])
      expect(nudgeSettingsError({ ...S, nudgeStartHour: start })).toBe(NUDGE_HOURS_ERROR);
  });

  it('a patch is checked on the merged result, and only when it touches one of them', () => {
    // A start past the stored end is refused; the same start with a later end in one patch is fine.
    expect(nudgePatchError(S, { nudgeStartHour: 22 })).toBe(NUDGE_HOURS_ERROR);
    expect(nudgePatchError(S, { nudgeStartHour: 22, nudgeEndHour: 23 })).toBeNull();
    // A bad stored row never blocks an unrelated patch.
    expect(nudgePatchError({ ...S, nudgeFluxTarget: 99 }, {})).toBeNull();
    expect(nudgePatchError({}, { nudgeJournalGapHours: 2 })).toBeNull();
    expect(nudgePatchError({}, { nudgeEndHour: null })).toMatch(/^Nudge end hour/);
  });

  it('a patch re-arms only the nudges whose pace it changes', () => {
    expect(nudgeRearmKeys({}, { nudgeJournalGapHours: 2 })).toEqual(['nudgeJournal']);
    expect(nudgeRearmKeys({}, { nudgeFluxTarget: 3 })).toEqual(['nudgeFlux']);
    expect(nudgeRearmKeys({}, { nudgeEndHour: 22 })).toEqual(['nudgeJournal', 'nudgeFlux']);
    expect(nudgeRearmKeys({}, { nudgeStartHour: 7 })).toEqual(['nudgeJournal', 'nudgeFlux']);
    // A Fuel time the new hours take back in; not one that was in already, or still isn't.
    expect(nudgeRearmKeys({ nudgeEndHour: 19 }, { nudgeEndHour: 20 })).toEqual([
      'nudgeJournal',
      'nudgeFlux',
      'nudgeFuelLog',
    ]);
    expect(nudgeRearmKeys({ nudgeStartHour: 20 }, { nudgeStartHour: 8 })).toEqual([
      'nudgeJournal',
      'nudgeFlux',
      'nudgeFuelLog',
      'nudgeFuelWeighIn',
    ]);
    expect(nudgeRearmKeys({}, { nudgeEndHour: 19 })).toEqual(['nudgeJournal', 'nudgeFlux']);
    // The value it already has, stored or by default, moves nothing.
    expect(nudgeRearmKeys({}, { ...S })).toEqual([]);
    expect(nudgeRearmKeys({ nudgeFluxTarget: 4 }, { nudgeFluxTarget: 4 })).toEqual([]);
  });
});

// The hours never start before the day does, so the day start moves them too.
describe('a patch that moves the day start (P1R1-26)', () => {
  it('re-arms Log and Flux when it widens the hours they run in; not when the hours start later anyway', () => {
    const early = { nudgeStartHour: 3, dayStartHour: 5 };
    expect(nudgeRearmKeys(early, { dayStartHour: 3 })).toEqual(['nudgeJournal', 'nudgeFlux']);
    expect(nudgeRearmKeys({ nudgeStartHour: 8, dayStartHour: 5 }, { dayStartHour: 3 })).toEqual([]);
    expect(nudgeRearmKeys(early, { dayStartHour: 5 })).toEqual([]);
  });

  it('takes a Fuel nudge at the user’s own time back in', () => {
    const was = { nudgeStartHour: 4, dayStartHour: 7, nudgeFuelWeighInTime: '06:30' };
    expect(nudgeRearmKeys(was, { dayStartHour: 6 })).toEqual([
      'nudgeJournal',
      'nudgeFlux',
      'nudgeFuelWeighIn',
    ]);
  });
});

describe('the nudge hours', () => {
  it('start is inside, end is outside; 24 means the next midnight; the start is never before the day start', () => {
    const w = win(8, 21);
    expect(w).toEqual({ start: AT(DAY, '08:00'), end: AT(DAY, '21:00') });
    expect(inNudgeWindow(w.start - 1, w)).toBe(false);
    expect(inNudgeWindow(w.start, w)).toBe(true);
    expect(inNudgeWindow(w.end - 1, w)).toBe(true);
    expect(inNudgeWindow(w.end, w)).toBe(false);
    expect(win(0, 24)).toEqual({ start: AT(DAY, '04:00'), end: AT(NEXT, '00:00') });
    expect(win(0, 24, 0).start).toBe(AT(DAY, '00:00'));
    // Hours over before the day starts: nothing is inside.
    const none = win(0, 3);
    for (let h = 0; h < 24; h++)
      expect(inNudgeWindow(AT(DAY, `${String(h).padStart(2, '0')}:30`), none)).toBe(false);
  });

  it('hold their wall-clock hours across both DST days', () => {
    for (const day of ['2026-03-08', '2026-11-01']) {
      const w = win(8, 21, 4, day);
      expect(w.start).toBe(AT(day, '08:00'));
      expect(w.end - w.start).toBe(13 * H);
    }
  });

  it('every Fuel time sits inside the default hours', () => {
    for (const t of Object.values(FUEL_NUDGE_TIMES))
      expect(inNudgeWindow(AT(DAY, t), win(S.nudgeStartHour, S.nudgeEndHour)), t).toBe(true);
  });

  it('the first two minutes after midnight still belong to the day before', () => {
    expect(nudgeDayOf(AT(DAY, '23:59'))).toBe(DAY);
    expect(nudgeDayOf(AT(NEXT, '00:01'))).toBe(DAY);
    expect(nudgeDayOf(AT(NEXT, '00:02'))).toBe(NEXT);
  });
});

it('the stored dedup keys never change', () => {
  expect(NUDGE_KEY).toEqual({
    fuelLog: 'fuel-log',
    fuelProtein: 'fuel-protein',
    fuelWeighIn: 'fuel-weigh-in',
    habitJournal: 'habit-journal',
    habitFlux: 'habit-flux',
  });
});

it('a whole hour reads like any clock; 0 and 24 are midnight', () => {
  expect([0, 8, 12, 21, 24].map(fmtHour12)).toEqual(['12am', '8am', '12pm', '9pm', '12am']);
});
