import { describe, expect, it, vi } from 'vitest';
import { InMemoryDoc, type Item } from './ddb/DocClient';
import { PushRegistry } from './ddb/pushRegistry';
import { Repo } from './ddb/repo';
import { liveWrites, noopWrites } from './ddb/writes';
import { sk } from './ddb/keys';
import { toEntity } from './ddb/mapping';
import { BackendClient } from './backend';
import { handleRpc } from './handler';
import { fakePresigner } from './s3/presigner';
import { fakeObjectStore } from './s3/objects';
import type { Presigner } from './s3/presigner';
import {
  occurrenceId,
  ulid,
  USER_TIME_ZONE,
  zonedEpoch,
  type PomodoroSession,
  type RecordFluxSetInput,
  type Task,
} from '@aperture/shared';

// Noon LA on 2026-08-04: the day the getDay cases read (a future day is refused).
const AUG_4_NOON = zonedEpoch('2026-08-04', '12:00', USER_TIME_ZONE);

// The contract suite proves list-level behavior against both impls, but it can't tell a soft-delete from a
// hard one — both just make the row vanish from the list. TECH.md's tech-debt ledger asks any new delete
// path to prove the difference, so this reaches under the facade: after deleteStory the row is still in the
// table with a tombstone (recoverable / export-auditable), yet filtered out of listStories.
describe('backend story soft-delete', () => {
  it('tombstones the row — kept in the table, gone from the list', async () => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => clock,
    });

    const s = await backend.createStory({ title: 'To be deleted' });
    clock += 1000;
    await backend.deleteStory(s.id);

    // Still physically present, with a tombstone — not hard-deleted.
    const raw = await doc.get('u#local', sk.story(s.id));
    expect(raw).toBeTruthy();
    expect(raw!.deletedAt).not.toBeNull();

    // But filtered out of the live list.
    expect((await backend.listStories()).map((x) => x.id)).not.toContain(s.id);
  });
});

// The respawn fix (recurring.md D4) on the Lambda's own path: an occurrence's identity is (series, day), so
// getDay after removePlan spawns nothing — however many times it runs — and the one task goes to backlog.
describe('backend recurrence', () => {
  it('getDay twice after removePlan spawns no second occurrence', async () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => AUG_4_NOON, // reads 2026-08-04, which getDay refuses from a 2023 clock
    });
    const series = await backend.upsertSeries({
      title: 'Weekly report',
      categoryId: null,
      defaultEstimateMin: 60,
      rule: { kind: 'daily' },
      anchorDate: '2026-08-01',
      dueOffsetDays: 1,
    });
    await backend.getDay('2026-08-04');
    const [plan] = await backend.listPlansForDay('2026-08-04');
    await backend.removePlan(plan!.id);
    await backend.getDay('2026-08-04');
    await backend.getDay('2026-08-04');
    const mine = (await backend.listTasks()).filter((t) => t.seriesId === series.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      status: 'backlog',
      seriesDay: '2026-08-04',
      dueDay: '2026-08-05',
    });
    expect(await backend.listPlansForDay('2026-08-04')).toHaveLength(0);
  });

  const dailyInput = {
    title: 'Stretch',
    categoryId: null,
    defaultEstimateMin: 10,
    rule: { kind: 'daily' as const },
    anchorDate: '2026-08-01',
  };

  it('a load that makes today’s daily drops yesterday’s, even while the task list lags', async () => {
    const doc = new InMemoryDoc();
    let now = AUG_4_NOON - 24 * 3600_000;
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => now,
    });
    const s = await backend.upsertSeries(dailyInput);
    await backend.getDay('2026-08-03');
    now = AUG_4_NOON;
    // The new copy stays invisible to eventual list reads, whatever its id.
    const query = doc.query.bind(doc);
    doc.query = async (pk, prefix, opts) => {
      const rows = await query(pk, prefix, opts);
      return opts?.consistent ? rows : rows.filter((r) => r.seriesDay !== '2026-08-04');
    };
    await backend.getDay('2026-08-04');
    doc.query = query;
    const by = Object.fromEntries(
      (await backend.listTasks())
        .filter((t) => t.seriesId === s.id)
        .map((t) => [t.seriesDay, t.status]),
    );
    expect(by).toEqual({ '2026-08-03': 'cancelled', '2026-08-04': 'planned' });
  });

  // The clock's pass (openDay) and a load racing: the other one runs whole just before each write of the first.
  it.each(['plan', 'task'] as const)(
    'two spawners racing at the %s write leave one planned task and one row',
    async (where) => {
      const doc = new InMemoryDoc();
      const live = liveWrites(doc);
      const by = (ms: number) => ({ userId: 'local', now: () => AUG_4_NOON + ms });
      const load = new BackendClient(new Repo(doc, live, 'local'), by(0));
      const s = await load.upsertSeries(dailyInput);
      const id = occurrenceId(s.id, '2026-08-04');
      let raced = false;
      const clock = new BackendClient(
        new Repo(
          doc,
          {
            ...live,
            putIf: async (item, v) => {
              if (!raced && item.SK.startsWith(`${where}#`)) {
                raced = true;
                await load.getDay('2026-08-04');
              }
              return live.putIf(item, v);
            },
          },
          'local',
        ),
        by(1),
      );
      await clock.openDay('2026-08-04');
      expect(raced).toBe(true);
      expect((await load.listTasks()).map((t) => [t.id, t.status])).toEqual([[id, 'planned']]);
      const plans = await load.listPlansForDay('2026-08-04');
      expect(plans.map((p) => p.taskId)).toEqual([id]);
      // The first write of each stands: the loser never writes over it.
      expect((await load.getTask(id))!.createdAt).toBe(AUG_4_NOON);
      expect(plans[0]!.createdAt).toBe(AUG_4_NOON + (where === 'plan' ? 0 : 1));
    },
  );

  it('the plan row is there before the task, so a sweep between the two finds nothing to move', async () => {
    const doc = new InMemoryDoc();
    const live = liveWrites(doc);
    const order: string[] = [];
    const backend = new BackendClient(
      new Repo(
        doc,
        {
          ...live,
          putIf: async (item, v) => {
            order.push(item.SK.split('#')[0]!);
            return live.putIf(item, v);
          },
        },
        'local',
      ),
      { userId: 'local', now: () => AUG_4_NOON },
    );
    await backend.upsertSeries(dailyInput);
    order.length = 0;
    await backend.openDay('2026-08-04');
    expect(order).toEqual(['plan', 'task']);
  });

  it('an occurrence from before fixed ids still counts as the day’s', async () => {
    const doc = new InMemoryDoc();
    const repo = new Repo(doc, liveWrites(doc), 'local');
    const backend = new BackendClient(repo, { userId: 'local', now: () => AUG_4_NOON });
    const s = await backend.upsertSeries(dailyInput);
    await backend.getDay('2026-08-04');
    const made = (await backend.listTasks())[0]!;
    await doc.delete('u#local', sk.task(made.id));
    await repo.putTask({ ...made, id: ulid() });
    await backend.getDay('2026-08-04');
    expect((await backend.listTasks()).filter((t) => t.seriesId === s.id)).toHaveLength(1);
  });

  it('two first loads racing to the clock leave the row the first wrote', async () => {
    const doc = new InMemoryDoc();
    const live = liveWrites(doc);
    const first = new PushRegistry(doc, live);
    const second = new PushRegistry(doc, {
      ...live,
      putIf: async (item, v) => {
        await first.ensureSeries('u1', 1);
        return live.putIf(item, v);
      },
    });
    await second.ensureSeries('u1', 2);
    expect((await first.listTick()).series).toMatchObject([{ userId: 'u1', updatedAt: 1 }]);
  });

  it('the day’s first load puts a user with a series on the clock, once; a user with none gets no row', async () => {
    const doc = new InMemoryDoc();
    const registry = new PushRegistry(doc, liveWrites(doc));
    const at = (userId: string, pushRegistry?: PushRegistry) =>
      new BackendClient(new Repo(doc, liveWrites(doc), userId), {
        userId,
        now: () => AUG_4_NOON,
        pushRegistry,
      });
    await at('old').upsertSeries(dailyInput); // saved before there was a clock
    const clocked = async () => (await registry.listTick()).series.map((r) => r.userId);
    expect(await clocked()).toEqual([]);
    await at('none', registry).getDay('2026-08-04');
    expect(await clocked()).toEqual([]);
    await at('old', registry).getDay('2026-08-04');
    const [row] = (await registry.listTick()).series;
    expect(row).toMatchObject({ userId: 'old', doneDay: null, nextAt: 0 });
    // Marked by a pass: later loads, of this day and the next, leave it be.
    expect(await registry.markSeries(row!, '2026-08-04', 123, AUG_4_NOON)).toBe(true);
    await at('old', registry).getDay('2026-08-04');
    await at('old', registry).getDay('2026-08-03');
    expect((await registry.listTick()).series).toMatchObject([
      { doneDay: '2026-08-04', nextAt: 123 },
    ]);
  });

  it('a clock write that fails never fails the series save or the load', async () => {
    const doc = new InMemoryDoc();
    const registry = new PushRegistry(doc, {
      ...liveWrites(doc),
      put: async () => Promise.reject(new Error('throttled')),
      putIf: async () => Promise.reject(new Error('throttled')),
    });
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => AUG_4_NOON,
      pushRegistry: registry,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await backend.upsertSeries(dailyInput);
    await backend.getDay('2026-08-04');
    const lines = log.mock.calls.map(([l]) => JSON.parse(l as string) as unknown);
    log.mockRestore();
    expect(lines).toEqual([
      { event: 'series_clock_failed', how: 'armSeries', name: 'Error' },
      { event: 'series_clock_failed', how: 'ensureSeries', name: 'Error' },
    ]);
    expect(await backend.listTasks()).toHaveLength(1);
  });

  // getDay's series pass and its stale sweep read the same `task#` rows: the sweep reuses the pass's list, with
  // whatever it spawned added.
  it('getDay reads task# once when the due series has spawned, and sweeps as before', async () => {
    const doc = new InMemoryDoc();
    const repo = new Repo(doc, liveWrites(doc), 'local');
    const backend = new BackendClient(repo, {
      userId: 'local',
      now: () => AUG_4_NOON,
    });
    const series = await backend.upsertSeries({
      title: 'Weekly report',
      categoryId: null,
      defaultEstimateMin: 60,
      rule: { kind: 'daily' },
      anchorDate: '2026-08-01',
    });
    const stale = await backend.createTask({ title: 'left over' });
    // Planned with no plan row today or later: the sweep moves it back to the backlog.
    const strand = async () =>
      repo.putTask({ ...(await repo.getTask(stale.id))!, status: 'planned' });
    await strand();

    const taskReads = async (f: () => Promise<unknown>) => {
      doc.queries.length = 0;
      await f();
      return doc.queries.filter((q) => q.prefix === sk.taskPrefix()).length;
    };
    // The spawn: its two reads (eventual, then consistent). The sweep judges the second, plus what was made.
    expect(await taskReads(() => backend.getDay('2026-08-04'))).toBe(2);
    const occ = (await backend.listTasks()).filter((t) => t.seriesId === series.id);
    expect(occ.map((t) => t.status)).toEqual(['planned']);
    expect((await backend.getTask(stale.id))?.status).toBe('backlog');

    await strand();
    const before = (await backend.listTasks()).map((t) => [t.id, t.status]);
    // Steady state: one read, shared, and the sweep still moves the stale task.
    expect(await taskReads(() => backend.getDay('2026-08-04'))).toBe(1);
    expect((await backend.getTask(stale.id))?.status).toBe('backlog');
    expect((await backend.listTasks()).map((t) => [t.id, t.status])).toEqual(
      before.map(([id, st]) => [id, id === stale.id ? 'backlog' : st]),
    );
  });

  // A stored rule no write path accepts (a monthly day outside 1–31, a kind this build doesn't know — a newer
  // build's row after a rollback) is never due, and the day's load still returns with its neighbours spawned.
  it('getDay skips a stored series with a bad monthly day or an unknown kind; the rest still spawn (recurring D9)', async () => {
    const doc = new InMemoryDoc();
    const repo = new Repo(doc, liveWrites(doc), 'local');
    const backend = new BackendClient(repo, { userId: 'local', now: () => AUG_4_NOON });
    const base = {
      categoryId: null,
      defaultEstimateMin: null,
      rule: { kind: 'daily' as const },
      anchorDate: '2026-08-01',
    };
    const daily = await backend.upsertSeries({ ...base, title: 'Every day' });
    for (const [title, rule] of [
      ['bad day', { kind: 'monthly', day: 99 }],
      ['unknown kind', { kind: 'yearly' }],
    ] as const) {
      const s = await backend.upsertSeries({ ...base, title });
      await repo.putSeries({ ...s, rule: rule as unknown as typeof s.rule });
    }
    await expect(backend.getDay('2026-08-04')).resolves.toBeDefined();
    expect((await backend.listTasks()).map((t) => t.seriesId)).toEqual([daily.id]);
  });

  // deleteSeries is a tombstone (TECH.md asks every new delete path to prove soft, not hard), and the row
  // then reads as gone to every series write — a stop or edit after it is Not found, as the stub answers.
  it('deleteSeries tombstones the template and later series writes answer Not found', async () => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => clock,
    });
    const input = {
      title: 'Weekly report',
      categoryId: null,
      defaultEstimateMin: 60,
      rule: { kind: 'daily' } as const,
      anchorDate: '2026-08-01',
    };
    const s = await backend.upsertSeries(input);
    clock += 1000;
    await backend.deleteSeries(s.id);
    const raw = await doc.get('u#local', sk.series(s.id));
    expect(raw?.deletedAt).toBe(clock);
    expect(await backend.listSeries()).toEqual([]);
    await expect(backend.deactivateSeries(s.id)).rejects.toThrow(/Not found/);
    await expect(backend.upsertSeries({ ...input, id: s.id })).rejects.toThrow(/Not found/);
    clock += 1000;
    await backend.deleteSeries(s.id); // idempotent: the tombstone keeps its first stamp
    expect((await doc.get('u#local', sk.series(s.id)))?.deletedAt).toBe(clock - 1000);
  });
});

describe('backend attachments', () => {
  const setup = (userId = 'local') => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const objects = fakeObjectStore();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), userId), {
      userId,
      now: () => clock,
      presigner: fakePresigner(),
      objects,
    });
    return { doc, backend, objects, tick: (ms: number) => (clock += ms) };
  };

  it('keys the S3 object by user + task + id, never the filename', async () => {
    const { backend } = setup();
    const task = await backend.createTask({ title: 'has a file' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'secret quarterly report.pdf',
      contentType: 'application/pdf',
      size: 100,
    });
    expect(attachment.s3Key).toBe(`u/local/${task.id}/${attachment.id}`);
    expect(attachment.s3Key).not.toContain('secret');
  });

  it('tombstones on delete — kept in the table, gone from the list', async () => {
    const { doc, backend, objects, tick } = setup();
    const task = await backend.createTask({ title: 't' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await backend.confirmAttachment(attachment.id);
    tick(1000);
    await backend.deleteAttachment(attachment.id);

    const raw = await doc.get('u#local', sk.attach(task.id, attachment.id));
    expect(raw).toBeTruthy(); // the metadata row stays, tombstoned (recoverable / export-auditable)
    expect(raw!.deletedAt).not.toBeNull();
    expect(await backend.listAttachments(task.id)).toHaveLength(0);
    expect(objects.deleted).toEqual([attachment.s3Key]); // the bytes go
  });

  it('a failed S3 delete throws and leaves the row live, so a retry finishes it', async () => {
    const { doc, backend, objects } = setup();
    const task = await backend.createTask({ title: 't' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await backend.confirmAttachment(attachment.id);
    objects.failNext = new Error('AccessDenied');
    await expect(backend.deleteAttachment(attachment.id)).rejects.toThrow('AccessDenied');
    expect((await doc.get('u#local', sk.attach(task.id, attachment.id)))!.deletedAt).toBeNull();
    expect((await backend.listAttachments(task.id)).map((a) => a.id)).toEqual([attachment.id]);

    await backend.deleteAttachment(attachment.id);
    expect(objects.deleted).toEqual([attachment.s3Key]);
    expect(await backend.listAttachments(task.id)).toHaveLength(0);
  });

  it('makes no S3 call for an unknown or already-deleted id', async () => {
    const { backend, objects } = setup();
    const task = await backend.createTask({ title: 't' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await backend.deleteAttachment(attachment.id);
    await backend.deleteAttachment(attachment.id);
    await backend.deleteAttachment('nope');
    expect(objects.deleted).toEqual([attachment.s3Key]);
  });

  it('throws on delete when no object store is configured — never skips the bytes', async () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      presigner: fakePresigner(),
    });
    const task = await backend.createTask({ title: 't' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await expect(backend.deleteAttachment(attachment.id)).rejects.toThrow('no object store');
    expect(await backend.listAttachments()).toHaveLength(0); // pending, never listed
    expect((await doc.get('u#local', sk.attach(task.id, attachment.id)))!.deletedAt).toBeNull();
  });

  it('keeps a task’s attachments after the task is cancelled (cancel ≠ delete)', async () => {
    const { backend } = setup();
    const task = await backend.createTask({ title: 'to cancel' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await backend.confirmAttachment(attachment.id);
    await backend.transitionTask(task.id, 'cancelled');
    // A cancelled task is still a record; its files stay attached. A future deleteTask is what would
    // cascade-tombstone them — see localNotes/pr2-delete-task.md.
    expect((await backend.listAttachments(task.id)).map((a) => a.id)).toEqual([attachment.id]);
  });

  it('does not leak an attachment across users (confirm on another user’s id 404s)', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const alice = new BackendClient(new Repo(doc, liveWrites(doc), 'alice'), {
      userId: 'alice',
      now,
      presigner: fakePresigner(),
    });
    const task = await alice.createTask({ title: 'alice task' });
    const { attachment } = await alice.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await alice.confirmAttachment(attachment.id);

    // Bob goes through the real RPC dispatch against the same table but his own partition → not found.
    await expect(
      handleRpc(
        doc,
        { userId: 'bob', method: 'confirmAttachment', args: [attachment.id], now },
        { presigner: fakePresigner() },
      ),
    ).rejects.toThrow();
  });

  it('signs inline disposition for viewable types and a download for the rest', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const seen: string[] = [];
    const presigner: Presigner = {
      putUrl: async (k) => `fake://put/${k}`,
      getUrl: async (k, _t, d) => {
        seen.push(d);
        return `fake://get/${k}`;
      },
    };
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now,
      presigner,
    });
    const task = await backend.createTask({ title: 'files' });
    const md = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'notes.md',
      contentType: 'text/markdown',
      size: 10,
    });
    await backend.confirmAttachment(md.attachment.id);
    const svg = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'logo.svg',
      contentType: 'image/svg+xml',
      size: 10,
    });
    await backend.confirmAttachment(svg.attachment.id);

    await backend.getAttachmentDownloadUrl(md.attachment.id);
    await backend.getAttachmentDownloadUrl(svg.attachment.id);
    expect(seen[0]).toBe('inline'); // text/markdown renders in the tab
    expect(seen[1]).toMatch(/^attachment; filename\*=UTF-8''/); // svg is forced to download
  });
});

describe('backend task delete', () => {
  const setup = (userId = 'local') => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const objects = fakeObjectStore();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), userId), {
      userId,
      now: () => clock,
      presigner: fakePresigner(),
      objects,
    });
    return { doc, backend, objects, tick: (ms: number) => (clock += ms) };
  };

  it('tombstones the task, its plans, and its attachment metadata — kept in the table, gone from every list', async () => {
    const { doc, backend, tick } = setup();
    const task = await backend.createTask({ title: 'doomed' });
    const plan = await backend.upsertPlan({
      taskId: task.id,
      day: '2026-08-04',
      plannedMinutes: 30,
      order: 1,
    });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.png',
      contentType: 'image/png',
      size: 10,
    });
    await backend.confirmAttachment(attachment.id);

    const before = doc.size;
    tick(1000);
    await backend.deleteTask(task.id);

    // Nothing hard-deleted: every row still physically present, now tombstoned.
    expect(doc.size).toBe(before);
    const rawTask = await doc.get('u#local', sk.task(task.id));
    const rawPlan = await doc.get('u#local', sk.plan('2026-08-04', 1, plan.id));
    const rawAttach = await doc.get('u#local', sk.attach(task.id, attachment.id));
    expect(rawTask!.deletedAt).not.toBeNull();
    expect(rawPlan!.deletedAt).not.toBeNull();
    expect(rawAttach!.deletedAt).not.toBeNull();

    // But gone from every live list + read.
    expect(await backend.getTask(task.id)).toBeNull();
    expect(await backend.listPlansForDay('2026-08-04')).toHaveLength(0);
    expect(await backend.listAttachments(task.id)).toHaveLength(0);
  });

  it('deletes the bytes of every attachment — ready, pending, and on its parts', async () => {
    const { backend, objects } = setup();
    const parent = await backend.createTask({ title: 'parent' });
    const part = await backend.createTask({ title: 'part', parentId: parent.id });
    const add = (taskId: string, filename: string) =>
      backend.createAttachmentUploadUrl({ taskId, filename, contentType: 'text/plain', size: 5 });
    const ready = (await add(parent.id, 'ready.txt')).attachment;
    await backend.confirmAttachment(ready.id);
    const pending = (await add(parent.id, 'pending.txt')).attachment; // never confirmed
    const onPart = (await add(part.id, 'part.txt')).attachment;
    await backend.confirmAttachment(onPart.id);

    await backend.deleteTask(parent.id);
    expect([...objects.deleted].sort()).toEqual([ready.s3Key, pending.s3Key, onPart.s3Key].sort());
    expect(await backend.getTask(part.id)).toBeNull();
  });

  it('a failed S3 delete touches nothing else — task, plans intact; the retry completes the cascade', async () => {
    const { backend, objects } = setup();
    const task = await backend.createTask({ title: 'retry me' });
    await backend.upsertPlan({ taskId: task.id, day: '2026-08-04', plannedMinutes: 30, order: 1 });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.txt',
      contentType: 'text/plain',
      size: 5,
    });
    await backend.confirmAttachment(attachment.id);
    objects.failNext = new Error('SlowDown');
    await expect(backend.deleteTask(task.id)).rejects.toThrow('SlowDown');
    expect(await backend.getTask(task.id)).not.toBeNull();
    expect(await backend.listPlansForDay('2026-08-04')).toHaveLength(1); // bytes go before the plans
    expect(await backend.listAttachments(task.id)).toHaveLength(1);

    await backend.deleteTask(task.id);
    expect(await backend.getTask(task.id)).toBeNull();
    expect(await backend.listPlansForDay('2026-08-04')).toHaveLength(0);
    expect(objects.deleted).toEqual([attachment.s3Key]);
  });

  it('reads the attachments strongly, so a just-deleted file isn’t deleted twice', async () => {
    const { doc, backend, objects } = setup();
    const task = await backend.createTask({ title: 'fresh file' });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: task.id,
      filename: 'a.txt',
      contentType: 'text/plain',
      size: 5,
    });
    const key = sk.attach(task.id, attachment.id);
    const live = await doc.get('u#local', key);
    doc.staleNextQueries('u#local', key, live, 20); // an eventual read keeps seeing the live copy
    await backend.deleteTask(task.id);
    expect(objects.deleted).toEqual([attachment.s3Key]);
    expect((await doc.get('u#local', key))!.deletedAt).not.toBeNull();
  });

  it('a failed S3 delete on a part leaves the parent and every part alive', async () => {
    const { backend, objects } = setup();
    const parent = await backend.createTask({ title: 'parent' });
    const a = await backend.createTask({ title: 'a', parentId: parent.id });
    const b = await backend.createTask({ title: 'b', parentId: parent.id });
    const { attachment } = await backend.createAttachmentUploadUrl({
      taskId: b.id,
      filename: 'b.txt',
      contentType: 'text/plain',
      size: 5,
    });
    objects.failNext = new Error('AccessDenied');
    await expect(backend.deleteTask(parent.id)).rejects.toThrow('AccessDenied');
    for (const t of [parent, a, b]) expect(await backend.getTask(t.id)).not.toBeNull();

    await backend.deleteTask(parent.id);
    for (const t of [parent, a, b]) expect(await backend.getTask(t.id)).toBeNull();
    expect(objects.deleted).toEqual([attachment.s3Key]);
  });

  it('is a no-op on an unknown or already-deleted id', async () => {
    const { backend } = setup();
    await expect(backend.deleteTask('nope')).resolves.toBeUndefined();
    const task = await backend.createTask({ title: 'once' });
    await backend.deleteTask(task.id);
    await expect(backend.deleteTask(task.id)).resolves.toBeUndefined(); // second delete idempotent
  });

  it('persists nothing under noopWrites (testMode safety)', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const live = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now,
    });
    const task = await live.createTask({ title: 'survives' });

    const noop = new BackendClient(new Repo(doc, noopWrites(), 'local'), { userId: 'local', now });
    await noop.deleteTask(task.id);

    expect(await live.getTask(task.id)).not.toBeNull(); // nothing tombstoned
  });

  it('persists nothing under noopWrites on the parent + parts paths either', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const live = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now,
    });
    const p = await live.createTask({ title: 'P2', estimateMin: 60 });
    const a = await live.createTask({ title: 'a', estimateMin: 30 });
    const solo = await live.createTask({ title: 'solo', estimateMin: 30 });
    const before = JSON.stringify(await live.exportData());

    const noop = new BackendClient(new Repo(doc, noopWrites(), 'local'), { userId: 'local', now });
    // Some of these fail part-way under noop (a write that "landed" can't be read back) — what matters
    // is that none of them leaves anything behind.
    const attempts: (() => Promise<unknown>)[] = [
      () => noop.createTasks([{ title: 'part', parentId: p.id }]),
      () => noop.setTaskParent(a.id, p.id),
      () =>
        noop.splitTask(solo.id, { finish: 'keep', followUp: { title: 'rest', estimateMin: 10 } }),
      () => noop.transitionTask(p.id, 'cancelled'),
      () => noop.deleteTask(p.id),
    ];
    for (const attempt of attempts) await attempt().catch(() => undefined);

    expect(JSON.stringify(await live.exportData())).toBe(before);
  });
});

// Flux sets (D47): what the contract suite can't see — the row stays in the table on delete, a smoke request
// writes nothing, and a concurrent retry that wins the conditional write is returned rather than overwritten.
describe('backend flux sets', () => {
  const setup = () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const live = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now,
    });
    const noop = new BackendClient(new Repo(doc, noopWrites(), 'local'), { userId: 'local', now });
    return { doc, live, noop };
  };
  const input = (id: string): RecordFluxSetInput => ({
    id,
    day: '2026-10-20',
    exerciseId: 'chin-tuck',
    kind: 'holdAtTarget',
    side: null,
    condition: null,
    count: 10,
    rom: { pitch: 8, yaw: 1, roll: 1 },
    calibrated: true,
    delegate: 'CPU',
    durationSec: 120,
    completedAt: 1_700_000_000_000,
    repTaskId: null,
    stoppedEarly: false,
    planned: 10,
  });

  it('a delete tombstones the row under flux#<day>#<id> — kept in the table, gone from the list', async () => {
    const { doc, live } = setup();
    const set = await live.recordFluxSet(input(ulid()));
    await live.deleteFluxSet(set.id);
    const raw = await doc.get('u#local', sk.flux('2026-10-20', set.id));
    expect(raw?.deletedAt).toBe(1_700_000_000_000);
    expect(await live.listFluxSets()).toEqual([]);
  });

  it('persists nothing under noopWrites', async () => {
    const { live, noop } = setup();
    const kept = await live.recordFluxSet(input(ulid()));
    await noop.recordFluxSet(input(ulid()));
    await noop.deleteFluxSet(kept.id);
    expect((await live.listFluxSets()).map((s) => s.id)).toEqual([kept.id]);
  });

  it('a delete right after the save finds the row, read strongly', async () => {
    const { doc, live } = setup();
    const set = await live.recordFluxSet(input(ulid()));
    doc.staleNextQueries('u#local', sk.flux(set.day, set.id), null, 5); // not visible to an eventual read yet
    await live.deleteFluxSet(set.id);
    const row = await new Repo(doc, liveWrites(doc), 'local').findFluxSet(set.id, {
      consistent: true,
    });
    expect(row?.deletedAt).toBe(1_700_000_000_000);
  });

  it('a retry that loses the conditional write returns the row that won, read strongly', async () => {
    const { doc, live } = setup();
    const id = ulid();
    const winner = { ...input(id), count: 7 };
    doc.interceptNextPutIf('u#local', sk.flux('2026-10-20', id), () => {
      // The winner isn't visible to an eventual read yet — only a consistent one finds it.
      doc.staleNextQueries('u#local', sk.flux('2026-10-20', id), null, 5);
      doc.putNow({
        PK: 'u#local',
        SK: sk.flux('2026-10-20', id),
        ...winner,
        avgPeakDeg: null,
        avgErrorDeg: null,
        userId: 'local',
        createdAt: 1,
        updatedAt: 1,
        deletedAt: null,
      });
    });
    const got = await live.recordFluxSet(input(id));
    expect(got.count).toBe(7);
    expect(await live.listFluxSets()).toEqual([]); // an eventual read still misses it — the case above
  });
});

// Rows written before notes existed have no attribute at all, so they read back undefined (not null).
// The contract suite only ever sees fresh rows; this proves a legacy row still reads and takes notes.
describe('backend task notes on a legacy row', () => {
  it('reads back undefined, and can have notes set', async () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => 1_700_000_000_000,
    });
    const task = await backend.createTask({ title: 'from before notes' });
    const raw = await doc.get('u#local', sk.task(task.id));
    const legacy = { ...raw! };
    delete legacy.notes;
    await doc.put(legacy);

    expect((await backend.getTask(task.id))?.notes).toBeUndefined();
    expect((await backend.setTaskNotes(task.id, 'added later')).notes).toBe('added later');
    expect((await backend.getTask(task.id))?.notes).toBe('added later');
  });
});

describe('backend category area', () => {
  const make = (doc: InMemoryDoc, userId: string) =>
    new BackendClient(new Repo(doc, liveWrites(doc), userId), {
      userId,
      now: () => 1_700_000_000_000,
    });

  it('a row from before the field lists as area null, and a rename keeps it null, not undefined', async () => {
    const doc = new InMemoryDoc();
    const backend = make(doc, 'local');
    const cat = await backend.upsertCategory({ label: 'from before areas', isWork: true });
    const raw = await doc.get('u#local', sk.cat(cat.id));
    const legacy = { ...raw! };
    delete legacy.area;
    await doc.put(legacy);

    expect((await backend.listCategories()).find((c) => c.id === cat.id)?.area).toBeNull();
    const renamed = await backend.upsertCategory({ id: cat.id, label: 'renamed', isWork: true });
    expect(renamed.area).toBeNull();
    // Every path that returns the row says null, never undefined — setCategoryWork's copy included.
    expect((await backend.setCategoryWork(cat.id, false, false)).category.area).toBeNull();
    expect((await backend.setCategoryArea(cat.id, 'school')).area).toBe('school');
  });

  it('another user’s id is not found — through the real RPC dispatch — and nothing is written', async () => {
    const doc = new InMemoryDoc();
    const alice = make(doc, 'alice');
    const cat = await alice.upsertCategory({ label: 'alice’s', isWork: true, area: 'school' });
    const now = () => 1_700_000_000_000;
    await expect(
      handleRpc(doc, { userId: 'bob', method: 'setCategoryArea', args: [cat.id, 'aperture'], now }),
    ).rejects.toThrow(/Not found/);
    await expect(
      handleRpc(doc, { userId: 'bob', method: 'setCategoryArea', args: [cat.id, 'nope'], now }),
    ).rejects.toThrow(/area must be one of/);
    expect((await alice.listCategories()).find((c) => c.id === cat.id)?.area).toBe('school');
    expect(await doc.get('u#bob', sk.cat(cat.id))).toBeNull();
  });
});

// Every read whose copy is written back is strongly consistent: two quick RPCs on one task (a title,
// then its due) must never write the first one's older copy back over it.
describe('backend read-then-write under lagging reads', () => {
  const setup = () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => AUG_4_NOON, // the day cases read 2026-08-04, which getDay refuses from a 2023 clock
    });
    // Plain gets (and list queries) of `id` keep showing the copy from before the next write.
    const snapshot = async (id: string) => {
      const before = await doc.get('u#local', sk.task(id));
      return () => {
        doc.staleNextGets('u#local', sk.task(id), before, 20);
        doc.staleNextQueries('u#local', sk.task(id), before, 20);
      };
    };
    const stored = async (id: string) =>
      toEntity<Task>((await doc.get('u#local', sk.task(id), { consistent: true }))!);
    return { backend, snapshot, stored, doc };
  };

  it('a stop right after a pause’s beat sees that beat: the work before the pause is kept, the pause is not', async () => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => clock,
    });
    const t = await backend.createTask({ title: 'paused' });
    await backend.transitionTask(t.id, 'in_progress');
    const s = await backend.startSession({
      taskId: t.id,
      categoryId: null,
      kind: 'work',
      day: '2026-08-04',
    });
    const before = await doc.get('u#local', sk.sessionRunning(s.id));
    clock += 2 * 60_000;
    await backend.heartbeatSession(s.id); // the pause's beat: 2 min worked
    doc.staleNextGets('u#local', sk.sessionRunning(s.id), before, 20); // plain gets still show 0 worked
    clock += 10 * 60_000; // paused
    const stopped = await backend.stopSession(s.id, 'completed', { capMin: 0 });
    expect(stopped.activeMinutes).toBe(2);
    expect((await backend.getTask(t.id))?.actualAccruedMin).toBe(2);
  });

  it('a due set straight after a rename keeps the new title', async () => {
    const { backend, snapshot } = setup();
    const t = await backend.createTask({ title: 'old' });
    const lag = await snapshot(t.id);
    await backend.setTaskTitle(t.id, 'new');
    lag();
    const saved = await backend.setTaskDue(t.id, { dueDay: '2026-08-05', dueTime: null });
    expect(saved).toMatchObject({ title: 'new', dueDay: '2026-08-05' });
  });

  it('a part added straight after renaming its parent keeps the new title', async () => {
    const { backend, snapshot, stored } = setup();
    const p = await backend.createTask({ title: 'old' });
    const lag = await snapshot(p.id);
    await backend.setTaskTitle(p.id, 'new');
    lag();
    await backend.createTask({ title: 'part', parentId: p.id });
    expect((await stored(p.id)).title).toBe('new');
  });

  it('a focus session stopped straight after a rename keeps the title', async () => {
    const { backend, snapshot, stored } = setup();
    const t = await backend.createTask({ title: 'old' });
    const s = await backend.startSession({
      taskId: t.id,
      categoryId: null,
      kind: 'work',
      day: '2026-08-04',
    });
    const lag = await snapshot(t.id);
    await backend.setTaskTitle(t.id, 'new');
    lag();
    await backend.stopSession(s.id, 'completed');
    expect((await stored(t.id)).title).toBe('new');
  });

  it('deleting a category straight after a rename keeps the title', async () => {
    const { backend, snapshot, stored } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: true });
    const to = await backend.upsertCategory({ label: 'New', isWork: true });
    const t = await backend.createTask({ title: 'old', categoryId: cat.id });
    const lag = await snapshot(t.id);
    await backend.setTaskTitle(t.id, 'new');
    lag();
    await backend.deleteCategory(cat.id, to.id);
    expect(await stored(t.id)).toMatchObject({ title: 'new', categoryId: to.id });
  });

  // The other written-back rows — plans, the day row, categories, settings, stories, habits and their
  // checks — the same way: a plain get (or list query) of the key keeps showing `snapshot`.
  const lagKey = (doc: InMemoryDoc, key: string, snapshot: Item | null) => {
    doc.staleNextGets('u#local', key, snapshot, 20);
    doc.staleNextQueries('u#local', key, snapshot, 20);
  };
  const DAY = '2026-08-04';

  it('a second reorder straight after the first leaves one live plan row', async () => {
    const { backend, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    const plan = await backend.upsertPlan({ taskId: t.id, day: DAY, plannedMinutes: 30, order: 0 });
    const at = (order: number) => ({ ...plan, order });
    const first = await doc.get('u#local', sk.plan(DAY, 0, plan.id));
    await backend.upsertPlan(at(1));
    lagKey(doc, sk.plan(DAY, 0, plan.id), first); // the moved-from row still shows…
    lagKey(doc, sk.plan(DAY, 1, plan.id), null); // …and the moved-to row doesn't yet
    await backend.upsertPlan(at(2));
    const rows = (await doc.query('u#local', sk.planPrefix(DAY), { consistent: true })).filter(
      (r) => r.id === plan.id,
    );
    expect(rows.map((r) => r.SK)).toEqual([sk.plan(DAY, 2, plan.id)]);
  });

  it('a plan removed straight after a reorder is gone, not left at its new spot', async () => {
    const { backend, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    const plan = await backend.upsertPlan({ taskId: t.id, day: DAY, plannedMinutes: 30, order: 0 });
    const first = await doc.get('u#local', sk.plan(DAY, 0, plan.id));
    await backend.upsertPlan({ ...plan, order: 1 });
    lagKey(doc, sk.plan(DAY, 0, plan.id), first);
    lagKey(doc, sk.plan(DAY, 1, plan.id), null);
    await backend.removePlan(plan.id);
    const live = (await doc.query('u#local', sk.planPrefix(DAY), { consistent: true })).filter(
      (r) => r.id === plan.id && r.deletedAt === null,
    );
    expect(live).toEqual([]);
  });

  // A plan's order and day live in its key, so a move is two writes. Every read between them, or after one fails.
  const movingPlan = async () => {
    const { backend, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    const plan = await backend.upsertPlan({ taskId: t.id, day: DAY, plannedMinutes: 30, order: 0 });
    return { backend, doc, plan };
  };

  it('a day’s plan list straight after a reorder shows the new order, not a lagging copy', async () => {
    const { backend, doc, plan } = await movingPlan();
    const first = await doc.get('u#local', sk.plan(DAY, 0, plan.id));
    await backend.upsertPlan({ ...plan, order: 1 });
    lagKey(doc, sk.plan(DAY, 0, plan.id), first);
    lagKey(doc, sk.plan(DAY, 1, plan.id), null);
    expect((await backend.listPlansForDay(DAY)).map((p) => p.order)).toEqual([1]);
  });

  it('a reader during a plan move sees the row once, at every step', async () => {
    const { backend, doc, plan } = await movingPlan();
    const seen: number[] = [];
    const look = async () => {
      seen.push((await backend.listPlansForDay(DAY)).filter((p) => p.id === plan.id).length);
    };
    const [put, del] = [doc.put.bind(doc), doc.delete.bind(doc)];
    doc.put = async (item) => (await put(item), look());
    doc.delete = async (pk, key) => (await del(pk, key), look());
    await backend.upsertPlan({ ...plan, order: 1 });
    expect(seen).toEqual([1, 1]);
  });

  it('a plan move whose put fails keeps the row where it was', async () => {
    const { backend, doc, plan } = await movingPlan();
    const put = doc.put.bind(doc);
    doc.put = () => Promise.reject(new Error('throttled'));
    await expect(backend.upsertPlan({ ...plan, order: 1 })).rejects.toThrow('throttled');
    doc.put = put;
    expect((await backend.listPlansForDay(DAY)).map((p) => p.order)).toEqual([0]);
  });

  it('a plan move whose delete fails leaves one row: the new spot wins every read and the next write', async () => {
    const { backend, doc, plan } = await movingPlan();
    const del = doc.delete.bind(doc);
    doc.delete = () => Promise.reject(new Error('throttled'));
    await expect(backend.upsertPlan({ ...plan, order: 1 })).rejects.toThrow('throttled');
    doc.delete = del;
    expect((await backend.listPlansForDay(DAY)).map((p) => p.order)).toEqual([1]);
    await backend.upsertPlan({ ...plan, order: 2 });
    expect((await backend.listPlansForDay(DAY)).map((p) => p.order)).toEqual([2]);
    await backend.removePlan(plan.id);
    expect(await backend.listPlansForDay(DAY)).toEqual([]);
  });

  it('an intent typed straight after a capacity keeps both', async () => {
    const { backend, doc } = setup();
    await backend.getDay(DAY);
    const before = await doc.get('u#local', sk.day(DAY));
    await backend.setDayCapacity(DAY, 5);
    lagKey(doc, sk.day(DAY), before);
    const saved = await backend.setDayIntent(DAY, 'ship it');
    expect(saved).toMatchObject({ capacityHours: 5, intent: 'ship it' });
  });

  it('a reflection straight after an intent keeps the intent', async () => {
    const { backend, doc } = setup();
    await backend.getDay(DAY);
    const before = await doc.get('u#local', sk.day(DAY));
    await backend.setDayIntent(DAY, 'ship it');
    lagKey(doc, sk.day(DAY), before);
    const saved = await backend.setDayReflection(DAY, 'How did it go?', 'fine');
    expect(saved).toMatchObject({ intent: 'ship it', reflectionText: 'fine' });
  });

  it('a work flip straight after a category rename keeps the name', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: false });
    const before = await doc.get('u#local', sk.cat(cat.id));
    await backend.upsertCategory({ ...cat, label: 'New', order: 3 });
    lagKey(doc, sk.cat(cat.id), before);
    const { category } = await backend.setCategoryWork(cat.id, true, false);
    expect(category).toMatchObject({ label: 'New', isWork: true, order: 3 });
    // An edit that leaves order/active to the read keeps what the flip's write left.
    lagKey(doc, sk.cat(cat.id), before);
    const edited = await backend.upsertCategory({ id: cat.id, label: 'Newer', isWork: true });
    expect(edited).toMatchObject({ label: 'Newer', isWork: true, order: 3 });
  });

  it('deleting a category straight after a rename tombstones the renamed row', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: false });
    const before = await doc.get('u#local', sk.cat(cat.id));
    await backend.upsertCategory({ ...cat, label: 'New' });
    lagKey(doc, sk.cat(cat.id), before);
    await backend.deleteCategory(cat.id, null);
    const row = await doc.get('u#local', sk.cat(cat.id), { consistent: true });
    expect(row).toMatchObject({ label: 'New' });
    expect(row?.deletedAt).not.toBeNull();
  });

  // Two instances at once (dev, 2026-11-09): both read the row before either writes. `during` runs once,
  // straight after the first read of the category's key, so it lands in full before that caller writes.
  const raceCategory = (doc: InMemoryDoc, id: string, during: () => Promise<unknown>) => {
    const get = doc.get.bind(doc);
    let fired = false;
    doc.get = async (...args: Parameters<InMemoryDoc['get']>) => {
      const item = await get(...args);
      if (!fired && args[1] === sk.cat(id)) {
        fired = true;
        await during();
      }
      return item;
    };
  };

  it('a rename and a work flip racing keep both, whichever writes last', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: false });
    raceCategory(doc, cat.id, () => backend.setCategoryWork(cat.id, true, false));
    expect(await backend.upsertCategory({ id: cat.id, label: 'New' })).toMatchObject({
      label: 'New',
      isWork: true,
    });

    raceCategory(doc, cat.id, () => backend.upsertCategory({ id: cat.id, label: 'Newer' }));
    const { category } = await backend.setCategoryWork(cat.id, false, false);
    expect(category).toMatchObject({ label: 'Newer', isWork: false });
    expect((await backend.listCategories()).find((c) => c.id === cat.id)).toMatchObject({
      label: 'Newer',
      isWork: false,
    });
  });

  it('an area set racing a rename keeps the rename', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: true });
    raceCategory(doc, cat.id, () => backend.upsertCategory({ id: cat.id, label: 'New' }));
    expect(await backend.setCategoryArea(cat.id, 'school')).toMatchObject({
      label: 'New',
      area: 'school',
    });
  });

  it('an edit racing a delete never writes the live row back over the tombstone', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: false });
    raceCategory(doc, cat.id, () => backend.deleteCategory(cat.id, null));
    await expect(backend.upsertCategory({ id: cat.id, label: 'New' })).rejects.toThrow(/Not found/);
    const row = await doc.get('u#local', sk.cat(cat.id), { consistent: true });
    expect(row?.deletedAt).not.toBeNull();
    expect((await backend.listCategories()).some((c) => c.id === cat.id)).toBe(false);
  });

  it('deleting a category twice keeps the first deletion time', async () => {
    const { backend, doc } = setup();
    const cat = await backend.upsertCategory({ label: 'Old', isWork: false });
    await backend.deleteCategory(cat.id, null);
    const first = await doc.get('u#local', sk.cat(cat.id), { consistent: true });
    await backend.deleteCategory(cat.id, null);
    const second = await doc.get('u#local', sk.cat(cat.id), { consistent: true });
    expect(second?.deletedAt).toBe(first?.deletedAt);
    expect(second?.updatedAt).toBe(first?.updatedAt);
  });

  it('a settings patch straight after another keeps both', async () => {
    const { backend, doc } = setup();
    await backend.getSettings();
    const before = await doc.get('u#local', sk.settings());
    await backend.updateSettings({ dayStartHour: 5 });
    lagKey(doc, sk.settings(), before);
    const saved = await backend.updateSettings({ pomodoroWorkMin: 50 });
    expect(saved).toMatchObject({ dayStartHour: 5, pomodoroWorkMin: 50 });
  });

  it('a story patch straight after a rename keeps the title; a delete tombstones the renamed row', async () => {
    const { backend, doc } = setup();
    const story = await backend.createStory({ title: 'old' });
    const before = await doc.get('u#local', sk.story(story.id));
    await backend.updateStory(story.id, { title: 'new' });
    lagKey(doc, sk.story(story.id), before);
    expect(await backend.updateStory(story.id, { situation: 'S' })).toMatchObject({
      title: 'new',
      situation: 'S',
    });
    lagKey(doc, sk.story(story.id), before);
    await backend.deleteStory(story.id);
    const row = await doc.get('u#local', sk.story(story.id), { consistent: true });
    expect(row).toMatchObject({ title: 'new', situation: 'S' });
    expect(row?.deletedAt).not.toBeNull();
  });

  it('a series deactivated straight after a rename keeps the name', async () => {
    const { backend, doc } = setup();
    const series = await backend.upsertSeries({
      title: 'old',
      categoryId: null,
      defaultEstimateMin: 30,
      rule: { kind: 'daily' },
      anchorDate: '2026-08-01',
    });
    const before = await doc.get('u#local', sk.series(series.id));
    await backend.upsertSeries({ ...series, title: 'new' });
    lagKey(doc, sk.series(series.id), before);
    expect(await backend.deactivateSeries(series.id)).toMatchObject({
      title: 'new',
      active: false,
    });
  });

  it('uncheck keeps the row as a tombstone — gone from every list, kept in the table; a re-check is a fresh alive row', async () => {
    const { backend, doc } = setup();
    const h = await backend.upsertHabit({ name: 'run', categoryId: null, cadencePerWeek: 3 });
    const key = sk.hcheck(DAY, h.id);
    const first = await backend.checkHabit(h.id, DAY);
    await backend.uncheckHabit(h.id, DAY);
    const raw = await doc.get('u#local', key, { consistent: true });
    expect(raw).toMatchObject({ id: first.id });
    expect(raw?.deletedAt).not.toBeNull();
    expect(await backend.listHabitChecks({ from: '2026-08-01', to: '2026-08-07' })).toEqual([]);
    expect((await backend.exportData()).habitChecks).toEqual([]);
    await backend.uncheckHabit(h.id, DAY); // again, and on a day never checked: no-ops
    await backend.uncheckHabit(h.id, '2026-08-02');
    const again = await backend.checkHabit(h.id, DAY);
    expect(again.id).not.toBe(first.id);
    expect(await backend.listHabitChecks({ from: '2026-08-01', to: '2026-08-07' })).toEqual([
      again,
    ]);
  });

  it('a habit unchecked straight after a check leaves no check, and the reverse re-checks it', async () => {
    const { backend, doc } = setup();
    const h = await backend.upsertHabit({ name: 'run', categoryId: null, cadencePerWeek: 3 });
    const key = sk.hcheck(DAY, h.id);
    await backend.checkHabit(h.id, DAY);
    lagKey(doc, key, null); // the check isn't visible to a plain read yet
    await backend.uncheckHabit(h.id, DAY);
    expect((await doc.get('u#local', key, { consistent: true }))?.deletedAt).not.toBeNull(); // tombstoned
    const checked = await backend.checkHabit(h.id, DAY);
    const live = await doc.get('u#local', key, { consistent: true });
    await backend.uncheckHabit(h.id, DAY);
    lagKey(doc, key, live); // the uncheck isn't visible yet: a plain read still shows the check
    const again = await backend.checkHabit(h.id, DAY);
    expect(again.id).not.toBe(checked.id); // a fresh check, not the stale one handed back
    expect(await doc.get('u#local', key, { consistent: true })).toMatchObject({ id: again.id });
  });
});

// The parent's lock, the timed-plan refusal and the sweep are decided on the task list read straight
// after a task write. DynamoDB's default query is eventually consistent, so it can still show the task
// as it was — the decision must not.
describe('backend decisions under a lagging task list', () => {
  const setup = () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => AUG_4_NOON,
    });
    // Every non-consistent list read for the next while shows `id` as it is now.
    const lagging = async (id: string) =>
      doc.staleNextQueries('u#local', sk.task(id), await doc.get('u#local', sk.task(id)), 20);
    return { backend, lagging, doc };
  };

  it('a first start freezes the lock though the list still shows the part unstarted', async () => {
    const { backend, lagging } = setup();
    const p = await backend.createTask({ title: 'P2' });
    const a = await backend.createTask({ title: 'a', estimateMin: 30, parentId: p.id });
    await lagging(a.id);
    await backend.transitionTask(a.id, 'in_progress');
    expect((await backend.getTask(p.id))?.estimateLockedMin).toBe(30);
  });

  it('option 3: “+ Today” straight after clearing a time is allowed though the list still shows it timed', async () => {
    const { backend, lagging } = setup();
    const t = await backend.createTask({ title: 'OA', dueDay: '2026-08-05', dueTime: '17:00' });
    await lagging(t.id);
    await backend.setTaskDue(t.id, { dueDay: '2026-08-05', dueTime: null });
    const plan = { taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 };
    await expect(backend.upsertPlan(plan)).resolves.toMatchObject({ taskId: t.id });
  });

  it('option 3: “+ Today” straight after adding a time is refused though the list still shows it untimed', async () => {
    const { backend, lagging } = setup();
    const t = await backend.createTask({ title: 'OA' });
    await lagging(t.id);
    await backend.setTaskDue(t.id, { dueDay: '2026-08-05', dueTime: '17:00' });
    const plan = { taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 };
    await expect(backend.upsertPlan(plan)).rejects.toThrow(/falls on/);
  });

  it('option 3: the sweep re-judges the fresh copy — a time cleared since the list read keeps it planned', async () => {
    const { backend, lagging, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    await backend.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 });
    await backend.transitionTask(t.id, 'planned');
    await backend.setTaskDue(t.id, { dueDay: '2026-08-04', dueTime: '17:00' });
    await lagging(t.id); // the list shows it planned and timed
    await backend.setTaskDue(t.id, { dueDay: '2026-08-04', dueTime: null });
    await backend.getDay('2026-08-04');
    expect((await backend.getTask(t.id))?.status).toBe('planned');
    expect(doc.gets.some((g) => g.key.endsWith(sk.task(t.id)) && g.consistent)).toBe(true);
  });

  it('a series spawn re-reads consistently: a lagging list that misses today’s occurrence spawns no second (recurring D8)', async () => {
    const { backend, doc } = setup();
    await backend.upsertSeries({
      title: 'Pre-lab',
      categoryId: null,
      defaultEstimateMin: 45,
      rule: { kind: 'daily' },
      anchorDate: '2026-08-04',
      dueOffsetDays: 1,
      dueTime: '14:00',
    });
    await backend.getDay('2026-08-04');
    const [row] = await backend.listPlansForDay('2026-08-04');
    // Neither the occurrence nor its row is visible to an eventual read yet.
    doc.staleNextQueries('u#local', sk.task(row!.taskId), null, 20);
    doc.staleNextQueries('u#local', sk.plan('2026-08-04', row!.order, row!.id), null, 20);
    await backend.getDay('2026-08-04');
    const items = await doc.query('u#local', sk.taskPrefix(), { consistent: true });
    const occ = items.map((i) => toEntity<Task>(i)).filter((t) => t.seriesId && !t.deletedAt);
    expect(occ.map((t) => t.id)).toEqual([row!.taskId]);
  });

  it('a second insert straight after the first sees the row though the plain list lags', async () => {
    const { backend, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    const row = { taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 };
    const first = await backend.upsertPlan(row);
    doc.staleNextQueries('u#local', sk.plan('2026-08-04', 0, first.id), null, 20); // not visible yet
    expect((await backend.upsertPlan(row)).id).toBe(first.id);
    const rows = await doc.query('u#local', sk.planPrefix('2026-08-04'), { consistent: true });
    expect(rows.filter((r) => r.taskId === t.id)).toHaveLength(1);
  });

  it('the sweep reads only plan rows dated today or later, consistently', async () => {
    const { backend, doc } = setup();
    const planned = async (title: string, days: string[]) => {
      const t = await backend.createTask({ title });
      for (const day of days)
        await backend.upsertPlan({ taskId: t.id, day, plannedMinutes: 30, order: 0 });
      await backend.transitionTask(t.id, 'planned');
      return t;
    };
    const gone = await planned('yesterday only', ['2026-08-03']);
    const later = await planned('yesterday and tomorrow', ['2026-08-03', '2026-08-05']);
    const today = await planned('today', ['2026-08-04']);
    doc.queries.length = 0;
    await backend.getDay('2026-08-04');
    const status = async (id: string) => (await backend.getTask(id))?.status;
    expect([await status(gone.id), await status(later.id), await status(today.id)]).toEqual([
      'backlog',
      'planned',
      'planned',
    ]);
    const planReads = doc.queries.filter((q) => q.prefix === sk.planAllPrefix());
    expect(planReads).toEqual([
      { prefix: 'plan#', from: sk.planPrefix('2026-08-04'), to: undefined, consistent: true },
    ]);
  });

  it('option 3: the sweep reads plan rows consistently — a row just written keeps its task planned', async () => {
    const { backend, doc } = setup();
    const t = await backend.createTask({ title: 'pset' });
    const plan = await backend.upsertPlan({
      taskId: t.id,
      day: '2026-08-04',
      plannedMinutes: 30,
      order: 0,
    });
    await backend.transitionTask(t.id, 'planned');
    doc.staleNextQueries('u#local', sk.plan('2026-08-04', 0, plan.id), null, 20); // row not visible yet
    await backend.getDay('2026-08-04');
    expect((await backend.getTask(t.id))?.status).toBe('planned');
  });

  it('option 3: a roll pick straight after clearing its rep’s time reuses the rep', async () => {
    const { backend, lagging } = setup();
    const roll = await backend.upsertRoll({ name: 'OA', categoryId: null, estimateMin: 30 });
    const { task: rep } = await backend.pickRollToday(roll.id, '2026-08-04');
    await backend.setTaskDue(rep.id, { dueDay: '2026-08-06', dueTime: '17:00' });
    await lagging(rep.id); // the list shows it timed
    await backend.setTaskDue(rep.id, { dueDay: '2026-08-06', dueTime: null });
    expect((await backend.pickRollToday(roll.id, '2026-08-05')).task.id).toBe(rep.id);
  });

  it('a part’s first start returns it started though a plain read still shows it unstarted', async () => {
    const { backend, doc } = setup();
    const p = await backend.createTask({ title: 'P2' });
    const a = await backend.createTask({ title: 'a', estimateMin: 30, parentId: p.id });
    doc.staleNextGets('u#local', sk.task(a.id), await doc.get('u#local', sk.task(a.id)), 20);
    expect((await backend.transitionTask(a.id, 'in_progress')).status).toBe('in_progress');
  });

  it('detaching the last part releases the lock though the list still shows it attached', async () => {
    const { backend, lagging } = setup();
    const p = await backend.createTask({ title: 'P2' });
    const a = await backend.createTask({ title: 'a', estimateMin: 30, parentId: p.id });
    await backend.transitionTask(a.id, 'in_progress');
    await lagging(a.id);
    await backend.setTaskParent(a.id, null);
    expect((await backend.getTask(p.id))?.estimateLockedMin).toBeNull();
  });
});

// An older app shell (or any caller without a reflection) sends setTaskActual as a two-element params array
// (the http client drops a trailing undefined), so over the wire a missing reflection keeps the saved one.
describe('setTaskActual over RPC', () => {
  it('a two-element call keeps the reflection; an explicit null clears it; over the cap lands nothing', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const rpc = (
      method: 'createTask' | 'transitionTask' | 'setTaskActual' | 'getTask',
      args: unknown[],
    ) => handleRpc(doc, { userId: 'local', method, args, now }, { presigner: fakePresigner() });
    const t = (await rpc('createTask', [{ title: 'pset', estimateMin: 30 }])) as Task;
    await rpc('transitionTask', [t.id, 'in_progress']);
    await rpc('setTaskActual', [t.id, 40, 'went long']);
    const kept = (await rpc('setTaskActual', [t.id, 45])) as Task;
    expect(kept).toMatchObject({ actualAccruedMin: 45, reflection: 'went long' });
    const cleared = (await rpc('setTaskActual', [t.id, 45, null])) as Task;
    expect(cleared.reflection).toBeNull();
    await expect(rpc('setTaskActual', [t.id, 99, 'x'.repeat(1001)])).rejects.toThrow(/1,000/);
    const after = (await rpc('getTask', [t.id])) as Task;
    expect(after).toMatchObject({ actualAccruedMin: 45, reflection: null }); // the 99 never landed
  });
});

// The devcheck's timer-credit scenario names this as the off-dev proof for its api row (the harness never
// writes sessions); the shared contract suite runs the same case against the stub for parity.
describe('stopSession over RPC onto a finished task', () => {
  it('a stop onto a finished task completes with its minutes but adds none to the task', async () => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const rpc = (
      method:
        | 'createTask'
        | 'transitionTask'
        | 'startSession'
        | 'stopSession'
        | 'heartbeatSession'
        | 'resolveStaleSession'
        | 'setTaskActual'
        | 'getTask',
      args: unknown[],
    ) => handleRpc(doc, { userId: 'local', method, args, now }, { presigner: fakePresigner() });
    const t = (await rpc('createTask', [{ title: 'pset', estimateMin: 30 }])) as Task;
    await rpc('transitionTask', [t.id, 'in_progress']);
    const s = (await rpc('startSession', [
      { taskId: t.id, categoryId: null, kind: 'work', day: '2026-08-04' },
    ])) as PomodoroSession;
    await rpc('setTaskActual', [t.id, 10]);
    await rpc('transitionTask', [t.id, 'done']);
    clock += 5 * 60_000;
    const stopped = (await rpc('stopSession', [s.id, 'completed'])) as PomodoroSession;
    expect(stopped).toMatchObject({ status: 'completed', activeMinutes: 5 });
    expect((await rpc('getTask', [t.id])) as Task).toMatchObject({ actualAccruedMin: 10 });

    const dropped = (await rpc('createTask', [{ title: 'dropped' }])) as Task;
    await rpc('transitionTask', [dropped.id, 'in_progress']);
    const s2 = (await rpc('startSession', [
      { taskId: dropped.id, categoryId: null, kind: 'work', day: '2026-08-04' },
    ])) as PomodoroSession;
    await rpc('transitionTask', [dropped.id, 'cancelled']);
    clock += 3 * 60_000;
    await rpc('stopSession', [s2.id, 'completed']);
    expect((await rpc('getTask', [dropped.id])) as Task).toMatchObject({ actualAccruedMin: 0 });
  });

  it('a negative capMin is refused over RPC and the session keeps running', async () => {
    const doc = new InMemoryDoc();
    const now = () => 1_700_000_000_000;
    const rpc = (method: 'startSession' | 'stopSession' | 'listRunningSessions', args: unknown[]) =>
      handleRpc(doc, { userId: 'local', method, args, now }, { presigner: fakePresigner() });
    const s = (await rpc('startSession', [
      { taskId: null, categoryId: null, kind: 'work', day: '2026-08-04' },
    ])) as PomodoroSession;
    await expect(rpc('stopSession', [s.id, 'completed', { capMin: -1 }])).rejects.toThrow(/capMin/);
    expect(((await rpc('listRunningSessions', [])) as PomodoroSession[]).map((x) => x.id)).toEqual([
      s.id,
    ]);
  });

  it('keeping a stale timer onto a finished task completes it with its minutes but adds none', async () => {
    const doc = new InMemoryDoc();
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const rpc = (
      method:
        | 'createTask'
        | 'transitionTask'
        | 'startSession'
        | 'heartbeatSession'
        | 'resolveStaleSession'
        | 'getTask',
      args: unknown[],
    ) => handleRpc(doc, { userId: 'local', method, args, now }, { presigner: fakePresigner() });
    const t = (await rpc('createTask', [{ title: 'left running' }])) as Task;
    await rpc('transitionTask', [t.id, 'in_progress']);
    const s = (await rpc('startSession', [
      { taskId: t.id, categoryId: null, kind: 'work', day: '2026-08-04' },
    ])) as PomodoroSession;
    clock += 3 * 60_000;
    await rpc('heartbeatSession', [s.id]);
    await rpc('transitionTask', [t.id, 'cancelled']);
    clock += 60 * 60_000; // the app was closed; found stale on the next open
    const kept = (await rpc('resolveStaleSession', [s.id, 'keep'])) as PomodoroSession;
    expect(kept).toMatchObject({ status: 'completed', activeMinutes: 3 });
    expect((await rpc('getTask', [t.id])) as Task).toMatchObject({ actualAccruedMin: 0 });
  });
});

// Private log entries (docs/areas/log): the flag rides the log# item through entityItem's spread.
describe('backend private log entries', () => {
  const make = (doc: InMemoryDoc, userId: string, writes = liveWrites(doc)) =>
    new BackendClient(new Repo(doc, writes, userId), { userId, now: () => 1_700_000_000_000 });

  it('a log row stored without the private attribute reads public and can be made private', async () => {
    const doc = new InMemoryDoc();
    const backend = make(doc, 'local');
    const e = await backend.createLogEntry('from before the lock', '2026-08-04');
    const raw = await doc.get('u#local', sk.log(e.day, e.id));
    const legacy = { ...raw! };
    delete legacy.private;
    await doc.put(legacy);

    expect((await backend.listLogEntries(e.day))[0]?.private).toBeUndefined();
    expect((await backend.setLogEntryPrivate(e.id, true)).private).toBe(true);
    expect((await doc.get('u#local', sk.log(e.day, e.id)))?.private).toBe(true);
    expect((await backend.listLogEntries(e.day))[0]?.text).toBe('from before the lock');
  });

  it("another user's entry is Not found to the toggle and edit, and nothing changes", async () => {
    const doc = new InMemoryDoc();
    const alice = make(doc, 'alice');
    const bob = make(doc, 'bob');
    const e = await alice.createLogEntry('alice only', '2026-08-04');
    await expect(bob.setLogEntryPrivate(e.id, true)).rejects.toThrow(/Not found/);
    await expect(bob.updateLogEntry(e.id, 'bob was here')).rejects.toThrow(/Not found/);
    expect((await alice.listLogEntries(e.day))[0]).toMatchObject({
      text: 'alice only',
      private: false,
    });
    expect(await bob.listLogEntries(e.day)).toEqual([]);
  });

  it('a tombstoned entry is Not found to the toggle and edit', async () => {
    const doc = new InMemoryDoc();
    const backend = make(doc, 'local');
    const e = await backend.createLogEntry('gone', '2026-08-04');
    const raw = await doc.get('u#local', sk.log(e.day, e.id));
    await doc.put({ ...raw!, deletedAt: 1_700_000_000_000 });
    await expect(backend.setLogEntryPrivate(e.id, true)).rejects.toThrow(/Not found/);
    await expect(backend.updateLogEntry(e.id, 'back?')).rejects.toThrow(/Not found/);
  });

  it("the export keeps a private entry's text and flag", async () => {
    const backend = make(new InMemoryDoc(), 'local');
    const e = await backend.createLogEntry('disk pw', '2026-08-04', { private: true });
    expect((await backend.exportData()).logEntries.find((x) => x.id === e.id)).toMatchObject({
      text: 'disk pw',
      private: true,
    });
  });

  it('persists nothing under noopWrites (testMode safety)', async () => {
    const doc = new InMemoryDoc();
    const live = make(doc, 'local');
    const e = await live.createLogEntry('stays public', '2026-08-04');
    await make(doc, 'local', noopWrites()).setLogEntryPrivate(e.id, true);
    expect((await live.listLogEntries(e.day))[0]?.private).toBe(false);
  });
});

// The running prefix is read strongly (repo.listRunningSessions): each reader looks up a row a request just wrote or
// dropped, and an eventual replica lags it.
describe('backend running sessions', () => {
  const setup = () => {
    const doc = new InMemoryDoc();
    const backend = new BackendClient(new Repo(doc, liveWrites(doc), 'local'), {
      userId: 'local',
      now: () => AUG_4_NOON,
    });
    return { doc, backend };
  };

  it('a stopped timer is gone from the running list while an eventual query still returns it', async () => {
    const { doc, backend } = setup();
    const task = await backend.createTask({ title: 'timed' });
    const s = await backend.startSession({
      taskId: task.id,
      categoryId: null,
      kind: 'work',
      day: '2026-08-04',
    });
    const live = await doc.get('u#local', sk.sessionRunning(s.id));
    await backend.stopSession(s.id, 'completed');
    doc.staleNextQueries('u#local', sk.sessionRunning(s.id), live, 5); // the dropped row, still on a replica
    expect(await backend.listRunningSessions()).toEqual([]);
    expect(doc.queries.at(-1)).toMatchObject({
      prefix: sk.sessionRunningPrefix(),
      consistent: true,
    });
  });

  it('a second start right after the first returns the first, not a duplicate', async () => {
    const { doc, backend } = setup();
    const task = await backend.createTask({ title: 'timed' });
    const first = await backend.startSession({
      taskId: task.id,
      categoryId: null,
      kind: 'work',
      day: '2026-08-04',
    });
    doc.staleNextQueries('u#local', sk.sessionRunning(first.id), null, 5); // not on a replica yet
    const again = await backend.startSession({
      taskId: task.id,
      categoryId: null,
      kind: 'work',
      day: '2026-08-04',
    });
    expect(again.id).toBe(first.id);
    expect((await backend.listRunningSessions()).map((x) => x.id)).toEqual([first.id]);
  });
});
