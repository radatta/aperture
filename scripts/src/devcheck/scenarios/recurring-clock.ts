// Repeating tasks on the clock (docs/areas/tasks/recurring.md D10): the every-minute poller makes a due occurrence
// with the app closed, and opening the app makes no second one. The slow steps sit on a blank page and call no
// getDay until the poller's copy is there, so only the poller can have made it; a new series is due at its next tick
// (the save puts the user on the clock), which is how dev shows in two minutes what prod does at the day's start.
// Titles use `devcheck-clock <nonce>`; the teardown deletes each series with its occurrences by its ledgered id.
import type { DevSeries, DevTask } from '../api';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';

const name = (ctx: Ctx, what: string) => `devcheck-clock ${ctx.nonce} ${what}`;
const TICKS_MS = 150_000; // two minute ticks and the pass itself

let viaMcp: DevSeries | undefined;
let viaApi: DevSeries | undefined;
let raced: DevSeries | undefined;
let dayStartHour = 4;
const appDay = () => laDay(new Date(Date.now() - dayStartHour * 3_600_000));

const occurrencesOf = async (ctx: Ctx, id: string) =>
  (await ctx.api.reads.listTasks()).filter((t) => t.seriesId === id);
// Ask `read` again until `ok`; the last answer either way.
async function settled<T>(
  read: () => Promise<T>,
  ok: (x: T) => boolean,
  forMs = 5_000,
  everyMs = 500,
): Promise<T> {
  const end = Date.now() + forMs;
  for (;;) {
    const got = await read();
    if (ok(got) || Date.now() > end) return got;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
// The one occurrence a series should have: today's, planned, under the id fixed by series and day, one plan row.
async function expectOne(ctx: Ctx, s: DevSeries, forMs?: number): Promise<DevTask> {
  const occ = await settled(
    () => occurrencesOf(ctx, s.id),
    (ts) => ts.length > 0,
    forMs,
    forMs ? 3_000 : 500,
  );
  const [t] = occ;
  if (occ.length !== 1 || !t)
    throw new Error(`${s.title}: ${occ.length} occurrences ${JSON.stringify(occ)}`);
  if (t.status !== 'planned' || t.seriesDay !== appDay() || !t.id.endsWith(s.id.slice(-16)))
    throw new Error(`${s.title}: the occurrence is ${JSON.stringify(t)}`);
  // Again after a pause: a list read can miss a second copy made a moment ago.
  await new Promise((r) => setTimeout(r, 2_000));
  const again = await occurrencesOf(ctx, s.id);
  if (again.length !== 1) throw new Error(`${s.title}: ${again.length} occurrences a moment later`);
  const day = t.seriesDay;
  const rows = await settled(
    async () => (await ctx.api.reads.listPlansForDay(day)).filter((p) => p.taskId === t.id),
    (ps) => ps.length === 1,
  );
  if (rows.length !== 1) throw new Error(`${s.title}: ${rows.length} plan rows today`);
  return t;
}

export const recurringClock: Scenario = {
  id: 'recurring-clock',
  title: 'Repeating tasks made by the minute poller',
  tiers: ['full'],
  order: 246,
  // The wait on real ticks (~2 min) runs only where a branch changes the pass itself.
  slowPaths: [
    'lambdas/src/seriesTick.ts',
    'lambdas/src/pushDispatch.ts',
    'lambdas/src/ddb/pushRegistry.ts',
    'scripts/src/devcheck/scenarios/recurring-clock.ts',
  ],
  rows: [
    {
      id: 'mcp-clock',
      entry: 'mcp',
      kind: 'nominal',
      what: 'create_series with the app closed → within two minutes today’s task exists, planned',
    },
    {
      id: 'api-clock',
      entry: 'api',
      kind: 'nominal',
      what: 'A daily series saved with the app closed → within two minutes today’s task exists, planned, once',
    },
    {
      id: 'ui-once',
      entry: 'ui',
      kind: 'edge',
      what: 'Opening Today after the poller made them shows each once, and a reload adds none',
    },
    {
      id: 'race',
      entry: 'api',
      kind: 'edge',
      what: 'Three loads at once on a new series → one occurrence, planned, one plan row',
    },
    {
      id: 'deleted',
      entry: 'api',
      kind: 'edge',
      what: 'A deleted occurrence is not made again by later loads that day',
    },
    {
      id: 'day-start',
      entry: 'api',
      kind: 'nominal',
      what: 'Each day’s tasks are made at the user’s day start, once, and unopened days leave what opened ones would',
      offDev: {
        file: 'lambdas/src/seriesTick.test.ts',
        test: 'makes each day’s occurrences with the app never opened, and unopened days leave what opened ones would',
        why: 'dev can’t move the clock to the next day start, and a time switch in shipped code is ruled out; the poller’s own path is proven by api-clock',
      },
    },
    {
      id: 'outage',
      entry: 'api',
      kind: 'edge',
      what: 'An outage across the day start is caught up the same day; a whole missed day stays missed',
      offDev: {
        file: 'lambdas/src/seriesTick.test.ts',
        test: 'an outage across the day start is caught up the same day; a whole missed day stays missed',
        why: 'the run can’t stop dev’s schedule or wait out days',
      },
    },
    {
      id: 'edit',
      entry: 'api',
      kind: 'edge',
      what: 'A series edited after its occurrence was made gets no second one',
    },
    {
      id: 'calendar',
      entry: 'api',
      kind: 'nominal',
      what: 'A timed repeating task’s calendar event is there in the morning before the app is opened',
      needsYou:
        'needs a Google account the test user doesn’t have (seriesTick.test.ts and backend.calendar.test.ts prove it off dev, one event per occurrence)',
    },
  ],
  steps: [
    {
      id: 'mcp-clock',
      entry: 'mcp',
      cost: 'slow',
      proves: ['mcp-clock'],
      title: 'App closed: create_series, and the poller makes today’s occurrence',
      async run(ctx) {
        await ctx.page.goto('about:blank');
        dayStartHour = (await ctx.api.reads.getSettings()).dayStartHour ?? 4;
        viaMcp = await ctx.mcp.writes.createSeries({
          title: name(ctx, 'mcp'),
          rule: { kind: 'daily' },
        });
        // The next step's series too, so one wait covers both.
        viaApi = await ctx.api.writes.createSeries(
          { title: name(ctx, 'api'), rule: { kind: 'daily' } },
          appDay(),
        );
        await expectOne(ctx, viaMcp, TICKS_MS);
      },
    },
    {
      id: 'api-clock',
      entry: 'api',
      cost: 'slow',
      proves: ['api-clock'],
      title: 'The series saved through the API has its occurrence too, still with no getDay',
      async run(ctx) {
        await expectOne(ctx, viaApi!, TICKS_MS);
      },
    },
    {
      id: 'ui-once',
      entry: 'ui',
      cost: 'slow',
      proves: ['ui-once'],
      title: 'Today lists each once, and a reload adds none',
      async run(ctx) {
        const search = ctx.page.getByLabel('Search tasks', { exact: true });
        try {
          for (const pass of [1, 2]) {
            for (const s of [viaMcp!, viaApi!]) {
              await ctx.ui.goto('/tasks'); // each visit is a getDay(today)
              await search.fill(s.title);
              const row = ctx.page.getByRole('button', { name: s.title, exact: true });
              await row.waitFor({ timeout: 15_000 });
              await ctx.ui.settle();
              const n = await row.count();
              if (n !== 1) throw new Error(`load ${pass}: ${s.title} is listed ${n} times`);
              await expectOne(ctx, s);
            }
            if (pass === 1) await ctx.shot('today');
          }
        } finally {
          await search.fill('').catch(() => {}); // it persists, into later scenarios too
        }
      },
    },
    {
      id: 'race',
      entry: 'api',
      proves: ['race'],
      title: 'Three getDay calls at once → one occurrence, planned, one plan row',
      async run(ctx) {
        dayStartHour = (await ctx.api.reads.getSettings()).dayStartHour ?? 4;
        const day = appDay();
        raced = await ctx.api.writes.createSeries(
          { title: name(ctx, 'race'), rule: { kind: 'daily' } },
          day,
        );
        await Promise.all([1, 2, 3].map(() => ctx.api.reads.getDay(day)));
        await expectOne(ctx, raced);
      },
    },
    {
      id: 'edit',
      entry: 'api',
      proves: ['edit'],
      title: 'Rename the series, then getDay → still the one occurrence',
      async run(ctx) {
        const day = appDay();
        raced = await ctx.api.writes.editSeries(
          raced!.id,
          { title: name(ctx, 'race, renamed'), rule: { kind: 'daily' } },
          day,
        );
        await ctx.api.reads.getDay(day);
        await expectOne(ctx, raced);
      },
    },
    {
      id: 'deleted',
      entry: 'api',
      proves: ['deleted'],
      title: 'Delete that occurrence, then two getDay calls → none',
      async run(ctx) {
        const day = appDay();
        const s = raced!;
        for (const t of await occurrencesOf(ctx, s.id))
          await ctx.api.writes.deleteOccurrence(s.id, t.id);
        await ctx.api.reads.getDay(day);
        await ctx.api.reads.getDay(day);
        const left = await settled(
          () => occurrencesOf(ctx, s.id),
          (ts) => ts.length === 0,
        );
        if (left.length) throw new Error(`made again: ${JSON.stringify(left)}`);
      },
    },
    {
      id: 'teardown',
      entry: 'api',
      title: 'Delete this run’s series with their occurrences (by recorded id)',
      async run(ctx) {
        // A deferred step never made its series.
        const mine = [viaMcp, viaApi, raced].filter((s): s is DevSeries => !!s);
        for (const s of mine) await ctx.api.writes.deleteSeries(s.id);
        const left = await settled(
          async () =>
            (await ctx.api.reads.listTasks()).filter((t) => mine.some((s) => s.id === t.seriesId)),
          (ts) => ts.length === 0,
        );
        if (left.length) throw new Error(`${left.length} occurrences left after deleteSeries`);
      },
    },
    noConsoleErrors,
  ],
};
