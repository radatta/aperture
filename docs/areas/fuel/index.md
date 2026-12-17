# Fuel: food, targets and steps

`/fuel` logs what was eaten and sets each day against the targets live on it: calories, protein, fat and carbs,
plus steps. Claude logs over MCP and the app logs by quick add, a usuals chip or an entry's sheet. Settings ›
Fuel holds the targets versions, the food rules (allergen tags and notes), the importer and the steps
Shortcut's health token. It was built on `fuel-core` in 2026-12. Phase 1 is this doc; the night check-in,
weigh-ins and activities are [body.md](body.md), and history charts a later lane (_Room for later_).

**Energy is "cal" in every label, never "kcal". Amounts are stored metric (g, ml).** A food day is the app day:
`dayKeyInZone` with the `dayStartHour` setting, so an entry at 01:30 lands on the day before.

**Nothing personal is tracked.** The user's profile, targets and food history reach prod only at run time,
through the importer, on the user's say. Tests and fixtures use synthetic foods and the synthetic allergen
tags of `packages/shared/src/fuel/fixtures.ts`. Tool descriptions name no allergen, body fact or food: they
point at `get_nutrition_profile`.

## 1. Shape

- **One engine.** `FuelEngine` (`packages/shared/src/fuel/engine.ts`) holds every rule over a `FuelStore` port:
  `MemoryFuelStore` in the stub, `lambdas/src/ddb/fuelStore.ts` in the Lambda. Both clients run the same
  contract suite (`packages/shared/src/fuel/contract.ts`). Every write answers
  `{view, created[], warnings[]}`: the day after the write, the ids it made, and anything worth saying.
- **One calculation module** (`calc.ts`), used by the engine, MCP, the page and the Home card. Nothing stores
  a total.
  - Day totals sum each live entry's eaten values: the snapshot × `fractionEaten`. Cal is rounded whole,
    macros to one decimal.
  - The targets live on a day are the last version with `effectiveFrom` ≤ the day, ties to the later id. A
    new version carries unset fields from the one live at its date; the first needs all four macros.
    A version may also carry `fluxDaysPerWeek`, the Body page's Flux goal ([body](body.md) §6 for its range; a
    row from before it reads null, §7).
    It may carry `calFloor`, the **calorie minimum**: the least a day should end on, a whole number no higher than
    the version's own `cal` (checked on the merged numbers: a lower target with a carried minimum above it is
    refused, never clamped). Null or 0 is none, and what a row from before it reads.
  - Status is by calories against that day's target: `hit` at ≥ 97%, `close` at ≥ 85%, else `under`. No
    target: no status. A finished day (before the app day) under its minimum is `below` ("Below minimum") instead,
    whatever its share; today never is, since it isn't over. Partial comes first: a day under 1,000 cal with no
    answer stays partial, and once answered as a light day it is judged by the minimum (the maintainer, 2026-12-16).
  - A day is **partial** when its flag is true, or the flag is unset and it has under 1,000 cal. An
    explicit false beats the automatic rule.
  - Remaining per macro is negative when over ("+X over"). The split is by 4, 9 and 4 cal a gram.
  - The 7- and 30-day stats skip partial days: average cal and protein, days hit, close, under and below, and the
    streak of hit-or-close days (an under or a below day breaks it). For today the window ends yesterday.
- **Entries snapshot their food.** An entry keeps its own macros (the full portion) and the food's allergen
  tags at log time, so editing or deleting a food never rewrites history. A combo is up to 12 components,
  one level deep; its macros are derived on read.
- **The day view** (`getFuelDay`) is one call: entries, totals, target, status, partial
  `{flag, auto, effective}`, remaining, split, note, steps `{count, target, updatedAt}`, and stats when asked.
  On today it also carries `lastFluxDay` and `daysSinceFlux`, from one bounded Flux range read (the last 60
  days). `listFuelDays` gives per-day summaries without entries, at most 92 days.
- **Limits** (`FUEL_LIMITS`): 25 items per log call, 100 live entries a day, 1,000 foods, 200 rows per import
  call, steps 0–200,000, an entry's amount up to 100,000 and its scaled macros up to 20,000 each.
- **Checked input.** Every enum field (unit, meal, source, loggedBy, kind, servingUnit) is refused outside its
  values, since a model can send any string. `eatenAt` is epoch ms after 2000 and not past tomorrow, which
  refuses seconds before they file a food on a 1970 day.
- **Duplicates warn.** A log item whose id is new to the day, matching a live entry's name, amount and cal
  from the last 2 minutes, warns `duplicate`. A retry that re-sends its ids (the app mints them once per
  parse or chip tap) lands on the same rows instead.
- **Edits.** An amount change on a library entry rescales its macros unless the same edit sets a macro. A
  free-text entry (no food) has nothing to rescale from: its amount words follow the new amount, its macros
  stay the user's. A food that a live combo lists can't be deleted until it's out of the combo.

## 2. Storage

The user's partition, no GSI:

| Sort key                           | Row                                  |
| ---------------------------------- | ------------------------------------ |
| `fuel#d#<day>#e#<id>`              | a food entry                         |
| `fuel#d#<day>#m`                   | the day's partial flag, note, hunger |
| `fuel#d#<day>#s`                   | the day's steps                      |
| `fuel#d#<day>#w`                   | the day's weigh-in ([body](body.md)) |
| `fuel#d#<day>#c`                   | the day's check-in ([body](body.md)) |
| `fuel#d#<day>#a#<id>`              | an activity ([body](body.md))        |
| `fuel#food#<id>`                   | a food or combo                      |
| `fuel#target#<effectiveFrom>#<id>` | one targets version                  |
| `fuel#profile`                     | the nutrition profile (food rules)   |

- One prefix Query on `fuel#d#<day>#` returns everything a day view needs, food and body rows alike (the store
  parses both from it); a range is a BETWEEN Query. The food and body readers each skip the other's suffixes.
- Entries, foods and targets versions are soft-deleted (`deletedAt`). The meta, steps and profile rows are
  singletons that are never deleted: clearing one overwrites it with its empty value, and reads, lists and
  export treat an empty row as none ([TECH §2](../../arch/TECH.md)). Clearing steps on a day without a count
  writes nothing.
- App-made entries carry client-minted ULIDs, written put-if-absent (as Flux sets are). Imported rows carry
  deterministic ids (_Importer_).
- Once a request writes, every later read in it is strongly consistent, so a compare-and-set retry and the
  view it answers see the write.

## 3. Food rules and allergens: warn, never refuse

The profile holds free lowercase allergen tags, allergen notes and diet notes (Settings › Fuel › Food rules, or
`set_nutrition_profile`). Tags are folded before matching: lowercase, non-alphanumerics to `_`, one trailing
`s` dropped.

- `logFood`, `upsertFood` and the importer **warn** when a food's tags (or a log item's own) meet the
  profile's, and still write. The entry records what was eaten: a refusal loses a true log and teaches the
  caller to retry without tags.
- A food with `allergens: null` (not published) gives its own "not published" warning. A new food saved without
  `allergens` is `null`; `[]` means the source says there are none, so only a caller can say it.
- A combo's allergens are its components' plus any tags of its own, derived on read like its macros. One
  unpublished component makes the combo `null`, and its warnings name both the match and the unpublished part.
- A log item's own tags become the entry's snapshot; they never hide a match its library food has.
- **Foods missing allergens** (Settings › Fuel): every library food with `allergens: null`, usuals first, 50 at a
  time (`searchFoods {needsAllergens}`; combos are left out, theirs are their parts'). "None" saves `[]` in one tap,
  "Add tags" takes typed ones. Both go through `setFoodAllergens(id, tags, was)`, which re-reads the row and changes that
  one field, so an edit made elsewhere meanwhile survives. It also sends what the row showed: a food whose
  tags were set elsewhere since is left alone, and the row shows those tags and says so. A fixed row stays where it is with what it saved and a
  Change button, so the next food's None never moves under the finger; it is gone the next time Settings opens. Not
  over MCP, where `upsert_food` sets tags.
- The import check lists the file's distinct tags and which ones match the profile, so a vocabulary mismatch
  shows before anything is written.

## 4. parse_food

Deterministic, shared (`parse.ts`), and writes nothing. The in-app quick add calls the same method.

- Splits on commas, semicolons, new lines, plus signs, " & ", "and", "with" and "plus" — except where a run
  of up to 4 pieces, separators included, is exactly a library food's name ("rice, cooked"), which stays one
  item. Past 25 items the rest are named in a note, never dropped silently. Each item takes an optional share eaten
  (half, quarter, third, `n/m`, `n%`), "usual" (the food's default amount), a quantity and unit, then a name.
  A fraction right before a unit is an amount ("1/2 cup"), not a share; a leading fraction word that is part
  of a food's name ("a quarter …") stays in the name. A mixed number ("1 1/2 cups") reads whole.
- Units: g, kg, ml, l, oz, lb, cup, tbsp, tsp, fl oz, serving, piece, or a bare count, by the NIST factors
  (`units.ts`).
- Matching against the library: the exact normalised name is `high`; all the words inside one food's name is
  `medium`; several candidates is `low`, with `candidates[]`; none is `unknown` with null macros, which the
  caller supplies.
- A mass against a volume serving (or the reverse) scales 1:1, is marked low, and says so in `assumptions`.
- The quick add shows the assumption on a low item, and a "Did you mean" select when it has several
  candidates; picking another with no amount words takes that food's own default. An unknown food blocks with an inline error, keeps the
  text and offers macro fields: the numbers typed there are for what was eaten, so a share in the text ("half a …")
  stays in the amount words and scales nothing.

## 5. MCP

Fourteen tools (`lambdas/src/mcp/fuelTools.ts`): `get_fuel_day`, `list_fuel_days`, `parse_food`, `log_food`,
`update_food_entry`, `delete_food_entry`, `set_food_day`, `search_foods`, `list_usuals`, `upsert_food`,
`get_targets`, `set_targets`, `get_nutrition_profile`, `set_nutrition_profile`. `get_day` gains a `fuel`
block.

- The descriptions are static text: call `get_nutrition_profile` first, energy is "cal", amounts are metric,
  the app day rolls over at the day start, and on an error read the day before retrying.
- `log_food` and `upsert_food` also carry the logging rules: look for a saved food first and log it by `foodId`;
  homemade food is one item per ingredient in one call, never one combined item; a dish made often is saved as its
  ingredients, then a combo of them; allergens are sent, or left out when unknown (a new food then stores
  `null`, an update keeps its saved tags; a sent `null` would erase them); and the reply says what was estimated.
- Entry tools take `(day, id)`: the key needs the day, and the caller has it from the view. There is no day
  move: delete and log again.
- The `aperture-dev` ledger hook covers task tools only, so no Claude session calls a Fuel write on
  `aperture-dev`. Only the dev check's own MCP client does, as the dev test user.

## 6. Steps

An iPhone Shortcut posts HealthKit's day total to `POST /api/steps` with a **health token**
(`aph_`, a second scope beside capture's: [tasks/capture](../tasks/capture.md) → _Scoped tokens_). The recipe
is [steps-shortcut.md](steps-shortcut.md).

- Body `{date, steps}`. `steps` may be a number or a numeric string; a fraction rounds and thousands separators
  drop. `date` is a day key from today − 7 to
  today + 1 in the user's zone.
- The answer ladder is 405 → 413 → 401 → 422 → 429 → 200 (409 when the token's counter is busy, 500 on an error), never 404 (CloudFront would turn a 404 into the
  app's page). Every answer is JSON with a `text` the Shortcut can show (`STEPS_TEXT`). The log line carries
  the outcome only, never the date, count, header or token.
- Stored as the higher of what was there and what came, by compare-and-set with backoff; four lost tries answer
  409 busy, with nothing saved. A late, repeated or
  out-of-order post never lowers a day; a lower post answers 200 with the stored count.
- 200 posts per token a UTC day (`reserveUse`, capture's counter).
- `set_food_day {steps}` and the page's Steps field set the count exactly, or clear it (the API rounds a
  fraction, as the route does; the page asks for a whole number): the manual entry
  and the downward correction.
- HealthKit counts by calendar day, and the app day starts at the day start. Steps walked between midnight
  and the day start land on the calendar day. Accepted.

## 7. Nudges

Three push kinds of the poller's one nudge source (`lambdas/src/push/nudges.ts`; Fuel's decider is `fuelNudges.ts`,
the rules `packages/shared/src/fuel/nudges.ts`), each with a toggle (on by default) and a time in Settings ›
Notifications:

| Kind          | In Settings | Default time | Goes when                                                                      | Toggle             | Time                   |
| ------------- | ----------- | ------------ | ------------------------------------------------------------------------------ | ------------------ | ---------------------- |
| `fuelWeighIn` | Weigh in    | 08:00        | the last weigh-in is 3 days back or more: every day until the next one         | `nudgeFuelWeighIn` | `nudgeFuelWeighInTime` |
| `fuelLog`     | Log food    | 19:00        | nothing was eaten or logged in the 5 hours before                              | `nudgeFuelLog`     | `nudgeFuelLogTime`     |
| `fuelProtein` | Food left   | 20:30        | the day is 100 cal or more under its minimum, or 30 g or more short on protein | `nudgeFuelProtein` | `nudgeFuelProteinTime` |

- **Food left** is one notification for both gaps (it replaced the protein nudge and keeps its stored names). It
  says what is left to the minimum and the protein target, then one to three usuals that would cover it, or come nearest
  (`suggest.ts`: the first 40 usuals at their usual amounts; least left open, then fewer foods, then the least over).
  It never names a food whose tags meet the profile's, nor, with any allergen or allergen note in the profile, one whose
  allergens are unknown. Over 160 characters it picks again from fewer foods. It goes whatever Log food did, and on
  a day with nothing logged; only a day the user flagged partial keeps it quiet. With no minimum set, only protein counts.
- **Weigh in** has no last day, unlike Home's line, which stops after two weeks ([body](body.md) §4). Someone who never
  weighed in is never nudged. The text has no weight in it: a lock screen shows it.
- **Log food's look-back** follows its time, 5 real hours, and never reaches past the day start. Settings names it.
- Log food and Food left need a live target on the day: without one, Fuel isn't in use.
- **The times** are "HH:MM" in the settings; a missing or unreadable one is its default (`nudgeTimes.ts`). Any minute
  is valid, Settings offers half hours, and the BFF refuses anything else by name. A time moved before today's has
  passed goes at the new time, or tomorrow if that is past too; one moved after starts tomorrow (`fuelTimeArms` stamps
  the arm time). So a move never sends a kind twice in a day; switching it off and on again starts it afresh.
- Never caught up, sent once a day, and gated by the toggle and its arm stamp. Log food and Food left open `/fuel`, Weigh in `/fuel/body`.
- Only inside the user's nudge hours (8am–9pm by default), the one rule every nudge but the rituals shares:
  [reminders §2b](../tasks/reminders.md#2b-nudges-fuel-log-flux). A time outside them doesn't go that day, never moved or late.
- The first tick at or after the fire time decides, and records the verdict (sent or skipped) in the dedup
  row, so a change later in the window can't fire it late and a target set mid-window can't either.
- Reads: a toggle off, a time outside the window or a nudge already decided reads nothing. The deciding tick reads
  the targets, then the day; Food left then the library and the profile, only when it goes; Weigh in the last 14 days'
  weigh-ins, then 92 days at a time until it finds one.
- **Known limit:** a last weigh-in more than two years back reads as never weighed in, so it isn't nudged.
- Each kind is decided by itself: a throw is logged as `nudge_error` with `family: fuel` (outcome only) and costs that kind
  alone this tick. That line is log-only: no alarm watches it, so a lasting fault shows as nudges that stop.

## 8. Importer

Settings › Fuel › Import takes a file or pasted text, in the app on the user's device. The shared parser
(`import.ts`) detects the input and validates it. **Check** is a dry run per chunk: new, updated and unchanged
foods, days, entries and targets, skipped rows with their reasons, and the allergen tag check. **Import** then
sends the chunks to `importFuel`; a chunk that fails says where it stopped, and importing again is safe.

- Inputs: a seed export (`days`, `usuals`, settings, an optional profile; weights are counted and skipped);
  a food library array, bare or under `foods`; or a markdown file whose first `json` fenced block is one.
- **A field over its limit skips its own row**, never the file: the check lists "row 2 (name): as_of is over 64
  characters". So do a macro out of range and a bad tag; a bad profile field is left out alone, the rest of the
  profile comes in. A calorie target under the minimum already set is the one refusal of a whole file, in the check.
- Library rows: `chain` or `brand_or_chain` becomes the brand, `item` the name. A row missing a macro is
  skipped with its row number. Confidence reads by its leading word. A missing serving unit reads as g and is
  counted in the check.
- **Leaves the user's edits alone, except the profile's.** A food the user deleted is counted `deletedEarlier`, never recreated. A column
  the file lacks (allergens, serving, notes, source) is left as it is on a food already there. So are known
  allergens the file calls unknown (`null`), counted `keptAllergens`; a list it carries replaces them. A
  day's partial flag and note are written only while the day has none. The profile sends only the fields the
  file carries, and those overwrite any later edit to the same field. A usual with a default amount keeps its basis and serving (the default is counted in them) and
  the check says so. The usual flags never move.
- **One read per chunk.** The library and profile are read once per chunk and kept current in memory, and days
  are written without composing a view, so a 200-row chunk stays well inside the BFF's timeout.
- **Idempotent.** Foods dedupe on the normalised name plus brand. An entry's id is a hash of its day, name,
  amount, cal and its occurrence within the day; a targets id derives from its start date. A second run of
  the same file creates nothing.
- Imported entries have no time, `loggedBy: import`, and the file's order.
- There is no CLI or MCP importer: a CLI needs a prod credential the container lacks, and a model re-typing
  numbers risks transcription errors.

## 9. UI

- **`/fuel`** (`?day=` for a past day): the nutrition label (heavy rules, the cal number large, a row and thin
  meter per macro, the split), the quick add, the usuals chips, the entries table (tap a row for its sheet:
  amount, share eaten, macros, delete), and the day's partial flag, note and steps. ← and →, the arrow keys
  (outside a field) and **Today** move the day. The sheet's Save keeps it open.
- **Usuals chips:** a tap logs the food at its default amount; a long press opens the amount sheet first
  (`-webkit-touch-callout: none` stops iOS's callout). The logged row's sheet is the path with no gesture.
- **Home:** a Fuel card in day and night modes (cal and protein against target, steps, days since Flux, a link
  to `/fuel`), and one line in morning mode, which is at its card cap; under it, while a weigh-in is due, a
  second line links to the Body page ([body](body.md) §5).
- **Settings › Fuel:** targets versions (add, remove; a version may set Flux days a week and the calorie minimum,
  where 0 turns it off), food rules, the foods missing allergens, the importer, the health token and the Shortcut recipe. Like every Settings section it starts closed; its header shows
  today's calorie target, or "No targets" (or what went wrong). Fuel is not a dock tab.
- Every field is 16px or more. A failed read shows the load error, never an empty day.

## 10. Dev check

`scripts/src/devcheck/scenarios/fuel.ts`: MCP logging on a past day (totals, remaining, the allergen
warning, every read agreeing with the API), the synthetic seed imported twice, the steps route's refusals
and its never-lower rule, the calorie minimum through every entry, and the page, Home and Settings (the allergens
list and an import with a skipped row included) in the browser. `fuel-nudges-fire.ts` sends Food left and Weigh in from
dev's real schedule, on branches that touch the food nudges. `fuel.ts`'s header says how each Fuel
ledger kind is recorded and cleaned.

## 11. Room for later

- More Shortcut posts on sibling routes of the health token (the check-in, weigh-ins and activities are built:
  [body](body.md)).
- History charts: `listFuelDays` is their data; `/fuel` takes child routes.
- Siri quick-log: a token route calling the same parse and log methods.
- Bank-charge prompts: `transactionId` on the entry and `place` on the food are stored now.
- A model parse (Haiku-class) behind `parseFood` for the quick add's unknown or low items. Not built: MCP
  callers are already a model.

## 12. Rejected

- A dock tab: it shifts the Simulator's hard-coded tab points, and the user picked no tab.
- Stored day totals: a counter races concurrent logs; a day is one cheap Query.
- A GSI: every access is a prefix or range in the user's partition.
- Refusing an allergen match: loses a true log.
- Latest-wins steps: a retried or out-of-order post would lower the day.
- The place token for steps: one per user, and it opens the errand read.
- A nutrition database or a chart library: the dependency rule.
- Reading every Flux set for "days since Flux": unbounded.
