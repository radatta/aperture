import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiClient, PomodoroSession } from '@aperture/shared';
import { renderApp, renderWithProviders, timersAdopted } from '../../test/utils';
import { usePomodoro, type RunningTimer } from './pomodoro-context';
import { ApiError, retryQuery } from '../../data/retry';
import { createStubClient } from '../../data/stubClient';

beforeEach(() => globalThis.localStorage?.clear());
afterEach(() => vi.useRealTimers());

const stub = () => createStubClient({ seed: true, storageKey: `pomo-${Math.random()}` });
const boom = (method: string) => () => Promise.reject(new Error(`${method} failed (503)`));

async function startFocus(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTitle('Start a 25-minute focus block'));
  await screen.findByRole('button', { name: 'Pause' });
}

function recordStops(api: ApiClient) {
  const calls: string[] = [];
  const resume = api.resumeSession.bind(api);
  const stopS = api.stopSession.bind(api);
  api.resumeSession = (id) => (calls.push('resume'), resume(id));
  api.stopSession = (id, st, opts) => (
    calls.push(opts?.capMin === undefined ? 'stop' : `stop:${opts.capMin}`),
    stopS(id, st, opts)
  );
  return calls;
}

describe('PomodoroProvider: failed calls never look like success', () => {
  it('a failed adopt-load shows an error row, never an empty dock', async () => {
    const api = stub();
    api.listRunningSessions = boom('listRunningSessions');
    renderApp({ api, path: '/settings' });
    await screen.findByText('Couldn’t check for running timers.');
    expect(screen.getByTitle('Start a 25-minute focus block')).toBeTruthy(); // starting is still safe
  });

  it('Retry on the adopt row re-reads running sessions', async () => {
    const user = userEvent.setup();
    const api = stub();
    const real = api.listRunningSessions.bind(api);
    let fail = true;
    api.listRunningSessions = () => (fail ? boom('listRunningSessions')() : real());
    renderApp({ api, path: '/settings' });
    await screen.findByText('Couldn’t check for running timers.');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(screen.queryByText('Couldn’t check for running timers.')).toBeNull(),
    );
  });

  it('a failed stop keeps the timer and says so', async () => {
    const user = userEvent.setup();
    const api = stub();
    api.stopSession = boom('stopSession');
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText('Couldn’t stop — try again.');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
  });

  it('a stop whose response was lost settles on the retry: the server had stopped it', async () => {
    const user = userEvent.setup();
    const api = stub();
    const stopS = api.stopSession.bind(api);
    // The first stop lands server-side but its response never arrives; the retry finds no running row.
    api.stopSession = (id, st) =>
      stopS(id, st).then(() => Promise.reject(new Error('Failed to fetch')));
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText('Couldn’t stop — try again.');
    api.stopSession = stopS;
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByTitle('Start a 25-minute focus block'); // the row is gone — settled, not an error
    expect(screen.queryByText('Couldn’t stop — try again.')).toBeNull();
    expect(await api.listRunningSessions()).toEqual([]);
  });

  it('a session another device already stopped is settled on Stop, never "Couldn’t stop"', async () => {
    const user = userEvent.setup();
    const api = stub();
    api.stopSession = (id) => Promise.reject(new Error(`Not found: ${id}`));
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByTitle('Start a 25-minute focus block');
    expect(screen.queryByText('Couldn’t stop — try again.')).toBeNull();
  });

  it('a failed pause still pauses locally', async () => {
    const user = userEvent.setup();
    const api = stub();
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    api.heartbeatSession = boom('heartbeatSession');
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await screen.findByRole('button', { name: 'Resume' });
    await screen.findByText('not syncing');
  });

  it('a failed resume stays paused and says so', async () => {
    const user = userEvent.setup();
    const api = stub();
    api.resumeSession = boom('resumeSession');
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    await screen.findByText('Couldn’t resume — try again.');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });

  it('two failed heartbeats mark the timer not syncing; a good one clears it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api = stub();
    const real = api.heartbeatSession.bind(api);
    renderApp({ api, path: '/settings' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    await startFocus(user);
    let fail = true;
    api.heartbeatSession = (id) => (fail ? boom('heartbeatSession')() : real(id));
    await act(async () => void vi.advanceTimersByTime(15_000));
    expect(screen.queryByText('not syncing')).toBeNull(); // one miss is a blip
    await act(async () => void vi.advanceTimersByTime(15_000));
    await screen.findByText('not syncing');
    fail = false;
    await act(async () => void vi.advanceTimersByTime(15_000));
    await waitFor(() => expect(screen.queryByText('not syncing')).toBeNull());
  });

  it('Again on a done block credits only what was left to its target and restarts the clock; the new block beats', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    // Adopted on Done: past its 25 minutes, last beat 30 s ago; nothing beats while it sits there.
    api.listRunningSessions = async () => [
      { ...s0, activeMinutes: 24.75, lastHeartbeatAt: Date.now() - 30_000 },
    ];
    const calls: string[] = [];
    const extend = api.extendSession.bind(api);
    const beat = api.heartbeatSession.bind(api);
    api.extendSession = (id, opts) => (calls.push(`extend:${opts?.capMin}`), extend(id, opts));
    api.heartbeatSession = (id) => (calls.push('beat'), beat(id));
    renderApp({ api, path: '/settings' });
    await screen.findByText('Done');
    await act(async () => void vi.advanceTimersByTime(15_000));
    expect(calls).toEqual([]); // on Done the wait is never beaten
    await user.click(screen.getByRole('button', { name: 'Again' }));
    await waitFor(() => expect(calls).toEqual(['extend:0.25'])); // what was left, never the wait
    await act(async () => void vi.advanceTimersByTime(15_000));
    await waitFor(() => expect(calls).toEqual(['extend:0.25', 'beat'])); // the new block counts
  });

  it('a failed Again stays on Done and says so; a double tap and a retry each give one block', async () => {
    const user = userEvent.setup();
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    api.listRunningSessions = async () => [
      { ...s0, activeMinutes: 25, lastHeartbeatAt: Date.now() - 30_000 },
    ];
    const real = api.extendSession.bind(api);
    api.extendSession = boom('extendSession');
    renderApp({ api, path: '/settings' });
    await screen.findByText('Done');
    await user.click(screen.getByRole('button', { name: 'Again' }));
    await screen.findByText('Couldn’t extend — try again.');
    expect(screen.getByText('Done')).toBeTruthy();

    let calls = 0;
    let answer = () => {};
    api.extendSession = async (id, opts) => {
      calls += 1;
      await new Promise<void>((r) => (answer = r));
      return real(id, opts);
    };
    const again = screen.getByRole('button', { name: 'Again' });
    await user.click(again);
    await user.click(again); // the second tap, before the answer
    expect(calls).toBe(1);
    answer();
    await screen.findByRole('button', { name: 'Pause' });
  });

  it('until the settings load a timer past the default target is not Done: it beats, its count is not held, and its stop is uncapped', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    api.getSettings = () => new Promise(() => {}); // a 50-minute block, for all this page knows
    api.listRunningSessions = async () => [
      { ...s0, activeMinutes: 30, lastHeartbeatAt: Date.now() - 10_000 },
    ];
    let beats = 0;
    const beat = api.heartbeatSession.bind(api);
    api.heartbeatSession = (id) => (beats++, beat(id));
    const calls = recordStops(api);
    let seen: RunningTimer | undefined;
    let stop: ((id: string) => unknown) | undefined;
    function Probe() {
      const p = usePomodoro();
      seen = p.timers[0];
      stop = p.stop;
      return null;
    }
    renderWithProviders(<Probe />, { api });
    await waitFor(() => expect(seen).toBeTruthy());
    expect(seen?.done).toBe(false);
    expect(seen!.activeSec).toBeGreaterThan(30 * 60); // live, past the default target
    await act(async () => void vi.advanceTimersByTime(15_000));
    await waitFor(() => expect(beats).toBeGreaterThan(0));
    await act(async () => void stop!(s0.id));
    await waitFor(() => expect(calls).toEqual(['stop']));
  });

  it('until the settings load the row shows no clock, never a countdown on the default target', async () => {
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    api.getSettings = () => new Promise(() => {});
    api.listRunningSessions = async () => [
      { ...s0, activeMinutes: 30, lastHeartbeatAt: Date.now() },
    ];
    renderApp({ api, path: '/tasks' });
    await screen.findByText('–:––');
  });

  it('a timer given another block stays on it across a reload: the target comes from the row', async () => {
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    api.listRunningSessions = async () => [
      { ...s0, blocks: 2, activeMinutes: 25, lastHeartbeatAt: Date.now() },
    ];
    renderApp({ api, path: '/settings' });
    await screen.findByRole('button', { name: 'Pause' }); // running on its second block, not on Done
    expect(screen.queryByText('Done')).toBeNull();
  });

  it('a failed keep keeps the stale prompt and says so', async () => {
    const user = userEvent.setup();
    const api: ApiClient = stub();
    const old: PomodoroSession = {
      ...(await api.startSession({
        taskId: null,
        categoryId: null,
        kind: 'work',
        label: 'Old',
        day: '2026-01-01',
      })),
    };
    old.lastHeartbeatAt = Date.now() - 10 * 60_000;
    api.listRunningSessions = async () => [old];
    api.resolveStaleSession = boom('resolveStaleSession');
    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByRole('button', { name: 'Keep' }));
    await screen.findByText('Couldn’t save — try again.');
    expect(screen.getByText(/was left running/)).toBeTruthy();
  });

  it('a failed start says so', async () => {
    const user = userEvent.setup();
    const api = stub();
    api.startSession = boom('startSession');
    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByTitle('Start a 25-minute focus block'));
    await screen.findByText('Couldn’t start the timer — try again.');
  });

  // A caller that waits on startFocus (the night row's restart after a failed unplan) gets an answer.
  function Probe() {
    const { startFocus, startError } = usePomodoro();
    const [answer, setAnswer] = useState('');
    return (
      <>
        <button
          onClick={() => void startFocus().then((ok) => setAnswer(ok ? 'started' : 'refused'))}
        >
          go
        </button>
        <output>{answer}</output>
        {startError && <p>{startError}</p>}
      </>
    );
  }

  it('startFocus resolves true once the server started the timer', async () => {
    const user = userEvent.setup();
    const api = stub();
    renderWithProviders(<Probe />, { api });
    await user.click(screen.getByRole('button', { name: 'go' }));
    await screen.findByText('started');
    expect(await api.listRunningSessions()).toHaveLength(1);
  });

  it('startFocus resolves false and sets startError when the server refuses', async () => {
    const user = userEvent.setup();
    const api = stub();
    api.startSession = boom('startSession');
    renderWithProviders(<Probe />, { api });
    await user.click(screen.getByRole('button', { name: 'go' }));
    await screen.findByText('refused');
    expect(screen.getByText('Couldn’t start the timer — try again.')).toBeTruthy();
  });

  // The calls a stop makes, with the cap it sent: 'stop' uncapped, 'stop:0' for a paused timer, and so on.
  it('stopping a paused timer sends capMin 0 and no resume first, so the pause is never credited', async () => {
    const user = userEvent.setup();
    const api = stub();
    const calls = recordStops(api);
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    await screen.findByTitle('Start a 25-minute focus block');
    expect(calls).toEqual(['stop:0']);
  });

  it('a running timer stops uncapped', async () => {
    const user = userEvent.setup();
    const api = stub();
    const calls = recordStops(api);
    renderApp({ api, path: '/settings' });
    await startFocus(user);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByTitle('Start a 25-minute focus block');
    expect(calls).toEqual(['stop']);
  });

  it('a block that reached done mid-stretch stops capped at what was left to its target', async () => {
    const user = userEvent.setup();
    const api: ApiClient = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    // 24.5 minutes counted, last beat a minute ago (fresh, not stale): past its 25, and the half minute
    // before that is real work.
    api.listRunningSessions = async () => [
      { ...s0, activeMinutes: 24.5, lastHeartbeatAt: Date.now() - 60_000 },
    ];
    const calls = recordStops(api);
    renderApp({ api, path: '/settings' });
    await screen.findByText('Done');
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(calls).toEqual(['stop:0.5']));
  });

  it('stopping a finished block never resets its clock — one that ended behind a locked phone keeps its last stretch, and the wait is capped out', async () => {
    const user = userEvent.setup();
    const api = stub();
    const s0 = await api.startSession({
      taskId: null,
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    // Adopted already past its 25 minutes, last beat 30 s ago (fresh, not stale).
    const done: PomodoroSession = {
      ...s0,
      activeMinutes: 25.5,
      lastHeartbeatAt: Date.now() - 30_000,
    };
    api.listRunningSessions = async () => [done];
    const calls = recordStops(api);
    renderApp({ api, path: '/settings' });
    await screen.findByText('Done');
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(calls).toEqual(['stop:0'])); // nothing left to its target; no reset
  });
});

// Backlog, Done and Split stop a task's focus through this: it asks the server at the press, so a timer this page
// never heard of stops too.
describe('stopWork', () => {
  async function mounted(rows: (s: PomodoroSession) => PomodoroSession[], first = rows) {
    const api = stub();
    const s0 = await api.startSession({
      taskId: 'task-1',
      categoryId: null,
      kind: 'work',
      label: null,
      day: '2026-01-01',
    });
    const read = vi.fn(async () => rows(s0));
    api.listRunningSessions = async () => first(s0);
    const calls = recordStops(api);
    const ctx: { current: ReturnType<typeof usePomodoro> | null } = { current: null };
    function Probe() {
      ctx.current = usePomodoro();
      return null;
    }
    const { client } = renderWithProviders(<Probe />, { api });
    await timersAdopted();
    api.listRunningSessions = read;
    return { api, calls, s0, client, pomo: () => ctx.current! };
  }
  const aged = (s: PomodoroSession, min: number, activeMinutes = s.activeMinutes) => ({
    ...s,
    activeMinutes,
    lastHeartbeatAt: Date.now() - min * 60_000,
  });

  it('stopWork stops a long-paused timer with nothing added', async () => {
    // Adopted fresh, then paused: it stops beating, and ten minutes on the server's row looks stale.
    const m = await mounted(
      (s) => [aged(s, 10)],
      (s) => [s],
    );
    m.api.heartbeatSession = async () => aged(m.s0, 10);
    await act(async () => m.pomo().pause(m.s0.id));
    await act(async () => expect(await m.pomo().stopWork('task-1')).toBe(true));
    expect(m.calls).toEqual(['stop:0']);
    expect(m.pomo().timers).toEqual([]);
    expect(m.pomo().stale).toEqual([]);
  });

  it('stopWork stops a timer long on done, crediting only what was left to its target', async () => {
    const m = await mounted((s) => [aged(s, 0.5, 25.5)]);
    expect(m.pomo().timers[0]?.done).toBe(true);
    m.api.listRunningSessions = async () => [aged(m.s0, 10, 25.5)]; // ten minutes on, its row looks stale
    await act(async () => expect(await m.pomo().stopWork('task-1')).toBe(true));
    expect(m.calls).toEqual(['stop:0']);
    expect(m.pomo().stale).toEqual([]);
  });

  it('stopWork stops a fresh timer this page never adopted, with no more than is left to its target', async () => {
    const m = await mounted(
      (s) => [aged(s, 1, 24), { ...s, id: 'other', taskId: 'task-2' }],
      () => [],
    );
    await waitFor(() => expect(m.pomo().timers).toEqual([]));
    await act(async () => expect(await m.pomo().stopWork('task-1')).toBe(true));
    expect(m.calls).toEqual(['stop:1']); // 25-minute blocks; the other task's timer is left alone
  });

  it('stopWork leaves a stale session to its prompt', async () => {
    const m = await mounted(
      (s) => [aged(s, 10)],
      () => [],
    );
    await act(async () => expect(await m.pomo().stopWork('task-1')).toBe(false));
    expect(m.calls).toEqual([]);
    expect(m.pomo().stale.map((s) => s.id)).toEqual([m.s0.id]);
  });

  it('a 5xx on the stop’s read is retried, and the timer still stops', async () => {
    const m = await mounted((s) => [s]);
    m.client.setDefaultOptions({ queries: { retry: retryQuery, retryDelay: 1 } }); // the app's own rule
    const read = m.api.listRunningSessions;
    let reads = 0;
    m.api.listRunningSessions = () =>
      ++reads === 1 ? Promise.reject(new ApiError('503', 503)) : read();
    await act(async () => expect(await m.pomo().stopWork('task-1')).toBe(true));
    expect(reads).toBe(2);
    expect(m.calls).toHaveLength(1);
  });

  it('stopWork rejects when the check or the stop fails; a timer it couldn’t stop shows with the error', async () => {
    const m = await mounted(
      (s) => [s],
      () => [],
    );
    const read = m.api.listRunningSessions;
    m.api.listRunningSessions = boom('listRunningSessions');
    await act(() => expect(m.pomo().stopWork('task-1')).rejects.toThrow('503'));
    expect(m.calls).toEqual([]);

    m.api.listRunningSessions = read;
    m.api.stopSession = boom('stopSession');
    await act(() => expect(m.pomo().stopWork('task-1')).rejects.toThrow('503'));
    expect(m.pomo().timers.map((t) => [t.session.id, t.error])).toEqual([
      [m.s0.id, 'Couldn’t stop — try again.'],
    ]);
  });
});
