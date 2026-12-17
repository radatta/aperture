import { describe, expect, it, vi } from 'vitest';
import {
  COACH_ATTEMPT_VIA,
  COACH_FOCUS_VIA,
  FINANCE_BUCKET_VIA,
  FINANCE_LINK_VIA,
  FINANCE_MARK_VIA,
  FINANCE_SPLIT_VIA,
  FINANCE_RULE_VIA,
  FLUX_SET_VIA,
  LOG_VIA,
  STORY_VIA,
  MOCK_VIA,
  UI_MOCK_VIA,
  CATEGORY_VIA,
  SERIES_VIA,
  PLACE_TOKEN_VIA,
  PUSH_SUB_VIA,
  REMINDER_TOGGLES_VIA,
  REMINDERS_RESTORED,
  type DevReminderSettings,
  type DevSettings,
  SCOPED_TOKEN_VIA,
  FUEL_VIA,
  fuelEntryId,
  fuelFoodId,
  fuelActivityId,
  fuelBodyId,
  fuelMetaId,
  fuelProfileId,
  fuelTargetsId,
  type ApiClient,
  type DevActivity,
  type DevFood,
  type DevFuelDay,
  type DevCheckin,
  type DevWeighIn,
  type DevTargets,
  type DevCategory,
  type DevFinanceRule,
  type DevFinanceTransaction,
  type DevFluxSet,
  type DevLogEntry,
  type DevPlace,
  type DevScopedToken,
  type DevMock,
  type DevStory,
  type DevTask,
} from './api';
import { TEST_USERS, TEST_USER_EMAIL, targetOrigin } from './config';
import { DevcheckError } from './errors';
import type { Ledger, LedgerEntry } from './ledger';
import { IOS_NOTE, type Ios } from './ios';
import {
  DEFER_NOTE,
  exitCode,
  runPipeline,
  transient,
  type BrowserSession,
  type PipelineDeps,
} from './pipeline';
import { statusLine } from './report';
import type { McpClient } from './mcp';
import type { PwPage, PwRequest, PwResponse, PwRoute } from './pw-types';
import {
  hidingSecret,
  needsYou,
  noConsoleErrors,
  scrubSecrets,
  type Ctx,
  type Scenario,
} from './scenario';

const SHA = 'a'.repeat(40);
const shell = (sha: string) => `<meta name="aperture-build" content="${sha}" />`;

function memLedger(initial: Omit<LedgerEntry, 't'>[] = []): Ledger & { entries: LedgerEntry[] } {
  const entries: LedgerEntry[] = initial.map((e) => ({ t: '', ...e }));
  return {
    entries,
    append: (x) => void entries.push({ t: '', ...x }),
    read: () => [...entries],
    has: (id) => entries.some((x) => x.op === 'created' && x.id === id),
  };
}

const scopedInfo = (id: string, name: string): DevScopedToken => ({
  id,
  scope: 'capture',
  name,
  hint: 'ssss',
  createdAt: 0,
  lastUsedAt: null,
  usedToday: 0,
});

// A fake dev backend: a task store the API reads/deletes, and a page that "creates" by emitting a request
// whose response arrives when `respond` says (immediately by default).
function world(opts: { inPage?: string[]; shells?: string[]; existing?: string[] } = {}) {
  let settings: DevSettings = {
    dayStartHour: 4,
    pomodoroWorkMin: 25,
    pomodoroBreakMin: 5,
    theme: 'auto',
    financeBudgetCents: 0,
    financePaymentDay: 1,
    fluxSets: {},
    ...REMINDERS_RESTORED,
  };
  const tasks = new Map<string, DevTask>(
    (opts.existing ?? []).map((id) => [id, { id, title: id }]),
  );
  const deleted: string[] = [];
  const fluxSets = new Map<string, DevFluxSet>();
  const fluxDeleted: string[] = [];
  const logEntries = new Map<string, DevLogEntry>();
  const logDeleted: string[] = [];
  const stories = new Map<string, DevStory>();
  const storiesDeleted: string[] = [];
  const mocks = new Map<string, DevMock>();
  const mocksDeleted: string[] = [];
  // Coach attempts behind the export (exportData): every read counted, a rejected one included.
  const coach = {
    attempts: new Set<string>(),
    reads: 0,
    deletes: [] as string[],
    onRead: undefined as (() => void) | undefined, // throws to fail that read
    lagging: new Set<string>(), // ids a lagging export leaves out, for reads 1..lagReads
    lagReads: 0,
    onDelete: undefined as ((id: string) => 'keep' | void) | undefined, // throws to drop it; 'keep': answers, doesn't take
    focus: false,
    focusReads: 0,
  };
  const places = new Map<string, DevPlace>();
  const placesDeleted: string[] = [];
  const categories = new Map<string, DevCategory>();
  const categoriesDeleted: string[] = [];
  const placeToken = { active: false, revokes: 0 };
  const scopedTokens = new Map<string, DevScopedToken>(); // the test user's live capture tokens
  const scopedRevoked: string[] = [];
  // Fuel: entries by `day:id`, foods and targets by id, each day's meta and the profile; `removed` is cleanup's
  // calls, in order.
  const fuel = {
    entries: new Set<string>(),
    foods: new Set<string>(),
    targets: new Set<string>(),
    notes: new Map<string, string>(),
    allergens: [] as string[],
    activityNote: '',
    activities: new Set<string>(), // `day:id`
    weighed: new Set<string>(), // days with a weigh-in
    checkedIn: new Set<string>(), // days with a check-in
    removed: [] as string[],
  };
  const unused = async (): Promise<never> => {
    throw new Error('unused');
  };
  const fuelView = (day: string) => ({
    day,
    today: false,
    entries: [...fuel.entries]
      .filter((k) => k.startsWith(`${day}:`))
      .map((k) => ({ id: k.slice(day.length + 1) }) as DevFuelDay['entries'][number]),
    totals: { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 },
    target: null,
    remaining: null,
    status: 'none',
    partial: { flag: null, auto: false, effective: false },
    note: fuel.notes.get(day) ?? '',
    hunger: null,
    steps: { count: null, target: null },
    body: {
      weighIn: fuel.weighed.has(day)
        ? { day, kg: 74, measuredAt: null, context: '', note: '', deletedAt: null }
        : (null as DevWeighIn | null),
      checkin: fuel.checkedIn.has(day) ? ({ day, energy: 3 } as DevCheckin) : null,
      activities: [...fuel.activities]
        .filter((k) => k.startsWith(`${day}:`))
        .map((k) => ({ id: k.slice(day.length + 1) }) as DevActivity),
    },
  });
  // The fixture bank's rows and the run's rules: cleanup clears a bucket / a link / a mark, deletes a rule.
  const finance = {
    rows: new Map<string, DevFinanceTransaction>(),
    rules: new Map<string, DevFinanceRule>(),
    unset: [] as string[],
    unlinked: [] as string[],
    unmarked: [] as string[],
    unsplit: [] as string[],
    rulesDeleted: [] as string[],
  };
  const pushDevices = new Set<string>();
  const pushRemoved: string[] = [];
  const reminders: Required<DevReminderSettings> = { ...REMINDERS_RESTORED };
  const reminderWrites: unknown[] = [];
  const listeners: ((r: PwRequest) => void)[] = [];
  const responseListeners: ((r: PwResponse) => void)[] = [];
  const consoleListeners: ((m: { type(): string; text(): string }) => void)[] = [];
  const failedListeners: ((r: PwRequest) => void)[] = [];
  type Match = (u: URL) => boolean;
  type Handler = (r: PwRoute) => Promise<void> | void;
  const routes: { match: Match; handler: Handler }[] = [];
  const inPage = [...(opts.inPage ?? [SHA])];
  const gotos: string[] = [];
  let n = 0;
  const page = {
    on: (ev: string, fn: (r: never) => void) =>
      void (ev === 'request'
        ? listeners.push(fn as (r: PwRequest) => void)
        : ev === 'response'
          ? responseListeners.push(fn as (r: PwResponse) => void)
          : ev === 'requestfailed'
            ? failedListeners.push(fn as (r: PwRequest) => void)
            : ev === 'console' && consoleListeners.push(fn as never)),
    route: async (match: Match, handler: Handler) => void routes.push({ match, handler }),
    unroute: async (match: Match, handler: Handler) => {
      const i = routes.findIndex((x) => x.match === match && x.handler === handler);
      if (i >= 0) routes.splice(i, 1);
    },
    evaluate: async (expr: string) =>
      expr.includes('aperture-build') ? (inPage.length > 1 ? inPage.shift() : inPage[0]) : null,
    reload: async () => undefined,
    goto: async (url: string) => void gotos.push(url),
    screenshot: async () => undefined,
    locator: () => ({}),
    getByRole: () => ({}),
    getByText: () => ({}),
  } as unknown as PwPage;
  const uiCreate = (title: string, respond: Promise<void> | 'never' = Promise.resolve()) => {
    const id = `t${++n}`;
    tasks.set(id, { id, title });
    const url = 'https://dev.aperture.rahuldatta.dev/api/createTask';
    const res = {
      url: () => url,
      status: () => 200,
      request: () => ({ method: () => 'POST' }),
      json: async () => ({ id }),
      text: async () => '',
    };
    const req = {
      url: () => url,
      method: () => 'POST',
      postData: () => JSON.stringify({ args: [{ title }] }),
      response: () =>
        respond === 'never' ? new Promise<never>(() => undefined) : respond.then(() => res),
    };
    for (const l of listeners) l(req);
    return id;
  };
  // Settings' Add (no id: a create) or a row's rename (an id: an edit) — the browser's upsertPlace.
  const uiPlace = (name: string, editId?: string) => {
    const id = editId ?? `p${++n}`;
    places.set(id, { id, name, slug: name.toLowerCase(), lastReadAt: null });
    const url = 'https://dev.aperture.rahuldatta.dev/api/upsertPlace';
    const res = {
      url: () => url,
      status: () => 200,
      request: () => ({ method: () => 'POST' }),
      json: async () => places.get(id),
      text: async () => '',
    };
    const req = {
      url: () => url,
      method: () => 'POST',
      postData: () => JSON.stringify({ args: [editId ? { id: editId, name } : { name }] }),
      response: async () => res,
    };
    for (const l of listeners) l(req);
    return id;
  };
  // Settings › Capture's Make token — the browser's mintScopedToken, whose answer carries the plaintext beside
  // the row.
  const uiMint = (name: string) => {
    const id = `k${++n}`;
    const info = scopedInfo(id, name);
    scopedTokens.set(id, info);
    const url = 'https://dev.aperture.rahuldatta.dev/api/mintScopedToken';
    const res = {
      url: () => url,
      status: () => 200,
      request: () => ({ method: () => 'POST' }),
      json: async () => ({ token: `apc_${'s'.repeat(43)}`, info }),
      text: async () => '',
    };
    const req = {
      url: () => url,
      method: () => 'POST',
      postData: () => JSON.stringify({ args: ['capture', name] }),
      response: async () => res,
    };
    for (const l of listeners) l(req);
    return id;
  };
  // A pasted library or seed, Settings › Fuel: the answer names no new row.
  const uiImport = (chunk: object) => {
    const url = 'https://dev.aperture.rahuldatta.dev/api/importFuel';
    const res = {
      url: () => url,
      status: () => 200,
      request: () => ({ method: () => 'POST' }),
      json: async () => ({ created: { foods: [], targets: [], entries: [] } }),
      text: async () => '',
    };
    const req = {
      url: () => url,
      method: () => 'POST',
      postData: () => JSON.stringify({ args: [chunk] }),
      response: async () => res,
    };
    for (const l of listeners) l(req);
  };
  // A response the page got with `status` (a throttled call: 429).
  const respond = (
    path: string,
    status: number,
    request: { method(): string } = { method: () => 'POST' },
    body: string | Promise<string> = '',
  ) => {
    const res = {
      url: () =>
        path.startsWith('https://') ? path : `https://dev.aperture.rahuldatta.dev${path}`,
      status: () => status,
      request: () => request,
      json: async () => ({}),
      text: async () => body,
    };
    for (const l of responseListeners) l(res);
  };
  // A request that never got a response (`errorText` as Chromium names it).
  const requestFailed = (path: string, errorText: string, method = 'GET') => {
    const url = path.startsWith('https://') ? path : `https://dev.aperture.rahuldatta.dev${path}`;
    const req = {
      url: () => url,
      method: () => method,
      postData: () => null,
      response: async () => null,
      failure: () => ({ errorText }),
    };
    for (const l of failedListeners) l(req);
  };
  // The page's console printing an error line.
  const consoleError = (text: string) => {
    for (const l of consoleListeners) l({ type: () => 'error', text: () => text });
  };
  // The app calling /api/<method>: the first matching route decides; a fulfilled 429 also reaches the
  // response listeners, as a real one would.
  const injectedBodies: (string | undefined)[] = [];
  const forwarded: string[] = []; // the calls a forwarding intercept sent on before answering
  const answered: string[] = []; // fetch, then fulfil: the order a route saw
  let fetchFails = false;
  let pageGone = false; // a step left the page: Playwright refuses to answer its requests
  const call = async (method: string): Promise<number | 'real' | 'dropped'> => {
    const url = `https://dev.aperture.rahuldatta.dev/api/${method}`;
    const hit = [...routes].reverse().find((x) => x.match(new URL(url))); // Playwright: last registered wins
    if (!hit) return 'real';
    let out: number | 'real' | 'dropped' = 'real';
    const request = {
      url: () => url,
      method: () => 'POST',
      postData: () => null,
      response: async () => null,
    };
    await hit.handler({
      request: () => request,
      continue: async () => void (out = 'real'),
      fallback: async () => void (out = 'real'),
      fetch: async () => {
        answered.push('fetch');
        if (fetchFails) throw new Error('net::ERR_CONNECTION_RESET');
        forwarded.push(method);
        return { dispose: async () => void answered.push('dispose') };
      },
      abort: async () => {
        out = 'dropped';
        // Playwright fails the route's own request object: the one the harness marked as injected.
        const failed = Object.assign(request, {
          failure: () => ({ errorText: 'net::ERR_FAILED' }),
        });
        for (const l of failedListeners) l(failed);
      },
      fulfill: async ({ status, body }) => {
        if (pageGone) throw new Error('route.fulfill: the request is gone');
        answered.push('fulfill');
        out = status;
        injectedBodies.push(body);
        respond(`/api/${method}`, status, request);
      },
    });
    return out;
  };
  const api: ApiClient = {
    reads: {
      listTasks: async () => [...tasks.values()],
      listBacklog: async () => [],
      getSettings: async () => ({ ...settings, ...reminders }),
      getFluxWeekNote: async () => null,
      listRunningSessions: async () => [],
      listSessionsForDay: async () => [],
      getTask: async (id) => tasks.get(id) ?? null,
      listCategories: async () => [...categories.values()],
      parseTask: async () => ({ ok: false as const, reason: 'unavailable' }),
      listPlansForDay: async () => [],
      listHabits: async () => [],
      listRolls: async () => [],
      listSittings: async () => [],
      getCoachToday: async () => {
        throw new Error('unused');
      },
      listProblemRecords: async () => [],
      getCoachStats: async () => ({
        attempts: 0,
        firstTry: { hit: 0, of: 0 },
        resolve: { hit: 0, of: 0 },
        ranking: [],
        patterns: [],
      }),
      listCoachAttempts: async () => {
        coach.reads++;
        coach.onRead?.();
        const lag = coach.reads <= coach.lagReads ? coach.lagging : new Set<string>();
        return [...coach.attempts]
          .filter((id) => !lag.has(id))
          .map((id) => ({
            id,
            slug: 's',
            day: 'd',
            outcome: 'clean',
            help: 'none',
          }));
      },
      listMocks: async () => [...mocks.values()],
      getCoachFocusRow: async () => {
        coach.focusReads++;
        return coach.focus ? ({} as never) : null;
      },
      getCoachDay: async () => null,
      listCoachVoids: async () => [],
      draftSittingReview: async () => {
        throw new Error('unused');
      },
      getSitting: async () => {
        throw new Error('unused');
      },
      listSittingReplay: async () => [],
      legacyWriteProbe: async () => {
        throw new Error('unused');
      },
      listHabitChecks: async () => [],
      getDay: async () => {
        throw new Error('unused');
      },
      listFluxSets: async () => [...fluxSets.values()],
      getFluxSet: async (id) => fluxSets.get(id) ?? null,
      exportLogEntries: async () => [...logEntries.values()],
      listLogEntries: async (day) => [...logEntries.values()].filter((e) => e.day === day),
      listLogRange: async () => [...logEntries.values()],
      listStories: async () => [...stories.values()],
      listAttachments: async () => [],
      getAttachmentDownloadUrl: async () => {
        throw new Error('unused');
      },
      listSeries: async () => [],
      probePresigned: async () => {
        throw new Error('unused');
      },
      listPlaces: async () => [...places.values()],
      listPlaceTasks: async () => {
        throw new Error('unused');
      },
      getPlaceTokenStatus: async () => ({
        active: placeToken.active,
        createdAt: null,
        lastUsedAt: null,
        hint: null,
        readsToday: 0,
      }),
      listScopedTokens: async () => [...scopedTokens.values()],
      listAllScopedTokens: async () => [...scopedTokens.values()],
      getFuelDay: async (day) => fuelView(day),
      listFuelDays: async () => [],
      searchFoods: async () =>
        [...fuel.foods].map(
          (id) => ({ id, name: id, brand: null, isUsual: false, allergens: null }) as DevFood,
        ),
      foodsMissingAllergens: async () => [],
      listUsuals: async () => [],
      getNutritionTargets: async () => ({
        live: null,
        versions: [...fuel.targets].map((id) => ({ id }) as DevTargets),
      }),
      getNutritionProfile: async () => ({
        allergens: fuel.allergens,
        allergenNotes: '',
        dietNotes: '',
        activityNote: fuel.activityNote,
      }),
      listWeights: unused,
      getBodySummary: unused,
      getPushStatus: async () => ({
        configured: true,
        vapidPublicKey: 'B',
        devices: [...pushDevices].map((id) => ({
          id,
          label: 'x',
          createdAt: 0,
          lastOkAt: null,
          lastError: null,
          lastErrorAt: null,
        })),
        removedDeviceIds: [...pushRemoved],
        poller: { lastRunAt: null, lastSentAt: null, lastError: null, lastErrorAt: null },
      }),
      getCalibration: async () => [],
      placeDigestRaw: async () => {
        throw new Error('unused');
      },
      listFinanceTransactions: async () => [...finance.rows.values()],
      getFinanceTransaction: async (id) => finance.rows.get(id) ?? null,
      listFinanceRules: async () => [...finance.rules.values()],
      getFinanceOverview: async () => {
        throw new Error('unused');
      },
      getCatalogStatus: async () => {
        throw new Error('unused');
      },
    },
    writes: {
      startCatalogImport: async () => {
        throw new Error('unused');
      },
      backfillTasks: async () => {
        throw new Error('unused');
      },
      updateSettings: async (patch) => {
        settings = { ...settings, ...patch };
        return settings;
      },
      stopSession: async () => {
        throw new Error('unused');
      },
      createTask: async () => {
        throw new Error('unused');
      },
      createSeriesExpectingRefusal: async () => {
        throw new Error('unused');
      },
      createTaskExpectingRefusal: async () => {
        throw new Error('unused');
      },
      startSession: async () => {
        throw new Error('unused');
      },
      recordFluxSet: async () => {
        throw new Error('unused');
      },
      setTaskActual: async () => {
        throw new Error('unused');
      },
      setTaskEstimate: async () => {
        throw new Error('unused');
      },
      recordPlaceTokenMint: () => {
        throw new Error('unused');
      },
      createAttachment: async () => {
        throw new Error('unused');
      },
      deleteAttachment: async () => {
        throw new Error('unused');
      },
      deleteFluxSet: async (id) => {
        fluxDeleted.push(id);
        fluxSets.delete(id);
      },
      createLogEntry: async () => {
        throw new Error('unused');
      },
      createStory: async () => {
        throw new Error('unused');
      },
      rpcRaw: async () => {
        throw new Error('unused');
      },
      updateStory: async () => {
        throw new Error('unused');
      },
      deleteStory: async (id) => {
        storiesDeleted.push(id);
        stories.delete(id);
      },
      deleteLogEntry: async (id) => {
        logDeleted.push(id);
        logEntries.delete(id);
      },
      setLogEntryPrivate: async () => {
        throw new Error('unused');
      },
      updateLogEntry: async () => {
        throw new Error('unused');
      },
      deleteTask: async (id) => {
        deleted.push(id);
        tasks.delete(id);
      },
      upsertPlan: async () => {
        throw new Error('unused');
      },
      removePlan: async () => {
        throw new Error('unused');
      },
      transitionTask: async () => {
        throw new Error('unused');
      },
      upsertRoll: async () => {
        throw new Error('unused');
      },
      archiveRoll: async () => {
        throw new Error('unused');
      },
      linkLeetcodeRoll: async () => {
        throw new Error('unused');
      },
      lcSittingStart: async () => {
        throw new Error('unused');
      },
      lcSittingEvents: async () => {
        throw new Error('unused');
      },
      lcSittingEventsToUnknown: async () => {
        throw new Error('unused');
      },
      finishTask: async () => {
        throw new Error('unused');
      },
      deleteSitting: async () => {
        throw new Error('unused');
      },
      setSittingPrepTarget: async () => {
        throw new Error('unused');
      },
      setSittingReview: async () => {
        throw new Error('unused');
      },
      setSittingReviewToUnknown: async () => {
        throw new Error('unused');
      },
      removeSitting: async () => {
        throw new Error('unused');
      },
      setRollActive: async () => {
        throw new Error('unused');
      },
      upsertHabit: async () => {
        throw new Error('unused');
      },
      archiveHabit: async () => {
        throw new Error('unused');
      },
      checkHabit: async () => {
        throw new Error('unused');
      },
      uncheckHabit: async () => {
        throw new Error('unused');
      },
      setDayCapacity: async () => {
        throw new Error('unused');
      },
      setDayIntent: async () => {
        throw new Error('unused');
      },
      createSeries: async () => {
        throw new Error('unused');
      },
      deleteSeries: async () => {
        throw new Error('unused');
      },
      deleteOccurrence: unused,
      editSeries: unused,
      upsertPlace: async () => {
        throw new Error('unused');
      },
      deletePlace: async (id) => {
        placesDeleted.push(id);
        places.delete(id);
      },
      rotatePlaceToken: async () => {
        throw new Error('unused');
      },
      mintScopedToken: async () => {
        throw new Error('unused');
      },
      revokeScopedToken: async (id) => {
        scopedRevoked.push(id);
        scopedTokens.delete(id);
      },
      // Fuel: cleanup's removals only — a scenario here puts rows in `fuel` and ledgers them by hand.
      logFood: unused,
      updateFoodEntry: unused,
      upsertFood: unused,
      setNutritionTargets: unused,
      setFoodDay: unused,
      setNutritionProfile: unused,
      importFuel: unused,
      stepsRaw: unused,
      recordFuelDay: () => undefined,
      recordFuelProfile: () => undefined,
      recordFuelBody: () => '',
      setCheckin: unused,
      setWeighIn: unused,
      logActivity: unused,
      updateActivity: unused,
      deleteActivity: async (id) => {
        fuel.removed.push(id);
        fuel.activities.delete(id.split(':').slice(1).join(':'));
        return { view: fuelView(id.split(':')[1]!), created: [], warnings: [] };
      },
      clearFuelBody: async (id) => {
        fuel.removed.push(id);
        const day = id.slice(id.lastIndexOf(':') + 1);
        fuel.weighed.delete(day);
        fuel.checkedIn.delete(day);
      },
      deleteFoodEntry: async (id) => {
        fuel.removed.push(id);
        fuel.entries.delete(id.split(':').slice(1).join(':'));
        return { view: fuelView(id.split(':')[1]!), created: [], warnings: [] };
      },
      deleteFood: async (id) => {
        fuel.removed.push(id);
        fuel.foods.delete(id.slice('fuel-food:'.length));
      },
      deleteNutritionTargets: async (id) => {
        fuel.removed.push(id);
        fuel.targets.delete(id.slice('fuel-targets:'.length));
      },
      clearFuelDay: async (id) => {
        fuel.removed.push(id);
        fuel.notes.delete(id.slice(id.lastIndexOf(':') + 1));
      },
      blankFuelProfile: async (id) => {
        fuel.removed.push(id);
        fuel.allergens = [];
        fuel.activityNote = '';
      },
      captureRaw: async () => {
        throw new Error('unused');
      },
      revokePlaceToken: async () => {
        placeToken.revokes++;
        placeToken.active = false;
      },
      recordFinanceBucket: () => {
        throw new Error('unused');
      },
      recordFinanceLink: () => {
        throw new Error('unused');
      },
      recordFinanceMark: () => {
        throw new Error('unused');
      },
      recordFinanceSplit: () => {
        throw new Error('unused');
      },
      recordFinanceRule: () => {
        throw new Error('unused');
      },
      recordFinanceRuleIntent: () => {
        throw new Error('unused');
      },
      linkFinanceRefund: async () => {
        throw new Error('unused');
      },
      refuseFinanceSplit: async () => {
        throw new Error('unused');
      },
      refuseFinanceBucket: async () => {
        throw new Error('unused');
      },
      refuseFinanceRefundParts: async () => {
        throw new Error('unused');
      },
      unsetFinanceSplit: async (id) => {
        finance.unsplit.push(id);
        const row = finance.rows.get(id.split(':')[2]!);
        if (row) Object.assign(row, { splits: null, bucket: null });
      },
      unsetFinanceBucket: async (id) => {
        finance.unset.push(id);
        const row = finance.rows.get(id.split(':')[2]!);
        if (row) row.bucket = null;
      },
      unlinkFinanceRefund: async (id) => {
        finance.unlinked.push(id);
        const row = finance.rows.get(id.split(':')[2]!);
        if (row) Object.assign(row, { refundOfId: null, refundParts: null });
      },
      unmarkFinancePeriodStart: async (id) => {
        finance.unmarked.push(id);
        const row = finance.rows.get(id.split(':')[2]!);
        if (row) row.startsPeriod = false;
      },
      upsertFinanceRule: async () => {
        throw new Error('unused');
      },
      deleteFinanceRule: async (id) => {
        finance.rulesDeleted.push(id);
        finance.rules.delete(id);
      },
      upsertCategory: async () => {
        throw new Error('unused');
      },
      setCategoryArea: async () => {
        throw new Error('unused');
      },
      deleteCategory: async (id) => {
        // As the server: refused while a task is on it (backend.ts deleteCategory, no reassign).
        if ([...tasks.values()].some((t) => t.categoryId === id))
          throw new Error('deleteCategory → HTTP 400: {"error":"Category has references"}');
        categoriesDeleted.push(id);
        categories.delete(id);
      },
      subscribePush: async () => {
        throw new Error('unused');
      },
      unsubscribePush: async (id) => {
        pushDevices.delete(id);
        pushRemoved.push(id);
      },
      sendTestPush: async () => {
        throw new Error('unused');
      },
      setReminderSettings: async (patch) => {
        reminderWrites.push(patch);
        Object.assign(reminders, patch);
      },
      reopenSitting: async () => {
        throw new Error('unused');
      },
      patchSittingReview: async () => {
        throw new Error('unused');
      },
      deleteMock: async (id) => {
        mocksDeleted.push(id);
        mocks.delete(id);
      },
      deleteCoachAttempt: async (id) => {
        coach.deletes.push(id);
        if (coach.onDelete?.(id) !== 'keep') coach.attempts.delete(id);
      },
      restoreCoachSlot: async () => {
        throw new Error('unused');
      },
      clearCoachFloor: async () => {
        throw new Error('unused');
      },
      clearCoachFocus: async () => {
        coach.focus = false;
      },
      setCoachFloor: async () => {
        throw new Error('unused');
      },
      setCoachFocus: async () => {
        throw new Error('unused');
      },
      recordCoachPickFocus: () => {
        throw new Error('unused');
      },
      startCoachPick: async () => {
        throw new Error('unused');
      },
      logCoachAttempts: async () => {
        throw new Error('unused');
      },
      restoreReminderToggles: async () => {
        reminderWrites.push({ ...REMINDERS_RESTORED });
        Object.assign(reminders, REMINDERS_RESTORED);
      },
      recordReminderToggles: () => {
        throw new Error('unused');
      },
      subscribePushExpectingRefusal: async () => {
        throw new Error('unused');
      },
      subscribeHarnessPush: async () => {
        throw new Error('unused');
      },
      removeHarnessStray: async () => {
        throw new Error('unused');
      },
      setTaskDue: async () => {
        throw new Error('unused');
      },
    },
    throttles: () => 0,
  };
  const shells = [...(opts.shells ?? [shell(SHA)])];
  const browser: BrowserSession = {
    page,
    // Far from expiry, like the MCP session below; the token-renewal tests set their own.
    signIn: async () => ({ accessToken: 'tok', expiresAt: 1e10, email: 'x', sub: 's' }),
    readSession: async () => null,
    // Far from expiry; a test overrides it to check the MCP sign-in's failure path.
    signInMcp: async () => ({
      accessToken: 'mcp',
      expiresAt: 1e10,
      email: 'x',
      sub: 's',
      clientId: 'claude',
    }),
    close: async () => undefined,
  };
  // A fake MCP client whose one read reads the token, so an expired token fails the step that uses it.
  const mcp = (token: () => string) =>
    ({
      reads: { toolsList: async () => [token()] },
      writes: {},
    }) as unknown as McpClient;
  return {
    tasks,
    deleted,
    fluxSets,
    categories,
    categoriesDeleted,
    fluxDeleted,
    logEntries,
    logDeleted,
    stories,
    storiesDeleted,
    mocks,
    mocksDeleted,
    coach,
    places,
    placesDeleted,
    placeToken,
    scopedTokens,
    scopedRevoked,
    fuel,
    finance,
    pushDevices,
    pushRemoved,
    reminders,
    reminderWrites,
    uiCreate,
    uiPlace,
    uiMint,
    uiImport,
    respond,
    requestFailed,
    consoleError,
    call,
    injectedBodies,
    forwarded,
    answered,
    failFetch: () => void (fetchFails = true),
    leavePage: () => void (pageGone = true),
    routes,
    gotos,
    api,
    mcp,
    browser,
    fetchShell: async () => (shells.length > 1 ? shells.shift()! : shells[0]!),
  };
}

function deps(
  w: ReturnType<typeof world>,
  scenarios: Scenario[],
  ledger = memLedger(),
  over: Partial<PipelineDeps> = {},
): PipelineDeps {
  let t = 0;
  return {
    runId: 'run1',
    tier: 'full',
    expectedSha: SHA,
    scenarios,
    ledger,
    shotsDir: '/nonexistent',
    fetchShell: w.fetchShell,
    openBrowser: async () => w.browser,
    makeApi: () => w.api,
    makeMcp: w.mcp,
    now: () => (t += 10),
    log: () => undefined,
    sleep: async () => undefined,
    ...over,
  };
}

const scenario =
  (...runs: ((w: ReturnType<typeof world>, ctx: Ctx) => Promise<void>)[]) =>
  (w: ReturnType<typeof world>): Scenario => ({
    id: 'sc',
    title: 'sc',
    tiers: ['full'],
    rows: [],
    steps: runs.map((run, i) => ({
      id: `s${i}`,
      title: `step ${i}`,
      entry: 'api',
      run: (ctx) => run(w, ctx),
    })),
  });

describe('runPipeline', () => {
  it('PASS: records UI-created ids, deletes them, verifies none left', async () => {
    const w = world();
    const ledger = memLedger();
    const r = await runPipeline(deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)], ledger));
    expect(r.status).toBe('PASS');
    expect(r.created).toEqual([
      { id: 't1', via: 'ui:createTask', title: undefined, final: 'deleted' },
    ]);
    expect(w.tasks.size).toBe(0);
    expect(ledger.entries.map((e) => e.op)).toEqual(['run-start', 'created', 'deleted', 'run-end']);
    expect(exitCode(r)).toBe(0);
  });

  it('splits its time into phases (heavy.sh’s devcheck field), which never add up past durationMs', async () => {
    const w = world();
    const r = await runPipeline(
      deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)], memLedger()),
    );
    const p = r.phases!;
    expect(Object.keys(p)).toEqual(['deployWaitMs', 'openMs', 'setupMs', 'stepsMs', 'cleanupMs']);
    for (const v of Object.values(p)) expect(v).toBeGreaterThanOrEqual(0);
    expect(p.setupMs).toBeGreaterThan(0); // sign-in and baselines read the clock
    expect(p.stepsMs).toBeGreaterThan(0);
    expect(p.cleanupMs).toBeGreaterThan(0);
    const sum = Object.values(p).reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(r.durationMs);
    expect(r.durationMs - sum).toBeLessThanOrEqual(10); // the one tick of the fake clock after the last phase
  });

  it('a crash before the steps still splits its time: the steps phase stays 0, cleanup still counts', async () => {
    const w = world();
    const r = await runPipeline(
      deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)], memLedger(), {
        openBrowser: async () => Promise.reject(new Error('chromium died')),
      }),
    );
    expect(r.status).toBe('CRASH');
    const p = r.phases!;
    expect(p.stepsMs).toBe(0);
    expect(p.setupMs).toBe(0);
    expect(p.openMs).toBeGreaterThan(0);
    expect(p.cleanupMs).toBeGreaterThan(0);
    expect(Object.values(p).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(r.durationMs);
  });

  it('park: after the build check, the page waits on the parking path before any step runs', async () => {
    const w = world();
    let atStep: string[] = [];
    const s = scenario(async () => void (atStep = [...w.gotos]))(w);
    const r = await runPipeline(deps(w, [s], memLedger(), { park: '/api/health' }));
    expect(r.status).toBe('PASS');
    expect(atStep).toEqual([`${targetOrigin()}/api/health`]);
  });

  it('a failed step on a parked page takes no page shot: the parking page is no evidence', async () => {
    const w = world();
    const boom = scenario(async () => {
      throw new Error('boom');
    })(w);
    const r = await runPipeline(deps(w, [boom], memLedger(), { park: '/api/health' }));
    expect(r.steps[0]).toMatchObject({ status: 'fail', error: 'boom' });
    expect(r.steps[0]!.shot).toBeUndefined();
    expect(r.shots.filter((f) => f.includes('-fail-'))).toEqual([]);
  });

  it('no park, no navigation of its own; a failed build check never parks', async () => {
    const w = world();
    await runPipeline(deps(w, [scenario(async () => undefined)(w)]));
    expect(w.gotos).toEqual([]);
    const stale = world({ inPage: ['b'.repeat(40)] });
    const r = await runPipeline(
      deps(stale, [scenario(async () => undefined)(stale)], memLedger(), { park: '/api/health' }),
    );
    expect(r.codes).toContain('BUILD_MISMATCH_IN_PAGE');
    expect(stale.gotos).toEqual([]);
  });

  it('ctx.testUser is the lane’s user: the original by default', async () => {
    const w = world();
    const seen: string[] = [];
    const s = scenario(async (_x, ctx) => void seen.push(ctx.testUser))(w);
    await runPipeline(deps(w, [s]));
    await runPipeline(deps(w, [s], memLedger(), { testUser: TEST_USERS.web }));
    expect(seen).toEqual([TEST_USER_EMAIL, TEST_USERS.web]);
  });

  it('a leftover short work block from a killed run is put back before any step', async () => {
    const w = world();
    await w.api.writes.updateSettings({ pomodoroWorkMin: 1 });
    let seen = 0;
    const s = scenario(async () => {
      seen = (await w.api.reads.getSettings()).pomodoroWorkMin;
    })(w);
    await runPipeline(deps(w, [s], memLedger()));
    expect(seen).toBe(25);
  });

  it('the coach’s AI pick is off before any step, whatever the row held (absent reads as on)', async () => {
    for (const held of [undefined, true, false]) {
      const w = world();
      if (held !== undefined) await w.api.writes.updateSettings({ coachAiPick: held });
      const patches: unknown[] = [];
      const update = w.api.writes.updateSettings;
      w.api.writes.updateSettings = async (patch) => {
        patches.push(patch);
        return update(patch);
      };
      let seen: boolean | undefined;
      const s = scenario(async () => {
        seen = (await w.api.reads.getSettings()).coachAiPick;
      })(w);
      await runPipeline(deps(w, [s], memLedger()));
      expect(seen).toBe(false);
      // Written only when it wasn't off already, and in the one baseline write.
      expect(patches).toEqual(held === false ? [] : [{ coachAiPick: false }]);
    }
  });

  it('one baseline write puts back both the work block and the AI pick', async () => {
    const w = world();
    await w.api.writes.updateSettings({ pomodoroWorkMin: 1, coachAiPick: true });
    const patches: unknown[] = [];
    const update = w.api.writes.updateSettings;
    w.api.writes.updateSettings = async (patch) => {
      patches.push(patch);
      return update(patch);
    };
    await runPipeline(deps(w, [scenario(async () => undefined)(w)], memLedger()));
    expect(patches).toEqual([{ pomodoroWorkMin: 25, coachAiPick: false }]);
  });

  it('a plan mode a killed run left goes back to auto in the baseline write', async () => {
    const w = world();
    await w.api.writes.updateSettings({ coachPlanMode: 'catch-up', coachAiPick: false });
    const patches: unknown[] = [];
    const update = w.api.writes.updateSettings;
    w.api.writes.updateSettings = async (patch) => {
      patches.push(patch);
      return update(patch);
    };
    let seen: string | undefined;
    const s = scenario(async () => {
      seen = (await w.api.reads.getSettings()).coachPlanMode;
    })(w);
    await runPipeline(deps(w, [s], memLedger()));
    expect(seen).toBe('auto');
    expect(patches).toEqual([{ coachPlanMode: 'auto' }]);
  });

  it('records every 429 by method (or path), and nothing else', async () => {
    const w = world();
    const sc = scenario(async (x) => {
      x.respond('/api/listTasks', 429);
      x.respond('/api/getDay', 200);
      x.respond('/assets/index.js', 429);
      x.respond('/api/getDay', 429);
      x.respond('https://cdn.example.com/api/listTasks', 429);
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.throttled).toEqual([
      '/api/listTasks',
      '/assets/index.js',
      '/api/getDay',
      'cdn.example.com/api/listTasks',
    ]);
  });

  it('a failed step skips the rest of its scenario, and cleanup still runs', async () => {
    const w = world();
    const sc = scenario(
      async (x) => void x.uiCreate('a'),
      async () => {
        throw new Error('boom');
      },
      async (x) => void x.uiCreate('never'),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.steps.map((s) => s.status)).toEqual(['pass', 'fail', 'skipped']);
    expect(r.status).toBe('FAIL');
    expect(r.codes).toEqual(['STEP_FAILED']);
    expect(r.failures).toEqual([]);
    expect(w.deleted).toEqual(['t1']);
    expect(exitCode(r)).toBe(1);
  });

  it('a failed step is shot — unless it failed with a secret on screen (hidingSecret): blanked, no shot', async () => {
    const w = world();
    const plain = scenario(async () => {
      throw new Error('boom');
    })(w);
    const secret = {
      ...scenario(async (_x, ctx) =>
        hidingSecret(ctx.page, async () => {
          throw new Error('the reveal never closed');
        }),
      )(w),
      id: 'sc2',
    };
    const r = await runPipeline(deps(w, [plain, secret]));
    expect(r.steps.map((s) => [s.scenario, s.status, s.error])).toEqual([
      ['sc', 'fail', 'boom'],
      ['sc2', 'fail', 'the reveal never closed'],
    ]);
    expect(r.steps[0]!.shot).toBe('sc-s0-fail-light.png');
    expect(r.steps[1]!.shot).toBeUndefined();
    expect(r.shots.filter((f) => f.startsWith('sc2-'))).toEqual([]);
    expect(w.gotos).toEqual(['about:blank']);
  });

  it('a secret-bearing failure leaves its token out of the report: the call log’s preview is scrubbed', async () => {
    const w = world();
    const token = `apc_${'Ab3_-'.repeat(8)}xyz`;
    const sc = scenario(async (_x, ctx) =>
      hidingSecret(ctx.page, async () => {
        const err = new TypeError(
          `locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for textbox "${token}"`,
        );
        err.stack = `${err.name}: ${err.message}\n    at reveal (siri-capture.ts:1:1)`;
        throw err;
      }),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    const error = r.steps[0]!.error!;
    expect(error).toContain('waiting for textbox "[token]"');
    expect(JSON.stringify(r)).not.toContain(token);
    expect(r.steps[0]!.shot).toBeUndefined();
  });

  it('scrubSecrets blanks every device-token shape and keeps the error’s class, name and stack shape', async () => {
    const place = `apl_${'p'.repeat(43)}`;
    const err = new RangeError(`a ${place} and apc_short`);
    err.stack = `RangeError: a ${place} and apc_short\n    at x (y.ts:1:1)`;
    const caught = await hidingSecret({ goto: async () => undefined }, async () => {
      throw err;
    }).catch((e: unknown) => e as Error);
    expect(caught).toBe(err);
    expect(caught).toBeInstanceOf(RangeError);
    expect(caught.message).toBe('a [token] and apc_short'); // too short to be a token: kept
    expect(caught.stack).toBe('RangeError: a [token] and apc_short\n    at x (y.ts:1:1)');
    expect(scrubSecrets(`x apt_${'t'.repeat(20)} y`)).toBe('x [token] y');
  });

  it('a task gone before cleanup (deleted with its parent) is "gone", not a leftover', async () => {
    const w = world();
    const r = await runPipeline(
      deps(w, [
        scenario(async (x) => {
          const id = x.uiCreate('part');
          x.tasks.delete(id);
        })(w),
      ]),
    );
    expect(r.status).toBe('PASS');
    expect(r.created[0]!.final).toBe('gone');
    expect(w.deleted).toEqual([]);
  });

  it('a create still in flight when its step fails is waited for and cleaned up', async () => {
    const w = world();
    let answer!: () => void;
    const late = new Promise<void>((res) => (answer = res));
    const sc = scenario(async (x) => {
      x.uiCreate('slow', late);
      setTimeout(answer, 5); // the response lands after the step has already thrown
      throw new Error('step timed out');
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.created.map((c) => [c.id, c.final])).toEqual([['t1', 'deleted']]);
    expect(w.tasks.size).toBe(0);
  });

  it('a create that never answers is a possible leak — LEFTOVERS', async () => {
    const w = world();
    const sc = scenario(async (x) => void x.uiCreate('lost', 'never'))(w);
    const r = await runPipeline(deps(w, [sc], memLedger(), { responseWaitMs: 5 }));
    expect(r.orphanIntents).toEqual(['ui:createTask sent, no response within the wait']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.failures).toEqual([
      {
        code: 'LEFTOVERS',
        message: 'create sent, id never recorded: ui:createTask sent, no response within the wait',
      },
      { code: 'LEFTOVERS', message: 'appeared during the run, not in the ledger: t1' }, // the one that landed
    ]);
  });

  it('a task that appears during the run without a ledger entry fails it, and is not deleted', async () => {
    const w = world();
    const sc = scenario(
      async (x) => void x.tasks.set('ghost', { id: 'ghost', title: 'from getDay' }),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.appeared).toEqual(['ghost']);
    expect(r.codes).toEqual(['LEFTOVERS']);
    expect(r.failures).toEqual([
      { code: 'LEFTOVERS', message: 'appeared during the run, not in the ledger: ghost' },
    ]);
    expect(w.deleted).toEqual([]);
  });

  it('a page session that is no longer the test user stops cleanup with WRONG_USER', async () => {
    const w = world();
    let ran = false;
    w.browser.readSession = async () =>
      ran ? Promise.reject(new DevcheckError('WRONG_USER', 'x')) : null;
    const sc = scenario(async (x) => {
      await x.uiCreate('a');
      ran = true;
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.codes).toContain('WRONG_USER');
    expect(r.failures).toEqual([{ code: 'WRONG_USER', message: 'x' }]);
    expect(w.deleted).toEqual([]);
  });

  it('each step runs on the token the page holds now, renewed mid-run', async () => {
    const w = world();
    const seen: string[] = [];
    let token: () => string = () => '';
    w.browser.readSession = async () =>
      seen.length ? { accessToken: 'renewed', expiresAt: 2e10, email: 'x', sub: 's' } : null;
    const base = scenario(async () => void seen.push(token()))(w);
    const sc = { ...base, steps: [base.steps[0]!, { ...base.steps[0]!, id: 'second' }] };
    const r = await runPipeline({
      ...deps(w, [sc]),
      makeApi: (t) => {
        token = t;
        return w.api;
      },
    });
    expect(r.steps.map((x) => x.status)).toEqual(['pass', 'pass']);
    expect(seen).toEqual(['tok', 'renewed']);
  });

  describe('a step that outlives its token', () => {
    // The session expires at 1000 s; the clock is the test's. Each call is what api.ts backoff does per
    // request: await fresh, then read the token.
    // Cleanup's deleteTask goes through it too, recorded as `del:<token>`.
    const setup = (
      w: ReturnType<typeof world>,
      ...steps: ((call: () => Promise<string>) => Promise<void>)[]
    ) => {
      let t = 0;
      const seen: string[] = [];
      let call: () => Promise<string> = async () => '';
      w.browser.signIn = async () => ({
        accessToken: 'tok',
        expiresAt: 1000,
        email: 'x',
        sub: 's',
      });
      const run = () =>
        runPipeline({
          ...deps(w, [scenario(...steps.map((f) => async () => f(call)))(w)]),
          now: () => t,
          makeApi: (token, fresh) => {
            call = async () => {
              await fresh();
              seen.push(token());
              return token();
            };
            const del = w.api.writes.deleteTask;
            w.api.writes.deleteTask = async (id) => {
              await fresh();
              seen.push(`del:${token()}`);
              return del(id);
            };
            // The end sweep's read, as on dev: through fresh, unrecorded in `seen`.
            const list = w.api.reads.listTasks;
            w.api.reads.listTasks = async () => {
              await fresh();
              return list();
            };
            return w.api;
          },
        });
      return { seen, run, at: (ms: number) => void (t = ms) };
    };

    it('an API call near expiry runs on the session the page renewed', async () => {
      const w = world();
      let renewed = false;
      w.browser.readSession = async () =>
        renewed ? { accessToken: 'renewed', expiresAt: 5000, email: 'x', sub: 's' } : null;
      const { seen, run, at } = setup(w, async (call) => {
        await call();
        at(950_000); // 50 s left, while the page sat idle and renewed itself
        renewed = true;
        await call();
      });
      const r = await run();
      expect(r.steps[0]?.status).toBe('pass');
      expect(seen).toEqual(['tok', 'renewed']);
    });

    it('when the page has not renewed, the harness refreshes once, shared by parallel calls', async () => {
      const w = world();
      const refresh = vi.fn(async () => ({
        accessToken: 'refreshed',
        expiresAt: 5000,
        email: 'x',
        sub: 's',
      }));
      w.browser.refreshSession = refresh;
      // The page still holds the expired token, before every step and at cleanup alike.
      w.browser.readSession = async () => ({
        accessToken: 'tok',
        expiresAt: 1000,
        email: 'x',
        sub: 's',
      });
      const { seen, run, at } = setup(
        w,
        async (call) => {
          at(950_000);
          await Promise.all([call(), call()]);
        },
        async (call) => void (await call()),
      );
      const r = await run();
      expect(r.steps.map((x) => x.status)).toEqual(['pass', 'pass']);
      expect(seen).toEqual(['refreshed', 'refreshed', 'refreshed']);
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('a refreshed session that is not the test user fails the step, sending nothing', async () => {
      const w = world();
      w.browser.refreshSession = async () => Promise.reject(new DevcheckError('WRONG_USER', 'x'));
      const { seen, run, at } = setup(w, async (call) => {
        at(950_000);
        await call();
      });
      const r = await run();
      expect(seen).toEqual([]);
      expect(r.steps[0]?.status).toBe('fail');
      expect(r.steps[0]?.error).toMatch(/WRONG_USER/);
    });

    it('without a refresh path (the local check), a near-expiry call goes on the token in hand', async () => {
      const w = world();
      const { seen, run, at } = setup(w, async (call) => {
        at(950_000);
        await call();
      });
      const r = await run();
      expect(r.steps[0]?.status).toBe('pass');
      expect(seen).toEqual(['tok']);
    });

    it("cleanup's delete after a step that outlived the token carries the refreshed one", async () => {
      const w = world();
      w.browser.refreshSession = async () => ({
        accessToken: 'refreshed',
        expiresAt: 5000,
        email: 'x',
        sub: 's',
      });
      const { seen, run, at } = setup(w, async () => {
        await w.uiCreate('a');
        at(1_200_000); // the step ran past the token's hour
      });
      const r = await run();
      expect(r.codes).toEqual([]);
      expect(w.deleted).toHaveLength(1);
      expect(seen).toEqual(['del:refreshed']);
    });

    it('a failed refresh lets a token with life left go out, and fails one that has none', async () => {
      const w = world();
      w.browser.refreshSession = async () =>
        Promise.reject(new DevcheckError('AUTH_REJECTED', 'r'));
      const { seen, run, at } = setup(w, async (call) => {
        await w.uiCreate('a');
        at(950_000);
        await call(); // 50 s left: goes out on the token in hand
        at(1_200_000);
      });
      const r = await run();
      expect(r.steps[0]?.status).toBe('pass');
      expect(seen).toEqual(['tok']);
      // Cleanup's delete stops at its first read, never sent, and the end sweep's read fails naming why,
      // not a crash.
      expect(r.status).toBe('FAIL');
      expect(r.codes).toEqual(expect.arrayContaining(['LEFTOVERS', 'AUTH_REJECTED']));
      expect(r.failures.some((f) => f.message.startsWith('cleanup: '))).toBe(true);
      expect(
        r.failures.some((f) => f.message.startsWith('cleanup stopped before the leak check')),
      ).toBe(true);
      expect(w.deleted).toEqual([]);
    });

    it('far from expiry, a call reads nothing from the page', async () => {
      const w = world();
      let reads = 0;
      w.browser.readSession = async () => {
        reads++;
        return null;
      };
      let during = -1;
      const { run } = setup(w, async (call) => {
        const before = reads;
        await call();
        await call();
        during = reads - before;
      });
      await run();
      expect(during).toBe(0);
    });
  });

  it('a page session that stopped being the test user mid-run fails the step before it runs', async () => {
    const w = world();
    let ran = false;
    w.browser.readSession = async () => Promise.reject(new DevcheckError('WRONG_USER', 'x'));
    const r = await runPipeline(deps(w, [scenario(async () => void (ran = true))(w)]));
    expect(ran).toBe(false);
    expect(r.codes).toContain('WRONG_USER');
    expect(r.steps[0]?.status).toBe('fail');
  });

  it('a swept id that survives its delete is a leftover', async () => {
    const w = world({ existing: ['old1'] });
    w.api.writes.deleteTask = async () => undefined;
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'old1' }]);
    const r = await runPipeline(deps(w, [], ledger));
    expect(r.created).toEqual([{ id: 'old1', via: 'swept', final: 'left' }]);
    expect(r.codes).toEqual(['LEFTOVERS']);
    expect(r.failures).toEqual([{ code: 'LEFTOVERS', message: 'left: old1' }]);
  });

  it("never deletes a task whose server-side parts the ledger doesn't know — the cascade would take them", async () => {
    const w = world();
    const sc = scenario(async (x) => {
      const id = x.uiCreate('parent');
      x.tasks.set('users-part', { id: 'users-part', title: 'mine', parentId: id }); // attached outside the ledger
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(w.deleted).toEqual([]);
    expect(r.blockedDeletes).toEqual(['t1 (unrecorded parts: users-part)']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.failures).toEqual([
      { code: 'LEFTOVERS', message: 't1 kept: unrecorded parts users-part' },
      { code: 'LEFTOVERS', message: 'left: t1' },
      { code: 'LEFTOVERS', message: 'appeared during the run, not in the ledger: users-part' },
    ]);
  });

  it('the sweep also refuses to delete a leftover that has unrecorded parts', async () => {
    const w = world({ existing: ['old1'] });
    w.tasks.set('users-part', { id: 'users-part', title: 'mine', parentId: 'old1' });
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'old1' }]);
    const r = await runPipeline(deps(w, [], ledger));
    expect(w.deleted).toEqual([]);
    expect(r.swept).toEqual([]);
    expect(r.blockedDeletes).toEqual(['old1 (unrecorded parts: users-part)']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.failures).toEqual([
      { code: 'LEFTOVERS', message: 'old1 kept: unrecorded parts users-part' },
    ]); // never in `created`, so this is its only line
  });

  it('LEFTOVERS when a delete does not take', async () => {
    const w = world();
    w.api.writes.deleteTask = async () => undefined; // server ignores it
    const r = await runPipeline(deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)]));
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.created[0]!.final).toBe('left');
  });

  it('sweeps a crashed earlier run before the scenarios, and never touches unrecorded tasks', async () => {
    const w = world({ existing: ['old1', 'users-own'] });
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'old1' }]);
    const r = await runPipeline(deps(w, [], ledger));
    expect(r.swept).toEqual(['old1']);
    expect(w.deleted).toEqual(['old1']);
    expect(r.unrecorded).toEqual(['users-own']);
    expect(r.status).toBe('PASS');
  });

  it('a Flux set in the ledger is read back and deleted as a Flux set, never as a task', async () => {
    // A crashed earlier run's set: getTask would say "gone" (no such task) and leave it on dev.
    const w = world();
    w.fluxSets.set('fx-old', {
      id: 'fx-old',
      day: '2026-10-20',
      exerciseId: 'chin-tuck',
      count: 10,
    });
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'fx-old', via: FLUX_SET_VIA }]);
    // And this run's own set, recorded by a scenario.
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'fx-new', via: FLUX_SET_VIA });
      x.fluxSets.set('fx-new', {
        id: 'fx-new',
        day: '2026-10-21',
        exerciseId: 'chin-tuck',
        count: 10,
      });
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.fluxDeleted).toEqual(['fx-old', 'fx-new']);
    expect(w.deleted).toEqual([]);
    expect(r.swept).toEqual(['fx-old']);
    expect(r.created).toEqual([
      { id: 'fx-new', via: FLUX_SET_VIA, title: undefined, final: 'deleted' },
    ]);
    expect(r.status).toBe('PASS');
  });

  it('a log entry is read back and tombstoned as a log entry, never as a task — a crashed run’s too', async () => {
    const w = world();
    const entry = (id: string): DevLogEntry => ({ id, day: '2026-11-05', text: id, createdAt: 0 });
    w.logEntries.set('lg-old', entry('lg-old'));
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'lg-old', via: LOG_VIA }]);
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'lg-new', via: LOG_VIA });
      x.logEntries.set('lg-new', entry('lg-new'));
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.logDeleted).toEqual(['lg-old', 'lg-new']);
    expect(w.deleted).toEqual([]);
    expect(r.swept).toEqual(['lg-old']);
    expect(r.created).toEqual([{ id: 'lg-new', via: LOG_VIA, title: undefined, final: 'deleted' }]);
    expect(r.status).toBe('PASS');
  });

  it('a story is read back and tombstoned as a story, never as a task — a crashed run’s too', async () => {
    const w = world();
    const story = (id: string): DevStory => ({ id, title: id, situation: '' });
    w.stories.set('st-old', story('st-old'));
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'st-old', via: STORY_VIA }]);
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'st-new', via: STORY_VIA });
      x.stories.set('st-new', story('st-new'));
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.storiesDeleted).toEqual(['st-old', 'st-new']);
    expect(w.deleted).toEqual([]);
    expect(r.swept).toEqual(['st-old']);
    expect(r.status).toBe('PASS');
  });

  it('a mock — logged over MCP, or made in the app — is read back and deleted as a mock; a crashed run’s too', async () => {
    const w = world();
    const mock = (id: string): DevMock => ({
      id,
      day: '2026-11-17',
      status: 'done',
      kind: 'human',
      partner: null,
      sittingId: null,
      problemSlug: null,
      scores: { code: 2, solve: 2 },
      notes: null,
    });
    w.mocks.set('mk-old', mock('mk-old'));
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'mk-old', via: MOCK_VIA }]);
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'mk-new', via: UI_MOCK_VIA });
      x.mocks.set('mk-new', mock('mk-new'));
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.mocksDeleted).toEqual(['mk-old', 'mk-new']);
    expect(w.deleted).toEqual([]);
    expect(w.mocks.size).toBe(0);
    expect(r.swept).toEqual(['mk-old']);
    expect(r.status).toBe('PASS');
  });

  it('a place added in Settings is recorded, then deleted as a place (its tasks off the list), never as a task', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      x.uiPlace('Shop');
      x.uiCreate('errand');
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.status).toBe('PASS');
    expect(w.placesDeleted).toEqual(['p1']);
    expect(w.deleted).toEqual(['t2']); // the task first (newest first), the place after
    expect(r.created).toEqual([
      { id: 'p1', via: 'ui:upsertPlace', title: undefined, final: 'deleted' },
      { id: 't2', via: 'ui:createTask', title: undefined, final: 'deleted' },
    ]);
  });

  it('never records a rename of an existing place — cleanup must not delete a place the run didn’t make', async () => {
    const w = world();
    w.places.set('users', { id: 'users', name: 'Home', slug: 'home', lastReadAt: null });
    const r = await runPipeline(
      deps(w, [scenario(async (x) => void x.uiPlace('Home2', 'users'))(w)]),
    );
    expect(r.created).toEqual([]);
    expect(w.placesDeleted).toEqual([]);
    expect(r.unrecorded).toEqual(['users']); // there before the run: reported, not deleted
    expect(r.status).toBe('PASS');
  });

  it('a place that appears during the run without a ledger entry fails it, and is not deleted', async () => {
    const w = world();
    const sc = scenario(async (x) => {
      x.places.set('ghost', { id: 'ghost', name: 'G', slug: 'g', lastReadAt: null });
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.appeared).toEqual(['ghost']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(w.placesDeleted).toEqual([]);
  });

  it('deletes a category this run created (after every other kind), by its recorded id only', async () => {
    const w = world();
    const ledger = memLedger();
    const cat = (id: string): DevCategory => ({
      id,
      label: id,
      isWork: true,
      order: 0,
      active: true,
      area: 'school',
    });
    w.categories.set('users', cat('users')); // the test user's own: never touched
    let taskId = '';
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'c1', via: CATEGORY_VIA, title: 'c1' });
      x.categories.set('c1', cat('c1'));
      taskId = x.uiCreate('on c1'); // created after the category, so cleaned before it
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.categoriesDeleted).toEqual(['c1']);
    expect(w.deleted).toEqual([taskId]);
    expect(w.categories.has('users')).toBe(true);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['c1', 'deleted'],
      [taskId, 'deleted'],
    ]);
    expect(r.status).toBe('PASS');
  });

  describe('categories go last (F203)', () => {
    const cat = (id: string): DevCategory => ({
      id,
      label: id,
      isWork: true,
      order: 0,
      active: true,
      area: null,
    });
    it('the sweep removes a killed run’s tasks before their category, whichever was made first', async () => {
      // old1 predates c0 and was moved onto it; old2 was made on it: neither creation order works alone.
      const w = world({ existing: ['old1', 'old2'] });
      w.tasks.get('old1')!.categoryId = 'c0';
      w.tasks.get('old2')!.categoryId = 'c0';
      w.categories.set('c0', cat('c0'));
      const ledger = memLedger([
        { run: 'run0', op: 'created', id: 'old1' },
        { run: 'run0', op: 'created', id: 'c0', via: CATEGORY_VIA, title: 'Garden' },
        { run: 'run0', op: 'created', id: 'old2' },
      ]);
      const r = await runPipeline(deps(w, [], ledger));
      expect(w.deleted).toEqual(['old1', 'old2']);
      expect(w.categoriesDeleted).toEqual(['c0']);
      expect(r.swept).toEqual(['old1', 'old2', 'c0']);
      expect(r.failedDeletes).toEqual([]);
      expect(r.status).toBe('PASS');
    });
    it('a series counts as left while an occurrence of it is, even once the series itself is gone', async () => {
      const w = world();
      const ledger = memLedger([{ run: 'run0', op: 'created', id: 's1', via: SERIES_VIA }]);
      w.api.reads.listTasks = async () => [{ id: 'occ', title: 'x', seriesId: 's1' } as DevTask];
      let tries = 0;
      w.api.writes.deleteSeries = async () => void tries++;
      const r = await runPipeline(deps(w, [], ledger));
      expect(tries).toBe(1);
      expect(r.created.map((c) => [c.id, c.final])).toEqual([['s1', 'left']]);
      expect(r.codes).toContain('LEFTOVERS');
    });
    it('cleanup removes this run’s category after a task made before it and moved onto it', async () => {
      const w = world();
      const ledger = memLedger();
      const early = 'a1';
      const sc = scenario(async (x) => {
        ledger.append({ run: 'run1', op: 'created', id: early, via: 'api:createTask' });
        x.tasks.set(early, { id: early, title: 'before the category' });
        ledger.append({ run: 'run1', op: 'created', id: 'c1', via: CATEGORY_VIA, title: 'c1' });
        x.categories.set('c1', cat('c1'));
        x.tasks.get(early)!.categoryId = 'c1'; // moved onto it: newest-first alone would try c1 first
      })(w);
      const r = await runPipeline(deps(w, [sc], ledger));
      expect(w.deleted).toEqual([early]);
      expect(w.categoriesDeleted).toEqual(['c1']);
      expect(r.created.map((c) => c.final)).toEqual(['deleted', 'deleted']);
      expect(r.failedDeletes).toEqual([]);
      expect(r.status).toBe('PASS');
    });
    it('a category an unledgered task still holds is kept, the refusal names it, and that task is never touched', async () => {
      const w = world({ existing: ['old1', 'users-own'] });
      w.tasks.get('old1')!.categoryId = 'c0';
      w.tasks.get('users-own')!.categoryId = 'c0';
      w.categories.set('c0', cat('c0'));
      const series = {
        id: 's9',
        title: 's9',
        rule: { kind: 'daily' },
        active: true,
        anchorDate: '2026-11-17',
      };
      w.api.reads.listSeries = async () => [{ ...series, categoryId: 'c0' }];
      const ledger = memLedger([
        { run: 'run0', op: 'created', id: 'c0', via: CATEGORY_VIA },
        { run: 'run0', op: 'created', id: 'old1' },
      ]);
      const r = await runPipeline(deps(w, [], ledger));
      expect(w.deleted).toEqual(['old1']);
      expect(w.categoriesDeleted).toEqual([]);
      expect(w.tasks.has('users-own')).toBe(true);
      expect(r.failedDeletes).toEqual([
        'c0: deleteCategory → HTTP 400: {"error":"Category has references"} — still referenced by ledgered: none; not in the ledger (never touched): task users-own, series s9',
      ]);
      expect(r.retried).toEqual([]);
      expect(r.codes).toContain('LEFTOVERS');
    });
  });

  describe('a dropped connection during cleanup is retried, and says so (F177)', () => {
    const terminated = () => new TypeError('terminated');
    it('transient() is a dropped socket, never an answer or the harness’s own refusal', () => {
      expect(transient(terminated())).toBe(true);
      expect(transient(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).toBe(
        true,
      );
      expect(transient(new Error('x', { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);
      expect(transient(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))).toBe(
        false,
      );
      expect(transient(new Error('deleteTask → HTTP 400: nope'))).toBe(false);
      expect(transient(new DevcheckError('LEDGER_GUARD', 'refusing'))).toBe(false);
      expect(transient('terminated')).toBe(false);
    });
    it('a delete dropped once is tried again: removed, one retry line, PASS', async () => {
      const w = world();
      const del = w.api.writes.deleteTask;
      let drops = 1;
      w.api.writes.deleteTask = async (id) => {
        if (drops-- > 0) throw terminated();
        await del(id);
      };
      const waits: number[] = [];
      const r = await runPipeline(
        deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)], memLedger(), {
          sleep: async (ms) => void waits.push(ms),
        }),
      );
      expect(r.retried).toEqual(['t1: terminated (attempt 1 of 3)']);
      expect(waits).toEqual([500]);
      expect(r.created.map((c) => c.final)).toEqual(['deleted']);
      expect(r.status).toBe('PASS');
    });
    it('a delete that landed but whose answer was lost reads deleted (swept), not gone', async () => {
      const w = world({ existing: ['old1'] });
      const del = w.api.writes.deleteTask;
      let drops = 1;
      w.api.writes.deleteTask = async (id) => {
        await del(id);
        if (drops-- > 0) throw terminated();
      };
      const ledger = memLedger([{ run: 'run0', op: 'created', id: 'old1' }]);
      const r = await runPipeline(deps(w, [], ledger));
      expect(r.swept).toEqual(['old1']);
      expect(ledger.entries.find((e) => e.id === 'old1' && e.run === 'run1')?.op).toBe('swept');
      expect(r.status).toBe('PASS');
    });
    it('dropped every time: three tries, two retry lines, then reported and left pending', async () => {
      const w = world({ existing: ['old1'] });
      w.api.writes.deleteTask = async () => {
        throw terminated();
      };
      const ledger = memLedger([{ run: 'run0', op: 'created', id: 'old1' }]);
      const r = await runPipeline(deps(w, [], ledger));
      expect(r.retried).toEqual([
        'old1: terminated (attempt 1 of 3)',
        'old1: terminated (attempt 2 of 3)',
      ]);
      expect(r.failedDeletes).toEqual(['old1: terminated']);
      expect(r.codes).toContain('LEFTOVERS');
      expect(ledger.entries.filter((e) => e.id === 'old1').map((e) => e.op)).toEqual(['created']);
    });
    it('an HTTP error is never retried', async () => {
      const w = world({ existing: ['old1'] });
      let calls = 0;
      w.api.writes.deleteTask = async () => {
        calls++;
        throw new Error('deleteTask → HTTP 500: boom');
      };
      const r = await runPipeline(
        deps(w, [], memLedger([{ run: 'run0', op: 'created', id: 'old1' }])),
      );
      expect(calls).toBe(1);
      expect(r.retried).toEqual([]);
    });
    it('a read-back dropped once is read again and proves the delete', async () => {
      const w = world();
      const get = w.api.reads.getTask;
      let deletedOnce = false;
      let drops = 1;
      const del = w.api.writes.deleteTask;
      w.api.writes.deleteTask = async (id) => {
        await del(id);
        deletedOnce = true;
      };
      w.api.reads.getTask = async (id) => {
        if (deletedOnce && drops-- > 0) throw terminated();
        return get(id);
      };
      const r = await runPipeline(deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)]));
      expect(r.retried).toEqual(['t1: terminated (attempt 1 of 3)']);
      expect(r.created[0]!.final).toBe('deleted');
      expect(r.failedDeletes).toEqual([]);
      expect(r.status).toBe('PASS');
    });
  });

  it('a killed earlier run’s orphan intent is listed once, never fails the run, and is marked reported before run-end', async () => {
    const w = world();
    const ledger = memLedger([
      { run: 'run0', op: 'run-start' },
      { run: 'run0', op: 'intent', via: 'api:createTask', title: 'devcheck x' },
    ]);
    const r = await runPipeline(deps(w, [], ledger));
    expect(r.earlierOrphans).toEqual(['run0: api:createTask "devcheck x"']);
    expect(r.orphanIntents).toEqual([]);
    expect(r.status).toBe('PASS');
    expect(ledger.entries.slice(-2).map((e) => e.op)).toEqual(['reported', 'run-end']);
    expect(ledger.entries.at(-2)).toMatchObject({
      of: 'run0',
      via: 'api:createTask',
      title: 'devcheck x',
    });
    const again = await runPipeline(deps(world(), [], ledger, { runId: 'run2' }));
    expect(again.earlierOrphans).toEqual([]);
  });

  it('a category that appears during the run without a ledger entry fails it; one from before is reported', async () => {
    const w = world();
    const cat = (id: string): DevCategory => ({
      id,
      label: id,
      isWork: true,
      order: 0,
      active: true,
      area: null,
    });
    w.categories.set('users', cat('users'));
    const sc = scenario(async (x) => {
      x.categories.set('ghost', cat('ghost'));
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.appeared).toEqual(['ghost']);
    expect(r.unrecorded).toEqual(['users']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(w.categoriesDeleted).toEqual([]);
  });

  it('revokes a token this run minted, and verifies it inactive', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'place-token:run1', via: PLACE_TOKEN_VIA });
      x.placeToken.active = true;
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.placeToken).toEqual({ active: false, revokes: 1 });
    expect(r.created).toEqual([
      { id: 'place-token:run1', via: PLACE_TOKEN_VIA, title: undefined, final: 'deleted' },
    ]);
    expect(r.status).toBe('PASS');
  });

  it('revokes a capture token Settings minted by its recorded id, never the plaintext; one revoked mid-run is "gone"', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      x.uiMint('phone');
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'k-api',
        via: SCOPED_TOKEN_VIA,
        title: 'mac',
      });
      // minted through the API and revoked by the step itself: not listed at cleanup
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.scopedRevoked).toEqual(['k1']);
    // The browser's mint is recorded when its answer lands, after the step's own API record.
    expect(r.created.map((c) => [c.id, c.via, c.final])).toEqual([
      ['k-api', SCOPED_TOKEN_VIA, 'gone'],
      ['k1', 'ui:mintScopedToken', 'deleted'],
    ]);
    expect(JSON.stringify(ledger.entries)).not.toContain('apc_');
    expect(w.deleted).toEqual([]); // never through the task methods
    expect(r.status).toBe('PASS');
  });

  it('sweeps a crashed run’s capture token first; one that appears unrecorded fails the run and stays', async () => {
    const w = world();
    w.scopedTokens.set('k-old', scopedInfo('k-old', 'old'));
    w.scopedTokens.set('users', scopedInfo('users', 'phone')); // the test user's own, before the run
    const ledger = memLedger([{ run: 'run0', op: 'created', id: 'k-old', via: SCOPED_TOKEN_VIA }]);
    const sc = scenario(async (x) => void x.scopedTokens.set('ghost', scopedInfo('ghost', 'g')))(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.swept).toEqual(['k-old']);
    expect(w.scopedRevoked).toEqual(['k-old']);
    expect(r.unrecorded).toEqual(['users']);
    expect(r.appeared).toEqual(['ghost']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(w.scopedTokens.has('ghost')).toBe(true);
  });

  it('cleans every Fuel kind by its prefixed ledger id; an unrecorded entry is never touched', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      const rec = (id: string) =>
        ledger.append({ run: 'run1', op: 'created', id, via: FUEL_VIA.api });
      x.fuel.entries.add('2026-01-05:E1');
      x.fuel.entries.add('2026-01-05:THEIRS'); // the user's own: never recorded
      x.fuel.foods.add('F1');
      x.fuel.targets.add('T1');
      x.fuel.notes.set('2026-01-05', 'synthetic');
      x.fuel.allergens = ['allergen_x'];
      x.fuel.activities.add('2026-01-05:A1');
      x.fuel.activities.add('2026-01-05:THEIRS_A'); // the user's own: never recorded
      x.fuel.weighed.add('2026-01-06');
      x.fuel.weighed.add('2026-01-07'); // the user's own day: never recorded
      rec(fuelActivityId('2026-01-05', 'A1'));
      rec(fuelBodyId('run1', '2026-01-06'));
      rec(fuelEntryId('2026-01-05', 'E1'));
      rec(fuelFoodId('F1'));
      rec(fuelTargetsId('T1'));
      rec(fuelMetaId('run1', '2026-01-05'));
      rec(fuelProfileId('run1'));
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.fuel.removed.sort()).toEqual(
      [
        'fuel-activity:2026-01-05:A1',
        'fuel-body:run1:2026-01-06',
        'fuel-entry:2026-01-05:E1',
        'fuel-food:F1',
        'fuel-meta:run1:2026-01-05',
        'fuel-profile:run1',
        'fuel-targets:T1',
      ].sort(),
    );
    expect([...w.fuel.entries]).toEqual(['2026-01-05:THEIRS']);
    expect([w.fuel.foods.size, w.fuel.targets.size, w.fuel.notes.size]).toEqual([0, 0, 0]);
    expect(w.fuel.allergens).toEqual([]);
    expect([...w.fuel.activities]).toEqual(['2026-01-05:THEIRS_A']);
    expect([...w.fuel.weighed]).toEqual(['2026-01-07']);
    expect(w.deleted).toEqual([]); // never through the task methods
    expect(r.status).toBe('PASS');
  });

  it('a targets version an earlier run deleted, live again during the run, fails it; one live before is listed', async () => {
    const was = (id: string) => [
      { run: 'run0', op: 'created' as const, id, via: FUEL_VIA.api },
      { run: 'run0', op: 'deleted' as const, id },
    ];
    const again = world();
    const during = memLedger(was(fuelTargetsId('T1')));
    const sc = scenario(async (x) => void x.fuel.targets.add('T1'))(again);
    const r = await runPipeline(deps(again, [sc], during));
    expect(r.appeared).toEqual(['fuel-targets:T1']);
    expect(r.codes).toEqual(['LEFTOVERS']);
    expect(again.fuel.targets.has('T1')).toBe(true); // reported, never deleted

    const before = world();
    before.fuel.targets.add('T1');
    const listed = await runPipeline(
      deps(before, [scenario(async () => undefined)(before)], memLedger(was(fuelTargetsId('T1')))),
    );
    expect(listed.unrecorded).toEqual(['fuel-targets:T1']);
    expect(listed.status).toBe('PASS');
  });

  it('a Settings import records its day again after a step cleared it, and cleanup clears it', async () => {
    const w = world();
    const ledger = memLedger();
    const id = fuelMetaId('run1', '2026-01-05');
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id, via: FUEL_VIA.api });
      ledger.append({ run: 'run1', op: 'deleted', id });
      x.fuel.notes.set('2026-01-05', 'synthetic');
      x.uiImport({ days: [{ day: '2026-01-05', partial: null, note: 'synthetic' }] });
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.fuel.notes.size).toBe(0);
    expect(r.status).toBe('PASS');
  });

  // Each read-back clause on its own: a profile dirty only by its activity note, a day whose only body row is a
  // check-in. A read-back that missed either would report the row gone and leave it on the test user.
  it('cleans a profile dirty only by its activity note, and a day holding only a check-in', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      const rec = (id: string) =>
        ledger.append({ run: 'run1', op: 'created', id, via: FUEL_VIA.api });
      x.fuel.activityNote = 'synthetic note';
      x.fuel.checkedIn.add('2026-01-06');
      rec(fuelBodyId('run1', '2026-01-06'));
      rec(fuelProfileId('run1'));
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.fuel.removed.sort()).toEqual(['fuel-body:run1:2026-01-06', 'fuel-profile:run1']);
    expect([w.fuel.activityNote, w.fuel.checkedIn.size]).toEqual(['', 0]);
    expect(r.status).toBe('PASS');
  });

  it('removes a push device this run subscribed by its id; one the poller already dropped is "gone"', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      ledger.append({ run: 'run1', op: 'created', id: 'D1', via: PUSH_SUB_VIA, title: 'devcheck' });
      ledger.append({ run: 'run1', op: 'created', id: 'D2', via: PUSH_SUB_VIA, title: 'devcheck' });
      x.pushDevices.add('D1'); // D2: the push service answered 410 and the poller deleted it
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.pushRemoved).toEqual(['D1']);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['D1', 'deleted'],
      ['D2', 'gone'],
    ]);
    expect(r.status).toBe('PASS');
  });

  it('switches the reminder toggles back on when a run left one off; untouched ones are "gone"', async () => {
    const w = world();
    const ledger = memLedger([
      { run: 'run0', op: 'created', id: 'reminder-toggles:run0', via: REMINDER_TOGGLES_VIA },
    ]);
    w.reminders.remindTimed = false; // a crashed run's flip
    const sc = scenario(async (x) => {
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'reminder-toggles:run1',
        via: REMINDER_TOGGLES_VIA,
      });
      x.reminders.remindPlanned = false; // this run's, left off by a failed step
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.swept).toEqual(['reminder-toggles:run0']);
    // The sweep's restore, the run's Log and Flux nudges off before any step, cleanup's restore.
    expect(w.reminderWrites).toEqual([
      REMINDERS_RESTORED,
      { nudgeJournal: false, nudgeFlux: false },
      REMINDERS_RESTORED,
    ]);
    expect(w.reminders).toEqual(REMINDERS_RESTORED);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([['reminder-toggles:run1', 'deleted']]);
    expect(r.status).toBe('PASS');
  });

  it('switches the Log and Flux nudges off before any step, and only when one reads on', async () => {
    const w = world();
    let atStep: unknown = null;
    const sc = scenario(async (x) => {
      atStep = { nudgeJournal: x.reminders.nudgeJournal, nudgeFlux: x.reminders.nudgeFlux };
    })(w);
    await runPipeline(deps(w, [sc], memLedger()));
    expect(atStep).toEqual({ nudgeJournal: false, nudgeFlux: false });
    const off = world();
    Object.assign(off.reminders, { nudgeJournal: false, nudgeFlux: false });
    await runPipeline(deps(off, [scenario(async () => {})(off)], memLedger()));
    expect(off.reminderWrites).toEqual([]);
  });

  it('puts a habit number a run left moved back to its default', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'reminder-toggles:run1',
        via: REMINDER_TOGGLES_VIA,
      });
      x.reminders.nudgeJournalGapHours = 1; // every toggle still on
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.reminders).toEqual(REMINDERS_RESTORED);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([['reminder-toggles:run1', 'deleted']]);
  });

  it('a token revoked mid-run is "gone"; a crashed run’s active token is swept first', async () => {
    const w = world();
    w.placeToken.active = true;
    const ledger = memLedger([
      { run: 'run0', op: 'created', id: 'place-token:run0', via: PLACE_TOKEN_VIA },
    ]);
    const sc = scenario(async () => {
      ledger.append({ run: 'run1', op: 'created', id: 'place-token:run1', via: PLACE_TOKEN_VIA });
      // minted and revoked by the steps themselves: inactive at cleanup
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.swept).toEqual(['place-token:run0']);
    expect(w.placeToken.revokes).toBe(1); // the sweep's; cleanup found nothing active
    expect(r.created).toEqual([
      { id: 'place-token:run1', via: PLACE_TOKEN_VIA, title: undefined, final: 'gone' },
    ]);
    expect(r.status).toBe('PASS');
  });

  it('a removal that throws (a revoke racing another device) never stops cleanup: the rest go, LEFTOVERS', async () => {
    const w = world();
    const race = 'The Shortcut token changed on another device — try again';
    w.api.writes.revokePlaceToken = async () => {
      throw new Error(race);
    };
    const ledger = memLedger();
    const sc = scenario(
      async (x) => void x.uiPlace('Shop'),
      async (x) => {
        ledger.append({ run: 'run1', op: 'created', id: 'place-token:run1', via: PLACE_TOKEN_VIA });
        x.placeToken.active = true;
        x.uiCreate('errand');
      },
    )(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    // Newest first: the task, the token (throws), then the place — still deleted after the throw.
    expect(w.deleted).toEqual(['t2']);
    expect(w.placesDeleted).toEqual(['p1']);
    expect(r.failedDeletes).toEqual([`place-token:run1: ${race}`]);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['p1', 'deleted'],
      ['place-token:run1', 'left'],
      ['t2', 'deleted'],
    ]);
    expect(r.status).toBe('FAIL'); // reported, not a crash
    expect(r.codes).toContain('LEFTOVERS');
    // Still pending, so the next run's sweep retries it.
    expect(ledger.entries.some((e) => e.id === 'place-token:run1' && e.op !== 'created')).toBe(
      false,
    );
  });

  it('a sweep delete that throws is reported and the sweep goes on to the next id', async () => {
    const w = world({ existing: ['old1', 'old2'] });
    const del = w.api.writes.deleteTask;
    w.api.writes.deleteTask = async (id) => {
      if (id === 'old1') throw new Error('HTTP 500 on deleteTask');
      await del(id);
    };
    const ledger = memLedger([
      { run: 'run0', op: 'created', id: 'old1' },
      { run: 'run0', op: 'created', id: 'old2' },
    ]);
    const ran: string[] = [];
    const sc = scenario(async () => void ran.push('step'))(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.deleted).toEqual(['old2']);
    expect(r.swept).toEqual(['old2']);
    expect(r.failedDeletes).toEqual(['old1: HTTP 500 on deleteTask']);
    expect(ran).toEqual(['step']); // the run went on
    expect(r.status).toBe('FAIL');
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.failures).toEqual([{ code: 'LEFTOVERS', message: 'old1: HTTP 500 on deleteTask' }]);
  });

  it('a guard refusal during cleanup keeps its own code beside LEFTOVERS', async () => {
    const w = world();
    w.api.writes.deleteTask = async (id) => {
      throw new DevcheckError('LEDGER_GUARD', `refusing to touch ${id}`);
    };
    const r = await runPipeline(deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)]));
    expect(r.failedDeletes).toEqual(['t1: LEDGER_GUARD: refusing to touch t1']);
    expect(r.codes).toEqual(expect.arrayContaining(['LEDGER_GUARD', 'LEFTOVERS']));
    expect(r.status).toBe('FAIL');
  });

  it('a read-back that throws proves nothing: the id stays left, the error reported', async () => {
    const w = world();
    const get = w.api.reads.getTask;
    let deletedOnce = false;
    w.api.writes.deleteTask = async (id) => {
      deletedOnce = true;
      w.tasks.delete(id);
    };
    w.api.reads.getTask = async (id) => {
      if (deletedOnce) throw new Error('HTTP 502 on getTask');
      return get(id);
    };
    const r = await runPipeline(deps(w, [scenario(async (x) => void x.uiCreate('a'))(w)]));
    expect(r.created[0]!.final).toBe('left');
    expect(r.failedDeletes).toEqual(['t1: read-back: HTTP 502 on getTask']);
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.status).toBe('FAIL');
  });

  it('reloads until the page shows the expected build; BUILD_MISMATCH_IN_PAGE if it never does', async () => {
    const ok = await runPipeline(deps(world({ inPage: ['old', 'old', SHA] }), []));
    expect(ok.status).toBe('PASS');
    let reloads = 0;
    const w = world({ inPage: ['old'] });
    w.browser.page.reload = async () => void reloads++;
    const bad = await runPipeline(deps(w, []));
    expect(bad.codes).toEqual(['BUILD_MISMATCH_IN_PAGE']);
    expect(reloads).toBe(3);
  });

  it('DEV_CHANGED_MID_RUN when the edge build differs at the end', async () => {
    const w = world({ shells: [shell(SHA), shell('b'.repeat(40))] });
    const r = await runPipeline(deps(w, []));
    expect(r.codes).toEqual(['DEV_CHANGED_MID_RUN']);
    expect(r.failures).toEqual([
      { code: 'DEV_CHANGED_MID_RUN', message: `end build bbbbbbb ≠ start ${SHA.slice(0, 7)}` },
    ]);
  });

  it('a setup DevcheckError is a FAIL with its code; anything else is a CRASH (exit 2)', async () => {
    const w = world();
    const fail = await runPipeline(
      deps(w, [], memLedger(), {
        waitForDeploy: async () => Promise.reject(new DevcheckError('DEPLOY_FAILED', 'x')),
      }),
    );
    expect([fail.status, fail.codes]).toEqual(['FAIL', ['DEPLOY_FAILED']]);
    expect(fail.failures).toEqual([{ code: 'DEPLOY_FAILED', message: 'x' }]); // the text, not `DEPLOY_FAILED: x`
    const crash = await runPipeline(
      deps(w, [], memLedger(), {
        openBrowser: async () => Promise.reject(new Error('chromium died')),
      }),
    );
    expect(crash.status).toBe('CRASH');
    expect(exitCode(crash)).toBe(2);
  });

  it('scores each row from its steps: pass, fail, skipped after a failure; declared rows keep their status', async () => {
    const w = world();
    const sc: Scenario = {
      ...scenario(
        async () => undefined,
        async () => {
          throw new Error('boom');
        },
        async () => undefined,
      )(w),
      rows: [
        { id: 'a', entry: 'api', kind: 'nominal', what: 'A' },
        { id: 'b', entry: 'api', kind: 'edge', what: 'B' },
        { id: 'c', entry: 'api', kind: 'edge', what: 'C' },
        { id: 'y', entry: 'ios', kind: 'nominal', what: 'Y', needsYou: 'iOS Safari' },
      ],
    };
    sc.steps[0]!.proves = ['a'];
    sc.steps[1]!.proves = ['b'];
    sc.steps[2]!.proves = ['c'];
    const r = await runPipeline(deps(w, [sc]));
    expect(r.coverage.map((x) => [x.row, x.status, x.failedSteps])).toEqual([
      ['a', 'pass', undefined],
      ['b', 'fail', ['s1']],
      ['c', 'skipped', undefined],
      ['y', 'needs-you', undefined],
    ]);
  });

  it('a setup failure leaves every step-proven row skipped — never proven', async () => {
    const w = world({ inPage: ['old'] });
    const sc: Scenario = {
      ...scenario(async () => undefined)(w),
      rows: [{ id: 'a', entry: 'api', kind: 'nominal', what: 'A' }],
    };
    sc.steps[0]!.proves = ['a'];
    const r = await runPipeline(deps(w, [sc]));
    expect(r.codes).toEqual(['BUILD_MISMATCH_IN_PAGE']);
    expect(r.coverage.map((x) => x.status)).toEqual(['skipped']);
  });

  it('rows are scored after cleanup: a build change mid-run leaves a passing row unproven', async () => {
    const w = world({ shells: [shell(SHA), shell('b'.repeat(40))] });
    const sc: Scenario = {
      ...scenario(async () => undefined)(w),
      rows: [{ id: 'a', entry: 'api', kind: 'nominal', what: 'A' }],
    };
    sc.steps[0]!.proves = ['a'];
    const r = await runPipeline(deps(w, [sc]));
    expect(r.codes).toEqual(['DEV_CHANGED_MID_RUN']);
    expect(r.steps[0]!.status).toBe('pass');
    expect(r.coverage[0]).toMatchObject({ status: 'skipped', note: 'dev’s build changed mid-run' });
  });

  it('signs MCP in after the sweep and hands its client to the steps', async () => {
    const w = world();
    const order: string[] = [];
    w.api.reads.listTasks = async () => (order.push('baseline'), []);
    w.browser.signInMcp = async () => {
      order.push('mcp');
      return { accessToken: 'mcp', expiresAt: 1e10, email: 'x', sub: 's', clientId: 'c' };
    };
    let tools: string[] = [];
    const r = await runPipeline(
      deps(w, [scenario(async (_, ctx) => void (tools = await ctx.mcp.reads.toolsList()))(w)]),
    );
    expect(r.status).toBe('PASS');
    expect(order.slice(0, 2)).toEqual(['baseline', 'mcp']);
    expect(tools).toEqual(['mcp']);
  });

  it('an MCP sign-in failure fails the run with its code before any step, and cleanup still runs', async () => {
    const w = world();
    w.browser.signInMcp = async () => {
      throw new DevcheckError('MCP_AUTH_FAILED', 'Cognito refused the sign-in: invalid_client');
    };
    let ran = false;
    const r = await runPipeline(deps(w, [scenario(async () => void (ran = true))(w)]));
    expect([r.status, r.codes]).toEqual(['FAIL', ['MCP_AUTH_FAILED']]);
    expect(ran).toBe(false);
    expect(r.steps).toEqual([]);
  });

  it('an MCP token past its expiry fails the step that uses it, not the run setup', async () => {
    const w = world();
    w.browser.signInMcp = async () => ({
      accessToken: 'mcp',
      expiresAt: 0,
      email: 'x',
      sub: 's',
      clientId: 'c',
    });
    const r = await runPipeline(
      deps(w, [scenario(async (_, ctx) => void (await ctx.mcp.reads.toolsList()))(w)]),
    );
    expect(r.steps[0]).toMatchObject({ status: 'fail', error: expect.stringMatching(/expired/) });
    expect(r.codes).toEqual(['STEP_FAILED']);
    expect(r.failures).toEqual([]);
  });

  it('carries the feature ids into the result, [] when none', async () => {
    expect(
      (await runPipeline(deps(world(), [], memLedger(), { feature: ['sc'] }))).feature,
    ).toEqual(['sc']);
    expect((await runPipeline(deps(world(), []))).feature).toEqual([]);
  });

  it('carries the scenarios’ commit into the result', async () => {
    const r = await runPipeline(deps(world(), [], memLedger(), { scenarioSha: 'b'.repeat(40) }));
    expect(r.scenarioSha).toBe('b'.repeat(40));
  });

  it('a create whose response never arrived after an API intent is reported as a possible leak', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(
      async () =>
        void ledger.append({ run: 'run1', op: 'intent', via: 'api:createTask', title: 'x' }),
    )(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.orphanIntents).toEqual(['api:createTask "x"']);
    expect(r.codes).toContain('LEFTOVERS');
  });

  it('an intercept answers with `body` as JSON, `{}` without one', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const canned = await ctx.intercept('parseTask', {
        status: 200,
        times: 1,
        body: { ok: true },
      });
      expect(await x.call('parseTask')).toBe(200);
      await canned.release();
      const bare = await ctx.intercept('parseTask', { times: 1 });
      expect(await x.call('parseTask')).toBe(429);
      await bare.release();
      expect(x.injectedBodies).toEqual(['{"ok":true}', '{}']);
    })(w);
    expect((await runPipeline(deps(w, [sc]))).injected).toEqual([
      '/api/parseTask → 200',
      '/api/parseTask → 429',
    ]);
  });

  it('an intercept with `delayMs` holds its answer that long', async () => {
    const w = world();
    let took = 0;
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('createLogEntry', { status: 500, times: 1, delayMs: 60 });
      const from = performance.now();
      expect(await x.call('createLogEntry')).toBe(500);
      took = performance.now() - from;
      await i.release();
    })(w);
    expect((await runPipeline(deps(w, [sc]))).status).toBe('PASS');
    expect(took).toBeGreaterThan(50);
  });

  it('a held answer whose page is gone by then ends quietly', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('createLogEntry', { status: 500, times: 1, delayMs: 20 });
      const held = x.call('createLogEntry');
      x.leavePage();
      await expect(held).resolves.toBe('real'); // never answered, and nothing thrown
      await i.release();
    })(w);
    expect((await runPipeline(deps(w, [sc]))).status).toBe('PASS');
  });

  it('a forwarding intercept sends the real call on, then answers with its status', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('deleteMock', { status: 500, times: 1, forward: true });
      expect(await x.call('deleteMock')).toBe(500);
      expect(await x.call('deleteMock')).toBe('real'); // `times` ran out: passed through
      expect([i.hits(), i.passed()]).toEqual([1, 1]);
      await i.release();
      expect(x.forwarded).toEqual(['deleteMock']);
      expect(x.answered).toEqual(['fetch', 'dispose', 'fulfill']); // the real call first, its answer dropped
      // A real call that fails on the way still gets the injected status.
      x.failFetch();
      const again = await ctx.intercept('deleteMock', { status: 500, times: 1, forward: true });
      expect(await x.call('deleteMock')).toBe(500);
      await again.release();
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.injected).toEqual([
      '/api/deleteMock → 500 (after the real call)',
      '/api/deleteMock → 500 (after the real call)',
    ]);
    expect(r.status).toBe('PASS');
  });

  it('an intercept fails `times` calls, then passes through, and counts both', async () => {
    const w = world();
    const seen: (number | string)[] = [];
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('listCategories', { times: 2 });
      for (let n = 0; n < 3; n++) seen.push(await x.call('listCategories'));
      seen.push(await x.call('listTasks')); // another method is untouched
      expect([i.hits(), i.passed()]).toEqual([2, 1]);
      await i.release();
      seen.push(await x.call('listCategories'));
      const drop = await ctx.intercept('getDay', { abort: true });
      seen.push(await x.call('getDay'));
      await drop.release();
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(seen).toEqual([429, 429, 'real', 'real', 'real', 'dropped']);
    expect(r.injected).toEqual([
      '/api/listCategories → 429',
      '/api/listCategories → 429',
      '/api/getDay → dropped',
    ]);
  });

  it('noConsoleErrors fails on a real 429 inside an injected window, which the console never shows', async () => {
    const w = world();
    const sc = scenario(
      async (x, ctx) => {
        const i = await ctx.intercept('getDay');
        await x.call('getDay'); // injected: never counts
        x.respond('/api/listCategories', 429); // real, while the console's load lines are dropped
        x.consoleError('Failed to load resource: the server responded with a status of 429 ()');
        await i.release();
      },
      (_, ctx) => noConsoleErrors.run(ctx),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.consoleErrors).toEqual([]); // the console line went with the window…
    expect(r.steps[1]).toMatchObject({ status: 'fail', error: 'throttled: /api/listCategories' }); // …the 429 didn't
    expect(r.codes).toEqual(['STEP_FAILED']);
  });

  it('noConsoleErrors names both a console error and a throttle when there are both', async () => {
    const w = world();
    const sc = scenario(
      async (x) => {
        x.respond('/api/getDay', 429);
        x.consoleError('TypeError: x is undefined');
      },
      (_, ctx) => noConsoleErrors.run(ctx),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.steps[1]).toMatchObject({
      status: 'fail',
      error: 'console errors: TypeError: x is undefined — throttled: /api/getDay',
    });
  });

  it('noConsoleErrors passes when the only 429 was injected', async () => {
    const w = world();
    const sc = scenario(
      async (x, ctx) => {
        const i = await ctx.intercept('listCategories');
        await x.call('listCategories');
        await i.release();
      },
      (_, ctx) => noConsoleErrors.run(ctx),
    )(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.injected).toEqual(['/api/listCategories → 429']);
    expect(r.steps[1]).toMatchObject({ status: 'pass' });
  });

  it('an injected 429 is reported as injected, not throttled', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('listCategories');
      await x.call('listCategories');
      await i.release();
      x.respond('/api/listCategories', 429); // a real one, after release
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.injected).toEqual(['/api/listCategories → 429']);
    expect(r.throttled).toEqual(['/api/listCategories']);
  });

  it('inside an intercept window, a real throttle still counts and a real failure is recorded', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('listCategories', { times: 1 });
      await x.call('listCategories'); // injected
      x.respond('/api/listCategories', 429); // a real one on the same method, passed through
      x.respond('/api/getDay', 500); // a real failure while the console lines are being dropped
      x.respond('/assets/app.js', 404); // not /api: recorded too
      await i.release();
      x.respond('/api/getDay', 500); // outside the window: the console line itself carries it
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.injected).toEqual(['/api/listCategories → 429']);
    expect(r.throttled).toEqual(['/api/listCategories']);
    expect(r.consoleErrors).toEqual([
      'HTTP 500 on /api/getDay (during an injected failure)',
      'HTTP 404 on dev.aperture.rahuldatta.dev/assets/app.js (during an injected failure)',
    ]);
  });

  it('console 429 lines inside an intercept window are dropped; later ones count', async () => {
    const w = world();
    const line = 'Failed to load resource: the server responded with a status of 429 ()';
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('listCategories');
      x.consoleError(line);
      x.consoleError('Failed to load resource: net::ERR_FAILED');
      x.consoleError('TypeError: x is undefined'); // never the harness's doing
      await i.release();
      x.consoleError(line);
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.consoleErrors).toEqual(['TypeError: x is undefined', line]);
  });

  it('a canned 200 opens no console window: a failed load during it still counts', async () => {
    const w = world();
    const line = 'Failed to load resource: the server responded with a status of 500 ()';
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('parseTask', { status: 200, body: { ok: true } });
      x.consoleError(line);
      await i.release();
    })(w);
    expect((await runPipeline(deps(w, [sc]))).consoleErrors).toEqual([line]);
  });

  it('names every failed load by status, method and URL, without its query; a pass stays a pass', async () => {
    const w = world();
    const sc = scenario(async (x) => {
      x.respond('/api/getDay', 200);
      x.respond('/api/listTasks?x=1', 400); // the console line for this one names no URL
      x.respond('/api/listCategories', 429); // a throttle is a failed load too
      x.respond('https://cdn.example.com/f.woff2?v=2', 404, { method: () => 'GET' });
      x.requestFailed('/api/getSettings', 'net::ERR_FAILED', 'POST');
      x.requestFailed('/assets/old.js', 'net::ERR_ABORTED'); // cancelled by the page itself: not a failure
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.failedLoads).toEqual([
      '400 POST dev.aperture.rahuldatta.dev/api/listTasks',
      '429 POST dev.aperture.rahuldatta.dev/api/listCategories',
      '404 GET cdn.example.com/f.woff2',
      'net::ERR_FAILED POST dev.aperture.rahuldatta.dev/api/getSettings',
    ]);
    expect(r.status).toBe('PASS'); // informational: only the console line fails a row
  });

  it('a load the harness itself failed is not a failed load', async () => {
    const w = world();
    const sc = scenario(async (x, ctx) => {
      const i = await ctx.intercept('listCategories', { times: 1 });
      await x.call('listCategories');
      await i.release();
      const dropped = await ctx.intercept('getDay', { abort: true, times: 1 });
      await x.call('getDay');
      await dropped.release();
    })(w);
    const r = await runPipeline(deps(w, [sc]));
    expect(r.injected).toEqual(['/api/listCategories → 429', '/api/getDay → dropped']);
    expect(r.failedLoads).toEqual([]);
  });

  it('a scenario’s intercepts are released before the next scenario', async () => {
    const w = world();
    let next: number | string = 0;
    const leaky = scenario(async (_x, ctx) => {
      await ctx.intercept('listCategories');
      throw new Error('step failed mid-intercept');
    })(w);
    const after = {
      ...scenario(async (x) => void (next = await x.call('listCategories')))(w),
      id: 'after',
    };
    const r = await runPipeline(deps(w, [leaky, after]));
    expect(next).toBe('real');
    expect(w.routes).toHaveLength(0);
    expect(r.steps.map((s) => s.status)).toEqual(['fail', 'pass']);
  });

  it('a step that says needs-you leaves the run green: it and the rest of its scenario read needs-you, the rows too', async () => {
    const w = world();
    let ran = 0;
    const sc: Scenario = {
      id: 'fin',
      title: 'fin',
      tiers: ['full'],
      rows: [
        { id: 'a', entry: 'api', kind: 'nominal', what: 'a' },
        { id: 'b', entry: 'api', kind: 'nominal', what: 'b' },
      ],
      steps: [
        { id: 'setup', title: 'setup', entry: 'api', run: async () => void ran++ },
        {
          id: 'fixture',
          title: 'fixture',
          entry: 'api',
          proves: ['a'],
          run: async () => needsYou('link the fixture bank'),
        },
        {
          id: 'rows',
          title: 'rows',
          entry: 'api',
          proves: ['a', 'b'],
          run: async () => void ran++,
        },
      ],
    };
    const after = scenario(async () => void ran++)(w); // the next scenario still runs
    const r = await runPipeline(deps(w, [sc, after]));
    expect(ran).toBe(2);
    expect(r.status).toBe('PASS');
    expect(r.codes).toEqual([]);
    expect(r.failures).toEqual([]);
    expect(r.steps.map((s) => [s.step, s.status, s.note])).toEqual([
      ['setup', 'pass', undefined],
      ['fixture', 'needs-you', 'link the fixture bank'],
      ['rows', 'needs-you', 'link the fixture bank'],
      ['s0', 'pass', undefined],
    ]);
    expect(r.steps[1]!.error).toBeUndefined();
    expect(r.steps[1]!.shot).toBeUndefined();
    expect(r.coverage.map((x) => [x.row, x.status, x.note])).toEqual([
      ['a', 'needs-you', 'link the fixture bank'],
      ['b', 'needs-you', 'link the fixture bank'],
    ]);
  });

  it('a step-only needs-you (the sim’s keyboard) leaves the rest of its scenario running', async () => {
    const w = world();
    let ran = 0;
    const sc: Scenario = {
      id: 'kb',
      title: 'kb',
      tiers: ['full'],
      rows: [
        { id: 'a', entry: 'api', kind: 'nominal', what: 'a' },
        { id: 'b', entry: 'api', kind: 'nominal', what: 'b' },
      ],
      steps: [
        {
          id: 'typing',
          title: 'typing',
          entry: 'api',
          proves: ['a'],
          run: async () => needsYou('no soft keyboard', { stepOnly: true }),
        },
        { id: 'next', title: 'next', entry: 'api', proves: ['b'], run: async () => void ran++ },
      ],
    };
    const r = await runPipeline(deps(w, [sc]));
    expect(ran).toBe(1);
    expect(r.status).toBe('PASS');
    expect(r.steps.map((s) => [s.step, s.status])).toEqual([
      ['typing', 'needs-you'],
      ['next', 'pass'],
    ]);
    expect(r.coverage.map((x) => [x.row, x.status])).toEqual([
      ['a', 'needs-you'],
      ['b', 'pass'],
    ]);
  });

  describe('slow tier and the iOS sim', () => {
    const slowSc = (run: () => Promise<void>): Scenario => ({
      id: 'slw',
      title: 'slw',
      tiers: ['full'],
      slowPaths: ['app/**'],
      rows: [
        { id: 'slow', entry: 'ios', kind: 'nominal', what: 'slow' },
        { id: 'cheap', entry: 'api', kind: 'nominal', what: 'cheap' },
        { id: 'both', entry: 'api', kind: 'edge', what: 'both' },
      ],
      steps: [
        { id: 'wait', title: 'wait', entry: 'ios', cost: 'slow', proves: ['slow', 'both'], run },
        {
          id: 'quick',
          title: 'quick',
          entry: 'api',
          proves: ['cheap', 'both'],
          run: async () => undefined,
        },
      ],
    });

    it('a slow step whose MCP token could lapse inside its wait signs MCP in again first; a cheap one doesn’t', async () => {
      const w = world();
      const minted: number[] = [];
      // 16 min left on the first token (under a slow step's 50), hours on the next.
      w.browser.signInMcp = async () => {
        minted.push(minted.length);
        return {
          accessToken: `mcp${minted.length}`,
          expiresAt: minted.length === 1 ? 1000 : 1e10,
          email: 'x',
          sub: 's',
          clientId: 'c',
        };
      };
      const r = await runPipeline(
        deps(w, [slowSc(async () => undefined)], memLedger(), { slow: ['slw'] }),
      );
      expect(r.status).toBe('PASS');
      expect(minted).toHaveLength(2); // setup, then before the slow step — not again before the cheap one
    });

    it('a slow step outside the slow set is deferred, the scenario goes on, and the run stays green', async () => {
      let slowRan = 0;
      const r = await runPipeline(
        deps(world(), [slowSc(async () => void slowRan++)], memLedger(), { slow: [] }),
      );
      expect(slowRan).toBe(0);
      expect(r.status).toBe('PASS');
      expect(r.steps.map((s) => [s.step, s.status])).toEqual([
        ['wait', 'deferred'],
        ['quick', 'pass'],
      ]);
      expect(r.steps[0]!.note).toBe(DEFER_NOTE);
      expect(r.steps[0]).not.toHaveProperty('at'); // a deferred step never ran: no read-cost window
      expect(r.steps[1]!.at).toEqual(expect.any(Number));
      expect(r.coverage.map((x) => [x.row, x.status])).toEqual([
        ['slow', 'deferred'],
        ['cheap', 'pass'],
        ['both', 'pass'], // a row a run step proves is judged on that step
      ]);
    });

    it('in the slow set, or with no slow set at all, a slow step runs', async () => {
      for (const slow of [['slw'], undefined]) {
        let slowRan = 0;
        const r = await runPipeline(
          deps(world(), [slowSc(async () => void slowRan++)], memLedger(), { slow }),
        );
        expect(slowRan).toBe(1);
        expect(r.steps[0]!.status).toBe('pass');
      }
    });

    it('an iOS step whose sim is out reads needs you, and the run says iOS NOT RUN with the row count', async () => {
      const finish = vi.fn(async () => undefined);
      const ios: Ios = {
        forScenario: () => ({ run: () => needsYou(`${IOS_NOTE}: MAC_UNREACHABLE`) }),
        finish,
        jobs: [
          {
            id: 'j1',
            step: 'wait',
            status: 'unavailable',
            reason: 'MAC_UNREACHABLE',
            buildsSeen: [],
          },
        ],
        shots: ['ios-slw-wait-01-home.png'],
        unavailable: () => 'MAC_UNREACHABLE',
      };
      const r = await runPipeline(
        deps(world(), [slowSc(async () => undefined)], memLedger(), {
          ios,
          scenarios: [
            {
              ...slowSc(async () => undefined),
              steps: [
                {
                  id: 'wait',
                  title: 'wait',
                  entry: 'ios',
                  cost: 'slow',
                  proves: ['slow', 'both'],
                  run: (ctx) => ctx.ios.run('wait', [{ op: 'launch' }]).then(() => undefined),
                },
                {
                  id: 'quick',
                  title: 'quick',
                  entry: 'api',
                  proves: ['cheap'],
                  run: async () => undefined,
                },
              ],
            },
          ],
        }),
      );
      expect(r.status).toBe('PASS');
      // the later step inherits the needs-you too, but only an ios row counts as an iPhone row
      expect(r.ios?.unavailable).toEqual({ reason: 'MAC_UNREACHABLE', rows: 1 });
      expect(statusLine(r)).toBe('PASS — iOS NOT RUN (MAC_UNREACHABLE): 1 iPhone row untested');
      expect(finish).toHaveBeenCalledOnce();
      expect(r.shots).toContain('ios-slw-wait-01-home.png');
    });

    it('an outage with no ios row left to count still reaches the status line', async () => {
      const ios = {
        forScenario: () => ({ run: async () => ({}) }),
        finish: async () => undefined,
        jobs: [],
        shots: [],
        unavailable: () => 'MAC_UNREACHABLE',
      } as unknown as Ios;
      const r = await runPipeline(
        deps(world(), [scenario(async () => undefined)(world())], memLedger(), { ios }),
      );
      expect(r.ios?.unavailable).toEqual({ reason: 'MAC_UNREACHABLE', rows: 0 });
      expect(statusLine(r)).toBe('PASS — iOS NOT RUN (MAC_UNREACHABLE)');
    });

    it('without an iOS client a step that asks for the sim reads needs you, never crashes', async () => {
      const sc = slowSc(async () => undefined);
      sc.steps[0]!.run = (ctx) => ctx.ios.run('wait', [{ op: 'launch' }]).then(() => undefined);
      const r = await runPipeline(deps(world(), [sc]));
      expect(r.status).toBe('PASS');
      expect(r.steps[0]!.status).toBe('needs-you');
      expect(r.ios?.unavailable?.reason).toBe('no mailroom in this run');
    });
  });

  it('a bucket, a link, a mark and a rule in the ledger are cleared their own way, and an earlier run’s swept', async () => {
    const w = world();
    const row = (id: string, over: Partial<DevFinanceTransaction>): DevFinanceTransaction => ({
      id,
      accountId: 'acct',
      date: '2026-11-01',
      name: `DEVCHECK ${id}`,
      merchantName: null,
      rawAmountCents: 100,
      bucket: null,
      refundOfId: null,
      startsPeriod: false,
      ...over,
    });
    w.finance.rows.set('tx1', row('tx1', { bucket: 'budget' }));
    w.finance.rows.set('tx2', row('tx2', { refundOfId: 'c' }));
    w.finance.rows.set('tx3', row('tx3', { bucket: 'i_pay' }));
    // A mark on the server wipes the row's bucket and link too (lambdas finance service): an earlier
    // entry of the run on the same row then reads gone — a clean final, not left.
    w.finance.rows.set('tx4', row('tx4', { bucket: 'budget' }));
    w.finance.rules.set('R1', { id: 'R1', pattern: 'devcheck', bucket: 'budget' });
    const ledger = memLedger([
      { run: 'run0', op: 'created', id: 'finance-bucket:run0:tx3', via: FINANCE_BUCKET_VIA },
    ]);
    const sc = scenario(async () => {
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-bucket:run1:tx1',
        via: FINANCE_BUCKET_VIA,
      });
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-link:run1:tx2',
        via: FINANCE_LINK_VIA,
      });
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-bucket:run1:tx4',
        via: FINANCE_BUCKET_VIA,
      });
      Object.assign(w.finance.rows.get('tx4')!, { startsPeriod: true, bucket: null }); // the mark
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-mark:run1:tx4',
        via: FINANCE_MARK_VIA,
      });
      ledger.append({ run: 'run1', op: 'created', id: 'R1', via: FINANCE_RULE_VIA });
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.swept).toEqual(['finance-bucket:run0:tx3']);
    expect(w.finance.unset).toEqual(['finance-bucket:run0:tx3', 'finance-bucket:run1:tx1']);
    expect(w.finance.unlinked).toEqual(['finance-link:run1:tx2']);
    expect(w.finance.unmarked).toEqual(['finance-mark:run1:tx4']);
    expect(w.finance.rulesDeleted).toEqual(['R1']);
    expect(
      [...w.finance.rows.values()].map((t) => [t.bucket, t.refundOfId, t.startsPeriod]),
    ).toEqual([
      [null, null, false],
      [null, null, false],
      [null, null, false],
      [null, null, false],
    ]);
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['finance-bucket:run1:tx1', 'deleted'],
      ['finance-link:run1:tx2', 'deleted'],
      ['finance-bucket:run1:tx4', 'gone'], // the mark wiped it
      ['finance-mark:run1:tx4', 'deleted'],
      ['R1', 'deleted'],
    ]);
    expect(r.status).toBe('PASS');
  });

  it('a split is unsplit and an allocation unlinked by id; a split the server never kept reads gone', async () => {
    const w = world();
    const row = (id: string, over: Partial<DevFinanceTransaction>): DevFinanceTransaction => ({
      id,
      accountId: 'acct',
      date: '2026-11-01',
      name: `DEVCHECK ${id}`,
      merchantName: null,
      rawAmountCents: 100,
      bucket: null,
      refundOfId: null,
      startsPeriod: false,
      ...over,
    });
    w.finance.rows.set('tx5', row('tx5', {}));
    w.finance.rows.set('tx6', row('tx6', { rawAmountCents: -100 }));
    const ledger = memLedger();
    const sc = scenario(async () => {
      w.finance.rows.get('tx5')!.splits = [
        { bucket: 'budget', cents: 50, period: null },
        { bucket: 'i_pay', cents: 50, period: 'next' },
      ];
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-split:run1:tx5',
        via: FINANCE_SPLIT_VIA,
      });
      w.finance.rows.get('tx6')!.refundParts = [{ chargeId: 'tx5', cents: 100 }];
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-link:run1:tx6',
        via: FINANCE_LINK_VIA,
      });
      // A refusal probe's entry on an id the server doesn't have.
      ledger.append({
        run: 'run1',
        op: 'created',
        id: 'finance-split:run1:none',
        via: FINANCE_SPLIT_VIA,
      });
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.finance.unsplit).toEqual(['finance-split:run1:tx5']);
    expect(w.finance.unlinked).toEqual(['finance-link:run1:tx6']);
    expect(w.finance.rows.get('tx5')!.splits).toBeNull();
    expect(w.finance.rows.get('tx6')!.refundParts).toBeNull();
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['finance-split:run1:tx5', 'deleted'],
      ['finance-link:run1:tx6', 'deleted'],
      ['finance-split:run1:none', 'gone'],
    ]);
    expect(r.status).toBe('PASS');
  });
});

// The local check (local/run-local.ts): its skip hook and the running-timer check — dev runs pass neither.
describe('runPipeline — the local check’s hooks', () => {
  it('a skipped step is deferred with its reason and never runs; the rest of the scenario does', async () => {
    const w = world();
    const ran: string[] = [];
    const sc = scenario(
      async () => void ran.push('s0'),
      async () => void ran.push('s1'),
    )(w);
    const r = await runPipeline(
      deps(w, [sc], memLedger(), {
        skip: (_sc, step) => (step.id === 's0' ? 'local: x — runs on dev' : null),
      }),
    );
    expect(r.status).toBe('PASS');
    expect(ran).toEqual(['s1']);
    expect(r.steps.map((s) => [s.step, s.status, s.note])).toEqual([
      ['s0', 'deferred', 'local: x — runs on dev'],
      ['s1', 'pass', undefined],
    ]);
  });

  it('a timer left running fails the run LEFTOVERS — only when checkSessions is on', async () => {
    const w = world();
    w.api.reads.listRunningSessions = async () => [
      {
        id: 'sess1',
        taskId: null,
        status: 'running',
        startedAt: 0,
        endedAt: null,
        activeMinutes: 0,
      },
    ];
    const sc = scenario(async () => undefined)(w);
    const on = await runPipeline(deps(w, [sc], memLedger(), { checkSessions: true }));
    expect(on.status).toBe('FAIL');
    expect(on.failures).toContainEqual({
      code: 'LEFTOVERS',
      message: 'a timer was left running: sess1',
    });
    const off = await runPipeline(deps(w, [sc], memLedger()));
    expect(off.status).toBe('PASS');
  });
});

// F233: the test user's daily sitting budget (budget.ts). A step that fails on the cap's refusal reads needs-you
// with the reason, and so does the rest of its scenario — when the ledger's count makes the refusal plausible.
describe('the sitting budget', () => {
  const NOW = Date.parse('2026-11-17T20:00:00Z'); // 12:00 PT: the app day began at 04:00 PT
  const CAP = '{"error":"Too many sittings started today."}';
  const spent = (n: number) => {
    const l = memLedger();
    for (let i = 0; i < n; i++)
      l.entries.push({
        t: new Date(NOW - i * 1000).toISOString(),
        run: 'old',
        op: 'created',
        id: `s${i}`,
        via: 'api:lcSittingStart',
      });
    return l;
  };
  const run = (
    w: ReturnType<typeof world>,
    sc: Scenario,
    ledger: ReturnType<typeof memLedger>,
    over: Partial<PipelineDeps> = {},
  ) => runPipeline(deps(w, [sc], ledger, { now: () => NOW, ...over }));

  it('a thrown refusal with the budget spent: needs-you with the reason, the rest of the scenario too, the run green', async () => {
    const w = world();
    const sc = scenario(
      async () => {
        throw new Error(`lcSittingStart → HTTP 400: ${CAP}`);
      },
      async () => undefined,
    )(w);
    const r = await run(w, sc, spent(990));
    expect(r.steps.map((s) => s.status)).toEqual(['needs-you', 'needs-you']);
    expect(r.steps[0]!.note).toBe(
      "the test user's 1000 sitting starts for today are spent (~990 counted); rerun after 04:00 PT",
    );
    expect(r.steps[1]!.note).toBe(r.steps[0]!.note);
    expect(r.status).toBe('PASS');
    expect(r.sittingStarts).toBe(990);
  });

  it('a refusal the step swallowed, then a failure: still the budget, read from the client’s answers', async () => {
    const w = world();
    let answer: (method: string, status: number, text: string) => void = () => undefined;
    const sc = scenario(async () => {
      answer('lcSittingStart', 400, CAP); // the step caught the refusal...
      throw new Error('expected a sitting, got none'); // ...and failed on what followed
    })(w);
    const r = await run(w, sc, spent(700), {
      makeApi: (_t, _f, onAnswer) => ((answer = onAnswer), w.api),
    });
    expect(r.steps[0]).toMatchObject({ status: 'needs-you' });
    expect(r.status).toBe('PASS');
  });

  it('the page’s own Start refused for the cap counts too', async () => {
    const w = world();
    const sc = scenario(async (x) => {
      x.respond('/api/lcSittingStart', 400, { method: () => 'POST' }, CAP);
      throw new Error('the Start button never turned into a timer');
    })(w);
    const r = await run(w, sc, spent(700));
    expect(r.steps[0]).toMatchObject({ status: 'needs-you' });
  });

  it('a refusal well under the cap stays a failure, saying to check the counter', async () => {
    const w = world();
    const sc = scenario(async () => {
      throw new Error(`lcSittingStart → HTTP 400: ${CAP}`);
    })(w);
    const r = await run(w, sc, spent(12));
    expect(r.steps[0]).toMatchObject({ status: 'fail' });
    expect(r.steps[0]!.error).toMatch(/at ~12 counted — check the gate counter\)$/);
    expect(r.codes).toContain('STEP_FAILED');
  });

  it('an unrelated failure is untouched, and a refusal answer from an earlier step doesn’t carry over', async () => {
    const w = world();
    let answer: (method: string, status: number, text: string) => void = () => undefined;
    const sc = scenario(
      async () => answer('lcSittingStart', 400, CAP), // refused, but the step expected that and passed
      async () => {
        throw new Error('boom');
      },
    )(w);
    const r = await run(w, sc, spent(990), {
      makeApi: (_t, _f, onAnswer) => ((answer = onAnswer), w.api),
    });
    expect(r.steps.map((s) => s.status)).toEqual(['pass', 'fail']);
    expect(r.steps[1]!.error).toBe('boom');
  });

  it('a page body still being read when its step ends is that step’s: it never turns a later failure into needs-you', async () => {
    const w = world();
    let late: (body: string) => void = () => undefined;
    const sc = scenario(
      async (x) => x.respond('/api/lcSittingStart', 400, undefined, new Promise((r) => (late = r))),
      async () => {
        late(CAP);
        await new Promise((r) => setTimeout(r, 0));
        throw new Error('boom');
      },
    )(w);
    const r = await run(w, sc, spent(990));
    expect(r.steps.map((s) => s.status)).toEqual(['pass', 'fail']);
  });

  it('the attempts cap is believed whatever the ledger counts: it can’t see resumes or refused Starts', async () => {
    const w = world();
    const sc = scenario(async () => {
      throw new Error('lcSittingStart → HTTP 400: {"error":"Too many Start attempts today."}');
    })(w);
    const r = await run(w, sc, spent(3));
    expect(r.steps[0]).toMatchObject({ status: 'needs-you' });
    expect(r.steps[0]!.note).toMatch(
      /^the test user's 4000 Start attempts for today are spent \(~3 sittings/,
    );
  });

  it('once the budget ran out, a later scenario’s Start refused for the sitting left open reads needs-you too', async () => {
    const w = world();
    const open = 'Another sitting is still open — end it in Aperture first.';
    const first = scenario(async () => {
      throw new Error(`lcSittingStart → HTTP 400: ${CAP}`);
    })(w);
    const second = {
      ...scenario(async () => {
        throw new Error(`lcSittingStart → HTTP 400: {"error":"${open}"}`);
      })(w),
      id: 'second',
    };
    const r = await runPipeline(deps(w, [first, second], spent(990), { now: () => NOW }));
    expect(r.steps.map((s) => s.status)).toEqual(['needs-you', 'needs-you']);
    expect(r.steps[1]!.note).toMatch(/^a sitting opened before the budget ran out is still open/);
    expect(r.status).toBe('PASS');
  });

  it('an open-sitting refusal with the budget not spent stays a failure', async () => {
    const w = world();
    const sc = scenario(async () => {
      throw new Error(
        'lcSittingStart → HTTP 400: {"error":"Another sitting is still open — end it in Aperture first."}',
      );
    })(w);
    const r = await run(w, sc, spent(990));
    expect(r.steps[0]).toMatchObject({ status: 'fail' });
  });

  it('counts the app day from the test user’s own day start, as the BFF keys the gate', async () => {
    const at = (iso: string, id: string) => ({
      t: iso,
      run: 'old',
      op: 'created' as const,
      id,
      via: 'api:lcSittingStart',
    });
    const ledger = () => {
      const l = memLedger();
      l.entries.push(at('2026-11-17T11:00:00Z', 'a'), at('2026-11-17T19:30:00Z', 'b')); // 03:00 and 11:30 PT
      return l;
    };
    const sc = (w: ReturnType<typeof world>) => scenario(async () => undefined)(w);
    const w4 = world();
    expect((await run(w4, sc(w4), ledger())).sittingStarts).toBe(1);
    const w2 = world();
    await w2.api.writes.updateSettings({ dayStartHour: 2 });
    expect((await run(w2, sc(w2), ledger())).sittingStarts).toBe(2);
  });
});

// The read-cost reader's windows (devcheck:cost): each step that ran carries the clock at its start, the run its own.
describe('step and run start stamps', () => {
  it('stamps `at` before a step runs, on run steps only, and `startedAt` at the run start', async () => {
    let t = 1_000;
    const seen: number[] = [];
    const sc = scenario(
      async () => void seen.push(t),
      async () => {
        seen.push(t);
        throw new Error('boom');
      },
      async () => void seen.push(t),
    );
    const r = await runPipeline(
      deps(world(), [sc(world())], memLedger(), { now: () => (t += 10) }),
    );
    expect(r.startedAt).toBe(1_010);
    expect(r.steps.map((s) => s.status)).toEqual(['pass', 'fail', 'skipped']);
    const [a, b, c] = r.steps;
    expect(seen).toHaveLength(2);
    expect(a!.at).toBeGreaterThan(r.startedAt!);
    expect(a!.at).toBeLessThanOrEqual(seen[0]!); // stamped before the step ran, not after
    expect(b!.at).toBeGreaterThan(seen[0]!);
    expect(b!.at).toBeLessThanOrEqual(seen[1]!);
    expect(c).not.toHaveProperty('at');
  });
});

// Cleanup's coach-attempt answers: one export read per pass, never a held answer across passes or a throw.
describe('coach attempts: one export read per pass (F319)', () => {
  type MemLedger = ReturnType<typeof memLedger>;
  const terminated = () => new TypeError('terminated');
  const record = (ledger: MemLedger, w: ReturnType<typeof world>, id: string, run = 'run1') => {
    ledger.append({ run, op: 'created', id, via: COACH_ATTEMPT_VIA });
    w.coach.attempts.add(id);
  };
  const go = (w: ReturnType<typeof world>, ledger: MemLedger, ...ids: string[]) =>
    runPipeline(
      deps(w, [scenario(async (x) => ids.forEach((id) => record(ledger, x, id)))(w)], ledger),
    );
  const finals = (r: Awaited<ReturnType<typeof runPipeline>>) =>
    r.created.map((c) => [c.id, c.final]);
  const ops = (ledger: MemLedger) =>
    ledger.entries
      .filter((e) => e.op === 'deleted' || e.op === 'gone' || e.op === 'swept')
      .map((e) => [e.op, e.id]);

  it('three attempts cost one export read to remove and one to read back', async () => {
    const w = world();
    const ledger = memLedger();
    const r = await go(w, ledger, 'a1', 'a2', 'a3');
    expect(w.coach.reads).toBe(2); // 6 with a read per id
    expect(w.coach.deletes).toEqual(['a3', 'a2', 'a1']);
    expect(w.coach.attempts.size).toBe(0);
    expect(finals(r)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'deleted'],
      ['a3', 'deleted'],
    ]);
    expect(r.status).toBe('PASS');
  });

  it('an attempt already gone reads gone and gets no delete', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      for (const id of ['a1', 'a2', 'a3']) record(ledger, x, id);
      x.coach.attempts.delete('a2'); // a step deleted it itself
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(w.coach.deletes).toEqual(['a3', 'a1']);
    expect(ops(ledger)).toEqual([
      ['deleted', 'a3'],
      ['gone', 'a2'],
      ['deleted', 'a1'],
    ]);
    expect(finals(r)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'gone'],
      ['a3', 'deleted'],
    ]);
    expect(w.coach.reads).toBe(3); // its gone id is read back on its own
  });

  it('a coach delete that does not take is a leftover: the read-back is its own read', async () => {
    const w = world();
    w.coach.onDelete = (id) => (id === 'a2' ? 'keep' : undefined);
    const r = await go(w, memLedger(), 'a1', 'a2');
    expect(finals(r)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'left'],
    ]);
    expect(r.codes).toContain('LEFTOVERS');
    expect(w.coach.reads).toBe(2); // 4 with a read per id
  });

  it('a dropped coach delete reads the export again before its retry', async () => {
    // (a) the delete landed, its answer was lost: found gone on the retry, sent once, recorded deleted.
    const landed = world();
    let drops = 1;
    landed.coach.onDelete = (id) => {
      if (id !== 'a2' || drops-- <= 0) return;
      landed.coach.attempts.delete(id);
      throw terminated();
    };
    const la = memLedger();
    const ra = await go(landed, la, 'a1', 'a2');
    expect(landed.coach.deletes).toEqual(['a2', 'a1']);
    expect(ops(la)).toEqual([
      ['deleted', 'a2'],
      ['deleted', 'a1'],
    ]);
    expect(ra.retried).toEqual(['a2: terminated (attempt 1 of 3)']);
    expect(landed.coach.reads).toBe(3); // 5 with a read per id
    // (b) dropped before it landed: the retry finds it and sends it again.
    const lost = world();
    let lose = 1;
    lost.coach.onDelete = (id) => {
      if (id === 'a2' && lose-- > 0) throw terminated();
    };
    const rb = await go(lost, memLedger(), 'a1', 'a2');
    expect(lost.coach.deletes).toEqual(['a2', 'a2', 'a1']);
    expect(finals(rb)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'deleted'],
    ]);
    expect(lost.coach.reads).toBe(3);
  });

  it('a throw from any removal drops the export answer', async () => {
    const w = world();
    const del = w.api.writes.deleteTask;
    let drops = 1;
    w.api.writes.deleteTask = async (id) => {
      if (drops-- > 0) throw terminated();
      await del(id);
    };
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      record(ledger, x, 'a1');
      ledger.append({ run: 'run1', op: 'created', id: 't1' }); // a task, between the two attempts
      x.tasks.set('t1', { id: 't1', title: 't1' });
      record(ledger, x, 'a2');
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.retried).toEqual(['t1: terminated (attempt 1 of 3)']);
    expect(r.created.map((c) => c.final)).toEqual(['deleted', 'deleted', 'deleted']);
    expect(w.coach.reads).toBe(3); // removals: a2, then a1 after the drop; one read-back (4 per id)
  });

  it('a delete that fails outright drops the export answer too', async () => {
    const w = world();
    w.api.writes.deleteTask = async () => {
      throw new Error('deleteTask → HTTP 500: boom');
    };
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      record(ledger, x, 'a1');
      ledger.append({ run: 'run1', op: 'created', id: 't1' });
      x.tasks.set('t1', { id: 't1', title: 't1' });
      record(ledger, x, 'a2');
    })(w);
    const r = await runPipeline(deps(w, [sc], ledger));
    expect(r.failedDeletes[0]).toBe('t1: deleteTask → HTTP 500: boom');
    expect(r.codes).toContain('LEFTOVERS');
    expect(r.created.map((c) => [c.id, c.final])).toEqual([
      ['a1', 'deleted'],
      ['t1', 'left'],
      ['a2', 'deleted'],
    ]);
    expect(w.coach.reads).toBe(3); // a2, then a fresh read for a1 after t1's failure; one read-back
  });

  it('an attempt recorded twice is deleted once, then reads gone', async () => {
    const w = world();
    const ledger = memLedger();
    const r = await go(w, ledger, 'a1', 'a1');
    expect(w.coach.deletes).toEqual(['a1']);
    expect(ops(ledger)).toEqual([
      ['deleted', 'a1'],
      ['gone', 'a1'],
    ]);
    expect(finals(r)).toEqual([
      ['a1', 'gone'],
      ['a1', 'gone'],
    ]);
    expect(w.coach.reads).toBe(3); // a1 read gone here: each record read back on its own
  });

  it("the sweep's export answer never reaches cleanup", async () => {
    const w = world();
    const ledger = memLedger();
    record(ledger, w, 'old1', 'run0');
    record(ledger, w, 'old2', 'run0');
    const r = await go(w, ledger, 'a3');
    expect(r.swept).toEqual(['old1', 'old2']);
    expect(w.coach.deletes).toEqual(['old1', 'old2', 'a3']);
    expect(finals(r)).toEqual([['a3', 'deleted']]);
    expect(w.coach.reads).toBe(3); // sweep, removals, read-back
    expect(r.status).toBe('PASS');
  });

  it('an export read-back that throws proves nothing', async () => {
    // (a) an HTTP error on every read-back: each attempt stays left, one read-back line per id.
    const w = world();
    w.coach.onRead = () => {
      if (w.coach.reads >= 2) throw new Error('exportData → HTTP 500: boom');
    };
    const r = await go(w, memLedger(), 'a1', 'a2');
    expect(finals(r)).toEqual([
      ['a1', 'left'],
      ['a2', 'left'],
    ]);
    expect(r.failedDeletes).toEqual([
      'a1: read-back: exportData → HTTP 500: boom',
      'a2: read-back: exportData → HTTP 500: boom',
    ]);
    expect(r.codes).toContain('LEFTOVERS');
    // (b) dropped once: retried, read again, both deleted.
    const v = world();
    v.coach.onRead = () => {
      if (v.coach.reads === 2) throw terminated();
    };
    const rb = await go(v, memLedger(), 'a1', 'a2');
    expect(rb.retried).toEqual(['a1: terminated (attempt 1 of 3)']);
    expect(finals(rb)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'deleted'],
    ]);
    expect(v.coach.reads).toBe(3);
  });

  it('an export read that throws during removal is never held', async () => {
    const w = world();
    w.coach.onRead = () => {
      if (w.coach.reads === 1) throw terminated();
    };
    const r = await go(w, memLedger(), 'a1', 'a2');
    expect(r.retried).toEqual(['a2: terminated (attempt 1 of 3)']);
    expect(finals(r)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'deleted'],
    ]);
    expect(w.coach.reads).toBe(3);
  });

  it('an attempt a lagging export called gone is read back on its own, so it fails LEFTOVERS', async () => {
    const w = world();
    w.coach.lagging.add('a2'); // logged last; the removal read and the held read-back both miss it
    w.coach.lagReads = 2;
    const ledger = memLedger();
    const r = await go(w, ledger, 'a1', 'a2');
    expect(w.coach.deletes).toEqual(['a1']);
    expect(ops(ledger)).toEqual([
      ['gone', 'a2'],
      ['deleted', 'a1'],
    ]);
    expect(finals(r)).toEqual([
      ['a1', 'deleted'],
      ['a2', 'left'],
    ]);
    expect(r.codes).toContain('LEFTOVERS');
    expect(w.coach.reads).toBe(3);
  });

  it('the focus row is still read once per record', async () => {
    const w = world();
    const ledger = memLedger();
    const sc = scenario(async (x) => {
      x.coach.focus = true;
      for (let i = 0; i < 3; i++)
        ledger.append({ run: 'run1', op: 'created', id: 'coach-focus:run1', via: COACH_FOCUS_VIA });
    })(w);
    await runPipeline(deps(w, [sc], ledger));
    expect(w.coach.focusReads).toBe(6); // three pending records cleaned, three read back: as on main
    expect(w.coach.reads).toBe(0);
  });
});
