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
import { LockHeld, type Holder } from '../bot/lock.ts';
import { OPEN_WAIT_MS, lockLog, openWait } from '../bot/lock-events.ts';
import { collect, dirsFrom, ghArgs, GH_LIMIT, runRetro, type Gh } from './retro-read.ts';
import { dayNames, devSlots, retro, waitsOf } from './retro.ts';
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
  // T32: lane-b has an older archive of the same name; while its live notes dir exists (empty) nothing falls back
  it('a live lane is read from its worktree only, never an archive of the same name', () => {
    const arch = join(fx.notes, 'archive', 'lane-b');
    mkdirSync(join(arch, 'review'), { recursive: true });
    writeFileSync(join(arch, 'review', 'round-1.md'), 'old');
    writeFileSync(join(arch, 'report-lane-b.md'), 'old');
    const live = join(root, '.claude', 'worktrees', 'lane-b', 'localNotes');
    mkdirSync(live, { recursive: true });
    const read = () => collect(dirsFrom(fx.board), { since: S, until: U }, okGh);
    let i = read();
    expect(i.reviews.find((r) => r.lane === 'lane-b')).toEqual({
      lane: 'lane-b',
      files: null,
      from: null,
    });
    expect(i.reports.find((r) => r.lane === 'lane-b')!.text).toBeNull();
    rmSync(join(root, '.claude', 'worktrees', 'lane-b'), { recursive: true });
    i = read();
    expect(i.reviews.find((r) => r.lane === 'lane-b')).toEqual({
      lane: 'lane-b',
      files: ['round-1.md'],
      from: 'archive',
    });
    expect(i.reports.find((r) => r.lane === 'lane-b')!.text).toBe('old');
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
  // T33: the tmp path is a non-empty dir, so the write fails and so would the cleanup: the write's error is thrown
  it("a failed write throws the write's own error, not the cleanup's", () => {
    for (const d of ['2026-01-10', '2026-01-11'])
      mkdirSync(join(fx.notes, 'retro', `retro-${d}.md.tmp-${process.pid}`, 'x'), {
        recursive: true,
      });
    let err: unknown;
    try {
      runRetro(flags, new Date(U), fx.board, okGh);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'EISDIR', syscall: 'open' });
  });
});

// T23–T25: the bot's own writer (lockLog) writes the rows; the reader's waits must be the writer's.
describe('T23 the dev-lock writer and the reader agree', () => {
  const MIN = 60e3;
  const T0 = Date.parse('2026-03-02T00:30:00Z'); // scripts span at most 24 h: the writer's two-day read sees them
  const SHA = 'a'.repeat(40);
  const held = (branch: string, ms: number): Holder => ({
    branch,
    sha: SHA,
    takenAt: new Date(ms).toISOString(),
    expiresAt: new Date(ms + 45 * MIN).toISOString(),
  });
  const other = held('other', T0 - 10 * MIN);
  const reads = [{ slot: 'dev' as const, cur: { holder: other, tagSha: 't' } }];
  const writer = () => {
    const dir = join(root, 'w', 'board');
    rmSync(join(root, 'w'), { recursive: true, force: true });
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    let t = T0;
    const rows = () =>
      readdirSync(join(dir, 'history'))
        .sort()
        .flatMap((f) =>
          readFileSync(join(dir, 'history', f), 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>),
        );
    return { dir, rows, at: (ms: number) => void (t = ms), log: lockLog(dir, () => t) };
  };
  const waiting = (dir: string) =>
    devSlots(
      collect(dirsFrom(dir), { since: T0 - 60 * MIN, until: T0 + 24 * 60 * MIN }, null),
    ).rows.find((r) => r[0] === 'lanes waiting for a slot')?.[1];

  // pins the union of the claim and the chain's spans (the old code read 2.7 over 2)
  it("a lock wait started late inside an open wait keeps it whole (lock-events.test.ts's shape)", () => {
    const { dir, at, log } = writer();
    log.refused('mine', new LockHeld(other, 'dev'), []);
    at(T0 + 10 * MIN);
    log.blocked('mine', reads, [], ['dev'], T0 + 10 * MIN);
    at(T0 + 65 * MIN);
    log.waitEnd('mine', { outcome: 'gave-up', slot: 'dev' }, ['dev'], T0 + 10 * MIN);
    at(T0 + 70 * MIN);
    log.blocked('mine', reads, [], ['dev'], T0 + 70 * MIN);
    at(T0 + 100 * MIN);
    log.waitEnd('mine', { outcome: 'free', slot: 'dev' }, ['dev'], T0 + 70 * MIN);
    at(T0 + 101 * MIN);
    log.changed(held('mine', T0 + 101 * MIN), 'dev');
    expect(waiting(dir)).toBe('1.7 lane-h over 1 wait'); // [0, 101] min
  });
  it('T24 abandonment and the 60-minute edge, as the writer judges them', () => {
    // (a) a refusal 60 min 1 s after the first starts a new wait; the take closes only that one
    let w = writer();
    w.log.refused('mine', new LockHeld(other, 'dev'), []);
    w.at(T0 + OPEN_WAIT_MS + 1000);
    w.log.refused('mine', new LockHeld(other, 'dev'), []);
    w.at(T0 + 66 * MIN);
    w.log.changed(held('mine', T0 + 66 * MIN), 'dev');
    expect(w.rows().filter((r) => r.action === 'wait-start')).toHaveLength(2);
    expect(waiting(w.dir)).toBe('1.1 lane-h over 2 waits (1 with no take)'); // 60 + 5:59 min
    // (b) a lock wait started exactly 60 min after the refusal is the same wait: [0, 130] min
    w = writer();
    w.log.refused('mine', new LockHeld(other, 'dev'), []);
    w.at(T0 + 60 * MIN);
    w.log.blocked('mine', reads, [], ['dev'], T0 + 60 * MIN);
    w.at(T0 + 70 * MIN);
    w.log.waitEnd('mine', { outcome: 'gave-up', slot: 'dev' }, ['dev'], T0 + 60 * MIN);
    expect(w.rows().map((r) => r.action)).toEqual(['wait-start', 'wait-end']);
    expect(waiting(w.dir)).toBe('2.2 lane-h over 1 wait (1 with no take)');
    // (c) started 1 s later it is a new wait: [0, 60] + [60:01, 130:01]
    w = writer();
    w.log.refused('mine', new LockHeld(other, 'dev'), []);
    w.at(T0 + 60 * MIN + 1000);
    w.log.blocked('mine', reads, [], ['dev'], T0 + 60 * MIN + 1000);
    w.at(T0 + 70 * MIN + 1000);
    w.log.waitEnd('mine', { outcome: 'gave-up', slot: 'dev' }, ['dev'], T0 + 60 * MIN + 1000);
    expect(w.rows().map((r) => r.action)).toEqual(['wait-start', 'wait-start', 'wait-end']);
    expect(waiting(w.dir)).toBe('2.2 lane-h over 2 waits (2 with no take)');
  });
  it('T25 30 seeded scripts: one reader wait per wait-start, taken exactly with waitFrom, open exactly as openWait', () => {
    const GAPS = [1, 5, 20, 59, 60, 61, 90];
    for (let seed = 1; seed <= 30; seed++) {
      let x = seed;
      const r = () => {
        // mulberry32
        x = (x + 0x6d2b79f5) | 0;
        let z = Math.imul(x ^ (x >>> 15), 1 | x);
        z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
        return ((z ^ (z >>> 14)) >>> 0) / 2 ** 32;
      };
      const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
      const w = writer();
      let now = T0;
      const go = (ms: number) => w.at((now += ms));
      for (let k = 0; k < 8; k++) {
        const br = pick(['a', 'b']);
        const slot = br === 'a' ? ('dev' as const) : ('devb' as const);
        go(pick(GAPS) * MIN);
        const step = pick(['refused', 'wait', 'take']);
        if (step === 'refused') w.log.refused(br, new LockHeld(other, slot), []);
        else if (step === 'wait') {
          const started = now;
          if (r() < 0.5) go(90e3); // a slow first read
          w.log.blocked(br, [{ slot, cur: { holder: other, tagSha: 't' } }], [], [slot], started);
          go(Math.ceil(r() * 55) * MIN);
          w.log.waitEnd(br, { outcome: 'gave-up', slot }, [slot], started);
        } else {
          w.log.changed(held(br, now), slot);
          go(pick(GAPS) * MIN);
          w.log.changed(null, slot);
        }
      }
      const rows = w.rows();
      const ws = waitsOf(rows, OPEN_WAIT_MS);
      for (const br of ['a', 'b']) {
        const mine = rows.filter((e) => e.branch === br);
        const got = ws.get(br) ?? [];
        expect(got.length, `seed ${seed} ${br}: waits`).toBe(
          mine.filter((e) => e.action === 'wait-start').length,
        );
        const claims = mine.filter((e) => e.action === 'acquired' && e.waitFrom);
        const taken = got.filter((g) => g.taken);
        expect(taken.length, `seed ${seed} ${br}: taken`).toBe(claims.length);
        // each taken wait ends at its take, and starts at its waitFrom or up to a slow first read before it
        taken.forEach((g, k) => {
          const from = Date.parse(claims[k]!.waitFrom as string);
          expect(g.iv[1], `seed ${seed} ${br}: end`).toBe(Date.parse(claims[k]!.takenAt as string));
          expect(from - g.iv[0], `seed ${seed} ${br}: start`).toBeGreaterThanOrEqual(0);
          expect(from - g.iv[0], `seed ${seed} ${br}: start`).toBeLessThanOrEqual(90e3);
        });
      }
      for (let n = 1; n <= rows.length; n++) {
        const pre = rows.slice(0, n);
        const last = Date.parse(pre.at(-1)!.t as string);
        const pw = waitsOf(pre, OPEN_WAIT_MS);
        for (const br of ['a', 'b'])
          for (const at of [last, last + OPEN_WAIT_MS, last + OPEN_WAIT_MS + 1000]) {
            const open = (pw.get(br) ?? []).some((g) => !g.taken && g.iv[0] <= at && at <= g.iv[1]);
            expect(open, `seed ${seed} ${br} prefix ${n} at +${(at - last) / 1000}s`).toBe(
              openWait(pre as never, br, at) !== null,
            );
          }
      }
    }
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
      '#3 dev-slot waits 2.7 lane-h over 3 waits (devlock events, 1 with no take)',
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
  // T35: retro.ts stays pure: its value imports are exactly these, none from the bot
  it('retro.ts imports nothing with I/O and nothing from the bot', () => {
    const src = readFileSync(resolve(import.meta.dirname, 'retro.ts'), 'utf8');
    // every specifier outside `import type` statements: static, export-from, side-effect, dynamic, require
    const code = src.replace(/^import type [^;]*;/gm, '');
    const specs = [
      ...code.matchAll(
        /(?:\bfrom|\bimport\s*\(|\bimport(?=\s*['"])|\brequire\s*\()\s*['"]([^'"]+)['"]/g,
      ),
    ].map((m) => m[1]!);
    expect([...specs].sort()).toEqual(['../lane/pace.ts', '../usage/meter.ts', './rollup.ts']);
    expect(specs.filter((x) => x.includes('/bot/'))).toEqual([]);
  });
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
