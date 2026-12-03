import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FUEL_TOOL_NAMES, SHARED_FUEL_NAMES, shared } from './fuel';

// The scenario's lists can't import the server's (scripts depends on neither shared nor lambdas): these keep them
// from drifting.
describe('fuel scenario', () => {
  it('names exactly the Fuel tools the server registers', () => {
    const src = readFileSync(
      new URL('../../../../lambdas/src/mcp/fuelTools.ts', import.meta.url),
      'utf8',
    );
    const names = [...src.matchAll(/^\s{4}name: '([a-z_]+)',$/gm)].map((m) => m[1]);
    expect([...names].sort()).toEqual([...FUEL_TOOL_NAMES].sort());
  });

  it('every shared name it loads is there', async () => {
    const S = (await shared()) as unknown as Record<string, unknown>;
    for (const name of SHARED_FUEL_NAMES) expect(typeof S[name], name).toBe('function');
  });
});
