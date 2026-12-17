import type { DocClient } from './DocClient';
import { ConditionFailedError, SK_END } from './DocClient';
import type { Writes } from './writes';
import { PUSH_PK, pushSk } from './keys';
import { toEntity } from './mapping';

// The reminder poller's partition (keys.ts → `push`), outside every user's, so it isn't on Repo:
//   push / user#<uid>   — this user has at least one device; the poller ticks over these (N ≤ 2)
//   push / series#<uid> — when this user's repeating tasks are next made (seriesTick.ts), device or none
//   push / health       — the poller's heartbeat and its last stage-wide error (no key, a tick's fault)
// The user rows are derived — written by the BFF on a first subscribe, removed with the last unsubscribe
// or by the poller on finding none — never client-set. Writes go through `writes`.

export interface PushRegistryUser {
  userId: string;
  createdAt: number;
}

// The series clock's row. `doneDay`: the last app day whose occurrences were made (null: none yet, or a series was
// saved or the day start moved earlier since). `nextAt`: nothing to do before it.
export interface SeriesClockRow {
  userId: string;
  doneDay: string | null;
  nextAt: number;
  updatedAt: number;
}

export interface PushPollerRow {
  lastRunAt: number | null;
  // The last tick the stage could check (it could sign, read the registry, and started a user's tick, or
  // had none): what a gap is measured from (push/dispatch.ts). Rows from before it read undefined →
  // lastRunAt.
  lastCheckedAt?: number | null;
  lastError: string | null; // stage-wide: no VAPID key, a tick that threw — a user's own errors are theirs
  lastErrorAt: number | null;
  updatedAt: number;
}

export class PushRegistry {
  constructor(
    private readonly doc: DocClient,
    private readonly writes: Writes,
  ) {}

  async listUsers(): Promise<PushRegistryUser[]> {
    return (await this.doc.query(PUSH_PK, pushSk.userPrefix())).map((i) =>
      toEntity<PushRegistryUser>(i),
    );
  }
  // What one tick runs over, both kinds in one read: the rows are a few hundred bytes, so the series clock costs
  // no read unit beyond listUsers' own.
  async listTick(): Promise<{ users: PushRegistryUser[]; series: SeriesClockRow[] }> {
    const rows = await this.doc.query(PUSH_PK, '', {
      from: pushSk.seriesPrefix(),
      to: `${pushSk.userPrefix()}${SK_END}`,
    });
    const of = <T>(prefix: string) =>
      rows.filter((i) => i.SK.startsWith(prefix)).map((i) => toEntity<T>(i));
    return {
      users: of<PushRegistryUser>(pushSk.userPrefix()),
      series: of<SeriesClockRow>(pushSk.seriesPrefix()),
    };
  }
  async getUser(userId: string): Promise<PushRegistryUser | null> {
    const it = await this.doc.get(PUSH_PK, pushSk.user(userId), { consistent: true });
    return it ? toEntity<PushRegistryUser>(it) : null;
  }
  async hasUser(userId: string): Promise<boolean> {
    return (await this.getUser(userId)) !== null;
  }
  // Written only if absent. false = it was already there (another device's subscribe won the race).
  // `createdAt` is when the user's reminders went live: nothing due before it pings (reminders.md → §3).
  async addUser(userId: string, createdAt: number): Promise<boolean> {
    try {
      await this.writes.putIf({ PK: PUSH_PK, SK: pushSk.user(userId), userId, createdAt }, null);
      return true;
    } catch (err) {
      if (err instanceof ConditionFailedError) return false;
      throw err;
    }
  }
  async removeUser(userId: string): Promise<void> {
    await this.writes.delete(PUSH_PK, pushSk.user(userId));
  }
  // The last alive device went: take the user off — then re-read their devices strongly and put the row
  // back (keeping its createdAt) if one is alive. A subscribe writes its device before it checks the
  // registry, so one that saw the row still there and skipped adding it is always seen by this re-read:
  // the user can't drop out for good. true = they stayed (or came back).
  async dropUser(userId: string, hasAlive: () => Promise<boolean>, now: number): Promise<boolean> {
    const had = await this.getUser(userId);
    await this.removeUser(userId);
    if (!(await hasAlive())) return false;
    await this.addUser(userId, had?.createdAt ?? now);
    return true;
  }

  // Puts a user on the clock, due at once; a row already there is left as it is. For a user whose series are
  // older than the clock, or whose armSeries failed.
  async ensureSeries(userId: string, now: number): Promise<void> {
    if (await this.doc.get(PUSH_PK, pushSk.series(userId))) return;
    try {
      await this.writes.putIf(this.dueItem(userId, now), null);
    } catch (err) {
      if (!(err instanceof ConditionFailedError)) throw err;
    }
  }
  // A series was saved, or the day start moved earlier: due at once, whatever the row said. A pass already running
  // marks on the version it read, so its mark is refused and the next tick sees the change.
  async armSeries(userId: string, now: number): Promise<void> {
    await this.writes.put(this.dueItem(userId, now));
  }
  // The day is made. false = the row changed since it was read: not marked, the next tick runs again.
  async markSeries(row: SeriesClockRow, doneDay: string, nextAt: number, now: number) {
    const updatedAt = Math.max(now, row.updatedAt + 1);
    const item = { PK: PUSH_PK, SK: pushSk.series(row.userId) };
    try {
      await this.writes.putIf(
        { ...item, userId: row.userId, doneDay, nextAt, updatedAt },
        row.updatedAt,
      );
      return true;
    } catch (err) {
      if (err instanceof ConditionFailedError) return false;
      throw err;
    }
  }
  private dueItem(userId: string, now: number) {
    const row: SeriesClockRow = { userId, doneDay: null, nextAt: 0, updatedAt: now };
    return { PK: PUSH_PK, SK: pushSk.series(userId), ...row };
  }

  async getPoller(): Promise<PushPollerRow | null> {
    const it = await this.doc.get(PUSH_PK, pushSk.health(), { consistent: true });
    return it ? toEntity<PushPollerRow>(it) : null;
  }
  // The poller is its only writer (one tick at a time: timeout < rate, prod reserves one), so a plain put.
  async putPoller(row: PushPollerRow): Promise<void> {
    await this.writes.put({ PK: PUSH_PK, SK: pushSk.health(), ...row });
  }
}
