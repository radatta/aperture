// Unit words → a stored unit and a factor to metric. Factors: NIST SP 811 Appendix B.8.
import type { FoodUnit } from './types';

export const G_PER_OZ = 28.34952;
export const G_PER_LB = 453.5924;
export const ML_PER_CUP = 236.5882;
export const ML_PER_FL_OZ = 29.57353;
export const ML_PER_TBSP = 14.78676;
export const ML_PER_TSP = 4.928922;

interface UnitDef {
  unit: FoodUnit;
  factor: number;
}

const DEFS: [string[], UnitDef][] = [
  [['g', 'gram', 'grams', 'gm', 'gms'], { unit: 'g', factor: 1 }],
  [['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'], { unit: 'g', factor: 1000 }],
  [['oz', 'ounce', 'ounces'], { unit: 'g', factor: G_PER_OZ }],
  [['lb', 'lbs', 'pound', 'pounds'], { unit: 'g', factor: G_PER_LB }],
  [['ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres'], { unit: 'ml', factor: 1 }],
  [['l', 'liter', 'liters', 'litre', 'litres'], { unit: 'ml', factor: 1000 }],
  [['fl oz', 'floz', 'fluid ounce', 'fluid ounces'], { unit: 'ml', factor: ML_PER_FL_OZ }],
  [['cup', 'cups'], { unit: 'ml', factor: ML_PER_CUP }],
  [['tbsp', 'tablespoon', 'tablespoons'], { unit: 'ml', factor: ML_PER_TBSP }],
  [['tsp', 'teaspoon', 'teaspoons'], { unit: 'ml', factor: ML_PER_TSP }],
  [['serving', 'servings', 'portion', 'portions'], { unit: 'serving', factor: 1 }],
  [
    [
      'piece',
      'pieces',
      'pc',
      'pcs',
      'slice',
      'slices',
      'link',
      'links',
      'can',
      'cans',
      'bottle',
      'bottles',
      'packet',
      'packets',
      'bar',
      'bars',
      'scoop',
      'scoops',
    ],
    { unit: 'piece', factor: 1 },
  ],
];

export const UNIT_WORDS: ReadonlyMap<string, UnitDef> = new Map(
  DEFS.flatMap(([words, def]) => words.map((w) => [w, def] as const)),
);

// Longest first, so "fl oz" wins over "oz" in a pattern.
export const UNIT_PATTERN = [...UNIT_WORDS.keys()]
  .sort((a, b) => b.length - a.length)
  .map((w) => w.replace(/ /g, '\\s+'))
  .join('|');

// To metric: { amount, unit } with g/ml amounts rounded to 1 decimal.
export function toMetric(n: number, word: string): { amount: number; unit: FoodUnit } | null {
  const def = UNIT_WORDS.get(word.toLowerCase().replace(/\s+/g, ' '));
  if (!def) return null;
  const amount = n * def.factor;
  return {
    amount: def.unit === 'g' || def.unit === 'ml' ? Math.round(amount * 10) / 10 : amount,
    unit: def.unit,
  };
}
