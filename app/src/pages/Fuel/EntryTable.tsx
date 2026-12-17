import { eatenOf } from '@aperture/shared';
import type { FoodEntry } from '@aperture/shared';
import { Text } from '../../components/Text';
import { WarningIcon } from '../../components/icons';
import { fmtCal } from './fmt';

const COLS = 'grid grid-cols-[1fr_3.5rem_2.25rem_2.25rem_2.25rem] gap-1';
const pctText = (f: number) => (f < 1 ? ` · ${Math.round(f * 100)}% eaten` : '');
// Both marks when both hold: a low guess must not hide that a dish has an unpublished ingredient.
const flagOf = (e: Pick<FoodEntry, 'confidence' | 'allergens'>) =>
  [e.confidence === 'low' && 'low confidence', e.allergens === null && 'allergens not published']
    .filter(Boolean)
    .join(', ');
const Mark = ({ flag, size }: { flag: string; size: number }) => (
  <span className="mr-1 inline-block align-[-2px] text-gold" title={flag}>
    <WarningIcon size={size} />
  </span>
);

// The day's itemized table: what was eaten, with the eaten share of each macro. Each row is one button (a
// list, not an ARIA table: a button's children are presentational), so the sheet opens from a tap or the
// keyboard; its label speaks the row. A low-confidence or unpublished-allergen row carries a quiet mark. A dish
// is one row too, with its ingredients listed under the button.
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
          const lines = e.ingredients ?? [];
          const parts = lines.length
            ? `, ${lines.length} ${lines.length === 1 ? 'ingredient' : 'ingredients'}`
            : '';
          const label = `${e.name}, ${e.amountText || 'no amount'}${pctText(e.fractionEaten)}${parts}: ${fmtCal(m.cal)} cal, ${Math.round(m.proteinG)} g protein, ${Math.round(m.fatG)} g fat, ${Math.round(m.carbsG)} g carbs${flag ? `, ${flag}` : ''}`;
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
                    {flag && <Mark flag={flag} size={13} />}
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
              {lines.length > 0 && (
                <ul aria-label={`Ingredients of ${e.name}`} className="flex flex-col pb-2">
                  {lines.map((l) => {
                    const lineFlag = flagOf(l);
                    return (
                      <li key={l.id} className={`${COLS} items-baseline py-0.5`}>
                        <Text size="xs" tone="muted" className="pl-3 [overflow-wrap:anywhere]">
                          {lineFlag && <Mark flag={lineFlag} size={11} />}
                          {l.name}
                          {l.amountText && ` · ${l.amountText}`}
                        </Text>
                        <Text size="xs" tone="muted" tabular className="text-right">
                          {fmtCal(l.cal * e.fractionEaten)}
                        </Text>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
