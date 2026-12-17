import { useEffect, useRef, useState } from 'react';
import { Outlet, useLocation, useMatches } from 'react-router';
import { AppHeader } from './AppHeader';
import { AppNav } from './AppNav';
import { CaptureBar } from '../modules/capture/CaptureBar';
import { IdleFocus, TimerBar } from '../modules/pomodoro/TimerBar';
import { UpdateBar } from '../modules/update/UpdateBar';
import { useKeyboardInset } from '../lib/useKeyboardInset';
import { useCalendarPull } from '../data/hooks/useCalendar';
import { usePushSync } from '../data/hooks/usePush';
import { useSettings } from '../data/hooks/useSettings';
import { API_MODE } from '../shared/env';
import { LoadError } from './LoadError';
import { cx } from '../lib/cx';
import { hidesCapture } from '../lib/routeHandle';

// The layout every route renders inside: header + deep-view nav + the routed page, above a single
// fixed bottom dock.
//
// The dock is one element on purpose. Timers and capture used to be two independent `fixed`
// children at overlapping offsets, so the running-timer stack sat on top of page content and, on a
// phone, on top of the capture bar itself. Stacking them in one column at the same width as the
// content means they can never collide.
export function AppShell() {
  const dockRef = useRef<HTMLDivElement>(null);
  const [dockHeight, setDockHeight] = useState(0);
  // Lifts the dock above the iOS keyboard while you type in it (a fixed bottom sits behind it).
  const lifted = useKeyboardInset(dockRef);
  // A route can drop the capture bar (its `handle`, lib/routeHandle.ts) — the Flux stage does. Hidden,
  // never unmounted: the bar holds its draft in state. The idle Focus button rides in the bar's trailing
  // slot, so it goes too; running timers stay.
  const hideCapture = hidesCapture(useMatches());
  // Edits made in Google Calendar come back onto their tasks on open/foreground.
  useCalendarPull();
  // A device that turned reminders on re-subscribes if iOS dropped it (reminders D7). Http mode only —
  // the stub has no push service behind it.
  usePushSync(API_MODE === 'http');
  // Every `settings?.x ?? default` across the app quietly runs on defaults when this read fails — this one
  // line says so for all of them.
  const settings = useSettings();
  // The Settings page says it itself, beside the sections that can't show.
  const onSettings = useLocation().pathname.startsWith('/settings');
  const settingsFailed = settings.isError && settings.data === undefined && !onSettings;

  // Reserve exactly as much room as the dock currently needs. A fixed padding can't be right: the
  // dock grows when a timer is running, when several run at once, and when the capture field wraps
  // to six lines — and whatever constant you pick, some combination reaches past it and starts
  // covering the last card on the page.
  // The same height is published as --dock-h, which index.css turns into the root's
  // scroll-padding-bottom — so anything scrolled into view (focus moves, scrollIntoView) lands above
  // the dock instead of under it.
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const root = document.documentElement;
    // offsetHeight, not contentRect: contentRect is the CONTENT box and so excludes the dock's own
    // pb-safe. On a home-indicator iPhone that's ~34px the reserve would land short — precisely the
    // overlap this measurement exists to prevent.
    const measure = () => {
      setDockHeight(el.offsetHeight);
      root.style.setProperty('--dock-h', `${el.offsetHeight}px`);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => {
      ro.disconnect();
      root.style.removeProperty('--dock-h');
    };
  }, []);

  return (
    <div className="min-h-screen bg-surface pt-safe text-ink">
      <div
        className="mx-auto max-w-3xl px-5"
        style={{ paddingBottom: `calc(${dockHeight}px + 2rem)` }}
      >
        <AppHeader />
        <AppNav />
        {settingsFailed && (
          <div className="pt-4">
            <LoadError onRetry={() => void settings.refetch()}>
              Couldn’t load your settings — running on defaults, and timers won’t reach Done until
              they load.
            </LoadError>
          </div>
        )}
        <main className="pt-5">
          <Outlet />
        </main>
      </div>
      <div
        ref={dockRef}
        // Selector for the out-of-repo browser harness that asserts nothing on a page is ever
        // covered by the dock. Not used by app code or CSS.
        data-dock
        // Lifted: the home indicator is under the keyboard, so pb-safe would only leave a gap; and
        // the hook caps max-height, so overflow clips from the top (justify-end) — only then, since
        // overflow-hidden would also clip the panel's shadow. bottom/max-height are set by the hook.
        className={cx(
          'pointer-events-none fixed inset-x-0 bottom-0 z-30 flex flex-col justify-end px-4',
          lifted ? 'overflow-hidden pb-2' : 'pb-safe',
        )}
      >
        {/* This column stays pointer-events-none and each PANEL opts back in. The timer stack is
            only sm:w-80, so an auto-everywhere column would swallow clicks on the page showing
            through the transparent strip beside it. */}
        <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2">
          <UpdateBar paused={hideCapture} />
          <TimerBar />
          <CaptureBar trailing={<IdleFocus />} hidden={hideCapture} />
        </div>
      </div>
    </div>
  );
}
