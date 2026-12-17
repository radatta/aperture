import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStubClient } from '../../data/stubClient';
import { renderApp, renderWithProviders, timersAdopted } from '../../test/utils';
import { FuelCard } from './FuelCard';
import { qk } from '../../data/queryKeys';
import { addDays, todayKey } from '@aperture/shared';
import type { FuelDayView } from '@aperture/shared';
import { realWait } from '../../test/realWait';

beforeEach(() => globalThis.localStorage?.clear());

// The night home's card titles, as fuel-core left them: the check-in adds none (T19).
const NIGHT_TITLES = [
  'Today in review',
  'Done today · estimate vs actual',
  'Still open — when?',
  'Fuel',
  'Habits check',
  'Reflection',
];

describe('home mode switch', () => {
  it('pins Night → shows the review layout and paints dark', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole('button', { name: 'Night' }));
    expect(screen.getByText('Today in review')).toBeTruthy();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('pins Morning → shows the plan layout and paints light', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    expect(screen.getByText('Plan today')).toBeTruthy();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('pins Daytime → shows the do layout (Right now + Coming up + budget)', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole('button', { name: 'Daytime' }));
    expect(screen.getByText('Right now')).toBeTruthy();
    expect(screen.getByText('Coming up')).toBeTruthy();
    expect(screen.getByText('Time budget')).toBeTruthy();
  });
});

describe('the day’s intent', () => {
  // Once the day has loaded: until then the box is there but disabled.
  const openLine = () =>
    waitFor(() => {
      const line = screen.getByLabelText<HTMLInputElement>('Day intent');
      expect(line.disabled).toBe(false);
      return line;
    });

  it('back on Home before the day has loaded, an unsaved line isn’t called changed elsewhere, or dropped', async () => {
    const api = createStubClient({ seed: false, storageKey: `intent-${Math.random()}` });
    const day = todayKey(4);
    await api.setDayIntent(day, 'old line');
    api.setDayIntent = () => Promise.reject(new Error('503'));
    const user = userEvent.setup();
    const { router, client } = renderApp({ api });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    await user.clear(await openLine()); // emptied: what an unread day would look like too
    await user.keyboard('{Enter}');
    await screen.findByRole('alert');
    await act(() => router.navigate('/rolls'));

    const read = api.getDay.bind(api);
    let load!: () => void;
    const held = new Promise<void>((r) => (load = r));
    api.getDay = async (d) => {
      await held;
      return read(d);
    };
    client.removeQueries({ queryKey: qk.day(day) });
    await act(() => router.navigate('/'));
    expect((await screen.findByLabelText<HTMLInputElement>('Day intent')).disabled).toBe(true);
    expect(screen.queryByText(/changed somewhere else/)).toBeNull();
    act(() => load());
    expect((await openLine()).value).toBe('');
    expect(screen.getByRole('alert').textContent).toContain('Not saved. Check');
  });

  it('a line that failed goes once back online, but not over one set elsewhere meanwhile', async () => {
    const api = createStubClient({ seed: false, storageKey: `intent-${Math.random()}` });
    const day = todayKey(4);
    await api.setDayIntent(day, 'old line');
    const save = api.setDayIntent.bind(api);
    const user = userEvent.setup();
    renderApp({ api });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const line = await openLine();
    const failed = async (text: string) => {
      api.setDayIntent = () => Promise.reject(new TypeError('Load failed'));
      await user.clear(line);
      await user.type(line, `${text}{Enter}`);
      await screen.findByText(/Not saved/);
    };
    const online = () => act(() => void window.dispatchEvent(new Event('online')));

    await failed('mine');
    const sent = vi.fn(save);
    api.setDayIntent = sent;
    online();
    await waitFor(() => expect(screen.queryByText(/Not saved/)).toBeNull());
    expect(sent.mock.calls).toEqual([[day, 'mine']]);

    await failed('mine again');
    await save(day, 'theirs'); // another device
    api.setDayIntent = sent;
    online();
    await screen.findByText(/changed somewhere else/);
    expect(sent).toHaveBeenCalledTimes(1);
    expect((await api.getDay(day)).intent).toBe('theirs');
    expect(line.value).toBe('mine again');
  });

  it('a failed save says so and keeps the line; Try again saves it', async () => {
    const api = createStubClient({ seed: false, storageKey: `intent-${Math.random()}` });
    const real = api.setDayIntent.bind(api);
    api.setDayIntent = () => Promise.reject(new Error('503'));
    const user = userEvent.setup();
    renderApp({ api });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const line = await openLine();
    await user.type(line, 'ship the fix{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Not saved');
    expect(line.value).toBe('ship the fix');

    api.setDayIntent = real;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect((await api.getDay(todayKey(4))).intent).toBe('ship the fix');
    expect(line.value).toBe('ship the fix');
  });
});

describe('night review', () => {
  it('shows a done task’s reflection under its delta, as plain text; none adds nothing', async () => {
    const api = createStubClient({ seed: false, storageKey: `night-${Math.random()}` });
    const finish = async (title: string, reflection: string | null) => {
      const t = await api.createTask({ title, estimateMin: 30 });
      await api.transitionTask(t.id, 'in_progress');
      await api.setTaskActual(t.id, 45, reflection);
      await api.transitionTask(t.id, 'done');
    };
    await finish('Pset 4', 'Should have **outlined** first');
    await finish('Lab prep', null);
    const user = userEvent.setup();
    renderApp({ api });
    await user.click(screen.getByRole('button', { name: 'Night' }));
    expect(await screen.findByText('Should have outlined first')).toBeTruthy(); // markers dropped
    expect(screen.getByText('Lab prep')).toBeTruthy();
    expect(screen.queryByText(/\*\*/)).toBeNull();
  });
});

describe('routing', () => {
  it('navigates from home to the Tasks deep view (plan pass)', async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole('link', { name: 'Tasks' }));
    // The Tasks page opens on the Today lens — the capacity field is there synchronously.
    expect(await screen.findByText('Hours available today')).toBeTruthy();
  });

  it('Day shape’s connect link opens Settings at the Calendar section', async () => {
    const user = userEvent.setup();
    renderApp({ seed: false }); // the seed connects an account
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const link = await screen.findByRole('link', { name: 'Connect Google Calendar →' });
    expect(link.getAttribute('href')).toBe('/settings#calendar');
  });

  it('Day shape’s other two Settings links open the Calendar section too', async () => {
    const user = userEvent.setup();
    const noRefs = createStubClient({ seed: true, storageKey: `shape-${Math.random()}` });
    await noRefs.updateSettings({ calendarShapeRefs: [] });
    const { unmount } = renderApp({ api: noRefs });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const choose = await screen.findByRole('link', { name: 'Choose calendars →' });
    expect(choose.getAttribute('href')).toBe('/settings#calendar');
    unmount();

    const stale = createStubClient({ seed: true, storageKey: `shape-${Math.random()}` });
    const real = stale.getGoogleStatus.bind(stale);
    stale.getGoogleStatus = async () => {
      const s = await real();
      return { ...s, accounts: s.accounts.map((a) => ({ ...a, reconnectRequired: true })) };
    };
    renderApp({ api: stale });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const reconnect = await screen.findByRole('link', { name: /needs reconnecting →/ });
    expect(reconnect.getAttribute('href')).toBe('/settings#calendar');
  });

  it('deep-links straight to the log', async () => {
    renderApp({ path: '/log' });
    await timersAdopted();
    // The capture bar (global) and the log day-nav both render on the log route.
    expect(screen.getByLabelText('Capture log')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Today' })).toBeTruthy();
  });
});

describe('Plan today › the waiting count', () => {
  async function apertureBacklog() {
    const api = createStubClient({ seed: false, storageKey: `home-${Math.random()}` });
    const cat = await api.upsertCategory({ label: 'A', isWork: true, area: 'aperture' });
    await api.createTask({ title: 'a1', categoryId: cat.id });
    await api.createTask({ title: 'a2', categoryId: cat.id });
    await api.createTask({ title: 'life' });
    return api;
  }
  const line = () => document.body.textContent?.match(/\d+ waiting in the backlog/)?.[0] ?? null;

  it('shows no count until the roster is in, so it never starts high and drops', async () => {
    const api = await apertureBacklog();
    const real = api.listCategories.bind(api);
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    vi.spyOn(api, 'listCategories').mockImplementation(async () => {
      await gate;
      return real();
    });
    const user = userEvent.setup();
    renderApp({ api, path: '/' });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    await screen.findByText(/Nothing planned yet/);
    await realWait(100); // the tasks read has landed
    expect(line()).toBeNull();
    open();
    await waitFor(() => expect(line()).toBe('1 waiting in the backlog'));
  });

  it('a failed roster still counts, every task as Personal', async () => {
    const api = await apertureBacklog();
    vi.spyOn(api, 'listCategories').mockRejectedValue(new Error('offline'));
    const user = userEvent.setup();
    renderApp({ api, path: '/' });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    await waitFor(() => expect(line()).toBe('3 waiting in the backlog'), { timeout: 15_000 });
  }, 20_000);
});

// The morning line for LeetCode (scenario 15): the coach's day in one line, linking to the Today card.
describe('the LeetCode morning line', () => {
  const morning = async (api: ReturnType<typeof createStubClient>) => {
    const user = userEvent.setup();
    renderApp({ api });
    await user.click(screen.getByRole('button', { name: 'Morning' }));
  };

  it('reads the coach’s day and links to it', async () => {
    const api = createStubClient({ seed: true, storageKey: `lc-${Math.random()}` });
    await morning(api);
    const line = await screen.findByText('LeetCode · 4 today · +1 re-solve due');
    expect(line.closest('a')?.getAttribute('href')).toBe('/recruiting');
  });

  it('shows nothing, and reads nothing, with no LeetCode roll linked', async () => {
    const api = createStubClient({ seed: false, storageKey: `lc-${Math.random()}` });
    const read = vi.spyOn(api, 'getCoachToday');
    await morning(api);
    expect(await screen.findByText('Plan today')).toBeTruthy();
    expect(screen.queryByText(/^LeetCode ·/)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('a failed read is one visible line, never silence', async () => {
    const api = createStubClient({ seed: true, storageKey: `lc-${Math.random()}` });
    vi.spyOn(api, 'getCoachToday').mockRejectedValue(new Error('offline'));
    await morning(api);
    const line = await screen.findByText('LeetCode · couldn’t load today’s plan');
    expect(line.closest('a')?.getAttribute('href')).toBe('/recruiting');
  });
});

describe('the Fuel card (T35)', () => {
  it('day and night: a card with cal and protein against target, linking to /fuel', async () => {
    const user = userEvent.setup();
    const api = createStubClient({ seed: true, storageKey: `fuel-home-${Math.random()}` });
    await api.logFood({
      items: [{ name: 'Fixture lunch', cal: 600, proteinG: 40, fatG: 20, carbsG: 60 }],
    });
    const { router } = renderApp({ api });
    await timersAdopted();
    for (const mode of ['Daytime', 'Night']) {
      await user.click(screen.getByRole('button', { name: mode }));
      await screen.findByText('600 / 2,000 cal');
      expect(screen.getByText(/40 \/ 120 g protein/)).toBeTruthy();
      expect(screen.getByText('1,400 cal to go')).toBeTruthy();
    }
    await user.click(screen.getByRole('link', { name: 'Log food' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/fuel'));
    // /fuel is a lazy chunk: let it land inside this test, or it resolves outside act() in the next file.
    await screen.findByRole('heading', { name: 'Fuel · Today' });
  });

  it('morning: one line, not a card — the day’s targets and the days since Flux', async () => {
    const user = userEvent.setup();
    renderApp();
    await timersAdopted();
    await user.click(screen.getByRole('button', { name: 'Morning' }));
    const line = await screen.findByText(/^Fuel · 2,000 cal, 120 g protein today/);
    expect(line.textContent).toMatch(/no\sFlux\sin\s60\sdays|since\sFlux|Flux\stoday/);
    expect(line.textContent).toContain(whole('Fuel_· 2,000_cal,_120_g_protein_today_· '));
    expect(screen.queryByText('Fuel', { selector: 'span.uppercase' })).toBeNull();
  });
});

// "_" stands for a space that can't break: a line wraps only after a dot.
const whole = (s: string) => s.replaceAll('_', '\u00a0');

describe('the Fuel card: the states a seeded run never shows', () => {
  const card = async (patch: Record<string, unknown>, mode: 'day' | 'morning' = 'day') => {
    const api = createStubClient({ seed: false, storageKey: `fuel-card-${Math.random()}` });
    const real = await api.getFuelDay();
    vi.spyOn(api, 'getFuelDay').mockResolvedValue({ ...real, ...patch });
    renderWithProviders(<FuelCard today={real.day} mode={mode} />, { api });
    return real;
  };

  it('a fresh account (no targets): plain totals, no to-go line, no “/ target”', async () => {
    await card({});
    await screen.findByText('0 cal');
    expect(screen.getByText(/^0 g protein · no Flux in 60 days$/)).toBeTruthy();
    expect(screen.queryByText(/to go|over/)).toBeNull();
  });

  it('steps with and without a target, Flux today and N days since', async () => {
    await card({ steps: { count: 4200, target: 8000, updatedAt: 1 }, daysSinceFlux: 0 });
    await screen.findByText(/4,200 \/ 8,000 steps · Flux today/);
  });

  it('days since Flux, and steps with no target', async () => {
    await card({ steps: { count: 900, target: null, updatedAt: 1 }, daysSinceFlux: 3 });
    const line = await screen.findByText(/900 steps · 3d since Flux/);
    expect(line.textContent).toBe(whole('0_g_protein_· 900_steps_· 3d_since_Flux'));
  });

  it('over target reads “+N over” in the danger tone, never a negative', async () => {
    const target = {
      cal: 2000,
      proteinG: 100,
      fatG: 60,
      carbsG: 250,
      steps: null,
      effectiveFrom: '2026-01-01',
    };
    await card({
      target,
      totals: { cal: 2300, proteinG: 90, fatG: 80, carbsG: 300 },
      remaining: { cal: -300, proteinG: 10, fatG: -20, carbsG: -50 },
    });
    const over = await screen.findByText('+300 over');
    expect(over.className).toMatch(/danger/);
    expect(screen.getByText('2,300 / 2,000 cal')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/-300/);
  });
});

// The morning weigh-in marker (T51): due 3 to 13 days after the last weigh-in, quiet otherwise; its read
// waits for the day read so Home's cold-load burst is unchanged.
describe('the morning weigh-in marker (T51)', () => {
  const morning = async (back: number | null) => {
    const api = createStubClient({ seed: false, storageKey: `fuel-weigh-${Math.random()}` });
    const today = (await api.getFuelDay()).day;
    if (back !== null) await api.setWeighIn(addDays(today, -back), { kg: 72 });
    const weights = vi.spyOn(api, 'listWeights');
    renderWithProviders(<FuelCard today={today} mode="morning" />, { api });
    await screen.findByText(/^Fuel ·.*Flux/);
    return weights;
  };

  it('shows and links to the Body page 4 and 13 days after a weigh-in', async () => {
    for (const back of [4, 13]) {
      await morning(back);
      const link = await screen.findByRole('link', { name: /weigh-in due/ });
      expect(link.getAttribute('href')).toBe('/fuel/body');
      cleanup();
    }
  });

  it('stays quiet 2 days after, at 14 days and with no weigh-in at all', async () => {
    for (const back of [2, 14, null]) {
      const weights = await morning(back);
      await waitFor(() => expect(weights).toHaveBeenCalledTimes(1));
      await weights.mock.results[0]!.value; // the read answered; the marker had its chance to render
      await realWait(30);
      expect(screen.queryByText(/weigh-in due/)).toBeNull();
      cleanup();
    }
  });

  it('the weights read starts only after the day read lands, and only in the morning', async () => {
    const api = createStubClient({ seed: false, storageKey: `fuel-weigh-${Math.random()}` });
    const real = await api.getFuelDay();
    let land!: (v: FuelDayView) => void;
    vi.spyOn(api, 'getFuelDay').mockReturnValue(new Promise((r) => (land = r)));
    const weights = vi.spyOn(api, 'listWeights');
    renderWithProviders(<FuelCard today={real.day} mode="morning" />, { api });
    await realWait(30);
    expect(weights).not.toHaveBeenCalled();
    act(() => land(real));
    await waitFor(() => expect(weights).toHaveBeenCalledTimes(1));
    expect(weights.mock.calls[0]![0]).toEqual({ from: addDays(real.day, -13), to: real.day });
    cleanup();
    const day = createStubClient({ seed: false, storageKey: `fuel-weigh-${Math.random()}` });
    const dayWeights = vi.spyOn(day, 'listWeights');
    renderWithProviders(<FuelCard today={real.day} mode="day" />, { api: day });
    await screen.findByText(/cal$/);
    await realWait(30);
    expect(dayWeights).not.toHaveBeenCalled();
  });
});

describe('the night Fuel card: pill, the partial ask and the check-in (T18, T19)', () => {
  // The ask reads the wall clock: pin it either side of 21:30 (the runner's zone is the user's).
  const at = (hh: number, mm: number) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 7, 20, hh, mm));
  };
  afterEach(() => vi.useRealTimers());
  const night = async (patch: Record<string, unknown>) => {
    const api = createStubClient({ seed: false, storageKey: `fuel-night-${Math.random()}` });
    const real = await api.getFuelDay();
    vi.spyOn(api, 'getFuelDay').mockResolvedValue({ ...real, ...patch });
    const setFoodDayReal = api.setFoodDay.bind(api);
    const setFoodDay = vi.spyOn(api, 'setFoodDay');
    const setCheckin = vi.spyOn(api, 'setCheckin');
    const { client } = renderWithProviders(<FuelCard today={real.day} mode="night" />, { api });
    await screen.findByRole('radiogroup', { name: 'Energy (1–5)' });
    return { real, setFoodDay, setFoodDayReal, setCheckin, client };
  };
  const ASK = 'Under 1,000 cal — did you log everything?';

  it('a pill per status, in words; none without a target', async () => {
    at(20, 0);
    for (const [status, label] of [
      ['hit', 'On target'],
      ['close', 'Close'],
      ['under', 'Under'],
      ['partial', 'Partial day'],
    ] as const) {
      await night({ status });
      expect(screen.getByText(label)).toBeTruthy();
      cleanup();
    }
    await night({ status: null }); // no target: no status, so no pill
    for (const label of ['On target', 'Close', 'Under', 'Partial day'])
      expect(screen.queryByText(label)).toBeNull();
    cleanup();
    // While the ask is open the auto "Partial day" isn't a verdict yet: the pill waits for the answer.
    at(22, 0);
    await night({ status: 'partial', totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 } });
    expect(screen.getByText(ASK)).toBeTruthy();
    expect(screen.queryByText('Partial day')).toBeNull();
  });

  it('the ask: from 21:30 only, with the flag unset and under 1,000 cal; Yes sets false, No sets true', async () => {
    at(21, 29);
    await night({ totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 } });
    expect(screen.queryByText(ASK)).toBeNull();
    cleanup();

    at(21, 30);
    const user = userEvent.setup();
    const a = await night({ totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 } });
    expect(screen.getByText(ASK)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/kcal/);
    await user.click(screen.getByRole('button', { name: 'Yes, it was a light day' }));
    await waitFor(() => expect(a.setFoodDay).toHaveBeenCalledWith(a.real.day, { partial: false }));
    // The answer unmounts the button pressed: focus moves on to the check-in, never to the page.
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.contains(screen.getByText('Check-in'))).toBe(true);
    });
    cleanup();

    const b = await night({ totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 } });
    await user.click(screen.getByRole('button', { name: 'No, mark partial' }));
    await waitFor(() => expect(b.setFoodDay).toHaveBeenCalledWith(b.real.day, { partial: true }));
    cleanup();

    await night({
      totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 },
      partial: { flag: false, effective: false },
    });
    expect(screen.queryByText(ASK)).toBeNull();
    cleanup();
    await night({ totals: { cal: 1000, proteinG: 0, fatG: 0, carbsG: 0 } });
    expect(screen.queryByText(ASK)).toBeNull();
  });

  it('an answer moves focus out of the ask, never off a place the user moved it to', async () => {
    at(21, 30);
    const user = userEvent.setup();
    const held = async () => {
      const a = await night({ totals: { cal: 600, proteinG: 0, fatG: 0, carbsG: 0 } });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      a.setFoodDay.mockImplementationOnce(async (...args) => {
        await gate;
        return a.setFoodDayReal(...args);
      });
      await user.click(screen.getByRole('button', { name: 'Yes, it was a light day' }));
      return async () => {
        await act(async () => {
          release();
          await gate;
        });
        await waitFor(() => expect(a.setFoodDay).toHaveBeenCalledTimes(1));
      };
    };
    // Moved into the check-in mid-save: it stays there.
    let done = await held();
    const radio = screen.getAllByRole('radio')[0]!;
    act(() => radio.focus());
    await done();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(radio);
    cleanup();
    // Moved to the ask's other button mid-save: still in the ask, so it moves on to the check-in.
    done = await held();
    act(() => screen.getByRole('button', { name: 'No, mark partial' }).focus());
    await done();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.contains(screen.getByText('Check-in'))).toBe(true);
    });
  });

  it('the check-in writes nothing on mount, and a tap is one patch for the day', async () => {
    at(20, 0);
    const user = userEvent.setup();
    const { real, setCheckin, setFoodDay } = await night({});
    expect(setCheckin).not.toHaveBeenCalled();
    expect(setFoodDay).not.toHaveBeenCalled();
    const energy = screen.getByRole('radiogroup', { name: 'Energy (1–5)' });
    await user.click(within(energy).getByRole('radio', { name: '4' }));
    await waitFor(() => expect(setCheckin).toHaveBeenCalledWith(real.day, { energy: 4 }));
  });

  it('a check-in answer puts only its check-in in the cache: the cached food half stays', async () => {
    at(20, 0);
    const user = userEvent.setup();
    // The cached day says "light day" (flag false); the stub's answer, built from its own row, says null.
    const { real, setCheckin, client } = await night({
      partial: { flag: false, effective: false },
    });
    const energy = screen.getByRole('radiogroup', { name: 'Energy (1–5)' });
    await user.click(within(energy).getByRole('radio', { name: '4' }));
    await waitFor(() => expect(setCheckin).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        client.getQueryData<FuelDayView>(qk.fuelDay(real.day, false))?.body?.checkin?.energy,
      ).toBe(4),
    );
    expect(client.getQueryData<FuelDayView>(qk.fuelDay(real.day, false))?.partial.flag).toBe(false);
  });

  it('the night home keeps its card titles: the check-in is inside the Fuel card', async () => {
    const user = userEvent.setup();
    renderApp();
    await timersAdopted();
    await user.click(screen.getByRole('button', { name: 'Night' }));
    await screen.findByRole('radiogroup', { name: 'Energy (1–5)' });
    const titles = [...document.querySelectorAll('span.uppercase')].map((e) => e.textContent);
    expect(titles).toEqual(NIGHT_TITLES);
  });
});
