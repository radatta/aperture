// The lane rule (lane-predict.ts) on invented lanes from a seeded generator.
import { describe, expect, it } from 'vitest';
import {
  backtest,
  before,
  MIN_LANES,
  nearest,
  predict,
  remaining,
  type LaneTime,
} from './lane-predict.ts';
import { STEP_PHASES, type StepPhase } from './tower/lanes.ts';

const H = 3600e3;
// `work` minutes split over the phases by `shares` (evenly, unless given), with the time after each phase to match
function lane(
  i: number,
  o: { files?: number; dev?: boolean; work: number; live?: number; shares?: number[] },
): LaneTime {
  const shares = o.shares ?? STEP_PHASES.map(() => 1 / STEP_PHASES.length);
  const wait = o.live ?? 0;
  const cut = (from: number) => ({
    work: shares.slice(from).reduce((a, b) => a + b, 0) * o.work,
    live: shares.slice(from).reduce((a, b) => a + b, 0) * wait,
  });
  return {
    pr: 1000 + i,
    branch: `lane-${i}`,
    start: i * 10 * H,
    opened: i * 10 * H + 5 * H,
    files: o.files ?? 10,
    dev: o.dev ?? false,
    work: o.work,
    wait: { slot: 0, held: 0, quiet: 0, other: wait },
    phases: Object.fromEntries(
      STEP_PHASES.map((p, k) => [p, { work: shares[k]! * o.work, live: shares[k]! * wait }]),
    ),
    after: Object.fromEntries(STEP_PHASES.map((p, k) => [p, cut(k)])),
  };
}
function random(seed: number) {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}
// size drives time, times a spread of up to about ×1.5 either way
function history(n: number, seed = 3) {
  const r = random(seed);
  return Array.from({ length: n }, (_, i) => {
    const files = 1 + Math.floor(r() * 60);
    return lane(i, { files, work: 20 + files * 4 * (0.67 + r() * 0.83), live: r() * 30 });
  });
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('nearest', () => {
  it('is by file count as a ratio, not a difference', () => {
    const lanes = [4, 30].flatMap((files, k) =>
      Array.from({ length: 15 }, (_, i) => lane(k * 15 + i, { files, work: 1 })),
    );
    // 11 is 7 files from 4 and 19 from 30, but ×2.75 from 4 and ×2.73 from 30
    expect(nearest(lanes, { files: 11, dev: false }).every((l) => l.files === 30)).toBe(true);
  });

  it('stays in the dev class, and falls back to every lane when the class is under 15', () => {
    const lanes = Array.from({ length: 40 }, (_, i) =>
      lane(i, { dev: i % 2 === 0, work: i % 2 === 0 ? 200 : 100 }),
    );
    expect(predict(lanes, { files: 10, dev: true })!.work.point).toBe(200);
    expect(predict(lanes, { files: 10, dev: false })!.work.point).toBe(100);
    const few = lanes.map((l, i) => ({ ...l, dev: i < 14 }));
    expect(nearest(few, { files: 10, dev: true }).some((l) => !l.dev)).toBe(true);
  });
});

describe('predict', () => {
  it('gives none from too few lanes', () => {
    expect(predict(history(MIN_LANES - 1), { files: 10, dev: false })).toBeNull();
    expect(predict(history(MIN_LANES), { files: 10, dev: false })).not.toBeNull();
  });

  // Each lane spends most of its time in one phase, a different one each time, as real lanes do. Per-phase medians
  // then miss most of the work, and per-phase high ends added up overshoot the lane's.
  const lumpy = Array.from({ length: 70 }, (_, i) =>
    lane(i, {
      work: 90 + (i % 5) * 5,
      live: 10,
      shares: STEP_PHASES.map((_, k) => (k === i % 7 ? 0.7 : 0.05)),
    }),
  );

  it('splits the work over the phases: the points add up to it', () => {
    const p = predict(lumpy, { files: 10, dev: false })!;
    expect(sum(Object.values(p.phases).map((e) => e.point))).toBeCloseTo(p.work.point, 6);
    expect(p.total.point).toBeCloseTo(p.work.point + p.wait.point, 6);
  });

  it('takes the range from whole lanes, not from adding the phase ranges', () => {
    const p = predict(lumpy, { files: 10, dev: false })!;
    expect(sum(Object.values(p.phases).map((e) => e.hi))).toBeGreaterThan(p.work.hi * 1.3);
    expect(p.work.hi).toBeLessThan(120);
    expect(p.work.lo).toBeGreaterThan(80);
  });

  it('never predicts parked or quiet time', () => {
    const parked = lumpy.map((l) => ({ ...l, wait: { ...l.wait, held: 900, quiet: 3000 } }));
    const q = { files: 10, dev: false };
    expect(predict(parked, q)).toEqual(predict(lumpy, q));
  });
});

describe('remaining', () => {
  const lanes = Array.from({ length: 30 }, (_, i) => lane(i, { work: 70, live: 7 })); // 10 a phase
  const q = { files: 10, dev: false };
  const left = (at: StepPhase, work = 0) => remaining(lanes, q, at, { work, live: 0 })!;

  it('is what like lanes still took from that phase on, less the time in it', () => {
    expect(left('plan').work).toBeCloseTo(70, 6);
    expect(left('review').work).toBeCloseTo(40, 6);
    expect(left('review', 4).work).toBeCloseTo(36, 6);
    expect(left('review').wait).toBeCloseTo(4, 6);
  });

  it('never drops below what they took from the next phase', () => {
    expect(left('review', 500).work).toBeCloseTo(30, 6);
    expect(left('pr', 500).work).toBe(0);
  });

  it('learns only from lanes that reached the phase', () => {
    const some = lanes.map((l, i) => (i < 11 ? { ...l, after: { plan: l.after.plan! } } : l));
    expect(remaining(some, q, 'plan')).not.toBeNull();
    expect(remaining(some, q, 'pr')).toBeNull(); // 19 left
  });
});

describe('backtest', () => {
  const lanes = history(90);

  it('beats one number for every lane where size drives the time', () => {
    const b = backtest(lanes)!;
    expect(b.work.lanes).toBe(60);
    expect(b.work.factor).toBeLessThan(b.oneNumber - 0.1);
    expect(b.work.held).toBeGreaterThan(0.6);
  });

  it('learns only from lanes whose PR opened before the tested one started', () => {
    const l = { ...lanes[40]!, start: lanes[35]!.opened }; // equal: not before
    expect(before(lanes, l).map((x) => x.pr)).toEqual(lanes.slice(0, 35).map((x) => x.pr));
  });

  it('a lane’s own time never moves its own prediction', () => {
    const last = lanes[89]!;
    const only = (work: number) => {
      const all = [...lanes.slice(0, 89), { ...last, work }];
      return predict(before(all, all[89]!), last);
    };
    expect(only(1)).toEqual(only(100_000));
  });

  it('has nothing to say with too little history', () => {
    expect(backtest(lanes.slice(0, 30))).toBeNull();
  });
});
