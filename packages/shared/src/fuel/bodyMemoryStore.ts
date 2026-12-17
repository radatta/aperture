// The in-memory BodyStore: the stub's body tables (they persist with the rest of the stub's store) and the
// engine's unit tests. Reads hand back copies, as the Lambda's JSON does.
import type { BodyRows, BodyStore } from './bodyEngine';
import type { Activity, BodyCheckin, BodyExport, WeighIn } from './bodyTypes';

export interface BodyTables {
  weighIns: WeighIn[];
  bodyActivities: Activity[];
  bodyCheckins: BodyCheckin[];
}

export const emptyBodyTables = (): BodyTables => ({
  weighIns: [],
  bodyActivities: [],
  bodyCheckins: [],
});

const copy = <T>(x: T): T => structuredClone(x);

export class MemoryBodyStore implements BodyStore {
  constructor(
    private readonly t: () => BodyTables,
    private readonly commit: () => void = () => {},
  ) {}

  rows(day: string): BodyRows {
    const t = this.t();
    return {
      day,
      weighIn: copy(t.weighIns.find((w) => w.day === day) ?? null),
      checkin: copy(t.bodyCheckins.find((c) => c.day === day) ?? null),
      activities: copy(t.bodyActivities.filter((a) => a.day === day)),
    };
  }
  async bodyRows(day: string) {
    return this.rows(day);
  }
  async weighIns(from: string, to: string) {
    return copy(
      this.t()
        .weighIns.filter((w) => w.day >= from && w.day <= to)
        .sort((a, b) => a.day.localeCompare(b.day)),
    );
  }
  async bodyRange(from: string, to: string) {
    const t = this.t();
    const on = (r: { day: string }) => r.day >= from && r.day <= to;
    return copy({
      checkins: t.bodyCheckins.filter(on),
      activities: t.bodyActivities.filter(on),
      weighIns: t.weighIns.filter(on),
    });
  }
  async replaceCheckin(day: string, next: BodyCheckin, expectedUpdatedAt: number | null) {
    const t = this.t();
    const i = t.bodyCheckins.findIndex((c) => c.day === day);
    if ((i === -1 ? null : t.bodyCheckins[i]!.updatedAt) !== expectedUpdatedAt) return false;
    if (i === -1) t.bodyCheckins.push(copy(next));
    else t.bodyCheckins[i] = copy(next);
    this.commit();
    return true;
  }
  async replaceWeighIn(day: string, next: WeighIn, expectedUpdatedAt: number | null) {
    const t = this.t();
    const i = t.weighIns.findIndex((w) => w.day === day);
    if ((i === -1 ? null : t.weighIns[i]!.updatedAt) !== expectedUpdatedAt) return false;
    if (i === -1) t.weighIns.push(copy(next));
    else t.weighIns[i] = copy(next);
    this.commit();
    return true;
  }
  async putActivityIfAbsent(a: Activity) {
    const t = this.t();
    if (t.bodyActivities.some((x) => x.day === a.day && x.id === a.id)) return false;
    t.bodyActivities.push(copy(a));
    this.commit();
    return true;
  }
  async replaceActivity(a: Activity, expectedUpdatedAt: number) {
    const t = this.t();
    const i = t.bodyActivities.findIndex((x) => x.day === a.day && x.id === a.id);
    if (i === -1 || t.bodyActivities[i]!.updatedAt !== expectedUpdatedAt) return false;
    t.bodyActivities[i] = copy(a);
    this.commit();
    return true;
  }
  async bodyAll(): Promise<BodyExport> {
    const t = this.t();
    return copy({
      weighIns: t.weighIns,
      bodyActivities: t.bodyActivities,
      bodyCheckins: t.bodyCheckins,
    });
  }
}
