import { addDays, bodyOf } from '@aperture/shared';
import type {
  ActivityInput,
  ActivityPatch,
  BodyDayView,
  BodySummary,
  CheckinPatch,
  CheckinPoint,
  WeighInInput,
} from '@aperture/shared';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import {
  useBodySummary,
  useDeleteActivity,
  useLogActivity,
  useSetCheckin,
  useSetWeighIn,
  useUpdateActivity,
} from '../../data/hooks/useBody';
import { useFuelDay, useFuelToday, useNutritionProfile } from '../../data/hooks/useFuel';
import { CheckinForm } from '../../modules/fuel/CheckinForm';
import { DayChart } from '../../components/DayChart';
import type { DayValue } from '../../components/DayChart';
import { FuelTabs } from './FuelTabs';
import { MovementCard } from './MovementCard';
import { NeckCard } from './NeckCard';
import { PatternsCard } from './PatternsCard';
import { WeightCard } from './WeightCard';

// A read as the page needs it (TanStack's query result has these).
export interface BodyRead<T> {
  data: T | undefined;
  isPending: boolean;
  isError: boolean;
  refetch: () => unknown;
}

// The body writes, each answering once its caches are current.
export interface BodyActions {
  setWeighIn(day: string, input: WeighInInput | null): Promise<unknown>;
  setCheckin(day: string, patch: CheckinPatch): Promise<unknown>;
  logActivity(input: ActivityInput): Promise<unknown>;
  updateActivity(day: string, id: string, patch: ActivityPatch): Promise<unknown>;
  deleteActivity(day: string, id: string): Promise<unknown>;
}

const SPARK_DAYS = 30;

const series = (points: readonly CheckinPoint[], from: string, k: 'sleepHours' | 'energy') =>
  points.flatMap((p) => (p.day >= from && p[k] !== null ? [{ day: p.day, value: p[k]! }] : []));

// The check-in card: today's form (the night card's), plus sleep and energy over the last 30 days, on a date
// axis so a gap between check-ins shows as one.
function CheckinCard({
  today,
  summary,
  day,
  onPatch,
}: {
  today: string;
  summary: BodySummary;
  day: BodyRead<BodyDayView>;
  onPatch: (p: CheckinPatch) => Promise<unknown>;
}) {
  const from = addDays(today, -(SPARK_DAYS - 1));
  const sleep = series(summary.checkins, from, 'sleepHours');
  const energy = series(summary.checkins, from, 'energy');
  const avg = (s: DayValue[]) =>
    s.length ? Math.round((s.reduce((n, p) => n + p.value, 0) / s.length) * 10) / 10 : null;
  return (
    <Card className="flex flex-col gap-3">
      <Text as="h2" size="lg" weight="semibold">
        Check-in
      </Text>
      {day.isError ? (
        <LoadError onRetry={() => void day.refetch()}>Couldn’t load today’s check-in.</LoadError>
      ) : (
        // Disabled until today's row is read: a form over an unknown row would overwrite what it can't see.
        <CheckinForm
          key={today}
          checkin={day.data?.checkin ?? null}
          disabled={!day.data}
          onPatch={onPatch}
          titled
        />
      )}
      {[
        { name: 'Sleep', unit: ' h', pts: sleep },
        { name: 'Energy', unit: '', pts: energy },
      ].map(({ name, unit, pts }) => (
        <div key={name} className="flex flex-col gap-1">
          <Text size="sm" tone="muted" tabular>
            {pts.length === 0
              ? `${name} · ${SPARK_DAYS} days`
              : `${name} · ${SPARK_DAYS} days · average ${avg(pts)}${unit}`}
          </Text>
          <DayChart
            from={from}
            to={today}
            points={pts}
            line={pts}
            fmt={(v) => `${v}${unit}`}
            empty={`No ${name.toLowerCase()} answers in ${SPARK_DAYS} days`}
            label={`${name} over ${SPARK_DAYS} days, ${pts.length} check-in${pts.length === 1 ? '' : 's'}${pts.length ? `, average ${avg(pts)}${unit}` : ''}`}
          />
        </div>
      ))}
    </Card>
  );
}

// The Body page (`/fuel/body`): weight, neck, movement, the check-in and what moves together, from one
// summary read of 92 days ending today, and today's body block for the forms.
export function BodyView({
  today,
  summary,
  day,
  activityNote,
  actions,
}: {
  today: string;
  summary: BodyRead<BodySummary>;
  day: BodyRead<BodyDayView>; // today's
  activityNote: string;
  actions: BodyActions;
}) {
  const s = summary.data;
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-2">
        <Text as="h1" size="2xl" weight="semibold">
          Fuel · Body
        </Text>
        <FuelTabs />
      </header>
      {!s ? (
        <EmptyState
          pending={summary.isPending}
          error={summary.isError}
          onRetry={() => void summary.refetch()}
          title=""
        />
      ) : (
        <>
          <WeightCard today={today} weight={s.weight} onSave={actions.setWeighIn} />
          <NeckCard summary={s} />
          {day.isError ? (
            <Card>
              <LoadError onRetry={() => void day.refetch()}>
                Couldn’t load today’s activities.
              </LoadError>
            </Card>
          ) : (
            <MovementCard
              today={today}
              weeks={s.weeks}
              activities={day.data?.activities ?? []}
              pending={!day.data}
              activityNote={activityNote}
              onLog={actions.logActivity}
              onUpdate={actions.updateActivity}
              onDelete={actions.deleteActivity}
            />
          )}
          <CheckinCard
            today={today}
            summary={s}
            day={day}
            onPatch={(p) => actions.setCheckin(today, p)}
          />
          <PatternsCard patterns={s.patterns} />
        </>
      )}
    </div>
  );
}

// The route: keyed by the app day, so a page left open past the day rollover reads the new day fresh.
export function BodyPage() {
  const today = useFuelToday();
  return <BodyRoute key={today} today={today} />;
}

function BodyRoute({ today }: { today: string }) {
  const summary = useBodySummary(today);
  const q = useFuelDay(today);
  const profile = useNutritionProfile();
  const weigh = useSetWeighIn();
  const checkin = useSetCheckin(today);
  const log = useLogActivity();
  const update = useUpdateActivity();
  const del = useDeleteActivity();
  const day: BodyRead<BodyDayView> = {
    data: q.data && bodyOf(q.data),
    isPending: q.isPending,
    isError: q.isError && !q.data,
    refetch: q.refetch,
  };
  const actions: BodyActions = {
    setWeighIn: (d, input) => weigh.mutateAsync({ day: d, input }),
    setCheckin: (_d, patch) => checkin.mutateAsync(patch),
    logActivity: (input) => log.mutateAsync(input),
    updateActivity: (d, id, patch) => update.mutateAsync({ day: d, id, patch }),
    deleteActivity: (d, id) => del.mutateAsync({ day: d, id }),
  };
  return (
    <BodyView
      today={today}
      summary={summary}
      day={day}
      activityNote={profile.data?.activityNote ?? ''}
      actions={actions}
    />
  );
}
