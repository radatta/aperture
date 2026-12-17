import { describe, expect, it } from 'vitest';
import { addDays, userDueEpoch } from '@aperture/shared';
import type { PushSub, Settings } from '@aperture/shared';
import { BackendClient } from '../backend';
import { InMemoryDoc } from '../ddb/DocClient';
import { PushRegistry } from '../ddb/pushRegistry';
import { Repo } from '../ddb/repo';
import { liveWrites } from '../ddb/writes';
import { runPushTick } from './dispatch';
import { InMemoryPush } from './gateway';

// What every nudge but the rituals shares (nudges.ts): the hours, the settings, the toggles. Each test drives the
// real tick with every source in it, a target set and nothing logged, so both families have something to say.
const U = 'u1';
const DAY = '2026-11-04';
const AT = (hhmm: string, day = DAY) => userDueEpoch(day, hhmm);
const MIN = 60_000;

async function world(settings: Partial<Settings> = {}) {
  const doc = new InMemoryDoc();
  const writes = liveWrites(doc);
  const repo = new Repo(doc, writes, U);
  const push = new InMemoryPush();
  const logs: string[] = [];
  let clock = AT('07:00');
  const api = new BackendClient(repo, { userId: U, now: () => clock });
  const w = {
    doc,
    repo,
    api,
    at: (ms: number) => void (clock = ms),
    tick: async (ms: number) => {
      clock = ms;
      await runPushTick({
        doc,
        writes,
        push,
        now: () => clock,
        appUrl: 'https://app.example',
        log: (l) => logs.push(l),
      });
    },
    // Every minute of [from, to]: the tags that went, each with its LA clock.
    sweep: async (from: string, to: string, day = DAY) => {
      const out: string[] = [];
      for (let t = AT(from, day); t <= AT(to, day); t += MIN) {
        const had = push.sends.length;
        await w.tick(t);
        const hhmm = new Date(t).toLocaleTimeString('en-GB', {
          timeZone: 'America/Los_Angeles',
          hour: '2-digit',
          minute: '2-digit',
        });
        for (const s of push.sends.slice(had))
          out.push(`${hhmm} ${(s.payload as { notification: { tag: string } }).notification.tag}`);
      }
      return out;
    },
    errors: () =>
      logs
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === 'nudge_error'),
    notes: () =>
      push.sends.map((s) => (s.payload as { notification: Record<string, string> }).notification),
    // The weigh-in walk is the one read of fuel#day from 14 days back.
    failWeighIns: () => {
      const real = doc.query.bind(doc);
      doc.query = (pk, prefix, opts) =>
        opts?.from?.includes(addDays(DAY, -13))
          ? Promise.reject(new Error('throttled'))
          : real(pk, prefix, opts);
    },
    fuelReads: () =>
      doc.queries.filter((q) => q.prefix.startsWith('fuel#')).length +
      doc.gets.filter((g) => g.key.includes(' fuel#')).length,
  };
  await repo.putPushSub({
    id: 'S1',
    userId: U,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    endpoint: 'https://web.push.apple.com/secret-S1',
    p256dh:
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    label: 'iPhone',
    lastOkAt: null,
    lastError: null,
    lastErrorAt: null,
  } as PushSub);
  await new PushRegistry(doc, writes).addUser(U, 0);
  await repo.putSettings({ dayStartHour: 4, ...settings } as Settings);
  await api.setNutritionTargets({
    effectiveFrom: '2026-01-01',
    cal: 2000,
    proteinG: 120,
    fatG: 60,
    carbsG: 220,
  });
  await api.logFood({
    day: DAY,
    items: [
      { name: 'Fixture meal', cal: 300, proteinG: 10, fatG: 9, carbsG: 30, eatenAt: AT('07:00') },
    ],
  });
  await w.tick(AT('07:00')); // first sight
  return w;
}
const RITUALS_OFF = { nudgeMorning: false, nudgeNight: false };

describe('the nudge hours bind Fuel, Log and Flux alike', () => {
  it('at the default hours the earliest Log or Flux nudge is 09:00 or later, and one does go', async () => {
    // The shortest gap there is, at the default hours.
    const w = await world({ ...RITUALS_OFF, nudgeJournalGapHours: 1 });
    const went = await w.sweep('07:01', '12:30');
    expect(went[0]).toBe('09:00 habitJournal');
    expect(went).toContain('12:20 habitFlux');
  });

  it('at the default hours both Fuel nudges go at their times', async () => {
    const w = await world({ ...RITUALS_OFF, nudgeJournal: false, nudgeFlux: false });
    expect(await w.sweep('18:55', '20:40')).toEqual(['19:00 fuelLog', '20:30 fuelProtein']);
  });

  it('outside the nudge hours nothing goes: Fuel is decided quiet, Log and Flux stay silent; a task reminder and a ritual still go', async () => {
    const w = await world({ nudgeStartHour: 17, nudgeEndHour: 18 });
    const t = await w.api.createTask({ title: 'Synthetic', dueDay: DAY, dueTime: '19:00' });
    expect(await w.sweep('18:55', '21:35')).toEqual([`19:00 ${t.id}`, '21:30 ritualNight']);
    const keys = (await w.repo.listPushSent()).map((r) => r.key);
    expect(keys.filter((k) => /^(fuel|habit)-/.test(k)).sort()).toEqual([
      'fuel-log', // decided, with nothing sent
      'fuel-protein',
    ]);
  });

  it('a Fuel time outside the nudge hours is decided quiet once: no Fuel read, no send, and widening the hours later changes nothing', async () => {
    const w = await world({
      ...RITUALS_OFF,
      nudgeJournal: false,
      nudgeFlux: false,
      nudgeEndHour: 19, // 7pm itself is outside
    });
    const before = w.fuelReads();
    expect(await w.sweep('18:59', '19:02')).toEqual([]);
    expect(w.fuelReads()).toBe(before);
    await w.api.updateSettings({ nudgeEndHour: 21 });
    expect(await w.sweep('19:03', '20:29')).toEqual([]);
    // The wider hours count from the next time on.
    expect(await w.sweep('20:30', '20:31')).toEqual(['20:30 fuelProtein']);
  });

  it('hours widened after a Fuel time passed outside them, before any tick decided it: it stays unsent', async () => {
    const w = await world({
      ...RITUALS_OFF,
      nudgeJournal: false,
      nudgeFlux: false,
      nudgeEndHour: 19,
    });
    await w.tick(AT('18:59'));
    w.at(AT('19:00') + 20_000);
    await w.api.updateSettings({ nudgeEndHour: 21 });
    await w.tick(AT('19:00') + 50_000);
    expect(await w.sweep('19:01', '20:31')).toEqual(['20:30 fuelProtein']);
    expect((await w.repo.listPushSent()).map((r) => r.key)).toEqual(['fuel-protein']);
  });

  it('a stored window both writers would refuse fires no nudge and logs nudge_error', async () => {
    const w = await world({ ...RITUALS_OFF, nudgeStartHour: 21, nudgeEndHour: 8 });
    for (const t of ['11:00', '19:00', '20:30', '23:00']) await w.tick(AT(t));
    expect(await w.repo.listPushSent()).toEqual([]);
    expect(w.errors()[0]).toEqual({ event: 'nudge_error', family: 'settings', error: 'invalid' });
  });

  it('switched off: nothing is read; switched on after a Fuel time: that time stays quiet', async () => {
    const off = {
      ...RITUALS_OFF,
      nudgeFuelLog: false,
      nudgeFuelProtein: false,
      nudgeJournal: false,
      nudgeFlux: false,
    };
    const w = await world(off);
    w.doc.queries.length = 0;
    expect(await w.sweep('18:59', '19:02')).toEqual([]);
    expect(w.doc.queries.filter((q) => /^(log|flux|fuel)#/.test(q.prefix))).toEqual([]);
    await w.api.updateSettings({ nudgeFuelLog: true, nudgeFuelProtein: true });
    expect(await w.sweep('19:03', '20:31')).toEqual(['20:30 fuelProtein']);
  });
});

// Fuel's three nudges through the real tick, each on its own reason. Invented foods and amounts.
describe('Fuel: food left, weigh in, and the times', () => {
  const FUEL_ONLY = { ...RITUALS_OFF, nudgeJournal: false, nudgeFlux: false };
  const usual = (name: string, cal: number, proteinG: number, usualOrder: number) => ({
    name,
    basis: 'per_serving' as const,
    cal,
    proteinG,
    fatG: 5,
    carbsG: 50,
    allergens: [],
    isUsual: true,
    usualOrder,
    defaultAmount: 1,
  });
  const floor = (w: Awaited<ReturnType<typeof world>>) =>
    w.api.setNutritionTargets({ effectiveFrom: DAY, calFloor: 1500 });

  it('short on calories and protein: one notification with both gaps and the usuals that cover them, opening Fuel', async () => {
    const w = await world({ ...FUEL_ONLY, nudgeFuelLog: false });
    await floor(w);
    await w.api.upsertFood(usual('Sample rice bowl', 700, 40, 1));
    await w.api.upsertFood(usual('Sample shake', 500, 70, 2));
    expect(await w.sweep('20:25', '20:35')).toEqual(['20:30 fuelProtein']);
    expect(w.notes()[0]).toMatchObject({
      title: 'Fuel',
      body: '1,200 cal to your minimum, 110 g protein to go: Sample rice bowl + Sample shake would cover it',
      navigate: 'https://app.example/fuel',
    });
  });

  it('it goes whatever Log food did, with nothing logged all day too, and both at one time are two notifications', async () => {
    const w = await world(FUEL_ONLY);
    const next = addDays(DAY, 1);
    await w.sweep('18:59', '19:01', next);
    expect(await w.sweep('20:29', '20:31', next)).toEqual(['20:30 fuelProtein']);
    expect(w.notes().map((n) => n.body)).toEqual([
      'Nothing logged today',
      'Nothing logged today. 120 g protein to go today',
    ]);

    const same = await world({ ...FUEL_ONLY, nudgeFuelProteinTime: '19:00' });
    expect((await same.sweep('18:59', '19:02')).sort()).toEqual([
      '19:00 fuelLog',
      '19:00 fuelProtein',
    ]);
  });

  it('the user’s times: each goes at its own, and Log food looks back 5 hours from it', async () => {
    const w = await world({
      ...FUEL_ONLY,
      nudgeFuelLogTime: '12:30',
      nudgeFuelProteinTime: '18:10',
    });
    // Food at 7am is before 7:30, so it doesn't count.
    expect(await w.sweep('12:25', '12:35')).toEqual(['12:30 fuelLog']);
    expect(w.notes()[0]!.body).toBe('Nothing logged since 7:30am');
    expect(await w.sweep('18:05', '20:35')).toEqual(['18:10 fuelProtein']);

    const recent = await world({ ...FUEL_ONLY, nudgeFuelLogTime: '11:30' }); // since 6:30am
    expect(await recent.sweep('11:25', '11:35')).toEqual([]);
  });

  it('weigh in: every morning from day 3 until the next one, opening the Body page, with no weight in it', async () => {
    const w = await world(FUEL_ONLY);
    await w.api.setWeighIn(DAY, { kg: 70 });
    const morning = (n: number) => w.sweep('07:58', '08:02', addDays(DAY, n));
    expect([await morning(1), await morning(2)]).toEqual([[], []]);
    for (const n of [3, 4, 14, 60, 105, 106, 107, 400, 730])
      expect(await morning(n)).toEqual(['08:00 fuelWeighIn']);
    expect(w.notes().map((n) => n.body)).toEqual(
      [3, 4, 14, 60, 105, 106, 107, 400, 730].map((n) => `No weigh-in for ${n} days`),
    );
    expect(w.notes()[0]).toMatchObject({
      title: 'Weigh in',
      navigate: 'https://app.example/fuel/body',
    });
    expect(await morning(731)).toEqual([]); // the known limit: over two years back reads as never weighed in
    w.at(AT('09:00', addDays(DAY, 731)));
    await w.api.setWeighIn(addDays(DAY, 731), { kg: 70 });
    expect(await morning(732)).toEqual([]);
    expect(await morning(734)).toEqual(['08:00 fuelWeighIn']);
  });

  it('a failing weigh-in read costs that nudge alone: Food left at the same minute still goes', async () => {
    const w = await world({ ...FUEL_ONLY, nudgeFuelLog: false, nudgeFuelWeighInTime: '20:30' });
    w.failWeighIns();
    expect(await w.sweep('20:29', '20:31')).toEqual(['20:30 fuelProtein']);
    expect(w.errors()[0]).toEqual({ event: 'nudge_error', family: 'fuel', error: 'Error' });
  });

  it('weigh in: never weighed, only a deleted weigh-in, or switched off: quiet', async () => {
    const later = addDays(DAY, 5);
    const never = await world(FUEL_ONLY);
    expect(await never.sweep('07:58', '08:02', later)).toEqual([]);
    const cleared = await world(FUEL_ONLY);
    await cleared.api.setWeighIn(DAY, { kg: 70 });
    await cleared.api.setWeighIn(DAY, null);
    expect(await cleared.sweep('07:58', '08:02', later)).toEqual([]);
    const off = await world({ ...FUEL_ONLY, nudgeFuelWeighIn: false });
    await off.api.setWeighIn(DAY, { kg: 70 });
    const before = off.fuelReads();
    expect(await off.sweep('07:58', '08:02', later)).toEqual([]);
    expect(off.fuelReads()).toBe(before);
  });

  it('reads: the day alone when nothing is short, foods and profile only when it is; one for a recent weigh-in; none once decided', async () => {
    const w = await world({ ...FUEL_ONLY, nudgeFuelLog: false });
    const count = async (hhmm: string, day = DAY) => {
      const before = w.fuelReads();
      await w.tick(AT(hhmm, day));
      return w.fuelReads() - before;
    };
    const short = await count('20:30');
    expect(await count('20:31')).toBe(0);
    const next = addDays(DAY, 1);
    await w.api.logFood({
      day: next,
      items: [{ name: 'Fixture feast', cal: 2000, proteinG: 120, fatG: 50, carbsG: 200 }],
    });
    const enough = await count('20:30', next);
    expect(short - enough).toBe(2); // the foods, and the profile's own row
    await w.api.setWeighIn(next, { kg: 70 });
    expect(await count('08:00', addDays(next, 1))).toBe(1);
  });
});
