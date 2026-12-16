import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BODY_TOOL_NAMES, SHARED_BODY_NAMES, shared } from './fuel-body';

// The scenario's lists can't import the server's (scripts depends on neither shared nor lambdas): these keep them
// from drifting.
describe('fuel-body scenario', () => {
  it('names exactly the body tools the server registers', () => {
    const src = readFileSync(
      new URL('../../../../lambdas/src/mcp/bodyTools.ts', import.meta.url),
      'utf8',
    );
    const names = [...src.matchAll(/^\s{4}name: '([a-z_]+)',$/gm)].map((m) => m[1]);
    expect([...names].sort()).toEqual([...BODY_TOOL_NAMES].sort());
  });

  it('every shared name it loads is there', async () => {
    const S = (await shared()) as unknown as Record<string, unknown>;
    for (const name of SHARED_BODY_NAMES) expect(typeof S[name], name).toBe('function');
  });
});
