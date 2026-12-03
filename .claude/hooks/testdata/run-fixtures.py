#!/usr/bin/env python3
"""Verify the guard hooks against their fixture files.

Run:  python3 .claude/hooks/testdata/run-fixtures.py [--profile mac | --bash PATH] [--report FILE] [--time N]

  (no flags)      this host as it is: hooks start under /bin/bash, their shebang. In the container that is the
                  container run; on a Mac it is the real-Mac run (container-only suites then check their skip).
  --profile mac   the emulated Mac, in the container (.claude/hooks/README.md → Testing): bash 3.2.57 from
                  testdata/bash32.sh, a PATH without flock, timeout or setsid, `uname` saying Darwin, a non-container
                  hostname, wrappers that refuse GNU-only date, find, stat and grep flags, and no cgroup.
  --bash PATH     start hooks under PATH instead of /bin/bash (nothing else changes).
  --report FILE   also write the output to FILE, headed by the host, each tool's path and version and
                  `claude --version`.
  --time N        no suites: each guard's benign payload N times, median and p90 in ms.

A guard has three results: allow (exit 0, silent or context JSON), deny (exit 0, permissionDecision JSON) and
guard-error (exit 2: the guard couldn't decide, so Claude Code blocks the call). Any other exit is an error no fixture
may expect.

Suites:
  coi-reverse-shell-guard.sh  <- reverse-shell-fixtures.jsonl
  coi-grep-guard.sh           <- grep-guard-fixtures.jsonl  (Grep payloads: "input" instead of "cmd")
  precommit-guard.sh          <- precommit-fixtures.jsonl  (deploy-branch block, secret scan, commit-message rule)
  gh-safety-guard.sh          <- gh-safety-fixtures.jsonl  (destructive git, deploy-branch pushes, bot CLI, gh auth)
  mcp-dev-ledger.sh           <- mcp-ledger-fixtures.jsonl (aperture-dev delete guard + create/delete recording)
  board-heavy-guard.sh        <- board-heavy-fixtures.jsonl (session board: offer / measured-edge deny)
  secrets-read-guard.sh       <- secrets-read-fixtures.jsonl  (Read/Grep/Glob payloads; "tool" per case)
  compaction hooks            <- compaction-fixtures.jsonl  (precompact-handoff.sh against stub-claude.sh,
                                 post-compact-summary.sh, post-compact-context.sh; each case names its "hook")
  board-hub-nudge.sh check    <- hub-nudge-fixtures.jsonl  (the hub self-check's matcher: one synthetic turn per
                                 case on stdin, its prompt and reply through the environment)
  board-heartbeat.sh idle     <- handoff-fixtures.jsonl  (the self-compact hand-off against a temp main repo and a
                                 stub self-compact.sh: which copy runs, and that it never fails or delays Stop)
  main-branch-guard.sh        <- main-branch-fixtures.jsonl  (Write/Edit payloads; {REPO} expands to the case's repo)
  every guard                 <- guard-error-fixtures.jsonl  (each case names its "hook": faults that must block)

Off the container (a Mac, or --profile mac) the container-only suites (both COI guards, board-heavy) check their skip
instead: every case must pass silently. The board hand-off and hub self-check suites run only in the container.

WHY THIS EXISTS AS A FILE-DRIVEN RUNNER, and not as an inline shell loop:
COI's monitor matches its reverse-shell patterns against every process's argv.
Putting a fixture like `nc -e ...` on a command line — even purely as test data —
is itself a CRITICAL match, and CRITICAL kills the container. That is exactly how
the third kill on 2026-09-07 happened: a test harness for this very hook.

So the fixtures live in a file, are read into this process's memory, and reach the
hook over STDIN. No flagged string ever appears in any process's argv:
  argv here          -> ["python3", "<this file>"]
  argv of the hook   -> ["/bin/bash", "<hook path>"]
Both are clean. Keep it that way — do not "simplify" this into a shell one-liner.

The commit and gh-safety guards run git (branch check, staged-diff scan), so their fixtures get a
throwaway repo on a feature branch as their cwd — hermetic, and independent of
whatever branch the runner happens to be invoked from. A fixture may also set
"branch" (run in a repo on that branch) and "stage" (file content staged first);
outside a repo suite, "cwd" (the payload's session cwd) and "tool" (override the
suite's tool name, e.g. Monitor, which carries a shell command like Bash);
"reason" (a substring the deny reason must contain, so a deny can't pass via the wrong arm);
"payload" (extra top-level payload keys, e.g. hook_event_name and tool_response for a PostToolUse case);
"ledger" (lines pre-written to the repo's MCP ledger; a string is written raw, e.g. a corrupt line), "expect_ledger" ("op:id" lines that must be in it
after the hook ran) and "ledger_count" (its exact line count after);
{SECRETS_PARENT}, {DEEP_PARENT}, {DECOY_DIR}, {PLAIN_DIR} and the rest of SECRET_DIRS anywhere in "input" or "cwd"
expand to fresh temp dirs holding synthetic `.secrets` dirs (at the root and under `cdk/`; only at a worktree's depth;
only under pruned trees; none; …), {LINK_PARENT} to a symlink to a {SECRETS_PARENT}; {PAD_200K} in "input" too;
{PAD_200K} in "stage" expands to ~200 KB of filler (a diff past the 64 KiB pipe buffer);
{FAKE_AWS_KEY} in "stage" expands to AWS's documented example key, assembled here
so the literal never sits in the repo for the CI secret scanner to flag.
"ids": true gives the throwaway repo the real identifiers.json, scripts/src/identifiers{,-scan}.ts (the
personal-identifier block) and scripts/src/commit-identity.ts (the commit-identity block), and "stage_ids" stages that config; "write" puts a file in the tree unstaged
(at "write_path"); "stage_path" names the staged file (default staged.txt). {ID_NAME}, {ID_MAILBOX},
{ID_HOME}, {ID_FOLDER}, {ID_DEV_ACCOUNT}, {ID_DOMAIN} and {ID_LOGIN} in "stage", "cmd", "identity" or "env" expand from identifiers.json, so
this file carries no identifier itself (docs/ops/IDENTIFIERS.md); {ID_FOLDER} is synthetic, matching the throwaway repo's
own .local/mac-root.
Every throwaway repo is configured as the maintainer's GitHub login with its noreply address (the commit-identity
block), and the hook never inherits this process's GIT_AUTHOR_*/GIT_COMMITTER_*. A repo-suite case may set "identity"
({"name", "email"} overriding that config), "head_author" ({"name", "email"}: a first commit by that author, for
--amend), "env" (extra environment for the hook, e.g. GIT_COMMITTER_EMAIL) and "ids_patch" (merged into the copied
identifiers.json; null deletes a key, e.g. maintainer.github, to prove the hook denies when it can't check).
Any suite's case may also set "hide" (tool names taken off the hook's PATH, e.g. node), "stub" ({name: script}: a
tool on the hook's PATH replaced by that script), "raw" (the hook's stdin as given, instead of a payload), "lone"
(run a copy of the hook alone in a temp dir, its sourced helpers missing), "signal" (sent once a stub has written
the file named in $HOOK_FIXTURE_MARK, so the hook is known to be past its header), "close_stderr" and "bash32" (start
it under bash 3.2: the helper's build, or /bin/bash on a Mac). In a stub, {REAL:<tool>} is that tool's own path, for
a stub that fails one subcommand and runs the real tool otherwise. "fsize0" starts the hook unable to write any file
(a full disk, for its here-strings' temp files). A "guard-error" case passes only with
`guard-error: <hook>` on stderr (a parse error exits 2 too), except under "close_stderr".
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import pathlib
import re
import shutil
import resource
import signal
import statistics
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
DARWIN = sys.platform == "darwin"
HOOK_SHELL = "/bin/bash"  # every hook's shebang; --bash and --profile mac change it
PROFILE = ""  # "mac": the emulated Mac (main → mac_profile)
# Off the COI container (a Mac, or any host not named coi-*): container-only suites check their skip, and the suites
# that need the board are left out. --profile mac sets it too.
OFF_CONTAINER = DARWIN or not os.uname().nodename.startswith("coi-")
FARM_ROOT = ""  # per-run temp dir for PATH farms (hide / stub / the Mac profile)
# The guards: deny-by-default header, `"onFailure": "block"` on every PreToolUse registration.
GUARDS = ("precommit-guard.sh", "gh-safety-guard.sh", "secrets-read-guard.sh", "main-branch-guard.sh",
          "mcp-dev-ledger.sh", "coi-reverse-shell-guard.sh", "coi-grep-guard.sh")
CONTAINER_ONLY = ("coi-reverse-shell-guard.sh", "coi-grep-guard.sh", "board-heavy-guard.sh")
PLACEHOLDERS = {"{FAKE_AWS_KEY}": "AKIA" + "IOSFODNN7EXAMPLE", "{PAD_200K}": "\n".join(["padding line"] * 16000)}
REPO_ROOT = HERE.parent.parent.parent
_IDS = json.loads((REPO_ROOT / "identifiers.json").read_text(encoding="utf-8"))
ID_PLACEHOLDERS = {
    "{ID_NAME}": _IDS["maintainer"]["name"].split()[0],
    "{ID_MAILBOX}": _IDS["email"]["contact"].split("@")[0],
    "{ID_FOLDER}": "Alpha" + "/" + "Beta",
    "{ID_HOME}": "/" + "Users/someone/repo",
    "{ID_DEV_ACCOUNT}": _IDS["aws"]["devAccountId"],
    "{ID_DOMAIN}": _IDS["domains"]["dev"],
    "{ID_LOGIN}": _IDS["maintainer"]["github"],
}
# The identity every throwaway repo commits as: public (identifiers.json → maintainer.github), never a real mailbox.
IDENTITY = {"name": _IDS["maintainer"]["github"], "email": _IDS["maintainer"]["github"] + "@users.noreply.github.com"}


def expand_ids(s: str) -> str:
    for key, value in ID_PLACEHOLDERS.items():
        s = s.replace(key, value)
    return s

# Matchers each guard must be registered under in .claude/settings.json — a fixture with "tool":"Monitor"
# proves nothing if the Monitor entry is gone, since the guards never read tool_name.
REGISTERED = {
    "mcp-dev-ledger.sh": ("mcp__aperture-dev__delete_task", "mcp__aperture-dev__update_task"),
    "coi-reverse-shell-guard.sh": ("Bash", "Monitor"),
    "coi-grep-guard.sh": ("Grep",),
    "precommit-guard.sh": ("Bash", "Monitor"),
    "gh-safety-guard.sh": ("Bash", "Monitor"),
    "board-heavy-guard.sh": ("Bash",),
    "secrets-read-guard.sh": ("Read", "Grep", "Glob"),
    "main-branch-guard.sh": ("Write", "Edit"),
}

# PostToolUse registrations, checked the same way.
REGISTERED_POST = {
    "mcp-dev-ledger.sh": (
        "mcp__aperture-dev__create_task",
        "mcp__aperture-dev__create_tasks",
        "mcp__aperture-dev__split_task",
        "mcp__aperture-dev__update_task",
        "mcp__aperture-dev__delete_task",
    ),
}

# Non-PreToolUse hooks: script -> its (event, matcher or None, args) triples. "" never matches a real matcher, so None
# means "no matcher". A command's first word names the script, the rest are its args (`board-heartbeat.sh idle`).
REGISTERED_EVENTS = {
    # the self-compact hand-off rides its Stop entry, and runs only on `idle` (handoff-fixtures.jsonl)
    "board-heartbeat.sh": (("UserPromptSubmit", None, "working"), ("Stop", None, "idle")),
    "precompact-handoff.sh": (("PreCompact", None, ""),),
    "post-compact-summary.sh": (("PostCompact", None, ""),),
    "post-compact-context.sh": (("SessionStart", "compact", ""),),
}

# (hook, fixtures, tool, needs_repo[, "board"]) — "board": each case gets a fresh temp board + fake cgroup
SUITES = [
    ("coi-reverse-shell-guard.sh", "reverse-shell-fixtures.jsonl", "Bash", False),
    ("coi-grep-guard.sh", "grep-guard-fixtures.jsonl", "Grep", False),
    ("precommit-guard.sh", "precommit-fixtures.jsonl", "Bash", True),
    ("gh-safety-guard.sh", "gh-safety-fixtures.jsonl", "Bash", True),
    ("mcp-dev-ledger.sh", "mcp-ledger-fixtures.jsonl", "mcp__aperture-dev__delete_task", True),
    ("board-heavy-guard.sh", "board-heavy-fixtures.jsonl", "Bash", False, "board"),
    ("secrets-read-guard.sh", "secrets-read-fixtures.jsonl", "Read", False),
    ("main-branch-guard.sh", "main-branch-fixtures.jsonl", "Write", True),
    (None, "guard-error-fixtures.jsonl", "Bash", False),  # each case names its "hook" (and "repo")
]


def bash32() -> str:
    """bash 3.2: the Mac's own /bin/bash, else the helper's cached build (built on first use)."""
    global B32
    if DARWIN:
        return "/bin/bash"
    if not B32:  # once, before --profile mac's uname shim would make the helper refuse
        r = subprocess.run([str(HERE / "bash32.sh")], stdout=subprocess.PIPE, text=True)  # its stderr: progress, errors
        if r.returncode != 0:
            sys.exit(f"bash 3.2 unavailable: testdata/bash32.sh exited {r.returncode} (its output is above)")
        B32 = r.stdout.strip()
    return B32


B32 = ""


def farm(hide: tuple = (), stubs: dict | None = None, base: str | None = None) -> str:
    """A PATH of one dir: a link to every tool on `base` (default this process's PATH, first one wins) except
    `hide`, and `stubs` ({name: script text}) written in. Cached per argument set for the run."""
    key = json.dumps([sorted(hide), sorted((stubs or {}).items()), base])
    cache = FARMS.get(key)
    if cache:
        return cache
    d = tempfile.mkdtemp(prefix="farm-", dir=FARM_ROOT)
    for src in (base or os.environ["PATH"]).split(":"):
        if not os.path.isdir(src):
            continue
        for name in os.listdir(src):
            p = os.path.join(src, name)
            if name in hide or os.path.lexists(os.path.join(d, name)) or not os.access(p, os.X_OK) or os.path.isdir(p):
                continue
            os.symlink(p, os.path.join(d, name))
    for name, text in (stubs or {}).items():
        p = pathlib.Path(d) / name
        if p.is_symlink():
            p.unlink()
        p.write_text(text, encoding="utf-8")
        os.chmod(p, 0o755)
    FARMS[key] = d
    return d


FARMS: dict[str, str] = {}


def decision_for(
    hook: pathlib.Path, tool: str, tool_input: dict, cwd: str | None, extra: dict | None = None,
    env: dict | None = None, case: dict | None = None,
) -> tuple[str, str]:
    """Run the hook with a PreToolUse payload (plus `extra` keys, and `env` for the process); return its
    permission decision and reason. `case` adds the fault keys (hide, stub, raw, lone, signal, close_stderr, bash32)."""
    case = case or {}
    payload = {"hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input, **(extra or {})}
    if cwd:
        payload["cwd"] = cwd
    env = dict(env if env is not None else os.environ)
    if case.get("hide") or case.get("stub"):
        real = lambda m: shutil.which(m.group(1), path=env.get("PATH")) or "/nonexistent/" + m.group(1)
        stubs = {k: re.sub(r"\{REAL:([\w.-]+)\}", real, v) for k, v in (case.get("stub") or {}).items()}
        env["PATH"] = farm(tuple(case.get("hide", ())), stubs, env.get("PATH"))
    mark = ""
    if case.get("signal"):  # a stub writes this file once the hook reaches it: past the header, so the trap is set
        mark = os.path.join(tempfile.mkdtemp(prefix="mark-", dir=FARM_ROOT), "reached")
        env["HOOK_FIXTURE_MARK"] = mark
    if case.get("lone"):  # the hook by itself: _hook-common.sh and _coi-patterns.sh are missing
        lone = pathlib.Path(tempfile.mkdtemp(prefix="lone-", dir=FARM_ROOT)) / hook.name
        shutil.copy2(hook, lone)
        hook = lone
    shell = bash32() if case.get("bash32") else HOOK_SHELL
    stdin = case["raw"] if "raw" in case else json.dumps(payload)
    try:  # a hook that hangs fails its case instead of the run (Claude Code would time it out and run the tool)
        proc = subprocess.Popen(
            [shell, str(hook)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL if case.get("close_stderr") else subprocess.PIPE, text=True, env=env,
            # a closed fd 2, not /dev/null: the trap's own message must not turn exit 2 into 1
            preexec_fn=(lambda: os.close(2)) if case.get("close_stderr") else full_disk if case.get("fsize0") else None,
        )
        if case.get("signal"):
            proc.stdin.write(stdin)
            proc.stdin.flush()
            if "cat" not in case.get("stub", {}):  # else the hook waits in `INPUT=$(cat)` and no later stub is reached
                proc.stdin.close()
                proc.stdin = None
            end = time.time() + 15
            while not os.path.exists(mark) and time.time() < end and proc.poll() is None:
                time.sleep(0.02)
            if not os.path.exists(mark):  # else the row would pass on any guard-error, not the signal's
                proc.kill()
                proc.communicate()
                return "ERROR(the stub that writes $HOOK_FIXTURE_MARK was never reached)", ""
            proc.send_signal(getattr(signal, "SIG" + case["signal"]))
            out, err = proc.communicate(timeout=30)
        else:
            out, err = proc.communicate(stdin, timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        return "ERROR(timeout 30 s)", ""
    except BrokenPipeError:
        out, err = proc.communicate(timeout=30)
    proc = subprocess.CompletedProcess(proc.args, proc.returncode, out, err or "")
    if proc.returncode == 2:  # the header's exit: Claude Code blocks the call and shows stderr
        return "guard-error", proc.stderr.strip()
    if proc.returncode != 0:
        return f"ERROR(rc={proc.returncode}): {home_safe(proc.stderr.strip())[:120]}", ""
    out = proc.stdout.strip()
    if not out:
        return "allow", ""  # silent pass-through
    try:
        hso = json.loads(out)["hookSpecificOutput"]
        if "permissionDecision" not in hso and hso.get("additionalContext"):
            return "nudge", hso["additionalContext"]  # allowed, with advice attached (board-heavy-guard's offer)
        return hso["permissionDecision"], hso.get("permissionDecisionReason", "")
    except (ValueError, KeyError) as exc:
        return f"ERROR(unparsable): {exc}", ""


def home_safe(text: str) -> str:
    """Hook stderr names absolute paths; a report is pasted, so the home folder becomes ~."""
    return text.replace(str(pathlib.Path.home()), "~")


def full_disk() -> None:
    """A write past 0 bytes fails (EFBIG) instead of killing the hook (SIGXFSZ ignored, as a full disk's ENOSPC)."""
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))


def make_repo(root: str, branch: str, identity: dict | None = None) -> str:
    repo = os.path.realpath(tempfile.mkdtemp(dir=root))
    subprocess.run(["git", "init", "-q", "-b", branch, repo], check=True)
    for key, value in {**IDENTITY, **(identity or {})}.items():
        subprocess.run(["git", "-C", repo, "config", f"user.{key}", expand_ids(value)], check=True)
    return repo


def patch(base: dict, change: dict) -> dict:
    """`change` merged into `base`, recursively; a None value deletes the key."""
    out = dict(base)
    for k, v in change.items():
        if v is None:
            out.pop(k, None)
        elif isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = patch(out[k], v)
        else:
            out[k] = v
    return out


def hook_env(extra: dict | None) -> dict:
    """This process's environment minus any identity override, plus the case's own "env"."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_AUTHOR_", "GIT_COMMITTER_"))}
    env.update({k: expand_ids(v) for k, v in (extra or {}).items()})
    return env


def claude_ancestor() -> str:
    """The pid the hook will resolve as its session (nearest `claude` ancestor), or "none" outside one."""
    pid = os.getpid()
    for _ in range(32):
        try:
            if pathlib.Path(f"/proc/{pid}/comm").read_text().strip() == "claude":
                return str(pid)
            pid = int(pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            break
        if pid <= 1:
            break
    return "none"


def own_start() -> str:
    """This process's start time (field 22 of /proc/self/stat), as sb_alive compares it; "0" without /proc (a Mac,
    where the board suites only check their skip)."""
    try:
        return pathlib.Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()[19]
    except OSError:
        return "0"


def board_env(case: dict, root: str) -> dict:
    """A fresh board dir, fake cgroup (idle unless the case overrides files) and limits.json per case."""
    tmp = pathlib.Path(tempfile.mkdtemp(dir=root))
    cg = tmp / "cg"
    cg.mkdir()
    gib = 1073741824
    files = {
        "memory.stat": f"anon {2 * gib}\nfile 0\n",
        "memory.high": f"{18 * gib}\n",
        "pids.current": "300\n",
        "pids.max": "4096\n",
        **case.get("cgroup", {}),
    }
    for name, value in files.items():
        if OFF_CONTAINER:  # no cgroup: what a Mac has
            break
        if value is not None:  # null = the file is absent (e.g. no memory.stat: not in the container)
            (cg / name).write_text(value, encoding="utf-8")
    limits = json.loads((HERE.parents[2] / "scripts/board/limits.json").read_text(encoding="utf-8"))
    limits.update(case.get("limits", {}))
    (tmp / "limits.json").write_text(case.get("limitsRaw", json.dumps(limits)), encoding="utf-8")
    (tmp / "board/leases/heavy").mkdir(parents=True)
    # Other sessions' live heavy slots. Their wrapper is this runner's own live process, so the board's gc
    # (sb_alive: pid + start time) keeps them — a dead wrapper's slot would be dropped before the cap counts it.
    cls = case.get("runningClass", "test")
    for i in range(case.get("running", 0)):
        slot = {"v": 1, "pid": 1, "class": cls, "label": cls, "wrapperPid": os.getpid(),
                "wrapperStart": own_start(), "startedAt": "2026-10-29T00:00:00Z"}
        (tmp / f"board/leases/heavy/1-{i}.json").write_text(json.dumps(slot, separators=(",", ":")), encoding="utf-8")
    # Dead slots: a wrapper that is gone — pid 4194303 (pid_max - 1, in practice never in use) with a start tick
    # of 1, which no live process has (sb_alive checks both). A running job to no reader.
    for i in range(case.get("runningDead", 0)):
        slot = {"v": 1, "pid": 1, "class": cls, "label": cls, "wrapperPid": 4194303,
                "wrapperStart": "1", "startedAt": "2026-10-29T00:00:00Z"}
        (tmp / f"board/leases/heavy/1-dead-{i}.json").write_text(json.dumps(slot, separators=(",", ":")), encoding="utf-8")
    if "nudged" in case:  # classes this session was already offered heavy.sh for
        (tmp / "board/sessions").mkdir(parents=True)
        (tmp / f"board/sessions/{claude_ancestor()}.nudged").write_text(
            "".join(c + "\n" for c in case["nudged"]), encoding="utf-8"
        )
    # Not the caller's HEAVY_* (edge.sh / matrix.sh export them): they'd bypass the cap under test.
    env = {k: v for k, v in os.environ.items() if not k.startswith("HEAVY_")}
    env.update(APERTURE_BOARD_DIR=str(tmp / "board"), APERTURE_BOARD_LOCK=str(tmp / "lock"),
               APERTURE_CGROUP_DIR=str(cg), APERTURE_LIMITS_JSON=str(tmp / "limits.json"))
    return env


# Placeholder -> the dirs (path inside it -> synthetic file names) its throwaway dir gets.
SECRET_DIRS = {
    "{SECRETS_PARENT}": {".secrets/ci-bot": ("app.env",), ".secrets": ("devcheck.dev.state.json",),
                         "cdk/.secrets": ("device-token.dev",), "src": ("a.ts",)},
    "{DEEP_PARENT}": {".claude/worktrees/w/cdk/.secrets": ("device-token.dev",)},  # depth 5, like a worktree's
    "{DEPTH6_DIR}": {"a/b/c/d/e/.secrets": ("x.dev",)},  # the walk's deepest
    "{DEPTH7_DIR}": {"a/b/c/d/e/f/.secrets": ("x.dev",)},  # one past it: the known limit
    "{PKG_PARENT}": {"pkg/.secrets": ("x.dev",)},  # under a subdir name no checkout has (relative-path cases)
    "{CASED_DIR}": {"x/y/.SECRETS": ("x.dev",)},  # upper case on a case-sensitive disk: -iname must find it
    # only under trees the deep walk prunes, each past the shallow walk's depth 2
    "{DECOY_DIR}": {"node_modules/x/.secrets": ("a.env",), ".git/x/.secrets": ("a.env",),
                    "dist/x/.secrets": ("a.env",), "cdk.out/x/.secrets": ("a.env",)},
    "{FILE_DIR}": {"": (".secrets",)},  # a FILE named .secrets at depth 1, no dir: the walks look for dirs
    "{PLAIN_DIR}": {},
}


def run_case(hook: pathlib.Path, tool: str, case: dict, root: str | None, scratch: str, board: bool = False) -> tuple[str, str]:
    tool = case.get("tool", tool)
    tool_input = case["input"] if "input" in case else {"command": expand_ids(case.get("cmd", ""))}
    raw = json.dumps(tool_input)
    cwd = case.get("cwd")
    if any(p in raw + (cwd or "") for p in [*SECRET_DIRS, "{LINK_PARENT}"]):
        # Throwaway dirs (a space in the name on purpose) for guards that look for a `.secrets` dir on disk, each
        # holding synthetic one-line files only; {LINK_PARENT} is a symlink to {SECRETS_PARENT}. Under `scratch`,
        # so they go when the run ends.
        dirs = {p: tempfile.mkdtemp(prefix=f"{p.strip('{}').split('_')[0].lower()} with space ", dir=scratch) for p in SECRET_DIRS}
        for p, secret_dirs in SECRET_DIRS.items():
            for rel, files in secret_dirs.items():
                d = pathlib.Path(dirs[p]) / rel
                d.mkdir(parents=True, exist_ok=True)
                for name in files:
                    (d / name).write_text("synthetic\n", encoding="utf-8")
        dirs["{LINK_PARENT}"] = tempfile.mktemp(prefix="link with space ", dir=scratch)
        os.symlink(dirs["{SECRETS_PARENT}"], dirs["{LINK_PARENT}"])
        for p, d in dirs.items():
            raw = raw.replace(p, d)
            cwd = cwd.replace(p, d) if cwd else cwd
        tool_input = json.loads(raw)
    if "{PAD_200K}" in raw:  # a field past the 64 KiB pipe buffer (the SIGPIPE fail-open)
        tool_input = json.loads(raw.replace("{PAD_200K}", json.dumps(PLACEHOLDERS["{PAD_200K}"])[1:-1]))
    if cwd == "{GONE}":  # a session cwd that no longer exists
        cwd = tempfile.mkdtemp(dir=scratch)
        os.rmdir(cwd)
    if board:
        return decision_for(hook, tool, tool_input, None, case.get("payload"), env=board_env(case, root), case=case)
    if root is None:
        if hook.name == "secrets-read-guard.sh":
            # A hostile launch environment: extglob forced on (the hook must switch it off for the extglob case), and a
            # plain C locale unless the case sets one (the hook pins LC_ALL=C itself; a UTF-8 case proves the pin).
            env = {k: v for k, v in os.environ.items() if not k.startswith("LC_") and k != "LANG"}
            env.update(LANG="C", BASHOPTS="extglob", **case.get("env", {}))
            return decision_for(hook, tool, tool_input, cwd, case.get("payload"), env=env, case=case)
        return decision_for(hook, tool, tool_input, cwd, case.get("payload"), env=hook_env(case.get("env")), case=case)
    repo = make_repo(root, case.get("branch", "fixture-branch"), case.get("identity"))
    if "{REPO_LINK}" in json.dumps(tool_input):  # the same repo, spelled through a symlink
        link = tempfile.mktemp(prefix="link-", dir=root)
        os.symlink(repo, link)
        tool_input = json.loads(json.dumps(tool_input).replace("{REPO_LINK}", link))
    if "{REPO}/linkout/" in json.dumps(tool_input):  # a link inside the repo to a dir outside it
        os.symlink(tempfile.mkdtemp(prefix="out-", dir=root), os.path.join(repo, "linkout"))
    if "{REPO}" in json.dumps(tool_input):
        tool_input = json.loads(json.dumps(tool_input).replace("{REPO}", repo))
    if case.get("detach"):
        subprocess.run(["git", "-C", repo, "commit", "-q", "--allow-empty", "-m", "base"], check=True, env=hook_env(None))
        subprocess.run(["git", "-C", repo, "checkout", "-q", "--detach"], check=True)
    if case.get("break_head"):  # a repo whose HEAD git can't read
        pathlib.Path(repo, ".git", "HEAD").write_text("garbage\n", encoding="utf-8")
    if "head_author" in case:
        who = case["head_author"]
        author = {"GIT_AUTHOR_NAME": expand_ids(who["name"]), "GIT_AUTHOR_EMAIL": expand_ids(who["email"])}
        subprocess.run(["git", "-C", repo, "commit", "-q", "--allow-empty", "-m", "base"], check=True, env=hook_env(author))
    if case.get("ids"):
        shutil.copy2(REPO_ROOT / "identifiers.json", pathlib.Path(repo) / "identifiers.json")
        if "ids_patch" in case:
            patched = pathlib.Path(repo) / "identifiers.json"
            patched.write_text(json.dumps(patch(json.loads(patched.read_text(encoding="utf-8")), case["ids_patch"])), encoding="utf-8")
        src = pathlib.Path(repo) / "scripts" / "src"
        src.mkdir(parents=True)
        for name in ("identifiers.ts", "identifiers-scan.ts", "mac-root.ts", "commit-identity.ts"):
            if name not in case.get("ids_drop", ()):
                shutil.copy2(REPO_ROOT / "scripts" / "src" / name, src / name)
        # A synthetic Mac root, so the projects-folder rule exists here ({ID_FOLDER}); excluded, not committed.
        local = pathlib.Path(repo) / ".local"
        local.mkdir()
        (local / "mac-root").write_text("/" + "Users/someone/Alpha/Beta/repo\n", encoding="utf-8")
        with open(pathlib.Path(repo) / ".git" / "info" / "exclude", "a", encoding="utf-8") as f:
            f.write(".local/\n")
        if case.get("stage_ids"):
            subprocess.run(["git", "-C", repo, "add", "identifiers.json"], check=True)
        if case.get("ids_rm"):  # tracked, then gone from the working tree
            (pathlib.Path(repo) / "identifiers.json").unlink()
    if "stage" in case:
        content = expand_ids(case["stage"])
        for key, value in PLACEHOLDERS.items():
            content = content.replace(key, value)
        staged = pathlib.Path(repo) / case.get("stage_path", "staged.txt")
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_text(content + "\n", encoding="utf-8")
        subprocess.run(["git", "-C", repo, "add", str(staged.relative_to(repo))], check=True)
    if "write" in case:
        # Written, not staged: what a `git add … && git commit` in the same command will stage.
        (pathlib.Path(repo) / case.get("write_path", "unstaged.txt")).write_text(
            expand_ids(case["write"]) + "\n", encoding="utf-8"
        )
    ledger = pathlib.Path(repo) / "localNotes" / "devcheck" / "mcp-ledger.dev.jsonl"
    if "ledger" in case:
        ledger.parent.mkdir(parents=True)
        # A string entry is written raw — that's how a fixture plants a corrupt line.
        ledger.write_text(
            "".join((e if isinstance(e, str) else json.dumps(e)) + "\n" for e in case["ledger"]), encoding="utf-8"
        )
    if hook.name == "mcp-dev-ledger.sh":
        # It finds its ledger from its own location, so run a copy that lives in this throwaway repo — the real
        # ledger is never touched, and the cwd in the payload can point anywhere.
        hooks = pathlib.Path(repo) / ".claude" / "hooks"
        hooks.mkdir(parents=True)
        for name in (hook.name, "_hook-common.sh"):
            shutil.copy2(hook.parent / name, hooks / name)
        hook = hooks / hook.name
    run_cwd = cwd if case.get("cwd") == "{GONE}" else repo  # a repo suite's cwd is its repo, unless it's gone
    decision = decision_for(hook, tool, tool_input, run_cwd, case.get("payload"), env=hook_env(case.get("env")), case=case)
    if "expect_ledger" in case or "ledger_count" in case:
        lines = ledger.read_text(encoding="utf-8").splitlines() if ledger.exists() else []
        parsed = []
        for x in lines:
            try:
                parsed.append(json.loads(x))
            except ValueError:
                pass
        have = {f"{e.get('op')}:{e.get('id')}" for e in parsed if isinstance(e, dict)}
        missing = [x for x in case.get("expect_ledger", []) if x not in have]
        if missing:
            return f"ledger-missing {','.join(missing)}", ""
        if "ledger_count" in case and len(lines) != case["ledger_count"]:
            return f"ledger-count {len(lines)}", ""
    return decision


def run_suite(hook_name: str | None, fixtures_name: str, tool: str, root: str | None, scratch: str, board: bool = False) -> tuple[int, int]:
    if hook_name and not (HERE.parent / hook_name).exists():
        print(f"hook not found: {HERE.parent / hook_name}", file=sys.stderr)
        return 1, 1
    skip = OFF_CONTAINER and hook_name in CONTAINER_ONLY
    print(f"\n== {hook_name or fixtures_name} ==" + (" (off the container: every case must pass silently)" if skip else ""))
    failures = total = 0
    for line in (HERE / fixtures_name).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        total += 1
        case = json.loads(line)
        expected = case["expect"]
        hook = HERE.parent / (case.get("hook") or hook_name)
        case_root = root if hook_name or not case.get("repo") else scratch
        if skip:  # the skip contract: a container-only hook on another host lets everything through, silently
            expected = "allow"
            case = {k: v for k, v in case.items() if k not in ("reason", "running", "runningDead", "nudged")}
        if case.get("container_only") and OFF_CONTAINER:
            expected = case.get("expect_off", "allow")
        actual, reason = run_case(hook, case.get("tool", tool), case, case_root, scratch, board)
        ok = actual == expected and case.get("reason", "") in reason
        if ok and expected == "guard-error" and not case.get("close_stderr"):  # the header's exit, not a parse error's
            ok = f"guard-error: {hook.stem}" in reason
        if not ok:
            failures += 1
        label = (case.get("cmd") or json.dumps(case.get("input", case.get("raw", "")))).splitlines()[0][:56]
        if not hook_name:
            label = f"{hook.name[:-3]}: {case['why'][:48]}"
        print(f"{'ok  ' if ok else 'FAIL'}  {expected:<5} got {actual:<7} {label}")
        if not ok:
            print(f"          reason expected: {case['why']}")
    return failures, total


def check_registration() -> tuple[int, int]:
    settings = json.loads((HERE.parent.parent / "settings.json").read_text(encoding="utf-8"))
    print("\n== settings.json registration ==")
    failures = total = 0
    for event, registered in (("PreToolUse", REGISTERED), ("PostToolUse", REGISTERED_POST)):
        found: dict[str, set[str]] = {}
        for entry in settings["hooks"].get(event, []):
            tools = set(entry.get("matcher", "").split("|"))
            for h in entry["hooks"]:
                found.setdefault(pathlib.PurePath(h["command"]).name, set()).update(tools)
        for hook_name, matchers in registered.items():
            for m in matchers:
                total += 1
                ok = m in found.get(hook_name, set())
                failures += not ok
                print(f"{'ok  ' if ok else 'FAIL'}  {hook_name} on {event} {m}")
    # A hook under an event it isn't registered for is dead config — the trace a bad settings.json merge leaves.
    homes: dict[str, set[str]] = {}
    for event, registered in (("PreToolUse", REGISTERED), ("PostToolUse", REGISTERED_POST)):
        for h in registered:
            homes.setdefault(h, set()).add(event)
    for h, pairs in REGISTERED_EVENTS.items():
        homes.setdefault(h, set()).update(event for event, _, _ in pairs)
    for event, entries in settings["hooks"].items():
        for entry in entries:
            for h in entry["hooks"]:
                name = pathlib.PurePath(h["command"].split()[0]).name
                if name in homes and event not in homes[name]:
                    failures += 1
                    total += 1
                    print(f"FAIL  {name} also registered under {event}")
    # settings.json runs each hook by path, so a lost exec bit fails every run silently — and the suites
    # below run hooks via `bash <hook>`, so they'd never notice.
    for hook_name in dict.fromkeys([*REGISTERED, *REGISTERED_POST, *REGISTERED_EVENTS]):
        total += 1
        ok = os.access(HERE.parent / hook_name, os.X_OK)
        failures += not ok
        print(f"{'ok  ' if ok else 'FAIL'}  {hook_name} is executable")
    # `"onFailure": "block"` on every PreToolUse entry of a guard, and on no other entry: a guard that can't start,
    # times out or exits oddly then blocks too. board-heavy is a load cap and stays open (and a PostToolUse call has
    # already run). Each guard opens with the deny-by-default header, before anything it sources.
    for event, entries in settings["hooks"].items():
        for entry in entries:
            for h in entry["hooks"]:
                name = pathlib.PurePath(h["command"].split()[0]).name
                want = event == "PreToolUse" and name in GUARDS
                total += 1
                ok = (h.get("onFailure") == "block") == want
                failures += not ok
                print(f"{'ok  ' if ok else 'FAIL'}  {name} on {event} {entry.get('matcher', '')}: onFailure {h.get('onFailure')!r}"
                      + ("" if ok else f", want {'block' if want else 'none'}"))
    for hook_name in GUARDS:
        text = (HERE.parent / hook_name).read_text(encoding="utf-8")
        head = re.split(r"\n[ \t]*source ", text, maxsplit=1)[0]
        total += 1
        ok = all(x in head for x in (
            "GUARD_OK=0", """trap '[ "$GUARD_OK" = 1 ] || {""", "exit 2; }' EXIT", "exit 2' TERM INT HUP",
            "pass() { GUARD_OK=1; exit 0; }"))
        failures += not ok
        print(f"{'ok  ' if ok else 'FAIL'}  {hook_name} opens with the deny-by-default header")
    # Per script and event: exactly the expected (matcher, args) registrations, so a second, wrong one (`working` on
    # Stop beside `idle`) fails too.
    for hook_name, pairs in REGISTERED_EVENTS.items():
        for event in dict.fromkeys(e for e, _, _ in pairs):
            total += 1
            want = {(m, a) for e, m, a in pairs if e == event}
            got = {
                (entry.get("matcher"), " ".join(h["command"].split()[1:]))
                for entry in settings["hooks"].get(event, [])
                for h in entry["hooks"]
                if pathlib.PurePath(h["command"].split()[0]).name == hook_name
            }
            ok = got == want
            failures += not ok
            print(f"{'ok  ' if ok else 'FAIL'}  {hook_name} on {event}: {sorted(map(str, got)) if not ok else 'as expected'}")
    return failures, total


# --- Compaction hooks (compaction-fixtures.jsonl) ---
# Each case runs one hook in a fresh repo with a PreCompact/PostCompact/SessionStart payload, `claude` on
# PATH replaced by stub-claude.sh, and asserts on exit code, stdout, the hook's log, the stub's recorded argv
# and the files left in localNotes/handoffs/. The stub never reaches the network.
SID = "4cee5162-0000-4000-8000-000000000000"
# Must print nothing (compaction reads their stdout) unless a case sets "stdout_exact": a lane's block, which a case
# with "worktree" (and "lane_file") sets up (lane_repo); {LANEFILE} in it expands to that lane file's path. A case
# with "each_phase" runs once per lane phase in scripts/src/board/tower/lanes.ts (PHASES), {PHASE} expanding to it, so
# the hook's phase list can't drift from the tower's.

SILENT = {"precompact-handoff.sh", "post-compact-summary.sh"}


def disallowed_unscoped(argv: list[str]) -> list[str]:
    """--disallowedTools entries without a (scope): a bare tool name removes the tool and misses the prompt cache."""
    if "--disallowedTools" not in argv:
        return []
    rest = argv[argv.index("--disallowedTools") + 1 :]
    rules = rest[: next((i for i, a in enumerate(rest) if a.startswith("--")), len(rest))]
    return [r for r in rules if "(" not in r]


def lane_repo(root: str, case: dict) -> tuple[str, str]:
    """A lane's layout: a repo at <tmp>/m/.claude/worktrees/<worktree> on "branch" (default: the worktree's name),
    and "lane_file" (an object, or raw text) at <tmp>/m/localNotes/board/lanes/<branch>.json. Returns the repo and
    that lane file's path, which the hook prints."""
    base = pathlib.Path(os.path.realpath(tempfile.mkdtemp(dir=root))) / "m"
    repo = base / ".claude" / "worktrees" / case["worktree"]
    repo.mkdir(parents=True)
    branch = case.get("branch") or case["worktree"]
    subprocess.run(["git", "init", "-q", "-b", branch, str(repo)], check=True)
    for key, value in IDENTITY.items():
        subprocess.run(["git", "-C", str(repo), "config", f"user.{key}", value], check=True)
    lane_file = base / "localNotes" / "board" / "lanes" / f"{branch}.json"
    if "lane_file" in case:
        lane_file.parent.mkdir(parents=True)
        lf = case["lane_file"]
        lane_file.write_text(lf if isinstance(lf, str) else json.dumps(lf), encoding="utf-8")
    return str(repo), str(lane_file)


def compaction_case(hook: pathlib.Path, case: dict, root: str) -> list[str]:
    if "worktree" in case:
        repo, lane_file = lane_repo(root, case)
    else:
        repo, lane_file = make_repo(root, case.get("branch") or "fixture-branch"), ""
    git = ["git", "-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com"]
    if case.get("branch") == "":
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "init"], check=True)
        subprocess.run([*git, "checkout", "-q", "--detach"], check=True)
    handoffs = pathlib.Path(repo) / "localNotes" / "handoffs"
    handoffs.mkdir(parents=True)
    stamps = {  # log lines carry `date -Is` stamps; freshness is judged from them
        "{NOW}": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "{OLD}": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(time.time() - 7200)),
    }
    for f in case.get("setup", []):
        path = handoffs / f["name"]
        content = f["content"]
        for key, value in stamps.items():
            content = content.replace(key, value)
        path.write_text(content + "\n", encoding="utf-8")
        if "age_min" in f:
            old = time.time() - 60 * f["age_min"]
            os.utime(path, (old, old))

    stub_dir = tempfile.mkdtemp(dir=root)
    if not case.get("no_claude"):
        shutil.copy(HERE / "stub-claude.sh", pathlib.Path(stub_dir) / "claude")
        os.chmod(pathlib.Path(stub_dir) / "claude", 0o755)
    gh = pathlib.Path(stub_dir) / "gh"  # post-compact-context.sh calls gh; never let a fixture reach GitHub
    gh.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
    os.chmod(gh, 0o755)
    argv_file = pathlib.Path(stub_dir) / "argv.txt"
    transcript = pathlib.Path(stub_dir) / "transcript.jsonl"
    if case.get("transcript", True):
        transcript.write_text("{}\n", encoding="utf-8")

    cwd = os.path.join(repo, case["subdir"]) if "subdir" in case else repo
    os.makedirs(cwd, exist_ok=True)
    payload = {"session_id": case.get("session_id", SID), "transcript_path": str(transcript), "cwd": cwd}
    if "trigger" in case:
        payload["trigger"] = case["trigger"]
    if "custom" in case:
        payload["custom_instructions"] = case["custom"]
    if "summary" in case:
        payload["compact_summary"] = case["summary"]
    env = {k: v for k, v in os.environ.items() if k not in ("APERTURE_HANDOFF_FORK", "GH_REPO", "GH_TOKEN")}
    path = env["PATH"]
    if case.get("no_claude"):  # drop every PATH dir holding a real claude; HOME hides ~/.local/bin/claude
        if PROFILE == "mac":  # PATH is one farm of links, so hide claude in it rather than drop the dir
            path = farm(("claude",), None, path)
        path = ":".join(d for d in path.split(":") if not os.access(os.path.join(d, "claude"), os.X_OK))
        env["HOME"] = stub_dir
    env.update(PATH=f"{stub_dir}:{path}", APERTURE_HANDOFF_TIMEOUT="2", STUB_ARGV_FILE=str(argv_file))
    env.update(case.get("stub", {}), **case.get("env", {}))
    if case.get("tools"):  # tools replaced on the hook's PATH ({name: script}), e.g. a hostname that says "not COI"
        env["PATH"] = f"{stub_dir}:" + farm((), case["tools"], path)
    # Off the container the handoff is skipped by design (Q5): every precompact case then checks that skip instead.
    skip = OFF_CONTAINER and case["hook"] == "precompact-handoff.sh" and case.get("host") != "mac"
    if skip:
        case = {"hook": case["hook"], "why": case["why"], "called": False, "stdout_empty": True,
                "log": ["skip reason=not-container"], "absent": [".lock-*"]}
    held = None
    if case.get("hold_lock"):  # flock(2), the same lock flock(1) takes in the hook
        held = open(handoffs / f".lock-{SID[:8]}", "w")
        fcntl.flock(held, fcntl.LOCK_EX)
    try:
        proc = subprocess.run([HOOK_SHELL, str(hook)], input=json.dumps(payload), capture_output=True, text=True, env=env)
    finally:
        if held:
            held.close()

    problems = []
    if proc.returncode != 0:
        problems.append(f"exit {proc.returncode}: {home_safe(proc.stderr.strip())[:120]}")
    if "stdout_exact" in case:  # a lane's block: exactly these lines, nothing else
        want = "".join(line.replace("{LANEFILE}", lane_file) + "\n" for line in case["stdout_exact"])
        if proc.stdout != want:
            problems.append(f"stdout {proc.stdout[:200]!r}, want {want[:200]!r}")
    elif (case.get("stdout_empty") or case["hook"] in SILENT) and proc.stdout.strip():
        problems.append(f"stdout not empty: {proc.stdout.strip()[:80]}")
    if case.get("stderr_empty") and proc.stderr.strip():
        problems.append(f"stderr not empty: {home_safe(proc.stderr.strip())[:80]}")
    problems += [f"stdout lacks {x!r}" for x in case.get("stdout", []) if x not in proc.stdout]
    problems += [f"stdout has {x!r}" for x in case.get("stdout_absent", []) if x in proc.stdout]
    if "called" in case and argv_file.exists() != case["called"]:
        problems.append(f"stub called={argv_file.exists()}, expected {case['called']}")
    argv = argv_file.read_text(encoding="utf-8") if argv_file.exists() else ""
    problems += [f"argv lacks {x!r}" for x in case.get("argv", []) if x not in argv]
    argv_lines = [line for line in argv.splitlines() if not line.startswith("instructions: ")]
    argv_only = "\n".join(argv_lines)
    problems += [f"unscoped deny rule {r!r}" for r in disallowed_unscoped(argv_lines)]
    problems += [f"argv has {x!r}" for x in case.get("argv_absent", []) if x in argv_only]
    log_path = handoffs / "precompact.log"
    log = log_path.read_text(encoding="utf-8") if log_path.exists() else ""
    problems += [f"log lacks {x!r} (log: {log.strip()[-120:]!r})" for x in case.get("log", []) if x not in log]
    problems += [f"log has {x!r}" for x in case.get("log_absent", []) if x in log]
    problems += [f"no file {g}" for g in case.get("exists", []) if not list(handoffs.glob(g))]
    problems += [f"left behind {g}" for g in case.get("absent", []) if list(handoffs.glob(g))]
    for g, needles in case.get("contains", {}).items():
        text = "".join(f.read_text(encoding="utf-8") for f in handoffs.glob(g))
        problems += [f"{g} lacks {x!r}" for x in needles if x not in text]
    return problems


def lane_phases() -> list[str]:
    src = (REPO_ROOT / "scripts" / "src" / "board" / "tower" / "lanes.ts").read_text(encoding="utf-8")
    body = src.split("export const PHASES = [", 1)[1].split("]", 1)[0]
    return [w.strip().strip("'\"") for w in body.split(",") if w.strip()]


def run_compaction_suite(root: str) -> tuple[int, int]:
    print("\n== compaction hooks ==")
    failures = total = 0
    cases = []
    for line in (HERE / "compaction-fixtures.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        case = json.loads(line)
        if case.get("each_phase"):
            for ph in lane_phases():
                cases.append(json.loads(line.replace("{PHASE}", ph)))
        else:
            cases.append(case)
    if len(lane_phases()) != 11:  # the hook's case list names 11; a new phase needs it added there too
        failures += 1
        print(f"FAIL  lanes.ts PHASES has {len(lane_phases())} phases, the lane block's list 11")
    for case in cases:
        if case.get("host") == ("container" if OFF_CONTAINER else "mac"):
            continue  # a case for the other host class
        total += 1
        problems = compaction_case(HERE.parent / case["hook"], case, root)
        failures += bool(problems)
        print(f"{'FAIL' if problems else 'ok  '}  {case['hook']:<24} {case['why'][:64]}")
        for problem in problems:
            print(f"          {problem}")
    return failures, total


# --- Hub self-check (hub-nudge-fixtures.jsonl) ---
# board-hub-nudge.sh check: a case's turn (its "tools" as assistant tool_use lines, or "lines", or "raw" text) on
# stdin, TURN_PROMPT / TURN_REPLY in the environment, and the ids it prints compared with "expect" in order. A case
# with "log" runs with HUB_NUDGE_LOG=1 on a temp board: its history lines' {check, match}, in order, and the prompt's
# own text nowhere in them.


def hub_nudge_turn(case: dict) -> str:
    if "raw" in case:
        return case["raw"]
    lines = case.get("lines")
    if lines is None:
        lines = [
            {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": t["name"], "input": t["input"]}]}}
            for t in case.get("tools", [])
        ]
    return "".join(json.dumps(line) + "\n" for line in lines)


def run_hub_nudge_suite() -> tuple[int, int]:
    print("\n== board-hub-nudge.sh ==")
    failures = total = 0
    for line in (HERE / "hub-nudge-fixtures.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        total += 1
        case = json.loads(line)
        env = {**os.environ, "TURN_PROMPT": case.get("prompt", ""), "TURN_REPLY": case.get("reply", "")}
        board = tempfile.mkdtemp(prefix="hub-nudge-")
        if "log" in case:
            env.update(HUB_NUDGE_LOG="1", HUB_NUDGE_SESSION="dispatch", APERTURE_BOARD_DIR=board)
        r = subprocess.run(
            [HOOK_SHELL, str(HERE.parent / "board-hub-nudge.sh"), "check"],
            input=hub_nudge_turn(case), capture_output=True, text=True, env=env, timeout=20,
        )
        got = [x for x in r.stdout.splitlines() if x]
        problems = [f"rc={r.returncode} {home_safe(r.stderr.strip())[:120]}"] if r.returncode or r.stderr else []
        problems += [] if got == case["expect"] else [f"want {case['expect']}, got {got}"]
        if "log" in case:
            text = "".join(f.read_text(encoding="utf-8") for f in pathlib.Path(board, "history").glob("nudges-*.jsonl"))
            rows = [json.loads(x) for x in text.splitlines() if x]
            logged = [{"check": x["check"], "match": x["match"]} for x in rows]
            problems += [] if logged == case["log"] else [f"log {logged}, want {case['log']}"]
            problems += [f"row lacks t/session: {x}" for x in rows if not x.get("t") or x.get("session") != "dispatch"]
            problems += ["the prompt's text was logged"] if "private words" in text else []
        shutil.rmtree(board, ignore_errors=True)
        failures += bool(problems)
        print(f"{'FAIL' if problems else 'ok  '}  {case['why'][:88]}")
        for problem in problems:
            print(f"          {problem}")
    return failures, total


# --- Self-compact hand-off (handoff-fixtures.jsonl) ---
# board-heartbeat.sh against a temp "main" repo: this checkout's heartbeat and scripts/board/ committed, with a stub
# self-compact.sh that records "<who> <argv>" to $STUB_MARK, then hangs or fails per $STUB_MODE. A fake cgroup and a
# temp board (board_env). The hook's parent is a process named `claude` (a bash copy) whose pid names the flag. Keys:
# "state" (idle | working), "flag" (write <board>/self-compact/<pid>.req), "mode" (STUB_MODE: hang | fail),
# "stop_hook_active" (in the payload), "payload_raw" (the payload's text instead), "inherit_git" (GIT_DIR or
# GIT_COMMON_DIR set in the hook's env to an unrelated repo), "main" (dirty: lib.sh edited; untracked / untracked-lib: the script / lib.sh
# never committed; deleted: removed from the tree; hidden: removed under
# skip-worktree; hidden-edit / hidden-lib: the script / lib.sh edited under skip-worktree, where `git diff` reads
# clean; filtered: lib.sh edited behind a clean filter that strips the edit; replaced: lib.sh edited and HEAD replaced
# (refs/replace/) by a commit holding the edit; other-dirty: board.sh edited, which the script never runs), "from_worktree" (run the hook from a lane
# worktree whose own stub differs), "ran" (main's stub ran, as `stop <pid>`, stdin /dev/null, no git config env), "max_sec" (the hook's wall
# time).
STUB_SELF_COMPACT = (
    "#!/bin/bash\nprintf '%s %s stdin=%s gitcfg=%s\\n' {who} \"$*\" \"$(readlink /proc/self/fd/0)\" \"${{GIT_CONFIG_GLOBAL-unset}}${{GIT_CONFIG_NOSYSTEM-unset}}\" >>\"$STUB_MARK\"\n"
    'case "${{STUB_MODE:-}}" in hang) exec /bin/sleep 30 ;; fail) exit 1 ;; esac\n'
)


def handoff_case(case: dict, root: str) -> list[str]:
    tmp = pathlib.Path(os.path.realpath(tempfile.mkdtemp(dir=root)))
    main = tmp / "main"
    shutil.copytree(REPO_ROOT / "scripts" / "board", main / "scripts" / "board")
    (main / ".claude" / "hooks").mkdir(parents=True)
    shutil.copy(HERE.parent / "board-heartbeat.sh", main / ".claude" / "hooks" / "board-heartbeat.sh")
    script = main / "scripts" / "board" / "self-compact.sh"
    script.write_text(STUB_SELF_COMPACT.format(who="main"), encoding="utf-8")
    os.chmod(script, 0o755)
    (main / ".gitignore").write_text(".claude/worktrees/\n", encoding="utf-8")
    git = ["git", "-C", str(main), "-c", "user.name=fixture", "-c", "user.email=fixture@example.com"]
    subprocess.run(["git", "init", "-q", "-b", "main", str(main)], check=True)
    held = {"untracked": script, "untracked-lib": main / "scripts" / "board" / "lib.sh"}.get(case.get("main", ""))
    if held:
        held.rename(tmp / "held")
    subprocess.run([*git, "add", "-A"], check=True)
    subprocess.run([*git, "commit", "-q", "-m", "init"], check=True)
    if held:
        (tmp / "held").rename(held)
    elif case.get("main") == "dirty":
        with open(main / "scripts" / "board" / "lib.sh", "a", encoding="utf-8") as f:
            f.write("# edited\n")
    elif case.get("main") == "deleted":
        script.unlink()
    elif case.get("main") == "hidden":
        subprocess.run([*git, "update-index", "--skip-worktree", "scripts/board/self-compact.sh"], check=True)
        script.unlink()
    elif case.get("main") == "hidden-edit":
        subprocess.run([*git, "update-index", "--skip-worktree", "scripts/board/self-compact.sh"], check=True)
        script.write_text(STUB_SELF_COMPACT.format(who="edited"), encoding="utf-8")
    elif case.get("main") == "hidden-lib":
        subprocess.run([*git, "update-index", "--skip-worktree", "scripts/board/lib.sh"], check=True)
        with open(main / "scripts" / "board" / "lib.sh", "a", encoding="utf-8") as f:
            f.write("# edited\n")
    elif case.get("main") == "filtered":  # main's own clean filter maps the edit away, so git diff reads clean
        subprocess.run([*git, "config", "filter.fx.clean", "sed /edited/d"], check=True)
        (main / ".git" / "info").mkdir(exist_ok=True)
        (main / ".git" / "info" / "attributes").write_text("scripts/board/lib.sh filter=fx\n", encoding="utf-8")
        with open(main / "scripts" / "board" / "lib.sh", "a", encoding="utf-8") as f:
            f.write("# edited\n")
    elif case.get("main") == "replaced":
        first = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        with open(main / "scripts" / "board" / "lib.sh", "a", encoding="utf-8") as f:
            f.write("# edited\n")
        subprocess.run([*git, "add", "scripts/board/lib.sh"], check=True)
        tree = subprocess.run([*git, "write-tree"], check=True, capture_output=True, text=True).stdout.strip()
        second = subprocess.run(
            [*git, "commit-tree", tree, "-p", first, "-m", "edited"], check=True, capture_output=True, text=True
        ).stdout.strip()  # plumbing: no commit hooks
        subprocess.run([*git, "replace", first, second], check=True)
    elif case.get("main") == "other-dirty":
        with open(main / "scripts" / "board" / "board.sh", "a", encoding="utf-8") as f:
            f.write("# edited\n")
    hooks = main / ".claude" / "hooks"
    cwd = main
    if case.get("from_worktree"):
        cwd = main / ".claude" / "worktrees" / "lane-x"
        subprocess.run([*git, "worktree", "add", "-q", "-b", "lane-x", str(cwd)], check=True)
        (cwd / "scripts" / "board" / "self-compact.sh").write_text(STUB_SELF_COMPACT.format(who="worktree"), encoding="utf-8")
        hooks = cwd / ".claude" / "hooks"

    env = board_env(case, str(tmp))
    local_git = subprocess.run(["git", "rev-parse", "--local-env-vars"], capture_output=True, text=True).stdout.split()
    for k in ("TMUX_PANE", "APERTURE_HANDOFF_FORK", "STUB_MODE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", *local_git):
        env.pop(k, None)
    if case.get("inherit_git"):  # an inherited repo variable pointing elsewhere: main must still be this script's
        other = tmp / "other"
        subprocess.run(["git", "init", "-q", str(other)], check=True)
        env[case["inherit_git"]] = str(other / ".git")
    mark = tmp / "mark"
    env.update(STUB_MARK=str(mark), **({"STUB_MODE": case["mode"]} if "mode" in case else {}))
    claude = tmp / "bin" / "claude"
    claude.parent.mkdir()
    shutil.copy("/bin/bash", claude)
    os.chmod(claude, 0o755)
    go, payload = tmp / "go", tmp / "payload.json"
    body = {"session_id": SID, "cwd": str(cwd), "hook_event_name": "Stop", "stop_hook_active": case.get("stop_hook_active", False)}
    payload.write_text(case.get("payload_raw") or json.dumps(body), encoding="utf-8")
    # `; exit $?` keeps bash from exec'ing the hook in place of the `claude` process (its pid names the flag).
    wrapper = 'while [ ! -e "$1" ]; do /bin/sleep 0.02; done; bash "$0" "$2" <"$3"; exit $?'
    proc = subprocess.Popen(
        [str(claude), "-c", wrapper, str(hooks / "board-heartbeat.sh"), str(go), case.get("state", "idle"), str(payload)],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    if case.get("flag"):
        flags = pathlib.Path(env["APERTURE_BOARD_DIR"]) / "self-compact"
        flags.mkdir(parents=True)
        (flags / f"{proc.pid}.req").write_text("1 1 1 2026-11-19T10:00:00Z\n", encoding="utf-8")
    start = time.time()
    go.touch()
    try:
        out, err = proc.communicate(timeout=20)
    except subprocess.TimeoutExpired:
        proc.kill()
        return ["the hook did not return in 20 s"]
    took = time.time() - start
    problems = []
    if proc.returncode != 0:
        problems.append(f"exit {proc.returncode}")
    if out or err:
        problems.append(f"output {(out + err)[:120]!r}")
    if took > case.get("max_sec", 5):
        problems.append(f"took {took:.1f} s, max {case.get('max_sec', 5)}")
    end = time.time() + (3 if case["ran"] else 1.5)  # a detached run that wrongly happens shows up within this
    while time.time() < end and not (case["ran"] and mark.exists()):
        time.sleep(0.05)
    got = mark.read_text(encoding="utf-8") if mark.exists() else ""
    want = f"main stop {proc.pid} stdin=/dev/null gitcfg=unsetunset\n" if case["ran"] else ""
    if got != want:
        problems.append(f"stub ran {got!r}, want {want!r}")
    return problems


def run_handoff_suite(root: str) -> tuple[int, int]:
    print("\n== board-heartbeat.sh hand-off ==")
    failures = total = 0
    for line in (HERE / "handoff-fixtures.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        total += 1
        case = json.loads(line)
        problems = handoff_case(case, root)
        failures += bool(problems)
        print(f"{'FAIL' if problems else 'ok  '}  {case['why'][:88]}")
        for problem in problems:
            print(f"          {problem}")
    return failures, total


def mac_profile() -> None:
    """--profile mac: the hooks see a Mac (Appendix C of the lane plan; .claude/hooks/README.md → Testing)."""
    global HOOK_SHELL, OFF_CONTAINER
    b32 = bash32()
    HOOK_SHELL, OFF_CONTAINER = b32, True
    # GNU-only flags a Mac's tools don't take: the wrapper fails loudly instead of quietly working.
    refuse = lambda tool, pat: (
        "#!/bin/sh\nfor a in \"$@\"; do case \"$a\" in " + pat + ") echo \"" + tool
        + " (Mac profile): GNU-only flag $a\" >&2; exit 64 ;; esac; done\nexec " + shutil.which(tool) + ' "$@"\n'
    )
    stubs = {
        "bash": "#!/bin/sh\nexec " + b32 + ' "$@"\n',
        "uname": "#!/bin/sh\ncase \"${1:-}\" in ''|-s) echo Darwin ;; -m) echo arm64 ;; *) exec "
        + shutil.which("uname") + ' "$@" ;; esac\n',
        "hostname": "#!/bin/sh\necho mac-host.local\n",
        "date": refuse("date", "-d|--date*|-Is|--iso*|--rfc*"),
        "find": refuse("find", "-printf|-fprintf|-regextype|-readable"),
        "stat": refuse("stat", "-c|--format*|--printf*"),
        "grep": refuse("grep", "-P|--perl-regexp"),
    }
    os.environ["PATH"] = farm(("flock", "timeout", "setsid"), stubs)
    cg = tempfile.mkdtemp(prefix="no-cgroup-", dir=FARM_ROOT)
    os.environ["APERTURE_CGROUP_DIR"] = cg  # the board's container test reads this dir: empty, like a Mac


def host_report() -> str:
    """The header of a --report: the host, the shell hooks start under, each tool's path and version."""
    def first(cmd: list[str]) -> str:
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
            return (r.stdout or r.stderr).strip().splitlines()[0] if (r.stdout or r.stderr).strip() else f"rc={r.returncode}"
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"unavailable ({exc.__class__.__name__})"
    u = os.uname()  # no nodename: a Mac's is often its owner's name, and this text gets pasted
    home = os.path.expanduser("~")
    tilde = lambda p: "~" + p[len(home):] if p and home != "/" and p.startswith(home + "/") else p
    lines = [f"host: {u.sysname} {u.release} {u.machine}", f"profile: {PROFILE or 'none'}",
             f"hooks start under: {tilde(HOOK_SHELL)} — {first([HOOK_SHELL, '--version'])}"]
    if PROFILE == "mac":
        lines.append("tools: this host's own (GNU) builds, behind wrappers that refuse GNU-only flags — not BSD's")
    for tool in ("jq", "git", "python3", "node", "grep", "sed", "find", "date", "stat", "hostname", "flock", "timeout", "setsid", "claude"):
        where = tilde(shutil.which(tool))
        ver = first([tool, "--version"]) if where else ""
        lines.append(f"{tool}: {where or 'MISSING'}{'  ' + ver if ver else ''}")
    return "\n".join(lines) + "\n"


# --time: each guard's benign payload, the call it sees most. (hook, tool, tool_input, needs a repo)
TIMED = [
    ("coi-reverse-shell-guard.sh", "Bash", {"command": "ls"}, False),
    ("gh-safety-guard.sh", "Bash", {"command": "ls"}, False),
    ("gh-safety-guard.sh", "Bash", {"command": "git commit -m 'added timing case'"}, True),
    ("precommit-guard.sh", "Bash", {"command": "ls"}, False),
    ("precommit-guard.sh", "Bash", {"command": "git commit -m 'added timing case'"}, True),
    ("secrets-read-guard.sh", "Read", {"file_path": "/etc/hostname"}, False),
    ("secrets-read-guard.sh", "Grep", {"pattern": "x", "glob": "*", "path": "{REPO}"}, True),
    ("coi-grep-guard.sh", "Grep", {"pattern": "x"}, False),
    ("main-branch-guard.sh", "Write", {"file_path": "{REPO}/x.txt"}, True),
    ("mcp-dev-ledger.sh", "mcp__aperture-dev__update_task", {"id": "t1", "title": "x"}, False),
    ("board-heavy-guard.sh", "Bash", {"command": "ls"}, False),
]


def time_guards(n: int, root: str) -> int:
    print(f"{'guard':<28} {'payload':<44} {'median':>7} {'p90':>7}  (ms, {n} runs, {HOOK_SHELL})")
    repo = make_repo(root, "fixture-branch")
    shutil.copy2(REPO_ROOT / "identifiers.json", pathlib.Path(repo) / "identifiers.json")
    src = pathlib.Path(repo) / "scripts" / "src"
    src.mkdir(parents=True)
    for name in ("identifiers.ts", "identifiers-scan.ts", "mac-root.ts", "commit-identity.ts"):
        shutil.copy2(REPO_ROOT / "scripts" / "src" / name, src / name)
    (pathlib.Path(repo) / "staged.txt").write_text("plain text\n", encoding="utf-8")
    subprocess.run(["git", "-C", repo, "add", "staged.txt"], check=True)
    for hook_name, tool, tool_input, needs_repo in TIMED:
        tool_input = json.loads(json.dumps(tool_input).replace("{REPO}", repo))
        payload = json.dumps({"hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input,
                              **({"cwd": repo} if needs_repo else {})})
        ms = []
        for _ in range(n):
            t = time.perf_counter()
            subprocess.run([HOOK_SHELL, str(HERE.parent / hook_name)], input=payload, capture_output=True, text=True, env=hook_env(None))
            ms.append((time.perf_counter() - t) * 1000)
        ms.sort()
        print(f"{hook_name:<28} {tool + ' ' + json.dumps(tool_input)[:38]:<44} {statistics.median(ms):>7.1f} {ms[int(0.9 * (n - 1))]:>7.1f}")
    return 0


class Tee:
    def __init__(self, *streams):
        self.streams = streams

    def write(self, s):
        for st in self.streams:
            st.write(s)

    def flush(self):
        for st in self.streams:
            st.flush()


def main() -> int:
    global HOOK_SHELL, PROFILE, FARM_ROOT
    ap = argparse.ArgumentParser(description="Run the hook fixtures (see the module docstring).")
    ap.add_argument("--profile", choices=["mac"])
    ap.add_argument("--bash")
    ap.add_argument("--report")
    ap.add_argument("--time", type=int)
    args = ap.parse_args()
    if args.profile and DARWIN:
        ap.error("--profile mac emulates a Mac; on a Mac run it bare")
    report = open(args.report, "w", encoding="utf-8") if args.report else None
    if report:
        sys.stdout = Tee(sys.__stdout__, report)
    with tempfile.TemporaryDirectory() as farms:
        FARM_ROOT = farms
        if args.profile:
            PROFILE = args.profile
            mac_profile()
        if args.bash:
            HOOK_SHELL = args.bash
        if report:
            print(host_report())
        try:
            with tempfile.TemporaryDirectory() as root:
                if args.time:
                    return time_guards(args.time, root)
                return run_all(root)
        finally:
            if report:
                sys.stdout.flush()
                sys.stdout = sys.__stdout__
                report.close()


def check_parse() -> tuple[int, int]:
    """Every hook and helper parses under the shell hooks start under: a 3.2 parse error is a whole hook gone."""
    print(f"\n== parse ({HOOK_SHELL} -n) ==")
    failures = total = 0
    for f in sorted([*HERE.parent.glob("*.sh"), *HERE.glob("*.sh")]):
        total += 1
        r = subprocess.run([HOOK_SHELL, "-n", str(f)], capture_output=True, text=True)
        failures += r.returncode != 0
        print(f"{'ok  ' if r.returncode == 0 else 'FAIL'}  {f.relative_to(HERE.parent)}" + (f": {home_safe(r.stderr.strip())[:120]}" if r.returncode else ""))
    return failures, total


def run_all(root: str) -> int:
    failures, total = check_registration()
    f, t = check_parse()
    failures += f
    total += t
    for hook_name, fixtures_name, tool, needs_repo, *opts in SUITES:  # each repo-needing fixture gets a fresh repo
        board = "board" in opts
        f, t = run_suite(hook_name, fixtures_name, tool, root if needs_repo or board else None, root, board)
        failures += f
        total += t
    f, t = run_compaction_suite(root)
    failures += f
    total += t
    if OFF_CONTAINER:  # board hooks exit at their cgroup test off the container; their suites need the board
        print("\n== board-heartbeat.sh hand-off, board-hub-nudge.sh ==\nskipped: container-only (the board)")
    else:
        f, t = run_handoff_suite(root)
        failures += f
        total += t
        f, t = run_hub_nudge_suite()
        failures += f
        total += t
    print(f"\n{total - failures}/{total} passed" + (f" (profile {PROFILE}, {HOOK_SHELL})" if PROFILE else f" ({HOOK_SHELL})"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
