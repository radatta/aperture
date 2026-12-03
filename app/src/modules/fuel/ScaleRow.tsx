import { useId, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { Text } from '../../components/Text';
import { cx } from '../../lib/cx';

export interface ScaleOption<T> {
  value: T;
  label: string;
}

// One check-in row: a radiogroup per the WAI-ARIA pattern — one tab stop (the checked option, else the
// first), arrows move and check, Space checks. A pointer tap on the checked option clears it, so a slip is
// undone in place. `fill` stretches the options across the row (the 0–10 scale at 390 px); each option is
// at least 44 px tall and 24 px wide.
export function ScaleRow<T extends string | number>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  fill = false,
  unsaved = false,
}: {
  label: string;
  options: readonly ScaleOption<T>[];
  value: T | null;
  onChange: (v: T | null) => void;
  disabled?: boolean;
  fill?: boolean;
  unsaved?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const labelId = useId();
  // Space and Enter are handled on keydown (check, never clear); the click they then fire is skipped. Any
  // other click toggles, including the detail-0 clicks VoiceOver, Voice Control and Switch Control send.
  const keyed = useRef(false);
  const checked = options.findIndex((o) => o.value === value);
  const stop = checked === -1 ? 0 : checked;
  const check = (i: number) => {
    const j = (i + options.length) % options.length;
    if (options[j]!.value !== value) onChange(options[j]!.value);
    refs.current[j]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent, i: number) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault(); // checks, never clears: only a tap toggles off
      keyed.current = true;
      check(i);
      return;
    }
    const to =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? i + 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? i - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? options.length - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    check(to);
  };
  return (
    <div role="radiogroup" aria-labelledby={labelId} aria-disabled={disabled || undefined}>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <Text id={labelId} size="sm" tone="muted">
          {label}
        </Text>
        {unsaved && (
          <Text size="xs" tone="danger">
            Not saved
          </Text>
        )}
      </div>
      <div className={cx('flex gap-1', fill ? 'flex-nowrap' : 'flex-wrap')}>
        {options.map((o, i) => {
          const on = o.value === value;
          return (
            <button
              key={String(o.value)}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={i === stop ? 0 : -1}
              disabled={disabled}
              onKeyDown={(e) => onKeyDown(e, i)}
              onKeyUp={(e) => {
                if (e.key === ' ') e.preventDefault();
                // Any click the key fires has run by now (Enter's on keydown, Space's on keyup).
                setTimeout(() => (keyed.current = false));
              }}
              onPointerDown={() => (keyed.current = false)}
              onClick={() => {
                if (keyed.current) {
                  keyed.current = false;
                  return;
                }
                onChange(on ? null : o.value);
              }}
              className={cx(
                'min-h-11 min-w-6 rounded-lg border text-sm tabular-nums transition disabled:opacity-50',
                fill ? 'flex-1 px-0' : 'px-3',
                on
                  ? 'border-teal bg-teal-soft font-medium text-ink'
                  : 'border-line text-ink-muted hover:text-ink',
              )}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
