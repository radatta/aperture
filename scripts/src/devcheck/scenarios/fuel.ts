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
import { fuelTargetsId, type DevFuelDay } from '../api';
import { laDay, noConsoleErrors, settingsHeader, type Ctx, type Scenario } from '../scenario';

// The slice of @aperture/shared the scenario reads — loaded from source at run time (as siri-capture.ts does),
// so the fixtures, parser and chunker are the ones the app and Lambda run.
interface Shared {
  addDays(day: string, n: number): string;
  fuelSeedFixture(start: string, tag?: string): object;
  fuelLibraryFixtureMd(tag?: string): string;
  stableId(day: string, key: string): string;
  parseFuelImport(text: string): { targets: { id: string; effectiveFrom: string }[] };
  chunkFuelImport(p: unknown): Record<string, unknown>[];
}
const SHARED_SRC = new URL('../../../../packages/shared/src/', import.meta.url);
let sharedP: Promise<Shared> | undefined;
export const SHARED_FUEL_NAMES = [
  'addDays',
  'fuelSeedFixture',
  'fuelLibraryFixtureMd',
  'stableId',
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
// The run's own targets; the seed's (2,000 cal, from SEED+2) differ in every number, so a read shows which is live.
const TARGET = { cal: 2100, proteinG: 150, fatG: 65, carbsG: 200, steps: 8000 };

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
  // The calorie minimum's finished days, on the seed's 2,000 cal target and a minimum of MINIMUM from `low` on.
  low: '', // 1,500 cal: under the minimum
  over: '', // 2,000 cal: on target
  light: '', // 900 cal: partial until somebody says it was everything
  minimumIds: [] as string[], // every version mcp-minimum wrote, as ledger ids: ui-minimum takes them all off
  seeded: false, // the seed's 2,000 cal targets are live
};
const MINIMUM = 1800;

async function days(ctx: Ctx) {
  const S = await shared();
  made.today = await appDay(ctx);
  made.past = S.addDays(made.today, -21);
  made.seed = S.addDays(made.today, -50);
  made.from = S.addDays(made.today, -60);
  made.low = S.addDays(made.today, -14);
  made.over = S.addDays(made.today, -13);
  made.light = S.addDays(made.today, -12);
}
// Every step's first line: the days once per run (mcp-log sets them; a run that skips it still has them), and
// what an earlier step made, named, so a filtered run fails on what it lacks rather than on an empty id.
async function ready(ctx: Ctx, ...needs: ('food' | 'entries' | 'token' | 'seed' | 'minimum')[]) {
  if (!made.today) await days(ctx);
  const have = {
    food: made.foodId,
    entries: made.entries.length,
    token: made.healthToken,
    seed: made.seeded,
    minimum: made.minimumIds.length,
  };
  const FROM = {
    food: 'mcp-log',
    entries: 'mcp-log',
    token: 'api-steps',
    seed: 'api-import',
    minimum: 'mcp-minimum',
  };
  const lacking = needs.filter((k) => !have[k]);
  if (lacking.length) fail(`needs ${[...new Set(lacking.map((k) => FROM[k]))].join(' / ')} first`);
}
// The seed's import, as the API takes it. Every row's id is this run's own: an import skips an id it has seen, a
// deleted one too, and dev keeps a deleted row's copy for a while. Entry ids hash the name and foods match by it
// (both carry the nonce), but a targets id comes from its day alone, so it gets the nonce here.
export async function seedChunks(seed: string, nonce: string): Promise<Record<string, unknown>[]> {
  const S = await shared();
  const parsed = S.parseFuelImport(JSON.stringify(S.fuelSeedFixture(seed, ` ${nonce}`)));
  const targets = parsed.targets.map((t) => ({
    ...t,
    id: S.stableId(t.effectiveFrom, `targets|${nonce}`),
  }));
  return S.chunkFuelImport({ ...parsed, targets });
}
// An MCP refusal: the server answered an error, and its text says why.
const refusedWith = (what: string, r: { isError: boolean; text: string }, why: RegExp) =>
  expect(r.isError && why.test(r.text), `${what} refused (${why})`, r);

// One entry of `cal` calories on a day; answers its ledger id.
async function eat(ctx: Ctx, day: string, cal: number): Promise<string> {
  const r = await ctx.api.writes.logFood({
    day,
    items: [
      {
        name: foodName(ctx, `meal ${cal}`),
        amountText: '1 meal',
        cal,
        proteinG: 30,
        fatG: 20,
        carbsG: 60,
      },
    ],
  });
  return `fuel-entry:${day}:${r.created[0]}`;
}
// Nothing wider than the screen: a sideways scroll on the phone is a layout bug a shot can hide.
async function fits(ctx: Ctx, where: string) {
  const w = await ctx.page.evaluate<[number, number]>(
    `[document.documentElement.scrollWidth, document.documentElement.clientWidth]`,
  );
  expect(w[0] <= w[1], `no sideways scroll at ${where}`, w);
}
// A shot at 440 and 390 wide; ctx.shot takes light and dark itself.
async function atBothWidths(ctx: Ctx, name: string) {
  await fits(ctx, `440 ${name}`);
  await ctx.shot(`${name}-440`);
  await ctx.page.setViewportSize({ width: 390, height: 844 });
  try {
    await fits(ctx, `390 ${name}`);
    await ctx.shot(`${name}-390`);
  } finally {
    await ctx.page.setViewportSize({ width: 440, height: 956 });
  }
}
const refusalOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => String(e),
  );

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
      what: 'The 14 Fuel tools are listed; their text points at get_nutrition_profile, says cal, and has the rules for logging homemade food and saving a dish',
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
      id: 'mcp-combo',
      entry: 'mcp',
      kind: 'edge',
      what: 'A food saved without allergens reads not published, never "none"; a combo of it and a tagged food warns for both, on save, parse and log',
    },
    {
      id: 'mcp-reads',
      entry: 'mcp',
      kind: 'nominal',
      what: 'parse_food writes nothing; edit, delete, day facts and every read agree with the API',
    },
    {
      id: 'mcp-refusals',
      entry: 'mcp',
      kind: 'edge',
      what: 'log_food refuses an unknown food with no numbers, 26 items, a made-up unit and an eatenAt in seconds; a bad day, steps out of range and an unknown entry are refused; nothing changes',
    },
    {
      id: 'api-import',
      entry: 'api',
      kind: 'edge',
      what: 'The synthetic seed imports with its five day kinds and its targets live; a second import writes nothing',
    },
    {
      id: 'mcp-minimum',
      entry: 'mcp',
      kind: 'nominal',
      what: 'set_targets takes a calorie minimum, get_targets reads it, and a finished day under it reads below; one above the calorie target is refused; null clears it',
    },
    {
      id: 'api-minimum',
      entry: 'api',
      kind: 'edge',
      what: 'A minimum above the target, one a lower target would leave above it, a fraction and a negative are refused and nothing changes; today under it keeps its usual status; a day under 1,000 cal is partial until it’s called a light day, then below',
    },
    {
      id: 'ui-minimum',
      entry: 'ui',
      kind: 'nominal',
      what: 'A finished day under the minimum says Below minimum at 440 and 390, light and dark; one over it doesn’t; Home’s night card never says it about today, a light day included',
    },
    {
      id: 'api-steps',
      entry: 'api',
      kind: 'edge',
      what: 'The steps route refuses no token, a capture token, a bad date and a count out of range; a lower count never lowers the day',
    },
    {
      id: 'ui-today',
      entry: 'ui',
      kind: 'nominal',
      what: 'Today’s label matches the API at 440 and 390, light and dark, with no sideways scroll; every field is 16px or more',
    },
    {
      id: 'ui-writes',
      entry: 'ui',
      kind: 'nominal',
      what: 'A usual chip and quick add log; an unknown food blocks with the text kept; an entry’s eaten share and delete follow into the totals and survive a reload',
    },
    {
      id: 'ui-share',
      entry: 'ui',
      kind: 'edge',
      what: 'Half of an unknown food: its row shows the share, and the numbers typed are the numbers logged',
    },
    {
      id: 'ui-day',
      entry: 'ui',
      kind: 'nominal',
      what: 'Day arrows, ← and Today move the view; the partial flag, note and typed steps survive a reload on their day only; bad steps are refused',
    },
    {
      id: 'ui-home',
      entry: 'ui',
      kind: 'nominal',
      what: 'Home shows Fuel in the mode on screen, and it links to the Fuel page',
    },
    {
      id: 'ui-minimum-set',
      entry: 'ui',
      kind: 'nominal',
      what: 'Settings: a minimum saves and survives a reload, a later version left blank carries it, 0 takes it off; a refused one (the server’s 400, injected) keeps the typed number with why',
    },
    {
      id: 'ui-allergens',
      entry: 'ui',
      kind: 'nominal',
      what: 'Settings: the foods missing allergens, usuals first; None saves at once and changes nothing else of the food, typed tags save in the stored form; a fixed row says what it saved and is gone after a reload, and with none left the list says so',
    },
    {
      id: 'ui-import-skip',
      entry: 'ui',
      kind: 'edge',
      what: 'Settings: a pasted file with one over-long field lists that row by number, name and column, and the rest imports',
    },
    {
      id: 'ui-settings',
      entry: 'ui',
      kind: 'nominal',
      what: 'Settings: the Log food and Food left toggles survive a reload, a targets version adds and removes with the Fuel header following its calories, its line breaks only after a dot, the allergen tags save, a health token mints and revokes, a pasted library imports once',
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
        const log = tools.find((t) => t.name === 'log_food')!.description ?? '';
        expect(log.includes('one item per ingredient'), 'log_food splits homemade food', log);
        const save = tools.find((t) => t.name === 'upsert_food')!.description ?? '';
        expect(save.includes('as a combo'), 'upsert_food saves a dish as a combo', save);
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
        await ready(ctx, 'food', 'entries');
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
        const back = await apiDay(ctx, made.past);
        expect(
          back.partial.flag === true && back.note === `devcheck ${ctx.nonce}`,
          'the API reads the flag and note back',
          back,
        );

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
        const gone = await apiDay(ctx, made.past);
        expect(
          !gone.entries.some((e) => e.id === bar.id) && gone.totals.cal === 300,
          'the API reads the delete back',
          gone,
        );
      },
    },
    {
      id: 'mcp-combo',
      title: 'An omitted allergens is not published; a combo warns for what its parts hold',
      entry: 'mcp',
      proves: ['mcp-combo'],
      async run(ctx) {
        await ready(ctx, 'food');
        const numbers = { basis: 'per_serving', cal: 100, proteinG: 5, fatG: 5, carbsG: 10 };
        const plain = await ctx.mcp.writes.upsertFood({ name: foodName(ctx, 'dip'), ...numbers });
        expect(plain.food.allergens === null, 'no allergens sent = not published', plain.food);
        const both = (what: string, w: { kind: string }[]) =>
          expect(
            w.some((x) => x.kind === 'allergen') &&
              w.some((x) => x.kind === 'allergens_unpublished'),
            `${what} warns for the match and the unpublished part`,
            w,
          );
        const combo = await ctx.mcp.writes.upsertFood({
          name: foodName(ctx, 'box'),
          ...numbers,
          allergens: [], // a combo's own "none" never hides its parts
          components: [made.foodId, plain.food.id].map((foodId) => ({
            foodId,
            amount: 1,
            unit: 'serving',
          })),
        });
        both('upsert_food', combo.warnings);
        // A read may trail the save by a moment on dev.
        const parsed = await poll(
          () => ctx.mcp.reads.parseFood(foodName(ctx, 'box')),
          (p) => p.items[0]?.foodId === combo.food.id,
        );
        both('parse_food', parsed.warnings);
        const r = await ctx.mcp.writes.logFood({
          day: made.past,
          items: [{ foodId: combo.food.id }],
        });
        both('log_food', r.warnings);
        const entry = r.day.entries.find((e) => e.id === r.created[0]);
        expect(entry?.cal === 300, 'the combo logs its parts’ sum (200 + 100)', entry);
        await ctx.mcp.writes.deleteFoodEntry(`fuel-entry:${made.past}:${r.created[0]}`);
      },
    },
    {
      id: 'mcp-refusals',
      title: 'Fuel writes the server must refuse, over MCP; the day and the library are unchanged',
      entry: 'mcp',
      proves: ['mcp-refusals'],
      async run(ctx) {
        await ready(ctx, 'food');
        const before = await apiDay(ctx, made.past);
        const foods = (await ctx.api.reads.searchFoods(ctx.nonce, 50)).length;
        const w = ctx.mcp.writes;
        const log = (items: Record<string, unknown>[]) =>
          w.refusal('log_food', { day: made.past, items });
        refusedWith(
          'an unknown food with no numbers',
          await log([{ name: foodName(ctx, 'unlisted') }]),
          /is not in the library/,
        );
        const many = Array.from({ length: 26 }, () => ({ foodId: made.foodId, amount: 1 }));
        refusedWith('26 items', await log(many), /25/);
        refusedWith(
          'a made-up unit',
          await log([{ foodId: made.foodId, amount: 6, unit: 'oz' }]),
          /unit must be one of/,
        );
        refusedWith(
          'eatenAt in seconds',
          await w.refusal('log_food', {
            items: [{ foodId: made.foodId, amount: 1, eatenAt: Math.floor(Date.now() / 1000) }],
          }),
          /eatenAt must be epoch milliseconds/,
        );
        for (const steps of [-5, 200_001])
          refusedWith(
            `steps ${steps}`,
            await w.refusal('set_food_day', { day: made.past, steps }, { day: made.past }),
            /steps must be a whole number/,
          );
        // A ULID no row can have (the spec's own example): a regression that took the call can't touch a row.
        refusedWith(
          'an unknown entry',
          await w.refusal('update_food_entry', {
            day: made.past,
            id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
            fractionEaten: 0.5,
          }),
          /No entry/,
        );
        const badDay: unknown = await ctx.mcp.reads
          .getFuelDay({ day: '2026-13-40' })
          .catch((err: unknown) => String(err));
        expect(
          typeof badDay === 'string' && /Invalid day/.test(badDay),
          'a bad day refused',
          badDay,
        );
        const after = await apiDay(ctx, made.past);
        expect(
          after.entries.length === before.entries.length &&
            after.totals.cal === before.totals.cal &&
            after.steps.count === before.steps.count,
          'the day is unchanged',
          [before.totals, after.totals, after.steps],
        );
        const foodsAfter = (await ctx.api.reads.searchFoods(ctx.nonce, 50)).length;
        expect(foodsAfter === foods, 'the library is unchanged', [foods, foodsAfter]);
      },
    },
    {
      id: 'api-import',
      title: 'The synthetic seed imports in chunks; the second run makes nothing',
      entry: 'api',
      proves: ['api-import'],
      async run(ctx) {
        await ready(ctx);
        const S = await shared();
        const chunks = await seedChunks(made.seed, ctx.nonce);
        // What a run made, and what it wrote over: a second run must do neither.
        const run = async () => {
          const t = { made: 0, wrote: 0 };
          for (const c of chunks) {
            const r = await ctx.api.writes.importFuel(c);
            t.made += r.foods.created + r.entries.created + r.targets.created;
            t.wrote += r.foods.updated + r.days.written;
          }
          return t;
        };
        const first = await run();
        expect(first.made > 0, 'the first import made rows', first);
        const second = await run();
        expect(second.made === 0 && second.wrote === 0, 'a second import writes nothing', second);
        // The fixture's five days (packages/shared/src/fuel/fixtures.ts): under, flagged partial, partial by the
        // under-1,000 rule, hit, close.
        const listed = await ctx.api.reads.listFuelDays(made.seed, S.addDays(made.seed, 4));
        const kinds = listed.map((d) =>
          d.status === 'partial'
            ? `partial:${d.partial.flag === true ? 'flag' : 'auto'}`
            : d.status,
        );
        expect(
          JSON.stringify(kinds) ===
            JSON.stringify(['under', 'partial:flag', 'partial:auto', 'hit', 'close']),
          'the five seeded days, in order',
          listed,
        );
        // The seed's targets version (from SEED+2) is newer than the run's (from FROM): live from then on.
        const { live } = await ctx.api.reads.getNutritionTargets();
        expect(
          live?.effectiveFrom === S.addDays(made.seed, 2) && live.cal !== TARGET.cal,
          'the seed’s targets are live',
          live,
        );
        made.seeded = true;
      },
    },
    {
      id: 'mcp-minimum',
      title: 'A calorie minimum over MCP: set, read, refused above the target, cleared, set again',
      entry: 'mcp',
      proves: ['mcp-minimum'],
      async run(ctx) {
        await ready(ctx, 'seed');
        const read = (ok: (floor: number | null | undefined) => boolean) =>
          poll(async () => (await ctx.mcp.reads.getTargets({ day: made.low })).live?.calFloor, ok);
        const set = async (calFloor: number | null) => {
          const r = await ctx.mcp.writes.setTargets({ effectiveFrom: made.low, calFloor });
          made.minimumIds.push(fuelTargetsId(r.targets.id));
          return r;
        };
        const t = await set(MINIMUM);
        expect(
          t.created && t.targets.calFloor === MINIMUM && t.targets.cal === 2000,
          'set_targets wrote the minimum and carried the rest',
          t,
        );
        expect((await read((f) => f === MINIMUM)) === MINIMUM, 'get_targets reads it', t);
        refusedWith(
          'a minimum above the target',
          await ctx.mcp.writes.refusal('set_targets', {
            effectiveFrom: made.low,
            calFloor: 2100,
          }),
          /The minimum \(2,100\) is above the calorie target \(2,000\)/,
        );
        await set(null);
        expect((await read((f) => f === null)) === null, 'null clears it', made.low);
        await set(MINIMUM);
        await eat(ctx, made.low, 1500);
        const day = await poll(
          () => ctx.mcp.reads.getFuelDay({ day: made.low }),
          (d) => d.status === 'below',
        );
        expect(day.status === 'below', 'get_fuel_day: a finished day under it reads below', day);
      },
    },
    {
      id: 'api-minimum',
      title: 'Minimums the API must refuse; today, a light day and a partial day under one',
      entry: 'api',
      proves: ['api-minimum'],
      async run(ctx) {
        await ready(ctx, 'minimum');
        const versions = async () =>
          JSON.stringify((await ctx.api.reads.getNutritionTargets()).versions);
        const before = await versions();
        for (const [input, why] of [
          [{ calFloor: 2100 }, /The minimum \(2,100\) is above the calorie target \(2,000\)/],
          [{ cal: 1700 }, /The minimum \(1,800\) is above the calorie target \(1,700\)/],
          [{ calFloor: 1500.5 }, /minimum must be a whole number|calFloor/],
          [{ calFloor: -1 }, /minimum must be a whole number|calFloor/],
        ] as const) {
          const err = await refusalOf(
            ctx.api.writes.setNutritionTargets({ effectiveFrom: made.low, ...input }),
          );
          expect(
            err !== null && err.includes('HTTP 400') && why.test(err),
            `${JSON.stringify(input)} refused`,
            err,
          );
        }
        expect((await versions()) === before, 'no version changed', before);

        // The same 1,500 cal: finished, under the minimum; today, its usual status.
        const statusOn = (day: string, want: string) =>
          poll(
            async () => (await apiDay(ctx, day)).status,
            (s) => s === want,
          );
        expect((await statusOn(made.low, 'below')) === 'below', 'a finished low day', made.low);
        const listed = await ctx.api.reads.listFuelDays(made.low, made.low);
        expect(listed[0]?.status === 'below', 'the list of days agrees', listed);
        const todays = await eat(ctx, made.today, 1500);
        expect((await statusOn(made.today, 'under')) === 'under', 'today, not over yet', null);
        await ctx.api.writes.deleteFoodEntry(todays);
        await eat(ctx, made.over, 2000);
        expect((await statusOn(made.over, 'hit')) === 'hit', 'a finished day over it', null);

        // Under 1,000 cal: partial comes first, until it's called a light day.
        await eat(ctx, made.light, 900);
        expect((await statusOn(made.light, 'partial')) === 'partial', 'no answer: partial', null);
        await ctx.api.writes.setFoodDay(made.light, { partial: false });
        expect((await statusOn(made.light, 'below')) === 'below', 'a light day: below', null);
        await ctx.api.writes.setFoodDay(made.light, { partial: true });
        expect((await statusOn(made.light, 'partial')) === 'partial', 'flagged: partial', null);
      },
    },
    {
      id: 'ui-minimum',
      title: 'Below minimum on a finished day, never on today',
      entry: 'ui',
      proves: ['ui-minimum'],
      async run(ctx) {
        await ready(ctx, 'minimum');
        const label = ctx.page.getByRole('region', { name: 'Day totals' });
        await ctx.ui.goto(`/fuel?day=${made.low}`);
        await label.getByText('Below minimum', { exact: true }).waitFor({ timeout: 15_000 });
        await atBothWidths(ctx, 'below-minimum');
        await ctx.ui.goto(`/fuel?day=${made.over}`);
        await label.getByText('On target', { exact: true }).waitFor({ timeout: 15_000 });

        // Home at night: today under the minimum, by its size and as a light day. It still has hours to go.
        const below = ctx.page.getByText('Below minimum', { exact: true });
        const night = async (what: string) => {
          await ctx.ui.goto('/');
          await ctx.page.getByRole('button', { name: 'Night', exact: true }).click();
          // The card's own pill: strict, so a second "Under" on the page fails here instead of passing for it.
          await ctx.page.getByText('Under', { exact: true }).waitFor({ timeout: 15_000 });
          expect((await below.count()) === 0, `${what} isn’t called below the minimum`, null);
        };
        const part = await eat(ctx, made.today, 900);
        await ctx.api.writes.setFoodDay(made.today, { partial: false });
        await poll(
          async () => (await apiDay(ctx, made.today)).status,
          (s) => s === 'under',
        );
        await night('a light day today');
        await ctx.shot('night-low-today');
        await ctx.api.writes.setFoodDay(made.today, { partial: null });
        const rest = await eat(ctx, made.today, 600);
        await poll(
          async () => (await apiDay(ctx, made.today)).status,
          (s) => s === 'under',
        );
        await night('1,500 cal today');
        // Today and the live targets as the later steps expect them.
        for (const id of [part, rest]) await ctx.api.writes.deleteFoodEntry(id);
        for (const id of new Set(made.minimumIds)) await ctx.api.writes.deleteNutritionTargets(id);
        made.minimumIds = [];
        const { live } = await poll(
          () => ctx.api.reads.getNutritionTargets(),
          (t) => !t.live?.calFloor,
        );
        expect(!live?.calFloor, 'the minimum is gone', live);
      },
    },
    {
      id: 'api-steps',
      title: 'POST /api/steps: refusals, a post, a lower post, a higher post',
      entry: 'api',
      proves: ['api-steps'],
      async run(ctx) {
        await ready(ctx);
        const health = await ctx.api.writes.mintScopedToken(
          `devcheck ${ctx.nonce} health`,
          'health',
        );
        made.healthToken = health.token;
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
        // Minted for this one refusal and revoked at once, pass or fail: siri-capture's teardown counts every token
        // named for this run.
        const capture = await ctx.api.writes.mintScopedToken(`devcheck ${ctx.nonce} capture`);
        try {
          await refused('a capture token', 401, ctx.api.writes.stepsRaw(capture.token, body(100)));
        } finally {
          await ctx.api.writes.revokeScopedToken(capture.info.id);
        }
        await refused('the app session', 401, ctx.api.writes.stepsRaw('jwt', body(100)));
        await refused('GET', 405, ctx.api.writes.stepsRaw(made.healthToken, '', { method: 'GET' }));
        await refused(
          'a bad date',
          422,
          ctx.api.writes.stepsRaw(made.healthToken, body(100, '2026-13-40')),
        );
        for (const steps of [-5, 200_001])
          await refused(
            `steps ${steps}`,
            422,
            ctx.api.writes.stepsRaw(made.healthToken, body(steps)),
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
        await ready(ctx);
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
        // The live target is the seed's by now (api-import), not TARGET: the label reads the API's.
        expect(
          !!api.target && label.includes(`${n(api.totals.cal)} / ${n(api.target.cal)} cal`),
          'label = API',
          [label, api.totals, api.target],
        );
        // Text fields under 16px zoom iOS Safari on focus (CONVENTIONS.md → Text fields are 16px or larger).
        const small = await ctx.page.evaluate<string[]>(
          `[...document.querySelectorAll('main input:not([type=checkbox]):not([type=file]), main textarea, main select')].filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.getAttribute('aria-label') || el.closest('label')?.textContent || el.tagName)`,
        );
        expect(!small.length, 'every Fuel field is 16px or more', small);
        for (const theme of ['light', 'dark'] as const) {
          await ctx.ui.setTheme(theme);
          await fits(ctx, `440 ${theme}`);
          await ctx.shot(`today-440-${theme}`);
        }
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          for (const theme of ['light', 'dark'] as const) {
            await ctx.ui.setTheme(theme);
            await fits(ctx, `390 ${theme}`);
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
        await ready(ctx, 'food');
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
        await sheet.getByRole('button', { name: 'Save', exact: true }).click();
        await sheet.getByText('Saved').waitFor(); // Save keeps the sheet open
        const half = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.entries.find((x) => x.id === chip!.id)?.fractionEaten === 0.5,
        );
        const e = half.entries.find((x) => x.id === chip!.id);
        expect(e?.fractionEaten === 0.5, 'Eaten 50% saved', e);
        await ctx.shot('entry-sheet');
        await sheet.getByRole('button', { name: 'Delete…' }).click(); // two steps: then the confirm
        await sheet.getByRole('button', { name: 'Delete', exact: true }).click();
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

        // Quick add: Check reads the text, Log writes it (the recorder files it from logFood's `created`).
        const add = ctx.page.getByRole('form', { name: 'Add food' });
        const field = add.getByLabel('Quick add', { exact: true });
        await field.fill(`1 ${foodName(ctx, 'bar')}`);
        await add.getByRole('button', { name: 'Check', exact: true }).click();
        await add.getByRole('list', { name: 'What quick add read' }).waitFor();
        await ctx.shot('quick-add-check');
        const bars = (d: DevFuelDay) =>
          d.entries.filter((e) => e.name === foodName(ctx, 'bar')).length;
        const barsBefore = bars(gone);
        await add.getByRole('button', { name: 'Log', exact: true }).click();
        const logged = await poll(
          () => apiDay(ctx, made.today),
          (d) => bars(d) > barsBefore,
        );
        expect(bars(logged) === barsBefore + 1, 'quick add logged the food once', logged.entries);
        const cleared = await poll(
          () => field.inputValue(),
          (v) => v === '',
        );
        expect(cleared === '', 'the field clears once it logged', cleared);
        // An unknown food: Log blocks, the text stays, nothing is written.
        const unknown = `1 bowl unlisted${ctx.nonce}`;
        await field.fill(unknown);
        await add.getByRole('button', { name: 'Check', exact: true }).click();
        await add.getByRole('list', { name: 'What quick add read' }).waitFor();
        await add.getByRole('button', { name: 'Log', exact: true }).click();
        await add
          .getByRole('alert')
          .getByText(/add its numbers/)
          .waitFor();
        expect(
          (await field.inputValue()) === unknown,
          'the typed text stays',
          await field.inputValue(),
        );
        await ctx.shot('quick-add-unknown');
        const still = await apiDay(ctx, made.today);
        expect(
          still.entries.length === logged.entries.length,
          'an unknown food writes nothing',
          still.entries,
        );
        await field.fill(''); // leaves the page as it found it for the next step
      },
    },
    {
      id: 'ui-share',
      title: 'Half of an unknown food logs the numbers typed for it, once',
      entry: 'ui',
      proves: ['ui-share'],
      async run(ctx) {
        await ready(ctx);
        const name = `stew${ctx.nonce}`;
        const add = ctx.page.getByRole('form', { name: 'Add food' });
        await add.getByLabel('Quick add', { exact: true }).fill(`half a ${name}`);
        await add.getByRole('button', { name: 'Check', exact: true }).click();
        const row = add
          .getByRole('list', { name: 'What quick add read' })
          .getByRole('listitem')
          .filter({ hasText: name });
        await row.waitFor();
        const text = (await row.textContent()) ?? '';
        expect(/half/.test(text) && /what you ate/.test(text), 'the row shows the share', text);
        for (const [label, v] of [
          ['Cal', '400'],
          ['Protein g', '20'],
          ['Fat g', '15'],
          ['Carbs g', '45'],
        ] as const)
          await row.getByLabel(label, { exact: true }).fill(v);
        await ctx.shot('quick-add-share');
        const before = await apiDay(ctx, made.today);
        await add.getByRole('button', { name: 'Log', exact: true }).click();
        const named = (d: DevFuelDay) => d.entries.filter((e) => e.name === name);
        const after = await poll(
          () => apiDay(ctx, made.today),
          (d) => named(d).length > 0,
        );
        const [e, ...more] = named(after);
        expect(!!e && !more.length, 'logged once', after.entries);
        expect(e!.cal === 400 && e!.fractionEaten === 1, 'the entry holds what was typed', e);
        expect(
          Math.round(after.totals.cal - before.totals.cal) === 400,
          'the day went up by what was typed',
          [before.totals, after.totals],
        );
        // Off the day again: the next step needs today under the partial line.
        // The API can answer before the page's own response is in the ledger, which the delete needs.
        const ledgerId = `fuel-entry:${made.today}:${e!.id}`;
        const inLedger = await poll(
          async () => ctx.createdIds().includes(ledgerId),
          (v) => v,
        );
        expect(inLedger, 'the recorder filed the entry', ledgerId);
        await ctx.api.writes.deleteFoodEntry(ledgerId);
        await ctx.page.reload();
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
      },
    },
    {
      id: 'ui-day',
      title: 'Day arrows, Today; partial and note persist on their day only',
      entry: 'ui',
      proves: ['ui-day'],
      async run(ctx) {
        await ready(ctx);
        const S = await shared();
        ctx.api.writes.recordFuelDay(made.today); // the browser writes the day's flag, note and steps below
        // A day under the partial line starts checked (automatic): the first click sets it false, so set
        // false, wait for the box to follow, then true — both of the user's settings go through the page.
        const box = ctx.page.getByRole('checkbox', { name: /Partial day/ });
        const start = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.partial.auto,
        );
        expect(start.partial.auto, 'today starts under the partial line', start.totals);
        expect(
          await poll(
            () => box.isChecked(),
            (v) => v,
          ),
          'the box starts ticked on an automatic partial day',
          start.partial,
        );
        await box.click();
        const off = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.partial.flag === false,
        );
        expect(
          off.partial.flag === false,
          'unticking an automatic partial day saved false',
          off.partial,
        );
        expect(
          !(await poll(
            () => box.isChecked(),
            (v) => !v,
          )),
          'the box follows the saved flag',
          null,
        );
        await box.click();
        const note = ctx.page.getByLabel('Day note');
        await note.fill(`devcheck ${ctx.nonce} note`);
        await ctx.page.getByLabel(/^Steps/).click(); // blur saves the note
        const flagged = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.partial.flag === true && d.note === `devcheck ${ctx.nonce} note`,
        );
        expect(
          flagged.partial.flag === true && flagged.note === `devcheck ${ctx.nonce} note`,
          'the partial flag and note saved',
          { partial: flagged.partial, note: flagged.note },
        );
        // Steps typed by hand: a bad count is refused with the text kept, a whole one saves (a set, not a raise).
        const steps = ctx.page.getByLabel(/^Steps/);
        const stepsBefore = (await apiDay(ctx, made.today)).steps.count;
        await steps.fill('12.5');
        await steps.press('Enter'); // blur commits
        await ctx.page
          .getByRole('alert')
          .getByText(/Steps must be a whole number/)
          .waitFor();
        expect((await steps.inputValue()) === '12.5', 'the bad count stays typed', null);
        expect(
          (await apiDay(ctx, made.today)).steps.count === stepsBefore,
          'a bad count writes nothing',
          stepsBefore,
        );
        await steps.fill('8123');
        await steps.press('Enter');
        const typed = await poll(
          () => apiDay(ctx, made.today),
          (d) => d.steps.count === 8123,
        );
        expect(typed.steps.count === 8123, 'typed steps saved', typed.steps);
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
        expect(
          (await ctx.page.getByLabel(/^Steps/).inputValue()) === '8123',
          'the typed steps survived a reload',
          await ctx.page.getByLabel(/^Steps/).inputValue(),
        );
        await ctx.page.getByRole('button', { name: 'Previous day' }).click();
        // The URL moves before the page renders the day: wait for its heading and its data, not "Fuel · " (today's
        // heading matches that, beside today's note).
        await ctx.page.getByRole('heading', { name: 'Fuel · Yesterday' }).waitFor();
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor();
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
        // Its partial state is its own: automatic (an empty day counts as partial), never today's flag.
        expect(
          (await ctx.page.getByText('Set by you').count()) === 0 &&
            (await ctx.page.getByRole('button', { name: 'Back to automatic' }).count()) === 0,
          'the neighbour day has no flag of its own',
          null,
        );
        const before2 = S.addDays(made.today, -2);
        await ctx.page.keyboard.press('ArrowLeft'); // focus sits on the arrow button, not a field
        await ctx.page.waitForURL(new RegExp(`day=${before2}`));
        await ctx.page.getByRole('button', { name: 'Next day' }).click();
        await ctx.page.waitForURL(new RegExp(`day=${S.addDays(made.today, -1)}`));
        await ctx.page.getByRole('button', { name: 'Today', exact: true }).click();
        expect(!ctx.page.url().includes('day='), 'Today returned', ctx.page.url());
        const v = await apiDay(ctx, made.today);
        expect(
          v.partial.flag === true && v.note.length > 0 && v.steps.count === 8123,
          'the API reads all three',
          v,
        );
      },
    },
    {
      id: 'ui-home',
      title: 'Home shows Fuel and links to the page',
      entry: 'ui',
      proves: ['ui-home'],
      async run(ctx) {
        await ready(ctx);
        // Home's cold load, counted: every /api call and the most on the wire at once (DEV-CHECK.md → Throttles
        // quotes these against the BFF's reserved concurrency), logged, not asserted.
        const api = (u: string) => new URL(u).pathname.startsWith('/api/');
        // A Set, not a counter: Chromium can fire requestfailed after response for one request.
        const open = new Set<object>();
        let calls = 0;
        let peak = 0;
        const sent = (r: { url(): string }) => {
          if (!api(r.url())) return;
          calls++;
          open.add(r);
          peak = Math.max(peak, open.size);
        };
        const done = (r: { url(): string }) => {
          open.delete(r);
        };
        const ended = (r: { request(): object }) => done(r.request() as { url(): string });
        ctx.page.on('request', sent);
        ctx.page.on('response', ended);
        ctx.page.on('requestfailed', done);
        // Day and night show a card with its link; morning a one-line link (Home's morning cap).
        const card = ctx.page.getByRole('link', { name: 'Log food' });
        const line = ctx.page.getByRole('link', { name: /^Fuel/ });
        try {
          await ctx.ui.goto('/');
          await card.or(line).first().waitFor();
          // Settled: nothing on the wire for a second (up to ~10 s).
          for (let quiet = 0, i = 0; quiet < 4 && i < 40; i++) {
            await sleep(250);
            quiet = open.size > 0 ? 0 : quiet + 1;
          }
          ctx.log(`Home cold load: ${calls} /api calls, at most ${peak} at once`);
        } finally {
          ctx.page.off('request', sent);
          ctx.page.off('response', ended);
          ctx.page.off('requestfailed', done);
        }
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
      id: 'ui-minimum-set',
      title: 'Settings › Fuel: a minimum refused, saved, carried to a later version, taken off',
      entry: 'ui',
      proves: ['ui-minimum-set'],
      async run(ctx) {
        await ready(ctx, 'seed');
        const tomorrow = (await shared()).addDays(made.today, 1);
        await ctx.ui.openSettings('fuel');
        const section = ctx.page.locator('#fuel');
        const form = section.getByRole('form', { name: 'New targets' });
        const field = form.getByLabel('Minimum cal', { exact: true });
        const save = form.getByRole('button', { name: 'Save targets' });
        const line = section.getByText(/^Today:/);
        const versions = section.getByRole('list', { name: 'Target versions' });
        await line.waitFor({ timeout: 15_000 });
        await atBothWidths(ctx, 'settings-targets'); // the new field before it is touched
        // The server's refusal is injected: its real 400 would trip the console guard, and api-minimum proves it.
        const refuse = await ctx.intercept('setNutritionTargets', {
          status: 400,
          times: 1,
          body: { error: 'devcheck refused this minimum' },
        });
        await field.fill('9000');
        await save.click();
        await form.getByRole('alert').getByText('devcheck refused this minimum').waitFor();
        expect((await field.inputValue()) === '9000', 'the typed number stays', null);
        await refuse.release();

        await field.fill('1500');
        await save.click();
        await form.getByRole('status').getByText('Saved').waitFor();
        const mine = async (day: string, ok: (floor: number | null | undefined) => boolean) => {
          const t = await poll(
            () => ctx.api.reads.getNutritionTargets(),
            (r) => {
              const v = r.versions.filter((x) => x.effectiveFrom === day).at(-1);
              return !!v && ok(v.calFloor);
            },
          );
          // Same day: the newest counts, which is the last listed.
          const v = t.versions.filter((x) => x.effectiveFrom === day).at(-1);
          expect(!!v && ok(v.calFloor), `the version from ${day}`, t.versions);
          return fuelTargetsId(v!.id);
        };
        const first = await mine(made.today, (f) => f === 1500);
        await ctx.ui.openSettings('fuel'); // a full load
        await line.filter({ hasText: /minimum\s1,500\scal/ }).waitFor({ timeout: 15_000 });

        // A later version that doesn't name it carries it.
        await form.getByLabel('Starting', { exact: true }).fill(tomorrow);
        await form.getByLabel('Cal', { exact: true }).fill('2200');
        await save.click();
        const second = await mine(tomorrow, (f) => f === 1500);
        await versions
          .getByRole('listitem')
          .filter({ hasText: `From ${tomorrow}` })
          .filter({ hasText: /2,200\scal.*minimum\s1,500\scal/ })
          .waitFor();
        await ctx.shot('settings-minimum');

        // 0 takes it off, from the day it says.
        await form.getByLabel('Starting', { exact: true }).fill(made.today);
        await field.fill('0');
        await save.click();
        const third = await mine(made.today, (f) => !f);
        const off = await poll(
          async () => (await line.textContent()) ?? '',
          (t) => !t.includes('minimum'),
        );
        expect(!off.includes('minimum'), 'today’s line drops it', off);
        const ids = [first, second, third];
        for (const id of ids) await ctx.api.writes.deleteNutritionTargets(id);
        const left = async () =>
          (await ctx.api.reads.getNutritionTargets()).versions.filter((v) =>
            ids.includes(fuelTargetsId(v.id)),
          );
        const rest = await poll(left, (v) => !v.length);
        expect(!rest.length, 'the three versions are gone', rest);
      },
    },
    {
      id: 'ui-allergens',
      title:
        'Settings › Fuel: foods missing allergens, fixed by a tap and by typing, until none is left',
      entry: 'ui',
      proves: ['ui-allergens'],
      async run(ctx) {
        await ready(ctx);
        const make = (what: string, isUsual: boolean) =>
          ctx.api.writes.upsertFood({
            name: foodName(ctx, what),
            brand: 'devcheck',
            basis: 'per_serving',
            servingLabel: '1 piece',
            cal: 321,
            proteinG: 12,
            fatG: 9,
            carbsG: 33,
            isUsual,
          });
        await make('sauce', false);
        await make('wrap', true);
        const wrap = foodName(ctx, 'wrap');
        const sauce = foodName(ctx, 'sauce');
        // Every field but the two a fix may move.
        const rest = async (name: string) => {
          const f = (await ctx.api.reads.searchFoods(name, 50)).find((x) => x.name === name);
          const { allergens, updatedAt, ...others } = (f ?? {}) as Record<string, unknown>;
          return { allergens, updatedAt, others: JSON.stringify(others) };
        };
        const before = { [wrap]: await rest(wrap), [sauce]: await rest(sauce) };
        const saved = async (name: string, tags: string[]) => {
          const now = await poll(
            () => rest(name),
            (f) => JSON.stringify(f.allergens) === JSON.stringify(tags),
          );
          expect(JSON.stringify(now.allergens) === JSON.stringify(tags), `${name}: its tags`, now);
          expect(now.others === before[name]!.others, `${name}: nothing else moved`, [
            before[name],
            now,
          ]);
        };
        const missing = await poll(
          () => ctx.api.reads.foodsMissingAllergens(),
          (l) => [wrap, sauce].every((x) => l.some((f) => f.name === x)),
        );
        const strays = missing.filter((f) => !f.name.includes(ctx.nonce));
        expect(!strays.length, 'a food another run left behind is on the list', strays);

        await ctx.ui.openSettings('fuel');
        const list = ctx.page.getByRole('list', { name: 'Foods missing allergens' });
        const row = (name: string) => list.getByRole('listitem').filter({ hasText: name });
        await row(wrap).waitFor({ timeout: 15_000 });
        const order = await list.getByRole('listitem').allTextContents();
        const place = (name: string) => order.findIndex((t) => t.includes(name));
        expect(place(wrap) < place(sauce), 'a usual comes first', order);
        await atBothWidths(ctx, 'settings-allergens'); // before any tap

        await list.getByRole('button', { name: `None for ${wrap}`, exact: true }).click();
        await row(wrap).getByText('Saved: no allergens').waitFor({ timeout: 15_000 });
        await saved(wrap, []);

        await list.getByRole('button', { name: `Add tags for ${sauce}`, exact: true }).click();
        const form = list.getByRole('form', { name: `Allergens of ${sauce}` });
        const field = form.getByLabel('Allergen tags, comma-separated');
        const small = await ctx.page.evaluate<string[]>(
          `[...document.querySelectorAll('#fuel input:not([type=checkbox]):not([type=file]), #fuel textarea, #fuel select')].filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.getAttribute('aria-label') || el.closest('label')?.textContent || el.tagName)`,
        );
        expect(!small.length, 'every Settings › Fuel field is 16px or more', small);
        await field.fill(`${TAG.toUpperCase()}, devcheck_other`);
        await form.getByRole('button', { name: 'Save tags' }).click();
        await row(sauce).getByText(`Saved: ${TAG}, devcheck_other`).waitFor({ timeout: 15_000 });
        await saved(sauce, [TAG, 'devcheck_other']);
        await ctx.shot('settings-allergens-fixed');

        // Both are gone once it opens again; then the others, by None, until it says there are none.
        await poll(
          () => ctx.api.reads.foodsMissingAllergens(),
          (l) => !l.some((f) => f.name === wrap || f.name === sauce),
        );
        await ctx.ui.openSettings('fuel');
        const empty = ctx.page.getByText('None. Every food in your library has its allergens set.');
        await list.or(empty).first().waitFor({ timeout: 15_000 });
        expect(
          (await row(wrap).count()) + (await row(sauce).count()) === 0,
          'the fixed foods are gone after a reload',
          null,
        );
        for (const f of missing.filter((x) => x.name !== wrap && x.name !== sauce)) {
          await list.getByRole('button', { name: `None for ${f.name}`, exact: true }).click();
          await row(f.name).getByText('Saved: no allergens').waitFor({ timeout: 15_000 });
        }
        const left = await poll(
          () => ctx.api.reads.foodsMissingAllergens(),
          (l) => !l.length,
        );
        expect(!left.length, 'no food is missing its allergens', left);
        await ctx.ui.openSettings('fuel');
        await empty.waitFor({ timeout: 15_000 });
        await ctx.shot('settings-allergens-none');
      },
    },
    {
      id: 'ui-import-skip',
      title: 'Settings › Fuel: an over-long field skips its row by name; the rest imports',
      entry: 'ui',
      proves: ['ui-import-skip'],
      async run(ctx) {
        await ready(ctx);
        const row = (what: string, over: object = {}) => ({
          item: foodName(ctx, what),
          basis: 'per serving',
          cal: 200,
          protein_g: 10,
          fat_g: 5,
          carbs_g: 30,
          allergens: [],
          ...over,
        });
        await ctx.ui.openSettings('fuel');
        const section = ctx.page.locator('#fuel');
        await section
          .getByLabel('Or paste it')
          .fill(
            JSON.stringify({ foods: [row('kept'), row('skipped', { as_of: 'x'.repeat(65) })] }),
          );
        await section.getByRole('button', { name: 'Check', exact: true }).click();
        const check = section.getByRole('region', { name: 'Import check' });
        await check.getByText('Foods: 1 new, 0 updated, 0 unchanged').waitFor();
        await check.getByText('1 row skipped').click();
        await check
          .getByText(`row 2 (${foodName(ctx, 'skipped')}): as_of is over 64 characters`)
          .waitFor();
        await ctx.shot('settings-import-skipped');
        await section.getByRole('button', { name: 'Import', exact: true }).click();
        await section.getByRole('region', { name: 'Import result' }).waitFor();
        const foods = await poll(
          () => ctx.api.reads.searchFoods(ctx.nonce, 50),
          (l) => l.some((f) => f.name === foodName(ctx, 'kept')),
        );
        const names = foods.map((f) => f.name);
        expect(
          names.includes(foodName(ctx, 'kept')) && !names.includes(foodName(ctx, 'skipped')),
          'the good row came in, the other didn’t',
          names,
        );
      },
    },
    {
      id: 'ui-settings',
      title: 'Settings › Fuel: toggles, a health token, a pasted library imported once',
      entry: 'ui',
      proves: ['ui-settings'],
      async run(ctx) {
        await ready(ctx);
        const S = await shared();
        await ctx.ui.openSettings('notifications');
        ctx.api.writes.recordReminderToggles(); // before the click: cleanup switches every toggle back on
        const logToggle = ctx.page.getByRole('checkbox', { name: 'Log food', exact: true });
        const proteinToggle = ctx.page.getByRole('checkbox', { name: 'Food left', exact: true });
        await logToggle.click();
        await proteinToggle.click();
        const off = await poll(
          () => ctx.api.reads.getSettings(),
          (st) => st.nudgeFuelLog === false && st.nudgeFuelProtein === false,
        );
        expect(
          off.nudgeFuelLog === false && off.nudgeFuelProtein === false,
          'both nudge toggles saved off',
          off,
        );
        await ctx.page.reload();
        expect(
          !(await logToggle.isChecked()) && !(await proteinToggle.isChecked()),
          'both toggles stayed off after a reload',
          null,
        );

        // Targets: a version from today adds (the recorder files it), reads back, and Remove takes it out.
        await ctx.ui.openSettings('fuel');
        const section = ctx.page.locator('#fuel');
        const form = section.getByRole('form', { name: 'New targets' });
        await form.getByLabel('Cal', { exact: true }).fill('2345');
        await form.getByRole('button', { name: 'Save targets' }).click();
        await form.getByRole('status').getByText('Saved').waitFor();
        const added = await poll(
          () => ctx.api.reads.getNutritionTargets(),
          (t) => t.versions.some((v) => v.effectiveFrom === made.today && v.cal === 2345),
        );
        const mine = added.versions.find((v) => v.effectiveFrom === made.today && v.cal === 2345);
        expect(
          !!mine && ctx.createdIds().includes(fuelTargetsId(mine.id)) && added.live?.id === mine.id,
          'the new version is live and recorded',
          added,
        );
        const line = (await section.getByText(/^Today:/).textContent()) ?? '';
        expect(
          line.includes('2,345\u00a0cal\u00a0· ') && !line.includes(' ·'),
          'the target line can break only after a dot',
          line,
        );
        const header = settingsHeader(ctx.page, 'fuel');
        await header.filter({ hasText: /2,345 cal$/ }).waitFor();
        const versions = section.getByRole('list', { name: 'Target versions' });
        await versions.getByRole('button', { name: `Remove targets from ${made.today}` }).click();
        await versions.getByRole('button', { name: 'Remove', exact: true }).click();
        const removed = await poll(
          () => ctx.api.reads.getNutritionTargets(),
          (t) => !t.versions.some((v) => v.id === mine!.id),
        );
        expect(!removed.versions.some((v) => v.id === mine!.id), 'Remove took it out', removed);
        const now = removed.live;
        await header
          .filter({
            hasText: now ? `${Math.round(now.cal).toLocaleString('en-US')} cal` : 'No targets',
          })
          .waitFor();

        // Allergen tags (synthetic): saved through Settings, read back from the profile.
        ctx.api.writes.recordFuelProfile(); // before the click: cleanup blanks the profile
        const rules = section.getByRole('form', { name: 'Food rules' });
        await rules
          .getByLabel('Allergen tags, comma-separated', { exact: true })
          .fill(`${TAG}, devcheck_other`);
        await rules.getByRole('button', { name: 'Save rules' }).click();
        const profile = await poll(
          () => ctx.api.reads.getNutritionProfile(),
          (p) => p.allergens.includes('devcheck_other'),
        );
        expect(profile.allergens.includes('devcheck_other'), 'the tags saved', profile);

        await section
          .getByLabel('New health token for', { exact: true })
          .fill(`devcheck ${ctx.nonce} phone`);
        await section.getByRole('button', { name: 'Make health token' }).click();
        await section.getByLabel('Health token', { exact: true }).waitFor();
        await ctx.shot('settings-health-token');
        await section.getByRole('button', { name: 'Done', exact: true }).click();
        const listed = await ctx.api.reads.listScopedTokens('health');
        const tok = listed.find((t) => t.name === `devcheck ${ctx.nonce} phone`);
        expect(!!tok && ctx.createdIds().includes(tok.id), 'the minted token was recorded', listed);
        await section.getByRole('button', { name: `Revoke devcheck ${ctx.nonce} phone` }).click();
        await section.getByRole('button', { name: 'Revoke', exact: true }).click();
        const after = await poll(
          () => ctx.api.reads.listScopedTokens('health'),
          (ts) => !ts.some((t) => t.id === tok!.id),
        );
        expect(!after.some((t) => t.id === tok!.id), 'Revoke removed it', after);

        const box = section.getByLabel('Or paste it');
        await box.fill(S.fuelLibraryFixtureMd(` ${ctx.nonce}`));
        const check = section.getByRole('button', { name: 'Check', exact: true });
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
