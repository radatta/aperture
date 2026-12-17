import { beforeEach, describe, expect, it } from 'vitest';
import {
  FUEL_LIMITS,
  FX_ALLERGEN,
  FX_OTHER_TAG,
  fuelFoodFixtures,
  potFixture,
} from '@aperture/shared';
import type { ApiMethod, Food, NutritionProfile } from '@aperture/shared';
import { InMemoryDoc } from '../ddb/DocClient';
import { Repo } from '../ddb/repo';
import { liveWrites } from '../ddb/writes';
import { BackendClient } from '../backend';
import { handleRpc } from '../handler';
import { TOOLS } from './tools';
import { handleMcpMessage } from './protocol';
import { FUEL_TOOLS } from './fuelTools';
import { RpcParamError } from './types';
import type { ToolContext } from './types';

// Fuel over MCP (T27): every tool through the real handleRpc path, over synthetic foods and tags.
const U = 'local';
let clock = Date.parse('2026-08-20T19:00:00Z');
const now = () => clock;
let doc: InMemoryDoc;
let setup: BackendClient;
let ctx: ToolContext;

beforeEach(() => {
  clock = Date.parse('2026-08-20T19:00:00Z');
  doc = new InMemoryDoc();
  setup = new BackendClient(new Repo(doc, liveWrites(doc), U), { userId: U, now });
  ctx = {
    dispatch: (method: ApiMethod, args: unknown[]) =>
      handleRpc(doc, { userId: U, method, args, now }),
    upload: async () => {},
    now,
  };
});
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(args, ctx);
};
type DayOut = {
  day: string;
  totals: { cal: number; proteinG: number };
  remaining: { cal: number } | null;
  entries: { id: string; name: string; cal: number; fractionEaten: number }[];
  partial: boolean;
  note: string;
  steps: number | null;
};
type WriteOut = { day: DayOut; created: string[]; warnings: { kind: string; text: string }[] };

async function library() {
  const foods: Food[] = [];
  for (const f of fuelFoodFixtures()) foods.push((await setup.upsertFood(f)).food);
  await setup.setNutritionTargets({
    effectiveFrom: '2026-01-01',
    cal: 2000,
    proteinG: 120,
    fatG: 60,
    carbsG: 220,
  });
  return foods;
}

describe('fuel MCP tools (T27)', () => {
  it('fourteen tools, each in TOOLS', () => {
    expect(FUEL_TOOLS.map((t) => t.name).sort()).toEqual(
      [
        'delete_food_entry',
        'get_fuel_day',
        'get_nutrition_profile',
        'get_targets',
        'list_fuel_days',
        'list_usuals',
        'log_food',
        'parse_food',
        'search_foods',
        'set_food_day',
        'set_nutrition_profile',
        'set_targets',
        'update_food_entry',
        'upsert_food',
      ].sort(),
    );
    for (const t of FUEL_TOOLS) expect(TOOLS).toContain(t);
  });

  it('log_food and upsert_food carry the logging rules', () => {
    const tool = (name: string) => FUEL_TOOLS.find((t) => t.name === name)!;
    expect(tool('log_food').description).toContain('is one item with a name and ingredients');
    expect(tool('log_food').description).toContain('never loose items');
    expect(tool('log_food').description).not.toContain('one item per ingredient');
    expect(tool('log_food').description).toContain('say in your reply the amounts used');
    expect(tool('log_food').description).toMatch(
      /list_usuals or search_foods first.* by its foodId/,
    );
    expect(tool('upsert_food').description).toContain(
      'save each ingredient, then the dish as a combo',
    );
    expect(tool('upsert_food').description).toContain(`(at most ${FUEL_LIMITS.components})`);
    expect(tool('upsert_food').description).toContain('the amounts are for the whole batch');
    for (const name of ['log_food', 'upsert_food']) {
      const text = tool(name).description;
      expect(text).toContain('if you estimated any amount or number, say which');
      // Never "send null": an add that matches a saved food is an update, and a null there erases its tags.
      expect(text).toContain('leave them out when unknown');
      expect(text).not.toMatch(/null/);
    }
    expect(JSON.stringify(tool('upsert_food').inputSchema)).toContain(
      'A sent list replaces the saved one; null erases it',
    );
  });

  it('descriptions point at the profile and say cal; none is built from a profile, and none names a tag', async () => {
    await setup.setNutritionProfile({
      allergens: [FX_ALLERGEN, FX_OTHER_TAG],
      dietNotes: 'Fixture diet note',
    });
    const reads = [
      'get_fuel_day',
      'list_fuel_days',
      'parse_food',
      'log_food',
      'search_foods',
      'list_usuals',
      'update_food_entry',
    ];
    for (const name of reads)
      expect(FUEL_TOOLS.find((t) => t.name === name)!.description).toContain(
        "Call get_nutrition_profile first: it holds the user's allergens and food rules.",
      );
    // What a client is served, with a profile set: the same static text, naming no tag or note of it.
    const listed = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      ctx,
    )) as {
      result: { tools: { name: string; description: string }[] };
    };
    const served = new Map(listed.result.tools.map((t) => [t.name, t.description]));
    for (const t of FUEL_TOOLS) {
      const text = served.get(t.name)!;
      expect(text).toBe(t.description);
      expect(text.replace('Energy is "cal", never kcal.', '')).not.toMatch(/kcal/i);
      expect(text).not.toContain(FX_ALLERGEN);
      expect(text).not.toContain(FX_OTHER_TAG);
      expect(text).not.toContain('Fixture diet note');
      expect(t.annotations?.readOnlyHint).toBe(
        t.name.startsWith('get_') ||
          t.name.startsWith('list_') ||
          ['parse_food', 'search_foods'].includes(t.name),
      );
    }
    expect(
      FUEL_TOOLS.find((t) => t.name === 'delete_food_entry')!.annotations?.destructiveHint,
    ).toBe(true);
  });

  it('parse → log → update → set day → delete: each write returns the day with totals and remaining', async () => {
    const [bar, , yogurt] = await library();
    const parsed = (await call('parse_food', { text: '2 bars, half a sample yogurt' })) as {
      items: { foodId: string | null; amount: number; unit: string; fractionEaten: number }[];
    };
    expect(parsed.items.map((i) => i.foodId)).toEqual([bar!.id, yogurt!.id]);
    expect(await setup.getFuelDay({ day: '2026-08-20' })).toMatchObject({ entries: [] }); // parse wrote nothing

    const logged = (await call('log_food', {
      items: parsed.items.map((i) => ({
        foodId: i.foodId,
        amount: i.amount,
        unit: i.unit,
        fractionEaten: i.fractionEaten,
      })),
    })) as WriteOut;
    expect(logged.day.day).toBe('2026-08-20');
    expect(logged.created).toHaveLength(2);
    expect(logged.day.totals.cal).toBe(400 + 60);
    expect(logged.day.remaining?.cal).toBe(2000 - 460);
    expect(logged.warnings.some((w) => w.kind === 'allergens_unpublished')).toBe(false);
    // Every Fuel day answer carries the body block, empty on a day with no body row.
    expect((logged.day as unknown as { body: unknown }).body).toEqual({
      weighIn: null,
      checkin: null,
      activities: [],
    });

    const yog = logged.day.entries.find((e) => e.fractionEaten === 0.5)!;
    const upd = (await call('update_food_entry', {
      day: '2026-08-20',
      id: yog.id,
      fractionEaten: 1,
    })) as WriteOut;
    expect(upd.day.totals.cal).toBe(400 + 120);
    expect(upd.day.remaining?.cal).toBe(2000 - 520);

    const set = (await call('set_food_day', {
      day: '2026-08-20',
      partial: true,
      note: 'Fixture note',
      steps: 4321,
    })) as WriteOut;
    expect(set.day).toMatchObject({ partial: true, note: 'Fixture note', steps: 4321 });
    expect(set.day.totals.cal).toBe(520);

    const del = (await call('delete_food_entry', { day: '2026-08-20', id: yog.id })) as WriteOut;
    expect(del.day.entries.map((e) => e.name)).toEqual([bar!.name]);
    expect(del.day.totals.cal).toBe(400);
    expect(
      ((await call('get_fuel_day', { day: '2026-08-20', stats: true })) as { stats: unknown })
        .stats,
    ).toBeTruthy();
    await setup.setWeighIn('2026-08-20', { kg: 74 });
    const { body } = (await call('get_fuel_day', { day: '2026-08-20' })) as {
      body: { weighIn: object };
    };
    expect(body.weighIn).toMatchObject({ lb: 163.1 });
    expect(body.weighIn).not.toHaveProperty('kg');
  });

  // T31: a dish on every answer that shows a day.
  it('a dish shows a count; its lines on request, or in the answer of the write that made or changed it', async () => {
    const [bar, rice, yogurt] = await library();
    const pot = (await call(
      'upsert_food',
      potFixture({ bar: bar!.id, rice: rice!.id, yogurt: yogurt!.id }) as never,
    )) as { food: Food };
    expect(pot.food).toMatchObject({ cal: 340, servingSize: 300 });
    type Dish = Record<string, unknown> & {
      id: string;
      ingredients?: ({ id: string; name: string } & Record<string, unknown>)[];
    };
    const entries = (r: unknown) =>
      ((r as { day: { entries: Dish[] } }).day.entries ?? []) as Dish[];
    const first = entries(
      await call('log_food', {
        items: [
          {
            foodId: pot.food.id,
            amount: 1.5,
            unit: 'serving',
            ingredients: [{ foodId: yogurt!.id, amount: 20, unit: 'g' }],
          },
        ],
      }),
    )[0]!;
    expect(first).toMatchObject({ ingredientCount: 3, cal: 270 + 16 + 150 });
    expect(Object.keys(first.ingredients![0]!).sort()).toEqual(
      'amount amountText cal carbsG fatG foodId id name proteinG unit'.split(' '),
    );
    expect(first.ingredients!.map((l) => l.amountText)).toEqual(['225 g', '20 g', '0.8 servings']);

    // Another write: its own entry's lines, not the first one's. A single food has neither key.
    const two = entries(await call('log_food', { items: [{ foodId: bar!.id }] }));
    expect(two[0]).toMatchObject({ id: first.id, ingredientCount: 3 });
    expect(two[0]).not.toHaveProperty('ingredients');
    expect(two[1]).not.toHaveProperty('ingredientCount');

    const day = '2026-08-20';
    const changed = entries(
      await call('update_food_entry', {
        day,
        id: first.id,
        ingredients: { remove: [first.ingredients![1]!.id] },
      }),
    );
    expect(changed[0]!.ingredients).toHaveLength(2);

    const read = async (args: object) =>
      ((await call('get_fuel_day', { day, ...args })) as { entries: Dish[] }).entries[0]!;
    expect(await read({})).not.toHaveProperty('ingredients');
    expect(await read({ ingredients: false })).not.toHaveProperty('ingredients');
    expect((await read({ ingredients: true })).ingredients).toHaveLength(2);
    await expect(read({ ingredients: 'yes' })).rejects.toThrow('"ingredients" must be');
    const block = JSON.stringify(await call('get_day', { day }));
    expect(block).toContain('"ingredientCount":2');
    expect(block).not.toContain('"ingredients"');
  });

  it('a named item with its numbers logs; an unknown name without numbers writes nothing', async () => {
    await library();
    await expect(call('log_food', { items: [{ name: 'Fixture mystery stew' }] })).rejects.toThrow();
    expect((await setup.getFuelDay({ day: '2026-08-20' })).entries).toHaveLength(0);
    const r = (await call('log_food', {
      day: '2026-08-19',
      items: [{ name: 'Fixture mystery stew', cal: 400, proteinG: 20, fatG: 15, carbsG: 45 }],
    })) as WriteOut;
    expect(r.day).toMatchObject({ day: '2026-08-19', totals: { cal: 400 } });
  });

  it('an allergen match warns and still writes', async () => {
    const [bar] = await library();
    await call('set_nutrition_profile', { allergens: [FX_ALLERGEN] });
    const r = (await call('log_food', { items: [{ foodId: bar!.id }] })) as WriteOut;
    expect(r.created).toHaveLength(1);
    expect(r.warnings.map((w) => w.kind)).toContain('allergen');
  });

  it('library, usuals, targets and the profile round-trip', async () => {
    await library();
    const found = (await call('search_foods', { query: 'yogurt' })) as Food[];
    expect(found.map((f) => f.name)).toEqual(['Sample yogurt']);
    expect(((await call('list_usuals')) as Food[]).map((f) => f.name)).toEqual([
      'Sample yogurt',
      'Sample rice, cooked',
      'Sample protein shake',
    ]);
    const up = (await call('upsert_food', {
      name: 'Fixture toast',
      basis: 'per_serving',
      cal: 90,
      proteinG: 3,
      fatG: 1,
      carbsG: 17,
      allergens: [FX_OTHER_TAG],
    })) as { food: Food; created: boolean };
    expect(up.created).toBe(true);

    await call('set_targets', { effectiveFrom: '2026-08-10', proteinG: 140 });
    const t = (await call('get_targets', { day: '2026-08-20' })) as {
      live: { cal: number; proteinG: number };
      versions: unknown[];
    };
    expect(t.live).toMatchObject({ cal: 2000, proteinG: 140 });
    expect(t.versions).toHaveLength(2);
    // The Flux goal rides on a version (T44): a goal-only set is a new version, get_targets reads it back.
    await call('set_targets', { effectiveFrom: '2026-08-15', fluxDaysPerWeek: 4 });
    const g = (await call('get_targets', { day: '2026-08-20' })) as {
      live: { proteinG: number; fluxDaysPerWeek: number | null };
      versions: unknown[];
    };
    expect(g.live).toMatchObject({ proteinG: 140, fluxDaysPerWeek: 4 });
    expect(g.versions).toHaveLength(3);
    await expect(
      call('set_targets', { effectiveFrom: '2026-08-16', fluxDaysPerWeek: 8 }),
    ).rejects.toThrow(/fluxDaysPerWeek/);

    await call('set_nutrition_profile', { dietNotes: 'Fixture diet note' });
    expect((await call('get_nutrition_profile')) as NutritionProfile).toMatchObject({
      dietNotes: 'Fixture diet note',
    });

    const days = (await call('list_fuel_days', {
      from: '2026-08-01',
      to: '2026-08-31',
    })) as unknown[];
    expect(days).toEqual([]);
  });

  // The engine's read sites, not only the store's methods: a day view and the export each read the day
  // collection once, food and body rows together.
  it('a day view and the export each Query the day collection once', async () => {
    await setup.setWeighIn('2026-08-20', { kg: 74 });
    const fuelDayQueries = (from: number) =>
      doc.queries.slice(from).filter((q) => q.prefix.startsWith('fuel#d#')).length;
    let n = doc.queries.length;
    const v = await setup.getFuelDay({ day: '2026-08-20' });
    expect(v.body?.weighIn?.kg).toBe(74);
    expect(fuelDayQueries(n)).toBe(1);
    n = doc.queries.length;
    const x = await setup.exportData();
    expect(x.weighIns.map((w) => w.kg)).toEqual([74]);
    expect(fuelDayQueries(n)).toBe(1);
  });

  // The summary's read count, end to end (engine wiring over the Dynamo store): the day collection once, the
  // targets once, one `flux#` range; a range not ending on the app day adds the 14-day weigh-in window.
  it('a body summary reads the day range, the targets and Flux once each', async () => {
    await setup.setWeighIn('2026-08-18', { kg: 74 });
    const read = async (args: Record<string, unknown>) => {
      const n = doc.queries.length;
      await setup.getBodySummary(args);
      return doc.queries.slice(n).map((q) => q.prefix.split('#').slice(0, 2).join('#'));
    };
    expect((await read({})).sort()).toEqual(['flux#', 'fuel#d', 'fuel#target']);
    expect((await read({ days: 7, to: '2026-07-01' })).sort()).toEqual([
      'flux#',
      'fuel#d',
      'fuel#d',
      'fuel#target',
    ]);
  });

  it('bad arguments are param errors before any write', async () => {
    await expect(call('log_food', { items: [] })).rejects.toBeInstanceOf(RpcParamError);
    await expect(call('log_food', { items: [{ name: 'x' }], when: 'now' })).rejects.toThrow(
      /takes no "when"/,
    );
    await expect(call('update_food_entry', { day: '2026-08-20', id: 'x' })).rejects.toThrow(
      'nothing to change',
    );
    await expect(call('set_food_day', { day: '2026-08-20' })).rejects.toThrow('nothing to change');
    await expect(call('list_fuel_days', { from: '2026-08-01' })).rejects.toBeInstanceOf(
      RpcParamError,
    );
    await expect(call('set_nutrition_profile', {})).rejects.toThrow('nothing to change');
  });
});
