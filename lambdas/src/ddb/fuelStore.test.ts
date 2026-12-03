import { describe, expect, it } from 'vitest';
import { InMemoryDoc } from './DocClient';
import { DynamoFuelStore } from './fuelStore';
import { liveWrites } from './writes';
import type { Writes } from './writes';

// Clearing a day's meta or steps overwrites the row with its empty value: no row is ever deleted
// (docs/arch/TECH.md §2), and a later write over the cleared row still wins its compare-and-set.
describe('DynamoFuelStore — clears never delete', () => {
  it('meta and steps clear by overwrite; the next write and post build on the cleared row', async () => {
    const doc = new InMemoryDoc();
    const live = liveWrites(doc, 'prod');
    const deletes: string[] = [];
    const writes: Writes = {
      ...live,
      delete: (pk, sk) => (deletes.push(sk), live.delete(pk, sk)),
      deleteIf: (pk, sk, e) => (deletes.push(sk), live.deleteIf(pk, sk, e)),
    };
    const s = new DynamoFuelStore(doc, writes, 'u1');
    const day = '2026-01-05';
    const set = { day, partial: true, note: 'x', hunger: null, updatedAt: 1 };
    expect(await s.replaceMeta(day, set, null)).toBe(true);
    const empty = { day, partial: null, note: '', hunger: null, updatedAt: 2 };
    expect(await s.replaceMeta(day, empty, 1)).toBe(true);
    expect((await s.dayRows(day)).meta).toEqual(empty);
    expect(await s.replaceMeta(day, { ...set, updatedAt: 3 }, 2)).toBe(true);

    await s.raiseSteps(day, 5000, 10);
    await s.setSteps(day, null, 11);
    expect((await s.dayRows(day)).steps).toEqual({ day, steps: null, updatedAt: 11 });
    expect(await s.raiseSteps(day, 300, 12)).toEqual({ day, steps: 300, updatedAt: 12 });
    expect(deletes).toEqual([]);
  });
});
