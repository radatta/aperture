// Fuel's body rows (docs/areas/fuel/body.md): a weigh-in, light activities and a quick check-in, each on the
// app day, beside the food rows in the same day collection. Body rows never change food maths. Flux sets are
// joined on read, never copied here. Every number in a fixture or a doc is synthetic.
import type { BaseEntity } from '../types';
import type { FuelDayView, FuelLoggedBy, FuelWarning } from './types';

// Value lists first, so the type and the runtime check share one list (as Fuel's enums do).
export const ACTIVITY_KINDS = ['walk', 'light_gym', 'sport', 'other'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export const ACTIVITY_INTENSITIES = ['easy', 'moderate'] as const;
export type ActivityIntensity = (typeof ACTIVITY_INTENSITIES)[number];
export const STOMACH_FEELS = ['ok', 'off'] as const;
export type StomachFeel = (typeof STOMACH_FEELS)[number];

// One a day: a second write replaces the first.
export interface WeighIn {
  day: string;
  kg: number; // two decimals, so a weight typed in lb reads back the same; older rows hold one
  measuredAt: number | null;
  context: string; // empty = the default morning weigh-in, before food
  note: string;
  loggedBy: FuelLoggedBy;
  updatedAt: number;
  deletedAt: number | null; // a cleared day keeps its row (never hard-delete: docs/arch/TECH.md §2)
}

export interface Activity extends BaseEntity {
  day: string;
  kind: ActivityKind;
  minutes: number;
  intensity: ActivityIntensity | null;
  steps: number | null; // this activity's own, never the day's steps row
  neckOk: boolean | null; // did it bother the neck? null = not said
  startedAt: number | null;
  note: string;
  loggedBy: FuelLoggedBy;
}

// One a day, every field optional. `sleepHours` on day D is the sleep that ended on D's morning.
export interface BodyCheckin {
  day: string;
  sleepHours: number | null;
  sleepQuality: number | null;
  energy: number | null;
  neckPain: number | null;
  stomach: StomachFeel | null;
  mood: number | null;
  note: string;
  updatedAt: number;
}

export const CHECKIN_FIELDS = [
  'sleepHours',
  'sleepQuality',
  'energy',
  'neckPain',
  'stomach',
  'mood',
  'note',
] as const;
export type CheckinField = (typeof CHECKIN_FIELDS)[number];

// --- inputs -------------------------------------------------------------

// undefined = untouched, null = clear.
export type CheckinPatch = Partial<{
  sleepHours: number | null;
  sleepQuality: number | null;
  energy: number | null;
  neckPain: number | null;
  stomach: StomachFeel | null;
  mood: number | null;
  note: string | null;
}>;

export interface WeighInInput {
  kg: number;
  measuredAt?: number | null;
  context?: string;
  note?: string;
  loggedBy?: FuelLoggedBy;
}

export interface ActivityInput {
  id?: string; // a client-minted ULID: the write is put-if-absent
  day?: string; // default: the app day of startedAt, else today
  kind: ActivityKind;
  minutes: number;
  intensity?: ActivityIntensity | null;
  steps?: number | null;
  neckOk?: boolean | null;
  startedAt?: number | null;
  note?: string;
  loggedBy?: FuelLoggedBy;
}

export type ActivityPatch = Partial<{
  kind: ActivityKind;
  minutes: number;
  intensity: ActivityIntensity | null;
  steps: number | null;
  neckOk: boolean | null;
  startedAt: number | null;
  note: string;
}>;

// --- views --------------------------------------------------------------

// The day's body block: on every Fuel day view, and in get_day.
export interface BodyDayView {
  weighIn: WeighIn | null;
  checkin: BodyCheckin | null;
  activities: Activity[]; // live only, in the order they happened
}

export const EMPTY_BODY: BodyDayView = { weighIn: null, checkin: null, activities: [] };

// A view from older code has no `body`: read it as empty (an old Lambda, or an old page on a new one).
export const bodyOf = (v: { body?: BodyDayView | null } | null | undefined): BodyDayView =>
  v?.body ?? EMPTY_BODY;

export interface WeightPoint {
  day: string;
  kg: number;
  trend: number; // the smoothed weight at this weigh-in, two decimals
}

export interface WeightSeries {
  from: string;
  to: string;
  points: WeightPoint[]; // one a day, oldest first
  latest: { day: string; kg: number } | null;
  trend: number | null; // the last point's trend
  ratePerWeek: number | null; // kg a week over the last RATE_WINDOW_DAYS; null under RATE_MIN_POINTS
}

// The same in lb, one decimal: what the page shows and MCP answers. Rows and the API stay kg.
export interface WeightSeriesLb {
  from: string;
  to: string;
  points: { day: string; lb: number; trendLb: number }[];
  latest: { day: string; lb: number } | null;
  trendLb: number | null;
  ratePerWeekLb: number | null;
}
export type WeighInLb = Omit<WeighIn, 'kg'> & { lb: number };
export type BodyDayViewLb = Omit<BodyDayView, 'weighIn'> & { weighIn: WeighInLb | null };

// The body writes answer the Fuel day after the write, as the food writes do.
export type BodyWarning = Omit<FuelWarning, 'kind'> & {
  kind: FuelWarning['kind'] | 'activity_note';
};
export interface BodyWriteResult<V = FuelDayView> {
  view: V;
  created: string[];
  warnings: BodyWarning[];
}
export interface WeighInWriteResult<V = FuelDayView> extends BodyWriteResult<V> {
  replaced: WeighIn | null; // what the write replaced or cleared
  weights: WeightSeries; // read in the same request, so it holds the write
}

export interface BodyExport {
  weighIns: WeighIn[];
  bodyActivities: Activity[]; // live only
  bodyCheckins: BodyCheckin[];
}

// --- limits and knobs ---------------------------------------------------

export const BODY_LIMITS = {
  kgMin: 20,
  kgMax: 400,
  lbMin: 45, // inside the kg bounds
  lbMax: 880,
  sleepMax: 16,
  minutesMax: 600,
  stepsMax: 200_000,
  activitiesPerDay: 20,
  note: 500,
  context: 80,
  rangeDays: 92,
} as const;

// The weight trend: an exponential moving average, α a day, adjusted for gaps (body.ts → weightSeries).
export const TREND_ALPHA = 0.1;
export const RATE_WINDOW_DAYS = 21;
export const RATE_MIN_POINTS = 4;

// The sleep chips on the check-in; Other opens a half-hour stepper.
export const SLEEP_CHIPS = [5, 6, 6.5, 7, 7.5, 8, 9] as const;

// Neck pain runs 0 to this.
export const NECK_PAIN_MAX = 10;

// --- the summary (the Body page and body_summary) -------------------------

// A Monday week (Flux's week): Flux days and minutes, other movement by kind, and the average logged steps.
// Days outside the summary's range don't count, so the first week may be partial.
export interface MovementWeek {
  weekStart: string; // Monday
  fluxDays: number; // app days with at least one live Flux set
  fluxMinutes: number; // from the sets' durations
  activityMinutes: Record<ActivityKind, number>;
  avgSteps: number | null; // over the days with a steps count
}

// One angle exercise's daily means against its target (count kinds are left out, as Flux History does).
export interface NeckSeries {
  exerciseId: string;
  name: string;
  label: string; // the metric: "avg peak", "avg error"
  betterWhen: 'higher' | 'lower';
  target: number | null; // degrees
  points: { day: string; value: number }[]; // one a day, oldest first, one decimal
}

export interface CheckinPoint {
  day: string;
  sleepHours: number | null;
  sleepQuality: number | null;
  energy: number | null;
  neckPain: number | null;
  mood: number | null;
  stomach: StomachFeel | null;
}

// Averages skip a null; `days` counts the check-ins with any answer.
export interface CheckinStats {
  days: number;
  sleepHours: number | null;
  sleepQuality: number | null;
  energy: number | null;
  neckPain: number | null;
  mood: number | null;
  stomachOffDays: number;
}

export type PatternKind = 'energy_vs_cal' | 'neck_vs_flux';
export interface PatternGroup {
  label: string;
  mean: number; // one decimal
  days: number;
}
// Two groups and their means, never a cause. Under the gate it says what it has and needs.
export type Pattern =
  | { kind: PatternKind; ready: false; have: number; need: number }
  | { kind: PatternKind; ready: true; a: PatternGroup; b: PatternGroup; text: string };

export interface BodySummary {
  from: string;
  to: string;
  weight: WeightSeries;
  weighInDue: boolean;
  checkins: CheckinPoint[]; // the days with a check-in, oldest first
  stats: CheckinStats;
  weeks: MovementWeek[]; // oldest first; the last holds `to`
  flux: {
    lastDay: string | null; // within the range
    daysSince: number | null; // from `to`
    weekDays: number; // Flux days in `to`'s week
    goal: number | null; // days a week, from the targets; null = no "of M"
  };
  neck: NeckSeries[];
  patterns: Pattern[];
}

// The weigh-in prompt: due when the last weigh-in is WEIGH_IN_DUE_DAYS to WEIGH_IN_QUIET_DAYS − 1 days back.
// Quiet from WEIGH_IN_QUIET_DAYS on, so someone who never started, or stopped, is never nagged.
export const WEIGH_IN_DUE_DAYS = 3;
export const WEIGH_IN_QUIET_DAYS = 14;

// The summary's range, in days.
export const SUMMARY_MIN_DAYS = 7;

// "What moves together": a pattern shows at PATTERN_MIN_DAYS paired days with PATTERN_MIN_GROUP in each group.
export const PATTERN_MIN_DAYS = 14;
export const PATTERN_MIN_GROUP = 4;
