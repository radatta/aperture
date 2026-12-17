import { useContext, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { FocusHomeContext } from '../../lib/focusHome';
import { Button } from '../Button';
import { Text } from '../Text';

export interface LoadErrorProps {
  children: ReactNode; // what failed, in the user's words: "Couldn’t load categories."
  onRetry?: () => void; // the query's refetch — a read that exhausted its retries needs a visible way back
  size?: 'xs' | 'sm';
}

// The one inline "a read failed" line. A failed read never collapses to an empty list or a default: it says
// what didn't load, as an alert, with a Retry (docs/product/CONVENTIONS.md → Failed reads).
export function LoadError({ children, onRetry, size = 'sm' }: LoadErrorProps) {
  const ref = useRef<HTMLDivElement>(null);
  const home = useContext(FocusHomeContext);
  // A retry takes this line away, its button with it: hand keyboard focus back first.
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el?.contains(document.activeElement)) home?.(el);
    };
  }, [home]);
  return (
    <div ref={ref} role="alert" className="flex flex-wrap items-center gap-2">
      <Text tone="danger" size={size}>
        {children}
      </Text>
      {onRetry && (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
