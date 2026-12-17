// The in-memory FuelStore: the stub's storage (its tables persist with the rest of the stub's store) and the
// engine's unit tests. Reads hand back copies, as the Lambda's JSON does, so nothing outside edits a row.
import type { FluxSet } from '../types';
import type { FoodExport, FuelDayRows, FuelStore } from './engine';
import { emptyBodyTables, MemoryBodyStore } from './bodyMemoryStore';
import type { BodyTables } from './bodyMemoryStore';
import type { Activity, BodyCheckin, BodyExport, WeighIn } from './bodyTypes';
import type {
  Food,
  FoodDay,
  FoodEntry,
  NutritionProfile,
  NutritionTargets,
  PostedSteps,
  StepsDay,
} from './types';

export interface FuelTables extends BodyTables {
  foods: Food[];
  foodEntries: FoodEntry[];
  foodDays: FoodDay[];
  stepsDays: StepsDay[];
  nutritionTargets: NutritionTargets[];
  nutritionProfile: NutritionProfile | null;
}

export const emptyFuelTables = (): FuelTables => ({
  foods: [],
  foodEntries: [],
  foodDays: [],
  stepsDays: [],
  nutritionTargets: [],
  nutritionProfile: null,
  ...emptyBodyTables(),
});

const copy = <T>(x: T): T => structuredClone(x);

export class MemoryFuelStore implements FuelStore {
  // The body rows live in the same tables; their store (bodyMemoryStore.ts) does the work.
  private readonly body: MemoryBodyStore;
  constructor(
    private readonly t: () => FuelTables,
    private readonly commit: () => void = () => {},
    private readonly fluxSetsOf: () => FluxSet[] = () => [],
  ) {
    this.body = new MemoryBodyStore(t, commit);
  }

  bodyRows(day: string) {
    return this.body.bodyRows(day);
  }
  async fluxSets(from: string, to: string) {
    return copy(this.fluxSetsOf().filter((f) => f.day >= from && f.day <= to));
  }
  weighIns(from: string, to: string) {
    return this.body.weighIns(from, to);
  }
  replaceCheckin(day: string, next: BodyCheckin, expectedUpdatedAt: number | null) {
    return this.body.replaceCheckin(day, next, expectedUpdatedAt);
  }
  replaceWeighIn(day: string, next: WeighIn, expectedUpdatedAt: number | null) {
    return this.body.replaceWeighIn(day, next, expectedUpdatedAt);
  }
  putActivityIfAbsent(a: Activity) {
    return this.body.putActivityIfAbsent(a);
  }
  replaceActivity(a: Activity, expectedUpdatedAt: number) {
    return this.body.replaceActivity(a, expectedUpdatedAt);
  }

  private rows(day: string): FuelDayRows {
    const t = this.t();
    return {
      day,
      entries: copy(t.foodEntries.filter((e) => e.day === day)),
      meta: copy(t.foodDays.find((d) => d.day === day) ?? null),
      steps: copy(t.stepsDays.find((d) => d.day === day) ?? null),
    };
  }
  async dayRows(day: string) {
    return this.rows(day);
  }
  async dayWithBody(day: string) {
    return { rows: this.rows(day), body: await this.body.bodyRows(day) };
  }
  async rangeWithBody(from: string, to: string) {
    return { rows: await this.rangeRows(from, to), body: await this.body.bodyRange(from, to) };
  }
  async rangeRows(from: string, to: string) {
    const t = this.t();
    const days = new Set(
      [...t.foodEntries, ...t.foodDays, ...t.stepsDays]
        .map((r) => r.day)
        .filter((d) => d >= from && d <= to),
    );
    return [...days].sort().map((d) => this.rows(d));
  }
  async foods() {
    return copy(this.t().foods);
  }
  async targets() {
    return copy(this.t().nutritionTargets);
  }
  async profile() {
    return copy(this.t().nutritionProfile);
  }
  async lastFluxDay(onOrBefore: string, earliest: string) {
    const days = this.fluxSetsOf()
      .filter((f) => f.deletedAt == null && f.day <= onOrBefore && f.day >= earliest)
      .map((f) => f.day)
      .sort();
    return days.at(-1) ?? null;
  }

  async putEntryIfAbsent(e: FoodEntry) {
    const t = this.t();
    if (t.foodEntries.some((x) => x.day === e.day && x.id === e.id)) return false;
    t.foodEntries.push(copy(e));
    this.commit();
    return true;
  }
  async replaceEntry(e: FoodEntry, expectedUpdatedAt: number) {
    const t = this.t();
    const i = t.foodEntries.findIndex((x) => x.day === e.day && x.id === e.id);
    if (i === -1 || t.foodEntries[i]!.updatedAt !== expectedUpdatedAt) return false;
    t.foodEntries[i] = copy(e);
    this.commit();
    return true;
  }
  async replaceMeta(day: string, next: FoodDay, expectedUpdatedAt: number | null) {
    const t = this.t();
    const i = t.foodDays.findIndex((d) => d.day === day);
    if ((i === -1 ? null : t.foodDays[i]!.updatedAt) !== expectedUpdatedAt) return false;
    if (i !== -1) t.foodDays.splice(i, 1);
    t.foodDays.push(copy(next));
    this.commit();
    return true;
  }
  async raiseSteps(day: string, steps: number, now: number): Promise<PostedSteps> {
    const t = this.t();
    const cur = t.stepsDays.find((d) => d.day === day);
    if (cur && cur.steps !== null && cur.steps >= steps) return { ...copy(cur), steps: cur.steps };
    const next: PostedSteps = { day, steps, updatedAt: Math.max(now, (cur?.updatedAt ?? 0) + 1) };
    t.stepsDays = [...t.stepsDays.filter((d) => d.day !== day), next];
    this.commit();
    return copy(next);
  }
  async setSteps(day: string, steps: number | null, now: number) {
    const t = this.t();
    t.stepsDays = [...t.stepsDays.filter((d) => d.day !== day), { day, steps, updatedAt: now }];
    this.commit();
  }
  async replaceFood(f: Food, expectedUpdatedAt: number | null) {
    const t = this.t();
    const i = t.foods.findIndex((x) => x.id === f.id);
    if ((i === -1 ? null : t.foods[i]!.updatedAt) !== expectedUpdatedAt) return false;
    if (i === -1) t.foods.push(copy(f));
    else t.foods[i] = copy(f);
    this.commit();
    return true;
  }
  async putTargetsIfAbsent(v: NutritionTargets) {
    const t = this.t();
    if (t.nutritionTargets.some((x) => x.id === v.id)) return false;
    t.nutritionTargets.push(copy(v));
    this.commit();
    return true;
  }
  async replaceTargets(v: NutritionTargets, expectedUpdatedAt: number) {
    const t = this.t();
    const i = t.nutritionTargets.findIndex((x) => x.id === v.id);
    if (i === -1 || t.nutritionTargets[i]!.updatedAt !== expectedUpdatedAt) return false;
    t.nutritionTargets[i] = copy(v);
    this.commit();
    return true;
  }
  async putProfile(p: NutritionProfile) {
    this.t().nutritionProfile = copy(p);
    this.commit();
  }
  async all(): Promise<FoodExport & BodyExport> {
    const t = this.t();
    return copy({
      ...(await this.body.bodyAll()),
      foods: t.foods,
      foodEntries: t.foodEntries,
      foodDays: t.foodDays,
      stepsDays: t.stepsDays,
      nutritionTargets: t.nutritionTargets,
      nutritionProfile: t.nutritionProfile,
    });
  }
}
