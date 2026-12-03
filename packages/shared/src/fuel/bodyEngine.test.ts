import { beforeEach, describe } from 'vitest';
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
  beforeEach(() => {
    clock = 1_700_000_000_000;
    const tables = emptyBodyTables();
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
});
