import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { useQueryClient } from '@tanstack/react-query';
import type { BodySummary, FuelDayView } from '@aperture/shared';
import { createStubClient } from '../stubClient';
import { qk } from '../queryKeys';
import { renderWithProviders } from '../../test/utils';
import { useBodySummary, useSetCheckin, useSetWeighIn } from './useBody';
import { useFuelDay } from './useFuel';

let refetch = () => {};
let save: (kg: number) => Promise<unknown> = async () => {};
let today = '';
function Latest() {
  const qc = useQueryClient();
  const s = useBodySummary(today).data;
  const set = useSetWeighIn();
  refetch = () => void qc.invalidateQueries({ queryKey: qk.fuelBodySummary(today) });
  save = (kg) => set.mutateAsync({ day: today, input: { kg } });
  return <p>{s ? `latest ${s.weight.latest?.kg ?? 'none'}` : 'loading'}</p>;
}

function Energy() {
  const qc = useQueryClient();
  const d = useFuelDay(today).data;
  const set = useSetCheckin(today);
  refetch = () => void qc.invalidateQueries({ queryKey: qk.fuelDay(today, false) });
  save = (energy) => set.mutateAsync({ energy });
  return <p>{d ? `energy ${d.body?.checkin?.energy ?? 'none'}` : 'loading'}</p>;
}

describe('useSetCheckin', () => {
  it('a day read already in flight when a tap saves never puts the old check-in back', async () => {
    const api = createStubClient({ seed: false, storageKey: `checkin-race-${Math.random()}` });
    today = (await api.getBodySummary({})).to;
    const before = await api.getFuelDay({ day: today, stats: false });
    const { client } = renderWithProviders(<Energy />, { api });
    await screen.findByText('energy none');
    let answer: (d: FuelDayView) => void = () => {};
    const read = vi.spyOn(api, 'getFuelDay').mockReturnValueOnce(new Promise((r) => (answer = r)));
    act(() => refetch());
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await act(() => save(4));
    await screen.findByText('energy 4');
    answer(before); // it read before the write
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getByText('energy 4')).toBeTruthy();
  });
});

describe('useSetWeighIn', () => {
  it('a summary read already in flight when a weigh-in saves never puts the old series back', async () => {
    const api = createStubClient({ seed: false, storageKey: `body-race-${Math.random()}` });
    const before = await api.getBodySummary({});
    today = before.to;
    const { client } = renderWithProviders(<Latest />, { api });
    await screen.findByText('latest none');
    let answer: (s: BodySummary) => void = () => {};
    const read = vi
      .spyOn(api, 'getBodySummary')
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    act(() => refetch());
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await act(() => save(72.76));
    await screen.findByText('latest 72.76');
    answer(before); // it read before the write
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await act(() => new Promise((r) => setTimeout(r, 0))); // the cache tells the page a task later
    expect(screen.getByText('latest 72.76')).toBeTruthy();
  });
});
