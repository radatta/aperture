import { describe, expect, it } from 'vitest';
import { sumOf } from './dishContract';
import { bowlFixture, potFixture } from './dishFixtures';
import type { DishPartIds } from './dishFixtures';
import { FuelEngine } from './engine';
import { fuelFoodFixtures, FX_ALLERGEN, FX_OTHER_TAG } from './fixtures';
import { resolveFoods, scaleFood } from './foods';
import { emptyFuelTables, MemoryFuelStore } from './memoryStore';
import { FUEL_LIMITS } from './types';
import type { Food, FoodEntry, FoodInput, LogFoodItem } from './types';
import { createUlid } from '../ulid';
import { USER_TIME_ZONE } from '../dates';

const DAY = '2026-08-20';
async function setup() {
  let clock = Date.parse('2026-08-20T20:00:00Z');
  const tables = emptyFuelTables();
  const store = new MemoryFuelStore(() => tables);
  const e = new FuelEngine(store, {
    now: () => (clock += 1000),
    newId: createUlid(() => clock),
    userId: 'u',
    timeZone: USER_TIME_ZONE,
    dayStartHour: async () => 4,
  });
  const [bar, rice, yogurt] = fuelFoodFixtures();
  const id = async (f: FoodInput) => (await e.upsertFood(f)).food.id;
  const ids: DishPartIds = {
    bar: await id(bar!),
    rice: await id(rice!),
    yogurt: await id(yogurt!),
  };
  const entry = (eid: string) => tables.foodEntries.find((x) => x.id === eid)!;
  const log = async (item: LogFoodItem, day = DAY) =>
    entry((await e.logFood({ day, items: [item] })).created[0]!);
  const stored = (fid: string) => tables.foods.find((f) => f.id === fid)!;
  return { e, tables, store, ids, id, log, entry, stored };
}
const KEYS = ['cal', 'proteinG', 'fatG', 'carbsG'] as const;
const four = (m: FoodEntry) => Object.fromEntries(KEYS.map((k) => [k, m[k]]));
// Free-text ingredients, distinct by name.
const parts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    name: `Sample part ${i}`,
    cal: 1.1 + i,
    proteinG: 0.3,
    fatG: 0.7,
    carbsG: 0.1 * i,
  }));

describe('fuel dishes', () => {
  it('an entry’s numbers are exactly its lines’ sum after every kind of write', async () => {
    const { e, ids, id, log, entry } = await setup();
    const pot = await id(potFixture(ids));
    const x = await log({ foodId: pot, amount: 1.7, unit: 'serving' });
    const holds = () => {
      const now = entry(x.id);
      expect(four(now)).toEqual(sumOf(now.ingredients!));
      return now;
    };
    holds();
    const [rice, yogurt] = x.ingredients!;
    const patch = (p: Parameters<typeof e.updateFoodEntry>[2]) => e.updateFoodEntry(DAY, x.id, p);
    await patch({ ingredients: { set: [{ id: rice!.id, amount: 33.3 }] } });
    expect(holds().cal).not.toBe(x.cal);
    await patch({ ingredients: { remove: [yogurt!.id], add: parts(2) } });
    expect(holds().ingredients).toHaveLength(4);
    await patch({ amount: 0.3 });
    holds();
    await patch({ rescale: true, amount: 1.7 });
    expect(four(holds())).toEqual(four(x));
  });

  it('a combo from before batch sizes logs the numbers it always did', async () => {
    const { ids, id, log, tables } = await setup();
    const bowl = await id(bowlFixture(ids));
    const plain = resolveFoods(tables.foods).find((f) => f.id === bowl)!;
    for (const n of [1, 2]) {
      const x = await log({ foodId: bowl, amount: n, unit: 'serving' });
      expect(four(x)).toEqual(scaleFood(plain, n, 'serving').macros);
    }
    const x = await log({ foodId: bowl, amount: 1.5, unit: 'serving' });
    const want = scaleFood(plain, 1.5, 'serving').macros;
    for (const k of KEYS) expect(x[k]).toBeCloseTo(want[k], 9);
  });

  it('a lost compare-and-set: both writers land, a retried add is refused, a warning comes once', async () => {
    const { e, store, ids, id, log, entry } = await setup();
    await e.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const dish = await id({
      ...bowlFixture(ids),
      components: [
        { foodId: ids.rice, amount: 100, unit: 'g' },
        { foodId: ids.yogurt, amount: 100, unit: 'g' },
      ],
    });
    const x = await log({ foodId: dish });
    const [rice, yogurt] = x.ingredients!;
    const real = store.replaceEntry.bind(store);
    // The first write loses to another one that lands between its read and its write.
    const race = (other: Parameters<typeof e.updateFoodEntry>[2]) => {
      store.replaceEntry = async () => {
        store.replaceEntry = real;
        await e.updateFoodEntry(DAY, x.id, other);
        return false;
      };
    };
    race({ fractionEaten: 0.5 });
    await e.updateFoodEntry(DAY, x.id, { ingredients: { set: [{ id: rice!.id, amount: 50 }] } });
    expect(entry(x.id)).toMatchObject({ fractionEaten: 0.5, cal: 60 + 80 });
    race({ ingredients: { set: [{ id: rice!.id, amount: 10 }] } });
    await e.updateFoodEntry(DAY, x.id, { ingredients: { set: [{ id: yogurt!.id, amount: 10 }] } });
    expect(entry(x.id).cal).toBe(12 + 8);

    const add = { ingredients: { add: [{ foodId: ids.bar, amount: 1 }] } };
    let losses = 1;
    store.replaceEntry = async (r, at) => (losses-- > 0 ? false : real(r, at));
    const r = await e.updateFoodEntry(DAY, x.id, add);
    expect(r.warnings.map((w) => w.kind)).toEqual(['allergen']);
    await expect(e.updateFoodEntry(DAY, x.id, add)).rejects.toThrow('is already in');
    expect(entry(x.id).ingredients).toHaveLength(3);
  });

  it('an import that names a dish logs one line from it, and stores nothing derived', async () => {
    const { e, ids, id, stored, entry } = await setup();
    const pot = await id(potFixture(ids));
    const before = structuredClone(stored(pot));
    const eid = createUlid(() => 1)();
    await e.importFuel({
      entries: [
        {
          id: eid,
          day: DAY,
          seq: 0,
          foodId: pot,
          name: 'Demo',
          cal: 5,
          proteinG: 0,
          fatG: 0,
          carbsG: 0,
        },
      ],
    });
    expect(entry(eid).ingredients ?? null).toBeNull();
    expect(stored(pot)).toEqual(before);
    // A corrected ingredient stops the dish's warning: its row kept no copy of the tag.
    await e.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const warns = async () => (await e.parseFood('demo grain pot')).warnings.length;
    expect(await warns()).toBeGreaterThan(0);
    await e.upsertFood({ ...fuelFoodFixtures()[0]!, allergens: [] });
    expect(await warns()).toBe(0);
  });

  it('caps: 20 ingredients on log and on add, 200 a day over live entries, a dish is one entry', async () => {
    const { e, tables } = await setup();
    const max = FUEL_LIMITS.components;
    const dish = (n: number, i = 0): LogFoodItem => ({
      name: `Demo dish ${i}`,
      ingredients: parts(n),
    });
    const log = (...items: LogFoodItem[]) => e.logFood({ day: DAY, items });
    await expect(log(dish(max + 1))).rejects.toThrow(`At most ${max} ingredients`);
    const full = Array.from({ length: FUEL_LIMITS.dishLinesPerDay / max }, (_, i) => dish(max, i));
    const r = await log(...full);
    expect(r.created).toHaveLength(full.length);
    await expect(
      e.updateFoodEntry(DAY, r.created[0]!, {
        ingredients: { add: [{ ...parts(1)[0]!, name: 'Sample more' }] },
      }),
    ).rejects.toThrow(`at most ${max} ingredients`);
    const over = `At most ${FUEL_LIMITS.dishLinesPerDay} ingredients a day`;
    await expect(log(dish(1, 99))).rejects.toThrow(over);
    expect(tables.foodEntries).toHaveLength(full.length); // refused before any write
    await e.deleteFoodEntry(DAY, r.created[0]!);
    const again = await log(dish(max - 1, 99));
    await log(dish(1, 100));
    await expect(
      e.updateFoodEntry(DAY, again.created[0]!, {
        ingredients: { add: [{ ...parts(1)[0]!, name: 'Sample more' }] },
      }),
    ).rejects.toThrow(over);
    // The call's own cap counts a dish once.
    const other = {
      day: '2026-08-19',
      items: Array.from({ length: FUEL_LIMITS.itemsPerLog }, (_, i) => dish(2, i)),
    };
    expect((await e.logFood(other)).created).toHaveLength(FUEL_LIMITS.itemsPerLog);
  });

  it('tags: the union with the dish’s own, null while any ingredient is unpublished, never cut at 30', async () => {
    const { e, ids, id, log, entry } = await setup();
    const pot = await id({ ...potFixture(ids), allergens: ['allergen_own'] });
    const x = await log({ foodId: pot });
    expect([...x.allergens!].sort()).toEqual([FX_ALLERGEN, FX_OTHER_TAG, 'allergen_own'].sort());
    const patch = (p: Parameters<typeof e.updateFoodEntry>[2]) => e.updateFoodEntry(DAY, x.id, p);
    await patch({ ingredients: { add: [parts(1)[0]!] } });
    expect(entry(x.id).allergens).toBeNull();
    const tags = Array.from({ length: FUEL_LIMITS.allergens }, (_, i) => `allergen_${i}x`);
    const tagged = { ...parts(2)[1]!, allergens: tags };
    await patch({ ingredients: { add: [tagged] } });
    expect(entry(x.id).allergens).toBeNull(); // a known list never replaces an unknown one
    const unknown = entry(x.id).ingredients!.find((l) => l.allergens === null)!;
    await patch({ ingredients: { remove: [unknown.id] } });
    expect(new Set(entry(x.id).allergens)).toEqual(
      new Set([FX_ALLERGEN, FX_OTHER_TAG, 'allergen_own', ...tags]),
    );
    const over = { ...parts(3)[2]!, allergens: [...tags, 'allergen_more'] };
    await expect(patch({ ingredients: { add: [over] } })).rejects.toThrow('allergen tags');
  });

  it('a dish counts once: the day’s total and its entry count read the entry, never the lines', async () => {
    const { e, ids, id, log } = await setup();
    const x = await log({ foodId: await id(bowlFixture(ids)) });
    expect(x.ingredients).toHaveLength(3);
    expect((await e.getFuelDay({ day: DAY })).totals).toMatchObject({ cal: 420 });
    const [day] = await e.listFuelDays({ from: DAY, to: DAY });
    expect(day).toMatchObject({ entryCount: 1, totals: { cal: 420 } });
  });

  it('a component gone from the library is left out and said, and the dish’s tags read unknown', async () => {
    const { e, ids, id, stored } = await setup();
    const bowl = await id(bowlFixture(ids));
    stored(ids.bar).deletedAt = 1; // a combo refuses this today; an older row may hold it
    const r = await e.logFood({ day: DAY, items: [{ foodId: bowl }] });
    const x = r.view.entries[0]!;
    expect(x).toMatchObject({ cal: 220, allergens: null });
    expect(r.warnings.some((w) => /1 of its saved foods is gone/.test(w.text))).toBe(true);
    await e.updateFoodEntry(DAY, x.id, { amount: 2 });
    expect((await e.getFuelDay({ day: DAY })).entries[0]).toMatchObject({
      cal: 440,
      allergens: null,
    });
  });

  it('an ingredient in words only scales as words, and needs its numbers for a new amount', async () => {
    const { e, log, entry } = await setup();
    const part = { ...parts(1)[0]!, amountText: 'a handful' };
    const x = await log({ name: 'Demo mix', ingredients: [part, parts(2)[1]!] });
    const words = () => entry(x.id).ingredients![0]!.amountText;
    await e.updateFoodEntry(DAY, x.id, { amount: 2 });
    expect(words()).toBe('2 × a handful');
    await e.updateFoodEntry(DAY, x.id, { amount: 1 });
    expect(words()).toBe('a handful');
    const set = (s: object) =>
      e.updateFoodEntry(DAY, x.id, { ingredients: { set: [{ id: x.ingredients![0]!.id, ...s }] } });
    await expect(set({ amount: 30, unit: 'g' })).rejects.toThrow('give cal, proteinG');
    await set({ amount: 30, unit: 'g', cal: 9, proteinG: 1, fatG: 0, carbsG: 1 });
    expect(entry(x.id).ingredients![0]).toMatchObject({ amountText: '30 g', cal: 9 });
  });

  it('the fixtures are synthetic by name and tag', () => {
    const ids = { rice: 'r', yogurt: 'y', bar: 'b' };
    for (const f of [potFixture(ids), bowlFixture(ids)] as Partial<Food>[]) {
      expect(f.name).toMatch(/^(Sample|Demo) /);
      for (const t of f.allergens ?? []) expect(t).toMatch(/^allergen_/);
    }
  });
});
