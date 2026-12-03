# Fuel: the body rows (check-in, weigh-ins, activities)

Fuel's second lane adds three body rows to the food day: the night check-in, one weigh-in a day, and
non-Flux activities. The Home card's night state asks for the check-in. Claude logs all three over MCP. The
rules live in the shared engine, beside the food rules (`index.md`). The Body page, with its weight, movement
and pattern charts, is the next PR.

**Nothing personal is tracked.** The doc, tests and fixtures use synthetic, patterned numbers (weights in the
70s, round values). Tool descriptions name no body fact. They point at `get_nutrition_profile`, and its
`activityNote` says what movement the user is cleared for. That note is profile data, read at run time.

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
- **Weigh-in.** `kg` runs 20–400 and is rounded to one decimal; the caller converts pounds. Optional fields
  are `measuredAt`, `context` (up to 80 characters) and `note`. A null input clears the day.
- **Trend.** An exponential moving average, α 0.1 a day, adjusted for gaps:
  `trend += (1 − 0.9^Δd)(kg − trend)`. It is seeded at the window's first weigh-in.
- **Rate.** The least-squares slope of the raw weigh-ins over the last 21 days, ×7 for kg a week. It is null
  with fewer than 4 weigh-ins. One function serves the write's answer, `listWeights` and (next PR) the Body
  page.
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

## 3. The night card (`app/src/modules/fuel/`)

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

## 4. MCP (`lambdas/src/mcp/bodyTools.ts`)

`BODY_TOOLS` is a separate array beside `FUEL_TOOLS`:

- `log_checkin`
- `log_weight` (`kg: null` clears; marked destructive, since it replaces or clears the day's weigh-in)
- `list_weights` (at most 92 days)
- `log_activity`
- `update_activity`
- `delete_activity`

Every write answers the fuel day (totals, target, remaining, status) with its `body` block. The descriptions
are static, and each one says the same things:

- the pointer to the profile and its activity note;
- "cal";
- the app day;
- kg to one decimal, with pounds converted first;
- "on an error, read the day before retrying".

## 5. Wiring (pending fuel-core's review)

This lane is stacked on `fuel-core`, and it adds only new files until that branch's review settles. Until
then, three things stand in for the final wiring:

- the body engine (`BodyEngine` over a `BodyStore` port, with `MemoryBodyStore`) runs on its own;
- the app and the Lambda import it from the temporary subpath `@aperture/shared/fuel-body`;
- the MCP tools cast their method names.

The wiring:

- `FuelEngine` composes `body` and delegates the 7 methods;
- `FuelStore` and the DynamoDB store learn the three row kinds;
- `api.ts`, `rpc.ts` and `argSpecs` take the methods;
- the stub's day-set includes the body days;
- `contractTests` runs `bodyContract` on both clients;
- `tools.ts` spreads `BODY_TOOLS`, and `get_day` gains `body`;
- the Home card's night state mounts the form and the ask, keyed by the day (`key={day}`), so a rollover
  never carries a failed tap's Retry or the draft onto the next day;
- the dev check's ledger learns the body kinds;
- `docs/index.md`, `docs/arch/TECH.md` and `docs/areas/mcp/index.md` get their entries;
- the subpath folds into `fuel/index.ts`.

## 6. Tests

- `packages/shared/src/fuel/body.test.ts`: the pure rules, the trend, the rate and the series.
- `bodyEngine.test.ts`: runs the `bodyContract` suite on the memory store. The same suite runs on both
  clients once wired.
- `app/src/modules/fuel/*.test.tsx`: taps, order, clear, failure and Retry, keyboard, and the partial ask.
- `lambdas/src/mcp/bodyTools.test.ts`: each tool, its refusals and its descriptions.
