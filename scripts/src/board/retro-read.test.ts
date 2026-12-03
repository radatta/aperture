import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { budgetReport } from './budget-report.ts';
import { parseLimits, staleness } from './limits.ts';
import { GH_JSON, S, U, fixtureInputs, writeFixture } from './retro-fixture.ts';
import { collect, dirsFrom, ghArgs, GH_LIMIT, runRetro, type Gh } from './retro-read.ts';
import { dayNames, retro } from './retro.ts';
import { rollup, type JobEvent, type Sample } from './rollup.ts';
import { compactJob } from './tower/history.ts';

const CLI = resolve(import.meta.dirname, 'cli.ts');
const LIMITS = resolve(import.meta.dirname, '../../board/limits.json');
let root: string;
let fx: ReturnType<typeof writeFixture>;
const env = () => ({ APERTURE_LIMITS_JSON: fx.limits });
const okGh: Gh = () => GH_JSON;
const flags = { since: '2026-01-10T00:00:00Z', until: '2026-01-11T00:00:00Z' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'retro-'));
  fx = writeFixture(root);
  vi.stubEnv('APERTURE_LIMITS_JSON', fx.limits);
  vi.stubEnv('APERTURE_USAGE_DIR', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// every file under root, with its bytes and mtime
function snapshot(dir: string, skip: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (p === skip) continue;
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = `${statSync(p).mtimeMs} ${readFileSync(p, 'base64')}`;
    }
  };
  walk(dir);
  return out;
}

describe('T12 the files', () => {
  it('reads the same rows the pure fixture holds: UTC and local day files, the torn line counted', () => {
    const i = collect(dirsFrom(fx.board), { since: S, until: U }, okGh);
    expect(retro(i, '/x').report).toBe(retro(fixtureInputs(), '/x').report);
    expect(i.skipped).toEqual({ samples: 1 });
  });
  it('a local-day file for the evening before the window is read (west of UTC)', () => {
    const old = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      // the first window hour is 16:00 local the day before: its ctx row sits in that day's local file
      expect(dayNames({ since: S, until: U })).toContain('2026-01-09');
      rmSync(root, { recursive: true, force: true });
      fx = writeFixture(root);
      vi.stubEnv('APERTURE_LIMITS_JSON', fx.limits);
      expect(readdirSync(join(fx.board, 'history'))).toContain('ctx-2026-01-09.jsonl');
      const i = collect(dirsFrom(fx.board), { since: S, until: U }, okGh);
      expect(i.ctx).toHaveLength(3);
      expect(i.pace).toHaveLength(4);
    } finally {
      if (old === undefined) delete process.env.TZ;
      else process.env.TZ = old;
    }
  });
  it('a live lane is read from its worktree only, never an archive of the same name', () => {
    // lane-c is live with an empty review/ dir; give it an older archive that must not be read
    const arch = join(fx.notes, 'archive', 'lane-c');
    mkdirSync(join(arch, 'review'), { recursive: true });
    writeFileSync(join(arch, 'review', 'round-1.md'), 'old');
    writeFileSync(join(arch, 'report-lane-c.md'), 'old');
    const i = collect(dirsFrom(fx.board), { since: S, until: U }, okGh);
    expect(i.reviews.find((r) => r.lane === 'lane-c')).toEqual({
      lane: 'lane-c',
      files: [],
      from: 'live',
    });
    expect(i.reports.find((r) => r.lane === 'lane-c')!.text).not.toBe('old');
  });
  it('no queue.json → asks unknown', () => {
    rmSync(join(fx.board, 'queue.json'));
    const i = collect(dirsFrom(fx.board), { since: S, until: U }, okGh);
    expect(i.asks).toBeNull();
    expect(retro(i, '/x').report).toContain('unknown (queue.json missing or unreadable)');
  });
  it('a missing series is unknown, not a failure', () => {
    rmSync(join(fx.board, 'history'), { recursive: true });
    rmSync(fx.usage, { recursive: true });
    const r = retro(collect(dirsFrom(fx.board), { since: S, until: U }, null), '/x');
    expect(r.summary.find((l) => l.startsWith('unknown:'))).toMatch(/cpu .*jobs .*pace .*usage/);
  });
});

describe('T13 read-only', () => {
  it('touches no source; the report lands by rename, no tmp left', () => {
    const before = snapshot(root, join(fx.notes, 'retro'));
    const out = runRetro(flags, new Date(U), fx.board, okGh);
    expect(snapshot(root, join(fx.notes, 'retro'))).toEqual(before);
    const files = readdirSync(join(fx.notes, 'retro'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^retro-2026-01-1[01]\.md$/);
    expect(out.split('\n').length).toBeLessThanOrEqual(8);
    // a same-day rerun overwrites
    runRetro(flags, new Date(U), fx.board, okGh);
    expect(readdirSync(join(fx.notes, 'retro'))).toEqual(files);
  });
  it('a failed write leaves no tmp file and throws', () => {
    // the report path is a directory: the rename fails after the tmp file is written
    mkdirSync(join(fx.notes, 'retro', 'retro-2026-01-10.md', 'x'), { recursive: true });
    mkdirSync(join(fx.notes, 'retro', 'retro-2026-01-11.md', 'x'), { recursive: true });
    expect(() => runRetro(flags, new Date(U), fx.board, okGh)).toThrow();
    expect(readdirSync(join(fx.notes, 'retro')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});

describe('T14 the gh seam', () => {
  const w = { since: S, until: U };
  it('one call, merged PRs from the day before since', () => {
    const calls: string[][] = [];
    collect(dirsFrom(fx.board), w, (a) => (calls.push(a), GH_JSON));
    expect(calls).toEqual([ghArgs(w)]);
    expect(calls[0]).toContain('merged:>=2026-01-09');
  });
  it("a throw is unknown, never zero waits, and names gh's reason, not the command", () => {
    // execFileSync's shape: the message is the command; the reason is in stderr
    const i = collect(dirsFrom(fx.board), w, () => {
      throw Object.assign(new Error('Command failed: gh pr list --state merged\nHTTP 502'), {
        stderr: '\nHTTP 502: Bad Gateway\nmore',
      });
    });
    expect(i.prs).toEqual({ error: 'HTTP 502: Bad Gateway' });
    expect(retro(i, '/x').report).toContain('unknown (gh: HTTP 502: Bad Gateway)');
    const bare = collect(dirsFrom(fx.board), w, () => {
      throw new Error('spawn gh ENOENT');
    });
    expect(bare.prs).toEqual({ error: 'spawn gh ENOENT' });
  });
  it('a full page is flagged as a floor, fork rows included', () => {
    const row = JSON.parse(GH_JSON)[0];
    const page = (forks: number) =>
      JSON.stringify(
        Array.from({ length: GH_LIMIT }, (_, k) => ({
          ...row,
          number: k + 1,
          isCrossRepository: k < forks,
        })),
      );
    expect(collect(dirsFrom(fx.board), w, () => page(0)).prs).toMatchObject({ limitHit: true });
    expect(collect(dirsFrom(fx.board), w, () => page(3)).prs).toMatchObject({ limitHit: true });
    expect(collect(dirsFrom(fx.board), w, () => GH_JSON).prs).toMatchObject({ limitHit: false });
  });
  it('--no-gh never calls the seam', () => {
    const gh = vi.fn(okGh);
    const out = runRetro({ ...flags, 'no-gh': 'true' }, new Date(U), fx.board, gh);
    expect(gh).not.toHaveBeenCalled();
    expect(
      readFileSync(join(fx.notes, 'retro', readdirSync(join(fx.notes, 'retro'))[0]!), 'utf8'),
    ).toContain('not read (--no-gh)');
    expect(out).toMatch(/^#1 /m);
  });
});

describe('T15 the CLI end to end', () => {
  it('the entry block loads the runner; ≤ 8 lines; the summary the in-process run prints', () => {
    const r = spawnSync(
      process.execPath,
      [CLI, 'retro', '--since', flags.since, `--until=${flags.until}`, '--no-gh'],
      {
        encoding: 'utf8',
        env: { ...process.env, ...env(), APERTURE_BOARD_DIR: fx.board, APERTURE_USAGE_DIR: '' },
        timeout: 60_000,
      },
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const lines = r.stdout.trimEnd().split('\n');
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.slice(1, 4)).toEqual([
      '#1 waiting on the maintainer 7 lane-h (phase log pr + blocked)',
      '#2 usage at or over the hard line 3 wall-h (meter)',
      '#3 dev-slot waits 2.5 lane-h over 3 waits (devlock events, 1 with no take)',
    ]);
    // the run's clock is today, past the window: due 48 h after it
    const due = Date.parse(/"retroDueAt": "([^"]+)"/.exec(lines.at(-1)!)![1]!);
    expect(Math.abs(due - (Date.now() + 48 * 3600e3))).toBeLessThan(120e3);
  });
  it('a bad window exits 2 and writes nothing', () => {
    const r = spawnSync(process.execPath, [CLI, 'retro', '--since', 'soon'], {
      encoding: 'utf8',
      env: { ...process.env, ...env(), APERTURE_BOARD_DIR: fx.board },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--since soon/);
    expect(readdirSync(fx.notes)).not.toContain('retro');
  });
});

describe('T17 the cold path', () => {
  it('the board CLI imports no retro module statically', () => {
    const src = readFileSync(CLI, 'utf8');
    const statics = src.split('\n').filter((l) => /^import (?!type )/.test(l));
    expect(statics.filter((l) => /retro/.test(l))).toEqual([]);
    expect(src).toMatch(/await import\('\.\/retro-read\.ts'\)/);
  });
});

describe('T19 the new job keys change no reader', () => {
  // an event of heavy.sh's shape, with and without cwd and workers
  const ev = {
    v: 1,
    t: '2026-01-10T03:00:00Z',
    kind: 'job',
    pid: 42,
    name: 'lane-a',
    branch: 'lane-a',
    label: 'test-fast:scripts',
    class: 'test',
    cmd: 'pnpm test',
    exit: 0,
    signal: null,
    wallSec: 61.2,
    cwd: '/workspace/.claude/worktrees/lane-a/scripts',
    workers: 4,
    peak: { dPids: 40, dAnonMiB: 900, pids: 600, anonMiB: 7000, cores: 6.1 },
    before: { pids: 560, anonMiB: 6100 },
    oomKillDelta: 0,
    highDelta: 0,
    psiFullMax: 0,
    mix: { working: 3, idle: 4, heavy: 1 },
    verdict: 'clean',
    waitSec: 0,
    slot: null,
  };
  const bare: Record<string, unknown> = { ...ev };
  delete bare.cwd;
  delete bare.workers;
  const sample: Sample = {
    t: '2026-01-10T03:00:30Z',
    cg: { anonMiB: 7000, pids: 600, cpuCores: 5 },
    mix: ev.mix,
  };
  const since = new Date(S);
  const now = new Date(U);
  it.each([
    ['compactJob', (e: unknown) => compactJob(e)],
    ['rollup', (e: unknown) => rollup([sample], [e as JobEvent], since, now)],
    ['budgetReport', (e: unknown) => budgetReport([e], [sample], since, now)],
    [
      'staleness',
      (e: unknown) =>
        staleness(
          parseLimits(JSON.parse(readFileSync(LIMITS, 'utf8'))),
          { pidsMax: 4096, highBytes: 18 * 2 ** 30 },
          [e as never],
          now,
        ),
    ],
  ])('%s', (_, f) => {
    expect(f(ev)).toEqual(f(bare));
  });
  it('staleness, with enough runs of the class to reach its job reader', () => {
    const lim = parseLimits(JSON.parse(readFileSync(LIMITS, 'utf8')));
    const run = (e: Record<string, unknown>) =>
      staleness(
        lim,
        { pidsMax: 4096, highBytes: 18 * 2 ** 30 },
        // a peak far over the class's cost, so the reader has a line to write
        [0, 1, 2, 3].map(
          (k) =>
            ({
              ...e,
              pid: 42 + k,
              t: new Date(S + k * 3600e3).toISOString(),
              peak: { ...ev.peak, dAnonMiB: 99999, dPids: 9999 },
            }) as never,
        ),
        now,
      );
    expect(run(ev).filter((l) => l.startsWith('class test:'))).toHaveLength(2);
    expect(run(ev)).toEqual(run(bare));
  });
});
