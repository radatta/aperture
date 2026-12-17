import { useState } from 'react';
import type { FoodEntry } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Select } from '../../components/Select';
import { Text } from '../../components/Text';
import { useDeleteFoodEntry } from '../../data/hooks/useFuel';

// What the single-food sheet and the dish sheet share.

const FRACTIONS = [1, 0.75, 0.5, 0.25];

export function EatenSelect({
  entry,
  value,
  onChange,
}: {
  entry: FoodEntry;
  value: string;
  onChange: (v: string) => void;
}) {
  const fractions = FRACTIONS.includes(entry.fractionEaten)
    ? FRACTIONS
    : [...FRACTIONS, entry.fractionEaten].sort((a, b) => b - a);
  return (
    <Select
      label="Eaten"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      options={fractions.map((f) => ({ value: String(f), label: `${Math.round(f * 100)}%` }))}
    />
  );
}

// The error or "Saved" line, the delete that asks once, Close and Save. Save submits the form it sits in.
export function SheetFoot({
  entry,
  error,
  saved,
  saving,
  onError,
  onClose,
  onDeleted,
}: {
  entry: FoodEntry;
  error: string | null;
  saved: boolean;
  saving: boolean;
  onError: (message: string | null) => void;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const del = useDeleteFoodEntry(entry.day);
  const [confirming, setConfirming] = useState(false);
  const remove = () => {
    if (del.isPending) return;
    onError(null);
    del.mutate(entry.id, {
      onSuccess: () => onDeleted(entry.id),
      onError: (e) => onError(e instanceof Error ? e.message : 'Couldn’t delete. Try again.'),
    });
  };
  return (
    <>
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
      {confirming && (
        <div className="flex flex-wrap items-center gap-2">
          <Text size="sm" tone="muted" className="basis-full">
            Delete this entry from the day?
          </Text>
          <Button variant="gold" size="sm" onClick={remove} aria-disabled={del.isPending}>
            Delete
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        {confirming ? (
          <span />
        ) : (
          <Button variant="quiet" onClick={() => setConfirming(true)}>
            Delete…
          </Button>
        )}
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" aria-disabled={saving}>
            Save
          </Button>
        </div>
      </div>
    </>
  );
}
