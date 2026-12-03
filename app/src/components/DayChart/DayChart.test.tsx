import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { addDays } from '@aperture/shared';
import { DayChart } from '.';
import { PAD, pathOf, xScale, yDomain, yScale } from './dayChart';

const FROM = '2026-07-01';
const TO = addDays(FROM, 20);

describe('dayChart maths', () => {
  it('x is by date: 1 and 10 days apart differ tenfold, whatever the point count', () => {
    const x = xScale(FROM, TO, 216); // 200 px inside the pads, 20 days: 10 px a day
    expect(x(FROM)).toBe(PAD);
    expect(x(addDays(FROM, 1)) - x(FROM)).toBe(10);
    expect(x(addDays(FROM, 11)) - x(addDays(FROM, 1))).toBeCloseTo(100);
    expect(x(TO)).toBe(216 - PAD);
  });

  it('y opens the domain past the values and the target; a flat series gets room', () => {
    expect(yDomain([70, 80])).toEqual([69, 81]);
    expect(yDomain([70, 80], 90)).toEqual([68, 92]);
    expect(yDomain([72])).toEqual([71, 73]);
    expect(yDomain([])).toEqual([0, 1]);
    const y = yScale([0, 10], 116);
    expect([y(0), y(10)]).toEqual([116 - PAD, PAD]);
  });

  it('the path runs through the points in order', () => {
    const p = pathOf(
      [
        { day: FROM, value: 0 },
        { day: TO, value: 10 },
      ],
      xScale(FROM, TO, 216),
      yScale([0, 10], 116),
    );
    expect(p).toBe('M8.0,108.0L208.0,8.0');
  });
});

describe('DayChart (T45)', () => {
  const RO = globalThis.ResizeObserver;
  afterEach(() => {
    globalThis.ResizeObserver = RO;
  });
  const measure = (width: number, height: number) => {
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(el: Element) {
        this.cb([{ target: el, contentRect: { width, height } } as ResizeObserverEntry], this);
      }
      unobserve() {}
      disconnect() {}
    };
  };

  it('draws at the measured size, points by date, with its accessible name', () => {
    measure(376, 128);
    render(
      <DayChart
        from={FROM}
        to={TO}
        points={[
          { day: FROM, value: 72 },
          { day: addDays(FROM, 1), value: 73 },
          { day: addDays(FROM, 11), value: 74 },
        ]}
        label="Weight, 3 weigh-ins"
      />,
    );
    const svg = screen.getByRole('img', { name: 'Weight, 3 weigh-ins' });
    expect(svg.getAttribute('viewBox')).toBe('0 0 376 128');
    const cx = [...svg.querySelectorAll('[data-mark="point"] circle[r="4"]')].map((c) =>
      Number(c.getAttribute('cx')),
    );
    expect(cx[0]).toBe(PAD);
    expect((cx[2]! - cx[1]!) / (cx[1]! - cx[0]!)).toBeCloseTo(10);
    expect(screen.getByText('Jul 1')).toBeTruthy();
    expect(screen.getByText('Jul 21')).toBeTruthy();
  });

  it('the line, the target hairline, and the strip on the same date axis', () => {
    measure(216, 128);
    render(
      <DayChart
        from={FROM}
        to={TO}
        points={[{ day: addDays(FROM, 10), value: 40 }]}
        line={[
          { day: FROM, value: 30 },
          { day: addDays(FROM, 10), value: 40 },
        ]}
        target={50}
        strip={{
          label: 'Neck pain',
          max: 10,
          cells: [
            { day: addDays(FROM, 10), value: 5 },
            { day: addDays(FROM, 11), value: 0 },
          ],
        }}
        label="Rotation"
      />,
    );
    const svg = screen.getByRole('img', { name: 'Rotation' });
    expect(svg.querySelector('[data-mark="line"]')).toBeTruthy();
    const target = svg.querySelector('[data-mark="target"]')!;
    expect(target.textContent).toBe('Target 50');
    const dot = svg.querySelector('[data-mark="point"] circle[r="4"]')!;
    // The strip cell sits under its day's point, below the plot.
    const [cell, zero] = [...svg.querySelectorAll('[data-mark="cell"]')] as [Element, Element];
    const cellMid = Number(cell.getAttribute('x')) + Number(cell.getAttribute('width')) / 2;
    expect(cellMid).toBeCloseTo(Number(dot.getAttribute('cx')));
    expect(Number(cell.getAttribute('y'))).toBeGreaterThan(Number(target.getAttribute('y1')));
    expect(Number(cell.getAttribute('y')) + 10).toBe(128);
    expect(cell.textContent).toBe('Jul 11 · Neck pain 5');
    expect(Number(cell.getAttribute('fill-opacity'))).toBeCloseTo(0.575);
    // A pain 0 day is still drawn, faint, never left out.
    expect(Number(zero.getAttribute('fill-opacity'))).toBeCloseTo(0.15);
    // Cells keep a 2px gap to the next day's: 10 px a day here.
    expect(Number(zero.getAttribute('x')) - Number(cell.getAttribute('x'))).toBeCloseTo(
      Number(cell.getAttribute('width')) + 2,
    );
  });

  it('one point draws a dot and no line; none says so instead of an empty frame', () => {
    const { unmount } = render(
      <DayChart
        from={FROM}
        to={TO}
        points={[{ day: TO, value: 72 }]}
        line={[{ day: TO, value: 72 }]}
        label="One"
      />,
    );
    const svg = screen.getByRole('img', { name: 'One' });
    expect(svg.querySelectorAll('[data-mark="point"]')).toHaveLength(1);
    expect(svg.querySelector('[data-mark="line"]')).toBeNull();
    expect(svg.getAttribute('viewBox')).toBe('0 0 320 112'); // nothing measured: the fallback drawing
    unmount();
    render(<DayChart from={FROM} to={TO} points={[]} label="None" empty="No weigh-ins yet" />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('No weigh-ins yet')).toBeTruthy();
  });
});
