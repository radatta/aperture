// An invented board for `pnpm board retro`'s tests (docs/ops/PUBLIC-CONTENT.md): round numbers on a 24 h UTC window,
// every series, each edge case the metrics must get right. `EXPECT` is worked out by hand in the comments, never by
// running the code. retro-read.test.ts writes the same rows to files (`writeFixture`) and must reach the same numbers.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACE_DEFAULTS } from '../lane/pace.ts';
import { parsePhaseLog } from '../usage/phaselog.ts';
import { parseMeter } from '../usage/meter.ts';
import { isVoid, parseLedger, type EstRow } from '../usage/ledger.ts';
import type { Inputs } from './retro.ts';
import type { Pr } from './tower/prs.ts';

export const S = Date.parse('2026-01-10T00:00:00Z');
export const U = S + 24 * 3600e3;
const h = (x: number) => S + x * 3600e3;
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Samples. Measured: [S, +200 s] 6 cores, [+200, +500] 8 (saturated), [+2000, +2300] 3, [U−100, U] 4 = 900 s.
// [+500, +800] is a null tick, [+800, +2000] a 1200 s gap: unmeasured. The first tick is before the window: its
// interval to +200 is clipped to 200 s. core-s 1200 + 2400 + 900 + 400 = 4900 → 1.4 core-h; claude 800 + 600 + 900 +
// 400 = 2700 (55%), vitest 400 + 1800 = 2200 (45%).
export const SAMPLES = [
  { t: iso(S - 100e3), v: 1, cg: { cpuCores: 1 }, cats: { claude: { cpu: 1 } } },
  {
    t: iso(S + 200e3),
    v: 1,
    cg: { cpuCores: 6 },
    cats: { claude: { cpu: 4 }, vitest: { cpu: 2 } },
  },
  {
    t: iso(S + 500e3),
    v: 1,
    cg: { cpuCores: 8 },
    cats: { claude: { cpu: 2 }, vitest: { cpu: 6 } },
  },
  { t: iso(S + 800e3), v: 1, cg: { cpuCores: null }, cats: {} },
  { t: iso(S + 2000e3), v: 1, cg: { cpuCores: 5 }, cats: { claude: { cpu: 5 } } },
  { t: iso(S + 2300e3), v: 1, cg: { cpuCores: 3 }, cats: { claude: { cpu: 3 } } },
  { t: iso(U - 100e3), v: 1, cg: { cpuCores: 2 }, cats: { claude: { cpu: 2 } } },
  { t: iso(U + 200e3), v: 1, cg: { cpuCores: 4 }, cats: { claude: { cpu: 4 } } },
];

const job = (t: number, x: Record<string, unknown>) => ({
  v: 1,
  t: iso(t),
  kind: 'job',
  exit: 0,
  ...x,
});
const lease = (t: number, x: Record<string, unknown>) => ({
  v: 1,
  t: iso(t),
  kind: 'lease',
  lease: 'heavy',
  class: 'test',
  ...x,
});
const lock = (t: number, x: Record<string, unknown>) => ({
  v: 1,
  t: iso(t),
  kind: 'devlock',
  name: null,
  sha: 'f'.repeat(40),
  ...x,
});
export const EVENTS = [
  // jobs: test 2 runs (60 s ok, 120 s failed) = 180 s; typecheck 30 s; gate-wide envelope 600 s, listed last.
  job(h(1), {
    class: 'test',
    label: 'scripts',
    wallSec: 60,
    waitSec: 5,
    cwd: '/workspace/.claude/worktrees/lane-a/scripts',
    workers: 4,
  }),
  job(h(2), { class: 'test', label: 'app', wallSec: 120, waitSec: 0, exit: 1 }), // an older event: no cwd, no workers
  job(h(3), { class: 'gate-wide', label: 'gate', wallSec: 600 }),
  job(h(3), { class: 'typecheck', label: 'tsc', wallSec: 30 }),
  job(h(4), { class: 'test', label: 'matrix', wallSec: 999, loadTest: true }), // a load test: out
  job(h(-1), { class: 'test', label: 'early', wallSec: 999 }), // before the window: out
  // heavy slots: waited 3600 s + gave up 1800 s = 1.5 lane-h; one deny
  lease(h(4), { action: 'waited', waitedSec: 3600, pid: 11 }),
  lease(h(5), { action: 'gaveUp', waitedSec: 1800, pid: 12 }),
  lease(h(6), { action: 'denied', pid: 13 }),
  // lane starts
  { v: 1, t: iso(h(7)), kind: 'budget', scope: 'lane', actual: { pace: 'ok', capResult: 'ok' } },
  {
    v: 1,
    t: iso(h(8)),
    kind: 'budget',
    scope: 'lane',
    actual: { pace: 'over-pace', capResult: 'over-cap' },
  },
  { v: 1, t: iso(h(8)), kind: 'budget', scope: 'job', actual: { pace: 'ok' } }, // a job's: not a lane start
  // dev: lane-a holds [2, 3] after waiting [1.5, 2] (waitSec, no waitFrom); lane-b holds [2.5, 3.5] (overlap: busy
  // is their union, 1.5 h). devb: lane-c holds from 10 with no release row and no later take: busy one lock TTL
  // [10, 10.75], then unreleased [10.75, 24]. Its wait is a chain the writer keeps whole: wait-start 8:48, a lock wait
  // from 8:55 ending 9:50 (waitedSec 3300, 62 min after the start), the take at 10 with waitFrom 8:48 → one wait
  // [8.8, 10], 1.2 h. lane-b starts a wait at 20 and never takes a slot: open one OPEN_WAIT_MS past its row, [20, 21].
  // Waits 0.5 + 1.2 + 1.0 = 2.7 lane-h over 3. Active (local/dev phases) [1, 3] + [9, 24].
  lock(h(2), {
    action: 'acquired',
    branch: 'lane-a',
    slot: 'dev',
    takenAt: iso(h(2)),
    waitSec: 1800,
  }),
  lock(h(2.5), {
    action: 'acquired',
    branch: 'lane-b',
    slot: 'dev',
    takenAt: iso(h(2.5)),
    waitSec: 0,
  }),
  lock(h(3), {
    action: 'released',
    branch: 'lane-a',
    slot: 'dev',
    takenAt: iso(h(2)),
    heldSec: 3600,
    by: 'release',
  }),
  lock(h(3.5), {
    action: 'released',
    branch: 'lane-b',
    slot: 'dev',
    takenAt: iso(h(2.5)),
    heldSec: 3600,
    by: 'release',
  }),
  lock(h(8.8), {
    action: 'wait-start',
    branch: 'lane-c',
    slots: ['dev', 'devb'],
    behind: [],
    main: [],
    via: 'refused',
  }),
  lock(h(9 + 50 / 60), {
    action: 'wait-end',
    branch: 'lane-c',
    outcome: 'timeout',
    slot: 'devb',
    slots: ['dev', 'devb'],
    waitedSec: 3300,
  }),
  lock(h(10), {
    action: 'acquired',
    branch: 'lane-c',
    slot: 'devb',
    takenAt: iso(h(10)),
    waitSec: 4320,
    waitFrom: iso(h(8.8)),
  }),
  lock(h(20), {
    action: 'wait-start',
    branch: 'lane-b',
    slots: ['dev', 'devb'],
    behind: [{ slot: 'devb', branch: 'lane-c' }],
    main: [],
    via: 'refused',
  }),
];

// vm-pace with staleSec 3600: calm [0, 1]; hot at 8 cores [1, 2] (state + cores: load); warming [2, 3] (its row
// governs one staleSec, the next row is at 5); no reading [3, 5]; calm [5, 6]; no reading after. Read 4 h, closed
// 2 h, by load 1 h, no reading 20 h.
const pace = (t: number, x: Record<string, unknown>) => ({
  t: iso(t),
  state: 'calm',
  heartbeat: t / 1000,
  pid: 1,
  samples: 5,
  avg: { anonMiB: 4000, cores: 2, psiCpu: 5 },
  psiMemFull: 0,
  load5: 3,
  ...x,
});
export const PACE = [
  pace(h(0), {}),
  pace(h(1), { state: 'hot', avg: { anonMiB: 4000, cores: 8, psiCpu: 5 } }),
  pace(h(2), { samples: 1 }),
  pace(h(5), {}),
];
export const PACE_LIMITS = { ...PACE_DEFAULTS, staleSec: 3600 };

// ctx: two readings in the window, the most at ≥ 80% in one is 2; the reading before the window has 3.
export const CTX = [
  {
    t: iso(h(-1)),
    sessions: [
      { name: 'x', pct: 99 },
      { name: 'y', pct: 99 },
      { name: 'z', pct: 99 },
    ],
  },
  {
    t: iso(h(1)),
    sessions: [
      { name: 'x', pct: 85 },
      { name: 'y', pct: 90 },
      { name: 'z', pct: 10 },
    ],
  },
  { t: iso(h(2)), sessions: [{ name: 'x', pct: 81 }] },
];

// phase log: lane-a local [1, 3], pr [3, 8]; lane-b blocked [12, 14]; lane-c dev [9, 24].
const ph = (lane: string, to: string, t: number) => ({
  v: 1,
  lane,
  from: null,
  to,
  ts: new Date(t).toISOString(),
  pct: null,
});
export const PHASES = [
  ph('lane-a', 'build', h(-2)),
  ph('lane-a', 'local', h(1)),
  ph('lane-a', 'pr', h(3)),
  ph('lane-a', 'merged', h(8)),
  ph('lane-c', 'dev', h(9)),
  ph('lane-b', 'blocked', h(12)),
  ph('lane-b', 'review', h(14)),
];

// PRs: 1 open [−2, 2] → 2 h inside (240 min whole), 2 open [4, 5] → 1 h (60 min); 3 merged before the window and 4
// still open: out. 3 lane-h over 2 PRs, median 60, max 240.
const pr = (number: number, created: number, merged: number | null): Pr => ({
  number,
  title: `synthetic ${number}`,
  branch: `lane-${number}`,
  state: merged === null ? 'OPEN' : 'MERGED',
  createdAt: created,
  mergedAt: merged,
  sha: null,
  mergeSha: null,
  url: null,
  draft: false,
});
export const PRS: Pr[] = [
  pr(1, h(-2), h(2)),
  pr(2, h(4), h(5)),
  pr(3, h(-30), h(-20)),
  pr(4, h(6), null),
];
// the same PRs as `gh pr list --json` prints them
export const GH_JSON = JSON.stringify(
  PRS.map((p) => ({
    number: p.number,
    title: p.title,
    headRefName: p.branch,
    state: p.state,
    createdAt: iso(p.createdAt!),
    mergedAt: p.mergedAt === null ? null : iso(p.mergedAt),
    headRefOid: null,
    mergeCommit: null,
    url: null,
    isDraft: false,
    isCrossRepository: false,
  })),
);

// asks: d1 answered in 30 min inside; d2 answered before the window; d3 open from 20 → 4 h at the end.
const ask = (id: string, asked: number, status: string, answeredAt: number | null) => ({
  id,
  asked: iso(asked),
  text: 'synthetic ask',
  options: ['one', 'two'],
  status,
  ...(answeredAt === null ? {} : { answer: 'a', answeredAt: iso(answeredAt) }),
});
export const ASKS = [
  ask('d1', h(1), 'answered', h(1.5)),
  ask('d2', h(-1), 'answered', h(-0.5)),
  ask('d3', h(20), 'open', null),
];

// review dirs: lane-a 2 rounds + one replan round (the patch and the ui dir are not rounds); lane-b none (unknown);
// lane-c an empty dir (0). Mean over the two known: 1.0.
export const REVIEWS: Inputs['reviews'] = [
  {
    lane: 'lane-a',
    files: ['round-1.md', 'round-2.md', 'replan1-round-1.md', 'round-3-fixdiff.patch', 'ui'],
    from: 'archive',
  },
  { lane: 'lane-b', files: null, from: null },
  { lane: 'lane-c', files: [], from: 'live' },
];

// lane-a's table: plan 20–40 → 50 (mid 30, ratio 1.67, outside, 10 over); build 60-90 → 70 (0.93, inside); gate 10 →
// 10 (1.0, inside); a dash estimate and an n/a actual skipped. lane-b has no report, lane-c no table. Over: 10 min.
export const REPORT_A = [
  '# Report',
  '',
  '| Step | Estimate | Actual | Note |',
  '| --- | --- | --- | --- |',
  '| Plan | 20–40 | 50 | |',
  '| Build | 60-90 | 70 min | the bulk |',
  '| Gate | 10 | 10 | |',
  '| Review round 1 | – | 30 | |',
  '| Dev test | 20–30 | n/a | |',
  '| Review fixes | 15–25 | about 20 min (two passes) | |',
  '| Local check | 1–2 h | 2 h 30 min | |',
  '| Dev runs | 2 planned | 12 | |',
  '| PR | 10 | 3 min each | |',
  '| Total | 135–215 | 290 | |',
  '',
].join('\n');
export const REPORTS: Inputs['reports'] = [
  { lane: 'lane-a', text: REPORT_A },
  { lane: 'lane-b', text: null },
  { lane: 'lane-c', text: '# Report\n\nNo table here.\n' },
];

// meter (resets_at R1, then R2 a week on): 50 at −2 (a session's first row: never counts), 52 at −1, 55 at 1, 61 at
// 3 (≥ 60: the hard line), reset to 5 at 6, 9 at 10. In the window: 55 → 61 = 6, 5 → 9 = 4, burn 10% in 1 d. Over
// the hard line [3, 6] = 3 h.
const R1 = Math.floor(h(30) / 1000);
const meter = (t: number, pct: number, resets: number) => ({
  ts: iso(t),
  sid: 'sess-1',
  name: 'x',
  cost: pct, // moves with the reading, so each row is fresh
  rl: { seven_day: { used_percentage: pct, resets_at: resets } },
});
export const METER = [
  meter(h(-2), 50, R1),
  meter(h(-1), 52, R1),
  meter(h(1), 55, R1),
  meter(h(3), 61, R1),
  meter(h(6), 5, R1 + 7 * 86400),
  meter(h(10), 9, R1 + 7 * 86400),
];

// ledger: lane-a's newest in the window 2.0 (its older 1.5 replaced), lane-b 0.5, one before the window: 2.5 over 2.
const est = (lane: string, t: number, pct: number) => ({
  v: 1,
  lane,
  at: new Date(t).toISOString(),
  phase: 'plan',
  inp: { lines: 100, ui: false, lenses: [], fanout: 0 },
  qu: 10,
  lo: 5,
  hi: 20,
  pct,
  pctLo: pct / 2,
  pctHi: pct * 2,
  basis: { regime: 1, band: 'fitted', k: 'fitted', priors: 'file' },
});
export const LEDGER = [
  est('lane-a', h(1), 1.5),
  est('lane-a', h(2), 2),
  est('lane-b', h(3), 0.5),
  est('lane-c', h(-5), 9),
];

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

export function fixtureInputs(): Inputs {
  return {
    w: { since: S, until: U },
    samples: SAMPLES,
    events: EVENTS,
    pace: PACE,
    ctx: CTX,
    paceLimits: PACE_LIMITS,
    openWaitMs: 3600e3,
    lockTtlMs: 45 * 60e3,
    hardPct: 60,
    phases: parsePhaseLog(jsonl(PHASES)),
    asks: ASKS.map((a) => ({
      id: a.id,
      asked: Date.parse(a.asked),
      status: a.status,
      answeredAt: a.answeredAt ? Date.parse(a.answeredAt) : null,
    })),
    prs: { list: PRS, limitHit: false },
    reviews: REVIEWS,
    reports: REPORTS,
    meter: parseMeter(jsonl(METER)).rows,
    ledger: parseLedger(jsonl(LEDGER)).rows.filter((r): r is EstRow => !isVoid(r)),
    skipped: { samples: 1 },
  };
}

// Every number the report must carry, by section row, worked out above.
export const EXPECT = {
  cpu: ['1.4 core-h', '5.44', '0.3 h / 23.8 h', '0.1 h', '0.8 core-h · 55%', '0.6 core-h · 45%'],
  jobs: [
    '2 runs · 1 failed · 0.1 wall-h · wait 5 s · median 60 s · p90 120 s',
    '1 run · 0 failed · 0 wall-h · wait ? · median 30 s · p90 30 s',
    '1 run · 0 failed · 0.2 wall-h · wait ? · median 600 s · p90 600 s',
    '1 run · median 120 s', // test · app · ? · workers ?: the older event's missing keys read ?, never 0
    '1 run · median 60 s', // test · scripts · scripts · workers 4
  ],
  heavy: ['3', '1 / 1 / 1', '1.5 lane-h (p90 3600 s)'],
  pace: ['2 h of 4 h read', '1 h', '1 h', '1 h', '20 h', 'ok 1 · over-pace 1', 'ok 1 · over-cap 1'],
  dev: [
    // dev: busy [2, 3.5]; waiting [1.5, 2] [8.8, 10] [20, 21]; local/dev [1, 1.5] [10, 20] [21, 24]; none [0, 1]
    // [3.5, 8.8]
    'busy 1.5 h · unreleased 0 h · idle, a lane waiting 2.7 h · idle, a lane in local/dev 13.5 h · idle, none 6.3 h',
    // devb: busy [10, 10.75] 0.75 → 0.8; unreleased [10.75, 24] 13.25 → 13.3; waiting [1.5, 2] [8.8, 10]; local/dev
    // [1, 1.5] [2, 3]; none [0, 1] [3, 8.8]. 0.75 + 13.25 + 1.7 + 1.5 + 6.8 = 24
    'busy 0.8 h · unreleased 13.3 h · idle, a lane waiting 1.7 h · idle, a lane in local/dev 1.5 h · idle, none 6.8 h',
    "1 (busy for one lock TTL, 45 min, then unreleased to the slot's next take, else the window's end)",
    '2.7 lane-h over 3 waits (1 with no take)',
  ],
  you: [
    '3 lane-h over 2 PRs · median 60 min · max 240 min',
    '5 lane-h',
    '2 lane-h',
    '1 · median 30 min · max 30 min',
    'd3 4 h',
  ],
  review: ['2 rounds + replan 1', 'unknown (no review dir)', '0 rounds', '1'],
  est: [
    '1 step · actual ÷ estimate 1.67 · 0% inside the range · 10 min over',
    '1 step · actual ÷ estimate 0.93 · 100% inside the range · 0 min over',
    '1 step · actual ÷ estimate 1 · 100% inside the range · 0 min over',
    // Review fixes 15–25 against 20: review, ratio 20/20 = 1, inside
    '1 step · actual ÷ estimate 1 · 100% inside the range · 0 min over',
    // Local check 1–2 h = 60–120 against 2 h 30 min = 150: ratio 150/90 = 1.67, 30 over
    '1 step · actual ÷ estimate 1.67 · 0% inside the range · 30 min over',
    // ten body rows: five read (Plan, Build, Gate, Review fixes, Local check), five skipped
    'a total row 1 · actual: no number 1 · actual: per-unit 1 · estimate: no number 1 · estimate: not minutes or hours 1 · no estimate table 1 · no report 1',
  ],
  usage: ['10% of a week', '10%/day against an even 14.3%/day', '3 h', '2.5% over 2 lanes'],
  ctx: ['2'],
  // you 3.0 and usage 3.0 tie: fixed order puts you first; then dev 2.7 over heavy 1.5
  top: ['you', 'usage', 'dev'],
};

// The same rows as files, in the board's own layout (retro-read.ts → dirsFrom): events and samples in UTC-day files,
// vm-pace, ctx and meter in local-day files of the process zone; one torn samples line. Returns the paths.
export function writeFixture(root: string) {
  const notes = join(root, 'localNotes');
  const board = join(notes, 'board');
  const hist = join(board, 'history');
  const usage = join(notes, 'usage');
  const limits = join(root, 'limits.json');
  for (const d of [
    hist,
    usage,
    join(notes, 'archive', 'lane-a', 'review', 'ui'),
    join(root, '.claude', 'worktrees', 'lane-c', 'localNotes', 'review'),
  ])
    mkdirSync(d, { recursive: true });
  const utc = (t: number) => new Date(t).toISOString().slice(0, 10);
  const local = (t: number) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const byDay = (
    dir: string,
    prefix: string,
    rows: Record<string, unknown>[],
    day: (t: number) => string,
    key = 't',
    extra = '',
  ) => {
    const files = new Map<string, string>();
    for (const r of rows) {
      const f = join(dir, `${prefix}-${day(Date.parse(String(r[key])))}.jsonl`);
      files.set(f, (files.get(f) ?? '') + JSON.stringify(r) + '\n');
    }
    for (const [f, text] of files)
      writeFileSync(f, text + (f === [...files.keys()][0] ? extra : ''));
  };
  byDay(hist, 'samples', SAMPLES, utc, 't', '{"t":"torn\n');
  byDay(hist, 'events', EVENTS, utc);
  byDay(hist, 'vm-pace', PACE, local);
  byDay(hist, 'ctx', CTX, local);
  byDay(usage, 'meter', METER, local, 'ts');
  writeFileSync(join(usage, 'phase-log.jsonl'), jsonl(PHASES));
  writeFileSync(join(usage, 'estimates.jsonl'), jsonl(LEDGER));
  writeFileSync(
    join(board, 'queue.json'),
    JSON.stringify({ v: 1, updatedAt: iso(U), asks: ASKS }, null, 2) + '\n',
  );
  writeFileSync(
    limits,
    JSON.stringify({ pace: { staleSec: 3600 }, watchers: { usage: { hardPct: 60 } } }) + '\n',
  );
  const a = join(notes, 'archive', 'lane-a');
  for (const f of REVIEWS[0]!.files!.filter((f) => f !== 'ui'))
    writeFileSync(join(a, 'review', f), 'x\n');
  writeFileSync(join(a, 'report-lane-a.md'), REPORT_A);
  writeFileSync(
    join(root, '.claude', 'worktrees', 'lane-c', 'localNotes', 'report-lane-c.md'),
    REPORTS[2]!.text!,
  );
  return { root, notes, board, usage, limits };
}
