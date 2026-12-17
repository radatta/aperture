import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { renderApp } from '../../test/utils';
import { openAllSettingsSections } from '../../test/settingsSections';
import { realWait } from '../../test/realWait';
import { createStubClient } from '../../data/stubClient';
import { qk } from '../../data/queryKeys';
import { hasKeptText } from '../../lib/useFieldSave';

beforeEach(() => {
  globalThis.localStorage?.clear();
  openAllSettingsSections();
});

async function twoCats() {
  const api = createStubClient({ seed: false, storageKey: `settings-${Math.random()}` });
  const hw = await api.upsertCategory({ label: 'Homework', isWork: true });
  await api.upsertCategory({ label: 'Courses', isWork: true });
  return { api, hw };
}

const renameFields = () =>
  screen.getAllByLabelText(/^Rename /).map((el) => (el as HTMLInputElement).value);

describe('categories: retire / restore', () => {
  it('asks before retiring, then sorts the row after active ones, and restores', async () => {
    const { api, hw } = await twoCats();
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });

    await user.click(await screen.findByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Retire…' }));
    expect((await api.listCategories()).find((c) => c.id === hw.id)?.active).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Retire' }));
    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.id === hw.id)?.active).toBe(false),
    );
    // The confirm collapsed; focus goes back to the row's menu trigger, not <body>.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('More actions for Homework')),
    );
    expect(await screen.findByText('Retired · Personal')).toBeTruthy(); // the area rides along
    expect(renameFields()).toEqual(['Courses', 'Homework']);
    expect(screen.queryByLabelText('Move Homework up')).toBeNull(); // arrows are for active rows

    await user.click(screen.getByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Restore' }));
    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.id === hw.id)?.active).toBe(true),
    );
    expect(await screen.findByLabelText('Move Homework up')).toBeTruthy(); // arrows are back
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('More actions for Homework')),
    );
  });

  it('renaming a retired category keeps it retired', async () => {
    const { api, hw } = await twoCats();
    await api.upsertCategory({ id: hw.id, label: 'Homework', isWork: true, active: false });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });

    const field = await screen.findByLabelText('Rename Homework');
    await user.clear(field);
    await user.type(field, 'Old homework');
    await user.tab();

    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.id === hw.id)?.label).toBe('Old homework'),
    );
    expect((await api.listCategories()).find((c) => c.id === hw.id)?.active).toBe(false);
  });
});

// A write that carries a stale snapshot of fields it isn't changing reverts whatever landed first: on dev
// (2026-11-09) a rename's put landed after a "Make work" flip and wrote isWork back to false.
describe('categories: each write names only the field it changes', () => {
  it('rename sends the label, move the orders, retire the active flag', async () => {
    const { api, hw } = await twoCats();
    const courses = (await api.listCategories()).find((c) => c.label === 'Courses')!;
    const writes = vi.spyOn(api, 'upsertCategory');
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });

    const field = await screen.findByLabelText('Rename Homework');
    await user.clear(field);
    await user.type(field, 'Old homework');
    await user.tab();
    await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
    expect(writes.mock.calls[0]![0]).toStrictEqual({ id: hw.id, label: 'Old homework' });

    await user.click(await screen.findByLabelText('Move Old homework down'));
    await waitFor(() => expect(writes).toHaveBeenCalledTimes(3));
    expect(writes.mock.calls[1]![0]).toStrictEqual({ id: hw.id, order: courses.order });
    expect(writes.mock.calls[2]![0]).toStrictEqual({ id: courses.id, order: hw.order });

    await user.click(await screen.findByLabelText('More actions for Old homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Retire…' }));
    await user.click(screen.getByRole('button', { name: 'Retire' }));
    await waitFor(() => expect(writes).toHaveBeenCalledTimes(4));
    expect(writes.mock.calls[3]![0]).toStrictEqual({ id: hw.id, active: false });
    const saved = (await api.listCategories()).find((c) => c.id === hw.id);
    expect(saved).toMatchObject({ label: 'Old homework', isWork: true, active: false });
  });
});

describe('categories: area (D14)', () => {
  it('Area… opens a panel; one tap is one write, the row reads it, focus returns to the menu', async () => {
    const { api, hw } = await twoCats();
    const user = userEvent.setup();
    const writes = vi.spyOn(api, 'setCategoryArea');
    renderApp({ api, path: '/settings' });

    expect(await screen.findAllByText('Work · Personal')).toHaveLength(2); // no area yet reads Personal
    await user.click(screen.getByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Area…' }));
    const panel = within(screen.getByRole('group', { name: 'Area for Homework' }));
    expect(panel.getByRole('button', { name: 'Personal' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await user.click(panel.getByRole('button', { name: 'School' }));

    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.id === hw.id)?.area).toBe('school'),
    );
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledWith(hw.id, 'school');
    expect(await screen.findByText('Work · School')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Area for Homework' })).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('More actions for Homework')),
    );
  });

  it('a failed write says so inline and keeps the panel open on the real area', async () => {
    const { api } = await twoCats();
    vi.spyOn(api, 'setCategoryArea').mockRejectedValue(new Error('offline'));
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Area…' }));
    const panel = within(screen.getByRole('group', { name: 'Area for Homework' }));
    await user.click(panel.getByRole('button', { name: 'Aperture' }));
    expect(await screen.findByText("Couldn't save that change — try again.")).toBeTruthy();
    expect(panel.getByRole('button', { name: 'Personal' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(panel.getByRole('button', { name: 'Aperture' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getAllByText('Work · Personal')).toHaveLength(2);
  });

  it('a new category takes the Area picked beside its type', async () => {
    const { api } = await twoCats();
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await user.type(await screen.findByLabelText('New category'), 'LeetCode');
    await user.selectOptions(screen.getByLabelText('Area'), 'recruiting');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.label === 'LeetCode')?.area).toBe(
        'recruiting',
      ),
    );
    expect(await screen.findByText('Work · Recruiting')).toBeTruthy();
  });
});

describe('finances settings', () => {
  it('says why a bad value isn’t saved, keeps it for fixing, and saves a good one', async () => {
    const api = createStubClient({ seed: false, storageKey: `settings-fin-${Math.random()}` });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const day = await screen.findByLabelText('Card payment day');
    await user.clear(day);
    await user.type(day, '40');
    await user.tab();
    expect(await screen.findByText('Enter a day from 1 to 31.')).toBeTruthy();
    expect(day.getAttribute('aria-invalid')).toBe('true');
    expect((day as HTMLInputElement).value).toBe('40');
    expect((await api.getSettings()).financePaymentDay).toBe(1);

    const budget = screen.getByLabelText('Budget per period ($)');
    await user.clear(budget);
    await user.type(budget, '-5');
    await user.tab();
    expect(await screen.findByText('Enter a dollar amount, like 500 or 500.00.')).toBeTruthy();
    expect(screen.getByText(/Now \$500\.00, payment day 1\. /)).toBeTruthy(); // still shows

    await user.clear(day);
    await user.type(day, '15');
    await user.tab();
    await waitFor(async () => expect((await api.getSettings()).financePaymentDay).toBe(15));
    expect(screen.queryByText('Enter a day from 1 to 31.')).toBeNull();
  });
});

describe('calendar auto-sync toggle', () => {
  it('is on by default and turns off', async () => {
    const api = createStubClient({ seed: true, storageKey: `settings-cal-${Math.random()}` });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const box = (await screen.findByRole('checkbox', {
      name: /Add tasks with a due time to this calendar automatically/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await user.click(box);
    await waitFor(async () => expect((await api.getSettings()).autoCalendar).toBe(false));
  });
});

describe('the coach’s AI pick switch', () => {
  it('is on by default, turns off, and the day’s plan follows', async () => {
    const api = createStubClient({ seed: true, storageKey: `settings-ai-${Math.random()}` });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const box = (await screen.findByRole('checkbox', {
      name: /AI pick: Opus chooses today’s problems/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await user.click(box);
    await waitFor(async () => expect((await api.getSettings()).coachAiPick).toBe(false));
    expect((await api.getCoachToday()).ai).toBeNull();
    await user.click(box);
    await waitFor(async () => expect((await api.getSettings()).coachAiPick).toBe(true));
  });
});

// Settings → LeetCode's extension line: the newest sitting's build against the one the app was built with.
// The line keeps the dash with the version (a no-break space); Testing Library collapses it to a space in the page.
describe('the extension version line', () => {
  const LATEST = import.meta.env.VITE_LC_EXTENSION_VERSION as string;
  async function withStart(extensionVersion?: string | null) {
    const api = createStubClient({ seed: false, storageKey: `settings-ext-${Math.random()}` });
    if (extensionVersion === undefined) return api; // no sitting yet
    const roll = await api.upsertRoll({ name: 'LeetCode', categoryId: null, estimateMin: 45 });
    await api.updateSettings({ leetcodeRollId: roll.id });
    await api.lcSittingStart({
      clientSittingId: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
      problemSlug: 'two-sum',
      problemTitle: 'Two Sum',
      lang: 'python3',
      startedAt: Date.now(),
      tzOffsetMinutes: new Date().getTimezoneOffset(),
      extensionVersion,
    });
    return api;
  }
  it('is the manifest’s version, from vite’s config', () => {
    expect(LATEST).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('no sitting yet: names the latest', async () => {
    renderApp({ api: await withStart(), path: '/settings' });
    expect(
      await screen.findByText(
        `Extension: latest ${LATEST}. Your next Start shows which build Safari runs.`,
      ),
    ).toBeTruthy();
  });
  it('the last Start came from this build: up to date', async () => {
    renderApp({ api: await withStart(LATEST), path: '/settings' });
    expect(
      await screen.findByText(`Extension: ${LATEST}, up to date as of your last Start.`),
    ).toBeTruthy();
  });
  it('an older build, or one from before versions: rebuild needed', async () => {
    renderApp({ api: await withStart('0.0.1'), path: '/settings' });
    expect(
      await screen.findByText(`Extension: installed 0.0.1, latest ${LATEST} — rebuild needed.`),
    ).toBeTruthy();
  });
  it('a failed read says so, with a Retry that recovers', async () => {
    const api = await withStart(LATEST);
    const real = api.listSittings.bind(api);
    let fail = true;
    vi.spyOn(api, 'listSittings').mockImplementation((...a) =>
      fail ? Promise.reject(new Error('offline')) : real(...a),
    );
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    expect(
      await screen.findByText('Couldn’t read which extension build your last Start came from.'),
    ).toBeTruthy();
    fail = false;
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(
      await screen.findByText(`Extension: ${LATEST}, up to date as of your last Start.`),
    ).toBeTruthy();
  });
  it('a Start with no version reads as a build from before versions', async () => {
    renderApp({ api: await withStart(null), path: '/settings' });
    expect(
      await screen.findByText(
        `Extension: the last Start came from a build older than ${LATEST} — rebuild needed.`,
      ),
    ).toBeTruthy();
  });
});

describe('build stamp', () => {
  it('shows the build the page came from — "local" outside a deploy', async () => {
    renderApp({ path: '/settings' });
    expect(await screen.findByText('Build local')).toBeTruthy();
  });
});

describe('flux section', () => {
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('/settings#flux scrolls to the Flux section once it has loaded', async () => {
    const scrolled: Element[] = [];
    // jsdom has no scrollIntoView; record what gets scrolled to.
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    // Unseeded: the link alone opens the section, and only for this visit.
    localStorage.clear();
    const api = createStubClient({ seed: false, storageKey: `settings-${Math.random()}` });
    renderApp({ api, path: '/settings#flux' });
    await screen.findByLabelText('Count sessions as reps of');
    await waitFor(() => expect(scrolled.map((el) => el.id)).toContain('flux'));
    expect(screen.getByRole('button', { name: /^Flux/ }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(localStorage.getItem('aperture.settings.open.flux')).toBeNull();
  });
});

describe('flux voice (D58)', () => {
  type FakeVoice = { name: string; voiceURI: string; lang: string; localService: boolean };
  let voices: FakeVoice[];
  let spoken: { text: string; voice: string | undefined }[];

  beforeEach(() => {
    spoken = [];
    voices = [
      {
        name: 'Samantha',
        voiceURI: 'com.apple.voice.compact.en-US.Samantha',
        lang: 'en-US',
        localService: true,
      },
      {
        name: 'Zoe',
        voiceURI: 'com.apple.voice.premium.en-US.Zoe',
        lang: 'en-US',
        localService: true,
      },
    ];
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => voices,
        speak: (u: { text: string; voice?: FakeVoice }) =>
          spoken.push({ text: u.text, voice: u.voice?.name }),
        cancel: vi.fn(),
        resume: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      class {
        voice: FakeVoice | undefined;
        rate = 1;
        lang = '';
        constructor(public text: string) {}
      },
    );
    vi.stubGlobal('navigator', { ...navigator, language: 'en-US' });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    vi.unstubAllGlobals();
  });

  const settings = async () => {
    const api = createStubClient({ seed: false, storageKey: `settings-${Math.random()}` });
    renderApp({ api, path: '/settings' });
    return (await screen.findByLabelText('Voice')) as HTMLSelectElement;
  };

  it('lists the voices best first, saves a pick for this device, and previews it', async () => {
    const select = await settings();
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'Auto — Zoe (Premium)',
      'Zoe (Premium)',
      'Samantha',
    ]);
    await userEvent.selectOptions(select, 'com.apple.voice.compact.en-US.Samantha');
    expect(localStorage.getItem('aperture.flux.voiceURI')).toBe(
      'com.apple.voice.compact.en-US.Samantha',
    );
    expect(spoken.at(-1)).toEqual({ text: 'Hold. One. Two. Set complete.', voice: 'Samantha' });
  });

  it('Test voice speaks the preview in the current voice', async () => {
    await settings();
    await userEvent.click(screen.getByRole('button', { name: 'Test voice' }));
    expect(spoken.at(-1)).toEqual({ text: 'Hold. One. Two. Set complete.', voice: 'Zoe' });
  });

  it('a saved voice not on this device says so, and Auto speaks instead', async () => {
    localStorage.setItem('aperture.flux.voiceURI', 'com.apple.voice.premium.en-US.Ava');
    const select = await settings();
    expect(select.value).toBe('');
    expect(
      screen.getByText('Your saved voice isn’t on this device — using Zoe (Premium).'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Test voice' }));
    expect(spoken.at(-1)?.voice).toBe('Zoe');
  });

  it('voices that arrive with no voiceschanged are read when the wait is up', async () => {
    const full = voices;
    voices = [];
    setTimeout(() => (voices = full), 300);
    const api = createStubClient({ seed: false, storageKey: `settings-${Math.random()}` });
    renderApp({ api, path: '/settings' });
    expect(await screen.findByLabelText('Voice')).toBeTruthy();
    expect(screen.queryByText(/No voices found on this device/)).toBeNull();
  });

  it('says so when this device has no voices — once the list has had a chance to load', async () => {
    voices = [];
    const api = createStubClient({ seed: false, storageKey: `settings-${Math.random()}` });
    renderApp({ api, path: '/settings' });
    await screen.findByLabelText('Count sessions as reps of');
    // WebKit can answer [] until voiceschanged: not yet a claim that there are none.
    expect(screen.queryByText(/No voices found on this device/)).toBeNull();
    expect(await screen.findByText(/No voices found on this device/)).toBeTruthy();
    expect(screen.queryByLabelText('Voice')).toBeNull();
  });
});

describe('the coach’s plan mode', () => {
  it('reads Auto by default, saves a pick, and the day’s plan follows', async () => {
    const api = createStubClient({ seed: true, storageKey: `settings-mode-${Math.random()}` });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const auto = (await screen.findByRole('radio', { name: /^Auto/ })) as HTMLInputElement;
    expect(auto.checked).toBe(true);
    await user.click(screen.getByRole('radio', { name: /^Catch-up/ }));
    await waitFor(async () => expect((await api.getSettings()).coachPlanMode).toBe('catch-up'));
    expect((await api.getCoachToday()).planMode).toMatchObject({
      setting: 'catch-up',
      mode: 'catch-up',
    });
    expect((screen.getByRole('radio', { name: /^Catch-up/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    await user.click(screen.getByRole('radio', { name: /^Balanced/ }));
    await waitFor(async () => expect((await api.getSettings()).coachPlanMode).toBe('balanced'));
  });
});

// Two causes of one loss (silent-bugs): a blur saved whatever the box first showed, and a failed save said nothing.
describe('settings fields: typed text is saved or said, untouched text is neither', () => {
  const stub = () => createStubClient({ seed: true, storageKey: `fields-${Math.random()}` });
  const value = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;
  // Notifications keeps its alert boxes mounted and empty: only those that say something count.
  const said = () => screen.queryAllByRole('alert').filter((a) => a.textContent);
  const oneAlert = async (text: RegExp) => {
    await waitFor(() =>
      expect(said().map((a) => a.textContent)).toEqual([expect.stringMatching(text)]),
    );
    return said()[0]!;
  };

  it('a failed Preferences save says so at the field and keeps the text', async () => {
    const api = stub();
    const real = api.updateSettings.bind(api);
    const update = vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('503'));
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const field = await screen.findByLabelText('Break (min)');
    await user.clear(field);
    await user.type(field, '9');
    await user.tab();
    const alert = await oneAlert(/Not saved/);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(value('Break (min)')).toBe('9');

    update.mockImplementation(real);
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(said()).toEqual([]));
    expect((await api.getSettings()).pomodoroBreakMin).toBe(9);
    expect(value('Break (min)')).toBe('9');
  });

  it('Try again by keyboard: once it saves, the focus goes back to the field', async () => {
    const api = stub();
    const real = api.updateSettings.bind(api);
    const update = vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('503'));
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const field = await screen.findByLabelText('Break (min)');
    await user.clear(field);
    await user.type(field, '9');
    await user.tab();
    const alert = await oneAlert(/Not saved/);
    update.mockImplementation(real);
    within(alert).getByRole('button', { name: 'Try again' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(said()).toEqual([]));
    expect(document.activeElement).toBe(field);
  });

  it('a field nobody typed in writes nothing and follows a newer stored value', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await screen.findByLabelText('Waking hours start');
    await api.updateSettings({
      dayStartHour: 3,
      pomodoroWorkMin: 33,
      pomodoroBreakMin: 7,
      dayFocusStart: 6,
      dayEndHour: 21,
      financeBudgetCents: 12300,
      financePaymentDay: 17,
    });
    const update = vi.spyOn(api, 'updateSettings');
    const now: Record<string, string> = {
      'Waking hours start': '6',
      'Waking hours end': '21',
      'Day starts at (hour)': '3',
      'Pomodoro work (min)': '33',
      'Break (min)': '7',
      'Budget per period ($)': '123.00',
      'Card payment day': '17',
    };
    for (const label of Object.keys(now)) {
      await user.click(screen.getByLabelText(label));
      await user.tab();
    }
    expect(update).not.toHaveBeenCalled();

    // Any save answers with the whole row: the fields follow it, and a blur then still writes nothing.
    await user.selectOptions(screen.getByLabelText('Theme'), 'dark');
    for (const [label, text] of Object.entries(now)) {
      await waitFor(() => expect(value(label)).toBe(text));
      await user.click(screen.getByLabelText(label));
      await user.tab();
    }
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('an untouched rename writes nothing once the list re-read shows a newer name', async () => {
    const { api, hw } = await twoCats();
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await screen.findByLabelText('Rename Homework');
    await api.upsertCategory({ id: hw.id, label: 'Problem sets' });
    await user.type(screen.getByLabelText('New category'), 'Errands');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    const renamed = await screen.findByLabelText<HTMLInputElement>('Rename Problem sets');
    await user.click(renamed);
    await user.tab();
    expect(renamed.value).toBe('Problem sets');
    expect((await api.listCategories()).find((c) => c.id === hw.id)?.label).toBe('Problem sets');
  });

  it('typed offline, then the page left: it still saves once back online', async () => {
    const api = stub();
    const real = api.updateSettings.bind(api);
    const user = userEvent.setup();
    const { router } = renderApp({ api, path: '/settings' });
    const box = await screen.findByLabelText('Break (min)');
    const net = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    api.updateSettings = (patch) =>
      navigator.onLine ? real(patch) : Promise.reject(new TypeError('Load failed'));
    act(() => onlineManager.setOnline(false));
    try {
      await user.clear(box);
      await user.type(box, '9');
      await user.tab();
      await act(() => router.navigate('/rolls'));
      await waitFor(() => expect(screen.queryByLabelText('Break (min)')).toBeNull());
      await realWait(50);
    } finally {
      net.mockReturnValue(true);
      act(() => onlineManager.setOnline(true));
    }
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(async () => expect((await api.getSettings()).pomodoroBreakMin).toBe(9));
  });

  it.each(['here', 'on another device'])(
    'a failed rename is given up when its category is deleted %s: the update bar has nothing to ask about',
    async (where) => {
      const { api, hw } = await twoCats();
      const save = api.upsertCategory.bind(api);
      const user = userEvent.setup();
      const { client } = renderApp({ api, path: '/settings' });
      const name = await screen.findByLabelText('Rename Homework');
      api.upsertCategory = () => Promise.reject(new Error('503'));
      await user.clear(name);
      await user.type(name, 'Psets');
      await user.tab();
      await oneAlert(/Not saved/);
      api.upsertCategory = save;
      if (where === 'here') {
        await user.click(screen.getByLabelText('More actions for Homework'));
        await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
        await user.click(screen.getByRole('button', { name: 'Delete' }));
      } else {
        const other = (await api.listCategories()).find((c) => c.id !== hw.id)!;
        await api.deleteCategory(hw.id, other.id);
        await act(() => client.invalidateQueries({ queryKey: qk.categories() }));
      }
      await waitFor(async () =>
        expect((await api.listCategories()).map((c) => c.id)).not.toContain(hw.id),
      );
      await waitFor(() => expect(screen.queryByLabelText('Rename Homework')).toBeNull());
      expect(hasKeptText()).toBe(false);
    },
  );

  // Another save's answer drops the page's own reads of the row: the fresh read before a resend must not be one.
  it('back online, a save landing during the fresh read can’t send kept text over a newer value', async () => {
    const api = stub();
    const save = api.updateSettings.bind(api);
    const read = api.getSettings.bind(api);
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const box = await screen.findByLabelText('Break (min)');
    api.updateSettings = () => Promise.reject(new TypeError('Load failed'));
    await user.clear(box);
    await user.type(box, '9');
    await user.tab();
    await oneAlert(/Not saved/);

    await save({ pomodoroBreakMin: 12 }); // another device
    const sent = vi.fn(save);
    api.updateSettings = sent;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    api.getSettings = () => held.then(read);
    act(() => void window.dispatchEvent(new Event('online')));
    await user.selectOptions(screen.getByLabelText('Theme'), 'dark');
    await realWait(50);
    act(() => release());
    await waitFor(async () => expect((await read()).theme).toBe('dark'));
    await realWait(50);
    expect(sent.mock.calls).toEqual([[{ theme: 'dark' }]]);
    expect((await read()).pomodoroBreakMin).toBe(12);
    expect(value('Break (min)')).toBe('9');
    await oneAlert(/changed somewhere else/);
  });

  it('a category change landing during the rename’s fresh read doesn’t send the old name over a newer one', async () => {
    const { api, hw } = await twoCats();
    const save = api.upsertCategory.bind(api);
    const read = api.listCategories.bind(api);
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const name = await screen.findByLabelText('Rename Homework');
    api.upsertCategory = () => Promise.reject(new TypeError('Load failed'));
    await user.clear(name);
    await user.type(name, 'Psets');
    await user.tab();
    await oneAlert(/Not saved/);

    await save({ id: hw.id, label: 'Problem sets' }); // another device
    api.upsertCategory = save;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    api.listCategories = () => held.then(read);
    act(() => void window.dispatchEvent(new Event('online')));
    await user.type(screen.getByLabelText('New category'), 'Errands');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(async () => expect(await read()).toHaveLength(3));
    await realWait(50);
    act(() => release());
    await realWait(50);
    expect((await read()).find((c) => c.id === hw.id)?.label).toBe('Problem sets');
    await oneAlert(/changed somewhere else/);
  });

  it('two calendars ticked before the first save returns are both kept', async () => {
    const api = stub();
    const real = api.updateSettings.bind(api);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let sends = 0;
    api.updateSettings = async (patch) => {
      if (++sends === 1) await held;
      return real(patch);
    };
    await real({ calendarShapeRefs: [] });
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    const [a, b] = await api.listGoogleCalendars();
    await user.click(await screen.findByRole('checkbox', { name: `${a!.summary} (primary)` }));
    await user.click(screen.getByRole('checkbox', { name: `${b!.summary} (primary)` }));
    act(() => release());
    await waitFor(async () =>
      expect((await api.getSettings()).calendarShapeRefs.map((r) => r.calendarId)).toEqual([
        a!.calendarId,
        b!.calendarId,
      ]),
    );
  });

  it('a value out of bounds says why and is not saved', async () => {
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings');
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await user.clear(await screen.findByLabelText('Day starts at (hour)'));
    await user.tab(); // emptied: this used to save 0
    await oneAlert(/Enter an hour from 0 to 12\./);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('a failed choice, Add, flip, delete or Google action each says so', async () => {
    const { api } = await twoCats();
    const boom = () => Promise.reject(new Error('503'));
    api.updateSettings = boom;
    const user = userEvent.setup();
    renderApp({ api, path: '/settings' });
    await user.selectOptions(await screen.findByLabelText('Theme'), 'dark');
    await oneAlert(/Couldn.t save that/);
    cleanup();

    api.upsertCategory = boom;
    renderApp({ api, path: '/settings' });
    await user.type(await screen.findByLabelText('New category'), 'Errands');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await oneAlert(/Couldn.t add that/);
    expect(value('New category')).toBe('Errands');
    cleanup();

    api.setCategoryWork = boom;
    api.deleteCategory = boom;
    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Make non-work…' }));
    await user.click(screen.getByRole('button', { name: 'Just going forward' }));
    await oneAlert(/Couldn.t save that change/);
    cleanup();

    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByLabelText('Move Homework down'));
    await oneAlert(/Couldn.t save that change/);
    cleanup();

    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Retire…' }));
    await user.click(screen.getByRole('button', { name: 'Retire' }));
    await oneAlert(/Couldn.t save that change/);
    cleanup();

    api.setCategoryArea = boom;
    renderApp({ api, path: '/settings' });
    await user.click(await screen.findByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Area…' }));
    await user.click(screen.getByRole('button', { name: 'School' }));
    await oneAlert(/Couldn.t save that change/);
    cleanup();

    renderApp({ api, path: '/settings' });
    await screen.findByLabelText('More actions for Homework');
    await user.click(screen.getByLabelText('More actions for Homework'));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await oneAlert(/Couldn.t save that change/);
    expect(screen.getByLabelText('Move its items to')).toBeTruthy(); // the panel stays, to try again
    cleanup();

    const seeded = stub();
    seeded.disconnectGoogleAccount = boom;
    seeded.googleConnectUrl = boom;
    renderApp({ api: seeded, path: '/settings' });
    await user.click((await screen.findAllByRole('button', { name: 'Disconnect' }))[0]!);
    await oneAlert(/Couldn.t disconnect/);
    await user.click(screen.getByRole('button', { name: 'Add another account' }));
    await waitFor(() => expect(screen.getByText(/Couldn.t reach Google/)).toBeTruthy());
  });
});
