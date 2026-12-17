import { expect, it } from 'vitest';
import type { ApiClient } from '../api';
import { addDays } from '../dates';
import { ulid } from '../ulid';
import { chunkFuelImport, parseFuelImport } from './import';
import { fuelFoodFixtures, fuelSeedFixture, FX_ALLERGEN } from './fixtures';
import { foodInputOf } from './engine';
import { FUEL_LIMITS } from './types';
import type { FuelImportChunk, FuelImportCreated } from './types';

const createdCount = (c: FuelImportCreated) => c.foods.length + c.targets.length + c.entries.length;

// Fuel — part of the ApiClient contract (contractTests.ts calls this inside its suite), so the stub, the
// Lambda and handleRpc agree on every case, refusal text included. Synthetic foods and tags only.
export interface FuelHarness {
  api: () => ApiClient;
  at: (day: string) => void; // the clock to that day's early afternoon in the user's zone
  advance: (ms: number) => void;
}

const DAY = '2026-08-20';
const [BAR, RICE, YOGURT, SHAKE] = fuelFoodFixtures();

export function fuelContract(h: FuelHarness) {
  const day = async (d = DAY, stats = false) => h.api().getFuelDay({ day: d, stats });

  it('fuel: a log batch is put-if-absent on its ids, and the same ids again change nothing', async () => {
    h.at(DAY);
    const api = h.api();
    const rice = (await api.upsertFood(RICE!)).food;
    const ids = [ulid(), ulid()];
    const items = [
      { id: ids[0], foodId: rice.id, amount: 200, unit: 'g' as const },
      { id: ids[1], name: 'Sample soup', cal: 300, proteinG: 12, fatG: 9, carbsG: 40 },
    ];
    const first = await api.logFood({ day: DAY, items });
    expect(first.created).toEqual(ids);
    expect(first.view.totals).toEqual({ cal: 540, proteinG: 18, fatG: 11, carbsG: 90 });
    expect(first.view.entries.map((e) => [e.name, e.amountText, e.seq])).toEqual([
      [RICE!.name, '200 g', 0],
      ['Sample soup', '', 1],
    ]);
    await api.updateFoodEntry(DAY, ids[1]!, { cal: 350 });
    const again = await api.logFood({ day: DAY, items });
    expect(again.created).toEqual([]);
    expect(again.view.entries).toHaveLength(2);
    expect(again.view.totals.cal).toBe(590); // the edit stands
    // An unknown food needs its macros; nothing in the batch is written when one item is refused.
    await expect(
      api.logFood({ day: DAY, items: [{ name: 'Sample pie', cal: 1 }, { foodId: rice.id }] }),
    ).rejects.toThrow('"Sample pie" is not in the library: give cal, proteinG, fatG and carbsG');
    expect((await day()).entries).toHaveLength(2);
    // A name that matches one library food logs as that food.
    const byName = await api.logFood({
      day: DAY,
      items: [{ name: 'sample rice', amount: 100, unit: 'g' }],
    });
    expect(byName.view.entries[2]).toMatchObject({ foodId: rice.id, cal: 120 });
    // A second log of the same thing moments later warns, never refuses.
    const dup = await api.logFood({
      day: DAY,
      items: [{ name: 'sample rice', amount: 100, unit: 'g' }],
    });
    expect(dup.warnings.map((w) => w.kind)).toEqual(['duplicate']);
    expect(dup.view.entries).toHaveLength(4);
    // The app always sends ids: a re-tap that minted new ones still warns.
    const minted = await api.logFood({
      day: DAY,
      items: [{ id: ulid(), name: 'sample rice', amount: 100, unit: 'g' }],
    });
    expect(minted.warnings.map((w) => w.kind)).toEqual(['duplicate']);
  });

  it('fuel: a made-up enum, an eatenAt in seconds and an amount past the cap are refused, nothing written', async () => {
    h.at(DAY);
    const api = h.api();
    const rice = (await api.upsertFood(RICE!)).food;
    const item = { name: 'Sample soup', cal: 300, proteinG: 12, fatG: 9, carbsG: 40 };
    await expect(
      api.logFood({ day: DAY, items: [{ foodId: rice.id, amount: 6, unit: 'oz' as never }] }),
    ).rejects.toThrow('unit must be one of g, ml, serving, piece');
    await expect(
      api.logFood({ day: DAY, items: [{ ...item, meal: 'brunch' as never }] }),
    ).rejects.toThrow('meal must be one of');
    await expect(api.logFood({ items: [{ ...item, eatenAt: 1_780_000_000 }] })).rejects.toThrow(
      'eatenAt must be epoch milliseconds',
    );
    await expect(
      api.logFood({ day: DAY, items: [{ foodId: rice.id, amount: 90_000, unit: 'g' }] }),
    ).rejects.toThrow('cal at that amount is over');
    const bar = {
      name: 'Sample dense bar',
      basis: 'per_serving' as const,
      cal: 1,
      fatG: 1,
      carbsG: 1,
    };
    const dense = (await api.upsertFood({ ...bar, proteinG: 1000 })).food;
    await expect(
      api.logFood({ day: DAY, items: [{ foodId: dense.id, amount: 30, unit: 'serving' }] }),
    ).rejects.toThrow('Sample dense bar: protein at that amount is over');
    await expect(
      api.upsertFood({ ...RICE!, name: 'Sample other', servingUnit: 'oz' as never }),
    ).rejects.toThrow('servingUnit must be one of g, ml');
    expect((await day()).entries).toEqual([]);
    const ok = await api.logFood({ day: DAY, items: [item] });
    await expect(
      api.updateFoodEntry(DAY, ok.created[0]!, { eatenAt: 1_780_000_000 }),
    ).rejects.toThrow('eatenAt must be epoch milliseconds');
  });

  it('fuel: an edit keeps a patched macro over the rescale; a new amount always rewrites its words', async () => {
    h.at(DAY);
    const api = h.api();
    const yog = (await api.upsertFood(YOGURT!)).food;
    const [a, b] = (
      await api.logFood({
        day: DAY,
        items: [
          { foodId: yog.id, amount: 100, unit: 'g' },
          {
            name: 'Sample toast',
            amountText: '2 slices',
            amount: 2,
            unit: 'piece',
            cal: 400,
            proteinG: 10,
            fatG: 10,
            carbsG: 60,
          },
        ],
      })
    ).created;
    const up = await api.updateFoodEntry(DAY, a!, { amount: 200, proteinG: 20 });
    expect(up.view.entries.find((e) => e.id === a)).toMatchObject({
      amount: 200,
      amountText: '200 g',
      proteinG: 20,
    });
    const ft = await api.updateFoodEntry(DAY, b!, { amount: 3 });
    expect(ft.view.entries.find((e) => e.id === b)).toMatchObject({
      amount: 3,
      amountText: '3 pieces',
      cal: 400,
    });
  });

  it('fuel: a food a live combo uses cannot be deleted; clearing steps that were never set writes nothing', async () => {
    h.at(DAY);
    const api = h.api();
    const rice = (await api.upsertFood(RICE!)).food;
    const bowl = (
      await api.upsertFood({
        name: 'Sample bowl',
        basis: 'per_serving',
        cal: 0,
        proteinG: 0,
        fatG: 0,
        carbsG: 0,
        components: [{ foodId: rice.id, amount: 100, unit: 'g' }],
      })
    ).food;
    await expect(api.deleteFood(rice.id)).rejects.toThrow(
      `${RICE!.name} is in the combo "Sample bowl": take it out of the combo first`,
    );
    await api.deleteFood(bowl.id);
    await api.deleteFood(rice.id);
    const v = (await api.setFoodDay(DAY, { steps: null })).view;
    expect([v.steps.count, v.steps.updatedAt]).toEqual([null, null]);
    expect((await api.exportData()).stepsDays).toEqual([]);
  });

  it('fuel: update rescales from the food, delete is soft, and a deleted entry is gone from totals and export', async () => {
    h.at(DAY);
    const api = h.api();
    const yog = (await api.upsertFood(YOGURT!)).food;
    const r = await api.logFood({ day: DAY, items: [{ foodId: yog.id, amount: 100, unit: 'g' }] });
    const id = r.created[0]!;
    const up = await api.updateFoodEntry(DAY, id, { amount: 200, fractionEaten: 0.5 });
    expect(up.view.entries[0]).toMatchObject({
      amount: 200,
      amountText: '200 g',
      cal: 160,
      fractionEaten: 0.5,
    });
    expect(up.view.totals.cal).toBe(80);
    await expect(api.updateFoodEntry(DAY, id, { fractionEaten: 2 })).rejects.toThrow(
      'fractionEaten',
    );
    const del = await api.deleteFoodEntry(DAY, id);
    expect(del.view.entries).toEqual([]);
    expect(del.view.totals.cal).toBe(0);
    await api.deleteFoodEntry(DAY, id); // a second delete changes nothing
    await expect(api.updateFoodEntry(DAY, id, { cal: 1 })).rejects.toThrow(
      `No entry ${id} on ${DAY}`,
    );
    const x = await api.exportData();
    expect(x.foodEntries.map((e) => e.id)).not.toContain(id);
  });

  it('fuel: the day row holds the partial flag, note and hunger; steps set and clear; an emptied row is gone', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setNutritionTargets({
      effectiveFrom: '2026-08-01',
      cal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
    });
    await api.logFood({
      day: DAY,
      items: [{ name: 'Sample meal', cal: 1500, proteinG: 80, fatG: 50, carbsG: 150 }],
    });
    expect((await day()).status).toBe('under');
    let v = (
      await api.setFoodDay(DAY, { partial: true, note: ' missed a snack ', hunger: 3, steps: 8123 })
    ).view;
    expect([v.status, v.partial, v.note, v.hunger, v.steps.count]).toEqual([
      'partial',
      { flag: true, auto: false, effective: true },
      'missed a snack',
      3,
      8123,
    ]);
    v = (await api.setFoodDay(DAY, { steps: null })).view;
    expect(v.steps.count).toBeNull();
    await api.setFoodDay(DAY, { partial: null, note: '', hunger: null });
    expect((await day()).status).toBe('under');
    const x = await api.exportData();
    expect(x.foodDays.map((d) => d.day)).not.toContain(DAY);
    expect(x.stepsDays.map((d) => d.day)).not.toContain(DAY);
    expect(await api.listFuelDays({ from: DAY, to: DAY })).toHaveLength(1); // the entry keeps the day
    // A cleared day takes a new note and steps (each write builds on the cleared row).
    v = (await api.setFoodDay(DAY, { note: 'again', steps: 40 })).view;
    expect([v.note, v.steps.count]).toEqual(['again', 40]);
    // A day whose only rows were cleared is not listed.
    const bare = addDays(DAY, -2);
    await api.setFoodDay(bare, { note: 'x', steps: 10 });
    await api.setFoodDay(bare, { note: '', steps: null });
    expect(await api.listFuelDays({ from: bare, to: bare })).toEqual([]);
    await expect(api.setFoodDay(DAY, { hunger: 9 })).rejects.toThrow('hunger must be 1 to 5');
    await expect(api.setFoodDay(DAY, { steps: -1 })).rejects.toThrow('steps');
  });

  it('fuel: the calorie minimum — carried, refused above the target, null clears, and a finished day under it reads below', async () => {
    h.at(DAY);
    const api = h.api();
    const floorOn = async (d?: string) => (await api.getNutritionTargets(d)).live?.calFloor;
    const base = { cal: 2000, proteinG: 120, fatG: 60, carbsG: 220 };
    await api.setNutritionTargets({ effectiveFrom: addDays(DAY, -30), ...base });
    expect(await floorOn()).toBeNull();
    const set = await api.setNutritionTargets({ effectiveFrom: addDays(DAY, -10), calFloor: 1500 });
    expect(set).toMatchObject({ created: true, targets: { cal: 2000, calFloor: 1500 } });
    const again = { effectiveFrom: addDays(DAY, -10), calFloor: 1500 };
    expect((await api.setNutritionTargets(again)).created).toBe(false);
    await api.setNutritionTargets({ effectiveFrom: addDays(DAY, -5), proteinG: 130 });
    expect(await floorOn()).toBe(1500); // carried
    expect(await floorOn(addDays(DAY, -11))).toBeNull(); // earlier days keep theirs

    // Checked against the version's own calories, typed or carried; a refusal writes nothing.
    await expect(api.setNutritionTargets({ effectiveFrom: DAY, calFloor: 2100 })).rejects.toThrow(
      'The minimum (2,100) is above the calorie target (2,000)',
    );
    await expect(api.setNutritionTargets({ effectiveFrom: DAY, cal: 1400 })).rejects.toThrow(
      'The minimum (1,500) is above the calorie target (1,400): lower it or turn it off',
    );
    for (const f of [1500.5, -1])
      await expect(api.setNutritionTargets({ effectiveFrom: DAY, calFloor: f })).rejects.toThrow(
        'The minimum must be a whole number',
      );
    // An imported version carries it too; the check says why one under it can't come in.
    const file = { targets: [{ ...base, cal: 1400, id: 'tgt_import', effectiveFrom: DAY }] };
    for (const dryRun of [true, false])
      await expect(api.importFuel({ ...file, dryRun })).rejects.toThrow(
        'The minimum (1,500) is above the calorie target (1,400)',
      );
    expect((await api.getNutritionTargets()).versions).toHaveLength(3);

    // The same low day: below once it is over, its usual status while it is today.
    const low = { name: 'Sample bowl', cal: 1200, proteinG: 60, fatG: 30, carbsG: 120 };
    const past = addDays(DAY, -1);
    await api.logFood({ day: past, items: [low] });
    await api.logFood({ day: DAY, items: [low] });
    expect((await api.getFuelDay({ day: past })).status).toBe('below');
    expect((await api.getFuelDay({ day: DAY })).status).toBe('under');
    expect((await api.listFuelDays({ from: past, to: DAY })).map((s) => s.status)).toEqual([
      'below',
      'under',
    ]);
    expect((await api.getFuelDay({ day: DAY, stats: true })).stats?.d7).toMatchObject({
      below: 1,
      under: 0,
      streak: 0,
    });
    // Under 1,000 cal it stays partial until answered as a light day.
    const light = addDays(DAY, -2);
    await api.logFood({ day: light, items: [{ ...low, cal: 700 }] });
    expect((await api.getFuelDay({ day: light })).status).toBe('partial');
    await api.setFoodDay(light, { partial: false });
    expect((await api.getFuelDay({ day: light })).status).toBe('below');

    await api.setNutritionTargets({ effectiveFrom: DAY, calFloor: null });
    expect(await floorOn()).toBeNull();
    expect((await api.getFuelDay({ day: past })).status).toBe('below');
  });

  it('fuel: the Flux goal (T42) — set, carried by a later version, a goal-only set is a version, null clears, 8 refused', async () => {
    h.at(DAY);
    const api = h.api();
    const goalOn = async (d?: string) => (await api.getNutritionTargets(d)).live?.fluxDaysPerWeek;
    await api.setNutritionTargets({
      effectiveFrom: addDays(DAY, -30),
      cal: 2000,
      proteinG: 120,
      fatG: 60,
      carbsG: 220,
    });
    expect(await goalOn()).toBeNull();
    expect((await api.getBodySummary({ days: 7 })).flux.goal).toBeNull();

    const set = await api.setNutritionTargets({
      effectiveFrom: addDays(DAY, -10),
      fluxDaysPerWeek: 4,
    });
    expect(set.created).toBe(true); // a goal-only change is a change
    expect(set.targets).toMatchObject({ cal: 2000, proteinG: 120, fluxDaysPerWeek: 4 });
    const again = await api.setNutritionTargets({
      effectiveFrom: addDays(DAY, -10),
      fluxDaysPerWeek: 4,
    });
    expect(again.created).toBe(false);
    await api.setNutritionTargets({ effectiveFrom: addDays(DAY, -5), cal: 2100 });
    expect((await api.getNutritionTargets()).live).toMatchObject({ cal: 2100, fluxDaysPerWeek: 4 });
    expect((await api.getBodySummary({ days: 7 })).flux.goal).toBe(4);
    // On a version's own start day, a goal-only change still writes (the numbers alone would match). A second
    // on: a tie on the day goes to the later id, and the Lambda client mints each call's ULID afresh, so two in
    // one frozen millisecond would order at random.
    h.advance(1_000);
    const sameDay = await api.setNutritionTargets({
      effectiveFrom: addDays(DAY, -5),
      fluxDaysPerWeek: 5,
    });
    expect(sameDay.created).toBe(true);
    expect(await goalOn()).toBe(5);

    for (const g of [8, 2.5, -1])
      await expect(
        api.setNutritionTargets({ effectiveFrom: DAY, fluxDaysPerWeek: g }),
      ).rejects.toThrow('fluxDaysPerWeek must be a whole number from 0 to 7');
    await api.setNutritionTargets({ effectiveFrom: DAY, fluxDaysPerWeek: null });
    expect(await goalOn()).toBeNull();
    expect(await goalOn(addDays(DAY, -1))).toBe(5); // earlier days keep theirs
    expect((await api.getBodySummary({ days: 7 })).flux.goal).toBeNull();
    expect((await api.getNutritionTargets()).versions).toHaveLength(5);
  });

  it('fuel: targets are append-only versions; a past day keeps its own; removing a version falls back', async () => {
    h.at(DAY);
    const api = h.api();
    await expect(
      api.setNutritionTargets({ effectiveFrom: '2026-08-01', cal: 2000 }),
    ).rejects.toThrow('The first targets need cal, protein, fat and carbs');
    const v1 = await api.setNutritionTargets({
      effectiveFrom: '2026-08-01',
      cal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
    });
    expect(v1.created).toBe(true);
    expect(
      (await api.setNutritionTargets({ effectiveFrom: '2026-08-01', cal: 2000 })).created,
    ).toBe(false);
    const v2 = await api.setNutritionTargets({ effectiveFrom: '2026-08-15', cal: 2300 });
    expect(v2.targets).toMatchObject({ cal: 2300, proteinG: 100, fatG: 60, carbsG: 250 });
    await api.logFood({
      day: '2026-08-10',
      items: [{ name: 'Sample meal', cal: 2000, proteinG: 1, fatG: 1, carbsG: 1 }],
    });
    await api.logFood({
      day: DAY,
      items: [{ name: 'Sample meal', cal: 2000, proteinG: 1, fatG: 1, carbsG: 1 }],
    });
    expect((await day('2026-08-10')).status).toBe('hit');
    expect((await day()).status).toBe('close');
    const t = await api.getNutritionTargets(DAY);
    expect([t.live?.id, t.versions.map((x) => x.id)]).toEqual([
      v2.targets.id,
      [v1.targets.id, v2.targets.id],
    ]);
    await api.deleteNutritionTargets(v2.targets.id);
    expect((await day()).status).toBe('hit');
    expect((await api.exportData()).nutritionTargets.map((x) => x.id)).toEqual([v1.targets.id]);
  });

  it('fuel: upsert dedupes on name and brand; an allergen match warns on upsert and log and still writes', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN.toUpperCase()] });
    const a = await api.upsertFood(BAR!);
    expect(a.created).toBe(true);
    expect(a.warnings.map((w) => [w.kind, w.id])).toEqual([['allergen', a.food.id]]);
    const b = await api.upsertFood({ ...BAR!, name: BAR!.name.toUpperCase(), cal: 200 });
    expect([b.created, b.food.id, b.food.cal]).toEqual([false, a.food.id, 200]);
    const log = await api.logFood({ day: DAY, items: [{ foodId: a.food.id }] });
    expect(log.created).toHaveLength(1);
    expect(log.warnings.map((w) => w.kind)).toEqual(['allergen']);
    expect((await api.searchFoods({ query: 'oat' })).map((f) => f.id)).toEqual([a.food.id]);
    await api.deleteFood(a.food.id);
    expect(await api.searchFoods({ query: 'oat' })).toEqual([]);
    // The entry keeps its snapshot after its food is gone.
    expect((await day()).entries[0]!.cal).toBe(200);
    const p = await api.getNutritionProfile();
    expect(p.allergens).toEqual([FX_ALLERGEN.toUpperCase()]);
  });

  it('fuel: an omitted allergens reads not published, never "none"; an update without it keeps the stored tags', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const untagged = { ...BAR! };
    delete untagged.allergens;
    const made = await api.upsertFood(untagged);
    expect(made.food.allergens).toBeNull();
    expect(made.warnings.map((w) => w.kind)).toEqual(['allergens_unpublished']);
    const log = await api.logFood({ day: DAY, items: [{ foodId: made.food.id }] });
    expect(log.warnings.map((w) => w.kind)).toEqual(['allergens_unpublished']);
    const tagged = await api.upsertFood({ ...untagged, allergens: [] });
    expect([tagged.food.allergens, tagged.warnings]).toEqual([[], []]);
    expect((await api.upsertFood({ ...untagged, cal: 210 })).food.allergens).toEqual([]);
    // An update warns from what is stored, and a free item with no tags is not published either.
    const back = await api.upsertFood({ ...untagged, allergens: null });
    expect(back.warnings.map((w) => w.kind)).toEqual(['allergens_unpublished']);
    const again = await api.upsertFood({ ...untagged, cal: 220 });
    expect(again.warnings.map((w) => w.kind)).toEqual(['allergens_unpublished']);
    const free = { name: 'Sample loose thing', cal: 50, proteinG: 1, fatG: 1, carbsG: 8 };
    const item = await api.logFood({ day: DAY, items: [free] });
    expect(item.warnings.map((w) => w.kind)).toEqual(['allergens_unpublished']);
  });

  it('fuel: an import check warns by the profile in the file, as the import does', async () => {
    h.at(DAY);
    const api = h.api();
    const name = 'Sample tagged spread';
    const food = {
      name,
      basis: 'per_serving',
      cal: 90,
      p: 2,
      f: 6,
      c: 7,
      allergens: [FX_ALLERGEN],
    };
    const file = { foods: [food], profile: { allergens: [FX_ALLERGEN] } };
    const [chunk] = chunkFuelImport(parseFuelImport(JSON.stringify(file)));
    const dry = await api.importFuel({ ...chunk, dryRun: true });
    expect(dry.warnings.map((w) => w.kind)).toEqual(['allergen']);
    expect((await api.getNutritionProfile()).allergens).toEqual([]);
    const real = await api.importFuel(chunk!);
    expect(real.warnings.map((w) => w.text)).toEqual(dry.warnings.map((w) => w.text));
  });

  it('fuel: a library imported again with no allergens column keeps the tags set since', async () => {
    h.at(DAY);
    const api = h.api();
    const row = { name: 'Sample dip', basis: 'per_serving', cal: 90, p: 2, f: 6, c: 7 };
    const load = async (r: object) => {
      const p = parseFuelImport(JSON.stringify({ foods: [r] }));
      for (const c of chunkFuelImport(p)) await api.importFuel(c);
      return (await api.searchFoods({ query: 'Sample dip' }))[0]!;
    };
    const first = await load(row);
    expect(first).toMatchObject({
      allergens: null,
      source: 'import',
      confidence: 'low',
      notes: '',
    });
    await api.upsertFood({ ...foodInputOf(first), allergens: [FX_ALLERGEN] });
    expect((await load({ ...row, cal: 95 })).allergens).toEqual([FX_ALLERGEN]);
    // A file that doesn't know them never erases them, and says how many it left; a list it carries replaces them.
    expect((await load({ ...row, allergens: null })).allergens).toEqual([FX_ALLERGEN]);
    const unknown = chunkFuelImport(
      parseFuelImport(JSON.stringify({ foods: [{ ...row, cal: 95, allergens: null }] })),
    )[0]!;
    for (const dryRun of [true, false])
      expect((await api.importFuel({ ...unknown, dryRun })).foods).toMatchObject({
        keptAllergens: 1,
      });
    expect((await load({ ...row, allergens: [] })).allergens).toEqual([]);
    expect((await load({ ...row, allergens: null })).allergens).toEqual([]);
    // Any other column the file lacks is left alone too; one it carries is written, an empty one included.
    const serving = { servingLabel: '1 tub', servingSize: 30, servingUnit: 'g' as const };
    const rest = {
      sodiumMg: 120,
      source: 'label' as const,
      confidence: 'high' as const,
      notes: 'x',
    };
    await api.upsertFood({ ...foodInputOf(first), ...serving, ...rest, kind: 'packaged' });
    const kept = await load({ ...row, cal: 92 });
    expect(kept).toMatchObject({ ...serving, ...rest, kind: 'packaged', cal: 92 });
    expect(await load({ ...row, note: null })).toMatchObject({ notes: '', sodiumMg: 120 });
  });

  it('fuel: a food missing its allergens is listed until they are set, and nothing else of it changes', async () => {
    h.at(DAY);
    const api = h.api();
    const shake = (await api.upsertFood(SHAKE!)).food; // allergens: null
    await api.upsertFood(RICE!); // []
    const list = async () => (await api.searchFoods({ needsAllergens: true })).map((f) => f.id);
    expect(await list()).toEqual([shake.id]);
    const { food: saved, stale } = await api.setFoodAllergens(shake.id, [FX_ALLERGEN], null);
    expect(stale).toBe(false);
    expect(saved).toEqual({ ...shake, allergens: [FX_ALLERGEN], updatedAt: saved.updatedAt });
    expect(await list()).toEqual([]);
    expect(await api.setFoodAllergens(shake.id, [], null)).toEqual({ food: saved, stale: true });
    expect((await api.searchFoods({ query: shake.name }))[0]).toEqual(saved);
    await expect(api.setFoodAllergens('missing', [], null)).rejects.toThrow('No food missing');
  });

  it('fuel: a log item’s own tags never hide its library food’s match', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const bar = (await api.upsertFood(BAR!)).food;
    const shake = (await api.upsertFood(SHAKE!)).food;
    const log = async (foodId: string, allergens: string[]) => {
      h.advance(5 * 60_000); // past the double-log window, so only allergen warnings can show
      const r = await api.logFood({ day: DAY, items: [{ foodId, allergens }] });
      return r.warnings.map((w) => w.kind);
    };
    expect(await log(bar.id, [])).toEqual(['allergen']);
    expect(await log(shake.id, [])).toEqual([]); // the caller answers what the source left out
    expect(await log(shake.id, [FX_ALLERGEN])).toEqual(['allergen']);
  });

  it('fuel: a combo warns for its components’ allergens on upsert, parse and log, and names an unpublished one too', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const id = async (f: typeof BAR) => (await api.upsertFood(f!)).food.id;
    const [bar, rice, shake] = [await id(BAR), await id(RICE), await id(SHAKE)];
    const combo = (name: string, ids: string[], allergens?: string[]) =>
      api.upsertFood({
        name,
        basis: 'per_serving',
        cal: 0,
        proteinG: 0,
        fatG: 0,
        carbsG: 0,
        components: ids.map((foodId) => ({ foodId, amount: 1, unit: 'serving' as const })),
        ...(allergens && { allergens }),
      });
    const kinds = (r: { warnings: { kind: string }[] }) => r.warnings.map((w) => w.kind);
    const cases = [
      {
        name: 'Tagged box',
        ids: [bar, rice],
        own: undefined,
        want: ['allergen'],
        tags: [FX_ALLERGEN],
      },
      // Tags of the combo's own never hide a component's.
      {
        name: 'Claimed clean box',
        ids: [bar, rice],
        own: [],
        want: ['allergen'],
        tags: [FX_ALLERGEN],
      },
      {
        name: 'Own tag box',
        ids: [rice],
        own: [FX_ALLERGEN],
        want: ['allergen'],
        tags: [FX_ALLERGEN],
      },
      { name: 'Plain box', ids: [rice], own: undefined, want: [], tags: [] },
      {
        name: 'Unknown box',
        ids: [rice, shake],
        own: [],
        want: ['allergens_unpublished'],
        tags: null,
      },
      {
        name: 'Own tag and unknown box',
        ids: [rice, shake],
        own: [FX_ALLERGEN],
        want: ['allergen', 'allergens_unpublished'],
        tags: null,
      },
      {
        name: 'Mixed box',
        ids: [bar, shake],
        own: undefined,
        want: ['allergen', 'allergens_unpublished'],
        tags: null,
      },
    ];
    for (const c of cases) {
      const made = await combo(c.name, c.ids, c.own);
      expect([c.name, 'upsert', kinds(made)]).toEqual([c.name, 'upsert', c.want]);
      expect([c.name, made.food.allergens]).toEqual([c.name, c.tags]);
      // An update warns the same, and answers the same tags.
      const upd = await combo(c.name, c.ids);
      expect([c.name, upd.created, kinds(upd), upd.food.allergens]).toEqual([
        c.name,
        false,
        c.want,
        c.tags,
      ]);
      expect([c.name, 'parse', kinds(await api.parseFood(c.name))]).toEqual([
        c.name,
        'parse',
        c.want,
      ]);
      const log = await api.logFood({ day: DAY, items: [{ foodId: made.food.id }] });
      expect([c.name, 'log', kinds(log)]).toEqual([c.name, 'log', c.want]);
      const entry = log.view.entries.find((e) => e.id === log.created[0])!;
      expect([c.name, entry.allergens]).toEqual([c.name, c.tags]);
      const [found] = await api.searchFoods({ query: c.name });
      expect([c.name, found!.allergens]).toEqual([c.name, c.tags]);
      // Saving back what a read answered leaves the combo's own tags as they were.
      await api.upsertFood(foodInputOf(found!));
      const saved = kinds(await api.parseFood(c.name));
      expect([c.name, 'saved back', saved]).toEqual([c.name, 'saved back', c.want]);
    }
    // An imported entry named after a food snapshots that food's tags, a combo's filled in.
    const names = ['Tagged box', 'Mixed box', RICE!.name];
    const ids = names.map(() => ulid());
    const macros = { cal: 100, proteinG: 1, fatG: 1, carbsG: 1 };
    const entries = names.map((name, i) => ({
      id: ids[i]!,
      day: DAY,
      name,
      seq: 50 + i,
      ...macros,
    }));
    await api.importFuel({ entries });
    const snap = (await day()).entries.filter((e) => ids.includes(e.id));
    expect(Object.fromEntries(snap.map((e) => [e.name, e.allergens]))).toEqual({
      'Tagged box': [FX_ALLERGEN],
      'Mixed box': null,
      [RICE!.name]: [],
    });
    // A component edited later moves every combo that holds it.
    await api.upsertFood({ ...RICE!, allergens: [FX_ALLERGEN] });
    expect(kinds(await api.parseFood('Plain box'))).toEqual(['allergen']);
  });

  it('fuel: an import check counts a version already live as unchanged, as the import does', async () => {
    h.at(DAY);
    const api = h.api();
    const v = { effectiveFrom: '2026-08-01', cal: 2100, proteinG: 125, fatG: 65, carbsG: 250 };
    await api.setNutritionTargets(v);
    const chunk: FuelImportChunk = { targets: [{ ...v, steps: null, id: 'tgt-import-twin' }] };
    const dry = await api.importFuel({ ...chunk, dryRun: true });
    const real = await api.importFuel(chunk);
    for (const r of [dry, real]) expect(r.targets).toEqual({ created: 0, unchanged: 1 });
  });

  it('fuel: an import is idempotent, a dry run writes nothing, and the chunk cap holds', async () => {
    h.at(DAY);
    const api = h.api();
    const parsed = parseFuelImport(JSON.stringify(fuelSeedFixture('2026-08-03', ' b')));
    const chunks = chunkFuelImport(parsed);
    const dry = { foods: 0, entries: 0, created: 0 };
    for (const c of chunks) {
      const r = await api.importFuel({ ...c, dryRun: true });
      dry.foods += r.foods.created;
      dry.entries += r.entries.created;
      dry.created += createdCount(r.created);
    }
    expect(dry).toEqual({ foods: 2, entries: 14, created: 0 });
    expect(await api.listFuelDays({ from: '2026-08-01', to: DAY })).toEqual([]);
    const run = async () => {
      const out = { foods: 0, entries: 0, created: 0 };
      for (const c of chunks) {
        const r = await api.importFuel(c);
        out.foods += r.foods.created;
        out.entries += r.entries.created;
        out.created += createdCount(r.created);
      }
      return out;
    };
    expect(await run()).toEqual({ foods: 2, entries: 14, created: 2 + 14 + 2 });
    expect(await run()).toEqual({ foods: 0, entries: 0, created: 0 });
    const days = await api.listFuelDays({ from: '2026-08-01', to: DAY });
    expect(days.map((d) => [d.day, d.status])).toEqual([
      ['2026-08-03', 'under'],
      ['2026-08-04', 'partial'],
      ['2026-08-05', 'partial'],
      ['2026-08-06', 'hit'],
      ['2026-08-07', 'close'],
    ]);
    // Over the total with no one list over its own bound (the RPC spec bounds each list).
    const half = FUEL_LIMITS.importRows / 2;
    const big: FuelImportChunk = {
      days: Array.from({ length: half + 1 }, (_, i) => ({
        day: addDays('2026-01-01', i),
        partial: null,
        note: '',
      })),
      targets: Array.from({ length: half }, (_, i) => ({
        id: ulid(),
        effectiveFrom: addDays('2026-01-01', i),
      })),
    };
    await expect(api.importFuel(big)).rejects.toThrow(
      `At most ${FUEL_LIMITS.importRows} rows per import call`,
    );
    await expect(api.listFuelDays({ from: '2026-01-01', to: '2026-12-31' })).rejects.toThrow(
      `At most ${FUEL_LIMITS.rangeDays} days per call`,
    );
  });

  it('fuel: a re-import keeps a deleted entry deleted and never moves the usual flags', async () => {
    h.at(DAY);
    const api = h.api();
    const seed = fuelSeedFixture('2026-08-03');
    const chunks = chunkFuelImport(parseFuelImport(JSON.stringify(seed)));
    for (const c of chunks) await api.importFuel(c);
    const first = (await day('2026-08-03')).entries[0]!;
    await api.deleteFoodEntry('2026-08-03', first.id);
    const shake = (await api.listUsuals()).find((f) => f.name === 'Sample protein shake')!;
    await api.upsertFood({ ...foodInputOf(shake), isUsual: true, usualOrder: 5, defaultAmount: 2 });
    const again = { deletedEarlier: 0, created: 0 };
    for (const c of chunkFuelImport(parseFuelImport(JSON.stringify(seed)))) {
      const r = await api.importFuel(c);
      again.deletedEarlier += r.entries.deletedEarlier;
      again.created += r.entries.created;
    }
    expect(again).toEqual({ deletedEarlier: 1, created: 0 });
    expect((await day('2026-08-03')).entries.map((e) => e.id)).not.toContain(first.id);
    const after = (await api.listUsuals()).find((f) => f.id === shake.id)!;
    expect([after.isUsual, after.usualOrder, after.defaultAmount]).toEqual([true, 5, 2]);
    // A changed carried field updates (T53); the usual flags still stand; a usual's basis never moves under
    // its default amount; a day the user changed since keeps the change.
    await api.setFoodDay('2026-08-04', { partial: false });
    const variant = structuredClone(seed);
    variant.usuals.shake.cal = 210;
    variant.usuals.yogurt.per = '';
    const upd = { updated: 0, notes: [] as string[], written: 0 };
    for (const c of chunkFuelImport(parseFuelImport(JSON.stringify(variant)))) {
      const r = await api.importFuel(c);
      upd.updated += r.foods.updated;
      upd.written += r.days.written;
      upd.notes.push(...r.warnings.filter((w) => w.kind === 'note').map((w) => w.text));
    }
    expect([upd.updated, upd.written]).toEqual([1, 0]);
    expect(upd.notes).toEqual([expect.stringContaining('Sample yogurt: kept its basis')]);
    const re = (await api.listUsuals()).find((f) => f.id === shake.id)!;
    expect([re.cal, re.isUsual, re.usualOrder, re.defaultAmount]).toEqual([210, true, 5, 2]);
    expect((await api.listUsuals()).find((f) => f.name === 'Sample yogurt')!.basis).toBe(
      'per_100g',
    );
    expect((await day('2026-08-04')).partial.flag).toBe(false);
    // A deleted food stays deleted on the next import.
    await api.deleteFood(shake.id);
    const gone = { deletedEarlier: 0, created: 0 };
    for (const c of chunkFuelImport(parseFuelImport(JSON.stringify(seed)))) {
      const r = await api.importFuel(c);
      gone.deletedEarlier += r.foods.deletedEarlier;
      gone.created += r.foods.created;
    }
    expect(gone).toEqual({ deletedEarlier: 1, created: 0 });
    expect((await api.listUsuals()).map((f) => f.name)).not.toContain('Sample protein shake');
  });

  it('fuel: the day view carries steps, the last Flux day within the lookback, and stats only on request', async () => {
    h.at(DAY);
    const api = h.api();
    expect((await day()).today).toBe(true);
    expect((await day()).stats).toBeNull();
    expect((await day(DAY, true)).stats?.d7.daysCounted).toBe(0);
    const set = (d: string) =>
      api.recordFluxSet({
        id: ulid(),
        day: d,
        exerciseId: 'cervical-rotation',
        kind: 'romReps',
        side: null,
        condition: null,
        count: 10,
        avgPeakDeg: 40,
        avgErrorDeg: null,
        rom: { pitch: 1, yaw: 1, roll: 1 },
        calibrated: true,
        delegate: 'GPU',
        durationSec: 60,
        completedAt: Date.parse(`${d}T18:00:00Z`),
        repTaskId: null,
        stoppedEarly: false,
        planned: 10,
      });
    await set(addDays(DAY, -70));
    expect((await day()).daysSinceFlux).toBeNull();
    const near = await set(addDays(DAY, -3));
    expect([(await day()).lastFluxDay, (await day()).daysSinceFlux]).toEqual([addDays(DAY, -3), 3]);
    await api.deleteFluxSet(near.id);
    expect((await day()).daysSinceFlux).toBeNull();
    expect((await day(addDays(DAY, -1))).lastFluxDay).toBeNull(); // a past day: not computed
  });

  it('fuel: export carries every Fuel key, live rows only', async () => {
    h.at(DAY);
    const api = h.api();
    const f = (await api.upsertFood(RICE!)).food;
    await api.deleteFood(f.id);
    // The body rows a clear leaves behind: an all-null check-in, a weigh-in tombstone, a deleted activity.
    await api.setCheckin(DAY, { energy: 3 });
    await api.setCheckin(DAY, { energy: null });
    await api.setWeighIn(DAY, { kg: 74 });
    await api.setWeighIn(DAY, null);
    const a = await api.logActivity({ day: DAY, kind: 'walk', minutes: 30 });
    await api.deleteActivity(DAY, a.created[0]!);
    const x = await api.exportData();
    expect(x.foods).toEqual([]);
    expect(x.foodEntries).toEqual([]);
    expect(x.foodDays).toEqual([]);
    expect(x.stepsDays).toEqual([]);
    expect(x.nutritionTargets).toEqual([]);
    expect(x.nutritionProfile).toBeNull();
    expect(x.weighIns).toEqual([]);
    expect(x.bodyActivities).toEqual([]);
    expect(x.bodyCheckins).toEqual([]);
  });

  it('fuel: parse proposes, never writes', async () => {
    h.at(DAY);
    const api = h.api();
    await api.upsertFood(RICE!);
    const r = await api.parseFood('150 g sample rice, a unicorn');
    expect(r.items.map((i) => [i.confidence, i.macros?.cal ?? null])).toEqual([
      ['medium', 180],
      ['unknown', null],
    ]);
    expect((await day()).entries).toEqual([]);
    await expect(api.parseFood('  ')).rejects.toThrow('Nothing to parse');
  });
}
