import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { ApiClient, Settings, SettingsPatch } from '@aperture/shared';
import { useApi } from '../api-context';
import { inOrder } from '../inOrder';
import { qk } from '../queryKeys';

export function useSettings() {
  const api = useApi();
  return useQuery({ queryKey: qk.settings(), queryFn: () => api.getSettings() });
}

// A read of the page's own, sent before this row was answered, can answer after it with the old row: drop it.
async function putSettings(qc: QueryClient, next: Settings): Promise<Settings> {
  await qc.cancelQueries({ queryKey: qk.settings() });
  qc.setQueryData(qk.settings(), next);
  return next;
}

// The row fresh from the server, into the cache. Only inside a settings turn (inOrder).
export const readSettings = async (qc: QueryClient, api: ApiClient) =>
  putSettings(qc, await api.getSettings());

// useRereadDay's counterpart (useDay.ts): a field reads the row before it sends a failed save again.
export function useRereadSettings() {
  const api = useApi();
  const qc = useQueryClient();
  return () => inOrder(qc, 'settings', () => readSettings(qc, api));
}

// Every settings save takes its turn (inOrder), write-through included. Offline it fails and says so: the default would
// hold it back, looking saved, until the app is closed and it is lost. A function works its patch out when its turn
// comes, from the row the save before it left: a list changed twice in a row keeps both changes.
export function useUpdateSettings() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: (change: SettingsPatch | ((now: Settings) => SettingsPatch)) =>
      inOrder(qc, 'settings', async () => {
        const patch =
          typeof change === 'function'
            ? change(qc.getQueryData<Settings>(qk.settings()) ?? (await api.getSettings()))
            : change;
        const next = await putSettings(qc, await api.updateSettings(patch));
        // The finance overview is computed from the budget and payment day — re-read it.
        if ('financeBudgetCents' in patch || 'financePaymentDay' in patch)
          void qc.invalidateQueries({ queryKey: qk.finance() });
        // The AI pick switch, the plan mode and Premium move the day's plan (a stored pick shows or not, the slot mix,
        // the candidates) — re-read the plan, the stats and the records.
        if ('coachAiPick' in patch || 'coachPlanMode' in patch || 'leetcodePremium' in patch)
          void qc.invalidateQueries({ queryKey: qk.coach() });
        return next;
      }),
  });
}
