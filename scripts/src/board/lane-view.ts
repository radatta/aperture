// What `pnpm board eta-lane` and `eta-score` print, and the score itself: each prediction made at a kickoff against
// what its lane then took (docs/ops/BOARD-ETA.md → Lane time). Pure: rows and times in, text out.
import type { PR } from '../usage/gh.ts';
import { cycleOf } from '../usage/ledger.ts';
import { median } from '../usage/stats.ts';
import type { Clock } from './lane-clock.ts';
import {
  MIN_LANES,
  inRange,
  miss,
  type Backtest,
  type Est,
  type Left,
  type LaneTime,
  type Prediction,
} from './lane-predict.ts';
import type { PredictionRow, SkipRow, TimeRow } from './lane-table.ts';
import { reachedOf, type LaneFile, type LaneProblem } from './tower/lanes.ts';
import { hhmm } from './tower/fmt.ts';
import { STEP_PHASES, isStepPhase, type StepPhase } from './tower/steps.ts';

const r0 = (x: number) => Math.round(x).toString();
const est = (e: Est) => `${r0(e.point)} min (${r0(e.lo)}–${r0(e.hi)})`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const x2 = (f: number) => `×${f.toFixed(2)}`;
const DAY = 86_400_000;
// a time, with its weekday once it isn't today's
const at = (t: number, now: number) =>
  t - now < DAY && new Date(t).getDate() === new Date(now).getDate()
    ? hhmm(t)
    : `${new Date(t).toLocaleDateString('en-US', { weekday: 'short' })} ${hhmm(t)}`;
const UNPREDICTED =
  'not predicted: time parked or blocked, and hours when no session works; the PR time moves by that long';
export const tooFew = (n: number) =>
  `no prediction: ${n} finished lanes measured, ${MIN_LANES} needed (pnpm usage lane-times)`;
const heldRate = (b: Backtest | null) =>
  b
    ? `a range like this held ${pct(b.total.held)} of ${b.total.lanes} past lanes`
    : 'too few past lanes to say how often such a range holds';

// A lane about to start.
export function kickoffView(p: Prediction, b: Backtest | null, what: string, now: number): string {
  const when = (m: number) => at(now + m * 60e3, now);
  return [
    `PR ~${when(p.total.point)} if it starts now: usually ${r0(p.total.point)} min, range ${r0(p.total.lo)}–${r0(p.total.hi)} (${when(p.total.lo)}–${when(p.total.hi)}); ${heldRate(b)}`,
    `working ${est(p.work)}, by phase:`,
    ...STEP_PHASES.map((k) => `  ${k.padEnd(7)}${est(p.phases[k])}`),
    '  (the usual minutes add up to the work; never add the ranges)',
    `waiting ${est(p.wait)}: dev slots, CI, answers`,
    UNPREDICTED,
    `from ${p.lanes} finished lanes; ${what}`,
  ].join('\n');
}

export type Running = {
  lane: LaneFile;
  reached: StepPhase;
  left: Left | null;
  clock: Clock | null; // null: the usage cache has no call of this lane's
  seenTo: number | null; // the newest call in the cache
  prsFetchedAt: number | null; // the list of merged PRs, which says where an earlier lane on the name ended; null: none
  earlier: boolean; // a lane on the name ended after that fetch, so the clock may hold its time
  backtest: Backtest | null;
  lanes: number; // finished lanes that reached this phase
};
// Minutes already spent since the furthest phase was first reached: what its remainder counts from.
export const spentIn = (c: Clock | null, reached: StepPhase) =>
  c?.after[reached] ?? { work: 0, live: 0 };

// A running lane: the phases behind it as they went, the rest predicted again.
export function runningView(r: Running, now: number): string {
  const { lane, left, clock } = r;
  const out: string[] = [];
  const stopped = !isStepPhase(lane.phase);
  if (!left)
    out.push(
      `${lane.branch} · ${lane.phase}: no prediction: ${r.lanes} finished lanes reached ${r.reached}, ${MIN_LANES} needed (pnpm usage lane-times)`,
    );
  else {
    const usual = left.work + left.wait;
    const when = (m: number) => at(now + m * 60e3, now);
    const head = stopped
      ? `${lane.branch} is ${lane.phase}: no PR time until it resumes; then usually ${r0(usual)} min, range ${r0(left.total.lo)}–${r0(left.total.hi)}`
      : `${lane.branch} · ${lane.phase}: PR ~${when(usual)}, usually ${r0(usual)} min left, range ${r0(left.total.lo)}–${r0(left.total.hi)} (${when(left.total.lo)}–${when(left.total.hi)})`;
    out.push(`${head}; ${heldRate(r.backtest)}`);
  }
  out.push('working minutes by phase:');
  for (const k of STEP_PHASES) {
    const took = clock?.phases[k]?.work;
    const more = left?.phases[k];
    const bits = [
      took === undefined ? null : `${more === undefined ? 'took' : 'so far'} ${r0(took)}`,
      more === undefined ? null : `~${r0(more)} left`,
    ].filter(Boolean);
    out.push(`  ${k.padEnd(7)}${bits.join(' · ') || '–'}`);
  }
  const w = clock?.wait;
  if (left) out.push(`waiting ~${r0(left.wait)} min left: dev slots, CI, answers`);
  if (clock && w)
    out.push(
      `so far: working ${r0(clock.work)} min; waiting ${r0(w.slot + w.other)} (dev slot ${r0(w.slot)}, other ${r0(w.other)}), parked or blocked ${r0(w.held)}, nobody working ${r0(w.quiet)}`,
    );
  else
    out.push(
      'so far: no call of this lane in the usage cache yet (pnpm usage scan), so none taken off',
    );
  if (clock && (r.prsFetchedAt === null || r.earlier))
    out.push(
      `${r.earlier ? 'a lane on this name ended since the merged PRs were last fetched' : 'no list of merged PRs'}, so the time so far may include an earlier lane on this name (pnpm usage lane-times fetches the list)`,
    );
  if (r.seenTo !== null && now - r.seenTo > 10 * 60e3)
    out.push(`the usage cache ends at ${at(r.seenTo, now)}: pnpm usage scan brings it up to date`);
  out.push(UNPREDICTED);
  return out.join('\n');
}

// How long before a lane's first call its kickoff prediction may have been made.
const START_SLACK_MS = 10 * 60e3;
export type Scored = { row: TimeRow; p: PredictionRow; late: boolean };

// Each finished lane with the first prediction made in its own run: never a later one, nor an earlier lane's on the
// same branch name.
export function scored(times: TimeRow[], predictions: PredictionRow[]): Scored[] {
  return times.flatMap((row) => {
    const p = predictions
      .filter(
        (x) => x.lane === row.branch && x.at >= row.start - START_SLACK_MS && x.at < row.opened,
      )
      .sort((a, b) => a.at - b.at)[0];
    return p ? [{ row, p, late: p.phase !== 'plan' }] : [];
  });
}

const took = (r: LaneTime) => r.work + r.wait.slot + r.wait.other;
export type Score = {
  lanes: number; // predicted at the kickoff, and finished
  late: number; // first predicted after plan: listed, never scored
  work: { factor: number; held: number } | null;
  total: { factor: number; held: number } | null;
  files: number | null; // merged files over the kickoff's count, the typical lane
  class: number; // lanes whose dev check didn't match the kickoff's --holds
};
export function scoreOf(s: Scored[]): Score {
  const on = s.filter((x) => !x.late);
  const of = (actual: (x: Scored) => number, e: (x: Scored) => Est) =>
    on.length
      ? {
          factor: Math.exp(median(on.map((x) => miss(actual(x), e(x).point)))),
          held: on.filter((x) => inRange({ actual: actual(x), est: e(x) })).length,
        }
      : null;
  return {
    lanes: on.length,
    late: s.length - on.length,
    work: of(
      (x) => x.row.work,
      (x) => x.p.work,
    ),
    total: of(
      (x) => took(x.row),
      (x) => x.p.total,
    ),
    files: on.length ? median(on.map((x) => x.row.files / Math.max(1, x.p.files))) : null,
    class: on.filter((x) => x.p.holds !== null && x.p.holds > 0 !== x.row.dev).length,
  };
}

export function scoreLine(s: Score, learned: number): string {
  if (learned < MIN_LANES) return `PR times: ${tooFew(learned)}`;
  if (!s.total) return `PR times: predicted from ${learned} finished lanes; none scored yet`;
  return `PR times: ${s.lanes} kickoff predictions scored, typical miss ${x2(s.total.factor)}, range held ${s.total.held} of ${s.lanes} (pnpm board eta-score)`;
}

export const scoredLine = ({ row, p, late }: Scored) =>
  `PR ${row.pr} ${row.branch}: predicted ${est(p.total)}, took ${r0(took(row))}${inRange({ actual: took(row), est: p.total }) ? '' : ', outside the range'}; work ${r0(p.work.point)} → ${r0(row.work)}${row.files === p.files ? '' : `; files ${p.files} → ${row.files}`}${late ? `; predicted late, in ${p.phase}: not scored` : ''}`;

export function scoreView(s: Scored[], learned: number): string {
  const k = scoreOf(s);
  const out = [scoreLine(k, learned)];
  if (k.work && k.total) {
    out.push(
      `  working time: typical miss ${x2(k.work.factor)}, range held ${k.work.held} of ${k.lanes}`,
      `  the kickoff's own inputs: files came out ${x2(k.files!)} of its count; dev check not as --holds said in ${k.class}`,
    );
  }
  if (k.late) out.push(`  ${k.late} first predicted after plan: listed, not scored`);
  return [...out, ...s.map((x) => `  ${scoredLine(x)}`)].join('\n');
}

export function backtestView(b: Backtest | null, learned: number): string {
  if (!b) return `backtest: too few finished lanes (${learned})`;
  const row = (name: string, x: { factor: number; held: number }) =>
    `  ${name.padEnd(28)}typical miss ${x2(x.factor)}, range held ${pct(x.held)}`;
  const one = (name: string, f: number, rule: number) =>
    `  ${name.padEnd(28)}typical miss ${x2(f)}${f <= rule ? ': the rule does NOT beat it' : ''}`;
  return [
    `backtest: ${b.work.lanes} lanes, each predicted only from lanes whose PR opened before it started (merged file counts, so a kickoff's rough count does worse)`,
    row('working time', b.work),
    row('work + ordinary waiting', b.total),
    'one number for every lane, for comparison:',
    one('working time', b.oneNumber.work, b.work.factor),
    one('work + ordinary waiting', b.oneNumber.total, b.total.factor),
    'by phase, working minutes:',
    ...STEP_PHASES.map(
      (k) =>
        `  ${k.padEnd(7)}off by ${r0(b.phases[k].minutes)} min, range held ${pct(b.phases[k].held)}`,
    ),
  ].join('\n');
}

// What the two tables lack, from local files only: a merged PR that was predicted but never measured, and a lane past
// plan with no prediction. Only lanes whose file this code wrote (`basis`) are asked for one. What it can't tell is a
// gap too: no PR list, a lane file it can't read, or a lane over or gone since the list was fetched, which may have
// merged (an abandoned one clears with the next fetch), or gone at a time nothing recorded. A new lane on the name
// doesn't hide that of the last.
export function scoreGaps(o: {
  times: TimeRow[];
  skipped: SkipRow[];
  predictions: PredictionRow[];
  prs: { prs: PR[]; fetchedAt: number } | null;
  lanes: LaneFile[];
  problems: LaneProblem[];
  ended: (lane: string, since: number) => number | null; // when a lane on the name last ended; null: not known
}): string[] {
  const have = new Set([...o.times, ...o.skipped].map((r) => r.pr));
  const unmeasured = new Map<number, string>();
  const open = new Set<string>();
  const prs = o.prs?.prs ?? [];
  // by the furthest phase: a lane parked or blocked after its merge is over too
  const over = new Map(
    o.lanes.filter((l) => reachedOf(l) === 'merged').map((l) => [l.branch, l.updatedAt]),
  );
  const running = new Set([
    ...o.lanes.map((l) => l.branch).filter((b) => !over.has(b)),
    ...o.problems.map((p) => p.file.replace(/\.json$/, '')),
  ]);
  const unseen = new Map<string, string>();
  for (const p of o.predictions) {
    const { pr } = cycleOf(p.lane, p.at, prs);
    if (!pr) {
      open.add(p.lane);
      if (!o.prs) continue;
      const at = over.get(p.lane) ?? o.ended(p.lane, p.at);
      if (at !== null) {
        if (o.prs.fetchedAt <= at)
          unseen.set(
            p.lane,
            'over or gone since the merged PRs were last fetched, so it may have merged → pnpm usage lane-times',
          );
      } else if (!running.has(p.lane))
        unseen.set(
          p.lane,
          "no lane file, and the phase log doesn't say when it went → pnpm usage lane-times; if it was abandoned, delete its row in lane-predictions.jsonl",
        );
    } else if (!have.has(pr.number)) unmeasured.set(pr.number, p.lane);
  }
  return [
    ...(!o.prs && o.predictions.length
      ? ['no list of merged PRs (cache/prs.json missing or unreadable) → pnpm usage lane-times']
      : []),
    ...o.problems.map((p) => `lanes/${p.file}: unreadable (${p.problem}), not checked`),
    ...[...unseen].map(([lane, why]) => `${lane}: ${why}`),
    ...[...unmeasured].map(
      ([n, lane]) => `${lane}: PR ${n} merged with no measured time → pnpm usage lane-times`,
    ),
    ...(o.times.length < MIN_LANES ? [] : o.lanes)
      .filter((l) => l.basis && isStepPhase(l.phase) && l.phase !== 'plan' && !open.has(l.branch))
      // its PR merged since: that cycle is the line above's, not this one's
      .filter((l) => !prs.some((p) => p.branch === l.branch && p.mergedAt >= l.updatedAt))
      .map(
        (l) =>
          `${l.branch}: no PR time predicted (phase ${l.phase}) → pnpm board lane ${l.phase} --files <n> --holds <n>`,
      ),
  ];
}
