import { beforeEach, describe, expect, it, vi } from 'vitest';
import { USER_TIME_ZONE } from '../dates';
import { fluxSetError } from '../flux/history';
import type { FluxSet } from '../types';
import { createUlid } from '../ulid';
import { bodyContract } from './bodyContract';
import type { BodyApi } from './bodyContract';
import { BodyEngine, liveBody } from './bodyEngine';
import { emptyBodyTables, MemoryBodyStore } from './bodyMemoryStore';
import type { BodyDayView, WeighIn } from './bodyTypes';

// The body contract on the engine alone (contractTests.ts runs the same suite on the stub and the Lambda).
describe('body engine — contract on the memory store', () => {
  let clock = 0;
  let api: BodyApi;
  let tables = emptyBodyTables();
  beforeEach(() => {
    clock = 1_700_000_000_000;
    tables = emptyBodyTables();
    const s = new MemoryBodyStore(() => tables);
    let note = '';
    let strong = false;
    // Flux's table, as the stub keeps it: the summary joins it read-only.
    const sets: FluxSet[] = [];
    const view = async (day: string): Promise<{ day: string; body: BodyDayView }> => ({
      day,
      body: engine.dayView(await s.bodyRows(day)),
    });
    const engine: BodyEngine<{ day: string; body: BodyDayView }> = new BodyEngine({
      store: s,
      now: () => clock,
      newId: createUlid(() => clock),
      userId: 'u',
      timeZone: USER_TIME_ZONE,
      dayStartHour: async () => 4,
      strong: () => strong,
      wrote: () => {
        strong = true;
      },
      view,
      activityNote: async () => note,
      range: async (from, to) => ({ body: await s.bodyRange(from, to), days: [], goal: null }),
      fluxSets: async (from, to) => sets.filter((x) => x.day >= from && x.day <= to),
    });
    api = {
      getFuelDay: async (input = {}) => view(input.day!),
      setNutritionProfile: async (p) => {
        if (p.activityNote !== undefined) note = p.activityNote;
      },
      setCheckin: (d, p) => engine.setCheckin(d, p),
      setWeighIn: (d, w) => engine.setWeighIn(d, w),
      listWeights: (r) => engine.listWeights(r),
      logActivity: (i) => engine.logActivity(i),
      updateActivity: (d, id, p) => engine.updateActivity(d, id, p),
      deleteActivity: (d, id) => engine.deleteActivity(d, id),
      getBodySummary: (i) => engine.getBodySummary(i),
      recordFluxSet: async (i) => {
        const err = fluxSetError(i);
        if (err) throw new Error(err);
        const t = clock;
        sets.push({
          ...i,
          avgPeakDeg: i.avgPeakDeg ?? null,
          avgErrorDeg: i.avgErrorDeg ?? null,
          userId: 'u',
          createdAt: t,
          updatedAt: t,
          deletedAt: null,
        });
      },
      deleteFluxSet: async (id) => {
        const x = sets.find((s) => s.id === id);
        if (x) x.deletedAt = clock;
      },
    };
  });
  bodyContract({
    api: () => api,
    at: (day) => {
      clock = Date.parse(`${day}T20:00:00Z`);
    },
    advance: (ms) => {
      clock += ms;
    },
  });

  // Clears never delete a row (docs/arch/TECH.md §2): the stored rows stay, as an all-null check-in and a
  // weigh-in tombstone, and the export leaves both out.
  it('body: a cleared check-in and weigh-in keep their rows; the export skips them', async () => {
    clock = Date.parse('2026-08-20T20:00:00Z');
    await api.setCheckin('2026-08-20', { energy: 3 });
    await api.setCheckin('2026-08-20', { energy: null });
    await api.setWeighIn('2026-08-20', { kg: 74 });
    await api.setWeighIn('2026-08-20', null);
    expect(tables.bodyCheckins).toEqual([
      expect.objectContaining({ day: '2026-08-20', energy: null }),
    ]);
    expect(tables.weighIns).toEqual([
      expect.objectContaining({ kg: 74, deletedAt: expect.any(Number) }),
    ]);
    expect(liveBody(tables)).toEqual({ weighIns: [], bodyActivities: [], bodyCheckins: [] });
    // A new weigh-in on the cleared day revives the row and replaces nothing.
    const back = await api.setWeighIn('2026-08-20', { kg: 75 });
    expect(back.replaced).toBeNull();
    expect(tables.weighIns).toEqual([expect.objectContaining({ kg: 75, deletedAt: null })]);
  });
});

// The summary's reads: the range's one read carries its weigh-ins, and the prompt's two weeks get their own
// bounded read only when the range doesn't cover them, so a read never spans from an old range to today.
describe('body engine — summary reads', () => {
  it('reads the prompt window apart only when the range misses it, and counts a day once', async () => {
    const clock = Date.parse('2026-08-20T20:00:00Z');
    const tables = emptyBodyTables();
    const store = new MemoryBodyStore(() => tables);
    const w = (day: string, kg: number): WeighIn => ({
      day,
      kg,
      measuredAt: null,
      context: '',
      note: '',
      loggedBy: 'app',
      updatedAt: 1,
      deletedAt: null,
    });
    tables.weighIns.push(w('2026-06-18', 74), w('2026-08-10', 73), w('2026-08-16', 72));
    const weighIns = vi.spyOn(store, 'weighIns');
    const ranges: string[][] = [];
    const engine = new BodyEngine({
      store,
      now: () => clock,
      newId: createUlid(() => clock),
      userId: 'u',
      timeZone: USER_TIME_ZONE,
      dayStartHour: async () => 4,
      strong: () => false,
      wrote: () => {},
      view: async (day: string) => ({ day }),
      activityNote: async () => '',
      range: async (from, to) => {
        ranges.push([from, to]);
        return { body: await store.bodyRange(from, to), days: [], goal: null };
      },
      fluxSets: async () => [],
    });
    const reads = () => weighIns.mock.calls.map((c) => [c[0], c[1]]);
    // The default: 92 days to today covers the prompt's window, so the range's read is the only one.
    const all = await engine.getBodySummary({});
    expect(ranges).toEqual([['2026-05-21', '2026-08-20']]);
    expect(reads()).toEqual([]);
    expect(all.weight.points.map((p) => p.kg)).toEqual([74, 73, 72]);
    expect(all.weighInDue).toBe(true);
    // A week to today starts inside the window: the window's own read, and a day in both counts once.
    ranges.length = 0;
    const week = await engine.getBodySummary({ days: 7 });
    expect(ranges).toEqual([['2026-08-14', '2026-08-20']]);
    expect(reads()).toEqual([['2026-08-07', '2026-08-20']]);
    expect(week.weight.points.map((p) => p.kg)).toEqual([72]);
    // Far back: the range, and the window apart; the prompt still sees the recent weigh-ins.
    weighIns.mockClear();
    ranges.length = 0;
    const old = await engine.getBodySummary({ days: 7, to: '2026-06-20' });
    expect(ranges).toEqual([['2026-06-14', '2026-06-20']]);
    expect(reads()).toEqual([['2026-08-07', '2026-08-20']]);
    expect(old.weight.points.map((p) => p.kg)).toEqual([74]);
    expect(old.weighInDue).toBe(true);
  });
});
