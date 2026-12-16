// A lane's time from its first call to its PR opening, as working and waiting minutes per phase. Pure: the caller
// hands in times (docs/ops/BOARD-ETA.md → Lane time). A gap between calls of GAP_MS or less is work; a longer one is
// work only where one of the lane's own jobs covers it, and the rest waits on the first cause that covers it.
import { STEP_PHASES, type StepPhase } from './tower/lanes.ts';

export const GAP_MS = 10 * 60e3;
export type Iv = [from: number, to: number];
export const CAUSES = ['slot', 'held', 'quiet', 'other'] as const;
export type Cause = (typeof CAUSES)[number];
export type Minutes = { work: number; live: number }; // live: the wait a prediction covers (slot + other)

export type ClockIn = {
  start: number;
  opened: number; // the PR's createdAt, or now for a running lane
  calls: number[]; // the lane's own, agents included
  steps: { ts: number; phase: StepPhase }[]; // in time order
  jobs: Iv[];
  slots: Iv[]; // dev-lock waits
  held: Iv[]; // the lane file said blocked or parked
  activity: number[]; // every session's calls, sorted
};
export type Clock = {
  work: number;
  wait: Record<Cause, number>;
  phases: Partial<Record<StepPhase, Minutes>>;
  after: Partial<Record<StepPhase, Minutes>>; // from first reaching that phase or a later one; absent when never reached
};

// Splits what is left of a span into the part `ivs` cover and the rest.
function take(left: Iv[], ivs: Iv[]): { ms: number; left: Iv[] } {
  let ms = 0;
  let rest = left;
  for (const [a, b] of ivs) {
    const next: Iv[] = [];
    for (const [x, y] of rest) {
      const from = Math.max(a, x);
      const to = Math.min(b, y);
      if (to <= from) {
        next.push([x, y]);
        continue;
      }
      ms += to - from;
      if (from > x) next.push([x, from]);
      if (to < y) next.push([to, y]);
    }
    rest = next;
  }
  return { ms, left: rest };
}

// Spans longer than GAP_MS in which no session made a call; the last one is open-ended.
export function quietSpans(activity: number[]): Iv[] {
  const out: Iv[] = [];
  activity.forEach((t, i) => {
    const next = activity[i + 1] ?? Infinity;
    if (next - t > GAP_MS) out.push([t, next]);
  });
  return out;
}

export function laneClock(c: ClockIn): Clock {
  const wait: Record<Cause, number> = { slot: 0, held: 0, quiet: 0, other: 0 };
  const phases: Clock['phases'] = {};
  const after: Clock['after'] = {};
  // time before the first mark is plan, so plan is reached at the start
  const reached = STEP_PHASES.map((_, k) =>
    k === 0
      ? -Infinity
      : (c.steps.find((s) => s.ts <= c.opened && STEP_PHASES.indexOf(s.phase) >= k)?.ts ?? null),
  );
  const quiet = quietSpans(c.activity);
  const inside = c.calls.filter((t) => t > c.start && t < c.opened).sort((a, b) => a - b);
  const points = [c.start, ...inside, c.opened];
  let work = 0;
  let s = 0;
  let phase: StepPhase = 'plan';
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!;
    const to = points[i]!;
    while (s < c.steps.length && c.steps[s]!.ts <= from) phase = c.steps[s++]!.phase;
    let w = to - from;
    let live = 0;
    if (w > GAP_MS) {
      const job = take([[from, to]], c.jobs);
      const slot = take(job.left, c.slots);
      const held = take(slot.left, c.held);
      const q = take(held.left, quiet);
      const other = q.left.reduce((n, [a, b]) => n + b - a, 0);
      w = job.ms;
      live = slot.ms + other;
      wait.slot += slot.ms / 60e3;
      wait.held += held.ms / 60e3;
      wait.quiet += q.ms / 60e3;
      wait.other += other / 60e3;
    }
    work += w / 60e3;
    const add = (o: Clock['phases'], p: StepPhase) => {
      const m = (o[p] ??= { work: 0, live: 0 });
      m.work += w / 60e3;
      m.live += live / 60e3;
    };
    add(phases, phase);
    STEP_PHASES.forEach((p, k) => {
      if (reached[k] !== null && from >= reached[k]!) add(after, p);
    });
  }
  return { work, wait, phases, after };
}
