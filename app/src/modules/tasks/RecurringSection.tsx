import { useState } from 'react';
import {
  dayOfMonth,
  fmtMonthShortDay,
  nextSeriesDays,
  timeKeyOfInput,
  todayKey,
} from '@aperture/shared';
import type { RecurrenceRule, TaskSeries } from '@aperture/shared';
import { Button } from '../../components/Button';
import { LoadError } from '../../components/LoadError';
import { Card } from '../../components/Card';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { EmptyState } from '../../components/EmptyState';
import { Text } from '../../components/Text';
import { PlusIcon } from '../../components/icons';
import { useCategoryOptions } from '../../data/hooks/useCategories';
import { useDeactivateSeries, useSeries, useUpsertSeries } from '../../data/hooks/useSeries';
import { useDisclosure } from '../../lib/useDisclosure';
import { useSettings } from '../../data/hooks/useSettings';
import { CategoryTag } from './CategoryTag';
import { seriesSummary, shortDay } from './taskMath';

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
type Kind = RecurrenceRule['kind'];
// The cadence's due offset (recurring.md D1, D6): '' = no due date, else days after the occurrence's day.
const DUE_OPTIONS = [
  { value: '', label: 'No due date' },
  { value: '0', label: 'Same day' },
  { value: '1', label: 'Next day' },
  ...[2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: `In ${n} days` })),
];
// A monthly rule's day (recurring.md D9): 31 is each month's last day, as is any day a month is too short for.
const MONTH_DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({
  value: String(i + 1),
  label: i === 30 ? '31 (last day)' : String(i + 1),
}));

// Recurring tasks: each occurrence is a real task (its own estimate/actual → its own calibration
// point), made at its day's start (recurring.md D10). This tab creates/lists the templates.
export function RecurringSection() {
  const seriesQ = useSeries();
  const { data: series = [] } = seriesQ;
  const active = series.filter((s) => s.active);
  const seriesFailed = seriesQ.isError && seriesQ.data === undefined;
  return (
    <div className="flex flex-col gap-4">
      <SeriesForm />
      <div className="flex flex-col gap-2">
        <Text size="xs" tone="muted" weight="medium" className="uppercase tracking-wider">
          Active series
        </Text>
        {seriesQ.isPending || seriesFailed ? (
          <EmptyState
            pending={!seriesFailed}
            error={seriesFailed}
            onRetry={() => void seriesQ.refetch()}
            title=""
          />
        ) : active.length === 0 ? (
          <Text tone="muted" size="sm">
            No recurring tasks yet.
          </Text>
        ) : (
          active.map((s) => <SeriesRow key={s.id} series={s} />)
        )}
      </div>
    </div>
  );
}

function SeriesRow({ series }: { series: TaskSeries }) {
  const deactivate = useDeactivateSeries();
  const { data: settings } = useSettings();
  const today = todayKey(settings?.dayStartHour ?? 4);
  return (
    <Card>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Text weight="medium" className="truncate">
            {series.title}
          </Text>
          <div className="flex items-center gap-2">
            <CategoryTag categoryId={series.categoryId} />
            <Text size="xs" tone="muted">
              {seriesSummary(series, today)}
            </Text>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => deactivate.mutate(series.id)}>
          Stop
        </Button>
      </div>
    </Card>
  );
}

function SeriesForm() {
  const { data: settings } = useSettings();
  const categoryOptions = useCategoryOptions(null);
  const upsert = useUpsertSeries();

  const { open, triggerRef, onOpen, onClose } = useDisclosure();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<Kind>('weekdays');
  const [interval, setInterval] = useState('2');
  const [days, setDays] = useState<number[]>([1, 3, 5]);
  const [monthDay, setMonthDay] = useState(''); // '' = today's day of month
  const [estimate, setEstimate] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [dueOffset, setDueOffset] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [until, setUntil] = useState('');
  const [error, setError] = useState<string | null>(null);
  // A weekly rule with no day never makes a task, so Save is refused until one is picked. The line shows from
  // that press while the rule still has no day, and goes once a day or another kind is picked. The count keys it,
  // so a second refused press re-announces it.
  const [refusals, setRefusals] = useState(0);
  const noDays = kind === 'weekly' && days.length === 0;

  const today = todayKey(settings?.dayStartHour ?? 4);
  const monthDayValue = monthDay || String(dayOfMonth(today));

  function buildRule(): RecurrenceRule {
    switch (kind) {
      case 'daily':
        return { kind: 'daily' };
      case 'weekdays':
        return { kind: 'weekdays' };
      case 'weekly':
        return { kind: 'weekly', daysOfWeek: days };
      case 'everyN':
        return { kind: 'everyN', interval: Math.max(1, Number(interval) || 1) };
      case 'monthly':
        return { kind: 'monthly', day: Number(monthDayValue) };
    }
  }

  // The monthly preview: the next three days the draft would spawn, from the same rule the spawn uses (D9).
  const nextDays =
    kind === 'monthly'
      ? nextSeriesDays({ rule: buildRule(), anchorDate: today, until: until || null }, today, 3)
      : [];

  async function create() {
    // `title` only clears after the await, so an unguarded second Enter would create two series.
    if (!title.trim() || upsert.isPending) return;
    setError(null);
    if (noDays) return setRefusals((n) => n + 1);
    try {
      await upsert.mutateAsync({
        title: title.trim(),
        categoryId: categoryId || null,
        defaultEstimateMin: estimate === '' ? null : Number(estimate),
        rule: buildRule(),
        // the day at Save, not at the last render: a form left open across the day start anchors on the new day
        anchorDate: todayKey(settings?.dayStartHour ?? 4),
        dueOffsetDays: dueOffset === '' ? null : Number(dueOffset),
        dueTime: dueOffset === '' ? null : dueTime || null,
        until: until || null,
      });
    } catch (err) {
      // The draft stays: a refused save is said, never swallowed.
      setError(err instanceof Error ? err.message : 'Couldn’t add the series.');
      return;
    }
    setTitle('');
    setEstimate('');
    setRefusals(0);
    onClose();
  }

  // Cancel discards the draft; the rule/day selection, due offset and time, and until stay, since that's the shape
  // of series you tend to make repeatedly (a term's courses share an end).
  function cancel() {
    setTitle('');
    setEstimate('');
    setError(null);
    setRefusals(0);
    onClose();
  }

  // Collapsed by default, same reasoning as the habit form: the tab's job is to show what already
  // recurs, not to greet you with a six-control form.
  if (!open) {
    return (
      <div>
        <Button ref={triggerRef} variant="ghost" size="sm" onClick={onOpen} className="gap-1.5">
          <PlusIcon size={15} /> New recurring task
        </Button>
      </div>
    );
  }

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <Text size="sm" weight="medium">
          New recurring task
        </Text>
        <div className="flex flex-wrap items-end gap-3">
          <Field
            autoFocus
            label="Title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="w-56"
            placeholder="Standup, review inbox…"
          />
          <Select
            label="Repeats"
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind)}
            options={[
              { value: 'daily', label: 'Every day' },
              { value: 'weekdays', label: 'Weekdays' },
              { value: 'weekly', label: 'Weekly (pick days)' },
              { value: 'everyN', label: 'Every N days' },
              { value: 'monthly', label: 'Monthly (pick a day)' },
            ]}
            className="w-52"
          />
          {kind === 'monthly' && (
            <Select
              label="Day of month"
              value={monthDayValue}
              onChange={(e) => setMonthDay(e.target.value)}
              options={MONTH_DAY_OPTIONS}
              className="w-36"
            />
          )}
          {kind === 'everyN' && (
            <Field
              label="N"
              type="number"
              min={1}
              value={interval}
              onChange={(e) => setInterval(e.target.value)}
              className="w-20"
            />
          )}
          <Field
            label="Estimate (min)"
            type="number"
            min={0}
            value={estimate}
            onChange={(e) => setEstimate(e.target.value)}
            className="w-28"
          />
          <Select
            label="Category"
            placeholder="Uncategorized"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            options={categoryOptions.options}
            disabled={categoryOptions.failed}
            className="w-40"
          />
          {categoryOptions.failed && (
            <LoadError size="xs" onRetry={categoryOptions.retry}>
              Couldn’t load categories.
            </LoadError>
          )}
          {/* The cadence: when each occurrence is due, counted from its day, and by what time (D8); the
              last day it recurs. A time needs a due day, so "No due date" hides and clears it. */}
          <Select
            label="Due"
            value={dueOffset}
            onChange={(e) => {
              setDueOffset(e.target.value);
              if (e.target.value === '') setDueTime('');
            }}
            options={DUE_OPTIONS}
            className="w-36"
          />
          {dueOffset !== '' && (
            <Field
              label="Due time"
              type="time"
              step={60}
              value={dueTime}
              onChange={(e) => setDueTime(timeKeyOfInput(e.target.value))}
              className="w-32"
            />
          )}
          <Field
            label="Until"
            type="date"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
            className="w-40"
          />
        </div>
        {kind === 'monthly' && (
          <Text size="xs" tone="muted">
            {nextDays.length
              ? `Next: ${nextDays.map(fmtMonthShortDay).join(', ')}`
              : `No occurrence on or before ${shortDay(until, today)}`}
            {Number(monthDayValue) >= 29 && ' · Shorter months use their last day.'}
          </Text>
        )}
        {kind === 'weekly' && (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap gap-1.5">
              {DOW.map((d, i) => {
                const on = days.includes(i);
                return (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={on}
                    onClick={() =>
                      setDays((cur) => (on ? cur.filter((x) => x !== i) : [...cur, i]))
                    }
                    className={
                      'rounded-lg border px-2.5 py-1 text-xs transition ' +
                      (on
                        ? 'border-teal bg-teal-soft text-ink'
                        : 'border-line text-ink-muted hover:text-ink')
                    }
                  >
                    {d}
                  </button>
                );
              })}
            </div>
            {refusals > 0 && noDays && (
              <div key={refusals} role="alert">
                <Text size="xs" tone="danger">
                  Pick at least one day
                </Text>
              </div>
            )}
          </div>
        )}
        {error && (
          <div role="alert">
            <Text size="xs" tone="danger">
              {error}
            </Text>
          </div>
        )}
        <div className="flex gap-2">
          <Button size="sm" onClick={create} disabled={!title.trim() || upsert.isPending}>
            Add series
          </Button>
          <Button variant="quiet" size="sm" onClick={cancel}>
            Cancel
          </Button>
        </div>
      </div>
    </Card>
  );
}
