// `pnpm board retro`: what limited throughput over a window, with numbers (docs/ops/SESSION-BOARD.md → Retro). Pure:
// retro-read.ts reads the files and gh and writes the report; this turns parsed rows into sections, ranks the
// constraints and renders the report and the summary. Same rows, same window → the same bytes: no clock, no mtime.
import { paceReasons, type PaceLimits } from '../lane/pace.ts';
import type { PhaseLogRow } from '../usage/phaselog.ts';
import { freshReadings, ticks, type MeterRow } from '../usage/meter.ts';
import type { EstRow } from '../usage/ledger.ts';
import { barriers, pct, plausibleCores } from './rollup.ts';
import type { Pr } from './tower/prs.ts';

export const DEFAULT_SINCE = '3d';
export const DUE_AFTER_MS = 48 * 3600e3; // the next retro: 2–3 days out (the hub may pick up to 72 h)
export const TICK_GAP_SEC = 300; // a sample further than this from the one before it covers nothing: unmeasured
export const SAT_CORES_FALLBACK = 7.5; // only when the pace limits give none
export const CTX_HIGH_PCT = 80;
export const MIN_RANK_H = 0.05; // under this a candidate prints as 0 h, so it never ranks
const H = 3600e3;
const DAY = 86400e3;

export type Win = { since: number; until: number };

// `Nd` (N × 24 h before until), a bare local date (local midnight), or a full ISO instant. Throws on anything else.
export function parseWhen(s: string, until: number | null, flag: string): number {
  const d = /^(\d{1,3})d$/.exec(s);
  if (d) {
    if (until === null) throw new Error(`--${flag} ${s}: Nd only counts back from --until`);
    return until - Number(d[1]) * DAY;
  }
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (b) {
    const [y, m, dd] = [Number(b[1]), Number(b[2]), Number(b[3])];
    const t = new Date(y, m - 1, dd);
    if (t.getFullYear() !== y || t.getMonth() !== m - 1 || t.getDate() !== dd)
      throw new Error(`--${flag} ${s}: not a real date`);
    return t.getTime();
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`--${flag} ${s}: want Nd, YYYY-MM-DD (local) or an ISO time with a zone`);
}

export function parseWindow(
  since: string | undefined,
  until: string | undefined,
  now: number,
): Win {
  const u = until === undefined ? now : parseWhen(until, null, 'until');
  const s = parseWhen(since ?? DEFAULT_SINCE, u, 'since');
  if (s >= u) throw new Error('--since must be before --until');
  return { since: s, until: u };
}

const ymd = (d: Date, utc: boolean) =>
  utc
    ? d.toISOString().slice(0, 10)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Every file day name that can hold a row of the window: one day either side, in UTC (events, samples) and local
// (vm-pace, ctx, meter) naming. Rows are kept by their own time, so an extra day costs a read, never a number (a
// hold with no release row taken before the days read is the exception: NOT_MEASURED).
export function dayNames(w: Win): string[] {
  const out = new Set<string>();
  for (let t = w.since - DAY; t <= w.until + DAY; t += 6 * H)
    for (const utc of [true, false]) out.add(ymd(new Date(t), utc));
  return [...out].sort();
}

export const localStamp = (t: number) => {
  const d = new Date(t);
  return `${ymd(d, false)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
export const isoSec = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const reportName = (w: Win) => `retro-${ymd(new Date(w.until), false)}.md`;

// ---- intervals ----

export type Iv = [number, number];
export function union(ivs: Iv[]): Iv[] {
  const s = ivs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Iv[] = [];
  for (const [a, b] of s) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
export const clip = (ivs: Iv[], w: Win): Iv[] =>
  ivs.map(([a, b]): Iv => [Math.max(a, w.since), Math.min(b, w.until)]).filter(([a, b]) => b > a);
export const total = (ivs: Iv[]) => ivs.reduce((n, [a, b]) => n + b - a, 0);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const hrs = (ms: number) => r1(ms / H);
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const time = (x: unknown) => (typeof x === 'string' ? Date.parse(x) : NaN);

// ---- inputs ----

// queue.json asks as tower/queue.ts parses them (epoch ms)
export type Ask = { id: string; asked: number | null; status: string; answeredAt: number | null };
export type Review = { lane: string; files: string[] | null; from: 'live' | 'archive' | null };
export type Report = { lane: string; text: string | null };
export type Inputs = {
  w: Win;
  samples: unknown[];
  events: unknown[];
  pace: unknown[];
  ctx: unknown[];
  paceLimits: PaceLimits;
  openWaitMs: number; // bot/lock-events.ts OPEN_WAIT_MS: a wait with no row this long is abandoned
  lockTtlMs: number; // bot/lock.ts TTL_MS: a hold with no release row reads busy this long, then unreleased
  hardPct: number;
  phases: PhaseLogRow[];
  asks: Ask[] | null; // null: queue.json missing or unreadable
  prs: { list: Pr[]; limitHit: boolean } | { error: string } | null; // null: --no-gh
  reviews: Review[];
  reports: Report[];
  meter: MeterRow[] | null; // null: no meter files
  ledger: EstRow[];
  skipped: Record<string, number>; // lines that didn't parse, per series
};

// ---- sections ----

export type Row = [string, string, string]; // what, number, source
export type Candidate = { key: string; hours: number; unit: 'wall-h' | 'lane-h'; text: string };
export type Section = {
  id: string;
  title: string;
  rows: Row[];
  unknown: string | null; // why the section has no data
  candidates: Candidate[];
};
const sec = (id: string, title: string): Section => ({
  id,
  title,
  rows: [],
  unknown: null,
  candidates: [],
});
const inWin = (t: number, w: Win) => t >= w.since && t < w.until;

// M1: CPU core-hours by process category. Each tick's cores cover the real seconds since the tick before it.
export function cpu(i: Inputs): Section & { coverage: number; coreH: number; top: string | null } {
  const s = sec('cpu', 'CPU (samples-<UTC day>.jsonl)');
  const ticksIn = (
    i.samples as {
      t?: unknown;
      cg?: { cpuCores?: unknown };
      cats?: Record<string, { cpu?: unknown }>;
    }[]
  )
    .map((x) => ({ t: time(x?.t), x }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t);
  const sat = i.paceLimits.coresBelow ?? SAT_CORES_FALLBACK;
  let measured = 0;
  let coreSec = 0;
  let satMs = 0;
  const cat = new Map<string, number>();
  for (let k = 1; k < ticksIn.length; k++) {
    const prev = ticksIn[k - 1]!;
    const cur = ticksIn[k]!;
    const [a, b] = [Math.max(prev.t, i.w.since), Math.min(cur.t, i.w.until)];
    if (b <= a) continue;
    const ms = b - a;
    const cores = cur.x.cg?.cpuCores;
    if ((cur.t - prev.t) / 1000 > TICK_GAP_SEC || !plausibleCores(cores as number | null)) {
      continue;
    }
    measured += ms;
    coreSec += (cores as number) * (ms / 1000);
    if ((cores as number) >= sat) satMs += ms;
    for (const [c, v] of Object.entries(cur.x.cats ?? {}))
      if (num(v?.cpu)) cat.set(c, (cat.get(c) ?? 0) + v.cpu * (ms / 1000));
  }
  const span = i.w.until - i.w.since;
  const coverage = measured / span;
  const coreH = r1(coreSec / 3600);
  if (!measured) {
    s.unknown = 'no samples in the window';
    return { ...s, coverage: 0, coreH: 0, top: null };
  }
  s.rows.push(['core-hours, all', `${coreH} core-h`, 'cg.cpuCores × tick seconds']);
  s.rows.push([
    'average cores busy',
    `${r2(coreSec / (measured / 1000))}`,
    'measured seconds only',
  ]);
  s.rows.push([
    'measured / unmeasured',
    `${hrs(measured)} h / ${hrs(span - measured)} h`,
    `ticks over ${TICK_GAP_SEC} s apart or null cores`,
  ]);
  s.rows.push([`saturated (≥ ${sat} cores)`, `${hrs(satMs)} h`, 'pace coresBelow']);
  const cats = [...cat]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [c, v] of cats)
    s.rows.push([
      `  ${c}`,
      `${r1(v / 3600)} core-h · ${Math.round((v / coreSec) * 100)}%`,
      'cats.<c>.cpu',
    ]);

  if (satMs > 0)
    s.candidates.push({
      key: 'cpu',
      hours: satMs / H,
      unit: 'wall-h',
      text: `CPU saturated ${hrs(satMs)} wall-h (≥ ${sat} cores; samples)`,
    });
  return {
    ...s,
    coverage,
    coreH,
    top: cats[0] ? `${cats[0][0]} ${Math.round((cats[0][1] / coreSec) * 100)}%` : null,
  };
}

type Job = {
  t: number;
  class: string;
  label: string;
  exit: number;
  wallSec: number;
  waitSec: number | null;
  cwd: string | null | undefined;
  workers: number | null | undefined;
};
const ENVELOPES = ['gate-wide', 'gate-narrow'];
// a checkout-relative directory: the worktree or main-checkout prefix dropped
export const relDir = (cwd: string) =>
  cwd.replace(/^\/workspace\/\.claude\/worktrees\/[^/]+\/?/, '').replace(/^\/workspace\/?/, '') ||
  '.';

// M2: jobs by class from heavy.sh's events.
export function jobs(i: Inputs): Section {
  const s = sec('jobs', 'Jobs by class (events, kind job)');
  const js: Job[] = (i.events as Record<string, unknown>[]).flatMap((e) => {
    const t = time(e?.t);
    if (e?.kind !== 'job' || !inWin(t, i.w) || e.loadTest === true || e.guard === true) return [];
    if (typeof e.class !== 'string' || !e.class || !num(e.wallSec)) return [];
    return [
      {
        t,
        class: e.class,
        label: typeof e.label === 'string' ? e.label : '',
        exit: num(e.exit) ? e.exit : 0,
        wallSec: e.wallSec,
        waitSec: num(e.waitSec) ? e.waitSec : null,
        cwd: 'cwd' in e ? (typeof e.cwd === 'string' ? e.cwd : null) : undefined,
        workers: 'workers' in e ? (num(e.workers) ? e.workers : null) : undefined,
      },
    ];
  });
  if (!js.length) {
    s.unknown = 'no job events in the window';
    return s;
  }
  const by = new Map<string, Job[]>();
  for (const j of js) by.set(j.class, [...(by.get(j.class) ?? []), j]);
  const order = [...by].sort(
    (a, b) =>
      Number(ENVELOPES.includes(a[0])) - Number(ENVELOPES.includes(b[0])) ||
      sum(b[1]) - sum(a[1]) ||
      a[0].localeCompare(b[0]),
  );
  for (const [c, l] of order) {
    const walls = l.map((j) => j.wallSec);
    const waits = l.flatMap((j) => (j.waitSec === null ? [] : [j.waitSec]));
    s.rows.push([
      `${c}${ENVELOPES.includes(c) ? ' (envelope: its steps are listed apart)' : ''}`,
      `${plural(l.length, 'run')} · ${l.filter((j) => j.exit !== 0).length} failed · ${hrs(sum(l) * 1000)} wall-h · wait ${waits.length ? `${Math.round(waits.reduce((a, b) => a + b, 0))} s` : '?'} · median ${r1(pct(walls, 0.5))} s · p90 ${r1(pct(walls, 0.9))} s`,
      'wallSec, waitSec, exit',
    ]);
  }
  // the test-shaped classes split by where they ran and the cap they ran under: the "why was this one slow" view
  const split = new Map<string, number[]>();
  for (const j of js.filter((j) => /test|vitest/.test(j.class))) {
    const k = `${j.class} · ${j.label || '?'} · ${j.cwd === undefined || j.cwd === null ? '?' : relDir(j.cwd)} · workers ${j.workers === undefined || j.workers === null ? '?' : j.workers}`;
    split.set(k, [...(split.get(k) ?? []), j.wallSec]);
  }
  for (const [k, w] of [...split]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, 8))
    s.rows.push([
      `  ${k}`,
      `${plural(w.length, 'run')} · median ${r1(pct(w, 0.5))} s`,
      'class · label · cwd · workers',
    ]);
  return s;
}
const sum = (l: Job[]) => l.reduce((n, j) => n + j.wallSec, 0);

// M3: heavy-slot barriers (rollup.ts barriers over the window's lease rows).
export function heavySlots(i: Inputs): Section {
  const s = sec('heavy', 'Heavy slots (events, kind lease)');
  if (!(i.events as { t?: unknown }[]).some((e) => inWin(time(e?.t), i.w))) {
    s.unknown = 'no events in the window';
    return s;
  }
  const ev = (i.events as { kind?: unknown; t?: unknown }[]).filter(
    (e) => e?.kind === 'lease' && inWin(time(e.t), i.w),
  );
  const b = barriers(ev, new Date(i.w.since), new Date(i.w.until));
  s.rows.push([
    'blocks (waited + gave up + denied, a deny merged into its re-run)',
    `${b.blocks}`,
    'barriers()',
  ]);
  s.rows.push(['waited / gave up / denied', `${b.waited} / ${b.gaveUp} / ${b.denied}`, 'action']);
  s.rows.push([
    'waited, total',
    `${hrs(b.waitSec.total * 1000)} lane-h (p90 ${b.waitSec.p90} s)`,
    'waitedSec',
  ]);
  if (b.waitSec.total > 0)
    s.candidates.push({
      key: 'heavy',
      hours: b.waitSec.total / 3600,
      unit: 'lane-h',
      text: `heavy-slot waits ${hrs(b.waitSec.total * 1000)} lane-h over ${b.waited + b.gaveUp} waits (lease events)`,
    });
  return s;
}

// M4: the pace gate, replayed row by row; a row governs until the next row or staleSec, the rest is no reading.
export function pace(i: Inputs): Section {
  const s = sec('pace', 'Pace (vm-pace-<local day>.jsonl, lane budget events)');
  const rows = (i.pace as Record<string, unknown>[])
    .map((p) => ({ t: time(p?.t), p }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t);
  const stale = i.paceLimits.staleSec * 1000;
  const byKey = new Map<string, Iv[]>();
  const closed: Iv[] = [];
  const covered: Iv[] = [];
  rows.forEach(({ t, p }, k) => {
    const end = Math.min(rows[k + 1]?.t ?? i.w.until, t + stale);
    const iv: Iv = [t, end];
    covered.push(iv);
    const why = paceReasons(JSON.stringify(p), null, null, t, i.paceLimits, '').map((r) => r.key);
    if (why.length) closed.push(iv);
    for (const key of why) byKey.set(key, [...(byKey.get(key) ?? []), iv]);
  });
  const span = i.w.until - i.w.since;
  const cov = total(clip(union(covered), i.w));
  const shut = total(clip(union(closed), i.w));
  const LOAD = ['state', 'cores', 'psiCpu', 'anon', 'psiMem'];
  const load = total(clip(union(LOAD.flatMap((k) => byKey.get(k) ?? [])), i.w));
  if (!cov) s.unknown = 'no vm-pace rows in the window';
  else {
    s.rows.push([
      'closed (any reason)',
      `${hrs(shut)} h of ${hrs(cov)} h read`,
      'paceReasons replay',
    ]);
    for (const [k, v] of [...byKey].sort((a, b) => a[0].localeCompare(b[0])))
      s.rows.push([`  ${k}`, `${hrs(total(clip(union(v), i.w)))} h`, 'reason key']);
    s.rows.push([
      'no reading',
      `${hrs(span - cov)} h`,
      `gaps past staleSec ${i.paceLimits.staleSec} s`,
    ]);
  }
  const starts = (i.events as Record<string, unknown>[]).filter(
    (e) => e?.kind === 'budget' && e.scope === 'lane' && inWin(time(e.t), i.w),
  );
  const tally = (f: (a: Record<string, unknown>) => unknown) => {
    const m = new Map<string, number>();
    for (const e of starts) {
      const k = String(f((e.actual as Record<string, unknown>) ?? {}) ?? '?');
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return (
      [...m]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, n]) => `${k} ${n}`)
        .join(' · ') || 'none'
    );
  };
  s.rows.push(['lane starts by pace', tally((a) => a.pace), 'budget scope lane, actual.pace']);
  s.rows.push(['lane starts by cap', tally((a) => a.capResult), 'actual.capResult']);
  if (load > 0)
    s.candidates.push({
      key: 'pace',
      hours: load / H,
      unit: 'wall-h',
      text: `pace closed by load ${hrs(load)} wall-h (vm-pace replay)`,
    });
  return s;
}

// M5: dev slots. Waits: every devlock row is a span of its branch's waiting, unioned per branch, so no sequence of
// rows counts one span twice. The spans mirror bot/lock-events.ts's own rule (a wait stays open OPEN_WAIT_MS past its
// last row, judged for a wait-end as of its own `lock wait`'s start); retro-read.test.ts pins them to the writer.
export type Wait = { iv: Iv; taken: boolean };
type Span = { a: number; b: number; taken: boolean };
const devRows = (i: Inputs) =>
  (i.events as Record<string, unknown>[])
    .filter((e) => e?.kind === 'devlock' && Number.isFinite(time(e.t)))
    .sort((a, b) => time(a.t) - time(b.t)); // stable: rows of one second keep their file order
const holdStart = (e: Record<string, unknown>) =>
  Number.isFinite(time(e.takenAt)) ? time(e.takenAt) : time(e.t);
const holdKey = (e: Record<string, unknown>, start: number) =>
  `${String(e.slot)}\t${String(e.branch)}\t${start}`;

export function waitsOf(rows: Record<string, unknown>[], openWaitMs: number): Map<string, Wait[]> {
  const by = new Map<string, Span[]>();
  const seen = new Set<string>();
  for (const e of [...rows].sort((a, b) => time(a.t) - time(b.t))) {
    const t = time(e.t);
    const br = String(e.branch);
    const l = by.get(br) ?? [];
    by.set(br, l);
    if (e.action === 'wait-start') l.push({ a: t, b: t + openWaitMs, taken: false });
    else if (e.action === 'wait-end')
      l.push({ a: num(e.waitedSec) ? t - e.waitedSec * 1000 : t, b: t + openWaitMs, taken: false });
    else if (e.action === 'acquired' && typeof e.slot === 'string') {
      const end = holdStart(e);
      const k = holdKey(e, end);
      if (seen.has(k)) continue; // a repeat of a hold's row acts once
      seen.add(k);
      // the branch's untaken spans still open at the hold's start end there; one begun at or after it is dropped
      for (let j = l.length - 1; j >= 0; j--) {
        const x = l[j]!;
        if (x.taken) continue;
        if (x.a >= end) l.splice(j, 1);
        else if (end <= x.b) Object.assign(x, { b: end, taken: true });
      }
      const wf = time(e.waitFrom);
      const from = Number.isFinite(wf)
        ? wf
        : num(e.waitSec) && e.waitSec > 0
          ? t - e.waitSec * 1000
          : NaN;
      if (from < end) l.push({ a: from, b: end, taken: true });
    }
  }
  const out = new Map<string, Wait[]>();
  for (const [br, l] of by) {
    const m: Wait[] = [];
    for (const x of [...l].sort((p, q) => p.a - q.a)) {
      const last = m.at(-1);
      if (last && x.a <= last.iv[1]) {
        last.iv[1] = Math.max(last.iv[1], x.b); // touching spans merge: the writer's `<=`
        last.taken ||= x.taken;
      } else m.push({ iv: [x.a, x.b], taken: x.taken });
    }
    if (m.length) out.set(br, m);
  }
  return out;
}

// Holds: a key (slot, branch, start). Released → busy for heldSec. No release row → busy for one lock TTL, then
// `unreleased` to the slot's next hold, else the window's end: renew logs nothing, so held or lapsed is unknown.
export type SlotTimes = {
  busy: number;
  unreleased: number;
  waiting: number;
  active: number;
  none: number;
};
export type DevTimes = {
  slots: Record<'dev' | 'devb', SlotTimes>;
  waitedMs: number;
  waits: number;
  untaken: number;
  open: number;
  seen: boolean;
};
export function devTimes(i: Inputs): DevTimes {
  const rows = devRows(i);
  type Hold = { slot: string; branch: string; start: number; rel: Record<string, unknown> | null };
  const holds = new Map<string, Hold>();
  const ensure = (e: Record<string, unknown>, start: number) => {
    const k = holdKey(e, start);
    if (!holds.has(k))
      holds.set(k, { slot: String(e.slot), branch: String(e.branch), start, rel: null });
    return holds.get(k)!;
  };
  for (const e of rows) {
    if (typeof e.slot !== 'string') continue;
    if (e.action === 'acquired') ensure(e, holdStart(e));
    else if (e.action === 'released') {
      // an older bot's row releases the slot's holder last seen: its latest hold, if it is this branch's
      const latest = () =>
        [...holds.values()]
          .filter((x) => x.slot === e.slot && x.start <= time(e.t))
          .sort((a, b) => b.start - a.start)[0];
      const h = Number.isFinite(time(e.takenAt)) ? ensure(e, time(e.takenAt)) : latest();
      if (h && h.branch === e.branch && !h.rel) h.rel = e;
    }
  }
  const busy = new Map<string, Iv[]>();
  const unrel = new Map<string, Iv[]>();
  const openHolds: Iv[] = [];
  const all = [...holds.values()];
  for (const h of all) {
    const add = (m: Map<string, Iv[]>, iv: Iv) => m.set(h.slot, [...(m.get(h.slot) ?? []), iv]);
    if (h.rel) {
      const to = num(h.rel.heldSec) ? h.start + h.rel.heldSec * 1000 : time(h.rel.t);
      add(busy, [h.start, Math.max(h.start, to)]);
      continue;
    }
    const next = Math.min(
      ...all.filter((x) => x.slot === h.slot && x.start > h.start).map((x) => x.start),
    );
    const end = Math.max(h.start, Number.isFinite(next) ? next : i.w.until);
    const b = Math.min(h.start + i.lockTtlMs, end);
    add(busy, [h.start, b]);
    if (end > b) add(unrel, [b, end]);
    openHolds.push([h.start, end]);
  }
  const ws = waitsOf(rows, i.openWaitMs);
  const merged = [...ws.values()].flat();
  const touching = merged.filter((x) => clip([x.iv], i.w).length);
  const waitU = union(
    clip(
      merged.map((x) => x.iv),
      i.w,
    ),
  );
  const active = union(
    clip(
      phaseSpans(i, ['local', 'dev']).flatMap((x) => x.ivs),
      i.w,
    ),
  );
  const notWait = complement(waitU, i.w);
  const slot = (s: string): SlotTimes => {
    const b = union(clip(busy.get(s) ?? [], i.w));
    const u = intersect(union(clip(unrel.get(s) ?? [], i.w)), complement(b, i.w));
    const idle = complement([...b, ...u], i.w);
    return {
      busy: total(b),
      unreleased: total(u),
      waiting: total(intersect(idle, waitU)),
      active: total(intersect(intersect(idle, notWait), active)),
      none: total(intersect(intersect(idle, notWait), complement(active, i.w))),
    };
  };
  return {
    slots: { dev: slot('dev'), devb: slot('devb') },
    waitedMs: [...ws.values()].reduce(
      (n, l) =>
        n +
        total(
          clip(
            l.map((x) => x.iv),
            i.w,
          ),
        ),
      0,
    ),
    waits: touching.length,
    untaken: touching.filter((x) => !x.taken).length,
    open: clip(openHolds, i.w).length,
    seen:
      rows.some((e) => inWin(time(e.t), i.w)) ||
      touching.length > 0 ||
      clip([...busy.values(), ...unrel.values()].flat(), i.w).length > 0,
  };
}

export function devSlots(i: Inputs): Section {
  const s = sec('dev', 'Dev slots (events, kind devlock; phase log)');
  const d = devTimes(i);
  for (const slot of ['dev', 'devb'] as const) {
    const x = d.slots[slot];
    s.rows.push([
      slot,
      `busy ${hrs(x.busy)} h · unreleased ${hrs(x.unreleased)} h · idle, a lane waiting ${hrs(x.waiting)} h · idle, a lane in local/dev ${hrs(x.active)} h · idle, none ${hrs(x.none)} h`,
      'holds by key; waits unioned per branch',
    ]);
  }
  if (d.open)
    s.rows.push([
      'holds with no release row',
      `${d.open} (busy for one lock TTL, ${Math.round(i.lockTtlMs / 60e3)} min, then unreleased to the slot's next take, else the window's end)`,
      'devlock acquired',
    ]);
  const what = `${hrs(d.waitedMs)} lane-h over ${plural(d.waits, 'wait')}`;
  const note = d.untaken ? `${d.untaken} with no take` : '';
  s.rows.push([
    'lanes waiting for a slot',
    `${what}${note ? ` (${note})` : ''}`,
    'wait-start, wait-end, acquired waitFrom/waitSec',
  ]);
  if (d.waitedMs > 0)
    s.candidates.push({
      key: 'dev',
      hours: d.waitedMs / H,
      unit: 'lane-h',
      text: `dev-slot waits ${what} (devlock events${note ? `, ${note}` : ''})`,
    });
  if (!d.seen) s.unknown = 'no devlock events touch the window';
  return s;
}
export const complement = (ivs: Iv[], w: Win): Iv[] => {
  const out: Iv[] = [];
  let at = w.since;
  for (const [a, b] of union(clip(ivs, w))) {
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
  }
  if (at < w.until) out.push([at, w.until]);
  return out;
};
export const intersect = (x: Iv[], y: Iv[]): Iv[] => {
  const out: Iv[] = [];
  for (const [a, b] of union(x))
    for (const [c, d] of union(y)) {
      const [p, q] = [Math.max(a, c), Math.min(b, d)];
      if (q > p) out.push([p, q]);
    }
  return union(out);
};

// Each lane's spans in the given phases, from the phase log: a row's phase runs to the lane's next row (or until).
export function phaseSpans(i: Inputs, phases: string[]): { lane: string; ivs: Iv[] }[] {
  const by = new Map<string, PhaseLogRow[]>();
  for (const r of i.phases) by.set(r.lane, [...(by.get(r.lane) ?? []), r]);
  return [...by].map(([lane, rows]) => ({
    lane,
    ivs: rows.flatMap((r, k): Iv[] =>
      r.to !== null && phases.includes(r.to) ? [[r.ts, rows[k + 1]?.ts ?? i.w.until]] : [],
    ),
  }));
}
// lanes with a phase-log row in the window, or a phase that spans into it
export const lanesIn = (i: Inputs) =>
  phaseSpans(i, ['plan', 'build', 'gate', 'review', 'local', 'dev', 'pr', 'blocked'])
    .filter((x) => clip(x.ivs, i.w).length)
    .map((x) => x.lane)
    .sort();

// M6: waiting on the maintainer.
export function maintainer(i: Inputs): Section {
  const s = sec('you', 'Waiting on the maintainer (gh PRs, phase log, queue.json asks)');
  let prH: number | null = null;
  if (i.prs === null) s.rows.push(['PR open → merged', 'not read (--no-gh)', 'gh']);
  else if ('error' in i.prs)
    s.rows.push(['PR open → merged', `unknown (gh: ${i.prs.error})`, 'gh']);
  else {
    const merged = i.prs.list.filter(
      (p) =>
        p.mergedAt !== null &&
        p.createdAt !== null &&
        p.mergedAt > i.w.since &&
        p.createdAt < i.w.until,
    );
    const ivs = merged.map((p): Iv => [p.createdAt!, p.mergedAt!]);
    const clipped = clip(ivs, i.w);
    prH = total(clipped);
    const each = merged.map((p) => (p.mergedAt! - p.createdAt!) / 60e3);
    s.rows.push([
      'PR open → merged, inside the window',
      `${hrs(prH)} lane-h over ${merged.length} PRs · median ${Math.round(pct(each, 0.5))} min · max ${Math.round(pct(each, 1))} min`,
      'gh createdAt, mergedAt',
    ]);
    if (i.prs.limitHit)
      s.rows.push(['gh list hit its limit', 'a floor, not the total', 'gh --limit']);
  }
  const ph = (p: string) =>
    total(
      clip(
        phaseSpans(i, [p]).flatMap((x) => x.ivs),
        i.w,
      ),
    );
  s.rows.push(['lanes in phase pr', `${hrs(ph('pr'))} lane-h`, 'phase log']);
  s.rows.push(['lanes in phase blocked', `${hrs(ph('blocked'))} lane-h`, 'phase log']);
  if (i.asks === null)
    s.rows.push(['asks', 'unknown (queue.json missing or unreadable)', 'queue.json asks']);
  else {
    const ans = i.asks.filter(
      (a) => a.answeredAt !== null && a.asked !== null && inWin(a.answeredAt, i.w),
    );
    const mins = ans.map((a) => (a.answeredAt! - a.asked!) / 60e3);
    const open = i.asks.filter(
      (a) => a.status === 'open' && a.asked !== null && a.asked < i.w.until,
    );
    s.rows.push([
      'asks answered in the window',
      `${ans.length} · median ${Math.round(pct(mins, 0.5))} min · max ${Math.round(pct(mins, 1))} min`,
      'asked → answeredAt (answered asks are pruned after a day)',
    ]);
    s.rows.push([
      'asks open at the end',
      open.length ? open.map((a) => `${a.id} ${hrs(i.w.until - a.asked!)} h`).join(' · ') : 'none',
      'status open',
    ]);
  }
  const lh = prH ?? ph('pr') + ph('blocked');
  if (lh > 0)
    s.candidates.push({
      key: 'you',
      hours: lh / H,
      unit: 'lane-h',
      text: `waiting on the maintainer ${hrs(lh)} lane-h (${prH === null ? 'phase log pr + blocked' : 'PR open → merged, gh'})`,
    });
  return s;
}

// M7: review rounds per lane, from the round files' names.
const ROUND = /^round-(\d+)\.md$/;
const CHAIN = /^(replan|dev|rebase)\d*-round-\d+\.md$/;
export function rounds(
  files: string[] | null,
): { main: number; chains: Record<string, number> } | null {
  if (files === null) return null;
  const main = Math.max(
    0,
    ...files.flatMap((f) => (ROUND.test(f) ? [Number(ROUND.exec(f)![1])] : [])),
  );
  const chains: Record<string, number> = {};
  for (const f of files) {
    const m = CHAIN.exec(f);
    if (m) chains[m[1]!] = (chains[m[1]!] ?? 0) + 1;
  }
  return { main, chains };
}
export function reviews(i: Inputs): Section {
  const s = sec('review', 'Review rounds (localNotes/review/round-<n>.md, live or archived)');
  const known: number[] = [];
  for (const r of [...i.reviews].sort((a, b) => a.lane.localeCompare(b.lane))) {
    const x = rounds(r.files);
    if (!x) {
      s.rows.push([r.lane, 'unknown (no review dir)', 'none']);
      continue;
    }
    known.push(x.main);
    const ch = Object.entries(x.chains)
      .sort()
      .map(([k, n]) => `${k} ${n}`)
      .join(', ');
    s.rows.push([
      r.lane,
      `${x.main} round${x.main === 1 ? '' : 's'}${ch ? ` + ${ch}` : ''}`,
      `${r.from} review dir`,
    ]);
  }
  if (!i.reviews.length) s.unknown = 'no lanes in the window';
  else if (known.length)
    s.rows.push([
      'mean rounds (lanes with a review dir)',
      `${r1(known.reduce((a, b) => a + b, 0) / known.length)}`,
      `${known.length} lanes`,
    ]);
  return s;
}

// M8: estimate vs actual per phase, from each lane's report table.
// One unit rule for the estimate and the actual cell: minutes (bare, or min/minutes with any words after), hours ×60
// (`2 h 15 min` = 135), or a reason. A count, a per-unit form, a sum or a clock time is never minutes.
const QTY = /^(?:[~≈]\s*|about\s+)?(\d+(?:\.\d+)?)(?:\s*[–-]\s*(\d+(?:\.\d+)?))?\s*\??\s*/;
const UNIT = /^(minutes?|mins?|m|hours?|hrs?|h)(?![A-Za-z0-9])\s*/;
const HMIN = /^(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)(?![A-Za-z0-9])/;
export type Duration = { lo: number; hi: number };
export function duration(cell: string): Duration | string {
  const c = cell.replace(/\*/g, '').trim();
  const q = QTY.exec(c);
  if (!q) return 'no number';
  let rest = c.slice(q[0].length);
  if (/^:\d/.test(rest)) return 'a clock time';
  const lo = Number(q[1]);
  const hi = q[2] === undefined ? lo : Number(q[2]);
  if (hi < lo) return 'not minutes or hours';
  const u = UNIT.exec(rest);
  if (u) rest = rest.slice(u[0].length).replace(/^\?\s*/, '');
  if (u && /^[–-]\s*\d/.test(rest)) return 'not minutes or hours'; // a unit on both ends of a range
  if (/^(?:each\b|per\b|an?\s|\/)/.test(rest)) return 'per-unit';
  if (rest.startsWith('+')) return 'a sum';
  if (!u)
    return rest === '' || /^(?:[(;]|,(?!\s*\d))/.test(rest) ? { lo, hi } : 'not minutes or hours';
  if (!u[1]!.startsWith('h')) return { lo, hi };
  const m = HMIN.exec(rest);
  if (!m && /^\d/.test(rest)) return 'not minutes or hours';
  if (m && /^\s*[–-]\s*\d/.test(rest.slice(m[0].length))) return 'not minutes or hours'; // `1 h 30 min–2 h`
  const add = m ? Number(m[1]) : 0;
  return { lo: lo * 60 + add, hi: hi * 60 + add };
}

export type StepRow = { step: string; phase: string; lo: number; hi: number; actual: number };
export function parseReportTable(text: string): {
  rows: StepRow[];
  skipped: Record<string, number>;
} {
  const skipped: Record<string, number> = {};
  const skip = (why: string) => void (skipped[why] = (skipped[why] ?? 0) + 1);
  const lines = text.split('\n');
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
  const h = lines.findIndex((l) => {
    if (!l.trim().startsWith('|')) return false;
    const c = cells(l).map((x) => x.toLowerCase());
    return c.some((x) => x.startsWith('estimate')) && c.some((x) => x.startsWith('actual'));
  });
  if (h < 0) {
    skip('no estimate table');
    return { rows: [], skipped };
  }
  const head = cells(lines[h]!).map((x) => x.toLowerCase());
  const ei = head.findIndex((x) => x.startsWith('estimate'));
  const ai = head.findIndex((x) => x.startsWith('actual'));
  const si = Math.max(
    0,
    head.findIndex((x) => x === 'step'),
  );
  const pi = head.findIndex((x) => x === 'phase' || x === 'phase key');
  const rows: StepRow[] = [];
  for (const l of lines.slice(h + 2)) {
    if (!l.trim().startsWith('|')) break;
    const c = cells(l);
    const step = c[si] ?? '';
    if (/^total\b/i.test(step.replace(/\*/g, '').trim())) {
      skip('a total row'); // it double-counts its own steps
      continue;
    }
    const est = duration(c[ei] ?? '');
    const act = duration(c[ai] ?? '');
    if (typeof est === 'string') {
      skip(`estimate: ${est}`);
      continue;
    }
    if (typeof act === 'string') {
      skip(`actual: ${act}`);
      continue;
    }
    const named = pi >= 0 ? phaseOf(c[pi] ?? '') : 'other';
    rows.push({
      step,
      phase: named === 'other' ? phaseOf(step) : named,
      lo: est.lo,
      hi: est.hi,
      actual: (act.lo + act.hi) / 2, // an actual range reads as its midpoint
    });
  }
  return { rows, skipped };
}
const PHASE_WORDS: [string, RegExp][] = [
  ['plan', /\bplan/i],
  ['review', /\breview|\bround/i],
  ['pr', /\bpr\b|open-pr/i], // before gate: a PR step names `gate:ci`
  ['gate', /\bgate/i],
  ['local', /\blocal/i],
  ['dev', /\bdev\b|\bdevcheck/i],
  ['build', /\bbuild/i],
];
export const phaseOf = (step: string) =>
  PHASE_WORDS.find(([, re]) => re.test(step))?.[0] ?? 'other';

export function estimates(i: Inputs): Section {
  const s = sec('est', 'Estimate vs actual (archived report-<lane>.md tables, minutes)');
  const by = new Map<string, StepRow[]>();
  const skipped: Record<string, number> = {};
  let read = 0;
  for (const r of i.reports) {
    if (r.text === null) {
      skipped['no report'] = (skipped['no report'] ?? 0) + 1;
      continue;
    }
    read++;
    const t = parseReportTable(r.text);
    for (const [k, n] of Object.entries(t.skipped)) skipped[k] = (skipped[k] ?? 0) + n;
    for (const x of t.rows) by.set(x.phase, [...(by.get(x.phase) ?? []), x]);
  }
  let over = 0;
  for (const p of ['plan', 'build', 'gate', 'review', 'local', 'dev', 'pr', 'other']) {
    const l = by.get(p);
    if (!l) continue;
    const mid = l.reduce((n, x) => n + (x.lo + x.hi) / 2, 0);
    const act = l.reduce((n, x) => n + x.actual, 0);
    const inside = l.filter((x) => x.actual >= x.lo && x.actual <= x.hi).length;
    const o = l.reduce((n, x) => n + Math.max(0, x.actual - x.hi), 0);
    over += o;
    s.rows.push([
      p,
      `${plural(l.length, 'step')} · actual ÷ estimate ${mid ? r2(act / mid) : '?'} · ${Math.round((inside / l.length) * 100)}% inside the range · ${Math.round(o)} min over`,
      'midpoint of the range',
    ]);
  }
  const sk = Object.entries(skipped)
    .sort()
    .map(([k, n]) => `${k} ${n}`)
    .join(' · ');
  if (sk) s.rows.push(['not parsed', sk, 'report tables']);
  if (!read) s.unknown = "no lane reports for the window's lanes";
  if (over > 0)
    s.candidates.push({
      key: 'est',
      hours: over / 60,
      unit: 'lane-h',
      text: `steps ran ${r1(over / 60)} lane-h past their estimate's high end (report tables)`,
    });
  return s;
}

// M9: usage burn against the even pace, per reset window.
export function usage(i: Inputs): Section & { line: string | null } {
  const s = sec('usage', 'Usage (usage/meter-<day>.jsonl, estimates.jsonl)');
  if (i.meter === null) {
    s.unknown = 'no meter files';
    return { ...s, line: null };
  }
  const { windows } = ticks(freshReadings(i.meter));
  if (!windows.some((pts) => pts.some((p) => inWin(p.ts, i.w)))) {
    s.unknown = 'no fresh meter reading in the window';
    return { ...s, line: null };
  }
  let burn = 0;
  const hard: Iv[] = [];
  windows.forEach((pts, k) => {
    const inW = pts.filter((p) => inWin(p.ts, i.w));
    if (inW.length) burn += inW.at(-1)!.p - inW[0]!.p;
    const over = pts.find((p) => p.p >= i.hardPct);
    if (over) hard.push([over.ts, windows[k + 1]?.[0]?.ts ?? i.w.until]);
  });
  const days = (i.w.until - i.w.since) / DAY;
  const perDay = burn / days;
  const hardMs = total(clip(union(hard), i.w));
  const latest = new Map<string, EstRow>();
  for (const r of i.ledger.filter((r) => inWin(r.at, i.w)).sort((a, b) => a.at - b.at))
    latest.set(r.lane, r);
  const planned = [...latest.values()].reduce((n, r) => n + r.pct, 0);
  s.rows.push([
    'burn in the window',
    `${r1(burn)}% of a week`,
    'fresh meter readings, per reset window',
  ]);
  s.rows.push(['per day', `${r1(perDay)}%/day against an even ${r1(100 / 7)}%/day`, '100 ÷ 7']);
  s.rows.push([
    `at or over the hard line (${i.hardPct}%)`,
    `${hrs(hardMs)} h`,
    'limits.json watchers.usage.hardPct',
  ]);
  s.rows.push([
    'planned by lane estimates',
    `${r1(planned)}% over ${latest.size} lanes`,
    'newest estimate per lane in the window',
  ]);
  if (hardMs > 0)
    s.candidates.push({
      key: 'usage',
      hours: hardMs / H,
      unit: 'wall-h',
      text: `usage at or over the hard line ${hrs(hardMs)} wall-h (meter)`,
    });
  return {
    ...s,
    line: `usage ${r1(burn)}% in ${r1(days)} d = ${r1(perDay)}%/day vs an even ${r1(100 / 7)}%/day; lanes planned ${r1(planned)}%`,
  };
}

// M10: context, information only.
export function context(i: Inputs): Section {
  const s = sec('ctx', 'Context (ctx-<local day>.jsonl), information only');
  const rows = (i.ctx as { t?: unknown; sessions?: { pct?: unknown }[] }[]).filter((r) =>
    inWin(time(r?.t), i.w),
  );
  if (!rows.length) {
    s.unknown = 'no ctx rows in the window';
    return s;
  }
  const peak = Math.max(
    ...rows.map(
      (r) => (r.sessions ?? []).filter((x) => num(x?.pct) && x.pct >= CTX_HIGH_PCT).length,
    ),
  );
  s.rows.push([
    `most sessions at or over ${CTX_HIGH_PCT}% in one reading`,
    `${peak}`,
    `${rows.length} readings`,
  ]);
  return s;
}

// ---- the retro ----

const ORDER = ['cpu', 'pace', 'heavy', 'dev', 'you', 'est', 'usage'];
export const NOT_MEASURED = [
  'pace refusals before a lane takes its lock, and `lanes start --wait` time (not logged)',
  'asks answered more than a day before the run (pruned from queue.json)',
  'step plans cleared at `lanes end` (only report tables are read)',
  'CPU per job (job events carry wall time and peak cores, not CPU seconds)',
  'tests run on GitHub by `gate:fast --remote`',
  'whether a hold with no release row was renewed or had lapsed after one lock TTL (renew logs nothing): it reads unreleased',
  'a hold with no release row taken over a day before the window: its acquired row is not read, so the slot reads idle',
  'PRs still open at the end of the window (gh is read for merged PRs only)',
];

export type Retro = { report: string; summary: string[]; top: Candidate[] };

// `now` only dates the next retro (the run's clock, or the window's end if later); the report holds no clock
export function retro(i: Inputs, reportPath: string, now = i.w.until): Retro {
  const c = cpu(i);
  const u = usage(i);
  const sections: Section[] = [
    c,
    jobs(i),
    heavySlots(i),
    pace(i),
    devSlots(i),
    maintainer(i),
    reviews(i),
    estimates(i),
    u,
    context(i),
  ];
  const measured = sections.flatMap((s) => s.candidates);
  const top = measured
    .filter((c) => c.hours >= MIN_RANK_H)
    .sort((a, b) => b.hours - a.hours || ORDER.indexOf(a.key) - ORDER.indexOf(b.key))
    .slice(0, 3);
  const unknown = sections.filter((s) => s.unknown).map((s) => `${s.id} (${s.unknown})`);
  const due = `"retroDueAt": "${isoSec(Math.max(i.w.until, now) + DUE_AFTER_MS)}"`;
  const head = `retro ${localStamp(i.w.since)} → ${localStamp(i.w.until)} local (${isoSec(i.w.since)} → ${isoSec(i.w.until)})`;
  const summary = [
    `${head} · samples ${Math.round(c.coverage * 100)}% covered · ${reportPath}`,
    ...(top.length
      ? top.map((t, k) => `#${k + 1} ${t.text}`)
      : [
          measured.length
            ? `no constraint at or over ${MIN_RANK_H} h (${measured.length} measured under it)`
            : 'no constraint measured above zero',
        ]),
    `CPU ${c.coreH} core-h${c.top ? `, top ${c.top}` : ''}`,
    ...(u.line ? [u.line] : []),
    ...(unknown.length ? [`unknown: ${unknown.join('; ')}`] : []),
    `next retro: ${due}`,
  ].slice(0, 8);
  const md: string[] = [`# Retro`, '', head, '', '## Top constraints', ''];
  if (top.length) top.forEach((t, k) => md.push(`${k + 1}. ${t.text}`));
  else
    md.push(
      measured.length
        ? `None at or over ${MIN_RANK_H} h (${measured.length} measured under it).`
        : 'None measured above zero.',
    );
  md.push(
    '',
    'Hours are wall-h (clock time the box was so) or lane-h (summed over lanes, so they can exceed the window).',
  );
  for (const s of sections) {
    md.push('', `## ${s.title}`, '');
    if (s.unknown) md.push(`unknown: ${s.unknown}`, '');
    if (s.rows.length) {
      md.push('| What | Number | Source |', '| --- | --- | --- |');
      for (const [a, b, src] of s.rows) md.push(`| ${cell(a)} | ${cell(b)} | ${cell(src)} |`);
    }
  }
  const sk = Object.entries(i.skipped)
    .filter(([, n]) => n > 0)
    .sort();
  md.push(
    '',
    '## Lines skipped',
    '',
    sk.length ? sk.map(([k, n]) => `- ${k}: ${n}`).join('\n') : 'none',
  );
  md.push('', '## Not measured', '', ...NOT_MEASURED.map((x) => `- ${x}`));
  md.push('', '## Next', '', 'Paste the run\'s last line, `"retroDueAt": …`, into queue.json.', '');
  return { report: md.join('\n'), summary, top };
}
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
