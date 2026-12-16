import type { FuelDayView, Macros } from '@aperture/shared';
import { toGoText } from '@aperture/shared';
import { Text } from '../../components/Text';
import { cx } from '../../lib/cx';
import { fmtCal, fmtG } from './fmt';

const STATUS: Record<NonNullable<FuelDayView['status']>, string> = {
  hit: 'On target',
  close: 'Close',
  under: 'Under',
  partial: 'Partial day',
};

// A thin meter: the share of the target eaten, capped at the bar's end. Only cal turns danger past its
// target; a macro over target (protein most of all) isn't a miss, so its bar just stays full.
function Meter({ eaten, target, warnOver }: { eaten: number; target: number; warnOver?: boolean }) {
  const pct = target > 0 ? eaten / target : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-panel-2" aria-hidden>
      <div
        className={cx('h-full rounded-full', warnOver && pct > 1 ? 'bg-danger' : 'bg-teal')}
        style={{ width: `${Math.min(1, pct) * 100}%` }}
      />
    </div>
  );
}

const ROWS: { key: keyof Macros; label: string; fmt: (n: number) => string }[] = [
  { key: 'proteinG', label: 'Protein', fmt: fmtG },
  { key: 'fatG', label: 'Fat', fmt: fmtG },
  { key: 'carbsG', label: 'Carbs', fmt: fmtG },
];

// The day as a nutrition label (adapted to the design system): heavy rules, the cal number large, one row
// per macro with its share of the target and a thin meter, then the split of the day's calories.
export function IntakeLabel({ view }: { view: FuelDayView }) {
  const { totals, target, remaining, split, status } = view;
  return (
    <section aria-label="Day totals" className="border-y-8 border-ink py-2">
      <div className="flex items-end justify-between gap-3 border-b-4 border-ink pb-2">
        <div>
          <Text as="p" size="sm" weight="semibold">
            Calories
          </Text>
          <Text as="p" size="3xl" weight="semibold" tabular>
            {fmtCal(totals.cal)}
            {target && (
              <Text size="base" tone="muted" tabular>
                {' '}
                / {fmtCal(target.cal)} cal
              </Text>
            )}
            {!target && (
              <Text size="base" tone="muted">
                {' '}
                cal
              </Text>
            )}
          </Text>
        </div>
        <div className="flex flex-col items-end gap-0.5">
          {remaining && (
            <Text size="sm" weight="medium" tone={remaining.cal < 0 ? 'danger' : 'ink'} tabular>
              {toGoText(remaining.cal)}
            </Text>
          )}
          {status && (
            <Text size="xs" tone={status === 'hit' ? 'teal' : 'muted'}>
              {STATUS[status]}
            </Text>
          )}
        </div>
      </div>
      {target && <Meter eaten={totals.cal} target={target.cal} warnOver />}
      <ul className="flex flex-col">
        {ROWS.map(({ key, label, fmt }) => {
          const t = target?.[key] ?? null;
          return (
            <li key={key} className="flex flex-col gap-1 border-b border-ink/40 py-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <Text size="sm" weight="semibold">
                  {label}{' '}
                  <Text size="sm" weight="normal" tabular>
                    {fmt(totals[key])}
                    {t != null && ` / ${fmt(t)}`}
                  </Text>
                </Text>
                {t != null && t > 0 && (
                  <Text size="sm" weight="semibold" tabular>
                    {Math.round((totals[key] / t) * 100)}%
                  </Text>
                )}
              </div>
              {t != null && <Meter eaten={totals[key]} target={t} />}
            </li>
          );
        })}
      </ul>
      {split && (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex h-2 w-full overflow-hidden rounded-full" aria-hidden>
            <div className="bg-teal" style={{ width: `${split.proteinPct}%` }} />
            <div className="bg-gold" style={{ width: `${split.fatPct}%` }} />
            <div className="bg-danger" style={{ width: `${split.carbsPct}%` }} />
          </div>
          <Text size="xs" tone="muted" tabular>
            Protein {split.proteinPct}% · Fat {split.fatPct}% · Carbs {split.carbsPct}% of cal
          </Text>
        </div>
      )}
    </section>
  );
}
