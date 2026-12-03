import type { FuelNudgeKind } from '../reminders';
import { fmtClock12 } from '../dates';
import { dayTotals, targetsOn } from './calc';
import type { FoodDay, FoodEntry, NutritionTargets } from './types';

// Fuel's two evening nudges (docs/areas/fuel → Nudges): whether one goes, and what it says. Pure: the poller
// (lambdas/src/push/fuelNudges.ts) reads the targets and the day and asks.
export const FUEL_LOG_SINCE = '14:00'; // "nothing logged since": eaten or logged at or after this
export const FUEL_PROTEIN_SHORT_G = 30;

export interface FuelNudgeInput {
  day: string;
  targets: readonly NutritionTargets[]; // tombstones included
  entries: readonly FoodEntry[]; // the day's, tombstones included
  meta: Pick<FoodDay, 'partial'> | null;
  since: number; // FUEL_LOG_SINCE on the day, as an epoch
}

// A nudge needs a live target on the day: without one Fuel isn't in use. Null: nothing to say.
export function fuelNudgeCopy(
  kind: FuelNudgeKind,
  x: FuelNudgeInput,
): { title: string; body: string } | null {
  const target = targetsOn(x.targets, x.day);
  if (!target) return null;
  const live = x.entries.filter((e) => e.deletedAt == null);
  if (kind === 'fuelLog') {
    if (live.some((e) => (e.eatenAt ?? 0) >= x.since || e.createdAt >= x.since)) return null;
    return {
      title: 'Log food',
      body: live.length
        ? `Nothing logged since ${fmtClock12(FUEL_LOG_SINCE)}`
        : 'Nothing logged today',
    };
  }
  // Protein: only on a day with something logged and not marked partial by the user, short by
  // FUEL_PROTEIN_SHORT_G or more. The auto rule (under 1,000 cal) doesn't hold it back: at 20:30 a light day
  // is the one the nudge is for.
  if (!live.length || x.meta?.partial === true) return null;
  const totals = dayTotals(live);
  const short = Math.round(target.proteinG - totals.proteinG);
  if (short < FUEL_PROTEIN_SHORT_G) return null;
  return { title: 'Protein', body: `${short} g protein to go today` };
}
