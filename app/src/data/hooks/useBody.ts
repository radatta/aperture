import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Query, QueryClient } from '@tanstack/react-query';
import { bodyOf, weighInDue } from '@aperture/shared';
import type {
  ActivityInput,
  ActivityPatch,
  BodySummary,
  BodyWriteResult,
  CheckinPatch,
  FuelDayView,
  WeighInInput,
  WeighInWriteResult,
} from '@aperture/shared';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';

// Fuel's body writes (docs/areas/fuel/body.md). A check-in tap answers the day after it; only its check-in
// goes in the no-stats cache, so a slow answer never puts back an older food half (an ask answered since).
// The other Fuel keys are only marked stale: a burst of taps must not refetch once a tap (the form renders
// from its own draft, so nothing waits on a refetch). Taps are sent one at a time, so the last answer holds
// the latest check-in.
export function useSetCheckin(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: CheckinPatch) => api.setCheckin(day, patch),
    onSuccess: async (r: BodyWriteResult) => {
      // A read in flight may have missed the write; its late answer would put the old check-in back.
      await qc.cancelQueries({ queryKey: qk.fuelDay(r.view.day, false), exact: true });
      qc.setQueryData<FuelDayView>(qk.fuelDay(r.view.day, false), (old) =>
        old ? { ...old, body: { ...bodyOf(old), checkin: bodyOf(r.view).checkin } } : r.view,
      );
      void qc.invalidateQueries({ queryKey: qk.fuel(), refetchType: 'none' });
    },
  });
}

// The Body page's one summary read: 92 days ending today. `today` keys it, so the day's rollover reads afresh;
// the call leaves `to` out, so the server's own day decides (a device clock ahead of it is never refused).
export function useBodySummary(today: string) {
  const api = useApi();
  return useQuery({ queryKey: qk.fuelBodySummary(today), queryFn: () => api.getBodySummary({}) });
}

export function useWeights(from: string, to: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: qk.fuelWeights(from, to),
    queryFn: () => api.listWeights({ from, to }),
    enabled,
  });
}

// The other body writes answer the day after them, as the food writes do: in the no-stats cache at once,
// then every Fuel key (the summary, the weights) refreshes.
function landed(qc: QueryClient, r: BodyWriteResult) {
  qc.setQueryData(qk.fuelDay(r.view.day, false), r.view);
  void qc.invalidateQueries({ queryKey: qk.fuel() });
}

// A weigh-in's answer carries the series read in its own request (92 days to today, the summary's window), so
// it goes straight into the summary: a refetch in a new request reads eventually and could miss the write.
export function useSetWeighIn() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ day, input }: { day: string; input: WeighInInput | null }) =>
      api.setWeighIn(day, input),
    onSuccess: async (r: WeighInWriteResult) => {
      const w = r.weights;
      // A summary ending on the series' day takes it as is; any other refetches, as after the other writes.
      const patched = (q: Query) =>
        q.queryKey[1] === 'body-summary' && (q.state.data as BodySummary | undefined)?.to === w.to;
      // A read in flight may have missed the write; its late answer would put the old series back.
      await qc.cancelQueries({ queryKey: qk.fuel(), predicate: patched });
      qc.setQueriesData<BodySummary>({ queryKey: qk.fuel(), predicate: patched }, (old) =>
        old ? { ...old, weight: w, weighInDue: weighInDue(w.latest?.day ?? null, w.to) } : old,
      );
      qc.setQueryData(qk.fuelDay(r.view.day, false), r.view);
      void qc.invalidateQueries({ queryKey: qk.fuel(), predicate: (q) => !patched(q) });
      void qc.invalidateQueries({ queryKey: qk.fuel(), predicate: patched, refetchType: 'none' });
    },
  });
}

export function useLogActivity() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ActivityInput) => api.logActivity(input),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useUpdateActivity() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ day, id, patch }: { day: string; id: string; patch: ActivityPatch }) =>
      api.updateActivity(day, id, patch),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useDeleteActivity() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ day, id }: { day: string; id: string }) => api.deleteActivity(day, id),
    onSuccess: (r) => landed(qc, r),
  });
}
