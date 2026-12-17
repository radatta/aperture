// @aperture/lambdas — the reminder poller (the fourth function; cdk/src/lib/push-dispatch.ts). EventBridge
// Scheduler invokes it every minute with `{"mode":"tick"}` — no user id: it ticks over the push registry
// (reminders.md), then makes the repeating tasks of every user whose day has started (recurring.md → D10). It never
// serves HTTP. The logic lives in push/dispatch.ts and seriesTick.ts; this is the AWS edge.
import { createLiveDoc } from './ddb/LiveDoc';
import type { DocClient } from './ddb/DocClient';
import { liveWrites, noopWrites } from './ddb/writes';
import { runPushTick } from './push/dispatch';
import type { PushTickReport } from './push/dispatch';
import { noopPush } from './push/gateway';
import type { PushGateway } from './push/gateway';
import { createLivePush } from './push/livePush';
import { PushRegistry } from './ddb/pushRegistry';
import { noopGoogle } from './google/gateway';
import type { GoogleGateway } from './google/gateway';
import { createLiveGoogle } from './google/liveGoogle';
import { runSeriesTick } from './seriesTick';
import { liveBusyReader, noBusy } from './push/habits';
import type { BusyReader } from './push/habits';

const APP_URL = process.env.APP_URL ?? '';
const STAGE = process.env.STAGE ?? 'dev';
const doc = createLiveDoc(process.env.TABLE_NAME ?? 'aperture');
const push = createLivePush({ stage: STAGE, appUrl: APP_URL });
// The habit nudges' calendar hold reads busy; the series pass makes a timed occurrence's event (the same SSM read
// grant: cdk push-dispatch.ts). Built once, inert until either falls due.
const google = createLiveGoogle({ stage: STAGE, appUrl: APP_URL });
const busy = liveBusyReader(google);

// Anything else is a malformed invoke — refuse it before touching the table or a push service.
export function parseTickEvent(raw: unknown): { testMode?: true } {
  const e = (raw ?? {}) as Record<string, unknown>;
  if (e.mode !== 'tick') throw new Error('Invalid push dispatch event: mode');
  return e.testMode === true ? { testMode: true } : {};
}

// The core, AWS-free for tests. testMode (the CI smoke path) runs the same selection over the write-free
// table seam, the inert push gateway and no calendar: nothing persists, nothing is sent.
// Reminders first, then the series pass; neither's fault stops the other, and the first is thrown at the end (the
// Errors alarm).
export async function handlePushTick(
  table: DocClient,
  gateway: PushGateway,
  raw: unknown,
  opts: {
    now?: () => number;
    deadline?: number;
    appUrl?: string;
    log?: (line: string) => void;
    busy?: BusyReader;
    google?: GoogleGateway;
    remaining?: () => number;
  } = {},
): Promise<PushTickReport> {
  const e = parseTickEvent(raw);
  const writes = e.testMode ? noopWrites() : liveWrites(table);
  const now = opts.now ?? Date.now;
  // One read for both passes; a failed one is tried again by the second.
  let read: ReturnType<PushRegistry['listTick']> | null = null;
  const tick = () =>
    (read ??= new PushRegistry(table, writes).listTick().catch((err: unknown) => {
      read = null;
      throw err;
    }));
  const [pushed, series] = [
    await settle(() =>
      runPushTick({
        doc: table,
        writes,
        push: e.testMode ? noopPush() : gateway,
        now,
        appUrl: opts.appUrl ?? APP_URL,
        deadline: opts.deadline,
        log: opts.log,
        busy: e.testMode ? noBusy : opts.busy,
        users: async () => (await tick()).users,
      }),
    ),
    await settle(() =>
      runSeriesTick({
        doc: table,
        writes,
        google: e.testMode ? noopGoogle() : (opts.google ?? noopGoogle()),
        now,
        rows: async () => (await tick()).series,
        remaining: opts.remaining,
        log: opts.log,
      }),
    ),
  ];
  if (pushed.status === 'rejected') throw pushed.reason;
  if (series.status === 'rejected') throw series.reason;
  return pushed.value;
}

const settle = async <T>(f: () => Promise<T>): Promise<PromiseSettledResult<T>> =>
  (await Promise.allSettled([f()]))[0]!;

// Only what the handler reads from the Lambda context (no @types/aws-lambda for one method).
export interface TickContext {
  getRemainingTimeInMillis(): number;
}
// Start no send past this much before Lambda's own timeout: one send may take its full 10 s cap and a
// refusal's 0.5 s body read (livePush.ts), then the stamps and the heartbeat. A device the deadline skips is retried next tick.
export const TICK_SAFETY_MS = 12_000;

export const tickDeadline = (ctx: TickContext | undefined, now: number): number | undefined =>
  ctx ? now + ctx.getRemainingTimeInMillis() - TICK_SAFETY_MS : undefined;

export async function handler(event: unknown, ctx?: TickContext): Promise<PushTickReport> {
  return handlePushTick(doc, push, event, {
    deadline: tickDeadline(ctx, Date.now()),
    busy,
    google,
    remaining: ctx && (() => ctx.getRemainingTimeInMillis()),
  });
}
