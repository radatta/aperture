// The live side of the ETA model (docs/ops/BOARD-ETA.md): the model file, and the context a job starts in — other
// lanes' heavy jobs (the slot files), the lane's last runs (the events history, newest first, read only as far as
// needed), main's tip, the Mac's power. `eta <class>` and `eta-job` (heavy.sh's lookup) read through here.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { liveSlots } from './budget-read.ts';
import { parseStat } from './proc.ts';
import { readMacStats } from './tower/health.ts';
import {
  CLASS_WORDS,
  countOthers,
  cut,
  eventEta,
  groupOf,
  LOOKUP_CLASSES,
  parseModel,
  PKG_MULT,
  predict,
  type Ctx,
  type Estimate,
  type Group,
  type Job,
  type Model,
  type Others,
} from './eta.ts';

export const MODEL_PATH = resolve(import.meta.dirname, '../../board/eta-model.json');
export const modelPath = () => process.env.APERTURE_ETA_MODEL ?? MODEL_PATH;

export function loadModel(path = modelPath()): { model: Model | null; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return { model: null, problems: [`${path}: ${(e as Error).message.split('\n')[0]}`] };
  }
  const r = parseModel(raw);
  return { model: r.model, problems: r.problems.map((p) => `${path}: ${p}`) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- board files are checked field by field
const json = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

// ---- the lane's history

export interface Row {
  t: number; // end, ms
  start: number; // ms
  lane: string;
  pid: number | null; // the owner's Claude session (heavy.sh's `pid`), 0 or absent: none
  class: string;
  label: string | null;
  cmd: string;
  exit: number | null;
  wallSec: number;
  loadTest: boolean;
  guard: boolean;
  eta?: unknown;
}

// A job event as a row, or null (another kind, a torn line, no time).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- board files are checked field by field
export function toRow(e: any): Row | null {
  if (!e || e.kind !== 'job' || typeof e.t !== 'string' || typeof e.class !== 'string') return null;
  const t = Date.parse(e.t);
  const w = typeof e.wallSec === 'number' ? e.wallSec : 0;
  if (!Number.isFinite(t)) return null;
  return {
    t,
    start: t - w * 1000,
    lane: (e.branch || e.name || '?') as string,
    pid: Number.isInteger(e.pid) && e.pid > 0 ? e.pid : null,
    class: e.class,
    label: typeof e.label === 'string' ? e.label : null,
    cmd: typeof e.cmd === 'string' ? e.cmd : '',
    exit: typeof e.exit === 'number' ? e.exit : null,
    wallSec: w,
    loadTest: e.loadTest === true,
    guard: e.guard === true,
    ...('eta' in e && { eta: e.eta }),
  };
}

const DAY = 86_400_000;
const dayOf = (f: string) => Date.parse(f.slice('events-'.length, -'.jsonl'.length) + 'T00:00:00Z');

// The events history's job rows, newest file first and each file's rows newest first, for files whose UTC day is
// within `days` of now. A torn or foreign line is skipped. The caller stops iterating once it has what it needs.
export function* rowsNewestFirst(historyDir: string, now: number, days: number): Generator<Row> {
  let files: string[];
  try {
    files = readdirSync(historyDir).filter((f) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  } catch {
    return;
  }
  files.sort().reverse();
  for (const f of files) {
    if (dayOf(f) < now - (days + 1) * DAY) break;
    let text: string;
    try {
      text = readFileSync(join(historyDir, f), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l) continue;
      let r: Row | null;
      try {
        r = toRow(JSON.parse(l));
      } catch {
        continue;
      }
      if (r) yield r;
    }
  }
}

// A warm job (scripts/board/warm.sh) primes the tsc and eslint caches: it counts as a typecheck and a lint run (Q7).
export const countsAs = (r: Row, g: Group) =>
  groupOf(r) === g || ((g === 'TC' || g === 'LINT') && r.class === 'warm');

export const FIRST_DAYS = 7;
const PREV_CMD_MS = DAY; // the fit's 24 h for "the last run of the same command"

// The lane's last run of the group that ended before `before` (7 days back), and for FILE its last run of the same
// command (first 160 characters, as heavy.sh logs it) in 24 h. Reads newest first and stops at the first hit (R4).
export function laneHistory(
  historyDir: string,
  lane: string,
  g: Group,
  before: number,
  match: ((r: Row) => boolean) | null,
): { prev: { end: number } | null; prevCmdSec: number | null } {
  let prev: { end: number } | null = null;
  let prevCmdSec: number | null = null;
  for (const r of rowsNewestFirst(historyDir, before, FIRST_DAYS)) {
    if (r.lane !== lane || r.t > before) continue;
    if (before - r.t > FIRST_DAYS * DAY) continue; // exactly 7 days, as the refit (eta-fit.ts fitRows)
    if (!prev && countsAs(r, g)) prev = { end: r.t };
    if (match && prevCmdSec === null && before - r.t <= PREV_CMD_MS && r.wallSec > 0 && match(r))
      prevCmdSec = r.wallSec;
    if (prev && (!match || prevCmdSec !== null || before - r.t > PREV_CMD_MS)) break;
  }
  return { prev, prevCmdSec };
}

// ---- other lanes' heavy jobs, now

// The Claude session a process belongs to: its nearest `claude` ancestor, as lib.sh's sb_claude_pid walks.
export function claudeOf(procDir: string, pid: number): number | null {
  let p = pid;
  for (let i = 0; i < 32 && p > 1; i++) {
    let s;
    try {
      s = parseStat(readFileSync(join(procDir, String(p), 'stat'), 'utf8'));
    } catch {
      return null;
    }
    if (!s) return null;
    if (s.comm === 'claude') return p;
    p = s.ppid;
  }
  return null;
}
// A session's lane as heavy.sh logs its events: the session file's branch, else the git branch at the job's cwd; the
// session's name is the last resort, for a lookup outside any checkout.
const sessionFile = (boardDir: string, pid: number | null) =>
  pid === null ? null : json(join(boardDir, 'sessions', `${pid}.json`));
export function laneOf(boardDir: string, pid: number | null, cwd: string): string | null {
  const s = sessionFile(boardDir, pid);
  return (s?.branch || laneAt(cwd) || s?.name || null) as string | null;
}

// Other lanes' running heavy jobs by kind: every live slot bar the caller's own wrapper, its own session's and its
// lane's. A slot whose session can't be found counts as another lane's (a job run from a plain shell still loads
// the box). null when the slots dir or /proc can't be read: unknown, never a quiet 0.
export function liveOthers(
  boardDir: string,
  procDir: string,
  lane: string | null,
  ownWrapper: number | null,
  ownClaude: number | null = null,
): Others | null {
  try {
    readdirSync(join(boardDir, 'leases', 'heavy'));
    readdirSync(procDir);
  } catch {
    return null;
  }
  const heavy: string[] = [];
  for (const s of liveSlots(boardDir, procDir)) {
    if (ownWrapper !== null && s.wrapperPid === ownWrapper) continue;
    const c = claudeOf(procDir, s.wrapperPid ?? s.pid);
    if (ownClaude !== null && c === ownClaude) continue;
    const f = sessionFile(boardDir, c);
    const l = (f?.branch || f?.name || null) as string | null;
    if (lane !== null && l === lane) continue;
    heavy.push(s.label || s.class);
  }
  return countOthers(heavy);
}

// ---- the rest of the context

const git = (cwd: string, ...a: string[]): string | null => {
  try {
    return execFileSync('git', ['-C', cwd, ...a], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
  } catch {
    return null;
  }
};
export function mainAt(cwd: string): number | null {
  const s = git(cwd, 'log', '-1', '--format=%ct', 'origin/main');
  return s && /^\d+$/.test(s) ? Number(s) * 1000 : null;
}
export const laneAt = (cwd: string) => git(cwd, 'branch', '--show-current') || null;

// Low Power Mode from mac-stats.json: only a fresh or stale (1–5 min) read counts, as the tower's power line.
export function lpmNow(boardDir: string, now: number): boolean | null {
  const r = readMacStats(join(boardDir, 'mac-stats.json'), now);
  if (r.state !== 'ok' && r.state !== 'stale') return null;
  return r.stats?.power?.lowPowerMode ?? null;
}

export interface Where {
  board: string;
  proc: string;
  cwd: string;
  lane: string | null;
  ownWrapper: number | null;
  ownClaude?: number | null; // the caller's Claude session, whose own slots are never "other"
  now: number;
}

// The context a job starts in. The typed class view and heavy.sh's lookup build it the same way.
export function liveCtx(w: Where, g: Group, job: Job, match: ((r: Row) => boolean) | null): Ctx {
  const h =
    w.lane === null
      ? { prev: null, prevCmdSec: null }
      : laneHistory(join(w.board, 'history'), w.lane, g, w.now, match);
  let others: Others | null;
  try {
    others = liveOthers(w.board, w.proc, w.lane, w.ownWrapper, w.ownClaude ?? null);
  } catch {
    others = null;
  }
  return {
    noLane: w.lane === null,
    now: w.now,
    job,
    inGate: job.class.startsWith('gate-'),
    others,
    prev: h.prev,
    mainAt: mainAt(w.cwd),
    lpm: lpmNow(w.board, w.now),
    prevCmdSec: h.prevCmdSec,
  };
}

// ---- heavy.sh's lookup: stdin {board, owner, wrapper, class, label, cmd, cwd} → one JSON line, or null

export function jobEstimate(input: unknown, now: number, procDir = '/proc'): object | null {
  const i = input as Record<string, unknown> | null;
  if (!i || typeof i !== 'object' || typeof i.class !== 'string' || typeof i.board !== 'string')
    return null;
  if (!LOOKUP_CLASSES.includes(i.class)) return null;
  const job: Job = {
    class: i.class,
    label: typeof i.label === 'string' ? i.label : null,
    cmd: typeof i.cmd === 'string' ? i.cmd : '',
  };
  const g = groupOf(job);
  if (!g) return null;
  const { model } = loadModel();
  if (!model?.classes[g]) return null;
  const owner = Number(i.owner);
  const cwd = typeof i.cwd === 'string' ? i.cwd : process.cwd();
  const ownClaude = Number.isInteger(owner) && owner > 0 ? owner : null;
  const lane = laneOf(i.board, ownClaude, cwd);
  const wrapper = Number(i.wrapper);
  const want = cut(job.cmd);
  const ctx = liveCtx(
    {
      board: i.board,
      proc: procDir,
      cwd,
      lane,
      ownWrapper: Number.isInteger(wrapper) ? wrapper : null,
      ownClaude,
      now,
    },
    g,
    job,
    g === 'FILE' ? (r) => r.class === 'test-file' && cut(r.cmd) === want : null,
  );
  const e = predict(model, g, ctx);
  return e ? eventEta(e) : null;
}

// ---- the typed class view: `eta <class> [context…]`

export const CONTEXT_WORDS = {
  common: ['first', 'warm', 'stale', 'quiet'],
  TC: ['gate'],
  LINT: ['gate'],
  FAST: Object.keys(PKG_MULT).concat('scripts', 'shared'),
  GATE: ['narrow', 'wide', 'remote'],
  UI: ['local', 'dev', 'delta', 'full'],
} as Record<string, string[]>;

export interface Typed {
  g: Group;
  job: Job;
  pinned?: Ctx['pinned'];
  quiet: boolean;
  needle: string | null; // FILE: matched against the lane's logged test-file commands
  both?: boolean; // GATE with neither narrow nor wide: print both
  remote?: boolean;
}

// The class word and its context words → the job to predict. An unknown word throws, naming the accepted ones.
export function parseTyped(words: string[]): Typed {
  const [w, ...ctx] = words;
  const alias: Record<string, string[]> = {
    local: ['ui', 'local'],
    dev: ['ui', 'dev'],
  };
  if (w && alias[w]) return parseTyped([...alias[w], ...ctx]);
  const g = w ? CLASS_WORDS[w] : undefined;
  if (!g)
    throw new Error(
      `eta: unknown class "${w ?? ''}"; one of ${Object.keys(CLASS_WORDS).join(', ')} (or local, dev)`,
    );
  const ok = [...CONTEXT_WORDS.common!, ...(CONTEXT_WORDS[g] ?? [])];
  const t: Typed = { g, job: { class: w!, label: w!, cmd: '' }, quiet: false, needle: null };
  for (const c of ctx) {
    if (g === 'FILE' && !ok.includes(c)) {
      if (t.needle) throw new Error('eta test-file: one command fragment at most');
      t.needle = c;
      continue;
    }
    if (!ok.includes(c))
      throw new Error(`eta ${w}: unknown word "${c}"; it takes ${ok.join(', ')}`);
    if (c === 'first' || c === 'warm' || c === 'stale') {
      if (t.pinned && t.pinned !== c) throw new Error(`eta ${w}: one of first, warm or stale`);
      t.pinned = c;
    } else if (c === 'quiet') t.quiet = true;
  }
  const has = (x: string) => ctx.includes(x);
  if (g === 'TC')
    t.job = { class: has('gate') ? 'gate-typecheck' : 'typecheck', cmd: 'pnpm typecheck' };
  if (g === 'LINT') t.job = { class: has('gate') ? 'gate-lint' : 'lint', cmd: 'pnpm lint' };
  if (g === 'SUITE') t.job = { class: 'test', label: 'test', cmd: 'pnpm test' };
  if (g === 'FAST') {
    const p = ctx.find((c) => (CONTEXT_WORDS.FAST ?? []).includes(c));
    if (ctx.filter((c) => (CONTEXT_WORDS.FAST ?? []).includes(c)).length > 1)
      throw new Error('eta test-fast: one package');
    const pkg = p === 'shared' ? 'packages/shared' : (p ?? 'scripts');
    t.job = { class: 'test-fast', label: `test-fast:${pkg}` };
  }
  if (g === 'GATE') {
    if (has('narrow') && has('wide')) throw new Error('eta gate: narrow or wide');
    t.remote = has('remote');
    t.both = !has('narrow') && !has('wide') && !t.remote;
    t.job = { class: has('wide') ? 'gate-wide' : 'gate-narrow' };
  }
  if (g === 'UI') {
    if (has('local') && has('dev')) throw new Error('eta ui: local or dev');
    if (has('delta') && has('full')) throw new Error('eta ui: delta or full');
    t.job = {
      class: 'ui',
      cmd: `pnpm devcheck${has('dev') ? '' : ':local'} --tier ${has('delta') ? 'delta' : 'full'}`,
    };
  }
  if (g === 'FILE') t.job = { class: 'test-file', cmd: t.needle ?? '' };
  return t;
}

export function typedEstimates(model: Model, t: Typed, w: Where): Estimate[] {
  const one = (job: Job) => {
    const needle = t.needle;
    const ctx = liveCtx(
      w,
      t.g,
      job,
      t.g === 'FILE' && needle ? (r) => r.class === 'test-file' && r.cmd.includes(needle) : null,
    );
    if (t.pinned) ctx.pinned = t.pinned;
    if (t.quiet) ctx.others = { suite: 0, ui: 0, light: 0 };
    return predict(model, t.g, ctx);
  };
  const jobs = t.both
    ? [
        { class: 'gate-narrow', label: 'gate:narrow' },
        { class: 'gate-wide', label: 'gate:wide' },
      ]
    : [t.job];
  return jobs.flatMap((j) => one(j) ?? []);
}
