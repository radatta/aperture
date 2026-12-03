// Settings sections collapse (F387, docs/product/CONVENTIONS.md → Settings sections): ten headers, closed on a
// fresh device, each one's open state kept per device in local storage, a `#<id>` link opening its section for
// the visit, and an alert in a closed section shown in its header. Order 45: early, right after the iOS
// scenarios; it starts by removing every `aperture.settings.open.` key, so what earlier scenarios opened can't
// make "fresh device" pass, and it removes them again at the end. Every other scenario reaches a Settings control
// through `ui.openSettings`, which only opens, so nothing depends on this one's order. Writes nothing to the
// server; the categories read failure is injected by the harness. Not rows here: the iOS stamp read (ios-
// standalone's `launch` and `relaunch`) and the 37 helper sites (their own scenarios' rows).
import { PHONE } from '../browser';
import {
  SETTINGS_SECTION_IDS,
  noConsoleErrors,
  type Ctx,
  type Scenario,
  type SettingsSectionId,
} from '../scenario';

const FLOOR = { width: 390, height: 844 } as const;
const PREFIX = 'aperture.settings.open.';

const sel = (id: SettingsSectionId) => `button[aria-controls="settings-panel-${id}"]`;
const header = (ctx: Ctx, id: SettingsSectionId) => ctx.page.locator(sel(id));
const panel = (ctx: Ctx, id: SettingsSectionId) => ctx.page.locator(`#settings-panel-${id}`);
const isOpen = async (ctx: Ctx, id: SettingsSectionId) =>
  (await header(ctx, id).getAttribute('aria-expanded')) === 'true';
const stored = (ctx: Ctx, id: SettingsSectionId) =>
  ctx.page.evaluate<string | null>(`localStorage.getItem(${JSON.stringify(PREFIX + id)})`);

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
  await header(ctx, 'data').waitFor({ timeout: 30_000 });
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
      what: 'A fresh device at 440 shows ten closed headers and no section controls',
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
      id: 'arrival',
      entry: 'ui',
      kind: 'nominal',
      what: 'A link to /settings#leetcode opens LeetCode in view without remembering it',
    },
    {
      id: 'attention',
      entry: 'ui',
      kind: 'edge',
      what: 'Categories failing to load shows “Didn’t load” on its closed header; Retry clears it',
    },
    {
      id: 'stamp',
      entry: 'ui',
      kind: 'nominal',
      what: 'All closed at 440, the build stamp sits last, left-aligned, low enough for the iOS read',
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
      what: 'All ten open at 390: nothing scrolls sideways and the stamp is reached by scrolling',
    },
  ],
  steps: [
    {
      id: 'fresh',
      title: 'Keys removed: ten closed headers at 440 and 390',
      entry: 'ui',
      proves: ['fresh-440', 'fresh-390', 'attributes'],
      async run(ctx) {
        await ctx.ui.goto('/settings');
        await forget(ctx);
        await load(ctx);
        await expectOnly(ctx, [], 'fresh');
        for (const id of SETTINGS_SECTION_IDS) {
          const inHeading = await ctx.page.evaluate<boolean>(
            `document.querySelector(${JSON.stringify(sel(id))})?.parentElement?.tagName === 'H2'`,
          );
          if (!inHeading) throw new Error(`${id}: the header button is not inside an h2`);
          if (!(await panel(ctx, id).count()))
            throw new Error(`${id}: aria-controls names no element`);
          if ((await panel(ctx, id).getAttribute('hidden')) === null)
            throw new Error(`${id}: the closed panel isn't hidden`);
        }
        if (await ctx.page.getByLabel('New category', { exact: true }).isVisible())
          throw new Error('a closed section’s field is visible');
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
        await header(ctx, 'data').waitFor({ timeout: 30_000 });
        await expectOnly(ctx, ['categories'], 'reloaded open');
        await header(ctx, 'categories').click();
        if ((await stored(ctx, 'categories')) !== '0') throw new Error('the close wasn’t stored');
        await ctx.page.reload({ waitUntil: 'load' });
        await header(ctx, 'data').waitFor({ timeout: 30_000 });
        await expectOnly(ctx, [], 'reloaded closed');
      },
    },
    {
      id: 'keyboard',
      title: 'Enter and Space on a focused header',
      entry: 'ui',
      proves: ['keyboard'],
      async run(ctx) {
        await ctx.page.evaluate(
          `document.querySelector(${JSON.stringify(sel('preferences'))}).focus()`,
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
      title: 'Opened fields are 16 px or more',
      entry: 'ui',
      proves: ['fields-16px'],
      async run(ctx) {
        const fields: [SettingsSectionId, string][] = [
          ['categories', 'New category'],
          ['places', 'New place'],
          ['capture', 'New token for'],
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
        } finally {
          await forget(ctx);
        }
      },
    },
    {
      id: 'arrival',
      title: '/settings#leetcode opens LeetCode for the visit only',
      entry: 'ui',
      proves: ['arrival'],
      async run(ctx) {
        await load(ctx, '/settings#leetcode');
        await ctx.page
          .locator('button[aria-controls="settings-panel-leetcode"][aria-expanded="true"]')
          .waitFor({ timeout: 10_000 });
        await expectOnly(ctx, ['leetcode'], 'arrival');
        await ctx.ui.settle();
        const box = await header(ctx, 'leetcode').boundingBox();
        if (!box || box.y < 0 || box.y > PHONE.height - box.height)
          throw new Error(`LeetCode's header isn't in view (y ${box?.y})`);
        if ((await stored(ctx, 'leetcode')) !== null)
          throw new Error('arrival stored the open state');
        await ctx.shot('arrival-leetcode');
        await load(ctx);
        await expectOnly(ctx, [], 'plain load after arrival');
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
          const h = header(ctx, 'categories');
          await ctx.page
            .locator('button[aria-controls="settings-panel-categories"][data-attention="danger"]')
            .waitFor({ timeout: 20_000 });
          if (!(await h.textContent())?.includes('Didn’t load'))
            throw new Error(`header reads ${JSON.stringify(await h.textContent())}`);
          if (await ctx.page.getByText('Couldn’t load categories.').isVisible())
            throw new Error('the error line shows in a closed section');
          await ctx.shot('categories-flagged');
          await h.click();
          await ctx.ui.expectText('Couldn’t load categories.');
          await i.release();
          await panel(ctx, 'categories')
            .getByRole('button', { name: 'Retry', exact: true })
            .click();
          await ctx.page
            .getByLabel('New category', { exact: true })
            .waitFor({ state: 'visible', timeout: 15_000 });
          if ((await h.getAttribute('data-attention')) !== null)
            throw new Error('the chip outlived the error line');
        } finally {
          await i.release();
          await forget(ctx);
        }
      },
    },
    {
      id: 'stamp',
      title: 'All closed: the build stamp sits last, left, low',
      entry: 'ui',
      proves: ['stamp'],
      async run(ctx) {
        await load(ctx);
        await ctx.page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
        await ctx.ui.settle();
        const stamp = ctx.page.getByText(/^Build [0-9a-f]{7}$/);
        const s = await stamp.boundingBox();
        const h = await header(ctx, 'categories').boundingBox();
        if (!s || !h) throw new Error('the stamp or the first header isn’t rendered');
        if (Math.abs(s.x - h.x) > 2) throw new Error(`stamp at x ${s.x}, the column at ${h.x}`);
        if (s.y < 640 || s.y > PHONE.height)
          throw new Error(`stamp top at y ${s.y}, expected 640 to ${PHONE.height}`);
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
      title: 'All ten open at 390',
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
            const stamp = ctx.page.getByText(/^Build [0-9a-f]{7}$/);
            await stamp.scrollIntoViewIfNeeded();
            if (!(await stamp.isVisible())) throw new Error('the stamp isn’t reached by scrolling');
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
