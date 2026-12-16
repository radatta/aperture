import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { Text } from '../../components/Text';
import { cx } from '../../lib/cx';
import { useUpdateReady } from './updateCheck';

// A tap already on its way to the page must not land on a button that just appeared under it.
export const ARM_MS = 600;

// "A new version is ready", as the top panel of the bottom dock (AppShell). It never reloads by itself: typing, a
// Flux set or a focus timer may be going. `paused` (the Flux stage) drops it and stops the checks.
export function UpdateBar({ paused }: { paused: boolean }) {
  const { shell, ready, hours } = useUpdateReady(paused);
  const [dismissed, setDismissed] = useState<string | null>(null); // the offer "Later" was tapped on
  const host = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const offer = `${shell} ${hours}`; // another build, or the next hourly check, is a new one
  const shown = ready && !paused && dismissed !== offer;

  // "Later" also ends when the app is left.
  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && setDismissed(null);
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, []);

  // The panel took the focused button with it: focus stays here rather than dropping to <body>.
  useEffect(() => {
    if (shown || !focused.current) return;
    focused.current = false;
    host.current?.focus({ preventScroll: true });
  }, [shown]);

  return (
    <div
      ref={host}
      tabIndex={-1}
      data-shell-build={shell ?? undefined} // what the dev check reads; nothing in the app does
      className={cx(
        'outline-none',
        shown
          ? 'pointer-events-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-2xl border border-line bg-panel-2 p-1.5 pl-3.5 shadow-[var(--shadow-dock)]'
          : 'sr-only', // out of flow, so the dock's gap adds nothing
      )}
    >
      {/* Always mounted: a live region has to exist before its text changes to be read out. */}
      <div role="status" aria-live="polite">
        {shown && <Text size="sm">A new version is ready.</Text>}
      </div>
      {shown && (
        <Actions
          onFocusChange={(on) => (focused.current = on)}
          onLater={() => setDismissed(offer)}
          onUpdate={() => window.location.reload()}
        />
      )}
    </div>
  );
}

function Actions({
  onFocusChange,
  onLater,
  onUpdate,
}: {
  onFocusChange: (on: boolean) => void;
  onLater: () => void;
  onUpdate: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div
      className="ml-auto flex items-center gap-1"
      onFocus={() => onFocusChange(true)}
      onBlur={() => onFocusChange(false)}
    >
      <Button variant="quiet" size="sm" onClick={onLater}>
        Later
      </Button>
      <Button size="sm" disabled={!armed} onClick={onUpdate}>
        Update now
      </Button>
    </div>
  );
}
