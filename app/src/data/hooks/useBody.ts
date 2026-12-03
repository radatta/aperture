import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BodyWriteResult, CheckinPatch } from '@aperture/shared';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';

// Fuel's body writes (docs/areas/fuel/body.md). A check-in tap answers the day after it: that goes in the
// no-stats cache at once, and the other Fuel keys are only marked stale — a burst of taps must not refetch
// once a tap (the form renders from its own draft, so nothing waits on a refetch).
export function useSetCheckin(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: CheckinPatch) => api.setCheckin(day, patch),
    onSuccess: (r: BodyWriteResult) => {
      qc.setQueryData(qk.fuelDay(r.view.day, false), r.view);
      void qc.invalidateQueries({ queryKey: qk.fuel(), refetchType: 'none' });
    },
  });
}
