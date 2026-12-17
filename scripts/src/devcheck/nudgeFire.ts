// What the scenarios that wait for a nudge to fire on dev's real schedule share (habit-nudges-fire, fuel-nudges-fire):
// the hours a run can use, the clock time a Fuel nudge is set to, the settings before and after, and the wait itself.
// The proof is a device whose keys no push service takes: the tick that sends a nudge drops it and names it on the
// health line, so "dropped, in this window, for its keys" means "a nudge went then".
import {
  REMINDER_KEYS,
  REMINDERS_RESTORED,
  type DevPushDevice,
  type DevPushStatus,
  type DevReminderSettings,
} from './api';
import { droppedForKeys } from './scenarios/timed-reminders';
import type { Ctx } from './scenario';

export const TICK_MS = 60_000;
// A tick's due time to its send landing on the health line: two ticks and the poller's own time.
export const TICK_WAIT_MS = 150_000;
const CLOCK_SLACK_MS = 5_000; // the server's clock against this machine's, both ways

// A harness device whose keys are no P-256 point: the poller drops it with no request to anyone.
export const UNUSABLE_KEYS = { p256dh: 'devcheck-not-a-point', auth: 'devcheck-not-a-secret' };

// Every kind off for a chain: a notification of another kind would drop a device early.
export const ALL_KINDS_OFF: DevReminderSettings = Object.fromEntries(
  REMINDER_KEYS.map((k) => [k, false]),
);
// After it: what cleanup restores, but Log and Flux off, as pipeline.ts set them for the whole run.
export const AFTER_FIRE: DevReminderSettings = {
  ...REMINDERS_RESTORED,
  nudgeJournal: false,
  nudgeFlux: false,
};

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
const hhmm = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// The nudge hours a chain sets, from this LA hour for `hours` whole hours at most, ending by midnight — or why it can't
// run now: under `needMs` left of the day, or an hour before the test user's day starts. It never waits for a better
// hour, since it would hold the dev slot while it did. Read to the minute, as the refusal says it, so a start in the
// last minute it names is taken; `needMs` carries the seconds.
export function fireWindow(
  d: Date,
  dayStartHour: number,
  { hours, needMs }: { hours: number; needMs: number },
): { start: number; end: number } | { refused: string } {
  const { hour, minute } = laClock(d);
  const need = Math.ceil(needMs / TICK_MS);
  const lastMin = 24 * 60 - need;
  if (hour >= dayStartHour && hour * 60 + minute <= lastMin)
    return { start: hour, end: Math.min(24, hour + hours) };
  return {
    refused: `the chain needs ${need} min of one day's nudge hours: start it between ${hhmm(dayStartHour * 60)} and ${hhmm(lastMin)} LA (now ${hhmm(hour * 60 + minute)})`,
  };
}

// The clock time to set a Fuel nudge to: the first whole minute at least `leadMs` away.
export function fireSlot(d: Date, leadMs: number): { at: number; time: string } {
  const at = Math.ceil((d.getTime() + leadMs) / TICK_MS) * TICK_MS;
  const { hour, minute } = laClock(new Date(at));
  return { at, time: hhmm(hour * 60 + minute) };
}

export interface FireDeps {
  status(): Promise<DevPushStatus>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(msg: string): void;
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
export const fireDeps = (ctx: Ctx): FireDeps => ({
  status: () => ctx.api.reads.getPushStatus(),
  now: () => Date.now(),
  sleep,
  log: (m) => ctx.log(m),
});

// Waits for `device` to be dropped, no earlier than `earliest` and no later than `latest` (this machine's clock), and
// answers when it went. Sleeps until a minute before the window, checking every 5 min that it — and the keeper — are
// still there; then reads every 3 s, so the health line read in the same status is the dropping tick's.
export async function dropWindow(
  d: FireDeps,
  w: {
    device: DevPushDevice;
    keeper: DevPushDevice | null;
    earliest: number;
    latest: number;
    never: string; // what else could keep it from going, for the failure
  },
): Promise<number> {
  const { device, keeper, earliest, latest } = w;
  const iso = (at: number) => new Date(at).toISOString();
  const read = async () => {
    const s = await d.status();
    const line = s.poller.lastError ?? '';
    if (/— reminders are off$/.test(line)) throw new Error(`the stage can't send: ${line}`);
    if (keeper && !s.devices.some((x) => x.id === keeper.id))
      throw new Error(`the keeper device went (${line}) — the nudges' anchor may have moved`);
    return { line, gone: !s.devices.some((x) => x.id === device.id), at: d.now() };
  };
  const early = (at: number, line: string) =>
    new Error(
      `${device.label} went at ${iso(at)}, before its nudge was due at ${iso(earliest)}: ${line}`,
    );
  for (;;) {
    const left = earliest - TICK_MS - d.now();
    if (left <= 0) break;
    await d.sleep(Math.min(left, 5 * TICK_MS));
    const r = await read();
    if (r.gone) throw early(r.at, r.line);
  }
  for (;;) {
    const r = await read();
    if (r.gone) {
      if (r.at < earliest - CLOCK_SLACK_MS) throw early(r.at, r.line);
      if (!r.line.split(' · ').some((e) => e.startsWith(droppedForKeys(device.label))))
        throw new Error(`${device.label} went, but the health line says: ${r.line || 'nothing'}`);
      d.log(`${device.label} dropped ${iso(r.at)}: ${r.line}`);
      return r.at;
    }
    if (r.at > latest)
      throw new Error(
        `${device.label} was never sent to by ${iso(latest)} (due ${iso(earliest)}). Also possible: ${w.never}`,
      );
    await d.sleep(3_000);
  }
}

// The chain's devices gone and the test user's settings back as the run had them. Cleanup does the same for anything a
// killed run leaves.
export async function endFire(ctx: Ctx, devices: (DevPushDevice | null)[]): Promise<void> {
  const alive = new Set((await ctx.api.reads.getPushStatus()).devices.map((d) => d.id));
  for (const d of devices) if (d && alive.has(d.id)) await ctx.api.writes.unsubscribePush(d.id);
  await ctx.api.writes.setReminderSettings(AFTER_FIRE);
}
