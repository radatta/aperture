import { useEffect, useRef, useState } from 'react';
import type { EntryIngredient, FoodEntry, FoodEntryPatch } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Field } from '../../components/Field';
import { Text } from '../../components/Text';
import { useUpdateFoodEntry } from '../../data/hooks/useFuel';
import { fmtCal, fmtG, num, unitWord } from './fmt';
import { EatenSelect, SheetFoot } from './sheetParts';

// Shown to two decimals ("0.75 servings"); the stored amount is exact, and an untouched one is never sent back.
const shown = (n: number | null) => (n == null ? '' : String(Math.round(n * 100) / 100));
const positive = (n: number | null): n is number => n !== null && Number.isFinite(n) && n > 0;

// A dish's sheet: the dish's amount and share eaten, then each ingredient's amount, changed or removed for this
// entry only. Its numbers are its ingredients' sum, so they are read, never typed. A field holds a draft only once
// touched (null = follows the server), so a refetch keeps what is being typed and moves the rest.
export function DishSheet({
  entry,
  onClose,
  onDeleted,
}: {
  entry: FoodEntry;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const update = useUpdateFoodEntry(entry.day);
  const lines = entry.ingredients ?? [];
  const [amount, setAmount] = useState<string | null>(null);
  const [fraction, setFraction] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({}); // by line id
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null); // the line being asked about
  // The button that had focus goes with Keep it or a removal: the Remove now in its place takes it. After a removal
  // that is once the line has left the day's view, which can be a render later than the save's answer.
  const [refocus, setRefocus] = useState<{ at: number; gone?: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!refocus || entry.ingredients?.some((l) => l.id === refocus.gone)) return;
    const all = form.current?.querySelectorAll<HTMLElement>('ul button') ?? [];
    const next =
      all[Math.min(refocus.at, all.length - 1)] ??
      form.current?.querySelector<HTMLElement>('button[type="submit"]');
    next?.focus();
    setRefocus(null);
  }, [refocus, entry.ingredients]);

  const touched = () => {
    setSaved(false);
    setError(null);
  };
  const send = (patch: FoodEntryPatch, onSuccess: () => void) =>
    update.mutate(
      { id: entry.id, patch },
      {
        onSuccess,
        onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t save. Try again.'),
      },
    );

  const save = () => {
    if (update.isPending) return;
    touched();
    const patch: FoodEntryPatch = {};
    if (amount !== null && amount !== shown(entry.amount)) {
      const a = num(amount);
      if (!positive(a)) return setError('Amount must be a number above 0.');
      patch.amount = a;
    }
    if (fraction !== null && Number(fraction) !== entry.fractionEaten)
      patch.fractionEaten = Number(fraction);
    const set: { id: string; amount: number }[] = [];
    for (const l of lines) {
      const draft = drafts[l.id];
      // With a new dish amount, a typed line stays as typed even where it reads the same as before.
      if (draft === undefined || (draft === shown(l.amount) && patch.amount === undefined))
        continue;
      const a = num(draft);
      if (!positive(a))
        return setError(
          `${l.name}: the amount must be a number above 0.${lines.length > 1 ? ' Remove it to leave it out.' : ''}`,
        );
      set.push({ id: l.id, amount: a });
    }
    if (set.length) patch.ingredients = { set };
    if (Object.keys(patch).length === 0) return setSaved(true);
    const sent = { amount, fraction, drafts };
    send(patch, () => {
      setSaved(true);
      // What was typed while the save ran stays a draft.
      setAmount((v) => (v === sent.amount ? null : v));
      setFraction((v) => (v === sent.fraction ? null : v));
      setDrafts((d) =>
        Object.fromEntries(Object.entries(d).filter(([id, v]) => v !== sent.drafts[id])),
      );
    });
  };

  const remove = (l: EntryIngredient, at: number) => {
    if (update.isPending) return;
    touched();
    send({ ingredients: { remove: [l.id] } }, () => {
      setRemoving(null);
      setRefocus({ at, gone: l.id });
    });
  };

  const unit = unitWord(entry.unit);
  return (
    <form
      ref={form}
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div>
        <Text as="h2" size="lg" weight="semibold" className="[overflow-wrap:anywhere]">
          {entry.name}
        </Text>
        <Text as="p" size="xs" tone="muted">
          {entry.amountText || 'No amount'} · {entry.confidence} confidence
          {entry.allergens === null && ' · allergens not published'}
        </Text>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field
          label={unit ? `Amount (${unit})` : 'Amount'}
          inputMode="decimal"
          value={amount ?? shown(entry.amount)}
          onChange={(e) => {
            touched();
            setAmount(e.target.value);
          }}
        />
        <EatenSelect
          entry={entry}
          value={fraction ?? String(entry.fractionEaten)}
          onChange={(v) => {
            touched();
            setFraction(v);
          }}
        />
      </div>
      <Text as="p" size="xs" tone="muted">
        What went into this portion. Changes are for this entry only.
      </Text>
      <ul aria-label="Ingredients" className="flex flex-col gap-3">
        {lines.map((l, at) => (
          <li key={l.id} className="flex flex-col gap-2">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {l.amount === null ? (
                  <Text as="p" size="sm" className="py-2">
                    {l.name}
                    {l.amountText && ` · ${l.amountText}`}
                  </Text>
                ) : (
                  <Field
                    label={l.unit ? `${l.name} (${unitWord(l.unit)})` : l.name}
                    inputMode="decimal"
                    className="w-full"
                    value={drafts[l.id] ?? shown(l.amount)}
                    onChange={(e) => {
                      const v = e.target.value;
                      touched();
                      setDrafts((d) => ({ ...d, [l.id]: v }));
                    }}
                  />
                )}
              </div>
              <Text size="sm" tabular className="w-16 shrink-0 py-2.5 text-right">
                {fmtCal(l.cal)} cal
              </Text>
              {lines.length > 1 && (
                <Button
                  variant="quiet"
                  size="sm"
                  className="mb-1 shrink-0"
                  aria-label={`Remove ${l.name}`}
                  aria-expanded={removing === l.id}
                  onClick={() => setRemoving(l.id)}
                >
                  Remove
                </Button>
              )}
            </div>
            {removing === l.id && lines.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                <Text size="sm" tone="muted" className="basis-full [overflow-wrap:anywhere]">
                  Remove {l.name}?
                </Text>
                <Button
                  variant="gold"
                  size="sm"
                  onClick={() => remove(l, at)}
                  aria-disabled={update.isPending}
                >
                  Remove it
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setRemoving(null);
                    setRefocus({ at });
                  }}
                >
                  Keep it
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <div>
        <Text as="p" size="xs" tone="muted">
          The whole portion, updated when you save.
        </Text>
        <Text as="p" size="sm" tabular>
          {fmtCal(entry.cal)} cal · {fmtG(entry.proteinG)} protein · {fmtG(entry.fatG)} fat ·{' '}
          {fmtG(entry.carbsG)} carbs
        </Text>
      </div>
      <SheetFoot
        entry={entry}
        error={error}
        saved={saved}
        saving={update.isPending}
        onError={setError}
        onClose={onClose}
        onDeleted={onDeleted}
      />
    </form>
  );
}
