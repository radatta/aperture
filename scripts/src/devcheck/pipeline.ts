// One dev-check run, every side effect injected (pipeline.test.ts drives it with fakes):
//   run-start → deploy-wait → sign in → sweep earlier runs' leftovers → in-page build check → scenarios
//   → finally: cleanup by ledger id, verify nothing's left, dev's build unchanged → report → run-end.
// Cleanup runs whatever happened before it. Exit: 0 PASS, 1 FAIL (any reason code), 2 CRASH.
import {
  DEV_WORK_MIN,
  remindersFlipped,
  coachSlotOf,
  financeRowOf,
  fuelFoodId,
  fuelRowOf,
  fuelTargetsId,
  ledgerKind,
  type ApiClient,
} from './api';
import { TEST_USER_EMAIL, targetOrigin } from './config';
import type { DeployRun } from './deploy';
import { parseMarker } from './deploy';
import {
  DAY_START_HOUR,
  SITTING_ACTIVE_ERROR,
  budgetLine,
  budgetReason,
  capRefusal,
  leftOpenReason,
  startsToday,
  type Refusal,
} from './budget';
import { DevcheckError, codeOf, detailOf, type ReasonCode } from './errors';
import { IOS_NOTE, type Ios, type IosClient } from './ios';
import { earlierOrphans, orphanIntents, pendingIds, type Ledger, type LedgerEntry } from './ledger';
import { coverageOf } from './matrix';
import type { McpClient } from './mcp';
import { mcpToken, type McpSession } from './mcp-login';
import {
  CREATE_METHODS,
  idsFromCreateResponse,
  isCreateRequest,
  metaIdsOfImport,
  activityIdsOfLog,
  methodOf,
} from './recorder';
import type { RunPhases, RunResult, StepResult } from './report';
import type { PwPage, PwRequest, PwResponse, PwRoute } from './pw-types';
import {
  createUi,
  datesFor,
  makeShot,
  NeedsYou,
  needsYou,
  needsYouReason,
  shotWithheld,
  type Ctx,
  type InterceptOpts,
  type Interception,
  type Scenario,
  type Step,
} from './scenario';
import { nearExpiry, type Session } from './token';

// A slow step's own wait is at most ~45 min (sitting-auto-close's idle wait): it starts with at least this long.
const SLOW_STEP_MCP_MIN_MS = 50 * 60_000;

// The nonce a run's names carry (Ctx.nonce): the run id's last 10 letters and digits.
const runNonce = (runId: string) => runId.replace(/[^a-z0-9]/gi, '').slice(-10);
// The most a food search answers (shared FUEL_LIMITS.searchLimit).
const FOOD_PAGE = 50;
// The library's food ids, or undefined when they fill a search page (a food past it can't be seen).
async function fuelFoodIds(api: ApiClient): Promise<Set<string> | undefined> {
  const page = await api.reads.searchFoods('', FOOD_PAGE);
  return page.length < FOOD_PAGE ? new Set(page.map((f) => f.id)) : undefined;
}

export interface BrowserSession {
  page: PwPage;
  signIn(shot: (name: string) => Promise<void>): Promise<Session>;
  readSession(): Promise<Session | null>; // throws WRONG_USER if the page's session isn't the test user
  // The page hasn't renewed: a refresh_token grant from node (login.ts). Absent locally (12 h tokens).
  refreshSession?(): Promise<Session | null>;
  // The claude client, as the test user; screenshots come from its own sign-in page.
  signInMcp(shotOf: (page: PwPage) => (name: string) => Promise<void>): Promise<McpSession>;
  close(): Promise<void>;
}

export interface PipelineDeps {
  runId: string;
  tier: string;
  feature?: string[]; // --feature: whose rows the report shows as this feature's
  expectedSha: string;
  scenarioSha?: string; // HEAD, where the scenarios came from
  target?: string; // the dev slot and its origin, from the branch's lock (slot.ts); the report's header names it
  scenarios: Scenario[];
  ledger: Ledger;
  shotsDir: string;
  waitForDeploy?: () => Promise<DeployRun>; // absent with --no-deploy-wait
  fetchShell: () => Promise<string>;
  openBrowser: () => Promise<BrowserSession>;
  // onAnswer: every BFF answer the client got (the sitting budget's refusals, budget.ts — one a step swallowed too)
  makeApi: (
    token: () => string,
    fresh: () => Promise<void>,
    onAnswer: (method: string, status: number, text: string) => void,
  ) => ApiClient;
  makeMcp: (token: () => string) => McpClient;
  now: () => number;
  log: (msg: string) => void;
  responseWaitMs?: number; // how long cleanup waits for a create still in flight (default 30 s)
  // Scenarios whose slow steps run this time (run.ts decides: --tier all, --feature, or a touched slowPath);
  // absent: every slow step runs. The rest are deferred — reported, never failed (DEV-CHECK.md → Slow tier).
  slow?: string[];
  ios?: Ios; // the Mac's iOS Simulator (ios.ts); absent, an iOS step says needs you
  // A step this returns a reason for is deferred with it: the local check's rows only dev can prove ('local: … runs
  // on dev', local/run-local.ts), or on dev the probe job when ios-standalone runs in full (scenarios → probeSkip) and
  // an own-run scenario's slow steps in a full run (ownRunSkip).
  skip?: (scenario: string, step: { id: string; entry: string; cost?: 'slow' }) => string | null;
  checkSessions?: boolean; // the local check: the end of the run asserts no timer was left running
  sleep?: (ms: number) => Promise<void>; // a cleanup retry's backoff (tests pass a no-op)
  testUser?: string; // the email this run signs in as (ctx.testUser; default the original test user)
  // A same-origin path the page parks on once the build check passed, so no app runs in it while the steps do: the
  // iPhone lane's page (lanes.ts), whose steps are the Simulator's and the API's. `/api/` paths skip the service
  // worker's app fallback, and the origin's storage — the session the token reads come from — stays readable.
  park?: string;
}

// A dropped connection, not an answer: undici's `terminated` (the socket closed mid-response) or a socket-level
// cause (`fetch failed`'s; EAI_AGAIN is DNS's own "try again"). Never an HTTP status (the server answered), a name
// that doesn't resolve (ENOTFOUND) or the harness's own refusal.
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'EAI_AGAIN',
]);
export function transient(err: unknown): boolean {
  if (err instanceof DevcheckError || !(err instanceof Error)) return false;
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
  return err instanceof TypeError && err.message === 'terminated';
}
// A removal or read-back that hit one is tried again after these waits, each retry reported (F177).
const CLEAN_BACKOFF_MS = [500, 2000];

export const DEFER_NOTE = 'slow tier: the branch touches none of its paths — run --tier all';
// Why a step won't run this time — a skip's reason, or a slow step whose scenario the branch doesn't reach — else
// null. One rule for the steps' loop and the lane split (lanes.ts planLanes), so a lane never starts for nothing.
export function deferral(
  d: Pick<PipelineDeps, 'skip' | 'slow'>,
  scenario: string,
  step: Pick<Step, 'id' | 'entry' | 'cost'>,
): string | null {
  const skipped = d.skip?.(scenario, step) ?? null;
  if (skipped !== null) return skipped;
  return step.cost === 'slow' && d.slow && !d.slow.includes(scenario) ? DEFER_NOTE : null;
}
const NO_IOS: IosClient = {
  run: () => needsYou(`${IOS_NOTE}: no mailroom in this run`),
};

// Chromium's console line for a failed load names no URL, so while a failing intercept is live these are the
// harness's own doing (window-scoped, not per method — DEV-CHECK.md → Injected failures).
const INJECTED_CONSOLE =
  /^Failed to load resource: (the server responded with a status of \d+|net::ERR_FAILED)/;

// A failed load's URL for the report: host and path, never the query (a sign-in callback's code rides there).
const loadUrl = (u: string) => {
  try {
    const url = new URL(u);
    return url.host + url.pathname;
  } catch {
    return u.split(/[?#]/)[0]; // never throw inside a page listener
  }
};
const IN_PAGE_RELOADS = 3; // the PWA's service worker can serve the previous shell first (pwa-two-launch-refresh)

// One pass's coach-attempt ids from one export read (exists, F319): created per pass, dropped on any throw.
interface AttemptsSeen {
  ids?: Set<string>;
}

export async function runPipeline(d: PipelineDeps): Promise<RunResult> {
  const t0 = d.now();
  // Where the run's time went, for heavy.sh's job event (heavy-detail.ts; SESSION-BOARD.md → Perf fields): each
  // enter() closes the phase before it.
  const phases: RunPhases = { deployWaitMs: 0, openMs: 0, setupMs: 0, stepsMs: 0, cleanupMs: 0 };
  let phase: keyof RunPhases = 'deployWaitMs';
  let phaseAt = t0;
  const enter = (next: keyof RunPhases) => {
    const now = d.now();
    phases[phase] += now - phaseAt;
    phaseAt = now;
    phase = next;
  };
  const r: RunResult = {
    runId: d.runId,
    startedAt: t0,
    tier: d.tier,
    feature: d.feature ?? [],
    expectedSha: d.expectedSha,
    scenarioSha: d.scenarioSha,
    ...(d.target ? { target: d.target } : {}),
    status: 'PASS',
    codes: [],
    failures: [],
    coverage: [],
    steps: [],
    created: [],
    swept: [],
    unrecorded: [],
    orphanIntents: [],
    blockedDeletes: [],
    failedDeletes: [],
    retried: [],
    earlierOrphans: [],
    consoleErrors: [],
    throttled: [],
    failedLoads: [],
    injected: [],
    shots: [],
    durationMs: 0,
  };
  // A message keeps the failure's detail in the report (status line + a Failed line); a step's failure has
  // its row, so STEP_FAILED passes none and the status line stays `FAIL: STEP_FAILED`.
  // The token may have renewed in the page since sign-in, and must still be the test user's (throws WRONG_USER);
  // a dead page keeps the token we have.
  const renewSession = async () => {
    try {
      const fresh = await browser?.readSession();
      // Never back to an older token: after a refresh from here the page still holds the expired one.
      if (fresh && (!session || fresh.expiresAt >= session.expiresAt)) session = fresh;
    } catch (err) {
      if (codeOf(err) === 'WRONG_USER') throw err;
    }
  };
  // Before every API request (api.ts backoff): a token within the margin is re-read from the page — the app
  // renews itself (automaticSilentRenew) — and, if the page hasn't, renewed from here with its refresh token.
  // One renewal at a time: a step's parallel calls share it.
  let refreshing: Promise<void> | undefined;
  const fresh = async () => {
    if (!session || !nearExpiry(session, d.now())) return;
    await renewSession();
    if (!nearExpiry(session, d.now())) return;
    refreshing ??= (async () => {
      const s = await browser?.refreshSession?.();
      if (s) session = s;
    })().finally(() => (refreshing = undefined));
    // A failed refresh (a dead page, the network, invalid_grant) still lets a token with life left go out;
    // another identity never does.
    await refreshing.catch((err: unknown) => {
      if (codeOf(err) === 'WRONG_USER' || session!.expiresAt * 1000 <= d.now()) throw err;
    });
  };
  const fail = (code: ReasonCode, message?: string) => {
    if (r.status !== 'CRASH') r.status = 'FAIL';
    r.codes.push(code);
    if (message) r.failures.push({ code, message });
  };
  const runIds: string[] = []; // created in this run, oldest first
  const pendingRecords: Promise<void>[] = []; // one per create request, from the moment it's SENT
  let baseline: Set<string> | undefined; // the partition's task ids right after the sweep
  let killedOrphans: LedgerEntry[] = []; // r.earlierOrphans' entries, marked `reported` at run-end
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  let placeBaseline: Set<string> | undefined; // and its place ids
  let categoryBaseline: Set<string> | undefined; // and its category ids
  let tokenBaseline: Set<string> | undefined; // and its capture tokens' ids
  let foodBaseline: Set<string> | undefined; // and its Fuel foods' ids (unset when they fill a search page)
  let targetsBaseline: Set<string> | undefined; // and its Fuel targets versions' ids
  let browser: BrowserSession | undefined;
  let session: Session | undefined;
  let api: ApiClient | undefined;
  let prefix = 'setup';
  const intercepts = new Set<{ method: string; fails: boolean; release: () => Promise<void> }>(); // live ctx.intercept()s
  const failing = () => [...intercepts].some((i) => i.fails); // a canned 200 opens no console window
  const injectedRequests = new WeakSet<object>(); // the requests an intercept answered itself

  d.ledger.append({ run: d.runId, op: 'run-start' });
  // The sitting budget (budget.ts): this step's cap refusal, from an answer the step may have swallowed or the page's
  // own Start; the body reads it waits for before calling a failure. A read still in flight from an earlier step
  // is that step's, never this one's (`stepNo`). `spent`: the reason, once the budget has run out this run.
  let refusal: Refusal | null = null;
  let stepNo = 0;
  let spent: string | null = null;
  const bodyReads: Promise<unknown>[] = [];
  const noteRefusal = (text: string) => (refusal ??= capRefusal(text));
  try {
    // the default day start's estimate, for a run that ends before the test user's settings are read
    r.sittingStarts = startsToday(d.ledger.read(), d.now());
    if (d.waitForDeploy) r.deployUrl = (await d.waitForDeploy()).url;

    enter('openMs');
    browser = await d.openBrowser();
    enter('setupMs');
    const page = browser.page;
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (failing() && INJECTED_CONSOLE.test(m.text())) return;
      r.consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => r.consoleErrors.push(String(e)));
    page.on('response', (res) => {
      if (injectedRequests.has(res.request())) return; // ours: in r.injected
      const url = new URL(res.url());
      const method = url.origin === targetOrigin() ? methodOf(res.url()) : undefined;
      // While a failing intercept is live the console's failed-load lines are dropped (they name no URL), so a real
      // failed load in that window — /api or anything else — is recorded from its response instead.
      if (failing() && res.status() >= 400 && res.status() !== 429)
        r.consoleErrors.push(
          `HTTP ${res.status()} on ${method ? `/api/${method}` : url.host + url.pathname} (during an injected failure)`,
        );
      if (res.status() !== 429) return;
      // Off the dev origin, the host too, so a third party's `/api/x` never reads as a BFF method.
      r.throttled.push(
        method
          ? `/api/${method}`
          : url.origin === targetOrigin()
            ? url.pathname
            : url.host + url.pathname,
      );
    });
    // Track creates from the request, not the response: one still in flight when a step times out must be
    // waited for (and its id recorded) before cleanup, not lost.
    page.on('request', (req) => {
      const method = req.method() === 'POST' ? methodOf(req.url()) : undefined;
      if (
        method &&
        (CREATE_METHODS as readonly string[]).includes(method) &&
        isCreateRequest(method, req.postData())
      ) {
        // A Settings import's day meta and profile, and a Body activity's client id, before it lands: cleanup
        // blanks or deletes them by these ids (one the server refused reads as gone).
        const early =
          method === 'importFuel'
            ? metaIdsOfImport(d.runId, req.postData())
            : method === 'logActivity'
              ? activityIdsOfLog(req.postData())
              : [];
        for (const id of early) {
          if (pendingIds(d.ledger.read()).includes(id)) continue; // a step may have recorded it already
          if (!runIds.includes(id)) runIds.push(id);
          d.ledger.append({ run: d.runId, op: 'created', id, via: `ui:${method}` });
        }
        pendingRecords.push(awaitCreate(req, method));
      }
    });
    // Chromium's console line for a failed load names no URL ("status of 400 ()"): record each one's method, status
    // and URL, in order, so the report can name it. Informational only — the console line is what fails a row.
    page.on('response', (res) => {
      if (res.status() >= 400 && !injectedRequests.has(res.request()))
        r.failedLoads.push(`${res.status()} ${res.request().method()} ${loadUrl(res.url())}`);
    });
    page.on('response', (res) => {
      if (res.status() < 400 || new URL(res.url()).origin !== targetOrigin()) return;
      if (methodOf(res.url()) !== 'lcSittingStart') return;
      const n = stepNo;
      bodyReads.push(
        res.text().then(
          (t) => n === stepNo && noteRefusal(t),
          () => undefined,
        ),
      );
    });
    page.on('requestfailed', (req) => {
      const why = req.failure?.()?.errorText ?? 'failed';
      // A navigation or unmount cancelling its own request is no failed load (and prints no console line).
      if (why !== 'net::ERR_ABORTED' && !injectedRequests.has(req))
        r.failedLoads.push(`${why} ${req.method()} ${loadUrl(req.url())}`);
    });
    const ui = createUi(page);
    const shot = makeShot(page, ui, d.shotsDir, () => prefix, r.shots);

    session = await browser.signIn(shot);
    api = d.makeApi(
      () => session!.accessToken,
      fresh,
      (_method, status, text) => void (status !== 200 && noteRefusal(text)),
    );
    // A crashed earlier run's ids are still pending in the shared ledger: clean them first.
    const sweepSeen: AttemptsSeen = {};
    for (const id of categoriesLast(pendingIds(d.ledger.read()))) {
      const out = await clean(api, id, sweepSeen);
      if (out === 'gone') d.ledger.append({ run: d.runId, op: 'gone', id });
      else if (out === 'removed') {
        d.ledger.append({ run: d.runId, op: 'swept', id });
        r.swept.push(id);
      }
    }
    // A killed run's in-flight creates (its report never came): listed once, acknowledged at run-end.
    killedOrphans = earlierOrphans(d.ledger.read(), d.runId);
    r.earlierOrphans!.push(
      ...killedOrphans.map((e) => `${e.run}: ${e.via ?? '?'} "${e.title ?? ''}"`),
    );
    // A killed run skips a step's `finally`, and the settings row isn't ledgered: a leftover 1-minute block
    // would have every later timer hit Done at 60 s. The coach's AI pick goes off too (absent reads as on): the
    // first plan read of a pickable day starts the day's one Opus pick, so no scenario's Home or coach read may —
    // only lc-coach-ai's steps, which turn it on for themselves. LeetCode Premium goes back on (lc-coach's progress
    // step switches it off and back on), and the plan mode back to auto (coach-fixes sets one per step).
    const settings = await api.reads.getSettings();
    r.dayStart = settings.dayStartHour ?? DAY_START_HOUR; // the gate's day, as the BFF keys it
    r.sittingStarts = startsToday(d.ledger.read(), d.now(), r.dayStart);
    d.log(budgetLine(r.sittingStarts, r.dayStart));
    const base = {
      ...(settings.pomodoroWorkMin !== DEV_WORK_MIN ? { pomodoroWorkMin: DEV_WORK_MIN } : {}),
      ...(settings.coachAiPick !== false ? { coachAiPick: false } : {}),
      ...(settings.leetcodePremium === false ? { leetcodePremium: true } : {}),
      // coach-fixes sets a plan mode for its own steps; a killed run would leave every later plan in that mix.
      ...(settings.coachPlanMode !== undefined && settings.coachPlanMode !== 'auto'
        ? { coachPlanMode: 'auto' as const }
        : {}),
    };
    if (Object.keys(base).length) await api.writes.updateSettings(base);
    // The Log and Flux nudges go off for the run (scenarios/habit-nudges.ts turns them on for its own steps):
    // one falling due while another scenario's harness device is subscribed would land on it, and drop it.
    // Ledgered as `reminder-toggles:<run>`, so cleanup switches them back on whatever happens.
    if (settings.nudgeJournal !== false || settings.nudgeFlux !== false)
      await api.writes.setReminderSettings({ nudgeJournal: false, nudgeFlux: false });
    baseline = new Set((await api.reads.listTasks()).map((t) => t.id));
    placeBaseline = new Set((await api.reads.listPlaces()).map((p) => p.id));
    categoryBaseline = new Set((await api.reads.listCategories()).map((c) => c.id));
    tokenBaseline = new Set((await api.reads.listAllScopedTokens()).map((t) => t.id));
    foodBaseline = await fuelFoodIds(api);
    targetsBaseline = new Set((await api.reads.getNutritionTargets()).versions.map((t) => t.id));
    // After the sweep (whose writes use the checked app session), before any step: the MCP token is the
    // test user's — WRONG_USER otherwise — before a step can write through it.
    const opened = browser;
    const signInMcp = () =>
      opened.signInMcp((p) => makeShot(p, createUi(p), d.shotsDir, () => 'mcp', r.shots));
    let mcpSession = await signInMcp();
    const mcp = d.makeMcp(() => mcpToken(mcpSession, d.now));
    // The MCP session keeps no refresh token: a slow step (a wall-clock wait) whose token could lapse inside it
    // signs in again first, so a long wait never ends in "the MCP token has expired".
    const renewMcp = async () => {
      if (mcpSession.expiresAt * 1000 - d.now() < SLOW_STEP_MCP_MIN_MS)
        mcpSession = await signInMcp();
    };

    r.startSha = parseMarker(await d.fetchShell());
    let inPage: string | undefined;
    for (let reloads = 0; ; reloads++) {
      inPage = await page.evaluate<string | undefined>(
        `document.querySelector('meta[name="aperture-build"]')?.content`,
      );
      if (inPage === d.expectedSha || reloads === IN_PAGE_RELOADS) break;
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    if (inPage !== d.expectedSha)
      throw new DevcheckError(
        'BUILD_MISMATCH_IN_PAGE',
        `page shows build ${inPage ?? 'none'} after ${IN_PAGE_RELOADS} reloads`,
      );
    if (d.park) await page.goto(`${targetOrigin()}${d.park}`, { waitUntil: 'domcontentloaded' });

    const ctx: Ctx = {
      page,
      api,
      mcp,
      testUser: d.testUser ?? TEST_USER_EMAIL,
      ui,
      nonce: runNonce(d.runId),
      dates: datesFor(new Date(d.now())),
      shot,
      createdIds: () => [...runIds],
      consoleErrors: () => [...r.consoleErrors],
      throttled: () => [...r.throttled],
      intercept: (method, opts) => intercept(page, method, opts),
      ios: NO_IOS,
      log: d.log,
    };
    enter('stepsMs');
    for (const sc of d.scenarios) {
      ctx.ios = d.ios?.forScenario(sc.id) ?? NO_IOS;
      let failed = false;
      let needs: string | null = null; // a step said needs you: the rest of the scenario reads so too
      for (const step of sc.steps) {
        prefix = `${sc.id}-${step.id}`;
        const res: StepResult = {
          scenario: sc.id,
          step: step.id,
          title: step.title,
          status: 'skipped', // until it has run — a row never reads proven off a step that didn't
          ms: 0,
        };
        r.steps.push(res);
        if (failed) continue;
        if (needs !== null) {
          res.status = 'needs-you';
          res.note = needs;
          continue;
        }
        const deferred = deferral(d, sc.id, step);
        if (deferred !== null) {
          res.status = 'deferred'; // the scenario goes on: a slow step is never a cheap one's prerequisite
          res.note = deferred;
          continue;
        }
        const s0 = d.now();
        res.at = s0;
        stepNo++;
        refusal = null;
        bodyReads.length = 0;
        try {
          await renewSession(); // a cached token can lapse mid-run, and a run with sim steps is minutes long
          if (step.cost === 'slow') await renewMcp();
          await step.run(ctx);
          await Promise.all(pendingRecords); // a create's id is in the ledger before the next step reads it
          res.status = 'pass';
        } catch (err) {
          const reason = needsYouReason(err);
          if (reason !== null) {
            // Not a failure: the run stays green, the rows read needs-you with the reason (matrix.ts).
            if (!(err instanceof NeedsYou && err.stepOnly)) needs = reason;
            res.status = 'needs-you';
            res.note = reason;
            res.ms = d.now() - s0;
            continue;
          }
          const error = err instanceof Error ? err.message : String(err);
          await Promise.allSettled(bodyReads);
          const kind = capRefusal(error) ?? refusal;
          const budget = kind
            ? budgetReason(kind, startsToday(d.ledger.read(), d.now(), r.dayStart), r.dayStart)
            : null;
          const leftOpen: string | null =
            !kind && spent && error.includes(SITTING_ACTIVE_ERROR) ? leftOpenReason(spent) : null;
          const why: string | null = budget && 'needsYou' in budget ? budget.needsYou : leftOpen;
          if (why) {
            // The day's budget is spent: nothing broke, and every step after builds on a Start it can't get.
            spent ??= why;
            needs = why;
            res.status = 'needs-you';
            res.note = why;
            res.ms = d.now() - s0;
            continue;
          }
          failed = true;
          res.status = 'fail';
          res.error = budget && 'fail' in budget ? `${error} (${budget.fail})` : error;
          fail('STEP_FAILED');
          // A secret may have been on screen (scenario.ts hidingSecret): the error text stands alone. A parked page
          // (the iPhone lane's) shows only /api/health's JSON, no evidence: the step's own shots are (the sim job's).
          if (!d.park && !shotWithheld(err))
            try {
              await shot('fail');
              res.shot = r.shots.at(-2); // the light one
            } catch {
              // a dead page can't be shot; the error text stands alone
            }
        }
        res.ms = d.now() - s0;
      }
      // An intercept a step left live (it threw, or never released) must not fail the next scenario's reads.
      for (const i of [...intercepts]) await i.release();
    }
  } catch (err) {
    const code = codeOf(err);
    if (code) fail(code, detailOf(err));
    else {
      r.status = 'CRASH';
      r.crash = err instanceof Error ? (err.stack ?? err.message) : String(err);
    }
  } finally {
    enter('cleanupMs');
    await Promise.allSettled(pendingRecords);
    if (d.ios) {
      await d.ios.finish().catch(() => undefined);
      r.shots.push(...d.ios.shots);
    }
    // A coded error (a dead session the refresh couldn't renew, WRONG_USER) fails the run naming it, as the
    // outer catch does; anything else is a crash.
    await cleanup().catch((err: unknown) => {
      const code = codeOf(err);
      if (code) {
        fail(code, `cleanup: ${detailOf(err)}`);
        return fail(
          'LEFTOVERS',
          'cleanup stopped before the leak check: dev may hold more of this run',
        );
      }
      r.status = 'CRASH';
      r.crash = `${r.crash ? `${r.crash}\n` : ''}cleanup: ${err instanceof Error ? err.message : String(err)}`;
    });
    // Scored after cleanup, from whatever ran: a setup failure leaves every step-proven row skipped, and a
    // build change mid-run unproves them all — the steps may have driven another build.
    r.coverage = d.scenarios.flatMap((sc) =>
      coverageOf(sc, r.steps, r.codes.includes('DEV_CHANGED_MID_RUN')),
    );
    // A thin layer over needs-you: the rows the sim couldn't prove, and why, for the status line and the PR.
    const iosOut = r.coverage.filter(
      (x) => x.entry === 'ios' && x.status === 'needs-you' && x.note?.startsWith(`${IOS_NOTE}: `),
    );
    if (d.ios || iosOut.length)
      r.ios = {
        jobs: d.ios?.jobs ?? [],
        unavailable: iosOut.length
          ? { reason: iosOut[0]!.note!.slice(IOS_NOTE.length + 2), rows: iosOut.length }
          : // an outage reaches the banner even if no ios row inherited it
            d.ios?.unavailable()
            ? { reason: d.ios.unavailable()!, rows: 0 }
            : null,
      };
    await browser?.close().catch(() => undefined);
    enter('cleanupMs');
    r.phases = phases;
    r.durationMs = d.now() - t0;
    for (const e of killedOrphans)
      d.ledger.append({ run: d.runId, op: 'reported', of: e.run, via: e.via, title: e.title });
    d.ledger.append({ run: d.runId, op: 'run-end', status: r.status });
  }
  return r;

  async function intercept(
    page: PwPage,
    method: string,
    opts: InterceptOpts = {},
  ): Promise<Interception> {
    const status = opts.status ?? 429;
    let left = opts.times ?? Infinity;
    let hits = 0;
    let passed = 0;
    const match = (u: URL) => u.origin === targetOrigin() && u.pathname === `/api/${method}`;
    const handler = async (route: PwRoute) => {
      if (left <= 0) {
        passed++;
        return route.fallback();
      }
      left--;
      hits++;
      injectedRequests.add(route.request());
      r.injected.push(
        `/api/${method} → ${opts.abort ? 'dropped' : status}${opts.forward ? ' (after the real call)' : ''}`,
      );
      if (opts.delayMs) await new Promise((done) => setTimeout(done, opts.delayMs));
      // The real call runs (a write lands) and its answer is dropped: a fetch that fails still gets the status.
      if (opts.forward && !opts.abort)
        await route.fetch().then(
          (res) => res.dispose(),
          () => undefined,
        );
      const sent = opts.abort
        ? route.abort('failed')
        : route.fulfill({
            status,
            body: JSON.stringify(opts.body ?? {}),
            headers: { 'content-type': 'application/json' },
          });
      if (!opts.delayMs) return sent;
      // Held: its step may have died meanwhile and left the page, and an unanswerable request must not end the run.
      return sent.catch((e: unknown) =>
        d.log(`  intercept — the held /api/${method} was gone: ${String(e)}`),
      );
    };
    await page.route(match, handler);
    let released = false;
    const entry = {
      method,
      fails: !!opts.abort || status >= 400,
      // Unrouted, not just switched off: a live page route turns off the page's HTTP cache.
      release: async () => {
        if (released) return;
        released = true;
        intercepts.delete(entry);
        await page.unroute(match, handler).catch(() => undefined);
      },
    };
    intercepts.add(entry);
    return { hits: () => hits, passed: () => passed, release: entry.release };
  }

  async function awaitCreate(req: PwRequest, method: string): Promise<void> {
    const timeout = new Promise<'timeout'>((res) =>
      setTimeout(() => res('timeout'), d.responseWaitMs ?? 30_000).unref(),
    );
    const res = await Promise.race([req.response().catch(() => null), timeout]);
    if (res === 'timeout') r.orphanIntents.push(`ui:${method} sent, no response within the wait`);
    else if (res) await record(res, method);
  }

  async function record(res: PwResponse, method: string): Promise<void> {
    if (res.status() !== 200) return;
    const known = d.ledger.read();
    const owns = (original: string, parent: string) =>
      known.some((e) => e.op === 'created' && e.id === original) &&
      !!baseline &&
      !baseline.has(parent);
    const ids = idsFromCreateResponse(method, await res.json().catch(() => null), owns);
    for (const id of ids) {
      if (runIds.includes(id)) continue;
      runIds.push(id);
      d.ledger.append({ run: d.runId, op: 'created', id, via: `ui:${method}` });
    }
  }

  // Deleting a parent deletes its parts server-side. Before any delete, the server is asked for parts the
  // ledger doesn't know; if there are any, the delete is skipped and the run fails — never a cascade into them.
  async function safeDelete(client: ApiClient, id: string): Promise<boolean> {
    const known = new Set(
      d.ledger
        .read()
        .filter((e) => e.op === 'created')
        .map((e) => e.id),
    );
    const unknownParts = (await client.reads.listTasks())
      .filter((t) => t.parentId === id && !known.has(t.id))
      .map((t) => t.id);
    if (unknownParts.length) {
      r.blockedDeletes.push(`${id} (unrecorded parts: ${unknownParts.join(', ')})`);
      fail('LEFTOVERS', `${id} kept: unrecorded parts ${unknownParts.join(', ')}`);
      return false;
    }
    await client.writes.deleteTask(id);
    return true;
  }

  // A ledger id is a task unless its `via` says otherwise (ledgerKind) — each kind is read back and deleted
  // through its own method, so a Flux set or a place is never "verified gone" by a task lookup. The place
  // token has no id of its own: `place-token:<run>` stands for "a run minted the test user's token", which
  // exists while the status reads active and is removed by a revoke.
  // A finance bucket, link or mark names a row the fixture bank owns (api.ts financeRowOf): it "exists" while
  // the row still carries what the run set, and removing it clears that, never the row.
  // A push device exists while it's among the status's alive devices (a removed one is a keyless
  // tombstone; one the poller dropped is gone).
  // The reminder toggles, `reminder-toggles:<run>`, exist while any reads off or a habit number is off its
  // default; removing them switches all on and the numbers back.
  // A capture token exists while it's listed (a revoke cut short leaves it listed but dead — revoking again
  // finishes it); removing it revokes it by its recorded id.
  // A coach attempt is read from one export per pass (`seen`, F319): the export is the whole partition, and only
  // request handlers by id write attempts, so inside one pass N reads equal one read less the pass's own
  // confirmed deletes. The read is eventual and now decides the whole pass, not one id: a lagging export can call
  // several fresh attempts gone (the read-back's own read still fails them LEFTOVERS) or a just-deleted one alive
  // (a no-op delete, labelled deleted). The focus row keeps one read per record: the pick worker writes it on its own.
  async function exists(client: ApiClient, id: string, seen: AttemptsSeen): Promise<boolean> {
    switch (ledgerKind(d.ledger.read(), id)) {
      case 'flux':
        return (await client.reads.getFluxSet(id)) !== null;
      case 'story':
        return (await client.reads.listStories()).some((x) => x.id === id);
      case 'log': // the whole test-user log: a leftover from weeks ago is found too
        return (await client.reads.listLogRange({})).some((e) => e.id === id);
      case 'place':
        return (await client.reads.listPlaces()).some((p) => p.id === id);
      case 'category':
        return (await client.reads.listCategories()).some((c) => c.id === id);
      case 'habit': // archived reads as gone: the API has no habit delete (api.ts HABIT_VIA)
        return (await client.reads.listHabits()).some((h) => h.id === id && h.active);
      case 'roll': // archived reads as gone, like a habit (api.ts ROLL_VIA)
        return (await client.reads.listRolls()).some((r) => r.id === id && r.active);
      case 'sitting':
        return (await client.reads.listSittings()).some((x) => x.id === id);
      case 'lcRollLink':
        return (await client.reads.getSettings()).leetcodeRollId != null;
      case 'coachAttempt':
        seen.ids ??= new Set((await client.reads.listCoachAttempts()).map((a) => a.id));
        return seen.ids.has(id);
      case 'coachSlot': {
        const { day, slug } = coachSlotOf(id);
        const t = await client.reads.getCoachToday();
        return (
          t.day === day &&
          t.slots.some((x) => x.swappedFrom === slug || (x.slug === slug && x.status === 'skipped'))
        );
      }
      case 'coachFloor': {
        const t = await client.reads.getCoachToday();
        return t.day === id.slice(id.lastIndexOf(':') + 1) && t.floor?.on === true;
      }
      case 'coachFocus': // the row, even once its block ran out: it still anchors the focus replay
        return (await client.reads.getCoachFocusRow()) !== null;
      case 'mock':
        return (await client.reads.listMocks()).some((m) => m.id === id);
      case 'placeToken':
        return (await client.reads.getPlaceTokenStatus()).active;
      case 'financeBucket':
        return (await client.reads.getFinanceTransaction(financeRowOf(id)))?.bucket != null;
      case 'financeLink': {
        const t = await client.reads.getFinanceTransaction(financeRowOf(id));
        return t?.refundOfId != null || t?.refundParts != null;
      }
      case 'financeSplit':
        return (await client.reads.getFinanceTransaction(financeRowOf(id)))?.splits != null;
      case 'financeMark':
        return (await client.reads.getFinanceTransaction(financeRowOf(id)))?.startsPeriod === true;
      case 'financeRule':
        return (await client.reads.listFinanceRules()).some((x) => x.id === id);
      case 'series':
        // Or an occurrence of it: one left behind has no record of its own.
        return (
          (await client.reads.listSeries()).some((x) => x.id === id) ||
          (await client.reads.listTasks()).some((t) => t.seriesId === id)
        );
      case 'pushsub':
        return (await client.reads.getPushStatus()).devices.some((d) => d.id === id);
      case 'reminderToggles': {
        const st = await client.reads.getSettings();
        return remindersFlipped(st);
      }
      case 'scopedToken':
        return (await client.reads.listAllScopedTokens()).some((t) => t.id === id);
      // Fuel (api/core.ts FUEL_VIA): an entry while its day lists it live; a food while a search lists it — first
      // by the nonce every run's food names carry, then the whole first page, and a full page proves nothing (a
      // food past it would read gone and never be deleted), so it throws; targets while a live version; a day's
      // meta while any flag, note, hunger or steps is set; the profile while anything is set.
      case 'fuelEntry': {
        const { day, id: entry } = fuelRowOf(id);
        return (await client.reads.getFuelDay(day)).entries.some((e) => e.id === entry);
      }
      case 'fuelFood': {
        const food = fuelRowOf(id).id;
        const run = d.ledger.read().find((e) => e.id === id && e.op === 'created')?.run;
        if (run) {
          // Every run's food names carry its nonce: a search short of a page that lacks the food proves it gone.
          const mine = await client.reads.searchFoods(runNonce(run), FOOD_PAGE);
          if (mine.some((f) => f.id === food)) return true;
          if (mine.length < FOOD_PAGE) return false;
        }
        const page = await client.reads.searchFoods('', FOOD_PAGE);
        if (page.some((f) => f.id === food)) return true;
        if (page.length >= FOOD_PAGE)
          throw new Error(
            `${id}: the library fills a search page, so a missing food proves nothing`,
          );
        return false;
      }
      case 'fuelTargets':
        return (await client.reads.getNutritionTargets()).versions.some(
          (t) => t.id === fuelRowOf(id).id,
        );
      case 'fuelMeta': {
        const v = await client.reads.getFuelDay(fuelRowOf(id).day);
        return (
          v.partial.flag !== null || v.note !== '' || v.hunger !== null || v.steps.count !== null
        );
      }
      case 'fuelProfile': {
        const p = await client.reads.getNutritionProfile();
        return (
          p.allergens.length > 0 ||
          p.allergenNotes !== '' ||
          p.dietNotes !== '' ||
          (p.activityNote ?? '') !== ''
        );
      }
      // The body rows: an activity while its day lists it live; a day's check-in and weigh-in while either reads
      // (an emptied check-in and a cleared weigh-in read as none).
      case 'fuelActivity': {
        const { day, id: activity } = fuelRowOf(id);
        const body = (await client.reads.getFuelDay(day)).body;
        if (!body) throw new Error(`${id}: the day carries no body block (an older Lambda)`);
        return body.activities.some((a) => a.id === activity);
      }
      case 'fuelBody': {
        const body = (await client.reads.getFuelDay(fuelRowOf(id).day)).body;
        if (!body) throw new Error(`${id}: the day carries no body block (an older Lambda)`);
        return body.checkin !== null || body.weighIn !== null;
      }
      case 'task':
        return (await client.reads.getTask(id)) !== null;
    }
  }
  async function removeRecorded(client: ApiClient, id: string): Promise<boolean> {
    switch (ledgerKind(d.ledger.read(), id)) {
      case 'flux':
        await client.writes.deleteFluxSet(id);
        return true;
      case 'log':
        await client.writes.deleteLogEntry(id);
        return true;
      case 'story':
        await client.writes.deleteStory(id);
        return true;
      case 'place':
        await client.writes.deletePlace(id, null); // any task still on it just leaves the list
        return true;
      case 'category':
        await client.writes.deleteCategory(id, null); // categoriesLast: every ledgered task on it went first
        return true;
      case 'habit':
        await client.writes.archiveHabit(id);
        return true;
      case 'roll':
        await client.writes.archiveRoll(id);
        return true;
      case 'sitting':
        await client.writes.removeSitting(id); // its rep too, when the ledger never heard of it
        return true;
      case 'lcRollLink':
        await client.writes.linkLeetcodeRoll(null);
        return true;
      case 'coachAttempt':
        await client.writes.deleteCoachAttempt(id);
        return true;
      case 'coachSlot':
        await client.writes.restoreCoachSlot(id);
        return true;
      case 'coachFloor':
        await client.writes.clearCoachFloor(id);
        return true;
      case 'coachFocus':
        await client.writes.clearCoachFocus(id);
        return true;
      case 'mock':
        await client.writes.deleteMock(id);
        return true;
      case 'placeToken':
        await client.writes.revokePlaceToken();
        return true;
      case 'financeBucket':
        await client.writes.unsetFinanceBucket(id);
        return true;
      case 'financeLink':
        await client.writes.unlinkFinanceRefund(id);
        return true;
      case 'financeMark':
        await client.writes.unmarkFinancePeriodStart(id);
        return true;
      case 'financeSplit':
        await client.writes.unsetFinanceSplit(id);
        return true;
      case 'financeRule':
        await client.writes.deleteFinanceRule(id);
        return true;
      case 'series':
        await client.writes.deleteSeries(id); // its occurrences first, by this id (api.ts)
        return true;
      case 'pushsub':
        await client.writes.unsubscribePush(id);
        return true;
      case 'reminderToggles':
        await client.writes.restoreReminderToggles();
        return true;
      case 'scopedToken':
        await client.writes.revokeScopedToken(id);
        return true;
      case 'fuelEntry':
        await client.writes.deleteFoodEntry(id);
        return true;
      case 'fuelFood':
        await client.writes.deleteFood(id);
        return true;
      case 'fuelTargets':
        await client.writes.deleteNutritionTargets(id);
        return true;
      case 'fuelMeta':
        await client.writes.clearFuelDay(id);
        return true;
      case 'fuelProfile':
        await client.writes.blankFuelProfile(id);
        return true;
      case 'fuelActivity':
        await client.writes.deleteActivity(id);
        return true;
      case 'fuelBody':
        await client.writes.clearFuelBody(id);
        return true;
      case 'task':
        return safeDelete(client, id);
    }
  }

  // One id's read-back and removal. A dropped connection is retried (CLEAN_BACKOFF_MS, each reported); any other
  // throw (a revoke racing another device, any delete's error) is caught here, so the loop goes on to the rest:
  // the id stays pending (the next run's sweep retries it), the error is reported, and the run fails LEFTOVERS.
  async function clean(
    client: ApiClient,
    id: string,
    seen: AttemptsSeen,
  ): Promise<'gone' | 'removed' | 'kept'> {
    // A removal was under way: found gone on a retry, it landed and only its answer was lost — or, rarely, a read
    // before its write dropped and something else took the row; either way it's recorded removed, never re-sent.
    let sent = false;
    for (let attempt = 1; ; attempt++) {
      try {
        if (!(await exists(client, id, seen))) return sent ? 'removed' : 'gone';
        sent = true;
        if (!(await removeRecorded(client, id))) return 'kept';
        seen.ids?.delete(id); // its removal answered: that one id, and only it, leaves the held answer
        return 'removed';
      } catch (err) {
        seen.ids = undefined; // whatever threw, nothing read before it is trusted after it
        if (await retrying(id, err, attempt)) continue;
        const refs = /has references/i.test(String(err)) ? await referencesOf(client, id) : '';
        const what = `${id}: ${err instanceof Error ? err.message : String(err)}${refs}`;
        r.failedDeletes.push(what);
        const code = codeOf(err); // a guard's refusal (LEDGER_GUARD…) keeps its own code too
        if (code && code !== 'LEFTOVERS') fail(code, detailOf(err));
        fail('LEFTOVERS', what); // a swept id has no `left:` verdict later, so the why is recorded here
        return 'kept';
      }
    }
  }
  // Waits and says so when `err` is a dropped connection with a try left; false when it's the caller's to report.
  async function retrying(id: string, err: unknown, attempt: number): Promise<boolean> {
    const tries = CLEAN_BACKOFF_MS.length + 1;
    if (attempt >= tries || !transient(err)) return false;
    const line = `${id}: ${(err as Error).message} (attempt ${attempt} of ${tries})`;
    r.retried!.push(line);
    d.log(`  cleanup retry — ${line}`);
    await sleep(CLEAN_BACKOFF_MS[attempt - 1]!);
    return true;
  }
  // A category the server still finds in use after every ledgered task went first: name what holds it. Read
  // only — a row the ledger never recorded is never touched (api.ts LEDGER_GUARD).
  async function referencesOf(client: ApiClient, id: string): Promise<string> {
    try {
      const known = new Set(
        d.ledger
          .read()
          .filter((e) => e.op === 'created')
          .map((e) => e.id),
      );
      const holders = [
        ...(await client.reads.listTasks()).map((x) => ({ ...x, kind: 'task' })),
        ...(await client.reads.listSeries()).map((x) => ({ ...x, kind: 'series' })),
        ...(await client.reads.listHabits()).map((x) => ({ ...x, kind: 'habit' })),
        ...(await client.reads.listRolls()).map((x) => ({ ...x, kind: 'roll' })),
      ].filter((x) => x.categoryId === id);
      const named = (k: boolean) =>
        holders
          .filter((x) => known.has(x.id) === k)
          .map((x) => `${x.kind} ${x.id}`)
          .join(', ') || 'none';
      return ` — still referenced by ledgered: ${named(true)}; not in the ledger (never touched): ${named(false)}`;
    } catch (err) {
      return ` — its references couldn't be read: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // Categories after every other kind: deleteCategory refuses while a task, habit, series or roll is on one, and
  // a task can predate the category it was later moved to, so creation order (either way) isn't enough (F203).
  function categoriesLast(ids: string[]): string[] {
    const entries = d.ledger.read();
    const cat = (id: string) => ledgerKind(entries, id) === 'category';
    return [...ids.filter((id) => !cat(id)), ...ids.filter(cat)];
  }

  async function cleanup(): Promise<void> {
    const entries = d.ledger.read();
    r.orphanIntents.push(
      ...orphanIntents(entries.filter((e) => e.run === d.runId)).map(
        (e) => `${e.via} "${e.title ?? ''}"`,
      ),
    );
    if (r.orphanIntents.length)
      fail('LEFTOVERS', `create sent, id never recorded: ${r.orphanIntents.join('; ')}`);
    const mine = entries.filter((e) => e.run === d.runId && e.op === 'created' && e.id);
    if (!api) {
      // Never signed in: nothing of this run can exist; earlier leftovers wait for the next run.
      if (mine.length)
        fail(
          'LEFTOVERS',
          `never signed in, yet this run recorded: ${mine.map((e) => e.id).join(', ')}`,
        );
      return;
    }
    try {
      await renewSession();
    } catch (err) {
      fail('WRONG_USER', detailOf(err));
      return;
    }

    const pending = new Set(pendingIds(entries));
    for (const e of mine)
      r.created.push({ id: e.id!, via: e.via ?? '?', title: e.title, final: 'left' });
    // Newest-first (a part before its parent), categories after everything.
    const removeSeen: AttemptsSeen = {};
    for (const id of categoriesLast(mine.map((e) => e.id!).reverse())) {
      if (!pending.has(id)) continue;
      const out = await clean(api, id, removeSeen);
      if (out === 'gone') d.ledger.append({ run: d.runId, op: 'gone', id });
      else if (out === 'removed') d.ledger.append({ run: d.runId, op: 'deleted', id });
    }
    // Verify by reading back, not by trusting the deletes. A read-back that throws proves nothing: 'left'.
    // Its own held answer, filled after the last removal; never written by a delete. An id this run called gone
    // got no delete, so a lagging export there would pass a stored row: it gets its own read, as on main.
    const after = d.ledger.read();
    const goneHere = new Set(
      after.filter((e) => e.op === 'gone' && e.run === d.runId).map((e) => e.id!),
    );
    const readBackSeen: AttemptsSeen = {};
    const stillThere = async (id: string): Promise<boolean> => {
      for (let attempt = 1; ; attempt++)
        try {
          return await exists(api!, id, goneHere.has(id) ? {} : readBackSeen);
        } catch (err) {
          if (await retrying(id, err, attempt)) continue;
          r.failedDeletes.push(
            `${id}: read-back: ${err instanceof Error ? err.message : String(err)}`,
          );
          return true;
        }
    };
    for (const rec of r.created) {
      if (await stillThere(rec.id)) continue; // stays 'left'
      // This run's own `gone` — a reused id (a push device) may carry an older run's.
      rec.final = after.some((e) => e.id === rec.id && e.op === 'gone' && e.run === d.runId)
        ? 'gone'
        : 'deleted';
    }
    for (const id of r.swept)
      if (await stillThere(id)) r.created.push({ id, via: 'swept', final: 'left' });
    const left = r.created.filter((c) => c.final === 'left').map((c) => c.id);
    if (left.length) fail('LEFTOVERS', `left: ${left.join(', ')}`);

    // A task the ledger doesn't know is never deleted. One that was there before the run is reported; one
    // that appeared during it came from a create path the recorder missed — a leak, so the run fails.
    const known = new Set(after.filter((e) => e.id).map((e) => e.id!));
    const visible = new Set((await api.reads.listTasks()).map((t) => t.id));
    const unknown = [...visible].filter((id) => !known.has(id));
    r.unrecorded = unknown.filter((id) => !baseline || baseline.has(id));
    r.appeared = baseline ? unknown.filter((id) => !baseline!.has(id)) : [];
    // The same for places: one added by a path the recorder missed would outlive the run unseen.
    const places = (await api.reads.listPlaces()).map((p) => p.id).filter((id) => !known.has(id));
    r.unrecorded.push(...places.filter((id) => !placeBaseline || placeBaseline.has(id)));
    if (placeBaseline) r.appeared.push(...places.filter((id) => !placeBaseline!.has(id)));
    // And categories (Settings' Add, MCP create_category): the same leak check.
    const cats = (await api.reads.listCategories()).map((c) => c.id).filter((id) => !known.has(id));
    r.unrecorded.push(...cats.filter((id) => !categoryBaseline || categoryBaseline.has(id)));
    if (categoryBaseline) r.appeared.push(...cats.filter((id) => !categoryBaseline!.has(id)));
    // And scoped tokens, every scope (Settings › Capture's and › Fuel's Make token): one minted by a path the
    // recorder missed would stay live, opening its route, until someone revoked it by hand.
    const toks = (await api.reads.listAllScopedTokens())
      .map((t) => t.id)
      .filter((id) => !known.has(id));
    r.unrecorded.push(...toks.filter((id) => !tokenBaseline || tokenBaseline.has(id)));
    if (tokenBaseline) r.appeared.push(...toks.filter((id) => !tokenBaseline!.has(id)));
    // And Fuel's foods and targets versions (ledgered kind-prefixed): one a browser write made that the recorder
    // missed would sit in the library or the targets history unseen. Foods only while they fit one search page
    // (fuelFoodIds). Entries have no account-wide list — a day at a time only — so they get no sweep.
    const foods = await fuelFoodIds(api);
    if (foods) {
      const unknownFoods = [...foods].map(fuelFoodId).filter((id) => !known.has(id));
      const was = foodBaseline;
      r.unrecorded.push(...unknownFoods.filter((id) => !was || was.has(fuelRowOf(id).id)));
      if (was) r.appeared.push(...unknownFoods.filter((id) => !was.has(fuelRowOf(id).id)));
    }
    // A targets version can come back under an id the ledger saw deleted (an import names its own ids), so only
    // one still pending, or this run's own (read back above), is accounted for.
    const open = new Set([...pendingIds(after), ...r.created.map((c) => c.id)]);
    const versions = (await api.reads.getNutritionTargets()).versions
      .map((t) => fuelTargetsId(t.id))
      .filter((id) => !open.has(id));
    const wasT = targetsBaseline;
    r.unrecorded.push(...versions.filter((id) => !wasT || wasT.has(fuelRowOf(id).id)));
    if (wasT) r.appeared.push(...versions.filter((id) => !wasT.has(fuelRowOf(id).id)));
    if (r.appeared.length)
      fail('LEFTOVERS', `appeared during the run, not in the ledger: ${r.appeared.join(', ')}`);
    // Sessions aren't ledgered: a timer a run leaves running breaks every later timer scenario (and, on dev,
    // the next run's). Locally the table is fresh, so any running one is this run's leak.
    if (d.checkSessions) {
      const running = await api.reads.listRunningSessions();
      if (running.length)
        fail('LEFTOVERS', `a timer was left running: ${running.map((s) => s.id).join(', ')}`);
    }

    if (r.startSha) {
      r.endSha = parseMarker(await d.fetchShell());
      if (r.endSha !== r.startSha)
        fail(
          'DEV_CHANGED_MID_RUN',
          `end build ${r.endSha?.slice(0, 7) ?? 'none'} ≠ start ${r.startSha.slice(0, 7)}`,
        );
    }
  }
}

export const exitCode = (r: RunResult): number =>
  r.status === 'PASS' ? 0 : r.status === 'FAIL' ? 1 : 2;
