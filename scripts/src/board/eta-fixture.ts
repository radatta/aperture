// An invented ETA model for tests (docs/ops/PUBLIC-CONTENT.md): round numbers, every class, so a test's expectation
// never leans on the shipped eta-model.json, which a refit rewrites.
import { writeFileSync } from 'node:fs';
import type { Model } from './eta.ts';

const fit = {
  date: '2026-01-02',
  from: '2026-01-01T00:00:00Z',
  to: '2026-01-02T00:00:00Z',
  n: 100,
  source: 'test',
};
const m = (x: number) => ({ x, lo: x * 0.8, hi: x * 1.2 });
const common = {
  first: m(3),
  stale: m(1.5),
  otherSuite: m(2),
  otherUi: m(1.25),
  otherLight: m(1.1),
  daytime: m(1.2),
  lpm: m(1.5),
};

export const INVENTED: Model = {
  v: 1,
  refit: 'test',
  classes: {
    TC: {
      fit,
      baselineSec: 4,
      band: { lo: 0.1, hi: 5 },
      r2Heldout: 0.1,
      mult: { ...common, inGate: m(1.5) },
      mixture: {
        firstSec: 30,
        mainMovedSec: 10,
        warmSec: 4,
        noopShare: 0.2,
        noopUnderSec: 2,
        tailLoSec: 50,
        tailHiSec: 80,
      },
    },
    LINT: {
      fit,
      baselineSec: 10,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.5,
      mult: { ...common, inGate: m(1.5) },
    },
    SUITE: { fit, baselineSec: 100, band: { lo: 0.5, hi: 2 }, r2Heldout: 0.5, mult: common },
    FAST: {
      fit,
      baselineSec: 20,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.5,
      mult: { ...common, pkgApp: m(2) },
    },
    GATE: {
      fit,
      baselineSec: 60,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.5,
      mult: { ...common, wide: m(2) },
    },
    UI: {
      fit,
      baselineSec: 120,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.5,
      mult: { ...common, deployed: m(2), delta: m(0.5) },
    },
    FILE: {
      fit,
      baselineSec: 1,
      band: { lo: 0.5, hi: 2 },
      r2Heldout: 0.4,
      mult: { otherSuite: m(2), otherUi: m(1.25), otherLight: m(1.1), lpm: m(1.5) },
      medianSec: 5,
      bandNoPrev: { lo: 0.2, hi: 8 },
    },
  },
} as unknown as Model;

export const writeInvented = (path: string, model: Model = INVENTED) =>
  writeFileSync(path, JSON.stringify(model, null, 2) + '\n');
