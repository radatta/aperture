# Board ETA — how long a job and a lane take

`pnpm board eta` turns the fitted perf model into numbers a lane can plan with: a job's ETA, its 80% band, and the
multipliers behind it, read from the live board. The bare form puts every lane's PR ETA beside the usage meter's
100% moment. `pnpm board eta-lane` predicts a whole lane, kickoff to PR, from finished lanes (_Lane time_). The job model lives in one data file, `scripts/board/eta-model.json`, and a refit rewrites only that file.

Code: `scripts/src/board/eta.ts` (the model, pure), `eta-read.ts` (the live context), `eta-fit.ts` (refit, error
report), `eta-lanes.ts` (the lanes view), `eta-cli.ts` (the verbs). Its origin is the 11-18 perf-factors analysis
(the maintainer's local report, not tracked).

## The model

**ETA = baseline × the product of the multipliers that apply.** A "per other … running" multiplier is raised to
that count. The band is the held-out 80% band: the 10th–90th percentile of the errors on 20 seeded 80/20 splits. It
is fitted as OLS on log(wall seconds), on exit-0 jobs.

| Class word  | Jobs (heavy.sh class, command)                            | Multipliers beyond the common seven |
| ----------- | --------------------------------------------------------- | ----------------------------------- |
| `typecheck` | `typecheck`/`gate-typecheck`, `pnpm typecheck`            | inside a gate                       |
| `lint`      | `lint`/`gate-lint`, `pnpm lint`                           | inside a gate                       |
| `test`      | `test`/`gate-test`, `pnpm test` (label test or gate-test) | —                                   |
| `test-fast` | `test-fast`/`gate-test-fast`, label `test-fast:<package>` | the package (against scripts)       |
| `gate`      | `gate-narrow`/`gate-wide` (not `--remote`)                | wide (against narrow)               |
| `ui`        | `ui`, `pnpm devcheck…`                                    | deployed dev, delta tier            |
| `test-file` | `test-file`                                               | — (its own rule, below)             |

The common seven:

- **first** run on this lane: no run of the class ended in the 7 days (exactly) before this one starts. A `warm`
  job counts as a typecheck and a lint run. The lane is the session's branch, else the git branch at the job's cwd,
  else the session's name, as heavy.sh logs it.
- **stale**: over 60 min since the lane's last run ended, or main moved since.
- **other suites or gates** running, counted per job; other lanes only, never this session's own slots.
- **other devchecks** running, counted per job; other lanes only.
- **other typecheck, lint or test-fast** jobs running, counted per job; other lanes only.
- **daytime**: 07–18 PT.
- **Low Power Mode**, from `mac-stats.json`.

The features are defined once, in `eta.ts` `features()`. The live read and the refit both use it.

Honesty rules:

- **Typecheck never prints a lone point.** It is bimodal: no-ops, warm repeats, main-moved rebuilds and first
  builds, with a tail under contention. It prints that mixture, marks this run's state and gives the wide band.
- **Every fitted multiplier whose feature is on applies**, including ones whose 95% interval spans 1. Those are
  marked `(n.s.)`; the band belongs to the full model.
- **What couldn't be read is named and not applied.** That covers a silent mac-stats (no Low Power Mode), unreadable
  slots or `/proc` (no other-job counts), a failed git (main-moved not checked) and no lane found (first and stale
  not applied).
- **A test file** is predicted from this lane's last run of the same command (its first 160 characters, as
  heavy.sh logs it) in 24 h, × the multipliers. With no such run it gets the class median and the no-previous band
  (×0.16–×7.6), and no multipliers.
- `gate remote` (`gate:fast --remote`) prints its typecheck and lint. The wait for GitHub's test run isn't modelled.
- A file the loader can't validate gives no estimate. It never falls back to numbers in code.

## Commands

- **`pnpm board eta <class> [context…]`** prints one job's point, band and multipliers. Context words:
  - `first`, `warm` or `stale` pins the cache state; otherwise it comes from this lane's history and main's tip.
  - `quiet` sets the other-job counts to 0.
  - `gate`: typecheck or lint as a gate step.
  - a package for `test-fast`: `app`, `extension`, `lambdas`, `cdk`, `shared`, `scripts`.
  - `narrow`, `wide` or `remote` for `gate`. Bare `gate` prints both widths.
  - `local` or `dev`, and `delta` or `full`, for `ui`. `local` and `dev` also work as class words.
  - for `test-file`, a fragment of the command to match in the lane's history.

  `--json` prints the estimate objects.

- **`pnpm board eta`** prints the lanes view (below).
- **`pnpm board eta-error [days]`** compares estimates with actuals per class and fit date, from the jobs' logged
  `eta` keys over `days` (7 by default). It shows the median error factor, the bias (median actual/estimate) and the
  share inside the band, which claims 80%. Lookups that gave no estimate are counted apart.
- **`pnpm board eta-refit <from> [<to>] [--write]`** refits on that history window (dates are midnight UTC, or ISO
  times), prints each class's new and old numbers, and with `--write` rewrites `eta-model.json` atomically.
  - A class with under 40 exit-0 rows keeps its entry.
  - A multiplier with no variance in the window isn't fitted and is dropped, with a note.
  - The 95% intervals come from a seeded pairs bootstrap (200 draws), so the same rows give the same file.
  - Rows are left out when they have no sample within 120 s of the start (or 60 s after it), or when a sampler gap
    over 180 s (or a tick's own `gapSec`) overlaps the job.
  - Commit a refit on its own: `refitted board eta model`.

## Lane time

When a lane's PR opens, from its kickoff on, and the minutes per phase behind that. Code: `lane-clock.ts` (the clock),
`lane-predict.ts` (the rule and its backtest), `lane-table.ts` (the two tables), `lane-times.ts` (measuring finished
lanes), `lane-eta.ts` and `lane-view.ts` (the commands), all in `scripts/src/board/`.

**The clock** runs from the lane's first model call to its PR's `createdAt`, and splits into two that add up to it:

- **working**: a gap between two of its calls (agents included) of 10 min or less, and any longer gap one of its own
  heavy.sh jobs covers.
- **waiting**: the rest, under the first cause that covers it: `slot` (a dev-lock wait), `held` (its lane file said
  `parked` or `blocked`), `quiet` (no session made a call for over 10 min: a night), `other` (GitHub's checks, the
  hub's or the maintainer's answer, an away window).

Each minute belongs to the phase the lane was in, from its `pnpm board lane` calls and the phase log; time before the
first mark is `plan`.

**The rule.** The 15 finished lanes nearest in file count (a tie goes to the newer), from lanes that also did or
didn't run a dev check when that class has 15; with no `--holds`, from all. The usual minutes are their median. It
learns from the newest 150 and answers with 20 or more; below that it prints no time, and why. `--ui`, `--ios`,
`--infra` and `--stacked` are recorded for a later fit and don't move the number (below).

**The range** is how far the same rule missed whole lanes, each predicted from the others: the 10th to 90th percentile
of actual ÷ predicted. **Phase ranges are never added up**: lanes don't hit every phase's worst case at once, and the
sum runs hours past the truth. The phases' usual minutes are shares of the lane's, so those do add up.

**Not predicted:** `held` and `quiet`. Only `slot` and `other` are in the PR time, so a lane parked for an hour opens
its PR an hour later. A parked lane has no PR time, and is predicted again when it resumes.

**Once its PR is open** (`pnpm board lane pr --pr <n>`) a lane has no PR time, a fix back on dev included. The next lane
on that name starts clean: `plan` after any later phase, or any step once the last one merged, drops the old PR,
progress and time spent, parked or blocked between or not (docs/ops/TOWER.md → _Lane files_).

**While a lane runs**, the rest is what those neighbours still took from the furthest phase it has reached.
`eta-lane` takes off the time already spent in that phase. `pnpm board lane` has no clock (it never loads the usage
cache), so it takes off nothing: its PR time can run late by up to one phase's usual minutes, and is never early for
a night asleep. A lane file from before this holds a window made by adding ranges; every reader predicts it again.

**How good it is** (2026-12-16, 70 lanes, each predicted only from lanes whose PR opened before it started):

| Predicted               | Typical miss | Range held |
| ----------------------- | ------------ | ---------- |
| Working minutes         | ×1.30        | 79%        |
| Work + ordinary waiting | ×1.67        | 73%        |

One number for every lane, for comparison, misses working minutes by ×1.62 and work + ordinary waiting by ×1.92.

That flatters the rule: those lanes took part in choosing it, and their file counts are the merged ones. On the 28
newest, working minutes missed by ×1.35 (range held 71%) and work + ordinary waiting by ×1.95 (61%); they aren't a clean
test either, since the rule joined the comparison late. On the 22 lanes with a file count written down at their plan,
working minutes missed by ×1.59. The score below is the clean test.

Fitted regressions were chosen on the older lanes and judged on those 28. The one chosen (lines, UI, dev check) was no
better than the rule: a mean log error 0.013 higher, 90% interval −0.078 to +0.105. So the simple rule ships. Some not
chosen did slightly better there (files and dev check: ×1.29), which 28 lanes are too few to settle. UI, iOS and infra
were in some of them; `--stacked` has never been tested.

**Commands:**

- **`pnpm board eta-lane --files <n> [--holds <n>] [--ui] [--ios] [--infra] [--stacked]`**: a lane about to start.
  First line: the PR time if it starts now, the usual minutes, the range and how often such a range held. Then the
  phases, then the waiting. `--holds` is how many times it will take a dev slot.
- **`pnpm board eta-lane [<branch>]`**: a running lane, this one by default: what each phase took, what is left. It
  needs `--files` in the lane file. Its clock stops at the newest call in the usage cache, and it says so when that is
  over 10 min old (`pnpm usage scan`). With no cached list of merged PRs, or one older than the last lane's
  end on this name, it says the time so far may include that lane.
- **`pnpm usage lane-times`**: measures each merged PR's lane that has no row yet. It scans, fetches the merged PRs
  and appends; `pnpm lanes end` runs it. A lane with under 3 phase marks or 10 calls gets a row saying so. A failed
  scan writes nothing and exits 1; with GitHub down it measures what it has and exits 1.
- **`pnpm board eta-score`**: each lane's kickoff prediction beside what it took. `--backtest` adds the table above,
  with each phase, from today's lanes. `--check` lists what isn't recorded, exit 1 on any: a predicted lane whose
  merged PR has no measured time, a lane past plan with no prediction, and what it can't check: no list of merged PRs,
  an unreadable lane file, or a predicted lane that may have merged: over by its own file, or gone, since that list was
  fetched (for an abandoned one the next `lane-times` clears it), or gone at a time the phase log doesn't say (for an
  abandoned one, delete its row in `lane-predictions.jsonl`). No scan, no fetch.

`--json` on `eta-lane` and `eta-score` prints the objects.

**The score.** `pnpm board lane … --files <n>` records a prediction. The first one between the lane's first call (less
10 min) and its PR opening is the one scored; one first made after `plan` is listed and not scored.

**The tables** are local and append-only: `<board>/lane-times.jsonl` and `<board>/lane-predictions.jsonl`, one row a
line, a PR's first row winning. To measure again after a change to the clock, move the first away and run
`pnpm usage lane-times`, then put back the rows of lanes older than 90 days: the board's history is deleted at that age,
so their dev-slot waits and jobs can't be measured again.

## In a lane

- **Step plans.** A lane building its step plan (FEATURE-WORKFLOW phase 2) takes each phase's minutes and the PR time
  from `pnpm board eta-lane --files <n> --holds <n>` (_Lane time_), never from its own guess or from added-up ranges.
  `pnpm board eta <class>` is for one job: how long this gate or devcheck runs now.
- **Est vs actual, per job.** heavy.sh starts `eta-job` beside each job of a modelled class, niced, under a 2 s cap
  (`HEAVY_ETA_TIMEOUT`) and off the command's path, and logs the result as the job event's `eta` key:
  `{v, group, sec, lo, hi, applied, model}`, or `null` when the lookup gave none. A class outside the list, a load
  test, a guard run, `HEAVY_DETAIL=0` or `HEAVY_ETA=0` gets no key. `eta-error` scores those keys.
- **Its cost.** Measured 2026-11-27 over 20 alternating lint runs: wrapper overhead 0.29 s with the lookup, 0.31 s
  without; the lookup alone 0.24 s median, 0.27–0.65 s beside a running gate. The wrapper waits for it after the job,
  so only a job shorter than the lookup ends later; the job's own `wallSec` and exit are never touched. Its node
  process is in the container cgroup for that second, so a short job's container peaks (pids, anon) include it; the
  subtree peaks don't.

## Lanes view

`pnpm board eta` with no class prints:

- the usage CLI's own burn header (`burnLines`, as `pnpm usage burn`);
- the meter's projected 100% moment;
- each unfinished lane: phase, step, next and PR ETA (from its lane file) with the minutes left,
  `~<n> min working + <n> waiting left`, as of the file's last write, and its open estimate from the estimate
  ledger as `est <qu> QU (<lo>–<hi>)`;
- how the kickoff predictions have scored so far (_Lane time_), or why there is no score, an unreadable table
  included (`--json`: `score: null` and `scoreProblem`).

Flags:

- `AFTER 100%`: the lane's whole PR range is after the 100% moment.
- `may pass 100%`: only its high end is after it.
- `AT 100%`: the meter is already full.
- A lane past its PR range is marked `late` and is not flagged.

The 100% moment is used only when the burn rate comes from meter ticks (`burn.since` set). k alone can be far off
the live rate, so with no ticks nothing is flagged and the view says why. It is also not used past the next reset.
The view writes nothing. Usage numbers stay local (docs/ops/PUBLIC-CONTENT.md): never paste them into tracked text.

## The model file

`scripts/board/eta-model.json` holds `{v: 1, refit, classes}`. Each class has:

- `fit: {date, from, to, n, source}`;
- `baselineSec`, `band: {lo, hi}`, `r2Heldout`;
- `mult: {<name>: {x, lo, hi}}`.

Typecheck adds `mixture`; test-file adds `medianSec` and `bandNoPrev`. Objects only, so prettier leaves the file as
written. `fit.date` is the refit's Pacific day, and is the model id `eta-error` groups by. The seed (fit 2026-11-18)
is the 11-18 analysis's current-era fit.

`APERTURE_ETA_MODEL=<path>` points every read and `eta-refit --write` at another file. It is the tests' seam; with it
unset, a refit rewrites only `scripts/board/eta-model.json`. A refit that would write a file the loader refuses
(a missing field, a non-finite number) writes nothing and says why.
