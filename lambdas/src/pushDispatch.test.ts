import { describe, expect, it, vi } from 'vitest';
import { occurrenceId, userDueEpoch } from '@aperture/shared';
import type { PushSub, Settings, Task } from '@aperture/shared';
import { BackendClient } from './backend';
import { InMemoryDoc } from './ddb/DocClient';
import { PushRegistry } from './ddb/pushRegistry';
import { Repo } from './ddb/repo';
import { liveWrites } from './ddb/writes';
import { InMemoryGoogle } from './google/gateway';
import { InMemoryPush } from './push/gateway';
import { handlePushTick, parseTickEvent, TICK_SAFETY_MS, tickDeadline } from './pushDispatch';
import { BODY_READ_MS, SEND_TIMEOUT_MS } from './push/livePush';

const NOW = userDueEpoch('2026-11-04', '14:00');
const APP = 'https://app.example';

// One user, one device, one task due now — what a real tick would send.
async function seeded() {
  const doc = new InMemoryDoc();
  const repo = new Repo(doc, liveWrites(doc), 'u1');
  await repo.putPushSub({
    id: 'S1',
    userId: 'u1',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    endpoint: 'https://web.push.apple.com/x',
    p256dh: 'k',
    auth: 'a',
    label: 'iPhone',
    lastOkAt: null,
    lastError: null,
    lastErrorAt: null,
  } satisfies PushSub);
  await new PushRegistry(doc, liveWrites(doc)).addUser('u1', 0);
  await repo.putTask({
    id: 'T1',
    userId: 'u1',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    title: 'x',
    status: 'backlog',
    dueDay: '2026-11-04',
    dueTime: '14:00',
  } as Task);
  return { doc, repo };
}

describe('push dispatch Lambda edge', () => {
  it('takes only the schedule\'s {"mode":"tick"}, refusing anything else before touching anything', () => {
    expect(parseTickEvent({ mode: 'tick' })).toEqual({});
    expect(parseTickEvent({ mode: 'tick', testMode: true, userId: 'ignored' })).toEqual({
      testMode: true,
    });
    expect(parseTickEvent({ mode: 'tick', testMode: 'yes' })).toEqual({});
    for (const bad of [null, undefined, {}, { mode: 'scheduled' }, 'tick'])
      expect(() => parseTickEvent(bad)).toThrow(/mode/);
  });

  it('a testMode event runs over both inert seams: nothing persists, the live gateway is never used', async () => {
    const { doc } = await seeded();
    const push = new InMemoryPush();
    const before = doc.snapshot();
    const report = await handlePushTick(
      doc,
      push,
      { mode: 'tick', testMode: true },
      { now: () => NOW, appUrl: APP, log: () => {} },
    );
    expect(report).toMatchObject({ users: 1, notifications: 1, delivered: 0 });
    expect(push.sends).toHaveLength(0);
    expect(doc.snapshot()).toEqual(before);
    await expect(handlePushTick(doc, push, { mode: 'scheduled' })).rejects.toThrow(/mode/);
    expect(doc.snapshot()).toEqual(before);
  });

  it('a testMode tick never reads a calendar for a due habit nudge; a real one does', async () => {
    const habitDue = async () => {
      const { doc, repo } = await seeded();
      await repo.putSettings({
        dayStartHour: 4,
        nudgeFlux: false,
        calendarShapeRefs: [{ accountSub: 'g1', calendarId: 'me@example.com' }],
      } as Settings);
      // First seen a gap ago: the Log nudge is due now.
      await repo.putPushHabitIf({ firstSeen: NOW - 3 * 3600_000, kinds: {}, updatedAt: 1 }, null);
      return doc;
    };
    const calls: number[] = [];
    const busy = async (_r: unknown, from: number) => (calls.push(from), []);
    const doc = await habitDue();
    const before = doc.snapshot();
    await handlePushTick(
      doc,
      new InMemoryPush(),
      { mode: 'tick', testMode: true },
      { now: () => NOW, appUrl: APP, log: () => {}, busy },
    );
    expect(calls).toEqual([]);
    expect(doc.snapshot()).toEqual(before);
    const push = new InMemoryPush();
    await handlePushTick(
      await habitDue(),
      push,
      { mode: 'tick' },
      { now: () => NOW, appUrl: APP, log: () => {}, busy },
    );
    expect(calls).toEqual([NOW]);
    expect(push.sends.map((x) => x.opts.topic)).toContain('habitJournal');
  });

  it('a real tick sends through the given gateway', async () => {
    const { doc, repo } = await seeded();
    const push = new InMemoryPush();
    await handlePushTick(
      doc,
      push,
      { mode: 'tick' },
      { now: () => NOW, appUrl: APP, log: () => {} },
    );
    expect(push.sends).toHaveLength(1);
    expect((await repo.getPushSub('S1'))?.lastOkAt).toBe(NOW);
  });

  // Repeating tasks on the clock (recurring.md → D10).
  const DAY = '2026-11-04';
  const START = userDueEpoch(DAY, '04:00');
  async function withSeries(over: Record<string, unknown> = {}) {
    const doc = new InMemoryDoc();
    const b = new BackendClient(new Repo(doc, liveWrites(doc), 'u1'), {
      userId: 'u1',
      now: () => START - 3600_000,
      pushRegistry: new PushRegistry(doc, liveWrites(doc)),
    });
    const s = await b.upsertSeries({
      title: 'Water the plants',
      categoryId: null,
      defaultEstimateMin: 10,
      rule: { kind: 'daily' },
      anchorDate: DAY,
      ...over,
    });
    return { doc, b, id: occurrenceId(s.id, DAY) };
  }
  const opts = (over: Record<string, unknown> = {}) => ({
    now: () => START,
    appUrl: APP,
    log: () => {},
    ...over,
  });
  const TICK = { mode: 'tick' };

  it('a tick past the day start creates the due occurrence, the app never opened and no device registered', async () => {
    const { doc, b, id } = await withSeries();
    await handlePushTick(doc, new InMemoryPush(), TICK, opts());
    expect(await b.listTasks()).toMatchObject([{ id, status: 'planned', seriesDay: DAY }]);
    expect(await b.listPlansForDay(DAY)).toMatchObject([{ taskId: id, plannedMinutes: 10 }]);
    expect(await b.peekDay(DAY)).toBeNull(); // only an open app writes the day
  });

  it('makes it with push not set up on the stage', async () => {
    const { doc, b } = await withSeries();
    const push = new InMemoryPush();
    push.readyAs = 'no-key';
    await handlePushTick(doc, push, TICK, opts());
    expect(await b.listTasks()).toHaveLength(1);
  });

  it('a tick with no day to make adds no read and no write', async () => {
    const { doc } = await withSeries();
    await handlePushTick(doc, new InMemoryPush(), TICK, opts());
    doc.queries.length = 0;
    doc.gets.length = 0;
    // The heartbeat is the tick's own, as before.
    const rows = () => doc.snapshot().filter((i) => i.SK !== 'health');
    const before = rows();
    await handlePushTick(doc, new InMemoryPush(), TICK, opts({ now: () => START + 60_000 }));
    expect(doc.queries).toEqual([
      { prefix: '', from: 'series#', to: 'user#\uffff', consistent: false },
    ]);
    expect(doc.gets.filter((g) => !g.key.includes('health'))).toEqual([]);
    expect(rows()).toEqual(before);
  });

  it('lists users and the clock in one read a tick; a failed one is tried again by the series pass', async () => {
    const ranges = (doc: InMemoryDoc) => doc.queries.filter((q) => q.from === 'series#').length;
    const { doc } = await seeded();
    await handlePushTick(doc, new InMemoryPush(), TICK, opts({ now: () => NOW }));
    expect(ranges(doc)).toBe(1);

    const due = await withSeries();
    const query = due.doc.query.bind(due.doc);
    let failed = false;
    due.doc.query = async (pk, prefix, o) => {
      if (!failed && o?.from === 'series#') {
        failed = true;
        throw new Error('throttled');
      }
      return query(pk, prefix, o);
    };
    await expect(handlePushTick(due.doc, new InMemoryPush(), TICK, opts())).rejects.toThrow(
      'throttled',
    );
    expect(await due.b.listTasks()).toHaveLength(1);
  });

  it('a testMode tick with a day due writes nothing and makes no event', async () => {
    const { doc } = await withSeries({ dueOffsetDays: 0, dueTime: '23:00' });
    const google = new InMemoryGoogle();
    const insert = vi.spyOn(google, 'insertEvent');
    const before = doc.snapshot();
    await handlePushTick(
      doc,
      new InMemoryPush(),
      { mode: 'tick', testMode: true },
      opts({ google }),
    );
    expect(doc.snapshot()).toEqual(before);
    expect(insert).not.toHaveBeenCalled();
  });

  it('reminders go first, and neither pass’s fault stops the other', async () => {
    const one = await seeded();
    await new PushRegistry(one.doc, liveWrites(one.doc)).armSeries('u1', 0);
    const push = new InMemoryPush();
    const order: string[] = [];
    const send = push.send.bind(push);
    vi.spyOn(push, 'send').mockImplementation((...a) => (order.push('send'), send(...a)));
    const settings = vi
      .spyOn(BackendClient.prototype, 'getSettings')
      .mockImplementation(async () => {
        order.push('series');
        throw new Error('series down');
      });
    try {
      await expect(handlePushTick(one.doc, push, TICK, opts({ now: () => NOW }))).rejects.toThrow(
        'series down',
      );
    } finally {
      settings.mockRestore();
    }
    expect(order).toEqual(['send', 'series']);

    const { doc, b } = await withSeries();
    const broken = new InMemoryPush();
    vi.spyOn(broken, 'readiness').mockRejectedValue(new Error('push down'));
    await expect(handlePushTick(doc, broken, TICK, opts())).rejects.toThrow('push down');
    expect(await b.listTasks()).toHaveLength(1);
  });

  it("the deadline is Lambda's remaining time less the safety margin; none without a context", () => {
    expect(tickDeadline({ getRemainingTimeInMillis: () => 20_000 }, 1_000)).toBe(
      1_000 + 20_000 - TICK_SAFETY_MS,
    );
    expect(tickDeadline(undefined, 1_000)).toBeUndefined();
    // A send started at the deadline still ends, stamps written, before the 20 s timeout; and 8 s are
    // left to start sends in.
    expect(TICK_SAFETY_MS).toBeGreaterThanOrEqual(SEND_TIMEOUT_MS + BODY_READ_MS + 1_500);
    expect(20_000 - TICK_SAFETY_MS).toBeGreaterThanOrEqual(8_000);
  });
});
