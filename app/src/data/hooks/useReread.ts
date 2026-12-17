import { useQueryClient } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';

// A read of what a screen already shows, fresh from the server: the answer lands in the cache and comes back here.
// Rejects when the read fails.
export function useReread() {
  const qc = useQueryClient();
  return async <T>(queryKey: QueryKey): Promise<T> => {
    await qc.refetchQueries(
      { queryKey, exact: true },
      { throwOnError: true, cancelRefetch: false },
    );
    return qc.getQueryData<T>(queryKey)!;
  };
}
