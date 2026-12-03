#!/bin/bash
# Sourced (never executed) by every git/path-aware hook. `.cwd` in the hook's stdin JSON is the session's
# real working directory (the WORKTREE root in a worktree session); CLAUDE_PROJECT_DIR is the project root
# (main checkout) and does NOT track the worktree — so hooks must cd via `.cwd`, not CLAUDE_PROJECT_DIR.
# See README.md. No `set` flags here — this is sourced into hooks with differing flags. bash 3.2 too (a Mac's
# /bin/bash): no `${v,,}`, `mapfile`, `declare -A`, and no `case` inside `$()`.
# A relative `cd` under an inherited CDPATH prints the dir to stdout, ahead of a guard's JSON (which then doesn't parse).
unset CDPATH GREP_OPTIONS GREP_COLOR GREP_COLORS
hook_cd() {  # $1 = the hook's stdin JSON (INPUT)
  local d
  d=$(printf '%s' "$1" | jq -r '.cwd // empty' 2>/dev/null)
  [ -n "$d" ] || d="${CLAUDE_PROJECT_DIR:-$(pwd)}"
  cd "$d" 2>/dev/null || return 1
}

# Session ids reach filenames, grep patterns and (in precompact-handoff.sh) a process argv — only a UUID passes.
SID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# The branch as it appears in a handoff filename: `detached` when HEAD is, `/` flattened to `-` (else the
# name is a subdirectory). The handoff skill applies the same rule by hand.
handoff_branch() {
  local b
  b=$(git branch --show-current 2>/dev/null)
  b=${b:-detached}
  printf '%s' "${b//\//-}"
}

# --- For the guards: the header each opens with, and why these run only in its main shell: README.md → Guard errors.

# Prints the deny for reason $1 (over stdin, so the text never reaches an argv), then ends the guard. The flag is set
# only once jq has printed: a failed print ends in exit 2, which blocks whatever half-line stdout holds.
guard_deny() {
  if printf '%s' "$1" | jq -Rs '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:.}}'; then
    GUARD_OK=1
  fi
  exit 0
}

# `matches [-i] ERE TEXT`: grep -E over TEXT. 0 a match, 1 none; anything else ends the guard. grep counts (`-c`
# reads to the end, so no early exit SIGPIPEs a writer), and a count always prints once grep has run: an empty one
# means it never did — a here-string bash couldn't write (bash 3.2 writes every one to a temp file, bash 5 those
# past 64 KiB: a full disk), which returns 1 and would read as "no match". Anything but a bare number (a grep that
# decorates its output) ends the guard too: inside an `if`, `[`'s own error would read as "no match".
matches() {
  local opt=-cE n rc=0
  if [ "$1" = -i ]; then opt=-ciE; shift; fi
  n=$(grep "$opt" -- "$1" <<<"$2") || rc=$?
  [ "$rc" -le 1 ] || exit 2
  case $n in '' | *[!0-9]*) exit 2 ;; esac
  [ "$n" -gt 0 ]
}

# Whether the cwd is inside a git work tree, read from the disk, not from git: a git that fails (an ownership refusal,
# an unreadable HEAD) must not read as "no repo here", which a guard would take as "not applicable".
in_repo() {
  local d=$PWD
  while [ -n "$d" ]; do
    [ -e "$d/.git" ] && return 0
    [ "$d" = / ] && return 1
    d=${d%/*}
    d=${d:-/}
  done
  return 1
}

# --- For the other hooks (not guards: they stay fail-open). ---

# The COI container, by hostname (the COI guards test it inline, and deny on an empty one).
in_container() {
  local h
  h=$(hostname 2>/dev/null) || return 1
  [ "${h#coi-}" != "$h" ]
}

# `hook_timeout SECS CMD…`: CMD under GNU timeout where there is one, else under a watchdog that kills only the PID it
# started, and is itself killed as soon as CMD returns. The watchdog's output goes to /dev/null so it never holds a
# `$()` pipe open. Exit status: CMD's, or a signal's when the watchdog killed it.
hook_timeout() {
  local secs=$1 pid dog rc=0
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
    return
  fi
  "$@" &
  pid=$!
  # The dog's own sleep goes with it: a TERM to the dog kills the sleep, so no `sleep` outlives a fast CMD.
  (
    s=
    trap '[ -z "$s" ] || kill "$s"; exit 0' TERM
    sleep "$secs" &
    s=$!
    wait "$s" && kill "$pid"
  ) >/dev/null 2>&1 </dev/null &
  dog=$!
  wait "$pid" || rc=$?
  kill "$dog" 2>/dev/null
  wait "$dog" 2>/dev/null
  return "$rc"
}
