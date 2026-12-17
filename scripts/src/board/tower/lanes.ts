// Lane status files (docs/ops/TOWER.md → Lane files): each feature session writes
// <boardDir>/lanes/<branch>.json at its hub checkpoints and phase changes, with `pnpm board lane <phase> …`.
// The web tower derives NOW and NEEDS YOU from them; locks, PRs and runs stay the truth for state.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { predict, remaining, type LaneTime } from '../lane-predict.ts';
import { PREDICTIONS, append, learnFrom } from '../lane-table.ts';
import { clean, hhmm, parseTime } from './fmt.ts';
import { STEP_PHASES, isStepPhase, type StepPhase } from './steps.ts';

export { STEP_PHASES, isStepPhase, type StepPhase };

export const PHASES = [
  'plan',
  'build',
  'gate',
  'review',
  'local',
  'dev',
  'pr',
  'merged',
  'cleanup',
  'parked',
  'blocked',
] as const;
export type Phase = (typeof PHASES)[number];
// Names lanes write that aren't phases: FEATURE-WORKFLOW's phase 7 "Ready for dev" is the hand-off into phase 8's
// local check, so `ready` is written as `local` (it was refused, and the lane's marker lost, before 2026-11-19).
const PHASE_ALIASES: Record<string, Phase> = { ready: 'local' };
export const phaseAlias = (k: string): Phase | undefined =>
  Object.hasOwn(PHASE_ALIASES, k) ? PHASE_ALIASES[k] : undefined;
export const BRANCH_RE = /^[a-z0-9][a-z0-9-]{0,62}$/; // the mailroom's branch rule: a safe filename too

export type Needs = {
  what: string;
  link: string | null;
  cmd: string | null;
  unblocks: string | null;
};
// The lane's step plan (TOWER.md → Lane files): each step's estimate in minutes, measured from board history or a
// guess, and the time spent in it so far (accrued at each phase change). ETAs are absolute times (ms).
export type Step = {
  phase: StepPhase;
  lo: number;
  hi: number;
  source: 'measured' | 'guess';
  spentMs: number;
};
export type Range = { lo: number; hi: number };
// left: the working and waiting minutes until the PR at the usual pace, when `pr` is a prediction (lane-predict.ts)
export type LaneEta = {
  next: Range | null;
  pr: Range | null;
  source: 'measured' | 'guess';
  left?: { work: number; wait: number } | null;
};
export type Reached = StepPhase | 'merged'; // merged: the lane is over (merged or cleanup)
// What the prediction rests on besides the file count, and the furthest phase reached (`reachedOf`).
export type Basis = {
  holds: number | null; // dev slots the lane expects to take; null: not said
  ui: boolean;
  ios: boolean;
  infra: boolean;
  stacked: boolean;
  reached: Reached | null;
};
export type LaneFile = {
  branch: string;
  session: string | null;
  phase: Phase;
  step: string | null;
  phaseSince: number | null;
  sha: string | null;
  pr: number | null;
  slot: 'dev' | 'devb' | null;
  needs: Needs | null;
  updatedAt: number;
  files: number | null; // the plan's file count, which the estimates scale by
  plan: Step[] | null;
  eta: LaneEta | null;
  basis?: Basis | null; // absent: written before predictions, when `eta.pr` was the step ranges added up
};
// a file that is there but can't be used: shown, never dropped
export type LaneProblem = { file: string; problem: string };

const str = (x: unknown) => (typeof x === 'string' && x.length > 0 ? clean(x) : null);
const link = (x: unknown) => {
  const s = str(x);
  return s && /^https:\/\/\S+$/.test(s) ? s : null; // the page renders it as a link: https only
};

const SOURCES = ['measured', 'guess'];
const mins = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 100000;

// Optional fields: a malformed one reads as absent (the row looks as it did before them), never a problem row.
function parsePlan(x: unknown): Step[] | null {
  if (!Array.isArray(x) || !x.length) return null;
  const steps: Step[] = [];
  for (const y of x as Record<string, unknown>[]) {
    if (!y || !isStepPhase(y.phase) || !mins(y.lo) || !mins(y.hi)) return null;
    if ((y.lo as number) > (y.hi as number) || !SOURCES.includes(y.source as string)) return null;
    if (steps.some((t) => t.phase === y.phase)) return null;
    const spent =
      Number.isInteger(y.spentMs) && (y.spentMs as number) >= 0 ? (y.spentMs as number) : 0;
    steps.push({
      phase: y.phase,
      lo: y.lo as number,
      hi: y.hi as number,
      source: y.source as Step['source'],
      spentMs: spent,
    });
  }
  return steps;
}
function parseRange(x: unknown): Range | null {
  const r = x as Record<string, unknown> | null | undefined;
  const lo = parseTime(r?.lo);
  const hi = parseTime(r?.hi);
  return lo !== null && hi !== null && lo <= hi ? { lo, hi } : null;
}
function parseEta(x: unknown): LaneEta | null {
  const e = x as Record<string, unknown> | null | undefined;
  if (!e || typeof e !== 'object' || !SOURCES.includes(e.source as string)) return null;
  const next = parseRange(e.next);
  const pr = parseRange(e.pr);
  if (!next && !pr) return null;
  const l = e.left as Record<string, unknown> | null | undefined;
  const left = pr && mins(l?.work) && mins(l?.wait) ? { work: l!.work, wait: l!.wait } : null;
  return {
    next,
    pr,
    source: e.source as LaneEta['source'],
    ...(left ? { left: left as { work: number; wait: number } } : {}),
  };
}
function parseBasis(x: unknown): Basis | null {
  const b = x as Record<string, unknown> | null | undefined;
  if (!b || typeof b !== 'object') return null;
  const { reached } = b;
  if (reached !== null && reached !== 'merged' && !isStepPhase(reached)) return null;
  return {
    holds: mins(b.holds) ? (b.holds as number) : null,
    ui: b.ui === true,
    ios: b.ios === true,
    infra: b.infra === true,
    stacked: b.stacked === true,
    reached,
  };
}

export function parseLane(text: string, file: string): LaneFile | LaneProblem {
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    return { file, problem: `not JSON: ${clean((e as Error).message)}` };
  }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { file, problem: 'not an object' };
  if (r.v !== 1) return { file, problem: `v is ${JSON.stringify(r.v)}, want 1` };
  const branch = typeof r.branch === 'string' && BRANCH_RE.test(r.branch) ? r.branch : null;
  if (!branch || `${branch}.json` !== file)
    return { file, problem: 'branch missing or not the file name' };
  if (!(PHASES as readonly unknown[]).includes(r.phase))
    return { file, problem: `phase ${JSON.stringify(r.phase)}` };
  const updatedAt = parseTime(r.updatedAt);
  if (updatedAt === null) return { file, problem: 'updatedAt is not an ISO time' };
  const n = r.needs as Record<string, unknown> | null | undefined;
  const what = str(n?.what);
  return {
    branch,
    session: str(r.session),
    phase: r.phase as Phase,
    step: str(r.step),
    phaseSince: parseTime(r.phaseSince),
    sha: typeof r.sha === 'string' && /^[0-9a-f]{40}$/.test(r.sha) ? r.sha : null,
    pr: Number.isInteger(r.pr) ? (r.pr as number) : null,
    slot: r.slot === 'dev' || r.slot === 'devb' ? r.slot : null,
    needs: what
      ? { what, link: link(n?.link), cmd: str(n?.cmd), unblocks: str(n?.unblocks) }
      : null,
    updatedAt,
    files: Number.isInteger(r.files) && (r.files as number) >= 0 ? (r.files as number) : null,
    plan: parsePlan(r.plan),
    eta: parseEta(r.eta),
    basis: parseBasis(r.basis),
  };
}

export const isProblem = (x: LaneFile | LaneProblem): x is LaneProblem => 'problem' in x;

// Every lane file in <boardDir>/lanes; a missing dir is no lanes, a bad file a problem row.
export function readLanes(boardDir: string): { lanes: LaneFile[]; problems: LaneProblem[] } {
  const dir = join(boardDir, 'lanes');
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch (e) {
    // no dir yet is no lanes; anything else (EACCES, EIO) is a problem, never a quiet "0 lanes"
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { lanes: [], problems: [] };
    return { lanes: [], problems: [{ file: 'lanes/', problem: clean((e as Error).message) }] };
  }
  const lanes: LaneFile[] = [];
  let learned: LaneTime[] | null = null;
  const problems: LaneProblem[] = [];
  for (const f of files.sort()) {
    let text: string;
    try {
      text = readFileSync(join(dir, f), 'utf8');
    } catch (e) {
      problems.push({ file: clean(f), problem: clean((e as Error).message) });
      continue;
    }
    const l = parseLane(text, f);
    if (isProblem(l)) problems.push({ ...l, file: clean(f) });
    else if (l.basis || !l.eta?.pr) lanes.push(l);
    else lanes.push(repredicted(l, (learned ??= finished(boardDir).lanes)));
  }
  return { lanes, problems };
}

// The finished lanes to learn from. An unreadable table costs the prediction, never the lane files or a phase write.
function finished(boardDir: string): { lanes: LaneTime[]; problem: string | null } {
  try {
    return { lanes: learnFrom(boardDir), problem: null };
  } catch (e) {
    return { lanes: [], problem: clean((e as Error).message) };
  }
}

// A file from before predictions holds the step ranges added up, never shown: predicted as of its last write instead,
// or none.
function repredicted(l: LaneFile, lanes: LaneTime[]): LaneFile {
  const f = l.pr ? null : forecast(lanes, l.files, null, l.phase, l.phase, l.updatedAt);
  const eta = {
    next: l.eta!.next,
    pr: f?.pr ?? null,
    source: l.eta!.source,
    left: f?.left ?? null,
  };
  return { ...l, eta: eta.next || eta.pr ? eta : null };
}

// When the PR opens for a lane that has reached `at`, from now. None for a lane off the track (parked, blocked,
// merged), with no file count, or with too little history.
function forecast(
  lanes: LaneTime[],
  files: number | null,
  holds: number | null,
  phase: Phase,
  at: Phase | null,
  now: number,
): { pr: Range; left: { work: number; wait: number } } | null {
  if (files === null || !isStepPhase(phase) || !isStepPhase(at)) return null;
  const r = remaining(lanes, { files, dev: devOf(holds) }, at);
  return (
    r && {
      pr: { lo: now + r.total.lo * 60e3, hi: now + r.total.hi * 60e3 },
      left: { work: Math.round(r.work), wait: Math.round(r.wait) },
    }
  );
}

export type LaneArgs = {
  clear: boolean;
  phase: Phase | null;
  alias?: string; // the name written, when it was an alias
  step: string | null;
  pr: number | null;
  slot: 'dev' | 'devb' | null;
  session: string | null;
  needs: Needs | null;
  plan: { phase: StepPhase; lo: number; hi: number; guess: boolean }[] | null;
  files: number | null;
  etaNext: { lo: number; hi: number; guess: boolean } | null;
  etaPr: { lo: number; hi: number; guess: boolean } | null;
  holds: number | null;
  ui: boolean;
  ios: boolean;
  infra: boolean;
  stacked: boolean;
};

export const LANE_USAGE =
  'usage: pnpm board lane <phase> [--step <text>] [--pr <n>] [--slot dev|devb] [--session <name>]\n' +
  '         [--needs <what> (--link <https url> | --cmd <one-line Mac command>) [--unblocks <text>]]\n' +
  '         [--plan <step>=<lo>-<hi>[?],…] [--files <n> [--holds <n>] [--ui] [--ios] [--infra] [--stacked]]\n' +
  '         [--eta-next <lo>-<hi>[?]] [--eta-pr <lo>-<hi>[?]]\n' +
  '       pnpm board lane --clear\n' +
  `  phase: ${PHASES.join(' | ')} (ready = local)\n` +
  `  step:  ${STEP_PHASES.join(' | ')}; minutes, a trailing ? marks a guess (else measured)\n` +
  '  the plan is kept until replaced; time per step accrues at each phase change; the next step follows from it\n' +
  '  --files predicts the PR time from finished lanes like this one (docs/ops/BOARD-ETA.md), and the plan when\n' +
  '  --plan gives none; --holds is how many dev slots it will take (0: none)\n' +
  '  --eta-next / --eta-pr (minutes from now) win over both';

// `60-90` or `60-90?` (a guess): whole minutes, lo ≤ hi
const RANGE = /^(\d{1,5})-(\d{1,5})(\?)?$/;
function range(v: string, k: string) {
  const m = RANGE.exec(v);
  if (!m || +m[1]! > +m[2]!)
    throw new Error(`${k} wants <lo>-<hi> minutes, lo ≤ hi (e.g. 20-35 or 20-35?)`);
  return { lo: +m[1]!, hi: +m[2]!, guess: !!m[3] };
}
function planSpec(v: string): NonNullable<LaneArgs['plan']> {
  const out: NonNullable<LaneArgs['plan']> = [];
  for (const part of v.split(',')) {
    const bits = part.split('=');
    if (bits.length !== 2)
      throw new Error(`--plan: ${JSON.stringify(part)} wants <step>=<lo>-<hi>`);
    const [phase, r] = bits;
    if (!isStepPhase(phase))
      throw new Error(`--plan: ${JSON.stringify(phase)} is not a step (${STEP_PHASES.join(' ')})`);
    if (out.some((s) => s.phase === phase)) throw new Error(`--plan: ${phase} twice`);
    out.push({ phase, ...range(r ?? '', `--plan ${phase}`) });
  }
  return out;
}

export function parseLaneArgs(argv: string[]): LaneArgs {
  const a: LaneArgs = {
    clear: false,
    phase: null,
    step: null,
    pr: null,
    slot: null,
    session: null,
    needs: null,
    plan: null,
    files: null,
    etaNext: null,
    etaPr: null,
    holds: null,
    ui: false,
    ios: false,
    infra: false,
    stacked: false,
  };
  let what: string | null = null;
  let lnk: string | null = null;
  let cmd: string | null = null;
  let unblocks: string | null = null;
  const val = (i: number, k: string) => {
    const v = argv[i];
    if (v === undefined || v === '') throw new Error(`${k} wants a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (k === '--clear') a.clear = true;
    else if (k === '--step') a.step = val(++i, k);
    else if (k === '--session') a.session = val(++i, k);
    else if (k === '--needs') what = val(++i, k);
    else if (k === '--link') lnk = val(++i, k);
    else if (k === '--cmd') cmd = val(++i, k);
    else if (k === '--unblocks') unblocks = val(++i, k);
    else if (k === '--plan') a.plan = planSpec(val(++i, k));
    else if (k === '--eta-next') a.etaNext = range(val(++i, k), k);
    else if (k === '--eta-pr') a.etaPr = range(val(++i, k), k);
    else if (k === '--files') {
      const v = val(++i, k);
      if (!/^\d{1,5}$/.test(v)) throw new Error('--files wants a number');
      a.files = Number(v);
    } else if (k === '--holds') {
      const v = val(++i, k);
      if (!/^\d{1,2}$/.test(v)) throw new Error('--holds wants a number');
      a.holds = Number(v);
    } else if (k === '--ui') a.ui = true;
    else if (k === '--ios') a.ios = true;
    else if (k === '--infra') a.infra = true;
    else if (k === '--stacked') a.stacked = true;
    else if (k === '--pr') {
      const v = val(++i, k);
      if (!/^\d+$/.test(v)) throw new Error('--pr wants a number');
      a.pr = Number(v);
    } else if (k === '--slot') {
      const v = val(++i, k);
      if (v !== 'dev' && v !== 'devb') throw new Error('--slot wants dev or devb');
      a.slot = v;
    } else if (k.startsWith('--')) throw new Error(`unknown flag ${k}`);
    else if (a.phase === null && (PHASES as readonly string[]).includes(k)) a.phase = k as Phase;
    else if (a.phase === null && phaseAlias(k)) {
      a.phase = phaseAlias(k)!;
      a.alias = k;
    } else throw new Error(`unknown phase or argument ${JSON.stringify(k)}`);
  }
  if (a.clear) {
    const inputs = a.holds !== null || a.ui || a.ios || a.infra || a.stacked;
    if (a.phase || what || a.plan || a.files !== null || inputs || a.etaNext || a.etaPr)
      throw new Error('--clear takes nothing else');
    return a;
  }
  if (!a.phase) throw new Error('a phase is required');
  if (a.files === null && (a.holds !== null || a.ui || a.ios || a.infra || a.stacked))
    throw new Error('--holds, --ui, --ios, --infra and --stacked go with --files');
  if ((lnk || cmd || unblocks) && !what)
    throw new Error('--link, --cmd and --unblocks go with --needs');
  if (what) {
    if (!lnk === !cmd) throw new Error('--needs wants exactly one of --link or --cmd');
    if (lnk && !/^https:\/\/\S+$/.test(lnk)) throw new Error('--link wants an https URL');
    if (cmd && /[\n\r]/.test(cmd)) throw new Error('--cmd must be one line');
    a.needs = { what, link: lnk, cmd, unblocks };
  }
  return a;
}

export type LaneEnv = { branch: string; sha: string | null; session: string | null; now: Date };

// Writes (tmp + rename) or clears this branch's file; returns the one-line echo.
export function writeLane(boardDir: string, a: LaneArgs, env: LaneEnv): string {
  if (!BRANCH_RE.test(env.branch))
    throw new Error(`branch ${JSON.stringify(env.branch)} is not a lane name (${BRANCH_RE})`);
  const dir = join(boardDir, 'lanes');
  const file = join(dir, `${env.branch}.json`);
  if (a.clear) {
    rmSync(file, { force: true });
    return `lane ${env.branch}: cleared`;
  }
  let prev: LaneFile | null = null;
  try {
    const p = parseLane(readFileSync(file, 'utf8'), `${env.branch}.json`);
    if (!isProblem(p)) prev = p;
  } catch {
    // first write
  }
  // `ready` past local would be the queue's READY (merge-ready, the hub's to set), not phase 7: never a step back
  // (a merge counts through a park or a block; a fix back from dev comes through review and may say it again)
  const past = reachedOf(prev) === 'merged' ? 'merged' : prev?.phase;
  if (a.alias && (past === 'dev' || past === 'pr' || past === 'merged'))
    throw new Error(
      `${a.alias} is phase 7, written as ${a.phase}; this lane is at ${past}. Merge-ready (the queue's READY) is the hub's to set`,
    );
  const t = env.now.toISOString();
  const now = env.now.getTime();
  const keepSince = prev && prev.phase === a.phase && prev.phaseSince !== null;
  const phaseSince = keepSince ? prev!.phaseSince! : now;
  const files = a.files ?? prev?.files ?? null;
  const before = carried(prev, a.phase!, now);
  const pr = a.pr ?? before.pr;
  const basis = nextBasis(prev?.basis ?? null, a, before.reached);
  const { lanes, problem } = files === null ? { lanes: [], problem: null } : finished(boardDir);
  const kickoff =
    a.files === null ? null : predict(lanes, { files: a.files, dev: devOf(basis.holds) });
  const steps =
    a.plan ??
    (kickoff &&
      STEP_PHASES.map((phase) => {
        const { lo, hi } = kickoff.phases[phase];
        return { phase, lo: Math.floor(lo), hi: Math.ceil(hi), guess: false };
      }));
  const plan = nextPlan(prev?.plan ?? null, { ...a, plan: steps }, before.spent);
  // its PR open, there is no opening left to predict (a fix back on dev included)
  const f = pr ? null : forecast(lanes, files, basis.holds, a.phase!, before.reached, now);
  const eta = laneEta(plan, a, a.phase!, now - phaseSince, now, f);
  const out = {
    v: 1,
    branch: env.branch,
    session: a.session ?? env.session ?? prev?.session ?? null,
    phase: a.phase,
    step: a.step,
    phaseSince: new Date(phaseSince).toISOString(),
    sha: env.sha,
    pr,
    slot: a.slot ?? (a.phase === prev?.phase ? prev.slot : null),
    needs: a.needs, // cleared by any write without --needs: a stale "needs you" is worse than none
    updatedAt: t,
    files,
    basis,
    plan: plan?.map((s) => ({ ...s })) ?? null,
    eta: eta && {
      next: eta.next && iso(eta.next),
      pr: eta.pr && iso(eta.pr),
      source: eta.source,
      left: eta.left ?? null,
    },
  };
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  renameSync(tmp, file);
  let unrecorded = '';
  if (kickoff) {
    const { holds, ui, ios, infra, stacked } = basis;
    const { work, wait, total, phases } = kickoff;
    const inputs = { files: a.files!, holds, ui, ios, infra, stacked };
    const row = {
      lane: env.branch,
      at: now,
      phase: a.phase!,
      ...inputs,
      work,
      wait,
      total,
      phases,
    };
    try {
      append(join(boardDir, PREDICTIONS), [row]);
    } catch (e) {
      unrecorded = ` · prediction not recorded: ${clean((e as Error).message)}`; // the lane file is written
    }
  }
  const usual = eta?.left ? `${hhmm(now + (eta.left.work + eta.left.wait) * 60e3)} (` : '';
  const prEta = eta?.pr
    ? ` · PR ~${usual}${hhmm(eta.pr.lo)}–${hhmm(eta.pr.hi)}${usual ? ')' : ''}`
    : noTime(a.phase!, pr, files, problem);
  return `lane ${env.branch}: ${a.phase}${a.step ? ` · ${a.step}` : ''}${prEta}${unrecorded}${a.needs ? ` · needs you: ${a.needs.what}` : ''}`;
}

// Why a write has no PR time, for its echo; nothing once the PR is open or the lane is past it.
function noTime(phase: Phase, pr: number | null, files: number | null, problem: string | null) {
  if (pr || phase === 'merged' || phase === 'cleanup') return '';
  if (phase === 'parked' || phase === 'blocked') return ` · no PR time while ${phase}`;
  if (files === null) return ' · no PR time (no file count: --files <n>)';
  if (problem) return ` · no PR time (finished lanes unreadable: ${problem})`;
  return ' · no PR time yet (too few finished lanes measured: pnpm usage lane-times)';
}

const iso = (r: Range) => ({ lo: new Date(r.lo).toISOString(), hi: new Date(r.hi).toISOString() });

// The class a lane learns from: does it expect a dev slot? null: not said
export const devOf = (holds: number | null) => (holds === null ? null : holds > 0);

// The furthest phase the lane in this file is known to have reached; null: not recorded (a file from before `basis`,
// parked or blocked since).
export function reachedOf(l: LaneFile | null): Reached | null {
  if (!l) return 'plan';
  if (l.phase === 'merged' || l.phase === 'cleanup') return 'merged';
  if (l.basis) return l.basis.reached;
  return isStepPhase(l.phase) ? l.phase : null;
}

// What a write inherits from the lane so far: the only reader of the last file's PR number, progress and time spent.
// A new lane on the name inherits none of the three. It is judged by the furthest phase, never the last one written
// (parked and blocked hide that): a step once the last lane is over, or back to plan from anything later.
const TRACK: Reached[] = [...STEP_PHASES, 'merged'];
type Carried = { pr: number | null; reached: Reached | null; spent: Map<StepPhase, number> };
function carried(prev: LaneFile | null, to: Phase, now: number): Carried {
  const far = reachedOf(prev);
  if (isStepPhase(to) && (far === 'merged' || (to === 'plan' && far !== 'plan')))
    return { pr: null, reached: to, spent: new Map() };
  const spent = new Map((prev?.plan ?? []).map((s) => [s.phase, s.spentMs]));
  // on a phase change, the time in the phase just left accrues to its step, so est vs actual records itself
  if (prev && prev.phase !== to && prev.phaseSince !== null && isStepPhase(prev.phase))
    spent.set(prev.phase, (spent.get(prev.phase) ?? 0) + Math.max(0, now - prev.phaseSince));
  const over = to === 'merged' || to === 'cleanup';
  const at: Reached | null = over ? 'merged' : isStepPhase(to) ? to : null;
  const later = at !== null && (far === null || TRACK.indexOf(at) > TRACK.indexOf(far));
  return { pr: prev?.pr ?? null, reached: later ? at : far, spent };
}

// --files sets the inputs afresh; every other write carries them.
function nextBasis(old: Basis | null, a: LaneArgs, reached: Reached | null): Basis {
  const { holds, ui, ios, infra, stacked } = a.files === null && old ? old : a;
  return { holds, ui, ios, infra, stacked, reached };
}

// The plan after this write: --plan replaces it, else the last one carries; each step with its time spent so far.
function nextPlan(old: Step[] | null, a: LaneArgs, spent: Carried['spent']): Step[] | null {
  const base: Omit<Step, 'spentMs'>[] | null = a.plan
    ? a.plan.map((p) => ({
        phase: p.phase,
        lo: p.lo,
        hi: p.hi,
        source: p.guess ? 'guess' : 'measured',
      }))
    : old;
  if (!base) return null;
  return base.map((s) => ({ ...s, spentMs: spent.get(s.phase) ?? 0 }));
}

// When the next step lands, from the plan (the current step's estimate less what it has taken, never below now), and
// when the PR does, from the prediction: never the step ranges added up, which is far too wide. A flag sets its own
// ETA instead. Neither: none (a stale ETA is worse than none). Past `pr` (merged, cleanup) nothing is estimated.
export function laneEta(
  plan: Step[] | null,
  a: Pick<LaneArgs, 'etaNext' | 'etaPr'>,
  phase: Phase,
  inPhaseMs: number,
  now: number,
  f: { pr: Range; left: { work: number; wait: number } } | null = null,
): (LaneEta & { next: Range | null; pr: Range | null }) | null {
  const flag = (f: LaneArgs['etaNext']) =>
    f && { range: { lo: now + f.lo * 60e3, hi: now + f.hi * 60e3 }, guess: f.guess };
  const fNext = flag(a.etaNext);
  const fPr = flag(a.etaPr);
  let next: Range | null = null;
  let pr: Range | null = f?.pr ?? null;
  let guess = false;
  const at = STEP_PHASES.indexOf(phase as StepPhase);
  if (plan && at >= 0) {
    const cur = plan.find((s) => s.phase === phase);
    const spent = (cur?.spentMs ?? 0) + inPhaseMs;
    const left = (m: number) => Math.max(0, m * 60e3 - spent);
    next = cur ? { lo: now + left(cur.lo), hi: now + left(cur.hi) } : { lo: now, hi: now };
    guess = cur?.source === 'guess';
    if (!cur && !plan.some((s) => STEP_PHASES.indexOf(s.phase) > at)) next = null;
  }
  if (fNext) next = fNext.range;
  if (fPr) pr = fPr.range;
  if (!next && !pr) return null;
  // a flag's own `?` decides its part; the plan's guesses count only for what the plan set
  const src = [fNext ? fNext.guess : plan && next ? guess : false, fPr ? fPr.guess : false];
  const source = src.some(Boolean) ? 'guess' : 'measured';
  return { next, pr, source, ...(f && !fPr ? { left: f.left } : {}) };
}
