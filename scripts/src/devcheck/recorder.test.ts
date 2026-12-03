import { describe, expect, it } from 'vitest';
import {
  activityIdsOfLog,
  idsFromCreateResponse,
  isCreateRequest,
  metaIdsOfImport,
  methodOf,
} from './recorder';

describe('recorder', () => {
  it('records the day meta and profile a Settings import will write — none for a dry run', () => {
    const body = (input: unknown) => JSON.stringify({ args: [input] });
    const seed = {
      days: [{ day: '2026-01-05' }, { day: '2026-01-05' }, { day: '2026-01-06' }],
      profile: {},
    };
    expect(metaIdsOfImport('r1', body(seed))).toEqual([
      'fuel-meta:r1:2026-01-05',
      'fuel-meta:r1:2026-01-06',
      'fuel-profile:r1',
    ]);
    expect(metaIdsOfImport('r1', body({ ...seed, dryRun: true }))).toEqual([]);
    expect(metaIdsOfImport('r1', body({ foods: [] }))).toEqual([]);
    expect(metaIdsOfImport('r1', 'not json')).toEqual([]);
  });

  it('records a Body activity by the id its request sends — none without an id or a day', () => {
    const body = (input: unknown) => JSON.stringify({ args: [input] });
    expect(
      activityIdsOfLog(body({ day: '2026-01-05', id: 'a1', kind: 'walk', minutes: 30 })),
    ).toEqual(['fuel-activity:2026-01-05:a1']);
    expect(activityIdsOfLog(body({ day: '2026-01-05', kind: 'walk', minutes: 30 }))).toEqual([]);
    expect(activityIdsOfLog(body({ day: 'Jan 5', id: 'a1' }))).toEqual([]);
    expect(activityIdsOfLog('not json')).toEqual([]);
  });

  it('reads the method from an /api/ URL', () => {
    expect(methodOf('https://dev.aperture.rahuldatta.dev/api/createTask')).toBe('createTask');
    expect(methodOf('https://dev.aperture.rahuldatta.dev/assets/x.js')).toBeUndefined();
  });

  it('takes ids from each create response shape', () => {
    expect(idsFromCreateResponse('createTask', { id: 'a' })).toEqual(['a']);
    expect(idsFromCreateResponse('createTasks', [{ id: 'a' }, { id: 'b' }])).toEqual(['a', 'b']);
    // the follow-up is always new; the parent only when the split task was ours (deleting a parent
    // deletes its parts, so an unrecorded original under it must keep the parent off the ledger)
    const split = { parent: { id: 'p' }, original: { id: 'o' }, followUp: { id: 'f' } };
    expect(idsFromCreateResponse('splitTask', split, (o, p) => o === 'o' && p === 'p')).toEqual([
      'p',
      'f',
    ]);
    expect(idsFromCreateResponse('splitTask', split)).toEqual(['f']);
  });

  it('records a series added on the Recurring tab, never an edit of one', () => {
    expect(idsFromCreateResponse('upsertSeries', { id: 's1', title: 'Weekly report' })).toEqual([
      's1',
    ]);
    const body = (input: unknown) => JSON.stringify({ args: [input] });
    expect(isCreateRequest('upsertSeries', body({ title: 'Weekly report' }))).toBe(true);
    expect(isCreateRequest('upsertSeries', body({ id: 's1', title: 'Weekly report' }))).toBe(false);
  });

  it('records a place added in Settings, never an edit of an existing one', () => {
    expect(idsFromCreateResponse('upsertPlace', { id: 'p1', slug: 'shop' })).toEqual(['p1']);
    const body = (input: unknown) => JSON.stringify({ args: [input] });
    expect(isCreateRequest('upsertPlace', body({ name: 'Shop' }))).toBe(true);
    expect(isCreateRequest('upsertPlace', body({ id: 'p1', name: 'Shop' }))).toBe(false);
    // unreadable: not recorded (the end-of-run check reports a place that appeared)
    expect(isCreateRequest('upsertPlace', null)).toBe(false);
    expect(isCreateRequest('upsertPlace', 'not json')).toBe(false);
    expect(isCreateRequest('createTask', null)).toBe(true);
    expect(isCreateRequest('listPlaces', body({}))).toBe(false);
    // A category added in Settings follows the same rule (the areas scenario).
    expect(idsFromCreateResponse('upsertCategory', { id: 'c1', label: 'X' })).toEqual(['c1']);
    expect(isCreateRequest('upsertCategory', body({ label: 'X', isWork: true }))).toBe(true);
    expect(isCreateRequest('upsertCategory', body({ id: 'c1', label: 'X', isWork: true }))).toBe(
      false,
    );
    expect(isCreateRequest('upsertCategory', null)).toBe(false);
    // A mock logged or planned on the Today card too; "Log it" on a planned one names its id, an edit.
    expect(idsFromCreateResponse('upsertMock', { id: 'm1', status: 'done' })).toEqual(['m1']);
    expect(isCreateRequest('upsertMock', body({ scores: { code: 3, solve: 2 } }))).toBe(true);
    expect(isCreateRequest('upsertMock', body({ id: 'm1', status: 'done' }))).toBe(false);
  });

  it('records a push device Settings’ Enable subscribed, by the id the server answered with', () => {
    expect(isCreateRequest('subscribePush', JSON.stringify({ args: [{}] }))).toBe(true);
    expect(idsFromCreateResponse('subscribePush', { id: 'd1', label: 'x' })).toEqual(['d1']);
    expect(idsFromCreateResponse('subscribePush', { error: 'nope' })).toEqual([]);
    expect(isCreateRequest('unsubscribePush', JSON.stringify({ args: ['d1'] }))).toBe(false);
  });

  it('records a log entry the capture bar created, by the id the server answered with', () => {
    expect(isCreateRequest('createLogEntry', JSON.stringify({ args: ['x', '2026-11-05'] }))).toBe(
      true,
    );
    expect(idsFromCreateResponse('createLogEntry', { id: 'L1', day: '2026-11-05' })).toEqual([
      'L1',
    ]);
    expect(isCreateRequest('updateLogEntry', JSON.stringify({ args: ['L1', 'y'] }))).toBe(false);
  });

  it('records a capture token Settings minted by its info.id — never the plaintext beside it', () => {
    expect(isCreateRequest('mintScopedToken', JSON.stringify({ args: ['capture', 'phone'] }))).toBe(
      true,
    );
    const answer = { token: `apc_${'x'.repeat(43)}`, info: { id: 'K1', hint: 'xxxx' } };
    expect(idsFromCreateResponse('mintScopedToken', answer)).toEqual(['K1']);
    expect(idsFromCreateResponse('mintScopedToken', { error: 'At most 5 tokens' })).toEqual([]);
    expect(idsFromCreateResponse('mintScopedToken', null)).toEqual([]);
    expect(isCreateRequest('revokeScopedToken', JSON.stringify({ args: ['K1'] }))).toBe(false);
  });

  // T54: only an answer's `created` ids are recorded, each kind-prefixed, an entry with its day — never the day
  // view's entries, which hold rows the call didn't make.
  it('records Fuel creates from `created` alone, kind-prefixed, an entry with its day', () => {
    const view = { day: '2026-01-05', entries: [{ id: 'OLD' }, { id: 'E1' }] };
    expect(idsFromCreateResponse('logFood', { view, created: ['E1'], warnings: [] })).toEqual([
      'fuel-entry:2026-01-05:E1',
    ]);
    expect(idsFromCreateResponse('logFood', { view, created: [], warnings: [] })).toEqual([]);
    // T54: an activity from `created` with the view's day, never off the day's activity list.
    const body = { day: '2026-01-05', body: { activities: [{ id: 'OLD' }, { id: 'A1' }] } };
    expect(
      idsFromCreateResponse('logActivity', { view: body, created: ['A1'], warnings: [] }),
    ).toEqual(['fuel-activity:2026-01-05:A1']);
    expect(idsFromCreateResponse('logActivity', { view: body, created: [], warnings: [] })).toEqual(
      [],
    );
    expect(idsFromCreateResponse('logActivity', { created: ['A1'] })).toEqual([]);
    expect(
      idsFromCreateResponse('importFuel', {
        created: {
          foods: ['F1'],
          targets: ['T1'],
          entries: [
            { day: '2026-01-05', id: 'E1' },
            { day: '2026-01-06', id: 'E2' },
          ],
        },
      }),
    ).toEqual([
      'fuel-food:F1',
      'fuel-targets:T1',
      'fuel-entry:2026-01-05:E1',
      'fuel-entry:2026-01-06:E2',
    ]);
    // A dry run answers an empty list; an old flat list (a stale build) records nothing rather than guessing.
    const none = { foods: [], targets: [], entries: [] };
    expect(idsFromCreateResponse('importFuel', { created: none })).toEqual([]);
    expect(idsFromCreateResponse('importFuel', { created: ['F1'] })).toEqual([]);
    expect(
      idsFromCreateResponse('setNutritionTargets', { targets: { id: 'T2' }, created: true }),
    ).toEqual(['fuel-targets:T2']);
    expect(
      idsFromCreateResponse('setNutritionTargets', { targets: { id: 'T2' }, created: false }),
    ).toEqual([]);
    expect(idsFromCreateResponse('upsertFood', { food: { id: 'F2' }, created: true })).toEqual([
      'fuel-food:F2',
    ]);
    expect(idsFromCreateResponse('upsertFood', { food: { id: 'F2' }, created: false })).toEqual([]);
    expect(isCreateRequest('upsertFood', JSON.stringify({ args: [{ name: 'x' }] }))).toBe(true);
    expect(isCreateRequest('upsertFood', JSON.stringify({ args: [{ id: 'F2', name: 'x' }] }))).toBe(
      false,
    );
    expect(isCreateRequest('setFoodDay', '{}')).toBe(false); // recorded by the step, before the click
  });

  it('ignores other methods and malformed bodies', () => {
    expect(idsFromCreateResponse('listTasks', [{ id: 'a' }])).toEqual([]);
    expect(idsFromCreateResponse('createTask', null)).toEqual([]);
    expect(idsFromCreateResponse('createTasks', { id: 'a' })).toEqual([]);
  });
});
