// Nothing typed is lost or undone without saying so (docs/product/CONVENTIONS.md → Fields that save on blur), and
// Backlog or Done never leaves a focus timer running (docs/areas/tasks/lenses.md D8). "Another device" is this
// harness's API changing a value behind the open page; a failed save is the harness dropping the request. The test
// user's settings and day row are singletons, nothing to ledger: each step puts back what it found in its `finally`.
// One category is made through the API and one through the page's Add, both ledgered. A timer a step started is stopped
// with no credit if the step fails, and the last step deletes the tasks. Order 378: after the timer scenarios, which
// count the running timers, and after flux-history, though the Flux step passes the disclaimer itself.
import type { DevCategory, DevSettings, DevTask } from '../api';
import type { PwLocator, PwRequest } from '../pw-types';
import {
  datesFor,
  noConsoleErrors,
  settingsHeader,
  type Ctx,
  type Scenario,
  type SettingsSectionId,
} from '../scenario';

const name = (ctx: Ctx, what: string) => `devcheck-sb ${ctx.nonce} ${what}`;
const made: Record<string, DevTask> = {}; // set by `tasks`
let cat: DevCategory; // set by `rename`

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => Promise<boolean> | boolean, timeoutMs = 15_000) {
  for (const end = Date.now() + timeoutMs; !(await ok()); await wait(250))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

const settingsNow = (ctx: Ctx) => ctx.api.reads.getSettings();
async function today(ctx: Ctx) {
  const { dayStartHour } = await settingsNow(ctx);
  return datesFor(new Date(Date.now() - dayStartHour * 3_600_000)).today;
}

const field = (ctx: Ctx, label: string) => ctx.page.getByLabel(label, { exact: true });
const alert = (ctx: Ctx, text: string | RegExp) =>
  ctx.page.locator('[role="alert"]').filter({ hasText: text }).first();
const shows = async (box: PwLocator, value: string, where: string) => {
  await box.waitFor({ state: 'visible', timeout: 15_000 });
  await until(`${where} to show “${value}”`, async () => (await box.inputValue()) === value);
};
const keeps = async (box: PwLocator, value: string, where: string) => {
  const got = await box.inputValue();
  if (got !== value) throw new Error(`${where}: the field shows “${got}”, not “${value}”`);
};
const inAndOut = async (box: PwLocator) => {
  await box.click();
  await box.press('Tab');
};

// The page's calls to one /api method while `act` runs, plus the second a save takes to go out.
async function calls(ctx: Ctx, method: string, act: () => Promise<void>): Promise<number> {
  let n = 0;
  const seen = (r: PwRequest) => {
    if (new URL(r.url()).pathname === `/api/${method}`) n++;
  };
  ctx.page.on('request', seen);
  try {
    await act();
    await wait(1_000);
  } finally {
    ctx.page.off('request', seen);
  }
  return n;
}
async function expectCalls(ctx: Ctx, method: string, want: number, act: () => Promise<void>) {
  const n = await calls(ctx, method, act);
  if (n !== want) throw new Error(`${method} went out ${n} times, not ${want}`);
}

// Runs with the test user's own settings put back after, whatever the step did to them.
async function borrowing(
  ctx: Ctx,
  keys: ('pomodoroBreakMin' | 'theme' | 'financeBudgetCents' | 'financePaymentDay')[],
  run: (prior: DevSettings) => Promise<void>,
) {
  const prior = await settingsNow(ctx);
  try {
    await run(prior);
  } finally {
    await ctx.api.writes.updateSettings(Object.fromEntries(keys.map((k) => [k, prior[k]])));
  }
}

// The browser's own offline flag and event; the dropped request itself is an intercept.
const network = (ctx: Ctx, on: boolean) =>
  ctx.page.evaluate<null>(`(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => ${on} });
    window.dispatchEvent(new Event('${on ? 'online' : 'offline'}'));
    return null;
  })()`);

const headerText = async (ctx: Ctx, id: SettingsSectionId) =>
  (await settingsHeader(ctx.page, id).textContent()) ?? '';

export const statusOf = async (ctx: Ctx, t: DevTask) => (await ctx.api.reads.getTask(t.id))?.status;
export const timersOn = async (ctx: Ctx, t: DevTask) =>
  (await ctx.api.reads.listRunningSessions()).filter((s) => s.taskId === t.id);

// A timer another device started: the open page has not heard of it. Stopped with no credit if `run` leaves it.
export async function withTimer(ctx: Ctx, t: DevTask, run: (sessionId: string) => Promise<void>) {
  const session = await ctx.api.writes.startSession(t.id, await today(ctx));
  try {
    await run(session.id);
  } finally {
    for (const s of await timersOn(ctx, t))
      await ctx.api.writes.stopSession(s.id, 'completed', { capMin: 0 });
  }
}
export async function expectStopped(ctx: Ctx, t: DevTask, sessionId: string) {
  await until('the timer to stop', async () => !(await timersOn(ctx, t)).length);
  await until('its session to read completed', async () =>
    (await ctx.api.reads.listSessionsForDay(await today(ctx))).some(
      (s) => s.id === sessionId && s.status === 'completed',
    ),
  );
}

async function openNight(ctx: Ctx) {
  await ctx.ui.goto('/');
  await ctx.page.getByRole('button', { name: 'Night', exact: true }).click();
  await ctx.ui.expectText('Still open — when?', 15_000);
}
const nightRow = (ctx: Ctx, t: DevTask) => ctx.page.getByRole('group', { name: t.title });
const backlogButton = (ctx: Ctx, t: DevTask) =>
  nightRow(ctx, t).getByRole('button', { name: 'Backlog', exact: true });

const HOOK = 'app/src/lib/useFieldSave.test.tsx';
const UPDATE_BAR = 'app/src/modules/update/UpdateBar.test.tsx';
const FLUX = 'app/src/pages/Flux/ExerciseView.test.tsx';
const SETTINGS_HOOK = 'app/src/data/hooks/useSettings.test.tsx';
const SETTINGS = 'app/src/pages/Settings/Settings.test.tsx';
const PROVIDER = 'app/src/modules/pomodoro/PomodoroProvider.test.tsx';

export const silentBugs: Scenario = {
  id: 'silent-bugs',
  title: 'A field never loses or undoes a save silently; Backlog and Done always stop the timer',
  order: 378,
  tiers: ['full'],
  rows: [
    {
      id: 'untouched-keeps-newer',
      entry: 'ui',
      kind: 'nominal',
      what: 'Break changed on another device, then clicked in and out here → nothing is saved, the newer value stays and shows after a reload',
    },
    {
      id: 'typed-saves',
      entry: 'ui',
      kind: 'nominal',
      what: 'A typed Break saves on leaving the field and survives a reload',
    },
    {
      id: 'failed-save',
      entry: 'ui',
      kind: 'edge',
      what: 'A Break save that fails → an alert at the field, the text kept, “Not saved” in the closed header; Enter saves it and the alert goes',
    },
    {
      id: 'offline-save',
      entry: 'ui',
      kind: 'edge',
      what: 'Offline, a typed Break is tried at once and says it isn’t saved; back online it saves by itself',
    },
    {
      id: 'offline-left',
      entry: 'ui',
      kind: 'edge',
      what: 'Offline, a typed Break, then another page opened → back online it still saves, with no visit to Settings',
    },
    {
      id: 'collapse-writes',
      entry: 'ui',
      kind: 'edge',
      what: 'Collapsing Preferences with the cursor in an untouched field saves nothing; with a typed one, once',
    },
    {
      id: 'rename-keeps-newer',
      entry: 'ui',
      kind: 'edge',
      what: 'A category renamed on another device, then its name clicked in and out here → the newer name stays',
    },
    {
      id: 'add-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'Adding a category fails → it says so and keeps the typed name; Add again makes it',
    },
    {
      id: 'finances-follow',
      entry: 'ui',
      kind: 'edge',
      what: 'Budget and Card payment day follow a newer stored value, save nothing untouched, and still say why a bad value isn’t saved',
    },
    {
      id: 'choice-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'A Theme change that fails says so; Break keeps its value',
    },
    {
      id: 'google-error',
      entry: 'ui',
      kind: 'edge',
      what: 'Back from Google with an error → Calendar is open and says it didn’t connect, its closed header too; a good return says nothing',
    },
    {
      id: 'connect-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'Connect Google Calendar when the server can’t be reached says so',
    },
    {
      id: 'disconnect-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'A Disconnect that fails says so',
      offDev: {
        file: SETTINGS,
        test: 'a failed choice, Add, flip, delete or Google action each says so',
        why: 'the dev test user has no Google account, so there is no Disconnect to press',
      },
    },
    {
      id: 'two-calendars',
      entry: 'ui',
      kind: 'edge',
      what: 'Two calendars ticked one after the other are both kept',
      offDev: {
        file: SETTINGS,
        test: 'two calendars ticked before the first save returns are both kept',
        why: 'the dev test user has no Google account, so there are no calendars to tick',
      },
    },
    {
      id: 'capacity-untouched',
      entry: 'ui',
      kind: 'nominal',
      what: 'Today’s hours set on another device, then clicked in and out here → still set',
    },
    {
      id: 'capacity-typed',
      entry: 'ui',
      kind: 'nominal',
      what: 'Today’s hours typed then Enter → saved; emptied → cleared',
    },
    {
      id: 'intent-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'A Day intent save that fails → an alert and the text kept; Try again from the keyboard saves it, and the focus goes back to the line',
    },
    {
      id: 'flux-sets-fail',
      entry: 'ui',
      kind: 'edge',
      what: 'Starting Flux with a changed number of sets that can’t be saved says so',
    },
    {
      id: 'backlog-stops',
      entry: 'ui',
      kind: 'nominal',
      what: 'Night Backlog on a task whose timer another device started → the timer stops, the task is in the backlog',
    },
    {
      id: 'backlog-check-fails',
      entry: 'ui',
      kind: 'edge',
      what: 'Night Backlog when running timers can’t be read → the row says so, the task and timer stay; again → both done',
    },
    {
      id: 'done-stops',
      entry: 'ui',
      kind: 'nominal',
      what: 'Mark done on a task whose timer another device started → the timer stops, the typed actual stands',
    },
    {
      id: 'split-stops',
      entry: 'ui',
      kind: 'edge',
      what: 'A done Split stops a timer the page never heard of',
      offDev: {
        file: 'app/src/modules/tasks/editor/TaskEditor.test.tsx',
        test: 'split stops a timer the page had not adopted',
        why: 'same path as done-stops (proven on dev): both go through the timer engine’s one stopWork',
      },
    },
    {
      id: 'backlog-early',
      entry: 'ui',
      kind: 'edge',
      what: 'Backlog pressed before the page has read the running timers still stops it',
      offDev: {
        file: 'app/src/pages/Home/Night.test.tsx',
        test: 'Backlog pressed before the running-sessions read lands still stops the timer',
        why: 'same path as backlog-stops (proven on dev); the press has to beat the page’s own read, which only a held promise orders',
      },
    },
    {
      id: 'paused-timer',
      entry: 'ui',
      kind: 'edge',
      what: 'A timer paused here for minutes stops with nothing added',
      offDev: {
        file: PROVIDER,
        test: 'stopWork stops a long-paused timer with nothing added',
        why: 'needs a heartbeat over 90 s old; the wait on dev proves no more than the test’s aged row',
      },
    },
    {
      id: 'stale-timer',
      entry: 'ui',
      kind: 'edge',
      what: 'A timer left behind long ago is not stopped by Backlog; its own prompt asks about it',
      offDev: {
        file: PROVIDER,
        test: 'stopWork leaves a stale session to its prompt',
        why: 'dev can’t age a heartbeat',
      },
    },
    {
      id: 'late-response',
      entry: 'ui',
      kind: 'edge',
      what: 'A slow save’s answer never replaces newer text',
      offDev: {
        file: HOOK,
        test: 'a late response never replaces newer text',
        why: 'needs two responses in a set order',
      },
    },
    {
      id: 'reconnect-newer',
      entry: 'ui',
      kind: 'edge',
      what: 'Offline, a typed Break; another device changes it → back online nothing is saved, the text stays and it says why',
    },
    {
      id: 'reconnect-race',
      entry: 'ui',
      kind: 'edge',
      what: 'Another save landing while a reconnect reads the row fresh never lets old text over a newer value',
      offDev: {
        file: SETTINGS,
        test: 'back online, a save landing during the fresh read can’t send kept text over a newer value',
        why: 'needs two responses in a set order',
      },
    },
    {
      id: 'rename-race',
      entry: 'ui',
      kind: 'edge',
      what: 'The same for a category’s name, with another category’s save landing',
      offDev: {
        file: SETTINGS,
        test: 'a category change landing during the rename’s fresh read doesn’t send the old name over a newer one',
        why: 'needs two responses in a set order',
      },
    },
    {
      id: 'disconnect-turn',
      entry: 'ui',
      kind: 'edge',
      what: 'A calendar ticked right after Disconnect doesn’t bring the removed account’s calendars back',
      offDev: {
        file: SETTINGS_HOOK,
        test: 'Disconnect waits its turn, and a calendar ticked meanwhile doesn’t bring the removed account’s calendars back',
        why: 'dev’s test user has no Google account',
      },
    },
    {
      id: 'flux-sets-both',
      entry: 'ui',
      kind: 'edge',
      what: 'Two exercises’ changed set counts saved back to back are both kept',
      offDev: {
        file: FLUX,
        test: 'two exercises’ counts saved back to back are both kept',
        why: 'needs two responses in a set order',
      },
    },
    {
      id: 'half-number-left',
      entry: 'ui',
      kind: 'edge',
      what: 'Half a number left in Hours, then another page and back → the stored hours show, and a click in and out keeps them',
    },
    {
      id: 'half-number-says',
      entry: 'ui',
      kind: 'edge',
      what: 'Half a number in an empty Hours box → leaving it says why; a preset tapped over it saves',
    },
    {
      id: 'update-asks-kept',
      entry: 'ui',
      kind: 'edge',
      what: 'Update now, with a failed save on a page since closed → it asks first, with no Show me',
      offDev: {
        file: UPDATE_BAR,
        test: 'asks over a save kept for a closed page, with no Show me; Update anyway reloads',
        why: 'needs a second build and a failed save in one run',
      },
    },
    {
      id: 'update-asks-back',
      entry: 'ui',
      kind: 'edge',
      what: 'Update now, back on the field whose save failed → it asks first; Show me goes to Try again',
      offDev: {
        file: UPDATE_BAR,
        test: 'asks over a kept save put back in its field; Show me goes to its Try again',
        why: 'needs a second build and a failed save in one run',
      },
    },
    {
      id: 'reconnect-next-day',
      entry: 'ui',
      kind: 'edge',
      what: 'Text typed for one day is never saved to the next by itself',
      offDev: {
        file: HOOK,
        test: 'a reconnect never saves one day’s text on the next',
        why: 'dev can’t roll the day over',
      },
    },
    {
      id: 'one-queue',
      entry: 'ui',
      kind: 'edge',
      what: 'Two settings saved at once both land',
      offDev: {
        file: SETTINGS_HOOK,
        test: 'every settings save goes through one queue',
        why: 'needs two responses in a set order',
      },
    },
  ],
  steps: [
    {
      id: 'untouched',
      entry: 'ui',
      proves: ['untouched-keeps-newer', 'typed-saves'],
      title: 'Break set by the API behind the page; in and out → no save, it stays; typed → saved',
      async run(ctx) {
        await borrowing(ctx, ['pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          const box = field(ctx, 'Break (min)');
          await shows(box, String(prior.pomodoroBreakMin), 'Break');
          const newer = prior.pomodoroBreakMin === 11 ? 12 : 11;
          await ctx.api.writes.updateSettings({ pomodoroBreakMin: newer });
          await expectCalls(ctx, 'updateSettings', 0, () => inAndOut(box));
          if ((await settingsNow(ctx)).pomodoroBreakMin !== newer)
            throw new Error('the older value was saved over the newer one');
          await ctx.ui.openSettings('preferences');
          await shows(box, String(newer), 'Break after a reload');

          await box.fill('14');
          await box.press('Tab');
          await until(
            'Break 14 on the server',
            async () => (await settingsNow(ctx)).pomodoroBreakMin === 14,
          );
          await ctx.ui.openSettings('preferences');
          await shows(box, '14', 'Break after a second reload');
        });
      },
    },
    {
      id: 'failed-save',
      entry: 'ui',
      proves: ['failed-save'],
      title:
        'updateSettings dropped: the alert, the text, the closed header; released, Enter saves',
      async run(ctx) {
        await borrowing(ctx, ['pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          const box = field(ctx, 'Break (min)');
          await shows(box, String(prior.pomodoroBreakMin), 'Break');
          const header = settingsHeader(ctx.page, 'preferences');
          const drop = await ctx.intercept('updateSettings', { abort: true });
          try {
            await box.fill('17');
            await box.press('Tab');
            await alert(ctx, 'Not saved').waitFor({ timeout: 15_000 });
            if (!drop.hits()) throw new Error('no save was tried');
            await keeps(box, '17', 'after the failure');
            await ctx.shot('save-failed');
            await header.click();
            await until('“Not saved” in the closed header', async () =>
              /Not saved/.test(await headerText(ctx, 'preferences')),
            );
            await ctx.shot('save-failed-closed');
            await header.click();
          } finally {
            await drop.release();
          }
          await box.press('Enter');
          await alert(ctx, 'Not saved').waitFor({ state: 'hidden', timeout: 15_000 });
          await until(
            'Break 17 on the server',
            async () => (await settingsNow(ctx)).pomodoroBreakMin === 17,
          );
          if (/Not saved/.test(await headerText(ctx, 'preferences')))
            throw new Error('the header still says Not saved');
        });
      },
    },
    {
      id: 'offline',
      entry: 'ui',
      proves: ['offline-save', 'offline-left'],
      title:
        'Offline: the save is tried and said; back online it goes by itself, from another page too',
      async run(ctx) {
        await borrowing(ctx, ['pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          const box = field(ctx, 'Break (min)');
          await shows(box, String(prior.pomodoroBreakMin), 'Break');
          const drop = await ctx.intercept('updateSettings', { abort: true });
          try {
            await network(ctx, false);
            await box.fill('19');
            await box.press('Tab');
            await alert(ctx, 'you’re offline').waitFor({ timeout: 15_000 });
            if (!drop.hits()) throw new Error('no save was tried');
            await keeps(box, '19', 'offline');
            await ctx.shot('save-offline');
          } finally {
            await drop.release();
            await network(ctx, true);
          }
          await until(
            'Break 19 on the server with no tap',
            async () => (await settingsNow(ctx)).pomodoroBreakMin === 19,
          );
          await alert(ctx, 'Not saved').waitFor({ state: 'hidden', timeout: 15_000 });

          const again = await ctx.intercept('updateSettings', { abort: true });
          try {
            await network(ctx, false);
            await box.fill('18');
            await box.press('Tab');
            await alert(ctx, 'you’re offline').waitFor({ timeout: 15_000 });
            // A tap on the app's own link: a goto would reload the page and drop the text.
            await ctx.page.getByRole('link', { name: 'Tasks', exact: true }).first().click();
            await box.waitFor({ state: 'hidden', timeout: 15_000 });
          } finally {
            await again.release();
            await network(ctx, true);
          }
          await until(
            'Break 18 on the server from another page',
            async () => (await settingsNow(ctx)).pomodoroBreakMin === 18,
          );
        });
      },
    },
    {
      id: 'reconnect-newer',
      entry: 'ui',
      proves: ['reconnect-newer'],
      title: 'Offline, 16 typed; the API sets another Break; back online → no save, 16 kept, said',
      async run(ctx) {
        await borrowing(ctx, ['pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          const box = field(ctx, 'Break (min)');
          await shows(box, String(prior.pomodoroBreakMin), 'Break');
          const newer = prior.pomodoroBreakMin === 26 ? 27 : 26;
          const drop = await ctx.intercept('updateSettings', { abort: true });
          try {
            await network(ctx, false);
            await box.fill('16');
            await box.press('Tab');
            await alert(ctx, 'you’re offline').waitFor({ timeout: 15_000 });
            await ctx.api.writes.updateSettings({ pomodoroBreakMin: newer });
          } finally {
            await drop.release();
          }
          await expectCalls(ctx, 'updateSettings', 0, async () => {
            await network(ctx, true);
            await alert(ctx, 'changed somewhere else').waitFor({ timeout: 15_000 });
          });
          await keeps(box, '16', 'back online over a newer value');
          await ctx.shot('reconnect-newer');
          if ((await settingsNow(ctx)).pomodoroBreakMin !== newer)
            throw new Error('the typed value was saved over the newer one');
        });
      },
    },
    {
      id: 'collapse',
      entry: 'ui',
      proves: ['collapse-writes'],
      title: 'Collapse with the cursor in Break: untouched no save, typed one',
      async run(ctx) {
        await borrowing(ctx, ['pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          const box = field(ctx, 'Break (min)');
          const header = settingsHeader(ctx.page, 'preferences');
          await shows(box, String(prior.pomodoroBreakMin), 'Break');
          await box.click();
          await expectCalls(ctx, 'updateSettings', 0, () => header.click());
          await header.click();
          const next = prior.pomodoroBreakMin === 21 ? 22 : 21;
          await box.fill(String(next));
          await expectCalls(ctx, 'updateSettings', 1, () => header.click());
          await until(
            'the typed Break on the server',
            async () => (await settingsNow(ctx)).pomodoroBreakMin === next,
          );
        });
      },
    },
    {
      id: 'choice',
      entry: 'ui',
      proves: ['choice-fails'],
      title: 'Theme with updateSettings dropped: the section says so, Break unchanged',
      async run(ctx) {
        await borrowing(ctx, ['theme', 'pomodoroBreakMin'], async (prior) => {
          await ctx.ui.openSettings('preferences');
          await shows(field(ctx, 'Break (min)'), String(prior.pomodoroBreakMin), 'Break');
          const drop = await ctx.intercept('updateSettings', { abort: true });
          try {
            // Its label wraps the menu, so the label's text holds the options too: no exact match.
            const theme = ctx.page
              .locator('label')
              .filter({ hasText: /^Theme/ })
              .locator('select');
            await theme.selectOption({ label: prior.theme === 'light' ? 'Dark' : 'Light' });
            await alert(ctx, 'Couldn’t save that').waitFor({ timeout: 15_000 });
          } finally {
            await drop.release();
          }
          const now = await settingsNow(ctx);
          if (now.theme !== prior.theme || now.pomodoroBreakMin !== prior.pomodoroBreakMin)
            throw new Error('a setting changed though the save failed');
          await keeps(field(ctx, 'Break (min)'), String(prior.pomodoroBreakMin), 'Break');
        });
      },
    },
    {
      id: 'finances',
      entry: 'ui',
      proves: ['finances-follow'],
      title: 'Budget and payment day set by the API; the page re-reads; in and out → no save',
      async run(ctx) {
        const keys = ['pomodoroBreakMin', 'financeBudgetCents', 'financePaymentDay'] as const;
        await borrowing(ctx, [...keys], async (prior) => {
          await ctx.ui.openSettings('preferences');
          await ctx.ui.openSettings('finances'); // both open: each section's state is kept
          const budget = field(ctx, 'Budget per period ($)');
          const day = field(ctx, 'Card payment day');
          await shows(budget, (prior.financeBudgetCents / 100).toFixed(2), 'Budget');
          const cents = prior.financeBudgetCents === 12_300 ? 12_400 : 12_300;
          const payday = prior.financePaymentDay === 9 ? 10 : 9;
          await ctx.api.writes.updateSettings({
            financeBudgetCents: cents,
            financePaymentDay: payday,
          });
          // Another field's save brings the page the whole row, these two included.
          const box = field(ctx, 'Break (min)');
          await box.fill(prior.pomodoroBreakMin === 23 ? '24' : '23');
          await box.press('Enter');
          await shows(budget, (cents / 100).toFixed(2), 'Budget after the re-read');
          await shows(day, String(payday), 'Card payment day after the re-read');
          await expectCalls(ctx, 'updateSettings', 0, async () => {
            await inAndOut(budget);
            await inAndOut(day);
            await budget.fill('abc');
            await budget.press('Tab');
          });
          await alert(ctx, 'Enter a dollar amount').waitFor({ timeout: 5_000 });
          await keeps(budget, 'abc', 'a bad budget');
          const now = await settingsNow(ctx);
          if (now.financeBudgetCents !== cents || now.financePaymentDay !== payday)
            throw new Error('an untouched finance field wrote over the newer value');
          await ctx.shot('finances-bad-value');
        });
      },
    },
    {
      id: 'rename',
      entry: 'ui',
      proves: ['rename-keeps-newer', 'add-fails'],
      title:
        'Add fails, says so, then works; a rename by the API stays through a click in and out of the name',
      async run(ctx) {
        cat = await ctx.api.writes.upsertCategory({ label: name(ctx, 'old'), isWork: false });
        await ctx.ui.openSettings('categories');
        await field(ctx, `Rename ${cat.label}`).waitFor({ timeout: 15_000 });
        const newer = name(ctx, 'newer');
        await ctx.api.writes.upsertCategory({ id: cat.id, label: newer, isWork: false });

        const added = name(ctx, 'added');
        const box = field(ctx, 'New category');
        const add = ctx.page.getByRole('button', { name: 'Add', exact: true });
        await box.fill(added);
        const drop = await ctx.intercept('upsertCategory', { abort: true });
        try {
          await add.click();
          await alert(ctx, 'Couldn’t add that category').waitFor({ timeout: 15_000 });
          await keeps(box, added, 'a failed Add');
          await ctx.shot('add-failed');
        } finally {
          await drop.release();
        }
        await add.click();
        await field(ctx, `Rename ${added}`).waitFor({ timeout: 15_000 });
        await shows(box, '', 'New category after the Add');

        // The Add re-read the list, so the first one shows its newer name now.
        const rename = field(ctx, `Rename ${newer}`);
        await shows(rename, newer, 'the renamed category');
        await expectCalls(ctx, 'upsertCategory', 0, () => inAndOut(rename));
        const now = (await ctx.api.reads.listCategories()).find((c) => c.id === cat.id);
        if (now?.label !== newer) throw new Error(`the name went back to “${now?.label}”`);
      },
    },
    {
      id: 'google',
      entry: 'ui',
      proves: ['google-error', 'connect-fails'],
      title:
        '?google=error says so, open and closed; ?google=connected doesn’t; a failed Connect does',
      async run(ctx) {
        const line = alert(ctx, 'Google didn’t connect');
        const header = settingsHeader(ctx.page, 'calendar');
        await ctx.ui.goto('/settings?google=error');
        await line.waitFor({ state: 'visible', timeout: 15_000 });
        await ctx.shot('google-error');
        await header.click();
        await until('the closed Calendar header to say it', async () =>
          /Not saved/.test(await headerText(ctx, 'calendar')),
        );

        await ctx.ui.goto('/settings?google=connected');
        const connect = ctx.page.getByRole('button', {
          name: /^(Connect Google Calendar|Add another account)$/,
        });
        await connect.waitFor({ state: 'visible', timeout: 15_000 });
        if (await line.isVisible()) throw new Error('a good return shows the error');
        const drop = await ctx.intercept('googleConnectUrl', { abort: true });
        try {
          await connect.click();
          await alert(ctx, 'Couldn’t reach Google').waitFor({ timeout: 15_000 });
        } finally {
          await drop.release();
        }
      },
    },
    {
      id: 'day',
      entry: 'ui',
      proves: [
        'capacity-untouched',
        'capacity-typed',
        'half-number-left',
        'half-number-says',
        'intent-fails',
      ],
      title: 'Hours set by the API stay; typed, then emptied; a Day intent that fails, then saves',
      async run(ctx) {
        const date = await today(ctx);
        const prior = await ctx.api.reads.getDay(date);
        const hours = async () => (await ctx.api.reads.getDay(date)).capacityHours;
        try {
          await ctx.api.writes.setDayCapacity(date, null);
          await ctx.ui.goto('/tasks');
          const box = field(ctx, 'Hours available today');
          await shows(box, '', 'Hours');
          await ctx.api.writes.setDayCapacity(date, 5.5);
          await expectCalls(ctx, 'setDayCapacity', 0, () => inAndOut(box));
          if ((await hours()) !== 5.5) throw new Error('the hours set elsewhere were cleared');

          await box.fill('3.5');
          await box.press('Enter');
          await until('3.5 hours on the server', async () => (await hours()) === 3.5);

          // "-" reads as '' from a number box, as an emptied one does. Back: the field goes with no blur.
          await expectCalls(ctx, 'setDayCapacity', 0, async () => {
            await ctx.page.getByRole('link', { name: 'Home', exact: true }).first().click();
            await ctx.page.getByRole('link', { name: 'Tasks', exact: true }).first().click();
            await shows(box, '3.5', 'Hours');
            await box.click();
            await box.press('End'); // before the number, "-" makes a whole one
            await box.press('-');
            if ((await box.inputValue()) !== '') throw new Error('"-" after 3.5 is still a number');
            await ctx.page.goBack();
            await box.waitFor({ state: 'hidden', timeout: 15_000 });
            await ctx.page.getByRole('link', { name: 'Tasks', exact: true }).first().click();
            await shows(box, '3.5', 'Hours');
            await inAndOut(box);
          });
          if ((await hours()) !== 3.5) throw new Error('half a number cleared the hours');
          await box.fill('');
          await box.press('Tab');
          await until('the hours to clear', async () => (await hours()) === null);

          await box.press('-');
          await box.press('Tab');
          await alert(ctx, 'Enter hours').waitFor({ timeout: 15_000 });
          await ctx.page.getByRole('button', { name: '6h', exact: true }).click();
          await until('6 hours on the server', async () => (await hours()) === 6);
          await alert(ctx, 'Enter hours').waitFor({ state: 'hidden', timeout: 15_000 });

          await ctx.ui.goto('/');
          await ctx.page.getByRole('button', { name: 'Morning', exact: true }).click();
          const line = field(ctx, 'Day intent');
          await shows(line, prior.intent ?? '', 'Day intent');
          const text = name(ctx, 'intent');
          const drop = await ctx.intercept('setDayIntent', { abort: true });
          try {
            await line.fill(text);
            await line.press('Enter');
            await alert(ctx, 'Not saved').waitFor({ timeout: 15_000 });
            await keeps(line, text, 'a failed intent');
            await ctx.shot('intent-failed');
          } finally {
            await drop.release();
          }
          const again = ctx.page.getByRole('button', { name: 'Try again', exact: true });
          await again.press('Enter');
          await until(
            'the intent on the server',
            async () => (await ctx.api.reads.getDay(date)).intent === text,
          );
          await alert(ctx, 'Not saved').waitFor({ state: 'hidden', timeout: 15_000 });
          const at = await ctx.page.evaluate('document.activeElement?.getAttribute("aria-label")');
          if (at !== 'Day intent')
            throw new Error(`the focus went to ${String(at)}, not the field`);
        } finally {
          await ctx.api.writes.setDayCapacity(date, prior.capacityHours);
          await ctx.api.writes.setDayIntent(date, prior.intent ?? '');
        }
      },
    },
    {
      id: 'flux',
      entry: 'ui',
      proves: ['flux-sets-fail'],
      title: 'Chin tuck with one more set and updateSettings dropped: Start says it wasn’t saved',
      async run(ctx) {
        await ctx.ui.goto('/flux');
        const gate = ctx.page.getByRole('button', { name: /I understand/ });
        const tabs = ctx.page.getByRole('navigation', { name: 'Flux sections' });
        await gate.or(tabs).first().waitFor({ timeout: 15_000 });
        if (await gate.isVisible()) {
          ctx.log('accepting the Flux disclaimer for the test user');
          await gate.click();
          await tabs.waitFor({ timeout: 15_000 });
        }
        const prior = (await settingsNow(ctx)).fluxSets;
        await ctx.api.writes.updateSettings({ fluxSets: {} }); // so “More” always has room
        try {
          // Opened from the Library: the exercise's own page hides the capture bar `goto` waits for.
          await ctx.ui.goto('/flux');
          await ctx.page.locator('a[href="/flux/chin-tuck"]').first().click();
          const more = ctx.page.getByRole('button', { name: 'More sets' });
          await more.waitFor({ timeout: 15_000 });
          const drop = await ctx.intercept('updateSettings', { abort: true });
          try {
            await more.click();
            await ctx.page.getByRole('button', { name: 'Start camera' }).click();
            await alert(ctx, /saved for next time/).waitFor({ timeout: 15_000 });
            await ctx.shot('flux-sets-not-saved');
          } finally {
            await drop.release();
          }
        } finally {
          await ctx.api.writes.updateSettings({ fluxSets: prior });
        }
      },
    },
    {
      id: 'tasks',
      entry: 'api',
      title: 'Three started tasks: B1 and B2 on today’s plan, D not',
      async run(ctx) {
        const day = await today(ctx);
        for (const what of ['B1', 'B2', 'D'])
          made[what] = await ctx.api.writes.createTask({ title: name(ctx, what), estimateMin: 15 });
        for (const [order, what] of ['B1', 'B2'].entries())
          await ctx.api.writes.upsertPlan({
            taskId: made[what]!.id,
            day,
            plannedMinutes: 15,
            order,
          });
        for (const t of Object.values(made))
          await ctx.api.writes.transitionTask(t.id, 'in_progress');
      },
    },
    {
      id: 'backlog',
      entry: 'ui',
      proves: ['backlog-stops'],
      title: 'Night open, then the API starts B1’s timer; Backlog stops it',
      async run(ctx) {
        const t = made.B1!;
        await openNight(ctx);
        await backlogButton(ctx, t).waitFor({ timeout: 15_000 });
        await withTimer(ctx, t, async (id) => {
          await backlogButton(ctx, t).click();
          await nightRow(ctx, t).waitFor({ state: 'hidden', timeout: 15_000 });
          await until('B1 to be backlog', async () => (await statusOf(ctx, t)) === 'backlog');
          await expectStopped(ctx, t, id);
        });
      },
    },
    {
      id: 'backlog-check-fails',
      entry: 'ui',
      proves: ['backlog-check-fails'],
      title: 'listRunningSessions dropped at the press: B2 and its timer stay and the row says so',
      async run(ctx) {
        const t = made.B2!;
        await openNight(ctx);
        await backlogButton(ctx, t).waitFor({ timeout: 15_000 });
        await withTimer(ctx, t, async (id) => {
          const drop = await ctx.intercept('listRunningSessions', { abort: true });
          try {
            await backlogButton(ctx, t).click();
            await nightRow(ctx, t)
              .getByText("Couldn't save that — try again.")
              .waitFor({ timeout: 15_000 });
            await ctx.shot('backlog-check-failed');
          } finally {
            await drop.release();
          }
          if ((await statusOf(ctx, t)) !== 'in_progress') throw new Error('B2 changed status');
          if ((await timersOn(ctx, t)).length !== 1) throw new Error('B2’s timer is gone');
          await backlogButton(ctx, t).click();
          await nightRow(ctx, t).waitFor({ state: 'hidden', timeout: 15_000 });
          await until('B2 to be backlog', async () => (await statusOf(ctx, t)) === 'backlog');
          await expectStopped(ctx, t, id);
        });
      },
    },
    {
      id: 'done',
      entry: 'ui',
      proves: ['done-stops'],
      title: 'D open, then the API starts its timer; Mark done with 30 stops it, the actual is 30',
      async run(ctx) {
        const t = made.D!;
        try {
          await ctx.ui.goto('/tasks?lens=backlog');
          await field(ctx, 'Search tasks').fill(t.title);
          await ctx.page.getByRole('button', { name: t.title, exact: true }).click();
          const dialog = ctx.page.getByRole('dialog', { name: `Task: ${t.title}` });
          const actual = dialog.getByLabel('Actual (min)', { exact: true });
          await actual.waitFor({ timeout: 15_000 });
          await withTimer(ctx, t, async (id) => {
            await actual.fill('30');
            await dialog.getByRole('button', { name: 'Mark done', exact: true }).click();
            await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
            await expectStopped(ctx, t, id);
          });
          await until('D done at 30', async () => {
            const now = await ctx.api.reads.getTask(t.id);
            return now?.status === 'done' && now.actualAccruedMin === 30;
          });
        } finally {
          await ctx.ui.goto('/tasks?lens=backlog');
          await field(ctx, 'Search tasks').fill(''); // the search is kept: leave it clear for the next scenario
        }
      },
    },
    {
      id: 'teardown',
      entry: 'api',
      title: 'The tasks go now (ledgered deletes), so later scenarios find the lists as they were',
      async run(ctx) {
        for (const t of Object.values(made)) await ctx.api.writes.deleteTask(t.id);
      },
    },
    noConsoleErrors,
  ],
};
