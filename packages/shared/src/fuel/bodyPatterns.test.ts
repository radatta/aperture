import { describe, expect, it } from 'vitest';
import { addDays } from '../dates';
import type { CheckinPoint } from './bodyTypes';
import type { FuelStatus } from './types';
import { energyVsCal, neckVsFlux } from './bodyPatterns';

const D0 = '2026-07-01';
const point = (i: number, p: Partial<CheckinPoint>): CheckinPoint => ({
  day: addDays(D0, i),
  sleepHours: null,
  sleepQuality: null,
  energy: null,
  neckPain: null,
  mood: null,
  stomach: null,
  ...p,
});

// n days, alternating at-target (energy 4) and under (energy 2); partial days on top never count.
function energyDays(n: number, partials = 0) {
  const pts: CheckinPoint[] = [];
  const status = new Map<string, FuelStatus | null>();
  for (let i = 0; i < n + partials; i++) {
    const s: FuelStatus = i >= n ? 'partial' : i % 2 ? 'under' : i % 4 ? 'close' : 'hit';
    pts.push(point(i, { energy: i >= n ? 1 : i % 2 ? 2 : 4 }));
    status.set(addDays(D0, i), s);
  }
  return { pts, status };
}

describe('patterns (T40)', () => {
  it('energy × cal: 13 paired days says have and need; 14 gives the means and days; partial days out', () => {
    const t13 = energyDays(13, 5);
    expect(energyVsCal(t13.pts, t13.status)).toEqual({
      kind: 'energy_vs_cal',
      ready: false,
      have: 13,
      need: 14,
    });
    const t14 = energyDays(14, 5);
    const p = energyVsCal(t14.pts, t14.status);
    expect(p).toEqual({
      kind: 'energy_vs_cal',
      ready: true,
      a: { label: '85% of the cal target or more', mean: 4, days: 7 },
      b: { label: 'under 85%', mean: 2, days: 7 },
      text: 'Energy averaged 4 on days at 85% of the cal target or more (7 days) and 2 on days under it (7 days).',
    });
    expect(p.ready && p.text).not.toMatch(/kcal|because|causes|leads to/i);
  });

  it('a group under 4 holds the pattern back and says how many days it needs', () => {
    const pts = Array.from({ length: 16 }, (_, i) => point(i, { energy: 3 }));
    const status = new Map(pts.map((c, i) => [c.day, (i < 3 ? 'under' : 'hit') as FuelStatus]));
    expect(energyVsCal(pts, status)).toEqual({
      kind: 'energy_vs_cal',
      ready: false,
      have: 16,
      need: 17,
    });
  });

  it('neck × Flux: a set that day or the day before; days without a pain answer skipped', () => {
    const pts = Array.from({ length: 16 }, (_, i) => point(i, { neckPain: i < 8 ? 2 : 4 }));
    pts.push(point(20, { energy: 3 })); // no pain answer: no pair
    // Flux on days 0, 2, 4, 6: days 0–7 have it that day or the day before.
    const flux = new Set([0, 2, 4, 6].map((i) => addDays(D0, i)));
    expect(neckVsFlux(pts, flux)).toMatchObject({
      ready: true,
      a: { mean: 2, days: 8 },
      b: { mean: 4, days: 8 },
      text: 'Neck pain averaged 2 on days with Flux that day or the day before (8 days) and 4 on days without (8 days).',
    });
    expect(neckVsFlux(pts.slice(0, 13), flux)).toMatchObject({ ready: false, have: 13 });
  });
});
