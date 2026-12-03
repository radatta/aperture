#!/bin/bash
# PreToolUse hook on Write|Edit — denies editing repo files while HEAD is on a
# protected/deploy branch (main/master/dev). Branch first: edits there can't be
# pushed (push from a protected branch is blocked) and risk a deploy.
#
# Allows a file outside the repo (scratchpad / tmp edits are never blocked), a session cwd outside any repo, and a
# detached HEAD. A guard (README.md → Guard errors): a git that fails inside a repo, or anything else that stops it
# before a decision, ends in exit 2, which blocks the call. bash 3.2 too.
GUARD_OK=0
trap '[ "$GUARD_OK" = 1 ] || { echo "guard-error: main-branch-guard could not decide, so this call is blocked. Do not retry; see .claude/hooks/README.md → Guard errors." >&2 || :; exit 2; }' EXIT
trap 'echo "guard-error: main-branch-guard got a signal" >&2 || :; exit 2' TERM INT HUP
pass() { GUARD_OK=1; exit 0; }

set -euo pipefail
source "${BASH_SOURCE[0]%/*}/_hook-common.sh"

INPUT=$(cat)
FILE_PATH=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // ""')
[ -n "$FILE_PATH" ] || pass

hook_cd "$INPUT" || guard_deny "The guard can't enter the session's working directory (gone?) to check the branch, so this edit is blocked. Start from a directory that exists."
in_repo || pass
# rc 0 a branch (an unborn one too), rc 1 a detached HEAD; anything else is git failing.
RC=0
BRANCH=$(git symbolic-ref --short -q HEAD) || RC=$?
[ "$RC" -le 1 ] || exit 2
case "$BRANCH" in
  main|master|dev) ;;
  *) pass ;;
esac

# Only guard files inside the repo — leave scratchpad / tmp edits alone. git's toplevel is physical, so the file's
# path is too: its deepest existing dir resolved (`cd -P`), the rest appended. A symlinked spelling of the checkout
# (a link to it; a Mac's /var → /private/var) must not read as outside.
TOPLEVEL=$(git rev-parse --show-toplevel)
case "$FILE_PATH" in /*) P=$FILE_PATH ;; *) P=$PWD/$FILE_PATH ;; esac
REST=
while [ ! -d "$P" ]; do
  REST=/${P##*/}$REST
  P=${P%/*}
  P=${P:-/}
done
REAL=$(cd -P -- "$P" && pwd -P)$REST
# A `..` anywhere counts as inside: after a dir that doesn't exist it can't be resolved, and after a symlink out of
# the repo `cd -P` follows the link while a write that normalises the text lands back in the repo.
case "/$FILE_PATH/" in */../*) REAL=$TOPLEVEL/$FILE_PATH ;; esac
case "$REAL" in
  "$TOPLEVEL"/*) ;;
  *) pass ;;
esac

guard_deny "You are on \`$BRANCH\` — a protected/deploy branch. Create a feature branch BEFORE editing: \`git fetch origin main && git switch -c feature/<name> origin/main\` (carries your working changes onto it), then redo the edit. Edits here cannot be pushed and risk a deploy."
