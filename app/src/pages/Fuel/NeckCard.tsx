import { useState } from 'react';
import { NECK_PAIN_MAX } from '@aperture/shared';
import type { BodySummary, NeckSeries } from '@aperture/shared';
import { ButtonLink, Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { DayChart } from '../../components/DayChart';
import { Text } from '../../components/Text';

// A chip, and so a chart, needs this many days of an angle exercise.
const NECK_MIN_DAYS = 3;

const fmtDeg = (n: number) => `${n}°`;

// A goal of 0 (a week off) reads as no goal: "of 0" would count against nothing.
function fluxLine(flux: BodySummary['flux']): string {
  const goal = flux.goal || null;
  const days = goal === null ? `${flux.weekDays}` : `${flux.weekDays} of ${goal}`;
  return `Flux · ${days} ${(goal ?? flux.weekDays) === 1 ? 'day' : 'days'} this week`;
}

function sinceLine(flux: BodySummary['flux']): string {
  if (flux.daysSince === null) return 'No Flux session in this range';
  if (flux.daysSince === 0) return 'Last session today';
  return `Last session ${flux.daysSince} ${flux.daysSince === 1 ? 'day' : 'days'} ago`;
}

// The neck card: Flux this week against the goal, days since the last session, and per angle exercise its
// daily mean against the target, with neck pain as a strip on the same date axis. Flux is joined on read.
export function NeckCard({ summary }: { summary: BodySummary }) {
  const series = summary.neck.filter((s) => s.points.length >= NECK_MIN_DAYS);
  const [pick, setPick] = useState<string | null>(null);
  const shown: NeckSeries | undefined = series.find((s) => s.exerciseId === pick) ?? series[0];
  const pain = summary.checkins.flatMap((c) =>
    c.neckPain === null ? [] : [{ day: c.day, value: c.neckPain }],
  );
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <Text as="h2" size="lg" weight="semibold">
          Neck
        </Text>
        <ButtonLink to="/flux" variant="quiet" size="sm" className="min-h-11">
          Open Flux
        </ButtonLink>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <Text size="sm" tabular>
          {fluxLine(summary.flux)}
        </Text>
        <Text size="sm" tone="muted" tabular>
          {sinceLine(summary.flux)}
        </Text>
      </div>
      {!shown ? (
        <Text size="sm" tone="muted">
          An angle exercise on {NECK_MIN_DAYS} days draws its chart here.
        </Text>
      ) : (
        <>
          <div role="group" aria-label="Exercise" className="flex flex-wrap gap-1">
            {series.map((s) => (
              <Button
                key={s.exerciseId}
                variant={s === shown ? 'primary' : 'ghost'}
                size="sm"
                className="min-h-11"
                aria-pressed={s === shown}
                onClick={() => setPick(s.exerciseId)}
              >
                {s.name}
              </Button>
            ))}
          </div>
          <DayChart
            from={summary.from}
            to={summary.to}
            points={shown.points}
            line={shown.points}
            target={shown.target}
            fmt={fmtDeg}
            strip={
              pain.length ? { label: 'Neck pain', max: NECK_PAIN_MAX, cells: pain } : undefined
            }
            label={`${shown.name}, ${shown.label} by day${shown.target === null ? '' : ` against a ${fmtDeg(shown.target)} target`}; ${shown.points.length} days${pain.length ? ', neck pain below' : ''}`}
          />
          {pain.length > 0 && (
            <Text size="xs" tone="muted">
              The strip under the chart is neck pain, 0–{NECK_PAIN_MAX}: darker is more.
            </Text>
          )}
        </>
      )}
    </Card>
  );
}
