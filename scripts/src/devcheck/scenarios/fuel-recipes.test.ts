import { describe, expect, it } from 'vitest';
import { SHARED_DISH_NAMES, shared } from './fuel-recipes';

// scripts can't import shared statically: this keeps the names the scenario loads from drifting.
describe('fuel-recipes scenario', () => {
  it('every shared name it loads is there', async () => {
    const S = (await shared()) as unknown as Record<string, unknown>;
    for (const name of SHARED_DISH_NAMES) expect(typeof S[name], name).toBe('function');
  });
});
