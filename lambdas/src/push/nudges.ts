import {
  FUEL_NUDGE_TIMES,
  HABIT_KINDS,
  NUDGE_KEY,
  nudgeDayOf,
  nudgeSettingsError,
  nudgeSettingsOf,
  nudgeWindow,
  reminderEnabled,
  userDueEpoch,
} from '@aperture/shared';
import type { FuelNudgeKind, HabitKind, NudgeSettings, NudgeWindow } from '@aperture/shared';
import type { CandidateSource, FoundCandidate, SourceContext } from './dispatch';
import { fuelDecide } from './fuelNudges';
import { habitDecide } from './habits';

// The one source of every nudge but the two rituals (docs/areas/tasks/reminders.md → §2b; rituals.ts keeps
// clock times of its own). It owns what the nudges share — never caught up, the toggles, one reading of the
// settings, the day's hours, the dedup key, and that one family's failure costs only that family — and asks each
// family what falls due: Fuel at its clock times from the day's food (fuelNudges.ts), Log and Flux a gap after the
// last one (habits.ts). Dedup, the guard, the send and its retries are the tick's own.

export interface NudgeTick {
  s: NudgeSettings;
  day: string; // the day these nudges are for (nudgeDayOf)
  win: NudgeWindow; // its nudge hours
  windowOf(day: string): NudgeWindow; // another day's: a clock time's own, a few minutes past midnight
}
// What a family found at `fireAt`: something to say, or nothing (`copy: null`), which is remembered all the same
// so later ticks don't decide it again.
export interface NudgeVerdict<K = FuelNudgeKind | HabitKind> {
  kind: K;
  fireAt: number;
  copy: { title: string; body?: string } | null;
}
export type NudgeDecider<K> = (
  ctx: SourceContext,
  tick: NudgeTick,
  kinds: readonly K[], // the ones switched on; never empty
) => Promise<NudgeVerdict<K>[]>;

const FUEL_KINDS = Object.keys(FUEL_NUDGE_TIMES) as FuelNudgeKind[];

const toCandidate = ({ kind, fireAt, copy }: NudgeVerdict): FoundCandidate => {
  const base = { kind, fireAt, taskId: null, dueTime: null, key: NUDGE_KEY[kind] };
  return copy ? { ...base, ...copy } : { ...base, title: '', skip: true };
};

export const nudgeSource: CandidateSource = async (ctx) => {
  if (ctx.catchUp) return []; // a late nudge is noise
  const on = <K extends FuelNudgeKind | HabitKind>(kinds: readonly K[]) =>
    kinds.filter((k) => reminderEnabled(k, ctx.settings));
  const fuel = on(FUEL_KINDS);
  const habits = on(HABIT_KINDS);
  if (!fuel.length && !habits.length) return [];
  const failed = (family: string, error: string) =>
    ctx.log(JSON.stringify({ event: 'nudge_error', family, error }));

  const s = nudgeSettingsOf(ctx.settings);
  if (nudgeSettingsError(s)) {
    failed('settings', 'invalid'); // both writers refuse one: never guess the hours
    return [];
  }
  const day = nudgeDayOf(ctx.now);
  const windowOf = (d: string) => nudgeWindow(d, s, userDueEpoch, ctx.settings.dayStartHour ?? 4);
  const tick: NudgeTick = { s, day, win: windowOf(day), windowOf };

  // A throw costs only its own this tick — one Fuel kind, or Log and Flux, which share a row — never the others or the
  // user's task reminders.
  const decide = async <K extends FuelNudgeKind | HabitKind>(
    family: string,
    decider: NudgeDecider<K>,
    kinds: readonly K[],
  ): Promise<NudgeVerdict[]> => {
    if (!kinds.length) return [];
    try {
      return await decider(ctx, tick, kinds);
    } catch (err) {
      failed(family, err instanceof Error ? err.name : 'unknown');
      return [];
    }
  };
  const found = await Promise.all([
    ...fuel.map((kind) => decide('fuel', fuelDecide, [kind])),
    decide('habit', habitDecide, habits),
  ]);
  return found.flat().map(toCandidate);
};
