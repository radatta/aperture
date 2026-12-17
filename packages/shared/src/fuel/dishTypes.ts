// A dish's ingredient lines (docs/areas/fuel/recipes.md): as stored on a logged entry, as sent when logging, and
// as patched afterwards.
import type { FoodUnit, FuelConfidence, Macros } from './types';

// One ingredient of a logged dish. Its numbers are for the whole portion, before the entry's fractionEaten.
// Unknowns are null, never undefined: the Dynamo client drops undefined and the memory store keeps it.
export interface EntryIngredient extends Macros {
  id: string; // unique within the entry
  foodId: string | null; // the library food it came from, when any
  name: string;
  amount: number | null;
  unit: FoodUnit | null;
  amountText: string;
  confidence: FuelConfidence;
  allergens: string[] | null; // null = not published
}

// Logging: the full list of a one-off dish, or, on a saved dish, only what differs in this portion (amount 0
// leaves an ingredient out; one the dish doesn't have is added).
export interface LogIngredient extends Partial<Macros> {
  id?: string;
  foodId?: string;
  name?: string;
  amount?: number;
  unit?: FoodUnit;
  amountText?: string;
  confidence?: FuelConfidence;
  allergens?: string[];
}

export interface IngredientPatch {
  set?: (Partial<Macros> & {
    id: string;
    name?: string;
    amount?: number;
    unit?: FoodUnit;
    amountText?: string;
  })[];
  add?: LogIngredient[];
  remove?: string[]; // line ids
}
