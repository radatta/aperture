// Small fixes a user meets. In Settings: a keyboard Retry keeps its place on the card, and the reminder health line
// tells a page that hasn't checked lately from a poller that stopped (the harness answers or fails getPushStatus and
// listPlaces itself, so nothing is written and the real poller's state doesn't matter). In Tasks: checking off an
// errand, or marking a parent done, stops a focus timer left running on it or on a dropped part. Those tasks and their
// place are made through the API, ledgered, and end done; a timer a failed step leaves is stopped with no credit.
// Order 379: after task-search-mcp (377) and silent-bugs (378), before fuel (380).
import type { DevPlace, DevTask } from '../api';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { expectStopped, statusOf, timersOn, withTimer } from './silent-bugs';

const FAILED = 'Couldn’t load reminder status.';
const STALE = 'Couldn’t refresh reminder status.';
const NO_PLACES = 'Couldn’t load places.';
const LIMIT_MS = 5 * 60_000; // the app's PUSH_STALE_MS
const FOCUS_TEST = 'app/src/pages/Settings/retryFocus.test.tsx';
const STOP_FAILED = 'Couldn’t stop its timer — try again.';
const TASKS = 'app/src/modules/tasks/';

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
type Parent = 'list' | 'editor' | 'shop';
// All set by `timer-tasks`.
let place: DevPlace;
let errand: DevTask;
const parents = {} as Record<Parent, DevTask>;
const dropped = {} as Record<Parent, DevTask>; // the part each parent's step drops while its timer runs

// A timer is running on one of the parent's parts as that part is dropped; `finish` then marks the parent done.
async function leftover(ctx: Ctx, which: Parent, finish: () => Promise<void>) {
  const part = dropped[which];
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
async function search(ctx: Ctx, text: string) {
  await ctx.ui.goto('/tasks?lens=backlog');
  await ctx.page.getByLabel('Search tasks', { exact: true }).fill(text);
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
      what: 'Mark done refused over an open part leaves that part’s timer running',
      offDev: {
        file: `${TASKS}finishParent.test.tsx`,
        test: 'refused over an open part, it leaves that part’s timer running',
        why: 'same path as parent-timer-editor (proven on dev): the same press, with the open part left out of what is stopped',
      },
    },
    {
      id: 'places-link-scroll',
      entry: 'ui',
      kind: 'edge',
      what: 'A link to one store scrolls to its list when the places load before the tasks',
      offDev: {
        file: `${TASKS}PlacesLens.test.tsx`,
        test: 'scrolls to the linked list when the places load before the tasks',
        why: 'a failure dev can’t produce: a scroll shows only when the lists are longer than the screen, and the test user’s aren’t',
      },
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
      title:
        'A place with a started errand; three parents, each with a done part and a started one',
      async run(ctx) {
        const { writes } = ctx.api;
        place = await writes.upsertPlace({ name: name(ctx, 'shop') });
        errand = await writes.createTask({ title: name(ctx, 'errand'), place: place.slug });
        await writes.transitionTask(errand.id, 'in_progress');
        for (const which of ['list', 'editor', 'shop'] as const) {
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
          dropped[which] = await part('dropped');
        }
      },
    },
    {
      id: 'errand',
      entry: 'ui',
      proves: ['errand-timer'],
      title: 'Check off the errand while its timer runs',
      run: (ctx) =>
        withTimer(ctx, errand, async (id) => {
          await ctx.ui.goto(`/tasks?lens=places&place=${place.slug}`);
          await listOf(ctx)
            .getByRole('button', { name: `Check off ${errand.title}`, exact: true })
            .click();
          await ctx.ui.expectText(`Checked off “${errand.title}”.`, 15_000);
          await untilDone(ctx, errand);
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
            await search(ctx, parents.list.title);
            await markDone(ctx).click();
            await ctx.ui.expectText(STOP_FAILED, 15_000);
            await ctx.shot('parent-stop-failed');
          } finally {
            await i.release();
          }
          if ((await statusOf(ctx, parents.list)) === 'done')
            throw new Error('the parent finished though its timer wasn’t stopped');
          await markDone(ctx).click();
        }),
    },
    {
      id: 'parent-editor',
      entry: 'ui',
      proves: ['parent-timer-editor'],
      title: 'Mark done in the parent’s editor',
      async run(ctx) {
        const { title } = parents.editor;
        try {
          await leftover(ctx, 'editor', async () => {
            await search(ctx, title);
            await ctx.page.getByRole('button', { name: title, exact: true }).click();
            const dialog = ctx.page.getByRole('dialog', { name: `Task: ${title}` });
            await dialog.getByRole('button', { name: 'Mark done', exact: true }).click();
            await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
          });
        } finally {
          await search(ctx, ''); // the search is kept: leave it clear for the next scenario
        }
      },
    },
    noConsoleErrors,
  ],
};
