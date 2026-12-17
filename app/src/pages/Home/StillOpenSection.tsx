import { useRef, useState } from 'react';
import { addDays, beforeDayStart, endsAfterParent, fmtClock12, parentOf } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Text } from '../../components/Text';
import { useRowAction } from '../../lib/useRowAction';
import { useAddToDay } from '../../data/hooks/useAddToDay';
import { useAllTasks, useSetDue } from '../../data/hooks/useTasks';
import { usePlansForDay } from '../../data/hooks/usePlans';
import { usePomodoro } from '../../modules/pomodoro/pomodoro-context';
import { CategoryTag } from '../../modules/tasks/CategoryTag';
import { useTodayPlan } from '../../modules/tasks/useTodayPlan';
import { stillOpen } from '../../modules/home/stillOpen';
import type { TodayRow } from '../../modules/tasks/todayRows';

const LEFT_KEY = 'aperture.night.left';

// "Leave" is for this session only — tomorrow morning the stale sweep puts it back in the backlog.
function readLeft(day: string): Set<string> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(LEFT_KEY) ?? 'null') as {
      day: string;
      ids: string[];
    } | null;
    return new Set(raw?.day === day ? raw.ids : []);
  } catch {
    return new Set();
  }
}
function writeLeft(day: string, ids: Set<string>): void {
  try {
    sessionStorage.setItem(LEFT_KEY, JSON.stringify({ day, ids: [...ids] }));
  } catch {
    // not persisted — it's still hidden until the page reloads
  }
}

// Night: every unfinished thing from today gets a "when?" — Tomorrow, Backlog, or Leave it. A timed
// one (on today by its time) has no Backlog: its Tomorrow moves the time a day, calendar block with it
// — and isn't offered when that would end a part after its parent's deadline (lenses.md D8, D13).
// No count and no red: unfinished is information, not a verdict. Lives inside
// "Today in review".
export function StillOpenSection({ today, dayStartHour }: { today: string; dayStartHour: number }) {
  const tomorrow = addDays(today, 1);
  const { rows, isError: todayError, totalCount } = useTodayPlan();
  const tomorrowQ = usePlansForDay(tomorrow);
  const toTomorrow = useAddToDay(tomorrow);
  const { unplan } = useAddToDay();
  const setDue = useSetDue();
  const { data: tasks = [] } = useAllTasks();
  const { stopWork, startFocus } = usePomodoro();
  const [left, setLeft] = useState(() => readLeft(today));
  // Once something's been answered, the section closes on a line instead of vanishing — focus needs
  // somewhere to land when the last row goes.
  const [answered, setAnswered] = useState(false);
  const headingRef = useRef<HTMLDivElement>(null);
  const action = useRowAction(headingRef);

  // An error only matters with nothing in hand; a failed background refetch keeps the last answer.
  if ((todayError && totalCount === 0) || (tomorrowQ.isError && !tomorrowQ.data))
    return (
      <Text size="sm" tone="danger" className="border-t border-line pt-3">
        Couldn&apos;t load today&apos;s plan to ask what&apos;s still open.
      </Text>
    );
  const open = stillOpen(rows, new Set((tomorrowQ.data ?? []).map((p) => p.taskId)), left);
  // Until tomorrow's plan loads we can't tell what's already headed there — show nothing yet.
  if (!tomorrowQ.data) return null;
  // A row that went anyway (another device moved it): said under the list rather than not at all. Not one left since.
  const goneUnsaid =
    action.failedId !== null &&
    !left.has(action.failedId) &&
    !open.some((r) => r.task.id === action.failedId);
  if (open.length === 0)
    return answered ? (
      <div ref={headingRef} tabIndex={-1} className="border-t border-line pt-3 outline-none">
        <Text size="sm" tone="muted">
          Everything open has a when.
        </Text>
        {goneUnsaid && <NotSaved />}
      </div>
    ) : null;

  // Backlog on a started task: stop its running focus first, so the session's minutes land now
  // instead of accruing onto a task that's no longer in play. If the unplan then fails, its minutes
  // are already on the task; a fresh focus block (from zero — the day's sessions sum the same) puts
  // the row back as it was, and the row says the save failed. A stop that fails, or a check for a timer
  // that does, stops here: the timer and the task stay as they are, and the row says so.
  async function toBacklog(r: TodayRow) {
    const stopped = await stopWork(r.task.id);
    try {
      if (r.plan) await unplan(r.plan, r.task, { fromInProgress: true });
    } catch (err) {
      if (stopped) await startFocus({ taskId: r.task.id });
      throw err;
    }
  }
  // Same clock, the next day — unless that ends a part after its parent's deadline.
  const nextDue = ({ task }: TodayRow) => ({
    dueDay: addDays(task.dueDay!, 1),
    dueTime: task.dueTime,
  });
  const retime = (r: TodayRow) => setDue.mutateAsync({ id: r.task.id, due: nextDue(r) });
  const canRetime = (r: TodayRow) => {
    const parent = parentOf(tasks, r.task);
    return !parent || !endsAfterParent(nextDue(r), parent);
  };

  const answer = (id: string, fn: () => Promise<unknown>) => {
    setAnswered(true);
    return action.run(id, fn);
  };

  function leave(id: string) {
    setAnswered(true);
    const next = new Set(left).add(id);
    setLeft(next);
    writeLeft(today, next);
    requestAnimationFrame(() => headingRef.current?.focus()); // the row, and its button, just left
  }

  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3">
      <div ref={headingRef} tabIndex={-1} className="outline-none">
        <Text size="xs" tone="muted" weight="medium" className="uppercase tracking-wider">
          Still open — when?
        </Text>
      </div>
      <Text size="sm" tone="muted">
        Unfinished is fine. Say when.
      </Text>
      {open.map((r) => (
        <StillOpenRow
          key={r.plan?.id ?? r.task.id}
          row={r}
          dayStartHour={dayStartHour}
          busy={action.isBusy(r.task.id)}
          failed={action.failedIds.has(r.task.id)}
          // Tomorrow keeps today's row as history; a started task stays started. A timed task's
          // Tomorrow is its time, a day on — Leave only, if that's past its parent's deadline.
          onTomorrow={
            r.byTime && !canRetime(r)
              ? undefined
              : () => answer(r.task.id, () => (r.byTime ? retime(r) : toTomorrow.addToDay(r.task)))
          }
          // Backlog is a real rollover, started or not — the task keeps its locked estimate + time.
          onBacklog={r.byTime ? undefined : () => answer(r.task.id, () => toBacklog(r))}
          onLeave={() => leave(r.task.id)}
        />
      ))}
      {goneUnsaid && <NotSaved />}
    </div>
  );
}

function NotSaved() {
  return (
    <div role="alert">
      <Text size="sm" tone="danger">
        Couldn&apos;t save that — try again.
      </Text>
    </div>
  );
}

function StillOpenRow({
  row,
  dayStartHour,
  busy,
  failed,
  onTomorrow,
  onBacklog,
  onLeave,
}: {
  row: TodayRow;
  dayStartHour: number;
  busy: boolean;
  failed: boolean;
  onTomorrow?: () => void;
  onBacklog?: () => void;
  onLeave: () => void;
}) {
  const { task } = row;
  return (
    <div role="group" aria-label={task.title} className="flex flex-col gap-1">
      {/* Stacked on phones so every row's buttons line up, whatever the title's length. */}
      <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Text size="sm" className="min-w-0 truncate">
            {task.title}
          </Text>
          <CategoryTag categoryId={task.categoryId} />
          {row.byTime && task.dueTime && (
            <Text size="xs" tone="muted" className="shrink-0">
              {/* The clock alone would read as this morning; tonight's small hours say so. */}
              {task.parentId ? 'ends' : 'due'}{' '}
              {beforeDayStart(task.dueTime, dayStartHour) && 'tonight '}
              {fmtClock12(task.dueTime)}
            </Text>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onTomorrow && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={onTomorrow}>
              Tomorrow
            </Button>
          )}
          {onBacklog && (
            <Button variant="quiet" size="sm" disabled={busy} onClick={onBacklog}>
              Backlog
            </Button>
          )}
          <Button variant="quiet" size="sm" disabled={busy} onClick={onLeave}>
            Leave
          </Button>
        </div>
      </div>
      {failed && <NotSaved />}
    </div>
  );
}
