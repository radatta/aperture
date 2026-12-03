import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiClient } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { Text } from '../../components/Text';
import { renderApp, renderWithProviders } from '../../test/utils';
import { expectSectionFlagsMatch } from '../../test/settingsSections';
import { SETTINGS_SECTIONS, sectionOpenKey, SettingsSection } from './SettingsSection';
import type { SettingsSectionId } from './SettingsSection';

// The collapse itself, unseeded: every other Settings test opens every section first (test/settingsSections).
beforeEach(() => localStorage.clear());
afterEach(() => expectSectionFlagsMatch());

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
  it('a fresh device shows ten closed headers, each a button in a heading', async () => {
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
        <Text tone="gold">A warning.</Text>
      </SettingsSection>,
      { api: stub() },
    );
    const b = await screen.findByRole('button', { name: /^Data/ });
    expect(b.textContent).toContain('3 things'); // no flag: the summary
    expect(() => expectSectionFlagsMatch()).toThrow(/1 danger\/gold line\(s\), 0 SectionFlag/);
    // The guard's own failure case is the point here; clear the page so afterEach's run passes.
    document.body.innerHTML = '';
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
    await page('/settings', api);
    await waitFor(() => expect(header('places')!.textContent).toMatch(/\d+ place/));
    await waitFor(() => expect(header('capture')!.textContent).toMatch(/\d+ token/));
    expect(cats).toHaveBeenCalledTimes(1);
    expect(places).toHaveBeenCalledTimes(1);
    expect(tokens).toHaveBeenCalledTimes(1);
  });
});

describe('Settings sections: links open their section', () => {
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it.each(['flux', 'notifications', 'leetcode', 'calendar', 'places'] as const)(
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

  it('coming back from Google (?google=) opens Calendar', async () => {
    await page('/settings?google=connected');
    expect(expanded('calendar')).toBe('true');
  });
});

describe('Settings sections: while settings load, and when they fail', () => {
  it('ten headers show while settings are still loading', async () => {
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
        ['categories', 'places', 'capture', 'notifications', 'data'].map(
          (id) => `settings-panel-${id}`,
        ),
      ),
    );
  });
});
