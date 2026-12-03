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
    'mirrored: ghSafetyDeny (its current-branch arm is checkout state; a push behind git -C <dir> other than . is flagged)',
  'precommit-guard.sh':
    'flagged whole: precommitDeny refuses any command its git … commit gate admits (past the gate it reads the branch, the staged diff and identity words in the text)',
  'validation-cadence.sh': 'not mirrored: it never denies',
  'board-heavy-guard.sh': 'not mirrored: it exits at once on a command starting git',
};

// ---- coi-reverse-shell-guard.sh, with _coi-patterns.sh and _search-load.sh ----

const TOK = String.raw`(?:^|[^A-Za-z0-9_.-])`; // COI's token anchor, negated class → ASCII
const NSP = String.raw`[^ \t\n\r\f\v]`; // [^[:space:]], ASCII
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
const NCTOK = re(`${TOK}nc${NSP}*\\s`);
const NCTOK_G = re(`${TOK}nc${NSP}*\\s`, 'gu');
const NC_STOP = /[;|&\n]/g;
// `nc\S*\s[^;|&\n]*-e`: each nc token's window runs to the next separator, and a token inside a window already
// read adds nothing, so each stretch is read once (linear, never a backtrack from every nc token).
function ncExec(s: string): boolean {
  let done = -1;
  for (const m of s.matchAll(NCTOK_G)) {
    const end = m.index + m[0].length;
    if (end <= done) continue;
    NC_STOP.lastIndex = end;
    const stop = NC_STOP.exec(s)?.index ?? s.length;
    for (let i = end; i < stop - 1; i++) if (s[i] === '-' && s[i + 1] === 'e') return true;
    done = stop;
  }
  return false;
}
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
    else if (a === '--regexp' || a === '--file') {
      pat = true;
      i++;
    } else if (a.startsWith('--regexp=') || a.startsWith('--file=')) pat = true;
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
  if (ncExec(s) || (NCTOK.test(s) && GLUED_E.test(s))) return 'netcat exec';
  if (NODE.test(lc) && NODE_MODULE.test(lc) && lc.includes('net')) return 'node exec';
  if (lc.includes('/curl') || lc.includes('/wget')) return 'a slash before curl or wget';
  const load = searchLoad(command);
  return load && `search load: ${load}`;
}

// ---- gh-safety-guard.sh ----

// [[:space:]] as glibc reads it under C.UTF-8: ASCII whitespace and the Unicode spaces, never the no-break ones
// (U+00A0, U+2007, U+202F), which JS \s takes: those would end an option value early and miss a verb the guard sees.
const SPACE = String.raw` \t\n\r\f\v\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000`;
const S = `[${SPACE}]`;
// One shell word as precommit-guard's WORD reads it: unquoted characters, backslash escapes and quoted strings, glued.
// Each alternative starts on a different character, so the sticky greedy match is the one end a space can follow.
const ARG = String.raw`(?:[^${SPACE}'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+`;
// One git global option, tried sticky at an offset just past its whitespace; the last is any dash word, as
// precommit-guard's GITOPTS takes one.
const OPTS = [
  re(`-[Cc]${S}+${ARG}`, 'uy'),
  re(`--(?:git-dir|work-tree|namespace|exec-path|config-env)${S}+${ARG}`, 'uy'),
  re(`--[a-z-]+(?:=${ARG})?`, 'uy'),
  /-[a-zA-Z]+/uy,
  re(`-${ARG}`, 'uy'),
];
const WS = re(`${S}+`, 'uy');
// precommit's gate has no \b on either side of git … commit, so `legit commits` passes it too
const VERB = { push: re(`${S}+push\\b`, 'uy'), commit: re(`${S}+commit`, 'uy') };
const GIT_WORD = /\bgit/g;
const GIT_ANY = /git/g;

// The offsets just past the verb where `\bgit(\s+<option>)*\s+<verb>\b` matches in this line. Each offset is
// visited once over the whole line, so it's linear in the options, never the exponential backtrack of one regex.
function verbEnds(line: string, verb: RegExp, git = GIT_WORD): number[] {
  const seen = new Set<number>();
  const ends: number[] = [];
  for (const g of line.matchAll(git)) {
    const todo = [g.index + 3];
    while (todo.length) {
      const at = todo.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      verb.lastIndex = at;
      if (verb.test(line)) ends.push(verb.lastIndex);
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

// `\s+([^|;&]*\s)?X` right after any of these push ends: X at a word start before the command ends. An end inside a
// stretch an earlier end already scanned adds no word start, so each character is scanned once (linear, not one
// scan per end).
function afterPush(line: string, ends: number[], x: RegExp): boolean {
  let done = -1;
  for (const end of [...ends].sort((a, b) => a - b)) {
    if (end <= done || !/\s/.test(line[end] ?? '')) continue;
    for (let p = end + 1; p <= line.length; p++) {
      const c = line[p - 1]!;
      if (/\s/.test(c)) {
        x.lastIndex = p;
        if (x.test(line)) return true;
      }
      done = p;
      if ('|;&'.includes(c)) break;
    }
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
// `s` on every `.*`: grep's . crosses \r, U+2028 and U+2029 inside a line, JS's doesn't without it
const PR_CMD = /\bgh\s+pr\s+(?:merge|review)\b/;
const SECRETS = /(?:^|[^A-Za-z0-9_])\.secret/iu;
const LS_ONLY = /^[ \t\n\r\f\v]*(?:ls|stat)[ \t\n\r\f\v][^;&|<>`$()\n]*$/;
const FORCE = /(?:-f\b|--force\b|--force-with-lease\b|\+[^ \t\n\r\f\v])/y;
const DELETE = /(?:--delete\b|-d\b|:[^ \t\n\r\f\v])/y;
const ALL = /--(?:all|mirror|branches)\b/y;
// `A.*X` (grep's . crosses \r, U+2028 and U+2029 in a line) as one forward search from A's first match: never a
// backtrack from every A. X carries `g` so the search starts there.
const after = (line: string, a: RegExp, x: RegExp) => {
  const m = a.exec(line);
  if (!m) return false;
  x.lastIndex = m.index + m[0].length;
  return x.test(line);
};
const GIT_SP = /\bgit\s/;
const GIT_DIR = /--(?:git-dir|work-tree)\b/g;
// gh-safety cds into a -C dir to read its branch, and denies when it can't: only `.` is sure to be enterable. Its
// grep finds a -C anywhere in the push text, an option value's included.
const DASH_C = /-C\s+(?!\.(?:\s|$))/g;
const GH_API = /\bgh\s+api\b/;
const PR_API = /pulls\/[0-9]+\/(?:merge|reviews)\b/g;
const GH_AUTH = /\bgh\s+auth\s+(?:login|refresh|token|setup-git)\b/;
const HTTP_TOOL = /(?:curl|wget)\s/;
const GH_HOST = /api\.github\.com/g;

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
  if (any(PR_CMD) || lines.some((l) => after(l, GH_API, PR_API))) return 'a PR merge or review';
  if (any(SECRETS) && !LS_ONLY.test(command)) return 'the secrets dir';
  const pushes = lines.map((l) => [l, verbEnds(l, VERB.push)] as const).filter(([, e]) => e.length);
  const tail = (x: RegExp) => pushes.some(([l, e]) => afterPush(l, e, x));
  if (tail(FORCE)) return 'a force push';
  if (tail(DELETE)) return 'a push delete';
  if (tail(ALL)) return 'an every-branch push';
  if (pushes.length) {
    if (lines.some((l) => after(l, GIT_SP, GIT_DIR)))
      return 'a push behind --git-dir or --work-tree';
    if (any(TARGET)) return 'a push to a deploy branch';
    if (pushes.some(([l]) => after(l, GIT_SP, DASH_C))) return 'a push behind git -C';
  }
  if (any(GH_AUTH)) return 'a gh auth verb';
  if (lines.some((l) => after(l, HTTP_TOOL, GH_HOST))) return 'raw HTTP to the GitHub API';
  return undefined;
}

// ---- precommit-guard.sh ----

// Any command its gate admits (continuations joined, then per line): past the gate it denies on the branch, the
// staged diff, identity words anywhere in the text (scripts/src/commit-identity.ts) and the message, so a search
// carrying a git … commit shape is refused here whole rather than ported arm by arm.
export function precommitDeny(command: string): string | undefined {
  const flat = command.replaceAll('\\\n', ' ');
  return flat.split('\n').some((l) => verbEnds(l, VERB.commit, GIT_ANY).length)
    ? 'a git commit shape'
    : undefined;
}

// The first registered guard, in settings order, that refuses this command on its text; undefined when none does.
export const hookDeny = (command: string): string | undefined =>
  coiDeny(command) ?? ghSafetyDeny(command) ?? precommitDeny(command);
