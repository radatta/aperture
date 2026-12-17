import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiClient } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderApp, timersAdopted } from '../../test/utils';

beforeEach(() => globalThis.localStorage?.clear());
afterEach(() => vi.restoreAllMocks());

const DAY = '2026-08-04';
const STOP_FAILED = 'Couldn’t stop its timer — try again.';

async function finish(api: ApiClient, id: string) {
  await api.setTaskActual(id, 20);
  await api.transitionTask(id, 'done');
}

// A parent with three parts: one finished, and two with a focus timer running for 7 minutes; plus another task's
// timer. The stub's clock sits 7 minutes back while the timers start; a beat at real time banks the gap.
async function family(place?: string) {
  let behindMs = 7 * 60_000;
  const api = createStubClient({
    seed: false,
    now: () => Date.now() - behindMs,
    storageKey: `finish-parent-${Math.random()}`,
  });
  if (place) await api.upsertPlace({ name: 'Market', slug: place });
  const parent = await api.createTask({ title: 'Pset', place });
  const parts = await api.createTasks(
    ['read', 'draft', 'polish'].map((title) => ({ title, parentId: parent.id, estimateMin: 30 })),
  );
  const [read, draft, polish] = [parts[0]!, parts[1]!, parts[2]!];
  const focus = async (taskId: string) => {
    await api.transitionTask(taskId, 'in_progress');
    return api.startSession({ taskId, categoryId: null, kind: 'work', day: DAY });
  };
  const essay = await api.createTask({ title: 'essay' });
  const timers = {
    draft: await focus(draft.id),
    polish: await focus(polish.id),
    essay: await focus(essay.id),
  };
  behindMs = 0;
  for (const s of Object.values(timers)) await api.heartbeatSession(s.id);
  await api.transitionTask(read.id, 'in_progress');
  await finish(api, read.id);
  return { api, parent, draft, polish, timers };
}

// Both timed parts leave play without their timers being stopped, as a drop or another device's Done does.
async function settled(place?: string) {
  const f = await family(place);
  await f.api.transitionTask(f.draft.id, 'cancelled');
  await finish(f.api, f.polish.id);
  return f;
}

const running = async (api: ApiClient) => (await api.listRunningSessions()).map((s) => s.id).sort();

const PLACES = [
  { name: 'the list', place: undefined, path: '/tasks?lens=backlog', editor: false },
  { name: 'the editor', place: undefined, path: '/tasks?lens=backlog', editor: true },
  { name: 'Places', place: 'market', path: '/tasks?lens=places', editor: false },
];

async function open(api: ApiClient, path: string, editor: boolean) {
  const user = userEvent.setup();
  renderApp({ api, path });
  await timersAdopted();
  if (!editor)
    return { user, press: () => user.click(screen.getByRole('button', { name: 'Mark done' })) };
  await user.click(await screen.findByRole('button', { name: 'Pset' }));
  const dialog = within(await screen.findByRole('dialog'));
  return { user, press: () => user.click(dialog.getByRole('button', { name: 'Mark done' })) };
}

describe('marking a parent done', () => {
  it.each(PLACES)('from $name stops its parts’ timers, each logged once', async (at) => {
    const { api, parent, draft, polish, timers } = await settled(at.place);
    const stop = vi.spyOn(api, 'stopSession');
    const { press } = await open(api, at.path, at.editor);
    await screen.findAllByRole('button', { name: 'Mark done' });
    await press();
    await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
    expect(await running(api)).toEqual([timers.essay.id]); // another task's runs on
    expect(stop.mock.calls.map((c) => c[0]).sort()).toEqual(
      [timers.draft.id, timers.polish.id].sort(),
    );
    const logged = (await api.listSessionsForDay(DAY)).filter((s) => s.status === 'completed');
    expect(logged.map((s) => [s.taskId, Math.floor(s.activeMinutes)]).sort()).toEqual(
      [
        [draft.id, 7],
        [polish.id, 7],
      ].sort(),
    );
  });

  it.each(PLACES)(
    'from $name: a stop that fails says so, and the parent stays open',
    async (at) => {
      const { api, parent, timers } = await settled(at.place);
      const stop = vi
        .spyOn(api, 'stopSession')
        .mockRejectedValue(new Error('stopSession failed (503)'));
      const { press } = await open(api, at.path, at.editor);
      await screen.findAllByRole('button', { name: 'Mark done' });
      const scroll = vi.fn<(this: Element) => void>();
      Element.prototype.scrollIntoView = scroll; // jsdom has none
      try {
        await press();
        expect(await screen.findByText(STOP_FAILED)).toBeTruthy();
        // On a long list the row tapped can be a screen below the line.
        await waitFor(() =>
          expect(scroll.mock.contexts.map((el) => el.textContent)).toContain(STOP_FAILED),
        );
      } finally {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
      expect((await api.getTask(parent.id))!.status).not.toBe('done');
      stop.mockRestore();
      await press(); // the same button tries again
      await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
      expect(await running(api)).toEqual([timers.essay.id]);
    },
  );

  it.each(PLACES)('from $name stops a part’s timer this page never loaded', async (at) => {
    const { api, parent, timers } = await settled(at.place);
    vi.spyOn(api, 'listRunningSessions').mockResolvedValueOnce([]); // the page's own read, before they started
    const { press } = await open(api, at.path, at.editor);
    await screen.findAllByRole('button', { name: 'Mark done' });
    await press();
    await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
    expect(await running(api)).toEqual([timers.essay.id]);
  });

  it('when only one of two timers stops, the next tap stops the other and logs each once', async () => {
    const { api, parent, draft, polish, timers } = await settled();
    const real = api.stopSession.bind(api);
    let failing = true;
    vi.spyOn(api, 'stopSession').mockImplementation((id, ...rest) =>
      failing && id === timers.polish.id
        ? Promise.reject(new Error('stopSession failed (503)'))
        : real(id, ...rest),
    );
    const { press } = await open(api, '/tasks?lens=backlog', false);
    await screen.findAllByRole('button', { name: 'Mark done' });
    await press();
    expect(await screen.findByText(STOP_FAILED)).toBeTruthy();
    expect((await api.getTask(parent.id))!.status).not.toBe('done');
    failing = false;
    await press();
    await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
    expect(await running(api)).toEqual([timers.essay.id]);
    const logged = (await api.listSessionsForDay(DAY)).filter((s) => s.status === 'completed');
    expect(logged.map((s) => s.taskId).sort()).toEqual([draft.id, polish.id].sort());
  });

  it('a part finished elsewhere that this page still shows as open has its timer stopped too', async () => {
    const { api, parent, draft, polish, timers } = await family();
    await finish(api, draft.id);
    const { press } = await open(api, '/tasks?lens=backlog', true);
    await finish(api, polish.id); // on another device: the open editor hasn't heard
    await press();
    await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
    await waitFor(async () => expect(await running(api)).toEqual([timers.essay.id]));
  });

  it('with the running timers unreadable it says so and finishes nothing; the next tap works', async () => {
    const { api, parent, timers } = await settled();
    const { press } = await open(api, '/tasks?lens=backlog', false);
    await screen.findAllByRole('button', { name: 'Mark done' });
    const read = vi
      .spyOn(api, 'listRunningSessions')
      .mockRejectedValue(new Error('listRunningSessions failed (503)'));
    await press();
    expect(await screen.findByText(STOP_FAILED)).toBeTruthy();
    expect((await api.getTask(parent.id))!.status).not.toBe('done');
    read.mockRestore();
    await press();
    await waitFor(async () => expect((await api.getTask(parent.id))!.status).toBe('done'));
    expect(await running(api)).toEqual([timers.essay.id]);
  });

  it('refused over an open part, it leaves that part’s timer running', async () => {
    const { api, parent, draft, timers } = await family();
    await finish(api, draft.id);
    const { press } = await open(api, '/tasks?lens=backlog', true);
    await press();
    expect(await screen.findByText(/polish isn’t finished/)).toBeTruthy();
    expect(await running(api)).toContain(timers.polish.id);
    expect((await api.getTask(parent.id))!.status).not.toBe('done');
  });
});
