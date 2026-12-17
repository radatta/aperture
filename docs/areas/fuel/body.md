# Fuel: the body rows (check-in, weigh-ins, activities)

Fuel's second lane adds three body rows to the food day: the night check-in, one weigh-in a day, and
non-Flux activities. The Home card's night state asks for the check-in. Claude logs all three over MCP. The
rules live in the shared engine, beside the food rules (`index.md`). The Body page (§5) reads one summary of
weight, movement, the neck and what moves together.

**Nothing personal is tracked.** The doc, tests and fixtures use synthetic, patterned numbers (weights in the
70s of kg or 150 to 170 lb: round values, and a few picked because the old rounding broke them). Tool
descriptions name no body fact. They point at `get_nutrition_profile`, and its `activityNote` says what movement the user is cleared for. That note is profile data, read at run time.

## 1. Rows

Each row sits in the food day's collection, so one day read returns food and body together.

| Sort key              | Row      | Rule                                                                     |
| --------------------- | -------- | ------------------------------------------------------------------------ |
| `fuel#d#<day>#c`      | check-in | one per day; a per-field patch; a row left empty stays, all null         |
| `fuel#d#<day>#w`      | weigh-in | one per day; a second write replaces the first; a clear sets `deletedAt` |
| `fuel#d#<day>#a#<id>` | activity | ULID rows, put-if-absent on the id, soft delete, at most 20 a day        |

- **The day.** A body row's day is the app day (`dayStartHour`). A write may name any date up to the user's
  **calendar** date, so a weigh-in at 01:30 can go on the new date while the app day is still yesterday's. A
  write without a day lands on today's app day. An activity with `startedAt` takes that moment's app day.
- **Never hard-deleted** (`docs/arch/TECH.md` §2). An emptied check-in is kept all null and a cleared weigh-in
  keeps its row with `deletedAt`; the view, the series and the export read both as none. A new weigh-in on a
  cleared day revives the row and replaces nothing.
- **The view.** `getFuelDay` gains `body: {weighIn, checkin, activities}`. Activities are live only, sorted by
  `startedAt`, then by creation time. An older view without `body` reads as empty (`bodyOf`).
- **Writes** answer `{view, created[], warnings[]}`, like the food writes. `setWeighIn` also answers
  `replaced` and the weight series over 92 days to today. Each MCP dispatch builds a new backend, and a second
  dispatch would read eventually, so the series comes from the write's own request.

## 2. Rules (`packages/shared/src/fuel/body.ts`)

- **Check-in.** Fields:
  - `sleepHours`: 0–16 in half hours.
  - `sleepQuality`, `energy` and `mood`: 1–5.
  - `neckPain`: 0–10.
  - `stomach`: `ok` or `off`.
  - `note`: up to 500 characters.
  - Patching: undefined keeps a field and null clears it. A patch equal to the row writes nothing. An unknown
    key is refused by name.
- **Weigh-in.** Stored, and sent over the API, as `kg`: 20–400, rounded to two decimals (older rows
  hold one, and stay valid). The user sees and types lb to one decimal, 45–880, on the page and over MCP:
  `lbToKg`, `kgToLb` and `weightSeriesLb` (`body.ts`) convert at those two edges and nowhere else. Two decimals
  of kg are what make a typed lb read back the same; one decimal breaks about half of them. Optional fields
  are `measuredAt`, `context` (up to 80 characters) and `note`. A null input clears the day.
  A second write on a day that has one keeps whichever of the three it leaves out, so an Update on the page keeps a
  `context` and `note` logged over MCP; an empty string (null for `measuredAt`) clears one. A cleared day's next
  weigh-in starts with none of them.
- **Trend.** An exponential moving average, α 0.1 a day, adjusted for gaps:
  `trend += (1 − 0.9^Δd)(kg − trend)`. It is seeded at the window's first weigh-in, and kept to two decimals so
  a lone weigh-in and its trend agree in lb.
- **Rate.** The least-squares slope of the raw weigh-ins over the last 21 days, ×7 for kg a week (shown in
  lb; "steady" when that rounds to 0.0). It is null with fewer than 4 weigh-ins. One function serves the write's
  answer, `listWeights` and the Body page.
- **Activity.**
  - `kind` is one of `walk`, `light_gym`, `sport` or `other`. A Flux session is refused with a pointer to
    Flux, which is joined on read.
  - `minutes` is a whole number, 1–600.
  - Optional: `intensity` (`easy` or `moderate`), `steps`, `neckOk`, `startedAt` and `note`. `startedAt` must
    fall on the row's day: that moment's app day or its calendar date. `loggedBy` (`app`, `mcp` or
    `import`) is checked on weigh-ins and activities.
  - A server-minted repeat warns `duplicate`, naming the earlier id. A repeat is the same kind and minutes on
    the same day, within 120 s. It is still written.
  - A non-empty profile `activityNote` comes back as an `activity_note` warning.
  - A second delete changes nothing. An update after a delete is refused.
  - The 20-a-day cap is read once, outside the put's CAS, so two writes racing at 19 can both land.
    Accepted: one person's log, and nothing treats the cap as an invariant.
- **Writes** use CAS on `updatedAt` with 4 tries, as the food rows do. After a write, reads in the same
  request are strong.

## 3. The summary (`bodySummary.ts`, `bodyPatterns.ts`)

`getBodySummary({days, to})` serves the Body page and `body_summary`: `days` is 7–92 (default 92), ending
`to` (default today; the Body page leaves it out, so the server's day ends the range). It reads the body rows
and the food days for the range, and the Flux sets for the range and the day before it (§7). Flux is joined,
never copied, and a deleted set drops out of every number. The reads are not one snapshot; nothing is stored
from the join, so the next read is whole.

- **Weight:** the same `weightSeries` as `listWeights`. **`weighInDue`:** the last weigh-in is 3–13 days back;
  quiet at 14 or with none, so someone who never started is never nagged. The phone's Weigh in nudge counts the same 3
  days but has no last day ([Fuel §7](index.md#7-nudges)).
- **Weeks** (Monday start, as Flux): Flux days (an app day with a live set), Flux minutes from set durations,
  activity minutes by kind, and the average steps over the days with a count. Days outside the range don't
  count.
- **Neck:** per angle exercise, the day's mean of its Flux metric (`setMetric`) and the catalogue's target.
  Count kinds are left out, as Flux History does.
- **Check-ins:** the days with an answer; averages skip a null; stomach-off days counted.
- **Flux:** the last day in the range, days since, the days in `to`'s week, and the goal live on `to` (§6; null:
  no "of M", and the page reads 0 the same way).
- **Patterns,** two pairs, each two groups and their means, never a cause:
  - energy on days at 85% of the cal target or more against days under it (a partial day is in neither);
  - neck pain on days with Flux that day or the day before against days without.
  - Each shows at 14 paired days with 4 in each group. Under that it answers `have` and `need`.

## 4. The night card (`app/src/modules/fuel/`)

- **`CheckinForm`:**
  - Sleep chips, plus Other with a half-hour stepper.
  - Sleep quality, energy, neck pain (0–10, full width) and stomach. Mood and the note sit behind More.
  - Untouched at mount: nothing is chosen and nothing is written. A check-in already complete at mount
    collapses to one summary line with Edit.
  - Each tap is one patch, sent one at a time in tap order. The form renders its own draft. A failed write
    keeps the tap, marks the field "Not saved" and offers Retry. A later tap on that field supersedes the
    failure.
- **`ScaleRow`:** one WAI-ARIA radio group per scale.
  - Keyboard: one tab stop; the arrows, Home and End move and check; Space and Enter check and never clear.
  - Pointer: a tap on the checked option clears it.
  - Targets are at least 44 px high and 24 px wide.
- **`PartialAsk`:** "Under 1,000 cal — did you log everything?". Yes sets `partial` false; No sets it true.
  - It shows on today's card only when the flag is unset, the day is under the partial line, and the time is
    past the night nudge (`RITUAL_TIMES.ritualNight`).
  - `showPartialAsk` in `nightRules.ts` decides this.
- **`StatusPill`:** the status labels, kept once in `nightRules.ts` (`STATUS_LABEL`).

## 5. The Body page (`app/src/pages/Fuel/`)

`/fuel/body`, in the Fuel chunk, under the Today and Body tabs (`FuelTabs`). One summary read of 92 days
ending today, plus today's body block for the forms. `BodyView` renders both; a failed summary read shows
the error with Retry, never empty charts.

- **Weight:** latest, trend and rate; weigh-ins and the trend on `DayChart`; all in lb; an lb field (16 px, decimal
  keypad, "160,5" and "160.5" both read), Today or Yesterday; a past day through the Recent list's Update; Clear.
  The page checks the lb bounds itself, since the server's refusal speaks in kg. A refusal shows inline and
  keeps the text. Clear puts focus on the Recent heading, or on the lb field when it cleared the last row (Recent renders only with rows).
- **Neck:** "Flux · N of M days this week" (no "of" without a goal), days since the last session, a link to
  Flux; a chip per angle exercise with 3 or more days, its chart against the target, neck pain as a strip on
  the same axis.
- **Movement:** this week and the last 8 with thin bars; today's activities with Edit and Delete (focus goes
  back to the list); the add form under the profile's activity note. An add sends a client ULID, kept for a
  retry of the same draft and dropped when the draft changes. The list says Loading until today's read lands.
- **Check-in:** the night card's form (disabled until today's row is read), and sleep and energy over 30
  days on `DayChart`.
- **What moves together:** each pair's text, or "Not enough data yet (n of 14 days)".
- **Home, morning:** under the Fuel line, "Fuel · weigh-in due" links here while `weighInDue` would be true
  (§3). Its own read, `listWeights` over 14 days, waits for the day read and runs in morning mode only, so it
  adds one call to a morning cold load and never to its first burst.
- **Settings › Fuel:** a targets version's "Flux days a week" (§6's range, checked inline); a blank field
  carries the live goal over, as steps does, so clearing it is `set_targets` with null.
- **`DayChart`** (`app/src/components/DayChart/`): hand-drawn SVG, x by date (never by index), at its
  measured size (`app/src/lib/useMeasuredSize.ts`); dots, an optional line and target hairline, an optional
  strip of daily cells with a 2 px gap; empty and one-point states.

## 6. MCP (`lambdas/src/mcp/bodyTools.ts`)

`BODY_TOOLS` is a separate array beside `FUEL_TOOLS`:

- `log_checkin`
- `log_weight` (exactly one of `lb` or `kg`; null clears; a left-out `context`, `note` or `measuredAt` is kept; marked destructive, since it replaces or clears the day's weigh-in)
- `list_weights` (at most 92 days)
- `log_activity`
- `update_activity`
- `delete_activity`
- `body_summary` (read-only): the §3 summary as the engine returns it but for its weight in lb, 7 to 92 days ending `to`; its
  description says the patterns show what moved together, never a cause

`get_targets` and `set_targets` (`fuelTools.ts`) carry `fluxDaysPerWeek`, the neck card's goal: a whole number
from 0 to `FUEL_LIMITS.fluxGoalMax` (7); null clears it.

Every answer with a body weight gives it in lb, and only in lb (`lb`, `trendLb`, `ratePerWeekLb`): the writes,
`list_weights`, `body_summary`, and the `body` block of `get_fuel_day` and `get_day` (`fuelDayOut`).

Every write answers the fuel day (totals, target, remaining, status) with its `body` block. The descriptions
are static, and each one says the same things:

- the pointer to the profile and its activity note;
- "cal";
- the app day;
- for weights, lb: talk to the user in pounds;
- "on an error, read the day before retrying".

## 7. Wiring

The body rows are part of Fuel, not a module beside it:

- `FuelEngine` composes a `BodyEngine` (over the `BodyStore` port, which `FuelStore` extends) and delegates
  the 7 methods; the two share the store, the clock and the strong-read flag, and every Fuel day view carries
  `body`;
- the DynamoDB store keeps the three row kinds under the day's prefix: `fuel#d#<day>#w` (the weigh-in),
  `#c` (the check-in) and `#a#<id>` (an activity); the food reads skip them, and the reverse;
- `api.ts`, `rpc.ts` and `argSpecs` take the methods; the check-in patch passes unknown keys through, so the
  engine names the field on both clients alike;
- `contractTests` runs `bodyContract` on both clients, and the export carries `weighIns`, `bodyActivities`
  and `bodyCheckins`;
- `tools.ts` spreads `BODY_TOOLS`, and `get_fuel_day` and `get_day` carry `body`;
- the Home card's night state mounts the form and the ask, keyed by the day (`key={day}`), so a rollover
  never carries a failed tap's Retry or the draft onto the next day;
- the dev check's ledger knows the body kinds;
- the summary's reads: `range`, the store's `rangeWithBody`, one Query over the day prefix from `from` to `to`
  parsed for the food days and the body rows both (as `dayWithBody` is for one day), with the targets read once
  for the days' status and the goal; a `weighIns` read of the prompt's two weeks only when the range doesn't
  cover them (`to` before today, or under 14 days); and `fluxSets`, the store's bounded Flux read (the day
  before `from` to `to`, one Query, never the whole prefix). Every read returns tombstones and the summary drops
  them;
- the goal on `NutritionTargets`: `fluxDaysPerWeek`, normalised to null for a row written before it (the
  engine's `withGoal`), compared in "is this a new version" like the macros, so a goal-only change is a version;
  `argSpecs` and `set_targets` take it. A rollback is lossy one way: code from before the field reads a row that
  has it, but a version it writes leaves the field out, so after a roll forward that version reads null and the
  goal is cleared from then on;
- the Body page: `useBody` (queries and mutations under the `fuel` query-key prefix; a check-in tap marks
  the summary stale without refetching; a weigh-in puts its answer's series, read in its own request, into the
  summary, since a refetch in a new request reads eventually; an activity write refetches it once), the
  hook-driven `BodyPage` around `BodyView` mounted with `key={today}` (`useFuelToday` re-reads the minute clock)
  so a rollover resets its forms and reads the new day, the `fuel/body`
  route (a second lazy page over the Fuel chunk), and `FuelTabs` on the Today page; its query keys are
  `fuelBodySummary(to)` and `fuelWeights(from, to)`, under the `fuel` prefix, so any Fuel write marks them;
- Flux's `Sparkline` imports `useMeasuredSize` from `app/src/lib/` and drops its own copy.

## 8. Tests

- `packages/shared/src/fuel/body.test.ts`: the pure rules, the trend, the rate and the series, and every
  tenth of an lb in the bounds surviving the trip through stored kg.
- `bodySummary.test.ts` and `bodyPatterns.test.ts`: weeks, neck, stats, the prompt and the pattern gates.
- `app/src/pages/Fuel/Body.test.tsx`: each card against `BodyView`'s read and write interfaces.
- `app/src/components/DayChart/DayChart.test.tsx`: the scale maths and the drawing.
- `bodyEngine.test.ts`: runs the `bodyContract` suite on the memory store; `contractTests.ts` runs the same
  suite on both clients (the stub and the Lambda through `handleRpc`).
- `lambdas/src/ddb/fuelStore.test.ts`: the body keys beside the food keys, one Query per day view and per
  export, the weights range's bounds, and each compare-and-set.
- `app/src/modules/fuel/*.test.tsx`: taps, order, clear, failure and Retry, keyboard, and the partial ask.
- `lambdas/src/mcp/bodyTools.test.ts`: each tool, its refusals and its descriptions, and `body_summary` equal
  to the engine's summary but for lb, and under 100,000 characters at 92 days (T44); `logTools.test.ts`: `get_day`'s body
  block from the one Fuel day read.
- `app/src/pages/Home/Home.test.tsx` and `failedReads.test.tsx`: the night card's pill, the ask, the
  check-in's single patch, the cache keeping its food half, focus after Edit and after the ask, and no form
  over a failed read.
- `packages/shared/src/fuel/contract.ts`: the Flux goal on both clients (set, carried, a goal-only version,
  refusals, null clears, the summary's `flux.goal`); `engine.test.ts`: an old targets row reads it as null.
- `lambdas/src/ddb/fuelStore.test.ts` also bounds the summary's two Queries; `bodyEngine.test.ts`: the
  prompt window read only when the range misses it; `fuelTools.test.ts` the goal through `set_targets` and
  `get_targets`; `engine.test.ts`: the goal live on `to`.
- `app/src/pages/Home/Home.test.tsx`: the morning weigh-in line (due at 4 and 13 days, quiet at 2, 14 and none;
  its read waits for the day read); `Settings/FuelSection.test.tsx`: the goal field; `failedReads.test.tsx`:
  a failed summary read on `/fuel/body`; `Body.test.tsx`: the route, a weigh-in landing in the summary, the
  tabs; `app/src/data/hooks/useFuel.test.tsx`: the app day moving on the minute tick.
- The dev check: `scripts/src/devcheck/scenarios/fuel-body.ts` drives the night card, the API and MCP on dev,
  and the Body page: the summary over a seeded window (a deleted Flux set left out), `body_summary` equal to it but for lb,
  a weight typed in lb read back through the API (kg) and MCP (lb), what an edit keeps of a weigh-in logged over MCP, the goal through MCP, the page untouched at 440 and 390 in both themes, a weigh-in, an activity's add, edit
  and delete, its neck chart against Flux History's, the tabs, the morning line and a failed read.
  `fuel-body-ios.ts` taps the weight field on the Simulator: no zoom on focus, above the keyboard.
  Its ledger kinds: an activity (`fuel-activity:<day>:<id>`, from `created`, or before the call when the
  client sends the id) and a day's check-in and weigh-in (`fuel-body:<run>:<day>`, recorded before the first
  write and emptied at cleanup) — [DEV-CHECK](../../ops/DEV-CHECK.md).
