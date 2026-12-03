import type { Pattern, PatternKind } from '@aperture/shared/fuel-body';
import { Card } from '../../components/Card';
import { Text } from '../../components/Text';

const TITLE: Record<PatternKind, string> = {
  energy_vs_cal: 'Energy and cal',
  neck_vs_flux: 'Neck pain and Flux',
};

// "What moves together": each pair's two means once it has the days, else how many it has. Means and days,
// never a cause.
export function PatternsCard({ patterns }: { patterns: readonly Pattern[] }) {
  return (
    <Card className="flex flex-col gap-3">
      <Text as="h2" size="lg" weight="semibold">
        What moves together
      </Text>
      <ul className="flex flex-col gap-2">
        {patterns.map((p) => (
          <li key={p.kind} className="flex flex-col gap-0.5">
            <Text size="sm" weight="medium">
              {TITLE[p.kind]}
            </Text>
            <Text size="sm" tone={p.ready ? 'ink' : 'muted'} tabular>
              {p.ready ? p.text : `Not enough data yet (${p.have} of ${p.need} days)`}
            </Text>
          </li>
        ))}
      </ul>
    </Card>
  );
}
