import { describe, expect, it } from 'vitest';
import { userDueEpoch } from './dates';
import {
  fluxSessions,
  HABIT_DAILY_CAP,
  HABIT_DROP_MS,
  habitCopy,
  habitDue,
  habitGapMs,
  habitLate,
  holdUntil,
} from './habitNudges';
import type { HabitFacts } from './habitNudges';
import {
  NUDGE_END_GRACE_MS,
  NUDGE_HOLD_MAX_MIN,
  NUDGE_SETTINGS_DEFAULTS,
  nudgeWindow,
} from './nudges';

const AT = (day: string, hhmm: string) => userDueEpoch(day, hhmm);
const DAY = '2026-11-04';
const H = 3600_000;
const MIN = 60_000;
const S = NUDGE_SETTINGS_DEFAULTS;
const WIN = nudgeWindow(DAY, S, userDueEpoch, 4);
const facts = (over: Partial<HabitFacts> = {}): HabitFacts => ({
  activityAt: null,
  doneToday: 0,
  sentToday: 0,
  floor: 0,
  ...over,
});

describe('habitDue', () => {
  it('Log: a gap after the latest of the window start, the activity and the floor', () => {
    expect(habitDue('habitJournal', S, WIN, facts())).toBe(AT(DAY, '11:00'));
    expect(habitDue('habitJournal', S, WIN, facts({ activityAt: AT(DAY, '10:15') }))).toBe(
      AT(DAY, '13:15'),
    );
    expect(habitDue('habitJournal', S, WIN, facts({ floor: AT(DAY, '12:00') }))).toBe(
      AT(DAY, '15:00'),
    );
    // Yesterday's entry is before the window: the window start wins.
    expect(habitDue('habitJournal', S, WIN, facts({ activityAt: AT(DAY, '00:20') }))).toBe(
      AT(DAY, '11:00'),
    );
  });

  it('none when the due time reaches the window end; one a minute before still fires', () => {
    expect(habitDue('habitJournal', S, WIN, facts({ activityAt: AT(DAY, '18:00') }))).toBeNull();
    expect(habitDue('habitJournal', S, WIN, facts({ activityAt: AT(DAY, '17:59') }))).toBe(
      AT(DAY, '20:59'),
    );
  });

  it('stops at the daily cap', () => {
    const s = { ...S, nudgeJournalGapHours: 1 };
    expect(habitDue('habitJournal', s, WIN, facts({ sentToday: HABIT_DAILY_CAP - 1 }))).not.toBe(
      null,
    );
    expect(habitDue('habitJournal', s, WIN, facts({ sentToday: HABIT_DAILY_CAP }))).toBeNull();
  });

  it('Flux: the window split around its target, and never past the target in sends or sessions', () => {
    expect(habitGapMs('habitFlux', S, WIN)).toBe(Math.floor((13 * H) / 3));
    expect(habitDue('habitFlux', S, WIN, facts())).toBe(AT(DAY, '12:20'));
    expect(habitDue('habitFlux', S, WIN, facts({ floor: AT(DAY, '12:20') }))).toBe(
      AT(DAY, '16:40'),
    );
    expect(habitDue('habitFlux', S, WIN, facts({ sentToday: 2 }))).toBeNull();
    expect(habitDue('habitFlux', S, WIN, facts({ doneToday: 2 }))).toBeNull();
    expect(habitDue('habitFlux', S, WIN, facts({ doneToday: 1, sentToday: 1 }))).not.toBeNull();
  });
});

describe('holdUntil', () => {
  const D = AT(DAY, '14:00');
  const ev = (from: string, to: string) => ({ startMs: AT(DAY, from), endMs: AT(DAY, to) });

  it('goes at once when no event covers the due time', () => {
    expect(holdUntil(D, [], WIN.end)).toBe(D);
    expect(holdUntil(D, [ev('13:00', '14:00')], WIN.end)).toBe(D); // ended exactly then
  });

  it('waits for the covering events’ latest end, at most 45 min', () => {
    expect(holdUntil(D, [ev('13:30', '14:20')], WIN.end)).toBe(AT(DAY, '14:20'));
    expect(holdUntil(D, [ev('13:30', '14:20'), ev('13:00', '14:30')], WIN.end)).toBe(
      AT(DAY, '14:30'),
    );
    expect(holdUntil(D, [ev('13:00', '17:00')], WIN.end)).toBe(D + NUDGE_HOLD_MAX_MIN * MIN);
  });

  it('an event starting after the due time never extends it; the window end clamps it', () => {
    expect(holdUntil(D, [ev('13:30', '14:20'), ev('14:10', '15:00')], WIN.end)).toBe(
      AT(DAY, '14:20'),
    );
    expect(holdUntil(D, [ev('14:05', '15:00')], WIN.end)).toBe(D);
    const late = AT(DAY, '20:40');
    expect(holdUntil(late, [{ startMs: late, endMs: late + H }], WIN.end)).toBe(WIN.end);
  });
});

describe('habitLate', () => {
  const D = AT(DAY, '14:00');
  it('drops past 75 min, or 2 min past the window end', () => {
    expect(habitLate(D, D + HABIT_DROP_MS, WIN.end)).toBe(false);
    expect(habitLate(D, D + HABIT_DROP_MS + 1, WIN.end)).toBe(true);
    const near = WIN.end - MIN;
    expect(habitLate(near, WIN.end + NUDGE_END_GRACE_MS, WIN.end)).toBe(false);
    expect(habitLate(near, WIN.end + NUDGE_END_GRACE_MS + 1, WIN.end)).toBe(true);
  });
});

describe('fluxSessions', () => {
  it('counts sets within 30 min of each other as one session, in any order', () => {
    expect(fluxSessions([])).toBe(0);
    const t = AT(DAY, '09:00');
    expect(fluxSessions([t + 20 * MIN, t, t + 45 * MIN])).toBe(1);
    expect(fluxSessions([t, t + 31 * MIN])).toBe(2);
    expect(fluxSessions([t, t + 5 * H, t + 5 * H + MIN])).toBe(2);
  });
});

describe('habitCopy', () => {
  const now = AT(DAY, '15:00');
  it('says counts and facts', () => {
    expect(habitCopy('habitJournal', { now, lastAt: now - 3 * H, today: 1, target: 2 })).toEqual({
      title: 'Log',
      body: 'Last log 3h ago · 1 entry today',
    });
    expect(habitCopy('habitJournal', { now, lastAt: now - 20 * MIN, today: 2, target: 2 })).toEqual(
      { title: 'Log', body: 'Last log 20 min ago · 2 entries today' },
    );
    expect(habitCopy('habitJournal', { now, lastAt: null, today: 0, target: 2 }).body).toBe(
      '0 entries today',
    );
    expect(habitCopy('habitFlux', { now, lastAt: null, today: 1, target: 2 })).toEqual({
      title: 'Flux',
      body: '1 of 2 today',
    });
  });

  it('never reproaches, across hours and counts', () => {
    for (const kind of ['habitJournal', 'habitFlux'] as const)
      for (const hours of [0, 1, 3, 9, 30])
        for (const today of [0, 1, 5]) {
          const c = habitCopy(kind, { now, lastAt: now - hours * H, today, target: 2 });
          expect(`${c.title} ${c.body}`).not.toMatch(/miss|haven|forg|should|behind|only/i);
        }
  });
});
