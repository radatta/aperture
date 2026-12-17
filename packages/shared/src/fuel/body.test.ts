import { describe, expect, it } from 'vitest';
import { USER_TIME_ZONE, addDays } from '../dates';
import {
  bodyDayLb,
  bodyDayOf,
  checkActivityInput,
  checkBodyDay,
  checkCheckinPatch,
  checkinEmpty,
  checkKg,
  checkLb,
  checkStartedOnDay,
  checkWeighInInput,
  kgToLb,
  lbToKg,
  liveWeighIns,
  mergeCheckin,
  trendPoints,
  weightRate,
  weightSeries,
  weightSeriesLb,
} from './body';
import { BODY_LIMITS, bodyOf, EMPTY_BODY, TREND_ALPHA } from './bodyTypes';
import type { Activity } from './bodyTypes';

const D = '2026-08-20';

describe('body rules', () => {
  it('kg: bounds, rounded to two decimals', () => {
    expect(checkKg(72.004)).toBe(72);
    expect(checkKg(72.006)).toBe(72.01);
    expect(checkKg(20)).toBe(20);
    expect(checkKg(400)).toBe(400);
    expect(() => checkKg(19.9)).toThrow('kg must be a number from 20 to 400');
    expect(() => checkKg(401)).toThrow('kg must be a number from 20 to 400');
    expect(() => checkKg('72')).toThrow('kg must be');
    expect(() => checkKg(NaN)).toThrow('kg must be');
  });

  it('lb: every tenth in the bounds reads back as typed, through what is stored', () => {
    const bad: number[] = [];
    for (let i = BODY_LIMITS.lbMin * 10; i <= BODY_LIMITS.lbMax * 10; i++) {
      const lb = i / 10;
      // checkKg is what the store runs, and refuses a kg outside its own bounds
      if (kgToLb(checkKg(lbToKg(checkLb(lb)))) !== lb) bad.push(lb);
    }
    expect(bad).toEqual([]);
    expect(checkLb(160.44)).toBe(160.4);
    for (const x of [44.9, 880.1, NaN, '160', null])
      expect(() => checkLb(x)).toThrow('lb must be a number from 45 to 880');
  });

  it('lb: a row stored with one decimal shows the same lb after it is saved again', () => {
    const bad: number[] = [];
    for (let i = 205; i <= 3990; i++) {
      const lb = kgToLb(checkKg(i / 10));
      if (kgToLb(lbToKg(lb)) !== lb) bad.push(i / 10);
    }
    expect(bad).toEqual([]);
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

  it('check-in merge: undefined keeps, null clears, all empty stays a row that reads as none', () => {
    const a = mergeCheckin(D, null, { energy: 3 }, 1);
    const b = mergeCheckin(D, a, { neckPain: 0, note: '  fine ' }, 2);
    expect(b).toMatchObject({ energy: 3, neckPain: 0, note: 'fine', updatedAt: 2 });
    const empty = mergeCheckin(D, b, { energy: null, neckPain: null, note: '' }, 3);
    expect(checkinEmpty(empty)).toBe(true);
    expect(bodyDayOf({ weighIn: null, checkin: empty, activities: [] }).checkin).toBeNull();
  });

  it('a cleared weigh-in is a tombstone: no view, no series point', () => {
    const w = {
      day: D,
      kg: 74,
      measuredAt: null,
      context: '',
      note: '',
      loggedBy: 'app' as const,
      updatedAt: 1,
    };
    const gone = { ...w, deletedAt: 2 };
    expect(bodyDayOf({ weighIn: gone, checkin: null, activities: [] }).weighIn).toBeNull();
    expect(
      bodyDayOf({ weighIn: { ...w, deletedAt: null }, checkin: null, activities: [] }).weighIn,
    ).toMatchObject({ kg: 74 });
    expect(
      liveWeighIns([gone, { ...w, day: addDays(D, 1), deletedAt: null }]).map((x) => x.day),
    ).toEqual([addDays(D, 1)]);
  });

  it('loggedBy and startedAt: a bad source is refused; startedAt must fall on the day', () => {
    expect(() => checkActivityInput({ kind: 'walk', minutes: 10, loggedBy: 'bot' })).toThrow(
      'loggedBy must be app, mcp, import',
    );
    expect(() => checkWeighInInput({ kg: 74, loggedBy: 'bot' })).toThrow('loggedBy must be');
    const t = Date.parse(`${D}T20:00:00Z`); // early afternoon in the user's zone
    expect(() => checkStartedOnDay(t, D, USER_TIME_ZONE, 4)).not.toThrow();
    expect(() => checkStartedOnDay(t, addDays(D, -1), USER_TIME_ZONE, 4)).toThrow(
      `startedAt is not on ${addDays(D, -1)}`,
    );
    // 01:30 the next morning: the app day is D, the calendar date the next; both are accepted.
    const late = t + 12.5 * 3_600_000;
    expect(() => checkStartedOnDay(late, D, USER_TIME_ZONE, 4)).not.toThrow();
    expect(() => checkStartedOnDay(late, addDays(D, 1), USER_TIME_ZONE, 4)).not.toThrow();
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
    expect(gap[1]!.trend).toBe(72.71);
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

  it('the series in lb: one weigh-in is its own trend; the rate in lb a week, never −0; empty is nulls', () => {
    const bad: number[] = [];
    for (let i = 1500; i <= 1700; i++) {
      const s = weightSeriesLb(weightSeries([{ day: D, kg: lbToKg(i / 10) }], D, D));
      if (s.trendLb !== i / 10 || s.latest!.lb !== i / 10) bad.push(i / 10);
    }
    expect(bad).toEqual([]);
    const line = [0, 7, 14, 20].map((i) => ({ day: addDays(D, i), kg: 75 - i * 0.1 }));
    const down = weightSeriesLb(weightSeries(line, D, addDays(D, 20)));
    expect(down.ratePerWeekLb).toBe(-1.5); // −0.7 kg a week
    expect(down.points[0]).toEqual({ day: D, lb: 165.3, trendLb: 165.3 });
    expect(Object.is(kgToLb(-0.01), 0)).toBe(true);
    expect(weightSeriesLb(weightSeries([], D, D))).toEqual({
      from: D,
      to: D,
      points: [],
      latest: null,
      trendLb: null,
      ratePerWeekLb: null,
    });
    expect(bodyDayLb(EMPTY_BODY)).toEqual(EMPTY_BODY);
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
