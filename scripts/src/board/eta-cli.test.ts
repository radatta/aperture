// The eta verbs end to end (eta-cli.ts, through cli.ts's entry block): each spawned on a temp board, an invented
// model file and a temp repo, so nothing reads the live board or rewrites the shipped model.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { INVENTED, writeInvented } from './eta-fixture.ts';
import { loadModel } from './eta-read.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
// the spawned CLI reads the real clock: no daytime multiplier, so an exact ETA holds at any hour
const CLOCKLESS = {
  ...INVENTED,
  classes: Object.fromEntries(
    Object.entries(INVENTED.classes).map(([k, c]) => {
      const mult = { ...(c!.mult as Record<string, unknown>) };
      delete mult.daytime;
      return [k, { ...c, mult }];
    }),
  ),
} as typeof INVENTED;
let root: string;
let board: string;
let model: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eta-cli-'));
  board = join(root, 'board');
  mkdirSync(join(board, 'leases', 'heavy'), { recursive: true });
  mkdirSync(join(board, 'history'), { recursive: true });
  model = join(root, 'eta-model.json');
  writeInvented(model, CLOCKLESS);
  repo = join(root, 'repo'); // no git repo until a test makes one
  mkdirSync(repo);
});

const run = (args: string[], input = '', env: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync('node', [CLI, ...args], {
    input,
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      APERTURE_BOARD_DIR: board,
      APERTURE_ETA_MODEL: model,
      APERTURE_USAGE_DIR: join(root, 'usage'),
      INIT_CWD: repo,
      ...env,
    },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
};
const git = (...a: string[]) =>
  spawnSync('git', ['-C', repo, ...a], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });

describe('eta-job (heavy.sh lookup)', () => {
  it('one JSON line for a modelled job; null for garbage, never an error', () => {
    const job = {
      board,
      owner: '0',
      wrapper: '0',
      class: 'lint',
      label: 'lint',
      cmd: 'pnpm lint',
      cwd: repo,
    };
    const r = run(['eta-job'], JSON.stringify(job));
    expect(r.code).toBe(0);
    // no lane found in a temp dir: first is unknown, so the bare invented baseline
    expect(JSON.parse(r.out)).toMatchObject({ v: 1, group: 'LINT', sec: 10, model: '2026-01-02' });
    expect(run(['eta-job'], '{not json')).toMatchObject({ code: 0, out: 'null' });
    expect(
      run(['eta-job'], JSON.stringify(job), { APERTURE_ETA_MODEL: join(root, 'none.json') }),
    ).toMatchObject({
      code: 0,
      out: 'null',
    });
  });
});

describe('eta <class>', () => {
  it('prints an estimate, or its objects with --json; gate remote prints its typecheck and lint', () => {
    const t = run(['eta', 'lint', 'quiet']);
    expect(t.code).toBe(0);
    expect(t.out).toMatch(
      /^no lane found: first-run state from history not known\nlint: ~10 s \(80% band 5\.0 s–20 s\)/,
    );
    const j = JSON.parse(run(['eta', 'gate', 'quiet', '--json']).out);
    expect(j.map((e: { variant: string; sec: number }) => [e.variant, e.sec])).toEqual([
      ['narrow', 60],
      ['wide', 120],
    ]);
    const g = run(['eta', 'gate', 'remote', 'quiet']).out.split('\n');
    expect(g[0]).toMatch(/^gate remote: .*GitHub’s test run is not modelled/);
    expect(g.filter((l) => /^(typecheck|lint) \(in a gate\)/.test(l))).toHaveLength(2);
  });

  it('refuses an unknown class, a class the file has no entry for, and an unusable file', () => {
    const unknown = run(['eta', 'build']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toMatch(/unknown class "build"/);
    const rest = { ...CLOCKLESS.classes };
    delete rest.SUITE;
    writeInvented(model, { ...CLOCKLESS, classes: rest });
    expect(run(['eta', 'test']).err).toMatch(/eta test: the model file has no entry for it/);
    writeFileSync(model, '{"v":1');
    const bad = run(['eta', 'lint']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toMatch(/the model file is unusable, no estimate/);
  });
});

describe('eta (lanes view)', () => {
  it('reads the lane files and the usage dir; --json gives the rows', () => {
    mkdirSync(join(board, 'lanes'));
    writeFileSync(
      join(board, 'lanes', 'lane-a.json'),
      JSON.stringify({
        v: 1,
        branch: 'lane-a',
        session: 'lane-a',
        phase: 'build',
        step: null,
        updatedAt: new Date().toISOString(),
      }),
    );
    const v = run(['eta']);
    expect(v.code).toBe(0);
    expect(v.out.split('\n')[0]).toBe('BURN unknown (no meter readings)');
    expect(v.out).toMatch(/\n {2}lane-a · build/);
    expect(
      JSON.parse(run(['eta', '--json']).out).lanes.map((l: { branch: string }) => l.branch),
    ).toEqual(['lane-a']);
  });
});

describe('eta-error', () => {
  it('takes a whole number of days, and says when nothing has an estimate', () => {
    expect(run(['eta-error', '0']).err).toMatch(/usage: eta-error \[days\]/);
    expect(run(['eta-error', 'x']).code).not.toBe(0);
    expect(run(['eta-error', '3'])).toMatchObject({
      code: 0,
      out: expect.stringMatching(/no job with an estimate/),
    });
  });
});

describe('eta-refit', () => {
  it('refuses a bad date, a window that ends before it starts, and a repo with no origin/main', () => {
    expect(run(['eta-refit']).err).toMatch(/usage: eta-refit <from>/);
    expect(run(['eta-refit', 'soon']).err).toMatch(/from "soon" is not a date or an ISO time/);
    expect(run(['eta-refit', '2026-11-20', '2026-11-19']).err).toMatch(/<to> must be after <from>/);
    expect(run(['eta-refit', '2026-11-20']).err).toMatch(/git log origin\/main failed/);
  });

  it('a dry run writes nothing; --write saves a file the loader accepts, thin classes kept', () => {
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const before = readFileSync(model, 'utf8');
    const d = run(['eta-refit', '2026-11-20', '2026-11-21']);
    expect(d.code).toBe(0);
    expect(d.out).toMatch(/^refit 2026-11-20T00:00:00Z → 2026-11-21T00:00:00Z: 0 jobs/);
    expect(d.out).toMatch(/dry run: --write saves it/);
    expect(readFileSync(model, 'utf8')).toBe(before);
    const w = run(['eta-refit', '2026-11-20', '2026-11-21', '--write']);
    expect(w.code).toBe(0);
    expect(w.out).toContain(`written: ${model}`);
    const r = loadModel(model);
    expect(r.problems).toEqual([]);
    expect(r.model!.classes).toEqual(CLOCKLESS.classes); // no rows: every class kept as it was
    expect(readdirSync(root).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});
