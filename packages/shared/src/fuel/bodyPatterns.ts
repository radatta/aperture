// "What moves together" (docs/areas/fuel/body.md): two pairs, each two groups and their means, never a cause.
// A pattern shows only at PATTERN_MIN_DAYS paired days with PATTERN_MIN_GROUP in each group; under that it
// says what it has and what it needs.
import { addDays } from '../dates';
import { round1 } from './calc';
import { FUEL_CLOSE } from './types';
import type { FuelStatus } from './types';
import { PATTERN_MIN_DAYS, PATTERN_MIN_GROUP } from './bodyTypes';
import type { CheckinPoint, Pattern, PatternKind } from './bodyTypes';

const mean = (xs: readonly number[]) => round1(xs.reduce((a, b) => a + b, 0) / xs.length);

function pair(
  kind: PatternKind,
  a: { label: string; values: number[] },
  b: { label: string; values: number[] },
  text: (am: number, ad: number, bm: number, bd: number) => string,
): Pattern {
  const have = a.values.length + b.values.length;
  const short = Math.max(0, PATTERN_MIN_GROUP - Math.min(a.values.length, b.values.length));
  if (have < PATTERN_MIN_DAYS || short > 0)
    return { kind, ready: false, have, need: Math.max(PATTERN_MIN_DAYS, have + short) };
  const ga = { label: a.label, mean: mean(a.values), days: a.values.length };
  const gb = { label: b.label, mean: mean(b.values), days: b.values.length };
  return { kind, ready: true, a: ga, b: gb, text: text(ga.mean, ga.days, gb.mean, gb.days) };
}

const daysWord = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

// Energy on days at FUEL_CLOSE of the cal target or more, against days under it. A partial day, or a day
// with no target, is in neither group.
export function energyVsCal(
  checkins: readonly CheckinPoint[],
  status: ReadonlyMap<string, FuelStatus | null>,
): Pattern {
  const pct = `${Math.round(FUEL_CLOSE * 100)}%`;
  const at: number[] = [];
  const under: number[] = [];
  for (const c of checkins) {
    if (c.energy === null) continue;
    const s = status.get(c.day);
    if (s === 'hit' || s === 'close') at.push(c.energy);
    else if (s === 'under') under.push(c.energy);
  }
  return pair(
    'energy_vs_cal',
    { label: `${pct} of the cal target or more`, values: at },
    { label: `under ${pct}`, values: under },
    (am, ad, bm, bd) =>
      `Energy averaged ${am} on days at ${pct} of the cal target or more (${daysWord(ad)}) and ${bm} on days under it (${daysWord(bd)}).`,
  );
}

// Neck pain on days with a Flux set that day or the day before, against days with neither.
export function neckVsFlux(
  checkins: readonly CheckinPoint[],
  fluxDays: ReadonlySet<string>,
): Pattern {
  const near: number[] = [];
  const without: number[] = [];
  for (const c of checkins) {
    if (c.neckPain === null) continue;
    if (fluxDays.has(c.day) || fluxDays.has(addDays(c.day, -1))) near.push(c.neckPain);
    else without.push(c.neckPain);
  }
  return pair(
    'neck_vs_flux',
    { label: 'Flux that day or the day before', values: near },
    { label: 'no Flux', values: without },
    (am, ad, bm, bd) =>
      `Neck pain averaged ${am} on days with Flux that day or the day before (${daysWord(ad)}) and ${bm} on days without (${daysWord(bd)}).`,
  );
}

export const bodyPatterns = (
  checkins: readonly CheckinPoint[],
  status: ReadonlyMap<string, FuelStatus | null>,
  fluxDays: ReadonlySet<string>,
): Pattern[] => [energyVsCal(checkins, status), neckVsFlux(checkins, fluxDays)];
