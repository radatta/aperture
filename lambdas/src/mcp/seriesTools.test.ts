import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiMethod, Task, TaskSeries } from '@aperture/shared';
import { InMemoryDoc } from '../ddb/DocClient';
import { Repo } from '../ddb/repo';
import { liveWrites } from '../ddb/writes';
import { BackendClient } from '../backend';
import { handleRpc } from '../handler';
import { TOOLS } from './tools';
import { RpcParamError } from './types';
import type { ToolContext } from './types';

// Series over MCP (recurring.md D5): list / create / stop through the real handleRpc path. The clock starts
// at 2023-11-14 14:13 in America/Los_Angeles, so the user's today is 2023-11-14 (a Tuesday); a case that
// reads the next day moves it first (getDay refuses a day after the user's today).
const U = 'local';
const START = 1_700_000_000_000;
let clock = START;
const now = () => clock;
const TODAY = '2023-11-14';
const DAY_MS = 86_400_000;
let doc: InMemoryDoc;
let setup: BackendClient;
let ctx: ToolContext;

beforeEach(() => {
  clock = START;
  doc = new InMemoryDoc();
  setup = new BackendClient(new Repo(doc, liveWrites(doc), U), { userId: U, now });
  ctx = {
    dispatch: (method: ApiMethod, args: unknown[]) =>
      handleRpc(doc, { userId: U, method, args, now }),
    upload: async () => {},
    now,
  };
});
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(args, ctx);
};
const report = {
  title: 'Weekly report',
  rule: { kind: 'weekly', daysOfWeek: [2] },
  defaultEstimateMin: 60,
  dueOffsetDays: 1,
  until: '2023-11-30',
};

describe('create_series / list_series', () => {
  it('creates from the user’s today; the app’s next day load spawns the dated occurrence', async () => {
    const s = (await call('create_series', report)) as TaskSeries;
    expect(s).toMatchObject({
      title: 'Weekly report',
      rule: { kind: 'weekly', daysOfWeek: [2] },
      defaultEstimateMin: 60,
      dueOffsetDays: 1,
      until: '2023-11-30',
      anchorDate: TODAY,
      categoryId: null,
      active: true,
    });
    expect(((await call('list_series')) as TaskSeries[]).map((x) => x.id)).toEqual([s.id]);
    await setup.getDay(TODAY);
    const [occurrence] = (await setup.listTasks()).filter((t) => t.seriesId === s.id);
    expect(occurrence).toMatchObject({
      status: 'planned',
      seriesDay: TODAY,
      dueDay: '2023-11-15',
      dueTime: null,
      estimateMin: 60,
    });
  });

  it('a monthly rule is stored as sent and listed back; another user lists none of it', async () => {
    const s = (await call('create_series', {
      title: 'Rent on the 14th',
      rule: { kind: 'monthly', day: 14 },
    })) as TaskSeries;
    expect(s).toMatchObject({ rule: { kind: 'monthly', day: 14 }, anchorDate: TODAY });
    expect(((await call('list_series')) as TaskSeries[]).map((x) => x.rule)).toEqual([
      { kind: 'monthly', day: 14 },
    ]);
    // due on its day of the month: the app's load of today (the 14th) spawns it
    await setup.getDay(TODAY);
    expect((await setup.listTasks()).filter((t) => t.seriesId === s.id)).toMatchObject([
      { seriesDay: TODAY },
    ]);
    const other = await handleRpc(doc, {
      userId: 'someone-else',
      method: 'listSeries',
      args: [],
      now,
    });
    expect(other).toEqual([]);
    const tool = TOOLS.find((t) => t.name === 'create_series');
    expect(tool?.description).toContain('whether or not the app is opened');
    const { rule: ruleSchema } = tool?.inputSchema.properties as {
      rule: { properties: { kind: { enum: string[] }; day: unknown } };
    };
    expect(ruleSchema.properties.kind.enum).toContain('monthly');
    expect(ruleSchema.properties.day).toMatchObject({ type: 'integer', minimum: 1, maximum: 31 });
  });

  it('omitted cadence fields are none; the title is trimmed; weekly days are deduped and sorted', async () => {
    const s = (await call('create_series', {
      title: '  Standup ',
      rule: { kind: 'weekly', daysOfWeek: [4, 2, 2] },
    })) as TaskSeries;
    expect(s).toMatchObject({
      title: 'Standup',
      rule: { kind: 'weekly', daysOfWeek: [2, 4] },
      dueOffsetDays: null,
      until: null,
      defaultEstimateMin: null,
    });
  });

  it('refuses before any write: until before today, a negative offset, a bad rule, a blank title', async () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...report, until: '2023-11-13' }, /before today \(2023-11-14\)/],
      [{ ...report, until: '2023-2-5' }, /"until" must be an ISO date/],
      [{ ...report, dueOffsetDays: -1 }, /"dueOffsetDays" must be an integer >= 0/],
      [{ ...report, dueOffsetDays: 1.5 }, /"dueOffsetDays"/],
      [{ ...report, rule: { kind: 'weekly', daysOfWeek: [] } }, /daysOfWeek/],
      [{ ...report, rule: { kind: 'weekly', daysOfWeek: [7] } }, /daysOfWeek/],
      [{ ...report, rule: { kind: 'everyN', interval: 0 } }, /interval/],
      [{ ...report, rule: { kind: 'yearly' } }, /"rule.kind" must be .* or monthly/],
      [{ ...report, rule: { kind: 'monthly' } }, /"rule.day" must be an integer 1–31/],
      [{ ...report, rule: { kind: 'monthly', day: 0 } }, /"rule.day"/],
      [{ ...report, rule: { kind: 'monthly', day: 32 } }, /"rule.day"/],
      [{ ...report, rule: { kind: 'monthly', day: 1.5 } }, /"rule.day"/],
      [{ ...report, rule: { kind: 'monthly', day: '20' } }, /"rule.day"/],
      [{ ...report, rule: 'daily' }, /"rule" is required/],
      [{ ...report, title: '  ' }, /"title" is required/],
      [{ ...report, defaultEstimateMin: -5 }, /defaultEstimateMin/],
      [{ ...report, dueTime: '2pm' }, /"dueTime" must be a 24h clock time/],
      [{ ...report, dueTime: '25:00' }, /"dueTime" must be a 24h clock time/],
      [{ ...report, dueTime: 1400 }, /"dueTime" must be a 24h clock time/],
      [
        { ...report, dueOffsetDays: undefined, dueTime: '14:00' },
        /"dueTime" needs "dueOffsetDays"/,
      ],
      [{ ...report, dueOffsetDays: 0, dueTime: '02:00' }, /before the day start/],
    ];
    for (const [args, re] of bad) {
      await expect(call('create_series', args)).rejects.toThrow(re);
      await expect(call('create_series', args)).rejects.toBeInstanceOf(RpcParamError);
    }
    expect(await setup.listSeries()).toHaveLength(0);
    expect(await setup.listTasks()).toHaveLength(0);
  });

  it('a due time (D8): offset 1 spawns planned on its day with the deadline; offset 0 spawns unplanned', async () => {
    const pre = (await call('create_series', {
      ...report,
      title: 'Pre-lab',
      dueTime: '14:00',
    })) as TaskSeries;
    expect(pre).toMatchObject({ dueOffsetDays: 1, dueTime: '14:00' });
    const quiz = (await call('create_series', {
      title: 'Quiz',
      rule: { kind: 'daily' },
      dueOffsetDays: 0,
      dueTime: '16:00',
    })) as TaskSeries;
    expect(
      ((await call('list_series')) as TaskSeries[]).map((x) => [x.title, x.dueTime]).sort(),
    ).toEqual([
      ['Pre-lab', '14:00'],
      ['Quiz', '16:00'],
    ]);
    await setup.getDay(TODAY);
    const tasks = await setup.listTasks();
    expect(tasks.find((t) => t.seriesId === pre.id)).toMatchObject({
      status: 'planned',
      dueDay: '2023-11-15',
      dueTime: '14:00',
    });
    expect(tasks.find((t) => t.seriesId === quiz.id)).toMatchObject({
      status: 'backlog',
      dueDay: TODAY,
      dueTime: '16:00',
    });
    const plans = await setup.listPlansForDay(TODAY);
    expect(plans.map((p) => p.taskId)).toEqual([tasks.find((t) => t.seriesId === pre.id)!.id]);
  });

  it('until today itself is allowed (it recurs once more)', async () => {
    const s = (await call('create_series', { ...report, until: TODAY })) as TaskSeries;
    expect(s.until).toBe(TODAY);
  });
});

describe('stop_series', () => {
  it('deactivates: nothing spawns after, the occurrences stay, list_series omits it unless asked', async () => {
    const s = (await call('create_series', { ...report, rule: { kind: 'daily' } })) as TaskSeries;
    await setup.getDay(TODAY);
    const stopped = (await call('stop_series', { id: s.id })) as TaskSeries;
    expect(stopped.active).toBe(false);
    expect(await call('list_series')).toEqual([]);
    expect(((await call('list_series', { includeStopped: true })) as TaskSeries[])[0]?.id).toBe(
      s.id,
    );
    clock += DAY_MS;
    await setup.getDay('2023-11-15');
    const mine = (await setup.listTasks()).filter((t: Task) => t.seriesId === s.id);
    expect(mine.map((t) => t.seriesDay)).toEqual([TODAY]);
  });

  it('an unknown id, or another user’s, is not found; nothing changes', async () => {
    const other = new BackendClient(new Repo(doc, liveWrites(doc), 'someone-else'), {
      userId: 'someone-else',
      now,
    });
    const theirs = await other.upsertSeries({
      title: 'Theirs',
      categoryId: null,
      defaultEstimateMin: null,
      rule: { kind: 'daily' },
      anchorDate: TODAY,
    });
    await expect(call('stop_series', { id: theirs.id })).rejects.toThrow(/Not found/);
    await expect(call('stop_series', { id: 'nope' })).rejects.toThrow(/Not found/);
    await expect(call('stop_series', {})).rejects.toBeInstanceOf(RpcParamError);
    expect((await other.listSeries())[0]?.active).toBe(true);
  });
});
