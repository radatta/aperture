import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { PUSH_NO_DEVICE_ERROR, PUSH_UNCONFIGURED_ERROR } from '@aperture/shared';
import type { PushStatus } from '@aperture/shared';
import { qk } from '../../data/queryKeys';
import { createStubClient } from '../../data/stubClient';
import { renderWithProviders } from '../../test/utils';
import { openAllSettingsSections } from '../../test/settingsSections';
import {
  deviceIdHere,
  PUSH_INSTALL_COPY,
  PUSH_UNSUPPORTED_COPY,
  rememberHere,
  removedElsewhereHere,
} from '../../modules/push/browserPush';
import {
  NotificationsSection,
  REMOVED_ELSEWHERE_COPY,
  REMOVED_ELSEWHERE_DENIED_COPY,
  REMOVED_ELSEWHERE_INSTALL_COPY,
  REMOVED_ELSEWHERE_UNSUPPORTED_COPY,
} from './NotificationsSection';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';

const stub = () => createStubClient({ seed: false, storageKey: `notif-${Math.random()}` });
const sub = (endpoint = 'https://web.push.apple.com/QGdev') => ({
  endpoint,
  keys: { p256dh: 'pk', auth: 'au' },
  label: 'iPhone · Safari',
});
const toggle = (name: RegExp) => screen.findByRole<HTMLInputElement>('checkbox', { name });
const ua = (s: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(s);

// A Safari-shaped browser: Notification + window.pushManager; the prompt answers `ask`.
function safari(opts: { permission?: NotificationPermission; ask?: NotificationPermission } = {}) {
  const requestPermission = vi.fn(async () => opts.ask ?? 'granted');
  vi.stubGlobal('Notification', { permission: opts.permission ?? 'default', requestPermission });
  const endpoint = 'https://web.push.apple.com/QGhere';
  const pm = {
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => ({
      endpoint,
      options: { applicationServerKey: null },
      toJSON: () => ({ endpoint, keys: { p256dh: 'pk', auth: 'au' } }),
      unsubscribe: vi.fn(async () => true),
    })),
  };
  Object.defineProperty(window, 'pushManager', { value: pm, configurable: true });
  return { requestPermission, pm };
}

beforeEach(() => openAllSettingsSections());
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { pushManager?: unknown }).pushManager;
});

describe('Settings › Notifications: the toggles', () => {
  it('all three start on, and each persists on its own', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const timed = await toggle(/^Timed deadlines$/);
    const day = await toggle(/^Day-only deadlines at 9am$/);
    const planned = await toggle(/^Planned tasks at 9am$/);
    expect([timed.checked, day.checked, planned.checked]).toEqual([true, true, true]);
    expect(timed.getAttribute('aria-describedby')).toBeTruthy();

    await user.click(planned);
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({
        remindTimed: true,
        remindDueDay: true,
        remindPlanned: false,
      }),
    );
    await waitFor(() => expect(planned.checked).toBe(false));
  });

  it('the two ritual nudges start on, and each persists on its own', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const morning = await toggle(/^Plan your day at 8:30am$/);
    const night = await toggle(/^Close the day at 9:30pm$/);
    expect([morning.checked, night.checked]).toEqual([true, true]);
    await user.click(night);
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeMorning: true, nudgeNight: false }),
    );
    await waitFor(() => expect(night.checked).toBe(false));
    expect(morning.checked).toBe(true);
  });

  it('a refused save says so and the toggle keeps the saved value', async () => {
    const api = stub();
    vi.spyOn(api, 'updateSettings').mockRejectedValueOnce(new Error('updateSettings failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const timed = await toggle(/^Timed deadlines$/);
    await user.click(timed);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t save that/);
    expect(timed.checked).toBe(true);
    expect((await api.getSettings()).remindTimed).toBe(true);
  });
});

describe('Settings › Notifications: the Nudges card', () => {
  const pick = (name: RegExp) => screen.findByRole<HTMLSelectElement>('combobox', { name });
  const FROM = /^Nudge hours from$/;
  const UNTIL = /^Nudge hours until$/;
  const GAP = /^Log gap$/;
  const TARGET = /^Flux sessions a day$/;
  const OUTSIDE = 'Outside your nudge hours, so it won’t go.';
  const card = async () => (await screen.findByText('Nudges:')).parentElement!;
  const header = () => screen.getByRole('button', { name: /^Notifications/ });
  const described = (box: HTMLElement) =>
    document.getElementById(box.getAttribute('aria-describedby')!)!.textContent;
  // updateSettings held open until the test answers each call, in the order they were sent.
  function heldSaves(api: ReturnType<typeof stub>) {
    const real = api.updateSettings.bind(api);
    const calls: { patch: unknown; ok: () => void; fail: (message: string) => void }[] = [];
    vi.spyOn(api, 'updateSettings').mockImplementation(
      (patch) =>
        new Promise((resolve, reject) =>
          calls.push({
            patch,
            ok: () => void real(patch).then(resolve, reject),
            fail: (message) => reject(new Error(message)),
          }),
        ),
    );
    return calls;
  }

  it('the Nudges card: the two day nudges, the hours, then the five nudges they bound, with their labels, the two pace choices, defaults shown', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const controls = [...(await card()).querySelectorAll<HTMLElement>('input, select')].map(
      (el) =>
        el.closest('label')!.firstElementChild!.textContent || el.closest('label')!.textContent,
    );
    expect(controls).toEqual([
      'Plan your day at 8:30am',
      'Close the day at 9:30pm',
      'Nudge hours from',
      'until',
      'Weigh in',
      'Time',
      'Log food',
      'Time',
      'Food left',
      'Time',
      'Log after a quiet stretch',
      'Log gap',
      'Flux toward a daily target',
      'Flux sessions a day',
    ]);
    for (const box of within(await card()).getAllByRole<HTMLInputElement>('checkbox'))
      expect(box.checked).toBe(true);
    expect((await pick(FROM)).selectedOptions[0]!.textContent).toBe('8am');
    expect((await pick(UNTIL)).selectedOptions[0]!.textContent).toBe('9pm');
    expect((await pick(GAP)).value).toBe('3');
    expect((await pick(TARGET)).value).toBe('2');
    for (const [name, shown] of [
      ['Weigh in', '8am'],
      ['Log food', '7pm'],
      ['Food left', '8:30pm'],
    ] as const)
      expect((await pick(new RegExp(`^${name} time$`))).selectedOptions[0]!.textContent).toBe(
        shown,
      );
    expect(screen.getByText(/never more than 6 of each a day.* up to 45 min/)).toBeTruthy();
    expect(screen.queryByText(OUTSIDE)).toBeNull();
    expect(screen.queryByText(/Your day starts at/)).toBeNull();
    // The three task reminders stay in their own card.
    const reminders = screen.getByText('Remind me about:').parentElement!;
    expect(within(reminders).getAllByRole('checkbox')).toHaveLength(3);
    await user.click(await toggle(/^Flux toward a daily target$/));
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeJournal: true, nudgeFlux: false }),
    );
  });

  it('hours that end before they start stay on screen unsaved with why and a Not saved flag; fixing the pair saves both', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const from = await pick(FROM);
    await user.selectOptions(from, '22');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Nudge hours must start before they end — not saved.',
    );
    expect(header().textContent).toContain('Not saved');
    expect(from.value).toBe('22');
    // The pace isn't held up by it.
    await user.selectOptions(await pick(GAP), '5');
    await waitFor(async () => expect((await api.getSettings()).nudgeJournalGapHours).toBe(5));
    expect(update.mock.calls).toEqual([[{ nudgeJournalGapHours: 5 }]]);
    expect(from.value).toBe('22');
    await user.selectOptions(await pick(UNTIL), '24');
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeStartHour: 22, nudgeEndHour: 24 }),
    );
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({ nudgeStartHour: 22, nudgeEndHour: 24 });
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await pick(UNTIL)).selectedOptions[0]!.textContent).toBe('midnight');
  });

  it('one hour put back leaves the other valid: that one saves, never left unsaved without a word', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.selectOptions(await pick(FROM), '22');
    await user.selectOptions(await pick(UNTIL), '20');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
    await user.selectOptions(await pick(FROM), '8');
    await waitFor(async () => expect((await api.getSettings()).nudgeEndHour).toBe(20));
    expect(update.mock.calls).toEqual([[{ nudgeEndHour: 20 }]]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('two quick choices save in order, each as its own key, and no select is disabled meanwhile', async () => {
    const api = stub();
    const realUpdate = api.updateSettings.bind(api);
    const calls = heldSaves(api);
    const user = userEvent.setup();
    const { client } = renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    const target = await pick(TARGET);
    await user.selectOptions(gap, '5');
    await user.selectOptions(target, '4');
    expect([gap.disabled, target.disabled]).toEqual([false, false]);
    // The second waits for the first's answer.
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.ok();
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.ok();
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({
        nudgeJournalGapHours: 5,
        nudgeFluxTarget: 4,
        nudgeStartHour: 8,
        nudgeEndHour: 21,
      }),
    );
    expect(calls.map((c) => c.patch)).toEqual([
      { nudgeJournalGapHours: 5 },
      { nudgeFluxTarget: 4 },
    ]);
    expect([gap.value, target.value]).toEqual(['5', '4']);
    // Once saved it's the server's again: a change made elsewhere shows.
    await act(() => realUpdate({ nudgeJournalGapHours: 7 }).then(() => undefined));
    await act(() => client.refetchQueries({ queryKey: qk.settings() }));
    await waitFor(() => expect(gap.value).toBe('7'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a choice put back while its save is on the way is saved back too', async () => {
    const api = stub();
    const calls = heldSaves(api);
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    await user.selectOptions(gap, '5');
    await user.selectOptions(gap, '3');
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.ok();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(gap.value).toBe('3'); // the first save's answer doesn't move it
    calls[1]!.ok();
    await waitFor(async () => expect((await api.getSettings()).nudgeJournalGapHours).toBe(3));
    expect(gap.value).toBe('3');
  });

  it('an hour changed again while its first save is on its way, to one that can’t be saved yet: kept with why, and it goes once the pair is fixed', async () => {
    const api = stub();
    const calls = heldSaves(api);
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const from = await pick(FROM);
    await user.selectOptions(from, '9');
    await user.selectOptions(from, '22');
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.ok();
    await waitFor(async () => expect((await api.getSettings()).nudgeStartHour).toBe(9));
    expect(from.value).toBe('22');
    expect(screen.getByRole('alert').textContent).toContain('must start before they end');
    await user.selectOptions(await pick(UNTIL), '23');
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.ok();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(calls[1]!.patch).toEqual({ nudgeStartHour: 22, nudgeEndHour: 23 });
    expect(from.value).toBe('22');
  });

  it('the same, with the pair fixed before that first save answers: both new hours go', async () => {
    const api = stub();
    const calls = heldSaves(api);
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.selectOptions(await pick(FROM), '9');
    await user.selectOptions(await pick(FROM), '22');
    await user.selectOptions(await pick(UNTIL), '23');
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.ok();
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.ok();
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeStartHour: 22, nudgeEndHour: 23 }),
    );
    expect((await pick(FROM)).value).toBe('22');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a toggle keeps the focus and takes a second tap while its save is on the way; both go, in order', async () => {
    const api = stub();
    const calls = heldSaves(api);
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const box = await toggle(/^Flux toward a daily target$/);
    await user.click(box);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(box.checked).toBe(false);
    expect(document.activeElement).toBe(box);
    await user.keyboard(' ');
    expect(box.checked).toBe(true);
    calls[0]!.ok();
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.ok();
    await waitFor(async () => expect((await api.getSettings()).nudgeFlux).toBe(true));
    expect(calls.map((c) => c.patch)).toEqual([{ nudgeFlux: false }, { nudgeFlux: true }]);
    expect(box.checked).toBe(true);
    expect(document.activeElement).toBe(box);
  });

  it('each error sits with its own control: a refused toggle goes back and one more tap saves it; a refused gap stays under Log gap; the hours’ stays with the hours', async () => {
    const api = stub();
    vi.spyOn(api, 'updateSettings')
      .mockRejectedValueOnce(new Error('updateSettings failed (503)'))
      .mockRejectedValueOnce(new Error('updateSettings failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const box = await toggle(/^Plan your day/);
    const alertBy = (el: HTMLElement) =>
      within(el.closest('label')!.parentElement!).findByRole('alert');
    await user.click(box);
    expect((await alertBy(box)).textContent).toBe('Couldn’t save that — try again.');
    expect(box.checked).toBe(true);
    const gap = await pick(GAP);
    await user.selectOptions(gap, '2');
    expect((await alertBy(gap)).textContent).toContain('503');
    const from = await pick(FROM);
    await user.selectOptions(from, '22');
    const hours = from.closest('label')!.parentElement!.parentElement!;
    expect((await within(hours).findByRole('alert')).textContent).toContain('must start before');
    expect(screen.getAllByRole('alert')).toHaveLength(3);
    await user.click(box);
    await waitFor(async () => expect((await api.getSettings()).nudgeMorning).toBe(false));
    expect(box.checked).toBe(false);
    expect(screen.getAllByRole('alert')).toHaveLength(2);
  });

  it('offline, a choice fails and says so, never held back looking saved', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('Load failed'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    onlineManager.setOnline(false);
    try {
      await user.selectOptions(gap, '5');
      expect((await screen.findByRole('alert')).textContent).toContain('Load failed');
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('a save that landed but whose answer was lost: the error goes once settings read back that choice', async () => {
    const api = stub();
    const real = api.updateSettings.bind(api);
    vi.spyOn(api, 'updateSettings').mockImplementationOnce(async (patch) => {
      await real(patch);
      throw new Error('Load failed');
    });
    const user = userEvent.setup();
    const { client } = renderWithProviders(<NotificationsSection />, { api });
    await user.selectOptions(await pick(GAP), '5');
    expect(await screen.findByRole('alert')).toBeTruthy();
    await act(() => client.refetchQueries({ queryKey: qk.settings() }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect((await pick(GAP)).value).toBe('5');
    // Settled, so a later change made elsewhere shows, with no old error back.
    await real({ nudgeJournalGapHours: 7 });
    await act(() => client.refetchQueries({ queryKey: qk.settings() }));
    expect((await pick(GAP)).value).toBe('7');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a settings read sent before a save that answers after it doesn’t put the old value back', async () => {
    const api = stub();
    const user = userEvent.setup();
    const { client } = renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    const old = await api.getSettings();
    let answer = () => {};
    vi.spyOn(api, 'getSettings').mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(old))),
    );
    act(() => void client.invalidateQueries({ queryKey: qk.settings() }));
    await user.selectOptions(gap, '5');
    await waitFor(async () => expect((await api.getSettings()).nudgeJournalGapHours).toBe(5));
    await act(async () => answer());
    expect(client.getQueryData(qk.settings())).toMatchObject({ nudgeJournalGapHours: 5 });
    expect(gap.value).toBe('5');
  });

  it('hours ending at 7pm: the Log food toggle says it is outside the nudge hours; inside, no note', async () => {
    const api = stub();
    await api.updateSettings({ nudgeEndHour: 19 });
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const food = await toggle(/^Log food$/);
    const protein = await toggle(/^Food left$/);
    expect(described(food)).toContain(OUTSIDE); // 7pm is the hours' end: not inside them
    expect(described(protein)).toContain(OUTSIDE);
    expect(described(await toggle(/^Log after a quiet stretch$/))).not.toContain(OUTSIDE);
    await user.selectOptions(await pick(UNTIL), '20');
    await waitFor(() => expect(described(food)).not.toContain(OUTSIDE));
    expect(described(protein)).toContain(OUTSIDE);
    // Switched off, it goes nowhere anyway: no note.
    await user.click(protein);
    expect(described(protein)).not.toContain(OUTSIDE);
    await user.click(protein);
    expect(described(protein)).toContain(OUTSIDE);
    await user.selectOptions(await pick(UNTIL), '21');
    await waitFor(() => expect(screen.queryByText(OUTSIDE)).toBeNull());
  });

  it('a Fuel time: half hours to pick, saved, its look-back in the hint, and a note once it is outside the hours', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const time = await pick(/^Log food time$/);
    const food = await toggle(/^Log food$/);
    expect(time.options).toHaveLength(48);
    expect(described(food)).toBe('When nothing is logged since 2pm.');
    await user.selectOptions(time, '18:30');
    await waitFor(async () => expect((await api.getSettings()).nudgeFuelLogTime).toBe('18:30'));
    expect(described(food)).toBe('When nothing is logged since 1:30pm.');
    await user.selectOptions(time, '22:00');
    expect(described(food)).toContain(OUTSIDE);
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({
        nudgeFuelLogTime: '22:00',
        nudgeFuelProteinTime: '20:30',
        nudgeFuelLog: true,
      }),
    );
  });

  it('a Fuel time off the half hour is shown as it is; a refused one stays on screen with why', async () => {
    const api = stub();
    await api.updateSettings({ nudgeFuelWeighInTime: '07:10' });
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const time = await pick(/^Weigh in time$/);
    expect(time.selectedOptions[0]!.textContent).toBe('7:10am');
    vi.spyOn(api, 'updateSettings').mockRejectedValueOnce(new Error('updateSettings failed (503)'));
    await user.selectOptions(time, '09:00');
    expect((await screen.findByRole('alert')).textContent).toContain('updateSettings failed (503)');
    expect(time.value).toBe('09:00');
    expect((await api.getSettings()).nudgeFuelWeighInTime).toBe('07:10');
  });

  it('a start before the day start says when nudges really begin', async () => {
    const api = stub();
    await api.updateSettings({ dayStartHour: 4, nudgeStartHour: 2 });
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    expect(await screen.findByText('Your day starts at 4am, so they begin then.')).toBeTruthy();
    await user.selectOptions(await pick(UNTIL), '4');
    expect(
      await screen.findByText(
        'Your day starts at 4am, after these hours end, so none of the five will go.',
      ),
    ).toBeTruthy();
    await user.selectOptions(await pick(UNTIL), '21');
    await user.selectOptions(await pick(FROM), '4');
    await waitFor(() => expect(screen.queryByText(/Your day starts at/)).toBeNull());
  });

  it('a refused save keeps the choice on screen with why and one Not saved flag; choosing the saved value again clears it', async () => {
    const api = stub();
    const update = vi
      .spyOn(api, 'updateSettings')
      .mockRejectedValueOnce(new Error('updateSettings failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    await user.selectOptions(gap, '2');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Couldn’t save that: updateSettings failed (503)',
    );
    expect(header().textContent).toContain('Not saved');
    expect(gap.value).toBe('2');
    expect((await api.getSettings()).nudgeJournalGapHours).toBe(3);
    await user.selectOptions(gap, '3');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(header().textContent).not.toContain('Not saved');
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('the first of two quick choices refused: it stays on screen with why and the Not saved flag, and the second is saved', async () => {
    const api = stub();
    const calls = heldSaves(api);
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(GAP);
    await user.selectOptions(gap, '5');
    await user.selectOptions(await pick(TARGET), '4');
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.fail('updateSettings failed (503)');
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.ok();
    await waitFor(async () => expect((await api.getSettings()).nudgeFluxTarget).toBe(4));
    expect((await screen.findByRole('alert')).textContent).toMatch(/updateSettings failed \(503\)/);
    expect(header().textContent).toContain('Not saved');
    expect(gap.value).toBe('5');
    expect((await api.getSettings()).nudgeJournalGapHours).toBe(3);
  });

  it('a value changed elsewhere shows once settings refetch, unless this one has an unsaved choice', async () => {
    const api = stub();
    const user = userEvent.setup();
    const { client } = renderWithProviders(<NotificationsSection />, { api });
    const from = await pick(FROM);
    await user.selectOptions(from, '22'); // refused: the saved hours end at 9pm
    await api.updateSettings({ nudgeJournalGapHours: 6, nudgeStartHour: 10, nudgeEndHour: 23 });
    await act(() => client.refetchQueries({ queryKey: qk.settings() }));
    await waitFor(async () => expect((await pick(GAP)).value).toBe('6'));
    expect((await pick(UNTIL)).value).toBe('23');
    expect(from.value).toBe('22');
    // 22 until 23 is a pair now, but nothing has saved it: still said.
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t save that');
  });
});

describe('Settings › Notifications: this device', () => {
  it('a browser without Web Push says so, offers no Enable, and Send test waits for a device', async () => {
    renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(PUSH_UNSUPPORTED_COPY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable on this device' })).toBeNull();
    expect(screen.getByText(/No devices yet/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send test' }).disabled).toBe(
      true,
    );
    expect(screen.getByText(`${PUSH_NO_DEVICE_ERROR}.`)).toBeTruthy();
  });

  it('plain Safari on iPhone is told to add Aperture to the Home Screen first', async () => {
    ua(IPHONE);
    renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(PUSH_INSTALL_COPY)).toBeTruthy();
  });

  it('denied permission on iPhone says where to turn it back on', async () => {
    ua(IPHONE);
    safari({ permission: 'denied' });
    renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(
      await screen.findByText(/re-enable in iOS Settings › Notifications › Aperture/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable on this device' })).toBeNull();
  });

  it('Enable asks inside the tap, subscribes, and lists this device', async () => {
    ua(IPHONE);
    const { requestPermission, pm } = safari();
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'Enable on this device' }));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('iPhone · Safari (this device)')).toBeTruthy();
    expect(screen.getByText('On for this device.')).toBeTruthy();
    expect(pm.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
    expect((await api.getPushStatus()).devices).toHaveLength(1);
  });

  it('a failed launch re-subscribe says so, and the closed header flags it', async () => {
    ua(IPHONE);
    safari({ permission: 'granted' });
    localStorage.setItem('aperture.push.syncError', 'push service down');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(
      await screen.findByText(
        /Couldn’t refresh this device’s subscription on launch: push service down/,
      ),
    ).toBeTruthy();
    const header = screen.getByRole('button', { name: /^Notifications/ });
    await user.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.textContent).toContain('Sync problem');
  });

  it('a refused prompt or a refused subscribe shows why, and nothing is listed', async () => {
    ua(IPHONE);
    safari({ ask: 'denied' });
    const api = stub();
    vi.spyOn(api, 'subscribePush').mockRejectedValueOnce(new Error('subscribePush failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const enable = await screen.findByRole('button', { name: 'Enable on this device' });
    await user.click(enable);
    expect(await screen.findByText(/iOS Settings › Notifications › Aperture/)).toBeTruthy();

    safari({ ask: 'granted' });
    await user.click(enable);
    expect(await screen.findByText('subscribePush failed (503)')).toBeTruthy();
    expect((await api.getPushStatus()).devices).toEqual([]);
  });
});

describe('Settings › Notifications: health and devices', () => {
  const at = (minAgo: number) => Date.now() - minAgo * 60_000;
  function withStatus(over: Partial<PushStatus>) {
    const api = stub();
    vi.spyOn(api, 'getPushStatus').mockResolvedValue({
      configured: true,
      vapidPublicKey: 'BAAA',
      devices: [],
      removedDeviceIds: [],
      poller: { lastRunAt: null, lastSentAt: null, lastError: null, lastErrorAt: null },
      ...over,
    });
    return api;
  }
  const health = async () =>
    (await screen.findByRole('group', { name: 'Reminder health' })).textContent;

  it('a stage with no key says reminders aren’t set up, with no device controls', async () => {
    renderWithProviders(<NotificationsSection />, {
      api: withStatus({ configured: false, vapidPublicKey: null }),
    });
    expect(await screen.findByText(PUSH_UNCONFIGURED_ERROR)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();
  });

  it('a failed status read says so with a Retry', async () => {
    const api = stub();
    vi.spyOn(api, 'getPushStatus').mockRejectedValue(new Error('getPushStatus failed (503)'));
    renderWithProviders(<NotificationsSection />, { api });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Couldn’t load reminder status/);
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('never ran reads neutral; a stale heartbeat reads paused; a fresh one reads on', async () => {
    const { unmount } = renderWithProviders(<NotificationsSection />, { api: withStatus({}) });
    expect(await health()).toMatch(/haven’t run yet/);
    unmount();

    const stale = renderWithProviders(<NotificationsSection />, {
      api: withStatus({
        poller: {
          lastRunAt: at(10),
          lastSentAt: null,
          lastError: 'push_guard_tripped',
          lastErrorAt: at(11),
        },
      }),
    });
    // Ten minutes back can be yesterday: then the time carries its date.
    expect(await health()).toMatch(
      /^Reminders paused since ([A-Z][a-z]{2} \d{1,2} )?\d{1,2}(:\d\d)?(am|pm)/,
    );
    expect(await health()).toMatch(/Last problem: push_guard_tripped/);
    stale.unmount();

    renderWithProviders(<NotificationsSection />, {
      api: withStatus({
        poller: { lastRunAt: at(2), lastSentAt: at(3), lastError: 'old', lastErrorAt: at(30) },
      }),
    });
    expect(await health()).toMatch(/^Reminders on · checked 2 min ago · last sent /);
    expect(await health()).not.toMatch(/Last problem/); // a send since superseded it
  });

  it("shows a device's last error, and Remove takes it off the list", async () => {
    const api = stub();
    const d = await api.subscribePush(sub());
    const status = await api.getPushStatus();
    const getStatus = vi.spyOn(api, 'getPushStatus');
    getStatus.mockResolvedValueOnce({
      ...status,
      devices: [{ ...d, lastError: '410 Gone', lastErrorAt: Date.now() }],
    });
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    expect(await screen.findByText(/^Last error: 410 Gone/)).toBeTruthy();
    expect(screen.getByText(/nothing sent yet/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Remove iPhone · Safari' }));
    expect(await screen.findByText(/No devices yet/)).toBeTruthy();
    expect((await api.getPushStatus()).devices).toEqual([]);
  });

  it('a refused Remove says so and keeps the row', async () => {
    const api = stub();
    await api.subscribePush(sub());
    vi.spyOn(api, 'unsubscribePush').mockRejectedValueOnce(
      new Error('unsubscribePush failed (503)'),
    );
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'Remove iPhone · Safari' }));
    expect(
      await screen.findByText(/Couldn’t remove it: unsubscribePush failed \(503\)/),
    ).toBeTruthy();
    expect(screen.getByText('iPhone · Safari')).toBeTruthy();
  });

  it('Send test queues and says so while the poller hasn’t sent it yet', async () => {
    const api = stub();
    await api.subscribePush(sub());
    vi.spyOn(api, 'sendTestPush').mockResolvedValueOnce(undefined); // a stage: the poller sends later
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    expect(await health()).toMatch(/haven’t run yet/);
    await user.click(screen.getByRole('button', { name: 'Send test' }));
    expect(await screen.findByText('Sending within a minute…')).toBeTruthy();
  });

  it('once a send lands after the tap, "Sending…" clears and the health line moves', async () => {
    const api = stub(); // the stub's Send test stamps the send at once
    await api.subscribePush(sub());
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await health();
    await user.click(screen.getByRole('button', { name: 'Send test' }));
    await waitFor(async () =>
      expect(await health()).toMatch(/^Reminders on · checked just now · last sent /),
    );
    expect(screen.getByText(/last sent/, { selector: 'li p' })).toBeTruthy();
    expect(screen.queryByText('Sending within a minute…')).toBeNull();
  });

  it('a failed refresh after a good read says so above the health line, with a Retry', async () => {
    const api = stub();
    await api.subscribePush(sub());
    const getStatus = vi.spyOn(api, 'getPushStatus');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const group = await screen.findByRole('group', { name: 'Reminder health' });
    getStatus.mockRejectedValue(new Error('getPushStatus failed (503)'));
    await user.click(screen.getByRole('button', { name: 'Send test' })); // its refresh is what fails
    const alert = await screen.findByText('Couldn’t refresh reminder status.');
    // Above the health line, and the last good read still shows.
    expect(alert.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Reminder health' })).toBeTruthy();
    getStatus.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Couldn’t refresh reminder status.')).toBeNull());
  });

  it('a refused Send test says why', async () => {
    const api = stub();
    await api.subscribePush(sub());
    vi.spyOn(api, 'sendTestPush').mockRejectedValueOnce(new Error('sendTestPush failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'Send test' }));
    expect(
      await screen.findByText(/Couldn’t send a test: sendTestPush failed \(503\)/),
    ).toBeTruthy();
  });
});

// The line must tell a page that couldn't read from a poller that stopped. Fake clock: minutes pass.
describe('Settings › Notifications: a read that got old', () => {
  const T0 = new Date(2026, 10, 4, 10, 39).getTime();
  const line = () => screen.getByRole('group', { name: 'Reminder health' }).textContent;
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const show = (v: 'visible' | 'hidden') => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(v);
    return act(
      async () => void document.dispatchEvent(new Event('visibilitychange', { bubbles: true })),
    );
  };
  // `lastRunAt` is what the server would answer now; a running poller's is always seconds old.
  async function open(lastRunAt: () => number) {
    vi.useFakeTimers({ now: T0 });
    const api = stub();
    const read = vi.spyOn(api, 'getPushStatus').mockImplementation(async () => ({
      configured: true,
      vapidPublicKey: 'BAAA',
      devices: [],
      removedDeviceIds: [],
      poller: { lastRunAt: lastRunAt(), lastSentAt: null, lastError: null, lastErrorAt: null },
    }));
    renderWithProviders(<NotificationsSection />, { api });
    await pass(1000);
    return read;
  }
  const running = () => Date.now() - 20_000;

  it('back after 10 minutes in the background: never "paused", and it reads again at once', async () => {
    const read = await open(running);
    expect(line()).toBe('Reminders on · checked just now');
    await show('hidden');
    await pass(10 * 60_000);
    const before = read.mock.calls.length;
    let land!: () => void;
    const answer = read.getMockImplementation()!;
    read.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (land = r));
      return answer();
    });
    await show('visible');
    expect(read.mock.calls.length).toBe(before + 1);
    expect(line()).toBe('Reminders were on at 10:39am · not checked since');
    await act(async () => land());
    await pass(0);
    expect(line()).toBe('Reminders on · checked just now');
  });

  it('reads failing for 6 minutes: says it couldn’t refresh, never "paused"', async () => {
    const read = await open(running);
    read.mockRejectedValue(new Error('getPushStatus failed (503)'));
    await pass(6 * 60_000);
    expect(screen.getByText('Couldn’t refresh reminder status.')).toBeTruthy();
    expect(line()).toBe('Reminders were on at 10:39am · not checked since');
  });

  it('a poller that really stopped reads paused, and still does once reads fail too', async () => {
    const read = await open(() => T0);
    await pass(4 * 60_000);
    expect(line()).toBe('Reminders on · checked 4 min ago');
    await pass(2 * 60_000);
    expect(line()).toBe('Reminders paused since 10:39am');
    read.mockRejectedValue(new Error('getPushStatus failed (503)'));
    await pass(6 * 60_000);
    expect(screen.getByText('Couldn’t refresh reminder status.')).toBeTruthy();
    expect(line()).toBe('Reminders paused since 10:39am');
  });
});

describe('Settings › Notifications: removed on another device', () => {
  it('a removal seen while Settings is open sticks here: the opt-in goes, and a note says why', async () => {
    ua(IPHONE);
    safari({ permission: 'granted' });
    const api = stub();
    const d = await api.subscribePush(sub());
    rememberHere(d, Date.now());
    await api.unsubscribePush(d.id); // from the Mac
    const upsert = vi.spyOn(api, 'subscribePush');
    renderWithProviders(<NotificationsSection />, { api });
    expect(await screen.findByText(REMOVED_ELSEWHERE_COPY)).toBeTruthy();
    expect(deviceIdHere()).toBeNull();
    expect(screen.getByRole('button', { name: 'Enable on this device' })).toBeTruthy();
    expect(upsert).not.toHaveBeenCalled();
    expect((await api.getPushStatus()).removedDeviceIds).toEqual([d.id]);
  });

  it('the note shows where this browser can’t take push too, worded for what it can do next', async () => {
    safari({ permission: 'denied' }); // headless Chromium reads denied
    localStorage.setItem('aperture.push.removedElsewhere', '1');
    const { unmount } = renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(REMOVED_ELSEWHERE_DENIED_COPY)).toBeTruthy();
    expect(screen.getByText(/Notifications are blocked for Aperture/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable on this device' })).toBeNull();
    unmount();

    vi.unstubAllGlobals();
    delete (window as { pushManager?: unknown }).pushManager;
    const plain = renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(REMOVED_ELSEWHERE_UNSUPPORTED_COPY)).toBeTruthy();
    plain.unmount();

    ua(IPHONE); // Safari, not from the Home Screen
    renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(REMOVED_ELSEWHERE_INSTALL_COPY)).toBeTruthy();
    expect(screen.queryByText(REMOVED_ELSEWHERE_COPY)).toBeNull();
  });

  it('the note survives a reload, Dismiss clears it for good', async () => {
    ua(IPHONE);
    safari();
    localStorage.setItem('aperture.push.removedElsewhere', '1');
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<NotificationsSection />, { api: stub() });
    expect(await screen.findByText(REMOVED_ELSEWHERE_COPY)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(REMOVED_ELSEWHERE_COPY)).toBeNull();
    unmount();
    renderWithProviders(<NotificationsSection />, { api: stub() });
    await screen.findByRole('button', { name: 'Enable on this device' });
    expect(screen.queryByText(REMOVED_ELSEWHERE_COPY)).toBeNull();
  });

  it('tapping Enable clears the note and revives the device under its id', async () => {
    ua(IPHONE);
    safari();
    const api = stub();
    const d = await api.subscribePush(sub('https://web.push.apple.com/QGhere'));
    await api.unsubscribePush(d.id);
    localStorage.setItem('aperture.push.removedElsewhere', '1');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await screen.findByText(REMOVED_ELSEWHERE_COPY);
    await user.click(screen.getByRole('button', { name: 'Enable on this device' }));
    expect(screen.queryByText(REMOVED_ELSEWHERE_COPY)).toBeNull();
    expect(await screen.findByText('iPhone · Safari (this device)')).toBeTruthy();
    expect(removedElsewhereHere()).toBe(false);
    const status = await api.getPushStatus();
    expect(status.devices.map((x) => x.id)).toEqual([d.id]);
    expect(status.removedDeviceIds).toEqual([]);
  });
});
