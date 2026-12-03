// @aperture/scripts — the Bash guards' deny arms, widened so plan-lint can refuse a census search the plan reviewer
// couldn't type (docs/ops/PLAN.md → Change census). Pure, like lint.ts: no imports, no fs, no spawn, erasable syntax.
// The guards stay the wall; this only ever flags at least what they deny.
//
// Shape: per guard, a table of positive arms, OR-ed; the answer is the first arm that hits. Nothing negates, strips
// before a test or carves out an exception (a stripped text is only ever tried beside the original), so adding an arm
// only widens; `both` copies a guard's own AND and nothing else (unions only). An arm that reads checkout
// state (a push's branch or -C directory, everything past the commit gate) is flagged by its trigger alone, and the
// triggers take no word grammar: every item of both guards' git option loops starts with a dash, so "a dash,
// anything, a space" covers them all. A search over SEARCH_MAX characters is its own class, checked first, so no
// regex here runs on longer text: the arms are plain transcriptions, polynomial, a few ms together at the cap.
//
// Source of truth: the guards' fixture files (.claude/hooks/testdata/*-fixtures.jsonl). hook-deny.test.ts holds the
// port to every coi and gh deny row (the ignore-blind ones to lint.ts searchProblem instead) and to a transcription
// of the commit guard's gate, and pins its over-flag on the allow rows; the gate reruns it on any change under
// .claude/hooks/ or to .claude/settings.json. A guard change adds a fixture (.claude/rules/agent-config.md), so drift
// turns that branch red, and the fix is to widen an arm here.
//
// Class rule for a transcribed regex: a positive [[:space:]] is \s and a negated one the six ASCII spaces; a positive
// [[:alnum:]] is ASCII alnum or any non-ASCII character and a negated one ASCII; grep's . inside a line is [^]. The
// COI arms see the text lowercased four ways (ASCII only, and Unicode with U+0130 as a plain i, each also with
// continuations joined), which covers bash's lowercasing under C and C.UTF-8 alike.

export const SEARCH_MAX = 1000;
export const TOO_LONG = 'over the length cap';

// The registered Bash hooks (.claude/settings.json, the Bash matcher), and why each is or isn't mirrored here.
export const BASH_HOOKS: Record<string, string> = {
  'coi-reverse-shell-guard.sh':
    'mirrored: coiDeny (its ignore-blind scope arm is the --untracked rule in lint.ts searchProblem)',
  'gh-safety-guard.sh':
    'mirrored: ghSafetyDeny (every git push shape flagged whole: its push arms read the branch and -C directory)',
  'precommit-guard.sh':
    'flagged whole: precommitDeny refuses any command its git … commit gate admits (past the gate it reads the branch, the staged diff and identity words in the text)',
  'validation-cadence.sh': 'not mirrored: it never denies',
  'board-heavy-guard.sh':
    'not mirrored: it exits at once on a command starting `git ` (a space after git; lint.ts shellWords takes no other separator)',
};

type Hit = (t: string) => boolean;
type Arm = readonly [cls: string, hit: Hit];
const first = (arms: readonly Arm[], texts: readonly string[]) =>
  arms.find(([, hit]) => texts.some(hit))?.[0];
// every guard reads the command through $(jq -r …), and bash drops a NUL byte there: the text without NULs is tried too
const capped =
  (deny: (c: string) => string | undefined) =>
  (c: string): string | undefined =>
    c.length > SEARCH_MAX ? TOO_LONG : (deny(c) ?? deny(c.replaceAll('\u0000', '')));
// never a global or sticky regex: .test on one would depend on the call before it
const has =
  (re: RegExp): Hit =>
  (t) =>
    re.test(t);
const words =
  (...ws: string[]): Hit =>
  (t) =>
    ws.some((w) => t.includes(w));
const both =
  (...hs: Hit[]): Hit =>
  (t) =>
    hs.every((h) => h(t));
const either =
  (...hs: Hit[]): Hit =>
  (t) =>
    hs.some((h) => h(t));
const re = (s: string) => new RegExp(s, 'u');
const joined = (c: string) => c.replaceAll('\\\n', ' ');

// ---- coi-reverse-shell-guard.sh, with _coi-patterns.sh and _search-load.sh ----

const TOK = String.raw`(?:^|[^A-Za-z0-9_.-])`; // COI's token anchor, negated class → ASCII
// [[:space:]] in each locale the guard can run under: C (the ASCII six) and glibc's C.UTF-8 set
const SP_C = String.raw` \t\n\r\f\v`;
const SP_UTF8 = String.raw` \t\n\r\f\v\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000`;

const SHELLS = re(
  `${TOK}(?:bash|sh|zsh|ksh|dash|ash|fish|csh|tcsh|mksh|oksh|lksh|posh|yash|rbash) -i`,
);
const NETCAT = re(`${TOK}(?:nc|ncat|nc\\.traditional|nc\\.openbsd) -e`);
const PERLIO = re(`${TOK}perl -mio(?:::socket|[^:A-Za-z0-9_]|$)`);
const ONELINER = re(`${TOK}(?:python3? -c|perl -e|php -r|ruby -e)`);
const SOCKET_NAMES = ['socket.socket', 'fsockopen', 'system.net.sockets', 'ruby -rsocket'];
const NET_WORD = /socket|fsockopen|sockaddr|tcp|udp/;
const QUAD = /(?:^|\s)[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?:\s|$)/u;
const HOSTPORT = /[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+:[0-9]{1,5}/u;
const DEVNET = re(`/dev/(?:tcp|udp)/[^ \\t\\n\\r\\f\\v"';|&<>()]`);
// the guard's RE_NC and RE_NCTOK as written, once per locale: in each, the run class and the space class are
// disjoint, so a match is linear per start (one class for both would split a run at every Unicode space, cubic). The
// regex engine tries every start, so a second nc token is seen.
const ncLocale = (sp: string): readonly [RegExp, RegExp] => [
  re(`${TOK}nc[^${sp}]*[${sp}][^;|&\\n]*-e`),
  re(`${TOK}nc[^${sp}]*[${sp}]`),
];
const [NC_C, NCTOK_C] = ncLocale(SP_C);
const [NC_UTF8, NCTOK_UTF8] = ncLocale(SP_UTF8);
const GLUED_E = /[A-Za-z0-9\u0080-\u{10ffff}]-e/u; // [[:alnum:]]-e: glibc's alnum holds non-ASCII symbols and marks
const NODE = re(`${TOK}node (?:-e|-p|--eval|--print)`);
const NODE_MODULE = /child_process/; // a regex literal: no quoted module name in this file
// _search-load.sh's pad: a .{M,N} (or .\{M,N\}) with either bound over 3 digits or 20 or more, anywhere in the text
// (the guard also asks for a grep tool, skips heredoc bodies and lets a pipe through: none of that narrows here)
const PAD = /\.\\?\{(\d*),?(\d*)\\?\}/g;
const wide = (v = '') => v.length > 3 || (v.length > 0 && Number(v) >= 20);
const widePad: Hit = (t) => [...t.matchAll(PAD)].some(([, lo, hi]) => wide(lo) || wide(hi));

// the guard strips a loopback prefix before its host:port test: both texts are tried
const netToken = either(has(NET_WORD), has(QUAD), has(HOSTPORT), (t) =>
  HOSTPORT.test(t.replaceAll('127.0.0.1:', '')),
);

const COI: readonly Arm[] = [
  ['kill shape', either(has(SHELLS), has(NETCAT), words(...SOCKET_NAMES), has(PERLIO))],
  [
    'kill shape',
    both(
      words('socat', 'powershell'),
      either(netToken, both(words('socat'), words('exec:', 'system:'))),
    ),
  ],
  ['kill shape (one-liner with a network token)', both(has(ONELINER), netToken)],
  // the guard strips loopback endpoints first; each stripped span matches this itself, so the text as written is wider
  ['a network device path', has(DEVNET)],
  [
    'netcat exec',
    either(has(NC_C), has(NC_UTF8), both(either(has(NCTOK_C), has(NCTOK_UTF8)), has(GLUED_E))),
  ],
  ['node exec', both(has(NODE), has(NODE_MODULE), words('net'))],
  ['a slash before curl or wget', words('/curl', '/wget')],
  ['search load: pad', widePad],
];

const asciiLower = (c: string) => c.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const unicodeLower = (c: string) => c.replaceAll('\u0130', 'i').toLowerCase();
const forms = (c: string) => {
  const a = asciiLower(c);
  const u = unicodeLower(c);
  return [a, u, joined(a), joined(u)];
};

// The class of a deny coi-reverse-shell-guard.sh could give on this command's text, else undefined.
export const coiDeny = capped((c) => first(COI, forms(c)));

// ---- gh-safety-guard.sh: each line as written ----

const BOT_STRETCH = /(?:\bpnpm\s+(?:run\s+)?bot|bot\/cli\.ts)\b[^|;&]*/g; // matchAll only
const BOT_PUSH = /(?:bot|cli\.ts)\s+push\b/;
const TARGET = /[\s:/+"'](?:main|master|dev)(?:[^A-Za-z0-9_./-]|$)/;
const BOT_FORCE = /\s(?:-f|--force|--force-with-lease)\b/;
// every pnpm bot stretch on the line: the guard reads the first; more only adds
const botStretch =
  (h: Hit): Hit =>
  (l) =>
    [...l.matchAll(BOT_STRETCH)].some(([s]) => h(s));

const GH: readonly Arm[] = [
  ['a recursive force delete', has(/\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b/)],
  ['a hard reset', has(/\bgit\s+reset\s+--hard\b/)],
  ['a forced clean', has(/\bgit\s+clean\s+-[a-zA-Z]*f/)],
  ['a branch force-delete', has(/\bgit\s+branch\s+-D\b/)],
  ['a bot push to a deploy branch', botStretch(both(has(BOT_PUSH), has(TARGET)))],
  ['a bot force flag', botStretch(has(BOT_FORCE))],
  [
    'a PR merge or review',
    either(
      has(/\bgh\s+pr\s+(?:merge|review)\b/),
      has(/\bgh\s+api\b[^]*pulls\/[0-9]+\/(?:merge|reviews)\b/),
    ),
  ],
  ['the secrets dir', has(/(?:^|[^A-Za-z0-9_])\.secret/iu)],
  // the guard's push loop, widened: `git`, then optionally a dash-led stretch, then the verb
  ['a git-push shape', has(/\bgit\s+(?:-[^]*\s)?push\b/)],
  ['a gh auth verb', has(/\bgh\s+auth\s+(?:login|refresh|token|setup-git)\b/)],
  ['raw HTTP to the GitHub API', has(/(?:curl|wget)\s[^]*api\.github\.com/)],
];

// The class of a deny gh-safety-guard.sh could give on this command's text, in any checkout state, else undefined.
export const ghSafetyDeny = capped((c) => first(GH, c.split('\n')));

// ---- precommit-guard.sh: each line of the continuation-joined text ----

// Past its gate the guard denies on the branch, the staged diff, identity words anywhere in the text
// (scripts/src/commit-identity.ts) and the message, so the gate itself is the arm. It has no word boundary on either
// side, and its option loop is widened as the push one is.
const PRECOMMIT: readonly Arm[] = [['a git-commit shape', has(/git\s+(?:-[^]*\s)?commit/)]];

export const precommitDeny = capped((c) => first(PRECOMMIT, joined(c).split('\n')));

// The first registered guard, in settings order, that could refuse this command; undefined when none could.
export const hookDeny = (command: string): string | undefined =>
  coiDeny(command) ?? ghSafetyDeny(command) ?? precommitDeny(command);
