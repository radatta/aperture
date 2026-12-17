import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FUEL_TOOL_NAMES, SHARED_FUEL_NAMES, seedChunks, shared } from './fuel';
import { TOKEN_SCOPES } from '../api/push';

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

  // A deleted row's copy stays on dev for a while, and an import skips any id it has seen: a row with the same id
  // in two runs of one day would be missing from the second.
  it('two runs on one day seed no row with the same id; one run imports the same ids twice', async () => {
    const ids = async (nonce: string) => {
      const rows = (await seedChunks('2026-01-05', nonce)).flatMap((c) => [
        ...((c.targets as { id: string }[] | undefined) ?? []).map((t) => `targets ${t.id}`),
        ...((c.entries as { id: string }[] | undefined) ?? []).map((e) => `entry ${e.id}`),
        ...((c.foods as { name: string }[] | undefined) ?? []).map((f) => `food ${f.name}`),
      ]);
      expect(new Set(rows).size).toBe(rows.length);
      for (const kind of ['targets ', 'entry ', 'food '])
        expect(rows.filter((r) => r.startsWith(kind)).length, kind).toBeGreaterThan(1);
      return rows;
    };
    const first = await ids('101010full');
    const second = await ids('202020full');
    expect(second.filter((r) => first.includes(r))).toEqual([]);
    expect(await ids('101010full')).toEqual(first);
  });

  // The token baseline, cleanup's existence check and the leftovers sweep list every scope: a scope shared adds
  // and this copy misses would mint tokens cleanup calls gone without revoking.
  it('lists exactly the token scopes shared defines', async () => {
    const capture = (await import(
      new URL('../../../../packages/shared/src/capture.ts', import.meta.url).href
    )) as { TOKEN_SCOPES: readonly string[] };
    expect([...TOKEN_SCOPES].sort()).toEqual([...capture.TOKEN_SCOPES].sort());
  });
});
