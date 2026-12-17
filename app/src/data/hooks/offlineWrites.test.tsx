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
import { useRereadDay, useSetCapacity, useSetIntent, useSetReflection } from './useDay';
import { useRereadSettings, useUpdateSettings } from './useSettings';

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

  // Each case: a read of the row, a write to it, and one field of what came back.
  type Held = { read: () => Promise<unknown>; write: () => Promise<unknown> };
  const rows: [string, keyof ApiClient, () => Held][] = [
    [
      'a day row',
      'getDay',
      () => {
        const read = useRereadDay();
        const hours = useSetCapacity();
        return {
          read: () => read(DAY).then((d) => d.capacityHours),
          write: () => hours.mutateAsync({ day: DAY, capacityHours: 6 }),
        };
      },
    ],
    [
      'the settings row',
      'getSettings',
      () => {
        const read = useRereadSettings();
        const update = useUpdateSettings();
        return {
          read: () => read().then((s) => s.pomodoroBreakMin),
          write: () => update.mutateAsync({ pomodoroBreakMin: 6 }),
        };
      },
    ],
  ];
  // The stub's day write calls its own getDay: kept apart, or holding the read would hold the write too.
  const ownWrites = (api: ApiClient) => {
    const server = Object.create(api) as ApiClient;
    server.getDay = api.getDay.bind(api);
    api.setDayCapacity = api.setDayCapacity.bind(server);
  };
  const store = (api: ApiClient, method: string, n: number) =>
    method === 'getDay' ? api.setDayCapacity(DAY, n) : api.updateSettings({ pomodoroBreakMin: n });

  it.each(rows)(
    'a re-read takes its turn: a write made meanwhile waits, and its answer is the server’s (%s)',
    async (_row, method, use) => {
      const api = stub();
      ownWrites(api);
      await store(api, method, 4);
      const real = (api[method] as (day: string) => Promise<unknown>).bind(api);
      const before = await real(DAY);
      const { client, result } = hook(api, use);
      client.setQueryData(method === 'getDay' ? qk.day(DAY) : qk.settings(), before);
      await store(api, method, 12); // another device
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      Object.assign(api, { [method]: () => held.then(() => real(DAY)) });
      let answer: unknown;
      let written = false;
      act(() => {
        void result.current.read().then((n) => (answer = n));
        void result.current.write().then(() => (written = true));
      });
      await realWait(30);
      expect([answer, written]).toEqual([undefined, false]);
      act(() => release());
      await realWait(30);
      expect([answer, written]).toEqual([12, true]);
    },
  );

  it.each(rows)(
    'a re-read that fails lets the next write through (%s)',
    async (_row, method, use) => {
      const api = stub();
      ownWrites(api);
      Object.assign(api, { [method]: () => Promise.reject(new Error('503')) });
      const { result } = hook(api, use);
      await act(() => expect(result.current.read()).rejects.toThrow('503'));
      await act(() => expect(result.current.write()).resolves.toBeTruthy());
    },
  );

  it('two failed fields on one day both land after one reconnect, and the cache ends as the server’s row', async () => {
    const api = stub();
    const { client, result } = hook(api, () => ({
      read: useRereadDay(),
      hours: useSetCapacity(),
      intent: useSetIntent(),
    }));
    const { read, hours, intent } = result.current;
    await act(() =>
      Promise.all([
        read(DAY).then(() => hours.mutateAsync({ day: DAY, capacityHours: 6 })),
        read(DAY).then(() => intent.mutateAsync({ day: DAY, intent: 'ship it' })),
      ]),
    );
    const row = await api.getDay(DAY);
    expect(row).toMatchObject({ capacityHours: 6, intent: 'ship it' });
    expect(client.getQueryData(qk.day(DAY))).toEqual(row);
  });
});
