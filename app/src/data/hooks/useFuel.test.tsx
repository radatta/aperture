import { describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import { createStubClient } from '../stubClient';
import { renderWithProviders } from '../../test/utils';
import { useFuelToday } from './useFuel';

function Today() {
  return <p>{useFuelToday()}</p>;
}

// A page left open past the day's start moves to the new day (the Body page keys its route on it). No fake
// timers (files share globals): the shared minute interval is spied and its tick called by hand, as useNow's
// own test does.
describe('useFuelToday', () => {
  it('moves to the new app day on the minute tick after the day starts', async () => {
    const set = vi.spyOn(globalThis, 'setInterval');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 7, 21, 3, 59).getTime());
    try {
      const api = createStubClient({ seed: false, storageKey: `fuel-today-${Math.random()}` });
      renderWithProviders(<Today />, { api });
      expect(await screen.findByText('2026-08-20')).toBeTruthy(); // before 04:00: still yesterday's app day
      const tick = set.mock.calls.find((c) => c[1] === 60_000)![0] as () => void;
      clock.mockReturnValue(new Date(2026, 7, 21, 4, 1).getTime());
      act(() => tick());
      expect(screen.getByText('2026-08-21')).toBeTruthy();
    } finally {
      set.mockRestore();
      clock.mockRestore();
    }
  });
});
