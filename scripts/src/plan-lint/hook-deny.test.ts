// hook-deny.ts against the guards' own fixture files, read as data: every compared case gets its guard's answer,
// both ways. Case names are file:line only, so no refused text reaches a test title or message.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BASH_HOOKS, coiDeny, ghSafetyDeny, hookDeny } from './hook-deny.ts';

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
    if (/\{[A-Z][A-Z0-9_]*\}/.test(cmd)) throw new Error(`${name}:${i + 1}: unknown placeholder`);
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
  // Checkout state isn't text: the current-branch arm and a -C directory the guard can't enter.
  const compared = all.filter(
    (c) => !['main', 'master', 'dev'].includes(c.branch ?? '') && c.reason !== "can't enter",
  );

  it('agrees on every compared case', () => expect(mismatches(compared, ghSafetyDeny)).toEqual([]));

  it('compares enough cases to mean something', () => {
    const t = tally(compared);
    expect(all.length - compared.length).toBeLessThanOrEqual(4);
    expect(t.deny).toBeGreaterThanOrEqual(52);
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

  it('walks a long git option chain in linear time', () => {
    const line = `git ${Array(2000).fill('-c').join(' ')} status`;
    const t = performance.now();
    expect(ghSafetyDeny(line)).toBeUndefined();
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe('the hook list', () => {
  it('names every registered Bash hook, and nothing else', () => {
    const settings = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const bash = settings.hooks.PreToolUse.filter((m) => m.matcher === 'Bash').flatMap(
      (m) => m.hooks,
    );
    expect(bash.map((h) => h.command.split('/').pop()).sort()).toEqual(
      Object.keys(BASH_HOOKS).sort(),
    );
  });

  // A tripwire, not a parity check: a new deny arm changes the count, and the port is reviewed against it.
  it.each([
    ['coi-reverse-shell-guard.sh', 8],
    ['gh-safety-guard.sh', 16],
  ])('%s holds the deny call sites the port was written against', (file, n) => {
    const src = readFileSync(join(hooks, file), 'utf8');
    expect(src.match(/^\s*(?:coi_)?deny\s/gm)?.length ?? 0).toBe(n);
  });
});
