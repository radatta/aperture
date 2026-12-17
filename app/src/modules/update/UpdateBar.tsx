import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '../../components/Button';
import { Text } from '../../components/Text';
import { cx } from '../../lib/cx';
import { revealFocus } from '../../lib/focus';
import { usePomodoro } from '../pomodoro/pomodoro-context';
import { atStake, type Stake } from './atStake';
import { page } from './reload';
import { trackTyping, unsavedSpot } from './typedFields';
import { useUpdateReady } from './updateCheck';

// A tap already on its way — to the page, or the second of a double tap — must not land on a button that just
// appeared under it.
export const ARM_MS = 600;

const WHY: Record<Stake, string> = {
  text: 'What you entered here may not be saved.',
  kept: 'Something you entered on another page isn’t saved.',
  failed: 'Something didn’t go through.',
  busy: 'The app is still saving or loading.',
  timer: 'Your paused timer won’t stay paused.',
};

// A closed Settings section keeps its fields mounted but hidden, and a hidden field can't take the focus: open what
// holds it first, through its own header.
function showSpot(spot: HTMLElement) {
  const closed = spot.closest('[hidden]');
  const header =
    closed && document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(closed.id)}"]`);
  if (header) flushSync(() => header.click());
  revealFocus(spot);
  // A growing field that was hidden takes its text's height only once a frame has laid it out: scroll to it again then.
  if (header)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => document.activeElement === spot && revealFocus(spot)),
    );
}

// "A new version is ready", as the top panel of the bottom dock (AppShell). It never reloads by itself: typing, a
// Flux set or a focus timer may be going. `paused` (the Flux stage) drops it and stops the checks.
export function UpdateBar({ paused }: { paused: boolean }) {
  return <UpdateBarView paused={paused} {...useUpdateReady(paused)} />;
}

export function UpdateBarView({
  paused,
  shell,
  ready,
  hours,
}: { paused: boolean } & ReturnType<typeof useUpdateReady>) {
  const qc = useQueryClient();
  const { timers } = usePomodoro();
  const [dismissed, setDismissed] = useState<string | null>(null); // the offer "Later" was tapped on
  const [asked, setAsked] = useState<{ offer: string; stakes: Stake[] } | null>(null);
  const [working, setWorking] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const offer = `${shell} ${hours}`; // another build, or the next hourly check, is a new one
  const shown = ready && !paused && dismissed !== offer;
  const stakes = shown && asked?.offer === offer ? asked.stakes : null;

  // As they are now, for a tap that has been waiting on a save.
  const now = useRef({ shown, timers, offer });
  useLayoutEffect(() => {
    now.current = { shown, timers, offer };
  });

  useEffect(() => trackTyping(), []);

  // "Later" also ends when the app is left.
  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && setDismissed(null);
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, []);

  // The buttons took the focus with them: it stays here rather than dropping to <body>.
  useEffect(() => {
    if (!focused.current || host.current?.contains(document.activeElement)) return;
    focused.current = false;
    if (document.activeElement === document.body) host.current?.focus({ preventScroll: true });
  }, [shown, stakes]);

  const dropped = useRef(false); // "Later", tapped while the tap before it still waits on a save
  const busy = useRef(false); // a double click lands both clicks before `working` renders
  const whileWorking = async (run: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    try {
      await run();
    } finally {
      busy.current = false;
      setWorking(false);
    }
  };
  // "Update anyway" looks again as well: it agrees to the kinds of loss the question named. A new kind asks again;
  // more text after the question named text doesn't.
  const update = (told: readonly Stake[]) =>
    whileWorking(async () => {
      dropped.current = false;
      const found = await atStake(qc, () => now.current.timers.some((t) => t.paused));
      if (dropped.current || !now.current.shown) return; // "Later", or gone meanwhile (the Flux stage): not now
      if (!found.every((s) => told.includes(s)))
        setAsked({ offer: now.current.offer, stakes: found });
      else page.reload();
    });

  const spot = stakes?.includes('text') ? unsavedSpot() : null;
  return (
    <div
      ref={host}
      tabIndex={-1}
      data-shell-build={shell ?? undefined} // what the dev check reads; nothing in the app does
      onFocus={(e) => (focused.current = e.target !== e.currentTarget)}
      onBlur={() => (focused.current = false)}
      className={cx(
        'outline-none',
        shown
          ? 'pointer-events-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-2xl border border-line bg-panel-2 p-1.5 pl-3.5 shadow-[var(--shadow-dock)]'
          : 'sr-only', // out of flow, so the dock's gap adds nothing
      )}
    >
      {/* Always mounted: a live region has to exist before its text changes to be read out. */}
      <div role="status" aria-live="polite" className="pr-2">
        {shown && (
          <Text size="sm">
            {stakes ? (
              <>
                {stakes.map((s) => WHY[s]).join(' ')}{' '}
                <span className="inline-block">Updating reloads the app.</span>
              </>
            ) : (
              'A new version is ready.'
            )}
            {working && <span className="sr-only"> Updating…</span>}
          </Text>
        )}
      </div>
      {shown && (
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="quiet"
            size="sm"
            onClick={() => {
              dropped.current = true;
              setAsked(null);
              setDismissed(offer);
            }}
          >
            Later
          </Button>
          {spot && (
            <Button
              variant="ghost"
              size="sm"
              aria-disabled={working || undefined}
              onClick={() => {
                if (busy.current) return; // the reload was agreed to: no sending the user back to the text now
                setAsked(null); // the next tap looks again
                showSpot(unsavedSpot() ?? spot); // as it is now: an editor may have opened or closed since
              }}
            >
              Show me
            </Button>
          )}
          {/* A new question arms its button afresh. */}
          <ArmedButton
            key={stakes?.join() ?? 'now'}
            working={working}
            asking={stakes !== null}
            onClick={() => void update(stakes ?? [])}
          >
            {stakes ? 'Update anyway' : 'Update now'}
          </ArmedButton>
        </div>
      )}
    </div>
  );
}

function ArmedButton({
  working,
  asking,
  onClick,
  children,
}: {
  working: boolean;
  asking: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    // Not `disabled` while it waits on a save: that would drop the keyboard focus, and dim the one sign of progress.
    // The width fits the button's own label, so "Later" doesn't slide when that turns into "Updating…". "Update now"
    // gets no more than it needs: any wider and the bar takes two rows on a 390px phone.
    <Button
      size="sm"
      className={asking ? 'min-w-[7.75rem]' : 'min-w-[6.375rem]'}
      disabled={!armed}
      aria-busy={working || undefined}
      onClick={onClick}
    >
      {working ? 'Updating…' : children}
    </Button>
  );
}
