// `pnpm board eta` with no class: every lane's time ETA beside the usage side (docs/ops/BOARD-ETA.md → Lanes view).
// The usage numbers are the usage CLI's own, read through its modules — burnLines for the header, fitModel's burn for
// the 100% moment, the estimate ledger for a lane's QU — so there is no second projection. The 100% moment is used
// only when the burn rate comes from meter ticks (burn.since set): k alone can be far off the live rate (F436).
// Usage numbers are local only (docs/ops/PUBLIC-CONTENT.md): this prints to stdout and writes nothing.
import { learnFrom, readPredictions, readTimes } from './lane-table.ts';
import { scoreLine, scoreOf, scored } from './lane-view.ts';
import { readLanes, type LaneFile } from './tower/lanes.ts';
import { clean, hhmm } from './tower/fmt.ts';
import { burnLines, hm } from '../usage/burn.ts';
import { readLedger, readManual, readMeter } from '../usage/cli.ts';
import { cachedPRs } from '../usage/gh.ts';
import { current, openEntry, type Entry } from '../usage/ledger.ts';
import { fitModel, type FitModel } from '../usage/model.ts';
import { loadCache } from '../usage/store.ts';

const DONE = new Set(['merged', 'cleanup']);
// a time, with its weekday once it is more than 20 h away (burnLines' own day format)
const when = (t: number, now: number) =>
  Math.abs(t - now) > 20 * 3_600_000
    ? `${new Date(t).toLocaleDateString('en-US', { weekday: 'short' })} ${hm(t)}`
    : hhmm(t);

export interface UsageSide {
  m: FitModel | null; // null: no meter files at all
  entries: Entry[];
}

export function readUsage(usageDir: string, cache: string, now: number): UsageSide {
  const rows = readMeter(usageDir).rows;
  const m = rows.length
    ? fitModel({ rows, manual: readManual(usageDir), calls: loadCache(cache).calls, now })
    : null;
  return { m, entries: current(readLedger(usageDir).rows, cachedPRs(cache)?.prs ?? []) };
}

// When the meter is projected to reach 100%, or why there is no such moment. Ticks only (I5).
export function hundredAt(
  m: FitModel | null,
  now: number,
): { at: number | null; full: boolean; why: string } {
  if (!m) return { at: null, full: false, why: 'no meter readings: nothing flagged' };
  const b = m.burn;
  if (b.resetAt !== null)
    return { at: null, full: false, why: 'no reading since the last reset: nothing flagged' };
  if (b.pct !== null && b.pct >= 100) {
    const until = b.nextReset !== null ? ` until the reset ${when(b.nextReset, now)}` : '';
    return {
      at: now,
      full: true,
      why: `the meter is at 100%: every active lane is frozen${until}`,
    };
  }
  if (b.since === null || b.hoursTo100 === null)
    return {
      at: null,
      full: false,
      why: 'no tick-based rate (k alone is not trusted here): nothing flagged',
    };
  const at = now + b.hoursTo100 * 3_600_000;
  if (b.nextReset !== null && at >= b.nextReset)
    return {
      at: null,
      full: false,
      why: `100% not before the reset (${when(b.nextReset, now)}): nothing flagged`,
    };
  return {
    at,
    full: false,
    why: `100%: ~${when(at, now)} at the tick rate · lanes whose PR ETA passes it are flagged`,
  };
}

const range = (r: { lo: number; hi: number }) => `${hhmm(r.lo)}–${hhmm(r.hi)}`;
const qu = (x: number) => (x >= 10 ? Math.round(x).toString() : x.toFixed(1));

export function laneLine(
  l: LaneFile,
  e: Entry | undefined,
  h: { at: number | null; full: boolean },
  now: number,
) {
  const r = laneRow(l, e, h, now);
  return `  ${r.bits.join(' · ')}${r.flag ? `  ${r.flag}` : ''}`;
}

export function laneRow(
  l: LaneFile,
  e: Entry | undefined,
  h: { at: number | null; full: boolean },
  now: number,
) {
  const bits = [l.branch, l.phase, ...(l.step ? [l.step] : [])];
  const pr = l.eta?.pr ?? null;
  if (l.eta?.next) bits.push(`next ~${range(l.eta.next)}`);
  const late = pr !== null && pr.hi < now;
  bits.push(pr ? `PR ~${range(pr)}${late ? ' late' : ''}` : 'no PR ETA');
  const left = (pr && !late && l.eta?.left) || null;
  if (left) bits.push(`~${left.work} min working + ${left.wait} waiting left`);
  const r = e?.row;
  const active = !DONE.has(l.phase) && l.phase !== 'parked';
  // the hint only where an estimate is due: an active lane (FEATURE-WORKFLOW's kickoff estimate)
  bits.push(
    r
      ? `est ${qu(r.qu)} QU (${qu(r.lo)}–${qu(r.hi)})`
      : active
        ? `no estimate (pnpm usage estimate --lane ${l.branch} …)`
        : 'no estimate',
  );
  let flag = '';
  if (active && h.full) flag = 'AT 100%';
  else if (active && h.at !== null && pr && !late) {
    if (pr.lo > h.at) flag = 'AFTER 100%';
    else if (pr.hi > h.at) flag = 'may pass 100%';
  }
  return {
    branch: l.branch,
    phase: l.phase,
    bits,
    flag: flag || null,
    late,
    pr,
    left,
    qu: r ? { qu: r.qu, lo: r.lo, hi: r.hi } : null,
  };
}

const shownLanes = (board: string) => {
  const { lanes, problems } = readLanes(board);
  return {
    problems,
    shown: lanes.filter((l) => !DONE.has(l.phase)).sort((a, b) => a.branch.localeCompare(b.branch)),
  };
};

// An unreadable table costs the score, never the lanes.
function scoreNow(board: string) {
  try {
    const score = scoreOf(scored(readTimes(board).lanes, readPredictions(board)));
    return { score, line: scoreLine(score, learnFrom(board).length), problem: null };
  } catch (e) {
    const problem = clean((e as Error).message);
    return { score: null, line: `PR times: score not read (${problem})`, problem };
  }
}

export function lanesJson(board: string, u: UsageSide, now: number) {
  const h = hundredAt(u.m, now);
  const { shown, problems } = shownLanes(board);
  const { score, problem } = scoreNow(board);
  return {
    hundred: h,
    lanes: shown.map((l) => laneRow(l, openEntry(u.entries, l.branch), h, now)),
    problems,
    score,
    ...(problem ? { scoreProblem: problem } : {}),
  };
}

export function lanesView(board: string, u: UsageSide, now: number): string {
  const out: string[] = [];
  out.push(...(u.m ? burnLines(u.m, null, now) : ['BURN unknown (no meter readings)']));
  const h = hundredAt(u.m, now);
  out.push(h.why);
  const { shown, problems } = shownLanes(board);
  out.push(`LANES${shown.length ? '' : ' none'}`);
  for (const l of shown) out.push(laneLine(l, openEntry(u.entries, l.branch), h, now));
  for (const p of problems) out.push(`  ${p.file}: ${p.problem}`);
  out.push(scoreNow(board).line);
  out.push('one job: pnpm board eta <class> [context] (docs/ops/BOARD-ETA.md)');
  return out.join('\n');
}
