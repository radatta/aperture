import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PUSH_NO_DEVICE_ERROR, PUSH_UNCONFIGURED_ERROR } from '@aperture/shared';
import type { PushStatus } from '@aperture/shared';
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
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn't save that/);
    expect(timed.checked).toBe(true);
    expect((await api.getSettings()).remindTimed).toBe(true);
  });
});

describe('Settings › Notifications: Log and Flux nudges', () => {
  const pick = (name: RegExp) => screen.findByRole<HTMLSelectElement>('combobox', { name });

  it('both start on, at 8am until 9pm, a 3 h gap and 2 Flux sessions; each toggle persists', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const log = await toggle(/^Log after a quiet stretch$/);
    const flux = await toggle(/^Flux toward a daily target$/);
    expect([log.checked, flux.checked]).toEqual([true, true]);
    expect((await pick(/^Nudge hours from$/)).selectedOptions[0]!.textContent).toBe('8am');
    expect((await pick(/^until$/)).selectedOptions[0]!.textContent).toBe('9pm');
    expect((await pick(/^Log gap$/)).value).toBe('3');
    expect((await pick(/^Flux sessions a day$/)).value).toBe('2');
    expect(screen.getByText(/Never more than 6 of each a day/)).toBeTruthy();
    await user.click(flux);
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeJournal: true, nudgeFlux: false }),
    );
  });

  it('a choice saves at once', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    await user.selectOptions(await pick(/^Log gap$/), '5');
    await user.selectOptions(await pick(/^Flux sessions a day$/), '4');
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({
        nudgeJournalGapHours: 5,
        nudgeFluxTarget: 4,
        nudgeStartHour: 8,
        nudgeEndHour: 21,
      }),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hours that don’t start first stay on screen, unsaved, with why — the other hour fixes both', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings');
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const from = await pick(/^Nudge hours from$/);
    await user.selectOptions(from, '22');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Nudge hours must start before they end — not saved.',
    );
    expect(from.value).toBe('22');
    expect(update).not.toHaveBeenCalled();
    expect((await api.getSettings()).nudgeStartHour).toBe(8);
    await user.selectOptions(await pick(/^until$/), '24');
    await waitFor(async () =>
      expect(await api.getSettings()).toMatchObject({ nudgeStartHour: 22, nudgeEndHour: 24 }),
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ nudgeStartHour: 22, nudgeEndHour: 24 });
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await pick(/^until$/)).selectedOptions[0]!.textContent).toBe('midnight');
  });

  it('a refused save says why and keeps the choice on screen', async () => {
    const api = stub();
    vi.spyOn(api, 'updateSettings').mockRejectedValueOnce(new Error('updateSettings failed (503)'));
    const user = userEvent.setup();
    renderWithProviders(<NotificationsSection />, { api });
    const gap = await pick(/^Log gap$/);
    await user.selectOptions(gap, '2');
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Couldn’t save that: updateSettings failed \(503\)/,
    );
    expect(gap.value).toBe('2');
    expect((await api.getSettings()).nudgeJournalGapHours).toBe(3);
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
