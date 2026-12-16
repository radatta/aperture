// Body rules and maths, once, for the engine, MCP and the page (docs/areas/fuel/body.md). The refusal text is
// part of the contract (bodyContract.ts runs it on the stub and the Lambda).
import { addDays, daysBetween } from '../dates';
import { isUlid } from '../ulid';
import { entryDay, round1 } from './calc';
import type { FuelLoggedBy } from './types';
import { G_PER_LB } from './units';
import {
  ACTIVITY_INTENSITIES,
  ACTIVITY_KINDS,
  BODY_LIMITS,
  CHECKIN_FIELDS,
  NECK_PAIN_MAX,
  RATE_MIN_POINTS,
  RATE_WINDOW_DAYS,
  STOMACH_FEELS,
  TREND_ALPHA,
} from './bodyTypes';
import type {
  Activity,
  ActivityInput,
  ActivityPatch,
  BodyCheckin,
  BodyDayView,
  BodyDayViewLb,
  CheckinPatch,
  WeighIn,
  WeighInInput,
  WeighInLb,
  WeightPoint,
  WeightSeries,
  WeightSeriesLb,
} from './bodyTypes';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const intIn = (n: unknown, lo: number, hi: number) =>
  typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi;
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const live = <T extends { deletedAt: number | null }>(xs: readonly T[]): T[] =>
  xs.filter((x) => x.deletedAt == null);

const FLUX_POINTER =
  'Flux sessions come from Flux itself and are joined on read: log the sets in Flux, not as an activity';

// --- days -----------------------------------------------------------------

// A body row may sit on any day up to the calendar date in the user's zone: at 01:30 the app day is still
// yesterday, but a caller naming today's calendar date is right too. Later days are refused.
export function checkBodyDay(day: string, calendarToday: string): void {
  if (day > calendarToday) throw new Error(`${day} is in the future`);
}

// --- weigh-ins ------------------------------------------------------------

const round2 = (n: number): number => Math.round(n * 100) / 100;

// Stored in kg, shown and typed in lb. A hundredth of a kg is 0.02 lb, so a tenth of a lb survives the trip.
const KG_PER_LB = G_PER_LB / 1000;
export const kgToLb = (kg: number): number => round1(kg / KG_PER_LB) + 0; // + 0: never −0
export const lbToKg = (lb: number): number => round2(lb * KG_PER_LB);

export function checkLb(lb: unknown): number {
  if (!finite(lb) || lb < BODY_LIMITS.lbMin || lb > BODY_LIMITS.lbMax)
    throw new Error(`lb must be a number from ${BODY_LIMITS.lbMin} to ${BODY_LIMITS.lbMax}`);
  return round1(lb);
}

export function checkKg(kg: unknown): number {
  if (!finite(kg) || kg < BODY_LIMITS.kgMin || kg > BODY_LIMITS.kgMax)
    throw new Error(`kg must be a number from ${BODY_LIMITS.kgMin} to ${BODY_LIMITS.kgMax}`);
  return round2(kg);
}

export function checkWeighInInput(input: unknown): WeighInInput & { kg: number } {
  if (!isObject(input)) throw new Error('A weigh-in needs kg');
  const extra = Object.keys(input).filter(
    (k) => !['kg', 'measuredAt', 'context', 'note', 'loggedBy'].includes(k),
  );
  if (extra.length) throw new Error(`A weigh-in takes no "${extra[0]}"`);
  const kg = checkKg(input.kg);
  checkLoggedBy(input.loggedBy);
  if (input.measuredAt != null && !(finite(input.measuredAt) && input.measuredAt > 0))
    throw new Error('measuredAt must be epoch ms');
  if (input.context != null && typeof input.context !== 'string')
    throw new Error('context must be text');
  if (((input.context as string | undefined) ?? '').length > BODY_LIMITS.context)
    throw new Error(`context over ${BODY_LIMITS.context} characters`);
  if (input.note != null && typeof input.note !== 'string') throw new Error('note must be text');
  if (((input.note as string | undefined) ?? '').length > BODY_LIMITS.note)
    throw new Error(`Note over ${BODY_LIMITS.note} characters`);
  return { ...(input as unknown as WeighInInput), kg };
}

// The weight trend: an exponential moving average with α a day, adjusted for the gap between weigh-ins, so
// a weigh-in after three days moves it as far as three daily steps would. Seeded at the first point.
//   trend₀ = kg₀;  trendᵢ = trendᵢ₋₁ + (1 − (1 − α)^Δd)(kgᵢ − trendᵢ₋₁)
export function trendPoints(
  weighIns: readonly { day: string; kg: number }[],
  alpha = TREND_ALPHA,
): WeightPoint[] {
  const sorted = [...weighIns].sort((a, b) => a.day.localeCompare(b.day));
  const out: WeightPoint[] = [];
  let trend: number | null = null;
  let prev: string | null = null;
  for (const w of sorted) {
    if (trend === null || prev === null) trend = w.kg;
    else {
      const gap = Math.max(1, daysBetween(prev, w.day));
      trend += (1 - (1 - alpha) ** gap) * (w.kg - trend);
    }
    prev = w.day;
    out.push({ day: w.day, kg: w.kg, trend: round2(trend) });
  }
  return out;
}

// kg a week: the least-squares slope of the raw weigh-ins in the RATE_WINDOW_DAYS ending `to`, × 7. Null
// under RATE_MIN_POINTS weigh-ins in that window.
export function weightRate(
  weighIns: readonly { day: string; kg: number }[],
  to: string,
): number | null {
  const from = addDays(to, -(RATE_WINDOW_DAYS - 1));
  const pts = weighIns.filter((w) => w.day >= from && w.day <= to);
  if (pts.length < RATE_MIN_POINTS) return null;
  const xs = pts.map((w) => daysBetween(from, w.day));
  const ys = pts.map((w) => w.kg);
  const n = pts.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  if (den === 0) return null;
  return round2((num / den) * 7);
}

// The one series function: log_weight's answer, list_weights, the Body page and body_summary all use it.
export function weightSeries(
  weighIns: readonly { day: string; kg: number }[],
  from: string,
  to: string,
): WeightSeries {
  const inRange = weighIns.filter((w) => w.day >= from && w.day <= to);
  const points = trendPoints(inRange);
  const last = points.at(-1) ?? null;
  return {
    from,
    to,
    points,
    latest: last ? { day: last.day, kg: last.kg } : null,
    trend: last ? last.trend : null,
    ratePerWeek: weightRate(inRange, to),
  };
}

export function weightSeriesLb(s: WeightSeries): WeightSeriesLb {
  const lb = (kg: number | null) => (kg === null ? null : kgToLb(kg));
  return {
    from: s.from,
    to: s.to,
    points: s.points.map((p) => ({ day: p.day, lb: kgToLb(p.kg), trendLb: kgToLb(p.trend) })),
    latest: s.latest && { day: s.latest.day, lb: kgToLb(s.latest.kg) },
    trendLb: lb(s.trend),
    ratePerWeekLb: lb(s.ratePerWeek),
  };
}

export function weighInLb({ kg, ...rest }: WeighIn): WeighInLb {
  return { ...rest, lb: kgToLb(kg) };
}

export const bodyDayLb = (b: BodyDayView): BodyDayViewLb => ({
  ...b,
  weighIn: b.weighIn && weighInLb(b.weighIn),
});

export function checkRange(range: unknown): { from: string; to: string } {
  if (!isObject(range) || typeof range.from !== 'string' || typeof range.to !== 'string')
    throw new Error('Give from and to (YYYY-MM-DD)');
  const { from, to } = range as { from: string; to: string };
  if (from > to) throw new Error('from is after to');
  if (daysBetween(from, to) + 1 > BODY_LIMITS.rangeDays)
    throw new Error(`At most ${BODY_LIMITS.rangeDays} days per call`);
  return { from, to };
}

// --- check-ins ------------------------------------------------------------

const SCALE_1_5 = ['sleepQuality', 'energy', 'mood'] as const;

export function checkCheckinPatch(patch: unknown): CheckinPatch {
  if (!isObject(patch)) throw new Error('A check-in patch must be an object');
  const extra = Object.keys(patch).filter(
    (k) => !(CHECKIN_FIELDS as readonly string[]).includes(k),
  );
  if (extra.length) throw new Error(`A check-in has no "${extra[0]}"`);
  const p = patch as CheckinPatch;
  if (p.sleepHours != null) {
    const s = p.sleepHours;
    if (!finite(s) || s < 0 || s > BODY_LIMITS.sleepMax || !Number.isInteger(s * 2))
      throw new Error(`sleepHours must be 0 to ${BODY_LIMITS.sleepMax} in half hours`);
  }
  for (const k of SCALE_1_5)
    if (p[k] != null && !intIn(p[k], 1, 5)) throw new Error(`${k} must be 1 to 5`);
  if (p.neckPain != null && !intIn(p.neckPain, 0, NECK_PAIN_MAX))
    throw new Error(`neckPain must be 0 to ${NECK_PAIN_MAX}`);
  if (p.stomach != null && !STOMACH_FEELS.includes(p.stomach as never))
    throw new Error(`stomach must be ${STOMACH_FEELS.join(' or ')}`);
  if (p.note != null && typeof p.note !== 'string') throw new Error('note must be text');
  if ((p.note ?? '').length > BODY_LIMITS.note)
    throw new Error(`Note over ${BODY_LIMITS.note} characters`);
  return p;
}

// The row a patch leaves: undefined keeps a field, null clears it. A row with every field empty is kept and
// reads as none (bodyDayOf).
export function mergeCheckin(
  day: string,
  cur: BodyCheckin | null,
  patch: CheckinPatch,
  updatedAt: number,
): BodyCheckin {
  const pick = <K extends Exclude<keyof CheckinPatch, 'note'>>(k: K) =>
    (patch[k] !== undefined ? patch[k] : (cur?.[k] ?? null)) as BodyCheckin[K];
  const next: BodyCheckin = {
    day,
    sleepHours: pick('sleepHours'),
    sleepQuality: pick('sleepQuality'),
    energy: pick('energy'),
    neckPain: pick('neckPain'),
    stomach: pick('stomach'),
    mood: pick('mood'),
    note: patch.note !== undefined ? (patch.note ?? '').trim() : (cur?.note ?? ''),
    updatedAt,
  };
  return next; // an emptied row is kept, all null, and reads as none (bodyDayOf)
}

export const checkinEmpty = (c: BodyCheckin): boolean =>
  CHECKIN_FIELDS.every((k) => (k === 'note' ? !c.note : c[k] === null));

export const sameCheckin = (a: BodyCheckin | null, b: BodyCheckin | null): boolean =>
  a === null || b === null ? a === b : CHECKIN_FIELDS.every((k) => a[k] === b[k]);

// --- activities -----------------------------------------------------------

function checkActivityFields(a: Record<string, unknown>, whole: boolean): void {
  if (whole || a.kind !== undefined) {
    if (a.kind === 'flux_session' || a.kind === 'flux') throw new Error(FLUX_POINTER);
    if (!ACTIVITY_KINDS.includes(a.kind as never))
      throw new Error(`kind must be ${ACTIVITY_KINDS.join(', ')}`);
  }
  if ((whole || a.minutes !== undefined) && !intIn(a.minutes, 1, BODY_LIMITS.minutesMax))
    throw new Error(`minutes must be a whole number from 1 to ${BODY_LIMITS.minutesMax}`);
  if (a.intensity != null && !ACTIVITY_INTENSITIES.includes(a.intensity as never))
    throw new Error(`intensity must be ${ACTIVITY_INTENSITIES.join(' or ')}`);
  if (a.steps != null && !intIn(a.steps, 0, BODY_LIMITS.stepsMax))
    throw new Error(`steps must be a whole number from 0 to ${BODY_LIMITS.stepsMax}`);
  if (a.neckOk != null && typeof a.neckOk !== 'boolean')
    throw new Error('neckOk must be true, false or null');
  if (a.startedAt != null && !(finite(a.startedAt) && a.startedAt > 0))
    throw new Error('startedAt must be epoch ms');
  if (a.note != null && typeof a.note !== 'string') throw new Error('note must be text');
  if (((a.note as string | undefined) ?? '').length > BODY_LIMITS.note)
    throw new Error(`Note over ${BODY_LIMITS.note} characters`);
}

const ACTIVITY_INPUT_KEYS = [
  'id',
  'day',
  'kind',
  'minutes',
  'intensity',
  'steps',
  'neckOk',
  'startedAt',
  'note',
  'loggedBy',
];
export const ACTIVITY_PATCH_KEYS = [
  'kind',
  'minutes',
  'intensity',
  'steps',
  'neckOk',
  'startedAt',
  'note',
] as const;

export function checkActivityInput(input: unknown): ActivityInput {
  if (!isObject(input)) throw new Error('An activity needs kind and minutes');
  const extra = Object.keys(input).filter((k) => !ACTIVITY_INPUT_KEYS.includes(k));
  if (extra.length) throw new Error(`An activity takes no "${extra[0]}"`);
  if (input.id != null && !(typeof input.id === 'string' && isUlid(input.id)))
    throw new Error(`Invalid activity id "${String(input.id)}"`);
  checkLoggedBy(input.loggedBy);
  checkActivityFields(input, true);
  return input as unknown as ActivityInput;
}

export function checkActivityPatch(patch: unknown): ActivityPatch {
  if (!isObject(patch)) throw new Error('An activity patch must be an object');
  const extra = Object.keys(patch).filter(
    (k) => !(ACTIVITY_PATCH_KEYS as readonly string[]).includes(k),
  );
  if (extra.length) throw new Error(`An activity has no "${extra[0]}"`);
  if (patch.kind === null) throw new Error(`kind must be ${ACTIVITY_KINDS.join(', ')}`);
  if (patch.minutes === null)
    throw new Error(`minutes must be a whole number from 1 to ${BODY_LIMITS.minutesMax}`);
  checkActivityFields(patch, false);
  return patch as ActivityPatch;
}

const byWhen = (a: Activity, b: Activity) =>
  (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt) || a.id.localeCompare(b.id);

// --- the day's block --------------------------------------------------------

export function bodyDayOf(rows: {
  weighIn: WeighIn | null;
  checkin: BodyCheckin | null;
  activities: readonly Activity[];
}): BodyDayView {
  return {
    weighIn: rows.weighIn?.deletedAt == null ? rows.weighIn : null,
    checkin: rows.checkin && !checkinEmpty(rows.checkin) ? rows.checkin : null,
    activities: live(rows.activities).sort(byWhen),
  };
}

// The weigh-ins that count: a cleared day's row stays as a tombstone.
export const liveWeighIns = (ws: readonly WeighIn[]): WeighIn[] =>
  ws.filter((w) => w.deletedAt == null);

export const LOGGED_BY: readonly FuelLoggedBy[] = ['app', 'mcp', 'import'];
export function checkLoggedBy(v: unknown): void {
  if (v !== undefined && !LOGGED_BY.includes(v as never))
    throw new Error(`loggedBy must be ${LOGGED_BY.join(', ')}`);
}

// An activity's startedAt must fall on its row's day: the app day of that moment, or its calendar date (the
// 01:30 case, as for any body row).
export function checkStartedOnDay(
  startedAt: number | null | undefined,
  day: string,
  timeZone: string,
  dayStartHour: number,
): void {
  if (startedAt == null) return;
  if (
    entryDay(startedAt, timeZone, dayStartHour) !== day &&
    entryDay(startedAt, timeZone, 0) !== day
  )
    throw new Error(`startedAt is not on ${day}`);
}
