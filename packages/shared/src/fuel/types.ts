// Fuel: food logging (docs/areas/fuel). Shapes shared by the stub, the Lambda, MCP and the page. Energy is
// "cal" in every label; amounts are stored metric (g, ml). A food day is the app day (dayStartHour).
import type { BaseEntity } from '../types';
import type { BodyDayView } from './bodyTypes';
import type { EntryIngredient, IngredientPatch, LogIngredient } from './dishTypes';

export type FoodBasis = 'per_serving' | 'per_100g' | 'per_100ml';
// The enums a caller sends are value lists first, so the type and the runtime check (checkEnum) are one list.
export const FOOD_KINDS = ['packaged', 'restaurant', 'homemade', 'generic', 'combo'] as const;
export type FoodKind = (typeof FOOD_KINDS)[number];
export const FOOD_SOURCES = ['label', 'restaurant', 'usda', 'estimate', 'import'] as const;
export type FoodSource = (typeof FOOD_SOURCES)[number];
export type FuelConfidence = 'high' | 'medium' | 'low';
export const FOOD_UNITS = ['g', 'ml', 'serving', 'piece'] as const;
export type FoodUnit = (typeof FOOD_UNITS)[number];
export const SERVING_UNITS = ['g', 'ml'] as const;
export type ServingUnit = (typeof SERVING_UNITS)[number];
export const FUEL_MEALS = ['morning', 'midday', 'evening', 'night'] as const;
export type FuelMeal = (typeof FUEL_MEALS)[number];
export const FUEL_LOGGED_BY = ['app', 'mcp', 'import'] as const;
export type FuelLoggedBy = (typeof FUEL_LOGGED_BY)[number];
export type FuelStatus = 'hit' | 'close' | 'under' | 'partial';

// The four macros, per basis on a food, per portion on an entry.
export interface Macros {
  cal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
}

export interface FoodComponent {
  foodId: string;
  amount: number; // in the whole batch
  unit: FoodUnit;
  name?: string; // its food's, filled on read; never stored
}

export interface Food extends BaseEntity, Macros {
  name: string;
  brand: string | null;
  kind: FoodKind | null;
  basis: FoodBasis;
  servingLabel: string | null;
  servingSize: number | null; // g or ml of one serving, when known
  servingUnit: ServingUnit | null;
  sugarG: number | null;
  fiberG: number | null;
  sodiumMg: number | null;
  allergens: string[] | null; // null = not published; a combo's are derived on read, like its macros
  source: FoodSource;
  sourceUrl: string | null;
  asOf: string | null;
  confidence: FuelConfidence;
  place: string | null;
  notes: string;
  isUsual: boolean;
  usualOrder: number;
  defaultAmount: number | null; // in the basis's unit: g, ml, or servings
  archived: boolean;
  components: FoodComponent[] | null; // a combo, one level deep; its macros are derived on read
  // A dish's batch (recipes.md): how many servings its components make (null or absent = 1), and what the cooked
  // batch weighs (null or absent = it can't be logged by weight).
  batchServings?: number | null;
  cookedWeightG?: number | null;
}

export interface FoodEntry extends BaseEntity, Macros {
  day: string;
  eatenAt: number | null;
  meal: FuelMeal | null;
  foodId: string | null;
  name: string;
  amountText: string;
  amount: number | null;
  unit: FoodUnit | null;
  fractionEaten: number; // 0..1; eaten = the snapshot macros × this
  source: FoodSource;
  confidence: FuelConfidence;
  loggedBy: FuelLoggedBy;
  seq: number; // order within the day
  transactionId: string | null;
  note: string;
  allergens: string[] | null; // the food's tags at log time
  // A dish's ingredients; absent or null = a single line. The entry's macros are always their sum, so every total
  // reads the entry and never the lines.
  ingredients?: EntryIngredient[] | null;
}

export interface FoodDay {
  day: string;
  partial: boolean | null; // null = the auto rule (under 1000 cal)
  note: string;
  hunger: number | null;
  updatedAt: number;
}

// Clearing a day's meta or steps overwrites the row with its empty value (meta all-null, steps null): the row
// stays, as nothing is hard-deleted (docs/arch/TECH.md §2), and reads treat an empty row as none.
export interface StepsDay {
  day: string;
  steps: number | null;
  updatedAt: number;
}

// A steps row as a post answers it: a post never stores null.
export type PostedSteps = StepsDay & { steps: number };

export interface NutritionTargets extends BaseEntity, Macros {
  effectiveFrom: string;
  steps: number | null;
  // Flux sessions a week the user aims for (0–7), versioned like steps; null = no goal. A row written before
  // the field existed reads null.
  fluxDaysPerWeek: number | null;
  note: string;
}

export interface NutritionProfile {
  heightCm: number | null;
  birthYear: number | null;
  sex: string | null;
  allergens: string[];
  allergenNotes: string;
  dietNotes: string;
  activityNote: string;
  updatedAt: number;
}

// --- views --------------------------------------------------------------

export interface FuelWarning {
  kind: 'allergen' | 'allergens_unpublished' | 'duplicate' | 'unknown_food' | 'note';
  text: string;
  name?: string;
  id?: string;
}

export interface FuelPartial {
  flag: boolean | null;
  auto: boolean; // the under-1000 rule's verdict
  effective: boolean;
}

export interface FuelStats {
  window: number; // days
  from: string;
  to: string;
  daysCounted: number;
  avgCal: number | null;
  avgProteinG: number | null;
  hit: number;
  close: number;
  under: number;
  streak: number;
}

export interface FuelDayView {
  day: string;
  today: boolean;
  entries: FoodEntry[];
  totals: Macros;
  target: (Macros & { steps: number | null; effectiveFrom: string }) | null;
  status: FuelStatus | null;
  partial: FuelPartial;
  remaining: Macros | null; // negative = over
  split: { proteinPct: number; fatPct: number; carbsPct: number } | null;
  note: string;
  hunger: number | null;
  steps: { count: number | null; target: number | null; updatedAt: number | null };
  lastFluxDay: string | null;
  daysSinceFlux: number | null;
  stats: { d7: FuelStats; d30: FuelStats } | null;
  body: BodyDayView; // the day's check-in, weigh-in and activities (body.md)
}

export interface FuelDaySummary {
  day: string;
  totals: Macros;
  target: Macros | null;
  status: FuelStatus | null;
  partial: FuelPartial;
  entryCount: number;
  steps: number | null;
}

// A write's answer: the day after the write, what it made, and anything worth saying.
export interface FuelWriteResult {
  view: FuelDayView;
  created: string[];
  warnings: FuelWarning[];
}

// --- inputs -------------------------------------------------------------

export interface LogFoodItem {
  id?: string; // a client-minted ULID: the write is put-if-absent
  foodId?: string;
  name?: string;
  amount?: number;
  unit?: FoodUnit;
  amountText?: string;
  fractionEaten?: number;
  cal?: number;
  proteinG?: number;
  fatG?: number;
  carbsG?: number;
  source?: FoodSource;
  confidence?: FuelConfidence;
  eatenAt?: number;
  meal?: FuelMeal;
  note?: string;
  allergens?: string[];
  ingredients?: LogIngredient[];
}

export interface LogFoodInput {
  day?: string;
  items: LogFoodItem[];
  loggedBy?: FuelLoggedBy;
}

export interface FoodEntryPatch {
  name?: string;
  amount?: number | null;
  unit?: FoodUnit | null;
  amountText?: string;
  fractionEaten?: number;
  cal?: number;
  proteinG?: number;
  fatG?: number;
  carbsG?: number;
  confidence?: FuelConfidence;
  note?: string;
  eatenAt?: number | null;
  meal?: FuelMeal | null;
  // Re-scale the snapshot from the linked food at the new amount (the "re-estimate" action). On a dish: back to
  // its recipe, dropping one-time changes.
  rescale?: boolean;
  ingredients?: IngredientPatch;
}

export interface FoodDayPatch {
  partial?: boolean | null;
  note?: string;
  hunger?: number | null;
  steps?: number | null; // a number sets it exactly; null clears it
}

export interface FoodInput {
  id?: string;
  name: string;
  brand?: string | null;
  kind?: FoodKind | null;
  basis: FoodBasis;
  servingLabel?: string | null;
  servingSize?: number | null;
  servingUnit?: ServingUnit | null;
  cal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  sugarG?: number | null;
  fiberG?: number | null;
  sodiumMg?: number | null;
  allergens?: string[] | null;
  source?: FoodSource;
  sourceUrl?: string | null;
  asOf?: string | null;
  confidence?: FuelConfidence;
  place?: string | null;
  notes?: string;
  isUsual?: boolean;
  usualOrder?: number;
  defaultAmount?: number | null;
  archived?: boolean;
  components?: FoodComponent[] | null;
  batchServings?: number | null;
  cookedWeightG?: number | null;
}

export interface FoodSearch {
  query?: string;
  place?: string;
  kind?: FoodKind;
  limit?: number;
}

export interface TargetsInput {
  effectiveFrom: string;
  cal?: number;
  proteinG?: number;
  fatG?: number;
  carbsG?: number;
  steps?: number | null;
  fluxDaysPerWeek?: number | null; // a number sets it, null clears it
  note?: string;
}

export interface ProfileInput {
  heightCm?: number | null;
  birthYear?: number | null;
  sex?: string | null;
  allergens?: string[];
  allergenNotes?: string;
  dietNotes?: string;
  activityNote?: string;
}

export interface ParsedFoodItem {
  text: string;
  name: string;
  foodId: string | null;
  candidates: { id: string; name: string; brand: string | null }[];
  amount: number | null;
  unit: FoodUnit | null;
  amountText: string;
  fractionEaten: number;
  macros: Macros | null; // the portion at the parsed amount (eaten = × fractionEaten); null when unknown
  confidence: FuelConfidence | 'unknown';
  assumptions: string[];
  allergens: string[] | null;
}

export interface ParseFoodResult {
  items: ParsedFoodItem[];
  warnings: FuelWarning[];
}

// --- import -------------------------------------------------------------

export interface FuelImportChunk {
  foods?: FoodInput[];
  entries?: (LogFoodItem & { id: string; day: string; seq: number })[];
  days?: { day: string; partial: boolean | null; note: string }[];
  targets?: (TargetsInput & { id: string })[];
  profile?: ProfileInput | null;
  dryRun?: boolean;
}

export interface FuelImportCreated {
  foods: string[];
  targets: string[];
  entries: { day: string; id: string }[];
}

export interface FuelImportResult {
  foods: { created: number; updated: number; unchanged: number; deletedEarlier: number };
  entries: { created: number; unchanged: number; deletedEarlier: number };
  days: { written: number; unchanged: number };
  targets: { created: number; unchanged: number };
  profile: 'written' | 'unchanged' | 'none';
  // What this call made, by kind — an entry with its day, since an entry's key needs it (the dev check's
  // recorder files each by kind, scripts/src/devcheck/recorder.ts).
  created: FuelImportCreated;
  warnings: FuelWarning[];
}

// --- limits -------------------------------------------------------------

export const FUEL_LIMITS = {
  itemsPerLog: 25,
  entriesPerDay: 100,
  rangeDays: 92,
  foods: 1000,
  importRows: 200,
  name: 120,
  amountText: 80,
  note: 500,
  stepsMax: 200_000,
  fluxGoalMax: 7, // Flux days a week
  components: 20, // in a saved dish, and ingredients in a logged one
  dishLinesPerDay: 200, // ingredients over a day's live entries
  allergens: 30,
  allergenTag: 40,
  macroMax: 20_000,
  amountMax: 100_000, // g, ml, servings or pieces in one entry
  parseText: 1000,
  searchLimit: 50,
} as const;

// Status bounds, against the calorie target live that day.
export const FUEL_HIT = 0.97;
export const FUEL_CLOSE = 0.85;
export const FUEL_PARTIAL_BELOW_CAL = 1000;

// --- The steps route (POST /api/steps, docs/areas/fuel/steps-shortcut.md) ----
// An iPhone Shortcut posts HealthKit's day total with a `health` token. A guard per token per UTC day, like
// capture's: past it, 429 and nothing written. The body is two fields.
export const STEPS_DAILY_CAP = 200;
export const STEPS_BODY_MAX = 1_024;

export interface StepsRequest {
  date: string; // YYYY-MM-DD, the calendar day HealthKit counted
  steps: number | string; // a Shortcut's number field may arrive as text
}
// 200: the day's stored count — the higher of what was there and what came, so a late or repeated post never
// lowers it.
export interface StepsResult {
  date: string;
  steps: number;
  text: string;
}
// Any other answer. The route never answers 404 (CloudFront would turn it into the app's page).
export interface StepsError {
  error: string;
  text: string;
}
export const STEPS_TEXT = {
  method: 'Aperture steps needs a POST.',
  tooLarge: 'That body is too large for Aperture steps.',
  unauthorized: "Aperture: this health token isn't valid. Make a new one in Settings.",
  path: "Aperture: the Shortcut's URL isn't the steps address. Check it in Settings.",
  body: 'Aperture needs {"date": "YYYY-MM-DD", "steps": a whole number}.',
  cap: 'Daily steps limit reached for this token. Nothing was saved.',
  busy: 'Aperture was busy and nothing was saved. It will catch up on the next run.',
  error: 'Aperture hit an error saving steps.',
} as const;
export const stepsSavedText = (date: string, steps: number) =>
  `Steps for ${date}: ${steps.toLocaleString('en-US')}.`;

// A post the engine refuses for what it says (a bad number, a day outside the window): 422 at the edge.
export class FuelInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FuelInputError';
  }
}
