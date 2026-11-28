// The ETA model's refit and error report (eta-fit.ts), on invented history: the fit recovers known multipliers, the
// row rules match join.py's (no sample, a sampler gap, failed runs), a thin class keeps its entry, the file write is
// whole, and est vs actual scores the logged estimates.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseModel, type Model } from './eta.ts';
import {
  errorReport,
  fitGroup,
  fitRows,
  formatError,
  MIN_ROWS,
  readHistory,
  refit,
  writeModel,
} from './eta-fit.ts';
import { toRow, type Row } from './eta-read.ts';

const shipped: Model = JSON.parse(
  readFileSync(new URL('../../board/eta-model.json', import.meta.url), 'utf8'),
);
const T0 = Date.parse('2026-11-26T04:00:00Z'); // 20:00 PT: evening
const iso = (ms: number) => new Date(ms).toISOString();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eta-fit-'));
});
const put = (f: string, rows: object[]) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, f), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
// a small deterministic wobble, so a fit has residuals without a random draw
const wob = (i: number) => Math.sin(i * 12.9898) * 0.05;

describe('fitGroup', () => {
  it('recovers the baseline and multipliers it was built from, the same numbers every run', () => {
    const rows = Array.from({ length: 200 }, (_, i) => {
      const f = { first: +(i % 7 === 0), otherSuite: i % 3, lpm: 0 };
      return { f, y: Math.log(10) + Math.log(3) * f.first + Math.log(2) * f.otherSuite + wob(i) };
    });
    const a = fitGroup(rows, ['first', 'otherSuite', 'lpm'])!;
    expect(a.baselineSec).toBeCloseTo(10, 0);
    expect(a.mult.first!.x).toBeCloseTo(3, 1);
    expect(a.mult.otherSuite!.x).toBeCloseTo(2, 1);
    expect(a.mult.first!.lo).toBeLessThanOrEqual(a.mult.first!.x);
    expect(a.mult.first!.hi).toBeGreaterThanOrEqual(a.mult.first!.x);
    expect(a.dropped).toEqual(['lpm']); // no variance: not fitted
    expect(a.band.lo).toBeLessThan(1);
    expect(a.band.hi).toBeGreaterThan(1);
    expect(a.r2Heldout).toBeGreaterThan(0.9);
    expect(fitGroup(rows, ['first', 'otherSuite', 'lpm'])).toEqual(a);
    expect(fitGroup(rows.slice(0, 1), ['first'])).toBeNull();
  });
});

// four hours of 15 s samples with lane-b running a suite throughout, and lane-a's lint runs every 4 minutes
function history(o: { gapAt?: number; jobs?: object[] } = {}) {
  const samples = [];
  for (let t = T0 - 600_000; t < T0 + 4 * 3_600_000; t += 15_000) {
    if (o.gapAt !== undefined && t > o.gapAt && t < o.gapAt + 400_000) continue;
    samples.push({
      t: iso(t),
      sessions: [
        { name: 'lane-a', branch: 'lane-a', heavy: 'lint' },
        { name: 'lane-b', branch: 'lane-b', heavy: 'test+ui' },
      ],
    });
  }
  put('samples-2026-11-26.jsonl', samples);
  const jobs =
    o.jobs ??
    Array.from({ length: 50 }, (_, i) => {
      const end = T0 + (i + 1) * 240_000;
      return {
        kind: 'job',
        t: iso(end),
        branch: 'lane-a',
        class: 'lint',
        label: 'lint',
        cmd: 'pnpm lint',
        exit: 0,
        wallSec: 20 + wob(i),
      };
    });
  put('events-2026-11-26.jsonl', jobs);
}

describe('fitRows', () => {
  it("takes features as at the job's start: other lanes' kinds from the sample, the own lane left out", () => {
    history();
    const h = readHistory(dir, T0, T0 + 5 * 3_600_000, []);
    const { rows, skipped } = fitRows(h, T0, T0 + 5 * 3_600_000);
    expect(skipped).toBe(0);
    expect(rows).toHaveLength(50);
    expect(rows[0]!.f).toMatchObject({
      first: 1,
      otherSuite: 1,
      otherUi: 1,
      otherLight: 0,
      daytime: 0,
      lpm: 0,
    });
    expect(rows[1]!.f).toMatchObject({ first: 0, stale: 0 });
  });

  it('leaves out failed, load-test and guard runs, jobs with no sample, and jobs across a sampler gap', () => {
    const j = (end: number, o: object = {}) => ({
      kind: 'job',
      t: iso(end),
      branch: 'lane-a',
      class: 'lint',
      label: 'lint',
      cmd: 'pnpm lint',
      exit: 0,
      wallSec: 20,
      ...o,
    });
    const gapAt = T0 + 3_600_000;
    history({
      gapAt,
      jobs: [
        j(T0 + 60_000),
        j(T0 + 120_000, { exit: 1 }),
        j(T0 + 180_000, { loadTest: true }),
        j(T0 + 240_000, { guard: true }),
        j(gapAt + 100_000, { wallSec: 200 }), // spans the gap
        j(T0 + 6 * 3_600_000), // after the samples end: no sample
        j(T0 + 7_200_000),
      ],
    });
    const { rows, skipped } = fitRows(
      readHistory(dir, T0, T0 + 8 * 3_600_000, []),
      T0,
      T0 + 8 * 3_600_000,
    );
    expect(rows.map((r) => r.at)).toEqual([T0 + 40_000, T0 + 7_180_000]);
    expect(skipped).toBe(2);
  });

  it('a main merge between two runs makes the second stale; a failed run still counts as the previous run', () => {
    const j = (end: number, o: object = {}) => ({
      kind: 'job',
      t: iso(end),
      branch: 'lane-a',
      class: 'lint',
      label: 'lint',
      cmd: 'pnpm lint',
      exit: 0,
      wallSec: 20,
      ...o,
    });
    history({ jobs: [j(T0 + 60_000, { exit: 1 }), j(T0 + 600_000), j(T0 + 1_200_000)] });
    const { rows } = fitRows(
      readHistory(dir, T0, T0 + 5 * 3_600_000, [T0 + 900_000]),
      T0,
      T0 + 5 * 3_600_000,
    );
    expect(rows.map((r) => [r.f.first, r.f.stale])).toEqual([
      [0, 0],
      [0, 1],
    ]);
  });
});

describe('refit and the file', () => {
  it('refits a class with enough rows, keeps the rest, and writes a file the loader accepts', () => {
    history();
    const h = readHistory(dir, T0, T0 + 5 * 3_600_000, []);
    const { rows, skipped } = fitRows(h, T0, T0 + 5 * 3_600_000);
    const now = Date.parse('2026-11-27T00:00:00Z');
    const r = refit(shipped, rows, T0, T0 + 5 * 3_600_000, now, skipped);
    expect(r.model.classes.LINT!.fit).toMatchObject({ date: '2026-11-27', n: 50 });
    expect(r.model.classes.LINT!.baselineSec).not.toBe(shipped.classes.LINT!.baselineSec);
    expect(r.model.classes.TC).toEqual(shipped.classes.TC); // no rows: kept
    expect(r.lines.join('\n')).toContain(
      `typecheck: kept (0 rows, under 40), fit ${shipped.classes.TC!.fit.date}`,
    );
    expect(MIN_ROWS).toBe(40);
    const p = join(dir, 'eta-model.json');
    writeModel(p, r.model);
    expect(parseModel(JSON.parse(readFileSync(p, 'utf8'))).problems).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});

describe('errorReport', () => {
  const row = (o: object) =>
    toRow({
      kind: 'job',
      t: iso(T0),
      branch: 'a',
      class: 'lint',
      label: 'lint',
      cmd: 'pnpm lint',
      exit: 0,
      wallSec: 10,
      ...o,
    })!;
  const eta = (sec: number) => ({
    v: 1,
    group: 'LINT',
    sec,
    lo: sec / 2,
    hi: sec * 2,
    applied: {},
    model: '2026-11-18',
  });

  it('scores logged estimates per class and model; nulls counted apart; failed and unlogged runs left out', () => {
    const rows: Row[] = [
      row({ eta: eta(10) }),
      row({ eta: eta(5) }), // actual 10: x2, on the band's edge
      row({ eta: eta(40) }), // x4: outside
      row({ eta: null }),
      row({ eta: eta(10), exit: 1 }),
      row({}),
      row({ eta: eta(10), t: iso(T0 - 10 * 86_400_000) }),
    ];
    const r = errorReport(rows, T0 - 86_400_000);
    expect(r).toEqual([
      { group: 'LINT', model: '?', n: 0, nulls: 1, medianX: NaN, bias: NaN, covered: NaN },
      { group: 'LINT', model: '2026-11-18', n: 3, nulls: 0, medianX: 2, bias: 1, covered: 0.67 },
    ]);
    const s = formatError(r, 7);
    expect(s).toMatch(/lint +fit 2026-11-18 {2}n 3 · median error x2 · bias x1 · in band 67%/);
    expect(s).toMatch(/lint +1 lookups gave no estimate/);
    expect(formatError([], 7)).toMatch(/no job with an estimate/);
  });
});
