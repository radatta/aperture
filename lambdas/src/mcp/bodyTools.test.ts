import { beforeEach, describe, expect, it } from 'vitest';
import { USER_TIME_ZONE, addDays, createUlid } from '@aperture/shared';
import type { ApiMethod } from '@aperture/shared';
import { BodyEngine, MemoryBodyStore, emptyBodyTables } from '@aperture/shared';
import type {
  BodyDayView,
  BodyDayViewLb,
  BodySummary,
  WeighInLb,
  WeightSeriesLb,
} from '@aperture/shared';
import type { FluxSet, FuelDayView, FuelDaySummary } from '@aperture/shared';
import { InMemoryDoc } from '../ddb/DocClient';
import { Repo } from '../ddb/repo';
import { liveWrites } from '../ddb/writes';
import { BackendClient } from '../backend';
import { BODY_TOOLS } from './bodyTools';
import { RpcParamError } from './types';
import type { ToolContext } from './types';

// Body over MCP (T14), before the wiring: the fuel day comes from the real backend, the body methods from
// the shared BodyEngine on its memory store, joined the way FuelEngine.compose will. Once the methods join
// handleRpc this harness gives way to the real dispatch (localNotes/decisions.md → wiring).
const U = 'local';
const DAY = '2026-08-20';
let clock = Date.parse(`${DAY}T19:00:00Z`);
const now = () => clock;
let backend: BackendClient;
let ctx: ToolContext;
let calls: { method: string; args: unknown[] }[];
let extraDays: FuelDaySummary[];
let extraSets: FluxSet[];
let summary: (i?: { days?: unknown; to?: unknown }) => Promise<BodySummary>;

beforeEach(() => {
  clock = Date.parse(`${DAY}T19:00:00Z`);
  calls = [];
  extraDays = [];
  extraSets = [];
  const doc = new InMemoryDoc();
  backend = new BackendClient(new Repo(doc, liveWrites(doc), U), { userId: U, now });
  const tables = emptyBodyTables();
  const store = new MemoryBodyStore(() => tables);
  type View = FuelDayView & { body: BodyDayView };
  const view = async (day: string): Promise<View> => ({
    ...(await backend.getFuelDay({ day })),
    body: engine.dayView(await store.bodyRows(day)),
  });
  const engine: BodyEngine<View> = new BodyEngine({
    store,
    now,
    newId: createUlid(now),
    userId: U,
    timeZone: USER_TIME_ZONE,
    dayStartHour: async () => 4,
    strong: () => true,
    wrote: () => {},
    view,
    activityNote: async () => (await backend.getNutritionProfile()).activityNote,
    // T44 adds rows the summary joins (Flux sets, food days) without going through their own tools.
    range: async (from, to) => ({
      body: await store.bodyRange(from, to),
      days: [
        ...(await backend.listFuelDays({ from, to })),
        ...extraDays.filter((d) => d.day >= from && d.day <= to),
      ],
      goal: null,
    }),
    fluxSets: async (from, to) => [
      ...(await backend.listFluxSets({ from, to })),
      ...extraSets.filter((x) => x.day >= from && x.day <= to),
    ],
  });
  const methods: Record<string, (...a: never[]) => Promise<unknown>> = {
    getFuelDay: (input: { day?: string }) => view(input.day ?? DAY),
    setCheckin: engine.setCheckin.bind(engine),
    setWeighIn: engine.setWeighIn.bind(engine),
    listWeights: engine.listWeights.bind(engine),
    logActivity: engine.logActivity.bind(engine),
    updateActivity: engine.updateActivity.bind(engine),
    deleteActivity: engine.deleteActivity.bind(engine),
    getBodySummary: engine.getBodySummary.bind(engine),
  };
  summary = engine.getBodySummary.bind(engine);
  ctx = {
    dispatch: async (method: ApiMethod, args: unknown[]) => {
      calls.push({ method, args });
      const m = methods[method];
      if (!m) throw new Error(`no method ${method}`);
      return m(...(args as never[]));
    },
    upload: async () => {},
    now,
  };
});
const tool = (name: string) => {
  const t = BODY_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const call = (name: string, args: Record<string, unknown> = {}) => tool(name).run(args, ctx);
type DayOut = {
  day: string;
  totals: { cal: number };
  remaining: { cal: number } | null;
  status: string;
  body: BodyDayViewLb;
};
type WeightOut = WriteOut & { replaced: WeighInLb | null; weights: WeightSeriesLb };
type WriteOut = { day: DayOut; created: string[]; warnings: { kind: string; text: string }[] };

describe('body MCP tools (T14)', () => {
  it('seven tools; descriptions are static, point at the profile, say cal and never kcal', async () => {
    expect(BODY_TOOLS.map((t) => t.name).sort()).toEqual(
      [
        'body_summary',
        'delete_activity',
        'list_weights',
        'log_activity',
        'log_checkin',
        'log_weight',
        'update_activity',
      ].sort(),
    );
    await backend.setNutritionProfile({ activityNote: 'Fixture activity note' });
    for (const t of BODY_TOOLS) {
      expect(t.description).toContain('Call get_nutrition_profile first: its activity note');
      expect(t.description.replace('Energy is "cal", never kcal.', '')).not.toMatch(/kcal/i);
      expect(t.description).not.toContain('Fixture activity note');
      expect(t.annotations?.readOnlyHint).toBe(['list_weights', 'body_summary'].includes(t.name));
      expect(t.annotations?.destructiveHint ?? false).toBe(
        ['delete_activity', 'log_weight'].includes(t.name),
      );
    }
    expect(tool('log_weight').description).toContain('Answers are in lb');
    expect(tool('body_summary').description).toContain('never a cause');
  });

  it('log_checkin twice merges per field and answers the fuel day with the body', async () => {
    await backend.setNutritionTargets({
      effectiveFrom: '2026-01-01',
      cal: 1950,
      proteinG: 90,
      fatG: 60,
      carbsG: 200,
    });
    const first = (await call('log_checkin', { day: DAY, sleepHours: 7, energy: 3 })) as WriteOut;
    expect(first.day.remaining?.cal).toBe(1950);
    const second = (await call('log_checkin', { day: DAY, neckPain: 1, energy: null })) as WriteOut;
    expect(second.day.day).toBe(DAY);
    expect(second.day.body.checkin).toMatchObject({ sleepHours: 7, energy: null, neckPain: 1 });
    expect(calls.at(-1)).toEqual({
      method: 'setCheckin',
      args: [DAY, { neckPain: 1, energy: null }],
    });
    // No day: today, passed on as absent for the engine to resolve.
    await call('log_checkin', { mood: 4 });
    expect(calls.at(-1)!.args[0]).toBeUndefined();
  });

  it('log_checkin refusals: nothing to set, an unknown key, an out-of-range value', async () => {
    await expect(call('log_checkin', { day: DAY })).rejects.toThrow(RpcParamError);
    await expect(call('log_checkin', { day: DAY, pain: 2 })).rejects.toThrow(
      'log_checkin takes no "pain"',
    );
    await expect(call('log_checkin', { day: DAY, energy: 6 })).rejects.toThrow(
      'energy must be 1 to 5',
    );
  });

  it('log_weight takes lb and answers lb: replaced, and a series holding the write; list_weights agrees; null clears', async () => {
    const past = '2026-08-17';
    const a = (await call('log_weight', { day: past, lb: 160.4 })) as WeightOut;
    expect(a.replaced).toBeNull();
    // Stored in kg, finely enough that the lb typed is the lb answered.
    expect(calls.at(-1)).toMatchObject({ method: 'setWeighIn', args: [past, { kg: 72.76 }] });
    expect(a.weights).toMatchObject({ latest: { day: past, lb: 160.4 }, trendLb: 160.4 });
    expect(a.day.body.weighIn).toMatchObject({ lb: 160.4, loggedBy: 'mcp' });
    // The same weight again changes nothing.
    const same = (await call('log_weight', { day: past, lb: 160.4 })) as WeightOut;
    expect(same.replaced).toBeNull();
    expect(same.weights.points).toEqual([{ day: past, lb: 160.4, trendLb: 160.4 }]);
    const b = (await call('log_weight', { day: past, kg: 74, context: 'morning' })) as WeightOut;
    expect(b.replaced).toMatchObject({ lb: 160.4 });
    expect(b.weights.latest).toEqual({ day: past, lb: 163.1 });
    const listed = (await call('list_weights', { from: '2026-08-10', to: DAY })) as WeightSeriesLb;
    expect(listed.points).toEqual(b.weights.points.filter((p) => p.day >= '2026-08-10'));
    expect(listed.points).toHaveLength(1);
    const cleared = (await call('log_weight', { day: past, lb: null })) as WeightOut;
    expect(cleared.replaced).toMatchObject({ lb: 163.1 });
    expect(cleared.day.body.weighIn).toBeNull();
    await call('log_weight', { day: past, lb: 158.6 });
    const byKg = (await call('log_weight', { day: past, kg: null })) as WeightOut;
    expect(byKg.replaced).toMatchObject({ lb: 158.6 });
    for (const out of [a, b, listed, cleared]) expect(JSON.stringify(out)).not.toContain('"kg"');
  });

  it('log_weight refusals write nothing: both units, neither, null with a note, a bad lb or kg', async () => {
    for (const [args, message] of [
      [{ lb: 160, kg: 72 }, 'exactly one of "lb" or "kg"'],
      [{ lb: 160, kg: null }, 'exactly one of "lb" or "kg"'],
      [{}, 'exactly one of "lb" or "kg"'],
      [{ lb: null, note: 'x' }, 'lb null clears the weigh-in and takes nothing else but day'],
      [{ kg: null, note: 'x' }, 'kg null clears the weigh-in and takes nothing else but day'],
      [{ lb: 900 }, 'lb must be a number from 45 to 880'],
      [{ lb: '160' }, 'lb must be a number from 45 to 880'],
    ] as const) {
      const before = calls.length;
      const bad = call('log_weight', { day: '2026-08-17', ...args });
      await expect(bad, message).rejects.toThrow(message);
      await expect(bad).rejects.toThrow(RpcParamError);
      expect(calls).toHaveLength(before);
    }
    await expect(call('log_weight', { day: '2026-08-17', kg: 500 })).rejects.toThrow(
      'kg must be a number from 20 to 400',
    );
    await expect(call('list_weights', { from: '2026-08-10' })).rejects.toThrow('"to" is required');
  });

  it('log_activity, a repeat warns, update, delete; the profile note comes back as a warning', async () => {
    const one = (await call('log_activity', { day: DAY, kind: 'walk', minutes: 30 })) as WriteOut;
    expect(one.created).toHaveLength(1);
    expect(one.warnings).toEqual([]);
    const id = one.created[0]!;
    const two = (await call('log_activity', { day: DAY, kind: 'walk', minutes: 30 })) as WriteOut;
    expect(two.warnings.map((w) => w.kind)).toEqual(['duplicate']);
    await call('delete_activity', { day: DAY, id: two.created[0] });
    const up = (await call('update_activity', {
      day: DAY,
      id,
      minutes: 40,
      neckOk: true,
    })) as WriteOut;
    expect(up.day.body.activities).toEqual([
      expect.objectContaining({ id, minutes: 40, neckOk: true, loggedBy: 'mcp' }),
    ]);
    await expect(call('update_activity', { day: DAY, id })).rejects.toThrow(RpcParamError);
    const gone = (await call('delete_activity', { day: DAY, id })) as WriteOut;
    expect(gone.day.body.activities).toEqual([]);
    await backend.setNutritionProfile({ activityNote: 'Fixture activity note' });
    const noted = (await call('log_activity', { kind: 'other', minutes: 15 })) as WriteOut;
    expect(noted.warnings).toEqual([
      { kind: 'activity_note', text: "The profile's activity note: Fixture activity note" },
    ]);
    await expect(
      call('log_activity', { day: DAY, kind: 'flux_session', minutes: 10 }),
    ).rejects.toThrow('Flux sessions come from Flux itself');
    await expect(
      call('log_activity', { day: DAY, kind: 'walk', minutes: 5, id: 'x' }),
    ).rejects.toThrow('log_activity takes no "id"');
  });
});

const fluxSet = (day: string, exerciseId: string, deg: number): FluxSet =>
  ({
    id: `${exerciseId}-${day}`,
    userId: U,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    day,
    exerciseId,
    kind: exerciseId === 'chin-tuck' ? 'holdAtTarget' : 'romReps',
    side: null,
    condition: null,
    count: 5,
    avgPeakDeg: exerciseId === 'chin-tuck' ? null : deg,
    avgErrorDeg: null,
    rom: { pitch: 0, yaw: 0, roll: 0 },
    calibrated: true,
    delegate: null,
    durationSec: 60,
    completedAt: 1,
    repTaskId: null,
    stoppedEarly: false,
    planned: 5,
  }) as FluxSet;

// T44: the tool is the engine's summary, its weight in lb, no other maths of its own, and small at 92 days.
describe('body_summary over MCP (T44)', () => {
  it('equals the API summary but for lb, passes days and to on, and stays under 100,000 characters at 92 days', async () => {
    for (let i = 0; i < 92; i++) {
      const d = addDays(DAY, -i);
      await call('log_weight', { day: d, kg: 70 + (i % 10) / 2 });
      await call('log_checkin', { day: d, sleepHours: 7, energy: (i % 5) + 1, neckPain: i % 4 });
      await call('log_activity', { day: d, kind: 'walk', minutes: 30 });
      // Flux two days in four, so the neck pattern has days without it.
      if (i % 4 < 2)
        for (const exerciseId of ['cervical-rotation', 'cervical-lateral-flexion', 'chin-tuck'])
          extraSets.push(fluxSet(d, exerciseId, 40 + (i % 5)));
      extraDays.push({
        day: d,
        totals: { cal: 1000, proteinG: 50, fatG: 40, carbsG: 100 },
        target: null,
        status: i % 2 ? 'under' : 'hit',
        partial: { flag: null, auto: false, effective: false },
        entryCount: 2,
        steps: 4000 + (i % 3) * 1000,
      });
    }
    const out = (await call('body_summary')) as Omit<BodySummary, 'weight'> & {
      weight: WeightSeriesLb;
    };
    const { weight, ...rest } = await summary();
    expect(out).toEqual({ ...rest, weight: expect.anything() as unknown });
    expect(out.weight.points.map((p) => p.day)).toEqual(weight.points.map((p) => p.day));
    // 70 to 74.5 kg in half-kilo steps, newest first
    expect(out.weight.points.slice(-4).map((p) => p.lb)).toEqual([157.6, 156.5, 155.4, 154.3]);
    expect(out.weight.latest).toEqual({ day: DAY, lb: 154.3 });
    expect(JSON.stringify(out)).not.toContain('"kg"');
    // The parts that grow with Flux and food data are full, so the size bound covers them.
    expect(out.neck.length).toBeGreaterThanOrEqual(2);
    expect(out.neck.every((n) => n.points.length === 46)).toBe(true);
    expect(out.patterns.every((p) => p.ready)).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThan(100_000);
    expect(calls.at(-1)).toEqual({ method: 'getBodySummary', args: [{}] });
    await call('body_summary', { days: 7, to: addDays(DAY, -1) });
    expect(calls.at(-1)).toEqual({
      method: 'getBodySummary',
      args: [{ days: 7, to: addDays(DAY, -1) }],
    });
    await expect(call('body_summary', { day: DAY })).rejects.toThrow('body_summary takes no "day"');
    await expect(call('body_summary', { days: 6 })).rejects.toThrow('days must be a whole number');
  });
});
