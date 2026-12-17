import { describe, expect, it } from 'vitest';
import type { DevPushDevice, DevPushStatus } from './api';
import { REMINDER_KEYS } from './api';
import { AFTER_FIRE, ALL_KINDS_OFF, dropWindow, fireSlot, fireWindow } from './nudgeFire';
import { droppedForKeys } from './scenarios/timed-reminders';

// 2026-12-16 in LA (UTC−8).
const la = (hms: string) => new Date(`2026-12-16T${hms}-08:00`);
const T0 = la('13:00:00').getTime();
const MIN = 60_000;
const device = { id: 'd1', label: 'Devcheck food x' } as DevPushDevice;
const keeper = { id: 'k1', label: 'Devcheck keeper x' } as DevPushDevice;
const DROPPED = `keeper x · ${droppedForKeys(device.label)} — subscribe it again`;

// A clock that only sleeping moves, and a status read off it.
function rig(at: (now: number) => { gone?: boolean; keeperGone?: boolean; line?: string | null }) {
  let now = T0;
  const reads: number[] = [];
  return {
    reads,
    deps: {
      now: () => now,
      sleep: async (ms: number) => void (now += ms),
      log: () => {},
      status: async () => {
        reads.push(now);
        const s = at(now);
        return {
          devices: [...(s.keeperGone ? [] : [keeper]), ...(s.gone ? [] : [device])],
          poller: { lastError: s.line ?? null },
        } as DevPushStatus;
      },
    },
  };
}
const wait = (r: ReturnType<typeof rig>, earliest = T0 + 20 * MIN) =>
  dropWindow(r.deps, { device, keeper, earliest, latest: earliest + 150_000, never: 'a cap' });

describe('dropWindow (P1R1-20)', () => {
  it('answers when the device went, named on the health line, in its window; checked every 5 min until then', async () => {
    const due = T0 + 20 * MIN;
    const r = rig((now) => (now >= due + 40_000 ? { gone: true, line: DROPPED } : {}));
    const at = await wait(r, due);
    expect(at).toBeGreaterThanOrEqual(due + 40_000);
    expect(at).toBeLessThan(due + 44_000);
    expect(r.reads.slice(0, 4).map((t) => (t - T0) / MIN)).toEqual([5, 10, 15, 19]);
  });

  it('refuses an early drop, hours before or in the last minute', async () => {
    const due = T0 + 20 * MIN;
    for (const went of [T0 + 7 * MIN, due - 20_000]) {
      const r = rig((now) => (now >= went ? { gone: true, line: DROPPED } : {}));
      await expect(wait(r, due)).rejects.toThrow(/before its nudge was due/);
    }
  });

  it('refuses a drop the health line doesn’t name, or names for another device', async () => {
    for (const line of [null, `${droppedForKeys('Devcheck weigh x')} — subscribe it again`]) {
      const r = rig((now) => (now >= T0 + 20 * MIN ? { gone: true, line } : {}));
      await expect(wait(r)).rejects.toThrow(/went, but the health line says/);
    }
  });

  it('never sent: fails at the end of the window with what else it could be', async () => {
    const r = rig(() => ({}));
    await expect(wait(r)).rejects.toThrow(/was never sent to by .*Also possible: a cap/);
    expect(r.deps.now() - T0).toBeLessThan(23 * MIN);
  });

  it('the keeper gone, or a stage that can’t send, ends the wait at once', async () => {
    await expect(wait(rig(() => ({ keeperGone: true })))).rejects.toThrow(/the keeper device went/);
    const off = rig(() => ({ line: 'No push key — reminders are off' }));
    await expect(wait(off)).rejects.toThrow(/the stage can't send/);
    expect(off.reads).toHaveLength(1);
  });
});

describe('fireWindow, fireSlot', () => {
  const opts = { hours: 2, needMs: 72.5 * MIN };
  it('a start in the last minute the refusal names is taken, whatever its seconds (P1R1-30)', () => {
    expect(fireWindow(la('22:47:40'), 4, opts)).toEqual({ start: 22, end: 24 });
    expect(fireWindow(la('22:48:00'), 4, opts)).toEqual({
      refused:
        "the chain needs 73 min of one day's nudge hours: start it between 04:00 and 22:47 LA (now 22:48)",
    });
    expect(fireWindow(la('03:59:59'), 4, opts)).toHaveProperty('refused');
  });

  it('the slot is the first whole minute at least the lead away, on the LA clock', () => {
    expect(fireSlot(la('13:00:30'), 100_000)).toEqual({
      at: la('13:03:00').getTime(),
      time: '13:03',
    });
    expect(fireSlot(la('13:58:20'), 100_000)).toEqual({
      at: la('14:00:00').getTime(),
      time: '14:00',
    });
  });
});

it('before a fire every kind is off; after it all are back but Log and Flux, numbers and times at their defaults (P1R1-30)', () => {
  expect(ALL_KINDS_OFF).toEqual(Object.fromEntries(REMINDER_KEYS.map((k) => [k, false])));
  expect(AFTER_FIRE).toEqual({
    ...Object.fromEntries(REMINDER_KEYS.map((k) => [k, true])),
    nudgeJournal: false,
    nudgeFlux: false,
    nudgeStartHour: 8,
    nudgeEndHour: 21,
    nudgeJournalGapHours: 3,
    nudgeFluxTarget: 2,
    nudgeFuelLogTime: '19:00',
    nudgeFuelProteinTime: '20:30',
    nudgeFuelWeighInTime: '08:00',
  });
});
