// Habit nudges, the fires — both of them, Log and Flux, go on dev's real schedule (docs/areas/tasks/reminders.md →
// §2b), with no switch in shipped code: a one-hour Log gap is the setting's floor, so the chain waits it out (~65 min —
// the maintainer's pick, 2026-12-16), in a run of its own (ownRun): a full run on a branch that touches the nudge code
// (slowPaths) lists it as owed. Apart from habit-nudges.ts, so a change to that one's Settings steps leaves this proof
// standing.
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
// The pipeline turns the test user's Log and Flux nudges off for every run (pipeline.ts); the chain turns them on and
// its teardown off again. Every settings write goes through the ledgered `reminder-toggles:<run>`, so cleanup restores
// them whatever happens.
import { type DevPushDevice, type DevPushStatus, isHarnessPushId } from '../api';
import { datesFor, noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { devUlid } from './flux-history';
import { droppedForKeys, pushKeys } from './timed-reminders';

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

const label = (ctx: Ctx, which: string) => `Devcheck ${which} ${ctx.nonce}`;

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

export const habitNudgesFire: Scenario = {
  id: 'habit-nudges-fire',
  title: 'Habit nudges: both fire on dev’s real schedule',
  tiers: ['full'],
  order: 470, // last: the ~65-min chain behind everything, sitting-auto-close's wait included
  ownRun: true, // ~65–75 min: too long for a full run to carry and still give a merge its slot within the hour
  slowPaths: [
    'lambdas/src/push/nudges.ts',
    'lambdas/src/push/habits.ts',
    'lambdas/src/push/fuelNudges.ts',
    'packages/shared/src/nudges.ts',
    'packages/shared/src/habitNudges.ts',
    'lambdas/src/pushDispatch.ts',
    'cdk/src/lib/push-dispatch.ts',
    'scripts/src/devcheck/scenarios/habit-nudges-fire.ts',
  ],
  rows: [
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
  ],
  steps: [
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
