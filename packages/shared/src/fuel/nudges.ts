import { daysBetween, fmtClock12 } from '../dates';
import { WEIGH_IN_DUE_DAYS } from './bodyTypes';
import { dayTotals, targetsOn } from './calc';
import { userClockOf } from './nudgeTimes';
import { suggestFoods } from './suggest';
import type { FoodGap } from './suggest';
import type { Food, FoodDay, FoodEntry, NutritionProfile, NutritionTargets } from './types';

// What Fuel's nudges say, and whether they go (docs/areas/fuel → Nudges). Pure: the poller
// (lambdas/src/push/fuelNudges.ts) reads the rows and asks. Each needs its own reason to go; null is nothing to say.
export interface NudgeCopy {
  title: string;
  body: string;
}
export interface FuelDayFacts {
  day: string;
  targets: readonly NutritionTargets[]; // tombstones included
  entries: readonly FoodEntry[]; // the day's, tombstones included
  meta: Pick<FoodDay, 'partial'> | null;
}
const liveOf = (x: FuelDayFacts) => x.entries.filter((e) => e.deletedAt == null);

// Nothing eaten or logged since `since` (fuelLogSince). Needs a live target: without one Fuel isn't in use.
export function logFoodCopy(x: FuelDayFacts, since: number): NudgeCopy | null {
  if (!targetsOn(x.targets, x.day)) return null;
  const live = liveOf(x);
  if (live.some((e) => (e.eatenAt ?? 0) >= since || e.createdAt >= since)) return null;
  return {
    title: 'Log food',
    body: live.length
      ? `Nothing logged since ${fmtClock12(userClockOf(since))}`
      : 'Nothing logged today',
  };
}

// The evening nudge: what is left to the day's calorie minimum and its protein target, and usual foods that
// would cover it. It goes whatever the Log food one did, and with nothing logged too.
export const FUEL_PROTEIN_SHORT_G = 30;
export const FUEL_CAL_SHORT = 100;
export const FOOD_LEFT_BODY_MAX = 160; // a lock screen's few lines
const FOOD_NAME_MAX = 28;

export interface FoodLeft extends FoodGap {
  nothing: boolean; // nothing logged all day
}
// What the day is short by, each past its own threshold, or null. Calories only against a minimum: a day under
// its target but over its minimum is fine. Quiet on a day the user marked partial; the auto rule (under 1,000 cal)
// doesn't hold it back, since a light day is the one it is for.
export function foodLeft(x: FuelDayFacts): FoodLeft | null {
  const target = targetsOn(x.targets, x.day);
  if (!target || x.meta?.partial === true) return null;
  const live = liveOf(x);
  const totals = dayTotals(live);
  const cal = Math.round((target.calFloor ?? 0) - totals.cal);
  const proteinG = Math.round(target.proteinG - totals.proteinG);
  const gap = {
    cal: cal >= FUEL_CAL_SHORT ? cal : 0,
    proteinG: proteinG >= FUEL_PROTEIN_SHORT_G ? proteinG : 0,
  };
  return gap.cal || gap.proteinG ? { ...gap, nothing: live.length === 0 } : null;
}

const n = (x: number) => x.toLocaleString('en-US');
// By code points, so an emoji at the cut isn't split.
const clipName = (s: string) => {
  const c = Array.from(s);
  return c.length <= FOOD_NAME_MAX
    ? s
    : `${c
        .slice(0, FOOD_NAME_MAX - 1)
        .join('')
        .trimEnd()}…`;
};

export function foodLeftCopy(
  left: FoodLeft,
  foods: readonly Food[],
  profile: Pick<NutritionProfile, 'allergens' | 'allergenNotes'> | null,
): NudgeCopy {
  const gap = [
    ...(left.cal ? [`${n(left.cal)} cal to your minimum`] : []),
    ...(left.proteinG ? [`${n(left.proteinG)} g protein to go${left.cal ? '' : ' today'}`] : []),
  ].join(', ');
  const start = `${left.nothing ? 'Nothing logged today. ' : ''}${gap}`;
  // Too long for a lock screen: choose again from fewer foods, so "would cover it" stays true of those named.
  for (let most = 3; most > 0; most--) {
    const pick = suggestFoods(foods, profile, left, most);
    if (!pick) break;
    const body = `${start}: ${pick.names.map(clipName).join(' + ')} ${pick.covers ? 'would cover it' : 'gets you closer'}`;
    if (Array.from(body).length <= FOOD_LEFT_BODY_MAX) return { title: 'Fuel', body };
  }
  return { title: 'Fuel', body: start };
}

// Every day from WEIGH_IN_DUE_DAYS after the last weigh-in until the next one, with no last day (Home's line stops
// after two weeks: weighInDue). Never weighed isn't nudged. No weight in the text: a lock screen shows it.
export function weighInCopy(lastDay: string | null, day: string): NudgeCopy | null {
  const days = lastDay ? daysBetween(lastDay, day) : 0;
  return days >= WEIGH_IN_DUE_DAYS
    ? { title: 'Weigh in', body: `No weigh-in for ${days} days` }
    : null;
}
