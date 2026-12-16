import {
  dayKeyInZone,
  FUEL_LOG_SINCE,
  FUEL_NUDGE_TIMES,
  fuelNudgeCopy,
  inNudgeWindow,
  nudgeFireAts,
  NUDGE_KEY,
  USER_TIME_ZONE,
  userDueEpoch,
} from '@aperture/shared';
import type { FuelNudgeKind } from '@aperture/shared';
import type { NudgeDecider, NudgeVerdict } from './nudges';

// Fuel's evening nudges (docs/areas/fuel → Nudges): 19:00 "nothing logged" and 20:30 "protein short", decided for
// nudgeSource (nudges.ts). Clock times, like the rituals: no index row, and the dedup row makes each go once. The
// first tick at or after the fire time decides: one with nothing to say, or outside the nudge hours, is a verdict all
// the same, so later ticks in the window read nothing and a change after the fire time (a deleted entry, a target set
// at 19:10, wider hours) can't fire it late. Reads, once per nudge a day: the targets, and with a live target the day's rows.
export const fuelDecide: NudgeDecider<FuelNudgeKind> = async (
  { repo, notBefore, from, to, sent },
  { windowOf },
  kinds,
) => {
  const out: NudgeVerdict<FuelNudgeKind>[] = [];
  const dayKeyOf = (at: number) => dayKeyInZone(at, USER_TIME_ZONE, 0);
  for (const { kind, day, fireAt } of nudgeFireAts(
    FUEL_NUDGE_TIMES,
    from,
    to,
    userDueEpoch,
    dayKeyOf,
  )) {
    if (!kinds.includes(kind) || notBefore(kind) > fireAt) continue;
    if (sent(fireAt, NUDGE_KEY[kind])) continue;
    // Outside the user's nudge hours it doesn't go that day: never moved, never late.
    if (!inNudgeWindow(fireAt, windowOf(day))) {
      out.push({ kind, fireAt, copy: null });
      continue;
    }
    // The calendar day: at 19:00 and 20:30 it is the app day for any day start up to 19:00.
    const store = repo.fuelStore();
    const targets = await store.targets();
    const copy = targets.some((t) => t.deletedAt == null)
      ? await store.dayRows(day, true).then(({ entries, meta }) =>
          fuelNudgeCopy(kind, {
            day,
            targets,
            entries,
            meta,
            since: userDueEpoch(day, FUEL_LOG_SINCE),
          }),
        )
      : null;
    out.push({ kind, fireAt, copy });
  }
  return out;
};
