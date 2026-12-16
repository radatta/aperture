// hook-deny.ts against the guards' own fixture files, read as data: the port flags every deny row, and its
// over-flag on the allow rows is a pinned table. Case names are file:line or a review finding's id, so no refused
// text reaches a test title or message; refused shapes are built from fragments.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BASH_HOOKS,
  coiDeny,
  ghSafetyDeny,
  hookDeny,
  precommitDeny,
  SEARCH_MAX,
  TOO_LONG,
} from './hook-deny.ts';
import { searchProblem, type Tree } from './lint.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const hooks = join(root, '.claude/hooks');

type Case = { expect: string; cmd: string; reason?: string; at: string };

// run-fixtures.py's placeholders these files use; ID_NAME gets a synthetic word, since only the commit gate's shape
// is compared. Any other {NAME} fails loudly, never compares an unexpanded command.
const PLACEHOLDERS: Record<string, string> = {
  PAD_200K: Array(16000).fill('padding line').join('\n'),
  ID_NAME: 'Someone',
};

function load(name: string): Case[] {
  const text = readFileSync(join(hooks, 'testdata', name), 'utf8');
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    const c = JSON.parse(line) as Case;
    let cmd = c.cmd;
    for (const [k, v] of Object.entries(PLACEHOLDERS)) cmd = cmd.replaceAll(`{${k}}`, v);
    if (/(?<!\$)\{[A-Z][A-Z0-9_]*\}/.test(cmd))
      throw new Error(`${name}:${i + 1}: unknown placeholder`);
    return [{ ...c, cmd, at: `${name}:${i + 1}` }];
  });
}

const FILES = {
  coi: { file: 'reverse-shell-fixtures.jsonl', port: coiDeny, rows: 111 },
  gh: { file: 'gh-safety-fixtures.jsonl', port: ghSafetyDeny, rows: 84 },
  precommit: { file: 'precommit-fixtures.jsonl', port: precommitDeny, rows: 87 },
} as const;
// The one coi arm that left the port: an ignore-blind scope search is searchProblem's (lint.ts).
const ignoreBlind = (c: Case) => /ignore-blind/.test(c.reason ?? '');

describe('the port flags every deny row of its guard', () => {
  it.each(['coi', 'gh'] as const)('%s: no deny row passes', (k) => {
    const { file, port } = FILES[k];
    const missed = load(file)
      .filter((c) => c.expect === 'deny' && !ignoreBlind(c) && port(c.cmd) === undefined)
      .map((c) => c.at);
    expect(missed).toEqual([]);
  });

  it('coi: the ignore-blind deny rows are refused by searchProblem instead', () => {
    const anyPath: Tree = {
      root: '/r',
      topLevel: new Set(),
      exists: () => true,
      lineCount: () => 0,
    };
    const rows = load(FILES.coi.file).filter((c) => c.expect === 'deny' && ignoreBlind(c));
    // the exact rows: a relabelled row would otherwise slip through searchProblem's other refusals
    expect(rows.map((c) => c.at)).toEqual(
      [80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 108, 111].map(
        (n) => `${FILES.coi.file}:${n}`,
      ),
    );
    expect(
      rows.filter((c) => searchProblem(c.cmd, anyPath) === undefined).map((c) => c.at),
    ).toEqual([]);
  });

  // the gate transcribed from precommit-guard.sh (WORD, GITOPTS, then [[:space:]]+commit, grep per line of FLAT, its
  // . dot-all as grep's is inside a line): whatever it admits, the port flags. A fixture's few hundred bytes keep its
  // backtracking cheap.
  it('precommit: every command the gate admits is flagged', () => {
    const verb = ['com', 'mit'].join('');
    const SP = String.raw`[ \t\n\r\f\v\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]`;
    const WORD = String.raw`(?:[^ \t\n\r\f\v\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+`;
    const OPT = String.raw`(?:-[Cc]|--git-dir|--work-tree|--namespace|--config-env)`;
    const gate = new RegExp(`git(?:${SP}+(?:${OPT}${SP}+${WORD}|-${WORD}))*${SP}+${verb}`, 'su');
    const admits = (cmd: string) =>
      cmd
        .replaceAll('\\\n', ' ')
        .split('\n')
        .some((l) => gate.test(l));
    const all = load(FILES.precommit.file);
    expect(
      all.filter((c) => admits(c.cmd) && precommitDeny(c.cmd) === undefined).map((c) => c.at),
    ).toEqual([]);
    expect(all.filter((c) => admits(c.cmd)).length).toBeGreaterThanOrEqual(80);
  });
});

// Over-flag on the allow rows, by class: each entry is a decision, so a new one fails here until it is read and
// pinned. coi: a pad the guard lets through on a pipe or in rg (rows 73, 77, 79), a loopback device path (37), a
// one-liner with a loopback host:port (26). gh: a bare ls or stat of the secrets dir (61, 62, 72, 80), and every
// push the guard lets through on a feature branch. precommit: every commit the guard lets through, past its gate.
const PINNED: Record<keyof typeof FILES, Record<string, number[]>> = {
  coi: {
    'search load: pad': [73, 77, 79],
    'a network device path': [37],
    'kill shape (one-liner with a network token)': [26],
  },
  gh: {
    'a git-push shape': [1, 2, 3, 4, 5, 6, 7, 25, 40, 41],
    'the secrets dir': [61, 62, 72, 80],
  },
  precommit: {
    'a git-commit shape': [
      1, 2, 4, 5, 14, 15, 16, 18, 20, 30, 31, 32, 33, 36, 40, 41, 50, 51, 53, 62, 63, 87, 93, 94,
    ],
  },
};

describe('the port’s over-flag on the allow rows', () => {
  it.each(Object.keys(FILES) as (keyof typeof FILES)[])('%s: matches the pinned table', (k) => {
    const { file, port, rows } = FILES[k];
    const all = load(file);
    expect(all.length).toBeGreaterThanOrEqual(rows);
    const allow = all.filter((c) => c.expect === 'allow');
    const flagged: Record<string, number[]> = {};
    for (const c of allow) {
      const cls = port(c.cmd);
      if (cls) (flagged[cls] ??= []).push(Number(c.at.split(':')[1]));
    }
    expect(flagged).toEqual(PINNED[k]);
    // the port still lets ordinary commands through
    expect(allow.some((c) => port(c.cmd) === undefined)).toBe(true);
  });
});

// One reproducer per review finding (localNotes/review/round-1..3.md) and the re-plan's N1 and N2.
const C = ['com', 'mit'].join('');
const P = ['pu', 'sh'].join('');
const F = ['--', 'force'].join('');
const N = ['n', 'c'].join('');
const NODE = ['no', 'de'].join('');
const COMMIT = 'a git-commit shape';
const PUSH = 'a git-push shape';
const REPRO: [id: string, port: (c: string) => string | undefined, cmd: string, cls: string][] = [
  ['R1-01', hookDeny, `git grep -n -e 'git ${C}' -e 'HOME=' -- docs`, COMMIT],
  ['R1-02', ghSafetyDeny, `git -C $d ${P} origin x`, PUSH],
  ['R1-03 a', ghSafetyDeny, 'curl x\u2028api.github.com/r', 'raw HTTP to the GitHub API'],
  ['R1-03 b', ghSafetyDeny, 'gh api x\u2028pulls/1/merge', 'a PR merge or review'],
  ['R2-01 a', precommitDeny, `git -c user.name="A B" ${C}`, COMMIT],
  ['R2-01 b', precommitDeny, `git -c user.name=A\\ B ${C}`, COMMIT],
  ['R2-01 c', precommitDeny, `git -c "a\\"b c" ${C}`, COMMIT],
  ['R2-02 a', ghSafetyDeny, `git\u2000${P} ${F} x`, PUSH],
  ['R2-02 b', precommitDeny, `git\u3000${C}`, COMMIT],
  ['R2-03', ghSafetyDeny, `git -c x=a-C ${P} y`, PUSH],
  ['R3-01', coiDeny, `git grep -nE '${N} ${N}at&foo' -e x docs`, 'netcat exec'],
  ['R3-02 a', ghSafetyDeny, `git -C x\\ ${P} ${F} y`, PUSH],
  ['R3-02 b', ghSafetyDeny, `git -c a\\ ${P} ${F} y`, PUSH],
  ['R3-02 c', ghSafetyDeny, `git -c "a\\" ${P} ${F} y`, PUSH],
  ['R3-03 a', precommitDeny, `git -c a\\\u2028b ${C}`, COMMIT],
  ['R3-03 b', precommitDeny, `git -c "a\\\rb" ${C}`, COMMIT],
  ['R3-04', ghSafetyDeny, `git -C .\u00a0x ${P} y`, PUSH],
  ['N1', coiDeny, `${N} x; \u24b6-e y`, 'netcat exec'],
  ['N2 a', coiDeny, `x\u0130ba${'sh -'}i`, 'kill shape'],
  ['N2 b', coiDeny, `soc\u212aet.soc\u212aet`, 'kill shape'],
  // a NUL byte, which the guards' jq read drops, inside each guard's shape
  ['P1R1-02 a', coiDeny, `x/cu\u0000rl y`, 'a slash before curl or wget'],
  ['P1R1-02 b', ghSafetyDeny, `cat x/.sec\u0000rets/y`, 'the secrets dir'],
  ['P1R1-02 c', precommitDeny, `git com\u0000mit`, COMMIT],
  // the class rule at the trigger sites: grep's dot crosses U+2028, a glibc space after an option value
  ['class: push dot', ghSafetyDeny, `git -c "a\u2028b" ${P} ${F} x`, PUSH],
  ['class: push space', ghSafetyDeny, `git -c a=b\u2000${P} ${F} x`, PUSH],
  ['class: commit space', precommitDeny, `git -c a=b\u2000${C}`, COMMIT],
  // the two text forms only some arms reach: continuations joined, and U+0130 folded before lowercasing
  ['form: joined', coiDeny, `${N} x \\\n-e y`, 'netcat exec'],
  ['form: folded', coiDeny, `${NODE} -e 'ch\u0130ld_process net'`, 'node exec'],
  // the pad bound: 20 or more, either bound, BRE too
  ['pad: 20', coiDeny, "git grep -e 'x.{0,20}' docs", 'search load: pad'],
  ['pad: BRE', coiDeny, "git grep -e 'x.\\{0,30\\}' docs", 'search load: pad'],
  // coverage, not the fix's test: the old shared class matched this too; the timing units below are P1R1-08's
  ['P1R1-08 coverage', coiDeny, `${N}\u3000x -e y`, 'netcat exec'],
];

// One row per arm and alternative the fixtures don't reach, so deleting any of them turns a row red.
const ARMS: [id: string, port: (c: string) => string | undefined, cmd: string, cls: string][] = [
  ...[
    'bash',
    'sh',
    'zsh',
    'ksh',
    'dash',
    'ash',
    'fish',
    'csh',
    'tcsh',
    'mksh',
    'oksh',
    'lksh',
    'posh',
    'yash',
    'rbash',
  ].map((s): [string, typeof coiDeny, string, string] => [
    `shell ${s}`,
    coiDeny,
    `x ${s} -${'i'}`,
    'kill shape',
  ]),
  ...[N, `${N}at`, `${N}.traditional`, `${N}.openbsd`].map(
    (n): [string, typeof coiDeny, string, string] => [
      `netcat ${n}`,
      coiDeny,
      `${n} -${'e'} y`,
      'kill shape',
    ],
  ),
  ['sockets: dotnet', coiDeny, ['System', 'Net', 'Sockets'].join('.'), 'kill shape'],
  ['sockets: ruby', coiDeny, `ruby -r${'socket'}`, 'kill shape'],
  ['sockets: perl', coiDeny, `perl -MIO::${'Socket'} x`, 'kill shape'],
  ['socat system', coiDeny, `so${'cat'} - sys${'tem'}:x`, 'kill shape'],
  ['one-liner php', coiDeny, `php -${'r'} x tcp`, 'kill shape (one-liner with a network token)'],
  ['one-liner ruby', coiDeny, `ruby -${'e'} x udp`, 'kill shape (one-liner with a network token)'],
  ...['-p', '--eval', '--print'].map((f): [string, typeof coiDeny, string, string] => [
    `node ${f}`,
    coiDeny,
    `${NODE} ${f} child_process net`,
    'node exec',
  ]),
  ['git clean', ghSafetyDeny, 'git clean -fd', 'a forced clean'],
  ['git branch', ghSafetyDeny, 'git branch -D x', 'a branch force-delete'],
  ['gh api reviews', ghSafetyDeny, 'gh api repos/o/r/pulls/1/reviews', 'a PR merge or review'],
  ...['refresh', 'token', 'setup-git'].map((v): [string, typeof coiDeny, string, string] => [
    `gh auth ${v}`,
    ghSafetyDeny,
    `gh auth ${v}`,
    'a gh auth verb',
  ]),
  ['wget api', ghSafetyDeny, 'wget x api.github.com/r', 'raw HTTP to the GitHub API'],
  ['bot -f', ghSafetyDeny, `pnpm bot ${P} -f`, 'a bot force flag'],
  ['bot lease', ghSafetyDeny, `pnpm bot ${P} --force-with-lease`, 'a bot force flag'],
];

describe('reproducers', () => {
  it.each(REPRO)('%s gets its class', (_id, port, cmd, cls) => expect(port(cmd)).toBe(cls));
  it.each(ARMS)('arm %s gets its class', (_id, port, cmd, cls) => expect(port(cmd)).toBe(cls));

  it('the pad bound stops at 19', () =>
    expect(coiDeny("git grep -e 'x.{0,19}' docs")).toBeUndefined());

  // a gh-safety deny row with every space swapped for U+2003, which glibc's [[:space:]] holds: still flagged
  it('flags every gh and commit deny row with its spaces swapped for a Unicode space', () => {
    const swap = (c: string) => c.replaceAll(' ', '\u2003');
    const missed = (['gh', 'precommit'] as const).flatMap((k) =>
      load(FILES[k].file)
        .filter(
          (c) =>
            c.expect === 'deny' && FILES[k].port(c.cmd) && FILES[k].port(swap(c.cmd)) === undefined,
        )
        .map((c) => c.at),
    );
    expect(missed).toEqual([]);
  });

  it('the first guard that could refuse answers for hookDeny; ordinary searches pass', () => {
    const lineA = ['ba', 'sh -', 'i'].join('');
    const lineB = ['gh', 'auth', 'login'].join(' ');
    expect(hookDeny(lineA)).toBe(coiDeny(lineA));
    expect(hookDeny(lineB)).toBe(ghSafetyDeny(lineB));
    for (const ok of [
      'git grep -n -e phrase -- docs',
      `git grep -n -e 'pnpm bot ${P}' -- docs`,
      `git grep -n -e 'git ${P.slice(0, -1)}[h]' -e 'git ${C.slice(0, -1)}[t]' -- docs`,
      `git grep -n -e ${C} -e ${P} -- scripts`,
      `git log --grep ${C}`,
      `git\n${C}`,
    ])
      expect(hookDeny(ok)).toBeUndefined();
  });
});

describe('structure', () => {
  it('the port holds no exclamation mark: no negation, negative lookaround, inequality or non-null assertion', () => {
    const src = readFileSync(fileURLToPath(new URL('./hook-deny.ts', import.meta.url)), 'utf8');
    expect(src.includes('!')).toBe(false);
  });

  it('gives the same answer twice running: no regex state carries between calls', () => {
    for (const [, port, cmd, cls] of REPRO) {
      port(cmd);
      expect(port(cmd)).toBe(cls);
    }
  });

  it('passes a global or sticky regex only to matchAll, never to .test', () => {
    const src = readFileSync(fileURLToPath(new URL('./hook-deny.ts', import.meta.url)), 'utf8');
    // every regex literal wherever it sits (after =, (, , or :, a wrapped line included), with its flags; a literal
    // never spans lines, and a character class may hold a slash
    const LITERAL = /(?<=[=(,:>&|?;{[]\s*)\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([a-z]*)/g;
    const literals = [...src.matchAll(LITERAL)];
    expect(literals.length).toBeGreaterThanOrEqual(20);
    const stateful = literals.filter(([, , f]) => /[gy]/.test(f ?? ''));
    // each one is a named constant used only through matchAll, or sits right inside .replace(…), which keeps no state
    const where = stateful.map((m) => {
      const before = src.slice(0, m.index);
      const name = /const (\w+) =\s*$/.exec(before)?.[1];
      if (name) {
        const uses = src.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
        const viaMatchAll = src.match(new RegExp(`matchAll\\(${name}\\)`, 'g'))?.length ?? 0;
        return uses - 1 === viaMatchAll ? `${name} via matchAll` : `${name} used elsewhere`;
      }
      return /\.replace\($/.test(before) ? 'inline in .replace' : 'inline elsewhere';
    });
    expect(where.sort()).toEqual([
      'BOT_STRETCH via matchAll',
      'PAD via matchAll',
      'inline in .replace',
    ]);
    // and the one RegExp constructor takes the u flag alone
    expect(src.match(/new RegExp\(/g)?.length).toBe(1);
    expect(src).toContain("new RegExp(s, 'u')");
  });
});

describe('the length cap', () => {
  const ports = [coiDeny, ghSafetyDeny, precommitDeny, hookDeny];

  it(`answers ${TOO_LONG} past ${SEARCH_MAX} characters, before any regex`, () => {
    for (const port of ports) {
      expect(port('a'.repeat(SEARCH_MAX + 1))).toBe(TOO_LONG);
      expect(port('a'.repeat(SEARCH_MAX))).toBeUndefined();
    }
  });

  it('finishes every arm on adversarial lines at the cap inside a second', () => {
    const fill = (unit: string) =>
      unit.repeat(Math.ceil(SEARCH_MAX / unit.length)).slice(0, SEARCH_MAX);
    const units = [
      'git -c x ',
      `${N} x `,
      `${N}x`,
      'gh api x ',
      'curl x ',
      '.{1,2} ',
      'pnpm bot x ',
      '/dev/x ',
      '1.2.3 ',
      'a.b-',
      'python3 x ',
      'node -e x ',
      'git -c"a b" ',
      // P1R1-08: Unicode spaces after nc, where a shared run and space class split cubically
      `${N}\u3000`,
      `${N}x\u2000`,
      `${N}\u00a0`,
    ];
    // option words that read two ways (an option, or the previous one's value), and no verb: a one-to-one copy of
    // either guard's option loop takes over a minute on 22 of the first (measured by the round-1 tests lens)
    const options = [`git${' -c -c'.repeat(20)} status`, `git${' -C -x'.repeat(20)} status`];
    const t = performance.now();
    for (const u of units) for (const port of ports) port(fill(u));
    for (const o of options) for (const port of ports) expect(port(o)).toBeUndefined();
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe('the hook list', () => {
  it('names every registered Bash hook, and nothing else', () => {
    const settings = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    // a matcher is a regex: `Bash|Monitor` reaches Bash too
    const bash = settings.hooks.PreToolUse.filter((m) =>
      new RegExp(`^(?:${m.matcher})$`).test('Bash'),
    ).flatMap((m) => m.hooks);
    expect(bash.map((h) => h.command.split('/').pop()).sort()).toEqual(
      Object.keys(BASH_HOOKS).sort(),
    );
  });

  // A tripwire, not a parity check: a new deny call site in a guard itself changes the count. A new arm in
  // _coi-patterns.sh or _search-load.sh doesn't; the fixture parity above catches that.
  it.each([
    ['coi-reverse-shell-guard.sh', 8],
    ['gh-safety-guard.sh', 16],
  ])('%s holds the deny call sites the port was written against', (file, n) => {
    const src = readFileSync(join(hooks, file), 'utf8');
    expect(src.match(/^\s*(?:coi_)?deny\s/gm)?.length ?? 0).toBe(n);
  });
});
