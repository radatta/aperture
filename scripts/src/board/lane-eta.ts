// `pnpm board eta-lane` and `eta-score` (docs/ops/BOARD-ETA.md → Lane time): the reads behind lane-view.ts's text.
// A lane about to start needs only the local tables; a running one also reads the usage cache, for the time it has
// taken so far. Neither scans, fetches or writes.
import { execFileSync } from 'node:child_process';
import { env, hubName, readEvents, readPhaseLog } from '../usage/cli.ts';
import { cachedPRs } from '../usage/gh.ts';
import { loadCache } from '../usage/store.ts';
import { backtest, predict, reachedBy, remaining } from './lane-predict.ts';
import { learnFrom, readPredictions, readTimes } from './lane-table.ts';
import { liveClock } from './lane-times.ts';
import {
  backtestView,
  kickoffView,
  runningView,
  scoreGaps,
  scoreOf,
  scoreView,
  scored,
  spentIn,
  tooFew,
  type Running,
} from './lane-view.ts';
import { devOf, reachedOf, readLanes } from './tower/lanes.ts';

type Flags = Record<string, string>;
const INPUTS = ['holds', 'ui', 'ios', 'infra', 'stacked'];
const count = (flags: Flags, k: string, re: RegExp) => {
  if (!(k in flags)) return null;
  if (!re.test(flags[k]!)) throw new Error(`--${k} wants a number`);
  return Number(flags[k]);
};

function currentBranch(): string {
  const cwd = process.env.INIT_CWD ?? process.cwd(); // where it was typed: pnpm runs scripts from the root
  const b = execFileSync('git', ['-C', cwd, 'branch', '--show-current'], {
    encoding: 'utf8',
  }).trim();
  if (!b) throw new Error('eta-lane: not on a branch: name the lane, or give --files <n>');
  return b;
}

// When a lane on this name last ended (merged, in cleanup, or its file gone) at or after `since`, by the phase log;
// null: it doesn't say.
const endedIn = (log: ReturnType<typeof readPhaseLog>) => (lane: string, since: number) =>
  log.findLast(
    (r) =>
      r.lane === lane &&
      (r.to === null || r.to === 'merged' || r.to === 'cleanup') &&
      r.ts >= since,
  )?.ts ?? null;

export function etaLane(board: string, branch: string | undefined, flags: Flags, now: number) {
  const json = 'json' in flags;
  const files = count(flags, 'files', /^[1-9]\d{0,4}$/);
  const holds = count(flags, 'holds', /^\d{1,2}$/);
  const lanes = learnFrom(board);
  if (files !== null) {
    if (branch) throw new Error('eta-lane: a branch or --files, not both');
    const p = predict(lanes, { files, dev: devOf(holds) });
    if (json) return JSON.stringify({ prediction: p, backtest: backtest(lanes) });
    if (!p) return tooFew(lanes.length);
    const with_ = INPUTS.slice(1).filter((k) => k in flags);
    const what = [
      `${files} files`,
      holds === null
        ? 'dev hold not said'
        : holds
          ? `${holds} dev hold${holds > 1 ? 's' : ''}`
          : 'no dev hold',
      ...(with_.length ? [`${with_.join(', ')} recorded, not used by the rule`] : []),
    ].join(', ');
    return kickoffView(p, backtest(lanes), what, now);
  }
  const stray = INPUTS.filter((k) => k in flags);
  if (stray.length) throw new Error(`eta-lane: --${stray[0]} goes with --files`);
  const name = branch ?? currentBranch();
  const lane = readLanes(board).lanes.find((l) => l.branch === name);
  if (!lane)
    throw new Error(`eta-lane: no lane file for ${name} (a lane about to start: --files <n>)`);
  const far = reachedOf(lane);
  if (far === 'merged')
    return json
      ? JSON.stringify({ lane: name, phase: lane.phase, reached: far })
      : `${name} is ${lane.phase}: its PR has opened`;
  if (lane.pr)
    return json
      ? JSON.stringify({ lane: name, phase: lane.phase, pr: lane.pr })
      : `${name} · ${lane.phase}: PR ${lane.pr} has opened, so there is no PR time left to predict`;
  if (lane.files === null)
    throw new Error(
      `eta-lane: ${name} has no file count: pnpm board lane ${lane.phase} --files <n>`,
    );
  const e = env();
  const loaded = loadCache(e.cache);
  const seenTo = loaded.calls.reduce((m, c) => Math.max(m, c.ts), -Infinity);
  const prs = cachedPRs(e.cache);
  const phaseLog = readPhaseLog(e.usageDir);
  const live = liveClock(
    {
      loaded,
      phaseLog,
      events: readEvents(board) as unknown as Record<string, unknown>[],
      hub: hubName(),
    },
    prs?.prs ?? [],
    name,
    Math.min(now, seenTo), // past the cache's end nothing is known: never counted as this lane's waiting
  );
  const reached = far ?? 'plan'; // not recorded: the whole lane, so late rather than early
  const clock = live?.clock ?? null;
  const q = { files: lane.files, dev: devOf(lane.basis?.holds ?? null) };
  const left = remaining(lanes, q, reached, spentIn(clock, reached));
  const r: Running = {
    lane,
    reached,
    left,
    clock,
    seenTo: Number.isFinite(seenTo) ? seenTo : null,
    prsFetchedAt: prs?.fetchedAt ?? null,
    earlier: !!prs && endedIn(phaseLog)(name, prs.fetchedAt) !== null,
    backtest: backtest(lanes),
    lanes: reachedBy(lanes, reached),
  };
  if (!json) return runningView(r, now);
  const { phase } = lane;
  return JSON.stringify({
    lane: name,
    phase,
    reached,
    left,
    clock,
    seenTo: r.seenTo,
    prsFetchedAt: r.prsFetchedAt,
    earlier: r.earlier,
    backtest: r.backtest,
  });
}

export function etaScore(board: string, flags: Flags): string {
  const { lanes: times, skipped } = readTimes(board);
  const predictions = readPredictions(board);
  const json = 'json' in flags;
  if ('check' in flags) {
    if ('backtest' in flags) throw new Error('eta-score: --check or --backtest, not both');
    const e = env();
    const ended = endedIn(readPhaseLog(e.usageDir));
    const prs = cachedPRs(e.cache);
    const gaps = scoreGaps({ times, skipped, predictions, prs, ended, ...readLanes(board) });
    if (gaps.length) process.exitCode = 1;
    if (json) return JSON.stringify({ gaps });
    return gaps.length ? gaps.map((g) => `gap: ${g}`).join('\n') : 'lane times: no gaps';
  }
  const s = scored(times, predictions);
  const b = 'backtest' in flags ? backtest(learnFrom(board)) : null;
  if (json) return JSON.stringify({ score: scoreOf(s), lanes: s, backtest: b });
  const view = scoreView(s, learnFrom(board).length);
  return 'backtest' in flags ? `${view}\n${backtestView(b, times.length)}` : view;
}
