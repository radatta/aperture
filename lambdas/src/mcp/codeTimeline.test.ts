import { describe, expect, it } from 'vitest';
import type { Sitting, SittingEvent } from '@aperture/shared';
import { CODE_TIMELINE_ROWS_MAX, codeTimelineOf, commentLines } from './codeTimeline';

// The reducer over hand-built events (get_sitting's read of it: leetcodeTools.test.ts).
const T0 = Date.parse('2026-11-09T18:00:00Z');
const MIN = 60_000;
const s = { startedAt: T0, endedAt: null, clientStartedAt: T0 } as unknown as Sitting;
let n = 0;
const snap = (
  code: unknown,
  at: number,
  id = `e${String(n++).padStart(6, '0')}`,
  lang: unknown = '11',
) => ({ id, type: 'snapshot', at, payload: { code, lang } }) as unknown as SittingEvent;
const run = (at: number) =>
  ({ id: `r${n++}`, type: 'run', at, payload: {} }) as unknown as SittingEvent;
const read = (events: SittingEvent[]) => codeTimelineOf(s, events, T0 + 60 * MIN);
const codeLines = (code: string) => read([snap(code, T0 + MIN)]).rows[0]!.codeLines;

describe('codeTimelineOf', () => {
  it('comment-only edits never count as code, a block still being typed included', () => {
    expect(codeLines('# plan: two pointers\n// walk it\n\n   \n')).toBe(0);
    expect(codeLines('/* a\n b\n*/\nx = 1')).toBe(1);
    expect(codeLines('"""one-line docstring"""\nreturn 1')).toBe(1);
    expect(codeLines('def f():\n    """\n    plan: sort first\n    then scan')).toBe(1); // never closed
    expect(codeLines('x = """a"""\n}\n  )')).toBe(1); // code before the opener; brackets alone hold no word
    expect(commentLines(['def f():', '  """', '  step', '  """', '  return 1'])).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    const base = 'class Solution:\n    def f(self):\n        pass';
    const plans = [
      `${base}\n# idea`,
      `${base}\n# idea\n"""\nwalk: [1,2] -> 3`,
      `${base}\n# idea\n"""\nwalk: [1,2] -> 3\n"""`,
    ];
    const out = read([base, ...plans].map((c, i) => snap(c, T0 + (i + 1) * MIN)));
    expect(out.firstCodeMinute).toBeNull();
    expect(out.rows.map((r) => r.codeLines)).toEqual([3, 3, 3, 3]);
  });

  it('a re-indent or a moved line changes nothing; a changed line is one added and one removed', () => {
    const out = read([
      snap('a = 1\nb = 2\nc = 3', T0 + MIN),
      snap('  a = 1\nc = 3\n    b = 2', T0 + 2 * MIN), // re-indented and moved
      snap('a = 1\nc = 3\nb = 20', T0 + 3 * MIN), // one changed
      snap('a = 1\nc = 3\nb = 20\nb = 20', T0 + 4 * MIN), // a second copy counts
      snap('', T0 + 5 * MIN),
    ]);
    expect(out.rows.map((r) => [r.added, r.removed])).toEqual([
      [null, null],
      [0, 0],
      [1, 1],
      [1, 0],
      [0, 4],
    ]);
    expect(out.rows.map((r) => r.lines)).toEqual([3, 3, 3, 4, 0]);
  });

  it('snapshots are read in time order whatever order they arrive in', () => {
    const events = [
      snap('a', T0 + MIN, 'e1'),
      snap('a\nb', T0 + 2 * MIN, 'e2'),
      snap('a\nb\nc', T0 + 2 * MIN, 'e3'), // same `at`: the id breaks the tie
      run(T0 + 3 * MIN),
      snap('a\nb\nc\nd', T0 + 4 * MIN, 'e4'),
    ];
    const want = read(events);
    expect(want.rows.map((r) => [r.minute, r.lines])).toEqual([
      [1, 1],
      [2, 3],
      [4, 4],
    ]);
    expect(read([...events].reverse())).toEqual(want);
    expect(read([events[4]!, events[2]!, events[0]!, events[3]!, events[1]!])).toEqual(want);
  });

  it('3,000 snapshots over ten hours thin to at most 120 rows, first and last kept', () => {
    const events = Array.from({ length: 3000 }, (_, i) =>
      snap('x\n'.repeat(i + 1), T0 + MIN + i * 12_000),
    );
    const out = codeTimelineOf(s, events, T0 + 11 * 60 * MIN);
    expect(out.snapshots).toBe(3000);
    expect(out.rows.length).toBeLessThanOrEqual(CODE_TIMELINE_ROWS_MAX);
    expect(out.bucketMin).toBe(Math.ceil((out.rows.at(-1)!.minute - 1 + 1) / 120));
    expect(out.rows[0]!.minute).toBe(out.bucketMin); // the first bucket, at its last snapshot
    expect(out.rows.at(-1)!.chars).toBe(6000); // the very last snapshot
    expect(out.rows.at(-1)!.minute).toBe(Math.round((MIN + 2999 * 12_000) / MIN));
  });

  it('a snapshot every minute at the cap’s edges never passes 120 rows', () => {
    for (const [minutes, bucketMin, rows] of [
      [120, 1, 120],
      [121, 2, 61],
      [241, 3, 81],
      [601, 6, 101],
    ] as const) {
      const events = Array.from({ length: minutes }, (_, i) => snap(`v${i}`, T0 + (i + 1) * MIN));
      const out = codeTimelineOf(s, events, T0 + (minutes + 2) * MIN);
      expect([out.bucketMin, out.rows.length]).toEqual([bucketMin, rows]);
      expect(out.rows[0]!.minute).toBe(bucketMin === 1 ? 1 : bucketMin); // the first bucket's last snapshot
      expect(out.rows.at(-1)!.minute).toBe(minutes);
    }
  });

  it('minutes are on the timeline clock: the client’s skew shifted, a timer pause left out', () => {
    const c = T0 - 7 * MIN; // the Mac's clock 7 min behind the server's
    const paused = {
      startedAt: T0,
      endedAt: null,
      clientStartedAt: c,
      summary: { pauses: [[c + 2 * MIN, c + 5 * MIN]] },
    } as unknown as Sitting;
    const out = codeTimelineOf(
      paused,
      [snap('a', c + MIN), snap('a\nb', c + 6 * MIN), snap('a\nb\nc', c + 8 * MIN)],
      T0 + 60 * MIN,
    );
    expect(out.rows.map((r) => r.minute)).toEqual([1, 3, 5]);
  });

  it('a snapshot with no string code is skipped', () => {
    const out = read([snap('a', T0 + MIN), snap(null, T0 + 2 * MIN), snap(7, T0 + 3 * MIN)]);
    expect(out.snapshots).toBe(1);
    expect(out.rows).toHaveLength(1);
  });

  it('the first new code line is found against the snapshot before it', () => {
    const starter = 'class Solution:\n    def f(self, a):\n        pass';
    expect(read([snap(`${starter}\n        x = 1`, T0 + MIN)]).firstCodeMinute).toBeNull(); // the first never counts
    const uncomment = read([
      snap(`${starter}\n# total = 0`, T0 + MIN),
      snap(`${starter}\ntotal = 0`, T0 + 3 * MIN),
    ]);
    expect(uncomment.firstCodeMinute).toBe(3);
    const closeDoc = read([
      snap(`"""\nplan\n${starter}`, T0 + MIN), // a docstring still open: everything under it is comment
      snap(`"""\nplan\n"""\n${starter}`, T0 + 2 * MIN), // closing it makes old lines code, none of them new
      snap(`"""\nplan\n"""\n${starter.split('\n')[0]!}`, T0 + 3 * MIN), // only deletes
      snap(`"""\nplan\n"""\n${starter.split('\n')[0]!}\n    return 0`, T0 + 4 * MIN),
    ]);
    expect(closeDoc.rows.map((r) => r.codeLines)).toEqual([0, 3, 1, 2]);
    expect(closeDoc.firstCodeMinute).toBe(4);
    const switched = read([
      snap(starter, T0 + MIN, undefined, '11'),
      snap(
        'class Solution {\npublic:\n    int f(vector<int>& a) {\n    }\n};',
        T0 + 2 * MIN,
        undefined,
        '0',
      ),
      snap(
        'class Solution {\npublic:\n    int f(vector<int>& a) {\n        return 0;\n    }\n};',
        T0 + 4 * MIN,
        undefined,
        '0',
      ),
    ]);
    expect(switched.firstCodeMinute).toBe(4); // a language switch's new starter is a baseline, not code
  });

  it('nothing stored, and past the keep, answer empty rows', () => {
    expect(read([run(T0 + MIN)])).toEqual({
      kept: true,
      keptUntil: Date.parse('2026-11-24T18:00:00Z'),
      snapshots: 0,
      bucketMin: 1,
      firstCodeMinute: null,
      rows: [],
    });
    const late = codeTimelineOf(s, [snap('a', T0 + MIN)], Date.parse('2026-11-24T18:00:00Z'));
    expect(late).toMatchObject({ kept: false, snapshots: 0, rows: [], firstCodeMinute: null });
  });
});
