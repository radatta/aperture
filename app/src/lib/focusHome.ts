import { createContext } from 'react';

// Where keyboard focus goes when a control inside an area is removed while it holds focus. The area provides it
// (SettingsSection); what's about to leave calls it with its own element (LoadError). No area, no move.
export type FocusHome = (leaving: HTMLElement) => void;
export const FocusHomeContext = createContext<FocusHome | null>(null);

// Focus a container that isn't a control, for as long as the focus stays: the next Tab goes to its first control.
// No scroll (so not `revealFocus`): the container is where the user just pressed Retry.
export function holdFocus(el: HTMLElement): void {
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
  const left = () => {
    if (document.activeElement === el) return; // the window lost focus, not this element
    el.removeAttribute('tabindex');
    el.removeEventListener('blur', left);
  };
  el.addEventListener('blur', left);
}
