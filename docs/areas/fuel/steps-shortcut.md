# The steps Shortcut

An iPhone Shortcut reads HealthKit's step total and posts it to Aperture, so `/fuel` and the Home card show the
day's steps against the target. The route and its rules are in [Fuel](index.md) → _Steps_. Settings › Fuel
shows this recipe with the URL and header filled in.

## Once

1. Settings › Fuel → **Health token** → name it (e.g. iPhone) → **Make health token** → Copy. The token is
   shown once. It only posts steps: it can't read anything, and a capture token or the app session can't
   post steps.
2. Shortcuts → **+** → name it **Aperture steps**:
   1. _Find Health Samples_: Steps, Start Date **is today** → _Calculate Statistics_: Sum.
   2. _Get Contents of URL_ `https://<app>/api/steps`, Method **POST**, header `x-aperture-authorization` =
      `Bearer aph_…`, Request Body **JSON**: `date` = Current Date formatted `yyyy-MM-dd`, `steps` = the sum,
      as a Number.
   3. The same two steps again for **yesterday**, so a day's final count lands on the next run. Shortcuts has
      no "is yesterday" (its Start Date filters are is today, is on, is between, is in the last): use
      _Adjust Date_ (Current Date, subtract 1 day), then Start Date **is between** the start of yesterday and
      the start of today, and that adjusted date formatted `yyyy-MM-dd` for `date`.
   4. Optional: _Get Dictionary Value_ `text` → _Show Notification_, to see the answer while setting it up.
3. Once, check the sum against the Health app's Steps total for a past day. Summing raw samples may count
   iPhone and Watch steps twice (the Health app de-duplicates; whether Shortcuts' Sum does is undocumented);
   if it reads high, set _Find Health Samples_ to **Group by Day**, and compare again.
4. Automation → **+** → **Time of Day** at 12:00, 16:00, 20:00 and 23:30, and another on **Charger** (is
   connected) → _Run Shortcut_ **Aperture steps**. **Run Immediately** on, **Notify When Run** off.

## What it answers

Every answer is JSON with a `text` (`STEPS_TEXT` in `packages/shared/src/fuel/types.ts`):

| Status | When                                                                                         |
| ------ | -------------------------------------------------------------------------------------------- |
| 200    | saved: "Steps for <date>: <count>." (the stored count)                                       |
| 401    | no token, or not a live health token: make a new one                                         |
| 405    | not a POST                                                                                   |
| 413    | a body over 1 KB                                                                             |
| 422    | the body isn't `{date, steps}`, the date is out of range, or the URL isn't the steps address |
| 409    | busy (two posts at once); nothing was saved, and the next run catches up                     |
| 429    | 200 posts from this token today; nothing was saved                                           |
| 500    | an error; nothing to do but let the next run try                                             |

- A lower count never replaces a higher one, so running often, late or twice is safe. To lower a day's count
  (a wrong post), set it on `/fuel` or with Claude (`set_food_day {steps}`).
- A run while the phone is locked can fail to read Health: harmless, the next unlocked run posts the total.
- Steps walked between midnight and the app's day start land on the calendar day HealthKit counted.
- Revoke the token in Settings › Fuel; the Shortcut then gets 401 until it has a new one.
