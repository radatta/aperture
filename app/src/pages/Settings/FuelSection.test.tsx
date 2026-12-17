import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fuelLibraryFixtureMd, fuelSeedFixture, FX_ALLERGEN } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { openAllSettingsSections } from '../../test/settingsSections';
import { renderWithProviders } from '../../test/utils';
import { FuelSection } from './FuelSection';

beforeEach(() => {
  globalThis.localStorage?.clear();
  openAllSettingsSections();
});

const stub = () => createStubClient({ seed: false, storageKey: `fuel-settings-${Math.random()}` });
const alerts = () =>
  screen
    .getAllByRole('alert')
    .map((a) => a.textContent)
    .join(' ');
// Closed by its header, as a collapse leaves it: what went wrong must still show there.
async function closedHeader(user: ReturnType<typeof userEvent.setup>) {
  const b = screen.getByRole('button', { name: /^Fuel/ });
  await user.click(b);
  expect(b.getAttribute('aria-expanded')).toBe('false');
  return b.textContent;
}

describe('Settings › Fuel: targets', () => {
  it('first targets need all four macros: says so inline and keeps the numbers', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await screen.findByText(/No targets yet/);
    await user.type(screen.getByLabelText('Cal'), '2000');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    await waitFor(() => expect(alerts()).toMatch(/need cal, protein, fat and carbs/));
    expect(screen.getByLabelText<HTMLInputElement>('Cal').value).toBe('2000');
    expect((await api.getNutritionTargets()).versions).toHaveLength(0);
    expect(await closedHeader(user)).toBe('FuelNot saved');
  });

  it('refuses a non-number before sending', async () => {
    const api = stub();
    const set = vi.spyOn(api, 'setNutritionTargets');
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await screen.findByText(/No targets yet/);
    await user.type(screen.getByLabelText('Protein g'), 'lots');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    expect(alerts()).toMatch(/Protein g must be a number/);
    expect(set).not.toHaveBeenCalled();
  });

  it('a number over the cap is refused in the form’s words', async () => {
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api: stub() });
    await screen.findByText(/No targets yet/);
    await user.type(screen.getByLabelText('Protein g'), '99999');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    await waitFor(() => expect(alerts()).toMatch(/protein must be a number from 0 to/));
    expect(alerts()).not.toMatch(/proteinG/);
  });

  it('saves a version, lists it, and a later version carries blank numbers over', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await screen.findByText(/No targets yet/);
    for (const [label, v] of [
      ['Cal', '2000'],
      ['Protein g', '150'],
      ['Fat g', '60'],
      ['Carbs g', '200'],
      ['Steps', '8000'],
    ])
      await user.type(screen.getByLabelText(label!), v!);
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    await screen.findByText(
      /Today: 2,000 cal · 150 g protein · 60 g fat · 200 g carbs · 8,000 steps/,
    );
    // Only the space after a dot can break: no line starts with a dot or splits a number from its word.
    expect(screen.getByText(/^Today:/).textContent).toBe(
      'Today: 2,000_cal_· 150_g_protein_· 60_g_fat_· 200_g_carbs_· 8,000_steps'.replaceAll(
        '_',
        '\u00a0',
      ),
    );
    expect(screen.getByLabelText<HTMLInputElement>('Cal').value).toBe('');
    expect(
      within(screen.getByRole('list', { name: 'Target versions' })).getAllByRole('listitem'),
    ).toHaveLength(1);

    const date = screen.getByLabelText<HTMLInputElement>('Starting');
    fireEvent.change(date, { target: { value: '2099-01-01' } }); // jsdom's date input takes no typing
    await user.type(screen.getByLabelText('Protein g'), '160');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    await waitFor(() =>
      expect(screen.getByText(/2099-01-01/).closest('li')!.textContent).toMatch(
        /2,000\scal\s· 160\sg\sprotein\s· 60\sg\sfat/,
      ),
    );
    const { versions } = await api.getNutritionTargets();
    expect(versions.map((v) => v.proteinG).sort()).toEqual([150, 160]);
  });

  it('the Flux days field saves through the targets set as the goal, never as steps (T53)', async () => {
    const api = stub();
    await api.setNutritionTargets({
      effectiveFrom: '2026-01-01',
      cal: 2000,
      proteinG: 150,
      fatG: 60,
      carbsG: 200,
      steps: 8000,
    });
    const set = vi.spyOn(api, 'setNutritionTargets');
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await screen.findByText(/Today: 2,000 cal/);
    const field = screen.getByLabelText<HTMLInputElement>('Flux days a week');
    await user.type(field, '8');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    expect(alerts()).toMatch(/Flux days a week must be a whole number from 0 to 7/);
    expect(field.value).toBe('8');
    // A negative gets the goal's own message, not the generic one.
    await user.clear(field);
    await user.type(field, '-1');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    expect(alerts()).toMatch(/Flux days a week must be a whole number from 0 to 7/);
    expect(set).not.toHaveBeenCalled();

    await user.clear(field);
    await user.type(field, '3');
    await user.click(screen.getByRole('button', { name: 'Save targets' }));
    await screen.findByText(/Today: .*8,000 steps · Flux 3 days a week/);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0]).toMatchObject({ fluxDaysPerWeek: 3 });
    expect(set.mock.calls[0]![0]).not.toHaveProperty('steps');
    expect((await api.getNutritionTargets()).live?.fluxDaysPerWeek).toBe(3);
  });

  it('a calorie minimum: refused above the target with the number kept, saved on its line, 0 turns it off', async () => {
    const api = stub();
    await api.setNutritionTargets({
      effectiveFrom: '2026-01-01',
      cal: 2000,
      proteinG: 120,
      fatG: 60,
      carbsG: 220,
    });
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    const line = await screen.findByText(/Today: 2,000 cal/);
    expect(line.textContent).not.toMatch(/minimum/);
    const field = screen.getByLabelText<HTMLInputElement>('Minimum cal');
    const save = async (v: string) => {
      await user.clear(field);
      await user.type(field, v);
      await user.click(screen.getByRole('button', { name: 'Save targets' }));
    };
    await save('1500.5');
    expect(alerts()).toMatch(/Minimum cal must be a whole number/);
    await save('2100');
    await waitFor(() =>
      expect(alerts()).toMatch(/The minimum \(2,100\) is above the calorie target \(2,000\)/),
    );
    expect(field.value).toBe('2100');
    await save('1500');
    await screen.findByText(/Today: .*220 g carbs.*minimum 1,500 cal/);
    expect((await api.getNutritionTargets()).live?.calFloor).toBe(1500);
    await save('0');
    await waitFor(() => expect(screen.getByText(/Today:/).textContent).not.toMatch(/minimum/));
  });

  it('removes a version after a confirm', async () => {
    const api = stub();
    await api.setNutritionTargets({
      effectiveFrom: '2026-01-01',
      cal: 2000,
      proteinG: 150,
      fatG: 60,
      carbsG: 200,
    });
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'Remove targets from 2026-01-01' }));
    expect(screen.getByText(/go back to the version before it/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await screen.findByText(/No targets yet/);
    expect((await api.getNutritionTargets()).versions).toHaveLength(0);
  });

  it('a failed remove says so in the row and the closed header', async () => {
    const api = stub();
    await api.setNutritionTargets({
      effectiveFrom: '2026-01-01',
      cal: 2000,
      proteinG: 150,
      fatG: 60,
      carbsG: 200,
    });
    vi.spyOn(api, 'deleteNutritionTargets').mockRejectedValue(new Error('Server said no'));
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'Remove targets from 2026-01-01' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await screen.findByText(/Couldn’t remove — Server said no/);
    expect(await closedHeader(user)).toBe('FuelNot done');
  });

  it('a failed read shows the load error, never "no targets"', async () => {
    const api = stub();
    vi.spyOn(api, 'getNutritionTargets').mockRejectedValue(new Error('down'));
    renderWithProviders(<FuelSection />, { api });
    await screen.findByText('Couldn’t load your targets.');
    expect(screen.queryByText(/No targets yet/)).toBeNull();
  });
});

describe('Settings › Fuel: food rules', () => {
  it('saves allergen tags folded and deduped, and the notes', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    const tags = await screen.findByLabelText('Allergen tags, comma-separated');
    await user.type(tags, `${FX_ALLERGEN.toUpperCase()}, allergen_y ,, ${FX_ALLERGEN}`);
    await user.type(screen.getByLabelText('Diet notes'), 'Synthetic rule');
    await user.click(screen.getByRole('button', { name: 'Save rules' }));
    await screen.findByText('Saved');
    const p = await api.getNutritionProfile();
    expect(p.allergens).toEqual([FX_ALLERGEN, 'allergen_y']);
    expect(p.dietNotes).toBe('Synthetic rule');
  });

  it('a failed save keeps the draft and says why', async () => {
    const api = stub();
    vi.spyOn(api, 'setNutritionProfile').mockRejectedValue(new Error('Server said no'));
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.type(await screen.findByLabelText('Diet notes'), 'Keep me');
    await user.click(screen.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(alerts()).toMatch(/Server said no/));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Diet notes').value).toBe('Keep me');
    expect(await closedHeader(user)).toBe('FuelNot saved');
  });
});

describe('Settings › Fuel: import', () => {
  it('Check is a dry run; Import writes; a second check finds nothing new', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    const box = await screen.findByLabelText('Or paste it');
    await user.click(box);
    await user.paste(fuelLibraryFixtureMd());
    await user.click(screen.getByRole('button', { name: 'Check' }));

    const check = await screen.findByRole('region', { name: 'Import check' });
    expect(check.textContent).toMatch(/Food library — nothing written yet/);
    expect(check.textContent).toMatch(/Foods: 2 new, 0 updated, 0 unchanged/);
    expect(check.textContent).toMatch(/1 food had no serving unit/);
    expect(check.textContent).toMatch(new RegExp(`Allergen tags in the file: ${FX_ALLERGEN}`));
    expect(check.textContent).toMatch(/1 row skipped/);
    expect(check.textContent).toMatch(/a macro is missing/);
    expect(await api.searchFoods({ query: 'Sample' })).toHaveLength(0);
    expect(await closedHeader(user)).toMatch(/^FuelCheck the import/);
    await user.click(screen.getByRole('button', { name: /^Fuel/ }));

    await user.click(screen.getByRole('button', { name: 'Import' }));
    const done = await screen.findByRole('region', { name: 'Import result' });
    expect(done.textContent).toMatch(/Foods: 2 new/);
    expect(done.textContent).toMatch(/1 row skipped/);
    expect(document.activeElement).toBe(done);
    expect(await closedHeader(user)).toBe('FuelNo targets');
    await user.click(screen.getByRole('button', { name: /^Fuel/ }));
    expect(await api.searchFoods({ query: 'Sample' })).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Check' }));
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Import check' }).textContent).toMatch(
        /Foods: 0 new, 0 updated, 2 unchanged/,
      ),
    );
  });

  it('an import that ends while another field is typed in leaves the focus there', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste(fuelLibraryFixtureMd());
    await user.click(screen.getByRole('button', { name: 'Check' }));
    const go = await screen.findByRole('button', { name: 'Import' });
    const real = api.importFuel.bind(api);
    let land = () => {};
    vi.spyOn(api, 'importFuel').mockImplementation(async (c) => {
      await new Promise<void>((r) => (land = r));
      return real(c);
    });
    await user.click(go);
    const notes = screen.getByLabelText('Diet notes');
    await user.click(notes);
    land();
    await screen.findByRole('region', { name: 'Import result' });
    expect(document.activeElement).toBe(notes);
  });

  it('a checked food on the allergen list warns in the check and the closed header', async () => {
    const api = stub();
    await api.setNutritionProfile({ allergens: [FX_ALLERGEN] });
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste(fuelLibraryFixtureMd());
    await user.click(screen.getByRole('button', { name: 'Check' }));
    const check = await screen.findByRole('region', { name: 'Import check' });
    within(check).getByText(/which is on the profile's allergen list/);
    within(check).getByText(/allergens not published/);
    // Those two, the serving-unit note and the skipped rows: each gold line has its own flag.
    expect(await closedHeader(user)).toBe('FuelCheck the import +3');
  });

  it('an allergen save that fails flags the closed header', async () => {
    const api = stub();
    await api.upsertFood({
      name: 'Sample dip',
      basis: 'per_serving',
      cal: 100,
      proteinG: 1,
      fatG: 1,
      carbsG: 1,
      allergens: null,
    });
    vi.spyOn(api, 'setFoodAllergens').mockRejectedValueOnce(new Error('Server said no'));
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByRole('button', { name: 'None for Sample dip' }));
    await screen.findByText('Server said no');
    expect(await closedHeader(user)).toContain('Not saved');
  });

  it('a seed export imports days and entries in chunks', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste(JSON.stringify(fuelSeedFixture('2026-01-05')));
    await user.click(screen.getByRole('button', { name: 'Check' }));
    const check = await screen.findByRole('region', { name: 'Import check' });
    expect(check.textContent).toMatch(/Fuel export/);
    await user.click(screen.getByRole('button', { name: 'Import' }));
    const done = await screen.findByRole('region', { name: 'Import result' });
    expect(done.textContent).toMatch(/Entries: [1-9]\d* new/);
    const day = await api.getFuelDay({ day: '2026-01-05' });
    expect(day.entries.length).toBeGreaterThan(0);
  });

  it('unreadable text blocks with an inline error and keeps the text', async () => {
    const api = stub();
    const imp = vi.spyOn(api, 'importFuel');
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste('not json at all');
    await user.click(screen.getByRole('button', { name: 'Check' }));
    await waitFor(() => expect(alerts().length).toBeGreaterThan(0));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Or paste it').value).toBe('not json at all');
    expect(imp).not.toHaveBeenCalled();
    expect(await closedHeader(user)).toBe('FuelImport problem');
  });

  it('a chunk that fails mid-import says where it stopped and keeps what landed', async () => {
    const api = stub();
    const real = api.importFuel.bind(api);
    let calls = 0;
    vi.spyOn(api, 'importFuel').mockImplementation(async (c) => {
      if (!c.dryRun && ++calls === 2) throw new Error('Network down');
      return real(c);
    });
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste(JSON.stringify(fuelSeedFixture('2026-01-05')));
    await user.click(screen.getByRole('button', { name: 'Check' }));
    await screen.findByRole('region', { name: 'Import check' });
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(alerts()).toMatch(/Stopped at part 2 of \d+: Network down/));
    expect(alerts()).toMatch(/Import again is safe/);
  });
});

describe('Settings › Fuel: import in flight', () => {
  it('a second Import or a Check while a part is in flight sends nothing', async () => {
    const api = stub();
    const real = api.importFuel.bind(api);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const imp = vi.spyOn(api, 'importFuel').mockImplementation(async (c) => {
      if (!c.dryRun) await gate;
      return real(c);
    });
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.click(await screen.findByLabelText('Or paste it'));
    await user.paste(fuelLibraryFixtureMd());
    await user.click(screen.getByRole('button', { name: 'Check' }));
    await screen.findByRole('region', { name: 'Import check' });
    const dryCalls = imp.mock.calls.length;
    const button = screen.getByRole('button', { name: 'Import' });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(/Importing part 1 of/);
    await user.click(screen.getByRole('button', { name: 'Check' }));
    expect(imp.mock.calls.filter(([c]) => !c.dryRun)).toHaveLength(1);
    expect(imp.mock.calls.length).toBe(dryCalls + 1);
    release();
    await screen.findByRole('region', { name: 'Import result' });
    expect(imp.mock.calls.filter(([c]) => !c.dryRun)).toHaveLength(1);
  });
});

describe('Settings › Fuel: health token', () => {
  it('makes a health token that is listed apart from capture tokens', async () => {
    const api = stub();
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api });
    await user.type(await screen.findByLabelText('New health token for'), 'iPhone');
    await user.click(screen.getByRole('button', { name: 'Make health token' }));
    const field = await screen.findByLabelText<HTMLInputElement>('Health token');
    expect(field.value).toMatch(/^aph_/);
    expect(await api.listScopedTokens('health')).toHaveLength(1);
    expect(await api.listScopedTokens('capture')).toHaveLength(0);
  });

  it('the Shortcut recipe gives the steps URL', async () => {
    const user = userEvent.setup();
    renderWithProviders(<FuelSection />, { api: stub() });
    await user.click(await screen.findByRole('button', { name: /Set up the steps Shortcut/ }));
    expect(screen.getByText(`${window.location.origin}/api/steps`)).toBeTruthy();
  });
});
