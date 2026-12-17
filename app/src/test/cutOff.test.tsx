import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// A test that runs out of time is only reported failed: its body runs on. These pin what it may do to the tests after
// it, which is nothing (stopCutOff.ts). Each `it.fails` is the cut-off one; the checks are in the tests that follow.
// Runs alone (vitest.config.ts), so if this breaks, only this file goes red.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const CUT_MS = 60;

describe('a test cut off in a waitFor', { shuffle: false }, () => {
  let ready = false;
  let steps = 0;
  it.fails(
    'is cut off',
    async () => {
      await waitFor(() => expect(ready).toBe(true));
      steps++;
    },
    CUT_MS,
  );

  it('takes no further step in the next test, and leaves act() checking on', async () => {
    ready = true;
    await sleep(200);
    expect(steps).toBe(0);
    expect(env.IS_REACT_ACT_ENVIRONMENT).toBe(true);
  });
});

describe('a test cut off inside act()', { shuffle: false }, () => {
  it.fails('is cut off', async () => act(async () => void (await sleep(250))), CUT_MS);

  it('leaves the next test its own act()', async () => {
    await act(async () => void (await sleep(400)));
    render(<p>first</p>);
    expect(screen.getByText('first')).toBeTruthy();
  });

  it('and the one after that', () => {
    render(<p>second</p>);
    expect(screen.getByText('second')).toBeTruthy();
  });
});

describe('a test cut off in a plain await', { shuffle: false }, () => {
  let steps = 0;
  it.fails(
    'is cut off before a render',
    async () => {
      await sleep(200);
      render(<p>late</p>);
      steps++;
    },
    CUT_MS,
  );

  it('stops at its next touch of React, so nothing of it reaches the next test', async () => {
    await sleep(300);
    expect(steps).toBe(0);
    expect(screen.queryByText('late')).toBeNull();
  });

  it.fails(
    'is cut off before an act()',
    async () => {
      await sleep(150);
      await act(async () => void (await sleep(250)));
    },
    CUT_MS,
  );

  it('leaves act() alone', async () => {
    await sleep(120);
    await act(async () => void (await sleep(300)));
    render(<p>mine</p>);
    expect(screen.getByText('mine')).toBeTruthy();
  });
});

describe('a test cut off on a fake clock', { shuffle: false }, () => {
  it.fails(
    'is cut off',
    async () => {
      vi.useFakeTimers();
      await sleep(1000); // never: nothing advances the clock
    },
    CUT_MS,
  );

  // A wait on the faked clock would hang the hook between the two, which fails the cut-off test for another reason.
  it('does not hold up the next one', async () => {
    const at = Date.now();
    await sleep(5);
    expect(Date.now()).toBeGreaterThan(at);
  });
});
