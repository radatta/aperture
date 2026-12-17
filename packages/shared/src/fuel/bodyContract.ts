import { expect, it } from 'vitest';
import { addDays } from '../dates';
import { ulid } from '../ulid';
import type { RecordFluxSetInput } from '../api';
import { bodyOf } from './bodyTypes';
import type {
  ActivityInput,
  ActivityPatch,
  BodyDayView,
  BodySummary,
  BodyWriteResult,
  CheckinPatch,
  WeighInInput,
  WeighInWriteResult,
  WeightSeries,
} from './bodyTypes';

// Fuel's body rows — part of the ApiClient contract beside fuelContract, so the stub, the Lambda and
// handleRpc agree on every case, refusal text included. Synthetic, patterned numbers only.
type View = { day: string; body?: BodyDayView };
export interface BodyApi {
  getFuelDay(input?: { day?: string }): Promise<View>;
  setNutritionProfile(input: { activityNote?: string }): Promise<unknown>;
  setCheckin(day: string | null | undefined, patch: CheckinPatch): Promise<BodyWriteResult<View>>;
  setWeighIn(
    day: string | undefined,
    input: WeighInInput | null,
  ): Promise<WeighInWriteResult<View>>;
  listWeights(range: { from: string; to: string }): Promise<WeightSeries>;
  logActivity(input: ActivityInput): Promise<BodyWriteResult<View>>;
  updateActivity(day: string, id: string, patch: ActivityPatch): Promise<BodyWriteResult<View>>;
  deleteActivity(day: string, id: string): Promise<BodyWriteResult<View>>;
  getBodySummary(input?: { days?: number; to?: string }): Promise<BodySummary>;
  recordFluxSet(input: RecordFluxSetInput): Promise<unknown>;
  deleteFluxSet(id: string): Promise<void>;
}

// A Flux set as the app records one: an angle exercise with its peak, or a count kind with none.
export function fluxSetInput(
  day: string,
  exerciseId: 'cervical-rotation' | 'cervical-lateral-flexion' | 'chin-tuck',
  avgPeakDeg: number | null,
  durationSec: number,
): RecordFluxSetInput {
  return {
    id: ulid(),
    day,
    exerciseId,
    kind: exerciseId === 'chin-tuck' ? 'holdAtTarget' : 'romReps',
    side: null,
    condition: null,
    count: 5,
    avgPeakDeg,
    avgErrorDeg: null,
    rom: { pitch: 0, yaw: 0, roll: 0 },
    calibrated: true,
    delegate: null,
    durationSec,
    completedAt: Date.parse(`${day}T18:00:00Z`),
    repTaskId: null,
    stoppedEarly: false,
    planned: 5,
  };
}

export interface BodyHarness {
  api: () => BodyApi;
  at: (day: string) => void; // the clock to that day's early afternoon in the user's zone
  advance: (ms: number) => void;
}

const DAY = '2026-08-20';
const HOUR = 3_600_000;

export function bodyContract(h: BodyHarness) {
  const body = async (d = DAY) => bodyOf(await h.api().getFuelDay({ day: d }));

  it('body: check-in patches merge per field, null clears one, all empty reads as none, an equal patch writes nothing', async () => {
    h.at(DAY);
    const api = h.api();
    await api.setCheckin(DAY, { sleepHours: 7.5, energy: 3 });
    const two = await api.setCheckin(DAY, { neckPain: 2, stomach: 'ok' });
    expect(bodyOf(two.view).checkin).toMatchObject({
      sleepHours: 7.5,
      energy: 3,
      neckPain: 2,
      stomach: 'ok',
      sleepQuality: null,
      mood: null,
      note: '',
    });
    const stamp = bodyOf(two.view).checkin!.updatedAt;
    h.advance(5_000);
    const same = await api.setCheckin(DAY, { energy: 3 });
    expect(bodyOf(same.view).checkin!.updatedAt).toBe(stamp);
    await api.setCheckin(DAY, { energy: null });
    expect((await body()).checkin).toMatchObject({ energy: null, sleepHours: 7.5 });
    // Neighbouring days are untouched.
    expect((await body(addDays(DAY, -1))).checkin).toBeNull();
    await api.setCheckin(DAY, { sleepHours: null, neckPain: null, stomach: null });
    expect((await body()).checkin).toBeNull();
  });

  it('body: check-in refusals name the field and its range', async () => {
    h.at(DAY);
    const api = h.api();
    await expect(api.setCheckin(DAY, { sleepHours: 7.25 })).rejects.toThrow(
      'sleepHours must be 0 to 16 in half hours',
    );
    await expect(api.setCheckin(DAY, { energy: 6 })).rejects.toThrow('energy must be 1 to 5');
    await expect(api.setCheckin(DAY, { energy: 0 })).rejects.toThrow('energy must be 1 to 5');
    await expect(api.setCheckin(DAY, { neckPain: 11 })).rejects.toThrow('neckPain must be 0 to 10');
    await expect(api.setCheckin(DAY, { stomach: 'bad' as unknown as 'ok' })).rejects.toThrow(
      'stomach must be ok or off',
    );
    await expect(api.setCheckin(DAY, { pain: 1 } as unknown as CheckinPatch)).rejects.toThrow(
      'A check-in has no "pain"',
    );
    await expect(api.setCheckin(addDays(DAY, 1), { energy: 3 })).rejects.toThrow(
      `${addDays(DAY, 1)} is in the future`,
    );
    expect((await body()).checkin).toBeNull();
  });

  it('body: a write without a day lands on today, the app day', async () => {
    h.at(DAY);
    const api = h.api();
    expect((await api.setCheckin(undefined, { mood: 2 })).view.day).toBe(DAY);
    expect((await api.setWeighIn(undefined, { kg: 74 })).view.day).toBe(DAY);
    expect((await body()).checkin).toMatchObject({ mood: 2 });
    expect((await body()).weighIn).toMatchObject({ kg: 74 });
  });

  it('body: one weigh-in a day — a second replaces and says so, null clears, and the answer holds the write', async () => {
    h.at(DAY);
    const api = h.api();
    const past = addDays(DAY, -3); // a day with no food on it
    const first = await api.setWeighIn(past, { kg: 72.004 });
    expect(first.replaced).toBeNull();
    expect(bodyOf(first.view).weighIn).toMatchObject({ day: past, kg: 72, context: '' });
    expect(first.weights.latest).toEqual({ day: past, kg: 72 });
    const second = await api.setWeighIn(past, { kg: 72.5, context: 'evening' });
    expect(second.replaced).toMatchObject({ kg: 72 });
    expect(second.weights.points).toEqual([{ day: past, kg: 72.5, trend: 72.5 }]);
    const fresh = await api.listWeights({ from: addDays(DAY, -10), to: DAY });
    expect(fresh.points.map((p) => [p.day, p.kg])).toEqual([[past, 72.5]]);
    const cleared = await api.setWeighIn(past, null);
    expect(cleared.replaced).toMatchObject({ kg: 72.5 });
    expect(bodyOf(cleared.view).weighIn).toBeNull();
    expect((await api.setWeighIn(past, null)).replaced).toBeNull(); // clearing a cleared day: nothing
    // A new weigh-in on the cleared day replaces nothing, and the series holds only it.
    const revived = await api.setWeighIn(past, { kg: 73.5 });
    expect(revived.replaced).toBeNull();
    expect(revived.weights.points.map((p) => p.kg)).toEqual([73.5]);
    // A hundredth of a kg survives the store (a weight typed in lb needs it), in the row, the latest and the trend.
    const fine = await api.setWeighIn(past, { kg: 72.76 });
    expect(bodyOf(fine.view).weighIn).toMatchObject({ kg: 72.76 });
    expect(fine.weights).toMatchObject({ latest: { day: past, kg: 72.76 }, trend: 72.76 });
    const reread = await api.listWeights({ from: addDays(DAY, -10), to: DAY });
    expect(reread.points).toEqual([{ day: past, kg: 72.76, trend: 72.76 }]);
    await api.setWeighIn(past, null);
    expect((await api.listWeights({ from: addDays(DAY, -10), to: DAY })).points).toEqual([]);
    await expect(api.setWeighIn(DAY, { kg: 19 })).rejects.toThrow(
      'kg must be a number from 20 to 400',
    );
    await expect(api.listWeights({ from: addDays(DAY, -92), to: DAY })).rejects.toThrow(
      'At most 92 days per call',
    );
  });

  it('body: changing a weigh-in keeps the context, note and time it was not sent; empty clears them (F539)', async () => {
    h.at(DAY);
    const api = h.api();
    const past = addDays(DAY, -4);
    const measuredAt = Date.UTC(2026, 0, 2, 15);
    await api.setWeighIn(past, {
      kg: 72,
      measuredAt,
      context: 'Sample context',
      note: 'Sample note',
      loggedBy: 'mcp',
    });
    // The app's edit sends the number alone.
    const edited = await api.setWeighIn(past, { kg: 72.5 });
    expect(bodyOf(edited.view).weighIn).toMatchObject({
      kg: 72.5,
      measuredAt,
      context: 'Sample context',
      note: 'Sample note',
    });
    expect((await api.setWeighIn(past, { kg: 72.5 })).replaced).toBeNull(); // the same again: nothing
    const cleared = await api.setWeighIn(past, {
      kg: 72.5,
      measuredAt: null,
      context: '',
      note: '',
    });
    expect(bodyOf(cleared.view).weighIn).toMatchObject({ measuredAt: null, context: '', note: '' });
    // A cleared day starts empty: a new weigh-in takes nothing from the removed one.
    await api.setWeighIn(past, { kg: 72.5, note: 'Sample note' });
    await api.setWeighIn(past, null);
    const fresh = await api.setWeighIn(past, { kg: 73 });
    expect(bodyOf(fresh.view).weighIn).toMatchObject({ measuredAt: null, context: '', note: '' });
  });

  it("body: at 01:30 the calendar date is accepted though the app day is still yesterday's", async () => {
    h.at(DAY);
    h.advance(12 * HOUR + 30 * 60_000); // 01:30 the next morning in the user's zone
    const api = h.api();
    const next = addDays(DAY, 1);
    const r = await api.setWeighIn(next, { kg: 73 });
    expect(bodyOf(r.view).weighIn).toMatchObject({ day: next, kg: 73 });
    expect(r.weights.latest).toEqual({ day: next, kg: 73 });
    await expect(api.setWeighIn(addDays(DAY, 2), { kg: 73 })).rejects.toThrow('is in the future');
  });

  it('body: an activity is put-if-absent on its id; update, delete, and an update after delete refuses', async () => {
    h.at(DAY);
    const api = h.api();
    const id = ulid();
    const input: ActivityInput = { id, day: DAY, kind: 'walk', minutes: 30, steps: 3000 };
    const first = await api.logActivity(input);
    expect(first.created).toEqual([id]);
    const again = await api.logActivity(input);
    expect(again.created).toEqual([]);
    expect(bodyOf(again.view).activities).toHaveLength(1);
    const up = await api.updateActivity(DAY, id, { minutes: 40, intensity: 'easy', neckOk: true });
    expect(bodyOf(up.view).activities[0]).toMatchObject({
      minutes: 40,
      intensity: 'easy',
      neckOk: true,
      steps: 3000,
    });
    await api.deleteActivity(DAY, id);
    expect((await body()).activities).toEqual([]);
    await api.deleteActivity(DAY, id); // a second delete changes nothing
    await expect(api.updateActivity(DAY, id, { minutes: 10 })).rejects.toThrow(
      `No activity ${id} on ${DAY}`,
    );
    // The same id again stays deleted.
    expect((await api.logActivity(input)).created).toEqual([]);
  });

  it('body: a server-minted repeat warns and still writes; refusals; the cap', async () => {
    h.at(DAY);
    const api = h.api();
    const a = await api.logActivity({ day: DAY, kind: 'sport', minutes: 20 });
    const b = await api.logActivity({ day: DAY, kind: 'sport', minutes: 20 });
    expect(b.warnings.map((w) => w.kind)).toEqual(['duplicate']);
    expect(b.warnings[0]!.id).toBe(a.created[0]);
    expect(bodyOf(b.view).activities).toHaveLength(2);
    await expect(
      api.logActivity({ day: DAY, kind: 'flux_session' as 'walk', minutes: 10 }),
    ).rejects.toThrow('Flux sessions come from Flux itself');
    await expect(api.logActivity({ day: DAY, kind: 'walk', minutes: 0 })).rejects.toThrow(
      'minutes must be a whole number from 1 to 600',
    );
    await expect(
      api.logActivity({ day: DAY, kind: 'walk', minutes: 10, intensity: 'hard' as 'easy' }),
    ).rejects.toThrow('intensity must be easy or moderate');
    // startedAt must fall on the row's day, on log and on update.
    const twoDaysBack = Date.parse(`${addDays(DAY, -2)}T20:00:00Z`);
    await expect(
      api.logActivity({ day: DAY, kind: 'walk', minutes: 10, startedAt: twoDaysBack }),
    ).rejects.toThrow(`startedAt is not on ${DAY}`);
    await expect(
      api.updateActivity(DAY, a.created[0]!, { startedAt: twoDaysBack }),
    ).rejects.toThrow(`startedAt is not on ${DAY}`);
    for (let i = 0; i < 18; i++) {
      h.advance(200_000);
      await api.logActivity({ day: DAY, kind: 'walk', minutes: 10 + i });
    }
    await expect(api.logActivity({ day: DAY, kind: 'walk', minutes: 5 })).rejects.toThrow(
      'At most 20 activities a day',
    );
    expect((await body()).activities).toHaveLength(20);
  });

  it("body: the profile's activity note comes back on a logged activity; an empty one adds nothing", async () => {
    h.at(DAY);
    const api = h.api();
    const plain = await api.logActivity({ day: DAY, kind: 'walk', minutes: 15 });
    expect(plain.warnings).toEqual([]);
    await api.setNutritionProfile({ activityNote: 'Sample note: easy movement only' });
    const noted = await api.logActivity({ day: DAY, kind: 'other', minutes: 25 });
    expect(noted.warnings).toEqual([
      {
        kind: 'activity_note',
        text: "The profile's activity note: Sample note: easy movement only",
      },
    ]);
  });
  it('body: the summary (T41) — weight, weeks, neck and stats from the rows; a deleted Flux set leaves them; 6 and 93 days refused', async () => {
    h.at(DAY); // a Thursday: its week starts on the 17th
    const api = h.api();
    for (const [d, kg] of [
      [-10, 72],
      [-7, 72.5],
      [-4, 73],
      [-1, 73.5],
    ] as const)
      await api.setWeighIn(addDays(DAY, d), { kg });
    await api.setCheckin(addDays(DAY, -2), { energy: 3, neckPain: 2, stomach: 'off' });
    await api.setCheckin(addDays(DAY, -1), { energy: 4, neckPain: 1, sleepHours: 7 });
    await api.setCheckin(addDays(DAY, -3), { energy: 5 });
    await api.setCheckin(addDays(DAY, -3), { energy: null }); // emptied: not a check-in day
    await api.logActivity({ day: addDays(DAY, -2), kind: 'walk', minutes: 30 });
    await api.logActivity({ day: addDays(DAY, -1), kind: 'sport', minutes: 20 });
    await api.logActivity({ day: addDays(DAY, -8), kind: 'walk', minutes: 10 });
    const gone = await api.logActivity({ day: addDays(DAY, -1), kind: 'walk', minutes: 50 });
    await api.deleteActivity(addDays(DAY, -1), gone.created[0]!);
    await api.recordFluxSet(fluxSetInput(addDays(DAY, -2), 'cervical-rotation', 40, 120));
    await api.recordFluxSet(fluxSetInput(addDays(DAY, -2), 'cervical-rotation', 44, 120));
    await api.recordFluxSet(fluxSetInput(addDays(DAY, -1), 'cervical-lateral-flexion', 30, 60));
    await api.recordFluxSet(fluxSetInput(addDays(DAY, -1), 'chin-tuck', null, 60)); // a count kind
    const deleted = fluxSetInput(addDays(DAY, -8), 'cervical-rotation', 20, 600);
    const deletedToday = fluxSetInput(DAY, 'cervical-rotation', 20, 600);
    for (const x of [deleted, deletedToday]) {
      await api.recordFluxSet(x);
      await api.deleteFluxSet(x.id);
    }

    const s = await api.getBodySummary({ days: 14 });
    expect([s.from, s.to]).toEqual([addDays(DAY, -13), DAY]);
    expect(s.weight).toEqual(await api.listWeights({ from: s.from, to: s.to }));
    expect(s.weighInDue).toBe(false); // the last one was yesterday
    expect(s.weeks.map((w) => w.weekStart)).toEqual([
      addDays(DAY, -17),
      addDays(DAY, -10),
      addDays(DAY, -3),
    ]);
    const [, prev, cur] = s.weeks;
    expect(cur).toMatchObject({
      fluxDays: 2,
      fluxMinutes: 6,
      activityMinutes: { walk: 30, light_gym: 0, sport: 20, other: 0 },
    });
    expect(prev).toMatchObject({ fluxDays: 0, fluxMinutes: 0, activityMinutes: { walk: 10 } });
    expect(s.flux).toEqual({ lastDay: addDays(DAY, -1), daysSince: 1, weekDays: 2, goal: null });
    expect(s.neck.map((n) => [n.exerciseId, n.target, n.points])).toEqual([
      ['cervical-rotation', 50, [{ day: addDays(DAY, -2), value: 42 }]],
      ['cervical-lateral-flexion', 40, [{ day: addDays(DAY, -1), value: 30 }]],
    ]);
    expect(s.checkins.map((c) => c.day)).toEqual([addDays(DAY, -2), addDays(DAY, -1)]);
    expect(s.stats).toEqual({
      days: 2,
      sleepHours: 7,
      sleepQuality: null,
      energy: 3.5,
      neckPain: 1.5,
      mood: null,
      stomachOffDays: 1,
    });
    expect(s.patterns.map((p) => [p.kind, p.ready])).toEqual([
      ['energy_vs_cal', false],
      ['neck_vs_flux', false],
    ]);
    // No days: 92 ending today.
    const all = await api.getBodySummary();
    expect([all.from, all.to]).toEqual([addDays(DAY, -91), DAY]);
    for (const days of [6, 93, 7.5])
      await expect(api.getBodySummary({ days })).rejects.toThrow(
        'days must be a whole number from 7 to 92',
      );
    await expect(api.getBodySummary({ to: addDays(DAY, 2) })).rejects.toThrow('in the future');
    // A range far back keeps its own weigh-ins, and the prompt still reads today's last two weeks.
    const old = await api.getBodySummary({ days: 7, to: addDays(DAY, -60) });
    expect(old.weight.points).toEqual([]);
    expect(old.weighInDue).toBe(false);
    await api.setWeighIn(addDays(DAY, -62), { kg: 71 });
    const back = await api.getBodySummary({ days: 7, to: addDays(DAY, -60) });
    expect(back.weight.points.map((p) => p.kg)).toEqual([71]);
  });
}
