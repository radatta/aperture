import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiClient } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { Text } from '../../components/Text';
import { renderApp, renderWithProviders } from '../../test/utils';
import { expectSectionFlagsMatch } from '../../test/settingsSections';
import { realWait } from '../../test/realWait';
import { SectionFlag, SETTINGS_SECTIONS, sectionOpenKey, SettingsSection } from './SettingsSection';
import type { SettingsSectionId } from './SettingsSection';

// The collapse itself, unseeded: every other Settings test opens every section first (test/settingsSections).
beforeEach(() => localStorage.clear());

const stub = () => createStubClient({ seed: true, storageKey: `sections-${Math.random()}` });
const header = (id: SettingsSectionId) =>
  document.querySelector<HTMLButtonElement>(`button[aria-controls="settings-panel-${id}"]`);
const panel = (id: SettingsSectionId) => document.getElementById(`settings-panel-${id}`)!;
const headers = () => [
  ...document.querySelectorAll<HTMLButtonElement>('h2 > button[aria-controls]'),
];
const expanded = (id: SettingsSectionId) => header(id)?.getAttribute('aria-expanded');
const stored = (id: SettingsSectionId) => localStorage.getItem(sectionOpenKey(id));
async function page(path = '/settings', api: ApiClient = stub()) {
  const r = renderApp({ api, path });
  await waitFor(() => expect(headers()).toHaveLength(SETTINGS_SECTIONS.length));
  return r;
}

describe('Settings sections: collapsed by default, remembered per device', () => {
  it('a fresh device shows every header closed, each a button in a heading', async () => {
    await page();
    // In page order, and the list the seed and the devcheck helper key on is the same one.
    expect(headers().map((b) => b.getAttribute('aria-controls'))).toEqual(
      SETTINGS_SECTIONS.map((id) => `settings-panel-${id}`),
    );
    for (const id of SETTINGS_SECTIONS) {
      const b = header(id)!;
      expect(b.tagName).toBe('BUTTON');
      expect(b.parentElement?.tagName).toBe('H2');
      expect(b.getAttribute('aria-expanded')).toBe('false');
      expect(panel(id).hidden).toBe(true);
    }
    // Role queries skip a closed panel's content: nothing to tap in it.
    expect(screen.queryByRole('textbox', { name: 'New category' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export JSON' })).toBeNull();
  });

  it('opening one shows it, leaves the rest closed, and survives a remount', async () => {
    const user = userEvent.setup();
    const { unmount, api } = await page();
    await user.click(header('categories')!);
    expect(expanded('categories')).toBe('true');
    expect(screen.getByRole('textbox', { name: 'New category' })).toBeTruthy();
    expect(expanded('places')).toBe('false');
    expect(stored('categories')).toBe('1');
    expect(stored('places')).toBeNull();
    expectSectionFlagsMatch();
    unmount();

    await page('/settings', api);
    expect(expanded('categories')).toBe('true');
    expect(expanded('places')).toBe('false');
  });

  it('closing one is remembered too', async () => {
    localStorage.setItem(sectionOpenKey('data'), '1');
    const user = userEvent.setup();
    const { unmount, api } = await page();
    expect(expanded('data')).toBe('true');
    await user.click(header('data')!);
    expect(stored('data')).toBe('0');
    expectSectionFlagsMatch();
    unmount();
    await page('/settings', api);
    expect(expanded('data')).toBe('false');
  });

  it('Enter and Space toggle a focused header, and focus stays on it', async () => {
    const user = userEvent.setup();
    await page();
    header('preferences')!.focus();
    await user.keyboard('{Enter}');
    expect(expanded('preferences')).toBe('true');
    await user.keyboard(' ');
    expect(expanded('preferences')).toBe('false');
    expect(document.activeElement).toBe(header('preferences'));
  });

  it('a value other than "1" reads as closed', async () => {
    localStorage.setItem(sectionOpenKey('categories'), 'true');
    localStorage.setItem(sectionOpenKey('places'), '0');
    await page();
    expect(expanded('categories')).toBe('false');
    expect(expanded('places')).toBe('false');
  });

  it('blocked storage still renders every header, and a tap still opens for the visit', async () => {
    const ours = (key: string) => key.startsWith('aperture.settings.open.');
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (ours(key)) throw new DOMException('blocked', 'SecurityError');
      return getItem.call(this, key);
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, v) {
      if (ours(key)) throw new DOMException('blocked', 'SecurityError');
      return setItem.call(this, key, v);
    });
    const user = userEvent.setup();
    await page();
    expect(headers().every((b) => b.getAttribute('aria-expanded') === 'false')).toBe(true);
    await user.click(header('finances')!);
    expect(expanded('finances')).toBe('true');
  });

  it('two toggles in one tick: what shows and what is stored agree', async () => {
    await page();
    const b = header('flux')!;
    act(() => {
      b.click();
      b.click();
    });
    expect(expanded('flux')).toBe('false');
    expect(stored('flux')).toBe('0');
  });
});

describe('Settings sections: a collapse never loses work', () => {
  it('collapsing with focus in a field moves focus to the header and the blur-save runs', async () => {
    localStorage.setItem(sectionOpenKey('categories'), '1');
    const api = stub();
    const [first] = await api.listCategories();
    const user = userEvent.setup();
    await page('/settings', api);
    const rename = await screen.findByRole('textbox', { name: `Rename ${first!.label}` });
    await user.clear(rename);
    await user.type(rename, 'Renamed');
    expect(document.activeElement).toBe(rename);
    // fireEvent: a tap that doesn't take focus itself, as Safari's on a button.
    fireEvent.click(header('categories')!);
    expect(expanded('categories')).toBe('false');
    expect(document.activeElement).toBe(header('categories'));
    await waitFor(async () =>
      expect((await api.listCategories()).find((c) => c.id === first!.id)?.label).toBe('Renamed'),
    );
  });

  it('collapsing with focus in an untouched field writes nothing', async () => {
    localStorage.setItem(sectionOpenKey('preferences'), '1');
    const api = stub();
    const update = vi.spyOn(api, 'updateSettings');
    await page('/settings', api);
    const field = await screen.findByLabelText('Break (min)');
    act(() => field.focus());
    fireEvent.click(header('preferences')!);
    expect(document.activeElement).toBe(header('preferences'));
    await realWait(50); // a save starts a tick after its blur
    expect(update).not.toHaveBeenCalled();
  });

  it('typed text is still there after collapse and expand', async () => {
    localStorage.setItem(sectionOpenKey('places'), '1');
    const user = userEvent.setup();
    await page();
    await user.type(await screen.findByRole('textbox', { name: 'New place' }), 'Hardware');
    await user.click(header('places')!);
    await user.click(header('places')!);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'New place' }).value).toBe(
      'Hardware',
    );
  });

  it('a one-time token reveal is still there after collapse and expand', async () => {
    localStorage.setItem(sectionOpenKey('capture'), '1');
    const user = userEvent.setup();
    await page();
    await user.type(await screen.findByLabelText('New token for'), 'Phone');
    await user.click(screen.getByRole('button', { name: 'Make capture token' }));
    const shown = await screen.findByLabelText<HTMLInputElement>('Capture token');
    const token = shown.value;
    expect(token).toBeTruthy();
    await user.click(header('capture')!);
    await user.click(header('capture')!);
    expect(screen.getByLabelText<HTMLInputElement>('Capture token').value).toBe(token);
  });

  it('an error that lands while collapsed shows in the header; opened, the line shows', async () => {
    localStorage.setItem(sectionOpenKey('finances'), '1');
    const user = userEvent.setup();
    await page();
    const budget = await screen.findByRole('textbox', { name: 'Budget per period ($)' });
    await user.clear(budget);
    await user.type(budget, 'lots');
    // Collapsing moves focus out, so the field's blur check runs — and fails.
    fireEvent.click(header('finances')!);
    await waitFor(() => expect(header('finances')!.textContent).toContain('Not saved'));
    expect(header('finances')!.dataset.attention).toBe('danger');
    expect(screen.queryByRole('alert')).toBeNull(); // the line itself is in the closed panel
    await user.click(header('finances')!);
    expect(screen.getByRole('alert').textContent).toContain('Enter a dollar amount');
  });
});

describe('Settings sections: attention shows in the header', () => {
  it('a failed read flags a collapsed section, and Retry clears it', async () => {
    const api = stub();
    const real = api.listCategories.bind(api);
    let fail = true;
    api.listCategories = () => (fail ? Promise.reject(new Error('503')) : real());
    const user = userEvent.setup();
    await page('/settings', api);
    await waitFor(() => expect(header('categories')!.textContent).toContain('Didn’t load'));
    expect(expanded('categories')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fail = false;
    await user.click(header('categories')!);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(header('categories')!.textContent).not.toContain('Didn’t load'));
    expect(header('categories')!.dataset.attention).toBeUndefined();
  });

  it('the worst flag shows, with a count of the rest', async () => {
    renderWithProviders(
      <SettingsSection id="data" title="Data" summary="3 things">
        {/* Gold first, so "the first flag" and "the worst flag" differ. */}
        <Text tone="gold">
          <SectionFlag tone="gold" label="Heads up" />A warning.
        </Text>
        <Text tone="danger">
          <SectionFlag tone="danger" label="Broke" />
          An error.
        </Text>
      </SettingsSection>,
      { api: stub() },
    );
    const b = await screen.findByRole('button', { name: /^Data/ });
    await waitFor(() => expect(b.textContent).toContain('Broke +1'));
    expect(b.textContent).not.toContain('3 things'); // a flag replaces the summary
    expect(b.dataset.attention).toBe('danger');
    expect(b.dataset.flags).toBe('2');
  });

  it('with no flag the summary shows; the guard fails a toned line that has none', async () => {
    renderWithProviders(
      <SettingsSection id="data" title="Data" summary="3 things">
        <Text tone="gold">A warning.</Text>
      </SettingsSection>,
      { api: stub() },
    );
    const b = await screen.findByRole('button', { name: /^Data/ });
    expect(b.textContent).toContain('3 things');
    expect(b.dataset.attention).toBeUndefined();
    expect(() => expectSectionFlagsMatch()).toThrow(/1 danger\/gold line\(s\), 0 SectionFlag/);
    // The guard's own failure case is the point here; clear the page so setup.ts's run passes.
    document.body.innerHTML = '';
  });

  it('Calendar’s summary: none while settings load, “Not connected” with no account, else a count', async () => {
    const pending = stub();
    pending.getSettings = () => new Promise(() => {});
    const { unmount } = await page('/settings', pending);
    expect(header('calendar')!.textContent).toBe('Calendar');
    expectSectionFlagsMatch(); // setup.ts's guard only sees the last render
    unmount();

    await page('/settings', createStubClient({ seed: false, storageKey: `s-${Math.random()}` }));
    await waitFor(() => expect(header('calendar')!.textContent).toContain('Not connected'));
  });

  it('Fuel’s summary: today’s calories, never a later version’s; “No targets” only once read', async () => {
    const api = createStubClient({ seed: false, storageKey: `s-${Math.random()}` });
    const macros = { proteinG: 150, fatG: 60, carbsG: 200 };
    await api.setNutritionTargets({ effectiveFrom: '2099-01-01', cal: 2500, ...macros });
    const later = await page('/settings', api);
    await waitFor(() => expect(header('fuel')!.textContent).toBe('FuelNo targets'));
    expectSectionFlagsMatch(); // setup.ts's guard only sees the last render
    later.unmount();

    await api.setNutritionTargets({ effectiveFrom: '2026-01-01', cal: 2000, ...macros });
    const set = await page('/settings', api);
    await waitFor(() => expect(header('fuel')!.textContent).toBe('Fuel2,000 cal'));
    expectSectionFlagsMatch();
    set.unmount();

    const pending = stub();
    pending.getNutritionTargets = () => new Promise(() => {});
    const loading = await page('/settings', pending);
    await waitFor(() => expect(header('categories')!.textContent).toMatch(/\d+ categor/));
    expect(header('fuel')!.textContent).toBe('Fuel');
    expectSectionFlagsMatch();
    loading.unmount();

    const failed = stub();
    failed.getNutritionTargets = () => Promise.reject(new Error('503'));
    await page('/settings', failed);
    await waitFor(() => expect(header('fuel')!.textContent).toBe('FuelDidn’t load'));
  });

  it('a summary counts loaded data only — none while the read is pending or failed', async () => {
    const api = stub();
    api.listPlaces = () => new Promise(() => {});
    api.listScopedTokens = () => Promise.reject(new Error('503'));
    await page('/settings', api);
    await waitFor(() => expect(header('categories')!.textContent).toMatch(/\d+ categor/));
    expect(header('places')!.textContent).not.toMatch(/\d/);
    await waitFor(() => expect(header('capture')!.textContent).toContain('Didn’t load'));
    expect(header('capture')!.textContent).not.toMatch(/\d+ token/);
  });

  it('collapsed sections still read once each: the summary shares the body’s query', async () => {
    const api = stub();
    const cats = vi.spyOn(api, 'listCategories');
    const places = vi.spyOn(api, 'listPlaces');
    const tokens = vi.spyOn(api, 'listScopedTokens');
    const targets = vi.spyOn(api, 'getNutritionTargets');
    await page('/settings', api);
    await waitFor(() => expect(header('places')!.textContent).toMatch(/\d+ place/));
    await waitFor(() => expect(header('capture')!.textContent).toMatch(/\d+ token/));
    expect(cats).toHaveBeenCalledTimes(1);
    expect(places).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(header('fuel')!.textContent).toMatch(/ cal$|No targets$/));
    // One list per scope: Capture's, and Fuel's health tokens.
    expect(tokens.mock.calls.map(([scope]) => scope).sort()).toEqual(['capture', 'health']);
    expect(targets).toHaveBeenCalledTimes(1);
  });
});

describe('Settings sections: links open their section', () => {
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it.each(['flux', 'notifications', 'leetcode', 'calendar', 'places', 'fuel'] as const)(
    '/settings#%s opens that section for the visit, without storing it',
    async (id) => {
      Element.prototype.scrollIntoView = vi.fn();
      await page(`/settings#${id}`);
      await waitFor(() => expect(expanded(id)).toBe('true'));
      for (const other of SETTINGS_SECTIONS.filter((s) => s !== id))
        expect(expanded(other)).toBe('false');
      expect(stored(id)).toBeNull();
    },
  );

  it('a close after arriving is stored, and a second link to it opens it again', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    const { router } = await page('/settings#leetcode');
    await user.click(header('leetcode')!);
    expect(expanded('leetcode')).toBe('false');
    expect(stored('leetcode')).toBe('0');
    await act(() => router.navigate('/settings#leetcode'));
    await waitFor(() => expect(expanded('leetcode')).toBe('true'));
    expect(stored('leetcode')).toBe('0'); // still the user's own choice
  });

  it('Back to the entry it arrived on opens it again', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    const { router } = await page('/settings#leetcode');
    await user.click(header('leetcode')!);
    await act(() => router.navigate('/settings#flux'));
    await waitFor(() => expect(expanded('flux')).toBe('true'));
    await act(() => router.navigate(-1));
    await waitFor(() => expect(expanded('leetcode')).toBe('true'));
  });

  it('scrolls to the section on arrival, again once settings load, and on a second link', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const api = stub();
    const real = api.getSettings.bind(api);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    api.getSettings = async () => {
      await gate;
      return real();
    };
    const { router } = await page('/settings#leetcode', api);
    const onLeetcode = () =>
      scrolled.mock.contexts.filter((el) => el === document.getElementById('leetcode')).length;
    await waitFor(() => expect(onLeetcode()).toBeGreaterThanOrEqual(1));
    const before = onLeetcode();
    release();
    await waitFor(() => expect(onLeetcode()).toBeGreaterThan(before)); // the sections above grew
    const loaded = onLeetcode();
    await act(() => router.navigate('/settings#leetcode'));
    await waitFor(() => expect(onLeetcode()).toBeGreaterThan(loaded));
  });

  it('coming back from Google (?google=) opens Calendar', async () => {
    await page('/settings?google=connected');
    expect(expanded('calendar')).toBe('true');
    expect(within(panel('calendar')).queryByRole('alert')).toBeNull();
  });

  it('coming back with ?google=error says Google did not connect', async () => {
    await page('/settings?google=error');
    expect(expanded('calendar')).toBe('true');
    const alert = await within(panel('calendar')).findByRole('alert');
    expect(alert.textContent).toContain('Google didn’t connect');
  });
});

describe('Settings sections: while settings load, and when they fail', () => {
  it('every header shows while settings are still loading', async () => {
    const api = stub();
    api.getSettings = () => new Promise(() => {});
    await page('/settings', api);
    await userEvent.click(header('preferences')!);
    expect(within(panel('preferences')).getByText('Loading…')).toBeTruthy();
  });

  it('a failed settings read leaves out the five sections that need it', async () => {
    const api = stub();
    api.getSettings = () => Promise.reject(new Error('503'));
    renderApp({ api, path: '/settings' });
    await screen.findByText(/Couldn.t load your settings/);
    await waitFor(() =>
      expect(headers().map((b) => b.getAttribute('aria-controls'))).toEqual(
        ['categories', 'places', 'capture', 'notifications', 'fuel', 'data'].map(
          (id) => `settings-panel-${id}`,
        ),
      ),
    );
  });
});

// Each alert the Settings page can show, reached while its section is closed: the header says so. A flag the
// other Settings tests already reach (setup.ts's guard counts it at each test's end) isn't repeated here.
describe('Settings sections: every alert reaches its header', () => {
  const withStatus = (api: ApiClient, patch: Record<string, unknown>) => {
    const real = api.getGoogleStatus.bind(api);
    api.getGoogleStatus = async () => {
      const s = await real();
      return { ...s, accounts: s.accounts.map((a) => ({ ...a, ...patch })) };
    };
  };
  const reads: [string, SettingsSectionId[], string, (api: ApiClient) => void][] = [
    [
      'account status failed',
      ['calendar'],
      'Didn’t load',
      (api) => {
        api.getGoogleStatus = () => Promise.reject(new Error('503'));
      },
    ],
    [
      'an account needs reconnecting',
      ['calendar'],
      'Reconnect needed',
      (api) => withStatus(api, { reconnectRequired: true }),
    ],
    [
      'an account’s sync failed',
      ['calendar'],
      'Sync problem',
      (api) => withStatus(api, { lastPullError: 'quota' }),
    ],
    [
      'the calendar list failed',
      ['calendar'],
      'Didn’t load',
      (api) => {
        api.listGoogleCalendars = () => Promise.reject(new Error('503'));
      },
    ],
    [
      'Rolls failed',
      ['flux', 'leetcode'],
      'Didn’t load',
      (api) => {
        api.listRolls = () => Promise.reject(new Error('503'));
      },
    ],
    [
      'Fuel targets failed',
      ['fuel'],
      'Didn’t load',
      (api) => {
        api.getNutritionTargets = () => Promise.reject(new Error('503'));
      },
    ],
    [
      'food rules failed',
      ['fuel'],
      'Didn’t load',
      (api) => {
        api.getNutritionProfile = () => Promise.reject(new Error('503'));
      },
    ],
    [
      'token lists failed',
      ['capture', 'fuel'],
      'Didn’t load',
      (api) => {
        api.listScopedTokens = () => Promise.reject(new Error('503'));
      },
    ],
  ];
  // One it(), not it.each: the devcheck's off-dev row names this title (matrix.ts matches a plain call).
  it('each failed read and account warning reaches its closed header', async () => {
    for (const [what, ids, label, arrange] of reads) {
      const api = stub();
      arrange(api);
      const { unmount } = await page('/settings', api);
      for (const id of ids) {
        await waitFor(() => expect(header(id)!.textContent, what).toContain(label));
        expect(expanded(id), what).toBe('false');
      }
      expectSectionFlagsMatch(); // setup.ts's guard only sees the last render
      unmount();
    }
  });

  it.each([
    [
      'Flux',
      'flux',
      async (user: ReturnType<typeof userEvent.setup>) => {
        const roll = within(panel('flux')).getByRole<HTMLSelectElement>('combobox', {
          name: 'Count sessions as reps of',
        });
        const other = [...roll.options].find((o) => o.value && o.value !== roll.value)!;
        await user.selectOptions(roll, other.value);
      },
    ],
    [
      'LeetCode',
      'leetcode',
      async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(
          within(panel('leetcode')).getByRole('checkbox', { name: /I have LeetCode Premium/ }),
        );
      },
    ],
  ] as const)('a refused %s save shows in its closed header', async (_, id, arrange) => {
    localStorage.setItem(sectionOpenKey(id), '1');
    const api = stub();
    api.updateSettings = () => Promise.reject(new Error('503'));
    const user = userEvent.setup();
    await page('/settings', api);
    await waitFor(() => expect(within(panel(id)).queryByText('Loading…')).toBeNull());
    await waitFor(() =>
      expect(
        within(panel(id))
          .queryByRole('combobox', { name: /reps of/ })
          ?.hasAttribute('disabled'),
      ).toBe(false),
    );
    await arrange(user);
    await within(panel(id)).findByText(/Couldn.t save that/);
    await user.click(header(id)!);
    expect(header(id)!.textContent).toContain('Not saved');
  });

  it('a refused copy in the Places Shortcut steps shows in the closed header', async () => {
    localStorage.setItem(sectionOpenKey('places'), '1');
    const user = userEvent.setup(); // installs its own clipboard — ours after it
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('denied')) },
      configurable: true,
    });
    await page();
    await user.click(await screen.findByRole('button', { name: 'Set up the iPhone Shortcut' }));
    await user.click(screen.getByRole('button', { name: 'Copy URL' }));
    await screen.findByText('Couldn’t copy — select it and copy by hand.');
    await user.click(header('places')!);
    expect(header('places')!.textContent).toContain('Not done');
  });
});
