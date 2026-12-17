import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../test/deferred';
import { countCalls, QUIET_CAP_MS, QUIET_MS, resetCalls, whenQuiet } from './calls';
import type { Settled } from './calls';

// A client like the stub: a class, whose methods need their own `this`.
class Client {
  #name = 'stub';
  next: Promise<unknown> = Promise.resolve();
  call() {
    return this.next;
  }
  async whoami(suffix: string) {
    return this.#name + suffix;
  }
}

let raw: Client;
let api: Client;
let qc: QueryClient;
const watch = () => {
  const seen: Settled[] = [];
  void whenQuiet(qc).then((s) => seen.push(s));
  return seen;
};

beforeEach(() => {
  vi.useFakeTimers();
  raw = new Client();
  api = countCalls(raw);
  qc = new QueryClient();
});

describe('countCalls', () => {
  it('passes arguments, results and `this` through', async () => {
    expect(await api.whoami('!')).toBe('stub!');
  });

  it('hands the caller the client’s own promise, so a failure reaches it unchanged', async () => {
    const boom = new Error('boom');
    raw.next = Promise.reject(boom);
    const got = api.call();
    expect(got).toBe(raw.next);
    await expect(got).rejects.toBe(boom);
  });

  it('keeps a method’s identity between reads', () => {
    const first = Reflect.get(api, 'call') as unknown;
    expect(Reflect.get(api, 'call')).toBe(first);
  });

  it('calls a method replaced after it was first read', async () => {
    void Reflect.get(api, 'whoami');
    vi.spyOn(raw, 'whoami').mockResolvedValue('replaced');
    expect(await api.whoami('!')).toBe('replaced');
  });
});

describe('whenQuiet', () => {
  it('settles after the quiet time when nothing is in flight', async () => {
    const seen = watch();
    await vi.advanceTimersByTimeAsync(QUIET_MS - 50);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toEqual(['quiet']);
  });

  it('waits for a direct call that no mutation wraps', async () => {
    const d = deferred();
    raw.next = d.promise;
    void api.call();
    const seen = watch();
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen).toEqual([]);
    d.resolve();
    await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
    expect(seen).toEqual(['quiet']);
  });

  it('holds through a chain: a write, a slow read, then another write', async () => {
    const steps = [deferred(), deferred(), deferred()];
    let landed = false;
    void (async () => {
      for (const s of steps) {
        raw.next = s.promise;
        await api.call();
      }
      landed = true;
    })();
    const seen = watch();
    for (const s of steps) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([]);
      s.resolve();
    }
    await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
    expect(landed).toBe(true);
    expect(seen).toEqual(['quiet']);
  });

  it('starts the quiet time again for a call that came and went between two looks', async () => {
    const seen = watch();
    await vi.advanceTimersByTimeAsync(QUIET_MS - 25);
    await api.call();
    await vi.advanceTimersByTimeAsync(QUIET_MS - 50);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(['quiet']);
  });

  it('says so when a call fails during the wait', async () => {
    const d = deferred();
    raw.next = d.promise;
    api.call().catch(() => {});
    const seen = watch();
    d.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
    expect(seen).toEqual(['failed']);
  });

  it('ignores a failure from before the wait', async () => {
    raw.next = Promise.reject(new Error('old'));
    await api.call().catch(() => {});
    const seen = watch();
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(seen).toEqual(['quiet']);
  });

  it('holds through a chain whose read failed just before and is waiting to try again', async () => {
    const reads = [Promise.reject(new Error('500')), Promise.resolve('plan')];
    let landed = false;
    void (async () => {
      await qc.fetchQuery({
        queryKey: ['plan'],
        queryFn: () => {
          raw.next = reads.shift()!;
          return api.call();
        },
        networkMode: 'always',
        retry: 1,
        retryDelay: 1800,
      });
      raw.next = Promise.resolve();
      await api.call();
      landed = true;
    })();
    await vi.advanceTimersByTimeAsync(50); // the read has failed: nothing is open
    const seen = watch();
    await vi.advanceTimersByTimeAsync(1700);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(QUIET_MS + 200);
    expect(landed).toBe(true);
    expect(seen).toEqual(['quiet']);
  });

  it('waits for a mutation that makes no api call, and reports its failure', async () => {
    const d = deferred();
    const upload = qc.getMutationCache().build(qc, { mutationFn: () => d.promise });
    upload.execute(undefined).catch(() => {});
    const seen = watch();
    await vi.advanceTimersByTimeAsync(2000);
    expect(seen).toEqual([]);
    d.reject(new Error('Upload failed'));
    await vi.advanceTimersByTimeAsync(QUIET_MS + 50);
    expect(seen).toEqual(['failed']);
  });

  it('gives up at the cap', async () => {
    raw.next = deferred().promise;
    void api.call();
    const seen = watch();
    await vi.advanceTimersByTimeAsync(QUIET_CAP_MS - 50);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toEqual(['busy']);
  });
});

// setup.ts resets between tests, with whatever the last one left running still there.
describe('resetCalls', () => {
  type Old = { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void };
  it('ends a watcher still waiting, so it never answers', async () => {
    raw.next = deferred().promise;
    void api.call();
    const seen = watch();
    resetCalls();
    await vi.advanceTimersByTimeAsync(QUIET_CAP_MS + QUIET_MS);
    expect(seen).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['lands', (d: Old) => d.resolve()],
    ['fails', (d: Old) => d.reject(new Error('old'))],
  ])('a call from before it that %s later counts for nothing', async (_, end) => {
    const old: Old = deferred();
    raw.next = old.promise;
    api.call().catch(() => {});
    resetCalls();
    raw.next = deferred().promise; // held open, as a save under test is
    void api.call();
    const seen = watch();
    end(old);
    await vi.advanceTimersByTimeAsync(QUIET_CAP_MS - 50);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toEqual(['busy']);
  });
});
