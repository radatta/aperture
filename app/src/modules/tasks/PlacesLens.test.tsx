import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager } from '@tanstack/react-query';
import { addDays, placeLensPath, todayKey } from '@aperture/shared';
import type { ApiClient } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderApp, timersAdopted } from '../../test/utils';

beforeEach(() => globalThis.localStorage?.clear());
afterEach(() => vi.restoreAllMocks());

let clock = 1_800_000_000_000;
async function errands() {
  clock = 1_800_000_000_000;
  const api = createStubClient({
    seed: false,
    now: () => (clock += 1000),
    storageKey: `places-lens-${Math.random()}`,
  });
  await api.upsertPlace({ name: 'Corner Shop', slug: 'corner' });
  await api.upsertPlace({ name: 'Market' });
  const cat = await api.upsertCategory({ label: 'Home', isWork: false });
  const milk = await api.createTask({
    title: 'milk',
    place: 'market',
    categoryId: cat.id,
    estimateMin: 5,
    notes: '2% only',
  });
  await api.createTask({ title: 'bread', place: 'corner' });
  await api.createTask({ title: 'eggs', place: 'market' });
  await api.createTask({ title: 'not an errand' });
  return { api, milk };
}

const groupTitles = (name: string) =>
  within(screen.getByRole('region', { name }))
    .getAllByRole('button', { name: /^Check off / })
    .map((b) => b.getAttribute('aria-label')!.replace('Check off ', ''));

describe('Places lens', () => {
  it('groups errands by place in the order they were added, each list oldest first', async () => {
    const { api } = await errands();
    renderApp({ api, path: '/tasks?lens=places' });
    await screen.findByRole('region', { name: 'Market' });
    const regions = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(regions).toEqual(['Corner Shop', 'Market']);
    expect(groupTitles('Market')).toEqual(['milk', 'eggs']);
    expect(groupTitles('Corner Shop')).toEqual(['bread']);
    expect(screen.queryByText('not an errand')).toBeNull(); // that one's in the Backlog
    expect(screen.getByRole('button', { name: 'Places · 3' })).toBeTruthy();
  });

  it('every open errand shows here: one due tomorrow on Week too, an undated one only here', async () => {
    const { api } = await errands();
    await api.createTask({ title: 'stamps', place: 'corner', dueDay: addDays(todayKey(4), 1) });
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await screen.findByRole('region', { name: 'Corner Shop' });
    expect(groupTitles('Corner Shop')).toEqual(['bread', 'stamps']);
    // The pill, each group's header and the Shortcut's digest count the same errands.
    const digest = (await api.listPlaceTasks('corner')).count;
    expect(digest).toBe(2);
    const header = within(screen.getByRole('region', { name: 'Corner Shop' })).getByRole('button', {
      name: /Corner Shop/,
    });
    expect(header.textContent).toMatch(new RegExp(`\\b${digest}\\b`));
    expect(screen.getByRole('button', { name: 'Places · 4' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /^Week/ }));
    expect(await screen.findByText('stamps')).toBeTruthy(); // dated: on Week as well
    expect(screen.getByTitle('On the Corner Shop list').textContent).toBe('@Corner Shop'); // its tag
    expect(screen.queryByText('bread')).toBeNull(); // undated: only on Places
    await user.click(screen.getByRole('button', { name: /^Backlog/ }));
    expect(await screen.findByText('not an errand')).toBeTruthy();
    expect(screen.queryByText('bread')).toBeNull(); // never the Backlog
    expect(screen.queryByText('stamps')).toBeNull();
  });

  it('an errand on today’s plan or started stays on Places too', async () => {
    const { api } = await errands();
    const stamps = await api.createTask({ title: 'stamps', place: 'corner' });
    const tape = await api.createTask({ title: 'tape', place: 'corner' });
    await api.upsertPlan({ taskId: stamps.id, day: todayKey(4), plannedMinutes: 10, order: 0 });
    await api.transitionTask(tape.id, 'in_progress');
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await screen.findByRole('region', { name: 'Corner Shop' });
    expect(groupTitles('Corner Shop')).toEqual(['bread', 'stamps', 'tape']);
    expect((await api.listPlaceTasks('corner')).count).toBe(3);
    expect(screen.getByRole('button', { name: 'Places · 5' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /^Today/ }));
    expect(await screen.findByText('stamps')).toBeTruthy();
    expect(screen.getByText('tape')).toBeTruthy();
    expect(screen.getAllByTitle('On the Corner Shop list')).toHaveLength(2); // tags kept on Today
  });

  it('check-offs are thumb-sized', async () => {
    const { api } = await errands();
    renderApp({ api, path: '/tasks?lens=places' });
    const check = await screen.findByRole('button', { name: 'Check off milk' });
    expect(check.className).toMatch(/\bh-11\b/); // 44px
    expect(check.className).toMatch(/\bw-11\b/);
  });

  it('one tap finishes an unstarted errand (started then done) and offers Add again', async () => {
    const { api, milk } = await errands();
    const transition = vi.spyOn(api, 'transitionTask');
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
    expect(await screen.findByText('Checked off “milk”.')).toBeTruthy();
    expect(transition.mock.calls.map((c) => c[1])).toEqual(['in_progress', 'done']);
    expect((await api.getTask(milk.id))!.status).toBe('done');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Check off milk' })).toBeNull(),
    );

    await user.click(screen.getByRole('button', { name: 'Add again' }));
    await waitFor(() => expect(groupTitles('Market')).toEqual(['eggs', 'milk']));
    const copy = (await api.listTasks()).find((t) => t.title === 'milk' && t.status === 'backlog');
    // A copy of the errand, not just its title: same list, category, estimate and notes.
    expect(copy).toMatchObject({
      place: 'market',
      categoryId: milk.categoryId,
      estimateMin: 5,
      notes: '2% only',
    });
    expect(screen.queryByText('Checked off “milk”.')).toBeNull();
  });

  it('a failed check-off says so and keeps the errand', async () => {
    const { api } = await errands();
    vi.spyOn(api, 'transitionTask').mockRejectedValueOnce(new Error('transitionTask failed (503)'));
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
    expect(await screen.findByText('Couldn’t check that off — try again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check off milk' })).toBeTruthy();
  });

  describe('an errand with its focus timer running', () => {
    // The stub's clock sits 7 minutes back while the timers start; a beat at real time banks the gap.
    async function timedErrand() {
      let behindMs = 7 * 60_000;
      const api = createStubClient({
        seed: false,
        now: () => Date.now() - behindMs,
        storageKey: `places-timer-${Math.random()}`,
      });
      await api.upsertPlace({ name: 'Market' });
      const focus = async (title: string, place?: string) => {
        const task = await api.createTask({ title, place });
        await api.transitionTask(task.id, 'in_progress');
        const input = { taskId: task.id, categoryId: null, kind: 'work' as const, day: DAY };
        return { task, session: await api.startSession(input) };
      };
      const milk = await focus('milk', 'market');
      const essay = await focus('essay');
      behindMs = 0;
      await api.heartbeatSession(milk.session.id);
      await api.heartbeatSession(essay.session.id);
      return { api, milk, essay };
    }
    const DAY = '2026-08-04';
    const running = async (api: ApiClient) => (await api.listRunningSessions()).map((s) => s.id);

    it('checking it off stops that timer and keeps its minutes; another task’s runs on', async () => {
      const { api, milk, essay } = await timedErrand();
      const user = userEvent.setup();
      renderApp({ api, path: '/tasks?lens=places' });
      await timersAdopted();
      await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
      expect(await screen.findByText('Checked off “milk”.')).toBeTruthy();
      expect(await running(api)).toEqual([essay.session.id]);
      const done = (await api.getTask(milk.task.id))!;
      expect(done.status).toBe('done');
      expect(Math.floor(done.actualAccruedMin)).toBe(7); // stopped before the finish, so they land on it
    });

    it('checking it off stops a timer this page never loaded', async () => {
      const { api, milk, essay } = await timedErrand();
      vi.spyOn(api, 'listRunningSessions').mockResolvedValueOnce([]); // the page's own read, before it started
      const user = userEvent.setup();
      renderApp({ api, path: '/tasks?lens=places' });
      await timersAdopted();
      await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
      expect(await screen.findByText('Checked off “milk”.')).toBeTruthy();
      expect(await running(api)).toEqual([essay.session.id]);
      expect(Math.floor((await api.getTask(milk.task.id))!.actualAccruedMin)).toBe(7);
    });

    it.each([
      ['a timer on this page', false],
      ['a timer this page never loaded', true],
    ])('%s that fails to stop: it says so and leaves both as they were', async (_, unseen) => {
      const { api, milk, essay } = await timedErrand();
      if (unseen) vi.spyOn(api, 'listRunningSessions').mockResolvedValueOnce([]); // the page's own read
      vi.spyOn(api, 'stopSession').mockRejectedValue(new Error('stopSession failed (503)'));
      const user = userEvent.setup();
      renderApp({ api, path: '/tasks?lens=places' });
      await timersAdopted();
      await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
      expect(await screen.findByText('Couldn’t stop its timer — try again.')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Check off milk' })).toBeTruthy();
      expect((await running(api)).sort()).toEqual([milk.session.id, essay.session.id].sort());
      expect((await api.getTask(milk.task.id))!.status).toBe('in_progress');
    });

    // No signal: every read drops, as fetch does offline. The words name a timer only when the page shows one.
    it.each([
      { shown: true, words: 'Couldn’t stop its timer — try again.' },
      { shown: false, words: 'Couldn’t check that off — try again.' },
    ])(
      'with no signal it fails at once (timer on the page: $shown); tapped again once it’s back, it works',
      async ({ shown, words }) => {
        const { api, milk, essay } = await timedErrand();
        if (!shown) await api.stopSession(milk.session.id, 'completed');
        const user = userEvent.setup();
        const { client } = renderApp({ api, path: '/tasks?lens=places' });
        client.setDefaultOptions({ queries: { retry: false, networkMode: 'always' } }); // as the app's own (queryClient.ts)
        await timersAdopted();
        const button = await screen.findByRole('button', { name: 'Check off milk' });
        const read = vi
          .spyOn(api, 'listRunningSessions')
          .mockRejectedValue(new TypeError('Load failed'));
        onlineManager.setOnline(false);
        try {
          await user.click(button);
          expect(await screen.findByText(words)).toBeTruthy();
          expect((await api.getTask(milk.task.id))!.status).toBe('in_progress');
        } finally {
          onlineManager.setOnline(true);
          read.mockRestore();
        }
        await user.click(screen.getByRole('button', { name: 'Check off milk' }));
        expect(await screen.findByText('Checked off “milk”.')).toBeTruthy();
        expect(screen.queryByText(words)).toBeNull();
        expect((await api.getTask(milk.task.id))!.status).toBe('done');
        expect(await running(api)).toEqual([essay.session.id]);
      },
    );
  });

  it('a failed Add again says so and keeps the offer', async () => {
    const { api } = await errands();
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await user.click(await screen.findByRole('button', { name: 'Check off milk' }));
    await screen.findByText('Checked off “milk”.');
    vi.spyOn(api, 'createTasks').mockRejectedValueOnce(new Error('createTasks failed (503)'));
    await user.click(screen.getByRole('button', { name: 'Add again' }));
    expect(await screen.findByText('Couldn’t add “milk” back — try again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add again' })).toBeTruthy();
  });

  it('the Shortcut’s link opens that store’s list and scrolls to it, even when collapsed', async () => {
    const { api } = await errands();
    localStorage.setItem('aperture.tasks.collapsed', JSON.stringify({ 'places:market': true }));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    renderApp({ api, path: placeLensPath('market') });
    await screen.findByRole('button', { name: 'Check off milk' });
    expect(scroll).toHaveBeenCalledTimes(1);
    expect((scroll.mock.contexts[0] as HTMLElement).getAttribute('aria-label')).toBe('Market');
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; // jsdom has none
  });

  it('scrolls to the linked list when the places load before the tasks', async () => {
    const { api } = await errands();
    const listTasks = api.listTasks.bind(api);
    let tasksLand = () => {};
    const held = new Promise<void>((r) => (tasksLand = r));
    vi.spyOn(api, 'listTasks').mockImplementation(() => held.then(() => listTasks()));
    const places = vi.spyOn(api, 'listPlaces');
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      renderApp({ api, path: placeLensPath('market') });
      await waitFor(() => expect(places).toHaveBeenCalled());
      await act(async () => void (await places.mock.results[0]!.value)); // drawn with the places, no tasks yet
      expect(screen.queryByRole('region', { name: 'Market' })).toBeNull();
      tasksLand();
      await screen.findByRole('button', { name: 'Check off milk' });
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect((scroll.mock.contexts[0] as HTMLElement).getAttribute('aria-label')).toBe('Market');
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; // jsdom has none
    }
  });

  it('a linked store with nothing on it still shows, saying so', async () => {
    const { api } = await errands();
    await api.upsertPlace({ name: 'Hardware' });
    renderApp({ api, path: placeLensPath('hardware') });
    const region = await screen.findByRole('region', { name: 'Hardware' });
    expect(within(region).getByText('Nothing on this list.')).toBeTruthy();
  });

  it('a link to a store that no longer exists says so', async () => {
    const { api } = await errands();
    renderApp({ api, path: placeLensPath('gone') });
    expect(await screen.findByText(/No place “gone” — it may have been renamed/)).toBeTruthy();
  });

  it('with no places it points to Settings; with places but no errands it shows how to add one', async () => {
    const empty = createStubClient({ seed: false, storageKey: `places-empty-${Math.random()}` });
    const { unmount } = renderApp({ api: empty, path: '/tasks?lens=places' });
    expect(await screen.findByText('No places yet.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Settings' }).getAttribute('href')).toBe(
      '/settings#places',
    );
    unmount();

    await empty.upsertPlace({ name: 'Corner Shop', slug: 'corner' });
    renderApp({ api: empty, path: '/tasks?lens=places' });
    expect(await screen.findByText('No errands.')).toBeTruthy();
    expect(screen.getByText(/“milk \| @corner”/)).toBeTruthy();
  });

  it('an errand’s parts are its rows, each a one-tap check — the counts are the digest’s items', async () => {
    const { api } = await errands();
    const party = await api.createTask({ title: 'party', place: 'corner' });
    await api.createTasks([
      { title: 'cups', parentId: party.id },
      { title: 'ice', parentId: party.id },
    ]);
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await screen.findByRole('button', { name: 'Check off cups' });
    // The parent gives way to its open parts, as the Shortcut's digest lists them.
    expect(groupTitles('Corner Shop')).toEqual(['bread', 'cups', 'ice']);
    expect(screen.queryByRole('button', { name: 'Check off party' })).toBeNull();
    expect((await api.listPlaceTasks('corner')).count).toBe(3);
    expect(screen.getByRole('button', { name: 'Places · 5' })).toBeTruthy();
    const header = within(screen.getByRole('region', { name: 'Corner Shop' })).getByRole('button', {
      name: /Corner Shop/,
    });
    expect(header.textContent).toMatch(/3/);
    expect(screen.getAllByText('part of party')).toHaveLength(2);
    const check = screen.getByRole('button', { name: 'Check off ice' });
    expect(check.className).toMatch(/\bh-11\b/);
    expect(screen.queryByRole('button', { name: /to today/ })).toBeNull(); // not the Add-to-today +

    await user.click(screen.getByRole('button', { name: 'Check off cups' }));
    await screen.findByText('Checked off “cups”.');
    await user.click(screen.getByRole('button', { name: 'Check off ice' }));
    await screen.findByText('Checked off “ice”.');
    // Every part done: the parent is the item again, finished the usual way — as thumb-sized as a check.
    const markDone = await screen.findByRole('button', { name: 'Mark done' });
    expect(markDone.className).toMatch(/\bmin-h-11\b/);
    await user.click(markDone);
    await waitFor(async () => expect((await api.getTask(party.id))!.status).toBe('done'));
    // The part's Add again goes with it: it would bring "ice" back loose, not as a part.
    await waitFor(() => expect(screen.queryByText('Checked off “ice”.')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Add again' })).toBeNull();
  });

  it('Add again on a part puts it back under its open parent', async () => {
    const { api } = await errands();
    const party = await api.createTask({ title: 'party', place: 'corner' });
    await api.createTasks([
      { title: 'cups', parentId: party.id },
      { title: 'ice', parentId: party.id },
    ]);
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await user.click(await screen.findByRole('button', { name: 'Check off cups' }));
    await screen.findByText('Checked off “cups”.');
    await user.click(screen.getByRole('button', { name: 'Add again' }));
    await waitFor(() => expect(groupTitles('Corner Shop')).toEqual(['bread', 'ice', 'cups']));
    const copy = (await api.listTasks()).find((t) => t.title === 'cups' && t.status === 'backlog');
    expect(copy).toMatchObject({ parentId: party.id, place: 'corner' });
  });

  it('a search from Places looks across every open task', async () => {
    const { api } = await errands();
    const user = userEvent.setup();
    renderApp({ api, path: '/tasks?lens=places' });
    await screen.findByRole('button', { name: 'Check off milk' });
    expect(screen.queryByRole('button', { name: 'Filter' })).toBeNull(); // search only here
    await user.type(screen.getByLabelText('Search tasks'), 'errand');
    expect(await screen.findByText('not an errand')).toBeTruthy();
  });
});
