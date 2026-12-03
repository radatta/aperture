// The ETA model's refit and its error report (docs/ops/BOARD-ETA.md → Refit, Error). The refit reproduces the 11-18
// fit (perf-factors predictor.py, spec B): exit-0 jobs, at-start features, OLS on log wall time, the 80% band from
// the pooled held-out errors of 20 seeded 80/20 splits. Statistics are PR 253's (usage/stats.ts, usage/fit.ts),
// reused unchanged; the intervals are a seeded pairs bootstrap, as `ols` returns no inverse for HC1 (Q10).
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { median, ols, quantile } from '../usage/stats.ts';
import { rng } from '../usage/fit.ts';
import { errStat } from '../usage/estimate.ts';
import {
  countOthers,
  cut,
  features,
  fmtSec,
  groupOf,
  parseModel,
  WORD_OF,
  type Band,
  type ClassModel,
  type Ctx,
  type Group,
  type Mixture,
  type Model,
  type Mult,
} from './eta.ts';
import { countsAs, FIRST_DAYS, toRow, type Row } from './eta-read.ts';

// Which multipliers each class fits, as predictor.py's pf() (post-214 is in the baseline: the era is current).
const COMMON = ['first', 'stale', 'otherSuite', 'otherUi', 'otherLight', 'daytime', 'lpm'];
export const CLASS_MULTS: Record<Group, string[]> = {
  TC: [...COMMON, 'inGate'],
  LINT: [...COMMON, 'inGate'],
  SUITE: COMMON,
  FAST: [...COMMON, 'pkgApp', 'pkgExtension', 'pkgLambdas', 'pkgCdk', 'pkgShared'],
  GATE: [...COMMON, 'wide'],
  UI: [...COMMON, 'deployed', 'delta'],
  FILE: ['otherSuite', 'otherUi', 'otherLight', 'lpm'], // on log(wall / the last same command's wall)
};
export const MIN_ROWS = 40; // a class with fewer keeps its old entry
const SPLITS = 20;
const BOOT = 200;

// ---- history

function readJsonlFiles(dir: string, re: RegExp, from: number, to: number): unknown[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => re.test(f));
  } catch {
    return [];
  }
  const day = (f: string) => Date.parse(/\d{4}-\d{2}-\d{2}/.exec(f)![0] + 'T00:00:00Z');
  return files
    .filter((f) => day(f) >= from - 86_400_000 && day(f) <= to)
    .sort()
    .flatMap((f) =>
      readFileSync(join(dir, f), 'utf8')
        .split('\n')
        .flatMap((l) => {
          if (!l) return [];
          try {
            return [JSON.parse(l) as unknown];
          } catch {
            return [];
          }
        }),
    );
}

export interface Sample {
  t: number;
  heavy: { lane: string; name: string; pid: number | null; h: string }[];
  gapSec?: number; // the sampler's own note of a pause before this tick
}
export interface History {
  rows: Row[]; // job rows, by start
  samples: Sample[]; // by time
  power: { t: number; lpm: boolean | null }[]; // mac-load rows, by time
  merges: number[]; // main's first-parent commit times, ascending (ms)
}

const LOOKBACK = 7 * 86_400_000; // for a row's previous runs

export function readHistory(
  historyDir: string,
  from: number,
  to: number,
  merges: number[],
): History {
  const rows = readJsonlFiles(historyDir, /^events-\d{4}-\d{2}-\d{2}\.jsonl$/, from - LOOKBACK, to)
    .flatMap((e) => toRow(e) ?? [])
    .sort((a, b) => a.start - b.start);
  const samples = readJsonlFiles(historyDir, /^samples-\d{4}-\d{2}-\d{2}\.jsonl$/, from, to)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- board files are checked field by field
    .flatMap((s: any) => {
      const t = Date.parse(s?.t);
      if (!Number.isFinite(t)) return [];
      const sessions: Record<string, unknown>[] = Array.isArray(s.sessions) ? s.sessions : [];
      const heavy = sessions.flatMap((x) =>
        typeof x?.heavy === 'string' && x.heavy
          ? [
              {
                lane: String(x.branch || x.name || ''),
                name: String(x.name || ''),
                pid: Number.isInteger(x.pid) ? (x.pid as number) : null,
                h: x.heavy,
              },
            ]
          : [],
      );
      return [{ t, heavy, ...(typeof s.gapSec === 'number' && { gapSec: s.gapSec }) }];
    })
    .sort((a, b) => a.t - b.t);
  const power = readJsonlFiles(historyDir, /^mac-load-\d{4}-\d{2}-\d{2}\.jsonl$/, from, to)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- board files are checked field by field
    .flatMap((r: any) => {
      const t = Date.parse(r?.t);
      if (!Number.isFinite(t) || !r.power) return [];
      const lpm = r.power.lowPowerMode;
      return [{ t, lpm: typeof lpm === 'boolean' ? lpm : null }];
    })
    .sort((a, b) => a.t - b.t);
  return { rows, samples, power, merges };
}

// The last index with xs[i] ≤ x, or -1.
function floorIdx(xs: number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= x) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

const GAP_MS = 180_000;
export interface FitRow {
  g: Group;
  f: Record<string, number>;
  wall: number;
  prevCmd: number | null;
  at: number;
}

// Each exit-0 job in [from, to) as the features it started with: one Ctx through eta.ts's features(), as live (I7).
// Left out, and counted: no sample within 120 s before (or 60 s after) its start, or a sampler gap over 3 min in its
// span (the box paused or the lid closed: its time isn't the job's).
export function fitRows(h: History, from: number, to: number): { rows: FitRow[]; skipped: number } {
  const st = h.samples.map((s) => s.t);
  const gaps: [number, number][] = [];
  for (let k = 1; k < st.length; k++)
    if (st[k]! - st[k - 1]! > GAP_MS || (h.samples[k]!.gapSec ?? 0) * 1000 > GAP_MS)
      gaps.push([st[k - 1]!, st[k]!]);
  const pt = h.power.map((p) => p.t);
  const out: FitRow[] = [];
  let skipped = 0;
  // Every run's end by lane|group (a warm job counts for TC and LINT; failed runs count too, as join.py) and by
  // lane|command, sorted: a row's previous run is the latest that ended by its start, as live sees it (laneHistory),
  // never a sibling still running (a gate's parallel steps).
  const ends = new Map<string, number[]>();
  const cmdEnds = new Map<string, { end: number; wall: number }[]>();
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
    const a = m.get(k);
    if (a) a.push(v);
    else m.set(k, [v]);
  };
  for (const r of h.rows) {
    for (const gg of new Set([groupOf(r), 'TC', 'LINT'] as (Group | null)[]))
      if (gg && countsAs(r, gg)) push(ends, `${r.lane}|${gg}`, r.t);
    if (r.class === 'test-file' && r.wallSec > 0)
      push(cmdEnds, `${r.lane}|${cut(r.cmd)}`, { end: r.t, wall: r.wallSec });
  }
  for (const v of ends.values()) v.sort((a, b) => a - b);
  for (const v of cmdEnds.values()) v.sort((a, b) => a.end - b.end);
  for (const r of h.rows) {
    const g = groupOf(r);
    if (!g || r.start < from || r.start >= to) continue;
    const es = ends.get(`${r.lane}|${g}`) ?? [];
    const ei = floorIdx(es, r.start);
    // live reads exactly FIRST_DAYS back (laneHistory): an older last run is a first run there, so here too
    const prevEnd = ei >= 0 && r.start - es[ei]! <= FIRST_DAYS * 86_400_000 ? es[ei] : undefined;
    const cs = cmdEnds.get(`${r.lane}|${cut(r.cmd)}`) ?? [];
    const ci = floorIdx(
      cs.map((c) => c.end),
      r.start,
    );
    const pc = ci >= 0 ? cs[ci] : undefined;
    if (r.exit !== 0 || r.wallSec <= 0 || r.loadTest || r.guard) continue;
    const i = floorIdx(st, r.start);
    let smp = i >= 0 && r.start - st[i]! <= 120_000 ? h.samples[i] : undefined;
    if (!smp && i + 1 < st.length && st[i + 1]! - r.start <= 60_000) smp = h.samples[i + 1];
    if (!smp) {
      skipped++;
      continue;
    }
    // a sampler gap (over 3 min between ticks, or a tick's own gapSec) overlapping the job's span, as join.py
    const gap = gaps.some(([ga, gb]) => ga < r.t && gb > r.start);
    if (gap) {
      skipped++;
      continue;
    }
    const others = countOthers(
      smp.heavy
        // its own session left out by lane, name or pid, as live skips its own slots (eta-read.ts liveOthers)
        .filter((x) => x.lane !== r.lane && x.name !== r.lane && !(r.pid && x.pid === r.pid))
        .flatMap((x) => x.h.split('+')),
    );
    const p = floorIdx(pt, r.start + 150_000);
    let lpm: boolean | null = null;
    for (const k of [p, p - 1])
      if (k >= 0 && Math.abs(pt[k]! - r.start) <= 150_000) {
        lpm = h.power[k]!.lpm;
        break;
      }
    const m = floorIdx(h.merges, r.start);
    const ctx: Ctx = {
      now: r.start,
      job: r,
      inGate: r.class.startsWith('gate-'),
      noLane: r.lane === '?', // no branch or name logged: live would find no lane either
      others,
      prev: prevEnd !== undefined ? { end: prevEnd } : null,
      mainAt: m >= 0 ? h.merges[m]! : 0,
      lpm,
      // no lane: live reads no history, so no previous command either
      prevCmdSec:
        r.lane !== '?' && pc && r.start - pc.end <= 86_400_000 && pc.wall > 0 ? pc.wall : null,
    };
    out.push({ g, f: features(g, ctx).f, wall: r.wallSec, prevCmd: ctx.prevCmdSec, at: r.start });
  }
  return { rows: out, skipped };
}

// ---- the fit

export interface GroupFit {
  n: number;
  baselineSec: number;
  mult: Record<string, Mult>;
  band: Band;
  r2: number;
  r2Heldout: number;
  splitsSkipped: number;
  dropped: string[]; // columns with no variance: not fitted, not applied
}

const shuffle = (n: number, r: () => number) => {
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  return idx;
};
const sd = (xs: number[]) => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length);
};
const dot = (row: number[], b: number[]) => row.reduce((s, x, j) => s + x * b[j]!, 0);

// OLS of y (a log time) on the named features, with an intercept. Deterministic: the splits and the bootstrap draw
// from fixed seeds, so the same rows give the same numbers (I6).
export function fitGroup(
  rows: { f: Record<string, number>; y: number }[],
  names: string[],
): GroupFit | null {
  const keep = names.filter((n) => sd(rows.map((r) => r.f[n] ?? 0)) > 0);
  const X = rows.map((r) => [1, ...keep.map((n) => r.f[n] ?? 0)]);
  const y = rows.map((r) => r.y);
  const full = ols(X, y);
  if (!full) return null;
  const n = rows.length;
  const pe: number[] = [];
  const hos: number[] = [];
  let splitsSkipped = 0;
  for (let s = 0; s < SPLITS; s++) {
    const idx = shuffle(n, rng(s + 1));
    const cutAt = Math.floor(n * 0.8);
    const tr = idx.slice(0, cutAt);
    const te = idx.slice(cutAt);
    const b = ols(
      tr.map((i) => X[i]!),
      tr.map((i) => y[i]!),
    );
    if (!b || !te.length) {
      splitsSkipped++;
      continue;
    }
    const e = te.map((i) => y[i]! - dot(X[i]!, b.coef));
    pe.push(...e);
    const my = te.reduce((a, i) => a + y[i]!, 0) / te.length;
    const ss = te.reduce((a, i) => a + (y[i]! - my) ** 2, 0);
    if (ss > 0) hos.push(1 - e.reduce((a, x) => a + x * x, 0) / ss);
  }
  if (!pe.length) return null;
  const boot: number[][] = keep.map(() => []);
  const r = rng(9001);
  for (let k = 0; k < BOOT; k++) {
    const pick = Array.from({ length: n }, () => Math.floor(r() * n));
    const b = ols(
      pick.map((i) => X[i]!),
      pick.map((i) => y[i]!),
    );
    if (b) keep.forEach((_, j) => boot[j]!.push(b.coef[j + 1]!));
  }
  const mult: Record<string, Mult> = {};
  keep.forEach((name, j) => {
    const c = full.coef[j + 1]!;
    const bs = boot[j]!;
    mult[name] = {
      x: r3(Math.exp(c)),
      lo: r3(Math.exp(bs.length ? quantile(bs, 0.025) : c)),
      hi: r3(Math.exp(bs.length ? quantile(bs, 0.975) : c)),
    };
  });
  return {
    n,
    baselineSec: r3(Math.exp(full.coef[0]!)),
    mult,
    band: { lo: r3(Math.exp(quantile(pe, 0.1))), hi: r3(Math.exp(quantile(pe, 0.9))) },
    r2: r2d(full.r2),
    r2Heldout: r2d(hos.length ? median(hos) : NaN),
    splitsSkipped,
    dropped: names.filter((x) => !keep.includes(x)),
  };
}
const r2d = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Number(x.toPrecision(3)); // significant digits: a small factor never rounds to 0

// The typecheck mixture from its rows: medians by state, the no-op share, the tail. A state with no rows keeps the
// old value.
function mixtureOf(rows: FitRow[], old: Mixture | undefined): Mixture | undefined {
  if (!old) return undefined;
  const w = (p: (r: FitRow) => boolean, d: number) => {
    const xs = rows.filter(p).map((r) => r.wall);
    return xs.length ? r3(median(xs)) : d;
  };
  const all = rows.map((r) => r.wall);
  return {
    firstSec: w((r) => r.f.first === 1, old.firstSec),
    mainMovedSec: w((r) => r.f.stale === 1, old.mainMovedSec),
    warmSec: w((r) => !r.f.first && !r.f.stale, old.warmSec),
    noopShare: all.length
      ? r2d(all.filter((x) => x < old.noopUnderSec).length / all.length)
      : old.noopShare,
    noopUnderSec: old.noopUnderSec,
    tailLoSec: all.length ? r3(quantile(all, 0.9)) : old.tailLoSec,
    tailHiSec: all.length ? r3(quantile(all, 0.97)) : old.tailHiSec,
  };
}

export interface Refit {
  model: Model;
  lines: string[];
}
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
// The fit's day as the maintainer reads it: Pacific, as the daytime multiplier (eta.ts ptHour).
const ptDay = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(ms));

// A new model from the rows: each class with at least MIN_ROWS rows refitted, the rest kept as they were.
export function refit(
  old: Model,
  rows: FitRow[],
  from: number,
  to: number,
  now: number,
  skipped: number,
): Refit {
  const classes: Model['classes'] = {};
  const lines = [
    `refit ${iso(from)} → ${iso(to)}: ${rows.length} jobs (${skipped} left out: no sample, or a sampler gap)`,
  ];
  const date = ptDay(now);
  for (const g of Object.keys(CLASS_MULTS) as Group[]) {
    const prev = old.classes[g];
    const rs = rows.filter((r) => r.g === g);
    const w = WORD_OF[g];
    const keep = (why: string) => {
      if (prev) classes[g] = prev;
      lines.push(`  ${w}: kept (${why})${prev ? `, fit ${prev.fit.date}` : ', no entry'}`);
    };
    if (rs.length < MIN_ROWS) {
      keep(`${rs.length} rows, under ${MIN_ROWS}`);
      continue;
    }
    const fit: ClassModel['fit'] = {
      date,
      from: iso(from),
      to: iso(to),
      n: rs.length,
      source: 'pnpm board eta-refit',
    };
    let gf: GroupFit | null;
    let extra: Partial<ClassModel> = {};
    if (g === 'FILE') {
      const withPrev = rs.filter((r) => r.prevCmd);
      const noPrev = rs.filter((r) => !r.prevCmd).map((r) => r.wall);
      if (withPrev.length < MIN_ROWS) {
        keep(`${withPrev.length} rows with an earlier run, under ${MIN_ROWS}`);
        continue;
      }
      gf = fitGroup(
        withPrev.map((r) => ({ f: r.f, y: Math.log(r.wall / r.prevCmd!) })),
        CLASS_MULTS.FILE,
      );
      const med =
        noPrev.length >= 10 ? median(noPrev) : (prev?.medianSec ?? median(rs.map((r) => r.wall)));
      const lr = noPrev.map((x) => Math.log(x / med));
      extra = {
        medianSec: r3(med),
        bandNoPrev:
          noPrev.length >= 10
            ? { lo: r3(Math.exp(quantile(lr, 0.1))), hi: r3(Math.exp(quantile(lr, 0.9))) }
            : (prev?.bandNoPrev ?? { lo: 0.16, hi: 7.61 }),
      };
    } else
      gf = fitGroup(
        rs.map((r) => ({ f: r.f, y: Math.log(r.wall) })),
        CLASS_MULTS[g],
      );
    if (!gf) {
      keep('singular fit');
      continue;
    }
    if (!Number.isFinite(gf.r2Heldout)) {
      keep('no held-out R²: no split had variance');
      continue;
    }
    const mixture = g === 'TC' ? mixtureOf(rs, prev?.mixture) : undefined;
    classes[g] = {
      fit,
      baselineSec: gf.baselineSec,
      band: gf.band,
      r2Heldout: gf.r2Heldout,
      mult: gf.mult,
      ...(mixture && { mixture }),
      ...extra,
    };
    const was = prev ? `${fmtSec(prev.baselineSec)} x${prev.band.lo}–x${prev.band.hi}` : 'none';
    lines.push(
      `  ${w}: n ${gf.n}, baseline ${g === 'FILE' ? `x${gf.baselineSec} the last run` : fmtSec(gf.baselineSec)}, band x${gf.band.lo}–x${gf.band.hi}, held-out R² ${gf.r2Heldout} (was ${was})` +
        (gf.dropped.length ? ` · not fitted (no variance): ${gf.dropped.join(', ')}` : '') +
        (gf.splitsSkipped ? ` · ${gf.splitsSkipped} singular splits skipped` : ''),
    );
    for (const [k, m] of Object.entries(gf.mult)) {
      const o = prev?.mult[k];
      lines.push(
        `      ${k.padEnd(13)} x${m.x} [${m.lo}–${m.hi}]${o ? ` (was x${o.x})` : ' (new)'}`,
      );
    }
    for (const k of Object.keys(prev?.mult ?? {}))
      if (!(k in gf.mult)) lines.push(`      ${k.padEnd(13)} dropped (was x${prev!.mult[k]!.x})`);
  }
  return { model: { v: 1, refit: old.refit, classes }, lines };
}

// tmp + rename in the same directory: a reader sees the old file or the new one, whole (O5). Objects only, so
// prettier leaves it as written (U7). A model the loader would refuse is never written: every lookup would go null.
export function writeModel(path: string, m: Model): void {
  const text = JSON.stringify(m, null, 2) + '\n';
  const { problems } = parseModel(JSON.parse(text));
  if (problems.length)
    throw new Error(
      `eta-refit: not written, the loader would refuse it:\n  ${problems.join('\n  ')}`,
    );
  const tmp = join(dirname(path), `.eta-model.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ---- est vs actual

export interface ErrRow {
  group: string;
  model: string;
  n: number; // rows with an estimate
  nulls: number; // tried, no estimate
  medianX: number; // median |actual / est| as a factor
  bias: number; // median actual / est
  covered: number; // share inside lo–hi (the band claims 80%)
}

// Per group and model date, over finished exit-0 jobs that carry the `eta` key; failed, guard and load-test runs
// are left out. A null eta is a lookup that was tried and gave nothing: counted, never inside the band.
export function errorReport(rows: Row[], from: number): ErrRow[] {
  type Acc = {
    est: number[];
    act: number[];
    lo: number[];
    hi: number[];
    nulls: number;
    g: string;
    m: string;
  };
  const by = new Map<string, Acc>();
  const acc = (g: string, m: string): Acc => {
    const k = `${g}|${m}`;
    let b = by.get(k);
    if (!b) by.set(k, (b = { est: [], act: [], lo: [], hi: [], nulls: 0, g, m }));
    return b;
  };
  for (const r of rows) {
    if (r.t < from || !('eta' in r) || r.exit !== 0 || r.loadTest || r.guard || r.wallSec <= 0)
      continue;
    const e = r.eta as {
      sec?: unknown;
      lo: number;
      hi: number;
      group?: unknown;
      model?: unknown;
    } | null;
    if (e === null) {
      acc(groupOf(r) ?? '?', '?').nulls++;
      continue;
    }
    if (typeof e?.sec !== 'number' || e.sec <= 0 || typeof e.group !== 'string') continue;
    const sec = e.sec;
    const b = acc(e.group, String(e.model));
    b.est.push(sec);
    b.act.push(r.wallSec);
    b.lo.push(e.lo);
    b.hi.push(e.hi);
  }
  return [...by.values()]
    .map((b) => {
      const s = errStat(b.act, b.est);
      const ratios = b.act.map((a, i) => Math.log(a / b.est[i]!));
      return {
        group: b.g,
        model: b.m,
        n: b.est.length,
        nulls: b.nulls,
        medianX: s.n ? r2d(s.medianX) : NaN,
        bias: s.n ? r2d(Math.exp(median(ratios))) : NaN,
        covered: s.n
          ? r2d(b.act.filter((a, i) => a >= b.lo[i]! && a <= b.hi[i]!).length / s.n)
          : NaN,
      };
    })
    .sort((a, b) => a.group.localeCompare(b.group) || a.model.localeCompare(b.model));
}

export function formatError(rs: ErrRow[], days: number): string {
  if (!rs.length)
    return `eta-error: no job with an estimate in the last ${days} d (heavy.sh logs one per job from this PR on)`;
  const out = [`est vs actual, last ${days} d (exit-0 jobs; the band claims 80% coverage)`];
  for (const r of rs) {
    const w = WORD_OF[r.group as Group] ?? r.group;
    out.push(
      r.n
        ? `  ${w.padEnd(10)} fit ${r.model}  n ${r.n} · median error x${r.medianX} · bias x${r.bias} · in band ${Math.round(r.covered * 100)}%${r.nulls ? ` · ${r.nulls} without one` : ''}`
        : `  ${w.padEnd(10)} ${r.nulls} lookups gave no estimate`,
    );
  }
  return out.join('\n');
}
