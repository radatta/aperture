// The lane-time score and its text (lane-view.ts) on invented lanes.
import { describe, expect, it } from 'vitest';
import type { PR } from '../usage/gh.ts';
import { history, lane } from './lane-fixtures.ts';
import { backtest, predict, remaining } from './lane-predict.ts';
import type { PredictionRow } from './lane-table.ts';
import {
  backtestView,
  kickoffView,
  runningView,
  scoreGaps,
  scoreLine,
  scoreOf,
  scoreView,
  scored,
  type Running,
} from './lane-view.ts';
import type { LaneFile } from './tower/lanes.ts';

const lanes = history(60);
const now = new Date(2026, 10, 20, 12, 0).getTime();
const p = predict(lanes, { files: 10, dev: null })!;
const M = 60e3;
const row = (name: string, o: Partial<PredictionRow> = {}): PredictionRow => ({
  lane: name,
  at: now,
  phase: 'plan',
  files: 10,
  holds: 1,
  ui: false,
  ios: false,
  infra: false,
  stacked: false,
  ...p,
  ...o,
});

describe('scored', () => {
  const done = {
    ...lane(1, { work: 80, live: 10, dev: true, files: 12 }),
    branch: 'a',
    start: now,
    opened: now + 200 * M,
  };
  it("takes the first prediction of the lane's own run", () => {
    const mine = [
      row('a', { at: now - 5 * 86_400_000, files: 1 }), // an earlier lane on this name
      row('a', { at: now + 90 * M, files: 3 }), // a re-plan
      row('a', { at: now + 9 * M, files: 2 }),
      row('a', { at: now + 201 * M, files: 4 }), // after the PR opened: the next lane's
      row('b', { at: now + M, files: 5 }),
    ];
    expect(scored([done], mine).map((s) => [s.p.files, s.late])).toEqual([[2, false]]);
    expect(scored([done], [mine[0]!, mine[3]!])).toEqual([]);
  });

  it('counts hits, misses, and how the inputs came out; a late prediction is listed, not scored', () => {
    const e = { point: 45, lo: 30, hi: 60 };
    const ok = { point: 90, lo: 50, hi: 120 };
    const s = scored(
      [done, { ...done, branch: 'b', dev: false }, { ...done, branch: 'c' }],
      [
        row('a', { work: ok, total: ok }),
        row('b', { work: e, total: e }),
        row('c', { phase: 'review' }),
      ],
    );
    const k = scoreOf(s);
    expect(k).toMatchObject({
      lanes: 2,
      late: 1,
      files: 1.2,
      class: 1,
      work: { held: 1 },
      total: { held: 1 },
    });
    expect(k.total!.factor).toBeCloseTo(Math.SQRT2, 6); // ×1 and ×2
    const text = scoreView(s, 60);
    expect(text).toMatch(
      /^PR times: 2 kickoff predictions scored, typical miss ×1\.41, range held 1 of 2/,
    );
    expect(text).toMatch(
      /PR \d+ b: predicted 45 min \(30–60\), took 90, outside the range; work 45 → 80; files 10 → 12$/m,
    );
    expect(text).toMatch(/c: .*predicted late, in review: not scored$/m);
  });

  it('says why there is no score', () => {
    expect(scoreLine(scoreOf([]), 19)).toMatch(/19 finished lanes measured, 20 needed/);
    expect(scoreLine(scoreOf([]), 60)).toMatch(/predicted from 60 finished lanes; none scored yet/);
  });
});

describe('the views', () => {
  it('a kickoff leads with the PR time, usual minutes, range and how often it held', () => {
    const [head, ...rest] = kickoffView(p, backtest(lanes), '10 files', now).split('\n');
    expect(head).toMatch(
      /^PR ~\d\d:\d\d if it starts now: usually \d+ min, range \d+–\d+ \(\d\d:\d\d–\d\d:\d\d\); a range like this held \d+% of \d+ past lanes$/,
    );
    expect(head).toContain(`usually ${Math.round(p.total.point)} min`);
    const text = rest.join('\n');
    expect(text).toMatch(
      /by phase:\n {2}plan .*\n {2}build .*\n {2}gate .*\n {2}review .*\n {2}local .*\n {2}dev .*\n {2}pr /,
    );
    expect(text.indexOf('waiting')).toBeGreaterThan(text.indexOf('  pr '));
    expect(text).toMatch(/not predicted: time parked or blocked/);
    expect(kickoffView(p, null, '', now)).toMatch(/too few past lanes to say how often/);
  });

  const clock = {
    work: 45,
    wait: { slot: 4, held: 30, quiet: 600, other: 6 },
    phases: { plan: { work: 20, live: 0 }, build: { work: 25, live: 10 } },
    after: { plan: { work: 45, live: 10 }, build: { work: 25, live: 10 } },
  };
  const run = (o: Partial<Running> = {}): Running => ({
    lane: { branch: 'a', phase: 'build' } as LaneFile,
    reached: 'build',
    left: remaining(lanes, { files: 10, dev: null }, 'build')!,
    clock,
    seenTo: now,
    prsFetchedAt: now,
    earlier: false,
    backtest: backtest(lanes),
    lanes: lanes.length,
    ...o,
  });
  it('a running lane shows what each phase took and what is left', () => {
    const t = runningView(run(), now);
    expect(t).toMatch(/^a · build: PR ~\d\d:\d\d, usually \d+ min left, range \d+–\d+ /);
    expect(t).toMatch(/^ {2}plan {3}took 20$/m);
    expect(t).toMatch(/^ {2}build {2}so far 25 · ~\d+ left$/m);
    expect(t).toMatch(/^ {2}review ~\d+ left$/m);
    expect(t).toContain(
      'so far: working 45 min; waiting 10 (dev slot 4, other 6), parked or blocked 30, nobody working 600',
    );
    expect(t).not.toMatch(/usage cache|merged PRs/);
  });
  it('a parked lane gets no PR time; an old cache and no calls are said', () => {
    const t = runningView(run({ lane: { branch: 'a', phase: 'parked' } as LaneFile }), now);
    expect(t).toMatch(/^a is parked: no PR time until it resumes; then usually \d+ min/);
    expect(t).not.toMatch(/PR ~/);
    const old = runningView(run({ clock: null, seenTo: now - 60 * M }), now);
    expect(old).toMatch(/no call of this lane in the usage cache yet/);
    expect(old).toMatch(/the usage cache ends at \d\d:\d\d/);
    expect(runningView(run({ left: null, lanes: 3 }), now)).toMatch(
      /^a · build: no prediction: 3 finished lanes reached build, 20 needed/,
    );
  });
  it('no list of merged PRs: says the time so far may hold an earlier lane', () => {
    const said =
      /^no list of merged PRs, so the time so far may include an earlier lane on this name/m;
    expect(runningView(run({ prsFetchedAt: null }), now)).toMatch(said);
    expect(runningView(run({ prsFetchedAt: null, clock: null }), now)).not.toMatch(said); // none counted
    expect(runningView(run({ earlier: true }), now)).toMatch(
      /^a lane on this name ended since the merged PRs were last fetched, so the time so far may/m,
    );
  });
  it('the backtest says so when the rule does not beat one number', () => {
    const b = backtest(lanes)!;
    expect(backtestView(b, 60)).not.toMatch(/NOT/);
    expect(backtestView({ ...b, oneNumber: { ...b.oneNumber, work: 1 } }, 60)).toMatch(
      /^ {2}working time .*the rule does NOT beat it$/m,
    );
    expect(backtestView({ ...b, oneNumber: { ...b.oneNumber, total: 1 } }, 60)).toMatch(
      /^ {2}work \+ ordinary waiting .*the rule does NOT beat it$/m,
    );
    expect(backtestView(null, 5)).toMatch(/too few finished lanes \(5\)/);
  });
});

describe('scoreGaps', () => {
  const pr = (number: number, branch: string, mergedAt: number) =>
    ({ number, branch, mergedAt }) as PR;
  const file = (branch: string, phase: string, basis: unknown = {}) =>
    ({ branch, phase, basis, updatedAt: now }) as LaneFile;
  const list = (...prs: PR[]) => ({ prs, fetchedAt: now + 5 * M });
  const base = {
    times: lanes,
    skipped: [],
    predictions: [row('a')],
    prs: list(pr(9, 'a', now + M)),
    lanes: [],
    problems: [],
    ended: (_: string, since: number): number | null => since,
  };
  it('a merged PR with a prediction and no measured time', () => {
    expect(scoreGaps(base)).toEqual([
      'a: PR 9 merged with no measured time → pnpm usage lane-times',
    ]);
    expect(scoreGaps({ ...base, skipped: [{ pr: 9, branch: 'a', opened: 1, skip: 's' }] })).toEqual(
      [],
    );
    expect(scoreGaps({ ...base, prs: list(pr(8, 'a', now - M)) })).toEqual([]); // the last cycle's
  });
  it('what it cannot tell is a gap, never a clean bill', () => {
    expect(scoreGaps({ ...base, prs: null })).toEqual([
      expect.stringMatching(/^no list of merged PRs .* → pnpm usage lane-times$/),
    ]);
    expect(scoreGaps({ ...base, prs: null, predictions: [] })).toEqual([]); // nothing to check against it
    const bad = { file: 'a.json', problem: 'not JSON' };
    expect(scoreGaps({ ...base, prs: list(), problems: [bad] })).toEqual([
      'lanes/a.json: unreadable (not JSON), not checked',
    ]);
  });
  it('a predicted lane gone since the last fetch may have merged; a later fetch clears an abandoned one', () => {
    const left = (min: number) => () => now + min * M;
    expect(scoreGaps({ ...base, prs: list(), ended: left(6) })).toEqual([
      expect.stringMatching(/^a: over or gone since the merged PRs were last fetched/),
    ]);
    expect(scoreGaps({ ...base, prs: list(), ended: left(4) })).toEqual([]);
    const still = { ...base, prs: list(), ended: () => null, lanes: [file('a', 'build')] };
    expect(scoreGaps(still)).toEqual([]); // its file is there: still running
    // a new lane on the name doesn't hide the last one's
    expect(scoreGaps({ ...still, ended: left(6) })).toHaveLength(1);
    expect(scoreGaps({ ...still, ended: left(4) })).toEqual([]);
  });
  it('a lane whose file is past its merge, later than the list, is a gap; a later fetch clears it', () => {
    const over = (l: LaneFile, updated: number) =>
      scoreGaps({ ...base, prs: list(), lanes: [{ ...l, updatedAt: now + updated * M }] });
    const after = [
      file('a', 'merged'),
      file('a', 'cleanup'),
      file('a', 'blocked', { reached: 'merged' }), // the last phase written isn't the furthest
    ];
    for (const l of after) {
      expect(over(l, 6)).toEqual([
        expect.stringMatching(/^a: over or gone since the merged PRs were last fetched/),
      ]);
      expect(over(l, 4)).toEqual([]);
    }
    expect(over(file('a', 'blocked', { reached: 'pr' }), 6)).toEqual([]);
  });
  it('a lane gone at a time nothing recorded is a gap', () => {
    expect(scoreGaps({ ...base, prs: list(), ended: () => null })).toEqual([
      expect.stringMatching(
        /^a: no lane file, .* if it was abandoned, delete its row in lane-predictions/,
      ),
    ]);
  });
  it('an active lane past plan with no prediction, once there is history and from new files only', () => {
    const o = {
      ...base,
      predictions: [row('a')],
      prs: list(),
      lanes: [
        file('a', 'build'),
        file('b', 'review'),
        file('c', 'plan'),
        file('d', 'parked'),
        file('e', 'build', null),
      ],
    };
    expect(scoreGaps(o)).toEqual([
      'b: no PR time predicted (phase review) → pnpm board lane review --files <n> --holds <n>',
    ]);
    expect(scoreGaps({ ...o, times: lanes.slice(0, 19) })).toEqual([]);
    expect(scoreGaps({ ...o, prs: list(pr(3, 'b', now + M)) })).toEqual([]); // merged since its file was written
  });
});
