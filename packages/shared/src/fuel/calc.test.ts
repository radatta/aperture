import { describe, expect, it } from 'vitest';
import {
  dayTotals,
  entryDay,
  macroSplitOf,
  partialOf,
  remainingOf,
  rollingStats,
  statusOf,
  summarizeDay,
  targetsOn,
  toGoText,
} from './calc';
import type { FoodEntry, NutritionTargets } from './types';

const entry = (p: Partial<FoodEntry>): FoodEntry => ({
  id: 'e',
  userId: 'u',
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
  day: '2026-01-05',
  eatenAt: null,
  meal: null,
  foodId: null,
  name: 'x',
  amountText: '',
  amount: null,
  unit: null,
  fractionEaten: 1,
  cal: 0,
  proteinG: 0,
  fatG: 0,
  carbsG: 0,
  source: 'estimate',
  confidence: 'high',
  loggedBy: 'app',
  seq: 0,
  transactionId: null,
  note: '',
  allergens: [],
  ...p,
});

const tv = (
  id: string,
  effectiveFrom: string,
  cal: number,
  deletedAt: number | null = null,
  calFloor: number | null = null,
): NutritionTargets => ({
  id,
  userId: 'u',
  createdAt: 0,
  updatedAt: 0,
  deletedAt,
  effectiveFrom,
  cal,
  proteinG: 100,
  fatG: 60,
  carbsG: 250,
  steps: null,
  fluxDaysPerWeek: null,
  calFloor,
  note: '',
});

describe('fuel calc', () => {
  it('totals apply the fraction eaten and round cal whole, macros to 1 decimal', () => {
    const t = dayTotals([
      entry({ cal: 401, proteinG: 10.33, fatG: 3, carbsG: 50, fractionEaten: 0.5 }),
      entry({ cal: 100.4, proteinG: 1.06, fatG: 0, carbsG: 0 }),
    ]);
    expect(t).toEqual({ cal: 301, proteinG: 6.2, fatG: 1.5, carbsG: 25 });
  });

  it('status bounds are at-least: 97% hit, 85% close', () => {
    expect(statusOf(1940, 2000, false)).toBe('hit');
    expect(statusOf(1939, 2000, false)).toBe('close');
    expect(statusOf(1700, 2000, false)).toBe('close');
    expect(statusOf(1699, 2000, false)).toBe('under');
    expect(statusOf(1699, 2000, true)).toBe('partial');
    expect(statusOf(1699, null, false)).toBeNull();
  });

  it('the calorie minimum: below it a finished day reads below, whatever its share; never an open or partial one', () => {
    expect(statusOf(1499, 2000, false, 1500)).toBe('below');
    expect(statusOf(1500, 2000, false, 1500)).toBe('under');
    expect(statusOf(1750, 2000, false, 1800)).toBe('below'); // 87% of the target: Close without a minimum
    expect(statusOf(800, 2000, true, 1500)).toBe('partial');
    expect(statusOf(100, 2000, false, 0)).toBe('under'); // 0 is off
    const t = [tv('a', '2026-01-01', 2000, null, 1500)];
    const low = [entry({ cal: 1200 })];
    const on = (meta: { partial: boolean | null } | null, entries = low, today?: string) =>
      summarizeDay('2026-01-05', entries, meta, t, null, today).status;
    expect(on(null, low, '2026-01-06')).toBe('below');
    expect(on(null, low, '2026-01-05')).toBe('under'); // today is still open
    expect(on(null, low)).toBe('under'); // no today given: the plain ladder
    const light = [entry({ cal: 700 })];
    expect(on(null, light, '2026-01-06')).toBe('partial');
    expect(on({ partial: false }, light, '2026-01-06')).toBe('below');
    expect(on({ partial: true }, low, '2026-01-06')).toBe('partial');
  });

  it('a below day is tallied apart, counts in the averages and breaks the streak', () => {
    const t = [tv('a', '2026-01-01', 2000, null, 1500)];
    const day = (d: string, cal: number) =>
      summarizeDay(d, [entry({ day: d, cal })], null, t, null, '2026-01-09');
    const s = rollingStats(
      [day('2026-01-05', 2000), day('2026-01-06', 1200), day('2026-01-07', 2000)],
      7,
      '2026-01-08',
    );
    expect(s).toMatchObject({
      daysCounted: 3,
      avgCal: 1733,
      hit: 2,
      under: 0,
      below: 1,
      streak: 1,
    });
  });

  it('partial: an explicit flag wins either way; else under 1000 cal', () => {
    expect(partialOf(true, 3000).effective).toBe(true);
    expect(partialOf(false, 600)).toEqual({ flag: false, auto: true, effective: false });
    expect(partialOf(null, 999).effective).toBe(true);
    expect(partialOf(null, 1000).effective).toBe(false);
  });

  it('targets: the version live on the day judges it; a tie goes to the later id; tombstones ignored', () => {
    const v = [
      tv('A', '2026-01-01', 1600),
      tv('B', '2026-01-10', 2300),
      tv('C', '2026-01-10', 2400),
      tv('D', '2026-01-08', 9999, 5),
    ];
    expect(targetsOn(v, '2025-12-31')).toBeNull();
    expect(targetsOn(v, '2026-01-09')?.cal).toBe(1600);
    expect(targetsOn(v, '2026-01-10')?.cal).toBe(2400);
    expect(summarizeDay('2026-01-09', [entry({ cal: 1750 })], null, v).status).toBe('hit');
    expect(summarizeDay('2026-01-10', [entry({ cal: 1750 })], null, v).status).toBe('under');
  });

  it('remaining goes negative when over; the label says "+X over"; split is by 4/9/4', () => {
    const r = remainingOf(
      { cal: 2000, proteinG: 100, fatG: 60, carbsG: 250 },
      { cal: 2140, proteinG: 80, fatG: 60, carbsG: 300 },
    );
    expect(r).toEqual({ cal: -140, proteinG: 20, fatG: 0, carbsG: -50 });
    expect(toGoText(r.cal)).toBe('+140 over');
    expect(toGoText(620)).toBe('620 cal to go');
    expect(macroSplitOf({ cal: 0, proteinG: 25, fatG: 0, carbsG: 75 })).toEqual({
      proteinPct: 25,
      fatPct: 0,
      carbsPct: 75,
    });
    expect(macroSplitOf({ cal: 0, proteinG: 0, fatG: 0, carbsG: 0 })).toBeNull();
  });

  it('rolling stats leave partial days out of averages and the streak; only an under day breaks it', () => {
    const v = [tv('A', '2026-01-01', 2000)];
    const s = (day: string, cal: number, partial: boolean | null = null) =>
      summarizeDay(day, [entry({ cal, proteinG: cal / 20 })], { partial }, v);
    const days = [
      s('2026-01-01', 1500), // under: before the streak
      s('2026-01-02', 2000), // hit
      s('2026-01-03', 1200, true), // flagged partial: skipped
      s('2026-01-04', 500), // auto-partial: skipped
      s('2026-01-05', 1750), // close
      s('2026-01-07', 1950), // hit (01-06 has no log)
    ];
    const st = rollingStats(days, 7, '2026-01-07');
    expect(st.from).toBe('2026-01-01');
    expect(st.daysCounted).toBe(4);
    expect(st.avgCal).toBe(Math.round((1500 + 2000 + 1750 + 1950) / 4));
    expect([st.hit, st.close, st.under]).toEqual([2, 1, 1]);
    expect(st.streak).toBe(3);
  });

  it('a 01:30 entry on the 2nd lands on the 1st with a 4 am day start', () => {
    const t = Date.UTC(2026, 11, 2, 9, 30); // 01:30 in Los Angeles (PST, UTC-8)
    expect(entryDay(t, 'America/Los_Angeles', 4)).toBe('2026-12-01');
    expect(entryDay(t + 3 * 3_600_000, 'America/Los_Angeles', 4)).toBe('2026-12-02');
  });
});
