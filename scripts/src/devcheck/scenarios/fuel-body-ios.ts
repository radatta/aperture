// The Body page's weight field on the Simulator (docs/areas/fuel/body.md → The Body page): iOS Safari zooms the page on
// focus into a field under 16 px, which headless Chromium never shows. Home → Fuel → the Body tab, a tap on the lb
// field, the field found again with the keyboard up: no zoom (`sameWidthAs`), above the keyboard, and a screenshot of
// the charts in their cards. The sim never taps Save: the only writes are the API seed's three past weigh-ins in the
// iPhone lane's partition, ledgered and emptied at cleanup. `nav` has no Fuel tab, so Home's Fuel card is the way in;
// Home is pinned to Morning, where that card sits second, and the closing relaunch drops the pin (it isn't kept).
import type { IosOp } from '../../mailroom/sim';
import type { Scenario } from '../scenario';
import { appDay, shared } from './fuel-body';
import { FUEL_BODY_IOS_PATHS } from './ios-paths';

const BODY_KG: IosOp[] = [
  { op: 'launch' },
  { op: 'signIn' },
  { op: 'expect', signedIn: true },
  { op: 'readBuild' },
  { op: 'expectBuild' }, // the build under test, not a cached one: this row is about its CSS
  { op: 'nav', tab: 'Home' },
  // The header's mode switch: Auto, Morning, Day, Night icons at y 96.
  { op: 'tap', label: 'Morning', near: { x: 323, y: 96 }, radius: 20 },
  { op: 'wait', s: 2 },
  // The card's link reads "Fuel · …" (labels take no "·"; a prefix matches); the weigh-in line below it starts the same.
  { op: 'tap', label: 'Fuel', scan: { x: 120, from: 330, to: 800 }, role: 'AXLink' },
  { op: 'wait', s: 3 },
  { op: 'tap', label: 'Body', scan: { x: 120, from: 200, to: 440 }, role: 'AXLink' },
  { op: 'wait', s: 3 },
  { op: 'shot', name: 'body-top' },
  // Down first: the field's frame with the keyboard down is the width the zoom check compares against.
  { op: 'find', label: 'lb', scan: { x: 80, from: 200, to: 790 }, role: 'AXTextField', as: 'kg0' },
  { op: 'tap', label: 'lb', scan: { x: 80, from: 200, to: 790 }, role: 'AXTextField' },
  { op: 'wait', s: 2 },
  // A page field: iOS scrolls it into view, so it is found again by a scan (IOS-CHECK.md → Probe check).
  { op: 'find', label: 'lb', scan: { x: 80, from: 120, to: 690 }, role: 'AXTextField', as: 'kg' },
  { op: 'expect', as: 'kg', aboveKeyboard: true },
  { op: 'expect', as: 'kg', sameWidthAs: 'kg0' },
  { op: 'shot', name: 'body-kg-focused' },
  { op: 'blur' },
  { op: 'scroll', dir: 'down', pt: 500 },
  { op: 'shot', name: 'body-neck' },
  { op: 'scroll', dir: 'down', pt: 500 },
  { op: 'shot', name: 'body-movement' },
  // The Morning pin lives in memory only: a relaunch puts Home back on the clock for whatever runs next.
  { op: 'kill', method: 'terminate' },
  { op: 'launch' },
];

export const fuelBodyIos: Scenario = {
  id: 'fuel-body-ios',
  title: 'The Body page’s weight field on the Simulator: no zoom, above the keyboard',
  tiers: ['full'],
  user: 'iphone',
  order: 386, // just after fuel-body (385); in the iPhone lane
  slowPaths: FUEL_BODY_IOS_PATHS,
  rows: [
    {
      id: 'iphone-body-kg',
      entry: 'ios',
      kind: 'nominal',
      what: 'The Body page in the iPhone PWA: tapping the weight field doesn’t zoom the page and the field stays above the keyboard; screenshots of the charts',
    },
  ],
  steps: [
    {
      id: 'seed',
      entry: 'api',
      cost: 'slow',
      title: 'Three past weigh-ins, so the weight chart draws (API)',
      async run(ctx) {
        // The app day by the shared helpers, as fuel-body's seeds are, so a DST change can't shift a seed.
        const [today, S] = await Promise.all([appDay(ctx), shared()]);
        for (const [n, kg] of [
          [20, 74],
          [15, 73.5],
          [10, 73],
        ] as const)
          await ctx.api.writes.setWeighIn(S.addDays(today, -n), { kg });
      },
    },
    {
      id: 'body-kg',
      entry: 'ios',
      cost: 'slow',
      proves: ['iphone-body-kg'],
      title:
        'On the Simulator: Home → Fuel → Body, tap the weight field: no zoom, above the keyboard',
      async run(ctx) {
        await ctx.ios.run('body-kg', BODY_KG);
      },
    },
  ],
};
