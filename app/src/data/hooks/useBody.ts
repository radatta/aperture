import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { bodyOf } from '@aperture/shared';
import type {
  ActivityInput,
  ActivityPatch,
  BodyWriteResult,
  CheckinPatch,
  FuelDayView,
  WeighInInput,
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
    onSuccess: (r: BodyWriteResult) => {
      qc.setQueryData<FuelDayView>(qk.fuelDay(r.view.day, false), (old) =>
        old ? { ...old, body: { ...bodyOf(old), checkin: bodyOf(r.view).checkin } } : r.view,
      );
      void qc.invalidateQueries({ queryKey: qk.fuel(), refetchType: 'none' });
    },
  });
}

// The Body page's one summary read: 92 days ending `to`. A body write marks it stale with the other Fuel keys.
export function useBodySummary(to: string) {
  const api = useApi();
  return useQuery({ queryKey: qk.fuelBodySummary(to), queryFn: () => api.getBodySummary({ to }) });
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

export function useSetWeighIn() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ day, input }: { day: string; input: WeighInInput | null }) =>
      api.setWeighIn(day, input),
    onSuccess: (r) => landed(qc, r),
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
