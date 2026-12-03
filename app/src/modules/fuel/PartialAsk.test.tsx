import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PartialAsk } from './PartialAsk';
import { showPartialAsk } from './nightRules';
import { StatusPill } from './StatusPill';

const base = { today: true, partialFlag: null, totalCal: 600, hhmm: '21:30', dayStartHour: 4 };

describe('the partial ask (T18, the rule and the buttons)', () => {
  it('shows from 21:30 on today, with the flag unset and under 1,000 cal', () => {
    expect(showPartialAsk(base)).toBe(true);
    expect(showPartialAsk({ ...base, hhmm: '21:29' })).toBe(false);
    expect(showPartialAsk({ ...base, hhmm: '23:59' })).toBe(true);
    expect(showPartialAsk({ ...base, hhmm: '01:30' })).toBe(true); // past midnight, before the day start
    expect(showPartialAsk({ ...base, hhmm: '04:00' })).toBe(false); // the day start: a new day's morning
    expect(showPartialAsk({ ...base, partialFlag: false })).toBe(false);
    expect(showPartialAsk({ ...base, partialFlag: true })).toBe(false);
    expect(showPartialAsk({ ...base, totalCal: 1000 })).toBe(false);
    expect(showPartialAsk({ ...base, today: false })).toBe(false);
  });

  it('Yes sets partial false, No sets it true; "cal", never "kcal"', async () => {
    const onAnswer = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<PartialAsk onAnswer={onAnswer} />);
    expect(screen.getByText('Under 1,000 cal — did you log everything?')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/kcal/i);
    await user.click(screen.getByRole('button', { name: 'Yes, it was a light day' }));
    await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith(false));
    await user.click(screen.getByRole('button', { name: 'No, mark partial' }));
    await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith(true));
  });

  it('a failed answer says so, with Retry sending the same answer', async () => {
    const onAnswer = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<PartialAsk onAnswer={onAnswer} />);
    await user.click(screen.getByRole('button', { name: 'No, mark partial' }));
    const alert = await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
    expect(onAnswer).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(alert.isConnected).toBe(false));
  });
});

describe('StatusPill', () => {
  it('one label per status', () => {
    render(
      <>
        <StatusPill status="hit" />
        <StatusPill status="close" />
        <StatusPill status="under" />
        <StatusPill status="partial" />
      </>,
    );
    for (const t of ['On target', 'Close', 'Under', 'Partial day'])
      expect(screen.getByText(t)).toBeTruthy();
  });
});
