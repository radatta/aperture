import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { addDays, FUEL_PARTIAL_BELOW_CAL } from '@aperture/shared';
import type { FuelDayView, FuelStats, FuelWarning } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { Field } from '../../components/Field';
import { Text } from '../../components/Text';
import { Textarea } from '../../components/Textarea';
import { ChevronLeftIcon, ChevronRightIcon } from '../../components/icons';
import { useFuelDay, useFuelToday, useSetFoodDay } from '../../data/hooks/useFuel';
import { dotLine } from '../../lib/format';
import { isTypingTarget } from '../../lib/keys';
import { dayLabel } from '../../modules/log/dayLabel';
import { EntrySheet } from './EntrySheet';
import { FuelTabs } from './FuelTabs';
import { EntryTable } from './EntryTable';
import { fmtCal } from './fmt';
import { IntakeLabel } from './IntakeLabel';
import { QuickAdd } from './QuickAdd';
import { UsualsChips } from './UsualsChips';

export { BodyPage } from './BodyPage';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
// The day arrows are small icon buttons; give them a 44 px tap box.
const ARROW = 'min-h-11 min-w-11 justify-center';

// Fuel: one food day per page (`?day=` for a past one). The label on top, the itemized day under it, then
// the ways in (usuals, quick add) and the day's own facts (partial, note, steps). Past days are editable:
// a meal logged late still belongs to the day it was eaten.

export function FuelPage() {
  const today = useFuelToday();
  const [params, setParams] = useSearchParams();
  const asked = params.get('day');
  const day = asked && DAY.test(asked) && asked <= today ? asked : today;
  const isToday = day === today;
  const go = (d: string) => setParams(d >= today ? {} : { day: d }, { replace: true });

  const q = useFuelDay(day, true);
  const [openId, setOpenId] = useState<string | null>(null);
  // After a delete the opener row is gone: focus the row that took its place, else Quick add.
  const page = useRef<HTMLDivElement>(null);
  const [refocusAt, setRefocusAt] = useState<number | null>(null);
  const [warnings, setWarnings] = useState<FuelWarning[]>([]);
  useEffect(() => setWarnings([]), [day]);

  // ← and → walk the days (CONVENTIONS → Page keyboard shortcuts): never while typing, in a dialog, or
  // with a modifier.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isTypingTarget(document.activeElement) || document.querySelector('dialog[open]')) return;
      if (e.key === 'ArrowLeft') go(addDays(day, -1));
      else if (e.key === 'ArrowRight' && !isToday) go(addDays(day, 1));
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const view = q.data;
  const open = view?.entries.find((e) => e.id === openId) ?? null;
  const entries = view?.entries;
  useEffect(() => {
    if (refocusAt === null || !entries || entries.some((e) => e.id === openId)) return;
    const rows = page.current?.querySelectorAll<HTMLElement>('[aria-label="Food entries"] button');
    const next =
      rows?.[Math.min(refocusAt, rows.length - 1)] ??
      page.current?.querySelector<HTMLElement>('form[aria-label="Add food"] input');
    next?.focus();
    setRefocusAt(null);
    setOpenId(null);
  }, [entries, refocusAt, openId]);
  const onDeleted = (id: string) => {
    const at = view?.entries.findIndex((e) => e.id === id) ?? -1;
    setRefocusAt(Math.max(0, at));
  };
  return (
    <div ref={page} className="flex flex-col gap-4">
      <header className="flex items-center justify-between gap-4">
        <div>
          <Text as="h1" size="2xl" weight="semibold">
            Fuel · {dayLabel(day, today)}
          </Text>
          <Text as="p" size="sm" tone="muted">
            {view
              ? `${view.entries.length} ${view.entries.length === 1 ? 'entry' : 'entries'}`
              : ' '}
          </Text>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label="Previous day"
            className={ARROW}
            onClick={() => go(addDays(day, -1))}
          >
            <ChevronLeftIcon />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => go(today)} disabled={isToday}>
            Today
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Next day"
            className={ARROW}
            onClick={() => go(addDays(day, 1))}
            disabled={isToday}
          >
            <ChevronRightIcon />
          </Button>
        </div>
      </header>
      <FuelTabs />

      {!view ? (
        <EmptyState
          pending={q.isPending}
          error={q.isError}
          onRetry={() => void q.refetch()}
          title=""
        />
      ) : (
        <>
          <Card>
            <IntakeLabel view={view} />
            {!view.target && (
              <Text as="p" size="xs" tone="muted" className="mt-2">
                No targets set for this day — add them in Settings › Fuel.
              </Text>
            )}
          </Card>
          <Card>
            {view.entries.length === 0 ? (
              <EmptyState title={`Nothing logged ${isToday ? 'yet today' : 'this day'}.`}>
                Tap a usual or type what you ate below.
              </EmptyState>
            ) : (
              <EntryTable entries={view.entries} onOpen={(e) => setOpenId(e.id)} />
            )}
          </Card>
          <Card className="flex flex-col gap-3">
            <UsualsChips day={day} onLogged={setWarnings} />
            <QuickAdd day={day} onLogged={setWarnings} />
            {warnings.length > 0 && (
              <ul aria-label="Notes on the last log" className="flex flex-col gap-1">
                {warnings.map((w, i) => (
                  <li key={i}>
                    <Text
                      size="sm"
                      tone={w.kind === 'allergen' ? 'danger' : 'muted'}
                      className="[overflow-wrap:anywhere]"
                    >
                      {w.text}
                    </Text>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <DayFacts key={day} view={view} />
          {view.stats && <StatsLine d7={view.stats.d7} d30={view.stats.d30} />}
        </>
      )}
      <EntrySheet entry={open} onClose={() => setOpenId(null)} onDeleted={onDeleted} />
    </div>
  );
}

// The day's own facts: whether it's partial, a note, steps, and (today) the days since the last Flux session.
function DayFacts({ view }: { view: FuelDayView }) {
  const set = useSetFoodDay(view.day);
  const [note, setNote] = useState(view.note);
  const [steps, setSteps] = useState(view.steps.count == null ? '' : String(view.steps.count));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setNote(view.note), [view.note]);
  useEffect(
    () => setSteps(view.steps.count == null ? '' : String(view.steps.count)),
    [view.steps.count],
  );
  const write = (patch: Parameters<typeof set.mutate>[0]) => {
    setError(null);
    set.mutate(patch, {
      onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t save. Try again.'),
    });
  };
  const commitSteps = () => {
    const v = steps.trim();
    const cur = view.steps.count;
    if (v === '' ? cur === null : Number(v) === cur) return;
    if (v !== '' && !(Number.isInteger(Number(v)) && Number(v) >= 0))
      return setError('Steps must be a whole number, 0 or more.');
    write({ steps: v === '' ? null : Number(v) });
  };
  const { partial } = view;
  return (
    <Card className="flex flex-col gap-3">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-teal"
          checked={partial.effective}
          onChange={(e) => write({ partial: e.target.checked })}
        />
        <span className="flex flex-col">
          <Text size="sm">Partial day — not everything was logged</Text>
          <Text size="xs" tone="muted">
            {partial.flag === null
              ? `Automatic: ${partial.auto ? `under ${fmtCal(FUEL_PARTIAL_BELOW_CAL)} cal logged` : 'counts as a full day'}`
              : 'Set by you'}
          </Text>
        </span>
      </label>
      {partial.flag !== null && (
        <Button
          variant="quiet"
          size="sm"
          className="self-start"
          onClick={() => write({ partial: null })}
        >
          Back to automatic
        </Button>
      )}
      <Textarea
        label="Day note"
        rows={2}
        autogrow
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => note.trim() !== view.note && write({ note: note.trim() })}
        placeholder="Anything worth remembering about this day’s eating…"
      />
      <div className="grid grid-cols-2 items-end gap-2">
        <Field
          label={
            view.steps.target != null ? `Steps (target ${fmtCal(view.steps.target)})` : 'Steps'
          }
          inputMode="numeric"
          value={steps}
          onChange={(e) => setSteps(e.target.value)}
          onBlur={commitSteps}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
        {view.today && (
          <Text size="sm" tone="muted" className="pb-2">
            {view.daysSinceFlux === null
              ? 'No Flux session in 60 days'
              : view.daysSinceFlux === 0
                ? 'Flux today'
                : `${view.daysSinceFlux} ${view.daysSinceFlux === 1 ? 'day' : 'days'} since Flux`}
          </Text>
        )}
      </div>
      {error && (
        <div role="alert">
          <Text size="sm" tone="danger">
            {error}
          </Text>
        </div>
      )}
    </Card>
  );
}

const statText = (s: FuelStats) =>
  s.daysCounted === 0
    ? `${s.window} days: no full days yet`
    : dotLine([
        `${s.window} days: ${fmtCal(s.avgCal ?? 0)} cal, ${Math.round(s.avgProteinG ?? 0)} g protein a day`,
        `${s.hit} on target`,
        s.streak > 1 && `${s.streak} days in a row`,
      ]);

function StatsLine({ d7, d30 }: { d7: FuelStats; d30: FuelStats }) {
  return (
    <div className="flex flex-col gap-0.5 px-1">
      <Text size="xs" tone="muted" tabular>
        {statText(d7)}
      </Text>
      <Text size="xs" tone="muted" tabular>
        {statText(d30)}
      </Text>
    </div>
  );
}
