// A scenario is a plain module: an id, the tiers it runs in, and ordered steps. A step gets a Ctx — the page,
// UI helpers, the guarded API client, screenshots in both themes — and throws to fail. A failed step is
// recorded with a screenshot and the rest of that scenario is skipped (later steps build on it); the next
// scenario still runs, and cleanup always does. Its rows are the feature's coverage matrix (entry point ×
// case); each step names the rows it proves. Writing one from a runbook: docs/ops/DEV-CHECK.md.
import { join } from 'node:path';
import type { ApiClient } from './api';
import type { McpClient } from './mcp';
import { assertDevOrigin, targetOrigin } from './config';
import { SHELL } from './login';
import type { IosClient } from './ios';
import type { PwPage } from './pw-types';

export type Tier = 'smoke' | 'full';

// Where a user or client enters the feature. A step drives one of STEP_ENTRIES ('ios': the Mac's iOS
// Simulator, docs/ops/IOS-CHECK.md); the rest name surfaces no step can reach, so their rows are needsYou.
export type EntryPoint = 'ui' | 'api' | 'mcp' | 'ios' | 'raycast' | 'extension';
export const STEP_ENTRIES: readonly EntryPoint[] = ['ui', 'api', 'mcp', 'ios'];
export type RowKind = 'nominal' | 'edge';

// Dev can't make this failure happen, so a unit or handler test is the proof. `file` is repo-relative,
// `test` the it() title verbatim. A test-only switch in shipped code never stands in for this.
export interface OffDevTest {
  file: string;
  test: string;
  why: string;
}

export interface Row {
  id: string; // the key steps name in `proves`
  entry: EntryPoint;
  kind: RowKind;
  what: string; // the case as the user would say it
  offDev?: OffDevTest;
  needsYou?: string; // why only the user can reach it
}

export interface Step {
  id: string;
  title: string;
  entry: EntryPoint; // how this step drives the app — 'api' for setup and verify-only steps
  proves?: string[]; // row ids; a row needs at least one proving step through its own entry
  // 'slow': a full run defers it unless --feature names the scenario or the branch touches its slowPaths;
  // --tier all always runs it (DEV-CHECK.md → Slow tier). Never a prerequisite of a cheap step.
  cost?: 'slow';
  run(ctx: Ctx): Promise<void>;
}

// The note on an owed step (ownRun): the report tells an owed row from an ordinary deferral by its prefix.
const OWN_RUN = 'own run: ';
export const ownRunNote = (id: string) =>
  `${OWN_RUN}not proven by this run — pnpm devcheck --tier delta --scenario ${id} --feature ${id}`;
export const isOwnRunNote = (note?: string): boolean => note?.startsWith(OWN_RUN) ?? false;

export interface Scenario {
  id: string;
  title: string;
  tiers: Tier[];
  rows: Row[]; // [] only for smoke, which proves the harness, not a feature
  steps: Step[];
  slowPaths?: string[]; // repo-relative globs (`**` crosses folders) a branch must touch for its slow steps to run
  // Its slow steps take a run of their own: a full run that would have taken them leaves them owed instead (listed by
  // name, in the status line too), and `--tier delta --scenario <id> --feature <id>` proves them (DEV-CHECK.md → Own
  // run). For a wait so long that a full run carrying it would hold the dev slot past a merge's hour.
  ownRun?: true;
  // Where it runs among the others: lower first, ties by id. The scenarios that predate discovery sit at 10, 20, …
  // 440 in their old order (scenarios/index.ts → LEGACY_ORDER, `list.ts` prints it); a new one must set this.
  order?: number;
  // 'iphone': the scenario drives the Simulator, so on slot A it runs in the iPhone lane as the Simulator's own user,
  // alongside the browser lane's scenarios rather than before them (lanes.ts, DEV-CHECK.md → Two users). Unset: the
  // browser lane. A one-user run (devb, no browser-user env file, DEVCHECK_LANES=one-user) runs everything as one.
  user?: 'iphone';
}

export interface Dates {
  today: string; // YYYY-MM-DD in America/Los_Angeles
  tomorrow: string;
}

export interface Ctx {
  page: PwPage;
  api: ApiClient;
  mcp: McpClient; // dev's /mcp as the test user, through the claude client (mcp-login.ts)
  testUser: string; // the email this lane signs in as (config.ts TEST_USERS)
  nonce: string; // unique per run — makes a title findable on screen; never a cleanup key
  dates: Dates;
  ui: Ui;
  shot(name: string): Promise<void>;
  createdIds(): string[]; // ids the ledger got from this run's UI creates, oldest first
  consoleErrors(): string[]; // console errors + uncaught page errors so far
  // Every real HTTP 429 the page got so far, as /api/<method> (pipeline.ts). Read from the response, not the
  // console, so one inside an injected-failure window counts too; the harness's own injected ones never do.
  throttled(): string[];
  // Fails dev's /api/<method> from the harness side (Playwright route), never a switch in shipped code: the
  // next `times` calls (default: every call) get `status` and `body`, or a dropped connection with `abort`. While
  // a failing one (dropped, or status ≥ 400) is active, the console's resource-load lines are this run's own doing and are left out of consoleErrors
  // (DEV-CHECK.md → Injected failures). Release it to pass through again; the pipeline releases any a step
  // left behind when its scenario ends.
  intercept(method: string, opts?: InterceptOpts): Promise<Interception>;
  ios: IosClient; // the Mac's iOS Simulator through the mailroom (ios.ts); unavailable → needsYou
  log(msg: string): void;
}

export interface InterceptOpts {
  status?: number; // default 429 — the one the app retries for every call
  times?: number;
  abort?: boolean;
  forward?: boolean; // send the real call first, then answer with `status`: a write that lands but reads as failed
  delayMs?: number; // hold the answer this long: a slow save, so a step can act while it is under way
  body?: unknown; // the JSON the injected response carries (default {}), e.g. a canned model reply at status 200
}

export interface Interception {
  hits(): number; // calls it failed
  passed(): number; // calls it let through (after `times` ran out)
  release(): Promise<void>;
}

// The ids of SettingsSection.tsx's SETTINGS_SECTIONS, in page order (a test pins the two equal).
export const SETTINGS_SECTION_IDS = [
  'categories',
  'places',
  'capture',
  'calendar',
  'notifications',
  'fuel',
  'preferences',
  'finances',
  'flux',
  'leetcode',
  'data',
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];
// Each section's header title, as the page shows it (its button's name starts with it).
export const SETTINGS_SECTION_TITLES: Record<SettingsSectionId, string> = {
  categories: 'Categories',
  places: 'Places',
  capture: 'Capture',
  calendar: 'Calendar',
  notifications: 'Notifications',
  fuel: 'Fuel',
  preferences: 'Preferences',
  finances: 'Finances',
  flux: 'Flux',
  leetcode: 'LeetCode',
  data: 'Data',
};
// A section's header: the button in its h2, by role and name — the name runs on into a count or a chip.
export const settingsHeader = (page: PwPage, id: SettingsSectionId) =>
  page
    .getByRole('heading', { level: 2, name: new RegExp(`^${SETTINGS_SECTION_TITLES[id]}`, 'i') })
    .getByRole('button');

export interface Ui {
  goto(path: string): Promise<void>;
  // Settings sections start collapsed (app/src/pages/Settings/SettingsSection.tsx): a full load of /settings,
  // then this section opened if it isn't. Never closes one, so it's safe to repeat. Every scenario that uses
  // a Settings control gets there through this (DEV-CHECK.md → Rows).
  openSettings(id: SettingsSectionId): Promise<void>;
  captureTask(line: string): Promise<void>;
  expectText(text: string | RegExp, timeoutMs?: number): Promise<void>;
  setTheme(theme: 'light' | 'dark'): Promise<void>;
  settle(): Promise<void>;
}

// A step that can't run here through no fault of the build — a fixture bank not linked yet or aged out of
// the lookback, the Mac asleep — says so instead of failing: `needsYou(reason)` marks the step `needs-you`,
// the rows its scenario's steps prove read "needs you: <reason>" in the report (matrix.ts), the scenario's
// later steps are left unrun (they build on it — its noConsoleErrors too, so a needs-you scenario checks no
// console), and the run stays green. Never for a bug — a real throw still fails the step — and never
// recorded under the run's own failures (those are the harness's). `stepOnly`: the cause is this step's alone
// (the sim's soft keyboard) and the later steps don't build on it, so they still run.
export class NeedsYou extends Error {
  readonly reason: string;
  readonly stepOnly: boolean;
  constructor(reason: string, stepOnly = false) {
    super(`needs you: ${reason}`);
    this.name = 'NeedsYou';
    this.reason = reason;
    this.stepOnly = stepOnly;
  }
}
export function needsYou(reason: string, opts: { stepOnly?: boolean } = {}): never {
  throw new NeedsYou(reason, opts.stepOnly);
}
export const needsYouReason = (err: unknown): string | null =>
  err instanceof NeedsYou ? err.reason : null;

// A scenario's last step: the run so far has no console error and no real 429 (DEV-CHECK.md → Throttles
// (429)). Its own step, proving no row, so either fails it without unproving the feature's rows.
export const noConsoleErrors: Step = {
  id: 'no-console-errors',
  title: 'No console errors or throttles on the way',
  entry: 'ui',
  async run(ctx) {
    const errors = ctx.consoleErrors();
    const throttled = ctx.throttled();
    const found = [
      ...(errors.length ? [`console errors: ${errors.join(' | ')}`] : []),
      ...(throttled.length ? [`throttled: ${throttled.join(', ')}`] : []),
    ];
    if (found.length) throw new Error(found.join(' — '));
  },
};

// A stretch of a step that may put a secret on screen (a token's show-once reveal). On any throw the page goes
// to about:blank before the error leaves — the pipeline's failure shot comes after — so not even a reveal that
// appeared once a wait had given up is shot; and the error is marked so the pipeline takes no failure shot at
// all (a page that wouldn't navigate is the case that needs it). Its text is scrubbed of anything shaped like a
// device token (apc_/apl_/apt_…): Playwright's call log previews the element it waited on — the reveal's text,
// which is the token. The error keeps its class, name and stack shape.
const withheld = new WeakSet<object>();
const SECRET_SHAPE = /ap[clt]_[A-Za-z0-9_-]{20,}/g;
export const scrubSecrets = (text: string): string => text.replace(SECRET_SHAPE, '[token]');
export const shotWithheld = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && withheld.has(err);
export async function hidingSecret<T>(
  page: Pick<PwPage, 'goto'>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    e.message = scrubSecrets(e.message);
    if (e.stack) e.stack = scrubSecrets(e.stack);
    withheld.add(e);
    await page.goto('about:blank').catch(() => undefined);
    throw e;
  }
}

// Resolves once every finite CSS transition/animation on the page has finished — a theme flip animates the
// palette, and a shot taken mid-way mixes both themes. Infinite ones (spinners) are left out.
const SETTLE = `Promise.all(document.getAnimations()
  .filter((a) => a.effect && a.effect.getComputedTiming().endTime !== Infinity)
  .map((a) => a.finished.catch(() => null))).then(() => null)`;

export const laDay = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d);

export function datesFor(now: Date): Dates {
  return { today: laDay(now), tomorrow: laDay(new Date(now.getTime() + 86_400_000)) };
}

export function createUi(page: PwPage): Ui {
  const ui: Ui = {
    async goto(path) {
      const url = `${targetOrigin()}${path}`;
      assertDevOrigin(url);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.locator(SHELL).waitFor({ timeout: 30_000 });
    },
    async openSettings(id) {
      await ui.goto('/settings');
      const header = settingsHeader(page, id);
      await header.waitFor({ timeout: 30_000 }); // a missing header throws: the id or the page moved
      if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
      for (let i = 0; (await header.getAttribute('aria-expanded')) !== 'true'; i++) {
        if (i === 50) throw new Error(`Settings › ${SETTINGS_SECTION_TITLES[id]} didn’t open`);
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    async captureTask(line) {
      await page.getByRole('button', { name: 'Task', exact: true }).click();
      const field = page.locator('textarea[aria-label="Capture task"]');
      await field.fill(line);
      // A save clears the field at once. A refusal keeps the text: on a throttled dev the category or place
      // list can still be loading ("Loading places…" — the notice goes once it lands), so press again then.
      // Only while the text is still there — a press after the field cleared could save it twice.
      const added = page.getByText(/Task added/).first();
      for (let i = 0; ; i++) {
        await field.press('Enter');
        if (
          await added.waitFor({ state: 'visible', timeout: 3_000 }).then(
            () => true,
            () => false,
          )
        )
          return;
        if ((await field.inputValue()) !== line || i === 4) break;
      }
      await ui.expectText(/Task added/, 15_000);
    },
    async expectText(text, timeoutMs = 10_000) {
      await page.getByText(text).first().waitFor({ state: 'visible', timeout: timeoutMs });
    },
    // ThemeProvider writes data-theme only when the setting changes, so a direct flip holds for a shot.
    async setTheme(theme) {
      await page.evaluate(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await ui.settle();
    },
    async settle() {
      await page.evaluate(SETTLE);
    },
  };
  return ui;
}

// Light then dark, then back to whatever the app had set.
export function makeShot(page: PwPage, ui: Ui, dir: string, prefix: () => string, index: string[]) {
  return async (name: string) => {
    await ui.settle(); // whatever the last click started (a lens pill's fade) finishes first
    const before = await page.evaluate<string | null>(
      `document.documentElement.getAttribute('data-theme')`,
    );
    for (const theme of ['light', 'dark'] as const) {
      await ui.setTheme(theme);
      const file = `${prefix()}-${name}-${theme}.png`;
      await page.screenshot({ path: join(dir, file), fullPage: true });
      index.push(file);
    }
    if (before) await ui.setTheme(before as 'light' | 'dark');
  };
}
