// Three MCP answers on dev (docs/areas/mcp/index.md): backfill_tasks answers each row as id and outcome alone,
// delete_task names the title of what it deleted, and get_sitting carries a code timeline (how the code grew, minute
// by minute, without the code). Tasks are seeded through the API as the test user and ledgered by id; sittings are
// driven through the JWT as lc-timer-pauses drives them, on a fresh linked roll, with events stamped ahead on the
// sitting's own clock (ingest takes them up to 48 h ahead), so nothing waits. The 130-snapshot sitting is slow: run
// when the branch touches the code timeline or --feature names this scenario. Titles and slugs carry the run's
// nonce; everything is removed by recorded id (the pipeline's ledger cleanup is the backstop).
import type { DevSitting, DevSittingEvent, DevSittingStart } from '../api';
import type { DevCodeTimeline, DevSittingRead } from '../mcp';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { devUlid } from './flux-history';

const M = 60_000;
const MARK = 'quillmarker'; // in sitting A's code, never in its code timeline
const ROW_KEYS = 'minute,chars,lines,codeLines,added,removed';
const OFF_MCP = 'lambdas/src/mcp/tools.test.ts';
const OFF_LC = 'lambdas/src/mcp/leetcodeTools.test.ts';
const OFF_CT = 'lambdas/src/mcp/codeTimeline.test.ts';

const tag = (ctx: Ctx) => ctx.nonce.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const title = (ctx: Ctx, k: string) => `devcheck answers ${k} ${ctx.nonce}`;
const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const start = (ctx: Ctx, k: string): DevSittingStart => ({
  clientSittingId: devUlid(),
  problemSlug: `devcheck-answers-${k}-${tag(ctx)}`,
  problemTitle: title(ctx, `problem ${k}`),
  difficulty: 'Easy',
  topicTags: ['Array'],
  lang: 'python3',
  startedAt: Date.now(),
  tzOffsetMinutes: 480, // the test user's day is LA's
});
const snap = (code: string, at: number): DevSittingEvent => ({
  id: devUlid(),
  type: 'snapshot',
  at,
  payload: { code, lang: '11' },
});
const judgedRun = (at: number): DevSittingEvent => ({
  id: devUlid(),
  type: 'run',
  at,
  payload: {
    request: { lang: 'python3', typed_code: 'pass', data_input: '[2,7]\n9' },
    result: { status_code: 10, status_msg: 'Accepted', correct_answer: true },
  },
});
// LeetCode's QD_TIMER_STATE as lc-timer-pauses sends it: running keeps its start, a pause what it counted.
const timer = (at: number, elapsed: number, status: 'running' | 'pause'): DevSittingEvent => ({
  id: devUlid(),
  type: 'timer',
  at,
  payload: {
    state: {
      mode: 'forward',
      status,
      startTimestamp: status === 'running' ? at - elapsed : null,
      pauseMs: status === 'pause' ? elapsed : null,
    },
  },
});

const fail = (msg: string): never => {
  throw new Error(msg);
};
const expect = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(`${what}: ${JSON.stringify(got)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Dev reads are eventually consistent: a read right after a write retries a few times, 1 s apart.
const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
  for (let i = 0; ; i++) {
    const v = await read();
    if (ok(v) || i === 4) return v;
    await sleep(1000);
  }
};
const keysOf = (o: object) => Object.keys(o).join();

// This run's ids, shared across steps; setup starts both afresh, so a second run in one process never sees the first's.
const fresh = () => ({ x: '', y: '', z: '', parent: '', part1: '', part2: '', day: '' });
const freshState = () => ({
  rollId: '',
  a: null as DevSitting | null,
  n: null as DevSitting | null,
  b: null as DevSitting | null,
  aTimeline: null as DevCodeTimeline | null,
});
let seeded = fresh();
let state = freshState();
const head = async (ctx: Ctx, s: DevSitting) => (await ctx.api.reads.getSitting(s.id)).sitting;
const drop = async (ctx: Ctx, s: DevSitting | null) => {
  if (s && (await head(ctx, s)).status === 'active')
    await ctx.api.writes.finishTask(s.repTaskId, 'cancelled');
};
const clientStart = async (ctx: Ctx, s: DevSitting) =>
  (await head(ctx, s)).clientStartedAt ?? s.startedAt;
const codeTimelineOf = (r: DevSittingRead): DevCodeTimeline =>
  r.codeTimeline ?? fail('get_sitting answered no codeTimeline — is dev on this branch?');
// Start + 24 h + 14 days, to the second (sittingRawExpiresAt).
const keptUntilOf = (s: DevSitting) =>
  new Date(Math.floor((s.startedAt + 15 * 1440 * M) / 1000) * 1000).toISOString();

// Sitting A: a three-line starter, three comment lines (two in one minute), the first statement at 5, that line
// changed and one added at 6, a Run at 7, the same lines re-indented at 8.
const STARTER = ['class Solution:', '    def twoSum(self, nums, target):', '        '];
const PLAN = [
  '        # plan: one pass with a map',
  '        # walk: [2,7] target 9',
  '        # 2 is seen, then 7 hits',
];
const A_SNAPS: [number, string[]][] = [
  [1, STARTER],
  [2, [...STARTER, PLAN[0]!]],
  [3, [...STARTER, ...PLAN.slice(0, 2)]],
  [3 + 1 / 3, [...STARTER, ...PLAN]],
  [5, [...STARTER, ...PLAN, `        seen_${MARK} = {}`]],
  [
    6,
    [...STARTER, ...PLAN, `        seen_${MARK} = dict()`, '        for i, n in enumerate(nums):'],
  ],
  [
    8,
    [
      ...STARTER,
      ...PLAN.map((l) => `  ${l}`),
      `    seen_${MARK} = dict()`,
      '    for i, n in enumerate(nums):',
    ],
  ],
];
const A_ROWS = [
  [1, 3, 2, null, null],
  [2, 4, 2, 1, 0],
  [3, 6, 2, 2, 0],
  [5, 7, 3, 1, 0],
  [6, 8, 4, 2, 1],
  [8, 8, 4, 0, 0],
];

export const mcpAnswers: Scenario = {
  id: 'mcp-answers',
  title:
    'MCP answers: backfill rows are id and outcome, delete names the title, get_sitting has a code timeline',
  tiers: ['full'],
  order: 347, // after lc-timer-pauses (345), which unlinks its roll; this one links and unlinks its own
  slowPaths: [
    'lambdas/src/mcp/codeTimeline.ts',
    'lambdas/src/mcp/leetcodeTools.ts',
    'scripts/src/devcheck/scenarios/mcp-answers.ts',
  ],
  rows: [
    {
      id: 'backfill-rows',
      entry: 'mcp',
      kind: 'nominal',
      what: 'Two open tasks closed in one backfill answer two rows in the order sent, each exactly id and outcome done; both read back done and backfilled',
    },
    {
      id: 'backfill-repeat',
      entry: 'mcp',
      kind: 'edge',
      what: 'The same batch again answers skipped twice, the same two keys, and the tasks are untouched',
    },
    {
      id: 'backfill-refused',
      entry: 'mcp',
      kind: 'edge',
      what: 'A batch whose second row is dated tomorrow is refused whole, naming row 2 and its id; the first task stays open',
    },
    {
      id: 'delete-title',
      entry: 'mcp',
      kind: 'nominal',
      what: 'delete_task answers the id and the exact title of the task it deleted, and no parts',
    },
    {
      id: 'delete-parent',
      entry: 'mcp',
      kind: 'nominal',
      what: 'Deleting a parent answers its title and its two part ids, as strings',
    },
    {
      id: 'delete-repeat',
      entry: 'mcp',
      kind: 'edge',
      what: 'Deleting the same id again answers Not found',
    },
    {
      id: 'timeline-rows',
      entry: 'mcp',
      kind: 'nominal',
      what: 'get_sitting’s code timeline: kept until Start + 15 days, a row per minute with a snapshot, its chars, lines, code lines and lines added and removed, and the first code line at minute 5 (comments before it don’t count)',
    },
    {
      id: 'timeline-no-code',
      entry: 'mcp',
      kind: 'edge',
      what: 'The code timeline carries none of the code: a word in the final code is nowhere in it',
    },
    {
      id: 'timeline-neighbour',
      entry: 'mcp',
      kind: 'edge',
      what: 'The judged timeline and its codeChanged markers, and every other key, are as before',
    },
    {
      id: 'timeline-empty',
      entry: 'mcp',
      kind: 'edge',
      what: 'A sitting with a Run and no snapshot: kept, no rows, no first code minute',
    },
    {
      id: 'timeline-ended',
      entry: 'mcp',
      kind: 'edge',
      what: 'Once the sitting has ended, its code timeline reads the same as while it was open (an unpaused clock: an end never moves it)',
    },
    {
      id: 'timeline-thinned',
      entry: 'mcp',
      kind: 'edge',
      what: '130 snapshots after a 3-minute pause thin to 65 two-minute rows on the paused-out clock, the last at the Run’s minute, the line counts adding up',
    },
    {
      id: 'cleanup',
      entry: 'api',
      kind: 'nominal',
      what: 'Every sitting the run started is ended, the roll unlinked, and the last two tasks deleted by their recorded ids',
    },
    {
      id: 'expired',
      entry: 'mcp',
      kind: 'edge',
      what: 'Past keptUntil the code timeline is empty though snapshots are still stored, while the judged timeline and the final code answer',
      offDev: {
        file: OFF_LC,
        test: 'get_sitting past keptUntil says the snapshots are gone while rows remain',
        why: 'dev cannot age a sitting: a Start must be within a day of now',
      },
    },
    {
      id: 'comments',
      entry: 'mcp',
      kind: 'edge',
      what: 'Comment lines, closed and open blocks, and one-line docstrings never count as code',
      offDev: {
        file: OFF_CT,
        test: 'comment-only edits never count as code, a block still being typed included',
        why: 'every comment shape is a reducer case; timeline-rows proves the same path on dev with # comments',
      },
    },
    {
      id: 'line-diff',
      entry: 'mcp',
      kind: 'edge',
      what: 'A moved line changes nothing; a changed line is one added and one removed; a second copy counts',
      offDev: {
        file: OFF_CT,
        test: 'a re-indent or a moved line changes nothing; a changed line is one added and one removed',
        why: 'the same reducer path as timeline-rows, which proves a re-indent and a changed line on dev',
      },
    },
    {
      id: 'order',
      entry: 'mcp',
      kind: 'edge',
      what: 'Snapshots arriving out of order or on one instant read the same',
      offDev: {
        file: OFF_CT,
        test: 'snapshots are read in time order whatever order they arrive in',
        why: 'dev’s ingest stores what it is sent; the order a read sees is a reducer case',
      },
    },
    {
      id: 'max-snapshots',
      entry: 'mcp',
      kind: 'edge',
      what: '3,000 snapshots over ten hours (the store’s maximum) thin to at most 120 rows, first and last kept',
      offDev: {
        file: OFF_CT,
        test: '3,000 snapshots over ten hours thin to at most 120 rows, first and last kept',
        why: '3,000 events are 60 ingest calls against dev’s write cap; timeline-thinned proves the same path at 130',
      },
    },
    {
      id: 'cap-edges',
      entry: 'mcp',
      kind: 'edge',
      what: 'A snapshot every minute at 120, 121, 241 and 601 minutes never passes 120 rows',
      offDev: {
        file: OFF_CT,
        test: 'a snapshot every minute at the cap’s edges never passes 120 rows',
        why: 'each edge is hours of events; timeline-thinned proves the bucketing on dev',
      },
    },
    {
      id: 'junk-snapshot',
      entry: 'mcp',
      kind: 'edge',
      what: 'A snapshot with no string code is skipped',
      offDev: {
        file: OFF_CT,
        test: 'a snapshot with no string code is skipped',
        why: 'ingest refuses one, so dev cannot store it',
      },
    },
    {
      id: 'first-code',
      entry: 'mcp',
      kind: 'edge',
      what: 'The first snapshot never counts; uncommenting counts; closing a docstring or deleting does not',
      offDev: {
        file: OFF_CT,
        test: 'the first new code line is found against the snapshot before it',
        why: 'the same rule timeline-rows proves on dev at minute 5; the other shapes are reducer cases',
      },
    },
    {
      id: 'backfill-max',
      entry: 'mcp',
      kind: 'edge',
      what: '100 rows of tasks with 5,000-character notes answer in under 6,000 characters',
      offDev: {
        file: OFF_MCP,
        test: 'backfill_tasks answers 100 rows of long notes in under 6,000 characters',
        why: '100 creates and a 100-row batch against dev’s write cap, for the path backfill-rows proves',
      },
    },
    {
      id: 'bff-unchanged',
      entry: 'api',
      kind: 'edge',
      what: 'The API’s backfill rows still carry each task, done',
    },
    {
      id: 'delete-reads-once',
      entry: 'mcp',
      kind: 'edge',
      what: 'delete_task reads the task once and the title is that read’s',
      offDev: {
        file: OFF_MCP,
        test: 'delete_task answers the title from the read it already makes',
        why: 'dev exposes no per-call dispatch audit',
      },
    },
    {
      id: 'delete-ownership',
      entry: 'mcp',
      kind: 'edge',
      what: 'Another user’s task id answers Not found and names no title',
      offDev: {
        file: OFF_MCP,
        test: 'delete_task on a task of another user answers Not found and names no title',
        why: 'slot B runs one test user, and the agent token’s partition is never the dev check’s; a foreign id was Not found before this change too, and the test pins that no title leaks',
      },
    },
    {
      id: 'sitting-reads-once',
      entry: 'mcp',
      kind: 'edge',
      what: 'get_sitting dispatches what it did before, and its existing keys are unchanged beside the new one',
      offDev: {
        file: OFF_LC,
        test: 'get_sitting carries the code timeline beside an unchanged timeline',
        why: 'dev exposes no per-call dispatch audit; timeline-neighbour proves the keys on dev',
      },
    },
    {
      id: 'descriptions',
      entry: 'mcp',
      kind: 'edge',
      what: 'The backfill and delete descriptions say what comes back, and none says he, his or him',
      offDev: {
        file: OFF_MCP,
        test: 'the answer-shape descriptions say what each tool returns',
        why: 'description text is pinned in a unit test; identifier-cleanup scans the served ones on dev',
      },
    },
    {
      id: 'sitting-description',
      entry: 'mcp',
      kind: 'edge',
      what: 'get_sitting’s description names the code timeline and what is left once it expires',
      offDev: {
        file: OFF_LC,
        test: 'get_sitting says what the code timeline holds and what is left once it expires',
        why: 'description text is pinned in a unit test; identifier-cleanup scans the served ones on dev',
      },
    },
    {
      id: 'live-client',
      entry: 'mcp',
      kind: 'nominal',
      what: 'A reconnected claude.ai or Claude Code session says when the coding started in a recent sitting, without pasting code',
      needsYou:
        'the live connectors and the real account are the user’s; reconnect after the prod deploy',
    },
  ],
  steps: [
    {
      id: 'setup',
      entry: 'api',
      title: 'Seed three open tasks and a parent with two parts; link a fresh roll',
      async run(ctx) {
        seeded = fresh();
        state = freshState();
        const w = ctx.api.writes;
        seeded.day = addDays(ctx.dates.today, -1); // never after the app's today, whatever the day-start hour
        seeded.x = (await w.createTask({ title: title(ctx, 'x ticket') })).id;
        seeded.y = (await w.createTask({ title: title(ctx, 'y ticket') })).id;
        seeded.z = (await w.createTask({ title: title(ctx, 'z ticket') })).id;
        seeded.parent = (await w.createTask({ title: title(ctx, 'parent') })).id;
        for (const k of ['part1', 'part2'] as const)
          seeded[k] = (
            await w.createTask({ title: title(ctx, k), parentId: seeded.parent, estimateMin: 10 })
          ).id;
        const all = Object.entries(seeded).filter(([k]) => k !== 'day');
        const listed = await until(
          () => ctx.mcp.reads.listTasks(),
          (l) => all.every(([, id]) => l.some((t) => t.id === id)),
        );
        expect(
          all.every(([, id]) => listed.some((t) => t.id === id)),
          'the seeded tasks over MCP',
          all,
        );
        const roll = await w.upsertRoll({ name: title(ctx, 'roll'), estimateMin: 45 });
        state.rollId = roll.id;
        await w.linkLeetcodeRoll(roll.id);
      },
    },
    {
      id: 'backfill-refused',
      entry: 'mcp',
      proves: ['backfill-refused'],
      title: 'A batch with a row dated tomorrow is refused whole, naming row 2',
      async run(ctx) {
        const r = await ctx.mcp.writes.backfillTasks([
          { id: seeded.x, actualMin: 20, estimateMin: 15, completedDay: seeded.day },
          { id: seeded.y, actualMin: 25, estimateMin: 15, completedDay: ctx.dates.tomorrow },
        ]);
        if (!('refused' in r)) return fail(`a future day was taken: ${JSON.stringify(r.rows)}`);
        expect(/Row 2/.test(r.refused) && r.refused.includes(seeded.y), 'the refusal', r.refused);
        const x = await ctx.api.reads.getTask(seeded.x);
        expect(
          x !== null && x.status !== 'done' && !x.backfilled,
          'row 1 after the refusal',
          x?.status ?? 'not found',
        );
      },
    },
    {
      id: 'backfill',
      entry: 'mcp',
      proves: ['backfill-rows'],
      title: 'Close both: two rows, in order, each exactly id and outcome',
      async run(ctx) {
        const r = await ctx.mcp.writes.backfillTasks([
          { id: seeded.x, actualMin: 20, estimateMin: 15, completedDay: seeded.day },
          { id: seeded.y, actualMin: 25, estimateMin: 15, completedDay: seeded.day },
        ]);
        if ('refused' in r) return fail(`refused: ${r.refused}`);
        expect(
          JSON.stringify(r.rows) ===
            JSON.stringify([
              { id: seeded.x, outcome: 'done' },
              { id: seeded.y, outcome: 'done' },
            ]),
          'the rows',
          r.rows,
        );
        for (const id of [seeded.x, seeded.y]) {
          const t = await until(
            () => ctx.api.reads.getTask(id),
            (t) => t?.status === 'done',
          );
          expect(t?.status === 'done' && t.backfilled === true, `${id} read back`, t?.status);
        }
      },
    },
    {
      id: 'backfill-repeat',
      entry: 'mcp',
      proves: ['backfill-repeat'],
      title: 'The same batch again: skipped twice, nothing touched',
      async run(ctx) {
        const before = await Promise.all(
          [seeded.x, seeded.y].map((id) => ctx.api.reads.getTask(id)),
        );
        const r = await ctx.mcp.writes.backfillTasks([
          { id: seeded.x, actualMin: 20, estimateMin: 15, completedDay: seeded.day },
          { id: seeded.y, actualMin: 25, estimateMin: 15, completedDay: seeded.day },
        ]);
        if ('refused' in r) return fail(`refused: ${r.refused}`);
        expect(
          JSON.stringify(r.rows) ===
            JSON.stringify([
              { id: seeded.x, outcome: 'skipped' },
              { id: seeded.y, outcome: 'skipped' },
            ]),
          'the rerun',
          r.rows,
        );
        const after = await Promise.all(
          [seeded.x, seeded.y].map((id) => ctx.api.reads.getTask(id)),
        );
        expect(
          after.every((t, i) => t?.updatedAt === before[i]?.updatedAt),
          'updatedAt after the rerun',
          after.map((t) => t?.updatedAt),
        );
      },
    },
    {
      id: 'backfill-api',
      entry: 'api',
      proves: ['bff-unchanged'],
      title: 'The API’s backfillTasks still answers each row with its task',
      async run(ctx) {
        const [r, ...rest] = await ctx.api.writes.backfillTasks([
          { id: seeded.z, actualMin: 30, estimateMin: 20, completedDay: seeded.day },
        ]);
        expect(
          rest.length === 0 &&
            r?.id === seeded.z &&
            r.outcome === 'done' &&
            r.task?.id === seeded.z &&
            r.task.status === 'done' &&
            r.task.backfilled === true,
          'the API row',
          r && { id: r.id, outcome: r.outcome, task: r.task && Object.keys(r.task) },
        );
      },
    },
    {
      id: 'delete',
      entry: 'mcp',
      proves: ['delete-title'],
      title: 'Delete one task: its id and exact title come back',
      async run(ctx) {
        const r = await ctx.mcp.writes.deleteTask(seeded.x);
        if ('notFound' in r) return fail('Not found on a seeded task');
        expect(
          r.deleted === seeded.x && r.title === title(ctx, 'x ticket') && r.parts.length === 0,
          'the delete',
          r,
        );
        const gone = await until(
          () => ctx.api.reads.getTask(seeded.x),
          (t) => t === null,
        );
        expect(gone === null, 'the task after the delete', gone?.id);
      },
    },
    {
      id: 'delete-parent',
      entry: 'mcp',
      proves: ['delete-parent'],
      title: 'Delete the parent: its title and its two part ids',
      async run(ctx) {
        const r = await ctx.mcp.writes.deleteTask(seeded.parent);
        if ('notFound' in r) return fail('Not found on the seeded parent');
        const want = [seeded.part1, seeded.part2].sort();
        expect(
          r.deleted === seeded.parent &&
            r.title === title(ctx, 'parent') &&
            r.parts.every((p) => typeof p === 'string') &&
            JSON.stringify([...r.parts].sort()) === JSON.stringify(want),
          'the parent delete',
          r,
        );
      },
    },
    {
      id: 'delete-repeat',
      entry: 'mcp',
      proves: ['delete-repeat'],
      title: 'Delete the parent again: Not found',
      async run(ctx) {
        const r = await until(
          () => ctx.mcp.writes.deleteTask(seeded.parent),
          (r) => 'notFound' in r,
        );
        expect('notFound' in r, 'a second delete', r);
      },
    },
    {
      id: 'sitting-a',
      entry: 'mcp',
      proves: ['timeline-rows', 'timeline-no-code', 'timeline-neighbour'],
      title: 'A sitting with seven snapshots and a Run: the code timeline, and the rest as before',
      async run(ctx) {
        const { sitting } = await ctx.api.writes.lcSittingStart(start(ctx, 'a'));
        state.a = sitting;
        const c = await clientStart(ctx, sitting);
        await ctx.api.writes.lcSittingEvents(sitting.id, [
          ...A_SNAPS.map(([m, lines]) => snap(lines.join('\n'), c + m * M)),
          judgedRun(c + 7 * M),
        ]);
        const read = await ctx.mcp.reads.getSitting({ id: sitting.id });
        const t = codeTimelineOf(read);
        state.aTimeline = t;
        expect(t.kept && t.keptUntil === keptUntilOf(sitting), 'kept', [t.kept, t.keptUntil]);
        expect(t.snapshots === 7 && t.bucketMin === 1 && t.firstCodeMinute === 5, 'counts', [
          t.snapshots,
          t.bucketMin,
          t.firstCodeMinute,
        ]);
        const got = t.rows.map((r) => [r.minute, r.lines, r.codeLines, r.added, r.removed]);
        expect(JSON.stringify(got) === JSON.stringify(A_ROWS), 'the rows', got);
        const final = A_SNAPS.at(-1)![1].join('\n');
        expect(t.rows.at(-1)!.chars === final.length, 'the last row’s chars', t.rows.at(-1));
        // No code text: the marker is in the final code and nowhere in the timeline; every row is six numbers.
        expect(read.code?.final?.includes(MARK) === true, 'the final code', read.code?.final);
        expect(!JSON.stringify(t).includes(MARK), 'the code timeline holds code', t);
        expect(
          t.rows.every((r) => keysOf(r) === ROW_KEYS),
          'row keys',
          t.rows.map(keysOf),
        );
        // The judged timeline as before: 6 snapshots, the Run at minute 7, 1 snapshot.
        const tl = (read.timeline ?? []) as Record<string, unknown>[];
        const shape = tl.map((e) =>
          e.kind === 'judged' ? `run@${e.minute}` : `changed:${e.count}`,
        );
        expect(shape.join() === 'changed:6,run@7,changed:1', 'the timeline', shape);
        const keys = ['sitting', 'problem', 'code', 'editing', 'review', 'trace', 'claudeNotes'];
        expect(
          keys.every((k) => k in read),
          'the other keys',
          Object.keys(read),
        );
      },
    },
    {
      id: 'sitting-a-ended',
      entry: 'mcp',
      proves: ['timeline-ended'],
      title: 'Drop sitting A: its code timeline reads the same',
      async run(ctx) {
        if (!state.a || !state.aTimeline) return fail('no sitting — the sitting-a step failed');
        await drop(ctx, state.a);
        const ended = await head(ctx, state.a);
        expect(ended.status !== 'active', 'sitting A after the drop', ended.status);
        const t = codeTimelineOf(await ctx.mcp.reads.getSitting({ id: state.a.id }));
        expect(JSON.stringify(t) === JSON.stringify(state.aTimeline), 'after the end', t);
      },
    },
    {
      id: 'sitting-n',
      entry: 'mcp',
      proves: ['timeline-empty'],
      title: 'A sitting with a Run and no snapshot: kept, no rows',
      async run(ctx) {
        const { sitting } = await ctx.api.writes.lcSittingStart(start(ctx, 'n'));
        state.n = sitting;
        const c = await clientStart(ctx, sitting);
        await ctx.api.writes.lcSittingEvents(sitting.id, [judgedRun(c + 2 * M)]);
        const t = codeTimelineOf(await ctx.mcp.reads.getSitting({ id: sitting.id }));
        expect(
          t.kept && t.snapshots === 0 && t.rows.length === 0 && t.firstCodeMinute === null,
          'an empty code timeline',
          t,
        );
        await drop(ctx, state.n);
      },
    },
    {
      id: 'sitting-b',
      entry: 'mcp',
      cost: 'slow',
      proves: ['timeline-thinned'],
      title: '130 snapshots after a 3-minute pause: 65 two-minute rows, the last at the Run',
      async run(ctx) {
        const { sitting } = await ctx.api.writes.lcSittingStart(start(ctx, 'b'));
        state.b = sitting;
        const c = await clientStart(ctx, sitting);
        // Counting from 0, paused at 2 (2 min counted), counting again at 5: minutes 2–5 are out of the clock.
        const events = [
          timer(c, 0, 'running'),
          timer(c + 2 * M, 2 * M, 'pause'),
          timer(c + 5 * M, 2 * M, 'running'),
          ...Array.from({ length: 130 }, (_, i) =>
            snap(
              Array.from({ length: i + 1 }, (_, j) => `x${j} = ${j}`).join('\n'),
              c + (6 + i) * M,
            ),
          ),
          judgedRun(c + 135 * M + 20_000),
        ];
        // A second apart: ~200 write units over three calls, spread under dev's table ceiling.
        for (let i = 0; i < events.length; i += 50) {
          if (i) await sleep(1000);
          await ctx.api.writes.lcSittingEvents(sitting.id, events.slice(i, i + 50));
        }
        const read = await ctx.mcp.reads.getSitting({ id: sitting.id }); // while open: O5 in the plan
        const t = codeTimelineOf(read);
        const minutes = t.rows.map((r) => r.minute);
        const run = ((read.timeline ?? []) as Record<string, unknown>[]).find(
          (e) => e.kind === 'judged',
        );
        expect(t.snapshots === 130 && t.bucketMin === 2 && t.rows.length === 65, 'thinned', [
          t.snapshots,
          t.bucketMin,
          t.rows.length,
        ]);
        expect(
          minutes[0] === 4 &&
            minutes.at(-1) === 132 &&
            run?.minute === 132 &&
            minutes.every((m, i) => i === 0 || m > minutes[i - 1]!),
          'the minutes',
          { first: minutes[0], last: minutes.at(-1), run: run?.minute },
        );
        // Each two-minute bucket is two lines longer than the last, none taken away.
        const off = t.rows.filter(
          (r, i) =>
            r.lines !== 2 * (i + 1) ||
            (i === 0 ? r.added !== null || r.removed !== null : r.added !== 2 || r.removed !== 0),
        );
        expect(off.length === 0, 'rows off the two-lines-a-bucket count', off.slice(0, 3));
        await drop(ctx, state.b);
      },
    },
    {
      id: 'end',
      entry: 'api',
      proves: ['cleanup'],
      title: 'End every sitting, unlink the roll, delete the last two tasks by their recorded ids',
      async run(ctx) {
        for (const s of [state.a, state.n, state.b]) if (s) await drop(ctx, s).catch(() => {});
        await ctx.api.writes.linkLeetcodeRoll(null);
        for (const id of [seeded.y, seeded.z]) if (id) await ctx.api.writes.deleteTask(id);
        for (const s of [state.a, state.n, state.b])
          if (s) expect((await head(ctx, s)).status !== 'active', `sitting ${s.id}`, 'active');
        const settings = await ctx.api.reads.getSettings();
        expect(settings.leetcodeRollId == null, 'the roll link', settings.leetcodeRollId);
        for (const id of [seeded.y, seeded.z]) {
          const t = await until(
            () => ctx.api.reads.getTask(id),
            (t) => t === null,
          );
          expect(t === null, 'a seeded task after the end', t?.id);
        }
      },
    },
    noConsoleErrors,
  ],
};
