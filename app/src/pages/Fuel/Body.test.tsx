import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { addDays, isUlid } from '@aperture/shared';
import type { FluxSet } from '@aperture/shared';
import { bodySummary } from '@aperture/shared';
import type { Activity, BodyCheckin, BodyDayView, BodySummary, WeighIn } from '@aperture/shared';
import { createStubClient } from '../../data/stubClient';
import { renderApp, timersAdopted } from '../../test/utils';
import { BodyView } from './BodyPage';
import type { BodyActions, BodyRead } from './BodyPage';

// The Body page against its local read and write interfaces; the last block drives the real route over the
// stub. Every row is synthetic and patterned.
const TODAY = '2026-08-20'; // a Thursday
const day = (n: number) => addDays(TODAY, n);

const weighIn = (d: string, kg: number): WeighIn => ({
  day: d,
  kg,
  measuredAt: null,
  context: '',
  note: '',
  loggedBy: 'app',
  updatedAt: 1,
  deletedAt: null,
});
const checkin = (d: string, p: Partial<BodyCheckin>): BodyCheckin => ({
  day: d,
  sleepHours: null,
  sleepQuality: null,
  energy: null,
  neckPain: null,
  stomach: null,
  mood: null,
  note: '',
  updatedAt: 1,
  ...p,
});
const activity = (id: string, kind: Activity['kind'], minutes: number): Activity => ({
  id,
  userId: 'u',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  day: TODAY,
  kind,
  minutes,
  intensity: null,
  steps: null,
  neckOk: null,
  startedAt: null,
  note: '',
  loggedBy: 'app',
});
const fluxSet = (d: string, exerciseId: string, avgPeakDeg: number | null): FluxSet =>
  ({
    id: `${exerciseId}-${d}`,
    userId: 'u',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    day: d,
    exerciseId,
    kind: avgPeakDeg === null ? 'holdAtTarget' : 'romReps',
    side: null,
    condition: null,
    count: 5,
    avgPeakDeg,
    avgErrorDeg: null,
    rom: { pitch: 0, yaw: 0, roll: 0 },
    calibrated: true,
    delegate: null,
    durationSec: 60,
    completedAt: 1,
    repTaskId: null,
    stoppedEarly: false,
    planned: 5,
  }) as FluxSet;

function summary(over: Partial<Parameters<typeof bodySummary>[0]> = {}): BodySummary {
  return bodySummary({
    from: day(-91),
    to: TODAY,
    today: TODAY,
    weighIns: [weighIn(day(-6), 72), weighIn(day(-3), 72.5), weighIn(day(-1), 73)],
    checkins: [checkin(day(-1), { energy: 3, neckPain: 2, sleepHours: 7 })],
    activities: [],
    sets: [
      // Rotation on 3 days draws a chip; lateral flexion on 2 days doesn't; chin tuck is a count kind.
      fluxSet(day(-1), 'cervical-rotation', 40),
      fluxSet(day(-2), 'cervical-rotation', 42),
      fluxSet(day(-4), 'cervical-rotation', 44),
      fluxSet(day(-1), 'cervical-lateral-flexion', 30),
      fluxSet(day(-2), 'cervical-lateral-flexion', 32),
      fluxSet(day(-1), 'chin-tuck', null),
      fluxSet(day(-2), 'chin-tuck', null),
      fluxSet(day(-4), 'chin-tuck', null),
    ],
    days: [],
    goal: 5,
    ...over,
  });
}

const read = <T,>(data: T | undefined, p: Partial<BodyRead<T>> = {}): BodyRead<T> => ({
  data,
  isPending: false,
  isError: false,
  refetch: vi.fn(),
  ...p,
});

function actions(over: Partial<BodyActions> = {}): BodyActions {
  return {
    setWeighIn: vi.fn(async () => {}),
    setCheckin: vi.fn(async () => {}),
    logActivity: vi.fn(async () => {}),
    updateActivity: vi.fn(async () => {}),
    deleteActivity: vi.fn(async () => {}),
    ...over,
  };
}

function page(
  opts: {
    s?: BodyRead<BodySummary>;
    today?: BodyDayView;
    note?: string;
    a?: BodyActions;
  } = {},
) {
  const a = opts.a ?? actions();
  const todayBody = opts.today ?? { weighIn: null, checkin: null, activities: [] };
  const r = render(
    <MemoryRouter initialEntries={['/fuel/body']}>
      <BodyView
        today={TODAY}
        summary={opts.s ?? read(summary())}
        day={read(todayBody)}
        activityNote={opts.note ?? ''}
        actions={a}
      />
    </MemoryRouter>,
  );
  return { a, user: userEvent.setup(), unmount: r.unmount };
}

const weightCard = () =>
  screen.getByRole('heading', { name: 'Weight' }).closest('div.rounded-2xl') as HTMLElement;
const lb = () => within(weightCard()).getByLabelText(/^lb/) as HTMLInputElement;

describe('Body page — weight (T46)', () => {
  it('untouched: latest, trend, the chart, an empty field on Today, and nothing written', () => {
    const { a } = page();
    const card = weightCard();
    expect(within(card).getByText('160.9 lb')).toBeTruthy();
    expect(within(card).getByText('Trend 159.4 lb')).toBeTruthy();
    expect(card.textContent).not.toMatch(/kg/i);
    expect(
      within(card).getByRole('img', { name: /^Weight, 3 weigh-ins.*trend 159\.4 lb$/ }),
    ).toBeTruthy();
    expect(within(card).getByText('Rate needs 4 weigh-ins in 21 days')).toBeTruthy();
    // The list reads its days as the latest line does: Today, Yesterday, then "Aug 14".
    expect(within(card).getAllByRole('listitem').at(-1)!.textContent).toMatch(
      /^Aug 14 · 158\.7 lb/,
    );
    expect(within(card).getByRole('button', { name: 'Update Aug 14' })).toBeTruthy();
    expect(lb().value).toBe('');
    expect(lb().getAttribute('inputmode')).toBe('decimal');
    expect(within(card).getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(a.setWeighIn).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/kcal/i);
  });

  it('Update on a whole pound fills the field as the list shows it', async () => {
    page({ s: read(summary({ weighIns: [weighIn(day(-1), 77.11)] })) });
    expect(within(weightCard()).getByText('170.0 lb')).toBeTruthy();
    await userEvent.click(within(weightCard()).getByRole('button', { name: /^Update/ }));
    expect(lb().value).toBe('170.0');
  });

  it('the rate reads in lb a week, and "steady" when it rounds to nothing', () => {
    const four = (step: number) =>
      summary({ weighIns: [0, 1, 2, 3].map((i) => weighIn(day(i - 3), 73 - i * step)) });
    const down = page({ s: read(four(0.1)) });
    expect(within(weightCard()).getByText('−1.5 lb a week')).toBeTruthy();
    down.unmount();
    const flat = page({ s: read(four(0)) });
    expect(within(weightCard()).getByText('steady')).toBeTruthy();
    flat.unmount();
    // 0.035 kg a week is 0.1 lb: small, but not steady.
    const slow = [0, 1, 2, 3].map((i) => weighIn(day(2 * i - 6), 73 + i * 0.01));
    page({ s: read(summary({ weighIns: slow })) });
    expect(within(weightCard()).getByText('+0.1 lb a week')).toBeTruthy();
  });

  it('"160,4" and "160.4" both save 160.4 lb as kg; Save keeps the form; Yesterday writes yesterday', async () => {
    const { a, user } = page();
    await user.type(lb(), '160,4');
    await user.click(within(weightCard()).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(TODAY, { kg: 72.76 }));
    expect(await within(weightCard()).findByText('Saved 160.4 lb for today.')).toBeTruthy();
    expect(lb().value).toBe('');
    expect(document.activeElement).toBe(lb()); // the emptied field disables Save: focus stays on the field
    await user.click(within(weightCard()).getByRole('button', { name: 'Yesterday' }));
    await user.type(lb(), '160.4{Enter}');
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(day(-1), { kg: 72.76 }));
  });

  it('a bad value or one out of range shows inline and keeps the text, with no call; so does a refusal from the server', async () => {
    const a = actions({
      setWeighIn: vi.fn(async () => {
        throw new Error('Refused');
      }),
    });
    const { user } = page({ a });
    await user.type(lb(), '7o{Enter}');
    expect(within(weightCard()).getByRole('alert').textContent).toBe(
      'Enter a weight in lb, like 160.5',
    );
    expect(lb().value).toBe('7o');
    expect(a.setWeighIn).not.toHaveBeenCalled();
    await user.clear(lb());
    await user.type(lb(), '900{Enter}');
    expect(within(weightCard()).getByRole('alert').textContent).toBe(
      'Enter a weight from 45 to 880 lb',
    );
    expect(lb().value).toBe('900');
    await user.clear(lb());
    await user.type(lb(), '44.9{Enter}');
    expect(within(weightCard()).getByRole('alert').textContent).toBe(
      'Enter a weight from 45 to 880 lb',
    );
    expect(a.setWeighIn).not.toHaveBeenCalled();
    await user.clear(lb());
    await user.type(lb(), '45{Enter}');
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(TODAY, { kg: 20.41 }));
    await user.clear(lb());
    await user.type(lb(), '160.4{Enter}');
    await waitFor(() =>
      expect(within(weightCard()).getByRole('alert').textContent).toBe('Refused'),
    );
    expect(lb().value).toBe('160.4');
  });

  it('Update fills the form for that day; Clear clears it and puts focus on the list', async () => {
    const { a, user } = page();
    const row = within(weightCard()).getAllByRole('listitem').at(-1)!; // the oldest of the three
    await user.click(within(row).getByRole('button', { name: /^Update/ }));
    expect(lb().value).toBe('158.7');
    expect(lb()).toBe(document.activeElement);
    expect(within(weightCard()).getByLabelText('lb for Aug 14')).toBeTruthy();
    await user.clear(lb());
    await user.type(lb(), '158.6{Enter}');
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(day(-6), { kg: 71.94 }));
    const first = within(weightCard()).getAllByRole('listitem')[0]!;
    await user.click(within(first).getByRole('button', { name: /^Clear/ }));
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(day(-1), null));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(weightCard()).getByText('Recent')),
    );
  });

  it('Cancel on a picked day empties the field, goes back to Today and keeps focus on the field', async () => {
    const { user } = page();
    const row = within(weightCard()).getAllByRole('listitem').at(-1)!;
    await user.click(within(row).getByRole('button', { name: /^Update/ }));
    await user.click(within(weightCard()).getByRole('button', { name: 'Cancel' }));
    expect(lb().value).toBe('');
    expect(lb()).toBe(document.activeElement);
    expect(
      within(weightCard()).getByRole('button', { name: 'Today' }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('with no weigh-ins there is no Recent list; a Clear of the last one puts focus on the field', async () => {
    const none = page({ s: read(summary({ weighIns: [] })) });
    expect(within(weightCard()).queryByText('Recent')).toBeNull();
    expect(within(weightCard()).queryByRole('list')).toBeNull();
    expect(within(weightCard()).getAllByText(/No weigh-ins in this range/)).toHaveLength(1);
    none.unmount();
    const { a, user } = page({ s: read(summary({ weighIns: [weighIn(day(-2), 72)] })) });
    expect(
      within(weightCard()).getByRole('img', { name: /^Weight, 1 weigh-in since/ }),
    ).toBeTruthy();
    await user.click(within(weightCard()).getByRole('button', { name: /^Clear/ }));
    await waitFor(() => expect(a.setWeighIn).toHaveBeenLastCalledWith(day(-2), null));
    await waitFor(() => expect(document.activeElement).toBe(lb()));
  });
});

const movement = () =>
  screen.getByRole('heading', { name: 'Movement' }).closest('div.rounded-2xl') as HTMLElement;

describe('Body page — movement (T47)', () => {
  it('add sends a client id for today; the profile note shows above the form', async () => {
    const { a, user } = page({ note: 'Fixture activity note' });
    const card = movement();
    expect(within(card).getByText('From your profile: Fixture activity note')).toBeTruthy();
    expect(
      within(card).getByText('Nothing logged today. Flux sets count on their own.'),
    ).toBeTruthy();
    await user.selectOptions(within(card).getByLabelText('Kind'), 'sport');
    await user.type(within(card).getByLabelText('Minutes'), '30');
    await user.click(within(card).getByRole('button', { name: 'Moderate' }));
    await user.click(within(card).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(a.logActivity).toHaveBeenCalledTimes(1));
    const sent = vi.mocked(a.logActivity).mock.calls[0]![0];
    expect(sent).toMatchObject({ day: TODAY, kind: 'sport', minutes: 30, intensity: 'moderate' });
    expect(isUlid(sent.id!)).toBe(true);
    // The emptied form disables Add: focus goes to the list, never the page.
    await waitFor(() => expect(document.activeElement).toBe(within(card).getByText('Today')));
  });

  it('a failed add keeps the draft and its id, so the retry is the same write', async () => {
    let fail = true;
    const a = actions({
      logActivity: vi.fn(async () => {
        if (fail) throw new Error('Network unavailable');
      }),
    });
    const { user } = page({ a });
    const card = movement();
    await user.type(within(card).getByLabelText('Minutes'), '20');
    await user.click(within(card).getByRole('button', { name: 'Add' }));
    expect((await within(card).findByRole('alert')).textContent).toBe('Network unavailable');
    expect((within(card).getByLabelText('Minutes') as HTMLInputElement).value).toBe('20');
    fail = false;
    await user.click(within(card).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(a.logActivity).toHaveBeenCalledTimes(2));
    const [one, two] = vi.mocked(a.logActivity).mock.calls.map((c) => c[0].id);
    expect(two).toBe(one);
  });

  it('a failed add, then a changed draft: the retry is a new write with a new id', async () => {
    const a = actions({
      logActivity: vi.fn(async () => {
        throw new Error('Network unavailable');
      }),
    });
    const { user } = page({ a });
    const card = movement();
    const minutes = within(card).getByLabelText('Minutes');
    await user.type(minutes, '20');
    await user.click(within(card).getByRole('button', { name: 'Add' }));
    await within(card).findByRole('alert');
    await user.type(minutes, '5');
    vi.mocked(a.logActivity).mockResolvedValue(undefined);
    await user.click(within(card).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(a.logActivity).toHaveBeenCalledTimes(2));
    const [one, two] = vi.mocked(a.logActivity).mock.calls.map((c) => c[0]);
    expect(two!.minutes).toBe(205);
    expect(two!.id).not.toBe(one!.id);
  });

  it("while today's read is pending, the list says Loading, never “Nothing logged”", () => {
    render(
      <MemoryRouter>
        <BodyView
          today={TODAY}
          summary={read(summary())}
          day={read<BodyDayView>(undefined, { isPending: true })}
          activityNote=""
          actions={actions()}
        />
      </MemoryRouter>,
    );
    const card = movement();
    expect(within(card).getByText('Loading…')).toBeTruthy();
    expect(within(card).queryByText(/Nothing logged today/)).toBeNull();
  });

  it('edit updates by id; delete puts focus back on the list', async () => {
    const today: BodyDayView = {
      weighIn: null,
      checkin: null,
      activities: [activity('01J0000000000000000000000A', 'walk', 30)],
    };
    const { a, user } = page({ today });
    const card = movement();
    await user.click(within(card).getByRole('button', { name: 'Edit Walk, 30 min' }));
    const minutes = within(card).getByLabelText('Minutes') as HTMLInputElement;
    expect(minutes.value).toBe('30');
    await user.clear(minutes);
    await user.type(minutes, '45');
    await user.click(within(card).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(a.updateActivity).toHaveBeenCalledWith(TODAY, '01J0000000000000000000000A', {
        kind: 'walk',
        minutes: 45,
        intensity: null,
      }),
    );
    await user.click(within(card).getByRole('button', { name: 'Delete Walk, 30 min' }));
    await waitFor(() =>
      expect(a.deleteActivity).toHaveBeenCalledWith(TODAY, '01J0000000000000000000000A'),
    );
    await waitFor(() => expect(document.activeElement).toBe(within(card).getByText('Today')));
  });

  it('Cancel on an edit puts focus on Kind, never the page', async () => {
    const today: BodyDayView = {
      weighIn: null,
      checkin: null,
      activities: [activity('01J0000000000000000000000B', 'walk', 30)],
    };
    const { user } = page({ today });
    const card = movement();
    await user.click(within(card).getByRole('button', { name: 'Edit Walk, 30 min' }));
    await user.click(within(card).getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(within(card).getByLabelText('Kind'));
    expect(within(card).getByRole('button', { name: 'Add' })).toBeTruthy();
  });

  it('weeks: this week first, minutes from Flux and activities', () => {
    page({
      s: read(summary({ activities: [{ ...activity('a', 'walk', 30), day: day(-1) }] })),
    });
    const weeks = within(movement()).getByRole('list', { name: 'Weeks' });
    const first = within(weeks).getAllByRole('listitem')[0]!;
    expect(first.textContent).toBe('This week36_min_· 2_Flux_days'.replaceAll('_', '\u00a0')); // a 30-minute walk + 6 sets of 60 s
    expect(within(weeks).getAllByRole('listitem')).toHaveLength(9);
  });
});

const neck = () =>
  screen.getByRole('heading', { name: 'Neck' }).closest('div.rounded-2xl') as HTMLElement;

describe('Body page — neck (T48)', () => {
  it('chips only for angle exercises with 3 day-points; "2 of 5 days"; pain on the strip', () => {
    page();
    const card = neck();
    expect(within(card).getByText('Flux · 2 of 5 days this week')).toBeTruthy();
    expect(within(card).getByText('Last session 1 day ago')).toBeTruthy();
    const chips = within(within(card).getByRole('group', { name: 'Exercise' })).getAllByRole(
      'button',
    );
    expect(chips.map((c) => c.textContent)).toEqual(['Neck Rotation']);
    const chart = within(card).getByRole('img', { name: /^Neck Rotation, avg peak by day/ });
    expect(chart.getAttribute('aria-label')).toContain('against a 50° target');
    expect(chart.querySelectorAll('[data-mark="cell"]')).toHaveLength(1);
    expect(within(card).getByRole('link', { name: 'Open Flux' }).getAttribute('href')).toBe(
      '/flux',
    );
  });

  it('no goal, no "of"; nothing to chart says how to get one', () => {
    const first = page({ s: read(summary({ goal: null, sets: [] })) });
    const card = neck();
    expect(within(card).getByText('Flux · 0 days this week')).toBeTruthy();
    expect(within(card).getByText('No Flux session in this range')).toBeTruthy();
    expect(
      within(card).getByText('An angle exercise on 3 days draws its chart here.'),
    ).toBeTruthy();
    expect(within(card).queryByRole('img')).toBeNull();
    first.unmount();
    page({ s: read(summary({ goal: 0, sets: [] })) }); // a week off reads as no goal, never "of 0"
    expect(within(neck()).getByText('Flux · 0 days this week')).toBeTruthy();
  });
});

describe('Body page — patterns (T49)', () => {
  const patterns = () =>
    screen
      .getByRole('heading', { name: 'What moves together' })
      .closest('div.rounded-2xl') as HTMLElement;

  it('under the gate, the count line; over it, the two means', () => {
    page();
    expect(
      within(patterns()).getAllByText(/^Not enough data yet \(\d+ of 14 days\)$/),
    ).toHaveLength(2);
    // 16 days of energy, half on full days at target and half under.
    const checkins = Array.from({ length: 16 }, (_, i) =>
      checkin(day(-i - 1), { energy: i % 2 ? 2 : 4 }),
    );
    const days = checkins.map((c, i) => ({
      day: c.day,
      totals: { cal: 0, proteinG: 0, fatG: 0, carbsG: 0 },
      target: null,
      status: i % 2 ? ('under' as const) : ('hit' as const),
      partial: { flag: null, auto: false, effective: false },
      entryCount: 1,
      steps: null,
    }));
    document.body.innerHTML = '';
    page({ s: read(summary({ checkins, days })) });
    expect(
      within(patterns()).getByText(
        'Energy averaged 4 on days at 85% of the cal target or more (8 days) and 2 on days under it (8 days).',
      ),
    ).toBeTruthy();
    expect(patterns().textContent).not.toMatch(/kcal/i);
  });
});

describe('Body page — check-in charts', () => {
  it('sleep sits on a date axis: a 10-day gap is ten times a 1-day one', () => {
    const checkins = [
      checkin(day(-11), { sleepHours: 7 }),
      checkin(day(-1), { sleepHours: 8 }),
      checkin(day(0), { sleepHours: 6 }),
    ];
    page({ s: read(summary({ checkins })) });
    const chart = screen.getByRole('img', { name: /^Sleep over 30 days, 3 check-ins/ });
    const cx = (d: string) =>
      Number(chart.querySelector(`[data-day="${d}"] circle`)!.getAttribute('cx'));
    expect(cx(day(-1)) - cx(day(-11))).toBeCloseTo((cx(day(0)) - cx(day(-1))) * 10);
  });

  it('the card heads the form once: its own "Check-in" is for screen readers only', () => {
    page();
    const card = screen
      .getByRole('heading', { name: 'Check-in' })
      .closest('div.rounded-2xl') as HTMLElement;
    const shown = within(card)
      .getAllByText('Check-in')
      .filter((e) => !e.classList.contains('sr-only'));
    expect(shown).toHaveLength(1);
    expect(within(card).getByRole('region', { name: 'Check-in' })).toBeTruthy();
  });
});

describe('Body page — reads and tabs (T50)', () => {
  it('a failed summary read shows the error with Retry, never empty charts', async () => {
    const s = read<BodySummary>(undefined, { isError: true });
    const { user } = page({ s });
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Weight' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(s.refetch).toHaveBeenCalled();
  });

  it('the tabs mark Body current at /fuel/body', () => {
    page();
    const nav = screen.getByRole('navigation', { name: 'Fuel' });
    expect(within(nav).getByRole('link', { name: 'Body' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(
      within(nav).getByRole('link', { name: 'Today' }).getAttribute('aria-current'),
    ).toBeNull();
  });
});

// The route over the stub: the hooks, the lazy chunk, the tabs both ways and a write landing in the summary.
describe('Body page — the route (T50)', () => {
  beforeEach(() => globalThis.localStorage?.clear());

  it('renders at /fuel/body, the tabs go both ways, and a weigh-in shows up in the summary', async () => {
    const api = createStubClient({ seed: true, storageKey: `body-route-${Math.random()}` });
    const summary = vi.spyOn(api, 'getBodySummary');
    const { router } = renderApp({ api, path: '/fuel/body' });
    await timersAdopted();
    await screen.findByRole('heading', { name: 'Fuel · Body' });
    await screen.findByRole('heading', { name: 'Weight' });
    // No `to`: the server's day ends the range, so a device clock ahead of it is never refused.
    expect(summary).toHaveBeenCalledWith({});
    const user = userEvent.setup();
    await user.type(lb(), '160.4');
    await user.click(within(weightCard()).getByRole('button', { name: 'Save' }));
    await within(weightCard()).findByText('Saved 160.4 lb for today.');
    // The write's own series goes into the summary: no refetch that could read before the write.
    expect(within(weightCard()).getByText('160.4 lb')).toBeTruthy();
    expect(within(weightCard()).getByRole('button', { name: 'Clear Today' })).toBeTruthy();
    expect(summary).toHaveBeenCalledTimes(1);

    const nav = screen.getByRole('navigation', { name: 'Fuel' });
    await user.click(within(nav).getByRole('link', { name: 'Today' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/fuel'));
    await screen.findByRole('region', { name: 'Day totals' });
    await user.click(
      within(screen.getByRole('navigation', { name: 'Fuel' })).getByRole('link', { name: 'Body' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/fuel/body'));
    await screen.findByRole('heading', { name: 'Weight' });
  });
});
