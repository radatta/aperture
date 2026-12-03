// Fuel's body rows on dev (docs/areas/fuel/body.md): the night check-in on Home's Fuel card, weigh-ins and
// activities through the API and the test user's Claude. Two ledger kinds (api/core.ts): an activity from the
// answer's `created`, or before the call for a client-sent id (`fuel-activity:<day>:<id>`, deleted by id), and a day's check-in and weigh-in
// (`fuel-body:<run>:<day>`, recorded before the first write that touches the day, the browser's taps included,
// and emptied at cleanup). The profile's activity note is the existing `fuel-profile:<run>`. Every number is
// synthetic: weights in the 70s, round minutes, a note carrying the run's nonce.
//
// Days: the API and MCP rows use past days 3–33 back (no food, so a body-only day is what's read); the UI row
// uses the app's today and empties its check-in in its own last step, so a later night scenario sees the card
// as it was. Order 385: after fuel-core's scenario (380), which sets the profile this one's note joins.
import type { DevBodyDay } from '../api';
import { TIMEZONE } from '../browser';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

interface Shared {
  addDays(day: string, n: number): string;
  entryDay(epochMs: number, timeZone: string, dayStartHour: number): string;
  ulid(): string;
}
const SHARED_SRC = new URL('../../../../packages/shared/src/', import.meta.url);
let sharedP: Promise<Shared> | undefined;
export const SHARED_BODY_NAMES = ['addDays', 'entryDay', 'ulid'] as const;
export const shared = (): Promise<Shared> =>
  (sharedP ??= Promise.all(
    ['dates.ts', 'fuel/calc.ts', 'ulid.ts'].map(
      (f) => import(new URL(f, SHARED_SRC).href) as Promise<object>,
    ),
  ).then((mods) => Object.assign({}, ...mods) as Shared));

export const BODY_TOOL_NAMES = [
  'log_checkin',
  'log_weight',
  'list_weights',
  'log_activity',
  'update_activity',
  'delete_activity',
] as const;

const fail = (msg: string): never => {
  throw new Error(msg);
};
const expect = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(`${what}: ${JSON.stringify(got)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await read();
  for (let i = 0; i < 16 && !ok(v); i++) {
    await sleep(500);
    v = await read();
  }
  return v;
}
// The app's day by the wall clock in the user's zone (shared's entryDay), so a DST change can't shift it.
const appDay = async (ctx: Ctx) => {
  const { dayStartHour } = await ctx.api.reads.getSettings();
  return (await shared()).entryDay(Date.now(), TIMEZONE, dayStartHour);
};
const bodyOf = async (ctx: Ctx, day: string): Promise<DevBodyDay> =>
  (await ctx.api.reads.getFuelDay(day)).body ?? fail(`${day}: the day view has no body block`);
// A read in a new request is eventually consistent: a read-back after a write polls until it agrees.
const settled = (ctx: Ctx, day: string, ok: (b: DevBodyDay) => boolean) =>
  poll(() => bodyOf(ctx, day), ok);
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => String(e),
  );
const EMPTY = (b: DevBodyDay) => b.checkin === null && b.weighIn === null && !b.activities.length;

// Per run (the nonce): a second run in one process works out its own days.
const made = {
  nonce: '',
  today: '',
  weighDay: '',
  checkinDay: '',
  activityDay: '',
  weights: [] as string[],
};
async function days(ctx: Ctx) {
  if (made.nonce === ctx.nonce) return;
  made.nonce = ctx.nonce;
  const S = await shared();
  made.today = await appDay(ctx);
  made.weighDay = S.addDays(made.today, -33);
  made.checkinDay = S.addDays(made.today, -31);
  made.activityDay = S.addDays(made.today, -30);
  made.weights = [-12, -9, -6, -3].map((n) => S.addDays(made.today, n));
}

// The night card's rows, by the names the form gives them (app/src/modules/fuel/CheckinForm.tsx).
const TAPS = [
  ['Sleep (hours, last night)', '7'],
  ['Sleep quality (1–5)', '4'],
  ['Energy (1–5)', '3'],
  ['Neck pain (0–10)', '2'],
  ['Stomach', 'OK'],
] as const;

export const fuelBody: Scenario = {
  id: 'fuel-body',
  title: 'Fuel body: the night check-in, weigh-ins and activities in the app, the API and MCP',
  order: 385,
  tiers: ['full'],
  rows: [
    {
      id: 'mcp-listed',
      entry: 'mcp',
      kind: 'nominal',
      what: 'The 6 body tools are listed; the activity tool points at get_nutrition_profile; none says kcal',
    },
    {
      id: 'api-checkin-refusals',
      entry: 'api',
      kind: 'edge',
      what: 'A check-in with sleep 7.25 or energy 6 is refused, and the day stays empty',
    },
    {
      id: 'api-weigh-in',
      entry: 'api',
      kind: 'nominal',
      what: 'A weigh-in on a past day with no food reads back in a fresh weights range; a second replaces it, a clear takes it out; a future day and a kg out of range are refused; the next day is untouched',
    },
    {
      id: 'api-activity',
      entry: 'api',
      kind: 'edge',
      what: 'An activity sent twice with one id is one row; edit and delete follow; an edit after delete is refused',
    },
    {
      id: 'mcp-checkin',
      entry: 'mcp',
      kind: 'nominal',
      what: 'Two log_checkin calls on one day keep both answers; get_day shows them in the body block',
    },
    {
      id: 'mcp-weight',
      entry: 'mcp',
      kind: 'nominal',
      what: 'log_weight answers the latest, the trend and the rate; list_weights agrees; a null clears the day',
    },
    {
      id: 'mcp-activity',
      entry: 'mcp',
      kind: 'edge',
      what: 'log_activity echoes the profile’s activity note, a repeat warns, and edit and delete follow',
    },
    {
      id: 'ui-night-card',
      entry: 'ui',
      kind: 'nominal',
      what: 'The night Fuel card’s check-in untouched at 440 and 390, light and dark: nothing chosen, every answer at least 24 px',
    },
    {
      id: 'ui-checkin',
      entry: 'ui',
      kind: 'nominal',
      what: 'Five taps survive a reload and equal the API’s row; a second tap clears one answer; yesterday stays empty',
    },
    {
      id: 'ui-partial-ask',
      entry: 'ui',
      kind: 'edge',
      what: 'The “did you log everything?” ask shows only from 21:30, and Yes and No set the flag',
      offDev: {
        file: 'app/src/pages/Home/Home.test.tsx',
        test: 'the ask: from 21:30 only, with the flag unset and under 1,000 cal; Yes sets false, No sets true',
        why: 'a run can’t choose its hour: the ask reads the wall clock, and a moved browser clock moves the sign-in’s too (oidc-client-ts times token expiry by Date.now; whether the session survives is unrun). The ask’s write, setFoodDay’s partial flag, is proven on dev by fuel’s ui-day row',
      },
    },
  ],
  steps: [
    {
      id: 'mcp-listed',
      title: 'tools/list has the body tools; their text says cal and points at the profile',
      entry: 'mcp',
      proves: ['mcp-listed'],
      async run(ctx) {
        const tools = await ctx.mcp.reads.toolSchemas();
        const names = new Set(tools.map((t) => t.name));
        const missing = BODY_TOOL_NAMES.filter((t) => !names.has(t));
        expect(!missing.length, 'body tools missing from tools/list', missing);
        const act = tools.find((t) => t.name === 'log_activity')?.description ?? '';
        expect(act.includes('get_nutrition_profile'), 'log_activity names the profile', act);
        for (const t of tools.filter((x) =>
          (BODY_TOOL_NAMES as readonly string[]).includes(x.name),
        ))
          expect(!/kcal/i.test(t.description ?? ''), `${t.name} says kcal`, t.description);
      },
    },
    {
      id: 'api-checkin-refusals',
      title: 'The BFF refuses an out-of-range check-in, and nothing lands',
      entry: 'api',
      proves: ['api-checkin-refusals'],
      async run(ctx) {
        await days(ctx);
        for (const [patch, why] of [
          [{ sleepHours: 7.25 }, /sleepHours must be 0 to 16 in half hours/],
          [{ energy: 6 }, /energy must be 1 to 5/],
        ] as const) {
          const err = await ctx.api.writes.setCheckin(made.checkinDay, patch).then(
            () => null,
            (e: unknown) => String(e),
          );
          expect(err !== null && why.test(err), `${JSON.stringify(patch)} refused`, err);
        }
        expect(EMPTY(await bodyOf(ctx, made.checkinDay)), 'the day stays empty', made.checkinDay);
      },
    },
    {
      id: 'api-weigh-in',
      title: 'A body-only weigh-in reads back in a weights range; a clear takes it out',
      entry: 'api',
      proves: ['api-weigh-in'],
      async run(ctx) {
        await days(ctx);
        const S = await shared();
        const from = S.addDays(made.weighDay, -1);
        const next = S.addDays(made.weighDay, 1);
        const nextBefore = await bodyOf(ctx, next);
        for (const [day, input, why] of [
          [S.addDays(made.today, 2), { kg: 75 }, /is in the future/],
          [made.weighDay, { kg: 500 }, /kg must be a number from/],
        ] as const) {
          const err = await refusal(ctx.api.writes.setWeighIn(day, input));
          expect(err !== null && why.test(err), `${day} ${JSON.stringify(input)} refused`, err);
        }
        const w = await ctx.api.writes.setWeighIn(made.weighDay, { kg: 75, context: 'devcheck' });
        expect(w.replaced === null, 'a first weigh-in replaces nothing', w.replaced);
        const range = (ok: (n: number[]) => boolean) =>
          poll(
            async () => (await ctx.api.reads.listWeights(from, next)).points,
            (pts) => ok(pts.filter((p) => p.day === made.weighDay).map((p) => p.kg)),
          );
        const got = await range((kg) => kg[0] === 75);
        expect(
          got.length === 1 && got[0]!.day === made.weighDay && got[0]!.kg === 75,
          'the range read has the body-only day',
          got,
        );
        const again = await ctx.api.writes.setWeighIn(made.weighDay, { kg: 76 });
        expect(again.replaced?.kg === 75, 'a second weigh-in replaces the first', again.replaced);
        expect(
          (await range((kg) => kg[0] === 76)).map((p) => p.kg).join() === '76',
          'one weigh-in a day: the second',
          made.weighDay,
        );
        const cleared = await ctx.api.writes.setWeighIn(made.weighDay, null);
        expect(cleared.replaced?.kg === 76, 'the clear says what it cleared', cleared.replaced);
        const after = await range((kg) => kg.length === 0);
        expect(!after.some((p) => p.day === made.weighDay), 'the cleared day is gone', after);
        expect(
          JSON.stringify(await bodyOf(ctx, next)) === JSON.stringify(nextBefore),
          'the next day is untouched',
          next,
        );
      },
    },
    {
      id: 'api-activity',
      title: 'An activity with a client id twice is one row; edit, delete, then an edit is refused',
      entry: 'api',
      proves: ['api-activity'],
      async run(ctx) {
        await days(ctx);
        const S = await shared();
        const id = S.ulid();
        const next = S.addDays(made.activityDay, 1);
        const nextBefore = await bodyOf(ctx, next);
        const input = { id, day: made.activityDay, kind: 'light_gym', minutes: 20 };
        const first = await ctx.api.writes.logActivity(input);
        expect(first.created.includes(id), 'the first call made it', first.created);
        const second = await ctx.api.writes.logActivity(input);
        expect(second.created.length === 0, 'the retry made nothing', second.created);
        const mine = (b: DevBodyDay) => b.activities.filter((a) => a.id === id);
        expect(
          mine(await settled(ctx, made.activityDay, (b) => mine(b).length > 0)).length === 1,
          'one row',
          id,
        );
        const ledgerId = `fuel-activity:${made.activityDay}:${id}`;
        await ctx.api.writes.updateActivity(ledgerId, { minutes: 25, neckOk: true });
        const upd = mine(
          await settled(ctx, made.activityDay, (b) => mine(b)[0]?.minutes === 25),
        )[0];
        expect(upd?.minutes === 25 && upd.neckOk === true, 'the edit landed', upd);
        await ctx.api.writes.deleteActivity(ledgerId);
        expect(
          !mine(await settled(ctx, made.activityDay, (b) => !mine(b).length)).length,
          'the delete took it out',
          id,
        );
        expect(
          JSON.stringify(await bodyOf(ctx, next)) === JSON.stringify(nextBefore),
          'the next day is untouched',
          next,
        );
        const err = await ctx.api.writes.updateActivity(ledgerId, { minutes: 30 }).then(
          () => null,
          (e: unknown) => String(e),
        );
        expect(err !== null && /No activity/.test(err), 'an edit after delete is refused', err);
      },
    },
    {
      id: 'mcp-checkin',
      title: 'Two log_checkin calls on one past day keep both; get_day shows the body',
      entry: 'mcp',
      proves: ['mcp-checkin'],
      async run(ctx) {
        await days(ctx);
        await ctx.mcp.writes.logCheckin(made.checkinDay, { sleepHours: 7, energy: 3 });
        const second = await ctx.mcp.writes.logCheckin(made.checkinDay, { neckPain: 2 });
        const c = second.day.body?.checkin;
        expect(
          c?.sleepHours === 7 && c.energy === 3 && c.neckPain === 2,
          'the second call kept the first’s answers',
          c,
        );
        const day = await poll(
          () => ctx.mcp.reads.getDay({ day: made.checkinDay }),
          (d) => JSON.stringify(d.fuel.body?.checkin) === JSON.stringify(c),
        );
        expect(
          JSON.stringify(day.fuel.body?.checkin) === JSON.stringify(c),
          'get_day carries the same check-in',
          day.fuel.body,
        );
      },
    },
    {
      id: 'mcp-weight',
      title: 'log_weight answers latest, trend and rate; list_weights agrees; null clears',
      entry: 'mcp',
      proves: ['mcp-weight'],
      async run(ctx) {
        await days(ctx);
        let last;
        for (const [i, day] of made.weights.entries())
          last = await ctx.mcp.writes.logWeight(day, { kg: 76 - i * 0.5 });
        const w = last!.weights;
        const lastDay = made.weights[made.weights.length - 1]!;
        expect(
          w.latest?.day === lastDay && w.latest.kg === 74.5,
          'the answer’s latest is the write',
          w.latest,
        );
        expect(
          w.points.at(-1)?.day === lastDay && w.trend === w.points.at(-1)!.trend,
          'the trend includes the write',
          w,
        );
        expect(w.ratePerWeek !== null && w.ratePerWeek < 0, 'four weigh-ins give a rate', w);
        const want = JSON.stringify(made.weights.map((d, i) => [d, 76 - i * 0.5]));
        const listed = await poll(
          () => ctx.mcp.reads.listWeights(made.weights[0]!, lastDay),
          (l) => JSON.stringify(l.points.map((p) => [p.day, p.kg])) === want,
        );
        expect(
          JSON.stringify(listed.points.map((p) => [p.day, p.kg])) === want,
          'list_weights has the four',
          listed.points,
        );
        const cleared = await ctx.mcp.writes.logWeight(lastDay, { kg: null });
        expect(cleared.replaced?.kg === 74.5, 'the clear names what it cleared', cleared.replaced);
        expect(
          cleared.weights.latest?.day === made.weights[2],
          'latest steps back',
          cleared.weights,
        );
      },
    },
    {
      id: 'mcp-activity',
      title: 'log_activity echoes the profile note; a repeat warns; edit and delete follow',
      entry: 'mcp',
      proves: ['mcp-activity'],
      async run(ctx) {
        await days(ctx);
        const note = `devcheck ${ctx.nonce} easy movement only`;
        await ctx.mcp.writes.setNutritionProfile({ activityNote: note });
        const args = { day: made.activityDay, kind: 'walk', minutes: 30 };
        const a = await ctx.mcp.writes.logActivity(args);
        expect(
          a.warnings.some((w) => w.kind === 'activity_note' && w.text.includes(note)),
          'the answer carries the profile’s note',
          a.warnings,
        );
        const b = await ctx.mcp.writes.logActivity(args);
        expect(
          b.warnings.some((w) => w.kind === 'duplicate'),
          'a repeat moments later warns',
          b.warnings,
        );
        const [idA] = a.created;
        const [idB] = b.created;
        expect(!!idA && !!idB, 'each call made a row', [a.created, b.created]);
        const upd = await ctx.mcp.writes.updateActivity(
          `fuel-activity:${made.activityDay}:${idA}`,
          { minutes: 45 },
        );
        expect(
          upd.day.body?.activities.find((x) => x.id === idA)?.minutes === 45,
          'the edit shows in the answer',
          upd.day.body,
        );
        for (const id of [idA, idB])
          await ctx.mcp.writes.deleteActivity(`fuel-activity:${made.activityDay}:${id}`);
        const ours = (b: DevBodyDay) => b.activities.filter((x) => x.id === idA || x.id === idB);
        const left = ours(await settled(ctx, made.activityDay, (b) => !ours(b).length));
        expect(!left.length, 'both deleted', left);
      },
    },
    {
      id: 'ui-night-card',
      title: 'The night Fuel card’s check-in untouched at 440 and 390, light and dark',
      entry: 'ui',
      proves: ['ui-night-card'],
      async run(ctx) {
        await days(ctx);
        expect(
          (await bodyOf(ctx, made.today)).checkin === null,
          'today has no check-in yet',
          made.today,
        );
        await ctx.ui.goto('/');
        await ctx.page.getByRole('button', { name: 'Night', exact: true }).click();
        const energy = ctx.page.getByRole('radiogroup', { name: 'Energy (1–5)' });
        await energy.waitFor({ timeout: 15_000 });
        const check = async (where: string) => {
          // Nothing chosen on an untouched card, and every answer a reachable target.
          const radios = await ctx.page.evaluate<
            { name: string; on: string; w: number; h: number }[]
          >(
            `[...document.querySelectorAll('[role=radio]')].map((el) => { const r = el.getBoundingClientRect(); return { name: el.textContent, on: el.getAttribute('aria-checked'), w: r.width, h: r.height }; })`,
          );
          expect(radios.length >= 20, `the check-in's answers at ${where}`, radios.length);
          const chosen = radios.filter((r) => r.on === 'true');
          expect(!chosen.length, `nothing chosen at ${where}`, chosen);
          const small = radios.filter((r) => r.w < 24 || r.h < 24);
          expect(!small.length, `every answer at least 24 px at ${where}`, small);
          const w = await ctx.page.evaluate<[number, number]>(
            `[document.documentElement.scrollWidth, document.documentElement.clientWidth]`,
          );
          expect(w[0] <= w[1], `no sideways scroll at ${where}`, w);
          expect(
            !/kcal/i.test((await ctx.page.locator('main').textContent()) ?? ''),
            `no kcal at ${where}`,
            where,
          );
        };
        for (const theme of ['light', 'dark'] as const) {
          await ctx.ui.setTheme(theme);
          await check(`440 ${theme}`);
          await ctx.shot(`night-card-440-${theme}`);
        }
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          for (const theme of ['light', 'dark'] as const) {
            await ctx.ui.setTheme(theme);
            await check(`390 ${theme}`);
            await ctx.shot(`night-card-390-${theme}`);
          }
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
      },
    },
    {
      id: 'ui-checkin',
      title: 'Five taps, a reload, the API’s row; a second tap clears; yesterday untouched',
      entry: 'ui',
      proves: ['ui-checkin'],
      async run(ctx) {
        await days(ctx);
        const S = await shared();
        const yesterday = S.addDays(made.today, -1);
        const before = await bodyOf(ctx, yesterday);
        ctx.api.writes.recordFuelBody(made.today); // before the taps: cleanup empties the day
        await ctx.ui.goto('/');
        await ctx.page.getByRole('button', { name: 'Night', exact: true }).click();
        const group = (name: string) => ctx.page.getByRole('radiogroup', { name });
        await group('Energy (1–5)').waitFor({ timeout: 15_000 });
        for (const [name, label] of TAPS)
          await group(name).getByRole('radio', { name: label, exact: true }).click();
        const want = { sleepHours: 7, sleepQuality: 4, energy: 3, neckPain: 2, stomach: 'ok' };
        const same = (b: DevBodyDay) =>
          !!b.checkin &&
          Object.entries(want).every(([k, v]) => b.checkin![k as keyof typeof want] === v);
        const saved = await poll(() => bodyOf(ctx, made.today), same);
        expect(same(saved), 'the API’s row equals the taps', saved.checkin);
        await ctx.page.reload();
        await ctx.page.getByRole('button', { name: 'Night', exact: true }).click();
        const summary = ctx.page.getByText(/^Check-in · Slept 7 h/);
        await summary.waitFor({ timeout: 15_000 });
        expect(
          /quality 4 · energy 3 · neck 2 · stomach OK/.test((await summary.textContent()) ?? ''),
          'the reloaded summary has every answer',
          await summary.textContent(),
        );
        await ctx.shot('night-checkin-done');
        await ctx.page.getByRole('button', { name: 'Edit', exact: true }).click();
        await group('Energy (1–5)').getByRole('radio', { name: '3', exact: true }).click();
        const cleared = await poll(
          () => bodyOf(ctx, made.today),
          (b) => b.checkin?.energy === null,
        );
        expect(
          cleared.checkin?.energy === null && cleared.checkin.sleepHours === 7,
          'a second tap cleared energy only',
          cleared.checkin,
        );
        expect(
          JSON.stringify(await bodyOf(ctx, yesterday)) === JSON.stringify(before),
          'yesterday is untouched',
          yesterday,
        );
        // Its own last step: today's check-in emptied, so a later night scenario sees the card as it was.
        const rec = ctx
          .createdIds()
          .find((id) => id.startsWith('fuel-body:') && id.endsWith(`:${made.today}`));
        await ctx.api.writes.clearFuelBody(rec ?? fail('today’s body day was never recorded'));
        expect(
          (await settled(ctx, made.today, (b) => b.checkin === null)).checkin === null,
          'today emptied',
          made.today,
        );
      },
    },
    noConsoleErrors,
  ],
};
