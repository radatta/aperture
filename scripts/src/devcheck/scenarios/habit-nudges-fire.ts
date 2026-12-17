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
import { type DevPushDevice, isHarnessPushId } from '../api';
import {
  ALL_KINDS_OFF,
  dropWindow,
  endFire,
  fireDeps,
  fireWindow,
  sleep,
  TICK_WAIT_MS,
  UNUSABLE_KEYS,
} from '../nudgeFire';
import { datesFor, noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { devUlid } from './flux-history';
import { pushKeys } from './timed-reminders';

const HOUR = 3_600_000;
const FLUX_TARGET = 6;
const WINDOW_HOURS = 3; // fewer when it would cross midnight
const SET_AFTER_ARM_MS = 8 * 60_000;
const LOG_GAP_MS = HOUR;
// The window must outlast the Log nudge's fire from the arm time.
const WINDOW_LEFT_MS = LOG_GAP_MS + TICK_WAIT_MS + 10 * 60_000;
const label = (ctx: Ctx, which: string) => `Devcheck ${which} ${ctx.nonce}`;

export const chainWindow = (d: Date, dayStartHour: number) =>
  fireWindow(d, dayStartHour, { hours: WINDOW_HOURS, needMs: WINDOW_LEFT_MS });
// Why a nudge of the chain might not go, beside a bug.
const NEVER =
  "the test user's daily cap of 6 a kind (more than five chain runs today), six Flux sessions already today (this run's other scenarios' sets count until cleanup), or a calendar hold (the test user has no Google)";

// The chain's state, set as each step reads it.
const chain = {
  armBefore: 0, // just before, and just after, the write that switched both nudges on
  armAfter: 0,
  fluxGapMs: 0, // habitGapMs: the window over the target + 1
  keeper: null as DevPushDevice | null,
  h: null as DevPushDevice | null,
  j: null as DevPushDevice | null,
};
const teardown = (ctx: Ctx) => endFire(ctx, [chain.keeper, chain.h, chain.j]);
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
    'scripts/src/devcheck/nudgeFire.ts',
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
            ...ALL_KINDS_OFF,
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
          chain.h = await ctx.api.writes.subscribeHarnessPush('h', UNUSABLE_KEYS, label(ctx, 'H'));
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
          await dropWindow(fireDeps(ctx), {
            device: chain.h!,
            keeper: chain.keeper,
            earliest: due,
            latest: due + TICK_WAIT_MS,
            never: NEVER,
          });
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
          chain.j = await ctx.api.writes.subscribeHarnessPush('j', UNUSABLE_KEYS, label(ctx, 'J'));
          await dropWindow(fireDeps(ctx), {
            device: chain.j,
            keeper: chain.keeper,
            earliest: chain.armBefore + LOG_GAP_MS,
            latest: chain.armAfter + LOG_GAP_MS + TICK_WAIT_MS,
            never: NEVER,
          });
        } finally {
          await teardown(ctx);
        }
      },
    },
    noConsoleErrors,
  ],
};
