import { describe, expect, it } from 'vitest';
import { amountWords, parseFoodText, parseItemText, splitFoodText } from './parse';
import { resolveFoods } from './foods';
import { G_PER_OZ, ML_PER_CUP } from './units';
import type { Food, FoodInput } from './types';
import { fuelFoodFixtures, FX_ALLERGEN } from './fixtures';

const lib = (inputs: FoodInput[]): Food[] =>
  inputs.map((f, i) => ({
    id: `F${i}`,
    userId: 'u',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    brand: null,
    kind: null,
    servingLabel: null,
    servingSize: null,
    servingUnit: null,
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
    ...f,
  })) as Food[];

const foods = resolveFoods(lib(fuelFoodFixtures()));

it('grams of a dish: scaled with a cooked weight, else a sentence and no number', () => {
  const bowl = {
    ...fuelFoodFixtures()[0]!,
    name: 'Demo breakfast bowl',
    kind: 'combo' as const,
    servingSize: null,
    servingUnit: null,
    components: [{ foodId: 'F0', amount: 2, unit: 'serving' as const }],
  };
  const read = (f: FoodInput) =>
    parseFoodText('350 g demo breakfast bowl', resolveFoods(lib([fuelFoodFixtures()[0]!, f])))
      .items[0]!;
  const none = read(bowl);
  expect(none.macros).toBeNull();
  expect(none.assumptions.join(' ')).toContain('has no cooked weight: log it in servings');
  expect(read({ ...bowl, cookedWeightG: 700 }).macros!.cal).toBe(200);
});

describe('parse_food pieces', () => {
  it('amount words keep the amount and drop the name', () => {
    expect(amountWords('lentils 2 cups', 'lentils')).toBe('2 cups');
    expect(amountWords('a cup of beans', 'beans')).toBe('a cup');
    expect(amountWords('half a burrito', 'burrito')).toBe('half');
    expect(amountWords('half of a burrito', 'burrito')).toBe('half');
    expect(amountWords('a quarter of the pie', 'pie')).toBe('a quarter');
    expect(amountWords('half of my pie', 'pie')).toBe('half');
    // An article alone is an amount of one, so picking another food keeps that one.
    expect(amountWords('a pear', 'pear')).toBe('a');
    expect(amountWords('my usual porridge', 'porridge')).toBe('');
    expect(amountWords('mystery stew', 'mystery stew')).toBe('');
  });

  it('splits on commas, plus, "and", newlines', () => {
    expect(
      splitFoodText('120g beans + 300 g stew, a pear and 3 biscuits\nhalf the noodles'),
    ).toEqual(['120g beans', '300 g stew', 'a pear', '3 biscuits', 'half the noodles']);
  });

  it('reads units to metric, fractions eaten, and fractions that are amounts', () => {
    expect(parseItemText('6 oz juice')).toMatchObject({
      amount: Math.round(6 * G_PER_OZ * 10) / 10,
      unit: 'g',
      name: 'juice',
    });
    expect(parseItemText('half a pound of carrots')).toMatchObject({
      amount: 226.8, // a literal: body weight converts by the same factor
      unit: 'g',
      fraction: 1,
      name: 'carrots',
    });
    expect(parseItemText('1/2 cup oats')).toMatchObject({
      amount: Math.round(0.5 * ML_PER_CUP * 10) / 10,
      unit: 'ml',
      fraction: 1,
    });
    expect(parseItemText('half the noodles')).toMatchObject({
      fraction: 0.5,
      amount: null,
      name: 'noodles',
    });
    expect(parseItemText('3/4 of a big salad')).toMatchObject({
      fraction: 0.75,
      name: 'big salad',
    });
    expect(parseItemText('60% of the plate')).toMatchObject({ fraction: 0.6, name: 'plate' });
    expect(parseItemText('usual porridge')).toMatchObject({
      usual: true,
      amount: null,
      name: 'porridge',
    });
    expect(parseItemText('3 biscuits')).toMatchObject({
      amount: 3,
      unit: 'piece',
      name: 'biscuits',
    });
    expect(parseItemText('~40 g lentils')).toMatchObject({
      amount: 40,
      unit: 'g',
      name: 'lentils',
    });
    expect(parseItemText('beans 120g')).toMatchObject({ amount: 120, unit: 'g', name: 'beans' });
    expect(parseItemText('2 fl oz juice')).toMatchObject({ amount: 59.1, unit: 'ml' });
    expect(parseItemText('120 peas')).toMatchObject({
      amount: 120,
      unit: 'piece',
      name: 'peas',
    });
  });
});

describe('parse_food against the library', () => {
  it('scales by basis; "usual" takes the default amount', () => {
    const r = parseFoodText('200 g sample rice, usual sample yogurt', foods);
    const [rice, yog] = r.items;
    expect(rice).toMatchObject({ foodId: 'F1', amount: 200, unit: 'g', confidence: 'medium' });
    expect(rice!.macros!.cal).toBeCloseTo(240);
    expect(yog).toMatchObject({ foodId: 'F2', amount: 150, unit: 'g' });
    expect(yog!.macros!.proteinG).toBeCloseTo(12);
    expect(yog!.assumptions.join(' ')).toContain('usual amount');
  });

  it('a library name with a comma or "and" in it is one item, not split at its separator', () => {
    const r = parseFoodText('100 g sample rice, cooked, half a sample oat bar', foods);
    expect(r.items.map((i) => [i.foodId, i.confidence, i.amount, i.fractionEaten])).toEqual([
      ['F1', 'high', 100, 1],
      ['F0', 'high', 1, 0.5],
    ]);
    const both = resolveFoods(
      lib([...fuelFoodFixtures(), { ...fuelFoodFixtures()[0]!, name: 'Beans and greens' }]),
    );
    expect(parseFoodText('beans and greens + a pear', both).items.map((i) => i.foodId)).toEqual([
      'F4',
      null,
    ]);
    const twins = resolveFoods(
      lib([...fuelFoodFixtures(), { ...fuelFoodFixtures()[1]!, brand: 'Other Fixture' }]),
    );
    expect(parseFoodText('sample rice, cooked', twins).items).toHaveLength(1);
    // Without a whole-name match the separator still splits.
    expect(parseFoodText('sample rice, a pear', foods).items).toHaveLength(2);
    // A separator the name doesn't hold never joins: "pears, beans" isn't the food "Pears beans".
    const near = resolveFoods(
      lib([
        { ...fuelFoodFixtures()[0]!, name: 'Pears' },
        { ...fuelFoodFixtures()[0]!, name: 'Beans' },
        { ...fuelFoodFixtures()[0]!, name: 'Pears beans' },
      ]),
    );
    expect(parseFoodText('2 pears, beans', near).items.map((i) => [i.foodId, i.amount])).toEqual([
      ['F0', 2],
      ['F1', 1],
    ]);
  });

  it('a mixed number at the start reads whole; a fraction word inside a name stays in the name', () => {
    expect(parseItemText('1 1/2 cups oats')).toMatchObject({
      amount: Math.round(1.5 * ML_PER_CUP * 10) / 10,
      unit: 'ml',
      name: 'oats',
    });
    const q = resolveFoods(lib([{ ...fuelFoodFixtures()[0]!, name: 'Quarter sample pie' }]));
    expect(parseFoodText('a quarter sample pie', q).items[0]).toMatchObject({
      foodId: 'F0',
      fractionEaten: 1,
      confidence: 'high',
    });
    expect(parseFoodText('a quarter of the quarter sample pie', q).items[0]).toMatchObject({
      foodId: 'F0',
      fractionEaten: 0.25,
    });
    // A name that opens with a fraction word and holds a separator rejoins as one item.
    const h = resolveFoods(lib([{ ...fuelFoodFixtures()[0]!, name: 'Half and half sample' }]));
    const r = parseFoodText('half and half sample', h);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ foodId: 'F0', fractionEaten: 1, confidence: 'high' });
  });

  it('past the item cap, the rest are named in a note, never dropped silently', () => {
    const r = parseFoodText(Array.from({ length: 27 }, (_, i) => `food ${i}`).join(', '), foods);
    expect(r.items).toHaveLength(25);
    expect(r.warnings.find((w) => w.kind === 'note')!.text).toContain('first 25 of 27');
  });

  it('an exact name is high; a serving food counts servings; a fraction is kept apart from the amount', () => {
    const r = parseFoodText('half of 2 Sample oat bar', foods);
    expect(r.items[0]).toMatchObject({
      foodId: 'F0',
      confidence: 'high',
      amount: 2,
      fractionEaten: 0.5,
    });
    expect(r.items[0]!.macros!.cal).toBe(400);
  });

  it('mass against a per-serving food uses the serving size; mass against volume is low and says so', () => {
    const bar = parseFoodText('20 g sample oat bar', foods).items[0]!;
    expect(bar.macros!.cal).toBeCloseTo(100);
    const shake = parseFoodText('170 g sample protein shake', foods).items[0]!;
    expect(shake.confidence).toBe('low');
    expect(shake.assumptions.join(' ')).toContain('g as ml');
  });

  it('several candidates are low with candidates listed; an unknown food has null macros and a warning', () => {
    const r = parseFoodText('sample, 100 g unicorn stew', foods);
    expect(r.items[0]!.confidence).toBe('low');
    expect(r.items[0]!.candidates.length).toBeGreaterThan(1);
    expect(r.items[1]).toMatchObject({
      foodId: null,
      macros: null,
      confidence: 'unknown',
      amount: 100,
    });
    expect(r.warnings.map((w) => w.kind)).toContain('unknown_food');
  });

  it('warns on a profile allergen, and on unpublished tags only when a profile exists', () => {
    expect(
      parseFoodText('sample oat bar', foods, [FX_ALLERGEN.toUpperCase() + 's']).warnings[0]!.kind,
    ).toBe('allergen');
    expect(parseFoodText('sample protein shake', foods, ['other']).warnings[0]!.kind).toBe(
      'allergens_unpublished',
    );
    expect(parseFoodText('sample protein shake', foods, []).warnings).toEqual([]);
  });
});
