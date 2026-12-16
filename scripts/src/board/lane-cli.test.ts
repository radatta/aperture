// `pnpm board lane` predicts from the local tables alone: it runs at every phase change, so it must never load the
// usage cache (seconds) or fetch. Both throw here.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from './cli.ts';
import { history } from './lane-fixtures.ts';
import { TIMES, append, readPredictions } from './lane-table.ts';

vi.mock('../usage/store.ts', async (orig) => ({
  ...(await orig<typeof import('../usage/store.ts')>()),
  loadCache: () => {
    throw new Error('loaded the transcript cache');
  },
}));
vi.mock('../usage/gh.ts', async (orig) => ({
  ...(await orig<typeof import('../usage/gh.ts')>()),
  ghText: async () => {
    throw new Error('fetched');
  },
}));

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lane-cli-'));
  execFileSync('git', ['init', '-q', '-b', 'lane-a', tmp]);
  vi.stubEnv('INIT_CWD', tmp);
  vi.stubEnv('APERTURE_BOARD_DIR', join(tmp, 'board'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});
const lane = (...a: string[]) => main(['lane', ...a], () => '');
const file = () => JSON.parse(readFileSync(join(tmp, 'board', 'lanes', 'lane-a.json'), 'utf8'));

it('writes with no history, and predicts and records with it', () => {
  expect(lane('plan', '--files', '12')).toMatch(/no PR time yet/);
  expect(file()).toMatchObject({ files: 12, eta: null });
  append(join(tmp, 'board', TIMES), history(40));
  expect(lane('plan', '--files', '12', '--holds', '1')).toMatch(/PR ~/);
  expect(file().eta.pr).not.toBeNull();
  lane('build', '--step', 'x');
  expect(readPredictions(join(tmp, 'board'))).toMatchObject([{ lane: 'lane-a', files: 12 }]);
});
