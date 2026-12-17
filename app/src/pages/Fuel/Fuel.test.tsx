import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('the averages lines wrap only after a dot, and leave out a streak of one', async () => {
    const api = seeded();
    const real = await api.getFuelDay();
    const span = { from: '2026-01-01', to: '2026-01-07', close: 1, under: 0, below: 0 };
    const s = { ...span, daysCounted: 5, avgCal: 2010, avgProteinG: 120, hit: 4 };
    vi.spyOn(api, 'getFuelDay').mockResolvedValue({
      ...real,
      stats: { d7: { ...s, window: 7, streak: 3 }, d30: { ...s, window: 30, streak: 1 } },
    });
    renderApp({ api, path: '/fuel' });
    await timersAdopted();
    const whole = (t: string) => t.replaceAll('_', '\u00a0');
    expect((await screen.findByText(/^7 days:/)).textContent).toBe(
      whole('7_days:_2,010_cal,_120_g_protein_a_day_· 4_on_target_· 3_days_in_a_row'),
    );
    expect(screen.getByText(/^30 days:/).textContent).toBe(
      whole('30_days:_2,010_cal,_120_g_protein_a_day_· 4_on_target'),
    );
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
    expect(screen.getByText('Type the numbers for what you ate.')).toBeTruthy();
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

  it('an unknown food with a share: typed numbers count as typed', async () => {
    const { api } = await open();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Quick add'), 'half a mystery burrito');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    await screen.findByText(/not in your library/);
    for (const [label, v] of [
      ['Cal', '400'],
      ['Protein g', '20'],
      ['Fat g', '15'],
      ['Carbs g', '45'],
    ] as const)
      await user.type(screen.getByLabelText(label), v);
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    await waitFor(async () => expect((await api.getFuelDay()).totals.cal).toBe(400));
    expect((await api.getFuelDay()).entries[0]).toMatchObject({ cal: 400, fractionEaten: 1 });
  });

  it('an unknown food’s row shows the amount words and says what its numbers are for', async () => {
    await open();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Quick add'), 'half a mystery burrito');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    const row = (await screen.findByText(/not in your library/)).closest('li')!;
    expect(row.textContent).toMatch(/“mystery burrito” · half — not in your library/);
    expect(row.textContent).toMatch(/what you ate/);
  });
});

describe('Fuel page — the entry sheet', () => {
  it('Save keeps the sheet open and says so; the eaten share halves the row; Delete removes it', async () => {
    const { api } = await open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    await user.click(await screen.findByRole('button', { name: /Sample yogurt, 150 g: 120 cal/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    expect(document.activeElement).toBe(sheet); // opened on the dialog: no keyboard on a row tap
    await user.selectOptions(within(sheet).getByLabelText('Eaten'), '0.5');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await within(sheet).findByText('Saved');
    expect(screen.getByRole('dialog', { name: 'Food entry' })).toBeTruthy();
    expect((await api.getFuelDay()).totals.cal).toBe(60);
    await user.click(within(sheet).getByRole('button', { name: 'Delete…' }));
    expect((await api.getFuelDay()).entries).toHaveLength(1); // the first press only asks
    await user.click(within(sheet).getByRole('button', { name: 'Delete' }));
    await screen.findByText('Nothing logged yet today.');
    expect((await api.getFuelDay()).entries).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Quick add')));
  });

  it('Keep it backs out of a delete; after a delete focus lands on the row that took its place', async () => {
    const { api } = await open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    await user.click(await screen.findByRole('button', { name: /Sample yogurt · 150 g/ }));
    const list = await entries();
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(2));
    await user.click(within(list).getAllByRole('button')[0]!);
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    await user.click(within(sheet).getByRole('button', { name: 'Delete…' }));
    await user.click(within(sheet).getByRole('button', { name: 'Keep it' }));
    expect(within(sheet).getByRole('button', { name: 'Delete…' })).toBeTruthy();
    await user.click(within(sheet).getByRole('button', { name: 'Delete…' }));
    await user.click(within(sheet).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect((within(list).queryAllByRole('button') ?? []).length).toBe(1));
    expect((await api.getFuelDay()).entries).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(within(list).getByRole('button')));
  });

  it('a food not in the library says its numbers don’t follow the amount', async () => {
    const { api } = await open();
    await api.logFood({
      items: [{ name: 'Fixture stew', cal: 300, proteinG: 10, fatG: 10, carbsG: 40 }],
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    await user.click(await screen.findByRole('button', { name: 'Today' }));
    await user.click(await screen.findByRole('button', { name: /Fixture stew/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Food entry' });
    expect(within(sheet).getByText(/numbers don’t follow the amount/)).toBeTruthy();
  });
});

describe('Fuel page — retries never log twice', () => {
  // A write that lands but whose answer is lost: the retry must send the same id, so the engine skips it.
  const lostAnswerOnce = (api: ReturnType<typeof seeded>) => {
    const real = api.logFood.bind(api);
    let failed = false;
    return vi.spyOn(api, 'logFood').mockImplementation(async (input) => {
      const r = await real(input);
      if (!failed) {
        failed = true;
        throw new Error('Network down');
      }
      return r;
    });
  };

  it('quick add: Log again after a lost answer stores one entry', async () => {
    const { api } = await open();
    const spy = lostAnswerOnce(api);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Quick add'), '150 g sample yogurt');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    await screen.findByRole('list', { name: 'What quick add read' });
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Network down/);
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    const ids = spy.mock.calls.map(([i]) => i.items.map((it) => it.id));
    expect(ids[1]).toEqual(ids[0]);
    expect((await api.getFuelDay()).entries).toHaveLength(1);
  });

  it('a usual chip: a second tap after a lost answer stores one entry', async () => {
    const { api } = await open();
    const spy = lostAnswerOnce(api);
    const user = userEvent.setup();
    const chip = await screen.findByRole('button', { name: /Sample yogurt · 150 g/ });
    await user.click(chip);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Network down/);
    await user.click(chip);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls[1]![0].items[0]!.id).toBe(spy.mock.calls[0]![0].items[0]!.id);
    expect((await api.getFuelDay()).entries).toHaveLength(1);
  });
});

describe('Fuel page — a low read with several matches', () => {
  it('offers the candidates; another pick with no amount words takes that food’s own default', async () => {
    const { api } = await open();
    const spy = vi.spyOn(api, 'logFood');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Quick add'), 'sample');
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    const read = await screen.findByRole('list', { name: 'What quick add read' });
    const select = within(read).getByLabelText<HTMLSelectElement>('Did you mean');
    const other = [...select.options].find((o) => o.value && o.value !== select.value)!;
    await user.selectOptions(select, other.value);
    await user.click(within(addForm()).getByRole('button', { name: 'Log' }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const item = spy.mock.calls[0]![0].items[0]!;
    expect(item).toMatchObject({ foodId: other.value, confidence: 'low' });
    expect(item.amount).toBeUndefined();
    const day = await api.getFuelDay();
    expect(day.entries.map((e) => e.foodId)).toEqual([other.value]);
  });

  it('a stale error clears as soon as the field changes', async () => {
    await open();
    const user = userEvent.setup();
    await user.click(within(addForm()).getByRole('button', { name: 'Check' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Type what you ate first/);
    await user.type(screen.getByLabelText('Quick add'), 'p');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Fuel page — the day’s own facts', () => {
  it('the partial flag, the note on blur and the steps save, and they read back after a reload', async () => {
    const { api, unmount } = await open();
    const user = userEvent.setup();
    const partial = screen.getByRole('checkbox', { name: /Partial day/ });
    expect((partial as HTMLInputElement).checked).toBe(true); // nothing logged: automatic partial
    await user.click(partial);
    await waitFor(async () => expect((await api.getFuelDay()).partial.flag).toBe(false));
    await user.type(screen.getByLabelText('Day note'), 'Fixture note');
    await user.click(screen.getByLabelText(/^Steps/));
    await waitFor(async () => expect((await api.getFuelDay()).note).toBe('Fixture note'));
    await user.type(screen.getByLabelText(/^Steps/), '4000');
    await user.keyboard('{Enter}');
    await waitFor(async () => expect((await api.getFuelDay()).steps.count).toBe(4000));

    unmount();
    renderApp({ api, path: '/fuel' });
    await timersAdopted();
    await screen.findByRole('region', { name: 'Day totals' });
    expect(
      (screen.getByRole('checkbox', { name: /Partial day/ }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(screen.getByText('Set by you')).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Day note').value).toBe('Fixture note');
    expect(screen.getByLabelText<HTMLInputElement>(/^Steps/).value).toBe('4000');
  });

  it('a bad steps count says why, keeps the typed text, and writes nothing', async () => {
    const { api } = await open();
    const set = vi.spyOn(api, 'setFoodDay');
    const user = userEvent.setup();
    const steps = screen.getByLabelText<HTMLInputElement>(/^Steps/);
    await user.type(steps, '12.5');
    await user.keyboard('{Enter}');
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Steps must be a whole number, 0 or more/,
    );
    expect(steps.value).toBe('12.5');
    expect(set).not.toHaveBeenCalled();
  });
});
