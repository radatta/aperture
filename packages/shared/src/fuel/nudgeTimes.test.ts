import { describe, expect, it } from 'vitest';
import { userDueEpoch } from '../dates';
import { fuelLogSince, fuelTimeArms, fuelTimeError, fuelTimesOf, userClockOf } from './nudgeTimes';

const DAY = '2026-11-04';
const NEXT = '2026-11-05';
const AT = (hhmm: string, day = DAY) => userDueEpoch(day, hhmm);
const since = (day: string, time: string, dayStart = 4) =>
  userClockOf(fuelLogSince(day, time, dayStart, userDueEpoch));

describe('Fuel nudge times', () => {
  it('default to 7pm, 8:30pm and 8am; a stored one wins, a broken one reads as the default', () => {
    const was = { fuelLog: '19:00', fuelProtein: '20:30', fuelWeighIn: '08:00' };
    expect(fuelTimesOf({})).toEqual(was);
    expect(fuelTimesOf({ nudgeFuelLogTime: '00:00', nudgeFuelWeighInTime: '7am' })).toEqual({
      ...was,
      fuelLog: '00:00',
    });
  });

  it('a patch takes only 24-hour clock times, and is named when it doesn’t', () => {
    expect(fuelTimeError({})).toBeNull();
    expect(fuelTimeError({ nudgeFuelLogTime: '18:15', nudgeFuelProteinTime: '23:59' })).toBeNull();
    for (const bad of ['25:00', '7pm', '7:00', '', 19, null])
      expect(fuelTimeError({ nudgeFuelWeighInTime: bad }), String(bad)).toBe(
        'Weigh in time must be a 24-hour clock time like 19:00',
      );
  });

  it('"nothing since" is 5 real hours before the time, and never before the day start', () => {
    expect(since(DAY, '19:00')).toBe('14:00');
    expect(since(DAY, '08:00')).toBe('04:00');
    expect(since(DAY, '06:30', 0)).toBe('01:30');
    // Spring forward (2am → 3am) and fall back (2am → 1am): real hours, so the clock reads an hour off.
    expect(since('2026-03-08', '06:00', 0)).toBe('00:00');
    expect(since('2026-11-01', '05:30', 0)).toBe('01:30');
    expect(since('2026-03-08', '19:00')).toBe('14:00');
  });

  it('moved before today’s old time: armed from now; after it, or within 2 minutes: from tomorrow', () => {
    const move = (now: number, to = '21:00') =>
      fuelTimeArms({}, { nudgeFuelProteinTime: to }, now, userDueEpoch);
    expect(move(AT('12:00'))).toEqual({ nudgeFuelProtein: AT('12:00') });
    expect(move(AT('20:27'))).toEqual({ nudgeFuelProtein: AT('20:27') });
    for (const t of ['20:28', '20:30', '20:45'])
      expect(move(AT(t)), t).toEqual({ nudgeFuelProtein: AT('00:00', NEXT) });
    // The time it already has, stored or by default, moves nothing.
    expect(move(AT('12:00'), '20:30')).toEqual({});
  });
});
