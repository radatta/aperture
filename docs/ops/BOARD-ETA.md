# Board ETA — job and lane ETAs from the perf model

`pnpm board eta` turns the fitted perf model into numbers a lane can plan with: a job's ETA, its 80% band, and the
multipliers behind it, read from the live board. The bare form puts every lane's PR ETA beside the usage meter's
100% moment. The model lives in one data file, `scripts/board/eta-model.json`, and a refit rewrites only that file.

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

## In a lane

- **Step plans.** A lane building its step plan (FEATURE-WORKFLOW phase 2) takes the gate, test and devcheck
  steps' durations from `pnpm board eta <class>`, quoting its band, rather than guessing. Review, plan and PR steps
  have no series here; they keep the measured history behind `pnpm board lane --plan`.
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
- each unfinished lane: phase, step, next and PR ETA (from its lane file), and its open estimate from the estimate
  ledger as `est <qu> QU (<lo>–<hi>)`.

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
