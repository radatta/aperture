import { expect, it } from 'vitest';
import { eatenOf } from './calc';
import { bowlFixture, potFixture } from './dishFixtures';
import { foodInputOf } from './engine';
import { fuelFoodFixtures, FX_ALLERGEN } from './fixtures';
import type { FuelHarness } from './contract';
import type { EntryIngredient } from './dishTypes';
import type { FoodEntry, FuelWriteResult, LogFoodItem, Macros } from './types';

// Dishes: part of the ApiClient contract beside fuelContract, so the stub, the Lambda and handleRpc agree on every
// case, refusal text included. Synthetic foods only.
const DAY = '2026-08-20';
const [BAR, RICE, YOGURT, SHAKE] = fuelFoodFixtures();
const KEYS = ['cal', 'proteinG', 'fatG', 'carbsG'] as const;

// The sum by its own loop, never the code's helper.
export const sumOf = (lines: readonly Macros[]): Macros => {
  const s = { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
  for (const l of lines) {
    s.cal += l.cal;
    s.proteinG += l.proteinG;
    s.fatG += l.fatG;
    s.carbsG += l.carbsG;
  }
  return s;
};
const macros = (m: Macros) => Object.fromEntries(KEYS.map((k) => [k, m[k]]));

export function dishContract(h: FuelHarness) {
  const library = async () => {
    const api = h.api();
    const id = async (f: typeof BAR) => (await api.upsertFood(f!)).food.id;
    const ids = { rice: await id(RICE), yogurt: await id(YOGURT), bar: await id(BAR) };
    const pot = (await api.upsertFood(potFixture(ids))).food;
    return { api, ids, pot };
  };
  const only = (r: FuelWriteResult): FoodEntry & { ingredients: EntryIngredient[] } => {
    const e = r.view.entries.at(-1)!;
    expect(e.ingredients?.length).toBeGreaterThan(0);
    expect(macros(e)).toEqual(sumOf(e.ingredients!)); // whatever was written, the entry is its lines' sum
    return e as FoodEntry & { ingredients: EntryIngredient[] };
  };
  const line = (e: FoodEntry, name: string) => e.ingredients!.find((l) => l.name === name)!;
  const log = async (item: LogFoodItem) => {
    h.advance(5 * 60_000); // past the double-log window
    return h.api().logFood({ day: DAY, items: [item] });
  };

  it('dish: a batch of four reads per serving; servings and grams of it log as one entry with its ingredients', async () => {
    h.at(DAY);
    const { api, pot } = await library();
    expect(pot).toMatchObject({ cal: 340, proteinG: 15.5, fatG: 7.75, carbsG: 52.5 });
    expect(pot).toMatchObject({ servingSize: 300, servingUnit: 'g', batchServings: 4 });
    expect(pot.components!.map((c) => c.name)).toEqual([RICE!.name, YOGURT!.name, BAR!.name]);

    const r = await log({ foodId: pot.id, amount: 1.5, unit: 'serving' });
    expect(r.created).toHaveLength(1);
    const e = only(r);
    expect(e).toMatchObject({ foodId: pot.id, name: pot.name, amountText: '1.5 servings' });
    expect(e.cal).toBe(510);
    expect(e.ingredients.map((l) => [l.name, l.amountText])).toEqual([
      [RICE!.name, '225 g'],
      [YOGURT!.name, '112.5 g'],
      [BAR!.name, '0.8 servings'],
    ]);
    expect(r.view.totals.cal).toBe(510); // once, not once more per ingredient

    const g = only(await log({ foodId: pot.id, amount: 350, unit: 'g' }));
    expect(g.cal).toBeCloseTo((340 * 350) / 300, 9);
    // By name too, as quick add and a name-only log do.
    expect(only(await log({ name: 'demo grain pot' })).cal).toBe(340);
    const days = await api.listFuelDays({ from: DAY, to: DAY });
    expect(days[0]!.entryCount).toBe(3);
  });

  it('dish: grams of a dish with no cooked weight are refused with both ways out; a plain food keeps its guess', async () => {
    h.at(DAY);
    const { api, ids } = await library();
    const bowl = (await api.upsertFood(bowlFixture(ids))).food;
    await expect(log({ foodId: bowl.id, amount: 350, unit: 'g' })).rejects.toThrow(
      'Demo breakfast bowl has no cooked weight: log it in servings, or save its cooked weight',
    );
    expect((await api.getFuelDay({ day: DAY })).entries).toEqual([]);
    const plain = (await api.upsertFood({ ...BAR!, name: 'Sample unsized bar', servingSize: null }))
      .food;
    const r = await log({ foodId: plain.id, amount: 50, unit: 'g' });
    expect(r.view.entries[0]).toMatchObject({ cal: 200, confidence: 'low' });
    expect(r.view.entries[0]!.ingredients ?? null).toBeNull();
  });

  it('dish: one call logs a saved dish with a one-time change, in this portion’s amounts; the saved dish stays', async () => {
    h.at(DAY);
    const { api, ids, pot } = await library();
    const shake = (await api.upsertFood(SHAKE!)).food;
    const before = (await api.exportData()).foods.find((f) => f.id === pot.id);
    const r = await log({
      foodId: pot.id,
      amount: 1.5,
      unit: 'serving',
      ingredients: [
        { foodId: ids.yogurt, amount: 20, unit: 'g' },
        { name: 'sample oat bar', amount: 0 },
        { foodId: shake.id, amount: 1, unit: 'serving' },
      ],
    });
    const e = only(r);
    expect(e.ingredients.map((l) => [l.name, l.amount, l.cal])).toEqual([
      [RICE!.name, 225, 270],
      [YOGURT!.name, 20, 16], // what was said, not 30 and not a batch amount
      [SHAKE!.name, 1, 200],
    ]);
    expect(e).toMatchObject({ amount: 1.5, unit: 'serving', foodId: pot.id });
    expect((await api.exportData()).foods.find((f) => f.id === pot.id)).toEqual(before);

    const no = (ingredients: LogFoodItem['ingredients'], foodId = pot.id) =>
      expect(log({ foodId, ingredients })).rejects;
    await no([{ name: 'Sample pear', amount: 0 }]).toThrow('Sample pear isn’t in Demo grain pot');
    await no([{ foodId: ids.yogurt }]).toThrow(`Say how much ${YOGURT!.name} went into`);
    await no([
      { foodId: ids.yogurt, amount: 1, unit: 'g' },
      { name: YOGURT!.name, amount: 2, unit: 'g' },
    ]).toThrow('is listed twice');
    await no([{ name: 'Sample pear', cal: 50 }]).toThrow('give all of cal, proteinG');
    await no([{ foodId: pot.id }]).toThrow('Demo grain pot is a saved dish');
    await no([{ foodId: ids.bar, amount: 1 }], ids.rice).toThrow('is a single food');
    const twice = (
      await api.upsertFood({
        ...bowlFixture(ids, ' twice'),
        components: [
          { foodId: ids.rice, amount: 50, unit: 'g' },
          { foodId: ids.rice, amount: 60, unit: 'g' },
        ],
      })
    ).food;
    await no([{ foodId: ids.rice, amount: 5, unit: 'g' }], twice.id).toThrow('more than once');
    const zero = [ids.rice, ids.yogurt, ids.bar].map((foodId) => ({ foodId, amount: 0 }));
    await no(zero).toThrow('Demo grain pot needs at least one ingredient');
    expect((await api.getFuelDay({ day: DAY })).entries).toHaveLength(1);
  });

  it('dish: a one-off of several ingredients is one entry, is never matched to a saved dish, and refuses a total', async () => {
    h.at(DAY);
    const { ids, api } = await library();
    const item: LogFoodItem = {
      name: 'Demo grain pot', // a saved dish's name: still a dish of its own
      ingredients: [
        { foodId: ids.rice, amount: 100, unit: 'g' },
        { name: 'sample yogurt', amount: 50, unit: 'g' },
        {
          name: 'Sample pear',
          amountText: 'half of one',
          cal: 50,
          proteinG: 0,
          fatG: 0,
          carbsG: 13,
        },
      ],
    };
    const r = await log(item);
    expect(r.created).toHaveLength(1);
    const e = only(r);
    expect(e).toMatchObject({ foodId: null, cal: 210, amount: 1, amountText: '1 serving' });
    expect(e.ingredients).toHaveLength(3);
    expect(line(e, YOGURT!.name)).toMatchObject({ foodId: ids.yogurt, cal: 40 });
    expect(line(e, 'Sample pear')).toEqual({
      id: expect.any(String) as string,
      foodId: null,
      name: 'Sample pear',
      cal: 50,
      proteinG: 0,
      fatG: 0,
      carbsG: 13,
      amount: null,
      unit: null,
      amountText: 'half of one',
      confidence: 'medium',
      allergens: null,
    });
    // Two goes of one list are one double-log warning.
    const again = await api.logFood({ day: DAY, items: [item] });
    expect(again.warnings.filter((w) => w.kind === 'duplicate')).toHaveLength(1);
    await expect(log({ ...item, cal: 210 })).rejects.toThrow('sum of its ingredients');
    await expect(log({ ingredients: item.ingredients! })).rejects.toThrow('A dish needs a name');
  });

  it('dish: change, remove and add an ingredient; the whole dish by amount, share eaten and back to its recipe', async () => {
    h.at(DAY);
    const { api, ids, pot } = await library();
    const id = (await log({ foodId: pot.id })).created[0]!;
    const patch = (p: Parameters<typeof api.updateFoodEntry>[2]) => api.updateFoodEntry(DAY, id, p);
    let e = only(await patch({ note: 'sample' }));
    const [rice, yogurt, bar] = e.ingredients;

    e = only(await patch({ ingredients: { set: [{ id: rice!.id, amount: 200 }] } }));
    expect(line(e, RICE!.name)).toMatchObject({ amount: 200, amountText: '200 g', cal: 240 });
    expect(line(e, YOGURT!.name)).toEqual(yogurt);
    // Twice the dish keeps the changed line: 400 g, not twice the recipe's.
    e = only(await patch({ amount: 2, unit: 'serving', fractionEaten: 0.8 }));
    expect(line(e, RICE!.name)).toMatchObject({ amount: 400, cal: 480 });
    expect(line(e, BAR!.name)).toMatchObject({ amount: 1, cal: 200 });
    const v = await api.getFuelDay({ day: DAY });
    expect(v.totals.cal).toBe(Math.round(eatenOf(e).cal));
    // The dish's amount first, then the line's own: 50 g is what is in the new portion.
    e = only(
      await patch({ amount: 1, ingredients: { set: [{ id: rice!.id, amount: 50, cal: 70 }] } }),
    );
    expect(line(e, RICE!.name)).toMatchObject({ amount: 50, cal: 70, proteinG: 1.5 });
    e = only(await patch({ ingredients: { remove: [bar!.id, bar!.id] } }));
    expect(e.ingredients).toHaveLength(2);
    const gone = only(await patch({ ingredients: { remove: [bar!.id] } })); // already gone
    expect(gone.ingredients).toEqual(e.ingredients);
    const add = {
      ingredients: { add: [{ foodId: ids.bar, amount: 1, unit: 'serving' as const }] },
    };
    e = only(await patch(add));
    expect(line(e, BAR!.name).cal).toBe(200);

    const no = (p: Parameters<typeof patch>[0]) => expect(patch(p)).rejects;
    await no(add).toThrow(`${BAR!.name} is already in Demo grain pot`); // a retried add
    await no({ amount: null }).toThrow('Demo grain pot needs an amount');
    await no({ cal: 500 }).toThrow('change an ingredient instead');
    await no({ amount: 350, unit: 'g' }).toThrow('is logged in servings');
    await no({ ingredients: { set: [{ id: bar!.id, amount: 1 }] } }).toThrow('has no ingredient');
    await no({ ingredients: { set: [{ id: rice!.id, amount: 0 }] } }).toThrow('remove it');
    await no({ ingredients: { remove: e.ingredients.map((l) => l.id) } }).toThrow(
      'last ingredient',
    );
    await no({ rescale: true, ...add }).toThrow('second call');
    expect((await api.getFuelDay({ day: DAY })).entries[0]).toMatchObject(macros(e));

    const back = await patch({ rescale: true, amount: 350, unit: 'g' });
    expect(back.warnings.some((w) => w.kind === 'note' && /saved recipe/.test(w.text))).toBe(true);
    e = only(back);
    expect(e).toMatchObject({ unit: 'g', amountText: '350 g', fractionEaten: 0.8 });
    expect(e.ingredients).toHaveLength(3);
    expect(e.cal).toBeCloseTo((340 * 350) / 300, 9);
    expect((await api.deleteFoodEntry(DAY, id)).view.totals.cal).toBe(0);

    // A single food stays one: its patch takes no ingredients.
    const single = (await log({ foodId: ids.rice })).created[0]!;
    await expect(
      api.updateFoodEntry(DAY, single, { ingredients: { remove: ['x'] } }),
    ).rejects.toThrow('logged as a single food');
  });

  it('dish: a logged dish reads the same after its recipe, an ingredient food and the dish itself change', async () => {
    h.at(DAY);
    const { api, ids, pot } = await library();
    const e = only(await log({ foodId: pot.id }));
    await api.upsertFood({ ...potFixture(ids), batchServings: 2 });
    await api.upsertFood({ ...RICE!, cal: 999 });
    await api.deleteFood(pot.id);
    expect((await api.getFuelDay({ day: DAY })).entries).toEqual([e]);
    // Its recipe is gone: the amount still scales what was logged, and a rescale says it kept it.
    const r = await api.updateFoodEntry(DAY, e.id, { amount: 2, rescale: true });
    expect(only(r).cal).toBe(680);
    expect(r.warnings.map((w) => w.text)).toEqual([
      'The library food is gone: the snapshot was kept',
    ]);
  });

  it('dish: warns once for an ingredient on the profile’s list and says when one isn’t published', async () => {
    h.at(DAY);
    const { api, ids, pot } = await library();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const kinds = (r: FuelWriteResult) => r.warnings.map((w) => w.kind);
    const r = await log({ foodId: pot.id });
    expect(kinds(r)).toEqual(['allergen']);
    expect(r.warnings[0]!.text).toContain(`(${BAR!.name})`);
    // Left out of this portion, it doesn't warn.
    expect(
      kinds(await log({ foodId: pot.id, ingredients: [{ foodId: ids.bar, amount: 0 }] })),
    ).toEqual([]);
    // One unknown ingredient, whatever the item itself claims.
    const u = await log({
      foodId: pot.id,
      allergens: [],
      ingredients: [{ name: 'Sample pear', cal: 50, proteinG: 0, fatG: 0, carbsG: 13 }],
    });
    expect(kinds(u)).toEqual(['allergen', 'allergens_unpublished']);
    expect(only(u).allergens).toBeNull();
    const pear = line(only(u), 'Sample pear').id;
    // A tagged add to an unknown dish stays unknown; taking the unknown one out makes it known again.
    const rm = await api.updateFoodEntry(DAY, only(u).id, { ingredients: { remove: [pear] } });
    expect(only(rm).allergens).toContain(FX_ALLERGEN);
  });

  it('dish: an entry from a combo with over 30 tags between its parts can be edited', async () => {
    h.at(DAY);
    const api = h.api();
    const part = async (n: number) =>
      (
        await api.upsertFood({
          ...RICE!,
          name: `Sample part ${n}`,
          allergens: Array.from({ length: 20 }, (_, i) => `allergen_${n}_${i}x`),
        })
      ).food.id;
    const dish = (
      await api.upsertFood({
        name: 'Demo many tags',
        basis: 'per_serving',
        cal: 0,
        proteinG: 0,
        fatG: 0,
        carbsG: 0,
        components: [
          { foodId: await part(1), amount: 100, unit: 'g' },
          { foodId: await part(2), amount: 100, unit: 'g' },
        ],
      })
    ).food;
    const r = await api.logFood({ day: DAY, items: [{ foodId: dish.id }] });
    expect(r.view.entries[0]!.allergens).toHaveLength(40);
    const u = await api.updateFoodEntry(DAY, r.created[0]!, { fractionEaten: 0.5 });
    expect(u.view.entries[0]).toMatchObject({ fractionEaten: 0.5, cal: 240 });
    expect(u.view.entries[0]!.allergens).toHaveLength(40);
  });

  it('dish: a read sent back stores nothing it derived; a combo made of dish fields needs components', async () => {
    h.at(DAY);
    const { api, ids, pot } = await library();
    // The four macros a dish's row holds are whatever was sent and never read, so they are left out here.
    const row = async () => {
      const f = (await api.exportData()).foods.find((x) => x.id === pot.id)!;
      return { ...f, cal: 0, proteinG: 0, fatG: 0, carbsG: 0, updatedAt: 0 };
    };
    const stored = await row();
    expect(stored).toMatchObject({ servingSize: null, servingUnit: null, allergens: null });
    expect(stored.components!.every((c) => !('name' in c))).toBe(true);
    await api.upsertFood(foodInputOf(pot));
    expect(await row()).toEqual(stored);
    const echo = {
      ...potFixture(ids),
      id: pot.id,
      allergens: pot.allergens,
      components: pot.components,
    };
    const same = await api.upsertFood({ ...echo, servingSize: 300, servingUnit: 'g' });
    expect(same.warnings).toEqual([]);
    expect(await row()).toEqual(stored);
    const off = await api.upsertFood({ ...echo, cal: 9999, servingSize: 250 });
    expect(off.warnings.map((w) => w.kind)).toEqual(['note']);
    expect(off.food).toMatchObject({ servingSize: 300, cal: 340 }); // its components' sum, not the 9999
    // Its own tag stays; a component's is never kept as its own.
    const own = { ...echo, allergens: [...(pot.allergens ?? []), 'allergen_own'] };
    await api.upsertFood(own);
    expect((await row()).allergens).toEqual(['allergen_own']);
    await api.upsertFood({ ...BAR!, allergens: [] });
    const [now] = await api.searchFoods({ query: 'demo grain pot' });
    expect(now!.allergens).not.toContain(FX_ALLERGEN);
    // No cooked weight, no grams; no components, no batch.
    await api.upsertFood({ ...potFixture(ids), cookedWeightG: null });
    await expect(log({ foodId: pot.id, amount: 300, unit: 'g' })).rejects.toThrow(
      'no cooked weight',
    );
    await expect(api.upsertFood({ ...RICE!, batchServings: 2 })).rejects.toThrow(
      'has no components',
    );
    const plain = await api.upsertFood({ ...RICE!, id: pot.id, name: pot.name, components: null });
    expect(plain.food).toMatchObject({ components: null, batchServings: null, cal: 120 });
  });
}
