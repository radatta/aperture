// Job ETAs from the fitted perf model (docs/ops/BOARD-ETA.md): ETA = baseline × the product of the multipliers that
// apply, each "per other running" one raised to that count, and the held-out 80% band around it. Pure: the model
// file, the live context and the history rows are passed in (eta-read.ts, eta-fit.ts). Nothing here imports the
// usage area, so `eta-job` (heavy.sh's lookup) stays a small start.

export type Group = 'TC' | 'LINT' | 'SUITE' | 'FAST' | 'GATE' | 'UI' | 'FILE';
export interface Job {
  class: string;
  label?: string | null;
  cmd?: string | null;
}

// The class words `pnpm board eta <class>` takes, and the group each names.
export const CLASS_WORDS: Record<string, Group> = {
  typecheck: 'TC',
  lint: 'LINT',
  test: 'SUITE',
  'test-fast': 'FAST',
  gate: 'GATE',
  ui: 'UI',
  'test-file': 'FILE',
};
export const WORD_OF: Record<Group, string> = Object.fromEntries(
  Object.entries(CLASS_WORDS).map(([w, g]) => [g, w]),
) as Record<Group, string>;

// The heavy.sh classes a lookup is worth starting for: heavy.sh's case line must list exactly these (perf-fields.test.ts).
export const LOOKUP_CLASSES = [
  'typecheck',
  'gate-typecheck',
  'lint',
  'gate-lint',
  'test',
  'gate-test',
  'test-fast',
  'gate-test-fast',
  'gate-narrow',
  'gate-wide',
  'ui',
  'test-file',
];

// heavy.sh logs at most this much of a command; a match on the command compares this much on both sides.
export const CMD_CUT = 160;
export const cut = (cmd: string | null | undefined) => (cmd ?? '').slice(0, CMD_CUT);

// A gate step logs `sh scripts/src/gate/step.sh <cmd>` (gate/cli.ts, PR 214 and later): the step's own command
// follows the wrapper.
const stepCmd = (cmd: string) => cmd.replace(/^sh \S*step\.sh /, '').trim();

// The group a job event belongs to, as join.py's group() decided it, plus two changes since the 11-18 fit: the
// gate's step.sh prefix is stripped, and a `gate:fast --remote` outer run (typecheck and lint only, the tests'
// verdict from GitHub: PR 257) belongs to no group, so it never mixes with a narrow gate's runs.
export function groupOf(j: Job): Group | null {
  const c = j.class;
  const cmd = stepCmd(j.cmd ?? '');
  const lab = j.label ?? '';
  if (cmd === 'pnpm typecheck' && (c === 'typecheck' || c === 'gate-typecheck')) return 'TC';
  if (cmd === 'pnpm lint' && (c === 'lint' || c === 'gate-lint')) return 'LINT';
  if (
    (cmd === 'pnpm test' || /^pnpm -r --workspace-concurrency=\d+ test$/.test(cmd)) && // heavy.sh's rewrite
    (c === 'test' || c === 'gate-test') &&
    (lab === 'test' || lab === 'gate-test')
  )
    return 'SUITE';
  if (lab.startsWith('test-fast:') && (c === 'test-fast' || c === 'gate-test-fast')) return 'FAST';
  if (c === 'gate-wide' || c === 'gate-narrow')
    return /(^|\s)--remote(\s|$)/.test(cmd) ? null : 'GATE';
  if (c === 'ui' && cmd.startsWith('pnpm devcheck')) return 'UI';
  if (c === 'test-file') return 'FILE';
  return null;
}

// What one running heavy job counts as, from its `label // class` (the sampler's heavy string, a slot's fields):
// join.py's prefix map.
export function kindOf(h: string): string {
  if (h.startsWith('gate')) return 'gate';
  if (h.startsWith('test-fast')) return 'fast';
  if (h.startsWith('test-file') || h === 'review-single') return 'file';
  if (h.startsWith('test') || h === 'full-flake') return 'test';
  return h;
}
export interface Others {
  suite: number; // other lanes' full suites and gates
  ui: number; // devchecks
  light: number; // typecheck, lint, test-fast
}
export function countOthers(heavy: string[]): Others {
  const o = { suite: 0, ui: 0, light: 0 };
  for (const h of heavy) {
    const k = kindOf(h);
    if (k === 'test' || k === 'gate') o.suite++;
    else if (k === 'ui') o.ui++;
    else if (k === 'typecheck' || k === 'lint' || k === 'fast') o.light++;
  }
  return o;
}

// The PT hour (the fit's daytime is 07–18 PT), whatever the process's zone.
const PT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: 'numeric',
  hourCycle: 'h23',
});
export const ptHour = (ms: number) => Number(PT.format(new Date(ms)));

// ---- the model file

export interface Mult {
  x: number;
  lo: number;
  hi: number;
}
export interface Band {
  lo: number;
  hi: number;
}
export interface Fit {
  date: string; // YYYY-MM-DD, the day it was fitted
  from: string; // the history window it was fitted on
  to: string;
  n: number;
  source: string;
}
export interface Mixture {
  firstSec: number;
  mainMovedSec: number;
  warmSec: number;
  noopShare: number;
  noopUnderSec: number;
  tailLoSec: number;
  tailHiSec: number;
}
export interface ClassModel {
  fit: Fit;
  baselineSec: number; // FILE: the ratio to the lane's last run of the same command
  band: Band;
  r2Heldout: number;
  mult: Record<string, Mult>;
  mixture?: Mixture; // TC
  medianSec?: number; // FILE, with no earlier run
  bandNoPrev?: Band; // FILE
  bandBorrowed?: boolean; // FILE: the band is fit P's, not the rule's own
}
export interface Model {
  v: 1;
  refit: string;
  classes: Partial<Record<Group, ClassModel>>;
}

// Every multiplier the model knows; a name outside this list is a typo the loader refuses.
export const MULTS: Record<string, string> = {
  first: 'first run on this lane',
  stale: 'stale cache (>60 min since the last run, or main moved)',
  otherSuite: 'per other suite or gate running',
  otherUi: 'per other devcheck running',
  otherLight: 'per other typecheck, lint or test-fast running',
  daytime: 'daytime 07–18 PT',
  lpm: 'Low Power Mode',
  inGate: 'inside a gate',
  pkgApp: 'package app (against scripts)',
  pkgExtension: 'package extension',
  pkgLambdas: 'package lambdas',
  pkgCdk: 'package cdk',
  pkgShared: 'package packages/shared',
  wide: 'wide gate (against narrow)',
  deployed: 'deployed dev (against local)',
  delta: 'delta tier (against full)',
};
export const PKG_MULT: Record<string, string> = {
  app: 'pkgApp',
  extension: 'pkgExtension',
  lambdas: 'pkgLambdas',
  cdk: 'pkgCdk',
  'packages/shared': 'pkgShared',
};
const GROUPS = Object.values(CLASS_WORDS);

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

// The model file, validated: every problem is named and the result is null, never a default filled in (I2).
export function parseModel(raw: unknown): { model: Model | null; problems: string[] } {
  const p: string[] = [];
  if (!isObj(raw)) return { model: null, problems: ['not an object'] };
  if (raw.v !== 1) p.push(`v: expected 1, got ${JSON.stringify(raw.v)}`);
  if (typeof raw.refit !== 'string') p.push('refit: missing');
  if (!isObj(raw.classes)) p.push('classes: missing');
  const pos = (where: string, x: unknown) => {
    if (!isNum(x) || x <= 0) p.push(`${where}: not a positive number`);
  };
  const band = (where: string, b: unknown) => {
    if (!isObj(b)) return p.push(`${where}: missing`);
    pos(`${where}.lo`, b.lo);
    pos(`${where}.hi`, b.hi);
    if (isNum(b.lo) && isNum(b.hi) && b.lo > b.hi) p.push(`${where}: lo above hi`);
  };
  for (const [g, c] of Object.entries(isObj(raw.classes) ? raw.classes : {})) {
    const w = `classes.${g}`;
    if (!GROUPS.includes(g as Group)) {
      p.push(`${w}: unknown class`);
      continue;
    }
    if (!isObj(c)) {
      p.push(`${w}: not an object`);
      continue;
    }
    const f = c.fit;
    if (!isObj(f) || typeof f.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f.date))
      p.push(`${w}.fit.date: missing`);
    else {
      if (typeof f.from !== 'string' || typeof f.to !== 'string')
        p.push(`${w}.fit: from/to missing`);
      if (!isNum(f.n)) p.push(`${w}.fit.n: missing`);
      if (typeof f.source !== 'string') p.push(`${w}.fit.source: missing`);
    }
    pos(`${w}.baselineSec`, c.baselineSec);
    band(`${w}.band`, c.band);
    if (!isNum(c.r2Heldout)) p.push(`${w}.r2Heldout: missing`);
    if (!isObj(c.mult)) p.push(`${w}.mult: missing`);
    else
      for (const [m, v] of Object.entries(c.mult)) {
        if (!(m in MULTS)) p.push(`${w}.mult.${m}: unknown multiplier`);
        else if (!isObj(v)) p.push(`${w}.mult.${m}: not an object`);
        else {
          pos(`${w}.mult.${m}.x`, v.x);
          pos(`${w}.mult.${m}.lo`, v.lo);
          pos(`${w}.mult.${m}.hi`, v.hi);
        }
      }
    if (g === 'TC') {
      const m = c.mixture;
      if (!isObj(m)) p.push(`${w}.mixture: missing (typecheck never prints a lone point)`);
      else
        for (const k of [
          'firstSec',
          'mainMovedSec',
          'warmSec',
          'noopUnderSec',
          'tailLoSec',
          'tailHiSec',
        ])
          pos(`${w}.mixture.${k}`, m[k]);
      if (isObj(m) && (!isNum(m.noopShare) || m.noopShare < 0 || m.noopShare > 1))
        p.push(`${w}.mixture.noopShare: not a share`);
    }
    if (g === 'FILE') {
      pos(`${w}.medianSec`, c.medianSec);
      band(`${w}.bandNoPrev`, c.bandNoPrev);
    }
  }
  return { model: p.length ? null : (raw as unknown as Model), problems: p };
}

// ---- the context a prediction reads

export interface Ctx {
  now: number; // ms
  job: Job; // what is (about to be) run: its class, label and command
  inGate: boolean;
  others: Others | null; // null: unknown (the slots couldn't be read)
  prev: { end: number } | null; // the lane's last run of the group (a warm job counts for TC and LINT); null: first
  mainAt: number | null; // origin/main's tip commit time; null: unknown
  lpm: boolean | null; // null: unknown (mac-stats silent, missing or unreadable)
  prevCmdSec: number | null; // FILE: the lane's last run of the same command in 24 h
  pinned?: 'first' | 'warm' | 'stale'; // a typed word overrides the lane-history state
  noLane?: boolean; // the lane couldn't be found: its history wasn't read, so first and stale aren't known
}

const STALE_MS = 60 * 60_000;

// Each multiplier's value for this job (0/1, or a count), and what was unknown. The live read and the refit both
// call this: one definition (I7).
export function features(g: Group, c: Ctx): { f: Record<string, number>; unknown: string[] } {
  const unknown: string[] = [];
  const f: Record<string, number> = {};
  let first = c.prev === null;
  let stale = false;
  if (c.prev) {
    stale = c.now - c.prev.end > STALE_MS;
    if (c.mainAt === null) unknown.push('main moved (git failed): not counted');
    else if (c.mainAt > c.prev.end) stale = true;
  }
  if (c.noLane && !c.pinned) {
    [first, stale] = [false, false];
    unknown.push('first run and stale (no lane found): not applied');
  }
  if (c.pinned) [first, stale] = [c.pinned === 'first', c.pinned === 'stale'];
  f.first = +first;
  f.stale = +(!first && stale);
  if (c.others === null) unknown.push('other heavy jobs: not counted');
  f.otherSuite = c.others?.suite ?? 0;
  f.otherUi = c.others?.ui ?? 0;
  f.otherLight = c.others?.light ?? 0;
  const h = ptHour(c.now);
  f.daytime = +(h >= 7 && h < 18);
  if (c.lpm === null) unknown.push('power (mac-stats not fresh): Low Power Mode not applied');
  f.lpm = +(c.lpm === true);
  f.inGate = +(c.inGate && g !== 'GATE');
  if (g === 'FAST') {
    const pkg = (c.job.label ?? '').replace(/^test-fast:/, '');
    for (const [p, m] of Object.entries(PKG_MULT)) f[m] = +(pkg === p);
  }
  f.wide = +(c.job.class === 'gate-wide');
  const cmd = c.job.cmd ?? '';
  f.deployed = +!cmd.startsWith('pnpm devcheck:local');
  f.delta = +/--tier[= ]delta\b/.test(cmd);
  return { f, unknown };
}

export interface Applied {
  name: string;
  x: number;
  count: number;
  ns: boolean; // its 95% interval spans 1
}
export interface Estimate {
  group: Group;
  sec: number;
  lo: number;
  hi: number;
  baselineSec: number;
  applied: Applied[];
  unknown: string[];
  model: string; // the class's fit date
  wide: boolean; // a band too wide for the point to mean much (typecheck)
  mixture?: { state: 'first' | 'mainMoved' | 'warm' | 'unknown'; m: Mixture };
  note?: string;
  variant?: string; // which kind of the class: a gate's width, a devcheck's target and tier, a package
}

// Every fitted multiplier whose feature is on applies, n.s. ones too: the band belongs to the full model (Q12).
export function predict(model: Model, g: Group, c: Ctx): Estimate | null {
  const cm = model.classes[g];
  if (!cm) return null;
  const { f, unknown } = features(g, c);
  const applied: Applied[] = [];
  let base = cm.baselineSec;
  const band = cm.band;
  let note: string | undefined;
  if (g === 'FILE') {
    if (c.prevCmdSec && c.prevCmdSec > 0) {
      base = cm.baselineSec * c.prevCmdSec;
      note = `from this lane's last run of the same command (${fmtSec(c.prevCmdSec)}); a long last run over-predicts${cm.bandBorrowed ? '; band borrowed from the 11-18 fit' : ''}`;
    } else {
      // no earlier run: the class median and its wide band, no context multipliers
      const sec = cm.medianSec!;
      const b = cm.bandNoPrev!;
      return {
        group: g,
        sec,
        lo: sec * b.lo,
        hi: sec * b.hi,
        baselineSec: sec,
        applied,
        unknown,
        model: cm.fit.date,
        wide: true,
        note: 'no earlier run of this command on this lane in 24 h: the class median',
      };
    }
  }
  let sec = base;
  for (const [name, m] of Object.entries(cm.mult)) {
    const count = f[name] ?? 0;
    if (!count) continue;
    sec *= m.x ** count;
    applied.push({ name, x: m.x, count, ns: m.lo <= 1 && m.hi >= 1 });
  }
  const est: Estimate = {
    group: g,
    sec,
    lo: sec * band.lo,
    hi: sec * band.hi,
    baselineSec: base,
    applied,
    unknown,
    model: cm.fit.date,
    wide: band.hi / band.lo > 10,
    note,
    variant: variantOf(g, f, c.job),
  };
  if (g === 'TC' && cm.mixture)
    est.mixture = {
      state: c.noLane && !c.pinned ? 'unknown' : f.first ? 'first' : f.stale ? 'mainMoved' : 'warm',
      m: cm.mixture,
    };
  return est;
}

const variantOf = (g: Group, f: Record<string, number>, job: Job): string | undefined => {
  if (g === 'GATE') return f.wide ? 'wide' : 'narrow';
  if (g === 'UI') return `${f.deployed ? 'dev' : 'local'}, ${f.delta ? 'delta' : 'full'}`;
  if (g === 'FAST') return (job.label ?? '').replace(/^test-fast:/, '') || undefined;
  if ((g === 'TC' || g === 'LINT') && f.inGate) return 'in a gate';
  return undefined;
};

// ---- output

export const fmtSec = (s: number) =>
  s < 10 ? `${s.toFixed(1)} s` : s < 120 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`;
const fx = (x: number) => `x${x.toFixed(2)}`;

export function formatEstimate(e: Estimate, cm: ClassModel): string {
  const w = WORD_OF[e.group] + (e.variant ? ` (${e.variant})` : '');
  const head = `fit ${e.model}, n ${cm.fit.n}, held-out R² ${cm.r2Heldout.toFixed(2)}`;
  const out: string[] = [];
  if (e.mixture) {
    const m = e.mixture.m;
    const mark = (s: string) => (e.mixture!.state === s ? '  ← this run' : '');
    out.push(
      `${w}: no point ETA — typecheck is bimodal, so its band is wide (80% ${fmtSec(e.lo)}–${fmtSec(e.hi)}, x${cm.band.lo.toFixed(2)}–x${cm.band.hi.toFixed(2)}) · ${head}`,
      `  first run on a lane                 ~${fmtSec(m.firstSec)}${mark('first')}`,
      `  stale (over 60 min, or main moved)  ~${fmtSec(m.mainMovedSec)}${mark('mainMoved')}`,
      `  warm repeat                         ~${fmtSec(m.warmSec)}${mark('warm')}`,
      `  ${Math.round(m.noopShare * 100)}% of runs are a sub-${m.noopUnderSec} s no-op; a tail to ${fmtSec(m.tailLoSec)}–${fmtSec(m.tailHiSec)} under contention`,
    );
  } else {
    out.push(
      `${w}: ~${fmtSec(e.sec)} (80% band ${fmtSec(e.lo)}–${fmtSec(e.hi)})${e.wide ? ' — a wide band: read the range, not the point' : ''} · ${head}`,
    );
    out.push(
      e.group === 'FILE' && e.note?.startsWith('no earlier')
        ? `  ${e.note}`
        : `  baseline ${fmtSec(e.baselineSec)}${e.group === 'FILE' ? '' : ' (a repeat run, nothing else heavy, evening, normal power)'}`,
    );
  }
  for (const a of e.applied)
    out.push(
      `  ${fx(a.x)}${a.count > 1 ? `^${a.count}` : ''} ${MULTS[a.name]}${a.count > 1 ? ` (${a.count})` : ''}${a.ns ? ' (n.s.)' : ''}`,
    );
  if (!e.applied.length && !(e.group === 'FILE' && e.note?.startsWith('no earlier')))
    out.push('  no multiplier applies');
  if (e.note && !e.note.startsWith('no earlier')) out.push(`  ${e.note}`);
  for (const u of e.unknown) out.push(`  unknown: ${u}`);
  return out.join('\n');
}

// The event's `eta` key: small, and enough to score it later (eta-fit.ts errorReport).
export const eventEta = (e: Estimate) => ({
  v: 1,
  group: e.group,
  sec: round(e.sec),
  lo: round(e.lo),
  hi: round(e.hi),
  applied: Object.fromEntries(e.applied.map((a) => [a.name, a.count])),
  model: e.model,
});
const round = (x: number) => Math.round(x * 100) / 100;
