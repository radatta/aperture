import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';
import { useSettings } from './useSettings';

// getDay lazily materializes due recurring occurrences and sweeps stale planned tasks back to backlog
// (stub + Lambda both). Sibling task queries may have resolved before those writes landed, so refetch
// them once the day comes back — once per real fetch, not per mounted consumer. Waits for settings:
// callers derive `day` from dayStartHour with a fallback, and a fallback that lands on tomorrow would
// be refused by the server (FUTURE_DAY_ERROR, a visible error) — the guard is the server's; waiting
// just avoids showing it.
export function useDay(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  // Settings' data, not its status: a failed background refetch flips the status to error with the data still
  // there, and a new day key (the 4am rollover, app left open) must still load.
  const { data: settings } = useSettings();
  return useQuery({
    queryKey: qk.day(day),
    enabled: settings !== undefined,
    queryFn: async () => {
      const d = await api.getDay(day);
      for (const key of [qk.tasks(), qk.plans(day)]) qc.invalidateQueries({ queryKey: key });
      return d;
    },
  });
}

// The three day setters return the day row: it goes into the cache as is, like any other write-through.
// Capacity and intent carry their day: a save still waiting when the day rolls over must not land on the new one.
// Offline they fail and the field says so.
export function useSetCapacity() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: (v: { day: string; capacityHours: number | null }) =>
      api.setDayCapacity(v.day, v.capacityHours),
    onSuccess: (next, { day }) => qc.setQueryData(qk.day(day), next),
  });
}

export function useSetIntent() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: (v: { day: string; intent: string }) => api.setDayIntent(v.day, v.intent),
    onSuccess: (next, { day }) => qc.setQueryData(qk.day(day), next),
  });
}

export function useSetReflection(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { prompt: string; text: string }) =>
      api.setDayReflection(day, v.prompt, v.text),
    onSuccess: (next) => qc.setQueryData(qk.day(day), next),
  });
}
