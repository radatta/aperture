import { describe, expect, it } from 'vitest';
import type { Euler } from '@aperture/shared/flux';
import {
  eulerToMatrix,
  matrixToEuler,
  OneEuroFilter,
  RomTracker,
  relativeTo,
  speedOf,
  times,
} from './headPose';

// Column-major 4x4 rotation matrices (as MediaPipe hands them back).
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function rotY(deg: number): number[] {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  // rows [c,0,s] [0,1,0] [-s,0,c] → column-major
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}

function rotX(deg: number): number[] {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  // rows [1,0,0] [0,c,-s] [0,s,c] → column-major
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}

function rotZ(deg: number): number[] {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  // rows [c,-s,0] [s,c,0] [0,0,1] → column-major
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

const euler = (pitch: number, yaw: number, roll: number): Euler => ({ pitch, yaw, roll });

function expectPose(got: Euler, want: Euler): void {
  expect(got.pitch).toBeCloseTo(want.pitch, 6);
  expect(got.yaw).toBeCloseTo(want.yaw, 6);
  expect(got.roll).toBeCloseTo(want.roll, 6);
}

// Cameras, as the rotation each puts in front of the head's own (the matrix maps head → camera).
const LEVEL = IDENTITY;
const LOW = rotX(-25); // below the face, looking up at it: it sees the chin raised (nod is + chin down)
const ROLLED = rotZ(15);
const LOW_ROLLED = times(rotZ(15), rotX(-20));
// What Flux reads for a head movement from a neutral square to the room, seen by `cam`.
const read = (cam: number[], head: number[]): Euler =>
  relativeTo(matrixToEuler(times(cam, head)), matrixToEuler(cam));

describe('matrixToEuler', () => {
  it('identity → all zero', () => {
    const e = matrixToEuler(IDENTITY);
    expect(e.pitch).toBeCloseTo(0);
    expect(e.yaw).toBeCloseTo(0);
    expect(e.roll).toBeCloseTo(0);
  });

  it('pure yaw rotation → yaw only', () => {
    const e = matrixToEuler(rotY(30));
    expect(e.yaw).toBeCloseTo(30, 3);
    expect(e.pitch).toBeCloseTo(0, 3);
    expect(e.roll).toBeCloseTo(0, 3);
  });

  it('pure pitch rotation → pitch only', () => {
    const e = matrixToEuler(rotX(20));
    expect(e.pitch).toBeCloseTo(20, 3);
    expect(e.yaw).toBeCloseTo(0, 3);
    expect(e.roll).toBeCloseTo(0, 3);
  });
});

describe('relativeTo', () => {
  it('null neutral returns current unchanged', () => {
    const cur = { pitch: 5, yaw: 10, roll: -3 };
    expect(relativeTo(cur, null)).toEqual(cur);
  });

  it('a neutral on one axis comes off that axis', () => {
    expectPose(relativeTo(euler(0, 10, 0), euler(0, 4, 0)), euler(0, 6, 0));
    expectPose(relativeTo(euler(25, 0, 0), euler(30, 0, 0)), euler(-5, 0, 0));
  });

  it('a level camera reads a turn, a nod and a tilt each on its own axis', () => {
    expectPose(read(LEVEL, rotY(60)), euler(0, 60, 0));
    expectPose(read(LEVEL, rotX(40)), euler(40, 0, 0));
    expectPose(read(LEVEL, rotZ(-35)), euler(0, 0, -35));
  });

  it('a camera below the face reads a clean 60° turn as 60° of turn, with no nod or tilt', () => {
    expectPose(read(LOW, rotY(60)), euler(0, 60, 0));
    expectPose(read(LOW, rotY(-60)), euler(0, -60, 0));
  });

  it('a low, rolled camera reads a clean side bend on tilt alone', () => {
    expectPose(read(LOW_ROLLED, rotZ(40)), euler(0, 0, 40));
  });

  it('a rolled camera level with the face reads as an upright one does', () => {
    expectPose(read(ROLLED, rotY(60)), euler(0, 60, 0));
    expectPose(read(ROLLED, rotX(40)), euler(40, 0, 0));
  });

  it('the same head movement reads the same from every camera', () => {
    const moves = [
      rotY(50),
      rotZ(-40),
      rotX(30),
      times(rotY(30), rotX(20)),
      times(rotZ(-22), times(rotY(18), rotX(-10))), // a three-axis stretch
    ];
    for (const head of moves) {
      const want = read(LEVEL, head);
      for (const cam of [LOW, rotX(30), LOW_ROLLED, ROLLED, rotY(20)])
        expectPose(read(cam, head), want);
    }
  });

  it('a swing past 90° from a neutral taken with the head turned reads on as a turn', () => {
    for (const cam of [LEVEL, LOW]) {
      const turned = (deg: number) => matrixToEuler(times(cam, rotY(deg)));
      expectPose(relativeTo(turned(-50), turned(35)), euler(0, -85, 0));
      expectPose(relativeTo(turned(-56), turned(35)), euler(0, -91, 0));
      expectPose(relativeTo(turned(60), turned(-55)), euler(0, 115, 0));
    }
  });
});

describe('eulerToMatrix', () => {
  it('round-trips through matrixToEuler', () => {
    const e = euler(12, -35, 20);
    expectPose(matrixToEuler(eulerToMatrix(e)), e);
  });
});

describe('times', () => {
  it('is a·b: Rz·Ry·Rx built by hand decomposes to its angles', () => {
    expectPose(matrixToEuler(times(rotZ(20), times(rotY(-35), rotX(12)))), euler(12, -35, 20));
  });
});

describe('speedOf', () => {
  it('is the 3D angular distance over the gap, and 0 with no previous pose', () => {
    expect(speedOf({ pitch: 3, yaw: 4, roll: 0 }, { pitch: 0, yaw: 0, roll: 0 }, 0.5)).toBe(10);
    expect(speedOf({ pitch: 3, yaw: 4, roll: 0 }, null, 0.5)).toBe(0);
  });
});

describe('RomTracker', () => {
  it('range is 0 before any samples', () => {
    expect(new RomTracker().range).toBe(0);
  });

  it('tracks max minus min', () => {
    const r = new RomTracker();
    for (const v of [10, -5, 3, 20, -8]) r.add(v);
    expect(r.range).toBe(28);
  });

  it('reset clears the accumulated range', () => {
    const r = new RomTracker();
    r.add(5);
    r.add(15);
    r.reset();
    expect(r.range).toBe(0);
  });
});

describe('OneEuroFilter', () => {
  it('passes the first sample through unchanged', () => {
    expect(new OneEuroFilter().filter(42, 0)).toBe(42);
  });

  it('moves toward a new input without overshooting it', () => {
    const f = new OneEuroFilter();
    f.filter(0, 0);
    const out = f.filter(10, 1 / 30);
    expect(out).toBeGreaterThan(0);
    expect(out).toBeLessThan(10);
  });
});

describe('matrixToEuler (Aperture additions)', () => {
  it('pure roll rotation → roll only', () => {
    const e = matrixToEuler(rotZ(25));
    expect(e.roll).toBeCloseTo(25, 3);
    expect(e.pitch).toBeCloseTo(0, 3);
    expect(e.yaw).toBeCloseTo(0, 3);
  });

  it('takes the gimbal-lock branch at yaw ±90° (roll pinned to 0)', () => {
    const e = matrixToEuler(rotY(90));
    expect(e.yaw).toBeCloseTo(90, 3);
    expect(e.roll).toBe(0);
  });

  it('treats a short matrix as zeros instead of NaN', () => {
    const e = matrixToEuler([]);
    expect(Number.isNaN(e.pitch) || Number.isNaN(e.yaw) || Number.isNaN(e.roll)).toBe(false);
  });
});
