// Tasks the UI creates get their ids from the server's responses: the browser's POST /api/<create> replies
// are read here and appended to the ledger, so cleanup can delete them by id like any API-made task. A
// place, category, recurring series or mock added in the app (upsertPlace / upsertCategory / upsertSeries /
// upsertMock with no id) is
// recorded the same way; an upsert naming an id is an edit of an existing row and is never recorded — cleanup would
// delete a row the run didn't make.
// A push device Settings' Enable subscribed (subscribePush) is recorded by the id the server answered with,
// so cleanup removes it like one the API subscribed. A capture token Settings › Capture's Make token minted
// (mintScopedToken) is recorded by its `info.id` — the plaintext beside it in the response is never kept.
// Fuel's writes answer what they made: logFood and importFuel a `created` list (read alone, never the day view's
// entries — those include rows the call didn't make), setNutritionTargets and a new upsertFood a `created` flag;
// each id goes in kind-prefixed (api/core.ts FUEL_VIA), an entry with its day. A dry-run import makes nothing.
// The Body page's logActivity sends its own id, so it is recorded off the request as it goes out
// (activityIdsOfLog), as the API client does: a lost answer still leaves it ledgered. Its `created` answer (each id
// with the view's day) records one sent without an id; a retry that re-sends its id answers an empty list.
// An import's day meta and profile have no id in the answer: they're read off the request (metaIdsOfImport) and
// recorded as it goes out, as the API client does.
import {
  isCalendarDay,
  ledgerIdsOfActivity,
  ledgerIdsOfImport,
  ledgerIdsOfWrite,
} from './api/fuel';
import { fuelActivityId, fuelFoodId, fuelMetaId, fuelProfileId, fuelTargetsId } from './api/core';

export const CREATE_METHODS = [
  'createTask',
  'createTasks',
  'splitTask',
  'upsertPlace',
  'upsertSeries',
  'upsertCategory',
  'subscribePush',
  'createLogEntry',
  'mintScopedToken',
  'upsertMock',
  'logFood',
  'importFuel',
  'setNutritionTargets',
  'upsertFood',
  'logActivity',
] as const;
const UPSERTS: readonly string[] = [
  'upsertPlace',
  'upsertSeries',
  'upsertCategory',
  'upsertMock',
  'upsertFood',
];
type CreateMethod = (typeof CREATE_METHODS)[number];

const isCreate = (m: string): m is CreateMethod =>
  (CREATE_METHODS as readonly string[]).includes(m);
const idOf = (v: unknown): string | undefined =>
  v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string'
    ? (v as { id: string }).id
    : undefined;

// The method a POST /api/<method> URL names, or undefined.
export function methodOf(url: string): string | undefined {
  const m = /\/api\/([A-Za-z]+)(?:[/?#]|$)/.exec(new URL(url).pathname);
  return m?.[1];
}

// The day-meta and profile ids an importFuel request will write (api/fuel.ts importFuel records the same): every
// day its `days` names, and the profile when it carries one; none for a dry run or a body that can't be read.
export function metaIdsOfImport(run: string, postData: string | null): string[] {
  try {
    const input = (JSON.parse(postData ?? '') as { args?: unknown[] }).args?.[0] as
      { dryRun?: unknown; days?: unknown; profile?: unknown } | undefined;
    if (!input || typeof input !== 'object' || input.dryRun) return [];
    const days = Array.isArray(input.days)
      ? input.days
          .map((d) => (d as { day?: unknown } | null)?.day)
          .filter((d): d is string => typeof d === 'string' && isCalendarDay(d))
      : [];
    return [...new Set(days)]
      .map((d) => fuelMetaId(run, d))
      .concat(input.profile ? [fuelProfileId(run)] : []);
  } catch {
    return [];
  }
}

// The ledger id a logActivity request names (its day and client id); none without an id or a readable day.
export function activityIdsOfLog(postData: string | null): string[] {
  try {
    const input = (JSON.parse(postData ?? '') as { args?: unknown[] }).args?.[0] as
      { day?: unknown; id?: unknown } | undefined;
    return input &&
      typeof input.id === 'string' &&
      typeof input.day === 'string' &&
      isCalendarDay(input.day)
      ? [fuelActivityId(input.day, input.id)]
      : [];
  } catch {
    return [];
  }
}

// Whether this POST creates: always, except an upsert whose input names an id (an edit). A body that can't be
// read isn't recorded — the run's end-of-run place/category check then reports the row as appeared.
export function isCreateRequest(method: string, postData: string | null): boolean {
  if (!isCreate(method)) return false;
  if (!UPSERTS.includes(method)) return true;
  try {
    const input = (JSON.parse(postData ?? '') as { args?: unknown[] }).args?.[0];
    return !!input && typeof input === 'object' && (input as { id?: unknown }).id === undefined;
  } catch {
    return false;
  }
}

// `ownsSplitParent(original, parent)` guards the split: deleting a parent deletes its parts, so a split's parent
// is recorded only when the split task was ours AND the parent didn't exist before the run (pipeline.ts). The
// MCP hook's rule is the same idea from what it can see (.claude/hooks/mcp-dev-ledger.sh); cleanup also checks
// the server for unknown parts before every delete.
export function idsFromCreateResponse(
  method: string,
  json: unknown,
  ownsSplitParent: (original: string, parent: string) => boolean = () => false,
): string[] {
  if (!isCreate(method)) return [];
  const o = (json ?? {}) as Record<string, unknown>;
  if (method === 'logFood')
    return Array.isArray(o.created) && typeof (o.view as { day?: unknown })?.day === 'string'
      ? ledgerIdsOfWrite(o as { view: { day: string }; created: string[] })
      : [];
  if (method === 'logActivity')
    return Array.isArray(o.created) && typeof (o.view as { day?: unknown })?.day === 'string'
      ? ledgerIdsOfActivity(o as { view: { day: string }; created: string[] })
      : [];
  if (method === 'importFuel') {
    const c = o.created as { foods?: unknown; targets?: unknown; entries?: unknown } | undefined;
    return c && Array.isArray(c.foods) && Array.isArray(c.targets) && Array.isArray(c.entries)
      ? ledgerIdsOfImport(o as Parameters<typeof ledgerIdsOfImport>[0])
      : [];
  }
  if (method === 'setNutritionTargets') {
    const id = idOf(o.targets);
    return o.created === true && id ? [fuelTargetsId(id)] : [];
  }
  if (method === 'upsertFood') {
    const id = idOf(o.food);
    return o.created === true && id ? [fuelFoodId(id)] : [];
  }
  if (method === 'mintScopedToken')
    return [idOf((json as { info?: unknown } | null)?.info)].filter((x): x is string => !!x);
  if (
    method === 'createTask' ||
    method === 'subscribePush' ||
    method === 'createLogEntry' ||
    UPSERTS.includes(method)
  )
    return [idOf(json)].filter((x): x is string => !!x);
  if (method === 'createTasks')
    return Array.isArray(json) ? json.map(idOf).filter((x): x is string => !!x) : [];
  // splitTask → { parent, original, followUp }: the follow-up is always new.
  const r = json as { parent?: unknown; original?: unknown; followUp?: unknown } | null;
  const original = idOf(r?.original);
  const parentId = idOf(r?.parent);
  const parent = original && parentId && ownsSplitParent(original, parentId) ? parentId : undefined;
  return [parent, idOf(r?.followUp)].filter((x): x is string => !!x);
}
