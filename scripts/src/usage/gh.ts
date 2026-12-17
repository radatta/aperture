// Merged PRs for the PR table, through the container's read-only `gh`, cached for an hour in <cache>/prs.json.
// A refetch asks only for PRs merged since the cache's newest (a merged PR's files and counts don't change), so the
// query stays one small page however many PRs merge. A failed read falls back to the cache and returns `stale`,
// which every caller prints as a header; with no cache it fails loud.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_SLUG } from '../identifiers.ts';
import { writeAtomic } from './store.ts';

export interface PR {
  number: number;
  title: string;
  branch: string;
  mergedAt: number; // epoch ms
  createdAt?: number; // when it was opened; a row cached before 2026-12-16 has none until backfillCreated
  changedFiles: number;
  additions: number;
  deletions: number;
  files: string[];
}

export type GhText = (args: string[], timeoutMs?: number) => Promise<string>;
export const ghText: GhText = (args, timeoutMs = 90_000) =>
  new Promise((resolve, reject) =>
    execFile('gh', args, { timeout: timeoutMs, maxBuffer: 64 << 20 }, (err, out, errOut) =>
      err
        ? reject(new Error(String(errOut).trim().split('\n')[0] || err.message.split('\n')[0]))
        : resolve(out),
    ),
  );

export const PR_LIMIT = 1000;
// The search starts LOOKBACK_DAYS before `since`: a PR merged just before it on the same branch name still bounds the
// next PR's window (prs.ts drops it from the table). The date bound makes the limit a ceiling the report warns about.
export const LOOKBACK_DAYS = 60;
export const searchFrom = (since: string) =>
  new Date(Date.parse(`${since}T00:00:00Z`) - LOOKBACK_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
export const prArgs = (since: string, from = searchFrom(since)) => [
  'pr',
  'list',
  '--repo',
  REPO_SLUG,
  '--state',
  'merged',
  '--search',
  `merged:>=${from}`,
  '--limit',
  String(PR_LIMIT),
  '--json',
  'number,title,headRefName,createdAt,mergedAt,changedFiles,additions,deletions,files',
];

export function parsePRs(text: string): PR[] {
  const raw = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error('gh pr list: not an array');
  return raw.flatMap((r: Record<string, unknown>) => {
    const mergedAt = Date.parse(String(r.mergedAt));
    if (
      !Number.isInteger(r.number) ||
      !Number.isFinite(mergedAt) ||
      typeof r.headRefName !== 'string'
    )
      return [];
    const n = (x: unknown) => (typeof x === 'number' ? x : 0);
    const createdAt = Date.parse(String(r.createdAt));
    return [
      {
        number: r.number as number,
        title: typeof r.title === 'string' ? r.title : '',
        branch: r.headRefName,
        mergedAt,
        ...(Number.isFinite(createdAt) ? { createdAt } : {}),
        changedFiles: n(r.changedFiles),
        additions: n(r.additions),
        deletions: n(r.deletions),
        files: Array.isArray(r.files)
          ? r.files.flatMap((f: { path?: unknown }) =>
              typeof f?.path === 'string' ? [f.path] : [],
            )
          : [],
      },
    ];
  });
}

export const newestPR = (prs: PR[]) =>
  prs.reduce<PR | null>((a, p) => (!a || p.mergedAt > a.mergedAt ? p : a), null);

// A fetch that failed, so the cache stands in: its newest PR and when it was fetched, and gh's first error line.
export interface Stale {
  newest: number | null;
  fetchedAt: number;
  why: string;
}

const DAY_MS = 86_400_000;

export async function mergedPRs(
  cache: string,
  // incrementalMs: the time limit when the fetch only adds to the cached list; a full one keeps the default
  o: { since: string; refresh?: boolean; now: number; gh?: GhText; incrementalMs?: number },
): Promise<{ prs: PR[]; note: string | null; stale: Stale | null; fetchedAt: number }> {
  const path = join(cache, 'prs.json');
  // an unreadable file is no cache: the full fetch below rewrites it
  const cached = cachedPRs(cache);
  // a fetch that hit the gh limit is remembered in the cache, so every later read from it says so too
  const full = (limited: string | null | undefined) =>
    limited
      ? `${PR_LIMIT} merged PRs since ${limited}, the gh limit: older ones may be missing`
      : null;
  // a cache for an earlier --since holds every PR this one asks for: reuse it and keep its since, so a report and
  // score never refetch in turn (the cache's since only moves earlier)
  const covers = !!cached?.since && cached.since <= o.since;
  const keep = covers ? cached!.since! : o.since;
  if (cached && covers && o.now - cached.fetchedAt < 3_600_000 && !o.refresh)
    return {
      prs: cached.prs,
      note: full(cached.limited),
      stale: null,
      fetchedAt: cached.fetchedAt,
    };
  const gh = o.gh ?? ghText;
  // the cache's newest merge less a day (the search reads a bare date in its own zone), else the whole lookback
  const base = cached && covers && cached.prs.length ? cached.prs : null;
  const newest = base && newestPR(base);
  const from = newest
    ? new Date(newest.mergedAt - DAY_MS).toISOString().slice(0, 10)
    : searchFrom(keep);
  const args = prArgs(keep, from);
  try {
    // one retry: a big query with files now and then fails upstream and works the second time
    const ask = () => gh(args, base ? o.incrementalMs : undefined);
    const got = parsePRs(await ask().catch(ask));
    const byNumber = new Map((base ?? []).map((p) => [p.number, p]));
    for (const p of got) byNumber.set(p.number, p);
    const prs = [...byNumber.values()].sort((a, b) => a.mergedAt - b.mergedAt);
    const limited = (base && cached?.limited) || (got.length >= PR_LIMIT ? from : null);
    writeAtomic(path, JSON.stringify({ fetchedAt: o.now, since: keep, prs, limited }));
    return { prs, note: full(limited), stale: null, fetchedAt: o.now };
  } catch (e) {
    if (!cached)
      throw new Error(
        `gh failed (${(e as Error).message.split('\n')[0]}) and ${existsSync(path) ? 'cache/prs.json is unreadable' : 'there is no cache/prs.json'}`,
        { cause: e },
      );
    const why = (e as Error).message.split('\n')[0]!;
    return {
      prs: cached.prs,
      note: full(cached.limited),
      fetchedAt: cached.fetchedAt,
      stale: {
        newest: newestPR(cached.prs)?.number ?? null,
        fetchedAt: cached.fetchedAt,
        why: covers ? why : `${why}; the cache is for --since ${cached.since ?? '?'}`,
      },
    };
  }
}

// The cached PR list as it is, never refetched (`pnpm usage estimate` stays offline); null with no cache or an
// unreadable one.
export function cachedPRs(
  cache: string,
): { prs: PR[]; fetchedAt: number; since: string | null; limited: string | null } | null {
  try {
    const c = JSON.parse(readFileSync(join(cache, 'prs.json'), 'utf8'));
    return Array.isArray(c?.prs) && Number.isFinite(c.fetchedAt)
      ? {
          prs: c.prs as PR[],
          fetchedAt: Number(c.fetchedAt),
          // a since that isn't a real day reads as none (it seeds the search's lookback)
          since:
            typeof c.since === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(c.since) &&
            Number.isFinite(Date.parse(`${c.since}T00:00:00Z`))
              ? c.since
              : null,
          limited: typeof c.limited === 'string' ? c.limited : null,
        }
      : null;
  } catch {
    return null;
  }
}

// Opening times for cached PRs that have none (cached before gh.ts asked, or by a checkout that doesn't): one light
// query, merged by number. Returns the PRs, or throws with the cache as it was.
export async function backfillCreated(cache: string, gh: GhText = ghText): Promise<PR[]> {
  const path = join(cache, 'prs.json');
  const c = cachedPRs(cache);
  if (!c) return [];
  const bare = c.prs.filter((p) => p.createdAt === undefined);
  if (!bare.length) return c.prs;
  const oldest = Math.min(...bare.map((p) => p.mergedAt));
  const from = new Date(oldest - DAY_MS).toISOString().slice(0, 10);
  const args = prArgs(from, from);
  args[args.length - 1] = 'number,createdAt';
  const raw = JSON.parse(await gh(args).catch(() => gh(args)));
  if (!Array.isArray(raw)) throw new Error('gh pr list: not an array');
  const at = new Map<number, number>();
  for (const r of raw as { number?: unknown; createdAt?: unknown }[]) {
    const t = Date.parse(String(r?.createdAt));
    if (typeof r?.number === 'number' && Number.isFinite(t)) at.set(r.number, t);
  }
  const now = cachedPRs(cache) ?? c; // another run may have refreshed it since
  const prs = now.prs.map((p) => {
    const createdAt = p.createdAt ?? at.get(p.number);
    return createdAt === undefined ? p : { ...p, createdAt };
  });
  writeAtomic(path, JSON.stringify({ ...now, prs }));
  return prs;
}
