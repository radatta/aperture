import { describe, expect, it } from 'vitest';
import { addDays } from '../dates';
import type { FluxSet } from '../types';
import type { Activity, CheckinPoint } from './bodyTypes';
import { checkinStats, movementWeeks, neckSeries, weighInDue } from './bodySummary';

const MON = '2026-08-17';

const set = (day: string, exerciseId: string, p: Partial<FluxSet> = {}): FluxSet =>
  ({
    id: `${exerciseId}-${day}-${p.avgPeakDeg ?? p.avgErrorDeg ?? 'n'}`,
    userId: 'u',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    day,
    exerciseId,
    kind: 'romReps',
    side: null,
    condition: null,
    count: 5,
    avgPeakDeg: null,
    avgErrorDeg: null,
    rom: { pitch: 0, yaw: 0, roll: 0 },
    calibrated: true,
    delegate: null,
    durationSec: 60,
    completedAt: 0,
    repTaskId: null,
    stoppedEarly: false,
    planned: 5,
    ...p,
  }) as FluxSet;

const act = (
  day: string,
  kind: Activity['kind'],
  minutes: number,
  deletedAt: number | null = null,
) => ({ day, kind, minutes, deletedAt }) as Activity;

describe('movement weeks (T36)', () => {
  it('Monday weeks; a day with three sets is one Flux day; minutes from durations; steps averaged', () => {
    const weeks = movementWeeks({
      from: addDays(MON, -1), // a Sunday: its week starts the Monday before
      to: addDays(MON, 6),
      sets: [
        set(MON, 'cervical-rotation', { durationSec: 120 }),
        set(MON, 'cervical-rotation', { durationSec: 120, avgPeakDeg: 1 }),
        set(MON, 'chin-tuck', { kind: 'holdAtTarget', durationSec: 60 }),
        set(addDays(MON, 6), 'cervical-rotation', { durationSec: 30 }),
        set(addDays(MON, 2), 'cervical-rotation', { durationSec: 600, deletedAt: 1 }),
        set(addDays(MON, -3), 'cervical-rotation', { durationSec: 600 }), // before `from`
      ],
      activities: [
        act(addDays(MON, -1), 'walk', 20),
        act(MON, 'walk', 30),
        act(addDays(MON, 1), 'light_gym', 40),
        act(addDays(MON, 1), 'walk', 90, 5), // deleted
      ],
      days: [
        { day: MON, steps: 4000 },
        { day: addDays(MON, 1), steps: 6000 },
        { day: addDays(MON, 2), steps: null },
      ],
    });
    expect(weeks.map((w) => w.weekStart)).toEqual([addDays(MON, -7), MON]);
    expect(weeks[0]).toMatchObject({
      fluxDays: 0,
      activityMinutes: { walk: 20, light_gym: 0, sport: 0, other: 0 },
      avgSteps: null,
    });
    expect(weeks[1]).toEqual({
      weekStart: MON,
      fluxDays: 2,
      fluxMinutes: 6, // 120 + 120 + 60 + 30 s, rounded
      activityMinutes: { walk: 30, light_gym: 40, sport: 0, other: 0 },
      avgSteps: 5000,
    });
  });
});

describe('neck series (T37)', () => {
  it("the day's mean angle per exercise with its target; count kinds and deleted sets left out", () => {
    const s = neckSeries([
      set(addDays(MON, 1), 'cervical-rotation', { avgPeakDeg: 40 }),
      set(MON, 'cervical-rotation', { avgPeakDeg: 30 }),
      set(MON, 'cervical-rotation', { avgPeakDeg: 35 }),
      set(MON, 'cervical-rotation', { avgPeakDeg: 90, deletedAt: 1 }),
      set(MON, 'cervical-rotation', { avgPeakDeg: null }), // no peak: no point
      set(MON, 'chin-tuck', { kind: 'holdAtTarget', count: 8 }),
      set(MON, 'joint-position-sense', { kind: 'reposition', avgErrorDeg: 4 }),
      set(MON, 'not-an-exercise', { avgPeakDeg: 10 }),
    ]);
    expect(s.map((x) => x.exerciseId)).toEqual(['cervical-rotation', 'joint-position-sense']);
    expect(s[0]).toEqual({
      exerciseId: 'cervical-rotation',
      name: 'Neck Rotation',
      label: 'avg peak',
      betterWhen: 'higher',
      target: 50,
      points: [
        { day: MON, value: 32.5 },
        { day: addDays(MON, 1), value: 40 },
      ],
    });
    expect(s[1]).toMatchObject({
      betterWhen: 'lower',
      target: null,
      points: [{ day: MON, value: 4 }],
    });
  });
});

describe('check-in stats (T38)', () => {
  it('averages skip nulls; stomach-off days counted', () => {
    const p = (day: string, energy: number | null, stomach: 'ok' | 'off' | null): CheckinPoint => ({
      day,
      sleepHours: null,
      sleepQuality: null,
      energy,
      neckPain: null,
      mood: null,
      stomach,
    });
    expect(
      checkinStats([
        p(MON, 2, 'off'),
        p(addDays(MON, 1), null, 'ok'),
        p(addDays(MON, 2), 4, 'off'),
      ]),
    ).toEqual({
      days: 3,
      sleepHours: null,
      sleepQuality: null,
      energy: 3, // not 2: the null is skipped, never a zero
      neckPain: null,
      mood: null,
      stomachOffDays: 2,
    });
  });
});

describe('weigh-in due (T39)', () => {
  it('due at 3 and 13 days; not at 2; quiet at 14 and with none', () => {
    const due = (back: number | null) =>
      weighInDue(back === null ? null : addDays(MON, -back), MON);
    expect([0, 2, 3, 13, 14, 40].map(due)).toEqual([false, false, true, true, false, false]);
    expect(due(null)).toBe(false);
  });
});
