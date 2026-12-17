import { asyncWrapper, endRun, startRun } from './stopCutOff'; // first: before Testing Library loads
import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, configure } from '@testing-library/react';
import { queryClient } from '../data/queryClient';
import { setAuthToken, setReauthHandler } from '../auth/tokenStore';
import { resetCalls } from '../data/calls';
import { forgetStubBlobs } from '../data/attachmentTransport';
import { resetFieldSaves } from '../lib/useFieldSave';
import { resetInputModality } from '../lib/useDisclosure';
import { forgetPlaidScript } from '../modules/finances/usePlaidLink';
import { forgetAudio } from '../modules/pomodoro/chime';
import { resetFluxEngineFactory } from '../modules/flux/engine/engine';
import { resetFluxOutboxStore } from '../modules/flux/fluxOutbox';
import { resetFluxOutboxSends } from '../modules/flux/useFluxOutbox';
import { resetPushSync } from '../modules/push/browserPush';
import { failOnConsoleNoise } from '@aperture/shared/console-guard';
import { settingsFlagProblems } from './settingsFlagGuard';

// React's act() checking is on for every test (Testing Library would turn it on only under vitest globals, which this
// suite doesn't use): set as each file loads and again after every test, so a test that switches it off can't leak
// that into the next. An update outside act() then warns and the guard fails it (docs/product/CONVENTIONS.md).
const actEnvOn = () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
};
actEnvOn();

// findBy*/waitFor wait 3 s, not Testing Library's 1 s: under CPU plus memory pressure, opening a Flux
// exercise outran 1 s, and a worker cap alone didn't clear it (docs/ops/SESSION-BOARD.md). No assertion is
// loosened: a condition that never comes true still fails.
configure({ asyncUtilTimeout: 3000, asyncWrapper });

// Here and not in stopCutOff.ts: this file runs again for each test file, an imported module once per worker.
beforeEach(({ task }) => startRun(task.id));

// Files share one jsdom and one module graph (isolate: false), so whatever a test leaves behind is the
// next file's starting state. One hook, not several: after-hooks run in reverse, and the unmount (RTL
// cleanup, without vitest globals) must come before the resets.
afterEach(async ({ signal, task }) => {
  const flags = settingsFlagProblems(); // read before the unmount, thrown after the resets
  await endRun(task.id, signal.aborted); // aborted: it ran out of time, and its body may still be going
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  queryClient.clear();
  setAuthToken(null);
  setReauthHandler(null);
  forgetStubBlobs();
  resetCalls();
  resetInputModality();
  forgetPlaidScript();
  forgetAudio();
  resetFluxEngineFactory();
  resetFluxOutboxStore();
  resetFluxOutboxSends();
  resetPushSync();
  resetFieldSaves();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  window.history.replaceState(null, '', '/');
  actEnvOn();
  // Last, after the unmount and the resets, so their noise counts and a throw skips none of them.
  failOnConsoleNoise(
    'by this test — or left by an earlier test or file still running a timer or promise (files share one jsdom; rerun with the printed seed)',
  );
  if (flags) throw new Error(flags);
});

// TanStack delivers observer updates on a setTimeout(0), so a test's last update can still be queued
// after it unmounts. Drain one macrotask per file so it lands while jsdom is alive — after the last file
// the shared jsdom is torn down immediately, and the straggler hits React with no `window`. Covers one
// hop only — a straggler that schedules another timer, or a longer timer left running, isn't drained.
afterAll(async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  failOnConsoleNoise('after the last test in this file');
});

// jsdom doesn't implement ResizeObserver, and AppShell uses one to size the bottom dock's content
// reserve. A no-op stub is the honest shape here: jsdom has no layout engine, so a real
// implementation would only ever report 0 anyway. Dock clearance is verified in the browser, not
// in jsdom.
if (!('ResizeObserver' in globalThis)) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom has HTMLDialogElement but not showModal()/close() (there's no top layer). Stub them to toggle
// the `open` property so the Modal primitive, which drives a <dialog> imperatively, works under test.
// Real modal behavior (focus trap, ::backdrop, native Escape→cancel) is verified in the browser.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}
