// The Log and Flux nudges (docs/areas/tasks/reminders.md → §2b). Gap-based, not clock-based — one fires only
// when nothing of its kind happened for a gap inside the day's nudge hours, so doing the thing resets it. Pure
// rules for the poller (lambdas/src/push/habits.ts): the due time, the calendar hold, the copy; the hours and the
// pace settings are nudges.ts. Copy is counts and facts only, never "missed" (PRODUCT.md: balance is never
// enforced by guilt).

import type { BusyInterval } from './calendar';
import { NUDGE_END_GRACE_MS, NUDGE_HOLD_MAX_MIN } from './nudges';
import type { NudgeSettings, NudgeWindow } from './nudges';

export type HabitKind = 'habitJournal' | 'habitFlux';
export const HABIT_KINDS: readonly HabitKind[] = ['habitJournal', 'habitFlux'];

const HOUR_MS = 3600_000;
const MIN_MS = 60_000;
// At most this many of one kind a day: a guard on the gap, not a setting (Flux stops at its target).
export const HABIT_DAILY_CAP = 6;
// Not sent this long after it fell due (the poller was down): dropped, never caught up.
export const HABIT_DROP_MS = 75 * MIN_MS;
// Flux sets this close together are one session: opening Flux is the habit, not each set.
export const FLUX_SESSION_GAP_MS = 30 * MIN_MS;

// Where a tap lands: Log's capture box, or Flux.
export const HABIT_CAPTURE_PARAM = 'capture';
export const HABIT_PATH: Record<HabitKind, string> = {
  habitJournal: `/log?${HABIT_CAPTURE_PARAM}=log`,
  habitFlux: '/flux',
};

// Log: the gap is the setting. Flux: the day's own window (nudgeWindow, so already floored at the day start) split
// evenly around its target — 08–21 at 2 a day nudges near 12:20 and 16:40 — each pushed back by a session.
export const habitGapMs = (kind: HabitKind, s: NudgeSettings, win: NudgeWindow): number =>
  kind === 'habitJournal'
    ? s.nudgeJournalGapHours * HOUR_MS
    : Math.floor((win.end - win.start) / (s.nudgeFluxTarget + 1));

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
  s: NudgeSettings,
  win: NudgeWindow,
  f: HabitFacts,
): number | null {
  if (f.sentToday >= HABIT_DAILY_CAP) return null;
  if (kind === 'habitFlux' && Math.max(f.sentToday, f.doneToday) >= s.nudgeFluxTarget) return null;
  const due = Math.max(win.start, f.floor, f.activityAt ?? 0) + habitGapMs(kind, s, win);
  return due < win.end ? due : null;
}

// When a nudge due at `dueAt` goes: at once, or — when an event covers that moment — at the latest end
// of those events, at most NUDGE_HOLD_MAX_MIN later and never past the window. An event that starts
// after `dueAt` doesn't hold it.
export function holdUntil(dueAt: number, busy: readonly BusyInterval[], windowEnd: number): number {
  const ends = busy.filter((b) => b.startMs <= dueAt && b.endMs > dueAt).map((b) => b.endMs);
  if (ends.length === 0) return dueAt;
  return Math.max(
    dueAt,
    Math.min(Math.max(...ends), dueAt + NUDGE_HOLD_MAX_MIN * MIN_MS, windowEnd),
  );
}

// Too late to send — HABIT_DROP_MS after it fell due, or past the hours' grace: dropped, and the gap starts again from now.
export const habitLate = (dueAt: number, now: number, windowEnd: number): boolean =>
  now - dueAt > HABIT_DROP_MS || now > windowEnd + NUDGE_END_GRACE_MS;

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
