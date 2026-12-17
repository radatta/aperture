import { useEffect, useRef, useState } from 'react';
import { BUILD_SHA } from '../../shared/env';

// Is a newer version ready? Yes when the shell a reload would load now carries a different build from the one
// this page runs. A new service worker takes over by itself (vite.config.ts), but an open page keeps its old JS
// until it reloads. Comparing builds needs no event to have arrived, so it holds for a page that was suspended
// when the worker changed, and for several windows at once. "Different", not "newer": a rollback counts too.

const UPDATE_EVERY_MS = 60_000; // reg.update() at most this often, however many triggers fire
const TICK_MS = 60_000;
const HOUR_MS = 60 * 60_000; // how often an app that just stays open asks again
const ASLEEP_MS = 150_000; // a tick this late means the page was suspended: the same as coming back to it

// The build in a shell's HTML — the tag index.html stamps and health-check.mjs reads. null when there's none to
// read, or the placeholder was never filled: unknown never counts as different.
export function shellBuild(html: string): string | null {
  const sha = /<meta name="aperture-build" content="([^"]*)"/.exec(html)?.[1];
  return sha && !sha.startsWith('%') ? sha : null;
}

// Through the active worker, whose precache is what a reload gets. No query string: that would miss the precache
// and read the server's shell, which a reload wouldn't load yet.
async function readShell(): Promise<string | null> {
  try {
    const res = await fetch('/index.html', { cache: 'no-store' });
    return res.ok ? shellBuild(await res.text()) : null;
  } catch {
    return null;
  }
}

export interface UpdateWatch {
  setPaused(paused: boolean): void;
  stop(): void;
}

// Calls onShell with each shell build it reads, and onHour when the hourly check runs (open and on screen only:
// each update() is a request we pay for). Registers nothing itself: the plugin's script does, and where no
// worker exists (vite dev, tests) `ready` never resolves and this does nothing.
export function watchForUpdate(
  onShell: (build: string) => void,
  onHour: () => void = () => {},
): UpdateWatch {
  const sw = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
  let reg: ServiceWorkerRegistration | null = null;
  let stopped = false;
  let paused = false;
  let updatedAt = -Infinity;
  let tickedAt = Date.now();
  let hourAt = tickedAt;
  let asked = 0;
  const pending = new Set<ServiceWorker>(); // workers whose activation is being waited on

  const compare = async (updated = false) => {
    if (!reg || stopped || paused) return;
    // No worker controls this page (a forced reload), so it reads the server's shell, while a plain reload may
    // still get the old worker's. Only worth comparing once an update has found nothing left to install.
    if (!sw?.controller && !updated) return;
    // A reload now would still land on the old build. The worker's own events bring us back here.
    if (reg.installing || reg.waiting) return follow();
    const mine = ++asked;
    const build = await readShell();
    if (build && mine === asked && !stopped && !paused) onShell(build); // an older answer never wins
  };
  const onState = (e: Event) => {
    const worker = e.target as ServiceWorker;
    if (worker.state !== 'activated' && worker.state !== 'redundant') return;
    worker.removeEventListener('statechange', onState);
    pending.delete(worker);
    void compare();
  };
  const follow = () => {
    for (const worker of [reg?.installing, reg?.waiting])
      if (worker && !pending.has(worker)) {
        pending.add(worker);
        worker.addEventListener('statechange', onState);
      }
  };

  const check = () => {
    if (!reg || stopped || paused || document.visibilityState !== 'visible') return;
    void compare();
    if (Date.now() - updatedAt < UPDATE_EVERY_MS) return;
    updatedAt = Date.now();
    // Rejects offline, or when the worker is gone: nothing to say, the next check asks again.
    reg.update().then(
      () => void compare(true),
      () => {},
    );
  };
  const tick = () => {
    const now = Date.now();
    const slept = now - tickedAt > ASLEEP_MS;
    tickedAt = now;
    if (paused || document.visibilityState !== 'visible') return;
    if (!slept && now - hourAt < HOUR_MS) return;
    hourAt = now;
    onHour();
    check();
  };
  // A tick held up by the sleep can still run after this: the return was already counted, so it isn't a second one
  // (which would end a "Later" tapped in between).
  const onReturn = () => {
    tickedAt = Date.now();
    check();
  };
  // Back on screen is a check of its own, so the hour starts again from here.
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    hourAt = Date.now();
    onReturn();
  };
  const onChange = () => void compare();

  sw?.ready.then((r) => {
    if (stopped) return;
    reg = r;
    r.addEventListener('updatefound', follow);
    sw.addEventListener('controllerchange', onChange);
    check();
  });
  // Coming back, by every route a browser might report it: which of these a suspended Home Screen app gets isn't
  // documented, so the tick's late arrival counts as well.
  document.addEventListener('visibilitychange', onVisible);
  const returns = ['pageshow', 'focus', 'online'] as const;
  for (const e of returns) window.addEventListener(e, onReturn);
  const timer = setInterval(tick, TICK_MS);

  return {
    setPaused(next) {
      if (paused === next) return;
      paused = next;
      check();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      for (const e of returns) window.removeEventListener(e, onReturn);
      sw?.removeEventListener('controllerchange', onChange);
      reg?.removeEventListener('updatefound', follow);
      for (const worker of pending) worker.removeEventListener('statechange', onState);
    },
  };
}

// The last shell build read (null until one was), whether it differs from the running one, and how many hourly
// checks have run ("Later" lasts until the next).
export function useUpdateReady(paused: boolean): {
  shell: string | null;
  ready: boolean;
  hours: number;
} {
  const [shell, setShell] = useState<string | null>(null);
  const [hours, setHours] = useState(0);
  const watch = useRef<UpdateWatch | null>(null);
  useEffect(() => {
    const w = watchForUpdate(setShell, () => setHours((n) => n + 1));
    watch.current = w;
    return () => w.stop();
  }, []);
  useEffect(() => watch.current?.setPaused(paused), [paused]);
  return { shell, ready: shell !== null && shell !== BUILD_SHA, hours };
}
