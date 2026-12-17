// Retry on a Settings card takes its own button away: at the tap when nothing had loaded yet, or once the read
// lands. Keyboard focus must stay on that card, not drop to the page.
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStubClient } from '../../data/stubClient';
import { Card } from '../../components/Card';
import { LoadError } from '../../components/LoadError';
import { openAllSettingsSections } from '../../test/settingsSections';
import { renderWithProviders } from '../../test/utils';
import { NotificationsSection } from './NotificationsSection';
import { PlacesSection } from './PlacesSection';
import { SettingsSection } from './SettingsSection';

const stub = () => createStubClient({ seed: true, storageKey: `retry-focus-${Math.random()}` });
const failed = () => Promise.reject(new Error('failed (503)'));
const card = (title: string) => screen.getByText(title).parentElement!;
const content = (id: string) => document.getElementById(`settings-panel-${id}`)!.firstElementChild;

async function pressRetry(user: ReturnType<typeof userEvent.setup>) {
  const b = await screen.findByRole('button', { name: 'Retry' });
  b.focus();
  await user.keyboard('{Enter}');
}

beforeEach(() => {
  localStorage.clear();
  openAllSettingsSections();
});
afterEach(() => vi.restoreAllMocks());

describe('Retry in a Settings card keeps keyboard focus on the card', () => {
  it('nothing loaded yet: through a second failure, then a read that works', async () => {
    const user = userEvent.setup();
    const api = stub();
    const read = vi.spyOn(api, 'getPushStatus').mockImplementation(failed);
    renderWithProviders(<NotificationsSection />, { api });
    await screen.findByRole('button', { name: 'Retry' });
    let fail!: () => void;
    read.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error('failed (503)')))),
    );
    await pressRetry(user);
    await screen.findByText('Loading…'); // the button went at the tap
    expect(document.activeElement).toBe(card('Devices'));
    await act(async () => fail());
    await screen.findByRole('button', { name: 'Retry' }); // and back, with the second failure
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(card('Devices'));
    await user.tab(); // the card's first control is the new Retry
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }));
    read.mockRestore();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(document.activeElement).toBe(card('Devices'));
  });

  it('a list that isn’t in a card: focus goes to the section’s content', async () => {
    const user = userEvent.setup();
    const api = stub();
    const read = vi.spyOn(api, 'listPlaces').mockImplementation(failed);
    renderWithProviders(<PlacesSection />, { api });
    await screen.findByText('Couldn’t load places.');
    const retry = screen.getByText('Couldn’t load places.').parentElement!.querySelector('button')!;
    read.mockRestore();
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByText('Couldn’t load places.')).toBeNull());
    expect(document.activeElement).toBe(content('places'));
  });

  it('one card of a list: focus stays on that card, not on the list', async () => {
    const user = userEvent.setup();
    const api = stub();
    await api.upsertPlace({ name: 'Corner shop' });
    const places = await api.listPlaces();
    expect(places.length).toBeGreaterThan(1);
    const last = places.at(-1)!;
    const read = vi.spyOn(api, 'listPlaceTasks').mockImplementation(failed);
    renderWithProviders(<PlacesSection />, { api });
    const test = await screen.findByRole('button', { name: `Test ${last.name}` });
    await user.click(test);
    await screen.findByText('Couldn’t read this list.');
    const retry = within(screen.getByText('Couldn’t read this list.').parentElement!);
    read.mockRestore();
    retry.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByText('Couldn’t read this list.')).toBeNull());
    const held = document.activeElement as HTMLElement;
    expect(held.contains(test)).toBe(true);
    expect(within(held).getAllByRole('button', { name: /^Test / })).toHaveLength(1);
  });

  // The rest drive the error line by hand: what it sits in, and what the user does meanwhile.
  function Probe({ whole = false, next = false }: { whole?: boolean; next?: boolean }) {
    const [ok, setOk] = useState(false);
    (globalThis as { land?: () => void }).land = () => setOk(true);
    const line = <LoadError onRetry={() => {}}>Couldn’t load it.</LoadError>;
    return (
      <SettingsSection id="data" title="Data">
        {whole ? !ok && <Card>{line}</Card> : <Card data-testid="card">{!ok && line}</Card>}
        {next && ok && <input aria-label="Next" autoFocus />}
        <input aria-label="Other" />
      </SettingsSection>
    );
  }
  const land = () => act(async () => (globalThis as { land?: () => void }).land!());

  it('an older read stays on screen while it retries: focus moves only when the line goes', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Probe />, { api: stub() });
    await pressRetry(user);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }));
    await land();
    const el = screen.getByTestId('card');
    expect(document.activeElement).toBe(el);
    // Focusable only while it holds focus; a window switch isn't leaving it.
    act(() => void el.dispatchEvent(new FocusEvent('blur')));
    expect(el.getAttribute('tabindex')).toBe('-1');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText('Other'));
    expect(el.hasAttribute('tabindex')).toBe(false);
  });

  it('never takes focus back from a field the user moved to while it retried', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Probe />, { api: stub() });
    await pressRetry(user);
    screen.getByLabelText('Other').focus();
    await land();
    expect(document.activeElement).toBe(screen.getByLabelText('Other'));
  });

  it('never takes focus from a field that claims it as the read lands', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Probe next />, { api: stub() });
    await pressRetry(user);
    await land();
    expect(document.activeElement).toBe(screen.getByLabelText('Next'));
  });

  it('never takes focus when it was nowhere near the line', async () => {
    renderWithProviders(<Probe />, { api: stub() });
    expect(document.activeElement).toBe(document.body);
    await land();
    expect(document.activeElement).toBe(document.body);
  });

  it('a card that goes with its error line: focus goes to the section’s content', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Probe whole />, { api: stub() });
    await pressRetry(user);
    await land();
    expect(document.activeElement).toBe(content('data'));
  });
});
