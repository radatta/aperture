// Fuel's evening and weigh-in nudges, the fires — each goes on dev's real schedule at the clock time it was set to
// (docs/areas/fuel → Nudges), about 4 minutes apiece. Apart from fuel.ts, so a change to that one's pages leaves this
// proof standing. What the nudges say is proven off dev (lambdas/src/push/nudges.test.ts): a push body is encrypted to
// the device, so nothing here can read it.
//
// Each step: every reminder off, nudge hours around now, a keeper device that stays and one whose keys no push service
// takes (nudgeFire.ts), then the new time, a few minutes ahead, and the toggle on in one write. That order is the
// point: a time moved after today's old one has passed waits for tomorrow, and only switching a nudge on starts it
// from now, so off then on works at any hour and again later the same day.
import { isHarnessPushId, type DevPushDevice, type DevReminderSettings } from '../api';
import {
  ALL_KINDS_OFF,
  dropWindow,
  endFire,
  fireDeps,
  fireSlot,
  fireWindow,
  TICK_WAIT_MS,
  UNUSABLE_KEYS,
} from '../nudgeFire';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';
import { pushKeys } from './timed-reminders';

// Set and subscribed at least this long before the minute it goes, so the tick that takes it sees both.
const LEAD_MS = 100_000;
const NEED_MS = LEAD_MS + TICK_WAIT_MS + 2 * 60_000;
const NUDGES_TEST = 'lambdas/src/push/nudges.test.ts';

const label = (ctx: Ctx, which: string) => `Devcheck ${which} ${ctx.nonce}`;
const daysAgo = (n: number) => laDay(new Date(Date.now() - n * 24 * 3_600_000));

async function fire(
  ctx: Ctx,
  n: {
    slot: 'food' | 'weigh';
    on(time: string): DevReminderSettings;
    facts(): Promise<void>; // what makes the nudge due
    never: string;
  },
): Promise<void> {
  const { reads, writes } = ctx.api;
  let keeper: DevPushDevice | null = null;
  let device: DevPushDevice | null = null;
  try {
    const { dayStartHour } = await reads.getSettings();
    const hours = fireWindow(new Date(), dayStartHour, { hours: 2, needMs: NEED_MS });
    if ('refused' in hours) throw new Error(hours.refused);
    for (const d of (await reads.getPushStatus()).devices) {
      if (!isHarnessPushId(d.id))
        throw new Error(`a real device is subscribed as the test user: ${d.label}`);
      ctx.log(`removing the harness's own live device ${d.label}`);
      await writes.removeHarnessStray(d.id, d.label);
    }
    await writes.setReminderSettings({
      ...ALL_KINDS_OFF,
      nudgeStartHour: hours.start,
      nudgeEndHour: hours.end,
    });
    await n.facts();
    keeper = await writes.subscribeHarnessPush('nx', pushKeys(), label(ctx, 'keeper'));
    device = await writes.subscribeHarnessPush(n.slot, UNUSABLE_KEYS, label(ctx, n.slot));
    const slot = fireSlot(new Date(), LEAD_MS);
    await writes.setReminderSettings(n.on(slot.time));
    ctx.log(`${n.slot}: set to ${slot.time} LA, hours ${hours.start}:00–${hours.end}:00`);
    await dropWindow(fireDeps(ctx), {
      device,
      keeper,
      earliest: slot.at,
      latest: slot.at + TICK_WAIT_MS,
      never: n.never,
    });
  } finally {
    await endFire(ctx, [keeper, device]).catch((e: unknown) =>
      ctx.log(`teardown failed (cleanup restores the settings): ${String(e)}`),
    );
  }
}

export const fuelNudgesFire: Scenario = {
  id: 'fuel-nudges-fire',
  title: 'Fuel nudges: the evening and weigh-in ones go at the time they were set to',
  tiers: ['full'],
  order: 465, // after every scenario with a harness device, before the hour-long chain
  slowPaths: [
    'lambdas/src/push/fuelNudges.ts',
    'packages/shared/src/fuel/nudges.ts',
    'packages/shared/src/fuel/nudgeTimes.ts',
    'packages/shared/src/fuel/suggest.ts',
    'scripts/src/devcheck/scenarios/fuel-nudges-fire.ts',
    'scripts/src/devcheck/nudgeFire.ts',
  ],
  rows: [
    {
      id: 'api-evening-fire',
      entry: 'api',
      kind: 'nominal',
      what: 'With food left today, the evening nudge goes at the minute it was set to, and not before',
    },
    {
      id: 'api-weigh-in-fire',
      entry: 'api',
      kind: 'nominal',
      what: 'Three days after the last weigh-in, the weigh-in nudge goes at the minute it was set to, and not before',
    },
    {
      id: 'evening-text',
      entry: 'api',
      kind: 'nominal',
      what: 'The evening nudge says what’s left of the day’s minimum and protein, and names a usual food',
      offDev: {
        file: NUDGES_TEST,
        test: 'short on calories and protein: one notification with both gaps and the usuals that cover them, opening Fuel',
        why: 'a push body is encrypted to the device, so dev can’t read it back',
      },
    },
    {
      id: 'evening-on-phone',
      entry: 'ios',
      kind: 'nominal',
      what: 'The first real evening nudge reads whole on the lock screen, and its tap opens Fuel',
      needsYou: 'a real APNs delivery and iOS’s tap-through on the phone',
    },
  ],
  steps: [
    {
      id: 'evening-fire',
      cost: 'slow',
      entry: 'api',
      proves: ['api-evening-fire'],
      title: 'Nothing near today’s targets; off, then its new time and on in one write: gone then',
      run: (ctx) =>
        fire(ctx, {
          slot: 'food',
          on: (time) => ({ nudgeFuelProteinTime: time, nudgeFuelProtein: true }),
          facts: async () => {
            const today = laDay(new Date());
            // Far past anything this run's other scenarios logged today, and no day marked partly logged.
            await ctx.api.writes.setNutritionTargets({
              effectiveFrom: today,
              cal: 15_000,
              proteinG: 1_500,
              fatG: 300,
              carbsG: 1_500,
            });
            await ctx.api.writes.setFoodDay(today, { partial: null });
          },
          never: 'another build on this slot, or the daily limit of 50 a day for the test user',
        }),
    },
    {
      id: 'weigh-in-fire',
      cost: 'slow',
      entry: 'api',
      proves: ['api-weigh-in-fire'],
      title: 'The last weigh-in 3 days back; off, then its new time and on in one write: gone then',
      run: (ctx) =>
        fire(ctx, {
          slot: 'weigh',
          on: (time) => ({ nudgeFuelWeighInTime: time, nudgeFuelWeighIn: true }),
          facts: async () => {
            // This run's other scenarios may have weighed in since: their rows go at cleanup either way.
            for (const n of [0, 1, 2])
              if ((await ctx.api.reads.getFuelDay(daysAgo(n))).body?.weighIn)
                await ctx.api.writes.setWeighIn(daysAgo(n), null);
            await ctx.api.writes.setWeighIn(daysAgo(3), { kg: 75 });
          },
          never: 'another build on this slot, or the daily limit of 50 a day for the test user',
        }),
    },
    noConsoleErrors,
  ],
};
