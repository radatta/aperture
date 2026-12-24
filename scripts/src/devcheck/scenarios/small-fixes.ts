// Small fixes a user meets. In Settings: a keyboard Retry keeps its place on the card, and the reminder health line
// tells a page that hasn't checked lately from a poller that stopped (the harness answers or fails getPushStatus and
// listPlaces itself, so nothing is written and the real poller's state doesn't matter). In Tasks: checking off an
// errand, or marking a parent done, stops a focus timer left running on it or on a dropped part. Those tasks and their
// place are made through the API, ledgered, and end done or dropped; a timer a failed step leaves is stopped with no credit.
// In Recurring: a weekly series with no day picked is refused before it's sent; with a day picked it saves. The day
// is never today's, so no occurrence is made; the series is ledgered from its response by recorder.ts, and deleted
// by that id (a save that got through anyway, too).
// Order 379: after task-search-mcp (377) and silent-bugs (378), before fuel (380).
import type { DevPlace, DevTask } from '../api';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { expectStopped, statusOf, timersOn, withTimer } from './silent-bugs';

const FAILED = 'Couldn’t load reminder status.';
const STALE = 'Couldn’t refresh reminder status.';
const NO_PLACES = 'Couldn’t load places.';
const LIMIT_MS = 5 * 60_000; // the app's PUSH_STALE_MS
const FOCUS_TEST = 'app/src/pages/Settings/retryFocus.test.tsx';
const STOP_FAILED = 'Couldn’t stop its timer — try again.';
const NO_DAY = 'Pick at least one day';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// The test user's day (its day starts at 4am), as a weekday index.
const appWeekday = () =>
  new Date(`${laDay(new Date(Date.now() - 4 * 3_600_000))}T12:00:00Z`).getUTCDay();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => Promise<boolean>, timeoutMs = 15_000) {
  for (const end = Date.now() + timeoutMs; !(await ok());) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await wait(100);
  }
}

// What has keyboard focus: "page" when it fell to the body, else the element's first words.
const focused = (ctx: Ctx) =>
  ctx.page.evaluate<string>(
    `(() => { const a = document.activeElement; return !a || a === document.body ? 'page' : (a.firstElementChild ?? a).textContent.trim(); })()`,
  );
async function expectFocus(ctx: Ctx, want: string, when: string) {
  const got = await focused(ctx);
  if (got !== want) throw new Error(`${when}: focus is on "${got}", expected "${want}"`);
}
const retry = (ctx: Ctx) => ctx.page.getByRole('button', { name: 'Retry', exact: true }).first();
const health = (ctx: Ctx) =>
  ctx.page.getByRole('group', { name: 'Reminder health', exact: true }).first();
const line = async (ctx: Ctx) => ((await health(ctx).textContent()) ?? '').trim();

// getPushStatus answered with a heartbeat this old, `ahead` of the real time for a page whose clock was moved on.
// Every other field is the real one.
async function heartbeat(ctx: Ctx, ageMs: number, opts: { ahead?: number; delayMs?: number } = {}) {
  const real = await ctx.api.reads.getPushStatus();
  const lastRunAt = Date.now() + (opts.ahead ?? 0) - ageMs;
  const poller = { ...real.poller, lastRunAt, lastError: null };
  const body = { ...real, configured: true, poller };
  return ctx.intercept('getPushStatus', { status: 200, body, delayMs: opts.delayMs });
}
async function openHealth(ctx: Ctx) {
  await ctx.ui.openSettings('notifications');
  await health(ctx).waitFor({ timeout: 15_000 });
}
// The page as it is after that long in the background, without the wait: its own clock moved on (until the next
// full load), and the event a browser sends as the page is shown again.
const backAfter = (ctx: Ctx, ms: number) =>
  ctx.page.evaluate(`(() => {
    const now = Date.now;
    Date.now = () => now() + ${ms};
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  })()`);
const AWAY_MS = 10 * 60_000;
const OLD = /^Reminders were on at .* · not checked since/;

const name = (ctx: Ctx, what: string) => `devcheck-sf ${ctx.nonce} ${what}`;
type Parent = 'list' | 'editor' | 'shop' | 'open';
// All set by `timer-tasks`; a step that fails skips the rest, so they are set when read.
let place: DevPlace;
let errand: DevTask;
let untimed: DevTask; // an errand no timer ever ran on
const parents = {} as Record<Parent, DevTask>;
const started = {} as Record<Parent, DevTask>; // each parent's one unfinished part: its timer runs in the step

// The parent's started part is dropped while its timer runs; `finish` then marks the parent done.
async function leftover(ctx: Ctx, which: Parent, finish: () => Promise<void>) {
  const part = started[which];
  await withTimer(ctx, part, async (id) => {
    await ctx.api.writes.finishTask(part.id, 'cancelled');
    if (!(await timersOn(ctx, part)).length)
      throw new Error('dropping the part stopped its timer: nothing left to prove here');
    await finish();
    await untilDone(ctx, parents[which]);
    await expectStopped(ctx, part, id);
  });
}
const untilDone = (ctx: Ctx, t: DevTask) =>
  until(`${t.title} to be done`, async () => (await statusOf(ctx, t)) === 'done');
const markDone = (ctx: Ctx) =>
  ctx.page.getByRole('button', { name: 'Mark done', exact: true }).first();
// The Backlog searched down to one parent while `run` acts on it. The search is kept, so it is cleared after.
async function searched(ctx: Ctx, t: DevTask, run: () => Promise<void>) {
  const search = async (text: string) => {
    await ctx.ui.goto('/tasks?lens=backlog');
    await ctx.page.getByLabel('Search tasks', { exact: true }).fill(text);
  };
  try {
    await search(t.title);
    await run();
  } finally {
    await search('');
  }
}
async function editorOf(ctx: Ctx, { title }: DevTask) {
  await ctx.page.getByRole('button', { name: title, exact: true }).click();
  const dialog = ctx.page.getByRole('dialog', { name: `Task: ${title}` });
  return { dialog, done: dialog.getByRole('button', { name: 'Mark done', exact: true }) };
}
const listOf = (ctx: Ctx) => ctx.page.getByRole('region', { name: place.name, exact: true });

export const smallFixes: Scenario = {
  id: 'small-fixes',
  title:
    'Retry keeps keyboard focus; an old health read is not “paused”; finishing an errand or parent stops its timer',
  tiers: ['full'],
  order: 379,
  rows: [
    {
      id: 'retry-focus',
      entry: 'ui',
      kind: 'nominal',
      what: 'Retry by keyboard on a Settings card: focus stays on the card, through a second failure and a read that works',
    },
    {
      id: 'retry-moved-on',
      entry: 'ui',
      kind: 'edge',
      what: 'Moving to another field while the retry runs: focus stays in that field',
    },
    {
      id: 'retry-no-card',
      entry: 'ui',
      kind: 'edge',
      what: 'An error line that isn’t in a card: focus goes to the section’s content',
    },
    {
      id: 'retry-own-card',
      entry: 'ui',
      kind: 'edge',
      what: 'An error line in one of several places’ cards: focus stays on that place’s card, not the list',
      offDev: {
        file: FOCUS_TEST,
        test: 'one card of a list: focus stays on that card, not on the list',
        why: 'same path as retry-focus (proven on dev): the same look-up of the nearest card, here one deeper; on dev it would need two places made and deleted',
      },
    },
    {
      id: 'health-old-read',
      entry: 'ui',
      kind: 'nominal',
      what: 'A healthy read that got over 5 minutes old says “Reminders were on at …”, never “paused”',
    },
    {
      id: 'health-stopped',
      entry: 'ui',
      kind: 'edge',
      what: 'A poller that had already stopped when it was read says “Reminders paused since …”',
    },
    {
      id: 'health-back',
      entry: 'ui',
      kind: 'edge',
      what: 'Back after 10 minutes in the background: it reads again at once and says “on”',
    },
    {
      id: 'health-reads-fail',
      entry: 'ui',
      kind: 'edge',
      what: 'A read that fails over an old one: “Couldn’t refresh reminder status.” beside the old line, never “paused”',
    },
    {
      id: 'errand-timer',
      entry: 'ui',
      kind: 'nominal',
      what: 'Checking off a started errand stops its running timer, which is logged',
    },
    {
      id: 'errand-no-signal',
      entry: 'ui',
      kind: 'edge',
      what: 'No signal: the errand stays and says so, naming a timer only if the page shows one; the next tap works, no reload',
    },
    {
      id: 'parent-timer-editor',
      entry: 'ui',
      kind: 'nominal',
      what: 'A dropped part’s timer still runs: Mark done in the parent’s editor stops it',
    },
    {
      id: 'parent-timer-places',
      entry: 'ui',
      kind: 'nominal',
      what: 'The same from the parent’s row on Places',
    },
    {
      id: 'parent-timer-unread',
      entry: 'ui',
      kind: 'edge',
      what: 'From the list, with the running timers unreadable: it says so and the parent stays open; the next tap finishes it and stops a timer this page never loaded',
    },
    {
      id: 'parent-open-part',
      entry: 'ui',
      kind: 'edge',
      what: 'Mark done refused over an open part, by name, leaves that part’s timer running',
    },
    {
      id: 'places-link-scroll',
      entry: 'ui',
      kind: 'edge',
      what: 'A link to one store scrolls to its list when the places load before the tasks',
    },
    {
      id: 'weekly-no-day',
      entry: 'ui',
      kind: 'edge',
      what: 'A weekly repeating task with every day unpicked: Add series says “Pick at least one day”, saves nothing and keeps the draft; a day picked clears the line and saves',
    },
  ],
  steps: [
    {
      id: 'retry-keys',
      entry: 'ui',
      proves: ['retry-focus'],
      title: 'Notifications fails to load; Retry by keyboard fails once more, then works',
      async run(ctx) {
        // A 400 isn't retried, so the line shows at once; held a moment, so "Loading…" is on screen in between.
        const i = await ctx.intercept('getPushStatus', { status: 400, delayMs: 500 });
        await ctx.ui.openSettings('notifications');
        await ctx.ui.expectText(FAILED, 15_000);
        const before = i.hits();
        await retry(ctx).press('Enter');
        await ctx.page.getByText(FAILED).first().waitFor({ state: 'hidden', timeout: 10_000 });
        await expectFocus(ctx, 'Devices', 'while it retries');
        await ctx.ui.expectText(FAILED, 15_000);
        if (i.hits() <= before) throw new Error('Retry sent no read');
        await expectFocus(ctx, 'Devices', 'after the second failure');
        await ctx.shot('retry-focus-on-card');
        await ctx.page.keyboard.press('Tab');
        await expectFocus(ctx, 'Retry', 'one Tab on');
        await i.release();
        await ctx.page.keyboard.press('Enter');
        await ctx.page.getByText(FAILED).first().waitFor({ state: 'hidden', timeout: 15_000 });
        await health(ctx).waitFor({ timeout: 15_000 });
        await expectFocus(ctx, 'Devices', 'once the read works');
      },
    },
    {
      id: 'no-card',
      entry: 'ui',
      proves: ['retry-no-card'],
      title: 'Places fails to load; its error line is in no card',
      async run(ctx) {
        const i = await ctx.intercept('listPlaces', { status: 400 });
        await ctx.ui.openSettings('places');
        await ctx.ui.expectText(NO_PLACES, 15_000);
        await i.release();
        await retry(ctx).press('Enter');
        await ctx.page.getByText(NO_PLACES).first().waitFor({ state: 'hidden', timeout: 15_000 });
        const there = await ctx.page.evaluate<boolean>(
          `document.activeElement === document.getElementById('settings-panel-places').firstElementChild`,
        );
        if (!there)
          throw new Error(`focus is on "${await focused(ctx)}", not the section’s content`);
      },
    },
    {
      id: 'back',
      entry: 'ui',
      proves: ['health-old-read', 'health-back'],
      title: 'Back after 10 minutes: the old read’s words, then a new read at once',
      async run(ctx) {
        let i = await heartbeat(ctx, 60_000);
        await openHealth(ctx);
        const first = await line(ctx);
        if (!first.startsWith('Reminders on · checked')) throw new Error(`fresh read: "${first}"`);
        await i.release();
        i = await heartbeat(ctx, 0, { ahead: AWAY_MS, delayMs: 2_000 });
        await backAfter(ctx, AWAY_MS);
        await until('the line to age', async () => (await line(ctx)) !== first, 1_500);
        const old = await line(ctx);
        if (!OLD.test(old)) throw new Error(`old read: "${old}"`);
        await until('a read as the page comes back', async () => i.hits() > 0, 1_500);
        await until('the new read', async () => (await line(ctx)) !== old, 10_000);
        const now = await line(ctx);
        if (!now.startsWith('Reminders on · checked just now')) throw new Error(`back: "${now}"`);
        await i.release();
      },
    },
    {
      id: 'reads-fail',
      entry: 'ui',
      proves: ['health-reads-fail', 'retry-moved-on'],
      title: 'Back after 10 minutes and the read fails; Retry, then on to another field',
      async run(ctx) {
        let i = await heartbeat(ctx, 60_000);
        await openHealth(ctx);
        await i.release();
        i = await ctx.intercept('getPushStatus', { status: 400 });
        await backAfter(ctx, AWAY_MS);
        await ctx.ui.expectText(STALE, 15_000);
        const old = await line(ctx);
        if (!OLD.test(old)) throw new Error(`a failed read: "${old}"`);
        await ctx.shot('health-old-read');
        await i.release();
        // Held, so the error line is still there as focus leaves it.
        i = await heartbeat(ctx, 0, { ahead: AWAY_MS, delayMs: 1_500 });
        await retry(ctx).press('Enter');
        const field = ctx.page.getByRole('checkbox', { name: /^Timed deadlines/ }).first();
        await field.press('Shift'); // takes focus, changes nothing
        if (!(await ctx.page.getByText(STALE).first().isVisible()))
          throw new Error('the error line left before focus moved on');
        await ctx.page.getByText(STALE).first().waitFor({ state: 'hidden', timeout: 15_000 });
        const there = await ctx.page.evaluate<boolean>(
          `document.activeElement.matches('input[type=checkbox]')`,
        );
        if (!there) throw new Error(`focus was taken back to "${await focused(ctx)}"`);
        await i.release();
      },
    },
    {
      id: 'stopped',
      entry: 'ui',
      proves: ['health-stopped'],
      title: 'A read that finds the last run 6 minutes old',
      async run(ctx) {
        const i = await heartbeat(ctx, LIMIT_MS + 60_000);
        await openHealth(ctx);
        const got = await line(ctx);
        if (!got.startsWith('Reminders paused since ')) throw new Error(`stopped: "${got}"`);
        await ctx.shot('health-stopped');
        await i.release();
      },
    },
    {
      id: 'timer-tasks',
      entry: 'api',
      title: 'A place with a started errand; four parents, each with a done part and a started one',
      async run(ctx) {
        const { writes } = ctx.api;
        place = await writes.upsertPlace({ name: name(ctx, 'shop') });
        errand = await writes.createTask({ title: name(ctx, 'errand'), place: place.slug });
        await writes.transitionTask(errand.id, 'in_progress');
        untimed = await writes.createTask({ title: name(ctx, 'untimed'), place: place.slug });
        for (const which of ['list', 'editor', 'shop', 'open'] as const) {
          const parent = await writes.createTask({
            title: name(ctx, `${which} parent`),
            ...(which === 'shop' ? { place: place.slug } : {}),
          });
          parents[which] = parent;
          const part = async (what: string) => {
            const title = name(ctx, `${what} of ${which}`);
            const t = await writes.createTask({ title, estimateMin: 5, parentId: parent.id });
            await writes.transitionTask(t.id, 'in_progress');
            return t;
          };
          const finished = await part('done');
          await writes.setTaskActual(finished.id, 5);
          await writes.finishTask(finished.id, 'done');
          started[which] = await part('started');
        }
      },
    },
    {
      id: 'link-scroll',
      entry: 'ui',
      proves: ['places-link-scroll'],
      title:
        'The store’s link, its list made 30 long in the page alone and read 1.5 s after the places',
      async run(ctx) {
        const tasks = await ctx.api.reads.listTasks();
        const copies = Array.from({ length: 30 }, (_, i) => ({
          ...tasks.find((t) => t.id === errand.id)!,
          id: `${errand.id}-${i}`,
          title: `${errand.title} ${i}`,
        }));
        const i = await ctx.intercept('listTasks', {
          status: 200,
          body: [...tasks, ...copies],
          delayMs: 1_500,
        });
        try {
          await ctx.ui.goto(`/tasks?lens=places&place=${place.slug}`);
          await listOf(ctx).waitFor({ timeout: 15_000 });
          // Unscrolled, the page's header, title and lenses put it well below this.
          await until('the store’s list to reach the top of the screen', async () => {
            const box = await listOf(ctx).boundingBox();
            return !!box && Math.abs(box.y) < 40;
          });
        } finally {
          await i.release();
        }
      },
    },
    {
      id: 'errand',
      entry: 'ui',
      proves: ['errand-timer', 'errand-no-signal'],
      title:
        'No signal, then signal: check off an errand with no timer, then one with its timer running',
      run: (ctx) =>
        withTimer(ctx, errand, async (id) => {
          await ctx.ui.goto(`/tasks?lens=places&place=${place.slug}`);
          const check = (t: DevTask) =>
            listOf(ctx).getByRole('button', { name: `Check off ${t.title}`, exact: true });
          for (const [t, words] of [
            [untimed, 'Couldn’t check that off — try again.'],
            [errand, STOP_FAILED],
          ] as const) {
            const i = await ctx.intercept('listRunningSessions', { abort: true });
            try {
              await check(t).click();
              await ctx.ui.expectText(words, 15_000);
            } finally {
              await i.release();
            }
            if ((await statusOf(ctx, t)) === 'done') throw new Error(`${t.title} was checked off`);
            await check(t).click();
            await ctx.ui.expectText(`Checked off “${t.title}”.`, 15_000);
            await untilDone(ctx, t);
          }
          await expectStopped(ctx, errand, id);
        }),
    },
    {
      id: 'parent-places',
      entry: 'ui',
      proves: ['parent-timer-places'],
      title: 'Mark done on the parent’s row in Places',
      run: (ctx) =>
        leftover(ctx, 'shop', async () => {
          await ctx.ui.goto(`/tasks?lens=places&place=${place.slug}`);
          await listOf(ctx).getByRole('button', { name: 'Mark done', exact: true }).click();
        }),
    },
    {
      id: 'parent-list',
      entry: 'ui',
      proves: ['parent-timer-unread'],
      title: 'listRunningSessions refused from the page’s load on: Mark done says so, then works',
      run: (ctx) =>
        leftover(ctx, 'list', async () => {
          const i = await ctx.intercept('listRunningSessions', { status: 400 });
          try {
            await searched(ctx, parents.list, async () => {
              await markDone(ctx).click();
              await ctx.ui.expectText(STOP_FAILED, 15_000);
              await ctx.shot('parent-stop-failed');
              await i.release();
              if ((await statusOf(ctx, parents.list)) === 'done')
                throw new Error('the parent finished though its timer wasn’t stopped');
              await markDone(ctx).click();
              await untilDone(ctx, parents.list);
            });
          } finally {
            await i.release();
          }
        }),
    },
    {
      id: 'parent-editor',
      entry: 'ui',
      proves: ['parent-timer-editor'],
      title: 'Mark done in the parent’s editor',
      run: (ctx) =>
        leftover(ctx, 'editor', () =>
          searched(ctx, parents.editor, async () => {
            const { dialog, done } = await editorOf(ctx, parents.editor);
            await done.click();
            await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
          }),
        ),
    },
    {
      id: 'parent-refused',
      entry: 'ui',
      proves: ['parent-open-part'],
      title:
        'Mark done in the editor over a part still started, its timer running; both then dropped',
      async run(ctx) {
        const part = started.open;
        const parent = parents.open;
        const words = `${part.title} isn’t finished`;
        await withTimer(ctx, part, (id) =>
          searched(ctx, parent, async () => {
            const said = await ctx.api.writes.finishTask(parent.id, 'done').then(
              () => 'nothing: it finished',
              (e: unknown) => String(e),
            );
            if (!said.includes(words)) throw new Error(`the server’s refusal said ${said}`);
            // The page's own call reaches the server too; only its answer is sent from here, so the browser's line
            // for a real 400 doesn't fail every later scenario's console check.
            const i = await ctx.intercept('transitionTask', {
              status: 400,
              forward: true,
              body: { error: words },
            });
            try {
              const { done } = await editorOf(ctx, parent);
              await done.click();
              await ctx.ui.expectText(words, 15_000);
              if (!i.hits()) throw new Error('Mark done sent nothing');
            } finally {
              await i.release();
            }
            if ((await statusOf(ctx, parent)) === 'done') throw new Error('it finished');
            if (!(await timersOn(ctx, part)).some((s) => s.id === id))
              throw new Error('the refused Mark done stopped the open part’s timer');
          }),
        );
        for (const t of [part, parent]) await ctx.api.writes.finishTask(t.id, 'cancelled');
      },
    },
    {
      id: 'weekly-no-day',
      entry: 'ui',
      proves: ['weekly-no-day'],
      title: 'Recurring → New recurring task, Weekly with every day unpicked → Add series',
      async run(ctx) {
        const title = name(ctx, 'weekly no day');
        await ctx.ui.goto('/tasks?lens=recurring');
        await ctx.page.getByRole('button', { name: 'New recurring task' }).click();
        await ctx.page.getByLabel('Title').fill(title);
        await ctx.page.getByLabel('Repeats').selectOption({ label: 'Weekly (pick days)' });
        await ctx.page.getByLabel('Estimate (min)').fill('20');
        // Whatever days the form starts on (Mon, Wed, Fri today), each one is unpicked.
        for (const d of DOW) {
          const day = ctx.page.getByRole('button', { name: d, exact: true });
          if ((await day.getAttribute('aria-pressed')) === 'true') await day.click();
        }
        await ctx.page.getByRole('button', { name: 'Add series' }).click();
        await ctx.ui.expectText(NO_DAY, 15_000);
        await ctx.shot('weekly-no-day');
        const kept = {
          title: await ctx.page.getByLabel('Title').inputValue(),
          estimate: await ctx.page.getByLabel('Estimate (min)').inputValue(),
        };
        if (kept.title !== title || kept.estimate !== '20')
          throw new Error(`the draft reads ${JSON.stringify(kept)}`);
        // A second press, a moment later, still sends nothing.
        await ctx.page.getByRole('button', { name: 'Add series' }).click();
        await wait(1500);
        if ((await ctx.api.reads.listSeries()).some((x) => x.title === title))
          throw new Error('the series was saved with no day');
        // Three days from today's, so it has no occurrence today.
        const day = (appWeekday() + 3) % 7;
        await ctx.page.getByRole('button', { name: DOW[day], exact: true }).click();
        await ctx.page.getByText(NO_DAY).waitFor({ state: 'hidden', timeout: 5_000 });
        await ctx.page.getByRole('button', { name: 'Add series' }).click();
        await ctx.page.getByText(title, { exact: true }).waitFor({ timeout: 15_000 });
        const saved = (await ctx.api.reads.listSeries()).filter((x) => x.title === title);
        try {
          const rule = saved[0]?.rule;
          if (
            saved.length !== 1 ||
            rule?.kind !== 'weekly' ||
            (rule.daysOfWeek ?? []).join() !== String(day)
          )
            throw new Error(`saved as ${JSON.stringify(saved.map((x) => x.rule))}`);
        } finally {
          for (const s of saved) await ctx.api.writes.deleteSeries(s.id);
        }
      },
    },
    noConsoleErrors,
  ],
};
