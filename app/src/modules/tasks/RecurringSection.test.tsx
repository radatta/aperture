import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SERIES_MONTH_DAY_ERROR, addDays, todayKey } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderApp } from '../../test/utils';

beforeEach(() => globalThis.localStorage?.clear());
afterEach(() => vi.restoreAllMocks());

const today = () => todayKey(4);
// The row spells out a year other than today's ("until Jan 14, 2027"), so a test that reads the row back pins the
// clock — Date only, so user-event and waitFor keep real timers; setup.ts restores it after each test.
const pinClock = (now: Date) => vi.useFakeTimers({ toFake: ['Date'], now });
const stub = () => createStubClient({ seed: false, storageKey: `recurring-${Math.random()}` });

async function openForm(api = stub()) {
  const user = userEvent.setup();
  renderApp({ api, path: '/tasks?lens=recurring' });
  await user.click(await screen.findByRole('button', { name: 'New recurring task' }));
  await screen.findByLabelText('Title');
  return { api, user };
}

describe('RecurringSection — cadences', () => {
  it.each([
    ['this year', new Date(2026, 5, 10, 12), 'until Jul 10'],
    ['next year', new Date(2026, 11, 15, 12), 'until Jan 14, 2027'],
  ])(
    'a new series takes a due offset and an until (%s), and its row reads them back',
    async (_, now, text) => {
      pinClock(now);
      const until = addDays(today(), 30);
      const { api, user } = await openForm();
      await user.type(screen.getByLabelText('Title'), 'Weekly report');
      await user.selectOptions(screen.getByLabelText('Repeats'), 'weekdays');
      await user.type(screen.getByLabelText('Estimate (min)'), '60');
      await user.selectOptions(screen.getByLabelText('Due'), '1');
      // A native date input takes its value as YYYY-MM-DD (the key the stub stores verbatim).
      await user.type(screen.getByLabelText('Until'), until);
      await user.click(screen.getByRole('button', { name: 'Add series' }));

      await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
      const [series] = await api.listSeries();
      expect(series).toMatchObject({
        title: 'Weekly report',
        defaultEstimateMin: 60,
        dueOffsetDays: 1,
        until,
        anchorDate: today(),
      });
      await screen.findByText(`Weekdays · due next day · ${text}`);
      // The form closed and the draft cleared.
      expect(screen.queryByLabelText('Title')).toBeNull();
    },
  );

  it.each([
    ['this year', new Date(2026, 5, 10, 12), 'ended Jun 9'],
    ['last year', new Date(2027, 0, 1, 12), 'ended Dec 31, 2026'],
  ])(
    'no cadence reads as the rule alone; an until already past (%s) reads "ended" with Stop still offered',
    async (_, now, text) => {
      pinClock(now);
      const api = stub();
      await api.upsertSeries({
        title: 'Standup',
        categoryId: null,
        defaultEstimateMin: 15,
        rule: { kind: 'daily' },
        anchorDate: today(),
      });
      await api.upsertSeries({
        title: 'Old lab',
        categoryId: null,
        defaultEstimateMin: 60,
        rule: { kind: 'weekly', daysOfWeek: [1] },
        anchorDate: addDays(today(), -60),
        dueOffsetDays: 2,
        until: addDays(today(), -1),
      });
      renderApp({ api, path: '/tasks?lens=recurring' });
      await screen.findByText('Every day');
      const old = screen.getByText('Old lab').closest('div[class*="rounded"]') ?? document.body;
      expect(within(old as HTMLElement).getByText(`Mon · due in 2 days · ${text}`)).toBeTruthy();
      expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(2);
    },
  );

  it('a refused save says so inline and keeps the draft', async () => {
    const api = stub();
    vi.spyOn(api, 'upsertSeries').mockRejectedValue(new Error('Until must be a date (YYYY-MM-DD)'));
    const { user } = await openForm(api);
    await user.type(screen.getByLabelText('Title'), 'Quiz prep');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Until must be a date (YYYY-MM-DD)',
    );
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Quiz prep');
  });

  it('a due time shows once Due is set, saves with it, and the row reads it (D8)', async () => {
    const { api, user } = await openForm();
    expect(screen.queryByLabelText('Due time')).toBeNull();
    await user.type(screen.getByLabelText('Title'), 'Pre-lab');
    await user.selectOptions(screen.getByLabelText('Repeats'), 'daily');
    await user.selectOptions(screen.getByLabelText('Due'), '1');
    await user.type(screen.getByLabelText('Due time'), '14:00');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
    expect((await api.listSeries())[0]).toMatchObject({ dueOffsetDays: 1, dueTime: '14:00' });
    await screen.findByText('Every day · due next day 2pm');
  });

  it('"No due date" hides and clears the time — re-picking Due shows it empty; the save is untimed', async () => {
    const { api, user } = await openForm();
    await user.type(screen.getByLabelText('Title'), 'Reading');
    await user.selectOptions(screen.getByLabelText('Due'), '1');
    await user.type(screen.getByLabelText('Due time'), '14:00');
    await user.selectOptions(screen.getByLabelText('Due'), '');
    expect(screen.queryByLabelText('Due time')).toBeNull();
    await user.selectOptions(screen.getByLabelText('Due'), '2');
    expect((screen.getByLabelText('Due time') as HTMLInputElement).value).toBe('');
    await user.selectOptions(screen.getByLabelText('Due'), '');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
    expect((await api.listSeries())[0]).toMatchObject({ dueOffsetDays: null, dueTime: null });
  });

  it('weekly with no day picked is refused inline, nothing saved, the draft kept; a day picked saves it', async () => {
    const { api, user } = await openForm();
    const upsert = vi.spyOn(api, 'upsertSeries');
    await user.type(screen.getByLabelText('Title'), 'Lab report');
    await user.selectOptions(screen.getByLabelText('Repeats'), 'weekly');
    await user.type(screen.getByLabelText('Estimate (min)'), '45');
    for (const day of ['Mon', 'Wed', 'Fri'])
      await user.click(screen.getByRole('button', { name: day, pressed: true }));
    // Nothing is said before Add series is pressed.
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add series' }));

    const said = await screen.findByRole('alert');
    expect(said.textContent).toBe('Pick at least one day');
    // A second press puts up a new line, so a screen reader says it again.
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    expect(screen.getByRole('alert')).not.toBe(said);
    expect(upsert).not.toHaveBeenCalled();
    expect(await api.listSeries()).toHaveLength(0);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Lab report');
    expect((screen.getByLabelText('Estimate (min)') as HTMLInputElement).value).toBe('45');
    expect((screen.getByLabelText('Repeats') as HTMLSelectElement).value).toBe('weekly');

    // Picking a day clears the line, and the next press saves.
    await user.click(screen.getByRole('button', { name: 'Thu', pressed: false }));
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
    expect((await api.listSeries())[0]).toMatchObject({
      title: 'Lab report',
      rule: { kind: 'weekly', daysOfWeek: [4] },
    });
  });

  it('weekly with no day picked is fine once Repeats moves to another kind', async () => {
    const { api, user } = await openForm();
    await user.type(screen.getByLabelText('Title'), 'Inbox');
    await user.selectOptions(screen.getByLabelText('Repeats'), 'weekly');
    for (const day of ['Mon', 'Wed', 'Fri'])
      await user.click(screen.getByRole('button', { name: day, pressed: true }));
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await screen.findByRole('alert');
    await user.selectOptions(screen.getByLabelText('Repeats'), 'daily');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
    expect((await api.listSeries())[0]).toMatchObject({ rule: { kind: 'daily' } });

    // The saved form reopens on Weekly with no day picked, and says nothing until Add series.
    await user.click(await screen.findByRole('button', { name: 'New recurring task' }));
    await user.selectOptions(screen.getByLabelText('Repeats'), 'weekly');
    expect(
      screen.queryByRole('button', { pressed: true, name: /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/ }),
    ).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Cancel after a refusal: reopened, the form says nothing until Add series', async () => {
    const { api, user } = await openForm();
    await user.type(screen.getByLabelText('Title'), 'Inbox');
    await user.selectOptions(screen.getByLabelText('Repeats'), 'weekly');
    for (const day of ['Mon', 'Wed', 'Fri'])
      await user.click(screen.getByRole('button', { name: day, pressed: true }));
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'New recurring task' }));
    expect((screen.getByLabelText('Repeats') as HTMLSelectElement).value).toBe('weekly');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.type(screen.getByLabelText('Title'), 'Inbox');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await screen.findByRole('alert');
    expect(await api.listSeries()).toHaveLength(0);
  });

  it('same day before the day start is refused inline, the draft kept', async () => {
    const { api, user } = await openForm();
    await user.type(screen.getByLabelText('Title'), 'Quiz');
    await user.selectOptions(screen.getByLabelText('Due'), '0');
    await user.type(screen.getByLabelText('Due time'), '02:00');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/before your day starts/);
    expect((screen.getByLabelText('Due time') as HTMLInputElement).value).toBe('02:00');
    expect(await api.listSeries()).toHaveLength(0);
  });
});

describe('RecurringSection — monthly (D9)', () => {
  const nextLine = () => screen.getByText(/^(Next:|No occurrence)/).textContent;

  it('a monthly series defaults to today’s day, previews its next days and saves', async () => {
    pinClock(new Date(2026, 11, 2, 12));
    const { api, user } = await openForm();
    expect(screen.queryByLabelText('Day of month')).toBeNull();
    await user.selectOptions(screen.getByLabelText('Repeats'), 'monthly');
    // the untouched state: today's day, before any pick
    expect((screen.getByLabelText('Day of month') as HTMLSelectElement).value).toBe('2');
    expect(nextLine()).toBe('Next: Dec 2, Jan 2, Feb 2');
    expect(screen.queryByLabelText('N')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mon' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('Day of month'), '20');
    expect(nextLine()).toBe('Next: Dec 20, Jan 20, Feb 20');
    await user.type(screen.getByLabelText('Title'), 'A bill on the 20th');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    await waitFor(async () => expect(await api.listSeries()).toHaveLength(1));
    expect((await api.listSeries())[0]).toMatchObject({
      rule: { kind: 'monthly', day: 20 },
      anchorDate: '2026-12-02',
    });
    await screen.findByText('Monthly on day 20 · next Dec 20');
  });

  it.each([
    ['a common year', new Date(2027, 0, 30, 12), 'Next: Jan 31, Feb 28, Mar 31'],
    ['a leap year', new Date(2028, 0, 30, 12), 'Next: Jan 31, Feb 29, Mar 31'],
  ])('day 31 lands on February’s last day in %s', async (_, now, text) => {
    pinClock(now);
    const { user } = await openForm();
    await user.selectOptions(screen.getByLabelText('Repeats'), 'monthly');
    await user.selectOptions(screen.getByLabelText('Day of month'), '31');
    expect(nextLine()).toBe(`${text} · Shorter months use their last day.`);
  });

  it('day 31 previews each month’s last day, leap year included', async () => {
    pinClock(new Date(2027, 0, 10, 12));
    const { user } = await openForm();
    await user.selectOptions(screen.getByLabelText('Repeats'), 'monthly');
    expect(nextLine()).toBe('Next: Jan 10, Feb 10, Mar 10'); // no hint under 29
    await user.selectOptions(screen.getByLabelText('Day of month'), '31');
    expect(screen.getByRole('option', { name: '31 (last day)' })).toBeTruthy();
    expect(nextLine()).toBe('Next: Jan 31, Feb 28, Mar 31 · Shorter months use their last day.');
    await user.selectOptions(screen.getByLabelText('Day of month'), '28');
    expect(nextLine()).toBe('Next: Jan 28, Feb 28, Mar 28');
    await user.selectOptions(screen.getByLabelText('Day of month'), '29');
    expect(nextLine()).toBe('Next: Jan 29, Feb 28, Mar 29 · Shorter months use their last day.');
    // an until before the next day cuts the list
    await user.type(screen.getByLabelText('Until'), '2027-01-20');
    expect(nextLine()).toBe(
      'No occurrence on or before Jan 20 · Shorter months use their last day.',
    );
  });

  it('an until in the next year with no day before it names that year', async () => {
    pinClock(new Date(2026, 11, 30, 12));
    const { user } = await openForm();
    await user.selectOptions(screen.getByLabelText('Repeats'), 'monthly');
    await user.selectOptions(screen.getByLabelText('Day of month'), '5');
    await user.type(screen.getByLabelText('Until'), '2027-01-03');
    expect(nextLine()).toBe('No occurrence on or before Jan 3, 2027');
  });

  it('cancel keeps the monthly pick; a refused monthly save keeps the draft', async () => {
    pinClock(new Date(2026, 11, 2, 12));
    const api = stub();
    const { user } = await openForm(api);
    await user.selectOptions(screen.getByLabelText('Repeats'), 'monthly');
    await user.selectOptions(screen.getByLabelText('Day of month'), '15');
    await user.type(screen.getByLabelText('Title'), 'Rent on the 15th');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await api.listSeries()).toHaveLength(0);
    await user.click(await screen.findByRole('button', { name: 'New recurring task' }));
    expect((screen.getByLabelText('Repeats') as HTMLSelectElement).value).toBe('monthly');
    expect((screen.getByLabelText('Day of month') as HTMLSelectElement).value).toBe('15');
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');

    vi.spyOn(api, 'upsertSeries').mockRejectedValue(new Error(SERIES_MONTH_DAY_ERROR));
    await user.type(screen.getByLabelText('Title'), 'Rent on the 15th');
    await user.click(screen.getByRole('button', { name: 'Add series' }));
    expect((await screen.findByRole('alert')).textContent).toBe(SERIES_MONTH_DAY_ERROR);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Rent on the 15th');
    expect((screen.getByLabelText('Repeats') as HTMLSelectElement).value).toBe('monthly');
    expect((screen.getByLabelText('Day of month') as HTMLSelectElement).value).toBe('15');
  });
});
