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
// The Body page's rows (body.md → The summary): the summary seeds a 14-day window ending 45 days back, and the
// neck row three Flux sets 40–42 back, clear of the days above and of Flux History's own; a Flux set is
// ledgered by its client id (api:recordFluxSet). The page's own writes land on today and are cleared in-step.
import { fuelTargetsId, type DevBodyDay, type DevBodySummary } from '../api';
import { TIMEZONE } from '../browser';
import { noConsoleErrors, type Ctx, type Scenario } from '../scenario';

interface Shared {
  addDays(day: string, n: number): string;
  entryDay(epochMs: number, timeZone: string, dayStartHour: number): string;
  fmtMonthShortDay(day: string): string;
  ulid(): string;
}
const SHARED_SRC = new URL('../../../../packages/shared/src/', import.meta.url);
let sharedP: Promise<Shared> | undefined;
export const SHARED_BODY_NAMES = ['addDays', 'entryDay', 'fmtMonthShortDay', 'ulid'] as const;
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
  'body_summary',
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
export const appDay = async (ctx: Ctx) => {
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
  sumTo: '', // the summary window's last day; it runs 14 days
  neckDays: [] as string[],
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
  made.sumTo = S.addDays(made.today, -45);
  made.neckDays = [-42, -41, -40].map((n) => S.addDays(made.today, n));
}
const SUM_DAYS = 14;
const at = async (n: number) => (await shared()).addDays(made.sumTo, n); // a day in the summary window

// One Neck Rotation set on a past day (an angle exercise: its day value is the mean avgPeakDeg).
async function rotationSet(ctx: Ctx, day: string, avgPeakDeg: number): Promise<string> {
  const id = (await shared()).ulid();
  await ctx.api.writes.recordFluxSet({
    id,
    day,
    exerciseId: 'cervical-rotation',
    kind: 'romReps',
    side: null,
    condition: null,
    count: 5,
    avgPeakDeg,
    avgErrorDeg: null,
    rom: { pitch: 0, yaw: 90, roll: 0 },
    calibrated: true,
    delegate: null,
    durationSec: 120,
    completedAt: Date.parse(`${day}T20:00:00Z`), // midday in the user's zone: the app day is `day`
    repTaskId: null,
    stoppedEarly: false,
    planned: 5,
  });
  return id;
}
const rotation = (s: DevBodySummary) =>
  s.neck.find((n) => n.exerciseId === 'cervical-rotation')?.points ?? [];
// The page's checks at one width and theme: every chart drawn at its rendered width (a chart that fell back to a
// fixed width sits narrower in its card) and filling its card, every field at least 16 px (iOS zooms a smaller one
// on focus), no sideways scroll, no kcal. Polled: the charts re-measure after a resize.
const LAYOUT = `(() => {
  const out = [];
  if (!document.querySelector('main svg[role=img]')) out.push('no chart drawn');
  for (const svg of document.querySelectorAll('main svg[role=img]')) {
    const name = svg.getAttribute('aria-label');
    const card = svg.closest('.rounded-2xl');
    const a = svg.getBoundingClientRect();
    if (!card) { out.push('chart ' + name + ' in no card'); continue; }
    const b = card.getBoundingClientRect();
    const cs = getComputedStyle(card);
    const inner = card.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const drawn = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0;
    if (a.width <= 0 || a.left < b.left - 0.5 || a.right > b.right + 0.5)
      out.push('chart ' + name + ' ' + a.width.toFixed(1) + ' outside its card ' + b.width.toFixed(1));
    else if (a.width < inner - 1)
      out.push('chart ' + name + ' ' + a.width.toFixed(1) + ' narrower than its card ' + inner.toFixed(1));
    if (Math.abs(drawn - a.width) > 1)
      out.push('chart ' + name + ' drawn ' + drawn + ' wide in ' + a.width.toFixed(1));
  }
  for (const f of document.querySelectorAll('main input, main select, main textarea')) {
    const px = parseFloat(getComputedStyle(f).fontSize);
    if (px < 16) out.push((f.getAttribute('aria-label') || f.id || f.tagName) + ' ' + px + 'px');
  }
  const d = document.documentElement;
  if (d.scrollWidth > d.clientWidth) out.push('sideways scroll ' + d.scrollWidth + '/' + d.clientWidth);
  if (/kcal/i.test(document.querySelector('main')?.textContent ?? '')) out.push('kcal');
  return out;
})()`;
async function bodyLayout(ctx: Ctx, where: string) {
  const bad = await poll(
    () => ctx.page.evaluate<string[]>(LAYOUT),
    (b) => !b.length,
  );
  expect(!bad.length, `the Body page at ${where}`, bad);
}
// ui-body-neck's page half: the Body chart's day values are the day means of what Flux History draws for the
// same sets, and the Flux line reads "N of <goal>" once the summary does.
async function neckOnPage(ctx: Ctx, sets: [string, number][], goal: number) {
  const S = await shared();
  const mean = (d: string) => {
    const v = sets.filter((x) => x[0] === d).map((x) => x[1]);
    return v.reduce((a, b) => a + b, 0) / v.length;
  };
  const s = await poll(
    () => ctx.api.reads.getBodySummary(),
    (x) => x.flux.goal === goal && made.neckDays.every((d) => rotation(x).some((p) => p.day === d)),
  );
  expect(s.flux.goal === goal, 'the summary reads the step’s goal', s.flux);
  const label = (d: string, deg: number) => `${S.fmtMonthShortDay(d)} · ${deg}°`;
  const ours = (titles: string[]) =>
    titles.filter((t) => made.neckDays.some((d) => t.startsWith(`${S.fmtMonthShortDay(d)} ·`)));
  await ctx.ui.goto('/fuel/body');
  const neck = card(ctx, 'Neck');
  await neck.waitFor({ timeout: 15_000 });
  await neck
    .getByRole('group', { name: 'Exercise' })
    .getByRole('button', { name: 'Neck Rotation' })
    .click();
  const chart = neck.getByRole('img', { name: /^Neck Rotation,/ });
  await chart.waitFor({ timeout: 15_000 });
  const onBody = [...new Set(ours(await chart.locator('title').allTextContents()))].sort();
  const want = made.neckDays.map((d) => label(d, mean(d))).sort();
  expect(
    JSON.stringify(onBody) === JSON.stringify(want),
    'the Body chart has the three days at their day means',
    { onBody, want },
  );
  const line = `Flux · ${s.flux.weekDays} of ${goal}`;
  expect(((await neck.textContent()) ?? '').includes(line), 'the Flux line reads the goal', line);
  await ctx.shot('body-neck');
  await ctx.ui.goto('/flux/history');
  // The disclaimer (first visit for the user) or the page, whichever renders: it can land after the first paint.
  const gate = ctx.page.getByRole('button', { name: /I understand/ });
  const exercise = ctx.page.getByRole('group', { name: 'Exercise' });
  await gate.or(exercise).first().waitFor({ timeout: 15_000 });
  if (await gate.isVisible()) await gate.click();
  await exercise.waitFor({ timeout: 15_000 });
  await ctx.page.getByRole('button', { name: 'rotation', exact: true }).click();
  const spark = ctx.page.getByRole('img', { name: /^rotation · avg peak/ });
  await spark.waitFor({ timeout: 15_000 });
  const onHistory = ours(await spark.locator('title').allTextContents()).sort();
  const each = sets.map(([d, deg]) => label(d, deg)).sort();
  expect(
    JSON.stringify(onHistory) === JSON.stringify(each),
    'Flux History draws every set, the two on one day apart',
    { history: onHistory, want: each },
  );
}

// A Body card by its heading (Card's rounded box is the nearest such ancestor).
const card = (ctx: Ctx, heading: string) =>
  ctx.page
    .getByRole('heading', { name: heading, exact: true })
    .locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]');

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
      what: 'The 7 body tools are listed; the activity tool points at get_nutrition_profile; none says kcal',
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
      what: 'A weigh-in on a past day with no food reads back in a fresh weights range; a hundredth of a kg survives the store; a second replaces it, a clear takes it out; a future day and a kg out of range are refused; the next day is untouched',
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
      what: 'log_weight takes lb or kg, never both, neither or an lb out of range, and answers the latest, the trend and the rate in lb; list_weights agrees; the API has the same weights in kg; a null clears the day',
    },
    {
      id: 'mcp-weight-keeps',
      entry: 'mcp',
      kind: 'edge',
      what: 'A second log_weight keeps the context, note and time it leaves out; an empty note clears the note alone, a null time the time; a cleared day’s next weigh-in starts empty',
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
    {
      id: 'api-summary',
      entry: 'api',
      kind: 'nominal',
      what: 'The body summary over 14 days holds the seeded weigh-ins, check-in, activity and Flux sets, not the deleted set; its weight equals the weights read; 6 and 93 days are refused',
    },
    {
      id: 'mcp-summary',
      entry: 'mcp',
      kind: 'nominal',
      what: 'body_summary equals the API’s summary, its weights in lb; set_targets takes a Flux days-a-week goal, get_targets and the summary read it, and the version is removed by id',
    },
    {
      id: 'ui-body',
      entry: 'ui',
      kind: 'nominal',
      what: 'The Body page untouched at 440 and 390, light and dark: every chart inside its card, every field at least 16 px, no kcal',
    },
    {
      id: 'ui-body-weigh',
      entry: 'ui',
      kind: 'nominal',
      what: 'A weight typed in lb for today reads back the same after a reload, in the API as kg and over MCP as lb, and the chart counts one more; a bad weight, one out of range and a refused save (the server’s 400, injected) keep the text with an inline error and write nothing; Yesterday writes yesterday and leaves today; Clear takes it out',
    },
    {
      id: 'ui-body-weigh-keeps',
      entry: 'ui',
      kind: 'edge',
      what: 'A weigh-in logged over MCP with a context and a note, its number changed on the Body page: over MCP the new number, the context and note still there',
    },
    {
      id: 'ui-body-activity',
      entry: 'ui',
      kind: 'nominal',
      what: 'An activity added, edited and deleted on the Body page; after a reload the list equals the server’s day',
    },
    {
      id: 'ui-body-neck',
      entry: 'ui',
      kind: 'nominal',
      what: 'The neck card’s Neck Rotation chart has the seeded days at the day means of the values Flux History shows for the same sets (two sets on one day); the Flux line reads a goal set for the step',
    },
    {
      id: 'ui-body-tabs',
      entry: 'ui',
      kind: 'nominal',
      what: 'The Today and Body tabs go both ways, and a reload on the Body URL lands on the page',
    },
    {
      id: 'ui-morning-marker',
      entry: 'ui',
      kind: 'edge',
      what: 'The morning “weigh-in due” line shows with the last weigh-in 4 days back, not 1, and links to the Body page',
    },
    {
      id: 'ui-body-failed',
      entry: 'ui',
      kind: 'edge',
      what: 'A failed summary read shows the error with Retry, never empty charts; Retry loads the page',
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
          expect(
            !/kcal/i.test((t.description ?? '').replace('never kcal', '')),
            `${t.name} says kcal`,
            t.description,
          );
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
        const w = await ctx.api.writes.setWeighIn(made.weighDay, {
          kg: 72.76,
          context: 'devcheck',
        });
        expect(w.replaced === null, 'a first weigh-in replaces nothing', w.replaced);
        const range = (ok: (n: number[]) => boolean) =>
          poll(
            async () => (await ctx.api.reads.listWeights(from, next)).points,
            (pts) => ok(pts.filter((p) => p.day === made.weighDay).map((p) => p.kg)),
          );
        const got = await range((kg) => kg[0] === 72.76);
        expect(
          got.length === 1 && got[0]!.day === made.weighDay && got[0]!.kg === 72.76,
          'the range read has the body-only day, to a hundredth of a kg',
          got,
        );
        const again = await ctx.api.writes.setWeighIn(made.weighDay, { kg: 76 });
        expect(
          again.replaced?.kg === 72.76,
          'a second weigh-in replaces the first',
          again.replaced,
        );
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
      title: 'log_weight takes lb or kg and answers in lb; list_weights agrees; null clears',
      entry: 'mcp',
      proves: ['mcp-weight'],
      async run(ctx) {
        await days(ctx);
        // What is sent, and what each reads back as in lb and in kg.
        const sent = [{ kg: 74 }, { lb: 161.9 }, { lb: 160.4 }, { lb: 158.6 }];
        const inLb = [163.1, 161.9, 160.4, 158.6];
        const inKg = [74, 73.44, 72.76, 71.94];
        for (const [bad, why] of [
          [{}, /exactly one of "lb" or "kg"/],
          [{ lb: 160, kg: 72 }, /exactly one of "lb" or "kg"/],
          [{ lb: 900 }, /lb must be a number from 45 to 880/],
        ] as const) {
          const err = await refusal(ctx.mcp.writes.logWeight(made.weights[0]!, bad));
          expect(err !== null && why.test(err), `${JSON.stringify(bad)} refused`, err);
        }
        let last;
        for (const [i, day] of made.weights.entries())
          last = await ctx.mcp.writes.logWeight(day, sent[i]!);
        const w = last!.weights;
        expect(
          last!.day.body?.weighIn?.lb === 158.6,
          'the day answered has the weigh-in in lb',
          last!.day.body,
        );
        const lastDay = made.weights[made.weights.length - 1]!;
        expect(
          w.latest?.day === lastDay && w.latest.lb === 158.6,
          'the answer’s latest is the write',
          w.latest,
        );
        expect(
          w.points.at(-1)?.day === lastDay && w.trendLb === w.points.at(-1)!.trendLb,
          'the trend includes the write',
          w,
        );
        expect(w.ratePerWeekLb !== null && w.ratePerWeekLb < 0, 'four weigh-ins give a rate', w);
        const want = JSON.stringify(made.weights.map((d, i) => [d, inLb[i]]));
        const listed = await poll(
          () => ctx.mcp.reads.listWeights(made.weights[0]!, lastDay),
          (l) => JSON.stringify(l.points.map((p) => [p.day, p.lb])) === want,
        );
        expect(
          JSON.stringify(listed.points.map((p) => [p.day, p.lb])) === want,
          'list_weights has the four',
          listed.points,
        );
        const kept = await poll(
          async () => (await ctx.api.reads.listWeights(made.weights[0]!, lastDay)).points,
          (pts) => pts.map((p) => p.kg).join() === inKg.join(),
        );
        expect(
          kept.map((p) => p.kg).join() === inKg.join(),
          'the API has the same four in kg',
          kept,
        );
        const cleared = await ctx.mcp.writes.logWeight(lastDay, { lb: null });
        expect(cleared.replaced?.lb === 158.6, 'the clear names what it cleared', cleared.replaced);
        expect(
          cleared.weights.latest?.day === made.weights[2],
          'latest steps back',
          cleared.weights,
        );
      },
    },
    {
      id: 'mcp-weight-keeps',
      title: 'What a second log_weight leaves out stays; empty clears; a cleared day starts empty',
      entry: 'mcp',
      proves: ['mcp-weight-keeps'],
      async run(ctx) {
        await days(ctx);
        const measuredAt = Date.parse(`${made.weighDay}T15:00:00Z`);
        const note = `devcheck ${ctx.nonce}`;
        const said = { context: 'devcheck morning', note, measuredAt };
        const blank = { context: '', note: '', measuredAt: null };
        for (const [what, args, want] of [
          ['a first weigh-in', { lb: 160.4, ...said }, { lb: 160.4, ...said }],
          ['a new number alone', { lb: 161.9 }, { lb: 161.9, ...said }],
          ['an empty note', { lb: 161.9, note: '' }, { lb: 161.9, ...said, note: '' }],
          [
            'a null time',
            { lb: 161.9, measuredAt: null },
            { lb: 161.9, ...blank, context: said.context },
          ],
          ['the day cleared', { lb: null }, null],
          ['a new one after it', { lb: 158.6 }, { lb: 158.6, ...blank }],
        ] as const) {
          const w = (await ctx.mcp.writes.logWeight(made.weighDay, args)).day.body?.weighIn;
          const got = w && {
            lb: w.lb,
            context: w.context,
            note: w.note,
            measuredAt: w.measuredAt ?? null,
          };
          const same = want
            ? !!got && Object.entries(want).every(([k, v]) => got[k as keyof typeof got] === v)
            : !got;
          expect(same, `${what}: what the day holds`, { got, want });
        }
        await ctx.mcp.writes.logWeight(made.weighDay, { lb: null });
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
        // Each check runs in both themes; one shot per width (ctx.shot takes light and dark itself).
        for (const theme of ['light', 'dark'] as const) {
          await ctx.ui.setTheme(theme);
          await check(`440 ${theme}`);
        }
        await ctx.shot('night-card-440');
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          for (const theme of ['light', 'dark'] as const) {
            await ctx.ui.setTheme(theme);
            await check(`390 ${theme}`);
          }
          await ctx.shot('night-card-390');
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
        const rec = ctx.api.writes.recordFuelBody(made.today); // before the taps: cleanup empties the day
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
        const summary = ctx.page.getByText(/^Check-in\s·\sSlept\s7\sh/); // \s: its spaces don't break
        await summary.waitFor({ timeout: 15_000 });
        expect(
          /quality\s4\s· energy\s3\s· neck\s2\s· stomach\sOK/.test(
            (await summary.textContent()) ?? '',
          ),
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
        await ctx.api.writes.clearFuelBody(rec);
        expect(
          (await settled(ctx, made.today, (b) => b.checkin === null)).checkin === null,
          'today emptied',
          made.today,
        );
      },
    },
    {
      id: 'api-summary',
      title:
        'The summary over a seeded 14-day window; a deleted Flux set left out; bad ranges refused',
      entry: 'api',
      proves: ['api-summary'],
      async run(ctx) {
        await days(ctx);
        const S = await shared();
        const from = S.addDays(made.sumTo, -(SUM_DAYS - 1));
        const w = ctx.api.writes;
        for (const [n, kg] of [
          [-11, 72],
          [-7, 72.5],
          [-3, 73],
        ] as const)
          await w.setWeighIn(await at(n), { kg });
        await w.setCheckin(await at(-5), { energy: 3, sleepHours: 7 });
        await w.logActivity({ day: await at(-2), kind: 'walk', minutes: 30 });
        await rotationSet(ctx, await at(-4), 40);
        await rotationSet(ctx, await at(-1), 44);
        const gone = await rotationSet(ctx, await at(-2), 20);
        await ctx.api.writes.deleteFluxSet(gone);
        const read = () => ctx.api.reads.getBodySummary({ days: SUM_DAYS, to: made.sumTo });
        const s = await poll(
          read,
          (x) =>
            x.weight.points.length === 3 && rotation(x).length === 2 && x.checkins.length === 1,
        );
        expect([s.from, s.to].join() === [from, made.sumTo].join(), 'the window', [s.from, s.to]);
        expect(
          JSON.stringify(s.weight) ===
            JSON.stringify(await ctx.api.reads.listWeights(from, made.sumTo)),
          'the weight equals the weights read',
          s.weight,
        );
        expect(
          s.weight.latest?.day === (await at(-3)) && s.weight.latest.kg === 73,
          'the latest weigh-in',
          s.weight.latest,
        );
        expect(
          s.checkins.map((c) => c.day).join() === (await at(-5)) && s.stats.energy === 3,
          'the check-in and its mean',
          [s.checkins, s.stats],
        );
        const walk = s.weeks.reduce((n, x) => n + (x.activityMinutes.walk ?? 0), 0);
        expect(walk === 30, 'the activity’s minutes in its week', s.weeks);
        expect(
          JSON.stringify(rotation(s)) ===
            JSON.stringify([
              { day: await at(-4), value: 40 },
              { day: await at(-1), value: 44 },
            ]),
          'the neck series has the two live sets, not the deleted one',
          rotation(s),
        );
        expect(
          s.flux.lastDay === (await at(-1)) && s.flux.daysSince === 1,
          'the last Flux day',
          s.flux,
        );
        for (const n of [6, 93]) {
          const err = await refusal(ctx.api.reads.getBodySummary({ days: n, to: made.sumTo }));
          expect(
            err !== null && /days must be a whole number from 7 to 92/.test(err),
            `${n} days refused`,
            err,
          );
        }
      },
    },
    {
      id: 'mcp-summary',
      title:
        'body_summary equals the API’s, in lb; the Flux goal through set_targets, read back, removed by id',
      entry: 'mcp',
      proves: ['mcp-summary'],
      async run(ctx) {
        await days(ctx);
        const args = { days: SUM_DAYS, to: made.sumTo };
        // Reads the window api-summary seeded (72, 72.5 and 73 kg), so it needs that step first.
        const viaMcp = await poll(
          () => ctx.mcp.reads.bodySummary(args),
          (s) => s.weight.points.length === 3,
        );
        expect(viaMcp.weight.points.length === 3, 'api-summary’s three weigh-ins', viaMcp.weight);
        const viaApi = await poll(
          () => ctx.api.reads.getBodySummary(args),
          (s) => s.weight.points.length === 3,
        );
        const { weight: inLb, ...mcpRest } = viaMcp;
        const { weight: inKg, ...apiRest } = viaApi;
        expect(
          JSON.stringify(mcpRest) === JSON.stringify(apiRest),
          'body_summary equals the API’s summary but for the weight',
          { mcp: mcpRest, api: apiRest },
        );
        expect(
          inLb.points.map((p) => p.lb).join() === '158.7,159.8,160.9' &&
            inLb.latest?.lb === 160.9 &&
            !JSON.stringify(viaMcp).includes('"kg"'),
          'its weights are in lb',
          { mcp: inLb, api: inKg },
        );
        const before = (await ctx.api.reads.getNutritionTargets()).live;
        const goal = before?.fluxDaysPerWeek === 3 ? 4 : 3;
        const t = await ctx.mcp.writes.setTargets({
          effectiveFrom: made.today,
          fluxDaysPerWeek: goal,
          ...(before ? {} : { cal: 2000, proteinG: 120, fatG: 60, carbsG: 220 }),
        });
        expect(t.created && t.targets.fluxDaysPerWeek === goal, 'set_targets wrote the goal', t);
        try {
          const read = await poll(
            () => ctx.mcp.reads.getTargets(),
            (x) => x.live?.id === t.targets.id,
          );
          expect(read.live?.fluxDaysPerWeek === goal, 'get_targets reads the goal', read.live);
          const s = await poll(
            () => ctx.api.reads.getBodySummary({ days: 7 }),
            (x) => x.flux.goal === goal,
          );
          expect(s.flux.goal === goal, 'the summary reads the goal', s.flux);
        } finally {
          await ctx.api.writes.deleteNutritionTargets(fuelTargetsId(t.targets.id));
        }
        const after = await poll(
          () => ctx.api.reads.getNutritionTargets(),
          (x) => !x.versions.some((v) => v.id === t.targets.id),
        );
        expect(
          !after.versions.some((v) => v.id === t.targets.id) && after.live?.id === before?.id,
          'the version is gone and the one before is live again',
          after.live,
        );
      },
    },
    {
      id: 'ui-body-neck',
      title:
        'Neck Rotation on the Body page: Flux History’s sets as day means; the Flux line’s goal',
      entry: 'ui',
      proves: ['ui-body-neck'],
      async run(ctx) {
        await days(ctx);
        // The middle day has two sets: Body draws their mean (45), History both points.
        const sets: [string, number][] = [
          [made.neckDays[0]!, 41],
          [made.neckDays[1]!, 43],
          [made.neckDays[1]!, 47],
          [made.neckDays[2]!, 45],
        ];
        for (const [d, deg] of sets) await rotationSet(ctx, d, deg);
        // A goal for this step alone, so the line's "of N" path runs; removed by id at the end.
        const before = (await ctx.api.reads.getNutritionTargets()).live;
        const want = before?.fluxDaysPerWeek === 5 ? 6 : 5;
        const t = await ctx.api.writes.setNutritionTargets({
          effectiveFrom: made.today,
          fluxDaysPerWeek: want,
          ...(before ? {} : { cal: 2000, proteinG: 120, fatG: 60, carbsG: 220 }),
        });
        expect(t.created && t.targets.fluxDaysPerWeek === want, 'the step’s goal was written', t);
        try {
          await neckOnPage(ctx, sets, want);
        } finally {
          await ctx.api.writes.deleteNutritionTargets(fuelTargetsId(t.targets.id));
        }
      },
    },
    {
      id: 'ui-body',
      title: 'The Body page untouched at 440 and 390, light and dark',
      entry: 'ui',
      proves: ['ui-body'],
      async run(ctx) {
        await days(ctx);
        // Its own two weigh-ins (ledgered by day), so the weight chart draws whatever ran before.
        const S = await shared();
        await ctx.api.writes.setWeighIn(S.addDays(made.today, -24), { kg: 73 });
        await ctx.api.writes.setWeighIn(S.addDays(made.today, -22), { kg: 72.5 });
        await poll(
          () => ctx.api.reads.getBodySummary(),
          (x) => x.weight.points.some((p) => p.day === S.addDays(made.today, -22)),
        );
        await ctx.ui.goto('/fuel/body');
        const weight = ctx.page.getByRole('img', { name: /^Weight/ });
        await weight.waitFor({ timeout: 15_000 });
        expect(
          !/no weigh-ins/.test((await weight.getAttribute('aria-label')) ?? ''),
          'the seeded weigh-ins draw',
          await weight.getAttribute('aria-label'),
        );
        for (const theme of ['light', 'dark'] as const) {
          await ctx.ui.setTheme(theme);
          await bodyLayout(ctx, `440 ${theme}`);
        }
        await ctx.shot('body-440');
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          for (const theme of ['light', 'dark'] as const) {
            await ctx.ui.setTheme(theme);
            await bodyLayout(ctx, `390 ${theme}`);
          }
          await ctx.shot('body-390');
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
      },
    },
    {
      id: 'ui-body-tabs',
      title: 'Today ⇄ Body by the tabs; a reload on /fuel/body',
      entry: 'ui',
      proves: ['ui-body-tabs'],
      async run(ctx) {
        await ctx.ui.goto('/fuel');
        const tabs = ctx.page.getByRole('navigation', { name: 'Fuel' });
        await tabs.getByRole('link', { name: 'Body', exact: true }).click();
        await ctx.page.waitForURL(/\/fuel\/body$/, { timeout: 15_000 });
        await ctx.page.getByRole('heading', { name: 'Fuel · Body' }).waitFor({ timeout: 15_000 });
        await tabs.getByRole('link', { name: 'Today', exact: true }).click();
        await ctx.page.waitForURL(/\/fuel$/, { timeout: 15_000 });
        await ctx.page.getByRole('region', { name: 'Day totals' }).waitFor({ timeout: 15_000 });
        await tabs.getByRole('link', { name: 'Body', exact: true }).click();
        await ctx.page.waitForURL(/\/fuel\/body$/, { timeout: 15_000 });
        await ctx.page.reload();
        await ctx.page.getByRole('heading', { name: 'Fuel · Body' }).waitFor({ timeout: 15_000 });
        expect(
          (await tabs
            .getByRole('link', { name: 'Body', exact: true })
            .getAttribute('aria-current')) === 'page',
          'the Body tab is current after the reload',
          ctx.page.url(),
        );
      },
    },
    {
      id: 'ui-morning-marker',
      title: 'The morning weigh-in line: quiet 1 day after, shown 4 days after, linking to Body',
      entry: 'ui',
      proves: ['ui-morning-marker'],
      async run(ctx) {
        await days(ctx);
        const S = await shared();
        const w = ctx.api.writes;
        const last = async () =>
          (await ctx.api.reads.listWeights(S.addDays(made.today, -13), made.today)).latest?.day;
        const recent = await last();
        expect(
          !recent || recent < S.addDays(made.today, -4),
          'no weigh-in in the last 4 days before the step',
          recent,
        );
        // Home in morning mode, back from its weights read (it starts after the day read lands), so an absent
        // line is an answer, never a read still on its way.
        // Armed before the load: in morning hours Home sends the read by itself and the click changes nothing.
        const morning = async () => {
          const weights = ctx.page.waitForResponse(
            (r) => r.url().endsWith('/api/listWeights') && r.status() === 200,
            { timeout: 20_000 },
          );
          await ctx.ui.goto('/');
          await ctx.page.getByRole('button', { name: 'Morning', exact: true }).click();
          await weights;
          await ctx.page
            .getByText(/^Fuel\s·.*Flux/)
            .first()
            .waitFor({ timeout: 15_000 });
        };
        const marker = ctx.page.getByRole('link', { name: /weigh-in due/ });
        const one = w.recordFuelBody(S.addDays(made.today, -1));
        const four = w.recordFuelBody(S.addDays(made.today, -4));
        try {
          await w.setWeighIn(S.addDays(made.today, -1), { kg: 74 });
          await poll(last, (d) => d === S.addDays(made.today, -1));
          await morning();
          expect(
            (await marker.count()) === 0,
            'quiet a day after a weigh-in',
            await marker.count(),
          );
          await w.clearFuelBody(one);
          await w.setWeighIn(S.addDays(made.today, -4), { kg: 74 });
          await poll(last, (d) => d === S.addDays(made.today, -4));
          await morning();
          await marker.waitFor({ timeout: 15_000 });
          expect(
            (await marker.getAttribute('href')) === '/fuel/body',
            'the line links to the Body page',
            await marker.getAttribute('href'),
          );
          await ctx.shot('morning-weigh-in-due');
          await marker.click();
          await ctx.page.waitForURL(/\/fuel\/body$/, { timeout: 15_000 });
        } finally {
          await w.clearFuelBody(one);
          await w.clearFuelBody(four);
        }
      },
    },
    {
      id: 'ui-body-weigh',
      title:
        'A weigh-in for today, a reload, one more on the chart; a bad one, one out of range and a refused one; Yesterday; Clear',
      entry: 'ui',
      proves: ['ui-body-weigh'],
      async run(ctx) {
        await days(ctx);
        const yesterday = (await shared()).addDays(made.today, -1);
        for (const d of [made.today, yesterday])
          expect((await bodyOf(ctx, d)).weighIn === null, 'no weigh-in on the day yet', d);
        const rec = ctx.api.writes.recordFuelBody(made.today); // before the click: cleanup empties the day
        const recY = ctx.api.writes.recordFuelBody(yesterday);
        // The chart's own label counts the weigh-ins; with none, DayChart draws no chart at all.
        const count = async () => {
          const img = ctx.page.getByRole('img', { name: /^Weight/ });
          if (!(await img.count())) return 0;
          return Number(
            /(\d+) weigh-ins/.exec((await img.getAttribute('aria-label')) ?? '')?.[1] ?? 0,
          );
        };
        try {
          await ctx.ui.goto('/fuel/body');
          const weight = card(ctx, 'Weight');
          await weight.getByLabel('lb', { exact: true }).waitFor({ timeout: 15_000 });
          const before = await count();
          await weight.getByLabel('lb', { exact: true }).fill('160.4');
          await weight.getByRole('button', { name: 'Save', exact: true }).click();
          await weight.getByText('Saved 160.4 lb for today.').waitFor({ timeout: 15_000 });
          const saved = await settled(ctx, made.today, (b) => b.weighIn?.kg === 72.76);
          expect(saved.weighIn?.kg === 72.76, 'the API has the weigh-in, in kg', saved.weighIn);
          const viaMcp = await poll(
            () => ctx.mcp.reads.listWeights(made.today, made.today),
            (l) => l.latest?.lb === 160.4,
          );
          expect(viaMcp.latest?.lb === 160.4, 'MCP answers the lb typed', viaMcp);
          // A reload is a new request, read eventually: polled, as every other read-back here.
          const after = await poll(
            async () => {
              await ctx.page.reload();
              await ctx.page.getByRole('img', { name: /^Weight/ }).waitFor({ timeout: 15_000 });
              return count();
            },
            (n) => n === before + 1,
          );
          expect(after === before + 1, 'the chart counts one more', [before, after]);
          expect(
            (await weight.getByText('Today · 160.4 lb').count()) === 1 &&
              !/kg/i.test((await weight.textContent()) ?? ''),
            'the lb typed, and no kg, after the reload',
            await weight.textContent(),
          );
          // A bad value stays in the field with an inline error and writes nothing; so does the server's refusal.
          const field = weight.getByLabel('lb', { exact: true });
          const save = weight.getByRole('button', { name: 'Save', exact: true });
          // The server's refusal is injected (its real 400 would trip the console guard; api-weigh-in proves the
          // real one), once, with the server's own reason.
          for (const [typed, says, refused] of [
            ['7o', /^Enter a weight in lb, like 160\.5$/, false],
            ['900', /^Enter a weight from 45 to 880 lb$/, false],
            ['161.9', /devcheck refused this weigh-in/, true],
          ] as const) {
            await field.fill(typed);
            const refuse = refused
              ? await ctx.intercept('setWeighIn', {
                  status: 400,
                  times: 1,
                  body: { error: 'devcheck refused this weigh-in' },
                })
              : null;
            await save.click();
            // Polled for this value's message: the last one's alert may still be up while the save runs.
            const alert = weight.getByRole('alert');
            const text = await poll(
              async () => ((await alert.count()) ? ((await alert.textContent()) ?? '') : ''),
              (x) => says.test(x),
            );
            expect(says.test(text), `${typed}: the inline error`, text);
            expect(
              (await field.inputValue()) === typed,
              `${typed}: the text stays`,
              await field.inputValue(),
            );
            await refuse?.release();
          }
          expect((await bodyOf(ctx, made.today)).weighIn?.kg === 72.76, 'none wrote', made.today);
          // Yesterday writes yesterday and leaves today's weigh-in as it was.
          await weight.getByRole('button', { name: 'Yesterday', exact: true }).click();
          await field.fill('158.6');
          await save.click();
          await weight.getByText('Saved 158.6 lb for yesterday.').waitFor({ timeout: 15_000 });
          const y = await settled(ctx, yesterday, (b) => b.weighIn?.kg === 71.94);
          expect(y.weighIn?.kg === 71.94, 'the API has yesterday’s weigh-in', y.weighIn);
          const t = await bodyOf(ctx, made.today);
          expect(t.weighIn?.kg === 72.76, 'today’s weigh-in is unchanged', t.weighIn);
          await weight.getByRole('button', { name: 'Clear Today' }).click();
          const cleared = await settled(ctx, made.today, (b) => b.weighIn === null);
          expect(cleared.weighIn === null, 'Clear took it out', cleared.weighIn);
        } finally {
          await ctx.api.writes.clearFuelBody(rec);
          await ctx.api.writes.clearFuelBody(recY);
        }
      },
    },
    {
      id: 'ui-body-weigh-keeps',
      title: 'A number changed on the Body page keeps the context and note logged over MCP',
      entry: 'ui',
      proves: ['ui-body-weigh-keeps'],
      async run(ctx) {
        await days(ctx);
        const rec = ctx.api.writes.recordFuelBody(made.today); // before the click: cleanup empties the day
        const said = { context: 'devcheck morning', note: `devcheck ${ctx.nonce}` };
        try {
          await ctx.mcp.writes.logWeight(made.today, { lb: 160.4, ...said });
          await settled(ctx, made.today, (b) => b.weighIn?.kg === 72.76);
          await ctx.ui.goto('/fuel/body');
          const weight = card(ctx, 'Weight');
          await weight.getByText('Today · 160.4 lb').waitFor({ timeout: 15_000 });
          await weight.getByLabel('lb', { exact: true }).fill('161.9');
          await weight.getByRole('button', { name: 'Save', exact: true }).click();
          await weight.getByText('Saved 161.9 lb for today.').waitFor({ timeout: 15_000 });
          const w = (
            await poll(
              () => ctx.mcp.reads.getFuelDay({ day: made.today }),
              (d) => d.body?.weighIn?.lb === 161.9,
            )
          ).body?.weighIn;
          expect(
            w?.lb === 161.9 && w.context === said.context && w.note === said.note,
            'the new number, with the context and note it had',
            w,
          );
        } finally {
          await ctx.api.writes.clearFuelBody(rec);
        }
      },
    },
    {
      id: 'ui-body-activity',
      title:
        'Add, edit and delete an activity on the Body page; the list equals the server after a reload',
      entry: 'ui',
      proves: ['ui-body-activity'],
      async run(ctx) {
        await days(ctx);
        const prefix = `fuel-activity:${made.today}:`;
        const had = new Set(ctx.createdIds());
        // Today's rows, by their Edit buttons' names ("Edit Walk, 35 min"); the server's day, as counts.
        const listed = async () => {
          const edits = card(ctx, 'Movement').getByRole('button', { name: /^Edit / });
          const out: string[] = [];
          for (let k = 0; k < (await edits.count()); k++)
            out.push(((await edits.nth(k).getAttribute('aria-label')) ?? '').slice('Edit '.length));
          return out;
        };
        const server = async () => (await bodyOf(ctx, made.today)).activities;
        await ctx.ui.goto('/fuel/body');
        const move = card(ctx, 'Movement');
        await move.waitFor({ timeout: 15_000 });
        const add = move.getByRole('form', { name: 'Add activity' });
        await add.getByLabel('Kind').selectOption({ label: 'Walk' });
        await add.getByLabel('Minutes').fill('25');
        await add.getByRole('button', { name: 'Add', exact: true }).click();
        const mine = await poll(
          async () => ctx.createdIds().filter((id) => id.startsWith(prefix) && !had.has(id)),
          (ids) => ids.length === 1,
        );
        expect(mine.length === 1, 'the recorder has the new activity', ctx.createdIds());
        const id = mine[0]!.slice(prefix.length);
        const one = (b: DevBodyDay) => b.activities.find((a) => a.id === id);
        expect(
          (await settled(ctx, made.today, (b) => one(b)?.minutes === 25)).activities.some(
            (a) => a.id === id && a.minutes === 25,
          ),
          'the server has it',
          id,
        );
        await move.getByRole('button', { name: 'Edit Walk, 25 min' }).click();
        const edit = move.getByRole('form', { name: 'Edit activity' });
        await edit.getByLabel('Minutes').fill('35');
        await edit.getByRole('button', { name: 'Save changes' }).click();
        await settled(ctx, made.today, (b) => one(b)?.minutes === 35);
        await ctx.page.reload();
        await move.getByRole('button', { name: 'Edit Walk, 35 min' }).waitFor({ timeout: 15_000 });
        const after = await listed();
        const truth = await server();
        expect(
          after.includes('Walk, 35 min') &&
            after.length === truth.length &&
            truth.some((a) => a.id === id && a.minutes === 35),
          'after a reload the list equals the server’s day',
          { list: after, server: truth },
        );
        await ctx.shot('body-activity');
        await move.getByRole('button', { name: 'Delete Walk, 35 min' }).click();
        const gone = await settled(ctx, made.today, (b) => !one(b));
        expect(!one(gone), 'the delete reached the server', gone.activities);
        // Back from today's read before the absence counts: a list still Loading lists nothing.
        const dayRead = ctx.page.waitForResponse(
          (r) => r.url().endsWith('/api/getFuelDay') && r.status() === 200,
          { timeout: 20_000 },
        );
        await ctx.page.reload();
        await dayRead;
        await move.waitFor({ timeout: 15_000 });
        const settledText = await poll(
          async () => (await move.textContent()) ?? '',
          (t) => !t.includes('Loading…'),
        );
        expect(!settledText.includes('Loading…'), 'today’s list loaded', settledText);
        expect(
          !(await listed()).includes('Walk, 35 min'),
          'the deleted activity is gone after a reload',
          await listed(),
        );
      },
    },
    {
      id: 'ui-body-failed',
      title: 'A 503 on the summary shows the error with Retry, never empty charts; Retry loads it',
      entry: 'ui',
      proves: ['ui-body-failed'],
      async run(ctx) {
        const i = await ctx.intercept('getBodySummary', { status: 503 });
        try {
          await ctx.ui.goto('/fuel/body');
          await ctx.page.getByText(/Couldn.t load this/).waitFor({ timeout: 20_000 });
          expect(
            (await ctx.page.getByRole('heading', { name: 'Weight', exact: true }).count()) === 0 &&
              (await ctx.page.locator('main svg[role=img]').count()) === 0,
            'no cards or charts under a failed read',
            i.hits(),
          );
          await ctx.shot('body-failed');
        } finally {
          await i.release();
        }
        await ctx.page.getByRole('button', { name: 'Retry', exact: true }).click();
        await ctx.page
          .getByRole('heading', { name: 'Weight', exact: true })
          .waitFor({ timeout: 15_000 });
      },
    },
    noConsoleErrors,
  ],
};
