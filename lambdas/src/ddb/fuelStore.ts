import type {
  Activity,
  BodyCheckin,
  BodyExport,
  BodyRange,
  BodyRows,
  Food,
  FoodDay,
  FoodEntry,
  FoodExport,
  FuelDayRows,
  FuelStore,
  WeighIn,
  FluxSet,
  NutritionProfile,
  NutritionTargets,
  PostedSteps,
  StepsDay,
} from '@aperture/shared';
import { backoff, CasBusyError } from './casRetry';
import { ConditionFailedError, SK_END } from './DocClient';
import type { DocClient, Item } from './DocClient';
import type { Writes } from './writes';
import { pk, sk } from './keys';
import { entityItem, toEntity } from './mapping';

// Fuel's storage on the single table (keys.ts → fuel#). The rules live in the shared engine; this holds only
// reads and conditional writes, every write through `writes`. A `replace*` is a compare-and-set on updatedAt
// (null = the row must not exist) and answers whether it won.
const won = async (write: () => Promise<void>): Promise<boolean> => {
  try {
    await write();
    return true;
  } catch (err) {
    if (err instanceof ConditionFailedError) return false;
    throw err;
  }
};

// A row under `fuel#d#<day>#`: an entry (`e#<id>`), the meta row (`m`) or the steps row (`s`).
function dayOf(items: Item[], rows: Map<string, FuelDayRows>): void {
  for (const it of items) {
    const m = /^fuel#d#(\d{4}-\d{2}-\d{2})#(e#|m$|s$)/.exec(it.SK);
    if (!m) continue;
    const d = m[1]!;
    const r = rows.get(d) ?? { day: d, entries: [], meta: null, steps: null };
    rows.set(d, r);
    if (m[2] === 'e#') r.entries.push(toEntity<FoodEntry>(it));
    else if (m[2] === 'm') r.meta = toEntity<FoodDay>(it);
    else r.steps = toEntity<StepsDay>(it);
  }
}

// The body rows under the same prefix: the weigh-in (`w`), the check-in (`c`) and activities (`a#<id>`).
function bodyOf(items: Item[], rows: Map<string, BodyRows>): void {
  for (const it of items) {
    const m = /^fuel#d#(\d{4}-\d{2}-\d{2})#(a#|w$|c$)/.exec(it.SK);
    if (!m) continue;
    const d = m[1]!;
    const r = rows.get(d) ?? { day: d, weighIn: null, checkin: null, activities: [] };
    rows.set(d, r);
    if (m[2] === 'a#') r.activities.push(toEntity<Activity>(it));
    else if (m[2] === 'w') r.weighIn = toEntity<WeighIn>(it);
    else r.checkin = toEntity<BodyCheckin>(it);
  }
}

const bodyDay = (day: string, items: Item[]): BodyRows => {
  const rows = new Map<string, BodyRows>();
  bodyOf(items, rows);
  return rows.get(day) ?? { day, weighIn: null, checkin: null, activities: [] };
};
function bodyExportOf(items: Item[]): BodyExport {
  const rows = new Map<string, BodyRows>();
  bodyOf(items, rows);
  const r = [...rows.values()];
  return {
    weighIns: r.flatMap((x) => (x.weighIn ? [x.weighIn] : [])),
    bodyActivities: r.flatMap((x) => x.activities),
    bodyCheckins: r.flatMap((x) => (x.checkin ? [x.checkin] : [])),
  };
}

const STEPS_CAS_ATTEMPTS = 4;

export class DynamoFuelStore implements FuelStore {
  constructor(
    private readonly doc: DocClient,
    private readonly writes: Writes,
    private readonly userId: string,
  ) {}

  private p() {
    return pk(this.userId);
  }

  async dayRows(day: string, consistent?: boolean): Promise<FuelDayRows> {
    const items = await this.doc.query(this.p(), sk.fuelDay(day), { consistent });
    const rows = new Map<string, FuelDayRows>();
    dayOf(items, rows);
    return rows.get(day) ?? { day, entries: [], meta: null, steps: null };
  }
  async rangeRows(from: string, to: string, consistent?: boolean): Promise<FuelDayRows[]> {
    const items = await this.doc.query(this.p(), sk.fuelDaysPrefix(), {
      consistent,
      from: sk.fuelDay(from),
      to: `${sk.fuelDay(to)}${SK_END}`,
    });
    const rows = new Map<string, FuelDayRows>();
    dayOf(items, rows);
    return [...rows.values()].sort((a, b) => a.day.localeCompare(b.day));
  }
  // A day's body rows alone: the body engine's compare-and-set reads.
  async bodyRows(day: string, consistent?: boolean): Promise<BodyRows> {
    return bodyDay(day, await this.doc.query(this.p(), sk.fuelDay(day), { consistent }));
  }
  // The day view's read: one Query of the day, parsed for both.
  async dayWithBody(day: string, consistent?: boolean) {
    const items = await this.doc.query(this.p(), sk.fuelDay(day), { consistent });
    const rows = new Map<string, FuelDayRows>();
    dayOf(items, rows);
    return {
      rows: rows.get(day) ?? { day, entries: [], meta: null, steps: null },
      body: bodyDay(day, items),
    };
  }
  // One bounded Query over the days, keeping the weigh-in rows (tombstones included).
  async weighIns(from: string, to: string, consistent?: boolean): Promise<WeighIn[]> {
    const items = await this.doc.query(this.p(), sk.fuelDaysPrefix(), {
      consistent,
      from: sk.fuelDay(from),
      to: `${sk.fuelDay(to)}${SK_END}`,
    });
    return items
      .filter((it) => /^fuel#d#\d{4}-\d{2}-\d{2}#w$/.test(it.SK))
      .map((it) => toEntity<WeighIn>(it));
  }
  // The body summary's read: one bounded Query over the days, parsed for both (tombstones included).
  async rangeWithBody(
    from: string,
    to: string,
    consistent?: boolean,
  ): Promise<{ rows: FuelDayRows[]; body: BodyRange }> {
    const items = await this.doc.query(this.p(), sk.fuelDaysPrefix(), {
      consistent,
      from: sk.fuelDay(from),
      to: `${sk.fuelDay(to)}${SK_END}`,
    });
    const rows = new Map<string, FuelDayRows>();
    dayOf(items, rows);
    const x = bodyExportOf(items);
    return {
      rows: [...rows.values()].sort((a, b) => a.day.localeCompare(b.day)),
      body: { checkins: x.bodyCheckins, activities: x.bodyActivities, weighIns: x.weighIns },
    };
  }
  replaceCheckin(day: string, next: BodyCheckin, expectedUpdatedAt: number | null) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelCheckin(day), next), expectedUpdatedAt),
    );
  }
  replaceWeighIn(day: string, next: WeighIn, expectedUpdatedAt: number | null) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelWeighIn(day), next), expectedUpdatedAt),
    );
  }
  putActivityIfAbsent(a: Activity) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelActivity(a.day, a.id), a), null),
    );
  }
  replaceActivity(a: Activity, expectedUpdatedAt: number) {
    return won(() =>
      this.writes.putIf(
        entityItem(this.userId, sk.fuelActivity(a.day, a.id), a),
        expectedUpdatedAt,
      ),
    );
  }
  async foods(consistent?: boolean): Promise<Food[]> {
    return (await this.doc.query(this.p(), sk.fuelFoodPrefix(), { consistent })).map((i) =>
      toEntity<Food>(i),
    );
  }
  async targets(consistent?: boolean): Promise<NutritionTargets[]> {
    return (await this.doc.query(this.p(), sk.fuelTargetPrefix(), { consistent })).map((i) =>
      toEntity<NutritionTargets>(i),
    );
  }
  async profile(consistent?: boolean): Promise<NutritionProfile | null> {
    const it = await this.doc.get(this.p(), sk.fuelProfile(), { consistent });
    return it ? toEntity<NutritionProfile>(it) : null;
  }
  // One bounded read over the lookback, never the whole `flux#` history (a Home load makes it).
  async lastFluxDay(onOrBefore: string, earliest: string): Promise<string | null> {
    const items = await this.doc.query(this.p(), sk.fluxAllPrefix(), {
      from: `flux#${earliest}#`,
      to: `flux#${onOrBefore}#${SK_END}`,
    });
    let last: string | null = null;
    for (const it of items) {
      const f = toEntity<FluxSet>(it);
      if (f.deletedAt === null && (last === null || f.day > last)) last = f.day;
    }
    return last;
  }

  // The summary's Flux join: the sets on the days, tombstones included, from one bounded Query.
  async fluxSets(from: string, to: string, consistent?: boolean): Promise<FluxSet[]> {
    const items = await this.doc.query(this.p(), sk.fluxAllPrefix(), {
      consistent,
      from: `flux#${from}#`,
      to: `flux#${to}#${SK_END}`,
    });
    return items.map((it) => toEntity<FluxSet>(it));
  }

  putEntryIfAbsent(e: FoodEntry) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelEntry(e.day, e.id), e), null),
    );
  }
  replaceEntry(e: FoodEntry, expectedUpdatedAt: number) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelEntry(e.day, e.id), e), expectedUpdatedAt),
    );
  }
  replaceMeta(day: string, next: FoodDay, expectedUpdatedAt: number | null) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelMeta(day), next), expectedUpdatedAt),
    );
  }
  // max(stored, posted) under a compare-and-set, so a late or retried post never lowers the day.
  // Only ever up, under a conditional write; a lost race backs off (casRetry's full jitter), re-reads and
  // tries again. Past the last try it's busy: the route answers 409 "nothing was saved" (STEPS_TEXT.busy).
  async raiseSteps(day: string, steps: number, now: number): Promise<PostedSteps> {
    for (let i = 0; i < STEPS_CAS_ATTEMPTS; i++) {
      if (i > 0) await backoff(i - 1);
      const it = await this.doc.get(this.p(), sk.fuelSteps(day), { consistent: true });
      const cur = it ? toEntity<StepsDay>(it) : null;
      if (cur && cur.steps !== null && cur.steps >= steps) return { ...cur, steps: cur.steps };
      const next: PostedSteps = { day, steps, updatedAt: Math.max(now, (cur?.updatedAt ?? 0) + 1) };
      if (
        await won(() =>
          this.writes.putIf(
            entityItem(this.userId, sk.fuelSteps(day), next),
            cur?.updatedAt ?? null,
          ),
        )
      )
        return next;
    }
    throw new CasBusyError('Steps busy — try again');
  }
  async setSteps(day: string, steps: number | null, now: number): Promise<void> {
    await this.writes.put(
      entityItem(this.userId, sk.fuelSteps(day), { day, steps, updatedAt: now }),
    );
  }
  replaceFood(f: Food, expectedUpdatedAt: number | null) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelFood(f.id), f), expectedUpdatedAt),
    );
  }
  putTargetsIfAbsent(t: NutritionTargets) {
    return won(() =>
      this.writes.putIf(entityItem(this.userId, sk.fuelTarget(t.effectiveFrom, t.id), t), null),
    );
  }
  replaceTargets(t: NutritionTargets, expectedUpdatedAt: number) {
    return won(() =>
      this.writes.putIf(
        entityItem(this.userId, sk.fuelTarget(t.effectiveFrom, t.id), t),
        expectedUpdatedAt,
      ),
    );
  }
  async putProfile(p: NutritionProfile): Promise<void> {
    await this.writes.put(entityItem(this.userId, sk.fuelProfile(), p));
  }
  // One Query of the day collection for both halves of the export.
  async all(): Promise<FoodExport & BodyExport> {
    const [days, foods, targets, profile] = await Promise.all([
      this.doc.query(this.p(), sk.fuelDaysPrefix()),
      this.foods(),
      this.targets(),
      this.profile(),
    ]);
    const rows = new Map<string, FuelDayRows>();
    dayOf(days, rows);
    const r = [...rows.values()];
    return {
      ...bodyExportOf(days),
      foods,
      foodEntries: r.flatMap((x) => x.entries),
      foodDays: r.flatMap((x) => (x.meta ? [x.meta] : [])),
      stepsDays: r.flatMap((x) => (x.steps ? [x.steps] : [])),
      nutritionTargets: targets,
      nutritionProfile: profile,
    };
  }
}
