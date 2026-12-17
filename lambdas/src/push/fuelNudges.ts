import {
  addDays,
  dayKeyInZone,
  foodLeft,
  foodLeftCopy,
  fuelLogSince,
  fuelTimesOf,
  inNudgeWindow,
  logFoodCopy,
  nudgeFireAts,
  NUDGE_KEY,
  targetsOn,
  USER_TIME_ZONE,
  userDueEpoch,
  weighInCopy,
} from '@aperture/shared';
import type { FuelNudgeKind, NudgeCopy } from '@aperture/shared';
import type { Repo } from '../ddb/repo';
import type { NudgeDecider, NudgeVerdict } from './nudges';

// Fuel's nudges (docs/areas/fuel → Nudges) — nothing logged lately, food left today, no weigh-in for days —
// decided for nudgeSource (nudges.ts). Clock times from the user's settings, like the rituals: no index row, and the
// dedup row makes each go once. The first tick at or after the fire time decides: one with nothing to say, or outside
// the nudge hours, is a verdict all the same, so later ticks in the window read nothing and a change after the fire
// time (a deleted entry, a target set ten minutes later, wider hours) can't fire it late. A moved time is the arm
// time's job (fuelTimeArms).
//
// Reads, once per nudge a day: the targets, and with a live one the day's rows; the evening nudge also the foods and
// the profile, only when the day is short. The weigh-in nudge reads weigh-ins alone.
export const fuelDecide: NudgeDecider<FuelNudgeKind> = async (
  { repo, settings, notBefore, from, to, sent, past },
  { windowOf },
  kinds,
) => {
  const out: NudgeVerdict<FuelNudgeKind>[] = [];
  const dayKeyOf = (at: number) => dayKeyInZone(at, USER_TIME_ZONE, 0);
  const times = fuelTimesOf(settings);
  for (const { kind, day, fireAt } of nudgeFireAts(times, from, to, userDueEpoch, dayKeyOf)) {
    if (!kinds.includes(kind) || notBefore(kind) > fireAt) continue;
    if (sent(fireAt, NUDGE_KEY[kind])) continue;
    // Outside the user's nudge hours it doesn't go that day: never moved, never late.
    if (!inNudgeWindow(fireAt, windowOf(day))) {
      out.push({ kind, fireAt, copy: null });
      continue;
    }
    if (past()) break; // the tick's time is up: the next one decides
    // The calendar day is the app day here: the hours never start before the day does.
    if (kind === 'fuelWeighIn') {
      const last = await lastWeighIn(repo, day, past);
      if (last === 'unfinished') break;
      out.push({ kind, fireAt, copy: weighInCopy(last, day) });
      continue;
    }
    const since = fuelLogSince(day, times.fuelLog, settings.dayStartHour ?? 4, userDueEpoch);
    out.push({ kind, fireAt, copy: await foodCopy(repo, kind, day, since) });
  }
  return out;
};

async function foodCopy(
  repo: Repo,
  kind: 'fuelLog' | 'fuelProtein',
  day: string,
  since: number,
): Promise<NudgeCopy | null> {
  const store = repo.fuelStore();
  const targets = await store.targets();
  if (!targetsOn(targets, day)) return null;
  const { entries, meta } = await store.dayRows(day, true);
  const facts = { day, targets, entries, meta };
  if (kind === 'fuelLog') return logFoodCopy(facts, since);
  const left = foodLeft(facts);
  if (!left) return null;
  const [foods, profile] = await Promise.all([store.foods(), store.profile()]);
  return foodLeftCopy(left, foods, profile);
}

// The newest live weigh-in's day: the last two weeks first, which answers almost every morning, then further back a
// window at a time. One older than WEIGH_IN_LOOKBACK_DAYS reads as never weighed in (docs/areas/fuel → Nudges, the known limit).
const WEIGH_IN_FIRST_DAYS = 14;
const WEIGH_IN_STEP_DAYS = 92;
const WEIGH_IN_LOOKBACK_DAYS = 730;
async function lastWeighIn(
  repo: Repo,
  day: string,
  past: () => boolean,
): Promise<string | null | 'unfinished'> {
  const store = repo.fuelStore();
  const earliest = addDays(day, -WEIGH_IN_LOOKBACK_DAYS);
  let to = day;
  let from = addDays(day, -(WEIGH_IN_FIRST_DAYS - 1));
  while (to >= earliest) {
    if (past()) return 'unfinished';
    // Strongly read where a weigh-in from a minute ago would be; the rest is long settled.
    const live = (await store.weighIns(from, to, to === day)).filter((w) => w.deletedAt == null);
    if (live.length)
      return live
        .map((w) => w.day)
        .sort()
        .at(-1)!;
    to = addDays(from, -1);
    from = addDays(to, -(WEIGH_IN_STEP_DAYS - 1));
    if (from < earliest) from = earliest;
  }
  return null;
}
