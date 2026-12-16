// The two local tables behind a lane's time (docs/ops/BOARD-ETA.md → Lane time), one JSON row a line, appended and
// never rewritten: each finished lane's measured minutes, and each prediction made at a kickoff. Light on purpose:
// `pnpm board lane` reads them on every write, so nothing here touches the usage cache or the network.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CAUSES, type Minutes } from './lane-clock.ts';
import type { Est, LaneTime } from './lane-predict.ts';
import { STEP_PHASES, isStepPhase, type StepPhase } from './tower/steps.ts';

export const TIMES = 'lane-times.jsonl';
export const PREDICTIONS = 'lane-predictions.jsonl';
export const LEARN = 150; // the newest finished lanes a prediction learns from

export type TimeRow = LaneTime & { lines: number; ui: boolean; ios: boolean; infra: boolean };
export type SkipRow = { pr: number; branch: string; opened: number; skip: string }; // no usable clock, and why
export type PredictionRow = {
  lane: string;
  at: number;
  phase: string; // the lane's phase when it was made: past plan, it had seen some of the lane
  files: number;
  holds: number | null;
  ui: boolean;
  ios: boolean;
  infra: boolean;
  stacked: boolean;
  work: Est;
  wait: Est;
  total: Est;
  phases: Record<StepPhase, Est>;
};

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const obj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const est = (x: unknown): x is Est => obj(x) && num(x.point) && num(x.lo) && num(x.hi);
const minutes = (x: unknown) =>
  obj(x) &&
  Object.entries(x).every(
    ([p, m]) => isStepPhase(p) && obj(m) && num((m as Minutes).work) && num((m as Minutes).live),
  );

const isTime = (r: Record<string, unknown>) =>
  num(r.start) &&
  num(r.files) &&
  num(r.work) &&
  typeof r.dev === 'boolean' &&
  obj(r.wait) &&
  CAUSES.every((c) => num((r.wait as Record<string, unknown>)[c])) &&
  minutes(r.phases) &&
  minutes(r.after);
const isPrediction = (r: Record<string, unknown>) =>
  typeof r.lane === 'string' &&
  num(r.at) &&
  num(r.files) &&
  est(r.work) &&
  est(r.wait) &&
  est(r.total) &&
  obj(r.phases) &&
  STEP_PHASES.every((p) => est((r.phases as Record<string, unknown>)[p]));

// A missing file is no rows; a torn line or another version's row is left out.
function rows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((l) => {
      try {
        const r: unknown = l ? JSON.parse(l) : null;
        return obj(r) && r.v === 1 ? [r] : [];
      } catch {
        return [];
      }
    });
}

// One row per PR, the first written: two runs at once can append the same one twice.
export function readTimes(board: string): { lanes: TimeRow[]; skipped: SkipRow[] } {
  const lanes = new Map<number, TimeRow>();
  const skipped = new Map<number, SkipRow>();
  for (const r of rows(join(board, TIMES))) {
    if (!num(r.pr) || typeof r.branch !== 'string' || !num(r.opened)) continue;
    if (lanes.has(r.pr) || skipped.has(r.pr)) continue;
    if (typeof r.skip === 'string') skipped.set(r.pr, r as SkipRow);
    else if (isTime(r)) lanes.set(r.pr, r as TimeRow);
  }
  return { lanes: [...lanes.values()], skipped: [...skipped.values()] };
}
export const learnFrom = (board: string): TimeRow[] =>
  readTimes(board)
    .lanes.sort((a, b) => a.opened - b.opened)
    .slice(-LEARN);

export const readPredictions = (board: string): PredictionRow[] =>
  rows(join(board, PREDICTIONS))
    .filter(isPrediction)
    .map((r) => r as PredictionRow)
    .sort((a, b) => a.at - b.at);

const round = (_: string, x: unknown) =>
  typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 100) / 100 : x;

// One write for all the rows, on a new line even after a torn one.
export function append(path: string, add: (TimeRow | SkipRow | PredictionRow)[]): void {
  if (!add.length) return;
  mkdirSync(dirname(path), { recursive: true });
  const torn = existsSync(path) && !/(^|\n)$/.test(readFileSync(path, 'utf8'));
  const text = add.map((r) => JSON.stringify({ v: 1, ...r }, round) + '\n').join('');
  appendFileSync(path, (torn ? '\n' : '') + text);
}
