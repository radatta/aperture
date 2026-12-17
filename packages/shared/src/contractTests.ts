import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiClient, SettingsPatch } from './api';
import { legacyFixture } from './coachLegacyFixtures';
export { legacyFixture, legacyRow } from './coachLegacyFixtures';
import type { LegacyLeetcodeAttempt } from './types';
import type { Area } from './areas';
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_TASK, UPLOAD_URL_TTL_MS } from './attachments';
import { TASK_NOTES_MAX, TASK_REFLECTION_MAX } from './taskNotes';
import { NUDGE_HOURS_ERROR, NUDGE_SETTINGS_DEFAULTS } from './nudges';
import { addDays, dayKeyInZone, USER_TIME_ZONE } from './dates';
import { fluxWeekStart } from './flux/history';
import { REP_NO_SPLIT_ERROR } from './split';
import { financeSplitContract } from './financeSplitContract';
import { fuelContract } from './fuel/contract';
import { bodyContract } from './fuel/bodyContract';
import { FUTURE_DAY_ERROR, TIMED_NO_PLAN_ERROR } from './machines';
import { PULSE_GRACE_MIN, PULSE_PARENT_ERROR, PULSE_WINDOW_MIN } from './pulse';
import {
  occurrenceId,
  SERIES_MONTH_DAY_ERROR,
  SERIES_OFFSET_ERROR,
  SERIES_TIME_ERROR,
  SERIES_TIME_NEEDS_DUE_ERROR,
  SERIES_TIME_SMALL_HOURS_ERROR,
  SERIES_UNTIL_ERROR,
} from './recurrence';
import {
  PLACE_FINISHED_ERROR,
  PLACE_PART_ERROR,
  PLACE_TOKEN_PREFIX,
  placeUnknownError,
} from './places';
import { SCOPED_TOKEN_PREFIX, SCOPED_TOKENS_MAX } from './capture';
import {
  deriveFinanceView,
  FINANCE_REFRESH_COOLDOWN_MS,
  financeListRange,
  resolveRefundLinks,
} from './finance';
import { FIXTURE_INSTITUTION, FIXTURE_LINK_ACCOUNTS } from './financeFixtures';
import {
  PUSH_ENDPOINT_ERROR,
  PUSH_ENDPOINT_MAX,
  PUSH_KEY_MAX,
  PUSH_KEYS_ERROR,
  PUSH_LABEL_MAX,
  PUSH_NO_DEVICE_ERROR,
  PUSH_UNKNOWN_DEVICE_ERROR,
} from './reminders';
import type { SubscribePushInput } from './reminders';
import type { RecordFluxSetInput } from './api';
import { ulid } from './ulid';
import {
  LC_ROLL_UNLINKED_ERROR,
  SITTING_ACTIVE_ERROR,
  SITTING_ENDED_ERROR,
  SITTING_CAP_ERROR,
  SITTING_END_GRACE_MS,
  SITTING_END_SKEW_MS,
  SITTING_EVENTS_PER_CALL,
  SITTING_EVENT_TIME_ERROR,
  SITTING_INGEST_WINDOW_MS,
  SITTING_MAX_EVENTS,
  SITTING_START_TIME_ERROR,
  SITTING_IDLE_MS,
  SITTING_IDLE_TAIL_MS,
  SITTING_REOPEN_ERROR,
  SITTING_REOPEN_REP_ERROR,
  sittingMinutes,
  sittingMetrics,
  sittingPause,
  DRAFT_LINES_MAX,
  REVIEW_LINE_MAX,
} from './sittings';
import type { SittingEventInput, SittingStartInput } from './sittings';

// A browser's push subscription as subscribePush receives it; override the endpoint per device.
const pushSub = (endpoint = 'https://web.push.apple.com/QGdev-1'): SubscribePushInput => ({
  endpoint,
  keys: { p256dh: 'BPk-p256dh-sample', auth: 'auth-sample' },
  label: 'iPhone · Safari',
});

// A finished Flux set as the stage hands it over; override what a test is about.
const fluxSet = (over: Partial<RecordFluxSetInput> = {}): RecordFluxSetInput => ({
  id: ulid(),
  day: '2026-10-20',
  exerciseId: 'cervical-rotation',
  kind: 'romReps',
  side: null,
  condition: null,
  count: 20,
  avgPeakDeg: 52.5,
  avgErrorDeg: null,
  rom: { pitch: 4, yaw: 110, roll: 6 },
  calibrated: true,
  delegate: 'GPU',
  durationSec: 240,
  completedAt: 1_700_000_000_000,
  repTaskId: null,
  stoppedEarly: false,
  planned: 10,
  ...over,
});

// A LeetCode sitting's Start as the extension sends it, and its events (LeetCode's shapes, minimized).
const LC_T0 = 1_700_000_000_000; // the suite's clock: 2023-11-14T22:13:20Z
const sittingStart = (over: Partial<SittingStartInput> = {}): SittingStartInput => ({
  clientSittingId: ulid(),
  problemSlug: 'two-sum',
  problemTitle: 'Two Sum',
  difficulty: 'Easy',
  topicTags: ['Array', 'Hash Table'],
  lang: 'python3',
  startedAt: LC_T0,
  tzOffsetMinutes: 300, // UTC-5 → 2023-11-14 17:13 local
  ...over,
});
const lcSnap = (code: string, at: number): SittingEventInput => ({
  id: ulid(),
  type: 'snapshot',
  at,
  payload: { code, lang: 11, questionId: 1 },
});
const lcJudged = (
  type: 'run' | 'submit',
  status: number,
  msg: string,
  at: number,
  passed: number,
  total: number,
): SittingEventInput => ({
  id: ulid(),
  type,
  at,
  payload: {
    request: { lang: 'python3', typed_code: 'print("x")' },
    result: { status_code: status, status_msg: msg, total_correct: passed, total_testcases: total },
  },
});
// LeetCode's timer state as the extension reads it: running keeps startTimestamp, a pause keeps the elapsed.
const lcTimer = (at: number, elapsed: number, running: boolean): SittingEventInput => ({
  id: ulid(),
  type: 'timer',
  at,
  payload: {
    state: running
      ? { mode: 'forward', status: 'running', startTimestamp: at - elapsed, pauseMs: null }
      : { mode: 'forward', status: 'pause', startTimestamp: null, pauseMs: elapsed },
  },
});
// A roll linked as the LeetCode roll, then a Start — the common opening.
async function startSitting(api: ApiClient, over: Partial<SittingStartInput> = {}) {
  const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 45 });
  await api.updateSettings({ leetcodeRollId: roll.id });
  return { ...(await api.lcSittingStart(sittingStart(over))), roll };
}

// ONE behavior suite, run against every ApiClient implementation — the in-memory stub, the in-process
// Lambda (BackendClient over an in-memory table), and any future transport. If the swap is faithful,
// all pass identically. `makeClient` is handed a clock so time-based behavior (heartbeat accrual) is
// deterministic; each test gets a fresh, empty client.
//
// NOT covered here: the gated Google Calendar methods (getCalendarBusy/insertCalendarEvent/…). Their
// behavior depends on external gateway state — connected accounts — that can't be established through
// the ApiClient interface (connect is a browser OAuth redirect, not a method), so a fair cross-impl
// comparison isn't possible in this suite. Parity is instead held by parallel per-impl tests with
// matching scenarios: lambdas/src/backend.calendar.test.ts and app/src/data/stubClient.calendar.test.ts.
// parseTask is out for the same reason (it rides a model gateway — Haiku in the Lambda, a heuristic in the
// stub): lambdas/src/backend.parse.test.ts and app/src/data/stubParse.test.ts.
// `seed.legacy`: rows of the pre-sittings capture (`lc#`), which no ApiClient method writes — each maker puts them
// in its store directly (test infrastructure only), so the legacy fold's cases run against every implementation.
export interface ContractSeed {
  legacy?: LegacyLeetcodeAttempt[];
}
export function runApiContract(
  label: string,
  makeClient: (now: () => number, seed?: ContractSeed) => ApiClient | Promise<ApiClient>,
) {
  describe(`ApiClient contract — ${label}`, () => {
    let clock: number;
    let api: ApiClient;
    beforeEach(async () => {
      clock = 1_700_000_000_000;
      api = await makeClient(() => clock);
    });
    const advance = (ms: number) => {
      clock += ms;
    };
    // getDay refuses a day after the user's app day: a case that reads a 2026-08 day sets the clock to
    // that day first (20:00Z = early afternoon LA, well past any day start). The stub compares against
    // the runner's local day, which app/vitest.config.ts pins to the user's zone, as the Lambda reads it.
    const at = (day: string) => {
      clock = Date.parse(`${day}T20:00:00Z`);
    };

    fuelContract({ api: () => api, at, advance });
    bodyContract({ api: () => api, at, advance });

    it('logs: create is retrievable by its own day, and updates', async () => {
      const e = await api.createLogEntry('shipped it', '2026-08-04');
      expect(e.day).toBe('2026-08-04'); // bucketed by the client-supplied day, not a server-derived one
      const list = await api.listLogEntries(e.day);
      expect(list.map((x) => x.text)).toContain('shipped it');
      const updated = await api.updateLogEntry(e.id, 'shipped it, finally');
      expect(updated.text).toBe('shipped it, finally');
    });

    it('logs: a range read returns the days between, oldest first, and refuses a reversed range', async () => {
      const a = await api.createLogEntry('first', '2026-08-03');
      advance(1000);
      const b = await api.createLogEntry('second', '2026-08-04');
      advance(1000);
      const c = await api.createLogEntry('third', '2026-08-04');
      await api.createLogEntry('outside', '2026-08-06');
      const ids = (r: Parameters<ApiClient['listLogRange']>[0]) =>
        api.listLogRange(r).then((l) => l.map((e) => e.id));
      expect(await ids({ from: '2026-08-03', to: '2026-08-05' })).toEqual([a.id, b.id, c.id]);
      expect(await ids({ from: '2026-08-04', to: '2026-08-04' })).toEqual([b.id, c.id]);
      expect(await ids({ to: '2026-08-03' })).toEqual([a.id]); // an open bound reads to that end
      expect((await ids({})).length).toBe(4);
      await expect(api.listLogRange({ from: '2026-08-05', to: '2026-08-04' })).rejects.toThrow(
        'Invalid range',
      );
      await expect(api.listLogRange({ from: '2026-8-5' })).rejects.toThrow('Invalid day');
    });

    it('logs: deleteLogEntry tombstones an entry (listed no more; a second delete is a no-op)', async () => {
      const e = await api.createLogEntry('seeded', '2026-08-04');
      await api.deleteLogEntry(e.id);
      expect(await api.listLogEntries('2026-08-04')).toEqual([]);
      expect(await api.listLogRange({})).toEqual([]);
      await expect(api.deleteLogEntry(e.id)).resolves.toBeUndefined();
      await expect(api.deleteLogEntry('missing')).resolves.toBeUndefined();
    });

    it('day: peekDay reads the stored row and writes nothing (null before getDay creates it)', async () => {
      at('2026-08-04');
      expect(await api.peekDay('2026-08-04')).toBeNull();
      expect(await api.peekDay('2026-08-05')).toBeNull(); // a future day is a plain read, never refused
      await api.setDayIntent('2026-08-04', 'ship it');
      expect((await api.peekDay('2026-08-04'))?.intent).toBe('ship it');
      await expect(api.peekDay('nope')).rejects.toThrow('Invalid day');
    });

    it('logs: create takes a private flag, a text edit keeps it, and the toggle flips it both ways', async () => {
      const e = await api.createLogEntry('disk pw', '2026-08-04', { private: true });
      expect(e.private).toBe(true);
      expect((await api.listLogEntries(e.day)).find((x) => x.id === e.id)?.private).toBe(true);
      expect((await api.updateLogEntry(e.id, 'disk pw, rotated')).private).toBe(true);
      expect((await api.setLogEntryPrivate(e.id, false)).private).toBe(false);
      expect((await api.setLogEntryPrivate(e.id, true)).private).toBe(true);
      expect((await api.listLogEntries(e.day)).find((x) => x.id === e.id)).toMatchObject({
        private: true,
        text: 'disk pw, rotated',
      });
      // The export is the user's own download: a private entry keeps its text and flag there.
      expect((await api.exportData()).logEntries.find((x) => x.id === e.id)).toMatchObject({
        private: true,
        text: 'disk pw, rotated',
      });
      expect((await api.createLogEntry('plain', '2026-08-04')).private).toBe(false);
    });

    it('logs: a non-boolean private flag or an unknown id is refused and changes nothing', async () => {
      const e = await api.createLogEntry('plain', '2026-08-04');
      await expect(api.setLogEntryPrivate(e.id, 'yes' as never)).rejects.toThrow();
      await expect(
        api.createLogEntry('x', '2026-08-04', { private: 'true' as never }),
      ).rejects.toThrow();
      expect((await api.listLogEntries(e.day)).map((x) => x.text)).not.toContain('x');
      await expect(api.setLogEntryPrivate('01NOPE', true)).rejects.toThrow(/Not found/);
      const gone = await api.createLogEntry('deleted', '2026-08-04');
      await api.deleteLogEntry(gone.id);
      await expect(api.setLogEntryPrivate(gone.id, true)).rejects.toThrow(/Not found/);
      await expect(api.updateLogEntry(gone.id, 'back?')).rejects.toThrow(/Not found/);
      expect((await api.listLogEntries(e.day)).find((x) => x.id === e.id)?.private).toBe(false);
    });

    it('stories: create defaults empty S/A/R, lists updatedAt-desc, patches, and soft-deletes', async () => {
      const a = await api.createStory({
        title: 'Led the migration',
        competencyTags: ['leadership'],
      });
      // Empty S/A/R default to '' — a title-only stub is valid (start ugly, tighten later).
      expect(a.situation).toBe('');
      expect(a.action).toBe('');
      expect(a.result).toBe('');
      expect(a.competencyTags).toEqual(['leadership']);

      advance(1000);
      const b = await api.createStory({ title: 'Handled the outage' });
      expect(b.competencyTags).toEqual([]); // omitted → empty, not undefined

      // Newest-updated first.
      expect((await api.listStories()).map((s) => s.id)).toEqual([b.id, a.id]);

      // Patching the older one bumps updatedAt and moves it to the top.
      advance(1000);
      const patched = await api.updateStory(a.id, {
        situation: 'Prod was down',
        competencyTags: ['leadership', 'ownership'],
      });
      expect(patched.situation).toBe('Prod was down');
      expect(patched.competencyTags).toEqual(['leadership', 'ownership']);
      expect((await api.listStories()).map((s) => s.id)).toEqual([a.id, b.id]);

      // Soft-delete drops it from the list, and updating a deleted story throws for every impl.
      await api.deleteStory(b.id);
      expect((await api.listStories()).map((s) => s.id)).toEqual([a.id]);
      await expect(api.updateStory(b.id, { title: 'nope' })).rejects.toThrow();
    });

    it('attachments: presign→confirm lists the file, normalizes name/type, and soft-delete removes it', async () => {
      const task = await api.createTask({ title: 'has files' });
      const { attachment, uploadUrl } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'shot.png',
        contentType: 'image/png',
        size: 1234,
      });
      expect(uploadUrl).toBeTruthy();
      expect(attachment.status).toBe('pending');
      expect(attachment.s3Key).toContain(task.id); // scoped by user + task, not the filename
      expect(attachment.s3Key).not.toContain('shot.png');

      // A pending row is not listed until the browser confirms the PUT.
      expect(await api.listAttachments(task.id)).toHaveLength(0);

      const ready = await api.confirmAttachment(attachment.id);
      expect(ready.status).toBe('ready');
      const list = await api.listAttachments(task.id);
      expect(list.map((a) => a.id)).toEqual([attachment.id]);
      expect(list[0]!.filename).toBe('shot.png');
      expect(list[0]!.contentType).toBe('image/png');

      // A download URL is mintable while ready; the no-arg list spans all tasks.
      expect(await api.getAttachmentDownloadUrl(attachment.id)).toBeTruthy();
      expect((await api.listAttachments()).map((a) => a.id)).toContain(attachment.id);

      // Name is sanitized (path separators → _) and an unusable type collapses to octet-stream.
      const messy = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'a/b\\c .png',
        contentType: 'not a type',
        size: 5,
      });
      expect(messy.attachment.filename).toBe('a_b_c .png');
      expect(messy.attachment.contentType).toBe('application/octet-stream');

      // Soft-delete drops it from the list, and minting/confirming a deleted one throws for every impl.
      await api.deleteAttachment(attachment.id);
      expect((await api.listAttachments(task.id)).map((a) => a.id)).not.toContain(attachment.id);
      await expect(api.getAttachmentDownloadUrl(attachment.id)).rejects.toThrow();
      await expect(api.confirmAttachment(attachment.id)).rejects.toThrow();
    });

    it('attachments: enforces the size cap, the per-task count cap, and expiry of pending rows', async () => {
      const task = await api.createTask({ title: 'capped' });
      await expect(
        api.createAttachmentUploadUrl({
          taskId: task.id,
          filename: 'big',
          contentType: 'application/pdf',
          size: ATTACHMENT_MAX_BYTES + 1,
        }),
      ).rejects.toThrow();

      // Fill the last-but-one slots with confirmed rows, then take the final slot with a PENDING row.
      for (let i = 0; i < ATTACHMENTS_PER_TASK - 1; i++) {
        const { attachment } = await api.createAttachmentUploadUrl({
          taskId: task.id,
          filename: `f${i}`,
          contentType: 'application/pdf',
          size: 10,
        });
        await api.confirmAttachment(attachment.id);
      }
      const { attachment: stale } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'pending',
        contentType: 'application/pdf',
        size: 10,
      });
      // A fresh pending row still counts, so the cap is full.
      await expect(
        api.createAttachmentUploadUrl({
          taskId: task.id,
          filename: 'blocked',
          contentType: 'application/pdf',
          size: 10,
        }),
      ).rejects.toThrow();

      // Once its upload URL expires the pending row can never become ready, so it frees its slot...
      advance(UPLOAD_URL_TTL_MS + 1);
      const ok = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'now-fits',
        contentType: 'application/pdf',
        size: 10,
      });
      expect(ok.attachment.status).toBe('pending');
      // ...and confirming that expired row is rejected — otherwise it would resurrect a discounted slot
      // (cap bypass) and mark a byte-less object ready.
      await expect(api.confirmAttachment(stale.id)).rejects.toThrow();
    });

    it('tasks: the lock freezes at start, survives a later estimate edit, and is the calibration point', async () => {
      const t = await api.createTask({ title: 'Task A', estimateMin: 30, bufferMin: 8 });
      expect((await api.listBacklog()).map((x) => x.id)).toContain(t.id);

      await api.setTaskEstimate(t.id, 30, 8);
      const started = await api.transitionTask(t.id, 'in_progress');
      expect(started.estimateLockedMin).toBe(30); // frozen at start
      expect(started.startedAt).not.toBeNull();

      // Rescoping mid-task moves the working estimate only.
      const rescoped = await api.setTaskEstimate(t.id, 99, 0);
      expect(rescoped.estimateMin).toBe(99);
      expect(rescoped.estimateLockedMin).toBe(30);

      await api.setTaskActual(t.id, 45);
      const done = await api.transitionTask(t.id, 'done');
      expect(done.status).toBe('done');
      expect(done.completedAt).not.toBeNull();
      await expect(api.setTaskEstimate(t.id, 10, 0)).rejects.toThrow(); // a finished estimate is history

      const cal = await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' });
      const point = cal.find((p) => p.taskId === t.id);
      expect(point?.estimateLockedMin).toBe(30);
      expect(point?.actualAccruedMin).toBe(45);
    });

    it('tasks: a done split makes a parent that takes the title and lock; the original is Part 1', async () => {
      const t = await api.createTask({ title: 'Big thing', estimateMin: 60, bufferMin: 0 });
      await api.transitionTask(t.id, 'in_progress');
      const { parent, original, followUp } = await api.splitTask(t.id, {
        finish: 'done',
        title: 'Big thing, part 1',
        actualMin: 40,
        followUp: { title: ' Big thing, part 2 ', estimateMin: 50 },
      });
      expect(original).toMatchObject({
        status: 'done',
        title: 'Big thing, part 1',
        actualAccruedMin: 40,
        estimateLockedMin: 60,
      });
      expect(followUp).toMatchObject({
        title: 'Big thing, part 2',
        status: 'backlog', // the original was never on a plan
        estimateMin: 50,
        estimateLockedMin: null, // a new prediction, never the frozen value
        parentId: parent.id,
      });
      expect(original).toMatchObject({ id: t.id, parentId: parent.id }); // same task: its sessions stay
      expect(parent).toMatchObject({
        title: 'Big thing',
        status: 'backlog',
        estimateMin: null,
        estimateLockedMin: 60, // the whole job's baseline predates every part
        parentId: null,
      });
      expect((await api.listTasks()).map((x) => x.id)).toEqual(
        expect.arrayContaining([parent.id, original.id, followUp.id]),
      );
    });

    it('tasks: a keep split on a planned task leaves it open and plans the follow-up on its day', async () => {
      const t = await api.createTask({ title: 'Essay', estimateMin: 90, bufferMin: 0 });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 90, order: 0 });
      await api.transitionTask(t.id, 'planned');
      await api.transitionTask(t.id, 'in_progress');
      const { original, followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        title: 'Essay: draft',
        estimateMin: 45,
        followUp: { title: 'Essay: edit', estimateMin: 30, bufferMin: 5 },
      });
      expect(original).toMatchObject({
        status: 'in_progress',
        title: 'Essay: draft',
        estimateMin: 45,
        estimateLockedMin: 90,
      });
      expect(followUp).toMatchObject({
        status: 'planned',
        parentId: original.parentId,
        bufferMin: 5,
      });
      const rows = await api.listPlansForDay('2026-08-04');
      expect(rows.find((p) => p.taskId === followUp.id)).toMatchObject({
        plannedMinutes: 35,
        order: 1,
      });
      // The rescoped original's row shrinks to its new size, so the day counts the job once.
      expect(rows.find((p) => p.taskId === t.id)?.plannedMinutes).toBe(45);
    });

    it('tasks: splitting an unstarted task makes an unlocked parent; each part calibrates alone', async () => {
      const t = await api.createTask({
        title: 'Reading',
        estimateMin: 60,
        bufferMin: 0,
        dueDay: '2026-10-13',
      });
      await expect(
        api.splitTask(t.id, { finish: 'done', followUp: { title: 'x', estimateMin: null } }),
      ).rejects.toThrow(); // done needs a started task
      const { parent, original, followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        estimateMin: 30,
        followUp: { title: 'Reading, ch. 2', estimateMin: 30 },
      });
      expect(original).toMatchObject({ status: 'backlog', title: 'Part 1' }); // the default title
      expect(followUp).toMatchObject({ status: 'backlog', parentId: parent.id });
      expect(parent.estimateLockedMin).toBeNull();
      // An untimed day is a deadline: the parent's only (parts.md D7).
      expect(parent.dueDay).toBe('2026-10-13');
      expect([original.dueDay, followUp.dueDay]).toEqual([null, null]);
      for (const id of [original.id, followUp.id]) {
        await api.transitionTask(id, 'in_progress');
        await api.setTaskActual(id, 25);
        await api.transitionTask(id, 'done');
      }
      const ids = (await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' })).map(
        (p) => p.taskId,
      );
      expect(ids).toEqual(expect.arrayContaining([original.id, followUp.id]));
    });

    it('tasks: splitting a part adds a sibling under the same parent; a parent can’t be split', async () => {
      const a = await api.createTask({ title: 'Pset', estimateMin: 60, bufferMin: 0 });
      await api.transitionTask(a.id, 'in_progress');
      const { parent, followUp: b } = await api.splitTask(a.id, {
        finish: 'done',
        actualMin: 40,
        followUp: { title: 'Pset, 2', estimateMin: 40 },
      });
      const { parent: same, followUp: c } = await api.splitTask(b.id, {
        finish: 'keep',
        title: 'Pset, 2a',
        followUp: { title: 'Pset, 3', estimateMin: 20 },
      });
      expect(same.id).toBe(parent.id);
      expect(c.parentId).toBe(parent.id); // one level: a sibling, never a grandchild
      expect((await api.getTask(b.id))?.title).toBe('Pset, 2a');
      await expect(
        api.splitTask(a.id, { finish: 'keep', followUp: { title: 'y', estimateMin: null } }),
      ).rejects.toThrow(); // a finished part can't be split
      await expect(
        api.splitTask(parent.id, { finish: 'keep', followUp: { title: 'y', estimateMin: null } }),
      ).rejects.toThrow(/add a part/);
      await expect(
        api.splitTask(b.id, {
          finish: 'keep',
          parentTitle: 'renamed',
          followUp: { title: 'z', estimateMin: null },
        }),
      ).rejects.toThrow(/already has its title/);
    });

    it('tasks: a typed title on a standalone split is what’s stored, for the parent and both parts', async () => {
      const t = await api.createTask({ title: 'Essay', estimateMin: 60 });
      const { parent, original, followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        parentTitle: ' The essay ',
        title: ' outline ',
        followUp: { title: ' draft ', estimateMin: 30 },
      });
      expect([parent.title, original.title, followUp.title]).toEqual([
        'The essay',
        'outline',
        'draft',
      ]);
      expect((await api.getTask(t.id))?.title).toBe('outline');
    });

    it('tasks: a done split on a planned task shrinks its row to the actual and plans the rest', async () => {
      const t = await api.createTask({ title: 'Pset', estimateMin: 60, bufferMin: 15 });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 75, order: 0 });
      await api.transitionTask(t.id, 'planned');
      await api.transitionTask(t.id, 'in_progress');
      const { followUp } = await api.splitTask(t.id, {
        finish: 'done',
        actualMin: 40,
        followUp: { title: 'Pset, rest', estimateMin: 35 },
      });
      const rows = await api.listPlansForDay('2026-08-04');
      expect(rows.find((p) => p.taskId === t.id)?.plannedMinutes).toBe(40); // what the part took
      expect(rows.find((p) => p.taskId === followUp.id)?.plannedMinutes).toBe(35);
    });

    it('tasks: a backlog original with an old plan row splits its rest into the backlog', async () => {
      const t = await api.createTask({ title: 'Rolled back', estimateMin: 60 });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 60, order: 0 });
      await api.transitionTask(t.id, 'planned');
      await api.transitionTask(t.id, 'in_progress');
      await api.transitionTask(t.id, 'backlog'); // rollover: the row stays as history
      const { followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        followUp: { title: 'Rolled back, rest', estimateMin: 30 },
      });
      expect(followUp.status).toBe('backlog');
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.taskId)).not.toContain(
        followUp.id,
      );
    });

    it('tasks: a split rejects negative or non-number minutes before any write', async () => {
      const t = await api.createTask({ title: 'Numbers', estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      const before = (await api.listTasks()).length;
      const bad = [
        { finish: 'done' as const, actualMin: -5, followUp: { title: 'r', estimateMin: 5 } },
        { finish: 'keep' as const, estimateMin: -1, followUp: { title: 'r', estimateMin: 5 } },
        { finish: 'keep' as const, followUp: { title: 'r', estimateMin: -5 } },
        {
          finish: 'done' as const,
          actualMin: Number.NaN,
          followUp: { title: 'r', estimateMin: 5 },
        },
      ];
      for (const input of bad) await expect(api.splitTask(t.id, input)).rejects.toThrow(/minutes/);
      expect((await api.listTasks()).length).toBe(before);
      expect(await api.getTask(t.id)).toMatchObject({ status: 'in_progress', actualAccruedMin: 0 });
    });

    it('tasks: a split with an empty follow-up title writes nothing', async () => {
      const t = await api.createTask({ title: 'keep me', estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      const before = (await api.listTasks()).length;
      await expect(
        api.splitTask(t.id, {
          finish: 'done',
          actualMin: 5,
          followUp: { title: '  ', estimateMin: null },
        }),
      ).rejects.toThrow();
      expect((await api.listTasks()).length).toBe(before);
      expect((await api.getTask(t.id))?.status).toBe('in_progress');
    });

    it('parts: the first part clears the parent’s estimate, and a planned parent’s row moves to it', async () => {
      const p = await api.createTask({ title: 'P2', estimateMin: 120, bufferMin: 10 });
      await api.upsertPlan({ taskId: p.id, day: '2026-08-04', plannedMinutes: 130, order: 0 });
      await api.transitionTask(p.id, 'planned');
      const [a, b] = await api.createTasks([
        { title: 'read', estimateMin: 45, parentId: p.id },
        { title: 'draft', estimateMin: 60, parentId: p.id },
      ]);
      expect(await api.getTask(p.id)).toMatchObject({
        status: 'backlog',
        estimateMin: null,
        bufferMin: null,
      });
      const rows = await api.listPlansForDay('2026-08-04');
      expect(rows.map((r) => r.taskId)).toEqual([a!.id]); // only the first part takes the spot
      expect(rows[0]!.plannedMinutes).toBe(45);
      expect(await api.getTask(a!.id)).toMatchObject({ status: 'planned', parentId: p.id });
      expect(await api.getTask(b!.id)).toMatchObject({ status: 'backlog', parentId: p.id });
    });

    it('parts: the first part to start freezes the parent’s lock at Σ parts, once', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', estimateMin: 45, parentId: p.id });
      const b = await api.createTask({ title: 'b', estimateMin: 60, parentId: p.id });
      expect((await api.getTask(p.id))?.estimateLockedMin).toBeNull();
      await api.transitionTask(a.id, 'in_progress');
      expect((await api.getTask(p.id))?.estimateLockedMin).toBe(105);
      await api.setTaskEstimate(b.id, 90, null); // rescoping later never moves the baseline
      await api.transitionTask(b.id, 'in_progress');
      expect((await api.getTask(p.id))?.estimateLockedMin).toBe(105);
    });

    it('parts: done is refused while a part is open, then stamps Σ and is a calibration point', async () => {
      const p = await api.createTask({ title: 'P2' });
      // Parts list oldest first; separate creates land on separate instants (the clock is frozen here).
      const a = await api.createTask({ title: 'Part 1', estimateMin: 45, parentId: p.id });
      advance(1000);
      const b = await api.createTask({ title: 'Part 2', estimateMin: 60, parentId: p.id });
      advance(1000);
      const c = await api.createTask({ title: 'Part 3', estimateMin: 30, parentId: p.id });
      await api.transitionTask(a.id, 'in_progress');
      await api.setTaskActual(a.id, 50);
      await api.transitionTask(a.id, 'done');
      await expect(api.transitionTask(p.id, 'done')).rejects.toThrow(
        'Part 2 and Part 3 aren’t finished — complete, drop or delete them first',
      );
      await api.transitionTask(b.id, 'in_progress');
      await api.setTaskActual(b.id, 70);
      await api.transitionTask(b.id, 'done');
      await api.transitionTask(c.id, 'cancelled'); // dropped counts as dealt with
      const done = await api.transitionTask(p.id, 'done');
      expect(done).toMatchObject({ status: 'done', actualAccruedMin: 120, estimateLockedMin: 135 });
      const cal = await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' });
      expect(cal.map((x) => x.taskId)).toEqual(expect.arrayContaining([p.id, a.id, b.id]));
      expect(cal.map((x) => x.taskId)).not.toContain(c.id);
      // The rollup says how many parts it covers — the ones not dropped, the card's 2/2 — so the
      // headline can skip it.
      expect(cal.find((x) => x.taskId === p.id)?.parts).toBe(2);
      expect(cal.find((x) => x.taskId === a.id)?.parts).toBe(0);
    });

    it('parts: cancelling the parent drops its open parts; a done part stays as history', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', parentId: p.id, estimateMin: 30 });
      const b = await api.createTask({ title: 'b', parentId: p.id });
      await api.transitionTask(a.id, 'in_progress');
      await api.setTaskActual(a.id, 30);
      await api.transitionTask(a.id, 'done');
      expect(await api.transitionTask(p.id, 'cancelled')).toMatchObject({ status: 'cancelled' });
      expect((await api.getTask(a.id))?.status).toBe('done');
      expect((await api.getTask(b.id))?.status).toBe('cancelled');
    });

    it('parts: deleting the parent deletes every part with its plans; dropping a part touches nothing else', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', estimateMin: 30, parentId: p.id });
      const b = await api.createTask({ title: 'b', parentId: p.id });
      await api.upsertPlan({ taskId: a.id, day: '2026-08-04', plannedMinutes: 30, order: 0 });
      await api.transitionTask(a.id, 'planned');
      await api.transitionTask(b.id, 'cancelled');
      expect(await api.getTask(a.id)).toMatchObject({ status: 'planned', parentId: p.id });
      expect((await api.getTask(p.id))?.status).toBe('backlog');
      await api.deleteTask(p.id);
      expect(await api.getTask(p.id)).toBeNull();
      expect(await api.getTask(a.id)).toBeNull();
      expect(await api.getTask(b.id)).toBeNull();
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(0);
      await api.deleteTask(p.id); // idempotent
    });

    it('parts: a parent is never planned, started, estimated or given an actual of its own', async () => {
      const p = await api.createTask({ title: 'P2' });
      await api.createTask({ title: 'a', parentId: p.id });
      await expect(
        api.upsertPlan({ taskId: p.id, day: '2026-08-04', plannedMinutes: 30, order: 0 }),
      ).rejects.toThrow(/plan its parts/);
      await expect(api.transitionTask(p.id, 'in_progress')).rejects.toThrow(/start a part/);
      await expect(api.transitionTask(p.id, 'planned')).rejects.toThrow(/plan its parts/);
      await expect(api.setTaskEstimate(p.id, 30, null)).rejects.toThrow(/sum of its parts/);
      await expect(api.setTaskActual(p.id, 30)).rejects.toThrow(/sum of its parts/);
    });

    it('parts: one level both ways, and a task already worked on can’t become a parent', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', parentId: p.id });
      const x = await api.createTask({ title: 'x' });
      await expect(api.createTask({ title: 'deep', parentId: a.id })).rejects.toThrow(/one level/);
      await expect(api.setTaskParent(p.id, x.id)).rejects.toThrow(/one level/);
      const worked = await api.createTask({ title: 'worked', estimateMin: 30 });
      await api.transitionTask(worked.id, 'in_progress');
      await expect(api.createTask({ title: 'p', parentId: worked.id })).rejects.toThrow(/split/);
      await expect(api.createTask({ title: 'p', parentId: 'nope' })).rejects.toThrow();
      // createTasks checks every input before writing any.
      const before = (await api.listTasks()).length;
      await expect(
        api.createTasks([
          { title: 'ok', parentId: x.id },
          { title: 'bad', parentId: a.id },
        ]),
      ).rejects.toThrow(/one level/);
      expect((await api.listTasks()).length).toBe(before);
      expect((await api.getTask(x.id))?.estimateMin).toBeNull();
    });

    it('parts: setTaskParent attaches (a started task freezes the lock) and detaches', async () => {
      const p = await api.createTask({ title: 'P2', estimateMin: 90 });
      const a = await api.createTask({ title: 'a', estimateMin: 40 });
      await api.transitionTask(a.id, 'in_progress');
      expect(await api.setTaskParent(a.id, p.id)).toMatchObject({
        parentId: p.id,
        status: 'in_progress',
      });
      expect(await api.getTask(p.id)).toMatchObject({ estimateMin: null, estimateLockedMin: 40 });
      expect((await api.setTaskParent(a.id, null)).parentId).toBeNull();
      await expect(api.setTaskParent(a.id, a.id)).rejects.toThrow(/itself/);
      const data = await api.exportData();
      expect(data.tasks.find((t) => t.id === a.id)?.parentId).toBeNull();
    });

    it('parts: a task whose last part goes is plain again — its lock goes with them', async () => {
      const p = await api.createTask({ title: 'P2', estimateMin: 90 });
      const a = await api.createTask({ title: 'a', estimateMin: 40 });
      await api.transitionTask(a.id, 'in_progress');
      await api.setTaskParent(a.id, p.id);
      expect((await api.getTask(p.id))?.estimateLockedMin).toBe(40);
      await api.setTaskParent(a.id, null);
      expect((await api.getTask(p.id))?.estimateLockedMin).toBeNull();
      // Started later on its own, it freezes its own baseline, not its old parts'.
      await api.setTaskEstimate(p.id, 90, null);
      expect((await api.transitionTask(p.id, 'in_progress')).estimateLockedMin).toBe(90);
      // Deleting the last part does the same.
      const q = await api.createTask({ title: 'Q' });
      const b = await api.createTask({ title: 'b', estimateMin: 20, parentId: q.id });
      await api.transitionTask(b.id, 'in_progress');
      expect((await api.getTask(q.id))?.estimateLockedMin).toBe(20);
      await api.deleteTask(b.id);
      expect((await api.getTask(q.id))?.estimateLockedMin).toBeNull();
    });

    it('parts: a roll rep or a recurring occurrence can’t take parts', async () => {
      const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 30 });
      const { task: rep } = await api.pickRollToday(roll.id, '2026-08-04');
      await expect(api.createTask({ title: 'p', parentId: rep.id })).rejects.toThrow(
        /one rep of a repeating thing/,
      );
    });

    it('parts: a roll rep or a recurring occurrence can’t be split — no parent is minted', async () => {
      at('2026-08-04');
      const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 30 });
      const { task: rep } = await api.pickRollToday(roll.id, '2026-08-04');
      await api.upsertSeries({
        title: 'Daily standup',
        categoryId: null,
        defaultEstimateMin: 15,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      await api.getDay('2026-08-04');
      const occurrence = (await api.listTasks()).find((t) => t.seriesId);
      expect(occurrence).toBeDefined();
      const before = (await api.listTasks()).length;
      const plans = await api.listPlansForDay('2026-08-04');
      for (const t of [rep, occurrence!])
        await expect(
          api.splitTask(t.id, { finish: 'keep', followUp: { title: 'rest', estimateMin: null } }),
        ).rejects.toThrow(REP_NO_SPLIT_ERROR);
      // Refused before any write: no parent, no follow-up, no plan row.
      expect(await api.listTasks()).toHaveLength(before);
      expect(await api.listPlansForDay('2026-08-04')).toEqual(plans);
      // A roll-tagged part can't be made through the API any more; split.test.ts covers one from before.
    });

    it('parts: with every part dropped the parent can’t be marked done — it’s dropped instead', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', estimateMin: 60, parentId: p.id });
      await api.transitionTask(a.id, 'in_progress');
      await api.transitionTask(a.id, 'cancelled');
      await expect(api.transitionTask(p.id, 'done')).rejects.toThrow(/drop it instead/);
      expect((await api.transitionTask(p.id, 'cancelled')).status).toBe('cancelled');
    });

    it('parts: splitting a started, unscoped task leaves the parent unscored — a later start adds no hindsight baseline', async () => {
      const t = await api.createTask({ title: 'Unscoped' });
      await api.transitionTask(t.id, 'in_progress');
      const { parent, followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        estimateMin: 30,
        followUp: { title: 'rest', estimateMin: 60 },
      });
      expect(parent.estimateLockedMin).toBeNull();
      advance(1000);
      await api.transitionTask(followUp.id, 'in_progress');
      expect((await api.getTask(parent.id))?.estimateLockedMin).toBeNull();
    });

    it('parts: the first start is the only freeze — a restart or a re-attach after scoping adds no hindsight baseline', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', parentId: p.id });
      advance(1000);
      const b = await api.createTask({ title: 'b', parentId: p.id });
      await api.transitionTask(a.id, 'in_progress'); // nothing sized yet: no baseline
      await api.setTaskEstimate(a.id, 30, 0);
      await api.setTaskEstimate(b.id, 60, 0);
      await api.transitionTask(a.id, 'backlog'); // rollover
      await api.transitionTask(a.id, 'in_progress');
      await api.setTaskParent(a.id, p.id); // already its part
      expect((await api.getTask(p.id))?.estimateLockedMin).toBeNull();
    });

    it('parts: export carries parentId', async () => {
      const p = await api.createTask({ title: 'P2' });
      const a = await api.createTask({ title: 'a', parentId: p.id });
      const data = await api.exportData();
      expect(data.tasks.find((t) => t.id === a.id)?.parentId).toBe(p.id);
    });

    it('tasks: createTasks creates every input as an unlocked backlog task, in paste order, with fields', async () => {
      const created = await api.createTasks([
        { title: 'first', estimateMin: 30, dueDay: '2026-09-25' },
        { title: 'second', categoryId: null },
        { title: 'third' },
      ]);
      expect(created.map((t) => t.title)).toEqual(['first', 'second', 'third']);
      expect(created.every((t) => t.status === 'backlog' && t.estimateLockedMin === null)).toBe(
        true,
      );
      expect(created[0]!.estimateMin).toBe(30);
      expect(created[0]!.dueDay).toBe('2026-09-25'); // dueDay from input round-trips
      // One createdAt stamp for the batch → they sort together, newest-first, in paste order.
      expect(created.every((t) => t.createdAt === created[0]!.createdAt)).toBe(true);
      const backlog = (await api.listBacklog()).filter((t) =>
        ['first', 'second', 'third'].includes(t.title),
      );
      expect(backlog.map((t) => t.title)).toEqual(['first', 'second', 'third']);
    });

    it('tasks: createTasks with no inputs writes nothing', async () => {
      expect(await api.createTasks([])).toEqual([]);
      expect(await api.listTasks()).toHaveLength(0);
    });

    it('tasks: delete tombstones the task with its plans + attachments, and is idempotent', async () => {
      const task = await api.createTask({ title: 'doomed', estimateMin: 30, bufferMin: 0 });
      // Plans on two different days — the cascade must reach every day, not just one.
      const plan1 = await api.upsertPlan({
        taskId: task.id,
        day: '2026-08-04',
        plannedMinutes: 30,
        order: 1,
      });
      const plan2 = await api.upsertPlan({
        taskId: task.id,
        day: '2026-08-05',
        plannedMinutes: 15,
        order: 1,
      });
      // One confirmed (ready) attachment and one still pending — both metadata rows must tombstone.
      const { attachment } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'doc.pdf',
        contentType: 'application/pdf',
        size: 100,
      });
      await api.confirmAttachment(attachment.id);
      const { attachment: pending } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'wip.png',
        contentType: 'image/png',
        size: 50,
      });

      await api.deleteTask(task.id);

      // Gone from every list + direct read.
      expect((await api.listTasks()).map((x) => x.id)).not.toContain(task.id);
      expect((await api.listBacklog()).map((x) => x.id)).not.toContain(task.id);
      expect(await api.getTask(task.id)).toBeNull();
      // Its plan rows (every day) and attachment metadata are tombstoned too.
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.id)).not.toContain(plan1.id);
      expect((await api.listPlansForDay('2026-08-05')).map((p) => p.id)).not.toContain(plan2.id);
      expect(await api.listAttachments(task.id)).toHaveLength(0);
      expect((await api.listAttachments()).map((a) => a.id)).not.toContain(attachment.id);
      await expect(api.getAttachmentDownloadUrl(attachment.id)).rejects.toThrow();
      // The pending row is gone too — confirming it now must fail (tombstoned).
      await expect(api.confirmAttachment(pending.id)).rejects.toThrow();
      // Excluded from the export.
      const data = await api.exportData();
      expect(data.tasks.map((t) => t.id)).not.toContain(task.id);
      expect(data.plans.map((p) => p.id)).not.toContain(plan1.id);
      expect(data.plans.map((p) => p.id)).not.toContain(plan2.id);
      expect(data.attachments.map((a) => a.id)).not.toContain(attachment.id);
      // A tombstoned task can't be transitioned, and a second delete is a no-op.
      await expect(api.transitionTask(task.id, 'in_progress')).rejects.toThrow();
      await expect(api.deleteTask(task.id)).resolves.toBeUndefined();
    });

    it('tasks: due day defaults null, is settable at any status without touching the lock, and clears', async () => {
      const t = await api.createTask({ title: 'has a deadline' });
      expect(t.dueDay).toBeNull(); // created undated

      const dated = await api.setTaskDueDay(t.id, '2026-08-07');
      expect(dated.dueDay).toBe('2026-08-07');
      expect((await api.getTask(t.id))?.dueDay).toBe('2026-08-07'); // survives read-back

      // Settable after work starts, and it never touches the frozen estimate baseline.
      await api.setTaskEstimate(t.id, 30, 0);
      const started = await api.transitionTask(t.id, 'in_progress');
      expect(started.estimateLockedMin).toBe(30);
      const moved = await api.setTaskDueDay(t.id, '2026-08-09');
      expect(moved.dueDay).toBe('2026-08-09');
      expect(moved.estimateLockedMin).toBe(30); // deadline change ≠ scope change

      const cleared = await api.setTaskDueDay(t.id, null);
      expect(cleared.dueDay).toBeNull();
      expect((await api.listTasks()).find((x) => x.id === t.id)?.dueDay).toBeNull();
    });

    it('tasks: due time defaults null, sets with the day, keeps across a day move, clears with the day', async () => {
      const t = await api.createTask({ title: 'timed' });
      expect(t.dueTime).toBeNull();
      expect(t.gcalSyncError).toBeNull();

      const timed = await api.setTaskDue(t.id, { dueDay: '2026-08-07', dueTime: '16:00' });
      expect(timed).toMatchObject({ dueDay: '2026-08-07', dueTime: '16:00' });
      expect((await api.getTask(t.id))?.dueTime).toBe('16:00'); // survives read-back

      // Omitted time = keep it (both the object form and the day-only back-compat method).
      expect(await api.setTaskDue(t.id, { dueDay: '2026-08-08' })).toMatchObject({
        dueDay: '2026-08-08',
        dueTime: '16:00',
      });
      expect((await api.setTaskDueDay(t.id, '2026-08-09')).dueTime).toBe('16:00');
      // An explicit null clears just the time.
      expect(await api.setTaskDue(t.id, { dueDay: '2026-08-09', dueTime: null })).toMatchObject({
        dueDay: '2026-08-09',
        dueTime: null,
      });

      // Never touches the lock; clearing the day clears the time.
      await api.setTaskDue(t.id, { dueDay: '2026-08-09', dueTime: '09:30' });
      await api.setTaskEstimate(t.id, 30, 0);
      await api.transitionTask(t.id, 'in_progress');
      const moved = await api.setTaskDue(t.id, { dueDay: '2026-08-10', dueTime: '10:00' });
      expect(moved.estimateLockedMin).toBe(30);
      expect(await api.setTaskDueDay(t.id, null)).toMatchObject({ dueDay: null, dueTime: null });
    });

    it('tasks: due time is validated and needs a day — a bad write changes nothing', async () => {
      const t = await api.createTask({ title: 'strict', dueDay: '2026-08-07', dueTime: '08:00' });
      expect(t.dueTime).toBe('08:00');
      await expect(api.setTaskDue(t.id, { dueDay: '2026-08-07', dueTime: '8:00' })).rejects.toThrow(
        /dueTime/,
      );
      await expect(api.setTaskDue(t.id, { dueDay: null, dueTime: '08:00' })).rejects.toThrow(
        /requires dueDay/,
      );
      await expect(api.createTask({ title: 'no day', dueTime: '08:00' })).rejects.toThrow(
        /requires dueDay/,
      );
      expect((await api.getTask(t.id))?.dueTime).toBe('08:00');
      // createTasks carries it, and one bad row writes none.
      const made = await api.createTasks([{ title: 'a', dueDay: '2026-08-07', dueTime: '23:59' }]);
      expect(made[0]!.dueTime).toBe('23:59');
      const before = (await api.listTasks()).length;
      await expect(
        api.createTasks([
          { title: 'ok' },
          { title: 'bad', dueDay: '2026-08-07', dueTime: '24:00' },
        ]),
      ).rejects.toThrow(/dueTime/);
      expect((await api.listTasks()).length).toBe(before);
    });

    it('tasks: split carries the due time to the follow-up', async () => {
      const t = await api.createTask({
        title: 'pset',
        estimateMin: 30,
        dueDay: '2026-08-07',
        dueTime: '17:00',
      });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 20);
      const { followUp } = await api.splitTask(t.id, {
        finish: 'done',
        followUp: { title: 'pset, part 2', estimateMin: null },
      });
      expect(followUp).toMatchObject({ dueDay: '2026-08-07', dueTime: '17:00' });
      // Part 1 keeps its time too (when its block ends); the parent holds the real deadline.
      expect(await api.getTask(t.id)).toMatchObject({ dueDay: '2026-08-07', dueTime: '17:00' });
      expect(await api.getTask(followUp.parentId!)).toMatchObject({
        dueDay: '2026-08-07',
        dueTime: '17:00',
      });
    });

    it('tasks: title renames at any status, trims, rejects empty, and never touches the lock', async () => {
      const t = await api.createTask({ title: 'draft name', estimateMin: 30, bufferMin: 0 });

      const renamed = await api.setTaskTitle(t.id, '  Real name  ');
      expect(renamed.title).toBe('Real name'); // trimmed
      expect((await api.getTask(t.id))?.title).toBe('Real name'); // survives read-back

      // Rename after work starts, and it never touches the frozen estimate baseline.
      const started = await api.transitionTask(t.id, 'in_progress');
      expect(started.estimateLockedMin).toBe(30);
      const again = await api.setTaskTitle(t.id, 'Renamed mid-flight');
      expect(again.title).toBe('Renamed mid-flight');
      expect(again.estimateLockedMin).toBe(30); // rename ≠ scope change

      await expect(api.setTaskTitle(t.id, '   ')).rejects.toThrow(); // empty/whitespace rejected
    });

    it('tasks: notes default null, trim, set at any status without touching the lock, and clear', async () => {
      const t = await api.createTask({ title: 'with context', estimateMin: 30, bufferMin: 0 });
      expect(t.notes).toBeNull();
      expect((await api.createTask({ title: 'blank', notes: '  \n ' })).notes).toBeNull();
      expect((await api.createTask({ title: 'noted', notes: ' ch. 4\n' })).notes).toBe('ch. 4');

      const set = await api.setTaskNotes(t.id, '  **q6** hint\n- use the lemma  ');
      expect(set.notes).toBe('**q6** hint\n- use the lemma'); // trimmed, inner newlines kept
      expect((await api.getTask(t.id))?.notes).toBe('**q6** hint\n- use the lemma');

      const started = await api.transitionTask(t.id, 'in_progress');
      expect(started.estimateLockedMin).toBe(30);
      const mid = await api.setTaskNotes(t.id, 'mid-flight');
      expect(mid.notes).toBe('mid-flight');
      expect(mid.estimateLockedMin).toBe(30); // notes ≠ scope change
      await api.setTaskActual(t.id, 30);
      const done = await api.transitionTask(t.id, 'done');
      expect((await api.setTaskNotes(done.id, 'after the fact')).notes).toBe('after the fact');

      expect((await api.setTaskNotes(t.id, 'a\r\nb\rc')).notes).toBe('a\nb\nc'); // CRLF → LF
      // A call that lost its second argument (JSON has no undefined) is an error, never a silent clear.
      const setMissing = api.setTaskNotes as (id: string) => Promise<unknown>;
      await expect(setMissing(t.id)).rejects.toThrow();
      expect((await api.getTask(t.id))?.notes).toBe('a\nb\nc');

      expect((await api.setTaskNotes(t.id, null)).notes).toBeNull();
      await api.setTaskNotes(t.id, 'back');
      expect((await api.setTaskNotes(t.id, '')).notes).toBeNull();
      expect((await api.listTasks()).find((x) => x.id === t.id)?.notes).toBeNull();
    });

    it('tasks: notes cap at TASK_NOTES_MAX on set, create, and createTasks (whole batch)', async () => {
      const t = await api.createTask({ title: 'capped', notes: 'keep me' });
      const max = 'x'.repeat(TASK_NOTES_MAX);
      expect((await api.setTaskNotes(t.id, max)).notes).toHaveLength(TASK_NOTES_MAX);
      await api.setTaskNotes(t.id, 'keep me');
      await expect(api.setTaskNotes(t.id, `${max}y`)).rejects.toThrow();
      expect((await api.getTask(t.id))?.notes).toBe('keep me'); // the rejected write changed nothing

      await expect(api.createTask({ title: 'too long', notes: `${max}y` })).rejects.toThrow();
      await expect(
        api.createTasks([{ title: 'fine' }, { title: 'too long', notes: `${max}y` }]),
      ).rejects.toThrow();
      const titles = (await api.listTasks()).map((x) => x.title);
      expect(titles).not.toContain('too long');
      expect(titles).not.toContain('fine'); // one bad line creates nothing
    });

    it('tasks: split carries notes to the follow-up, and export includes them', async () => {
      const t = await api.createTask({
        title: 'Big thing',
        estimateMin: 60,
        notes: 'links + context',
      });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 40);
      const { followUp } = await api.splitTask(t.id, {
        finish: 'done',
        followUp: { title: 'Big thing, part 2', estimateMin: null },
      });
      expect(followUp.notes).toBe('links + context');
      const data = await api.exportData();
      expect(data.tasks.find((x) => x.id === t.id)?.notes).toBe('links + context');
    });

    it('tasks: reflection saves with the actual, edits and clears at any status, never touches the lock, and rides export and the calibration point', async () => {
      const t = await api.createTask({ title: 'Pset', estimateMin: 30, bufferMin: 0 });
      expect(t.reflection).toBeNull();
      await api.transitionTask(t.id, 'in_progress');
      const saved = await api.setTaskActual(t.id, 45, '  Should have **outlined first**\r\n  ');
      expect(saved.actualAccruedMin).toBe(45);
      expect(saved.reflection).toBe('Should have **outlined first**'); // trimmed, CRLF → LF
      const done = await api.transitionTask(t.id, 'done');
      expect(done.reflection).toBe('Should have **outlined first**');
      expect(done.estimateLockedMin).toBe(30);

      const edited = await api.setTaskReflection(t.id, 'Outline first next time');
      expect(edited.reflection).toBe('Outline first next time');
      expect(edited.estimateLockedMin).toBe(30); // a reflection ≠ scope change
      expect((await api.getTask(t.id))?.reflection).toBe('Outline first next time');
      expect((await api.listTasks()).find((x) => x.id === t.id)?.reflection).toBe(
        'Outline first next time',
      );
      const point = (await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' })).find(
        (p) => p.taskId === t.id,
      );
      expect(point?.reflection).toBe('Outline first next time');
      expect((await api.exportData()).tasks.find((x) => x.id === t.id)?.reflection).toBe(
        'Outline first next time',
      );

      // An open task takes one too (any status), and a missing argument is an error, never a clear.
      const open = await api.createTask({ title: 'open' });
      expect((await api.setTaskReflection(open.id, 'early thought')).reflection).toBe(
        'early thought',
      );
      const setMissing = api.setTaskReflection as (id: string) => Promise<unknown>;
      await expect(setMissing(t.id)).rejects.toThrow();
      expect((await api.getTask(t.id))?.reflection).toBe('Outline first next time');

      // Over the cap rejects and writes nothing — on the edit, and on the actual it rides with.
      const max = 'x'.repeat(TASK_REFLECTION_MAX);
      expect((await api.setTaskReflection(t.id, max)).reflection).toHaveLength(TASK_REFLECTION_MAX);
      await api.setTaskReflection(t.id, 'keep me');
      await expect(api.setTaskReflection(t.id, `${max}y`)).rejects.toThrow();
      await expect(api.setTaskActual(t.id, 99, `${max}y`)).rejects.toThrow();
      const after = await api.getTask(t.id);
      expect(after?.reflection).toBe('keep me');
      expect(after?.actualAccruedMin).toBe(45); // the rejected actual changed nothing

      expect((await api.setTaskReflection(t.id, null)).reflection).toBeNull();
      await api.setTaskReflection(t.id, 'back');
      expect((await api.setTaskReflection(t.id, '  ')).reflection).toBeNull();
    });

    it('tasks: a two-argument setTaskActual keeps the reflection, null clears it, and split starts the new rows null', async () => {
      const t = await api.createTask({ title: 'Lab', estimateMin: 20, bufferMin: 0 });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 20, 'went fine');
      expect((await api.setTaskActual(t.id, 25)).reflection).toBe('went fine'); // older caller: kept
      expect((await api.setTaskActual(t.id, 25, null)).reflection).toBeNull();

      const big = await api.createTask({ title: 'Essay', estimateMin: 60, bufferMin: 0 });
      await api.transitionTask(big.id, 'in_progress');
      await api.setTaskActual(big.id, 40, 'the intro took forever');
      const { parent, original, followUp } = await api.splitTask(big.id, {
        finish: 'done',
        followUp: { title: 'Essay, part 2', estimateMin: 30 },
      });
      expect(original.reflection).toBe('the intro took forever'); // the finished work keeps its own
      expect(followUp.reflection).toBeNull(); // new work
      expect(parent.reflection).toBeNull();
    });

    it('sessions: several run at once, a task dedups, and work time accrues to the task', async () => {
      const a = await api.startSession({
        taskId: null,
        categoryId: null,
        kind: 'work',
        label: 'CC: a',
        day: '2026-08-04',
      });
      await api.startSession({
        taskId: null,
        categoryId: null,
        kind: 'work',
        label: 'CC: b',
        day: '2026-08-04',
      });
      expect(await api.listRunningSessions()).toHaveLength(2);

      const task = await api.createTask({ title: 'Focused work' });
      const s1 = await api.startSession({
        taskId: task.id,
        categoryId: null,
        kind: 'work',
        day: '2026-08-04',
      });
      const s2 = await api.startSession({
        taskId: task.id,
        categoryId: null,
        kind: 'work',
        day: '2026-08-04',
      });
      expect(s2.id).toBe(s1.id); // dedup: one live timer per task

      advance(2 * 60_000); // two minutes of work
      await api.heartbeatSession(s1.id);
      await api.stopSession(s1.id, 'completed');
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(2);

      // Stopping removes it from the running set; the ad-hoc ones stay.
      expect((await api.listRunningSessions()).map((s) => s.label).sort()).toEqual([
        'CC: a',
        'CC: b',
      ]);
      void a;
    });

    it('sessions: one day lists that day only — its stopped sessions, then its running ones', async () => {
      const start = (label: string, day: string) =>
        api.startSession({ taskId: null, categoryId: null, kind: 'work', label, day });
      const done4 = await start('d4 done', '2026-08-04');
      const run4 = await start('d4 running', '2026-08-04');
      const done5 = await start('d5 done', '2026-08-05');
      await start('d5 running', '2026-08-05');
      advance(60_000);
      await api.stopSession(done4.id, 'completed');
      await api.stopSession(done5.id, 'completed');
      const day4 = await api.listSessionsForDay('2026-08-04');
      expect(day4.map((s) => [s.id, s.status])).toEqual([
        [done4.id, 'completed'],
        [run4.id, 'running'],
      ]);
      expect((await api.listSessionsForDay('2026-08-05')).map((s) => s.label)).toEqual([
        'd5 done',
        'd5 running',
      ]);
      expect(await api.listSessionsForDay('2026-08-06')).toEqual([]);
    });

    it('sessions: a stop onto a finished task completes with its minutes but adds none to the task', async () => {
      // Mark done from the editor stops the timer first; this is the server's half for MCP and other devices.
      const task = await api.createTask({ title: 'Finished while timed', estimateMin: 30 });
      await api.transitionTask(task.id, 'in_progress');
      const s = await api.startSession({
        taskId: task.id,
        categoryId: null,
        kind: 'work',
        day: '2026-08-04',
      });
      await api.setTaskActual(task.id, 10);
      await api.transitionTask(task.id, 'done');
      advance(5 * 60_000);
      const stopped = await api.stopSession(s.id, 'completed');
      expect(stopped.status).toBe('completed');
      expect(stopped.activeMinutes).toBe(5); // history keeps the time
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(10); // the typed actual stands

      // Cancelled is finished too; keep on a stale timer takes the same guard.
      const dropped = await api.createTask({ title: 'Dropped while timed' });
      await api.transitionTask(dropped.id, 'in_progress');
      const s2 = await api.startSession({
        taskId: dropped.id,
        categoryId: null,
        kind: 'work',
        day: '2026-08-04',
      });
      await api.transitionTask(dropped.id, 'cancelled');
      advance(3 * 60_000);
      await api.heartbeatSession(s2.id);
      expect((await api.resolveStaleSession(s2.id, 'keep')).status).toBe('completed');
      expect((await api.getTask(dropped.id))?.actualAccruedMin).toBe(0);
    });

    it('sessions: a stop with capMin credits at most that much past the last beat; a bad cap is refused', async () => {
      const task = await api.createTask({ title: 'Sat on done', estimateMin: 30 });
      const start = () =>
        api.startSession({ taskId: task.id, categoryId: null, kind: 'work', day: '2026-08-04' });
      // Beat at 2 min, then 30 min of nothing (a block that reached its target, or a locked phone).
      const s1 = await start();
      advance(2 * 60_000);
      await api.heartbeatSession(s1.id);
      advance(30 * 60_000);
      await expect(api.stopSession(s1.id, 'completed', { capMin: -1 })).rejects.toThrow(/capMin/);
      expect((await api.listRunningSessions()).map((s) => s.id)).toContain(s1.id); // still running
      expect((await api.stopSession(s1.id, 'completed', { capMin: 3 })).activeMinutes).toBe(5);
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(5);

      const s2 = await start(); // a paused stop: the pause beat already captured the work
      advance(2 * 60_000);
      await api.heartbeatSession(s2.id);
      advance(30 * 60_000);
      expect((await api.stopSession(s2.id, 'completed', { capMin: 0 })).activeMinutes).toBe(2);
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(7);

      const s3 = await start(); // no cap (older JS): everything since the beat, as before
      advance(2 * 60_000);
      await api.heartbeatSession(s3.id);
      advance(30 * 60_000);
      expect((await api.stopSession(s3.id, 'completed')).activeMinutes).toBe(32);
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(39);
    });

    it('sessions: Again credits what was left to the target, not the wait, and the row keeps the new target', async () => {
      const task = await api.createTask({ title: 'One more block', estimateMin: 30 });
      const s = await api.startSession({
        taskId: task.id,
        categoryId: null,
        kind: 'work',
        day: '2026-08-04',
      });
      advance(2 * 60_000);
      await api.heartbeatSession(s.id);
      advance(30 * 60_000);
      await expect(api.extendSession(s.id, { capMin: -1 })).rejects.toThrow(/capMin/);
      expect(await api.extendSession(s.id, { capMin: 3 })).toMatchObject({
        activeMinutes: 5,
        blocks: 2,
      });
      expect((await api.listRunningSessions()).find((x) => x.id === s.id)?.blocks).toBe(2); // a reload's read
      advance(60_000); // the new block counts from Again
      expect((await api.stopSession(s.id, 'completed')).activeMinutes).toBe(6);
      expect((await api.getTask(task.id))?.actualAccruedMin).toBe(6);
    });

    it('plans: soft-delete removes them from the day', async () => {
      const task = await api.createTask({ title: 'Planned' });
      const plan = await api.upsertPlan({
        taskId: task.id,
        day: '2026-08-04',
        plannedMinutes: 30,
        order: 1,
      });
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.id)).toContain(plan.id);
      await api.removePlan(plan.id);
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.id)).not.toContain(plan.id);
    });

    it('plans: a second insert for one task and day returns the existing row; an id write still edits it; a removed row can be re-added', async () => {
      const task = await api.createTask({ title: 'Planned' });
      const other = await api.createTask({ title: 'Neighbour' });
      const row = { taskId: task.id, day: '2026-08-04', plannedMinutes: 30, order: 0 };
      const first = await api.upsertPlan(row);
      const again = await api.upsertPlan({ ...row, plannedMinutes: 60, order: 2 });
      expect(again).toEqual(first); // untouched: no resize, no reorder
      await api.upsertPlan({ ...row, taskId: other.id, order: 1 });
      const rows = () => api.listPlansForDay('2026-08-04');
      expect((await rows()).filter((p) => p.taskId === task.id)).toHaveLength(1);
      // A day apart is another row; an id write edits in place.
      await api.upsertPlan({ ...row, day: '2026-08-05' });
      expect(
        (await api.listPlansForDay('2026-08-05')).filter((p) => p.taskId === task.id),
      ).toHaveLength(1);
      const edited = await api.upsertPlan({ ...row, id: first.id, plannedMinutes: 45 });
      expect(edited.id).toBe(first.id);
      expect((await rows()).filter((p) => p.taskId === task.id)).toEqual([
        expect.objectContaining({ id: first.id, plannedMinutes: 45 }),
      ]);
      expect((await rows()).find((p) => p.taskId === other.id)).toMatchObject({
        plannedMinutes: 30,
        order: 1,
      });
      await api.removePlan(first.id);
      const readded = await api.upsertPlan(row);
      expect(readded.id).not.toBe(first.id);
      expect((await rows()).filter((p) => p.taskId === task.id)).toEqual([
        expect.objectContaining({ id: readded.id, plannedMinutes: 30 }),
      ]);
    });

    it('habits: check is idempotent per day and uncheck clears it', async () => {
      const h = await api.upsertHabit({ name: 'Read', categoryId: null, cadencePerWeek: 5 });
      const c1 = await api.checkHabit(h.id, '2026-08-04');
      const c2 = await api.checkHabit(h.id, '2026-08-04');
      expect(c2.id).toBe(c1.id); // one per (habit, day)
      expect(await api.listHabitChecks({ from: '2026-08-01', to: '2026-08-07' })).toHaveLength(1);
      await api.uncheckHabit(h.id, '2026-08-04');
      expect(await api.listHabitChecks({ from: '2026-08-01', to: '2026-08-07' })).toHaveLength(0);
      // Unchecking again, or a day never checked, is a no-op; a re-check is exactly one again.
      await api.uncheckHabit(h.id, '2026-08-04');
      await api.uncheckHabit(h.id, '2026-08-02');
      const c3 = await api.checkHabit(h.id, '2026-08-04');
      expect(await api.listHabitChecks({ from: '2026-08-01', to: '2026-08-07' })).toEqual([c3]);
      expect(await api.listHabitChecks({ from: '2026-08-07', to: '2026-08-01' })).toEqual([]); // reversed: empty, never an error
    });

    it('rolls: upsert lists, archive flags, and category-delete reassigns', async () => {
      const r = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 30 });
      expect(r.active).toBe(true);
      expect((await api.listRolls()).map((x) => x.id)).toContain(r.id);

      // Edit via id (rename + estimate), then archive — archived stays in the list, flagged inactive.
      const renamed = await api.upsertRoll({
        id: r.id,
        name: 'LeetCode daily',
        categoryId: null,
        estimateMin: 45,
      });
      expect(renamed.name).toBe('LeetCode daily');
      expect(renamed.estimateMin).toBe(45);
      const archived = await api.upsertRoll({
        id: r.id,
        name: renamed.name,
        categoryId: null,
        estimateMin: 45,
        active: false,
      });
      expect(archived.active).toBe(false);
      expect((await api.listRolls()).find((x) => x.id === r.id)?.active).toBe(false);

      // A roll's category is reassigned when that category is deleted (like tasks/habits/series).
      const cat = await api.upsertCategory({ label: 'Learning', isWork: true });
      const target = await api.upsertCategory({ label: 'Other', isWork: true });
      const tagged = await api.upsertRoll({ name: 'Study', categoryId: cat.id, estimateMin: 20 });
      await api.deleteCategory(cat.id, target.id);
      expect((await api.listRolls()).find((x) => x.id === tagged.id)?.categoryId).toBe(target.id);

      // The created roll rides the export.
      expect((await api.exportData()).rolls.map((x) => x.id)).toContain(tagged.id);
    });

    it('rolls: picking creates a planned rep on the plan, dedups per day, and re-picks after done', async () => {
      const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 30 });

      // Pick for a day → a planned rep task tagged with the roll, appended to that day's plan.
      const first = await api.pickRollToday(roll.id, '2026-08-04');
      expect(first.task.rollId).toBe(roll.id);
      expect(first.task.status).toBe('planned');
      expect(first.task.estimateMin).toBe(30); // inherits the roll's estimate
      expect(first.plan.plannedMinutes).toBe(30);
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.id)).toContain(first.plan.id);

      // Picking the same roll again the same day reuses the open rep — one task, one plan row.
      const again = await api.pickRollToday(roll.id, '2026-08-04');
      expect(again.task.id).toBe(first.task.id);
      expect(again.plan.id).toBe(first.plan.id);
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(1);

      // Picking on the NEXT day while the rep is still open re-plans the SAME task onto that day.
      const nextDay = await api.pickRollToday(roll.id, '2026-08-05');
      expect(nextDay.task.id).toBe(first.task.id);
      expect((await api.listPlansForDay('2026-08-05')).map((p) => p.taskId)).toContain(
        first.task.id,
      );

      // Once the rep is done, picking again spawns a FRESH task (a second rep is honest).
      await api.transitionTask(first.task.id, 'in_progress');
      await api.setTaskActual(first.task.id, 30);
      await api.transitionTask(first.task.id, 'done');
      const fresh = await api.pickRollToday(roll.id, '2026-08-05');
      expect(fresh.task.id).not.toBe(first.task.id);
      expect(fresh.task.status).toBe('planned');
    });

    it('ideas: triage moves an idea between status buckets', async () => {
      const idea = await api.createIdea('a thought');
      expect((await api.listIdeas('open')).map((i) => i.id)).toContain(idea.id);
      await api.triageIdea(idea.id, 'triaged');
      expect((await api.listIdeas('open')).map((i) => i.id)).not.toContain(idea.id);
      expect((await api.listIdeas('triaged')).map((i) => i.id)).toContain(idea.id);
    });

    it('day: getDay materializes due recurrence exactly once', async () => {
      at('2026-08-05');
      await api.upsertSeries({
        title: 'Daily standup',
        categoryId: null,
        defaultEstimateMin: 15,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      const day = await api.getDay('2026-08-04');
      expect(day.date).toBe('2026-08-04');

      const plans1 = await api.listPlansForDay('2026-08-04');
      expect(plans1).toHaveLength(1);
      const task = await api.getTask(plans1[0]!.taskId);
      expect(task?.title).toBe('Daily standup');
      expect(task?.status).toBe('planned');

      await api.getDay('2026-08-04'); // again → no duplicate occurrence
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(1);

      // Next day: a fresh occurrence is planned, and it supersedes the undone one — dropped, not
      // piled into backlog.
      await api.getDay('2026-08-05');
      expect((await api.getTask(task!.id))?.status).toBe('cancelled');
      const plans2 = await api.listPlansForDay('2026-08-05');
      expect(plans2).toHaveLength(1);
      expect(plans2[0]!.taskId).not.toBe(task!.id);
      expect((await api.getTask(plans2[0]!.taskId))?.status).toBe('planned');
    });

    it('series: unplanning an occurrence never respawns it; “+ Today” brings the same one back', async () => {
      await api.upsertSeries({
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      const [plan] = await api.listPlansForDay('2026-08-04');
      const occurrences = async () => (await api.listTasks()).filter((t) => t.seriesId);
      expect((await occurrences()).map((t) => t.seriesDay)).toEqual(['2026-08-04']);

      // Unplan: the row goes, the sweep sends the task to backlog — and getDay spawns no copy.
      await api.removePlan(plan!.id);
      await api.getDay('2026-08-04');
      await api.getDay('2026-08-04');
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(0);
      expect((await api.getTask(plan!.taskId))?.status).toBe('backlog');
      expect(await occurrences()).toHaveLength(1);

      // "+ Today" plans the same task again; still the one occurrence.
      await api.upsertPlan({
        taskId: plan!.taskId,
        day: '2026-08-04',
        plannedMinutes: 60,
        order: 1,
      });
      await api.transitionTask(plan!.taskId, 'planned');
      await api.getDay('2026-08-04');
      const plans = await api.listPlansForDay('2026-08-04');
      expect(plans.map((p) => p.taskId)).toEqual([plan!.taskId]);
      expect(await occurrences()).toHaveLength(1);
    });

    it('series: a due offset dates each occurrence from its day, untimed; a legacy series spawns undated', async () => {
      const dated = await api.upsertSeries({
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        dueOffsetDays: 1,
      });
      expect(dated).toMatchObject({ dueOffsetDays: 1, until: null });
      const sameDay = await api.upsertSeries({
        title: 'Quiz',
        categoryId: null,
        defaultEstimateMin: 20,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        dueOffsetDays: 0,
      });
      const legacy = await api.upsertSeries({
        title: 'Standup',
        categoryId: null,
        defaultEstimateMin: 15,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      expect(legacy).toMatchObject({ dueOffsetDays: null, until: null });
      at('2026-08-31');
      await api.getDay('2026-08-31');
      const byTitle = Object.fromEntries((await api.listTasks()).map((t) => [t.title, t]));
      expect(byTitle['Weekly report']).toMatchObject({
        seriesId: dated.id,
        seriesDay: '2026-08-31',
        dueDay: '2026-09-01',
        dueTime: null,
        status: 'planned',
      });
      expect(byTitle['Quiz']).toMatchObject({ seriesId: sameDay.id, dueDay: '2026-08-31' });
      expect(byTitle['Standup']).toMatchObject({ seriesId: legacy.id, dueDay: null });
      expect(await api.listPlansForDay('2026-08-31')).toHaveLength(3);
    });

    it('series: an occurrence moved onto another due day is its own deliverable — that day still spawns', async () => {
      // Identity is (series, day), not the plan row (recurring.md D4): report 3, replanned onto
      // next Tuesday, doesn't stand in for report 4's — both show, each with its own due date.
      const s = await api.upsertSeries({
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        dueOffsetDays: 1,
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      const [plan] = await api.listPlansForDay('2026-08-04');
      await api.removePlan(plan!.id);
      await api.upsertPlan({
        taskId: plan!.taskId,
        day: '2026-08-05',
        plannedMinutes: 60,
        order: 1,
      });
      at('2026-08-05');
      await api.getDay('2026-08-05');
      const rows = await api.listPlansForDay('2026-08-05');
      expect(rows).toHaveLength(2);
      const tasks = (await api.listTasks()).filter((t) => t.seriesId === s.id);
      expect(tasks.map((t) => [t.seriesDay, t.dueDay, t.status]).sort()).toEqual([
        ['2026-08-04', '2026-08-05', 'planned'],
        ['2026-08-05', '2026-08-06', 'planned'],
      ]);
    });

    it('series: nothing spawns after until; the row stays active', async () => {
      const s = await api.upsertSeries({
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        until: '2026-08-04',
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(1);
      at('2026-08-05');
      await api.getDay('2026-08-05');
      expect(await api.listPlansForDay('2026-08-05')).toHaveLength(0);
      expect((await api.listTasks()).filter((t) => t.seriesId === s.id)).toHaveLength(1);
      expect((await api.listSeries()).find((x) => x.id === s.id)).toMatchObject({
        active: true,
        until: '2026-08-04',
      });
    });

    it('series: a bad cadence is refused before any write, on create and on edit', async () => {
      const input = {
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' } as const,
        anchorDate: '2026-08-01',
      };
      await expect(api.upsertSeries({ ...input, dueOffsetDays: -1 })).rejects.toThrow(
        SERIES_OFFSET_ERROR,
      );
      await expect(api.upsertSeries({ ...input, until: '2026-2-5' })).rejects.toThrow(
        SERIES_UNTIL_ERROR,
      );
      expect(await api.listSeries()).toHaveLength(0);
      const s = await api.upsertSeries(input);
      await expect(api.upsertSeries({ ...input, id: s.id, dueOffsetDays: 1.5 })).rejects.toThrow(
        SERIES_OFFSET_ERROR,
      );
      expect((await api.listSeries())[0]).toMatchObject({ dueOffsetDays: null });
    });

    it('series: a monthly series spawns on its day, or the last day of a shorter month', async () => {
      const s = await api.upsertSeries({
        title: 'A bill at month end',
        categoryId: null,
        defaultEstimateMin: 15,
        rule: { kind: 'monthly', day: 31 },
        anchorDate: '2027-01-15',
        dueOffsetDays: 1,
      });
      expect((await api.listSeries()).find((x) => x.id === s.id)?.rule).toEqual({
        kind: 'monthly',
        day: 31,
      });
      const mine = async () => (await api.listTasks()).filter((t) => t.seriesId === s.id);
      at('2027-02-27');
      await api.getDay('2027-02-27');
      expect(await mine()).toHaveLength(0);
      at('2027-02-28');
      await api.getDay('2027-02-28');
      await api.getDay('2027-02-28');
      expect(await mine()).toMatchObject([{ seriesDay: '2027-02-28', dueDay: '2027-03-01' }]);
    });

    it('series: a monthly day outside 1 to 31 is refused before any write', async () => {
      const input = {
        title: 'Rent on the 1st',
        categoryId: null,
        defaultEstimateMin: null,
        anchorDate: '2026-08-01',
      };
      for (const day of [0, 32])
        await expect(
          api.upsertSeries({ ...input, rule: { kind: 'monthly', day } }),
        ).rejects.toThrow(SERIES_MONTH_DAY_ERROR);
      expect(await api.listSeries()).toHaveLength(0);
    });

    it('series: a due time — offset ≥ 1 spawns planned on its day with the deadline, and plans like untimed (D8)', async () => {
      const s = await api.upsertSeries({
        title: 'Pre-lab',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        dueOffsetDays: 1,
        dueTime: '14:00',
      });
      expect(s).toMatchObject({ dueOffsetDays: 1, dueTime: '14:00' });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      const [plan] = await api.listPlansForDay('2026-08-04');
      expect(await api.getTask(plan!.taskId)).toMatchObject({
        seriesId: s.id,
        seriesDay: '2026-08-04',
        dueDay: '2026-08-05',
        dueTime: '14:00',
        status: 'planned',
      });
      // A second getDay neither sweeps it (a timed task would be) nor spawns a copy.
      await api.getDay('2026-08-04');
      expect((await api.getTask(plan!.taskId))?.status).toBe('planned');
      expect((await api.listTasks()).filter((t) => t.seriesId === s.id)).toHaveLength(1);
      // Unplan → backlog; "+ Today" plans the same task again — no timed refusal.
      await api.removePlan(plan!.id);
      await api.getDay('2026-08-04');
      expect((await api.getTask(plan!.taskId))?.status).toBe('backlog');
      await api.upsertPlan({
        taskId: plan!.taskId,
        day: '2026-08-04',
        plannedMinutes: 60,
        order: 1,
      });
      await api.transitionTask(plan!.taskId, 'planned');
      await api.getDay('2026-08-04');
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.taskId)).toEqual([
        plan!.taskId,
      ]);
      expect((await api.getTask(plan!.taskId))?.status).toBe('planned');
    });

    it('series: a deadline occurrence on its due day — no row there sends it to backlog, a row keeps it planned', async () => {
      await api.upsertSeries({
        title: 'Pre-lab',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'weekly', daysOfWeek: [2] }, // 2026-08-04 is a Tuesday
        anchorDate: '2026-08-01',
        dueOffsetDays: 1,
        dueTime: '14:00',
      });
      const other = await api.upsertSeries({
        title: 'Lab report',
        categoryId: null,
        defaultEstimateMin: 30,
        rule: { kind: 'weekly', daysOfWeek: [2] },
        anchorDate: '2026-08-01',
        dueOffsetDays: 1,
        dueTime: '16:00',
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      const byTitle = Object.fromEntries((await api.listTasks()).map((t) => [t.title, t]));
      // Night: "Tomorrow" on the report adds a Wednesday row.
      await api.upsertPlan({
        taskId: byTitle['Lab report']!.id,
        day: '2026-08-05',
        plannedMinutes: 30,
        order: 1,
      });
      at('2026-08-05');
      await api.getDay('2026-08-05');
      expect((await api.getTask(byTitle['Pre-lab']!.id))?.status).toBe('backlog');
      expect((await api.getTask(byTitle['Lab report']!.id))?.status).toBe('planned');
      expect((await api.listTasks()).filter((t) => t.seriesId === other.id)).toHaveLength(1);
    });

    it('series: due the same day at a time spawns unplanned — the time decides its day (D8, lenses D13)', async () => {
      const s = await api.upsertSeries({
        title: 'Quiz',
        categoryId: null,
        defaultEstimateMin: 20,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
        dueOffsetDays: 0,
        dueTime: '15:00',
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      await api.getDay('2026-08-04');
      const occ = (await api.listTasks()).filter((t) => t.seriesId === s.id);
      expect(occ.map((t) => [t.status, t.dueDay, t.dueTime])).toEqual([
        ['backlog', '2026-08-04', '15:00'],
      ]);
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(0);
      await expect(
        api.upsertPlan({ taskId: occ[0]!.id, day: '2026-08-04', plannedMinutes: 20, order: 1 }),
      ).rejects.toThrow(TIMED_NO_PLAN_ERROR);
    });

    it('series: a bad due time is refused before any write, on create and on edit (D8)', async () => {
      const input = {
        title: 'Pre-lab',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' } as const,
        anchorDate: '2026-08-01',
      };
      await expect(
        api.upsertSeries({ ...input, dueOffsetDays: 1, dueTime: '25:00' }),
      ).rejects.toThrow(SERIES_TIME_ERROR);
      await expect(api.upsertSeries({ ...input, dueTime: '14:00' })).rejects.toThrow(
        SERIES_TIME_NEEDS_DUE_ERROR,
      );
      // The default day start is 4am: due the same day at 2am would spawn already past.
      await expect(
        api.upsertSeries({ ...input, dueOffsetDays: 0, dueTime: '02:00' }),
      ).rejects.toThrow(SERIES_TIME_SMALL_HOURS_ERROR);
      expect(await api.listSeries()).toHaveLength(0);
      const s = await api.upsertSeries({ ...input, dueOffsetDays: 1, dueTime: '14:00' });
      await expect(
        api.upsertSeries({ ...input, id: s.id, dueOffsetDays: null, dueTime: '14:00' }),
      ).rejects.toThrow(SERIES_TIME_NEEDS_DUE_ERROR);
      expect((await api.listSeries())[0]).toMatchObject({ dueOffsetDays: 1, dueTime: '14:00' });
      // Replace-all: an edit that omits the time clears it.
      await api.upsertSeries({ ...input, id: s.id, dueOffsetDays: 1 });
      expect((await api.listSeries())[0]).toMatchObject({ dueOffsetDays: 1, dueTime: null });
    });

    it('series: deleteSeries tombstones the template; its occurrences stay; idempotent', async () => {
      const s = await api.upsertSeries({
        title: 'Weekly report',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      at('2026-08-04');
      await api.getDay('2026-08-04');
      await api.deleteSeries(s.id);
      await api.deleteSeries(s.id);
      await api.deleteSeries('nope');
      expect(await api.listSeries()).toHaveLength(0);
      await expect(api.deactivateSeries(s.id)).rejects.toThrow(/Not found/);
      at('2026-08-05');
      await api.getDay('2026-08-05');
      const occurrences = (await api.listTasks()).filter((t) => t.seriesId === s.id);
      expect(occurrences).toHaveLength(1);
      expect(await api.listPlansForDay('2026-08-05')).toHaveLength(0);
    });

    it('series: an occurrence has a fixed id, and a deleted one is not made again', async () => {
      at('2026-08-04');
      const s = await api.upsertSeries({
        title: 'Water the plants',
        categoryId: null,
        defaultEstimateMin: 10,
        rule: { kind: 'daily' },
        anchorDate: '2026-08-01',
      });
      await api.getDay('2026-08-04');
      const id = occurrenceId(s.id, '2026-08-04');
      const mine = async () => (await api.listTasks()).filter((t) => t.seriesId === s.id);
      expect((await mine()).map((t) => t.id)).toEqual([id]);

      await api.deleteTask(id);
      await api.getDay('2026-08-04');
      await api.getDay('2026-08-04');
      expect(await mine()).toHaveLength(0);
      expect(await api.listPlansForDay('2026-08-04')).toHaveLength(0);

      // The next day is its own occurrence.
      at('2026-08-05');
      await api.getDay('2026-08-05');
      expect((await mine()).map((t) => t.id)).toEqual([occurrenceId(s.id, '2026-08-05')]);
    });

    it('day: a missed occurrence the series does not replace today goes to backlog', async () => {
      at('2026-08-05');
      await api.upsertSeries({
        title: 'Laundry',
        categoryId: null,
        defaultEstimateMin: 45,
        rule: { kind: 'weekly', daysOfWeek: [2] }, // Tuesdays; 2026-08-04 is a Tuesday
        anchorDate: '2026-08-01',
      });
      await api.getDay('2026-08-04');
      const [plan] = await api.listPlansForDay('2026-08-04');
      await api.getDay('2026-08-05'); // Wednesday: not due, nothing supersedes it
      expect((await api.getTask(plan!.taskId))?.status).toBe('backlog');
      expect(await api.listPlansForDay('2026-08-05')).toHaveLength(0);
    });

    it('day: getDay sweeps stale planned tasks to backlog and leaves the rest', async () => {
      at('2026-08-04');
      const plan = async (
        title: string,
        days: string[],
        status: 'planned' | 'in_progress' = 'planned',
      ) => {
        const t = await api.createTask({ title });
        const rows = [];
        for (const day of days)
          rows.push(await api.upsertPlan({ taskId: t.id, day, plannedMinutes: 30, order: 1 }));
        await api.transitionTask(t.id, 'planned');
        if (status === 'in_progress') await api.transitionTask(t.id, 'in_progress');
        return { id: t.id, rows };
      };
      const a = await plan('yesterday only', ['2026-08-03']);
      const b = await plan('yesterday and later', ['2026-08-03', '2026-08-05']);
      const c = await plan('today', ['2026-08-04']);
      const g = await plan('tomorrow only', ['2026-08-05']);
      const d = await plan('started yesterday', ['2026-08-03'], 'in_progress');
      const e = await plan('unplanned row', ['2026-08-04']);
      await api.removePlan(e.rows[0]!.id); // tombstoned rows don't count
      const f = await plan('no rows', []);
      const status = async (id: string) => (await api.getTask(id))?.status;

      await api.getDay('2026-08-03'); // a past day moves nothing today's sweep wouldn't
      expect(await status(a.id)).toBe('planned');
      expect(await status(b.id)).toBe('planned');
      expect(await status(c.id)).toBe('planned');

      await api.getDay('2026-08-04');
      expect(await status(a.id)).toBe('backlog');
      expect(await status(e.id)).toBe('backlog');
      expect(await status(f.id)).toBe('backlog');
      expect(await status(b.id)).toBe('planned');
      expect(await status(c.id)).toBe('planned');
      expect(await status(g.id)).toBe('planned');
      expect(await status(d.id)).toBe('in_progress');
      expect((await api.listPlansForDay('2026-08-03')).map((p) => p.taskId)).toContain(a.id); // history kept
      expect((await api.listBacklog()).map((t) => t.id)).toEqual(
        expect.arrayContaining([a.id, e.id, f.id]),
      );

      await api.getDay('2026-08-04'); // idempotent
      expect(await status(c.id)).toBe('planned');
    });

    it('option 3: a timed task is never planned; the same task untimed is', async () => {
      const t = await api.createTask({ title: 'OA', dueDay: '2026-08-06', dueTime: '23:59' });
      await expect(
        api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 }),
      ).rejects.toThrow(/falls on/);
      expect(await api.listPlansForDay('2026-08-04')).toEqual([]);
      await api.setTaskDue(t.id, { dueDay: '2026-08-06', dueTime: null });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 });
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.taskId)).toEqual([t.id]);
    });

    it('option 3: picking a roll whose open rep is timed is refused — no second rep, no row', async () => {
      const roll = await api.upsertRoll({ name: 'Mock OA', categoryId: null, estimateMin: 30 });
      const { task: rep } = await api.pickRollToday(roll.id, '2026-08-04');
      await api.setTaskDue(rep.id, { dueDay: '2026-08-05', dueTime: '17:00' });
      const before = (await api.listTasks()).length;
      await expect(api.pickRollToday(roll.id, '2026-08-05')).rejects.toThrow(/falls on/);
      expect(await api.listTasks()).toHaveLength(before);
      expect(await api.listPlansForDay('2026-08-05')).toEqual([]);
      await api.setTaskDue(rep.id, { dueDay: '2026-08-05', dueTime: null });
      expect((await api.pickRollToday(roll.id, '2026-08-05')).task.id).toBe(rep.id);
    });

    it('option 3: a planned task that gains a time goes back to backlog on the next getDay; its row stays as history', async () => {
      at('2026-08-04');
      const t = await api.createTask({ title: 'pset' });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 30, order: 0 });
      await api.transitionTask(t.id, 'planned');
      await api.setTaskDue(t.id, { dueDay: '2026-08-05', dueTime: '17:00' });
      await api.getDay('2026-08-04');
      expect((await api.getTask(t.id))?.status).toBe('backlog');
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.taskId)).toEqual([t.id]);
    });

    it('option 3: a timed first part doesn’t take its planned parent’s spot', async () => {
      const p = await api.createTask({ title: 'P2', estimateMin: 60 });
      await api.upsertPlan({ taskId: p.id, day: '2026-08-04', plannedMinutes: 60, order: 0 });
      await api.transitionTask(p.id, 'planned');
      const [timed] = await api.createTasks([
        { title: 'read', parentId: p.id, dueDay: '2026-08-05', dueTime: '10:00' },
      ]);
      expect((await api.getTask(timed!.id))?.status).toBe('backlog');
      expect((await api.listPlansForDay('2026-08-04')).map((r) => r.taskId)).not.toContain(
        timed!.id,
      );
    });

    it('option 3: splitting a timed task plans no follow-up — it’s in the backlog', async () => {
      const t = await api.createTask({ title: 'Essay', estimateMin: 90 });
      await api.upsertPlan({ taskId: t.id, day: '2026-08-04', plannedMinutes: 90, order: 0 });
      await api.transitionTask(t.id, 'planned');
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskDue(t.id, { dueDay: '2026-08-04', dueTime: '17:00' });
      const { followUp } = await api.splitTask(t.id, {
        finish: 'keep',
        followUp: { title: 'Essay: edit', estimateMin: 30 },
      });
      expect(followUp.status).toBe('backlog');
      expect((await api.listPlansForDay('2026-08-04')).map((r) => r.taskId)).not.toContain(
        followUp.id,
      );
    });

    it('day: getDay refuses a future day and changes nothing', async () => {
      at('2026-08-04');
      const t = await api.createTask({ title: 'pset' });
      const row = await api.upsertPlan({
        taskId: t.id,
        day: '2026-08-04',
        plannedMinutes: 30,
        order: 0,
      });
      await api.transitionTask(t.id, 'planned');
      await expect(api.getDay('2026-08-05')).rejects.toThrow(FUTURE_DAY_ERROR);
      await expect(api.getDay('2026-13-01')).rejects.toThrow('Invalid day');
      expect((await api.getTask(t.id))?.status).toBe('planned');
      expect((await api.listPlansForDay('2026-08-04')).map((p) => p.id)).toEqual([row.id]);
      expect((await api.getDay('2026-08-03')).date).toBe('2026-08-03'); // past days are allowed
    });

    it('day: intent persists on the singleton', async () => {
      at('2026-08-04');
      const d = await api.setDayIntent('2026-08-04', 'Protect the morning');
      expect(d.intent).toBe('Protect the morning');
      expect((await api.getDay('2026-08-04')).intent).toBe('Protect the morning');
    });

    it('categories: work-flip backfills past sessions only when asked; delete reassigns referrers', async () => {
      const cat = await api.upsertCategory({ label: 'Side', isWork: true });
      const s = await api.startSession({
        taskId: null,
        categoryId: cat.id,
        kind: 'work',
        label: 'x',
        day: '2026-08-04',
      });
      expect(s.wasWork).toBe(true); // snapshot at write

      const noBackfill = await api.setCategoryWork(cat.id, false, false);
      expect(noBackfill.category.isWork).toBe(false);
      expect(noBackfill.backfilled).toBe(0);

      const withBackfill = await api.setCategoryWork(cat.id, false, true);
      expect(withBackfill.backfilled).toBe(1);
      expect((await api.listRunningSessions()).find((x) => x.id === s.id)?.wasWork).toBe(false);

      const target = await api.upsertCategory({ label: 'Other', isWork: true });
      const task = await api.createTask({ title: 't', categoryId: cat.id });
      await expect(api.deleteCategory(cat.id, null)).rejects.toThrow(); // referenced → needs a target
      await api.deleteCategory(cat.id, target.id);
      expect((await api.getTask(task.id))?.categoryId).toBe(target.id);
    });

    it('categories: area round-trips, defaults to null, is kept by a rename and a retire, and refuses a bad value', async () => {
      const cat = await api.upsertCategory({ label: 'CS 101', isWork: true });
      expect(cat.area).toBeNull(); // no area yet — reads as Personal (areaOf)
      const set = await api.setCategoryArea(cat.id, 'school');
      expect(set.area).toBe('school');
      expect((await api.listCategories()).find((c) => c.id === cat.id)?.area).toBe('school');

      // Patch-style on update: omitted keeps it; a rename and a retire never clear it.
      const renamed = await api.upsertCategory({ id: cat.id, label: 'CS 101L', isWork: true });
      expect(renamed.area).toBe('school');
      const retired = await api.upsertCategory({
        id: cat.id,
        label: 'CS 101L',
        isWork: true,
        active: false,
      });
      expect(retired.area).toBe('school');
      expect(retired.active).toBe(false);

      // A value off the set is refused with nothing written, by both write paths.
      await expect(api.setCategoryArea(cat.id, 'other' as unknown as Area)).rejects.toThrow(
        /area must be one of/,
      );
      await expect(
        api.upsertCategory({
          id: cat.id,
          label: 'x',
          isWork: false,
          area: 'Other' as unknown as Area,
        }),
      ).rejects.toThrow(/area must be one of/);
      const unchanged = (await api.listCategories()).find((c) => c.id === cat.id);
      expect(unchanged).toMatchObject({ label: 'CS 101L', isWork: true, area: 'school' });

      // Create with one; clear it back to null.
      const made = await api.upsertCategory({ label: 'LC', isWork: true, area: 'recruiting' });
      expect(made.area).toBe('recruiting');
      expect((await api.setCategoryArea(made.id, null)).area).toBeNull();
      // The same code path a foreign user's id takes (the repo is partitioned by user): not found.
      await expect(api.setCategoryArea('nope', 'school')).rejects.toThrow(/Not found/);
    });

    it('categories: an update is patch-style for label and isWork too — a label-only write keeps a flip', async () => {
      const cat = await api.upsertCategory({ label: 'A', isWork: false });
      await api.setCategoryWork(cat.id, true, false);
      // Sequential: the semantics. Two writes racing on two instances: backend.test.ts (casUpdate).
      expect(await api.upsertCategory({ id: cat.id, label: 'B' })).toMatchObject({
        label: 'B',
        isWork: true,
      });
      expect(await api.upsertCategory({ id: cat.id, order: 7 })).toMatchObject({
        label: 'B',
        isWork: true,
        order: 7,
      });
      expect(await api.upsertCategory({ id: cat.id, active: false })).toMatchObject({
        label: 'B',
        isWork: true,
        active: false,
      });
      expect(await api.upsertCategory({ id: cat.id, isWork: false })).toMatchObject({
        label: 'B',
        isWork: false,
      });
      const listed = (await api.listCategories()).find((c) => c.id === cat.id);
      expect(listed).toMatchObject({ label: 'B', isWork: false, order: 7, active: false });
    });

    it('categories: a create without label and isWork is refused', async () => {
      const before = (await api.listCategories()).length;
      await expect(
        api.upsertCategory({ label: 'x' } as unknown as Parameters<ApiClient['upsertCategory']>[0]),
      ).rejects.toThrow(/needs label and isWork/);
      expect(await api.listCategories()).toHaveLength(before);
    });

    it('categories: update keeps order/active when omitted; retire and restore round-trip', async () => {
      const cat = await api.upsertCategory({ label: 'Homework', isWork: true, order: 3 });
      const renamed = await api.upsertCategory({ id: cat.id, label: 'HW', isWork: true });
      expect(renamed.order).toBe(3);
      expect(renamed.active).toBe(true);

      const retired = await api.upsertCategory({
        id: cat.id,
        label: 'HW',
        isWork: true,
        active: false,
      });
      expect(retired.active).toBe(false);
      const renamedAgain = await api.upsertCategory({
        id: cat.id,
        label: 'Homework',
        isWork: false,
      });
      expect(renamedAgain.active).toBe(false); // a rename never un-retires
      expect(renamedAgain.order).toBe(3);
      expect((await api.listCategories()).find((c) => c.id === cat.id)?.active).toBe(false); // still listed

      const restored = await api.upsertCategory({
        id: cat.id,
        label: 'Homework',
        isWork: false,
        active: true,
      });
      expect(restored.active).toBe(true);
    });

    it('settings: sensible defaults, and patches persist', async () => {
      const s = await api.getSettings();
      expect(s.dayStartHour).toBe(4);
      expect(s.pomodoroWorkMin).toBe(25);
      const updated = await api.updateSettings({ dayStartHour: 5, pomodoroWorkMin: 50 });
      expect(updated.dayStartHour).toBe(5);
      expect(updated.pomodoroWorkMin).toBe(50);
      expect(s.financeBudgetCents).toBe(50000);
      expect(s.financePaymentDay).toBe(1);
      const fin = await api.updateSettings({ financeBudgetCents: 45000 });
      expect(fin.financeBudgetCents).toBe(45000);
      expect(s.autoCalendar).toBe(true);
      expect((await api.updateSettings({ autoCalendar: false })).autoCalendar).toBe(false);
      expect((await api.getSettings()).autoCalendar).toBe(false);
      expect(s.fluxRollId).toBeNull();
      expect(s.fluxDisclaimerAckAt).toBeNull();
      const flux = await api.updateSettings({
        fluxRollId: 'roll-1',
        fluxDisclaimerAckAt: 1_700_000_000_000,
      });
      expect(flux.fluxRollId).toBe('roll-1');
      expect(flux.fluxDisclaimerAckAt).toBe(1_700_000_000_000);
      const reset = await api.updateSettings({ fluxRollId: null, fluxDisclaimerAckAt: null });
      expect(reset.fluxRollId).toBeNull();
      expect((await api.getSettings()).fluxDisclaimerAckAt).toBeNull();
      expect(s).toMatchObject({ remindTimed: true, remindDueDay: true, remindPlanned: true });
      const quiet = await api.updateSettings({ remindTimed: false, remindPlanned: false });
      expect(quiet).toMatchObject({ remindTimed: false, remindDueDay: true, remindPlanned: false });
      expect(await api.getSettings()).toMatchObject({ remindTimed: false, remindPlanned: false });
      // A toggle off the wire must be a real boolean: a string "false" would read as on.
      for (const bad of ['false', 0, null])
        await expect(
          api.updateSettings({ remindDueDay: bad } as unknown as SettingsPatch),
        ).rejects.toThrow('remindDueDay must be true or false');
      expect((await api.getSettings()).remindDueDay).toBe(true);
      // The ritual nudges: on by default, each its own switch, a real boolean only.
      expect(s).toMatchObject({ nudgeMorning: true, nudgeNight: true });
      const nights = await api.updateSettings({ nudgeMorning: false });
      expect(nights).toMatchObject({ nudgeMorning: false, nudgeNight: true, remindDueDay: true });
      expect((await api.getSettings()).nudgeMorning).toBe(false);
      await expect(
        api.updateSettings({ nudgeNight: 'false' } as unknown as SettingsPatch),
      ).rejects.toThrow('nudgeNight must be true or false');
      expect((await api.getSettings()).nudgeNight).toBe(true);
    });

    it('the habit nudges: both on at 8–21, a 3 h gap and 2 Flux sessions; their numbers checked together', async () => {
      expect(await api.getSettings()).toMatchObject({
        nudgeJournal: true,
        nudgeFlux: true,
        ...NUDGE_SETTINGS_DEFAULTS,
      });
      expect(await api.updateSettings({ nudgeFlux: false })).toMatchObject({
        nudgeFlux: false,
        nudgeJournal: true,
      });
      await expect(
        api.updateSettings({ nudgeJournal: 'false' } as unknown as SettingsPatch),
      ).rejects.toThrow('nudgeJournal must be true or false');
      // Two hours in one patch are checked against each other; alone, against the stored other.
      const moved = await api.updateSettings({ nudgeStartHour: 22, nudgeEndHour: 24 });
      expect(moved).toMatchObject({ nudgeStartHour: 22, nudgeEndHour: 24 });
      await expect(api.updateSettings({ nudgeEndHour: 22 })).rejects.toThrow(NUDGE_HOURS_ERROR);
      for (const [patch, msg] of [
        [{ nudgeJournalGapHours: 0 }, 'Log gap must be a whole number from 1 to 8'],
        [{ nudgeJournalGapHours: 2.5 }, 'Log gap must be a whole number from 1 to 8'],
        [{ nudgeFluxTarget: 7 }, 'Flux target must be a whole number from 1 to 6'],
        [{ nudgeStartHour: -1 }, 'Nudge start hour must be a whole number from 0 to 23'],
      ] as const)
        await expect(api.updateSettings(patch)).rejects.toThrow(msg);
      // Nothing a refusal touched was written, and an unrelated patch still goes.
      expect(await api.updateSettings({ dayStartHour: 4 })).toMatchObject({
        nudgeStartHour: 22,
        nudgeEndHour: 24,
        nudgeJournalGapHours: 3,
        nudgeFluxTarget: 2,
      });
    });

    it('the Fuel nudge times: 19:00, 20:30 and 08:00 until set; only a 24-hour clock time, and a refusal writes nothing', async () => {
      const was = {
        nudgeFuelWeighIn: true,
        nudgeFuelLogTime: '19:00',
        nudgeFuelProteinTime: '20:30',
        nudgeFuelWeighInTime: '08:00',
      };
      expect(await api.getSettings()).toMatchObject(was);
      for (const [bad, why] of [
        ['25:00', 'Log food time must be a 24-hour clock time like 19:00'],
        ['7pm', 'Log food time must be a 24-hour clock time like 19:00'],
        [19, 'must be'], // the wire check refuses these first, in its own words
        [null, 'must be'],
      ] as const)
        await expect(
          api.updateSettings({
            nudgeFuelLogTime: bad,
            dayStartHour: 6,
          } as unknown as SettingsPatch),
        ).rejects.toThrow(why);
      expect(await api.getSettings()).toMatchObject(was);
      expect((await api.getSettings()).dayStartHour).not.toBe(6);
      await api.updateSettings({ nudgeFuelLogTime: '18:15', nudgeFuelWeighIn: false });
      expect(await api.getSettings()).toMatchObject({
        ...was,
        nudgeFuelLogTime: '18:15',
        nudgeFuelWeighIn: false,
      });
    });

    it('updateStory and updateSettings refuse a key outside their patch type, writing nothing', async () => {
      const story = await api.createStory({ title: 'mine' });
      const before = await api.listStories();
      await expect(api.updateStory(story.id, { userId: 'mallory' } as never)).rejects.toThrow(
        'Unknown story field: userId',
      );
      await expect(
        api.updateStory(story.id, { title: 'ok', id: 'other', deletedAt: 1 } as never),
      ).rejects.toThrow('Unknown story field: id, deletedAt');
      // Checked before any lookup: a missing story gets the same refusal, not a Not found.
      await expect(api.updateStory('no-such-story', { userId: 'x' } as never)).rejects.toThrow(
        'Unknown story field: userId',
      );
      for (const bad of [null, [], 'title'])
        await expect(api.updateStory(story.id, bad as never)).rejects.toThrow(
          'story patch must be an object',
        );
      expect(await api.listStories()).toEqual(before);

      const settings = await api.getSettings();
      const account = { sub: 'g-other', email: 'x@example.com' };
      await expect(api.updateSettings({ googleAccounts: [account] } as never)).rejects.toThrow(
        'Unknown settings field: googleAccounts',
      );
      await expect(api.updateSettings({ deletedAt: 1 } as never)).rejects.toThrow(
        'Unknown settings field: deletedAt',
      );
      await expect(api.updateSettings(null as never)).rejects.toThrow(
        'settings patch must be an object',
      );
      expect(await api.getSettings()).toEqual(settings);
      // A legal patch still lands.
      expect((await api.updateStory(story.id, { title: 'renamed' })).title).toBe('renamed');
      expect((await api.updateSettings({ pomodoroBreakMin: 7 })).pomodoroBreakMin).toBe(7);
    });

    it('flux sets (D61): default {}, round-trips, refuses a bad count or an unknown exercise', async () => {
      expect((await api.getSettings()).fluxSets).toEqual({});
      const one = await api.updateSettings({ fluxSets: { 'chin-tuck': 3 } });
      expect(one.fluxSets).toEqual({ 'chin-tuck': 3 });
      expect((await api.getSettings()).fluxSets['chin-tuck']).toBe(3);
      await expect(api.updateSettings({ fluxSets: { 'chin-tuck': 9 } })).rejects.toThrow(/1 to 5/);
      await expect(api.updateSettings({ fluxSets: { 'chin-tuck': 1.5 } })).rejects.toThrow(/whole/);
      await expect(api.updateSettings({ fluxSets: { nope: 2 } as never })).rejects.toThrow(
        /Unknown Flux exercise/,
      );
      expect((await api.getSettings()).fluxSets).toEqual({ 'chin-tuck': 3 }); // the refusals wrote nothing
    });

    // --- Flux sets (D47) -----------------------------------------------------
    it('flux: records a set and lists it by range and exercise, newest first', async () => {
      const a = await api.recordFluxSet(fluxSet({ day: '2026-10-19', completedAt: 1_000 }));
      const b = await api.recordFluxSet(
        fluxSet({
          day: '2026-10-20',
          completedAt: 2_000,
          exerciseId: 'chin-tuck',
          kind: 'holdAtTarget',
          count: 10,
          avgPeakDeg: null,
        }),
      );
      expect(a).toMatchObject({
        day: '2026-10-19',
        exerciseId: 'cervical-rotation',
        avgPeakDeg: 52.5,
        deletedAt: null,
      });
      expect((await api.listFluxSets()).map((s) => s.id)).toEqual([b.id, a.id]);
      expect(
        (await api.listFluxSets({ from: '2026-10-19', to: '2026-10-19' })).map((s) => s.id),
      ).toEqual([a.id]);
      expect((await api.listFluxSets({ exerciseId: 'chin-tuck' })).map((s) => s.id)).toEqual([
        b.id,
      ]);
      await expect(api.listFluxSets({ from: '2026-10-19' })).rejects.toThrow('both from and to');
    });

    it('flux: is idempotent on the client id — a retry keeps the first row', async () => {
      const input = fluxSet();
      const first = await api.recordFluxSet(input);
      advance(60_000);
      const again = await api.recordFluxSet({ ...input, count: 99 });
      expect(again).toEqual(first);
      expect(await api.listFluxSets()).toHaveLength(1);
    });

    it('flux: refuses an unknown exercise, a wrong kind, and a side the exercise lacks or needs', async () => {
      await expect(api.recordFluxSet(fluxSet({ exerciseId: 'nope' }))).rejects.toThrow(
        'Unknown Flux exercise',
      );
      await expect(api.recordFluxSet(fluxSet({ kind: 'guidedHold' }))).rejects.toThrow('romReps');
      await expect(api.recordFluxSet(fluxSet({ side: 'a' }))).rejects.toThrow('has no side');
      await expect(
        api.recordFluxSet(
          fluxSet({ exerciseId: 'upper-trap-stretch', kind: 'holdAtTarget', side: null }),
        ),
      ).rejects.toThrow('needs a side');
      expect(await api.listFluxSets()).toEqual([]);
    });

    it('flux: a stopped-early set round-trips its flag and planned count; an empty one is refused', async () => {
      const stopped = await api.recordFluxSet(
        fluxSet({ count: 2, stoppedEarly: true, planned: 10 }),
      );
      expect(stopped).toMatchObject({ count: 2, stoppedEarly: true, planned: 10 });
      expect((await api.listFluxSets()).find((s) => s.id === stopped.id)).toMatchObject({
        stoppedEarly: true,
        planned: 10,
      });
      await expect(
        api.recordFluxSet(fluxSet({ count: 0, stoppedEarly: true, planned: 10 })),
      ).rejects.toThrow('first rep');
    });

    it('flux: delete is a soft-delete — gone from list and export, and a retry of it stays gone', async () => {
      const input = fluxSet();
      const kept = await api.recordFluxSet(fluxSet());
      const gone = await api.recordFluxSet(input);
      await api.deleteFluxSet(gone.id);
      await api.deleteFluxSet('01HZZZZZZZZZZZZZZZZZZZZZZZ'); // absent: a no-op
      expect((await api.listFluxSets()).map((s) => s.id)).toEqual([kept.id]);
      expect((await api.exportData()).fluxSets.map((s) => s.id)).toEqual([kept.id]);
      // An outbox retry of the deleted set doesn't bring it back — and a second delete changes nothing.
      const first = (await api.recordFluxSet(input)).deletedAt;
      expect(first).not.toBeNull();
      advance(1000);
      await api.deleteFluxSet(gone.id);
      expect((await api.recordFluxSet(input)).deletedAt).toBe(first);
      expect((await api.listFluxSets()).map((s) => s.id)).toEqual([kept.id]);
    });

    // ExportBundle now catches a missing OR stray key at compile time (both impls return a checked
    // object literal), so this assertion is a runtime backstop rather than the primary guard. It still
    // earns its place: excess-property checking evaporates the moment an impl returns a variable, a
    // spread, or an `as` cast, and it can't see a declared-but-actually-undefined value or a key the
    // HTTP layer's JSON round-trip drops. Listing the collections here is deliberate double-entry —
    // don't replace it with a constant the implementations also import.
    it('calibration integrity: done without an estimate or with actual 0 is refused', async () => {
      const bare = await api.createTask({ title: 'bare' });
      await api.transitionTask(bare.id, 'in_progress');
      await api.setTaskActual(bare.id, 10);
      await expect(api.transitionTask(bare.id, 'done')).rejects.toThrow(/estimate and an actual/);
      const idle = await api.createTask({ title: 'idle', estimateMin: 30 });
      await api.transitionTask(idle.id, 'in_progress');
      await expect(api.transitionTask(idle.id, 'done')).rejects.toThrow(/estimate and an actual/);
      await api.setTaskActual(idle.id, 0); // still fine while open
      await expect(api.transitionTask(idle.id, 'done')).rejects.toThrow(/estimate and an actual/);
      expect((await api.getTask(idle.id))?.status).toBe('in_progress');
    });

    it('calibration integrity: a retro estimate locks at done, and the source says how', async () => {
      const finish = async (id: string, actual: number) => {
        await api.setTaskActual(id, actual);
        return api.transitionTask(id, 'done');
      };
      const late = await api.createTask({ title: 'late' });
      await api.transitionTask(late.id, 'in_progress');
      await api.setTaskEstimate(late.id, 25, null);
      expect(await finish(late.id, 40)).toMatchObject({
        estimateLockedMin: 25,
        estimateSource: 'retro',
      });
      const planned = await api.createTask({ title: 'planned', estimateMin: 30 });
      await api.transitionTask(planned.id, 'in_progress');
      expect((await finish(planned.id, 40)).estimateSource).toBe('planned');
      const revised = await api.createTask({ title: 'revised', estimateMin: 30 });
      await api.transitionTask(revised.id, 'in_progress');
      await api.setTaskEstimate(revised.id, 60, null);
      expect(await finish(revised.id, 75)).toMatchObject({
        estimateLockedMin: 30,
        estimateSource: 'revised',
      });
      const points = await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' });
      expect(points.find((p) => p.taskId === revised.id)).toMatchObject({
        estimateLockedMin: 30,
        estimateMin: 60,
        estimateSource: 'revised',
      });
      expect(points.find((p) => p.taskId === late.id)?.estimateSource).toBe('retro');
    });

    // Backfill (calibration.ts; docs/areas/calibration/dev-lane.md): old tickets closed with real minutes,
    // dated to the day they shipped, kept as points that never score the gap.
    const ALL = { from: '2000-01-01', to: '2100-01-01' };
    it('backfill: closes tickets done on their day, marked, as points with their area', async () => {
      at('2026-11-19');
      const dev = await api.upsertCategory({ label: 'Dev', isWork: true, area: 'aperture' });
      const a = await api.createTask({ title: 'shipped a', estimateMin: 30, categoryId: dev.id });
      const b = await api.createTask({ title: 'shipped b', categoryId: dev.id });
      await api.transitionTask(a.id, 'planned');
      const res = await api.backfillTasks([
        { id: a.id, actualMin: 45, completedDay: '2026-11-10' },
        { id: b.id, actualMin: 20, estimateMin: 15, completedDay: '2026-11-12' },
      ]);
      expect(res.map((r) => [r.id, r.outcome])).toEqual([
        [a.id, 'done'],
        [b.id, 'done'],
      ]);
      expect(res[0]!.task).toMatchObject({
        status: 'done',
        backfilled: true,
        actualAccruedMin: 45,
        estimateLockedMin: 30,
        estimateSource: 'planned',
      });
      expect(res[1]!.task).toMatchObject({ estimateLockedMin: 15, estimateSource: 'retro' });
      const got = (await api.getTask(a.id))!;
      expect(dayKeyInZone(got.completedAt!, USER_TIME_ZONE, 4)).toBe('2026-11-10');
      expect(got.startedAt!).toBeLessThanOrEqual(got.completedAt!);
      const points = await api.getCalibration(ALL);
      expect(points.find((p) => p.taskId === a.id)).toMatchObject({
        day: '2026-11-10',
        area: 'aperture',
        backfilled: true,
      });
      expect(points.find((p) => p.taskId === b.id)?.day).toBe('2026-11-12');
    });

    it('backfill: one bad row refuses the whole batch, naming it, and writes nothing', async () => {
      at('2026-11-19');
      const ok = await api.createTask({ title: 'ok', estimateMin: 30 });
      const parent = await api.createTask({ title: 'parent' });
      const part = await api.createTask({ title: 'part', estimateMin: 10, parentId: parent.id });
      const none = await api.createTask({ title: 'no estimate' });
      const row = (id: string, over = {}) => ({
        id,
        actualMin: 10,
        completedDay: '2026-11-10',
        ...over,
      });
      const refused: [unknown[], RegExp][] = [
        [[], /at least one/],
        [[row(ok.id), row('nope')], /Row 2 \(nope\): not found/],
        [[row(ok.id), row(ok.id)], /listed twice/],
        [[row(ok.id, { actualMin: 0 })], /actualMin/],
        [[row(ok.id, { actualMin: 1.5 })], /actualMin/],
        [[row(ok.id, { estimateMin: 0 })], /estimateMin/],
        [[row(ok.id, { completedDay: '2026-11-20' })], /after today/],
        [[row(ok.id, { completedDay: '11/10/2026' })], /completedDay/],
        [[row(ok.id), row(parent.id)], /has parts/],
        [[row(part.id)], /is a part/],
        [[row(none.id)], /no estimate/],
      ];
      for (const [inputs, msg] of refused)
        await expect(api.backfillTasks(inputs as never)).rejects.toThrow(msg);
      expect((await api.getTask(ok.id))!.status).toBe('backlog');
      expect((await api.getCalibration(ALL)).some((p) => p.taskId === ok.id)).toBe(false);
    });

    it('backfill: refuses the shapes with side effects — errand, cancelled, done unmarked', async () => {
      at('2026-11-19');
      await api.upsertPlace({ name: 'Store', slug: 'store' });
      const errand = await api.createTask({ title: 'milk', place: 'store' });
      const dropped = await api.createTask({ title: 'dropped', estimateMin: 5 });
      await api.transitionTask(dropped.id, 'cancelled');
      const closed = await api.createTask({ title: 'closed', estimateMin: 5 });
      await api.transitionTask(closed.id, 'in_progress');
      await api.setTaskActual(closed.id, 5);
      await api.transitionTask(closed.id, 'done');
      const row = (id: string) => [{ id, actualMin: 10, completedDay: '2026-11-10' }];
      await expect(api.backfillTasks(row(errand.id))).rejects.toThrow(/errand/);
      await expect(api.backfillTasks(row(dropped.id))).rejects.toThrow(/cancelled/);
      await expect(api.backfillTasks(row(closed.id))).rejects.toThrow(/update_task backfilled/);
    });

    it('backfill: a rerun skips what landed and changes nothing', async () => {
      at('2026-11-19');
      const a = await api.createTask({ title: 'a', estimateMin: 30 });
      const batch = [{ id: a.id, actualMin: 45, completedDay: '2026-11-10' }];
      const first = (await api.backfillTasks(batch))[0]!.task;
      advance(60_000);
      const again = await api.backfillTasks([{ ...batch[0]!, actualMin: 99 }]);
      expect(again.map((r) => r.outcome)).toEqual(['skipped']);
      expect(await api.getTask(a.id)).toMatchObject({
        actualAccruedMin: 45,
        completedAt: first.completedAt,
        updatedAt: first.updatedAt,
      });
    });

    it('backfill: a note is appended in the same write; a rerun never appends again; an overflow refuses the batch', async () => {
      at('2026-11-19');
      const a = await api.createTask({ title: 'a', estimateMin: 30 });
      await api.setTaskNotes(a.id, 'Scoped it.');
      const b = await api.createTask({ title: 'b', estimateMin: 30 });
      const batch = [
        { id: a.id, actualMin: 45, completedDay: '2026-11-10', note: 'Shipped it.' },
        { id: b.id, actualMin: 20, completedDay: '2026-11-10', note: 'Done.' },
      ];
      const res = await api.backfillTasks(batch);
      expect(res.map((r) => r.task.notes)).toEqual(['Scoped it.\n\nShipped it.', 'Done.']);
      expect((await api.getTask(a.id))?.notes).toBe('Scoped it.\n\nShipped it.');
      const again = await api.backfillTasks(batch.map((r) => ({ ...r, note: 'Again.' })));
      expect(again.map((r) => r.outcome)).toEqual(['skipped', 'skipped']);
      expect((await api.getTask(a.id))?.notes).toBe('Scoped it.\n\nShipped it.');

      const c = await api.createTask({ title: 'c', estimateMin: 30 });
      const d = await api.createTask({ title: 'd', estimateMin: 30 });
      await api.setTaskNotes(d.id, 'x'.repeat(4990));
      await expect(
        api.backfillTasks([
          { id: c.id, actualMin: 10, completedDay: '2026-11-10', note: 'Fine.' },
          { id: d.id, actualMin: 10, completedDay: '2026-11-10', note: 'y'.repeat(9) },
        ]),
      ).rejects.toThrow(/Row 2 .*would take its notes to 5,001 characters/);
      expect(await api.getTask(c.id)).toMatchObject({ status: 'backlog', notes: null });
    });

    it('backfill: the mark is set and cleared on a done task, never on an open one or a parent', async () => {
      at('2026-11-19');
      const t = await api.createTask({ title: 'closed by hand', estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 40);
      const done = await api.transitionTask(t.id, 'done');
      const marked = await api.setTaskBackfilled(t.id, true);
      expect(marked).toMatchObject({ backfilled: true, completedAt: done.completedAt });
      expect((await api.getCalibration(ALL)).find((p) => p.taskId === t.id)?.backfilled).toBe(true);
      expect((await api.setTaskBackfilled(t.id, false)).backfilled).toBe(false);
      expect((await api.getCalibration(ALL)).find((p) => p.taskId === t.id)?.backfilled).toBe(
        false,
      );
      const open = await api.createTask({ title: 'open', estimateMin: 30 });
      await expect(api.setTaskBackfilled(open.id, true)).rejects.toThrow(/done task/);
      expect((await api.setTaskBackfilled(open.id, false)).backfilled ?? false).toBe(false);
      await expect(api.setTaskBackfilled('nope', true)).rejects.toThrow();
    });

    it('calibration: a point carries its category’s area now, and an unmarked one reads scored', async () => {
      at('2026-11-19');
      const cat = await api.upsertCategory({ label: 'Side', isWork: true, area: 'aperture' });
      const t = await api.createTask({ title: 't', estimateMin: 30, categoryId: cat.id });
      const loose = await api.createTask({ title: 'loose', estimateMin: 30 });
      for (const id of [t.id, loose.id]) {
        await api.transitionTask(id, 'in_progress');
        await api.setTaskActual(id, 30);
        await api.transitionTask(id, 'done');
      }
      const point = async (id: string) =>
        (await api.getCalibration(ALL)).find((p) => p.taskId === id);
      expect(await point(t.id)).toMatchObject({ area: 'aperture', backfilled: false });
      expect(await point(loose.id)).toMatchObject({ area: 'personal', backfilled: false });
      await api.setCategoryArea(cat.id, 'school');
      expect((await point(t.id))?.area).toBe('school');
    });

    it('calibration integrity: rollover keeps the lock through a rescope', async () => {
      const t = await api.createTask({ title: 'rolled', estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      await api.transitionTask(t.id, 'backlog');
      await api.setTaskEstimate(t.id, 45, null);
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 50);
      expect(await api.transitionTask(t.id, 'done')).toMatchObject({
        estimateLockedMin: 30,
        estimateSource: 'revised',
      });
    });

    it('calibration integrity: a done task takes no actual of 0, a cancelled estimate stays read-only', async () => {
      const t = await api.createTask({ title: 'measured', estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 20);
      await api.transitionTask(t.id, 'done');
      await expect(api.setTaskActual(t.id, 0)).rejects.toThrow(/estimate and an actual/);
      expect((await api.getTask(t.id))?.actualAccruedMin).toBe(20);
      await expect(api.setTaskEstimate(t.id, 90, null)).rejects.toThrow(/history/); // it has a lock
      const gone = await api.createTask({ title: 'gone' });
      await api.transitionTask(gone.id, 'cancelled');
      await expect(api.setTaskEstimate(gone.id, 90, null)).rejects.toThrow(/history/);
    });

    it('calibration integrity: a parent whose parts went takes one backfill, as a legacy row does', async () => {
      const p = await api.createTask({ title: 'was a parent' });
      const part = await api.createTask({ title: 'its part', parentId: p.id });
      await api.transitionTask(part.id, 'in_progress');
      await api.setTaskEstimate(part.id, 5, null);
      await api.setTaskActual(part.id, 7);
      await api.transitionTask(part.id, 'done');
      const done = await api.transitionTask(p.id, 'done');
      expect(done).toMatchObject({ estimateLockedMin: null, actualAccruedMin: 7 });
      await expect(api.setTaskEstimate(p.id, 30, null)).rejects.toThrow(); // still a parent
      await api.deleteTask(part.id);
      expect(await api.setTaskEstimate(p.id, 30, null)).toMatchObject({
        estimateLockedMin: 30,
        estimateSource: 'retro',
      });
      await expect(api.setTaskEstimate(p.id, 40, null)).rejects.toThrow(/history/);
    });

    it('calibration integrity: a done split of an unscoped task needs its estimate; the follow-up is unaffected', async () => {
      const t = await api.createTask({ title: 'unscoped split' });
      await api.transitionTask(t.id, 'in_progress');
      const followUp = { title: 'rest', estimateMin: null };
      await expect(
        api.splitTask(t.id, { finish: 'done', actualMin: 20, followUp }),
      ).rejects.toThrow(/estimate and an actual/);
      expect((await api.listTasks()).filter((x) => x.title === 'rest')).toEqual([]); // nothing written
      const split = await api.splitTask(t.id, {
        finish: 'done',
        actualMin: 20,
        estimateMin: 15,
        followUp,
      });
      expect(split.original).toMatchObject({
        status: 'done',
        estimateLockedMin: 15,
        estimateSource: 'retro',
      });
      expect(split.followUp).toMatchObject({ estimateMin: null, estimateLockedMin: null });
      expect(split.followUp.estimateSource ?? null).toBeNull();
    });

    it('export: exposes exactly the known collections, with created entities in them', async () => {
      const t = await api.createTask({ title: 'exportable' });
      const { sitting } = await startSitting(api, { problem: { titleSlug: 'two-sum' } });
      await api.lcSittingEvents({
        sittingId: sitting.id,
        events: [lcSnap('a', LC_T0 + 1), lcJudged('submit', 10, 'Accepted', LC_T0 + 2, 1, 1)],
      });
      const story = await api.createStory({ title: 'exportable story' });
      const flux = await api.recordFluxSet(fluxSet());
      const { attachment } = await api.createAttachmentUploadUrl({
        taskId: t.id,
        filename: 'e.png',
        contentType: 'image/png',
        size: 10,
      });
      await api.confirmAttachment(attachment.id);
      const data = await api.exportData();
      expect(Object.keys(data).sort()).toEqual(
        [
          'attachments',
          'bodyActivities',
          'bodyCheckins',
          'categories',
          'coachAttempts',
          'coachDays',
          'coachFocus',
          'coachVoids',
          'days',
          'exportedAt',
          'financeAccounts',
          'financeItems',
          'financeRules',
          'financeSyncStates',
          'financeTransactions',
          'fluxSets',
          'foodDays',
          'foodEntries',
          'foods',
          'gcalSyncStates',
          'habitChecks',
          'habits',
          'ideas',
          'leetcodeProblems',
          'legacyLeetcodeAttempts',
          'logEntries',
          'mocks',
          'nutritionProfile',
          'nutritionTargets',
          'places',
          'plans',
          'rolls',
          'series',
          'sessions',
          'settings',
          'sittingHeadRows',
          'sittingLive',
          'sittings',
          'stepsDays',
          'stories',
          'tasks',
          'userId',
          'weighIns',
        ].sort(),
      );
      expect(data.tasks.map((x) => x.id)).toContain(t.id);
      expect(data.sittings.map((x) => x.id)).toContain(sitting.id);
      expect(data.leetcodeProblems.map((x) => x.slug)).toContain('two-sum');
      // Runs and submits are kept; the raw bulk (snapshots) and the replay stay out.
      expect(data.sittingHeadRows.map((e) => [e.type, e.verdict?.verdict])).toEqual([
        ['submit', 'accepted'],
      ]);
      expect(data.sittingLive.map((l) => l.sittingId)).toEqual([sitting.id]);
      expect(data.stories.map((x) => x.id)).toContain(story.id);
      expect(data.fluxSets.map((x) => x.id)).toContain(flux.id);
      expect(data.attachments.map((x) => x.id)).toContain(attachment.id); // ready rows only
      // Materialised, never the stub's nullable storage state — nothing in this test triggers
      // ensureSettings() beforehand, so a stub that exported store.settings raw would fail here.
      expect(data.settings).toBeTruthy();
    });

    // Soft-deleted rows stay out of the export. The two impls used to disagree — the stub spread its
    // raw store (tombstones included), the backend's repo reads are alive()-filtered (excluded) — and
    // no type can catch that, since both are well-typed arrays of the same element. Two probes because
    // they take different paths: deleteCategory writes deletedAt (the backend via updateCategory's casUpdate), removePlan goes
    // through the stub's softDelete. (Not uncheckHabit — the stub soft-deletes it but the backend
    // hard-deletes, so it can't distinguish filtering from absence.)
    it('export: excludes soft-deleted rows', async () => {
      const gone = await api.upsertCategory({ label: 'Gone', isWork: false });
      const kept = await api.upsertCategory({ label: 'Kept', isWork: true });
      await api.deleteCategory(gone.id, null); // unreferenced → a null target is allowed

      const task = await api.createTask({ title: 'planned then unplanned' });
      const plan = await api.upsertPlan({
        taskId: task.id,
        day: '2026-01-05',
        plannedMinutes: 30,
        order: 1,
      });
      await api.removePlan(plan.id);

      // A confirmed-then-deleted attachment is a tombstone; a never-confirmed one is pending. Neither
      // belongs in the export (ready + alive only).
      const { attachment: goneAtt } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'gone.png',
        contentType: 'image/png',
        size: 10,
      });
      await api.confirmAttachment(goneAtt.id);
      await api.deleteAttachment(goneAtt.id);
      const { attachment: pendingAtt } = await api.createAttachmentUploadUrl({
        taskId: task.id,
        filename: 'pending.png',
        contentType: 'image/png',
        size: 10,
      });

      const data = await api.exportData();
      expect(data.categories.map((c) => c.id)).toContain(kept.id);
      expect(data.categories.map((c) => c.id)).not.toContain(gone.id);
      expect(data.plans.map((p) => p.id)).not.toContain(plan.id);
      expect(data.tasks.map((t) => t.id)).toContain(task.id); // the task itself survives
      expect(data.attachments.map((a) => a.id)).not.toContain(goneAtt.id); // tombstoned
      expect(data.attachments.map((a) => a.id)).not.toContain(pendingAtt.id); // never confirmed
    });

    // --- Finances ------------------------------------------------------------
    // Both impls replay the shared Sandbox-shaped fixtures (financeFixtures.ts) anchored to the same
    // day, the user's (the stub's local day, under the app's pinned zone), and both run the sync inline
    // here (stub: in-process; lambda: InlineInvoker + InMemoryPlaid), so the whole connect → sync →
    // sort loop is compared end to end.
    const finToday = () => dayKeyInZone(clock, USER_TIME_ZONE, 4); // the user's day, as the Lambda reads it
    const connectBare = () =>
      api.exchangePlaidPublicToken({
        publicToken: 'public-fixture',
        institution: FIXTURE_INSTITUTION,
        accounts: FIXTURE_LINK_ACCOUNTS,
      });
    // Connect, then mark both fixture card payments — the period starts today−8, previous today−38.
    const connect = async () => {
      const item = await connectBare();
      for (const id of ['fx-ccpay-card-40', 'fx-ccpay-card-10'])
        await api.setFinancePeriodStart(id, true);
      return item;
    };
    const finRange = async () => {
      const o = await api.getFinanceOverview({ today: finToday() });
      return { from: o.period.previous.start, to: o.period.end };
    };

    it('finance: an empty overview falls back to the payment day and the default budget', async () => {
      const o = await api.getFinanceOverview({ today: finToday() });
      expect(o.items).toEqual([]);
      expect(o.accounts).toEqual([]);
      expect(o.period.source).toBe('payment_day');
      expect(o.period.lastPaymentDate).toBeNull();
      expect(o.budgetCents).toBe(50000);
      expect(o.leftCents).toBe(50000);
      expect(o.unsortedCount).toBe(0);
      expect(o.sync.lastSyncedAt).toBeNull();
      expect([o.sync.lastError, o.sync.lastErrorAt]).toEqual([null, null]);
    });

    it('finance: connect → sync → list → bucket → overview', async () => {
      const link = await api.createPlaidLinkToken({ mode: 'connect' });
      expect(link.linkToken).toBeTruthy();
      const item = await connect();
      expect(item.institutionName).toBe('First Platypus Bank');
      expect(item.status).toBe('ok');

      const o = await api.getFinanceOverview({ today: finToday() });
      expect(o.accounts).toHaveLength(3);
      expect(o.period.source).toBe('marked');
      expect(o.unsortedCount).toBeGreaterThan(0);
      expect(o.sync.lastSyncedAt).not.toBeNull();
      expect(o.sync.syncing).toBe(false);

      const txns = await api.listFinanceTransactions(await finRange());
      const chipotle = txns.filter(
        (t) => t.merchantName === 'Chipotle' && t.date >= o.period.start,
      );
      expect(chipotle.length).toBeGreaterThan(0);
      expect(txns.map((t) => t.date)).toEqual([...txns.map((t) => t.date)].sort().reverse()); // date desc

      const set = await api.setFinanceBucket({ ids: chipotle.map((t) => t.id), bucket: 'budget' });
      expect(set.every((t) => t.bucket === 'budget' && t.bucketSetBy === 'user')).toBe(true);
      const total = chipotle.reduce((n, t) => n + t.rawAmountCents, 0);
      const after = await api.getFinanceOverview({ today: finToday() });
      expect(after.spentCents).toBe(total);
      expect(after.leftCents).toBe(50000 - total);
      expect(after.unsortedCount).toBe(o.unsortedCount - chipotle.length);

      // Push one charge into the previous period → it leaves the current total.
      await api.setFinancePeriodOverride(chipotle[0]!.id, 'previous');
      const moved = await api.getFinanceOverview({ today: finToday() });
      expect(moved.spentCents).toBe(total - chipotle[0]!.rawAmountCents);

      const noted = await api.setFinanceNote(chipotle[0]!.id, 'split with sam');
      expect(noted.note).toBe('split with sam');
      const unsorted = await api.setFinanceBucket({ ids: [chipotle[0]!.id], bucket: null });
      expect(unsorted[0]!.bucketSetBy).toBeNull();
    });

    it('finance: "Always" saves a rule and applies it to every unsorted match', async () => {
      await connect();
      const txns = await api.listFinanceTransactions({
        from: addDays(finToday(), -400),
        to: finToday(),
      });
      const uber = txns.filter((t) => t.merchantName === 'Uber');
      expect(uber.length).toBeGreaterThan(1);
      const changed = await api.setFinanceBucket({
        ids: [uber[0]!.id],
        bucket: 'i_pay',
        rule: { pattern: '  Uber ' },
      });
      expect(changed.map((t) => t.id).sort()).toEqual(uber.map((t) => t.id).sort());
      expect(changed.find((t) => t.id === uber[0]!.id)!.bucketSetBy).toBe('user');
      expect(
        changed.filter((t) => t.id !== uber[0]!.id).every((t) => t.bucketSetBy === 'rule'),
      ).toBe(true);
      const rules = await api.listFinanceRules();
      expect(rules.map((r) => [r.pattern, r.bucket])).toEqual([['uber', 'i_pay']]);

      // Saving the same pattern again updates the rule instead of duplicating it.
      await api.upsertFinanceRule({ pattern: 'UBER', bucket: 'budget' });
      expect((await api.listFinanceRules()).map((r) => [r.pattern, r.bucket])).toEqual([
        ['uber', 'budget'],
      ]);
      const extra = await api.upsertFinanceRule({ pattern: 'amazon', bucket: 'parents_pay' });
      await api.deleteFinanceRule(extra.id);
      expect((await api.listFinanceRules()).map((r) => r.pattern)).toEqual(['uber']);
      await expect(api.upsertFinanceRule({ pattern: '   ', bucket: 'budget' })).rejects.toThrow();
      await expect(
        api.setFinanceBucket({ ids: [uber[0]!.id], bucket: null, rule: { pattern: 'uber' } }),
      ).rejects.toThrow();
    });

    it('finance: "Not spending" leaves every total and the queue; Always makes it stick', async () => {
      await connect();
      const o = await api.getFinanceOverview({ today: finToday() });
      const txns = await api.listFinanceTransactions(await finRange());
      const uber = txns.filter((t) => t.merchantName === 'Uber' && t.bucket === null);
      expect(uber.length).toBeGreaterThan(0);
      const changed = await api.setFinanceBucket({
        ids: [uber[0]!.id],
        bucket: 'not_spending',
        rule: { pattern: 'uber' },
      });
      expect(changed.every((t) => t.bucket === 'not_spending')).toBe(true);
      const changedIds = changed.map((t) => t.id);
      for (const t of uber) expect(changedIds).toContain(t.id); // the sweep reached every one
      expect(changed.find((t) => t.id === uber[0]!.id)!.bucketSetBy).toBe('user');
      expect(
        changed.filter((t) => t.id !== uber[0]!.id).every((t) => t.bucketSetBy === 'rule'),
      ).toBe(true);
      expect((await api.listFinanceRules()).map((r) => [r.pattern, r.bucket])).toEqual([
        ['uber', 'not_spending'],
      ]);
      const after = await api.getFinanceOverview({ today: finToday() });
      expect(after.unsortedCount).toBe(o.unsortedCount - uber.length);
      expect(after.unsortedCents).toBe(
        o.unsortedCents - uber.reduce((n, t) => n + t.rawAmountCents, 0),
      );
      expect(after.buckets).toEqual(o.buckets);
      expect(after.spentCents).toBe(o.spentCents);

      // Budget → Not spending puts spent back exactly where it was.
      const inv = txns.find((t) => t.id === 'fx-brokerage')!;
      await api.setFinanceBucket({ ids: [inv.id], bucket: 'budget' });
      const inBudget = await api.getFinanceOverview({ today: finToday() });
      expect(inBudget.spentCents).toBe(after.spentCents + inv.rawAmountCents);
      await api.setFinanceBucket({ ids: [inv.id], bucket: 'not_spending' });
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(
        after.spentCents,
      );

      await expect(
        api.setFinanceBucket({ ids: [inv.id], bucket: 'bogus' as never }),
      ).rejects.toThrow('Unknown bucket: bogus');
      await expect(
        api.upsertFinanceRule({ pattern: 'x', bucket: 'bogus' as never }),
      ).rejects.toThrow('Unknown bucket: bogus');
    });

    it('finance: refuses to link the same accounts twice', async () => {
      await connect();
      await expect(connect()).rejects.toThrow(/already/i);
      expect((await api.getFinanceOverview({ today: finToday() })).items).toHaveLength(1);
    });

    it("finance: a posted charge inherits the pending row's bucket and note", async () => {
      await connect();
      await api.setFinanceBucket({ ids: ['fx-pending-1'], bucket: 'parents_pay' });
      await api.setFinanceNote('fx-pending-1', 'dinner');
      advance(1000);
      const r = await api.requestFinanceSync({ refresh: false });
      expect(r.accepted).toBe(true);
      const txns = await api.listFinanceTransactions(await finRange());
      expect(txns.find((t) => t.id === 'fx-pending-1')).toBeUndefined();
      const posted = txns.find((t) => t.id === 'fx-posted-1')!;
      expect(posted.bucket).toBe('parents_pay');
      expect(posted.note).toBe('dinner');
      expect(posted.pending).toBe(false);
    });

    it('finance: a posted charge inherits a pending row’s Not spending', async () => {
      await connect();
      await api.setFinanceBucket({ ids: ['fx-pending-1'], bucket: 'not_spending' });
      advance(1000);
      await api.requestFinanceSync({ refresh: false });
      const txns = await api.listFinanceTransactions(await finRange());
      expect(txns.find((t) => t.id === 'fx-posted-1')!.bucket).toBe('not_spending');
    });

    it('finance: refresh has a cooldown', async () => {
      await connect();
      expect((await api.requestFinanceSync({ refresh: true })).accepted).toBe(true);
      const refused = await api.requestFinanceSync({ refresh: true });
      expect(refused.accepted).toBe(false);
      expect(refused.nextAllowedAt).toBeGreaterThan(clock);
      advance(FINANCE_REFRESH_COOLDOWN_MS);
      expect((await api.requestFinanceSync({ refresh: true })).accepted).toBe(true);
    });

    it('finance: account flip/hide persist, and removing the item drops it from the overview', async () => {
      const item = await connect();
      const o = await api.getFinanceOverview({ today: finToday() });
      const card = o.accounts.find((a) => a.type === 'credit')!;
      const flipped = await api.updateFinanceAccount(card.id, { signOverride: 'flip' });
      expect(flipped.signOverride).toBe('flip');
      const hidden = await api.updateFinanceAccount(card.id, { hidden: true });
      expect(hidden.hidden).toBe(true);
      expect(hidden.signOverride).toBe('flip');

      const updated = await api.completePlaidUpdate(item.id);
      expect(updated.id).toBe(item.id);

      await api.removePlaidItem(item.id);
      const gone = await api.getFinanceOverview({ today: finToday() });
      expect(gone.items).toEqual([]);
      expect(gone.accounts).toEqual([]);
      expect(gone.unsortedCount).toBe(0);
    });

    it('finance: hidden and flipped accounts change the totals the same way everywhere', async () => {
      await connect();
      const o = await api.getFinanceOverview({ today: finToday() });
      const card = o.accounts.find((a) => a.type === 'credit')!;
      const txns = await api.listFinanceTransactions(await finRange());
      const charge = txns.find(
        (t) => t.accountId === card.id && t.rawAmountCents > 0 && t.date >= o.period.start,
      )!;
      await api.setFinanceBucket({ ids: [charge.id], bucket: 'budget' });
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(
        charge.rawAmountCents,
      );

      // Flipped, the charge reads as a card credit (a refund) and nets negative.
      await api.updateFinanceAccount(card.id, { signOverride: 'flip' });
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(
        -charge.rawAmountCents,
      );

      await api.updateFinanceAccount(card.id, { signOverride: 'auto', hidden: true });
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(0);
    });

    it('finance: a "current" override pulls a last-period charge into this period', async () => {
      await connect();
      const o = await api.getFinanceOverview({ today: finToday() });
      const txns = await api.listFinanceTransactions(await finRange());
      const old = txns.find(
        (t) =>
          t.accountId === 'acct-fixture-card' && t.rawAmountCents > 0 && t.date < o.period.start,
      )!;
      await api.setFinanceBucket({ ids: [old.id], bucket: 'budget' });
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(0);
      await api.setFinancePeriodOverride(old.id, 'current');
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(
        old.rawAmountCents,
      );
    });

    it('finance: unknown ids — bucket sets are all-or-nothing, account patch throws, remove is a no-op', async () => {
      await connect();
      const [first] = await api.listFinanceTransactions(await finRange());
      await expect(
        api.setFinanceBucket({ ids: [first!.id, 'nope'], bucket: 'budget' }),
      ).rejects.toThrow();
      const again = await api.listFinanceTransactions(await finRange());
      expect(again.find((t) => t.id === first!.id)!.bucket).toBe(first!.bucket); // untouched
      await expect(api.updateFinanceAccount('nope', { hidden: true })).rejects.toThrow();
      await api.removePlaidItem('nope');
      expect((await api.getFinanceOverview({ today: finToday() })).items).toHaveLength(1);
    });

    it('finance: linking a refund nets it against the charge’s bucket and period', async () => {
      await connect();
      await api.setFinanceBucket({ ids: ['fx-card-8'], bucket: 'budget' });
      const before = await api.getFinanceOverview({ today: finToday() });
      expect(before.spentCents).toBe(3000);

      const linked = await api.linkFinanceRefund('fx-refund-1', 'fx-card-8');
      expect(linked.refundOfId).toBe('fx-card-8');
      expect(linked.bucket).toBeNull();
      const after = await api.getFinanceOverview({ today: finToday() });
      expect(after.spentCents).toBe(0);
      expect(after.unsortedCount).toBe(before.unsortedCount - 1);

      await api.linkFinanceRefund('fx-refund-1', null);
      const unlinked = await api.getFinanceOverview({ today: finToday() });
      expect(unlinked.spentCents).toBe(3000);
      expect(unlinked.unsortedCount).toBe(before.unsortedCount);
    });

    it('finance: a partial refund nets partially and follows the charge into its period', async () => {
      await connect();
      await api.linkFinanceRefund('fx-refund-2', 'fx-card-14');
      await api.setFinanceBucket({ ids: ['fx-card-14'], bucket: 'budget' });
      // The charge is in the previous period — so is its refund, though it's dated this period.
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(0);
      await api.setFinancePeriodOverride('fx-card-14', 'current');
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(2500 - 1500);
    });

    financeSplitContract({ api: () => api, finToday, connect, advance, finRange });

    it('finance: refund link validation', async () => {
      await connect();
      await expect(api.linkFinanceRefund('fx-card-8', 'fx-card-2')).rejects.toThrow(); // charge as refund
      await expect(api.linkFinanceRefund('fx-refund-1', 'fx-refund-2')).rejects.toThrow(); // onto a credit
      await expect(api.linkFinanceRefund('fx-refund-1', 'fx-refund-1')).rejects.toThrow(); // self
      // Any size: $15 onto a $5.00 charge links, and counts only $5.00 (capRefunds).
      expect((await api.linkFinanceRefund('fx-refund-2', 'fx-card-10')).refundOfId).toBe(
        'fx-card-10',
      );
      await api.linkFinanceRefund('fx-refund-2', null);
      await expect(api.linkFinanceRefund('fx-ccpay-card-10', 'fx-card-8')).rejects.toThrow(); // a payment
      await expect(api.linkFinanceRefund('nope', 'fx-card-8')).rejects.toThrow();
      await expect(api.linkFinanceRefund('fx-refund-1', 'nope')).rejects.toThrow();
      await expect(api.linkFinanceRefund('fx-refund-2', 'fx-xfer-chk')).rejects.toThrow(); // transfer out

      await api.linkFinanceRefund('fx-refund-1', 'fx-card-8');
      // "Always" for the merchant sorts the other Amazon charges but leaves the linked refund alone.
      await api.setFinanceBucket({
        ids: ['fx-card-28'],
        bucket: 'i_pay',
        rule: { pattern: 'amazon' },
      });
      const txns = await api.listFinanceTransactions({
        from: addDays(finToday(), -400),
        to: finToday(),
      });
      const refund = txns.find((t) => t.id === 'fx-refund-1')!;
      expect(refund.bucket).toBeNull();
      expect(refund.refundOfId).toBe('fx-card-8');

      // Sorting or moving a linked refund yourself unlinks it.
      const [sorted] = await api.setFinanceBucket({ ids: ['fx-refund-1'], bucket: 'budget' });
      expect([sorted!.bucket, sorted!.refundOfId]).toEqual(['budget', null]);
      await api.linkFinanceRefund('fx-refund-1', 'fx-card-8');
      const moved = await api.setFinancePeriodOverride('fx-refund-1', 'current');
      expect(moved.refundOfId).toBeNull();
    });

    it('finance: a transfer-tagged deposit links as the refund of a checking charge and nets it to $0', async () => {
      await connect();
      await api.setFinanceBucket({ ids: ['fx-rent'], bucket: 'budget' });
      const before = await api.getFinanceOverview({ today: finToday() });
      expect(before.spentCents).toBe(80000);
      // $800.50 back against $800.00: links, and counts only what was left of the charge.
      const linked = await api.linkFinanceRefund('fx-reimburse', 'fx-rent');
      expect(linked.refundOfId).toBe('fx-rent');
      const after = await api.getFinanceOverview({ today: finToday() });
      expect([after.spentCents, after.leftCents]).toEqual([0, 50000]);
      expect(after.unsortedCount).toBe(before.unsortedCount);
      const view = deriveFinanceView(
        after,
        await api.listFinanceTransactions(financeListRange(finToday(), after)),
      );
      expect(view.refunded.get('fx-rent')).toBe(80000);
      expect(view.counted.get('fx-reimburse')).toBe(80000);
      await api.linkFinanceRefund('fx-reimburse', null);
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(80000);
    });

    it('finance: an over-refund on an unsorted charge takes it out of the queue, never below $0', async () => {
      await connect();
      const before = await api.getFinanceOverview({ today: finToday() });
      await api.linkFinanceRefund('fx-reimburse', 'fx-rent');
      const after = await api.getFinanceOverview({ today: finToday() });
      expect(after.unsortedCount).toBe(before.unsortedCount - 1);
      expect(after.unsortedCents).toBe(before.unsortedCents - 80000);
    });

    it('finance: two refunds where the second over-covers count only up to the charge', async () => {
      await connect();
      await api.linkFinanceRefund('fx-refund-1', 'fx-card-8');
      await api.linkFinanceRefund('fx-refund-2', 'fx-card-8');
      await api.setFinanceBucket({ ids: ['fx-card-8'], bucket: 'budget' });
      const o = await api.getFinanceOverview({ today: finToday() });
      expect(o.spentCents).toBe(0);
      const view = deriveFinanceView(
        o,
        await api.listFinanceTransactions(financeListRange(finToday(), o)),
      );
      expect(view.refunded.get('fx-card-8')).toBe(3000);
      expect(view.counted.get('fx-refund-2')).toBe(0); // the later refund found the charge used up
    });

    it('finance: a refund link survives its charge going pending→posted', async () => {
      await connect();
      await api.linkFinanceRefund('fx-refund-2', 'fx-pending-1');
      await api.setFinanceBucket({ ids: ['fx-pending-1'], bucket: 'parents_pay' });
      advance(1000);
      await api.requestFinanceSync({ refresh: false });
      const txns = await api.listFinanceTransactions(await finRange());
      expect(resolveRefundLinks(txns).get('fx-refund-2')?.id).toBe('fx-posted-1');
      const o = await api.getFinanceOverview({ today: finToday() });
      expect(o.buckets.parents_pay.totalCents).toBe(2600 - 1500);
      expect(
        (await api.exportData()).financeTransactions.find((t) => t.id === 'fx-refund-2')!
          .refundOfId,
      ).toBe('fx-pending-1');
    });

    it('finance: marking the card payment sets the period; unmarking falls back', async () => {
      await connectBare();
      const today = finToday();
      expect((await api.getFinanceOverview({ today })).period.source).toBe('payment_day');

      const marked = await api.setFinancePeriodStart('fx-ccpay-card-10', true);
      expect(marked.startsPeriod).toBe(true);
      const one = (await api.getFinanceOverview({ today })).period;
      expect([one.source, one.start, one.previous.end]).toEqual([
        'marked',
        addDays(today, -8),
        addDays(today, -9),
      ]);
      await api.setFinancePeriodStart('fx-ccpay-card-40', true);
      expect((await api.getFinanceOverview({ today })).period.previous.start).toBe(
        addDays(today, -38),
      );
      await api.setFinancePeriodStart('fx-ccpay-card-10', false);
      expect((await api.getFinanceOverview({ today })).period.start).toBe(addDays(today, -38));

      await expect(api.setFinancePeriodStart('fx-card-8', true)).rejects.toThrow(); // a charge
      await expect(api.setFinancePeriodStart('fx-ccpay-chk-10', true)).rejects.toThrow(); // checking
      await expect(api.setFinancePeriodStart('nope', true)).rejects.toThrow();
      const data = await api.exportData();
      expect(data.financeTransactions.find((t) => t.id === 'fx-ccpay-card-40')!.startsPeriod).toBe(
        true,
      );
    });

    it('finance: marking a linked card credit clears its bucket and link and moves the period', async () => {
      await connect();
      await api.linkFinanceRefund('fx-refund-1', 'fx-card-8');
      const marked = await api.setFinancePeriodStart('fx-refund-1', true);
      expect([marked.startsPeriod, marked.bucket, marked.refundOfId]).toEqual([true, null, null]);
      const o = await api.getFinanceOverview({ today: finToday() });
      expect(o.period.start).toBe(addDays(finToday(), -2)); // the day after the new mark
      await expect(api.linkFinanceRefund('fx-refund-1', 'fx-card-8')).rejects.toThrow();

      // Unmarking leaves it a plain, unsorted card credit — the old link isn't restored.
      const back = await api.setFinancePeriodStart('fx-refund-1', false);
      expect([back.startsPeriod, back.refundOfId]).toEqual([false, null]);
    });

    it('finance: a checking refund links to its debit charge and nets it', async () => {
      await connect();
      await api.setFinanceBucket({ ids: ['fx-safeway'], bucket: 'budget' });
      const before = await api.getFinanceOverview({ today: finToday() });
      expect(before.spentCents).toBe(5500);

      await api.linkFinanceRefund('fx-refund-3', 'fx-safeway');
      const after = await api.getFinanceOverview({ today: finToday() });
      expect(after.spentCents).toBe(0);
      expect(after.unsortedCount).toBe(before.unsortedCount); // a deposit was never in the queue

      await api.linkFinanceRefund('fx-refund-3', null);
      expect((await api.getFinanceOverview({ today: finToday() })).spentCents).toBe(5500);

      await api.linkFinanceRefund('fx-refund-1', 'fx-safeway'); // a card credit → a debit charge
      await expect(api.linkFinanceRefund('fx-xfer-sav', 'fx-safeway')).rejects.toThrow(); // transfer in
      await expect(api.linkFinanceRefund('fx-refund-3', 'fx-venmo')).rejects.toThrow(); // transfer out
      await expect(api.linkFinanceRefund('fx-ccpay-card-10', 'fx-card-8')).rejects.toThrow(); // marked
    });

    it('calendar pull: with no connected account it does nothing (parity: *.calendar.test.ts)', async () => {
      expect(await api.pullCalendar()).toEqual({ pulled: false, changedTaskIds: [], accounts: [] });
      expect((await api.exportData()).gcalSyncStates).toEqual([]);
    });

    it('finance: export carries items, accounts, transactions and rules', async () => {
      await connect();
      await api.upsertFinanceRule({ pattern: 'netflix', bucket: 'i_pay' });
      const data = await api.exportData();
      expect(data.financeItems).toHaveLength(1);
      expect(data.financeAccounts).toHaveLength(3);
      expect(data.financeTransactions.length).toBeGreaterThan(10);
      expect(data.financeRules.map((r) => r.pattern)).toEqual(['netflix']);
    });

    it('places: create slugs the name, list keeps add order, and refuses a clash or a bad slug', async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      expect(grocer).toMatchObject({ name: 'Grocer', slug: 'grocer', lastReadAt: null });
      advance(1); // add order is createdAt; a same-ms tie falls to the ULID, random across Lambda calls
      const thrift = await api.upsertPlace({ name: "Thrift Jo's", slug: 'jo' });
      expect((await api.listPlaces()).map((p) => p.slug)).toEqual(['grocer', 'jo']);
      await expect(api.upsertPlace({ name: 'Grocer 2', slug: 'grocer' })).rejects.toThrow(
        /already uses/,
      );
      await expect(api.upsertPlace({ name: 'Bad', slug: 'Bad Slug' })).rejects.toThrow(/lowercase/);
      await expect(api.upsertPlace({ name: '  ' })).rejects.toThrow(/needs a name/);
      const renamed = await api.upsertPlace({ id: thrift.id, name: 'Thrift Shop' });
      expect(renamed).toMatchObject({ name: 'Thrift Shop', slug: 'jo' }); // omitted slug is kept
    });

    it('places: tasks carry a known slug, refuse an unknown one, and a finished task keeps its place', async () => {
      await api.upsertPlace({ name: 'Grocer' });
      const t = await api.createTask({ title: 'shampoo', place: 'grocer' });
      expect(t.place).toBe('grocer');
      expect((await api.createTask({ title: 'plain' })).place).toBeNull();
      await expect(api.createTask({ title: 'x', place: 'tackle' })).rejects.toThrow(
        placeUnknownError('tackle'),
      );
      const before = (await api.listTasks()).length;
      await expect(
        api.createTasks([
          { title: 'ok', place: 'grocer' },
          { title: 'bad', place: 'tackle' },
        ]),
      ).rejects.toThrow(placeUnknownError('tackle'));
      expect(await api.listTasks()).toHaveLength(before); // the batch wrote nothing
      const [bulk] = await api.createTasks([{ title: 'nails', place: 'grocer' }]);
      expect(bulk!.place).toBe('grocer');

      expect((await api.setTaskPlace(t.id, null)).place).toBeNull();
      await expect(api.setTaskPlace(t.id, 'tackle')).rejects.toThrow(placeUnknownError('tackle'));
      expect((await api.setTaskPlace(t.id, 'grocer')).place).toBe('grocer'); // open: any time
      // A finished task's place is history — on or off a list would flip its calibration after the fact.
      await api.transitionTask(bulk!.id, 'in_progress');
      await api.transitionTask(bulk!.id, 'done');
      await api.upsertPlace({ name: 'Tackle' });
      await expect(api.setTaskPlace(bulk!.id, null)).rejects.toThrow(PLACE_FINISHED_ERROR);
      await expect(api.setTaskPlace(bulk!.id, 'tackle')).rejects.toThrow(PLACE_FINISHED_ERROR);
      const plain = await api.createTask({ title: 'plain, cancelled' });
      await api.transitionTask(plain.id, 'cancelled');
      await expect(api.setTaskPlace(plain.id, 'grocer')).rejects.toThrow(PLACE_FINISHED_ERROR);
      expect((await api.getTask(bulk!.id))!.place).toBe('grocer');
      expect((await api.getTask(plain.id))!.place).toBeNull();
    });

    it('places: a slug change follows its tasks; delete moves them to a place or off any list', async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      const tackle = await api.upsertPlace({ name: 'Tackle' });
      const a = await api.createTask({ title: 'a', place: 'grocer' });
      await api.upsertPlace({ id: grocer.id, name: 'Grocer', slug: 'gr' });
      expect((await api.getTask(a.id))!.place).toBe('gr');

      await expect(api.deletePlace(grocer.id, 'nowhere')).rejects.toThrow(
        placeUnknownError('nowhere'),
      );
      await expect(api.deletePlace(grocer.id, 'gr')).rejects.toThrow(); // not onto itself
      await api.deletePlace(grocer.id, 'tackle');
      expect((await api.getTask(a.id))!.place).toBe('tackle');
      expect((await api.listPlaces()).map((p) => p.slug)).toEqual(['tackle']);

      await api.deletePlace(tackle.id, null);
      expect((await api.getTask(a.id))!.place).toBeNull();
      expect(await api.listPlaces()).toEqual([]);
    });

    it("places: delete touches only that place's tasks", async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      await api.upsertPlace({ name: 'Tackle' });
      await api.upsertPlace({ name: 'Counter' });
      const s = await api.createTask({ title: 's', place: 'grocer' });
      const t = await api.createTask({ title: 't', place: 'tackle' });
      const c = await api.createTask({ title: 'c', place: 'counter' });
      const none = await api.createTask({ title: 'none' });
      await api.deletePlace(grocer.id, 'tackle');
      expect((await api.getTask(s.id))!.place).toBe('tackle');
      expect((await api.getTask(t.id))!.place).toBe('tackle');
      expect((await api.getTask(c.id))!.place).toBe('counter');
      expect((await api.getTask(none.id))!.place).toBeNull();
    });

    it('places: a finished errand stays placed through a rename, a move and a delete to none', async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      const tackle = await api.upsertPlace({ name: 'Tackle' });
      const open = await api.createTask({ title: 'open', place: 'grocer' });
      const done = await api.createTask({ title: 'done', place: 'grocer', estimateMin: 5 });
      await api.transitionTask(done.id, 'in_progress');
      await api.transitionTask(done.id, 'done');
      const gone = await api.createTask({ title: 'gone', place: 'grocer' });
      await api.transitionTask(gone.id, 'cancelled');
      const points = async () =>
        (await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' })).map((p) => p.taskId);
      expect(await points()).not.toContain(done.id);

      // A slug rename and a move to another place rewrite finished tasks too — they stay placed.
      await api.upsertPlace({ id: grocer.id, name: 'Grocer', slug: 'gr' });
      expect((await api.getTask(done.id))!.place).toBe('gr');
      await api.deletePlace(grocer.id, 'tackle');
      expect((await api.getTask(done.id))!.place).toBe('tackle');
      expect((await api.getTask(gone.id))!.place).toBe('tackle');
      expect((await api.getTask(open.id))!.place).toBe('tackle');

      // Off any list: the open errand leaves it; the finished ones keep the old slug as history.
      await api.deletePlace(tackle.id, null);
      expect((await api.getTask(open.id))!.place).toBeNull();
      expect((await api.getTask(done.id))!.place).toBe('tackle');
      expect((await api.getTask(gone.id))!.place).toBe('tackle');
      expect(await points()).not.toContain(done.id); // calibration never flipped
    });

    it('places: a deleted place can be neither updated nor deleted again', async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      await api.deletePlace(grocer.id, null);
      await expect(api.upsertPlace({ id: grocer.id, name: 'Back' })).rejects.toThrow();
      await expect(api.deletePlace(grocer.id, null)).rejects.toThrow();
      expect(await api.listPlaces()).toEqual([]);
    });

    it('places: a rename onto a slug in use is refused, and changes nothing', async () => {
      const grocer = await api.upsertPlace({ name: 'Grocer' });
      advance(1); // add order is createdAt (see above)
      await api.upsertPlace({ name: 'Tackle' });
      const a = await api.createTask({ title: 'a', place: 'grocer' });
      await expect(
        api.upsertPlace({ id: grocer.id, name: 'Grocer', slug: 'tackle' }),
      ).rejects.toThrow(/already uses/);
      expect((await api.listPlaces()).map((p) => p.slug)).toEqual(['grocer', 'tackle']);
      expect((await api.getTask(a.id))!.place).toBe('grocer');
    });

    it("places: a part is created on its parent's place, and refuses a different one", async () => {
      await api.upsertPlace({ name: 'Grocer' });
      await api.upsertPlace({ name: 'Tackle' });
      const party = await api.createTask({ title: 'party', place: 'grocer' });
      const cups = await api.createTask({ title: 'cups', parentId: party.id });
      expect(cups.place).toBe('grocer');
      const same = await api.createTask({ title: 'ice', parentId: party.id, place: 'grocer' });
      expect(same.place).toBe('grocer');
      await expect(
        api.createTask({ title: 'x', parentId: party.id, place: 'tackle' }),
      ).rejects.toThrow(PLACE_PART_ERROR);
      const before = (await api.listTasks()).length;
      await expect(
        api.createTasks([
          { title: 'ok', parentId: party.id },
          { title: 'bad', parentId: party.id, place: 'tackle' },
        ]),
      ).rejects.toThrow(PLACE_PART_ERROR);
      expect(await api.listTasks()).toHaveLength(before); // the batch wrote nothing
      const [bulk] = await api.createTasks([{ title: 'napkins', parentId: party.id }]);
      expect(bulk!.place).toBe('grocer');
      // An unplaced parent's parts are unplaced: a slug on one is refused too.
      const plain = await api.createTask({ title: 'pset' });
      expect((await api.createTask({ title: 'q1', parentId: plain.id })).place).toBeNull();
      await expect(
        api.createTask({ title: 'q2', parentId: plain.id, place: 'grocer' }),
      ).rejects.toThrow(PLACE_PART_ERROR);
    });

    it('places: a part follows its parent — refused on its own, carried when the parent moves', async () => {
      await api.upsertPlace({ name: 'Grocer' });
      await api.upsertPlace({ name: 'Tackle' });
      const party = await api.createTask({ title: 'party', place: 'grocer' });
      const cups = await api.createTask({ title: 'cups', parentId: party.id });
      const ice = await api.createTask({ title: 'ice', parentId: party.id });
      await api.transitionTask(ice.id, 'in_progress');
      await api.transitionTask(ice.id, 'done');
      await expect(api.setTaskPlace(cups.id, 'tackle')).rejects.toThrow(PLACE_PART_ERROR);
      await expect(api.setTaskPlace(cups.id, null)).rejects.toThrow(PLACE_PART_ERROR);
      expect((await api.setTaskPlace(party.id, 'tackle')).place).toBe('tackle');
      expect((await api.getTask(cups.id))!.place).toBe('tackle'); // open: carried along
      expect((await api.getTask(ice.id))!.place).toBe('grocer'); // finished: history
      await api.setTaskPlace(party.id, null);
      expect((await api.getTask(cups.id))!.place).toBeNull();
      expect((await api.getTask(ice.id))!.place).toBe('grocer');
    });

    it("places: attaching an open task gives it the parent's place; detaching keeps it", async () => {
      await api.upsertPlace({ name: 'Grocer' });
      await api.upsertPlace({ name: 'Tackle' });
      const party = await api.createTask({ title: 'party', place: 'grocer' });
      await api.createTask({ title: 'cups', parentId: party.id });
      const loose = await api.createTask({ title: 'ice', place: 'tackle' });
      expect((await api.setTaskParent(loose.id, party.id)).place).toBe('grocer');
      expect((await api.setTaskParent(loose.id, null)).place).toBe('grocer');
      const unplaced = await api.createTask({ title: 'plates' });
      expect((await api.setTaskParent(unplaced.id, party.id)).place).toBe('grocer');
      const plain = await api.createTask({ title: 'pset' });
      expect((await api.setTaskParent(loose.id, plain.id)).place).toBeNull(); // an unplaced parent's
    });

    it("places: a split keeps every part on the parent's place", async () => {
      await api.upsertPlace({ name: 'Grocer' });
      const big = await api.createTask({ title: 'big shop', place: 'grocer', estimateMin: 30 });
      const { parent, original, followUp } = await api.splitTask(big.id, {
        finish: 'keep',
        followUp: { title: 'rest of the shop', estimateMin: 10 },
      });
      expect([parent.place, original.place, followUp.place]).toEqual([
        'grocer',
        'grocer',
        'grocer',
      ]);
      const again = await api.splitTask(followUp.id, {
        finish: 'keep',
        followUp: { title: 'last bits', estimateMin: 5 },
      });
      expect(again.followUp.place).toBe('grocer');
    });

    it('places: the digest lists items — a parent with open parts gives way to them', async () => {
      await api.upsertPlace({ name: 'Grocer' });
      const party = await api.createTask({ title: 'party', place: 'grocer' });
      clock += 1000;
      await api.createTask({ title: 'cups', parentId: party.id });
      clock += 1000;
      await api.createTask({ title: 'ice', parentId: party.id });
      clock += 1000;
      await api.createTask({ title: 'shampoo', place: 'grocer' });
      expect((await api.listPlaceTasks('grocer')).titles).toEqual(['cups', 'ice', 'shampoo']);
      for (const p of (await api.listTasks()).filter((t) => t.parentId === party.id)) {
        await api.transitionTask(p.id, 'in_progress');
        await api.transitionTask(p.id, 'done');
      }
      // Every part finished: the parent is the item again.
      expect((await api.listPlaceTasks('grocer')).titles).toEqual(['party', 'shampoo']);
    });

    it("places: listPlaceTasks is the Shortcut's digest of open errands, oldest first", async () => {
      await api.upsertPlace({ name: 'Grocer' });
      expect(await api.listPlaceTasks('grocer')).toEqual({
        place: 'Grocer',
        slug: 'grocer',
        count: 0,
        titles: [],
        text: '',
      });
      await api.createTask({ title: 'shampoo', place: 'grocer' });
      clock += 1000;
      const nails = await api.createTask({ title: 'nails', place: 'grocer' });
      clock += 1000;
      const gone = await api.createTask({ title: 'gone', place: 'grocer' });
      await api.transitionTask(gone.id, 'cancelled');
      expect(await api.listPlaceTasks('grocer')).toMatchObject({
        count: 2,
        titles: ['shampoo', 'nails'],
        text: 'Grocer · 2 — shampoo, nails',
      });
      await api.transitionTask(nails.id, 'in_progress');
      await api.transitionTask(nails.id, 'done');
      expect((await api.listPlaceTasks('grocer')).titles).toEqual(['shampoo']);
      await expect(api.listPlaceTasks('tackle')).rejects.toThrow(placeUnknownError('tackle'));
    });

    it('places: an errand never becomes a calibration point, even with an estimate', async () => {
      await api.upsertPlace({ name: 'Grocer' });
      const errand = await api.createTask({ title: 'shampoo', place: 'grocer', estimateMin: 5 });
      const work = await api.createTask({ title: 'pset', estimateMin: 60 });
      await api.setTaskActual(work.id, 45);
      for (const t of [errand, work]) {
        await api.transitionTask(t.id, 'in_progress');
        await api.transitionTask(t.id, 'done');
      }
      const ids = (await api.getCalibration({ from: '2000-01-01', to: '2100-01-01' })).map(
        (p) => p.taskId,
      );
      expect(ids).toEqual([work.id]);
    });

    it('places: the Shortcut token is shown once, rotates, revokes, and is never exported', async () => {
      expect(await api.getPlaceTokenStatus()).toEqual({
        active: false,
        createdAt: null,
        lastUsedAt: null,
        hint: null,
        readsToday: 0,
      });
      const first = await api.rotatePlaceToken();
      expect(first.token.startsWith(PLACE_TOKEN_PREFIX)).toBe(true);
      expect(first.token.length).toBeGreaterThan(40);
      expect(first.status).toMatchObject({ active: true, createdAt: clock, lastUsedAt: null });
      expect(first.status.hint).toBe(first.token.slice(-4));
      expect(await api.getPlaceTokenStatus()).toEqual(first.status);
      const second = await api.rotatePlaceToken();
      expect(second.token).not.toBe(first.token);
      await api.upsertPlace({ name: 'Grocer' });
      const data = JSON.stringify(await api.exportData());
      expect(data).not.toContain(second.token);
      expect(data).not.toContain(first.token);
      expect((await api.exportData()).places.map((p) => p.slug)).toEqual(['grocer']);
      await api.revokePlaceToken();
      expect((await api.getPlaceTokenStatus()).active).toBe(false);
    });

    it('scoped tokens: named, shown once, capped per scope, revocable, never exported', async () => {
      expect(await api.listScopedTokens('capture')).toEqual([]);
      const a = await api.mintScopedToken('capture', ' iPhone ');
      expect(a.token.startsWith(SCOPED_TOKEN_PREFIX.capture)).toBe(true);
      expect(a.token).toMatch(/^apc_[A-Za-z0-9_-]{43}$/);
      expect(a.info).toEqual({
        id: a.info.id,
        scope: 'capture',
        name: 'iPhone',
        hint: a.token.slice(-4),
        createdAt: clock,
        lastUsedAt: null,
        usedToday: 0,
      });
      advance(1000);
      const b = await api.mintScopedToken('capture', 'Raycast');
      expect(b.token).not.toBe(a.token);
      expect(b.info.id).not.toBe(a.info.id);
      await expect(api.mintScopedToken('capture', 'IPHONE')).rejects.toThrow('already called');
      await expect(api.mintScopedToken('capture', '  ')).rejects.toThrow('needs a name');
      await expect(api.mintScopedToken('capture', 'x'.repeat(41))).rejects.toThrow('at most 40');
      expect(await api.listScopedTokens('capture')).toEqual([a.info, b.info]);

      for (let i = 2; i < SCOPED_TOKENS_MAX; i++) {
        advance(1);
        await api.mintScopedToken('capture', `t${i}`);
      }
      await expect(api.mintScopedToken('capture', 'one more')).rejects.toThrow(
        `At most ${SCOPED_TOKENS_MAX}`,
      );
      const data = JSON.stringify(await api.exportData());
      expect(data).not.toContain(a.token);
      expect(data).not.toContain(b.token);

      await api.revokeScopedToken(a.info.id);
      await api.revokeScopedToken(a.info.id); // already gone: a no-op
      const left = await api.listScopedTokens('capture');
      expect(left.map((t) => t.name)).toEqual(['Raycast', 't2', 't3', 't4']);
      // The name and the slot are free again.
      expect((await api.mintScopedToken('capture', 'iPhone')).info.name).toBe('iPhone');
    });

    it('reminders: subscribing the same endpoint twice is one device; unsubscribe removes it', async () => {
      const status = await api.getPushStatus();
      expect(status.configured).toBe(true);
      expect(status.vapidPublicKey).toBeTruthy();
      expect(status.devices).toEqual([]);
      expect(status.removedDeviceIds).toEqual([]);
      const a = await api.subscribePush(pushSub());
      expect(a).toMatchObject({
        label: 'iPhone · Safari',
        createdAt: clock,
        lastOkAt: null,
        lastError: null,
      });
      advance(1000);
      const again = await api.subscribePush({ ...pushSub(), label: 'iPhone · Safari (again)' });
      expect(again.id).toBe(a.id);
      const b = await api.subscribePush(pushSub('https://fcm.googleapis.com/fcm/send/dev-2'));
      expect(b.id).not.toBe(a.id);
      expect((await api.getPushStatus()).devices.map((d) => d.id).sort()).toEqual(
        [a.id, b.id].sort(),
      );
      await api.unsubscribePush(a.id);
      const after = await api.getPushStatus();
      expect(after.devices.map((d) => d.id)).toEqual([b.id]);
      expect(after.removedDeviceIds).toEqual([a.id]); // the removed device stops, not re-adds
      await api.unsubscribePush(a.id); // removing twice is a no-op
      await api.unsubscribePush('nope'); // so is an unknown id
      expect((await api.getPushStatus()).devices).toHaveLength(1);
      expect((await api.getPushStatus()).removedDeviceIds).toEqual([a.id]);
      const back = await api.subscribePush(pushSub()); // Enable again revives it
      expect(back.id).toBe(a.id);
      expect((await api.getPushStatus()).removedDeviceIds).toEqual([]);
    });

    it('reminders: refuses an endpoint off the push-service allowlist, and writes nothing', async () => {
      for (const bad of [
        'https://evil.example/x',
        'http://web.push.apple.com/x',
        'https://user:pw@web.push.apple.com/x',
        'https://web.push.apple.com:8443/x',
        'https://web.push.apple.com.evil.example/x',
        'not a url',
        `https://web.push.apple.com/${'a'.repeat(PUSH_ENDPOINT_MAX)}`, // over-long
      ])
        await expect(api.subscribePush(pushSub(bad))).rejects.toThrow(PUSH_ENDPOINT_ERROR);
      expect((await api.getPushStatus()).devices).toEqual([]);
    });

    it('reminders: refuses missing, empty or over-long keys; cleans and clips the label', async () => {
      const keyless = [
        undefined,
        { p256dh: 'BPk-p256dh-sample', auth: '' },
        { p256dh: '', auth: 'auth-sample' },
        { p256dh: 'x'.repeat(PUSH_KEY_MAX + 1), auth: 'auth-sample' },
      ];
      for (const keys of keyless)
        await expect(
          api.subscribePush({ ...pushSub(), keys } as unknown as SubscribePushInput),
        ).rejects.toThrow(PUSH_KEYS_ERROR);
      expect((await api.getPushStatus()).devices).toEqual([]);
      const messy = await api.subscribePush({ ...pushSub(), label: '  iPhone \n ·  Safari ' });
      expect(messy.label).toBe('iPhone · Safari');
      const long = await api.subscribePush({ ...pushSub(), label: 'x'.repeat(200) });
      expect(long.label).toHaveLength(PUSH_LABEL_MAX);
      expect((await api.subscribePush({ ...pushSub(), label: '   ' })).label).toBe('This device');
    });

    it('reminders: unsubscribing with no id refuses; removed ids read sorted', async () => {
      await expect(api.unsubscribePush('')).rejects.toThrow(PUSH_UNKNOWN_DEVICE_ERROR);
      const ids: string[] = [];
      for (const n of [1, 2, 3])
        ids.push((await api.subscribePush(pushSub(`https://web.push.apple.com/QGsort-${n}`))).id);
      for (const id of [...ids].reverse()) await api.unsubscribePush(id);
      expect((await api.getPushStatus()).removedDeviceIds).toEqual([...ids].sort());
    });

    it("reminders: a device's keys never leave — not in status, not in the export", async () => {
      await api.subscribePush(pushSub());
      const status = JSON.stringify(await api.getPushStatus());
      const data = JSON.stringify(await api.exportData());
      for (const leaked of ['BPk-p256dh-sample', 'auth-sample', 'QGdev-1']) {
        expect(status).not.toContain(leaked);
        expect(data).not.toContain(leaked);
      }
    });

    it('reminders: a test push needs a device, then queues', async () => {
      await expect(api.sendTestPush()).rejects.toThrow(PUSH_NO_DEVICE_ERROR);
      await api.subscribePush(pushSub());
      await expect(api.sendTestPush()).resolves.toBeUndefined();
    });

    // --- Flux weekly note (D62) ----------------------------------------------
    describe('pulses', () => {
      const DAY = '2023-11-14'; // the suite's clock, 14:13 in the user's zone
      const pulseRows = async () =>
        (await api.listSessionsForDay(DAY)).filter((s) => s.source === 'pulse');
      const actual = async (id: string) => (await api.getTask(id))!.actualAccruedMin;

      it('a first pulse starts an unstarted task at zero; pulses inside the window extend it by the gap', async () => {
        const t = await api.createTask({ title: 'Prep', estimateMin: 30 });
        const first = await api.pulseTask({ taskId: t.id, note: 'outline' });
        expect(first).toMatchObject({ counted: true, opened: true, pulses: 1, sessionMin: 0 });
        expect(first.task.status).toBe('in_progress');
        expect(await api.getTask(t.id)).toMatchObject({
          estimateLockedMin: 30,
          actualAccruedMin: 0,
        });
        advance(10 * 60_000);
        const second = await api.pulseTask({ taskId: t.id });
        expect(second).toMatchObject({
          opened: false,
          pulses: 2,
          sessionMin: 10,
          taskActualMin: 10,
        });
        const rows = await pulseRows();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          status: 'completed',
          kind: 'work',
          taskId: t.id,
          activeMinutes: 10,
          pulses: 2,
        });
        expect(rows[0]!.pulseNotes).toEqual([{ at: LC_T0, text: 'outline' }]);
        expect(await api.listRunningSessions()).toEqual([]); // never a timer the app would adopt
      });

      it('a gap past the window settles the old session with its grace and opens a new one', async () => {
        const t = await api.createTask({ title: 'Read', estimateMin: 30 });
        await api.pulseTask({ taskId: t.id });
        advance(4 * 60_000);
        await api.pulseTask({ taskId: t.id });
        advance((PULSE_WINDOW_MIN.personal + 1) * 60_000);
        const r = await api.pulseTask({ taskId: t.id });
        expect(r).toMatchObject({
          opened: true,
          pulses: 1,
          closed: { taskId: t.id, minutes: 4 + PULSE_GRACE_MIN },
        });
        const rows = (await pulseRows()).sort((a, b) => a.startedAt - b.startedAt);
        expect(rows.map((s) => s.activeMinutes)).toEqual([4 + PULSE_GRACE_MIN, 0]);
        expect(await actual(t.id)).toBe(4 + PULSE_GRACE_MIN);
      });

      it('a pulse for another task settles the current session with the time that passed; a third task is untouched', async () => {
        const a = await api.createTask({ title: 'A', estimateMin: 30 });
        const b = await api.createTask({ title: 'B', estimateMin: 30 });
        const c = await api.createTask({ title: 'C', estimateMin: 30 });
        await api.pulseTask({ taskId: a.id });
        advance(60_000);
        const r = await api.pulseTask({ taskId: b.id });
        expect(r).toMatchObject({ opened: true, closed: { taskId: a.id, minutes: 1 } });
        expect(await actual(a.id)).toBe(1);
        expect(await actual(b.id)).toBe(0);
        expect(await api.getTask(c.id)).toMatchObject({ status: 'backlog', actualAccruedMin: 0 });
      });

      it('done finishes the task with its tracked time plus the grace; a done the gate refuses says why and keeps the session', async () => {
        const t = await api.createTask({ title: 'Essay', estimateMin: 30 });
        await api.pulseTask({ taskId: t.id });
        advance(10 * 60_000);
        const done = await api.pulseTask({ taskId: t.id, done: true });
        expect(done).toMatchObject({
          done: true,
          sessionMin: 10 + PULSE_GRACE_MIN,
          taskActualMin: 10 + PULSE_GRACE_MIN,
        });
        expect(await api.getTask(t.id)).toMatchObject({
          status: 'done',
          actualAccruedMin: 10 + PULSE_GRACE_MIN,
          estimateSource: 'planned',
        });

        const u = await api.createTask({ title: 'Unscoped' });
        await api.pulseTask({ taskId: u.id });
        advance(5 * 60_000);
        const refused = await api.pulseTask({ taskId: u.id, done: true });
        expect(refused).toMatchObject({
          done: false,
          needs: 'estimate',
          counted: true,
          taskActualMin: 5,
        });
        expect(refused.message).toMatch(/estimate/);
        expect(await api.getTask(u.id)).toMatchObject({
          status: 'in_progress',
          actualAccruedMin: 5,
        });
        await api.setTaskEstimate(u.id, 20, null);
        advance(60_000);
        const again = await api.pulseTask({ taskId: u.id, done: true });
        expect(again).toMatchObject({
          done: true,
          opened: false,
          taskActualMin: 6 + PULSE_GRACE_MIN,
        });
        expect(await api.getTask(u.id)).toMatchObject({ status: 'done', estimateSource: 'retro' });
      });

      it("a done with nothing live on the task and under a minute tracked needs the user's number", async () => {
        const t = await api.createTask({ title: 'Reported', estimateMin: 15 });
        const r = await api.pulseTask({ taskId: t.id, done: true });
        expect(r).toMatchObject({ done: false, needs: 'actual', opened: true, taskActualMin: 0 });
        expect(r.message).toMatch(/complete_task/);
        expect((await api.getTask(t.id))!.status).toBe('in_progress');
      });

      it('an open session whose task was finished in the app or deleted settles without crediting it', async () => {
        const a = await api.createTask({ title: 'Typed', estimateMin: 30 });
        const b = await api.createTask({ title: 'Next', estimateMin: 30 });
        const gone = await api.createTask({ title: 'Gone', estimateMin: 30 });
        await api.pulseTask({ taskId: a.id });
        advance(2 * 60_000);
        await api.setTaskActual(a.id, 20);
        await api.transitionTask(a.id, 'done');
        expect((await api.pulseTask({ taskId: b.id })).closed?.taskId).toBe(a.id);
        expect(await actual(a.id)).toBe(20); // the typed actual stands
        advance(60_000);
        await api.pulseTask({ taskId: gone.id });
        await api.deleteTask(gone.id);
        advance(60_000);
        expect((await api.pulseTask({ taskId: b.id })).opened).toBe(true);
      });

      it('refuses a finished, a cancelled, an unknown or a parent task, writing nothing', async () => {
        const t = await api.createTask({ title: 'Finished', estimateMin: 10 });
        await api.transitionTask(t.id, 'in_progress');
        await api.setTaskActual(t.id, 12);
        await api.transitionTask(t.id, 'done');
        await expect(api.pulseTask({ taskId: t.id })).rejects.toThrow('Task is already done');
        const dropped = await api.createTask({ title: 'Dropped', estimateMin: 10 });
        await api.transitionTask(dropped.id, 'cancelled');
        await expect(api.pulseTask({ taskId: dropped.id })).rejects.toThrow(
          'Task is already cancelled',
        );
        await expect(api.pulseTask({ taskId: 'nope' })).rejects.toThrow('Not found');
        const parent = await api.createTask({ title: 'Lab 3' });
        const part = await api.createTask({ title: 'Prelab', estimateMin: 20 });
        await api.setTaskParent(part.id, parent.id);
        await expect(api.pulseTask({ taskId: parent.id })).rejects.toThrow(PULSE_PARENT_ERROR);
        expect(await pulseRows()).toEqual([]);
        expect((await api.pulseTask({ taskId: part.id })).counted).toBe(true); // the part is pulsed instead
      });

      it('a running timer on the task times it: the pulse counts nothing; a timer started mid-session settles it now', async () => {
        const t = await api.createTask({ title: 'Timed', estimateMin: 30 });
        await api.pulseTask({ taskId: t.id });
        advance(2 * 60_000);
        const timer = await api.startSession({
          taskId: t.id,
          categoryId: null,
          kind: 'work',
          day: DAY,
        });
        expect(await actual(t.id)).toBe(2); // settled with the time that passed, under the grace
        advance(60_000);
        const r = await api.pulseTask({ taskId: t.id });
        expect(r).toMatchObject({ counted: false, reason: 'timer', opened: false, sessionMin: 0 });
        expect(await actual(t.id)).toBe(2);
        expect((await api.pulseTask({ taskId: t.id, done: true })).needs).toBe('app');
        // A blocked pulse changes nothing on its task: a backlog task under a timer stays in the backlog.
        const queued = await api.createTask({ title: 'Queued', estimateMin: 30 });
        const t2 = await api.startSession({
          taskId: queued.id,
          categoryId: null,
          kind: 'work',
          day: DAY,
        });
        expect((await api.pulseTask({ taskId: queued.id })).counted).toBe(false);
        expect((await api.getTask(queued.id))!.status).toBe('backlog');
        // Another task's timer is its own: a pulse elsewhere counts.
        const other = await api.createTask({ title: 'Elsewhere', estimateMin: 30 });
        expect((await api.pulseTask({ taskId: other.id })).counted).toBe(true);
        await api.stopSession(timer.id, 'discarded');
        await api.stopSession(t2.id, 'discarded');
      });

      it("a category's work flag, backfilled, reaches the open pulse session", async () => {
        const cat = await api.upsertCategory({ label: 'Study', isWork: false, area: 'school' });
        const t = await api.createTask({ title: 'Read', estimateMin: 30, categoryId: cat.id });
        await api.pulseTask({ taskId: t.id });
        await api.setCategoryWork(cat.id, true, true);
        advance(2 * 60_000);
        await api.pulseTask({ taskId: t.id });
        expect((await pulseRows()).map((s) => s.wasWork)).toEqual([true]);
      });

      it("a LeetCode sitting times its rep: a pulse counts nothing and done is the app's", async () => {
        const { sitting } = await startSitting(api);
        const r = await api.pulseTask({ taskId: sitting.repTaskId });
        expect(r).toMatchObject({ counted: false, reason: 'sitting' });
        expect((await api.pulseTask({ taskId: sitting.repTaskId, done: true })).needs).toBe('app');
        expect(await pulseRows()).toEqual([]);
      });
    });

    describe('lc sittings', () => {
      it('start refuses without a linked roll, writing nothing', async () => {
        await expect(api.lcSittingStart(sittingStart())).rejects.toThrow(LC_ROLL_UNLINKED_ERROR);
        expect(await api.listSittings()).toEqual([]);
        expect(await api.listTasks()).toEqual([]);
      });

      it('start attaches the open rep, starts it, titles it, and stores the problem', async () => {
        const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 45 });
        await api.updateSettings({ leetcodeRollId: roll.id });
        const { task: picked } = await api.pickRollToday(roll.id, '2023-11-14');
        const { sitting, resumed } = await api.lcSittingStart(
          sittingStart({ problem: { titleSlug: 'two-sum', difficulty: 'Easy' } }),
        );
        expect(resumed).toBe(false);
        expect(sitting).toMatchObject({
          repTaskId: picked.id,
          rollId: roll.id,
          status: 'active',
          day: '2023-11-14',
          problemSlug: 'two-sum',
          prepTarget: 'General',
          endedAt: null,
          startedAt: LC_T0,
        });
        const rep = await api.getTask(picked.id);
        expect(rep).toMatchObject({ status: 'in_progress', title: 'LeetCode · Two Sum' });
        const detail = await api.getSitting(sitting.id);
        expect(detail.problem).toMatchObject({ slug: 'two-sum', raw: { difficulty: 'Easy' } });
        expect(detail.live).toBeNull();
        expect((await api.listSittings()).map((x) => x.id)).toEqual([sitting.id]);
      });

      it('start spawns a fresh rep on the plan when none is open, and resumes on a repeat', async () => {
        const first = await startSitting(api);
        const rep = await api.getTask(first.sitting.repTaskId);
        expect(rep).toMatchObject({ status: 'in_progress', rollId: first.roll.id });
        const plans = await api.listPlansForDay(first.sitting.day);
        expect(plans.map((p) => p.taskId)).toContain(rep!.id);
        const again = await api.lcSittingStart(
          sittingStart({ clientSittingId: first.sitting.clientSittingId }),
        );
        expect(again.resumed).toBe(true);
        expect(again.sitting.id).toBe(first.sitting.id);
        // The same problem still open resumes it too (the extension lost its memory of the Start).
        const same = await api.lcSittingStart(sittingStart());
        expect(same).toMatchObject({ resumed: true, sitting: { id: first.sitting.id } });
        expect((await api.listTasks()).filter((t) => t.rollId === first.roll.id)).toHaveLength(1);
      });

      it('start stores the extension build that opened it; a resume never rewrites it; a malformed one is null', async () => {
        const first = await startSitting(api, { extensionVersion: '2.2.0' });
        expect(first.sitting.extensionVersion).toBe('2.2.0');
        const again = await api.lcSittingStart(
          sittingStart({
            clientSittingId: first.sitting.clientSittingId,
            extensionVersion: '9.9.9',
          }),
        );
        expect(again).toMatchObject({ resumed: true, sitting: { extensionVersion: '2.2.0' } });
        expect((await api.listSittings())[0]!.extensionVersion).toBe('2.2.0');
        expect((await api.getSitting(first.sitting.id)).sitting.extensionVersion).toBe('2.2.0');
        await api.setTaskActual(first.sitting.repTaskId, 30);
        await api.transitionTask(first.sitting.repTaskId, 'done');
        const bad = await api.lcSittingStart(
          sittingStart({
            problemSlug: 'add-two-numbers',
            problemTitle: 'Add Two',
            extensionVersion: 'v2-beta',
          }),
        );
        expect(bad.sitting.extensionVersion).toBeNull();
      });

      it('start on another problem is refused while a sitting is open, and spawns after Done', async () => {
        const { sitting } = await startSitting(api);
        await expect(
          api.lcSittingStart(
            sittingStart({ problemSlug: 'add-two-numbers', problemTitle: 'Add Two' }),
          ),
        ).rejects.toThrow(SITTING_ACTIVE_ERROR);
        await api.setTaskActual(sitting.repTaskId, 40);
        await api.transitionTask(sitting.repTaskId, 'done');
        const ended = (await api.getSitting(sitting.id)).sitting;
        expect(ended.status).toBe('done');
        expect(ended.endedAt).not.toBeNull();
        const next = await api.lcSittingStart(
          sittingStart({ problemSlug: 'add-two-numbers', problemTitle: 'Add Two' }),
        );
        expect(next.sitting.repTaskId).not.toBe(sitting.repTaskId);
        expect(await api.getTask(next.sitting.repTaskId)).toMatchObject({
          status: 'in_progress',
          title: 'LeetCode · Add Two',
        });
      });

      it('snapshots version the live code, newest wins, and repeats are duplicates', async () => {
        const { sitting } = await startSitting(api);
        const a = lcSnap('class Solution: pass', LC_T0 + 60_000);
        const b = lcSnap('class Solution:\n    def twoSum(self): ...', LC_T0 + 120_000);
        const older = lcSnap('stale', LC_T0 + 90_000);
        const r1 = await api.lcSittingEvents({ sittingId: sitting.id, events: [a, b] });
        expect(r1).toEqual({
          accepted: 2,
          duplicates: 0,
          skipped: 0,
          version: 2,
          status: 'active',
        });
        const r2 = await api.lcSittingEvents({ sittingId: sitting.id, events: [a, older] });
        expect(r2).toMatchObject({ accepted: 1, duplicates: 1, version: 3 });
        const { live, events } = await api.getSitting(sitting.id);
        expect(live).toMatchObject({
          version: 3,
          code: 'class Solution:\n    def twoSum(self): ...',
        });
        expect(events.map((e) => e.type)).toEqual(['snapshot', 'snapshot', 'snapshot']);
        expect(events.map((e) => e.at)).toEqual([LC_T0 + 60_000, LC_T0 + 90_000, LC_T0 + 120_000]);
      });

      it('runs and submits fold into the metrics; Accepted does not end the sitting', async () => {
        const { sitting } = await startSitting(api);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            lcJudged('run', 15, 'Runtime Error', LC_T0 + 5 * 60_000, 0, 3),
            lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 30 * 60_000, 88, 307),
            lcJudged('submit', 10, 'Accepted', LC_T0 + 32 * 60_000, 307, 307),
          ],
        });
        const s = (await api.getSitting(sitting.id)).sitting;
        expect(s.status).toBe('active');
        expect(s.summary).toMatchObject({
          runs: 1,
          submits: 2,
          runsBeforeFirstSubmit: 1,
          firstSubmit: { verdict: 'wrong_answer', passed: 88, total: 307 },
          lastSubmit: { verdict: 'accepted' },
          lastRun: { verdict: 'runtime_error' },
          firstAcceptedAt: LC_T0 + 32 * 60_000,
          submitsBeforeAccepted: 1,
        });
        expect(sittingMetrics(s)).toEqual({
          firstSubmitAccepted: false,
          submitsBeforeAccepted: 1,
          timeToFirstSubmitMs: 30 * 60_000,
        });
      });

      it('replay is stored raw, kept out of getSitting, and folds into the facts', async () => {
        const { sitting } = await startSitting(api);
        const replay = JSON.stringify([
          { type: 7, timestamp: LC_T0 + 1000 },
          { type: 3, val: true, timestamp: LC_T0 + 2000 },
          { type: 7, timestamp: LC_T0 + 61_000 },
        ]);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            {
              id: ulid(),
              type: 'replay',
              at: LC_T0 + 61_000,
              clientSessionId: 'p-1',
              events: replay,
            },
          ],
        });
        const { live, events } = await api.getSitting(sitting.id);
        expect(events).toEqual([]);
        expect(live?.facts).toMatchObject({
          edits: 2,
          firstEditAt: LC_T0 + 1000,
          longestStallMs: 60_000,
          focus: [[LC_T0 + 2000, true]],
        });
        const chunks = await api.listSittingReplay(sitting.id);
        expect(chunks.map((c) => c.events)).toEqual([replay]);
      });

      it('a timer read lands on the summary', async () => {
        const { sitting } = await startSitting(api);
        const state = {
          mode: 'reverse',
          startTimestamp: null,
          pauseMs: 60_000,
          endMs: 3_600_000,
          status: 'pause',
        };
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [{ id: ulid(), type: 'timer', at: LC_T0 + 70_000, payload: { state } }],
        });
        expect((await api.getSitting(sitting.id)).sitting.summary.lcTimer).toMatchObject({
          mode: 'reverse',
          status: 'pause',
          elapsedMs: 60_000,
        });
      });

      it('events refuse bad input, unknown and ended sittings, with nothing written', async () => {
        const { sitting } = await startSitting(api);
        const huge = lcSnap('x'.repeat(70 * 1024), LC_T0 + 1000);
        await expect(
          api.lcSittingEvents({ sittingId: sitting.id, events: [huge] }),
        ).rejects.toThrow(/too large/);
        const many = Array.from({ length: 51 }, (_, i) => lcSnap('a', LC_T0 + i));
        await expect(api.lcSittingEvents({ sittingId: sitting.id, events: many })).rejects.toThrow(
          /At most 50/,
        );
        await expect(
          api.lcSittingEvents({
            sittingId: sitting.id,
            events: [{ ...lcSnap('a', LC_T0), id: 'nope' }],
          }),
        ).rejects.toThrow(/valid id/);
        await expect(
          api.lcSittingEvents({ sittingId: ulid(), events: [lcSnap('a', LC_T0)] }),
        ).rejects.toThrow(/Not found/);
        expect((await api.getSitting(sitting.id)).live).toBeNull();
        await api.transitionTask(sitting.repTaskId, 'cancelled');
        expect((await api.getSitting(sitting.id)).sitting.status).toBe('abandoned');
        advance(SITTING_END_GRACE_MS + 1);
        await expect(
          api.lcSittingEvents({ sittingId: sitting.id, events: [lcSnap('a', LC_T0)] }),
        ).rejects.toThrow(SITTING_ENDED_ERROR);
      });

      it('coach events fold into the head and keep their payload; a repeat counts as a duplicate', async () => {
        const { sitting } = await startSitting(api);
        const coachEv = (at: number, payload: unknown): SittingEventInput => ({
          id: ulid(),
          type: 'coach',
          at,
          payload,
        });
        const nudge = coachEv(LC_T0 + 4000, { kind: 'nudge-shown', gapMs: 30_000 });
        const events = [
          coachEv(LC_T0 + 1000, { kind: 'config', nudge: true }),
          lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 3000, 1, 3),
          nudge,
        ];
        await api.lcSittingEvents({ sittingId: sitting.id, events });
        const again = await api.lcSittingEvents({ sittingId: sitting.id, events: [nudge] });
        expect(again).toMatchObject({ accepted: 0, duplicates: 1 });
        const detail = await api.getSitting(sitting.id);
        expect(detail.sitting.summary.coach).toEqual({ config: { nudge: true }, nudges: 1 });
        expect(detail.sitting.summary).toMatchObject({ submits: 1, headEvents: 3 });
        // Each coach event's payload is kept whole beside its head row.
        const kept = detail.events.filter((e) => e.type === 'coach');
        expect(kept.map((e) => e.payload)).toContainEqual({ kind: 'nudge-shown', gapMs: 30_000 });
        expect((await api.listSittings())[0]!.summary.coach).toEqual({
          config: { nudge: true },
          nudges: 1,
        });
        // The export carries each coach row's mark, on both clients.
        const exported = (await api.exportData()).sittingHeadRows.filter((r) => r.type === 'coach');
        expect(exported.map((r) => r.coach)).toEqual(
          expect.arrayContaining([
            { kind: 'config', config: { nudge: true } },
            { kind: 'nudge-shown', config: null },
          ]),
        );
        // Over its 4 KB cap: refused, nothing written.
        const big = coachEv(LC_T0 + 5000, { kind: 'nudge-shown', gapMs: 1, pad: 'x'.repeat(4200) });
        await expect(api.lcSittingEvents({ sittingId: sitting.id, events: [big] })).rejects.toThrow(
          /too large/,
        );
        expect((await api.getSitting(sitting.id)).sitting.summary.headEvents).toBe(3);
      });

      // The card's build (manifest 2.0.0, the retired trace card) until it's rebuilt: its card events are stored as unknown kinds,
      // never refused, so a batch carrying a submit still lands; they fold nothing.
      it('a pre-2.2 batch with the card’s events is taken whole and folds no trace', async () => {
        const { sitting } = await startSitting(api);
        const coachEv = (at: number, payload: unknown): SittingEventInput => ({
          id: ulid(),
          type: 'coach',
          at,
          payload,
        });
        const card = coachEv(LC_T0 + 2000, {
          kind: 'trace',
          inputs: { empty: '[]', boundary: '[1]', normal: '[3,1,2]' },
          ms: 45_000,
        });
        const events = [
          coachEv(LC_T0 + 1000, { kind: 'config', trace: true, hold: true, nudge: true }),
          card,
          lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 3000, 1, 3),
          coachEv(LC_T0 + 3500, { kind: 'untraced-submit' }),
          coachEv(LC_T0 + 4000, { kind: 'trace-skip', ms: 900 }),
        ];
        expect(await api.lcSittingEvents({ sittingId: sitting.id, events })).toMatchObject({
          accepted: 5,
          duplicates: 0,
        });
        const again = await api.lcSittingEvents({ sittingId: sitting.id, events });
        expect(again).toMatchObject({ accepted: 0, duplicates: 5 });
        const { summary } = (await api.getSitting(sitting.id)).sitting;
        expect(summary.coach).toEqual({ config: { nudge: true }, nudges: 0 });
        expect(summary).toMatchObject({ submits: 1, headEvents: 5 });
        const marks = (await api.exportData()).sittingHeadRows
          .filter((r) => r.sittingId === sitting.id && r.type === 'coach')
          .map((r) => r.coach);
        expect(marks).toHaveLength(4);
        expect(marks.filter((m) => m?.kind === null)).toHaveLength(3);
        expect(marks).toContainEqual({ kind: 'config', config: { nudge: true } });
      });

      it('a sitting with no coach events reads no coach', async () => {
        const { sitting } = await startSitting(api);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcJudged('submit', 10, 'Accepted', LC_T0 + 1000, 3, 3)],
        });
        expect((await api.getSitting(sitting.id)).sitting.summary.coach ?? null).toBeNull();
      });

      it('events stop a day after Start', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_INGEST_WINDOW_MS + 1);
        await expect(
          api.lcSittingEvents({ sittingId: sitting.id, events: [lcSnap('a', LC_T0)] }),
        ).rejects.toThrow(SITTING_ENDED_ERROR);
      });

      // The outbox's retries land after Done: what was stamped before the end still counts, for a while.
      it('an event stamped before the end still lands for ten minutes; one stamped after is skipped', async () => {
        const { sitting } = await startSitting(api);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcSnap('first', LC_T0 + 1000)],
        });
        advance(5 * 60_000);
        await api.setTaskActual(sitting.repTaskId, 5);
        await api.transitionTask(sitting.repTaskId, 'done');
        const endedAt = (await api.getSitting(sitting.id)).sitting.endedAt!;
        const rep = await api.getTask(sitting.repTaskId);
        advance(2 * 60_000);
        const before = [
          lcSnap('final', LC_T0 + 4 * 60_000),
          lcJudged('submit', 10, 'Accepted', LC_T0 + 4 * 60_000 + 1, 3, 3),
        ];
        const after = lcSnap('after', endedAt + SITTING_END_SKEW_MS + 1);
        const call = (events: SittingEventInput[]) =>
          api.lcSittingEvents({ sittingId: sitting.id, events });
        expect(await call([...before, after])).toEqual({
          accepted: 2,
          duplicates: 0,
          skipped: 1,
          version: 2,
          status: 'done',
        });
        const got = await api.getSitting(sitting.id);
        expect(got.sitting).toMatchObject({
          status: 'done',
          endedAt,
          summary: { submits: 1, lastSubmit: { verdict: 'accepted' } },
        });
        expect(got.live).toMatchObject({ code: 'final', version: 2 });
        expect(got.events.map((e) => e.id)).not.toContain(after.id);
        expect(await api.getTask(sitting.repTaskId)).toEqual(rep);
        expect(await call([...before, after])).toEqual({
          accepted: 0,
          duplicates: 2,
          skipped: 1,
          version: 2,
          status: 'done',
        });
        const settled = await api.getSitting(sitting.id);
        expect(await call([lcSnap('later', endedAt + 2 * 60_000)])).toMatchObject({
          accepted: 0,
          skipped: 1,
          version: 2,
        });
        expect(await api.getSitting(sitting.id)).toEqual(settled); // nothing written
        advance(SITTING_END_GRACE_MS - 2 * 60_000); // the grace's last moment
        const note = {
          id: ulid(),
          type: 'note' as const,
          at: LC_T0 + 2000,
          payload: { text: 'n' },
        };
        expect(await call([note])).toMatchObject({ accepted: 1, status: 'done' });
        advance(1);
        await expect(call([lcSnap('gone', LC_T0 + 3000)])).rejects.toThrow(SITTING_ENDED_ERROR);
      });

      it('the grace is measured on the extension’s clock', async () => {
        const H = 3600_000;
        const { sitting } = await startSitting(api, { startedAt: LC_T0 - 3 * H }); // the laptop 3 h behind
        advance(10 * 60_000);
        await api.setTaskActual(sitting.repTaskId, 10);
        await api.transitionTask(sitting.repTaskId, 'done');
        const r = await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            lcSnap('before', LC_T0 - 3 * H + 9 * 60_000),
            lcSnap('after', LC_T0 - 3 * H + 10 * 60_000 + SITTING_END_SKEW_MS + 1),
            lcSnap('server', LC_T0 + 5 * 60_000), // before the end on the server's clock only
          ],
        });
        expect(r).toMatchObject({ accepted: 1, skipped: 2, status: 'done' });
        expect((await api.getSitting(sitting.id)).live?.code).toBe('before');
      });

      it('a dropped sitting takes late events the same', async () => {
        const { sitting } = await startSitting(api);
        advance(5 * 60_000);
        await api.transitionTask(sitting.repTaskId, 'cancelled');
        const { endedAt } = (await api.getSitting(sitting.id)).sitting;
        const r = await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            lcJudged('run', 15, 'Runtime Error', LC_T0 + 60_000, 0, 3),
            lcSnap('after', endedAt! + SITTING_END_SKEW_MS + 1),
          ],
        });
        expect(r).toEqual({
          accepted: 1,
          duplicates: 0,
          skipped: 1,
          version: 0,
          status: 'abandoned',
        });
        const got = await api.getSitting(sitting.id);
        expect(got.sitting).toMatchObject({ status: 'abandoned', endedAt, summary: { runs: 1 } });
        expect(got.live).toBeNull();
      });

      // Left a day, it's idle long before: the next Start closes it at its last activity + the tail.
      it('a sitting ended past its window takes no late events', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_INGEST_WINDOW_MS + 1);
        await api.lcSittingStart(sittingStart({ startedAt: LC_T0 + SITTING_INGEST_WINDOW_MS + 1 }));
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({
          status: 'abandoned',
          closedBy: 'idle',
          endedAt: sitting.startedAt + SITTING_IDLE_TAIL_MS,
        });
        await expect(
          api.lcSittingEvents({ sittingId: sitting.id, events: [lcSnap('a', LC_T0 + 1000)] }),
        ).rejects.toThrow(SITTING_ENDED_ERROR);
      });

      it('prep target is normalized, and listSittings filters by day', async () => {
        const { sitting } = await startSitting(api);
        expect((await api.setSittingPrepTarget(sitting.id, '  Nominal ')).prepTarget).toBe(
          'Nominal',
        );
        expect((await api.setSittingPrepTarget(sitting.id, '   ')).prepTarget).toBe('General');
        await expect(api.setSittingPrepTarget(sitting.id, 'x'.repeat(41))).rejects.toThrow(
          /limited/,
        );
        expect(await api.listSittings({ from: '2023-11-15', to: '2023-11-20' })).toEqual([]);
        expect(
          (await api.listSittings({ from: '2023-11-14', to: '2023-11-14' })).map((x) => x.id),
        ).toEqual([sitting.id]);
      });

      it('the capture budget counts every event type, repeats included, and refuses past the cap', async () => {
        const { sitting } = await startSitting(api);
        const details = () =>
          Array.from({ length: SITTING_EVENTS_PER_CALL }, (_, i) => ({
            id: ulid(),
            type: 'submitDetails' as const,
            at: LC_T0 + i,
            payload: { d: 1 },
          }));
        const calls = SITTING_MAX_EVENTS / SITTING_EVENTS_PER_CALL - 1;
        const last = details();
        for (let i = 0; i < calls; i++)
          await api.lcSittingEvents({ sittingId: sitting.id, events: details() });
        await api.lcSittingEvents({ sittingId: sitting.id, events: last }); // exactly at the cap
        // A repeat of the last call is all duplicates — and still refused: the budget reserves before it looks.
        await expect(api.lcSittingEvents({ sittingId: sitting.id, events: last })).rejects.toThrow(
          SITTING_CAP_ERROR,
        );
        await expect(
          api.lcSittingEvents({ sittingId: sitting.id, events: [lcSnap('a', LC_T0)] }),
        ).rejects.toThrow(SITTING_CAP_ERROR);
        expect((await api.getSitting(sitting.id)).live?.version).toBe(0); // the refused snapshot never landed
      });

      it('a sitting left open past its window ends at the next Start, which reuses its rep', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_INGEST_WINDOW_MS + 1);
        const next = await api.lcSittingStart(
          sittingStart({ startedAt: LC_T0 + SITTING_INGEST_WINDOW_MS + 1 }),
        );
        expect(next.resumed).toBe(false);
        expect(next.sitting.repTaskId).toBe(sitting.repTaskId);
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({ status: 'abandoned' });
        expect(await api.getTask(sitting.repTaskId)).toMatchObject({ status: 'in_progress' });
      });

      it('an archived roll reads as unlinked', async () => {
        const { roll } = await startSitting(api);
        const { id, name, categoryId, estimateMin } = roll; // an input, not the stored row
        await api.upsertRoll({ id, name, categoryId, estimateMin, active: false });
        await expect(
          api.lcSittingStart(sittingStart({ problemSlug: 'three-sum', problemTitle: '3Sum' })),
        ).rejects.toThrow(LC_ROLL_UNLINKED_ERROR);
      });

      it('a timed rep is attached and started but never planned', async () => {
        const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 45 });
        await api.updateSettings({ leetcodeRollId: roll.id });
        const { task: picked } = await api.pickRollToday(roll.id, '2023-11-13');
        await api.setTaskDue(picked.id, { dueDay: '2023-11-14', dueTime: '18:00' });
        const { sitting } = await api.lcSittingStart(sittingStart());
        expect(sitting.repTaskId).toBe(picked.id);
        expect(await api.getTask(picked.id)).toMatchObject({ status: 'in_progress' });
        const plans = await api.listPlansForDay(sitting.day);
        expect(plans.filter((p) => p.taskId === picked.id)).toEqual([]);
      });

      it('a Start whose time is more than a day off is refused', async () => {
        await startSitting(api, { problemSlug: 'warm-up', problemTitle: 'Warm up' });
        await expect(
          api.lcSittingStart(
            sittingStart({ problemSlug: 'later', startedAt: LC_T0 + 2 * SITTING_INGEST_WINDOW_MS }),
          ),
        ).rejects.toThrow(SITTING_START_TIME_ERROR);
      });

      it('deleting the rep removes the sitting; deleteSitting is idempotent', async () => {
        const { sitting } = await startSitting(api);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            lcSnap('a', LC_T0 + 1),
            lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 2, 1, 3),
            {
              id: ulid(),
              type: 'timer',
              at: LC_T0 + 3,
              payload: { state: { status: 'pause', pauseMs: 9 } },
            },
          ],
        });
        await api.deleteTask(sitting.repTaskId);
        expect(await api.listSittings()).toEqual([]);
        await expect(api.getSitting(sitting.id)).rejects.toThrow(/Not found/);
        await api.deleteSitting(sitting.id); // already gone — a no-op
        const other = await api.lcSittingStart(
          sittingStart({ problemSlug: 'three-sum', problemTitle: '3Sum' }),
        );
        await api.deleteSitting(other.sitting.id);
        expect(await api.listSittings()).toEqual([]);
        expect(await api.getTask(other.sitting.repTaskId)).toMatchObject({ status: 'in_progress' }); // rep stays
      });

      // The review (setSittingReview) rides the head: normalized, whole-replaced, cleared when empty, and kept
      // by a later ingest's refold.
      it('a review saves normalized, reads back on get and list, and survives a refold', async () => {
        const { sitting } = await startSitting(api);
        const saved = await api.setSittingReview(sitting.id, {
          insight: '  two   pointers ',
          help: 'hint',
          mistakes: [' off  by one ', ''],
          howItWent: ' slow start ',
          tags: ['Two-Pointers', 'two-pointers', ' Greedy '],
          draftUsed: true,
        });
        const want = {
          insight: 'two pointers',
          help: 'hint',
          mistakes: ['off by one'],
          howItWent: 'slow start',
          tags: ['two-pointers', 'greedy'],
          draftUsed: true,
        };
        expect(saved.review).toMatchObject(want);
        expect((await api.getSitting(sitting.id)).sitting.review).toMatchObject(want);
        expect((await api.listSittings())[0]!.review).toMatchObject(want);
        // A run after the review folds into the head without losing it.
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcJudged('run', 11, 'Wrong Answer', LC_T0 + 60_000, 1, 3)],
        });
        const after = (await api.getSitting(sitting.id)).sitting;
        expect(after.summary.runs).toBe(1);
        expect(after.review).toMatchObject(want);
      });

      it('a second review replaces the first; saying nothing clears it', async () => {
        const { sitting } = await startSitting(api);
        const base = { insight: null, mistakes: [], howItWent: null, tags: [], draftUsed: false };
        await api.setSittingReview(sitting.id, { ...base, help: 'solution', tags: ['dp'] });
        const second = await api.setSittingReview(sitting.id, {
          ...base,
          help: 'none',
          insight: 'x',
        });
        expect(second.review).toMatchObject({ help: 'none', insight: 'x', tags: [] });
        expect(
          (await api.setSittingReview(sitting.id, { ...base, help: 'none' })).review,
        ).toBeNull();
      });

      it('an invalid review is refused, the head unchanged; an unknown sitting is Not found', async () => {
        const { sitting } = await startSitting(api);
        const ok = {
          insight: null,
          help: 'none' as const,
          mistakes: [],
          howItWent: null,
          tags: [],
          draftUsed: false,
        };
        await api.setSittingReview(sitting.id, { ...ok, insight: 'kept' });
        for (const bad of [
          { ...ok, mistakes: Array(9).fill('m') },
          { ...ok, insight: 'x'.repeat(201) },
          { ...ok, mistakes: ['m'.repeat(REVIEW_LINE_MAX + 1)] },
          { ...ok, help: 'cheat' as never },
        ])
          await expect(api.setSittingReview(sitting.id, bad)).rejects.toThrow(/limited|Help/);
        expect((await api.getSitting(sitting.id)).sitting.review?.insight).toBe('kept');
        await expect(api.setSittingReview(ulid(), { ...ok, insight: 'x' })).rejects.toThrow(
          /Not found/,
        );
      });

      // Each side answers in its own way (the stub deterministically, the Lambda's noop model as unavailable),
      // but within the contract, and neither writes.
      it('a draft writes nothing: nothing judged → nothing-to-draft; else lines within the caps or a reason', async () => {
        const { sitting } = await startSitting(api);
        expect(await api.draftSittingReview(sitting.id)).toEqual({
          ok: false,
          reason: 'nothing-to-draft',
        });
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 60_000, 1, 3)],
        });
        const before = await api.getSitting(sitting.id);
        const draft = await api.draftSittingReview(sitting.id);
        if (draft.ok) {
          expect(draft.mistakes.length).toBeLessThanOrEqual(DRAFT_LINES_MAX);
          for (const l of draft.mistakes) expect(l.length).toBeLessThanOrEqual(REVIEW_LINE_MAX);
        } else
          expect(['unavailable', 'timeout', 'network', 'api', 'bad-json', 'bad-shape']).toContain(
            draft.reason,
          );
        expect(await api.getSitting(sitting.id)).toEqual(before);
        await expect(api.draftSittingReview(ulid())).rejects.toThrow(/Not found/);
      });

      it('a live pull returns the open sitting’s code and newest Run and Submit, and counts itself', async () => {
        const { sitting } = await startSitting(api);
        const before = await api.pullLiveSitting(); // nothing captured yet: still the open one
        expect(before).toMatchObject({ sitting: { id: sitting.id }, live: null, lastRun: null });
        const wa = lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 4 * 60_000, 1, 3);
        const ac = lcJudged('submit', 10, 'Accepted', LC_T0 + 6 * 60_000, 3, 3);
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            lcSnap('a', LC_T0 + 60_000),
            lcSnap('ab', LC_T0 + 2 * 60_000),
            lcJudged('run', 15, 'Runtime Error', LC_T0 + 3 * 60_000, 0, 1),
            ac, // out of order: the newest is by time, not arrival
            wa,
            lcSnap('abc', LC_T0 + 5 * 60_000),
          ],
        });
        const pull = await api.pullLiveSitting();
        expect(pull.sitting?.id).toBe(sitting.id);
        expect(pull.live).toMatchObject({ version: 3, code: 'abc' });
        expect(pull.lastSubmit?.id).toBe(ac.id);
        expect(pull.lastRun?.type).toBe('run');
        expect(pull.liveReads).toBe(2);
        expect(pull.lastSitting).toBeNull();
        // The count lives beside the head, so a refold (another submit) can't drop it.
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcJudged('submit', 10, 'Accepted', LC_T0 + 7 * 60_000, 3, 3)],
        });
        expect((await api.pullLiveSitting()).liveReads).toBe(3);
        expect((await api.getSitting(sitting.id)).liveReads).toBe(3);
      });

      it('a live pull with nothing open names the last sitting and writes nothing', async () => {
        expect(await api.pullLiveSitting()).toEqual({
          sitting: null,
          live: null,
          lastRun: null,
          lastSubmit: null,
          liveReads: 0,
          lastSitting: null,
        });
        const { sitting } = await startSitting(api);
        await api.pullLiveSitting();
        await api.setTaskActual(sitting.repTaskId, 40);
        await api.transitionTask(sitting.repTaskId, 'done');
        const after = await api.pullLiveSitting();
        expect(after).toMatchObject({
          sitting: null,
          liveReads: 1,
          lastSitting: { id: sitting.id, status: 'done' },
        });
        expect((await api.getSitting(sitting.id)).liveReads).toBe(1);
        // Left open past its window: idle long before, so the pull closes it first, and isn't counted.
        advance(60_000);
        const next = await api.lcSittingStart(
          sittingStart({ problemSlug: 'three-sum', problemTitle: '3Sum', startedAt: clock }),
        );
        advance(SITTING_INGEST_WINDOW_MS + 1);
        expect(await api.pullLiveSitting()).toMatchObject({
          sitting: null,
          lastSitting: {
            id: next.sitting.id,
            status: 'abandoned',
            closedBy: 'idle',
            endedAt: next.sitting.startedAt + SITTING_IDLE_TAIL_MS,
          },
          liveReads: 0,
        });
        expect((await api.getSitting(next.sitting.id)).liveReads).toBe(0);
      });

      // Idle close (docs/areas/recruiting → Idle close).
      const M = 60_000;
      it('an idle sitting closes on the next read at its last activity + 5 min, its rep still in progress', async () => {
        const { sitting } = await startSitting(api);
        advance(40 * M);
        await api.lcSittingEvents({ sittingId: sitting.id, events: [lcSnap('a', clock)] });
        const last = clock;
        advance(SITTING_IDLE_MS); // 85 min on the clock, exactly 45 since the events call: untouched
        expect((await api.listSittings())[0]).toMatchObject({ status: 'active', endedAt: null });
        advance(1);
        const [closed] = await api.listSittings();
        expect(closed).toMatchObject({
          id: sitting.id,
          status: 'abandoned',
          closedBy: 'idle',
          endedAt: last + SITTING_IDLE_TAIL_MS,
        });
        expect(sittingMinutes(closed!, clock)).toBe(45); // 40 working + the 5-min tail, never the 45 idle
        expect((await api.getTask(sitting.repTaskId))?.status).toBe('in_progress');
        advance(60 * M); // a later read never moves the end
        expect((await api.getSitting(sitting.id)).sitting).toEqual(closed);
        // The gate is free: a Start on another problem goes through, on the roll's open rep.
        const next = await api.lcSittingStart(
          sittingStart({
            problemSlug: 'add-two-numbers',
            problemTitle: 'Add Two',
            startedAt: clock,
          }),
        );
        expect(next).toMatchObject({ resumed: false, sitting: { repTaskId: sitting.repTaskId } });
      });

      it('the detail read and the live pull close an idle sitting before answering', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_IDLE_MS + 1);
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({ closedBy: 'idle' });
        const next = await api.lcSittingStart(
          sittingStart({
            problemSlug: 'add-two-numbers',
            problemTitle: 'Add Two',
            startedAt: clock,
          }),
        );
        advance(SITTING_IDLE_MS + 1);
        expect(await api.pullLiveSitting()).toMatchObject({
          sitting: null,
          liveReads: 0, // not counted: the pull came after the close
          lastSitting: {
            id: next.sitting.id,
            closedBy: 'idle',
            endedAt: next.sitting.startedAt + SITTING_IDLE_TAIL_MS,
          },
        });
      });

      it('a live pull keeps a sitting open', async () => {
        const { sitting } = await startSitting(api);
        advance(30 * M);
        expect((await api.pullLiveSitting()).sitting?.id).toBe(sitting.id);
        const pulled = clock;
        advance(SITTING_IDLE_MS); // 75 min since the last event, 45 since the pull
        expect((await api.getSitting(sitting.id)).sitting.status).toBe('active');
        advance(1);
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({
          closedBy: 'idle',
          endedAt: pulled + SITTING_IDLE_TAIL_MS,
        });
      });

      it('reopen restores it, refuses while another is open, and is idempotent', async () => {
        const { sitting } = await startSitting(api);
        expect(await api.reopenSitting(sitting.id)).toMatchObject({ status: 'active' }); // open: as it is
        advance(SITTING_IDLE_MS + 1);
        const closed = (await api.getSitting(sitting.id)).sitting;
        advance(60 * M);
        const back = await api.reopenSitting(sitting.id);
        expect(back).toMatchObject({
          status: 'active',
          endedAt: null,
          closedBy: null,
          reopenedAt: clock,
          idleMs: clock - closed.endedAt!,
        });
        expect(sittingMinutes(back, clock)).toBe(5); // the tail before the gap; nothing since
        expect((await api.pullLiveSitting()).sitting?.id).toBe(sitting.id); // it holds the gate again
        advance(1000);
        expect(await api.reopenSitting(sitting.id)).toMatchObject({ reopenedAt: back.reopenedAt });
        await expect(
          api.lcSittingStart(
            sittingStart({
              problemSlug: 'add-two-numbers',
              problemTitle: 'Add Two',
              startedAt: clock,
            }),
          ),
        ).rejects.toThrow(SITTING_ACTIVE_ERROR);
        // Idle again; another problem takes the rep, and while it's open the first can't come back.
        advance(SITTING_IDLE_MS + 1);
        const other = await api.lcSittingStart(
          sittingStart({
            problemSlug: 'add-two-numbers',
            problemTitle: 'Add Two',
            startedAt: clock,
          }),
        );
        await expect(api.reopenSitting(sitting.id)).rejects.toThrow(SITTING_ACTIVE_ERROR);
        advance(SITTING_IDLE_MS + 1);
        await expect(api.reopenSitting(sitting.id)).rejects.toThrow(SITTING_REOPEN_REP_ERROR);
        expect((await api.getSitting(other.sitting.id)).sitting.closedBy).toBe('idle');
      });

      it('an event after an idle close reopens it; a straggler lands without reopening', async () => {
        const { sitting } = await startSitting(api);
        const call = (events: SittingEventInput[]) =>
          api.lcSittingEvents({ sittingId: sitting.id, events });
        await call([lcSnap('a', LC_T0 + 1000)]);
        advance(SITTING_IDLE_MS + 1);
        const closed = (await api.getSitting(sitting.id)).sitting;
        expect(closed.endedAt).toBe(LC_T0 + SITTING_IDLE_TAIL_MS);
        advance(60 * M); // well past the usual 10-min grace
        expect(await call([lcSnap('b', LC_T0 + 2 * M)])).toMatchObject({
          accepted: 1,
          skipped: 0,
          status: 'abandoned',
        });
        expect((await api.getSitting(sitting.id)).sitting.endedAt).toBe(closed.endedAt);
        // An event off the sitting's clock refuses the call before anything reopens.
        await expect(call([lcSnap('junk', 1e15)])).rejects.toThrow(SITTING_EVENT_TIME_ERROR);
        expect((await api.getSitting(sitting.id)).sitting.status).toBe('abandoned');
        expect(await call([lcSnap('c', clock)])).toMatchObject({ accepted: 1, status: 'active' });
        const { sitting: back, live } = await api.getSitting(sitting.id);
        expect(back).toMatchObject({
          status: 'active',
          closedBy: null,
          idleMs: clock - closed.endedAt!,
        });
        expect(live?.code).toBe('c');
      });

      it('a Start on the same problem the same day reopens it; the next day starts a new one', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_IDLE_MS + 1);
        const again = await api.lcSittingStart(sittingStart({ startedAt: clock }));
        expect(again).toMatchObject({
          resumed: true,
          sitting: { id: sitting.id, status: 'active', closedBy: null },
        });
        expect(again.sitting.idleMs).toBe(clock - (sitting.startedAt + SITTING_IDLE_TAIL_MS));
        advance(16 * 60 * M); // the next app day (the clock starts 14:13 in Los Angeles), inside the window
        const fresh = await api.lcSittingStart(sittingStart({ startedAt: clock }));
        expect(fresh.resumed).toBe(false);
        expect(fresh.sitting.id).not.toBe(sitting.id);
        expect(fresh.sitting.repTaskId).toBe(sitting.repTaskId); // the roll's open rep, reused
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({ closedBy: 'idle' });
      });

      it('Done after an idle close keeps its end and reads done; Drop leaves it abandoned', async () => {
        const { sitting } = await startSitting(api);
        advance(SITTING_IDLE_MS + 1);
        await api.listSittings(); // noticed: closed by idle
        advance(60 * M);
        await api.setTaskActual(sitting.repTaskId, 5);
        await api.transitionTask(sitting.repTaskId, 'done');
        expect((await api.getSitting(sitting.id)).sitting).toMatchObject({
          status: 'done',
          closedBy: 'idle',
          endedAt: LC_T0 + SITTING_IDLE_TAIL_MS,
        });
        await expect(api.reopenSitting(sitting.id)).rejects.toThrow(SITTING_REOPEN_ERROR);
        // Never noticed until the Done: it ends done as its rep, at the idle end, never at the Done.
        const quiet = await api.lcSittingStart(sittingStart({ startedAt: clock }));
        const quietAt = clock;
        advance(SITTING_IDLE_MS + 1 + 60 * M);
        await api.setTaskActual(quiet.sitting.repTaskId, 5);
        await api.transitionTask(quiet.sitting.repTaskId, 'done');
        expect((await api.getSitting(quiet.sitting.id)).sitting).toMatchObject({
          status: 'done',
          endedAt: quietAt + SITTING_IDLE_TAIL_MS,
        });
        const next = await api.lcSittingStart(sittingStart({ startedAt: clock }));
        advance(SITTING_IDLE_MS + 1);
        await api.listSittings();
        await api.transitionTask(next.sitting.repTaskId, 'cancelled');
        expect((await api.getSitting(next.sitting.id)).sitting).toMatchObject({
          status: 'abandoned',
          closedBy: 'idle',
        });
        await expect(api.reopenSitting(next.sitting.id)).rejects.toThrow(SITTING_REOPEN_REP_ERROR);
      });

      // Timer pauses (docs/areas/recruiting → Timer pauses): derived from the stored timer reads.
      it('a pause on LeetCode’s timer comes out of the minutes; a repeat changes nothing; reads write nothing', async () => {
        const { sitting } = await startSitting(api, { startedAt: clock });
        const t0 = clock;
        const send = async (e: SittingEventInput) => {
          clock = e.at;
          return api.lcSittingEvents({ sittingId: sitting.id, events: [e] });
        };
        await send(lcTimer(t0 + 4 * M, 4 * M, true));
        const paused = lcTimer(t0 + 6 * M, 5 * M, false);
        await send(paused);
        advance(4 * M); // 10 min in, paused since 5:00
        const open = (await api.getSitting(sitting.id)).sitting;
        expect(sittingMinutes(open, clock)).toBe(5);
        expect(sittingPause(open, clock)).toMatchObject({ pausedNow: true, timerSeen: true });
        await send(lcTimer(t0 + 15 * M, 5 * M, true));
        expect(
          await api.lcSittingEvents({ sittingId: sitting.id, events: [paused] }),
        ).toMatchObject({
          accepted: 0,
        });
        advance(5 * M); // 20 min in, 10 of them paused
        const { sitting: s } = await api.getSitting(sitting.id);
        expect(sittingMinutes(s, clock)).toBe(10);
        expect(sittingPause(s, clock)).toEqual({
          pausedMs: 10 * M,
          pausedNow: false,
          timerSeen: true,
        });
        expect((await api.getSitting(sitting.id)).sitting).toEqual(s);
        expect((await api.listSittings())[0]).toEqual(s);
      });

      it('a pause that runs into the idle close and a reopen is counted once', async () => {
        const { sitting } = await startSitting(api, { startedAt: clock });
        const t0 = clock;
        const send = (e: SittingEventInput) => {
          clock = e.at;
          return api.lcSittingEvents({ sittingId: sitting.id, events: [e] });
        };
        await send(lcTimer(t0 + 4 * M, 4 * M, true));
        await send(lcTimer(t0 + 12 * M, 12 * M, false)); // paused at 12:00, then away
        advance(SITTING_IDLE_MS + 1);
        expect((await api.listSittings())[0]).toMatchObject({
          closedBy: 'idle',
          endedAt: t0 + 12 * M + SITTING_IDLE_TAIL_MS,
        });
        // Back three hours in: the resume reopens it.
        expect(await send(lcTimer(t0 + 180 * M, 12 * M, true))).toMatchObject({ status: 'active' });
        advance(20 * M);
        const { sitting: s } = await api.getSitting(sitting.id);
        expect(s.idleGaps).toEqual([[t0 + 17 * M, t0 + 180 * M]]);
        expect(sittingMinutes(s, clock)).toBe(32); // 12 before, 20 after
        expect(sittingPause(s, clock).pausedMs).toBe(5 * M); // the pause outside the idle gap
      });
    });

    // The full LeetCode catalog (lcCatalog.ts): stage-wide, built only by the Lambda's import job; what both
    // sides share is the status before any import and the input's refusals.
    describe('lc catalog', () => {
      it('reads as absent before any import', async () => {
        expect(await api.getCatalogStatus()).toMatchObject({
          state: 'absent',
          sha: null,
          count: 0,
          by: null,
          staged: null,
          lastError: null,
        });
      });

      it('refuses a malformed import input', async () => {
        await expect(api.startCatalogImport({ limit: 0 })).rejects.toThrow(/limit/);
        await expect(api.startCatalogImport({ classes: 'x', part: 3, parts: 2 })).rejects.toThrow(
          /part must/,
        );
      });
    });

    // The LeetCode coach (coach.ts): a plan derived on read from the sittings, and the few decisions it stores.
    // The coach's AI pick (coachAi.ts): both sides answer with the same stand-in through the real guardrails, so a
    // picked day reads like the rules' — what this pins is the claim, the once-a-day hold and the switch.
    describe('lc coach ai', () => {
      const history = () =>
        api.logCoachAttempts([
          { slug: 'two-sum', day: '2023-11-10', outcome: 'failed' },
          { slug: 'valid-anagram', day: '2023-11-12', outcome: 'failed' },
        ]);

      it('a new account has no pick and no notice', async () => {
        expect((await api.getCoachToday()).ai).toBeNull();
        expect((await api.startCoachPick()).ai).toBeNull();
      });

      it('with history: due, then one pick, held all day; a past day never starts one', async () => {
        await history();
        const before = await api.getCoachToday();
        expect(before.ai).toMatchObject({ status: 'due', source: 'rules', notice: null });
        const t = await api.startCoachPick();
        expect(t.ai).toMatchObject({ status: 'ok', source: 'ai', notice: null });
        expect(t.slots.map((x) => [x.slug, x.kind])).toEqual(
          before.slots.map((x) => [x.slug, x.kind]),
        );
        for (const x of t.slots) expect(x.aiWhy).toBe(x.reason);
        expect(t.floor).toEqual(before.floor);
        const again = await api.startCoachPick();
        expect(again.ai?.pickedAt).toBe(t.ai?.pickedAt);
        expect((await api.getCoachToday()).ai?.status).toBe('ok');
        expect((await api.getCoachToday('2023-11-13')).ai).toBeNull();
      });

      it('slot changes key on the pick; the switch off shows the rules, and takes only a boolean', async () => {
        await history();
        const t = await api.startCoachPick();
        const skipped = await api.setCoachSlot({ slug: t.slots[0]!.slug, action: 'skip' });
        expect(skipped.slots[0]).toMatchObject({ slug: t.slots[0]!.slug, status: 'skipped' });
        expect(await api.getSettings()).toMatchObject({ coachAiPick: true });
        expect(await api.updateSettings({ coachAiPick: false })).toMatchObject({
          coachAiPick: false,
        });
        const off = await api.getCoachToday();
        expect(off.ai).toBeNull();
        expect(off.slots.every((x) => x.aiWhy === null)).toBe(true);
        await expect(api.updateSettings({ coachAiPick: 'no' as never })).rejects.toThrow(
          /true or false/,
        );
      });
    });

    describe('lc coach fixes', () => {
      const TODAY = '2023-11-14';
      const MONTH_AGO = LC_T0 - 30 * 86_400_000;
      async function ended(slug: string, accepted: boolean, events: SittingEventInput[] = []) {
        const { sitting } = await startSitting(api, { problemSlug: slug, problemTitle: slug });
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            ...events,
            accepted
              ? lcJudged('submit', 10, 'Accepted', LC_T0 + 600_000, 3, 3)
              : lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 600_000, 1, 3),
          ],
        });
        advance(20 * 60_000);
        await api.setTaskActual(sitting.repTaskId, 20);
        await api.transitionTask(sitting.repTaskId, 'done');
        return sitting;
      }
      // A synthetic trace docstring: names an input, then walks it.
      const TRACE = [
        'class Solution:',
        '    def twoSum(self, nums, target):',
        '        """',
        '        nums = [3, 4, 5], target = 9',
        '        i=0: 3, need 6, seen {} -> add',
        '        i=1: 4, need 5, seen {3:0} -> add',
        '        i=2: 5, need 4, seen {3:0, 4:1} -> found [1, 2]',
        '        """',
      ].join('\n');

      it('legacy rows fold into the records, every group counting; the groups say so', async () => {
        api = await makeClient(() => clock, { legacy: legacyFixture(TODAY, MONTH_AGO) });
        const recs = await api.listProblemRecords();
        expect(recs.map((r) => [r.slug, r.lastOutcome]).sort()).toEqual([
          ['contains-duplicate', 'solved'],
          ['two-sum', 'clean'],
          ['valid-anagram', 'clean'],
        ]);
        expect(recs.find((r) => r.slug === 'valid-anagram')!.tries[0]!.sources).toEqual(['legacy']);
        const groups = await api.listLegacyGroups();
        expect(groups.map((g) => [g.slug, g.counted, g.voidedBy])).toEqual([
          ['contains-duplicate', true, null],
          ['two-sum', true, null],
          ['valid-anagram', true, null],
        ]);
        expect(await api.listLegacyGroups('two-sum')).toHaveLength(1);
        const exported = await api.exportData();
        expect(exported.legacyLeetcodeAttempts).toHaveLength(4);
        expect(exported.coachVoids).toEqual([]);
      });

      it('voids: void groups, un-void one; a batch with an unknown group writes nothing', async () => {
        const rows = legacyFixture(TODAY, MONTH_AGO);
        api = await makeClient(() => clock, { legacy: rows });
        const d2 = rows[2]!.day;
        const slugs = async () => (await api.listProblemRecords()).map((r) => r.slug).sort();
        await expect(
          api.setCoachVoids([
            { day: d2, slug: 'two-sum', void: true },
            { day: d2, slug: 'climbing-stairs', void: true },
          ]),
        ).rejects.toThrow(/No legacy history/);
        expect(await slugs()).toEqual(['contains-duplicate', 'two-sum', 'valid-anagram']);
        const after = await api.setCoachVoids([
          { day: d2, slug: 'two-sum', void: true },
          { day: d2, slug: 'valid-anagram', void: true },
        ]);
        expect(after.map((g) => [g.slug, g.counted, g.voidedBy])).toEqual([
          ['two-sum', false, 'you'],
          ['valid-anagram', false, 'you'],
        ]);
        expect(await slugs()).toEqual(['contains-duplicate']);
        await api.setCoachVoids([{ day: d2, slug: 'valid-anagram', void: false }]);
        expect(await slugs()).toEqual(['contains-duplicate', 'valid-anagram']);
        expect((await api.exportData()).coachVoids).toHaveLength(2);
        await expect(api.setCoachVoids([])).rejects.toThrow(/non-empty/);
      });

      it('a legacy group and a logged attempt the same day count once', async () => {
        const rows = legacyFixture(TODAY, MONTH_AGO);
        api = await makeClient(() => clock, { legacy: rows });
        await api.logCoachAttempts([
          { slug: 'contains-duplicate', day: rows[0]!.day, outcome: 'clean' },
        ]);
        const rec = (await api.listProblemRecords()).find((r) => r.slug === 'contains-duplicate')!;
        expect(rec).toMatchObject({ attempts: 1, firstOutcome: 'solved', submits: 2 });
      });

      it('a void sitting (the test flag) leaves the records, stats and plan; un-void brings it back', async () => {
        const s = await ended('valid-anagram', true);
        expect((await api.listProblemRecords()).map((r) => r.slug)).toEqual(['valid-anagram']);
        await api.patchSittingReview(s.id, { test: true });
        expect(await api.listProblemRecords()).toEqual([]);
        expect(await api.getCoachStats()).toMatchObject({ attempts: 0 });
        expect((await api.getCoachToday()).unnoted).toEqual([]);
        await api.patchSittingReview(s.id, { test: false });
        expect((await api.listProblemRecords()).map((r) => r.slug)).toEqual(['valid-anagram']);
      });

      it('a peek in one call: help solution lands on the retry track and keeps a solved accept', async () => {
        const [a] = await api.logCoachAttempts([
          { slug: 'counting-bits', help: 'solution', outcome: 'solved' },
        ]);
        expect(a).toMatchObject({
          outcome: 'failed',
          help: 'solution',
          accepted: true,
          source: 'peek-seed',
        });
        const rec = (await api.listProblemRecords())[0]!;
        expect(rec).toMatchObject({ everAccepted: true, peeked: true });
        expect(rec.schedule).toMatchObject({ track: 'retry' });
      });

      it('an off-catalog title and difficulty stick; a repeated peek fills what the first lacked', async () => {
        await api.logCoachAttempts([
          {
            slug: 'made-up-problem',
            day: '2023-11-10',
            outcome: 'solved',
            title: 'Made Up Problem',
            difficulty: 'Hard',
          },
        ]);
        await api.logCoachAttempts([{ slug: 'made-up-problem', outcome: 'clean' }]);
        expect((await api.listProblemRecords())[0]).toMatchObject({
          title: 'Made Up Problem',
          difficulty: 'Hard',
        });
        const [p1] = await api.logCoachAttempts([{ slug: 'another-made-up', help: 'solution' }]);
        const [p2] = await api.logCoachAttempts([
          {
            slug: 'another-made-up',
            help: 'solution',
            title: 'Another Made Up',
            difficulty: 'Easy',
            accepted: true,
          },
        ]);
        expect(p2!.id).toBe(p1!.id);
        expect(p2).toMatchObject({ title: 'Another Made Up', difficulty: 'Easy', accepted: true });
      });

      it('plan mode: the setting, auto into catch-up at 10 due, and a bad value refused', async () => {
        expect((await api.getSettings()).coachPlanMode ?? 'auto').toBe('auto');
        expect((await api.getCoachToday()).planMode).toMatchObject({
          setting: 'auto',
          mode: 'balanced',
          due: 0,
        });
        const ten = [
          'contains-duplicate',
          'valid-anagram',
          'group-anagrams',
          'top-k-frequent-elements',
          'valid-palindrome',
          'valid-parentheses',
          'binary-search',
          'reverse-linked-list',
          'climbing-stairs',
          'invert-binary-tree',
        ];
        await api.logCoachAttempts(
          ten.map((slug) => ({ slug, day: '2023-11-10', outcome: 'failed' as const })),
        );
        const t = await api.getCoachToday();
        expect(t.planMode).toEqual({
          setting: 'auto',
          mode: 'catch-up',
          due: 10,
          line: 'Catch-up: 10 due · auto',
        });
        expect(t.slots.map((x) => x.kind)).toEqual(['new', 're-solve', 're-solve', 're-solve']);
        await api.updateSettings({ coachPlanMode: 'balanced' });
        const b = await api.getCoachToday();
        expect(b.planMode).toMatchObject({ setting: 'balanced', mode: 'balanced' });
        expect(b.slots.filter((x) => x.kind === 're-solve').length).toBeLessThanOrEqual(2);
        await expect(api.updateSettings({ coachPlanMode: 'fast' as never })).rejects.toThrow(
          /coachPlanMode/,
        );
      });

      it('a trace comment in a snapshot before the first judged event reads traced; none reads untraced', async () => {
        const traced = await ended('two-sum', false, [lcSnap(TRACE, LC_T0 + 120_000)]);
        expect((await api.getSitting(traced.id)).sitting.summary.commentTrace).toBe('traced');
        const plain = await ended('valid-anagram', false, [
          lcSnap('class Solution:\n    pass', LC_T0 + 120_000),
        ]);
        expect((await api.getSitting(plain.id)).sitting.summary.commentTrace).toBe('none');
        const late = await ended('contains-duplicate', false, [lcSnap(TRACE, LC_T0 + 700_000)]);
        expect((await api.getSitting(late.id)).sitting.summary.commentTrace).toBe('none');
        const stats = await api.getCoachStats();
        expect(stats.patterns.find((p) => p.pattern === 'arrays-hashing')!.traced).toEqual({
          hit: 1,
          of: 3,
        });
      });

      it("Claude's notes: any ended sitting, apart from the review, all-or-nothing, the catch-up list", async () => {
        const a = await ended('valid-anagram', true);
        const b = await ended('two-sum', false);
        expect((await api.getCoachToday()).unnoted.map((u) => u.slug)).toEqual([
          'two-sum',
          'valid-anagram',
        ]);
        const { sitting: open } = await startSitting(api, {
          problemSlug: 'climbing-stairs',
          problemTitle: 'Climbing Stairs',
        });
        await expect(
          api.setSittingClaudeNotes([
            { sittingId: a.id, text: 'Clean.' },
            { sittingId: open.id, text: 'Not yet.' },
          ]),
        ).rejects.toThrow(/still open/);
        expect((await api.getSitting(a.id)).sitting.claudeNotes ?? null).toBeNull();
        const out = await api.setSittingClaudeNotes([
          { sittingId: a.id, text: 'Traced it.\nFirst submit accepted.' },
          { sittingId: b.id, text: 'Broke on the empty input.' },
        ]);
        expect(out.map((x) => x.claudeNotes?.text)).toEqual([
          'Traced it.\nFirst submit accepted.',
          'Broke on the empty input.',
        ]);
        await api.setSittingReview(b.id, {
          insight: 'Check empty first',
          mistakes: [],
          howItWent: null,
          tags: [],
          draftUsed: false,
        });
        const got = (await api.getSitting(b.id)).sitting;
        expect(got.claudeNotes?.text).toBe('Broke on the empty input.');
        expect(got.review?.insight).toBe('Check empty first');
        expect((await api.getCoachToday()).unnoted).toEqual([]);
        await api.setSittingClaudeNotes([{ sittingId: b.id, text: null }]);
        expect((await api.getSitting(b.id)).sitting.claudeNotes).toBeNull();
        await expect(
          api.setSittingClaudeNotes([{ sittingId: a.id, text: 'x'.repeat(801) }]),
        ).rejects.toThrow(/800/);
        await expect(
          api.setSittingClaudeNotes([{ sittingId: 'nope', text: 'x' }]),
        ).rejects.toThrow();
      });
    });

    describe('lc coach mocks', () => {
      const TODAY = '2023-11-14'; // a Tuesday: the ISO week runs 11-13 to 11-19
      const done = { code: 3, solve: 2 } as const;

      it('a done mock logs, lists, shows on the day and exports; the plan never moves', async () => {
        const before = await api.getCoachToday();
        expect(before.mock).toEqual({
          thisWeek: 'none',
          last: null,
          doneCount: 0,
          upcoming: [],
          unlogged: [],
          line: 'No mock this week yet',
        });
        const m = await api.upsertMock({
          scores: done,
          partner: '  Study  group ',
          notes: 'a\n\n\nb',
        });
        expect(m).toMatchObject({
          day: TODAY,
          status: 'done',
          kind: 'human',
          partner: 'Study group',
          scores: { code: 3, solve: 2 },
          notes: 'a\n\nb',
          sittingId: null,
          problemSlug: null,
          deletedAt: null,
        });
        expect(await api.listMocks()).toEqual([m]);
        const t = await api.getCoachToday();
        expect(t.mock).toMatchObject({
          thisWeek: 'done',
          doneCount: 1,
          last: { id: m.id, scores: { code: 3, solve: 2 } },
          line: 'Mock this week: Code 3 · Solve 2',
        });
        // Not a slot, not an attempt, not a task: the plan, the records and the tasks are as they were.
        expect(t.slots).toEqual(before.slots);
        expect(t.momentum).toEqual(before.momentum);
        expect(await api.listProblemRecords()).toEqual([]);
        expect((await api.exportData()).mocks).toEqual([m]);
        expect((await api.exportData()).tasks).toEqual([]);
      });

      it('a planned mock shows in the next 48 hours; logging it by id keeps what it isn’t sent', async () => {
        const p = await api.upsertMock({
          status: 'planned',
          day: addDays(TODAY, 1),
          kind: 'claude',
          partner: 'Coach',
        });
        expect(p).toMatchObject({ status: 'planned', scores: null, kind: 'claude' });
        expect((await api.getCoachToday()).mock).toMatchObject({
          thisWeek: 'planned',
          upcoming: [{ id: p.id, day: addDays(TODAY, 1), kind: 'claude', partner: 'Coach' }],
          line: 'Mock planned tomorrow',
        });
        await expect(api.upsertMock({ id: p.id, status: 'done', scores: done })).rejects.toThrow(
          /today or earlier/,
        );
        const logged = await api.upsertMock({ id: p.id, status: 'done', day: TODAY, scores: done });
        expect(logged).toMatchObject({
          id: p.id,
          status: 'done',
          kind: 'claude',
          partner: 'Coach',
          createdAt: p.createdAt,
        });
        expect(await api.listMocks()).toHaveLength(1);
        expect((await api.getCoachToday()).mock).toMatchObject({ thisWeek: 'done', upcoming: [] });
        const cleared = await api.upsertMock({ id: p.id, partner: null });
        expect(cleared).toMatchObject({ partner: null, kind: 'claude', scores: done });
      });

      it('bad scores and fields are refused and write nothing', async () => {
        const cases: [object, RegExp][] = [
          [{ scores: { code: 5, solve: 2 } }, /scores\.code .*1 to 4/],
          [{ scores: { code: 0, solve: 2 } }, /scores\.code .*1 to 4/],
          [{ scores: { code: 2.5, solve: 2 } }, /scores\.code .*1 to 4/],
          [{ scores: { solve: 2 } }, /scores\.code is required/],
          [{ scores: { code: 2, solve: 2, communicate: 9 } }, /communicate must be/],
          [{ scores: { code: 2, solve: 2, focus: 2 } }, /Unknown score: focus/],
          [{}, /needs its scores/], // done, no scores
          [{ status: 'planned', day: addDays(TODAY, 1), scores: done }, /no scores yet/],
          [{ scores: done, day: addDays(TODAY, 1) }, /today or earlier/],
          [{ scores: done, day: addDays(TODAY, -366) }, /last 365 days/],
          [{ status: 'planned', day: addDays(TODAY, 61) }, /next 60 days/],
          [{ scores: done, kind: 'phone' }, /kind must be/],
          [{ scores: done, status: 'maybe' }, /planned or done/],
          [{ scores: done, partner: 'x'.repeat(41) }, /partner is limited to 40/],
          [{ scores: done, notes: 'x'.repeat(1001) }, /notes is limited to 1000/],
          [{ scores: done, problemSlug: 'Two Sum' }, /problemSlug must be/],
          [{ scores: done, day: '11/14/2023' }, /YYYY-MM-DD/],
          [{ scores: done, extra: true }, /extra/],
        ];
        for (const [input, why] of cases)
          await expect(api.upsertMock(input as never)).rejects.toThrow(why);
        expect(await api.listMocks()).toEqual([]);
        // At the caps it's fine.
        const ok = await api.upsertMock({
          scores: { code: 1, solve: 4, communicate: 4 },
          partner: 'x'.repeat(40),
          notes: 'y'.repeat(1000),
          day: addDays(TODAY, -365),
        });
        expect(ok.scores).toEqual({ code: 1, solve: 4, communicate: 4 });
        expect((await api.upsertMock({ status: 'planned', day: addDays(TODAY, 60) })).status).toBe(
          'planned',
        );
      });

      it('an old mock’s notes still change; only a day being set meets the window', async () => {
        const m = await api.upsertMock({ scores: done, day: addDays(TODAY, -300) });
        advance(100 * 86_400_000); // now 400 days after it
        expect((await api.upsertMock({ id: m.id, notes: 'still mine' })).notes).toBe('still mine');
        await expect(api.upsertMock({ id: m.id, day: addDays(m.day, -1) })).rejects.toThrow(
          /last 365 days/,
        );
      });

      it('logging a planned mock by id keeps its notes; moving it to another sitting takes that problem', async () => {
        const p = await api.upsertMock({
          status: 'planned',
          day: TODAY,
          notes: 'bring a timer',
        });
        const logged = await api.upsertMock({ id: p.id, status: 'done', scores: done });
        expect(logged.notes).toBe('bring a timer');
        const a = await startSitting(api, { problemSlug: 'two-sum', problemTitle: 'Two Sum' });
        const m = await api.upsertMock({ id: p.id, sittingId: a.sitting.id });
        expect(m.problemSlug).toBe('two-sum');
        await api.transitionTask(a.sitting.repTaskId, 'cancelled');
        advance(60_000);
        const b = await startSitting(api, {
          problemSlug: 'valid-anagram',
          problemTitle: 'Valid Anagram',
        });
        expect((await api.upsertMock({ id: p.id, sittingId: b.sitting.id })).problemSlug).toBe(
          'valid-anagram',
        );
      });

      it('an id that isn’t one of yours is Not found; delete is idempotent', async () => {
        await expect(api.upsertMock({ id: ulid(), scores: done })).rejects.toThrow(/Not found/);
        const m = await api.upsertMock({ scores: done });
        await api.deleteMock(m.id);
        await api.deleteMock(m.id);
        await api.deleteMock(ulid());
        expect(await api.listMocks()).toEqual([]);
        await expect(api.upsertMock({ id: m.id, scores: done })).rejects.toThrow(/Not found/);
        expect((await api.getCoachToday()).mock.doneCount).toBe(0);
        expect((await api.exportData()).mocks).toEqual([]);
      });

      it('a sitting named must be yours; its problem fills a slug left out', async () => {
        await expect(api.upsertMock({ scores: done, sittingId: ulid() })).rejects.toThrow(
          /Not found/,
        );
        const { sitting } = await startSitting(api, {
          problemSlug: 'two-sum',
          problemTitle: 'Two Sum',
        });
        const m = await api.upsertMock({ scores: done, sittingId: sitting.id });
        expect(m).toMatchObject({ sittingId: sitting.id, problemSlug: 'two-sum' });
        const own = await api.upsertMock({
          scores: done,
          sittingId: sitting.id,
          problemSlug: 'valid-anagram',
        });
        expect(own.problemSlug).toBe('valid-anagram');
      });

      it('newest day first; a past planned one this week waits to be logged; last week’s done one isn’t this week’s', async () => {
        const old = await api.upsertMock({
          day: addDays(TODAY, -7),
          scores: { code: 2, solve: 1 },
        });
        const missed = await api.upsertMock({ status: 'planned', day: addDays(TODAY, -1) });
        expect((await api.listMocks()).map((m) => m.id)).toEqual([missed.id, old.id]);
        expect((await api.getCoachToday()).mock).toMatchObject({
          thisWeek: 'planned',
          doneCount: 1,
          last: { id: old.id },
          upcoming: [],
          unlogged: [{ id: missed.id, day: addDays(TODAY, -1), status: 'planned' }],
          line: 'Mock planned yesterday, not logged yet',
        });
      });
    });

    describe('lc coach', () => {
      const TODAY = '2023-11-14'; // the suite's clock, in the user's zone
      // A finished sitting on `slug`: Start, one Submit (accepted or not), Done on its rep.
      async function finished(slug: string, accepted: boolean) {
        const { sitting } = await startSitting(api, { problemSlug: slug, problemTitle: slug });
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [
            accepted
              ? lcJudged('submit', 10, 'Accepted', LC_T0 + 600_000, 3, 3)
              : lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 600_000, 1, 3),
          ],
        });
        advance(20 * 60_000);
        await api.setTaskActual(sitting.repTaskId, 20);
        await api.transitionTask(sitting.repTaskId, 'done');
        return sitting;
      }

      it('an empty account: four slots with reasons, a floor, no queue, no records', async () => {
        const t = await api.getCoachToday();
        expect(t.day).toBe(TODAY);
        expect(t.slots.map((x) => x.kind)).toEqual(['new', 'new', 'stretch', 'stretch']);
        expect(t.slots[0]).toMatchObject({
          slug: 'contains-duplicate',
          status: 'open',
          capMin: 20, // an Easy, new
        });
        for (const x of t.slots) expect(x.reason).not.toBe('');
        expect(t.floor).toMatchObject({ slug: 'contains-duplicate', on: false, done: false });
        expect(t).toMatchObject({ mode: 'general', due: [], offPlan: [], unreviewed: [] });
        expect(await api.listProblemRecords()).toEqual([]);
      });

      it('a Start stores its slot’s cap; a reopen keeps it; off the plan the problem’s own kind; the card shows it', async () => {
        // On the plan: contains-duplicate, an Easy new slot (20).
        const slot = (await api.getCoachToday()).slots.find(
          (x) => x.slug === 'contains-duplicate',
        )!;
        expect(slot.capMin).toBe(20);
        const { sitting } = await startSitting(api, {
          problemSlug: 'contains-duplicate',
          problemTitle: 'Contains Duplicate',
        });
        expect(sitting.capMin).toBe(20);
        expect((await api.getSitting(sitting.id)).sitting.capMin).toBe(20);
        advance(SITTING_IDLE_MS + 1);
        const again = await api.lcSittingStart(
          sittingStart({ problemSlug: 'contains-duplicate', startedAt: clock }),
        );
        expect(again).toMatchObject({ resumed: true, sitting: { id: sitting.id, capMin: 20 } });
        await api.setTaskActual(sitting.repTaskId, 5);
        await api.transitionTask(sitting.repTaskId, 'done');
        // Off the plan, unseen: the new row by the Start's difficulty (a catalog problem by its own).
        const off = await api.lcSittingStart(
          sittingStart({ problemSlug: 'course-schedule', startedAt: clock }),
        );
        expect(off.sitting.capMin).toBe(45); // a catalog Medium, whatever the Start says
        const today = await api.getCoachToday();
        expect(today.slots.find((x) => x.slug === 'contains-duplicate')).toMatchObject({
          capMin: 20,
        });
        expect(today.offPlan.map((x) => x.slug)).toContain('course-schedule');
      });

      it('stats: first tries and re-solves, clean as the hit, per week and pattern; a bad range refused', async () => {
        expect(await api.getCoachStats()).toMatchObject({ attempts: 0, weeks: [], patterns: [] });
        await finished('two-sum', true);
        await finished('3sum', false);
        await api.logCoachAttempts([{ slug: 'two-sum', day: '2023-11-10', outcome: 'failed' }]);
        const s = await api.getCoachStats();
        expect(s).toMatchObject({
          from: null,
          to: TODAY,
          activeDays: 2,
          problems: 2,
          attempts: 3,
          firstTry: { hit: 0, of: 2 }, // two-sum's first try was the logged fail
          resolve: { hit: 1, of: 1 },
          untagged: 2,
          weeks: [{ week: '2023-W45' }, { week: '2023-W46' }],
        });
        expect(s.patterns.map((p) => p.pattern).sort()).toEqual(['arrays-hashing', 'two-pointers']);
        expect(await api.getCoachStats({ from: TODAY })).toMatchObject({
          attempts: 2,
          firstTry: { hit: 0, of: 1 },
          resolve: { hit: 1, of: 1 },
        });
        await expect(api.getCoachStats({ from: TODAY, to: '2023-11-01' })).rejects.toThrow(
          /not be after/,
        );
        await expect(api.getCoachStats({ from: 'soon' })).rejects.toThrow(/ISO date/);
      });

      it('the user’s day turns at dayStartHour in their zone', async () => {
        clock = Date.parse('2023-11-15T11:30:00Z'); // 03:30 in Los Angeles
        expect((await api.getCoachToday()).day).toBe('2023-11-14');
        clock = Date.parse('2023-11-15T12:30:00Z'); // 04:30
        expect((await api.getCoachToday()).day).toBe('2023-11-15');
        await expect(api.getCoachToday('soon')).rejects.toThrow(/YYYY-MM-DD/);
      });

      it('a sitting on a slot’s problem is in progress, then done; one on another problem is off the plan', async () => {
        const { sitting } = await startSitting(api, {
          problemSlug: 'contains-duplicate',
          problemTitle: 'Contains Duplicate',
        });
        expect((await api.getCoachToday()).slots[0]).toMatchObject({
          status: 'in-progress',
          sittingId: sitting.id,
        });
        await api.lcSittingEvents({
          sittingId: sitting.id,
          events: [lcJudged('submit', 10, 'Accepted', LC_T0 + 600_000, 3, 3)],
        });
        advance(20 * 60_000);
        await api.setTaskActual(sitting.repTaskId, 20);
        await api.transitionTask(sitting.repTaskId, 'done');
        const done = await api.getCoachToday();
        expect(done.slots[0]).toMatchObject({ status: 'done', outcome: 'clean' });
        const off = await finished('rotting-oranges', true);
        const after = await api.getCoachToday();
        expect(after.offPlan.map((x) => x.sittingId)).toEqual([off.id]);
        expect(after.slots.map((x) => x.slug)).toEqual(done.slots.map((x) => x.slug));
        expect(after.unreviewed.map((x) => x.slug).sort()).toEqual([
          'contains-duplicate',
          'rotting-oranges',
        ]);
        expect((await api.listProblemRecords()).map((r) => r.slug).sort()).toEqual([
          'contains-duplicate',
          'rotting-oranges',
        ]);
      });

      it('a cause set by patch survives a form save that doesn’t send it; null clears it', async () => {
        const s = await finished('two-sum', false);
        const patched = await api.patchSittingReview(s.id, { cause: 'boundary', help: 'solution' });
        expect(patched.review).toMatchObject({ cause: 'boundary', help: 'solution' });
        const form = {
          insight: 'hash map',
          help: 'solution' as const,
          mistakes: [],
          howItWent: null,
          tags: [],
          draftUsed: false,
        };
        expect((await api.setSittingReview(s.id, form)).review).toMatchObject({
          cause: 'boundary',
          insight: 'hash map',
        });
        expect(
          (await api.setSittingReview(s.id, { ...form, cause: null })).review,
        ).not.toHaveProperty('cause');
        // A save that doesn't send help keeps the peek (a mark_peeked landing while the form was open).
        const noHelp = { ...form, help: undefined };
        expect((await api.setSittingReview(s.id, noHelp)).review).toMatchObject({
          help: 'solution',
        });
        expect((await api.setSittingReview(s.id, { ...form, help: 'hint' })).review).toMatchObject({
          help: 'hint',
        });
        expect((await api.patchSittingReview(s.id, { test: true })).review).toMatchObject({
          test: true,
        });
        await expect(api.patchSittingReview(s.id, { cause: 'tired' as never })).rejects.toThrow(
          /cause/,
        );
        await expect(api.patchSittingReview(s.id, {})).rejects.toThrow(/cause, help or test/);
        await expect(api.patchSittingReview(ulid(), { cause: 'boundary' })).rejects.toThrow(
          /Not found/,
        );
        // A test sitting leaves the plan and the records.
        expect(await api.listProblemRecords()).toEqual([]);
      });

      it('slots swap, skip and restore; a refused change writes nothing', async () => {
        const t = await api.getCoachToday();
        const first = t.slots[0]!.slug;
        const swapped = await api.setCoachSlot({ slug: first, action: 'swap', toSlug: 'two-sum' });
        expect(swapped.slots[0]).toMatchObject({ slug: 'two-sum', swappedFrom: first });
        const again = await api.setCoachSlot({
          slug: 'two-sum',
          action: 'swap',
          toSlug: 'two-sum',
        });
        expect(again.slots).toEqual(swapped.slots); // a repeat is one change
        expect((await api.setCoachSlot({ slug: first, action: 'skip' })).slots[0]!.status).toBe(
          'skipped',
        );
        await expect(api.setCoachSlot({ slug: 'jump-game', action: 'skip' })).rejects.toThrow(
          /No slot/,
        );
        await expect(
          api.setCoachSlot({ slug: first, action: 'swap', toSlug: 'not-a-known-problem' }),
        ).rejects.toThrow(/Unknown problem/);
        await expect(
          api.setCoachSlot({ slug: first, action: 'swap', toSlug: t.slots[1]!.slug }),
        ).rejects.toThrow(/already/);
        expect((await api.getCoachToday()).slots[0]!.status).toBe('skipped');
        expect((await api.setCoachSlot({ slug: first, action: 'restore' })).slots).toEqual(t.slots);
        expect((await api.setCoachFloor(true)).floor?.on).toBe(true);
        expect((await api.exportData()).coachDays).toEqual([
          expect.objectContaining({ day: TODAY, floor: true, changes: [] }),
        ]);
      });

      it('the focus override holds from today; the same pattern again is one state; null clears it', async () => {
        const f = await api.setCoachFocus('graphs');
        expect(f).toMatchObject({ pattern: 'graphs', sinceDay: TODAY, source: 'override' });
        expect((await api.getCoachToday()).focus).toMatchObject({
          pattern: 'graphs',
          day: 1,
          source: 'override',
        });
        expect(await api.setCoachFocus('graphs')).toEqual(f);
        await expect(api.setCoachFocus('other' as never)).rejects.toThrow(/pattern/);
        expect(await api.setCoachFocus(null)).toBeNull();
        expect((await api.getCoachToday()).focus.source).toBe('engine');
        expect((await api.exportData()).coachFocus).toBeNull();
      });

      it('an override on a pattern with nothing unseen left is refused; one already holding there stays', async () => {
        const held = await api.setCoachFocus('tries');
        const tries = [
          'implement-trie-prefix-tree',
          'design-add-and-search-words-data-structure',
          'word-search-ii',
        ];
        await api.logCoachAttempts(
          tries.map((slug, i) => ({
            slug,
            outcome: 'clean' as const,
            day: addDays(TODAY, -3 + i),
          })),
        );
        expect(await api.setCoachFocus('tries')).toEqual(held); // still holding: no-op, never refused
        await api.setCoachFocus(null);
        await expect(api.setCoachFocus('tries')).rejects.toThrow(/Nothing unseen/);
        expect((await api.exportData()).coachFocus).toBeNull();
      });

      it('picking the same pattern again after the engine moved on re-stamps it from today', async () => {
        const today = TODAY;
        clock -= 3 * 86_400_000;
        expect(await api.setCoachFocus('graphs')).toMatchObject({ sinceDay: addDays(today, -3) });
        clock += 3 * 86_400_000;
        await api.logCoachAttempts(
          [-3, -2, -1].map((n) => ({
            slug: 'two-sum',
            outcome: 'clean' as const,
            day: addDays(today, n),
          })),
        );
        expect((await api.getCoachToday()).focus).toMatchObject({ source: 'engine' });
        expect(await api.setCoachFocus('graphs')).toMatchObject({
          pattern: 'graphs',
          sinceDay: today,
        });
        expect((await api.getCoachToday()).focus).toMatchObject({
          pattern: 'graphs',
          day: 1,
          source: 'override',
        });
      });

      it('manual attempts log, count, and delete idempotently; a bad list writes nothing', async () => {
        const [a] = await api.logCoachAttempts([
          { slug: 'counting-bits', outcome: 'clean', day: '2023-11-13' },
        ]);
        expect(a).toMatchObject({
          slug: 'counting-bits',
          day: '2023-11-13',
          source: 'manual',
          help: 'none',
        });
        const t = await api.getCoachToday();
        expect(t.momentum).toMatchObject({ activeDays: 1, lastActiveDay: '2023-11-13' });
        expect(t.next48h.map((q) => q.slug)).toEqual(['counting-bits']);
        const [p1] = await api.logCoachAttempts([
          { slug: 'happy-number', outcome: 'failed', help: 'solution' },
        ]);
        const [p2] = await api.logCoachAttempts([
          { slug: 'happy-number', outcome: 'failed', help: 'solution' },
        ]);
        expect(p2!.id).toBe(p1!.id); // a peek logged twice is one
        const pair = await api.logCoachAttempts([
          { slug: 'meeting-rooms-iii', outcome: 'failed', help: 'solution' },
          { slug: 'meeting-rooms-iii', outcome: 'failed', help: 'solution' },
        ]);
        expect(pair[1]!.id).toBe(pair[0]!.id); // …in one list too
        await api.deleteCoachAttempt(pair[0]!.id);
        expect(p1!.source).toBe('peek-seed');
        await expect(
          api.logCoachAttempts([
            { slug: 'two-sum', outcome: 'clean' },
            { slug: 'two-sum', outcome: 'great' as never },
          ]),
        ).rejects.toThrow(/outcome/);
        await expect(
          api.logCoachAttempts(
            Array.from({ length: 51 }, () => ({ slug: 'two-sum', outcome: 'clean' as const })),
          ),
        ).rejects.toThrow(/At most 50/);
        expect((await api.exportData()).coachAttempts.map((x) => x.id).sort()).toEqual(
          [a!.id, p1!.id].sort(),
        );
        await api.deleteCoachAttempt(a!.id);
        await api.deleteCoachAttempt(a!.id);
        await api.deleteCoachAttempt(ulid());
        expect((await api.listProblemRecords()).map((r) => r.slug)).toEqual(['happy-number']);
      });

      it('a history-only solve lights a record and marks it seen, and nothing else moves', async () => {
        const before = await api.getCoachToday();
        const [h] = await api.logCoachAttempts([
          { slug: 'contains-duplicate', outcome: 'solved', day: '2022-10-01', historical: true },
        ]);
        expect(h).toMatchObject({ historical: true, day: '2022-10-01', source: 'manual' });
        const [r] = await api.listProblemRecords();
        expect(r).toMatchObject({
          slug: 'contains-duplicate',
          schedule: null,
          historical: { tries: 1, firstDay: '2022-10-01', lastDay: '2022-10-01' },
          lists: ['neetcode150'],
        });
        expect(r!.tries).toEqual([
          expect.objectContaining({ historical: true, attemptIds: [h!.id] }),
        ]);
        const t = await api.getCoachToday();
        expect(t.slots[0]!.slug).toBe('valid-anagram'); // seen, so never offered as new
        expect(t).toMatchObject({ due: [], next48h: [], momentum: before.momentum });
        expect(await api.getCoachStats()).toMatchObject({ attempts: 0, problems: 0 });
        await expect(
          api.logCoachAttempts([{ slug: 'two-sum', outcome: 'solved', day: '2023-09-01' }]),
        ).rejects.toThrow(/last 60 days/);
        await expect(
          api.logCoachAttempts([
            { slug: 'two-sum', outcome: 'solved', day: '2013-11-01', historical: true },
          ]),
        ).rejects.toThrow(/last 10 years/);
        await expect(
          api.logCoachAttempts([
            { slug: 'two-sum', outcome: 'solved', day: TODAY, historical: true },
          ]),
        ).rejects.toThrow(/dated before today/);
        const [y] = await api.logCoachAttempts([
          { slug: 'two-sum', outcome: 'solved', historical: true },
        ]);
        expect(y!.day).toBe('2023-11-13'); // no day: yesterday, so it reads as seen before today's plan
        expect((await api.getCoachToday()).slots.map((x) => x.slug)).not.toContain('two-sum');
        await api.deleteCoachAttempt(y!.id);
        await api.deleteCoachAttempt(h!.id);
        expect(await api.listProblemRecords()).toEqual([]);
        expect((await api.getCoachToday()).slots[0]!.slug).toBe('contains-duplicate');
      });

      it('a history-only solve on a problem with a sitting leaves its live outcome and schedule alone', async () => {
        await finished('two-sum', true);
        await api.logCoachAttempts([
          { slug: 'two-sum', outcome: 'failed', historical: true, minutes: 50, note: 'long ago' },
        ]);
        const [r] = await api.listProblemRecords();
        expect(r).toMatchObject({ lastOutcome: 'clean', attempts: 1, historical: { tries: 1 } });
        expect(r!.schedule).toMatchObject({ track: 'clean', step: 0 });
        expect(r!.tries.map((x) => [x.outcome, x.historical])).toEqual([
          ['failed', true],
          ['clean', false],
        ]);
        expect(r!.tries[0]).toMatchObject({ minutes: 50, note: 'long ago' });
        expect(r!.tries[1]!.minutes).toEqual(expect.any(Number));
      });

      it('LeetCode Premium is on by default and round-trips', async () => {
        expect((await api.getSettings()).leetcodePremium).toBe(true);
        expect((await api.updateSettings({ leetcodePremium: false })).leetcodePremium).toBe(false);
        expect((await api.getSettings()).leetcodePremium).toBe(false);
      });

      it('stats carry the Patterns tab’s detail: submits a try, run first, traced, weekly first tries', async () => {
        // valid-palindrome: a trace comment, ran, a wrong submit, then an accept. 3sum: no trace, accepted at once.
        const traced = ['"""', 's = "aba"', 'l=0 r=2: a == a', 'l=1 r=1 -> done', '"""'].join('\n');
        for (const [slug, events] of [
          [
            'valid-palindrome',
            [
              lcSnap(traced, LC_T0 + 1000),
              lcJudged('run', 10, 'Accepted', LC_T0 + 2000, 3, 3),
              lcJudged('submit', 11, 'Wrong Answer', LC_T0 + 3000, 1, 3),
              lcJudged('submit', 10, 'Accepted', LC_T0 + 4000, 3, 3),
            ],
          ],
          [
            '3sum',
            [
              lcSnap('class Solution:\n    pass', LC_T0 + 1000),
              lcJudged('submit', 10, 'Accepted', LC_T0 + 2000, 3, 3),
            ],
          ],
        ] as const) {
          const { sitting } = await startSitting(api, { problemSlug: slug, problemTitle: slug });
          await api.lcSittingEvents({ sittingId: sitting.id, events: [...events] });
          advance(20 * 60_000);
          await api.setTaskActual(sitting.repTaskId, 20);
          await api.transitionTask(sitting.repTaskId, 'done');
        }
        const stats = await api.getCoachStats();
        expect(stats.patterns.find((p) => p.pattern === 'two-pointers')).toMatchObject({
          problems: 2,
          attempts: 2,
          firstTry: { hit: 1, of: 2 },
          submitsPerTry: 1.5,
          runBeforeSubmit: { hit: 1, of: 2 },
          traced: { hit: 1, of: 2 },
          weeks: [{ week: '2023-W46', firstTry: { hit: 1, of: 2 } }],
        });
        // One miss in two shrinks to (1+1)/(2+2) = 0.5, an untried pattern's score: the roadmap order breaks the tie.
        expect(stats.ranking.slice(0, 2)).toEqual(['arrays-hashing', 'two-pointers']);
        expect(stats.ranking).toHaveLength(18);
      });
    });

    describe('flux week note', () => {
      const week = (over: Partial<RecordFluxSetInput> = {}) =>
        fluxSet({ day: dayKeyInZone(clock, USER_TIME_ZONE, 4), completedAt: clock, ...over }); // the user's day, as the Lambda reads it

      it('is null under two sets this week, then a line within the cap naming the exercise, cached until a set changes', async () => {
        expect(await api.getFluxWeekNote()).toBeNull();
        await api.recordFluxSet(week({ completedAt: clock - 2000 }));
        expect(await api.getFluxWeekNote()).toBeNull();
        const second = await api.recordFluxSet(week({ completedAt: clock - 1000 }));
        const note = await api.getFluxWeekNote();
        expect(note).not.toBeNull();
        expect(note!.weekStart).toBe(fluxWeekStart(dayKeyInZone(clock, USER_TIME_ZONE, 4)));
        expect(note!.text.length).toBeLessThanOrEqual(140);
        expect(note!.text).toContain('rotation');
        expect(await api.getFluxWeekNote()).toEqual(note); // the same note until a set is saved or deleted
        const third = await api.recordFluxSet(
          week({
            exerciseId: 'chin-tuck',
            kind: 'holdAtTarget',
            avgPeakDeg: null,
            count: 6,
            planned: 6,
          }),
        );
        const next = await api.getFluxWeekNote();
        expect(next!.text).toContain('chin tuck');
        expect(next!.text).not.toBe(note!.text);
        await api.deleteFluxSet(third.id);
        expect((await api.getFluxWeekNote())!.text).toBe(note!.text);
        await api.deleteFluxSet(second.id);
        expect(await api.getFluxWeekNote()).toBeNull(); // one set this week again
      });
    });
  });
}
