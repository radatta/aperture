// Habit nudges (docs/areas/tasks/reminders.md → §2b): the Log and Flux pings. Gap-based, not clock-based —
// one fires only when nothing of its kind happened for a gap inside the day's nudge hours, so doing the
// thing resets it. Pure rules shared by the stub, the BFF and the poller (lambdas/src/push/habits.ts):
// the settings and their check, the window, the due time, the calendar hold, the copy. Copy is counts and
// facts only, never "missed" (PRODUCT.md: balance is never enforced by guilt).

import { addDays } from './dates';
import type { DueEpoch } from './due';
import type { BusyInterval } from './calendar';
import type { Settings } from './types';

export type HabitKind = 'habitJournal' | 'habitFlux';
export const HABIT_KINDS: readonly HabitKind[] = ['habitJournal', 'habitFlux'];

export type HabitSettingKey =
  'nudgeStartHour' | 'nudgeEndHour' | 'nudgeJournalGapHours' | 'nudgeFluxTarget';
export type HabitSettings = Pick<Settings, HabitSettingKey>;
export const HABIT_SETTING_KEYS: readonly HabitSettingKey[] = [
  'nudgeStartHour',
  'nudgeEndHour',
  'nudgeJournalGapHours',
  'nudgeFluxTarget',
];
// 08–21: the 08:30 and 21:30 ritual nudges cover the edges. Rows from before read back undefined → these.
export const HABIT_SETTINGS_DEFAULTS: HabitSettings = {
  nudgeStartHour: 8,
  nudgeEndHour: 21,
  nudgeJournalGapHours: 3,
  nudgeFluxTarget: 2,
};
// Whole numbers in [min, max]. The window is whole hours of one day (end 24 = midnight), never across it.
export const HABIT_RANGES: Record<HabitSettingKey, readonly [number, number]> = {
  nudgeStartHour: [0, 23],
  nudgeEndHour: [1, 24],
  nudgeJournalGapHours: [1, 8],
  nudgeFluxTarget: [1, 6],
};
const LABEL: Record<HabitSettingKey, string> = {
  nudgeStartHour: 'Nudge start hour',
  nudgeEndHour: 'Nudge end hour',
  nudgeJournalGapHours: 'Log gap',
  nudgeFluxTarget: 'Flux target',
};
export const HABIT_HOURS_ERROR = 'Nudge hours must start before they end';

// The merged settings' refusal, or null. The stub and the BFF both run it on the patched result, so a
// window's two hours are checked together.
export function habitSettingsError(s: HabitSettings): string | null {
  for (const key of HABIT_SETTING_KEYS) {
    const [min, max] = HABIT_RANGES[key];
    const v = s[key];
    if (!Number.isInteger(v) || v < min || v > max)
      return `${LABEL[key]} must be a whole number from ${min} to ${max}`;
  }
  return s.nudgeStartHour < s.nudgeEndHour ? null : HABIT_HOURS_ERROR;
}
// A settings patch's refusal, checked on the merged result — only when it touches a habit setting, so
// an older row never blocks an unrelated patch.
export function habitPatchError(
  current: Partial<HabitSettings>,
  patch: Partial<Record<HabitSettingKey, unknown>>,
): string | null {
  if (!HABIT_SETTING_KEYS.some((k) => patch[k] !== undefined)) return null;
  const merged = { ...HABIT_SETTINGS_DEFAULTS, ...current };
  for (const k of HABIT_SETTING_KEYS)
    if (patch[k] !== undefined) (merged as Record<string, unknown>)[k] = patch[k];
  return habitSettingsError(merged);
}

const HOUR_MS = 3600_000;
const MIN_MS = 60_000;
// At most this many of one kind a day: a guard on the gap, not a setting (Flux stops at its target).
export const HABIT_DAILY_CAP = 6;
// A nudge due inside a calendar event waits for the event's end, at most this long — moved, never skipped.
export const HABIT_HOLD_MAX_MS = 45 * MIN_MS;
// Not sent this long after it fell due (the poller was down): dropped, never caught up.
export const HABIT_DROP_MS = 75 * MIN_MS;
// Nor once the window has been over this long.
export const HABIT_END_GRACE_MS = 2 * MIN_MS;
// Flux sets this close together are one session: opening Flux is the habit, not each set.
export const FLUX_SESSION_GAP_MS = 30 * MIN_MS;

// The dedup key (psent#<dueAt>#<key>) and where a tap lands: Log's capture box, or Flux.
export const HABIT_KEY: Record<HabitKind, string> = {
  habitJournal: 'habit-journal',
  habitFlux: 'habit-flux',
};
export const HABIT_CAPTURE_PARAM = 'capture';
export const HABIT_PATH: Record<HabitKind, string> = {
  habitJournal: `/log?${HABIT_CAPTURE_PARAM}=log`,
  habitFlux: '/flux',
};

// The day's nudge hours as instants (DST-safe through `epoch`, the user's zone).
export function habitWindow(
  day: string,
  s: Pick<HabitSettings, 'nudgeStartHour' | 'nudgeEndHour'>,
  epoch: DueEpoch,
): { start: number; end: number } {
  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const end =
    s.nudgeEndHour >= 24 ? epoch(addDays(day, 1), '00:00') : epoch(day, hh(s.nudgeEndHour));
  return { start: epoch(day, hh(s.nudgeStartHour)), end };
}

// Log: the gap is the setting. Flux: the window split evenly around its target — 08–21 at 2 a day nudges
// near 12:20 and 16:40 — each pushed back by a session.
export const habitGapMs = (kind: HabitKind, s: HabitSettings): number =>
  kind === 'habitJournal'
    ? s.nudgeJournalGapHours * HOUR_MS
    : Math.floor(((s.nudgeEndHour - s.nudgeStartHour) * HOUR_MS) / (s.nudgeFluxTarget + 1));

export interface HabitFacts {
  activityAt: number | null; // the newest Log entry's createdAt, or the newest Flux set's completedAt
  doneToday: number; // Flux sessions today (unused for Log)
  sentToday: number; // this kind's nudges today
  floor: number; // nothing fires within a gap of this: armed-at, the last send, a drop, first sight
}

// When the next nudge of a kind falls due today, or null for none: a gap after the latest of the window's
// start, the last activity and the floor, if that is before the window ends — and the cap (Flux: its
// target, in sends and in sessions) not yet reached.
export function habitDue(
  kind: HabitKind,
  s: HabitSettings,
  win: { start: number; end: number },
  f: HabitFacts,
): number | null {
  if (f.sentToday >= HABIT_DAILY_CAP) return null;
  if (kind === 'habitFlux' && Math.max(f.sentToday, f.doneToday) >= s.nudgeFluxTarget) return null;
  const due = Math.max(win.start, f.floor, f.activityAt ?? 0) + habitGapMs(kind, s);
  return due < win.end ? due : null;
}

// When a nudge due at `dueAt` goes: at once, or — when an event covers that moment — at the latest end
// of those events, at most HABIT_HOLD_MAX_MS later and never past the window. An event that starts
// after `dueAt` doesn't hold it.
export function holdUntil(dueAt: number, busy: readonly BusyInterval[], windowEnd: number): number {
  const ends = busy.filter((b) => b.startMs <= dueAt && b.endMs > dueAt).map((b) => b.endMs);
  if (ends.length === 0) return dueAt;
  return Math.max(dueAt, Math.min(Math.max(...ends), dueAt + HABIT_HOLD_MAX_MS, windowEnd));
}

// Too late to send: dropped, and the gap starts again from now.
export const habitLate = (dueAt: number, now: number, windowEnd: number): boolean =>
  now - dueAt > HABIT_DROP_MS || now > windowEnd + HABIT_END_GRACE_MS;

// Sets as sessions: a set more than FLUX_SESSION_GAP_MS after the one before starts a new one.
export function fluxSessions(completedAts: readonly number[]): number {
  const at = [...completedAts].sort((a, b) => a - b);
  return at.filter((t, i) => i === 0 || t - at[i - 1]! > FLUX_SESSION_GAP_MS).length;
}

const ago = (ms: number): string =>
  ms < HOUR_MS ? `${Math.max(1, Math.floor(ms / MIN_MS))} min` : `${Math.floor(ms / HOUR_MS)}h`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// What the nudge says — facts only: "Last log 3h ago · 1 entry today", "1 of 2 today".
export function habitCopy(
  kind: HabitKind,
  f: { now: number; lastAt: number | null; today: number; target: number },
): { title: string; body: string } {
  if (kind === 'habitFlux') return { title: 'Flux', body: `${f.today} of ${f.target} today` };
  const today = `${plural(f.today, 'entry', 'entries')} today`;
  return {
    title: 'Log',
    body: f.lastAt === null ? today : `Last log ${ago(f.now - f.lastAt)} ago · ${today}`,
  };
}
