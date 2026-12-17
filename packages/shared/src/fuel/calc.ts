// The Fuel calculations — one module for the stub, the Lambda, MCP and the page, so every surface shows the
// same numbers (docs/areas/fuel → Calculations). Nothing stores a total: a day is derived from its entries.
import { addDays, dayKeyInZone, zonedDayTime } from '../dates';
import type {
  FoodDay,
  FoodEntry,
  FuelDaySummary,
  FuelMeal,
  FuelPartial,
  FuelStats,
  FuelStatus,
  Macros,
  NutritionTargets,
} from './types';
import { FUEL_CLOSE, FUEL_HIT, FUEL_PARTIAL_BELOW_CAL } from './types';

export const round1 = (n: number): number => Math.round(n * 10) / 10;
export const ZERO_MACROS: Macros = { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 };

// What was eaten of an entry: its portion snapshot × the fraction eaten.
export const eatenOf = (e: Macros & { fractionEaten: number }): Macros => ({
  cal: e.cal * e.fractionEaten,
  proteinG: e.proteinG * e.fractionEaten,
  fatG: e.fatG * e.fractionEaten,
  carbsG: e.carbsG * e.fractionEaten,
});

export const roundMacros = (m: Macros): Macros => ({
  cal: Math.round(m.cal),
  proteinG: round1(m.proteinG),
  fatG: round1(m.fatG),
  carbsG: round1(m.carbsG),
});

export function dayTotals(entries: readonly (Macros & { fractionEaten: number })[]): Macros {
  const sum = { ...ZERO_MACROS };
  for (const e of entries) {
    const x = eatenOf(e);
    sum.cal += x.cal;
    sum.proteinG += x.proteinG;
    sum.fatG += x.fatG;
    sum.carbsG += x.carbsG;
  }
  return roundMacros(sum);
}

// The targets version live on `day`: the last effectiveFrom at or before it, a tie to the later id.
export function targetsOn(
  versions: readonly NutritionTargets[],
  day: string,
): NutritionTargets | null {
  let best: NutritionTargets | null = null;
  for (const v of versions) {
    if (v.deletedAt != null || v.effectiveFrom > day) continue;
    if (
      !best ||
      v.effectiveFrom > best.effectiveFrom ||
      (v.effectiveFrom === best.effectiveFrom && v.id > best.id)
    )
      best = v;
  }
  return best;
}

// An explicit flag wins; otherwise a day under 1000 cal is partial (an empty day included).
export function partialOf(flag: boolean | null, totalCal: number): FuelPartial {
  const auto = totalCal < FUEL_PARTIAL_BELOW_CAL;
  return { flag, auto, effective: flag ?? auto };
}

// Calories only: protein is shown beside it and never blocks a hit. No target → no status. `floor` is the day's
// calorie minimum, given only once the day is over (floorOf): under it a day reads `below` whatever its share.
export function statusOf(
  totalCal: number,
  targetCal: number | null,
  partial: boolean,
  floor: number | null = null,
): FuelStatus | null {
  if (partial) return 'partial';
  if (targetCal == null || targetCal <= 0) return null;
  if (floor != null && totalCal < floor) return 'below';
  const r = totalCal / targetCal;
  return r >= FUEL_HIT ? 'hit' : r >= FUEL_CLOSE ? 'close' : 'under';
}

// The minimum a day is judged by: none while the app day is still open.
export const floorOf = (
  t: Pick<NutritionTargets, 'calFloor'> | null,
  day: string,
  today: string,
): number | null => (day < today ? (t?.calFloor ?? null) : null);

export const remainingOf = (target: Macros, totals: Macros): Macros =>
  roundMacros({
    cal: target.cal - totals.cal,
    proteinG: target.proteinG - totals.proteinG,
    fatG: target.fatG - totals.fatG,
    carbsG: target.carbsG - totals.carbsG,
  });

// Share of calories from each macro (4, 9, 4 cal per gram), whole percents; null on an empty day.
export function macroSplitOf(
  t: Macros,
): { proteinPct: number; fatPct: number; carbsPct: number } | null {
  const p = t.proteinG * 4;
  const f = t.fatG * 9;
  const c = t.carbsG * 4;
  const all = p + f + c;
  if (all <= 0) return null;
  return {
    proteinPct: Math.round((p / all) * 100),
    fatPct: Math.round((f / all) * 100),
    carbsPct: Math.round((c / all) * 100),
  };
}

// `today` (the app day) turns the calorie minimum on for the days before it. Left out, a day keeps the plain
// ladder: the body patterns compare days by their share of the target (bodyPatterns.ts).
export function summarizeDay(
  day: string,
  entries: readonly FoodEntry[],
  meta: Pick<FoodDay, 'partial'> | null,
  targets: readonly NutritionTargets[],
  steps: number | null = null,
  today: string | null = null,
): FuelDaySummary {
  const live = entries.filter((e) => e.deletedAt == null);
  const totals = dayTotals(live);
  const t = targetsOn(targets, day);
  const partial = partialOf(meta?.partial ?? null, totals.cal);
  return {
    day,
    totals,
    target: t ? { cal: t.cal, proteinG: t.proteinG, fatG: t.fatG, carbsG: t.carbsG } : null,
    status: statusOf(
      totals.cal,
      t?.cal ?? null,
      partial.effective,
      today === null ? null : floorOf(t, day, today),
    ),
    partial,
    entryCount: live.length,
    steps,
  };
}

// Rolling stats over the `window` days ending at `to` (inclusive). Partial days are left out entirely: no
// average, no count, and they neither extend nor break the streak. An `under` or `below` day breaks it; a day
// with no target is skipped like a partial one.
export function rollingStats(
  summaries: readonly FuelDaySummary[],
  window: number,
  to: string,
): FuelStats {
  const from = addDays(to, -(window - 1));
  const byDay = new Map(summaries.map((s) => [s.day, s]));
  let cal = 0;
  let protein = 0;
  let counted = 0;
  const tally = { hit: 0, close: 0, under: 0, below: 0 };
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const s = byDay.get(d);
    if (!s || s.partial.effective) continue;
    counted++;
    cal += s.totals.cal;
    protein += s.totals.proteinG;
    if (s.status && s.status !== 'partial') tally[s.status]++;
  }
  let streak = 0;
  for (let d = to; d >= from; d = addDays(d, -1)) {
    const s = byDay.get(d);
    if (!s || s.partial.effective || s.status == null) continue;
    if (s.status === 'under' || s.status === 'below') break;
    streak++;
  }
  return {
    window,
    from,
    to,
    daysCounted: counted,
    avgCal: counted ? Math.round(cal / counted) : null,
    avgProteinG: counted ? round1(protein / counted) : null,
    ...tally,
    streak,
  };
}

// The app day an instant belongs to (the existing day-start setting): 01:30 is still the previous day.
export const entryDay = (epochMs: number, timeZone: string, dayStartHour: number): string =>
  dayKeyInZone(epochMs, timeZone, dayStartHour);

// The meal an instant falls in, by the wall clock in `timeZone`.
export function mealOf(epochMs: number, timeZone: string): FuelMeal {
  const h = Number(zonedDayTime(epochMs, timeZone).hhmm.slice(0, 2));
  return h >= 4 && h < 11
    ? 'morning'
    : h >= 11 && h < 16
      ? 'midday'
      : h >= 16 && h < 21
        ? 'evening'
        : 'night';
}

// "620 cal to go" / "+140 over" — the label's line.
export const toGoText = (remainingCal: number): string =>
  remainingCal >= 0
    ? `${Math.round(remainingCal).toLocaleString('en-US')} cal to go`
    : `+${Math.round(-remainingCal).toLocaleString('en-US')} over`;
