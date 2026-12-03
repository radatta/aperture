// The body methods' rules (docs/areas/fuel/body.md), behind FuelEngine's thin delegates so there is one
// engine, one strong-read flag and one store. Storage is the BodyStore port: the same day collection as the
// food rows, each write a compare-and-set (or put-if-absent) the engine retries on a lost race.
import { addDays } from '../dates';
import { entryDay } from './calc';
import { checkDay } from './foods';
import {
  bodyDayOf,
  checkActivityInput,
  checkActivityPatch,
  checkBodyDay,
  checkCheckinPatch,
  checkRange,
  checkWeighInInput,
  mergeCheckin,
  sameCheckin,
  weightSeries,
  ACTIVITY_PATCH_KEYS,
} from './body';
import { BODY_LIMITS } from './bodyTypes';
import type {
  Activity,
  ActivityInput,
  ActivityPatch,
  BodyCheckin,
  BodyDayView,
  BodyExport,
  BodyWarning,
  BodyWriteResult,
  CheckinPatch,
  WeighIn,
  WeighInInput,
  WeighInWriteResult,
  WeightSeries,
} from './bodyTypes';

export interface BodyRows {
  day: string;
  weighIn: WeighIn | null;
  checkin: BodyCheckin | null;
  activities: Activity[]; // tombstones included
}

// Storage for the body rows. `consistent`: a strongly consistent read (every read in a write request).
export interface BodyStore {
  bodyRows(day: string, consistent?: boolean): Promise<BodyRows>;
  weighIns(from: string, to: string, consistent?: boolean): Promise<WeighIn[]>;
  // null `next` deletes; null `expectedUpdatedAt` = the row must not exist. Answers whether it won.
  replaceCheckin(
    day: string,
    next: BodyCheckin | null,
    expectedUpdatedAt: number | null,
  ): Promise<boolean>;
  replaceWeighIn(
    day: string,
    next: WeighIn | null,
    expectedUpdatedAt: number | null,
  ): Promise<boolean>;
  putActivityIfAbsent(a: Activity): Promise<boolean>;
  replaceActivity(a: Activity, expectedUpdatedAt: number): Promise<boolean>;
  bodyAll(): Promise<BodyExport>;
}

export interface BodyDeps<V> {
  store: BodyStore;
  now(): number;
  newId(): string;
  userId: string;
  timeZone: string;
  dayStartHour(): Promise<number>;
  strong(): boolean; // reads go strong once the request has written
  wrote(): void;
  view(day: string): Promise<V>; // the Fuel day after a write
  activityNote(): Promise<string>; // the profile's note: what movement the user is cleared for
}

const DUP_WINDOW_MS = 120_000;
const CAS_TRIES = 4;
const WEIGHT_WINDOW_DAYS = BODY_LIMITS.rangeDays;

async function cas(attempt: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < CAS_TRIES; i++) if (await attempt()) return;
  throw new Error(`${what} changed under this write — try again`);
}

export class BodyEngine<V> {
  constructor(private readonly d: BodyDeps<V>) {}

  private async today(): Promise<string> {
    return entryDay(this.d.now(), this.d.timeZone, await this.d.dayStartHour());
  }
  private calendarToday(): string {
    return entryDay(this.d.now(), this.d.timeZone, 0);
  }
  // An absent day is today (the app day).
  private async writeDay(day: unknown): Promise<string> {
    if (day == null) return this.today();
    if (typeof day !== 'string') throw new Error('Give the day (YYYY-MM-DD)');
    checkDay(day);
    checkBodyDay(day, this.calendarToday());
    return day;
  }
  private bump(cur: { updatedAt: number } | null): number {
    return Math.max(this.d.now(), (cur?.updatedAt ?? 0) + 1);
  }
  private async result(day: string, created: string[], warnings: BodyWarning[]) {
    return { view: await this.d.view(day), created, warnings };
  }

  // The day's block, from rows the caller already read (FuelEngine.compose).
  dayView(rows: BodyRows): BodyDayView {
    return bodyDayOf(rows);
  }

  // --- reads ---------------------------------------------------------------

  async listWeights(range: { from: string; to: string }): Promise<WeightSeries> {
    const { from, to } = checkRange(range);
    checkDay(from);
    checkDay(to);
    return weightSeries(await this.d.store.weighIns(from, to, this.d.strong()), from, to);
  }

  async exportBody(): Promise<BodyExport> {
    const x = await this.d.store.bodyAll();
    return { ...x, bodyActivities: x.bodyActivities.filter((a) => a.deletedAt == null) };
  }

  // --- check-in --------------------------------------------------------------

  // A per-field patch: undefined keeps a field, null clears it; a patch equal to the row writes nothing, and
  // a row left empty is deleted.
  async setCheckin(
    dayIn: string | null | undefined,
    patch: CheckinPatch,
  ): Promise<BodyWriteResult<V>> {
    this.d.wrote();
    const day = await this.writeDay(dayIn);
    const p = checkCheckinPatch(patch);
    await cas(async () => {
      const cur = (await this.d.store.bodyRows(day, true)).checkin;
      const next = mergeCheckin(day, cur, p, this.bump(cur));
      if (sameCheckin(cur, next)) return true;
      return this.d.store.replaceCheckin(day, next, cur?.updatedAt ?? null);
    }, 'The check-in');
    return this.result(day, [], []);
  }

  // --- weigh-ins --------------------------------------------------------------

  // One a day: a second write replaces the first and says so; null clears. The answer carries the series,
  // read in this request, so it holds the write (a second MCP dispatch would read eventually).
  async setWeighIn(
    dayIn: string | null | undefined,
    input: WeighInInput | null,
  ): Promise<WeighInWriteResult<V>> {
    this.d.wrote();
    const day = await this.writeDay(dayIn);
    const w = input === null ? null : checkWeighInInput(input);
    let replaced: WeighIn | null = null;
    await cas(async () => {
      const cur = (await this.d.store.bodyRows(day, true)).weighIn;
      replaced = cur;
      if (!w) return cur ? this.d.store.replaceWeighIn(day, null, cur.updatedAt) : true;
      const next: WeighIn = {
        day,
        kg: w.kg,
        measuredAt: w.measuredAt ?? null,
        context: (w.context ?? '').trim(),
        note: (w.note ?? '').trim(),
        loggedBy: w.loggedBy ?? 'app',
        updatedAt: this.bump(cur),
      };
      if (
        cur &&
        cur.kg === next.kg &&
        cur.measuredAt === next.measuredAt &&
        cur.context === next.context &&
        cur.note === next.note
      ) {
        replaced = null; // the same weigh-in again changes nothing
        return true;
      }
      return this.d.store.replaceWeighIn(day, next, cur?.updatedAt ?? null);
    }, 'The weigh-in');
    const today = await this.today();
    const to = day > today ? day : today;
    const from = addDays(to, -(WEIGHT_WINDOW_DAYS - 1));
    const weights = weightSeries(await this.d.store.weighIns(from, to, true), from, to);
    return { ...(await this.result(day, [], [])), replaced, weights };
  }

  // --- activities -------------------------------------------------------------

  async logActivity(input: ActivityInput): Promise<BodyWriteResult<V>> {
    this.d.wrote();
    const a = checkActivityInput(input);
    const day = await this.writeDay(
      a.day ??
        (a.startedAt != null
          ? entryDay(a.startedAt, this.d.timeZone, await this.d.dayStartHour())
          : null),
    );
    const rows = await this.d.store.bodyRows(day, true);
    const existing = rows.activities.filter((x) => x.deletedAt == null);
    const now = this.d.now();
    const row: Activity = {
      id: a.id ?? this.d.newId(),
      userId: this.d.userId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      day,
      kind: a.kind,
      minutes: a.minutes,
      intensity: a.intensity ?? null,
      steps: a.steps ?? null,
      neckOk: a.neckOk ?? null,
      startedAt: a.startedAt ?? null,
      note: (a.note ?? '').trim(),
      loggedBy: a.loggedBy ?? 'app',
    };
    const warnings: BodyWarning[] = [];
    // A client id makes a retry a no-op; a server-minted one can't, so a repeat moments later warns.
    if (!a.id) {
      const dup = existing.find(
        (x) =>
          x.kind === row.kind && x.minutes === row.minutes && now - x.createdAt < DUP_WINDOW_MS,
      );
      if (dup)
        warnings.push({
          kind: 'duplicate',
          id: dup.id,
          text: `A ${dup.minutes}-minute ${dup.kind} was already logged on ${day} moments ago (${dup.id}); delete one if this is a retry`,
        });
    }
    const created: string[] = [];
    if (!rows.activities.some((x) => x.id === row.id)) {
      if (existing.length >= BODY_LIMITS.activitiesPerDay)
        throw new Error(`At most ${BODY_LIMITS.activitiesPerDay} activities a day`);
      if (await this.d.store.putActivityIfAbsent(row)) created.push(row.id);
    }
    const note = (await this.d.activityNote()).trim();
    if (note)
      warnings.push({ kind: 'activity_note', text: `The profile's activity note: ${note}` });
    return this.result(day, created, warnings);
  }

  async updateActivity(day: string, id: string, patch: ActivityPatch): Promise<BodyWriteResult<V>> {
    this.d.wrote();
    checkDay(day);
    const p = checkActivityPatch(patch);
    await cas(async () => {
      const cur = (await this.d.store.bodyRows(day, true)).activities.find((x) => x.id === id);
      if (!cur || cur.deletedAt != null) throw new Error(`No activity ${id} on ${day}`);
      const next: Activity = { ...cur };
      for (const k of ACTIVITY_PATCH_KEYS)
        if (p[k] !== undefined)
          (next as unknown as Record<string, unknown>)[k] =
            k === 'note' ? (p.note ?? '').trim() : p[k];
      const changed = ACTIVITY_PATCH_KEYS.some((k) => next[k] !== cur[k]);
      if (!changed) return true;
      next.updatedAt = this.bump(cur);
      return this.d.store.replaceActivity(next, cur.updatedAt);
    }, 'The activity');
    return this.result(day, [], []);
  }

  async deleteActivity(day: string, id: string): Promise<BodyWriteResult<V>> {
    this.d.wrote();
    checkDay(day);
    await cas(async () => {
      const cur = (await this.d.store.bodyRows(day, true)).activities.find((x) => x.id === id);
      if (!cur || cur.deletedAt != null) return true; // a second delete changes nothing
      const t = this.bump(cur);
      return this.d.store.replaceActivity({ ...cur, deletedAt: t, updatedAt: t }, cur.updatedAt);
    }, 'The activity');
    return this.result(day, [], []);
  }
}
