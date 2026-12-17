import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ApiClient, Day } from '@aperture/shared';
import { ApiContext } from '../api-context';
import { qk } from '../queryKeys';
import { createStubClient } from '../stubClient';
import { realWait } from '../../test/realWait';
import { useConnectGoogle, useDisconnectGoogleAccount } from './useCalendar';
import {
  useDeleteCategory,
  useSetCategoryArea,
  useSetCategoryWork,
  useUpsertCategory,
} from './useCategories';
import { useSetCapacity, useSetIntent, useSetReflection } from './useDay';
import { useUpdateSettings } from './useSettings';

const DAY = '2026-01-05';
afterEach(() => {
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
});

function hook<T>(api: ApiClient, use: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiContext value={api}>{children}</ApiContext>
    </QueryClientProvider>
  );
  return { client, ...renderHook(use, { wrapper }) };
}
const stub = () => createStubClient({ seed: false, storageKey: `writes-${Math.random()}` });

// TanStack's default holds a write while offline: it looks saved, and is lost if the app closes.
describe('offline, a write fails at once instead of being held', () => {
  type Write = { mutate: (v: never) => void; isError: boolean };
  const cases: [keyof ApiClient, () => Write, unknown][] = [
    ['upsertCategory', useUpsertCategory, { id: 'c', label: 'x' }],
    ['setCategoryWork', useSetCategoryWork, { id: 'c', isWork: true, backfillPast: false }],
    ['setCategoryArea', useSetCategoryArea, { id: 'c', area: null }],
    ['deleteCategory', useDeleteCategory, { id: 'c', reassignToId: null }],
    ['setDayCapacity', useSetCapacity, { day: DAY, capacityHours: 4 }],
    ['setDayIntent', useSetIntent, { day: DAY, intent: 'x' }],
    ['googleConnectUrl', useConnectGoogle, undefined],
    ['disconnectGoogleAccount', useDisconnectGoogleAccount, 'sub'],
  ];
  it.each(cases)('%s', async (method, use, input) => {
    const api = stub();
    const call = vi.fn(() => Promise.reject(new TypeError('Load failed')));
    Object.assign(api, { [method]: call });
    const { result } = hook(api, use);
    act(() => onlineManager.setOnline(false));
    act(() => result.current.mutate(input as never));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe('writes to one row take turns', () => {
  // The server reads the day's row and puts it back whole: two at once can undo each other.
  it('hours, intent and reflection: one at a time, even after one fails', async () => {
    const api = stub();
    const sent: string[] = [];
    const answer: ((ok: boolean) => void)[] = [];
    const held = (name: string) => () =>
      new Promise<Day>((resolve, reject) => {
        sent.push(name);
        answer.push((ok) => (ok ? resolve({ date: DAY } as Day) : reject(new Error('503'))));
      });
    Object.assign(api, {
      setDayCapacity: held('hours'),
      setDayIntent: held('intent'),
      setDayReflection: held('reflection'),
    });
    const { result } = hook(api, () => ({
      hours: useSetCapacity(),
      intent: useSetIntent(),
      reflection: useSetReflection(DAY),
    }));
    act(() => {
      result.current.hours.mutate({ day: DAY, capacityHours: 4 });
      result.current.intent.mutate({ day: DAY, intent: 'x' });
      result.current.reflection.mutate({ prompt: 'p', text: 't' });
    });
    await realWait(30);
    expect(sent).toEqual(['hours']);
    answer[0]!(false);
    await realWait(30);
    expect(sent).toEqual(['hours', 'intent']);
    answer[1]!(true);
    await realWait(30);
    expect(sent).toEqual(['hours', 'intent', 'reflection']);
    answer[2]!(true);
    await realWait(10);
  });

  it('a day read sent before the save doesn’t put the old hours back', async () => {
    const api = stub();
    const old = await api.getDay(DAY);
    const { client, result } = hook(api, useSetCapacity);
    client.setQueryData(qk.day(DAY), old);
    let late!: (d: Day) => void;
    const read = client
      .fetchQuery({ queryKey: qk.day(DAY), queryFn: () => new Promise<Day>((r) => (late = r)) })
      .catch(() => {}); // the save drops it
    await realWait(5);
    await act(() => result.current.mutateAsync({ day: DAY, capacityHours: 6 }));
    late(old);
    await read;
    await realWait(10);
    expect(client.getQueryData<Day>(qk.day(DAY))?.capacityHours).toBe(6);
  });

  // iOS may close a hidden app before it is opened again, and the waiting save with it.
  it('two settings saves both go out while the app is hidden', async () => {
    const api = stub();
    const { result } = hook(api, () => ({ a: useUpdateSettings(), b: useUpdateSettings() }));
    act(() => {
      result.current.a.mutate({ pomodoroBreakMin: 9 });
      result.current.b.mutate({ pomodoroWorkMin: 33 });
    });
    act(() => focusManager.setFocused(false));
    await realWait(50);
    expect(await api.getSettings()).toMatchObject({ pomodoroBreakMin: 9, pomodoroWorkMin: 33 });
  });
});
