import { describe, expect, it } from 'vitest';
import { chunkFuelImport, dryRunChunks, normConfidence, parseFuelImport, stableId } from './import';
import { fuelLibraryFixtureMd, fuelSeedFixture, FX_ALLERGEN } from './fixtures';
import { isUlid } from '../ulid';
import { summarizeDay } from './calc';
import type { FoodEntry, NutritionTargets } from './types';

describe('fuel import', () => {
  it('a seed maps days, flags, usuals and targets (with a backfill version before setOn)', () => {
    const p = parseFuelImport(JSON.stringify(fuelSeedFixture('2026-01-05')));
    expect(p.kind).toBe('seed');
    expect(p.entries).toHaveLength(14);
    expect(p.entries[0]).toMatchObject({
      day: '2026-01-05',
      name: 'Sample toast',
      amountText: '2 slices',
      cal: 400,
      proteinG: 10,
      fatG: 10,
      carbsG: 60,
      fractionEaten: 1,
    });
    expect(p.days).toEqual([
      { day: '2026-01-06', partial: true, note: 'Only one meal was logged.' },
    ]);
    expect(p.foods.map((f) => [f.name, f.basis, f.isUsual, f.usualOrder, f.defaultAmount])).toEqual(
      [
        ['Sample protein shake', 'per_serving', true, 1, null],
        ['Sample yogurt', 'per_100g', true, 2, 150],
      ],
    );
    expect(p.targets.map((t) => [t.effectiveFrom, t.cal])).toEqual([
      ['2026-01-05', 2000],
      ['2026-01-07', 2000],
    ]);
    expect(p.counts.weightsSkipped).toBe(0);
  });

  it('the seed reads back as the cases it was built for', () => {
    const p = parseFuelImport(JSON.stringify(fuelSeedFixture('2026-01-05')));
    const targets = p.targets.map((t) => ({
      ...t,
      userId: 'u',
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      steps: null,
      note: '',
    })) as NutritionTargets[];
    const sum = (day: string) =>
      summarizeDay(
        day,
        p.entries
          .filter((e) => e.day === day)
          .map((e) => ({ ...e, deletedAt: null }) as unknown as FoodEntry),
        p.days.find((d) => d.day === day) ?? null,
        targets,
      );
    expect([sum('2026-01-05').totals.cal, sum('2026-01-05').status]).toEqual([1200, 'under']);
    expect(sum('2026-01-06').status).toBe('partial');
    expect(sum('2026-01-07')).toMatchObject({
      status: 'partial',
      partial: { flag: null, auto: true },
    });
    expect([
      sum('2026-01-08').totals.cal,
      sum('2026-01-08').totals.proteinG,
      sum('2026-01-08').status,
    ]).toEqual([2000, 110, 'hit']);
    expect(sum('2026-01-09').status).toBe('close');
  });

  it('entry ids are stable across runs, count repeats within a day, and ignore file position', () => {
    const a = parseFuelImport(JSON.stringify(fuelSeedFixture()));
    const b = parseFuelImport(JSON.stringify(fuelSeedFixture()));
    expect(a.entries.map((e) => e.id)).toEqual(b.entries.map((e) => e.id));
    const d3 = a.entries.filter((e) => e.day === '2026-01-08');
    const shakes = d3.filter((e) => e.name === 'Sample shake');
    expect(new Set(shakes.map((e) => e.id)).size).toBe(2);
    expect(a.entries.every((e) => isUlid(e.id))).toBe(true);
    // A row inserted earlier in the day keeps every other id.
    const seed = fuelSeedFixture();
    seed.days['2026-01-08']!.entries.unshift({
      name: 'Inserted',
      amount: '1',
      cal: 1,
      p: 0,
      f: 0,
      c: 0,
    });
    const c = parseFuelImport(JSON.stringify(seed));
    expect(
      c.entries
        .filter((e) => e.name !== 'Inserted')
        .map((e) => e.id)
        .sort(),
    ).toEqual(a.entries.map((e) => e.id).sort());
    expect(stableId('2026-01-08', 'k')).not.toBe(stableId('2026-01-09', 'k'));
  });

  it('every chunk of a check carries the file’s profile, and the import’s only the first', () => {
    const row = (i: number) => ({ item: `Sample ${i}`, cal: 1, p: 1, f: 1, c: 1 });
    const foods = Array.from({ length: 5 }, (_, i) => row(i));
    const p = parseFuelImport(JSON.stringify({ foods, profile: { allergens: [FX_ALLERGEN] } }));
    expect(chunkFuelImport(p, 2).map((c) => !!c.profile)).toEqual([true, false, false]);
    expect(dryRunChunks(p, 2).map((c) => [c.dryRun, c.profile?.allergens])).toEqual([
      [true, [FX_ALLERGEN]],
      [true, [FX_ALLERGEN]],
      [true, [FX_ALLERGEN]],
    ]);
  });

  it('a library markdown file maps both row shapes; a missing macro is skipped, never zeroed', () => {
    const p = parseFuelImport(fuelLibraryFixtureMd());
    expect(p.kind).toBe('library');
    expect(p.foods).toHaveLength(2);
    expect(p.foods[0]).toMatchObject({
      brand: 'Fixture Grill',
      place: 'Fixture Grill',
      kind: 'restaurant',
      servingUnit: 'g',
      confidence: 'high',
      allergens: [FX_ALLERGEN],
    });
    expect(p.foods[1]).toMatchObject({
      brand: 'Fixture Drinks',
      place: undefined, // the file doesn't say
      servingUnit: 'ml',
      confidence: 'low',
      allergens: null,
    });
    expect(p.skipped).toEqual([
      { row: 'row 3 (Sample mystery side)', reason: 'a macro is missing' },
    ]);
    expect(p.counts.servingUnitAssumed).toBe(1);
    expect(p.tags).toEqual([FX_ALLERGEN]);
    expect(
      parseFuelImport(
        JSON.stringify({
          foods: JSON.parse(fuelLibraryFixtureMd().split('```json')[1]!.split('```')[0]!),
        }),
      ).foods,
    ).toHaveLength(2);
  });

  it('confidence goes by its leading word', () => {
    expect(
      ['high for macros', 'Medium', 'none', 'low as a stand-in', undefined].map(normConfidence),
    ).toEqual(['high', 'medium', 'low', 'low', 'low']);
  });

  it('refuses a file that is not Fuel', () => {
    expect(() => parseFuelImport('hello')).toThrow('No JSON found');
    expect(() => parseFuelImport('{"x":1}')).toThrow('Not a Fuel file');
  });

  it('chunks foods first, then targets, days and entries, at most n rows each', () => {
    const p = parseFuelImport(JSON.stringify(fuelSeedFixture()));
    const chunks = chunkFuelImport(p, 5);
    expect(chunks[0]!.foods).toHaveLength(2);
    expect(chunks.slice(1).flatMap((c) => c.entries ?? [])).toHaveLength(14);
    for (const c of chunks)
      expect(
        (c.foods?.length ?? 0) +
          (c.entries?.length ?? 0) +
          (c.days?.length ?? 0) +
          (c.targets?.length ?? 0),
      ).toBeLessThanOrEqual(5);
  });

  it('an over-long field skips its row and names it, and the rest of the file still comes in (F536)', () => {
    const row = (over: Record<string, unknown>) => ({
      item: 'Sample oat bar',
      basis: 'per serving',
      cal: 200,
      protein_g: 10,
      fat_g: 5,
      carbs_g: 30,
      ...over,
    });
    const long = (n: number) => 'x'.repeat(n + 1);
    const p = parseFuelImport(
      JSON.stringify({
        foods: [
          row({ item: 'Sample rice' }),
          row({ as_of: long(64) }),
          row({ chain: long(200) }),
          row({ serving_label: long(200) }),
          row({ source_url: `https://example.com/${long(20_000)}` }),
          row({ allergens: [long(40)] }),
          row({ allergens: Array.from({ length: 31 }, (_, i) => `tag ${i}`) }),
          row({ cal: 20_001 }),
        ],
        profile: {
          sex: long(64),
          allergens: [FX_ALLERGEN, ' '],
          diet_notes: long(500),
          activity_note: 'Sample activity',
        },
      }),
    );
    expect(p.foods.map((f) => f.name)).toEqual(['Sample rice']);
    expect(p.skipped).toEqual([
      { row: 'row 2 (Sample oat bar)', reason: 'as_of is over 64 characters' },
      { row: 'row 3 (Sample oat bar)', reason: 'chain is over 200 characters' },
      { row: 'row 4 (Sample oat bar)', reason: 'serving_label is over 200 characters' },
      { row: 'row 5 (Sample oat bar)', reason: 'source_url is over 20,000 characters' },
      { row: 'row 6 (Sample oat bar)', reason: 'allergens has a tag over 40 characters' },
      { row: 'row 7 (Sample oat bar)', reason: 'allergens has over 30 tags' },
      { row: 'row 8 (Sample oat bar)', reason: 'a macro is outside 0 to 20,000' },
      { row: 'profile', reason: 'sex is over 64 characters' },
      { row: 'profile', reason: 'diet_notes is over 500 characters' },
    ]);
    expect(p.profile).toEqual({ allergens: [FX_ALLERGEN], activityNote: 'Sample activity' });
    expect(p.tags).toEqual([]); // a skipped row's tags aren't the file's
  });
});
