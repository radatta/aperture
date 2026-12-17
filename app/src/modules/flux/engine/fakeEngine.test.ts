import { describe, expect, it, vi } from 'vitest';
import {
  EXERCISES,
  getExercise,
  type Euler,
  type ExerciseEvent,
  type ExerciseId,
} from '@aperture/shared/flux';
import { FluxCore } from './core';
import { createFakeEngine, syntheticPose } from './fakeEngine';
import { eulerToMatrix, matrixToEuler, times } from './headPose';
import type { FluxEngineEvent } from './engine';
import { mirrorForSide, type Side } from './side';
import { stubCanvas2d } from '../../../test/canvas';

stubCanvas2d();

const STAGE = {
  video: document.createElement('video'),
  canvas: document.createElement('canvas'),
};

describe('eulerToMatrix', () => {
  it('round-trips through matrixToEuler', () => {
    const e = { pitch: 12, yaw: -35, roll: 20 };
    const back = matrixToEuler(eulerToMatrix(e));
    expect(back.pitch).toBeCloseTo(12, 6);
    expect(back.yaw).toBeCloseTo(-35, 6);
    expect(back.roll).toBeCloseTo(20, 6);
  });
});

describe('syntheticPose', () => {
  // The headless review relies on this: on `?engine=fake` every exercise finishes a real set through
  // the real core and evaluator. Timed kinds need Start, as on the page.
  it.each(EXERCISES.map((d) => d.id))('completes a set of %s', (id) => {
    for (const side of ['a', 'b'] as Side[]) {
      const def = mirrorForSide(getExercise(id), side);
      const core = new FluxCore();
      core.frame(eulerToMatrix(syntheticPose(null, 0)), 1);
      expect(core.calibrate()).toBe(true);
      core.selectExercise(id, side);
      core.control({ type: 'start' });
      const events: ExerciseEvent[] = [];
      for (let i = 1; i < 30 * 240 && !events.some((e) => e.type === 'setCompleted'); i++) {
        const t = i / 30;
        events.push(
          ...(core.frame(eulerToMatrix(syntheticPose(def, t)), 1 + t * 1000)?.events ?? []),
        );
      }
      expect(
        events.map((e) => e.type),
        `${id} side ${side}`,
      ).toContain('setCompleted');
    }
  });
});

describe('a tilted camera', () => {
  // The whole synthetic set of one exercise, seen by a camera tilted by `cam` from the first frame on.
  function wholeSet(id: ExerciseId, side: Side, cam: Euler) {
    const def = mirrorForSide(getExercise(id), side);
    const core = new FluxCore();
    const see = (pose: Euler) => times(eulerToMatrix(cam), eulerToMatrix(pose));
    core.frame(see(syntheticPose(null, 0)), 1);
    core.calibrate();
    core.selectExercise(id, side);
    core.control({ type: 'start' });
    const events: ExerciseEvent[] = [];
    let rom: Euler | undefined;
    for (let i = 1; i < 30 * 240 && !events.some((e) => e.type === 'setCompleted'); i++) {
      const t = i / 30;
      const r = core.frame(see(syntheticPose(def, t)), 1 + t * 1000);
      events.push(...(r?.events ?? []));
      rom = r?.sample.rom;
    }
    const done = events.find((e) => e.type === 'setCompleted');
    if (done?.type !== 'setCompleted' || !rom) throw new Error(`${id} ${side} never completed`);
    return { types: events.map((e) => e.type), summary: done.summary, rom };
  }

  it('every exercise reads the same set through a low, rolled camera as through a level one', () => {
    for (const { id } of EXERCISES) {
      for (const side of ['a', 'b'] as Side[]) {
        const at = `${id} side ${side}`;
        const level = wholeSet(id, side, { pitch: 0, yaw: 0, roll: 0 });
        const tilted = wholeSet(id, side, { pitch: 25, yaw: 0, roll: 12 });
        expect(tilted.types, at).toEqual(level.types);
        expect(tilted.types, at).not.toContain('postureWarning');
        expect(tilted.summary.count, at).toBe(level.summary.count);
        for (const key of ['avgPeakDeg', 'avgErrorDeg'] as const) {
          const want = level.summary[key];
          if (want === undefined) expect(tilted.summary[key], at).toBeUndefined();
          else expect(Math.abs((tilted.summary[key] ?? NaN) - want), at).toBeLessThan(0.5);
        }
        for (const axis of ['pitch', 'yaw', 'roll'] as const)
          expect(Math.abs(tilted.rom[axis] - level.rom[axis]), `${at} ${axis}`).toBeLessThan(2);
      }
    }
  });
});

describe('createFakeEngine', () => {
  it('manual mode: emits only what the test scripts, and records calls', async () => {
    const { engine, fake } = createFakeEngine();
    const seen: FluxEngineEvent[] = [];
    engine.subscribe((e) => seen.push(e));
    await engine.start(STAGE);
    engine.selectExercise('chin-tuck', 'a');
    engine.control({ type: 'start' });
    expect(seen).toEqual([]);
    fake.ready('GPU');
    fake.sample({ fps: 24 });
    expect(seen.map((e) => e.type)).toEqual(['ready', 'sample']);
    expect(fake.calls).toEqual(['start', 'select:chin-tuck:a', 'control:start']);
    expect(fake.lastSelect).toEqual({ id: 'chin-tuck', side: 'a' });
    expect(engine.debug()).toMatchObject({ delegate: 'GPU', fallbacks: 0 });
  });

  it('auto mode: boots on CPU and streams samples and the selected exercise state', async () => {
    vi.useFakeTimers();
    const { engine } = createFakeEngine({ auto: true });
    const seen: FluxEngineEvent[] = [];
    engine.subscribe((e) => seen.push(e));
    engine.selectExercise('cervical-rotation', 'a');
    await engine.start(STAGE);
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen.find((e) => e.type === 'ready')).toEqual({ type: 'ready', delegate: 'CPU' });
    expect(seen.some((e) => e.type === 'sample')).toBe(true);
    expect(seen.some((e) => e.type === 'exerciseState')).toBe(true);
    engine.calibrate();
    expect(seen.at(-1)).toEqual({ type: 'calibrated', ok: true });
    engine.stop();
    const n = seen.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen.length).toBe(n);
  });

  it('auto mode: the synthetic head holds still first, so the neutral sets itself (D40)', async () => {
    vi.useFakeTimers();
    const { engine } = createFakeEngine({ auto: true });
    const seen: FluxEngineEvent[] = [];
    engine.subscribe((e) => seen.push(e));
    engine.selectExercise('cervical-rotation', 'a');
    await engine.start(STAGE);
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen.some((e) => e.type === 'calibrated')).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen.filter((e) => e.type === 'calibrated')).toEqual([
      { type: 'calibrated', ok: true, auto: true },
    ]);
    engine.stop();
  });
});
