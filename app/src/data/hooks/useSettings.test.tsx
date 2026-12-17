import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ApiClient, Settings } from '@aperture/shared';
import { ApiContext } from '../api-context';
import { createStubClient } from '../stubClient';
import { useSettingChoices } from '../../pages/Settings/useSettingChoices';
import { useSettings, useUpdateSettings } from './useSettings';

const stub = () => createStubClient({ seed: true, storageKey: `settings-hook-${Math.random()}` });

function hook<T>(api: ApiClient, use: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiContext value={api}>{children}</ApiContext>
    </QueryClientProvider>
  );
  return renderHook(use, { wrapper });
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
});
