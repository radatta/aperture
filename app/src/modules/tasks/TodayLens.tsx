import { useRef } from 'react';
import { timeDecidesDay } from '@aperture/shared';
import type { Task } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { Field } from '../../components/Field';
import { MiniBar } from '../../components/MiniBar';
import { LoadError } from '../../components/LoadError';
import { SaveError } from '../../components/SaveError';
import { Text } from '../../components/Text';
import { PlusIcon } from '../../components/icons';
import { fmtDuration } from '../../lib/format';
import { useFieldSave } from '../../lib/useFieldSave';
import { useRowAction } from '../../lib/useRowAction';
import { useAddToDay } from '../../data/hooks/useAddToDay';
import { useDay, useRereadDay, useSetCapacity } from '../../data/hooks/useDay';
import { doneToday } from './doneToday';
import { GroupHeader } from './GroupHeader';
import { TaskCard } from './TaskCard';
import { useCollapsedGroups } from './useTaskQuery';
import { useTodayPlan } from './useTodayPlan';

// The Today lens — the morning plan pass (PRODUCT §3 ☀️): set the day's capacity and see planned
// hours vs available, over today's work: the timed tasks whose time falls today ("By time", by clock —
// their time put them here, so nothing to unplan; lenses.md D13), then today's plan in its own order.
// Pulling work in happens from Week and Backlog (or Home's "+ Add"); this lens is the plan itself.
// Finished work leaves the plan list for a collapsed "Done today" group at the bottom (lenses.md D11);
// its rows stay, so capacity still counts it.
export function TodayLens({ tasks, onOpenWeek }: { tasks: Task[]; onOpenWeek: () => void }) {
  const { day, dayStartHour, rows, plannedMin, pva, isPending, isError, dayError, retry } =
    useTodayPlan();
  const { data: dayRec } = useDay(day);
  const { addToDay, unplan } = useAddToDay();
  const listRef = useRef<HTMLDivElement>(null);
  const action = useRowAction(listRef);
  const collapsed = useCollapsedGroups();

  const { open, done } = doneToday(rows, tasks, day, dayStartHour);
  const allDone = open.length === 0 && rows.some(({ task }) => task.status === 'done');
  const doneOpen = !collapsed.isCollapsed(DONE_KEY, true);
  const onPlan = new Set(rows.map((r) => r.task.id));
  // Started but not on today's plan — still today's business, one tier down.
  const offPlan = tasks.filter((t) => t.status === 'in_progress' && !onPlan.has(t.id));
  const byTime = open.filter((r) => r.byTime);
  const planned = open.filter((r) => !r.byTime);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex flex-col gap-3">
          {/* A failed day read can't show the capacity, and an empty field would save over it. */}
          {dayError ? (
            <LoadError onRetry={retry}>Couldn’t load today’s capacity.</LoadError>
          ) : !dayRec ? null : (
            <CapacityField day={day} stored={dayRec.capacityHours ?? null} />
          )}
          {dayError || !dayRec ? null : pva.availableMin === null ? (
            <Text size="sm" tone="muted">
              {fmtDuration(plannedMin)} planned. Set your available hours to see if you&apos;re
              over-scoping.
            </Text>
          ) : (
            <div className="flex flex-col gap-2">
              <MiniBar plannedMin={pva.plannedMin} availableMin={pva.availableMin} />
              <Text size="sm" tone={pva.over ? 'gold' : 'muted'} tabular>
                {fmtDuration(plannedMin)} planned into a {fmtDuration(pva.availableMin)} day
                {pva.over ? ` · ${fmtDuration(pva.overByMin)} over` : ''}
              </Text>
            </div>
          )}
        </div>
      </Card>

      <div ref={listRef} tabIndex={-1} className="flex flex-col gap-2 outline-none">
        {/* With timed rows, "By time" leads and "Planned today" heads the plan below it. */}
        {byTime.length === 0 && (
          <Text size="xs" tone="muted" weight="medium" className="uppercase tracking-wider">
            Planned today
          </Text>
        )}
        <div ref={action.lineRef} role="status">
          {action.failed && (
            <Text size="sm" tone="danger">
              Couldn&apos;t save that — try again.
            </Text>
          )}
        </div>
        {allDone ? (
          <EmptyState
            title="Everything planned is done."
            action={
              <Button variant="ghost" size="sm" onClick={onOpenWeek}>
                Open Week
              </Button>
            }
          >
            Pull more in from Week if there&apos;s day left.
          </EmptyState>
        ) : open.length === 0 ? (
          <EmptyState
            pending={isPending}
            error={isError}
            onRetry={retry}
            title="Nothing planned yet."
            action={
              <Button variant="ghost" size="sm" onClick={onOpenWeek}>
                Open Week
              </Button>
            }
          >
            Pull something in from Week or the backlog.
          </EmptyState>
        ) : (
          <>
            {byTime.length > 0 && (
              <Text size="xs" tone="muted" weight="medium" className="uppercase tracking-wider">
                By time
              </Text>
            )}
            {byTime.map(({ task }) => (
              <TaskCard key={task.id} task={task} />
            ))}
            {byTime.length > 0 && planned.length > 0 && (
              <Text
                size="xs"
                tone="muted"
                weight="medium"
                className="mt-2 uppercase tracking-wider"
              >
                Planned today
              </Text>
            )}
            {planned.map(({ plan, task }) => (
              <TaskCard
                key={plan!.id}
                task={task}
                actions={
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={action.isBusy(task.id)}
                    onClick={() => action.run(task.id, () => unplan(plan!, task))}
                  >
                    Unplan
                  </Button>
                }
              />
            ))}
          </>
        )}
      </div>

      {offPlan.length > 0 && (
        <div className="flex flex-col gap-2">
          <Text size="xs" tone="muted" weight="medium" className="uppercase tracking-wider">
            In progress · not planned today
          </Text>
          {offPlan.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              actions={
                // A timed task's day is its time: nothing to add (lenses.md D13).
                !timeDecidesDay(task) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="gap-1"
                    disabled={action.isBusy(task.id)}
                    aria-label={`Add ${task.title} to today`}
                    onClick={() => action.run(task.id, () => addToDay(task))}
                  >
                    <PlusIcon size={13} />
                    {/* Icon-only on phones: the title needs the room; the aria-label names it. */}
                    <span className="max-sm:hidden">Today</span>
                  </Button>
                )
              }
            />
          ))}
        </div>
      )}

      {done.length > 0 && (
        <section aria-label="Done today" className="flex flex-col gap-2">
          <GroupHeader
            label="Done today"
            count={done.length}
            isOpen={doneOpen}
            onToggle={() => collapsed.toggle(DONE_KEY, true)}
          />
          {doneOpen && done.map((task) => <TaskCard key={task.id} task={task} />)}
        </section>
      )}
    </div>
  );
}

// Its collapsed choice lives with the list lenses' groups (useCollapsedGroups); it starts collapsed.
// Can't clash with a list group's `${place}:${key}`: a search from Today never shows the done place.
const DONE_KEY = 'today:done';

// The typical shapes of a day. The over-scoping catch only fires once capacity is set, and an
// empty number box asking for a decimal is the most skippable control on the page — one tap gets
// you to the number that makes the whole morning pass work.
const CAPACITY_PRESETS = [2, 4, 6, 8];

// Manual hours-available (v1 capacity is a number, not calendar-derived). Saves on blur/Enter, and only what was
// typed (useFieldSave).
function CapacityField({ day, stored }: { day: string; stored: number | null }) {
  const setCapacity = useSetCapacity();
  const reread = useRereadDay();
  const inputRef = useRef<HTMLInputElement>(null);
  const field = useFieldSave<number | null>({
    id: 'day:capacity',
    scope: day,
    stored: stored?.toString() ?? '',
    parse: (text) => {
      // Half a number ("-", "1e") reads as '' from a number box: refused, or it would clear the hours. A preset isn't
      // in the box yet.
      const n = Number(text);
      if ((text === '' && inputRef.current?.validity.badInput) || !(n >= 0))
        return { error: 'Enter hours, like 4 or 4.5.' };
      return text.trim() === '' ? { value: null, text: '' } : { value: n, text: String(n) };
    },
    save: (capacityHours) => setCapacity.mutateAsync({ day, capacityHours }),
    reread: async () => (await reread(day)).capacityHours?.toString() ?? '',
  });
  // In an empty box, half a number is no change to React ('' to ''), so onChange never ran: hand it over to be refused.
  const readHalf = () => {
    if (inputRef.current?.validity.badInput) field.onChange('');
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-3">
        <Field
          ref={inputRef}
          label="Hours available today"
          type="number"
          min={0}
          step={0.5}
          inputMode="decimal"
          placeholder="—"
          value={field.text}
          onChange={(e) => field.onChange(e.target.value)}
          onBlur={() => {
            readHalf();
            field.onBlur();
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            readHalf();
            field.saveNow();
          }}
          aria-invalid={field.error !== null}
          aria-describedby={field.error ? 'capacity-error' : undefined}
          className="w-32"
        />
        <div className="flex gap-1.5 pb-0.5">
          {CAPACITY_PRESETS.map((h) => (
            <Button
              key={h}
              variant={Number(field.text) === h ? 'primary' : 'ghost'}
              size="sm"
              aria-pressed={Number(field.text) === h}
              // Keep focus in the input: otherwise clicking a preset blurs it and saves the old typed
              // value on the way to this one.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => field.put(String(h))}
            >
              {h}h
            </Button>
          ))}
        </div>
      </div>
      {field.error && (
        <SaveError
          id="capacity-error"
          error={field.error}
          onRetry={field.canRetry ? field.saveNow : undefined}
        />
      )}
    </div>
  );
}
