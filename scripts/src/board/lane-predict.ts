// When a lane's PR will open, from finished lanes like it (docs/ops/BOARD-ETA.md → Lane time). Pure, and free of the
// usage cache: `pnpm board lane` runs it on every write. The point is the median of the nearest finished lanes; each
// range comes from how far that rule missed whole lanes, never from adding phase ranges up.
import { median, quantile } from '../usage/stats.ts';
import type { Clock, Minutes } from './lane-clock.ts';
import { STEP_PHASES, type StepPhase } from './tower/steps.ts';

export const NEAREST = 15;
export const MIN_LANES = 20; // fewer finished lanes than this: no prediction
export const MIN_TRAIN = 30; // the backtest's first tested lane has this many before it
const OFFSET = 5; // minutes, so a near-zero time can't make a ratio explode

export type LaneTime = Clock & {
  pr: number;
  branch: string;
  start: number;
  opened: number;
  files: number;
  dev: boolean; // a dev check ran
};
export type Query = { files: number; dev: boolean | null }; // null: not known, so every lane counts
export type Est = { point: number; lo: number; hi: number }; // minutes
export type Prediction = {
  work: Est;
  wait: Est; // slot and other waits only: parked and quiet time is never predicted
  total: Est;
  phases: Record<StepPhase, Est>; // working minutes; the points add up to work.point, the ranges don't add
  lanes: number; // finished lanes it learned from
};

const live = (l: LaneTime) => l.wait.slot + l.wait.other;
const distance = (a: number, b: number) =>
  Math.abs(Math.log(Math.max(1, a)) - Math.log(Math.max(1, b)));

// The finished lanes nearest in file count, of the same dev class when that has enough of them.
export function nearest<T extends LaneTime>(lanes: T[], q: Query): T[] {
  const same = lanes.filter((l) => q.dev === null || l.dev === q.dev);
  return (same.length >= NEAREST ? same : lanes)
    .map((l) => ({ l, d: distance(l.files, q.files) }))
    .sort((a, b) => a.d - b.d || b.l.opened - a.l.opened) // a tie goes to the newer lane
    .slice(0, NEAREST)
    .map((x) => x.l);
}

type Points = { work: number; wait: number; total: number; phases: Record<StepPhase, number> };
const byPhase = <T>(f: (p: StepPhase) => T) =>
  Object.fromEntries(STEP_PHASES.map((p) => [p, f(p)])) as Record<StepPhase, T>;

function points(lanes: LaneTime[], q: Query): Points {
  const near = nearest(lanes, q);
  const work = median(near.map((l) => l.work));
  const wait = median(near.map(live));
  const sums = byPhase((p) => near.reduce((n, l) => n + (l.phases[p]?.work ?? 0), 0));
  const all = STEP_PHASES.reduce((n, p) => n + sums[p], 0);
  // shares of the whole: phase medians don't add up to the lane's
  return {
    work,
    wait,
    total: work + wait,
    phases: byPhase((p) => (all ? (work * sums[p]) / all : 0)),
  };
}

const ratio = (actual: number, point: number) => (actual + OFFSET) / (point + OFFSET);
const spread = (point: number, ratios: number[]): Est => ({
  point,
  lo: Math.max(0, (point + OFFSET) * quantile(ratios, 0.1) - OFFSET),
  hi: Math.max(0, (point + OFFSET) * quantile(ratios, 0.9) - OFFSET),
});

export function predict(lanes: LaneTime[], q: Query): Prediction | null {
  if (lanes.length < MIN_LANES) return null;
  const p = points(lanes, q);
  // every finished lane, predicted from the others
  const misses = lanes.map((l) => ({
    l,
    p: points(
      lanes.filter((x) => x !== l),
      l,
    ),
  }));
  const est = (point: number, f: (x: (typeof misses)[number]) => number) =>
    spread(point, misses.map(f));
  return {
    work: est(p.work, (x) => ratio(x.l.work, x.p.work)),
    wait: est(p.wait, (x) => ratio(live(x.l), x.p.wait)),
    total: est(p.total, (x) => ratio(x.l.work + live(x.l), x.p.total)),
    phases: byPhase((k) => est(p.phases[k], (x) => ratio(x.l.phases[k]?.work ?? 0, x.p.phases[k]))),
    lanes: lanes.length,
  };
}

// phases: the working minutes left in this phase and each later one; they add up to work
export type Left = {
  work: number;
  wait: number;
  total: Est;
  phases: Partial<Record<StepPhase, number>>;
};
// how many finished lanes `remaining` has to go on once a lane has reached `at`
export const reachedBy = (lanes: LaneTime[], at: StepPhase) =>
  lanes.filter((l) => l.after[at]).length;
const sum = (m: Minutes) => m.work + m.live;

// What is left once a lane has reached `at`, its furthest phase: what its neighbours still took from there, less
// `spent` in the phase so far, and never below what they took from the next phase.
export function remaining(
  lanes: LaneTime[],
  q: Query,
  at: StepPhase,
  spent: Minutes = { work: 0, live: 0 },
): Left | null {
  const from = (pool: LaneTime[], p: StepPhase, who: Query) => {
    const near = nearest(
      pool.filter((l) => l.after[p]),
      who,
    ).map((l) => l.after[p]!);
    if (!near.length) return null;
    return { work: median(near.map((m) => m.work)), live: median(near.map((m) => m.live)) };
  };
  const reached = lanes.filter((l) => l.after[at]);
  if (reached.length < MIN_LANES) return null;
  const now = from(lanes, at, q)!;
  const later = STEP_PHASES[STEP_PHASES.indexOf(at) + 1];
  const floor = (later && from(lanes, later, q)) ?? { work: 0, live: 0 };
  const work = Math.max(now.work - spent.work, Math.min(floor.work, now.work));
  const wait = Math.max(now.live - spent.live, Math.min(floor.live, now.live));
  const ratios = reached.map((l) => {
    const p = from(
      lanes.filter((x) => x !== l),
      at,
      l,
    )!;
    return ratio(sum(l.after[at]!), sum(p));
  });
  // this phase ends where the next one's remainder begins; the later phases share that by their usual work
  const near = nearest(reached, q);
  const following = STEP_PHASES.slice(STEP_PHASES.indexOf(at) + 1);
  const rest = Math.min(floor.work, work);
  const usual = following.map((p) => near.reduce((n, l) => n + (l.phases[p]?.work ?? 0), 0));
  const all = usual.reduce((a, b) => a + b, 0);
  const phases: Left['phases'] = { [at]: all ? work - rest : work };
  following.forEach((p, i) => (phases[p] = all ? (rest * usual[i]!) / all : 0));
  return { work, wait, total: spread(work + wait, ratios), phases };
}

export type Score = { lanes: number; factor: number; held: number }; // the typical miss as a factor; share in range
export type Backtest = {
  work: Score;
  total: Score;
  phases: Record<StepPhase, { lanes: number; minutes: number; held: number }>; // the typical miss in minutes
  // one number for every lane, as a factor: the rule has to beat both
  oneNumber: { work: number; total: number };
};

// the miss as a plain factor: the offset would flatter it
export const miss = (actual: number, point: number) =>
  Math.abs(Math.log(Math.max(1, actual) / Math.max(1, point)));
const scoreOf = (xs: { actual: number; est: Est }[]): Score => ({
  lanes: xs.length,
  factor: Math.exp(median(xs.map((x) => miss(x.actual, x.est.point)))),
  held: xs.filter(inRange).length / xs.length,
});
export const inRange = (x: { actual: number; est: Est }) =>
  x.actual >= x.est.lo && x.actual <= x.est.hi;

// The lanes a prediction for `l` could have learned from: their PR opened before it started.
export const before = (lanes: LaneTime[], l: LaneTime) => lanes.filter((x) => x.opened < l.start);

const one = (runs: { l: LaneTime; train: LaneTime[] }[], of: (l: LaneTime) => number) =>
  Math.exp(median(runs.map(({ l, train }) => miss(of(l), median(train.map(of))))));

// Every lane predicted from the ones finished before it started. Null with no lane that has MIN_TRAIN behind it.
export function backtest(lanes: LaneTime[]): Backtest | null {
  const runs = lanes.flatMap((l) => {
    const train = before(lanes, l);
    const p = train.length >= MIN_TRAIN ? predict(train, l) : null;
    return p ? [{ l, p, train }] : [];
  });
  if (!runs.length) return null;
  return {
    work: scoreOf(runs.map(({ l, p }) => ({ actual: l.work, est: p.work }))),
    total: scoreOf(runs.map(({ l, p }) => ({ actual: l.work + live(l), est: p.total }))),
    phases: byPhase((k) => {
      const xs = runs.map(({ l, p }) => ({ actual: l.phases[k]?.work ?? 0, est: p.phases[k] }));
      return {
        lanes: xs.length,
        minutes: median(xs.map((x) => Math.abs(x.actual - x.est.point))),
        held: xs.filter(inRange).length / xs.length,
      };
    }),
    oneNumber: {
      work: one(runs, (l) => l.work),
      total: one(runs, (l) => l.work + live(l)),
    },
  };
}
