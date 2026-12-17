import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager } from '@tanstack/react-query';
import type { FuelWriteResult } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderApp, timersAdopted } from '../../test/utils';

// A dish on the Fuel page (T35), over the stub's seeded "Demo breakfast bowl": 200 g yogurt, 1 oat bar, 50 g rice.

beforeEach(() => globalThis.localStorage?.clear());
afterEach(() => focusManager.setFocused(undefined));

const RICE = 'Sample rice, cooked (g)';
const YOGURT = 'Sample yogurt (g)';
const BAR = 'Sample oat bar (servings)';

// The day open with one dish logged, and its sheet.
async function openDish(amount = 1) {
  const api = createStubClient({ seed: true, storageKey: `dish-${Math.random()}` });
  const [dish] = await api.searchFoods({ query: 'breakfast bowl' });
  const { created } = await api.logFood({ items: [{ foodId: dish!.id, amount, unit: 'serving' }] });
  const id = created[0]!;
  const r = renderApp({ api, path: '/fuel' });
  await timersAdopted();
  const user = userEvent.setup();
  const row = await screen.findByRole('button', { name: /^Demo breakfast bowl/ });
  await user.click(row);
  const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
  const field = (label: string) => within(sheet).getByLabelText<HTMLInputElement>(label);
  const press = (name: string) => user.click(within(sheet).getByRole('button', { name }));
  const retype = async (label: string, v: string) => {
    await user.clear(field(label));
    if (v) await user.type(field(label), v);
  };
  const entry = async () => (await api.getFuelDay()).entries.find((e) => e.id === id)!;
  return { ...r, api, id, user, row, sheet, field, press, retype, entry };
}

describe('Fuel page — a dish', () => {
  it('is one row with its ingredients under it, counted once; its sheet types no macros', async () => {
    const { row, sheet, field } = await openDish();
    expect(row.getAttribute('aria-label')).toMatch(
      /^Demo breakfast bowl, 1 serving, 3 ingredients: 420 cal/,
    );
    const list = screen.getByRole('list', { name: 'Food entries' });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    const parts = within(list).getByRole('list', { name: 'Ingredients of Demo breakfast bowl' });
    expect(
      within(parts)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Sample yogurt · 200 g160',
      'Sample oat bar · 1 serving200',
      'Sample rice, cooked · 50 g60',
    ]);
    expect(screen.getByText('1 entry')).toBeTruthy();
    expect(document.activeElement).toBe(sheet); // no keyboard on a row tap
    expect([YOGURT, BAR, RICE].map((l) => field(l).value)).toEqual(['200', '1', '50']);
    expect(within(sheet).queryByLabelText(/Protein/)).toBeNull();
  });

  it('a changed ingredient saves alone; the sheet stays, the totals follow, the saved dish doesn’t move', async () => {
    // A third of a serving: 66.66… g shows as 66.67 and must not be written back.
    const { api, id, sheet, retype, press, entry, field } = await openDish(1 / 3);
    const spy = vi.spyOn(api, 'updateFoodEntry');
    const before = (await entry()).ingredients!;
    await retype(RICE, '100');
    await press('Save');
    await within(sheet).findByText('Saved');
    const rice = before[2]!;
    expect(spy.mock.calls).toEqual([
      [expect.any(String), id, { ingredients: { set: [{ id: rice.id, amount: 100 }] } }],
    ]);
    const after = await entry();
    expect(after.ingredients!.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(after.ingredients![2]).toMatchObject({ amount: 100, cal: 120 });
    await within(sheet).findByText(/^240 cal/);
    expect(field(RICE).value).toBe('100');
    const [dish] = await api.searchFoods({ query: 'breakfast bowl' });
    expect(dish!.cal).toBe(420);
    await press('Save'); // nothing touched: nothing sent
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a new dish amount scales the rest and keeps a line typed in the same save', async () => {
    const { sheet, retype, press, entry } = await openDish();
    await retype('Amount (servings)', '2');
    await retype(RICE, '50'); // what it read before: typed, so it stays
    await press('Save');
    await within(sheet).findByText('Saved');
    expect((await entry()).ingredients!.map((l) => l.amount)).toEqual([400, 2, 50]);
  });

  it('a refetch moves what wasn’t touched, keeps what was, and drops a line that is gone', async () => {
    const { api, id, sheet, retype, press, entry, field } = await openDish();
    const [yogurt, bar] = (await entry()).ingredients!;
    await retype(RICE, '75');
    await retype(BAR, '3');
    const day = (await entry()).day;
    await api.updateFoodEntry(day, id, {
      ingredients: { set: [{ id: yogurt!.id, amount: 10 }], remove: [bar!.id] },
    });
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(field(YOGURT).value).toBe('10'));
    expect(field(RICE).value).toBe('75');
    expect(within(sheet).queryByLabelText(BAR)).toBeNull();
    const spy = vi.spyOn(api, 'updateFoodEntry');
    await press('Save');
    await within(sheet).findByText('Saved');
    expect(spy.mock.calls[0]![2].ingredients!.set).toHaveLength(1);
    expect((await entry()).ingredients!.map((l) => l.amount)).toEqual([10, 75]);
  });

  it('Remove asks once and Keep it backs out; the last ingredient has none; focus stays in the sheet', async () => {
    const { sheet, press, entry } = await openDish();
    const button = (name: string) => within(sheet).queryByRole('button', { name });
    await press('Remove Sample oat bar');
    await press('Keep it');
    await waitFor(() => expect(document.activeElement).toBe(button('Remove Sample oat bar')));
    expect((await entry()).ingredients).toHaveLength(3);
    await press('Remove Sample oat bar');
    await press('Remove it');
    await waitFor(() => expect(button('Remove Sample oat bar')).toBeNull());
    expect(await entry()).toMatchObject({ cal: 220 });
    await waitFor(() => expect(document.activeElement).toBe(button('Remove Sample rice, cooked')));
    await press('Remove Sample yogurt');
    await press('Remove it');
    await waitFor(() => expect(button('Remove Sample rice, cooked')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button('Save')));
    expect((await entry()).ingredients).toHaveLength(1);
  });

  it('a blank or zero amount says so inline and sends nothing; a refused save keeps the text', async () => {
    const { api, sheet, retype, press, field, entry } = await openDish();
    const spy = vi.spyOn(api, 'updateFoodEntry');
    const alert = async () => (await within(sheet).findByRole('alert')).textContent;
    await retype('Amount (servings)', '');
    await press('Save');
    expect(await alert()).toBe('Amount must be a number above 0.');
    await retype('Amount (servings)', '1');
    expect(within(sheet).queryByRole('alert')).toBeNull(); // stale once the field moves
    await retype(RICE, '0');
    await press('Save');
    expect(await alert()).toBe(
      'Sample rice, cooked: the amount must be a number above 0. Remove it to leave it out.',
    );
    expect(spy).not.toHaveBeenCalled();
    await retype(RICE, '200000');
    await press('Save');
    expect(await alert()).toMatch(/Sample rice, cooked: amount must be above 0 and at most/);
    expect(field(RICE).value).toBe('200000');
    expect((await entry()).cal).toBe(420);
  });

  it('what is typed while a save runs stays a draft', async () => {
    const { api, sheet, retype, press, field, user } = await openDish();
    const real = api.updateFoodEntry.bind(api);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(api, 'updateFoodEntry').mockImplementationOnce(
      async (...a): Promise<FuelWriteResult> => {
        await gate;
        return real(...a);
      },
    );
    await retype(RICE, '60');
    await press('Save');
    await user.type(field(YOGURT), '1'); // 2001
    release();
    await within(sheet).findByText('Saved');
    expect(field(YOGURT).value).toBe('2001');
    expect(field(RICE).value).toBe('60');
  });

  it('a plain food beside a dish still opens its own sheet', async () => {
    const { user, press } = await openDish();
    await press('Close');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Food entry' })).toBeNull());
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    await user.click(await screen.findByRole('button', { name: /^Sample yogurt, 150 g/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    expect(within(sheet).getByLabelText('Protein g')).toBeTruthy();
  });

  it('a low guess and an unpublished ingredient both show, on the dish and on the ingredient', async () => {
    const api = createStubClient({ seed: true, storageKey: `dish-${Math.random()}` });
    const part = { proteinG: 1, fatG: 1, carbsG: 1 };
    await api.logFood({
      items: [
        {
          name: 'Demo mix',
          ingredients: [
            { name: 'Sample pear', cal: 50, ...part, confidence: 'low', allergens: [] },
            { name: 'Sample leaf', cal: 5, ...part, amountText: 'a handful' },
          ],
        },
      ],
    });
    renderApp({ api, path: '/fuel' });
    await timersAdopted();
    const row = await screen.findByRole('button', {
      name: /^Demo mix.*low confidence, allergens not published$/,
    });
    const parts = screen.getByRole('list', { name: 'Ingredients of Demo mix' });
    expect(within(parts).getByTitle('low confidence')).toBeTruthy();
    expect(within(parts).getByTitle('allergens not published')).toBeTruthy();
    await userEvent.setup().click(row);
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    // In words only: shown, removable, no field.
    expect(within(sheet).getByText('Sample leaf · a handful')).toBeTruthy();
    expect(within(sheet).queryByRole('textbox', { name: /Sample leaf/ })).toBeNull();
    expect(within(sheet).getByRole('button', { name: 'Remove Sample leaf' })).toBeTruthy();
  });
});
