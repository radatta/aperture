# Hooks — read before adding one

**Any hook that touches git or repo file paths MUST resolve the session's working directory via the
shared helper — never `cd` to `CLAUDE_PROJECT_DIR`.**

## Why

`CLAUDE_PROJECT_DIR` points at the **project root (the main checkout)** and stays there for the life of
the session. In a **git worktree** session (e.g. `.claude/worktrees/<name>`), that's the _wrong tree_ —
a hook that `cd`s to `CLAUDE_PROJECT_DIR` reads the main checkout's branch, staged diff, and files, not
the ones the session is actually editing. This shipped a real bug: `precommit-guard` scanned the wrong
staged diff for secrets; `main-branch-guard` checked the wrong branch.

The session's real directory (the worktree root) arrives on the hook's **stdin JSON as `.cwd`** — that
is the documented, correct source (Claude Code hooks docs). `_hook-common.sh`'s `hook_cd` reads it and
falls back to `CLAUDE_PROJECT_DIR` then `$(pwd)`, so it can never behave worse than the old code.

## The rule (template)

Right after the hook reads its stdin, before any git/path work:

```bash
INPUT=$(cat)
source "${BASH_SOURCE[0]%/*}/_hook-common.sh"; hook_cd "$INPUT" || exit 0
```

Then run `git`/path commands against the **current directory** (no `cd "$CLAUDE_PROJECT_DIR"`, no
`$REPO`). `${BASH_SOURCE[0]%/*}` locates the sibling helper; this relies on `settings.json` invoking
hooks by absolute path (`${CLAUDE_PROJECT_DIR}/.claude/hooks/<name>.sh`), which it does for all of them.

A hook that does no git and touches no repo paths (e.g. a pure command-pattern matcher) doesn't need it —
but when in doubt, add it; it's fail-open and cheap. A guard doesn't `exit 0` on a failed `hook_cd` where it needs
the repo: it denies (_Guard errors_).

## Guard errors

The seven guards — `precommit-guard`, `gh-safety-guard`, `secrets-read-guard`, `main-branch-guard`, `mcp-dev-ledger`
(its PreToolUse half), `coi-reverse-shell-guard`, `coi-grep-guard` — **fail closed**: a guard that can't decide
blocks the call. Every other hook stays fail-open. A guard has three results:

- **allow** — exit 0, silent or with context JSON;
- **deny** — exit 0 with `permissionDecision` JSON, for a rule hit or a check that can't run (no node for the
  identifier scan, no python3 for the message rule, a session cwd that's gone, a find walk that fails);
- **guard error** — exit 2 with `guard-error: <guard> …` on stderr, for anything that stops it before a decision: a
  jq or grep error, a git error inside a repo, a missing helper, a bash it can't run under, a signal. Claude Code
  blocks on exit 2 and shows stderr. Don't retry the call: fix what the message names (a tool missing from the
  hook's PATH, a broken checkout) or ask.

Two layers make that hold:

1. **The header**, inline at the top of each guard, before anything it sources:

   ```bash
   GUARD_OK=0
   trap '[ "$GUARD_OK" = 1 ] || { echo "guard-error: <guard> could not decide, …" >&2 || :; exit 2; }' EXIT
   trap 'echo "guard-error: <guard> got a signal" >&2 || :; exit 2' TERM INT HUP
   pass() { GUARD_OK=1; exit 0; }
   ```

   Every allow goes through `pass`, every deny through `guard_deny` (`_hook-common.sh`; `coi_deny` in
   `_coi-patterns.sh`), which sets the flag only once jq has printed. Any other exit — `set -e` on a failed command,
   an unbound variable, a bad substitution — leaves the flag at 0, and the EXIT trap turns it into exit 2. The flag,
   not `$?`: bash 3.2's EXIT trap reads `$?` as 0 after some errors. `|| :` keeps a closed stderr from turning exit 2
   into 1. `pass`, `guard_deny` and `matches` run only in the guard's main shell — inside `$()` or a pipeline their
   `exit` would leave only the subshell. Every grep that decides goes through `matches`: 0 a match, 1 none, and
   grep's own error (2), a grep that never ran (a here-string bash couldn't write to a full disk), or a count that
   isn't a bare number (a grep decorating its output; the helper also unsets `GREP_OPTIONS`, which BSD grep still
   reads) ends the guard instead of reading as "no match" (the bug the precommit secret scan shipped
   with, _Testing_).

2. **`"onFailure": "block"`** on each guard's PreToolUse registration in `settings.json` (Claude Code 2.1.295 and
   later): the call is blocked when the hook can't start at all, times out, or exits with anything but 0 or 2 —
   what the header can't catch. The fixture runner checks both: the header in each guard file, and `onFailure`
   on exactly the guards' PreToolUse entries.

## Hosts

The hooks run on two hosts: the COI container (Linux, bash 5, GNU tools) and the Mac (`/bin/bash` 3.2.57, BSD
`grep`/`find`/`date`/`stat`, no `flock`, `timeout` or `setsid`). Every hook file starts `#!/bin/bash`, so on the Mac
each runs under 3.2 whatever the PATH holds. Hooks are written for both: no `${v,,}`, `mapfile`, `declare -A` or
`case` patterns without a leading `(` inside `$()`, no heredoc inside `$()`; GNU-only flags (`date -d`, `find
-printf`, `stat -c`, `grep -P`) only in container-only code; `hook_timeout` (`_hook-common.sh`) where a timeout is
needed. Patterns are bytes: the two secrets arms run under `LC_ALL=C` and spell the long s out (`(s|ſ)`), so no
match depends on the host's locales.

| Hook                                                      | On the Mac                                                                                                     |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `precommit-guard`, `gh-safety-guard`, `main-branch-guard` | run; need `jq`, `git`, `grep`, for a commit `python3`, and in a checkout with `identifiers.json` `node` 22.18+ |
| `secrets-read-guard`, `mcp-dev-ledger`                    | run; need `jq`, `grep`, `find`                                                                                 |
| `coi-reverse-shell-guard`, `coi-grep-guard`               | container-only: pass when `hostname` isn't `coi-*`; an empty or failing `hostname` is a guard error            |
| `board-*`                                                 | container-only: exit 0 without the cgroup files (_Board hooks_)                                                |
| `precompact-handoff`                                      | container-only: logs `skip reason=not-container`, prints nothing                                               |
| `load-context`, `post-compact-*`, `git-state-reminder`    | run, fail-open                                                                                                 |

A container-only hook skips once per session out loud, not per call: off the container `load-context.sh` adds a
`Host:` line naming them to the start context, and `post-compact-context.sh` says no handoff was written. A tool a
guard needs missing from the hook's PATH (node from a version manager is the likely one) is a deny or a guard
error naming it, never a skipped check.

## COI guards — Bash and Grep

`coi-reverse-shell-guard.sh` (Bash, and Monitor — its `command` is a shell line too) and
`coi-grep-guard.sh` (Grep — `rg`'s argv is a command line COI inspects too) deny text COI pauses or kills the container on. Both source `_coi-patterns.sh`, so they
can't drift, and both are narrowed to what COI really fires on: over-blocking makes Claude timid. The
rules: `docs/ops/COI-SANDBOX.md` → _Container killed_; re-derive them from
`localNotes/code-on-incus/APERTURE-ANALYSIS.md` on every COI upgrade. Implementation constraint (builtins
only, deny text over stdin): the Bash guard's header.

The Bash guard also carries one rule that is **not** COI's: the search-load arm (`search_load_shape` in `_search-load.sh`; `docs/ops/COI-INCIDENTS.md` → Incident I). It denies wide `.{0,N}` padding (either bound >= 20) in a grep or git grep that reads files (rg is exempt: its engine is linear-time with bounded memory, which is also why the Grep tool, which runs rg, needs no such arm), and ignore-blind recursive searches on a checkout root, home, `/` or the worktrees dir. It reads the payload's `.cwd`; quoted spans and heredoc bodies are text. Commands over 8,000 characters skip the arm.

## MCP dev ledger

`mcp-dev-ledger.sh` (PreToolUse on `aperture-dev` `delete_task` and `update_task`, PostToolUse on its create/split/update/delete
tools) records every task id an `aperture-dev` create returns and denies a delete of any id it never recorded,
or of a recorded parent holding a part it didn't record (the server's delete cascades into parts) — the
enforcement behind CLAUDE.md's standing approval for dev cleanup. Fails closed (no ledger or no event name → deny;
no jq → every PreToolUse call denied; an attach it can't record is denied too; _Guard errors_); the PostToolUse half
never blocks. It finds the ledger from
its own location, never the session's cwd. Format: `docs/ops/DEV-CHECK.md` → _Ledgers_.

## Bot and secrets guards

`gh-safety-guard.sh` also walls the bot CLI (`docs/ops/CI-BOT.md`): `pnpm bot push` aimed at
`main`/`master`/`dev`, any `pnpm bot` force flag, `gh pr merge|review`, and any Bash line touching a `.secrets/`
dir except a bare `ls`/`stat`. Its push checks see through git's global options (`git -C dir push`, `git -c k=v push`)
and deny `--all`/`--mirror`. `secrets-read-guard.sh` (Read, Grep, Glob) denies those tools a path into a `.secrets/`
dir, and a Grep whose glob could re-admit the gitignored dir where one sits within reach (depth 6). Both match every
`.secrets/` at any depth — the root one (bot key, devcheck session) and `cdk/.secrets/` (stage secrets) — in any case.
Catch-all globs (`*`, `**`, `*.*`, `*/`, braces) are denied near one; typed ones (`*.json`, `*.ts`) pass. A Grep
_pattern_ is content, so searching the repo for the text stays allowed; Glob may list the dir's file names, never
contents. The why — rg's re-admission rule, how the Grep tool splits a glob, the known gaps — is in
`secrets-read-guard.sh`'s header. Both are second walls — the in-process readers refuse on their own, and the
ruleset is the real one.

## Testing

`python3 .claude/hooks/testdata/run-fixtures.py` runs every guard against its fixture file
(`reverse-shell-fixtures.jsonl`, `grep-guard-fixtures.jsonl`, `precommit-fixtures.jsonl`,
`gh-safety-fixtures.jsonl`, `mcp-ledger-fixtures.jsonl`, `board-heavy-fixtures.jsonl`,
`secrets-read-fixtures.jsonl`, `main-branch-fixtures.jsonl`), every guard's failure paths against
`guard-error-fixtures.jsonl` (_Guard errors_), the compaction hooks against `compaction-fixtures.jsonl` with `claude` stubbed by
`stub-claude.sh` (docs/ops/COMPACTION-HANDOFF.md; a lane's block checked line for line), the heartbeat's
self-compact hand-off against `handoff-fixtures.jsonl` (a temp main repo and a stub script), checks each hook is registered in `settings.json` under its
expected event, matcher and arguments, and exits non-zero on a mismatch. Run it after
touching a guard. A guard can fail **silently** — `precommit-guard`'s secret scan never worked from the day it was
added (#4, 2026-08-09) until the fixtures caught it: a hard-wrapped regex made `grep` error out, and the
`if` read that as "no match" — so a guard change isn't done until a fixture proves both its deny and its
allow.
`precommit-guard`'s personal-identifier block runs the checkout's own `scripts/src/identifiers-scan.ts`; its
fixtures (`"ids": true`) copy the real `identifiers.json` and the scanner into the throwaway repo and spell every
identifier as a placeholder (`docs/ops/IDENTIFIERS.md`).
Its commit-identity block (`docs/ops/IDENTIFIERS.md` → _The checks_ → _Commit identity_) pipes `git var GIT_AUTHOR_IDENT`,
`GIT_COMMITTER_IDENT` and HEAD's author into `scripts/src/commit-identity.ts`, with the command in `HOOK_CMD` for the
overrides `git var` can't see; it denies the same way when it can't run. Every throwaway repo the runner makes is configured as the
login from `identifiers.json` with its noreply address, and the hook never inherits the runner's
`GIT_AUTHOR_*`/`GIT_COMMITTER_*`, so the `ids` cases pass on identity; the `identity:` fixtures set `"identity"` (a
wrong config), `"env"` (the hook's environment), `"head_author"` (a wrongly authored HEAD, for `--amend`) or
`"ids_patch"` (an edited `identifiers.json` — no `maintainer.github` proves the deny). The hook's `git … commit`
gate takes any git option before `commit` (`--no-pager`, `-P`, `--git-dir <dir>`, …) and reads an option value as a
shell word, quotes and `\`-escapes included, with line continuations joined first, so `git -c "user.name=A B" commit` and `git --no-pager commit` reach
every block.

A fixture's `expect` is `allow`, `deny`, `nudge` or `guard-error` (exit 2, with `guard-error: <guard>` on stderr,
so a parse error's exit 2 doesn't pass); any other exit fails the case. Fault keys break a guard on purpose: `hide`
(tools taken off its PATH), `stub` (tools replaced: `{name: script}`, `{REAL:<tool>}` in one runs the real tool), `raw`
(stdin that isn't the payload), `lone` (the guard copied alone, its helper missing), `signal` (sent once a stub has
written `$HOOK_FIXTURE_MARK`; a stub never reached fails the row), `close_stderr`, `fsize0` (no file can be written: a full disk), `cwd: "{GONE}"` (a
removed session cwd), `bash32` (run under bash 3.2). Each new deny or guard-error row must fail on the guard before its
change. The runner also checks that every hook parses under the shell hooks start under (`-n`).

**Run it on both hosts after touching any hook:**

- **Container:** `scripts/board/heavy.sh -- python3 .claude/hooks/testdata/run-fixtures.py`, then the Mac emulation,
  `… run-fixtures.py --profile mac`: the hooks under bash 3.2.57 (built once from GNU source by
  `testdata/bash32.sh`, pinned by sha256, cached in `~/.cache/aperture`) on a PATH without `flock`, `timeout` or
  `setsid`, with `uname` saying Darwin, a non-COI `hostname`, and `date`, `find`, `stat` and `grep` refusing their
  GNU-only flags. What it can't show: BSD grep's and find's own behaviour, the Mac's jq and node, its PATH — the
  tools are the container's GNU builds behind those wrappers.
- **The real Mac** is not a hand-run from `<mac-repo>`: that folder is the shared mount, and nothing in it runs on the
  Mac (`docs/ops/MAILROOM.md` → _The fixtures job_). The runner works there — on Darwin it uses `/bin/bash`, checks
  each container-only hook's skip, and leaves out the two suites that need the container (the heartbeat hand-off,
  the hub nudge) — and the route to it is the mailroom's sandboxed `fixtures` job at a pushed sha, once that job runs
  this suite. Off the container (a hostname not `coi-*`) the runner checks the same skips on any host.

`--report FILE` heads the output with the host: OS name, release and machine (no host name), the shell hooks start
under, and the path (`~` for home) and version of each tool the hooks call. `--time N` times each guard's common
payloads N times (median and p90 ms); `--bash PATH` runs the hooks under another bash.

## Board hooks

The shared-container session board (`docs/ops/SESSION-BOARD.md`) runs on four hooks, and the hub on a fifth. They call
`scripts/board/` **relative to their own location** (so a worktree's hooks run that worktree's board code),
exit 0 silently outside the container (no cgroup `memory.stat` — Mac, CI), and never put a command into argv.

| Hook                               | Event                       | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `board-session.sh`                 | SessionStart (every source) | registers the session, starts the sampler and the web tower (main checkout's) if none runs, injects headroom / the real dev lock / the hub (or the hub's roadmap reminder) / this branch's file overlaps                                                                                                                                                                                                                                                                                                                               |
| `board-heartbeat.sh working\|idle` | UserPromptSubmit / Stop     | refreshes the session's state, branch and name (git + tmux, ~5 ms) in one jq write; on Stop, with this session's self-compact flag only and `stop_hook_active` literally `false`, runs **main's committed** `self-compact.sh stop`, detached (`docs/ops/COMPACTION-HANDOFF.md` → _Self-compact_)                                                                                                                                                                                                                                       |
| `board-heavy-guard.sh`             | PreToolUse Bash             | heavy command (a segment that starts a runner — a `bash -c` body counts; not `cat`/`grep`/a heredoc that only mentions one) not under `heavy.sh` → allow + a one-line offer; **deny only** with `limits.json` `enforce:true` and the predicted load past the measured hard line or the class's concurrency cap full (records a `denied` barrier event)                                                                                                                                                                                 |
| `board-session-end.sh`             | SessionEnd                  | marks the session gone, drops its heavy slots                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `board-hub-nudge.sh start\|stop`   | UserPromptSubmit / Stop     | **hub only** (`scripts/board/hub.json`), a nudge never a block: the self-checks (a search before "can't", a source on an ETA or rate, a check before relaying a lane's environment claim, a `pace.json` read on `[pr-open]`/`[merged]`) and lanes messaged with `queue.json` untouched — Stop shows them (`systemMessage`), the next prompt hands them to the model, and each is logged to `history/nudges-<day>.jsonl` (F258); patterns in its CHECKS table. **Registered in user settings**, not this repo's `settings.json` (below) |

`board-hub-nudge.sh` is registered in `~/.claude/settings.json` (the Mac's, which COI seeds into the container), as
`[ -x /workspace/.claude/hooks/board-hub-nudge.sh ] && /workspace/.claude/hooks/board-hub-nudge.sh start || true` (and `stop`):
a Mac edit of the tracked `settings.json` (read-only here) would leave `/workspace` with a tracked change, and
`board sync-main` moves only a clean main checkout. `hub-nudge-fixtures.jsonl` covers its matcher.

`board-heavy-fixtures.jsonl` covers the guard (offer / allow / deny / fail-open); a fixture may set `cgroup`
(fake cgroup files; `null` = absent), `limits` (patched `limits.json`, e.g. `enforce` or `concurrency`) or `limitsRaw` (its literal text),
`running` + `runningClass` (other sessions' live slots — default class `test`), `runningDead` (slots whose wrapper is gone — a running job to no
reader) and `nudged` (classes already offered this session) — the runner gives each case a fresh temp board. `"nudge"` in a fixture means allowed with `additionalContext`.
