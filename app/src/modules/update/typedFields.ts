import { useEffect, useId, type RefObject } from 'react';

// Text a reload would lose. One listener on the document sees every field, so a new form can't forget to register.
// A field counts once it was typed in and differs from what it held when it was focused (React copies a controlled
// value into defaultValue, so that can't tell). It only over-reports: a field that saves and keeps its text still
// counts, which costs a question, never the text.
const NOT_TEXT = new Set(
  'search checkbox radio range color file button submit reset image hidden'.split(' '),
);
type TextField = HTMLInputElement | HTMLTextAreaElement;
const asTextField = (t: EventTarget | null): TextField | null =>
  t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !NOT_TEXT.has(t.type))
    ? t
    : null;

const atFocus = new Map<TextField, string>();
const typed = new Set<TextField>();
const held = new Map<string, RefObject<HTMLElement | null>>(); // useUnsaved's, by id

function onFocusIn(e: Event) {
  for (const el of [...atFocus.keys(), ...typed])
    if (!el.isConnected) {
      atFocus.delete(el);
      typed.delete(el);
    }
  const el = asTextField(e.target);
  if (el && !typed.has(el)) atFocus.set(el, el.value);
}
function onInput(e: Event) {
  const el = asTextField(e.target);
  if (el) typed.add(el);
}

export function trackTyping(): () => void {
  // Capture phase: a form that stops the event still can't hide it.
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('input', onInput, true);
  return () => {
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('input', onInput, true);
    atFocus.clear();
    typed.clear();
  };
}

const typedField = (): TextField | null =>
  [...typed].find((el) => el.isConnected && el.value !== (atFocus.get(el) ?? '')) ?? null;

export const hasUnsaved = (): boolean => held.size > 0 || typedField() !== null;

// Where "Show me" goes: the field, or the one its form named.
export const unsavedSpot = (): HTMLElement | null =>
  typedField() ?? [...held.values()].find((at) => at.current)?.current ?? null;

// For unsaved words nobody typed into a field: a tag that became a chip, a ticked draft line, a capture put back by
// a tap. `at` is the field to show for them.
export function useUnsaved(active: boolean, at: RefObject<HTMLElement | null>): void {
  const id = useId();
  useEffect(() => {
    if (!active) return;
    held.set(id, at);
    return () => void held.delete(id);
  }, [active, id, at]);
}
