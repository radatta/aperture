// The run's report: status line first (PASS / FAIL: <codes> / CRASH), then what ran, against which build,
// what it created and what's left. report.md is for reading (Claude reads it, then the screenshots);
// report.json is the same result for tooling.
import { budgetLine } from './budget';
import type { ReasonCode } from './errors';
import type { IosJobSummary } from './ios';
import { isOwnRunNote, type EntryPoint, type RowKind } from './scenario';

// needs-you: the step said so itself (scenario.ts needsYou) — nothing broke, the user has to do something
// first; the scenario's later steps carry it too, since they never ran because of it.
// deferred: a slow step this run didn't take (DEV-CHECK.md → Slow tier) — never silent, never a failure.
export type StepStatus = 'pass' | 'fail' | 'skipped' | 'needs-you' | 'deferred';

export interface StepResult {
  scenario: string;
  step: string;
  title: string;
  status: StepStatus;
  ms: number;
  at?: number; // epoch ms at the step's start, on steps that ran (the read-cost reader's windows: devcheck:cost)
  error?: string;
  note?: string; // needs-you: the reason; deferred: how to run it
  shot?: string;
}

export type RowStatus = 'pass' | 'fail' | 'skipped' | 'off-dev' | 'needs-you' | 'deferred';

export interface RowResult {
  scenario: string;
  row: string;
  entry: EntryPoint;
  kind: RowKind;
  what: string;
  status: RowStatus;
  provenBy: string; // "steps a (ui), b (api)" | "off dev: <file> › <test>" | "needs you: <reason>"
  failedSteps?: string[];
  note?: string; // the off-dev test, the needs-you reason, or why a passing row isn't proven
}

export interface CreatedRecord {
  id: string;
  via: string;
  title?: string;
  final: 'deleted' | 'gone' | 'left';
  lane?: 'iphone'; // the iPhone lane's user made it (lanes.ts); unset: the browser lane's, or a one-user run's
}

// A harness failure with what it said — the deploy wait, a sign-in, the build check, cleanup. A step's failure
// is in its row instead, so STEP_FAILED never appears here.
export interface Failure {
  code: ReasonCode;
  message: string;
}

// The pipeline's phases, ms: the deploy wait, the browser's launch, sign-in and baselines, the scenarios, cleanup.
export interface RunPhases {
  deployWaitMs: number;
  openMs: number;
  setupMs: number;
  stepsMs: number;
  cleanupMs: number;
}

export interface RunResult {
  runId: string;
  startedAt?: number; // epoch ms at the run's start; with phases, the setup and cleanup windows (devcheck:cost)
  tier: string;
  feature: string[]; // scenario ids whose rows are this feature's ([] = none named)
  expectedSha: string;
  scenarioSha?: string; // the commit the scenarios came from — differs from expectedSha on a scenario-only check
  target?: string; // the dev slot the run was on and its origin (DEV-CHECK.md → Dev slots)
  startSha?: string;
  endSha?: string;
  sittingStarts?: number; // the ledger's estimate of today's sitting Starts on this slot, at the run's start (budget.ts)
  dayStart?: number; // the test user's day start the estimate was counted over (absent: budget.ts's default)
  deployUrl?: string;
  status: 'PASS' | 'FAIL' | 'CRASH';
  codes: ReasonCode[];
  failures: Failure[]; // the harness's own failures, with their detail (codes stays the dedup'd list)
  coverage: RowResult[]; // every selected scenario's rows, in order
  steps: StepResult[];
  created: CreatedRecord[];
  swept: string[];
  unrecorded: string[]; // there before the run and unknown to the ledger — reported, never deleted
  appeared?: string[]; // appeared DURING the run, unknown to the ledger — a missed create path; fails the run
  orphanIntents: string[]; // API creates that may have landed without their id — check by hand
  blockedDeletes: string[]; // ledger ids NOT deleted because the server showed parts the ledger doesn't know
  failedDeletes: string[]; // `<id>: <error>` — a removal (still pending, the sweep retries) or read-back that threw; the loop went on
  retried?: string[]; // `<id>: <error> (attempt n of m)` — a dropped connection a removal or read-back was retried after
  earlierOrphans?: string[]; // `<run>: <via> "<title>"` — a killed earlier run's create sent, id never recorded; listed once
  consoleErrors: string[];
  failedLoads: string[]; // every failed load the page saw, in order: `<status|net error> <METHOD> <host/path>` (no query)
  throttled: string[]; // every HTTP 429 the page got, in order: `/api/<method>`, else the path — names what never ran
  leftoversUnknown?: string; // why the run can't say what it left (a lane crashed before its cleanup: lanes.ts crashed)
  injected: string[]; // responses the harness itself served (ctx.intercept): `/api/<method> → <status>|dropped`, `(after the real call)` when forwarded
  shots: string[];
  durationMs: number;
  phases?: RunPhases; // where durationMs went (pipeline.ts); absent from a report written before it
  crash?: string;
  // The iOS Simulator's jobs this run, and — when any iOS row came back "needs you" from the sim — why and how
  // many (the status line and the PR's first line say so: IOS-CHECK.md → Results).
  ios?: { jobs: IosJobSummary[]; unavailable: { reason: string; rows: number } | null };
  // How the run's lanes ran (lanes.ts, DEV-CHECK.md → Two users) and each one's own time; durationMs is the wall.
  // Absent: a one-user run made before lanes, or the local check.
  lanes?: { mode: 'one-user' | 'serial' | 'parallel'; browserMs?: number; iphoneMs?: number };
}

// An own-run scenario's row a full run left for its own run (scenario.ts ownRun): unproven until that run's report.
const isOwed = (x: RowResult) => x.status === 'deferred' && isOwnRunNote(x.note);
const owedRows = (rs: RowResult[]) => rs.map((x) => `${x.scenario}/${x.row}`).join(', ');

const STATUS_DETAIL_MAX = 200;
// `FAIL: <codes>` exactly for a step-only failure (a step's text is in its row; readers match the bare line), then the harness
// failures' detail on one line — their one-liners name their cause, so the code isn't repeated here.
export function statusLine(r: RunResult): string {
  // A PASS that skipped the iPhone checks, or left an own run owed, is never a bare PASS. A FAIL keeps its exact line
  // (readers match it); the report's header carries the iOS line under it, its own list the owed rows.
  if (r.status === 'PASS') {
    const owed = r.coverage.filter(isOwed);
    const not = [
      ...(r.ios?.unavailable ? [iosNotRun(r.ios.unavailable)] : []),
      ...(owed.length ? [`OWED (own run): ${owedRows(owed)}`] : []),
    ];
    if (not.length) return `PASS — ${not.join(' · ')}`;
  }
  if (r.status !== 'FAIL') return r.status;
  const line = `FAIL: ${[...new Set(r.codes)].join(', ')}`;
  if (!r.failures.length) return line;
  const detail = r.failures.map((f) => f.message.replace(/\s*\n\s*/g, ' ').trim()).join(' · ');
  return `${line} — ${detail.length > STATUS_DETAIL_MAX ? `${detail.slice(0, STATUS_DETAIL_MAX - 1)}…` : detail}`;
}

export const iosNotRun = (u: { reason: string; rows: number }) =>
  u.rows
    ? `iOS NOT RUN (${u.reason}): ${u.rows} iPhone row${u.rows === 1 ? '' : 's'} untested`
    : `iOS NOT RUN (${u.reason})`;

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const ROW_LABEL: Record<RowStatus, string> = {
  pass: 'pass',
  fail: 'fail',
  skipped: 'skipped',
  'off-dev': 'off dev',
  'needs-you': 'needs you',
  deferred: 'deferred',
};

const item = (x: RowResult) => `- ${x.scenario}: ${x.what}`;
// A local run's deferral says why (local/skips.ts): the row is dev's to prove.
const deferredItem = (x: RowResult) =>
  x.note?.startsWith('local: ') ? `${item(x)} — ${x.note}` : item(x);
const isUnproven = (x: RowResult) => x.status === 'fail' || x.status === 'skipped';
const counts = (rs: RowResult[], lead = 'Proven on dev') => {
  const n = (...st: RowStatus[]) => rs.filter((x) => st.includes(x.status)).length;
  const owed = rs.filter(isOwed).length;
  return `${lead} **${n('pass')}** · off dev **${n('off-dev')}** · needs you **${n('needs-you')}** · deferred **${n('deferred') - owed}**${owed ? ` · owed **${owed}**` : ''} · not proven **${rs.filter(isUnproven).length}**`;
};
const table = (rs: RowResult[]) => [
  '| Scenario | Row | Kind | Entry | Proven by | Result |',
  '| --- | --- | --- | --- | --- | --- |',
  ...rs.map(
    (x) =>
      `| ${x.scenario} | ${cell(x.what)} | ${x.kind} | ${x.entry} | ${cell(x.provenBy)} | ${isOwed(x) ? 'owed' : ROW_LABEL[x.status]} |`,
  ),
];
function notProven(rs: RowResult[], h: string): string[] {
  const un = rs.filter(isUnproven);
  if (!un.length) return [];
  return [
    '',
    `${h} Not proven on dev`,
    '',
    ...un.map(
      (x) =>
        `${item(x)} — ${x.failedSteps?.length ? `step ${x.failedSteps.join(', ')} failed` : (x.note ?? 'its steps never ran')}`,
    ),
  ];
}
// Slow rows this run didn't take: their own list, so a deferral is never mistaken for a pass.
function deferredList(rs: RowResult[], h: string): string[] {
  const d = rs.filter((x) => x.status === 'deferred' && !isOwed(x));
  if (!d.length) return [];
  return [
    '',
    `${h} Deferred (slow tier)`,
    '',
    '_Not run: the branch touches none of these scenarios’ slow paths and no `--feature` names them. `--tier all` runs them._',
    '',
    ...d.map(deferredItem),
  ];
}

// Own-run rows this full run left: apart from the slow tier's, since for the all-clear they count as unproven until
// their own run's report shows them.
function owedList(rs: RowResult[], h: string): string[] {
  const owed = rs.filter(isOwed);
  if (!owed.length) return [];
  return [
    '',
    `${h} Owed (own run)`,
    '',
    '_**Not proven by this run**, and not covered: each needs its own run’s report before the all-clear (DEV-CHECK.md → Own run)._',
    '',
    ...owed.map((x) => `- ${x.scenario}/${x.row}: ${x.what} — ${x.note}`),
  ];
}

// The two lists report-<branch>.md and the [pr-open] message paste. They stand on a FAIL too, but never without the
// run's verdict beside them.
function pasteLists(rs: RowResult[], h: string, status: RunResult['status']): string[] {
  const done = rs.filter((x) => x.status === 'pass' || x.status === 'off-dev');
  const you = rs.filter((x) => x.status === 'needs-you');
  return [
    '',
    `${h} You don't need to test`,
    '',
    ...(status !== 'PASS'
      ? [`_This run is ${status}: these hold only once a run passes._`, '']
      : []),
    ...(done.length
      ? done.map((x) =>
          x.status === 'off-dev' ? `${item(x)} — covered off dev by ${x.note}` : item(x),
        )
      : ['Nothing yet.']),
    '',
    `${h} Needs you`,
    '',
    ...(you.length ? you.map((x) => `${item(x)} — ${x.note}`) : ['Nothing.']),
  ];
}

// The feature's rows first, so the report says what was proven before how the steps went — and apart from
// every other scenario's, so the paste lists never carry another feature's rows.
function renderCoverage(
  rows: RowResult[],
  status: RunResult['status'],
  feature: string[],
): string[] {
  const lines = ['', '## Feature coverage', ''];
  if (!rows.length) return [...lines, 'No feature rows in this run — smoke proves the harness.'];
  if (!feature.length)
    return [
      ...lines,
      '_No `--feature` named: these rows are every scenario in the run, so there is nothing to paste as “You don’t need to test” / “Needs you” — a branch with no scenario of its own reports “no feature rows”._',
      '',
      counts(rows),
      '',
      ...table(rows),
      ...notProven(rows, '###'),
      ...owedList(rows, '###'),
      ...deferredList(rows, '###'),
    ];
  // selectFeature guarantees each feature scenario ran and declares rows; never paste an empty section anyway.
  const mine = rows.filter((x) => feature.includes(x.scenario));
  if (!mine.length)
    return [
      ...lines,
      `No rows of ${feature.join(', ')} in this run — nothing proven, nothing to paste.`,
    ];
  const others = rows.filter((x) => !feature.includes(x.scenario));
  lines.push(
    `### This feature: ${feature.join(', ')}`,
    '',
    counts(mine),
    '',
    ...table(mine),
    ...notProven(mine, '####'),
    ...owedList(mine, '####'),
    ...deferredList(mine, '####'),
    ...pasteLists(mine, '####', status),
  );
  if (others.length)
    lines.push(
      '',
      '### Other scenarios (regression)',
      '',
      '_Their lists belong to their own features — nothing here is this feature’s paste. A row not proven here is a regression to triage (FEATURE-WORKFLOW.md → phase 9) unless its reason says otherwise._',
      '',
      ...[...new Set(others.map((x) => x.scenario))].map(
        (id) =>
          `- ${id}: ${counts(
            others.filter((x) => x.scenario === id),
            'proven on dev',
          )}`,
      ),
      ...notProven(others, '####'),
      ...owedList(others, '####'),
      ...deferredList(others, '####'),
    );
  return lines;
}

// What the Mac's sim did this run: one line per job, plus the device it ran on.
function renderIos(ios: RunResult['ios']): string[] {
  if (!ios || (!ios.jobs.length && !ios.unavailable)) return [];
  const dev = ios.jobs.find((j) => j.device)?.device;
  return [
    '',
    '## iOS Simulator',
    '',
    ...(ios.unavailable
      ? [`**${iosNotRun(ios.unavailable)}** — IOS-CHECK.md → Failures.`, '']
      : []),
    ...(dev
      ? [
          `${dev.name} · ${dev.runtime ?? '?'} · axe ${dev.axe ?? '?'} · ${dev.xcode ?? 'Xcode ?'} · runner \`${ios.jobs.find((j) => j.runnerVersion)?.runnerVersion?.slice(0, 12) ?? '?'}\``,
          '',
        ]
      : []),
    '| Step | Result | Booted | Signed in | Builds seen |',
    '| --- | --- | --- | --- | --- |',
    ...ios.jobs.map(
      (j) =>
        `| ${j.step} | ${j.status}${j.reason ? ` (${cell(j.reason)})` : ''} | ${j.booted ?? '—'} | ${j.signedIn ?? '—'} | ${j.buildsSeen.join(', ') || '—'} |`,
    ),
  ];
}

// e.g. `Lanes: parallel — browser 531.0s ∥ iPhone user 447.2s · wall 540.3s`; serial lists the iPhone lane first, as it ran.
export function lanesLine(l: NonNullable<RunResult['lanes']>, wallMs: number): string {
  const parts = [
    ...(l.browserMs !== undefined ? [`browser ${sec(l.browserMs)}`] : []),
    ...(l.iphoneMs !== undefined ? [`iPhone user ${sec(l.iphoneMs)}`] : []),
  ];
  if (parts.length < 2)
    return `Lanes: ${l.mode}${parts.length ? ` — ${parts[0]} only` : ''} · wall ${sec(wallMs)}`;
  const sep = l.mode === 'parallel' ? ' ∥ ' : ' then ';
  return `Lanes: ${l.mode} — ${(l.mode === 'serial' ? [...parts].reverse() : parts).join(sep)} · wall ${sec(wallMs)}`;
}

export function renderReport(r: RunResult): string {
  const left = r.created.filter((c) => c.final === 'left');
  const lines = [
    `# Dev check — ${statusLine(r)}`,
    '',
    `Run \`${r.runId}\` · tier ${r.tier}${r.target ? ` · on ${r.target}` : ''} · ${sec(r.durationMs)}`,
    `Build: expected \`${r.expectedSha.slice(0, 7)}\`, start \`${r.startSha?.slice(0, 7) ?? '—'}\`, end \`${r.endSha?.slice(0, 7) ?? '—'}\`${r.deployUrl ? ` · [deploy run](${r.deployUrl})` : ''}${r.scenarioSha && r.scenarioSha !== r.expectedSha ? ` · scenarios from \`${r.scenarioSha.slice(0, 7)}${r.scenarioSha.endsWith('-dirty') ? '-dirty' : ''}\`` : ''}`,
    `Leftovers: **${left.length}**${left.length ? ` (${left.map((c) => c.id).join(', ')})` : ''}${r.leftoversUnknown ? ` · **unknown** besides: ${r.leftoversUnknown}` : ''}`,
  ];
  if (r.lanes) lines.push(lanesLine(r.lanes, r.durationMs));
  if (r.sittingStarts !== undefined) lines.push(budgetLine(r.sittingStarts, r.dayStart));
  if (r.failures.length)
    lines.push('', ...r.failures.map((f) => `**Failed:** ${f.code} — ${f.message}`));
  if (r.crash) lines.push('', `**Crash:** ${r.crash}`);
  // On a FAIL the status line stays exact, so the iPhone line stands under it instead.
  if (r.status !== 'PASS' && r.ios?.unavailable)
    lines.push('', `**${iosNotRun(r.ios.unavailable)}**`);
  lines.push(...renderCoverage(r.coverage, r.status, r.feature));
  lines.push(
    '',
    '## Steps',
    '',
    '| Scenario | Step | Result | Time | Detail |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const s of r.steps)
    lines.push(
      `| ${s.scenario} | ${cell(s.title)} | ${s.status === 'needs-you' ? 'needs you' : s.status} | ${sec(s.ms)} | ${cell(s.error ?? s.note ?? '')}${s.shot ? ` ![](shots/${s.shot})` : ''} |`,
    );
  lines.push(...renderIos(r.ios));
  lines.push('', '## Data', '');
  if (!r.created.length) lines.push('Created nothing.');
  for (const c of r.created)
    lines.push(
      `- \`${c.id}\` via ${c.via}${c.title ? ` — ${c.title}` : ''}${c.lane ? ' (iPhone user)' : ''} → **${c.final}**`,
    );
  if (r.swept.length) lines.push(`- Swept from earlier runs: ${r.swept.join(', ')}`);
  if (r.unrecorded.length)
    lines.push(
      `- **Not in the ledger** (reported, never deleted — check by hand): ${r.unrecorded.join(', ')}`,
    );
  if (r.appeared?.length)
    lines.push(
      `- **Appeared during the run, not in the ledger** (a create path the recorder missed, or a targets version the ledger had deleted — not deleted): ${r.appeared.join(', ')}`,
    );
  if (r.blockedDeletes.length)
    lines.push(
      `- **Not deleted — it has parts the ledger doesn't know** (a delete would cascade into them): ${r.blockedDeletes.join('; ')}`,
    );
  if (r.failedDeletes.length)
    lines.push(
      `- **Removal or read-back threw** (the rest were still cleaned; a failed removal stays pending for the next run's sweep): ${r.failedDeletes.join('; ')}`,
    );
  if (r.orphanIntents.length)
    lines.push(
      `- **Possible leak** (create sent, id never recorded): ${r.orphanIntents.join('; ')}`,
    );
  if (r.earlierOrphans?.length)
    lines.push(
      `- **Possible leak from a killed earlier run** (create sent, id never recorded — check by hand; listed once): ${r.earlierOrphans.join('; ')}`,
    );
  if (r.retried?.length)
    lines.push(
      `- Retried after a dropped connection (each then went through, or is listed as threw above): ${r.retried.join('; ')}`,
    );
  lines.push(
    '',
    '## Console errors',
    '',
    ...(r.consoleErrors.length ? r.consoleErrors.map((e) => `- ${cell(e)}`) : ['None.']),
  );
  // What the console's URL-less "Failed to load resource" lines were: each failed response or dropped request.
  lines.push(
    '',
    '## Failed loads',
    '',
    ...(r.failedLoads.length ? r.failedLoads.map((f) => `- \`${cell(f)}\``) : ['None.']),
  );
  // A 429 is Lambda refusing to start the function, so the call never ran (docs/ops/DEV-CHECK.md → Throttles (429)). Chromium's
  // console line for it carries no URL; this names each one.
  lines.push(
    '',
    '## Throttled (429)',
    '',
    // Both users' load lands on one stage's reserved concurrency (DEV-CHECK.md → Two users): say so beside a 429.
    ...(r.throttled.length && r.lanes?.mode === 'parallel' && r.lanes.iphoneMs !== undefined
      ? [
          '_The lanes ran side by side: a 429 here may be the two users’ load together — rerun without DEVCHECK_LANES (serial) to tell._',
          '',
        ]
      : []),
    ...(r.throttled.length ? r.throttled.map((t) => `- \`${cell(t)}\``) : ['None.']),
  );
  // A scenario's own injected responses (ctx.intercept) — kept apart from real throttles, so neither reads as the other.
  lines.push(
    '',
    '## Injected by the harness',
    '',
    ...(r.injected.length ? r.injected.map((t) => `- \`${cell(t)}\``) : ['None.']),
  );
  lines.push(
    '',
    '## Screenshots',
    '',
    ...(r.shots.length ? r.shots.map((s) => `- [${s}](shots/${s})`) : ['None.']),
  );
  return lines.join('\n') + '\n';
}
