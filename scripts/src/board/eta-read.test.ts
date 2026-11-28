// The live side of the ETA model (eta-read.ts): the model loader, the lane's history newest first, other lanes'
// slots by owner, power, heavy.sh's lookup and the typed words — on a temp board and a fake /proc.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { macStats } from '../lane/fakes.ts';
import { INVENTED, writeInvented } from './eta-fixture.ts';
import {
  claudeOf,
  jobEstimate,
  laneHistory,
  laneOf,
  liveCtx,
  liveOthers,
  loadModel,
  lpmNow,
  MODEL_PATH,
  parseTyped,
  rowsNewestFirst,
  typedEstimates,
  type Where,
} from './eta-read.ts';

const NOW = Date.parse('2026-11-27T04:00:00Z');
let board: string;
let proc: string;
const hist = () => join(board, 'history');

const put = (p: string, text: string) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
};
// /proc/<pid>/stat: comm, ppid, and the start tick (field 22) the slot check compares
const ps = (pid: number, comm: string, ppid: number, start = '777') =>
  put(
    join(proc, String(pid), 'stat'),
    `${pid} (${comm}) S ${ppid} ${Array.from({ length: 17 }, (_, i) => String(i + 1)).join(' ')} ${start} 0 5\n`,
  );
const session = (pid: number, branch: string) =>
  put(
    join(board, 'sessions', `${pid}.json`),
    JSON.stringify({ pid, pidStart: '777', name: branch, branch, state: 'working' }),
  );
const slot = (f: string, s: object) =>
  put(join(board, 'leases', 'heavy', `${f}.json`), JSON.stringify(s));
const iso = (ms: number) => new Date(ms).toISOString();
const job = (end: number, o: object = {}) => ({
  v: 1,
  kind: 'job',
  t: iso(end),
  branch: 'lane-a',
  class: 'lint',
  label: 'lint',
  cmd: 'pnpm lint',
  exit: 0,
  wallSec: 10,
  ...o,
});
const events = (day: string, rows: object[], tail = '') =>
  put(
    join(hist(), `events-${day}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n' + tail,
  );

beforeEach(() => {
  board = mkdtempSync(join(tmpdir(), 'eta-board-'));
  proc = mkdtempSync(join(tmpdir(), 'eta-proc-'));
});
afterEach(() => {
  delete process.env.APERTURE_ETA_MODEL;
});

describe('loadModel', () => {
  it('loads the shipped file, and names the path and the problem when a file is unusable', () => {
    expect(loadModel(MODEL_PATH).problems).toEqual([]);
    const p = join(board, 'm.json');
    put(p, '{"v":1,');
    const r = loadModel(p);
    expect(r.model).toBeNull();
    expect(r.problems[0]).toContain(p);
    put(p, JSON.stringify({ v: 1, refit: 'x', classes: { TC: { baselineSec: 1 } } }));
    expect(loadModel(p).problems.join('\n')).toMatch(/TC\.fit\.date: missing/);
  });
});

describe('rowsNewestFirst', () => {
  it('reads newest file first and each file bottom up, skipping torn and foreign lines and old days', () => {
    events('2026-11-25', [job(NOW - 2 * 86_400_000, { cmd: 'a' })]);
    events(
      '2026-11-26',
      [
        job(NOW - 3_600_000, { cmd: 'b' }),
        { kind: 'merge', t: iso(NOW) },
        job(NOW - 60_000, { cmd: 'c' }),
      ],
      '{"kind":"job","t":',
    );
    events('2026-11-10', [job(NOW - 17 * 86_400_000, { cmd: 'old' })]);
    expect([...rowsNewestFirst(hist(), NOW, 7)].map((r) => r.cmd)).toEqual(['c', 'b', 'a']);
    const r = [...rowsNewestFirst(hist(), NOW, 7)][0]!;
    expect([r.lane, r.start, r.t]).toEqual(['lane-a', NOW - 60_000 - 10_000, NOW - 60_000]);
    expect([...rowsNewestFirst(join(board, 'none'), NOW, 7)]).toEqual([]);
  });
});

describe('laneHistory', () => {
  it("finds the lane's last run of the group, not another lane's, and a warm job counts for lint and typecheck", () => {
    events('2026-11-26', [
      job(NOW - 3_600_000),
      job(NOW - 600_000, { branch: 'lane-b' }),
      job(NOW - 300_000, { class: 'test', label: 'test', cmd: 'pnpm test' }),
    ]);
    expect(laneHistory(hist(), 'lane-a', 'LINT', NOW, null).prev).toEqual({ end: NOW - 3_600_000 });
    expect(laneHistory(hist(), 'lane-c', 'LINT', NOW, null).prev).toBeNull();
    events('2026-11-27', [job(NOW - 120_000, { class: 'warm', label: 'warm', cmd: 'warm.sh' })]);
    expect(laneHistory(hist(), 'lane-a', 'TC', NOW, null).prev).toEqual({ end: NOW - 120_000 });
    expect(laneHistory(hist(), 'lane-a', 'SUITE', NOW, null).prev).toEqual({ end: NOW - 300_000 });
  });

  it('reads exactly 7 days back: a run 7 days plus a minute old is no previous run', () => {
    const at = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const edge = NOW - 7 * 86_400_000;
    events(at(edge - 60_000), [job(edge - 60_000)]);
    expect(laneHistory(hist(), 'lane-a', 'LINT', NOW, null).prev).toBeNull();
    events(at(edge + 60_000), [job(edge + 60_000)]);
    expect(laneHistory(hist(), 'lane-a', 'LINT', NOW, null).prev).toEqual({ end: edge + 60_000 });
  });

  it('a test file takes its last same-command run within 24 h, the command cut to 160 characters', () => {
    const long = 'pnpm vitest run ' + 'x'.repeat(200);
    events('2026-11-26', [
      job(NOW - 30 * 3_600_000, { class: 'test-file', cmd: long.slice(0, 160), wallSec: 99 }),
      job(NOW - 3_600_000, { class: 'test-file', cmd: long.slice(0, 160), wallSec: 7 }),
      job(NOW - 60_000, { class: 'test-file', cmd: 'pnpm vitest run other', wallSec: 3 }),
    ]);
    const want = long.slice(0, 160);
    const h = laneHistory(hist(), 'lane-a', 'FILE', NOW, (r) => r.cmd.slice(0, 160) === want);
    expect(h).toEqual({ prev: { end: NOW - 60_000 }, prevCmdSec: 7 });
    events('2026-11-26', [
      job(NOW - 30 * 3_600_000, { class: 'test-file', cmd: want, wallSec: 99 }),
    ]);
    expect(laneHistory(hist(), 'lane-a', 'FILE', NOW, (r) => r.cmd === want).prevCmdSec).toBeNull();
  });
});

describe('slots by owner', () => {
  it("walks a wrapper's parents to its claude session", () => {
    ps(100, 'claude', 1);
    ps(200, 'bash', 100);
    ps(300, 'heavy.sh', 200);
    ps(400, 'bash', 1);
    expect(claudeOf(proc, 300)).toBe(100);
    expect(claudeOf(proc, 400)).toBeNull();
    expect(claudeOf(proc, 999)).toBeNull();
  });

  it("counts other lanes' live slots by kind: never its own wrapper or lane; an ownerless slot counts", () => {
    ps(100, 'claude', 1);
    session(100, 'lane-a');
    ps(110, 'heavy.sh', 100);
    ps(120, 'heavy.sh', 100);
    ps(200, 'claude', 1);
    session(200, 'lane-b');
    ps(210, 'heavy.sh', 200);
    ps(220, 'heavy.sh', 200);
    ps(310, 'heavy.sh', 1);
    const s = (pid: number, cls: string, label: string) => ({
      pid,
      class: cls,
      label,
      cmd: 'x',
      wrapperPid: pid,
      wrapperStart: '777',
    });
    slot('a1', s(110, 'lint', 'lint'));
    slot('a2', s(120, 'test', 'test'));
    slot('b1', s(210, 'gate-test', 'gate:test'));
    slot('b2', s(220, 'ui', 'ui'));
    slot('x', s(310, 'typecheck', 'typecheck'));
    slot('dead', s(999, 'test', 'test'));
    expect(liveOthers(board, proc, 'lane-a', 110)).toEqual({ suite: 1, ui: 1, light: 1 });
    expect(liveOthers(board, proc, 'lane-c', 110)).toEqual({ suite: 2, ui: 1, light: 1 });
    expect(liveOthers(board, proc, null, null)).toEqual({ suite: 2, ui: 1, light: 2 });
    // the caller's own session's slots never count, whatever lane its file names
    expect(liveOthers(board, proc, 'lane-c', null, 100)).toEqual({ suite: 1, ui: 1, light: 1 });
  });

  it('unknown, never a quiet 0, when the slots dir or /proc cannot be read', () => {
    expect(liveOthers(board, proc, 'lane-a', null)).toBeNull(); // no leases/heavy yet
    slot('a1', {
      pid: 1,
      class: 'lint',
      label: 'lint',
      cmd: 'x',
      wrapperPid: 1,
      wrapperStart: '1',
    });
    expect(liveOthers(board, proc, 'lane-a', null)).toEqual({ suite: 0, ui: 0, light: 0 });
    expect(liveOthers(board, join(proc, 'gone'), 'lane-a', null)).toBeNull();
  });

  it("a session's lane: its branch, else the checkout's branch, else its name", () => {
    put(join(board, 'sessions', '5.json'), JSON.stringify({ name: 'named', branch: '' }));
    expect(laneOf(board, 5, board)).toBe('named'); // board is no git checkout
    put(join(board, 'sessions', '6.json'), JSON.stringify({ name: 'named', branch: 'lane-x' }));
    expect(laneOf(board, 6, board)).toBe('lane-x');
    expect(laneOf(board, 7, board)).toBeNull();
    expect(laneOf(board, null, board)).toBeNull();
    // a checkout on a branch wins over the session's name, as heavy.sh logs it
    const repo = join(board, 'repo');
    mkdirSync(repo);
    expect(spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'lane-git']).status).toBe(0);
    expect(laneOf(board, 5, repo)).toBe('lane-git');
    expect(laneOf(board, 6, repo)).toBe('lane-x');
  });
});

describe('lpmNow', () => {
  it('a fresh or stale read counts; silent or missing is unknown', () => {
    const p = join(board, 'mac-stats.json');
    expect(lpmNow(board, NOW)).toBeNull();
    put(p, macStats(NOW - 30_000, { lowPowerMode: true }));
    expect(lpmNow(board, NOW)).toBe(true);
    put(p, macStats(NOW - 200_000, { lowPowerMode: false }));
    expect(lpmNow(board, NOW)).toBe(false);
    put(p, macStats(NOW - 600_000, { lowPowerMode: true }));
    expect(lpmNow(board, NOW)).toBeNull();
  });
});

describe('jobEstimate (heavy.sh lookup)', () => {
  const input = (o: object = {}) => ({
    board,
    owner: 100,
    wrapper: 110,
    class: 'lint',
    label: 'lint',
    cmd: 'pnpm lint',
    cwd: board,
    ...o,
  });

  it('an estimate for a modelled job, null for anything else, never a throw', () => {
    ps(100, 'claude', 1);
    session(100, 'lane-a');
    mkdirSync(join(board, 'leases', 'heavy'), { recursive: true });
    process.env.APERTURE_ETA_MODEL = join(board, 'model.json');
    writeInvented(process.env.APERTURE_ETA_MODEL);
    const e = jobEstimate(input(), NOW, proc) as Record<string, unknown>;
    // invented LINT: 10 s × first x3 (no history) — 20:00 PT, nothing else running, power unknown
    expect(e).toEqual({
      v: 1,
      group: 'LINT',
      sec: 30,
      lo: 15,
      hi: 60,
      applied: { first: 1 },
      model: '2026-01-02',
    });
    // no lane found (no session, no checkout): first is unknown, not applied
    expect(jobEstimate(input({ owner: 0 }), NOW, proc)).toMatchObject({ sec: 10, applied: {} });
    expect(jobEstimate(input({ class: 'build', cmd: 'pnpm build' }), NOW, proc)).toBeNull();
    expect(
      jobEstimate(input({ class: 'gate-narrow', cmd: 'pnpm gate:fast --remote' }), NOW, proc),
    ).toBeNull();
    expect(jobEstimate(input({ class: 'lint', cmd: 'pnpm -C app lint' }), NOW, proc)).toBeNull();
    expect(jobEstimate(null, NOW, proc)).toBeNull();
    expect(jobEstimate({ class: 'lint' }, NOW, proc)).toBeNull();
    process.env.APERTURE_ETA_MODEL = join(board, 'missing.json');
    expect(jobEstimate(input(), NOW, proc)).toBeNull();
  });
});

describe('parseTyped', () => {
  it('maps class and context words to the job, aliases included', () => {
    expect(parseTyped(['typecheck', 'gate']).job).toEqual({
      class: 'gate-typecheck',
      cmd: 'pnpm typecheck',
    });
    expect(parseTyped(['test-fast', 'shared']).job.label).toBe('test-fast:packages/shared');
    expect(parseTyped(['test-fast']).job.label).toBe('test-fast:scripts');
    expect(parseTyped(['gate']).both).toBe(true);
    expect(parseTyped(['gate', 'wide']).job.class).toBe('gate-wide');
    expect(parseTyped(['gate', 'remote']).remote).toBe(true);
    expect(parseTyped(['dev', 'delta']).job.cmd).toBe('pnpm devcheck --tier delta');
    expect(parseTyped(['ui', 'dev', 'delta', 'warm', 'quiet'])).toMatchObject({
      pinned: 'warm',
      quiet: true,
    }); // R2: 5 words
    expect(parseTyped(['local']).job.cmd).toBe('pnpm devcheck:local --tier full');
    expect(parseTyped(['test-file', 'eta-read']).needle).toBe('eta-read');
  });

  it('refuses unknown or clashing words, naming what it takes', () => {
    expect(() => parseTyped(['build'])).toThrow(/unknown class "build"; one of typecheck, lint/);
    expect(() => parseTyped([])).toThrow(/unknown class ""/);
    expect(() => parseTyped(['lint', 'wide'])).toThrow(
      /unknown word "wide"; it takes first, warm, stale, quiet, gate/,
    );
    expect(() => parseTyped(['lint', 'first', 'warm'])).toThrow(/one of first, warm or stale/);
    expect(() => parseTyped(['gate', 'narrow', 'wide'])).toThrow(/narrow or wide/);
    expect(() => parseTyped(['ui', 'local', 'dev'])).toThrow(/local or dev/);
    expect(() => parseTyped(['test-fast', 'app', 'cdk'])).toThrow(/one package/);
    expect(() => parseTyped(['test-file', 'a', 'b'])).toThrow(/one command fragment/);
  });
});

describe('typedEstimates and liveCtx', () => {
  const where = (o: Partial<Where> = {}): Where => ({
    board,
    proc,
    cwd: board,
    lane: 'lane-a',
    ownWrapper: null,
    now: NOW,
    ...o,
  });
  const busy = () => {
    ps(200, 'claude', 1);
    session(200, 'lane-b');
    ps(210, 'heavy.sh', 200);
    slot('b1', {
      pid: 210,
      class: 'test',
      label: 'test',
      cmd: 'x',
      wrapperPid: 210,
      wrapperStart: '777',
    });
  };

  it('reads the lane history, the slots and the power into one context', () => {
    busy();
    events('2026-11-27', [job(NOW - 5 * 60_000)]);
    put(join(board, 'mac-stats.json'), macStats(NOW - 30_000, { lowPowerMode: true }));
    const c = liveCtx(where(), 'LINT', { class: 'lint', label: 'lint', cmd: 'pnpm lint' }, null);
    expect(c).toMatchObject({
      noLane: false,
      prev: { end: NOW - 5 * 60_000 },
      others: { suite: 1, ui: 0, light: 0 },
      lpm: true,
      mainAt: null, // no git checkout
    });
    expect(liveCtx(where({ lane: null }), 'LINT', c.job, null)).toMatchObject({
      noLane: true,
      prev: null,
    });
  });

  it('pinned and quiet words override the live read; bare gate prints both widths; a fragment finds a test file', () => {
    busy();
    events('2026-11-27', [
      job(NOW - 2 * 3_600_000),
      job(NOW - 60_000, {
        class: 'test-file',
        label: 'test-file',
        cmd: 'pnpm exec vitest run src/x.test.ts',
        wallSec: 8,
      }),
    ]);
    const lint = typedEstimates(INVENTED, parseTyped(['lint']), where())[0]!;
    // stale (2 h) x1.5 × one other suite x2
    expect(lint.applied.map((a) => [a.name, a.count])).toEqual([
      ['stale', 1],
      ['otherSuite', 1],
    ]);
    expect(lint.sec).toBeCloseTo(30);
    const q = typedEstimates(INVENTED, parseTyped(['lint', 'warm', 'quiet']), where())[0]!;
    expect([q.sec, q.applied]).toEqual([10, []]);
    const g = typedEstimates(INVENTED, parseTyped(['gate', 'quiet']), where());
    expect(g.map((e) => [e.variant, e.sec])).toEqual([
      ['narrow', 180], // first x3
      ['wide', 360],
    ]);
    const f = typedEstimates(INVENTED, parseTyped(['test-file', 'x.test', 'quiet']), where())[0]!;
    expect(f.sec).toBeCloseTo(8); // the last run × ratio 1
    const none = typedEstimates(
      INVENTED,
      parseTyped(['test-file', 'nothing', 'quiet']),
      where(),
    )[0]!;
    expect(none.sec).toBe(5); // the class median, no earlier run
  });
});
