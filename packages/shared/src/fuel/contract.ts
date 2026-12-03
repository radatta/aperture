import { expect, it } from 'vitest';
import type { ApiClient } from '../api';
import { addDays } from '../dates';
import { ulid } from '../ulid';
import { chunkFuelImport, parseFuelImport } from './import';
import { fuelFoodFixtures, fuelSeedFixture, FX_ALLERGEN, FX_OTHER_TAG } from './fixtures';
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
const [BAR, RICE, YOGURT] = fuelFoodFixtures();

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

  it('fuel: targets are append-only versions; a past day keeps its own; removing a version falls back', async () => {
    h.at(DAY);
    const api = h.api();
    await expect(
      api.setNutritionTargets({ effectiveFrom: '2026-08-01', cal: 2000 }),
    ).rejects.toThrow('The first targets need cal, proteinG, fatG and carbsG');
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

  it('fuel: an import is idempotent, a dry run writes nothing, and the chunk cap holds', async () => {
    h.at(DAY);
    const api = h.api();
    const parsed = parseFuelImport(JSON.stringify(fuelSeedFixture('2026-08-03', FX_OTHER_TAG)));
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
    const x = await api.exportData();
    expect(x.foods).toEqual([]);
    expect(x.foodEntries).toEqual([]);
    expect(x.foodDays).toEqual([]);
    expect(x.stepsDays).toEqual([]);
    expect(x.nutritionTargets).toEqual([]);
    expect(x.nutritionProfile).toBeNull();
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
