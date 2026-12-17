import type { FuelStatus } from '@aperture/shared';
import { cx } from '../../lib/cx';
import { STATUS_LABEL } from './nightRules';

const TONE: Record<FuelStatus, string> = {
  hit: 'border-teal text-teal',
  close: 'border-gold text-gold',
  under: 'border-line text-ink-muted',
  below: 'border-danger text-danger',
  partial: 'border-line text-ink-subtle',
};

export function StatusPill({ status }: { status: FuelStatus }) {
  return (
    <span
      className={cx(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        TONE[status],
      )}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}
