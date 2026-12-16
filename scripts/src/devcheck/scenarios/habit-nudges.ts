// Habit nudges — the Log and Flux nudges of the push-dispatch poller, and the card every nudge is set on
// (docs/areas/tasks/reminders.md → §2b): Settings → Notifications, the API's refusals and the Log nudge's
// tap-through. That both nudges fire on dev's real schedule is habit-nudges-fire.ts's, an own run.
//
// The pipeline turns the test user's Log and Flux nudges off for every run (pipeline.ts — one coming due would
// land on another scenario's harness device); this scenario turns them on for its own steps, and runs last but for
// the fire chain. Every settings write goes through the ledgered `reminder-toggles:<run>`, so cleanup restores them
// whatever happens.
import type { DevReminderSettings } from '../api';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

// NUDGE_HOURS_ERROR, packages/shared/src/nudges.ts (scripts doesn't depend on shared).
const HOURS_ERROR = 'Nudge hours must start before they end';
// NotificationsSection.tsx's note under a Fuel toggle whose time is outside the nudge hours.
const FUEL_OUTSIDE = 'Outside your nudge hours, so it won’t go.';
const TOGGLE_LOG = 'Log after a quiet stretch';
const TOGGLE_FLUX = 'Flux toward a daily target';
const TOGGLES_FUEL = ['Log food at 7pm', 'Protein at 8:30pm'];
const PICKS = ['Nudge hours from', 'Nudge hours until', 'Log gap', 'Flux sessions a day'] as const;
const toggle = (ctx: Ctx, name: string) => ctx.page.getByRole('checkbox', { name, exact: true });
const pick = (ctx: Ctx, name: string) => ctx.page.getByRole('combobox', { name, exact: true });
const CARD_TEST = 'app/src/pages/Settings/NotificationsSection.test.tsx';
const HABITS_TEST = 'lambdas/src/push/habits.test.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
async function until<T>(
  what: string,
  read: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs = 15_000,
  everyMs = 500,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`${what}: still ${JSON.stringify(v)}`);
    await sleep(everyMs);
  }
}
// Each select's computed font size, by its name: under 16 px, iOS Safari zooms on focus.
const pickSizes = (ctx: Ctx) =>
  ctx.page.evaluate<Record<string, number>>(
    `Object.fromEntries(${JSON.stringify(PICKS)}.map((name) => {
      const s = [...document.querySelectorAll('label select')].find(
        (x) => (x.getAttribute('aria-label') ?? x.closest('label').firstElementChild?.textContent) === name);
      return [name, s ? parseFloat(getComputedStyle(s).fontSize) : 0];
    }))`,
  );

export const habitNudges: Scenario = {
  id: 'habit-nudges',
  title: 'Habit nudges: the Settings card, its refusals, the Log nudge’s tap',
  tiers: ['full'],
  order: 460, // after every scenario with a harness device: it leaves the two nudges on until cleanup
  rows: [
    {
      id: 'ui-first-open',
      entry: 'ui',
      kind: 'nominal',
      what: 'Settings → Notifications as it first opens: the Log and Flux toggles on, nudge hours 8am until 9pm, a 3 h Log gap, 2 Flux sessions; every choice at 16 px or more',
    },
    {
      id: 'ui-toggle',
      entry: 'ui',
      kind: 'nominal',
      what: 'The Log nudge off saves and survives a reload, the Flux nudge and the other kinds untouched; back on saves',
    },
    {
      id: 'ui-pace',
      entry: 'ui',
      kind: 'nominal',
      what: 'Nudge hours, the Log gap and the Flux target each save as chosen and survive a reload',
    },
    {
      id: 'ui-invalid',
      entry: 'ui',
      kind: 'edge',
      what: 'Hours that don’t start before they end: said inline, the choice kept on screen, nothing saved',
    },
    {
      id: 'ui-fuel-outside',
      entry: 'ui',
      kind: 'edge',
      what: 'Nudge hours ending at 7pm: “Log food at 7pm” and “Protein at 8:30pm” say they’re outside the hours and won’t go; switched off, or back inside, no note',
    },
    {
      id: 'api-invalid',
      entry: 'api',
      kind: 'edge',
      what: 'A gap of 0, a target of 9, a fraction or a window that ends first is refused by name, and the settings stay as they were',
    },
    {
      id: 'ui-log-tap',
      entry: 'ui',
      kind: 'nominal',
      what: 'A Log nudge’s tap (/log?capture=log) opens Log with the capture field focused in Log mode, the param gone so a reload doesn’t repeat it',
    },
    {
      id: 'ui-save-order',
      entry: 'ui',
      kind: 'edge',
      what: 'An hour changed again while its first save is on the way is never lost',
      offDev: {
        file: CARD_TEST,
        test: 'an hour changed again while its first save is on its way, to one that can’t be saved yet: kept with why, and it goes once the pair is fixed',
        why: 'the harness can’t hold one of dev’s own answers back',
      },
    },
    {
      id: 'ui-refused',
      entry: 'ui',
      kind: 'edge',
      what: 'A save the server refuses: said under its own control and in the section’s header, the choice kept to retry',
      offDev: {
        file: CARD_TEST,
        test: 'a refused save keeps the choice on screen with why and one Not saved flag; choosing the saved value again clears it',
        why: 'every choice the card offers is one dev accepts',
      },
    },
    {
      id: 'ui-day-start',
      entry: 'ui',
      kind: 'edge',
      what: 'Nudge hours that start before the day does say when nudges really begin',
      offDev: {
        file: CARD_TEST,
        test: 'a start before the day start says when nudges really begin',
        why: 'one line of copy from the same settings the other rows drive on dev',
      },
    },
    {
      id: 'hold',
      entry: 'api',
      kind: 'edge',
      what: 'A nudge due during a calendar event goes at its end',
      offDev: {
        file: HABITS_TEST,
        test: 'a nudge due in an event goes at its end; Google is read once, for [due, due + 45 min]',
        why: 'the test user has no Google account, and dev can’t make a calendar event fall on a due time',
      },
    },
    {
      id: 'hold-cap',
      entry: 'api',
      kind: 'edge',
      what: 'A long event holds a nudge 45 min at most: moved, never skipped',
      offDev: {
        file: HABITS_TEST,
        test: 'a long event holds it 45 min at most — moved, never skipped',
        why: 'as hold: no Google account on the test user',
      },
    },
    {
      id: 'hold-free',
      entry: 'api',
      kind: 'edge',
      what: 'A lapsed Google sign-in, or any failed calendar read, reads as free: the nudge goes on time',
      offDev: {
        file: HABITS_TEST,
        test: 'a lapsed sign-in or any failure reads as free: sent at the due time, logged',
        why: 'as hold: no Google account on the test user',
      },
    },
    {
      id: 'fuel-outside',
      entry: 'api',
      kind: 'edge',
      what: 'A Fuel nudge whose time is outside the nudge hours doesn’t go that day, even once the hours widen',
      offDev: {
        file: 'lambdas/src/push/nudges.test.ts',
        test: 'a Fuel time outside the nudge hours is decided quiet once: no Fuel read, no send, and widening the hours later changes nothing',
        why: 'it needs a run at 7pm or 8:30pm; the hours themselves are the ones the chain fires inside on dev',
      },
    },
    {
      id: 'cap',
      entry: 'api',
      kind: 'edge',
      what: 'Never more than 6 of a kind in a day',
      offDev: {
        file: HABITS_TEST,
        test: 'stops at 6 a day and starts again the next day',
        why: 'six real one-hour gaps on dev is a day of waiting',
      },
    },
    {
      id: 'dropped',
      entry: 'api',
      kind: 'edge',
      what: 'A nudge more than 75 min late (a stalled poller) is dropped, never caught up',
      offDev: {
        file: HABITS_TEST,
        test: 'more than 75 min late: dropped, never caught up, and the gap starts again',
        why: 'dev’s schedule can’t be stopped from the harness',
      },
    },
    {
      id: 'first-sight',
      entry: 'api',
      kind: 'edge',
      what: 'A deploy mid-window never pings at once: the first gap starts when the poller first sees the user',
      offDev: {
        file: HABITS_TEST,
        test: 'first sight anchors at now: a deploy mid-window never pings at once',
        why: 'the dev test user was first seen at this feature’s first deploy, once',
      },
    },
    {
      id: 'banner',
      entry: 'ios',
      kind: 'nominal',
      what: 'On the iPhone a facts-only banner (“Last log 3h ago · 1 entry today”, “1 of 2 today”); its tap opens the PWA on Log with the box ready (one tap raises the keyboard), or on Flux',
      needsYou: 'a real APNs delivery and iOS’s tap-through on the phone',
    },
  ],
  steps: [
    {
      id: 'first-open',
      entry: 'ui',
      proves: ['ui-first-open'],
      title: 'The Log and Flux toggles on, 8am–9pm, 3 h, 2; each choice at 16 px or more',
      async run(ctx) {
        // The run switched them off (pipeline.ts); on again for these steps, as a user's are.
        await ctx.api.writes.setReminderSettings({ nudgeJournal: true, nudgeFlux: true });
        await ctx.ui.openSettings('notifications');
        for (const name of [TOGGLE_LOG, TOGGLE_FLUX]) {
          await toggle(ctx, name).waitFor({ state: 'visible', timeout: 15_000 });
          if (!(await toggle(ctx, name).isChecked())) throw new Error(`${name} reads off`);
        }
        await pick(ctx, PICKS[0]).scrollIntoViewIfNeeded({ timeout: 15_000 });
        await ctx.shot('first-open'); // before any choice is touched
        const want = { [PICKS[0]]: '8', [PICKS[1]]: '21', [PICKS[2]]: '3', [PICKS[3]]: '2' };
        for (const [name, v] of Object.entries(want)) {
          const got = await pick(ctx, name).inputValue();
          if (got !== v) throw new Error(`${name} reads ${got}, not ${v}`);
        }
        const sizes = await pickSizes(ctx);
        const small = Object.entries(sizes).filter(([, px]) => px < 16);
        if (small.length)
          throw new Error(`under 16 px (iOS zooms on focus): ${JSON.stringify(sizes)}`);
      },
    },
    {
      id: 'toggle',
      entry: 'ui',
      proves: ['ui-toggle'],
      title: 'Log nudge off saves and survives a reload, the rest untouched; back on saves',
      async run(ctx) {
        const before = await ctx.api.reads.getSettings();
        ctx.api.writes.recordReminderToggles(); // before the click: cleanup restores it whatever happens
        await toggle(ctx, TOGGLE_LOG).click();
        const off = await until(
          'the Log nudge off',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeJournal === false,
        );
        for (const k of [
          'nudgeFlux',
          'remindTimed',
          'remindDueDay',
          'remindPlanned',
          'nudgeMorning',
          'nudgeNight',
          'nudgeFuelLog',
          'nudgeFuelProtein',
        ] as const)
          if (off[k] !== before[k]) throw new Error(`${k} moved with the Log nudge: ${off[k]}`);
        await ctx.ui.openSettings('notifications'); // a full load
        await toggle(ctx, TOGGLE_LOG).waitFor({ state: 'visible', timeout: 15_000 });
        await until(
          'the reload',
          () => toggle(ctx, TOGGLE_LOG).isChecked(),
          (c) => !c,
          10_000,
        );
        if (!(await toggle(ctx, TOGGLE_FLUX).isChecked()))
          throw new Error('the Flux nudge went off with the Log nudge');
        await ctx.shot('log-off');
        await toggle(ctx, TOGGLE_LOG).click();
        await until(
          'the Log nudge back on',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeJournal === true,
        );
      },
    },
    {
      id: 'pace',
      entry: 'ui',
      proves: ['ui-pace'],
      title:
        'From 9am until 10pm, a 2 h gap, 3 Flux sessions: each saved, and read back after a reload',
      async run(ctx) {
        ctx.api.writes.recordReminderToggles();
        const choose: [string, string][] = [
          [PICKS[0], '9am'],
          [PICKS[1], '10pm'],
          [PICKS[2], '2 h'],
          [PICKS[3], '3'],
        ];
        for (const [name, option] of choose) await pick(ctx, name).selectOption({ label: option });
        await until(
          'the choices saved',
          () => ctx.api.reads.getSettings(),
          (s) =>
            s.nudgeStartHour === 9 &&
            s.nudgeEndHour === 22 &&
            s.nudgeJournalGapHours === 2 &&
            s.nudgeFluxTarget === 3,
        );
        await ctx.ui.openSettings('notifications'); // a full load
        await pick(ctx, PICKS[0]).waitFor({ state: 'visible', timeout: 15_000 });
        const want = { [PICKS[0]]: '9', [PICKS[1]]: '22', [PICKS[2]]: '2', [PICKS[3]]: '3' };
        for (const [name, v] of Object.entries(want)) {
          const got = await until(
            name,
            () => pick(ctx, name).inputValue(),
            (x) => x === v,
            10_000,
          );
          if (got !== v) throw new Error(`${name} reads ${got} after the reload`);
        }
        await ctx.shot('pace');
      },
    },
    {
      id: 'invalid-ui',
      entry: 'ui',
      proves: ['ui-invalid'],
      title: 'From 10pm until 10pm: said inline, kept on screen, not saved',
      async run(ctx) {
        await pick(ctx, PICKS[0]).selectOption({ label: '10pm' });
        await ctx.page
          .getByRole('alert')
          .getByText(`${HOURS_ERROR} — not saved.`, { exact: true })
          .waitFor({ state: 'visible', timeout: 10_000 });
        if ((await pick(ctx, PICKS[0]).inputValue()) !== '22')
          throw new Error('the refused choice went back on its own');
        await ctx.shot('hours-refused');
        // Long enough for a save that shouldn't have happened to land.
        await sleep(2_000);
        const s = await ctx.api.reads.getSettings();
        if (s.nudgeStartHour !== 9) throw new Error(`saved anyway: from ${s.nudgeStartHour}`);
      },
    },
    {
      id: 'fuel-outside-ui',
      entry: 'ui',
      proves: ['ui-fuel-outside'],
      title:
        'From 9am until 7pm: both Fuel toggles say they won’t go, and nothing while off; until 10pm, neither does',
      async run(ctx) {
        const notes = ctx.page.getByText(FUEL_OUTSIDE, { exact: true });
        const shows = (count: number) =>
          until(
            `${count} Fuel notes`,
            () => notes.count(),
            (n) => n === count,
            10_000,
          );
        const savedUntil = async (option: string, hour: number) => {
          await pick(ctx, PICKS[1]).selectOption({ label: option });
          await until(
            `hours ending at ${option}`,
            () => ctx.api.reads.getSettings(),
            (s) => s.nudgeStartHour === 9 && s.nudgeEndHour === hour,
          );
        };
        const bothFuel = async (on: boolean) => {
          for (const name of TOGGLES_FUEL)
            if ((await toggle(ctx, name).isChecked()) !== on) await toggle(ctx, name).click();
          await until(
            `both Fuel nudges ${on ? 'on' : 'off'}`,
            () => ctx.api.reads.getSettings(),
            (s) => (s.nudgeFuelLog !== false) === on && (s.nudgeFuelProtein !== false) === on,
          );
        };
        // Set here, not assumed: in a full run an earlier scenario leaves both off.
        const { nudgeFuelLog, nudgeFuelProtein } = await ctx.api.reads.getSettings();
        ctx.api.writes.recordReminderToggles();
        // The step before left 10pm on screen, refused: 9am is the saved start.
        await pick(ctx, PICKS[0]).selectOption({ label: '9am' });
        await savedUntil('7pm', 19);
        await bothFuel(false);
        await shows(0);
        await bothFuel(true);
        await shows(2);
        await ctx.shot('fuel-outside');
        await savedUntil('10pm', 22);
        await shows(0);
        await ctx.api.writes.setReminderSettings({ nudgeFuelLog, nudgeFuelProtein });
      },
    },
    {
      id: 'invalid-api',
      entry: 'api',
      proves: ['api-invalid'],
      title: 'A gap of 0, a target of 9, a fraction and a window that ends first: refused by name',
      async run(ctx) {
        const before = await ctx.api.reads.getSettings();
        const cases: [DevReminderSettings, string][] = [
          [{ nudgeJournalGapHours: 0 }, 'Log gap must be a whole number from 1 to 8'],
          [{ nudgeFluxTarget: 9 }, 'Flux target must be a whole number from 1 to 6'],
          [{ nudgeJournalGapHours: 1.5 }, 'Log gap must be a whole number from 1 to 8'],
          [{ nudgeStartHour: 21, nudgeEndHour: 20 }, HOURS_ERROR],
        ];
        for (const [patch, msg] of cases) {
          const err = await ctx.api.writes.setReminderSettings(patch).then(
            () => null,
            (e: unknown) => String(e),
          );
          if (!err?.includes('HTTP 400') || !err.includes(msg))
            throw new Error(`${JSON.stringify(patch)}: ${err ?? 'saved'}, not “${msg}”`);
        }
        const after = await ctx.api.reads.getSettings();
        for (const k of [
          'nudgeStartHour',
          'nudgeEndHour',
          'nudgeJournalGapHours',
          'nudgeFluxTarget',
        ] as const)
          if (after[k] !== before[k]) throw new Error(`${k} moved: ${before[k]} → ${after[k]}`);
      },
    },
    {
      id: 'log-tap',
      entry: 'ui',
      proves: ['ui-log-tap'],
      title: 'The Log nudge’s path focuses the Log capture field and drops its param',
      async run(ctx) {
        await ctx.ui.goto('/log?capture=log');
        await ctx.page.waitForURL((u) => u.pathname === '/log' && u.search === '', {
          timeout: 15_000,
        });
        const focused = () =>
          ctx.page.evaluate<string | null>(
            'document.activeElement && document.activeElement.getAttribute("aria-label")',
          );
        await until('the capture field focused', focused, (l) => l === 'Capture log', 10_000);
        const log = ctx.page.getByRole('button', { name: 'Log', exact: true });
        if ((await log.getAttribute('aria-pressed')) !== 'true')
          throw new Error('the bar isn’t in Log mode');
        await ctx.shot('log-tap');
        await ctx.page.reload({ waitUntil: 'domcontentloaded' });
        await ctx.page.getByRole('textbox', { name: 'Capture log' }).waitFor({ timeout: 15_000 });
        if (new URL(ctx.page.url()).search !== '') throw new Error(`reloaded to ${ctx.page.url()}`);
        await ctx.shot('log-tap-reloaded');
      },
    },
    noConsoleErrors,
  ],
};
