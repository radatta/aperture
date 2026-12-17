// Both worlds' real scripts (as the manifest loads them) over the fake LeetCode page in jsdom, with a fake
// extension API whose background answers like A1's server: the overlay's Start clicks LeetCode's own reset,
// confirm and timer; the binding resumes a reload; SPA navigation re-prompts.
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSDOM } from 'jsdom';
import {
  SITTING_ACTIVE_ERROR,
  SITTING_ENDED_ERROR,
  isUlid,
  normalizeSittingStart,
  problemCompanies,
  problemStatementText,
} from '@aperture/shared';
import {
  FetchedResponse,
  ISOLATED_JS,
  MAIN_JS,
  fakeExtension,
  fakeXHR,
  manifest,
  page,
  run,
  shadowRoots,
  src,
  trustedClick,
  trustedKey,
} from './load';

// Fake timers: every wait the scripts pay (retry ladders, intervals, Start's step timeouts, the debug flush) runs
// on a fake clock, and `until`/`settle` advance it in 10 ms steps (load.ts's real-time poll). The relay's
// webcrypto (importKey, sign, verify) finishes on node's threadpool, not as a microtask, so each step first waits
// in real time (`io`) until none is in flight: the fake clock is never more than one 10 ms step ahead of a sign or
// verify (one started by a timer mid-step), however slow the threadpool — F242: under load it ran seconds ahead,
// and timers fired that real time never would. Crypto takes no fake time, so a "nothing within N ms" check is as
// strong as before, and each `until` bound is exact.
// Opt-in stress, for a test that assumes timing (README → Tests): EXT_CRYPTO_JITTER_MS=N settles each call 0–N
// real ms late (the order of completions, a "lands within one real turn" assumption: the run that found F242);
// EXT_CRYPTO_LATENCY_MS=N adds 0–N fake ms (crypto racing the scripts' own timers); EXT_CRYPTO_SEED replays one.
const realSetTimeout = setTimeout;
const envMs = (name: string) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error(`${name}: whole milliseconds, not "${raw}"`);
  return n;
};
const JITTER_MS = envMs('EXT_CRYPTO_JITTER_MS');
const LATENCY_MS = envMs('EXT_CRYPTO_LATENCY_MS');
const SEED = envMs('EXT_CRYPTO_SEED') || Math.floor(Math.random() * 2 ** 31) + 1;
if (JITTER_MS || LATENCY_MS)
  console.log(
    `crypto stress: jitter ${JITTER_MS} ms, latency ${LATENCY_MS} ms, EXT_CRYPTO_SEED=${SEED}`,
  );
let seed = SEED;
const rand = () => {
  // mulberry32: small, seedable, enough for spreading delays
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const realWait = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
const fakeWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)); // the clock a test installed
const delayed = <T>(p: Promise<T>, max: number, wait: (ms: number) => Promise<void>) => {
  if (!max) return p;
  const w = () => wait(Math.floor(rand() * (max + 1)));
  return p.then(
    (v) => w().then(() => v),
    (e) =>
      w().then(() => {
        throw e;
      }),
  );
};
let cryptoInFlight = 0;
const subtle = globalThis.crypto.subtle as unknown as Record<
  string,
  (...a: unknown[]) => Promise<unknown>
>;
const realSubtle = new Map<string, unknown>();
for (const k of ['importKey', 'sign', 'verify']) {
  const real = subtle[k]!.bind(subtle);
  realSubtle.set(k, Object.getOwnPropertyDescriptor(subtle, k));
  subtle[k] = (...a: unknown[]) => {
    const p = real(...a); // a sync throw goes before the count goes up, so it can't stay up
    cryptoInFlight++;
    const done = delayed(p, JITTER_MS, realWait).finally(() => cryptoInFlight--);
    return delayed(done, LATENCY_MS, fakeWait); // outside the count: the clock must run for it to end
  };
}
afterAll(() => {
  for (const [k, d] of realSubtle)
    if (d) Object.defineProperty(subtle, k, d as PropertyDescriptor);
    else delete subtle[k]; // back to the prototype's own
});
const turn = () => new Promise<void>((r) => realSetTimeout(r, 0));
// A ceiling in real time, under vitest's 5 s test timeout, so a call that never settles fails as itself; real
// waits are milliseconds, and a jitter run's backlog gets room for it.
const IO_MAX_MS = 4_000 + 50 * JITTER_MS;
const io = async () => {
  const t0 = performance.now();
  do {
    await turn();
    if (performance.now() - t0 > IO_MAX_MS)
      throw new Error(`io: ${cryptoInFlight} crypto call(s) still in flight after ${IO_MAX_MS} ms`);
  } while (cryptoInFlight > 0);
};
const STEP = 10;
async function until<T>(fn: () => T | null | undefined | false, ms = 3000): Promise<T> {
  for (let t = 0; ; t += STEP) {
    await io();
    const v = fn();
    if (v) return v;
    if (t >= ms) throw new Error(`until: timed out after ${ms} ms waiting for ${String(fn)}`);
    await vi.advanceTimersByTimeAsync(STEP);
  }
}
// Real turns only, the fake clock held: what lands with no timer at all (the relay's crypto, storage, messages).
async function turns<T>(fn: () => T | null | undefined | false, n = 200): Promise<T> {
  for (let i = 0; i < n; i++) {
    await io();
    const v = fn();
    if (v) return v;
  }
  throw new Error(`turns: not within ${n} real turns: ${String(fn)}`);
}
const settle = async (ms: number) => {
  for (let t = 0; t < ms; t += STEP) {
    await io();
    await vi.advanceTimersByTimeAsync(STEP);
  }
  await io();
};

const { createServer } = createRequire(import.meta.url)('./fixtures/fake-leetcode-server.js');
const idl = createRequire(import.meta.url)('jsdom/lib/generated/idl/utils.js');
// A trusted window event (the browser's own focus), as content.js only acts on those.
function trustedFocus(w: Window & typeof globalThis) {
  const ev = idl.implForWrapper(new w.Event('focus'));
  ev.isTrusted = true;
  idl.implForWrapper(w)._dispatch(ev);
}
type Msg = {
  type: string;
  body?: Record<string, unknown>;
  events?: Array<{ id?: string; type: string; payload?: unknown }>;
  slug?: string;
};

// The background, as far as content.js can tell: A1's Start (resume by clientSittingId, one open sitting).
function fakeBackground(opts: { configured?: boolean } = {}) {
  const sittings: Array<{
    id: string;
    slug: string;
    clientSittingId: string;
    clientStartedAt: number;
    status: string;
  }> = [];
  const dismissed = new Set<string>();
  let n = 0;
  const bg = {
    sittings,
    refuse: null as null | { status: number; error: string },
    hold: null as null | Promise<void>, // the next Start's answer waits for it
    handle(msg: Msg): unknown {
      if (msg.type === 'start' && bg.hold) {
        const h = bg.hold;
        bg.hold = null;
        return h.then(() => bg.handle(msg));
      }
      if (msg.type === 'dismiss') dismissed.add(String(msg.slug));
      if (msg.type === 'undismiss') dismissed.delete(String(msg.slug));
      if (msg.type === 'dismissed?') return { dismissed: dismissed.has(String(msg.slug)) };
      if (msg.type !== 'start') return { ok: true };
      if (opts.configured === false)
        return {
          status: -1,
          json: null,
          error: 'Set the Aperture origin and device token in the extension’s options.',
        };
      if (bg.refuse)
        return {
          status: bg.refuse.status,
          json: { error: bg.refuse.error },
          error: bg.refuse.error,
        };
      const b = msg.body!;
      normalizeSittingStart(b as never); // what A1 refuses, this would throw on
      let s = sittings.find((x) => x.status === 'active' && x.slug === b.problemSlug);
      const other = sittings.find((x) => x.status === 'active' && x.slug !== b.problemSlug);
      if (!s && other)
        return { status: 400, json: { error: SITTING_ACTIVE_ERROR }, error: SITTING_ACTIVE_ERROR };
      const resumed = !!s;
      if (!s) {
        s = {
          id: `01SITTING0000000000000000${n++}`,
          slug: String(b.problemSlug),
          clientSittingId: String(b.clientSittingId),
          clientStartedAt: Number(b.startedAt),
          status: 'active',
        };
        sittings.push(s);
      }
      return {
        status: 200,
        json: {
          resumed,
          sitting: {
            ...s,
            problemSlug: s.slug,
            problemTitle: b.problemTitle,
            questionId: b.questionId,
          },
        },
      };
    },
  };
  return bg;
}

const pages: JSDOM[] = [];
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  pages.splice(0).forEach((d) => d.window.close()); // first: jsdom's close clears its timers on the fake clock
  vi.useRealTimers();
});

// `nextData`: the __NEXT_DATA__ a fresh load of LeetCode carries (it server-renders the problem doc there).
// `loading`: the scripts run while the page still parses, as Safari's document_start does (debug log 8) — the
// tag isn't there yet, and comes with DOMContentLoaded at `loaded()`. jsdom alone runs them at "interactive".
function open(
  path: string,
  ext: ReturnType<typeof fakeExtension>,
  opts: {
    nextData?: unknown;
    loading?: boolean;
    css?: { supports(p: string, v: string): boolean };
    lateHint?: boolean; // LeetCode names the question only on fake().sendHint()
    blobGql?: boolean; // LeetCode's GraphQL goes as Safari sends it: blob XHRs (fake-leetcode.js)
  } = {},
) {
  const tag =
    opts.nextData === undefined
      ? ''
      : `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(opts.nextData).replace(/</g, '\\u003c')}</script>`;
  let html = src('test/fixtures/fake-leetcode.html');
  if (!opts.loading) html = html.replace('</head>', `${tag}</head>`);
  const dom = page(`https://leetcode.com${path}`, html);
  pages.push(dom);
  const w = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
  let ready = 'loading';
  if (opts.loading) {
    Object.defineProperty(w.document, 'readyState', { get: () => ready, configurable: true });
    // jsdom's own DOMContentLoaded (it has parsed already) never reaches the scripts: only loaded()'s does.
    const early = (e: Event) => ready === 'loading' && e.stopImmediatePropagation();
    w.document.addEventListener('DOMContentLoaded', early, true);
  }
  const loaded = () => {
    w.document.head.insertAdjacentHTML('beforeend', tag);
    ready = 'interactive';
    w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  };
  const lc = createServer();
  let submitDelay = 0; // LeetCode answers a /submit/ this late (fake ms), set by delaySubmit
  const fetchFake = async (input: string | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url, w.location.href);
    if (submitDelay && /\/submit\/$/.test(url.pathname)) {
      const ms = submitDelay;
      await new Promise((r) => setTimeout(r, ms));
    }
    const body = init?.body != null ? String(init.body) : null;
    const r = lc.respond(url.pathname, init?.method ?? 'GET', body) ?? { status: 404, body: '{}' };
    return new FetchedResponse(r.body, {
      status: r.status,
      headers: { 'content-type': 'application/json' },
      url: url.href,
    });
  };
  const rootOf = shadowRoots(dom);
  if (opts.css) (w as Record<string, unknown>).CSS = opts.css; // the browser's CSS namespace, as the page's scripts see it
  w.__fakeOpts = { lateHint: !!opts.lateHint, blobGql: !!opts.blobGql };
  // The page's own Date is the realm's, which fake timers don't reach: give it the fake one, so the scripts'
  // deadlines (waitFor, the batcher, the badge minutes) run on the same clock as their timers.
  Object.defineProperty(w, 'Date', { value: Date, configurable: true, writable: true });
  const answer = (url: string, body: string | null, method: string) =>
    (lc.respond(new URL(url, w.location.href).pathname, method, body) ?? { body: '{}' }).body;
  if (opts.blobGql) w.XMLHttpRequest = fakeXHR(w, answer) as unknown as typeof XMLHttpRequest;
  run(dom, MAIN_JS, { fetch: fetchFake });
  run(dom, ISOLATED_JS, { chrome: ext.api });
  run(dom, ['test/fixtures/fake-leetcode.js']);
  const host = () => w.document.querySelector('aperture-lc-overlay') as HTMLElement | null;
  const root = () => rootOf(host());
  const phase = () => root()?.querySelector('[data-phase]')?.getAttribute('data-phase');
  const text = () => root()?.textContent ?? '';
  const button = (ap: string) => root()?.querySelector(`[data-ap=${ap}]`) as HTMLElement | null;
  const badge = () =>
    rootOf(w.document.querySelector('aperture-lc-badge'))?.querySelector('[data-ap=badge]')
      ?.textContent;
  const tap = (ap: string) => trustedClick(button(ap)!);
  const badgeHost = () => w.document.querySelector('aperture-lc-badge') as HTMLElement | null;
  const pill = () =>
    (rootOf(badgeHost())?.querySelector('[data-ap=reopen]') ?? null) as HTMLButtonElement | null;
  const tapPill = () => trustedClick(pill()!);
  const fake = () =>
    w.__fake as {
      resets: number;
      submits: number;
      timerStarts: number;
      timerResets: number;
      timerOpens: number;
      strays: number;
      syncs: number;
      resetCloses: boolean;
      resetInert: boolean;
      submitInert: boolean;
      stickyPopup: boolean;
      timerResetClicks: number;
      toolbar2: boolean;
      resetDelayMs: number;
      slowNext: boolean;
      finishNext: () => void;
      fetchDoc: () => void;
      sendHint: () => void;
      setTimer: (s: Record<string, unknown>) => void;
    };
  const style = () => root()?.querySelector('style')?.textContent ?? '';
  const submitBtn = () =>
    w.document.querySelector('button[data-e2e-locator=console-submit-button]') as HTMLElement;
  const delaySubmit = (ms: number) => (submitDelay = ms);
  return {
    w,
    delaySubmit,
    phase,
    text,
    button,
    tap,
    badge,
    fake,
    style,
    loaded,
    pill,
    tapPill,
    badgeHost,
    submitBtn,
  };
}
const messages = (ext: ReturnType<typeof fakeExtension>, type: string) =>
  (ext.sent as Msg[]).filter((m) => m.type === type);
const sentEvents = (ext: ReturnType<typeof fakeExtension>) =>
  messages(ext, 'enqueue').flatMap((m) => m.events ?? []);

describe('the overlay on a LeetCode problem', () => {
  it('Start resets the editor, starts the timer and opens a sitting; capture flows; a reload resumes; a second problem is refused', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });

    const p = open('/problems/two-sum/description/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    // On the shipped selectors (no override), a timer never used: LeetCode's reset, then the opener and Start.
    expect(p.fake()).toMatchObject({
      resets: 1,
      timerStarts: 1,
      timerResets: 0,
      timerOpens: 1,
      strays: 0,
    });
    const [start] = messages(ext, 'start');
    expect(isUlid(String(start!.body!.clientSittingId))).toBe(true);
    expect(start!.body).toMatchObject({
      problemSlug: 'two-sum',
      problemTitle: 'Two Sum',
      difficulty: 'Easy',
      topicTags: ['Array', 'Hash Table'],
      lang: 'Python3',
    });
    // LeetCode names the question (syncedCode) on its own schedule: in the Start if it came first, else the
    // binding learns it — either way the sitting has it.
    expect([null, '1']).toContain(start!.body!.questionId);
    await until(
      () =>
        (ext.local.data['sitting:two-sum'] as { questionId?: string } | undefined)?.questionId ===
        '1',
    );
    await until(() => p.badge()?.startsWith('Aperture · 0m'));

    // Typing → a snapshot, held for its 30 s window; Submit → the judged submit at once, and the pending
    // snapshot goes ahead of it in the same hand-off; the timer read.
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    const syncs = p.fake().syncs;
    code.value += 'return [0, 1]\n';
    code.dispatchEvent(new p.w.Event('input'));
    await until(() => p.fake().syncs > syncs, 3000); // LeetCode's autosave went
    await settle(100); // and the relay has it
    expect(sentEvents(ext).some((e) => e.type === 'snapshot')).toBe(false);
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
    await until(() => sentEvents(ext).some((e) => e.type === 'submit'), 6000);
    const withSubmit = messages(ext, 'enqueue').find((m) =>
      m.events!.some((e) => e.type === 'submit'),
    )!;
    // The coach's config went with them (once a sitting): the note on, and nothing of the retired card.
    expect(withSubmit.events!.map((e) => e.type)).toEqual(['snapshot', 'coach', 'submit']);
    expect(withSubmit.events![1]!.payload).toEqual({ kind: 'config', nudge: true });
    expect((withSubmit.events![0]!.payload as { code: string }).code).toContain('return [0, 1]');
    const submit = sentEvents(ext).find((e) => e.type === 'submit')!;
    expect(submit.payload).toMatchObject({
      slug: 'two-sum',
      result: { state: 'SUCCESS', status_msg: 'Accepted' },
      request: { typed_code: code.value },
    });
    await until(() => sentEvents(ext).some((e) => e.type === 'timer'), 6000);
    // LeetCode's questionDetail after the submit late-fills the problem doc with a repeat Start.
    await until(() => messages(ext, 'start').some((m) => m.body!.problem), 6000);
    expect(new Set(messages(ext, 'start').map((m) => m.body!.clientSittingId))).toEqual(
      new Set([start!.body!.clientSittingId]),
    );

    // A reload mid-sitting: no overlay, no reset, the same sitting.
    const r = open('/problems/two-sum/description/', ext);
    await until(() => r.phase() === 'active', 6000);
    expect(r.fake()).toMatchObject({ resets: 0, timerStarts: 0, timerResets: 0, timerOpens: 0 });
    expect(bg.sittings).toHaveLength(1);

    // "Next problem" (an SPA nav) re-prompts; its Start is refused while two-sum is open.
    (r.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => r.phase() === 'prompt', 3000);
    r.tap('start');
    await until(() => r.phase() === 'failed', 8000);
    expect(r.text()).toContain(`${SITTING_ACTIVE_ERROR} Then Retry.`);
  }, 40_000);

  it('opens the sitting first, says LeetCode’s reset isn’t configured, and Continue without a clear goes active', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ selectors: { editorReset: null } }); // a step turned off in Options
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'failed');
    expect(p.text()).toContain('reset button isn’t configured');
    expect(bg.sittings).toHaveLength(1); // Aperture said yes before any click
    expect(p.button('look')).toBeNull(); // the sitting is open: Retry or Continue
    p.tap('continue');
    await until(() => p.phase() === 'active');
    expect(p.fake().resets).toBe(0);
    expect(bg.sittings).toHaveLength(1);
  });

  it('ignores a page script’s click on Start, and clicks nothing on LeetCode for a Start Aperture refuses', async () => {
    const bg = fakeBackground({ configured: false });
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.button('start')!.click(); // what a LeetCode script can do: an untrusted click
    p.button('look')!.click();
    await settle(300);
    expect(p.phase()).toBe('prompt');
    expect(messages(ext, 'start')).toEqual([]);
    p.tap('start');
    await until(() => p.phase() === 'failed');
    expect(p.text()).toContain('extension’s options');
    expect(messages(ext, 'start')).toHaveLength(1); // asked, refused — and nothing on LeetCode was clicked
    expect(p.fake()).toMatchObject({
      resets: 0,
      timerStarts: 0,
      timerResets: 0,
      timerOpens: 0,
      strays: 0,
    });
    // Nor can the page read what the overlay says: its root is closed and its host carries no state.
    const host = p.w.document.querySelector('aperture-lc-overlay')!;
    expect(host.shadowRoot).toBeNull();
    expect(host.getAttribute('data-phase')).toBeNull();
  });

  it('keeps the sitting when a reload’s resume is refused for any reason but its end', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    bg.refuse = { status: 401, error: 'Unauthorized' };
    const r = open('/problems/two-sum/', ext);
    await until(() => r.phase() === 'active', 6000);
    expect(ext.local.data['sitting:two-sum']).toBeTruthy();
    bg.refuse = { status: 400, error: SITTING_ENDED_ERROR };
    const e = open('/problems/two-sum/', ext);
    await until(() => e.phase() === 'prompt', 6000);
    expect(ext.local.data['sitting:two-sum']).toBeUndefined();
  }, 20_000);

  it('sends a submit judged after moving to the next problem to its own problem’s sitting', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    const sitting = (ext.local.data['sitting:two-sum'] as { sittingId: string }).sittingId;
    // Submit, and move on before LeetCode has judged it.
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.phase() === 'prompt', 3000); // the next problem asks, as ever
    const late = await until(
      () =>
        messages(ext, 'enqueue').find((m) => m.events!.some((e) => e.type === 'submit')) as
          (Msg & { sittingId?: string }) | undefined,
      6000,
    );
    expect(late).toMatchObject({ slug: 'two-sum', sittingId: sitting });
    expect(messages(ext, 'enqueue').every((m) => m.slug === 'two-sum')).toBe(true); // nothing to the next one
    expect(sentEvents(ext).some((e) => (e.type as string) === 'submitted')).toBe(false); // local only
  }, 20_000);

  it('sends a submit judged after leaving for the problem list to its problem’s sitting', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
    p.w.history.pushState({}, '', '/problemset/');
    await until(() => p.phase() === 'hidden', 3000);
    const late = await until(
      () =>
        messages(ext, 'enqueue').find((m) => m.events!.some((e) => e.type === 'submit')) as
          (Msg & { sittingId?: string }) | undefined,
      6000,
    );
    expect(late).toMatchObject({ slug: 'two-sum' });
  }, 20_000);

  it('hands the pending snapshot over when the page is hidden', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    const syncs = p.fake().syncs;
    code.value += 'return []\n';
    code.dispatchEvent(new p.w.Event('input'));
    await until(() => p.fake().syncs > syncs, 3000);
    await settle(100);
    expect(
      sentEvents(ext).some((e) => (e.payload as { code?: string })?.code?.includes('return []')),
    ).toBe(false);
    p.w.dispatchEvent(new p.w.Event('pagehide'));
    await until(() =>
      sentEvents(ext).some(
        (e) => e.type === 'snapshot' && (e.payload as { code: string }).code.includes('return []'),
      ),
    );
  }, 20_000);

  it('Just looking dismisses without touching the editor, and is remembered for the problem', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    expect(p.phase()).toBe('hidden');
    await until(() => messages(ext, 'dismiss').length === 1);
    const again = open('/problems/two-sum/', ext);
    await until(() => messages(ext, 'dismissed?').length === 2);
    await settle(300);
    expect(again.phase()).toBe('hidden');
    expect(again.fake()).toMatchObject({
      resets: 0,
      timerStarts: 0,
      timerResets: 0,
      timerOpens: 0,
    });
    // Nothing is captured for a problem with no sitting.
    const code = again.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.dispatchEvent(new again.w.Event('input'));
    await settle(800);
    expect(messages(ext, 'enqueue')).toEqual([]);
    expect(messages(ext, 'start')).toEqual([]);
  });
  it('after Just looking, the pill brings the prompt back and forgets the dismissal; Start then works', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    expect(p.pill()).toBeNull();
    p.tap('look');
    await until(() => !!p.pill());
    expect(p.pill()!.textContent).toBe('Aperture · Start a sitting');
    expect(p.badge()).toBeUndefined(); // the pill, not the status badge
    p.tapPill();
    await until(() => p.phase() === 'prompt');
    expect(p.pill()).toBeNull();
    await until(() => messages(ext, 'undismiss').length === 1);
    expect(messages(ext, 'undismiss')[0]).toMatchObject({ slug: 'two-sum' });
    expect(await logged(ext, 'pill')).toMatchObject({ trusted: true, ok: true });
    // A reload now prompts: the dismissal is gone.
    const again = open('/problems/two-sum/', ext);
    await until(() => again.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(p.pill()).toBeNull();
    expect(p.badge()).toContain('Aperture · ');
  }, 20_000);

  it('ignores a page script’s click on the pill, and a trusted one on a host the page tampered with', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    await until(() => !!p.pill());
    p.pill()!.click(); // not isTrusted
    // Something stacked after the host, and a host restyled: both checked at the click, before the poll.
    const cover = p.w.document.createElement('div');
    p.w.document.documentElement.appendChild(cover);
    p.tapPill();
    cover.remove();
    p.badgeHost()!.setAttribute('style', 'opacity: 0.01');
    p.tapPill();
    await settle(300);
    expect(p.phase()).toBe('hidden');
    expect(messages(ext, 'undismiss')).toEqual([]);
    await settle(600); // the poll puts the host back: a real click works again
    p.tapPill();
    await until(() => p.phase() === 'prompt');
  }, 20_000);

  it('the pill survives a reload and is the dismissed problem’s alone: not on Next, back on return, not on a list', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    await until(() => !!p.pill());
    const r = open('/problems/two-sum/', ext); // a reload: still dismissed this browser session
    await until(() => !!r.pill());
    expect(r.phase()).toBe('hidden');
    (r.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => r.phase() === 'prompt' && r.text().includes('Add Two Numbers'));
    expect(r.pill()).toBeNull();
    r.w.history.pushState({}, '', '/problems/two-sum/');
    await until(() => !!r.pill());
    expect(r.phase()).toBe('hidden');
    r.w.history.pushState({}, '', '/problemset/');
    await until(() => !r.pill());
    // Repeat: reopen, Just looking again, the pill again.
    r.w.history.pushState({}, '', '/problems/two-sum/');
    await until(() => !!r.pill());
    r.tapPill();
    await until(() => r.phase() === 'prompt');
    r.tap('look');
    await until(() => !!r.pill());
    expect(messages(ext, 'dismiss')).toHaveLength(2);
    expect(messages(ext, 'undismiss')).toHaveLength(1);
  }, 20_000);

  it('a nav its doc noticed before the 500 ms poll did still counts: straight back, the pill returns', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    await until(() => !!p.pill());
    await settle(1000); // the load's own page messages land first, so none is left to notice the way back
    // Next, then its doc (the one page message), and the new prompt, all with the clock held: the nav is the
    // doc's, the poll never sees Add Two Numbers' path...
    const t0 = Date.now();
    p.fake().slowNext = true;
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    p.fake().finishNext();
    await turns(() => p.phase() === 'prompt' && p.text().includes('Add Two Numbers'));
    await io(); // the doc itself, after the nav it waited for
    expect(Date.now()).toBe(t0);
    // ...and no message is left to notice going straight back: only the poll can (F238).
    p.w.history.pushState({}, '', '/problems/two-sum/');
    await until(() => !!p.pill());
    expect(p.phase()).toBe('hidden');
  });

  it('a pill over a binding Aperture already ended prompts, rather than doing nothing', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    await until(() => !!p.pill());
    // Another tab's sitting, already over by the background's word, its binding not yet cleared.
    await ext.local.set({
      'sitting:two-sum': {
        slug: 'two-sum',
        sittingId: 'S-old',
        clientSittingId: 'C',
        clientStartedAt: 1,
        questionId: null,
        title: 'Two Sum',
        problemSent: false,
      },
      'sync:two-sum': { sittingId: 'S-old', status: 'ended', at: 1 },
    });
    p.tapPill();
    await until(() => p.phase() === 'prompt');
    await until(() => messages(ext, 'undismiss').length === 1);
    expect(messages(ext, 'start')).toEqual([]);
  }, 20_000);

  it('shows no pill in a tab whose sitting is open; one opened in another tab meanwhile resumes on the pill', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    await until(() => !!p.pill());
    const other = open('/problems/two-sum/', ext); // a second tab, still dismissed: the pill there too
    await until(() => !!other.pill());
    other.tapPill();
    await until(() => other.phase() === 'prompt');
    other.tap('start');
    await until(() => other.phase() === 'active', 8000);
    expect(other.pill()).toBeNull();
    p.tapPill(); // the first tab's pill: the binding is there now, so it resumes, not prompts
    await until(() => p.phase() === 'active', 6000);
    expect(p.pill()).toBeNull();
    // Forgotten on this way too: once that sitting ends, the next visit prompts.
    await until(() => messages(ext, 'undismiss').length === 2);
    const ids = messages(ext, 'start').map((m) => m.body!.clientSittingId);
    expect(ids).toHaveLength(2); // the other tab's Start, then this tab's resume of the same sitting
    expect(new Set(ids).size).toBe(1);
    expect(bg.sittings).toHaveLength(1);
  }, 20_000);

  // LeetCode's timer as the debug log recorded it: a countdown left paused, a stopwatch left running, idle.
  const NOW = () => Date.now();
  const PAUSED_COUNTDOWN = () => ({
    mode: 'reverse',
    startTimestamp: null,
    pauseMs: 6550,
    endMs: 3600000,
    lastUsedEndMs: 3600000,
    status: 'pause',
    isUserPaused: true,
    alertMinute: 10,
  });
  const RUNNING_STOPWATCH = () => ({
    mode: 'forward',
    startTimestamp: NOW() - 90_000,
    pauseMs: null,
    endMs: null,
    lastUsedEndMs: 3600000,
    status: 'running',
    isUserPaused: false,
    alertMinute: 10,
  });
  const timerState = (p: ReturnType<typeof open>) =>
    JSON.parse(p.w.localStorage.getItem('QD_TIMER_STATE') ?? 'null') as {
      mode: string;
      status: string;
      startTimestamp: number | null;
    } | null;
  async function startOn(
    seed: Record<string, unknown> | null,
    opts: {
      selectors?: Record<string, unknown>;
      resetCloses?: boolean;
      debug?: boolean;
      toolbar2?: boolean; // read when the widget renders: set before the seed
      resetDelayMs?: number;
    } = {},
  ) {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    if (opts.selectors) await ext.local.set({ selectors: opts.selectors });
    if (opts.debug) await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    if (opts.toolbar2) p.fake().toolbar2 = true;
    if (opts.resetDelayMs) p.fake().resetDelayMs = opts.resetDelayMs;
    if (seed) p.fake().setTimer(seed);
    if (opts.resetCloses) p.fake().resetCloses = true;
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active' || p.phase() === 'failed', 8000);
    return { p, ext, bg };
  }

  it('restarts a timer left running or paused: LeetCode’s reset first, then Start from the pop-up that stays open', async () => {
    for (const [seed, mode] of [
      [PAUSED_COUNTDOWN(), 'reverse'],
      [RUNNING_STOPWATCH(), 'forward'],
    ] as const) {
      const { p } = await startOn(seed);
      expect(p.phase()).toBe('active');
      expect(p.fake()).toMatchObject({
        timerResets: 1,
        timerStarts: 1,
        timerOpens: 0,
        strays: 0,
      });
      const t = timerState(p)!;
      expect(t).toMatchObject({ mode, status: 'running' }); // the mode LeetCode last used, kept
      expect(Date.now() - t.startTimestamp!).toBeLessThan(5000); // started just now, not resumed
    }
  }, 30_000);

  // The toolbar LeetCode shows since 2026-11-13 (debug logs 10a, 11): Reset a plain button that resets with no
  // pop-up, and Start the idle clock's own control.
  it('on LeetCode’s current toolbar, restarts a paused or running timer: its Reset button, no pop-up, then its own Start', async () => {
    for (const [seed, mode] of [
      [PAUSED_COUNTDOWN(), 'reverse'],
      [RUNNING_STOPWATCH(), 'forward'],
    ] as const) {
      const { p, ext } = await startOn(seed, { toolbar2: true, debug: true, resetDelayMs: 600 });
      expect(p.phase()).toBe('active');
      expect(p.fake()).toMatchObject({
        timerResetClicks: 1,
        timerResets: 1,
        timerStarts: 1,
        timerOpens: 0,
        strays: 0,
      });
      const t = timerState(p)!;
      expect(t).toMatchObject({ mode, status: 'running' });
      expect(Date.now() - t.startTimestamp!).toBeLessThan(5000); // started just now, not the old count
      // The probe records the mode Start ended in: a running stopwatch stays a stopwatch (F154).
      expect(await logged(ext, 'timer')).toMatchObject({
        reset: true,
        started: true,
        mode,
        modeAfter: mode,
        statusAfter: 'running',
      });
      expect(await logged(ext, 'timer')).not.toHaveProperty('confirmed'); // nothing asked
      expect(await logged(ext, 'oc.reg')).toMatchObject({ v: manifest.version }); // the build the page loaded
    }
  }, 30_000);

  it('on LeetCode’s current toolbar, starts an idle timer from its own Start, with no reset', async () => {
    const { p } = await startOn(
      { ...RUNNING_STOPWATCH(), status: 'idle', startTimestamp: null },
      { toolbar2: true },
    );
    expect(p.phase()).toBe('active');
    expect(p.fake()).toMatchObject({ timerResetClicks: 0, timerOpens: 0, timerStarts: 1 });
    expect(timerState(p)).toMatchObject({ status: 'running' });
  }, 20_000);

  it('on LeetCode’s current toolbar, names a missing Reset, and a Reset that never lands; a fixed selector works on Retry', async () => {
    const { p, ext } = await startOn(PAUSED_COUNTDOWN(), {
      toolbar2: true,
      selectors: { timerReset: '#gone' },
    });
    expect(p.phase()).toBe('failed');
    expect(p.text()).toContain('Couldn’t find LeetCode’s timer reset (timerReset).');
    expect(p.fake()).toMatchObject({ timerResetClicks: 0, timerStarts: 0 });
    await ext.local.remove('selectors');
    await settle(100);
    p.tap('retry');
    await until(() => p.phase() === 'active', 8000);
    expect(p.fake()).toMatchObject({ timerResetClicks: 1, timerResets: 1, timerStarts: 1 });
    // Neither a pop-up nor idle after the click: said, and no Start clicked.
    const bg = fakeBackground();
    const ext2 = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const q = open('/problems/two-sum/', ext2);
    Object.assign(q.fake(), { toolbar2: true, resetInert: true });
    q.fake().setTimer(PAUSED_COUNTDOWN());
    await until(() => q.phase() === 'prompt');
    q.tap('start');
    await until(() => q.phase() === 'failed', 8000);
    expect(q.text()).toContain('didn’t reset or ask to confirm (timerReset, timerResetConfirm)');
    expect(q.fake()).toMatchObject({ timerResetClicks: 1, timerResets: 0, timerStarts: 0 });
  }, 30_000);

  it('opens an idle timer under either name', async () => {
    const forward = await startOn({ ...RUNNING_STOPWATCH(), status: 'idle', startTimestamp: null });
    expect(
      forward.p.w.document.querySelector('[data-fake=opener]')?.getAttribute('aria-label'),
    ).toBe('Stopwatch');
    expect(forward.p.fake()).toMatchObject({ timerOpens: 1, timerStarts: 1, timerResets: 0 });
    expect(timerState(forward.p)).toMatchObject({ mode: 'forward', status: 'running' });
    const { p } = await startOn({
      ...PAUSED_COUNTDOWN(),
      status: 'idle',
      pauseMs: null,
      isUserPaused: false,
    });
    expect(p.phase()).toBe('active');
    expect(p.w.document.querySelector('[data-fake=opener]')?.getAttribute('aria-label')).toBe(
      'Timer',
    );
    expect(p.fake()).toMatchObject({ timerOpens: 1, timerStarts: 1, timerResets: 0 });
    expect(timerState(p)).toMatchObject({ mode: 'reverse', status: 'running' });
  });

  it('still starts when LeetCode’s pop-up closes after its reset', async () => {
    const { p } = await startOn(PAUSED_COUNTDOWN(), { resetCloses: true });
    expect(p.phase()).toBe('active');
    expect(p.fake()).toMatchObject({ timerResets: 1, timerOpens: 1, timerStarts: 1 });
  }, 15_000);

  it('names the control it couldn’t find, clicks nothing else, and a fixed selector works on Retry; debug mode records the timer’s controls', async () => {
    const { p, ext } = await startOn(null, { selectors: { timerStart: 'button[' }, debug: true });
    expect(p.phase()).toBe('failed');
    expect(p.text()).toContain('Start button (timerStart)');
    expect(p.text()).toContain('Continue without the timer');
    expect(p.fake()).toMatchObject({ resets: 1, timerStarts: 0, strays: 0 });
    const log = await until(() => {
      const l = ext.local.data.debugLog as
        Array<{ type: string; roleButtons?: Array<{ attrs: Record<string, string> }> }> | undefined;
      return l?.find((e) => e.type === 'controls');
    }, 6000);
    expect(log!.roleButtons!.map((b) => b.attrs['aria-label'])).toContain('Stopwatch');
    // The way the failed step took is logged too: opened the idle timer, never started it.
    const path = await until(() =>
      (
        ext.local.data.debugLog as Array<{ type: string; opened?: boolean; started?: boolean }>
      )?.find((e) => e.type === 'timer'),
    );
    expect(path).toMatchObject({ status: null, opened: true }); // no timer state: never used
    expect(path).not.toHaveProperty('started');
    await ext.local.remove('selectors'); // the fix, pasted in Options: back to the defaults
    await settle(100);
    p.tap('retry');
    await until(() => p.phase() === 'active', 8000);
    expect(p.fake()).toMatchObject({ resets: 1, timerStarts: 1, strays: 0 });
  }, 20_000);

  it('finds no reset button when the toolbar gains an icon, rather than clicking a neighbour', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    const extra = p.w.document.createElement('button');
    extra.addEventListener('click', () => p.fake().strays++);
    p.w.document.querySelector('[data-fake=toolbar]')!.prepend(extra);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'failed', 8000);
    expect(p.text()).toContain('Couldn’t find LeetCode’s reset button (editorReset)');
    expect(p.fake()).toMatchObject({ resets: 0, strays: 0 });
  });

  // A signed-out page says so in its own data, and may have no reset button (F513).
  describe('on a page that says you’re signed out', () => {
    const SIGN_IN = 'You’re signed out of LeetCode. Sign in, reload this page, then Start.';
    const pageData = (isSignedIn?: boolean) => ({
      props: {
        pageProps: {
          dehydratedState: {
            queries: [
              { queryKey: ['globalData', {}], state: { data: { userStatus: { isSignedIn } } } },
            ],
          },
        },
      },
    });
    async function promptOn(isSignedIn: boolean | undefined, button: boolean) {
      const bg = fakeBackground();
      const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
      const p = open('/problems/two-sum/', ext, { nextData: pageData(isSignedIn) });
      const reset = p.w.document.querySelector('[data-fake=reset]')!;
      const spot = p.w.document.createComment(''); // the selector goes by its place in the toolbar
      if (!button) reset.replaceWith(spot);
      await until(() => p.phase() === 'prompt');
      return { bg, ext, p, putBack: () => spot.replaceWith(reset) };
    }
    const untouched = { resets: 0, timerStarts: 0, timerResets: 0, timerOpens: 0, strays: 0 };

    it('and has no reset button: Start says to sign in, opens no sitting and touches nothing; Retry starts once the button is there', async () => {
      const { bg, ext, p, putBack } = await promptOn(false, false);
      p.tap('start');
      await until(() => p.phase() === 'failed', 8000);
      expect(p.text()).toContain(SIGN_IN);
      expect(messages(ext, 'start')).toHaveLength(0);
      expect(bg.sittings).toHaveLength(0);
      expect(p.fake()).toMatchObject(untouched);
      expect(p.button('look')).not.toBeNull(); // nothing is open, so the way out is Just looking
      expect(p.button('continue')).toBeNull();
      putBack();
      p.tap('retry');
      await until(() => p.phase() === 'active', 8000);
      expect(bg.sittings).toHaveLength(1);
      expect(p.fake()).toMatchObject({ resets: 1, timerStarts: 1, strays: 0 });
    }, 20_000);

    it('but has its reset button: Start goes as ever', async () => {
      const { bg, p } = await promptOn(false, true);
      p.tap('start');
      await until(() => p.phase() === 'active', 8000);
      expect(bg.sittings).toHaveLength(1);
      expect(p.fake()).toMatchObject({ resets: 1, timerStarts: 1, strays: 0 });
    }, 20_000);

    it('never picks the sign-in words for a missing button alone: signed in, or a page that doesn’t say', async () => {
      for (const isSignedIn of [true, undefined]) {
        const { p } = await promptOn(isSignedIn, false);
        p.tap('start');
        await until(() => p.phase() === 'failed', 8000);
        expect(p.text()).toContain('Couldn’t find LeetCode’s reset button (editorReset)');
        expect(p.text()).not.toContain('signed out');
        expect(p.fake()).toMatchObject(untouched);
      }
    }, 20_000);

    it('a Start on the next problem never takes the last one’s answer', async () => {
      const { ext, p } = await promptOn(false, false);
      const t0 = Date.now();
      p.tap('start'); // looks for the button until t0 + 1.5 s
      await settle(200);
      expect(p.phase()).toBe('starting');
      (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
      await until(() => p.phase() === 'prompt', 1000);
      p.tap('start'); // at t0 + 0.2 s or later, so its own answer comes after t0 + 1.7 s
      await settle(t0 + 1600 - Date.now());
      expect(p.phase()).toBe('starting');
      await until(() => p.phase() === 'failed', 3000);
      expect(p.text()).toContain(SIGN_IN);
      expect(messages(ext, 'start')).toHaveLength(0);
    }, 20_000);
  });

  it('Retry after a failed confirm goes back to the reset once LeetCode’s dialog has gone, and repeats the confirm while it is open', async () => {
    const { p, ext } = await startOn(null, { selectors: { resetConfirm: '#gone' } });
    expect(p.phase()).toBe('failed');
    expect(p.text()).toContain('confirm button (resetConfirm)');
    const modal = () => p.w.document.querySelector('#editor [role="dialog"][aria-modal="true"]');
    expect(modal()).not.toBeNull(); // LeetCode's dialog is still asking; the streaks pop-over is beside it
    let resetClicks = 0;
    p.w.document.querySelector('[data-fake=reset]')!.addEventListener('click', () => resetClicks++);
    await ext.local.remove('selectors');
    await settle(100);
    p.tap('retry'); // the dialog is open: repeat the confirm, no second reset
    await until(() => p.phase() === 'active', 8000);
    expect(resetClicks).toBe(0);
    expect(p.fake().resets).toBe(1);

    // Again, with the user's own Cancel on LeetCode's dialog in between: Retry clicks the reset again.
    const again = await startOn(null, { selectors: { resetConfirm: '#gone' } });
    (again.p.w.document.querySelector('[data-fake=cancel]') as HTMLElement).click();
    let again2 = 0;
    again.p.w.document
      .querySelector('[data-fake=reset]')!
      .addEventListener('click', () => again2++);
    await again.ext.local.remove('selectors');
    await settle(100);
    again.p.tap('retry');
    await until(() => again.p.phase() === 'active', 8000);
    expect(again2).toBe(1);
    expect(again.p.fake()).toMatchObject({ resets: 1, strays: 0 });
  }, 30_000);
  it('says LeetCode’s timer didn’t ask to confirm its reset; Retry after our overlay dismissed its pop-up clicks Reset again, not the closing one', async () => {
    const { p, ext } = await startOn(PAUSED_COUNTDOWN(), {
      selectors: { timerResetConfirm: '#gone' },
    });
    expect(p.phase()).toBe('failed');
    expect(p.text()).toContain('didn’t reset or ask to confirm (timerReset, timerResetConfirm)');
    expect(p.text()).toContain('Continue without the timer');
    const open = () => p.w.document.querySelector('#radix-_r_c_[data-state="open"] button');
    expect(open()?.textContent).toMatch(/^Reset /); // LeetCode's pop-up is still asking
    await ext.local.remove('selectors');
    await settle(100);
    p.tap('retry'); // the click on our overlay dismisses it: closing, still in the DOM, inert
    await until(() => p.phase() === 'active', 8000);
    // LeetCode's Reset was clicked again (twice in all), and the pop-up's Reset once — in the open one.
    expect(p.fake()).toMatchObject({
      timerResetClicks: 2,
      timerResets: 1,
      timerStarts: 1,
      strays: 0,
    });
    expect(timerState(p)).toMatchObject({ mode: 'reverse', status: 'running' });
  }, 20_000);

  it('a Retry that finds LeetCode’s pop-up still open and asking confirms it, without clicking Reset again', async () => {
    const { p, ext } = await startOn(PAUSED_COUNTDOWN(), {
      selectors: { timerResetConfirm: '#gone' },
    });
    expect(p.phase()).toBe('failed');
    p.fake().stickyPopup = true; // this time the pop-up stays put through the click on our overlay
    await ext.local.remove('selectors');
    await settle(100);
    p.tap('retry');
    await until(() => p.phase() === 'active', 8000);
    expect(p.fake()).toMatchObject({
      timerResetClicks: 1,
      timerResets: 1,
      timerStarts: 1,
      strays: 0,
    });
  }, 20_000);

  it('says LeetCode’s timer didn’t reset when its Reset never lands, and clicks no Start', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    p.fake().setTimer(PAUSED_COUNTDOWN());
    p.fake().resetInert = true;
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'failed', 8000);
    expect(p.text()).toContain('LeetCode’s timer didn’t reset.');
    expect(p.fake()).toMatchObject({ timerResets: 1, timerStarts: 0, strays: 0 });
  });

  it('a timer key turned off in Options says the timer isn’t configured and clicks none of its controls', async () => {
    const { p } = await startOn(RUNNING_STOPWATCH(), { selectors: { timerOpen: null } });
    expect(p.phase()).toBe('failed');
    expect(p.text()).toContain('LeetCode’s timer isn’t configured');
    expect(p.fake()).toMatchObject({ resets: 1, timerResets: 0, timerOpens: 0, timerStarts: 0 });
    p.tap('continue');
    await until(() => p.phase() === 'active');
  });

  it('names the new problem after Next, not the one the tab title still names, and Starts it under that name', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt' && p.text().includes('Two Sum'));
    p.fake().slowNext = true;
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    // The tab title still names Two Sum and no doc has come: the slug's name, never the last problem's.
    await until(() => p.text().includes('Add Two Numbers'));
    expect(p.w.document.title).toBe('Two Sum - LeetCode');
    expect(p.text()).not.toContain('Two Sum');
    // The tab title catches up: the overlay repaints with it.
    p.w.document.title = 'add two numbers - LeetCode';
    await until(() => p.text().includes('add two numbers'), 3000);
    // LeetCode's doc arrives: its name wins, and the overlay repaints again.
    p.fake().finishNext();
    await until(() => p.text().includes('Add Two Numbers'), 3000);
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(messages(ext, 'start').at(-1)!.body).toMatchObject({
      problemSlug: 'add-two-numbers',
      problemTitle: 'Add Two Numbers',
    });
  }, 20_000);

  it('Starts with no difficulty or tags rather than the last problem’s, while the page still shows it', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.fake().slowNext = true;
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.text().includes('Add Two Numbers'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(messages(ext, 'start').at(-1)!.body).toMatchObject({
      problemSlug: 'add-two-numbers',
      problemTitle: 'Add Two Numbers',
      difficulty: null,
      topicTags: null,
    });
  }, 20_000);

  it('coming back to the tab re-sends LeetCode’s timer reading, so the badge learns of a Done marked in Aperture', async () => {
    const { p, ext } = await startOn(RUNNING_STOPWATCH());
    expect(p.phase()).toBe('active');
    const timers = () => sentEvents(ext).filter((e) => e.type === 'timer').length;
    await until(() => timers() >= 1, 8000);
    const before = timers();
    await settle(2500); // the timer's reading is unchanged: nothing new goes
    expect(timers()).toBe(before);
    trustedFocus(p.w);
    await until(() => timers() > before, 8000);
    // Aperture's answer to that send ended the sitting (the background writes sync:<slug>): the badge says so.
    const b = ext.local.data['sitting:two-sum'] as { sittingId: string };
    await ext.local.set({ 'sync:two-sum': { sittingId: b.sittingId, status: 'ended' } });
    await until(() => p.phase() === 'ended');
    expect(p.badge()).toBe('Aperture · Sitting ended in Aperture');
  }, 30_000);

  it('reads the background’s word itself when Safari doesn’t pass its storage changes on: synced, then ended', async () => {
    const { p, ext } = await startOn(RUNNING_STOPWATCH());
    expect(p.phase()).toBe('active');
    const b = ext.local.data['sitting:two-sum'] as { sittingId: string };
    // Written behind the page's back: no onChanged reaches it, as in Safari.
    ext.local.data['sync:two-sum'] = {
      sittingId: b.sittingId,
      status: 'active',
      lastSyncAt: Date.now(),
    };
    await until(() => p.badge()?.includes('synced'), 8000);
    ext.local.data['sync:two-sum'] = { sittingId: b.sittingId, status: 'ended' };
    await until(() => p.phase() === 'ended', 8000);
    expect(p.badge()).toBe('Aperture · Sitting ended in Aperture');
  }, 30_000);

  const TAB_NOT_FOUND = 'Invalid call to runtime.sendMessage(). Tab not found.';
  const submitClick = (p: ReturnType<typeof open>) =>
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
  const ids = (ms: Msg[]) => ms.flatMap((m) => m.events!.map((e) => String(e.id)));

  it('retries a hand-off Safari refuses (Tab not found), in order, and every refused event lands once', async () => {
    const bg = fakeBackground();
    let refusals = 2;
    const refused: Msg[] = [];
    const delivered: Msg[] = [];
    const ext = fakeExtension({
      onMessage: (m) => {
        const msg = m as Msg;
        const hasSubmit = msg.type === 'enqueue' && msg.events!.some((e) => e.type === 'submit');
        if (hasSubmit && refusals > 0) {
          refusals--;
          refused.push(msg);
          // Safari's refusal, then a reply that isn't the background's {ok: true} (its storage write failed).
          if (refusals === 1) throw new Error(TAB_NOT_FOUND);
          return { ok: false, error: 'QuotaExceededError' };
        }
        if (msg.type === 'enqueue') delivered.push(msg);
        return bg.handle(msg);
      },
    });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    submitClick(p);
    await until(() => refused.length === 1, 8000);
    // A second submit while the first is still being retried: it waits its turn and lands after it.
    submitClick(p);
    await until(
      () => delivered.flatMap((m) => m.events!).filter((e) => e.type === 'submit').length === 2,
      8000,
    );
    expect(refused).toHaveLength(2);
    const got = ids(delivered);
    for (const id of ids(refused)) expect(got.filter((x) => x === id)).toHaveLength(1);
    const submits = delivered.flatMap((m) => m.events!).filter((e) => e.type === 'submit');
    expect(got.indexOf(String(submits[0]!.id))).toBeLessThan(got.indexOf(String(submits[1]!.id)));
    expect(p.badge()).not.toContain('reload this page');
  }, 30_000);

  it('keeps a hand-off every try refused, says to keep the tab open (not reload) until it lands, and sends it again on coming back', async () => {
    const bg = fakeBackground();
    let refuse = true;
    const delivered: Msg[] = [];
    const ext = fakeExtension({
      onMessage: (m) => {
        const msg = m as Msg;
        if (msg.type === 'enqueue' && refuse) throw new Error(TAB_NOT_FOUND);
        if (msg.type === 'enqueue') delivered.push(msg);
        return bg.handle(msg);
      },
    });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    submitClick(p);
    await until(() => p.badge()?.includes('events waiting'), 20_000);
    await settle(5500); // past the badge's 5 s repaint: still says so
    // Not "reload": a reload would lose the kept events.
    expect(p.badge()).toBe(
      'Aperture · events waiting to reach the extension — retrying, keep this tab open',
    );
    // The extension itself gone (reloaded or updated): only then is a reload the way out.
    const runtime = ext.api.runtime as { id?: string };
    runtime.id = undefined;
    await until(() => p.badge()?.includes('the extension was reloaded — reload this page'), 7000);
    runtime.id = 'ext-id';
    // Taken out to try again, still refused: the badge keeps saying so through the retry waits.
    trustedFocus(p.w);
    await settle(1000);
    expect(p.badge()).toContain('events waiting');
    refuse = false;
    trustedFocus(p.w);
    // Behind any later batch still in its retry wait (at most 10 s), in order.
    await until(() => delivered.some((m) => m.events!.some((e) => e.type === 'submit')), 20_000);
    await until(() => !p.badge()?.includes('events waiting'), 3000);
  }, 75_000);

  it('stuck hand-offs’ warning takes the pill’s place, and the pill comes back once they land', async () => {
    const bg = fakeBackground();
    let refuse = true;
    const ext = fakeExtension({
      onMessage: (m) => {
        const msg = m as Msg;
        if (msg.type === 'enqueue' && refuse) throw new Error(TAB_NOT_FOUND);
        return bg.handle(msg);
      },
    });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    submitClick(p);
    await until(() => p.badge()?.includes('events waiting'), 20_000);
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.phase() === 'prompt' && p.text().includes('Add Two Numbers'));
    p.tap('look');
    await settle(300);
    expect(p.pill()).toBeNull();
    expect(p.badge()).toContain('events waiting');
    refuse = false;
    trustedFocus(p.w);
    await until(() => !!p.pill(), 25_000);
    expect(p.pill()!.textContent).toBe('Aperture · Start a sitting');
  }, 60_000);
});

// The debug log's first entry of a type (Options → Debug mode on), once its 2 s flush has written it.
type DebugEntry = { type: string } & Record<string, unknown>;
const logged = (ext: ReturnType<typeof fakeExtension>, type: string) =>
  until(() => (ext.local.data.debugLog as DebugEntry[] | undefined)?.find((e) => e.type === type));

// The problem doc a fresh load renders into __NEXT_DATA__ (debug log 8, 2026-11-10): the statement and the
// companies on a Start Safari never sees LeetCode fetch a doc for. Values synthetic.
describe('the problem doc from the page', () => {
  const SSR = {
    title: 'Two Sum',
    titleSlug: 'two-sum',
    questionId: '1',
    questionFrontendId: '1',
    difficulty: 'Easy',
    topicTags: [{ name: 'Array', slug: 'array' }],
    content: '<p>Find <code>two</code> numbers.</p>',
    companyTagStatsV2: '{"three_months":[{"name":"Acme","timesEncountered":3}]}',
    codeSnippets: [{ lang: 'Python3', langSlug: 'python3', code: 'class Solution: pass' }],
  };
  const nextData = (question: Record<string, unknown>) => ({
    props: {
      pageProps: {
        dehydratedState: {
          queries: [
            { queryKey: ['globalData', {}], state: { data: {} } },
            {
              queryKey: ['questionDetail', { titleSlug: question.titleSlug }],
              state: { data: { question } },
            },
          ],
        },
      },
    },
  });
  const startOf = (ext: ReturnType<typeof fakeExtension>) =>
    messages(ext, 'start')[0]!.body as Record<string, unknown> & { problem: unknown };

  it('a fresh load’s Start carries the statement and the companies, read as the server reads them', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/description/', ext, { nextData: nextData(SSR) });
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    const raw = startOf(ext).problem;
    expect(raw).toEqual(SSR); // whole: it fits the cap
    expect(startOf(ext)).toMatchObject({ frontendId: '1' }); // the page's, for display: no doc was fetched
    expect(problemStatementText({ raw })).toBe('Find two numbers.');
    expect(problemCompanies({ raw })).toEqual(['Acme']);
    expect(ext.local.data['sitting:two-sum']).toMatchObject({ problemSent: true });
    // The probe: sizes and shape only.
    expect(await logged(ext, 'pageDoc')).toMatchObject({
      when: 'load',
      chars: expect.any(Number), // the tag's length in characters, not bytes
      found: true,
      match: true,
      fit: 'whole',
      cleaned: 0,
    });
  }, 20_000);

  it('reads it at DOMContentLoaded when the scripts ran while the page was still loading, as in Safari', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const page = { ...SSR, title: 'Two Sum (page)' };
    const p = open('/problems/two-sum/', ext, { nextData: nextData(page), loading: true });
    await until(() => p.phase() === 'prompt');
    p.loaded();
    await until(() => p.text().includes('Two Sum (page)')); // read at load, before any Start
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext).problem).toEqual(page);
    expect(await logged(ext, 'pageDoc')).toMatchObject({
      when: 'load',
      readyState: 'interactive',
      found: true,
    });
  }, 20_000);

  it('takes the page’s display number only as up to six digits', async () => {
    for (const questionFrontendId of ['abc', '1234567', 12.5]) {
      const bg = fakeBackground();
      const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
      const p = open('/problems/two-sum/', ext, {
        nextData: nextData({ ...SSR, questionFrontendId }),
      });
      await until(() => p.phase() === 'prompt');
      p.tap('start');
      await until(() => p.phase() === 'active', 8000);
      expect(startOf(ext).frontendId, String(questionFrontendId)).toBeNull();
    }
  }, 30_000);

  it('an id the page made unprintable never stalls the Start', async () => {
    // The page's JSON parses to an own `toString: 0`, so String() of it throws inside startBody.
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext, {
      nextData: nextData({ ...SSR, questionFrontendId: { toString: 0 } }),
    });
    await until(() => p.phase() === 'prompt');
    p.w.localStorage.setItem('qd_solve_session:two-sum', '{"id":{"toString":0}}');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext)).toMatchObject({ frontendId: null, lcSolveSessionId: null });
  }, 20_000);

  it('a page doc A1 couldn’t store never blocks the Start: it goes cleaned, everything storable kept', async () => {
    const bg = fakeBackground(); // its Start runs A1’s normalizeSittingStart, which refuses an unstorable doc
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    let nested: unknown = 'too deep';
    for (let i = 0; i < 25; i++) nested = [nested];
    const odd = { ...SSR, likes: 2 ** 53, acRate: 1e-200, envInfo: { nested }, hints: ['h'] };
    const p = open('/problems/two-sum/', ext, { nextData: nextData(odd) });
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    // Through JSON: the body was built in the page's realm, whose Array isn't this one's.
    const raw = JSON.parse(JSON.stringify(startOf(ext).problem)) as Record<string, unknown>;
    expect(raw).toMatchObject({
      content: SSR.content,
      hints: ['h'],
      envInfo: { nested: expect.any(Array) },
    });
    expect(raw).not.toHaveProperty('likes');
    expect(raw).not.toHaveProperty('acRate');
    expect(await logged(ext, 'pageDoc')).toMatchObject({ fit: 'whole', cleaned: 3 });
  }, 20_000);

  it('blank page values never block the Start: a blank solve session, blank tag links, a blank slug name', async () => {
    // The fake background runs A1’s normalizeSittingStart, which refuses a blank required text.
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext); // no doc: the tags come from the page's links
    await until(() => p.phase() === 'prompt');
    p.w.localStorage.setItem('qd_solve_session:two-sum', '{"id":"   "}');
    p.w.document.body.insertAdjacentHTML(
      'beforeend',
      '<a href="/tag/-"></a><a href="/tag/ "> </a>',
    );
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext)).toMatchObject({
      lcSolveSessionId: null,
      topicTags: ['Array', 'Hash Table'],
    });
    // A slug that humanizes to nothing, with no doc and a tab title for another problem: named by the slug.
    const bg2 = fakeBackground();
    const ext2 = fakeExtension({ onMessage: (m) => bg2.handle(m as Msg) });
    const q = open('/problems/-/', ext2);
    await until(() => q.phase() === 'prompt');
    q.tap('start');
    await until(() => q.phase() === 'active', 8000);
    expect(startOf(ext2)).toMatchObject({ problemSlug: '-', problemTitle: '-' });
  }, 30_000);

  it('a page doc for another problem is ignored, even once the address names it', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const forged = {
      ...SSR,
      title: 'Forged Name',
      titleSlug: 'add-two-numbers',
      content: '<p>f</p>',
    };
    const p = open('/problems/two-sum/', ext, { nextData: nextData(forged) });
    await until(() => p.phase() === 'prompt' && p.text().includes('Two Sum'));
    p.fake().slowNext = true; // no doc of its own comes for the next problem
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.text().includes('Add Two Numbers'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext)).toMatchObject({
      problemSlug: 'add-two-numbers',
      problemTitle: 'Add Two Numbers',
      problem: null,
    });
    expect(p.text()).not.toContain('Forged Name');
  }, 20_000);

  it('LeetCode’s fetched doc wins over the page’s', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext, {
      nextData: nextData({ ...SSR, title: 'Two Sum (page)', questionFrontendId: '77' }),
    });
    await until(() => p.phase() === 'prompt' && p.text().includes('Two Sum (page)'));
    p.fake().fetchDoc();
    await until(() => !p.text().includes('(page)'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext)).toMatchObject({
      problemTitle: 'Two Sum',
      frontendId: '1', // the fetched doc's, over the page's 77
      problem: { title: 'Two Sum' },
    });
    expect(startOf(ext).problem).not.toHaveProperty('content'); // the fake server's doc has none
  }, 20_000);

  it('never takes a question id from the page: a forged one still lets the sitting’s snapshots through', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const forged = { ...SSR, questionId: '999', questionFrontendId: '999' };
    const p = open('/problems/two-sum/', ext, { nextData: nextData(forged) });
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    // The page's number is shown (display only); its question id is never taken.
    expect(startOf(ext)).toMatchObject({ frontendId: '999', problem: { questionId: '999' } });
    expect([null, '1']).toContain(startOf(ext).questionId);
    await until(
      () => (ext.local.data['sitting:two-sum'] as { questionId?: string }).questionId === '1',
    );
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.value += 'return [0, 1]\n';
    code.dispatchEvent(new p.w.Event('input'));
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
    await until(() => sentEvents(ext).some((e) => e.type === 'snapshot'), 6000);
  }, 20_000);

  it('a reload fills in the doc a Start went without', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(ext.local.data['sitting:two-sum']).toMatchObject({ problemSent: false });
    const r = open('/problems/two-sum/', ext, { nextData: nextData(SSR) });
    await until(() => r.phase() === 'active', 6000);
    await until(() => messages(ext, 'start').some((m) => m.body!.problem));
    expect(messages(ext, 'start').at(-1)!.body).toMatchObject({
      problem: { content: SSR.content },
    });
    await until(() => (ext.local.data['sitting:two-sum'] as { problemSent?: boolean }).problemSent);
    expect(bg.sittings).toHaveLength(1);
  }, 20_000);

  it('a fill whose binding learns the question id meanwhile still marks the doc sent', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const p = open('/problems/two-sum/', ext, {
      nextData: nextData(SSR),
      loading: true,
      lateHint: true,
    });
    await until(() => p.phase() === 'prompt');
    p.tap('start'); // before the page's doc is parsed, and before LeetCode names the question
    await until(() => p.phase() === 'active', 8000);
    const bound = () =>
      ext.local.data['sitting:two-sum'] as { questionId?: string | null; problemSent?: boolean };
    expect(bound()).toMatchObject({ questionId: null, problemSent: false });
    let release = () => {};
    bg.hold = new Promise<void>((res) => (release = res));
    p.loaded(); // the page's doc → the fill, held
    await until(() => messages(ext, 'start').length === 2);
    p.fake().sendHint(); // LeetCode names the question mid-fill: the binding is rewritten
    await until(() => bound().questionId === '1');
    release();
    await until(() => bound().problemSent === true);
    expect(bound().questionId).toBe('1');
  }, 20_000);

  it('a doc that comes while Start is still going is sent once the sitting is active', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    let release = () => {};
    bg.hold = new Promise<void>((res) => (release = res));
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => messages(ext, 'start').length === 1); // its body went without a doc
    p.fake().fetchDoc(); // LeetCode's doc lands while Aperture is still answering
    await settle(300);
    release();
    await until(() => p.phase() === 'active', 8000);
    expect(startOf(ext).problem).toBeNull();
    await until(() => messages(ext, 'start').some((m) => m.body!.problem), 6000);
    expect(new Set(messages(ext, 'start').map((m) => m.body!.clientSittingId)).size).toBe(1);
  }, 20_000);
});

// The doc LeetCode fetches itself: before Next, from the old page (debug log 9), and in Safari over blob XHRs.
describe('the problem doc LeetCode fetches', () => {
  const entries = (ext: ReturnType<typeof fakeExtension>, type: string) =>
    ((ext.local.data.debugLog as DebugEntry[] | undefined) ?? []).filter((e) => e.type === type);
  const lastStart = (ext: ReturnType<typeof fakeExtension>) =>
    messages(ext, 'start').at(-1)!.body as Record<string, unknown>;
  const next = (p: ReturnType<typeof open>) => {
    p.fake().slowNext = true; // no doc comes after the click: only the one fetched before it
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
  };
  const docFetch = (p: ReturnType<typeof open>, titleSlug: string) =>
    p.w.fetch('/graphql/', {
      method: 'POST',
      body: JSON.stringify({
        operationName: 'questionDetail',
        variables: { titleSlug },
        query: 'q',
      }),
    });

  it('keeps the doc LeetCode fetched before Next, and the next problem’s Start carries it', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt' && p.text().includes('Two Sum'));
    p.fake().finishNext(); // fetched from two-sum's page, for the problem Next goes to
    expect(await logged(ext, 'doc.keep')).toMatchObject({ on: false, n: 1 });
    expect(p.text()).not.toContain('Add Two Numbers'); // never used for the problem on screen
    next(p);
    await until(() => p.text().includes('Add Two Numbers'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(lastStart(ext)).toMatchObject({
      problemSlug: 'add-two-numbers',
      problemTitle: 'Add Two Numbers',
      questionId: '2',
      difficulty: 'Medium', // the doc's: with no doc it goes null (the slowNext tests above)
      problem: { titleSlug: 'add-two-numbers', title: 'Add Two Numbers' },
    });
    expect(ext.local.data['sitting:add-two-numbers']).toMatchObject({ problemSent: true });

    // Eight docs at most: a ninth evicts the oldest off screen.
    const bg2 = fakeBackground();
    const ext2 = fakeExtension({ onMessage: (m) => bg2.handle(m as Msg) });
    await ext2.local.set({ debug: true });
    const q = open('/problems/two-sum/', ext2);
    await until(() => q.phase() === 'prompt');
    q.fake().finishNext(); // the oldest
    await logged(ext2, 'doc.keep');
    for (let i = 1; i <= 8; i++) await docFetch(q, `other-${i}`);
    await until(() => entries(ext2, 'doc.keep').length >= 9);
    expect(entries(ext2, 'doc.keep').map((e) => e.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 8]);
    expect(entries(ext2, 'doc.keep').at(-1)).toMatchObject({ out: 'add-two-numbers' });
    next(q);
    await until(() => q.text().includes('Add Two Numbers'));
    q.tap('start');
    await until(() => q.phase() === 'active', 8000);
    expect(lastStart(ext2)).toMatchObject({
      problemSlug: 'add-two-numbers',
      difficulty: null,
      problem: null,
    });

    // The problem on screen keeps its doc even when it's the oldest: the oldest off screen goes instead.
    const ext3 = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await ext3.local.set({ debug: true });
    const r = open('/problems/two-sum/', ext3);
    await until(() => r.phase() === 'prompt');
    await docFetch(r, 'two-sum');
    expect(await logged(ext3, 'doc.keep')).toMatchObject({ on: true, n: 1, out: null });
    for (let i = 1; i <= 8; i++) await docFetch(r, `other-${i}`);
    await until(() => entries(ext3, 'doc.keep').length >= 9);
    expect(entries(ext3, 'doc.keep').at(-1)).toMatchObject({ on: false, n: 8, out: 'other-1' });
  }, 30_000);

  it('keeps a problem’s question id after its doc is evicted, for a Start back on it', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext); // its hint names question 1
    await until(() => p.phase() === 'prompt' && p.text().includes('Two Sum'));
    await docFetch(p, 'two-sum');
    await logged(ext, 'doc.keep');
    next(p);
    await until(() => p.text().includes('Add Two Numbers'));
    for (let i = 1; i <= 8; i++) await docFetch(p, `other-${i}`);
    await until(() => entries(ext, 'doc.keep').some((e) => e.out === 'two-sum'));
    p.w.history.pushState({}, '', '/problems/two-sum/'); // back, in the same load
    await until(() => p.text().includes('Two Sum'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(lastStart(ext)).toMatchObject({ problemSlug: 'two-sum', questionId: '1' });
  }, 30_000);

  it('learns a sitting’s question id from the doc kept while away, on coming back', async () => {
    const run = async (fetchAway: boolean) => {
      const bg = fakeBackground();
      const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
      // LeetCode never names the question; the page's own doc does, and must never be the source.
      const pageDoc = {
        title: 'Two Sum',
        titleSlug: 'two-sum',
        questionId: '1',
        difficulty: 'Easy',
      };
      const nextData = {
        props: {
          pageProps: {
            dehydratedState: {
              queries: [
                {
                  queryKey: ['questionDetail', { titleSlug: 'two-sum' }],
                  state: { data: { question: pageDoc } },
                },
              ],
            },
          },
        },
      };
      const p = open('/problems/two-sum/', ext, { lateHint: true, nextData });
      await until(() => p.phase() === 'prompt');
      p.tap('start');
      await until(() => p.phase() === 'active', 8000);
      const bound = () => ext.local.data['sitting:two-sum'] as { questionId?: string | null };
      expect(bound()).toMatchObject({ questionId: null });
      next(p);
      await until(() => p.text().includes('Add Two Numbers'));
      if (fetchAway) await docFetch(p, 'two-sum'); // kept by its own slug, learned from nothing yet
      await settle(200);
      expect(bound().questionId).toBeNull();
      p.w.history.pushState({}, '', '/problems/two-sum/'); // back, in the same load
      await until(() => p.phase() === 'active', 6000);
      return bound;
    };
    const learned = await run(true);
    await until(() => learned().questionId === '1');
    const none = await run(false);
    await settle(300);
    expect(none().questionId).toBeNull();
  }, 30_000);

  it('with GraphQL over blob XHRs, a Next’d problem’s Start has its doc and a Submit its details', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext, { blobGql: true });
    await until(() => p.phase() === 'prompt');
    p.fake().finishNext();
    await logged(ext, 'doc.keep');
    next(p);
    await until(() => p.text().includes('Add Two Numbers'));
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    expect(lastStart(ext)).toMatchObject({
      problemSlug: 'add-two-numbers',
      difficulty: 'Medium',
      problem: { titleSlug: 'add-two-numbers' },
    });
    (p.w.document.querySelector('[data-e2e-locator=console-submit-button]') as HTMLElement).click();
    await until(() => sentEvents(ext).some((e) => e.type === 'submitDetails'), 8000);
    expect(sentEvents(ext).find((e) => e.type === 'submit')).toMatchObject({
      payload: { slug: 'add-two-numbers', result: { status_msg: 'Accepted' } },
    });
    expect(sentEvents(ext).find((e) => e.type === 'submitDetails')).toMatchObject({
      payload: { details: { question: { titleSlug: 'add-two-numbers' } } },
    });
    // The probe: GraphQL read from blobs (syncedCode needs only its request), the submit and its check by
    // fetch, as in Safari.
    const wires = entries(ext, 'wire');
    expect(wires.filter((e) => e.how === 'xhr:blob-ok').map((e) => e.items)).toEqual(
      expect.arrayContaining([['problem'], ['submitDetails']]),
    );
    expect(wires.find((e) => JSON.stringify(e.ops) === '["syncedCode"]')).toMatchObject({
      how: 'xhr:skip',
      items: ['hint'],
    });
    expect(wires.some((e) => String(e.how).startsWith('xhr:type-'))).toBe(false);
    expect(wires.some((e) => e.how === 'fetch:ok')).toBe(true);
  }, 30_000);
});

describe('the scrim', () => {
  it('hides the editor: near-solid, blurred under both names; its probe is logged', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const asked: string[] = [];
    const css = { supports: (prop: string, v: string) => (asked.push(`${prop}: ${v}`), true) };
    const p = open('/problems/two-sum/', ext, { css });
    await until(() => p.phase() === 'prompt');
    const scrim = p.style().match(/\.scrim \{[^}]*\}/)?.[0] ?? '';
    expect(scrim).toContain('background: rgba(12, 14, 18, 0.94)');
    expect(scrim).toContain('-webkit-backdrop-filter: blur(20px)');
    expect(scrim).toMatch(/[^-]backdrop-filter: blur\(20px\)/);
    expect(await logged(ext, 'scrim')).toMatchObject({
      supports: { std: true, webkit: true },
      computed: expect.any(Object),
    });
    expect(asked).toEqual(['backdrop-filter: blur(20px)', '-webkit-backdrop-filter: blur(20px)']);
  });
});

describe('the debug log’s submit probe', () => {
  type How = DebugEntry & Record<string, unknown>;
  const hows = (ext: ReturnType<typeof fakeExtension>) =>
    ((ext.local.data.debugLog as How[] | undefined) ?? []).filter((e) => e.type === 'submit.how');

  it('Debug mode logs how a submit was made — a click or ⌘↵, trusted or not, and how long before — and nothing with it off', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.value += '# wrong\n';
    const judged = (n: number) =>
      until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === n, 6000);
    trustedClick(p.submitBtn());
    await judged(1);
    await settle(5000);
    p.submitBtn().click(); // a page script's
    await judged(2);
    await settle(5000);
    trustedKey(code, { key: 'a' }); // typing: heard, not the shortcut
    trustedKey(code, { key: 'Enter', metaKey: true });
    await judged(3);
    await settle(5000);
    trustedKey(code, { key: 'Enter', ctrlKey: true, repeat: true });
    await judged(4);
    await until(() => hows(ext).length === 4, 6000);
    const [a, b, c, d] = hows(ext);
    expect(a).toMatchObject({ click: 'trusted', key: null, open: true, note: 'no-verdict' });
    expect(b).toMatchObject({ click: 'untrusted', key: null, keys: 0, enters: 0, note: 'shown' });
    // Each submit starts fresh: c's ⌘↵ carries no click from b, 5 s before it.
    expect(c).toMatchObject({
      click: null,
      clickMs: null,
      key: 'trusted',
      mod: 'meta',
      repeat: false,
      inEditor: true,
      keys: 2,
      enters: 1,
      note: 'shown',
    });
    expect(d).toMatchObject({
      click: null,
      key: 'trusted',
      mod: 'ctrl',
      repeat: true,
      keys: 1,
      enters: 1,
    });
    for (const e of [a, b]) expect(e!.clickMs).toEqual(expect.any(Number));
    expect(c!.keyMs).toEqual(expect.any(Number));
    expect(c!.keyMs as number).toBeLessThan(1000);
    // Flags, fixed words, counts and ms only.
    for (const e of [a, b, c, d])
      expect(Object.keys(e!).sort()).toEqual(
        [
          'click',
          'clickMs',
          'enters',
          'inEditor',
          'key',
          'keyMs',
          'keys',
          'mod',
          'note',
          'open',
          'pg', // the page's random id (every entry)
          'repeat',
          'sq', // the page's entry sequence (every entry)
          't',
          'type',
        ].sort(),
      );

    const off = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    const q = open('/problems/two-sum/', off);
    await until(() => q.phase() === 'prompt');
    await settle(500);
    trustedKey(q.w.document.querySelector('[data-fake=code]')!, { key: 'Enter', metaKey: true });
    await until(() => q.fake().submits === 1, 6000);
    await settle(4000);
    expect(hows(off)).toEqual([]);
  }, 40_000);
});

// The probe session's recorder (F392/F393): what LeetCode's timer pop-up, tabs and duration fields answer
// to, the tab's visibility, late ticks and storage events. The pop-up here is synthetic, shaped like Radix's.
describe('the debug log’s timer probes', () => {
  const all = (ext: ReturnType<typeof fakeExtension>) =>
    (ext.local.data.debugLog as DebugEntry[] | undefined) ?? [];
  const of = (ext: ReturnType<typeof fakeExtension>, type: string) =>
    all(ext).filter((e) => e.type === type);
  const popupHtml =
    '<div role="dialog" id="radix-_r_t_" data-state="open" data-fake="timer-popup">' +
    '<div role="tablist"><button role="tab" aria-selected="false" data-state="inactive">Stopwatch</button>' +
    '<button role="tab" aria-selected="true" data-state="active">Timer</button></div>' +
    '<input type="number" min="0" max="23" value="0" aria-label="hr">' +
    '<input type="number" min="0" max="59" value="45" aria-label="min">' +
    '<button class="bg-sd-primary">Start Timer</button></div>';
  const mouse = (el: Element, type: string) =>
    el.dispatchEvent(new el.ownerDocument.defaultView!.MouseEvent(type, { bubbles: true }));

  it('logs the pop-up’s controls, presses, field edits, keys, state flips, alerts, visibility, storage events and late ticks', async () => {
    const ext = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    const d = p.w.document;
    d.body.insertAdjacentHTML('beforeend', popupHtml);
    const popup = d.querySelector('[data-fake=timer-popup]')!;
    const [stopwatch, timer] = [...popup.querySelectorAll('[role=tab]')];
    const min = popup.querySelector('input[aria-label=min]') as HTMLInputElement;
    await settle(10); // the pop-up's open dump lands before anything changes in it

    mouse(stopwatch!, 'pointerdown');
    mouse(stopwatch!, 'mousedown');
    stopwatch!.setAttribute('aria-selected', 'true');
    timer!.setAttribute('aria-selected', 'false');
    min.value = '30';
    min.dispatchEvent(new p.w.Event('input', { bubbles: true }));
    min.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: '3', bubbles: true }));
    min.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'a', bubbles: true })); // not a field key
    d.body.insertAdjacentHTML('beforeend', '<div role="alert">Time’s up</div>');
    mouse(d.querySelector('[data-fake=toggle]')!, 'mousedown'); // the toolbar's clock: the timer area
    d.dispatchEvent(new p.w.Event('visibilitychange'));
    p.w.dispatchEvent(
      new p.w.StorageEvent('storage', { key: 'QD_TIMER_STATE', newValue: '{"status":"pause"}' }),
    );
    p.w.dispatchEvent(new p.w.StorageEvent('storage', { key: 'csrftoken', newValue: 'x' }));
    p.w.localStorage.setItem('QD_TIMER_SETTINGS', '{"autoReset":true}');
    vi.setSystemTime(Date.now() + 5000); // the clock jumps with no timer run: a throttled tab
    await settle(3500);

    const opened = of(ext, 'dom.popup').find((e) => e.why === 'open')!;
    expect(opened.text).toContain('StopwatchTimer');
    const controls = opened.controls as Array<Record<string, unknown>>;
    expect(controls.map((c) => c.tag)).toEqual(['button', 'button', 'input', 'input', 'button']);
    expect(controls[3]).toMatchObject({ value: '45', min: '0', max: '59', disabled: false });
    // One settled re-dump after the presses and the edit, showing the new value.
    const after = of(ext, 'dom.popup').filter((e) => e.why !== 'open');
    expect(after).toHaveLength(1);
    expect((after[0]!.controls as Array<Record<string, unknown>>)[3]!.value).toBe('30');

    const presses = of(ext, 'press');
    expect(presses.map((e) => [e.ev, e.at])).toEqual([
      ['pointerdown', 'popup'],
      ['mousedown', 'popup'],
      ['mousedown', 'timer'],
    ]);
    expect((presses[0]!.up as unknown[]).length).toBe(3);
    expect(of(ext, 'input')).toMatchObject([{ ev: 'input', control: { value: '30' } }]);
    expect(of(ext, 'key').map((e) => e.key)).toEqual(['3']);
    expect(of(ext, 'dom.state').map((e) => [e.attr, e.value])).toEqual(
      expect.arrayContaining([
        ['aria-selected', 'true'],
        ['aria-selected', 'false'],
      ]),
    );
    expect(of(ext, 'dom.alert')).toMatchObject([{ text: 'Time’s up' }]);
    expect(of(ext, 'vis')).toMatchObject([{ ev: 'visibilitychange' }]);
    expect(of(ext, 'vis')[0]).toHaveProperty('timer');
    expect(of(ext, 'storage.event')).toEqual([
      expect.objectContaining({ key: 'QD_TIMER_STATE', value: '{"status":"pause"}' }),
      expect.objectContaining({ key: '[redacted]', value: '[redacted]' }),
    ]);
    expect(of(ext, 'storage').some((e) => e.key === 'QD_TIMER_SETTINGS')).toBe(true);
    expect(of(ext, 'tick')).toHaveLength(1); // the 1 s ticks before and after log nothing
    expect(of(ext, 'tick')[0]!.gapMs as number).toBeGreaterThan(5000);
  }, 20_000);

  it('keeps values only for the timer’s keys and short numeric fields, and never what an editor holds', async () => {
    const ext = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    const d = p.w.document;
    d.body.insertAdjacentHTML(
      'beforeend',
      '<div role="dialog" data-state="open" data-fake="form">' +
        '<input type="number" value="25" aria-label="min">' +
        '<input type="email" value="someone@example.com" aria-label="Email">' +
        '<input type="hidden" name="nonce" value="hiddenvalue1">' +
        '<input type="password" value="pw-value-1">' +
        '<input type="text" name="csrf_field" value="12">' +
        '<div contenteditable="true">a private note</div></div>',
    );
    // A pop-up holding an editor: no text, none of its controls.
    d.body.insertAdjacentHTML(
      'beforeend',
      '<div role="dialog" data-state="open" data-fake="diff"><div class="monaco-editor"><button>def solve(): pass</button></div><button>Close</button></div>',
    );
    // A textarea pop-up (a report form): Radix content carries tabindex=-1, so a press on its prose climbs to it.
    d.body.insertAdjacentHTML(
      'beforeend',
      '<div role="dialog" tabindex="-1" data-state="open" data-fake="note"><p>Report</p><textarea>a typed draft</textarea>' +
        '<select aria-label="level"><option value="Easy" selected>Easy</option></select>' +
        '<input autocomplete="one-time-code" value="482913"></div>',
    );
    d.body.insertAdjacentHTML('beforeend', '<div role="status" data-fake="clock">12:01</div>');
    await settle(10);
    const email = d.querySelector('input[type=email]') as HTMLInputElement;
    email.value = 'other@example.com';
    email.dispatchEvent(new p.w.Event('input', { bubbles: true }));
    // React mirrors typed text into the value attribute; a press on the field; a press on the note's prose.
    email.setAttribute('value', 'mirror@example.com');
    mouse(email, 'mousedown');
    mouse(d.querySelector('[data-fake=note] p')!, 'mousedown');
    const pw = d.querySelector('input[type=password]')!;
    pw.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: '7', bubbles: true }));
    // A ticking clock in the title logs once; a new shape logs again.
    const clock = d.querySelector('[data-fake=clock]')!;
    for (const title of ['12:01 Two Sum', '12:02 Two Sum', '12:03 Two Sum', 'Time’s up']) {
      d.title = title;
      clock.textContent = title.replace(' Two Sum', '');
      await settle(5);
    }
    p.w.dispatchEvent(
      new p.w.StorageEvent('storage', { key: 'draft_code_1', newValue: 'class Solution: pass' }),
    );
    p.w.dispatchEvent(
      new p.w.StorageEvent('storage', { key: 'QD_TIMER_HEARTBEAT', newValue: '1' }),
    );
    p.w.dispatchEvent(new p.w.StorageEvent('storage', { key: null, newValue: null }));
    p.w.localStorage.setItem('QD_NOTES', 'a private QD note');
    await settle(2500);

    const text = JSON.stringify(all(ext));
    for (const secret of [
      'someone@',
      'other@',
      'mirror@',
      'typed draft',
      '482913',
      'hiddenvalue1',
      'pw-value-1',
      'private note',
      'class Solution',
      'def solve',
      'private QD',
    ])
      expect(text).not.toContain(secret);
    const [form, diff] = ['form', 'diff'].map((f) =>
      of(ext, 'dom.popup').find(
        (e) => (e.popup as { attrs: Record<string, string> }).attrs['data-fake'] === f,
      )!,
    );
    const ctl = form!.controls as Array<Record<string, unknown>>;
    expect(ctl.map((c) => (c.attrs as Record<string, string>)['aria-label'] ?? c.tag)).toEqual([
      'min',
      'Email',
      'input',
      'input',
    ]);
    expect(ctl[0]).toMatchObject({ value: '25' });
    expect(ctl[1]).toMatchObject({ valueLen: 19 });
    expect(ctl[1]).not.toHaveProperty('value');
    expect(ctl[3]).not.toHaveProperty('value'); // named like a credential
    expect(diff).toMatchObject({ text: null, hasEditor: true });
    const note = of(ext, 'dom.popup').find(
      (e) => (e.popup as { attrs: Record<string, string> }).attrs['data-fake'] === 'note',
    )!;
    expect(note).toMatchObject({ text: null, hasEditor: true });
    expect(note.controls).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: 'Easy', tag: 'select' })]),
    );
    expect(of(ext, 'dom.state')).toEqual(
      expect.arrayContaining([expect.objectContaining({ attr: 'value', valueLen: 18 })]),
    );
    expect(of(ext, 'press').find((e) => e.ev === 'mousedown')).toMatchObject({
      target: { tag: 'input', valueLen: 17 },
    });
    expect(of(ext, 'key')).toEqual([]);
    expect(of(ext, 'title').map((e) => e.text)).toEqual(['12:01 Two Sum', 'Time’s up']);
    // A ticking clock in a live region: its arrival and its change of shape, not every tick.
    expect(
      of(ext, 'dom.alert')
        .filter((e) => (e.el as { attrs: Record<string, string> }).attrs['data-fake'] === 'clock')
        .map((e) => e.text),
    ).toEqual(['12:01', 'Time’s up']);
    expect((diff!.controls as unknown[]).length).toBe(1);
    expect(of(ext, 'input')).toMatchObject([{ control: { valueLen: 17 } }]);
    expect(of(ext, 'storage.event')).toEqual([
      expect.objectContaining({ key: 'draft_code_1', valueLen: 20 }),
      expect.objectContaining({ key: null, cleared: true }),
    ]);
    expect(of(ext, 'storage').find((e) => e.key === 'QD_NOTES')).toMatchObject({ valueLen: 17 });
    expect(of(ext, 'storage').some((e) => e.key === 'QD_TIMER_HEARTBEAT')).toBe(false);
  }, 20_000);

  it('names the control a press lands inside, ignores presses elsewhere, and writes what is left as the page goes', async () => {
    const ext = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    const d = p.w.document;
    const toggle = d.querySelector('[data-fake=toggle]')!;
    toggle.insertAdjacentHTML('beforeend', '<svg><path></path></svg>');
    d.body.insertAdjacentHTML(
      'beforeend',
      '<p data-fake="prose">A paragraph of the statement.</p>',
    );
    await settle(2500); // the first batch written
    mouse(toggle.querySelector('path')!, 'mousedown');
    mouse(d.querySelector('[data-fake=prose]')!, 'mousedown');
    p.w.dispatchEvent(new p.w.PageTransitionEvent('pagehide', { persisted: false }));
    // Written at once to its own key, before any 2 s write.
    await until(() => Object.keys(ext.local.data).some((k) => k.startsWith('debugTail.')), 500);
    const tail = Object.entries(ext.local.data).find(([k]) =>
      k.startsWith('debugTail.'),
    )![1] as DebugEntry[];
    expect(tail.map((e) => e.type)).toEqual(expect.arrayContaining(['press', 'vis']));
    expect(tail.find((e) => e.type === 'vis')).toMatchObject({ ev: 'pagehide', persisted: false });
    const press = tail.filter((e) => e.type === 'press');
    expect(press).toHaveLength(1);
    expect(press[0]).toMatchObject({
      at: 'timer',
      target: { attrs: { 'data-fake': 'toggle' } },
      hit: { tag: 'path' },
    });
    // The next write folds the tail in and drops its key; every entry names its page.
    mouse(toggle, 'mousedown');
    await settle(2500);
    expect(Object.keys(ext.local.data).some((k) => k.startsWith('debugTail.'))).toBe(false);
    expect(of(ext, 'vis').map((e) => e.ev)).toContain('pagehide');
    expect(new Set(all(ext).map((e) => e.pg)).size).toBe(1);
    expect(all(ext).every((e, i, a) => i === 0 || (a[i - 1]!.t as number) <= (e.t as number))).toBe(
      true,
    );
    // A tail folded twice (the page left between the write and the tail's removal) keeps each entry once.
    const before = all(ext).length;
    const again = all(ext).slice(-2);
    await ext.local.set({ 'debugTail.old.0': again });
    // A Web Lock that refuses writes unlocked rather than dropping the batch.
    Object.defineProperty(p.w.navigator, 'locks', {
      configurable: true,
      value: { request: () => Promise.reject(new Error('refused')) },
    });
    mouse(toggle, 'mousedown');
    await settle(2500);
    expect(all(ext).length).toBe(before + 1);
    expect('debugTail.old.0' in ext.local.data).toBe(false);
    expect(of(ext, 'oc').some((e) => JSON.stringify(e.keys).includes('debugTail'))).toBe(false);
  }, 20_000);

  it('describes nothing inside the code editor, and records nothing with Debug mode off', async () => {
    const ext = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await ext.local.set({ debug: true });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.w.document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="monaco-editor"><div role="dialog" data-state="open"><button aria-label="Reset">x</button><input value="secret code"></div></div>',
    );
    const inner = p.w.document.querySelector('.monaco-editor input') as HTMLInputElement;
    mouse(p.w.document.querySelector('.monaco-editor button')!, 'mousedown');
    inner.dispatchEvent(new p.w.Event('input', { bubbles: true }));
    await settle(2500);
    expect(of(ext, 'press')).toEqual([]);
    expect(of(ext, 'input')).toEqual([]);
    expect(of(ext, 'dom.popup')).toEqual([]);
    expect(JSON.stringify(all(ext))).not.toContain('secret code');

    const off = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    const q = open('/problems/two-sum/', off);
    await until(() => q.phase() === 'prompt');
    q.w.document.body.insertAdjacentHTML('beforeend', popupHtml);
    mouse(q.w.document.querySelector('[role=tab]')!, 'mousedown');
    q.w.document.dispatchEvent(new q.w.Event('visibilitychange'));
    await settle(2500);
    expect(all(off)).toEqual([]);
  }, 20_000);
});

describe('the debug log’s wire probe', () => {
  // Counts the isolated world's calls to wire.opNames (the parse only the probe needs).
  const counting = (p: ReturnType<typeof open>) => {
    const wire = (p.w as unknown as { ApertureLC: { wire: { opNames: (t: unknown) => string[] } } })
      .ApertureLC.wire;
    const real = wire.opNames;
    const calls = { n: 0 };
    wire.opNames = (t) => (calls.n++, real(t));
    return calls;
  };
  const traffic = async (p: ReturnType<typeof open>) => {
    p.fake().fetchDoc();
    await settle(300);
  };

  it('parses a request’s operation names only with Debug mode on, and logs them', async () => {
    const off = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    const p = open('/problems/two-sum/', off);
    await until(() => p.phase() === 'prompt');
    const calls = counting(p);
    await traffic(p);
    expect(calls.n).toBe(0);

    const on = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    await on.local.set({ debug: true });
    const q = open('/problems/two-sum/', on);
    await until(() => q.phase() === 'prompt');
    const seen = counting(q);
    await traffic(q);
    expect(seen.n).toBeGreaterThan(0);
    const entry = await until(() =>
      (on.local.data.debugLog as DebugEntry[] | undefined)?.find(
        (e) => e.type === 'wire' && JSON.stringify(e.ops) === '["questionDetail"]',
      ),
    );
    expect(entry).toMatchObject({
      how: 'fetch:ok',
      req: expect.any(Number),
      res: expect.any(Number),
    });
  }, 20_000);
});

// The coach (lib/coach.js): a submit — its request, clicked or ⌘↵ — within a minute of a failed one gets a note;
// nothing is ever held.
// The trace card is retired (2.2.0). And the binding two tabs share (F181).
describe('the resubmit note, and no trace card', () => {
  async function sitting(
    opts: { local?: Record<string, unknown>; path?: string; lateHint?: boolean } = {},
  ) {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    if (opts.local) await ext.local.set(opts.local);
    const p = open(opts.path ?? '/problems/two-sum/', ext, { lateHint: opts.lateHint });
    await until(() => p.phase() === 'prompt');
    p.tap('start');
    await until(() => p.phase() === 'active', 8000);
    return { p, ext, bg };
  }
  const coachEvents = (ext: ReturnType<typeof fakeExtension>) =>
    sentEvents(ext)
      .filter((e) => e.type === 'coach')
      .map((e) => e.payload as { kind: string } & Record<string, unknown>);
  const bound = (ext: ReturnType<typeof fakeExtension>) =>
    ext.local.data['sitting:two-sum'] as Record<string, unknown> & {
      sittingId: string;
      questionId?: string | null;
      problemSent?: boolean;
      coach?: Record<string, unknown>;
    };
  const noCard = (p: ReturnType<typeof open>) => {
    expect(p.w.document.querySelector('aperture-lc-coach')).toBeNull();
    expect(p.badge() ?? '').not.toMatch(/Trace|hold/);
  };

  it('the first Submit goes straight through: no card, no hold, no opener', async () => {
    const { p, ext } = await sitting();
    await settle(600);
    noCard(p);
    trustedClick(p.submitBtn());
    await until(() => p.fake().submits === 1, 6000);
    await until(() => sentEvents(ext).some((e) => e.type === 'submit'), 6000);
    noCard(p);
  }, 30_000);

  it('sends config once a sitting (the note’s switch alone), never again on a reload, and nothing for a submit', async () => {
    const { p, ext } = await sitting();
    trustedClick(p.submitBtn()); // a real click
    await until(() => p.fake().submits === 1, 6000);
    p.submitBtn().click(); // a page script's
    await until(() => p.fake().submits === 2, 6000);
    await until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === 2, 6000);
    const r = open('/problems/two-sum/', ext); // a reload, mid-sitting
    await until(() => r.phase() === 'active', 6000);
    await settle(4000);
    expect(coachEvents(ext)).toEqual([{ kind: 'config', nudge: true }]);
    expect(bound(ext).coach).toEqual({ config: true });
  }, 30_000);

  it('a binding from before 2.2.0, with the card’s state on it, resumes and sends no second config', async () => {
    const bg = fakeBackground();
    const ext = fakeExtension({ onMessage: (m) => bg.handle(m as Msg) });
    const first = open('/problems/two-sum/', ext);
    await until(() => first.phase() === 'prompt');
    first.tap('start');
    await until(() => first.phase() === 'active', 8000);
    await settle(3500);
    const b = bound(ext);
    // What the card's build (2.0.0) left on it: a trace, the hold fired, when.
    await ext.local.set({
      'sitting:two-sum': {
        ...b,
        coach: { config: true, trace: 'traced', traceAt: 1, held: true },
      },
    });
    const r = open('/problems/two-sum/', ext);
    await until(() => r.phase() === 'active', 6000);
    trustedClick(r.submitBtn());
    await until(() => r.fake().submits === 1, 6000);
    await settle(4000);
    noCard(r);
    expect(coachEvents(ext).map((k) => k.kind)).toEqual(['config']);
  }, 30_000);

  it('a submit within a minute of a failed one gets the note, however it was made; none after a minute, none after Accepted', async () => {
    const { p, ext } = await sitting();
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    const nudges = () => coachEvents(ext).filter((k) => k.kind === 'nudge-shown');
    const judged = (n: number) =>
      until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === n, 6000);
    code.value += '# wrong\n';
    trustedClick(p.submitBtn());
    await judged(1);
    expect(p.badge()).not.toContain('trace the failing input'); // no failed verdict before the first
    await settle(30_000);
    trustedClick(p.submitBtn()); // 30 s after a Wrong Answer
    await until(() => p.badge()?.includes('trace the failing input'));
    const shownAt = Date.now();
    await until(() => nudges().length === 1, 6000);
    expect(nudges()[0]!.gapMs).toBeGreaterThanOrEqual(30_000);
    expect(p.fake().submits).toBe(2); // the note never blocks
    await settle(7700 - (Date.now() - shownAt)); // still up at about 7.7 s
    expect(p.badge()).toContain('trace the failing input');
    await settle(1000); // gone by 8.7 s
    expect(p.badge()).not.toContain('trace the failing input');
    // 90 s after the second Wrong Answer: no note.
    await judged(2);
    await settle(90_000);
    trustedClick(p.submitBtn());
    await judged(3);
    // The fix, 10 s after the third Wrong Answer, by a page script's click(): a resubmit like any other — the note.
    await settle(10_000);
    code.value = code.value.replace('# wrong\n', '');
    p.submitBtn().click();
    await until(() => nudges().length === 2, 6000);
    await judged(4); // Accepted
    // 10 s after Accepted: no note — Accepted is the last verdict.
    await settle(10_000);
    trustedClick(p.submitBtn());
    await judged(5);
    await settle(4000);
    expect(nudges()).toHaveLength(2);
    expect(coachEvents(ext).map((k) => k.kind)).toEqual(['config', 'nudge-shown', 'nudge-shown']);
  }, 60_000);

  // After a Wrong Answer, the note's resubmit within the minute — the shared setup of the cases below.
  async function failedOnce(opts: { local?: Record<string, unknown> } = {}) {
    const s = await sitting(opts);
    const code = s.p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.value += '# wrong\n';
    s.p.submitBtn().click(); // the submit itself (a page script's click(): a submit like any other)
    await until(() => sentEvents(s.ext).some((e) => e.type === 'submit'), 6000);
    await settle(10_000);
    return s;
  }
  const noNote = async (p: ReturnType<typeof open>, ext: ReturnType<typeof fakeExtension>) => {
    await settle(4000);
    expect(p.badge() ?? '').not.toContain('trace the failing input');
    expect(coachEvents(ext).some((k) => k.kind === 'nudge-shown')).toBe(false);
  };

  const cmdEnter = (p: ReturnType<typeof open>) =>
    trustedKey(p.w.document.querySelector('[data-fake=code]')!, { key: 'Enter', metaKey: true });

  it('a ⌘↵ submit, with no click at all, within a minute of a failed one gets the note', async () => {
    const { p, ext } = await failedOnce();
    cmdEnter(p);
    await until(() => p.badge()?.includes('trace the failing input'), 6000);
    expect(p.fake().submits).toBe(2);
    const shown = await until(() => coachEvents(ext).find((k) => k.kind === 'nudge-shown'), 6000);
    expect(shown!.gapMs).toBeGreaterThanOrEqual(10_000);
  }, 30_000);

  it('a real click on Submit that sends no submit gets no note', async () => {
    const { p, ext } = await failedOnce();
    p.fake().submitInert = true;
    trustedClick(p.submitBtn());
    await noNote(p, ext);
    expect(p.fake().submits).toBe(1);
  }, 30_000);

  it('a submit requested before the last failed verdict landed gets no note, though LeetCode answers it after', async () => {
    const { p, ext } = await sitting({ local: { debug: true } });
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.value += '# wrong\n';
    trustedClick(p.submitBtn()); // judged within a few hundred ms
    p.delaySubmit(3000);
    trustedClick(p.submitBtn()); // requested now, answered 3 s on: after the first's Wrong Answer
    await until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === 2, 10_000);
    await noNote(p, ext);
    const hows = () =>
      ((ext.local.data.debugLog as DebugEntry[] | undefined) ?? []).filter(
        (e) => e.type === 'submit.how',
      );
    await until(() => hows().length === 2, 6000);
    expect(hows().map((e) => e.note)).toEqual(['no-verdict', 'early']);
  }, 30_000);

  it('two submits inside the minute get one note', async () => {
    const { p, ext } = await failedOnce();
    trustedClick(p.submitBtn());
    cmdEnter(p); // both requested before either verdict
    await until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === 3, 6000);
    await settle(4000);
    expect(coachEvents(ext).filter((k) => k.kind === 'nudge-shown')).toHaveLength(1);
  }, 30_000);

  it('a submit made here but answered after Next gets no note, here or back, and is never sent', async () => {
    const { p, ext } = await failedOnce();
    trustedClick(p.submitBtn()); // its /submit/ answers after the nav below
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.phase() === 'prompt', 3000);
    await until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === 2, 6000);
    p.w.history.back();
    await until(() => p.phase() === 'active', 6000);
    await noNote(p, ext);
  }, 30_000);

  it('a reload forgets the last verdict: the next submit gets no note', async () => {
    const { ext } = await failedOnce();
    const r = open('/problems/two-sum/', ext);
    await until(() => r.phase() === 'active', 6000);
    cmdEnter(r);
    await until(() => r.fake().submits === 1, 6000);
    await until(() => sentEvents(ext).filter((e) => e.type === 'submit').length === 2, 6000);
    await noNote(r, ext);
  }, 30_000);

  it('no sitting open: no note, nothing sent', async () => {
    const ext = fakeExtension({ onMessage: (m) => fakeBackground().handle(m as Msg) });
    const p = open('/problems/two-sum/', ext);
    await until(() => p.phase() === 'prompt');
    p.tap('look');
    const code = p.w.document.querySelector('[data-fake=code]') as HTMLTextAreaElement;
    code.value += '# wrong\n';
    trustedClick(p.submitBtn());
    await until(() => p.fake().submits === 1, 6000);
    await settle(5000);
    trustedClick(p.submitBtn());
    await until(() => p.fake().submits === 2, 6000);
    await settle(4000);
    expect(messages(ext, 'enqueue')).toEqual([]);
    noCard(p);
  }, 30_000);

  it('a sitting that ended after a failed verdict: the next submit gets no note', async () => {
    const { p, ext } = await failedOnce(); // the Wrong Answer is the open sitting's
    const { sittingId } = bound(ext);
    await ext.local.set({ 'sync:two-sum': { sittingId, status: 'ended', at: Date.now() } });
    await until(() => p.phase() !== 'active', 8000);
    trustedClick(p.submitBtn());
    await until(() => p.fake().submits === 2, 6000);
    await noNote(p, ext);
  }, 30_000);

  it('a note clears on leaving the problem, and the nudge switch off shows none', async () => {
    const { p } = await failedOnce();
    trustedClick(p.submitBtn());
    await until(() => p.badge()?.includes('trace the failing input'));
    (p.w.document.querySelector('[data-fake=next]') as HTMLElement).click();
    await until(() => p.phase() === 'prompt');
    p.w.history.back();
    await until(() => p.phase() === 'active', 6000);
    expect(p.badge()).not.toContain('trace the failing input');

    const off = await failedOnce({ local: { coachNudge: false } });
    trustedClick(off.p.submitBtn()); // 10 s after a Wrong Answer, the note off
    await until(() => off.p.fake().submits === 2, 6000);
    await noNote(off.p, off.ext);
    expect(coachEvents(off.ext)[0]).toMatchObject({ kind: 'config', nudge: false });
  }, 40_000);

  it('an Options change mid-sitting applies at once: the note turned off shows none', async () => {
    const { p, ext } = await failedOnce();
    await ext.local.set({ coachNudge: false });
    await settle(100);
    trustedClick(p.submitBtn());
    await until(() => p.fake().submits === 2, 6000);
    await noNote(p, ext);
  }, 30_000);

  // F181: each tab holds the binding in memory; a write is a patch merged into what storage holds now.
  it('two tabs on one sitting: one learns the question id, then the other fills the doc; storage keeps both', async () => {
    const { p: a, ext, bg } = await sitting({ lateHint: true });
    const b = open('/problems/two-sum/', ext, { lateHint: true }); // a second tab, resuming
    await until(() => b.phase() === 'active', 6000);
    await settle(3500);
    expect(bound(ext)).toMatchObject({ questionId: null, problemSent: false });
    a.fake().sendHint(); // tab A learns the question id
    await until(() => bound(ext).questionId === '1');
    const starts = messages(ext, 'start').length;
    b.fake().fetchDoc(); // tab B's LeetCode fetches the doc: B fills it in, from its own copy of the binding
    await until(() => bound(ext).problemSent === true, 6000);
    expect(bound(ext).questionId).toBe('1'); // B's write kept A's
    expect(messages(ext, 'start')).toHaveLength(starts + 1);
    // A adopted B's write: its own doc now sends no second fill.
    await settle(5100);
    a.fake().fetchDoc();
    await settle(3000);
    expect(messages(ext, 'start')).toHaveLength(starts + 1);
    expect(bg.sittings).toHaveLength(1);
    // One config across both tabs.
    expect(coachEvents(ext).map((k) => k.kind)).toEqual(['config']);
  }, 30_000);

  it('a patch merges into another tab’s write it never heard of: storage keeps both', async () => {
    const { ext } = await sitting({ lateHint: true });
    const b = open('/problems/two-sum/', ext, { lateHint: true });
    await until(() => b.phase() === 'active', 6000);
    await settle(3500);
    // Tab A's fill lands with no change event (Safari), and before tab B's next 5 s reread.
    ext.local.data['sitting:two-sum'] = { ...bound(ext), problemSent: true };
    b.fake().sendHint(); // B learns the question id, from its own copy, which still says problemSent: false
    await until(() => bound(ext).questionId === '1', 3000);
    expect(bound(ext).problemSent).toBe(true); // a whole-object write from B would have undone A's
  }, 30_000);

  it('another tab’s write is adopted from the 5 s reread when Safari passes no change event', async () => {
    const { p: a, ext } = await sitting({ lateHint: true });
    const b = open('/problems/two-sum/', ext, { lateHint: true });
    await until(() => b.phase() === 'active', 6000);
    await settle(3500);
    // A write no change event reports (Safari): straight into storage's data.
    const cur = bound(ext);
    ext.local.data['sitting:two-sum'] = { ...cur, questionId: '1', problemSent: true };
    await settle(5100);
    const starts = messages(ext, 'start').length;
    a.fake().fetchDoc(); // A would fill it in, had it not adopted problemSent
    await settle(3000);
    expect(messages(ext, 'start')).toHaveLength(starts);
    expect(bound(ext)).toMatchObject({ questionId: '1', problemSent: true });
  }, 30_000);

  it('a patch never brings back a binding another tab cleared before it read', async () => {
    const { p: a, ext } = await sitting({ lateHint: true });
    await settle(3500);
    const realGet = ext.local.get.bind(ext.local);
    let reads = 0;
    ext.local.get = (async (keys?: string | string[] | null) => {
      if (keys === 'sitting:two-sum') reads++; // the patch's own read
      return realGet(keys);
    }) as typeof ext.local.get;
    // The sitting ended and another tab cleared the binding, unheard by this one.
    delete ext.local.data['sitting:two-sum'];
    a.fake().sendHint();
    await until(() => reads === 1); // the patch ran
    await settle(3000);
    expect(ext.local.data['sitting:two-sum']).toBeUndefined();
  }, 30_000);

  it('a sitting that ends while a patch is reading stays cleared: the tab’s writes go in order', async () => {
    const { p: a, ext } = await sitting({ lateHint: true });
    await settle(3500);
    const { sittingId } = bound(ext);
    // The patch's read answers with the binding as it was, but only once the end has been handled.
    const realGet = ext.local.get.bind(ext.local);
    let release = () => {};
    const held = new Promise<void>((res) => (release = res));
    let reads = 0;
    ext.local.get = (async (keys?: string | string[] | null) => {
      const out = await realGet(keys);
      if (keys === 'sitting:two-sum') {
        reads++;
        await held;
      }
      return out;
    }) as typeof ext.local.get;
    a.fake().sendHint(); // learnQuestionId: a patch, its read now held
    await until(() => reads === 1);
    await ext.local.set({ 'sync:two-sum': { sittingId, status: 'ended', at: Date.now() } });
    await until(() => a.badge()?.includes('Sitting ended in Aperture'));
    release();
    await settle(1000);
    expect(ext.local.data['sitting:two-sum']).toBeUndefined();
    expect(ext.local.data['sync:two-sum']).toBeUndefined();
  }, 30_000);

  it('a hint during a reload’s resume doesn’t leave the page stuck resuming', async () => {
    const { ext, bg } = await sitting({ lateHint: true });
    await settle(3500);
    let release = () => {};
    bg.hold = new Promise<void>((res) => (release = res));
    const r = open('/problems/two-sum/', ext, { lateHint: true });
    await until(() => messages(ext, 'start').length === 2); // the resume's Start, held
    expect(r.phase()).toBe('resuming');
    r.fake().sendHint(); // LeetCode names the question mid-resume: the binding is patched
    await until(() => bound(ext).questionId === '1');
    release();
    await until(() => r.phase() === 'active', 6000);
  }, 30_000);
});
