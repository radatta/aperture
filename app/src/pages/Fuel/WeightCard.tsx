import { useRef, useState } from 'react';
import { addDays, fmtMonthShortDay } from '@aperture/shared';
import { RATE_MIN_POINTS, RATE_WINDOW_DAYS } from '@aperture/shared';
import type { WeighInInput, WeightSeries } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { DayChart } from '../../components/DayChart';
import { Field } from '../../components/Field';
import { Text } from '../../components/Text';

const fmtKg = (n: number) => `${n.toFixed(1)} kg`;
const fmtRate = (r: number) =>
  Math.abs(r) < 0.05 ? 'steady' : `${r > 0 ? '+' : '−'}${Math.abs(r).toFixed(1)} kg a week`;

// "72,5" and "72.5" both read as 72.5: the decimal keypad shows the locale's separator. Anything else is
// null, and the range is the server's to check, so its message shows as it says.
function parseKg(text: string): number | null {
  const t = text.trim().replace(',', '.');
  return /^\d{1,3}(\.\d+)?$/.test(t) ? Number(t) : null;
}

const RECENT = 7;

// The weight card: the latest weigh-in, the trend and the rate; the 92-day chart of weigh-ins and trend; the
// weigh-in form (today or yesterday, or a past day picked from the list); and the recent list.
export function WeightCard({
  today,
  weight,
  onSave,
}: {
  today: string;
  weight: WeightSeries;
  onSave: (day: string, input: WeighInInput | null) => Promise<unknown>;
}) {
  const yesterday = addDays(today, -1);
  // Today, Yesterday, then "Nov 28", as the latest line above the list reads.
  const label = (d: string) =>
    d === today ? 'Today' : d === yesterday ? 'Yesterday' : fmtMonthShortDay(d);
  const said = (d: string) => (d === today || d === yesterday ? label(d).toLowerCase() : label(d));
  const [day, setDay] = useState(today);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLElement>(null);
  const onDay = (d: string) => {
    setDay(d);
    setDone(null);
    setError(null);
  };

  const run = async (d: string, input: WeighInInput | null, saved: string) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await onSave(d, input);
      setDone(saved);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save the weigh-in. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const kg = parseKg(text);
    if (kg === null) return setError('Enter a weight in kg, like 72.5');
    if (await run(day, { kg }, `Saved ${fmtKg(kg)} for ${said(day)}.`)) {
      setText('');
      if (day !== today && day !== yesterday) setDay(today);
      field.current?.focus(); // an emptied field disables Save: focus stays on the field, never the page
    }
  };
  // The row's button is gone: focus goes to the list, or to the field when that was its last row (the list
  // goes with it), never to the page.
  const clear = async (d: string, last: boolean) => {
    if (await run(d, null, `Cleared ${said(d)}’s weigh-in.`))
      (last ? field.current : list.current)?.focus();
  };

  const trendLine = weight.points.map((p) => ({ day: p.day, value: p.trend }));
  const recent = [...weight.points].reverse().slice(0, RECENT);
  const picked = day !== today && day !== yesterday;
  return (
    <Card className="flex flex-col gap-3">
      <Text as="h2" size="lg" weight="semibold">
        Weight
      </Text>
      {weight.latest && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <Text size="xl" weight="semibold" tabular>
            {fmtKg(weight.latest.kg)}
          </Text>
          <Text size="sm" tone="muted" tabular>
            {fmtMonthShortDay(weight.latest.day)}
          </Text>
          {weight.trend !== null && (
            <Text size="sm" tabular>
              Trend {fmtKg(weight.trend)}
            </Text>
          )}
          <Text size="sm" tone="muted" tabular>
            {weight.ratePerWeek === null
              ? `Rate needs ${RATE_MIN_POINTS} weigh-ins in ${RATE_WINDOW_DAYS} days`
              : fmtRate(weight.ratePerWeek)}
          </Text>
        </div>
      )}
      <DayChart
        from={weight.from}
        to={weight.to}
        points={weight.points.map((p) => ({ day: p.day, value: p.kg }))}
        line={trendLine}
        fmt={fmtKg}
        empty="No weigh-ins in this range. Log one below."
        label={
          weight.latest
            ? `Weight, ${weight.points.length} ${weight.points.length === 1 ? 'weigh-in' : 'weigh-ins'} since ${fmtMonthShortDay(weight.from)}; trend ${fmtKg(weight.trend!)}`
            : 'Weight: no weigh-ins'
        }
      />
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-32">
            <Field
              ref={field}
              label={picked ? `kg for ${fmtMonthShortDay(day)}` : 'kg'}
              inputMode="decimal"
              autoComplete="off"
              value={text}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
          {picked ? (
            <Button
              type="button"
              variant="quiet"
              className="min-h-11"
              onClick={() => {
                onDay(today);
                setText('');
                field.current?.focus(); // the Cancel button goes away: focus stays on the field
              }}
            >
              Cancel
            </Button>
          ) : (
            <div role="group" aria-label="Day" className="flex gap-1">
              {[today, yesterday].map((d) => (
                <Button
                  key={d}
                  type="button"
                  variant={day === d ? 'primary' : 'ghost'}
                  className="min-h-11"
                  aria-pressed={day === d}
                  onClick={() => onDay(d)}
                >
                  {d === today ? 'Today' : 'Yesterday'}
                </Button>
              ))}
            </div>
          )}
          <Button type="submit" className="min-h-11" disabled={busy || text.trim() === ''}>
            Save
          </Button>
        </div>
        {error && (
          <div role="alert">
            <Text size="sm" tone="danger">
              {error}
            </Text>
          </div>
        )}
        {done && !error && (
          <Text size="sm" tone="muted" aria-live="polite">
            {done}
          </Text>
        )}
      </form>
      {recent.length > 0 && (
        <div className="flex flex-col gap-1">
          <Text as="h3" size="sm" tone="muted" ref={list} tabIndex={-1}>
            Recent
          </Text>
          <ul className="flex flex-col">
            {recent.map((p) => (
              <li key={p.day} className="flex items-center justify-between gap-2">
                <Text size="sm" tabular>
                  {label(p.day)} · {fmtKg(p.kg)}
                </Text>
                <span className="flex gap-1">
                  <Button
                    variant="quiet"
                    size="sm"
                    className="min-h-11"
                    aria-label={`Update ${label(p.day)}`}
                    onClick={() => {
                      onDay(p.day);
                      setText(String(p.kg));
                      field.current?.focus();
                    }}
                  >
                    Update
                  </Button>
                  <Button
                    variant="quiet"
                    size="sm"
                    className="min-h-11"
                    aria-label={`Clear ${label(p.day)}`}
                    disabled={busy}
                    onClick={() => void clear(p.day, recent.length === 1)}
                  >
                    Clear
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
