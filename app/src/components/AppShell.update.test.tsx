import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp } from '../test/utils';
import { createStubClient } from '../data/stubClient';
import { setFluxEngineFactory } from '../modules/flux/engine/engine';
import { createFakeEngine } from '../modules/flux/engine/fakeEngine';

// The update bar in the real shell, with a newer build always ready.
vi.mock('../modules/update/updateCheck', () => ({
  useUpdateReady: () => ({ shell: 'new', ready: true, hours: 0 }),
}));

beforeAll(() => import('../pages/Flux/flux-pages')); // a lazy chunk: not inside a findBy's timeout
beforeEach(() => globalThis.localStorage?.clear());

const MESSAGE = 'A new version is ready.';

describe('dock: the update bar', () => {
  it('sits in the bottom dock, above the timers and the capture field', async () => {
    const user = userEvent.setup();
    renderApp({ path: '/settings' });
    await user.click(await screen.findByTitle('Start a 25-minute focus block'));
    const pause = await screen.findByRole('button', { name: 'Pause' });
    const bar = screen.getByText(MESSAGE);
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
    await user.click(await screen.findByText('Chin Tuck (Cervical Retraction)'));
    await screen.findByRole('button', { name: 'Start camera' });
    expect(screen.queryByText(MESSAGE)).toBeNull();
    await user.click(screen.getByRole('link', { name: /All exercises/ }));
    expect(await screen.findByText(MESSAGE)).toBeTruthy();
  });
});
