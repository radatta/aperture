import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevPushDevice, DevReminderSettings } from '../api';
import { harnessPushId } from '../api';
import type { Ctx } from '../scenario';
import { AFTER_FIRE } from '../nudgeFire';
import { fuelNudgesFire } from './fuel-nudges-fire';
import { droppedForKeys } from './timed-reminders';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const epochOf = (time: string) => new Date(`2026-12-16T${time}:00-08:00`).getTime();
const step = (id: string) => fuelNudgesFire.steps.find((s) => s.id === id)!;

// Dev in miniature: the settings as patched, and a nudge that goes at its set minute when its toggle was switched off
// and then on — drops every bad-key device and names it, as the poller does.
function dev(kind: { time: 'nudgeFuelProteinTime' | 'nudgeFuelWeighInTime'; on: string }) {
  const settings: Record<string, unknown> = { dayStartHour: 4, [kind.on]: true };
  const calls: string[] = [];
  const patches: DevReminderSettings[] = [];
  const weighIns = new Set<string>();
  let devices: DevPushDevice[] = [];
  let armed = false;
  let line: string | null = null;
  const tick = () => {
    if (!armed || Date.now() < epochOf(String(settings[kind.time]))) return;
    const bad = devices.filter((d) => !d.label.includes('keeper'));
    devices = devices.filter((d) => d.label.includes('keeper'));
    if (bad.length) line = bad.map((d) => `${droppedForKeys(d.label)} — again`).join(' · ');
  };
  const ctx = {
    nonce: 'x1',
    log: () => {},
    api: {
      reads: {
        getSettings: async () => settings,
        getPushStatus: async () => {
          tick();
          return { devices: [...devices], poller: { lastError: line } };
        },
        getFuelDay: async (day: string) => ({ body: { weighIn: weighIns.has(day) ? {} : null } }),
      },
      writes: {
        setReminderSettings: async (p: DevReminderSettings) => {
          const next = p as Record<string, unknown>;
          if (next[kind.on] === true && settings[kind.on] === false) armed = true;
          if (next[kind.on] === false) armed = false;
          Object.assign(settings, next);
          patches.push(p);
        },
        subscribeHarnessPush: async (slot: 'nx' | 'food' | 'weigh', _k: unknown, label: string) => {
          const d = { id: harnessPushId(slot), label } as DevPushDevice;
          devices.push(d);
          calls.push(`subscribe ${slot}`);
          return d;
        },
        unsubscribePush: async (id: string) => void (devices = devices.filter((d) => d.id !== id)),
        removeHarnessStray: async (id: string) =>
          void (devices = devices.filter((d) => d.id !== id)),
        setNutritionTargets: async () => void calls.push('targets'),
        setFoodDay: async () => void calls.push('day'),
        setWeighIn: async (day: string, input: unknown) => {
          calls.push(`${input ? 'weigh' : 'clear'} ${day}`);
          if (input) weighIns.add(day);
          else weighIns.delete(day);
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, calls, patches, weighIns, left: () => devices };
}
const run = async (ctx: Ctx, id: string) => {
  const done = step(id).run(ctx);
  const settled = done.then(
    () => null,
    (e: unknown) => e,
  );
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const err = await settled;
  if (err) throw err as Error;
};

describe('fuel-nudges-fire', () => {
  it('the evening nudge: off first, then its new time and on in one write; the same again later that day', async () => {
    vi.setSystemTime(epochOf('21:10')); // past 20:30: a bare time change would wait for tomorrow
    const d = dev({ time: 'nudgeFuelProteinTime', on: 'nudgeFuelProtein' });
    await run(d.ctx, 'evening-fire');
    expect(d.patches[0]).toMatchObject({
      nudgeFuelProtein: false,
      nudgeStartHour: 21,
      nudgeEndHour: 23,
    });
    expect(d.patches[1]).toEqual({ nudgeFuelProteinTime: '21:12', nudgeFuelProtein: true });
    expect(d.patches[2]).toMatchObject({
      nudgeFuelProteinTime: '20:30',
      nudgeFuelProtein: true,
      nudgeJournal: false,
      nudgeFlux: false,
    });
    expect(d.left()).toEqual([]);
    const before = d.patches.length;
    await run(d.ctx, 'evening-fire');
    expect(d.patches[before]).toMatchObject({ nudgeFuelProtein: false });
    expect(d.patches[before + 1]).toEqual({
      nudgeFuelProteinTime: '21:22',
      nudgeFuelProtein: true,
    });
  });

  it('the weigh-in nudge: the last three days cleared of weigh-ins, the last one 3 days back', async () => {
    vi.setSystemTime(epochOf('13:00'));
    const d = dev({ time: 'nudgeFuelWeighInTime', on: 'nudgeFuelWeighIn' });
    d.weighIns.add('2026-12-16').add('2026-12-14');
    await run(d.ctx, 'weigh-in-fire');
    expect(d.calls).toEqual([
      'clear 2026-12-16',
      'clear 2026-12-14',
      'weigh 2026-12-13',
      'subscribe nx',
      'subscribe weigh',
    ]);
    expect(d.patches[1]).toEqual({ nudgeFuelWeighInTime: '13:02', nudgeFuelWeighIn: true });
  });

  it('too close to midnight: refused before anything is subscribed, the settings put back', async () => {
    vi.setSystemTime(epochOf('23:55'));
    const d = dev({ time: 'nudgeFuelProteinTime', on: 'nudgeFuelProtein' });
    await expect(run(d.ctx, 'evening-fire')).rejects.toThrow(/min of one day's nudge hours/);
    expect(d.calls).toEqual([]);
    expect(d.patches).toEqual([AFTER_FIRE]);
  });
});
