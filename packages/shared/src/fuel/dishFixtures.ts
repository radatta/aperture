// Synthetic dishes over the synthetic foods (fixtures.ts): every name starts "Sample " or "Demo ", every tag
// "allergen_", so nothing here can read as anyone's real food (docs/ops/PUBLIC-CONTENT.md).
import type { FoodInput } from './types';

const ZERO = { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
export interface DishPartIds {
  rice: string; // Sample rice, per 100 g
  yogurt: string; // Sample yogurt, per 100 g
  bar: string; // Sample oat bar, per serving
}

// A batch of four servings, 1,200 g cooked: one serving is 300 g and 340 cal (15.5 / 7.75 / 52.5).
export const potFixture = (ids: DishPartIds, tag = ''): FoodInput => ({
  name: `Demo grain pot${tag}`,
  kind: 'combo',
  basis: 'per_serving',
  ...ZERO,
  batchServings: 4,
  cookedWeightG: 1200,
  components: [
    { foodId: ids.rice, amount: 600, unit: 'g' },
    { foodId: ids.yogurt, amount: 300, unit: 'g' },
    { foodId: ids.bar, amount: 2, unit: 'serving' },
  ],
});

// One serving, no batch fields, as every combo saved before they existed: 420 cal (27.5 / 14.5 / 44.5).
export const bowlFixture = (ids: DishPartIds, tag = ''): FoodInput => ({
  name: `Demo breakfast bowl${tag}`,
  kind: 'combo',
  basis: 'per_serving',
  ...ZERO,
  components: [
    { foodId: ids.yogurt, amount: 200, unit: 'g' },
    { foodId: ids.bar, amount: 1, unit: 'serving' },
    { foodId: ids.rice, amount: 50, unit: 'g' },
  ],
});
