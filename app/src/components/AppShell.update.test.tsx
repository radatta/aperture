import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deferred } from '../test/deferred';
import { renderApp } from '../test/utils';
import { countCalls, QUIET_MS } from '../data/calls';
import { BUILD_SHA } from '../shared/env';
import { createStubClient } from '../data/stubClient';
import { page } from '../modules/update/reload';
import { setFluxEngineFactory } from '../modules/flux/engine/engine';
import { createFakeEngine } from '../modules/flux/engine/fakeEngine';

// The update bar in the real shell, with a newer build always ready: a stand-in service worker whose cached shell
// carries another build.
let cached: string;
const standInWorker = () => {
  const worker = Object.assign(new EventTarget(), {
    installing: null,
    waiting: null,
    update: async () => {},
  });
  const container = Object.assign(new EventTarget(), {
    controller: {},
    ready: Promise.resolve(worker),
    getRegistration: async () => undefined,
  });
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(`<meta name="aperture-build" content="${cached}">`),
  );
};

beforeAll(() => import('../pages/Flux/flux-pages')); // a lazy chunk: not inside a findBy's timeout
beforeEach(() => {
  globalThis.localStorage?.clear();
  vi.spyOn(page, 'reload').mockImplementation(() => {});
  cached = '0ther00';
  standInWorker();
});
afterEach(() => void delete (navigator as { serviceWorker?: unknown }).serviceWorker);

const MESSAGE = 'A new version is ready.';

describe('dock: the update bar', () => {
  it('is not there on the latest build, once that was checked', async () => {
    cached = BUILD_SHA;
    renderApp({ path: '/settings' });
    await waitFor(() =>
      expect(
        document.querySelector(`[data-dock] [data-shell-build="${BUILD_SHA}"]`),
      ).not.toBeNull(),
    );
    expect(screen.queryByText(MESSAGE)).toBeNull();
  });

  it('sits in the bottom dock, above the timers and the capture field', async () => {
    const user = userEvent.setup();
    renderApp({ path: '/settings' });
    await user.click(await screen.findByTitle('Start a 25-minute focus block'));
    const pause = await screen.findByRole('button', { name: 'Pause' });
    const bar = await screen.findByText(MESSAGE);
    expect(bar.closest('[data-dock]')).not.toBeNull();
    const follows = (el: Element) =>
      Boolean(bar.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(pause)).toBe(true);
    expect(follows(screen.getByLabelText('Capture log'))).toBe(true);
  });

  it('stays off the Flux stage, and is back once you leave it', async () => {
    setFluxEngineFactory(() => createFakeEngine().engine);
    const api = createStubClient({ seed: false, storageKey: `shell-${Math.random()}` });
    await api.updateSettings({ fluxDisclaimerAckAt: 1 });
    const user = userEvent.setup();
    renderApp({ api, path: '/flux' });
    await screen.findByText(MESSAGE); // up before the stage, so its absence there means something
    await user.click(await screen.findByText('Chin Tuck (Cervical Retraction)'));
    await screen.findByRole('button', { name: 'Start camera' });
    expect(screen.queryByText(MESSAGE)).toBeNull();
    await user.click(screen.getByRole('link', { name: /All exercises/ }));
    expect(await screen.findByText(MESSAGE)).toBeTruthy();
  });
});

// The tap against the app's own saves: each is held open by the test, as a slow network would.
describe('the update tap over a real save', () => {
  const client = () => createStubClient({ seed: true, storageKey: `shell-${Math.random()}` });
  const updateNow = () =>
    waitFor(() => {
      const b = screen.getByRole<HTMLButtonElement>('button', { name: 'Update now' });
      expect(b.disabled).toBe(false);
      return b;
    });
  // The tap, then twice the quiet window, on a fake clock: a busy machine can't cut it short. Call it after the last
  // findBy/waitFor, which hang on a fake clock.
  const tapAndWait = async (button: HTMLElement) => {
    const user = userEvent.setup({ delay: null });
    vi.useFakeTimers();
    await user.click(button);
    await act(() => vi.advanceTimersByTimeAsync(2 * QUIET_MS));
  };
  // The same time again once the save lands: the reload must come within it, so the wait above was long enough.
  const letGo = (gate: { resolve: () => void }) =>
    act(async () => {
      gate.resolve();
      await vi.advanceTimersByTimeAsync(2 * QUIET_MS);
    });

  it('Show me opens the Settings section that hides the text', async () => {
    const user = userEvent.setup();
    renderApp({ path: '/settings' });
    const header = await screen.findByRole('button', { name: /^Places/ });
    await user.click(header);
    const field = await screen.findByLabelText('New place');
    await user.type(field, 'corner shop');
    await user.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    await user.click(await updateNow());
    await user.click(await screen.findByRole('button', { name: 'Show me' }));
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(field);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('a log entry that fails during the wait comes back, and nothing reloads', async () => {
    const raw = client();
    const { promise, reject } = deferred<never>();
    vi.spyOn(raw, 'createLogEntry').mockReturnValue(promise);
    const user = userEvent.setup();
    renderApp({ api: countCalls(raw), path: '/settings' });
    const field = await screen.findByLabelText<HTMLTextAreaElement>('Capture log');
    const button = await updateNow();
    await user.type(field, 'called the bank{Enter}');
    expect(field.value).toBe('');
    await user.click(button);
    await act(async () => reject(new Error('down')));
    await screen.findByText(/Something didn’t go through\. What you entered here/);
    expect(field.value).toBe('called the bank');
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('a task headed for today waits for every step: create, read the day, plan it', async () => {
    const raw = client();
    const gate = deferred();
    const createTask = raw.createTask.bind(raw);
    const created = vi.spyOn(raw, 'createTask').mockImplementation(async (input) => {
      const task = await createTask(input);
      const read = raw.listPlansForDay.bind(raw);
      vi.spyOn(raw, 'listPlansForDay').mockImplementation((day) =>
        gate.promise.then(() => read(day)),
      );
      return task;
    });
    const planned = vi.spyOn(raw, 'upsertPlan');
    const user = userEvent.setup();
    renderApp({ api: countCalls(raw), path: '/settings' });
    const field = await screen.findByLabelText('Capture log');
    const button = await updateNow();
    await user.click(screen.getByRole('button', { name: 'Task' }));
    await user.click(screen.getByRole('button', { name: /today/i }));
    await user.type(field, 'buy milk');
    await user.keyboard('{Meta>}{Enter}{/Meta}'); // saves as typed, no parse first
    await waitFor(() => expect(created).toHaveBeenCalled());
    await tapAndWait(button);
    expect(planned).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    await letGo(gate);
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(planned).toHaveBeenCalled();
  });

  it('a timer’s stop, which is no mutation, holds it too', async () => {
    const raw = client();
    const gate = deferred();
    const stop = raw.stopSession.bind(raw);
    vi.spyOn(raw, 'stopSession').mockImplementation((...a) => gate.promise.then(() => stop(...a)));
    const user = userEvent.setup();
    renderApp({ api: countCalls(raw), path: '/settings' });
    await user.click(await screen.findByTitle('Start a 25-minute focus block'));
    const button = await updateNow();
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    await tapAndWait(button);
    expect(page.reload).not.toHaveBeenCalled();
    await letGo(gate);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});
