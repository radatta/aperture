// Which usual foods the evening nudge names (docs/areas/fuel → Nudges). Pure: 1 to 3 usuals at their usual amount
// that close what the day is short by, or come nearest. Never a food whose allergens hit the profile's, nor one
// whose allergens aren't known while the profile lists any.
import { allergenFacts, allergenHits, listUsualFoods, resolveFoods, scaleFood } from './foods';
import type { Food, NutritionProfile } from './types';

export interface FoodGap {
  cal: number; // 0: not short
  proteinG: number;
}
export interface FoodPick {
  names: string[]; // in the usuals' order
  covers: boolean; // together they close every gap
}

const SUGGEST_FROM = 40; // the first usuals tried: every set of 3 is about 10,000
const SUGGEST_MAX = 3;

export function suggestFoods(
  foods: readonly Food[],
  profile: Pick<NutritionProfile, 'allergens' | 'allergenNotes'> | null,
  gap: FoodGap,
  most = SUGGEST_MAX,
): FoodPick | null {
  if (gap.cal <= 0 && gap.proteinG <= 0) return null;
  const live = new Map(foods.filter((f) => f.deletedAt == null).map((f) => [f.id, f]));
  const avoid = profile?.allergens ?? [];
  const careful = avoid.length > 0 || !!profile?.allergenNotes.trim();
  const safe = (f: Food) => {
    const facts = allergenFacts(live.get(f.id)!, live);
    return !allergenHits(facts.tags, avoid).length && !(careful && facts.unpublished);
  };
  // Resolved: a stored combo's own macros are blank until its parts are summed.
  const from = listUsualFoods(resolveFoods(foods))
    .filter(safe)
    .sort((a, b) => a.usualOrder - b.usualOrder || (a.id < b.id ? -1 : 1))
    .map((f) => ({ name: f.name, ...scaleFood(f, null, null).macros }))
    .filter((f) => f.cal > 0 || f.proteinG > 0)
    .slice(0, SUGGEST_FROM);

  // What a set leaves open, as a share of each gap, in thousandths so rounding can't decide a tie.
  const left = (want: number, got: number) =>
    want > 0 ? Math.round((1000 * Math.max(0, want - got)) / want) : 0;
  const none = left(gap.cal, 0) + left(gap.proteinG, 0);
  let best: { at: number[]; short: number; over: number } | null = null;
  const consider = (at: number[]) => {
    const cal = at.reduce((n, i) => n + from[i]!.cal, 0);
    const protein = at.reduce((n, i) => n + from[i]!.proteinG, 0);
    const short = left(gap.cal, cal) + left(gap.proteinG, protein);
    if (short >= none) return; // it helps with nothing
    const over = Math.round(Math.max(0, cal - gap.cal));
    // Least left open, then fewer foods, then fewest calories past the gap; a tie keeps the usuals' order.
    if (
      !best ||
      short < best.short ||
      (short === best.short &&
        (at.length < best.at.length || (at.length === best.at.length && over < best.over)))
    )
      best = { at, short, over };
  };
  const sets = (start: number, at: number[]) => {
    for (let i = start; i < from.length; i++) {
      const next = [...at, i];
      consider(next);
      if (next.length < most) sets(i + 1, next);
    }
  };
  sets(0, []);
  const won = best as { at: number[]; short: number } | null;
  return won && { names: won.at.map((i) => from[i]!.name), covers: won.short === 0 };
}
