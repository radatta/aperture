// The Fuel engine: every Fuel method's rules, once, for the stub and the Lambda. Each side supplies only a
// FuelStore (in memory, or DynamoDB with conditional writes through the handler's `writes` object), so the
// two can't drift: the contract suite (./contract.ts) runs the same cases on both.
import { addDays, daysBetween, isDayKey } from '../dates';
import { isUlid } from '../ulid';
import {
  dayTotals,
  entryDay,
  macroSplitOf,
  mealOf,
  partialOf,
  remainingOf,
  rollingStats,
  statusOf,
  floorOf,
  summarizeDay,
  targetsOn,
} from './calc';
import {
  allergenFacts,
  allergenWarnings,
  MACRO_WORDS,
  checkDay,
  checkEatenAt,
  checkEnum,
  checkFoodInput,
  checkLogItem,
  checkSteps,
  checkTags,
  foldTag,
  checkTargetsInput,
  fmtAmount,
  foodKey,
  listUsualFoods,
  normText,
  resolveFood,
  resolveFoods,
  scaleFood,
  searchFoodList,
} from './foods';
import type { AllergenFacts } from './foods';
import { matchFood, parseFoodText } from './parse';
import type { FluxSet } from '../types';
import { BodyEngine, liveBody } from './bodyEngine';
import type { BodyRange, BodyRows, BodyStore } from './bodyEngine';
import type {
  ActivityInput,
  ActivityPatch,
  BodyExport,
  BodySummary,
  BodyWriteResult,
  CheckinPatch,
  WeighInInput,
  WeighInWriteResult,
  WeightSeries,
} from './bodyTypes';
import type {
  Food,
  FoodDay,
  FoodDayPatch,
  FoodEntry,
  FoodEntryPatch,
  FoodInput,
  FoodSearch,
  FuelDaySummary,
  FuelDayView,
  FuelImportChunk,
  FuelImportResult,
  FuelWarning,
  FuelWriteResult,
  LogFoodInput,
  NutritionProfile,
  NutritionTargets,
  ParseFoodResult,
  ProfileInput,
  PostedSteps,
  StepsDay,
  TargetsInput,
} from './types';
import { FUEL_LIMITS, FuelInputError } from './types';

export interface FuelDayRows {
  day: string;
  entries: FoodEntry[]; // tombstones included
  meta: FoodDay | null;
  steps: StepsDay | null;
}

// Storage. Reads are strongly consistent where the engine decides from them (an import's dedupe, a CAS).
// Every `replace*` is a compare-and-set on the row's `updatedAt` (null = the row must not exist) and answers
// whether it won; the engine re-reads and retries a lost one.
// The body rows (bodyEngine.ts) share the day collection, so one store holds both.
export interface FuelStore extends BodyStore {
  // `consistent`: a strongly consistent read — every read in a write request, so a CAS retry and the view a
  // write answers both see the write.
  dayRows(day: string, consistent?: boolean): Promise<FuelDayRows>;
  // A day's food and body rows from one read of the day collection (the day view).
  dayWithBody(day: string, consistent?: boolean): Promise<{ rows: FuelDayRows; body: BodyRows }>;
  rangeRows(from: string, to: string, consistent?: boolean): Promise<FuelDayRows[]>; // only days with a row
  // A range's food and body rows from one read (the body summary).
  rangeWithBody(
    from: string,
    to: string,
    consistent?: boolean,
  ): Promise<{ rows: FuelDayRows[]; body: BodyRange }>;
  foods(consistent?: boolean): Promise<Food[]>; // tombstones included
  targets(consistent?: boolean): Promise<NutritionTargets[]>; // tombstones included
  profile(consistent?: boolean): Promise<NutritionProfile | null>;
  // The latest day at or before `onOrBefore`, back to `earliest`, with a live Flux set; null if none.
  lastFluxDay(onOrBefore: string, earliest: string): Promise<string | null>;
  // The Flux sets on the days from..to, tombstones included: one bounded read (the body summary's join).
  fluxSets(from: string, to: string, consistent?: boolean): Promise<FluxSet[]>;
  putEntryIfAbsent(e: FoodEntry): Promise<boolean>;
  replaceEntry(e: FoodEntry, expectedUpdatedAt: number): Promise<boolean>;
  replaceMeta(day: string, next: FoodDay, expectedUpdatedAt: number | null): Promise<boolean>;
  // max(existing, steps); answers the stored row.
  raiseSteps(day: string, steps: number, now: number): Promise<PostedSteps>;
  setSteps(day: string, steps: number | null, now: number): Promise<void>;
  replaceFood(f: Food, expectedUpdatedAt: number | null): Promise<boolean>;
  putTargetsIfAbsent(t: NutritionTargets): Promise<boolean>;
  replaceTargets(t: NutritionTargets, expectedUpdatedAt: number): Promise<boolean>;
  putProfile(p: NutritionProfile): Promise<void>;
  all(): Promise<FoodExport & BodyExport>; // one read of the day collection; body tombstones included
}

// The food rows as the store holds them; the export adds the body rows (FuelExport).
export interface FoodExport {
  foods: Food[];
  foodEntries: FoodEntry[];
  foodDays: FoodDay[];
  stepsDays: StepsDay[];
  nutritionTargets: NutritionTargets[];
  nutritionProfile: NutritionProfile | null;
}
export interface FuelExport extends FoodExport, BodyExport {}

export interface FuelContext {
  now(): number;
  newId(): string;
  userId: string;
  timeZone: string;
  dayStartHour(): Promise<number>;
}

export const EMPTY_PROFILE: NutritionProfile = {
  heightCm: null,
  birthYear: null,
  sex: null,
  allergens: [],
  allergenNotes: '',
  dietNotes: '',
  activityNote: '',
  updatedAt: 0,
};

// Every key a FoodInput may carry: an update writes only these (never id, userId, timestamps).
export const FOOD_INPUT_KEYS = [
  'name',
  'brand',
  'kind',
  'basis',
  'servingLabel',
  'servingSize',
  'servingUnit',
  'cal',
  'proteinG',
  'fatG',
  'carbsG',
  'sugarG',
  'fiberG',
  'sodiumMg',
  'allergens',
  'source',
  'sourceUrl',
  'asOf',
  'confidence',
  'place',
  'notes',
  'isUsual',
  'usualOrder',
  'defaultAmount',
  'archived',
  'components',
] as const satisfies readonly (keyof FoodInput)[];

// A food back as the input that would write it (the Settings editor, a re-save). A combo's allergens are read from
// its components, so they are left out: sent back, they would stick as its own.
export function foodInputOf(f: Food): FoodInput & { id: string } {
  const out: Record<string, unknown> = { id: f.id };
  for (const k of FOOD_INPUT_KEYS) if (k !== 'allergens' || !f.components?.length) out[k] = f[k];
  return out as unknown as FoodInput & { id: string };
}

const FLUX_LOOKBACK_DAYS = 60;
const DUP_WINDOW_MS = 120_000;
const CAS_TRIES = 4;
const live = <T extends { deletedAt: number | null }>(xs: readonly T[]): T[] =>
  xs.filter((x) => x.deletedAt == null);
const bySeq = (a: FoodEntry, b: FoodEntry) =>
  a.seq - b.seq || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

async function cas(attempt: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < CAS_TRIES; i++) if (await attempt()) return;
  throw new Error(`${what} changed under this write — try again`);
}

// A new library row from its input: the defaults every client agrees on (the engine's create path, and the
// stub's dev seed).
export function newFoodRow(
  input: FoodInput,
  base: { id: string; userId: string; now: number },
): Food {
  const combo = !!input.components?.length;
  return {
    id: base.id,
    userId: base.userId,
    createdAt: base.now,
    updatedAt: base.now,
    deletedAt: null,
    name: input.name.trim(),
    brand: input.brand?.trim() || null,
    kind: input.kind ?? (combo ? 'combo' : null),
    basis: combo ? 'per_serving' : input.basis,
    servingLabel: input.servingLabel ?? null,
    servingSize: input.servingSize ?? null,
    servingUnit: input.servingUnit ?? null,
    cal: input.cal,
    proteinG: input.proteinG,
    fatG: input.fatG,
    carbsG: input.carbsG,
    sugarG: input.sugarG ?? null,
    fiberG: input.fiberG ?? null,
    sodiumMg: input.sodiumMg ?? null,
    allergens: input.allergens ?? null, // left out = not published, never "none"
    source: input.source ?? 'estimate',
    sourceUrl: input.sourceUrl ?? null,
    asOf: input.asOf ?? null,
    confidence: input.confidence ?? 'medium',
    place: input.place ?? null,
    notes: input.notes ?? '',
    isUsual: input.isUsual ?? false,
    usualOrder: input.usualOrder ?? 0,
    defaultAmount: input.defaultAmount ?? null,
    archived: input.archived ?? false,
    components: combo ? input.components! : null,
  };
}

// An import chunk's library and profile, read once and kept current; stale after a lost compare-and-set.
interface FoodCache {
  foods: Food[];
  profile: NutritionProfile;
  stale: boolean;
}
type WriteFoodOut = {
  food: Food | null; // null only when deletedEarlier
  created: boolean;
  changed: boolean;
  deletedEarlier: boolean;
  keptAllergens?: boolean; // an import's unknown left the tags the food had
  warnings: FuelWarning[];
};

// A targets input checked against the version live on its start day; `same` when setting it would write nothing.
function planTargets(all: NutritionTargets[], input: TargetsInput) {
  const cur = targetsOn(all, input.effectiveFrom ?? '');
  const m = checkTargetsInput(input, cur);
  const steps = input.steps !== undefined ? input.steps : (cur?.steps ?? null);
  const goal =
    input.fluxDaysPerWeek !== undefined ? input.fluxDaysPerWeek : (cur?.fluxDaysPerWeek ?? null);
  // Checked on the merged numbers: a carried minimum above a lowered target is refused, never clamped.
  const floor = input.calFloor !== undefined ? input.calFloor : (cur?.calFloor ?? null);
  if (floor !== null && floor > m.cal)
    throw new Error(
      `The minimum (${floor.toLocaleString('en-US')}) is above the calorie target (${m.cal.toLocaleString('en-US')}): lower it or turn it off`,
    );
  const same =
    !!cur &&
    cur.effectiveFrom === input.effectiveFrom &&
    cur.cal === m.cal &&
    cur.proteinG === m.proteinG &&
    cur.fatG === m.fatG &&
    cur.carbsG === m.carbsG &&
    cur.steps === steps &&
    cur.fluxDaysPerWeek === goal &&
    cur.calFloor === floor;
  return { cur, m, steps, goal, floor, same };
}

// A targets row written before the Flux goal or the minimum existed reads it as null.
const normTargets = (t: NutritionTargets): NutritionTargets => ({
  ...t,
  fluxDaysPerWeek: t.fluxDaysPerWeek ?? null,
  calFloor: t.calFloor ?? null,
});

// A meta row with something in it; a cleared one (all empty) reads as none.
const metaSet = (m: FoodDay | null): boolean =>
  !!m && (m.partial !== null || !!m.note || m.hunger !== null);

// The days with food, a meta or steps, summarised against the targets: listFuelDays with `today`, the body
// summary without (summarizeDay).
const summarizeRows = (
  rows: FuelDayRows[],
  targets: NutritionTargets[],
  today: string | null = null,
): FuelDaySummary[] =>
  rows
    .filter((r) => live(r.entries).length || metaSet(r.meta) || r.steps?.steps != null)
    .map((r) => summarizeDay(r.day, r.entries, r.meta, targets, r.steps?.steps ?? null, today))
    .sort((a, b) => a.day.localeCompare(b.day));

export class FuelEngine {
  // Set by the first write: from then on every read is strongly consistent (FuelStore).
  private strong = false;
  // The body methods' rules (body.md), sharing this engine's store, clock and strong-read flag.
  private readonly body: BodyEngine<FuelDayView>;

  constructor(
    private readonly store: FuelStore,
    private readonly ctx: FuelContext,
  ) {
    this.body = new BodyEngine<FuelDayView>({
      store,
      now: ctx.now,
      newId: ctx.newId,
      userId: ctx.userId,
      timeZone: ctx.timeZone,
      dayStartHour: ctx.dayStartHour,
      strong: () => this.strong,
      wrote: () => {
        this.strong = true;
      },
      view: (day) => this.getFuelDay({ day }),
      activityNote: async () => (await this.getNutritionProfile()).activityNote,
      range: async (from, to) => {
        const [r, targets] = await Promise.all([
          store.rangeWithBody(from, to, this.strong),
          this.targets(),
        ]);
        return {
          body: r.body,
          days: summarizeRows(r.rows, targets),
          goal: targetsOn(targets, to)?.fluxDaysPerWeek ?? null,
        };
      },
      fluxSets: (from, to) => store.fluxSets(from, to, this.strong),
    });
  }

  private async targets(): Promise<NutritionTargets[]> {
    return (await this.store.targets(this.strong)).map(normTargets);
  }

  private async today(): Promise<string> {
    return entryDay(this.ctx.now(), this.ctx.timeZone, await this.ctx.dayStartHour());
  }

  // Combos filled in, and each food's allergen facts from its stored row.
  private async libraryAndProfile(): Promise<{
    foods: Food[];
    factsOf: (f: Food) => AllergenFacts;
    profile: NutritionProfile;
  }> {
    const [foods, profile] = await Promise.all([
      this.store.foods(this.strong),
      this.store.profile(this.strong),
    ]);
    const stored = new Map(live(foods).map((f) => [f.id, f]));
    return {
      foods: resolveFoods([...stored.values()]),
      factsOf: (f) => allergenFacts(stored.get(f.id) ?? f, stored),
      profile: profile ?? EMPTY_PROFILE,
    };
  }

  // --- reads ---------------------------------------------------------------

  async getFuelDay(input: { day?: string; stats?: boolean } = {}): Promise<FuelDayView> {
    const today = await this.today();
    const day = input.day ?? today;
    checkDay(day);
    const [{ rows, body }, targets] = await Promise.all([
      this.store.dayWithBody(day, this.strong),
      this.targets(),
    ]);
    return this.compose(rows, body, targets, today, !!input.stats);
  }

  private async compose(
    rows: FuelDayRows,
    body: BodyRows,
    targets: NutritionTargets[],
    today: string,
    withStats: boolean,
  ): Promise<FuelDayView> {
    const { day } = rows;
    const entries = live(rows.entries).sort(bySeq);
    const totals = dayTotals(entries);
    const t = targetsOn(targets, day);
    const partial = partialOf(rows.meta?.partial ?? null, totals.cal);
    const target = t ? { cal: t.cal, proteinG: t.proteinG, fatG: t.fatG, carbsG: t.carbsG } : null;
    const isToday = day === today;
    let lastFluxDay: string | null = null;
    if (isToday) lastFluxDay = await this.store.lastFluxDay(day, addDays(day, -FLUX_LOOKBACK_DAYS));
    let stats: FuelDayView['stats'] = null;
    if (withStats) {
      const end = isToday ? addDays(day, -1) : day;
      const range = await this.store.rangeRows(addDays(end, -29), end, this.strong);
      const sums = range.map((r) =>
        summarizeDay(r.day, r.entries, r.meta, targets, r.steps?.steps ?? null, today),
      );
      stats = { d7: rollingStats(sums, 7, end), d30: rollingStats(sums, 30, end) };
    }
    return {
      day,
      today: isToday,
      entries,
      totals,
      target: t ? { ...target!, steps: t.steps, effectiveFrom: t.effectiveFrom } : null,
      status: statusOf(totals.cal, t?.cal ?? null, partial.effective, floorOf(t, day, today)),
      partial,
      remaining: target ? remainingOf(target, totals) : null,
      split: macroSplitOf(totals),
      note: rows.meta?.note ?? '',
      hunger: rows.meta?.hunger ?? null,
      steps: {
        count: rows.steps?.steps ?? null,
        target: t?.steps ?? null,
        updatedAt: rows.steps?.steps != null ? rows.steps.updatedAt : null,
      },
      lastFluxDay,
      daysSinceFlux: lastFluxDay ? daysBetween(lastFluxDay, day) : null,
      stats,
      body: this.body.dayView(body),
    };
  }

  async listFuelDays(range: { from: string; to: string }): Promise<FuelDaySummary[]> {
    checkDay(range.from);
    checkDay(range.to);
    if (range.from > range.to) throw new Error('from is after to');
    if (daysBetween(range.from, range.to) + 1 > FUEL_LIMITS.rangeDays)
      throw new Error(`At most ${FUEL_LIMITS.rangeDays} days per call`);
    const [rows, targets, today] = await Promise.all([
      this.store.rangeRows(range.from, range.to, this.strong),
      this.targets(),
      this.today(),
    ]);
    return summarizeRows(rows, targets, today);
  }

  async searchFoods(q: FoodSearch = {}): Promise<Food[]> {
    return searchFoodList(resolveFoods(live(await this.store.foods(this.strong))), q);
  }

  async listUsuals(): Promise<Food[]> {
    return listUsualFoods(resolveFoods(live(await this.store.foods(this.strong))));
  }

  async parseFood(text: string): Promise<ParseFoodResult> {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Nothing to parse');
    const { foods, factsOf, profile } = await this.libraryAndProfile();
    return parseFoodText(text, foods, profile.allergens, factsOf);
  }

  async getNutritionTargets(
    day?: string,
  ): Promise<{ live: NutritionTargets | null; versions: NutritionTargets[] }> {
    const d = day ?? (await this.today());
    checkDay(d);
    const all = await this.targets();
    return {
      live: targetsOn(all, d),
      versions: live(all).sort(
        (a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.id.localeCompare(b.id),
      ),
    };
  }

  async getNutritionProfile(): Promise<NutritionProfile> {
    return (await this.store.profile(this.strong)) ?? EMPTY_PROFILE;
  }

  async exportAll(): Promise<FuelExport> {
    const x = await this.store.all();
    return {
      ...liveBody(x),
      foods: live(x.foods),
      foodEntries: live(x.foodEntries),
      foodDays: x.foodDays.filter(metaSet),
      stepsDays: x.stepsDays.filter((s) => s.steps !== null),
      nutritionTargets: live(x.nutritionTargets).map(normTargets),
      nutritionProfile: x.nutritionProfile,
    };
  }

  // --- body (bodyEngine.ts holds the rules) ------------------------------------

  setCheckin(day: string | null | undefined, patch: CheckinPatch): Promise<BodyWriteResult> {
    return this.body.setCheckin(day, patch);
  }
  setWeighIn(
    day: string | null | undefined,
    input: WeighInInput | null,
  ): Promise<WeighInWriteResult> {
    return this.body.setWeighIn(day, input);
  }
  listWeights(range: { from: string; to: string }): Promise<WeightSeries> {
    return this.body.listWeights(range);
  }
  logActivity(input: ActivityInput): Promise<BodyWriteResult> {
    return this.body.logActivity(input);
  }
  updateActivity(day: string, id: string, patch: ActivityPatch): Promise<BodyWriteResult> {
    return this.body.updateActivity(day, id, patch);
  }
  deleteActivity(day: string, id: string): Promise<BodyWriteResult> {
    return this.body.deleteActivity(day, id);
  }
  getBodySummary(input?: { days?: unknown; to?: unknown }): Promise<BodySummary> {
    return this.body.getBodySummary(input);
  }

  // --- entry writes --------------------------------------------------------

  private async result(
    day: string,
    created: string[],
    warnings: FuelWarning[],
  ): Promise<FuelWriteResult> {
    return { view: await this.getFuelDay({ day }), created, warnings };
  }

  async logFood(input: LogFoodInput): Promise<FuelWriteResult> {
    this.strong = true;
    const items = input?.items;
    if (!Array.isArray(items) || items.length === 0) throw new Error('Give at least one item');
    if (items.length > FUEL_LIMITS.itemsPerLog)
      throw new Error(`At most ${FUEL_LIMITS.itemsPerLog} items per call`);
    checkEnum('loggedBy', input.loggedBy);
    const now = this.ctx.now();
    // Before the day is derived: an eatenAt in seconds would otherwise file the food on a 1970 day.
    for (const it of items) checkEatenAt(it?.eatenAt, now);
    const dsh = await this.ctx.dayStartHour();
    const first = items[0]!.eatenAt;
    const day =
      input.day ?? (first != null ? entryDay(first, this.ctx.timeZone, dsh) : await this.today());
    checkDay(day);
    const loggedBy = input.loggedBy ?? 'app';
    const { foods, factsOf, profile } = await this.libraryAndProfile();
    const byId = new Map(foods.map((f) => [f.id, f]));
    const rows = await this.store.dayRows(day, this.strong);
    const existing = live(rows.entries);
    if (existing.length + items.length > FUEL_LIMITS.entriesPerDay)
      throw new Error(`At most ${FUEL_LIMITS.entriesPerDay} entries a day`);
    let seq = rows.entries.reduce((m, e) => Math.max(m, e.seq + 1), 0);
    // Validate the whole batch before the first write.
    const planned: FoodEntry[] = [];
    const warnings: FuelWarning[] = [];
    for (const raw of items) {
      const it = { ...raw };
      if (it.id != null && !isUlid(it.id)) throw new Error(`Invalid entry id "${it.id}"`);
      const hasMacros =
        it.cal != null && it.proteinG != null && it.fatG != null && it.carbsG != null;
      let matched = false;
      if (!it.foodId && !hasMacros && it.name) {
        const m = matchFood(
          it.name.replace(/^(?:my\s+)?usual\s+/i, ''),
          foods,
          /^(?:my\s+)?usual\s/i.test(it.name),
        );
        if (m.food && m.confidence !== 'low') {
          it.foodId = m.food.id;
          matched = true;
        }
      }
      checkLogItem(it);
      let food: Food | undefined;
      if (it.foodId) {
        food = byId.get(it.foodId);
        if (!food) throw new Error(`No food ${it.foodId} in the library`);
      }
      let macros = {
        cal: it.cal ?? 0,
        proteinG: it.proteinG ?? 0,
        fatG: it.fatG ?? 0,
        carbsG: it.carbsG ?? 0,
      };
      let amount = it.amount ?? null;
      let unit = it.unit ?? null;
      let scaledLow = false;
      if (food) {
        const s = scaleFood(food, amount, unit);
        macros = s.macros;
        amount = s.amount;
        unit = s.unit;
        scaledLow = s.low; // an assumed amount or a unit read across (ml as g) lowers the entry
        // The raw item was checked before scaling; the scaled numbers get the same cap.
        for (const k of ['cal', 'proteinG', 'fatG', 'carbsG'] as const)
          if (!(macros[k] <= FUEL_LIMITS.macroMax))
            throw new Error(
              `${food.name}: ${MACRO_WORDS[k]} at that amount is over ${FUEL_LIMITS.macroMax}; check the amount`,
            );
      }
      const name = ((!matched && it.name?.trim()) || food?.name || '').slice(0, FUEL_LIMITS.name);
      // An item's own tags are the entry's snapshot, but they never hide a match the library food has.
      const known = food && factsOf(food);
      const tags = it.allergens ?? food?.allergens ?? null;
      const facts = {
        tags: [...(it.allergens ?? []), ...(known?.tags ?? [])],
        unpublished: it.allergens ? false : (known?.unpublished ?? true),
      };
      const entry: FoodEntry = {
        id: it.id ?? this.ctx.newId(),
        userId: this.ctx.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        day,
        eatenAt: it.eatenAt ?? null,
        meal: it.meal ?? (it.eatenAt != null ? mealOf(it.eatenAt, this.ctx.timeZone) : null),
        foodId: food?.id ?? null,
        name,
        amountText: it.amountText ?? (amount != null && unit ? fmtAmount(amount, unit) : ''),
        amount,
        unit,
        fractionEaten: it.fractionEaten ?? 1,
        ...macros,
        source: it.source ?? food?.source ?? 'estimate',
        confidence: it.confidence ?? (scaledLow ? 'low' : food?.confidence) ?? 'medium',
        loggedBy,
        seq: seq++,
        transactionId: null,
        note: it.note ?? '',
        allergens: tags,
      };
      // A retry that re-sends its ids lands on the same rows (add only if new), so only an id new to the day
      // can be a double log; the app always sends ids, so "no id" alone can't be the test.
      if (!rows.entries.some((x) => x.id === entry.id)) {
        const dup = existing.find(
          (e) =>
            normText(e.name) === normText(entry.name) &&
            e.amount === entry.amount &&
            Math.round(e.cal) === Math.round(entry.cal) &&
            now - e.createdAt < DUP_WINDOW_MS,
        );
        if (dup)
          warnings.push({
            kind: 'duplicate',
            id: dup.id,
            name: dup.name,
            text: `${dup.name} was already logged on ${day} moments ago (${dup.id}); delete one if this is a retry`,
          });
      }
      warnings.push(...allergenWarnings(entry.name, facts, profile.allergens, entry.id));
      planned.push(entry);
    }
    const created: string[] = [];
    for (const e of planned) if (await this.store.putEntryIfAbsent(e)) created.push(e.id);
    return this.result(day, created, warnings);
  }

  private async liveEntry(day: string, id: string): Promise<FoodEntry> {
    checkDay(day);
    const e = (await this.store.dayRows(day, this.strong)).entries.find((x) => x.id === id);
    if (!e || e.deletedAt != null) throw new Error(`No entry ${id} on ${day}`);
    return e;
  }

  async updateFoodEntry(day: string, id: string, patch: FoodEntryPatch): Promise<FuelWriteResult> {
    this.strong = true;
    const warnings: FuelWarning[] = [];
    checkEatenAt(patch.eatenAt, this.ctx.now());
    // An edit to any macro is the user's own number: an amount change alongside it doesn't rescale over it.
    const macroPatched = (['cal', 'proteinG', 'fatG', 'carbsG'] as const).some(
      (k) => patch[k] !== undefined,
    );
    await cas(async () => {
      const cur = await this.liveEntry(day, id);
      const next: FoodEntry = { ...cur };
      for (const k of [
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
      ] as const)
        if (patch[k] !== undefined) (next as unknown as Record<string, unknown>)[k] = patch[k];
      if (
        patch.rescale ||
        ((patch.amount !== undefined || patch.unit !== undefined) && cur.foodId && !macroPatched)
      ) {
        const f = cur.foodId
          ? resolveFoods(live(await this.store.foods(this.strong))).find((x) => x.id === cur.foodId)
          : undefined;
        if (f) {
          const s = scaleFood(f, next.amount, next.unit);
          Object.assign(next, s.macros, { amount: s.amount, unit: s.unit });
          // The rescaled numbers carry the scale's confidence, unless the patch names one.
          if (patch.confidence === undefined) next.confidence = s.low ? 'low' : f.confidence;
          if (patch.amountText === undefined && next.amount != null && next.unit)
            next.amountText = fmtAmount(next.amount, next.unit);
        } else if (patch.rescale)
          warnings.push({ kind: 'note', text: 'The library food is gone: the snapshot was kept' });
      }
      // The amount words always follow a new amount. Macros follow it only by the rescale above: a free-text
      // entry, a gone food or a patched macro keeps the numbers the user gave.
      if (
        (patch.amount !== undefined || patch.unit !== undefined) &&
        patch.amountText === undefined
      )
        next.amountText = next.amount != null && next.unit ? fmtAmount(next.amount, next.unit) : '';
      checkLogItem({
        ...next,
        foodId: next.foodId ?? undefined,
        amount: next.amount ?? undefined,
        unit: next.unit ?? undefined,
        eatenAt: next.eatenAt ?? undefined,
        meal: next.meal ?? undefined,
        allergens: next.allergens ?? undefined,
      });
      next.updatedAt = Math.max(this.ctx.now(), cur.updatedAt + 1);
      return this.store.replaceEntry(next, cur.updatedAt);
    }, 'The entry');
    return this.result(day, [], warnings);
  }

  async deleteFoodEntry(day: string, id: string): Promise<FuelWriteResult> {
    this.strong = true;
    checkDay(day);
    await cas(async () => {
      const cur = (await this.store.dayRows(day, this.strong)).entries.find((x) => x.id === id);
      if (!cur || cur.deletedAt != null) return true; // a second delete changes nothing
      const t = Math.max(this.ctx.now(), cur.updatedAt + 1);
      return this.store.replaceEntry({ ...cur, deletedAt: t, updatedAt: t }, cur.updatedAt);
    }, 'The entry');
    return this.result(day, [], []);
  }

  async setFoodDay(day: string, patch: FoodDayPatch): Promise<FuelWriteResult> {
    this.strong = true;
    checkDay(day);
    if (patch.note != null && patch.note.length > FUEL_LIMITS.note)
      throw new Error(`Note over ${FUEL_LIMITS.note} characters`);
    if (
      patch.hunger != null &&
      !(Number.isInteger(patch.hunger) && patch.hunger >= 1 && patch.hunger <= 5)
    )
      throw new Error('hunger must be 1 to 5');
    if (patch.partial !== undefined && patch.partial !== null && typeof patch.partial !== 'boolean')
      throw new Error('partial must be true, false or null');
    const steps =
      patch.steps === undefined || patch.steps === null ? patch.steps : checkSteps(patch.steps);
    if (patch.partial !== undefined || patch.note !== undefined || patch.hunger !== undefined)
      await cas(async () => {
        const cur = (await this.store.dayRows(day, this.strong)).meta;
        const next: FoodDay = {
          day,
          partial: patch.partial !== undefined ? patch.partial : (cur?.partial ?? null),
          note: patch.note !== undefined ? patch.note.trim() : (cur?.note ?? ''),
          hunger: patch.hunger !== undefined ? patch.hunger : (cur?.hunger ?? null),
          updatedAt: Math.max(this.ctx.now(), (cur?.updatedAt ?? 0) + 1),
        };
        const empty = next.partial === null && !next.note && next.hunger === null;
        if (!cur && empty) return true;
        if (
          cur &&
          cur.partial === next.partial &&
          cur.note === next.note &&
          cur.hunger === next.hunger
        )
          return true;
        return this.store.replaceMeta(day, next, cur?.updatedAt ?? null);
      }, 'The day');
    if (steps !== undefined) {
      // Clearing a day that has no count writes nothing (as the meta path does).
      const had =
        steps !== null || (await this.store.dayRows(day, this.strong)).steps?.steps != null;
      if (had) await this.store.setSteps(day, steps, this.ctx.now());
    }
    return this.result(day, [], []);
  }

  // The Shortcut's post: a day's total only grows, so a retried or late post never lowers it. What the post
  // says is checked first (FuelInputError), then `admit` runs (the route's per-token count), then the write:
  // a refused post is never counted.
  async recordSteps(
    day: unknown,
    steps: unknown,
    admit: () => Promise<void> = async () => {},
  ): Promise<PostedSteps> {
    this.strong = true;
    if (typeof day !== 'string' || !isDayKey(day))
      throw new FuelInputError('date must be YYYY-MM-DD');
    let n: number;
    try {
      n = checkSteps(steps);
    } catch (err) {
      throw new FuelInputError(err instanceof Error ? err.message : 'bad steps');
    }
    const today = await this.today();
    const cal = entryDay(this.ctx.now(), this.ctx.timeZone, 0);
    if (day < addDays(today, -7) || day > addDays(cal, 1))
      throw new FuelInputError('date must be within the last week');
    await admit();
    return this.store.raiseSteps(day, n, this.ctx.now());
  }

  // --- foods ---------------------------------------------------------------

  async upsertFood(
    input: FoodInput,
  ): Promise<{ food: Food; created: boolean; warnings: FuelWarning[] }> {
    this.strong = true;
    checkFoodInput(input);
    const r = await this.writeFood(input, false);
    return { food: r.food!, created: r.created, warnings: r.warnings };
  }

  // `cache` (an import chunk's) holds the library and profile read once for the whole chunk; a lost write
  // marks it stale and the retry re-reads the library.
  private async writeFood(
    input: FoodInput,
    fromImport: boolean,
    dryRun = false,
    cache?: FoodCache,
  ): Promise<WriteFoodOut> {
    let out!: WriteFoodOut;
    await cas(async () => {
      if (cache?.stale) {
        cache.foods = await this.store.foods(this.strong);
        cache.stale = false;
      }
      const all = cache ? cache.foods : await this.store.foods(this.strong);
      const liveFoods = live(all);
      const key = foodKey(input.name, input.brand ?? null);
      const cur = input.id
        ? all.find((f) => f.id === input.id)
        : liveFoods.find((f) => foodKey(f.name, f.brand) === key);
      if (input.id && (!cur || cur.deletedAt != null))
        throw new Error(`No food ${input.id} in the library`);
      // An import never brings back a food the user deleted.
      if (
        !cur &&
        fromImport &&
        all.some((f) => f.deletedAt != null && foodKey(f.name, f.brand) === key)
      ) {
        out = { food: null, created: false, changed: false, deletedEarlier: true, warnings: [] };
        return true;
      }
      if (input.components?.length) {
        if (input.components.some((c) => c.foodId === cur?.id))
          throw new Error('A combo cannot contain itself');
        for (const c of input.components) {
          const f = liveFoods.find((x) => x.id === c.foodId);
          if (!f) throw new Error(`No food ${c.foodId} for the combo`);
          if (f.components?.length) throw new Error('A combo component cannot be a combo');
        }
      }
      const now = this.ctx.now();
      const byId = new Map(liveFoods.map((f) => [f.id, f]));
      const profile = cache
        ? cache.profile
        : ((await this.store.profile(this.strong)) ?? EMPTY_PROFILE);
      const write = async (f: Food, expected: number | null) => {
        if (dryRun) {
          if (cache) cache.foods = [...cache.foods.filter((x) => x.id !== f.id), f];
          return true;
        }
        const ok = await this.store.replaceFood(f, expected);
        if (cache) {
          if (ok) cache.foods = [...cache.foods.filter((x) => x.id !== f.id), f];
          else cache.stale = true;
        }
        return ok;
      };
      if (!cur) {
        if (liveFoods.length >= FUEL_LIMITS.foods)
          throw new Error(`The library holds at most ${FUEL_LIMITS.foods} foods`);
        // What an import's file doesn't say about a new food: where it came from, and how sure it is.
        const row = fromImport
          ? { ...input, source: input.source ?? 'import', confidence: input.confidence ?? 'low' }
          : input;
        const food = newFoodRow(row, { id: this.ctx.newId(), userId: this.ctx.userId, now });
        out = {
          food: resolveFood(food, byId),
          created: true,
          changed: true,
          deletedEarlier: false,
          warnings: allergenWarnings(
            food.name,
            allergenFacts(food, byId),
            profile.allergens,
            food.id,
          ),
        };
        return write(food, null);
      }
      // An update writes only the fields the input carries; an import never moves the usual flags.
      const carried: Partial<Food> = {};
      const PROTECTED = new Set(['isUsual', 'usualOrder', 'defaultAmount', 'archived']);
      for (const k of FOOD_INPUT_KEYS)
        if (input[k] !== undefined && !(fromImport && PROTECTED.has(k)))
          (carried as Record<string, unknown>)[k] = input[k];
      // A file that doesn't know a food's allergens never erases what somebody said since.
      const keptAllergens = fromImport && carried.allergens === null && cur.allergens != null;
      if (keptAllergens) delete carried.allergens;
      const warnings: FuelWarning[] = [];
      // A usual's default amount is counted in its basis's unit: an import that would change what that number
      // means keeps the old basis and serving, and says so.
      if (fromImport && cur.defaultAmount != null) {
        const rebased = (['basis', 'servingSize', 'servingUnit'] as const).filter(
          (k) => carried[k] !== undefined && carried[k] !== cur![k],
        );
        if (rebased.length) {
          for (const k of rebased) delete carried[k];
          warnings.push({
            kind: 'note',
            id: cur.id,
            name: cur.name,
            text: `${cur.name}: kept its ${rebased.join(' and ')}, since its usual amount is counted in it; edit it by hand to change`,
          });
        }
      }
      if (carried.components !== undefined) {
        carried.components = carried.components?.length ? carried.components : null;
        if (carried.components) carried.basis = 'per_serving';
      }
      if (carried.name) carried.name = carried.name.trim();
      const next: Food = { ...cur, ...carried };
      const changed = Object.keys(carried).some(
        (k) =>
          JSON.stringify((cur as unknown as Record<string, unknown>)[k]) !==
          JSON.stringify((next as unknown as Record<string, unknown>)[k]),
      );
      out = {
        food: resolveFood(next, byId),
        created: false,
        changed,
        deletedEarlier: false,
        keptAllergens,
        warnings: [
          ...warnings,
          ...allergenWarnings(next.name, allergenFacts(next, byId), profile.allergens, next.id),
        ],
      };
      if (!changed) return true;
      next.updatedAt = Math.max(now, cur.updatedAt + 1);
      return write(next, cur.updatedAt);
    }, 'The food');
    return out;
  }

  // One food's allergens and nothing else of it ([] = it has none): read fresh, so a newer edit to the same food
  // stays, where an upsert would send back whatever copy the caller holds. `was` is what the caller showed: tags
  // set elsewhere since are left as they are, and come back with stale: true.
  async setFoodAllergens(
    id: string,
    tags: string[],
    was: string[] | null,
  ): Promise<{ food: Food; stale: boolean }> {
    this.strong = true;
    if (!Array.isArray(tags)) throw new Error('Allergen tags must be a list');
    checkTags(tags);
    const allergens = [...new Set(tags.map(foldTag))];
    const same = (a: string[] | null, b: string[] | null) =>
      JSON.stringify(a) === JSON.stringify(b);
    let out!: { food: Food; stale: boolean };
    await cas(async () => {
      const cur = live(await this.store.foods(this.strong)).find((f) => f.id === id);
      if (!cur) throw new Error(`No food ${id} in the library`);
      if (cur.components?.length)
        throw new Error(`${cur.name} is a combo: its allergens come from its foods`);
      out = { food: cur, stale: false };
      if (same(cur.allergens, allergens)) return true;
      out = { food: cur, stale: !same(cur.allergens, was) };
      if (out.stale) return true;
      out.food = { ...cur, allergens, updatedAt: Math.max(this.ctx.now(), cur.updatedAt + 1) };
      return this.store.replaceFood(out.food, cur.updatedAt);
    }, 'The food');
    return out;
  }

  async deleteFood(id: string): Promise<void> {
    this.strong = true;
    await cas(async () => {
      const all = await this.store.foods(this.strong);
      const cur = all.find((f) => f.id === id);
      if (!cur || cur.deletedAt != null) return true;
      // A combo counts a gone component as zero, so deleting one would quietly change the combo's numbers.
      const combo = live(all).find((f) => f.components?.some((c) => c.foodId === id));
      if (combo)
        throw new Error(
          `${cur.name} is in the combo "${combo.name}": take it out of the combo first`,
        );
      const t = Math.max(this.ctx.now(), cur.updatedAt + 1);
      return this.store.replaceFood({ ...cur, deletedAt: t, updatedAt: t }, cur.updatedAt);
    }, 'The food');
  }

  // --- targets and profile -------------------------------------------------

  async setNutritionTargets(
    input: TargetsInput & { id?: string },
  ): Promise<{ targets: NutritionTargets; created: boolean }> {
    this.strong = true;
    const all = await this.targets();
    if (input.id) {
      const same = all.find((t) => t.id === input.id);
      if (same) return { targets: same, created: false };
    }
    const { cur, m, steps, goal, floor, same } = planTargets(all, input);
    const note = input.note ?? '';
    if (same) return { targets: cur!, created: false };
    const now = this.ctx.now();
    const t: NutritionTargets = {
      id: input.id ?? this.ctx.newId(),
      userId: this.ctx.userId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      effectiveFrom: input.effectiveFrom,
      ...m,
      steps,
      fluxDaysPerWeek: goal,
      calFloor: floor,
      note,
    };
    const created = await this.store.putTargetsIfAbsent(t);
    return { targets: t, created };
  }

  async deleteNutritionTargets(id: string): Promise<void> {
    this.strong = true;
    await cas(async () => {
      const cur = (await this.targets()).find((t) => t.id === id);
      if (!cur || cur.deletedAt != null) return true;
      const t = Math.max(this.ctx.now(), cur.updatedAt + 1);
      return this.store.replaceTargets({ ...cur, deletedAt: t, updatedAt: t }, cur.updatedAt);
    }, 'The targets');
  }

  async setNutritionProfile(input: ProfileInput): Promise<NutritionProfile> {
    this.strong = true;
    checkTags(input.allergens);
    for (const k of ['allergenNotes', 'dietNotes', 'activityNote'] as const)
      if ((input[k] ?? '').length > FUEL_LIMITS.note)
        throw new Error(`${k} over ${FUEL_LIMITS.note} characters`);
    const cur = (await this.store.profile(this.strong)) ?? EMPTY_PROFILE;
    const next = this.mergeProfile(cur, input);
    await this.store.putProfile(next);
    return next;
  }

  private mergeProfile(cur: NutritionProfile, input: ProfileInput): NutritionProfile {
    const next: NutritionProfile = { ...cur, updatedAt: this.ctx.now() };
    for (const [k, v] of Object.entries(input))
      if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
    next.allergens = [...new Set((next.allergens ?? []).map((a) => a.trim()).filter(Boolean))];
    return next;
  }

  // --- import --------------------------------------------------------------

  async importFuel(chunk: FuelImportChunk): Promise<FuelImportResult> {
    this.strong = true;
    const rows =
      (chunk.foods?.length ?? 0) +
      (chunk.entries?.length ?? 0) +
      (chunk.days?.length ?? 0) +
      (chunk.targets?.length ?? 0);
    if (rows > FUEL_LIMITS.importRows)
      throw new Error(`At most ${FUEL_LIMITS.importRows} rows per import call`);
    const dry = !!chunk.dryRun;
    const res: FuelImportResult = {
      foods: { created: 0, updated: 0, unchanged: 0, deletedEarlier: 0, keptAllergens: 0 },
      entries: { created: 0, unchanged: 0, deletedEarlier: 0 },
      days: { written: 0, unchanged: 0 },
      targets: { created: 0, unchanged: 0 },
      profile: 'none',
      created: { foods: [], targets: [], entries: [] },
      warnings: [],
    };
    // Validate everything before the first write.
    for (const f of chunk.foods ?? []) checkFoodInput(f);
    for (const e of chunk.entries ?? []) {
      checkDay(e.day);
      if (!isUlid(e.id)) throw new Error(`Invalid entry id "${e.id}"`);
      checkLogItem({ ...e, foodId: undefined });
    }
    for (const d of chunk.days ?? []) {
      checkDay(d.day);
      if ((d.note ?? '').length > FUEL_LIMITS.note)
        throw new Error(`Note over ${FUEL_LIMITS.note} characters`);
    }
    if (chunk.profile) checkTags(chunk.profile.allergens);
    // One read of the library and the profile for the whole chunk (a 200-row chunk must fit the BFF's
    // timeout), kept current in memory as foods are written.
    const cache: FoodCache = {
      foods: chunk.foods?.length ? await this.store.foods(this.strong) : [],
      profile: (await this.store.profile(this.strong)) ?? EMPTY_PROFILE,
      stale: false,
    };
    if (chunk.profile) {
      // The check warns by the file's tags too, without saving them.
      cache.profile = dry
        ? this.mergeProfile(cache.profile, chunk.profile)
        : await this.setNutritionProfile(chunk.profile);
      res.profile = 'written';
    }
    for (const f of chunk.foods ?? []) {
      const r = await this.writeFood({ ...f, id: undefined }, true, dry, cache);
      if (r.keptAllergens) res.foods.keptAllergens++;
      if (r.deletedEarlier) res.foods.deletedEarlier++;
      else if (r.created) {
        res.foods.created++;
        if (!dry) res.created.foods.push(r.food!.id);
      } else if (r.changed) res.foods.updated++;
      else res.foods.unchanged++;
      res.warnings.push(...r.warnings);
    }
    if (chunk.targets?.length) {
      const all = await this.targets();
      const known = new Set(all.map((x) => x.id));
      for (const t of chunk.targets) {
        // A version already live (same day, same numbers) writes nothing: unchanged, in the check too.
        const made = known.has(t.id)
          ? false
          : dry
            ? !planTargets(all, t).same
            : (await this.setNutritionTargets(t)).created;
        if (!made) res.targets.unchanged++;
        else {
          res.targets.created++;
          if (!dry) res.created.targets.push(t.id);
        }
      }
    }
    const byDay = new Map<string, FuelDayRows>();
    const rowsOf = async (day: string) => {
      const r = byDay.get(day) ?? (await this.store.dayRows(day, this.strong));
      byDay.set(day, r);
      return r;
    };
    const now = this.ctx.now();
    for (const d of chunk.days ?? []) {
      // The file fills a day only while it holds nothing: a flag, note or hunger set stays; a cleared day reads
      // as none and is filled (the dev check blanks its days and relies on the next import refilling them).
      const cur = (await rowsOf(d.day)).meta;
      const next: FoodDay = {
        day: d.day,
        partial: d.partial ?? null,
        note: (d.note ?? '').trim(),
        hunger: null,
        updatedAt: Math.max(now, (cur?.updatedAt ?? 0) + 1),
      };
      if (metaSet(cur) || !metaSet(next)) res.days.unchanged++;
      else if (dry || (await this.store.replaceMeta(d.day, next, cur?.updatedAt ?? null)))
        res.days.written++;
      else res.days.unchanged++; // another write landed first: it wins
    }
    if (chunk.entries?.length) {
      const foods = resolveFoods(live(await this.store.foods(this.strong)));
      const byName = new Map<string, Food | null>();
      for (const f of foods) {
        const k = normText(f.name);
        byName.set(k, byName.has(k) ? null : f);
      }
      for (const e of chunk.entries) {
        const rows = await rowsOf(e.day);
        const prior = rows.entries.find((x) => x.id === e.id);
        if (prior) {
          if (prior.deletedAt != null) res.entries.deletedEarlier++;
          else res.entries.unchanged++;
          continue;
        }
        const food = byName.get(normText(e.name ?? '')) ?? null;
        const entry: FoodEntry = {
          id: e.id,
          userId: this.ctx.userId,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          day: e.day,
          eatenAt: null,
          meal: null,
          foodId: food?.id ?? null,
          name: (e.name ?? '').slice(0, FUEL_LIMITS.name),
          amountText: e.amountText ?? '',
          amount: e.amount ?? null,
          unit: e.unit ?? null,
          fractionEaten: e.fractionEaten ?? 1,
          cal: e.cal ?? 0,
          proteinG: e.proteinG ?? 0,
          fatG: e.fatG ?? 0,
          carbsG: e.carbsG ?? 0,
          source: 'import',
          confidence: e.confidence ?? 'medium',
          loggedBy: 'import',
          seq: e.seq,
          transactionId: null,
          note: e.note ?? '',
          allergens: food?.allergens ?? null,
        };
        if (dry || (await this.store.putEntryIfAbsent(entry))) {
          res.entries.created++;
          if (!dry) res.created.entries.push({ day: e.day, id: e.id });
        } else res.entries.unchanged++;
      }
    }
    return res;
  }
}
