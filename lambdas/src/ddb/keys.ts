// Single-table key layout (TECH §2.4). One partition per user; type-prefixed range keys so a
// begins_with Query pulls exactly one entity kind. Nothing here talks to DynamoDB — pure string math,
// so it's trivially testable and shared by the in-memory and the real DocClient alike.
//
// The one partition that is NOT a user's: `placetoken#<sha256hex> / placetoken`, the Shortcut token's
// lookup row (places.md). The Shortcut route holds only the token, so the row has to be findable by its
// hash before any userId is known — it carries the userId instead. Never read by a user's queries
// (they all start `u#`), never exported.
//
// Likewise `stoken#<sha256hex> / stoken`: a scoped device token's lookup row (capture.md → Token) — found by
// hash alone, it names the user and the token's id; the token itself lives in the user's partition
// (`stoken#<id>`), which is the authority.
//
// The third: `push`, the reminder poller's (reminders.md). `user#<uid>` lists who has a device to ping
// (written on the first subscribe, removed with the last unsubscribe — the poller runs per user without a
// fixed user id), `series#<uid>` is when that user's repeating tasks are next made (seriesTick.ts; written by the
// BFF for anyone with a series, devices or none), and `health` is the poller's heartbeat. Derived, never
// client-set, never exported.
//
// The fourth: `catalog#leetcode`, the full LeetCode catalog (catalog/store.ts) — stage-wide public metadata, no
// user's data: `meta` (the live slot and the import's state), `classes` (every class given), `stage` and
// `stagepart#NN` (an upload under way) and two slots of the packed catalog's chunks, `slot#a#00…` / `slot#b#00…`.
// Written by the BFF's import RPC and the import job, never exported.

export const pk = (userId: string) => `u#${userId}`;
export const placeTokenPk = (hash: string) => `placetoken#${hash}`;
export const PLACE_TOKEN_SK = 'placetoken';
export const scopedTokenPk = (hash: string) => `stoken#${hash}`;
export const SCOPED_TOKEN_SK = 'stoken';
export const PUSH_PK = 'push';
export const pushSk = {
  user: (userId: string) => `user#${userId}`,
  userPrefix: () => `user#`,
  series: (userId: string) => `series#${userId}`,
  seriesPrefix: () => `series#`, // sorts before `user#`, after `health`: one range reads both (pushRegistry.ts)
  health: () => `health`,
} as const;
export const CATALOG_PK = 'catalog#leetcode';
export const catalogSk = {
  meta: () => 'meta',
  stage: () => 'stage',
  stagePart: (part: number) => `stagepart#${String(part).padStart(2, '0')}`,
  stagePartPrefix: () => 'stagepart#',
  classes: () => 'classes',
  chunk: (slot: 'a' | 'b', i: number) => `slot#${slot}#${String(i).padStart(2, '0')}`,
  slotPrefix: (slot: 'a' | 'b') => `slot#${slot}#`,
} as const;

// Plan order and GSI completion time are numbers we sort lexically inside the SK — pad to fixed width.
const padOrder = (order: number) => String(Math.max(0, Math.trunc(order))).padStart(6, '0');
// An epoch ms inside an SK: 13 digits covers every date until 2286, so lexical order is numeric order.
const padEpoch = (ms: number) => String(Math.max(0, Math.trunc(ms))).padStart(13, '0');

export const sk = {
  log: (day: string, id: string) => `log#${day}#${id}`,
  logPrefix: (day: string) => `log#${day}#`,
  logAllPrefix: () => `log#`,

  // `lc#<day>#<id>`: the legacy LeetCode attempts (the pre-sittings capture, one row per submission). No writer since
  // PR D (2026-11); read by the coach's fold since coach-fixes (coach.ts legacyAttempts). Never reuse the prefix.
  legacyLcPrefix: () => `lc#`,

  // LeetCode sittings (docs/areas/recruiting). The head is `lcsit#<id>` (id = the Start's clientSittingId,
  // so a double-fired Start can't make two); its children sit under `lcs#<id>#` — the live row, the capture
  // budget, head rows (`hd#`: a run's, submit's, note's or timer read's verdict — compact; the summary is
  // recomputed from them), those events' full payloads (`jd#`, kept forever), raw bulk events (`ev#`:
  // snapshots, submit details) and replay chunks (`rp#`), each its own begins_with and each
  // keyed by its client-minted ULID, so a repeat is a repeat whatever its time. `lcs#` never matches `lcsit#`,
  // and neither matches the legacy `lc#`. The problem doc is one row per slug, shared by its sittings.
  sitting: (id: string) => `lcsit#${id}`,
  sittingPrefix: () => `lcsit#`,
  sittingChildPrefix: (id: string) => `lcs#${id}#`,
  sittingChildAllPrefix: () => `lcs#`,
  sittingLive: (id: string) => `lcs#${id}#live`,
  sittingBudget: (id: string) => `lcs#${id}#budget`,
  // How many times Claude pulled the sitting live (live_sitting) — its own row, bumped by an atomic add, because
  // the head is rewritten whole on every refold and would drop a concurrent add.
  sittingReads: (id: string) => `lcs#${id}#reads`,
  sittingHeadRow: (id: string, eventId: string) => `lcs#${id}#hd#${eventId}`,
  sittingHeadRowPrefix: (id: string) => `lcs#${id}#hd#`,
  sittingJudged: (id: string, eventId: string) => `lcs#${id}#jd#${eventId}`,
  sittingJudgedPrefix: (id: string) => `lcs#${id}#jd#`,
  sittingEvent: (id: string, eventId: string) => `lcs#${id}#ev#${eventId}`,
  sittingEventPrefix: (id: string) => `lcs#${id}#ev#`,
  sittingReplay: (id: string, chunkId: string) => `lcs#${id}#rp#${chunkId}`,
  sittingReplayPrefix: (id: string) => `lcs#${id}#rp#`,
  lcProblem: (slug: string) => `lcq#${slug}`,
  lcProblemPrefix: () => `lcq#`,
  // The LeetCode coach's stored decisions (docs/areas/recruiting/coach.md): a day's floor + slot changes, manual
  // attempts, the one focus override, mock interviews. Everything else the coach shows is derived. `lcc#` matches
  // no other prefix; `lcc#imp#` is reserved for a later row.
  coachDay: (day: string) => `lcc#day#${day}`,
  coachDayPrefix: () => `lcc#day#`,
  coachAttempt: (id: string) => `lcc#att#${id}`,
  coachAttemptPrefix: () => `lcc#att#`,
  coachFocus: () => `lcc#focus`,
  // A legacy (day, slug) group's void state (coach.md → Legacy history); id = `<day>#<slug>`.
  coachVoid: (id: string) => `lcc#void#${id}`,
  coachVoidPrefix: () => `lcc#void#`,
  // A mock interview (coach.md → Mocks): its own row, never a task, so it never reaches calibration.
  mock: (id: string) => `lcc#mock#${id}`,
  mockPrefix: () => `lcc#mock#`,
  // The user's Start gate (one row): today's Start attempts and Starts, and the open sitting it let through —
  // the single decision point that keeps parallel Starts to one open sitting and the daily caps.
  lcStart: () => `lcstart`,

  // Flux sets (D47), day-bucketed like lc. A few rows a day: reads and the by-id lookup scan `flux#`.
  flux: (day: string, id: string) => `flux#${day}#${id}`,
  fluxAllPrefix: () => `flux#`,
  // The weekly note (D62): one row per ISO week, rebuilt when the week's sets change.
  fluxNote: (weekStart: string) => `fluxnote#${weekStart}`,

  // Fuel (docs/areas/fuel): a day's entries, its meta row and its steps row share `fuel#d#<day>#`, so a day is
  // one Query and a run of days one bounded Query. The library, the target versions and the profile sit beside.
  fuelDay: (day: string) => `fuel#d#${day}#`,
  fuelEntry: (day: string, id: string) => `fuel#d#${day}#e#${id}`,
  fuelMeta: (day: string) => `fuel#d#${day}#m`,
  fuelSteps: (day: string) => `fuel#d#${day}#s`,
  // The body rows (docs/areas/fuel/body.md) share the day: one weigh-in, one check-in, activities by id.
  fuelWeighIn: (day: string) => `fuel#d#${day}#w`,
  fuelCheckin: (day: string) => `fuel#d#${day}#c`,
  fuelActivity: (day: string, id: string) => `fuel#d#${day}#a#${id}`,
  fuelDaysPrefix: () => `fuel#d#`,
  fuelFood: (id: string) => `fuel#food#${id}`,
  fuelFoodPrefix: () => `fuel#food#`,
  fuelTarget: (effectiveFrom: string, id: string) => `fuel#target#${effectiveFrom}#${id}`,
  fuelTargetPrefix: () => `fuel#target#`,
  fuelProfile: () => `fuel#profile`,

  task: (id: string) => `task#${id}`,
  taskPrefix: () => `task#`,

  plan: (day: string, order: number, id: string) => `plan#${day}#${padOrder(order)}#${id}`,
  planPrefix: (day: string) => `plan#${day}#`,
  planAllPrefix: () => `plan#`,

  // Running timers live under a dedicated prefix so the pomodoro heartbeat is a direct GetItem and the
  // running set is a tiny scan; on stop a session moves to its day bucket for history. `sess#` spans both.
  sessionRunning: (id: string) => `sess#running#${id}`,
  sessionRunningPrefix: () => `sess#running#`,
  session: (day: string, id: string) => `sess#${day}#${id}`,
  sessionDayPrefix: (day: string) => `sess#${day}#`,
  sessionPrefix: () => `sess#`,

  // The user's pulse state (pulse.ts): the one open pulse session, the single decision point that keeps
  // pulses to one open session. Its sessions are ordinary day-bucket `sess#` rows, never running ones.
  pulseState: () => `pulsestate`,

  hcheck: (date: string, habitId: string) => `hcheck#${date}#${habitId}`,
  hcheckPrefix: (date: string) => `hcheck#${date}#`,
  hcheckAllPrefix: () => `hcheck#`,

  day: (date: string) => `day#${date}`,
  dayPrefix: () => `day#`,

  habit: (id: string) => `habit#${id}`,
  habitPrefix: () => `habit#`,

  // Rolls — id-keyed like habits/series; list is a `roll#` begins-with scan (tiny N). Reps are DERIVED
  // from tasks carrying rollId (no roll-owned check rows), so there's no per-day child prefix here.
  roll: (id: string) => `roll#${id}`,
  rollPrefix: () => `roll#`,

  cat: (id: string) => `cat#${id}`,
  catPrefix: () => `cat#`,

  // Places (errand lists) — id-keyed, a `place#` begins-with list (tiny N; slug unique per user). The
  // token pointer is a singleton: which lookup row is this user's live token, and which old ones are still
  // to delete (rotate/revoke find them through it). A credential's pointer — never exported.
  place: (id: string) => `place#${id}`,
  placePrefix: () => `place#`,
  ptoken: () => `ptoken`,
  // Scoped device tokens (capture.md): one row per live token — name, hash, counters. Revoke deletes it.
  stoken: (id: string) => `stoken#${id}`,
  stokenPrefix: () => `stoken#`,

  idea: (id: string) => `idea#${id}`,
  ideaPrefix: () => `idea#`,

  series: (id: string) => `series#${id}`,
  seriesPrefix: () => `series#`,

  // Behavioral story bank — a plain id-keyed entity; list is a `story#` begins-with scan (tiny N).
  story: (id: string) => `story#${id}`,
  storyPrefix: () => `story#`,

  // Task attachments — grouped by task so a card's files are one begins-with query; ULIDs sort by
  // upload time within a task. `attach#` spans all tasks (export, find-by-id, task-delete cascade).
  attach: (taskId: string, id: string) => `attach#${taskId}#${id}`,
  attachTaskPrefix: (taskId: string) => `attach#${taskId}#`,
  attachAllPrefix: () => `attach#`,

  settings: () => `settings`,

  // Reminders (reminders.md). A device's Web Push subscription, by a sha256(endpoint) prefix — it carries
  // the device's keys, a credential, so it's never exported or returned. The rest are the poller's:
  // `psent` dedup rows (one per reminder sent, written before the send, swept after 48 h), the hidden daily
  // guard's counter per LA day, Settings' Send-test candidates (on the remind index at their queue time),
  // and the user's last send / error.
  pushSub: (id: string) => `pushsub#${id}`,
  pushSubPrefix: () => `pushsub#`,
  pushSent: (fireAt: number, key: string) => `psent#${padEpoch(fireAt)}#${key}`,
  pushSentPrefix: () => `psent#`,
  pushCount: (day: string) => `pcount#${day}`,
  pushCountPrefix: () => `pcount#`,
  pushTest: (id: string) => `ptest#${id}`,
  pushTestPrefix: () => `ptest#`,
  pushHealth: () => `pushhealth`,
  // When each reminder kind's toggle was last switched back on: what fired while it was off stays quiet.
  pushArm: () => `pusharm`,
  // The poller's send queue: a device's retry of a transient failure (`pq#r#`, by device and Topic) and its
  // reminders waiting for a catch-up (`pq#m#`). `pq#` sorts just before `psent#` and `ptest#`, so a tick
  // reads all three in one range (repo.listPushRows) — a new key sorting between `pq#` and `ptest#\uffff`
  // would be read every minute (keys.test.ts guards it).
  pushQueuePrefix: () => `pq#`,
  pushRetry: (subId: string, topic: string) => `pq#r#${subId}#${topic}`,
  pushRetryPrefix: () => `pq#r#`,
  pushMiss: (subId: string, fireAt: number, key: string) =>
    `pq#m#${subId}#${padEpoch(fireAt)}#${key}`,
  pushMissPrefix: () => `pq#m#`,
  // The Log and Flux nudges' poller-owned state (push/habits.ts): one row inside the same range, so a quiet tick
  // reads nothing more for it.
  pushHabit: () => `pq#n`,

  // Calendar two-way sync cursor, one per connected Google account (by `sub`).
  gcalSync: (sub: string) => `gcal#sync#${sub}`,
  gcalSyncPrefix: () => `gcal#sync#`,

  // Finances. Plaid owns the ids of items/accounts/transactions (not ULIDs); rules are ours. Each kind
  // is its own prefix so a begins_with pulls exactly one. Transactions are also on GSI1 by date.
  finItem: (itemId: string) => `fin#item#${itemId}`,
  finItemPrefix: () => `fin#item#`,
  finSync: (itemId: string) => `fin#sync#${itemId}`,
  finSyncPrefix: () => `fin#sync#`,
  finAcct: (accountId: string) => `fin#acct#${accountId}`,
  finAcctPrefix: () => `fin#acct#`,
  finTxn: (txnId: string) => `fin#txn#${txnId}`,
  finTxnPrefix: () => `fin#txn#`,
  finRule: (id: string) => `fin#rule#${id}`,
  finRulePrefix: () => `fin#rule#`,
} as const;

// GSI1 — the one index, three key spaces. Done tasks by completion time (calibration reads by range
// instead of scanning every task). GSI1SK is the raw epoch-ms number in every space; DynamoDB sorts Number
// attributes numerically.
export const gsi1 = {
  donePk: (userId: string) => `u#${userId}#done`,
  doneSk: (completedAt: number) => completedAt,
  // What may ping, by when (reminders.md): an open task with a deadline, a plan, a Send-test row. The
  // poller reads the last REMINDER_WINDOW_MS of it each minute; the SK prefix tells the rows apart.
  remindPk: (userId: string) => `u#${userId}#remind`,
  remindSk: (fireAtMs: number) => fireAtMs,
  // Finance transactions by date (the overview's window read). The sort key is the date's UTC-midnight
  // epoch ms — parsed from the YYYY-MM-DD string, never `new Date(str)` (local-time parsing).
  finTxnPk: (userId: string) => `u#${userId}#fintxn`,
  finTxnSk: (date: string) => {
    const [y, m, d] = date.split('-').map(Number);
    return Date.UTC(y!, m! - 1, d!);
  },
} as const;
