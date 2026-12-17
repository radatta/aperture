// parse_food's deterministic parser: natural phrasing → proposed items, matched against the library. It never
// writes and never invents macros: an unknown food comes back with null macros for the caller to supply.
// (A model-backed fallback for unknown or low items in the in-app quick add could sit behind this later.)
import type { Food, FoodUnit, FuelConfidence, ParsedFoodItem, ParseFoodResult } from './types';
import { FUEL_LIMITS } from './types';
import type { AllergenFacts } from './foods';
import { allergenWarnings, noCookedWeight, normText, scaleFood, wordsOf } from './foods';
import { UNIT_PATTERN, toMetric } from './units';

const NUM_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  dozen: 12,
};
const FRACTION_WORDS: Record<string, number> = {
  half: 0.5,
  'a half': 0.5,
  quarter: 0.25,
  'a quarter': 0.25,
  'one quarter': 0.25,
  third: 1 / 3,
  'a third': 1 / 3,
  'one third': 1 / 3,
  'two thirds': 2 / 3,
  'three quarters': 0.75,
  'one half': 0.5,
};

// Mixed first, then a fraction, then a plain number: the plain one would win on the "1" of "1 1/2".
const NUM = String.raw`(\d+\s+\d+\s*/\s*\d+|\d+\s*/\s*\d+|\d+(?:\.\d+)?)`;
const FRACTION_RE = new RegExp(
  String.raw`^(?:ate\s+)?(${Object.keys(FRACTION_WORDS)
    .sort((a, b) => b.length - a.length)
    .join('|')}|\d+\s*/\s*\d+|\d+(?:\.\d+)?\s*%)\s+(?:of\s+)?(?:(?:the|a|an|my)\s+)?`,
  'i',
);
const AMOUNT_RE = new RegExp(
  String.raw`^~?\s*(?:${NUM}|(${Object.keys(NUM_WORDS).join('|')}))\s*(${UNIT_PATTERN})?\b\.?\s*(?:of\s+)?`,
  'i',
);
const TRAILING_RE = new RegExp(String.raw`[\s,(]+~?\s*${NUM}\s*(${UNIT_PATTERN})\)?$`, 'i');
const UNIT_START_RE = new RegExp(String.raw`^(?:(?:a|an)\s+)?(${UNIT_PATTERN})\b`, 'i');

function numOf(s: string): number {
  const t = s.trim();
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const frac = /^(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  return Number(t);
}

const fractionValue = (s: string): number => {
  const t = s.toLowerCase().replace(/\s+/g, ' ').trim();
  if (t in FRACTION_WORDS) return FRACTION_WORDS[t]!;
  if (t.endsWith('%')) return Number(t.slice(0, -1).trim()) / 100;
  return numOf(t);
};

const SEP_RE = /(\s*(?:,|;|\n|\+|\s&\s|\band\b|\bwith\b|\bplus\b)\s*)/i;

// Splits at commas, semicolons, newlines, "+", " & ", "and", "with" and "plus"; `isName` rejoins a run of up to 4
// pieces whose raw text, separators included, is one library food's name, so "rice, cooked" or "beans and
// greens" stays one item while "pears, beans" never becomes a food called "Pears beans".
export function splitFoodText(
  text: string,
  isName: (piece: string) => boolean = () => false,
): string[] {
  const bits = text.split(SEP_RE);
  const parts: string[] = [];
  for (let i = 0; i < bits.length; i += 2) {
    let take = 1;
    for (let k = Math.min(4, (bits.length + 1 - i) / 2); k > 1; k--) {
      if (isName(bits.slice(i, i + 2 * k - 1).join(''))) {
        take = k;
        break;
      }
    }
    parts.push(
      bits
        .slice(i, i + 2 * take - 1)
        .join('')
        .trim(),
    );
    i += 2 * (take - 1);
  }
  return parts.filter(Boolean);
}

interface Pieces {
  usual: boolean;
  fraction: number;
  amount: number | null;
  unit: FoodUnit | null;
  name: string;
}

// One item's words → fraction eaten, "usual", amount + unit (metric), name.
export function parseItemText(raw: string): Pieces {
  let s = raw.trim();
  let fraction = 1;
  let amount: number | null = null;
  let unit: FoodUnit | null = null;
  let usual = false;
  const fm = FRACTION_RE.exec(s);
  if (fm) {
    const rest = s.slice(fm[0].length);
    // "1/2 cup oats", "half a pound of carrots": the fraction is an amount, not a share eaten.
    const um = UNIT_START_RE.exec(rest);
    if (um && !/%/.test(fm[1]!)) {
      const metric = toMetric(fractionValue(fm[1]!), um[1]!);
      if (metric) {
        amount = metric.amount;
        unit = metric.unit;
        s = rest.slice(um[0].length).replace(/^\s*(?:of\s+)?/i, '');
      }
    } else {
      const v = fractionValue(fm[1]!);
      if (v > 0 && v <= 1) {
        fraction = v;
        s = rest;
      }
    }
  }
  const um = /^(?:my\s+)?usual\s+/i.exec(s);
  if (um) {
    usual = true;
    s = s.slice(um[0].length);
  }
  if (amount == null) {
    const am = AMOUNT_RE.exec(s);
    if (am && (am[1] || am[2])) {
      const n = am[1] ? numOf(am[1]) : NUM_WORDS[am[2]!.toLowerCase()]!;
      const rest = s.slice(am[0].length);
      if (rest.trim()) {
        const metric = am[3] ? toMetric(n, am[3]) : null;
        if (metric) ({ amount, unit } = metric);
        else {
          amount = n;
          unit = 'piece';
        }
        s = rest;
      } else if (am[3] && toMetric(1, am[3])?.unit === 'piece') {
        // "2 bars": the count word is the name.
        amount = am[1] ? numOf(am[1]) : NUM_WORDS[am[2]!.toLowerCase()]!;
        unit = 'piece';
        s = am[3];
      }
    }
  }
  if (amount == null) {
    const tm = TRAILING_RE.exec(s);
    if (tm) {
      const metric = toMetric(numOf(tm[1]!), tm[2]!);
      if (metric) {
        ({ amount, unit } = metric);
        s = s.slice(0, tm.index);
      }
    }
  }
  const name = s
    .replace(/^(?:of|the)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { usual, fraction, amount, unit, name };
}

// Library match: exact normalised name (or brand + name) → high; every query word in one food → medium;
// several such foods → low with candidates (usuals first); none → unknown.
const namesExactly = (f: Food, n: string) =>
  normText(f.name) === n || normText(`${f.brand ?? ''} ${f.name}`) === n;
// The rejoin's test: raw text, case and spacing aside, so a separator counts only if the name holds it.
const rawKey = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const namesRaw = (f: Food, k: string) =>
  rawKey(f.name) === k || (!!f.brand && rawKey(`${f.brand} ${f.name}`) === k);

export function matchFood(
  name: string,
  foods: readonly Food[],
  preferUsual: boolean,
): { food: Food | null; confidence: FuelConfidence | 'unknown'; candidates: Food[] } {
  const live = foods.filter((f) => f.deletedAt == null && !f.archived);
  const n = normText(name);
  if (!n) return { food: null, confidence: 'unknown', candidates: [] };
  const exact = live.filter((f) => namesExactly(f, n));
  const pick = (list: Food[]) =>
    [...list].sort(
      (a, b) =>
        Number(b.isUsual) - Number(a.isUsual) ||
        a.name.length - b.name.length ||
        a.id.localeCompare(b.id),
    );
  if (exact.length === 1) return { food: exact[0]!, confidence: 'high', candidates: [] };
  if (exact.length > 1) {
    const ranked = pick(exact);
    return { food: ranked[0]!, confidence: 'medium', candidates: ranked.slice(0, 5) };
  }
  const qw = wordsOf(name);
  const subset = live.filter((f) => {
    const hay = new Set(wordsOf(`${f.brand ?? ''} ${f.name}`));
    return qw.every((w) => hay.has(w));
  });
  if (subset.length === 0) return { food: null, confidence: 'unknown', candidates: [] };
  if (subset.length === 1) return { food: subset[0]!, confidence: 'medium', candidates: [] };
  const ranked = pick(subset);
  const usuals = ranked.filter((f) => f.isUsual);
  if (preferUsual && usuals.length === 1)
    return { food: usuals[0]!, confidence: 'medium', candidates: ranked.slice(0, 5) };
  return { food: ranked[0]!, confidence: 'low', candidates: ranked.slice(0, 5) };
}

const lower = (a: FuelConfidence | 'unknown', b: FuelConfidence): FuelConfidence | 'unknown' => {
  const order = ['unknown', 'low', 'medium', 'high'];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
};

// `foods` must already have combo macros resolved (resolveFoods).
// The amount words of a line, without its name: "yogurt 2 cups" → "2 cups", "a cup of rice" → "a cup".
// Empty when the line names no amount (the entry then shows the scaled amount).
export function amountWords(part: string, name: string): string {
  const i = name ? part.toLowerCase().lastIndexOf(name.toLowerCase()) : -1;
  const rest = i < 0 ? '' : part.slice(0, i) + ' ' + part.slice(i + name.length);
  return rest
    .replace(/\b(?:my\s+)?usual\b/gi, ' ')
    .replace(/(?:\s+(?:of|the|my|an?))+\s*$/i, '') // "half of a" → "half"; "a" alone stays, an amount of one
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseFoodText(
  text: string,
  foods: readonly Food[],
  profileAllergens: readonly string[] = [],
  // The engine passes the stored rows' facts: a combo filled in on read may have lost its known tags.
  factsOf: (f: Food) => AllergenFacts = (f) => ({
    tags: f.allergens ?? [],
    unpublished: f.allergens === null,
  }),
): ParseFoodResult {
  if (text.length > FUEL_LIMITS.parseText)
    throw new Error(`Text over ${FUEL_LIMITS.parseText} characters`);
  const items: ParsedFoodItem[] = [];
  const warnings: ParseFoodResult['warnings'] = [];
  // The parsed name, or (as the item loop falls back) the whole piece less a leading article, so a name that
  // opens with a fraction word ("half and half") still rejoins.
  const isName = (piece: string) =>
    [parseItemText(piece).name, piece.trim().replace(/^(?:a|an|the)\s+/i, '')].some((n) => {
      const k = rawKey(n);
      return !!k && foods.some((f) => f.deletedAt == null && !f.archived && namesRaw(f, k));
    });
  const all = splitFoodText(text, isName);
  const parts = all.slice(0, FUEL_LIMITS.itemsPerLog);
  if (all.length > parts.length)
    warnings.push({
      kind: 'note',
      text: `Only the first ${FUEL_LIMITS.itemsPerLog} of ${all.length} items were read; log the rest separately`,
    });
  for (const part of parts) {
    let p = parseItemText(part);
    let m = matchFood(p.name, foods, p.usual);
    // "a quarter …": a leading fraction word that is part of a food's name, not a share eaten.
    if (p.fraction !== 1 && m.confidence !== 'high') {
      const full = part.trim().replace(/^(?:a|an|the)\s+/i, '');
      const whole = matchFood(full, foods, p.usual);
      if (whole.confidence === 'high') {
        p = { ...p, fraction: 1, amount: null, unit: null, name: full };
        m = whole;
      }
    }
    const assumptions: string[] = [];
    if (m.candidates.length > 1 && m.food)
      assumptions.push(`matched "${m.food.name}" of ${m.candidates.length} candidates`);
    if (!m.food) {
      items.push({
        text: part,
        name: p.name || part,
        foodId: null,
        candidates: [],
        amount: p.amount,
        unit: p.unit,
        amountText: amountWords(part, p.name),
        fractionEaten: p.fraction,
        macros: null,
        confidence: 'unknown',
        assumptions: ['not in the library: supply cal, protein, fat and carbs'],
        allergens: null,
      });
      warnings.push({
        kind: 'unknown_food',
        name: p.name || part,
        text: `"${p.name || part}" is not in the library`,
      });
      continue;
    }
    const scaled = scaleFood(m.food, p.usual && p.amount == null ? null : p.amount, p.unit);
    // A dish logged by weight with no cooked weight is refused: the preview says so and shows no number.
    const refused = scaled.noSize && !!m.food.components?.length;
    assumptions.push(...(refused ? [noCookedWeight(m.food.name)] : scaled.assumptions));
    if (p.fraction !== 1) assumptions.push(`ate ${Math.round(p.fraction * 100)}%`);
    let confidence = lower(m.confidence, m.food.confidence);
    if (scaled.low) confidence = lower(confidence, 'low');
    items.push({
      text: part,
      name: m.food.name,
      foodId: m.food.id,
      candidates: m.candidates.map((c) => ({ id: c.id, name: c.name, brand: c.brand })),
      amount: scaled.amount,
      unit: scaled.unit,
      amountText: amountWords(part, p.name),
      fractionEaten: p.fraction,
      macros: refused ? null : scaled.macros,
      confidence,
      assumptions,
      allergens: m.food.allergens,
    });
    warnings.push(...allergenWarnings(m.food.name, factsOf(m.food), profileAllergens, m.food.id));
  }
  return { items, warnings };
}
