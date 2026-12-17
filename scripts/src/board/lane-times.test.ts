// `pnpm usage lane-times` end to end on an invented projects tree, usage dir and board: one lane, 10:00 to its PR at
// 11:45, with a 40-minute wait for a dev slot in it.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attribute } from '../usage/prs.ts';
import { DEFAULT_SINCE, main, readEvents } from '../usage/cli.ts';
import { SID, assistantRow, bash } from '../usage/fixtures.ts';
import { backfillCreated, cachedPRs } from '../usage/gh.ts';
import { loadCache } from '../usage/store.ts';
import { PREDICTIONS, TIMES, append, readTimes } from './lane-table.ts';
import { liveClock } from './lane-times.ts';

const P = '-workspace--claude-worktrees-lane-a';
const at = (hm: string) => `2026-11-20T${hm}:00.000Z`;
const ms = (hm: string) => Date.parse(at(hm));
let tmp: string;
let board: string;
let cache: string;
const lines: string[] = [];
const out = (s: string) => void lines.push(s);

let n = 0;
const call = (hm: string, cmd?: string) =>
  assistantRow({ id: `msg_${n++}`, ts: at(hm), tools: cmd ? [bash(cmd)] : [] });
const every5 = (from: number, to: number) =>
  Array.from({ length: (to - from) / 5 + 1 }, (_, i) => from + i * 5).map(
    (m) => `${String(10 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
  );
const PHASE: Record<string, string> = { '10:10': 'build', '10:30': 'review', '10:50': 'dev' };
const transcript = (text: string[]) => {
  mkdirSync(join(tmp, 'projects', P), { recursive: true });
  writeFileSync(join(tmp, 'projects', P, `${SID}.jsonl`), text.join('\n') + '\n');
};
const working = () => [
  ...every5(0, 60).map((t) => call(t, PHASE[t] && `pnpm board lane ${PHASE[t]} --files 10`)),
  call('11:40'),
];
const pr = (o: object = {}) => ({
  number: 7,
  title: 't',
  headRefName: 'lane-a',
  createdAt: at('11:45'),
  mergedAt: at('12:30'),
  changedFiles: 10,
  additions: 90,
  deletions: 10,
  files: [{ path: 'cdk/lib/x.ts' }, { path: 'app/src/a.tsx' }],
  ...o,
});
const gh = (...prs: object[]) => ({ gh: async () => JSON.stringify(prs) });
const history = (rows: object[]) => {
  mkdirSync(join(board, 'history'), { recursive: true });
  writeFileSync(
    join(board, 'history', 'events-2026-11-20.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
};
const slotWait = {
  t: at('11:40'),
  kind: 'devlock',
  action: 'acquired',
  slot: 'devb',
  branch: 'lane-a',
  takenAt: at('11:40'),
  waitSec: 2400,
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lane-times-'));
  board = join(tmp, 'board');
  cache = join(tmp, 'usage', 'cache');
  mkdirSync(join(tmp, 'usage'));
  mkdirSync(board);
  lines.length = 0;
  vi.stubEnv('APERTURE_USAGE_DIR', join(tmp, 'usage'));
  vi.stubEnv('APERTURE_USAGE_PROJECTS', join(tmp, 'projects'));
  vi.stubEnv('APERTURE_BOARD_DIR', board);
  vi.stubEnv('APERTURE_CGROUP_DIR', join(tmp, 'cgroup'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('pnpm usage lane-times', () => {
  it('measures a merged lane once, up to its PR, with the slot wait filed as one', async () => {
    transcript(working());
    history([slotWait]); // weeks before this run: the two-day lock reader would miss it
    expect(await main(['lane-times'], out, gh(pr()))).toBe(0);
    const [row] = readTimes(board).lanes;
    expect(row).toMatchObject({
      pr: 7,
      branch: 'lane-a',
      start: ms('10:00'),
      opened: ms('11:45'),
      files: 10,
      lines: 100,
      ui: true,
      ios: false,
      infra: true,
      dev: false,
      work: 65,
      wait: { slot: 40, held: 0, quiet: 0, other: 0 },
      phases: {
        plan: { work: 10 },
        build: { work: 20 },
        review: { work: 20 },
        dev: { work: 15, live: 40 },
      },
    });
    expect(row!.after.review).toEqual({ work: 35, live: 40 });
    const text = readFileSync(join(board, TIMES), 'utf8');
    expect(await main(['lane-times'], out, gh(pr()))).toBe(0);
    expect(readFileSync(join(board, TIMES), 'utf8')).toBe(text);
  });

  it('calls after the PR opened change nothing', async () => {
    transcript([...working(), ...['11:50', '11:55', '12:00', '12:20'].map((t) => call(t))]);
    history([slotWait]);
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board).lanes[0]).toMatchObject({ opened: ms('11:45'), work: 65 });
  });

  it('a job of the lane makes its gap work; a parked or blocked stretch is held', async () => {
    transcript(working());
    history([{ t: at('11:20'), kind: 'job', branch: 'lane-a', wallSec: 1200 }]);
    writeFileSync(
      join(tmp, 'usage', 'phase-log.jsonl'),
      [
        { ts: at('11:20'), from: 'dev', to: 'blocked' },
        { ts: at('11:30'), from: 'blocked', to: 'dev' },
      ]
        .map((r) => JSON.stringify({ v: 1, lane: 'lane-a', ...r }))
        .join('\n') + '\n',
    );
    await main(['lane-times'], out, gh(pr()));
    const [row] = readTimes(board).lanes;
    expect(row).toMatchObject({ work: 85, wait: { slot: 0, held: 10, quiet: 10, other: 0 } });
  });

  it('prints a new lane beside what was predicted at its kickoff', async () => {
    transcript(working());
    history([slotWait]);
    const e = { point: 100, lo: 50, hi: 200 };
    const phases = Object.fromEntries(
      ['plan', 'build', 'gate', 'review', 'local', 'dev', 'pr'].map((p) => [p, e]),
    ) as never;
    append(join(board, PREDICTIONS), [
      {
        lane: 'lane-a',
        at: ms('10:08'),
        phase: 'plan',
        files: 8,
        holds: 1,
        ui: true,
        ios: false,
        infra: true,
        stacked: false,
        work: e,
        wait: e,
        total: e,
        phases,
      },
    ]);
    await main(['lane-times'], out, gh(pr()));
    expect(lines.join('\n')).toMatch(
      /PR 7 lane-a: predicted 100 min \(50–200\), took 105; work 100 → 65; files 8 → 10$/m,
    );
  });

  it('a lane with too few marks or calls gets a skip row, so nothing asks for it again', async () => {
    transcript(every5(0, 60).map((t) => call(t)));
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board)).toMatchObject({
      lanes: [],
      skipped: [{ pr: 7, skip: 'few phase marks' }],
    });
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board).skipped).toHaveLength(1);
  });

  it('a phase change in both the transcript and the phase log is one mark', async () => {
    const two = { '10:10': 'build', '10:30': 'review' } as Record<string, string>;
    transcript(every5(0, 60).map((t) => call(t, two[t] && `pnpm board lane ${two[t]}`)));
    const log = (...rows: [string, string][]) =>
      writeFileSync(
        join(tmp, 'usage', 'phase-log.jsonl'),
        rows
          .map(([hm, to]) => JSON.stringify({ v: 1, lane: 'lane-a', ts: at(hm), from: null, to }))
          .join('\n') + '\n',
      );
    log(['10:10', 'build'], ['10:30', 'review']);
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board).skipped).toMatchObject([{ pr: 7, skip: 'few phase marks' }]);
    rmSync(join(board, TIMES));
    log(['10:10', 'build'], ['10:30', 'review'], ['10:50', 'dev']); // one the transcript lacks counts
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board).lanes).toHaveLength(1);
  });

  it('a reused name starts at its own plan, not at the old PR or its cleanup', async () => {
    const old = ['07:00', '07:05', '07:10'].map((t) => call(t, 'pnpm board lane review'));
    const cleanup = [call('09:10', 'pnpm board lane cleanup'), call('09:15')];
    const own = every5(0, 60).map((t) =>
      call(t, (t === '10:05' || PHASE[t]) && `pnpm board lane ${PHASE[t] ?? 'plan'}`),
    );
    transcript([...old, ...cleanup, ...own]);
    const first = pr({
      number: 6,
      createdAt: at('08:00'),
      mergedAt: at('09:00'),
      files: [{ path: 'app/src/index.css' }],
    });
    const second = pr({ files: [{ path: 'app/src/index.css' }] });
    await main(['lane-times'], out, gh(first, second));
    const { lanes, skipped } = readTimes(board);
    expect(skipped).toMatchObject([{ pr: 6, skip: 'few calls' }]);
    expect(lanes).toMatchObject([{ pr: 7, start: ms('10:00'), ios: true, infra: false }]);
    expect(lanes[0]!.phases.plan).toMatchObject({ work: 10 });
  });

  it('no opening time, no row: it waits for the next run', async () => {
    transcript(working());
    expect(await main(['lane-times'], out, gh(pr({ createdAt: undefined })))).toBe(0);
    expect(existsSync(join(board, TIMES))).toBe(false);
    expect(cachedPRs(cache)!.prs).toMatchObject([{ number: 7 }]); // known, and waiting
    await main(['lane-times'], out, gh(pr()));
    expect(readTimes(board).lanes).toHaveLength(1);
  });

  it('opening times that cannot be fetched are said, and the exit is 1', async () => {
    transcript(working());
    let asked = 0;
    const list = JSON.stringify([pr({ createdAt: undefined })]);
    const half = async () => (asked++ ? Promise.reject(new Error('HTTP 502')) : list);
    expect(await main(['lane-times'], out, { gh: half })).toBe(1);
    expect(lines.at(-1)).toMatch(/opening times not fetched: HTTP 502; run it again/);
  });

  it('asks GitHub briefly only to add to a list that covers the default since', async () => {
    transcript(working());
    const waits: (number | undefined)[] = [];
    const slow = async (_: string[], timeoutMs?: number) => {
      waits.push(timeoutMs);
      return JSON.stringify([pr()]);
    };
    const ask = async () => {
      waits.length = 0;
      await main(['lane-times'], out, { gh: slow });
      return [...waits];
    };
    expect(await ask()).toEqual([undefined]); // the first, whole list
    expect(await ask()).toEqual([20_000]);
    const list = JSON.parse(readFileSync(join(cache, 'prs.json'), 'utf8'));
    const seed = (o: object) =>
      writeFileSync(join(cache, 'prs.json'), JSON.stringify({ ...list, ...o }));
    const later = new Date(Date.parse(DEFAULT_SINCE) + 86_400_000).toISOString().slice(0, 10);
    for (const whole of [{ since: later }, { since: 'soon' }, { prs: [] }]) {
      seed(whole);
      expect(await ask()).toEqual([undefined]);
    }
    seed({ prs: list.prs.map((p: object) => ({ ...p, number: 5, createdAt: undefined })) });
    expect(await ask()).toEqual([20_000, 20_000]); // the second fills in opening times
  });

  it('a failed scan writes nothing and exits 1', async () => {
    transcript(working());
    mkdirSync(join(tmp, 'usage'), { recursive: true });
    writeFileSync(cache, 'a file where the cache dir goes');
    expect(await main(['lane-times'], out, gh(pr()))).toBe(1);
    expect(lines.join('\n')).toMatch(/nothing written/);
    expect(existsSync(join(board, TIMES))).toBe(false);
  });

  it('GitHub down: measures what the cached list has, and exits 1', async () => {
    transcript(working());
    await main(['lane-times'], out, gh(pr()));
    const down = { gh: async () => Promise.reject(new Error('HTTP 502')) };
    expect(await main(['lane-times'], out, down)).toBe(1);
    expect(lines.at(-1)).toMatch(/HTTP 502.*the newest merges wait; run it again/);
    expect(readTimes(board).lanes).toHaveLength(1);
    rmSync(join(board, TIMES));
    expect(await main(['lane-times'], out, down)).toBe(1);
    expect(readTimes(board).lanes).toMatchObject([{ pr: 7 }]); // measured with GitHub down
  });
});

describe('backfillCreated', () => {
  const bare = {
    number: 1,
    title: 't',
    branch: 'b',
    mergedAt: ms('12:00'),
    changedFiles: 1,
    additions: 1,
    deletions: 0,
    files: [],
  };
  const write = (prs: object[]) => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      join(cache, 'prs.json'),
      JSON.stringify({ fetchedAt: 5, since: '2026-11-04', prs }),
    );
  };
  it('fills only the PRs that have none, by number, in one light query', async () => {
    write([bare, { ...bare, number: 2, createdAt: 9 }, { ...bare, number: 3 }]);
    const asked: string[][] = [];
    await backfillCreated(cache, async (a) => {
      asked.push(a);
      return JSON.stringify([1, 2].map((number) => ({ number, createdAt: at('11:00') })));
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.at(-1)).toBe('number,createdAt');
    expect(cachedPRs(cache)).toMatchObject({ fetchedAt: 5, since: '2026-11-04' });
    expect(cachedPRs(cache)!.prs.map((p) => p.createdAt)).toEqual([ms('11:00'), 9, undefined]);
  });
  it('keeps what another run wrote while it asked', async () => {
    write([bare]);
    await backfillCreated(cache, async () => {
      write([bare, { ...bare, number: 2, createdAt: 9 }]);
      return JSON.stringify([{ number: 1, createdAt: at('11:00') }]);
    });
    expect(cachedPRs(cache)!.prs.map((p) => p.createdAt)).toEqual([ms('11:00'), 9]);
  });
  it('a failure leaves the cache as it was; nothing missing asks nothing', async () => {
    write([bare]);
    const was = readFileSync(join(cache, 'prs.json'), 'utf8');
    const down = async (): Promise<string> => Promise.reject(new Error('HTTP 502'));
    await expect(backfillCreated(cache, down)).rejects.toThrow('HTTP 502');
    expect(readFileSync(join(cache, 'prs.json'), 'utf8')).toBe(was);
    write([{ ...bare, createdAt: 9 }]);
    expect(await backfillCreated(cache, down)).toHaveLength(1);
  });
});

it('a running lane is clocked to now, from after its last merged PR', async () => {
  transcript([call('08:00', 'pnpm board lane review'), ...working()]);
  await main(['scan'], out);
  const s = {
    loaded: loadCache(cache),
    phaseLog: [],
    events: readEvents(board) as never,
    hub: 'dispatch',
  };
  expect(attribute(s.loaded, 'dispatch').calls[0]).toMatchObject({ lane: 'lane-a', role: 'lane' });
  const earlier = { branch: 'lane-a', mergedAt: ms('09:00') } as never;
  const live = liveClock(s, [earlier], 'lane-a', ms('11:00'))!;
  expect(live).toMatchObject({
    start: ms('10:00'),
    clock: { work: 60, phases: { dev: { work: 10 } } },
  });
  expect(live.clock.phases.review!.work).toBe(20); // the 08:00 mark was the last cycle's
  expect(liveClock(s, [], 'lane-b', ms('11:00'))).toBeNull();
});

it('a torn line costs its own row only', () => {
  append(join(board, TIMES), [{ pr: 1, branch: 'x', opened: 1, skip: 's' }]);
  appendFileSync(join(board, TIMES), '{"v":1,"pr"');
  append(join(board, TIMES), [{ pr: 2, branch: 'x', opened: 1, skip: 's' }]);
  expect(readTimes(board).skipped.map((s) => s.pr)).toEqual([1, 2]);
});
