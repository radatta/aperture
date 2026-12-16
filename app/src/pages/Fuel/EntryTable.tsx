import { eatenOf } from '@aperture/shared';
import type { FoodEntry } from '@aperture/shared';
import { Text } from '../../components/Text';
import { WarningIcon } from '../../components/icons';
import { fmtCal } from './fmt';

const COLS = 'grid grid-cols-[1fr_3.5rem_2.25rem_2.25rem_2.25rem] gap-1';
const pctText = (f: number) => (f < 1 ? ` · ${Math.round(f * 100)}% eaten` : '');
const flagOf = (e: FoodEntry) =>
  e.confidence === 'low'
    ? 'low confidence'
    : e.allergens === null
      ? 'allergens not published'
      : null;

// The day's itemized table: what was eaten, with the eaten share of each macro. Each row is one button (a
// list, not an ARIA table: a button's children are presentational), so the sheet opens from a tap or the
// keyboard; its label speaks the row. A low-confidence or unpublished-allergen row carries a quiet mark.
export function EntryTable({
  entries,
  onOpen,
}: {
  entries: FoodEntry[];
  onOpen: (e: FoodEntry) => void;
}) {
  return (
    <div className="flex flex-col">
      <div className={`${COLS} pb-1`} aria-hidden>
        <span />
        {['Cal', 'Pro', 'Fat', 'Carb'].map((h) => (
          <Text key={h} size="xs" tone="muted" className="text-right">
            {h}
          </Text>
        ))}
      </div>
      <ul
        aria-label="Food entries"
        className="flex flex-col divide-y divide-line border-t border-line"
      >
        {entries.map((e) => {
          const m = eatenOf(e);
          const flag = flagOf(e);
          const label = `${e.name}, ${e.amountText || 'no amount'}${pctText(e.fractionEaten)}: ${fmtCal(m.cal)} cal, ${Math.round(m.proteinG)} g protein, ${Math.round(m.fatG)} g fat, ${Math.round(m.carbsG)} g carbs${flag ? `, ${flag}` : ''}`;
          return (
            <li key={e.id}>
              <button
                type="button"
                aria-label={label}
                onClick={() => onOpen(e)}
                className={`${COLS} w-full items-baseline py-2 text-left transition hover:bg-panel-2`}
              >
                <span className="flex min-w-0 flex-col">
                  <Text size="sm" className="truncate">
                    {flag && (
                      <span className="mr-1 inline-block align-[-2px] text-gold" title={flag}>
                        <WarningIcon size={13} />
                      </span>
                    )}
                    {e.name}
                  </Text>
                  <Text size="xs" tone="muted" className="truncate">
                    {e.amountText || '—'}
                    {pctText(e.fractionEaten)}
                  </Text>
                </span>
                <Text size="sm" tabular className="text-right">
                  {fmtCal(m.cal)}
                </Text>
                {[m.proteinG, m.fatG, m.carbsG].map((g, i) => (
                  <Text key={i} size="sm" tone="muted" tabular className="text-right">
                    {Math.round(g)}
                  </Text>
                ))}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
