// The Body summary's maths (docs/areas/fuel/body.md): movement weeks, the neck series, the check-in stats,
// the weigh-in prompt and the summary itself. Flux is joined here, read-only: no body row mirrors a set. Kept
// apart from body.ts so the night card and the Home line never pull in the Flux catalogue.
import { addDays, daysBetween } from '../dates';
import { fluxWeekStart, setMetric } from '../flux/history';
import { getExercise, isExerciseId } from '../flux/definitions';
import type { FluxSet } from '../types';
import { round1 } from './calc';
import type { FuelDaySummary } from './types';
import { checkinEmpty, weightSeries } from './body';
import { bodyPatterns } from './bodyPatterns';
import { ACTIVITY_KINDS, WEIGH_IN_DUE_DAYS, WEIGH_IN_QUIET_DAYS } from './bodyTypes';
import type {
  Activity,
  ActivityKind,
  BodyCheckin,
  BodySummary,
  CheckinPoint,
  CheckinStats,
  MovementWeek,
  NeckSeries,
  WeighIn,
} from './bodyTypes';

const liveSets = (sets: readonly FluxSet[]) => sets.filter((s) => s.deletedAt == null);
const avg = (xs: readonly number[]) =>
  xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null;

// Due when the last weigh-in is WEIGH_IN_DUE_DAYS to WEIGH_IN_QUIET_DAYS − 1 days before `today`.
export function weighInDue(lastDay: string | null, today: string): boolean {
  if (!lastDay) return false;
  const d = daysBetween(lastDay, today);
  return d >= WEIGH_IN_DUE_DAYS && d < WEIGH_IN_QUIET_DAYS;
}

// The Monday weeks from `from`'s to `to`'s, counting only days in [from, to].
export function movementWeeks(input: {
  from: string;
  to: string;
  sets: readonly FluxSet[];
  activities: readonly Activity[];
  days: readonly Pick<FuelDaySummary, 'day' | 'steps'>[];
}): MovementWeek[] {
  const { from, to } = input;
  const inRange = (day: string) => day >= from && day <= to;
  const weeks = new Map<string, MovementWeek & { fluxDaySet: Set<string>; steps: number[] }>();
  for (let w = fluxWeekStart(from); w <= to; w = addDays(w, 7))
    weeks.set(w, {
      weekStart: w,
      fluxDays: 0,
      fluxMinutes: 0,
      activityMinutes: Object.fromEntries(ACTIVITY_KINDS.map((k) => [k, 0])) as Record<
        ActivityKind,
        number
      >,
      avgSteps: null,
      fluxDaySet: new Set(),
      steps: [],
    });
  const weekOf = (day: string) => (inRange(day) ? weeks.get(fluxWeekStart(day)) : undefined);
  const fluxSec = new Map<string, number>();
  for (const s of liveSets(input.sets)) {
    const w = weekOf(s.day);
    if (!w) continue;
    w.fluxDaySet.add(s.day);
    fluxSec.set(w.weekStart, (fluxSec.get(w.weekStart) ?? 0) + s.durationSec);
  }
  for (const a of input.activities) {
    const w = a.deletedAt == null ? weekOf(a.day) : undefined;
    if (w) w.activityMinutes[a.kind] += a.minutes;
  }
  for (const d of input.days) {
    const w = d.steps != null ? weekOf(d.day) : undefined;
    if (w) w.steps.push(d.steps!);
  }
  return [...weeks.values()].map(({ fluxDaySet, steps, ...w }) => ({
    ...w,
    fluxDays: fluxDaySet.size,
    fluxMinutes: Math.round((fluxSec.get(w.weekStart) ?? 0) / 60),
    avgSteps: steps.length ? Math.round(steps.reduce((a, b) => a + b, 0) / steps.length) : null,
  }));
}

// Per angle exercise (a metric in degrees), the day's mean, oldest first. Count kinds are left out.
export function neckSeries(sets: readonly FluxSet[]): NeckSeries[] {
  const by = new Map<string, { s: Omit<NeckSeries, 'points'>; days: Map<string, number[]> }>();
  for (const set of liveSets(sets)) {
    if (!isExerciseId(set.exerciseId)) continue;
    const def = getExercise(set.exerciseId);
    const m = setMetric(def, set);
    if (!m || m.unit !== '°') continue;
    let e = by.get(def.id);
    if (!e) {
      e = {
        s: {
          exerciseId: def.id,
          name: def.name,
          label: m.label,
          betterWhen: m.betterWhen,
          target: m.target ?? null,
        },
        days: new Map(),
      };
      by.set(def.id, e);
    }
    const list = e.days.get(set.day);
    if (list) list.push(m.value);
    else e.days.set(set.day, [m.value]);
  }
  return [...by.values()].map(({ s, days }) => ({
    ...s,
    points: [...days]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, vs]) => ({ day, value: avg(vs)! })),
  }));
}

export const checkinPoints = (rows: readonly BodyCheckin[]): CheckinPoint[] =>
  rows
    .filter((c) => !checkinEmpty(c))
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(({ day, sleepHours, sleepQuality, energy, neckPain, mood, stomach }) => ({
      day,
      sleepHours,
      sleepQuality,
      energy,
      neckPain,
      mood,
      stomach,
    }));

export function checkinStats(points: readonly CheckinPoint[]): CheckinStats {
  const of = (k: 'sleepHours' | 'sleepQuality' | 'energy' | 'neckPain' | 'mood') =>
    avg(points.flatMap((p) => (p[k] === null ? [] : [p[k]])));
  return {
    days: points.length,
    sleepHours: of('sleepHours'),
    sleepQuality: of('sleepQuality'),
    energy: of('energy'),
    neckPain: of('neckPain'),
    mood: of('mood'),
    stomachOffDays: points.filter((p) => p.stomach === 'off').length,
  };
}

// The whole summary, from rows the engine read. `weighIns` reach back WEIGH_IN_QUIET_DAYS before `today` too,
// for the prompt; the series keeps to [from, to].
export function bodySummary(input: {
  from: string;
  to: string;
  today: string;
  weighIns: readonly WeighIn[]; // live
  checkins: readonly BodyCheckin[];
  activities: readonly Activity[];
  sets: readonly FluxSet[]; // from the day before `from`
  days: readonly FuelDaySummary[];
  goal: number | null;
}): BodySummary {
  const { from, to } = input;
  const sets = liveSets(input.sets).filter((s) => s.day >= from && s.day <= to);
  const checkins = checkinPoints(input.checkins.filter((c) => c.day >= from && c.day <= to));
  const weeks = movementWeeks({ ...input, sets });
  const fluxDays = new Set(sets.map((s) => s.day));
  const lastDay = [...fluxDays].sort().at(-1) ?? null;
  // The neck pattern looks at the day before too, so the engine reads sets from the day before `from`.
  const before = addDays(from, -1);
  const patternFlux = new Set(
    liveSets(input.sets)
      .filter((s) => s.day >= before && s.day <= to)
      .map((s) => s.day),
  );
  const lastWeighIn = input.weighIns
    .filter((w) => w.day <= input.today)
    .map((w) => w.day)
    .sort()
    .at(-1);
  return {
    from,
    to,
    weight: weightSeries(input.weighIns, from, to),
    weighInDue: weighInDue(lastWeighIn ?? null, input.today),
    checkins,
    stats: checkinStats(checkins),
    weeks,
    flux: {
      lastDay,
      daysSince: lastDay ? daysBetween(lastDay, to) : null,
      weekDays: weeks.at(-1)?.fluxDays ?? 0,
      goal: input.goal,
    },
    neck: neckSeries(sets),
    patterns: bodyPatterns(
      checkins,
      new Map(input.days.map((d) => [d.day, d.status])),
      patternFlux,
    ),
  };
}
