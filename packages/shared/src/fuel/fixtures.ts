// Synthetic Fuel fixtures — invented foods, invented allergen tags, invented days. Nothing here is anyone's
// real data (docs/ops/PUBLIC-CONTENT.md). The seed builder takes a tag and a start day so each dev run
// imports foods and entries no earlier run made (a deleted id stays deleted on re-import). A targets id comes from
// its day alone: the dev check gives those its own (seedChunks, scripts/src/devcheck/scenarios/fuel.ts).
import { addDays } from '../dates';
import type { FoodInput } from './types';

export const FX_ALLERGEN = 'allergen_x';
export const FX_OTHER_TAG = 'allergen_y';

export const fuelFoodFixtures = (tag = ''): FoodInput[] => [
  {
    name: `Sample oat bar${tag}`,
    brand: 'Fixture Foods',
    basis: 'per_serving',
    servingLabel: '1 bar',
    servingSize: 40,
    servingUnit: 'g',
    cal: 200,
    proteinG: 10,
    fatG: 8,
    carbsG: 24,
    allergens: [FX_ALLERGEN],
    confidence: 'high',
  },
  {
    name: `Sample rice, cooked${tag}`,
    basis: 'per_100g',
    cal: 120,
    proteinG: 3,
    fatG: 1,
    carbsG: 25,
    allergens: [],
    confidence: 'high',
    isUsual: true,
    usualOrder: 2,
    defaultAmount: 150,
  },
  {
    name: `Sample yogurt${tag}`,
    brand: 'Fixture Dairy',
    basis: 'per_100g',
    cal: 80,
    proteinG: 8,
    fatG: 3,
    carbsG: 4,
    allergens: [FX_OTHER_TAG],
    confidence: 'high',
    isUsual: true,
    usualOrder: 1,
    defaultAmount: 150,
  },
  {
    name: `Sample protein shake${tag}`,
    basis: 'per_serving',
    servingLabel: '1 bottle',
    servingSize: 330,
    servingUnit: 'ml',
    cal: 200,
    proteinG: 25,
    fatG: 5,
    carbsG: 10,
    allergens: null,
    confidence: 'medium',
    isUsual: true,
    usualOrder: 3,
  },
];

// A synthetic seed in the importer's seed shape, round numbers throughout. Days (from `start`): d0 a full
// `under` day at 1200 cal, d1 flagged partial at 1200, d2 auto-partial at 505, d3 a hit at 2000, d4 close at
// 1750; targets set on d2 (so d0 and d1 get the backfill version), 2000 cal.
export function fuelSeedFixture(start = '2026-01-05', tag = '') {
  const d = (n: number) => addDays(start, n);
  const e = (name: string, amount: string, cal: number, p: number, f: number, c: number) => ({
    name: `${name}${tag}`,
    amount,
    cal,
    p,
    f,
    c,
  });
  return {
    days: {
      [d(0)]: {
        date: d(0),
        entries: [
          e('Sample toast', '2 slices', 400, 10, 10, 60),
          e('Sample soup', '1 bowl', 800, 40, 30, 80),
        ],
      },
      [d(1)]: {
        date: d(1),
        entries: [
          e('Sample nuggets', '8 pieces', 800, 40, 50, 40),
          e('Sample fries', '1 serving', 400, 5, 20, 50),
        ],
        partial: true,
        note: 'Only one meal was logged.',
      },
      [d(2)]: {
        date: d(2),
        entries: [
          e('Sample yogurt', '1 tub', 120, 12, 5, 5),
          e('Sample shake', '1 bottle', 200, 25, 5, 10),
          e('Sample toast', '1 slice', 180, 5, 5, 30),
          e('Sample drink', '1 can', 5, 0, 0, 1),
        ],
      },
      [d(3)]: {
        date: d(3),
        entries: [
          e('Sample curry', '1 bowl', 1000, 50, 40, 110),
          e('Sample rice', '2 cups', 400, 8, 2, 88),
          e('Sample shake', '1 bottle', 200, 25, 5, 10),
          e('Sample shake', '1 bottle', 200, 25, 5, 10),
          e('Sample fruit', '1 piece', 200, 2, 0, 50),
        ],
      },
      [d(4)]: { date: d(4), entries: [e('Sample pasta', '1 plate', 1750, 50, 50, 270)] },
    },
    usuals: {
      shake: {
        name: `Sample protein shake${tag}`,
        detail: 'synthetic',
        per: '',
        cal: 200,
        p: 25,
        f: 5,
        c: 10,
        order: 1,
      },
      yogurt: {
        name: `Sample yogurt${tag}`,
        detail: 'synthetic',
        per: 'per 100 g',
        cal: 80,
        p: 8,
        f: 3,
        c: 4,
        order: 2,
        default: 150,
      },
    },
    meta: {
      settings: {
        calTarget: 2000,
        proteinTarget: 100,
        fatTarget: 60,
        carbTarget: 250,
        setOn: d(2),
      },
    },
    weights: {},
  };
}

// A food-library file in the research rows' shape, as a markdown file with a json block.
export function fuelLibraryFixtureMd(tag = ''): string {
  const rows = [
    {
      chain: 'Fixture Grill',
      item: `Sample grilled plate${tag}`,
      serving_label: '1 plate',
      serving_g_or_ml: 300,
      basis: 'per_serving',
      cal: 600,
      protein_g: 50,
      fat_g: 20,
      carbs_g: 50,
      sugar_g: 5,
      sodium_mg: 1000,
      allergens: [FX_ALLERGEN],
      source_url: 'https://example.com/nutrition',
      as_of: 'January 2026',
      confidence: 'high for macros; medium for allergens',
    },
    {
      brand_or_chain: 'Fixture Drinks',
      item: `Sample sparkling drink${tag}`,
      serving_label: '1 can',
      serving_g_or_ml: 355,
      serving_unit: 'ml',
      basis: 'per_serving',
      cal: 5,
      protein_g: 0,
      fat_g: 0,
      carbs_g: 1,
      allergens: null,
      confidence: 'none',
    },
    {
      chain: 'Fixture Grill',
      item: `Sample mystery side${tag}`,
      basis: 'per_serving',
      cal: 300,
      protein_g: null,
      fat_g: 10,
      carbs_g: 40,
    },
  ];
  return `# Synthetic library\n\nSome prose.\n\n\`\`\`json\n${JSON.stringify(rows, null, 1)}\n\`\`\`\n`;
}
