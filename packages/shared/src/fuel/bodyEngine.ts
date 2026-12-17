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
  checkinEmpty,
  checkStartedOnDay,
  checkCheckinPatch,
  checkRange,
  checkWeighInInput,
  liveWeighIns,
  mergeCheckin,
  sameCheckin,
  weightSeries,
  ACTIVITY_PATCH_KEYS,
} from './body';
import { bodySummary } from './bodySummary';
import { BODY_LIMITS, SUMMARY_MIN_DAYS, WEIGH_IN_QUIET_DAYS } from './bodyTypes';
import type { FluxSet } from '../types';
import type { FuelDaySummary } from './types';
import type {
  Activity,
  ActivityInput,
  ActivityPatch,
  BodyCheckin,
  BodyDayView,
  BodyExport,
  BodySummary,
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

// A range's body rows, tombstones included (FuelStore.rangeWithBody reads them with the food rows).
export interface BodyRange {
  checkins: BodyCheckin[];
  activities: Activity[];
  weighIns: WeighIn[];
}

// Storage for the body rows. `consistent`: a strongly consistent read (every read in a write request).
export interface BodyStore {
  bodyRows(day: string, consistent?: boolean): Promise<BodyRows>;
  weighIns(from: string, to: string, consistent?: boolean): Promise<WeighIn[]>;
  // Rows are never deleted (docs/arch/TECH.md §2): an emptied check-in is written all null and a cleared
  // weigh-in gets deletedAt. Null `expectedUpdatedAt` = the row must not exist. Answers whether it won.
  replaceCheckin(
    day: string,
    next: BodyCheckin,
    expectedUpdatedAt: number | null,
  ): Promise<boolean>;
  replaceWeighIn(day: string, next: WeighIn, expectedUpdatedAt: number | null): Promise<boolean>;
  putActivityIfAbsent(a: Activity): Promise<boolean>;
  replaceActivity(a: Activity, expectedUpdatedAt: number): Promise<boolean>;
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
  // The summary's reads: the range's body rows and food days from one Query, with the Flux days-a-week goal
  // live on `to` (the targets); and the Flux sets in a bounded day range (tombstones included), read-only.
  range(
    from: string,
    to: string,
  ): Promise<{ body: BodyRange; days: FuelDaySummary[]; goal: number | null }>;
  fluxSets(from: string, to: string): Promise<FluxSet[]>;
}

// The export's body rows (FuelStore.all reads them with the food rows): no weigh-in tombstone, deleted
// activity or emptied check-in.
export const liveBody = (x: BodyExport): BodyExport => ({
  weighIns: liveWeighIns(x.weighIns),
  bodyActivities: x.bodyActivities.filter((a) => a.deletedAt == null),
  bodyCheckins: x.bodyCheckins.filter((c) => !checkinEmpty(c)),
});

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
    return weightSeries(
      liveWeighIns(await this.d.store.weighIns(from, to, this.d.strong())),
      from,
      to,
    );
  }

  // The Body page and body_summary: `days` (7–92) ending `to` (default today). Flux is read for the range
  // and the day before it, never copied. The three reads are not one snapshot (accepted: nothing is stored
  // from the join, and the next read is whole).
  async getBodySummary(input: { days?: unknown; to?: unknown } = {}): Promise<BodySummary> {
    const days = input.days ?? BODY_LIMITS.rangeDays;
    if (
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < SUMMARY_MIN_DAYS ||
      days > BODY_LIMITS.rangeDays
    )
      throw new Error(
        `days must be a whole number from ${SUMMARY_MIN_DAYS} to ${BODY_LIMITS.rangeDays}`,
      );
    const today = await this.today();
    const to = input.to == null ? today : await this.writeDay(input.to);
    const from = addDays(to, -(days - 1));
    // The prompt's weigh-ins (the last WEIGH_IN_QUIET_DAYS to today) come with the range when it covers them;
    // otherwise one more bounded read of just that window.
    const promptFrom = addDays(today, -(WEIGH_IN_QUIET_DAYS - 1));
    const covered = to === today && from <= promptFrom;
    const [range, prompt, sets] = await Promise.all([
      this.d.range(from, to),
      covered ? [] : this.d.store.weighIns(promptFrom, today, this.d.strong()),
      this.d.fluxSets(addDays(from, -1), to),
    ]);
    // A day read by both keeps the newer row (two parallel reads can straddle another client's write).
    const byDay = new Map<string, WeighIn>();
    for (const w of [...range.body.weighIns, ...prompt]) {
      const had = byDay.get(w.day);
      if (!had || w.updatedAt > had.updatedAt) byDay.set(w.day, w);
    }
    return bodySummary({
      from,
      to,
      today,
      weighIns: liveWeighIns([...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))),
      checkins: range.body.checkins,
      activities: range.body.activities,
      sets,
      days: range.days,
      goal: range.goal,
    });
  }

  // --- check-in --------------------------------------------------------------

  // A per-field patch: undefined keeps a field, null clears it; a patch equal to the row writes nothing, and
  // a row left empty stays, all null, and reads as none.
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
      if (cur ? sameCheckin(cur, next) : checkinEmpty(next)) return true;
      return this.d.store.replaceCheckin(day, next, cur?.updatedAt ?? null);
    }, 'The check-in');
    return this.result(day, [], []);
  }

  // --- weigh-ins --------------------------------------------------------------

  // One a day: a second write replaces the first and says so; null clears. A context, note or time left out keeps
  // the live row's (the app's edit sends the number alone); an empty one clears it. The answer carries the series,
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
      const row = (await this.d.store.bodyRows(day, true)).weighIn;
      const cur = row?.deletedAt == null ? row : null; // a cleared day's tombstone is not a weigh-in
      replaced = cur;
      if (!w) {
        if (!cur) return true;
        const t = this.bump(cur);
        return this.d.store.replaceWeighIn(
          day,
          { ...cur, deletedAt: t, updatedAt: t },
          cur.updatedAt,
        );
      }
      const next: WeighIn = {
        day,
        kg: w.kg,
        measuredAt: w.measuredAt === undefined ? (cur?.measuredAt ?? null) : w.measuredAt,
        context: w.context === undefined ? (cur?.context ?? '') : (w.context ?? '').trim(),
        note: w.note === undefined ? (cur?.note ?? '') : (w.note ?? '').trim(),
        loggedBy: w.loggedBy ?? 'app',
        updatedAt: this.bump(row),
        deletedAt: null,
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
      return this.d.store.replaceWeighIn(day, next, row?.updatedAt ?? null);
    }, 'The weigh-in');
    const today = await this.today();
    const to = day > today ? day : today;
    const from = addDays(to, -(WEIGHT_WINDOW_DAYS - 1));
    const weights = weightSeries(
      liveWeighIns(await this.d.store.weighIns(from, to, true)),
      from,
      to,
    );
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
    checkStartedOnDay(a.startedAt, day, this.d.timeZone, await this.d.dayStartHour());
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
    // The cap is read once, outside a CAS: two writes racing at 19 can both land (21 rows). Accepted — one
    // person's log, and nothing reads the cap as an invariant.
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
    checkStartedOnDay(p.startedAt, day, this.d.timeZone, await this.d.dayStartHour());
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
