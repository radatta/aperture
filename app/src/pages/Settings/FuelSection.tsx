import { useEffect, useRef, useState } from 'react';
import {
  AUTH_HEADER,
  chunkFuelImport,
  dryRunChunks,
  FUEL_LIMITS,
  parseFuelImport,
} from '@aperture/shared';
import type {
  FuelImportResult,
  FuelWarning,
  NutritionTargets,
  ParsedFuelImport,
} from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Field } from '../../components/Field';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { Textarea } from '../../components/Textarea';
import { ChevronRightIcon } from '../../components/icons';
import { cx } from '../../lib/cx';
import { dotLine } from '../../lib/format';
import { useDisclosure } from '../../lib/useDisclosure';
import {
  useDeleteTargets,
  useFuelTargets,
  useFuelToday,
  useImportFuel,
  useNutritionProfile,
  useSetProfile,
  useSetTargets,
} from '../../data/hooks/useFuel';
import { useScopedTokens } from '../../data/hooks/useScopedTokens';
import { AllergensCard } from './AllergensCard';
import { tagsOf } from './allergenTags';
import { MintToken, TokenRow } from './CaptureTokensSection';
import { CopyField, TokenReveal } from './PlacesSection';
import { SectionFlag, SettingsSection } from './SettingsSection';

const errText = (e: unknown) => (e instanceof Error ? e.message : 'Couldn’t save — try again.');
const n = (x: number) => Math.round(x).toLocaleString('en-US');

// Settings › Fuel (docs/areas/fuel): the daily targets (versioned — a change starts on a day and earlier days
// keep theirs), the profile the model reads before it suggests food, the importer, and the steps Shortcut's
// token. The header says today's calories; "No targets" only after a read that found none in effect.
export function FuelSection() {
  const targets = useFuelTargets().data;
  const live = targets?.live;
  return (
    <SettingsSection
      id="fuel"
      title="Fuel"
      summary={targets ? (live ? `${n(live.cal)} cal` : 'No targets') : null}
    >
      <TargetsCard />
      <ProfileCard />
      <AllergensCard />
      <ImportCard />
      <HealthTokens />
    </SettingsSection>
  );
}

// --- Targets ----------------------------------------------------------------

const targetLine = (t: NutritionTargets) =>
  dotLine([
    `${n(t.cal)} cal`,
    `${n(t.proteinG)} g protein`,
    `${n(t.fatG)} g fat`,
    `${n(t.carbsG)} g carbs`,
    ...(t.steps != null ? [`${n(t.steps)} steps`] : []),
    ...(t.fluxDaysPerWeek != null
      ? [`Flux ${t.fluxDaysPerWeek} ${t.fluxDaysPerWeek === 1 ? 'day' : 'days'} a week`]
      : []),
    ...(t.calFloor ? [`minimum ${n(t.calFloor)} cal`] : []),
  ]);

const TARGET_FIELDS = [
  ['cal', 'Cal'],
  ['proteinG', 'Protein g'],
  ['fatG', 'Fat g'],
  ['carbsG', 'Carbs g'],
  ['steps', 'Steps'],
  ['fluxDaysPerWeek', 'Flux days a week'],
  ['calFloor', 'Minimum cal'],
] as const;
const BLANK: Record<TargetKey, string> = {
  cal: '',
  proteinG: '',
  fatG: '',
  carbsG: '',
  steps: '',
  fluxDaysPerWeek: '',
  calFloor: '',
};
type TargetKey = (typeof TARGET_FIELDS)[number][0];

function TargetsCard() {
  const q = useFuelTargets();
  const today = useFuelToday();
  const set = useSetTargets();
  const [from, setFrom] = useState('');
  const [vals, setVals] = useState<Record<TargetKey, string>>(BLANK);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const versions = [...(q.data?.versions ?? [])].sort((a, b) =>
    b.effectiveFrom.localeCompare(a.effectiveFrom),
  );
  const live = q.data?.live ?? null;

  async function save() {
    if (set.isPending) return;
    const patch: Partial<Record<TargetKey, number>> = {};
    for (const [k, label] of TARGET_FIELDS) {
      const v = vals[k].trim();
      if (!v) continue;
      const x = Number(v);
      const max = FUEL_LIMITS.fluxGoalMax;
      if (k === 'fluxDaysPerWeek' && !(Number.isInteger(x) && x >= 0 && x <= max))
        return setMsg({ ok: false, text: `${label} must be a whole number from 0 to ${max}.` });
      if (!Number.isFinite(x) || x < 0)
        return setMsg({ ok: false, text: `${label} must be a number, 0 or more.` });
      if (k === 'calFloor' && !Number.isInteger(x))
        return setMsg({ ok: false, text: `${label} must be a whole number.` });
      patch[k] = x;
    }
    if (Object.keys(patch).length === 0)
      return setMsg({ ok: false, text: 'Type at least one number to change.' });
    setMsg(null);
    try {
      await set.mutateAsync({ effectiveFrom: from || today, ...patch });
      setVals(BLANK);
      setMsg({ ok: true, text: 'Saved' });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) }); // the typed numbers stay
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Daily targets</Text>
      {q.isError && !q.data ? (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError onRetry={() => void q.refetch()}>Couldn’t load your targets.</LoadError>
        </>
      ) : !q.data ? (
        <Text size="sm" tone="muted">
          Loading…
        </Text>
      ) : (
        <>
          <Text size="sm" tone={live ? undefined : 'muted'} tabular>
            {live ? `Today: ${targetLine(live)}` : 'No targets yet — Fuel shows totals only.'}
          </Text>
          {versions.length > 0 && (
            <ul aria-label="Target versions" className="flex flex-col gap-1">
              {versions.map((v) => (
                <TargetRow key={v.id} t={v} />
              ))}
            </ul>
          )}
        </>
      )}
      <form
        aria-label="New targets"
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Text size="sm" tone="muted">
          A change starts on its day; earlier days keep theirs. Blank numbers carry over. Minimum
          cal is the least a day should end on: 0 turns it off.
        </Text>
        <Field
          label="Starting"
          type="date"
          value={from || today}
          onChange={(e) => setFrom(e.target.value)}
        />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {TARGET_FIELDS.map(([k, label]) => (
            <Field
              key={k}
              label={label}
              inputMode="numeric"
              value={vals[k]}
              placeholder={live ? String(live[k] ?? '') : ''}
              onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))}
            />
          ))}
        </div>
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" aria-disabled={set.isPending}>
            Save targets
          </Button>
          <span role="status" className="empty:hidden">
            {msg?.ok && (
              <Text size="sm" tone="muted">
                {msg.text}
              </Text>
            )}
          </span>
        </div>
        <div role="alert" className="empty:hidden">
          {msg && !msg.ok && (
            <Text size="sm" tone="danger">
              <SectionFlag tone="danger" label="Not saved" />
              {msg.text}
            </Text>
          )}
        </div>
      </form>
    </Card>
  );
}

function TargetRow({ t }: { t: NutritionTargets }) {
  const del = useDeleteTargets();
  const [confirm, setConfirm] = useState(false);
  return (
    <li className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <Text size="sm" tabular className="min-w-0">
          <Text size="sm" weight="medium">
            From {t.effectiveFrom}
          </Text>{' '}
          {targetLine(t)}
        </Text>
        {!confirm && (
          <Button
            variant="quiet"
            size="sm"
            aria-label={`Remove targets from ${t.effectiveFrom}`}
            onClick={() => setConfirm(true)}
          >
            Remove…
          </Button>
        )}
      </div>
      {confirm && (
        <div className="flex flex-wrap items-center gap-2">
          <Text size="sm" tone="muted" className="basis-full">
            Days from {t.effectiveFrom} go back to the version before it.
          </Text>
          <Button
            variant="gold"
            size="sm"
            disabled={del.isPending}
            onClick={() => del.mutate(t.id, { onSuccess: () => setConfirm(false) })}
          >
            Remove
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>
            Cancel
          </Button>
        </div>
      )}
      <span role="alert" className="empty:hidden">
        {del.isError && (
          <Text size="xs" tone="danger">
            <SectionFlag tone="danger" label="Not done" />
            Couldn’t remove — {errText(del.error)}
          </Text>
        )}
      </span>
    </li>
  );
}

// --- Profile ----------------------------------------------------------------

function ProfileCard() {
  const q = useNutritionProfile();
  const set = useSetProfile();
  const [draft, setDraft] = useState<{
    allergens: string;
    allergenNotes: string;
    dietNotes: string;
  } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const p = q.data;
  const shown = draft ?? {
    allergens: (p?.allergens ?? []).join(', '),
    allergenNotes: p?.allergenNotes ?? '',
    dietNotes: p?.dietNotes ?? '',
  };
  const edit = (k: keyof typeof shown, v: string) => {
    setMsg(null);
    setDraft({ ...shown, [k]: v });
  };

  async function save() {
    if (set.isPending || !draft) return;
    try {
      await set.mutateAsync({
        allergens: tagsOf(draft.allergens),
        allergenNotes: draft.allergenNotes.trim(),
        dietNotes: draft.dietNotes.trim(),
      });
      setDraft(null);
      setMsg({ ok: true, text: 'Saved' });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) }); // the draft stays
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Allergens and food rules</Text>
      <Text size="sm" tone="muted">
        Claude reads these before it suggests or logs food, and Aperture warns when a logged food
        carries one of these tags.
      </Text>
      {q.isError && !p ? (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError onRetry={() => void q.refetch()}>Couldn’t load your food rules.</LoadError>
        </>
      ) : q.isPending ? (
        <Text size="sm" tone="muted">
          Loading…
        </Text>
      ) : (
        <form
          aria-label="Food rules"
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field
            label="Allergen tags, comma-separated"
            value={shown.allergens}
            onChange={(e) => edit('allergens', e.target.value)}
            autoComplete="off"
          />
          <Textarea
            label="Allergen notes"
            rows={2}
            autogrow
            value={shown.allergenNotes}
            onChange={(e) => edit('allergenNotes', e.target.value)}
          />
          <Textarea
            label="Diet notes"
            rows={2}
            autogrow
            value={shown.dietNotes}
            onChange={(e) => edit('dietNotes', e.target.value)}
          />
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" aria-disabled={!draft || set.isPending}>
              Save rules
            </Button>
            <span role="status" className="empty:hidden">
              {msg?.ok && (
                <Text size="sm" tone="muted">
                  {msg.text}
                </Text>
              )}
            </span>
          </div>
          <div role="alert" className="empty:hidden">
            {msg && !msg.ok && (
              <Text size="sm" tone="danger">
                <SectionFlag tone="danger" label="Not saved" />
                {msg.text}
              </Text>
            )}
          </div>
        </form>
      )}
    </Card>
  );
}

// --- Import -----------------------------------------------------------------

const EMPTY_RESULT: FuelImportResult = {
  foods: { created: 0, updated: 0, unchanged: 0, deletedEarlier: 0, keptAllergens: 0 },
  entries: { created: 0, unchanged: 0, deletedEarlier: 0 },
  days: { written: 0, unchanged: 0 },
  targets: { created: 0, unchanged: 0 },
  profile: 'none',
  created: { foods: [], targets: [], entries: [] },
  warnings: [],
};
function addResult(a: FuelImportResult, b: FuelImportResult): FuelImportResult {
  return {
    foods: {
      created: a.foods.created + b.foods.created,
      updated: a.foods.updated + b.foods.updated,
      unchanged: a.foods.unchanged + b.foods.unchanged,
      deletedEarlier: a.foods.deletedEarlier + b.foods.deletedEarlier,
      keptAllergens: a.foods.keptAllergens + b.foods.keptAllergens,
    },
    entries: {
      created: a.entries.created + b.entries.created,
      unchanged: a.entries.unchanged + b.entries.unchanged,
      deletedEarlier: a.entries.deletedEarlier + b.entries.deletedEarlier,
    },
    days: {
      written: a.days.written + b.days.written,
      unchanged: a.days.unchanged + b.days.unchanged,
    },
    targets: {
      created: a.targets.created + b.targets.created,
      unchanged: a.targets.unchanged + b.targets.unchanged,
    },
    profile: b.profile !== 'none' ? b.profile : a.profile,
    created: {
      foods: [...a.created.foods, ...b.created.foods],
      targets: [...a.created.targets, ...b.created.targets],
      entries: [...a.created.entries, ...b.created.entries],
    },
    warnings: [...a.warnings, ...b.warnings],
  };
}

function resultLines(r: FuelImportResult, dry: boolean): string[] {
  const verb = dry ? 'would be' : 'were';
  return [
    `Foods: ${r.foods.created} new, ${r.foods.updated} updated, ${r.foods.unchanged} unchanged${r.foods.deletedEarlier ? `, ${r.foods.deletedEarlier} deleted earlier (left deleted)` : ''}`,
    ...(r.foods.keptAllergens
      ? [
          `Allergens: ${count(r.foods.keptAllergens, 'food keeps its tags', 'foods keep their tags')}, since the file doesn’t know them`,
        ]
      : []),
    `Entries: ${r.entries.created} new, ${r.entries.unchanged} already there${r.entries.deletedEarlier ? `, ${r.entries.deletedEarlier} deleted earlier (left deleted)` : ''}`,
    `Days: ${r.days.written} ${verb} written, ${r.days.unchanged} unchanged`,
    `Targets: ${r.targets.created} new, ${r.targets.unchanged} unchanged`,
    ...(r.profile !== 'none'
      ? [`Profile: ${r.profile === 'written' ? (dry ? 'would change' : 'saved') : 'unchanged'}`]
      : []),
  ];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const uniqueWarnings = (ws: FuelWarning[]) => [...new Set(ws.map((w) => w.text))];

type ImportState =
  | { step: 'idle' }
  | { step: 'checked'; parsed: ParsedFuelImport; dry: FuelImportResult }
  | { step: 'importing'; done: number; of: number }
  | { step: 'done'; parsed: ParsedFuelImport; result: FuelImportResult };

// Paste or pick a file; Check parses it here and asks the server for a dry run (nothing written); Import sends
// it in chunks. Every chunk is idempotent, so a stopped import is safe to run again: what landed is skipped.
function ImportCard() {
  const imp = useImportFuel();
  const [text, setText] = useState('');
  const [state, setState] = useState<ImportState>({ step: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const busy = imp.isPending || state.step === 'importing';

  const reset = (t: string) => {
    setText(t);
    setState({ step: 'idle' });
    setError(null);
  };

  async function check() {
    if (busy) return;
    if (!text.trim()) return setError('Paste a file’s text or pick a file first.');
    setError(null);
    let parsed: ParsedFuelImport;
    try {
      parsed = parseFuelImport(text);
    } catch (e) {
      return setError(errText(e));
    }
    try {
      let dry = EMPTY_RESULT;
      for (const c of dryRunChunks(parsed)) dry = addResult(dry, await imp.mutateAsync(c));
      setState({ step: 'checked', parsed, dry });
    } catch (e) {
      setError(`Couldn’t check the import: ${errText(e)}`);
    }
  }

  async function run(parsed: ParsedFuelImport) {
    if (busy) return;
    setError(null);
    const chunks = chunkFuelImport(parsed);
    let total = EMPTY_RESULT;
    for (let i = 0; i < chunks.length; i++) {
      setState({ step: 'importing', done: i, of: chunks.length });
      try {
        total = addResult(total, await imp.mutateAsync(chunks[i]!));
      } catch (e) {
        setState({ step: 'done', parsed, result: total });
        return setError(
          `Stopped at part ${i + 1} of ${chunks.length}: ${errText(e)}. What landed stays; Import again is safe — it skips what’s there.`,
        );
      }
    }
    setState({ step: 'done', parsed, result: total });
  }

  // The Import button is gone by then: the focus goes to what it did, unless it has moved to another field.
  const doneRef = useRef<HTMLElement>(null);
  const done = state.step === 'done';
  useEffect(() => {
    if (done && document.activeElement === document.body) doneRef.current?.focus();
  }, [done]);

  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Import</Text>
      <Text size="sm" tone="muted">
        A food library (JSON, or Markdown with a JSON block) or a full Fuel export. Check shows what
        would change; nothing is written until Import.
      </Text>
      <label className="flex flex-col gap-1 text-sm text-ink">
        <span>File</span>
        <input
          type="file"
          accept=".json,.md,.txt,application/json,text/markdown,text/plain"
          className="text-base text-ink-muted file:mr-3 file:rounded-full file:border file:border-solid file:border-line file:bg-panel file:px-3 file:py-1.5 file:text-base file:text-ink"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            void f.text().then(reset, () => setError('Couldn’t read that file.'));
          }}
        />
      </label>
      <Textarea
        label="Or paste it"
        rows={4}
        value={text}
        onChange={(e) => reset(e.target.value)}
        spellCheck={false}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" aria-disabled={busy} onClick={() => void check()}>
          Check
        </Button>
        {state.step === 'checked' && (
          <Button size="sm" aria-disabled={busy} onClick={() => void run(state.parsed)}>
            Import
          </Button>
        )}
        <span role="status" className="empty:hidden">
          {state.step === 'importing' && (
            <Text size="sm" tone="muted">
              Importing part {state.done + 1} of {state.of}…
            </Text>
          )}
        </span>
      </div>
      {state.step === 'checked' && <DryRun parsed={state.parsed} dry={state.dry} />}
      {state.step === 'done' && (
        <section
          ref={doneRef}
          tabIndex={-1}
          aria-label="Import result"
          className="flex flex-col gap-1 outline-none"
        >
          <Text size="sm" weight="medium">
            Imported
          </Text>
          {resultLines(state.result, false).map((l) => (
            <Text key={l} size="sm" tabular>
              {l}
            </Text>
          ))}
          <SkippedRows parsed={state.parsed} />
        </section>
      )}
      <div role="alert" className="empty:hidden">
        {error && (
          <Text size="sm" tone="danger">
            <SectionFlag tone="danger" label="Import problem" />
            {error}
          </Text>
        )}
      </div>
    </Card>
  );
}

function DryRun({ parsed, dry }: { parsed: ParsedFuelImport; dry: FuelImportResult }) {
  const warnings = uniqueWarnings(dry.warnings);
  return (
    <section aria-label="Import check" className="flex flex-col gap-1">
      <Text size="sm" weight="medium">
        {parsed.kind === 'seed' ? 'Fuel export' : 'Food library'} — nothing written yet
      </Text>
      {resultLines(dry, true).map((l) => (
        <Text key={l} size="sm" tabular>
          {l}
        </Text>
      ))}
      {parsed.counts.weightsSkipped > 0 && (
        <Text size="sm" tone="muted">
          {count(parsed.counts.weightsSkipped, 'weight row', 'weight rows')} skipped (not imported).
        </Text>
      )}
      {parsed.counts.servingUnitAssumed > 0 && (
        <Text size="sm" tone="gold">
          <SectionFlag tone="gold" label="Check the import" />
          {count(parsed.counts.servingUnitAssumed, 'food', 'foods')} had no serving unit — read as
          grams.
        </Text>
      )}
      {parsed.tags.length > 0 && (
        <Text size="sm" tone="muted">
          Allergen tags in the file: {parsed.tags.join(', ')}
        </Text>
      )}
      {warnings.map((w) => (
        <Text key={w} size="sm" tone="gold">
          <SectionFlag tone="gold" label="Check the import" />
          {w}
        </Text>
      ))}
      <SkippedRows parsed={parsed} flagged />
    </section>
  );
}

// flagged: in the check, where they can still be fixed first. Once imported, they are only told.
function SkippedRows({ parsed, flagged }: { parsed: ParsedFuelImport; flagged?: boolean }) {
  if (!parsed.skipped.length) return null;
  return (
    <details>
      <summary className={`cursor-pointer text-sm ${flagged ? 'text-gold' : 'text-ink-muted'}`}>
        {flagged && <SectionFlag tone="gold" label="Check the import" />}
        {count(parsed.skipped.length, 'row', 'rows')} skipped
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5">
        {parsed.skipped.map((s, i) => (
          <li key={i}>
            <Text size="xs" tone="muted" className="break-words">
              {s.row}: {s.reason}
            </Text>
          </li>
        ))}
      </ul>
    </details>
  );
}

// --- Health token -------------------------------------------------------------

function HealthTokens() {
  const listQ = useScopedTokens('health');
  const tokens = listQ.data ?? [];
  const failed = listQ.isError && listQ.data === undefined;
  const [revealed, setRevealed] = useState<string | null>(null);
  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Steps from the iPhone</Text>
      <Text size="sm" tone="muted">
        A Shortcut sends the day’s step count from Health. Its token can only send steps.
      </Text>
      {failed && (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError onRetry={() => void listQ.refetch()}>Couldn’t load health tokens.</LoadError>
        </>
      )}
      {revealed && (
        <TokenReveal
          token={revealed}
          onDone={() => setRevealed(null)}
          label="Health token"
          where="the Shortcut’s header"
        />
      )}
      {tokens.map((t) => (
        <TokenRow key={t.id} scope="health" token={t} />
      ))}
      <MintToken
        scope="health"
        tokens={tokens}
        loaded={listQ.data !== undefined}
        onMinted={setRevealed}
      />
      <StepsRecipe />
    </Card>
  );
}

// The steps Shortcut, short; the full recipe and automations: docs/areas/fuel/steps-shortcut.md.
function StepsRecipe() {
  const recipe = useDisclosure();
  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        ref={recipe.triggerRef}
        aria-expanded={recipe.open}
        onClick={recipe.open ? recipe.onClose : recipe.onOpen}
        className="flex items-center gap-1 self-start text-left text-ink"
      >
        <ChevronRightIcon size={14} className={cx('transition', recipe.open && 'rotate-90')} />
        <Text weight="medium">Set up the steps Shortcut</Text>
      </button>
      {recipe.open && (
        <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm text-ink">
          <li>
            In Shortcuts, add <b>Find Health Samples</b>: Steps, Start Date <b>is today</b>; then{' '}
            <b>Calculate Statistics</b>: Sum.
          </li>
          <li>
            <div className="flex flex-col gap-1.5">
              <span>
                Add <b>Get Contents of URL</b> with the URL below, Method <b>POST</b>, and a header:
                the key below, value <b>Bearer</b>, a space, then your token.
              </span>
              <CopyField label="URL" value={`${window.location.origin}/api/steps`} />
              <CopyField label="Header key" value={AUTH_HEADER} />
              <span>
                Request Body <b>JSON</b>: <b>date</b> (Current Date, formatted yyyy-MM-dd) and{' '}
                <b>steps</b> (the sum, as a Number).
              </span>
            </div>
          </li>
          <li>
            Repeat both steps for <b>yesterday</b>, so the last count of a day lands too: there is
            no &ldquo;is yesterday&rdquo;, so use Start Date <b>is between</b> the start of
            yesterday and the start of today (<b>Adjust Date</b>, subtract 1 day), and that date for{' '}
            <b>date</b>.
          </li>
          <li>
            Once: compare a day&rsquo;s sum with the Health app&rsquo;s Steps total. If a Watch
            makes it higher, set Find Health Samples to <b>Group by Day</b>.
          </li>
          <li>
            In Automation, run it at 12:00, 16:00, 20:00 and 23:30 and when charging starts: Run
            Immediately on, Notify off. A lower count never replaces a higher one.
          </li>
        </ol>
      )}
    </div>
  );
}
