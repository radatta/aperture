// The pure ETA model (eta.ts): grouping, kinds, features, the product of multipliers, the band, the output rules.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  countOthers,
  eventEta,
  features,
  formatEstimate,
  groupOf,
  kindOf,
  parseModel,
  predict,
  ptHour,
  type Ctx,
  type Model,
} from './eta.ts';

const shipped = JSON.parse(
  readFileSync(new URL('../../board/eta-model.json', import.meta.url), 'utf8'),
);
// 20:00 PT on a weekday in PST: evening, so daytime is off
const EVENING = Date.parse('2026-11-27T04:00:00Z');
const NOON = Date.parse('2026-11-27T20:00:00Z');

const mult = (x: number, lo = x * 0.9, hi = x * 1.1) => ({ x, lo, hi });
const fit = { date: '2026-11-18', from: 'a', to: 'b', n: 100, source: 'test' };
// a small invented model: round numbers so the products can be checked by hand
const model: Model = {
  v: 1,
  refit: 'x',
  classes: {
    LINT: {
      fit,
      baselineSec: 10,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.5,
      mult: {
        first: mult(3),
        stale: mult(1.5),
        otherSuite: mult(2),
        otherUi: mult(1.2, 0.8, 1.6),
        daytime: mult(1.25),
        lpm: mult(1.4),
        inGate: mult(1.6),
      },
    },
    TC: {
      fit,
      baselineSec: 4,
      band: { lo: 0.1, hi: 5 },
      r2Heldout: 0.1,
      mult: { first: mult(5), stale: mult(1.5) },
      mixture: {
        firstSec: 30,
        mainMovedSec: 11,
        warmSec: 4,
        noopShare: 0.15,
        noopUnderSec: 2,
        tailLoSec: 50,
        tailHiSec: 75,
      },
    },
    FILE: {
      fit,
      baselineSec: 1,
      band: { lo: 0.25, hi: 3 },
      r2Heldout: 0.4,
      mult: { otherSuite: mult(1.5) },
      medianSec: 6,
      bandNoPrev: { lo: 0.2, hi: 8 },
    },
    GATE: {
      fit,
      baselineSec: 40,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.2,
      mult: { wide: mult(4) },
    },
    UI: {
      fit,
      baselineSec: 600,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.2,
      mult: { deployed: mult(1.2), delta: mult(0.15) },
    },
  },
};
const ctx = (o: Partial<Ctx> = {}): Ctx => ({
  now: EVENING,
  job: { class: 'lint', label: 'lint', cmd: 'pnpm lint' },
  inGate: false,
  others: { suite: 0, ui: 0, light: 0 },
  prev: { end: EVENING - 60_000 },
  mainAt: EVENING - 3_600_000,
  lpm: false,
  prevCmdSec: null,
  ...o,
});

describe('groupOf', () => {
  it('groups the classes as join.py did, through the gate step wrapper', () => {
    expect(groupOf({ class: 'typecheck', cmd: 'pnpm typecheck' })).toBe('TC');
    expect(
      groupOf({ class: 'gate-typecheck', cmd: 'sh scripts/src/gate/step.sh pnpm typecheck' }),
    ).toBe('TC');
    expect(groupOf({ class: 'gate-lint', cmd: 'sh /abs/scripts/src/gate/step.sh pnpm lint' })).toBe(
      'LINT',
    );
    expect(groupOf({ class: 'test', label: 'test', cmd: 'pnpm test' })).toBe('SUITE');
    expect(groupOf({ class: 'test', label: 'full-flake', cmd: 'pnpm test' })).toBeNull();
    expect(groupOf({ class: 'gate-test-fast', label: 'test-fast:app' })).toBe('FAST');
    expect(groupOf({ class: 'gate-wide', label: 'gate:wide', cmd: 'pnpm gate:fast' })).toBe('GATE');
    expect(groupOf({ class: 'ui', cmd: 'pnpm devcheck --tier delta' })).toBe('UI');
    expect(groupOf({ class: 'ui', cmd: 'chromium shot' })).toBeNull();
    expect(groupOf({ class: 'test-file', cmd: 'pnpm vitest run x' })).toBe('FILE');
    expect(groupOf({ class: 'typecheck', cmd: 'pnpm -C app typecheck' })).toBeNull();
    expect(groupOf({ class: 'build', cmd: 'pnpm build' })).toBeNull();
    // heavy.sh rewrites a full suite when limits.json sets tuning.test.workspaceConcurrency
    expect(
      groupOf({ class: 'test', label: 'test', cmd: 'pnpm -r --workspace-concurrency=3 test' }),
    ).toBe('SUITE');
    expect(groupOf({ class: 'test', label: 'test', cmd: 'pnpm -r test' })).toBeNull();
  });

  it('gives a gate:fast --remote outer run no group (it runs no tests here: R1)', () => {
    expect(groupOf({ class: 'gate-narrow', cmd: 'pnpm gate:fast --remote' })).toBeNull();
    expect(groupOf({ class: 'gate-wide', cmd: 'node gate/cli.ts fast --remote --x' })).toBeNull();
    expect(groupOf({ class: 'gate-narrow', cmd: 'pnpm gate:fast --remotely' })).toBe('GATE');
  });
});

describe('kinds', () => {
  it('maps heavy strings to kinds and counts the three buckets', () => {
    expect(
      [
        'gate:wide',
        'test-fast:app',
        'test-file',
        'review-single',
        'test',
        'full-flake',
        'ui',
        'lint',
      ].map(kindOf),
    ).toEqual(['gate', 'fast', 'file', 'file', 'test', 'test', 'ui', 'lint']);
    expect(
      countOthers([
        'test',
        'gate:narrow',
        'ui',
        'typecheck',
        'lint',
        'test-fast:cdk',
        'test-file',
        'warm',
      ]),
    ).toEqual({
      suite: 2,
      ui: 1,
      light: 3,
    });
  });
});

describe('ptHour', () => {
  // the container runs in Pacific: a UTC process is the case a local-time read would get wrong
  const tz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'UTC';
  });
  afterAll(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });
  it('reads the Pacific hour on both sides of the DST change, whatever TZ the process has', () => {
    expect(new Date(Date.parse('2026-07-01T15:00:00Z')).getHours()).toBe(15); // the process is in UTC
    expect(ptHour(Date.parse('2026-07-01T15:00:00Z'))).toBe(8); // PDT
    expect(ptHour(Date.parse('2026-12-01T15:00:00Z'))).toBe(7); // PST
    expect(ptHour(Date.parse('2026-12-01T08:30:00Z'))).toBe(0); // midnight is 0, not 24
  });
});

describe('parseModel', () => {
  it('accepts the shipped model file with every class', () => {
    const r = parseModel(shipped);
    expect(r.problems).toEqual([]);
    expect(Object.keys(r.model!.classes).sort()).toEqual([
      'FAST',
      'FILE',
      'GATE',
      'LINT',
      'SUITE',
      'TC',
      'UI',
    ]);
  });

  it('refuses a broken file by naming each problem, and fills nothing in', () => {
    const bad = structuredClone(shipped);
    delete bad.classes.TC.mixture;
    bad.classes.LINT.mult.typo = { x: 1, lo: 1, hi: 1 };
    bad.classes.SUITE.band = { lo: 2, hi: 1 };
    bad.classes.UI.fit.date = 'yesterday';
    bad.classes.FAST.baselineSec = 0;
    delete bad.classes.FILE.bandNoPrev;
    bad.classes.NOPE = {};
    const r = parseModel(bad);
    expect(r.model).toBeNull();
    expect(r.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('classes.TC.mixture: missing'),
        'classes.LINT.mult.typo: unknown multiplier',
        'classes.SUITE.band: lo above hi',
        'classes.UI.fit.date: missing',
        'classes.FAST.baselineSec: not a positive number',
        'classes.FILE.bandNoPrev: missing',
        'classes.NOPE: unknown class',
      ]),
    );
    expect(parseModel({ ...shipped, v: 2 }).problems).toEqual(['v: expected 1, got 2']);
    expect(parseModel([]).model).toBeNull();
  });
});

describe('features', () => {
  it('first, stale by time, stale by a main merge, warm', () => {
    expect(features('LINT', ctx({ prev: null })).f).toMatchObject({ first: 1, stale: 0 });
    expect(features('LINT', ctx({ prev: { end: EVENING - 61 * 60_000 } })).f).toMatchObject({
      first: 0,
      stale: 1,
    });
    expect(features('LINT', ctx({ prev: { end: EVENING - 60 * 60_000 } })).f).toMatchObject({
      stale: 0,
    });
    expect(features('LINT', ctx({ mainAt: EVENING - 30_000 })).f).toMatchObject({
      first: 0,
      stale: 1,
    });
    expect(features('LINT', ctx()).f).toMatchObject({ first: 0, stale: 0 });
  });

  it('a typed word pins the state over the history', () => {
    expect(features('LINT', ctx({ pinned: 'first' })).f).toMatchObject({ first: 1, stale: 0 });
    expect(features('LINT', ctx({ prev: null, pinned: 'warm' })).f).toMatchObject({
      first: 0,
      stale: 0,
    });
    expect(features('LINT', ctx({ prev: null, pinned: 'stale' })).f).toMatchObject({
      first: 0,
      stale: 1,
    });
  });

  it('names what it could not read, and applies nothing for it', () => {
    const { f, unknown } = features('LINT', ctx({ others: null, lpm: null, mainAt: null }));
    expect(f).toMatchObject({ otherSuite: 0, otherUi: 0, otherLight: 0, lpm: 0, stale: 0 });
    expect(unknown).toHaveLength(3);
    expect(unknown.join(' ')).toMatch(/main moved.*other heavy.*power/);
  });

  it('daytime is 07–18 PT, inGate never for the gate itself, the package, width and tier', () => {
    expect(features('LINT', ctx({ now: NOON })).f.daytime).toBe(1);
    expect(features('LINT', ctx({ now: Date.parse('2026-11-27T02:00:00Z') })).f.daytime).toBe(0); // 18:00 PT
    expect(features('LINT', ctx({ inGate: true })).f.inGate).toBe(1);
    expect(features('GATE', ctx({ inGate: true, job: { class: 'gate-wide' } })).f).toMatchObject({
      inGate: 0,
      wide: 1,
    });
    const fast = features(
      'FAST',
      ctx({ job: { class: 'test-fast', label: 'test-fast:packages/shared' } }),
    ).f;
    expect([fast.pkgShared, fast.pkgApp]).toEqual([1, 0]);
    expect(
      features('UI', ctx({ job: { class: 'ui', cmd: 'pnpm devcheck:local --tier full' } })).f,
    ).toMatchObject({ deployed: 0, delta: 0 });
    expect(
      features('UI', ctx({ job: { class: 'ui', cmd: 'pnpm devcheck --tier delta' } })).f,
    ).toMatchObject({ deployed: 1, delta: 1 });
    expect(
      features('UI', ctx({ job: { class: 'ui', cmd: 'pnpm devcheck --tier=delta' } })).f.delta,
    ).toBe(1);
  });

  it('no lane found: first and stale are unknown and off, unless a word pins them', () => {
    const r = features('LINT', ctx({ prev: null, noLane: true }));
    expect(r.f).toMatchObject({ first: 0, stale: 0 });
    expect(r.unknown).toEqual(['first run and stale (no lane found): not applied']);
    const p = features('LINT', ctx({ prev: null, noLane: true, pinned: 'first' }));
    expect([p.f.first, p.unknown]).toEqual([1, []]);
  });
});

describe('predict', () => {
  it('baseline × each applied multiplier, a count as a power, the band around the point', () => {
    const e = predict(
      model,
      'LINT',
      ctx({ prev: null, others: { suite: 2, ui: 1, light: 4 }, lpm: true, now: NOON }),
    )!;
    // 10 × first 3 × suite 2² × ui 1.2 × daytime 1.25 × lpm 1.4 (no otherLight in this model: never applied)
    expect(e.sec).toBeCloseTo(10 * 3 * 4 * 1.2 * 1.25 * 1.4);
    expect([e.lo, e.hi]).toEqual([e.sec * 0.5, e.sec * 2]);
    expect(e.applied.map((a) => [a.name, a.count, a.ns])).toEqual([
      ['first', 1, false],
      ['otherSuite', 2, false],
      ['otherUi', 1, true],
      ['daytime', 1, false],
      ['lpm', 1, false],
    ]);
    expect(predict(model, 'LINT', ctx())!.sec).toBe(10);
    expect(predict(model, 'SUITE', ctx())).toBeNull(); // no entry: no estimate
  });

  it('typecheck carries its mixture and the state this run is in', () => {
    expect(predict(model, 'TC', ctx({ prev: null }))!.mixture!.state).toBe('first');
    expect(predict(model, 'TC', ctx({ mainAt: EVENING - 1000 }))!.mixture!.state).toBe('mainMoved');
    expect(predict(model, 'TC', ctx())!.mixture!.state).toBe('warm');
    expect(predict(model, 'TC', ctx({ prev: null, noLane: true }))!.mixture!.state).toBe('unknown');
  });

  it('a test file scales its last run of the same command; with none, the median and the wide band', () => {
    const e = predict(
      model,
      'FILE',
      ctx({ prevCmdSec: 8, others: { suite: 1, ui: 0, light: 0 } }),
    )!;
    expect(e.sec).toBeCloseTo(8 * 1.5);
    expect([e.lo, e.hi]).toEqual([e.sec * 0.25, e.sec * 3]);
    const n = predict(model, 'FILE', ctx({ others: { suite: 3, ui: 0, light: 0 } }))!;
    expect([n.sec, n.lo, n.hi, n.applied]).toEqual([6, 6 * 0.2, 6 * 8, []]);
    expect(n.wide).toBe(true);
  });
});

describe('formatEstimate', () => {
  it('never prints a lone point for typecheck: the mixture, the band, this run marked', () => {
    const e = predict(model, 'TC', ctx({ prev: null }))!;
    const s = formatEstimate(e, model.classes.TC!);
    expect(s).toMatch(/^typecheck: no point ETA/);
    expect(s).toMatch(/x0\.10–x5\.00/);
    expect(s).toMatch(/first run on a lane +~30 s {2}← this run/);
    expect(s).not.toMatch(/^typecheck: ~/m);
    expect(s).toMatch(
      / {2}15% of runs are a sub-2 s no-op; a tail to 50 s–75 s under contention$/m,
    );
  });

  it.each([
    [
      'stale',
      ctx({ mainAt: EVENING - 1000 }),
      /stale \(over 60 min, or main moved\) +~11 s {2}← this run/,
    ],
    ['warm', ctx(), /warm repeat +~4\.0 s {2}← this run/],
    ['unknown', ctx({ prev: null, noLane: true }), /^(?![\s\S]*← this run)/],
  ])('marks the typecheck mixture state: %s', (_, c, re) => {
    expect(formatEstimate(predict(model, 'TC', c)!, model.classes.TC!)).toMatch(re);
  });

  it('a test file prints its source: the last run, or the class median', () => {
    const file = { ...model.classes.FILE!, bandBorrowed: true };
    const m2 = { ...model, classes: { ...model.classes, FILE: file } };
    const s = formatEstimate(predict(m2, 'FILE', ctx({ prevCmdSec: 8 }))!, file).split('\n');
    expect(s.join('\n')).toMatch(
      /\n {2}from this lane's last run of the same command \(8\.0 s\).*band borrowed/,
    );
    const n = formatEstimate(predict(model, 'FILE', ctx())!, model.classes.FILE!).split('\n');
    expect(n[0]).toMatch(/^test-file: ~6\.0 s \(80% band 1\.2 s–48 s\) — a wide band/);
    expect(n[1]).toMatch(/^ {2}no earlier/);
  });

  it('names the variant: a devcheck target and tier, a package, a gate step', () => {
    const ui = predict(
      model,
      'UI',
      ctx({ job: { class: 'ui', cmd: 'pnpm devcheck --tier delta' } }),
    )!;
    expect(formatEstimate(ui, model.classes.UI!)).toMatch(/^ui \(dev, delta\): /);
    const lint = predict(
      model,
      'LINT',
      ctx({ inGate: true, job: { class: 'gate-lint', cmd: 'pnpm lint' } }),
    )!;
    expect(formatEstimate(lint, model.classes.LINT!)).toMatch(/^lint \(in a gate\): /);
  });

  it('prints the point, the band, each multiplier with n.s. and the unknowns', () => {
    const e = predict(model, 'LINT', ctx({ others: { suite: 2, ui: 1, light: 0 }, lpm: null }))!;
    const s = formatEstimate(e, model.classes.LINT!).split('\n');
    expect(s[0]).toMatch(/^lint: ~48 s \(80% band 24 s–96 s\) · fit 2026-11-18, n 100/);
    expect(s).toContain('  x2.00^2 per other suite or gate running (2)');
    expect(s).toContain('  x1.20 per other devcheck running (n.s.)');
    expect(s.at(-1)).toMatch(/^ {2}unknown: power/);
    const g = predict(model, 'GATE', ctx({ job: { class: 'gate-wide' } }))!;
    expect(formatEstimate(g, model.classes.GATE!)).toMatch(/^gate \(wide\): ~2\.7 min/);
  });

  it('the event key is small and scoreable', () => {
    const e = predict(model, 'LINT', ctx({ prev: null }))!;
    expect(eventEta(e)).toEqual({
      v: 1,
      group: 'LINT',
      sec: 30,
      lo: 15,
      hi: 60,
      applied: { first: 1 },
      model: '2026-11-18',
    });
  });
});
