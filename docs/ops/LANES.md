# Lanes — one branch, one worktree, one session

A **lane** is one feature: one branch, one worktree at `.claude/worktrees/<branch>`, and one Claude session in a tmux
window, all named after the branch. It is born at kickoff with `pnpm lanes start` and gone at cleanup with
`pnpm lanes end`. Lanes report to the one hub, named in `scripts/board/hub.json` (`docs/ops/HUB.md`). Both commands run from the main checkout (`/workspace`), so main's code always runs them. Code:
`scripts/src/lane/`.

```
pnpm lanes start <branch> [--kickoff <file>] [--over-cap "<reason>"] [--wait[=<min>] | --over-pace "<reason>"]
pnpm lanes end <branch> [--force-abandon "<reason>"]
pnpm lanes status
```

Exit codes:

- 0: done
- 1: failed midway (says what was rolled back and what is left), or a failed fetch or GitHub read (nothing changed)
- 2: usage or a bad name
- 3: refused, with nothing changed
- 75: refused for now (cap full, the pace gate busy, deploy still running, the main checkout busy): wait or act, then rerun

`status` prints the active lanes against the cap, then the Mac's `mac:` power line (battery, Low Power Mode,
thermal; `docs/ops/HUB.md` → _Lanes on battery_), then the log-only budget's `budget (log-only): lanes … · sessions …
· k …` line (`docs/ops/SESSION-BOARD.md` → _Budget_).

**Names.** `^[a-z0-9][a-z0-9-]{0,62}$` (the mailroom's rule). Not `main`, `master`, `dev`, `devb`, `test` (the heavy
guard would read `pnpm lanes start test` as a suite), or the hub's `hub.json` name. Such a name is safe in a path, a
tmux target and an unquoted zsh word. The window name is the session's board name and its `SendMessage` address
(`board.sh` `me_ident`), so it must be unique.

## Start

It refuses, changing nothing, on any of these:

- a bad name
- a missing, empty or over-256-KiB kickoff
- not running in the main checkout
- no tmux session to open the window in
- tracked changes in the main checkout, or a branch checked out there (untracked paths are only listed)
- a branch of that name, locally or on origin
- an existing worktree path or lifecycle record
- a window of that name
- **the pace gate** (exit 75): the container is busy, the pace file is missing or stale, or a lane started too
  recently (below)
- **the cap** (exit 75): it names every active lane and its phase
- **the main checkout busy** (exit 75): another `lanes start` or a sync-main (a `lanes end` finishing, or
  `pnpm board sync-main`) held the main-checkout lock past its 120 s wait (below)

**The pace gate.** Before the main-checkout lock, start reads `<board>/pace.json`, which the hub's pace watcher
(`scripts/board/pace-watch.sh`, `docs/ops/SESSION-BOARD.md` → _Watchers_) rewrites every minute, the hub's `<board>/pace-control.json`, and
`<board>/lane-last-start.json`. It starts only when all of these hold, else it refuses with exit 75 and one line naming
each reason:

- `state` is `calm` in `pace.json`, and in `pace-control.json` when that file is there. The watcher exits on a trip
  and its last `pace.json` still says calm until it goes stale, while the hub's file says hot at once; so a control
  file that is there but won't parse (a hot mark caught mid-write) refuses too
- the averages are under the limits: `avg.cores` < 7.5, `avg.psiCpu` < 40, `avg.anonMiB` < 9000, and `psiMemFull`
  (the latest memory-PSI reading, the watcher's own memory trip) at most 1. `load5` isn't judged: it counts
  I/O-waiting tasks here and sat at 12 or more in a third of calm samples (2026-11-17)
- the watcher has at least 3 `samples`, its own floor for tripping: just after a restart the "average" is a minute or
  two
- the file is fresh: `heartbeat` at most 180 s old (and at most 60 s ahead)
- the last start was at least 120 s ago (a junk or future stamp is ignored, so spacing never blocks for good)

The limits are `scripts/board/limits.json` → `pace`, each falling back to the default above. The watcher reads the
same `psiCpuBelow`, `psiMemFullMax`, `anonMiBBelow` and `minSamples` for its trip, recovery and floor, so the gate and
the trip move together; its own trip lines (cores 8.5 against the gate's 7.5) are `watchers.pace`. A missing, stale or unreadable `pace.json` **fails closed**: a dead watcher is the silent failure the
gate exists for, and `--over-pace` always goes past it, so the hub is never stranded; the line names the watcher to
restart. The board dir moves with `APERTURE_BOARD_DIR`, and no watcher writes anywhere else, so a start against
another board dir needs `--over-pace`.

- `--wait[=<min>]` polls every 30 s for up to `<min>` minutes (default 5, at most 30), logging the reasons once each
  time they change, then starts, or exits 75 with the last reason. It waits before the checks under the lock (the
  cap, an existing branch or record), so a wait can end in one of those refusals. The install follows the wait, and a
  foreground tool call dies at 600 s, so run a `--wait` start in the background.
- `--over-pace "<reason>"` skips the gate, logs what it would have refused on, and keeps the reason in the lifecycle
  record (`pnpm lanes status` shows it). It and `--wait` together exit 2.
- Inside the lock, just before the claim, start checks again, so a start that raced another past the first check
  never lands inside its spacing: with wait time left it goes back to waiting, else it exits 75 with nothing changed.
  Right after the claim it writes `lane-last-start.json` (`{v, at: epoch s, branch}`); a start that later rolls back
  keeps it, since its install load was real. A failed write only warns: spacing is advisory, and an unwritable board
  dir must not block every start.

**The main-checkout lock** (F155). From the dirty check through `worktree add`, start holds
`/tmp/aperture-main-checkout.lock` (`APERTURE_MAIN_LOCK`; `scripts/src/board/main-lock.ts`), as sync-main does from
its dirty check through its switch. Before it, `lanes end`'s sync-main could move `/workspace` mid-start: the fetch
failed with "cannot lock ref", or the switch on an `index.lock`, rolling back with a misleading message. It is
`flock(1)` on an fd the process keeps, released when it exits, so it never goes stale. It lives on the rootfs like
`lib.sh`'s locks, since one container is every session that can race. A wait says so at once. Every `git fetch` here
(start's, sync-main's, end's PR-head fetch) times out after 60 s, and start's `ls-remote` after 30 s, by SIGTERM,
which git cleans its lock files up on. In start or end that is a refusal naming the timeout (exit 1, nothing changed);
sync-main's own run at the end of either only warns, like any sync-main failure there. With the Mac on battery under 30% or in Low Power
Mode and 3 lanes already active, start prints a `note:` with the ≤ 3 advice and still starts.

Then it runs these steps, each registering an undo:

1. Claims the lifecycle record (`O_EXCL`, so two starts can't race) and stamps `lane-last-start.json`, under the
   main-checkout lock with steps 2–3.
2. Detaches the main checkout at `origin/main`'s sha, read once: every later step uses that sha, so another session's
   fetch mid-start can't split the base.
3. Runs `git worktree add --no-track -b <branch> .claude/worktrees/<branch> <that sha>`. If it fails after git made the
   branch, a branch still at that sha is taken back too.
4. Checks the worktree's `.git` reads `gitdir: ../../../.git/worktrees/<branch>`, before the install, so a pre-2.48
   git fails fast.
5. Runs `CI=true pnpm install` in the worktree.
6. Copies the kickoff to `<worktree>/localNotes/kickoff.md`.
7. Opens `tmux new-window -d` in the worktree, named `<branch>`, and records the window and pane ids.
8. Types `claude -n <branch> '<constant prompt>'` into that window's shell. The prompt only says "Read
   docs/ops/FEATURE-WORKFLOW.md first, then localNotes/kickoff.md, and follow both. The kickoff is for this lane,
   written by the hub." — the workflow doc first, since nothing loads it on its own. Without `--kickoff` no prompt
   is typed, so the session reads the doc itself (CLAUDE.md → _Feature workflow_). **No kickoff text ever reaches an argv**: COI reads every process's argv,
   and a kickoff quoting the safety rules would kill the container. The window starts a shell, not Claude, so
   `tools/coi/tmux-restore.sh save` finds Claude as the shell's child. No permission flag: sessions here start in
   bypass mode anyway (the maintainer dropped `--skip-permissions`, 2026-11-15). The line carries
   `--autocompact <tokens>`, from `scripts/board/limits.json` → `lanes.autoCompactWindow` (300000 since 2026-11-19, since
   cost per turn rises with context; 500000 before; so a long lane compacts on its own; 0 drops it; a value outside 100000–1000000 is noted and defaulted). A
   flag, not the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env var: the PreCompact hook's handoff fork
   (`docs/ops/COMPACTION-HANDOFF.md`) would inherit an env var and, resuming a transcript just under the window, compact
   itself; the fork's own argv carries no flag (inference: unmeasured until a lane's first compaction, whose
   `precompact.log` line should show no `skip reason=fork`). 2026-11-17 probes on 2.1.327 (`claude -p`, filler files, a
   100k window) compacted at the window less about 20k with `trigger: "auto"`, by the flag, the env var and
   `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` alike. `tools/coi/tmux-restore.sh` keeps the flag when it relaunches the lane.
9. **Warms the caches** (`scripts/src/lane/warm.ts`): when the box is calm by the pace gate's rules, bar the
   spacing this start just stamped, runs the worktree's `scripts/board/warm.sh` detached (`setsid -f`, the
   worktree's copy, since bash reads a script as it runs and step 12 moves the main checkout). It runs
   `pnpm typecheck`, then `pnpm lint`, each under `nice`, in one `heavy.sh --wait 0` slot of class `warm`,
   labelled `warm:<branch>`, stopped after 300 s (`WARM_MAX_SEC`, whole seconds; heavy.sh logs that stop as exit 0 with
   `stop: "duration"`, and `warm.log` names the step it cut), so the lane's first gate finds `tsc -b`'s buildinfo and eslint's
   cache warm (the measurement: `docs/ops/SESSION-BOARD.md` → _Results_ → the warm-caches A/B). `CLAUDE_PID=0`
   leaves the job with no owner, so its event names the worktree's branch, not the hub's session. Output goes to
   `<worktree>/localNotes/warm.log`. A box that isn't calm (an `--over-pace` start on a hot box, a missing or
   stale `pace.json`) skips it, saying why in the start's output and in `warm.log`; a full box at the slot is
   `heavy.sh`'s exit 75 and a `gaveUp` barrier. **It yields:** within about a second of a live heavy slot running in
   the worktree or under it (the lane's gate, a typecheck under `heavy.sh`), it stops its own `heavy.sh`, which
   stops the running step's whole tree (exit 143), so two `tsc -b` or two eslint runs don't share a cache. Not
   seen: a bare `pnpm typecheck`, or a `heavy.sh` still waiting for its slot (no slot file yet; it would wait
   only past the hard line, which the warm's own cost rarely decides on a box that was calm). Never re-run after a
   rebase: the gate follows the rebase at once, so there is no idle window to fill (the A/B's rebase arm). A
   failed spawn, or a checkout with no `warm.sh`, only warns.
10. Writes the board lane: phase `plan`, step `kickoff sent`, after clearing a past same-name file (`writeLane` would
    carry its PR number on).
11. Waits up to 20 s for Claude's own registry (`~/.claude/sessions/<pid>.json`, never the `.key` files) to show a
    session named `<branch>` in the worktree. This only warns.
12. Runs sync-main in-process (`docs/ops/TOWER.md` → _Run it_): `/workspace` to `origin/main` again, and the tower
    restarted when its code is stale. A failure only warns.

A failure in steps 1–8 runs the undos in reverse (kill the window by id, `git worktree remove`, the safe
`git branch -d`, which works because the branch is still at the main checkout's HEAD, and drop the record), then names anything
left behind. The script never force-deletes. Steps 9–12 never roll back a live session. Because the install is in
it, a caller gives it a **600 s timeout** or runs it in the background.

**By hand**, only when `lanes start` can't run:

1. `git fetch`, then `git switch --detach origin/main` in `/workspace`.
2. `git worktree add --no-track -b <name> .claude/worktrees/<name> origin/main` — a plain branch name (`EnterWorktree`
   would add a `worktree-` prefix) and no upstream, so a bare `git push` can't target `main`.
3. `CI=true pnpm install` inside the worktree, so it has its own real `node_modules` — never a symlink to the main
   checkout's (running pnpm through one rewires the main checkout).

**Relative worktree paths.** Worktrees are created with relative paths (repo config `worktree.useRelativePaths` +
`extensions.relativeWorktrees`; needs git ≥ 2.48 on both the container and the Mac — an older git refuses the repo
outright), so one checkout works from both sides: worktrees live under the workspace mount, where the Mac reaches
them too, and a command handed to the maintainer runs from the worktree's Mac path. By hand, check the new worktree's `.git`
reads `gitdir: ../../../.git/worktrees/<name>` (step 4 above is the script's own check). If the container is ever rebuilt with an older git, upgrade
it (git-core PPA) before touching worktrees.

**The cap.** `scripts/board/limits.json` → `lanes.maxActive` (5: 2 dev slots, 2 full suites). A lane counts as
**active** when all of these hold:

- it has a worktree under `.claude/worktrees/` on a branch (`board-matrix-*` scratch excluded)
- its lane file isn't `parked`
- it has a live session or a lifecycle record. A live session is a `board/sessions/<pid>.json` that isn't `gone`,
  whose pid is alive and has the same start tick.

So a stale worktree with no session doesn't count. `--over-cap "<reason>"` goes past the cap and keeps the reason in
the lifecycle record (`pnpm lanes status` shows it). The cap is counted before the claim, so two starts racing at
one below it can both pass: accepted, as one hub starts lanes.

**The budget beside it (log-only).** At the cap's outcome — a refusal, or once the in-lock pace check has decided —
start prints one `budget (log-only): lanes <now>+0.4/<allowed> · sessions <n>/14 · k … → would admit|refuse` line
and logs one `kind: "budget"`, `scope: "lane"` event, from these same active lanes (`docs/ops/SESSION-BOARD.md` →
_Budget_). It never changes the outcome; a lost `--wait` race logs on the pass that decides, and a start refused
before the lock (the first pace check, a `--wait` that runs out there) logs nothing.

## End

Without `--force-abandon`, it goes ahead only when all of these hold:

- `gh pr view <branch>` is `MERGED`
- the local branch holds nothing the PR lacks: its head is the PR's, or an ancestor of it (the PR head moved on
  GitHub, fetched into `FETCH_HEAD` to check). Checked with or without the worktree, so `end` never drops a worktree whose
  branch holds work the PR lacks.
- main's `Deploy` push run for the merge commit is green. A run cancelled by a later merge is followed to the newer
  run (`deployFor`, `tower/derive.ts`); an older merge is looked up by its sha, then through the runs created since.
  Still running exits 75, and so does no run within 10 min of the merge; failed or not found exits 3.

`--force-abandon "<reason>"`, on the user's word, skips only those gates. In both modes it refuses when:

- the worktree has uncommitted files (never forced)
- its `localNotes/` holds a top-level `mac-cleanup.txt` or `lane-end.txt`, which the archive record would overwrite
- the branch holds a live dev lock (`pnpm bot lock release` first)

Then:

1. Copies the worktree's `localNotes/` to `/workspace/localNotes/archive/<branch>/` and compares the two trees by path,
   size and sha256 (a symlink by its target). A mismatch exits 1 with nothing removed. An existing archive is never
   overwritten: it is reused only when it is this lane's (recorded) and still matches, or an unclaimed copy (no
   `lane-end.txt`) that matches; with no `localNotes`, the recorded one is kept and an unclaimed one fits when it
   holds only this command's two files; anything else goes to `<branch>.<n>/`. The destination goes into the lifecycle record, so a rerun writes
   to this lane's archive, never an older same-name lane's.
2. Writes `mac-cleanup.txt` (the Mac line) and `lane-end.txt` (PR, merge sha, or the abandon reason) into the archive.
3. Runs `git worktree remove` (never forced; a refusal stops here, and a rerun resumes).
4. Records the lane's measured time (`pnpm usage lane-times`, one at a time, 2 min at most, a wait of up to 30 s for
   another included; `docs/ops/BOARD-ETA.md` → _Lane time_), so give `end` a 600 s timeout or run it in the background.
   A failure only warns: the next run picks the lane up. Skipped for an abandoned lane.
5. Closes the window **by its recorded id only**, before the record that names it goes. That happens only when the
   tmux server's pid and start time match the record and the window still carries the lane's name. Otherwise it
   closes nothing and says why; a failed close is reported, never a failed end. A window is never looked up by name.
   It closes at once only when the command provably runs in another window; in the lane's own window, or when it
   can't tell (no `TMUX_PANE`), the close is delayed 90 s (`tmux run-shell -d 90`), so the kill can't cut the run off
   and the session can still send `[merged]`.
6. Clears the board lane and the lifecycle record.
7. **Prints the maintainer's Mac line, never runs it** (below).
8. Runs sync-main in-process (`docs/ops/TOWER.md` → _Run it_): `/workspace` to `origin/main`, and the tower restarted
   when its code changed. A failure only warns. It runs last, so the delayed close in the lane's own window can cut
   only this short; a cut mid-restart can leave the tower stopped (`board.sh tower start`).

A rerun after the worktree is gone skips steps 1–3 and prints the line again.

**The Mac line.** One `&&` chain from `cd <mac-repo>`:

- first, for a branch admitted to the `dev` environment (`docs/ops/CI-BOT.md` → workflow changes), the admission's
  DELETE by its id, which the command read (100 a page), plus the listing that shows it went. When the read failed,
  or the branch wasn't on the page and more exist, it uses
  CI-BOT.md's by-name form instead, which removes nothing for a branch that was never admitted. It goes first because
  it is the security half, and a failed delete would stop the chain.
- then `git branch -D <branch>` (hard-blocked for Claude; squash merges make `-d` refuse) **for any branch the hub's
  wave-end `pnpm bot prune-branches` would keep** (`docs/ops/CI-BOT.md` → _Commands_): `end` asks prune's own rule
  (`verdict`, `bot/prune.ts`). Prune deletes only a branch with one merged PR whose head is its exact tip, so the delete
  is printed for an abandoned lane, a tip behind the PR head, a name reused across PRs, or an unreadable PR list. It is
  left out when the branch is already gone (the repo is the Mac's own, through the mount).

With neither, nothing is printed, and `mac-cleanup.txt` says so.

It is zsh-safe: every word with `? * [ < ! { }` is single-quoted (the one exception is the `<mac-repo>` placeholder,
printed with its note when `.local/mac-root` is missing), the branch goes through `shq` (`scripts/src/shq.ts`: bare
when only `[A-Za-z0-9_./-]`, else single-quoted with `'` as `'\''`; a JSON string literal inside the by-name jq
filter), and gh runs as `GH_PAGER=cat gh`. The command
writes it with stdout and `fs` only, so no hook sees it. **Relay it by `SendMessage` or point at `mac-cleanup.txt`.
Never paste it into a Bash command**: the force-delete text on a command line is denied by `gh-safety-guard.sh`. For
the same reason, an abandon reason must not quote the delete command.

## State

| What                       | Where                                                                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase (the tower reads)    | `<board>/lanes/<branch>.json` (`docs/ops/TOWER.md` → _Lane files_)                                                                                                                                                                                               |
| Window identity, the start | `<board>/lifecycle/<branch>.json`: window and pane ids, the tmux server's pid and start time, base sha, kickoff path, over-cap and over-pace reasons, the archive `lanes end` chose. Its own directory, because `writeLane` rebuilds a lane file from known keys |
| The cap                    | `scripts/board/limits.json` → `lanes.maxActive`                                                                                                                                                                                                                  |
| The pace gate              | `<board>/pace.json` (the hub's watcher), `<board>/pace-control.json` (the hub's state), `<board>/lane-last-start.json` (the last start), `scripts/board/limits.json` → `pace`                                                                                    |
| The end record             | `/workspace/localNotes/archive/<branch>/` → `mac-cleanup.txt`, `lane-end.txt`                                                                                                                                                                                    |

**Legacy lanes.** A lane started before these commands has no lifecycle record. `lanes end` still archives
(recording a bare record for the archive), removes and prints, but leaves the window for its owner to close.
