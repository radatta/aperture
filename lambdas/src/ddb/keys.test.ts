import { describe, expect, it } from 'vitest';
import { SK_END } from './DocClient';
import {
  CATALOG_PK,
  catalogSk,
  gsi1,
  pk,
  placeTokenPk,
  PLACE_TOKEN_SK,
  PUSH_PK,
  pushSk,
  scopedTokenPk,
  SCOPED_TOKEN_SK,
  sk,
} from './keys';

describe('single-table keys', () => {
  it('partitions per user', () => {
    expect(pk('user-1')).toBe('u#user-1');
  });

  it('keeps the full catalog in its own partition, a slot’s chunks in order under one prefix', () => {
    expect(CATALOG_PK.startsWith('u#')).toBe(false);
    expect(catalogSk.chunk('a', 3)).toBe('slot#a#03');
    expect(catalogSk.chunk('b', 0).startsWith(catalogSk.slotPrefix('b'))).toBe(true);
    expect(catalogSk.chunk('a', 0).startsWith(catalogSk.slotPrefix('b'))).toBe(false);
    expect(catalogSk.stagePart(3)).toBe('stagepart#03');
    expect(catalogSk.stagePart(3).startsWith(catalogSk.stagePartPrefix())).toBe(true);
    expect(catalogSk.stage().startsWith(catalogSk.stagePartPrefix())).toBe(false);
  });

  it('puts the body rows under a day beside, never inside, the food rows’ keys', () => {
    const d = '2026-01-05';
    expect(sk.fuelWeighIn(d)).toBe('fuel#d#2026-01-05#w');
    expect(sk.fuelCheckin(d)).toBe('fuel#d#2026-01-05#c');
    expect(sk.fuelActivity(d, 'A1')).toBe('fuel#d#2026-01-05#a#A1');
    const body = [sk.fuelWeighIn(d), sk.fuelCheckin(d), sk.fuelActivity(d, 'A1')];
    const food = [sk.fuelEntry(d, 'E1'), sk.fuelMeta(d), sk.fuelSteps(d)];
    for (const k of body) {
      expect(k.startsWith(sk.fuelDay(d))).toBe(true);
      expect(food.includes(k)).toBe(false);
    }
  });

  it('builds type-prefixed range keys that a prefix query can slice', () => {
    expect(sk.task('abc')).toBe('task#abc');
    expect(sk.task('abc').startsWith(sk.taskPrefix())).toBe(true);
    expect(sk.log('2026-08-04', 'x').startsWith(sk.logPrefix('2026-08-04'))).toBe(true);
    expect(sk.session('2026-08-04', 'x').startsWith(sk.sessionDayPrefix('2026-08-04'))).toBe(true);
    expect(sk.session('2026-08-04', 'x').startsWith(sk.sessionPrefix())).toBe(true);
    expect(sk.flux('2026-10-20', 'x')).toBe('flux#2026-10-20#x');
    expect(sk.flux('2026-10-20', 'x').startsWith(sk.fluxAllPrefix())).toBe(true);
    expect(sk.story('abc')).toBe('story#abc');
    expect(sk.story('abc').startsWith(sk.storyPrefix())).toBe(true);
    expect(sk.roll('abc')).toBe('roll#abc');
    expect(sk.roll('abc').startsWith(sk.rollPrefix())).toBe(true);
    expect(sk.attach('t1', 'a1')).toBe('attach#t1#a1');
    expect(sk.attach('t1', 'a1').startsWith(sk.attachTaskPrefix('t1'))).toBe(true);
    expect(sk.attach('t1', 'a1').startsWith(sk.attachAllPrefix())).toBe(true);
    // Task-scoped prefix isolates one task's files from another's under the shared attach# space.
    expect(sk.attach('t2', 'a1').startsWith(sk.attachTaskPrefix('t1'))).toBe(false);
  });

  it('pads plan order so lexical SK order matches numeric order', () => {
    const two = sk.plan('2026-08-04', 2, 'a');
    const ten = sk.plan('2026-08-04', 10, 'b');
    expect(two < ten).toBe(true); // 000002 < 000010, not "10" < "2"
    expect(two.startsWith(sk.planPrefix('2026-08-04'))).toBe(true);
    // A day's prefix sorts at the start of its rows and before any later day's; the range end sorts
    // after every plan key — the stale sweep's `SK BETWEEN plan#<today># AND plan#\uffff`.
    expect(sk.planPrefix('2026-08-04') <= two && two < sk.planPrefix('2026-08-05')).toBe(true);
    expect(sk.plan('2026-08-03', 999_999, 'z') < sk.planPrefix('2026-08-04')).toBe(true);
    expect(ten < sk.planAllPrefix() + SK_END).toBe(true);
  });

  it('scopes a day-check per habit and a day singleton by direct key', () => {
    expect(sk.hcheck('2026-08-04', 'h1')).toBe('hcheck#2026-08-04#h1');
    expect(sk.hcheck('2026-08-04', 'h1').startsWith(sk.hcheckPrefix('2026-08-04'))).toBe(true);
    expect(sk.day('2026-08-04')).toBe('day#2026-08-04');
    expect(sk.settings()).toBe('settings');
  });

  it('keys places per user and the token lookup outside every user partition', () => {
    expect(sk.place('p1')).toBe('place#p1');
    expect(sk.place('p1').startsWith(sk.placePrefix())).toBe(true);
    expect(sk.ptoken()).toBe('ptoken');
    // `place#` and `plan#` share three letters — neither prefix may pull the other's rows.
    expect(sk.place('p1').startsWith(sk.planAllPrefix())).toBe(false);
    expect(sk.plan('2026-08-04', 0, 'x').startsWith(sk.placePrefix())).toBe(false);
    expect(placeTokenPk('ab12')).toBe('placetoken#ab12');
    expect(placeTokenPk('ab12').startsWith(pk(''))).toBe(false);
    expect(PLACE_TOKEN_SK).toBe('placetoken');
  });

  it('keys scoped tokens per user and their lookup outside every user partition', () => {
    expect(sk.stoken('01T')).toBe('stoken#01T');
    expect(sk.stoken('01T').startsWith(sk.stokenPrefix())).toBe(true);
    // No other kind's prefix pulls a token row, and the token prefix pulls no other kind's rows.
    for (const prefix of [sk.settings(), sk.seriesPrefix(), sk.storyPrefix(), sk.sessionPrefix()])
      expect(sk.stoken('01T').startsWith(prefix)).toBe(false);
    for (const key of [sk.settings(), sk.series('x'), sk.story('x'), sk.session('d', 'x')])
      expect(key.startsWith(sk.stokenPrefix())).toBe(false);
    expect(scopedTokenPk('ab12')).toBe('stoken#ab12');
    expect(scopedTokenPk('ab12').startsWith(pk(''))).toBe(false);
    expect(scopedTokenPk('ab12').startsWith(placeTokenPk(''))).toBe(false);
    expect(SCOPED_TOKEN_SK).toBe('stoken');
  });

  it('keys the calibration GSI on done + raw completion time', () => {
    expect(gsi1.donePk('user-1')).toBe('u#user-1#done');
    expect(gsi1.doneSk(1700)).toBe(1700);
  });

  it('keys reminders: devices, dedup, the guard, Send test — and the poller partition outside every user', () => {
    expect(sk.pushSub('ab')).toBe('pushsub#ab');
    expect(sk.pushSub('ab').startsWith(sk.pushSubPrefix())).toBe(true);
    expect(sk.pushCount('2026-11-04')).toBe('pcount#2026-11-04');
    expect(sk.pushTest('01X')).toBe('ptest#01X');
    expect(sk.pushTest('01X').startsWith(sk.pushTestPrefix())).toBe(true);
    // The fire time is zero-padded to 13 digits, so lexical SK order is numeric order.
    expect(sk.pushSent(1_700_000_000_000, 'T1')).toBe('psent#1700000000000#T1');
    expect(sk.pushSent(5, 'T1')).toBe('psent#0000000000005#T1');
    expect(sk.pushSent(999, 'a') < sk.pushSent(1000, 'a')).toBe(true);
    // None of the new prefixes pulls another kind's rows.
    for (const key of [
      sk.pushSub('a'),
      sk.pushSent(1, 'a'),
      sk.pushCount('d'),
      sk.pushTest('a'),
      sk.pushHealth(),
    ])
      for (const prefix of [sk.placePrefix(), sk.planAllPrefix(), sk.ptoken()])
        expect(key.startsWith(prefix)).toBe(false);
    expect(sk.pushHealth().startsWith(sk.pushSubPrefix())).toBe(false);
    expect(PUSH_PK.startsWith(pk(''))).toBe(false);
    expect(pushSk.user('u1')).toBe('user#u1');
    expect(pushSk.user('u1').startsWith(pushSk.userPrefix())).toBe(true);
    expect(pushSk.health()).toBe('health');
    // The tick reads both lists in one range, the series clock's first; the heartbeat stays outside it.
    expect(pushSk.series('u1')).toBe('series#u1');
    expect(pushSk.series('u1').startsWith(pushSk.seriesPrefix())).toBe(true);
    expect(pushSk.seriesPrefix() < pushSk.userPrefix()).toBe(true);
    expect(pushSk.health() < pushSk.seriesPrefix()).toBe(true);
  });

  it('keys the pulse state as one row no other prefix reads, outside the poller range', () => {
    expect(sk.pulseState()).toBe('pulsestate');
    for (const prefix of [
      sk.sessionPrefix(),
      sk.pushSubPrefix(),
      sk.pushQueuePrefix(),
      sk.planAllPrefix(),
      sk.placePrefix(),
      sk.ptoken(),
    ])
      expect(sk.pulseState().startsWith(prefix)).toBe(false);
    // The poller reads `pq#` … `ptest#\uffff` every minute (repo.listPushRows): the pulse row sorts past it.
    expect(sk.pulseState() > `${sk.pushTestPrefix()}\uffff`).toBe(true);
  });

  it('keys the remind GSI space on the raw fire time — a Number, like the done space', () => {
    expect(gsi1.remindPk('user-1')).toBe('u#user-1#remind');
    expect(gsi1.remindSk(1700)).toBe(1700);
  });
});

// repo.listPushRows reads `pq#` … `ptest#` in one range every minute: only the send queue, the dedup rows
// and the Send-test rows may sort there, or the poller reads (and ignores) them each tick.
describe('the poller’s one range read', () => {
  it('holds only pq#, psent# and ptest# rows', () => {
    const from = sk.pushQueuePrefix();
    const to = `${sk.pushTestPrefix()}${SK_END}`;
    const samples: string[] = [];
    for (const v of Object.values(sk) as unknown[]) {
      if (typeof v === 'string') {
        samples.push(v);
        continue;
      }
      const fn = v as (...a: unknown[]) => unknown;
      const before = samples.length;
      for (const args of [
        ['2026-11-04', 1, 'id', 'x'],
        [1_800_000_000_000, 'id', 'x'],
        ['id', 'x', 1_800_000_000_000, 'k'],
      ]) {
        try {
          const key = fn(...args);
          if (typeof key === 'string') samples.push(key);
        } catch {
          // a shape these args don't fit
        }
      }
      expect(samples.length, `sk.${fn.name}: no args shape fits it — add one`).toBeGreaterThan(
        before,
      );
    }
    // The habit nudges' state rides in the same read, outside the retry and catch-up prefixes.
    expect(sk.pushHabit() >= from && sk.pushHabit() <= to).toBe(true);
    for (const prefix of [sk.pushRetryPrefix(), sk.pushMissPrefix()])
      expect(sk.pushHabit().startsWith(prefix)).toBe(false);
    const inside = samples.filter((k) => k >= from && k <= to);
    expect(inside.length).toBeGreaterThan(0);
    for (const k of inside) expect(k).toMatch(/^(pq#|psent#|ptest#)/);
    expect(
      samples.filter((k) => /^(pq#|psent#|ptest#)/.test(k) && !(k >= from && k <= to)),
    ).toEqual([]);
  });
});
