import { useEffect, useReducer, useState } from 'react';

// The one way a field saves when you leave it (docs/product/CONVENTIONS.md → Fields that save on blur).
// Untouched, it shows the stored value and writes nothing, so leaving it can't put an old value back over a newer
// one. Typed, the text stays on screen until it is stored: a save that fails says so and keeps it. Leaving the page
// doesn't drop it: a save that failed still goes when the connection is back, and coming back to the field shows the
// text with its error. Closing the app does.

type Parsed<T> = { value: T; text: string } | { error: string }; // text: the value as the field shows it

interface Options<T> {
  id: string; // the field, one of a kind in the app: its unsaved text is kept under it while its page is closed
  scope?: string; // what the text belongs to: the day, for a day's field
  stored: string; // the stored value, as `parse` would show it
  parse: (text: string) => Parsed<T>;
  save: (value: T) => Promise<unknown>;
  reread: () => Promise<string>; // the stored value, fresh from the server
}

interface Edit {
  text: string;
  scope: string | undefined;
  over: string; // the stored value it was typed over
  state: 'typing' | 'invalid' | 'saving' | 'saved' | 'failed';
  as: string | null; // what it was sent as, once sent
  problem: { invalid: string } | { offline: boolean } | { left: true } | null; // left: the page closed mid-typing
}

interface Send {
  edit: Edit;
  text: string;
  scope: string | undefined;
  run: () => Promise<unknown>; // holds its own day: a day's text saves to the day it was typed for
}

// One field's saves. It outlives the page while its text is unsaved.
interface Field<T> {
  opts: Options<T>; // as last rendered
  edit: Edit | null;
  flight: Send | null; // one save at a time
  waiting: Send[]; // the newest text per scope
  render: (() => void) | null; // null while its page is closed
  online: () => void;
}
type Left = Pick<Field<unknown>, 'edit' | 'online'>;
const left = new Map<string, Left>(); // fields whose page closed with their text unsaved
const unsaved = (f: Left) => f.edit !== null && f.edit.state !== 'saved';
const runLeft = () => left.forEach((f) => f.online());
function keep(id: string, f: Left) {
  if (!left.size) window.addEventListener('online', runLeft);
  left.set(id, f);
}
function drop(id: string) {
  if (left.delete(id) && !left.size) window.removeEventListener('online', runLeft);
}
export const resetFieldSaves = () => [...left.keys()].forEach(drop); // tests (app/src/test/setup.ts)

export interface FieldSave {
  text: string;
  error: string | null;
  canRetry: boolean; // the save failed, so "Try again" applies; a value that doesn't parse has to be changed
  onChange: (text: string) => void;
  onBlur: () => void;
  saveNow: () => void; // Enter and Try again: a person asked, so it saves even over a newer value
  put: (text: string) => void; // a preset: typed and saved in one tap
}

export function useFieldSave<T>(opts: Options<T>): FieldSave {
  const [, render] = useReducer((n: number) => n + 1, 0);
  const [f] = useState<Field<T>>(
    () =>
      (left.get(opts.id) as Field<T> | undefined) ?? {
        opts,
        edit: null,
        flight: null,
        waiting: [],
        render: null,
        online: () => {},
      },
  );
  f.opts = opts;

  // Done with an edit once the stored value shows it, or has moved on since it was saved.
  const e = f.edit;
  if (
    e &&
    ((e.state === 'saved' && (opts.stored !== e.over || opts.scope !== e.scope)) ||
      ((e.state === 'saved' || e.state === 'failed') &&
        opts.scope === e.scope &&
        opts.stored === e.as))
  )
    f.edit = null;

  const set = (next: Edit | null) => {
    f.edit = next;
    if (f.render) f.render();
    else if (!unsaved(f)) drop(opts.id); // stored while its page was closed
  };
  // Changed elsewhere, or a new day, since it was typed: only a person may save it now.
  const moved = (x: Edit) => x.scope !== f.opts.scope || x.over !== f.opts.stored;

  function onChange(text: string) {
    const prev = f.edit;
    const { scope, stored } = f.opts;
    const base = prev ?? { scope, over: stored, problem: null };
    set({
      text,
      scope: base.scope,
      over: base.over,
      problem: base.problem,
      state: 'typing',
      as: null,
    });
  }

  function submit() {
    const { scope, stored, parse, save } = f.opts;
    const typed = f.edit;
    if (!typed) return;
    const parsed = parse(typed.text);
    if ('error' in parsed)
      return set({ ...typed, state: 'invalid', problem: { invalid: parsed.error } });
    const { value, text } = parsed;
    const sent = [...(f.flight ? [f.flight] : []), ...f.waiting].filter((s) => s.scope === scope);
    const newest = sent.at(-1);
    if (!newest && text === stored) return set(null); // back to what is stored: nothing to write
    const over = typed.scope === scope && newest ? typed.over : stored;
    // A failed save's line stays up until this one settles, with its Try again still under the finger.
    const problem = typed.problem && !('invalid' in typed.problem) ? typed.problem : null;
    const next: Edit = { ...typed, scope, over, problem, state: 'saving', as: text };
    set(next);
    if (newest?.text === text) {
      newest.edit = next; // already on its way
      return;
    }
    f.waiting = [
      ...f.waiting.filter((s) => s.scope !== scope),
      { edit: next, text, scope, run: () => save(value) },
    ];
    pump();
  }

  function pump() {
    if (f.flight) return;
    const send = f.waiting.shift();
    if (!send) return;
    f.flight = send;
    const settle = (ok: boolean) => {
      f.flight = null;
      const now = f.edit;
      if (now === send.edit)
        set(
          ok
            ? { ...now, state: 'saved', problem: null }
            : { ...now, state: 'failed', problem: { offline: !navigator.onLine } },
        );
      // Newer text was typed meanwhile: it now stands over what this save stored.
      else if (ok && now && now.scope === send.scope) now.over = send.text;
      pump();
    };
    send.run().then(
      () => settle(true),
      () => settle(false),
    );
  }

  function onBlur() {
    const x = f.edit;
    if (x?.state === 'typing' && x.scope !== f.opts.scope)
      return set({ ...x, state: 'failed', problem: { offline: false } });
    if (x?.state === 'typing' || x?.state === 'invalid' || (x?.state === 'failed' && !moved(x)))
      submit();
  }

  function saveNow() {
    const x = f.edit;
    if (x && x.state !== 'saving' && x.state !== 'saved') submit();
  }

  function put(text: string) {
    onChange(text);
    submit();
  }

  // Back online: send it again by itself, but only over the value it was typed over. Read fresh first, since the
  // value on screen may be as old as the dropped connection.
  f.online = () => {
    const x = f.edit;
    // With the page closed the stored value here stopped being updated: only the fresh read can say it moved.
    if (
      x?.state !== 'failed' ||
      (x.problem && 'left' in x.problem) ||
      x.scope !== f.opts.scope ||
      (f.render && moved(x))
    )
      return;
    f.opts.reread().then(
      (stored) => {
        if (f.edit === x && x.as === stored) return set(null); // it had landed; only its answer was lost
        if (f.edit !== x || x.over !== stored || x.scope !== f.opts.scope) return f.render?.();
        f.opts = { ...f.opts, stored };
        submit();
      },
      () => f.edit === x && set({ ...x, problem: { offline: !navigator.onLine } }),
    );
  };
  const { id } = opts;
  useEffect(() => {
    drop(id);
    f.render = render;
    const run = () => f.online();
    window.addEventListener('online', run);
    return () => {
      window.removeEventListener('online', run);
      f.render = null;
      // Gone with no blur (the browser's Back): nobody finished this text, so it waits for a person.
      const x = f.edit;
      if (x?.state === 'typing')
        f.edit =
          x.text === f.opts.stored ? null : { ...x, state: 'failed', problem: { left: true } };
      if (unsaved(f)) keep(id, f);
    };
  }, [id, f]);

  const shown = f.edit;
  const problem = shown?.problem ?? null;
  return {
    text: shown?.text ?? opts.stored,
    error:
      shown && problem
        ? message(problem, shown.state === 'failed' ? why(shown, opts) : null)
        : null,
    canRetry: problem !== null && !('invalid' in problem),
    onChange,
    onBlur,
    saveNow,
    put,
  };
}

const why = (x: Edit, now: { scope?: string; stored: string }) =>
  x.scope !== now.scope
    ? 'Not saved: a new day started since you typed this. Try again to save it to today.'
    : x.over !== now.stored
      ? 'Not saved: this was changed somewhere else since. Try again to save yours over it.'
      : null;

function message(problem: NonNullable<Edit['problem']>, changed: string | null): string {
  if ('invalid' in problem) return problem.invalid;
  if (changed) return changed;
  if ('left' in problem) return 'Not saved: you left before this was saved. Try again to save it.';
  return problem.offline
    ? 'Not saved: you’re offline. It saves when you’re back, if you keep the app open.'
    : 'Not saved. Check your connection and try again.';
}
