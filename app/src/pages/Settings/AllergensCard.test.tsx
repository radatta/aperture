import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FoodInput } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderWithProviders } from '../../test/utils';
import { useFuelTargets } from '../../data/hooks/useFuel';
import { AllergensCard } from './AllergensCard';

const stub = () => createStubClient({ seed: false, storageKey: `allergens-${Math.random()}` });
const food = (name: string, over: Partial<FoodInput> = {}): FoodInput => ({
  name,
  basis: 'per_serving',
  cal: 200,
  proteinG: 10,
  fatG: 5,
  carbsG: 20,
  allergens: null,
  ...over,
});
const rows = async () =>
  within(await screen.findByRole('list', { name: 'Foods missing allergens' })).getAllByRole(
    'listitem',
  );
const left = async (api: ReturnType<typeof stub>) =>
  (await api.searchFoods({ needsAllergens: true })).map((f) => f.name);

describe('Settings › Fuel: foods missing allergens', () => {
  it('lists them usuals first; None saves in one tap, and the row stays put so the next one can’t be hit', async () => {
    const api = stub();
    await api.upsertFood(food('Sample apple'));
    await api.upsertFood(food('Sample wrap', { isUsual: true, usualOrder: 1 }));
    await api.upsertFood(food('Sample done', { allergens: [] }));
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    expect((await rows()).map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^Sample wrap/),
      expect.stringMatching(/^Sample apple/),
    ]);
    screen.getByText(/never suggests a food on this list/);
    await user.dblClick(screen.getByRole('button', { name: 'None for Sample wrap' }));
    await waitFor(async () => expect(await left(api)).toEqual(['Sample apple']));
    await waitFor(async () =>
      expect((await rows())[0]!.textContent).toContain('Saved: no allergens'),
    );
    expect((await rows())[1]!.textContent).toMatch(/^Sample apple/);
    const change = screen.getByRole('button', { name: 'Change tags for Sample wrap' });
    expect(document.activeElement).toBe(change);
  });

  it('tags: typed and saved, shown as stored, changed again from the same row', async () => {
    const api = stub();
    const made = (await api.upsertFood(food('Sample dip'))).food;
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    await user.click(await screen.findByRole('button', { name: 'Add tags for Sample dip' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const add = screen.getByRole('button', { name: 'Add tags for Sample dip' });
    expect(document.activeElement).toBe(add);
    await user.click(add);
    const field = screen.getByLabelText('Allergen tags, comma-separated');
    expect(document.activeElement).toBe(field);
    await user.click(screen.getByRole('button', { name: 'Save tags' }));
    expect(screen.getByRole('alert').textContent).toContain('Type at least one tag, or tap None.');
    await user.type(field, 'Allergen X, allergen y{Enter}');
    await waitFor(async () =>
      expect((await rows())[0]!.textContent).toContain('Saved: allergen_x, allergen_y'),
    );
    const [now] = await api.searchFoods({ query: 'dip' });
    expect(now).toEqual({
      ...made,
      allergens: ['allergen_x', 'allergen_y'],
      updatedAt: now!.updatedAt,
    });
    await user.click(screen.getByRole('button', { name: 'Change tags for Sample dip' }));
    expect(screen.getByLabelText<HTMLInputElement>('Allergen tags, comma-separated').value).toBe(
      'allergen_x, allergen_y',
    );
    await user.click(screen.getByRole('button', { name: 'None for Sample dip' }));
    await waitFor(async () =>
      expect((await api.searchFoods({ query: 'dip' }))[0]!.allergens).toEqual([]),
    );
  });

  it('tags set on another device first: None leaves them, shows them, and replaces them only when chosen again', async () => {
    const api = stub();
    const { food: dip } = await api.upsertFood(food('Sample dip'));
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    const none = await screen.findByRole('button', { name: 'None for Sample dip' });
    await api.setFoodAllergens(dip.id, ['allergen_x'], null);
    await user.click(none);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'changed somewhere else since: allergen_x',
      ),
    );
    const stored = async () => (await api.searchFoods({ query: 'dip' }))[0]!.allergens;
    expect(await stored()).toEqual(['allergen_x']);
    expect((await rows())[0]!.textContent).toContain('Saved: allergen_x');
    const change = screen.getByRole('button', { name: 'Change tags for Sample dip' });
    expect(document.activeElement).toBe(change);
    await user.click(change);
    await user.click(screen.getByRole('button', { name: 'None for Sample dip' }));
    await waitFor(async () => expect(await stored()).toEqual([]));
  });

  it('the row never leaves while the save’s reads come back in any order: the message and the focus survive', async () => {
    const api = stub();
    const { food: dip } = await api.upsertFood(food('Sample dip'));
    await api.upsertFood(food('Sample zed'));
    const real = api.getNutritionTargets.bind(api);
    api.getNutritionTargets = async (...a) => {
      await new Promise((r) => setTimeout(r, 50)); // later than the list's own read
      return real(...a);
    };
    // Settings › Fuel reads the targets beside the card, and a save waits for every read it sets off.
    function Both() {
      const targets = useFuelTargets();
      return targets.data === undefined ? null : <AllergensCard />;
    }
    const user = userEvent.setup();
    renderWithProviders(<Both />, { api });
    const none = await screen.findByRole('button', { name: 'None for Sample dip' });
    await api.setFoodAllergens(dip.id, ['allergen_x'], null);
    const counts = new Set<number>();
    const seen = new MutationObserver(() => counts.add(document.querySelectorAll('li').length));
    seen.observe(document.body, { childList: true, subtree: true });
    await user.click(none);
    await screen.findByText('Saved: allergen_x');
    seen.disconnect();
    expect([...counts]).toEqual([2]);
    screen.getByText(/changed somewhere else since: allergen_x/);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Change tags for Sample dip' }),
    );
  });

  it.each(['None', 'typed tags'])(
    'a save by %s that lands while the next food’s tags are typed leaves the typing alone',
    async (by) => {
      const api = stub();
      await api.upsertFood(food('Sample apple'));
      await api.upsertFood(food('Sample dip'));
      const real = api.setFoodAllergens.bind(api);
      let land = () => {};
      vi.spyOn(api, 'setFoodAllergens').mockImplementation(async (...a) => {
        await new Promise<void>((r) => (land = r));
        return real(...a);
      });
      const user = userEvent.setup();
      renderWithProviders(<AllergensCard />, { api });
      const none = await screen.findByRole('button', { name: 'None for Sample apple' });
      if (by === 'None') await user.click(none);
      else {
        await user.click(screen.getByRole('button', { name: 'Add tags for Sample apple' }));
        await user.keyboard('allergen_y{Enter}');
      }
      await user.click(screen.getByRole('button', { name: 'Add tags for Sample dip' }));
      await user.keyboard('aller');
      land();
      await screen.findByText(by === 'None' ? 'Saved: no allergens' : 'Saved: allergen_y');
      await user.keyboard('gen_x');
      const form = within(screen.getByRole('form', { name: 'Allergens of Sample dip' }));
      expect(form.getByLabelText<HTMLInputElement>(/^Allergen tags/).value).toBe('allergen_x');
    },
  );

  it('the form can’t open while None is saving, so its save never wipes typed tags', async () => {
    const api = stub();
    await api.upsertFood(food('Sample dip'));
    const real = api.setFoodAllergens.bind(api);
    let land = () => {};
    vi.spyOn(api, 'setFoodAllergens').mockImplementation(async (...a) => {
      await new Promise<void>((r) => (land = r));
      return real(...a);
    });
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    await user.click(await screen.findByRole('button', { name: 'None for Sample dip' }));
    await user.click(screen.getByRole('button', { name: 'Add tags for Sample dip' }));
    expect(screen.queryByLabelText('Allergen tags, comma-separated')).toBeNull();
    land();
    await waitFor(async () =>
      expect((await rows())[0]!.textContent).toContain('Saved: no allergens'),
    );
  });

  it('a save that fails keeps the text and says why', async () => {
    const api = stub();
    await api.upsertFood(food('Sample dip'));
    vi.spyOn(api, 'setFoodAllergens').mockRejectedValueOnce(new Error('Server said no'));
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    await user.click(await screen.findByRole('button', { name: 'Add tags for Sample dip' }));
    const field = screen.getByLabelText<HTMLInputElement>('Allergen tags, comma-separated');
    await user.type(field, 'x'.repeat(41));
    await user.click(screen.getByRole('button', { name: 'Save tags' }));
    expect(screen.getByRole('alert').textContent).toContain('A tag can have up to 40 characters.');
    await user.clear(field);
    await user.type(field, 'allergen_x');
    await user.click(screen.getByRole('button', { name: 'Save tags' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Server said no'));
    expect(field.value).toBe('allergen_x');
    expect(await left(api)).toEqual(['Sample dip']);
  });

  it('nothing missing: says so; a full page says more appear; a failed read offers Retry', async () => {
    const empty = renderWithProviders(<AllergensCard />, { api: stub() });
    await screen.findByText('None. Every food in your library has its allergens set.');
    empty.unmount();

    const many = stub();
    for (let i = 0; i < 51; i++) await many.upsertFood(food(`Sample ${i}`));
    const full = renderWithProviders(<AllergensCard />, { api: many });
    await screen.findByText('Showing the first 50. More appear as you fix these.');
    expect(await rows()).toHaveLength(50);
    full.unmount();

    const down = stub();
    vi.spyOn(down, 'searchFoods').mockRejectedValue(new Error('down'));
    renderWithProviders(<AllergensCard />, { api: down });
    await screen.findByText('Couldn’t load these foods.');
  });
});
