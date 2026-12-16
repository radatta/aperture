import { describe, expect, it } from 'vitest';
import { userDueEpoch } from '@aperture/shared';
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
    sweep: async (from: string, to: string) => {
      const out: string[] = [];
      for (let t = AT(from); t <= AT(to); t += MIN) {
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
    fuelReads: () => doc.queries.filter((q) => q.prefix.startsWith('fuel#')).length,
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
