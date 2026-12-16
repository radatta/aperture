import { useState } from 'react';
import { fmtAmount, ulid } from '@aperture/shared';
import type { FuelWarning, LogFoodItem, ParsedFoodItem } from '@aperture/shared';
import { Button } from '../../components/Button';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Text } from '../../components/Text';
import { WarningIcon } from '../../components/icons';
import { useLogFood, useParseFood } from '../../data/hooks/useFuel';
import { fmtCal } from './fmt';

const MACROS = [
  ['cal', 'Cal'],
  ['proteinG', 'Protein g'],
  ['fatG', 'Fat g'],
  ['carbsG', 'Carbs g'],
] as const;
type Manual = Record<(typeof MACROS)[number][0], string>;
const EMPTY: Manual = { cal: '', proteinG: '', fatG: '', carbsG: '' };

// What the user settled for one parsed line: another pick among a low read's candidates, or typed numbers
// for an unknown food.
interface Fix {
  pick: string;
  manual: Manual;
}

const amountOf = (it: ParsedFoodItem) =>
  it.amountText || (it.amount != null && it.unit ? fmtAmount(it.amount, it.unit) : '');
const known = (it: ParsedFoodItem, fix: Fix | undefined) => fix?.pick || it.foodId;
const choosable = (it: ParsedFoodItem) =>
  !!it.foodId && it.confidence === 'low' && it.candidates.length > 1;
const manualOk = (m: Manual) =>
  MACROS.every(([k]) => m[k].trim() !== '' && Number.isFinite(Number(m[k])) && Number(m[k]) >= 0);

// The id is minted once per parse and passed in, so a retried Log sends the same ids and the engine's
// add-only-if-new check sees the first attempt.
function itemOf(it: ParsedFoodItem, fix: Fix | undefined, id: string): LogFoodItem {
  const foodId = known(it, fix);
  // A different pick with no amount words of its own takes the pick's default, not the first read's.
  const repicked = !!foodId && foodId !== it.foodId && !it.amountText;
  const base: LogFoodItem = {
    id,
    ...(it.amountText && { amountText: it.amountText }),
    fractionEaten: it.fractionEaten,
    ...(!repicked && it.amount != null && it.unit != null && { amount: it.amount, unit: it.unit }),
  };
  // A low read (a unit taken across, a pick among several) stays low on the entry.
  if (foodId) return { ...base, foodId, ...(it.confidence === 'low' && { confidence: 'low' }) };
  const m = fix!.manual;
  return {
    ...base,
    fractionEaten: 1, // the typed numbers are for what was eaten: "half a burrito" is already in them
    name: it.name,
    cal: Number(m.cal),
    proteinG: Number(m.proteinG),
    fatG: Number(m.fatG),
    carbsG: Number(m.carbsG),
    source: 'estimate',
    confidence: 'low',
  };
}

// Free text to entries: "Check" runs the deterministic parser against the library and shows what it read;
// "Log" writes it. A low-confidence line shows its mark and assumption. A line the library can't name
// blocks the log with an inline error, keeps the text, and asks for a pick or the four numbers.
export function QuickAdd({
  day,
  onLogged,
}: {
  day: string;
  onLogged: (warnings: FuelWarning[]) => void;
}) {
  const parse = useParseFood();
  const log = useLogFood();
  const [text, setText] = useState('');
  const [parsedFor, setParsedFor] = useState<string | null>(null);
  const [items, setItems] = useState<ParsedFoodItem[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [fixes, setFixes] = useState<Record<number, Fix>>({});
  const [error, setError] = useState<string | null>(null);

  const fresh = parsedFor === text && items.length > 0;
  const unresolved = items.filter(
    (it, i) => !known(it, fixes[i]) && !manualOk(fixes[i]?.manual ?? EMPTY),
  );

  const check = () => {
    if (!text.trim()) return setError('Type what you ate first.');
    setError(null);
    parse.mutate(text, {
      onSuccess: (r) => {
        setItems(r.items);
        setIds(r.items.map(() => ulid()));
        setFixes({});
        setParsedFor(text);
      },
      onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t read that. Try again.'),
    });
  };
  const submit = () => {
    if (parse.isPending || log.isPending) return;
    if (!fresh) return check();
    if (unresolved.length > 0)
      return setError(
        `${unresolved.map((it) => `“${it.name}”`).join(', ')} ${unresolved.length === 1 ? 'isn’t' : 'aren’t'} in your library — add ${unresolved.length === 1 ? 'its' : 'their'} numbers.`,
      );
    setError(null);
    log.mutate(
      { day, items: items.map((it, i) => itemOf(it, fixes[i], ids[i]!)) },
      {
        onSuccess: (r) => {
          setText('');
          setItems([]);
          setIds([]);
          setParsedFor(null);
          onLogged(r.warnings);
        },
        onError: (e) => setError(e instanceof Error ? e.message : 'Couldn’t log that. Try again.'),
      },
    );
  };
  const setFix = (i: number, f: Partial<Fix>) =>
    setFixes((all) => ({ ...all, [i]: { pick: '', manual: EMPTY, ...all[i], ...f } }));

  return (
    <form
      aria-label="Add food"
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field
            label="Quick add"
            placeholder="Food and amount: 150 g, 2 servings, half"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            autoComplete="off"
          />
        </div>
        <Button type="submit" aria-disabled={parse.isPending || log.isPending}>
          {fresh ? 'Log' : 'Check'}
        </Button>
      </div>
      {fresh && (
        <ul aria-label="What quick add read" className="flex flex-col gap-2">
          {items.map((it, i) => (
            <ParsedRow key={i} it={it} fix={fixes[i]} onFix={(f) => setFix(i, f)} />
          ))}
        </ul>
      )}
      {error && (
        <div role="alert">
          <Text size="sm" tone="danger" className="[overflow-wrap:anywhere]">
            {error}
          </Text>
        </div>
      )}
    </form>
  );
}

function ParsedRow({
  it,
  fix,
  onFix,
}: {
  it: ParsedFoodItem;
  fix: Fix | undefined;
  onFix: (f: Partial<Fix>) => void;
}) {
  const low = it.confidence === 'low';
  if (it.foodId)
    return (
      <li className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <Text size="sm" className="min-w-0 [overflow-wrap:anywhere]">
            {low && (
              <span className="mr-1 inline-block align-[-2px] text-gold" title="Low confidence">
                <WarningIcon size={13} />
              </span>
            )}
            {it.name}
            {amountOf(it) && (
              <Text size="sm" tone="muted">
                {' '}
                · {amountOf(it)}
              </Text>
            )}
          </Text>
          {it.macros && (
            <Text size="sm" tabular className="shrink-0">
              {fmtCal(it.macros.cal * it.fractionEaten)} cal
            </Text>
          )}
        </div>
        {it.assumptions.length > 0 && (
          <Text size="xs" tone={low ? 'gold' : 'muted'}>
            {it.assumptions.join('; ')}
          </Text>
        )}
        {choosable(it) && (
          <Select
            label="Did you mean"
            value={fix?.pick || it.foodId}
            onChange={(e) => onFix({ pick: e.target.value })}
            options={it.candidates.map((c) => ({
              value: c.id,
              label: c.brand ? `${c.name} (${c.brand})` : c.name,
            }))}
          />
        )}
      </li>
    );
  return (
    <li className="flex flex-col gap-2 rounded-xl border border-dashed border-line-strong p-2">
      <Text size="sm" className="[overflow-wrap:anywhere]">
        <span className="mr-1 inline-block align-[-2px] text-gold">
          <WarningIcon size={13} />
        </span>
        “{it.name}”
        {amountOf(it) && (
          <Text size="sm" tone="muted">
            {' '}
            · {amountOf(it)}
          </Text>
        )}{' '}
        — not in your library
      </Text>
      <Text size="xs" tone="muted">
        Type the numbers for what you ate.
      </Text>
      <div className="grid grid-cols-4 gap-2">
        {MACROS.map(([k, label]) => (
          <Field
            key={k}
            label={label}
            inputMode="decimal"
            value={fix?.manual[k] ?? ''}
            onChange={(e) => onFix({ manual: { ...(fix?.manual ?? EMPTY), [k]: e.target.value } })}
          />
        ))}
      </div>
    </li>
  );
}
