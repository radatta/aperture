// When Fuel's nudges go (docs/areas/fuel → Nudges): a clock time each in the user's settings, read by the poller, the
// BFF, the stub and Settings alike. A missing time is its default (FUEL_NUDGE_TIMES).
import { addDays, dayKeyInZone, isTimeKey, USER_TIME_ZONE, zonedDayTime } from '../dates';
import type { DueEpoch } from '../due';
import { FUEL_NUDGE_TIMES, FUEL_TIME_KEY, SETTING_OF_KIND } from '../reminders';
import type { FuelNudgeKind, FuelTimeKey, ReminderSettingKey } from '../reminders';
import type { Settings } from '../types';

type TimeSettings = Partial<Pick<Settings, FuelTimeKey>>;

const kinds = () => Object.keys(FUEL_TIME_KEY) as FuelNudgeKind[];

// A stored time no writer would take reads as the default too, never as a broken clock.
export function fuelTimesOf(s: TimeSettings): Record<FuelNudgeKind, string> {
  const out = { ...FUEL_NUDGE_TIMES };
  for (const k of kinds()) {
    const v = s[FUEL_TIME_KEY[k]];
    if (typeof v === 'string' && isTimeKey(v)) out[k] = v;
  }
  return out;
}

const LABEL: Record<FuelTimeKey, string> = {
  nudgeFuelLogTime: 'Log food time',
  nudgeFuelProteinTime: 'Food left time',
  nudgeFuelWeighInTime: 'Weigh in time',
};
// A settings patch's refusal, or null. Any minute is fine here; Settings offers half hours.
export function fuelTimeError(patch: Partial<Record<FuelTimeKey, unknown>>): string | null {
  for (const k of kinds()) {
    const key = FUEL_TIME_KEY[k];
    const v = patch[key];
    if (v !== undefined && !(typeof v === 'string' && isTimeKey(v)))
      return `${LABEL[key]} must be a 24-hour clock time like 19:00`;
  }
  return null;
}

// "Nothing logged since": this long before the Log food time, counted in real hours so a DST day is right, and
// never before the day start (the small hours are yesterday's).
export const FUEL_LOG_LOOKBACK_MS = 5 * 3600_000;
export const fuelLogSince = (
  day: string,
  logTime: string,
  dayStartHour: number,
  epoch: DueEpoch,
): number =>
  Math.max(
    epoch(day, logTime) - FUEL_LOG_LOOKBACK_MS,
    epoch(day, `${String(dayStartHour).padStart(2, '0')}:00`),
  );
export const userClockOf = (at: number): string => zonedDayTime(at, USER_TIME_ZONE).hhmm;

// A tick that is deciding the old time while it moves: a fire time this close counts as passed.
const MOVE_MARGIN_MS = 2 * 60_000;

// The arm times a patch that moves a Fuel time stamps, so a nudge goes at most once a day. Before today's old time:
// armed from now, so the new one goes if it is still ahead. After it: today is spent, armed from tomorrow.
export function fuelTimeArms(
  current: TimeSettings,
  patch: TimeSettings,
  now: number,
  epoch: DueEpoch,
): Partial<Record<ReminderSettingKey, number>> {
  const was = fuelTimesOf(current);
  const next = fuelTimesOf({ ...current, ...patch });
  const day = dayKeyInZone(now, USER_TIME_ZONE, 0);
  const out: Partial<Record<ReminderSettingKey, number>> = {};
  for (const k of kinds()) {
    if (was[k] === next[k]) continue;
    const passed = now >= epoch(day, was[k]) - MOVE_MARGIN_MS;
    out[SETTING_OF_KIND[k]] = passed ? epoch(addDays(day, 1), '00:00') : now;
  }
  return out;
}
