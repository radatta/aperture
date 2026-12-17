import {
  addDays,
  fluxSessions,
  habitCopy,
  habitDue,
  habitLate,
  holdUntil,
  NUDGE_HOLD_MAX_MIN,
  NUDGE_KEY,
  userDueEpoch,
} from '@aperture/shared';
import type { BusyInterval, CalendarRef, HabitKind } from '@aperture/shared';
import type { PushHabitKindState, PushHabitState, Repo } from '../ddb/repo';
import type { GoogleGateway } from '../google/gateway';
import type { NudgeDecider, NudgeVerdict } from './nudges';

// The Log and Flux nudges (reminders.md → §2b): Log after a gap with no entry, Flux toward a daily target of
// sessions, inside the day's nudge hours (habitNudges.ts holds the rules), decided for nudgeSource (nudges.ts).
// A verdict's fireAt is its due time, never the tick's: the dedup row (psent#<dueAt>#habit-…) then makes two
// overlapping ticks one notification.
//
// Zero reads on a quiet tick: the state row (`pq#n`) rides in the tick's one range read and caches the
// activity last seen. Activity only moves a due time later, so until the cached due time comes nothing
// more is read; then the activity is read once, strongly, and either the nudge is due or the cache moves.
// A due nudge inside a calendar event is held until it ends (at most 45 min, never past the window): one
// busy read per due nudge, stored as the hold, and the activity read again before it goes — a Log entry
// made during the hold cancels it. A busy read that fails, times out or finds no calendar reads as free.

// What a user's tick may wait on their calendars in all, from its first busy read: a stuck Google costs it this
// once, however many nudges are due.
export const HABIT_BUSY_TIMEOUT_MS = 3000;
interface BusyBudget {
  timeout: () => Promise<never>; // rejects when the time is up; the first call starts the clock
  spent: () => boolean;
  stop: () => void;
}
function busyBudget(): BusyBudget {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over: Promise<never> | undefined;
  let spent = false;
  return {
    timeout: () =>
      (over ??= new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          spent = true;
          reject(new Error('timeout'));
        }, HABIT_BUSY_TIMEOUT_MS);
      })),
    spent: () => spent,
    stop: () => clearTimeout(timer),
  };
}

// The calendars' busy intervals over [fromMs, toMs]; may throw. What it has to say goes to the tick's `log`.
export type BusyReader = (
  refs: readonly CalendarRef[],
  fromMs: number,
  toMs: number,
  log: (line: string) => void,
) => Promise<BusyInterval[]>;
export const noBusy: BusyReader = async () => [];

// Every Day-shape calendar, as getCalendarBusy reads them; one account's failure (a lapsed sign-in) is
// that account read as free, logged by name only.
export const liveBusyReader =
  (google: Pick<GoogleGateway, 'listBusy'>): BusyReader =>
  async (refs, fromMs, toMs, log) => {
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
  budget: BusyBudget,
  log: (line: string) => void,
): Promise<BusyInterval[]> {
  if (refs.length === 0 || budget.spent()) return [];
  // A read that loses the race ends on its own, maybe in a later tick: by then it has nothing to add.
  let done = false;
  const logIfOpen = (line: string) => {
    if (!done) log(line);
  };
  try {
    return await Promise.race([read(refs, fromMs, toMs, logIfOpen), budget.timeout()]);
  } catch (err) {
    log(JSON.stringify({ event: 'habit_busy_free', name: errName(err) }));
    return [];
  } finally {
    done = true;
  }
}

interface Activity {
  activityAt: number | null; // newest Log createdAt / Flux completedAt in yesterday's and today's buckets
  today: number; // Log entries today, or Flux sessions today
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
  const sets = (await repo.fuelStore().fluxSets(from, day, true)).filter(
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

export const habitDecide: NudgeDecider<HabitKind> = async (ctx, { s, day, win }, kinds) => {
  const { repo, settings, now, own, notBefore, past, log } = ctx;
  const state = own.habit;
  if (!state) {
    // First sight (a deploy, a new user): the gap starts now, so nothing pings at once.
    await repo.putPushHabitIf({ firstSeen: now, kinds: {}, updatedAt: now }, null);
    return [];
  }
  // Inside the hours the calendar day is the app's day too (nudgeWindow starts no earlier than the day start), so
  // one day serves the window, the cap and the counts as Log and Flux bucket them.
  const dayStart = userDueEpoch(day, '00:00');
  const next: PushHabitState = { ...state, kinds: { ...state.kinds } };
  let dirty = false;
  const out: NudgeVerdict<HabitKind>[] = [];
  const budget = busyBudget();
  for (const kind of kinds) {
    const went = own.sent.filter((r) => r.key === NUDGE_KEY[kind] && r.fireAt >= dayStart);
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
    const cached = habitDue(kind, s, win, facts(k.activityAt, k.doneDay === day ? k.done : 0));
    if (cached === null || cached > now) continue; // quiet: nothing read
    if (k.hold?.dueAt === cached && now < k.hold.sendAt) continue; // held for an event
    if (past()) break; // the tick's time is up: next tick
    const act = await readActivity(repo, kind, day);
    const due = habitDue(kind, s, win, facts(act.activityAt, act.today));
    let kk: PushHabitKindState = {
      ...k,
      activityAt: act.activityAt,
      done: kind === 'habitFlux' ? act.today : 0,
      doneDay: kind === 'habitFlux' ? day : null,
      hold: null,
    };
    if (due !== null && due <= now) {
      const held = k.hold?.dueAt === due ? k.hold : null;
      // When it could first go. Deleting the newest entry moves the due time back, maybe by hours: that isn't a
      // nudge the poller missed, so it counts from the due time it was waiting for. The cache holds the earlier
      // one while an event holds it, so there the wait is read back from the hold.
      const readyAt = Math.max(due, cached, held ? held.sendAt - NUDGE_HOLD_MAX_MIN * 60_000 : 0);
      if (habitLate(readyAt, now, win.end)) {
        kk = { ...kk, dropAt: now };
        log(JSON.stringify({ event: 'habit_dropped', kind }));
      } else {
        const sendAt =
          held !== null
            ? held.sendAt
            : holdUntil(
                readyAt,
                await busyOrFree(
                  ctx.busy,
                  settings.calendarShapeRefs ?? [],
                  readyAt,
                  readyAt + NUDGE_HOLD_MAX_MIN * 60_000,
                  budget,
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
          out.push({ kind, fireAt: due, copy: { title, body } });
        } else kk = { ...kk, hold: { dueAt: due, sendAt } };
      }
    }
    if (JSON.stringify(kk) !== JSON.stringify(k)) {
      next.kinds[kind] = kk;
      dirty = true;
    }
  }
  budget.stop();
  if (dirty) {
    next.updatedAt = Math.max(now, state.updatedAt + 1);
    if (!(await repo.putPushHabitIf(next, state.updatedAt)))
      log(JSON.stringify({ event: 'habit_state_lost' }));
  }
  return out;
};
