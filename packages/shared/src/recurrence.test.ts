import { describe, expect, it } from 'vitest';
import {
  SERIES_MONTH_DAY_ERROR,
  SERIES_OFFSET_ERROR,
  SERIES_TIME_ERROR,
  SERIES_TIME_NEEDS_DUE_ERROR,
  SERIES_TIME_SMALL_HOURS_ERROR,
  SERIES_UNTIL_ERROR,
  occurrenceDueDay,
  occurrenceFields,
  occurrenceId,
  occurrencePlanned,
  seriesCadence,
  seriesDueOn,
  seriesHasOccurrence,
  nextSeriesDays,
} from './recurrence';
import type { Task, TaskPlan, TaskSeries } from './types';
import { addDays } from './dates';
import { createUlid, isUlid } from './ulid';

const base = { userId: 'u', createdAt: 0, updatedAt: 0, deletedAt: null };
const series = (over: Partial<TaskSeries> = {}): TaskSeries => ({
  ...base,
  id: 's1',
  title: 'Weekly report',
  categoryId: null,
  defaultEstimateMin: 60,
  rule: { kind: 'daily' },
  active: true,
  anchorDate: '2026-08-01',
  dueOffsetDays: null,
  until: null,
  ...over,
});
const task = (over: Partial<Task>): Task => ({
  ...base,
  id: 't',
  ...occurrenceFields(series(), '2026-08-04'),
  ...over,
});
const plan = (taskId: string, day: string): TaskPlan => ({
  ...base,
  id: `p-${taskId}`,
  taskId,
  day,
  plannedMinutes: 60,
  order: 1,
});

// Characterization, written before the monthly kind: the four older kinds' due days over a fixed window, as
// literals (never re-derived), so a change to the switch that moves one of them goes red.
describe('seriesDueOn: the older kinds are unchanged', () => {
  const window: string[] = [];
  for (let d = '2026-07-30'; d <= '2026-08-20'; d = addDays(d, 1)) window.push(d);
  const due = (rule: TaskSeries['rule']) =>
    window
      .filter((d) => seriesDueOn(series({ rule, anchorDate: '2026-08-03' }), d))
      .map((d) => d.slice(8));
  it('the four older kinds are due on the same days as before', () => {
    expect(due({ kind: 'daily' })).toEqual(
      '03 04 05 06 07 08 09 10 11 12 13 14 15 16 17 18 19 20'.split(' '),
    );
    expect(due({ kind: 'weekdays' })).toEqual(
      '03 04 05 06 07 10 11 12 13 14 17 18 19 20'.split(' '),
    );
    expect(due({ kind: 'weekly', daysOfWeek: [1, 3] })).toEqual('03 05 10 12 17 19'.split(' '));
    expect(due({ kind: 'everyN', interval: 3 })).toEqual('03 06 09 12 15 18'.split(' '));
    expect(due({ kind: 'everyN', interval: 0 })).toEqual([]);
  });
});

describe('seriesDueOn with until', () => {
  it('spawns through the until day, nothing after', () => {
    const s = series({ until: '2026-08-05' });
    expect(seriesDueOn(s, '2026-08-05')).toBe(true);
    expect(seriesDueOn(s, '2026-08-06')).toBe(false);
  });
  it('an until before the anchor never spawns; legacy rows (no field) are open-ended', () => {
    expect(seriesDueOn(series({ until: '2026-07-31' }), '2026-08-01')).toBe(false);
    const legacy = series();
    delete (legacy as Partial<TaskSeries>).until;
    expect(seriesDueOn(legacy, '2030-01-01')).toBe(true);
  });
  it('the rule still applies inside the window', () => {
    const s = series({ rule: { kind: 'weekly', daysOfWeek: [2] }, until: '2026-08-31' });
    expect(seriesDueOn(s, '2026-08-04')).toBe(true); // a Tuesday
    expect(seriesDueOn(s, '2026-08-05')).toBe(false);
  });
});

describe('occurrenceDueDay', () => {
  it('none without an offset (legacy undefined too), the day itself at 0, later by the offset', () => {
    expect(occurrenceDueDay(series(), '2026-08-04')).toBeNull();
    const legacy = series();
    delete (legacy as Partial<TaskSeries>).dueOffsetDays;
    expect(occurrenceDueDay(legacy, '2026-08-04')).toBeNull();
    expect(occurrenceDueDay(series({ dueOffsetDays: 0 }), '2026-08-04')).toBe('2026-08-04');
    expect(occurrenceDueDay(series({ dueOffsetDays: 1 }), '2026-08-31')).toBe('2026-09-01');
  });
  it('occurrenceFields stamps seriesDay and the due day, untimed and planned', () => {
    const f = occurrenceFields(series({ dueOffsetDays: 2 }), '2026-08-04');
    expect(f).toMatchObject({
      status: 'planned',
      seriesId: 's1',
      seriesDay: '2026-08-04',
      dueDay: '2026-08-06',
      dueTime: null,
      estimateMin: 60,
      reflection: null,
    });
  });
  it('a timed series: offset ≥ 1 spawns planned with the deadline; offset 0 spawns unplanned (D8)', () => {
    expect(
      occurrenceFields(series({ dueOffsetDays: 1, dueTime: '14:00' }), '2026-08-04'),
    ).toMatchObject({
      status: 'planned',
      seriesDay: '2026-08-04',
      dueDay: '2026-08-05',
      dueTime: '14:00',
    });
    expect(
      occurrenceFields(series({ dueOffsetDays: 0, dueTime: '14:00' }), '2026-08-04'),
    ).toMatchObject({ status: 'backlog', dueDay: '2026-08-04', dueTime: '14:00' });
    expect(occurrencePlanned(series({ dueOffsetDays: 1, dueTime: '14:00' }))).toBe(true);
    expect(occurrencePlanned(series({ dueOffsetDays: 0, dueTime: '14:00' }))).toBe(false);
    expect(occurrencePlanned(series({ dueOffsetDays: 0 }))).toBe(true);
    expect(occurrencePlanned(series())).toBe(true);
  });
  it('a stray time with no offset never makes a timed occurrence; a legacy row reads untimed', () => {
    expect(occurrenceFields(series({ dueTime: '14:00' }), '2026-08-04')).toMatchObject({
      status: 'planned',
      dueDay: null,
      dueTime: null,
    });
    const legacy = series({ dueOffsetDays: 1 });
    delete (legacy as Partial<TaskSeries>).dueTime;
    expect(occurrenceFields(legacy, '2026-08-04').dueTime).toBeNull();
  });
});

describe('seriesHasOccurrence', () => {
  it('by seriesDay, whatever the plan rows and status', () => {
    const s = series();
    const t = task({ status: 'backlog' });
    expect(seriesHasOccurrence(s, '2026-08-04', [t], [])).toBe(true);
    expect(seriesHasOccurrence(s, '2026-08-05', [t], [])).toBe(false);
  });
  it("another series' occurrence on the day doesn't count", () => {
    expect(seriesHasOccurrence(series(), '2026-08-04', [task({ seriesId: 's2' })], [])).toBe(false);
  });
  it('a pre-field occurrence (no seriesDay) is known by its plan row on the day', () => {
    const legacy = task({ seriesDay: undefined });
    expect(seriesHasOccurrence(series(), '2026-08-04', [legacy], [plan('t', '2026-08-04')])).toBe(
      true,
    );
    expect(seriesHasOccurrence(series(), '2026-08-04', [legacy], [])).toBe(false);
    expect(seriesHasOccurrence(series(), '2026-08-04', [legacy], [plan('x', '2026-08-04')])).toBe(
      false,
    );
  });
});

describe('seriesCadence', () => {
  it('omitted fields are null; valid ones pass through', () => {
    expect(seriesCadence({}, 4)).toEqual({ dueOffsetDays: null, until: null, dueTime: null });
    expect(seriesCadence({ dueOffsetDays: 0, until: '2026-11-30' }, 4)).toEqual({
      dueOffsetDays: 0,
      until: '2026-11-30',
      dueTime: null,
    });
    expect(seriesCadence({ dueOffsetDays: 1, dueTime: '14:00' }, 4)).toEqual({
      dueOffsetDays: 1,
      until: null,
      dueTime: '14:00',
    });
  });
  it('a negative or fractional offset, or a malformed until, throws', () => {
    expect(() => seriesCadence({ dueOffsetDays: -1 }, 4)).toThrow(SERIES_OFFSET_ERROR);
    expect(() => seriesCadence({ dueOffsetDays: 1.5 }, 4)).toThrow(SERIES_OFFSET_ERROR);
    expect(() => seriesCadence({ until: '2026-2-5' }, 4)).toThrow(SERIES_UNTIL_ERROR);
    expect(() => seriesCadence({ until: '2026-02-30' }, 4)).toThrow(SERIES_UNTIL_ERROR);
  });
  it('a malformed time, or a time with no due offset, throws (D8)', () => {
    for (const t of ['25:00', '2pm', '14:00:00', '9:00', ''])
      expect(() => seriesCadence({ dueOffsetDays: 1, dueTime: t }, 4)).toThrow(SERIES_TIME_ERROR);
    expect(() =>
      seriesCadence({ dueOffsetDays: 1, dueTime: 1400 as unknown as string }, 4),
    ).toThrow(SERIES_TIME_ERROR);
    expect(() => seriesCadence({ dueTime: '14:00' }, 4)).toThrow(SERIES_TIME_NEEDS_DUE_ERROR);
    expect(() => seriesCadence({ dueOffsetDays: null, dueTime: '14:00' }, 4)).toThrow(
      SERIES_TIME_NEEDS_DUE_ERROR,
    );
  });
  it('same day before the day start throws; the next day, or after the start, is fine (D8)', () => {
    expect(() => seriesCadence({ dueOffsetDays: 0, dueTime: '02:00' }, 4)).toThrow(
      SERIES_TIME_SMALL_HOURS_ERROR,
    );
    expect(seriesCadence({ dueOffsetDays: 0, dueTime: '04:00' }, 4).dueTime).toBe('04:00');
    expect(seriesCadence({ dueOffsetDays: 1, dueTime: '02:00' }, 4).dueTime).toBe('02:00');
    expect(seriesCadence({ dueOffsetDays: 0, dueTime: '02:00' }, 0).dueTime).toBe('02:00');
  });
});

describe('seriesDueOn: monthly', () => {
  const monthly = (day: number, over: Partial<TaskSeries> = {}) =>
    series({ rule: { kind: 'monthly', day }, anchorDate: '2026-01-01', ...over });
  // Month lengths as literals (never from a date helper), 2026–2029; 2028 is the leap year.
  const LENGTHS: Record<number, number[]> = {
    2026: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
    2027: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
    2028: [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
    2029: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
  };
  const key = (y: number, m: number, d: number) =>
    `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  it('monthly: one due day in every month, the rule day or the month end when shorter', () => {
    for (let day = 1; day <= 31; day++) {
      const s = monthly(day);
      for (const [y, lengths] of Object.entries(LENGTHS)) {
        lengths.forEach((len, i) => {
          const dueDays: number[] = [];
          for (let d = 1; d <= len; d++)
            if (seriesDueOn(s, key(Number(y), i + 1, d))) dueDays.push(d);
          expect(dueDays, `day ${day} in ${y}-${i + 1}`).toEqual([Math.min(day, len)]);
        });
      }
    }
  });

  it('monthly day 31 lands on Feb 28 in 2027 and Feb 29 in 2028, and on the 30th of a 30-day month', () => {
    const s = monthly(31);
    expect(seriesDueOn(s, '2027-02-28')).toBe(true);
    expect(seriesDueOn(s, '2028-02-28')).toBe(false);
    expect(seriesDueOn(s, '2028-02-29')).toBe(true);
    expect(seriesDueOn(s, '2027-04-30')).toBe(true);
    expect(seriesDueOn(s, '2027-04-29')).toBe(false);
    expect(seriesDueOn(s, '2027-05-30')).toBe(false);
    expect(seriesDueOn(s, '2027-05-31')).toBe(true);
  });

  it('monthly day 29 and 30 in February: the last day, leap or not', () => {
    for (const day of [29, 30]) {
      expect(seriesDueOn(monthly(day), '2027-02-28')).toBe(true);
      expect(seriesDueOn(monthly(day), '2028-02-28')).toBe(false);
      expect(seriesDueOn(monthly(day), '2028-02-29')).toBe(true);
    }
    expect(seriesDueOn(monthly(29), '2027-03-29')).toBe(true);
    expect(seriesDueOn(monthly(28), '2028-02-29')).toBe(false);
  });

  it('monthly starts at the anchor and stops after until', () => {
    const s = monthly(20, { anchorDate: '2026-12-21', until: '2027-03-19' });
    expect(seriesDueOn(s, '2026-12-20')).toBe(false);
    expect(seriesDueOn(s, '2027-01-20')).toBe(true);
    expect(seriesDueOn(s, '2027-02-20')).toBe(true);
    expect(seriesDueOn(s, '2027-03-20')).toBe(false);
    expect(seriesDueOn(monthly(20, { until: '2027-03-20' }), '2027-03-20')).toBe(true);
  });

  it('a stored monthly day that is not 1 to 31 is never due; an unknown kind is never due', () => {
    for (const day of [0, 32, 1.5, '31', null]) {
      const s = series({ rule: { kind: 'monthly', day } as unknown as TaskSeries['rule'] });
      for (const d of ['2027-01-31', '2027-02-28', '2027-04-30', '2027-01-01'])
        expect(seriesDueOn(s, d), `day ${String(day)} on ${d}`).toBe(false);
    }
    const yearly = series({ rule: { kind: 'yearly' } as unknown as TaskSeries['rule'] });
    expect(() => seriesDueOn(yearly, '2027-01-01')).not.toThrow();
    expect(seriesDueOn(yearly, '2027-01-01')).toBe(false);
  });
});

describe('seriesCadence: the monthly day', () => {
  it('seriesCadence refuses a monthly day outside 1 to 31 and leaves other rules alone', () => {
    for (const day of [0, 32, 1.5, -1, '20', undefined]) {
      const rule = { kind: 'monthly', day } as unknown as TaskSeries['rule'];
      expect(() => seriesCadence({ rule }, 4), `day ${String(day)}`).toThrow(
        SERIES_MONTH_DAY_ERROR,
      );
    }
    for (const day of [1, 20, 31])
      expect(seriesCadence({ rule: { kind: 'monthly', day } }, 4)).toEqual({
        dueOffsetDays: null,
        until: null,
        dueTime: null,
      });
    expect(() => seriesCadence({ rule: { kind: 'everyN', interval: 3 } }, 4)).not.toThrow();
    expect(() => seriesCadence({ rule: { kind: 'weekly', daysOfWeek: [1] } }, 4)).not.toThrow();
    expect(() => seriesCadence({}, 4)).not.toThrow();
  });
});

describe('nextSeriesDays', () => {
  const rule = (day: number): TaskSeries['rule'] => ({ kind: 'monthly', day });
  it('nextSeriesDays lists the next due days inside the anchor and until, and stops at its horizon', () => {
    const s = { rule: rule(20), anchorDate: '2026-12-02', until: null };
    expect(nextSeriesDays(s, '2026-12-02', 3)).toEqual(['2026-12-20', '2027-01-20', '2027-02-20']);
    expect(nextSeriesDays(s, '2026-12-20', 2)).toEqual(['2026-12-20', '2027-01-20']);
    expect(nextSeriesDays(s, '2026-11-01', 1)).toEqual(['2026-12-20']);
    const last = { rule: rule(31), anchorDate: '2027-01-01', until: null };
    expect(nextSeriesDays(last, '2027-01-30', 3)).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
    ]);
    expect(nextSeriesDays({ ...last, anchorDate: '2028-01-01' }, '2028-01-30', 2)).toEqual([
      '2028-01-31',
      '2028-02-29',
    ]);
    expect(nextSeriesDays({ ...s, until: '2027-01-20' }, '2026-12-02', 3)).toEqual([
      '2026-12-20',
      '2027-01-20',
    ]);
    expect(nextSeriesDays({ ...s, until: '2026-12-10' }, '2026-12-02', 3)).toEqual([]);
    const sparse = {
      rule: { kind: 'everyN', interval: 400 } as const,
      anchorDate: '2026-01-01',
      until: null,
    };
    expect(nextSeriesDays(sparse, '2026-01-02', 1)).toEqual([]);
  });
});

describe('occurrenceId', () => {
  const mint = createUlid(() => Date.UTC(2026, 7, 1, 12));
  const [a, b] = [mint(), mint()]; // the same millisecond: the closest two series ids get

  it('occurrenceId is a ULID fixed by the series and the day', () => {
    const id = occurrenceId(a, '2026-08-04');
    expect(isUlid(id)).toBe(true);
    expect(occurrenceId(a, '2026-08-04')).toBe(id);
    expect(occurrenceId(a, '2026-08-05')).not.toBe(id);
    expect(occurrenceId(b, '2026-08-04')).not.toBe(id);
    expect(occurrenceId(a, '2026-08-05') > id).toBe(true); // a later day sorts later, like any task
  });
  it('occurrenceId of a series id that is no ULID is still one per day', () => {
    expect(occurrenceId('s1', '2026-08-04')).toBe('s1.2026-08-04');
  });
});
