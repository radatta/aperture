// `pnpm board retro`'s only I/O (docs/ops/SESSION-BOARD.md → Retro): named files in named dirs, one gh call, and the
// report written by tmp + rename. Read-only on every source: it never writes the board, the usage dir, the archive
// or queue.json. Loaded by the board CLI's entry block for `retro` only, so heavy.sh's cold path never pays for it.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { boardDir } from '../bot/lock-cache.ts';
import { OPEN_WAIT_MS } from '../bot/lock-events.ts';
import { TTL_MS } from '../bot/lock.ts';
import { paceLimitsOf } from '../lane/pace.ts';
import { isVoid, parseLedger, type EstRow } from '../usage/ledger.ts';
import { parseMeter, type MeterRow } from '../usage/meter.ts';
import { parsePhaseLog } from '../usage/phaselog.ts';
import {
  dayNames,
  lanesIn,
  parseWindow,
  reportName,
  retro,
  type Inputs,
  type Win,
} from './retro.ts';
import { parseQueue } from './tower/queue.ts';
import { readPrs } from './tower/prs.ts';

export const GH_LIMIT = 1000;
const GH_FIELDS =
  'number,title,headRefName,state,mergedAt,createdAt,headRefOid,mergeCommit,url,isDraft,isCrossRepository';
export const ghArgs = (w: Win) => [
  'pr',
  'list',
  '--state',
  'merged',
  '--search',
  // a day early: gh's merged: qualifier is a UTC date; rows are kept by their own mergedAt
  `merged:>=${new Date(w.since - 86400e3).toISOString().slice(0, 10)}`,
  '--limit',
  String(GH_LIMIT),
  '--json',
  GH_FIELDS,
];

export type Gh = (args: string[]) => string;
export const realGh: Gh = (args) =>
  execFileSync('gh', args, {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 8 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export type Dirs = { board: string; usage: string; notes: string; repo: string; limits: string };
export function dirsFrom(board: string, env: NodeJS.ProcessEnv = process.env): Dirs {
  const notes = dirname(board);
  return {
    board,
    notes,
    usage: env.APERTURE_USAGE_DIR || join(notes, 'usage'),
    repo: dirname(notes),
    limits: env.APERTURE_LIMITS_JSON || resolve(import.meta.dirname, '../../board/limits.json'),
  };
}

const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
const list = (d: string) => {
  try {
    return readdirSync(d).sort();
  } catch {
    return null;
  }
};

// Every row of a series over the window's day names; a torn line is counted, never fatal.
function series(dir: string, prefix: string, w: Win, skipped: Record<string, number>): unknown[] {
  const out: unknown[] = [];
  for (const d of dayNames(w)) {
    const text = read(join(dir, `${prefix}-${d}.jsonl`));
    if (text === null) continue;
    for (const l of text.split('\n')) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        skipped[prefix] = (skipped[prefix] ?? 0) + 1;
      }
    }
  }
  return out;
}

export function collect(dirs: Dirs, w: Win, gh: Gh | null): Inputs {
  const skipped: Record<string, number> = {};
  const hist = join(dirs.board, 'history');
  const limits = (() => {
    try {
      return JSON.parse(read(dirs.limits) ?? 'null') as Record<string, unknown> | null;
    } catch {
      return null;
    }
  })();
  const hard = (limits?.watchers as { usage?: { hardPct?: unknown } } | undefined)?.usage?.hardPct;

  let meter: MeterRow[] | null = null;
  for (const d of dayNames(w)) {
    const text = read(join(dirs.usage, `meter-${d}.jsonl`));
    if (text === null) continue;
    const m = parseMeter(text);
    meter = [...(meter ?? []), ...m.rows];
    if (m.bad) skipped.meter = (skipped.meter ?? 0) + m.bad;
  }
  meter?.sort((a, b) => a.ts - b.ts);
  const led = parseLedger(read(join(dirs.usage, 'estimates.jsonl')) ?? '');
  if (led.bad.length) skipped.estimates = led.bad.length;

  const q = parseQueue(read(join(dirs.board, 'queue.json')));
  let prs: Inputs['prs'] = null;
  if (gh) {
    try {
      const { list, forks } = readPrs(gh(ghArgs(w)));
      prs = { list, limitHit: list.length + forks >= GH_LIMIT }; // gh's page counts the fork rows readPrs drops
    } catch (e) {
      // execFileSync's message is "Command failed: gh …"; the reason is gh's own stderr
      const x = e as { stderr?: unknown; message?: unknown };
      const why = [x.stderr, x.message].map((m) => (typeof m === 'string' ? m : '')).join('\n');
      prs = {
        error:
          why
            .split('\n')
            .find((l) => l.trim())
            ?.trim()
            .slice(0, 120) ?? 'failed',
      };
    }
  }

  const i: Inputs = {
    w,
    samples: series(hist, 'samples', w, skipped),
    events: series(hist, 'events', w, skipped),
    pace: series(hist, 'vm-pace', w, skipped),
    ctx: series(hist, 'ctx', w, skipped),
    paceLimits: paceLimitsOf(limits),
    openWaitMs: OPEN_WAIT_MS,
    lockTtlMs: TTL_MS,
    hardPct: typeof hard === 'number' && hard > 0 ? hard : 60,
    phases: parsePhaseLog(read(join(dirs.usage, 'phase-log.jsonl')) ?? ''),
    asks: q.data ? (q.data.asks ?? []) : null,
    prs,
    reviews: [],
    reports: [],
    meter,
    ledger: led.rows.filter((r): r is EstRow => !isVoid(r)),
    skipped,
  };
  // the lanes the window saw: a live worktree's notes first, else the lane's archive
  for (const lane of lanesIn(i)) {
    // a live lane is read only from its worktree: an archive of the same name is an older lane's
    const live = join(dirs.repo, '.claude', 'worktrees', lane, 'localNotes');
    const src = existsSync(live) ? live : join(dirs.notes, 'archive', lane);
    const files = list(join(src, 'review'));
    i.reviews.push({ lane, files, from: files ? (src === live ? 'live' : 'archive') : null });
    i.reports.push({ lane, text: read(join(src, `report-${lane}.md`)) });
  }
  return i;
}

export type RetroRun = (flags: Record<string, string>, now: Date) => string;

export function runRetro(flags: Record<string, string>, now: Date, board: string, gh: Gh): string {
  const w = parseWindow(flags.since, flags.until, now.getTime());
  const dirs = dirsFrom(board);
  const out = join(dirs.notes, 'retro');
  const path = join(out, reportName(w));
  const r = retro(collect(dirs, w, 'no-gh' in flags ? null : gh), path, now.getTime());
  mkdirSync(out, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, r.report);
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write's own error is the one to report
    }
    throw e;
  }
  return r.summary.join('\n');
}

export function loadRetro(): RetroRun {
  return (flags, now) => {
    const b = boardDir((c, a) => execFileSync(c, a, { encoding: 'utf8' }).trim());
    if (!b || !existsSync(b)) throw new Error('retro: no board dir (set APERTURE_BOARD_DIR)');
    return runRetro(flags, now, b, realGh);
  };
}
