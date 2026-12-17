// Dishes on dev (docs/areas/fuel/recipes.md): a saved dish with servings and a cooked weight, logged as one entry
// that holds its ingredients, over MCP, the API as an app from before dishes calls it, and the Fuel page. Every
// food is synthetic and carries the run's nonce; rows are ledgered from the answers' `created` like the `fuel`
// scenario's (api/fuel.ts, mcp/fuel.ts), and cleanup deletes newest first, so each dish goes before the foods it
// is made of (a food a live dish uses can't be deleted).
//
// No food shares a name with another Fuel scenario's: a save without an id updates the food of that name.
//
// Days: its own two past days, 70 (MCP and API) and 71 (the page) back, clear of the other Fuel scenarios' days.
// Order 387: after fuel (380) and fuel-body (385), whose profile rows this one's allergen tag replaces.
import { fuelEntryId, type DevFoodEntry } from '../api';
import type { DevMcpFuelDay } from '../mcp/fuel';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';

interface Shared {
  addDays(day: string, n: number): string;
  ulid(): string;
}
const SHARED_SRC = new URL('../../../../packages/shared/src/', import.meta.url);
let sharedP: Promise<Shared> | undefined;
export const SHARED_DISH_NAMES = ['addDays', 'ulid'] as const;
export const shared = (): Promise<Shared> =>
  (sharedP ??= Promise.all(
    ['dates.ts', 'ulid.ts'].map((f) => import(new URL(f, SHARED_SRC).href) as Promise<object>),
  ).then((mods) => Object.assign({}, ...mods) as Shared));

const TAG = 'devcheck_allergen'; // a synthetic allergen tag — never a real one

const fail = (msg: string): never => {
  throw new Error(msg);
};
const expect = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(`${what}: ${JSON.stringify(got)}`);
};
const near = (a: number | null | undefined, b: number) => a != null && Math.abs(a - b) < 1e-6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A read may trail a write by a moment on dev: read until `ok`, up to ~8 s, and answer the last read.
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await read();
  for (let i = 0; i < 16 && !ok(v); i++) {
    await sleep(500);
    v = await read();
  }
  return v;
}
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const foodName = (ctx: Ctx, what: string) => `devcheck ${ctx.nonce} ${what}`;

// Per run (the nonce): a second run in one process makes its own rows.
const blank = {
  nonce: '',
  day: '',
  uiDay: '',
  rice: '',
  yogurt: '',
  granola: '',
  seeds: '',
  sauce: '',
  pot: '', // 4 servings, 1,200 g: 340 cal a serving
  twice: '', // rice listed twice, no cooked weight
  dish: '', // ledger id of the logged pot
  mix: '', // ledger id of the one-off dish
};
let made = { ...blank };
async function ready(ctx: Ctx, ...needs: ('pot' | 'dish' | 'mix')[]) {
  if (made.nonce !== ctx.nonce) {
    const S = await shared();
    const { dayStartHour } = await ctx.api.reads.getSettings();
    const today = laDay(new Date(Date.now() - dayStartHour * 3_600_000));
    made = {
      ...blank,
      nonce: ctx.nonce,
      day: S.addDays(today, -70),
      uiDay: S.addDays(today, -71),
    };
  }
  const lacking = needs.filter((k) => !made[k]);
  if (lacking.length) fail(`needs mcp-save / mcp-log first (${lacking.join(', ')})`);
}

type McpEntry = DevMcpFuelDay['entries'][number];
const entryIn = (day: DevMcpFuelDay, ledgerId: string): McpEntry =>
  day.entries.find((e) => ledgerId.endsWith(`:${e.id}`)) ??
  fail(`the day has no entry ${ledgerId}`);
const line = (e: McpEntry, foodId: string) =>
  e.ingredients?.find((l) => l.foodId === foodId) ?? fail(`${e.name} has no line for ${foodId}`);
// A dish's numbers are its lines' sum, worked out here rather than by the server's own helper.
const sumsUp = (e: McpEntry) => {
  let cal = 0;
  let proteinG = 0;
  for (const l of e.ingredients ?? []) {
    cal += l.cal;
    proteinG += l.proteinG;
  }
  expect(
    !!e.ingredients?.length && near(e.cal, cal) && near(e.proteinG, proteinG),
    'the entry’s numbers are its ingredients’ sum',
    e,
  );
};
const apiEntry = async (ctx: Ctx, day: string, ledgerId: string): Promise<DevFoodEntry> => {
  const { entries } = await ctx.api.reads.getFuelDay(day);
  return (
    entries.find((e) => ledgerId.endsWith(`:${e.id}`)) ?? fail(`${day} has no entry ${ledgerId}`)
  );
};

export const fuelRecipes: Scenario = {
  id: 'fuel-recipes',
  title:
    'Fuel dishes: servings and cooked weight, one entry with its ingredients, one-time changes',
  order: 387,
  tiers: ['full'],
  rows: [
    {
      id: 'mcp-text',
      entry: 'mcp',
      kind: 'nominal',
      what: 'The tools tell Claude to log homemade food as one item with ingredients, to say the amounts used, and that a saved dish’s amounts are for the whole batch',
    },
    {
      id: 'mcp-save',
      entry: 'mcp',
      kind: 'nominal',
      what: 'A dish of three foods that makes 4 servings and weighs 1,200 g saves; its numbers are for one serving of 300 g, and each component carries its food’s name',
    },
    {
      id: 'mcp-servings',
      entry: 'mcp',
      kind: 'nominal',
      what: '1.5 servings of it log as one entry with three ingredients; its numbers are their sum and the day rises by exactly that',
    },
    {
      id: 'mcp-grams',
      entry: 'mcp',
      kind: 'nominal',
      what: '350 g of it log as 350/300 of a serving; grams of a dish with no cooked weight are refused, naming both ways out',
    },
    {
      id: 'mcp-one-time',
      entry: 'mcp',
      kind: 'nominal',
      what: 'One call logs the dish with one ingredient at another amount, one left out and one added; the saved dish stays as it was',
    },
    {
      id: 'mcp-one-off',
      entry: 'mcp',
      kind: 'nominal',
      what: 'A name and five ingredients, one of them free text, log as one entry',
    },
    {
      id: 'mcp-change',
      entry: 'mcp',
      kind: 'nominal',
      what: 'One ingredient of a logged dish changes, one goes, one is added (a profile allergen warns and still lands); the others stay and the numbers follow',
    },
    {
      id: 'mcp-whole',
      entry: 'mcp',
      kind: 'edge',
      what: 'The eaten share, then twice the amount (the one-time changes kept), then rescale back to the recipe, then delete',
    },
    {
      id: 'mcp-refusals',
      entry: 'mcp',
      kind: 'edge',
      what: 'Refused with the reason, the day unchanged: a macro on a dish, its last ingredient removed, a unit change, a 21st ingredient, an ingredient already there, ingredients on a single food, a change to a food the dish holds twice',
    },
    {
      id: 'mcp-reads',
      entry: 'mcp',
      kind: 'edge',
      what: 'The day shows how many ingredients a dish has and lists them only when asked; get_day never does; a write lists its own entry’s only',
    },
    {
      id: 'api-old-app',
      entry: 'api',
      kind: 'edge',
      what: 'What an app from before dishes sends still works: an amount scales the dish, a cleared amount and a macro are refused in words, a bare foodId and a chip log a dish, and a chip sent twice logs once',
    },
    {
      id: 'ui-day',
      entry: 'ui',
      kind: 'nominal',
      what: 'A dish is one row with its ingredients under it, counted once, at 440 and 390, light and dark, with no sideways scroll',
    },
    {
      id: 'ui-sheet',
      entry: 'ui',
      kind: 'nominal',
      what: 'Its sheet as first opened, at both widths and themes: fields 16px or more, every ingredient inside the dialog, no macro fields',
    },
    {
      id: 'ui-change',
      entry: 'ui',
      kind: 'nominal',
      what: 'One ingredient’s amount saves with the sheet left open; that ingredient and the totals change, the others don’t, and a reload shows the same',
    },
    {
      id: 'ui-remove',
      entry: 'ui',
      kind: 'edge',
      what: 'Remove asks once and Keep it backs out; after it the dish amount scales what is left; the last ingredient has no Remove',
    },
    {
      id: 'ui-refused',
      entry: 'ui',
      kind: 'edge',
      what: 'An amount the server refuses shows its sentence, keeps the text and writes nothing',
    },
    {
      id: 'ui-quick-add',
      entry: 'ui',
      kind: 'nominal',
      what: 'Quick add of the dish by name logs a dish row; a plain food beside it still opens its own sheet, with its numbers',
    },
  ],
  steps: [
    {
      id: 'mcp-text',
      title: 'The four descriptions carry the dish rules',
      entry: 'mcp',
      proves: ['mcp-text'],
      async run(ctx) {
        const tools = await ctx.mcp.reads.toolSchemas();
        const text = (name: string) => tools.find((t) => t.name === name)?.description ?? '';
        const says = (name: string, ...phrases: string[]) => {
          for (const p of phrases)
            expect(text(name).includes(p), `${name} says “${p}”`, text(name));
        };
        says('log_food', 'is one item with a name and ingredients', 'the amounts used');
        expect(
          !text('log_food').includes('one item per ingredient'),
          'log_food no longer asks for loose items',
          text('log_food'),
        );
        says('upsert_food', 'for the whole batch', 'batchServings', 'cookedWeightG');
        says('update_food_entry', 'ingredients.set', 'rescale: true');
        says('get_fuel_day', 'ingredientCount', 'ingredients: true');
      },
    },
    {
      id: 'mcp-save',
      title: 'Five foods, then a batch dish of three and a dish with no cooked weight',
      entry: 'mcp',
      proves: ['mcp-save'],
      async run(ctx) {
        await ready(ctx);
        const w = ctx.mcp.writes;
        await w.setNutritionProfile({ allergens: [TAG] });
        const food = async (
          what: string,
          basis: string,
          [cal, proteinG, fatG, carbsG]: [number, number, number, number],
          allergens: string[] = [],
        ) =>
          (
            await w.upsertFood({
              name: foodName(ctx, what),
              basis,
              cal,
              proteinG,
              fatG,
              carbsG,
              allergens,
            })
          ).food.id;
        made.rice = await food('rice', 'per_100g', [120, 3, 1, 25]);
        made.yogurt = await food('yogurt', 'per_100g', [80, 8, 3, 4]);
        made.granola = await food('granola', 'per_serving', [200, 10, 8, 24]);
        made.seeds = await food('seeds', 'per_100g', [500, 20, 40, 20]);
        made.sauce = await food('sauce', 'per_serving', [60, 1, 4, 5], [TAG]);
        const combo = (what: string, extra: Record<string, unknown>) =>
          w.upsertFood({
            name: foodName(ctx, what),
            basis: 'per_serving',
            cal: 0,
            proteinG: 0,
            fatG: 0,
            carbsG: 0,
            ...extra,
          });
        const pot = await combo('pot', {
          batchServings: 4,
          cookedWeightG: 1200,
          components: [
            { foodId: made.rice, amount: 600, unit: 'g' },
            { foodId: made.yogurt, amount: 300, unit: 'g' },
            { foodId: made.granola, amount: 2, unit: 'serving' },
          ],
        });
        made.pot = pot.food.id;
        expect(
          near(pot.food.cal, 340) && pot.food.servingSize === 300 && pot.food.servingUnit === 'g',
          'one serving is a quarter of the batch: (720 + 240 + 400) / 4 cal, 300 g',
          pot.food,
        );
        expect(
          JSON.stringify(pot.food.components?.map((c) => c.name)) ===
            JSON.stringify(['rice', 'yogurt', 'granola'].map((x) => foodName(ctx, x))),
          'each component carries its food’s name',
          pot.food.components,
        );
        made.twice = (
          await combo('twice', {
            components: [
              { foodId: made.rice, amount: 100, unit: 'g' },
              { foodId: made.rice, amount: 50, unit: 'g' },
            ],
          })
        ).food.id;
        // Every later step logs it: wait until a fresh request reads it.
        const seen = await poll(
          () => ctx.mcp.reads.searchFoods({ query: foodName(ctx, '') }),
          (fs) => [made.pot, made.twice].every((id) => fs.some((f) => f.id === id)),
        );
        expect(
          seen.some((f) => f.id === made.pot),
          'search_foods finds the dish',
          seen,
        );
      },
    },
    {
      id: 'mcp-log',
      title: '1.5 servings, 350 g, and grams of a dish that has no cooked weight',
      entry: 'mcp',
      proves: ['mcp-servings', 'mcp-grams'],
      async run(ctx) {
        await ready(ctx, 'pot');
        const w = ctx.mcp.writes;
        const before = await ctx.api.reads.getFuelDay(made.day);
        const log = (item: Record<string, unknown>) =>
          w.logFood({ day: made.day, items: [{ foodId: made.pot, ...item }] });
        const r = await log({ amount: 1.5, unit: 'serving' });
        expect(r.created.length === 1, 'one entry for the whole dish', r.created);
        const id = fuelEntryId(made.day, r.created[0]!);
        const e = entryIn(r.day, id);
        sumsUp(e);
        expect(
          near(e.cal, 510) &&
            e.ingredients!.length === 3 &&
            near(line(e, made.rice).amount, 225) &&
            near(line(e, made.yogurt).amount, 112.5) &&
            near(line(e, made.granola).amount, 0.75),
          '1.5 of 4 servings of each ingredient',
          e,
        );
        const after = await poll(
          () => ctx.api.reads.getFuelDay(made.day),
          (d) => d.entries.length > before.entries.length,
        );
        expect(
          near(after.totals.cal, before.totals.cal + 510) &&
            after.entries.length === before.entries.length + 1,
          'the API’s day rises by the dish, once',
          after.totals,
        );
        const g = await log({ amount: 350, unit: 'g' });
        const byWeight = entryIn(g.day, fuelEntryId(made.day, g.created[0]!));
        sumsUp(byWeight);
        expect(near(byWeight.cal, (340 * 350) / 300), '350 g is 350/300 of a serving', byWeight);
        await w.deleteFoodEntry(fuelEntryId(made.day, g.created[0]!));
        await w.deleteFoodEntry(id);

        const refused = await w.refusal('log_food', {
          day: made.day,
          items: [{ foodId: made.twice, amount: 200, unit: 'g' }],
        });
        expect(
          refused.isError &&
            /has no cooked weight: log it in servings, or save its cooked weight/.test(
              refused.text,
            ),
          'grams of a dish with no cooked weight are refused, with both ways out',
          refused,
        );
      },
    },
    {
      id: 'mcp-one-time',
      title: 'The dish made differently this time, in one call; a one-off dish of five',
      entry: 'mcp',
      proves: ['mcp-one-time', 'mcp-one-off'],
      async run(ctx) {
        await ready(ctx, 'pot');
        const w = ctx.mcp.writes;
        const r = await w.logFood({
          day: made.day,
          items: [
            {
              foodId: made.pot,
              amount: 1.5,
              unit: 'serving',
              ingredients: [
                { foodId: made.rice, amount: 100, unit: 'g' },
                { foodId: made.yogurt, amount: 0 },
                { foodId: made.seeds, amount: 20, unit: 'g' },
              ],
            },
          ],
        });
        expect(r.created.length === 1, 'one entry', r.created);
        made.dish = fuelEntryId(made.day, r.created[0]!);
        const e = entryIn(r.day, made.dish);
        sumsUp(e);
        expect(
          e.ingredients!.length === 3 &&
            near(line(e, made.rice).amount, 100) && // what was said, not × 1.5 and not / 4
            near(line(e, made.granola).amount, 0.75) &&
            near(line(e, made.seeds).amount, 20) &&
            near(e.cal, 120 + 150 + 100),
          'the amounts said, the one left out gone, the rest at 1.5 servings',
          e,
        );
        const saved = (await ctx.mcp.reads.searchFoods({ query: foodName(ctx, 'pot') })).find(
          (f) => f.id === made.pot,
        );
        expect(
          near(saved?.cal, 340) && saved?.components?.length === 3,
          'the saved dish is as it was',
          saved,
        );

        const m = await w.logFood({
          day: made.day,
          items: [
            {
              name: foodName(ctx, 'mix'),
              ingredients: [
                { foodId: made.rice, amount: 100, unit: 'g' },
                { foodId: made.yogurt, amount: 100, unit: 'g' },
                { foodId: made.granola, amount: 1, unit: 'serving' },
                { foodId: made.seeds, amount: 10, unit: 'g' },
                {
                  name: foodName(ctx, 'leaf'),
                  amountText: 'a handful',
                  cal: 5,
                  proteinG: 0,
                  fatG: 0,
                  carbsG: 1,
                },
              ],
            },
          ],
        });
        expect(m.created.length === 1, 'a one-off dish is one entry', m.created);
        made.mix = fuelEntryId(made.day, m.created[0]!);
        const mix = entryIn(m.day, made.mix);
        sumsUp(mix);
        expect(
          mix.ingredientCount === 5 && near(mix.cal, 120 + 80 + 200 + 50 + 5),
          'five ingredients',
          mix,
        );
      },
    },
    {
      id: 'mcp-reads',
      title: 'get_fuel_day with and without ingredients, get_day, and a write’s answer',
      entry: 'mcp',
      proves: ['mcp-reads'],
      async run(ctx) {
        await ready(ctx, 'dish', 'mix');
        const plain = await poll(
          () => ctx.mcp.reads.getFuelDay({ day: made.day }),
          (d) => d.entries.some((e) => made.mix.endsWith(`:${e.id}`)),
        );
        const countOnly = (what: string, d: { entries: McpEntry[] }) =>
          expect(
            d.entries.filter((e) => e.ingredientCount).length === 2 &&
              d.entries.every((e) => e.ingredients === undefined),
            `${what}: a count, no ingredients`,
            d.entries,
          );
        countOnly('get_fuel_day', plain);
        countOnly('get_day', (await ctx.mcp.reads.getDay({ day: made.day })).fuel);
        const full = await ctx.mcp.reads.getFuelDay({ day: made.day, ingredients: true });
        for (const id of [made.dish, made.mix]) {
          const e = entryIn(full, id);
          expect(e.ingredients?.length === e.ingredientCount, 'asked for, all are listed', e);
        }
        const wrote = await ctx.mcp.writes.updateFoodEntry(made.mix, { note: 'devcheck' });
        expect(
          entryIn(wrote.day, made.mix).ingredients?.length === 5 &&
            entryIn(wrote.day, made.dish).ingredients === undefined,
          'a write lists its own entry’s ingredients only',
          wrote.day.entries,
        );
      },
    },
    {
      id: 'mcp-refusals',
      title: 'Seven writes the server must refuse; the day reads the same after',
      entry: 'mcp',
      proves: ['mcp-refusals'],
      async run(ctx) {
        await ready(ctx, 'dish', 'mix');
        const w = ctx.mcp.writes;
        const single = await w.logFood({
          day: made.day,
          items: [{ foodId: made.granola, amount: 1, unit: 'serving' }],
        });
        const singleId = single.created[0]!;
        const read = async () =>
          JSON.stringify(
            await ctx.mcp.reads
              .getFuelDay({ day: made.day, ingredients: true })
              .then((d) => [d.totals, d.entries]),
          );
        const before = await poll(read, (t) => t.includes(singleId));
        const mix = entryIn(
          await ctx.mcp.reads.getFuelDay({ day: made.day, ingredients: true }),
          made.mix,
        );
        const update = (id: string, patch: Record<string, unknown>) =>
          w.refusal('update_food_entry', { day: made.day, id, ...patch });
        const free = (i: number) => ({
          name: foodName(ctx, `extra ${i}`),
          cal: 1,
          proteinG: 0,
          fatG: 0,
          carbsG: 0,
        });
        const cases: [string, () => ReturnType<typeof update>, RegExp][] = [
          ['a macro on a dish', () => update(mix.id, { cal: 900 }), /sum of its ingredients/],
          [
            'the last ingredient removed',
            () => update(mix.id, { ingredients: { remove: mix.ingredients!.map((l) => l.id) } }),
            /last ingredient: delete the entry instead/,
          ],
          [
            'a unit change',
            () => update(mix.id, { amount: 300, unit: 'g' }),
            /is logged in servings/,
          ],
          [
            'a 21st ingredient',
            () =>
              update(mix.id, {
                ingredients: { add: Array.from({ length: 16 }, (_, i) => free(i)) },
              }),
            /at most 20 ingredients/,
          ],
          [
            'an ingredient already there',
            () =>
              update(mix.id, {
                ingredients: { add: [{ foodId: made.rice, amount: 10, unit: 'g' }] },
              }),
            /is already in/,
          ],
          [
            'ingredients on a single food',
            () => update(singleId, { ingredients: { add: [free(0)] } }),
            /is logged as a single food/,
          ],
          [
            'a change to a food the dish holds twice',
            () =>
              w.refusal('log_food', {
                day: made.day,
                items: [
                  {
                    foodId: made.twice,
                    amount: 1,
                    unit: 'serving',
                    ingredients: [{ foodId: made.rice, amount: 10, unit: 'g' }],
                  },
                ],
              }),
            /more than once/,
          ],
        ];
        for (const [what, send, why] of cases) {
          const r = await send();
          expect(r.isError && why.test(r.text), `${what} refused (${why})`, r);
        }
        const after = await read();
        expect(after === before, 'the day is unchanged', { before, after });
        await w.deleteFoodEntry(fuelEntryId(made.day, singleId));
      },
    },
    {
      id: 'mcp-change',
      title: 'One ingredient set, one removed, one with a profile allergen added',
      entry: 'mcp',
      proves: ['mcp-change'],
      async run(ctx) {
        await ready(ctx, 'mix');
        const w = ctx.mcp.writes;
        const was = entryIn(
          await ctx.mcp.reads.getFuelDay({ day: made.day, ingredients: true }),
          made.mix,
        );
        const set = entryIn(
          (
            await w.updateFoodEntry(made.mix, {
              ingredients: { set: [{ id: line(was, made.rice).id, amount: 200 }] },
            })
          ).day,
          made.mix,
        );
        sumsUp(set);
        const others = (e: McpEntry) =>
          JSON.stringify(e.ingredients!.filter((l) => l.foodId !== made.rice));
        expect(
          near(line(set, made.rice).cal, 240) && others(set) === others(was),
          'the rice follows its food at 200 g; the others don’t move',
          set,
        );
        const leaf = set.ingredients!.find((l) => l.foodId === null)!;
        const cut = entryIn(
          (await w.updateFoodEntry(made.mix, { ingredients: { remove: [leaf.id] } })).day,
          made.mix,
        );
        sumsUp(cut);
        expect(cut.ingredientCount === 4 && near(cut.cal, 570), 'the leaf is gone', cut);
        const added = await w.updateFoodEntry(made.mix, {
          ingredients: { add: [{ foodId: made.sauce, amount: 1, unit: 'serving' }] },
        });
        const e = entryIn(added.day, made.mix);
        sumsUp(e);
        expect(
          added.warnings.some((x) => x.kind === 'allergen') && near(e.cal, 630),
          'the tagged food warns and still lands',
          added.warnings,
        );
        const api = await poll(
          () => apiEntry(ctx, made.day, made.mix),
          (x) => !!x.allergens?.includes(TAG),
        );
        expect(!!api.allergens?.includes(TAG), 'the entry carries its tag', api.allergens);
      },
    },
    {
      id: 'mcp-whole',
      title: 'The whole dish: 80% eaten, twice the amount, rescale, delete',
      entry: 'mcp',
      proves: ['mcp-whole'],
      async run(ctx) {
        await ready(ctx, 'dish');
        const w = ctx.mcp.writes;
        const patched = async (patch: Record<string, unknown>) => {
          const r = await w.updateFoodEntry(made.dish, patch);
          const e = entryIn(r.day, made.dish);
          sumsUp(e);
          return { r, e };
        };
        const start = (await ctx.mcp.reads.getFuelDay({ day: made.day })).totals.cal;
        const share = await patched({ fractionEaten: 0.8 });
        expect(
          near(share.e.cal, 370) && near(share.r.day.totals.cal, start - 370 * 0.2),
          'the share is on the entry, once',
          [share.e, share.r.day.totals],
        );
        const { e: twice } = await patched({ amount: 3 });
        expect(
          near(line(twice, made.rice).amount, 200) &&
            near(line(twice, made.seeds).amount, 40) &&
            near(twice.cal, 740),
          'twice the dish keeps this time’s changes',
          twice,
        );
        const { e: back } = await patched({ rescale: true });
        expect(
          near(back.cal, 3 * 340) &&
            back.ingredients!.length === 3 &&
            near(line(back, made.yogurt).amount, 225) &&
            back.fractionEaten === 0.8,
          'rescale is the saved recipe at 3 servings',
          back,
        );
        const gone = await w.deleteFoodEntry(made.dish);
        expect(
          !gone.day.entries.some((e) => made.dish.endsWith(`:${e.id}`)),
          'deleted whole',
          gone.day.entries,
        );
      },
    },
    {
      id: 'api-old-app',
      title: 'The calls an app from before dishes makes',
      entry: 'api',
      proves: ['api-old-app'],
      async run(ctx) {
        await ready(ctx, 'pot');
        const w = ctx.api.writes;
        const S = await shared();
        const bare = await w.logFood({ day: made.day, items: [{ foodId: made.pot }] });
        expect(bare.created.length === 1, 'a bare foodId logs one entry', bare.created);
        const id = fuelEntryId(made.day, bare.created[0]!);
        const own = (v: { entries: DevFoodEntry[] }) =>
          v.entries.find((e) => e.id === bare.created[0]) ?? fail('the entry is not in the day');
        expect(
          near(own(bare.view).cal, 340) && own(bare.view).ingredients?.length === 3,
          'one serving, with its ingredients',
          own(bare.view),
        );
        const scaled = own((await w.updateFoodEntry(id, { amount: 2, unit: 'serving' })).view);
        expect(
          near(scaled.cal, 680) && near(scaled.ingredients?.[0]?.amount, 300),
          'an amount and its unit scale the dish',
          scaled,
        );
        for (const [what, patch, why] of [
          ['a cleared amount', { amount: null }, /needs an amount/],
          ['a macro', { cal: 100 }, /sum of its ingredients/],
        ] as const) {
          const err = await w.updateFoodEntry(id, patch).then(
            () => 'landed',
            (x: unknown) => String(x),
          );
          expect(/HTTP 4\d\d/.test(err) && why.test(err), `${what} refused in words`, err);
        }
        const chip = { id: S.ulid(), foodId: made.pot, amount: 1, unit: 'serving' };
        const first = await w.logFood({ day: made.day, items: [chip] });
        expect(first.created[0] === chip.id, 'a chip logs under its own id', first.created);
        const again = await w.logFood({ day: made.day, items: [chip] });
        expect(
          again.created.length === 0 &&
            again.view.entries.filter((e) => e.id === chip.id).length === 1,
          'sent again, it logs nothing',
          again.created,
        );
        const kept = await apiEntry(ctx, made.day, id);
        expect(near(kept.cal, 680), 'the refused patches changed nothing', kept);
      },
    },
    {
      id: 'ui-look',
      title: 'The day and the sheet untouched, at 440 and 390, light and dark',
      entry: 'ui',
      proves: ['ui-day', 'ui-sheet'],
      async run(ctx) {
        await ready(ctx, 'pot');
        await ctx.api.writes.logFood({
          day: made.uiDay,
          items: [
            { foodId: made.pot, amount: 1.5, unit: 'serving' },
            { foodId: made.yogurt, amount: 150, unit: 'g' },
          ],
        });
        await ctx.ui.goto(`/fuel?day=${made.uiDay}`);
        const pot = foodName(ctx, 'pot');
        const list = ctx.page.getByRole('list', { name: 'Food entries' });
        const row = list.getByRole('button', { name: new RegExp(`^${escapeRe(pot)}`) });
        await row.waitFor({ timeout: 20_000 });
        const label = (await row.getAttribute('aria-label')) ?? '';
        expect(label.includes('3 ingredients') && label.includes('510 cal'), 'the row', label);
        expect(
          (await list.getByRole('button').count()) === 2,
          'two rows: the dish and the food',
          null,
        );
        const parts = list.getByRole('list', { name: `Ingredients of ${pot}` });
        const text = (await parts.textContent()) ?? '';
        expect(
          ['rice', 'yogurt', 'granola'].every((x) => text.includes(foodName(ctx, x))),
          'its ingredients are listed under it',
          text,
        );
        const totals =
          (await ctx.page.getByRole('region', { name: 'Day totals' }).textContent()) ?? '';
        expect(totals.includes('630'), 'the totals count it once (510 + 120)', totals);

        const sheet = ctx.page.getByRole('dialog', { name: 'Food entry' });
        const looks = async (where: string) => {
          const w = await ctx.page.evaluate<[number, number]>(
            `[document.documentElement.scrollWidth, document.documentElement.clientWidth]`,
          );
          expect(w[0] <= w[1], `no sideways scroll at ${where}`, w);
          await ctx.shot(`dish-day-${where}`); // each shot is taken in light and in dark
          await row.click();
          await sheet.waitFor();
          // Before any typing. Fields under 16px zoom iOS Safari (CONVENTIONS.md → Text fields are 16px or larger).
          const bad = await ctx.page.evaluate<string[]>(`(() => {
            const d = document.querySelector('dialog[open]');
            const box = d.getBoundingClientRect();
            const fields = [...d.querySelectorAll('input, select')];
            const rows = [...d.querySelectorAll('ul > li')];
            return [
              ...(fields.length === 5 ? [] : ['fields: ' + fields.length]),
              ...(rows.length === 3 ? [] : ['ingredients: ' + rows.length]),
              ...(d.contains(document.activeElement) && document.activeElement !== d ? ['a field has focus'] : []),
              ...(d.scrollWidth > d.clientWidth ? ['the dialog scrolls sideways'] : []),
              ...fields.filter((f) => parseFloat(getComputedStyle(f).fontSize) < 16).map((f) => 'small field ' + f.id),
              ...rows.filter((r) => [r, ...r.querySelectorAll('*')].some((x) => {
                const b = x.getBoundingClientRect();
                return b.left < box.left || b.right > box.right;
              })).map((r) => 'outside the dialog: ' + r.textContent),
            ];
          })()`);
          expect(!bad.length, `the sheet as first opened at ${where}`, bad);
          expect(
            (await sheet.getByLabel('Protein g', { exact: true }).count()) === 0,
            'a dish has no macro fields',
            null,
          );
          await ctx.shot(`dish-sheet-${where}`);
          await sheet.getByRole('button', { name: 'Close', exact: true }).click();
          await sheet.waitFor({ state: 'hidden' });
        };
        await looks('440');
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          await looks('390');
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
      },
    },
    {
      id: 'ui-edit',
      title: 'Change, a refused change, remove, and the whole amount, in one open sheet',
      entry: 'ui',
      proves: ['ui-change', 'ui-remove', 'ui-refused'],
      async run(ctx) {
        await ready(ctx, 'pot');
        const name = (x: string) => foodName(ctx, x);
        const dish = async () => {
          const { entries } = await ctx.api.reads.getFuelDay(made.uiDay);
          return entries.find((e) => e.name === name('pot')) ?? fail('the dish is not on its day');
        };
        const amounts = (e: DevFoodEntry) =>
          Object.fromEntries((e.ingredients ?? []).map((l) => [l.foodId ?? '', l.amount ?? 0]));
        const row = ctx.page
          .getByRole('list', { name: 'Food entries' })
          .getByRole('button', { name: new RegExp(`^${escapeRe(name('pot'))}`) });
        const sheet = ctx.page.getByRole('dialog', { name: 'Food entry' });
        const press = (b: string) => sheet.getByRole('button', { name: b, exact: true }).click();
        await row.click();
        const rice = sheet.getByLabel(`${name('rice')} (g)`, { exact: true });
        await rice.fill('100');
        await press('Save');
        await sheet.getByText('Saved', { exact: true }).waitFor(); // Save keeps the sheet open
        const saved = await poll(dish, (e) => near(amounts(e)[made.rice], 100));
        expect(
          near(amounts(saved)[made.rice], 100) &&
            near(amounts(saved)[made.yogurt], 112.5) &&
            near(amounts(saved)[made.granola], 0.75) &&
            near(saved.cal, 120 + 90 + 150),
          'only the rice changed',
          saved,
        );

        // The server's own refusal, then the same sentence in the sheet: the real call goes first and its 400 is
        // answered by the harness, since an unmarked one would trip the console guard.
        const patch = {
          ingredients: {
            set: [
              {
                id: saved.ingredients!.find((l) => l.foodId === made.rice)!.id,
                amount: 200_000,
              },
            ],
          },
        };
        const refusal = await ctx.api.writes
          .updateFoodEntry(fuelEntryId(made.uiDay, saved.id), patch)
          .then(
            () => fail('an amount over the limit landed'),
            (x: unknown) => String(x),
          );
        const sentence = `${name('rice')}: amount must be above 0 and at most 100000`;
        expect(refusal.includes(sentence), 'the server says why', refusal);
        const refuse = await ctx.intercept('updateFoodEntry', {
          status: 400,
          times: 1,
          forward: true,
          body: { error: sentence },
        });
        try {
          await rice.fill('200000');
          await press('Save');
          const alert = sheet.getByRole('alert');
          await alert.waitFor();
          expect(
            ((await alert.textContent()) ?? '').includes(sentence) &&
              (await rice.inputValue()) === '200000',
            'the sentence shows and the text stays',
            [await alert.textContent(), await rice.inputValue()],
          );
          await ctx.shot('dish-sheet-refused');
        } finally {
          await refuse.release();
        }
        expect(near(amounts(await dish())[made.rice], 100), 'nothing was written', null);
        await rice.fill('100');

        const remove = (x: string) =>
          sheet.getByRole('button', { name: `Remove ${name(x)}`, exact: true });
        await remove('yogurt').click();
        await ctx.shot('dish-sheet-remove');
        await press('Keep it');
        expect((await remove('yogurt').count()) === 1, 'Keep it keeps it', null);
        await remove('yogurt').click();
        await press('Remove it');
        await remove('yogurt').waitFor({ state: 'hidden' });
        await sheet.getByLabel('Amount (servings)', { exact: true }).fill('3');
        await rice.fill('200'); // typed with a new dish amount: what is in the new portion
        await press('Save');
        await sheet.getByText('Saved', { exact: true }).waitFor();
        const scaled = await poll(dish, (e) => near(e.amount, 3));
        expect(
          scaled.ingredients?.length === 2 &&
            near(amounts(scaled)[made.rice], 200) &&
            near(amounts(scaled)[made.granola], 1.5) &&
            near(scaled.cal, 240 + 300),
          'the yogurt is gone and the rest is at 3 servings',
          scaled,
        );
        await remove('granola').click();
        await press('Remove it');
        await remove('granola').waitFor({ state: 'hidden' });
        expect((await remove('rice').count()) === 0, 'the last ingredient has no Remove', null);
        const last = await poll(dish, (e) => e.ingredients?.length === 1);
        expect(near(last.cal, 240), 'the rice is what is left', last);

        await ctx.page.reload();
        await row.waitFor({ timeout: 20_000 });
        const label = await poll(
          async () => (await row.getAttribute('aria-label')) ?? '',
          (t) => t.includes('240 cal'),
        );
        expect(
          label.includes('1 ingredient:') && label.includes('240 cal'),
          'a reload shows the same',
          label,
        );
      },
    },
    {
      id: 'ui-quick-add',
      title: 'Quick add logs the dish by name; a plain food opens its own sheet',
      entry: 'ui',
      proves: ['ui-quick-add'],
      async run(ctx) {
        await ready(ctx, 'pot');
        const pot = foodName(ctx, 'pot');
        const add = ctx.page.getByRole('form', { name: 'Add food' });
        await add.getByLabel('Quick add', { exact: true }).fill(`2 servings ${pot}`);
        await add.getByRole('button', { name: 'Check', exact: true }).click();
        await add.getByRole('list', { name: 'What quick add read' }).waitFor();
        await add.getByRole('button', { name: 'Log', exact: true }).click();
        const list = ctx.page.getByRole('list', { name: 'Food entries' });
        await list
          .getByRole('button', {
            name: new RegExp(`^${escapeRe(pot)}, 2 servings, 3 ingredients: 680 cal`),
          })
          .waitFor({ timeout: 15_000 });
        await list
          .getByRole('button', { name: new RegExp(`^${escapeRe(foodName(ctx, 'yogurt'))}`) })
          .click();
        const sheet = ctx.page.getByRole('dialog', { name: 'Food entry' });
        await sheet.waitFor();
        expect(
          (await sheet.getByLabel('Protein g', { exact: true }).count()) === 1,
          'a plain food still has its numbers to edit',
          await sheet.textContent(),
        );
        await sheet.getByRole('button', { name: 'Close', exact: true }).click();
      },
    },
    noConsoleErrors,
  ],
};
