// @aperture/scripts — the Bash guards' text-only deny arms, ported so plan-lint can refuse a census search the plan
// reviewer couldn't type (docs/ops/PLAN.md → Change census). Pure, like lint.ts: no imports, no fs, no spawn,
// erasable syntax. The guards stay the wall; this is a convenience that leans toward flagging.
//
// Source of truth: the guards' own fixture files (.claude/hooks/testdata/reverse-shell-fixtures.jsonl and
// gh-safety-fixtures.jsonl). hook-deny.test.ts holds each port to its guard's answer on every compared case, both
// ways, and the gate reruns it on any change under .claude/hooks/ or to .claude/settings.json. A guard change adds a
// fixture (.claude/rules/agent-config.md), so drift turns that branch red; the fix is here.
//
// Translation rules: a `grep -E` arm runs per line, a `=~`/`case` arm on the whole string; the COI arms see the
// lowercased text (U+0130 mapped to a plain i first, as bash does); negated POSIX classes become ASCII classes and
// positive ones \s or [\p{L}\p{N}], so the port flags at least what the guard does; the case-insensitive secrets arm
// takes `iu` (GNU grep folds the long s onto s). git's option loop is walked, never one regex: that backtracks
// exponentially.

// The registered Bash hooks (.claude/settings.json, the Bash matcher), and why each is or isn't mirrored here.
export const BASH_HOOKS: Record<string, string> = {
  'coi-reverse-shell-guard.sh':
    'mirrored: coiDeny (the search-load arm reduced to a command starting git grep)',
  'gh-safety-guard.sh':
    'mirrored: ghSafetyDeny (not its -C directory or current-branch arms: checkout state)',
  'precommit-guard.sh': 'not mirrored: its denies read the branch, the staged diff and the message',
  'validation-cadence.sh': 'not mirrored: it never denies',
  'board-heavy-guard.sh': 'not mirrored: it exits at once on a command starting git',
};

// ---- coi-reverse-shell-guard.sh, with _coi-patterns.sh and _search-load.sh ----

const TOK = String.raw`(?:^|[^A-Za-z0-9_.-])`; // COI's token anchor, negated class → ASCII
const SP = String.raw`[ \t\n\r\f\v]`; // [[:space:]] where the guard negates it
const NSP = String.raw`[^ \t\n\r\f\v]`;
const re = (s: string, f = 'u') => new RegExp(s, f);

const SHELLS = re(
  `${TOK}(?:bash|sh|zsh|ksh|dash|ash|fish|csh|tcsh|mksh|oksh|lksh|posh|yash|rbash) -i`,
);
const NETCAT = re(`${TOK}(?:nc|ncat|nc\\.traditional|nc\\.openbsd) -e`);
const PERLIO = re(`${TOK}perl -mio(?:::socket|[^:A-Za-z0-9_]|$)`);
const ONELINER = re(`${TOK}(?:python3? -c|perl -e|php -r|ruby -e)`);
const SOCKET_NAMES = ['socket.socket', 'fsockopen', 'system.net.sockets', 'ruby -rsocket'];
const QUAD = /(?:^|\s)[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?:\s|$)/u;
const HOSTPORT = /[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+:[0-9]{1,5}/u;
const DEVNET = re(`/dev/(?:tcp|udp)/[^ \\t\\n\\r\\f\\v"';|&<>()]`);
const NC = re(`${TOK}nc${NSP}*\\s[^;|&\\n]*-e`);
const NCTOK = re(`${TOK}nc${NSP}*\\s`);
const GLUED_E = /[\p{L}\p{N}]-e/u;
const NODE = re(`${TOK}node (?:-e|-p|--eval|--print)`);
const NODE_MODULE = /child_process/; // a regex literal: no quoted module name in this file

function netIndicator(t: string): boolean {
  if (/socket|fsockopen|sockaddr|tcp|udp/.test(t)) return true;
  return QUAD.test(t) || HOSTPORT.test(t.replaceAll('127.0.0.1:', ''));
}

function killShape(t: string): string | undefined {
  if (SHELLS.test(t) || NETCAT.test(t) || SOCKET_NAMES.some((s) => t.includes(s)) || PERLIO.test(t))
    return 'kill shape';
  if (
    (t.includes('socat') || t.includes('powershell')) &&
    (netIndicator(t) || (t.includes('socat') && (t.includes('exec:') || t.includes('system:'))))
  )
    return 'kill shape';
  if (ONELINER.test(t) && netIndicator(t)) return 'kill shape (one-liner with a network token)';
  return undefined;
}

// _search-load.sh for a command that is one `git grep`: `pad` (a .{M,N} with either bound 20 or more) and `scope`
// (--no-index/--untracked on a checkout root: the lint can't see the cwd, so it assumes one).
const PAD = /\.\\?\{(\d*),?(\d*)\\?\}/g;
const LONG_VALUE = new Set([
  '--include',
  '--exclude',
  '--exclude-dir',
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--max-count',
  '--context',
  '--after-context',
  '--before-context',
  '--max-depth',
  '--threads',
  '--max-columns',
  '--replace',
  '--encoding',
  '--sort',
  '--sortr',
  '--color',
  '--colors',
  '--max-filesize',
]);
const norm = (p: string) => {
  while (p.startsWith('./')) p = p.slice(2);
  if (p !== '/') p = p.replace(/\/$/, '');
  return p || '.';
};
const rootish = (p: string) => {
  const n = norm(p);
  return (
    ['.', '/', '~', '$HOME', '${HOME}', '$PWD', '.claude', '.claude/worktrees'].includes(n) ||
    n.startsWith('/') ||
    /^\.\.(\/\.\.)*$/.test(n)
  );
};

function searchLoad(raw: string): string | undefined {
  const m = /^\s*git\s+grep(?:\s|$)/.exec(raw);
  if (!m) return undefined;
  for (const [, lo, hi] of raw.matchAll(PAD))
    for (const v of [lo!, hi!]) if (v && (v.length > 3 || Number(v) >= 20)) return 'pad';
  const w = raw
    .slice(m[0].length)
    .replace(/"[^"]*"|'[^']*'/g, 'Q')
    .split(/\s+/)
    .filter(Boolean);
  let noidx = false;
  let pat = false;
  let dd = false;
  const pos: string[] = [];
  for (let i = 0; i < w.length; i++) {
    const a = w[i]!;
    if (dd) pos.push(a);
    else if (a === '--') dd = true;
    else if (a === '--no-index' || a === '--untracked') noidx = true;
    else if (a === '--regexp' || a === '--file') ((pat = true), i++);
    else if (a.startsWith('--regexp=') || a.startsWith('--file=')) pat = true;
    else if (LONG_VALUE.has(a)) i++;
    else if (a.startsWith('--')) continue;
    else if (a.length > 1 && a.startsWith('-')) {
      for (let j = 1; j < a.length; j++)
        if ('efABCm'.includes(a[j]!)) {
          if ('ef'.includes(a[j]!)) pat = true;
          if (j === a.length - 1) i++;
          break;
        }
    } else pos.push(a);
  }
  if (!noidx) return undefined;
  const paths = pat ? pos : pos.slice(1);
  return !paths.length || paths.some(rootish) ? 'scope' : undefined;
}

// The class of a deny coi-reverse-shell-guard.sh gives on this command's text, else undefined.
export function coiDeny(command: string): string | undefined {
  const lc = command.replaceAll('\u0130', 'i').toLowerCase();
  const kill = killShape(lc);
  if (kill) return kill;
  const t = lc
    .replaceAll('/dev/tcp/localhost/', '')
    .replaceAll('/dev/tcp/127.0.0.1/', '')
    .replaceAll('/dev/udp/localhost/', '')
    .replaceAll('/dev/udp/127.0.0.1/', '');
  if (DEVNET.test(t)) return 'a network device path';
  const s = lc.replaceAll('\\\n', ' ');
  if (NC.test(s) || (NCTOK.test(s) && GLUED_E.test(s))) return 'netcat exec';
  if (NODE.test(lc) && NODE_MODULE.test(lc) && lc.includes('net')) return 'node exec';
  if (lc.includes('/curl') || lc.includes('/wget')) return 'a slash before curl or wget';
  const load = searchLoad(command);
  return load && `search load: ${load}`;
}

// ---- gh-safety-guard.sh ----

const ARG = String.raw`(?:[^\s"']+|"[^"]*"|'[^']*')`;
// One git global option, tried sticky at an offset just past its whitespace.
const OPTS = [
  re(`-[Cc]\\s+${ARG}`, 'uy'),
  re(`--(?:git-dir|work-tree|namespace|exec-path|config-env)\\s+${ARG}`, 'uy'),
  re(`--[a-z-]+(?:=${ARG})?`, 'uy'),
  /-[a-zA-Z]+/uy,
];
const WS = /\s+/uy;
const PUSH = /\s+push\b/uy;
const GIT_WORD = /\bgit/g;

// The offsets just past `push` where `\bgit(\s+<option>)*\s+push\b` matches in this line. Each offset is visited
// once over the whole line, so it's linear in the options, never the exponential backtrack of one regex.
function pushEnds(line: string): number[] {
  const seen = new Set<number>();
  const ends: number[] = [];
  for (const g of line.matchAll(GIT_WORD)) {
    const todo = [g.index + 3];
    while (todo.length) {
      const at = todo.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      PUSH.lastIndex = at;
      if (PUSH.test(line)) ends.push(PUSH.lastIndex);
      WS.lastIndex = at;
      if (!WS.test(line)) continue;
      const from = WS.lastIndex;
      for (const o of OPTS) {
        // every length an option can take; only a word end can be followed by \s, so the longest is enough, except
        // that -C <dir> and a bare -C both apply
        o.lastIndex = from;
        if (o.test(line)) todo.push(o.lastIndex);
      }
    }
  }
  return ends;
}

// `\s+([^|;&]*\s)?X` right after a push: X at a word start before the command ends.
function afterPush(line: string, end: number, x: RegExp): boolean {
  const tail = line.slice(end);
  if (!/^\s/.test(tail)) return false;
  for (let p = 1; p <= tail.length; p++) {
    if (/\s/.test(tail[p - 1]!)) {
      x.lastIndex = p;
      if (x.test(tail)) return true;
    }
    if ('|;&'.includes(tail[p - 1]!)) return false;
  }
  return false;
}

const RM_RF = /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b/;
const RESET = /\bgit\s+reset\s+--hard\b/;
const CLEAN = /\bgit\s+clean\s+-[a-zA-Z]*f/;
const BRANCH_D = /\bgit\s+branch\s+-D\b/;
const BOT = /(?:\bpnpm\s+(?:run\s+)?bot|bot\/cli\.ts)\b/;
const BOT_ARGS = /(?:\bpnpm\s+(?:run\s+)?bot|bot\/cli\.ts)\b[^|;&]*/;
const BOT_PUSH = /(?:bot|cli\.ts)\s+push\b/;
const TARGET = /[\s:/+"'](?:main|master|dev)(?:[^A-Za-z0-9_./-]|$)/;
const BOT_FORCE = /\s(?:-f|--force|--force-with-lease)\b/;
const PR_MERGE = /\bgh\s+pr\s+(?:merge|review)\b|\bgh\s+api\b.*pulls\/[0-9]+\/(?:merge|reviews)\b/;
const SECRETS = /(?:^|[^A-Za-z0-9_])\.secret/iu;
const LS_ONLY = /^[ \t\n\r\f\v]*(?:ls|stat)[ \t\n\r\f\v][^;&|<>`$()\n]*$/;
const FORCE = /(?:-f\b|--force\b|--force-with-lease\b|\+[^ \t\n\r\f\v])/y;
const DELETE = /(?:--delete\b|-d\b|:[^ \t\n\r\f\v])/y;
const ALL = /--(?:all|mirror|branches)\b/y;
const GIT_DIR = /\bgit\s.*--(?:git-dir|work-tree)\b/;
const GH_AUTH = /\bgh\s+auth\s+(?:login|refresh|token|setup-git)\b/;
const RAW_API = /(?:curl|wget)\s.*api\.github\.com/;

// The class of a deny gh-safety-guard.sh gives on this command's text alone, else undefined.
export function ghSafetyDeny(command: string): string | undefined {
  const lines = command.split('\n');
  const any = (r: RegExp) => lines.some((l) => r.test(l));
  if (any(RM_RF)) return 'a recursive force delete';
  if (any(RESET)) return 'a hard reset';
  if (any(CLEAN)) return 'a forced clean';
  if (any(BRANCH_D)) return 'a branch force-delete';
  const botLine = lines.find((l) => BOT.test(l));
  if (botLine !== undefined) {
    const args = BOT_ARGS.exec(botLine)?.[0] ?? '';
    if (BOT_PUSH.test(args) && TARGET.test(args)) return 'a bot push to a deploy branch';
    if (BOT_FORCE.test(args)) return 'a bot force flag';
  }
  if (any(PR_MERGE)) return 'a PR merge or review';
  if (any(SECRETS) && !LS_ONLY.test(command)) return 'the secrets dir';
  const pushes = lines.map((l) => [l, pushEnds(l)] as const).filter(([, e]) => e.length);
  const tail = (x: RegExp) => pushes.some(([l, e]) => e.some((end) => afterPush(l, end, x)));
  if (tail(FORCE)) return 'a force push';
  if (tail(DELETE)) return 'a push delete';
  if (tail(ALL)) return 'an every-branch push';
  if (pushes.length) {
    if (any(GIT_DIR)) return 'a push behind --git-dir or --work-tree';
    if (any(TARGET)) return 'a push to a deploy branch';
  }
  if (any(GH_AUTH)) return 'a gh auth verb';
  if (any(RAW_API)) return 'raw HTTP to the GitHub API';
  return undefined;
}

// The first registered guard, in settings order, that refuses this command on its text; undefined when none does.
export const hookDeny = (command: string): string | undefined =>
  coiDeny(command) ?? ghSafetyDeny(command);
