import { msToMin, sittingActiveMsAt, sittingRawExpiresAt, snapshotCode } from '@aperture/shared';
import type { Sitting, SittingEvent } from '@aperture/shared';

// get_sitting's code timeline (docs/areas/mcp → get_sitting): how the code grew, from the ~30 s snapshots the
// detail read already loads, without the code itself. One row per active minute with a snapshot (its last), on the
// timeline's clock, thinned to at most ROWS_MAX; nothing once the raw bulk's keep has passed.
export const CODE_TIMELINE_ROWS_MAX = 120;

export interface CodeTimelineRow {
  minute: number;
  chars: number;
  lines: number;
  codeLines: number; // neither blank nor comment, and holding a letter or a digit
  added: number | null; // lines added since the previous row (trimmed, as a multiset); null on the first
  removed: number | null;
}
export interface CodeTimeline {
  kept: boolean;
  keptUntil: number; // epoch ms
  snapshots: number;
  bucketMin: number;
  firstCodeMinute: number | null;
  rows: CodeTimelineRow[];
}

const splitLines = (code: string) => (code === '' ? [] : code.split(/\r?\n/));
const HAS_WORD = /[\p{L}\p{N}]/u;
const BLOCKS = [
  ['"""', '"""'],
  ["'''", "'''"],
  ['/*', '*/'],
] as const;

// Which lines are comment, language-blind, after traceComment.ts's rules: `#` and `//` lines; a block from `"""`,
// `'''` or `/*` to its close, delimiter lines included (a line with code before the opener stays code). A line that
// opens and closes a block on its own (a one-line docstring) is comment. Unlike the trace rule, a block never closed
// is comment to the end, so a plan still being typed in a docstring never reads as code.
export function commentLines(lines: readonly string[]): boolean[] {
  const out = lines.map(() => false);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t.startsWith('#') || t.startsWith('//')) {
      out[i] = true;
      continue;
    }
    const open = BLOCKS.map(([o, c]) => ({ o, c, at: t.indexOf(o) }))
      .filter((b) => b.at >= 0)
      .sort((a, b) => a.at - b.at)[0];
    if (!open) continue;
    const before = t.slice(0, open.at).trim();
    const after = t.slice(open.at + open.o.length);
    if (after.includes(open.c)) {
      out[i] = before === '' && t.endsWith(open.c); // a whole-line one-liner; `x = """a"""` is code
      continue;
    }
    out[i] = before === '';
    let j = i + 1;
    for (; j < lines.length && !lines[j]!.includes(open.c); j++) out[j] = true;
    if (j < lines.length) out[j] = true;
    i = j;
  }
  return out;
}

const codeLinesOf = (lines: readonly string[], comment: readonly boolean[]) =>
  lines.filter((l, i) => !comment[i] && HAS_WORD.test(l)).length;

function multiset(lines: readonly string[]) {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1);
  return m;
}
// Lines added and removed going from `a` to `b`: a re-indent or a moved line is neither, a changed line one of each.
function lineDiff(a: readonly string[], b: readonly string[]) {
  const before = multiset(a);
  let added = 0;
  for (const [l, n] of multiset(b)) {
    const had = before.get(l) ?? 0;
    if (n > had) added += n - had;
  }
  return { added, removed: added - (b.length - a.length) };
}

interface Snap {
  minute: number;
  lines: string[];
  chars: number;
  lang: unknown; // LeetCode's language id, as the extension sends it
}
const langOf = (payload: unknown) =>
  payload && typeof payload === 'object' ? (payload as { lang?: unknown }).lang : undefined;

export function codeTimelineOf(
  s: Sitting,
  events: readonly SittingEvent[],
  now: number,
): CodeTimeline {
  const keptUntil = sittingRawExpiresAt(s) * 1000;
  // Past the keep, TTL deletes late and in no order: a part-deleted list would read as a whole one.
  if (now >= keptUntil)
    return { kept: false, keptUntil, snapshots: 0, bucketMin: 1, firstCodeMinute: null, rows: [] };
  const snaps: Snap[] = [];
  const sorted = events
    .filter((e) => e.type === 'snapshot')
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  for (const e of sorted) {
    const code = snapshotCode(e.payload);
    if (code === null) continue;
    snaps.push({
      minute: msToMin(sittingActiveMsAt(s, e.at)),
      lines: splitLines(code),
      chars: code.length,
      lang: langOf(e.payload),
    });
  }
  if (!snaps.length)
    return { kept: true, keptUntil, snapshots: 0, bucketMin: 1, firstCodeMinute: null, rows: [] };

  // The first snapshot is the baseline (the starter, or restored code): a code line counts once its trimmed text is
  // on no line of the snapshot before it. A language switch loads a new starter, so that snapshot is a new baseline.
  let firstCodeMinute: number | null = null;
  for (let i = 1; i < snaps.length && firstCodeMinute === null; i++) {
    if (snaps[i]!.lang !== snaps[i - 1]!.lang) continue;
    const prev = new Set(snaps[i - 1]!.lines.map((l) => l.trim()));
    const { lines } = snaps[i]!;
    const fresh = lines.map((l) => HAS_WORD.test(l) && !prev.has(l.trim()));
    if (!fresh.includes(true)) continue; // the comment scan only when a line is new
    const comment = commentLines(lines);
    if (fresh.some((f, k) => f && !comment[k])) firstCodeMinute = snaps[i]!.minute;
  }

  // Minutes counted, not span: `count` minutes in ceil(count / max)-minute buckets never pass max rows.
  const first = snaps[0]!.minute;
  const count = snaps[snaps.length - 1]!.minute - first + 1;
  const bucketMin = count > CODE_TIMELINE_ROWS_MAX ? Math.ceil(count / CODE_TIMELINE_ROWS_MAX) : 1;
  const kept: Snap[] = [];
  let lastBucket = -1;
  for (const sn of snaps) {
    const b = Math.floor((sn.minute - first) / bucketMin);
    if (b === lastBucket) kept[kept.length - 1] = sn;
    else kept.push(sn);
    lastBucket = b;
  }

  const rows = kept.map((sn, i): CodeTimelineRow => {
    const d = i === 0 ? null : lineDiff(kept[i - 1]!.lines, sn.lines);
    return {
      minute: sn.minute,
      chars: sn.chars,
      lines: sn.lines.length,
      codeLines: codeLinesOf(sn.lines, commentLines(sn.lines)),
      added: d?.added ?? null,
      removed: d?.removed ?? null,
    };
  });
  return { kept: true, keptUntil, snapshots: snaps.length, bucketMin, firstCodeMinute, rows };
}
