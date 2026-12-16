import { useRef, useState } from 'react';
import { addDays, fmtMonthShortDay } from '@aperture/shared';
import {
  BODY_LIMITS,
  RATE_MIN_POINTS,
  RATE_WINDOW_DAYS,
  checkLb,
  lbToKg,
  weightSeriesLb,
} from '@aperture/shared';
import type { WeighInInput, WeightSeries } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { DayChart } from '../../components/DayChart';
import { Field } from '../../components/Field';
import { Text } from '../../components/Text';

const fmtLb = (n: number) => `${n.toFixed(1)} lb`;
const fmtRate = (r: number) =>
  r === 0 ? 'steady' : `${r > 0 ? '+' : '−'}${Math.abs(r).toFixed(1)} lb a week`;

// "160,5" and "160.5" both read as 160.5: the decimal keypad shows the locale's separator. Anything else is
// null.
function parseLb(text: string): number | null {
  const t = text.trim().replace(',', '.');
  return /^\d{1,3}(\.\d+)?$/.test(t) ? Number(t) : null;
}

const RECENT = 7;

// The weight card, in lb over a series kept in kg: the latest weigh-in, the trend and the rate; the 92-day
// chart of weigh-ins and trend; the weigh-in form (today or yesterday, or a past day picked from the list);
// and the recent list.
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
  const lbs = weightSeriesLb(weight);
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
    const typed = parseLb(text);
    if (typed === null) return setError('Enter a weight in lb, like 160.5');
    const { lbMin, lbMax } = BODY_LIMITS;
    // Checked here: the server's refusal would speak in kg.
    if (typed < lbMin || typed > lbMax)
      return setError(`Enter a weight from ${lbMin} to ${lbMax} lb`);
    const lb = checkLb(typed);
    if (await run(day, { kg: lbToKg(lb) }, `Saved ${fmtLb(lb)} for ${said(day)}.`)) {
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

  const trendLine = lbs.points.map((p) => ({ day: p.day, value: p.trendLb }));
  const recent = [...lbs.points].reverse().slice(0, RECENT);
  const picked = day !== today && day !== yesterday;
  return (
    <Card className="flex flex-col gap-3">
      <Text as="h2" size="lg" weight="semibold">
        Weight
      </Text>
      {lbs.latest && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <Text size="xl" weight="semibold" tabular>
            {fmtLb(lbs.latest.lb)}
          </Text>
          <Text size="sm" tone="muted" tabular>
            {fmtMonthShortDay(lbs.latest.day)}
          </Text>
          {lbs.trendLb !== null && (
            <Text size="sm" tabular>
              Trend {fmtLb(lbs.trendLb)}
            </Text>
          )}
          <Text size="sm" tone="muted" tabular>
            {lbs.ratePerWeekLb === null
              ? `Rate needs ${RATE_MIN_POINTS} weigh-ins in ${RATE_WINDOW_DAYS} days`
              : fmtRate(lbs.ratePerWeekLb)}
          </Text>
        </div>
      )}
      <DayChart
        from={weight.from}
        to={weight.to}
        points={lbs.points.map((p) => ({ day: p.day, value: p.lb }))}
        line={trendLine}
        fmt={fmtLb}
        empty="No weigh-ins in this range. Log one below."
        label={
          lbs.latest
            ? `Weight, ${lbs.points.length} ${lbs.points.length === 1 ? 'weigh-in' : 'weigh-ins'} since ${fmtMonthShortDay(weight.from)}; trend ${fmtLb(lbs.trendLb!)}`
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
              label={picked ? `lb for ${fmtMonthShortDay(day)}` : 'lb'}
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
                  {label(p.day)} · {fmtLb(p.lb)}
                </Text>
                <span className="flex gap-1">
                  <Button
                    variant="quiet"
                    size="sm"
                    className="min-h-11"
                    aria-label={`Update ${label(p.day)}`}
                    onClick={() => {
                      onDay(p.day);
                      setText(p.lb.toFixed(1));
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
