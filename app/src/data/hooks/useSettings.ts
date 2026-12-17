import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Settings, SettingsPatch } from '@aperture/shared';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';

export function useSettings() {
  const api = useApi();
  return useQuery({ queryKey: qk.settings(), queryFn: () => api.getSettings() });
}

// Every settings save runs in one queue, in the order it was made: the server puts the whole row back, so two at once
// could undo each other. Offline it fails and says so: the default would hold it back, looking saved, until the app is
// closed and it is lost.
export function useUpdateSettings() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    scope: { id: 'settings' },
    networkMode: 'always',
    // A function works its patch out when its turn comes, from the row the save before it left: a list changed twice in
    // a row keeps both changes.
    mutationFn: (patch: SettingsPatch | ((now: Settings) => SettingsPatch)) =>
      api.updateSettings(
        typeof patch === 'function' ? patch(qc.getQueryData<Settings>(qk.settings())!) : patch,
      ),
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
