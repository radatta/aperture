// Repeating tasks on the clock (docs/areas/tasks/recurring.md → D10): the poller's second pass, after the
// reminders (pushDispatch.ts). For each user whose day has started it does what a load's getDay does to tasks —
// today's due occurrences, then the stale sweep — whether or not the app is opened, devices or none.
//
// The user's `series#` row (ddb/pushRegistry.ts) says when: it is read with the push users' rows, so a minute with
// nothing due costs nothing more. The mark is written last, so a pass that throws or is killed runs again on the
// next tick; every step of it is safe to repeat. Only today is ever made: a whole day with no tick and no load
// stays missed.
import { addDays, dayKeyInZone, userDueEpoch, USER_TIME_ZONE } from '@aperture/shared';
import { BackendClient } from './backend';
import type { DocClient } from './ddb/DocClient';
import { PushRegistry } from './ddb/pushRegistry';
import type { SeriesClockRow } from './ddb/pushRegistry';
import { Repo } from './ddb/repo';
import type { Writes } from './ddb/writes';
import type { GoogleGateway } from './google/gateway';

// No new calendar call with less than this left before Lambda's own timeout: the one it may be in (a token and an
// insert, 4 s each), then the sweep and the mark. Until then the pass may make events, however long its reads took:
// with the app closed, nobody is there to tap Retry.
const SYNC_TAIL_MS = 10_000;
// Start no user's pass with less than this left: the tail, and time to read the tasks and begin.
export const SERIES_PASS_MIN_MS = SYNC_TAIL_MS + 4_000;

export interface SeriesTickDeps {
  doc: DocClient;
  writes: Writes;
  google: GoogleGateway;
  now: () => number;
  rows: () => Promise<SeriesClockRow[]>;
  remaining?: () => number; // ms before the Lambda is stopped; none → no floor, and the calendar gets a load's 3 s
  log?: (line: string) => void;
}

// The first instant dayKeyInZone calls `day`: that many hours after midnight, not the wall clock's hour, which is an
// hour off on a clock-change day.
const startOf = (day: string, dayStartHour: number): number =>
  userDueEpoch(day, '00:00') + dayStartHour * 3_600_000;

export async function runSeriesTick(deps: SeriesTickDeps): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const registry = new PushRegistry(deps.doc, deps.writes);
  const faults: unknown[] = [];
  for (const row of await deps.rows()) {
    if (deps.now() < row.nextAt) continue;
    if (deps.remaining && deps.remaining() < SERIES_PASS_MIN_MS) {
      log(JSON.stringify({ event: 'series_deferred' })); // still due: the next tick runs it
      break;
    }
    try {
      const now = deps.now();
      const backend = new BackendClient(new Repo(deps.doc, deps.writes, row.userId), {
        userId: row.userId,
        now: deps.now,
        google: deps.google,
      });
      // The day as getDay judges it: the user's zone and day start, read now. Consistent: a day start just moved
      // earlier made this row due (updateSettings), and a mark at the old hour would undo that.
      const { dayStartHour } = await backend.getSettings({ consistent: true });
      const day = dayKeyInZone(now, USER_TIME_ZONE, dayStartHour);
      // Made already: the day start moved later since the mark. Only the next time is put right.
      const made = row.doneDay !== null && row.doneDay >= day;
      if (!made)
        await backend.openDay(day, deps.remaining && Date.now() + deps.remaining() - SYNC_TAIL_MS);
      const doneDay = made ? row.doneDay! : day;
      const marked = await registry.markSeries(
        row,
        doneDay,
        startOf(addDays(doneDay, 1), dayStartHour),
        deps.now(),
      );
      if (!made) log(JSON.stringify({ event: 'series_day', day, marked }));
    } catch (err) {
      // One user's fault never starves the next; the tick still fails at the end (the Errors alarm).
      faults.push(err);
      log(
        JSON.stringify({
          event: 'series_failed',
          name: err instanceof Error ? err.name : 'unknown',
        }),
      );
    }
  }
  if (faults.length > 0) throw faults[0];
}
