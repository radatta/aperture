import { describe, expect, it } from 'vitest';
import { FuelEngine } from './engine';
import { emptyFuelTables, MemoryFuelStore } from './memoryStore';
import type { FuelTables } from './memoryStore';
import { createUlid } from '../ulid';
import { USER_TIME_ZONE } from '../dates';
import { FUEL_LIMITS, FuelInputError } from './types';
import type { Food } from './types';

const T0 = Date.parse('2026-08-20T20:00:00Z');
function engine(tables: FuelTables = emptyFuelTables(), store?: MemoryFuelStore) {
  let clock = T0;
  const s = store ?? new MemoryFuelStore(() => tables);
  const e = new FuelEngine(s, {
    now: () => clock,
    newId: createUlid(() => clock),
    userId: 'u',
    timeZone: USER_TIME_ZONE,
    dayStartHour: async () => 4,
  });
  return { e, tables, tick: (ms: number) => (clock += ms) };
}
const food = {
  name: 'Sample',
  basis: 'per_100g' as const,
  cal: 100,
  proteinG: 1,
  fatG: 1,
  carbsG: 1,
};

describe('fuel engine', () => {
  it('a unit read across (ml as g) logs low; a re-scale to a plain amount takes the food’s confidence back', async () => {
    const { e } = engine();
    const { food: f } = await e.upsertFood({ ...food, confidence: 'high' });
    const r = await e.logFood({ items: [{ foodId: f.id, amount: 200, unit: 'ml' }] });
    const entry = r.view.entries[0]!;
    expect(entry).toMatchObject({ confidence: 'low', cal: 200 });
    const u = await e.updateFoodEntry(entry.day, entry.id, { amount: 150, unit: 'g' });
    expect(u.view.entries[0]).toMatchObject({ confidence: 'high', cal: 150 });
  });

  it('a targets row from before the Flux goal reads it as null, everywhere it is read (T42)', async () => {
    const { e, tables, tick } = engine();
    // An id below any minted ULID, so the same-day tie goes to the new version on its id, not the fixture's.
    const old = {
      id: '0000',
      userId: 'u',
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      effectiveFrom: '2026-01-01',
      cal: 2000,
      proteinG: 120,
      fatG: 60,
      carbsG: 220,
      steps: null,
      note: '',
    };
    tables.nutritionTargets.push(old as unknown as FuelTables['nutritionTargets'][number]);
    const t = await e.getNutritionTargets();
    expect(t.live).toHaveProperty('fluxDaysPerWeek', null);
    expect(t.versions[0]).toHaveProperty('fluxDaysPerWeek', null);
    expect(t.live).toHaveProperty('calFloor', null);
    // The same numbers again write nothing: the missing fields read null on both sides.
    expect(await e.setNutritionTargets({ effectiveFrom: '2026-01-01', cal: 2000 })).toMatchObject({
      created: false,
    });
    expect((await e.exportAll()).nutritionTargets[0]).toHaveProperty('fluxDaysPerWeek', null);
    expect((await e.getBodySummary({ days: 7 })).flux.goal).toBeNull();
    // A goal-only set over it writes a version, the numbers carried.
    const r = await e.setNutritionTargets({ effectiveFrom: '2026-01-01', fluxDaysPerWeek: 3 });
    expect(r).toMatchObject({ created: true, targets: { cal: 2000, fluxDaysPerWeek: 3 } });
    expect((await e.getNutritionTargets()).live).toMatchObject({ fluxDaysPerWeek: 3 });
    // The summary's goal is the one live on its `to`: a later version doesn't reach back.
    tick(1_000);
    await e.setNutritionTargets({ effectiveFrom: '2026-08-01', fluxDaysPerWeek: 5 });
    expect((await e.getBodySummary({ days: 7 })).flux.goal).toBe(5);
    expect((await e.getBodySummary({ days: 7, to: '2026-07-15' })).flux.goal).toBe(3);
  });

  it('the library holds at most its cap of live foods', async () => {
    const { e, tables } = engine();
    tables.foods = Array.from(
      { length: FUEL_LIMITS.foods },
      (_, i) => ({ id: `F${i}`, name: `Sample ${i}`, deletedAt: null }) as Food,
    );
    await expect(e.upsertFood(food)).rejects.toThrow(
      `The library holds at most ${FUEL_LIMITS.foods} foods`,
    );
    tables.foods[0]!.deletedAt = 1;
    await expect(e.upsertFood(food)).resolves.toMatchObject({ created: true });
  });

  it('a lost compare-and-set re-reads and retries; one that keeps losing says so', async () => {
    const tables = emptyFuelTables();
    const store = new MemoryFuelStore(() => tables);
    const { e } = engine(tables, store);
    const r = await e.logFood({
      day: '2026-08-20',
      items: [{ name: 'Sample', cal: 100, proteinG: 1, fatG: 1, carbsG: 1 }],
    });
    const id = r.created[0]!;
    const real = store.replaceEntry.bind(store);
    let losses = 1;
    store.replaceEntry = async (x, at) => (losses-- > 0 ? false : real(x, at));
    await expect(e.updateFoodEntry('2026-08-20', id, { cal: 150 })).resolves.toMatchObject({
      view: { totals: { cal: 150 } },
    });
    store.replaceEntry = async () => false;
    await expect(e.updateFoodEntry('2026-08-20', id, { cal: 200 })).rejects.toThrow(
      'The entry changed under this write — try again',
    );
  });

  it('an entry at 01:30 lands on the previous app day; steps only grow through the Shortcut path', async () => {
    const { e } = engine();
    const late = Date.parse('2026-08-21T08:30:00Z'); // 01:30 in the user's zone
    const r = await e.logFood({
      items: [{ name: 'Sample', cal: 1, proteinG: 0, fatG: 0, carbsG: 0, eatenAt: late }],
    });
    expect(r.view.day).toBe('2026-08-20');
    await e.recordSteps('2026-08-20', 5000);
    expect((await e.recordSteps('2026-08-20', 4000)).steps).toBe(5000);
    expect((await e.recordSteps('2026-08-20', '6000')).steps).toBe(6000);
    await expect(e.recordSteps('2026-07-01', 1)).rejects.toThrow(
      'date must be within the last week',
    );
  });

  it('a steps post is checked before it is admitted: a refused one is never counted', async () => {
    const { e } = engine();
    let admitted = 0;
    const admit = async () => void admitted++;
    for (const [day, n] of [
      ['2026-8-20', 1],
      [20260820, 1],
      ['2026-08-20', -1],
      ['2026-08-20', Number.NaN],
      ['2026-08-20', '12k'],
      ['2026-08-20', 200_001],
      ['2026-08-23', 1], // past tomorrow
    ] as const)
      await expect(e.recordSteps(day, n, admit)).rejects.toBeInstanceOf(FuelInputError);
    expect(admitted).toBe(0);
    await expect(
      e.recordSteps('2026-08-20', 10, async () => {
        throw new Error('cap');
      }),
    ).rejects.toThrow('cap');
    expect((await e.getFuelDay({ day: '2026-08-20' })).steps.count).toBeNull(); // admit refused: nothing written
    await e.recordSteps('2026-08-20', 10, admit);
    expect(admitted).toBe(1);
  });
});

describe('a food’s allergens alone (setFoodAllergens)', () => {
  const combo = (foodId: string) => ({
    ...food,
    name: 'Sample combo',
    basis: 'per_serving' as const,
    components: [{ foodId, amount: 1, unit: 'serving' as const }],
  });

  it('changes that field only, folded; [] means none; the same again writes nothing', async () => {
    const { e, tables, tick } = engine();
    const { food: f } = await e.upsertFood({ ...food, allergens: null, notes: 'Sample note' });
    tick(1000);
    const tags = ['allergen_x', 'allergen_y'];
    const saved = await e.setFoodAllergens(f.id, ['Allergen X', 'allergen_x', 'Allergen Y'], null);
    expect(saved).toEqual({
      food: { ...f, allergens: tags, updatedAt: T0 + 1000 },
      stale: false,
    });
    expect((await e.setFoodAllergens(f.id, [], tags)).food.allergens).toEqual([]);
    const row = tables.foods[0]!;
    tick(1000);
    expect(await e.setFoodAllergens(f.id, [], null)).toEqual({ food: row, stale: false });
    expect(tables.foods[0]).toEqual(row);
  });

  it('tags set on another device since the caller’s list are left as they are and come back as stale', async () => {
    const tables = emptyFuelTables();
    const store = new MemoryFuelStore(() => tables);
    const { e, tick } = engine(tables, store);
    const { food: f } = await e.upsertFood({ ...food, allergens: null });
    tick(1000);
    await e.setFoodAllergens(f.id, ['allergen_x'], null); // the other device
    const row = structuredClone(tables.foods[0]!);
    tick(1000);
    expect(await e.setFoodAllergens(f.id, [], null)).toEqual({ food: row, stale: true });
    expect(tables.foods[0]).toEqual(row);
    // Seen, then replaced.
    expect((await e.setFoodAllergens(f.id, [], ['allergen_x'])).food.allergens).toEqual([]);

    // Also when they land between the read and the write.
    const replace = store.replaceFood.bind(store);
    let raced = false;
    store.replaceFood = async (next, expected) => {
      if (!raced) {
        raced = true;
        const cur = (await store.foods()).find((x) => x.id === f.id)!;
        await replace(
          { ...cur, allergens: ['allergen_y'], updatedAt: cur.updatedAt + 5 },
          cur.updatedAt,
        );
      }
      return replace(next, expected);
    };
    expect(await e.setFoodAllergens(f.id, ['allergen_x'], [])).toMatchObject({
      food: { allergens: ['allergen_y'] },
      stale: true,
    });
    expect(tables.foods[0]!.allergens).toEqual(['allergen_y']);
  });

  it('a newer edit to the same food survives it, also one that lands between its read and its write', async () => {
    const tables = emptyFuelTables();
    const store = new MemoryFuelStore(() => tables);
    const { e, tick } = engine(tables, store);
    const { food: f } = await e.upsertFood({ ...food, allergens: null });
    tick(1000);
    await e.upsertFood({ ...food, id: f.id, cal: 150 }); // after the list was loaded
    const replace = store.replaceFood.bind(store);
    let raced = false;
    store.replaceFood = async (next, expected) => {
      if (!raced) {
        raced = true;
        const cur = (await store.foods()).find((x) => x.id === f.id)!;
        await replace(
          { ...cur, name: 'Sample renamed', updatedAt: cur.updatedAt + 5 },
          cur.updatedAt,
        );
      }
      return replace(next, expected);
    };
    const { food: saved } = await e.setFoodAllergens(f.id, ['allergen_x'], null);
    expect(saved).toMatchObject({ name: 'Sample renamed', cal: 150, allergens: ['allergen_x'] });
    expect((await e.searchFoods({ query: 'renamed' }))[0]).toEqual(saved);
  });

  it('refuses a combo, a deleted food, an unknown id and bad tags, writing nothing', async () => {
    const { e, tables } = engine();
    const { food: f } = await e.upsertFood({ ...food, allergens: null });
    const { food: c } = await e.upsertFood(combo(f.id));
    const { food: gone } = await e.upsertFood({ ...food, name: 'Sample gone' });
    await e.deleteFood(gone.id);
    const before = structuredClone(tables.foods);
    await expect(e.setFoodAllergens(c.id, [], null)).rejects.toThrow(/is a combo/);
    await expect(e.setFoodAllergens(gone.id, [], null)).rejects.toThrow(/^No food/);
    await expect(e.setFoodAllergens('nope', [], null)).rejects.toThrow(
      'No food nope in the library',
    );
    const many = Array.from({ length: FUEL_LIMITS.allergens + 1 }, (_, i) => `tag${i}`);
    await expect(e.setFoodAllergens(f.id, many, null)).rejects.toThrow(/At most/);
    const long = 'x'.repeat(FUEL_LIMITS.allergenTag + 1);
    await expect(e.setFoodAllergens(f.id, [long], null)).rejects.toThrow(/is over 40 characters/);
    await expect(e.setFoodAllergens(f.id, null as unknown as string[], null)).rejects.toThrow(
      /a list/,
    );
    expect(tables.foods).toEqual(before);
  });

  it('the needs-allergens filter comes before the cut: the one left is found past 50 foods; a combo is never listed', async () => {
    const { e } = engine();
    for (let i = 0; i < 55; i++)
      await e.upsertFood({ ...food, name: `Sample a${i}`, allergens: [] });
    const { food: last } = await e.upsertFood({ ...food, name: 'Sample z', allergens: null });
    await e.upsertFood(combo(last.id));
    const left = async () =>
      (await e.searchFoods({ needsAllergens: true, limit: 50 })).map((f) => f.name);
    expect(await left()).toEqual(['Sample z']);
    await e.setFoodAllergens(last.id, [], null);
    expect(await left()).toEqual([]);
  });
});
