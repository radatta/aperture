import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ApiClient, Settings } from '@aperture/shared';
import { ApiContext } from '../api-context';
import { qk } from '../queryKeys';
import { createStubClient } from '../stubClient';
import { realWait } from '../../test/realWait';
import { useSettingChoices } from '../../pages/Settings/useSettingChoices';
import { useDisconnectGoogleAccount } from './useCalendar';
import { useSettings, useUpdateSettings } from './useSettings';

const stub = () => createStubClient({ seed: true, storageKey: `settings-hook-${Math.random()}` });

function hook<T>(api: ApiClient, use: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiContext value={api}>{children}</ApiContext>
    </QueryClientProvider>
  );
  return { client, ...renderHook(use, { wrapper }) };
}

describe('useUpdateSettings', () => {
  it('offline, a settings save fails at once', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('Load failed'));
    const { result } = hook(api, useUpdateSettings);
    onlineManager.setOnline(false);
    try {
      act(() => result.current.mutate({ pomodoroBreakMin: 9 }));
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  // The server reads the settings row and puts it back whole: two saves at once can undo each other.
  it('every settings save goes through one queue', async () => {
    const api = stub();
    const settings: Settings = await api.getSettings();
    const real = api.updateSettings.bind(api);
    const sent: object[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    api.updateSettings = async (patch) => {
      sent.push(patch);
      if (sent.length === 1) await held;
      return real(patch);
    };
    const { result } = hook(api, () => ({
      stored: useSettings().data,
      preferences: useUpdateSettings(),
      notifications: useSettingChoices(settings),
    }));
    await waitFor(() => expect(result.current.stored).toBeTruthy());
    act(() => result.current.preferences.mutate({ pomodoroBreakMin: 9 }));
    await waitFor(() => expect(sent).toHaveLength(1));
    act(() => result.current.notifications.choose('nudgeMorning', false));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(sent).toHaveLength(1); // the second waits for the first
    act(() => release());
    await waitFor(() =>
      expect(result.current.stored).toMatchObject({ pomodoroBreakMin: 9, nudgeMorning: false }),
    );
    expect(sent).toHaveLength(2);
  });

  // Disconnect puts the settings row back whole too, and takes the account's calendars out of it.
  it('Disconnect whose fresh read fails still takes the account out of the row the next tick works from', async () => {
    const api = stub();
    const read = api.getSettings.bind(api);
    const gone = (await read()).calendarShapeRefs[0]!.accountSub;
    const { result } = hook(api, () => ({
      stored: useSettings().data,
      tick: useUpdateSettings(),
      disconnect: useDisconnectGoogleAccount(),
    }));
    await waitFor(() => expect(result.current.stored).toBeTruthy());
    api.getSettings = () => Promise.reject(new Error('503'));
    await act(() => result.current.disconnect.mutateAsync(gone));
    const other = { accountSub: 'other', calendarId: 'c', summary: 'Other' };
    await act(() =>
      result.current.tick.mutateAsync((now) => ({
        calendarShapeRefs: [...now.calendarShapeRefs, other as (typeof now.calendarShapeRefs)[0]],
      })),
    );
    const left = (await read()).calendarShapeRefs.map((r) => r.accountSub);
    expect(left).not.toContain(gone);
    expect(left).toContain('other');
  });

  it('Disconnect waits its turn, and a calendar ticked meanwhile doesn’t bring the removed account’s calendars back', async () => {
    const api = stub();
    const save = api.updateSettings.bind(api);
    const read = api.getSettings.bind(api);
    const before = await read();
    const gone = before.calendarShapeRefs[0]!.accountSub;
    const disconnect = vi.spyOn(api, 'disconnectGoogleAccount');
    const { result } = hook(api, () => ({
      stored: useSettings().data,
      update: useUpdateSettings(),
      tick: useUpdateSettings(),
      disconnect: useDisconnectGoogleAccount(),
    }));
    await waitFor(() => expect(result.current.stored).toBeTruthy());

    let release!: () => void;
    let held = new Promise<void>((r) => (release = r));
    api.updateSettings = (patch) => held.then(() => save(patch));
    act(() => result.current.update.mutate({ pomodoroBreakMin: 9 }));
    act(() => result.current.disconnect.mutate(gone));
    await realWait(30);
    expect(disconnect).not.toHaveBeenCalled();

    act(() => release());
    held = new Promise<void>((r) => (release = r));
    api.updateSettings = save;
    api.getSettings = () => held.then(read);
    await waitFor(() => expect(disconnect).toHaveBeenCalledTimes(1));
    const other = { accountSub: 'other', calendarId: 'c', summary: 'Other' };
    act(() =>
      result.current.tick.mutate((now) => ({
        calendarShapeRefs: [...now.calendarShapeRefs, other as (typeof now.calendarShapeRefs)[0]],
      })),
    );
    await realWait(30);
    act(() => release());
    await waitFor(() => expect(result.current.tick.isSuccess).toBe(true));
    const after = await read();
    expect(after.pomodoroBreakMin).toBe(9);
    expect(after.calendarShapeRefs.map((r) => r.accountSub)).not.toContain(gone);
    expect(after.calendarShapeRefs.map((r) => r.accountSub)).toContain('other');
  });

  it('a function-form save that changes the budget re-reads the finance overview', async () => {
    const { client, result } = hook(stub(), useUpdateSettings);
    const stale = () => client.getQueryState(qk.finance())?.isInvalidated;
    client.setQueryData(qk.finance(), {});
    await act(() => result.current.mutateAsync(() => ({ pomodoroBreakMin: 9 })));
    expect(stale()).toBe(false);
    await act(() => result.current.mutateAsync(() => ({ financeBudgetCents: 4200 })));
    expect(stale()).toBe(true);
  });
});
