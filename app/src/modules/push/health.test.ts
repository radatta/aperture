import { describe, expect, it } from 'vitest';
import { PUSH_STALE_MS } from '@aperture/shared';
import { deviceLines, fmtWhen, pollerLines, TEST_PENDING_MS, testPending } from './health';

const NOW = new Date(2026, 10, 4, 14, 30).getTime(); // Nov 4, 2:30pm local
const at = (h: number, m: number, day = 4) => new Date(2026, 10, day, h, m).getTime();
const idle = { lastRunAt: null, lastSentAt: null, lastError: null, lastErrorAt: null };

describe('reminder health lines', () => {
  it('times read as a clock today and a date before', () => {
    expect(fmtWhen(at(14, 2), NOW)).toBe('2:02pm');
    expect(fmtWhen(at(9, 0, 3), NOW)).toBe('Nov 3 9am');
  });

  it('the poller: never ran, fresh, and paused once the heartbeat is past PUSH_STALE_MS', () => {
    expect(pollerLines(idle, NOW, NOW)).toEqual([
      { tone: 'muted', text: 'Reminder checks haven’t run yet — nothing has been sent.' },
    ]);
    expect(pollerLines({ ...idle, lastRunAt: NOW - 20_000 }, NOW, NOW)[0]!.text).toBe(
      'Reminders on · checked just now',
    );
    expect(pollerLines({ ...idle, lastRunAt: NOW - PUSH_STALE_MS }, NOW, NOW)[0]!.tone).toBe(
      'muted',
    );
    expect(
      pollerLines({ ...idle, lastRunAt: at(14, 2), lastSentAt: at(9, 0) }, NOW, NOW)[0],
    ).toEqual({
      tone: 'danger',
      text: 'Reminders paused since 2:02pm · last sent 9am',
    });
  });

  // Only a read can find the poller stopped: an old read that found it running says no more than that.
  it('the poller: judged at the time it was read, so a healthy read that got old is not "paused"', () => {
    const p = { ...idle, lastRunAt: at(10, 39), lastSentAt: at(9, 0) };
    expect(pollerLines(p, at(10, 44), at(10, 39))[0]!.text).toMatch(
      /^Reminders on · checked 5 min ago/,
    );
    // The time is the check's, not the poller's run it found: nothing was checked after 10:43.
    expect(pollerLines(p, at(10, 49), at(10, 43))).toEqual([
      { tone: 'muted', text: 'Reminders were on at 10:43am · not checked since · last sent 9am' },
    ]);
    expect(pollerLines(p, at(10, 49), at(10, 45))[0]).toEqual({
      tone: 'danger',
      text: 'Reminders paused since 10:39am · last sent 9am',
    });
  });

  it('an error stands until a later success supersedes it', () => {
    const p = {
      lastRunAt: NOW,
      lastSentAt: at(9, 0),
      lastError: 'push_guard_tripped',
      lastErrorAt: at(10, 0),
    };
    expect(pollerLines(p, NOW, NOW)[1]).toEqual({
      tone: 'danger',
      text: 'Last problem: push_guard_tripped (10am)',
    });
    expect(pollerLines({ ...p, lastSentAt: at(11, 0) }, NOW, NOW)).toHaveLength(1);
  });

  it('a device: added, last sent, and its standing error', () => {
    const d = {
      id: 'd1',
      label: 'iPhone · Safari',
      createdAt: at(8, 0, 1),
      lastOkAt: null,
      lastError: '410 Gone',
      lastErrorAt: at(14, 0),
    };
    expect(deviceLines(d, NOW)).toEqual([
      { tone: 'muted', text: 'Added Nov 1 8am · nothing sent yet' },
      { tone: 'danger', text: 'Last error: 410 Gone (2pm)' },
    ]);
    expect(deviceLines({ ...d, lastOkAt: at(14, 10) }, NOW)).toEqual([
      { tone: 'muted', text: 'Added Nov 1 8am · last sent 2:10pm' },
    ]);
  });
});

describe('testPending', () => {
  it('holds until a send lands at or after the tap, or lapses', () => {
    expect(testPending(NOW, null, NOW + 30_000)).toBe(true);
    expect(testPending(NOW, NOW - 60_000, NOW + 30_000)).toBe(true); // an older send doesn't count
    expect(testPending(NOW, NOW + 40_000, NOW + 45_000)).toBe(false);
    expect(testPending(NOW, null, NOW + TEST_PENDING_MS)).toBe(false);
  });
});
