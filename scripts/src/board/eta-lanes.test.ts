// The lanes view (eta-lanes.ts): the meter's 100% moment from tick-based burn only, each lane's PR ETA against it,
// and the view on a temp board. Invented numbers throughout (docs/ops/PUBLIC-CONTENT.md).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { history } from './lane-fixtures.ts';
import { PREDICTIONS, TIMES, append } from './lane-table.ts';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LaneFile } from './tower/lanes.ts';
import type { Entry } from '../usage/ledger.ts';
import type { FitModel } from '../usage/model.ts';
import { hundredAt, laneLine, laneRow, lanesJson, lanesView } from './eta-lanes.ts';

beforeAll(() => {
  process.env.TZ = 'America/Los_Angeles';
});
const NOW = Date.parse('2026-11-27T04:00:00Z'); // 20:00 PT
const H = 3_600_000;
const burn = (b: Partial<FitModel['burn']>) =>
  ({
    burn: {
      pct: 40,
      pctPerHour: 10,
      quPerHour: 50,
      hoursTo100: 6,
      since: NOW - H,
      resetAt: null,
      at: NOW,
      nextReset: NOW + 48 * H,
      ...b,
    },
  }) as FitModel;

describe('hundredAt', () => {
  it('projects from tick-based burn only, and says why when there is no moment', () => {
    expect(hundredAt(burn({}), NOW)).toMatchObject({ at: NOW + 6 * H, full: false });
    expect(hundredAt(burn({}), NOW).why).toBe(
      '100%: ~02:00 at the tick rate · lanes whose PR ETA passes it are flagged',
    );
    expect(hundredAt(burn({ hoursTo100: 30 }), NOW).why).toMatch(
      /^100%: ~Sat 02:00 at the tick rate/,
    );
    expect(hundredAt(burn({ since: null }), NOW)).toMatchObject({
      at: null,
      why: expect.stringMatching(/no tick-based rate/),
    });
    expect(hundredAt(burn({ nextReset: NOW + 3 * H }), NOW)).toMatchObject({
      at: null,
      why: expect.stringMatching(/not before the reset \(23:00\)/),
    });
    expect(hundredAt(burn({ resetAt: NOW - H }), NOW).at).toBeNull();
    expect(hundredAt(burn({ pct: 100 }), NOW)).toMatchObject({ at: NOW, full: true });
    expect(hundredAt(null, NOW).why).toMatch(/no meter readings/);
  });
});

const lane = (o: Partial<LaneFile> = {}): LaneFile =>
  ({
    branch: 'lane-a',
    session: 'lane-a',
    phase: 'build',
    step: 'pass 1',
    phaseSince: null,
    eta: {
      next: { lo: NOW + H, hi: NOW + 2 * H },
      pr: { lo: NOW + 3 * H, hi: NOW + 5 * H },
      source: 'measured',
    },
    ...o,
  }) as LaneFile;
const est = { row: { qu: 20, lo: 12, hi: 33 } } as unknown as Entry;

describe('laneLine', () => {
  it('flags a PR ETA wholly after the 100% moment, or one whose high end passes it', () => {
    const h = (at: number) => ({ at, full: false });
    expect(laneLine(lane(), est, h(NOW + 2 * H), NOW)).toBe(
      '  lane-a · build · pass 1 · next ~21:00–22:00 · PR ~23:00–01:00 · est 20 QU (12–33)  AFTER 100%',
    );
    expect(laneRow(lane(), est, h(NOW + 4 * H), NOW).flag).toBe('may pass 100%');
    expect(laneRow(lane(), est, h(NOW + 6 * H), NOW).flag).toBeNull();
    expect(laneRow(lane(), est, { at: null, full: false }, NOW).flag).toBeNull();
    expect(laneRow(lane(), est, { at: NOW, full: true }, NOW).flag).toBe('AT 100%');
  });

  it('a late lane is marked late, not flagged; a parked or estimate-less lane says so', () => {
    const late = lane({
      eta: { next: null, pr: { lo: NOW - 2 * H, hi: NOW - H }, source: 'measured' },
    });
    const r = laneRow(late, est, { at: NOW + H, full: false }, NOW);
    expect([r.late, r.flag]).toEqual([true, null]);
    expect(r.bits).toContain('PR ~18:00–19:00 late');
    expect(
      laneLine(
        lane({ phase: 'parked', step: null, eta: null }),
        undefined,
        { at: NOW, full: false },
        NOW,
      ),
    ).toBe('  lane-a · parked · no PR ETA · no estimate');
    expect(laneLine(lane({ eta: null }), undefined, { at: NOW, full: false }, NOW)).toMatch(
      /no estimate \(pnpm usage estimate --lane lane-a …\)$/,
    );
  });
});

it('shows the working and waiting minutes left beside a predicted PR time, never beside a late one', () => {
  const eta = { ...lane().eta!, left: { work: 40, wait: 5 } };
  const h = { at: null, full: false };
  expect(laneLine(lane({ eta }), est, h, NOW)).toContain(
    'PR ~23:00–01:00 · ~40 min working + 5 waiting left · ',
  );
  expect(laneRow(lane({ eta }), est, h, NOW).left).toEqual({ work: 40, wait: 5 });
  const late = { ...eta, pr: { lo: NOW - 2 * H, hi: NOW - H } };
  expect(laneLine(lane({ eta: late }), est, h, NOW)).not.toMatch(/waiting left/);
});

describe('lanesView', () => {
  it('lists the unfinished lanes by name under the burn header, and writes nothing', () => {
    const board = mkdtempSync(join(tmpdir(), 'eta-lanes-'));
    mkdirSync(join(board, 'lanes'));
    const file = (branch: string, phase: string) =>
      writeFileSync(
        join(board, 'lanes', `${branch}.json`),
        JSON.stringify({
          v: 1,
          branch,
          session: branch,
          phase,
          step: null,
          updatedAt: new Date(NOW).toISOString(),
        }),
      );
    file('zeta', 'review');
    file('alpha', 'build');
    file('done', 'merged');
    const v = lanesView(board, { m: null, entries: [] }, NOW).split('\n');
    expect(v.at(-2)).toMatch(/^PR times: no prediction: 0 finished lanes measured, 20 needed/);
    expect(v[0]).toBe('BURN unknown (no meter readings)');
    expect(v[1]).toMatch(/no meter readings: nothing flagged/);
    expect(v.filter((l) => l.startsWith('  ')).map((l) => l.trim().split(' ')[0])).toEqual([
      'alpha',
      'zeta',
    ]);
    append(join(board, TIMES), history(40));
    expect(lanesView(board, { m: null, entries: [] }, NOW)).toMatch(
      /^PR times: predicted from 40 finished lanes; none scored yet$/m,
    );
    expect(lanesJson(board, { m: null, entries: [] }, NOW).score).toMatchObject({ lanes: 0 });
    expect(lanesJson(board, { m: null, entries: [] }, NOW).lanes.map((l) => l.branch)).toEqual([
      'alpha',
      'zeta',
    ]);
  });

  it('an unreadable table costs the score, never the lanes', () => {
    const none = { m: null, entries: [] };
    for (const table of [TIMES, PREDICTIONS]) {
      const board = mkdtempSync(join(tmpdir(), 'eta-lanes-'));
      mkdirSync(join(board, 'lanes'));
      mkdirSync(join(board, table)); // a folder where the table goes: reading it throws
      const f = { v: 1, branch: 'alpha', phase: 'build', updatedAt: new Date(NOW).toISOString() };
      writeFileSync(join(board, 'lanes', 'alpha.json'), JSON.stringify(f));
      const v = lanesView(board, none, NOW);
      expect(v).toMatch(/^ {2}alpha /m);
      expect(v).toMatch(/^PR times: score not read \(.*EISDIR/m);
      expect(lanesJson(board, none, NOW)).toMatchObject({
        lanes: [{ branch: 'alpha' }],
        score: null,
        scoreProblem: expect.stringMatching(/EISDIR/),
      });
    }
  });

  it("puts the usage CLI's own header first, a lane's ledger estimate on its row, a torn lane file as a problem", () => {
    const board = mkdtempSync(join(tmpdir(), 'eta-lanes-'));
    mkdirSync(join(board, 'lanes'));
    writeFileSync(
      join(board, 'lanes', 'alpha.json'),
      JSON.stringify({
        v: 1,
        branch: 'alpha',
        session: 'alpha',
        phase: 'gate',
        step: null,
        updatedAt: new Date(NOW).toISOString(),
      }),
    );
    writeFileSync(join(board, 'lanes', 'torn.json'), '{"v":1,');
    const entry = { lane: 'alpha', row: { qu: 20, lo: 12, hi: 33 } } as unknown as Entry;
    const m = burn({ resetAt: NOW - H }); // burnLines' own reset header
    const v = lanesView(board, { m, entries: [entry] }, NOW).split('\n');
    expect(v[0]).toMatch(/^BURN reset .* · no reading since$/);
    expect(v[1]).toMatch(/no reading since the last reset: nothing flagged/);
    expect(v.find((l) => l.startsWith('  alpha'))).toMatch(/est 20 QU \(12–33\)$/);
    expect(v.find((l) => l.includes('torn.json'))).toBeDefined();
    const j = lanesJson(board, { m, entries: [entry] }, NOW);
    expect(j.problems.map((p) => p.file)).toEqual([expect.stringMatching(/torn\.json$/)]);
  });
});
