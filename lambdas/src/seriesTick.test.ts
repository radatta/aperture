import { describe, expect, it, vi } from 'vitest';
import { addDays, occurrenceId, userDueEpoch } from '@aperture/shared';
import type { UpsertSeriesInput } from '@aperture/shared';
import { BackendClient } from './backend';
import { InMemoryDoc } from './ddb/DocClient';
import { pk as userPk, PUSH_PK, pushSk, sk } from './ddb/keys';
import { PushRegistry } from './ddb/pushRegistry';
import { Repo } from './ddb/repo';
import { liveWrites } from './ddb/writes';
import type { Writes } from './ddb/writes';
import { InMemoryGoogle } from './google/gateway';
import { runSeriesTick, SERIES_PASS_MIN_MS } from './seriesTick';

const D = '2026-11-02'; // a Monday
const daily = (over: Partial<UpsertSeriesInput> = {}): UpsertSeriesInput => ({
  title: 'Stretch',
  categoryId: null,
  defaultEstimateMin: 10,
  rule: { kind: 'daily' },
  anchorDate: D,
  ...over,
});

function setup() {
  const doc = new InMemoryDoc();
  const google = new InMemoryGoogle();
  const lines: Record<string, unknown>[] = [];
  let now = userDueEpoch(D, '12:00');
  const clock = () => now;
  const at = (day: string, hhmm: string) => void (now = userDueEpoch(day, hhmm));
  const client = (userId = 'u1') =>
    new BackendClient(new Repo(doc, liveWrites(doc), userId), {
      userId,
      now: clock,
      google,
      stateSecret: 'test-secret',
      pushRegistry: new PushRegistry(doc, liveWrites(doc)),
    });
  const tick = (over: { writes?: Writes; remaining?: () => number } = {}) =>
    runSeriesTick({
      doc,
      writes: liveWrites(doc),
      google,
      now: clock,
      rows: async () => (await new PushRegistry(doc, liveWrites(doc)).listTick()).series,
      log: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
      ...over,
    });
  const row = (userId = 'u1') => doc.get(PUSH_PK, pushSk.series(userId));
  const count = async (seriesId: string, userId = 'u1') => {
    const n: Record<string, number> = {};
    for (const t of await client(userId).listTasks())
      if (t.seriesId === seriesId) n[t.status] = (n[t.status] ?? 0) + 1;
    return n;
  };
  return { doc, google, lines, at, clock, client, tick, row, count };
}

describe('the series clock', () => {
  it('makes each day’s occurrences with the app never opened, and unopened days leave what opened ones would', async () => {
    const { at, client, tick, count } = setup();
    const b = client();
    const each = await b.upsertSeries(daily());
    const weekly = await b.upsertSeries(
      daily({ title: 'Report', rule: { kind: 'weekly', daysOfWeek: [1] } }),
    );
    const monthly = await b.upsertSeries(
      daily({ title: 'Bill', rule: { kind: 'monthly', day: 2 } }),
    );
    const run = async (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        at(addDays(D, i), i === 0 ? '12:00' : '04:00');
        await tick();
      }
    };
    await run(0, 1);
    expect(await count(each.id)).toEqual({ planned: 1 });
    expect(await count(weekly.id)).toEqual({ planned: 1 });
    expect(await count(monthly.id)).toEqual({ planned: 1 });
    await run(1, 7); // through Sunday
    expect(await count(each.id)).toEqual({ planned: 1, cancelled: 6 });
    expect(await count(weekly.id)).toEqual({ backlog: 1 });
    expect(await count(monthly.id)).toEqual({ backlog: 1 });
    await run(7, 31); // through 2026-12-02, the bill's day again
    expect(await count(each.id)).toEqual({ planned: 1, cancelled: 30 });
    expect(await count(weekly.id)).toEqual({ backlog: 5 });
    expect(await count(monthly.id)).toEqual({ backlog: 1, planned: 1 });
    // The app was never opened: no day says it was.
    for (let i = 0; i < 31; i++) expect(await b.peekDay(addDays(D, i))).toBeNull();
  });

  it('keeps two users’ occurrences apart', async () => {
    const { client, tick, count } = setup();
    const mine = await client('u1').upsertSeries(daily());
    const theirs = await client('u2').upsertSeries(daily({ title: 'Other' }));
    await tick();
    expect(await count(mine.id, 'u1')).toEqual({ planned: 1 });
    expect(await count(theirs.id, 'u2')).toEqual({ planned: 1 });
    expect(await client('u1').listTasks()).toHaveLength(1);
    expect(await client('u2').listTasks()).toHaveLength(1);
  });

  it('starts a day at the user’s day start in their zone, and once', async () => {
    const { doc, at, client, tick, row, lines } = setup();
    const b = client();
    await b.upsertSeries(daily());
    await tick();
    expect(await row()).toMatchObject({
      doneDay: D,
      nextAt: userDueEpoch(addDays(D, 1), '04:00'),
    });
    lines.length = 0;
    at(addDays(D, 1), '03:59');
    const before = doc.snapshot();
    await tick();
    expect(doc.snapshot()).toEqual(before);
    at(addDays(D, 1), '04:00');
    await tick();
    at(addDays(D, 1), '04:01');
    const made = doc.snapshot();
    await tick();
    expect(doc.snapshot()).toEqual(made);
    expect(lines).toEqual([{ event: 'series_day', day: addDays(D, 1), marked: true }]);
  });

  // The app day turns four hours after midnight, so at 05:00 and 03:00 on the clock on these two days.
  it.each([
    ['spring forward', '2027-03-14', '04:59', '05:00'],
    ['fall back', '2026-11-01', '02:59', '03:00'],
  ])(
    'a clock change (%s) makes the day once, as it turns, and writes nothing before',
    async (_n, day, before, turns) => {
      const { doc, at, client, tick, lines } = setup();
      const eve = addDays(day, -1);
      at(eve, '12:00');
      const b = client();
      await b.upsertSeries(daily({ anchorDate: eve }));
      await tick();
      lines.length = 0;
      at(day, before);
      const quiet = doc.snapshot();
      await tick();
      expect(doc.snapshot()).toEqual(quiet);
      at(day, turns);
      await tick();
      expect(lines.map((l) => l.day)).toEqual([day]);
      for (const t of ['05:01', '12:00']) {
        at(day, t);
        await tick();
      }
      at(addDays(day, 1), '04:00');
      await tick();
      expect(lines.map((l) => l.day)).toEqual([day, addDays(day, 1)]);
    },
  );

  it('a later day start moves the next pass, and never repeats or skips a day', async () => {
    const { at, client, tick, row, lines } = setup();
    const b = client();
    await b.upsertSeries(daily());
    await tick();
    await b.updateSettings({ dayStartHour: 6 });
    lines.length = 0;
    at(addDays(D, 1), '04:00'); // the old start: still yesterday now
    await tick();
    expect(lines).toEqual([]);
    expect(await row()).toMatchObject({ doneDay: D, nextAt: userDueEpoch(addDays(D, 1), '06:00') });
    at(addDays(D, 1), '06:00');
    await tick();
    expect(lines).toEqual([{ event: 'series_day', day: addDays(D, 1), marked: true }]);
  });

  it('an earlier day start counts from the next day, not at the old hour once more', async () => {
    const { at, client, tick, row, lines } = setup();
    const b = client();
    await b.updateSettings({ dayStartHour: 8 });
    const s = await b.upsertSeries(daily());
    await tick();
    expect(await row()).toMatchObject({ nextAt: userDueEpoch(addDays(D, 1), '08:00') });
    at(D, '21:00');
    await b.updateSettings({ dayStartHour: 4 });
    await tick();
    lines.length = 0;
    at(addDays(D, 1), '04:00');
    await tick();
    expect(lines).toEqual([{ event: 'series_day', day: addDays(D, 1), marked: true }]);
    const days = (await b.listTasks()).filter((t) => t.seriesId === s.id).map((t) => t.seriesDay);
    expect(days.sort()).toEqual([D, addDays(D, 1)]);
  });

  it('a settings read that lags behind an earlier day start does not bring the old hour back', async () => {
    const { doc, at, client, tick, row, lines } = setup();
    const b = client();
    await b.updateSettings({ dayStartHour: 8 });
    await b.upsertSeries(daily());
    await tick();
    const key = [userPk('u1'), sk.settings()] as const;
    const old = await doc.get(...key, { consistent: true });
    at(addDays(D, 1), '06:00'); // still D by the old hour
    await b.updateSettings({ dayStartHour: 4 });
    lines.length = 0;
    doc.staleNextGets(...key, old, 5);
    await tick();
    expect(lines).toEqual([{ event: 'series_day', day: addDays(D, 1), marked: true }]);
    expect(await row()).toMatchObject({ nextAt: userDueEpoch(addDays(D, 2), '04:00') });
  });

  it('a settings save that moves no hour earlier, or with no series, leaves the clock alone', async () => {
    const { client, tick, row } = setup();
    await client('none').updateSettings({ dayStartHour: 2 });
    expect(await row('none')).toBeNull();
    const b = client();
    await b.upsertSeries(daily());
    await tick();
    const marked = await row();
    await b.updateSettings({ dayStartHour: 4 });
    await b.updateSettings({ dayStartHour: 6 });
    expect(await row()).toEqual(marked);
  });

  // The calendar work gets what the tick has left, not a fixed 3 s that slow reads could use up first.
  it.each([
    ['19 s left: the event is made', 19_000, true],
    ['14 s left: no call starts that could not finish', 14_000, false],
  ])('task reads that take 5 s, %s', async (_n, left, event) => {
    const { doc, client, tick } = setup();
    const b = client();
    await b.completeGoogleConnect('A');
    const s = await b.upsertSeries(daily({ dueOffsetDays: 0, dueTime: '23:00' }));
    const t0 = Date.now();
    let spent = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => t0 + spent);
    const query = doc.query.bind(doc);
    doc.query = async (pk, prefix, o) => {
      if (prefix === 'task#') spent += 2_500;
      return query(pk, prefix, o);
    };
    try {
      await tick({ remaining: () => left - spent });
    } finally {
      clock.mockRestore();
    }
    const [t] = (await b.listTasks()).filter((x) => x.seriesId === s.id);
    expect(Boolean(t!.gcalEventId)).toBe(event);
    expect(Boolean(t!.gcalSyncError)).toBe(!event);
  });

  it('the calendar’s time runs from the start of the pass: its settings read spends it too', async () => {
    const { doc, client, tick } = setup();
    const b = client();
    await b.completeGoogleConnect('A');
    const s = await b.upsertSeries(daily({ dueOffsetDays: 0, dueTime: '23:00' }));
    const t0 = Date.now();
    let spent = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => t0 + spent);
    let reads = 0;
    const get = doc.get.bind(doc);
    doc.get = async (pk, key, o) => {
      if (key === sk.settings() && ++reads === 2) spent += 5_000; // openDay's own
      return get(pk, key, o);
    };
    try {
      await tick({ remaining: () => 14_000 - spent }); // 9 s left after it
    } finally {
      clock.mockRestore();
    }
    const [t] = (await b.listTasks()).filter((x) => x.seriesId === s.id);
    expect(t).toMatchObject({ gcalSyncError: expect.stringContaining('not attempted') as string });
    expect(t!.gcalEventId ?? null).toBeNull();
  });

  it('an outage across the day start is caught up the same day; a whole missed day stays missed', async () => {
    const { at, client, tick } = setup();
    const b = client();
    const s = await b.upsertSeries(daily());
    await tick();
    at(addDays(D, 3), '15:30'); // nothing ran for two days and a half
    await tick();
    const days = (await b.listTasks()).filter((t) => t.seriesId === s.id).map((t) => t.seriesDay);
    expect(days.sort()).toEqual([D, addDays(D, 3)]);
  });

  it.each(['plan', 'task', 'mark'] as const)(
    'a pass that fails at the %s is not marked, and the next tick finishes it with one of each',
    async (where) => {
      const { doc, client, tick, row, lines } = setup();
      const b = client();
      const s = await b.upsertSeries(daily());
      const live = liveWrites(doc);
      const prefix = { plan: 'plan#', task: 'task#', mark: 'series#' }[where];
      const writes: Writes = {
        ...live,
        putIf: async (item, v) => {
          if (item.SK.startsWith(prefix)) throw new Error('throttled');
          return live.putIf(item, v);
        },
      };
      await expect(tick({ writes })).rejects.toThrow('throttled');
      expect((await row())!.doneDay).toBeNull();
      expect(lines).toEqual([{ event: 'series_failed', name: 'Error' }]);
      await tick();
      expect((await row())!.doneDay).toBe(D);
      const id = occurrenceId(s.id, D);
      expect((await b.listTasks()).map((t) => [t.id, t.status])).toEqual([[id, 'planned']]);
      expect((await b.listPlansForDay(D)).map((p) => p.taskId)).toEqual([id]);
    },
  );

  it('one user’s fault never stops the next, and still fails the tick', async () => {
    const { doc, client, tick, count } = setup();
    await client('u1').upsertSeries(daily());
    const s2 = await client('u2').upsertSeries(daily());
    const live = liveWrites(doc);
    const writes: Writes = {
      ...live,
      putIf: async (item, v) => {
        if (item.PK === 'u#u1') throw new Error('throttled');
        return live.putIf(item, v);
      },
    };
    await expect(tick({ writes })).rejects.toThrow('throttled');
    expect(await count(s2.id, 'u2')).toEqual({ planned: 1 });
  });

  it('a series saved while a pass runs refuses its mark, so the next tick makes that one too', async () => {
    const { doc, client, tick, row, lines, count, clock } = setup();
    const b = client();
    await b.upsertSeries(daily());
    let late: Awaited<ReturnType<BackendClient['upsertSeries']>> | null = null;
    const live = liveWrites(doc);
    const writes: Writes = {
      ...live,
      putIf: async (item, v) => {
        if (item.SK.startsWith('series#') && !late) {
          late = await b.upsertSeries(daily({ title: 'Late' }));
          // the same millisecond would read as the same version
          await live.put({ ...(await row())!, updatedAt: clock() + 1 });
        }
        return live.putIf(item, v);
      },
    };
    await tick({ writes });
    expect(lines).toEqual([{ event: 'series_day', day: D, marked: false }]);
    expect(await count(late!.id)).toEqual({});
    await tick();
    expect(await count(late!.id)).toEqual({ planned: 1 });
    expect((await row())!.doneDay).toBe(D);
  });

  it('a series edited after its occurrence was made gets no second one', async () => {
    const { client, tick, row } = setup();
    const b = client();
    const s = await b.upsertSeries(daily());
    await tick();
    await b.upsertSeries({ ...daily({ title: 'Stretch more' }), id: s.id });
    expect((await row())!.doneDay).toBeNull(); // the edit made the pass due again
    await tick();
    expect((await b.listTasks()).map((t) => t.title)).toEqual(['Stretch']);
    expect((await row())!.doneDay).toBe(D);
  });

  it('starts no pass without the time to finish it', async () => {
    const { doc, client, tick, lines } = setup();
    const b = client();
    await b.upsertSeries(daily());
    const before = doc.snapshot();
    await tick({ remaining: () => SERIES_PASS_MIN_MS - 1 });
    expect(doc.snapshot()).toEqual(before);
    expect(lines).toEqual([{ event: 'series_deferred' }]);
    await tick({ remaining: () => SERIES_PASS_MIN_MS });
    expect(await b.listTasks()).toHaveLength(1);
  });

  it('writes only what the poller’s grant allows: no batch, no atomic add', async () => {
    const { doc, google, at, client, tick, count } = setup();
    const b = client();
    await b.completeGoogleConnect('A');
    const s = await b.upsertSeries(daily());
    await b.upsertSeries(daily({ title: 'Quiz', dueOffsetDays: 0, dueTime: '23:00' }));
    const no = async (): Promise<never> => {
      throw new Error('AccessDenied');
    };
    const writes: Writes = { ...liveWrites(doc), batchPut: no, add: no };
    await tick({ writes });
    at(addDays(D, 1), '04:00');
    await tick({ writes }); // a sweep with a move in it
    expect(await count(s.id)).toEqual({ planned: 1, cancelled: 1 });
    expect(google.events.size).toBe(2);
  });

  it('a timed occurrence gets its event; a dead calendar leaves the Retry note and the day is still done', async () => {
    const { google, at, client, tick, row } = setup();
    const b = client();
    await b.completeGoogleConnect('A');
    await b.upsertSeries(daily({ title: 'Quiz', dueOffsetDays: 0, dueTime: '23:00' }));
    await tick();
    const on = async (day: string) => (await b.listTasks()).find((t) => t.seriesDay === day)!;
    expect(google.events.get((await on(D)).gcalEventId!)).toMatchObject({ title: 'Quiz' });
    google.markDead('A');
    at(addDays(D, 1), '04:00');
    await tick();
    expect((await on(addDays(D, 1))).gcalSyncError).toBeTruthy();
    expect((await row())!.doneDay).toBe(addDays(D, 1));
    expect(google.events.size).toBe(1);
  });
});
