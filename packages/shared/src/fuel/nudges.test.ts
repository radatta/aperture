import { describe, expect, it } from 'vitest';
import { isNudge, nudgePath, reminderPayload } from '../reminders';
import { addDays, userDueEpoch } from '../dates';
import { FOOD_LEFT_BODY_MAX, foodLeft, foodLeftCopy, logFoodCopy, weighInCopy } from './nudges';
import type { Food, FoodEntry, NutritionTargets } from './types';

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
    calFloor: null,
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
const facts = (
  entries: FoodEntry[],
  over: { partial?: boolean | null; targets?: NutritionTargets[] } = {},
) => ({
  day: DAY,
  targets: over.targets ?? [target()],
  entries,
  meta: over.partial === undefined ? null : { partial: over.partial },
});
const usual = (name: string, cal: number, proteinG: number, order = 1): Food =>
  ({
    id: `f-${name}`,
    deletedAt: null,
    name,
    basis: 'per_serving',
    servingSize: null,
    cal,
    proteinG,
    fatG: 0,
    carbsG: 0,
    allergens: [],
    isUsual: true,
    usualOrder: order,
    defaultAmount: 1,
    archived: false,
    components: null,
  }) as unknown as Food;
const floored = { targets: [target({ calFloor: 1500 })] };
const none = { allergens: [], allergenNotes: '' };

describe('Log food', () => {
  const copy = (entries: FoodEntry[], over = {}) => logFoodCopy(facts(entries, over), at('14:00'));

  it('quiet once anything was eaten or logged since; says which case it is, and names the real time', () => {
    expect(copy([])).toEqual({ title: 'Log food', body: 'Nothing logged today' });
    expect(copy([entry('12:00', 20)])!.body).toBe('Nothing logged since 2pm');
    expect(logFoodCopy(facts([entry('12:00', 20)]), at('13:30'))!.body).toBe(
      'Nothing logged since 1:30pm',
    );
    expect(copy([entry('14:00', 20)])).toBeNull();
    // eaten at noon, logged at 15:00: logging it counts
    expect(copy([entry('12:00', 20, { createdAt: at('15:00') })])).toBeNull();
    // a deleted late entry doesn't
    expect(copy([entry('15:00', 20, { deletedAt: 1 })])).not.toBeNull();
  });
});

describe('Food left', () => {
  it('calories count only against a minimum, from 100 short; protein from 30 g short', () => {
    // 500 cal and 100 g: 1,500 under the target, but with no minimum that isn't short.
    expect(foodLeft(facts([entry('12:00', 100)]))).toBeNull();
    const at1 = (cal: number, p = 100) => foodLeft(facts([entry('12:00', p, { cal })], floored));
    expect(at1(1400)).toEqual({ cal: 100, proteinG: 0, nothing: false });
    expect(at1(1401)).toBeNull();
    expect(at1(1401, 90)).toEqual({ cal: 0, proteinG: 30, nothing: false });
    expect(at1(1401, 91)).toBeNull();
    // A row from before the minimum existed has no such field.
    const old = target();
    delete (old as Partial<NutritionTargets>).calFloor;
    expect(foodLeft(facts([entry('12:00', 100)], { targets: [old] }))).toBeNull();
  });

  it('an empty day goes too; one marked partial doesn’t, and the auto rule never holds it back', () => {
    expect(foodLeft(facts([], floored))).toEqual({ cal: 1500, proteinG: 120, nothing: true });
    expect(foodLeft(facts([entry('12:00', 10, { deletedAt: 1 })]))?.nothing).toBe(true);
    expect(foodLeft(facts([entry('12:00', 10)], { ...floored, partial: true }))).toBeNull();
    // 500 cal is auto-partial, still nudged
    expect(foodLeft(facts([entry('12:00', 10)], { ...floored, partial: null }))).not.toBeNull();
  });

  it('says both gaps and what would cover them, or comes nearest, or just the gaps', () => {
    const left = { cal: 1100, proteinG: 35, nothing: false };
    const foods = [usual('Sample yogurt', 500, 20, 1), usual('Sample rice, cooked', 600, 15, 2)];
    expect(foodLeftCopy(left, foods, none)).toEqual({
      title: 'Fuel',
      body: '1,100 cal to your minimum, 35 g protein to go: Sample yogurt + Sample rice, cooked would cover it',
    });
    expect(foodLeftCopy(left, foods.slice(0, 1), none).body).toBe(
      '1,100 cal to your minimum, 35 g protein to go: Sample yogurt gets you closer',
    );
    expect(foodLeftCopy(left, [], none).body).toBe('1,100 cal to your minimum, 35 g protein to go');
    expect(foodLeftCopy({ ...left, proteinG: 0 }, [], none).body).toBe('1,100 cal to your minimum');
    expect(foodLeftCopy({ cal: 0, proteinG: 35, nothing: true }, [], none).body).toBe(
      'Nothing logged today. 35 g protein to go today',
    );
  });

  it('long names are cut; past the body’s limit fewer foods are named, and it says closer, not covered', () => {
    const long = (c: string) => `Sample ${c.repeat(60)}`;
    const three = ['x', 'y', 'z'].map((c, i) => usual(long(c), 500, 40, i + 1));
    const copy = foodLeftCopy({ cal: 1500, proteinG: 120, nothing: true }, three, none);
    expect(Array.from(copy.body).length).toBeLessThanOrEqual(FOOD_LEFT_BODY_MAX);
    expect(copy.body).toContain('…');
    expect(copy.body.split(' + ')).toHaveLength(2);
    expect(copy.body).toMatch(/gets you closer$/);
  });
});

describe('Weigh in', () => {
  it('from 3 days on with no last day; never weighed, or 2 days: quiet', () => {
    const after = (days: number) => weighInCopy(addDays(DAY, -days), DAY);
    expect(after(2)).toBeNull();
    expect(after(3)).toEqual({ title: 'Weigh in', body: 'No weigh-in for 3 days' });
    expect(after(14)!.body).toBe('No weigh-in for 14 days');
    expect(after(400)!.body).toBe('No weigh-in for 400 days');
    expect(weighInCopy(null, DAY)).toBeNull();
  });
});

it('no live target on the day: neither food nudge', () => {
  const later = [target({ effectiveFrom: '2026-12-01' })];
  const gone = [target({ deletedAt: 5 })];
  for (const targets of [[], later, gone]) {
    expect(logFoodCopy(facts([], { targets }), at('14:00'))).toBeNull();
    expect(foodLeft(facts([entry('12:00', 0)], { targets }))).toBeNull();
  }
});

it('a Fuel nudge is a nudge: alone, opening /fuel or the Body page; a ritual opens Home; a task its modal', () => {
  expect(isNudge('fuelLog') && isNudge('fuelWeighIn') && !isNudge('timed')).toBe(true);
  expect(
    (['fuelProtein', 'fuelWeighIn', 'ritualMorning', 'planned'] as const).map(nudgePath),
  ).toEqual(['/fuel', '/fuel/body', '/', null]);
  const p = reminderPayload(
    [
      {
        kind: 'fuelWeighIn',
        fireAt: at('08:00'),
        taskId: null,
        title: 'Weigh in',
        body: 'x',
        dueTime: null,
      },
    ],
    'https://a.example',
  );
  expect(p.notification.navigate).toBe('https://a.example/fuel/body');
});
