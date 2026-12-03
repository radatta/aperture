import {
  dayKeyInZone,
  FUEL_LOG_SINCE,
  FUEL_NUDGE_TIMES,
  fuelNudgeCopy,
  inNudgeQuietHours,
  nudgeFireAts,
  reminderEnabled,
  USER_TIME_ZONE,
  userDueEpoch,
} from '@aperture/shared';
import type { FuelNudgeKind } from '@aperture/shared';
import type { CandidateSource, FoundCandidate } from './dispatch';

// Fuel's evening nudges (docs/areas/fuel → Nudges): 19:00 "nothing logged since 2 PM" and 20:30 "protein
// short", each with its toggle, like the rituals (rituals.ts): no index row, the dedup row makes each go
// once, never caught up, armed by its toggle. Reads cost nothing until a nudge is due and unsent: then the
// targets, and only with a live target the day's rows.
export const FUEL_NUDGE_KEY: Record<FuelNudgeKind, string> = {
  fuelLog: 'fuel-log',
  fuelProtein: 'fuel-protein',
};

export const fuelNudgeSource: CandidateSource = async ({
  repo,
  settings,
  notBefore,
  from,
  to,
  catchUp,
  sent,
}) => {
  if (catchUp) return [];
  const out: FoundCandidate[] = [];
  const dayKeyOf = (at: number) => dayKeyInZone(at, USER_TIME_ZONE, 0);
  for (const r of nudgeFireAts(FUEL_NUDGE_TIMES, from, to, userDueEpoch, dayKeyOf)) {
    if (!reminderEnabled(r.kind, settings) || notBefore(r.kind) > r.fireAt) continue;
    if (inNudgeQuietHours(r.time)) continue;
    const key = FUEL_NUDGE_KEY[r.kind];
    if (sent(r.fireAt, key)) continue;
    // The calendar day: at 19:00 and 20:30 it is the app day for any day start up to 19:00.
    const store = repo.fuelStore();
    const targets = await store.targets();
    const copy = targets.some((t) => t.deletedAt == null)
      ? await store.dayRows(r.day, true).then(({ entries, meta }) =>
          fuelNudgeCopy(r.kind, {
            day: r.day,
            targets,
            entries,
            meta,
            since: userDueEpoch(r.day, FUEL_LOG_SINCE),
          }),
        )
      : null;
    if (!copy) continue;
    out.push({ kind: r.kind, fireAt: r.fireAt, taskId: null, dueTime: null, key, ...copy });
  }
  return out;
};
