// The dev check's BFF client (api.ts), fuel: days, entries, foods, targets, the profile, the importer and the
// steps route (docs/areas/fuel). Every row a write makes is ledgered from the answer's `created` list — never
// read back off a day view — under a kind-prefixed id (core.ts FUEL_VIA): an entry with its day, a food, a
// targets version. A day's flags/note/steps and the profile have no id: `fuel-meta:<run>:<day>` and
// `fuel-profile:<run>` are recorded before the first write that touches them, and cleanup blanks them. The body
// rows likewise: an activity from `created` (`fuel-activity:<day>:<id>`; one whose id the client sends is recorded before the call), a day's check-in and weigh-in
// recorded first (`fuel-body:<run>:<day>`) and emptied at cleanup.
import { AUTH_HEADER, assertDevOrigin, targetOrigin } from '../config';
import { pendingIds } from '../ledger';
import {
  bffError,
  FUEL_VIA,
  fuelActivityId,
  fuelBodyId,
  fuelEntryId,
  fuelFoodId,
  fuelMetaId,
  fuelProfileId,
  fuelRowOf,
  fuelTargetsId,
  type Core,
} from './core';

// The fields the scenario and cleanup read — the server's shapes are packages/shared/src/fuel/types.ts.
export interface DevEntryIngredient {
  id: string;
  foodId: string | null;
  name: string;
  amount: number | null;
  cal: number;
  proteinG: number;
}
export interface DevFoodEntry {
  id: string;
  day: string;
  name: string;
  amountText: string;
  fractionEaten: number;
  cal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  amount?: number | null;
  allergens?: string[] | null;
  ingredients?: DevEntryIngredient[] | null; // a dish's (docs/areas/fuel/recipes.md)
  loggedBy: string;
  deletedAt?: number | null;
}
export interface DevMacros {
  cal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
}
export interface DevFuelDay {
  day: string;
  today: boolean;
  entries: DevFoodEntry[];
  totals: DevMacros;
  target: DevMacros | null;
  remaining: DevMacros | null;
  status: string;
  partial: { flag: boolean | null; auto: boolean; effective: boolean };
  note: string;
  hunger: number | null;
  steps: { count: number | null; target: number | null };
  body?: DevBodyDay; // absent from an older Lambda
}
// The body block (shared bodyTypes.ts): the fields the scenario and cleanup read.
export interface DevWeighIn {
  day: string;
  kg: number;
  context: string;
  deletedAt: number | null;
}
export interface DevActivity {
  id: string;
  day: string;
  kind: string;
  minutes: number;
  neckOk: boolean | null;
  note: string;
  deletedAt: number | null;
}
export interface DevCheckin {
  day: string;
  sleepHours: number | null;
  sleepQuality: number | null;
  energy: number | null;
  neckPain: number | null;
  stomach: string | null;
  mood: number | null;
  note: string;
}
export interface DevBodyDay {
  weighIn: DevWeighIn | null;
  checkin: DevCheckin | null;
  activities: DevActivity[];
}
export interface DevWeightSeries {
  from: string;
  to: string;
  points: { day: string; kg: number; trend: number }[];
  latest: { day: string; kg: number } | null;
  trend: number | null;
  ratePerWeek: number | null;
}
export type DevWeighInWrite = DevFuelWrite & {
  replaced: DevWeighIn | null;
  weights: DevWeightSeries;
};
// One day of listFuelDays (shared FuelDaySummary): status is null with no target.
export interface DevFuelDaySummary {
  day: string;
  status: string | null;
  partial: { flag: boolean | null; auto: boolean; effective: boolean };
}
export interface DevFuelWarning {
  kind: string;
  text: string;
}
export interface DevFuelWrite {
  view: DevFuelDay;
  created: string[];
  warnings: DevFuelWarning[];
}
export interface DevFood {
  id: string;
  name: string;
  brand: string | null;
  isUsual: boolean;
  allergens: string[] | null;
  cal?: number; // a dish's, for one serving
  servingSize?: number | null;
  servingUnit?: string | null;
  components?: { foodId: string; amount: number; unit: string; name?: string }[] | null;
}
export interface DevTargets {
  id: string;
  effectiveFrom: string;
  cal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  steps: number | null;
  fluxDaysPerWeek?: number | null; // absent from a build before the goal
}
// The Body page's summary (shared BodySummary), as far as the scenario reads it.
export interface DevBodySummary {
  from: string;
  to: string;
  weight: DevWeightSeries;
  weighInDue: boolean;
  checkins: {
    day: string;
    energy: number | null;
    sleepHours: number | null;
    neckPain: number | null;
  }[];
  stats: { days: number; energy: number | null; sleepHours: number | null };
  weeks: { weekStart: string; fluxDays: number; activityMinutes: Record<string, number> }[];
  flux: { lastDay: string | null; daysSince: number | null; weekDays: number; goal: number | null };
  neck: { exerciseId: string; target: number | null; points: { day: string; value: number }[] }[];
  patterns: { kind: string; ready: boolean }[];
}
export interface DevNutritionProfile {
  allergens: string[];
  allergenNotes: string;
  dietNotes: string;
  activityNote?: string; // absent from an older Lambda
}
export interface DevFuelImportResult {
  foods: { created: number; updated: number; unchanged: number; deletedEarlier: number };
  entries: { created: number; unchanged: number; deletedEarlier: number };
  days: { written: number; unchanged: number };
  targets: { created: number; unchanged: number };
  created: { foods: string[]; targets: string[]; entries: { day: string; id: string }[] };
  warnings: DevFuelWarning[];
}
// A zero-padded YYYY-MM-DD that names a real date (2026-13-40 and 2026-02-30 don't) — shared's isDayKey, which
// scripts can't import statically.
export function isCalendarDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T12:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

export const BLANK_FUEL_PROFILE = {
  allergens: [],
  allergenNotes: '',
  dietNotes: '',
  activityNote: '',
} as const;
// Every check-in field cleared: the row stays, all null, and reads as none.
export const BLANK_CHECKIN = {
  sleepHours: null,
  sleepQuality: null,
  energy: null,
  neckPain: null,
  stomach: null,
  mood: null,
  note: null,
} as const;
export const BLANK_FUEL_DAY = { partial: null, note: '', hunger: null, steps: null } as const;

// The ledger ids one answer's `created` names — the recorder (UI) and the API/MCP wrappers share these.
export const ledgerIdsOfWrite = (r: { view: { day: string }; created: string[] }): string[] =>
  r.created.map((id) => fuelEntryId(r.view.day, id));
// A body write's `created` names activities.
export const ledgerIdsOfActivity = (r: { view: { day: string }; created: string[] }): string[] =>
  r.created.map((id) => fuelActivityId(r.view.day, id));
export const ledgerIdsOfImport = (r: Pick<DevFuelImportResult, 'created'>): string[] => [
  ...r.created.foods.map(fuelFoodId),
  ...r.created.targets.map(fuelTargetsId),
  ...r.created.entries.map((e) => fuelEntryId(e.day, e.id)),
];

export function fuelReads(c: Core) {
  const { call } = c;
  const reads = {
    getFuelDay: (day: string) => call<DevFuelDay>('getFuelDay', [{ day }]),
    listFuelDays: (from: string, to: string) =>
      call<DevFuelDaySummary[]>('listFuelDays', [{ from, to }]),
    searchFoods: (query: string, limit?: number) =>
      call<DevFood[]>('searchFoods', [{ query, ...(limit ? { limit } : {}) }]),
    listUsuals: () => call<DevFood[]>('listUsuals', []),
    getNutritionTargets: () =>
      call<{ live: DevTargets | null; versions: DevTargets[] }>('getNutritionTargets', []),
    getNutritionProfile: () => call<DevNutritionProfile>('getNutritionProfile', []),
    listWeights: (from: string, to: string) => call<DevWeightSeries>('listWeights', [{ from, to }]),
    getBodySummary: (input: { days?: number; to?: string } = {}) =>
      call<DevBodySummary>('getBodySummary', [input]),
  };
  return reads;
}

export function fuelWrites(c: Core) {
  const { fetch, token, ledger, run, backoff, call, assertLedger } = c;
  // Skipped only while the id is pending: an import names its own ids, so one a run deleted can be made again.
  const recordOnce = (id: string, title: string) => {
    if (!pendingIds(ledger.read()).includes(id))
      ledger.append({ run, op: 'created', id, via: FUEL_VIA.api, title });
  };
  // An intent, the call, then the ids its answer names; a 4xx (refused before any write) resolves the intent, a
  // 5xx leaves it open — a possible leak the report names.
  async function making<T>(title: string, send: () => Promise<T>, ids: (r: T) => string[]) {
    ledger.append({ run, op: 'intent', via: FUEL_VIA.api, title });
    let r: T;
    try {
      r = await send();
    } catch (err) {
      if (/HTTP 4\d\d/.test(String(err)))
        ledger.append({ run, op: 'refused', via: FUEL_VIA.api, title });
      throw err;
    }
    const pending = pendingIds(ledger.read());
    const made = ids(r).filter((id) => !pending.includes(id));
    for (const id of made) ledger.append({ run, op: 'created', id, via: FUEL_VIA.api, title });
    if (!made.length) ledger.append({ run, op: 'refused', via: FUEL_VIA.api, title }); // nothing new to clean
    return r;
  }

  const writes = {
    logFood: (input: { day: string; items: Record<string, unknown>[] }) =>
      making(
        `fuel log ${input.day}`,
        () => call<DevFuelWrite>('logFood', [input]),
        ledgerIdsOfWrite,
      ),
    updateFoodEntry: async (ledgerId: string, patch: Record<string, unknown>) => {
      assertLedger(ledgerId, 'fuelEntry');
      const { day, id } = fuelRowOf(ledgerId);
      return call<DevFuelWrite>('updateFoodEntry', [day, id, patch]);
    },
    deleteFoodEntry: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelEntry');
      const { day, id } = fuelRowOf(ledgerId);
      return call<DevFuelWrite>('deleteFoodEntry', [day, id]);
    },
    upsertFood: (input: Record<string, unknown> & { name: string }) => {
      if ('id' in input) throw new Error('upsertFood here only makes foods; an edit names no id');
      return making(
        `fuel food`,
        () =>
          call<{ food: DevFood; created: boolean; warnings: DevFuelWarning[] }>('upsertFood', [
            input,
          ]),
        (r) => (r.created ? [fuelFoodId(r.food.id)] : []),
      );
    },
    deleteFood: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelFood');
      await call<null>('deleteFood', [fuelRowOf(ledgerId).id]);
    },
    setNutritionTargets: (input: Record<string, unknown> & { effectiveFrom: string }) =>
      making(
        `fuel targets ${input.effectiveFrom}`,
        () =>
          call<{ targets: DevTargets; created: boolean }>('setNutritionTargets', [
            { ...input, id: undefined },
          ]),
        (r) => (r.created ? [fuelTargetsId(r.targets.id)] : []),
      ),
    deleteNutritionTargets: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelTargets');
      await call<null>('deleteNutritionTargets', [fuelRowOf(ledgerId).id]);
    },
    // A day's flags, note or steps — recorded first (the browser's own writes too: a step calls this before the
    // click), cleared by clearFuelDay.
    recordFuelDay: (day: string) => recordOnce(fuelMetaId(run, day), `fuel day ${day}`),
    setFoodDay: async (day: string, patch: Record<string, unknown>) => {
      writes.recordFuelDay(day);
      return call<DevFuelWrite>('setFoodDay', [day, patch]);
    },
    clearFuelDay: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelMeta');
      await call<DevFuelWrite>('setFoodDay', [fuelRowOf(ledgerId).day, BLANK_FUEL_DAY]);
    },
    recordFuelProfile: () => recordOnce(fuelProfileId(run), 'fuel profile'),
    setNutritionProfile: async (input: Record<string, unknown>) => {
      writes.recordFuelProfile();
      return call<DevNutritionProfile>('setNutritionProfile', [input]);
    },
    blankFuelProfile: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelProfile');
      await call<DevNutritionProfile>('setNutritionProfile', [BLANK_FUEL_PROFILE]);
    },
    // The body rows (docs/areas/fuel/body.md). A day's check-in and weigh-in are recorded first and emptied at
    // cleanup; an activity is ledgered from the answer's `created`, or before the call when the client sends its id. Every write names its day: an omitted one is
    // the server's today, which the recorded id couldn't name.
    recordFuelBody: (day: string): string => {
      const id = fuelBodyId(run, day);
      recordOnce(id, `fuel body ${day}`);
      return id;
    },
    setCheckin: async (day: string, patch: Record<string, unknown>) => {
      writes.recordFuelBody(day);
      return call<DevFuelWrite>('setCheckin', [day, patch]);
    },
    setWeighIn: async (day: string, input: Record<string, unknown> | null) => {
      writes.recordFuelBody(day);
      return call<DevWeighInWrite>('setWeighIn', [day, input]);
    },
    clearFuelBody: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelBody');
      const { day } = fuelRowOf(ledgerId);
      await call<DevFuelWrite>('setCheckin', [day, BLANK_CHECKIN]);
      await call<DevWeighInWrite>('setWeighIn', [day, null]);
    },
    // A client id is known before the call: recorded first, so a lost answer never leaves the row unledgered
    // (a refused call's id then reads as gone at cleanup). Without one, the answer's `created` names it.
    logActivity: async (input: Record<string, unknown> & { day: string }) => {
      if (typeof input.id !== 'string')
        return making(
          `fuel activity ${input.day}`,
          () => call<DevFuelWrite>('logActivity', [input]),
          ledgerIdsOfActivity,
        );
      recordOnce(fuelActivityId(input.day, input.id), `fuel activity ${input.day}`);
      return call<DevFuelWrite>('logActivity', [input]);
    },
    updateActivity: async (ledgerId: string, patch: Record<string, unknown>) => {
      assertLedger(ledgerId, 'fuelActivity');
      const { day, id } = fuelRowOf(ledgerId);
      return call<DevFuelWrite>('updateActivity', [day, id, patch]);
    },
    deleteActivity: async (ledgerId: string) => {
      assertLedger(ledgerId, 'fuelActivity');
      const { day, id } = fuelRowOf(ledgerId);
      return call<DevFuelWrite>('deleteActivity', [day, id]);
    },
    // One chunk; a dry run writes nothing and records nothing. Every day a chunk's days or entries touch is
    // recorded first: a seed sets day flags and notes, which have no id.
    importFuel: async (chunk: Record<string, unknown> & { dryRun?: boolean }) => {
      if (chunk.dryRun) return call<DevFuelImportResult>('importFuel', [chunk]);
      const days = new Set<string>([
        ...((chunk.days as { day: string }[] | undefined) ?? [])
          .map((d) => d.day)
          .filter((d) => typeof d === 'string' && isCalendarDay(d)),
      ]);
      for (const d of days) writes.recordFuelDay(d);
      if (chunk.profile) writes.recordFuelProfile();
      return making(
        'fuel import',
        () => call<DevFuelImportResult>('importFuel', [chunk]),
        ledgerIdsOfImport,
      );
    },
    // The steps Shortcut's route, raw (docs/areas/fuel/steps-shortcut.md): POST /api/steps with `bearer` — a
    // health token, 'jwt' for the test user's session (refused), or none — and `body` as JSON (a string goes as
    // sent). A real day the body names is recorded first, since a post that lands raises its steps (cleared by
    // clearFuelDay); a date that isn't a calendar day is refused before any write, and a ledgered one could never
    // be read back at cleanup.
    async stepsRaw(
      bearer: string | null,
      body: string | object,
      opts: { method?: 'POST' | 'GET' } = {},
    ): Promise<{ status: number; body: unknown }> {
      const url = `${targetOrigin()}/api/steps`;
      assertDevOrigin(url);
      const date = typeof body === 'object' ? (body as { date?: unknown }).date : undefined;
      if (typeof date === 'string' && isCalendarDay(date)) writes.recordFuelDay(date);
      const method = opts.method ?? 'POST';
      const send = () => {
        const headers: Record<string, string> = {};
        if (method !== 'GET') headers['content-type'] = 'application/json';
        if (bearer !== null) headers[AUTH_HEADER] = `Bearer ${bearer === 'jwt' ? token() : bearer}`;
        return fetch(url, {
          method,
          headers,
          ...(method === 'GET'
            ? {}
            : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
          redirect: 'error',
        });
      };
      const { status, text } = await backoff(send, (s, t) => s === 429 && !bffError(t));
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text.slice(0, 200);
      }
      return { status, body: parsed };
    },
  };
  return writes;
}
