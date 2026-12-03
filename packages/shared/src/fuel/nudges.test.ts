import { describe, expect, it } from 'vitest';
import {
  FUEL_NUDGE_TIMES,
  inNudgeQuietHours,
  isNudge,
  nudgePath,
  reminderPayload,
} from '../reminders';
import { userDueEpoch } from '../dates';
import { fuelNudgeCopy, FUEL_LOG_SINCE } from './nudges';
import type { FoodEntry, NutritionTargets } from './types';

const DAY = '2026-11-04';
const at = (hhmm: string) => userDueEpoch(DAY, hhmm);
const target = (over: Partial<NutritionTargets> = {}): NutritionTargets =>
  ({
    id: 't1',
    userId: 'u',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    effectiveFrom: '2026-01-01',
    cal: 2000,
    proteinG: 120,
    fatG: 60,
    carbsG: 220,
    steps: null,
    note: '',
    ...over,
  }) as NutritionTargets;
const entry = (hhmm: string, proteinG: number, over: Partial<FoodEntry> = {}): FoodEntry =>
  ({
    id: `e${hhmm}`,
    day: DAY,
    createdAt: at(hhmm),
    eatenAt: at(hhmm),
    deletedAt: null,
    cal: 500,
    proteinG,
    fatG: 10,
    carbsG: 50,
    fractionEaten: 1,
    ...over,
  }) as FoodEntry;
const input = (
  entries: FoodEntry[],
  over: { partial?: boolean | null; targets?: NutritionTargets[] } = {},
) => ({
  day: DAY,
  targets: over.targets ?? [target()],
  entries,
  meta: over.partial === undefined ? null : { partial: over.partial },
  since: at(FUEL_LOG_SINCE),
});

describe('fuel nudges', () => {
  it('fuelLog: quiet once anything was eaten or logged at or after 14:00; says which case it is', () => {
    expect(fuelNudgeCopy('fuelLog', input([]))).toEqual({
      title: 'Log food',
      body: 'Nothing logged today',
    });
    expect(fuelNudgeCopy('fuelLog', input([entry('12:00', 20)]))!.body).toBe(
      'Nothing logged since 2 PM',
    );
    expect(fuelNudgeCopy('fuelLog', input([entry('14:00', 20)]))).toBeNull();
    // eaten at noon, logged at 15:00: logging it counts
    expect(
      fuelNudgeCopy('fuelLog', input([entry('12:00', 20, { createdAt: at('15:00') })])),
    ).toBeNull();
    // a deleted late entry doesn't
    expect(fuelNudgeCopy('fuelLog', input([entry('15:00', 20, { deletedAt: 1 })]))).not.toBeNull();
  });

  it('fuelProtein: from 30 g short, on a day with entries, not marked partial; the auto rule never holds it', () => {
    expect(fuelNudgeCopy('fuelProtein', input([entry('12:00', 90)]))).toEqual({
      title: 'Protein',
      body: '30 g protein to go today',
    });
    expect(fuelNudgeCopy('fuelProtein', input([entry('12:00', 91)]))).toBeNull();
    expect(fuelNudgeCopy('fuelProtein', input([]))).toBeNull();
    expect(fuelNudgeCopy('fuelProtein', input([entry('12:00', 10)], { partial: true }))).toBeNull();
    // 500 cal is auto-partial, still nudged
    expect(
      fuelNudgeCopy('fuelProtein', input([entry('12:00', 10)], { partial: null })),
    ).not.toBeNull();
  });

  it('no live target on the day: neither nudge', () => {
    const later = [target({ effectiveFrom: '2026-12-01' })];
    const gone = [target({ deletedAt: 5 })];
    for (const targets of [[], later, gone]) {
      expect(fuelNudgeCopy('fuelLog', input([], { targets }))).toBeNull();
      expect(fuelNudgeCopy('fuelProtein', input([entry('12:00', 0)], { targets }))).toBeNull();
    }
  });

  it('quiet hours run 23:00 to 09:00, and both Fuel times fall outside them', () => {
    for (const t of ['23:00', '23:59', '00:00', '04:30', '08:59'])
      expect(inNudgeQuietHours(t)).toBe(true);
    for (const t of ['09:00', '14:00', '22:59']) expect(inNudgeQuietHours(t)).toBe(false);
    for (const t of Object.values(FUEL_NUDGE_TIMES)) expect(inNudgeQuietHours(t)).toBe(false);
  });

  it('a Fuel nudge is a nudge: alone, opening /fuel; a ritual opens Home; a task its modal', () => {
    expect(isNudge('fuelLog') && isNudge('ritualNight') && !isNudge('timed')).toBe(true);
    expect([nudgePath('fuelProtein'), nudgePath('ritualMorning'), nudgePath('planned')]).toEqual([
      '/fuel',
      '/',
      null,
    ]);
    const p = reminderPayload(
      [
        {
          kind: 'fuelLog',
          fireAt: at('19:00'),
          taskId: null,
          title: 'Log food',
          body: 'x',
          dueTime: null,
        },
      ],
      'https://a.example',
    );
    expect(p.notification.navigate).toBe('https://a.example/fuel');
  });
});
