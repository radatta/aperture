import { describe, expect, it } from 'vitest';
import { SEARCH_MAX } from './hook-deny.ts';
import { cells, lint, pathClaims, searches, searchProblem, unfence, type Tree } from './lint.ts';

// A synthetic repo: these files exist, with these line counts.
const FILES: Record<string, number> = {
  'packages/x/src/write.ts': 80,
  'packages/x/src/list.ts': 40,
  'packages/x/src/list.test.ts': 30,
  'docs/x.md': 50,
  'tools/y.sh': 10,
  'CLAUDE.md': 199,
};
const tree: Tree = {
  root: '/repo',
  topLevel: new Set(['packages', 'docs', 'scripts', 'tools', 'CLAUDE.md', 'localNotes']),
  exists: (p) =>
    p in FILES || Object.keys(FILES).some((f) => f.startsWith(p.replace(/\/$/, '') + '/')),
  lineCount: (p) => FILES[p],
};

const SECTIONS: Record<string, string> = {
  'Operator steps': 'none',
  Files: `| # | File | Via |
| --- | --- | --- |
| 1 | \`packages/x/src/write.ts\` | commit |
| 2 | \`packages/x/src/new.ts\` (new) | commit |`,
  'Change census': `| ID | State / contract | Writers | Readers | Searches → hits | Change |
| --- | --- | --- | --- | --- | --- |
| C1 | \`doneAt\` | \`packages/x/src/write.ts:40\` | \`packages/x/src/list.ts:12\` | \`git grep -n -e doneAt -- packages docs\` → 9; \`git grep -n -e "'doneAt'" -e done_at -- packages tools\` → 0 | optional |`,
  Unknowns: `| ID | Claim | Version | Evidence |
| --- | --- | --- | --- |
| U1 | a key over 1 KB is refused | tool 3.2 | searched: https://example.com/docs/limits |
| U2 | the flag exists | 3.2.1 | probed: \`tool --help\` → lists --dry-run |
| U3 | throttling | n/a | run-only: only the deployed stage throttles |`,
  Invariants: `| ID | Invariant | Failing test |
| --- | --- | --- |
| I1 | a done task is never open | T1 |
| I2 | doneAt survives a reload | T2 |
| I3 | the list stays sorted | \`packages/x/src/list.test.ts\` |`,
  'Ordering and races': `| ID | Path / hop | Risk | Rule |
| --- | --- | --- | --- |
| O1 | toggle then refetch | refetch lands first | the write's response wins |`,
  'Pre-mortem': `| ID | Class | Why it failed | Covered by |
| --- | --- | --- | --- |
| P1 | reader/writer | a missed reader | C1 |
| P2 | outside tool | a limit assumed | U1 |
| P3 | race | two writers | O1 |
| P4 | contract | a unit mismatch | C1 |
| P5 | test cannot fail | passes reverted | T1 |
| P6 | other | rollback | I1, I2 |`,
  'Test matrix': `| ID | Entry × case | Proof | Fails when |
| --- | --- | --- | --- |
| T1 | UI × toggle | dev | fails when: the toggle write is dropped |
| T2 | UI × reload | dev | fails when: doneAt is not persisted |`,
  'Step plan': `| # | Step | Phase key | Minutes | From |
| --- | --- | --- | --- | --- |
| 1 | build | build | 20–40 | f361 actuals |
| 2 | replay | local | 30–90? | no history |`,
  'Open questions': 'none',
};

function plan(mode = 'full', over: Record<string, string | null> = {}, head = ''): string {
  const out = [`# Plan: x`, ``, `Template: ${mode} — a synthetic example`, head];
  for (const [name, body] of Object.entries({ ...SECTIONS, ...over }))
    if (body !== null) out.push(``, `## ${name}`, ``, body);
  return out.join('\n') + '\n';
}
const run = (text: string) => lint(text, tree);
const checks = (text: string) => run(text).problems.map((p) => `${p.check}: ${p.message}`);

describe('a valid plan', () => {
  it('passes in full', () => {
    expect(run(plan())).toEqual({ mode: 'full', problems: [] });
  });

  it('passes in light without ordering and pre-mortem', () => {
    const r = run(plan('light', { 'Ordering and races': null, 'Pre-mortem': null }));
    expect(r).toEqual({ mode: 'light', problems: [] });
  });
});

describe('template', () => {
  it('needs the mode line', () => {
    expect(checks(plan().replace(/^Template:.*$/m, ''))).toContain(
      'template: no `Template: full|light — <why>` line under the title',
    );
    expect(checks(plan().replace('full — a synthetic example', 'medium — x'))[0]).toMatch(
      /^template:/,
    );
    expect(checks(plan().replace(' — a synthetic example', ''))[0]).toMatch(/^template:/);
  });

  describe('light takes at most 5 files, counted as distinct files, not rows', () => {
    const light = { 'Ordering and races': null, 'Pre-mortem': null };
    const table = (rows: string[], head = '| # | File | Via |') =>
      `${head}\n| --- | --- | --- |\n${rows.join('\n')}`;
    const six = [
      '`packages/x/src/write.ts`',
      '`packages/x/src/list.ts`',
      '`packages/x/src/list.test.ts`',
      '`docs/x.md`',
      '`tools/y.sh`',
      '`packages/x/src/new.ts` (new)',
    ];
    const lint6 = (files: string) => checks(plan('light', { ...light, Files: files }));
    const over = 'template: light allows at most 5 files; this plan lists 6';

    it('flags six distinct files on six rows', () => {
      expect(lint6(table(six.map((f, i) => `| ${i + 1} | ${f} | commit |`)))).toEqual([over]);
      expect(lint6(table(six.slice(0, 5).map((f, i) => `| ${i + 1} | ${f} | commit |`)))).toEqual(
        [],
      );
    });

    it('flags one row naming six files', () => {
      expect(lint6(table([`| 1 | ${six.join(', ')} | commit |`]))).toEqual([over]);
    });

    it('counts one file named on six rows once', () => {
      const rows = [1, 2, 3, 4, 5, 6].map((n) => `| ${n} | \`docs/x.md\` | step ${n} |`);
      expect(lint6(table(rows))).toEqual([]);
    });

    it('counts a path with and without a trailing slash once, and a row with no path as one', () => {
      const rows = [
        '| 1 | `packages/x/src` | a directory |',
        '| 2 | `packages/x/src/` | the same one |',
        '| 3 | the lane status file | no repo path |',
      ];
      expect(
        lint6(table([...rows, ...six.slice(0, 3).map((f) => `| 4 | ${f} | commit |`)])),
      ).toEqual([]);
      expect(
        lint6(table([...rows, ...six.slice(0, 4).map((f) => `| 4 | ${f} | commit |`)])),
      ).toEqual([over]);
    });

    it('reads only the File column when the table has one', () => {
      const via = `\`${['tools/y.sh', 'docs/x.md', 'CLAUDE.md'].join('`, `')}\``;
      const rows = six.slice(0, 5).map((f, i) => `| ${i + 1} | ${f} | after ${via} |`);
      expect(lint6(table(rows))).toEqual([]);
      // no File column: every path on the row counts
      const noCol = six.slice(0, 3).map((f, i) => `| ${i + 1} | ${f} | after ${via} |`);
      expect(lint6(table(noCol, '| # | Path | Via |'))).toEqual([over]);
    });
  });
});

describe('section', () => {
  it.each(Object.keys(SECTIONS))('flags a missing "%s" in full', (name) => {
    expect(checks(plan('full', { [name]: null }))).toContain(`section: missing "## ${name}"`);
  });

  it('light does not need ordering or pre-mortem, but needs the rest', () => {
    expect(
      checks(plan('light', { 'Ordering and races': null, 'Pre-mortem': null, Unknowns: null })),
    ).toEqual(['section: missing "## Unknowns"']);
  });

  it('flags a duplicate section and an empty one', () => {
    expect(checks(plan() + '\n## Files\n\nagain\n')).toContain('section: "Files" appears twice');
    expect(checks(plan('full', { Files: 'some prose' }))).toContain(
      'section: "Files" needs a table',
    );
    expect(checks(plan('full', { 'Test matrix': 'none' }))).toContain(
      'section: "Test matrix" needs a table',
    );
  });

  it('ignores headings inside a fence and extra sections', () => {
    const text =
      plan('full', { Files: null }) + '\n````\n## Files\n````\n\n## Appendix A\n\nfree text\n';
    expect(checks(text)).toContain('section: missing "## Files"');
  });
});

describe('census', () => {
  const row = (searches: string, writers = '`packages/x/src/write.ts:40`', readers = 'none') =>
    `| ID | State | Writers | Readers | Searches → hits | Change |\n| --- | --- | --- | --- | --- | --- |\n| C1 | x | ${writers} | ${readers} | ${searches} | y |`;
  const g1 = '`git grep -n -e doneAt -- packages`';
  const g2 = '`git grep -n -e done_at -- tools`';

  it('full needs two counted searches, light one', () => {
    expect(checks(plan('full', { 'Change census': row(`${g1} → 3`) }))).toEqual([
      'census: 2 searches with a hit count (`<command>` → <n>) needed, found 1',
    ]);
    const light = {
      'Ordering and races': null,
      'Pre-mortem': null,
      'Change census': row(`${g1} → 3`),
    };
    expect(checks(plan('light', light))).toEqual([]);
    expect(checks(plan('light', { ...light, 'Change census': row('none') }))[0]).toMatch(
      /needed, found 0/,
    );
  });

  it('accepts a 0 count and an ASCII arrow; rejects a missing count', () => {
    expect(checks(plan('full', { 'Change census': row(`${g1} → 0; ${g2} -> 12`) }))).toEqual([]);
    expect(checks(plan('full', { 'Change census': row(`${g1} → 3; ${g2}`) }))).toContain(
      'census: no hit count after "git grep -n -e done_at -- tools"',
    );
  });

  it('a command after a counted search is checked, not dropped (in either mode)', () => {
    const second = row(`${g1} → 3; \`cat docs/x.md\` → 1`);
    expect(checks(plan('light', { 'Change census': second }))).toContain(
      'census: not a census search: "cat docs/x.md" (git grep)',
    );
    const tail = row(`${g1} → 3 \`cat docs/x.md\`; ${g2} → 1`);
    expect(checks(plan('full', { 'Change census': tail }))).toEqual([
      `census: text after the hit count of "${g1.replace(/`/g, '').slice(0, 40)}": put each search in its own \`…\` → n, separated by ;`,
    ]);
  });

  // F425: the reviewer re-runs every search through Bash, so one the hooks refuse is flagged, alone and unechoed.
  // The refused patterns are built from fragments: no refused shape sits in this file as one string.
  describe('a search the Bash hooks refuse', () => {
    const cases: [string, string, string][] = [
      ['the secrets dir', ['', 'secrets'].join('.'), "'\\.secre[t]s'"],
      ['a slash before curl or wget', ['', 'curl'].join('/'), "'[/]curl'"],
      ['kill shape', ['socket', 'socket'].join('.'), "'socket[.]socket'"],
      ['search load: pad', `'x.{0,${8 * 10}}'`, "'x.{0,19}'"],
      ['a git-commit shape', `'git ${['com', 'mit'].join('')}'`, "'git commi[t]'"],
      ['a git-push shape', `'git ${['pu', 'sh'].join('')}'`, "'git pus[h]'"],
      // R1-01: a commit shape inside a quoted pattern, beside a second -e
      [
        'a git-commit shape',
        `'git ${['com', 'mit'].join('')}' -e 'HOME='`,
        "'git commi[t]' -e 'HOME='",
      ],
      // R2-01, R3-02: a quoted option value, an escaped space before the verb
      [
        'a git-commit shape',
        `'git -c user.name="A B" ${['com', 'mit'].join('')}'`,
        `'git -c user.name="A B" commi[t]'`,
      ],
      [
        'a git-push shape',
        `'git -C x\\ ${['pu', 'sh'].join('')} ${['--', 'force'].join('')} y'`,
        `'git -C x\\ pus[h] --forc[e] y'`,
      ],
      // R3-01: two netcat tokens in one pattern
      [
        'netcat exec',
        `'${['n', 'c'].join('')} ${['n', 'c'].join('')}at&foo' -e x`,
        "'n[c] n[c]at&foo' -e x",
      ],
    ];

    it.each(cases)('refuses %s, and passes its respelling', (cls, refused, respelt) => {
      const bad = `\`git grep -n -e ${refused} -- docs\``;
      const out = checks(plan('full', { 'Change census': row(`${bad} → 2; ${g2} → 1`) }));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(new RegExp(`^census: a search the Bash hooks refuse \\(${cls}\\)`));
      expect(out[0]).not.toContain(refused);
      const good = `\`git grep -n -e ${respelt} -- docs\``;
      expect(checks(plan('full', { 'Change census': row(`${good} → 2; ${g2} → 1`) }))).toEqual([]);
    });

    it('reports a refused search alone: no second problem for the same search, and no echo', () => {
      const shape = ['', 'curl'].join('/');
      const bad = `\`git grep -n -e ${shape} -- docs\``; // no hit count either
      const out = checks(plan('full', { 'Change census': row(`${bad}; ${g1} → 2; ${g2} → 1`) }));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^census: a search the Bash hooks refuse/);
      expect(out[0]).not.toContain(shape);
    });

    it('still counts the refused search toward the minimum, and checks the rest', () => {
      const bad = `\`git grep -n -e ${['', 'curl'].join('/')} -- docs\``;
      const out = checks(
        plan('full', { 'Change census': row(`${bad} → 2; \`cat docs/x.md\` → 1`) }),
      );
      expect(out).toHaveLength(2);
      expect(out[1]).toBe('census: not a census search: "cat docs/x.md" (git grep)');
    });

    it(`refuses a search over ${SEARCH_MAX} characters with its own message, unechoed and still counted`, () => {
      const long = `git grep -n -e ${'w'.repeat(SEARCH_MAX)} -- docs`;
      const out = checks(plan('full', { 'Change census': row(`\`${long}\` → 2; ${g2} → 1`) }));
      expect(out).toEqual([
        'census: a search over 1,000 characters: the hook check reads at most that; split it into shorter searches',
      ]);
      const atCap = `git grep -n -e ${'w'.repeat(SEARCH_MAX - 'git grep -n -e  -- docs'.length)} -- docs`;
      expect(atCap.length).toBe(SEARCH_MAX);
      expect(checks(plan('full', { 'Change census': row(`\`${atCap}\` → 2; ${g2} → 1`) }))).toEqual(
        [],
      );
    });
  });

  it('the census row reports what searchProblem finds', () => {
    expect(
      checks(plan('full', { 'Change census': row(`\`find packages -name x\` → 2; ${g2} → 1`) })),
    ).toEqual(['census: not a census search: "find packages -name x" (git grep)']);
  });
});

// The allowlist: the plan reviewer re-runs these, so anything but one plain scoped search is refused.
describe('searchProblem', () => {
  const p = (cmd: string) => searchProblem(cmd, tree);

  it('passes the shapes real plans use', () => {
    for (const cmd of [
      'git grep -n -e doneAt -- packages docs',
      "git grep -n -i -e retry-after -e 'Retry After' -- packages tools CLAUDE.md",
      "git grep -n -e '--autocompact' -e '?.lanes' -- packages docs",
      'git grep -n doneAt -- docs packages',
      'git grep -nw -C 2 -e doneAt docs/x.md',
      'git grep -n --untracked -e doneAt -- packages/x/src/',
      'git grep -n "done at" ./docs',
      'git grep -nA3 doneAt docs',
      'git grep -n --max-count=2 -e doneAt docs',
    ])
      expect(p(cmd), cmd).toBeUndefined();
  });

  // the ignore-blind arm of coi-reverse-shell-guard.sh, moved here from the port
  it('refuses --untracked or --no-index with .claude or its worktrees folder, by path segments', () => {
    const all: Tree = { ...tree, exists: () => true };
    const q = (cmd: string) => searchProblem(cmd, all);
    for (const dir of [
      '.claude',
      './.claude',
      '.claude/',
      '.claude/worktrees',
      './.claude/worktrees/',
    ])
      expect(q(`git grep -n --untracked -e x -- ${dir}`), dir).toBe(
        `--untracked with "${dir}" searches ignored files over a root or every worktree, which the Bash hooks refuse: name the folders inside it, or drop --untracked`,
      );
    // P1R1-07: whatever the flag parse makes of a word (the hook splits words its own way), the pair is refused
    for (const cmd of [
      "git grep -n -e'' --untracked -- .claude",
      "git grep -n --untracked -e'' .claude docs",
      "git grep -n -e'' --no-index -- .claude",
      'git grep -n --untracked -e .claude -- docs',
    ])
      expect(q(cmd), cmd).toMatch(
        /^(?:--(?:untracked|no-index) with "\.claude" searches ignored files|an empty quote pair)/,
      );
    for (const cmd of [
      'git grep -n --untracked -e x -- .claude/agents',
      'git grep -n -e x -- .claude',
      'git grep -n -e x -- .claude/worktrees',
      'git grep -n -e x -- ./.claude/',
    ])
      expect(q(cmd), cmd).toBeUndefined();
  });

  // P1R2-01: the hook reads a quoted span as an opaque word part, so a flag made by dropping quotes, or an empty
  // quote pair, would be read differently: refused, and the root half of the ignore-blind rule is in the union
  it('refuses a quote in a flag word and an empty quote pair, and --untracked with a root', () => {
    const all: Tree = { ...tree, exists: () => true };
    const q = (cmd: string) => searchProblem(cmd, all);
    expect(q("git grep -n --untracked -e'' . docs")).toBe('an empty quote pair: drop it');
    expect(q("git grep -n '-e' x docs")).toBe(
      'a quote inside the flag word "-e": write flags bare, quote only the pattern',
    );
    expect(q("git grep -n --untracked -e'x' docs")).toBe(
      'a quote inside the flag word "-ex": write flags bare, quote only the pattern',
    );
    for (const root of ['.', './', '/', '/tmp', '..', '../..'])
      expect(q(`git grep -n --untracked -e x -- docs ${root}`), root).toMatch(
        /^--untracked with ".*" searches ignored files over a root/,
      );
    // a quoted pattern, a quoted pattern after a bare -e that starts with a dash, and a word with a quote that doesn't
    // start with a dash, still pass
    expect(q("git grep -n -e 'a b' -e '--x' -e x'y' -- docs")).toBeUndefined();
    // but a quoted dash word where a flag may stand is refused, even after a glued -e
    expect(q("git grep -n -ex '--untracked' -- docs")).toMatch(/^a quote inside the flag word/);
    // P1R3-01: an -e that is the previous -e's pattern leaves the next word in flag position
    expect(q("git grep -n --untracked -e -e -'e'e docs")).toMatch(
      /^a quote inside the flag word "-ee"/,
    );
    expect(q("git grep -n -e -e -'e'A 1 docs")).toMatch(/^a quote inside the flag word/);
    // P1R3-02: the union reads every word, even one the walk takes as the pattern
    expect(q('git grep -n -e --untracked -- .claude')).toMatch(
      /^--untracked with "\.claude" searches ignored files/,
    );
  });

  // P1R1-01, P1R1-02: the hooks split words on ASCII whitespace only and drop NUL bytes, so plan-lint splits on a
  // plain space and refuses the rest rather than guess
  it('splits on a plain space only, and refuses other whitespace outside quotes and any control character', () => {
    const all: Tree = { ...tree, exists: () => true };
    const q = (cmd: string) => searchProblem(cmd, all);
    expect(q('git grep --untracked docs\u00a0-e .claude scripts')).toBe(
      'whitespace other than a plain space (U+00A0) outside quotes',
    );
    for (const ch of ['\u3000', '\u2028', '\u00a0'])
      expect(q(`git grep -n -e x${ch}y -- docs`)).toMatch(/^whitespace other than a plain space/);
    for (const ch of ['\t', '\u0000', '\r', '\u007f'])
      for (const cmd of [`git grep -n -e x${ch}y -- docs`, `git grep -n -e 'x${ch}y' -- docs`])
        expect(q(cmd)).toBe(
          'a control character (a tab, NUL or the like): plain spaces and printable text only',
        );
    // inside quotes a Unicode space is pattern text, never a word break
    expect(q("git grep -n -e 'a\u00a0b' -- docs")).toBeUndefined();
  });

  it('takes only git grep: grep -r and rg read ignored files', () => {
    expect(p('grep -rn doneAt docs')).toBe(
      'not a census search: "grep -rn doneAt docs" (git grep)',
    );
    // rg's -g glob, or an ignored path named outright, overrides .gitignore
    expect(p("rg -n -e key -g '*' docs")).toMatch(/^not a census search/);
    expect(p('rg -n x localNotes')).toMatch(/^not a census search/);
    expect(p('find packages -name x')).toMatch(/^not a census search/);
  });

  it('refuses shell syntax outside single quotes', () => {
    expect(p('git grep -n doneAt docs | wc -l')).toBe(
      'a pipe in a search hides its count: one command, one -e per form',
    );
    expect(p('git grep -n x docs|sh')).toMatch(/^a pipe/);
    for (const cmd of [
      'git grep -n x docs > localNotes/decisions.md',
      'git grep -n x docs ;sh',
      'git grep -n x docs&&sh',
      'git grep -n x docs &',
      'git grep -n -e x <(sh) docs',
      'git grep -n $(id) docs',
      'git grep -n `id` docs',
      'git grep -n x docs/*.md',
      'git grep -n x ~/docs',
    ])
      expect(p(cmd), cmd).toMatch(/^shell syntax outside quotes/);
    expect(p('git grep -n "$(id)" docs')).toMatch(/inside double quotes/);
    expect(p("git grep -n 'x docs")).toBe('an unclosed quote');
    // inside single quotes nothing is shell syntax
    expect(p("git grep -n -e 'a|b;$(c)' docs")).toBeUndefined();
  });

  it('refuses flags off the list, spelled any way', () => {
    for (const cmd of [
      'git grep -O -e x docs',
      'git grep -Ovim -e x docs',
      'git grep -nOsh -e x docs',
      'git grep --open-files-in-pager=vim -e x docs',
      'git grep --open -e x docs',
      'git grep --no-index -e x docs',
      'git grep --no-exclude-standard --untracked -e x docs',
      'git grep --recurse-submodules -e x docs',
      'git grep -f patterns docs',
      // not git grep options at all (git 2.55 exits 129), so a count beside them is invented
      'git grep --regexp=x docs',
      'git grep -x -e x docs',
      'git grep --line-regexp -e x docs',
    ])
      expect(p(cmd), cmd).toMatch(/is not on the census list/);
    expect(p('git grep -A x docs')).toBe('A takes a number');
    expect(p('git grep -n -e')).toBe('e needs a value');
  });

  it('nothing but the pattern goes before --: git reads it as a revision', () => {
    expect(p('git grep -n -e x docs -- packages')).toBe(
      '"docs" before -- is a revision to git: put every path after --',
    );
    expect(p('git grep -n x docs -- packages')).toBe(
      '"docs" before -- is a revision to git: put every path after --',
    );
    expect(p('git grep -n x -- docs packages')).toBeUndefined();
    expect(p('git grep -n -e x -- docs')).toBeUndefined();
  });

  it('the first operand is the pattern unless -e gave one', () => {
    // these search the whole root: `docs` is the pattern
    expect(p('git grep -n docs')).toBe('no repo path named in "git grep -n docs"');
    expect(p('git grep -n -e packages doneAt')).toBe('"doneAt" is not in the checkout');
    expect(p('git grep -n')).toBe('no pattern');
  });

  it('every path is a plain existing repo path', () => {
    expect(p('git grep -n x .')).toBe('a search of the whole root: name the directories');
    expect(p('git grep -n x ./')).toBe('a search of the whole root: name the directories');
    expect(p('git grep -n x docs/typodir')).toBe('"docs/typodir" is not in the checkout');
    expect(p('git grep -n x docs packages/nope')).toBe('"packages/nope" is not in the checkout');
    for (const op of ['docs/..', '/workspace', '/etc', 'docs/../..', ':/docs', 'cdk/.secrets'])
      expect(p(`git grep -n -e x -- ${op}`), op).toMatch(/is not a plain repo path/);
  });
});

describe('secrets and ports', () => {
  const secret = ['cdk', '.secrets', 'stage.json'].join('/');

  it('a path claim through a secrets dir is refused before anything reads it', () => {
    const read: string[] = [];
    const spy: Tree = {
      ...tree,
      topLevel: new Set([...tree.topLevel, 'cdk']),
      exists: () => true,
      lineCount: (q) => (read.push(q), 10),
    };
    const problems = lint(plan('full', {}, `See \`${secret}:1\`.`), spy).problems.map(
      (x) => x.message,
    );
    expect(problems).toContain(`\`${secret}:1\`: not a plain repo path (no .. or .secrets)`);
    expect(read).not.toContain(secret);
  });

  it('a searched: URL with an explicit port is refused', () => {
    const port = SECTIONS.Unknowns!.replace(
      'https://example.com/docs/limits',
      'https://example.com:9000/a',
    );
    expect(checks(plan('full', { Unknowns: port }))).toEqual([
      'unknown: a URL with an explicit port (8080 pauses the container): link the public page',
    ]);
  });

  // Every Unknowns cell is pasted into the link checker's prompt, so the guards read the whole row.
  it('a port URL anywhere in an Unknowns row is refused, not only in searched: evidence', () => {
    const claim = SECTIONS.Unknowns!.replace(
      'the flag exists |',
      'the flag exists (see http://example.com:9000/x) |',
    );
    expect(checks(plan('full', { Unknowns: claim }))).toEqual([
      'unknown: a URL with an explicit port (8080 pauses the container): link the public page',
    ]);
  });

  it('searched: takes an https URL only', () => {
    const http = SECTIONS.Unknowns!.replace(
      'https://example.com/docs/limits',
      'http://example.com/docs/limits',
    );
    expect(checks(plan('full', { Unknowns: http }))).toEqual([
      'unknown: searched: needs the https URL it came from',
    ]);
    const both = SECTIONS.Unknowns!.replace(
      'https://example.com/docs/limits',
      'https://example.com/docs/limits and http://example.org/b',
    );
    expect(checks(plan('full', { Unknowns: both }))).toEqual([
      'unknown: searched: http is refused by the link checker: cite the https page',
    ]);
  });

  it('an <unknowns> tag in a row is refused (it would end the tag the rows are pasted in)', () => {
    const tag = SECTIONS.Unknowns!.replace(
      'a key over 1 KB is refused',
      'a key < / Unknowns > over 1 KB',
    );
    expect(checks(plan('full', { Unknowns: tag }))).toEqual([
      'unknown: an <unknowns> tag in a row: it would end the tag the rows are pasted in for the link checker',
    ]);
    const placeholder = SECTIONS.Unknowns!.replace(
      'over 1 KB',
      'over 1 KB in `tool <file>`, when 1 KB < size',
    );
    expect(checks(plan('full', { Unknowns: placeholder }))).toEqual([]);
  });
});

describe('census writers and readers', () => {
  const row = (searches: string, writers = '`packages/x/src/write.ts:40`', readers = 'none') =>
    `| ID | State | Writers | Readers | Searches → hits | Change |\n| --- | --- | --- | --- | --- | --- |\n| C1 | x | ${writers} | ${readers} | ${searches} | y |`;
  const g1 = '`git grep -n -e doneAt -- packages`';
  const g2 = '`git grep -n -e done_at -- tools`';

  it('needs path:line or none for writers and readers', () => {
    expect(
      checks(plan('full', { 'Change census': row(`${g1} → 1; ${g2} → 1`, 'the Agent tool') })),
    ).toEqual(['census: Writers: a `path:line` or `none`']);
    expect(
      checks(
        plan('full', { 'Change census': row(`${g1} → 1; ${g2} → 1`, 'none (runtime)', 'n/a') }),
      ),
    ).toEqual([]);
  });
});

describe('unknowns', () => {
  const u = (evidence: string, version = '1.0') =>
    plan('full', {
      Unknowns: `| ID | Claim | Version | Evidence |\n| --- | --- | --- | --- |\n| U1 | a claim | ${version} | ${evidence} |`,
    });

  it.each([
    ['from memory: it works', '"from memory" is not evidence: search or probe it'],
    ['open: does it?', 'open: settle it (search or probe) before [kickoff]'],
    ['searched: the docs', 'searched: needs the https URL it came from'],
    ['probed: ran it', 'probed: needs `<command>` → <output>'],
    ['probed: `tool -v`', 'probed: needs `<command>` → <output>'],
    ['run-only: dev', 'run-only: needs the reason no search or probe can settle it'],
    ['I checked', 'evidence must start with searched:, probed:, run-only:'],
  ])('rejects %j', (evidence, message) => {
    expect(checks(u(evidence))).toContain(`unknown: ${message}`);
  });

  it('accepts the three kinds, and none as the whole section', () => {
    expect(checks(u('searched: https://example.com/a'))).toEqual([]);
    expect(checks(u('probed: `tool -v` → 3.2.1'))).toEqual([]);
    expect(checks(u('run-only: only the deployed stage throttles'))).toEqual([]);
    expect(checks(u('searched: https://example.com/a', ''))).toEqual([
      'unknown: Version is empty (write the version, or n/a)',
    ]);
  });
});

describe('invariants, ordering, pre-mortem, matrix, steps', () => {
  const inv = (n: number) =>
    `| ID | Invariant | Failing test |\n| --- | --- | --- |\n` +
    Array.from({ length: n }, (_, i) => `| I${i + 1} | holds | T1 |`).join('\n');

  it('full takes 3–7 invariants', () => {
    // P6 points at I2: keep at least 2 rows for its pointer, and count only the bound problem
    const bound = (n: number) =>
      checks(plan('full', { Invariants: inv(n) })).filter((c) => c.startsWith('invariant'));
    expect(bound(2)).toEqual(['invariant: full takes 3–7 invariants, found 2']);
    expect(bound(3)).toEqual([]);
    expect(bound(7)).toEqual([]);
    expect(bound(8)).toEqual(['invariant: full takes 3–7 invariants, found 8']);
  });

  it('light takes 1–3', () => {
    const light = { 'Ordering and races': null, 'Pre-mortem': null };
    expect(checks(plan('light', { ...light, Invariants: inv(1) }))).toEqual([]);
    expect(checks(plan('light', { ...light, Invariants: inv(4) }))).toEqual([
      'invariant: light takes 1–3 invariants, found 4',
    ]);
  });

  it('an invariant points at a real test row', () => {
    const bad = SECTIONS.Invariants!.replace('| T1 |', '| T9 |');
    expect(checks(plan('full', { Invariants: bad }))).toEqual([
      'ref: T9 is not a row in this plan',
    ]);
    const none = SECTIONS.Invariants!.replace('| T1 |', '| the toggle test |');
    expect(checks(plan('full', { Invariants: none }))).toEqual([
      'invariant: Failing test: no row id (T1)',
    ]);
  });

  it('an invariant points at a test, not at itself or another kind of row', () => {
    for (const id of ['I1', 'C1', 'U1'])
      expect(
        checks(plan('full', { Invariants: SECTIONS.Invariants!.replace('| T1 |', `| ${id} |`) })),
        id,
      ).toEqual([`invariant: Failing test: ${id} is not a T row`]);
    // a test file only counts backticked, as a real path
    const later = SECTIONS.Invariants!.replace('| T1 |', '| none yet, foo.test.ts later |');
    expect(checks(plan('full', { Invariants: later }))).toEqual([
      'invariant: Failing test: no row id (T1)',
    ]);
  });

  it('a pre-mortem row never points at a pre-mortem row', () => {
    expect(
      checks(
        plan('full', {
          'Pre-mortem': SECTIONS['Pre-mortem']!.replace('rollback | I1, I2', 'rollback | P6'),
        }),
      ),
    ).toEqual(['premortem: Covered by: P6 is not a C/U/I/O/T row']);
  });

  it('columns are read by header, not position', () => {
    const extra = SECTIONS.Invariants!.replace('| Failing test |', '| Failing test | Notes |')
      .replace('| --- | --- | --- |', '| --- | --- | --- | --- |')
      .replace('| T1 |', '| the toggle | T1 |');
    expect(checks(plan('full', { Invariants: extra }))).toContain(
      'invariant: Failing test: no row id (T1)',
    );
  });

  it('fails when: an empty word refuses, a mutation starting with one passes', () => {
    const m = (w: string) =>
      checks(
        plan('full', {
          'Test matrix': SECTIONS['Test matrix']!.replace(
            'fails when: the toggle write is dropped',
            `fails when: ${w}`,
          ),
        }),
      );
    for (const w of ['never.', 'n/a (manual)', 'none — checked by hand', 'nothing', '-'])
      expect(m(w), w).toEqual(['matrix: no `fails when: <mutation>`']);
    expect(m('nothing is stored after the retry')).toEqual([]);
    expect(m('never-sent rows are kept')).toEqual([]);
  });

  it('fails when: needs a real mutation; minutes run low to high', () => {
    expect(
      checks(
        plan('full', {
          'Test matrix': SECTIONS['Test matrix']!.replace(
            'fails when: the toggle write is dropped',
            'fails when: never',
          ),
        }),
      ),
    ).toEqual(['matrix: no `fails when: <mutation>`']);
    expect(
      checks(plan('full', { 'Step plan': SECTIONS['Step plan']!.replace('20–40', '90–5') })),
    ).toEqual(['steps: 90–5: low before high']);
  });

  it('ordering: bare N/A fails, N/A with a reason passes', () => {
    expect(
      checks(plan('full', { 'Ordering and races': 'N/A' })).filter((c) => c.startsWith('order')),
    ).toEqual(['order: N/A needs a reason: `N/A — <why no write path or async hop>`']);
    // P3 points at O1, so drop that pointer for this case
    const pm = SECTIONS['Pre-mortem']!.replace('two writers | O1', 'two writers | C1');
    expect(
      checks(
        plan('full', {
          'Ordering and races': 'N/A — a docs-only change, nothing writes',
          'Pre-mortem': pm,
        }),
      ),
    ).toEqual([]);
  });

  it('pre-mortem: count, every class, pointers', () => {
    const rows = SECTIONS['Pre-mortem']!.split('\n');
    expect(checks(plan('full', { 'Pre-mortem': rows.slice(0, -1).join('\n') }))).toEqual([
      'premortem: at least 6 reasons, found 5',
      'premortem: no "other" row',
    ]);
    const twice = SECTIONS['Pre-mortem']!.replace('| race |', '| contract |');
    expect(checks(plan('full', { 'Pre-mortem': twice }))).toEqual(['premortem: no "race" row']);
    const dangling = SECTIONS['Pre-mortem']!.replace('rollback | I1, I2', 'rollback | I8');
    expect(checks(plan('full', { 'Pre-mortem': dangling }))).toEqual([
      'ref: I8 is not a row in this plan',
    ]);
  });

  it('every matrix row needs fails when:, not only the header', () => {
    const m = SECTIONS['Test matrix']!.replace(
      'fails when: doneAt is not persisted',
      'it persists',
    );
    expect(checks(plan('full', { 'Test matrix': m }))).toEqual([
      'matrix: no `fails when: <mutation>`',
    ]);
    const empty = SECTIONS['Test matrix']!.replace(
      'fails when: doneAt is not persisted',
      'fails when:',
    );
    expect(checks(plan('full', { 'Test matrix': empty }))).toEqual([
      'matrix: no `fails when: <mutation>`',
    ]);
  });

  it('steps need a range and a source', () => {
    const s = SECTIONS['Step plan']!.replace('20–40', 'about 30').replace('no history |', ' |');
    expect(checks(plan('full', { 'Step plan': s }))).toEqual([
      'steps: no `<lo>–<hi>` minutes',
      'steps: From is empty (the record it came from, or `no history`)',
    ]);
  });

  it('an id range defines every id in it', () => {
    const u = SECTIONS.Unknowns!.replace('| U1 |', '| U1–U2 |').replace(/\n\| U2 .*$/m, '');
    expect(checks(plan('full', { Unknowns: u }))).toEqual([]);
  });
});

describe('round-1 review cases', () => {
  const pm = (from: string, to: string) => SECTIONS['Pre-mortem']!.replace(from, to);

  it('Unknowns may be none as the whole section', () => {
    // P2 points at U1, so repoint it when the section goes
    const r = checks(
      plan('full', { Unknowns: 'none', 'Pre-mortem': pm('assumed | U1', 'assumed | C1') }),
    );
    expect(r).toEqual([]);
  });

  it('an empty ordering section fails in full', () => {
    expect(
      checks(
        plan('full', {
          'Ordering and races': '',
          'Pre-mortem': pm('two writers | O1', 'two writers | C1'),
        }),
      ),
    ).toContain('section: "Ordering and races" needs a table');
  });

  it('a pre-mortem row with no pointer fails', () => {
    expect(
      checks(plan('full', { 'Pre-mortem': pm('rollback | I1, I2', 'rollback | the docs') })),
    ).toContain('premortem: Covered by: no row id (C1, U1, I1, O1 or T1)');
  });

  it('a reversed range and line 0 are not ranges', () => {
    expect(checks(plan('full', {}, 'See `docs/x.md:40-30`.'))).toEqual([
      'path: `docs/x.md:40-30`: not a line range (lines start at 1, low to high)',
    ]);
    expect(checks(plan('full', {}, 'See `docs/x.md:0`.'))).toEqual([
      'path: `docs/x.md:0`: not a line range (lines start at 1, low to high)',
    ]);
  });
});

describe('round-1 correctness cases', () => {
  it('a ./ path and an en-dash range are checked, not skipped', () => {
    expect(checks(plan('full', {}, 'See `./docs/nope.md`.'))).toEqual([
      'path: `./docs/nope.md` does not exist (a file the change adds: `path` (new))',
    ]);
    expect(checks(plan('full', {}, 'See `docs/x.md:10–20000`.'))).toEqual([
      'path: `docs/x.md:10–20000`: docs/x.md has 50 lines',
    ]);
  });

  it('(new) on a file that exists is flagged', () => {
    expect(checks(plan('full', {}, 'Adds `docs/x.md` (new).'))).toEqual([
      'path: `docs/x.md` (new) already exists: the plan misread the repo, or drop (new)',
    ]);
  });

  it('writers and readers need a backticked path:line', () => {
    const c = (w: string) =>
      checks(
        plan('full', {
          'Change census': SECTIONS['Change census']!.replace('`packages/x/src/write.ts:40`', w),
        }),
      );
    expect(c('see notes:1')).toEqual(['census: Writers: a `path:line` or `none`']);
    expect(c('`none` (runtime)')).toEqual([]);
  });

  it('a backticked none counts as none', () => {
    expect(checks(plan('full', { 'Open questions': '`none`' }))).toEqual([]);
  });

  it('placeholders: capital markers only, quoted text is a mention', () => {
    expect(checks(plan('full', {}, 'A list for todo apps.'))).toEqual([]);
    expect(checks(plan('full', {}, 'The ledger marks TODO(scale) items.'))).toEqual([]);
    expect(checks(plan('full', {}, 'The doc says "to be decided" there.'))).toEqual([]);
    expect(checks(plan('full', {}, 'TODO: write this.'))).toEqual(['placeholder: "TODO" left in']);
  });

  it('a table ends at a blank line; any GFM separator is skipped', () => {
    const files = '| # | File | Via |\n|--|--|--|\n| 1 | `docs/x.md` | commit |\n\n| a | b | c |';
    expect(
      checks(plan('light', { 'Ordering and races': null, 'Pre-mortem': null, Files: files })),
    ).toEqual([]);
  });
});

describe('placeholders', () => {
  it('flags them in prose and cells, not in code or fences', () => {
    expect(checks(plan('full', {}, 'Decide the TTL: TBD.'))).toEqual([
      'placeholder: "TBD" left in',
    ]);
    expect(checks(plan('full', {}, 'Which store? ???'))).toEqual(['placeholder: "???" left in']);
    expect(checks(plan('full', {}, 'The cap is to be decided.'))).toEqual([
      'placeholder: "to be decided" left in',
    ]);
    expect(checks(plan('full', {}, 'The lint flags `TODO` markers.'))).toEqual([]);
    expect(checks(plan('full', {}, '```\nTODO in a quoted example\n```'))).toEqual([]);
    const cell = SECTIONS.Files!.replace('| commit |', '| <via> |');
    expect(checks(plan('full', { Files: cell }))).toEqual([
      'placeholder: a cell that is only a `<…>` placeholder',
    ]);
  });
});

describe('paths', () => {
  it('flags a missing file and a line past its end', () => {
    expect(checks(plan('full', {}, 'See `docs/gone.md`.'))).toEqual([
      'path: `docs/gone.md` does not exist (a file the change adds: `path` (new))',
    ]);
    expect(checks(plan('full', {}, 'See `docs/x.md:51`.'))).toEqual([
      'path: `docs/x.md:51`: docs/x.md has 50 lines',
    ]);
    expect(checks(plan('full', {}, 'See `docs/x.md:40-60`.'))).toEqual([
      'path: `docs/x.md:40-60`: docs/x.md has 50 lines',
    ]);
    expect(checks(plan('full', {}, 'See `docs/x.md:50` and `docs/x.md:1-50`.'))).toEqual([]);
    expect(checks(plan('full', {}, 'See `docs:3`.'))).toEqual([
      'path: `docs:3`: not a readable file',
    ]);
  });

  it('a (new) mark anywhere exempts that path everywhere', () => {
    // SECTIONS.Files marks packages/x/src/new.ts (new)
    expect(checks(plan('full', {}, 'Then `packages/x/src/new.ts` exports it.'))).toEqual([]);
    const unmarked = SECTIONS.Files!.replace(' (new)', '');
    expect(checks(plan('full', { Files: unmarked }))[0]).toMatch(
      /^path: `packages\/x\/src\/new.ts` does not exist/,
    );
  });

  it('skips what is not a repo path', () => {
    const notPaths =
      '`origin/main` `https://example.com/x` `packages/*.ts` `localNotes/plan.md` `/etc/hosts` `$HOME/x` `pnpm plan-lint` `a/b`';
    expect(checks(plan('full', {}, notPaths))).toEqual([]);
  });

  it('checks an absolute path under the root relative to it', () => {
    expect(checks(plan('full', {}, '`/repo/docs/x.md` and `/repo/docs/gone.md`'))).toEqual([
      'path: `/repo/docs/gone.md` does not exist (a file the change adds: `path` (new))',
    ]);
  });
});

describe('helpers', () => {
  it('cells keep escaped pipes', () => {
    expect(cells('| a | b \\| c | `d` |')).toEqual(['a', 'b | c', '`d`']);
  });

  it('unfence blanks fenced lines, nested longer fences included', () => {
    expect(unfence(['a', '````', '```', 'b', '```', '````', 'c'])).toEqual([
      'a',
      '',
      '',
      '',
      '',
      '',
      'c',
    ]);
  });

  it('searches split on every ; outside backticks, and keep text after a count', () => {
    expect(searches('`grep -rn "a;b" docs` → 2; `rg x tools` → 1 (two forms)')).toEqual([
      { command: 'grep -rn "a;b" docs', hits: 2 },
      { command: 'rg x tools', hits: 1 },
    ]);
    expect(searches('`git grep -n -e a -- docs` → 3; `ls docs` → 1')).toEqual([
      { command: 'git grep -n -e a -- docs', hits: 3 },
      { command: 'ls docs', hits: 1 },
    ]);
    expect(searches('`git grep -n -e a -- docs` → 3 then `ls docs`')).toEqual([
      { command: 'git grep -n -e a -- docs', hits: 3, rest: 'then `ls docs`' },
    ]);
  });

  it('pathClaims strips anchors and trailing punctuation', () => {
    expect(pathClaims('`docs/x.md#top` `docs/x.md:3.`', tree).map((p) => [p.path, p.from])).toEqual(
      [
        ['docs/x.md', undefined],
        ['docs/x.md', 3],
      ],
    );
  });
});
