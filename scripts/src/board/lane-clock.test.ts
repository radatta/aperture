// The lane clock (lane-clock.ts) on invented times.
import { describe, expect, it } from 'vitest';
import { laneClock, quietSpans, type ClockIn, type Iv } from './lane-clock.ts';
import { STEP_PHASES } from './tower/lanes.ts';

const M = 60e3;
// Minutes in, minutes out. Another session calls every minute unless `activity` says otherwise: nothing is quiet.
const clock = (
  o: Partial<Record<'calls' | 'activity', number[]>> &
    Partial<Record<'jobs' | 'slots' | 'held', Iv[]>> & {
      opened: number;
      steps?: [number, ClockIn['steps'][number]['phase']][];
    },
) => {
  const iv = (xs: Iv[] = []) => xs.map(([a, b]): Iv => [a * M, b * M]);
  const busy = Array.from({ length: o.opened + 1 }, (_, i) => i);
  return laneClock({
    start: 0,
    opened: o.opened * M,
    calls: (o.calls ?? []).map((t) => t * M),
    steps: (o.steps ?? []).map(([ts, phase]) => ({ ts: ts * M, phase })),
    jobs: iv(o.jobs),
    slots: iv(o.slots),
    held: iv(o.held),
    activity: (o.activity ?? busy).map((t) => t * M),
  });
};
const none = { slot: 0, held: 0, quiet: 0, other: 0 };

describe('work and waiting', () => {
  it('a gap of 10 minutes is work, 11 is waiting', () => {
    expect(clock({ opened: 10 })).toMatchObject({ work: 10, wait: none });
    expect(clock({ opened: 11 })).toMatchObject({ work: 0, wait: { ...none, other: 11 } });
  });

  it('a long gap is work where the lane’s own jobs cover it, overlaps counted once', () => {
    const c = clock({
      opened: 30,
      jobs: [
        [2, 12],
        [8, 20],
      ],
    });
    expect(c).toMatchObject({ work: 18, wait: { ...none, other: 12 } });
  });

  it('gives each waiting minute to the first cause that covers it: slot, held, quiet, other', () => {
    const c = clock({
      opened: 60,
      slots: [[0, 20]],
      held: [[10, 35]],
      activity: [0, 5, 10, 15, 20, 25, 30, 50, 55, 60],
    });
    expect(c.wait).toEqual({ slot: 20, held: 15, quiet: 15, other: 10 });
  });

  it('the last call of all opens a quiet span with no end; 10 minutes is not quiet', () => {
    expect(quietSpans([0, 10 * M, 21 * M])).toEqual([
      [10 * M, 21 * M],
      [21 * M, Infinity],
    ]);
  });

  it('ignores calls before the start and after the PR opened', () => {
    expect(clock({ opened: 8, calls: [-5, 3, 9, 400] })).toEqual(clock({ opened: 8, calls: [3] }));
  });
});

describe('phases', () => {
  it('a gap belongs to the phase it began in; time before the first mark is plan', () => {
    const c = clock({
      opened: 20,
      calls: [5, 12],
      steps: [
        [5, 'build'],
        [8, 'gate'],
      ],
    });
    expect(c.phases).toEqual({
      plan: { work: 5, live: 0 },
      build: { work: 7, live: 0 },
      gate: { work: 8, live: 0 },
    });
  });

  it('a step back adds to the phase again, and leaves the time since the furthest one alone', () => {
    const c = clock({
      opened: 30,
      calls: [6, 12, 18, 24],
      steps: [
        [6, 'review'],
        [12, 'build'],
        [24, 'pr'],
      ],
    });
    expect(c.phases.build).toEqual({ work: 12, live: 0 });
    expect(c.after).toMatchObject({
      plan: { work: 30 },
      gate: { work: 24 }, // never marked: reached when review was
      review: { work: 24 },
      dev: { work: 6 },
      pr: { work: 6 },
    });
  });

  it('a phase never reached has no time after it', () => {
    expect(clock({ opened: 5, steps: [[1, 'build']] }).after).not.toHaveProperty('gate');
  });
});

it('every minute is counted once, on 200 random lanes', () => {
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647) % n) + 1;
  for (let n = 0; n < 200; n++) {
    const opened = 60 + rnd(600);
    const some = (k: number) => Array.from({ length: rnd(k) }, () => rnd(opened));
    const ivs = () => some(5).map((a): Iv => [a, a + rnd(60)]);
    const c = clock({
      opened,
      calls: some(30),
      activity: some(40).sort((a, b) => a - b),
      jobs: ivs(),
      slots: ivs(),
      held: ivs(),
      steps: some(6)
        .sort((a, b) => a - b)
        .map((t) => [t, STEP_PHASES[rnd(7) - 1]!]),
    });
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const parts = Object.values(c.phases);
    expect(c.work + sum(Object.values(c.wait))).toBeCloseTo(opened, 6);
    expect(sum(parts.map((p) => p.work))).toBeCloseTo(c.work, 6);
    expect(sum(parts.map((p) => p.live))).toBeCloseTo(c.wait.slot + c.wait.other, 6);
    expect(c.after.plan!.work).toBeCloseTo(c.work, 6);
  }
});
