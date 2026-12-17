import { useEffect, useId, type RefObject } from 'react';

// Text a reload would lose. One listener on the document sees every field, so a new form can't forget to register.
// A field counts once it was typed in, unless it is empty now: then only if the user emptied it of what it held
// (a form clears its own field once it was sent).
// So it over-reports: a field that saves and keeps its text, was typed back to what it held, or was emptied by the
// user (a draft deleted after coming back to it) still counts. It can't tell which value was saved, and a question
// costs less than the text.
const NOT_TEXT = new Set(
  'search checkbox radio range color file button submit reset image hidden'.split(' '),
);
type TextField = HTMLInputElement | HTMLTextAreaElement;
const asTextField = (t: EventTarget | null): TextField | null =>
  t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !NOT_TEXT.has(t.type))
    ? t
    : null;

const atFocus = new Map<TextField, string>();
const typed = new Map<TextField, string>(); // what the last keystroke left in it
const held = new Map<string, RefObject<HTMLElement | null>>(); // useUnsaved's, by id

function onFocusIn(e: Event) {
  for (const el of [...atFocus.keys(), ...typed.keys()])
    if (!el.isConnected) {
      atFocus.delete(el);
      typed.delete(el);
    }
  const el = asTextField(e.target);
  // What it holds may have been saved since it was typed, so emptying it from here is an edit. One already emptied
  // keeps what it held before.
  if (el && (el.value !== '' || !typed.has(el))) atFocus.set(el, el.value);
}
function onInput(e: Event) {
  const el = asTextField(e.target);
  if (el) typed.set(el, el.value);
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
  [...typed].find(
    ([el, left]) =>
      el.isConnected &&
      (el.value !== '' || (left === '' && (atFocus.get(el) ?? '') !== '')) &&
      !el.closest('dialog:not([open])'), // closed but still mounted: its text was sent or dropped
  )?.[0] ?? null;

export const hasUnsaved = (): boolean => held.size > 0 || typedField() !== null;

// Where "Show me" goes: the field, or the one its form named.
export const unsavedSpot = (): HTMLElement | null =>
  typedField() ?? [...held.values()].find((at) => at.current)?.current ?? null;

// For words to keep that no typed field holds: a tag that became a chip, a ticked draft line, a capture put back by
// a tap, a token shown once. `at` is what "Show me" goes to.
export function useUnsaved(active: boolean, at: RefObject<HTMLElement | null>): void {
  const id = useId();
  useEffect(() => {
    if (!active) return;
    held.set(id, at);
    return () => void held.delete(id);
  }, [active, id, at]);
}
