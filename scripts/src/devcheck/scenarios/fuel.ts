// Fuel on dev (docs/areas/fuel): the test user's Claude logs food over MCP, the importer runs twice through the
// API, the steps Shortcut's route is driven raw, and the Today view, Home's card and Settings › Fuel are used in
// the browser. Entries, foods, targets versions, day meta and the profile are ledger kinds (DEV-CHECK.md → What it
// guarantees). Every row is synthetic — the shared fixtures (packages/shared/src/fuel/fixtures.ts) and names
// carrying the run's nonce — and every row a write makes is ledgered from the answer's `created` list under a
// kind-prefixed id (api/core.ts FUEL_VIA), then cleaned by that id: an entry by (day, id), a food and a targets
// version by id, a day's flags/note/steps and the profile blanked (`fuel-meta:<run>:<day>`, `fuel-profile:<run>`,
// recorded before the first write that touches them, the browser's included). A health token's plaintext lives in
// this module's memory only.
//
// Days: the MCP rows log on a past day (PAST), the seed lands further back (SEED…SEED+4), and the UI rows use
// the app's today — targets start before all of them, so each has a live target. Order 380: after the MCP
// scenarios, before none that read Fuel.
import type { DevFuelDay } from '../api';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';

// The slice of @aperture/shared the scenario reads — loaded from source at run time (as siri-capture.ts does),
// so the fixtures, parser and chunker are the ones the app and Lambda run.
interface Shared {
  addDays(day: string, n: number): string;
  fuelSeedFixture(start: string, tag?: string): object;
  fuelLibraryFixtureMd(tag?: string): string;
  parseFuelImport(text: string): unknown;
  chunkFuelImport(p: unknown): Record<string, unknown>[];
}
const SHARED_SRC = new URL('../../../../packages/shared/src/', import.meta.url);
let sharedP: Promise<Shared> | undefined;
export const SHARED_FUEL_NAMES = [
  'addDays',
  'fuelSeedFixture',
  'fuelLibraryFixtureMd',
  'parseFuelImport',
  'chunkFuelImport',
] as const;
export const shared = (): Promise<Shared> =>
  (sharedP ??= Promise.all(
    ['dates.ts', 'fuel/fixtures.ts', 'fuel/import.ts'].map(
      (f) => import(new URL(f, SHARED_SRC).href) as Promise<object>,
    ),
  ).then((mods) => Object.assign({}, ...mods) as Shared));

export const FUEL_TOOL_NAMES = [
  'get_fuel_day',
  'list_fuel_days',
  'parse_food',
  'log_food',
  'update_food_entry',
  'delete_food_entry',
  'set_food_day',
  'search_foods',
  'list_usuals',
  'upsert_food',
  'get_targets',
  'set_targets',
  'get_nutrition_profile',
  'set_nutrition_profile',
] as const;
const TAG = 'devcheck_allergen'; // a synthetic allergen tag — never a real one
const TARGET = { cal: 2000, proteinG: 150, fatG: 60, carbsG: 200, steps: 8000 };

const fail = (msg: string): never => {
  throw new Error(msg);
};
const expect = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(`${what}: ${JSON.stringify(got)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A browser write lands a beat after the click: read the API until `ok`, up to ~8 s, and answer the last read.
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await read();
  for (let i = 0; i < 16 && !ok(v); i++) {
    await sleep(500);
    v = await read();
  }
  return v;
}
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The app's day: before the day start an hour belongs to yesterday.
const appDay = async (ctx: Ctx) => {
  const { dayStartHour } = await ctx.api.reads.getSettings();
  return laDay(new Date(Date.now() - dayStartHour * 3_600_000));
};
const n = (x: number) => Math.round(x).toLocaleString('en-US');
const foodName = (ctx: Ctx, what: string) => `devcheck ${ctx.nonce} ${what}`;

// What this run made and the days it uses, shared across steps (one run at a time, steps in order).
const made = {
  today: '',
  past: '',
  seed: '',
  from: '', // the targets' start, before every day the run uses
  foodId: '',
  entries: [] as string[], // ledger ids of the MCP-logged entries
  healthToken: '', // plaintext — never logged
};

async function days(ctx: Ctx) {
  const S = await shared();
  made.today = await appDay(ctx);
  made.past = S.addDays(made.today, -21);
  made.seed = S.addDays(made.today, -50);
  made.from = S.addDays(made.today, -60);
}

// The day's totals as the API reads them, for a UI or MCP read to match.
const apiDay = (ctx: Ctx, day: string): Promise<DevFuelDay> => ctx.api.reads.getFuelDay(day);

export const fuel: Scenario = {
  id: 'fuel',
  title: 'Fuel: food logged over MCP and in the app, the importer, the steps route',
  order: 380,
  tiers: ['full'],
  rows: [
    {
      id: 'mcp-listed',
      entry: 'mcp',
      kind: 'nominal',
      what: 'The 14 Fuel tools are listed; their text points at get_nutrition_profile and says cal',
    },
    {
      id: 'mcp-log',
      entry: 'mcp',
      kind: 'nominal',
      what: 'Claude logs a batch on a past day; the answer carries totals and what is left',
    },
    {
      id: 'mcp-allergen',
      entry: 'mcp',
      kind: 'edge',
      what: 'A food tagged with a profile allergen logs with a warning, never a refusal',
    },
    {
      id: 'mcp-reads',
      entry: 'mcp',
      kind: 'nominal',
      what: 'parse_food writes nothing; edit, delete, day facts and every read agree with the API',
    },
    {
      id: 'api-import',
      entry: 'api',
      kind: 'edge',
      what: 'The synthetic seed imports; a second import makes nothing; a partial day reads partial',
    },
    {
      id: 'api-steps',
      entry: 'api',
      kind: 'edge',
      what: 'The steps route refuses no token, a capture token and a bad date; a lower count never lowers the day',
    },
    {
      id: 'ui-today',
      entry: 'ui',
      kind: 'nominal',
      what: 'Today’s label matches the API at 440 and 390, light and dark; every field is 16px or more',
    },
    {
      id: 'ui-writes',
      entry: 'ui',
      kind: 'nominal',
      what: 'A usual chip logs; an entry’s eaten share and delete follow into the totals and survive a reload',
    },
    {
      id: 'ui-day',
      entry: 'ui',
      kind: 'nominal',
      what: 'Day arrows and Today move the view; the partial flag and note survive a reload on their day only',
    },
    {
      id: 'ui-home',
      entry: 'ui',
      kind: 'nominal',
      what: 'Home shows Fuel in the mode on screen, and it links to the Fuel page',
    },
    {
      id: 'ui-settings',
      entry: 'ui',
      kind: 'nominal',
      what: 'Settings: the nudge toggles survive a reload, a health token mints and revokes, a pasted library imports once',
    },
  ],
  steps: [
    {
      id: 'mcp-listed',
      title: 'tools/list has the Fuel tools, with the profile pointer and no kcal',
      entry: 'mcp',
      proves: ['mcp-listed'],
      async run(ctx) {
        const tools = await ctx.mcp.reads.toolSchemas();
        const names = new Set(tools.map((t) => t.name));
        const missing = FUEL_TOOL_NAMES.filter((t) => !names.has(t));
        expect(!missing.length, 'Fuel tools missing from tools/list', missing);
        for (const name of ['log_food', 'parse_food']) {
          const d = tools.find((t) => t.name === name)!.description ?? '';
          expect(d.includes('get_nutrition_profile'), `${name} names get_nutrition_profile`, d);
        }
        for (const t of tools.filter((x) =>
          (FUEL_TOOL_NAMES as readonly string[]).includes(x.name),
        ))
          expect(
            !/kcal/i.test((t.description ?? '').replace('never kcal', '')),
            `${t.name} says kcal`,
            t.description,
          );
      },
    },
    {
      id: 'mcp-log',
      title:
        'Profile, targets and a tagged food over MCP; a batch logs on a past day with a warning',
      entry: 'mcp',
      proves: ['mcp-log', 'mcp-allergen'],
      async run(ctx) {
        await days(ctx);
        await ctx.mcp.writes.setNutritionProfile({ allergens: [TAG] });
        const t = await ctx.mcp.writes.setTargets({ effectiveFrom: made.from, ...TARGET });
        expect(t.targets.cal === TARGET.cal, 'set_targets answered the numbers', t.targets);
        const food = await ctx.mcp.writes.upsertFood({
          name: foodName(ctx, 'bar'),
          basis: 'per_serving',
          servingLabel: '1 bar',
          cal: 200,
          proteinG: 20,
          fatG: 8,
          carbsG: 15,
          allergens: [TAG],
          isUsual: true,
        });
        expect(food.created, 'upsert_food made the food', food);
        made.foodId = food.food.id;
        const r = await ctx.mcp.writes.logFood({
          day: made.past,
          items: [
            { foodId: made.foodId, amount: 2, unit: 'serving' },
            {
              name: foodName(ctx, 'bowl'),
              amountText: '1 bowl',
              cal: 300,
              proteinG: 10,
              fatG: 10,
              carbsG: 40,
            },
          ],
        });
        made.entries = r.created.map((id) => `fuel-entry:${made.past}:${id}`);
        expect(r.created.length === 2, 'log_food made both entries', r.created);
        expect(r.day.day === made.past, 'log_food answered its day', r.day.day);
        expect(r.day.totals.cal === 700, 'totals add up (2 × 200 + 300)', r.day.totals);
        expect(r.day.remaining?.cal === TARGET.cal - 700, 'what is left follows', r.day.remaining);
        expect(
          r.warnings.some((w) => w.kind === 'allergen'),
          'the tagged food warned',
          r.warnings,
        );
        const day = await apiDay(ctx, made.past);
        expect(day.entries.length === 2, 'both entries written despite the warning', day.entries);
      },
    },
    {
      id: 'mcp-reads',
      title: 'parse_food writes nothing; update, set day, reads and get_day agree; delete',
      entry: 'mcp',
      proves: ['mcp-reads'],
      async run(ctx) {
        const before = await apiDay(ctx, made.past);
        const parsed = await ctx.mcp.reads.parseFood(`1 ${foodName(ctx, 'bar')}`);
        expect(parsed.items[0]?.foodId === made.foodId, 'parse_food matched the food', parsed);
        const after = await apiDay(ctx, made.past);
        expect(after.entries.length === before.entries.length, 'parse_food wrote nothing', after);

        const bar = before.entries.find((e) => e.cal === 400)!;
        const barId = made.entries.find((id) => id.endsWith(`:${bar.id}`))!;
        const upd = await ctx.mcp.writes.updateFoodEntry(barId, { fractionEaten: 0.5 });
        expect(upd.day.totals.cal === 500, 'half the bars eaten: 200 + 300', upd.day.totals);
        const set = await ctx.mcp.writes.setFoodDay(made.past, {
          partial: true,
          note: `devcheck ${ctx.nonce}`,
        });
        expect(set.day.partial && set.day.partialSetBy === 'user', 'partial set by you', set.day);

        const mcpDay = await ctx.mcp.reads.getFuelDay({ day: made.past });
        const api = await apiDay(ctx, made.past);
        expect(mcpDay.totals.cal === api.totals.cal, 'get_fuel_day = API', [mcpDay, api.totals]);
        const listed = await ctx.mcp.reads.listFuelDays({ from: made.past, to: made.past });
        expect(listed.length === 1, 'list_fuel_days has the day', listed);
        const found = await ctx.mcp.reads.searchFoods({ query: foodName(ctx, 'bar') });
        expect(found[0]?.id === made.foodId, 'search_foods finds the food', found);
        const usuals = await ctx.mcp.reads.listUsuals();
        expect(
          usuals.some((f) => f.id === made.foodId),
          'list_usuals has the usual',
          usuals,
        );
        const tg = await ctx.mcp.reads.getTargets({ day: made.past });
        expect(tg.live?.cal === TARGET.cal, 'get_targets has the live version', tg.live);
        const dayView = await ctx.mcp.reads.getDay({ day: made.past });
        expect(dayView.fuel?.totals.cal === api.totals.cal, 'get_day’s fuel block = API', dayView);

        const del = await ctx.mcp.writes.deleteFoodEntry(barId);
        expect(del.day.totals.cal === 300, 'deleting the bars leaves the bowl', del.day.totals);
      },
    },
    {
      id: 'api-import',
      title: 'The synthetic seed imports in chunks; the second run makes nothing',
      entry: 'api',
      proves: ['api-import'],
      async run(ctx) {
        const S = await shared();
        const text = JSON.stringify(S.fuelSeedFixture(made.seed, ` ${ctx.nonce}`));
        const chunks = S.chunkFuelImport(S.parseFuelImport(text));
        const run = async () => {
          let count = 0;
          for (const c of chunks) {
            const r = await ctx.api.writes.importFuel(c);
            count += r.foods.created + r.entries.created + r.targets.created;
          }
          return count;
        };
        const first = await run();
        expect(first > 0, 'the first import made rows', first);
        const second = await run();
        expect(second === 0, 'a second import makes nothing', second);
        const listed = await ctx.api.reads.listFuelDays(made.seed, S.addDays(made.seed, 4));
        expect(listed.length === 5, 'five seeded days', listed);
        const partial = listed.find((d) => d.day === S.addDays(made.seed, 1));
        expect(!!partial?.partial && partial.status !== 'under', 'the seed’s partial day', partial);
      },
    },
    {
      id: 'api-steps',
      title: 'POST /api/steps: refusals, a post, a lower post, a higher post',
      entry: 'api',
      proves: ['api-steps'],
      async run(ctx) {
        const health = await ctx.api.writes.mintScopedToken(
          `devcheck ${ctx.nonce} health`,
          'health',
        );
        made.healthToken = health.token;
        const capture = await ctx.api.writes.mintScopedToken(`devcheck ${ctx.nonce} capture`);
        const body = (steps: number, date = made.today) => ({ date, steps });
        const textOf = (b: unknown) => (b as { text?: unknown } | null)?.text;
        const refused = async (
          what: string,
          status: number,
          call: Promise<{ status: number; body: unknown }>,
        ) => {
          const r = await call;
          expect(r.status === status, `${what}: HTTP ${status}`, r);
          expect(
            typeof textOf(r.body) === 'string',
            `${what}: a JSON text, never the app shell`,
            r,
          );
        };
        await refused('no token', 401, ctx.api.writes.stepsRaw(null, body(100)));
        await refused('a capture token', 401, ctx.api.writes.stepsRaw(capture.token, body(100)));
        await refused('the app session', 401, ctx.api.writes.stepsRaw('jwt', body(100)));
        await refused('GET', 405, ctx.api.writes.stepsRaw(made.healthToken, '', { method: 'GET' }));
        await refused(
          'a bad date',
          422,
          ctx.api.writes.stepsRaw(made.healthToken, body(100, '2026-13-40')),
        );
        const post = async (steps: number) => {
          const r = await ctx.api.writes.stepsRaw(made.healthToken, body(steps));
          expect(r.status === 200, `posting ${steps}`, r);
          return r.body as { steps: number; text: string };
        };
        expect((await post(5000)).steps === 5000, 'the first post sets the day', made.today);
        expect((await post(3000)).steps === 5000, 'a lower post never lowers it', made.today);
        const higher = await post(7000);
        expect(higher.steps === 7000, 'a higher post raises it', higher);
        expect(/7,000/.test(higher.text), 'the answer says the count', higher.text);
        // The refusal texts are the unit tests' (lambdas/src/index.test.ts); here, the status and the shape.
        expect((await apiDay(ctx, made.today)).steps.count === 7000, 'the day reads 7,000', null);
      },
    },
    {
      id: 'ui-today',
      title: 'The Fuel page untouched at 440 and 390, light and dark; label = API',
      entry: 'ui',
      proves: ['ui-today'],
      async run(ctx) {
        await ctx.api.writes.logFood({
          day: made.today,
          items: [
            {
              name: foodName(ctx, 'plate'),
              amountText: '1 plate',
              cal: 640,
              proteinG: 45,
              fatG: 20,
              carbsG: 60,
            },
          ],
        });
        const api = await apiDay(ctx, made.today);
        await ctx.ui.goto('/fuel');
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
        await ctx.ui.expectText(foodName(ctx, 'plate'));
        const label =
          (await ctx.page.getByRole('region', { name: 'Day totals' }).textContent()) ?? '';
        expect(label.includes(`${n(api.totals.cal)} / ${n(TARGET.cal)} cal`), 'label = API', [
          label,
          api.totals,
        ]);
        // Text fields under 16px zoom iOS Safari on focus (CONVENTIONS.md → Text fields are 16px or larger).
        const small = await ctx.page.evaluate<string[]>(
          `[...document.querySelectorAll('main input:not([type=checkbox]):not([type=file]), main textarea, main select')].filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.getAttribute('aria-label') || el.closest('label')?.textContent || el.tagName)`,
        );
        expect(!small.length, 'every Fuel field is 16px or more', small);
        for (const theme of ['light', 'dark'] as const) {
          await ctx.ui.setTheme(theme);
          await ctx.shot(`today-440-${theme}`);
        }
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          for (const theme of ['light', 'dark'] as const) {
            await ctx.ui.setTheme(theme);
            await ctx.shot(`today-390-${theme}`);
          }
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
      },
    },
    {
      id: 'ui-writes',
      title: 'A usual chip logs; Eaten 50% and Delete follow into the totals and survive a reload',
      entry: 'ui',
      proves: ['ui-writes'],
      async run(ctx) {
        const bar = new RegExp(`^${escapeRe(foodName(ctx, 'bar'))}`);
        await ctx.page
          .getByRole('list', { name: 'Usuals' })
          .getByRole('button', { name: bar })
          .click();
        // The chip logs through the browser: the recorder files the entry from logFood's `created`.
        const day = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.entries.some((e) => e.name === foodName(ctx, 'bar')),
        );
        const chip = day.entries.find((e) => e.name === foodName(ctx, 'bar'));
        expect(!!chip, 'the chip logged the usual', day.entries);
        await ctx.page
          .getByRole('list', { name: 'Food entries' })
          .getByRole('button', { name: bar })
          .click();
        const sheet = ctx.page.getByRole('dialog', { name: 'Food entry' });
        await sheet.getByLabel('Eaten').selectOption({ label: '50%' });
        await sheet.getByRole('button', { name: 'Save' }).click();
        await sheet.getByText('Saved').waitFor(); // Save keeps the sheet open
        const half = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.entries.find((x) => x.id === chip!.id)?.fractionEaten === 0.5,
        );
        const e = half.entries.find((x) => x.id === chip!.id);
        expect(e?.fractionEaten === 0.5, 'Eaten 50% saved', e);
        await ctx.shot('entry-sheet');
        await sheet.getByRole('button', { name: 'Delete' }).click();
        const gone = await poll(
          () => apiDay(ctx, made.today),
          (d) => !d.entries.some((x) => x.id === chip!.id),
        );
        await ctx.page.reload();
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
        expect(!gone.entries.some((x) => x.id === chip!.id), 'Delete removed it', gone.entries);
        const label =
          (await ctx.page.getByRole('region', { name: 'Day totals' }).textContent()) ?? '';
        expect(label.includes(n(gone.totals.cal)), 'the label follows after a reload', label);
      },
    },
    {
      id: 'ui-day',
      title: 'Day arrows, Today; partial and note persist on their day only',
      entry: 'ui',
      proves: ['ui-day'],
      async run(ctx) {
        const S = await shared();
        ctx.api.writes.recordFuelDay(made.today); // the browser writes the day's flag and note below
        await ctx.page.getByRole('checkbox', { name: /Partial day/ }).click();
        const note = ctx.page.getByLabel('Day note');
        await note.fill(`devcheck ${ctx.nonce} note`);
        await ctx.page.getByLabel(/^Steps/).click(); // blur saves the note
        await poll(
          () => apiDay(ctx, made.today),
          (d) => d.partial.flag === true && d.note === `devcheck ${ctx.nonce} note`,
        );
        await ctx.page.reload();
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
        expect(
          (await note.inputValue()) === `devcheck ${ctx.nonce} note`,
          'the note survived a reload',
          await note.inputValue(),
        );
        expect(
          await ctx.page.getByRole('checkbox', { name: /Partial day/ }).isChecked(),
          'the partial flag survived a reload',
          null,
        );
        await ctx.page.getByRole('button', { name: 'Previous day' }).click();
        await ctx.ui.expectText(/Fuel · /);
        expect(
          ctx.page.url().includes(`day=${S.addDays(made.today, -1)}`),
          'the arrow moved one day back',
          ctx.page.url(),
        );
        expect(
          (await note.inputValue()) === '',
          'the neighbour day has no note',
          await note.inputValue(),
        );
        await ctx.page.getByRole('button', { name: 'Today', exact: true }).click();
        expect(!ctx.page.url().includes('day='), 'Today returned', ctx.page.url());
        const v = await apiDay(ctx, made.today);
        expect(v.partial.flag === true && v.note.length > 0, 'the API reads both', v.partial);
      },
    },
    {
      id: 'ui-home',
      title: 'Home shows Fuel and links to the page',
      entry: 'ui',
      proves: ['ui-home'],
      async run(ctx) {
        await ctx.ui.goto('/');
        // Day and night show a card with its link; morning a one-line link (Home's morning cap).
        const card = ctx.page.getByRole('link', { name: 'Log food' });
        const line = ctx.page.getByRole('link', { name: /^Fuel/ });
        await card.or(line).first().waitFor();
        await ctx.shot('home');
        await card.or(line).first().click();
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
        expect(
          new URL(ctx.page.url()).pathname === '/fuel',
          'the link lands on /fuel',
          ctx.page.url(),
        );
      },
    },
    {
      id: 'ui-settings',
      title: 'Settings › Fuel: toggles, a health token, a pasted library imported once',
      entry: 'ui',
      proves: ['ui-settings'],
      async run(ctx) {
        const S = await shared();
        await ctx.ui.goto('/settings');
        ctx.api.writes.recordReminderToggles(); // before the click: cleanup switches every toggle back on
        const toggle = ctx.page.getByRole('checkbox', { name: /^Log food at/ });
        await toggle.click();
        await poll(
          () => ctx.api.reads.getSettings() as Promise<{ nudgeFuelLog?: boolean }>,
          (st) => st.nudgeFuelLog === false,
        );
        await ctx.page.reload();
        expect(!(await toggle.isChecked()), 'the toggle stayed off after a reload', null);

        const section = ctx.page.locator('#fuel');
        await section.getByLabel('New token for').fill(`devcheck ${ctx.nonce} phone`);
        await section.getByRole('button', { name: 'Make health token' }).click();
        await section.getByLabel('Health token').waitFor();
        await ctx.shot('settings-health-token');
        await section.getByRole('button', { name: 'Done' }).click();
        const listed = await ctx.api.reads.listScopedTokens('health');
        const mine = listed.find((t) => t.name === `devcheck ${ctx.nonce} phone`);
        expect(
          !!mine && ctx.createdIds().includes(mine.id),
          'the minted token was recorded',
          listed,
        );
        await section.getByRole('button', { name: `Revoke devcheck ${ctx.nonce} phone` }).click();
        await section.getByRole('button', { name: 'Revoke', exact: true }).click();
        const after = await poll(
          () => ctx.api.reads.listScopedTokens('health'),
          (ts) => !ts.some((t) => t.id === mine!.id),
        );
        expect(!after.some((t) => t.id === mine!.id), 'Revoke removed it', after);

        const box = section.getByLabel('Or paste it');
        await box.fill(S.fuelLibraryFixtureMd(` ${ctx.nonce}`));
        const check = section.getByRole('button', { name: 'Check' });
        await check.click();
        await section.getByRole('region', { name: 'Import check' }).waitFor();
        await ctx.ui.expectText('Foods: 2 new, 0 updated, 0 unchanged');
        await ctx.shot('settings-import-check');
        await section.getByRole('button', { name: 'Import', exact: true }).click();
        await section.getByRole('region', { name: 'Import result' }).waitFor();
        await check.click();
        await ctx.ui.expectText('Foods: 0 new, 0 updated, 2 unchanged');
        const foods = await ctx.api.reads.searchFoods(ctx.nonce, 50);
        const recorded = foods.filter((f) => ctx.createdIds().includes(`fuel-food:${f.id}`));
        expect(recorded.length >= 2, 'the imported foods were recorded', foods);
      },
    },
    noConsoleErrors,
  ],
};
