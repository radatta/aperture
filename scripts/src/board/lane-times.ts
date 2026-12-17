// Finished lanes' rows for the lane-time table, and a running lane's clock so far, from the usage cache
// (docs/ops/BOARD-ETA.md → Lane time). It reads call times and phase marks only. `pnpm usage lane-times` and
// `pnpm board eta-lane` load it; `pnpm board lane` never does.
import { IOS_SLOW_PATHS } from '../devcheck/scenarios/ios-paths.ts';
import { globMatch } from '../devcheck/glob.ts';
import { OPEN_WAIT_MS } from '../bot/lock-events.ts';
import type { PR } from '../usage/gh.ts';
import type { PhaseLogRow } from '../usage/phaselog.ts';
import { LOG_SLACK_MS, attribute, prTable, type Attribution } from '../usage/prs.ts';
import type { Loaded } from '../usage/store.ts';
import { GAP_MS, laneClock, type Clock, type ClockIn, type Iv } from './lane-clock.ts';
import type { SkipRow, TimeRow } from './lane-table.ts';
import { waitsOf } from './retro.ts';
import { isStepPhase } from './tower/steps.ts';

// Fewer marks or calls than these and the phases are guesswork: the lane gets a skip row, not a clock.
export const MIN_MARKS = 3;
export const MIN_CALLS = 10;

export type Sources = {
  loaded: Loaded;
  phaseLog: PhaseLogRow[];
  events: Record<string, unknown>[]; // every day's board history: a wait can be older than yesterday
  hub: string;
};
type World = {
  a: Attribution;
  activity: number[];
  jobs: Map<string, Iv[]>;
  slots: Map<string, Iv[]>;
  held: Map<string, Iv[]>;
};

const push = (m: Map<string, Iv[]>, k: string, iv: Iv) => {
  const l = m.get(k);
  if (l) l.push(iv);
  else m.set(k, [iv]);
};

export function world(s: Sources): World {
  const jobs = new Map<string, Iv[]>();
  const locks: Record<string, unknown>[] = [];
  for (const e of s.events) {
    const t = Date.parse(String(e?.t));
    if (!Number.isFinite(t) || typeof e.branch !== 'string') continue;
    if (e.kind === 'job' && typeof e.wallSec === 'number')
      push(jobs, e.branch, [t - e.wallSec * 1000, t]);
    else if (e.kind === 'devlock') locks.push(e);
  }
  const slots = new Map(
    [...waitsOf(locks, OPEN_WAIT_MS)].map(([b, ws]) => [b, ws.map((w) => w.iv)]),
  );
  const held = new Map<string, Iv[]>();
  const open = new Map<string, number>();
  for (const r of [...s.phaseLog].sort((x, y) => x.ts - y.ts)) {
    const from = open.get(r.lane);
    const stopped = r.to === 'blocked' || r.to === 'parked';
    if (stopped && from === undefined) open.set(r.lane, r.ts);
    else if (!stopped && from !== undefined) {
      push(held, r.lane, [from, r.ts]);
      open.delete(r.lane);
    }
  }
  for (const [lane, from] of open) push(held, lane, [from, Infinity]);
  const activity = s.loaded.calls.map((c) => c.ts).sort((x, y) => x - y);
  return { a: attribute(s.loaded, s.hub, s.phaseLog), activity, jobs, slots, held };
}

// One lane's clock from its first call after `from` up to `to`. `from` is the last merge on a reused name: calls that
// clean that lane up come after it too, so this one starts with the run of calls that holds its first plan mark.
function clockOf(w: World, branch: string, from: number, to: number) {
  const mine = w.a.calls.filter((c) => c.role === 'lane' && c.lane === branch && c.ts > from);
  const all = mine
    .filter((c) => c.ts <= to)
    .map((c) => c.ts)
    .sort((x, y) => x - y);
  if (!all.length) return null;
  const tracks = [...new Set(mine.filter((c) => c.ts <= to).map((c) => c.track))];
  const found = tracks
    .flatMap((t) => w.a.markers.get(t) ?? [])
    .filter((m) => m.kind === 'lane-phase' && m.ts > from && m.ts <= to);
  let first = 0;
  const plan = found.filter((m) => m.phase === 'plan').map((m) => m.ts);
  if (Number.isFinite(from) && plan.length) {
    first = Math.max(
      0,
      all.findLastIndex((t) => t <= Math.min(...plan)),
    );
    while (first > 0 && all[first]! - all[first - 1]! <= GAP_MS) first--;
  }
  const calls = all.slice(first);
  const start = calls[0]!;
  const steps = tracks
    .flatMap((t) => w.a.timelines.get(t) ?? [])
    // a session older than this cycle brings its earlier marks: not this lane's
    .filter((s) => s.ts >= start - LOG_SLACK_MS && s.ts <= to && isStepPhase(s.phase))
    .sort((x, y) => x.ts - y.ts) as ClockIn['steps'];
  const own = found.filter((m) => m.ts >= start - LOG_SLACK_MS);
  const said = own.filter((m) => m.src !== 'log');
  // the phase log repeats a change the transcript has: one mark
  const repeat = (m: (typeof own)[number]) =>
    said.some((x) => x.phase === m.phase && Math.abs(x.ts - m.ts) <= LOG_SLACK_MS);
  const marks = said.length + own.filter((m) => m.src === 'log' && !repeat(m)).length;
  const iv = (m: Map<string, Iv[]>) => m.get(branch) ?? [];
  const clock = laneClock({
    start,
    opened: to,
    calls,
    steps,
    jobs: iv(w.jobs),
    slots: iv(w.slots),
    held: iv(w.held),
    activity: w.activity,
  });
  return { start, calls: calls.length, marks, last: calls.at(-1)!, clock };
}

// A row for every merged PR not in `have`. One with no opening time waits for the next run.
export function buildTimes(
  s: Sources,
  prs: PR[],
  since: number,
  have: Set<number>,
): (TimeRow | SkipRow)[] {
  const w = world(s);
  const previous = (p: PR) =>
    Math.max(
      -Infinity,
      ...prs.filter((x) => x.branch === p.branch && x.mergedAt < p.mergedAt).map((x) => x.mergedAt),
    );
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  return prTable(w.a, prs, since).flatMap((r): (TimeRow | SkipRow)[] => {
    const pr = byNumber.get(r.number)!;
    const opened = pr.createdAt;
    if (have.has(r.number) || opened === undefined) return [];
    const id = { pr: r.number, branch: r.branch, opened };
    const c = clockOf(w, r.branch, previous(pr), opened);
    if (!c || c.calls < MIN_CALLS) return [{ ...id, skip: 'few calls' }];
    if (c.marks < MIN_MARKS) return [{ ...id, skip: 'few phase marks' }];
    return [
      {
        ...id,
        start: c.start,
        files: r.files,
        lines: r.lines,
        ui: r.ui,
        ios: pr.files.some((f) => IOS_SLOW_PATHS.some((g) => globMatch(g, f))),
        infra: pr.files.some((f) => /^(cdk|\.github)\//.test(f)),
        dev: r.devRuns > 0,
        ...c.clock,
      },
    ];
  });
}

export type Live = { start: number; last: number; clock: Clock };
// A running lane's clock up to now; its cycle starts after the branch's last merged PR.
export function liveClock(s: Sources, prs: PR[], branch: string, now: number): Live | null {
  const from = Math.max(
    -Infinity,
    ...prs.filter((p) => p.branch === branch).map((p) => p.mergedAt),
  );
  return clockOf(world(s), branch, from, now);
}
