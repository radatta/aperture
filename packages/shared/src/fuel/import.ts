// The Fuel importer's pure half: detect what a pasted or picked file is, map its rows to Fuel inputs with
// stable ids, and cut it into chunks for importFuel. The file never reaches the repo: it is read on the
// device at run time. Three inputs: a seed (days, usuals, meta.settings, optional profile), a food-library
// array (bare or under `foods`), or a markdown file whose first ```json block is such an array.
import { isDayKey } from '../dates';
import type {
  FoodBasis,
  FoodInput,
  FoodSource,
  FuelConfidence,
  FuelImportChunk,
  LogFoodItem,
  ProfileInput,
  ServingUnit,
  TargetsInput,
} from './types';
import { FOOD_SOURCES, FUEL_LIMITS } from './types';
import { foldTag, normText } from './foods';

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// 64-bit FNV-1a, as two 32-bit halves (no BigInt needed).
function fnv64(s: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c ^ (h1 >>> 7), 0x01000193) >>> 0;
  }
  return [h1, h2];
}

// A ULID-shaped id that is the same every run for the same key: the time part is the day's noon (UTC), so
// imported ids sort by day; the rest is the key's hash.
export function stableId(day: string, key: string): string {
  let t = Date.UTC(
    Number(day.slice(0, 4)),
    Number(day.slice(5, 7)) - 1,
    Number(day.slice(8, 10)),
    12,
  );
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = ENCODING.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  const [a, b] = fnv64(key);
  const [c, d] = fnv64(`${key}#2`);
  let rand = '';
  for (const n of [a, b, c, d])
    for (let i = 0; i < 4; i++) rand += ENCODING.charAt((n >>> (i * 5)) & 31);
  return time + rand;
}

export type FuelImportKind = 'seed' | 'library';

export interface ParsedFuelImport {
  kind: FuelImportKind;
  foods: FoodInput[];
  entries: (LogFoodItem & { id: string; day: string; seq: number })[];
  days: { day: string; partial: boolean | null; note: string }[];
  targets: (TargetsInput & { id: string })[];
  profile: ProfileInput | null;
  skipped: { row: string; reason: string }[];
  counts: { weightsSkipped: number; servingUnitAssumed: number };
  tags: string[]; // distinct allergen tags in the file, folded
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

// The leading word decides: "high for macros; medium for allergens" → high. Anything else is low.
export function normConfidence(v: unknown): FuelConfidence {
  const w = typeof v === 'string' ? /^[a-z]+/i.exec(v.trim())?.[0]?.toLowerCase() : undefined;
  return w === 'high' || w === 'medium' || w === 'low' ? w : 'low';
}

// What the server refuses, checked here first: one row it won't take would stop the whole file, so the row is
// skipped and named instead (lambdas/src/rpc/argSpecs.test.ts holds the two together). Names, amounts and notes
// are trimmed; nothing else is, since a cut date, tag or link would be saved as a wrong fact.
const MAX = { word: 64, label: 200, url: 20_000 } as const;

// The first of these columns whose text is over `max`, as a skip reason.
function tooLong(r: Record<string, unknown>, max: number, ...keys: string[]): string | null {
  const k = keys.find((x) => (str(r[x])?.length ?? 0) > max);
  return k ? `${k} is over ${max.toLocaleString('en-US')} characters` : null;
}
const badTags = (tags: readonly string[], key = 'allergens'): string | null =>
  tags.length > FUEL_LIMITS.allergens
    ? `${key} has over ${FUEL_LIMITS.allergens} tags`
    : tags.some((t) => t.length > FUEL_LIMITS.allergenTag)
      ? `${key} has a tag over ${FUEL_LIMITS.allergenTag} characters`
      : null;
const badMacro = (...xs: number[]): string | null =>
  xs.some((x) => x < 0 || x > FUEL_LIMITS.macroMax)
    ? `a macro is outside 0 to ${FUEL_LIMITS.macroMax.toLocaleString('en-US')}`
    : null;

const BASES: readonly FoodBasis[] = ['per_serving', 'per_100g', 'per_100ml'];
const SOURCES: readonly FoodSource[] = FOOD_SOURCES;

function basisOf(v: unknown): FoodBasis | null {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (BASES.includes(s as FoodBasis)) return s as FoodBasis;
  if (s === '' || /serving|each|per bottle|per can|per link|per bun/.test(s)) return 'per_serving';
  if (/100\s*g/.test(s)) return 'per_100g';
  if (/100\s*ml/.test(s)) return 'per_100ml';
  return null;
}

// The input text → its JSON value: a JSON document, or the first ```json block of a markdown file.
export function extractJson(text: string): unknown {
  const t = text.trim();
  if (t.startsWith('{') || t.startsWith('[')) return JSON.parse(t);
  const m = /```json\s*\n([\s\S]*?)\n\s*```/i.exec(t);
  if (!m)
    throw new Error('No JSON found: give a JSON file, or a markdown file with a ```json block');
  return JSON.parse(m[1]!);
}

const clipName = (name: string) => name.slice(0, FUEL_LIMITS.name);

function libraryRow(r: Record<string, unknown>, i: number, out: ParsedFuelImport): void {
  const label = `row ${i + 1}`;
  const name = str(r.item) ?? str(r.name);
  if (!name) return void out.skipped.push({ row: label, reason: 'no name' });
  const cal = num(r.cal);
  const p = num(r.protein_g ?? r.proteinG ?? r.p);
  const f = num(r.fat_g ?? r.fatG ?? r.f);
  const c = num(r.carbs_g ?? r.carbsG ?? r.c);
  if (cal == null || p == null || f == null || c == null)
    return void out.skipped.push({
      row: `${label} (${clipName(name)})`,
      reason: 'a macro is missing',
    });
  const basis = basisOf(r.basis ?? r.per);
  if (!basis)
    return void out.skipped.push({
      row: `${label} (${clipName(name)})`,
      reason: `unknown basis "${clipName(String(r.basis))}"`,
    });
  const chain = str(r.chain);
  const brand = chain ?? str(r.brand_or_chain) ?? str(r.brand);
  const servingSize = num(r.serving_g_or_ml ?? r.servingSize);
  let servingUnit: ServingUnit | null = null;
  let assumed = false;
  const su = str(r.serving_unit ?? r.servingUnit)?.toLowerCase();
  if (su === 'g' || su === 'ml') servingUnit = su;
  else if (servingSize != null) {
    servingUnit = basis === 'per_100ml' ? 'ml' : 'g';
    assumed = true;
  }
  const allergens = Array.isArray(r.allergens)
    ? (r.allergens as unknown[]).filter((a): a is string => typeof a === 'string' && !!foldTag(a))
    : r.allergens === undefined
      ? undefined
      : null;
  const bad =
    badMacro(cal, p, f, c) ??
    tooLong(r, MAX.label, 'chain', 'brand_or_chain', 'brand', 'serving_label', 'servingLabel') ??
    tooLong(r, MAX.word, 'as_of', 'asOf') ??
    tooLong(r, MAX.url, 'source_url', 'sourceUrl') ??
    badTags(allergens ?? []);
  if (bad) return void out.skipped.push({ row: `${label} (${clipName(name)})`, reason: bad });
  if (assumed) out.counts.servingUnitAssumed++;
  for (const a of allergens ?? []) if (!out.tags.includes(foldTag(a))) out.tags.push(foldTag(a));
  const src = str(r.source);
  // A column the file lacks stays undefined: a new food takes its default, a known one keeps what it has.
  const given = <T>(keys: string[], v: T) => (keys.some((k) => r[k] !== undefined) ? v : undefined);
  out.foods.push({
    name: name.slice(0, FUEL_LIMITS.name),
    brand,
    kind: chain ? 'restaurant' : undefined,
    basis,
    servingLabel: given(['serving_label', 'servingLabel'], str(r.serving_label ?? r.servingLabel)),
    servingSize: given(
      ['serving_g_or_ml', 'servingSize'],
      servingSize != null && servingSize > 0 ? servingSize : null,
    ),
    servingUnit: servingUnit ?? given(['serving_unit', 'servingUnit'], null),
    cal,
    proteinG: p,
    fatG: f,
    carbsG: c,
    sugarG: given(['sugar_g', 'sugarG'], num(r.sugar_g ?? r.sugarG)),
    fiberG: given(['fiber_g', 'fiberG'], num(r.fiber_g ?? r.fiberG)),
    sodiumMg: given(['sodium_mg', 'sodiumMg'], num(r.sodium_mg ?? r.sodiumMg)),
    allergens,
    source: given(
      ['source'],
      src && SOURCES.includes(src as FoodSource) ? (src as FoodSource) : 'import',
    ),
    sourceUrl: given(['source_url', 'sourceUrl'], str(r.source_url ?? r.sourceUrl)),
    asOf: given(['as_of', 'asOf'], str(r.as_of ?? r.asOf)),
    confidence: given(['confidence'], normConfidence(r.confidence)),
    place: chain ?? undefined,
    notes: given(
      ['note', 'notes', 'detail'],
      (str(r.note ?? r.notes ?? r.detail) ?? '').slice(0, FUEL_LIMITS.note),
    ),
  });
}

// A field the server would refuse is left out and named; the rest of the profile still comes in.
function profileOf(v: unknown, skipped: ParsedFuelImport['skipped']): ProfileInput | null {
  const p = obj(v);
  if (!p) return null;
  const allergens = Array.isArray(p.allergens)
    ? (p.allergens as unknown[]).filter((a): a is string => typeof a === 'string' && !!foldTag(a))
    : undefined;
  const ok = (bad: string | null) => {
    if (bad) skipped.push({ row: 'profile', reason: bad });
    return !bad;
  };
  // Only the fields the file carries: an import never blanks what the user set since.
  const out: ProfileInput = {};
  const has = (a: string, b: string) => p[a] !== undefined || p[b] !== undefined;
  if (has('heightCm', 'height_cm')) out.heightCm = num(p.heightCm ?? p.height_cm);
  if (has('birthYear', 'birth_year')) out.birthYear = num(p.birthYear ?? p.birth_year);
  if (p.sex !== undefined && ok(tooLong(p, MAX.word, 'sex'))) out.sex = str(p.sex);
  if (allergens && ok(badTags(allergens))) out.allergens = allergens;
  if (
    has('allergenNotes', 'allergen_notes') &&
    ok(tooLong(p, FUEL_LIMITS.note, 'allergenNotes', 'allergen_notes'))
  )
    out.allergenNotes = str(p.allergenNotes ?? p.allergen_notes) ?? '';
  if (has('dietNotes', 'diet_notes') && ok(tooLong(p, FUEL_LIMITS.note, 'dietNotes', 'diet_notes')))
    out.dietNotes = str(p.dietNotes ?? p.diet_notes) ?? '';
  if (
    has('activityNote', 'activity_note') &&
    ok(tooLong(p, FUEL_LIMITS.note, 'activityNote', 'activity_note'))
  )
    out.activityNote = str(p.activityNote ?? p.activity_note) ?? '';
  return out;
}

export function parseFuelImport(text: string): ParsedFuelImport {
  const v = extractJson(text);
  const out: ParsedFuelImport = {
    kind: 'library',
    foods: [],
    entries: [],
    days: [],
    targets: [],
    profile: null,
    skipped: [],
    counts: { weightsSkipped: 0, servingUnitAssumed: 0 },
    tags: [],
  };
  const root = obj(v);
  const list = Array.isArray(v) ? v : Array.isArray(root?.foods) ? (root.foods as unknown[]) : null;
  if (list) {
    list.forEach((r, i) => {
      const o = obj(r);
      if (o) libraryRow(o, i, out);
      else out.skipped.push({ row: `row ${i + 1}`, reason: 'not an object' });
    });
    out.profile = profileOf(root?.profile, out.skipped);
    return out;
  }
  if (!root || !obj(root.days))
    throw new Error('Not a Fuel file: expected a seed (days) or a food-library array');
  out.kind = 'seed';
  // Usuals: per-serving or per-100 g rows, in their own order.
  const usuals = obj(root.usuals) ?? {};
  Object.entries(usuals).forEach(([key, u], i) => {
    const o = obj(u);
    if (!o) return void out.skipped.push({ row: `usual ${key}`, reason: 'not an object' });
    const before = out.foods.length;
    libraryRow({ ...o, basis: o.basis ?? o.per }, i, out);
    const f = out.foods[before];
    if (!f) return;
    f.isUsual = true;
    f.usualOrder = num(o.order) ?? i + 1;
    const def = num(o.defaultAmount ?? o.default);
    f.defaultAmount = def != null && def > 0 ? def : null;
  });
  // Days: entries carry the eaten amount's macros, so the fraction is 1 and the amount stays as said.
  const days = obj(root.days)!;
  const allDays = Object.keys(days).filter(isDayKey).sort();
  for (const day of allDays) {
    const d = obj(days[day]);
    if (!d) {
      out.skipped.push({ row: day, reason: 'not an object' });
      continue;
    }
    const seen = new Map<string, number>();
    const entries = Array.isArray(d.entries) ? (d.entries as unknown[]) : [];
    entries.forEach((e, i) => {
      const o = obj(e);
      const name = str(o?.name);
      const cal = num(o?.cal);
      const p = num(o?.p ?? o?.proteinG);
      const f = num(o?.f ?? o?.fatG);
      const c = num(o?.c ?? o?.carbsG);
      if (!o || !name || cal == null || p == null || f == null || c == null)
        return void out.skipped.push({
          row: `${day} entry ${i + 1}`,
          reason: 'a name or macro is missing',
        });
      const bad = badMacro(cal, p, f, c);
      if (bad)
        return void out.skipped.push({
          row: `${day} entry ${i + 1} (${clipName(name)})`,
          reason: bad,
        });
      const amountText = (str(o.amount ?? o.amountText) ?? '').slice(0, FUEL_LIMITS.amountText);
      const tuple = `${day}|${normText(name)}|${normText(amountText)}|${cal}`;
      const n = (seen.get(tuple) ?? 0) + 1;
      seen.set(tuple, n);
      out.entries.push({
        id: stableId(day, `entry|${tuple}|${n}`),
        day,
        seq: i,
        name: name.slice(0, FUEL_LIMITS.name),
        amountText,
        fractionEaten: 1,
        cal,
        proteinG: p,
        fatG: f,
        carbsG: c,
        source: 'import',
        confidence: normConfidence(o.confidence ?? 'medium'),
      });
    });
    const partial = typeof d.partial === 'boolean' ? d.partial : null;
    const note = (str(d.note) ?? '').slice(0, FUEL_LIMITS.note);
    if (partial != null || note) out.days.push({ day, partial, note });
  }
  const s = obj(obj(root.meta)?.settings);
  if (s) {
    const cal = num(s.calTarget);
    const proteinG = num(s.proteinTarget);
    const fatG = num(s.fatTarget);
    const carbsG = num(s.carbTarget ?? s.carbsTarget);
    const setOn = str(s.setOn);
    if (
      cal != null &&
      proteinG != null &&
      fatG != null &&
      carbsG != null &&
      setOn &&
      isDayKey(setOn) &&
      !badMacro(cal, proteinG, fatG, carbsG)
    ) {
      const m = { cal, proteinG, fatG, carbsG };
      // A backfill version from the first logged day, so earlier days have a target too.
      if (allDays[0] && allDays[0] < setOn)
        out.targets.push({
          id: stableId(allDays[0], 'targets'),
          effectiveFrom: allDays[0],
          ...m,
          note: 'Backfill from the import',
        });
      out.targets.push({
        id: stableId(setOn, 'targets'),
        effectiveFrom: setOn,
        ...m,
        note: 'From the import',
      });
    } else
      out.skipped.push({
        row: 'meta.settings',
        reason: 'targets need four numbers from 0 to 20,000 and a setOn day',
      });
  }
  const w = root.weights;
  out.counts.weightsSkipped = Array.isArray(w)
    ? w.length
    : obj(w)
      ? Object.keys(w as object).length
      : 0;
  out.profile = profileOf(root.profile, out.skipped);
  return out;
}

// Foods go first (entries link to them by name on the server), then targets, days and entries. Each chunk
// holds at most `size` rows in all.
export function chunkFuelImport(
  p: ParsedFuelImport,
  size: number = FUEL_LIMITS.importRows,
): FuelImportChunk[] {
  const chunks: FuelImportChunk[] = [];
  for (let i = 0; i < p.foods.length; i += size) chunks.push({ foods: p.foods.slice(i, i + size) });
  const rest: (
    | { t: 'target'; v: (typeof p.targets)[number] }
    | { t: 'day'; v: (typeof p.days)[number] }
    | { t: 'entry'; v: (typeof p.entries)[number] }
  )[] = [
    ...p.targets.map((v) => ({ t: 'target' as const, v })),
    ...p.days.map((v) => ({ t: 'day' as const, v })),
    ...p.entries.map((v) => ({ t: 'entry' as const, v })),
  ];
  for (let i = 0; i < rest.length; i += size) {
    const c: FuelImportChunk = {};
    for (const r of rest.slice(i, i + size)) {
      if (r.t === 'target') (c.targets ??= []).push(r.v);
      else if (r.t === 'day') (c.days ??= []).push(r.v);
      else (c.entries ??= []).push(r.v);
    }
    chunks.push(c);
  }
  if (p.profile) (chunks[0] ??= {}).profile = p.profile;
  return chunks;
}

// A check writes nothing, so each chunk brings the file's profile: its warnings match the import's, where the
// first chunk has saved it.
export const dryRunChunks = (p: ParsedFuelImport, size?: number): FuelImportChunk[] =>
  chunkFuelImport(p, size).map((c) => ({
    ...c,
    ...(p.profile && { profile: p.profile }),
    dryRun: true,
  }));

// The span of days a seed covers, for the read-back after an import.
export const importSpan = (p: ParsedFuelImport): { from: string; to: string } | null => {
  const days = [...new Set(p.entries.map((e) => e.day))].sort();
  return days.length ? { from: days[0]!, to: days[days.length - 1]! } : null;
};
