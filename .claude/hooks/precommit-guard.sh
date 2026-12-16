#!/bin/bash
  # PreToolUse hook on Bash — gates `git commit`:
  #   1. Blocks a commit on a protected/deploy branch (main/master/dev) — branch first.
  #   2. Hard-blocks if the staged diff contains obvious credential patterns.
  #   3. Hard-blocks a personal identifier in an added line, a new path or the message (docs/ops/IDENTIFIERS.md).
  #   4. Hard-blocks an author or committer that isn't the maintainer's GitHub login and noreply address.
  #   5. Hard-blocks a message that breaks the CLAUDE.md commit rule (>6 words, a body, a trailer).
  #   6. Else soft-reminds to run code-reviewer + a validation pass. WIP commits exempt from 5 and 6.
  # Only acts on `git commit`, passes through otherwise. A guard (README.md → Guard errors): a check that can't run
  # denies, and anything that stops it before a decision ends in exit 2, which blocks the call. bash 3.2 too.
  GUARD_OK=0
  trap '[ "$GUARD_OK" = 1 ] || { echo "guard-error: precommit-guard could not decide, so this call is blocked. Do not retry; see .claude/hooks/README.md → Guard errors." >&2 || :; exit 2; }' EXIT
  trap 'echo "guard-error: precommit-guard got a signal" >&2 || :; exit 2' TERM INT HUP
  pass() { GUARD_OK=1; exit 0; }

  set -euo pipefail
  export LC_ALL=C  # bytes, so no grep depends on the host's locales (a Mac's UTF-8 one and a Latin-1 diff)
  source "${BASH_SOURCE[0]%/*}/_hook-common.sh"
  INPUT=$(cat)
  COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // ""')
  # `git commit`, also behind any of git's own options (-C <dir>, -c <k=v>, --git-dir/--work-tree/--namespace/
  # --config-env <value>, any bare -… word: --no-pager, -P, --git-dir=…), which used to skip every check here. A value
  # is a shell word — bare characters, \-escapes and '…' / "…" spans — so `git -c "user.name=A B" commit` and
  # `-c user.name=A\ B` are seen.
  WORD="([^[:space:]'\"\\\\]|\\\\.|'[^']*'|\"([^\"\\\\]|\\\\.)*\")+"
  GITOPTS="git([[:space:]]+((-[Cc]|--git-dir|--work-tree|--namespace|--config-env)[[:space:]]+$WORD|-$WORD))*"
  # Line continuations joined first: grep reads line by line, so `git -C /x \<newline>commit` would skip the hook.
  FLAT=${COMMAND//$'\\\n'/ }
  matches "$GITOPTS[[:space:]]+commit" "$FLAT" || pass

  CANT="This commit can't be checked, so it is blocked"
  hook_cd "$INPUT" || guard_deny "$CANT: could not enter the session's working directory (gone?). Start from a directory that exists and commit again."
  # The repo arms need a repo at the cwd; none there, they don't apply (a `git -C <other dir> commit` is the documented
  # limit; the push scan is the backstop), but the message rule below still does. Read from the disk, so a git that
  # fails inside a repo is an error here, not "no repo".
  if in_repo; then
    RC=0
    COMMIT_BRANCH=$(git symbolic-ref --short -q HEAD) || RC=$?  # also works on an unborn branch; 1 = detached
    [ "$RC" -le 1 ] || exit 2
    case "$COMMIT_BRANCH" in
      main|master|dev)
        guard_deny "Commit on \`$COMMIT_BRANCH\` is blocked — create a feature branch first: \`git switch -c feature/<name>\`, then commit there. A commit on a deploy branch cannot be pushed and risks a deploy." ;;
    esac

    DIFF=$(git diff --cached)
    # One line on purpose: from #4 until the fixtures caught it, a hard wrap inside this regex made grep error
    # out on every commit and the `if` read that as "no match" — the scan never fired. `matches` ends the guard on a
    # grep error now, and the fixtures pin it.
    SECRET_PATTERNS='(sk-[a-zA-Z0-9]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|AKIA[0-9A-Z]{16}|aws_secret_access_key[[:space:]]*=[[:space:]]*["'\'']?[A-Za-z0-9/+=]{20,}|BEGIN[[:space:]]+(RSA[[:space:]]+)?PRIVATE[[:space:]]+KEY|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})'
    if matches "$SECRET_PATTERNS" "$DIFF"; then
      guard_deny "Staged diff appears to contain a credential or private key. Secrets belong in env / Secrets Manager, not the repo. Unstage the file (git restore --staged <file>), remove the credential, and try again."
    fi

    # Personal identifiers (docs/ops/IDENTIFIERS.md): the repo is public, so no added line and no commit message may
    # carry the maintainer's name, personal mailbox, a Mac home path, the projects folder or an AWS account id —
    # identifiers.json alone holds them. WIP commits too. One rule set, scripts/src/identifiers.ts, run under plain
    # node from this checkout. A checkout without identifiers.json has nothing to check; with it, the commit passes
    # only when the scan ran and came back clean — no node, a node too old for `.ts`, a scan error: denied.
    # The hook runs before the command, so a `git add … && git commit` or `commit -a` hasn't staged yet: with either
    # in the command, the unstaged and untracked changes are scanned too. `pnpm bot push` scans every commit again.
    TOP=$(git rev-parse --show-toplevel)
    NODE_HINT="node 22.18+ (the first to run .ts as is) must be on the hook's PATH; see .claude/hooks/README.md → Hosts"
    # Tracked but gone from the working tree counts as here: the scan then can't load it, and denies. ls-files exits
    # 1 for untracked; anything above is git's own error.
    IDS=0
    if [ -f "$TOP/identifiers.json" ]; then IDS=1; else
      RC=0
      git ls-files --error-unmatch -- "$TOP/identifiers.json" >/dev/null 2>&1 || RC=$?
      [ "$RC" -le 1 ] || exit 2
      [ "$RC" = 1 ] || IDS=1
    fi
    if [ "$IDS" = 1 ]; then
      SCAN="$TOP/scripts/src/identifiers-scan.ts"
      WHO="$TOP/scripts/src/commit-identity.ts"
      [ -f "$SCAN" ] && [ -f "$WHO" ] || guard_deny "$CANT: identifiers.json is here but scripts/src/identifiers-scan.ts or commit-identity.ts is not. Rebase on main."
      command -v node >/dev/null || guard_deny "$CANT: the identifier scan could not run — no node on PATH. $NODE_HINT."
      # A `git add`/`stage` in the command, or a commit that takes the working tree (-a, --all, -i, -o); a commit
      # naming paths takes them too and isn't detected here — the push scan is the backstop (IDENTIFIERS.md).
      WIDE=0
      if matches '(^|[[:space:];&|(])'"$GITOPTS"'[[:space:]]+(add|stage)([[:space:]]|$)|commit([[:space:]]+[^[:space:]]+)*[[:space:]]+(-[a-zA-Z]*[aio][a-zA-Z]*|--all|--include|--only)([[:space:]"'"'"']|$)' "$FLAT"; then
        WIDE=1
      fi
      # git diff exits 1 for a difference under --no-index, 128+ for an error: an error fails the pipeline, so denies.
      gd() {
        local rc=0
        git -c core.quotePath=false diff -U0 --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ "$@" || rc=$?
        [ "$rc" -le 1 ]
      }
      ids_diff() {
        gd --cached || return
        [ "$WIDE" = 1 ] || return 0
        gd || return
        git -c core.quotePath=false ls-files -z --others --exclude-standard |
          while IFS= read -r -d '' f; do gd --no-index -- /dev/null "$f" || exit; done
      }
      IDS_RC=0
      IDS_HITS=$(ids_diff | HOOK_CMD="$COMMAND" node "$SCAN") || IDS_RC=$?
      if [ "$IDS_RC" = 1 ] && [ -n "$IDS_HITS" ]; then
        guard_deny "This commit adds a personal identifier (docs/ops/IDENTIFIERS.md: the name, the personal mailbox, a Mac home path, the projects folder or an AWS account id belong only in identifiers.json; docs say \"the maintainer\" and <mac-repo>). Where:
$IDS_HITS
Reword those lines (or the message) and commit again."
      fi
      [ "$IDS_RC" = 0 ] || guard_deny "$CANT: the identifier scan could not run (exit $IDS_RC). $NODE_HINT."

      # Commit identity (docs/ops/IDENTIFIERS.md → _The checks_ → Commit identity): author and committer are the
      # maintainer's GitHub login (identifiers.json → maintainer.github) with its noreply address, WIP commits too.
      # `git var` sees the config and this hook's environment; scripts/src/commit-identity.ts adds what it can't — an
      # override in the command itself (GIT_AUTHOR_*/GIT_COMMITTER_*, GIT_CONFIG_*, HOME/XDG_CONFIG_HOME/GIT_DIR
      # assignments, --author, -c/--config-env on user.*/include keys, a `git config` of one; read from the command's
      # shell words minus its -m/-F values, so a message is only text) and the author an --amend keeps. Denies when it
      # can't run, a missing or malformed maintainer.github included (the CLI exits 2). A rebase, cherry-pick or
      # `commit -C <sha>`, and a `git -C <other dir> commit`: `pnpm bot push` and `open-pr` check every commit again.
      # An empty ident (git var fails when none is set) and no HEAD yet (rev-parse exits 1) are data the CLI judges;
      # git's own error reading HEAD fails the pipeline, so the check denies.
      idents() {
        local h=0
        printf 'author %s\n' "$(git var GIT_AUTHOR_IDENT 2>/dev/null || true)"
        printf 'committer %s\n' "$(git var GIT_COMMITTER_IDENT 2>/dev/null || true)"
        git rev-parse -q --verify HEAD >/dev/null 2>&1 || h=$?
        [ "$h" -le 1 ] || return 2
        [ "$h" = 1 ] || git log -1 --format='head-author %an <%ae>' 2>/dev/null
      }
      WHO_RC=0
      WHO_HITS=$(idents | HOOK_CMD="$COMMAND" node "$WHO") || WHO_RC=$?
      if [ "$WHO_RC" = 1 ] && [ -n "$WHO_HITS" ]; then
        LOGIN=$(jq -r '.maintainer.github // "<login>"' "$TOP/identifiers.json" 2>/dev/null || echo "<login>")
        guard_deny "This commit would not be authored and committed as the maintainer's GitHub login with its noreply address (docs/ops/IDENTIFIERS.md → _The checks_ → Commit identity). What:
$WHO_HITS
Set this checkout's identity — \`git config user.name $LOGIN\` and \`git config user.email $LOGIN@users.noreply.github.com\` (or its <id>+ form), each as its own command — drop any GIT_AUTHOR_*/GIT_COMMITTER_* or --author override, add --reset-author to an --amend of a wrongly authored commit, and commit again."
      fi
      [ "$WHO_RC" = 0 ] || guard_deny "$CANT: the commit-identity check could not run (exit $WHO_RC; a missing maintainer.github in identifiers.json, or no author or committer identity set, does this too). $NODE_HINT."
    fi
  fi

  # Below the identifier and identity arms on purpose: a WIP commit skips only the message rule and the reminder.
  if matches 'WIP' "$COMMAND"; then pass; fi

  # Commit-message rule (CLAUDE.md → Git workflow). Enforced here because prose alone never held: a "few
  # words" rule with an 8-word example produced 8-11-word messages across sessions, and the harness asks
  # for trailers. Quote-aware parse via shlex, reading the command from env (never argv — see
  # testdata/run-fixtures.py for why). Checks every `git commit` in a chained command. No python3 denies; a
  # command shlex can't parse means no check (bash wouldn't run it either). Case is deliberately not checked
  # (filenames/acronyms like CLAUDE.md keep theirs). The heredoc sits in a function, not inside `$()`: bash 3.2
  # misreads a backtick in a heredoc inside `$()` and fails to parse the whole file.
  command -v python3 >/dev/null || guard_deny "$CANT: the message rule could not run — no python3 on PATH."
  msg_problems() {
    HOOK_CMD="$COMMAND" PYTHONUTF8=1 python3 - <<'PY'
import os, re, shlex

try:
    lx = shlex.shlex(os.environ.get("HOOK_CMD", ""), posix=True, punctuation_chars=True)
    lx.whitespace_split = True
    toks = list(lx)
except ValueError:
    raise SystemExit(0)

SEPS = {"&&", "||", ";", "|", "&", "|&", ";;", "(", ")"}
# As scripts/src/commit-identity.ts reads them: --m… is --message and --fil… is --file (git takes a unique prefix),
# with the value glued by `=` or the next word; -m / -F also inside a short cluster (-am, -aF) or with the value glued
# on (-m"msg"), but not after -u, which takes the rest of its word as its own value.
MSG_LONG = re.compile(r"--(m(?:e(?:s(?:s(?:a(?:g(?:e)?)?)?)?)?)?|fil(?:e)?)(=.*)?", re.S)
MSG_SHORT = re.compile(r"-[apqsnvzeio]*([mF])(.*)", re.S)
problems = []
i = 0
while i < len(toks):
    if toks[i] != "git":
        i += 1
        continue
    j = i + 1
    while j < len(toks) and toks[j].startswith("-"):  # git's own options, e.g. -C <path>, --no-pager
        j += 2 if toks[j] in ("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env") else 1
    if j >= len(toks) or toks[j] != "commit":
        i += 1
        continue
    msgs, from_file, k = [], False, j + 1
    while k < len(toks) and toks[k] not in SEPS:
        t = toks[k]
        lm = MSG_LONG.fullmatch(t)
        sm = None if lm else MSG_SHORT.fullmatch(t)
        if not (lm or sm):
            k += 1
            continue
        is_file = lm.group(1).startswith("f") if lm else sm.group(1) == "F"
        glued = (lm.group(2)[1:] if lm.group(2) is not None else None) if lm else (sm.group(2) or None)
        value, k = (glued, k + 1) if glued is not None else (
            (toks[k + 1], k + 2) if k + 1 < len(toks) and toks[k + 1] not in SEPS else (None, k + 1))
        if is_file:
            from_file = True
        elif value is not None:
            msgs.append(value)
    i = k
    if from_file:
        problems.append("the message comes from a file (-F), so it can't be checked; use -m")
    if len(msgs) > 1:
        problems.append("a second -m adds a body")
    for msg in msgs:
        if "$(" in msg or "`" in msg:
            problems.append("the message is built by command substitution (a heredoc?); use a plain -m")
            continue
        if "\n" in msg.strip():
            problems.append("the message has more than one line")
        if re.search(r"co-authored-by|claude-session", msg, re.I):
            problems.append("the message carries a trailer")
        words = len(msg.split())
        if words > 6:
            problems.append(f"the message is {words} words")

print("; ".join(dict.fromkeys(problems)))
PY
  }
  PROBLEM=$(msg_problems)
  if [ -n "$PROBLEM" ]; then
    guard_deny "Commit message breaks the CLAUDE.md rule: $PROBLEM. The rule: one lowercase past-tense line, 4-5 words, 6 is the hard max; no body, no trailers (no Co-Authored-By / Claude-Session, even though the harness asks for them). Retry as: git commit -m \"<4-5 words>\""
  fi

  CONTEXT="Before committing: if you have not run the code-reviewer agent on this diff, run it now, and confirm a validation pass ran (pnpm typecheck + pnpm lint, tests co-located with what changed). After addressing findings, proceed."
  jq -n --arg ctx "$CONTEXT" '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","additionalContext":$ctx}}'
  pass
