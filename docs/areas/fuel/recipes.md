# Fuel: dishes

A **saved dish** is a food made of other foods, with a batch size, so "1.5 servings" or "350 g" of it can be
logged. A **logged dish** is one entry that holds its ingredients, and one of them can be changed for that entry
without touching the saved dish. Built on `fuel-recipes` in 2026-12 (the maintainer's picks: one entry, not
several tied together; recipes and combos are one idea; the page for browsing and editing dishes comes later).
The rest of Fuel is [index.md](index.md).

The rules are pure functions in `packages/shared/src/fuel/dish.ts`, called by the one engine; the shapes are in
`dishTypes.ts`. Both stores run the same suite (`dishContract.ts`). Every food name and number in the tests and
below is invented.

## 1. A saved dish

A food with `components` (what the code also calls a combo): library foods with amounts, one level deep, at
most 20.

| Field           | Means                                                            | Absent or null           |
| --------------- | ---------------------------------------------------------------- | ------------------------ |
| `components`    | each food's amount **in the whole batch**                        | a plain food             |
| `batchServings` | how many servings the batch makes                                | 1, as every combo before |
| `cookedWeightG` | what the whole cooked batch weighs, so it can be logged in grams | grams are refused        |

Read back, a dish is resolved: its numbers are for **one serving** (the batch over its servings), a cooked
weight gives its serving size (1,200 g over 4 servings reads 300 g), and each component carries its food's
name.

**Nothing derived is stored.** The serving size, the component names and its components' allergen tags are
dropped when a dish is written, so a client can send back what it read. A different serving size sent beside a
cooked weight is not used, and a `note` warning says so. The batch fields are refused on a food with no
components, and go when its components go.

## 2. Logging one

Three shapes of one `log_food` item:

1. **A saved dish**: its `foodId` with an amount in servings, or in grams with a cooked weight. The server
   expands it into lines, so a usuals chip, quick add and an app from before dishes all log one with no change
   to what they send. Without a cooked weight, grams are refused with both ways out: log servings, or save the
   cooked weight. (A plain food with no serving size still counts as one serving, marked low.)
2. **A saved dish made differently this time**: the same item plus `ingredients` holding only what differs.

   ```json
   {
     "foodId": "<Demo bowl>",
     "amount": 1.5,
     "unit": "serving",
     "ingredients": [{ "foodId": "<Sample yogurt>", "amount": 20, "unit": "g" }]
   }
   ```

   The dish's amount scales the recipe first; then each listed ingredient replaces its line. **Its amount is what
   went into this portion**: 20 g here, not 20 g a batch and not 30 g. Amount 0 leaves it out, and a food the dish
   lacks is added. A food the dish lists twice can't be named this way: log it, then change the line by id.

3. **A one-off dish**: a `name` and the full `ingredients` list, no `foodId`. It is never matched to a saved dish
   by name.

An ingredient comes from a library food at an amount, or carries all four numbers itself. A saved dish can't be
an ingredient.

Claude says the amounts it used in its reply (the tool's text asks for it, and a write's answer lists the new
entry's ingredients), so a misread amount shows.

## 3. A logged dish

One `FoodEntry` with `ingredients`: each line has its own id, food, name, amount, numbers and allergen tags, for
the whole portion. An entry with no `ingredients` is a single food, as every older row is.

- **The entry's numbers are always its lines' sum**, unrounded (`sumLines`, the last step of every dish write).
  Totals, summaries, Home and the nudges read the entry and never the lines, so nothing counts twice.
- **It is a snapshot**: editing or deleting the saved dish or a food changes no logged dish.
- The eaten share sits on the entry, over the whole dish.
- It is one of the day's 100 entries and one of a call's 25 items. A day holds at most 200 ingredients.

## 4. Changing a logged dish

`updateFoodEntry`, for this entry only. In one patch the dish's amount applies first, then `set`, `remove`, `add`.

| Patch                | Does                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `amount`             | scales every line by new over old, so one-time changes stay                                               |
| `ingredients.set`    | one line by id: a new amount follows its library food (a free line, or a deleted food's, scales in ratio) |
| `ingredients.remove` | drops lines by id; an id already gone changes nothing                                                     |
| `ingredients.add`    | a new line; a food or name already there is refused, so a retry can't double it                           |
| `rescale: true`      | back to the saved recipe at the entry's amount, dropping one-time changes, with a note                    |

Refused in words: a macro on a dish (change an ingredient), no amount, the last ingredient's removal (delete the
entry), and another unit without `rescale`. Edits run inside the entry's compare-and-set on the row just read, so
two devices changing different lines both land.

## 5. Allergens

Each line keeps its food's tags. The dish's are their union plus any the saved dish has of its own. **One
ingredient whose allergens aren't published makes the dish's unknown** (`null`), and the "not published" warning
still shows beside any match. A dish gives at most one warning of each kind, naming the ingredients behind it.
Warnings never refuse ([index](index.md) §3).

A food's own tags are capped at 30; a union isn't. (Before this, an entry logged from a combo with over 30 tags
between its parts refused every later edit.)

## 6. MCP and the page

- **MCP**: no new tool. `get_fuel_day` gives a dish an `ingredientCount`, and the lines with `ingredients: true`;
  `get_day` gives the count only. A write's answer lists the lines of the entries it wrote.
- **`/fuel`**: a dish is one row with its ingredients under it. Its sheet (`DishSheet.tsx`) changes the dish's
  amount, the share eaten and each ingredient's amount, and removes an ingredient after asking once; it has no
  macro fields. Save sends only what changed and keeps the sheet open; a refusal shows its sentence and keeps
  the text.
- Only Claude can, for now: save or edit a dish, add an ingredient to a logged one, or put it back to its recipe.

## 7. Versions and rollback

- An app from before dishes shows a dish as one row with the right total. Its amount field scales the dish; a
  macro or a cleared amount is refused in words.
- **Rolling the API back loses detail one way.** Older code reads a dish with a batch size without dividing by
  its servings, and changes a logged dish's numbers without touching its lines. The rows keep their new fields.

## 8. Room for later

- **The dishes page** (browse, cook from, edit) is its own lane. Cooking steps can be added with no migration:
  keep them in a side row keyed by the dish's food id, since every log and search reads the whole library.
- An editor must refuse a stale copy, and a create under an existing name: `upsert_food` without an id updates the
  food of that name, by design for retries.

## 9. Rejected

- Several entries tied by a dish id, or a recipe record apart from the food: two records for one thing.
- A one-time amount in batch terms: not how it is said.
- Rounding lines, or storing the recipe's numbers beside the lines: the sum would drift.
- Lines in every day read: they grow each MCP answer.

## 10. Dev check

`scripts/src/devcheck/scenarios/fuel-recipes.ts`: everything above over MCP, an older app's calls over the API,
and the page at 440 and 390, light and dark.
