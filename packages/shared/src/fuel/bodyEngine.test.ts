import { beforeEach, describe, expect, it } from 'vitest';
import { USER_TIME_ZONE } from '../dates';
import { createUlid } from '../ulid';
import { bodyContract } from './bodyContract';
import type { BodyApi } from './bodyContract';
import { BodyEngine } from './bodyEngine';
import { emptyBodyTables, MemoryBodyStore } from './bodyMemoryStore';
import type { BodyDayView } from './bodyTypes';

// The body contract on the engine alone, before it is wired into FuelEngine and the two clients
// (contractTests.ts runs the same suite on the stub and the Lambda once it is).
describe('body engine — contract on the memory store', () => {
  let clock = 0;
  let api: BodyApi;
  let tables = emptyBodyTables();
  let eng: BodyEngine<{ day: string; body: BodyDayView }>;
  beforeEach(() => {
    clock = 1_700_000_000_000;
    tables = emptyBodyTables();
    const s = new MemoryBodyStore(() => tables);
    let note = '';
    let strong = false;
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
    });
    eng = engine;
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
    expect(await eng.exportBody()).toEqual({ weighIns: [], bodyActivities: [], bodyCheckins: [] });
    // A new weigh-in on the cleared day revives the row and replaces nothing.
    const back = await api.setWeighIn('2026-08-20', { kg: 75 });
    expect(back.replaced).toBeNull();
    expect(tables.weighIns).toEqual([expect.objectContaining({ kg: 75, deletedAt: null })]);
  });
});
