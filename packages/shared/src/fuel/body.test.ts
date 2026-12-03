import { describe, expect, it } from 'vitest';
import { addDays } from '../dates';
import {
  bodyDayOf,
  checkActivityInput,
  checkBodyDay,
  checkCheckinPatch,
  checkKg,
  mergeCheckin,
  trendPoints,
  weightRate,
  weightSeries,
} from './body';
import { bodyOf, EMPTY_BODY, TREND_ALPHA } from './bodyTypes';
import type { Activity } from './bodyTypes';

const D = '2026-08-20';

describe('body rules', () => {
  it('kg: bounds, rounded to one decimal', () => {
    expect(checkKg(72.04)).toBe(72);
    expect(checkKg(72.06)).toBe(72.1);
    expect(checkKg(20)).toBe(20);
    expect(checkKg(400)).toBe(400);
    expect(() => checkKg(19.9)).toThrow('kg must be a number from 20 to 400');
    expect(() => checkKg(401)).toThrow('kg must be a number from 20 to 400');
    expect(() => checkKg('72')).toThrow('kg must be');
    expect(() => checkKg(NaN)).toThrow('kg must be');
  });

  it('a day after the calendar date is refused; the calendar date itself is not', () => {
    expect(() => checkBodyDay(D, D)).not.toThrow();
    expect(() => checkBodyDay(addDays(D, -30), D)).not.toThrow();
    expect(() => checkBodyDay(addDays(D, 1), D)).toThrow(`${addDays(D, 1)} is in the future`);
  });

  it('check-in: half-hour sleep, the 1–5 and 0–10 scales, null clears', () => {
    expect(() => checkCheckinPatch({ sleepHours: 7.25 })).toThrow('in half hours');
    expect(() => checkCheckinPatch({ sleepHours: 16.5 })).toThrow('in half hours');
    expect(checkCheckinPatch({ sleepHours: 6.5, sleepQuality: 1, mood: 5 })).toBeTruthy();
    for (const k of ['sleepQuality', 'energy', 'mood']) {
      expect(() => checkCheckinPatch({ [k]: 0 })).toThrow(`${k} must be 1 to 5`);
      expect(() => checkCheckinPatch({ [k]: 6 })).toThrow(`${k} must be 1 to 5`);
      expect(() => checkCheckinPatch({ [k]: 2.5 })).toThrow(`${k} must be 1 to 5`);
    }
    expect(checkCheckinPatch({ neckPain: 0 })).toEqual({ neckPain: 0 });
    expect(() => checkCheckinPatch({ neckPain: -1 })).toThrow('neckPain must be 0 to 10');
    expect(checkCheckinPatch({ energy: null, stomach: null })).toEqual({
      energy: null,
      stomach: null,
    });
    expect(() => checkCheckinPatch([])).toThrow('must be an object');
    expect(() => checkCheckinPatch({ note: 'x'.repeat(501) })).toThrow('Note over 500');
  });

  it('check-in merge: undefined keeps, null clears, all empty is no row', () => {
    const a = mergeCheckin(D, null, { energy: 3 }, 1)!;
    const b = mergeCheckin(D, a, { neckPain: 0, note: '  fine ' }, 2)!;
    expect(b).toMatchObject({ energy: 3, neckPain: 0, note: 'fine', updatedAt: 2 });
    expect(mergeCheckin(D, b, { energy: null, neckPain: null, note: '' }, 3)).toBeNull();
  });

  it('activity: kinds, 1–600 minutes, intensities; a Flux kind refused with the pointer', () => {
    expect(() => checkActivityInput({ kind: 'light_gym', minutes: 600 })).not.toThrow();
    expect(() => checkActivityInput({ kind: 'walk', minutes: 601 })).toThrow('1 to 600');
    expect(() => checkActivityInput({ kind: 'walk', minutes: 1.5 })).toThrow('1 to 600');
    expect(() => checkActivityInput({ kind: 'run', minutes: 10 })).toThrow(
      'kind must be walk, light_gym, sport, other',
    );
    expect(() => checkActivityInput({ kind: 'flux_session', minutes: 10 })).toThrow(
      'log the sets in Flux',
    );
    expect(() => checkActivityInput({ kind: 'walk', minutes: 10, id: 'nope' })).toThrow(
      'Invalid activity id',
    );
    expect(() => checkActivityInput({ kind: 'walk', minutes: 10, neckOk: 'yes' })).toThrow(
      'neckOk must be true, false or null',
    );
    expect(() => checkActivityInput({ kind: 'walk', minutes: 10, cal: 1 })).toThrow(
      'An activity takes no "cal"',
    );
  });
});

describe('weight trend and rate', () => {
  it('daily spacing is the plain α step; a 3-day gap moves it further than a 1-day gap', () => {
    const daily = trendPoints([
      { day: D, kg: 70 },
      { day: addDays(D, 1), kg: 80 },
    ]);
    expect(daily[1]!.trend).toBe(70 + TREND_ALPHA * 10);
    const gap = trendPoints([
      { day: D, kg: 70 },
      { day: addDays(D, 3), kg: 80 },
    ]);
    // 1 − 0.9³ = 0.271
    expect(gap[1]!.trend).toBe(72.7);
    expect(gap[1]!.trend).toBeGreaterThan(daily[1]!.trend);
  });

  it('the trend is seeded at the first weigh-in, in day order whatever the input order', () => {
    const pts = trendPoints([
      { day: addDays(D, 2), kg: 74 },
      { day: D, kg: 72 },
    ]);
    expect(pts.map((p) => p.day)).toEqual([D, addDays(D, 2)]);
    expect(pts[0]!.trend).toBe(72);
  });

  it('rate: null under 4 weigh-ins in 21 days; a straight line returns its weekly slope', () => {
    const line = [0, 7, 14, 20].map((i) => ({ day: addDays(D, i), kg: 75 + i * 0.1 }));
    const to = addDays(D, 20);
    expect(weightRate(line.slice(0, 3), to)).toBeNull();
    expect(weightRate(line, to)).toBe(0.7);
    // A point 21 days back is outside the window.
    const old = [{ day: addDays(D, -1), kg: 90 }, ...line];
    expect(weightRate(old, to)).toBe(0.7);
  });

  it('the series: in-range points only, the latest, and the last trend', () => {
    const s = weightSeries(
      [
        { day: addDays(D, -5), kg: 71 },
        { day: D, kg: 72 },
        { day: addDays(D, 2), kg: 79 },
      ],
      addDays(D, -1),
      D,
    );
    expect(s.points).toEqual([{ day: D, kg: 72, trend: 72 }]);
    expect(s.latest).toEqual({ day: D, kg: 72 });
    expect(s.trend).toBe(72);
    expect(s.ratePerWeek).toBeNull();
  });
});

describe("the day's body block", () => {
  it('live activities only, in the order they happened; a view without body reads empty', () => {
    const base = { userId: 'u', day: D, intensity: null, steps: null, neckOk: null, note: '' };
    const act = (
      id: string,
      createdAt: number,
      startedAt: number | null,
      deletedAt: number | null,
    ) =>
      ({
        ...base,
        id,
        createdAt,
        updatedAt: createdAt,
        deletedAt,
        kind: 'walk',
        minutes: 10,
        startedAt,
        loggedBy: 'app',
      }) as Activity;
    const v = bodyDayOf({
      weighIn: null,
      checkin: null,
      activities: [act('b', 5, null, null), act('a', 9, 1, null), act('c', 1, null, 2)],
    });
    expect(v.activities.map((a) => a.id)).toEqual(['a', 'b']);
    expect(bodyOf({})).toEqual(EMPTY_BODY);
    expect(bodyOf(null)).toEqual(EMPTY_BODY);
  });
});
