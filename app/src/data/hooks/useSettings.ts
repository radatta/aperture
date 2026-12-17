import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SettingsPatch } from '@aperture/shared';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';

export function useSettings() {
  const api = useApi();
  return useQuery({ queryKey: qk.settings(), queryFn: () => api.getSettings() });
}

// Saves that share a `scope` run one at a time, in the order they were made. Offline they fail and say so: the default
// would hold them back, looking saved, until the app is closed and they are lost.
export function useUpdateSettings(scope?: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    ...(scope ? { scope: { id: scope }, networkMode: 'always' as const } : {}),
    mutationFn: (patch: SettingsPatch) => api.updateSettings(patch),
    onSuccess: async (next, patch) => {
      // A read sent before this save can answer after it, with the old row: drop it.
      await qc.cancelQueries({ queryKey: qk.settings() });
      qc.setQueryData(qk.settings(), next);
      // The finance overview is computed from the budget and payment day — re-read it.
      if ('financeBudgetCents' in patch || 'financePaymentDay' in patch)
        void qc.invalidateQueries({ queryKey: qk.finance() });
      // The AI pick switch, the plan mode and Premium move the day's plan (a stored pick shows or not, the slot mix,
      // the candidates) — re-read the plan, the stats and the records.
      if ('coachAiPick' in patch || 'coachPlanMode' in patch || 'leetcodePremium' in patch)
        void qc.invalidateQueries({ queryKey: qk.coach() });
    },
  });
}
