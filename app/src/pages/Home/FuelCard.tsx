import { useRef } from 'react';
import { Link } from 'react-router';
import {
  addDays,
  bodyOf,
  hhmmOfEpoch,
  toGoText,
  WEIGH_IN_QUIET_DAYS,
  weighInDue,
} from '@aperture/shared';
import type { FuelDayView } from '@aperture/shared';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { useSetCheckin, useWeights } from '../../data/hooks/useBody';
import { useFuelDay, useSetFoodDay } from '../../data/hooks/useFuel';
import { useSettings } from '../../data/hooks/useSettings';
import { dotLine } from '../../lib/format';
import { useNow } from '../../lib/useNow';
import { CheckinForm } from '../../modules/fuel/CheckinForm';
import { PartialAsk } from '../../modules/fuel/PartialAsk';
import { StatusPill } from '../../modules/fuel/StatusPill';
import { showPartialAsk } from '../../modules/fuel/nightRules';
import { CardLink, HomeCard } from './HomeCard';

const n = (x: number) => Math.round(x).toLocaleString('en-US');

const calText = (v: FuelDayView) =>
  v.target ? `${n(v.totals.cal)} / ${n(v.target.cal)} cal` : `${n(v.totals.cal)} cal`;
const proteinText = (v: FuelDayView) =>
  v.target
    ? `${n(v.totals.proteinG)} / ${n(v.target.proteinG)} g protein`
    : `${n(v.totals.proteinG)} g protein`;
const stepsText = (v: FuelDayView) =>
  v.steps.count == null
    ? null
    : v.steps.target != null
      ? `${n(v.steps.count)} / ${n(v.steps.target)} steps`
      : `${n(v.steps.count)} steps`;
const fluxText = (v: FuelDayView) =>
  v.daysSinceFlux === null
    ? 'no Flux in 60 days'
    : v.daysSinceFlux === 0
      ? 'Flux today'
      : `${v.daysSinceFlux}d since Flux`;

// Fuel on the home. Day and night: a compact card (cal and protein against target, steps, days since Flux).
// Morning is at its element cap (PRODUCT §3), so there it is one line in FinanceGlance's posture.
// A failed read says so — never a confident "0 cal". Night adds the day's status pill, the partial ask and the
// check-in, inside this one card (the night home keeps its card count).
export function FuelCard({ today, mode }: { today: string; mode: 'morning' | 'day' | 'night' }) {
  const q = useFuelDay(today);
  const v = q.data;
  // The weigh-in marker's read waits for the day read, so Home's cold-load burst is unchanged. It covers the
  // quiet window only: no weigh-in in it means quiet, never due.
  const w = useWeights(
    addDays(today, -(WEIGH_IN_QUIET_DAYS - 1)),
    today,
    mode === 'morning' && !!v,
  );
  const due = !!w.data && weighInDue(w.data.latest?.day ?? null, today);
  if (mode === 'morning') {
    if (q.isError && !v)
      return (
        <Link to="/fuel" className="flex items-center justify-between gap-2 px-1 text-sm">
          <Text size="sm" tone="danger">
            Fuel · couldn’t load
          </Text>
          <Text size="sm" tone="muted" aria-hidden>
            Fuel →
          </Text>
        </Link>
      );
    if (!v) return null;
    return (
      <div className="flex flex-col gap-1">
        <Link
          to="/fuel"
          className="flex items-start justify-between gap-2 px-1 text-sm hover:text-ink"
        >
          <Text size="sm" tone="muted" tabular>
            {dotLine([
              'Fuel',
              v.target && `${n(v.target.cal)} cal, ${n(v.target.proteinG)} g protein today`,
              fluxText(v),
            ])}
          </Text>
          <Text size="sm" tone="muted" aria-hidden className="shrink-0 whitespace-nowrap">
            Fuel →
          </Text>
        </Link>
        {due && (
          <Link
            to="/fuel/body"
            className="flex items-start justify-between gap-2 px-1 text-sm hover:text-ink"
          >
            <Text size="sm" tone="muted">
              Fuel · weigh-in due
            </Text>
            <Text size="sm" tone="muted" aria-hidden className="shrink-0 whitespace-nowrap">
              Body →
            </Text>
          </Link>
        )}
      </div>
    );
  }
  return (
    <HomeCard title="Fuel" aside={<CardLink to="/fuel">Log food</CardLink>}>
      {q.isError && !v ? (
        <LoadError onRetry={() => void q.refetch()}>Couldn’t load today’s food.</LoadError>
      ) : !v ? (
        <Text size="sm" tone="muted">
          Loading…
        </Text>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <Text size="lg" weight="semibold" tabular>
              {calText(v)}
            </Text>
            {v.remaining && (
              <Text size="sm" tone={v.remaining.cal < 0 ? 'danger' : 'muted'} tabular>
                {toGoText(v.remaining.cal)}
              </Text>
            )}
          </div>
          <Text size="sm" tone="muted" tabular>
            {dotLine([proteinText(v), stepsText(v), fluxText(v)])}
          </Text>
          {mode === 'night' && <NightFuel key={today} view={v} />}
        </div>
      )}
    </HomeCard>
  );
}

// Keyed by the day, so a rollover never carries a failed tap's Retry or a draft onto the next day.
function NightFuel({ view }: { view: FuelDayView }) {
  const { data: settings } = useSettings();
  const now = useNow();
  const setCheckin = useSetCheckin(view.day);
  const setDay = useSetFoodDay(view.day);
  const ask = showPartialAsk({
    today: view.today,
    partialFlag: view.partial.flag,
    totalCal: view.totals.cal,
    hhmm: hhmmOfEpoch(now),
    dayStartHour: settings?.dayStartHour ?? 4,
  });
  // An answer unmounts the ask: focus anywhere in it moves on to the check-in. Focus the user already moved
  // out of the ask while the save was in flight stays where they put it.
  const askRef = useRef<HTMLDivElement>(null);
  const checkinRef = useRef<HTMLDivElement>(null);
  const answer = async (partial: boolean) => {
    await setDay.mutateAsync({ partial });
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected || askRef.current?.contains(at))
      checkinRef.current?.focus();
  };
  return (
    <div className="mt-2 flex flex-col gap-3">
      {/* While the ask is open the day's status isn't settled: the auto "Partial day" waits for the answer. */}
      {view.status && !ask && (
        <div>
          <StatusPill status={view.status} />
        </div>
      )}
      {ask && (
        <div ref={askRef}>
          <PartialAsk onAnswer={answer} />
        </div>
      )}
      <div ref={checkinRef} tabIndex={-1} className="outline-none">
        <CheckinForm checkin={bodyOf(view).checkin} onPatch={(p) => setCheckin.mutateAsync(p)} />
      </div>
    </div>
  );
}
