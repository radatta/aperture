// The dev check's MCP client (mcp.ts), fuel: the Fuel tools (lambdas/src/mcp/fuelTools.ts) as the test user's
// Claude calls them. Writes are ledgered like the BFF client's (api/fuel.ts): an intent, then the ids the
// answer's `created` names, kind-prefixed; a day's meta and the profile are recorded before the write.
import {
  FUEL_VIA,
  fuelActivityId,
  fuelBodyId,
  fuelEntryId,
  fuelFoodId,
  fuelMetaId,
  fuelProfileId,
  fuelRowOf,
  fuelTargetsId,
  type DevBodyDay,
  type DevBodySummary,
  type DevEntryIngredient,
  type DevFood,
  type DevFuelWarning,
  type DevWeighIn,
  type DevNutritionProfile,
  type DevTargets,
} from '../api';
import { pendingIds } from '../ledger';
import { McpRpcError, PARAM_ERROR, type Core, type ToolResult } from './core';

// What the day tools answer (fuelDayOut) — the fields the scenario reads.
export interface DevMcpFuelDay {
  day: string;
  today: string;
  totals: { cal: number; proteinG: number; fatG: number; carbsG: number };
  target: { cal: number; proteinG: number; fatG: number; carbsG: number } | null;
  remaining: { cal: number; proteinG: number; fatG: number; carbsG: number } | null;
  status: string;
  partial: boolean;
  partialSetBy: 'auto' | 'user';
  entries: {
    id: string;
    name: string;
    amountText: string;
    fractionEaten: number;
    cal: number;
    proteinG: number;
    ingredientCount?: number; // a dish's
    ingredients?: DevEntryIngredient[]; // only when asked for, or the entry a write touched
  }[];
  note: string;
  steps: number | null;
  body?: Omit<DevBodyDay, 'weighIn'> & { weighIn: DevWeighInLb | null }; // absent from an older Lambda
}
export interface DevMcpFuelWrite {
  day: DevMcpFuelDay;
  created: string[];
  warnings: DevFuelWarning[];
}
export interface DevMcpParsed {
  items: {
    name: string;
    foodId: string | null;
    macros: { cal: number; proteinG: number; fatG: number; carbsG: number } | null;
    confidence: string;
    allergens: string[] | null;
  }[];
  warnings: DevFuelWarning[];
}

// Body weights over MCP are in lb; the API's are in kg (docs/areas/fuel/body.md → MCP).
export interface DevWeightSeriesLb {
  from: string;
  to: string;
  points: { day: string; lb: number; trendLb: number }[];
  latest: { day: string; lb: number } | null;
  trendLb: number | null;
  ratePerWeekLb: number | null;
}
export type DevWeighInLb = Omit<DevWeighIn, 'kg'> & { lb: number };
export type DevBodySummaryLb = Omit<DevBodySummary, 'weight'> & { weight: DevWeightSeriesLb };

export function fuelReads(c: Core) {
  const { data } = c;
  const reads = {
    getFuelDay: (args: Record<string, unknown> = {}) => data<DevMcpFuelDay>('get_fuel_day', args),
    listFuelDays: (args: Record<string, unknown>) =>
      data<{ day: string; status: string }[]>('list_fuel_days', args),
    // Deterministic and never writes — the scenario checks the day after it.
    parseFood: (text: string) => data<DevMcpParsed>('parse_food', { text }),
    searchFoods: (args: Record<string, unknown> = {}) => data<DevFood[]>('search_foods', args),
    listUsuals: () => data<DevFood[]>('list_usuals', {}),
    getTargets: (args: Record<string, unknown> = {}) =>
      data<{ live: DevTargets | null; versions: DevTargets[] }>('get_targets', args),
    getNutritionProfile: () => data<DevNutritionProfile>('get_nutrition_profile', {}),
    listWeights: (from: string, to: string) =>
      data<DevWeightSeriesLb>('list_weights', { from, to }),
    bodySummary: (args: { days?: number; to?: string } = {}) =>
      data<DevBodySummaryLb>('body_summary', args),
  };
  return reads;
}

export function fuelWrites(c: Core) {
  const { ledger, run, tool, data, refusedBeforeWrite, assertLedger } = c;
  async function making<T>(title: string, send: () => Promise<T>, ids: (r: T) => string[]) {
    ledger.append({ run, op: 'intent', via: FUEL_VIA.mcp, title });
    let r: T;
    try {
      r = await send();
    } catch (err) {
      if (refusedBeforeWrite(err)) ledger.append({ run, op: 'refused', via: FUEL_VIA.mcp, title });
      throw err;
    }
    const pending = pendingIds(ledger.read());
    const made = ids(r).filter((id) => !pending.includes(id));
    for (const id of made) ledger.append({ run, op: 'created', id, via: FUEL_VIA.mcp, title });
    if (!made.length) ledger.append({ run, op: 'refused', via: FUEL_VIA.mcp, title });
    return r;
  }
  const recordOnce = (id: string, title: string) => {
    if (!pendingIds(ledger.read()).includes(id))
      ledger.append({ run, op: 'created', id, via: FUEL_VIA.mcp, title });
  };
  const entryArgs = (ledgerId: string) => {
    assertLedger(ledgerId, 'fuelEntry');
    const { day, id } = fuelRowOf(ledgerId);
    return { day, id };
  };

  const writes = {
    logFood: (args: { day: string; items: Record<string, unknown>[] }) =>
      making(
        `mcp fuel log ${args.day}`,
        () => data<DevMcpFuelWrite>('log_food', args),
        (r) => r.created.map((id) => fuelEntryId(r.day.day, id)),
      ),
    updateFoodEntry: (ledgerId: string, patch: Record<string, unknown>) =>
      data<DevMcpFuelWrite>('update_food_entry', { ...entryArgs(ledgerId), ...patch }),
    deleteFoodEntry: (ledgerId: string) =>
      data<DevMcpFuelWrite>('delete_food_entry', entryArgs(ledgerId)),
    setFoodDay: (day: string, patch: Record<string, unknown>) => {
      recordOnce(fuelMetaId(run, day), `mcp fuel day ${day}`);
      return data<DevMcpFuelWrite>('set_food_day', { day, ...patch });
    },
    upsertFood: (args: Record<string, unknown> & { name: string }) => {
      if ('id' in args) throw new Error('upsertFood here only makes foods');
      return making(
        'mcp fuel food',
        () =>
          data<{ food: DevFood; created: boolean; warnings: DevFuelWarning[] }>(
            'upsert_food',
            args,
          ),
        (r) => (r.created ? [fuelFoodId(r.food.id)] : []),
      );
    },
    setTargets: (args: Record<string, unknown> & { effectiveFrom: string }) =>
      making(
        `mcp fuel targets ${args.effectiveFrom}`,
        () => data<{ targets: DevTargets; created: boolean }>('set_targets', args),
        (r) => (r.created ? [fuelTargetsId(r.targets.id)] : []),
      ),
    setNutritionProfile: (args: Record<string, unknown>) => {
      recordOnce(fuelProfileId(run), 'mcp fuel profile');
      return data<DevNutritionProfile>('set_nutrition_profile', args);
    },
    // The body tools (lambdas/src/mcp/bodyTools.ts): a day's check-in and weigh-in recorded first, an activity
    // ledgered from `created`. Each names its day (cleanup can't name the server's today).
    logCheckin: (day: string, fields: Record<string, unknown>) => {
      recordOnce(fuelBodyId(run, day), `mcp fuel body ${day}`);
      return data<DevMcpFuelWrite>('log_checkin', { day, ...fields });
    },
    logWeight: (day: string, args: { lb?: number | null; kg?: number | null }) => {
      recordOnce(fuelBodyId(run, day), `mcp fuel body ${day}`);
      return data<DevMcpFuelWrite & { replaced: DevWeighInLb | null; weights: DevWeightSeriesLb }>(
        'log_weight',
        { day, ...args },
      );
    },
    logActivity: (args: Record<string, unknown> & { day: string }) =>
      making(
        `mcp fuel activity ${args.day}`,
        () => data<DevMcpFuelWrite>('log_activity', args),
        (r) => r.created.map((id) => fuelActivityId(r.day.day, id)),
      ),
    updateActivity: (ledgerId: string, patch: Record<string, unknown>) => {
      assertLedger(ledgerId, 'fuelActivity');
      const { day, id } = fuelRowOf(ledgerId);
      return data<DevMcpFuelWrite>('update_activity', { day, id, ...patch });
    },
    deleteActivity: (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelActivity');
      const { day, id } = fuelRowOf(ledgerId);
      return data<DevMcpFuelWrite>('delete_activity', { day, id });
    },
    // A Fuel write the server must refuse before writing (the mcp-refusals row): a param error or an isError
    // answer resolves its intent. A `day` is recorded first — a regression that took a day write would set its
    // meta. One that took the call anyway has what its answer's `created` names ledgered (cleanup removes it),
    // and the step fails on the answer it gets back.
    async refusal(
      name: string,
      args: Record<string, unknown>,
      opts: { day?: string } = {},
    ): Promise<ToolResult> {
      const title = `mcp fuel refusal ${name}`;
      if (opts.day) recordOnce(fuelMetaId(run, opts.day), `mcp fuel day ${opts.day}`);
      ledger.append({ run, op: 'intent', via: FUEL_VIA.mcp, title });
      let r: ToolResult;
      try {
        r = await tool(name, args);
      } catch (err) {
        if (!(err instanceof McpRpcError && err.code === PARAM_ERROR)) throw err;
        r = { text: err.message, isError: true };
      }
      if (r.isError) {
        ledger.append({ run, op: 'refused', via: FUEL_VIA.mcp, title });
        return r;
      }
      try {
        const out = JSON.parse(r.text) as { created?: unknown; day?: { day?: unknown } };
        const day = out.day?.day;
        if (Array.isArray(out.created) && typeof day === 'string')
          for (const id of out.created)
            if (typeof id === 'string') recordOnce(fuelEntryId(day, id), title);
      } catch {
        // not JSON: nothing to ledger; the intent stays open and the report names it
      }
      return r;
    },
  };
  return writes;
}
