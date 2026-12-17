// The food library's pure rules: dedupe key, allergen matching, combo totals, scaling a food to an amount,
// search ranking, and input validation (one set of refusals for the stub and the Lambda).
import { isDayKey } from '../dates';
import type {
  Food,
  FoodInput,
  FoodSearch,
  FoodUnit,
  FuelConfidence,
  FuelWarning,
  LogFoodItem,
  Macros,
  NutritionTargets,
  TargetsInput,
} from './types';
import {
  FOOD_KINDS,
  FOOD_SOURCES,
  FOOD_UNITS,
  FUEL_LIMITS,
  FUEL_LOGGED_BY,
  FUEL_MEALS,
  SERVING_UNITS,
} from './types';

// The screens show a refusal as it is, so it names a macro in their words, not its field key.
export const MACRO_WORDS = {
  cal: 'cal',
  proteinG: 'protein',
  fatG: 'fat',
  carbsG: 'carbs',
} as const;

export const normText = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Dedupe key: normalised name + brand.
export const foodKey = (name: string, brand: string | null | undefined): string =>
  `${normText(name)}|${normText(brand ?? '')}`;

// One word for matching: plural "s" dropped (berries → berrie still meets berries → berrie).
const stem = (w: string): string => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
export const wordsOf = (s: string): string[] => normText(s).split(' ').filter(Boolean).map(stem);

// An allergen tag folded for matching: lowercase, non-alphanumerics to "_", one trailing "s" dropped.
export function foldTag(tag: string): string {
  const t = tag
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t;
}

export function allergenHits(
  tags: readonly string[] | null | undefined,
  profile: readonly string[],
): string[] {
  if (!tags?.length || !profile.length) return [];
  const want = new Set(profile.map(foldTag));
  return [...new Set(tags.filter((t) => want.has(foldTag(t))).map(foldTag))];
}

// What is known of a food's allergens: the tags, and whether any part of it is unpublished.
export interface AllergenFacts {
  tags: string[];
  unpublished: boolean;
}

// A combo's facts are its components' (a missing one counts as unpublished) plus any tags of its own, so a
// combo saved without tags, or with an empty list, never hides what is in it.
export function allergenFacts(
  f: Pick<Food, 'allergens' | 'components'>,
  byId: ReadonlyMap<string, Pick<Food, 'allergens'>>,
): AllergenFacts {
  if (!f.components?.length) return { tags: f.allergens ?? [], unpublished: f.allergens === null };
  const parts = f.components.map((c) => byId.get(c.foodId)?.allergens ?? null);
  return {
    tags: [...new Set([...(f.allergens ?? []), ...parts.flatMap((p) => p ?? [])])],
    unpublished: parts.includes(null),
  };
}

// Warnings for one food (or one free item) against the profile: a match, and tags not published. A combo can
// be both.
export function allergenWarnings(
  name: string,
  facts: AllergenFacts,
  profile: readonly string[],
  id?: string,
): FuelWarning[] {
  if (!profile.length) return [];
  const out: FuelWarning[] = [];
  const hits = allergenHits(facts.tags, profile);
  if (hits.length)
    out.push({
      kind: 'allergen',
      name,
      id,
      text: `${name} is tagged ${hits.join(', ')}, which is on the profile's allergen list`,
    });
  if (facts.unpublished)
    out.push({
      kind: 'allergens_unpublished',
      name,
      id,
      text: `${name}: allergens not published${hits.length ? ' for part of it' : ''}, check before eating`,
    });
  return out;
}

// A combo's macros for its whole batch: the sum of its components, each scaled at its amount. Components that are
// missing, deleted or combos themselves count as zero (one level deep).
export function comboMacros(
  food: Pick<Food, 'components'>,
  byId: ReadonlyMap<string, Food>,
): Macros {
  const sum = { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
  for (const c of food.components ?? []) {
    const f = byId.get(c.foodId);
    if (!f || f.deletedAt != null || f.components?.length) continue;
    const s = scaleFood(f, c.amount, c.unit);
    sum.cal += s.macros.cal;
    sum.proteinG += s.macros.proteinG;
    sum.fatG += s.macros.fatG;
    sum.carbsG += s.macros.carbsG;
  }
  return sum;
}

// A combo with its macros (one serving: the batch over its servings), allergens and component names filled in; any
// other food as it is. A cooked weight gives the serving its size, so grams scale. One unpublished component makes the
// combo's allergens null: a partial list would read as the whole one. So warnings take allergenFacts from the
// STORED row: on this one, a null has already dropped the known tags.
export function resolveFood(f: Food, byId: ReadonlyMap<string, Food>): Food {
  if (!f.components?.length) return f;
  const a = allergenFacts(f, byId);
  const m = comboMacros(f, byId);
  const n = f.batchServings ?? 1;
  return {
    ...f,
    cal: m.cal / n,
    proteinG: m.proteinG / n,
    fatG: m.fatG / n,
    carbsG: m.carbsG / n,
    ...(f.cookedWeightG != null && { servingSize: f.cookedWeightG / n, servingUnit: 'g' as const }),
    components: f.components.map((c) => {
      const name = byId.get(c.foodId)?.name;
      return name ? { ...c, name } : c;
    }),
    basis: 'per_serving',
    allergens: a.unpublished ? null : a.tags,
  };
}

// The library with its combos filled in (derived on read, so nothing goes stale).
export function resolveFoods(foods: readonly Food[]): Food[] {
  const byId = new Map(foods.map((f) => [f.id, f]));
  return foods.map((f) => resolveFood(f, byId));
}

const basisUnit = (f: Pick<Food, 'basis'>): 'g' | 'ml' | 'serving' =>
  f.basis === 'per_100g' ? 'g' : f.basis === 'per_100ml' ? 'ml' : 'serving';

export interface Scaled {
  macros: Macros;
  amount: number;
  unit: FoodUnit;
  assumptions: string[];
  low: boolean;
  factor: number; // the macros' multiple of the basis
  noSize: boolean; // mass or volume of a per-serving food with no serving size, counted as one serving
}

// A food's macros at an amount, with what was assumed. `amount` null → the food's default, else one serving
// (or 100 g / ml). Mass against a volume basis (or the reverse) scales 1:1 and says so.
export function scaleFood(
  f: Pick<Food, 'basis' | 'servingSize' | 'servingUnit' | 'defaultAmount' | 'name'> & Macros,
  amount: number | null | undefined,
  unit: FoodUnit | null | undefined,
): Scaled {
  const assumptions: string[] = [];
  let low = false;
  let noSize = false;
  const bu = basisUnit(f);
  let amt = amount ?? null;
  let u: FoodUnit | null = unit ?? null;
  if (amt == null) {
    if (f.defaultAmount != null) {
      amt = f.defaultAmount;
      u = bu === 'serving' ? 'serving' : bu;
      assumptions.push(`the usual amount, ${fmtAmount(amt, u)}`);
    } else if (bu === 'serving' || f.servingSize == null) {
      amt = bu === 'serving' ? 1 : 100;
      u = bu === 'serving' ? 'serving' : bu;
      assumptions.push(`assumed ${fmtAmount(amt, u)}`);
      low = bu !== 'serving';
    } else {
      amt = f.servingSize;
      u = bu;
      assumptions.push(`assumed one serving, ${fmtAmount(amt, u)}`);
    }
  }
  u ??= bu === 'serving' ? 'serving' : bu;
  let factor: number;
  if (bu === 'serving') {
    if (u === 'serving' || u === 'piece') factor = amt;
    else if (f.servingSize != null && f.servingSize > 0) {
      if (f.servingUnit && f.servingUnit !== u) {
        assumptions.push(`read ${u} as ${f.servingUnit} 1:1`);
        low = true;
      }
      factor = amt / f.servingSize;
    } else {
      factor = 1;
      noSize = true;
      assumptions.push(`no serving size known, counted as one serving`);
      low = true;
    }
  } else {
    let metric: number;
    if (u === 'g' || u === 'ml') {
      if (u !== bu) {
        assumptions.push(`read ${u} as ${bu} 1:1`);
        low = true;
      }
      metric = amt;
    } else if (f.servingSize != null && f.servingSize > 0) {
      metric = amt * f.servingSize;
    } else if (f.defaultAmount != null) {
      metric = amt * f.defaultAmount;
      assumptions.push(`one ${u} read as the usual ${fmtAmount(f.defaultAmount, bu)}`);
      low = true;
    } else {
      metric = amt * 100;
      assumptions.push(`one ${u} read as 100 ${bu}`);
      low = true;
    }
    factor = metric / 100;
  }
  return {
    macros: {
      cal: f.cal * factor,
      proteinG: f.proteinG * factor,
      fatG: f.fatG * factor,
      carbsG: f.carbsG * factor,
    },
    amount: amt,
    unit: u,
    assumptions,
    low,
    factor,
    noSize,
  };
}

// The refusal (and quick add's preview) for a saved dish logged by weight with nothing to weigh it against.
export const noCookedWeight = (name: string): string =>
  `${name} has no cooked weight: log it in servings, or save its cooked weight`;

export function fmtAmount(n: number, unit: FoodUnit): string {
  const v = Math.round(n * 10) / 10;
  if (unit === 'g' || unit === 'ml') return `${v} ${unit}`;
  return `${v} ${unit}${v === 1 ? '' : 's'}`;
}

// Search: usuals first (by their order), then by match quality, then name. An empty query lists the library.
export function searchFoodList(foods: readonly Food[], q: FoodSearch): Food[] {
  const limit = Math.min(Math.max(q.limit ?? 20, 1), FUEL_LIMITS.searchLimit);
  const qw = wordsOf(q.query ?? '');
  const place = q.place ? normText(q.place) : null;
  const scored: { f: Food; score: number }[] = [];
  for (const f of foods) {
    if (f.deletedAt != null || f.archived) continue;
    if (q.kind && f.kind !== q.kind) continue;
    if (place && !normText(`${f.place ?? ''} ${f.brand ?? ''}`).includes(place)) continue;
    const hay = new Set(wordsOf(`${f.name} ${f.brand ?? ''} ${f.place ?? ''}`));
    let score = 0;
    if (qw.length) {
      const hit = qw.filter((w) => hay.has(w) || [...hay].some((h) => h.startsWith(w))).length;
      if (hit < qw.length) continue;
      score = normText(f.name) === qw.join(' ') ? 3 : 2;
    }
    scored.push({ f, score });
  }
  return scored
    .sort(
      (a, b) =>
        Number(b.f.isUsual) - Number(a.f.isUsual) ||
        (a.f.isUsual && b.f.isUsual ? a.f.usualOrder - b.f.usualOrder : 0) ||
        b.score - a.score ||
        a.f.name.localeCompare(b.f.name),
    )
    .slice(0, limit)
    .map((x) => x.f);
}

export const listUsualFoods = (foods: readonly Food[]): Food[] =>
  foods
    .filter((f) => f.isUsual && f.deletedAt == null && !f.archived)
    .sort((a, b) => a.usualOrder - b.usualOrder || a.name.localeCompare(b.name));

// --- validation (the refusal text is part of the contract) -----------------

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const macroOk = (n: unknown) => finite(n) && n >= 0 && n <= FUEL_LIMITS.macroMax;
export const CONF: readonly FuelConfidence[] = ['high', 'medium', 'low'];
// A model can send any string: every enum field is checked against its values before it is stored or scaled.
const ENUMS = {
  unit: FOOD_UNITS,
  meal: FUEL_MEALS,
  source: FOOD_SOURCES,
  loggedBy: FUEL_LOGGED_BY,
  kind: FOOD_KINDS,
  servingUnit: SERVING_UNITS,
} as const;
export function checkEnum(field: keyof typeof ENUMS, v: unknown): void {
  if (v != null && !(ENUMS[field] as readonly unknown[]).includes(v))
    throw new Error(`${field} must be one of ${ENUMS[field].join(', ')}`);
}
// 2000-01-01T00:00Z in ms: an eatenAt below it is almost surely epoch seconds, which would file the food in 1970.
const EATEN_AT_MIN = 946_684_800_000;
const DAY_MS = 86_400_000;
export function checkEatenAt(ms: unknown, now: number): void {
  if (ms == null) return;
  if (!(finite(ms) && ms >= EATEN_AT_MIN && ms <= now + DAY_MS))
    throw new Error('eatenAt must be epoch milliseconds, after 2000 and not in the future');
}

export function checkDay(day: string): void {
  if (!isDayKey(day)) throw new Error(`Invalid day "${day}" (YYYY-MM-DD)`);
}

export function checkTags(tags: readonly string[] | null | undefined): void {
  if (tags == null) return;
  if (tags.length > FUEL_LIMITS.allergens)
    throw new Error(`At most ${FUEL_LIMITS.allergens} allergen tags`);
  for (const t of tags)
    if (typeof t !== 'string' || !foldTag(t) || t.length > FUEL_LIMITS.allergenTag)
      throw new Error(`Invalid allergen tag "${String(t)}"`);
}

export function checkFoodInput(f: FoodInput): void {
  if (!f.name?.trim()) throw new Error('A food needs a name');
  if (f.name.length > FUEL_LIMITS.name)
    throw new Error(`Food name over ${FUEL_LIMITS.name} characters`);
  if (!['per_serving', 'per_100g', 'per_100ml'].includes(f.basis))
    throw new Error('basis must be per_serving, per_100g or per_100ml');
  for (const k of ['cal', 'proteinG', 'fatG', 'carbsG'] as const)
    if (!macroOk(f[k]))
      throw new Error(`${MACRO_WORDS[k]} must be a number from 0 to ${FUEL_LIMITS.macroMax}`);
  if (f.confidence != null && !CONF.includes(f.confidence))
    throw new Error('confidence must be high, medium or low');
  checkEnum('kind', f.kind);
  checkEnum('servingUnit', f.servingUnit);
  checkEnum('source', f.source);
  if ((f.notes ?? '').length > FUEL_LIMITS.note)
    throw new Error(`Notes over ${FUEL_LIMITS.note} characters`);
  if (f.servingSize != null && !(finite(f.servingSize) && f.servingSize > 0))
    throw new Error('servingSize must be above 0');
  if (f.defaultAmount != null && !(finite(f.defaultAmount) && f.defaultAmount > 0))
    throw new Error('defaultAmount must be above 0');
  if (f.components && f.components.length > FUEL_LIMITS.components)
    throw new Error(`A combo has at most ${FUEL_LIMITS.components} components`);
  for (const c of f.components ?? []) {
    if (!c.foodId || !(finite(c.amount) && c.amount > 0 && c.amount <= FUEL_LIMITS.amountMax))
      throw new Error(
        `A combo component needs a foodId and an amount from above 0 to ${FUEL_LIMITS.amountMax}`,
      );
    checkEnum('unit', c.unit);
  }
  for (const k of ['batchServings', 'cookedWeightG'] as const) {
    const v = f[k];
    if (v != null && !(finite(v) && v > 0 && v <= FUEL_LIMITS.amountMax))
      throw new Error(`${k} must be above 0 and at most ${FUEL_LIMITS.amountMax}`);
  }
  checkTags(f.allergens);
}

export function checkLogItem(it: LogFoodItem): void {
  if (!it.foodId && !it.name?.trim()) throw new Error('Each item needs a foodId or a name');
  if ((it.name ?? '').length > FUEL_LIMITS.name)
    throw new Error(`Item name over ${FUEL_LIMITS.name} characters`);
  if ((it.amountText ?? '').length > FUEL_LIMITS.amountText)
    throw new Error(`amountText over ${FUEL_LIMITS.amountText} characters`);
  if ((it.note ?? '').length > FUEL_LIMITS.note)
    throw new Error(`Note over ${FUEL_LIMITS.note} characters`);
  if (
    it.fractionEaten != null &&
    !(finite(it.fractionEaten) && it.fractionEaten > 0 && it.fractionEaten <= 1)
  )
    throw new Error('fractionEaten must be above 0 and at most 1');
  if (
    it.amount != null &&
    !(finite(it.amount) && it.amount > 0 && it.amount <= FUEL_LIMITS.amountMax)
  )
    throw new Error(`amount must be above 0 and at most ${FUEL_LIMITS.amountMax}`);
  checkEnum('unit', it.unit);
  checkEnum('meal', it.meal);
  checkEnum('source', it.source);
  for (const k of ['cal', 'proteinG', 'fatG', 'carbsG'] as const)
    if (it[k] != null && !macroOk(it[k]))
      throw new Error(`${MACRO_WORDS[k]} must be a number from 0 to ${FUEL_LIMITS.macroMax}`);
  if (!it.foodId && (it.cal == null || it.proteinG == null || it.fatG == null || it.carbsG == null))
    throw new Error(
      `"${it.name ?? ''}" is not in the library: give cal, proteinG, fatG and carbsG`,
    );
  if (it.confidence != null && !CONF.includes(it.confidence))
    throw new Error('confidence must be high, medium or low');
  checkTags(it.allergens);
}

export function checkTargetsInput(t: TargetsInput, live: NutritionTargets | null): Macros {
  checkDay(t.effectiveFrom);
  for (const k of ['cal', 'proteinG', 'fatG', 'carbsG'] as const)
    if (t[k] != null && !(finite(t[k]) && t[k] >= 0 && t[k] <= FUEL_LIMITS.macroMax))
      throw new Error(`${MACRO_WORDS[k]} must be a number from 0 to ${FUEL_LIMITS.macroMax}`);
  if (
    t.steps != null &&
    !(Number.isInteger(t.steps) && t.steps >= 0 && t.steps <= FUEL_LIMITS.stepsMax)
  )
    throw new Error(`steps must be a whole number from 0 to ${FUEL_LIMITS.stepsMax}`);
  const g = t.fluxDaysPerWeek;
  if (g != null && !(Number.isInteger(g) && g >= 0 && g <= FUEL_LIMITS.fluxGoalMax))
    throw new Error(`fluxDaysPerWeek must be a whole number from 0 to ${FUEL_LIMITS.fluxGoalMax}`);
  if ((t.note ?? '').length > FUEL_LIMITS.note)
    throw new Error(`Note over ${FUEL_LIMITS.note} characters`);
  const m = {
    cal: t.cal ?? live?.cal,
    proteinG: t.proteinG ?? live?.proteinG,
    fatG: t.fatG ?? live?.fatG,
    carbsG: t.carbsG ?? live?.carbsG,
  };
  if (m.cal == null || m.proteinG == null || m.fatG == null || m.carbsG == null)
    throw new Error('The first targets need cal, protein, fat and carbs');
  return m as Macros;
}

// The Shortcut may send "8,123", "8123.0" or a fractional sum: a finite count rounds, thousands separators
// drop. Only a comma in a thousands group is a separator: "8123,0" (a comma decimal) is refused, never 81230.
export function checkSteps(steps: unknown): number {
  const s = typeof steps === 'string' ? steps.trim() : null;
  const t =
    s !== null && /^\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?$/.test(s) ? s.replace(/[,\s]/g, '') : s;
  const raw = t !== null && /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : steps;
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : raw;
  if (!(typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= FUEL_LIMITS.stepsMax))
    throw new Error(`steps must be a whole number from 0 to ${FUEL_LIMITS.stepsMax}`);
  return n;
}
