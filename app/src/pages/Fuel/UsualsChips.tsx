import { useRef, useState } from 'react';
import { fmtAmount, ulid } from '@aperture/shared';
import type { Food, FoodUnit, FuelWarning } from '@aperture/shared';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Text } from '../../components/Text';
import { useLogFood, useUsuals } from '../../data/hooks/useFuel';

const LONG_PRESS_MS = 500;
const unitOf = (f: Food): FoodUnit =>
  f.basis === 'per_100g' ? 'g' : f.basis === 'per_100ml' ? 'ml' : 'serving';
const chipText = (f: Food) =>
  f.defaultAmount != null ? `${f.name} · ${fmtAmount(f.defaultAmount, unitOf(f))}` : f.name;

// The usuals row: a tap logs the food at its default amount on the shown day; a long press (a pointer timer,
// since iOS has no contextmenu on a button) opens the amount sheet first. The logged row's own sheet is the
// path that needs no gesture.
export function UsualsChips({
  day,
  onLogged,
}: {
  day: string;
  onLogged: (warnings: FuelWarning[]) => void;
}) {
  const usuals = useUsuals();
  const log = useLogFood();
  const [asking, setAsking] = useState<Food | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const longPressed = useRef(false);
  // The id of a log that failed: a retry of the same add reuses it, so a write whose answer was lost
  // isn't stored twice. Cleared once a log lands.
  const pending = useRef<{ key: string; id: string } | null>(null);

  const add = (f: Food, amount?: number) => {
    setError(null);
    const key = `${day}|${f.id}|${amount ?? ''}`;
    if (pending.current?.key !== key) pending.current = { key, id: ulid() };
    const { id } = pending.current;
    log.mutate(
      {
        day,
        items: [{ id, foodId: f.id, ...(amount != null && { amount, unit: unitOf(f) }) }],
      },
      {
        onSuccess: (r) => {
          if (pending.current?.id === id) pending.current = null;
          setAsking(null);
          onLogged(r.warnings);
        },
        onError: (e) => setError(e instanceof Error ? e.message : `Couldn’t log ${f.name}.`),
      },
    );
  };
  const clear = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };

  if (!usuals.data || usuals.data.length === 0)
    return (
      <EmptyState
        pending={usuals.isPending}
        error={usuals.isError}
        onRetry={() => void usuals.refetch()}
        title="No usuals yet."
      >
        Ask Claude to mark a food as a usual, or import a library that marks them, and each shows
        here as a one-tap add.
      </EmptyState>
    );

  return (
    <div className="flex flex-col gap-2">
      <ul aria-label="Usuals" className="flex flex-wrap gap-2">
        {usuals.data.map((f) => (
          <li key={f.id}>
            <button
              type="button"
              className="select-none rounded-full border border-line bg-panel px-3 py-1.5 text-sm text-ink transition [-webkit-touch-callout:none] hover:border-line-strong"
              onPointerDown={(e) => {
                longPressed.current = false;
                clear();
                const chip = e.currentTarget;
                timer.current = window.setTimeout(() => {
                  longPressed.current = true;
                  // A touch doesn't focus a button; focus the chip so closing the sheet returns to it.
                  chip.focus();
                  setAsking(f);
                }, LONG_PRESS_MS);
              }}
              onPointerUp={clear}
              onPointerLeave={clear}
              onPointerCancel={clear}
              onContextMenu={(e) => e.preventDefault()}
              onClick={() => {
                if (longPressed.current) return void (longPressed.current = false);
                if (!log.isPending) add(f);
              }}
            >
              {chipText(f)}
            </button>
          </li>
        ))}
      </ul>
      {error && !asking && (
        <div role="alert">
          <Text size="sm" tone="danger">
            {error}
          </Text>
        </div>
      )}
      <Modal open={asking !== null} onClose={() => setAsking(null)} label="Log a usual">
        {asking && (
          <AmountForm
            key={asking.id}
            food={asking}
            busy={log.isPending}
            error={error}
            onSubmit={(n) => add(asking, n)}
            onCancel={() => setAsking(null)}
          />
        )}
      </Modal>
    </div>
  );
}

function AmountForm({
  food,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  food: Food;
  busy: boolean;
  error: string | null;
  onSubmit: (amount: number) => void;
  onCancel: () => void;
}) {
  const unit = unitOf(food);
  const [value, setValue] = useState(String(food.defaultAmount ?? (unit === 'serving' ? 1 : 100)));
  const [invalid, setInvalid] = useState(false);
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) return setInvalid(true);
        setInvalid(false);
        if (!busy) onSubmit(n);
      }}
    >
      <Text as="h2" size="lg" weight="semibold">
        {food.name}
      </Text>
      <Field
        label={`Amount (${unit === 'serving' ? 'servings' : unit})`}
        inputMode="decimal"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        data-autofocus
      />
      {(invalid || error) && (
        <div role="alert">
          <Text size="sm" tone="danger">
            {invalid ? 'Amount must be a number above 0.' : error}
          </Text>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" aria-disabled={busy}>
          Log
        </Button>
      </div>
    </form>
  );
}
