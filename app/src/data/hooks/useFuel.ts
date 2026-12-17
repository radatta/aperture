import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { FUEL_LIMITS, todayKey } from '@aperture/shared';
import type {
  FoodDayPatch,
  FoodEntryPatch,
  FoodInput,
  FuelImportChunk,
  FuelWriteResult,
  LogFoodInput,
  ProfileInput,
  TargetsInput,
} from '@aperture/shared';
import { useApi } from '../api-context';
import { qk } from '../queryKeys';
import { useSettings } from './useSettings';
import { useNow } from '../../lib/useNow';

// The app day, re-read on the shared minute clock (and when the tab shows again), so a page left open past
// the day's start moves to the new day instead of writing to the last one.
export function useFuelToday(): string {
  const { data: settings } = useSettings();
  return todayKey(settings?.dayStartHour ?? 4, useNow());
}

// One composed read per day (the engine's view): the page asks for stats, the Home card doesn't.
export function useFuelDay(day: string, stats = false) {
  const api = useApi();
  return useQuery({
    queryKey: qk.fuelDay(day, stats),
    queryFn: () => api.getFuelDay({ day, stats }),
  });
}

export function useUsuals() {
  const api = useApi();
  return useQuery({ queryKey: qk.fuelUsuals(), queryFn: () => api.listUsuals() });
}

export function useFuelTargets() {
  const api = useApi();
  return useQuery({ queryKey: qk.fuelTargets(), queryFn: () => api.getNutritionTargets() });
}

export function useNutritionProfile() {
  const api = useApi();
  return useQuery({ queryKey: qk.fuelProfile(), queryFn: () => api.getNutritionProfile() });
}

const invalidateFuel = (qc: QueryClient) => qc.invalidateQueries({ queryKey: qk.fuel() });

// A write answers the day after it: put that in the no-stats cache at once, then refresh the rest.
function landed(qc: QueryClient, r: FuelWriteResult) {
  qc.setQueryData(qk.fuelDay(r.view.day, false), r.view);
  void invalidateFuel(qc);
}

export function useLogFood() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: LogFoodInput) => api.logFood(input),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useUpdateFoodEntry(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: FoodEntryPatch }) =>
      api.updateFoodEntry(day, id, patch),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useDeleteFoodEntry(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteFoodEntry(day, id),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useSetFoodDay(day: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: FoodDayPatch) => api.setFoodDay(day, patch),
    onSuccess: (r) => landed(qc, r),
  });
}

export function useParseFood() {
  const api = useApi();
  return useMutation({ mutationFn: (text: string) => api.parseFood(text) });
}

export function useUpsertFood() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: FoodInput) => api.upsertFood(input),
    onSuccess: () => invalidateFuel(qc),
  });
}

export function useNeedsAllergens() {
  const api = useApi();
  return useQuery({
    queryKey: qk.fuelNeedsAllergens(),
    queryFn: () => api.searchFoods({ needsAllergens: true, limit: FUEL_LIMITS.searchLimit }),
  });
}

export function useSetFoodAllergens() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; tags: string[]; was: string[] | null }) =>
      api.setFoodAllergens(v.id, v.tags, v.was),
    onSuccess: () => invalidateFuel(qc),
  });
}

export function useSetTargets() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TargetsInput) => api.setNutritionTargets(input),
    onSuccess: () => invalidateFuel(qc),
  });
}

export function useDeleteTargets() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteNutritionTargets(id),
    onSuccess: () => invalidateFuel(qc),
  });
}

export function useSetProfile() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ProfileInput) => api.setNutritionProfile(input),
    onSuccess: () => invalidateFuel(qc),
  });
}

export function useImportFuel() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (chunk: FuelImportChunk) => api.importFuel(chunk),
    onSuccess: (_r, chunk) => {
      if (!chunk.dryRun) void invalidateFuel(qc);
    },
  });
}
