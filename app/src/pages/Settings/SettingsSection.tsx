import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router';
import type { Location } from 'react-router';
import { Text } from '../../components/Text';
import { ChevronRightIcon } from '../../components/icons';
import { cx } from '../../lib/cx';
import { FocusHomeContext, holdFocus } from '../../lib/focusHome';
import type { FocusHome } from '../../lib/focusHome';
import { returnFocus } from '../../lib/useDisclosure';
import { useSettings } from '../../data/hooks/useSettings';

// Settings › one collapsible section (docs/product/CONVENTIONS.md → Settings sections). The header is a real
// button in a heading; the panel stays mounted while closed (`hidden`), so typed text, a one-time token reveal
// and late errors survive a collapse. Open/closed is remembered per device, per section; a link to
// `/settings#<id>` opens that section for the visit without storing it.

// Page order. The test seed and the devcheck helper key on these.
export const SETTINGS_SECTIONS = [
  'categories',
  'places',
  'capture',
  'calendar',
  'notifications',
  'fuel',
  'preferences',
  'finances',
  'flux',
  'leetcode',
  'data',
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number];

export const sectionOpenKey = (id: SettingsSectionId) => `aperture.settings.open.${id}`;

// Storage can throw (private mode, blocked site data): a failed read is closed, a failed write keeps the
// toggle working for this visit.
function readOpen(id: SettingsSectionId): boolean {
  try {
    return localStorage.getItem(sectionOpenKey(id)) === '1';
  } catch {
    return false;
  }
}
export function writeOpen(id: SettingsSectionId, open: boolean): void {
  try {
    localStorage.setItem(sectionOpenKey(id), open ? '1' : '0');
  } catch {
    // not persisted — the section still toggles for this visit
  }
}

const isSectionId = (s: string): s is SettingsSectionId =>
  (SETTINGS_SECTIONS as readonly string[]).includes(s);

// The section a link points at: `#<id>`, or Google's return from consent (`?google=…`) for Calendar.
function arrivalTarget(loc: Location): SettingsSectionId | null {
  const hash = loc.hash.slice(1);
  if (isSectionId(hash)) return hash;
  return new URLSearchParams(loc.search).has('google') ? 'calendar' : null;
}

type Tone = 'danger' | 'gold';
interface Flag {
  tone: Tone;
  label: string;
}
type Register = (key: symbol, flag: Flag | null) => void;
const FlagContext = createContext<Register | null>(null);

// Sits beside an alert, under the alert's own condition, and puts it in the section's header — so a closed
// section never hides an error or a warning (never fail silently). Renders nothing; outside a section
// (VoicePicker on the Flux stage, say) it does nothing.
export function SectionFlag({ tone, label }: Flag) {
  const register = useContext(FlagContext);
  // Layout, not passive: the header's chip commits with the line, never a frame (or a test's end) behind it.
  useLayoutEffect(() => {
    if (!register) return;
    const key = Symbol(label);
    register(key, { tone, label });
    return () => register(key, null);
  }, [register, tone, label]);
  return null;
}

export function SettingsSection({
  id,
  title,
  summary,
  children,
}: {
  id: SettingsSectionId;
  title: string;
  summary?: string | null; // from loaded data (a count, today's target), shown when nothing needs attention
  children: ReactNode;
}) {
  const location = useLocation();
  const arrived = arrivalTarget(location) === id;
  const [open, setOpen] = useState(() => arrived || readOpen(id));
  // The truth for the next toggle: two taps in one frame both read the rendered `open`, so they flip this.
  const openRef = useRef(open);
  const sectionRef = useRef<HTMLElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // A later arrival (a link, or Back to the entry it first came in on: a new location either way) opens it
  // again; the mount's own arrival is the initial state. Arrival never writes storage.
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    if (!arrived) return;
    openRef.current = true;
    setOpen(true);
  }, [arrived, location.key]);
  // The sections above load and grow after the first paint, so the browser's own anchor jump misses:
  // scroll on arrival, and again once settings load.
  const loaded = !!useSettings().data;
  useEffect(() => {
    if (arrived) sectionRef.current?.scrollIntoView?.({ block: 'start' });
  }, [arrived, location.key, loaded]);

  const [flags, setFlags] = useState<ReadonlyMap<symbol, Flag>>(new Map());
  const register = useCallback<Register>(
    (key, flag) =>
      setFlags((prev) => {
        const next = new Map(prev);
        if (flag) next.set(key, flag);
        else next.delete(key);
        return next;
      }),
    [],
  );
  const all = [...flags.values()];
  const worst = all.find((f) => f.tone === 'danger') ?? all[0];

  function toggle() {
    const next = !openRef.current;
    openRef.current = next;
    // Collapsing with focus inside: move it to the header first. WebKit fires no blur when a focused
    // field's container goes display:none, so a blur-save would never run and the keyboard would stay up.
    const active = document.activeElement;
    if (!next && active instanceof HTMLElement && panelRef.current?.contains(active)) {
      if (buttonRef.current) returnFocus(buttonRef.current);
      if (document.activeElement === active) active.blur();
    }
    setOpen(next);
    writeOpen(id, next);
  }

  // A Retry leaves with its focus: keep it on the card it was in, or on the content if it had none or that went too.
  // Decided once React is done, and only if nothing else has focus by then.
  const focusHome = useCallback<FocusHome>((leaving) => {
    const content = contentRef.current;
    const card = leaving.closest<HTMLElement>('[data-card]'); // the nearest: a list's cards sit in a wrapper
    queueMicrotask(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const to = card?.isConnected && content?.contains(card) ? card : content;
      if (to?.isConnected) holdFocus(to);
    });
  }, []);

  const panelId = `settings-panel-${id}`;
  return (
    <section ref={sectionRef} id={id} className="flex flex-col gap-3">
      <h2>
        <button
          ref={buttonRef}
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          data-flags={all.length}
          data-attention={worst?.tone}
          onClick={toggle}
          className="flex min-h-11 w-full items-center gap-2 text-left text-ink-muted transition hover:text-ink"
        >
          <ChevronRightIcon size={14} className={cx('shrink-0 transition', open && 'rotate-90')} />
          <Text
            size="sm"
            tone="muted"
            weight="medium"
            className="min-w-0 truncate uppercase tracking-wider"
          >
            {title}
          </Text>
          {worst ? (
            <Text size="xs" tone={worst.tone} weight="medium" className="ml-auto shrink-0">
              {worst.label}
              {all.length > 1 ? ` +${all.length - 1}` : ''}
            </Text>
          ) : (
            summary && (
              <Text size="xs" tone="muted" tabular className="ml-auto shrink-0">
                {summary}
              </Text>
            )
          )}
        </button>
      </h2>
      {/* No display or text-size class on the hidden wrapper: `hidden` must win, and fields keep 16px. */}
      <div ref={panelRef} id={panelId} hidden={!open}>
        <FlagContext.Provider value={register}>
          <FocusHomeContext.Provider value={focusHome}>
            <div ref={contentRef} className="flex flex-col gap-3">
              {children}
            </div>
          </FocusHomeContext.Provider>
        </FlagContext.Provider>
      </div>
    </section>
  );
}

export const countOf = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
