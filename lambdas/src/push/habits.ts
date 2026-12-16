import {
  addDays,
  dayKeyInZone,
  fluxSessions,
  HABIT_HOLD_MAX_MS,
  HABIT_KEY,
  HABIT_KINDS,
  HABIT_SETTINGS_DEFAULTS,
  habitCopy,
  habitDue,
  habitLate,
  habitSettingsError,
  habitWindow,
  holdUntil,
  reminderEnabled,
  USER_TIME_ZONE,
  userDueEpoch,
} from '@aperture/shared';
import type { BusyInterval, CalendarRef, HabitKind, HabitSettings } from '@aperture/shared';
import type { PushHabitKindState, PushHabitState, Repo } from '../ddb/repo';
import type { GoogleGateway } from '../google/gateway';
import type { CandidateSource, FoundCandidate } from './dispatch';

// The habit nudges (reminders.md → §2b): Log after a gap with no entry, Flux toward a daily target of
// sessions, inside the day's nudge hours (habitNudges.ts holds the rules). One more source for the tick:
// dedup (psent#<dueAt>#habit-…), the guard, the send and retries are the tick's own, and each goes as its
// own notification, never caught up.
//
// Zero reads on a quiet tick: the state row (`pq#n`) rides in the tick's one range read and caches the
// activity last seen. Activity only moves a due time later, so until the cached due time comes nothing
// more is read; then the activity is read once, strongly, and either the nudge is due or the cache moves.
// A due nudge inside a calendar event is held until it ends (at most 45 min, never past the window): one
// busy read per due nudge, stored as the hold, and the activity read again before it goes — a Log entry
// made during the hold cancels it. A busy read that fails, times out or finds no calendar reads as free.

export const HABIT_BUSY_TIMEOUT_MS = 3000;

// The calendars' busy intervals over [fromMs, toMs]; may throw.
export type BusyReader = (
  refs: readonly CalendarRef[],
  fromMs: number,
  toMs: number,
) => Promise<BusyInterval[]>;
export const noBusy: BusyReader = async () => [];

// Every Day-shape calendar, as getCalendarBusy reads them; one account's failure (a lapsed sign-in) is
// that account read as free, logged by name only.
export const liveBusyReader =
  (google: Pick<GoogleGateway, 'listBusy'>, log: (line: string) => void): BusyReader =>
  async (refs, fromMs, toMs) => {
    const reads = await Promise.allSettled(
      refs.map((r) => google.listBusy(r.accountSub, r.calendarId, fromMs, toMs)),
    );
    const out: BusyInterval[] = [];
    for (const r of reads)
      if (r.status === 'fulfilled') out.push(...r.value.intervals);
      else log(JSON.stringify({ event: 'habit_busy_free', name: errName(r.reason) }));
    return out;
  };

const errName = (err: unknown) => (err instanceof Error ? err.name : 'unknown');

async function busyOrFree(
  read: BusyReader,
  refs: readonly CalendarRef[],
  fromMs: number,
  toMs: number,
  log: (line: string) => void,
): Promise<BusyInterval[]> {
  if (refs.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(refs, fromMs, toMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), HABIT_BUSY_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    log(JSON.stringify({ event: 'habit_busy_free', name: errName(err) }));
    return [];
  } finally {
    clearTimeout(timer);
  }
}

interface Activity {
  activityAt: number | null; // newest Log createdAt / Flux completedAt in yesterday's and today's buckets
  today: number; // Log entries today, or Flux sessions today (the user's day, dayStartHour)
}

async function readActivity(repo: Repo, kind: HabitKind, day: string): Promise<Activity> {
  const from = addDays(day, -1);
  if (kind === 'habitJournal') {
    const entries = await repo.listLogRange(from, day, { consistent: true });
    return {
      activityAt: entries.length ? Math.max(...entries.map((e) => e.createdAt)) : null,
      today: entries.filter((e) => e.day === day).length,
    };
  }
  const sets = (await repo.listFluxRange(from, day, { consistent: true })).filter(
    (s) => s.deletedAt === null,
  );
  return {
    activityAt: sets.length ? Math.max(...sets.map((s) => s.completedAt)) : null,
    today: fluxSessions(sets.filter((s) => s.day === day).map((s) => s.completedAt)),
  };
}

const EMPTY: PushHabitKindState = {
  activityAt: null,
  done: 0,
  doneDay: null,
  hold: null,
  dropAt: null,
};

export const habitSource: CandidateSource = async (ctx) => {
  const { repo, settings, now, catchUp, own, notBefore, past, log } = ctx;
  if (catchUp) return []; // a late nudge is noise: never caught up
  const kinds = HABIT_KINDS.filter((k) => reminderEnabled(k, settings));
  if (kinds.length === 0) return [];
  const state = own.habit;
  if (!state) {
    // First sight (a deploy, a new user): the gap starts now, so nothing pings at once.
    await repo.putPushHabitIf({ firstSeen: now, kinds: {}, updatedAt: now }, null);
    return [];
  }
  const s: HabitSettings = {
    nudgeStartHour: settings.nudgeStartHour ?? HABIT_SETTINGS_DEFAULTS.nudgeStartHour,
    nudgeEndHour: settings.nudgeEndHour ?? HABIT_SETTINGS_DEFAULTS.nudgeEndHour,
    nudgeJournalGapHours:
      settings.nudgeJournalGapHours ?? HABIT_SETTINGS_DEFAULTS.nudgeJournalGapHours,
    nudgeFluxTarget: settings.nudgeFluxTarget ?? HABIT_SETTINGS_DEFAULTS.nudgeFluxTarget,
  };
  if (habitSettingsError(s)) return []; // both writers refuse one; never guess a window
  // The window and the cap go by the calendar day; the counts by the user's day, as Log and Flux bucket.
  const calDay = dayKeyInZone(now, USER_TIME_ZONE, 0);
  const win = habitWindow(calDay, s, userDueEpoch);
  const dayStart = userDueEpoch(calDay, '00:00');
  const userDay = dayKeyInZone(now, USER_TIME_ZONE, settings.dayStartHour ?? 4);
  const next: PushHabitState = { ...state, kinds: { ...state.kinds } };
  let dirty = false;
  const out: FoundCandidate[] = [];
  for (const kind of kinds) {
    const key = HABIT_KEY[kind];
    const went = own.sent.filter((r) => r.key === key && r.fireAt >= dayStart);
    const floor = Math.max(
      notBefore(kind),
      state.firstSeen,
      state.kinds[kind]?.dropAt ?? 0,
      ...went.map((r) => r.sentAt),
    );
    const facts = (activityAt: number | null, done: number) => ({
      activityAt,
      doneToday: done,
      sentToday: went.length,
      floor,
    });
    const k = state.kinds[kind] ?? EMPTY;
    const cached = habitDue(kind, s, win, facts(k.activityAt, k.doneDay === userDay ? k.done : 0));
    if (cached === null || cached > now) continue; // quiet: nothing read
    if (k.hold?.dueAt === cached && now < k.hold.sendAt) continue; // held for an event
    if (past()) break; // the tick's time is up: next tick
    const act = await readActivity(repo, kind, userDay);
    const due = habitDue(kind, s, win, facts(act.activityAt, act.today));
    let kk: PushHabitKindState = {
      ...k,
      activityAt: act.activityAt,
      done: kind === 'habitFlux' ? act.today : 0,
      doneDay: kind === 'habitFlux' ? userDay : null,
      hold: null,
    };
    if (due !== null && due <= now) {
      if (habitLate(due, now, win.end)) {
        kk = { ...kk, dropAt: now };
        log(JSON.stringify({ event: 'habit_dropped', kind }));
      } else {
        const sendAt =
          k.hold?.dueAt === due
            ? k.hold.sendAt
            : holdUntil(
                due,
                await busyOrFree(
                  ctx.busy,
                  settings.calendarShapeRefs ?? [],
                  due,
                  due + HABIT_HOLD_MAX_MS,
                  log,
                ),
                win.end,
              );
        if (now >= sendAt) {
          const { title, body } = habitCopy(kind, {
            now,
            lastAt: act.activityAt,
            today: act.today,
            target: s.nudgeFluxTarget,
          });
          out.push({ kind, fireAt: due, taskId: null, title, body, dueTime: null, key });
        } else kk = { ...kk, hold: { dueAt: due, sendAt } };
      }
    }
    if (JSON.stringify(kk) !== JSON.stringify(k)) {
      next.kinds[kind] = kk;
      dirty = true;
    }
  }
  if (dirty) {
    next.updatedAt = Math.max(now, state.updatedAt + 1);
    if (!(await repo.putPushHabitIf(next, state.updatedAt)))
      log(JSON.stringify({ event: 'habit_state_lost' }));
  }
  return out;
};
