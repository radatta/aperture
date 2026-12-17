// The update bar (app/src/modules/update): "A new version is ready", shown when the shell a reload would load
// carries another build than the one the page runs. A run has one build, so the steps stand a second one in: they
// rewrite the build marker in the service worker's cached shell, which is what both the bar and a reload read.
// Each step puts the shell back itself, so nothing later in the run meets the bar. A real second build arriving
// is what the two needs-you rows are for. Creates nothing.
import { targetOrigin } from '../config';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

const WATCH = 'app/src/modules/update/updateCheck.test.ts';
const OTHER = '0ther00'; // no real build: a sha is hex
const MESSAGE = 'A new version is ready.';

const bar = (ctx: Ctx) => ctx.page.getByText(MESSAGE, { exact: true });
const button = (ctx: Ctx, name: string) => ctx.page.getByRole('button', { name, exact: true });
const fail = (msg: string): never => {
  throw new Error(msg);
};

const running = (ctx: Ctx) =>
  ctx.page.evaluate<string>(`document.querySelector('meta[name="aperture-build"]').content`);

// The build the server has, whatever the cached shell says: a query string misses the precache.
const served = (ctx: Ctx) =>
  ctx.page.evaluate<string>(
    `fetch('/index.html?fresh=' + Date.now(), { cache: 'no-store' }).then((r) => r.text())
      .then((t) => /<meta name="aperture-build" content="([^"]*)"/.exec(t)[1])`,
  );

// The page's /api calls: those still open, and the time it must stay quiet until. The app asks again up to 2.2 s
// after a 429, a 5xx or a dropped call, so one that ended that way just now isn't quiet yet.
interface Calls {
  open: Set<object>;
  quietAt: number;
}
const calls = new WeakMap<object, Calls>();
function watchCalls(ctx: Ctx): Calls {
  const known = calls.get(ctx.page);
  if (known) return known;
  const c: Calls = { open: new Set(), quietAt: 0 };
  calls.set(ctx.page, c);
  const ended = (req: object, wait: number) => {
    if (c.open.delete(req)) c.quietAt = Math.max(c.quietAt, Date.now() + wait);
  };
  ctx.page.on('request', (r) => void (r.url().includes('/api/') && c.open.add(r)));
  ctx.page.on('requestfailed', (r) => ended(r, 2_500));
  ctx.page.on('response', (r) =>
    ended(r.request(), r.status() === 429 || r.status() >= 500 ? 2_500 : 500),
  );
  return c;
}

// Home with its reads done: left sooner, the next load lands on top of them and dev's BFF answers 429.
async function homeSettled(ctx: Ctx): Promise<void> {
  const c = watchCalls(ctx);
  await button(ctx, 'Night').waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 15_000;
  while ((c.open.size > 0 || Date.now() < c.quietAt) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 100));
  await ctx.ui.settle();
}
async function openHome(ctx: Ctx): Promise<void> {
  watchCalls(ctx).open.clear(); // the page being left takes its calls with it
  await ctx.ui.goto('/');
  await homeSettled(ctx);
}

// Rewrites the marker in every cached copy of the shell; returns how many it found.
const stampShell = (ctx: Ctx, build: string) =>
  ctx.page.evaluate<number>(`(async () => {
    let n = 0;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname !== '/index.html') continue;
        const old = await cache.match(req);
        const html = (await old.text()).replace(
          /(<meta name="aperture-build" content=")[^"]*/, '$1${build}');
        await cache.put(req, new Response(html, { status: 200, headers: old.headers }));
        n++;
      }
    }
    return n;
  })()`);

// The bar's host says which shell build the last check read, so "no bar" is never just "not checked yet".
const expectShell = (ctx: Ctx, build: string) =>
  ctx.page
    .locator(`[data-dock] [data-shell-build="${build}"]`)
    .waitFor({ state: 'attached', timeout: 15_000 });

const comeBack = (ctx: Ctx) => ctx.page.evaluate(`void window.dispatchEvent(new Event('focus'))`);
async function raiseBar(ctx: Ctx): Promise<void> {
  await comeBack(ctx);
  await bar(ctx).waitFor({ timeout: 15_000 });
}

// Where the step before left the page: a fresh Home whose last check read its own build. Loading it again would only
// cost dev another dozen calls.
const onFreshHome = (ctx: Ctx) =>
  ctx.page.evaluate<boolean>(`location.pathname === '/' &&
    document.querySelector('[data-dock] [data-shell-build]')?.dataset.shellBuild ===
      document.querySelector('meta[name="aperture-build"]')?.content`);

// Runs the tap and waits for a new document. The shell is still the stand-in, so the reloaded page shows the bar
// again: the document is what changes.
async function reloads(ctx: Ctx, tap: () => Promise<void>): Promise<void> {
  await ctx.page.evaluate(`void (window.__sameDocument = true)`);
  watchCalls(ctx).open.clear(); // as in openHome
  await tap();
  const deadline = Date.now() + 15_000;
  for (;;) {
    const same = await ctx.page
      .evaluate<boolean>(`window.__sameDocument === true`)
      .catch(() => true); // asked mid-navigation
    if (!same) break;
    if (Date.now() > deadline) fail('the tap did not reload the page');
    await new Promise((r) => setTimeout(r, 100));
  }
  await bar(ctx).waitFor({ timeout: 30_000 });
  await homeSettled(ctx);
}

// `run` starts on that Home, the bar not up yet: a load (openHome) or a return (raiseBar) brings it.
async function withOtherShell(ctx: Ctx, run: () => Promise<void>): Promise<void> {
  if (!(await onFreshHome(ctx))) await openHome(ctx);
  const build = await served(ctx);
  const restore = async () => {
    // A step that died mid-navigation leaves no page to run this in: load one and try again.
    await stampShell(ctx, build).catch(async () => {
      await openHome(ctx);
      await stampShell(ctx, build);
    });
    await openHome(ctx); // off any page still showing the bar
  };
  if ((await running(ctx)) !== build) await restore(); // an earlier step could not put it back
  await expectShell(ctx, build);
  let passed = false;
  try {
    if (!(await stampShell(ctx, OTHER)))
      fail('no cached shell to rewrite: is the worker installed?');
    await run();
    passed = true;
  } finally {
    await restore().catch((e: unknown) => {
      if (passed) throw e;
      ctx.log(`update-bar: the cached shell was not put back: ${String(e)}`); // the step's own error wins
    });
  }
  await expectShell(ctx, build);
}

export const updateBar: Scenario = {
  id: 'update-bar',
  title: 'The app says when a new version is ready, and one tap loads it',
  tiers: ['full'],
  order: 382,
  rows: [
    {
      id: 'current',
      entry: 'ui',
      kind: 'nominal',
      what: 'On the latest build there is no bar, and the service worker is registered as before',
    },
    {
      id: 'on-open',
      entry: 'ui',
      kind: 'nominal',
      what: 'Opening the app with another build ready shows the bar in the bottom dock',
    },
    {
      id: 'on-return',
      entry: 'ui',
      kind: 'nominal',
      what: 'Coming back to an open app shows the bar, and neither the capture field nor the page moves',
    },
    {
      id: 'tap',
      entry: 'ui',
      kind: 'nominal',
      what: 'One tap on "Update now" reloads the app',
    },
    {
      id: 'unsaved',
      entry: 'ui',
      kind: 'edge',
      what: 'With unsaved text the tap asks first: "Show me" goes to the text, "Update anyway" reloads',
    },
    {
      id: 'unfinished-save',
      entry: 'ui',
      kind: 'edge',
      what: 'A tap waits for a save under way; if it fails, the tap asks first and the text is back in its field',
    },
    {
      id: 'stuck-save',
      entry: 'ui',
      kind: 'edge',
      what: 'A save still going after 5 seconds: the tap asks first, and nothing reloads',
    },
    {
      id: 'later',
      entry: 'ui',
      kind: 'edge',
      what: '"Later" hides the bar, keeps the keyboard focus in the dock, and a return trigger leaves it hidden',
    },
    {
      id: 'flux-stage',
      entry: 'ui',
      kind: 'edge',
      what: 'The bar stays off the Flux exercise screen and shows again after it',
    },
    {
      id: 'withdrawn',
      entry: 'ui',
      kind: 'edge',
      what: 'If the builds match again, the bar goes away by itself',
    },
    {
      id: 'under-dialog',
      entry: 'ui',
      kind: 'edge',
      what: 'An open dialog covers the bar, so it never takes a tap meant for the dialog',
    },
    {
      id: 'installing',
      entry: 'ui',
      kind: 'edge',
      what: 'While the new version is still installing there is no bar, so a tap can’t land on the old one',
      offDev: {
        file: WATCH,
        test: 'waits for an installing worker to take over before reading the shell again',
        why: 'a run has one build, so no second worker ever installs on dev',
      },
    },
    {
      id: 'hourly',
      entry: 'ui',
      kind: 'nominal',
      what: 'An app that just stays open checks once an hour',
      offDev: {
        file: WATCH,
        test: 'checks once an hour while it just stays open, and says so',
        why: 'it needs an hour of wall clock',
      },
    },
    {
      id: 'offline',
      entry: 'ui',
      kind: 'edge',
      what: 'Offline the check fails quietly and shows nothing new',
      offDev: {
        file: WATCH,
        test: 'says nothing offline, when the update and the shell both fail',
        why: 'the harness has no offline switch, and a route can’t hold a worker’s own update request',
      },
    },
    {
      id: 'iphone',
      entry: 'ios',
      kind: 'nominal',
      what: 'iPhone Home Screen app, at the deploy after this one: the bar shows on open or return, and one tap lands on the new build (Settings shows it)',
      needsYou: 'only a real deploy on the installed app shows what iOS does when it wakes it',
    },
    {
      id: 'mac-app',
      entry: 'ui',
      kind: 'nominal',
      what: 'The Mac web app left open across that deploy: the bar shows, and one tap lands on the new build',
      needsYou: 'only a Safari web app window left open across a real deploy shows it',
    },
  ],
  steps: [
    {
      id: 'current',
      entry: 'ui',
      proves: ['current'],
      title: 'Home on the latest build: checked, no bar, /sw.js active',
      async run(ctx) {
        await openHome(ctx);
        await expectShell(ctx, await running(ctx));
        if (await bar(ctx).count()) fail('the bar shows though the builds match');
        const worker = await ctx.page.evaluate<string | null>(
          `navigator.serviceWorker.getRegistration().then((r) => r?.active?.scriptURL ?? null)`,
        );
        if (worker !== `${targetOrigin()}/sw.js`) fail(`the active worker is ${worker}`);
        if (!(await ctx.page.locator('script[src="/registerSW.js"]').count()))
          fail('the page no longer loads /registerSW.js');
      },
    },
    {
      id: 'on-open',
      entry: 'ui',
      proves: ['on-open', 'tap'],
      title: 'Open with another build ready: the bar shows; one tap reloads',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await openHome(ctx);
          await bar(ctx).waitFor({ timeout: 15_000 });
          await expectShell(ctx, OTHER);
          await ctx.shot('bar');
          await reloads(ctx, () => button(ctx, 'Update now').click());
        });
      },
    },
    {
      id: 'unsaved',
      entry: 'ui',
      proves: ['unsaved'],
      title: 'Tap with a line typed in the capture field: it asks; Show me, then Update anyway',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await raiseBar(ctx);
          const field = ctx.page.getByLabel('Capture log', { exact: true });
          await field.fill('update bar check, never sent');
          const asks = ctx.page.getByText(/What you entered here may not be saved/);
          const ask = async () => {
            await button(ctx, 'Update now').click();
            await asks.waitFor({ timeout: 10_000 });
          };
          await ask();
          await ctx.shot('unsaved');
          await button(ctx, 'Show me').click();
          const shown = await ctx.page.evaluate<string>(
            `document.activeElement.value ?? 'not focused'`,
          );
          if (shown !== 'update bar check, never sent') fail(`"Show me" left the field: ${shown}`);
          await ask();
          await reloads(ctx, () => button(ctx, 'Update anyway').click());
        });
      },
    },
    {
      id: 'unfinished-save',
      entry: 'ui',
      proves: ['unfinished-save'],
      title: 'Tap while a line is being saved and the save fails: it asks, and the line is back',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await raiseBar(ctx);
          const line = `update bar check ${ctx.nonce}`;
          const field = ctx.page.getByLabel('Capture log', { exact: true });
          // Held long enough for the tap to land while it is under way, and short enough that the day's re-read
          // after it ends inside the tap's 5 s wait. Nothing reaches dev's log.
          const save = await ctx.intercept('createLogEntry', { status: 500, delayMs: 2_000 });
          try {
            await field.fill(line);
            await field.press('Enter');
            await button(ctx, 'Update now').click();
            await button(ctx, 'Updating…').waitFor({ timeout: 2_000 });
            await ctx.page
              .getByText(/Something didn’t go through\. What you entered here/)
              .waitFor({ timeout: 10_000 });
            await ctx.shot('unfinished-save');
            if (!save.hits()) fail('the save was never sent');
            const back = await field.inputValue();
            if (back !== line) fail(`the line is not back in its field: ${back}`);
          } finally {
            await save.release();
          }
        });
      },
    },
    {
      id: 'stuck-save',
      entry: 'ui',
      proves: ['stuck-save'],
      title: 'Tap while a save hangs past the 5 s wait: it asks, naming the save, and stays',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await raiseBar(ctx);
          const line = `update bar check ${ctx.nonce} slow`;
          const field = ctx.page.getByLabel('Capture log', { exact: true });
          const save = await ctx.intercept('createLogEntry', { status: 500, delayMs: 7_000 });
          try {
            await ctx.page.evaluate(`void (window.__sameDocument = true)`);
            await field.fill(line);
            await field.press('Enter');
            await button(ctx, 'Update now').click();
            await ctx.page
              .getByText(/The app is still saving or loading\./)
              .waitFor({ timeout: 10_000 });
            await ctx.shot('stuck-save');
            if (!(await ctx.page.evaluate<boolean>(`window.__sameDocument === true`)))
              fail('the page reloaded over a save under way');
            // Then the save fails and the line comes back: nothing is still under way when the step leaves.
            for (let i = 0; i < 50 && (await field.inputValue()) !== line; i++)
              await new Promise((r) => setTimeout(r, 200));
            if ((await field.inputValue()) !== line) fail('the line never came back to its field');
            if (save.hits() !== 1) fail(`the save was sent ${save.hits()} times`);
          } finally {
            await save.release();
          }
        });
      },
    },
    {
      id: 'on-return',
      entry: 'ui',
      proves: ['on-return', 'later', 'withdrawn'],
      title:
        'Come back to an open page: the bar shows with nothing moved; it goes, and Later holds',
      async run(ctx) {
        const build = await served(ctx);
        await withOtherShell(ctx, async () => {
          const place = async () => {
            const box = await ctx.page.getByLabel('Capture log', { exact: true }).boundingBox();
            const scroll = await ctx.page.evaluate<number>(`Math.round(window.scrollY)`);
            return `field top ${Math.round(box?.y ?? -1)}, height ${Math.round(box?.height ?? -1)}, scroll ${scroll}`;
          };
          const before = await place();
          await raiseBar(ctx);
          await ctx.ui.settle();
          const after = await place();
          if (before !== after) fail(`the bar moved the page: ${before} → ${after}`);

          await stampShell(ctx, build);
          await comeBack(ctx);
          await bar(ctx).waitFor({ state: 'hidden', timeout: 15_000 });

          await stampShell(ctx, OTHER);
          await raiseBar(ctx);
          await button(ctx, 'Later').click();
          await bar(ctx).waitFor({ state: 'hidden', timeout: 5_000 });
          const kept = await ctx.page.evaluate<boolean>(
            `document.activeElement !== document.body && !!document.activeElement.closest('[data-dock]')`,
          );
          if (!kept) fail('"Later" dropped the keyboard focus to the page');
          await comeBack(ctx);
          // Nothing on the page says a check found the same build again, so this one wait is by the clock.
          await new Promise((r) => setTimeout(r, 1_000));
          if (await bar(ctx).count()) fail('a return trigger brought the bar back after "Later"');
        });
      },
    },
    {
      id: 'flux-stage',
      entry: 'ui',
      proves: ['flux-stage'],
      title: 'The Flux exercise screen has no bar; the Library after it does',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await ctx.ui.goto('/flux');
          const gate = ctx.page.getByRole('button', { name: /I understand/ });
          const tabs = ctx.page.getByRole('navigation', { name: 'Flux sections' });
          await gate.or(tabs).first().waitFor({ timeout: 15_000 });
          if (await gate.isVisible()) await gate.click();
          await bar(ctx).waitFor({ timeout: 15_000 });
          await ctx.page.getByText('Chin Tuck (Cervical Retraction)').first().click();
          await button(ctx, 'Start camera').waitFor({ timeout: 15_000 });
          if (await bar(ctx).count()) fail('the bar shows on the exercise screen');
          await ctx.shot('flux-stage');
          await ctx.page.getByRole('link', { name: /All exercises/ }).click();
          await bar(ctx).waitFor({ timeout: 15_000 });
        });
      },
    },
    {
      id: 'under-dialog',
      entry: 'ui',
      proves: ['under-dialog'],
      title: 'With Add to today open, the point over "Update now" is not the bar’s',
      async run(ctx) {
        await withOtherShell(ctx, async () => {
          await raiseBar(ctx);
          await button(ctx, 'Morning').click(); // the night Home has no Add to today; a reload undoes this
          await button(ctx, 'Add to today').click();
          const dialog = ctx.page.getByRole('dialog', { name: 'Add to today' });
          await dialog.getByLabel('Find a task').waitFor({ timeout: 15_000 });
          await ctx.ui.settle();
          // elementFromPoint sees what a tap would hit, the dialog's backdrop included.
          const hit = await ctx.page.evaluate<string>(`(() => {
            const b = [...document.querySelectorAll('[data-dock] button')]
              .find((x) => x.textContent === 'Update now').getBoundingClientRect();
            const el = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
            return !el ? 'nothing' : el.closest('[data-dock]') ? 'bar' : 'dialog';
          })()`);
          if (hit !== 'dialog') fail(`a tap there would land on ${hit}, not on the dialog`);
          await ctx.shot('under-dialog');
        });
      },
    },
    noConsoleErrors,
  ],
};
