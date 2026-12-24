import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Day } from '@aperture/shared';
import { useApi } from '../api-context';
import { inOrder } from '../inOrder';
import { qk } from '../queryKeys';
import { useSettings } from './useSettings';

// getDay makes the due recurring occurrences not there yet and sweeps stale planned tasks back to backlog
// (stub + Lambda both). Sibling task queries may have resolved before those writes landed, so refetch
// them once the day comes back — once per real fetch, not per mounted consumer. Waits for settings:
// callers derive `day` from dayStartHour with a fallback, and a fallback that lands on tomorrow would
// be refused by the server (FUTURE_DAY_ERROR, a visible error) — the guard is the server's; waiting
// just avoids showing it.
export function useDay(day: string) {
  const read = useReadDay();
  // Settings' data, not its status: a failed background refetch flips the status to error with the data still
  // there, and a new day key (the 4am rollover, app left open) must still load.
  const { data: settings } = useSettings();
  return useQuery({
    queryKey: qk.day(day),
    enabled: settings !== undefined,
    queryFn: () => read(day),
  });
}

function useReadDay() {
  const api = useApi();
  const qc = useQueryClient();
  return async (day: string) => {
    const d = await api.getDay(day);
    for (const key of [qk.tasks(), qk.plans(day)]) qc.invalidateQueries({ queryKey: key });
    return d;
  };
}

// The three day setters write one row, so they take turns (inOrder): hours and an intent typed offline both go out on
// the same reconnect. Each returns the row, which goes into the cache as is; a read sent before the write is dropped,
// or it could answer last with the old row.
function useDayWrite() {
  const qc = useQueryClient();
  return (day: string, write: () => Promise<Day>) =>
    inOrder(qc, `day:${day}`, async () => {
      const next = await write();
      await qc.cancelQueries({ queryKey: qk.day(day) });
      qc.setQueryData(qk.day(day), next);
      return next;
    });
}

// The row fresh from the server, in its turn: a field reads it before it sends a failed save again. A request of its
// own, since a query's read can be cancelled by a write and then answers with what the cache held.
export function useRereadDay() {
  const read = useReadDay();
  const turn = useDayWrite();
  return (day: string) => turn(day, () => read(day));
}

// Capacity and intent carry their day: a save still waiting when the day rolls over must not land on the new one.
// Offline they fail and the field says so.
export function useSetCapacity() {
  const api = useApi();
  const write = useDayWrite();
  return useMutation({
    networkMode: 'always',
    mutationFn: (v: { day: string; capacityHours: number | null }) =>
      write(v.day, () => api.setDayCapacity(v.day, v.capacityHours)),
  });
}

export function useSetIntent() {
  const api = useApi();
  const write = useDayWrite();
  return useMutation({
    networkMode: 'always',
    mutationFn: (v: { day: string; intent: string }) =>
      write(v.day, () => api.setDayIntent(v.day, v.intent)),
  });
}

export function useSetReflection(day: string) {
  const api = useApi();
  const write = useDayWrite();
  return useMutation({
    mutationFn: (v: { prompt: string; text: string }) =>
      write(day, () => api.setDayReflection(day, v.prompt, v.text)),
  });
}
