import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cpu,
  context,
  dayNames,
  devSlots,
  estimates,
  heavySlots,
  jobs,
  maintainer,
  pace,
  parseReportTable,
  parseWhen,
  parseWindow,
  retro,
  reviews,
  rounds,
  union,
  usage,
  clip,
  devTimes,
  duration,
  total,
  waitsOf,
  type Inputs,
  type Section,
  MIN_RANK_H,
  phaseOf,
  relDir,
} from './retro.ts';
import { EXPECT, S, U, fixtureInputs } from './retro-fixture.ts';
import { planAt } from './tower/queue.ts';

const H = 3600e3;
const DAY = 24 * H;
const nums = (s: Section) => s.rows.map((r) => r[1]);
const row = (s: Section, what: string) => s.rows.find((r) => r[0].includes(what))?.[1];
const withTz = <T>(tz: string, f: () => T): T => {
  const old = process.env.TZ;
  process.env.TZ = tz;
  try {
    return f();
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
};
afterEach(() => void vi.useRealTimers());

describe('T1 the window', () => {
  const now = Date.parse('2026-01-12T12:00:00Z');
  it('Nd counts back from until; the default is 3d to now', () => {
    expect(parseWindow(undefined, undefined, now)).toEqual({ since: now - 3 * 24 * H, until: now });
    expect(parseWindow('1d', '2026-01-11T00:00:00Z', now)).toEqual({ since: S, until: U });
  });
  it('a bare date is local midnight, not UTC midnight', () => {
    expect(withTz('America/Los_Angeles', () => parseWhen('2026-01-10', null, 'since'))).toBe(
      Date.parse('2026-01-10T08:00:00Z'),
    );
    expect(withTz('UTC', () => parseWhen('2026-01-10', null, 'since'))).toBe(S);
  });
  it('an ISO instant with a zone; offsets honoured', () => {
    expect(parseWhen('2026-01-10T00:00:00Z', null, 'until')).toBe(S);
    expect(parseWhen('2026-01-09T16:00:00-08:00', null, 'until')).toBe(S);
    expect(parseWhen('2026-01-10T00:00Z', null, 'until')).toBe(S);
  });
  it.each(['soon', '3', '3h', '2026-02-30', '2026-01-10T00:00:00', '-1d', ''])(
    'refuses %j',
    (x) => {
      expect(() => parseWindow(x, undefined, now)).toThrow(/--since/);
    },
  );
  it('since at or after until refuses', () => {
    expect(() => parseWindow('2026-01-11T00:00:00Z', '2026-01-11T00:00:00Z', now)).toThrow(
      /before --until/,
    );
    expect(() => parseWindow('0d', undefined, now)).toThrow(/before --until/);
  });
  it('Nd is refused for --until (nothing to count back from)', () => {
    expect(() => parseWindow(undefined, '2d', now)).toThrow(/--until 2d/);
  });
  it('day names: one either side, in both namings', () => {
    const d = withTz('America/Los_Angeles', () => dayNames({ since: S, until: U }));
    expect(d[0]).toBe('2026-01-08'); // local, the evening before since's UTC day
    expect(d).toContain('2026-01-12');
    expect(d).toEqual([...new Set(d)].sort());
  });
});

describe('T2 CPU from samples', () => {
  const i = fixtureInputs();
  it('each tick covers its own real interval, clipped at both edges; null and late ticks are unmeasured', () => {
    expect(nums(cpu(i))).toEqual(EXPECT.cpu);
  });
  it('a null tick is not 0 cores: the average leaves it out', () => {
    expect(row(cpu(i), 'average')).toBe('5.44');
  });
  it('no samples → unknown, never 0', () => {
    const c = cpu({ ...i, samples: [] });
    expect(c.unknown).toMatch(/no samples/);
    expect(c.rows).toEqual([]);
    expect(c.candidates).toEqual([]);
  });
  it('a saturated stretch is a candidate in wall-h', () => {
    expect(cpu(i).candidates).toEqual([
      expect.objectContaining({ key: 'cpu', hours: 300 / 3600, unit: 'wall-h' }),
    ]);
  });
});

describe('T3 jobs by class', () => {
  const s = jobs(fixtureInputs());
  it('numbers per class; load tests and events outside the window out; the envelope last', () => {
    expect(nums(s)).toEqual(EXPECT.jobs);
    expect(s.rows[2]![0]).toMatch(/^gate-wide \(envelope/);
  });
  it('the test split keys missing cwd and workers as ?, never 0', () => {
    expect(s.rows.map((r) => r[0].trim())).toContain('test · app · ? · workers ?');
    expect(s.rows.map((r) => r[0].trim())).toContain('test · scripts · scripts · workers 4');
  });
  it('none → unknown', () => {
    expect(jobs({ ...fixtureInputs(), events: [] }).unknown).toMatch(/no job events/);
  });
  it('an empty class, a guard run and a load test are not jobs', () => {
    const base = { v: 1, t: new Date(S + H).toISOString(), kind: 'job', wallSec: 9, exit: 0 };
    const out = jobs({
      ...fixtureInputs(),
      events: [
        { ...base, class: '' },
        { ...base, class: 'test', guard: true },
        { ...base, class: 'test', loadTest: true },
      ],
    });
    expect(out.unknown).toMatch(/no job events/);
  });
  it('relDir: a worktree and the main checkout drop their prefix; the root is .', () => {
    expect(relDir('/workspace/.claude/worktrees/lane-a/scripts')).toBe('scripts');
    expect(relDir('/workspace/app')).toBe('app');
    expect(relDir('/workspace')).toBe('.');
    expect(relDir('/workspace/.claude/worktrees/lane-a')).toBe('.');
  });
});

describe('T3b heavy slots', () => {
  it('barriers() over the window', () => {
    expect(nums(heavySlots(fixtureInputs()))).toEqual(EXPECT.heavy);
  });
  it('no events in the window → unknown, not zero blocks', () => {
    const s = heavySlots({
      ...fixtureInputs(),
      events: [{ kind: 'lease', t: new Date(S - H).toISOString() }],
    });
    expect(s.unknown).toMatch(/no events/);
    expect(s.rows).toEqual([]);
  });
});

describe('T4 pace replay', () => {
  const i = fixtureInputs();
  it('a row governs to the next row or staleSec; a gap past staleSec is no reading, not the last state', () => {
    expect(nums(pace(i))).toEqual(EXPECT.pace);
    expect(pace(i).rows.map((r) => r[0].trim())).toEqual([
      'closed (any reason)',
      'cores',
      'state',
      'warming',
      'no reading',
      'lane starts by pace',
      'lane starts by cap',
    ]);
  });
  it('only load reasons rank: warming is not load', () => {
    expect(pace(i).candidates).toEqual([expect.objectContaining({ key: 'pace', hours: 1 })]);
  });
  it('no rows → unknown', () => {
    expect(pace({ ...i, pace: [] }).unknown).toMatch(/no vm-pace/);
  });
});

describe('T5 dev slots', () => {
  const i = fixtureInputs();
  const s = devSlots(i);
  it('holds are unioned, an unreleased hold stops at one TTL, waits from acquired.waitSec', () => {
    expect(nums(s)).toEqual(EXPECT.dev);
  });
  it('the five buckets of each slot partition the window exactly', () => {
    const d = devTimes(i);
    for (const x of Object.values(d.slots))
      expect(x.busy + x.unreleased + x.waiting + x.active + x.none).toBe(U - S);
  });
  it('overlapping holds are never summed past the window', () => {
    const many = Array.from({ length: 5 }, (_, k) => [
      {
        v: 1,
        t: new Date(S).toISOString(),
        kind: 'devlock',
        action: 'acquired',
        branch: `l${k}`,
        slot: 'dev',
        takenAt: new Date(S).toISOString(),
        waitSec: 0,
      },
      {
        v: 1,
        t: new Date(U).toISOString(),
        kind: 'devlock',
        action: 'released',
        branch: `l${k}`,
        slot: 'dev',
        heldSec: 86400,
      },
    ]).flat();
    expect(row(devSlots({ ...i, events: many }), 'dev')).toMatch(
      /^busy 24 h · unreleased 0 h · idle, a lane waiting 0 h/,
    );
  });
});

describe('T5b dev-lock edges', () => {
  const i = fixtureInputs();
  const ev = (hr: number, x: Record<string, unknown>) => ({
    v: 1,
    t: new Date(S + hr * H).toISOString(),
    kind: 'devlock',
    name: null,
    ...x,
  });
  const take = (hr: number, branch: string, x: Record<string, unknown> = {}) =>
    ev(hr, {
      action: 'acquired',
      branch,
      slot: 'dev',
      takenAt: new Date(S + hr * H).toISOString(),
      waitSec: 0,
      ...x,
    });
  const rel = (hr: number, branch: string) =>
    ev(hr, { action: 'released', branch, slot: 'dev', heldSec: 3600 });
  const dev = (events: unknown[]) => devSlots({ ...i, phases: [], events });
  // T28: a hold with no release row is busy one lock TTL (45 min), then unreleased to the slot's next take
  it('a hold with no release: busy one TTL, then unreleased to the next take of its slot', () => {
    const s = dev([take(1, 'a'), take(5, 'b'), rel(6, 'b')]); // [1, 1.75] + [5, 6]; unreleased [1.75, 5]
    expect(row(s, 'dev')).toMatch(/^busy 1\.8 h · unreleased 3\.3 h /);
    expect(row(s, 'no release')).toMatch(/^1 \(busy for one lock TTL, 45 min,/);
  });
  it('a hold still open at the end of the window: busy one TTL, unreleased to the window end', () => {
    expect(row(dev([take(20, 'a')]), 'dev')).toMatch(/^busy 0\.8 h · unreleased 3\.3 h /);
  });
  it('the same branch taking the slot again with no release: the first hold ends at that take', () => {
    const s = dev([take(1, 'a'), take(3, 'a'), rel(4, 'a')]); // [1, 1.75] + [3, 4]; unreleased [1.75, 3]
    expect(row(s, 'dev')).toMatch(/^busy 1\.8 h · unreleased 1\.3 h /);
  });
  it('a next take inside the TTL ends busy there; a lapsed release is busy for its heldSec', () => {
    // a busy [1, 1.5] (b's take ends it), b busy [1.5, 2.5]
    expect(row(dev([take(1, 'a'), take(1.5, 'b'), rel(2, 'b')]), 'dev')).toMatch(
      /^busy 1\.5 h · unreleased 0 h /,
    );
    const lapsed = ev(4, {
      action: 'released',
      branch: 'a',
      slot: 'dev',
      heldSec: 2700,
      lapsed: true,
    });
    expect(row(dev([take(1, 'a'), lapsed]), 'dev')).toMatch(/^busy 0\.8 h · unreleased 0 h /);
  });
  it("an older bot's release never ends a hold behind another branch's later take", () => {
    // a at 1 (no release), b at 2 released at 2.5; then a's takenAt-less release at 5 belongs to no read hold
    const relB = ev(2.5, { action: 'released', branch: 'b', slot: 'dev', heldSec: 1800 });
    const relA = ev(5, { action: 'released', branch: 'a', slot: 'dev' });
    expect(row(dev([take(1, 'a'), take(2, 'b'), relB, relA]), 'dev')).toMatch(
      /^busy 1\.3 h · unreleased 0\.3 h /, // [1, 1.75] + [2, 2.5]; unreleased [1.75, 2]
    );
  });
  it("a released row carrying another hold's takenAt never ends this hold", () => {
    const other = ev(3, {
      action: 'released',
      branch: 'a',
      slot: 'dev',
      takenAt: new Date(S + 0.5 * H).toISOString(),
      heldSec: 1800,
    });
    // a's hold at 2 stays release-less: busy [2, 2.75] + the other hold [0.5, 1]; unreleased [2.75, 24]
    expect(row(dev([take(2, 'a'), other]), 'dev')).toMatch(/^busy 1\.3 h · unreleased 21\.3 h /);
  });
  // T21: round 2's chain. The writer keeps one wait from 1 to the take at 2:18; the old code read 2.3 lane-h over 2
  // (it summed the claim beside the spans). This pins the union; the wait-end's own start is pinned by T24, T25 and
  // the orphan wait-end case.
  it("a wait-end is judged by its own lock wait's start: one wait, counted once", () => {
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'a' }),
      ev(2.1, { action: 'wait-end', branch: 'a', slot: 'dev', waitedSec: 3300 }),
      take(2.3, 'a', { waitSec: 4680, waitFrom: new Date(S + H).toISOString() }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('1.3 lane-h over 1 wait');
  });
  // T27: take edges
  it('a take with no claim inside an open wait still takes it', () => {
    const s = dev([ev(1, { action: 'wait-start', branch: 'a' }), take(1.5, 'a')]);
    expect(row(s, 'waiting for a slot')).toBe('0.5 lane-h over 1 wait');
  });
  it('a late acquired row acts at its takenAt: waits begun after the hold started are dropped', () => {
    const late = { ...take(2, 'a'), t: new Date(S + 3 * H).toISOString() };
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'a' }),
      ev(2.5, { action: 'wait-end', branch: 'a', slot: 'dev', waitedSec: 60 }),
      late,
    ]);
    expect(row(s, 'waiting for a slot')).toBe('1 lane-h over 1 wait');
  });
  it("waitSec with no waitFrom is anchored at the row's own time, where the writer measured it", () => {
    const late = { ...take(3, 'a', { waitSec: 9000 }), t: new Date(S + 3.5 * H).toISOString() };
    expect(row(dev([late]), 'waiting for a slot')).toBe('2 lane-h over 1 wait'); // [1, 3]
  });
  it('an orphan wait-end counts from its own start; one with no waitedSec from its row', () => {
    expect(
      row(
        dev([ev(5, { action: 'wait-end', branch: 'a', slot: 'dev', waitedSec: 1800 })]),
        'waiting',
      ),
    ).toBe('1.5 lane-h over 1 wait (1 with no take)');
    expect(row(dev([ev(5, { action: 'wait-end', branch: 'a', slot: 'dev' })]), 'waiting')).toBe(
      '1 lane-h over 1 wait (1 with no take)',
    );
  });
  it('two racing wait-start rows are one wait; a wait-start and a take in one instant are none', () => {
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'a' }),
      ev(1 + 1 / 60, { action: 'wait-start', branch: 'a' }),
      take(2, 'a', { waitSec: 3540, waitFrom: new Date(S + H + 60e3).toISOString() }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('1 lane-h over 1 wait');
    expect(row(dev([ev(3, { action: 'wait-start', branch: 'a' }), take(3, 'a')]), 'waiting')).toBe(
      '0 lane-h over 0 waits',
    );
  });
  it("a late repeat of an old hold's acquired row leaves a newer open wait alone", () => {
    const repeat = { ...take(1, 'a'), t: new Date(S + 5.5 * H).toISOString() };
    const s = dev([take(1, 'a'), ev(5, { action: 'wait-start', branch: 'a' }), repeat]);
    expect(row(s, 'waiting for a slot')).toBe('1 lane-h over 1 wait (1 with no take)');
  });
  it('two branches waiting at once: lane-hours add, the slot row counts the time once', () => {
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'a' }),
      ev(1, { action: 'wait-start', branch: 'b' }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('2 lane-h over 2 waits (2 with no take)');
    expect(row(s, 'dev')).toMatch(/idle, a lane waiting 1 h /);
  });
  it('an open wait counts to one OPEN_WAIT_MS past its last row; a wait-end keeps it alive', () => {
    const s = dev([
      ev(10, { action: 'wait-start', branch: 'w' }),
      ev(10.5, { action: 'wait-end', branch: 'w', slot: 'dev' }),
      ev(11, { action: 'wait-end', branch: 'w', slot: 'dev' }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('2 lane-h over 1 wait (1 with no take)');
  });
  it('a wait abandoned past OPEN_WAIT_MS closes there, and a later wait-start opens a new one', () => {
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'w' }),
      ev(5, { action: 'wait-start', branch: 'w' }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('2 lane-h over 2 waits (2 with no take)');
  });
  it('a wait that ends in a take counts once, from waitFrom when it is there', () => {
    const s = dev([
      ev(1, { action: 'wait-start', branch: 'a' }),
      take(3, 'a', { waitSec: 9000, waitFrom: new Date(S + H).toISOString() }),
    ]);
    expect(row(s, 'waiting for a slot')).toBe('2 lane-h over 1 wait');
  });
  it('rows from the padding days count only where they touch the window', () => {
    const b = S - 10 * H;
    const s = dev([
      {
        ...take(0, 'old', { waitSec: 600 }),
        t: new Date(b).toISOString(),
        takenAt: new Date(b).toISOString(),
      },
      { ...rel(0, 'old'), t: new Date(b + H).toISOString() },
    ]);
    expect(row(s, 'waiting for a slot')).toBe('0 lane-h over 0 waits');
    expect(s.unknown).toMatch(/no devlock events touch/);
    expect(row(s, 'no release')).toBeUndefined();
  });
});

// T26: seeded arbitrary devlock rows. Repeating every row changes no number; each slot's five buckets partition
// the window exactly; no branch waits longer than the window.
describe('T26 dev-lock rows, seeded', () => {
  const rand = (seed: number) => () => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 2 ** 32;
  };
  const gen = (seed: number) => {
    const r = rand(seed);
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    return Array.from({ length: 30 }, (): Record<string, unknown> => {
      const t = S - 2 * H + Math.floor(r() * 28 * 3600) * 1000; // whole seconds, padding days included
      const branch = pick(['a', 'b', 'c']);
      const slot = pick(['dev', 'devb']);
      const at = new Date(t - Math.floor(r() * 3) * 600e3).toISOString();
      const x: Record<string, unknown> = {
        v: 1,
        t: new Date(t).toISOString(),
        kind: 'devlock',
        branch,
      };
      switch (pick(['wait-start', 'wait-end', 'acquired', 'released'])) {
        case 'wait-start':
          return { ...x, action: 'wait-start' };
        case 'wait-end':
          return { ...x, action: 'wait-end', slot, waitedSec: Math.floor(r() * 3300) };
        case 'acquired':
          return r() < 0.5
            ? { ...x, action: 'acquired', slot, takenAt: at, waitSec: Math.floor(r() * 5000) }
            : {
                ...x,
                action: 'acquired',
                slot,
                takenAt: at,
                waitSec: 900,
                waitFrom: new Date(t - 900e3).toISOString(),
              };
        default:
          return {
            ...x,
            action: 'released',
            slot,
            takenAt: r() < 0.7 ? at : null,
            heldSec: r() < 0.8 ? Math.floor(r() * 3600) : null,
          };
      }
    });
  };
  const i = fixtureInputs(); // its phases keep the local/dev bucket in play
  it('50 seeds: repeats change nothing, buckets partition, waits disjoint per branch', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const rows = gen(seed);
      const d = devTimes({ ...i, events: rows });
      expect(devTimes({ ...i, events: rows.flatMap((x) => [x, x]) }), `seed ${seed}`).toEqual(d);
      for (const x of Object.values(d.slots))
        expect(x.busy + x.unreleased + x.waiting + x.active + x.none, `seed ${seed}`).toBe(U - S);
      let sum = 0;
      for (const ws of waitsOf(rows, i.openWaitMs).values()) {
        ws.forEach(
          (x, k) => k && expect(x.iv[0], `seed ${seed}`).toBeGreaterThan(ws[k - 1]!.iv[1]),
        );
        sum += total(
          clip(
            ws.map((x) => x.iv),
            i.w,
          ),
        );
      }
      expect(d.waitedMs, `seed ${seed}`).toBe(sum);
    }
  });
});

describe('T6 waiting on the maintainer', () => {
  const i = fixtureInputs();
  it('PRs merged inside, clipped; one merged before since and one still open are out', () => {
    expect(nums(maintainer(i))).toEqual(EXPECT.you);
  });
  it('a gh failure reads unknown, never zero waits; --no-gh reads not read', () => {
    expect(row(maintainer({ ...i, prs: { error: 'timed out' } }), 'PR open')).toBe(
      'unknown (gh: timed out)',
    );
    expect(row(maintainer({ ...i, prs: null }), 'PR open')).toBe('not read (--no-gh)');
  });
  it('without gh the candidate falls back to the phase log, and says so', () => {
    const c = maintainer({ ...i, prs: null }).candidates[0]!;
    expect(c.hours).toBe(7);
    expect(c.text).toMatch(/phase log/);
  });
  it('a hit gh limit is flagged as a floor', () => {
    expect(row(maintainer({ ...i, prs: { list: [], limitHit: true } }), 'limit')).toMatch(/floor/);
  });
  it('no queue.json → asks unknown', () => {
    expect(row(maintainer({ ...i, asks: null }), 'asks')).toMatch(/^unknown/);
  });
});

describe('T7 review rounds', () => {
  it('main rounds by number, chains apart; patches and dirs are not rounds', () => {
    expect(
      rounds([
        'round-1.md',
        'round-2.md',
        'round-3-fixdiff.patch',
        'round-1-fixdiff.patch',
        'ui',
        'replan1-round-1.md',
        'replan1-round-2.md',
        'dev2-round-1.md',
        'rebase1-round-1.md',
      ]),
    ).toEqual({
      main: 2,
      chains: { replan: 2, dev: 1, rebase: 1 },
    });
    expect(rounds([])).toEqual({ main: 0, chains: {} });
    expect(rounds(null)).toBeNull();
  });
  it('a lane with no review dir is unknown, never 0, and stays out of the mean', () => {
    expect(nums(reviews(fixtureInputs()))).toEqual(EXPECT.review);
  });
});

describe('T8 report tables', () => {
  it('ranges by midpoint, unparsed cells skipped by reason', () => {
    expect(nums(estimates(fixtureInputs()))).toEqual(EXPECT.est);
  });
  it('a range keeps both ends; an actual with trailing words parses; an unparsed actual is never 0', () => {
    const t = parseReportTable(
      '| Step | Estimate (min) | Actual (min) |\n|---|---|---|\n| Build | ~60–90 | 75 min incl. fixes |\n| Gate | 10 | ? |\n',
    );
    expect(t.rows).toEqual([{ step: 'Build', phase: 'build', lo: 60, hi: 90, actual: 75 }]);
    expect(t.skipped).toEqual({ 'actual: no number': 1 });
  });
  it('no table', () => {
    expect(parseReportTable('# nothing').skipped).toEqual({ 'no estimate table': 1 });
  });
  it('a count in the actual cell is not minutes', () => {
    const t = parseReportTable(
      '| Step | Estimate | Actual |\n|---|---|---|\n| Dev | 20 | 4 runs, 3–7 min each |\n| Local | 10 | 2 captures |\n| Gate | 10 | 12 min |\n| Plan | 30 | 25 (two passes) |\n',
    );
    expect(t.rows.map((r) => [r.step, r.actual])).toEqual([
      ['Gate', 12],
      ['Plan', 25],
    ]);
    expect(t.skipped).toEqual({ 'actual: not minutes or hours': 2 });
  });
  // T29: one rule for both cells; each cell is run through the estimate column and the actual column alike
  it.each([
    ['45', [45, 45]],
    ['~45', [45, 45]],
    ['45 min incl. fixes', [45, 45]],
    ['30 minutes total', [30, 30]],
    ['about 20 min (two passes)', [20, 20]],
    ['25, two passes', [25, 25]],
    ['20–40', [20, 40]],
    ['**20-40**', [20, 40]],
    ['1–2 h', [60, 120]],
    ['2 h 15 min', [135, 135]],
    ['1.5 h', [90, 90]],
    ['1.5h', [90, 90]],
    ['2 hrs', [120, 120]],
    ['≈30', [30, 30]],
    ['45 min?', [45, 45]],
    ['30?', [30, 30]],
    ['3, 5.4 and 3.6 (runs)', 'not minutes or hours'],
    ['1 h–2 h', 'not minutes or hours'],
    ['30 min–1 h', 'not minutes or hours'],
    ['3 min each', 'per-unit'],
    ['8 min/run', 'per-unit'],
    ['5 a run', 'per-unit'],
    ['10 + 5', 'a sum'],
    ['75 incl. fixes', 'not minutes or hours'],
    ['4 runs, 3–7 min', 'not minutes or hours'],
    ['2 planned', 'not minutes or hours'],
    ['12 QU', 'not minutes or hours'],
    ['5M tokens', 'not minutes or hours'],
    ['1,200', 'not minutes or hours'],
    ['45 s', 'not minutes or hours'],
    ['2 h 5', 'not minutes or hours'],
    ['40–20', 'not minutes or hours'],
    ['12:05–12:40', 'a clock time'],
    ['–', 'no number'],
    ['', 'no number'],
  ] as const)('the cell %j reads %j in both columns', (cell, want) => {
    const d = duration(cell);
    expect(typeof d === 'string' ? d : [d.lo, d.hi]).toEqual(want);
    const t = parseReportTable(
      `| Step | Estimate | Actual |\n|---|---|---|\n| Build | ${cell} | 10 |\n| Gate | 10 | ${cell} |\n`,
    );
    if (typeof want === 'string')
      expect(t.skipped).toEqual({ [`estimate: ${want}`]: 1, [`actual: ${want}`]: 1 });
    else
      expect(t.rows.map((r) => [r.lo, r.hi, r.actual])).toEqual([
        [want[0], want[1], 10],
        [10, 10, (want[0] + want[1]) / 2],
      ]);
  });
  // T30: every body row is read or counted; a total row never reads as a step
  it("rows read plus rows skipped is the body; the estimate's reason wins; a Total row is skipped", () => {
    const t = parseReportTable(
      '| Step | Estimate | Actual |\n|---|---|---|\n| Plan | x | y |\n| **Total** | 60 | 70 |\n| Build | 10 | 12 |\n| Gate | 2 runs | 5 |\n',
    );
    expect(t.rows.map((r) => r.step)).toEqual(['Build']);
    expect(t.skipped).toEqual({
      'estimate: no number': 1,
      'a total row': 1,
      'estimate: not minutes or hours': 1,
    });
    const body = 4;
    expect(t.rows.length + Object.values(t.skipped).reduce((a, b) => a + b, 0)).toBe(body);
  });
  it('a phase column wins; without one a PR step naming gate:ci is pr', () => {
    expect(phaseOf('8 ready, scan, push, gate:ci, open-pr')).toBe('pr');
    const t = parseReportTable(
      '| Step | Phase | Estimate | Actual |\n|---|---|---|---|\n| 3 fixes and gate | review | 20 | 25 |\n| odd | ? | 5 | 5 |\n',
    );
    expect(t.rows.map((r) => r.phase)).toEqual(['review', 'other']);
  });
});

describe('T9 usage', () => {
  const i = fixtureInputs();
  it('burn per reset window; the drop at a reset is not negative burn', () => {
    expect(nums(usage(i))).toEqual(EXPECT.usage);
  });
  it('no meter files → unknown', () => {
    expect(usage({ ...i, meter: null }).unknown).toMatch(/no meter/);
  });
  it('meter files with no reading inside the window → unknown, not 0%', () => {
    const u = usage({ ...i, meter: i.meter!.filter((m) => m.ts < S || m.ts >= U) });
    expect(u.unknown).toMatch(/no fresh meter reading/);
    expect(u.line).toBeNull();
  });
});

describe('T10 the summary', () => {
  const i = fixtureInputs();
  it('top three by hours, ties in fixed order; at most 8 lines; the due value parses with planAt', () => {
    const r = retro(i, '/x/retro-2026-01-10.md');
    expect(r.top.map((t) => t.key)).toEqual(EXPECT.top);
    expect(r.summary.length).toBeLessThanOrEqual(8);
    const due = /"retroDueAt": "([^"]+)"/.exec(r.summary.at(-1)!)![1]!;
    expect(due).toBe('2026-01-13T00:00:00Z');
    expect(planAt(due)).toBe(U + 48 * H);
    expect(r.summary[0]).toMatch(/ · samples 1% covered · \/x\/retro-2026-01-10\.md$/);
    expect(r.summary.slice(1, 4)).toEqual([
      '#1 waiting on the maintainer 3 lane-h (PR open → merged, gh)',
      '#2 usage at or over the hard line 3 wall-h (meter)',
      '#3 dev-slot waits 2.7 lane-h over 3 waits (devlock events, 1 with no take)',
    ]);
    expect(r.summary.slice(4, 6)).toEqual([
      'CPU 1.4 core-h, top claude 55%',
      'usage 10% in 1 d = 10%/day vs an even 14.3%/day; lanes planned 2.5%',
    ]);
  });
  it("the next retro is 48 h after the run's clock, or the window's end if that is later", () => {
    const due = (now?: number) => retro(i, '/x', now).summary.at(-1);
    expect(due(U + 5 * DAY)).toBe(
      `next retro: "retroDueAt": "${new Date(U + 7 * DAY).toISOString().replace('.000', '')}"`,
    );
    expect(due(S)).toBe('next retro: "retroDueAt": "2026-01-13T00:00:00Z"');
    expect(retro(i, '/x', U + 5 * DAY).report).toBe(retro(i, '/x').report);
  });
  it('ranks by hours, not by how many: without the dev waits, heavy (3 blocks, 1.5 h) is third', () => {
    const one: Inputs = {
      ...i,
      events: i.events.filter((e) => (e as { kind: string }).kind !== 'devlock'),
    };
    expect(retro(one, '/x').top.map((t) => t.key)).toEqual(['you', 'usage', 'heavy']);
  });
  it(`a candidate under ${MIN_RANK_H} h never ranks; all of them under says none`, () => {
    const only = (hs: number[]): Inputs => ({
      ...i,
      samples: [],
      pace: [],
      phases: [],
      prs: null,
      reports: [],
      meter: null,
      events: hs.map((x, k) => ({
        v: 1,
        t: new Date(S + H).toISOString(),
        kind: 'lease',
        lease: 'heavy',
        class: 'test',
        action: 'waited',
        name: `l${k}`,
        waitedSec: Math.round(x * 3600),
      })),
    });
    const r = retro(only([0.04]), '/x');
    expect(r.top).toEqual([]);
    // T31: measured but all under the line is not "none above zero"
    expect(r.summary[1]).toBe(`no constraint at or over ${MIN_RANK_H} h (1 measured under it)`);
    expect(r.report).toContain(`None at or over ${MIN_RANK_H} h (1 measured under it).`);
    expect(retro(only([0.06]), '/x').top.map((t) => t.key)).toEqual(['heavy']);
  });
  it('none above zero says so, and an unknown section gets its line', () => {
    const empty: Inputs = {
      ...i,
      samples: [],
      events: [],
      pace: [],
      phases: [],
      prs: null,
      reports: [],
      meter: null,
      reviews: [],
      ctx: [],
      asks: [],
    };
    const r = retro(empty, '/x');
    expect(r.top).toEqual([]);
    expect(r.summary[1]).toBe('no constraint measured above zero');
    expect(r.summary.find((l) => l.startsWith('unknown:'))).toMatch(/cpu \(no samples/);
    expect(r.summary.length).toBeLessThanOrEqual(8);
  });
});

describe('T11 the whole fixture', () => {
  it('two runs at different clocks give the same bytes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2027-05-05T05:05:05Z'));
    const a = retro(fixtureInputs(), '/x');
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'));
    const b = retro(fixtureInputs(), '/x');
    expect(a.report).toBe(b.report);
    expect(a.report).not.toMatch(/2027|2030/);
  });
  it('the report carries every expected number', () => {
    const { report } = retro(fixtureInputs(), '/x');
    for (const [k, l] of Object.entries(EXPECT))
      if (k !== 'top') for (const v of l) expect(report).toContain(`| ${v} |`);
    expect(report).toContain('- samples: 1');
    expect(report).toMatch(/## Not measured/);
  });
  it('context: information only, never a constraint', () => {
    const c = context(fixtureInputs());
    expect(nums(c)).toEqual(EXPECT.ctx);
    expect(c.candidates).toEqual([]);
  });
  it('union merges touching and overlapping spans', () => {
    expect(
      union([
        [3, 4],
        [0, 1],
        [1, 2],
        [1.5, 3],
      ]),
    ).toEqual([[0, 4]]);
  });
});
