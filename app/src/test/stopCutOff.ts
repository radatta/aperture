import React from 'react';

// Vitest only reports a test that ran out of time: its body, its waits and its act() scope all run on into the tests
// after it, where an act() that overlaps the next one breaks React for the rest of the worker (one slow test once
// failed 80). So each test has a record, and once the test is over:
// - an act() it left open is closed, and a wait it left open never answers, so the body stays parked there;
// - a body in a plain await runs on, so its next touch of React is refused, which ends it.
// Not covered: a plain await longer than REFUSE_MS, a body that catches the refusal and goes on, what a body does
// outside React, and an `act` imported from 'react' itself (lint refuses that one).
// A test that ends in time pays nothing. Pinned by cutOff.test.tsx. setup.ts imports this before Testing Library,
// which takes React.act once, as it loads.
interface Run {
  id: string | null; // the test's, or null between tests
  over: boolean;
  open: number; // async act() scopes and waits it is inside
  end: Promise<void>;
  finish: () => void;
}
const begin = (id: string | null): Run => {
  let finish!: () => void;
  const end = new Promise<void>((r) => (finish = r));
  return { id, over: false, open: 0, end, finish };
};
let run = begin(null);
let refusing = false;
let refused = false;

const later = globalThis.setTimeout; // the real one, whatever clock a test fakes
const tick = (ms: number) => new Promise<void>((r) => later(r, ms));
const never = new Promise<never>(() => {});
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

function refuseLeftover() {
  if (!refusing) return;
  refused = true;
  throw new Error('This test ran out of time; its body stops here (src/test/stopCutOff.ts).');
}

const isThenable = (x: unknown): x is PromiseLike<unknown> =>
  typeof x === 'object' && x !== null && 'then' in x && typeof x.then === 'function';

type Act = (callback: () => unknown) => PromiseLike<unknown>;
const realAct = React.act as Act;
const act: Act = (callback) => {
  refuseLeftover();
  const mine = run;
  const done = realAct(() => {
    const out = callback();
    if (!isThenable(out)) return out;
    mine.open++;
    const settled = Promise.resolve(out).finally(() => void mine.open--);
    return Promise.race([settled, mine.end]);
  });
  // Still a bare thenable: React warns about an async act() nobody awaited by whether `then` was called.
  return {
    then: (ok, bad) =>
      done.then(
        (v) => (mine.over ? never : ok!(v)), // an await always passes both
        (e: unknown) => (mine.over ? never : bad!(e)),
      ),
  } as PromiseLike<unknown>;
};
Object.assign(React, { act });

// Testing Library's own asyncWrapper (waitFor, findBy*, user-event), but for a test that is over: it then neither
// answers nor puts the act() flag back, which by now is the next test's.
export async function asyncWrapper<T>(callback: () => Promise<T>): Promise<T> {
  refuseLeftover();
  const mine = run;
  const before = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  mine.open++;
  try {
    const out = await callback();
    await tick(0); // as Testing Library does: lets the queued microtasks run
    return mine.over ? await never : out;
  } catch (e) {
    if (mine.over) return never;
    throw e;
  } finally {
    mine.open--;
    if (!mine.over) env.IS_REACT_ACT_ENVIRONMENT = before;
  }
}

export const startRun = (id: string): void => void (run = begin(id));

const REFUSE_MS = 1000; // how long a body in a plain await has to reach React and be refused
const PARKED_MS = 50; // one already parked in an act() or a wait has nothing left to reach

// For afterEach, before the unmount. The record that follows belongs to what runs between tests.
export async function endRun(id: string, cutOff: boolean): Promise<void> {
  // A beforeEach that ran for the worker's first file only would leave every other file unguarded, and nothing red.
  if (run.id !== id) throw new Error('startRun() did not run for this test (src/test/setup.ts).');
  const parked = run.open > 0;
  run.over = true;
  run.finish();
  run = begin(null);
  if (!cutOff) return;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  refused = false;
  refusing = true;
  let up = false; // by the real timer: the test may have faked Date and performance too
  later(() => (up = true), parked ? PARKED_MS : REFUSE_MS);
  while (!refused && !up) await tick(5);
  refusing = false;
}
