import type { QueryClient } from '@tanstack/react-query';

// What the app has in flight, so a tap on the update bar never reloads over a save. Counted at the one `api`
// object (client.ts), because the mutation count alone misses the timers' direct calls and reads 0 between two
// steps of a chain (create a task, read the plan, add it to the day).
let open = 0;
let started = 0;
let failed = 0;
let round = 0; // only a test's reset moves it: a call from before it counts for nothing
const watchers = new Set<() => void>(); // the whenQuiet() waits under way; a test's reset ends them

export function countCalls<T extends object>(client: T): T {
  const wrapped = new Map<unknown, unknown>(); // one wrapper per function, so `api.x` keeps its identity
  return new Proxy(client, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!wrapped.has(value))
        wrapped.set(value, (...args: unknown[]) => {
          const out: unknown = value.apply(target, args);
          if (!(out instanceof Promise)) return out;
          const mine = round;
          open++;
          started++;
          // Watched on the side: the caller gets the client's own promise, rejection and all.
          out.then(
            () => {
              if (mine === round) open--;
            },
            () => {
              if (mine !== round) return;
              open--;
              failed++;
            },
          );
          return out;
        });
      return wrapped.get(value);
    },
  });
}

const POLL_MS = 50;
export const QUIET_MS = 300; // longer than the gap between two steps of a chain, a retry's backoff aside
export const QUIET_CAP_MS = 5000;

// quiet: nothing in flight for QUIET_MS, and nothing failed meanwhile. failed: it went quiet, but something
// didn't go through. busy: still going at the cap. Reads count too: a chain's steps are joined by them, and a
// slow one only costs a question.
export type Settled = 'quiet' | 'failed' | 'busy';

// React Query's own counts are read as well, for the waits that make no `api` call: a mutation paused offline, an
// attachment's upload to S3, and a failed read waiting up to ~2 s to try again, maybe in the middle of a chain.
export function whenQuiet(qc: QueryClient): Promise<Settled> {
  const failedBefore = failed;
  let mutationFailed = false;
  const unsubscribe = qc.getMutationCache().subscribe((e) => {
    if (e.type === 'updated' && e.action.type === 'error') mutationFailed = true;
  });
  return new Promise<Settled>((resolve) => {
    let seen = started;
    let waited = 0;
    let quiet = 0;
    const timer = setInterval(() => {
      waited += POLL_MS;
      const busy = open > 0 || started !== seen || qc.isMutating() > 0 || qc.isFetching() > 0;
      seen = started;
      quiet = busy ? 0 : quiet + POLL_MS;
      if (quiet >= QUIET_MS) finish(failed !== failedBefore || mutationFailed ? 'failed' : 'quiet');
      else if (waited >= QUIET_CAP_MS) finish('busy');
    }, POLL_MS);
    const end = () => {
      clearInterval(timer);
      unsubscribe();
      watchers.delete(end);
    };
    watchers.add(end);
    const finish = (how: Settled) => {
      end();
      resolve(how);
    };
  });
}

// Test hook: a call a test left hanging must not read as busy in the next one, nor its end as one fewer in flight
// there, and a watcher it left must not answer there.
export const resetCalls = (): void => {
  open = started = failed = 0;
  round++;
  for (const end of [...watchers]) end();
};
