# Session board — sharing one container between Claude sessions

Several Claude sessions run in the one COI container. They share its memory, threads and CPU, and two of
them can hit the same dev stage or the same files. The board shows who is doing what (and who holds the dev
lock, and the hub — `docs/ops/HUB.md`), keeps a usage history, and leases heavy-job slots. All of it lives in `scripts/board/` (bash) and
`scripts/src/board/` (the tested decisions, TypeScript under plain `node`).

**It must never make a session timid.** Tests and the headless UI pass always run. Below the _measured_
edge the board only offers advice. A heavy job waits only at a measured edge — past the hard line, or when
its class's concurrency cap is full (`test`: 2 suites at once, each at 4 vitest workers — the 2026-11-08 bench in _Results_) — and only while
`limits.json` says `enforce: true` (shipped 2026-10-29, after the 2026-10-13 quiet window found the CPU edge). Every hold is logged, so how
limiting the cap is stays a number, not a feeling (`cli.ts barriers`).

## Use it

| Want                              | Run                                                                                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Who's running what, headroom      | `scripts/board/board.sh status` (live in the container; on the Mac, the sampler's latest snapshot) · `board.sh json` for machines                                                                                                                                              |
| Run a heavy command               | `scripts/board/heavy.sh -- pnpm test` — same output and exit code, plus its peak usage in the history and a budget slot others can see                                                                                                                                         |
| Hold the dev stage for a dev test | `pnpm bot deploy-dev` takes a free slot's lock, `refs/locks/dev` or `refs/locks/devb` (`docs/ops/CI-BOT.md` → _Dev slots_; a branch touching iOS paths takes `dev` only); refused → the `lock wait` it names, in the background. The board shows the holders (_Dev lock line_) |
| Who is the hub, is it up          | `board.sh hub` — the name from `scripts/board/hub.json` and whether a live session by that name is on the board (`docs/ops/HUB.md`)                                                                                                                                            |
| What does a mix of sessions cost  | `node scripts/src/board/cli.ts report /workspace/localNotes/board/history 7` (days)                                                                                                                                                                                            |
| How limiting is the test cap      | `node scripts/src/board/cli.ts barriers /workspace/localNotes/board/history 7` — blocks/day, total + p50/p90 wait, by mix / holder / blocked session (also the last line of `board.sh status`)                                                                                 |
| Is the machine throttled          | `node scripts/src/board/cli.ts machine /workspace/localNotes/board [--json]` — the Mac's battery / Low Power Mode / thermal line and the slowdown ratio (_History_ → _Slowdown_); also two lines of `board.sh status`, `.machine` in `board.sh json`, and HEALTH on the tower  |
| What would the smart cap say      | `board.sh status` / `pnpm lanes status` print its `budget (log-only): …` line; `node scripts/src/board/cli.ts budget-report /workspace/localNotes/board/history 1` — what it would have decided against what ran (_Budget_)                                                    |
| What limited throughput lately    | `pnpm board retro [--since 3d] [--until …] [--no-gh]` — the top constraints with their numbers, the full table in `localNotes/retro/` (_Retro_)                                                                                                                                |
| Is `limits.json` stale            | `node scripts/src/board/cli.ts staleness scripts/board/limits.json /workspace/localNotes/board/history`                                                                                                                                                                        |
| The whole picture, live           | `scripts/board/tower.sh` in its own tmux window — the control tower (_Control tower_)                                                                                                                                                                                          |
| The web tower                     | http://localhost:6183 · `board.sh tower start\|restart\|stop\|status\|version`; the main sync loop keeps it current (`docs/ops/TOWER.md` → _Main sync_)                                                                                                                        |
| Sampler                           | `board.sh sampler start\|restart\|stop\|status` · `board.sh gc` drops stale slots/sessions, history older than 90 days                                                                                                                                                         |

Every Claude status line ends with the board's one-liner (`· 2 working · 5 idle · heavy 0 · anon 2.0/18G ·
pids 315/4096 · dev: flux`; `dev:` is the branch holding a live `refs/locks/dev`) —
`scripts/board/statusline-snippet.sh`, sourced at the end of `~/.claude/statusline-command.sh`; it then sources
`statusline-board.sh`, the Mac's and the VM's load, the slowdown, the tower's usage, board freshness and next merge
(TOWER.md → _Board freshness_).

## The container's real limits

Measured 2026-10-13 at 9 CPUs / `memory.high` 18 GiB / `pids.max` 4096 (`measure/probe.sh` rewrites this
snapshot to `history/probe-<date>.json`):

- **Memory is a throttle, not a kill.** `memory.high` = 18 GiB: past it the kernel reclaims, then stalls
  allocators (`memory.pressure` `full` rises). `memory.max` = `max`, and the VM has **no swap**, so anon memory
  can't be reclaimed — but **the container cgroup never OOM-kills** (`memory.events` `oom_kill 0`). A
  `SIGKILL`/137 comes from the VM's OOM killer (VM RAM 21.4 GiB, `/proc/meminfo` via lxcfs) or from userland
  (vitest kills workers that miss its teardown timeout) — never from this cgroup.
- **pids is the hard ceiling.** `pids.max` 4096 (threads count); `RLIMIT_NPROC` and `pid_max` are no lower. At
  the ceiling `clone()` is refused → `SIGABRT`/134 (Incident A).
- **Budget on anon, not `memory.current`.** `memory.current`/`memory.peak` include page cache (a fresh boot
  showed peak 2.6 GB against 1.9 GB anon; a long-running box shows far more). `memory.stat` `anon` is the
  pressure number.
- **The test fan-out grew with the CPUs.** Root `pnpm test` = `pnpm -r test`: up to 4 packages at once
  (`workspace-concurrency` unset), each vitest with `availableParallelism() − 1` = **8** workers. CI never
  runs the root script, so container-only tuning can't leak into CI.
- `cpu.max` is `max 100000` — the 80 % CPU allowance in `.coi/config.toml` doesn't land (Incident A
  follow-ups).

| File (`/sys/fs/cgroup/`)                      | Meaning                                   | Use                                  |
| --------------------------------------------- | ----------------------------------------- | ------------------------------------ |
| `memory.stat` → `anon`                        | real process memory                       | **the number**                       |
| `memory.current` / `memory.peak`              | anon + cache (+ kernel)                   | context only                         |
| `memory.high`                                 | throttle line                             | thresholds are fractions of it       |
| `memory.max`                                  | `max` → no cgroup OOM                     | a 137 is the VM or userland          |
| `memory.events` `high` / `oom_kill`           | throttle hits / kills since boot          | the delta per job is the verdict     |
| `memory.pressure` `full avg10`                | stall regime                              | the stop signal                      |
| `pids.current` / `pids.max` / `pids.peak`     | tasks (threads) / ceiling / high-water    | `paste -d/ pids.{current,max}`       |
| `cpu.stat` `usage_usec`, `cpu.pressure`       | CPU time, CPU stalls                      | cores busy = Δusage / Δt             |
| `/proc/meminfo` `MemTotal`                    | VM RAM                                    | the real 137 line                    |
| `/proc/<pid>/stat` (parse after the last `)`) | ppid, threads, rss, cpu ticks, start time | attribution (`comm` may hold spaces) |

## History — what the sampler records

`scripts/board/sampler.sh` runs once per container (a `flock` singleton, a detached background process,
stderr → `board/sampler.log`), started by the SessionStart hook and dying with the container. Every 30 s it
reads `/proc/<pid>/{stat,cmdline}` and the cgroup files — bash, one `awk` and a few `jq` (sessions, slots, lane phases), and the RTT probe's `curl`
and the phase logger after it in the background (_Perf fields_; `phase-log.sh`: _Watchers_) — and appends one line to
`history/samples-<date>.jsonl` (~3 MB/day):

```
{"t":"…","v":1,"cg":{"anonMiB":1851,"fileMiB":136,"currentMiB":2091,"highMiB":18432,"pids":255,"pidsMax":4096,
  "cpuCores":0.3,"psiMemSome10":0,"psiMemFull10":0,"psiCpuSome10":0,"oomKill":0,"highEvents":0},
 "cats":{"claude":{"n":7,"thr":110,"rssMiB":2675,"cpu":0.24},"vitest":{…},"vite":{…},"chromium":{…},"tsc":{…},
         "eslint":{…},"pnpm":{…},"system":{…},"other":{…},"unattributed":{"thr":0},"unseen":{"cpu":0.21}},
 "sessions":[{"pid":2180,"name":"dev-e2e","sid":"…","branch":"dev-e2e","state":"working","stateSrc":"hook",
              "thr":15,"rssMiB":502,"cpuSec":1.2,"heavy":"test","phase":"gate"}],
 "mix":{"working":2,"idle":5,"heavy":1},"gapSec":null,
 "sys":{"steal":0.00,"load1":3.25,"run":1,"upSec":901247},
 "net":{"ageSec":12,"dnsMs":43,"connMs":60,"ttfbMs":158,"code":301}}
```

- A **session** is a `claude` process; every other process is attributed to the nearest `claude` ancestor
  (subagents run in-process, so they count with their session). Its `name` is its tmux window name — the
  session name, and the `SendMessage` address — when the pane runs that `claude` (a `claude` started inside
  another session's pane inherits `TMUX_PANE`); otherwise its branch, then its cwd's basename.
- **state** comes from the session's hooks (`stateSrc: "hook"`: working from a prompt until Stop). A session
  that hasn't fired a hook since the hooks were installed falls back to CPU (`"cpu"`, ≥ 5 % of a core) —
  unreliable, because a session waiting on the model uses almost no CPU. `board.sh status` marks those `*`.
- **phase** is the session's lane phase, from its branch's lane file (`board/lanes/<branch>.json`, written by
  `pnpm board lane`), so the budget's phase units can be re-measured (_Budget_); `null` for a session off a lane, an
  unreadable lane file (one jq per file, so one half-written file never blanks the rest), or a `sampler.sh` started
  before the field — the running sampler keeps its old code until `board.sh sampler restart`.
- `unattributed` counts heavy-category threads with no session (drift detector for the attribution).
- `gapSec` is set when a tick is > 60 s late — the container was frozen or the VM slept.
- `cpuCores` is the cgroup's CPU time since the last tick over the real time between (`$EPOCHREALTIME`, so a
  `status` read just after a tick isn't off by a rounded second), from the previous tick's counters in
  `/tmp/aperture-sampler.prev` (a fake cgroup, `APERTURE_CGROUP_DIR`, keeps its own beside it;
  `sampler.sh --prev-path` says which). It is `null` when that delta is negative or above 1.5 × the
  container's CPUs (`cpu.max`, else the online CPUs): the counters weren't this cgroup's. Until 2026-11-07 a board test's `--once` against a fake cgroup overwrote the
  live prev file, so the tick after every scripts suite read thousands of cores (127 such ticks on 2026-11-05);
  `cli.ts report` skips values over 64 in that older history, and the control tower anything over 2 × its cores.
- It also rewrites `board/status.line` every tick and, every 5th tick, `board/overlap.json`.

`heavy.sh` adds one **job event** per run to `history/events-<date>.jsonl` (`kind: "job"`, below); lease
actions are `kind: "lease"`. `cli.ts report` buckets the samples by mix (`2w 5i 1h`) with median / p95 / max
anon, pids and cores; measures an idle session directly (RSS, threads); estimates each extra session's anon
from heavy-free ticks; and summarises real jobs per class — load-test runs (`loadTest: true`: `matrix.sh`'s
guarded jobs and `edge.sh`'s instances) are left out, as they are from `staleness`.

**Budget events** (`kind: "budget"`, `scope: "job" | "lane"`) — the log-only budget's view of each heavy.sh admission
and each `lanes start`, beside what the live rules did: _Budget_. Every other reader skips them: each filters by
`kind`, and `staleness` (which reads `class` and `peak`) finds no `peak` (`budget.test.ts` pins the numeric ones).

**Dev-lock events** (`scripts/src/bot/lock-events.ts`) — the bot logs each dev-slot wait and hold as `kind: "devlock"`,
`{v, t, name (the branch's board session, else null), branch, action, …}`, so a wait for a slot is measured, not read
off lane reports. Best effort: no board or an unwritable one writes nothing and never fails a bot command.

| `action`     | Extra fields                                                                                                              | Written when                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `wait-start` | `slots`, `behind: [{slot, branch}]` (live holders), `main` (slots main's run is still to land on), `via: refused\|wait`   | a refused `deploy-dev` / `lock acquire`, or `lock wait`'s first read that finds nothing open — unless the branch's wait is already open |
| `wait-end`   | `outcome: free\|expired\|gave-up`, `slot`, `slots`, `main?`, `waitedSec` (that `lock wait` alone)                         | `lock wait` returns while the wait is open; it never closes the wait                                                                    |
| `acquired`   | `slot`, `sha`, `takenAt`, `waitSec` (0 without a wait), `waitFrom?`                                                       | a new hold — a `takenAt` not logged before; renews and a live re-take keep it, so write nothing                                         |
| `released`   | `slot`, `sha`, `takenAt`, `heldSec` (null without `takenAt`), `lapsed?` (stops at `expiresAt`), `by: release\|deploy-dev` | `lock release`, or deploy-dev's release of a failed run                                                                                 |

A wait is **open** from its `wait-start` until an `acquired` of the same branch, while its last start or end is at most
60 min old (`OPEN_WAIT_MS`: `lock wait`'s 55-minute cap plus slack) — judged, for a `lock wait`'s end, as of that wait's
own start — so a refusal, a `lock wait` that gave up and the next one are one wait; the bot reads today's and
yesterday's files to pair them across UTC midnight. An unpaired start is a wait abandoned. `waitSec` runs from the
first start to the take, so it includes the session's reaction after a `wait-end`; the `wait-end` rows split the two.
Hold start is `takenAt`, not `t` (a lost first row is written late, on the next re-take). Not logged: a lock left to
lapse, and `acquireSlot` letting go of the branch's own lapsed lock. `pnpm bot lock status` prints each slot's last
take in those two UTC days and its wait (nothing for an older one). By hand, in the container: `jq -c 'select(.kind ==
"devlock" and .action == "acquired") | {t, slot, branch, waitSec}' /workspace/localNotes/board/history/events-*.jsonl`.
The older `lease: "dev"` rows are the retired board lease (_Leases_).

**Gate-miss events** — `pnpm gate:ci` logs a failing CI test the local `gate:fast` plan skipped as `kind: "gate-miss"`,
once per run (no `class`: the job-row readers skip it). Shape and meaning: `docs/ops/GATE.md` → _A miss_.

**Barrier events** — every hold by the cap or the hard line is a `kind: "lease", lease: "heavy"` event, one
envelope for all: `{t, action, pid, name, branch, class, label, cmd, reason: "cap"|"hard"|"lock", cap: {max, running,
full}, holders: [{pid, name, class, label, startedAt}], predicted, thresholds, mix, loadTest, waitedSec?, interrupted?}`.
`action`: `waited` (ran after the wait; `waitedSec` real), `gaveUp` (exit 75; `waitedSec` = the budget; or, with
`interrupted: true` and the real `waitedSec`, a wait killed by INT, TERM or HUP, exit 128 + the signal; a KILL leaves none),
`denied` (the PreToolUse guard refused a raw command; `label: "guard"`), `wouldWait` (enforce off — the
counterfactual). `holders` and `cap` are the ones at the first block, the cause. `cli.ts barriers` (and the
report's _Barriers_ section) counts **blocks** = waited + gaveUp + denied, except that a deny followed within
2 min by the same session's held `heavy.sh` re-run of the same class is **one** block (`merged`; each re-run
absorbs one deny, the earliest). It gives blocks/day over the real window, total / p50 / p90 / max wait, and
counts by reason, class, mix, holder and blocked session — per block, so reason, class and blocked session add
up to the headline (a block can have several holders, and older events no mix).
`lockBusy` (enforcing, the board lock stayed busy for the whole wait before any decision, so the job ran
unslotted — fail-open; a job already held gives up instead, and with `enforce: false` a busy lock never waits) is reported,
not counted as a block. Load tests are excluded.

**Slowdown** (F120, `tower/slowdown.ts`). Per class `typecheck`, `lint`, `test`, `ui`, `gate-lint`, `gate-narrow` and
`gate-wide`, the median `wallSec` of the clean job events (exit 0, not a load test or guard) that ended in the last 30
min, over the median of those in the 24 h before that window, widened to 7 days when that has fewer than 5. It needs 2
recent and 5 baseline runs, else it shows the count instead; a class with no clean run for over 2 h shows `no data since
HH:MM` (`no data in N h` from 20 h, `in N d` from 2 days, `in 7 d` when the loaded week has none) (F293). `test-file`,
`build`, `dev` and `other` are too mixed to compare. Of the gate's own classes (heavy.sh `HEAVY_CLASS`, GATE.md), its
outer runs each count against their own baseline, never pooled with each other or the plain commands, and so does its
eslint step, which runs beside tsc in either gate. `gate-typecheck` stays out: tsc cache hits make it bimodal (p10 0.8
s, p90 47 s, 2026-11-15..18), as they do plain `typecheck`, and `gate-lint` already speaks for the gate. Cache hits
spread `lint` and `gate-lint` too (eslint `--cache`), so a red tile could be a cold cache as much as load: since the
perf fields (F314), a run whose `cache.cold` is true is left out of both windows (`compactJob` → `Job.cold`); rows from
before the field stay in. `×1.5` is amber
and `×2` red on the tower. It answers "is it slow now", whatever the cause: the Mac on battery or in Low Power Mode,
heat, or a crowded container (the `mac:` line beside it tells the first two apart). `test` mixes whole suites with
filtered runs, `ui` dev checks with short captures, and a gate's wall time follows its diff, so only `typecheck`, `lint`
and `gate-lint` set the tower's colour and "slow ×…" headline — `gate-lint` because since the gate (PR 214) lanes rarely
run the plain two; all show in the line. The status line (TOWER.md → _Status line_) shows `typecheck`, `lint` and the
three gate classes as `tc lint gl gn gw`, the stale ones grouped at the newest of their last runs. Measured 2026-11-17
in a low-power window: typecheck ×1.8, lint ×2, test ×1.2.

### Perf fields

What the 2026-11-18 perf fit (`localNotes/reports/perf-factors-2026-11-18.md` §9) couldn't explain, logged so the next
fit can: each is a field on an existing job event, sample or `mac-load` row, additive (`v` stays 1), and **null when
unknown, never 0**. Readers pick named keys, so none broke; only slowdown reads one (`cache.cold`, above).

**Job events** (`heavy.sh`; `HEAVY_DETAIL=0` drops them all — the A/B switch their cost was measured with):

| Field      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitSec`  | heavy.sh's start to the command's start, 0.1 s: the slot wait plus the wrapper's own setup (~0.1–0.2 s), so a job's real time is `waitSec + wallSec`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `slot`     | the slot class held (`test` for a wide gate's outer run), null for a slotless run (`test-file`, `other`, a gate step).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `boot`     | `{upSec, first}`: the container's uptime (lxcfs `/proc/uptime`) and whether this is the first job of its class since the VM booted (`boot_id`) or the container started (pid 1's start tick — counters, so a clock step after the Mac sleeps moves neither), from `board/boot/<class>`. The first of each class after this field landed reads `first: true` once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `cache`    | classes `typecheck`, `gate-typecheck`, `lint`, `gate-lint`, `warm`, and a gate's outer run (`gate-narrow`, `gate-wide`: both tools, the state its steps start from, moving no baseline — so slowdown can drop a cold gate too): `{sha, tsc?, eslint?, cold}`. Per tool: `lastSha` and `lastAgeSec` of this worktree's last finished run of that tool (`node_modules/.cache/aperture-heavy/<tool>.last`: "sha start.<pid>.<start tick>", one builtin write as that run ended well — a stopped run, or a signal to the command or to heavy.sh, doesn't write it; the named stamp, made in the run's first milliseconds on the same mount, holds its start as an mtime, and `lastAgeSec` is this run's stamp minus that one, one clock; each run's background job sweeps stamps no `.last` names whose run is gone), `first` (none yet; null if the git half never reported), `changed` (paths differing from `lastSha` or untracked — `--no-renames`, so a `git mv` counts its old path — and missing or modified since that run's start; null without a last run or its commit), `changedSrc` (`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`), `changedCfg` (`tsconfig*.json`, `package.json`, `pnpm-lock.yaml`, `eslint.config.*`). `tsc` adds `of` (the 7 projects, lib.sh `SB_TSBUILDINFO`), `existed` (buildinfo files there at the start) and `rewritten` (written during the run — a rebuilt project, or packages/shared's timestamp touch: the one project that emits); `eslint` adds `existed` (its cache file; eslint rewrites it every run, so a rewrite count says nothing). `cold`: a buildinfo or the eslint cache was missing (null if unknown). Null outside a git checkout with `node_modules`. Missed: a file dirty at the last run and reverted since. Over-counted: a deleted file not yet committed counts on every run until it is. |
| `vitest`   | `{runs, files, tests, failed, skipped, ms: {wall, transform, setup, import, tests, environment, prepare}, pkgs: {<pkg>: {files, tests, wallMs}}}`, summed over the vitest processes the command ran (`scripts/src/board/vitest-stats.ts`: a `globalSetup` every vitest config loads only while `HEAVY_DETAIL_DIR` is set — not a reporter, which would replace the `agent` reporter lane shells get from `CLAUDECODE=1`). The `ms` sums are vitest's own summary line's (per-file sums, so past wall time with workers; `transform` is vitest's internal running sum, null if any process couldn't read it); `wall` is the longest process's age at its teardown (config load, start-up and run). Null when no vitest ran or none reached its teardown. A gate's outer run has none: each step's own heavy.sh has its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `devcheck` | `{tier, status, ms: {total, deployWaitMs, openMs, setupMs, stepsMs, cleanupMs}, scenarios: {<id>: {ms, steps, failed}}, slow: [{step, ms}] (the 10 slowest), report}` (`scripts/src/devcheck/heavy-detail.ts`; the file's last object; a two-user run's phases are the browser lane's, with the shared deploy wait whichever lane took it, and the iPhone lane's time is `report.json`'s `lanes.iphoneMs`); each step's own time stays in `report`'s `report.json`. `wallSec − ms.total` is the CLI's own start and the report write — and for `devcheck:local`, the local Vite and Lambda edges' start and stop and the iOS probe check after the report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

`heavy.sh` exports `HEAVY_DETAIL_DIR` (not for tsc and eslint classes or a gate's outer run, which leave nothing —
and those unset one they inherited) and folds what the command left there — `vitest-<pid>.json` lines,
`devcheck.json` — skipping a torn file. The cache's git half (`git rev-parse`, `ls-files -o`, `diff --no-renames
--name-only`, each under `timeout 5`, `GIT_OPTIONAL_LOCKS=0`) runs beside the command, never in `wallSec`. A class
that isn't a plain lowercase word gets no perf fields (it names a file); a part that comes out unparseable logs
`perfInvalid: true` in their place. `HEAVY_DETAIL=0` is per heavy.sh run: the gate drops `HEAVY_*` from its steps'
env, so their runs keep their fields.

**Samples** (`sampler.sh` / `sample.awk`; a sampler started before them prints these null until its restart, since it
keeps the old `sampler.sh` and `lib.sh` in memory but re-reads `sample.awk` each tick: _Operator steps_):

| Field                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cats.<c>.cpu`         | cores over the tick, from each process's own utime + stime (lib.sh `sb_procs`' two trailing columns; not cutime/cstime, which re-count reaped children) since the last tick, keyed by pid + start tick (a reused pid counts as new: all its own time). Null on the first tick.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `cats.unseen.cpu`      | `cg.cpuCores` minus every category: processes born and gone between two ticks (a warm tsc, a git), and the last interval of any that died since the last tick. Can dip slightly under 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sys.steal`            | cores stolen from the VM (`/proc/stat`'s steal column), logged as lxcfs serves it — the one field here that can read 0 for unknown. **0 so far, unproven:** lxcfs's cpuview hard-codes steal to 0, and whether Virtualization.framework gives the guest PV steal time is undocumented (2026-11-18 search). The host's view is `mac-load`'s `vmCpuPct`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `sys.load1`, `sys.run` | the VM's load1 and running tasks (`/proc/loadavg` — lxcfs passes the VM's through: 1266 tasks against the container's 637 threads, probed 2026-11-18).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `sys.upSec`            | the container's uptime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `net`                  | the dev origin's RTT probe: `{ageSec, dnsMs, connMs, ttfbMs, code}`; RTT ≈ `connMs − dnsMs`. One `HEAD http://<dev domain>/` after a tick, in the background (≤ 5 s), at most one per 25 s whatever `SAMPLER_INTERVAL` is, and one per 5 min after no answer (a night allowlist profile drops it: COI-SANDBOX.md); only from the sampler loop on the real board in a coi container, never the prod domain. Plain http on purpose: CloudFront answers it with its own redirect (`301`, x-cache `Redirect from cloudfront`), so no origin, S3 or Lambda request is ever made; curl runs with `-q` (no `~/.curlrc`), `--max-redirs 0` and `--proto =http`, so it can't follow it. Cost: a CloudFront request, ~86k a month of the always-free 10M (AWS CloudFront pricing; shared across the Organization's bill, so prod's and devb's traffic draw on the same 10M: arch/INFRA.md §11) — the no-fixed-cost rule. Any other answer turns the probe off (`/tmp/aperture-sampler.prev.net.off`, one `sampler.log` line) until the sampler restarts. `code: 0` with null times is no answer; null once the reading is over 90 s old (so also while the probe backs off). |

**`mac-load` rows** add `vmCpuPct`, `top`, `sim` and `jobs` (_Watchers_).

**Measured cost** (2026-11-18, interleaved A/B on the live box, quiet unless noted; medians):

- **Sampler tick:** 27 → 28 ms, +1 ms of a 30 s period (the three lxcfs reads are ~0.5 ms of it).
- **RTT probe:** 20–35 ms of CPU, measured with a cold bash, `jq` and `curl`; the loop's own run is a subshell and a `curl`. About 80–190 ms of wall time beside the tick, once per 25 s or more.
- **heavy.sh around a 1 s command:** level with detail on and off, at 1172 vs 1172 ms for a cache class and 1052 vs 1054 ms for a test class. The run's own path adds builtins only; the background git job (`ls-files -o` 38 ms, `diff` 13 ms, `rev-parse` 3 ms, about 42 ms of CPU) runs beside the command.
- **A warm `pnpm typecheck`:** `wallSec` identical (×20), end to end 538 → 553 ms. That 1.5–2.7% on the warmest typecheck, the one case over the 1% budget, ships on the maintainer's call (2026-11-18); `nice` on the background job is the follow-up.
- **The vitest `globalSetup`:** one import and one small write per process.
- **`macstats.sh`:** the same single `ps`, with one more column.

## Heavy wrapper — `scripts/board/heavy.sh [--wait SEC] -- <cmd…>`

- **Class** from the command (`case` match, shared with the hook): `test`, `test-file` (a single-file run —
  measured, no slot), `typecheck`, `lint`, `build`, `dev`, `ui`, `other` (no slot). `HEAVY_CLASS` overrides;
  `warm` is only ever set that way: `pnpm lanes start`'s cache warm (`docs/ops/LANES.md` → _Start_, step 9), whose
  `CLAUDE_PID=0` makes the event's `pid` 0 and its `branch` the worktree's (no session owns it). It isn't a
  slowdown class; since it takes the cold run off a lane's first typecheck and lint, those classes' baselines lose
  most of their cold first runs from then on.
  `HEAVY_LABEL` names the run — **never on argv** (a `pkill -f <label>` once killed the wrong process).
  `test-fast` was the class of a pre-gate-parallel `pnpm gate:fast`'s per-package runs: the `tuning.test` worker
  cap unless the caller set `VITEST_MAX_WORKERS`, not the 2-suite cap, and not a slowdown class.
- **One slot for many steps** (`pnpm gate:fast`, docs/ops/GATE.md):
  - `HEAVY_SLOT_CLASS=test|test-fast` gives the slot, and the cap, a class other than the event's. The gate's outer
    run logs `gate-wide` / `gate-narrow` but holds a `test` / `test-fast` slot. So a wide gate counts against the
    2-suite cap while the `test` history stays the suite's.
  - It can only raise a slot: any other value is ignored, and a `test` job's slot stays `test`.
  - `heavy.sh` hands its command `HEAVY_WRAPPER=<its pid>`. A step inside the run sets `HEAVY_NOSLOT=<that pid>`:
    measured and logged under its own (`gate-*`) class, with no slot. Without this, the steps' young-slot costs would
    stack in the prediction and the gate could wait on itself. The gate never takes `heavy.sh`'s 0 alone as a pass:
    the inner pass and each step (run through `scripts/src/gate/step.sh`) report their own exit codes (GATE.md).
  - `HEAVY_NOSLOT` is honoured only while that pid is an ancestor holding a live slot. Otherwise the run takes a slot
    as usual, so it is never a way past the cap.
- **Perf fields** (_History_ → _Perf fields_): the command also gets `HEAVY_DETAIL_DIR`, whose files the event folds
  in; `HEAVY_DETAIL=0` turns every perf field off.
- **ETA lookup**: a modelled class's job also gets its estimate, looked up beside the command, as the event's `eta`
  key (docs/ops/BOARD-ETA.md → _In a lane_); `HEAVY_ETA=0` turns it off. For about a second its node process
  counts in a short job's container peaks (pids, anon), not in the subtree's.
- Takes a **heavy slot** (below), runs the command in the background, and samples at 1 Hz: container
  pids / anon / current / PSI / cores, and the command's own process subtree (threads, RSS). Renews the slot
  every 30 s.
- The event's `cwd` (heavy.sh's `$PWD`, 200 characters at most) and `workers` (`VITEST_MAX_WORKERS` as the command
  starts with it, when it is a whole number; else null) say where a run ran and under what cap, so a slow run can be
  told apart from a run of the whole repo or at a lower cap. Both are core keys, kept under `HEAVY_DETAIL=0`. Two
  limits: `workers` is the cap heavy.sh hands down (after `tuning.test` below), not what a package resolved — `scripts`
  pins its own 2, `matrix.sh` sets it in the command; and a gate step's `cwd` is the checkout root, so its package is
  in the label.
- On exit: releases the slot, appends the event, prints one line —
  `heavy: test exit 0 · 27.3s · pids +312 (peak 600/4096) · anon +3100 MiB (peak 5000/18432) · subtree 290 thr / 3200 MiB · 4.1 cores · psi 0 · clean`.
- **verdict**: `pids-ceiling` (134 with peak pids ≥ 95 % of max), `cgroup-oom` (137 with an `oom_kill` delta
  — should never happen), `outside-cgroup` (137 without one: VM or userland), `throttled` (PSI full past
  `psiFullKill` or a `high` delta), `guard-stop`, `clean`.
- stdout/stderr pass straight through; the exit code is the command's (`128+sig` if signalled). INT, TERM and
  HUP stop the command's whole subtree. A background command's stdin is `/dev/null`.
- `HEAVY_DURATION=N` stops it after N s (load tests' `dev` cell); `HEAVY_GUARD=1` enforces the stop
  conditions (load tests only).
- **Container-only tuning** (`limits.json` `tuning.test`: `workspaceConcurrency`, `maxWorkers`) applies only
  in a `coi-*` container and only once measured: a setting ships only if it cuts peak anon ≥ 30 % for ≤ 15 %
  more wall time. `maxWorkers: 4` shipped 2026-11-13 **below that bar**, on the user's call: it cut anon 26 % solo /
  19 % in a pair, and was taken for the headroom and the bench's pair speed, at no wall cost on 2026-11-13 (_Results_). vitest applies
  `VITEST_MAX_WORKERS` over every config, so `scripts`' test script pins its own 2 (CI parity, `scripts/vitest.config.ts`).

## Leases

State lives on the shared mount (`/workspace/localNotes/board/`, visible from the Mac), written tmp + rename.
Every lease change runs under `flock /tmp/aperture-board.lock` — on the container's rootfs, because the whole
population is this one container (virtiofs `flock` semantics aren't worth trusting).

The board's own `dev` lease is gone (removed in session-comms, 2026-11): the dev lock is `refs/locks/dev` on
GitHub, below. History keeps its old `lease: "dev"` events for their 90 days, and `cli.ts barriers` ignores them;
`board.sh gc` deletes a leftover `leases/dev.json`.

**`heavy`** — a counting budget, one slot per running heavy job (`leases/heavy/<claudePid>-<wrapperPid>.json`;
it carries the job's `cmd`, 160 chars at most, so the log-only budget can tell a `ui` slot's three loads apart).
The decision (`lease.ts` `decideHeavy`): predicted = live pids / anon + the cost of slots younger than 20 s
(not ramped up yet, so not in the live numbers) + this job's class cost. Under soft → run. Over soft → run,
with a one-line note. **Cap** (`concurrency` in `limits.json`): a `test` job — a suite, or a wide `pnpm gate:fast`
(`HEAVY_SLOT_CLASS=test`) — finding 2 `test` slots already held is `cap-full` — every slot counts however young (a 5 s-old suite is about to take 8 cores), the cap wins
over the hard line when both apply (it names the holders), other classes and `test-file` runs are never
capped, and load tests (`HEAVY_GUARD=1` / `HEAVY_LOADTEST=1`) bypass it — and the hard-line wait too: they probe the
edge on purpose and stop themselves, so a hold would only record a false edge. Past
hard or at a full cap → with `enforce: false` run anyway and log `wouldWait`; with
`enforce: true` (shipped) wait for room or a slot, polling every 2 s, up to `--wait` (90 s — inside the Bash tool's 120 s
timeout, so the message reaches Claude), then exit **75** naming the jobs that hold the room: tell the user
rather than retry. A longer wait is `--wait <sec>` with the Bash call run in the background. (Room that frees
late in the wait still starts the command inside the same call, so with `enforce: true` give long jobs a
longer Bash timeout or run them in the background.) A slot whose wrapper died — or is a zombie (`Z`: exited, never
reaped) — is never a running job: every reader (`status`/`json`, the sampler's `heavy` count, the guard's offer and cap
count) counts live slots only, through one rule (`lib.sh` `sb_slot_live` / `sb_live_slots`), and the file is dropped
by the next acquire and by `gc`.

## Budget (log-only)

The smart cap (the 2026-11-18 smart-cap report): the load comes from
heavy jobs, not lane count (the job mix explains 72–80 % of CPU PSI's variance, the working-lane count 35–42 %), so
both budgets count **units** of about one busy core. **Log-only**: nothing reads `budget.enforce`, and no admission
or start changes; the live rules stay the cap, the hard line and `lanes.maxActive`. Numbers: `limits.json` →
`budget`, one home; the pure code is `scripts/src/board/budget.ts`, its reads and append `budget-read.ts`.

- **Job budget** — at each `heavy.sh` admission (its first decision; polls while held don't log; the guard's
  decide-only call and unslotted runs never do): `committed` = `base` 0.5 + every live slot's units +
  `lightWorking` 0.3 for each working session in the last sample (≤ `sampleFreshSec` 90 old; else 0 and
  `lightKnown: false`) holding no slot, the requester excluded. It would admit while `committed + job ≤ jobUnits / k`
  (6.5). Units: `test` (a wide gate or a suite) 3.0, `test-fast` (narrow gate) 2.5, `ui` split by its command —
  `devcheck:local` 1.5, a deployed `devcheck` 0.5, a capture 1.0 (a slot from an older `lease.sh`, with no `cmd`,
  counts 1.5 and says `guess`) — `dev` 0.75, `typecheck`/`lint` 1.0, `build` 1.5, `warm` (`lanes start`'s cache warm: tsc, then eslint) 1.0, anything else 1.0. `test-file`
  0.5 and `other` are in the block but reached by no admission yet: those runs take no slot, so they count only as
  their session's light 0.3. Written by
  `cli.ts decide-heavy` after its decision string is built, so its output is byte-identical with or without it; any
  error is swallowed. Each worktree runs its own `lease.sh`, so a lane cut before this merged logs no job events until
  it rebases.
- **Lane budget** — at each `lanes start`'s cap and pace outcome (`docs/ops/LANES.md` → _The cap_): `base` + each
  active lane's phase units (plan 0.1, build 0.4, gate 1.0, review 0.7, local 1.4, dev 0.3, pr / merged / cleanup /
  blocked 0.05, parked 0; no lane file or an unknown phase counts as build) + `newLane` 0.4 against `laneUnits / k`
  (4.5), and the live registered sessions, the hub's included, + 1 against `sessionsMax` (14: about 0.31 GiB anon
  each, the binding limit since the parallel gate). The phase units rest on 1–2 lanes each: the sampler's `phase`
  field exists to re-measure them.
- **k**, the power factor (`mac-stats.json` `.power`, a read up to 5 min old): a CPU speed or scheduler limit under
  100 % → 1.5 (`thermal`, a guess: no thermal sample exists); on battery (`battery`), Low Power Mode (`lpm`) or charge
  under 30 % (`low`: the spec's words, literal, so on AC while charging, since battery is checked first) → 1.3
  (confounded with daytime in the report); else 1.0 (`ac`); no read → 1.3 (`unknown`). Both budgets divide by it:
  5 job and 3.46 lane units at 1.3, printed to two places as compared.
- **Not yet**: one iOS Simulator job at a time (`macSimSlots` 1) — no lease marks a Simulator job, so events carry
  `sim: null`. Tokens: the budget admits more light lanes, which cost little CPU and full price in tokens; the hub's
  usage lines govern that (`docs/ops/HUB.md`).

Events (`history/events-<date>.jsonl`, UTC day):

| `scope` | Fields                                                                                                                                                                                                                                                                                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job`   | `pid, name, branch, class, label, cmd`, `unit: {as, units, guess?}`, `committed: {base, slots, light, total, held: [{pid, class, as, units}], lightWorking, lightKnown, sampleAgeSec}`, `limit, allowed, would: admit\|wait, k, kWhy: ac\|battery\|lpm\|low\|thermal\|unknown`, `actual: {verdict, wait}`, `cg: {psiCpuSome10, cpuCores, anonMiB} \| null`, `enforce, loadTest` |
| `lane`  | `branch`, `lanes: [{branch, phase, units}]`, `units: {base, lanes, new, total}`, `limit, allowed`, `sessions: {live, max}`, `sim: null`, `would: admit\|refuse`, `wouldWhy: [units\|sessions]`, `k, kWhy`, `actual: {active, cap, capResult: ok\|over-cap\|refused, pace: ok\|blocked\|over-pace\|null}`, `enforce`                                                             |

**Reading it.** `board.sh status` prints `budget (log-only): jobs 4.0/6.5 · lanes 3.3/4.5 · sessions 12/14 · k 1 ac`
under its `heavy:` line (`cli.ts budget <boardDir> [--json]`, from the board dir only: its lanes are the lane files
with a live session or a lifecycle record, without `lanes status`'s worktree check, so a lane with no lane file yet
is left out there; a Mac with no `/proc` prints no line). `cli.ts budget-report
<historyDir> [days]` answers the rollout question after a day of logs: admissions by unit, would-wait against what the
live rules held, how often CPU PSI reached the pace line (`pace.psiCpuBelow`, 40) within 120 s of a would-wait and of a
would-admit, starts the cap refused that the budget would admit (and the reverse), PSI in the 10 min after a start,
the k mix and the would-waits at k 1, and the branches whose job runs it could not see. Rollout: log a day, read the
report, re-derive the phase units from phase-tagged samples, then enforce in its own change.

## Dev lock line

`board.sh status`, the SessionStart hook and the status line's `dev:` show the real `refs/locks/dev`
(`docs/ops/CI-BOT.md` → _Dev lock_), from one cache, `board/devlock.json`
(`{v: 1, t, source: "peek" | "bot", holder: {branch, sha, expiresAt, takenAt?} | null, failedAt?, failedWhy?, failedBy?, failedFor?}`); slot B's
`refs/locks/devb` has its own, `board/devlock.devb.json`, the same shape (_Dev slots_). `devlock.sh line` prints
slot A as before, then ` · devb: free` / `· devb: <branch> (<session>) until HH:MM` once slot B has a cache; the
status line's `dev:` and `board.sh json` still read slot A only. Two writers, each for both files:

- **`scripts/board/devlock.sh refresh`** peeks read-only with the container's own credential —
  one `git ls-remote origin refs/locks/dev refs/locks/devb` for both slots, then `gh api …/git/tags/<sha>` for each held slot's holder — each call under
  `timeout` (4 s; the hook passes 2). It skips while the cache is younger than `--max-age` (60 s; `status` 30,
  the sampler 240, run every 10th tick, about 5 min, backgrounded). A failed peek keeps the old cache and sets
  `failedAt`, `failedWhy` (git's last error line, any URL userinfo stripped, `timed out after N s`, or the tag
  read), `failedBy` (the caller: `status`, `sampler`, `tower`, `hook` via `APERTURE_DEVLOCK_CALLER`, else its
  parent's process name) and `failedFor` (each caller's last failure); a good read writes the cache afresh,
  without them. The minute's wait after a failure is that caller's own (`failedFor[caller]`), however callers'
  failures interleave: another caller still asks (an older cache with only `failedAt` holds every caller for the
  minute). One broken caller —
  the COI tmux status bar, whose `#()` jobs ran with no `HOME`, so git lost `~/.gitconfig`'s https rewrite and
  credential helper and fell back to SSH (2026-11-14) — once stamped `failedAt` every minute and kept every
  other caller from ever refreshing. `lib.sh` now sets a missing `HOME` from the passwd entry (`HOME=~`) for every
  board script. A peek that finds the bot wrote while it was asking keeps the bot's write. No bot key, no token
  mint, no node.
- **The bot** (`scripts/src/bot/lock-cache.ts`) writes it on every `pnpm bot lock …`, `lock wait` poll and
  `deploy-dev` lock change.

`devlock.sh line` judges expiry at read time (the cache never stores a verdict) and names the holder's
session from `board/sessions/`: `dev lock: free` · `dev lock: flux (flux) until 14:05` ·
`dev lock: flux — EXPIRED 14:05, the next acquire takes it over` · a ` (as of 13:20, refresh failed)` suffix
once the cache is over 5 min old · `dev lock: unknown (offline, no cache)`. Test seam:
`APERTURE_DEVLOCK_SOURCE=file:<path>` stands in for GitHub (`board-cli.test.ts` → `devlock.sh`).

## `scripts/board/limits.json`

Thresholds are **fractions of the live `pids.max` / `memory.high`**, so a limit change moves nothing:
`pidsSoftFrac` 0.80 / `pidsHardFrac` 0.92 (3276 / 3768 at 4096), `anonSoftFrac` 0.60 / `anonHardFrac` 0.80
(10.8 / 14.4 GiB at 18 GiB), `psiFullKill` 15 (load-test stop), `currentGuardMiB` 1536. `classes` hold each
job class's cost (`pids`, `anonMiB`, `p95Sec`, `source`) — shipped as the 2026-10-06 bench maxima × 1.6 for the
8-worker fan-out, `measuredAt: null`, `enforce: false`; the 2026-10-13 quiet window filled them in and set
`measuredLimits`; on 2026-10-29 (the user's call) `enforce: true` shipped with `"concurrency": { "test": 4 }` — a policy
key, top-level like `tuning`, so a quiet window rewriting `classes` never loses it. The value is the CPU edge:
a 6th concurrent suite timed out (_Results_). On 2026-11-13 the cap became 2, with `tuning.test`
`{ maxWorkers: 4 }`, and `classes.test` was re-measured at that cap and `classes.ui` against a local check (the 2026-11-13 check in _Results_); the other classes and
`measuredAt` still date from 2026-10-13. Loosen or tighten it with `cli.ts barriers` data; `cli.ts staleness` then warns when the live limits differ or a class's real p95 runs 20 %
over its cost.
`lanes.maxActive` (5) is the lane cap `pnpm lanes start` enforces: a policy key, top-level like `concurrency`. What
counts as active: `docs/ops/LANES.md` → _Start_. It was set when every lane ran the full suite 4–6 times; since
`gate:fast` (2026-11-17) a lane runs affected tests locally and the full suite on GitHub, so re-measure it from a day
of `cli.ts report` and `barriers` data before raising it. `lanes.autoCompactWindow` is the lanes' `claude --autocompact` window, `lanes.selfCompact` the self-compact switch (read
from main's commit only: `docs/ops/COMPACTION-HANDOFF.md` → _Self-compact_), and the top-level `pace` block the
`lanes start` pace gate's limits (`docs/ops/LANES.md` → _Start_ step 8, _The pace gate_). `budget` holds every number
of the log-only budget (_Budget_; a missing or malformed block logs nothing and changes nothing, and `parseLimits`
never reads it, since a throw there is a fail-open grant). `watchers` holds the hub's
watchers' thresholds (_Watchers_ below).

## Hooks

Four, all fail-open, documented with their fixtures in `.claude/hooks/README.md` → _Board hooks_:
SessionStart registers and injects headroom / the dev lock line / `board.sh hub` (in the hub itself, its roadmap
reminder) / overlaps; UserPromptSubmit and Stop keep the state;
the Bash PreToolUse guard offers `heavy.sh` and, with `enforce: true`, denies a raw heavy command only at the
measured edge or a full cap (recording a `denied` barrier event, pointing at this board's `heavy.sh` by absolute
path — other worktrees have none until merge — which waits). Only a command that actually starts a runner counts:
some `&&` / `;` / `|` segment begins (after env assignments, `env`, `timeout N`) with `pnpm`, `vitest`, `tsc`,
`node`, … — `cat vitest.config.ts`, `rg -n "vitest|pnpm test"` (quoted spans are text), a heredoc body, or `pnpm add vitest` is
text, not a run — and the class comes only from the segments that run. A `bash -c "…"` / `sh -c '…'` body (a path
or `-lc` too) is unwrapped first, so the run inside it counts; `pnpm rm` / `uninstall` is package management. It misses `make` (no
Makefile here), which only costs the offer: the hook fails open;
SessionEnd marks the session gone.

## Overlaps

Every 5th sampler tick `cli.ts overlap` lists each worktree on a branch (the detached main checkout is
skipped) with its files — committed since the merge-base with `origin/main` ∪ uncommitted ∪ untracked, minus
`localNotes/` — and intersects them pairwise into `board/overlap.json`. Files nearly every branch touches
(`CLAUDE.md`, `docs/index.md`, `package.json`, `pnpm-lock.yaml`, `.claude/settings.json`, the hooks README,
`run-fixtures.py`) go on a separate "small appends" line so real overlaps stand out. `origin/main` is whatever was
last fetched; the merge-base keeps that safe.

**Real conflicts** (`conflicts.ts`): the same run merges each lane's committed head with `git merge-tree
--write-tree` against `origin/main` and against every other lane — read-only, no checkout or index — and names
the files git can't merge. A lane pair lists only files neither lane already conflicts on with main (a lane behind
main would otherwise repeat its main conflicts against every rebased neighbour). Each overlap pair carries `git`:
`conflict`, `clean` (git merges both heads; the line says so and sorts last), or `unchecked` (a shared file is
uncommitted — merge-tree sees commits only, and a working tree git couldn't read counts as all uncommitted — the
merge is pending, or it conflicts only on files a lane already conflicts on with main). Two lanes drop out of every
list but for their uncommitted files, which still overlap (a parked lane picked up again):

- **landed** — squash-merged, worktree not cleaned up: merging its head into main changes nothing, or into the
  first-parent main commit that squashed it gives that commit's tree (it would otherwise read as conflicting with
  its own squash once main moves over the same lines);
- **stale** — no commit in 7 days (`STALE_DAYS`), and not landed (a stale lane is still checked for that, on the budget the
  live lanes and their pairs left).

Cost: one merge is 26–112 ms here (2026-11-17), so every merge is cached by its two shas in
`board/conflicts-cache.json` — a run merges only what moved (a lane's commit: N merges; main moving: one per lane);
entries whose shas are no longer a head or main drop out. A run stops new merges at 10 s (5 s per merge) and
counts the rest as `pending`, picked up next run; a landed walk tries 200 main commits a run, oldest first. Merges
write objects, so they go to a scratch object dir on the container's own disk (`$TMPDIR/aperture-conflicts-*`, the
shared store as an alternate), deleted after the run — and one a killed run left, an hour on: no object, ref or lock
is added to the shared store (git may touch an existing object's mtime). A failed merge is never cached.

SessionStart injects this branch's lines, conflicts first: "merge conflict with main on 1 file: … — rebase onto
origin/main now.", "flux will conflict with you on 2 files: … (git merge-tree) — SendMessage session `flux`; whichever
merges second rebases.", then unchecked overlaps ("flux also touches 2 of your files: …; expect a rebase conflict
whichever merges second.", with "(uncommitted: git can’t check it yet)" after the files when that's why), then clean ones ("… git merges both heads cleanly today; recheck after either
commits."). `board.sh status` prints `conflicts:` above `overlaps:` (a clean pair ends `— merges clean`), then the
landed and stale lines. The tower marks each conflicting lane (TOWER.md → _Conflicts_).

## Measurement protocol

Scripts in `scripts/board/measure/`; every job goes through `heavy.sh`, so the load tests are the first
history. **Singles** run any time — the build's own gates through `heavy.sh` fill them. **Pairs, sessions and
the edge test need the quiet window.**

1. `probe.sh` — environment snapshot (limits, versions, vitest's default workers, tmux/setsid capability).
2. `matrix.sh setup` — scratch worktrees `board-matrix-b` / `-c` (detached at this HEAD, installed), so pair
   cells are real two-tree runs.
3. `matrix.sh <cell> [reps]` — 3 reps (to 5 when Δanon or Δpids spread > 10 % of the median), 20 s apart, one
   summary line per rep, a `matrix-<date>.jsonl` row per cell. A 3-rep `test` cell takes ~3 min, past the
   Bash tool's 120 s default: run cells with `run_in_background` (or a 600 s timeout). Pair and session
   cells refuse until `setup` has installed their trees. Cells (`matrix.sh list`): `typecheck` and
   `lint` cold (`tsc -b --force`, `eslint` without cache); `test`; `test-wc1`/`-wc2`
   (`--workspace-concurrency`); `test-w3`/`-w4` (`VITEST_MAX_WORKERS`) — `test` and `test-wc*` unset heavy.sh's
   tuning, so they stay vitest's default and pairs and sessions compose that; `dev` (90 s); `ui` and `ui-rpl1`
   (`measure/ui-cell.sh`: dev server + Chromium over 4 routes at phone width, `--renderer-process-limit=1`
   on/off; `PW_DIR` must hold Playwright); `pair:test+test`, `pair:test+ui`, `pair:test+typecheck`,
   `pair:dev+ui`; `two-sessions` / `three-sessions` (test → typecheck → ui per tree, trees in parallel).
4. `edge.sh --detach` — detached (progress in `history/edge-<date>.log`), adds a looping `pnpm test` instance (tuned, 4 workers, since 2026-11-13) every 30 s until a
   stop fires, a run fails (any exit but 0 / 143 — the gate was green, so the load caused it), or 12
   instances; stops them by PID (each wrapper's PID is recorded as it starts), waits for anon to settle,
   writes `history/edge-<date>-<HHMM>.json` (per step: instances launched and alive, peaks, PSI,
   `memory.events` deltas, exits; and the **head** of the first failed run's output). Refuses while any
   other session is live or was working in the last 5 min, or when it can't read the board (`EDGE_FORCE=1`
   with the user's say-so). `EDGE_CMD` swaps the job for a dry run. Expected at 18 GiB was a PSI stop at ~4–5
   instances; measured, CPU gives out first (_Results_).

**Stop conditions** (1 Hz in `heavy.sh` under `HEAVY_GUARD=1` and in `edge.sh`, all from `limits.json` ×
live limits): pids past soft → stop launching; pids past hard, anon past hard, PSI `full avg10` past
`psiFullKill` twice running, or `memory.current` within `currentGuardMiB` of `memory.high` with PSI rising →
kill children; in `edge.sh`, a run failing (any exit but 0 / 143) → stop and record.

**Cheap fixes measured before any gating:** `--workspace-concurrency=1|2`, `VITEST_MAX_WORKERS=3|4`, Chromium
`--renderer-process-limit=1`. More VM RAM only if the window shows VM-side kills.

**The quiet window** (the user schedules it; during this branch's dev-test phase):

1. Other sessions ended properly (`Ctrl+D`, `exit` — COI exports them); worktrees committed.
2. Playwright installed in the driving session's scratchpad **beforehand** (the install is a rootfs write
   burst the COI monitor can flag); `matrix.sh setup` done.
3. In the VM: `journalctl -k -f | grep -iE 'oom|cgroup|killed process'` in a tmux window; `coi unfreeze` at hand.
4. Run: singles not yet covered → pairs → `two-sessions` / `three-sessions` → `edge.sh --detach`.
5. After any 137: the user pastes back `free -g`, `cat /sys/fs/cgroup/lxc.payload.<container>/memory.events`,
   `journalctl -k | grep -i 'killed process'`, and the failed head from the edge file.
6. Fill `limits.json` (`classes`, `measuredAt`, `measuredLimits`, `tuning` per the 30 % / 15 % rule,
   `enforce: true` — it bites only past hard), the results table below, and CLAUDE.md's COI bullet.

### Results

Quiet window 2026-10-13 (18:53–19:52 PDT): every other session exited; 9 CPUs, `memory.high` 18 GiB,
`pids.max` 4096, baseline 527 MiB anon / 162 pids. Rows: matrix `history/matrix-2026-10-14.jsonl` (3 reps,
5 when the spread passed 10 %); edge `history/edge-2026-10-14-0248.json`. Δ = the job's added peak; peak =
the container's. No matrix cell saw memory pressure (PSI `full` 0, `high` 0, `oom_kill` 0); the edge peaked at PSI `full` 0.36.

| Cell                                   | Δpids (max) | Δanon MiB (max) | wall s (median) | cores (max) |
| -------------------------------------- | ----------- | --------------- | --------------- | ----------- |
| `typecheck` (cold)                     | 30          | 1023            | 13.7            | 3.3         |
| `lint` (cold)                          | 23          | 828             | 6.3             | 2.7         |
| `test` (8 workers)                     | 257         | 2476            | 32.9            | 7.9         |
| `test-wc1` / `-wc2`                    | 105 / 196   | 2393 / 2381     | 37.8 / 31.6     | 8.1 / 8.4   |
| `test-w3` / `-w4`                      | 193 / 208   | 1839 / 2116     | 32.6 / 30.2     | 6.8 / 7.2   |
| `dev` (90 s)                           | 66          | 294             | 90.9            | 3.0         |
| `ui` / `ui-rpl1`                       | 157 / 158   | 677 / 676       | 6.2 / 6.1       | 2.8 / 2.4   |
| `pair:test+test`                       | 520         | 4735            | 50.5            | 8.9         |
| `pair:test+typecheck`                  | 279         | 3011            | 34.2            | 8.0         |
| `pair:test+ui` / `pair:dev+ui`         | 271 / 213   | 2373 / 925      | 33.6 / 90.1     | 8.3 / 4.3   |
| `two-sessions` (test → typecheck → ui) | 518         | 4806            | 45.6            | 8.9         |
| `three-sessions`                       | 776         | 6616            | 66.6            | 9.1         |

**Edge** (a looping `pnpm test` added every 30 s): 1 → 3.1 GiB / 427 pids, 2 → 4.5 / 636, 4 → 6.1 / 839,
5 → 7.3 / 872, then at 6 launched (5 alive) a run **failed**: `Finances.test.tsx` timed out at vitest's 5 s
under CPU starvation, with the container at 7.6 GiB anon (42 % of `memory.high`), 1140 pids (28 %) and PSI
`full` 0.36. Anon settled back to 543 MiB.

What it means:

- **CPU is the edge, not memory or pids.** One `pnpm test` keeps ~7.9 of 9 cores busy; two saturate them.
  Past ~5 concurrent suites, jsdom tests start timing out — a flaky timeout under parallel load is
  contention, not a bug. Memory and pids never came near their lines, so the anon/pids budget (and
  `enforce`) can't see this edge — hence the `test` cap (`concurrency`: 4 from 2026-10-29, 2 since 2026-11-13, below), tracked by
  `cli.ts barriers` so it can be loosened with data.
- **CPU plus memory pressure is what breaks the app suite's waits (2026-11-09).** Beside 16 threads
  sweeping 256 MB each (container anon about 13.5 GiB, as in the gate runs that failed), 4 runs in 6
  failed one wait: opening a Flux exercise from the list outran Testing Library's 1 s (each failing test
  ran 1.5–2.2 s). CPU-only load (up to 24 busy threads) failed 0 in 23. Capping workers at 4 still failed
  1 in 6, ran about 18 % slower under that load, so the worker cap isn't the fix for this wait (it ships since 2026-11-13 for
  the pair gain, below). `app/src/test/setup.ts`
  raises `asyncUtilTimeout` to 3000 ms instead: 0 in 6 under the same load, and no change in idle
  duration (about 20 s for the app suite).
- **Three sessions' full gate + UI at once is fine** (+6.6 GiB, +776 pids, all green), just CPU-bound.
- **Test tuning, 2026-10-13: none** (answer 3's bar is ≥ 30 % peak-anon cut for ≤ 15 % more wall time).
  `VITEST_MAX_WORKERS=3` cut 24 % at no wall cost; `--workspace-concurrency=1` saved nothing and was 15 % slower.
- **Vitest worker bench, 2026-11-08** (quiet board, ~3,680 tests, 37 runs, every one through `heavy.sh`; 3 reps per
  cell, 2 for workspace-concurrency 1; no failures or timeouts). A pair is two full suites started together from two
  worktrees. Medians:

  | Workers (cap) | Solo wall s | Solo Δanon  | Pair wall s (range) | Pair Δanon  | Pair container anon peak |
  | ------------- | ----------- | ----------- | ------------------- | ----------- | ------------------------ |
  | default (8)   | 74.4        | 3.5 GiB     | 104.1 (98–116)      | 6.8 GiB     | 11.3 GiB (over soft)     |
  | 6             | 77.2        | 3.5 GiB     | 103.5 (97–117)      | 6.1 GiB     | 11.0 GiB                 |
  | **4**         | **76.3**    | **2.6 GiB** | **97.4 (95–98)**    | **5.5 GiB** | **9.9 GiB**              |

  One suite keeps 8.1–8.7 of 9 cores busy at any cap; the cap cuts oversubscription (threads 273 → 213), not CPU.
  `--workspace-concurrency=1` halves threads but gains nothing alone or on top of cap 4 (100.6 s pair). **2
  concurrent suites are measured safe** (26 pair runs, 0 failures); 3+ weren't run. Each extra suite adds ~3.0 GiB at
  cap 4 on a ~4.4 GiB base, so 3 ≈ 13 GiB (under the 14.4 hard line) and 4 ≈ 16 GiB (over it) — the 2026-10-13
  edge of ~5 suites (2,600 tests then) no longer holds. Hence `concurrency.test` 2 and `tuning.test` `{ maxWorkers: 4 }`
  (2026-11-13, the user's call, below the 30 % bar). Measure 3 and 4 suites at cap 4 in a quiet window before
  loosening. Not covered: typecheck or lint beside the suites, a busy board, CI.

- **Same-day check, 2026-11-13** (the shipped setup: cap 4, `scripts` at 2; 4,742 tests, 6 packages — `extension`, about
  80 s, is new since the bench, so walls aren't comparable to it). Solo, uncapped vs cap 4, 2 each, no other suite
  running: wall 158 / 152 s vs 154 / 147 s; subtree 367 vs 277 threads and 5.8 / 5.6 vs 4.4 / 4.3 GiB RSS; container
  Δanon 4.8 / 4.2 vs 4.0 / 3.1 GiB. A pair at cap 4: 180 / 202 s, +6.0 GiB together, peak 13.7 GiB on a 7.5 GiB base
  (15 idle sessions); a 3rd suite printed `test cap full (2/2 …) — waiting` and ran when a slot freed. So the cap
  costs no wall time today; the pair-speed gain wasn't re-measured. At that base 3 suites ≈ 16.5 GiB — past hard.
  After PR 161 cut `extension` to ~15 s: uncapped 126 s vs cap 4 113 s. The same evening, 3 other sessions' suites
  (main's heavy.sh, cap 4, untuned) ran beside a capped one: anon 14.8 GiB (past hard), PSI `full` 0.40, and the Flux
  exercise wait failed at 4.4 s against `asyncUtilTimeout`'s 3 s, the 2026-11-09 failure mode below, at 4 suites.

- **Class costs** in `limits.json` are these maxima, rounded up, except `test` (the 2026-11-13 check: +320 pids and
  155 s, the maxima; 3200 MiB, the capped solo median and a pair's per-suite share — the 4.0 GiB max carried
  neighbours' noise, and as a cost it would hold the 2nd suite at a 7.5 GiB base, a cap of 1 in practice) and `ui`
  (since 2026-11-13: one solo `devcheck:local --tier full` with no other heavy job, +276 pids, +2664 MiB anon,
  301 s, 3497 MiB subtree RSS, rounded up to 280 / 2700 / 305; was 160 / 700 / 7, the 2026-10-13 dev server +
  Chromium cell, but `ui` jobs are mostly dev checks now; `staleness` still warns, since the class's 14-day p95 (406
  runs) is +4859 MiB / +469 pids: it mixes `shot.mjs` (~0.5–0.7 GiB), remote `pnpm devcheck` (~0.5–1.5 GiB) and
  local checks (2.4–6.9 GiB, partly neighbours' noise; a `--feature` local check is unmeasured solo)); `build`
  wasn't measured.

**The warm-caches A/B** (2026-11-18, `pnpm lanes start`'s cache warm: `docs/ops/LANES.md` → _Start_, step 9). In a
scratch clone on the `/workspace` mount (the lanes' filesystem), 8 merged PRs since the lockfile's last change: the
cold arm clears the caches (each package's `node_modules/.tmp`, `packages/shared/dist`, the eslint cache) and runs
`tsc -b` then `pnpm lint` at the PR's head; the warm arm runs the warm at the PR's parent, checks the head out (only
the PR's files change, as a lane's edits do) and runs them again. Arm order alternated; every arm started on a calm
`pace.json` (CPU PSI at start median 0.25). Seconds, wall:

| PR       | cold tc / lint | the warm (tc + lint) | warmed tc (projects rebuilt) / lint | saved | net CPU vs cold |
| -------- | -------------- | -------------------- | ----------------------------------- | ----- | --------------- |
| ee4eddb0 | 35.5 / 19.0    | 46.1                 | 3.2 (1) / 3.2                       | 48.1  | +3 %            |
| a5778716 | 21.6 / 13.4    | 42.5                 | 5.4 (2) / 9.5                       | 20.1  | +34 %           |
| 78460c32 | 21.6 / 14.4    | 34.0                 | 15.4 (5) / 5.3                      | 15.3  | +56 %           |
| 1ec67c6a | 21.6 / 13.5    | 34.0                 | 2.2 (1) / 3.2                       | 29.7  | +11 %           |
| f21276b7 | 21.6 / 13.4    | 35.0                 | 13.4 (5) / 4.2                      | 17.4  | +48 %           |
| c5797521 | 30.6 / 18.0    | 36.1                 | 7.3 (2) / 8.4                       | 32.9  | +8 %            |
| ed18ecc6 | 26.2 / 13.5    | 40.6                 | 21.4 (4) / 5.3                      | 13.0  | +59 %           |
| 6304cd23 | 20.6 / 13.4    | 33.0                 | 14.4 (5) / 4.2                      | 15.4  | +51 %           |

- **Saved:** median 18.8 s of a lane's first typecheck + lint (mean 24, min 13): typecheck 12.2, lint 9.2. A
  no-change repeat is 1.2 s. Lanes' history (since 11-17) has first runs at a median 27.5 s / 18.5 s and repeats at
  5.3 / 5.6 (n = 42 / 52), so live first runs sit nearer the cold arm than the warm one.
- **Added CPU:** median +41 % of the cold run (+19 CPU-s), almost all typecheck (+44 %; lint +18 %). The bad case is
  an edit to `packages/shared`: 4–5 projects recheck after the warm anyway. The pre-set bar was +20 %; going past it was the maintainer's call, since the extra runs niced and only on a box judged calm (warm-caches `decisions.md` 15).
- **After a rebase** onto a moved main (7 real ones): tc + lint median 20.8 s against ~4 s for a repeat, so a rebase
  costs ~16 s whether or not the lane was warmed. No re-warm: the gate follows the rebase at once.
- **Safety probes**: two `tsc -b` or two `eslint --cache` at once in one checkout both exit 0, and the next run still
  catches a planted type error; a half-truncated buildinfo or eslint cache is rebuilt (exit 0), never trusted. The
  real spawn (`execFileSync` of `setsid -f bash warm.sh`) returned in 5 ms; the warm took 36.3 s, 2139 MiB subtree
  RSS, +111 container pids — `classes.warm` is 30 pids (the subtree's 25 threads; the pids delta carries neighbours)
  / 2200 MiB / 120 s.

## Retro

`pnpm board retro [--since <Nd | YYYY-MM-DD | ISO>] [--until <YYYY-MM-DD | ISO>] [--no-gh]` names what limited
throughput over a window, with numbers: the hub's duty every 2–3 days (`docs/ops/HUB.md` → _Retro_).

- **Window**: `[since, until)`, default the last 3 days to now. `Nd` counts back N × 24 h from `--until`; a bare date
  is local midnight; an ISO time needs its zone. A bad value, or since not before until, exits 2.
- **Reads**, and only reads: board history (samples, events, vm-pace, ctx — every day file from one day before the
  window to one after, in UTC and local naming, rows kept by their own time), `queue.json` asks, the usage dir's
  meter, phase log and estimates ledger, each lane's `review/` dir and `report-<lane>.md` (a live lane's worktree notes
  only, else its archive), `limits.json`, and one `gh pr list` of merged PRs (`--no-gh` skips it; a gh failure reads
  unknown). It never writes a source, `queue.json` included.
- **Writes** one file, `localNotes/retro/retro-<local date of until>.md` (tmp + rename; a same-day rerun overwrites):
  every section's table, each row a number and its source; lines that didn't parse; what isn't measured.
- **Prints** at most 8 lines: the window, sample coverage and the report path; the top 1–3 constraints; CPU; usage
  burn against an even week; an `unknown:` line when a section had no data; and the next due time as
  `"retroDueAt": "<ISO>"` (run time + 48 h, or the window's end + 48 h if that is later), for the hub to paste into `queue.json`.

| Section        | Source                                            | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CPU            | `samples-<UTC day>.jsonl`                         | core-hours by process category (`cats.<c>.cpu` × the real seconds since the tick before, clipped; a null tick or one over 300 s after the last is unmeasured, never 0), average cores, hours at or over pace `coresBelow`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Jobs           | `kind: "job"` events                              | per class: runs, failures, wall-hours, wait, median and p90 wall; load tests and guard runs out; `gate-wide` / `gate-narrow` envelopes listed after their steps; test classes split by label × checkout-relative `cwd` × `workers` (`?` before those keys)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Heavy slots    | `kind: "lease"`                                   | `barriers()` over the window: waited, gave up, denied, waited hours                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Pace           | `vm-pace-<local day>.jsonl`, lane `budget` events | each row replayed through the lane gate's `paceReasons` with today's limits; a row governs to the next or `staleSec`, the rest is "no reading"; lane starts by `actual.pace` and `actual.capResult`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Dev slots      | `kind: "devlock"`, phase log                      | per slot, five buckets that partition the window: busy (holds keyed by slot, branch and `takenAt`, unioned; a hold with no release row is busy for one lock TTL), unreleased (that hold after its TTL, to the slot's next take, else the window's end: `renew` logs nothing, so held or lapsed is unknown), idle with a lane waiting, idle with a lane in `local` / `dev`, idle with none. Waits mirror `lock-events.ts`: each `wait-start` row, and each `wait-end` from its own lock wait's start (`waitedSec`), is a span open `OPEN_WAIT_MS` past its row; a take cuts its branch's spans still open at its `takenAt` and adds its claim from `waitFrom` (else `waitSec` before its row) to its `takenAt`; spans are unioned per branch, so no time counts twice. An untaken wait's tail is an upper bound, and a wait can start earlier than the writer's `waitFrom` by up to the lock wait's first read (the `wait-start` row is stamped when written) |
| The maintainer | gh, phase log, asks                               | PR open → merged lane-hours inside the window; lane-hours in `pr` and `blocked`; asks answered (pruned after a day) and open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Review         | lane `review/` dirs                               | `round-<n>.md` count per lane, `replan` / `dev` / `rebase` chains apart; no dir reads unknown, never 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Estimates      | `report-<lane>.md`                                | the `Step · Estimate · Actual` table by phase (its `Phase` column, else words in the step): actual ÷ the estimate range's midpoint, share inside the range, minutes past its high end; one unit rule for both cells: minutes (bare, or followed by `(`, `;` or a comma and words; or `m`/`min`/`mins`/`minutes` with any words after), hours ×60 (`2 h 15 min` = 135), an actual range at its midpoint; a count (`4 runs`, `2 planned`), a per-unit form (`3 min each`), a sum, a clock time, a range with a unit on both ends (`1 h–2 h`), a unit then a dash and a number (`45 min - 2 runs`), a bare number then a comma and a number (`25, 3 rounds`) or a bare number with words after (`75 incl. fixes`) is skipped and counted by reason, as is a `Total` row                                                                                                                                                                                         |
| Usage          | `meter-<day>.jsonl`, `estimates.jsonl`            | burn per reset window (a reset is never negative burn), %/day against 100 ÷ 7, hours at or over `watchers.usage.hardPct`, the lanes' newest estimates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Context        | `ctx-<local day>.jsonl`                           | most sessions at or over 80 % in one reading; information only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**Ranking.** Seven candidates, by hours, ties in this order: CPU saturated, pace closed by load (wall-h); heavy-slot
waits, dev-slot waits, waiting on the maintainer, steps past their estimate (lane-h); usage at or over the hard line
(wall-h). wall-h is clock time; lane-h sums over lanes, so it can pass the window. Under 0.05 h never ranks (the summary then says how many were measured under it). Without
gh, the maintainer's wait is the phase log's `pr` + `blocked` and the line says so.

**Not measured**: pace refusals before a lane takes its lock and `lanes start --wait` time; asks answered over a day
before the run; step plans `lanes end` clears; CPU per job (a job event has wall time and peak cores, no CPU seconds);
tests `gate:fast --remote` runs on GitHub; PRs still open at the window's end; whether a hold with no release row was
renewed or had lapsed after one lock TTL; a hold with no release row taken over a day before the window (its row is
not read, so the slot reads idle).

The code: `scripts/src/board/retro.ts` (pure), `retro-read.ts` (the reads and the write, loaded only for `retro`),
tests on an invented board in `retro-fixture.ts`.

## Control tower

`scripts/board/tower.sh` — a full-screen board for its own tmux window (it replaces a
`watch board.sh status` window): `tmux new-window -n tower /workspace/scripts/board/tower.sh`. Keys: `q` quit ·
`1` / `6` / `2` history over 1 h / 6 h / 24 h · `←` `→` (or `h` `l`) move the readout column back / forward ·
`Esc` back to live · `r` refresh now. Node, no dependencies: `scripts/src/board/tower/`. It draws in Nord colours on the terminal's own background, like the tmux bar (painting Nord's grey over iTerm's navy read as haze).

**Panels.** Header: the dev-lock holder, its session, the countdown and the queue's `next`, then slot B's lock (` · devb …`, from `devlock.devb.json`; left out until that cache exists); gauges for anon
memory and pids (soft / hard marks from `limits.json`) and CPU against the cores. _Dev queue_, _Waiting on
you_ (an age only past a day: `1d`), the wave (a merged / open / in-flight / not-started bar, then the
unmerged items; merged ones are counted in the bar, legend and title, not listed) and _Plan_ come from
`queue.json` (below). _Plan_: dispatch's timeline, `HH:MM  countdown  kind  what (who)` by time, the
unscheduled last (`--:--`); merges and the maintainer's items bright, an item past due dimmed with `?` and dropped 2 h
after; its title is `next merge ~HH:MM` (the first `merge` with a time, `?` once past) or `n planned`.
_Sessions_: the latest sample's sessions, a row for each working one and each holding a branch, working first, then one `idle: a, b, c`
line (cut with `…`; the title counts both); a branch git can't merge ends `✗main` / `✗N` (TOWER.md → _Conflicts_). _Machine_:
CPU, memory, pids, heavy jobs and working sessions on one time axis, each bucket's peak, a sampler gap blank;
under it the event ticks, one per column by precedence — `✗` a failed suite, a red `◆` a devcheck run that ended
other than PASS, `▲` a merge, a green `◆` a PASS, `·` a passed suite — and a readout of the exact values at the
readout column. _Test failures_: the last 7 days of suites (`class: test`, not load tests) by how many other
slot-class jobs (`test ui typecheck lint build dev`) overlapped each one at any point, with the failure rate
and median wall; a failure is any exit but 0, 130 or 143 (Ctrl-C and TERM are the operator). _Activity_: what
changed in the last 24 h, not what ran — failed jobs (local only: CI checks need an API the container's token
can't read), devcheck runs that ended (`localNotes/devcheck/ledger.dev.jsonl`, slot A's browser user's `ledger.dev.web.jsonl` — one run, in flight while either lane is, its status the worse lane's (`docs/ops/DEV-CHECK.md` → _Two users_) — and slot B's `ledger.devb.jsonl`, whose runs read `on devb`; a start only while in flight),
merges, PRs opened (gh `createdAt`), heavy leases that gave up or were denied, and the dev lock taken (a
`pnpm bot deploy-dev`) as this tower saw it (kept in memory: a viewer writes no history). Passing jobs, the Vite dev server, waits and the lock freed
stay out (_Machine_ and _Status_ count the suites); `other` and `test-file` jobs take no heavy slot and show
nowhere in the tower. _Status_: the dead-row TTL proof
(slot A's full runs that ended PASS since `proofs.deadRows.since`, minus `excludedRuns`; devb's rows are another table), the overnight vitest bench
when `localNotes/bench-vitest/results.tsv` exists, `queue.json`'s age, gh, the sampler's last tick, suites in
24 h, heavy jobs now.

**Sizes.** Wide at ≥ 160 × 40: queue, _Waiting on you_ and wave across the top in thirds; history beside sessions, the
band as tall as history's full 15 rows and up to 20 for a long session list; then plan (`max(44, 26 %)` cols) |
activity | failures over status (52). Narrow at ≥ 95 × 24: one column, pairs side by side, plan beside the
wave; below that, the header and a size hint. `Ctrl-a t` opens it as a borderless full-size tmux popup
(`tools/coi/tmux.conf`). Panels shrink to their minimums
before _Activity_ drops under 4 rows; a cut list ends `+n more`. Resizing redraws (SIGWINCH).

**Reads, and what it costs.** The board's files, never `board.sh status` (which scans `/proc` and peeks at
GitHub each call): incremental tails of `history/samples-<UTC day>.jsonl` (24 h, two files across UTC
midnight; each tick compacted to a few numbers) and `events-*.jsonl` (7 days), `devlock.json` and `devlock.devb.json`, `limits.json`,
`queue.json`, both slots' devcheck ledgers and the bench files, each re-read only when its size or mtime changes. Text
from them (and from gh) is cleaned to one column per glyph: control characters dropped, tabs as spaces,
double-width glyphs (CJK, emoji) as `?`. A `cpuCores` over 2 × the cores is a bad tick (_History_) and shows
as unknown. `gh pr list` at most once a minute, a failure keeping the last list; `devlock.sh refresh --max-age 50`
once a minute (50: the cache is stamped after its peek), which rewrites both slots' lock caches — the tower's
only write, and fewer GitHub calls than a `watch` on `status`, which refreshes at 30 s. It redraws every 5 s, writing
only changed rows (no clear, no flicker), on the alternate screen; exit, Ctrl-C, TERM, HUP and a crash restore
the terminal. Measured (2026-11-07, live board, 210 × 55): first tick 18 ms, then ~6 ms wall / 4–8 ms CPU
per tick, RSS ~100–120 MiB. `tower.sh --measure` logs each tick to stderr.

**`queue.json`** (`/workspace/localNotes/board/queue.json`, schema v1). The hub owns and writes it
(`docs/ops/HUB.md` → _The hub's duties_), tmp file + rename; `scripts/board/queue.example.json` is the seed.
Only `v` and `updatedAt` are required; unknown keys are ignored; the dev queue and to-dos show in file order,
the wave grouped by state (in flight, open, not started; merged only counted) and in file order within each.

```json
{
  "v": 1,
  "updatedAt": "<ISO>",
  "devQueue": [
    {
      "branch": "",
      "session": "",
      "state": "on-dev | next | waiting | building | pr-open | ready | needs-you",
      "slot": "dev | devb (optional, dev when absent)",
      "pr": 41,
      "eta": "<ISO, on-dev>",
      "waitingOn": "<waiting, needs-you>",
      "note": ""
    }
  ],
  "autoStart": [
    {
      "branch": "",
      "order": 1,
      "class": "p0 | p1",
      "after": ["<branch>"],
      "kickoff": "<path>",
      "approvedAt": "<ISO>",
      "note": "<LOW… / HOLD… keep it waiting>"
    }
  ],
  "maintainer": [{ "text": "", "since": "<YYYY-MM-DD>" }],
  "wave": {
    "name": "Wave 2",
    "items": [
      {
        "branch": "",
        "state": "merged | open | in-flight | not-started",
        "pr": 40,
        "session": "",
        "title": ""
      }
    ]
  },
  "proofs": { "deadRows": { "since": "<ISO>", "target": 12, "excludedRuns": ["<run id>"] } },
  "plan": [
    {
      "at": "<ISO, optional>",
      "what": "",
      "kind": "dev | merge | maintainer | ci",
      "who": "",
      "you": "<optional: the maintainer's cost, 2 min | talk | 1 line + a mode; a lane's row: <n> min>",
      "eta": { "from": "<ISO>", "to": "<ISO>", "source": "measured | guess" },
      "lane": "<optional: the branch whose ETA this row waits on>",
      "done": "<optional: true, or the ISO time it finished>"
    }
  ],
  "planAt": "<ISO, when the hub last rewrote the plan>",
  "retroDueAt": "<ISO, when `pnpm board retro` is next due: the value its last line prints>",
  "planNotes": ["<what slips, what moved and why, what can wait>"],
  "mergeOrder": [{ "branch": "", "pr": 41, "note": "<optional>" }],
  "askSeq": 12,
  "asks": [
    {
      "id": "d12",
      "asked": "<ISO>",
      "text": "",
      "options": ["<a>", "<b>"],
      "pick": "<a letter, optional>",
      "lane": "<optional: the branch it is for>",
      "needsPane": "<optional: true for a go only a pane can give>",
      "pane": "<with needsPane: the window>",
      "go": "<with needsPane: the exact words>",
      "status": "open | answered | closed",
      "answer": "<a letter, once answered>",
      "answeredAt": "<ISO, once answered or closed>"
    }
  ]
}
```

`asks[]` is the hub's asks of the maintainer (HUB.md → _Asks_), written by `pnpm board asks add|answer|close`, never
by hand. Options are lettered `a`… in file order; a pane ask may have none, any other wants 2 to 6. An entry with no
`id` or `text`, an `id` not `d<n>`, a repeated `id` (the later one), an unknown `status` or bad `options` is named and
dropped; a bad `asked`, `pick`, `lane` or `answer` is named and read as absent; a `needsPane` or `explicit` that isn't
`true` or `false` is named and read as `true` (fails closed: `all ok` never answers it), and a pane ask with no `pane`
falls back to its `lane`. `askSeq` is the last id handed out, so a pruned id never comes back; answered and closed asks are pruned a
day after `answeredAt`.

`mergeOrder` is the hub's landing order for the lanes in flight, first to land first (an entry may be a bare branch name); the web tower's NEXT shows
it (TOWER.md → _Panels_). Entries with no `branch`, a duplicate branch, or a field that isn't an array are named as
problems; the tower drops the bad entries and holds nothing on them. A bare-date `since` (`2026-11-13`, in
`maintainer[]` and `followups[]`) means some time that local day and is read as its end, so an age is never overstated.

A lane's `slot` is the dev slot it's on (CI-BOT.md → _Dev slots_); an `on-dev` lane on `devb` reads `branch@devb`, slot A's stay unmarked, and any other value drops the lane as a bad write (a tower from before slot B ignores the key). Lane states: `pr-open` (`PR`) is a PR the lane opened whose checks aren't green yet, between `building` and `ready`;
`ready` (`READY`) is a PR whose check is green, waiting on the maintainer's merge; `needs-you` (`YOU`)
is blocked on a maintainer step, named in `waitingOn`. All three are hand-set by the hub: the container's token can't
read check status, and the tower on a `main` without them drops such lanes as a bad write. `plan` is the one
source for the next merge — the PLAN panel's title and the statusline (`statusline-board.sh`, from the tower's
`board.line`) both take the earliest `kind: merge` item not done with an `at` no more than 2 h past, the statusline
after the tower's derivation (a row whose PRs merged is done: TOWER.md → _Board freshness_) — and the hub rewrites it
at every event; a `plan` item without `what` or with an unknown `kind` is dropped and named; one whose `at` isn't a
whole ISO date-time (a real date, minutes or seconds, an optional `Z` / offset; not a bare `22:40`, a date,
` PST` or fractions) is kept unscheduled and named, so the statusline's `date -d` can't
read it differently. A `queue.json` that won't parse leaves the tower on its last good plan while the
statusline reads the new file. No `plan` is an empty plan, not a problem.

The plan-table fields (the web tower's NEXT, TOWER.md → _Expand_) are all optional, and a file without them reads as
before. `you` is what the row costs the maintainer (a lane's row as `<n> min`: it is that dev ticket's estimate, [dev-lane](../areas/calibration/dev-lane.md)); `eta` is the window the row finishes in (`at` stays its start,
its sort key and the statusline's time), `measured` from board history or a `guess`; `lane` names the lane whose ETA
the row waits on, so the tower can mark it slipping; `done` strikes it (`true`, or the ISO time it finished, which
the expanded view sets against its due as est vs actual). A `done` row leaves the PLAN panel and the next merge. `planAt` is when the hub last rewrote the plan; `planNotes` its
notes on the whole. A bad value in any of them (a loose time, `to` before `from`, an unknown `source`, a `done` that
is neither, a `lane` that isn't a branch name, a `planNotes` that isn't a list of text) is named as a problem and
dropped; the row stays. The hub rewrites them at every lane ETA report. `retroDueAt` is when the next retro is due
(_Retro_); the brief's last line reads it, and a bad value is a problem that leaves the rest of the file read.

A wave item's named `pr` fills a missing title from gh, and gh's `MERGED` for it upgrades the item to merged
but never downgrades one; an item with no `pr` takes the number and title of an open PR on its
branch, never a merged one (a reused branch name would carry an old PR). The age shows amber past 30 min, red past 2 h. A malformed
file keeps the last good parse on screen and names the problem; a missing one prints the seed's `cp` line.
`excludedRuns` is for full runs that don't count toward the TTL proof (a purge, a cap hit) — the ledger can't
tell.

**Proof frames.** `scripts/board/tower-capture.sh <dir>` runs the tower on the fixtures
(`scripts/src/board/tower/fixtures/`, a fixed clock) in a private tmux server at 210 × 55 and 100 × 50,
presses `6`, `←`×12 and `2` (failing if no frame draws within 10 s), and writes each frame as ANSI text (`cat` it in a truecolor terminal), SVG and
PNG (headless Chromium from `~/pw`, else ImageMagick, whose SVG renderer drops braille); `--live` captures
the real board instead. `tower.sh --once <cols>x<rows>` prints one frame without a terminal; `--no-gh` skips
`gh pr list` (live, the minute's `devlock.sh` peek still runs; `--fixtures` skips both).

**The web tower.** http://localhost:6183 reuses the data half (`source.ts` → `TowerState`) with its own
derivation and lane files: `docs/ops/TOWER.md`. This terminal tower stays as its fallback.

## Watchers

Four no-AI loops the hub runs in the background (`docs/ops/HUB.md` → _Watchers_): each writes its board file every
tick and **exits only when the hub should wake**, so the hub spends nothing while they're quiet. They source
`watch-lib.sh` (on `lib.sh`), read every threshold from `limits.json` → `watchers` at startup (an edit takes effect at
the next restart), and exit **78** naming the key when one is missing or malformed — no built-in defaults, so a number
has one home. A bad argument or env override is exit 2. **One copy each**: a watcher takes an `flock` on fd 8
of `<board>/<watcher>.lock` before its first state write (`wl_singleton`, waiting up to 2 s) and writes its pid to
`<watcher>.pid`; a second copy exits **73** naming the holder, which it does only when `/proc/<pid>/fd/8` is the lock;
a lock held by anything else ("held, but not by the pid on file") is **75**, so a 73 always means a copy runs. The
kernel drops the lock with its last descriptor, so a dead copy's lock and pid files are simply taken over. The tick's
`sleep` starts with `8>&-`: a copy stopped by pid would otherwise leave that sleep holding the lock for up to a tick.
The other children are short (`jq`, `tee`, `date`; the blind meter's scan of two meter files, ~1 s), and the
2 s wait rides out most of them; one still running makes the new copy's 75. A lock or pid file that
can't be opened or written, or `flock` failing, is **74**. History files are named by local day with local-offset `t`. A
`mac-load` row is `{t, mac, cpus, memFreePct, vm, power, vmCpuPct, top, sim, jobs}`: `t` is `mac-stats.json`'s own
UTC stamp (it repeats while the Mac agent is stale), `mac` the Mac's load 1/5/15, `cpus` its cores, `memFreePct` its
free memory, `vm` the **VM's** load5 from `/proc/loadavg` as a JSON string (lxcfs passes the VM's through — not the
container's, as this said before 2026-11-18), and `power` the agent's power object (`docs/ops/TOWER.md` → _Mac stats_:
AC or battery, charge, Low Power Mode, thermal). From the agent too (`vm.cpuPct`, `top`, `sim`; null from one older
than them): `vmCpuPct`, the VM process's %CPU on the Mac (macOS `ps` `pcpu`, a decaying average over about a minute;
100 = one Mac core) — the host's view of how much CPU the VM got, which `sys.steal` can't show; `top`, the Mac's 5
busiest process names by summed %CPU (≥ 1; basenames cut to 32 printable ASCII characters — the Mac's app names reach
the board's history, untracked); `sim`, whether a Simulator device is booted (`launchd_sim`) or `xcodebuild` runs.
`jobs` is the container's own read of the mailroom's shared folder (`.hostjobs/` beside the real board's checkout, else
`APERTURE_HOSTJOBS`; null without it): `{ios, fx, other, queued}`, the jobs the Mac took (a `results/<id>/` dir) with no
`result.json` yet and an id stamped in the last 15 min, by lane name (`…Z-ios-…`, `…Z-fx-…`; docs/ops/MAILROOM.md →
_Lanes_), plus the inbox's waiting entries. Tests: `scripts/src/board/watchers.test.ts`
(PATH shims for `sleep` and `date` drive a file clock over a fake cgroup, loadavg and meter dir).

| Watcher                        | Reads                                                                                                                                       | Writes (board dir)                                                                                                     | Exits                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `pace-watch.sh`                | cgroup `{cpu,memory}.{stat,pressure}`, `/proc/loadavg`; `{pace-control,stop,queue,mac-stats}.json` and `.hostjobs/` (all of them read-only) | `pace.json` every minute, `idle-fired` and `stop-fired`, `history/{vm-pace,mac-load}-<day>.jsonl` and `pace-watch.log` | 3 trip, 0 recovered, 5 trigger, 4 hot 1 h, 6 idle + ready, 12 stop |
| `usage-watch.sh [--hard-only]` | `localNotes/usage/meter-*.jsonl` (the two newest)                                                                                           | `usage-now.json`, `meter-stale-fired`, `usage-watch.log`                                                               | 7 soft stop, 8 hard stop, 13 meter blind                           |
| `context-watch.sh`             | the same meter files                                                                                                                        | `ctx.json`, `ctx-alerted.json`, `meter-stale-fired`, `history/ctx-<day>.jsonl`, `context-watch.log`                    | 9 urgent, 13 meter blind                                           |
| `merge-watch.sh`               | `history/events-*.jsonl` (the two newest; `merged` rows), `ran/<id>`                                                                        | `merge-announced`, `ran-announced`, `merge-watch.log`                                                                  | 10 merged, 11 a Mac line ran                                       |

**pace** samples every `intervalSec` (60) and averages the last `windowSamples` (5); nothing trips below the gate's
`pace.minSamples` (3). Calm → **trip (3)** on anon avg ≥ `tripAnonMiB` (10800) or memory PSI full > `pace.psiMemFullMax`
(1) at once, or on cores avg ≥ `tripCores` (8.5) or CPU PSI avg ≥ `pace.psiCpuBelow` (40) held `tripCpuHoldSec` (300).
Hot (the hub's `pace-control.json` says so, with `since`) → **trigger (5)** when load5 is under a held lane's
`load5Below`; **recovered (0)** once `recoverMinSec` (600) past `since` with load5 < `recoverLoad5Below` (12) and anon
avg < `pace.anonMiBBelow` (9000); **hot an hour (4)** at `hotExitSec` (3600). **Idle (6)**: calm, load5 <
`idleLoad5Below` (8) and anon avg < `idleAnonMiBBelow` (8000) held `idleHoldSec` (600), from `idleFromHour` (07) to
midnight, at most once per `idleEverySec` (1800), and an `autoStart` lane is ready (its note doesn't start `LOW` or
`HOLD`, and none of its `after` lanes is still in `devQueue` or `autoStart`). The four `pace.*` keys are the start
gate's own, so the gate and the trip move together; the gate's `coresBelow` (7.5) sits under the trip on purpose — a
start needs headroom, a trip needs a real overload. Every hold restarts with the watcher (the earliest CPU trip after a
restart is ~8 min). An unreadable cgroup, PSI or loadavg reading skips the tick — no `pace.json`, no history — so the
start gate fails closed on the stale file rather than reading a stand-in 0 as an idle box. `pace-control.json` is read
once a tick: missing is calm; empty or unparseable (a write caught mid-way) keeps the last tick's view; a `since` that
isn't a whole epoch at or before now (a fraction floors; milliseconds, a string) counts as 0 — hot since 1970, so the
first judged tick exits 5 if a trigger matches, else 0 (readings under the recovery lines) or 4. A file without a string
`state` counts as unreadable (the start gate refuses it too), and a trigger without a numeric `load5Below` never matches.
**Hard stop (12)**, checked first each tick, before any reading: `stop.json` `stopAt` (whole epoch seconds, or `null`
for off; its own file, written only by `pnpm board stop HH:MM|off`, so a hand rewrite of `pace-control.json` can never
drop it) is ten minutes away (`STOP_LEAD`, 600 s, in the script beside `away.ts`'s
`STOP_LEAD_SEC`), or up to an hour past (a watcher down at the time still wakes the hub), once per `stopAt`
(`stop-fired` holds the last one fired; an unwritable one exits 74, never 12 again on every restart). A `stopAt` that
isn't a positive number never fires.

**usage**: the account % is the max weekly `used_percentage` among meter rows from the last `freshSec` (600): a stale
session reports an old value, a fresh row the live one. ≥ `hardPct` (60) → 8, else ≥ `softPct` (58) → 7, checked every
`intervalSec` (60). After a soft stop the hub restarts it with `--hard-only` (the soft line would re-fire at once);
`APERTURE_USAGE_SOFT` / `_HARD` in the env override the lines. No fresh row is quiet while nothing works (overnight,
the normal state); `usage-now.json`'s `at` shows the last reading's age. A row of the wrong shape (a torn line, a
non-string `ts`) is dropped alone.

**The meter gone blind (13**; `wl_meter_blind`, both meter watchers): a dead status-line logger would leave 7, 8
and 9 unable to fire. A tick with no reading exits 13 when all four hold: a live session is `working` (`sessions/*.json`
`state`, its `pid` and `pidStart` alive — the hub's own session counts: its logger dying is the same failure); such
ticks have added up to `freshSec` since this copy's last reading (ticks, not the clock, so a VM paused overnight doesn't
fire on resume before the loggers write, and a reading resets them); the newest **usable** row in the two newest meter
files is `staleSec` (7200, in each watcher's block) old, or there is none — usable is usage's numeric weekly %, or
context's `ctx` object and string `name`, so healthy rows that lack them don't count as fresh, and the row's own UTC
offset sets its age; and `meter-stale-fired`, one epoch shared by both watchers, is not within `staleSec` (garbled or
in the future counts as never), so an outage wakes the hub once per `staleSec`, a restart included. The line is
`HH:MM METER STALE last usable row MM-DD HH:MM, working: <names>` (or `no usable row in the two newest meter files`); an
unwritable marker says it and exits 74. Known limits: a session interrupted mid-turn stays `working` until its next
prompt (Stop hooks skip interrupts), so a really blind meter can wake the hub overnight, once per `staleSec`; a sign-in
with no weekly window reads as blind for good (the hard stop is blind there too); `pnpm usage doctor` passes when rows
land without a weekly %; a `staleSec` above a day fires early (the scan covers two files).

**context**: every `intervalSec` (300), each session's latest fresh row: tokens = input + cache creation + cache read,
pct = tokens / `windowTokens` (1M, the lanes' model's window), sorted into `ctx.json`. A session at ≥ `urgentPct` (50)
exits 9 unless `ctx-alerted.json` stamped it within `realertSec` (6 h); only the sessions alerted now are stamped.
`flagPct` (40) is the tower's warn line; the watcher only checks it sits at or under `urgentPct`.
`APERTURE_CTX_WINDOW` / `_URGENT` in the env override (not `WINDOW`: GNU screen exports it). A tick with no session
in `ctx.json` is blind by the rule above (13), with context's own usable test and its 300 s tick.

**merge** (`merge-watch.sh`, tests `merge-watch.test.ts`): the one watcher with no `limits.json` keys — its 30 s tick is
a constant, as nothing about it is a threshold. Each tick it reads the `merged` rows the main sync appends
(`docs/ops/TOWER.md` → _Main sync_) and the Mac lines' markers (`docs/ops/HUB.md` → _Mac lines_), and exits **10**
when a PR merged (one `HH:MM MERGED PR <n> <sha7> at HH:MM "<title>"` line each; marker lines ride along) or **11** when
only a marker landed (`HH:MM RAN <id> exit <n>`); **74** when a state file it keeps can't be written (a restart
would announce the same again), **78** with no `jq`. Once each: `merge-announced` keeps the announced shas (the last
200), and a missing one is the first run, which seeds it with every sha already there and says nothing;
`ran-announced` keeps `<id> <mtime>` for every marker still on disk (the week's prune bounds it, so none drops out
and is said again). A marker is read only when its name matches `ran.ts`'s `RAN_ID`, it is a plain file (no symlink)
of at most 8 bytes, and then only its first 4 bytes, under a 1 s `timeout` (the open too: a FIFO never blocks it),
as a 1–3 digit number; anything else waits a tick (a write caught mid-way), then reads `RAN <id> unreadable`, its
content never printed. Markers a week old are deleted at start. A torn line, a bad sha or a non-numeric `pr` is
dropped; a title or time loses its control bytes. Every other `events-*.jsonl` reader keeps to its own `kind` (`job`,
`lease`, `devlock`, `budget`), so a `merged` row passes them by.

**The phase logger** (`phase-log.sh --once`, tests `phase-log.test.ts`) is no hub watcher: it never exits to wake
anyone. The sampler's loop runs it every tick in the background, skipped while the last pass runs, under `timeout 25`
with its stderr to `phase-log.log`. What it writes and its failure rules: `docs/ops/USAGE-METER.md` → _Phase log_.

## Script-shape rules (COI monitor)

The monitor reads every process's argv (`docs/ops/COI-SANDBOX.md`, `localNotes/code-on-incus/APERTURE-ANALYSIS.md`).
Everything here: never reads `/proc/*/environ`, never `xargs` over `/proc`, no `python`/`perl`/`ruby`/`node` one-liners (heredocs
only; `awk`, inline or `-f`, isn't on the monitor's list), no `ps | grep` sweeps (it reads `/proc/<pid>/stat` itself), kills by PID, keeps
labels off argv, and has no `/curl` or `/wget` on any command line. Subagent prompts that run these scripts
carry the same list.

## Operator steps

- **Hooks before merge:** `.claude/settings.json` registers them from the main checkout, so until merge they
  run only from a paste into the main checkout's `.claude/settings.local.json` (read-only in the container)
  with the worktree's absolute hook paths. Remove the paste after merge, or every hook runs twice.
- **Status line:** two lines appended to `~/.claude/statusline-command.sh` (container-local) source the
  snippet from the main checkout, else the worktree.
- **Perf fields, after merge** (_History_ → _Perf fields_): the hub runs `scripts/board/board.sh sampler restart` from
  the main checkout and restarts `pace-watch.sh`; the user re-runs the Mac stats install line (`docs/ops/TOWER.md` →
  _Mac stats_ → _Install_) so the agent writes `vm.cpuPct`, `top` and `sim`.

- **Watcher locks, after merge** (_Watchers_ → one copy each): once `/workspace` is on the new main, the hub stops each
  of its four running watchers with its background task's own stop and starts them again: a copy started before the
  merge holds no lock, so a new one beside it would not be refused (`timeout 65m` rolls each within the hour anyway).

- **Phase logger, after merge** (_Watchers_ → the phase logger): the hub runs `scripts/board/board.sh sampler restart`
  from the main checkout; until then the running sampler keeps its old loop and nothing is logged.

## Known limitations

- **Perf fields after a merge:** the running sampler logs `sys`, `net` and `cats.*.cpu` as null, and the `mac-load`
  rows lack their new keys, until the restarts in _Operator steps_; a worktree's job events carry the new fields once
  it is rebased past their merge (heavy.sh runs from the worktree).

- CPU-inferred state (no hooks yet) misreads a session waiting on the model as idle.
- Session identity relies on `CLAUDE_PID` in the Bash env (observed, undocumented, Claude Code 2.1.296) and
  falls back to walking `/proc` to the nearest `claude` ancestor; hooks always walk.
- The first sampler started wins the lock; after this lands, `board.sh sampler restart` from the main checkout
  so it runs main's code. Edit `sampler.sh` / `lib.sh` only through a rename (`sed -i`, write-then-`mv`) —
  overwriting a file in place under the running sampler has killed it once. The lock is taken with `flock -w 5`,
  so a `status` / `json` / SessionStart probe (a microsecond hold) never costs a `start`; `start` confirms the
  lock within 1 s or says `sampler: did not start — see sampler.log` (exit 1), and `sampler_running` probes with
  `flock -w 0.2` — only the sampler keeps the lock that long — so a live sampler costs `status`/`json` 200 ms. Tests point the lock and pid file elsewhere
  (`APERTURE_SAMPLER_LOCK`, `APERTURE_SAMPLER_PID`).
- On the Mac there is no `timeout` (coreutils), so `devlock.sh refresh` doesn't peek there and `board.sh status`
  shows the container's last cache, marked stale once it's 5 min old.
- The cap only sees suites that hold a slot: a raw `pnpm test` (not under `heavy.sh`) takes none, so 2
  wrapped suites plus raw ones can still pass the edge. The guard's deny at a full cap closes only the case where 2 wrapped suites already run.
- `edge.sh` maps the throttle regime; pids exhaustion is container-wide, so other live sessions can abort —
  hence the quiet-window precondition.
