import { useEffect, useState } from 'react';
import type { FoodEntry, FoodEntryPatch } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Text } from '../../components/Text';
import { useDeleteFoodEntry, useUpdateFoodEntry } from '../../data/hooks/useFuel';

const FRACTIONS = [1, 0.75, 0.5, 0.25];
const MACRO_FIELDS = [
  ['cal', 'Cal'],
  ['proteinG', 'Protein g'],
  ['fatG', 'Fat g'],
  ['carbsG', 'Carbs g'],
] as const;
type MacroKey = (typeof MACRO_FIELDS)[number][0];

// Shown to one decimal; a field counts as changed only when its text moves off what was shown, so an
// untouched 7.6499… is never written back as 7.6.
const str = (n: number | null) => (n == null ? '' : String(Math.round(n * 10) / 10));
const num = (s: string) => (s.trim() === '' ? null : Number(s));

// One entry's sheet: amount, the share eaten, the portion's macros, delete. Save keeps the sheet open and
// says so; a failed write says why and keeps what was typed. Changing the amount of a library food without
// touching its macros re-scales them from the food (the engine's rule), so the numbers follow the amount.
// It opens on the dialog, not the Amount field, so a tap on a row doesn't raise the iOS keyboard. A delete
// calls onDeleted instead of onClose: the opener row is gone, so the page places focus itself.
export function EntrySheet({
  entry,
  onClose,
  onDeleted,
}: {
  entry: FoodEntry | null;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  return (
    <Modal
      open={entry !== null}
      onClose={onClose}
      label="Food entry"
      contentKey={entry?.id}
      initialFocus="dialog"
    >
      {entry && <SheetBody key={entry.id} entry={entry} onClose={onClose} onDeleted={onDeleted} />}
    </Modal>
  );
}

function SheetBody({
  entry,
  onClose,
  onDeleted,
}: {
  entry: FoodEntry;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const update = useUpdateFoodEntry(entry.day);
  const del = useDeleteFoodEntry(entry.day);
  const [amount, setAmount] = useState(str(entry.amount));
  const [fraction, setFraction] = useState(String(entry.fractionEaten));
  const [macros, setMacros] = useState<Record<MacroKey, string>>(() => ({
    cal: str(entry.cal),
    proteinG: str(entry.proteinG),
    fatG: str(entry.fatG),
    carbsG: str(entry.carbsG),
  }));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The saved entry comes back through the day's view; show its numbers once a save lands.
  useEffect(() => {
    setMacros({
      cal: str(entry.cal),
      proteinG: str(entry.proteinG),
      fatG: str(entry.fatG),
      carbsG: str(entry.carbsG),
    });
    setAmount(str(entry.amount));
  }, [entry.cal, entry.proteinG, entry.fatG, entry.carbsG, entry.amount]);

  const fractions = FRACTIONS.includes(entry.fractionEaten)
    ? FRACTIONS
    : [...FRACTIONS, entry.fractionEaten].sort((a, b) => b - a);

  const save = () => {
    if (update.isPending) return;
    setError(null);
    setSaved(false);
    const patch: FoodEntryPatch = {};
    const a = num(amount);
    if (a !== null && (!Number.isFinite(a) || a <= 0))
      return setError('Amount must be a number above 0.');
    if (amount !== str(entry.amount)) {
      patch.amount = a;
      if (a !== null) patch.unit = entry.unit ?? 'serving';
    }
    const f = Number(fraction);
    if (f !== entry.fractionEaten) patch.fractionEaten = f;
    for (const [k, label] of MACRO_FIELDS) {
      const v = num(macros[k]);
      if (v === null || !Number.isFinite(v) || v < 0)
        return setError(`${label} must be a number, 0 or more.`);
      if (macros[k] !== str(entry[k])) patch[k] = v;
    }
    if (Object.keys(patch).length === 0) return setSaved(true);
    update.mutate(
      { id: entry.id, patch },
      {
        onSuccess: () => setSaved(true),
        onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t save. Try again.'),
      },
    );
  };

  const remove = () => {
    if (del.isPending) return;
    setError(null);
    del.mutate(entry.id, {
      onSuccess: () => onDeleted(entry.id),
      onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t delete. Try again.'),
    });
  };

  const unit =
    entry.unit === 'serving' ? 'servings' : entry.unit === 'piece' ? 'pieces' : entry.unit;
  return (
    <form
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
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <Select
          label="Eaten"
          value={fraction}
          onChange={(e) => setFraction(e.target.value)}
          options={fractions.map((f) => ({ value: String(f), label: `${Math.round(f * 100)}%` }))}
        />
      </div>
      {!entry.foodId && (
        <Text as="p" size="xs" tone="muted">
          Not a library food, so its numbers don’t follow the amount — change them below too.
        </Text>
      )}
      <Text as="p" size="xs" tone="muted">
        The portion’s numbers, before the share eaten:
      </Text>
      <div className="grid grid-cols-4 gap-2">
        {MACRO_FIELDS.map(([k, label]) => (
          <Field
            key={k}
            label={label}
            inputMode="decimal"
            value={macros[k]}
            onChange={(e) => setMacros((m) => ({ ...m, [k]: e.target.value }))}
          />
        ))}
      </div>
      {error && (
        <div role="alert">
          <Text size="sm" tone="danger">
            {error}
          </Text>
        </div>
      )}
      {saved && !error && (
        <Text size="sm" tone="teal" aria-live="polite">
          Saved
        </Text>
      )}
      {confirmDelete && (
        <div className="flex flex-wrap items-center gap-2">
          <Text size="sm" tone="muted" className="basis-full">
            Delete this entry from the day?
          </Text>
          <Button variant="gold" size="sm" onClick={remove} aria-disabled={del.isPending}>
            Delete
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
            Keep it
          </Button>
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        {confirmDelete ? (
          <span />
        ) : (
          <Button variant="quiet" onClick={() => setConfirmDelete(true)}>
            Delete…
          </Button>
        )}
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" aria-disabled={update.isPending}>
            Save
          </Button>
        </div>
      </div>
    </form>
  );
}
