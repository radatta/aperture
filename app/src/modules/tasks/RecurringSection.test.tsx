import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { addDays, todayKey } from '@aperture/shared';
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
