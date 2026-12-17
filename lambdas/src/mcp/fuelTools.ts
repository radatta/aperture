import {
  FOOD_KINDS,
  FOOD_SOURCES,
  FOOD_UNITS,
  FUEL_LIMITS,
  FUEL_MEALS,
  FUEL_PARTIAL_BELOW_CAL,
  SERVING_UNITS,
  bodyDayLb,
  bodyOf,
} from '@aperture/shared';
import type { ApiMethod, FuelDayView } from '@aperture/shared';
import { RpcParamError } from './types';
import type { JsonSchema, Tool, ToolContext } from './types';

// Fuel over MCP (docs/areas/fuel): the day, the library, targets and the profile, every rule in the shared
// engine behind the same handleRpc the page uses. Descriptions are static and generic: they name no food,
// allergen or body fact — the user's own rules live in the profile, and the model reads them from there.

// Every Fuel tool says this; the profile is where the user's allergens and food rules live.
const RULES =
  'Call get_nutrition_profile first: it holds the user\'s allergens and food rules. Energy is "cal", never kcal. Amounts are stored metric (g, ml); convert other units before writing, or let parse_food do it. A food day is the app day: it rolls over at the user\'s day-start hour, not at midnight, so a late snack belongs to the day before.';
// And every write.
const WRITE =
  'Writes to their food log. Call it for what they asked to log or change; if you estimated any amount or number, say which in your reply. On an error, read the day (get_fuel_day) before retrying: the write may have landed.';

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DELETES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

const DAY = { type: 'string', description: 'YYYY-MM-DD, the app day' };
const MACRO_PROPS = {
  cal: { type: 'number', description: 'cal (never kcal)' },
  proteinG: { type: 'number' },
  fatG: { type: 'number' },
  carbsG: { type: 'number' },
};
const UNIT = { type: 'string', enum: [...FOOD_UNITS] };
// A caller names where its numbers came from; 'import' is the importer's alone.
const CALLER_SOURCES = FOOD_SOURCES.filter((s) => s !== 'import');
const CONFIDENCE = { type: 'string', enum: ['high', 'medium', 'low'] };

const ITEM: JsonSchema = {
  type: 'object',
  properties: {
    foodId: {
      type: 'string',
      description: 'a library food (search_foods, list_usuals, parse_food)',
    },
    name: { type: 'string', description: 'needed without foodId' },
    amount: { type: 'number' },
    unit: UNIT,
    amountText: { type: 'string', description: 'the amount as said, e.g. "2 cups"' },
    fractionEaten: { type: 'number', description: '0 to 1; the share of the portion eaten' },
    ...MACRO_PROPS,
    source: { type: 'string', enum: CALLER_SOURCES },
    confidence: CONFIDENCE,
    eatenAt: { type: 'number', description: 'epoch ms, when known' },
    meal: { type: 'string', enum: [...FUEL_MEALS] },
    note: { type: 'string' },
    allergens: {
      type: 'array',
      items: { type: 'string' },
      description:
        'tags of an item with no foodId. Leave out when unknown; [] only when the source says there are none',
    },
  },
  additionalProperties: false,
};

// One ingredient of a dish entry, as logged or added.
const INGREDIENT: JsonSchema = {
  type: 'object',
  properties: {
    foodId: { type: 'string', description: 'a library food, never a saved dish' },
    name: { type: 'string', description: 'needed without foodId' },
    amount: { type: 'number', description: 'what is in this portion of the dish' },
    unit: UNIT,
    amountText: { type: 'string' },
    ...MACRO_PROPS,
    confidence: CONFIDENCE,
    allergens: {
      type: 'array',
      items: { type: 'string' },
      description: 'tags of one with no foodId; leave out when unknown',
    },
  },
  additionalProperties: false,
};
// ITEM with its ingredients: log_food's items.
const LOG_ITEM: JsonSchema = {
  ...ITEM,
  properties: {
    ...(ITEM.properties as Record<string, JsonSchema>),
    ingredients: {
      type: 'array',
      items: INGREDIENT,
      description: `at most ${FUEL_LIMITS.components}. With a saved dish's foodId: only what differs this time (amount 0 leaves one out). Without: the whole dish`,
    },
  },
};

const FOOD_PROPS = {
  id: {
    type: 'string',
    description: 'to update a known food; omit to add (same name + brand updates)',
  },
  name: { type: 'string' },
  brand: { type: ['string', 'null'] },
  kind: {
    type: ['string', 'null'],
    enum: [...FOOD_KINDS, null],
  },
  basis: { type: 'string', enum: ['per_serving', 'per_100g', 'per_100ml'] },
  servingLabel: { type: ['string', 'null'] },
  servingSize: { type: ['number', 'null'], description: 'g or ml of one serving' },
  servingUnit: { type: ['string', 'null'], enum: [...SERVING_UNITS, null] },
  ...MACRO_PROPS,
  sugarG: { type: ['number', 'null'] },
  fiberG: { type: ['number', 'null'] },
  sodiumMg: { type: ['number', 'null'] },
  allergens: {
    type: ['array', 'null'],
    items: { type: 'string' },
    description:
      'lowercase tags. Leave out when the source does not publish them (unknown); [] only when it says there are none. A sent list replaces the saved one; null erases it',
  },
  source: { type: 'string', enum: CALLER_SOURCES },
  sourceUrl: { type: ['string', 'null'] },
  asOf: { type: ['string', 'null'], description: 'YYYY-MM-DD the numbers were checked' },
  confidence: CONFIDENCE,
  place: { type: ['string', 'null'] },
  notes: { type: 'string' },
  isUsual: { type: 'boolean' },
  usualOrder: { type: 'number' },
  defaultAmount: { type: ['number', 'null'], description: 'in the basis unit: g, ml or servings' },
  archived: { type: 'boolean' },
  components: {
    type: ['array', 'null'],
    description:
      'a combo (a saved dish): library foods with their amounts in the whole batch, one level deep',
    items: {
      type: 'object',
      properties: { foodId: { type: 'string' }, amount: { type: 'number' }, unit: UNIT },
      required: ['foodId', 'amount', 'unit'],
    },
  },
  batchServings: {
    type: ['number', 'null'],
    description: 'a combo: how many servings the components make; omit for 1',
  },
  cookedWeightG: {
    type: ['number', 'null'],
    description:
      'a combo: grams the whole cooked batch weighs, so it can be logged by weight; the serving size follows from it',
  },
};

// The keys a tool passes on: anything else is the model's mistake, said plainly rather than dropped.
function pick(args: Record<string, unknown>, keys: readonly string[], tool: string) {
  const extra = Object.keys(args).filter((k) => !keys.includes(k));
  if (extra.length)
    throw new RpcParamError(`${tool} takes no ${extra.map((k) => `"${k}"`).join(', ')}`);
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
}
function reqString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new RpcParamError(`"${key}" is required`);
  return v;
}
const dispatch = (ctx: ToolContext, method: ApiMethod, args: unknown[]) =>
  ctx.dispatch(method, args);

// The day as the model reads it: the view without the internals a page needs (ids stay: the edit tools take them).
// A dish shows how many ingredients it has; `lines` names the entries whose ingredients are listed too.
export function fuelDayOut(v: FuelDayView, lines: 'all' | readonly string[] = []) {
  return {
    day: v.day,
    today: v.today,
    totals: v.totals,
    target: v.target,
    remaining: v.remaining,
    status: v.status,
    partial: v.partial.effective,
    partialSetBy: v.partial.flag === null ? 'auto' : 'user',
    split: v.split,
    entries: v.entries.map((e) => ({
      id: e.id,
      name: e.name,
      amountText: e.amountText,
      amount: e.amount,
      unit: e.unit,
      fractionEaten: e.fractionEaten,
      // the portion's numbers; eaten = these × fractionEaten
      cal: e.cal,
      proteinG: e.proteinG,
      fatG: e.fatG,
      carbsG: e.carbsG,
      confidence: e.confidence,
      foodId: e.foodId,
      meal: e.meal,
      note: e.note,
      ...(e.ingredients?.length && {
        ingredientCount: e.ingredients.length,
        ...((lines === 'all' || lines.includes(e.id)) && {
          ingredients: e.ingredients.map((l) => ({
            id: l.id,
            name: l.name,
            amountText: l.amountText,
            amount: l.amount,
            unit: l.unit,
            cal: l.cal,
            proteinG: l.proteinG,
            fatG: l.fatG,
            carbsG: l.carbsG,
            foodId: l.foodId,
          })),
        }),
      }),
    })),
    note: v.note,
    hunger: v.hunger,
    steps: v.steps.count,
    stepsTarget: v.steps.target,
    lastFluxDay: v.lastFluxDay,
    daysSinceFlux: v.daysSinceFlux,
    ...(v.stats ? { stats: v.stats } : {}),
    // The body rows (docs/areas/fuel/body.md), the weigh-in in lb; an older view without one reads as empty.
    body: bodyDayLb(bodyOf(v)),
  };
}
// A write's answer lists the ingredients of the entries it wrote, so the reply can say the amounts used.
const writeOut = (r: unknown, changed: readonly string[] = []) => {
  const w = r as { view: FuelDayView; created: string[]; warnings: unknown[] };
  return {
    day: fuelDayOut(w.view, [...w.created, ...changed]),
    created: w.created,
    warnings: w.warnings,
  };
};

export const FUEL_TOOLS: Tool[] = [
  {
    name: 'get_fuel_day',
    description: [
      'One food day: totals against the live target, what remains (negative = over), status (hit, close, under, partial), each entry (its numbers are the portion; eaten = × fractionEaten), the note, steps, days since the last Flux session (today only), and body: the night check-in, the weigh-in (lb) and activities (with their ids).',
      'stats: true adds 7- and 30-day averages, hit counts and the streak, ending yesterday for today.',
      'A dish is one entry with an ingredientCount; ingredients: true lists them, with the ids update_food_entry takes.',
      RULES,
    ].join(' '),
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        day: { ...DAY, description: 'YYYY-MM-DD; omit for today' },
        stats: { type: 'boolean' },
        ingredients: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const { ingredients, ...a } = pick(args, ['day', 'stats', 'ingredients'], 'get_fuel_day');
      if (ingredients !== undefined && typeof ingredients !== 'boolean')
        throw new RpcParamError('"ingredients" must be true or false');
      const v = (await dispatch(ctx, 'getFuelDay', [a])) as FuelDayView;
      return fuelDayOut(v, ingredients ? 'all' : []);
    },
  },
  {
    name: 'list_fuel_days',
    description: `Per-day summaries over a range (at most ${FUEL_LIMITS.rangeDays} days, both ends inclusive): totals, target, status, partial, entry count, steps. No entries: read one day with get_fuel_day. Only days with something logged are listed. ${RULES}`,
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: { from: DAY, to: DAY },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      pick(args, ['from', 'to'], 'list_fuel_days');
      return dispatch(ctx, 'listFuelDays', [
        { from: reqString(args, 'from'), to: reqString(args, 'to') },
      ]);
    },
  },
  {
    name: 'parse_food',
    description: [
      'Reads free text against the library ("2 servings of <food>, half a cup of <food>, 150 g <food>") and writes nothing.',
      "Each item: the matched food (foodId), candidates when several match, amount and unit in metric, the portion's macros, confidence (unknown = not in the library: macros null, you supply cal, proteinG, fatG and carbsG), and the assumptions it made.",
      'Then log with log_food: pass foodId, amount, unit and fractionEaten for matched items.',
      RULES,
    ].join(' '),
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: `at most ${FUEL_LIMITS.parseText} characters` },
      },
      required: ['text'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      pick(args, ['text'], 'parse_food');
      return dispatch(ctx, 'parseFood', [reqString(args, 'text')]);
    },
  },
  {
    name: 'log_food',
    description: [
      `Logs up to ${FUEL_LIMITS.itemsPerLog} items in one write. An item is a library food (foodId, with amount and unit; no amount = its usual amount or one serving) or a named food with all four macros for the portion.`,
      'Check list_usuals or search_foods first, and log a saved food or combo by its foodId, in servings, or in g when it has a cooked weight.',
      'Other homemade food with several ingredients is one item with a name and ingredients, each with its own amount and unit, by foodId when saved, else with its macros: never loose items, never one total without them.',
      'A saved dish made differently this time: its foodId, plus ingredients holding only what differs. Each amount there is what went into this portion, not the batch, and is not scaled; 0 leaves one out; a food the dish lacks is added. The saved dish does not change.',
      "For a dish, say in your reply the amounts used: the answer lists the new entry's ingredients.",
      'Send the allergens of an item with no foodId; leave them out when unknown.',
      'A name without a foodId or macros is matched against the library; an unknown one is refused, nothing written. Allergen matches against the profile come back as warnings and the entry is still written: tell the user.',
      "day defaults to the app day of the first item's eatenAt, else today. Returns the day after the write, the created ids and warnings.",
      WRITE,
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        day: DAY,
        items: {
          type: 'array',
          items: LOG_ITEM,
          description: `1 to ${FUEL_LIMITS.itemsPerLog} items`,
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const a = pick(args, ['day', 'items'], 'log_food');
      if (!Array.isArray(a.items) || a.items.length === 0)
        throw new RpcParamError('"items" must be a non-empty array');
      return writeOut(await dispatch(ctx, 'logFood', [{ ...a, loggedBy: 'mcp' }]));
    },
  },
  {
    name: 'update_food_entry',
    description: [
      'Changes one entry (day and id from get_fuel_day). Send only what changes.',
      'A new amount or unit on a library food without new macros re-scales the numbers from the food; rescale: true re-scales at the current amount.',
      'On a dish (an entry with ingredients), amount scales every ingredient, and its numbers are their sum, so change an ingredient instead: ingredients.set (by line id), add or remove, for this entry only. rescale: true puts it back to its saved recipe, dropping such changes. Line ids: get_fuel_day with ingredients: true.',
      WRITE,
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        day: DAY,
        id: { type: 'string' },
        name: { type: 'string' },
        amount: { type: ['number', 'null'] },
        unit: { type: ['string', 'null'], enum: [...FOOD_UNITS, null] },
        amountText: { type: 'string' },
        fractionEaten: { type: 'number' },
        ...MACRO_PROPS,
        confidence: CONFIDENCE,
        note: { type: 'string' },
        eatenAt: { type: ['number', 'null'] },
        meal: { type: ['string', 'null'] },
        rescale: { type: 'boolean' },
        ingredients: {
          type: 'object',
          properties: {
            set: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  amount: { type: 'number' },
                  unit: UNIT,
                  amountText: { type: 'string' },
                  ...MACRO_PROPS,
                },
                required: ['id'],
                additionalProperties: false,
              },
            },
            add: { type: 'array', items: INGREDIENT },
            remove: { type: 'array', items: { type: 'string' }, description: 'line ids' },
          },
          additionalProperties: false,
        },
      },
      required: ['day', 'id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const { day, id, ...patch } = pick(
        args,
        [
          'day',
          'id',
          'name',
          'amount',
          'unit',
          'amountText',
          'fractionEaten',
          'cal',
          'proteinG',
          'fatG',
          'carbsG',
          'confidence',
          'note',
          'eatenAt',
          'meal',
          'rescale',
          'ingredients',
        ],
        'update_food_entry',
      );
      if (Object.keys(patch).length === 0) throw new RpcParamError('nothing to change');
      const entryId = reqString({ id }, 'id');
      return writeOut(
        await dispatch(ctx, 'updateFoodEntry', [reqString({ day }, 'day'), entryId, patch]),
        [entryId],
      );
    },
  },
  {
    name: 'delete_food_entry',
    description: `Removes one entry (day and id from get_fuel_day). Deleting an id already gone is a no-op. ${WRITE}`,
    annotations: DELETES,
    inputSchema: {
      type: 'object',
      properties: { day: DAY, id: { type: 'string' } },
      required: ['day', 'id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      pick(args, ['day', 'id'], 'delete_food_entry');
      return writeOut(
        await dispatch(ctx, 'deleteFoodEntry', [reqString(args, 'day'), reqString(args, 'id')]),
      );
    },
  },
  {
    name: 'set_food_day',
    description: [
      `Sets the day's own facts: partial (true = not everything was logged, false = complete, null = the automatic rule: under ${FUEL_PARTIAL_BELOW_CAL.toLocaleString('en-US')} cal is partial), note, hunger (1 to 5, null clears), steps (a number sets it, null clears).`,
      'A partial day is left out of averages and streaks.',
      WRITE,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        day: DAY,
        partial: { type: ['boolean', 'null'] },
        note: { type: 'string', description: `at most ${FUEL_LIMITS.note} characters` },
        hunger: { type: ['number', 'null'] },
        steps: { type: ['number', 'null'] },
      },
      required: ['day'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const { day, ...patch } = pick(
        args,
        ['day', 'partial', 'note', 'hunger', 'steps'],
        'set_food_day',
      );
      if (Object.keys(patch).length === 0) throw new RpcParamError('nothing to change');
      return writeOut(await dispatch(ctx, 'setFoodDay', [reqString({ day }, 'day'), patch]));
    },
  },
  {
    name: 'search_foods',
    description: `Searches the library by words in the name or brand (all words must match), optionally by place or kind; usuals first. At most ${FUEL_LIMITS.searchLimit} results. Each food's numbers are per its basis (per_serving, per_100g, per_100ml). ${RULES}`,
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        place: { type: 'string' },
        kind: FOOD_PROPS.kind,
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      return dispatch(ctx, 'searchFoods', [
        pick(args, ['query', 'place', 'kind', 'limit'], 'search_foods'),
      ]);
    },
  },
  {
    name: 'list_usuals',
    description: `The user's usual foods, in their order, with default amounts: the quickest things to log by foodId. ${RULES}`,
    annotations: READ,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(args, ctx) {
      pick(args, [], 'list_usuals');
      return dispatch(ctx, 'listUsuals', []);
    },
  },
  {
    name: 'upsert_food',
    description: [
      'Adds a food to the library, or updates one (by id, or the same name + brand). Numbers are per the basis.',
      "A combo lists library components (one level deep); its numbers are summed on read. Use the source's published numbers when there are any and say which source. A combo's allergens come from its components; send only tags they lack.",
      `For a dish they make often, save each ingredient, then the dish as a combo of them (at most ${FUEL_LIMITS.components}): the amounts are for the whole batch, batchServings says how many servings it makes, and cookedWeightG what it weighs cooked, if known. Check search_foods first, so nothing is saved twice.`,
      'Send the allergens of a food that is not a combo; leave them out when unknown. Matches with the profile come back as warnings.',
      'Writes to their food library. Call it for what they asked to add or fix; if you estimated any amount or number, say which in your reply.',
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: FOOD_PROPS,
      required: ['name', 'basis', 'cal', 'proteinG', 'fatG', 'carbsG'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const input = pick(args, Object.keys(FOOD_PROPS), 'upsert_food');
      reqString(input, 'name');
      return dispatch(ctx, 'upsertFood', [input]);
    },
  },
  {
    name: 'get_targets',
    description:
      'The daily targets: the version live on a day (default today) and every version (each starts on its effectiveFrom day and runs until the next). cal, proteinG, fatG, carbsG, steps, fluxDaysPerWeek (the Flux days-a-week goal; null = none).',
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: { day: { ...DAY, description: 'YYYY-MM-DD; omit for today' } },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const { day } = pick(args, ['day'], 'get_targets');
      return dispatch(ctx, 'getNutritionTargets', day === undefined ? [] : [day]);
    },
  },
  {
    name: 'set_targets',
    description: `Adds a targets version starting on effectiveFrom (earlier days keep theirs). Omitted numbers carry over from the version live then; null clears steps or fluxDaysPerWeek (Flux days a week, 0 to ${FUEL_LIMITS.fluxGoalMax}). Writes to their targets: only on their explicit ask, and say the numbers back first.`,
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        effectiveFrom: DAY,
        ...MACRO_PROPS,
        steps: { type: ['number', 'null'] },
        fluxDaysPerWeek: {
          type: ['integer', 'null'],
          minimum: 0,
          maximum: FUEL_LIMITS.fluxGoalMax,
        },
        note: { type: 'string' },
      },
      required: ['effectiveFrom'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const input = pick(
        args,
        ['effectiveFrom', 'cal', 'proteinG', 'fatG', 'carbsG', 'steps', 'fluxDaysPerWeek', 'note'],
        'set_targets',
      );
      reqString(input, 'effectiveFrom');
      return dispatch(ctx, 'setNutritionTargets', [input]);
    },
  },
  {
    name: 'get_nutrition_profile',
    description:
      "The user's nutrition profile: allergens (tags to avoid), allergen notes, diet notes and activity. Read it before suggesting or logging food, and follow it. Never repeat its details back unprompted.",
    annotations: READ,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(args, ctx) {
      pick(args, [], 'get_nutrition_profile');
      return dispatch(ctx, 'getNutritionProfile', []);
    },
  },
  {
    name: 'set_nutrition_profile',
    description:
      'Changes the nutrition profile: send only the fields that change (allergens replaces the whole list). Writes to their profile: only on their explicit ask, and say the change back first.',
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        heightCm: { type: ['number', 'null'] },
        birthYear: { type: ['number', 'null'] },
        sex: { type: ['string', 'null'] },
        allergens: { type: 'array', items: { type: 'string' } },
        allergenNotes: { type: 'string' },
        dietNotes: { type: 'string' },
        activityNote: { type: 'string' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const input = pick(
        args,
        ['heightCm', 'birthYear', 'sex', 'allergens', 'allergenNotes', 'dietNotes', 'activityNote'],
        'set_nutrition_profile',
      );
      if (Object.keys(input).length === 0) throw new RpcParamError('nothing to change');
      return dispatch(ctx, 'setNutritionProfile', [input]);
    },
  },
];
