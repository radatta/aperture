import { describe, expect, it } from 'vitest';
import { CasBusyError } from './casRetry';
import { ConditionFailedError, InMemoryDoc } from './DocClient';
import { DynamoFuelStore } from './fuelStore';
import { pk, sk } from './keys';
import { liveWrites } from './writes';
import type { Writes } from './writes';

// Clearing a day's meta or steps overwrites the row with its empty value: no row is ever deleted
// (docs/arch/TECH.md §2), and a later write over the cleared row still wins its compare-and-set. The store
// has no delete path today, so the `deletes` spy only guards against one being added; the read-backs of the
// cleared rows, and the writes over them, are the real check.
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

describe('DynamoFuelStore — steps under a race', () => {
  it('a post that loses every try is busy (the route’s 409), and wrote nothing', async () => {
    const doc = new InMemoryDoc();
    const live = liveWrites(doc, 'prod');
    let tries = 0;
    const writes: Writes = {
      ...live,
      putIf: async () => {
        tries++;
        throw new ConditionFailedError();
      },
    };
    const s = new DynamoFuelStore(doc, writes, 'u1');
    await expect(s.raiseSteps('2026-01-05', 5000, 10)).rejects.toBeInstanceOf(CasBusyError);
    expect(tries).toBe(4);
    expect((await s.dayRows('2026-01-05')).steps).toBeNull();
  });
});

// The body rows share each day's `fuel#d#<day>#` prefix with the food rows: each port reads only its own,
// the weigh-in range keeps tombstones (the engine filters them), and every write is a compare-and-set.
describe('DynamoFuelStore — body rows beside the food rows', () => {
  const W = (day: string, kg: number, updatedAt: number, deletedAt: number | null = null) => ({
    day,
    kg,
    measuredAt: null,
    context: '',
    note: '',
    loggedBy: 'app' as const,
    updatedAt,
    deletedAt,
  });
  const C = (day: string, updatedAt: number) => ({
    day,
    sleepHours: 7,
    sleepQuality: null,
    energy: 3,
    neckPain: null,
    stomach: null,
    mood: null,
    note: '',
    updatedAt,
  });
  const A = (day: string, id: string, updatedAt: number) => ({
    id,
    userId: 'u1',
    createdAt: 1,
    updatedAt,
    deletedAt: null,
    day,
    kind: 'walk' as const,
    minutes: 30,
    intensity: null,
    steps: null,
    neckOk: null,
    startedAt: null,
    note: '',
    loggedBy: 'app' as const,
  });

  it('reads, ranges and exports body rows apart from food rows', async () => {
    const doc = new InMemoryDoc();
    const s = new DynamoFuelStore(doc, liveWrites(doc, 'prod'), 'u1');
    const d1 = '2026-01-05';
    const d2 = '2026-01-06';
    await s.replaceMeta(d1, { day: d1, partial: true, note: '', hunger: null, updatedAt: 1 }, null);
    expect(await s.replaceWeighIn(d1, W(d1, 74, 1), null)).toBe(true);
    expect(await s.replaceCheckin(d1, C(d1, 1), null)).toBe(true);
    expect(await s.putActivityIfAbsent(A(d1, 'A1', 1))).toBe(true);
    expect(await s.putActivityIfAbsent(A(d1, 'A1', 1))).toBe(false); // put-if-absent
    expect(await s.putActivityIfAbsent(A(d1, 'A0', 2))).toBe(true);
    // A suffix neither port knows is skipped by both.
    await doc.put({ PK: pk('u1'), SK: `${sk.fuelDay(d1)}x`, day: d1 });
    expect(await s.replaceWeighIn(d2, W(d2, 73, 1, 1), null)).toBe(true); // a cleared day

    expect(await s.bodyRows(d1)).toEqual({
      day: d1,
      weighIn: W(d1, 74, 1),
      checkin: C(d1, 1),
      activities: [A(d1, 'A0', 2), A(d1, 'A1', 1)], // in key order
    });
    expect(await s.bodyRows('2026-01-07')).toEqual({
      day: '2026-01-07',
      weighIn: null,
      checkin: null,
      activities: [],
    });
    // The food reads never see a body row.
    expect(await s.dayRows(d1)).toEqual({
      day: d1,
      entries: [],
      meta: { day: d1, partial: true, note: '', hunger: null, updatedAt: 1 },
      steps: null,
    });
    expect((await s.rangeRows(d1, d2)).map((r) => r.day)).toEqual([d1]);
    // The weigh-in range is bounded on both ends and keeps the tombstone.
    expect((await s.weighIns(d1, d2)).map((w) => [w.day, w.deletedAt])).toEqual([
      [d1, null],
      [d2, 1],
    ]);
    expect((await s.weighIns(d2, d2)).map((w) => w.day)).toEqual([d2]);
    expect((await s.weighIns(d1, d1)).map((w) => w.day)).toEqual([d1]); // the upper bound holds
    // The day view reads the day once, and parses both halves from it.
    const before = doc.queries.length;
    const both = await s.dayWithBody(d1);
    expect(doc.queries.length - before).toBe(1);
    expect(both).toEqual({ rows: await s.dayRows(d1), body: await s.bodyRows(d1) });
    expect(await s.weighIns('2026-01-07', '2026-01-09')).toEqual([]);
    // The export reads the day collection once for both halves.
    const q = doc.queries.length;
    const all = await s.all();
    expect(all.weighIns.map((w) => w.day)).toEqual([d1, d2]);
    expect(all.bodyActivities.map((a) => a.id)).toEqual(['A0', 'A1']);
    expect(all.bodyCheckins.map((c) => c.day)).toEqual([d1]);
    expect(doc.queries.filter((x, i) => i >= q && x.prefix === sk.fuelDaysPrefix())).toHaveLength(
      1,
    );
    expect(Object.keys(all).sort()).toEqual([
      'bodyActivities',
      'bodyCheckins',
      'foodDays',
      'foodEntries',
      'foods',
      'nutritionProfile',
      'nutritionTargets',
      'stepsDays',
      'weighIns',
    ]);
    expect(all.foodDays.map((m) => m.day)).toEqual([d1]);
  });

  // The summary's two range reads (T43): each one Query, bounded on both ends; tombstones come back (the
  // summary drops them). The day range is read once, for its food rows and its body rows both.
  it('the summary reads: the day and Flux ranges hold their from and to, one Query each', async () => {
    const doc = new InMemoryDoc();
    const s = new DynamoFuelStore(doc, liveWrites(doc, 'prod'), 'u1');
    const days = ['2026-01-04', '2026-01-05', '2026-01-06', '2026-01-07'];
    for (const [i, d] of days.entries()) {
      await s.replaceCheckin(d, C(d, 1), null);
      await s.putActivityIfAbsent(A(d, `A${i}`, 1));
      await doc.put({
        PK: pk('u1'),
        SK: sk.flux(d, `F${i}`),
        id: `F${i}`,
        day: d,
        deletedAt: i === 2 ? 5 : null,
      });
    }
    await s.replaceWeighIn(days[1]!, W(days[1]!, 74, 1), null);
    await s.replaceWeighIn(days[2]!, W(days[2]!, 73, 1, 1), null); // a cleared day
    await s.replaceMeta(
      days[2]!,
      { day: days[2]!, partial: true, note: '', hunger: null, updatedAt: 1 },
      null,
    );
    const before = doc.queries.length;
    const r = await s.rangeWithBody(days[1]!, days[2]!);
    expect(r.body.checkins.map((c) => c.day)).toEqual([days[1], days[2]]);
    expect(r.body.activities.map((x) => x.id)).toEqual(['A1', 'A2']);
    expect(r.body.weighIns.map((w) => [w.day, w.deletedAt])).toEqual([
      [days[1], null],
      [days[2], 1],
    ]);
    expect(r.rows.map((x) => [x.day, x.meta?.partial ?? null])).toEqual([[days[2], true]]);
    const f = await s.fluxSets(days[1]!, days[2]!);
    expect(f.map((x) => [x.id, x.deletedAt])).toEqual([
      ['F1', null],
      ['F2', 5],
    ]);
    expect(f[0]).not.toHaveProperty('PK');
    const qs = doc.queries.slice(before);
    expect(qs.map((x) => x.prefix)).toEqual([sk.fuelDaysPrefix(), sk.fluxAllPrefix()]);
    expect(qs[1]!.consistent).toBeFalsy();
    // The habit nudges read it strongly, tombstones included: a deleted set still moves their due time.
    const strong = await s.fluxSets(days[1]!, days[2]!, true);
    expect(strong).toEqual(f);
    expect(doc.queries.at(-1)).toEqual({
      prefix: 'flux#',
      from: `flux#${days[1]}#`,
      to: `flux#${days[2]}#\uffff`,
      consistent: true,
    });
    expect((await s.fluxSets(days[3]!, days[3]!)).map((x) => x.id)).toEqual(['F3']);
    expect(await s.fluxSets('2026-02-01', '2026-02-09')).toEqual([]);
  });

  it('a stale updatedAt loses each compare-and-set, and the row keeps the winner', async () => {
    const doc = new InMemoryDoc();
    const s = new DynamoFuelStore(doc, liveWrites(doc, 'prod'), 'u1');
    const d = '2026-01-05';
    await s.replaceWeighIn(d, W(d, 74, 1), null);
    await s.replaceCheckin(d, C(d, 1), null);
    await s.putActivityIfAbsent(A(d, 'A1', 1));
    expect(await s.replaceWeighIn(d, W(d, 75, 3), null)).toBe(false);
    expect(await s.replaceWeighIn(d, W(d, 75, 3), 2)).toBe(false);
    expect(await s.replaceCheckin(d, C(d, 3), 2)).toBe(false);
    expect(await s.replaceActivity({ ...A(d, 'A1', 3), minutes: 45 }, 2)).toBe(false);
    expect(await s.replaceActivity({ ...A(d, 'A1', 3), minutes: 45 }, 1)).toBe(true);
    const r = await s.bodyRows(d, true);
    expect([r.weighIn?.kg, r.checkin?.updatedAt, r.activities[0]?.minutes]).toEqual([74, 1, 45]);
  });
});
