// Pure head-pose math. No DOM, no MediaPipe types — just numbers in/out so it
// can be unit-tested and later moved into the worker "engine" unchanged.

import type { Euler } from '@aperture/shared/flux';

export const ZERO: Euler = { pitch: 0, yaw: 0, roll: 0 };

const RAD2DEG = 180 / Math.PI;

// Decompose MediaPipe's 4x4 facial transformation matrix into Euler angles
// (degrees). MediaPipe hands the matrix back column-major as a length-16 array;
// the upper-left 3x3 is the rotation. This is the standard R = Rz·Ry·Rx
// extraction (same one OpenCV documents).
export function matrixToEuler(m: ArrayLike<number>): Euler {
  // column-major → R[row][col]. MediaPipe always hands back 16 cells; `?? 0` only satisfies
  // noUncheckedIndexedAccess.
  const at = (i: number): number => m[i] ?? 0;
  const r00 = at(0);
  const r10 = at(1);
  const r20 = at(2);
  const r11 = at(5);
  const r21 = at(6);
  const r22 = at(10);

  const sy = Math.hypot(r00, r10);
  let pitch: number;
  let yaw: number;
  let roll: number;
  if (sy > 1e-6) {
    pitch = Math.atan2(r21, r22);
    yaw = Math.atan2(-r20, sy);
    roll = Math.atan2(r10, r00);
  } else {
    // gimbal-lock fallback
    pitch = Math.atan2(-r21, r11);
    yaw = Math.atan2(-r20, sy);
    roll = 0;
  }
  return { pitch: pitch * RAD2DEG, yaw: yaw * RAD2DEG, roll: roll * RAD2DEG };
}

// Inverse of matrixToEuler: R = Rz(roll)·Ry(yaw)·Rx(pitch), column-major 4×4.
export function eulerToMatrix(e: Euler): number[] {
  const rad = Math.PI / 180;
  const [cx, sx] = [Math.cos(e.pitch * rad), Math.sin(e.pitch * rad)];
  const [cy, sy] = [Math.cos(e.yaw * rad), Math.sin(e.yaw * rad)];
  const [cz, sz] = [Math.cos(e.roll * rad), Math.sin(e.roll * rad)];
  // prettier-ignore
  return [
    cz * cy, sz * cy, -sy, 0,
    cz * sy * sx - sz * cx, sz * sy * sx + cz * cx, cy * sx, 0,
    cz * sy * cx + sz * sx, sz * sy * cx - cz * sx, cy * cx, 0,
    0, 0, 0, 1,
  ];
}

// The product a·b of two column-major 4×4 rotations.
export function times(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const m = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++)
      for (let k = 0; k < 4; k++)
        m[col * 4 + row] = (m[col * 4 + row] ?? 0) + (a[k * 4 + row] ?? 0) * (b[col * 4 + k] ?? 0);
  return m;
}

// Of a rotation, its inverse.
const transpose = (m: ArrayLike<number>): number[] =>
  Array.from({ length: 16 }, (_, i) => m[(i % 4) * 4 + Math.floor(i / 4)] ?? 0);

// How the head has moved since the calibrated neutral, in the head's own axes there (null neutral → raw
// angle). Both poses carry the camera's tilt in front (the matrix maps head → camera), so the neutral
// comes out as a rotation, Nᵀ·C, and the tilt with it: subtracting angle by angle is right only from a
// level camera, and from a low one reads a clean turn as a turn plus nod and tilt (D65).
export function relativeTo(current: Euler, neutral: Euler | null): Euler {
  if (!neutral) return current;
  const e = matrixToEuler(times(transpose(eulerToMatrix(neutral)), eulerToMatrix(current)));
  // A swing past 90° comes back folded: nod and tilt near 180, the turn running back down. The same
  // rotation's other spelling reads on as a turn.
  if (Math.abs(e.pitch) <= 90 || Math.abs(e.roll) <= 90) return e;
  return {
    pitch: e.pitch - 180 * Math.sign(e.pitch),
    yaw: 180 * (Math.sign(e.yaw) || 1) - e.yaw,
    roll: e.roll - 180 * Math.sign(e.roll),
  };
}

// Overall angular deviation of a pose (3D magnitude, degrees).
export function magnitude(e: Euler): number {
  return Math.hypot(e.pitch, e.yaw, e.roll);
}

// Angular speed (deg/s) below which the head counts as "still" — shared by the evaluator and the
// core's auto-calibrate.
export const STILL_SPEED = 6;

// Angular speed (deg/s) between two poses `dtv` seconds apart; 0 with no previous pose.
export function speedOf(rel: Euler, lastRel: Euler | null, dtv: number): number {
  if (!lastRel) return 0;
  const delta: Euler = {
    pitch: rel.pitch - lastRel.pitch,
    yaw: rel.yaw - lastRel.yaw,
    roll: rel.roll - lastRel.roll,
  };
  return magnitude(delta) / (dtv || 1);
}

// The 1€ (One-Euro) filter — adaptive low-pass that kills jitter when you hold
// still but doesn't lag when you move fast. This is the industry default for
// smoothing noisy pose signals; ~30 lines and no tuning of a motion model.
export class OneEuroFilter {
  private minCutoff: number;
  private beta: number;
  private dCutoff: number;
  private xPrev: number | null = null;
  private dxPrev = 0;
  private tPrev = 0;

  constructor(minCutoff = 1.2, beta = 0.02, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  private alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  // tSec: timestamp in seconds
  filter(x: number, tSec: number): number {
    if (this.xPrev === null) {
      this.xPrev = x;
      this.tPrev = tSec;
      return x;
    }
    const dt = Math.max(1e-3, tSec - this.tPrev);
    this.tPrev = tSec;

    const dx = (x - this.xPrev) / dt;
    const aD = this.alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    this.dxPrev = dxHat;

    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = this.alpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;
    this.xPrev = xHat;
    return xHat;
  }

  reset(): void {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = 0;
  }
}

// Tracks min/max of a signal to report range-of-motion.
export class RomTracker {
  min = Number.POSITIVE_INFINITY;
  max = Number.NEGATIVE_INFINITY;

  add(v: number): void {
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  get range(): number {
    if (!Number.isFinite(this.min) || !Number.isFinite(this.max)) return 0;
    return this.max - this.min;
  }

  reset(): void {
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
  }

  // Re-key the range to a moved zero (the between-sets re-set, D46), so old and new samples share it.
  shift(d: number): void {
    this.min += d;
    this.max += d;
  }
}
