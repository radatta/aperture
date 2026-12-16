import { describe, expect, it } from 'vitest';
import { chainWindow } from './habit-nudges-fire';

// 2026-12-16 in LA (UTC−8).
const la = (hhmm: string, day = '2026-12-16') => new Date(`${day}T${hhmm}:00-08:00`);

describe('chainWindow', () => {
  it('runs from this LA hour for up to 3 h, whole hours, ending by midnight', () => {
    expect(chainWindow(la('13:40'), 4)).toEqual({ start: 13, end: 16 });
    expect(chainWindow(la('21:59'), 4)).toEqual({ start: 21, end: 24 });
    expect(chainWindow(la('22:47'), 4)).toEqual({ start: 22, end: 24 });
    expect(chainWindow(la('04:00'), 4)).toEqual({ start: 4, end: 7 });
  });

  it('22:50 LA or an hour before the day start is refused with the hours it can run, never a wait', () => {
    for (const t of ['22:48', '22:50', '23:30', '00:10', '03:59'])
      expect(chainWindow(la(t), 4), t).toEqual({
        refused: `the chain needs 73 min of one day's nudge hours: start it between 04:00 and 22:47 LA (now ${t})`,
      });
  });
});
