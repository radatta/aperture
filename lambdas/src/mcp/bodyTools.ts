import { FUEL_CLOSE } from '@aperture/shared';
import type { ApiMethod, FuelDayView } from '@aperture/shared';
import {
  ACTIVITY_INTENSITIES,
  ACTIVITY_KINDS,
  BODY_LIMITS,
  NECK_PAIN_MAX,
  PATTERN_MIN_DAYS,
  PATTERN_MIN_GROUP,
  WEIGH_IN_DUE_DAYS,
  WEIGH_IN_QUIET_DAYS,
  SUMMARY_MIN_DAYS,
  CHECKIN_FIELDS,
  STOMACH_FEELS,
} from '@aperture/shared';
import type { WeighIn, WeightSeries } from '@aperture/shared';
import { fuelDayOut } from './fuelTools';
import { RpcParamError } from './types';
import type { Tool, ToolContext } from './types';

// Fuel's body rows over MCP (docs/areas/fuel/body.md): the night check-in, one weigh-in a day and
// activities, every rule in the shared engine behind the same handleRpc the page uses. Descriptions are
// static and generic: the user's own facts (what movement they are cleared for, their numbers) live in the
// profile and their rows, and the model reads them from there.

const RULES =
  "Call get_nutrition_profile first: its activity note says what movement the user is cleared for; if what you log conflicts with it, say so. Energy is \"cal\", never kcal. A body row's day is the app day: it rolls over at the user's day-start hour, not at midnight; a day may be any date up to the user's calendar date.";
const WRITE =
  'Writes to their body log. Call it for what they asked to log or change. Returns the fuel day after the write: totals, target, remaining and status, with the body block. On an error, read the day (get_fuel_day) before retrying: the write may have landed.';

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DELETES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;
// log_weight replaces or clears the day's one weigh-in, so a client confirms it; log_checkin only sets the
// fields it is given and stays a plain write.
const REPLACES = DELETES;

const DAY = { type: 'string', description: 'YYYY-MM-DD, the app day; omit for today' };
const DAY_REQ = { type: 'string', description: 'YYYY-MM-DD, the app day' };
const nullable = (o: Record<string, unknown>) => ({ ...o, type: [o.type, 'null'] });
const scale = (lo: number, hi: number, what: string) =>
  nullable({ type: 'integer', minimum: lo, maximum: hi, description: `${what}; null clears` });
const KIND = {
  type: 'string',
  enum: ACTIVITY_KINDS,
  description: 'Flux sessions are not activities: they come from Flux and join on read',
};
const INTENSITY = { type: 'string', enum: ACTIVITY_INTENSITIES };
const ACTIVITY_PROPS = {
  minutes: {
    type: 'integer',
    minimum: 1,
    maximum: BODY_LIMITS.minutesMax,
    description: 'whole minutes',
  },
  intensity: nullable(INTENSITY),
  steps: nullable({ type: 'integer', minimum: 0, maximum: BODY_LIMITS.stepsMax }),
  neckOk: nullable({ type: 'boolean', description: 'the neck felt fine during it' }),
  startedAt: nullable({
    type: 'number',
    description: "epoch ms, when known; must fall on the row's day (its app day or calendar date)",
  }),
  note: { type: 'string', description: `at most ${BODY_LIMITS.note} characters` },
};

// The keys a tool passes on: anything else is the model's mistake, said plainly rather than dropped.
function pick(args: Record<string, unknown>, keys: readonly string[], tool: string) {
  const extra = Object.keys(args).filter((k) => !keys.includes(k));
  if (extra.length)
    throw new RpcParamError(`${tool} takes no ${extra.map((k) => `"${k}"`).join(', ')}`);
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
}
function reqString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new RpcParamError(`"${key}" is required`);
  return v;
}
const optDay = (a: Record<string, unknown>) => {
  if (a.day === undefined || a.day === null) return undefined;
  if (typeof a.day !== 'string') throw new RpcParamError('"day" must be YYYY-MM-DD');
  return a.day;
};
const dispatch = (ctx: ToolContext, method: ApiMethod, args: unknown[]) =>
  ctx.dispatch(method, args);

const writeOut = (r: unknown) => {
  const w = r as { view: FuelDayView; created: string[]; warnings: unknown[] };
  return { day: fuelDayOut(w.view), created: w.created, warnings: w.warnings };
};

const CHECKIN_KEYS = CHECKIN_FIELDS;

export const BODY_TOOLS: Tool[] = [
  {
    name: 'log_checkin',
    description: [
      "Sets fields of the day's check-in: sleep last night, sleep quality, energy, neck pain, stomach, mood, a note.",
      `Only the fields given change; null clears one, and a check-in left with nothing reads as none. Scales: sleepQuality, energy and mood 1–5 (5 best), neckPain 0–${NECK_PAIN_MAX} (0 none).`,
      WRITE,
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: {
        day: DAY,
        sleepHours: nullable({
          type: 'number',
          minimum: 0,
          maximum: BODY_LIMITS.sleepMax,
          description: 'hours slept last night, in half hours (7.5); null clears',
        }),
        sleepQuality: scale(1, 5, '1–5'),
        energy: scale(1, 5, '1–5'),
        neckPain: scale(0, NECK_PAIN_MAX, `0–${NECK_PAIN_MAX}, 0 is none`),
        stomach: nullable({ type: 'string', enum: STOMACH_FEELS }),
        mood: scale(1, 5, '1–5'),
        note: { type: 'string', description: `at most ${BODY_LIMITS.note} characters` },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const a = pick(args, ['day', ...CHECKIN_KEYS], 'log_checkin');
      const patch = Object.fromEntries(CHECKIN_KEYS.filter((k) => k in a).map((k) => [k, a[k]]));
      if (Object.keys(patch).length === 0)
        throw new RpcParamError(`log_checkin needs at least one of ${CHECKIN_KEYS.join(', ')}`);
      return writeOut(await dispatch(ctx, 'setCheckin', [optDay(a), patch]));
    },
  },
  {
    name: 'log_weight',
    description: [
      "Sets the day's weigh-in: one a day, so a second replaces the first and the answer says what it replaced (replaced). kg null clears the day's weigh-in.",
      'kg with one decimal; convert pounds first (lb × 0.4536). context is short free text such as "morning, before food".',
      'The answer also carries the weight series to today: latest, trend (a smoothed average that damps day-to-day water swings) and ratePerWeek (null under 4 weigh-ins in 21 days). Talk about the trend, not one day.',
      WRITE,
      RULES,
    ].join(' '),
    annotations: REPLACES,
    inputSchema: {
      type: 'object',
      properties: {
        day: DAY,
        kg: nullable({
          type: 'number',
          minimum: BODY_LIMITS.kgMin,
          maximum: BODY_LIMITS.kgMax,
          description: 'kg, one decimal; null clears',
        }),
        measuredAt: { type: 'number', description: 'epoch ms, when known' },
        context: { type: 'string', description: `at most ${BODY_LIMITS.context} characters` },
        note: { type: 'string', description: `at most ${BODY_LIMITS.note} characters` },
      },
      required: ['kg'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const a = pick(args, ['day', 'kg', 'measuredAt', 'context', 'note'], 'log_weight');
      if (!('kg' in args)) throw new RpcParamError('"kg" is required (null clears the day)');
      if (args.kg === null && Object.keys(a).some((k) => k !== 'day' && k !== 'kg'))
        throw new RpcParamError('kg null clears the weigh-in and takes nothing else but day');
      const input =
        args.kg === null
          ? null
          : {
              kg: a.kg,
              measuredAt: a.measuredAt,
              context: a.context,
              note: a.note,
              loggedBy: 'mcp',
            };
      const r = (await dispatch(ctx, 'setWeighIn', [optDay(a), input])) as {
        replaced: WeighIn | null;
        weights: WeightSeries;
      };
      return { ...writeOut(r), replaced: r.replaced, weights: r.weights };
    },
  },
  {
    name: 'list_weights',
    description: `Weigh-ins over a range (at most ${BODY_LIMITS.rangeDays} days, both ends inclusive), each with the trend, plus latest, trend and ratePerWeek (kg a week, from the last 21 days; null under 4 weigh-ins). Talk about the trend, not one day. ${RULES}`,
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: { from: DAY_REQ, to: DAY_REQ },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      pick(args, ['from', 'to'], 'list_weights');
      return dispatch(ctx, 'listWeights', [
        { from: reqString(args, 'from'), to: reqString(args, 'to') },
      ]);
    },
  },
  {
    name: 'body_summary',
    description: [
      `The body over a range ending \`to\` (default today): ${SUMMARY_MIN_DAYS} to ${BODY_LIMITS.rangeDays} days (default ${BODY_LIMITS.rangeDays}).`,
      `weight: weigh-ins with the trend, latest, trend and ratePerWeek; weighInDue, always as of today: the last weigh-in is ${WEIGH_IN_DUE_DAYS} to ${WEIGH_IN_QUIET_DAYS - 1} days old.`,
      'checkins and stats: the night answers and their means. weeks: Monday weeks of Flux days and minutes, activity minutes by kind and average steps.',
      "flux: the last session day, days since it (to `to`), Flux days in `to`'s week and the weekly goal. neck: per Flux angle exercise, the day's mean against its target.",
      `patterns: two side-by-side comparisons (energy on days at ${Math.round(FUEL_CLOSE * 100)}% of the cal target or more vs under; neck pain on days with Flux that day or the day before vs without), each ready at ${PATTERN_MIN_DAYS} paired days with ${PATTERN_MIN_GROUP} in each group; they show what moved together, never a cause: say so.`,
      'Talk about trends, not one day.',
      RULES,
    ].join(' '),
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          minimum: SUMMARY_MIN_DAYS,
          maximum: BODY_LIMITS.rangeDays,
          description: `days in the range; omit for ${BODY_LIMITS.rangeDays}`,
        },
        to: DAY,
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      return dispatch(ctx, 'getBodySummary', [pick(args, ['days', 'to'], 'body_summary')]);
    },
  },
  {
    name: 'log_activity',
    description: [
      `Logs one non-Flux activity (a walk, light gym, sport, other), at most ${BODY_LIMITS.activitiesPerDay} a day.`,
      "day defaults to the app day of startedAt, else today. A repeat of the same kind and minutes that day moments ago comes back as a duplicate warning naming the earlier id (it is still written: delete one if it was a retry). The profile's activity note comes back as an activity_note warning: tell the user if the activity conflicts with it.",
      WRITE,
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: { day: DAY, kind: KIND, ...ACTIVITY_PROPS },
      required: ['kind', 'minutes'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const a = pick(args, ['day', 'kind', ...Object.keys(ACTIVITY_PROPS)], 'log_activity');
      return writeOut(
        await dispatch(ctx, 'logActivity', [{ ...a, day: optDay(a), loggedBy: 'mcp' }]),
      );
    },
  },
  {
    name: 'update_activity',
    description: [
      "Changes fields of a logged activity (ids from the day's body block, get_fuel_day). Only the fields given change; null clears intensity, steps, neckOk or startedAt. A deleted activity cannot be changed.",
      WRITE,
      RULES,
    ].join(' '),
    annotations: WRITES,
    inputSchema: {
      type: 'object',
      properties: { day: DAY_REQ, id: { type: 'string' }, kind: KIND, ...ACTIVITY_PROPS },
      required: ['day', 'id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const a = pick(
        args,
        ['day', 'id', 'kind', ...Object.keys(ACTIVITY_PROPS)],
        'update_activity',
      );
      const patch = Object.fromEntries(
        Object.entries(a).filter(([k]) => k !== 'day' && k !== 'id'),
      );
      if (Object.keys(patch).length === 0)
        throw new RpcParamError(
          `update_activity needs at least one of kind, ${Object.keys(ACTIVITY_PROPS).join(', ')}`,
        );
      return writeOut(
        await dispatch(ctx, 'updateActivity', [
          reqString(args, 'day'),
          reqString(args, 'id'),
          patch,
        ]),
      );
    },
  },
  {
    name: 'delete_activity',
    description: [
      "Deletes a logged activity (ids from the day's body block, get_fuel_day). Deleting one already gone changes nothing.",
      WRITE,
      RULES,
    ].join(' '),
    annotations: DELETES,
    inputSchema: {
      type: 'object',
      properties: { day: DAY_REQ, id: { type: 'string' } },
      required: ['day', 'id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      pick(args, ['day', 'id'], 'delete_activity');
      return writeOut(
        await dispatch(ctx, 'deleteActivity', [reqString(args, 'day'), reqString(args, 'id')]),
      );
    },
  },
];
