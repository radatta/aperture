import { useEffect, useRef, useState } from 'react';
import { FUEL_LIMITS, usualsFirst } from '@aperture/shared';
import type { Food } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Field } from '../../components/Field';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { returnFocus, useDisclosure } from '../../lib/useDisclosure';
import { useNeedsAllergens, useSetFoodAllergens } from '../../data/hooks/useFuel';
import { tagsOf } from './allergenTags';
import { SectionFlag } from './SettingsSection';

// The foods whose allergens nobody has said (docs/areas/fuel → Needs allergens). A row that was fixed here stays
// where it is, with what it was saved as and a way to change it: if it left, the next food's None would move under
// the finger. It is gone the next time this opens.
export function AllergensCard() {
  const q = useNeedsAllergens();
  // Foods opened or fixed here, kept on screen when the list no longer has them. tags null: not fixed.
  const [kept, setKept] = useState<ReadonlyMap<string, { food: Food; tags: string[] | null }>>(
    new Map(),
  );
  const keep = (food: Food, tags: string[] | null) =>
    setKept((m) => new Map(m).set(food.id, { food, tags }));
  const rows = [
    ...[...kept.values()].map((k) => k.food),
    ...(q.data ?? []).filter((f) => !kept.has(f.id)),
  ].sort((a, b) => usualsFirst(a, b) || a.name.localeCompare(b.name));
  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Foods missing allergens</Text>
      <Text size="sm" tone="muted">
        Nothing says what allergens these have. With allergens or notes in your food rules, the
        evening message never suggests a food on this list.
      </Text>
      {q.isError && !q.data ? (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError onRetry={() => void q.refetch()}>Couldn’t load these foods.</LoadError>
        </>
      ) : !q.data ? (
        <Text size="sm" tone="muted">
          Loading…
        </Text>
      ) : rows.length === 0 ? (
        <Text size="sm" tone="muted">
          None. Every food in your library has its allergens set.
        </Text>
      ) : (
        <ul aria-label="Foods missing allergens" className="flex flex-col gap-3">
          {rows.map((f) => (
            <FoodRow
              key={f.id}
              food={f}
              tags={kept.get(f.id)?.tags ?? null}
              onKeep={(tags) => keep(f, tags)}
            />
          ))}
        </ul>
      )}
      {(q.data?.length ?? 0) >= FUEL_LIMITS.searchLimit && (
        <Text size="sm" tone="muted">
          Showing the first {FUEL_LIMITS.searchLimit}. More appear as you fix these.
        </Text>
      )}
    </Card>
  );
}

function FoodRow({
  food,
  tags,
  onKeep,
}: {
  food: Food;
  tags: string[] | null;
  onKeep: (tags: string[] | null) => void;
}) {
  const set = useSetFoodAllergens();
  const edit = useDisclosure();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  // None goes away once it has saved; the focus goes to the button that stays.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || edit.open) return;
    refocus.current = false;
    if (edit.triggerRef.current) returnFocus(edit.triggerRef.current);
  });

  async function save(next: string[]) {
    if (set.isPending) return;
    setError(null);
    try {
      const saved = await set.mutateAsync({ id: food.id, tags: next });
      refocus.current = true;
      onKeep(saved.allergens ?? []);
      setText('');
      if (edit.open) edit.onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save — try again.'); // what was typed stays
    }
  }

  const none = (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`None for ${food.name}`}
      aria-disabled={set.isPending}
      onClick={() => void save([])}
    >
      None
    </Button>
  );
  return (
    <li className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <Text size="sm" className="break-words">
            {food.name}
            {food.brand && (
              <Text size="sm" tone="muted">
                {' '}
                {food.brand}
              </Text>
            )}
          </Text>
          <span role="status" className="empty:hidden">
            {tags && (
              <Text size="sm" tone="muted" className="break-words">
                Saved: {tags.length ? tags.join(', ') : 'no allergens'}
              </Text>
            )}
          </span>
        </div>
        {!edit.open && (
          <div className="flex gap-2">
            {!tags && none}
            <Button
              ref={edit.triggerRef}
              variant="quiet"
              size="sm"
              aria-label={`${tags ? 'Change' : 'Add'} tags for ${food.name}`}
              onClick={() => {
                onKeep(tags);
                setText(tags?.join(', ') ?? '');
                setError(null);
                edit.onOpen();
              }}
            >
              {tags ? 'Change' : 'Add tags'}
            </Button>
          </div>
        )}
      </div>
      {edit.open && (
        <form
          aria-label={`Allergens of ${food.name}`}
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const next = tagsOf(text);
            if (next.length) void save(next);
            else setError('Type at least one tag, or tap None.');
          }}
        >
          <Field
            label="Allergen tags, comma-separated"
            value={text}
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" aria-disabled={set.isPending}>
              Save tags
            </Button>
            {none}
            <Button
              variant="quiet"
              size="sm"
              onClick={() => {
                setError(null);
                edit.onClose();
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      <div role="alert" className="empty:hidden">
        {error && (
          <Text size="sm" tone="danger" className="break-words">
            <SectionFlag tone="danger" label="Not saved" />
            {error}
          </Text>
        )}
      </div>
    </li>
  );
}
