// The nudges' shared rules (docs/areas/tasks/reminders.md → §2b): the hours every nudge but the two rituals keeps
// to, the Log and Flux pace, their defaults and their check. Read by the poller (lambdas/src/push/nudges.ts), the BFF,
// the stub and Settings, so an old row and a bad value mean the same thing in all four. What a nudge says and when
// it falls due is its own family's: habitNudges.ts (Log, Flux) and fuel/nudges.ts.
import { addDays, dayKeyInZone, USER_TIME_ZONE } from './dates';
import type { DueEpoch } from './due';
import type { HabitKind } from './habitNudges';
import { fuelTimesOf } from './fuel/nudgeTimes';
import { SETTING_OF_KIND } from './reminders';
import type { FuelNudgeKind, FuelTimeKey, ReminderSettingKey } from './reminders';
import type { Settings } from './types';

export type NudgeSettingKey =
  'nudgeStartHour' | 'nudgeEndHour' | 'nudgeJournalGapHours' | 'nudgeFluxTarget';
export type NudgeSettings = Pick<Settings, NudgeSettingKey>;
// 8am–9pm: the 08:30 and 21:30 ritual nudges cover the edges.
export const NUDGE_SETTINGS_DEFAULTS: NudgeSettings = {
  nudgeStartHour: 8,
  nudgeEndHour: 21,
  nudgeJournalGapHours: 3,
  nudgeFluxTarget: 2,
};
export const NUDGE_SETTING_KEYS = Object.keys(NUDGE_SETTINGS_DEFAULTS) as NudgeSettingKey[];
// Whole numbers in [min, max]. The hours are whole hours of one day (end 24 = midnight), never across it.
export const NUDGE_RANGES: Record<NudgeSettingKey, readonly [number, number]> = {
  nudgeStartHour: [0, 23],
  nudgeEndHour: [1, 24],
  nudgeJournalGapHours: [1, 8],
  nudgeFluxTarget: [1, 6],
};
const LABEL: Record<NudgeSettingKey, string> = {
  nudgeStartHour: 'Nudge start hour',
  nudgeEndHour: 'Nudge end hour',
  nudgeJournalGapHours: 'Log gap',
  nudgeFluxTarget: 'Flux target',
};
export const NUDGE_HOURS_ERROR = 'Nudge hours must start before they end';

// The one default-fill: a row from before these settings reads back the defaults.
export function nudgeSettingsOf(s: Partial<NudgeSettings>): NudgeSettings {
  const out = { ...NUDGE_SETTINGS_DEFAULTS };
  for (const k of NUDGE_SETTING_KEYS) out[k] = s[k] ?? out[k];
  return out;
}

// The settings' refusal, or null: the two hours are checked together.
export function nudgeSettingsError(s: NudgeSettings): string | null {
  for (const key of NUDGE_SETTING_KEYS) {
    const [min, max] = NUDGE_RANGES[key];
    const v = s[key];
    if (!Number.isInteger(v) || v < min || v > max)
      return `${LABEL[key]} must be a whole number from ${min} to ${max}`;
  }
  return s.nudgeStartHour < s.nudgeEndHour ? null : NUDGE_HOURS_ERROR;
}
// A settings patch's refusal, checked on the merged result — only when it touches one of these, so a bad
// stored row never blocks an unrelated patch.
export function nudgePatchError(
  current: Partial<NudgeSettings>,
  patch: Partial<Record<NudgeSettingKey, unknown>>,
): string | null {
  const touched = NUDGE_SETTING_KEYS.filter((k) => patch[k] !== undefined);
  if (!touched.length) return null;
  const merged: Record<NudgeSettingKey, unknown> = nudgeSettingsOf(current);
  for (const k of touched) merged[k] = patch[k];
  return nudgeSettingsError(merged as NudgeSettings);
}

type RearmSettings = Partial<NudgeSettings & Pick<Settings, 'dayStartHour' | FuelTimeKey>>;

// The toggles whose nudges a patch re-paces: their arm time is stamped with it, so a shorter gap or longer
// hours count from the change instead of firing at once for a gap that had already passed. A Fuel time the new hours
// take back in counts from it too: one that has just passed outside the old hours stays unsent. The hours are the
// effective ones: they never start before the day does (nudgeWindow), so an earlier day start can widen them.
export function nudgeRearmKeys(current: RearmSettings, patch: RearmSettings): ReminderSettingKey[] {
  const hoursOf = (s: RearmSettings) => {
    const { nudgeStartHour, nudgeEndHour } = nudgeSettingsOf(s);
    return { start: Math.max(nudgeStartHour, s.dayStartHour ?? 4), end: nudgeEndHour };
  };
  const now = nudgeSettingsOf(current);
  const moved = (k: NudgeSettingKey) => patch[k] !== undefined && patch[k] !== now[k];
  const was = hoursOf(current);
  const next = hoursOf({ ...current, ...patch });
  const hours = was.start !== next.start || was.end !== next.end;
  // Whole hours, so a clock time's own hour decides.
  const inHours = (hhmm: string, h: { start: number; end: number }) =>
    Number(hhmm.slice(0, 2)) >= h.start && Number(hhmm.slice(0, 2)) < h.end;
  const times = fuelTimesOf({ ...current, ...patch });
  const fuelBack = (Object.keys(times) as FuelNudgeKind[]).filter(
    (k) => hours && !inHours(times[k], was) && inHours(times[k], next),
  );
  return [
    ...(hours || moved('nudgeJournalGapHours') ? (['nudgeJournal'] as const) : []),
    ...(hours || moved('nudgeFluxTarget') ? (['nudgeFlux'] as const) : []),
    ...fuelBack.map((k) => SETTING_OF_KIND[k]),
  ];
}

export interface NudgeWindow {
  start: number;
  end: number;
}
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
// A day's nudge hours as instants (DST-safe through `epoch`, the user's zone), `start <= t < end`. Never before the
// day start: the small hours still belong to yesterday's counts. Hours that end by then leave an empty window.
export function nudgeWindow(
  day: string,
  s: Pick<NudgeSettings, 'nudgeStartHour' | 'nudgeEndHour'>,
  epoch: DueEpoch,
  dayStartHour: number,
): NudgeWindow {
  return {
    start: epoch(day, hh(Math.max(s.nudgeStartHour, dayStartHour))),
    end: s.nudgeEndHour >= 24 ? epoch(addDays(day, 1), '00:00') : epoch(day, hh(s.nudgeEndHour)),
  };
}
export const inNudgeWindow = (t: number, w: NudgeWindow): boolean => t >= w.start && t < w.end;

// A nudge due just before the hours end may still go this long after it.
export const NUDGE_END_GRACE_MS = 2 * 60_000;
// The day a tick's nudges are for: the calendar day, held back by the grace so one due at 23:59 with hours
// ending at midnight is still that day's. Inside the hours it is the app's day too (nudgeWindow's floor).
export const nudgeDayOf = (now: number): string =>
  dayKeyInZone(now - NUDGE_END_GRACE_MS, USER_TIME_ZONE, 0);

// A Log or Flux nudge due inside a calendar event waits for the event's end, at most this long.
export const NUDGE_HOLD_MAX_MIN = 45;

// The dedup key (psent#<dueAt>#<key>). Stored: never renamed.
export const NUDGE_KEY: Record<FuelNudgeKind | HabitKind, string> = {
  fuelLog: 'fuel-log',
  fuelProtein: 'fuel-protein',
  fuelWeighIn: 'fuel-weigh-in',
  habitJournal: 'habit-journal',
  habitFlux: 'habit-flux',
};
