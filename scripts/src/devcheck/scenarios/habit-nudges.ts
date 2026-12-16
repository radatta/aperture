// Habit nudges — the Log and Flux nudges of the push-dispatch poller (docs/areas/tasks/reminders.md → §2b).
// The cheap rows drive Settings → Notifications, the API's refusals and the Log nudge's tap-through. The slow
// chain proves both nudges fire on dev's real schedule, with no switch in shipped code: a one-hour Log gap is the
// setting's floor, so the chain waits it out (~65 min — the maintainer's pick, 2026-12-16), in a run of its own (ownRun): a full run on a
// branch that touches the nudge code (slowPaths) lists it as owed.
//
// The chain: the test user's other reminders off (a notification of theirs would drop a device early), a nudge window of up to
// three hours from this hour, a 1 h Log gap and a Flux target of 6 (a Flux gap of the window over 7, ~26 min). Devices: `nx` (real keys
// on a host that never resolves — every send fails in transit and is retried, so it stays subscribed the whole
// chain and the user's registry row, which anchors the nudges, never moves), and `h` then `j`, whose keys no push
// service takes: the tick that sends a nudge drops them and names them on the health line. So "dropped" = "a
// nudge went", and its time is read against the due time the rules give:
//   Flux — both nudges switched on at A (their arm time); a Flux set recorded at A + 8 min moves the Flux nudge
//   from A + gap to set + gap: `h` must still be there at A + gap and go at set + gap (within the tick wait).
//   Log — Flux off; `j` subscribed; no Log entry since A, so the Log nudge goes at A + 1 h.
// One Flux and one Log send a run: the daily cap (6 a kind) allows six runs a day on the test user.
//
// The pipeline turns the test user's Log and Flux nudges off for every run (pipeline.ts — one coming due would
// land on another scenario's harness device); this scenario turns them on for its own steps and off again after.
// Every settings write goes through the ledgered `reminder-toggles:<run>`, so cleanup restores them whatever
// happens.
import {
  type DevPushDevice,
  type DevPushStatus,
  type DevReminderSettings,
  isHarnessPushId,
} from '../api';
import { datesFor, noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { devUlid } from './flux-history';
import { droppedForKeys, pushKeys } from './timed-reminders';

// NUDGE_HOURS_ERROR, packages/shared/src/nudges.ts (scripts doesn't depend on shared).
const HOURS_ERROR = 'Nudge hours must start before they end';
// NotificationsSection.tsx's note under a Fuel toggle whose time is outside the nudge hours.
const FUEL_OUTSIDE = 'Outside your nudge hours, so it won’t go.';
const TICK_MS = 60_000;
// A tick's due time to its send landing on the health line: two ticks and the poller's own time.
const TICK_WAIT_MS = 150_000;
const CLOCK_SLACK_MS = 5_000; // the server's clock against this machine's, both ways
const HOUR = 3_600_000;
const FLUX_TARGET = 6;
const WINDOW_HOURS = 3; // fewer when it would cross midnight
const SET_AFTER_ARM_MS = 8 * 60_000;
const LOG_GAP_MS = HOUR;
// The window must outlast the Log nudge's fire from the arm time.
const WINDOW_LEFT_MS = LOG_GAP_MS + TICK_WAIT_MS + 10 * 60_000;
// Every other kind off for the chain.
const OTHERS_OFF = {
  remindTimed: false,
  remindDueDay: false,
  remindPlanned: false,
  nudgeMorning: false,
  nudgeNight: false,
  nudgeFuelLog: false,
  nudgeFuelProtein: false,
} as const;

const TOGGLE_LOG = 'Log after a quiet stretch';
const TOGGLE_FLUX = 'Flux toward a daily target';
const PICKS = ['Nudge hours from', 'until', 'Log gap', 'Flux sessions a day'] as const;
const toggle = (ctx: Ctx, name: string) => ctx.page.getByRole('checkbox', { name, exact: true });
const pick = (ctx: Ctx, name: string) => ctx.page.getByRole('combobox', { name, exact: true });
const label = (ctx: Ctx, which: string) => `Devcheck ${which} ${ctx.nonce}`;
const HABITS_TEST = 'lambdas/src/push/habits.test.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
// The LA clock's hour (0–23) and minute.
const laClock = (d: Date): { hour: number; minute: number } => {
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(d)
    .split(':')
    .map(Number);
  return { hour: hour!, minute: minute! };
};
// The chain's nudge hours, from this LA hour for up to WINDOW_HOURS (whole hours, ending by midnight), or why it can't
// run now: too little left before midnight for the Log nudge to fire, or an hour before the test user's day starts. It
// never waits for a better hour, since it would hold the dev slot while it did.
export const chainWindow = (
  d: Date,
  dayStartHour: number,
): { start: number; end: number } | { refused: string } => {
  const { hour, minute } = laClock(d);
  const end = Math.min(24, hour + WINDOW_HOURS);
  const leftMs = (end - hour) * HOUR - minute * 60_000 - d.getSeconds() * 1000;
  if (hour >= dayStartHour && leftMs >= WINDOW_LEFT_MS) return { start: hour, end };
  const lastMin = 24 * 60 - Math.ceil(WINDOW_LEFT_MS / 60_000);
  const hhmm = (min: number) =>
    `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  return {
    refused: `the chain needs ${Math.ceil(WINDOW_LEFT_MS / 60_000)} min of one day's nudge hours: start it between ${hhmm(dayStartHour * 60)} and ${hhmm(lastMin)} LA (now ${hhmm(hour * 60 + minute)})`,
  };
};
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
// Each select's computed font size, by its label: under 16 px, iOS Safari zooms on focus.
const pickSizes = (ctx: Ctx) =>
  ctx.page.evaluate<Record<string, number>>(
    `Object.fromEntries(${JSON.stringify(PICKS)}.map((name) => {
      const l = [...document.querySelectorAll('label')].find((x) => x.firstElementChild?.textContent === name);
      const s = l && l.querySelector('select');
      return [name, s ? parseFloat(getComputedStyle(s).fontSize) : 0];
    }))`,
  );

// The chain's state, set as each step reads it.
const chain = {
  armBefore: 0, // just before, and just after, the write that switched both nudges on
  armAfter: 0,
  fluxGapMs: 0, // habitGapMs: the window over the target + 1
  keeper: null as DevPushDevice | null,
  h: null as DevPushDevice | null,
  j: null as DevPushDevice | null,
};
const errorsOf = (s: DevPushStatus): string[] => (s.poller.lastError ?? '').split(' · ');

// Waits for `device` to be dropped, no earlier than `earliest` and no later than `latest` (this machine's
// clock). Sleeps until a minute before the window, checking every 5 min that it — and the keeper — are still
// there; then reads every 3 s, so the health line read in the same status is the dropping tick's.
async function dropWindow(
  ctx: Ctx,
  device: DevPushDevice,
  earliest: number,
  latest: number,
): Promise<number> {
  const read = async () => {
    const s = await ctx.api.reads.getPushStatus();
    if (/— reminders are off$/.test(s.poller.lastError ?? ''))
      throw new Error(`the stage can't send: ${s.poller.lastError}`);
    if (chain.keeper && !s.devices.some((d) => d.id === chain.keeper!.id))
      throw new Error(
        `the keeper device went (${s.poller.lastError}) — the nudges' anchor may have moved`,
      );
    return { s, gone: !s.devices.some((d) => d.id === device.id), at: Date.now() };
  };
  const early = (at: number, s: DevPushStatus) =>
    new Error(
      `${device.label} went at ${new Date(at).toISOString()}, before its nudge was due at ${new Date(earliest).toISOString()}: ${s.poller.lastError}`,
    );
  for (;;) {
    const left = earliest - TICK_MS - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(left, 5 * 60_000));
    const r = await read();
    if (r.gone) throw early(r.at, r.s);
  }
  for (;;) {
    const r = await read();
    if (r.gone) {
      if (r.at < earliest - CLOCK_SLACK_MS) throw early(r.at, r.s);
      const named = errorsOf(r.s).some((e) => e.startsWith(droppedForKeys(device.label)));
      if (!named)
        throw new Error(`${device.label} went, but the health line says: ${r.s.poller.lastError}`);
      ctx.log(`${device.label} dropped ${new Date(r.at).toISOString()}: ${r.s.poller.lastError}`);
      return r.at;
    }
    if (r.at > latest)
      throw new Error(
        `${device.label} was never sent to by ${new Date(latest).toISOString()} (due ${new Date(earliest).toISOString()}). Also possible: the test user's daily cap of 6 a kind (more than five chain runs today), six Flux sessions already today (this run's other scenarios' sets count until cleanup), or a calendar hold (the test user has no Google)`,
      );
    await sleep(3_000);
  }
}

// The chain's devices gone and the test user's settings back as the run had them: Log and Flux off (as
// pipeline.ts set them), every other kind on, the numbers at their defaults. Cleanup does the same for anything
// a killed run leaves.
async function teardown(ctx: Ctx): Promise<void> {
  const alive = new Set((await ctx.api.reads.getPushStatus()).devices.map((d) => d.id));
  for (const d of [chain.keeper, chain.h, chain.j])
    if (d && alive.has(d.id)) await ctx.api.writes.unsubscribePush(d.id);
  await ctx.api.writes.setReminderSettings({
    remindTimed: true,
    remindDueDay: true,
    remindPlanned: true,
    nudgeMorning: true,
    nudgeNight: true,
    nudgeFuelLog: true,
    nudgeFuelProtein: true,
    nudgeJournal: false,
    nudgeFlux: false,
    nudgeStartHour: 8,
    nudgeEndHour: 21,
    nudgeJournalGapHours: 3,
    nudgeFluxTarget: 2,
  });
}
const tearingDown = async <T>(ctx: Ctx, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    await teardown(ctx).catch((e: unknown) => ctx.log(`teardown failed: ${String(e)}`));
    throw err;
  }
};

export const habitNudges: Scenario = {
  id: 'habit-nudges',
  title: 'Habit nudges: Log after a quiet stretch, Flux toward a daily target',
  tiers: ['full'],
  order: 460, // last: the ~65-min chain behind everything, sitting-auto-close's wait included
  ownRun: true, // ~65–75 min: too long for a full run to carry and still give a merge its slot within the hour
  slowPaths: [
    'lambdas/src/push/nudges.ts',
    'lambdas/src/push/habits.ts',
    'lambdas/src/push/fuelNudges.ts',
    'packages/shared/src/nudges.ts',
    'packages/shared/src/habitNudges.ts',
    'lambdas/src/pushDispatch.ts',
    'cdk/src/lib/push-dispatch.ts',
    'scripts/src/devcheck/scenarios/habit-nudges.ts',
  ],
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
      what: 'Nudge hours ending at 7pm: “Log food at 7pm” and “Protein at 8:30pm” say they’re outside the hours and won’t go; back inside, no note',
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
      what: 'A Log nudge’s tap (/log?capture=log) opens Log with the capture field focused in Log mode, the param gone so a reload doesn’t repeat it; a Flux nudge’s tap opens Flux',
    },
    {
      id: 'api-flux-fire',
      entry: 'api',
      kind: 'nominal',
      what: 'On dev’s real schedule a Flux nudge goes a gap after it was switched on — or after a Flux set recorded meanwhile, which moves it',
    },
    {
      id: 'api-log-fire',
      entry: 'api',
      kind: 'nominal',
      what: 'On dev’s real schedule a Log nudge goes a gap after it was switched on, with no entry since',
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
      title: 'From 9am until 7pm: both Fuel toggles say they won’t go; until 10pm, neither does',
      async run(ctx) {
        const notes = ctx.page.getByText(FUEL_OUTSIDE, { exact: true });
        const savedUntil = async (option: string, hour: number, count: number) => {
          await pick(ctx, PICKS[1]).selectOption({ label: option });
          await until(
            `hours ending at ${option}`,
            () => ctx.api.reads.getSettings(),
            (s) => s.nudgeStartHour === 9 && s.nudgeEndHour === hour,
          );
          await until(
            `${count} Fuel notes`,
            () => notes.count(),
            (n) => n === count,
            10_000,
          );
        };
        // The step before left 10pm on screen, refused: 9am is the saved start.
        await pick(ctx, PICKS[0]).selectOption({ label: '9am' });
        await savedUntil('7pm', 19, 2);
        await ctx.shot('fuel-outside');
        await savedUntil('10pm', 22, 0);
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
      title:
        'The Log nudge’s path focuses the Log capture field and drops its param; the Flux one opens Flux',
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
        await ctx.ui.goto('/flux');
        // The library, or the disclaimer that stands before it for a user who hasn't accepted it.
        await ctx.page
          .getByRole('navigation', { name: 'Flux sections' })
          .or(ctx.page.getByRole('button', { name: /I understand/ }))
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        await ctx.shot('flux-tap');
      },
    },
    {
      id: 'chain-setup',
      cost: 'slow',
      entry: 'api',
      proves: ['api-flux-fire', 'api-log-fire'],
      title:
        'Other kinds off; nudge hours from this hour for up to 3 h, a 1 h Log gap, Flux target 6; the keeper and h subscribed; Log and Flux on',
      async run(ctx) {
        await tearingDown(ctx, async () => {
          const { dayStartHour } = await ctx.api.reads.getSettings();
          const win = chainWindow(new Date(), dayStartHour);
          if ('refused' in win) throw new Error(win.refused);
          for (const d of (await ctx.api.reads.getPushStatus()).devices) {
            if (!isHarnessPushId(d.id))
              throw new Error(`a real device is subscribed as the test user: ${d.label}`);
            ctx.log(`removing the harness's own live device ${d.label}`);
            await ctx.api.writes.removeHarnessStray(d.id, d.label);
          }
          chain.fluxGapMs = Math.floor(((win.end - win.start) * HOUR) / (FLUX_TARGET + 1));
          await ctx.api.writes.setReminderSettings({
            ...OTHERS_OFF,
            nudgeJournal: false,
            nudgeFlux: false,
            nudgeStartHour: win.start,
            nudgeEndHour: win.end,
            nudgeJournalGapHours: LOG_GAP_MS / HOUR,
            nudgeFluxTarget: FLUX_TARGET,
          });
          chain.keeper = await ctx.api.writes.subscribeHarnessPush(
            'nx',
            pushKeys(),
            label(ctx, 'keeper'),
          );
          chain.h = await ctx.api.writes.subscribeHarnessPush(
            'h',
            { p256dh: 'devcheck-not-a-point', auth: 'devcheck-not-a-secret' },
            label(ctx, 'H'),
          );
          // After both subscribes, so the arm time is the nudges' anchor, not the registry's.
          chain.armBefore = Date.now();
          await ctx.api.writes.setReminderSettings({ nudgeJournal: true, nudgeFlux: true });
          chain.armAfter = Date.now();
          ctx.log(
            `nudges armed ${new Date(chain.armAfter).toISOString()}, window ${win.start}:00–${win.end}:00 LA, Flux gap ${Math.round(chain.fluxGapMs / 60_000)} min`,
          );
        });
      },
    },
    {
      id: 'flux-fire',
      cost: 'slow',
      entry: 'api',
      proves: ['api-flux-fire'],
      title:
        'A Flux set at arm + 8 min: h still there at arm + gap, dropped at set + gap — the Flux nudge went',
      async run(ctx) {
        await tearingDown(ctx, async () => {
          await sleep(chain.armAfter + SET_AFTER_ARM_MS - Date.now());
          const { dayStartHour } = await ctx.api.reads.getSettings();
          const at = Date.now();
          await ctx.api.writes.recordFluxSet({
            id: devUlid(at),
            day: datesFor(new Date(at - dayStartHour * HOUR)).today,
            exerciseId: 'chin-tuck',
            kind: 'holdAtTarget',
            side: null,
            condition: null,
            count: 6,
            avgPeakDeg: null,
            avgErrorDeg: null,
            rom: { pitch: 9, yaw: 2, roll: 2 },
            calibrated: true,
            delegate: 'CPU',
            durationSec: 150,
            completedAt: at,
            repTaskId: null,
            stoppedEarly: false,
            planned: 6,
          });
          // Unmoved, it would go at arm + gap: the drop window starts at set + gap, so an early drop fails.
          const due = at + chain.fluxGapMs;
          await dropWindow(ctx, chain.h!, due, due + TICK_WAIT_MS);
        });
      },
    },
    {
      id: 'log-fire',
      cost: 'slow',
      entry: 'api',
      proves: ['api-log-fire'],
      title: 'Flux off, j subscribed; no Log entry since the arm time: j dropped at arm + 1 h',
      async run(ctx) {
        try {
          await ctx.api.writes.setReminderSettings({ nudgeFlux: false });
          chain.j = await ctx.api.writes.subscribeHarnessPush(
            'j',
            { p256dh: 'devcheck-not-a-point', auth: 'devcheck-not-a-secret' },
            label(ctx, 'J'),
          );
          await dropWindow(
            ctx,
            chain.j,
            chain.armBefore + LOG_GAP_MS,
            chain.armAfter + LOG_GAP_MS + TICK_WAIT_MS,
          );
        } finally {
          await teardown(ctx);
        }
      },
    },
    noConsoleErrors,
  ],
};
