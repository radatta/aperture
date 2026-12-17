import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { BUILD_SHA } from '../../shared/env';
import { shellBuild, useUpdateReady, watchForUpdate } from './updateCheck';
import type { UpdateWatch } from './updateCheck';
import html from '../../../index.html?raw';
import viteConfig from '../../../vite.config.ts?raw';
import packageJson from '../../../package.json?raw';

const shellOf = (build: string) =>
  `<html><head><meta name="aperture-build" content="${build}" /></head></html>`;

class FakeWorker extends EventTarget {
  constructor(public state: string) {
    super();
  }
  go(state: string) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}
class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active = new FakeWorker('activated');
  update = vi.fn(async () => this);
}

let reg: FakeRegistration;
let container: EventTarget & { ready: Promise<FakeRegistration>; controller: object | null };
let served: () => Promise<Response>;
let fetched: ReturnType<typeof vi.fn<typeof fetch>>;
let watch: UpdateWatch | null = null;
let seen: string[];
let hours: number;

const flush = () => vi.advanceTimersByTimeAsync(0);
const start = async () => {
  seen = [];
  hours = 0;
  watch = watchForUpdate(
    (b) => seen.push(b),
    () => hours++,
  );
  await flush();
};
const setVisible = (v: boolean) =>
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(v ? 'visible' : 'hidden');
const serve = (build: string) => (served = async () => new Response(shellOf(build)));

beforeEach(() => {
  vi.useFakeTimers();
  reg = new FakeRegistration();
  container = Object.assign(new EventTarget(), { ready: Promise.resolve(reg), controller: {} });
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
  serve('old');
  fetched = vi.fn<typeof fetch>(() => served());
  vi.stubGlobal('fetch', fetched);
  setVisible(true);
});
afterEach(() => {
  watch?.stop();
  watch = null;
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  vi.unstubAllGlobals();
});

describe('shellBuild', () => {
  it('reads the tag index.html stamps', () => {
    expect(html).toContain('<meta name="aperture-build" content="%VITE_BUILD_SHA%"');
    expect(shellBuild(html.replace('%VITE_BUILD_SHA%', 'abc1234'))).toBe('abc1234');
  });

  it.each([
    ['no tag', '<html></html>'],
    ['an empty value', shellOf('')],
    ['an unfilled placeholder', shellOf('%VITE_BUILD_SHA%')],
  ])('is unknown for %s', (_, html) => expect(shellBuild(html)).toBeNull());
});

// The design's other half lives in config: a worker that takes over by itself, and nothing that reloads for us.
describe('the service worker setup', () => {
  it('keeps autoUpdate, and nothing in the app imports the plugin’s self-reloading client', () => {
    expect(viteConfig).toMatch(/^\s*registerType: 'autoUpdate',/m);
    expect(packageJson).not.toContain('workbox-window');
    expect(viteConfig).toMatch(/^\s*inlineWorkboxRuntime: true,/m); // one request a check, not two
    const sources = import.meta.glob<string>('../../**/*.{ts,tsx}', {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    const importers = Object.entries(sources).filter(([, src]) =>
      /(from|import\()\s*['"]virtual:pwa-register/.test(src),
    );
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(importers).toEqual([]);
    // Only the bar's tap reloads, and a page chunk that failed to load.
    const reloaders = Object.entries(sources)
      .filter(([path, src]) => !path.includes('.test.') && /location\s*\.\s*reload/.test(src))
      .map(([path]) => path.split('/').at(-1));
    expect(reloaders.sort()).toEqual(['lazyPage.tsx', 'reload.ts']);
  });
});

describe('watchForUpdate', () => {
  it('checks on open: updates the worker and reads the shell a reload would load', async () => {
    await start();
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(new Set(fetched.mock.calls.map(([url]) => url))).toEqual(new Set(['/index.html']));
    expect(seen.at(-1)).toBe('old');
  });

  it('does nothing without service workers', async () => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    await start();
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('waits for an installing worker to take over before reading the shell again', async () => {
    await start();
    const next = new FakeWorker('installing');
    reg.installing = next;
    reg.dispatchEvent(new Event('updatefound'));
    serve('new'); // what the server has: a reload now would still get the old worker's shell
    fetched.mockClear();
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(fetched).not.toHaveBeenCalled();
    reg.installing = null;
    reg.waiting = next;
    next.go('installed');
    await flush();
    expect(fetched).not.toHaveBeenCalled();
    reg.waiting = null;
    next.go('activated');
    await flush();
    expect(seen.at(-1)).toBe('new');
  });

  it('reads again when another window’s update took over', async () => {
    await start();
    serve('new');
    container.dispatchEvent(new Event('controllerchange'));
    await flush();
    expect(seen.at(-1)).toBe('new');
  });

  it.each([
    ['the app coming to the front', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['pageshow', () => window.dispatchEvent(new Event('pageshow'))],
    ['focus', () => window.dispatchEvent(new Event('focus'))],
    ['coming back online', () => window.dispatchEvent(new Event('online'))],
  ])('checks on %s', async (_, fire) => {
    await start();
    await vi.advanceTimersByTimeAsync(61_000);
    reg.update.mockClear();
    serve('new');
    fire();
    await flush();
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)).toBe('new');
  });

  it('counts a suspended clock as coming back, with no event at all', async () => {
    await start();
    reg.update.mockClear();
    vi.setSystemTime(Date.now() + 10 * 60_000); // the page slept: its timers did not run
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it('a tick held up by the sleep is not a second return: no hourly check on its heels', async () => {
    await start();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    document.dispatchEvent(new Event('visibilitychange')); // the return, before the late tick
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hours).toBe(0);
  });

  it('checks once an hour while it just stays open, and says so', async () => {
    await start();
    reg.update.mockClear();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(reg.update).not.toHaveBeenCalled();
    serve('new');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(hours).toBe(1);
    expect(seen.at(-1)).toBe('new');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(reg.update).toHaveBeenCalledTimes(2);
  });

  it('runs no hourly check off screen, and coming back costs one update, not two', async () => {
    await start();
    reg.update.mockClear();
    setVisible(false);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(reg.update).not.toHaveBeenCalled();
    setVisible(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it('updates at most once a minute, but always reads the shell', async () => {
    await start();
    fetched.mockClear();
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('focus'));
    await flush();
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it('asks nothing while hidden or paused, and checks when the pause ends', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(61_000);
    reg.update.mockClear();
    fetched.mockClear();
    setVisible(false);
    document.dispatchEvent(new Event('visibilitychange'));
    setVisible(true);
    watch!.setPaused(true);
    window.dispatchEvent(new Event('focus'));
    container.dispatchEvent(new Event('controllerchange'));
    await flush();
    expect(reg.update).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
    watch!.setPaused(false);
    await flush();
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(fetched).toHaveBeenCalled();
  });

  it.each([
    ['the shell can’t be fetched', async () => Promise.reject(new TypeError('offline'))],
    ['the answer isn’t OK', async () => new Response(shellOf('new'), { status: 503 })],
    ['the shell has no build', async () => new Response('<html></html>')],
  ])('says nothing when %s', async (_, answer: () => Promise<Response>) => {
    served = answer;
    await start();
    expect(seen).toEqual([]);
  });

  it('survives an update that is refused, and still reads the shell', async () => {
    reg.update.mockRejectedValue(new TypeError('offline'));
    await start();
    expect(seen).toEqual(['old']);
  });

  it('says nothing offline, when the update and the shell both fail', async () => {
    reg.update.mockRejectedValue(new TypeError('offline'));
    served = async () => Promise.reject(new TypeError('offline'));
    await start();
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(fetched).toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('never lets an older answer win', async () => {
    await start();
    let late!: (r: Response) => void;
    served = () => new Promise((r) => (late = r));
    window.dispatchEvent(new Event('focus'));
    serve('new');
    window.dispatchEvent(new Event('focus'));
    await flush();
    late(new Response(shellOf('old')));
    await flush();
    expect(seen.at(-1)).toBe('new');
  });

  it('on a page no worker controls, reads the shell only once an update has settled', async () => {
    container.controller = null;
    let done!: () => void;
    reg.update.mockImplementation(() => new Promise((r) => (done = () => r(reg))));
    await start();
    expect(fetched).not.toHaveBeenCalled();
    done();
    await flush();
    expect(seen).toEqual(['old']);
  });

  it('is silent after stop, with an answer still on its way', async () => {
    let late!: (r: Response) => void;
    served = () => new Promise((r) => (late = r));
    await start();
    watch!.stop();
    late(new Response(shellOf('new')));
    window.dispatchEvent(new Event('focus'));
    container.dispatchEvent(new Event('controllerchange'));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(seen).toEqual([]);
    expect(reg.update).toHaveBeenCalledTimes(1);
  });
});

// Every build that isn't the running one counts, an older one (a rollback) included; the running one never does.
describe('useUpdateReady', () => {
  it('is ready only while the shell differs from the running build', async () => {
    serve(BUILD_SHA);
    const { result, unmount } = renderHook(() => useUpdateReady(false));
    const back = () =>
      act(async () => {
        window.dispatchEvent(new Event('focus'));
        await flush();
      });
    expect(result.current).toMatchObject({ shell: null, ready: false });
    await back();
    expect(result.current).toMatchObject({ shell: BUILD_SHA, ready: false });
    serve('a-rollback');
    await back();
    expect(result.current).toMatchObject({ shell: 'a-rollback', ready: true });
    serve(BUILD_SHA);
    await back();
    expect(result.current.ready).toBe(false);
    unmount();
  });
});
