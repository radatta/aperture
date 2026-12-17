// Small fixes a user meets in Settings: a keyboard Retry keeps its place on the card, and the reminder health
// line tells a page that hasn't checked lately from a poller that stopped. Reads only: the harness answers or
// fails getPushStatus and listPlaces itself, so nothing is written and the real poller's state doesn't matter.
// Order 379: after task-search-mcp (377), before fuel (380); it leaves no state for them.
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

const FAILED = 'Couldn’t load reminder status.';
const STALE = 'Couldn’t refresh reminder status.';
const NO_PLACES = 'Couldn’t load places.';
const LIMIT_MS = 5 * 60_000; // the app's PUSH_STALE_MS
const FOCUS_TEST = 'app/src/pages/Settings/retryFocus.test.tsx';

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
    noConsoleErrors,
  ],
};
