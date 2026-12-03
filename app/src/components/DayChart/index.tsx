// A chart on a date axis (the Body page): dots, an optional line, an optional target hairline, and an
// optional strip of daily cells on the same axis below (neck pain under the neck angle). Hand-drawn SVG, no
// chart library (Sparkline's precedent), drawn at its measured width. Marks follow the dataviz specs: a 2px
// round line, dots r 4 with a 2px surface ring, the target a solid hairline, recessive end labels. Each mark
// keeps a native tooltip on a hit target larger than the mark; the card's list below is the table.
import { daysBetween, fmtMonthShortDay } from '@aperture/shared';
import { useMeasuredSize } from '../../lib/useMeasuredSize';
import { Text } from '../Text';
import { PAD, pathOf, xScale, yDomain, yScale } from './dayChart';
import type { DayValue } from './dayChart';

export type { DayValue } from './dayChart';

const FALLBACK_W = 320;
const PLOT_H = 112; // h-28 at the default text size
const STRIP_H = 10;
const STRIP_GAP = 6;

export interface DayStrip {
  readonly label: string; // "Neck pain"
  readonly max: number; // the scale's top (10): a cell's tint is value / max
  readonly cells: readonly DayValue[];
}

export function DayChart({
  from,
  to,
  points,
  line,
  target,
  strip,
  label,
  fmt = (v) => String(v),
  empty = 'Nothing logged in this range',
}: {
  from: string;
  to: string;
  points: readonly DayValue[];
  line?: readonly DayValue[];
  target?: number | null;
  strip?: DayStrip;
  label: string; // the accessible name: what's plotted, and how it's going
  fmt?: (v: number) => string;
  empty?: string;
}) {
  const hasStrip = !!strip && strip.cells.length > 0;
  const drawn = points.length > 0 || hasStrip;
  const { ref, size } = useMeasuredSize<SVGSVGElement>(drawn);
  if (!drawn)
    return (
      <div className="flex h-28 items-center justify-center rounded-md border border-dashed border-line">
        <Text size="sm" tone="muted">
          {empty}
        </Text>
      </div>
    );
  const W = size?.w ?? FALLBACK_W;
  const stripH = hasStrip ? STRIP_GAP + STRIP_H : 0;
  // Measured too: the box is in rem, so a larger iOS text size makes it taller.
  const H = size?.h ?? PLOT_H + stripH;
  const plotH = H - stripH;
  const x = xScale(from, to, W);
  const values = [...points, ...(line ?? [])].map((p) => p.value);
  const y = yScale(yDomain(values, target), plotH);
  const span = (W - 2 * PAD) / Math.max(1, daysBetween(from, to)); // one day along x
  const cellW = Math.max(1, span - 2); // a 2px surface gap while a day is 3px or wider; 1px cells below

  return (
    <div className="flex flex-col gap-1">
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        className={hasStrip ? 'h-32 w-full overflow-visible' : 'h-28 w-full overflow-visible'}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        {target != null && (
          <line
            data-mark="target"
            x1={PAD}
            x2={W - PAD}
            y1={y(target)}
            y2={y(target)}
            stroke="var(--line-strong)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          >
            <title>{`Target ${fmt(target)}`}</title>
          </line>
        )}
        {line && line.length > 1 && (
          <path
            data-mark="line"
            d={pathOf(line, x, y)}
            fill="none"
            stroke="var(--teal)"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {points.map((p) => (
          <g key={p.day} data-mark="point" data-day={p.day}>
            <circle
              cx={x(p.day)}
              cy={y(p.value)}
              r={4}
              fill={line ? 'var(--surface)' : 'var(--teal)'}
              stroke={line ? 'var(--teal)' : 'var(--surface)'}
              strokeWidth={2}
            />
            <circle cx={x(p.day)} cy={y(p.value)} r={12} fill="transparent">
              <title>{`${fmtMonthShortDay(p.day)} · ${fmt(p.value)}`}</title>
            </circle>
          </g>
        ))}
        {hasStrip &&
          strip!.cells.map((c) => (
            <rect
              key={c.day}
              data-mark="cell"
              data-day={c.day}
              x={x(c.day) - cellW / 2}
              y={plotH + STRIP_GAP}
              width={cellW}
              height={STRIP_H}
              rx={2}
              fill="var(--gold)"
              fillOpacity={0.15 + (0.85 * Math.min(c.value, strip!.max)) / strip!.max}
            >
              <title>{`${fmtMonthShortDay(c.day)} · ${strip!.label} ${c.value}`}</title>
            </rect>
          ))}
      </svg>
      <div className="flex justify-between">
        <Text size="xs" tone="muted" tabular>
          {fmtMonthShortDay(from)}
        </Text>
        <Text size="xs" tone="muted" tabular>
          {fmtMonthShortDay(to)}
        </Text>
      </div>
    </div>
  );
}
