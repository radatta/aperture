// Settings sections collapse (F387, docs/product/CONVENTIONS.md → Settings sections): every header closed on a
// fresh device, each one's open state kept per device in local storage, a `#<id>` link opening its section for
// the visit, and an alert in a closed section shown in its header. Order 45: early, right after the iOS
// scenarios; it starts by removing every `aperture.settings.open.` key, so what earlier scenarios opened can't
// make "fresh device" pass, and it removes them again at the end. Every other scenario reaches a Settings control
// through `ui.openSettings`, which only opens, so nothing depends on this one's order. Writes nothing to the
// server: a typed place name and a bad budget are never saved, and the read failures are injected by the
// harness. Not rows here: the iOS stamp read (ios-standalone's `launch` and `relaunch`) and the `openSettings` sites
// (their own scenarios' rows).
import { PHONE } from '../browser';
import {
  SETTINGS_SECTION_IDS,
  noConsoleErrors,
  settingsHeader,
  type Ctx,
  type Scenario,
  type SettingsSectionId,
} from '../scenario';

const FLOOR = { width: 390, height: 844 } as const;
const PREFIX = 'aperture.settings.open.';
const SIM_Y_MAX = 935; // the lowest y the Simulator's readBuild probes (tools/mailroom/jobs/sim.sh SIM_YS_BUILD)
const TEST = 'app/src/pages/Settings/SettingsSection.test.tsx';

const header = (ctx: Ctx, id: SettingsSectionId) => settingsHeader(ctx.page, id);
const isOpen = async (ctx: Ctx, id: SettingsSectionId) =>
  (await header(ctx, id).getAttribute('aria-expanded')) === 'true';
const stored = (ctx: Ctx, id: SettingsSectionId) =>
  ctx.page.evaluate<string | null>(`localStorage.getItem(${JSON.stringify(PREFIX + id)})`);
const headerText = async (ctx: Ctx, id: SettingsSectionId) =>
  (await header(ctx, id).textContent()) ?? '';
const stamp = (ctx: Ctx) => ctx.page.getByText(/^Build [0-9a-f]{7}$/);

async function until(what: string, ok: () => Promise<boolean>, timeoutMs = 15_000) {
  for (const end = Date.now() + timeoutMs; !(await ok());) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function expectOnly(ctx: Ctx, open: SettingsSectionId[], where: string) {
  for (const id of SETTINGS_SECTION_IDS) {
    const want = open.includes(id);
    if ((await isOpen(ctx, id)) !== want)
      throw new Error(
        `${where}: ${id} is ${want ? 'closed' : 'open'}, expected ${want ? 'open' : 'closed'}`,
      );
  }
}

// A full load (a blank page first, so a hash-only change can't be an in-page navigation), headers rendered.
async function load(ctx: Ctx, path = '/settings') {
  await ctx.page.goto('about:blank');
  await ctx.ui.goto(path);
  await header(ctx, 'categories').waitFor({ timeout: 30_000 });
}

async function forget(ctx: Ctx) {
  await ctx.page.evaluate(
    `Object.keys(localStorage).filter((k) => k.startsWith(${JSON.stringify(PREFIX)})).forEach((k) => localStorage.removeItem(k))`,
  );
}

async function noSideScroll(ctx: Ctx, where: string) {
  const wide = await ctx.page.evaluate<boolean>(
    '(() => document.documentElement.scrollWidth > window.innerWidth)()',
  );
  if (wide) throw new Error(`${where}: the page scrolls sideways`);
}

// The pipeline's own failure shot comes after `finally`, at 440, so a failure at 390 is shot here first.
async function at390<T>(ctx: Ctx, fn: () => Promise<T>) {
  await ctx.page.setViewportSize(FLOOR);
  try {
    return await fn();
  } catch (err) {
    await ctx.shot('fail-at-390').catch(() => null);
    throw err;
  } finally {
    await ctx.page.setViewportSize(PHONE);
  }
}

export const settingsCollapse: Scenario = {
  id: 'settings-collapse',
  title: 'Settings sections: collapsed by default, remembered per device, alerts in the header',
  order: 45,
  tiers: ['full'],
  rows: [
    {
      id: 'fresh-440',
      entry: 'ui',
      kind: 'nominal',
      what: 'A fresh device at 440 shows every header closed and no section controls',
    },
    {
      id: 'fresh-390',
      entry: 'ui',
      kind: 'edge',
      what: 'The same at 390: nothing scrolls sideways, each header at least 44 px tall',
    },
    {
      id: 'attributes',
      entry: 'ui',
      kind: 'nominal',
      what: 'Each header is a button in a heading whose aria-controls names a hidden panel',
    },
    {
      id: 'summary-counts',
      entry: 'ui',
      kind: 'nominal',
      what: 'Closed, Categories, Places and Capture show their loaded counts, and Fuel a summary (its target’s value: fuel’s ui-settings)',
    },
    {
      id: 'open-one',
      entry: 'ui',
      kind: 'nominal',
      what: 'Tapping Categories opens it, with its fields; Places stays closed',
    },
    {
      id: 'reload-open',
      entry: 'ui',
      kind: 'nominal',
      what: 'After a reload Categories is still open and Places still closed',
    },
    {
      id: 'reload-closed',
      entry: 'ui',
      kind: 'nominal',
      what: 'Closing Categories, then reloading, keeps it closed',
    },
    {
      id: 'junk-value',
      entry: 'ui',
      kind: 'edge',
      what: 'A stored value other than "1" reads as closed',
    },
    {
      id: 'double-tap',
      entry: 'ui',
      kind: 'edge',
      what: 'Two taps in one frame: what shows and what is stored agree',
    },
    {
      id: 'keyboard',
      entry: 'ui',
      kind: 'nominal',
      what: 'Enter opens a focused header, Space closes it, focus stays on it',
    },
    {
      id: 'fields-16px',
      entry: 'ui',
      kind: 'edge',
      what: 'Fields in an opened section are 16 px or more, so iOS doesn’t zoom',
    },
    {
      id: 'typed-survives',
      entry: 'ui',
      kind: 'edge',
      what: 'Text typed into a field is still there after collapse and expand',
    },
    {
      id: 'error-while-closed',
      entry: 'ui',
      kind: 'edge',
      what: 'A bad budget, then collapse from the field: focus on the header, which reads “Not saved”',
    },
    {
      id: 'arrival',
      entry: 'ui',
      kind: 'nominal',
      what: 'A link to /settings#leetcode opens LeetCode, scrolled to, and #fuel opens Fuel, without remembering either',
    },
    {
      id: 'google-return',
      entry: 'ui',
      kind: 'nominal',
      what: 'Coming back from Google (?google=connected) opens Calendar for the visit',
    },
    {
      id: 'attention',
      entry: 'ui',
      kind: 'edge',
      what: 'Categories failing to load shows “Didn’t load” on its closed header; Retry clears it',
    },
    {
      id: 'settings-failed',
      entry: 'ui',
      kind: 'edge',
      what: 'A failed settings read leaves the five sections that need it out, the other six there',
    },
    {
      id: 'stamp',
      entry: 'ui',
      kind: 'nominal',
      what: 'All closed at 440, the build stamp sits last, left-aligned, inside the iOS read band',
    },
    {
      id: 'helper-repeat',
      entry: 'ui',
      kind: 'edge',
      what: 'Opening a section that is already open leaves it open',
    },
    {
      id: 'all-open-390',
      entry: 'ui',
      kind: 'edge',
      what: 'All open at 390: nothing scrolls sideways and the stamp is reached by scrolling',
    },
    {
      id: 'blocked-store',
      entry: 'ui',
      kind: 'edge',
      what: 'Site data blocked: every header still renders and a tap still opens for the visit',
      offDev: {
        file: TEST,
        test: 'blocked storage still renders every header, and a tap still opens for the visit',
        why: 'site data is never blocked on dev by itself, and the row is about the page’s own try/catch around the read and write: pure client code',
      },
    },
    {
      id: 'webkit-blur',
      entry: 'ui',
      kind: 'edge',
      what: 'Collapsing with focus in a field runs its blur-save where a tap doesn’t move focus (WebKit)',
      offDev: {
        file: TEST,
        test: 'collapsing with focus in a field moves focus to the header and the blur-save runs',
        why: 'Chromium focuses a clicked button itself, so on dev the blur runs whatever the shell does; the test clicks without moving focus, as WebKit does, and error-while-closed proves the dev half',
      },
    },
    {
      id: 'settings-pending',
      entry: 'ui',
      kind: 'edge',
      what: 'While settings load, every header shows and an opened one says Loading…',
      offDev: {
        file: TEST,
        test: 'every header shows while settings are still loading',
        why: 'dev answers settings in well under a second and the harness can fail a call but not hold one open',
      },
    },
    {
      id: 'one-read-each',
      entry: 'ui',
      kind: 'edge',
      what: 'Closed, Places, Capture and Fuel read once each: the header shares the body’s query',
    },
    {
      id: 'back-to-arrival',
      entry: 'ui',
      kind: 'edge',
      what: 'Back to the entry a link arrived on opens that section again, even after it was closed',
    },
    {
      id: 'other-alerts',
      entry: 'ui',
      kind: 'edge',
      what: 'Calendar status, reconnect and sync, calendars, Rolls, token lists, Fuel targets and food rules failing each flag their closed header',
      offDev: {
        file: TEST,
        test: 'each failed read and account warning reaches its closed header',
        why: 'same path as attention (proven on dev): the same SectionFlag registration; each alert’s condition is a client branch run in the named test, and the account ones need a Google account on the test user',
      },
    },
    {
      id: 'fuel-alerts',
      entry: 'ui',
      kind: 'edge',
      what: 'A refused Fuel save or remove, and an import that fails or warns, each flag the closed Fuel header',
      offDev: {
        file: 'app/src/pages/Settings/FuelSection.test.tsx',
        test: 'a failed remove says so in the row and the closed header',
        why: 'same path as error-while-closed (proven on dev): the same SectionFlag registration; each alert’s condition is a client branch, and the save and import ones are asserted beside the named test',
      },
    },
  ],
  steps: [
    {
      id: 'fresh',
      title: 'Keys removed: every header closed, with its summary, at 440 and 390',
      entry: 'ui',
      proves: ['fresh-440', 'fresh-390', 'attributes', 'summary-counts'],
      async run(ctx) {
        await ctx.ui.goto('/settings');
        await forget(ctx);
        await load(ctx);
        await expectOnly(ctx, [], 'fresh');
        // The attributes row is about the attributes themselves, so it reads them.
        const bad = await ctx.page.evaluate<string[]>(`(() => {
          const out = [];
          for (const b of document.querySelectorAll('h2 > button[aria-controls]')) {
            const panel = document.getElementById(b.getAttribute('aria-controls'));
            if (!panel) out.push(b.textContent + ': aria-controls names no element');
            else if (!panel.hidden) out.push(b.textContent + ': the closed panel isn’t hidden');
          }
          if (document.querySelectorAll('h2 > button[aria-controls]').length !== ${SETTINGS_SECTION_IDS.length})
            out.push('not ${SETTINGS_SECTION_IDS.length} headers');
          return out;
        })()`);
        if (bad.length) throw new Error(bad.join('; '));
        if (await ctx.page.getByLabel('New category', { exact: true }).isVisible())
          throw new Error('a closed section’s field is visible');
        await until('the closed headers’ counts', async () => {
          const c = await headerText(ctx, 'categories');
          const p = await headerText(ctx, 'places');
          const t = await headerText(ctx, 'capture');
          const f = await headerText(ctx, 'fuel');
          return (
            /\d+ categor(y|ies)/.test(c) &&
            /\d+ places?/.test(p) &&
            /\d+ tokens?/.test(t) &&
            /\d cal$|No targets$/.test(f)
          );
        });
        await ctx.shot('fresh');
        await at390(ctx, async () => {
          await noSideScroll(ctx, '390, all closed');
          for (const id of SETTINGS_SECTION_IDS) {
            const box = await header(ctx, id).boundingBox();
            if (!box || box.height < 44)
              throw new Error(`${id}: header ${box?.height ?? 0}px tall at 390`);
          }
          await ctx.shot('fresh-390');
        });
      },
    },
    {
      id: 'one-read',
      title: 'Closed Places, Capture and Fuel read once each',
      entry: 'ui',
      proves: ['one-read-each'],
      async run(ctx) {
        // Pass-through routes (times 0) that count; a live route turns the HTTP cache off, so every read is seen.
        const places = await ctx.intercept('listPlaces', { times: 0 });
        const tokens = await ctx.intercept('listScopedTokens', { times: 0 }); // Capture's and Fuel's lists
        const targets = await ctx.intercept('getNutritionTargets', { times: 0 });
        try {
          await load(ctx);
          await until('the closed headers’ counts', async () => {
            const p = await headerText(ctx, 'places');
            const t = await headerText(ctx, 'capture');
            const f = await headerText(ctx, 'fuel');
            return /\d+ places?/.test(p) && /\d+ tokens?/.test(t) && /\d cal$|No targets$/.test(f);
          });
          await ctx.ui.settle();
          if (places.passed() !== 1 || tokens.passed() !== 2 || targets.passed() !== 1)
            throw new Error(
              `reads: places ${places.passed()} (expected 1), tokens ${tokens.passed()} (2, one per scope), targets ${targets.passed()} (1)`,
            );
        } finally {
          await places.release();
          await tokens.release();
          await targets.release();
        }
      },
    },
    {
      id: 'open-one',
      title: 'Open Categories; reload keeps it; close and reload keeps it closed',
      entry: 'ui',
      proves: ['open-one', 'reload-open', 'reload-closed'],
      async run(ctx) {
        await header(ctx, 'categories').click();
        await ctx.page
          .getByLabel('New category', { exact: true })
          .waitFor({ state: 'visible', timeout: 10_000 });
        await expectOnly(ctx, ['categories'], 'opened');
        await ctx.shot('categories-open'); // as it first opens, before any typing
        await ctx.page.reload({ waitUntil: 'load' });
        await header(ctx, 'categories').waitFor({ timeout: 30_000 });
        await expectOnly(ctx, ['categories'], 'reloaded open');
        await header(ctx, 'categories').click();
        if ((await stored(ctx, 'categories')) !== '0') throw new Error('the close wasn’t stored');
        await ctx.page.reload({ waitUntil: 'load' });
        await header(ctx, 'categories').waitFor({ timeout: 30_000 });
        await expectOnly(ctx, [], 'reloaded closed');
      },
    },
    {
      id: 'junk-and-double',
      title: 'A junk stored value reads closed; two taps in one frame agree with storage',
      entry: 'ui',
      proves: ['junk-value', 'double-tap'],
      async run(ctx) {
        await ctx.page.evaluate(`localStorage.setItem('${PREFIX}data', 'true')`);
        await load(ctx);
        if (await isOpen(ctx, 'data')) throw new Error('"true" read as open');
        // Two clicks in one task, as a double tap can land: both must count.
        await ctx.page.evaluate(`(() => {
          const b = document.querySelector('button[aria-controls="settings-panel-data"]');
          b.click();
          b.click();
        })()`);
        await ctx.ui.settle();
        const shown = await isOpen(ctx, 'data');
        const kept = await stored(ctx, 'data');
        if (shown || kept !== '0')
          throw new Error(`after two taps: shown ${shown ? 'open' : 'closed'}, stored ${kept}`);
        await forget(ctx);
      },
    },
    {
      id: 'keyboard',
      title: 'Enter and Space on a focused header',
      entry: 'ui',
      proves: ['keyboard'],
      async run(ctx) {
        await load(ctx);
        await ctx.page.evaluate(
          `document.querySelector('button[aria-controls="settings-panel-preferences"]').focus()`,
        );
        await ctx.page.keyboard.press('Enter');
        if (!(await isOpen(ctx, 'preferences'))) throw new Error('Enter didn’t open Preferences');
        await ctx.page.keyboard.press(' ');
        if (await isOpen(ctx, 'preferences')) throw new Error('Space didn’t close Preferences');
        const focused = await ctx.page.evaluate<string | null>(
          'document.activeElement?.getAttribute("aria-controls") ?? null',
        );
        if (focused !== 'settings-panel-preferences') throw new Error(`focus moved to ${focused}`);
      },
    },
    {
      id: 'fields',
      title: 'Opened fields are 16 px or more; typed text survives a collapse',
      entry: 'ui',
      proves: ['fields-16px', 'typed-survives'],
      async run(ctx) {
        const fields: [SettingsSectionId, string][] = [
          ['categories', 'New category'],
          ['places', 'New place'],
          ['capture', 'New token for'],
          ['fuel', 'Cal'],
        ];
        try {
          for (const [id, label] of fields) {
            await ctx.ui.openSettings(id);
            const f = ctx.page.getByLabel(label, { exact: true });
            await f.waitFor({ state: 'visible', timeout: 15_000 });
            await f.click(); // focused, nothing typed: the computed size is the field's own
            const px = await ctx.page.evaluate<number>(
              'parseFloat(getComputedStyle(document.activeElement).fontSize)',
            );
            if (px < 16) throw new Error(`${label}: ${px}px — iOS zooms under 16`);
          }
          // Never saved: Add place is never tapped, and the reload below drops the text.
          const typed = `devcheck-sc ${ctx.nonce}`;
          const place = ctx.page.getByLabel('New place', { exact: true });
          await place.fill(typed);
          await header(ctx, 'places').click();
          await header(ctx, 'places').click();
          const kept = await place.inputValue();
          if (kept !== typed)
            throw new Error(`after collapse and expand the field holds "${kept}"`);
        } finally {
          await forget(ctx);
        }
      },
    },
    {
      id: 'error-while-closed',
      title: 'A bad budget, collapsed from the field: focus on the header, “Not saved” in it',
      entry: 'ui',
      proves: ['error-while-closed'],
      async run(ctx) {
        try {
          await ctx.ui.openSettings('finances');
          const budget = ctx.page.getByLabel('Budget per period ($)', { exact: true });
          await budget.waitFor({ state: 'visible', timeout: 15_000 });
          await budget.fill('lots'); // refused on blur, never sent
          await header(ctx, 'finances').click();
          const focused = await ctx.page.evaluate<string | null>(
            'document.activeElement?.getAttribute("aria-controls") ?? null',
          );
          if (focused !== 'settings-panel-finances') throw new Error(`focus went to ${focused}`);
          await until('“Not saved” on the closed Finances header', async () =>
            (await headerText(ctx, 'finances')).includes('Not saved'),
          );
          if (await isOpen(ctx, 'finances')) throw new Error('Finances didn’t close');
          await ctx.shot('finances-not-saved');
        } finally {
          await forget(ctx);
        }
      },
    },
    {
      id: 'arrival',
      title: '/settings#leetcode, #fuel and ?google= open their section for the visit only',
      entry: 'ui',
      proves: ['arrival', 'google-return'],
      async run(ctx) {
        await load(ctx, '/settings#leetcode');
        await until('LeetCode open on arrival', () => isOpen(ctx, 'leetcode'));
        await expectOnly(ctx, ['leetcode'], 'arrival');
        await ctx.ui.settle();
        // Unscrolled, LeetCode's header already sits on screen below nine closed ones: the page must have moved.
        const y = await ctx.page.evaluate<number>('window.scrollY');
        const box = await header(ctx, 'leetcode').boundingBox();
        if (y <= 0) throw new Error('the page didn’t scroll to LeetCode');
        if (!box || box.y < 0 || box.y > PHONE.height - box.height)
          throw new Error(`LeetCode's header isn't in view (y ${box?.y})`);
        if ((await stored(ctx, 'leetcode')) !== null)
          throw new Error('arrival stored the open state');
        await ctx.shot('arrival-leetcode');
        await load(ctx, '/settings#fuel');
        await until('Fuel open on arrival', () => isOpen(ctx, 'fuel'));
        await expectOnly(ctx, ['fuel'], 'arrival on #fuel');
        if ((await stored(ctx, 'fuel')) !== null) throw new Error('#fuel stored the open state');
        await ctx.ui.settle();
        await ctx.shot('arrival-fuel');
        await load(ctx);
        await expectOnly(ctx, [], 'plain load after arrival');

        await load(ctx, '/settings?google=connected');
        await until('Calendar open after Google', () => isOpen(ctx, 'calendar'));
        if ((await stored(ctx, 'calendar')) !== null)
          throw new Error('the Google return stored the open state');
      },
    },
    {
      id: 'back-to-arrival',
      title: 'Arrive on #leetcode, close it, move to #flux, Back: LeetCode opens again',
      entry: 'ui',
      proves: ['back-to-arrival'],
      async run(ctx) {
        try {
          await load(ctx, '/settings#leetcode');
          await until('LeetCode open on arrival', () => isOpen(ctx, 'leetcode'));
          await header(ctx, 'leetcode').click();
          if (await isOpen(ctx, 'leetcode')) throw new Error('LeetCode didn’t close');
          // A fragment navigation: Settings stays mounted, so only the re-arrival effect can reopen it.
          await ctx.page.evaluate(`location.hash = 'flux'`);
          await until('Flux open on the in-page link', () => isOpen(ctx, 'flux'));
          await ctx.page.goBack();
          await until('LeetCode open again on Back', () => isOpen(ctx, 'leetcode'));
          if ((await stored(ctx, 'leetcode')) !== '0')
            throw new Error('Back changed what is stored for LeetCode');
        } finally {
          await forget(ctx);
        }
      },
    },
    {
      id: 'attention',
      title: 'A failed categories read flags the closed header; Retry clears it',
      entry: 'ui',
      proves: ['attention'],
      async run(ctx) {
        // Dropped, not 429: the query layer's retries run out and the error line (and its flag) show.
        const i = await ctx.intercept('listCategories', { abort: true });
        try {
          await load(ctx);
          await until(
            '“Didn’t load” on the closed Categories header',
            async () => (await headerText(ctx, 'categories')).includes('Didn’t load'),
            20_000,
          );
          if (await ctx.page.getByText('Couldn’t load categories.').isVisible())
            throw new Error('the error line shows in a closed section');
          await ctx.shot('categories-flagged');
          await header(ctx, 'categories').click();
          await ctx.ui.expectText('Couldn’t load categories.');
          await i.release();
          await ctx.page
            .locator('#settings-panel-categories')
            .getByRole('button', { name: 'Retry', exact: true })
            .click();
          // The count shows only once the list has loaded and no flag is left.
          await until('the loaded count back on the header', async () =>
            /\d+ categor(y|ies)/.test(await headerText(ctx, 'categories')),
          );
          if ((await headerText(ctx, 'categories')).includes('Didn’t load'))
            throw new Error('the chip outlived the error line');
        } finally {
          await i.release();
          await forget(ctx);
        }
      },
    },
    {
      id: 'settings-failed',
      title: 'A failed settings read: six headers, the five that need it left out',
      entry: 'ui',
      proves: ['settings-failed'],
      async run(ctx) {
        const i = await ctx.intercept('getSettings', { abort: true });
        try {
          await load(ctx);
          await ctx.ui.expectText(/Couldn.t load your settings/, 20_000);
          for (const id of SETTINGS_SECTION_IDS) {
            const want = !['calendar', 'preferences', 'finances', 'flux', 'leetcode'].includes(id);
            if ((await header(ctx, id).count()) !== (want ? 1 : 0))
              throw new Error(`${id}: ${want ? 'missing' : 'shown'} after a failed settings read`);
          }
          await ctx.shot('settings-failed');
        } finally {
          await i.release();
        }
      },
    },
    {
      id: 'stamp',
      title: 'All closed: the build stamp sits last, left, inside the iOS read band',
      entry: 'ui',
      proves: ['stamp'],
      async run(ctx) {
        await load(ctx);
        await ctx.page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
        await ctx.ui.settle();
        const s = await stamp(ctx).boundingBox();
        const h = await header(ctx, 'categories').boundingBox();
        if (!s || !h) throw new Error('the stamp or the first header isn’t rendered');
        if (Math.abs(s.x - h.x) > 2) throw new Error(`stamp at x ${s.x}, the column at ${h.x}`);
        // Headless 440 stands in for the Simulator's points; the probes run 635–935.
        if (s.y < 640 || s.y + s.height > SIM_Y_MAX)
          throw new Error(`stamp at y ${s.y}–${s.y + s.height}, expected within 640–${SIM_Y_MAX}`);
        await ctx.shot('stamp');
      },
    },
    {
      id: 'helper-repeat',
      title: 'openSettings twice leaves the section open',
      entry: 'ui',
      proves: ['helper-repeat'],
      async run(ctx) {
        await ctx.ui.openSettings('flux');
        await ctx.ui.openSettings('flux');
        if (!(await isOpen(ctx, 'flux'))) throw new Error('a second openSettings closed Flux');
      },
    },
    {
      id: 'all-open',
      title: 'Every section open at 390',
      entry: 'ui',
      proves: ['all-open-390'],
      async run(ctx) {
        try {
          await at390(ctx, async () => {
            for (const id of SETTINGS_SECTION_IDS)
              if (!(await isOpen(ctx, id))) await header(ctx, id).click();
            await expectOnly(ctx, [...SETTINGS_SECTION_IDS], 'all open');
            await ctx.ui.settle();
            await noSideScroll(ctx, '390, all open');
            await stamp(ctx).scrollIntoViewIfNeeded();
            if (!(await stamp(ctx).isVisible()))
              throw new Error('the stamp isn’t reached by scrolling');
            await ctx.shot('all-open-390');
          });
        } finally {
          await forget(ctx);
        }
      },
    },
    noConsoleErrors,
  ],
};
