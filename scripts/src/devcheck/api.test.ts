import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  CATEGORY_VIA,
  COACH_ATTEMPT_VIA,
  COACH_FOCUS_VIA,
  DEV_AI_PICK_NOTICE,
  FINANCE_BUCKET_VIA,
  FINANCE_LINK_VIA,
  FINANCE_MARK_VIA,
  FINANCE_SPLIT_VIA,
  FINANCE_RULE_VIA,
  MCP_CATEGORY_VIA,
  MOCK_VIA,
  UI_MOCK_VIA,
  PLACE_TOKEN_VIA,
  HABIT_VIA,
  LOG_VIA,
  STORY_VIA,
  UI_LOG_VIA,
  PLACE_VIA,
  MCP_SERIES_VIA,
  PUSH_SUB_VIA,
  REMINDER_TOGGLES_VIA,
  FUEL_TIME_DEFAULTS,
  HABIT_PACE_DEFAULTS,
  remindersFlipped,
  SCOPED_TOKEN_VIA,
  CAPTURE_VIA,
  SERIES_VIA,
  UI_CATEGORY_VIA,
  UI_PLACE_VIA,
  UI_PUSH_SUB_VIA,
  UI_SCOPED_TOKEN_VIA,
  UI_SERIES_VIA,
  harnessPushEndpoint,
  harnessPushId,
  isHarnessPushId,
  BLANK_CHECKIN,
  createApiClient,
  financeRowOf,
  isGone,
  ledgerKind,
  type FetchLike,
} from './api';
import { DEV_ORIGIN } from './config';
import { orphanIntents, type Ledger, type LedgerEntry } from './ledger';

function memLedger(): Ledger & { entries: Omit<LedgerEntry, 't'>[] } {
  const entries: Omit<LedgerEntry, 't'>[] = [];
  return {
    entries,
    append: (x) => void entries.push(x),
    read: () => entries.map((x) => ({ t: '', ...x })),
    has: (id) => entries.some((x) => x.op === 'created' && x.id === id),
  };
}

const reply = (status: number, body: unknown) => ({
  status,
  text: async () => JSON.stringify(body),
});

describe('createApiClient', () => {
  it('posts {args} to the dev origin with the bearer token in the BFF header', async () => {
    const fetch = vi.fn<FetchLike>(async () => reply(200, []));
    const api = createApiClient({ fetch, token: () => 'tok', ledger: memLedger(), run: 'r1' });
    await api.reads.getTask('t1');
    expect(fetch).toHaveBeenCalledWith(`${DEV_ORIGIN}/api/getTask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aperture-authorization': 'Bearer tok' },
      body: '{"args":["t1"]}',
    });
  });

  it('hands every answer to onAnswer, a refusal the caller swallows too (the sitting budget, budget.ts)', async () => {
    const seen: [string, number, string][] = [];
    const body = { error: 'Too many sittings started today.' };
    const fetch = vi.fn<FetchLike>(async (url) =>
      url.endsWith('/getTask') ? reply(200, null) : reply(400, body),
    );
    const api = createApiClient({
      fetch,
      token: () => 't',
      ledger: memLedger(),
      run: 'r1',
      onAnswer: (...a) => seen.push(a),
    });
    await api.reads.getTask('t1');
    await api.reads.getSettings().catch(() => undefined); // swallowed: onAnswer still saw it
    expect(seen).toEqual([
      ['getTask', 200, 'null'],
      ['getSettings', 400, JSON.stringify(body)],
    ]);
  });

  // Both runners hand the pipeline's onAnswer on to the client: without it a swallowed refusal reads as a failure.
  it.each(['run.ts', 'local/run-local.ts'])('%s passes onAnswer to createApiClient', (f) => {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    expect(src).toMatch(
      /makeApi: \(token, fresh, onAnswer\) =>\s+createApiClient\(\{[^}]*\bonAnswer\b[^}]*\}\)/,
    );
  });

  it('awaits fresh before reading the bearer, once a request however often it retries', async () => {
    let tok = 'a';
    const fresh = vi.fn(async () => {
      tok = 'b';
    });
    let n = 0;
    const fetch = vi.fn<FetchLike>(async () => (++n < 2 ? reply(429, {}) : reply(200, null)));
    const api = createApiClient({
      fetch,
      token: () => tok,
      fresh,
      ledger: memLedger(),
      run: 'r1',
      sleep: async () => undefined,
    });
    await api.reads.getTask('t1');
    expect(fetch.mock.calls.map((c) => c[1].headers['x-aperture-authorization'])).toEqual([
      'Bearer b',
      'Bearer b',
    ]);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('Fuel: writes ledger what `created` names, kind-prefixed; a delete or clear names a recorded id', async () => {
    const ledger = memLedger();
    const answers: Record<string, unknown> = {
      logFood: { view: { day: '2026-01-05' }, created: ['E1'], warnings: [] },
      importFuel: {
        created: { foods: ['F1'], targets: [], entries: [{ day: '2026-01-06', id: 'E2' }] },
      },
      setFoodDay: { view: { day: '2026-01-05' }, created: [], warnings: [] },
      deleteFoodEntry: { view: { day: '2026-01-05' }, created: [], warnings: [] },
    };
    const fetch = vi.fn<FetchLike>(async (url) =>
      reply(200, answers[url.split('/').pop()!] ?? null),
    );
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    await api.writes.logFood({ day: '2026-01-05', items: [{ name: 'x', cal: 1 }] });
    await api.writes.importFuel({ days: [{ day: '2026-01-07', partial: true, note: '' }] });
    await api.writes.importFuel({ dryRun: true, foods: [] }); // records nothing
    const made = ledger.entries.filter((e) => e.op === 'created').map((e) => e.id);
    expect(made).toEqual([
      'fuel-entry:2026-01-05:E1',
      'fuel-meta:r1:2026-01-07', // before the call: a seed's day flags have no id
      'fuel-food:F1',
      'fuel-entry:2026-01-06:E2',
    ]);
    await api.writes.deleteFoodEntry('fuel-entry:2026-01-05:E1');
    expect(JSON.parse(fetch.mock.lastCall![1].body as string)).toEqual({
      args: ['2026-01-05', 'E1'],
    });
    await expect(api.writes.deleteFoodEntry('fuel-entry:2026-01-05:THEIRS')).rejects.toThrow(
      /ledger never recorded/,
    );
    await expect(api.writes.deleteFood('fuel-entry:2026-01-05:E1')).rejects.toThrow(
      /ledger never recorded/,
    ); // an entry's id is no food
    await api.writes.clearFuelDay('fuel-meta:r1:2026-01-07');
    expect(JSON.parse(fetch.mock.lastCall![1].body as string).args[0]).toBe('2026-01-07');
    await api.writes.stepsRaw('aph_x', { date: '2026-01-08', steps: 5 });
    expect(ledger.entries.at(-1)).toMatchObject({ op: 'created', id: 'fuel-meta:r1:2026-01-08' });
    // A date that isn't a calendar day is refused before any write; ledgered, cleanup could never read it back.
    const before = ledger.entries.length;
    for (const date of ['2026-13-40', '2026-02-30', '2026-1-5'])
      await api.writes.stepsRaw('aph_x', { date, steps: 5 });
    expect(ledger.entries.slice(before).filter((e) => e.op === 'created')).toEqual([]);
  });

  it('Fuel: an id made again after its delete is recorded again, once while it is pending', async () => {
    const ledger = memLedger();
    const answer = { created: { foods: [], targets: ['T1'], entries: [] } };
    const fetch = vi.fn<FetchLike>(async (url) =>
      reply(200, url.endsWith('/importFuel') ? answer : null),
    );
    const api = (run: string) => createApiClient({ fetch, token: () => 't', ledger, run });
    const made = () =>
      ledger.entries.filter((e) => e.op === 'created').map((e) => `${e.run} ${e.id}`);
    await api('r1').writes.importFuel({ targets: [] });
    await api('r1').writes.importFuel({ targets: [] });
    expect(made()).toEqual(['r1 fuel-targets:T1']);
    expect(orphanIntents(ledger.read())).toEqual([]); // the second answer made nothing new: no open intent
    ledger.append({ run: 'r1', op: 'deleted', id: 'fuel-targets:T1' });
    await api('r2').writes.importFuel({ targets: [] });
    expect(made()).toEqual(['r1 fuel-targets:T1', 'r2 fuel-targets:T1']);
  });

  it('Fuel body: a day is recorded before its write, an activity from `created`; cleanup names recorded ids', async () => {
    const ledger = memLedger();
    const view = { view: { day: '2026-01-05' }, created: [], warnings: [] };
    const answers: Record<string, unknown> = {
      setCheckin: view,
      setWeighIn: { ...view, replaced: null, weights: {} },
      logActivity: { ...view, created: ['A1'] },
      deleteActivity: view,
    };
    const fetch = vi.fn<FetchLike>(async (url) =>
      reply(200, answers[url.split('/').pop()!] ?? null),
    );
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    await api.writes.setCheckin('2026-01-05', { energy: 3 });
    await api.writes.setWeighIn('2026-01-05', { kg: 74 }); // the same day: recorded once
    await api.writes.logActivity({ day: '2026-01-05', kind: 'walk', minutes: 30 });
    expect(ledger.entries.filter((e) => e.op === 'created').map((e) => e.id)).toEqual([
      'fuel-body:r1:2026-01-05',
      'fuel-activity:2026-01-05:A1',
    ]);
    // A browser's taps write a day the client never sends: the scenario records it and keeps the id.
    expect(api.writes.recordFuelBody('2026-01-05')).toBe('fuel-body:r1:2026-01-05');
    expect(ledger.entries.filter((e) => e.op === 'created')).toHaveLength(2);
    await api.writes.deleteActivity('fuel-activity:2026-01-05:A1');
    expect(JSON.parse(fetch.mock.lastCall![1].body as string)).toEqual({
      args: ['2026-01-05', 'A1'],
    });
    await expect(api.writes.deleteActivity('fuel-activity:2026-01-05:THEIRS')).rejects.toThrow(
      /ledger never recorded/,
    );
    await expect(api.writes.clearFuelBody('fuel-body:r1:2026-01-09')).rejects.toThrow(
      /ledger never recorded/,
    );
    const calls = fetch.mock.calls.length;
    await api.writes.clearFuelBody('fuel-body:r1:2026-01-05');
    expect(
      fetch.mock.calls
        .slice(calls)
        .map((c) => [c[0].split('/').pop(), JSON.parse(c[1].body as string).args]),
    ).toEqual([
      ['setCheckin', ['2026-01-05', BLANK_CHECKIN]],
      ['setWeighIn', ['2026-01-05', null]],
    ]);
  });

  it('Fuel body: a client-minted activity id is recorded before the call; edits and reads send their args', async () => {
    const ledger = memLedger();
    const view = { view: { day: '2026-01-05' }, created: [], warnings: [] };
    const fetch = vi.fn<FetchLike>(async (url) => {
      const m = url.split('/').pop()!;
      if (m === 'logActivity') return reply(503, { error: 'lost' }); // the answer never arrives
      return reply(200, m === 'listWeights' ? { points: [] } : view);
    });
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    await expect(
      api.writes.logActivity({ id: 'A1', day: '2026-01-05', kind: 'walk', minutes: 30 }),
    ).rejects.toThrow();
    expect(ledger.entries.filter((e) => e.op === 'created').map((e) => e.id)).toEqual([
      'fuel-activity:2026-01-05:A1',
    ]);
    const args = () => JSON.parse(fetch.mock.lastCall![1].body as string).args as unknown[];
    await api.writes.updateActivity('fuel-activity:2026-01-05:A1', { minutes: 45 });
    expect([fetch.mock.lastCall![0].split('/').pop(), args()]).toEqual([
      'updateActivity',
      ['2026-01-05', 'A1', { minutes: 45 }],
    ]);
    await api.reads.listWeights('2026-01-01', '2026-01-09');
    expect([fetch.mock.lastCall![0].split('/').pop(), args()]).toEqual([
      'listWeights',
      [{ from: '2026-01-01', to: '2026-01-09' }],
    ]);
  });

  it('exposes exactly the declared reads and writes', () => {
    const api = createApiClient({
      fetch: vi.fn(),
      token: () => '',
      ledger: memLedger(),
      run: 'r1',
    });
    expect(Object.keys(api.reads).sort()).toEqual([
      'draftSittingReview',
      'exportLogEntries',
      'foodsMissingAllergens',
      'getAttachmentDownloadUrl',
      'getBodySummary',
      'getCalibration',
      'getCatalogStatus',
      'getCoachDay',
      'getCoachFocusRow',
      'getCoachStats',
      'getCoachToday',
      'getDay',
      'getFinanceOverview',
      'getFinanceTransaction',
      'getFluxSet',
      'getFluxWeekNote',
      'getFuelDay',
      'getNutritionProfile',
      'getNutritionTargets',
      'getPlaceTokenStatus',
      'getPushStatus',
      'getSettings',
      'getSitting',
      'getTask',
      'legacyWriteProbe',
      'listAllScopedTokens',
      'listAttachments',
      'listBacklog',
      'listCategories',
      'listCoachAttempts',
      'listCoachVoids',
      'listFinanceRules',
      'listFinanceTransactions',
      'listFluxSets',
      'listFuelDays',
      'listHabitChecks',
      'listHabits',
      'listLogEntries',
      'listLogRange',
      'listMocks',
      'listPlaceTasks',
      'listPlaces',
      'listPlansForDay',
      'listProblemRecords',
      'listRolls',
      'listRunningSessions',
      'listScopedTokens',
      'listSeries',
      'listSessionsForDay',
      'listSittingReplay',
      'listSittings',
      'listStories',
      'listTasks',
      'listUsuals',
      'listWeights',
      'parseTask',
      'placeDigestRaw',
      'probePresigned',
      'searchFoods',
    ]);
    expect(Object.keys(api.writes).sort()).toEqual([
      'archiveHabit',
      'archiveRoll',
      'backfillTasks',
      'blankFuelProfile',
      'captureRaw',
      'checkHabit',
      'clearCoachFloor',
      'clearCoachFocus',
      'clearFuelBody',
      'clearFuelDay',
      'createAttachment',
      'createLogEntry',
      'createSeries',
      'createSeriesExpectingRefusal',
      'createStory',
      'createTask',
      'createTaskExpectingRefusal',
      'deleteActivity',
      'deleteAttachment',
      'deleteCategory',
      'deleteCoachAttempt',
      'deleteFinanceRule',
      'deleteFluxSet',
      'deleteFood',
      'deleteFoodEntry',
      'deleteLogEntry',
      'deleteMock',
      'deleteNutritionTargets',
      'deleteOccurrence',
      'deletePlace',
      'deleteSeries',
      'deleteSitting',
      'deleteStory',
      'deleteTask',
      'editSeries',
      'finishTask',
      'importFuel',
      'lcSittingEvents',
      'lcSittingEventsToUnknown',
      'lcSittingStart',
      'linkFinanceRefund',
      'linkLeetcodeRoll',
      'logActivity',
      'logCoachAttempts',
      'logFood',
      'mintScopedToken',
      'patchSittingReview',
      'recordCoachPickFocus',
      'recordFinanceBucket',
      'recordFinanceLink',
      'recordFinanceMark',
      'recordFinanceRule',
      'recordFinanceRuleIntent',
      'recordFinanceSplit',
      'recordFluxSet',
      'recordFuelBody',
      'recordFuelDay',
      'recordFuelProfile',
      'recordPlaceTokenMint',
      'recordReminderToggles',
      'refuseFinanceBucket',
      'refuseFinanceRefundParts',
      'refuseFinanceSplit',
      'removeHarnessStray',
      'removePlan',
      'removeSitting',
      'reopenSitting',
      'restoreCoachSlot',
      'restoreReminderToggles',
      'revokePlaceToken',
      'revokeScopedToken',
      'rotatePlaceToken',
      'rpcRaw',
      'sendTestPush',
      'setCategoryArea',
      'setCheckin',
      'setCoachFloor',
      'setCoachFocus',
      'setDayCapacity',
      'setDayIntent',
      'setFoodDay',
      'setLogEntryPrivate',
      'setNutritionProfile',
      'setNutritionTargets',
      'setReminderSettings',
      'setRollActive',
      'setSittingPrepTarget',
      'setSittingReview',
      'setSittingReviewToUnknown',
      'setTaskActual',
      'setTaskDue',
      'setTaskEstimate',
      'setWeighIn',
      'startCatalogImport',
      'startCoachPick',
      'startSession',
      'stepsRaw',
      'stopSession',
      'subscribeHarnessPush',
      'subscribePush',
      'subscribePushExpectingRefusal',
      'transitionTask',
      'uncheckHabit',
      'unlinkFinanceRefund',
      'unmarkFinancePeriodStart',
      'unsetFinanceBucket',
      'unsetFinanceSplit',
      'unsubscribePush',
      'updateActivity',
      'updateFoodEntry',
      'updateLogEntry',
      'updateSettings',
      'updateStory',
      'upsertCategory',
      'upsertFinanceRule',
      'upsertFood',
      'upsertHabit',
      'upsertPlace',
      'upsertPlan',
      'upsertRoll',
    ]);
  });

  it('a refusal probe records its entry before the call and returns the refusal, or null if it took', async () => {
    const ledger = memLedger();
    const seen: number[] = [];
    const fetch = vi.fn<FetchLike>(async () => {
      seen.push(ledger.entries.length); // the entry is there when the request goes out
      return reply(400, { error: 'A split needs at least two parts' });
    });
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    const part = { bucket: 'budget', cents: 100, period: null };
    expect(await api.writes.refuseFinanceSplit('tx1', [part])).toMatch(/at least two parts/);
    expect(await api.writes.refuseFinanceBucket('tx1', 'budget')).not.toBeNull();
    expect(await api.writes.refuseFinanceRefundParts('tx2', [])).not.toBeNull();
    expect(seen.every((n) => n > 0)).toBe(true);
    expect(ledger.entries.map((e) => e.id)).toEqual([
      'finance-split:r1:tx1',
      'finance-bucket:r1:tx1',
      'finance-link:r1:tx2',
    ]);
    const took = createApiClient({
      fetch: vi.fn<FetchLike>(async () => reply(200, {})),
      token: () => 't',
      ledger: memLedger(),
      run: 'r1',
    });
    expect(await took.writes.refuseFinanceSplit('tx1', [part, part])).toBeNull();
  });

  it('records a Flux set as created before the call, and deletes only a recorded Flux set', async () => {
    const fetch = vi.fn<FetchLike>(async () => reply(200, { id: 'F1' }));
    const ledger = memLedger();
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    await api.writes.recordFluxSet({
      id: 'F1',
      day: '2026-10-21',
      exerciseId: 'chin-tuck',
      kind: 'holdAtTarget',
      side: null,
      condition: null,
      count: 10,
      avgPeakDeg: null,
      avgErrorDeg: null,
      rom: { pitch: 1, yaw: 1, roll: 1 },
      calibrated: true,
      delegate: 'CPU',
      durationSec: 60,
      completedAt: 1,
      repTaskId: null,
      stoppedEarly: false,
      planned: 10,
    });
    expect(ledger.entries).toEqual([
      { run: 'r1', op: 'created', id: 'F1', via: 'api:recordFluxSet', title: 'flux chin-tuck' },
    ]);
    await expect(api.writes.deleteFluxSet('not-mine')).rejects.toThrow(/LEDGER_GUARD/);
    await expect(api.writes.deleteTask('F1')).rejects.toThrow(/LEDGER_GUARD/); // a set isn't a task
    await api.writes.deleteFluxSet('F1');
    expect(fetch).toHaveBeenLastCalledWith(
      `${DEV_ORIGIN}/api/deleteFluxSet`,
      expect.objectContaining({ body: '{"args":["F1"]}' }),
    );
  });

  describe('the coach’s AI pick (lc-coach-ai)', () => {
    it('keeps the notice copy equal to shared’s AI_PICK_NOTICE', () => {
      const src = readFileSync(
        new URL('../../../packages/shared/src/coach.ts', import.meta.url),
        'utf8',
      );
      expect(src).toContain(`export const AI_PICK_NOTICE = '${DEV_AI_PICK_NOTICE}';`);
    });

    it('records the run’s focus before startCoachPick (an ok pick may move it), once a run', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => {
        expect(ledger.entries.map((x) => x.op)).toEqual(['created']); // durable before the request
        return reply(200, { day: '2026-11-17', slots: [] });
      });
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await api.writes.startCoachPick();
      api.writes.recordCoachPickFocus(); // the app's own start, recorded by the step: still one entry
      await api.writes.startCoachPick();
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: 'coach-focus:r1',
          via: COACH_FOCUS_VIA,
          title: 'ai pick focus',
        },
      ]);
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/startCoachPick`,
        expect.objectContaining({ body: '{"args":[]}' }),
      );
    });

    it('records nothing for a start with the setting off', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, { day: '2026-11-17', slots: [] }));
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await api.writes.startCoachPick({ off: true });
      expect(ledger.entries).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('a mock is the `mock` kind from either way it was made; deleteMock touches only one', async () => {
      const ledger = memLedger();
      ledger.append({ run: 'r0', op: 'created', id: 'M1', via: MOCK_VIA });
      ledger.append({ run: 'r0', op: 'created', id: 'M2', via: UI_MOCK_VIA });
      ledger.append({ run: 'r0', op: 'created', id: 'A1', via: COACH_ATTEMPT_VIA });
      expect(ledgerKind(ledger.read(), 'M1')).toBe('mock');
      expect(ledgerKind(ledger.read(), 'M2')).toBe('mock');
      const fetch = vi.fn<FetchLike>(async () => reply(200, null));
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await api.writes.deleteMock('M2');
      await expect(api.writes.deleteMock('A1')).rejects.toThrow(/never recorded it as a mock/);
      await expect(api.writes.deleteMock('M9')).rejects.toThrow(/never recorded it as a mock/);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ args: ['M2'] });
    });

    it('logs attempts with an intent, then each id from the answer; a 4xx is a refusal', async () => {
      const ledger = memLedger();
      let status = 200;
      const fetch = vi.fn<FetchLike>(async () =>
        status === 200
          ? reply(200, [
              { id: 'A1', slug: 'two-sum', day: '2026-11-10', outcome: 'clean', help: 'none' },
              { id: 'A2', slug: '3sum', day: '2026-11-11', outcome: 'failed', help: 'none' },
            ])
          : reply(status, { error: 'outcome must be one of …' }),
      );
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await api.writes.logCoachAttempts([
        { slug: 'two-sum', day: '2026-11-10', outcome: 'clean' },
        { slug: '3sum', day: '2026-11-11', outcome: 'failed' },
      ]);
      const title = 'log two-sum,3sum';
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'intent', via: COACH_ATTEMPT_VIA, title },
        { run: 'r1', op: 'created', id: 'A1', via: COACH_ATTEMPT_VIA, title },
        { run: 'r1', op: 'created', id: 'A2', via: COACH_ATTEMPT_VIA, title },
      ]);
      expect(ledgerKind(ledger.read(), 'A2')).toBe('coachAttempt');
      status = 400;
      await expect(
        api.writes.logCoachAttempts([{ slug: 'two-sum', outcome: 'clean' }]),
      ).rejects.toThrow(/HTTP 400/);
      expect(ledger.entries.slice(-2).map((e) => e.op)).toEqual(['intent', 'refused']);
    });

    it('reads one day’s stored row from the export', async () => {
      const fetch = vi.fn<FetchLike>(async () =>
        reply(200, { coachDays: [{ id: '2026-11-17', day: '2026-11-17', floor: false }] }),
      );
      const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
      expect((await api.reads.getCoachDay('2026-11-17'))?.day).toBe('2026-11-17');
      expect(await api.reads.getCoachDay('2026-11-16')).toBeNull();
    });
  });

  it('reads the legacy void states from the export; an export without them reads empty (coach-fixes)', async () => {
    let body: unknown = {
      coachVoids: [{ id: '2026-11-01#two-sum', day: '2026-11-01', slug: 'two-sum', void: false }],
    };
    const fetch = vi.fn<FetchLike>(async () => reply(200, body));
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
    expect((await api.reads.listCoachVoids()).map((v) => v.id)).toEqual(['2026-11-01#two-sum']);
    body = {};
    expect(await api.reads.listCoachVoids()).toEqual([]);
    expect(fetch).toHaveBeenLastCalledWith(
      `${DEV_ORIGIN}/api/exportData`,
      expect.objectContaining({ body: '{"args":[]}' }),
    );
  });

  it('records intent before the create and created after, with the server id', async () => {
    const ledger = memLedger();
    const fetch = vi.fn<FetchLike>(async () => {
      expect(ledger.entries.map((x) => x.op)).toEqual(['intent']); // intent is durable before the request
      return reply(200, { id: 'srv-1', title: 'x' });
    });
    const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
    await api.writes.createTask({ title: 'x' });
    expect(ledger.entries).toEqual([
      { run: 'r1', op: 'intent', via: 'api:createTask', title: 'x' },
      { run: 'r1', op: 'created', id: 'srv-1', via: 'api:createTask', title: 'x' },
    ]);
  });

  it('refuses to delete an id the ledger never recorded — without a request', async () => {
    const fetch = vi.fn<FetchLike>();
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
    await expect(api.writes.deleteTask('someone-elses')).rejects.toThrow(/LEDGER_GUARD/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses setTaskActual on an id the ledger never recorded — without a request', async () => {
    const fetch = vi.fn<FetchLike>();
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
    await expect(api.writes.setTaskActual('someone-elses', 10, 'x')).rejects.toThrow(
      /LEDGER_GUARD/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses setTaskEstimate on an id the ledger never recorded — without a request', async () => {
    const fetch = vi.fn<FetchLike>();
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
    await expect(api.writes.setTaskEstimate('someone-elses', null, null)).rejects.toThrow(
      /LEDGER_GUARD/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('deletes a recorded id', async () => {
    const ledger = memLedger();
    ledger.append({ run: 'r0', op: 'created', id: 'mine' });
    const fetch = vi.fn<FetchLike>(async () => reply(200, null));
    await createApiClient({ fetch, token: () => 't', ledger, run: 'r1' }).writes.deleteTask('mine');
    expect(fetch).toHaveBeenCalledWith(
      `${DEV_ORIGIN}/api/deleteTask`,
      expect.objectContaining({ body: '{"args":["mine"]}' }),
    );
  });

  describe('attachments', () => {
    const PUT_URL =
      'https://aperturedata-dev-files8e6940b8-abc.s3.us-west-1.amazonaws.com/u/s/T1/A1?X-Amz-Signature=x';
    const ATT = {
      id: 'A1',
      taskId: 'T1',
      s3Key: 'u/s/T1/A1',
      contentType: 'text/plain',
      status: 'pending',
    };
    const mine = () => {
      const ledger = memLedger();
      ledger.append({ run: 'r0', op: 'created', id: 'T1' });
      return ledger;
    };
    const s3Fake = (uploadUrl = PUT_URL) =>
      vi.fn<FetchLike>(async (url) => {
        if (url.endsWith('/api/createAttachmentUploadUrl'))
          return reply(200, { attachment: ATT, uploadUrl });
        if (url.endsWith('/api/confirmAttachment')) return reply(200, { ...ATT, status: 'ready' });
        return reply(200, null);
      });

    it('mints, PUTs the bytes to the presigned URL with the signed type, then confirms', async () => {
      const fetch = s3Fake();
      const api = createApiClient({ fetch, token: () => 't', ledger: mine(), run: 'r1' });
      const a = await api.writes.createAttachment('T1', {
        filename: 'a.txt',
        contentType: 'text/plain',
        text: 'hello',
      });
      expect(a.status).toBe('ready');
      const [mint, put, confirm] = fetch.mock.calls;
      expect(JSON.parse(mint![1].body as string).args[0]).toEqual({
        taskId: 'T1',
        filename: 'a.txt',
        contentType: 'text/plain',
        size: 5,
      });
      expect(put![0]).toBe(PUT_URL);
      expect(put![1]).toMatchObject({
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        redirect: 'error',
      });
      expect(new TextDecoder().decode(put![1].body as Uint8Array)).toBe('hello');
      expect(confirm![0]).toBe(`${DEV_ORIGIN}/api/confirmAttachment`);
    });

    it('leaves an upload pending when asked (no confirm)', async () => {
      const fetch = s3Fake();
      const api = createApiClient({ fetch, token: () => 't', ledger: mine(), run: 'r1' });
      const a = await api.writes.createAttachment('T1', {
        filename: 'c.txt',
        contentType: 'text/plain',
        text: 'c',
        confirm: false,
      });
      expect(a.status).toBe('pending');
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('refuses an unledgered task, and an upload URL off the dev Files bucket, before any PUT', async () => {
      const fetch = s3Fake(
        'https://aperturedata-prod-files1-abc.s3.us-west-1.amazonaws.com/u/x?X-Amz-Signature=x',
      );
      const api = createApiClient({ fetch, token: () => 't', ledger: mine(), run: 'r1' });
      const file = { filename: 'a.txt', contentType: 'text/plain', text: 'a' };
      await expect(api.writes.createAttachment('not-mine', file)).rejects.toThrow(/LEDGER_GUARD/);
      expect(fetch).not.toHaveBeenCalled();
      await expect(api.writes.createAttachment('T1', file)).rejects.toThrow(/dev Files bucket/);
      expect(fetch).toHaveBeenCalledTimes(1); // the mint only
    });

    it('deletes only an attachment this client created, on a ledgered task', async () => {
      const fetch = s3Fake();
      const api = createApiClient({ fetch, token: () => 't', ledger: mine(), run: 'r1' });
      await expect(api.writes.deleteAttachment('T1', 'A1')).rejects.toThrow(/LEDGER_GUARD/);
      await api.writes.createAttachment('T1', {
        filename: 'a',
        contentType: 'text/plain',
        text: 'a',
      });
      await expect(api.writes.deleteAttachment('other', 'A1')).rejects.toThrow(/LEDGER_GUARD/);
      await api.writes.deleteAttachment('T1', 'A1');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/deleteAttachment`,
        expect.objectContaining({ body: '{"args":["A1"]}' }),
      );
    });

    it('probes a presigned URL with a bodiless GET and returns only the status', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(404, 'NoSuchKey'));
      const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
      expect(await api.reads.probePresigned(PUT_URL)).toBe(404);
      expect(fetch).toHaveBeenCalledWith(PUT_URL, {
        method: 'GET',
        headers: {},
        redirect: 'error',
      });
      await expect(api.reads.probePresigned(`${DEV_ORIGIN}/u/x`)).rejects.toThrow(/refusing/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('a deleted object is gone at 403 (no ListBucket, so S3 hides NoSuchKey) or 404', () => {
      expect([403, 404, 200, 500].map(isGone)).toEqual([true, true, false, false]);
    });
  });

  describe('recurring series', () => {
    // A fake BFF with one series: the poller may spawn between any two calls while it is active.
    const seriesBff = (over: { failDelete?: string; lateAtEnd?: boolean } = {}) => {
      const tasks = new Map([
        ['o1', 'S'],
        ['o2', 'S'],
        ['other', 'X'],
      ]);
      const calls: string[] = [];
      const saved: { id?: string }[] = [];
      let listed = true;
      let late = true;
      const fetch: FetchLike = async (url, init) => {
        const method = url.split('/api/')[1]!;
        const id = (JSON.parse(init.body as string) as { args: string[] }).args[0]!;
        if (method === 'upsertSeries') saved.push(id as { id?: string });
        if (method === 'listSeries') return reply(200, listed ? [{ id: 'S' }] : []);
        if (method !== 'listTasks') calls.push(`${method} ${id}`);
        if (method === 'listTasks')
          return reply(
            200,
            [...tasks].map(([t, seriesId]) => ({ id: t, seriesId })),
          );
        if (method === 'getTask') return reply(200, { id, seriesId: tasks.get(id) ?? null });
        if (method === 'deleteTask') {
          if (id === over.failDelete) return reply(400, { error: 'throttled' });
          tasks.delete(id);
          // a pass under way when the series was stopped lands its copy
          if (late) tasks.set('late', 'S');
          late = false;
        }
        if (method === 'deleteSeries') {
          listed = false;
          if (over.lateAtEnd) tasks.set('last', 'S');
        }
        return reply(200, null);
      };
      const ledger = memLedger();
      ledger.append({ run: 'r', op: 'created', id: 'S', via: SERIES_VIA });
      return {
        api: createApiClient({ fetch, token: () => 't', ledger, run: 'r' }),
        tasks,
        calls,
        saved,
      };
    };

    it('deleteSeries stops it, deletes every occurrence, a late one too, and deletes it last', async () => {
      const { api, tasks, calls } = seriesBff();
      await api.writes.deleteSeries('S');
      expect(calls).toEqual([
        'deactivateSeries S',
        'deleteTask o1',
        'deleteTask o2',
        'deleteTask late',
        'deleteSeries S',
      ]);
      expect([...tasks.keys()]).toEqual(['other']);
    });

    it('deleteSeries keeps the series when an occurrence won’t go, so the next sweep still finds it', async () => {
      const { api, calls } = seriesBff({ failDelete: 'o2' });
      await expect(api.writes.deleteSeries('S')).rejects.toThrow('throttled');
      expect(calls).not.toContain('deleteSeries S');
    });

    it('deleteSeries finishes an occurrence left after the series went, on a second run', async () => {
      const over = { lateAtEnd: true, failDelete: 'last' as string | undefined };
      const { api, tasks, calls } = seriesBff(over);
      await expect(api.writes.deleteSeries('S')).rejects.toThrow('throttled');
      over.failDelete = undefined;
      calls.length = 0;
      await api.writes.deleteSeries('S'); // gone from the list: no stop, no second delete of it
      expect(calls).toEqual(['deleteTask last']);
      expect([...tasks.keys()]).toEqual(['other']);
    });

    it('editSeries writes only a recorded series, under its own id', async () => {
      const { api, saved } = seriesBff();
      const input = { title: 'x', rule: { kind: 'daily' as const } };
      await expect(api.writes.editSeries('X', input, '2026-11-04')).rejects.toThrow();
      await api.writes.editSeries('S', input, '2026-11-04');
      expect(saved).toEqual([
        expect.objectContaining({ id: 'S', title: 'x', anchorDate: '2026-11-04' }),
      ]);
    });

    it('deleteOccurrence deletes only a task of a recorded series', async () => {
      const { api, calls } = seriesBff();
      await expect(api.writes.deleteOccurrence('S', 'other')).rejects.toThrow(
        'not an occurrence of',
      );
      await expect(api.writes.deleteOccurrence('X', 'other')).rejects.toThrow();
      expect(calls.filter((c) => c.startsWith('deleteTask'))).toEqual([]);
      await api.writes.deleteOccurrence('S', 'o1');
      expect(calls).toContain('deleteTask o1');
    });
  });

  describe('places', () => {
    const SECRET = `apl_${'x'.repeat(43)}`;

    it('names each ledger id’s kind by the via it was created with', () => {
      const entries = [
        { run: 'r', op: 'created' as const, id: 'T', via: 'ui:createTask' },
        { run: 'r', op: 'created' as const, id: 'F', via: 'api:recordFluxSet' },
        { run: 'r', op: 'created' as const, id: 'P', via: PLACE_VIA },
        { run: 'r', op: 'created' as const, id: 'Q', via: UI_PLACE_VIA },
        { run: 'r', op: 'created' as const, id: 'place-token:r', via: PLACE_TOKEN_VIA },
        { run: 'r', op: 'created' as const, id: 'finance-bucket:r:tx1', via: FINANCE_BUCKET_VIA },
        { run: 'r', op: 'created' as const, id: 'finance-link:r:tx2', via: FINANCE_LINK_VIA },
        { run: 'r', op: 'created' as const, id: 'finance-mark:r:tx3', via: FINANCE_MARK_VIA },
        { run: 'r', op: 'created' as const, id: 'finance-split:r:tx4', via: FINANCE_SPLIT_VIA },
        { run: 'r', op: 'created' as const, id: 'R', via: FINANCE_RULE_VIA },
        { run: 'r', op: 'created' as const, id: 'C', via: CATEGORY_VIA },
        { run: 'r', op: 'created' as const, id: 'S', via: SERIES_VIA },
        { run: 'r', op: 'created' as const, id: 'S2', via: UI_SERIES_VIA },
        { run: 'r', op: 'created' as const, id: 'S3', via: MCP_SERIES_VIA },
        { run: 'r', op: 'created' as const, id: 'H', via: HABIT_VIA },
        { run: 'r', op: 'created' as const, id: 'C2', via: UI_CATEGORY_VIA },
        { run: 'r', op: 'created' as const, id: 'C3', via: MCP_CATEGORY_VIA },
        { run: 'r', op: 'created' as const, id: 'L', via: LOG_VIA },
        { run: 'r', op: 'created' as const, id: 'L2', via: UI_LOG_VIA },
        { run: 'r', op: 'created' as const, id: 'ST', via: STORY_VIA },
      ].map((e) => ({ t: '', ...e }));
      expect(
        [
          'T',
          'F',
          'P',
          'Q',
          'place-token:r',
          'finance-bucket:r:tx1',
          'finance-link:r:tx2',
          'finance-mark:r:tx3',
          'finance-split:r:tx4',
          'R',
          'C',
          'S',
          'S2',
          'S3',
          'H',
          'C2',
          'C3',
          'L',
          'L2',
          'ST',
          'never',
        ].map((id) => ledgerKind(entries, id)),
      ).toEqual([
        'task',
        'flux',
        'place',
        'place',
        'placeToken',
        'financeBucket',
        'financeLink',
        'financeMark',
        'financeSplit',
        'financeRule',
        'category',
        'series',
        'series',
        'series',
        'habit',
        'category',
        'category',
        'log',
        'log',
        'story',
        'task',
      ]);
    });

    it('GETs the Shortcut route on the dev origin with the place token, never the session token', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, { count: 0 }));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger: memLedger(), run: 'r1' });
      expect(await api.reads.placeDigestRaw('grocer', SECRET)).toEqual({
        status: 200,
        body: { count: 0 },
      });
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/places/grocer/tasks`, {
        method: 'GET',
        headers: { 'x-aperture-authorization': `Bearer ${SECRET}` },
        redirect: 'error',
      });
      await api.reads.placeDigestRaw('grocer', null, 'POST');
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/places/grocer/tasks`, {
        method: 'POST',
        headers: {},
        redirect: 'error',
      });
    });

    it('rpcRaw posts the body as given, with the session token or with no auth header at all', async () => {
      const refusal = { error: 'Invalid JSON' };
      const fetch = vi.fn<FetchLike>(async () => reply(400, refusal));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger: memLedger(), run: 'r1' });
      expect(await api.writes.rpcRaw('getSettings', '{not json', 'jwt')).toEqual({
        status: 400,
        body: refusal,
      });
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/getSettings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aperture-authorization': 'Bearer jwt' },
        body: '{not json',
        redirect: 'error',
      });
      await api.writes.rpcRaw('getSettings', '{"testMode":true}', 'none');
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/getSettings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"testMode":true}',
        redirect: 'error',
      });
    });

    it('returns a refusal as its status and body; a slug is kept inside the path', async () => {
      const refusal = { error: 'No place "x"', text: 'No place "x"' };
      const fetch = vi.fn<FetchLike>(async () => reply(422, refusal));
      const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
      expect(await api.reads.placeDigestRaw('x', SECRET)).toEqual({ status: 422, body: refusal });
      await api.reads.placeDigestRaw('../../listTasks', SECRET);
      expect(fetch.mock.calls.at(-1)![0]).toBe(
        `${DEV_ORIGIN}/api/places/..%2F..%2FlistTasks/tasks`,
      );
    });

    it('returns the BFF’s own 429 (the daily cap) at once, but backs off a Lambda throttle', async () => {
      const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
      const cap = vi.fn<FetchLike>(async () => reply(429, { error: 'Daily read cap reached' }));
      const capped = createApiClient({
        fetch: cap,
        token: () => 't',
        ledger: memLedger(),
        run: 'r1',
        sleep,
      });
      expect((await capped.reads.placeDigestRaw('s', SECRET)).status).toBe(429);
      expect(cap).toHaveBeenCalledTimes(1);
      expect(capped.throttles()).toBe(0); // the BFF's own cap isn't a Lambda throttle
      let n = 0;
      const throttled = vi.fn<FetchLike>(async () =>
        ++n < 2 ? reply(429, { Message: 'Rate Exceeded.' }) : reply(200, { count: 1 }),
      );
      const api = createApiClient({
        fetch: throttled,
        token: () => 't',
        ledger: memLedger(),
        run: 'r1',
        sleep,
      });
      expect(await api.reads.placeDigestRaw('s', SECRET)).toEqual({
        status: 200,
        body: { count: 1 },
      });
      expect(throttled).toHaveBeenCalledTimes(2);
      expect(api.throttles()).toBe(1);
    });

    it('ledgers a place create (intent, then the server id); an edit or delete must name a recorded place', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () =>
        reply(200, { id: 'P1', name: 'Shop', slug: 'shop', lastReadAt: null }),
      );
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await api.writes.upsertPlace({ name: 'Shop' });
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'intent', via: PLACE_VIA, title: 'Shop' },
        { run: 'r1', op: 'created', id: 'P1', via: PLACE_VIA, title: 'Shop' },
      ]);
      ledger.append({ run: 'r0', op: 'created', id: 'T1', via: 'api:createTask' });
      fetch.mockClear();
      await expect(api.writes.upsertPlace({ id: 'theirs', name: 'X' })).rejects.toThrow(
        /LEDGER_GUARD/,
      );
      await expect(api.writes.deletePlace('theirs', null)).rejects.toThrow(/LEDGER_GUARD/);
      await expect(api.writes.deletePlace('T1', null)).rejects.toThrow(/LEDGER_GUARD/); // a task isn't a place
      await expect(api.writes.deleteTask('P1')).rejects.toThrow(/LEDGER_GUARD/); // nor a place a task
      expect(fetch).not.toHaveBeenCalled();
      await api.writes.deletePlace('P1', null);
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/deletePlace`,
        expect.objectContaining({ body: '{"args":["P1",null]}' }),
      );
    });

    it('records the token as place-token:<run> before the rotate, once a run, and never its plaintext', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => {
        expect(ledger.entries.map((x) => x.op)).toEqual(['created']); // durable before the request
        return reply(200, { token: SECRET, status: { active: true, hint: 'xxxx' } });
      });
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      expect((await api.writes.rotatePlaceToken()).token).toBe(SECRET);
      await api.writes.rotatePlaceToken();
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: 'place-token:r1',
          via: PLACE_TOKEN_VIA,
          title: 'place token',
        },
      ]);
      expect(JSON.stringify(ledger.entries)).not.toContain(SECRET);
    });

    it('records a browser mint (Settings’ Generate / Rotate) under the same id, with no request', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, { token: SECRET, status: {} }));
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      api.writes.recordPlaceTokenMint();
      expect(fetch).not.toHaveBeenCalled();
      await api.writes.rotatePlaceToken();
      api.writes.recordPlaceTokenMint();
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: 'place-token:r1',
          via: PLACE_TOKEN_VIA,
          title: 'place token',
        },
      ]);
      await api.writes.revokePlaceToken(); // the recorded mint is what lets cleanup revoke it
    });

    it('revokes only while a run’s minted token is unresolved in the ledger', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, null));
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await expect(api.writes.revokePlaceToken()).rejects.toThrow(/LEDGER_GUARD/);
      ledger.append({ run: 'r0', op: 'created', id: 'place-token:r0', via: PLACE_TOKEN_VIA });
      ledger.append({ run: 'r0', op: 'deleted', id: 'place-token:r0' });
      await expect(api.writes.revokePlaceToken()).rejects.toThrow(/LEDGER_GUARD/);
      expect(fetch).not.toHaveBeenCalled();
      ledger.append({ run: 'r2', op: 'created', id: 'place-token:r2', via: PLACE_TOKEN_VIA });
      await api.writes.revokePlaceToken();
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/revokePlaceToken`,
        expect.objectContaining({ body: '{"args":[]}' }),
      );
    });
  });

  describe('voice capture (scoped tokens and the capture route)', () => {
    const CAP = `apc_${'c'.repeat(43)}`;
    const info = (id: string) => ({
      id,
      scope: 'capture',
      name: 'mac',
      hint: 'cccc',
      createdAt: 0,
      lastUsedAt: null,
      usedToday: 0,
    });

    it('names a capture token by its via — API or Settings — and a captured task as a task', () => {
      const entries = [
        { run: 'r', op: 'created' as const, id: 'K1', via: SCOPED_TOKEN_VIA },
        { run: 'r', op: 'created' as const, id: 'K2', via: UI_SCOPED_TOKEN_VIA },
        { run: 'r', op: 'created' as const, id: 'T', via: CAPTURE_VIA },
      ].map((e) => ({ t: '', ...e }));
      expect(['K1', 'K2', 'T'].map((id) => ledgerKind(entries, id))).toEqual([
        'scopedToken',
        'scopedToken',
        'task',
      ]);
    });

    it('ledgers a mint by the id it answered with (intent first), never the token', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, { token: CAP, info: info('K1') }));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger, run: 'r1' });
      expect((await api.writes.mintScopedToken('mac')).token).toBe(CAP);
      expect(fetch.mock.calls[0]![1].body).toBe('{"args":["capture","mac"]}');
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'intent', via: SCOPED_TOKEN_VIA, title: 'mac' },
        { run: 'r1', op: 'created', id: 'K1', via: SCOPED_TOKEN_VIA, title: 'mac' },
      ]);
      expect(JSON.stringify(ledger.entries)).not.toContain('apc_');
    });

    it('a refused mint resolves its intent and throws the BFF’s error; a 5xx leaves the intent open', async () => {
      const ledger = memLedger();
      const refused = vi.fn<FetchLike>(async () =>
        reply(400, { error: 'At most 5 tokens — revoke one first' }),
      );
      const api = createApiClient({ fetch: refused, token: () => 'jwt', ledger, run: 'r1' });
      await expect(api.writes.mintScopedToken('six')).rejects.toThrow(/At most 5 tokens/);
      expect(ledger.entries.map((e) => e.op)).toEqual(['intent', 'refused']);
      const broke = createApiClient({
        fetch: vi.fn<FetchLike>(async () => reply(500, { error: 'Internal error' })),
        token: () => 'jwt',
        ledger,
        run: 'r1',
      });
      await expect(broke.writes.mintScopedToken('seven')).rejects.toThrow(/HTTP 500/);
      expect(ledger.entries.map((e) => e.op)).toEqual(['intent', 'refused', 'intent']);
    });

    it('revokes only a token the ledger recorded as one — without a request otherwise', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, null));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger, run: 'r1' });
      await expect(api.writes.revokeScopedToken('K9')).rejects.toThrow(/LEDGER_GUARD/);
      ledger.append({ run: 'r1', op: 'created', id: 'T1', via: CAPTURE_VIA });
      await expect(api.writes.revokeScopedToken('T1')).rejects.toThrow(/LEDGER_GUARD/);
      expect(fetch).not.toHaveBeenCalled();
      ledger.append({ run: 'r1', op: 'created', id: 'K1', via: UI_SCOPED_TOKEN_VIA });
      await api.writes.revokeScopedToken('K1');
      expect(fetch).toHaveBeenCalledWith(`${DEV_ORIGIN}/api/revokeScopedToken`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aperture-authorization': 'Bearer jwt' },
        body: '{"args":["K1"]}',
      });
    });

    it('posts the line with the capture token — the session’s only when asked, or none — never following a redirect', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(401, { error: 'Unauthorized', say: 'x' }));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger: memLedger(), run: 'r1' });
      await api.writes.captureRaw(CAP, { text: 'milk', voice: true });
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/capture`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aperture-authorization': `Bearer ${CAP}`,
        },
        body: '{"text":"milk","voice":true}',
        redirect: 'error',
      });
      await api.writes.captureRaw('jwt', '{"text":', {});
      expect(fetch.mock.calls.at(-1)![1]).toMatchObject({
        headers: { 'x-aperture-authorization': 'Bearer jwt' },
        body: '{"text":',
      });
      await api.writes.captureRaw(null, {}, { method: 'GET' });
      expect(fetch).toHaveBeenLastCalledWith(`${DEV_ORIGIN}/api/capture`, {
        method: 'GET',
        headers: {},
        redirect: 'error',
      });
      await api.writes.captureRaw(CAP, { args: [] }, { path: '/api/listTasks' });
      expect(fetch.mock.calls.at(-1)![0]).toBe(`${DEV_ORIGIN}/api/listTasks`);
      await expect(
        api.writes.captureRaw(CAP, { args: ['x'] }, { path: '/api/deleteTask' }),
      ).rejects.toThrow(/only reaches/);
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('a session JWT the route wrongly took still has its task recorded', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, { id: 'T9', say: 'Added: a.' }));
      const api = createApiClient({ fetch, token: () => 'jwt', ledger, run: 'r1' });
      await api.writes.captureRaw('jwt', { text: 'a' });
      expect(ledger.entries.filter((e) => e.op === 'created').map((e) => e.id)).toEqual(['T9']);
    });

    it('ledgers each task the route made once — a duplicate’s id isn’t new — and resolves every intent', async () => {
      const ledger = memLedger();
      const answers = [
        reply(200, { id: 'T1', say: 'Added: a.', duplicate: false }),
        reply(200, { id: 'T1', say: 'Already added: a.', duplicate: true }),
        reply(200, { id: null, say: 'Already got that a moment ago.', duplicate: true }),
        reply(422, { error: 'Empty text', say: 'x' }),
      ];
      const fetch = vi.fn<FetchLike>(async () => answers.shift()!);
      const api = createApiClient({ fetch, token: () => 'jwt', ledger, run: 'r1' });
      for (const text of ['a', 'a', 'a', ' ']) await api.writes.captureRaw(CAP, { text });
      expect(ledger.entries.filter((e) => e.op === 'created')).toEqual([
        { run: 'r1', op: 'created', id: 'T1', via: CAPTURE_VIA, title: 'a' },
      ]);
      expect(ledger.entries.map((e) => e.op)).toEqual([
        'intent',
        'created',
        'intent',
        'refused',
        'intent',
        'refused',
        'intent',
        'refused',
      ]);
    });

    it('a 5xx leaves the capture’s intent open; a refusal to any bearer resolves its own, by its tag', async () => {
      const ledger = memLedger();
      const answers = [
        reply(500, { error: 'Internal error', say: 'x' }),
        reply(401, { error: 'Unauthorized', say: 'x' }),
        reply(401, { error: 'Unauthorized', say: 'x' }),
      ];
      const api = createApiClient({
        fetch: vi.fn<FetchLike>(async () => answers.shift()!),
        token: () => 'jwt',
        ledger,
        run: 'r1',
      });
      await api.writes.captureRaw(CAP, { text: 'a' }, { tag: '#1' });
      await api.writes.captureRaw(null, { text: 'a' }, { tag: '#2' });
      await api.writes.captureRaw('jwt', { text: 'a' }, { tag: '#3' });
      expect(ledger.entries.map((e) => [e.op, e.title])).toEqual([
        ['intent', 'a #1'],
        ['intent', 'a #2'],
        ['refused', 'a #2'],
        ['intent', 'a #3'],
        ['refused', 'a #3'],
      ]);
      // #1's intent stays open — a sibling's answer under another tag can't close it.
      expect(orphanIntents(ledger.read()).map((e) => e.title)).toEqual(['a #1']);
    });

    it('returns the route’s own 429 (the daily cap) at once, but backs off a Lambda throttle', async () => {
      const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
      const cap = { error: 'Daily capture cap reached', say: 'Daily capture limit reached.' };
      const capped = vi.fn<FetchLike>(async () => reply(429, cap));
      const api = createApiClient({
        fetch: capped,
        token: () => 'jwt',
        ledger: memLedger(),
        run: 'r1',
        sleep,
      });
      expect(await api.writes.captureRaw(CAP, { text: 'a' })).toEqual({ status: 429, body: cap });
      expect(capped).toHaveBeenCalledTimes(1);
      let n = 0;
      const throttled = vi.fn<FetchLike>(async () =>
        ++n < 2 ? reply(429, { Message: 'Rate Exceeded.' }) : reply(401, { error: 'U', say: 'x' }),
      );
      const again = createApiClient({
        fetch: throttled,
        token: () => 'jwt',
        ledger: memLedger(),
        run: 'r1',
        sleep,
      });
      expect((await again.writes.captureRaw(CAP, { text: 'a' })).status).toBe(401);
      expect(throttled).toHaveBeenCalledTimes(2);
      expect(again.throttles()).toBe(1);
    });
  });

  it('retries a Lambda throttle (429), which never ran the call, then succeeds', async () => {
    let n = 0;
    const fetch = vi.fn<FetchLike>(async () =>
      ++n < 3 ? reply(429, { Reason: 'ConcurrentInvocationLimitExceeded' }) : reply(200, []),
    );
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1', sleep });
    expect(await api.reads.listTasks()).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
  });

  it('gives up after five throttle retries with the 429 in the error', async () => {
    const fetch = vi.fn<FetchLike>(async () => reply(429, { message: 'Rate Exceeded.' }));
    const api = createApiClient({
      fetch,
      token: () => 't',
      ledger: memLedger(),
      run: 'r1',
      sleep: async () => undefined,
    });
    await expect(api.reads.listTasks()).rejects.toThrow(/HTTP 429.*Rate Exceeded/);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('probes the removed legacy write with no input, as the JWT or a bogus device token, and returns the raw answer', async () => {
    const fetch = vi.fn<FetchLike>(async () => ({
      status: 200,
      text: async () => '<!doctype html>',
    }));
    const api = createApiClient({ fetch, token: () => 'tok', ledger: memLedger(), run: 'r1' });
    expect(await api.reads.legacyWriteProbe('jwt')).toEqual({
      status: 200,
      text: '<!doctype html>',
    });
    await api.reads.legacyWriteProbe('bogus-device');
    const sent = fetch.mock.calls.map(([url, init]) => [url, init.headers, init.body]);
    expect(sent).toEqual([
      [
        `${DEV_ORIGIN}/api/recordLeetcodeAttempt`,
        { 'content-type': 'application/json', 'x-aperture-authorization': 'Bearer tok' },
        '{"args":[]}',
      ],
      [
        `${DEV_ORIGIN}/api/recordLeetcodeAttempt`,
        {
          'content-type': 'application/json',
          'x-aperture-authorization': 'Bearer devcheck-not-a-device-token',
        },
        '{"args":[]}',
      ],
    ]);
  });

  it('throws on a non-200 with the status and body', async () => {
    const fetch = vi.fn<FetchLike>(async () => reply(401, { error: 'Unauthorized' }));
    const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
    await expect(api.reads.listTasks()).rejects.toThrow(/listTasks → HTTP 401.*Unauthorized/);
  });

  describe('finance (the fixture bank’s rows)', () => {
    it('records a bucket set / a link / a mark as finance-<kind>:<run>:<row> once a run, with no request', () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      api.writes.recordFinanceBucket('tx1');
      api.writes.recordFinanceBucket('tx1');
      api.writes.recordFinanceLink('tx1');
      api.writes.recordFinanceMark('tx1');
      api.writes.recordFinanceMark('tx1');
      expect(fetch).not.toHaveBeenCalled();
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: 'finance-bucket:r1:tx1',
          via: FINANCE_BUCKET_VIA,
          title: 'bucket on tx1',
        },
        {
          run: 'r1',
          op: 'created',
          id: 'finance-link:r1:tx1',
          via: FINANCE_LINK_VIA,
          title: 'link on tx1',
        },
        {
          run: 'r1',
          op: 'created',
          id: 'finance-mark:r1:tx1',
          via: FINANCE_MARK_VIA,
          title: 'mark on tx1',
        },
      ]);
      expect(financeRowOf('finance-bucket:r1:tx1')).toBe('tx1');
      expect(financeRowOf('finance-link:r1:01HZZ')).toBe('01HZZ');
    });

    it('clears only a recorded bucket / link / mark, by the row the id names, through the row’s own method', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () => reply(200, []));
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await expect(api.writes.unsetFinanceBucket('finance-bucket:r1:tx1')).rejects.toThrow(
        /LEDGER_GUARD/,
      );
      await expect(api.writes.unlinkFinanceRefund('finance-link:r1:tx1')).rejects.toThrow(
        /LEDGER_GUARD/,
      );
      await expect(api.writes.unmarkFinancePeriodStart('finance-mark:r1:tx3')).rejects.toThrow(
        /LEDGER_GUARD/,
      );
      api.writes.recordFinanceBucket('tx1');
      api.writes.recordFinanceLink('tx2');
      api.writes.recordFinanceMark('tx3');
      await expect(api.writes.unmarkFinancePeriodStart('finance-link:r1:tx2')).rejects.toThrow(
        /LEDGER_GUARD/,
      ); // a link isn't a mark
      await expect(api.writes.unsetFinanceBucket('finance-link:r1:tx2')).rejects.toThrow(
        /LEDGER_GUARD/,
      ); // a link isn't a bucket
      await expect(api.writes.deleteTask('finance-bucket:r1:tx1')).rejects.toThrow(/LEDGER_GUARD/); // nor a task
      expect(fetch).not.toHaveBeenCalled();
      await api.writes.unsetFinanceBucket('finance-bucket:r1:tx1');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/setFinanceBucket`,
        expect.objectContaining({ body: '{"args":[{"ids":["tx1"],"bucket":null}]}' }),
      );
      await api.writes.unlinkFinanceRefund('finance-link:r1:tx2');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/linkFinanceRefund`,
        expect.objectContaining({ body: '{"args":["tx2",null]}' }),
      );
      await api.writes.unmarkFinancePeriodStart('finance-mark:r1:tx3');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/setFinancePeriodStart`,
        expect.objectContaining({ body: '{"args":["tx3",false]}' }),
      );
    });

    it('records a rule from the create response, and deletes only a recorded rule', async () => {
      const ledger = memLedger();
      const fetch = vi.fn<FetchLike>(async () =>
        reply(200, { id: 'R1', pattern: 'devcheck', bucket: 'budget' }),
      );
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await expect(api.writes.deleteFinanceRule('R0')).rejects.toThrow(/LEDGER_GUARD/);
      const rule = await api.writes.upsertFinanceRule({ pattern: 'devcheck', bucket: 'budget' });
      expect(rule.id).toBe('R1');
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'intent', via: FINANCE_RULE_VIA, title: 'devcheck' },
        { run: 'r1', op: 'created', id: 'R1', via: FINANCE_RULE_VIA, title: 'devcheck' },
      ]);
      await api.writes.deleteFinanceRule('R1');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/deleteFinanceRule`,
        expect.objectContaining({ body: '{"args":["R1"]}' }),
      );
    });

    it('reads one row back from the whole range, null when gone', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, [{ id: 'tx1', bucket: 'budget' }]));
      const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
      expect((await api.reads.getFinanceTransaction('tx1'))?.bucket).toBe('budget');
      expect(await api.reads.getFinanceTransaction('tx9')).toBeNull();
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/listFinanceTransactions`,
        expect.objectContaining({ body: '{"args":[{"from":"2000-01-01","to":"2100-01-01"}]}' }),
      );
    });
  });

  describe('reminders', () => {
    const input = {
      endpoint: 'https://web.push.apple.com/devcheck-n1',
      keys: { p256dh: 'BPk', auth: 'au' },
      label: 'devcheck',
    };

    it('ledgers a subscribe (intent, then the server id) and removes only a device it recorded', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, { id: 'D1', label: 'devcheck' }));
      const ledger = memLedger();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      expect(await api.writes.subscribePush(input)).toMatchObject({ id: 'D1' });
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/subscribePush`,
        expect.objectContaining({ body: JSON.stringify({ args: [input] }) }),
      );
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'intent', via: PUSH_SUB_VIA, title: 'devcheck' },
        { run: 'r1', op: 'created', id: 'D1', via: PUSH_SUB_VIA, title: 'devcheck' },
      ]);
      expect(ledgerKind(ledger.read(), 'D1')).toBe('pushsub');
      // The ledger never holds the endpoint or keys.
      expect(JSON.stringify(ledger.entries)).not.toMatch(/devcheck-n1|BPk|"au"/);
      await api.writes.unsubscribePush('D1');
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/unsubscribePush`,
        expect.objectContaining({ body: '{"args":["D1"]}' }),
      );
      await expect(api.writes.unsubscribePush('D9')).rejects.toThrow(
        /never recorded it as a pushsub/,
      );
      ledger.append({ run: 'r1', op: 'created', id: 'T1', via: 'api:createTask' });
      await expect(api.writes.unsubscribePush('T1')).rejects.toThrow(
        /never recorded it as a pushsub/,
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('reads status and queues a test through the BFF', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, null));
      const api = createApiClient({ fetch, token: () => 't', ledger: memLedger(), run: 'r1' });
      await api.reads.getPushStatus();
      await api.writes.sendTestPush();
      expect(fetch.mock.calls.map((c) => c[0])).toEqual([
        `${DEV_ORIGIN}/api/getPushStatus`,
        `${DEV_ORIGIN}/api/sendTestPush`,
      ]);
    });

    it('a refused subscribe ledgers nothing and answers the refusal; one that lands is recorded and fails', async () => {
      const ledger = memLedger();
      const refuse = vi.fn<FetchLike>(async () => reply(400, { error: 'not a push service' }));
      const api = createApiClient({ fetch: refuse, token: () => 't', ledger, run: 'r1' });
      expect(await api.writes.subscribePushExpectingRefusal(input)).toBe('not a push service');
      expect(ledger.entries).toEqual([]);
      const accept = vi.fn<FetchLike>(async () => reply(200, { id: 'D7' }));
      const api2 = createApiClient({ fetch: accept, token: () => 't', ledger, run: 'r1' });
      await expect(api2.writes.subscribePushExpectingRefusal(input)).rejects.toThrow(
        /should have refused/,
      );
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'created', id: 'D7', via: PUSH_SUB_VIA, title: 'devcheck' },
      ]);
      // A throttle is backed off; any other failure isn't a refusal.
      const broken = vi.fn<FetchLike>(async () => reply(500, 'oops'));
      const api3 = createApiClient({
        fetch: broken,
        token: () => 't',
        ledger: memLedger(),
        run: 'r1',
      });
      await expect(api3.writes.subscribePushExpectingRefusal(input)).rejects.toThrow(/HTTP 500/);
    });

    it('names a device Enable subscribed, and the toggles a run flipped, by their via', () => {
      const entries = [
        { run: 'r', op: 'created' as const, id: 'U', via: UI_PUSH_SUB_VIA },
        { run: 'r', op: 'created' as const, id: 'reminder-toggles:r', via: REMINDER_TOGGLES_VIA },
      ].map((e) => ({ t: '', ...e }));
      expect(['U', 'reminder-toggles:r'].map((id) => ledgerKind(entries, id))).toEqual([
        'pushsub',
        'reminderToggles',
      ]);
    });

    it('removes a harness device by its fixed-slot id — recorded first — and refuses any other', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, null));
      const ledger = memLedger();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      const id = harnessPushId('e2e');
      // lambdas/src/backend.push.test.ts pins the BFF's id for the same endpoint: they can't drift apart.
      expect(id).toBe('54c270db2e586463');
      await api.writes.removeHarnessStray(id, 'Devcheck A x');
      expect(ledger.entries).toEqual([
        { run: 'r1', op: 'created', id, via: PUSH_SUB_VIA, title: 'stray Devcheck A x' },
      ]);
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/unsubscribePush`,
        expect.objectContaining({ body: JSON.stringify({ args: [id] }) }),
      );
      await expect(api.writes.removeHarnessStray('0123456789abcdef', 'iPhone')).rejects.toThrow(
        /not one of the harness's fixed endpoints/,
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(isHarnessPushId(harnessPushId('banner'))).toBe(true);
    });

    it('the nx slot sits on an allowlisted push host, under a name of its own', () => {
      // packages/shared/src/reminders.ts PUSH_ENDPOINT_HOSTS admits `*.notify.windows.com` (scripts can't
      // import shared): the BFF takes the subscribe, and the name was never issued, so nothing answers.
      const u = new URL(harnessPushEndpoint('nx'));
      expect(u.protocol).toBe('https:');
      expect(u.hostname.endsWith('.notify.windows.com')).toBe(true);
      expect(u.hostname).toBe('devcheck-nx.notify.windows.com');
      expect(isHarnessPushId(harnessPushId('nx'))).toBe(true);
    });

    it('records a harness slot’s id before the subscribe, so a lost answer still leaves it to clean', async () => {
      const ledger = memLedger();
      const lost = vi.fn<FetchLike>(async () => {
        throw new Error('socket hang up');
      });
      const api = createApiClient({ fetch: lost, token: () => 't', ledger, run: 'r1' });
      const keys = { p256dh: 'BPk', auth: 'au' };
      await expect(api.writes.subscribeHarnessPush('e2e', keys, 'Devcheck A x')).rejects.toThrow();
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: '54c270db2e586463',
          via: PUSH_SUB_VIA,
          title: 'Devcheck A x',
        },
      ]);
      expect(ledgerKind(ledger.read(), '54c270db2e586463')).toBe('pushsub');
      // Answered: posted to the slot's endpoint, recorded once; an id the server derives otherwise fails.
      const ok = vi.fn<FetchLike>(async () => reply(200, { id: '54c270db2e586463', label: 'x' }));
      const api2 = createApiClient({ fetch: ok, token: () => 't', ledger, run: 'r1' });
      await api2.writes.subscribeHarnessPush('e2e', keys, 'Devcheck A x');
      expect(ok).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/subscribePush`,
        expect.objectContaining({
          body: JSON.stringify({
            args: [
              { endpoint: 'https://web.push.apple.com/devcheck-e2e', keys, label: 'Devcheck A x' },
            ],
          }),
        }),
      );
      expect(ledger.entries).toHaveLength(1);
      const moved = vi.fn<FetchLike>(async () => reply(200, { id: 'ffffffffffffffff' }));
      const api3 = createApiClient({ fetch: moved, token: () => 't', ledger, run: 'r1' });
      await expect(api3.writes.subscribeHarnessPush('c', keys, 'C')).rejects.toThrow(
        /derivation moved/,
      );
    });

    it('re-dates only a task this harness created', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, { id: 'T1', title: 'x' }));
      const ledger = memLedger();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      await expect(api.writes.setTaskDue('T9', { dueDay: '2026-11-05' })).rejects.toThrow(
        /never recorded/,
      );
      await api.writes.createTask({ title: 'x' });
      await api.writes.setTaskDue('T1', { dueDay: '2026-11-05', dueTime: '10:00' });
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/setTaskDue`,
        expect.objectContaining({
          body: JSON.stringify({ args: ['T1', { dueDay: '2026-11-05', dueTime: '10:00' }] }),
        }),
      );
    });

    it('restoring the toggles records nothing new, and needs some run to have flipped them', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, {}));
      const ledger = memLedger();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r2' });
      await expect(api.writes.restoreReminderToggles()).rejects.toThrow(/no run recorded flipping/);
      expect(fetch).not.toHaveBeenCalled();
      ledger.append({
        run: 'r1',
        op: 'created',
        id: 'reminder-toggles:r1',
        via: REMINDER_TOGGLES_VIA,
      });
      await api.writes.restoreReminderToggles(); // the sweep restoring r1's flip
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/updateSettings`,
        expect.objectContaining({
          body: JSON.stringify({
            args: [
              {
                remindTimed: true,
                remindDueDay: true,
                remindPlanned: true,
                nudgeMorning: true,
                nudgeNight: true,
                nudgeFuelLog: true,
                nudgeFuelProtein: true,
                nudgeFuelWeighIn: true,
                nudgeJournal: true,
                nudgeFlux: true,
                nudgeStartHour: 8,
                nudgeEndHour: 21,
                nudgeJournalGapHours: 3,
                nudgeFluxTarget: 2,
                nudgeFuelLogTime: '19:00',
                nudgeFuelProteinTime: '20:30',
                nudgeFuelWeighInTime: '08:00',
              },
            ],
          }),
        }),
      );
      expect(ledger.entries.map((e) => e.id)).toEqual(['reminder-toggles:r1']); // no r2 entry
    });

    it('the harness’s nudge defaults equal shared’s, key by key; a flip is a toggle off or a number moved', () => {
      const src = readFileSync(
        new URL('../../../packages/shared/src/nudges.ts', import.meta.url),
        'utf8',
      );
      const block = /NUDGE_SETTINGS_DEFAULTS\b[^=]*=\s*\{([^}]*)\}/.exec(src)?.[1] ?? '';
      const shared = Object.fromEntries(
        [...block.matchAll(/(\w+):\s*(\d+)/g)].map(([, k, v]) => [k, Number(v)]),
      );
      expect(shared).toEqual({ ...HABIT_PACE_DEFAULTS });
      const times = /FUEL_NUDGE_TIMES\b[^=]*=\s*\{([^}]*)\}/.exec(
        readFileSync(new URL('../../../packages/shared/src/reminders.ts', import.meta.url), 'utf8'),
      )?.[1];
      expect(
        Object.fromEntries(
          [...(times ?? '').matchAll(/fuel(\w+): '([\d:]+)'/g)].map(([, k, v]) => [
            `nudgeFuel${k}Time`,
            v,
          ]),
        ),
      ).toEqual({ ...FUEL_TIME_DEFAULTS });
      expect(remindersFlipped({})).toBe(false);
      expect(remindersFlipped({ ...HABIT_PACE_DEFAULTS, nudgeFlux: true })).toBe(false);
      expect(remindersFlipped({ nudgeFlux: false })).toBe(true);
      expect(remindersFlipped({ nudgeJournalGapHours: 1 })).toBe(true);
      expect(remindersFlipped({ ...FUEL_TIME_DEFAULTS })).toBe(false);
      expect(remindersFlipped({ nudgeFuelWeighInTime: '09:15' })).toBe(true);
    });

    it('writes only the reminder toggles and the nudges’ numbers and times to settings, recording the run before the first', async () => {
      const fetch = vi.fn<FetchLike>(async () => reply(200, {}));
      const ledger = memLedger();
      const api = createApiClient({ fetch, token: () => 't', ledger, run: 'r1' });
      api.writes.recordReminderToggles();
      await api.writes.setReminderSettings({
        remindTimed: false,
        remindPlanned: true,
        nudgeStartHour: 0,
      });
      expect(ledger.entries).toEqual([
        {
          run: 'r1',
          op: 'created',
          id: 'reminder-toggles:r1',
          via: REMINDER_TOGGLES_VIA,
          title: 'reminder toggles',
        },
      ]);
      expect(fetch).toHaveBeenLastCalledWith(
        `${DEV_ORIGIN}/api/updateSettings`,
        expect.objectContaining({
          body: JSON.stringify({
            args: [{ remindTimed: false, remindPlanned: true, nudgeStartHour: 0 }],
          }),
        }),
      );
      await expect(
        api.writes.setReminderSettings({ dayStartHour: 0 } as unknown as { remindTimed: boolean }),
      ).rejects.toThrow(/reminder toggles, nudge numbers and nudge times only/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});
