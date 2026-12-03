import {
  dayKeyInZone,
  FUEL_LOG_SINCE,
  FUEL_NUDGE_TIMES,
  fuelNudgeCopy,
  nudgeFireAts,
  reminderEnabled,
  USER_TIME_ZONE,
  userDueEpoch,
} from '@aperture/shared';
import type { FuelNudgeKind } from '@aperture/shared';
import type { CandidateSource, FoundCandidate } from './dispatch';

// Fuel's evening nudges (docs/areas/fuel → Nudges): 19:00 "nothing logged" and 20:30 "protein short", each
// with its toggle, like the rituals (rituals.ts): no index row, the dedup row makes each go once, never
// caught up, armed by its toggle. The first tick at or after the fire time decides: a nudge with nothing to
// say comes back as a skip, whose dedup row is written all the same, so later ticks in the window read
// nothing and a change after the fire time (a deleted entry, a target set at 19:10) can't fire it late.
// Reads, once per nudge a day: the targets, and with a live target the day's rows.
// Quiet hours (NUDGE_QUIET_HOURS) need no check here: both fire times sit outside them
// (dispatch.test.ts → Fuel nudges pins that).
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
  log,
}) => {
  if (catchUp) return [];
  const out: FoundCandidate[] = [];
  const dayKeyOf = (at: number) => dayKeyInZone(at, USER_TIME_ZONE, 0);
  try {
    for (const r of nudgeFireAts(FUEL_NUDGE_TIMES, from, to, userDueEpoch, dayKeyOf)) {
      if (!reminderEnabled(r.kind, settings) || notBefore(r.kind) > r.fireAt) continue;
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
      const base = { kind: r.kind, fireAt: r.fireAt, taskId: null, dueTime: null, key };
      out.push(copy ? { ...base, ...copy } : { ...base, title: '', skip: true });
    }
  } catch (err) {
    // A Fuel read that throws costs only Fuel's nudges this tick, never the user's task reminders.
    log(
      JSON.stringify({
        event: 'fuel_nudge_error',
        error: err instanceof Error ? err.name : 'unknown',
      }),
    );
    return [];
  }
  return out;
};
