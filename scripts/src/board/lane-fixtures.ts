// Invented finished lanes for the lane-time tests (docs/ops/PUBLIC-CONTENT.md): never a real lane's minutes.
import type { TimeRow } from './lane-table.ts';
import { STEP_PHASES } from './tower/steps.ts';

const H = 3600e3;
// `work` minutes split over the phases by `shares` (evenly, unless given), with the time after each phase to match
export function lane(
  i: number,
  o: { files?: number; dev?: boolean; work: number; live?: number; shares?: number[] },
): TimeRow {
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
    lines: 100,
    ui: false,
    ios: false,
    infra: false,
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
export function history(n: number, seed = 3) {
  const r = random(seed);
  return Array.from({ length: n }, (_, i) => {
    const files = 1 + Math.floor(r() * 60);
    return lane(i, { files, work: 20 + files * 4 * (0.67 + r() * 0.83), live: r() * 30 });
  });
}
