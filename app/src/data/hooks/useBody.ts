import { useMutation, useQueryClient } from '@tanstack/react-query';
import { bodyOf } from '@aperture/shared';
import type { BodyWriteResult, CheckinPatch, FuelDayView } from '@aperture/shared';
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
