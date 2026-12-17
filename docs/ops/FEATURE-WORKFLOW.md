# Feature workflow — the phases every feature runs

Every feature runs the same eleven phases, in a lane (`docs/ops/LANES.md`) that reports to the hub
(`docs/ops/HUB.md`). Root `CLAUDE.md` → _Feature workflow_ keeps the rules every session needs and each phase's
must-dos; this is the how-to. **Read it at kickoff, again before each of phases 8–11, and after any compaction** —
nothing loads it on its own, so `pnpm lanes start --kickoff`'s first prompt opens it before the kickoff.

## Talking to the user: through the hub only

The rule — no phone pings, no asking in the pane, every need as `[ask-maintainer]`, the user's pane words relayed
as `[info]` — and its message shapes live in `docs/ops/HUB.md` → _Messages_, _Checkpoints_. The one other shape is an
autonomous lane's decision choice, an `[ask-hub]` (_Two modes_). What the rule means here: in a
lane, "ask the user", "tell the user" and "hand the user" anywhere in the docs mean an `[ask-maintainer]` to the
hub, with the options and the lane's pick or the exact one-line Mac command; the answer comes back as `[relay]`.
Which hub messages count as the user's approval, and where a go no relay can give is typed — the hub's pane for a
`CLAUDE.md` / `.claude/` edit, which the lane sends as a patch and never makes itself; `<branch>`'s pane for the
rest: `docs/ops/HUB.md` → _Approval_.

## Two modes

The user names the mode; collaborative is the default.

- **Collaborative.** Claude stops at decision points: Plan's model, Plan's questions, the execute, review findings
  that need a product call or add scope, the review's stop-and-ask, a review item only
  live state can settle or a lens that couldn't run, an effort above `high`, and the dev all-clear.
  Each is one `[ask-maintainer]` (findings as a list), and the lane waits for the hub's `[relay]`.
- **Autonomous (only when the user says so).** The lane never stops for the user or hands a decision back, bar a large
  design choice, an important product call and the asks no hub can settle (all below). It decides what is already
  settled, or cheap to undo and unseen, and talks the other choices through with the hub, which settles them or puts a
  large one to the maintainer with a phone ping. The mode's name alone means all of this (the maintainer, 2026-12-16;
  until then the lane made every decision itself).
  - **Sort a choice in this order:** the maintainer's, then the lane's, then the hub's. Where two fit, the earlier one
    wins; in doubt whether it is the maintainer's, it is marked `large`; what fits none is the hub's.
  - **The maintainer decides** a large design choice — one costly to reverse once merged: a stored shape or key, an
    API, MCP or extension contract, a new dependency, service or recurring cost, a design other than the kickoff's —
    and an important product call — one that changes a flow the user already uses, drops or reshapes what the
    kickoff asked for, or sets a default the user meets daily that `PRODUCT.md` doesn't settle. What the kickoff or a
    `[relay]` already decided isn't asked again; what only the plan settled is, so phase 3's ask lists the plan's
    large choices too, open or not. The lane sends `[ask-hub]` with that question marked `large` and which of these
    it is; the hub judges it (in doubt it is one) and puts it to the maintainer with a phone ping, and the answer
    comes back as `[relay]` (`docs/ops/HUB.md` → _The hub's duties_ → _An autonomous lane's asks_).
  - **The lane decides, with no message,** what the plan, a doc, a convention or the surrounding code already
    answers, and any choice that is cheap to undo and changes nothing the user sees or another lane builds on: a
    name, a file layout, a test's shape, the order of work, a finding that is a real bug or a convention break (fix
    it), a false one (drop it, with the reason) or a real S3 not worth fixing (the same), the lenses and the Plan
    model as `docs/ops/REVIEW.md` → _Picking lenses_ and phase 2 fix them. It makes the best call from `PRODUCT.md`,
    the plan, and real day-to-day use (`docs/product/EvaluatingChanges.md`), then acts. A dropped S1 or S2 still gets
    its second reader (`docs/ops/REVIEW.md` → _Merge_ 6).
  - **The hub settles** a choice with two or more defensible answers that none of those settle, when it changes
    what ships (behaviour, scope, a contract) or departs from the plan: Plan's open questions, a review's product
    calls and added scope, a real S1 or S2 left unfixed, new scope (build it now, or "not now" as a noted follow-up),
    a change of approach mid-build. The lane sends `[ask-hub] <branch> — <choice>` with the options, its pick (made
    the same way) and why, and what waits on it. The hub may ask back; its answer is `[settled]`, the hub's own
    decision and never the user's approval (`docs/ops/HUB.md` → _Approval_).
  - **Asks are batched at the natural points:** Plan's open questions as one `[ask-hub]` (phase 3), a review round's
    product calls and added scope as one list (phase 6), anything else when it comes up if work waits on it, else
    with the next of those. A list of questions at one point is one message, but each question is settled on its
    own: the hub answers the rest without waiting for the `large` ones.
  - **While an ask is open** the lane carries on with whatever doesn't depend on it and builds nothing that does:
    its pick is not an answer. One with unbuilt work behind it holds phase 6, so round 1 reads the whole build; any
    open one holds phases 7 and 10, and a review's list is answered before its round closes. With nothing left to do
    the lane releases a dev lock it holds (→ hub `[lock]`; it redeploys on the answer), then writes
    `pnpm board lane blocked --step "waiting: <two or three plain words>"` — never the ask's own text, which stays in
    `decisions.md` (COI and the shell read a Bash line) — with no `--needs` (a hub ask doesn't need the user, and one
    the hub passes on shows from the hub's `asks[]`), then its phase again on the answer, unless a `[hold]` still
    stands. A `[hold]` leaves the ask open. A maintainer who doesn't answer changes nothing: the lane stays blocked on
    that piece, and neither it nor the hub makes the call for being slow.
  - **No hub can settle** the review's stop-and-ask, a review item only live state can settle or a lens that
    couldn't run, and an effort above `high`: each stays an `[ask-maintainer]` (`docs/ops/REVIEW.md` → _Round 2 and
    later_, _Merge_, _Launching_), as does a go only a pane can give (`docs/ops/HUB.md` → _Approval_).
  - **Log every decision** — the lane's own, Plan answers, each ask as it is sent, each `[settled]` and `[relay]`
    on receipt and before acting on it — in the worktree's `localNotes/decisions.md`: what came up, what was
    chosen, who settled it (lane, hub or maintainer), why, and how to undo it. Present the log at the end of
    development; the PR body summarises it. Parking is only allowed _as_ a logged decision, never a quiet "ask
    later".
  - **"Build it, autonomous" is the execute.** The review takes no round count: its lenses come from what the diff
    touches and its rechecks from what it finds (phase 6). Lenses or a recheck named in the kickoff are added, never
    taken away.
  - **Every plan opens with _Operator steps_** — the exact one-line Mac commands, in order, each marked before Build
    / at dev test / at PR / at Cleanup (a `.github/workflows/` branch's push, which the bot can't do, and a
    `.github/` branch's admission to the `dev` environment, only when Claude asks for them — phase 8; its removal at
    Cleanup — phase 11). The pause before Build is the only planned one.
  - **Blocked anyway** on what only the user can give (a user-only command, a fact only they have; an undecidable
    call is an `[ask-hub]` first, above): `[ask-maintainer] <branch> — <need>` to the
    hub, with the command or the options and a pick, and the lane file's `--needs … --cmd|--link`. A block the
    user isn't needed for (another lane, a stuck environment) is `[blocked]` instead — one message per block,
    never both. Carry on with whatever doesn't depend on it.
  - **Dev test is Claude's after the push:** run `pnpm devcheck --tier full --feature <the feature's scenario>` (it
    waits for the deploy itself; a branch with no scenario of its own runs without `--feature`), Read the screenshots.
    A green full run with zero leftovers, every _Feature coverage_ row `pass`, `off dev`, `needs you` or `deferred`
    (under _This feature_ and _Other scenarios_ alike; an `owed` one needs its own run's report as well:
    `docs/ops/DEV-CHECK.md` → _Own run_), `pnpm gate:ci` green on the head sha, plus that review is the
    all-clear (phase 9). On
    `DEV_CHANGED_MID_RUN`, main won: read the merged PRs, rebase, gate (a rebase that resolved conflicts also gets
    the recheck: `docs/ops/REVIEW.md` → _After a dev fix or a rebase_), `pnpm bot push --after-rebase` (a
    `.github/workflows/` branch: the user's push), `pnpm bot deploy-dev` again, rerun.
  - **Finished:** `[pr-open]` to the hub — or `[pr-ready]` when the mailroom was unreachable, then the hand-off line
    in its own `[ask-maintainer]` — in the shape `docs/ops/HUB.md` → _Checkpoints_ gives, and the report below.

**No hub** before the kickoff, or a hub that drops mid-run: `docs/ops/HUB.md` → _Missing hub_.

## Lane status and checkpoints

At the checkpoints marked **→ hub** — kickoff (2), the dev lock taken, queued or released (8, 10), blocked, PR open
(10), merged (11) — the lane sends one short `[tag] <branch> — facts` message to the pinned hub address (`docs/ops/HUB.md` →
_Checkpoints_, _Approval_).
At those same checkpoints, and at each phase change between them, it also writes its lane status file —
`pnpm board lane <phase> [--step …] [--needs … --link|--cmd …]`, from the worktree — which the web tower's NOW and
NEEDS YOU read (`docs/ops/TOWER.md` → _Lane files_); a `[blocked]` or `[ask-maintainer]` is also `--needs` with the
command or link.

Where the lane now waits for the hub after `[pr-open]` — with the lane file just written, the tree clean, no
background task or agent running, no ask of its own still open, no dev lock held, and its context past 150k tokens
(its `tokens` in `/workspace/localNotes/board/ctx.json`, a file modified in the last 10 min; stale or missing, no
request) — its `[pr-open]` ends "self-compact next" and its last tool call may be
`bash scripts/board/self-compact.sh request`; a refusal changes nothing. Not yet after an `[ask-maintainer]`, nor at
a later wait: a hub reply that lands mid-compaction is unmeasured. How it works and what it checks: `docs/ops/COMPACTION-HANDOFF.md` →
_Self-compact_.

**The lane file carries the estimate.** Right after Plan, the lane writes its step plan with
`pnpm board lane plan --files <n> --holds <n> [--ui] [--ios] [--infra] [--stacked]`, which takes each step's range and
the PR time from finished lanes like it; at every phase change after, a plain `pnpm board lane <phase> --step …`
accrues the time each step took and predicts the rest again, and a fresh `--files` replaces the inputs when they move (`docs/ops/TOWER.md` → _Lane
files_). A re-plan of one piece stays in its phase: `plan` means the whole lane starts over, and drops its PR number,
progress and time spent. The tower reads lane files directly — a step bar, `PR ~HH:MM–HH:MM`, the next ask — so
status needs no extra hub message (the checkpoints stay).

## Phases

1. **Worktree** — `pnpm lanes start <branch> [--kickoff <file>]` from `/workspace`: the worktree off `origin/main`,
   its install, and the lane's window and session named `<branch>` (`docs/ops/LANES.md` → _Start_; by hand only when
   it can't run).
2. **Plan** — the `Plan` agent; collaborative: `[ask-maintainer]` for the model, with `fable` as the pick;
   autonomous: `fable` unless named. **One Plan per lane**, plus one per re-plan (`docs/ops/REVIEW.md` → _The pick_,
   _Stop and ask_): a review fix pass, a dev fix or a rebase runs under the lane's plan, whatever its file count. The plan takes `docs/ops/PLAN.md`'s shape (full or light), passes `pnpm plan-lint` and gets one `plan-reviewer` and one `plan-link-checker` pass, side by side, before `[kickoff]` (_After Plan_ there; the two checkers are on a 5-lane trial, F419, whose tally the `[kickoff]` carries). The plan drafts the feature's **dev-test matrix**: rows of entry point (UI, API,
   MCP, iOS, …) × case, nominal and edge, walked through the edge-case checklist (empty/max/invalid, cancel, repeat,
   survives reload, neighbour unaffected, ownership). Each row is proven on dev through its own entry point (`ios`
   rows on the Simulator, `docs/ops/IOS-CHECK.md`), covered off dev by a named test (only a failure dev can't produce,
   or one whose path a dev-proven row of the same scenario already runs, named in its `why` — no test-only switch in
   shipped code), or _Needs you_. The feature's scenario encodes it and is then its source of truth
   (`docs/ops/DEV-CHECK.md` → _Rows_). A UI change also lists the iOS plan probe points (`near`/`scan`) inside the
   changed area and moves them in the same PR, regenerating `tools/mailroom/bench/plans.json` with
   `pnpm sim-bench:plans`; `pnpm ios-probe` is the backstop, the Simulator the proof (`docs/ops/IOS-CHECK.md` →
   _Probe check_). The plan also carries a **step plan**: build, the review (round 1 with its lenses, plus a recheck when serious findings are likely), dev test and PR, each with an
   **ETA range** from measured history, never a guess (guessed ETAs ran 2–4× long, 2026-11-14): the phases and the PR
   time `pnpm board eta-lane --files <n> --holds <n>` prints, quoted as printed; the PR time is never the phase ranges
   added up (docs/ops/BOARD-ETA.md → _Lane time_). With too few finished lanes it prints none: the plan's ranges are then guesses, marked `?` in `--plan`. The plan also carries an **Unknowns**
   list: every fact the work depends on about an outside tool, OS, platform, version, API, limit or price, each
   _searched_ (`search-specialist` on `sonnet`, its sources named), _probed_ (a local probe or the installed tool's
   own source settled it, how named), or marked _run-only_ with the reason neither can settle it — "none" written out
   when there are none. A text rule to search first wasn't enough: a lane once spent hours of trial CI runs on a
   platform-version fact one search answered. The same holds past Plan: before spending a run or an iteration on a
   failure the environment caused, search it first, and add what the search found to the list. Right after Plan, the
   lane writes the step plan and its ranges to its lane status file (below), then records its **usage estimate** on
   the plan's numbers: `pnpm usage estimate --lane <branch> --lines <n> [--ui] --lenses <a,b,…>` (lines: source,
   tests and docs together; `--ui` when it touches `app/` or `extension/`, as the fit counts it; the lenses phase 6
   will run; `docs/ops/USAGE-METER.md` → _Ledger and score_). A re-plan records it again. A change under `.github/`
   is planned for here, never found at PR time: its user steps — the `dev` admission, once, before the first deploy
   (phase 8), and for `.github/workflows/`, which the bot can't push, every push, again after each fix commit or
   rebase (phases 8 and 10), each sent only on the lane's ask; and the admission's removal, sent when
   `pnpm lanes end` prints it, whoever ran it (phase 11) — go in the plan's _Operator steps_ at times the user is
   around, and the `[kickoff]` leads with it (`docs/ops/HUB.md` → _Checkpoints_).
   **→ hub:** `[kickoff]` — what, areas
   touched, open questions, the Unknowns, mode, the step plan, the usage estimate (its inputs, point and range).
3. **Questions** — collaborative: `[ask-maintainer]` with each question's options and a pick. Autonomous: answer the
   lane's own, send the rest as one `[ask-hub]` with each question's options and a pick, and log every answer with
   who settled it (_Two modes_).
4. **Build** — only on the user's "execute". When asking for it, give a rough estimate of how many files the change
   will touch — a gauge of size, not a commitment — and the lenses the review will run. While building, after each
   section run the touched files' tests (`vitest run <file>`) and a typecheck.
   **A bug fix carries a fail-to-pass test**: one that fails for the bug's own reason on the code before the fix and
   passes on the branch. A bug fix is any change meant to correct behaviour already on `main`: a whole lane, or one
   fix inside it (a defect a dev test turns up included: phase 9). Run it red before the fix is written (or with the
   fix's lines undone by hand, never through the shared stash). The PR body (`localNotes/pr-<branch>.md`, started
   now: the review reads it) names the test and the commit it went red on — `origin/main`'s sha, or the branch's when
   the test needs the branch's own code — in a line that starts `Fail-to-pass:`. Where no such test can exist
   (behaviour only a real device shows, config or infra with no unit), that line says why and names what proves the
   fix instead: a dev-check or _Needs you_ row, the deploy run phase 8 names, or a plan matrix row run by hand. The
   tests lens holds round 1's diff to it, `review-fixes` each later fix it rechecks (`.claude/agents/review-tests.md`,
   `.claude/agents/review-fixes.md` → _Its test_); a dev fix that `docs/ops/REVIEW.md` → _After a dev fix or a
   rebase_ lets skip `review-fixes` has no lens on its test, so its `Fail-to-pass:` line is the lane's own record.
5. **Gate** — `pnpm gate:fast` (`docs/ops/GATE.md`): full typecheck and lint, then the tests the branch's diff can
   reach, each step under `heavy.sh` by itself; it runs a package's whole suite, or all of them, when its rules say so,
   and prints why. Its exit code is real (`pipefail` if piped). The full suite runs on GitHub on every push (phase 8);
   `pnpm gate:fast --remote` (GATE.md → _`--remote`_) keeps the tests off the container: typecheck and lint here,
   the tests' verdict from GitHub's run for the pushed, clean `HEAD`, the local tests when there's no such verdict.
   It pushes from phase 5 on, so **every `pnpm bot push` gets the public-content scan first**
   (`docs/ops/PUBLIC-CONTENT.md` → _What enforces it_).
   `pnpm gate:fast --full` locally only to reproduce a red Branch run a single file can't, or when GitHub is
   unreachable. Nothing goes to a subagent on a red gate.
6. **Review** — read `docs/ops/REVIEW.md` first: the lens map, the merge, the finding shape and the escalation
   rules live there.
   - **Round 1, parallel.** On the committed, gate-green diff, launch together the read-only lens reviewers its
     paths call for (`docs/ops/REVIEW.md` → _Lens map_, _Picking lenses_).
   - **One list, one pass, one gate.** Merge every lens's findings into one deduped list ranked S1–S3
     (`localNotes/review/round-<n>.md`), trace each suspected serious one, fix real bugs and convention breaks in one
     pass, run the gate once, commit. Findings that need a product call or add scope: collaborative → one
     `[ask-maintainer]` with the list; autonomous → one `[ask-hub]` with the list (_Two modes_).
   - **Round 2 and later** recheck only the fix diff, and run while a round finds something serious or leaves an
     S1/S2 unfixed, or when its fixes bring a lens back (when, and which lenses rerun: `docs/ops/REVIEW.md` → _Round 2 and later_). Serious again
     (unless the review stops and asks, below) → fix, gate, commit, next round on that fix. Minor only → fix, gate,
     commit, done, unless the fixes bring a lens back.
   - **Stop** when a round has no serious finding, leaves no S1/S2 unfixed and its fixes bring no lens back; stop and ask, in either mode, as `docs/ops/REVIEW.md` →
     _Round 2 and later_ says (the round cap, no fewer serious bugs, a twin).
   - A serious finding in round 2 or later that the fixes didn't cause is a **lens gap**: recorded in the report and
     sent to the hub (`docs/ops/REVIEW.md` → _Lens gaps_).

7. **Ready for dev** — once the review has stopped with no serious finding open (or the stop-and-ask is answered),
   every picked lens ran, and nothing is held open (`docs/ops/REVIEW.md` → _Merge_ 1 and 5; an autonomous lane's open ask: _Two modes_): committed on the feature branch (one commit after the build, one
   per round's fixes), `gate:fast` green, PR body current. An agent-rule patch is asked for here, before phase 8
   (`docs/ops/HUB.md` → _Agent-rule edits_).
8. **Dev test** — first make sure the branch sits on the latest `origin/main`; if main moved, read the merged PRs and
   rebase (CLAUDE.md → _Claude behavior_), then re-run the gate (and the recheck, after a rebase that resolved
   conflicts: `docs/ops/REVIEW.md` → _After a dev fix or a rebase_; a conflict in the hub's agent-rule commit:
   `docs/ops/HUB.md` → _Agent-rule edits_). An agent-rule patch that turns up now is asked for at once, or, once
   the lane holds a dev lock, after the dev run ends (same section). Then a green
   `pnpm devcheck:local --tier full --feature <its scenario>` (`docs/ops/LOCAL-CHECK.md`) — a red one is fixed before
   the lock, a green one proves nothing about dev.
   - **Before the first `pnpm bot push` (with `--remote`, before every one since phase 5), scan for publication.** The repo is public, so a push publishes; an amend
     or a later force-push doesn't recall it. Check the branch name, every commit message and the diff against
     `origin/main` against `docs/ops/PUBLIC-CONTENT.md` — the judgment half; the identifier and identity checks are
     `pnpm bot push`'s own. Phase 10 scans the PR text again.
   - Then `pnpm bot push` — every push starts the full suite on GitHub (the `Branch` workflow; GATE.md); start
     `pnpm gate:ci --wait` in the background beside the dev steps. A red one is a gate failure: fix, `gate:fast`, the recheck
     (`docs/ops/REVIEW.md` → _After a dev fix or a rebase_), push.
     A branch with no dev deploy (nothing deployed changes) waits for it here.
   - `pnpm bot deploy-dev`: it takes a dev slot's lock (slot A only when the branch touches
     iOS paths), which stays held through dev testing — `pnpm bot lock renew` before it runs out (**→ hub:** `[lock]`
     taken until when, ETA). Slots and locks: `docs/ops/CI-BOT.md` → _Dev slots_, _Dev lock_.
   - **Another branch's lock means wait, never work around it:** the refusal prints two messages — send them at once,
     once each (**→ hub** `[lock]` queued, and the holder's session when the board names it) — then the
     `pnpm bot lock wait` the refusal names (`--any` when both slots are held) in the background wakes you when it
     frees or lapses (exit 0 → `deploy-dev` again; 75, still held after 45 min → tell the hub who holds it and until
     when). Etiquette and the named dev order: `docs/ops/HUB.md` → _Lock etiquette_.
   - **`.github/` branches.** A branch that changes `.github/` is dispatched on its own ref, and the `dev`
     environment admits it only by name: the first time, the admit command goes to the user **before**
     `pnpm bot deploy-dev` — else GitHub refuses the deploy job and the run is wasted (`docs/ops/CI-BOT.md` →
     _Commands_ → workflow changes). One that changes `.github/workflows/` is also pushed by the user (the bot has
     no `workflows` permission) — send the user, from the worktree path, `git push -u origin <branch>` with the admit
     command `&&`-chained after it the first time (after a rebase, `git push --force-with-lease -u origin <branch>`),
     again after every fix commit, since the branch head must be the dispatched commit. **A `.github/workflows/`
     branch never skips this phase:** PR checks never run the deploy workflows, so a green `dev` deploy run is the
     only proof they even start. The one exception is a branch whose only workflow change is `ci.yml`. Its own Branch
     and PR runs start that file, and `deploy-dev.yml` never calls it, so a dev deploy proves nothing more. The
     first main run's `check` (`deploy.yml`, `fixtures_only` among its inputs) is watched to green after the merge
     instead (`ci-offload`, 2026-11). For a changed reusable workflow, check who else calls it
     (`scripts/src/workflow-permissions.test.ts` checks caller permissions).
   - **A dispatch that fails in `Deploy stacks` with `explicit deny in a service control policy`** means the branch
     changes a shape dev's freeze holds still: the user opens the freeze for it (`docs/ops/CI-BOT.md` → _Kill
     switch_ → _Opening the freeze_), asked through `[ask-maintainer]`.
   - Also send the user `code <Mac worktree path>`, to read the code directly, and a short checklist of
     what matters most to test on dev for this feature: a handful of items, not the review checklist.
   - **Then run the dev check yourself**, each run after counting recent runs on both slots
     (`docs/ops/DEV-CHECK.md` → _Dev slots_) — `pnpm devcheck --tier full --feature <its scenario>`, plus a
     `scenarios/<feature>.ts` whose rows encode the plan's matrix (`docs/ops/DEV-CHECK.md` → _Rows_); the report keeps
     the feature's rows apart from every other scenario's — and Read its screenshots; `ios` rows need the Mac awake —
     an unreachable Mac leaves them _Needs you_ with the reason, never a failure (`docs/ops/IOS-CHECK.md`); what they
     turn up goes through phase 9's rule.
   - Autonomous: a `.github/workflows/` branch's push and a `.github/` branch's admission are the user's
     (operator steps, else `[ask-maintainer]`); everything else is Claude's.
9. **Dev feedback** — collaborative: `[ask-maintainer]` for how dev testing went. **Every defect a dev test turns up
   — the headless agent's oddity, the user's repro, a devcheck row — is a bug to fix:** "pre-existing" decides
   only where (this branch when it's the same surface, else its own small PR), never whether; triage by reading the
   code path or reproducing, never "automation artifact" or "by design" unverified. A fix for a defect already on
   `main` carries its fail-to-pass test (phase 4). Fixes go back through the gate
   (plus the fix-diff recheck: `docs/ops/REVIEW.md` → _After a dev fix or a rebase_), then back to dev (phase 8). Repeat until the all-clear. The all-clear needs
   `pnpm gate:ci` green on the head sha (the full suite), every row of the feature's matrix proven on dev, covered off dev, or listed under _Needs you_, and every other
   scenario's row likewise (_Other scenarios (regression)_) — a row the report shows `fail` or `skipped` is untested
   (a `deferred` slow row counts like off dev, with `ios-standalone`'s caveat: `docs/ops/DEV-CHECK.md` → _Slow
   tier_; an `owed` row is unproven until its own run's report: _Own run_ there), whatever the status line says. Autonomous: the all-clear is the green full run with every row so.
10. **PR** — a pending agent-rule patch blocks it, and the hub verifies the branch's agent-rule commits
    (`docs/ops/HUB.md` → _Agent-rule edits_). A bug fix's PR body carries its `Fail-to-pass:` line (phase 4). On the
    all-clear, scan the PR title, body and the report against `docs/ops/PUBLIC-CONTENT.md`, then
    `pnpm bot lock release` (**→ hub:** `[lock]` released), `pnpm bot push`, then `pnpm mailroom open-pr`
    (`docs/ops/MAILROOM.md` → _Using it_; **→ hub:** `[pr-open]` with the URL, or `[pr-ready]` when the mailroom was
    unreachable). A push to an open PR after a rebase is `pnpm bot push --after-rebase` (a `.github/workflows/`
    branch: the user's `git push --force-with-lease -u origin <branch>`); after any push to an open PR,
    `pnpm mailroom edit-pr` brings its body up to date. Once the PR is open, `pnpm board lane pr --pr <n>` ends its PR time, and its PR run is the one that counts
    (`gate:ci` picks it): cancel the push's `Branch` twin with `pnpm bot run cancel <id>`.
11. **Cleanup** — once `gh pr view <branch>` shows it merged and main's deploy run is green, without asking the
    user (the user, 2026-11-08), the session or the hub runs `pnpm lanes end <branch>` from `/workspace`
    (`docs/ops/LANES.md` → _End_: it checks both gates, archives `localNotes/` to
    `/workspace/localNotes/archive/<branch>/`, removes the worktree; `--force-abandon "<reason>"` on the user's
    word for an abandoned branch; by hand only when it can't run, its _End_ steps 1–3); the local branch goes at the
    end of the wave, when the hub runs `pnpm bot prune-branches` (squash merges make `-d` refuse; `-D` stays
    hard-blocked) — whenever `lanes end` prints a line, send it to the hub as printed, never through a Bash command:
    a `dev`-environment admission's removal (phase 8; a leftover entry lets the bot recreate that name at any
    commit), and the delete of any branch `prune-branches` would keep, e.g. an abandoned one. **→ hub:** `[merged]` —
    follow-ups, decisions that matter to the roadmap.

## The report

**Every feature ends with `localNotes/report-<branch>.md`**, either mode, written even when the run never reached a
PR (a run that stops before phase 10 releases its dev lock first): status first (PR ready / blocked / failed, and
why), what the feature is, what happened (build, the review's round record and `## Lens gaps` —
`docs/ops/REVIEW.md` → _The round record_, _Lens gaps_ — dev check, decisions), a short happy-path test the
user can run unaided, the devcheck report's _This feature_ lists, _You don't need to test_ and _Needs you_
(what still needs the user, and why; "no feature rows" for a branch with no scenario of its own), key
screenshots (relative links into `localNotes/`), and **each step's estimate against its actual**, which
also go into `decisions.md` and the lane file, so the next plan's ranges calibrate. The usage estimate against
its actual is not in the report: its numbers are real (`docs/ops/PUBLIC-CONTENT.md`), so the
`usage (local only, never pasted): …` line `pnpm usage score --lane <branch>` prints goes into `decisions.md`, and
the final actual is the score's after the merge. The report's text gets pasted into PRs, so it follows
`docs/ops/PUBLIC-CONTENT.md` like the PR body — scan both before `open-pr`. The last message in the pane links it
(Mac path); the `[pr-open]` points the hub at it.

Page-first still holds: a backend half usually follows a frontend that already passed its review
(`docs/ops/REVIEW.md` → _Lens map_, `lambdas/`).
