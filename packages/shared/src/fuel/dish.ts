// Dishes (docs/areas/fuel/recipes.md): a saved dish is a food with components and a batch size; a logged one is a
// single entry that holds its ingredient lines. Pure rules, called by the engine: what one log item becomes, how a
// patch changes a logged dish, and what a dish's library row may store.
import type { EntryIngredient, IngredientPatch, LogIngredient } from './dishTypes';
import {
  allergenFacts,
  allergenHits,
  allergenWarnings,
  checkLogItem,
  fmtAmount,
  foldTag,
  MACRO_WORDS,
  noCookedWeight,
  normText,
  scaleFood,
} from './foods';
import type { AllergenFacts } from './foods';
import { matchFood } from './parse';
import { FUEL_LIMITS } from './types';
import type {
  Food,
  FoodEntry,
  FoodEntryPatch,
  FoodInput,
  FoodUnit,
  FuelConfidence,
  FuelWarning,
  LogFoodItem,
  Macros,
} from './types';
import { isUlid } from '../ulid';

const KEYS = ['cal', 'proteinG', 'fatG', 'carbsG'] as const;
const FOUR = 'cal, proteinG, fatG and carbsG';
const RANK: Record<FuelConfidence, number> = { low: 0, medium: 1, high: 2 };
const lowest = (cs: readonly FuelConfidence[]): FuelConfidence =>
  cs.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), 'high');
const macrosOf = (m: Macros): Macros => ({
  cal: m.cal,
  proteinG: m.proteinG,
  fatG: m.fatG,
  carbsG: m.carbsG,
});
const times = (m: Macros, k: number): Macros => ({
  cal: m.cal * k,
  proteinG: m.proteinG * k,
  fatG: m.fatG * k,
  carbsG: m.carbsG * k,
});

// The library as the write paths read it: combos filled in, plus each food's allergen facts and a dish's own tags
// from its stored row.
export interface FoodLib {
  foods: Food[];
  byId: ReadonlyMap<string, Food>;
  factsOf: (f: Food) => AllergenFacts;
  ownTagsOf: (f: Food) => string[];
}

// A dish's entry numbers: its lines summed in stored order, nothing rounded. Every dish write ends here.
export function sumLines(lines: readonly Macros[]): Macros {
  const sum = { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
  for (const l of lines) for (const k of KEYS) sum[k] += l[k];
  return sum;
}

// The tags a dish has that none of its components carry: all its row may store, so a later correction to an
// ingredient's tags shows.
export function ownTags(
  f: Pick<Food, 'allergens' | 'components'>,
  byId: ReadonlyMap<string, Pick<Food, 'allergens'>>,
): string[] {
  const theirs = new Set(
    (f.components ?? []).flatMap((c) => byId.get(c.foodId)?.allergens ?? []).map(foldTag),
  );
  return (f.allergens ?? []).filter((t) => !theirs.has(foldTag(t)));
}

// --- the library row ---------------------------------------------------------

// A library row as it may be stored: the batch fields only on a dish, and none of what a read derives (component
// names, the serving a cooked weight gives, its components' tags). So a caller can send back what it read.
export function dishRow(
  f: Food,
  input: Pick<FoodInput, 'batchServings' | 'cookedWeightG' | 'servingSize' | 'servingUnit'>,
  byId: ReadonlyMap<string, Food>,
): { food: Food; warnings: FuelWarning[] } {
  if (!f.components?.length) {
    if (input.batchServings != null || input.cookedWeightG != null)
      throw new Error(
        `${f.name} has no components: batchServings and cookedWeightG are for a dish saved from its foods`,
      );
    if (f.batchServings == null && f.cookedWeightG == null) return { food: f, warnings: [] };
    return { food: { ...f, batchServings: null, cookedWeightG: null }, warnings: [] };
  }
  const own = ownTags(f, byId);
  const food: Food = {
    ...f,
    components: f.components.map((c) => {
      const row = { ...c };
      delete row.name;
      return row;
    }),
    allergens: own.length ? own : null,
  };
  if (food.cookedWeightG == null) return { food, warnings: [] };
  const size = food.cookedWeightG / (food.batchServings ?? 1);
  const sent = input.servingSize;
  const differs =
    (sent != null && Math.abs(sent - size) > 0.05) ||
    (input.servingUnit != null && input.servingUnit !== 'g');
  return {
    food: { ...food, servingSize: null, servingUnit: null },
    warnings: differs
      ? [
          {
            kind: 'note',
            id: f.id,
            name: f.name,
            text: `${f.name}: its serving is ${fmtAmount(size, 'g')}, from its cooked weight and servings; the serving size sent was not used`,
          },
        ]
      : [],
  };
}

// --- one portion of one food or free item ------------------------------------

interface Portion extends Macros {
  food: Food | undefined;
  name: string;
  amount: number | null;
  unit: FoodUnit | null;
  amountText: string;
  confidence: FuelConfidence;
  allergens: string[] | null;
  facts: AllergenFacts;
}

const hasFour = (it: Partial<Macros>) => KEYS.every((k) => it[k] != null);

// A name with no food id and no numbers of its own logs as the one library food it clearly means.
function byName(it: LogFoodItem, foods: readonly Food[]): string | undefined {
  if (it.foodId || hasFour(it) || !it.name) return undefined;
  const usual = /^(?:my\s+)?usual\s+/i;
  const m = matchFood(it.name.replace(usual, ''), foods, usual.test(it.name));
  return m.food && m.confidence !== 'low' ? m.food.id : undefined;
}

function checkCap(name: string, m: Macros): void {
  // The raw item was checked before scaling; the scaled numbers get the same cap.
  for (const k of KEYS)
    if (!(m[k] <= FUEL_LIMITS.macroMax))
      throw new Error(
        `${name}: ${MACRO_WORDS[k]} at that amount is over ${FUEL_LIMITS.macroMax}; check the amount`,
      );
}

const foodIn = (id: string, lib: FoodLib): Food => {
  const f = lib.byId.get(id);
  if (!f) throw new Error(`No food ${id} in the library`);
  return f;
};

// One plain item or ingredient: from its library food at the amount, or from the numbers it carries.
function portionOf(raw: LogFoodItem, lib: FoodLib): Portion {
  const matched = byName(raw, lib.foods);
  const it = matched ? { ...raw, foodId: matched } : raw;
  checkLogItem(it);
  const food = it.foodId ? foodIn(it.foodId, lib) : undefined;
  let macros: Macros = {
    cal: it.cal ?? 0,
    proteinG: it.proteinG ?? 0,
    fatG: it.fatG ?? 0,
    carbsG: it.carbsG ?? 0,
  };
  let amount = it.amount ?? null;
  let unit = it.unit ?? null;
  let low = false;
  if (food) {
    const s = scaleFood(food, amount, unit);
    ({ macros, amount, unit, low } = s); // low: an assumed amount, or a unit read across (ml as g)
    checkCap(food.name, macros);
  }
  // An item's own tags are the snapshot, but they never hide a match the library food has.
  const known = food && lib.factsOf(food);
  return {
    food,
    name: ((!matched && it.name?.trim()) || food?.name || '').slice(0, FUEL_LIMITS.name),
    ...macros,
    amount,
    unit,
    amountText: it.amountText ?? (amount != null && unit ? fmtAmount(amount, unit) : ''),
    confidence: it.confidence ?? (low ? 'low' : food?.confidence) ?? 'medium',
    allergens: it.allergens ?? food?.allergens ?? null,
    facts: {
      tags: [...(it.allergens ?? []), ...(known?.tags ?? [])],
      unpublished: it.allergens ? false : (known?.unpublished ?? true),
    },
  };
}

// --- ingredient lines --------------------------------------------------------

const labelOf = (it: { name?: string; foodId?: string }) => it.name?.trim() || it.foodId || '';

// A logged or added ingredient as a line. Its numbers come from its food at the amount, or are the four it sends.
function lineOf(it: LogIngredient, lib: FoodLib, newId: () => string): EntryIngredient {
  if (it.id != null && !isUlid(it.id)) throw new Error(`Invalid ingredient id "${it.id}"`);
  const sent = KEYS.filter((k) => it[k] != null).length;
  if (sent > 0 && sent < 4)
    throw new Error(`"${labelOf(it)}": give all of ${FOUR}, or none of them`);
  const { id, ...item } = it;
  const p = portionOf(item, lib);
  if (p.food?.components?.length)
    throw new Error(
      `${p.food.name} is a saved dish: log it as its own entry, not as an ingredient`,
    );
  const line: EntryIngredient = {
    id: id ?? newId(),
    foodId: p.food?.id ?? null,
    name: p.name,
    ...macrosOf(p),
    amount: p.amount,
    unit: p.unit,
    amountText: p.amountText,
    confidence: p.confidence,
    // Own tags join the food's here, so a line's snapshot alone says everything known of it.
    allergens: it.allergens
      ? [...new Set([...it.allergens, ...(p.food?.allergens ?? [])])]
      : p.allergens,
  };
  if (!p.food || sent !== 4) return line;
  // Numbers sent for a library food win over its own, and an amount that wasn't sent is not made up.
  const amount = it.amount ?? null;
  const unit = amount == null ? null : p.unit;
  return {
    ...line,
    ...macrosOf(it as Macros),
    amount,
    unit,
    amountText: it.amountText ?? (amount != null && unit ? fmtAmount(amount, unit) : ''),
    confidence: it.confidence ?? p.food.confidence,
  };
}

// A saved dish's recipe as lines, for a portion of it ("1.5 servings", "350 g"). `dish` is the resolved food. A
// component gone from the library is left out and named: its numbers are unknown, not zero.
export function expandDish(
  dish: Food,
  byId: ReadonlyMap<string, Food>,
  amount: number | null | undefined,
  unit: FoodUnit | null | undefined,
  newId: () => string,
): {
  lines: EntryIngredient[];
  amount: number;
  unit: FoodUnit;
  low: boolean;
  gone: number;
} {
  const s = scaleFood(dish, amount, unit);
  if (s.noSize) throw new Error(noCookedWeight(dish.name));
  const k = s.factor / (dish.batchServings ?? 1);
  const lines: EntryIngredient[] = [];
  let gone = 0;
  for (const c of dish.components ?? []) {
    const f = byId.get(c.foodId);
    if (!f || f.deletedAt != null || f.components?.length) {
      gone++;
      continue;
    }
    const part = scaleFood(f, c.amount, c.unit);
    lines.push({
      id: newId(),
      foodId: f.id,
      name: f.name,
      ...times(part.macros, k),
      amount: part.amount * k,
      unit: part.unit,
      amountText: fmtAmount(part.amount * k, part.unit),
      confidence: part.low ? 'low' : f.confidence,
      allergens: f.allergens,
    });
  }
  return { lines, amount: s.amount, unit: s.unit, low: s.low, gone };
}

// What differs in this portion of a saved dish: each named ingredient replaces its line at the amount given (what is
// in the portion, not in the recipe), amount 0 leaves it out, and one the dish doesn't have is added.
function applyChanges(
  dish: string,
  recipe: readonly EntryIngredient[],
  changes: readonly LogIngredient[],
  lib: FoodLib,
  newId: () => string,
): { lines: EntryIngredient[]; changed: EntryIngredient[] } {
  const lines: (EntryIngredient | null)[] = [...recipe];
  const changed: EntryIngredient[] = [];
  const seen = new Set<string>();
  for (const c of changes) {
    const named = c.name ? normText(c.name) : '';
    // By food id, else by the exact name in the dish, else by the library food the name means.
    const byLine = c.foodId
      ? null
      : recipe.filter((l) => named !== '' && normText(l.name) === named);
    const foodId = c.foodId ?? (byLine?.length ? undefined : byName({ ...c }, lib.foods));
    const hits = foodId ? recipe.filter((l) => l.foodId === foodId) : (byLine ?? []);
    const label = hits[0]?.name ?? (foodId ? lib.byId.get(foodId)?.name : undefined) ?? labelOf(c);
    const key = foodId ?? hits[0]?.foodId ?? named;
    if (seen.has(key)) throw new Error(`${label} is listed twice: give it once, with its amount`);
    seen.add(key);
    if (hits.length > 1)
      throw new Error(
        `${dish} has ${label} more than once: log it, then change the one you mean with update_food_entry`,
      );
    const hit = hits[0];
    if (c.amount === 0) {
      if (!hit)
        throw new Error(`${label || 'That'} isn’t in ${dish}: there is nothing to leave out`);
      lines[recipe.indexOf(hit)] = null;
      continue;
    }
    if (hit && c.amount == null && !hasFour(c))
      throw new Error(`Say how much ${label} went into this portion (amount 0 leaves it out)`);
    const linked = foodId ?? hit?.foodId ?? undefined;
    const line = lineOf({ ...c, ...(linked && { foodId: linked }) }, lib, newId);
    changed.push(line);
    if (hit) lines[recipe.indexOf(hit)] = line;
    else lines.push(line);
  }
  return { lines: lines.filter((l) => l !== null), changed };
}

function checkLines(dish: string, lines: readonly EntryIngredient[]): void {
  if (lines.length === 0) throw new Error(`${dish} needs at least one ingredient`);
  if (lines.length > FUEL_LIMITS.components)
    throw new Error(`${dish}: at most ${FUEL_LIMITS.components} ingredients`);
  if (new Set(lines.map((l) => l.id)).size !== lines.length)
    throw new Error(`${dish}: two ingredients have the same id`);
  for (const l of lines) {
    checkCap(l.name, l);
    if (l.amount != null && !(l.amount <= FUEL_LIMITS.amountMax))
      throw new Error(`${l.name}: amount must be above 0 and at most ${FUEL_LIMITS.amountMax}`);
  }
  checkCap(dish, sumLines(lines));
}

// The day's cap on ingredients, over live entries only.
export function checkDayLines(entries: readonly FoodEntry[]): void {
  const n = entries.reduce(
    (s, e) => s + (e.deletedAt == null ? (e.ingredients?.length ?? 0) : 0),
    0,
  );
  if (n > FUEL_LIMITS.dishLinesPerDay)
    throw new Error(
      `At most ${FUEL_LIMITS.dishLinesPerDay} ingredients a day, over all its dishes`,
    );
}

// A dish's tags: its ingredients' and its own. One ingredient that isn't published makes the whole null, since a
// partial list would read as the whole one.
const tagsOf = (lines: readonly EntryIngredient[], own: readonly string[], unknown: boolean) =>
  unknown || lines.some((l) => l.allergens === null)
    ? null
    : [...new Set([...own, ...lines.flatMap((l) => l.allergens ?? [])])];

// At most one warning of each kind for a dish, naming the ingredients behind it.
export function dishWarnings(
  name: string,
  lines: readonly EntryIngredient[],
  own: readonly string[],
  unknown: boolean,
  profile: readonly string[],
  id?: string,
): FuelWarning[] {
  const facts = {
    tags: [...own, ...lines.flatMap((l) => l.allergens ?? [])],
    unpublished: unknown || lines.some((l) => l.allergens === null),
  };
  const tagged = lines.filter((l) => allergenHits(l.allergens, profile).length).map((l) => l.name);
  const unsure = lines.filter((l) => l.allergens === null).map((l) => l.name);
  return allergenWarnings(name, facts, profile, id).map((w) => {
    const names = [...new Set(w.kind === 'allergen' ? tagged : unsure)];
    return names.length ? { ...w, text: `${w.text} (${names.join(', ')})` } : w;
  });
}

// --- logging -----------------------------------------------------------------

type PlannedFields =
  | 'foodId'
  | 'name'
  | 'amount'
  | 'unit'
  | 'amountText'
  | 'source'
  | 'confidence'
  | 'allergens'
  | 'ingredients'
  | keyof Macros;
export interface PlannedItem {
  fields: Pick<FoodEntry, PlannedFields>;
  warnings: (profile: readonly string[], entryId: string) => FuelWarning[];
}

// What one log item becomes: a single line, or a dish with its ingredients. A saved dish always expands, so a chip,
// quick add and an app from before dishes all log one.
export function planItem(raw: LogFoodItem, lib: FoodLib, newId: () => string): PlannedItem {
  const changes = raw.ingredients ?? [];
  if (changes.length > FUEL_LIMITS.components)
    throw new Error(`At most ${FUEL_LIMITS.components} ingredients in a dish`);
  // A one-off dish is never matched to the library by its name: its list would read as changes to a saved dish.
  if (changes.length && !raw.foodId) return planOneOff(raw, changes, lib, newId);
  const matched = byName(raw, lib.foods);
  const id = raw.foodId ?? matched;
  const food = id ? lib.byId.get(id) : undefined;
  if (food?.components?.length) return planSaved(raw, food, !!matched, changes, lib, newId);
  if (changes.length) {
    foodIn(raw.foodId!, lib);
    throw new Error(
      `${food!.name} is a single food, so it has no ingredients: leave out foodId to log a dish of your own`,
    );
  }
  const p = portionOf(raw, lib);
  return {
    fields: {
      foodId: p.food?.id ?? null,
      name: p.name,
      ...macrosOf(p),
      amount: p.amount,
      unit: p.unit,
      amountText: p.amountText,
      source: raw.source ?? p.food?.source ?? 'estimate',
      confidence: p.confidence,
      allergens: p.allergens,
    },
    warnings: (profile, entryId) => allergenWarnings(p.name, p.facts, profile, entryId),
  };
}

function planOneOff(
  raw: LogFoodItem,
  list: readonly LogIngredient[],
  lib: FoodLib,
  newId: () => string,
): PlannedItem {
  const name = raw.name?.trim() ?? '';
  if (!name) throw new Error('A dish needs a name');
  if (KEYS.some((k) => raw[k] != null))
    throw new Error(`${name}’s numbers are the sum of its ingredients: leave out ${FOUR}`);
  checkLogItem({ ...raw, cal: 0, proteinG: 0, fatG: 0, carbsG: 0 });
  const lines = list.map((i) => {
    if (i.amount === 0) throw new Error(`${labelOf(i)}: amount must be above 0`);
    return lineOf(i, lib, newId);
  });
  checkLines(name, lines);
  const amount = raw.amount ?? 1;
  const unit = raw.amount == null ? 'serving' : (raw.unit ?? 'serving');
  const own = raw.allergens ?? [];
  return {
    fields: {
      foodId: null,
      name,
      ...sumLines(lines),
      amount,
      unit,
      amountText: raw.amountText ?? fmtAmount(amount, unit),
      source: raw.source ?? 'estimate',
      confidence: raw.confidence ?? lowest(lines.map((l) => l.confidence)),
      allergens: tagsOf(lines, own, false),
      ingredients: lines,
    },
    warnings: (profile, entryId) => dishWarnings(name, lines, own, false, profile, entryId),
  };
}

const goneNote = (name: string, n: number): FuelWarning => ({
  kind: 'note',
  name,
  text: `${name}: ${n} of its saved foods ${n === 1 ? 'is' : 'are'} gone from the library and not counted`,
});

function planSaved(
  raw: LogFoodItem,
  dish: Food,
  matched: boolean,
  changes: readonly LogIngredient[],
  lib: FoodLib,
  newId: () => string,
): PlannedItem {
  checkLogItem({ ...raw, foodId: dish.id });
  const x = expandDish(dish, lib.byId, raw.amount, raw.unit, newId);
  const { lines, changed } = applyChanges(dish.name, x.lines, changes, lib, newId);
  checkLines(dish.name, lines);
  const name = ((!matched && raw.name?.trim()) || dish.name).slice(0, FUEL_LIMITS.name);
  const own = [...lib.ownTagsOf(dish), ...(raw.allergens ?? [])];
  const unknown = x.gone > 0;
  return {
    fields: {
      foodId: dish.id,
      name,
      ...sumLines(lines),
      amount: x.amount,
      unit: x.unit,
      amountText: raw.amountText ?? fmtAmount(x.amount, x.unit),
      source: raw.source ?? dish.source,
      confidence:
        raw.confidence ??
        lowest([x.low ? 'low' : dish.confidence, ...changed.map((l) => l.confidence)]),
      allergens: tagsOf(lines, own, unknown),
      ingredients: lines,
    },
    warnings: (profile, entryId) => [
      ...(unknown ? [goneNote(dish.name, x.gone)] : []),
      ...dishWarnings(name, lines, own, unknown, profile, entryId),
    ],
  };
}

// --- changing a logged dish --------------------------------------------------

// "a handful" at twice the dish is "2 × a handful", and back at its old size it is "a handful" again.
function scaleWords(text: string, k: number): string {
  if (!text) return text;
  const m = /^(\d+(?:\.\d+)?) × (.*)$/s.exec(text);
  const n = Math.round((m ? Number(m[1]) : 1) * k * 100) / 100;
  const words = m ? m[2]! : text;
  return (n === 1 ? words : `${n} × ${words}`).slice(0, FUEL_LIMITS.amountText);
}

const scaleLine = (l: EntryIngredient, k: number): EntryIngredient => ({
  ...l,
  ...times(l, k),
  amount: l.amount == null ? null : l.amount * k,
  amountText:
    l.amount == null || !l.unit ? scaleWords(l.amountText, k) : fmtAmount(l.amount * k, l.unit),
});

// One line at a new amount, name or numbers. A linked line follows its library food; a free one, or one whose food is
// gone, follows the ratio of the amounts. Numbers sent win over both.
function setLine(
  l: EntryIngredient,
  s: NonNullable<IngredientPatch['set']>[number],
  lib: FoodLib,
): EntryIngredient {
  if (s.amount === 0)
    throw new Error(`${l.name}: amount must be above 0; remove it to leave it out`);
  if (s.amount != null && !(s.amount > 0 && s.amount <= FUEL_LIMITS.amountMax))
    throw new Error(`${l.name}: amount must be above 0 and at most ${FUEL_LIMITS.amountMax}`);
  checkLogItem({
    name: s.name ?? l.name,
    unit: s.unit,
    amountText: s.amountText,
    cal: s.cal ?? 0,
    proteinG: s.proteinG ?? 0,
    fatG: s.fatG ?? 0,
    carbsG: s.carbsG ?? 0,
  });
  const next: EntryIngredient = { ...l, ...(s.name != null && { name: s.name.trim() }) };
  const amount = s.amount ?? l.amount;
  const unit = s.unit ?? l.unit;
  if (s.amount != null || s.unit != null) {
    const food = l.foodId ? lib.byId.get(l.foodId) : undefined;
    const ratio = l.amount != null && unit === l.unit;
    if (hasFour(s)) Object.assign(next, { amount, unit });
    else if (amount != null && food) {
      const x = scaleFood(food, amount, unit);
      Object.assign(next, x.macros, { amount: x.amount, unit: x.unit });
      next.confidence = x.low ? 'low' : food.confidence;
    } else if (amount != null && ratio)
      Object.assign(next, times(l, amount / l.amount!), { amount });
    else throw new Error(`${l.name}: give ${FOUR} with that amount`);
    next.amountText =
      next.amount != null && next.unit ? fmtAmount(next.amount, next.unit) : next.amountText;
  }
  for (const k of KEYS) if (s[k] != null) next[k] = s[k];
  if (s.amountText != null) next.amountText = s.amountText;
  return next;
}

function changeLines(
  dish: string,
  from: readonly EntryIngredient[],
  patch: IngredientPatch,
  lib: FoodLib,
  newId: () => string,
): { lines: EntryIngredient[]; touched: EntryIngredient[] } {
  let lines = [...from];
  const touched = new Set<string>();
  for (const s of patch.set ?? []) {
    const i = lines.findIndex((l) => l.id === s.id);
    if (i === -1) throw new Error(`${dish} has no ingredient ${s.id}: read the day again`);
    lines[i] = setLine(lines[i]!, s, lib);
    touched.add(s.id);
  }
  const gone = new Set(patch.remove ?? []); // an id already gone changes nothing
  lines = lines.filter((l) => !gone.has(l.id));
  for (const a of patch.add ?? []) {
    if (a.amount === 0) throw new Error(`${labelOf(a)}: amount must be above 0`);
    const line = lineOf(a, lib, newId);
    // So a retried add can't double an ingredient.
    const twin = lines.find(
      (l) =>
        (line.foodId !== null && l.foodId === line.foodId) ||
        normText(l.name) === normText(line.name),
    );
    if (twin) throw new Error(`${twin.name} is already in ${dish}: change its amount instead`);
    lines.push(line);
    touched.add(line.id);
  }
  if (lines.length === 0)
    throw new Error(`That is ${dish}’s last ingredient: delete the entry instead`);
  return { lines, touched: lines.filter((l) => touched.has(l.id)) };
}

// Does this patch need the library (and the allergen profile)?
export const dishPatchReadsLibrary = (p: FoodEntryPatch): boolean => !!p.rescale || !!p.ingredients;

// A patch on a logged dish. `next` is the entry with the patch's plain fields (name, share eaten, note…) already set;
// this answers its amount, lines, numbers, tags and confidence. Order: the dish's amount, then set, remove, add, so an
// ingredient's own amount is what is in the new portion.
export function patchDish(
  cur: FoodEntry,
  next: FoodEntry,
  patch: FoodEntryPatch,
  lib: FoodLib | null,
  newId: () => string,
): { entry: FoodEntry; warnings: (profile: readonly string[]) => FuelWarning[] } {
  const name = next.name;
  if (KEYS.some((k) => patch[k] !== undefined))
    throw new Error(
      `${name}’s numbers are the sum of its ingredients: change an ingredient instead`,
    );
  if (patch.amount === null)
    throw new Error(`${name} needs an amount: give it one, or change an ingredient instead`);
  if (patch.rescale && patch.ingredients)
    throw new Error(
      'rescale puts a dish back to its recipe: change its ingredients in a second call',
    );
  const was = cur.ingredients ?? [];
  let lines: EntryIngredient[] = [...was];
  let amount = cur.amount;
  let unit = cur.unit;
  let confidence = cur.confidence;
  let own = (cur.allergens ?? []).filter(
    (t) => !was.some((l) => l.allergens?.some((x) => foldTag(x) === foldTag(t))),
  );
  // Unknown for a reason no line shows (a component that was gone at log time): it stays unknown.
  let unknown = cur.allergens === null && !was.some((l) => l.allergens === null);
  const notes: FuelWarning[] = [];
  const dish = cur.foodId && lib ? lib.byId.get(cur.foodId) : undefined;
  const recipe = patch.rescale && dish?.components?.length ? dish : undefined;
  if (patch.amount !== undefined && !(patch.amount > 0 && patch.amount <= FUEL_LIMITS.amountMax))
    throw new Error(`amount must be above 0 and at most ${FUEL_LIMITS.amountMax}`);
  if (recipe) {
    const x = expandDish(
      recipe,
      lib!.byId,
      patch.amount ?? cur.amount,
      patch.unit ?? cur.unit,
      newId,
    );
    ({ lines, amount, unit } = x);
    confidence = x.low ? 'low' : recipe.confidence;
    own = lib!.ownTagsOf(recipe);
    unknown = x.gone > 0;
    notes.push({ kind: 'note', name, text: `${name} is back to its saved recipe` });
    if (x.gone) notes.push(goneNote(recipe.name, x.gone));
  } else {
    if (patch.rescale)
      notes.push({ kind: 'note', text: 'The library food is gone: the snapshot was kept' });
    if (patch.unit !== undefined && patch.unit !== cur.unit)
      throw new Error(
        `${name} is logged in ${unitWords(cur.unit)}: give its amount in ${unitWords(cur.unit)}${cur.foodId ? ', or rescale it to its saved recipe' : ''}`,
      );
    if (patch.amount !== undefined && patch.amount !== cur.amount) {
      if (!cur.amount) throw new Error(`${name} has no amount to scale from: log it again`);
      const k = patch.amount / cur.amount;
      lines = lines.map((l) => scaleLine(l, k));
      amount = patch.amount;
    }
    if (patch.ingredients) {
      // Own tags an unpublished ingredient was hiding come back from the saved dish.
      if (dish && cur.allergens === null) own = lib!.ownTagsOf(dish);
      const c = changeLines(name, lines, patch.ingredients, lib!, newId);
      lines = c.lines;
      confidence = lowest([confidence, ...c.touched.map((l) => l.confidence)]);
    }
  }
  checkLines(name, lines);
  const resized = patch.amount !== undefined || patch.unit !== undefined || !!recipe;
  const entry: FoodEntry = {
    ...next,
    ...sumLines(lines),
    amount,
    unit,
    amountText:
      patch.amountText ??
      (resized && amount != null && unit ? fmtAmount(amount, unit) : cur.amountText),
    confidence: patch.confidence ?? confidence,
    allergens: tagsOf(lines, own, unknown),
    ingredients: lines,
  };
  const warns = !!recipe || !!patch.ingredients?.add?.length;
  return {
    entry,
    warnings: (profile) => [
      ...notes,
      ...(warns ? dishWarnings(name, lines, own, unknown, profile, cur.id) : []),
    ],
  };
}

const unitWords = (u: FoodUnit | null): string =>
  u === 'serving' || u === null ? 'servings' : u === 'piece' ? 'pieces' : u;

// `foods` are resolved (resolveFoods); `stored` are the same live rows as the store holds them.
export const libOf = (foods: Food[], stored: ReadonlyMap<string, Food>): FoodLib => ({
  foods,
  byId: new Map(foods.map((f) => [f.id, f])),
  factsOf: (f) => allergenFacts(stored.get(f.id) ?? f, stored),
  ownTagsOf: (f) => ownTags(stored.get(f.id) ?? f, stored),
});
