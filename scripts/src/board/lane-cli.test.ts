// `pnpm board lane` predicts from the local tables alone: it runs at every phase change, so it must never load the
// usage cache (seconds) or fetch. Both throw here, each way gh.ts has in (a mock doesn't reach calls inside it).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from './cli.ts';
import { history } from './lane-fixtures.ts';
import { PREDICTIONS, TIMES, append, readPredictions } from './lane-table.ts';

vi.mock('../usage/store.ts', async (orig) => ({
  ...(await orig<typeof import('../usage/store.ts')>()),
  loadCache: () => {
    throw new Error('loaded the transcript cache');
  },
}));
vi.mock('../usage/gh.ts', async (orig) => {
  const no = () => {
    throw new Error('fetched, or read the PR list');
  };
  const real = await orig<typeof import('../usage/gh.ts')>();
  return { ...real, ghText: no, mergedPRs: no, backfillCreated: no, cachedPRs: no };
});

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

it('a table it cannot read or add to costs the prediction, never the phase write', () => {
  append(join(tmp, 'board', TIMES), history(40));
  mkdirSync(join(tmp, 'board', PREDICTIONS)); // a folder where the file goes
  expect(lane('plan', '--files', '12')).toMatch(/· PR ~.* · prediction not recorded: EISDIR/);
  expect(file()).toMatchObject({ phase: 'plan', files: 12 });
  rmSync(join(tmp, 'board', TIMES));
  mkdirSync(join(tmp, 'board', TIMES));
  expect(lane('build')).toMatch(/· no PR time \(finished lanes unreadable: EISDIR/);
  expect(file()).toMatchObject({ phase: 'build', eta: { pr: null } });
});
