import { describe, expect, it } from 'vitest';
import { suggestFoods } from './suggest';
import type { Food } from './types';

// Invented foods and tags throughout.
const food = (id: string, cal: number, proteinG: number, p: Partial<Food> = {}): Food =>
  ({
    id,
    userId: 'u',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    name: `Sample ${id}`,
    brand: null,
    kind: null,
    basis: 'per_serving',
    servingLabel: null,
    servingSize: null,
    servingUnit: null,
    cal,
    proteinG,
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
    isUsual: true,
    usualOrder: 0,
    defaultAmount: 1,
    archived: false,
    components: null,
    ...p,
  }) as Food;
const none = { allergens: [], allergenNotes: '' };
const avoidX = { allergens: ['allergen_x'], allergenNotes: '' };
const names = (p: ReturnType<typeof suggestFoods>) => p?.names ?? null;

describe('suggestFoods', () => {
  it('covers both gaps with the fewest foods, then the fewest calories past the gap', () => {
    const foods = [
      food('a', 300, 10, { usualOrder: 1 }),
      food('b', 300, 30, { usualOrder: 2 }),
      food('c', 900, 45, { usualOrder: 3 }),
      food('d', 650, 40, { usualOrder: 4 }),
    ];
    const gap = { cal: 600, proteinG: 40 };
    expect(suggestFoods(foods, none, gap)).toEqual({ names: ['Sample d'], covers: true });
    expect(suggestFoods(foods.slice(0, 3), none, gap)).toEqual({
      names: ['Sample c'],
      covers: true,
    });
    expect(suggestFoods(foods.slice(0, 2), none, gap)).toEqual({
      names: ['Sample a', 'Sample b'],
      covers: true,
    });
  });

  it('nothing covers it: the nearest set of at most 3, said not to cover; no food helps: nothing', () => {
    const foods = Array.from({ length: 5 }, (_, i) => food(`f${i}`, 100, 0, { usualOrder: i + 1 }));
    const pick = suggestFoods(foods, none, { cal: 600, proteinG: 0 });
    expect(pick).toEqual({ names: ['Sample f0', 'Sample f1', 'Sample f2'], covers: false });
    // Short on protein alone, and no usual has any.
    expect(suggestFoods(foods, none, { cal: 0, proteinG: 40 })).toBeNull();
    expect(suggestFoods([], none, { cal: 600, proteinG: 40 })).toBeNull();
    expect(suggestFoods(foods, none, { cal: 0, proteinG: 0 })).toBeNull();
    expect(names(suggestFoods(foods, none, { cal: 600, proteinG: 0 }, 1))).toEqual(['Sample f0']);
  });

  it('never names a food that hits the profile’s allergens, or a combo with the hit in a part', () => {
    const hit = food('hit', 600, 40, { usualOrder: 1, allergens: ['Allergen X'] });
    const part = food('part', 600, 40, { isUsual: false, allergens: ['allergen_x'] });
    const combo = food('combo', 0, 0, {
      usualOrder: 2,
      components: [{ foodId: 'part', amount: 1, unit: 'serving' }],
    });
    const ok = food('ok', 100, 5, { usualOrder: 3 });
    const gap = { cal: 600, proteinG: 40 };
    expect(suggestFoods([hit, part, combo, ok], avoidX, gap)).toEqual({
      names: ['Sample ok'],
      covers: false,
    });
    expect(suggestFoods([hit, part, combo], avoidX, gap)).toBeNull();
  });

  it('a food with unknown allergens is left out while the profile lists any, in tags or notes; allowed when it lists none', () => {
    const unknown = food('unknown', 600, 40, { allergens: null });
    const gone = food('gone', 600, 40, {
      components: [{ foodId: 'deleted-part', amount: 1, unit: 'serving' }],
    });
    const gap = { cal: 600, proteinG: 40 };
    expect(suggestFoods([unknown, gone], avoidX, gap)).toBeNull();
    expect(
      suggestFoods([unknown], { allergens: [], allergenNotes: 'a synthetic note' }, gap),
    ).toBeNull();
    expect(names(suggestFoods([unknown], none, gap))).toEqual(['Sample unknown']);
    expect(names(suggestFoods([unknown], null, gap))).toEqual(['Sample unknown']);
  });

  it('a stored combo counts its parts’ macros; a food counts its usual amount', () => {
    const part = food('part', 400, 20, { isUsual: false });
    const combo = food('combo', 0, 0, {
      components: [{ foodId: 'part', amount: 2, unit: 'serving' }],
    });
    expect(suggestFoods([part, combo], none, { cal: 800, proteinG: 40 })).toEqual({
      names: ['Sample combo'],
      covers: true,
    });
    const by100 = food('by100', 100, 10, { basis: 'per_100g', defaultAmount: 400 });
    expect(suggestFoods([by100], none, { cal: 400, proteinG: 40 })?.covers).toBe(true);
  });

  it('only live usuals, and the same answer in any order of the library', () => {
    const foods = [
      food('a', 300, 20, { usualOrder: 1 }),
      food('b', 300, 20, { usualOrder: 1 }),
      food('c', 300, 20, { usualOrder: 2 }),
      food('old', 600, 40, { archived: true }),
      food('gone', 600, 40, { deletedAt: 1 }),
      food('rare', 600, 40, { isUsual: false }),
    ];
    const gap = { cal: 600, proteinG: 40 };
    const want = { names: ['Sample a', 'Sample b'], covers: true };
    expect(suggestFoods(foods, none, gap)).toEqual(want);
    expect(suggestFoods([...foods].reverse(), none, gap)).toEqual(want);
  });
});
