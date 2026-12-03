// The dev check's MCP client (mcp.ts), fuel: the Fuel tools (lambdas/src/mcp/fuelTools.ts) as the test user's
// Claude calls them. Writes are ledgered like the BFF client's (api/fuel.ts): an intent, then the ids the
// answer's `created` names, kind-prefixed; a day's meta and the profile are recorded before the write.
import {
  FUEL_VIA,
  fuelEntryId,
  fuelFoodId,
  fuelMetaId,
  fuelProfileId,
  fuelRowOf,
  fuelTargetsId,
  type DevFood,
  type DevFuelWarning,
  type DevNutritionProfile,
  type DevTargets,
} from '../api';
import { pendingIds } from '../ledger';
import type { Core } from './core';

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
  entries: { id: string; name: string; amountText: string; fractionEaten: number; cal: number }[];
  note: string;
  steps: number | null;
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
  };
  return reads;
}

export function fuelWrites(c: Core) {
  const { ledger, run, data, refusedBeforeWrite, assertLedger } = c;
  async function making<T>(title: string, send: () => Promise<T>, ids: (r: T) => string[]) {
    ledger.append({ run, op: 'intent', via: FUEL_VIA.mcp, title });
    let r: T;
    try {
      r = await send();
    } catch (err) {
      if (refusedBeforeWrite(err)) ledger.append({ run, op: 'refused', via: FUEL_VIA.mcp, title });
      throw err;
    }
    const made = ids(r).filter((id) => !ledger.has(id));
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
  };
  return writes;
}
