import { describe, expect, it } from 'vitest';
import { renderReport, statusLine, type RowResult, type RunResult } from './report';
import { ownRunNote } from './scenario';

const base: RunResult = {
  runId: '2026-10-13T12-00-00-full',
  tier: 'full',
  expectedSha: 'a'.repeat(40),
  startSha: 'a'.repeat(40),
  endSha: 'a'.repeat(40),
  status: 'PASS',
  codes: [],
  failures: [],
  feature: [],
  coverage: [],
  steps: [{ scenario: 'smoke', step: 'home', title: 'Home renders', status: 'pass', ms: 1200 }],
  created: [{ id: 't1', via: 'ui:createTask', final: 'deleted' }],
  swept: [],
  unrecorded: [],
  orphanIntents: [],
  blockedDeletes: [],
  failedDeletes: [],
  consoleErrors: [],
  injected: [],
  throttled: [],
  failedLoads: [],
  shots: ['smoke-home-home-light.png'],
  durationMs: 61_000,
};

describe('report', () => {
  it('heads the report with the sitting budget estimate when the run took one', () => {
    expect(renderReport({ ...base, sittingStarts: 7 })).toContain(
      '\nSitting starts today (ledger estimate): ~7 of 1000, resets 04:00 PT\n',
    );
    expect(renderReport({ ...base, sittingStarts: 7, dayStart: 6 })).toContain(
      'resets 06:00 PT', // the test user's own day start
    );
    expect(renderReport(base)).not.toContain('Sitting starts today');
  });

  it('a needs-you step reads "needs you" with its reason in the steps table', () => {
    const md = renderReport({
      ...base,
      steps: [
        {
          scenario: 'fin',
          step: 'fixture',
          title: 'Bank linked',
          status: 'needs-you',
          ms: 10,
          note: 'link it',
        },
        {
          scenario: 'fin',
          step: 'rows',
          title: 'Rows',
          status: 'needs-you',
          ms: 0,
          note: 'link it',
        },
      ],
    });
    expect(md).toContain('| fin | Bank linked | needs you | 0.0s | link it |');
    expect(md).toContain('| fin | Rows | needs you | 0.0s | link it |');
  });

  it('lists cleanup retries and a killed earlier run’s possible leaks under Data, and neither when none', () => {
    const md = renderReport({
      ...base,
      retried: ['01A: terminated (attempt 1 of 3)'],
      earlierOrphans: ['2026-11-17T20-27-12-full: api:createTask "devcheck x"'],
    });
    expect(md).toContain(
      '- Retried after a dropped connection (each then went through, or is listed as threw above): 01A: terminated (attempt 1 of 3)',
    );
    expect(md).toContain(
      '- **Possible leak from a killed earlier run** (create sent, id never recorded — check by hand; listed once): 2026-11-17T20-27-12-full: api:createTask "devcheck x"',
    );
    for (const r of [base, { ...base, retried: [], earlierOrphans: [] }]) {
      expect(renderReport(r)).not.toContain('Retried after');
      expect(renderReport(r)).not.toContain('killed earlier run');
    }
  });

  it('leads with the status line', () => {
    expect(renderReport(base).split('\n')[0]).toBe('# Dev check — PASS');
    expect(
      statusLine({ ...base, status: 'FAIL', codes: ['STEP_FAILED', 'LEFTOVERS', 'STEP_FAILED'] }),
    ).toBe('FAIL: STEP_FAILED, LEFTOVERS');
  });

  it("keeps a harness failure's detail on the status line and in a Failed line; a step-only FAIL does not change", () => {
    const r: RunResult = {
      ...base,
      status: 'FAIL',
      codes: ['DEPLOY_NOT_FOUND'],
      failures: [
        { code: 'DEPLOY_NOT_FOUND', message: 'no dev deploy for 0000000 (latest dispatch: x)' },
      ],
    };
    expect(statusLine(r)).toBe(
      'FAIL: DEPLOY_NOT_FOUND — no dev deploy for 0000000 (latest dispatch: x)',
    );
    expect(renderReport(r)).toContain(
      '\nLeftovers: **0**\n\n**Failed:** DEPLOY_NOT_FOUND — no dev deploy for 0000000 (latest dispatch: x)\n',
    );
    // Several: each in its own Failed line, all on the status line, newlines collapsed, 200 chars at most.
    const two: RunResult = {
      ...base,
      status: 'FAIL',
      codes: ['STEP_FAILED', 'LEFTOVERS', 'DEV_CHANGED_MID_RUN'],
      failures: [
        { code: 'LEFTOVERS', message: `left: ${'t'.repeat(190)}` },
        { code: 'DEV_CHANGED_MID_RUN', message: 'end build bbbbbbb\n≠ start aaaaaaa' },
      ],
    };
    const line = statusLine(two);
    expect(line.startsWith('FAIL: STEP_FAILED, LEFTOVERS, DEV_CHANGED_MID_RUN — left: tttt')).toBe(
      true,
    );
    expect(line.endsWith('…')).toBe(true);
    expect(line.length).toBe('FAIL: STEP_FAILED, LEFTOVERS, DEV_CHANGED_MID_RUN — '.length + 200);
    expect(statusLine({ ...two, failures: two.failures.slice(1) })).toBe(
      'FAIL: STEP_FAILED, LEFTOVERS, DEV_CHANGED_MID_RUN — end build bbbbbbb ≠ start aaaaaaa',
    );
    expect(renderReport(two)).toContain('**Failed:** LEFTOVERS — left: ttt');
    expect(renderReport(two)).toContain(
      '\n**Failed:** DEV_CHANGED_MID_RUN — end build bbbbbbb\n≠ start aaaaaaa\n',
    );
    // A step-only failure never has a Failed line, and its status line stays the bare, matchable `FAIL: STEP_FAILED`.
    const step: RunResult = { ...base, status: 'FAIL', codes: ['STEP_FAILED'] };
    expect(statusLine(step)).toBe('FAIL: STEP_FAILED');
    expect(renderReport(step)).not.toContain('**Failed:**');
    // CRASH keeps its word on the status line; a failure before the crash still gets its line.
    expect(statusLine({ ...r, status: 'CRASH', crash: 'boom' })).toBe('CRASH');
    expect(renderReport({ ...r, status: 'CRASH', crash: 'boom' })).toContain(
      '**Failed:** DEPLOY_NOT_FOUND — no dev deploy for 0000000 (latest dispatch: x)\n\n**Crash:** boom\n',
    );
  });

  it('names every throttled call, which the console lines cannot', () => {
    const md = renderReport({
      ...base,
      consoleErrors: ['Failed to load resource: the server responded with a status of 429 ()'],
      injected: [],
      throttled: ['/api/listTasks', '/api/getDay'],
    });
    expect(md).toContain('## Throttled (429)\n\n- `/api/listTasks`\n- `/api/getDay`\n');
  });

  it('lists each failed load beside the console errors', () => {
    const md = renderReport({
      ...base,
      consoleErrors: ['Failed to load resource: the server responded with a status of 400 ()'],
      failedLoads: ['400 POST dev.aperture.rahuldatta.dev/api/listTasks'],
    });
    expect(md).toContain(
      '## Console errors\n\n- Failed to load resource: the server responded with a status of 400 ()\n\n## Failed loads\n\n- `400 POST dev.aperture.rahuldatta.dev/api/listTasks`\n\n## Throttled (429)',
    );
  });

  it('names the dev slot the run was on, when it has one', () => {
    expect(
      renderReport({ ...base, target: 'devb (https://devb.aperture.rahuldatta.dev)' }),
    ).toContain(
      'Run `2026-10-13T12-00-00-full` · tier full · on devb (https://devb.aperture.rahuldatta.dev) · 61.0s\n',
    );
  });

  it('renders a pass', () => {
    expect(renderReport(base)).toMatchInlineSnapshot(`
      "# Dev check — PASS

      Run \`2026-10-13T12-00-00-full\` · tier full · 61.0s
      Build: expected \`aaaaaaa\`, start \`aaaaaaa\`, end \`aaaaaaa\`
      Leftovers: **0**

      ## Feature coverage

      No feature rows in this run — smoke proves the harness.

      ## Steps

      | Scenario | Step | Result | Time | Detail |
      | --- | --- | --- | --- | --- |
      | smoke | Home renders | pass | 1.2s |  |

      ## Data

      - \`t1\` via ui:createTask → **deleted**

      ## Console errors

      None.

      ## Failed loads

      None.

      ## Throttled (429)

      None.

      ## Injected by the harness

      None.

      ## Screenshots

      - [smoke-home-home-light.png](shots/smoke-home-home-light.png)
      "
    `);
  });

  it('shows failures, leftovers, unrecorded tasks and pipes escaped', () => {
    const md = renderReport({
      ...base,
      status: 'FAIL',
      codes: ['STEP_FAILED', 'LEFTOVERS'],
      steps: [
        {
          scenario: 'cap',
          step: 's',
          title: 'a | b',
          status: 'fail',
          ms: 10,
          error: 'no\nmatch',
          shot: 'x.png',
        },
      ],
      created: [{ id: 't9', via: 'ui:createTask', final: 'left' }],
      unrecorded: ['u1'],
    });
    expect(md).toContain('# Dev check — FAIL: STEP_FAILED, LEFTOVERS');
    expect(md).toContain('Leftovers: **1** (t9)');
    expect(md).toContain('| cap | a \\| b | fail | 0.0s | no match ![](shots/x.png) |');
    expect(md).toContain('**Not in the ledger** (reported, never deleted — check by hand): u1');
  });

  describe('feature coverage', () => {
    const row = (over: Partial<RowResult>): RowResult => ({
      scenario: 'ad',
      row: 'r',
      entry: 'ui',
      kind: 'nominal',
      what: 'Delete',
      status: 'pass',
      provenBy: 'steps del (ui)',
      ...over,
    });
    const feat = { ...base, feature: ['ad'] };
    const NO_LIST_HEADINGS = /^#+ (You don't need to test|Needs you)$/m;
    const pv = [
      row({ scenario: 'pv', row: 'p1', what: 'PV pass' }),
      row({ scenario: 'pv', row: 'p2', status: 'needs-you', what: 'PV camera', note: 'camera' }),
      row({ scenario: 'pv', row: 'p3', status: 'fail', what: 'PV esc', failedSteps: ['x'] }),
    ];
    const rows = [
      row({ what: 'Delete | Cancel' }),
      row({
        row: 'o',
        kind: 'edge',
        status: 'off-dev',
        what: 'S3 fails',
        provenBy: 'off dev: a.test.ts › says so',
        note: 'a.test.ts › says so',
      }),
      row({
        row: 'y',
        entry: 'mcp',
        status: 'needs-you',
        what: 'MCP delete',
        provenBy: 'needs you: next PR',
        note: 'next PR',
      }),
    ];

    it('leads with the table, before the steps, pipes escaped', () => {
      const md = renderReport({ ...feat, coverage: rows });
      expect(md.indexOf('## Feature coverage')).toBeLessThan(md.indexOf('## Steps'));
      expect(md).toContain(
        'Proven on dev **1** · off dev **1** · needs you **1** · deferred **0** · not proven **0**',
      );
      expect(md).toContain('| ad | Delete \\| Cancel | nominal | ui | steps del (ui) | pass |');
      expect(md).toContain(
        '| ad | S3 fails | edge | ui | off dev: a.test.ts › says so | off dev |',
      );
      expect(md).not.toContain('### Not proven on dev');
    });

    it('lists what the user need not test (off dev annotated) and what needs them', () => {
      const md = renderReport({ ...feat, coverage: rows });
      expect(md).toContain(
        "#### You don't need to test\n\n- ad: Delete | Cancel\n- ad: S3 fails — covered off dev by a.test.ts › says so\n",
      );
      expect(md).toContain('#### Needs you\n\n- ad: MCP delete — next PR\n');
    });

    it('names what was not proven, and the step that failed', () => {
      const md = renderReport({
        ...feat,
        coverage: [
          row({ status: 'fail', failedSteps: ['del'] }),
          row({ row: 's', status: 'skipped', what: 'Reload' }),
        ],
      });
      expect(md).toContain('not proven **2**');
      expect(md).toContain(
        '#### Not proven on dev\n\n- ad: Delete — step del failed\n- ad: Reload — its steps never ran\n',
      );
      expect(md).toContain("#### You don't need to test\n\nNothing yet.");
    });

    it('a FAIL run’s lists carry its verdict; a build change mid-run names why a row is unproven', () => {
      const md = renderReport({
        ...feat,
        status: 'FAIL',
        codes: ['DEV_CHANGED_MID_RUN'],
        coverage: [row({ status: 'skipped', note: 'dev’s build changed mid-run' })],
      });
      expect(md).toContain('- ad: Delete — dev’s build changed mid-run');
      expect(md).toContain('_This run is FAIL: these hold only once a run passes._');
      expect(renderReport({ ...feat, coverage: rows })).not.toContain('_This run is');
    });

    it('the FAIL verdict sits only in this feature’s lists — never under Other or without a feature', () => {
      const md = renderReport({ ...feat, status: 'FAIL', coverage: [...rows, ...pv] });
      expect(md.split('_This run is FAIL').length - 1).toBe(1);
      expect(md.indexOf('_This run is FAIL')).toBeLessThan(md.indexOf('### Other'));
      expect(renderReport({ ...base, status: 'FAIL', coverage: rows })).not.toContain(
        '_This run is',
      );
    });

    it('a feature with no rows in the run pastes nothing', () => {
      const md = renderReport({ ...base, feature: ['zz'], coverage: rows });
      expect(md).toContain('No rows of zz in this run — nothing proven, nothing to paste.');
      expect(md).not.toMatch(NO_LIST_HEADINGS);
    });

    it('heads the feature’s rows with its name', () => {
      expect(renderReport({ ...feat, coverage: rows })).toContain(
        '## Feature coverage\n\n### This feature: ad\n\nProven on dev **1**',
      );
    });

    it('without a feature there are no paste lists — the note, the table and Not proven only', () => {
      const md = renderReport({
        ...base,
        coverage: [...rows, row({ row: 'f', status: 'fail', failedSteps: ['x'] })],
      });
      expect(md).toContain('_No `--feature` named: these rows are every scenario in the run');
      expect(md).toContain('| ad | Delete \\| Cancel |');
      expect(md).toContain('### Not proven on dev\n\n- ad: Delete — step x failed');
      expect(md).not.toMatch(NO_LIST_HEADINGS);
    });

    it('other scenarios collapse to counts and Not proven, and never into the feature’s lists', () => {
      const md = renderReport({ ...feat, coverage: [...rows, ...pv] });
      expect(md).toContain('### Other scenarios (regression)');
      expect(md).toContain(
        '- pv: proven on dev **1** · off dev **0** · needs you **1** · deferred **0** · not proven **1**',
      );
      expect(md).toContain('#### Not proven on dev\n\n- pv: PV esc — step x failed');
      const mine = md.slice(md.indexOf('### This feature'), md.indexOf('### Other'));
      expect(mine).not.toContain('pv:');
      expect(md).not.toContain('| pv |');
      expect(md.indexOf('### This feature')).toBeLessThan(md.indexOf('### Other'));
    });

    it('no Other scenarios block when only the feature ran', () => {
      expect(renderReport({ ...feat, coverage: rows })).not.toContain('### Other scenarios');
    });

    it('names the scenarios’ commit only when it differs from the build', () => {
      expect(renderReport({ ...base, scenarioSha: base.expectedSha })).not.toContain(
        'scenarios from',
      );
      expect(renderReport({ ...base, scenarioSha: 'b'.repeat(40) })).toContain(
        'end `aaaaaaa` · scenarios from `bbbbbbb`',
      );
      expect(renderReport({ ...base, scenarioSha: `${'a'.repeat(40)}-dirty` })).toContain(
        'scenarios from `aaaaaaa-dirty`',
      );
    });
  });

  describe('slow tier and the iOS sim', () => {
    const rowOf = (
      scenario: string,
      row: string,
      status: RowResult['status'],
      note?: string,
    ): RowResult => ({
      scenario,
      row,
      entry: 'ios',
      kind: 'nominal',
      what: `${row} what`,
      status,
      provenBy: 'steps w (ios)',
      ...(note ? { note } : {}),
    });

    it('deferred rows get their own list, count, and never land in the paste lists or Not proven', () => {
      const md = renderReport({
        ...base,
        feature: ['feat'],
        coverage: [
          rowOf('feat', 'a', 'pass'),
          rowOf('feat', 'b', 'deferred', 'slow tier'),
          rowOf('other', 'c', 'deferred', 'slow tier'),
        ],
      });
      expect(md).toContain(
        'Proven on dev **1** · off dev **0** · needs you **0** · deferred **1** · not proven **0**',
      );
      expect(md).toContain(
        '#### Deferred (slow tier)\n\n_Not run: the branch touches none of these scenarios’ slow paths and no `--feature` names them. `--tier all` runs them._\n\n- feat: b what',
      );
      expect(md).toContain('- other: c what');
      const paste = md.slice(md.indexOf("#### You don't need to test"));
      expect(paste).not.toContain('b what');
      expect(md).not.toContain('Not proven on dev');
    });

    it('an owed own-run row is listed by name with its command and makes the PASS line say so, never under Deferred or the proven list', () => {
      const r: RunResult = {
        ...base,
        feature: ['feat'],
        coverage: [
          rowOf('feat', 'a', 'pass'),
          rowOf('feat', 'fire', 'deferred', ownRunNote('feat')),
          rowOf('feat', 'b', 'deferred', 'slow tier'),
        ],
      };
      expect(statusLine(r)).toBe('PASS — OWED (own run): feat/fire');
      const md = renderReport(r);
      expect(md).toContain('# Dev check — PASS — OWED (own run): feat/fire');
      expect(md).toContain(
        'Proven on dev **1** · off dev **0** · needs you **0** · deferred **1** · owed **1** · not proven **0**',
      );
      const owed = md.slice(md.indexOf('#### Owed (own run)'), md.indexOf('#### Deferred'));
      expect(owed).toContain(
        '- feat/fire: fire what — own run: not proven by this run — pnpm devcheck --tier delta --scenario feat --feature feat',
      );
      expect(owed).not.toContain('b what');
      const rest = md.slice(md.indexOf('#### Deferred'));
      expect(rest).toContain('- feat: b what');
      expect(rest).not.toContain('fire what');
      // Both at once: neither hides the other. A FAIL keeps its exact line.
      const ios = { jobs: [], unavailable: { reason: 'MAC_UNREACHABLE', rows: 1 } };
      expect(statusLine({ ...r, ios })).toBe(
        'PASS — iOS NOT RUN (MAC_UNREACHABLE): 1 iPhone row untested · OWED (own run): feat/fire',
      );
      expect(statusLine({ ...r, status: 'FAIL', codes: ['STEP_FAILED'] })).toBe(
        'FAIL: STEP_FAILED',
      );
    });

    it('a PASS with iOS rows the sim couldn’t prove says so in the status line and an iOS section', () => {
      const r: RunResult = {
        ...base,
        ios: {
          jobs: [
            {
              id: 'j1',
              step: 'launch',
              status: 'pass',
              reason: null,
              booted: 'warm',
              signedIn: 'already',
              buildsSeen: ['aaaaaaa'],
              device: {
                name: 'aperture-devcheck',
                udid: 'U',
                runtime: 'iOS 27.0',
                axe: '1.8.0',
                xcode: 'Xcode 27.2',
              },
              runnerVersion: 'abcdef1234567890',
            },
            {
              id: 'j2',
              step: 'capture',
              status: 'unavailable',
              reason: 'SIM_UNAVAILABLE/KEYBOARD_SETUP',
              buildsSeen: [],
            },
          ],
          unavailable: { reason: 'SIM_UNAVAILABLE/KEYBOARD_SETUP', rows: 1 },
        },
      };
      expect(statusLine(r)).toBe(
        'PASS — iOS NOT RUN (SIM_UNAVAILABLE/KEYBOARD_SETUP): 1 iPhone row untested',
      );
      const md = renderReport(r);
      expect(md.split('\n')[0]).toBe(
        '# Dev check — PASS — iOS NOT RUN (SIM_UNAVAILABLE/KEYBOARD_SETUP): 1 iPhone row untested',
      );
      expect(md).toContain('## iOS Simulator');
      expect(md).toContain(
        'aperture-devcheck · iOS 27.0 · axe 1.8.0 · Xcode 27.2 · runner `abcdef123456`',
      );
      expect(md).toContain('| launch | pass | warm | already | aaaaaaa |');
      expect(md).toContain(
        '| capture | unavailable (SIM_UNAVAILABLE/KEYBOARD_SETUP) | — | — | — |',
      );
    });

    it('a FAIL keeps its exact status line; the iOS line stands under the header', () => {
      const r: RunResult = {
        ...base,
        status: 'FAIL',
        codes: ['STEP_FAILED'],
        ios: { jobs: [], unavailable: { reason: 'MAC_UNREACHABLE', rows: 14 } },
      };
      expect(statusLine(r)).toBe('FAIL: STEP_FAILED');
      expect(renderReport(r)).toContain(
        '**iOS NOT RUN (MAC_UNREACHABLE): 14 iPhone rows untested**',
      );
    });

    it('no iOS section when the run had no sim at all', () => {
      expect(renderReport(base)).not.toContain('## iOS Simulator');
      expect(renderReport({ ...base, ios: { jobs: [], unavailable: null } })).not.toContain(
        '## iOS Simulator',
      );
    });
  });
});
