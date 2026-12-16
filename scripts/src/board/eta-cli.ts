// The eta verbs of the board CLI (docs/ops/BOARD-ETA.md). cli.ts's entry block loads this only for an eta verb, and
// this loads the refit and the usage side only for the verbs that need them, so heavy.sh's `eta-job` lookup and the
// rest of the board CLI never pay for them.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { boardDir } from '../bot/lock-cache.ts';
import { formatEstimate, type Estimate, type Model } from './eta.ts';
import {
  claudeOf,
  jobEstimate,
  laneOf,
  loadModel,
  modelPath,
  parseTyped,
  rowsNewestFirst,
  typedEstimates,
  type Where,
} from './eta-read.ts';

export type EtaRun = (
  cmd: string,
  args: string[],
  rest: string[],
  stdin: () => string,
  flags?: Record<string, string>,
) => string;
const DAY = 86_400_000;

const board = () => {
  const d = boardDir((c, a) => execFileSync(c, a, { encoding: 'utf8' }).trim());
  if (!d) throw new Error('no board dir (set APERTURE_BOARD_DIR)');
  return d;
};
const model = (): Model => {
  const { model: m, problems } = loadModel();
  if (!m)
    throw new Error(`eta: the model file is unusable, no estimate:\n  ${problems.join('\n  ')}`);
  return m;
};

// Where a typed lookup runs: this session's lane, as heavy.sh logs it (eta-read.ts laneOf).
function here(b: string, now: number): Where {
  const cwd = process.env.INIT_CWD ?? process.cwd();
  const s = claudeOf('/proc', process.pid);
  return {
    board: b,
    proc: '/proc',
    cwd,
    lane: laneOf(b, s, cwd),
    ownWrapper: null,
    ownClaude: s,
    now,
  };
}

// A date (YYYY-MM-DD, midnight UTC) or an ISO time.
const when = (s: string, what: string) => {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
  if (!Number.isFinite(t))
    throw new Error(`eta-refit: ${what} "${s}" is not a date or an ISO time`);
  return t;
};

function classView(words: string[], json: boolean, now: number): string {
  const t = parseTyped(words);
  const m = model();
  const w = here(board(), now);
  if (t.remote) {
    // gate:fast --remote runs typecheck and lint here; the tests' verdict is GitHub's run, which isn't modelled
    const parts = (['typecheck gate', 'lint gate'] as const).flatMap((s) =>
      typedEstimates(m, { ...parseTyped(s.split(' ')), pinned: t.pinned, quiet: t.quiet }, w),
    );
    if (json) return JSON.stringify(parts);
    return [
      'gate remote: its typecheck and lint, below; the wait for GitHub’s test run is not modelled (docs/ops/GATE.md)',
      ...parts.map((e) => formatEstimate(e, m.classes[e.group]!)),
    ].join('\n');
  }
  const es: Estimate[] = typedEstimates(m, t, w);
  if (!es.length) throw new Error(`eta ${words[0]}: the model file has no entry for it`);
  if (json) return JSON.stringify(es.length === 1 ? es[0] : es);
  const head = w.lane ? `lane ${w.lane}` : 'no lane found: first-run state from history not known';
  return [head, ...es.map((e) => formatEstimate(e, m.classes[e.group]!))].join('\n');
}

export async function loadEta(verb: string): Promise<EtaRun> {
  if (verb === 'eta-lane' || verb === 'eta-score') {
    const { etaLane, etaScore } = await import('./lane-eta.ts');
    return (cmd, args, _rest, _stdin, flags = {}) =>
      cmd === 'eta-lane' ? etaLane(board(), args[0], flags, Date.now()) : etaScore(board(), flags);
  }
  const fit = verb === 'eta-refit' || verb === 'eta-error' ? await import('./eta-fit.ts') : null;
  const lanes = verb === 'eta' ? await import('./eta-lanes.ts') : null;
  const usage = verb === 'eta' ? await import('../usage/cli.ts') : null;
  return (cmd, args, rest, stdin) => {
    const now = Date.now();
    const json = rest.includes('--json');
    switch (cmd) {
      case 'eta-job': {
        // heavy.sh's lookup: one JSON line or null, never an error (a missing estimate never fails a job)
        try {
          return JSON.stringify(jobEstimate(JSON.parse(stdin()), now));
        } catch {
          return 'null';
        }
      }
      case 'eta': {
        if (args.length) return classView(args, json, now);
        const b = board();
        const e = usage!.env();
        const u = lanes!.readUsage(e.usageDir, e.cache, now);
        return json ? JSON.stringify(lanes!.lanesJson(b, u, now)) : lanes!.lanesView(b, u, now);
      }
      case 'eta-error': {
        const days = Number(args[0] ?? '7');
        if (!Number.isInteger(days) || days < 1)
          throw new Error('usage: eta-error [days] [--json]');
        const rows = [...rowsNewestFirst(join(board(), 'history'), now, days)];
        const r = fit!.errorReport(rows, now - days * DAY);
        return json ? JSON.stringify(r) : fit!.formatError(r, days);
      }
      case 'eta-refit': {
        const [a, z] = args;
        if (!a) throw new Error('usage: eta-refit <from> [<to>] [--write]');
        const from = when(a, 'from');
        const to = z ? when(z, 'to') : now;
        if (to <= from) throw new Error('eta-refit: <to> must be after <from>');
        const old = model();
        const cwd = process.env.INIT_CWD ?? process.cwd();
        let merges: number[];
        try {
          merges = execFileSync(
            'git',
            [
              '-C',
              cwd,
              'log',
              '--first-parent',
              '--format=%ct',
              `--since=@${Math.floor((from - 8 * DAY) / 1000)}`,
              'origin/main',
            ],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
          )
            .split('\n')
            .filter(Boolean)
            .map((s) => Number(s) * 1000)
            .sort((x, y) => x - y);
        } catch {
          throw new Error('eta-refit: git log origin/main failed (stale needs main’s merge times)');
        }
        const h = fit!.readHistory(join(board(), 'history'), from, to, merges);
        const { rows, skipped } = fit!.fitRows(h, from, to);
        const r = fit!.refit(old, rows, from, to, now, skipped);
        if (rest.includes('--write')) {
          fit!.writeModel(modelPath(), r.model);
          r.lines.push(`written: ${modelPath()}`);
        } else r.lines.push('dry run: --write saves it to the model file (nothing else changes)');
        return r.lines.join('\n');
      }
      default:
        throw new Error(`eta: unknown verb ${cmd}`);
    }
  };
}
