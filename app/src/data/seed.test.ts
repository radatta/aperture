import { describe, expect, it } from 'vitest';
import { addDays, dayKey, localEpochFromDayTime } from '@aperture/shared';
import { createStubClient } from './stubClient';

const TODAY = '2026-12-17';

// Which logical day each seeded row of past activity is on, with the app first opened at this moment of `today`.
async function daysAt(now: number, today = TODAY) {
  const api = createStubClient({ seed: true, now: () => now, storageKey: `seed-${now}` });
  const range = { from: addDays(today, -40), to: today };
  const reps = (await api.listTasks()).filter((t) => t.status === 'done' && t.rollId);
  const one = (await api.listTasks()).filter((t) => t.status === 'done' && !t.rollId);
  return {
    done: one.map((t) => dayKey(t.completedAt!, 4)).sort(),
    reps: reps.map((t) => dayKey(t.completedAt!, 4)).sort(),
    sittings: (await api.listSittings()).map((s) => s.day).sort(),
    log: (await api.listLogRange(range)).map((e) => e.day).sort(),
    checks: (await api.listHabitChecks(range)).map((c) => c.date).sort(),
    mocks: (await api.listMocks()).map((m) => m.day).sort(),
    sets: (await api.listFluxSets()).map((x) => x.day).sort(),
    inFuture: [...reps, ...one].filter((t) => t.completedAt! > now).length,
  };
}

describe('the sample data', () => {
  // It once put "3 hours ago" on the day that fell on, so before 7am today's finished task was yesterday's and tests
  // that read today's rows failed (F586).
  it.each(['04:00', '04:01', '05:00', '06:30', '09:00', '13:00', '23:30'])(
    'opened at %s, every past row is on the same day as at 8pm',
    async (hhmm) => {
      const evening = await daysAt(localEpochFromDayTime(TODAY, '20:00'));
      expect(evening.done).toContain(TODAY);
      expect(await daysAt(localEpochFromDayTime(TODAY, hhmm))).toEqual(evening);
    },
  );

  it.each([
    ['2026-03-08', '05:00'],
    ['2026-03-08', '07:30'],
    ['2026-11-01', '03:30'],
  ])('on a day the clocks change (%s), opened at %s, the same', async (day, hhmm) => {
    const evening = await daysAt(localEpochFromDayTime(day, '20:00'), day);
    expect(evening.done).toContain(day);
    expect(await daysAt(localEpochFromDayTime(day, hhmm), day)).toEqual(evening);
  });

  // The second is in the week after the clocks go back, when a day counted back is an hour short.
  it.each([
    [TODAY, '02:00'],
    ['2026-11-04', '03:30'],
  ])('on %s, opened at %s the next morning, still that day’s', async (day, hhmm) => {
    const evening = await daysAt(localEpochFromDayTime(day, '20:00'), day);
    expect(await daysAt(localEpochFromDayTime(addDays(day, 1), hhmm), day)).toEqual(evening);
  });
});
