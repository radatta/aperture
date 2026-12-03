// hook-deny.ts against the guards' own fixture files, read as data: every compared case gets its guard's answer,
// both ways. Case names are file:line only, so no refused text reaches a test title or message.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BASH_HOOKS, coiDeny, ghSafetyDeny, hookDeny, precommitDeny } from './hook-deny.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const hooks = join(root, '.claude/hooks');

type Case = { expect: string; cmd: string; reason?: string; branch?: string; at: string };

// run-fixtures.py's one placeholder; any other {NAME} fails loudly, never compares an unexpanded command.
const PLACEHOLDERS: Record<string, string> = {
  PAD_200K: Array(16000).fill('padding line').join('\n'),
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

// One entry per mismatch, `file:line expected X`: never the command itself.
function mismatches(cases: Case[], port: (c: string) => string | undefined): string[] {
  return cases
    .filter((c) => (port(c.cmd) ? 'deny' : 'allow') !== c.expect)
    .map((c) => `${c.at} expected ${c.expect}`);
}

const tally = (cases: Case[]) => ({
  deny: cases.filter((c) => c.expect === 'deny').length,
  allow: cases.filter((c) => c.expect === 'allow').length,
});

describe('coiDeny matches coi-reverse-shell-guard.sh on its fixtures', () => {
  const all = load('reverse-shell-fixtures.jsonl');
  // The search-load arm is ported for a command starting `git grep` only; its other denies are out of scope.
  const compared = all.filter(
    (c) =>
      !(
        c.expect === 'deny' &&
        /padding quantifier|ignore-blind/.test(c.reason ?? '') &&
        !c.cmd.startsWith('git grep ')
      ),
  );

  it('agrees on every compared case', () => expect(mismatches(compared, coiDeny)).toEqual([]));

  it('compares enough cases to mean something', () => {
    const t = tally(compared);
    expect(all.length - compared.length).toBeLessThanOrEqual(18);
    expect(t.deny).toBeGreaterThanOrEqual(39);
    expect(t.allow).toBeGreaterThanOrEqual(54);
  });
});

describe('ghSafetyDeny matches gh-safety-guard.sh on its fixtures', () => {
  const all = load('gh-safety-fixtures.jsonl');
  // Checkout state isn't text: the current-branch arm. (A -C dir the guard can't enter is flagged: any but `.`.)
  const compared = all.filter((c) => !['main', 'master', 'dev'].includes(c.branch ?? ''));

  it('agrees on every compared case', () => expect(mismatches(compared, ghSafetyDeny)).toEqual([]));

  it('compares enough cases to mean something', () => {
    const t = tally(compared);
    expect(all.length - compared.length).toBeLessThanOrEqual(3);
    expect(t.deny).toBeGreaterThanOrEqual(53);
    expect(t.allow).toBeGreaterThanOrEqual(28);
  });
});

describe('hookDeny', () => {
  it('answers with the first guard that refuses', () => {
    const lineA = ['ba', 'sh -', 'i'].join('');
    const lineB = ['gh', 'auth', 'login'].join(' ');
    expect(hookDeny(lineA)).toBe(coiDeny(lineA));
    expect(hookDeny(lineB)).toBe(ghSafetyDeny(lineB));
    expect(hookDeny('git grep -n -e phrase -- docs')).toBeUndefined();
  });

  it('flags a push behind git -C <dir> other than `.`, which the guard must cd into', () => {
    expect(ghSafetyDeny('git -C $d push origin x')).toBe('a push behind git -C');
    expect(ghSafetyDeny('git -C docs push origin x')).toBe('a push behind git -C');
    expect(ghSafetyDeny('git -C . push origin x')).toBeUndefined();
    expect(ghSafetyDeny('git -C docs status')).toBeUndefined();
  });

  it('reads whitespace and . as the guards do under C.UTF-8', () => {
    // U+00A0 is no [[:space:]] for glibc: the -C value runs on through it, and the force flag is still seen
    const force = ['--', 'force'].join('');
    expect(ghSafetyDeny(`git -C a\u00a0b push ${force} origin x`)).toBe('a force push');
    // grep's . crosses U+2028 inside a line
    expect(ghSafetyDeny('curl x\u2028api.github.com/r')).toBe('raw HTTP to the GitHub API');
    expect(ghSafetyDeny('gh api x\u2028pulls/1/merge')).toBe('a PR merge or review');
  });

  it('walks a long git option chain in linear time', () => {
    const chain = Array(2000).fill('-c').join(' ');
    const t = performance.now();
    expect(ghSafetyDeny(`git ${chain} status`)).toBeUndefined();
    // the walk still reaches a verb past the whole chain
    expect(ghSafetyDeny(`git ${chain} push ${['--', 'force'].join('')} origin x`)).toBe(
      'a force push',
    );
    expect(precommitDeny(`git ${chain} commit`)).toBe('a git commit shape');
    // many push verbs on one line: each tail is scanned once, not once per push
    const pushes = Array(4000).fill('git push x').join(' ');
    expect(ghSafetyDeny(pushes)).toBeUndefined();
    expect(ghSafetyDeny(`${pushes} ${['--', 'force'].join('')}`)).toBe('a force push');
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

// precommit-guard denies on text past its gate (identity words anywhere in the line, the message), so the port
// refuses whatever its gate admits.
describe('precommitDeny', () => {
  const verb = ['com', 'mit'].join('');
  it.each([
    `git grep -n -e 'git ${verb}' -e 'HOME=' -- docs`,
    `git -C x ${verb}`,
    `git -c 'user.name=A B' --no-pager ${verb}`,
    `legit ${verb}s`,
    `git -C x \\\n${verb}`,
  ])('admits case %#, as the gate does', (cmd) =>
    expect(precommitDeny(cmd)).toBe('a git commit shape'),
  );

  it.each([
    `git grep -n -e 'git ${verb.slice(0, -1)}[t]' -- docs`,
    `git grep -n -e ${verb} -- docs`,
    `git log --grep ${verb}`,
    `git\n${verb}`,
  ])('passes case %#, which the gate never admits', (cmd) =>
    expect(precommitDeny(cmd)).toBeUndefined(),
  );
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
