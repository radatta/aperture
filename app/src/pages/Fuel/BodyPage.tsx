import { addDays, fmtMonthShortDay } from '@aperture/shared';
import type {
  ActivityInput,
  ActivityPatch,
  BodyDayView,
  BodySummary,
  CheckinPatch,
  CheckinPoint,
  WeighInInput,
} from '@aperture/shared/fuel-body';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { CheckinForm } from '../../modules/fuel/CheckinForm';
import { Sparkline } from '../../modules/flux/Sparkline';
import type { SparkPoint } from '../../modules/flux/Sparkline';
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

function spark(
  points: readonly CheckinPoint[],
  from: string,
  k: 'sleepHours' | 'energy',
  unit: string,
): SparkPoint[] {
  return points
    .filter((p) => p.day >= from && p[k] !== null)
    .map((p) => ({ value: p[k]!, label: `${fmtMonthShortDay(p.day)} · ${p[k]}${unit}` }));
}

// The check-in card: today's form (the night card's), plus sleep and energy over the last 30 days.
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
  const sleep = spark(summary.checkins, from, 'sleepHours', ' h');
  const energy = spark(summary.checkins, from, 'energy', '');
  const avg = (s: SparkPoint[]) =>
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
        />
      )}
      {[
        { name: 'Sleep', unit: ' h', pts: sleep },
        { name: 'Energy', unit: '', pts: energy },
      ].map(({ name, unit, pts }) => (
        <div key={name} className="flex flex-col gap-1">
          <Text size="sm" tone="muted" tabular>
            {pts.length < 2
              ? `${name}: a line after 2 check-ins in ${SPARK_DAYS} days`
              : `${name} · ${SPARK_DAYS} days · average ${avg(pts)}${unit}`}
          </Text>
          <Sparkline
            points={pts}
            label={`${name} over ${SPARK_DAYS} days, ${pts.length} check-ins, average ${avg(pts)}${unit}`}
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
          title={summary.isError ? 'Couldn’t load the body summary.' : ''}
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
