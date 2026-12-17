import { describe, expect, it } from 'vitest';
import {
  allergenFacts,
  allergenHits,
  checkEatenAt,
  checkFoodInput,
  checkLogItem,
  checkSteps,
  checkTargetsInput,
  comboMacros,
  foldTag,
  foodKey,
  resolveFoods,
  searchFoodList,
} from './foods';
import { FUEL_LIMITS } from './types';
import type { Food } from './types';

const food = (p: Partial<Food>): Food =>
  ({
    id: 'f',
    userId: 'u',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    name: 'x',
    brand: null,
    kind: null,
    basis: 'per_100g',
    servingLabel: null,
    servingSize: null,
    servingUnit: null,
    cal: 0,
    proteinG: 0,
    fatG: 0,
    carbsG: 0,
    sugarG: null,
    fiberG: null,
    sodiumMg: null,
    allergens: [],
    source: 'label',
    sourceUrl: null,
    asOf: null,
    confidence: 'high',
    place: null,
    notes: '',
    isUsual: false,
    usualOrder: 0,
    defaultAmount: null,
    archived: false,
    components: null,
    ...p,
  }) as Food;

describe('fuel foods', () => {
  it('allergen tags fold case, spaces and one plural before matching', () => {
    expect(foldTag(' Sample Tags ')).toBe('sample_tag');
    expect(allergenHits(['Allergen X', 'other'], ['allergen_xs'])).toEqual(['allergen_x']);
    expect(allergenHits(null, ['a'])).toEqual([]);
  });

  it('the dedupe key ignores case, punctuation and accents', () => {
    expect(foodKey("Sample Café's Bar!", 'Fixture  Foods')).toBe(
      foodKey('sample cafes bar', 'fixture foods'),
    );
    expect(foodKey('Bar', null)).not.toBe(foodKey('Bar', 'Brand'));
  });

  it('a combo sums its components at their amounts; a component edit moves the combo', () => {
    const a = food({ id: 'A', cal: 60, proteinG: 3, fatG: 3, carbsG: 5, basis: 'per_100ml' });
    const b = food({ id: 'B', cal: 400, proteinG: 10, fatG: 10, carbsG: 70 });
    const combo = food({
      id: 'C',
      basis: 'per_serving',
      components: [
        { foodId: 'A', amount: 400, unit: 'ml' },
        { foodId: 'B', amount: 50, unit: 'g' },
      ],
    });
    expect(
      comboMacros(
        combo,
        new Map([
          ['A', a],
          ['B', b],
        ]),
      ),
    ).toEqual({ cal: 440, proteinG: 17, fatG: 17, carbsG: 55 });
    const edited = resolveFoods([{ ...a, cal: 70 }, b, combo]).find((f) => f.id === 'C')!;
    expect(edited.cal).toBe(480);
  });

  it('search puts usuals first in their order, then name; skips archived and deleted', () => {
    const list = [
      food({ id: '1', name: 'Sample rice' }),
      food({ id: '2', name: 'Sample yogurt', isUsual: true, usualOrder: 2 }),
      food({ id: '3', name: 'Sample shake', isUsual: true, usualOrder: 1 }),
      food({ id: '4', name: 'Sample old', archived: true }),
      food({ id: '5', name: 'Sample gone', deletedAt: 1 }),
    ];
    expect(searchFoodList(list, { query: 'sample' }).map((f) => f.id)).toEqual(['3', '2', '1']);
    expect(searchFoodList(list, { query: 'yog' }).map((f) => f.id)).toEqual(['2']);
  });

  it('a dish’s numbers are per serving of its batch; a missing batch size is one', () => {
    const part = food({ id: 'A', basis: 'per_100g', cal: 100 });
    const dish = food({
      id: 'D',
      components: [{ foodId: 'A', amount: 800, unit: 'g' }],
      servingSize: 999, // never read once the cooked weight gives one
    });
    const read = (p: Partial<Food>) =>
      resolveFoods([part, { ...dish, ...p }]).find((f) => f.id === 'D')!;
    for (const batchServings of [undefined, null, 1]) expect(read({ batchServings }).cal).toBe(800);
    const pot = read({ batchServings: 4, cookedWeightG: 1000 });
    expect(pot).toMatchObject({ cal: 200, servingSize: 250, servingUnit: 'g' });
    expect(pot.components![0]!.name).toBe(part.name);
  });

  it('a combo’s allergen facts: a component that is gone counts as not published', () => {
    const c = (foodId: string) => ({ foodId, amount: 1, unit: 'serving' as const });
    const known = new Map([['a', { allergens: ['allergen_x'] }]]);
    expect(allergenFacts({ allergens: [], components: [c('a')] }, known)).toEqual({
      tags: ['allergen_x'],
      unpublished: false,
    });
    expect(allergenFacts({ allergens: [], components: [c('a'), c('gone')] }, known)).toEqual({
      tags: ['allergen_x'],
      unpublished: true,
    });
  });

  it('a macro over the cap is refused in the screens’ words, for a food, a log item and targets', () => {
    const over = FUEL_LIMITS.macroMax + 1;
    const item = { name: 'x', cal: 1, proteinG: 1, fatG: 1, carbsG: 1 };
    for (const [k, word] of [
      ['cal', 'cal'],
      ['proteinG', 'protein'],
      ['fatG', 'fat'],
      ['carbsG', 'carbs'],
    ] as const) {
      const why = new RegExp(`^${word} must be a number from 0 to`);
      expect(() => checkLogItem({ ...item, [k]: over })).toThrow(why);
      expect(() => checkFoodInput({ ...item, basis: 'per_serving', [k]: over })).toThrow(why);
      expect(() => checkTargetsInput({ effectiveFrom: '2026-01-01', [k]: over }, null)).toThrow(
        why,
      );
    }
  });

  it('refusals name the problem', () => {
    expect(() => checkLogItem({ name: 'thing' })).toThrow('is not in the library');
    expect(() => checkLogItem({ foodId: 'F', fractionEaten: 0 })).toThrow('fractionEaten');
    expect(() =>
      checkFoodInput({ name: 'x', basis: 'per_100g', cal: -1, proteinG: 0, fatG: 0, carbsG: 0 }),
    ).toThrow('cal must be');
    expect(() => checkTargetsInput({ effectiveFrom: '2026-01-01', cal: 2000 }, null)).toThrow(
      'first targets need',
    );
    expect(
      checkTargetsInput({ effectiveFrom: '2026-01-01', cal: 2100 }, {
        cal: 2000,
        proteinG: 1,
        fatG: 2,
        carbsG: 3,
      } as never),
    ).toEqual({ cal: 2100, proteinG: 1, fatG: 2, carbsG: 3 });
    expect(checkSteps('8123')).toBe(8123);
    expect(checkSteps('8,123')).toBe(8123);
    expect(checkSteps('12,345.0')).toBe(12345);
    expect(() => checkSteps('8123,0')).toThrow('steps'); // a comma decimal, never 81230
    expect(() => checkSteps('81,23')).toThrow('steps');
    expect(checkSteps('8123.0')).toBe(8123);
    expect(checkSteps(8122.6)).toBe(8123);
    expect(() => checkSteps(-1)).toThrow('steps');
    expect(() => checkSteps('12 steps')).toThrow('steps');
    expect(() => checkSteps(Infinity)).toThrow('steps');
    expect(() => checkSteps(200_001)).toThrow('steps');
  });

  it('refuses a value outside each enum, an eatenAt in seconds, and an unbounded amount', () => {
    const item = { name: 'x', cal: 1, proteinG: 0, fatG: 0, carbsG: 0 };
    expect(() => checkLogItem({ ...item, unit: 'oz' as never })).toThrow('unit must be one of');
    expect(() => checkLogItem({ ...item, meal: 'brunch' as never })).toThrow('meal must be one of');
    expect(() => checkLogItem({ ...item, source: 'guess' as never })).toThrow('source must be');
    expect(() => checkLogItem({ ...item, amount: 1e300 })).toThrow('amount must be');
    const food = { name: 'x', basis: 'per_100g' as const, cal: 1, proteinG: 0, fatG: 0, carbsG: 0 };
    expect(() => checkFoodInput({ ...food, kind: 'snack' as never })).toThrow('kind must be');
    expect(() => checkFoodInput({ ...food, servingUnit: 'oz' as never })).toThrow('servingUnit');
    const combo = (c: object) =>
      checkFoodInput({ ...food, kind: 'combo', components: [c] as never });
    expect(() => combo({ foodId: 'f1', amount: 1, unit: 'oz' })).toThrow('unit must be one of');
    expect(() => combo({ foodId: 'f1', amount: 1e300, unit: 'g' })).toThrow('A combo component');
    expect(() => combo({ foodId: 'f1', amount: 50, unit: 'g' })).not.toThrow();
    const many = (n: number) =>
      Array.from({ length: n }, () => ({ foodId: 'f1', amount: 50, unit: 'g' as const }));
    expect(() => checkFoodInput({ ...food, components: many(20) })).not.toThrow();
    expect(() => checkFoodInput({ ...food, components: many(21) })).toThrow('at most 20');
    for (const k of ['batchServings', 'cookedWeightG'] as const)
      for (const v of [0, -1, NaN, Infinity])
        expect(() => checkFoodInput({ ...food, components: many(1), [k]: v })).toThrow(k);
    const now = 1_780_000_000_000;
    expect(() => checkEatenAt(1_780_000_000, now)).toThrow('epoch milliseconds');
    expect(() => checkEatenAt(now + 2 * 86_400_000, now)).toThrow('epoch milliseconds');
    expect(() => checkEatenAt(now - 1000, now)).not.toThrow();
  });
});
