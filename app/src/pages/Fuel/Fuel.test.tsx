import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStubClient } from '../../data/stubClient';
import { realWait } from '../../test/realWait';
import { renderApp, timersAdopted } from '../../test/utils';

// The Fuel page over the seeded stub: the synthetic library (three usuals) and a 2,000 cal target.

beforeEach(() => globalThis.localStorage?.clear());

const seeded = () => createStubClient({ seed: true, storageKey: `fuel-${Math.random()}` });
const entries = () => screen.findByRole('list', { name: 'Food entries' });
const addForm = () => screen.getByRole('form', { name: 'Add food' });

async function open(path = '/fuel') {
  const api = seeded();
  const r = renderApp({ api, path });
  await timersAdopted();
  await screen.findByRole('region', { name: 'Day totals' });
  return { ...r, api };
}

describe('Fuel page — the label (T30)', () => {
  it('an empty day: the target, the to-go line, the empty state, and “cal” never “kcal”', async () => {
    await open();
    const label = screen.getByRole('region', { name: 'Day totals' });
    expect(within(label).getByText(/\/ 2,000 cal/)).toBeTruthy();
    expect(within(label).getByText('2,000 cal to go')).toBeTruthy();
    expect(screen.getByText('Nothing logged yet today.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/kcal/i);
  });

  it('logged rows show the four macro columns; the over case reads “+N over”, never a negative', async () => {
    const { api } = await open();
    await api.logFood({
      items: [{ name: 'Fixture feast', cal: 2500, proteinG: 100, fatG: 90, carbsG: 300 }],
    });
    const user = userEvent.setup();
    // Back to today re-reads; a navigation away and back refetches the day the stub just wrote.
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    await user.click(await screen.findByRole('button', { name: 'Today' }));
    const list = await entries();
    expect(within(list).getByRole('button', { name: /Fixture feast.*2,500 cal/ })).toBeTruthy();
    for (const h of ['Cal', 'Pro', 'Carb']) expect(screen.getByText(h)).toBeTruthy();
    expect(await screen.findByText('+500 over')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/-500|kcal/);
  });
});

describe('Fuel page — usuals and day nav (T31)', () => {
  it('a chip tap logs the usual at its default amount on the shown day', async () => {
    await open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    const list = await entries();
    expect(
      within(list).getByRole('button', { name: /Sample yogurt, 150 g: 120 cal/ }),
    ).toBeTruthy();
  });

  it('a long press opens the amount sheet, and logs what it says', async () => {
    await open();
    const user = userEvent.setup();
    const chip = await screen.findByRole('button', { name: /Sample rice, cooked · 150 g/ });
    fireEvent.pointerDown(chip);
    await realWait(550);
    fireEvent.pointerUp(chip);
    fireEvent.click(chip); // the release's click: swallowed, not a second log
    const sheet = await screen.findByRole('dialog', { name: 'Log a usual' });
    const amount = within(sheet).getByLabelText('Amount (g)');
    await user.clear(amount);
    await user.type(amount, '200');
    await user.click(within(sheet).getByRole('button', { name: 'Log' }));
    const list = await entries();
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(
      within(list).getByRole('button', { name: /Sample rice, cooked, 200 g: 240 cal/ }),
    ).toBeTruthy();
  });

  it('arrow keys walk the days, but never while the quick-add field has focus; Today comes back', async () => {
    const { router } = await open();
    const user = userEvent.setup();
    await user.keyboard('{ArrowRight}'); // today is the last day
    expect(screen.getByRole('heading', { name: 'Fuel · Today' })).toBeTruthy();
    await user.keyboard('{ArrowLeft}');
    await screen.findByRole('heading', { name: 'Fuel · Yesterday' });
    expect(router.state.location.search).toMatch(/^\?day=\d{4}-\d{2}-\d{2}$/);
    await user.click(screen.getByLabelText('Quick add'));
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('heading', { name: 'Fuel · Yesterday' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Today' }));
    await screen.findByRole('heading', { name: 'Fuel · Today' });
    expect(router.state.location.search).toBe('');
  });
});

describe('Fuel page — quick add (T32)', () => {
  it('a low-confidence line shows its mark and assumption before logging', async () => {
    await open();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Quick add'), 'yogurt 2 cups');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    const read = await screen.findByRole('list', { name: 'What quick add read' });
    expect(within(read).getByTitle('Low confidence')).toBeTruthy();
    expect(within(read).getByText(/read ml as g 1:1/)).toBeTruthy();
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    const list = await entries();
    expect(
      within(list).getByRole('button', { name: /Sample yogurt.*low confidence/ }),
    ).toBeTruthy();
    expect((screen.getByLabelText('Quick add') as HTMLInputElement).value).toBe('');
  });

  it('an unknown food blocks with an inline error, keeps the text, and logs once its numbers are in', async () => {
    const { api } = await open();
    const user = userEvent.setup();
    const field = screen.getByLabelText('Quick add');
    await user.type(field, 'mystery stew');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    await screen.findByText(/“mystery stew” — not in your library/);
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/isn’t in your library/);
    expect((field as HTMLInputElement).value).toBe('mystery stew');
    expect((await api.getFuelDay()).entries).toHaveLength(0);

    for (const [label, v] of [
      ['Cal', '400'],
      ['Protein g', '20'],
      ['Fat g', '15'],
      ['Carbs g', '45'],
    ] as const)
      await user.type(screen.getByLabelText(label), v);
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    const list = await entries();
    expect(
      within(list).getByRole('button', { name: /mystery stew.*400 cal.*low confidence/ }),
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('Fuel page — the entry sheet', () => {
  it('Save keeps the sheet open and says so; the eaten share halves the row; Delete removes it', async () => {
    const { api } = await open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    await user.click(await screen.findByRole('button', { name: /Sample yogurt, 150 g: 120 cal/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    await user.selectOptions(within(sheet).getByLabelText('Eaten'), '0.5');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await within(sheet).findByText('Saved');
    expect(screen.getByRole('dialog', { name: 'Food entry' })).toBeTruthy();
    expect((await api.getFuelDay()).totals.cal).toBe(60);
    await user.click(within(sheet).getByRole('button', { name: 'Delete' }));
    await screen.findByText('Nothing logged yet today.');
    expect((await api.getFuelDay()).entries).toHaveLength(0);
  });
});
