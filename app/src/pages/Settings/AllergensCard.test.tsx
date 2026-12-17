import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FoodInput } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderWithProviders } from '../../test/utils';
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

  it('a save that fails keeps the text and says why', async () => {
    const api = stub();
    await api.upsertFood(food('Sample dip'));
    vi.spyOn(api, 'setFoodAllergens').mockRejectedValueOnce(new Error('Server said no'));
    const user = userEvent.setup();
    renderWithProviders(<AllergensCard />, { api });
    await user.click(await screen.findByRole('button', { name: 'Add tags for Sample dip' }));
    const field = screen.getByLabelText<HTMLInputElement>('Allergen tags, comma-separated');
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
