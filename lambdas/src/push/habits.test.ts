import { afterEach, describe, expect, it, vi } from 'vitest';
import { userDueEpoch } from '@aperture/shared';
import type { FluxSet, LogEntry, PushSub, Settings } from '@aperture/shared';
import { InMemoryDoc } from '../ddb/DocClient';
import { PushRegistry } from '../ddb/pushRegistry';
import { Repo } from '../ddb/repo';
import { liveWrites } from '../ddb/writes';
import { InMemoryPush } from './gateway';
import { BackendClient } from '../backend';
import { runPushTick } from './dispatch';
import { HABIT_BUSY_TIMEOUT_MS, liveBusyReader, noBusy } from './habits';
import type { BusyReader } from './habits';
import { nudgeSource } from './nudges';

const U = 'u1';
const APP = 'https://app.example';
const DAY = '2026-11-04';
const NEXT = '2026-11-05';
const AT = (hhmm: string, day = DAY) => userDueEpoch(day, hhmm);
const REF = { accountSub: 'g1', calendarId: 'me@example.com' };

const sub = (id: string, userId: string): PushSub => ({
  id,
  userId,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
  endpoint: `https://web.push.apple.com/secret-${id}`,
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  label: id,
  lastOkAt: null,
  lastError: null,
  lastErrorAt: null,
});
const entry = (at: number, day = DAY, userId = U): LogEntry => ({
  id: `L${at}`,
  userId,
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
  day,
  text: 'a synthetic line',
});
const set = (at: number, over: Partial<FluxSet> = {}): FluxSet =>
  ({
    id: `F${at}`,
    userId: U,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    day: DAY,
    exerciseId: 'chin-tuck',
    completedAt: at,
    stoppedEarly: false,
    ...over,
  }) as FluxSet;

function world(settings: Partial<Settings> = {}, busy: BusyReader = noBusy) {
  const doc = new InMemoryDoc();
  const writes = liveWrites(doc);
  const repo = (userId = U) => new Repo(doc, writes, userId);
  const registry = new PushRegistry(doc, writes);
  const push = new InMemoryPush();
  const logs: string[] = [];
  let clock = AT('07:00');
  const w = {
    doc,
    push,
    logs,
    repo,
    at: (ms: number) => void (clock = ms),
    tick: (ms?: number, over: { deadline?: number } = {}) => {
      if (ms !== undefined) clock = ms;
      return runPushTick(
        {
          doc,
          writes,
          push,
          now: () => clock,
          appUrl: APP,
          log: (l) => logs.push(l),
          busy,
          ...over,
        },
        [nudgeSource],
      );
    },
    async user(userId = U, over: Partial<Settings> = settings) {
      await repo(userId).putPushSub(sub(`S-${userId}`, userId));
      await registry.addUser(userId, 0);
      await repo(userId).putSettings({ dayStartHour: 4, ...over } as Settings);
    },
    // A user the poller first saw at 07:00, before the window: its first nudges come a full gap in.
    async seen(userId = U) {
      await w.user(userId);
      await w.tick(AT('07:00'));
    },
    notes: () =>
      push.sends.map((s) => (s.payload as { notification: Record<string, string> }).notification),
    reads: () => doc.queries.filter((q) => q.prefix === 'log#' || q.prefix === 'flux#').length,
    events: () => logs.map((l) => (JSON.parse(l) as { event: string }).event),
  };
  return w;
}

const LOG_ONLY = { nudgeFlux: false } as const;
const FLUX_ONLY = { nudgeJournal: false } as const;

afterEach(() => vi.useRealTimers());

describe('habit nudges — Log', () => {
  it('fires a gap into the window with facts-only copy, opening Log’s capture box', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.tick(AT('10:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('11:00'));
    expect(w.notes()).toEqual([
      expect.objectContaining({
        title: 'Log',
        body: '0 entries today',
        navigate: `${APP}/log?capture=log`,
        tag: 'habitJournal',
      }),
    ]);
    // The next one is a gap after the send.
    await w.tick(AT('13:59'));
    expect(w.push.sends).toHaveLength(1);
    await w.tick(AT('14:00'));
    expect(w.push.sends).toHaveLength(2);
  });

  it('an entry resets the gap: no nudge at the old due time, one a gap after the entry', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putLog(entry(AT('10:00')));
    await w.tick(AT('11:00'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('12:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('13:00'));
    expect(w.notes()[0]!.body).toBe('Last log 3h ago · 1 entry today');
  });

  it('counts only today’s bucket, and a deleted entry is no activity', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putLog({ ...entry(AT('10:00')), deletedAt: AT('10:05') });
    await w.repo().putLog(entry(AT('23:50', '2026-11-03'), '2026-11-03'));
    await w.tick(AT('11:00'));
    expect(w.notes()[0]!.body).toBe('Last log 11h ago · 0 entries today');
  });

  it('a quiet second tick asks for exactly the range read', async () => {
    const w = world({ calendarShapeRefs: [REF] }, async () => {
      throw new Error('no calendar read on a quiet tick');
    });
    await w.seen();
    await w.tick(AT('09:00')); // the cached due times: 11:00 and 12:20
    const stamp = (await w.repo().listPushRows()).habit?.updatedAt;
    w.doc.queries.length = 0;
    await w.tick(AT('10:30'));
    // Every tick's own: the device rows, the poller's rows, and the remind index — nothing of Log, Flux or Fuel.
    expect(w.doc.queries.map((q) => q.prefix).filter((p) => /log#|flux#|fuel#/.test(p))).toEqual(
      [],
    );
    expect(w.doc.queries.filter((q) => q.from?.startsWith('pq#')).length).toBe(1);
    expect((await w.repo().listPushRows()).habit?.updatedAt).toBe(stamp);
    expect(w.events()).toEqual([]);
    expect(w.push.sends).toHaveLength(0);
  });

  it('reads the activity once when the cache says due, then trusts the moved due time', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putLog(entry(AT('10:00')));
    const before = w.reads();
    await w.tick(AT('11:00'));
    expect(w.reads()).toBe(before + 1);
    await w.tick(AT('12:00'));
    expect(w.reads()).toBe(before + 1);
  });

  it('first sight anchors at now: a deploy mid-window never pings at once', async () => {
    const w = world(LOG_ONLY);
    await w.user();
    await w.tick(AT('14:00'));
    expect(w.push.sends).toHaveLength(0);
    expect((await w.repo().listPushRows()).habit).toMatchObject({ firstSeen: AT('14:00') });
    await w.tick(AT('16:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('17:00'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('nothing before the window starts or once it has ended', async () => {
    const w = world({ ...LOG_ONLY, nudgeJournalGapHours: 1 });
    await w.seen();
    await w.tick(AT('08:30'));
    expect(w.push.sends).toHaveLength(0); // due 09:00
    const late = world({ ...LOG_ONLY, nudgeStartHour: 8, nudgeEndHour: 10 });
    await late.seen();
    for (const t of ['10:00', '11:00', '15:00']) await late.tick(AT(t));
    expect(late.push.sends).toHaveLength(0); // 08:00 + 3 h is past 10:00
  });

  it('stops at 6 a day and starts again the next day', async () => {
    const w = world({ ...LOG_ONLY, nudgeJournalGapHours: 1 });
    await w.seen();
    for (let h = 9; h <= 20; h++) await w.tick(AT(`${String(h).padStart(2, '0')}:00`));
    expect(w.push.sends).toHaveLength(6);
    await w.tick(AT('09:00', NEXT));
    expect(w.push.sends).toHaveLength(7);
  });

  it('two ticks on one stale snapshot make one notification', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    const before = await w.repo().listPushRows();
    await w.tick(AT('11:00'));
    // The second tick read its rows before the first wrote any: no sent row, the old state.
    const stale = vi.spyOn(Repo.prototype, 'listPushRows').mockResolvedValueOnce(before);
    try {
      await w.tick(AT('11:00') + 30_000);
    } finally {
      stale.mockRestore();
    }
    expect(w.push.sends).toHaveLength(1);
    await w.tick(AT('11:01'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('a lost state write logs habit_state_lost, still sends once, and the next tick repeats nothing', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putLog(entry(AT('08:00'))); // due 11:00, with a state to write
    const lose = vi.spyOn(Repo.prototype, 'putPushHabitIf').mockResolvedValueOnce(false);
    try {
      await w.tick(AT('11:00'));
    } finally {
      lose.mockRestore();
    }
    expect(w.events()).toContain('habit_state_lost');
    expect(w.push.sends).toHaveLength(1);
    await w.tick(AT('11:01'));
    await w.tick(AT('13:59'));
    expect(w.push.sends).toHaveLength(1);
    await w.tick(AT('14:00'));
    expect(w.push.sends).toHaveLength(2);
  });

  it('time up before the read: nothing read, nothing written, due again next tick', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    const stamp = (await w.repo().listPushRows()).habit?.updatedAt;
    const before = w.reads();
    // The tick's time runs out while it reads its rows.
    const rows = Repo.prototype.listPushRows;
    const slow = vi.spyOn(Repo.prototype, 'listPushRows').mockImplementationOnce(async function (
      this: Repo,
    ) {
      const got = await rows.call(this);
      w.at(AT('11:00') + 20_000);
      return got;
    });
    try {
      await w.tick(AT('11:00'), { deadline: AT('11:00') + 10_000 });
    } finally {
      slow.mockRestore();
    }
    expect(w.reads()).toBe(before);
    expect((await w.repo().listPushRows()).habit?.updatedAt).toBe(stamp);
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('11:01'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('due 75 min ago still goes; a tick later it is dropped', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.tick(AT('12:15')); // due 11:00
    expect(w.push.sends).toHaveLength(1);
    const late = world(LOG_ONLY);
    await late.seen();
    await late.tick(AT('12:16'));
    expect(late.push.sends).toHaveLength(0);
    expect(late.events()).toContain('habit_dropped');
  });

  it('more than 75 min late: dropped, never caught up, and the gap starts again', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.tick(AT('12:16')); // due 11:00, 76 min ago
    expect(w.push.sends).toHaveLength(0);
    expect(w.events()).toContain('habit_dropped');
    await w.tick(AT('15:15'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('15:16'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('the newest entry deleted: the nudge it was holding back goes at its time, not dropped as late (P1R1-27)', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putLog(entry(AT('10:00')));
    await w.tick(AT('11:00')); // reads 10:00
    await w.repo().putLog(entry(AT('12:30')));
    await w.tick(AT('13:00')); // reads 12:30: due 15:30
    const app = new BackendClient(w.repo(), { userId: U, now: () => AT('15:00') });
    await app.deleteLogEntry(`L${AT('12:30')}`);
    await w.tick(AT('15:29'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('15:30')); // the 10:00 one alone was due at 13:00, 150 min ago
    expect(w.events()).not.toContain('habit_dropped');
    expect(w.notes().map((n) => n.body)).toEqual(['Last log 5h ago · 1 entry today']);
    await w.tick(AT('15:31'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('switched off: nothing fires and nothing is read', async () => {
    const w = world({ nudgeJournal: false, nudgeFlux: false });
    await w.seen();
    for (const t of ['11:00', '12:20', '16:40']) await w.tick(AT(t));
    expect(w.push.sends).toHaveLength(0);
    expect(w.reads()).toBe(0);
    expect((await w.repo().listPushRows()).habit).toBeNull();
  });

  it('switched back on: the first nudge is a full gap after the arm time', async () => {
    const w = world(LOG_ONLY);
    await w.seen();
    await w.repo().putPushArm({ nudgeJournal: AT('12:00'), updatedAt: AT('12:00') });
    await w.tick(AT('14:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('15:00'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('a gap shortened mid-day: the next Log nudge is a full gap after the change', async () => {
    const w = world({ ...LOG_ONLY, nudgeJournalGapHours: 8 });
    await w.seen();
    const app = new BackendClient(w.repo(), { userId: U, now: () => AT('09:30') });
    await app.updateSettings({ nudgeJournalGapHours: 1 }); // from the hours' start, 09:00 would be overdue now
    await w.tick(AT('09:30'));
    await w.tick(AT('10:29'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('10:30'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('hours from midnight with a 4am day start: nothing before 4am, and the Flux count is that day’s', async () => {
    const w = world({ nudgeStartHour: 0, nudgeEndHour: 24, nudgeJournalGapHours: 1 });
    await w.user();
    await w.tick(AT('00:30', '2026-11-03')); // seen a day earlier
    await w.repo().putFluxSetIfAbsent(set(AT('23:00', '2026-11-03'), { day: '2026-11-03' }));
    await w.repo().putFluxSetIfAbsent(set(AT('01:00'), { day: '2026-11-03' }));
    for (const t of ['00:30', '01:30', '02:30', '03:30', '04:59']) await w.tick(AT(t));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('05:00'));
    expect(w.notes().map((n) => n.title)).toEqual(['Log']);
    await w.tick(AT('10:40')); // Flux: 4am + a third of the 20 h left
    expect(w.notes().find((n) => n.title === 'Flux')?.body).toBe('0 of 2 today');
  });

  it('hours ending at midnight: one due at 23:59 goes just after midnight and counts for the day it was due', async () => {
    const w = world({ ...LOG_ONLY, nudgeEndHour: 24 });
    await w.seen();
    await w.repo().putLog(entry(AT('20:59') + 30_000));
    await w.tick(AT('21:30')); // caches the 23:59:30 due time
    await w.tick(AT('23:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('00:00', NEXT) + 5_000);
    expect(w.notes().map((n) => n.body)).toEqual(['Last log 3h ago · 1 entry today']);
    await w.tick(AT('00:01', NEXT) + 5_000);
    expect(w.push.sends).toHaveLength(1);
  });

  it('one user’s entry and state leave another’s gap alone', async () => {
    const w = world(LOG_ONLY);
    await w.seen('A');
    await w.seen('B');
    await w.repo('A').putLog(entry(AT('10:00'), DAY, 'A'));
    await w.tick(AT('11:00'));
    expect(w.push.sends.map((s) => s.target.endpoint.slice(-3))).toEqual(['S-B']);
  });
});

describe('habit nudges — calendar hold', () => {
  const ev = (from: string, to: string) => ({ startMs: AT(from), endMs: AT(to) });
  const reader = (events: { startMs: number; endMs: number }[]) => {
    const calls: [number, number][] = [];
    const read: BusyReader = async (_refs, from, to) => {
      calls.push([from, to]);
      return events;
    };
    return { read, calls };
  };
  const withCal = { ...LOG_ONLY, calendarShapeRefs: [REF] };

  it('a nudge due in an event goes at its end; Google is read once, for [due, due + 45 min]', async () => {
    const r = reader([ev('10:30', '11:20')]);
    const w = world(withCal, r.read);
    await w.seen();
    await w.tick(AT('11:00'));
    await w.tick(AT('11:19'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('11:20'));
    expect(w.push.sends).toHaveLength(1);
    expect(r.calls).toEqual([[AT('11:00'), AT('11:45')]]);
  });

  it('a long event holds it 45 min at most — moved, never skipped', async () => {
    const w = world(withCal, reader([ev('10:00', '15:00')]).read);
    await w.seen();
    await w.tick(AT('11:00'));
    await w.tick(AT('11:44'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('11:45'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('an entry made during the hold cancels the held nudge', async () => {
    const w = world(withCal, reader([ev('10:30', '11:30')]).read);
    await w.seen();
    await w.tick(AT('11:00'));
    await w.repo().putLog(entry(AT('11:10')));
    await w.tick(AT('11:30'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('14:10'));
    expect(w.push.sends).toHaveLength(1);
  });

  it('a lapsed sign-in or any failure reads as free: sent at the due time, logged', async () => {
    const failing: BusyReader = async () => {
      throw Object.assign(new Error('invalid_grant'), { name: 'InvalidGrantError' });
    };
    const w = world(withCal, failing);
    await w.seen();
    await w.tick(AT('11:00'));
    expect(w.push.sends).toHaveLength(1);
    expect(
      w.logs.some((l) => l.includes('habit_busy_free') && l.includes('InvalidGrantError')),
    ).toBe(true);
  });

  it('a hold to an event that ends after midnight goes at midnight, in the grace', async () => {
    const end = AT('01:00', NEXT);
    const w = world({ ...withCal, nudgeEndHour: 24 }, async () => [
      { startMs: AT('23:00'), endMs: end },
    ]);
    await w.seen();
    await w.repo().putLog(entry(AT('20:30')));
    await w.tick(AT('21:00'));
    await w.tick(AT('23:30')); // due in the event; 45 min would run past the hours
    await w.tick(AT('23:59'));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('00:00', NEXT));
    expect(w.push.sends).toHaveLength(1);
  });

  it('a calendar read that lands after the cap logs nothing more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let land = () => {};
    const slow = liveBusyReader({
      listBusy: () =>
        new Promise((_, reject) => {
          land = () => reject(Object.assign(new Error('x'), { name: 'InvalidGrantError' }));
        }),
    });
    const w = world(withCal, slow);
    await w.seen();
    const ticking = w.tick(AT('11:00'));
    await vi.advanceTimersByTimeAsync(HABIT_BUSY_TIMEOUT_MS);
    await ticking;
    const busyLines = () => w.events().filter((e) => e === 'habit_busy_free');
    expect(busyLines()).toHaveLength(1); // the timeout's own line
    land();
    await vi.advanceTimersByTimeAsync(1);
    expect(busyLines()).toHaveLength(1);
  });

  it('a read past 3 s reads as free', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world(withCal, () => new Promise(() => {}));
    await w.seen();
    const ticking = w.tick(AT('11:00'));
    await vi.advanceTimersByTimeAsync(HABIT_BUSY_TIMEOUT_MS);
    await ticking;
    expect(w.push.sends).toHaveLength(1);
    expect(w.events()).toContain('habit_busy_free');
  });

  it('the newest entry deleted before a nudge held by an event: it still goes at the event’s end', async () => {
    const w = world(withCal, reader([ev('15:00', '16:10')]).read);
    await w.seen();
    await w.repo().putLog(entry(AT('10:00')));
    await w.tick(AT('11:00'));
    await w.repo().putLog(entry(AT('12:30')));
    await w.tick(AT('13:00')); // due 15:30
    const app = new BackendClient(w.repo(), { userId: U, now: () => AT('15:00') });
    await app.deleteLogEntry(`L${AT('12:30')}`);
    for (const t of ['15:30', '16:09']) await w.tick(AT(t));
    expect(w.push.sends).toHaveLength(0);
    await w.tick(AT('16:10'));
    expect(w.push.sends).toHaveLength(1);
    expect(w.events()).not.toContain('habit_dropped');
  });

  it('two nudges due in one tick share the 3 s: a stuck calendar costs the tick that once (P1R1-28)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let asked = 0;
    const w = world({ calendarShapeRefs: [REF], nudgeJournalGapHours: 4 }, () => {
      asked++;
      return new Promise(() => {});
    });
    await w.seen();
    let done = false;
    const ticking = w.tick(AT('12:20')).then(() => void (done = true)); // Log from 12:00, Flux from 12:20
    await vi.advanceTimersByTimeAsync(HABIT_BUSY_TIMEOUT_MS);
    for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(0);
    const after3s = done;
    await vi.advanceTimersByTimeAsync(HABIT_BUSY_TIMEOUT_MS); // so a second wait can't hang the test
    await ticking;
    expect(after3s).toBe(true);
    expect(asked).toBe(1);
    expect(w.notes().map((n) => n.title)).toEqual(['Log', 'Flux']);
  });

  it('no calendar: no read at all', async () => {
    const r = reader([ev('10:30', '11:20')]);
    const w = world(LOG_ONLY, r.read);
    await w.seen();
    await w.tick(AT('11:00'));
    expect(w.push.sends).toHaveLength(1);
    expect(r.calls).toHaveLength(0);
  });

  it('the live reader reads every calendar; a failing account is free and named in a log line', async () => {
    const lines: string[] = [];
    const read = liveBusyReader({
      listBusy: async (accountSub) => {
        if (accountSub === 'g2') throw Object.assign(new Error('x'), { name: 'InvalidGrantError' });
        return { intervals: [ev('10:00', '11:00')], allDayCount: 0 };
      },
    });
    const got = await read(
      [REF, { accountSub: 'g2', calendarId: 'b@example.com' }],
      0,
      1,
      (l) => void lines.push(l),
    );
    expect(got).toEqual([ev('10:00', '11:00')]);
    expect(lines).toEqual([
      JSON.stringify({ event: 'habit_busy_free', name: 'InvalidGrantError' }),
    ]);
  });
});

describe('habit nudges — Flux', () => {
  it('nudges toward the target, opening Flux, and a session pushes the next one back', async () => {
    const w = world(FLUX_ONLY);
    await w.seen();
    await w.repo().putFluxSetIfAbsent(set(AT('12:00')));
    await w.tick(AT('12:20'));
    expect(w.push.sends).toHaveLength(0); // due 12:00 + 4h20
    await w.tick(AT('16:20'));
    expect(w.notes()).toEqual([
      expect.objectContaining({ title: 'Flux', body: '1 of 2 today', navigate: `${APP}/flux` }),
    ]);
  });

  it('stops once the target’s sessions are done; stopped-early sets count, deleted ones don’t', async () => {
    const w = world(FLUX_ONLY);
    await w.seen();
    await w.repo().putFluxSetIfAbsent(set(AT('09:00'), { stoppedEarly: true }));
    await w.repo().putFluxSetIfAbsent(set(AT('09:10')));
    await w.repo().putFluxSetIfAbsent(set(AT('10:00')));
    await w.repo().putFluxSetIfAbsent(set(AT('10:01'), { deletedAt: AT('10:02') }));
    for (const t of ['12:20', '14:20', '16:40', '20:59']) await w.tick(AT(t));
    // 09:00 (stopped early) and 09:10 are one session, 10:00 a second: the target of 2 is met.
    expect(w.push.sends).toHaveLength(0);
  });

  it('hours that start before the day does still nudge toward the whole target', async () => {
    const w = world({ ...FLUX_ONLY, nudgeStartHour: 0, nudgeEndHour: 8 });
    await w.user();
    await w.tick(AT('00:00'));
    for (let t = AT('04:00'); t <= AT('08:00'); t += 20 * 60_000) await w.tick(t);
    expect(w.push.sends).toHaveLength(2); // 4am–8am: 05:20 and 06:40
  });

  it('never more than the target in a day', async () => {
    const w = world({ ...FLUX_ONLY, nudgeStartHour: 0, nudgeEndHour: 24, nudgeFluxTarget: 2 });
    await w.user();
    await w.tick(AT('00:00'));
    for (let h = 1; h <= 23; h++) await w.tick(AT(`${String(h).padStart(2, '0')}:00`));
    expect(w.push.sends).toHaveLength(2); // 10:40 and 17:20, from the 4am day start
  });
});
