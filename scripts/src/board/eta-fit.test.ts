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
import type { FitRow } from './eta-fit.ts';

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
    expect(r.model.classes.LINT!.fit).toMatchObject({ date: '2026-11-26', n: 50 }); // the PT day of 00:00Z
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

// ---- review round 1: the previous run as live sees it, and the rest of the row rules

const job = (end: number, o: object = {}) => ({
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
const rowsOf = (jobs: object[], o: { from?: number; to?: number; extra?: () => void } = {}) => {
  history({ jobs });
  o.extra?.();
  const from = o.from ?? T0;
  const to = o.to ?? T0 + 5 * 3_600_000;
  return fitRows(readHistory(dir, from, to, []), from, to);
};

describe('fitRows: the previous run', () => {
  it("a gate's parallel steps are each other's siblings, not previous runs: both start first", () => {
    const fast = (end: number, pkg: string, wall: number) =>
      job(end, { class: 'gate-test-fast', label: `test-fast:${pkg}`, cmd: 'x', wallSec: wall });
    const { rows } = rowsOf([
      fast(T0 + 100_000, 'cdk', 60), // starts T0+40s
      fast(T0 + 140_000, 'lambdas', 100), // starts T0+40s too, ends later
      fast(T0 + 600_000, 'app', 60), // starts after both ended
    ]);
    expect(rows.map((r) => [r.f.first, r.f.stale])).toEqual([
      [1, 0],
      [1, 0],
      [0, 0],
    ]);
  });

  it('a last run over 7 days back is a first run, as live reads it; a warm job counts for typecheck', () => {
    // 7.1 days back is inside the refit's read (from minus 8 days) but past the 7-day limit
    const old = T0 - 7.1 * 86_400_000 + 60_000;
    put('events-2026-11-19.jsonl', [job(old)]);
    const tc = (end: number) =>
      job(end, { class: 'typecheck', label: 'typecheck', cmd: 'pnpm typecheck', wallSec: 5 });
    const { rows } = rowsOf([
      job(T0 + 60_000), // lint: its last run is 7.1 days back
      job(T0 + 120_000, { class: 'warm', label: 'warm', cmd: 'warm' }),
      tc(T0 + 600_000), // typecheck after a warm: not first
    ]);
    expect(rows.map((r) => [r.g, r.f.first])).toEqual([
      ['LINT', 1],
      ['TC', 0],
    ]);
  });

  it('a test file takes its last ended run of the same command within 24 h', () => {
    const f = (end: number, wall: number, cmd = 'pnpm exec vitest run a.test.ts') =>
      job(end, { class: 'test-file', label: 'test-file', cmd, wallSec: wall });
    const { rows } = rowsOf([
      f(T0 + 60_000, 7),
      f(T0 + 200_000, 9, 'pnpm exec vitest run b.test.ts'),
      f(T0 + 400_000, 11),
    ]);
    expect(rows.map((r) => r.prevCmd)).toEqual([null, null, 7]);
  });
});

describe('fitRows: the window, the sample match, gaps and power', () => {
  it('[from, to) by start; a sample up to 120 s before or 60 s after the start', () => {
    const { rows } = rowsOf([job(T0 + 20_000), job(T0 + 3_600_000 + 20_000)], {
      to: T0 + 3_600_000,
    });
    expect(rows.map((r) => r.at)).toEqual([T0]); // T0 itself is in; one starting at `to` is out
    // samples every 15 s but none from T0+1h to T0+1h+3min: a start 2 min into the hole has none in 120 s
    history({ gapAt: T0 + 3_600_000 - 15_000, jobs: [] });
    const h = readHistory(dir, T0, T0 + 5 * 3_600_000, []);
    const at = (start: number) => toRow(job(start + 20_000))!;
    const r = fitRows(
      { ...h, rows: [at(T0 + 3_600_000 + 100_000), at(T0 + 3_600_000 + 150_000)] },
      T0,
      T0 + 5 * 3_600_000,
    );
    expect(r.skipped).toBeGreaterThan(0);
  });

  it("its own session's slots are never others, by pid too; a job with no lane never reads as first", () => {
    const pidOf = (pid: number) => () => {
      const f = join(dir, 'samples-2026-11-26.jsonl');
      const lines = readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      for (const l of lines) l.sessions[1].pid = pid; // lane-b's session is the job's owner
      writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    };
    expect(
      rowsOf([job(T0 + 60_000, { pid: 42 })], { extra: pidOf(42) }).rows[0]!.f.otherSuite,
    ).toBe(0);
    expect(rowsOf([job(T0 + 60_000, { pid: 42 })], { extra: pidOf(7) }).rows[0]!.f.otherSuite).toBe(
      1,
    );
    const { rows } = rowsOf([job(T0 + 60_000, { branch: '' }), job(T0 + 600_000, { branch: '' })]);
    // nor a previous command: live reads no history for it
    const f = (end: number) =>
      job(end, { branch: '', class: 'test-file', label: 'test-file', cmd: 'vitest a', wallSec: 5 });
    expect(rowsOf([f(T0 + 60_000), f(T0 + 600_000)]).rows.map((r) => r.prevCmd)).toEqual([
      null,
      null,
    ]);
    expect(rows.map((r) => [r.f.first, r.f.stale])).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  it("a tick's own gapSec over 3 min inside a job leaves it out", () => {
    const { rows, skipped } = rowsOf([job(T0 + 60_000, { wallSec: 50 })], {
      extra: () => {
        const f = join(dir, 'samples-2026-11-26.jsonl');
        const lines = readFileSync(f, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        const k = lines.findIndex((l) => Date.parse(l.t) > T0 + 30_000);
        lines[k].gapSec = 200;
        writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      },
    });
    expect([rows.length, skipped]).toEqual([0, 1]);
  });

  it('Low Power Mode from a mac-load row within 150 s of the start; none is unknown, read as off', () => {
    const { rows } = rowsOf([job(T0 + 60_000), job(T0 + 3_600_000)], {
      extra: () =>
        put('mac-load-2026-11-26.jsonl', [{ t: iso(T0 + 100_000), power: { lowPowerMode: true } }]),
    });
    expect(rows.map((r) => r.f.lpm)).toEqual([1, 0]);
  });
});

// rows built directly: a feature set (all off by default) and a wall time
const fr = (
  g: FitRow['g'],
  wall: number,
  f: Record<string, number> = {},
  prevCmd: number | null = null,
): FitRow => ({
  g,
  f: {
    first: 0,
    stale: 0,
    otherSuite: 0,
    otherUi: 0,
    otherLight: 0,
    daytime: 0,
    lpm: 0,
    inGate: 0,
    ...f,
  },
  wall,
  prevCmd,
  at: T0,
});
const NOW_R = Date.parse('2026-11-27T20:00:00Z');

describe('refit: each class', () => {
  it('typecheck: the fit plus its mixture, medians by state, the no-op share and the tail', () => {
    const rows = Array.from({ length: 60 }, (_, i) =>
      i % 3 === 0
        ? fr('TC', 30 * (1 + wob(i)), { first: 1 })
        : i % 3 === 1
          ? fr('TC', 10 * (1 + wob(i)), { stale: 1, otherSuite: i % 2 })
          : fr('TC', i % 6 === 2 ? 1 : 4 * (1 + wob(i)), { otherSuite: i % 2 }),
    );
    const r = refit(shipped, rows, T0, T0 + 1, NOW_R, 0);
    const m = r.model.classes.TC!.mixture!;
    expect(m.firstSec).toBeCloseTo(30, 0);
    expect(m.mainMovedSec).toBeCloseTo(10, 0);
    expect(m.warmSec).toBeGreaterThan(1);
    expect(m.noopShare).toBeCloseTo(10 / 60, 2);
    expect(m.noopUnderSec).toBe(shipped.classes.TC!.mixture!.noopUnderSec);
    expect(m.tailLoSec).toBeLessThanOrEqual(m.tailHiSec);
    expect(r.model.classes.TC!.fit).toMatchObject({ n: 60, date: '2026-11-27' });
  });

  it('test-file: the ratio fit on rows with an earlier run, the median and band from the rest', () => {
    const withPrev = Array.from({ length: 45 }, (_, i) =>
      fr('FILE', 12 * (1 + wob(i)), { otherSuite: i % 2 }, 10),
    );
    const noPrev = Array.from({ length: 12 }, (_, i) => fr('FILE', 2 + i));
    const c = refit(shipped, [...withPrev, ...noPrev], T0, T0 + 1, NOW_R, 0).model.classes.FILE!;
    expect(c.fit.n).toBe(57);
    expect(c.medianSec).toBe(7.5);
    expect(c.bandNoPrev!.lo).toBeLessThan(1);
    expect(c.bandNoPrev!.hi).toBeGreaterThan(1);
    expect(c.baselineSec).toBeGreaterThan(1); // walls about 1.2 × the earlier run
    // 39 rows with an earlier run: kept, however many without
    const thin = refit(shipped, [...withPrev.slice(0, 39), ...noPrev], T0, T0 + 1, NOW_R, 0);
    expect(thin.model.classes.FILE).toEqual(shipped.classes.FILE);
    expect(thin.lines.join('\n')).toMatch(
      /test-file: kept \(39 rows with an earlier run, under 40\)/,
    );
  });

  it('39 rows keep the entry, 40 refit it; a constant class fits to x1', () => {
    const lint = (n: number) =>
      Array.from({ length: n }, (_, i) => fr('LINT', 10 * (1 + wob(i)), { stale: i % 2 }));
    expect(refit(shipped, lint(39), T0, T0 + 1, NOW_R, 0).model.classes.LINT).toEqual(
      shipped.classes.LINT,
    );
    expect(refit(shipped, lint(40), T0, T0 + 1, NOW_R, 0).model.classes.LINT!.fit.n).toBe(40);
    // a constant class still fits: x1 band, every multiplier dropped (no variance), and the loader accepts it
    const flat = Array.from({ length: 50 }, () => fr('LINT', 10));
    const r = refit(shipped, flat, T0, T0 + 1, NOW_R, 0);
    expect(r.model.classes.LINT).toMatchObject({
      baselineSec: 10,
      band: { lo: 1, hi: 1 },
      mult: {},
    });
    expect(parseModel(JSON.parse(JSON.stringify(r.model))).problems).toEqual([]);
  });

  it('never writes a model the loader would refuse, and leaves no temp file', () => {
    const p = join(dir, 'eta-model.json');
    writeFileSync(p, '{"old":true}\n');
    const bad = {
      ...shipped,
      classes: { LINT: { ...shipped.classes.LINT!, r2Heldout: NaN } },
    } as Model;
    expect(() => writeModel(p, bad)).toThrow(/not written, the loader would refuse it/);
    expect(readFileSync(p, 'utf8')).toBe('{"old":true}\n');
    expect(() => writeModel(join(dir, 'no-such-dir', 'm.json'), shipped)).toThrow();
    // the tmp is written, then the rename fails (the target is a directory): the tmp still goes
    mkdirSync(join(dir, 'a-dir'));
    expect(() => writeModel(join(dir, 'a-dir'), shipped)).toThrow();
    expect(readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});
