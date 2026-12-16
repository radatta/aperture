// The two lane-time tables (lane-table.ts) on a temp board.
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { history, lane } from './lane-fixtures.ts';
import { LEARN, TIMES, append, learnFrom, readPredictions, readTimes } from './lane-table.ts';

const board = () => mkdtempSync(join(tmpdir(), 'lane-table-'));

it('no files yet is no rows', () => {
  expect(readTimes(board())).toEqual({ lanes: [], skipped: [] });
  expect(readPredictions(board())).toEqual([]);
});

it('keeps the first row of a PR, drops torn and malformed ones, and starts a new line after a torn one', () => {
  const b = board();
  const path = join(b, TIMES);
  const [a, c, e] = [lane(1, { work: 10 }), lane(2, { work: 20 }), lane(3, { work: 30 })];
  append(path, [a!, { ...a!, work: 99 }]);
  appendFileSync(path, '{"v":1,"pr":77,"bran'); // a write cut short
  append(path, [c!]);
  appendFileSync(path, JSON.stringify({ v: 1, ...e!, work: 'x' }) + '\n');
  appendFileSync(path, JSON.stringify({ v: 2, ...e! }) + '\n');
  append(path, [{ pr: 9, branch: 'x', opened: 1, skip: 'few phase marks' }]);
  const { lanes, skipped } = readTimes(b);
  expect(lanes.map((l) => [l.pr, l.work])).toEqual([
    [1001, 10],
    [1002, 20],
  ]);
  expect(skipped).toMatchObject([{ pr: 9 }]);
  expect(readFileSync(path, 'utf8')).toMatch(/\n$/);
});

it('learns from the newest lanes only', () => {
  const b = board();
  append(join(b, TIMES), history(LEARN + 5).reverse());
  expect(learnFrom(b).map((l) => l.pr)[0]).toBe(1005);
  expect(learnFrom(b)).toHaveLength(LEARN);
});
