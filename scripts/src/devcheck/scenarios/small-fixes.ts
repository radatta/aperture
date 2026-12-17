// Small fixes a user meets in Settings: a keyboard Retry keeps its place on the card, and the reminder health
// line tells a page that hasn't checked lately from a poller that stopped. Reads only: the harness answers or
// fails getPushStatus itself, so nothing is written and the real poller's state doesn't matter. Order 379: after
// task-search-mcp (377), before fuel (380); it leaves no state for them.
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

const FAILED = 'Couldn’t load reminder status.';
const LIMIT_MS = 5 * 60_000; // the app's PUSH_STALE_MS
const FOCUS_TEST = 'app/src/pages/Settings/retryFocus.test.tsx';
const HEALTH_TEST = 'app/src/pages/Settings/NotificationsSection.test.tsx';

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

// Settings › Notifications with a heartbeat this old in its one good read; every other field is the real one.
async function openWithHeartbeat(ctx: Ctx, ageMs: number) {
  const real = await ctx.api.reads.getPushStatus();
  const poller = { ...real.poller, lastRunAt: Date.now() - ageMs, lastError: null };
  const i = await ctx.intercept('getPushStatus', {
    status: 200,
    body: { ...real, configured: true, poller },
  });
  await ctx.ui.openSettings('notifications');
  await health(ctx).waitFor({ timeout: 15_000 });
  return i;
}

export const smallFixes: Scenario = {
  id: 'small-fixes',
  title: 'Retry keeps keyboard focus on its Settings card; an old health read is not “paused”',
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
      offDev: {
        file: FOCUS_TEST,
        test: 'never takes focus back from a field the user moved to while it retried',
        why: 'same path as retry-focus (proven on dev): the same error line leaving, with focus already elsewhere',
      },
    },
    {
      id: 'retry-no-card',
      entry: 'ui',
      kind: 'edge',
      what: 'An error line that isn’t in a card: focus goes to the section’s content',
      offDev: {
        file: FOCUS_TEST,
        test: 'a list that isn’t in a card: focus goes to the section’s content',
        why: 'same path as retry-focus (proven on dev): the same hand-back, with no card to go to',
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
      offDev: {
        file: HEALTH_TEST,
        test: 'back after 10 minutes in the background: never "paused", and it reads again at once',
        why: 'same path as health-old-read (proven on dev): the same line on the same event, here old enough to read again; on dev it would add minutes to every full run',
      },
    },
    {
      id: 'health-reads-fail',
      entry: 'ui',
      kind: 'edge',
      what: 'Reads failing for 6 minutes: “Couldn’t refresh reminder status.”, never “paused”',
      offDev: {
        file: HEALTH_TEST,
        test: 'reads failing for 6 minutes: says it couldn’t refresh, never "paused"',
        why: 'same path as health-old-read (proven on dev): the same old read, with the failed-read line beside it; on dev it would add minutes to every full run',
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
      id: 'old-read',
      entry: 'ui',
      proves: ['health-old-read'],
      title: 'A read 10 seconds short of the limit, then the limit passes',
      async run(ctx) {
        const asked = Date.now();
        const i = await openWithHeartbeat(ctx, LIMIT_MS - 10_000);
        const first = await line(ctx);
        if (!first.startsWith('Reminders on · checked')) throw new Error(`fresh read: "${first}"`);
        await wait(Math.max(0, asked + 11_000 - Date.now()));
        // The app re-reads its clock each minute, or as the page comes back: this is the second, without the wait.
        await ctx.page.evaluate(
          `document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))`,
        );
        await until('the line to age', async () => (await line(ctx)) !== first, 5_000);
        const old = await line(ctx);
        if (!/^Reminders were on at .* · not checked since/.test(old))
          throw new Error(`old read: "${old}"`);
        await ctx.shot('health-old-read');
        await i.release();
      },
    },
    {
      id: 'stopped',
      entry: 'ui',
      proves: ['health-stopped'],
      title: 'A read that finds the last run 6 minutes old',
      async run(ctx) {
        const i = await openWithHeartbeat(ctx, LIMIT_MS + 60_000);
        const got = await line(ctx);
        if (!got.startsWith('Reminders paused since ')) throw new Error(`stopped: "${got}"`);
        await ctx.shot('health-stopped');
        await i.release();
      },
    },
    noConsoleErrors,
  ],
};
