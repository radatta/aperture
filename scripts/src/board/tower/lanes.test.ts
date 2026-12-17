import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { history, lane } from '../lane-fixtures.ts';
import { PREDICTIONS, TIMES, append, readPredictions } from '../lane-table.ts';
import {
  LANE_USAGE,
  laneEta,
  parseLane,
  parseLaneArgs,
  readLanes,
  writeLane,
  type LaneArgs,
} from './lanes.ts';

const T0 = new Date('2026-11-13T20:00:00Z');
const T1 = new Date('2026-11-13T20:30:00Z');
const env = (now = T0) => ({ branch: 'tower-web', sha: 'a'.repeat(40), session: 'auto-6', now });
const dir = () => mkdtempSync(join(tmpdir(), 'lanes-'));
const read = (d: string) => JSON.parse(readFileSync(join(d, 'lanes/tower-web.json'), 'utf8'));

describe('parseLaneArgs', () => {
  it('reads a phase with its flags', () => {
    expect(
      parseLaneArgs(['review', '--step', 'round 1 of 3', '--pr', '161', '--slot', 'devb']),
    ).toMatchObject({
      phase: 'review',
      step: 'round 1 of 3',
      pr: 161,
      slot: 'devb',
      needs: null,
    });
  });
  it('a needs item wants exactly one of an https link or a one-line command', () => {
    expect(
      parseLaneArgs(['dev', '--needs', 'Safari pass', '--cmd', 'open x', '--unblocks', 'the PR'])
        .needs,
    ).toEqual({
      what: 'Safari pass',
      link: null,
      cmd: 'open x',
      unblocks: 'the PR',
    });
    expect(() => parseLaneArgs(['dev', '--needs', 'x'])).toThrow(/exactly one/);
    expect(() =>
      parseLaneArgs(['dev', '--needs', 'x', '--link', 'https://a', '--cmd', 'b']),
    ).toThrow(/exactly one/);
    expect(() => parseLaneArgs(['dev', '--needs', 'x', '--link', 'http://a'])).toThrow(/https/);
    expect(() => parseLaneArgs(['dev', '--needs', 'x', '--cmd', 'a\nb'])).toThrow(/one line/);
    expect(() => parseLaneArgs(['dev', '--link', 'https://a'])).toThrow(/go with --needs/);
  });
  it("writes FEATURE-WORKFLOW's ready (phase 7) as local, and no other alias", () => {
    expect(parseLaneArgs(['ready', '--step', 'review done']).phase).toBe('local');
    expect(() => parseLaneArgs(['constructor'])).toThrow(/unknown phase/);
    expect(() => parseLaneArgs(['build', 'ready'])).toThrow(/unknown phase/);
  });
  it('refuses unknown phases, flags and missing values', () => {
    expect(() => parseLaneArgs(['shipping'])).toThrow(/unknown phase/);
    expect(() => parseLaneArgs(['build', '--force'])).toThrow(/unknown flag/);
    expect(() => parseLaneArgs(['build', '--step'])).toThrow(/wants a value/);
    expect(() => parseLaneArgs(['build', '--pr', 'x'])).toThrow(/number/);
    expect(() => parseLaneArgs(['--step', 'x'])).toThrow(/phase is required/);
    expect(() => parseLaneArgs(['build', '--clear'])).toThrow(/--clear takes nothing/);
    expect(parseLaneArgs(['--clear']).clear).toBe(true);
  });
});

describe('parseLaneArgs: the step plan and ETAs', () => {
  it('reads --plan, --files and the ETA flags; a trailing ? is a guess', () => {
    const a = parseLaneArgs([
      'build',
      '--plan',
      'build=60-90,gate=5-10,review=40-70,pr=10-20?',
      '--files',
      '37',
      '--eta-next',
      '20-35',
      '--eta-pr',
      '120-200?',
    ]);
    expect(a.plan).toEqual([
      { phase: 'build', lo: 60, hi: 90, guess: false },
      { phase: 'gate', lo: 5, hi: 10, guess: false },
      { phase: 'review', lo: 40, hi: 70, guess: false },
      { phase: 'pr', lo: 10, hi: 20, guess: true },
    ]);
    expect(a).toMatchObject({
      files: 37,
      etaNext: { lo: 20, hi: 35, guess: false },
      etaPr: { lo: 120, hi: 200, guess: true },
    });
  });
  it('refuses a bad plan: unknown or repeated step, lo over hi, not minutes', () => {
    expect(() => parseLaneArgs(['build', '--plan', 'ship=1-2'])).toThrow(/not a step/);
    expect(() => parseLaneArgs(['build', '--plan', 'merged=1-2'])).toThrow(/not a step/);
    expect(() => parseLaneArgs(['build', '--plan', 'gate=1-2,gate=3-4'])).toThrow(/twice/);
    expect(() => parseLaneArgs(['build', '--plan', 'gate=9-2'])).toThrow(/lo ≤ hi/);
    expect(() => parseLaneArgs(['build', '--plan', 'gate=1.5-2'])).toThrow(/lo ≤ hi/);
    expect(() => parseLaneArgs(['build', '--plan', 'gate'])).toThrow(/wants <step>=/);
    expect(() => parseLaneArgs(['build', '--plan', 'build=60-90=junk'])).toThrow(/wants <step>=/);
    expect(() => parseLaneArgs(['build', '--eta-pr', '30'])).toThrow(/--eta-pr wants/);
    expect(() => parseLaneArgs(['build', '--files', 'many'])).toThrow(/number/);
    expect(() => parseLaneArgs(['--clear', '--files', '3'])).toThrow(/--clear takes nothing/);
  });
  it('every flag the usage names parses', () => {
    const flags = [...new Set(LANE_USAGE.match(/--[a-z-]+/g))];
    const sample: Record<string, string[]> = {
      '--step': ['x'],
      '--pr': ['1'],
      '--slot': ['dev'],
      '--session': ['s'],
      '--needs': ['x', '--cmd', 'y'],
      '--link': ['https://a', '--needs', 'x'],
      '--cmd': ['y', '--needs', 'x'],
      '--unblocks': ['u', '--needs', 'x', '--cmd', 'y'],
      '--plan': ['gate=1-2'],
      '--files': ['3'],
      '--holds': ['1', '--files', '3'],
      '--ui': ['--files', '3'],
      '--ios': ['--files', '3'],
      '--infra': ['--files', '3'],
      '--stacked': ['--files', '3'],
      '--eta-next': ['1-2'],
      '--eta-pr': ['1-2'],
    };
    for (const f of flags) {
      if (f === '--clear') continue;
      expect(sample[f], f).toBeDefined();
      expect(() => parseLaneArgs(['build', f, ...sample[f]!]), f).not.toThrow();
    }
  });
});

describe('laneEta', () => {
  const now = Date.parse('2026-11-16T20:00:00Z');
  const M = 60e3;
  const plan = [
    { phase: 'build' as const, lo: 60, hi: 90, source: 'measured' as const, spentMs: 0 },
    { phase: 'review' as const, lo: 20, hi: 40, source: 'measured' as const, spentMs: 0 },
    { phase: 'pr' as const, lo: 10, hi: 20, source: 'guess' as const, spentMs: 0 },
  ];
  const none = { etaNext: null, etaPr: null };
  it('next is the current step less its time spent; the PR is never the steps added up', () => {
    expect(laneEta(plan, none, 'build', 30 * M, now)).toEqual({
      next: { lo: now + 30 * M, hi: now + 60 * M },
      pr: null,
      source: 'measured',
    });
    const pr = { lo: now + 40 * M, hi: now + 90 * M };
    const left = { work: 50, wait: 5 };
    expect(laneEta(plan, none, 'build', 30 * M, now, { pr, left })).toMatchObject({ pr, left });
  });
  it('a step past its estimate is due now, never in the past', () => {
    expect(laneEta(plan, none, 'build', 120 * M, now)!.next).toEqual({ lo: now, hi: now });
  });
  it('flags win over the plan, each its own; no plan and no flags is none', () => {
    const e = laneEta(
      plan,
      { etaNext: null, etaPr: { lo: 5, hi: 10, guess: false } },
      'pr',
      0,
      now,
    );
    expect(e).toEqual({
      next: { lo: now + 10 * M, hi: now + 20 * M },
      pr: { lo: now + 5 * M, hi: now + 10 * M },
      source: 'guess',
    });
    expect(laneEta(null, none, 'build', 0, now)).toBeNull();
    expect(
      laneEta(null, { etaNext: { lo: 1, hi: 2, guess: false }, etaPr: null }, 'build', 0, now),
    ).toEqual({
      next: { lo: now + M, hi: now + 2 * M },
      pr: null,
      source: 'measured',
    });
  });
  it('past the PR (merged), parked or blocked: nothing from the plan', () => {
    expect(laneEta(plan, none, 'merged', 0, now)).toBeNull();
    expect(laneEta(plan, none, 'blocked', 0, now)).toBeNull();
  });
  it('a phase the plan skips is done now', () => {
    expect(laneEta(plan, none, 'gate', 0, now)).toMatchObject({
      next: { lo: now, hi: now },
      pr: null,
    });
  });
});

describe('writeLane', () => {
  const args = (a: string[]): LaneArgs => parseLaneArgs(a);
  it('takes ready up to local, never back from dev or later (that ready is the queue READY)', () => {
    const d = dir();
    writeLane(d, args(['review']), env());
    expect(writeLane(d, args(['ready']), env(T1))).toBe(
      'lane tower-web: local · no PR time (no file count: --files <n>)',
    );
    writeLane(d, args(['pr']), env(T1));
    expect(() => writeLane(d, args(['ready']), env(T1))).toThrow(/at pr.*hub's to set/);
    expect(read(d)).toMatchObject({ phase: 'pr' });
    expect(writeLane(d, args(['local']), env(T1))).toBe(
      'lane tower-web: local · no PR time (no file count: --files <n>)',
    ); // the real name still goes back
  });
  it('writes tmp + rename, keeps phaseSince while the phase is unchanged and resets it on a change', () => {
    const d = dir();
    expect(writeLane(d, args(['review', '--step', 'round 1 of 3']), env())).toBe(
      'lane tower-web: review · round 1 of 3 · no PR time (no file count: --files <n>)',
    );
    expect(read(d)).toMatchObject({
      v: 1,
      branch: 'tower-web',
      session: 'auto-6',
      phase: 'review',
      phaseSince: T0.toISOString(),
      sha: 'a'.repeat(40),
    });
    writeLane(d, args(['review', '--step', 'round 2 of 3']), env(T1));
    expect(read(d)).toMatchObject({
      step: 'round 2 of 3',
      phaseSince: T0.toISOString(),
      updatedAt: T1.toISOString(),
    });
    writeLane(d, args(['dev']), env(T1));
    expect(read(d)).toMatchObject({ phase: 'dev', step: null, phaseSince: T1.toISOString() });
    expect(existsSync(join(d, `lanes/tower-web.json.tmp.${process.pid}`))).toBe(false);
  });
  it('clears needs on any write without --needs; keeps the PR number', () => {
    const d = dir();
    writeLane(d, args(['dev', '--needs', 'Safari pass', '--cmd', 'open x', '--pr', '7']), env());
    expect(read(d).needs).toMatchObject({ what: 'Safari pass' });
    writeLane(d, args(['dev', '--step', 'devcheck']), env(T1));
    expect(read(d)).toMatchObject({ needs: null, pr: 7 });
  });
  it('keeps the plan across writes and accrues the time per phase on a change; parked time counts to no step', () => {
    const d = dir();
    const at = (min: number) => new Date(T0.getTime() + min * 60e3);
    writeLane(
      d,
      args(['build', '--plan', 'build=60-90,review=20-40,pr=10-20', '--files', '12']),
      env(at(0)),
    );
    expect(read(d)).toMatchObject({
      files: 12,
      plan: [
        { phase: 'build', lo: 60, hi: 90, source: 'measured', spentMs: 0 },
        { phase: 'review', spentMs: 0 },
        { phase: 'pr', spentMs: 0 },
      ],
      eta: {
        next: { lo: at(60).toISOString(), hi: at(90).toISOString() },
        pr: null, // no finished lanes to predict from
        source: 'measured',
      },
    });
    // same phase: nothing accrues, the ETA counts the time already in it
    writeLane(d, args(['build', '--step', 'half way']), env(at(30)));
    expect(read(d).plan[0].spentMs).toBe(0);
    expect(read(d).eta.next).toEqual({ lo: at(60).toISOString(), hi: at(90).toISOString() });
    expect(read(d).files).toBe(12);
    // a change: build took 70 min
    expect(writeLane(d, args(['review']), env(at(70)))).toBe(
      'lane tower-web: review · no PR time yet (too few finished lanes measured: pnpm usage lane-times)',
    );
    expect(read(d).plan[0].spentMs).toBe(70 * 60e3);
    writeLane(d, args(['parked']), env(at(80)));
    expect(read(d).plan[1].spentMs).toBe(10 * 60e3);
    expect(read(d).eta).toBeNull();
    writeLane(d, args(['review']), env(at(200))); // 120 min parked: no step
    expect(read(d).plan.map((s: { spentMs: number }) => s.spentMs)).toEqual([
      70 * 60e3,
      10 * 60e3,
      0,
    ]);
    // a new plan keeps what each step has taken
    writeLane(d, args(['review', '--plan', 'review=30-50,pr=10-20?']), env(at(200)));
    expect(read(d).plan).toEqual([
      { phase: 'review', lo: 30, hi: 50, source: 'measured', spentMs: 10 * 60e3 },
      { phase: 'pr', lo: 10, hi: 20, source: 'guess', spentMs: 0 },
    ]);
    expect(read(d).eta.source).toBe('measured'); // the guess is a later step's
  });
  it('no plan and no flags writes no ETA', () => {
    const d = dir();
    expect(writeLane(d, args(['build']), env())).toBe(
      'lane tower-web: build · no PR time (no file count: --files <n>)',
    );
    expect(read(d)).toMatchObject({ plan: null, eta: null, files: null });
  });
  it('--clear removes the file; a bad branch name is refused', () => {
    const d = dir();
    writeLane(d, args(['build']), env());
    expect(writeLane(d, args(['--clear']), env())).toBe('lane tower-web: cleared');
    expect(existsSync(join(d, 'lanes/tower-web.json'))).toBe(false);
    expect(() => writeLane(d, args(['build']), { ...env(), branch: '../evil' })).toThrow(
      /not a lane name/,
    );
    expect(() => writeLane(d, args(['build']), { ...env(), branch: 'Feature/X' })).toThrow(
      /not a lane name/,
    );
  });
});

describe('readLanes / parseLane', () => {
  it('a missing dir is no lanes; a bad file is a problem row, never dropped', () => {
    expect(readLanes(dir())).toEqual({ lanes: [], problems: [] });
    const d = dir();
    mkdirSync(join(d, 'lanes'));
    writeLane(d, parseLaneArgs(['gate']), env());
    writeFileSync(join(d, 'lanes/broken.json'), '{nope');
    writeFileSync(
      join(d, 'lanes/other.json'),
      JSON.stringify({ v: 1, branch: 'tower-web', phase: 'gate', updatedAt: T0.toISOString() }),
    );
    const r = readLanes(d);
    expect(r.lanes.map((l) => l.branch)).toEqual(['tower-web']);
    expect(r.problems.map((p) => [p.file, p.problem.split(':')[0]])).toEqual([
      ['broken.json', 'not JSON'],
      ['other.json', 'branch missing or not the file name'],
    ]);
  });
  it('drops a non-https link and an unknown slot; cleans text', () => {
    const l = parseLane(
      JSON.stringify({
        v: 1,
        branch: 'x',
        phase: 'dev',
        updatedAt: T0.toISOString(),
        slot: 'prod',
        step: 'a\u001b[2Jb',
        needs: { what: 'w', link: 'javascript:alert(1)' },
      }),
      'x.json',
    );
    expect(l).toMatchObject({ slot: null, step: 'a[2Jb', needs: { what: 'w', link: null } });
    expect(parseLane(JSON.stringify({ v: 2 }), 'x.json')).toMatchObject({
      problem: 'v is 2, want 1',
    });
    expect(
      parseLane(
        JSON.stringify({ v: 1, branch: 'x', phase: 'nope', updatedAt: T0.toISOString() }),
        'x.json',
      ),
    ).toMatchObject({ problem: 'phase "nope"' });
  });
  it('reads the plan and ETAs; a malformed one is absent, never a problem row', () => {
    const base = { v: 1, branch: 'x', phase: 'build', updatedAt: T0.toISOString() };
    const good = {
      ...base,
      files: 9,
      plan: [{ phase: 'build', lo: 10, hi: 20, source: 'guess', spentMs: 600000 }],
      eta: { next: { lo: T0.toISOString(), hi: T1.toISOString() }, pr: null, source: 'guess' },
    };
    expect(parseLane(JSON.stringify(good), 'x.json')).toMatchObject({
      files: 9,
      plan: [{ phase: 'build', lo: 10, hi: 20, source: 'guess', spentMs: 600000 }],
      eta: { next: { lo: T0.getTime(), hi: T1.getTime() }, pr: null, source: 'guess' },
    });
    for (const bad of [
      { plan: [{ phase: 'ship', lo: 1, hi: 2, source: 'guess' }] },
      { plan: [{ phase: 'build', lo: 3, hi: 2, source: 'guess' }] },
      { plan: [{ phase: 'build', lo: 1, hi: 2, source: 'hunch' }] },
      { plan: 'build=1-2' },
      { eta: { next: { lo: T1.toISOString(), hi: T0.toISOString() }, source: 'guess' } },
      { eta: { next: { lo: T0.toISOString(), hi: T1.toISOString() }, source: 'hunch' } },
      { files: -1 },
    ]) {
      const l = parseLane(JSON.stringify({ ...base, ...bad }), 'x.json');
      expect(l).toMatchObject({ phase: 'build' });
      expect(l).toMatchObject({
        ...('plan' in bad ? { plan: null } : {}),
        ...('eta' in bad ? { eta: null } : {}),
      });
      if ('files' in bad) expect(l).toMatchObject({ files: null });
    }
    // an old file without them reads as before
    expect(parseLane(JSON.stringify(base), 'x.json')).toMatchObject({
      files: null,
      plan: null,
      eta: null,
    });
  });
});

describe('the predicted PR time', () => {
  const args = parseLaneArgs;
  const at = (min: number) => new Date(T0.getTime() + min * 60e3);
  const min = (iso: string) => Math.round((Date.parse(iso) - T0.getTime()) / 60e3);
  // Each of 40 lanes: 70 minutes of work, 10 a phase, and 7 of waiting; a few finished much faster or slower. The
  // spread is in which phase ran long, so the phase ranges added up are far wider than the lanes themselves.
  const board = (n = 40) => {
    const d = dir();
    const lanes = Array.from({ length: n }, (_, i) => {
      const shares = Array.from({ length: 7 }, (_, k) => (k === i % 7 ? 0.7 : 0.05));
      return lane(i, { work: 70 + (i % 5), live: 7, dev: true, shares });
    });
    append(join(d, TIMES), lanes);
    return d;
  };

  it('--files predicts the window and the plan, and records the prediction once', () => {
    const d = board();
    const echo = writeLane(d, args(['plan', '--files', '10', '--holds', '1', '--ui']), env());
    expect(echo).toMatch(/· PR ~\d\d:\d\d \(\d\d:\d\d–\d\d:\d\d\)$/);
    const f = read(d);
    expect(f.basis).toEqual({
      holds: 1,
      ui: true,
      ios: false,
      infra: false,
      stacked: false,
      reached: 'plan',
    });
    expect(f.eta.left).toEqual({ work: 72, wait: 7 });
    const sumHi = f.plan.reduce((n: number, s: { hi: number }) => n + s.hi, 0);
    expect(f.plan).toHaveLength(7);
    expect(min(f.eta.pr.lo)).toBeGreaterThan(60);
    expect(min(f.eta.pr.hi)).toBeLessThan(100);
    expect(sumHi).toBeGreaterThan(200);
    const [p, ...more] = readPredictions(d);
    expect(more).toEqual([]);
    expect(p).toMatchObject({
      lane: 'tower-web',
      at: T0.getTime(),
      phase: 'plan',
      files: 10,
      holds: 1,
      ui: true,
    });
    expect(p!.total.point).toBeCloseTo(79, 0);
  });

  it('a write without --files carries the inputs, predicts again and records nothing', () => {
    const d = board();
    writeLane(d, args(['plan', '--files', '10', '--holds', '1']), env());
    writeLane(d, args(['review', '--step', 'round 1']), env(at(50)));
    expect(read(d)).toMatchObject({ files: 10, basis: { holds: 1, reached: 'review' } });
    expect(read(d).eta.left.work).toBeLessThan(72);
    expect(readPredictions(d)).toHaveLength(1);
  });

  it('a step back keeps the furthest phase; back to plan starts again', () => {
    const d = board();
    writeLane(d, args(['dev', '--files', '10', '--holds', '1']), env());
    const left = read(d).eta.left;
    writeLane(d, args(['build']), env());
    writeLane(d, args(['build', '--step', 'a second write']), env());
    expect(read(d)).toMatchObject({ phase: 'build', basis: { reached: 'dev' }, eta: { left } });
    writeLane(d, args(['plan']), env());
    expect(read(d).basis.reached).toBe('plan');
    expect(read(d).eta.left.work).toBeGreaterThan(left.work);
  });

  it('no PR time once the PR is open, a fix back on dev included; an old file the same', () => {
    const d = board();
    writeLane(d, args(['pr', '--files', '10', '--holds', '1']), env());
    expect(read(d).eta.pr).not.toBeNull();
    const echo = writeLane(d, args(['pr', '--pr', '41']), env(at(5)));
    expect(echo).toBe('lane tower-web: pr');
    expect(read(d).eta?.pr ?? null).toBeNull();
    writeLane(d, args(['dev']), env(at(60)));
    expect(read(d)).toMatchObject({ pr: 41, phase: 'dev' });
    expect(read(d).eta?.pr ?? null).toBeNull();
    const old = { ...read(d), basis: undefined, eta: { source: 'guess', pr: { lo: T0, hi: T0 } } };
    writeFileSync(join(d, 'lanes/tower-web.json'), JSON.stringify(old));
    expect(readLanes(d).lanes[0]!.eta?.pr ?? null).toBeNull();
  });

  // Each write 30 min after the last, from a first one that sets the inputs and a step plan.
  const PLAN = 'plan=1-2,build=3-4,review=5-6,dev=7-8,pr=9-10';
  const chain = (...writes: string[]) => {
    const d = board();
    const [first, ...rest] = writes;
    const set = ['--files', '10', '--holds', '1', '--plan', PLAN];
    writeLane(d, args([...first!.split(' '), ...set]), env());
    rest.forEach((w, i) => writeLane(d, args(w.split(' ')), env(at(30 * (i + 1)))));
    return d;
  };
  const state = (d: string) => {
    const f = read(d);
    const spent = f.plan.filter((s: { spentMs: number }) => s.spentMs > 0);
    return {
      pr: f.pr,
      reached: f.basis.reached,
      spent: spent.map((s: { phase: string; spentMs: number }) => [s.phase, s.spentMs / 60e3]),
    };
  };
  const kickoffLeft = () => read(chain('plan')).eta.left;

  it.each([
    [['dev', 'plan']],
    [['dev', 'parked', 'plan']],
    [['pr --pr 41', 'blocked', 'plan']],
    [['pr --pr 41', 'merged', 'build']],
    [['pr --pr 41', 'merged', 'parked', 'build']],
    [['pr --pr 41', 'cleanup', 'blocked', 'plan']],
    [['dev', 'parked', 'blocked', 'plan']],
    [['pr --pr 41', 'cleanup', 'build']],
  ])('a new lane on the name drops the PR, the progress and the time spent: %j', (writes) => {
    const d = chain(...writes);
    const last = writes.at(-1)!;
    expect(state(d)).toEqual({ pr: null, reached: last, spent: [] });
    expect(read(d).eta.pr).not.toBeNull();
    if (last === 'plan') expect(read(d).eta.left).toEqual(kickoffLeft());
    else expect(read(d).eta.left.work).toBeGreaterThan(0);
  });

  it('parked, blocked, merged and cleanup never start a lane; a merge is the furthest phase', () => {
    expect(state(chain('dev', 'parked'))).toEqual({
      pr: null,
      reached: 'dev',
      spent: [['dev', 30]],
    });
    const open = { pr: 41, spent: [['pr', 30]] };
    expect(state(chain('pr --pr 41', 'blocked'))).toEqual({ ...open, reached: 'pr' });
    expect(state(chain('pr --pr 41', 'merged'))).toEqual({ ...open, reached: 'merged' });
    expect(state(chain('pr --pr 41', 'merged', 'parked'))).toEqual({ ...open, reached: 'merged' });
    expect(state(chain('pr --pr 41', 'merged', 'cleanup'))).toEqual({ ...open, reached: 'merged' });
  });

  it('a step back to anything but plan carries all three', () => {
    const left = read(chain('dev')).eta.left;
    for (const back of [
      ['dev', 'build'],
      ['dev', 'parked', 'build'],
    ]) {
      const d = chain(...back);
      expect(state(d)).toEqual({ pr: null, reached: 'dev', spent: [['dev', 30]] });
      expect(read(d).eta.left).toEqual(left);
    }
    const fix = { pr: 41, reached: 'pr', spent: [['pr', 30]] };
    expect(state(chain('pr --pr 41', 'dev'))).toEqual(fix);
    expect(state(chain('pr --pr 41', 'parked', 'dev'))).toEqual(fix);
  });

  it('plan again, parked between or not, is the same lane; a --pr on the write is kept', () => {
    const same = { pr: 42, reached: 'plan', spent: [] };
    expect(state(chain('plan --pr 42', 'plan'))).toEqual(same);
    expect(state(chain('plan --pr 42', 'plan --files 12'))).toEqual(same);
    expect(state(chain('plan --pr 42', 'parked', 'plan'))).toEqual({
      ...same,
      spent: [['plan', 30]],
    });
    expect(state(chain('plan --pr 42', 'parked', 'build'))).toEqual({
      pr: 42,
      reached: 'build',
      spent: [['plan', 30]],
    });
    expect(state(chain('merged --pr 41', 'plan --pr 42'))).toEqual(same); // said, so kept
  });

  it('ready is refused past a merge, parked or blocked since; a fix back from dev may say it again', () => {
    const ready = (d: string) => () => writeLane(d, args(['ready']), env(at(200)));
    expect(ready(chain('pr --pr 41', 'merged', 'blocked'))).toThrow(/this lane is at merged/);
    expect(ready(chain('pr --pr 41', 'cleanup'))).toThrow(/this lane is at merged/);
    expect(ready(chain('dev'))).toThrow(/this lane is at dev/);
    expect(ready(chain('dev', 'review'))()).toMatch(/^lane tower-web: local/);
  });

  it('a new lane never inherits the phase just left, and counts its own', () => {
    expect(state(chain('review', 'plan'))).toMatchObject({ spent: [] });
    expect(state(chain('review', 'plan', 'build'))).toMatchObject({ spent: [['plan', 30]] });
  });

  it('files written before `basis`, and by its first version', () => {
    const from = (o: object, ...writes: string[]) => {
      const d = chain('pr --pr 41');
      const f = read(d);
      const plan = f.plan.map((s: object) => ({ ...s, spentMs: 60e3 })); // a minute in every step
      writeFileSync(join(d, 'lanes/tower-web.json'), JSON.stringify({ ...f, plan, ...o }));
      writes.forEach((w, i) => writeLane(d, args([w]), env(at(30 * (i + 1)))));
      return state(d);
    };
    const parked = { phase: 'parked', basis: undefined };
    const fresh = { pr: null, spent: [] };
    expect(from(parked, 'plan')).toEqual({ ...fresh, reached: 'plan' });
    expect(from({ phase: 'dev', basis: undefined }, 'plan')).toEqual({ ...fresh, reached: 'plan' });
    expect(from(parked, 'build').spent).toContainEqual(['dev', 1]); // the same lane keeps it
    expect(from(parked, 'parked')).toMatchObject({ pr: 41, reached: null });
    expect(from(parked, 'parked', 'plan')).toEqual({ ...fresh, reached: 'plan' });
    expect(from(parked, 'build')).toMatchObject({ pr: 41, reached: 'build' }); // late rather than early
    expect(from({ phase: 'merged' }, 'build')).toEqual({ ...fresh, reached: 'build' }); // its `reached` says pr
  });

  it('reads a furthest phase of merged and none back; anything else is no basis', () => {
    const d = chain('build');
    const parsed = (reached: unknown) =>
      parseLane(JSON.stringify({ ...read(d), basis: { reached } }), 'tower-web.json');
    expect(parsed('merged')).toMatchObject({ basis: { reached: 'merged' } });
    expect(parsed(null)).toMatchObject({ basis: { reached: null } });
    expect(parsed('lunch')).toMatchObject({ basis: null });
    expect(parsed(undefined)).toMatchObject({ basis: null });
  });

  it('says why a write has no PR time', () => {
    const d = board();
    expect(writeLane(d, args(['build']), env())).toMatch(
      /no PR time \(no file count: --files <n>\)$/,
    );
    writeLane(d, args(['build', '--files', '10']), env());
    expect(writeLane(d, args(['parked']), env())).toMatch(/no PR time while parked$/);
    expect(writeLane(d, args(['blocked']), env())).toMatch(/no PR time while blocked$/);
    expect(writeLane(d, args(['merged']), env())).toBe('lane tower-web: merged');
  });

  it('idle hours in a phase, and parking, move the PR time by that long, never into the past', () => {
    const d = board();
    writeLane(d, args(['build', '--files', '10', '--holds', '1']), env());
    const first = read(d).eta;
    writeLane(d, args(['build', '--step', 'next day']), env(at(600)));
    expect(read(d).eta.left).toEqual(first.left);
    expect(min(read(d).eta.pr.lo)).toBe(min(first.pr.lo) + 600);
    writeLane(d, args(['parked']), env(at(610)));
    expect(read(d).eta).toBeNull();
    writeLane(d, args(['build']), env(at(2000)));
    expect(read(d).basis.reached).toBe('build');
    expect(min(read(d).eta.pr.lo)).toBe(min(first.pr.lo) + 2000);
  });

  it('--eta-pr still wins; a given --plan is kept', () => {
    const d = board();
    writeLane(d, args(['plan', '--files', '10', '--eta-pr', '5-9', '--plan', 'build=1-2']), env());
    expect(min(read(d).eta.pr.hi)).toBe(9);
    expect(read(d).eta.left).toBeNull();
    expect(read(d).plan).toMatchObject([{ phase: 'build', lo: 1, hi: 2 }]);
  });

  it('too few finished lanes: writes, with no PR time and no record', () => {
    const d = board(19);
    expect(writeLane(d, args(['plan', '--files', '10']), env())).toMatch(/no PR time yet/);
    expect(read(d)).toMatchObject({ plan: null, eta: null, files: 10 });
    expect(existsSync(join(d, PREDICTIONS))).toBe(false);
  });

  it('a file from before predictions never shows its added-up window', () => {
    const d = dir();
    const old = (files: number | null) => {
      mkdirSync(join(d, 'lanes'), { recursive: true });
      writeLane(d, args(['review', '--plan', 'review=1-2', '--eta-pr', '10-900']), env());
      const f = { ...read(d), files, basis: undefined };
      writeFileSync(join(d, 'lanes/tower-web.json'), JSON.stringify(f));
      return readLanes(d).lanes[0]!.eta!;
    };
    expect(old(10)).toMatchObject({ pr: null, next: expect.anything() }); // nothing to predict from
    append(join(d, TIMES), history(40));
    const { pr } = old(10);
    expect(pr!.hi).toBeLessThan(T0.getTime() + 600 * 60e3);
    expect(pr!.lo).toBeGreaterThan(T0.getTime());
    expect(old(null).pr).toBeNull(); // no file count
  });

  it('reads a malformed basis as none, and refuses bad or stray flags', () => {
    const d = board();
    writeLane(d, args(['build', '--files', '10']), env());
    const f = { ...read(d), basis: { holds: 'x', reached: 'lunch' } };
    expect(parseLane(JSON.stringify(f), 'tower-web.json')).toMatchObject({ basis: null });
    expect(() => args(['build', '--files', '1', '--holds', 'x'])).toThrow(/--holds wants/);
    expect(() => args(['build', '--ui'])).toThrow(/go with --files/);
    expect(() => args(['--clear', '--ui'])).toThrow(/nothing else/);
  });
});
