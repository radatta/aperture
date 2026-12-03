// DayChart's scale maths, pure: x by date (so 1 and 10 days apart sit tenfold apart, never by index), y over
// the values and the target, and the path. Days are YYYY-MM-DD; the shared date helper does the counting.
import { daysBetween } from '@aperture/shared';

export interface DayValue {
  readonly day: string;
  readonly value: number;
}

export const PAD = 8;

export function xScale(from: string, to: string, width: number, pad = PAD) {
  const span = Math.max(1, daysBetween(from, to));
  const inner = Math.max(1, width - 2 * pad);
  return (day: string) => pad + (daysBetween(from, day) / span) * inner;
}

// lo..hi over the values and the target, opened by a tenth of the span (or ±1 for a flat series) so no mark
// sits on the edge.
export function yDomain(values: readonly number[], target?: number | null): [number, number] {
  const all = target == null ? values : [...values, target];
  if (!all.length) return [0, 1];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const room = hi === lo ? 1 : (hi - lo) / 10;
  return [lo - room, hi + room];
}

export function yScale([lo, hi]: [number, number], height: number, pad = PAD) {
  const inner = Math.max(1, height - 2 * pad);
  return (v: number) => height - pad - ((v - lo) / (hi - lo)) * inner;
}

export const pathOf = (
  pts: readonly DayValue[],
  x: (day: string) => number,
  y: (v: number) => number,
): string =>
  pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.day).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
