// Habit nudges — the Log and Flux nudges of the push-dispatch poller, and the card every nudge is set on
// (docs/areas/tasks/reminders.md → §2b): Settings → Notifications, the API's refusals and the Log nudge's
// tap-through. That both nudges fire on dev's real schedule is habit-nudges-fire.ts's, an own run.
//
// The pipeline turns the test user's Log and Flux nudges off for every run (pipeline.ts — one coming due would
// land on another scenario's harness device); this scenario turns them on for its own steps, and runs last but for
// the fire chain. Every settings write goes through the ledgered `reminder-toggles:<run>`, so cleanup restores them
// whatever happens.
import { FUEL_TIME_DEFAULTS, type DevReminderSettings, type FuelTimeKey } from '../api';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

// NUDGE_HOURS_ERROR, packages/shared/src/nudges.ts (scripts doesn't depend on shared).
const HOURS_ERROR = 'Nudge hours must start before they end';
// NotificationsSection.tsx's note under a Fuel toggle whose time is outside the nudge hours.
const FUEL_OUTSIDE = 'Outside your nudge hours, so it won’t go.';
const TOGGLE_LOG = 'Log after a quiet stretch';
const TOGGLE_FLUX = 'Flux toward a daily target';
// Fuel's three, each with its own time select.
const FUEL = [
  { name: 'Weigh in', toggle: 'nudgeFuelWeighIn', time: 'nudgeFuelWeighInTime' },
  { name: 'Log food', toggle: 'nudgeFuelLog', time: 'nudgeFuelLogTime' },
  { name: 'Food left', toggle: 'nudgeFuelProtein', time: 'nudgeFuelProteinTime' },
] as const;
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
    `Object.fromEntries(${JSON.stringify([...PICKS, ...FUEL.map((f) => `${f.name} time`)])}.map((name) => {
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
      id: 'ui-fuel-first-open',
      entry: 'ui',
      kind: 'nominal',
      what: 'The Weigh in, Log food and Food left toggles and their times (8am, 7pm, 8:30pm) as they first open, at 440 and 390; Weigh in off survives a reload and moves no other toggle or time',
    },
    {
      id: 'ui-fuel-time',
      entry: 'ui',
      kind: 'nominal',
      what: 'Log food moved to 6pm saves, survives a reload, and its line says since 1pm',
    },
    {
      id: 'api-fuel-time',
      entry: 'api',
      kind: 'edge',
      what: 'A Fuel nudge time of 25:00, 7pm or a number is refused, and the stored times stay',
    },
    {
      id: 'ui-fuel-outside',
      entry: 'ui',
      kind: 'edge',
      what: 'Nudge hours 9am until 7pm: Weigh in at 8am, Log food at 7pm and Food left at 8:30pm say they’re outside the hours and won’t go; until 10pm only Weigh in does; a time moved inside, or the nudge off, no note',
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
        why: 'it needs a run across a nudge’s own minute, twice; the hours themselves are the ones the chain fires inside on dev',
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
          'nudgeFuelWeighIn',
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
      id: 'fuel-first-open',
      entry: 'ui',
      proves: ['ui-fuel-first-open'],
      title: 'Fuel’s three toggles and times untouched; Weigh in off survives a reload, alone',
      async run(ctx) {
        // Set here, not assumed: in a full run an earlier scenario leaves two of them off.
        await ctx.api.writes.setReminderSettings({
          nudgeFuelWeighIn: true,
          nudgeFuelLog: true,
          nudgeFuelProtein: true,
          ...FUEL_TIME_DEFAULTS,
        });
        const before = await ctx.api.reads.getSettings();
        await ctx.ui.openSettings('notifications');
        for (const f of FUEL) {
          await toggle(ctx, f.name).waitFor({ state: 'visible', timeout: 15_000 });
          if (!(await toggle(ctx, f.name).isChecked())) throw new Error(`${f.name} reads off`);
          const at = await pick(ctx, `${f.name} time`).inputValue();
          if (at !== FUEL_TIME_DEFAULTS[f.time]) throw new Error(`${f.name} reads ${at}`);
        }
        await ctx.page
          .getByText('When nothing is logged since 2pm.', { exact: true })
          .waitFor({ timeout: 10_000 });
        const shotAt = async (width: number, height: number) => {
          await ctx.page.setViewportSize({ width, height });
          const w = await ctx.page.evaluate<[number, number]>(
            '[document.documentElement.scrollWidth, document.documentElement.clientWidth]',
          );
          if (w[0] > w[1]) throw new Error(`sideways scroll at ${width}: ${w.join('/')}`);
          await ctx.shot(`fuel-first-open-${width}`);
        };
        try {
          await shotAt(390, 844);
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
        await shotAt(440, 956);
        await toggle(ctx, 'Weigh in').click();
        const off = await until(
          'the weigh-in nudge off',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeFuelWeighIn === false,
        );
        for (const [k, v] of Object.entries(before))
          if (
            /^(nudge|remind)/.test(k) &&
            k !== 'nudgeFuelWeighIn' &&
            (off as unknown as Record<string, unknown>)[k] !== v
          )
            throw new Error(`${k} moved with the weigh-in nudge`);
        await ctx.ui.openSettings('notifications'); // a full load
        await toggle(ctx, 'Weigh in').waitFor({ state: 'visible', timeout: 15_000 });
        await until(
          'the reload',
          () => toggle(ctx, 'Weigh in').isChecked(),
          (c) => !c,
          10_000,
        );
        if (!(await toggle(ctx, 'Log food').isChecked()))
          throw new Error('Log food went off with the weigh-in nudge');
        await toggle(ctx, 'Weigh in').click();
        await until(
          'the weigh-in nudge back on',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeFuelWeighIn === true,
        );
      },
    },
    {
      id: 'fuel-time',
      entry: 'ui',
      proves: ['ui-fuel-time'],
      title: 'Log food at 6pm: saved, there after a reload, its line says since 1pm',
      async run(ctx) {
        ctx.api.writes.recordReminderToggles();
        await ctx.ui.openSettings('notifications');
        await pick(ctx, 'Log food time').selectOption({ label: '6pm' });
        await until(
          'the new time saved',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeFuelLogTime === '18:00',
        );
        await ctx.ui.openSettings('notifications'); // a full load
        await ctx.page
          .getByText('When nothing is logged since 1pm.', { exact: true })
          .waitFor({ timeout: 15_000 });
        const at = await pick(ctx, 'Log food time').inputValue();
        if (at !== '18:00') throw new Error(`Log food time reads ${at} after the reload`);
        await ctx.shot('fuel-time');
        await pick(ctx, 'Log food time').selectOption({ label: '7pm' });
        await until(
          'the default back',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeFuelLogTime === '19:00',
        );
      },
    },
    {
      id: 'fuel-time-api',
      entry: 'api',
      proves: ['api-fuel-time'],
      title: 'Times that aren’t times, refused; the stored ones unchanged',
      async run(ctx) {
        const before = await ctx.api.reads.getSettings();
        for (const bad of ['25:00', '7pm', 1900]) {
          const err = await ctx.api.writes
            .setReminderSettings({ nudgeFuelLogTime: bad } as DevReminderSettings)
            .then(
              () => null,
              (e: unknown) => String(e),
            );
          // A number is refused by the argument check, a wrong text by the engine: either names the setting.
          if (!err?.includes('HTTP 400') || !/Log food time|nudgeFuelLogTime/.test(err))
            throw new Error(`${JSON.stringify(bad)}: ${err ?? 'saved'}`);
        }
        const after = await ctx.api.reads.getSettings();
        for (const k of Object.keys(FUEL_TIME_DEFAULTS) as FuelTimeKey[])
          if (after[k] !== before[k]) throw new Error(`${k} moved: ${before[k]} → ${after[k]}`);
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
        'From 9am until 7pm all three Fuel nudges say they won’t go, and nothing while off; until 10pm only Weigh in, until its time moves inside',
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
        const allFuel = async (on: boolean) => {
          for (const { name } of FUEL)
            if ((await toggle(ctx, name).isChecked()) !== on) await toggle(ctx, name).click();
          await until(
            `the Fuel nudges ${on ? 'on' : 'off'}`,
            () => ctx.api.reads.getSettings(),
            (s) => FUEL.every((f) => (s[f.toggle] !== false) === on),
          );
        };
        ctx.api.writes.recordReminderToggles();
        // The step before left 10pm on screen, refused: 9am is the saved start.
        await pick(ctx, PICKS[0]).selectOption({ label: '9am' });
        await savedUntil('7pm', 19);
        await allFuel(false);
        await shows(0);
        await allFuel(true);
        await shows(3);
        await ctx.shot('fuel-outside');
        await savedUntil('10pm', 22);
        await shows(1); // 8am is before the hours open
        await pick(ctx, 'Weigh in time').selectOption({ label: '9:30am' });
        await shows(0);
        await until(
          'the weigh-in time saved',
          () => ctx.api.reads.getSettings(),
          (s) => s.nudgeFuelWeighInTime === '09:30',
        );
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
