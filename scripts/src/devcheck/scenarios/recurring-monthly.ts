// Monthly recurrence (docs/areas/tasks/recurring.md D9): a "Monthly on day N" series spawns on day N, or on the
// month's last day when the month is shorter. Made the way the user does it (the Recurring tab's form, MCP's
// create_series) and through the API; each is ledgered from its create response and the teardown deletes it
// with its occurrences by that id. Titles use `devcheck-monthly <nonce>`.
//
// getDay refuses a future day, so the future is seen two ways: the form's "Next:" line and the row's next day
// (checked against this file's own calendar, never the shared engine), and API series anchored in the past
// with getDay on past days — the latest 30-day month's 29th and 30th, the latest February's last two days, the
// latest 19th and 20th. Those reads leave occurrences on up to six past days until the teardown deletes them,
// as recurring.ts's time-sweep leaves yesterday's. No series here is timed, so no calendar event is written.
//
// Every "today" is the app's day — todayKey(dayStartHour), not the calendar's — recomputed per step from the
// day start `smoke` reads (a run can cross it). Reads are eventual, so a check of a fresh write asks again
// (`settled`) before it fails. Only `smoke` and the teardown run on every full run; the rest is slow-tier (slowPaths).
import type { DevSeries, DevTask } from '../api';
import { laDay, noConsoleErrors, type Ctx, type Scenario } from '../scenario';

const name = (ctx: Ctx, what: string) => `devcheck-monthly ${ctx.nonce} ${what}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

// This file's own calendar (never packages/shared, which it checks): a Date with day 0 is the previous
// month's last day, the same in any process zone at noon.
const monthLen = (y: number, m: number) => new Date(y, m, 0, 12).getDate(); // m is 1–12
const keyOf = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const ym = (key: string) => [Number(key.slice(0, 4)), Number(key.slice(5, 7))] as const;
const prevMonth = (y: number, m: number) =>
  m === 1 ? ([y - 1, 12] as const) : ([y, m - 1] as const);
const nextMonth = (y: number, m: number) =>
  m === 12 ? ([y + 1, 1] as const) : ([y, m + 1] as const);
const shiftDays = (key: string, n: number) => {
  const d = new Date(`${key}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
// The month's due day for a monthly day N: N, or the month's last day when it is shorter.
const dueIn = (y: number, m: number, day: number) => keyOf(y, m, Math.min(day, monthLen(y, m)));
// The next `count` due days on or after `from`.
function nextDue(from: string, day: number, count: number): string[] {
  const out: string[] = [];
  for (let [y, m] = ym(from); out.length < count; [y, m] = nextMonth(y, m)) {
    const d = dueIn(y, m, day);
    if (d >= from) out.push(d);
  }
  return out;
}
// "Dec 20", and the year when it isn't `today`'s (taskMath.ts seriesSummary).
const short = (key: string) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${Number(key.slice(8, 10))}`;
const shortYear = (key: string, today: string) =>
  key.slice(0, 4) === today.slice(0, 4) ? short(key) : `${short(key)}, ${key.slice(0, 4)}`;
const previewOf = (from: string, day: number) =>
  `Next: ${nextDue(from, day, 3).map(short).join(', ')}` +
  (day >= 29 ? ' · Shorter months use their last day.' : '');
const ruleText = (day: number) =>
  day === 31 ? 'Monthly on the last day' : `Monthly on day ${day}`;

// The latest past days the Lambda probes read, all strictly before the app's today.
function probeDays(today: string) {
  // the latest 20th that is past: this month's, else last month's
  const [ty, tm] = ym(today);
  const [y, m] = keyOf(ty, tm, 20) < today ? [ty, tm] : prevMonth(ty, tm);
  // the latest 30-day month whose 30th is past
  let [y30, m30] = ym(today);
  while (monthLen(y30, m30) !== 30 || keyOf(y30, m30, 30) >= today)
    [y30, m30] = prevMonth(y30, m30);
  // the latest February whose last day is past
  let [yf, mf] = ym(today);
  while (mf !== 2 || keyOf(yf, 2, monthLen(yf, 2)) >= today) [yf, mf] = prevMonth(yf, mf);
  return {
    d29: keyOf(y30, m30, 29),
    d30: keyOf(y30, m30, 30),
    febBefore: keyOf(yf, 2, monthLen(yf, 2) - 1),
    febLast: keyOf(yf, 2, monthLen(yf, 2)),
    d19: keyOf(y, m, 19),
    d20: keyOf(y, m, 20),
  };
}

// Steps share what earlier ones made; a deferred step never sets its own, so the teardown filters.
let dayStartHour = 4;
let appToday: string;
const appDay = () => laDay(new Date(Date.now() - dayStartHour * 3_600_000));
let smokeSeries: DevSeries | undefined;
let day20: DevSeries | undefined; // the form's day-20 series
let day31: DevSeries | undefined; // the form's day-31 series
let todays: DevSeries | undefined; // the form's series left on its default day — due today
let viaMcp: DevSeries | undefined;
let api31: DevSeries | undefined; // the API's day-31 series, anchored before the probe days
let api20: DevSeries | undefined; // the API's day-20 series, due the next day
let apiUntil: DevSeries | undefined; // day 19, ended the day before the probed 19th
let apiAnchor: DevSeries | undefined; // day 19, anchored the day after the probed 19th

const lastCreated = (ctx: Ctx, what: string): string => {
  const id = ctx.createdIds().at(-1);
  if (!id) throw new Error(`${what}: the create response never reached the ledger`);
  return id;
};
// Ask `read` again, up to 10 × 500 ms, until `ok`; the last answer either way.
async function settled<T>(read: () => Promise<T>, ok: (x: T) => boolean): Promise<T> {
  let got = await read();
  for (let i = 0; i < 9 && !ok(got); i++) {
    await new Promise((r) => setTimeout(r, 500));
    got = await read();
  }
  return got;
}
async function seriesOnServer(ctx: Ctx, id: string): Promise<DevSeries> {
  const find = async () => (await ctx.api.reads.listSeries()).find((x) => x.id === id);
  const s = await settled(find, (x) => !!x);
  if (!s) throw new Error(`series ${id} is not on the server`);
  return s;
}
const sameRule = (s: DevSeries | undefined, day: number) =>
  s?.rule.kind === 'monthly' && s.rule.day === day && Object.keys(s.rule).length === 2;
const occurrencesOf = async (ctx: Ctx, seriesId: string) =>
  (await ctx.api.reads.listTasks()).filter((t) => t.seriesId === seriesId);

async function openMonthly(ctx: Ctx) {
  await ctx.ui.goto('/tasks?lens=recurring');
  await ctx.page.getByRole('button', { name: 'New recurring task' }).click();
  await ctx.page.getByLabel('Repeats').selectOption({ label: 'Monthly (pick a day)' });
  await daySelect(ctx).waitFor({ timeout: 15_000 });
}
const daySelect = (ctx: Ctx) => ctx.page.getByLabel('Day of month');
const nextLine = (ctx: Ctx) => ctx.page.getByText(/^(Next:|No occurrence)/);
async function expectLine(ctx: Ctx, want: string) {
  const got = (await nextLine(ctx).textContent())?.trim();
  if (got !== want)
    throw new Error(`the preview reads ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
// The form, Monthly on `day`, titled and saved; the ledger gets the id from the upsertSeries response.
async function addMonthly(ctx: Ctx, title: string, day: number | null): Promise<DevSeries> {
  await openMonthly(ctx);
  if (day !== null)
    await daySelect(ctx).selectOption({ label: day === 31 ? '31 (last day)' : String(day) });
  await ctx.page.getByLabel('Title').fill(title);
  await ctx.page.getByRole('button', { name: 'Add series' }).click();
  await ctx.page.getByText(title, { exact: true }).waitFor({ timeout: 15_000 });
  return seriesOnServer(ctx, lastCreated(ctx, title));
}
// The Recurring tab's row line for a series titled `title`.
async function rowLine(ctx: Ctx, title: string, want: string) {
  await ctx.ui.goto('/tasks?lens=recurring');
  const card = ctx.page
    .getByText(title, { exact: true })
    .locator('xpath=ancestor::*[contains(@class,"rounded-2xl")][1]');
  await card.waitFor({ timeout: 15_000 });
  const text = (await card.textContent()) ?? '';
  if (!text.includes(want))
    throw new Error(`the row reads ${JSON.stringify(text)}, want ${JSON.stringify(want)}`);
}

export const recurringMonthly: Scenario = {
  id: 'recurring-monthly',
  title:
    'Monthly recurrence: day N each month, the last day of a shorter month, via the form, MCP and the API',
  tiers: ['full'],
  order: 245,
  slowPaths: [
    'packages/shared/src/recurrence.ts',
    'packages/shared/src/dates.ts',
    'app/src/modules/tasks/RecurringSection.tsx',
    'app/src/modules/tasks/taskMath.ts',
    'lambdas/src/mcp/seriesTools.ts',
    'scripts/src/devcheck/scenarios/recurring-monthly.ts',
  ],
  rows: [
    {
      id: 'api-smoke',
      entry: 'api',
      kind: 'nominal',
      what: 'A monthly day-20 series saves and listSeries reads its rule back as sent',
    },
    {
      id: 'form-first-open',
      entry: 'ui',
      kind: 'edge',
      what: 'Monthly picked: the Day of month select shows today’s day before any pick, at 16px or more, no overflow at 440 or 390',
    },
    {
      id: 'form-day-20',
      entry: 'ui',
      kind: 'nominal',
      what: 'Monthly on day 20: the Next line names the next three 20ths; saved, the row reads “Monthly on day 20 · next …”, after a reload too',
    },
    {
      id: 'form-day-31',
      entry: 'ui',
      kind: 'edge',
      what: '“31 (last day)”: the Next line names each month’s last day with the short-month hint; the row reads “Monthly on the last day”',
    },
    {
      id: 'form-cancel',
      entry: 'ui',
      kind: 'edge',
      what: 'Cancel writes nothing; reopening keeps Monthly and the day, with an empty title',
    },
    {
      id: 'today-once',
      entry: 'ui',
      kind: 'edge',
      what: 'A series on today’s day shows one occurrence on Today, still one after a reload; its editor reads “Recurs · Monthly …”',
    },
    {
      id: 'mcp-create',
      entry: 'mcp',
      kind: 'nominal',
      what: 'create_series {monthly, day 20} → the rule and today’s anchor; list_series lists it; its Recurring row names its next 20th',
    },
    {
      id: 'mcp-refused',
      entry: 'mcp',
      kind: 'edge',
      what: 'create_series with no day, 0, 32, 1.5 or "20" → a param error naming rule.day each time; nothing written',
    },
    {
      id: 'lambda-30th',
      entry: 'api',
      kind: 'edge',
      what: 'A day-31 series on a past 30-day month: getDay of the 29th spawns nothing, the 30th (twice) exactly one',
    },
    {
      id: 'lambda-feb',
      entry: 'api',
      kind: 'edge',
      what: 'The same series in the latest February: nothing the day before its last day, one on its last day',
    },
    {
      id: 'lambda-20th',
      entry: 'api',
      kind: 'nominal',
      what: 'A day-20 series due next day: nothing on the 19th, one on the 20th due the 21st; neither series has a copy on the other’s days',
    },
    {
      id: 'leap-feb',
      entry: 'api',
      kind: 'edge',
      what: 'Day 29, 30 or 31 in a leap February lands on the 29th, in a common one on the 28th',
      offDev: {
        file: 'packages/shared/src/recurrence.test.ts',
        test: 'monthly day 29 and 30 in February: the last day, leap or not',
        why: 'same path as lambda-feb (proven on dev): day 29 in a leap February is a plain day match, and 30 or 31 take the tomorrow-is-the-1st branch lambda-feb runs; the leap year changes only which day that is, which the test pins for 2027 and 2028',
      },
    },
    {
      id: 'until',
      entry: 'api',
      kind: 'edge',
      what: 'A monthly series spawns nothing after its until, nor before its anchor: a day-19 series ending the 18th, and one starting the 20th, have no copy on the 19th',
    },
    {
      id: 'unknown-kind',
      entry: 'api',
      kind: 'edge',
      what: 'A stored day outside 1–31, or a kind this build doesn’t know, is never due and never breaks the day’s load',
      offDev: {
        file: 'packages/shared/src/recurrence.test.ts',
        test: 'a stored monthly day that is not 1 to 31 is never due; an unknown kind is never due',
        why: 'every write path refuses such a rule (bff-shapes proves the 400 on dev), so dev cannot hold one',
      },
    },
    {
      id: 'ownership',
      entry: 'mcp',
      kind: 'edge',
      what: 'Another user lists none of the user’s monthly series',
      offDev: {
        file: 'lambdas/src/mcp/seriesTools.test.ts',
        test: 'a monthly rule is stored as sent and listed back; another user lists none of it',
        why: 'dev has one test user per lane; the partition key keeps another user’s series unreadable, which the test proves with two users on one table',
      },
    },
    {
      id: 'form-refused',
      entry: 'ui',
      kind: 'edge',
      what: 'A refused monthly save says so inline and keeps the title, kind and day',
      offDev: {
        file: 'app/src/modules/tasks/RecurringSection.test.tsx',
        test: 'cancel keeps the monthly pick; a refused monthly save keeps the draft',
        why: 'the form offers only days 1–31, so dev never refuses its save; the test injects the refusal',
      },
    },
  ],
  steps: [
    {
      id: 'smoke',
      entry: 'api',
      proves: ['api-smoke'],
      title: 'Read the app’s day boundary; a monthly day-20 series saves and reads back',
      async run(ctx) {
        ({ dayStartHour } = await ctx.api.reads.getSettings());
        appToday = appDay();
        ctx.log(
          `app today ${appToday} (calendar ${ctx.dates.today}, day starts ${dayStartHour}:00)`,
        );
        smokeSeries = await ctx.api.writes.createSeries(
          { title: name(ctx, 'smoke'), rule: { kind: 'monthly', day: 20 } },
          appToday,
        );
        const read = await seriesOnServer(ctx, smokeSeries.id);
        if (!sameRule(read, 20))
          throw new Error(`the rule read back as ${JSON.stringify(read.rule)}`);
      },
    },
    {
      id: 'form-first-open',
      entry: 'ui',
      cost: 'slow',
      proves: ['form-first-open'],
      title:
        'Monthly picked: today’s day in the select before any pick; 16px; no overflow at 440 or 390',
      async run(ctx) {
        appToday = appDay();
        await openMonthly(ctx);
        const today = Number(appToday.slice(8, 10));
        const value = await daySelect(ctx).inputValue();
        if (value !== String(today))
          throw new Error(`the day select starts at ${value}, want ${today}`);
        await expectLine(ctx, previewOf(appToday, today));
        const px = await ctx.page.evaluate<number>(
          `(() => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.startsWith('Day of month')); return parseFloat(getComputedStyle(l.querySelector('select')).fontSize); })()`,
        );
        if (!(px >= 16))
          throw new Error(`the Day of month select is ${px}px (under 16px zooms iOS on focus)`);
        const overflow = () =>
          ctx.page.evaluate<boolean>('document.documentElement.scrollWidth > window.innerWidth');
        if (await overflow()) throw new Error('the form overflows at 440');
        await ctx.shot('monthly-form-440');
        await ctx.page.setViewportSize({ width: 390, height: 844 });
        try {
          if (await overflow()) throw new Error('the form overflows at 390');
          await ctx.shot('monthly-form-390');
        } finally {
          await ctx.page.setViewportSize({ width: 440, height: 956 });
        }
        await ctx.page.getByRole('button', { name: 'Cancel' }).click();
      },
    },
    {
      id: 'form-day-20',
      entry: 'ui',
      cost: 'slow',
      proves: ['form-day-20'],
      title:
        'Monthly on day 20: the Next line, saved, the row, the server; the row again after a reload',
      async run(ctx) {
        appToday = appDay();
        const title = name(ctx, 'day20');
        await openMonthly(ctx);
        await daySelect(ctx).selectOption({ label: '20' });
        await expectLine(ctx, previewOf(appToday, 20));
        await ctx.page.getByRole('button', { name: 'Cancel' }).click();
        day20 = await addMonthly(ctx, title, 20);
        if (!sameRule(day20, 20) || day20.anchorDate !== appToday)
          throw new Error(`the server holds ${JSON.stringify(day20)}`);
        const want = `Monthly on day 20 · next ${shortYear(nextDue(appToday, 20, 1)[0]!, appToday)}`;
        await rowLine(ctx, title, want);
        await ctx.page.reload();
        await rowLine(ctx, title, want);
        await ctx.shot('monthly-row-day20');
      },
    },
    {
      id: 'form-day-31',
      entry: 'ui',
      cost: 'slow',
      proves: ['form-day-31'],
      title:
        '“31 (last day)”: the Next line with the hint; saved; the row reads “Monthly on the last day”',
      async run(ctx) {
        appToday = appDay();
        const title = name(ctx, 'day31');
        await openMonthly(ctx);
        await daySelect(ctx).selectOption({ label: '31 (last day)' });
        await expectLine(ctx, previewOf(appToday, 31));
        await ctx.shot('monthly-form-day31');
        await ctx.page.getByRole('button', { name: 'Cancel' }).click();
        day31 = await addMonthly(ctx, title, 31);
        if (!sameRule(day31, 31))
          throw new Error(`the server holds ${JSON.stringify(day31?.rule)}`);
        await rowLine(
          ctx,
          title,
          `Monthly on the last day · next ${shortYear(nextDue(appToday, 31, 1)[0]!, appToday)}`,
        );
      },
    },
    {
      id: 'form-cancel',
      entry: 'ui',
      cost: 'slow',
      proves: ['form-cancel'],
      title: 'Cancel writes nothing; reopening keeps Monthly and day 15 with an empty title',
      async run(ctx) {
        const before = (await ctx.api.reads.listSeries()).length;
        await openMonthly(ctx);
        await daySelect(ctx).selectOption({ label: '15' });
        await ctx.page.getByLabel('Title').fill(name(ctx, 'cancelled'));
        await ctx.page.getByRole('button', { name: 'Cancel' }).click();
        await ctx.page.getByRole('button', { name: 'New recurring task' }).click();
        const kind = await ctx.page.getByLabel('Repeats').inputValue();
        const day = await daySelect(ctx).inputValue();
        const title = await ctx.page.getByLabel('Title').inputValue();
        if (kind !== 'monthly' || day !== '15' || title !== '')
          throw new Error(`reopened as ${JSON.stringify({ kind, day, title })}`);
        await ctx.page.getByRole('button', { name: 'Cancel' }).click();
        if ((await ctx.api.reads.listSeries()).length !== before)
          throw new Error('Cancel wrote a series');
      },
    },
    {
      id: 'today-once',
      entry: 'ui',
      cost: 'slow',
      proves: ['today-once'],
      title:
        'A series on today’s day: one occurrence on Today, one after a reload; the editor names the rule',
      async run(ctx) {
        appToday = appDay();
        const title = name(ctx, 'today');
        const day = Number(appToday.slice(8, 10));
        // the form left on its default day: a fresh page, so not the 15 form-cancel kept
        await ctx.page.reload();
        todays = await addMonthly(ctx, title, null);
        if (!sameRule(todays, day))
          throw new Error(`the default day saved as ${JSON.stringify(todays.rule)}`);
        const row = ctx.page.getByRole('button', { name: title, exact: true });
        for (const pass of ['first', 'reload']) {
          await ctx.ui.goto('/tasks');
          await ctx.page.getByLabel('Search tasks').fill(title);
          await ctx.ui.settle();
          await row.first().waitFor({ timeout: 15_000 });
          if ((await row.count()) !== 1)
            throw new Error(`${pass}: ${await row.count()} rows on Today`);
        }
        const occ = await occurrencesOf(ctx, todays.id);
        if (occ.length !== 1 || occ[0]!.seriesDay !== appToday)
          throw new Error(`occurrences: ${JSON.stringify(occ)}`);
        await row.click();
        await ctx.ui.expectText(`Recurs · ${ruleText(day)}`);
        await ctx.shot('monthly-editor');
        await ctx.page.keyboard.press('Escape');
        await ctx.page.getByLabel('Search tasks').fill('');
      },
    },
    {
      id: 'mcp-create',
      entry: 'mcp',
      cost: 'slow',
      proves: ['mcp-create'],
      title:
        'create_series {monthly, day 20} → rule and anchor; list_series; the Recurring row names its next day',
      async run(ctx) {
        appToday = appDay();
        const title = name(ctx, 'mcp');
        viaMcp = await ctx.mcp.writes.createSeries({ title, rule: { kind: 'monthly', day: 20 } });
        if (!sameRule(viaMcp, 20) || viaMcp.anchorDate !== appToday)
          throw new Error(`create_series returned ${JSON.stringify(viaMcp)}`);
        if (!(await ctx.mcp.reads.listSeries()).some((s) => s.id === viaMcp!.id && sameRule(s, 20)))
          throw new Error('list_series does not list it with its rule');
        await rowLine(
          ctx,
          title,
          `Monthly on day 20 · next ${shortYear(nextDue(appToday, 20, 1)[0]!, appToday)}`,
        );
      },
    },
    {
      id: 'mcp-refused',
      entry: 'mcp',
      cost: 'slow',
      proves: ['mcp-refused'],
      title:
        'create_series with no day, 0, 32, 1.5 or "20" → param errors naming rule.day; nothing written',
      async run(ctx) {
        const before = (await ctx.api.reads.listSeries()).length;
        for (const day of [undefined, 0, 32, 1.5, '20']) {
          const err = await ctx.mcp.writes
            .createSeries({
              title: name(ctx, `bad ${String(day)}`),
              rule: { kind: 'monthly', day: day as number },
            })
            .then(
              () => null,
              (e: unknown) => (e instanceof Error ? e.message : String(e)),
            );
          if (!err || !/-32602/.test(err) || !/rule\.day/.test(err))
            throw new Error(
              `day ${String(day)}: expected a param error naming rule.day, got ${err ?? 'a series'}`,
            );
        }
        if ((await ctx.api.reads.listSeries()).length !== before)
          throw new Error('a refused create_series wrote a series');
      },
    },
    {
      id: 'lambda-days',
      entry: 'api',
      cost: 'slow',
      proves: ['lambda-30th', 'lambda-feb', 'lambda-20th', 'until'],
      title:
        'Past days on the Lambda: day 31 on a 30-day month’s 30th and February’s last day; day 20 on the 20th, due the 21st; day 19 outside its anchor and until',
      async run(ctx) {
        appToday = appDay();
        // getDay spawns every active series due that day, not only this run's: a leftover series (a run whose
        // teardown failed) would get copies on these past days that no teardown names. Refuse to read with one.
        const ours = [smokeSeries, day20, day31, todays, viaMcp].map((s) => s?.id);
        const strays = (await ctx.api.reads.listSeries()).filter(
          (s) => s.active && !ours.includes(s.id),
        );
        if (strays.length)
          throw new Error(
            `the test user has active series this run didn't make (${strays.map((s) => s.title).join(', ')}): delete them before the past-day reads`,
          );
        const p = probeDays(appToday);
        const earliest = [p.d29, p.febBefore, p.d19].sort()[0]!;
        api31 = await ctx.api.writes.createSeries(
          { title: name(ctx, 'api31'), rule: { kind: 'monthly', day: 31 } },
          shiftDays(earliest, -1),
        );
        api20 = await ctx.api.writes.createSeries(
          { title: name(ctx, 'api20'), rule: { kind: 'monthly', day: 20 }, dueOffsetDays: 1 },
          shiftDays(earliest, -1),
        );
        apiUntil = await ctx.api.writes.createSeries(
          {
            title: name(ctx, 'until'),
            rule: { kind: 'monthly', day: 19 },
            until: shiftDays(p.d19, -1),
          },
          shiftDays(earliest, -1),
        );
        apiAnchor = await ctx.api.writes.createSeries(
          { title: name(ctx, 'anchor'), rule: { kind: 'monthly', day: 19 } },
          shiftDays(p.d19, 1),
        );
        ctx.log(`probe days ${JSON.stringify(p)} (app today ${appToday})`);
        // Chronological, each negative day before its positive one; the 30th twice (a reload spawns no second).
        const reads = [p.d29, p.d30, p.d30, p.febBefore, p.febLast, p.d19, p.d20].sort();
        for (const day of reads) await ctx.api.reads.getDay(day);
        // Assert the seriesDay sets and due days, never a status: a later past day's sweep may move an earlier
        // copy. Only past days count: a page still open may load today and spawn today's copy, which is not a
        // probe. Reads are eventual, so ask again until they settle (one listTasks a pass).
        const want31 = [p.d30, p.febLast].sort();
        const of = (ts: DevTask[], id: string) =>
          ts.filter((t) => t.seriesId === id && (t.seriesDay ?? '') < appToday);
        const days = (ts: DevTask[], id: string) =>
          of(ts, id)
            .map((t) => t.seriesDay ?? '')
            .sort();
        const tasks = await settled(
          () => ctx.api.reads.listTasks(),
          (ts) =>
            JSON.stringify(days(ts, api31!.id)) === JSON.stringify(want31) &&
            of(ts, api20!.id).length === 1,
        );
        const got31 = days(tasks, api31.id);
        const got20 = of(tasks, api20.id);
        if (JSON.stringify(got31) !== JSON.stringify(want31))
          throw new Error(
            `day 31 spawned on ${JSON.stringify(got31)}, want ${JSON.stringify(want31)}`,
          );
        if (
          got20.length !== 1 ||
          got20[0]!.seriesDay !== p.d20 ||
          got20[0]!.dueDay !== shiftDays(p.d20, 1)
        )
          throw new Error(
            `day 20 spawned ${JSON.stringify(got20)}, want one on ${p.d20} due the next day`,
          );
        for (const s of [apiUntil, apiAnchor])
          if (of(tasks, s.id).length)
            throw new Error(`${s.title} spawned ${JSON.stringify(days(tasks, s.id))}, want none`);
      },
    },
    {
      id: 'teardown',
      entry: 'api',
      title: 'Delete this run’s series with their occurrences (by recorded id)',
      async run(ctx) {
        const mine = [
          smokeSeries,
          day20,
          day31,
          todays,
          viaMcp,
          api31,
          api20,
          apiUntil,
          apiAnchor,
        ].filter((s): s is DevSeries => !!s);
        for (const s of mine) await ctx.api.writes.deleteSeries(s.id);
        const left = (
          await settled(
            () => ctx.api.reads.listTasks(),
            (ts) => !ts.some((t) => mine.some((s) => s.id === t.seriesId)),
          )
        ).filter((t) => mine.some((s) => s.id === t.seriesId));
        if (left.length) throw new Error(`${left.length} occurrences left after deleteSeries`);
        const listed = (
          await settled(
            () => ctx.api.reads.listSeries(),
            (ss) => !ss.some((x) => mine.some((m) => m.id === x.id)),
          )
        ).filter((s) => mine.some((m) => m.id === s.id));
        if (listed.length)
          throw new Error(`${listed.length} series still listed after deleteSeries`);
      },
    },
    noConsoleErrors,
  ],
};
